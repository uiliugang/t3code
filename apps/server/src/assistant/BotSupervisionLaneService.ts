import {
  BotLaneEnsureError,
  type BotLaneEnsureInput,
  type BotLaneEnsureResult,
  type BotRouterDismissInboxItemResult,
  type BotRouterInboxItem,
  type BotRouterInboxItemKind,
  type BotRouterOverviewSnapshot,
  type BotSupervisionLaneSummary,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2ThreadShell,
  type ProviderInstanceId,
  type RuntimeRequestId,
  type ServerSettings,
  type ThreadId,
  CommandId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  botLaneTargetThreadId,
  botLaneThreadIdFor,
  isBotLaneThreadId,
} from "@t3tools/contracts";
import { modelSelectionCommandType, modelSelectionsEqual } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { BotLaneStateStore } from "./BotLaneStateStore.ts";
import { resolveBotModelSelection, resolveRuntimeModeForProvider } from "./BotService.ts";
import { BOT_FOLDER } from "./botCharter.ts";

const MAX_INBOX_ITEMS = 100;

const INBOX_PRIORITY: Readonly<Record<BotRouterInboxItemKind, number>> = {
  approval: 0,
  user_input: 1,
  watchdog_circuit_open: 2,
  watchdog_confirmation: 3,
  milestone_ready: 4,
  mention: 5,
};

interface LaneState {
  readonly targetThreadId: ThreadId;
  laneThreadId: ThreadId;
  targetTitle: string;
  bypassedEventCount: number;
  escalatedEventCount: number;
  lastEventAtMs: number | null;
  lastEventSummary: string | null;
  lanePath: string | null;
}

interface InboxEntry {
  readonly id: string;
  readonly kind: BotRouterInboxItemKind;
  readonly dedupeKey: string;
  readonly targetThreadId: ThreadId;
  targetTitle: string;
  readonly laneThreadId: ThreadId | null;
  summary: string;
  readonly detail: string | null;
  readonly requestId: RuntimeRequestId | null;
  readonly createdAtMs: number;
  resolvedAtMs: number | null;
}

export interface BotSupervisionLaneDispatchInput {
  readonly targetThreadId: ThreadId;
  readonly text: string;
  readonly summary: string;
  readonly outcome: "failed" | "updated" | "completed";
  /** Defaults to `settings.botAutoRemediate`; an explicit value mirrors the caller's settings read. */
  readonly autoRemediate?: boolean | undefined;
}

export interface BotSupervisionRecordEscalationInput {
  readonly kind: BotRouterInboxItemKind;
  readonly targetThreadId: ThreadId;
  readonly targetTitle: string;
  readonly summary: string;
  readonly detail?: string | null | undefined;
  readonly requestId?: RuntimeRequestId | null | undefined;
  readonly dedupeKey?: string | undefined;
}

export interface BotSupervisionResolveInboxInput {
  readonly targetThreadId: ThreadId;
  readonly kinds?: ReadonlyArray<BotRouterInboxItemKind> | undefined;
  readonly requestId?: RuntimeRequestId | undefined;
}

export class BotSupervisionLaneService extends Context.Service<
  BotSupervisionLaneService,
  {
    readonly ensureLane: (
      input: BotLaneEnsureInput,
    ) => Effect.Effect<BotLaneEnsureResult, BotLaneEnsureError>;
    /** Returns whether the event was actually delivered to the lane (creation included). */
    readonly dispatchToLane: (input: BotSupervisionLaneDispatchInput) => Effect.Effect<boolean>;
    readonly recordBypassedEvent: (input: {
      readonly targetThreadId: ThreadId;
      readonly summary: string;
    }) => Effect.Effect<void>;
    readonly recordEscalation: (input: BotSupervisionRecordEscalationInput) => Effect.Effect<void>;
    readonly resolveInboxItems: (input: BotSupervisionResolveInboxInput) => Effect.Effect<void>;
    readonly dismissInboxItem: (itemId: string) => Effect.Effect<BotRouterDismissInboxItemResult>;
    readonly getRouterOverview: () => Effect.Effect<BotRouterOverviewSnapshot>;
  }
>()("t3/assistant/BotSupervisionLaneService") {}

function isSupervisedTarget(
  shell: Pick<
    OrchestrationV2ThreadShell,
    "id" | "deletedAt" | "archivedAt" | "lineage" | "workflowRun"
  >,
  settings: Pick<
    ServerSettings,
    "botThreadId" | "botGlobalSupervision" | "botWatchedThreadIds" | "botExcludedThreadIds"
  >,
): boolean {
  if (settings.botThreadId === null) return false;
  if (shell.id === settings.botThreadId) return false;
  if (isBotLaneThreadId(shell.id)) return false;
  if (shell.deletedAt !== null || shell.archivedAt !== null) return false;
  if (shell.workflowRun !== undefined) return false;
  if (shell.lineage.relationshipToParent === "subagent" || shell.lineage.sideChat === true) {
    return false;
  }
  if (settings.botExcludedThreadIds.includes(shell.id)) return false;
  return settings.botGlobalSupervision || settings.botWatchedThreadIds.includes(shell.id);
}

/** A lane thread's events belong to the thread it supervises. */
function targetThreadIdOf(threadId: ThreadId): ThreadId {
  return isBotLaneThreadId(threadId) ? (botLaneTargetThreadId(threadId) ?? threadId) : threadId;
}

function truncate(value: string, max: number): string {
  const normalized = value.trim().replace(/\s+/gu, " ");
  return normalized.length <= max ? normalized : `${normalized.slice(0, max)}…`;
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const laneStore = yield* BotLaneStateStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;

  const mutex = yield* Semaphore.make(1);
  const lanes = new Map<ThreadId, LaneState>();
  const inbox: Array<InboxEntry> = [];
  let inboxSequence = 0;
  let totalBypassedEventCount = 0;
  let totalEscalatedEventCount = 0;

  const nowMs = Effect.fnUntraced(function* () {
    return DateTime.toEpochMillis(yield* DateTime.now);
  });

  const randomId = Effect.fnUntraced(function* () {
    return yield* random.uuidV4().pipe(Effect.orElseSucceed(() => "fallback"));
  });

  const stateFor = (targetThreadId: ThreadId, targetTitle: string): LaneState => {
    const existing = lanes.get(targetThreadId);
    if (existing !== undefined) {
      existing.targetTitle = targetTitle;
      return existing;
    }
    const created: LaneState = {
      targetThreadId,
      laneThreadId: botLaneThreadIdFor(targetThreadId),
      targetTitle,
      bypassedEventCount: 0,
      escalatedEventCount: 0,
      lastEventAtMs: null,
      lastEventSummary: null,
      lanePath: null,
    };
    lanes.set(targetThreadId, created);
    return created;
  };

  const laneWorkspace = Effect.fnUntraced(function* (botShell: OrchestrationV2ThreadShell) {
    if (botShell.worktreePath !== null) {
      return {
        projectId: botShell.projectId,
        workspaceDir: botShell.worktreePath,
        strategy: {
          type: "existing_worktree",
          worktreePath: botShell.worktreePath,
        } satisfies ThreadLaunchService.ThreadLaunchWorkspaceStrategy,
      };
    }
    const scratchRoot = yield* managedFolders.scratchRoot;
    const workspaceDir = Option.isSome(scratchRoot)
      ? path.join(scratchRoot.value, BOT_FOLDER)
      : path.resolve(config.baseDir, BOT_FOLDER);
    return {
      projectId: botShell.projectId,
      workspaceDir,
      strategy: { type: "root" } satisfies ThreadLaunchService.ThreadLaunchWorkspaceStrategy,
    };
  });

  const dispatchThreadCommand = Effect.fnUntraced(function* (
    threadId: ThreadId,
    prefix: string,
    build: (commandId: CommandId) => OrchestrationV2ServerCommand,
  ) {
    const suffix = yield* randomId();
    yield* threadManagement
      .dispatch(build(CommandId.make(`${prefix}:${suffix}`)))
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Bot supervision lane command failed", { threadId, prefix, cause }),
        ),
      );
  });

  const laneIntro = (input: {
    readonly targetThreadId: ThreadId;
    readonly targetTitle: string;
    readonly anchor: string | null;
    readonly autoRemediate: boolean;
  }): string =>
    [
      "You are the dedicated supervision lane for exactly one thread.",
      "",
      `- Supervised thread: ${String(input.targetThreadId)} ("${input.targetTitle}")`,
      "- Scope: only diagnose, repair, and report on this thread and its linked pull requests. Never supervise or message any other thread from this lane.",
      "- The global Bot router stays quiet for ordinary failures, CI churn, and mid-run completions; you handle them directly.",
      "- Escalate to the user only through the global Bot router (approvals, questions, milestones).",
      input.autoRemediate
        ? "- Remediation is enabled: diagnose with `t3_thread_read` / `pull_request_read`, then drive the coding thread with `t3_thread_send` (or launch a worktree fix thread on its branch) to fix and push. Never edit application code directly in this coordination workspace."
        : "- Remediation is disabled: diagnose and summarize root causes only. Wait for the user's confirmation before changing code, pushing, or driving any remediation.",
      "- Read the lane state below before repeating any action with side effects.",
      "",
      input.anchor ?? "<lane_state_anchor>\n(no lane state was available)\n</lane_state_anchor>",
    ].join("\n");

  const laneEventText = (input: {
    readonly targetThreadId: ThreadId;
    readonly targetTitle: string;
    readonly summary: string;
    readonly outcome: "failed" | "updated" | "completed";
    readonly text: string;
    readonly autoRemediate: boolean;
  }): string =>
    [
      "[Supervision Lane] Event for your assigned thread only:",
      `- Thread: ${String(input.targetThreadId)} ("${input.targetTitle}")`,
      `- Outcome: ${input.outcome}`,
      `- Summary: ${input.summary}`,
      "",
      input.text,
      "",
      input.autoRemediate
        ? "Diagnose this one thread and drive remediation or follow-up as the outcome requires. Do not supervise any other thread."
        : "Diagnose this one thread and summarize the root cause only. Wait for the user's confirmation before any remediation. Do not supervise any other thread.",
    ].join("\n");

  const dispatchText = (input: {
    readonly targetThreadId: ThreadId;
    readonly targetTitle: string;
    readonly summary: string;
    readonly outcome: "failed" | "updated" | "completed";
    readonly text: string;
    readonly anchor: string | null;
    readonly autoRemediate: boolean;
  }): string =>
    [
      input.anchor ?? "<lane_state_anchor>\n(no lane state was available)\n</lane_state_anchor>",
      "",
      laneEventText(input),
    ].join("\n");

  const readLaneShell = Effect.fnUntraced(function* (threadId: ThreadId) {
    return yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.mapError((cause) => new BotLaneEnsureError({ reason: "launch_failed", cause })));
  });

  const ensureLane: BotSupervisionLaneService["Service"]["ensureLane"] = Effect.fn(
    "BotSupervisionLaneService.ensureLane",
  )(function* (input) {
    return yield* mutex.withPermit(
      Effect.gen(function* () {
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.mapError((cause) => new BotLaneEnsureError({ reason: "launch_failed", cause })),
        );
        if (!settings.botEnabled) {
          return yield* new BotLaneEnsureError({ reason: "disabled" });
        }
        const botThreadId = settings.botThreadId;
        if (botThreadId === null) {
          return yield* new BotLaneEnsureError({ reason: "not_supervised" });
        }
        const targetShell = yield* readLaneShell(input.targetThreadId);
        if (targetShell === null || targetShell.deletedAt !== null) {
          return yield* new BotLaneEnsureError({ reason: "not_found" });
        }
        if (!isSupervisedTarget(targetShell, settings)) {
          return yield* new BotLaneEnsureError({ reason: "not_supervised" });
        }
        const botShell = yield* readLaneShell(botThreadId);
        if (botShell === null || botShell.deletedAt !== null || botShell.archivedAt !== null) {
          return yield* new BotLaneEnsureError({ reason: "unavailable" });
        }

        const state = stateFor(input.targetThreadId, targetShell.title);
        const laneThreadId = state.laneThreadId;
        const laneShell = yield* readLaneShell(laneThreadId);
        const exists = laneShell !== null && laneShell.deletedAt === null;
        const workspace = yield* laneWorkspace(botShell).pipe(
          Effect.mapError((cause) => new BotLaneEnsureError({ reason: "launch_failed", cause })),
        );
        yield* fileSystem
          .makeDirectory(workspace.workspaceDir, { recursive: true })
          .pipe(
            Effect.mapError((cause) => new BotLaneEnsureError({ reason: "launch_failed", cause })),
          );

        const lanePath = yield* laneStore
          .lanePathFor(input.targetThreadId)
          .pipe(
            Effect.mapError((cause) => new BotLaneEnsureError({ reason: "launch_failed", cause })),
          );
        state.lanePath = lanePath;
        yield* laneStore.syncLane({
          threadId: input.targetThreadId,
          shell: targetShell,
          laneThreadId,
          flushReason: "lane_bind",
        });

        const providers = yield* providerRegistry.getProviders.pipe(
          Effect.mapError((cause) => new BotLaneEnsureError({ reason: "launch_failed", cause })),
        );
        const { settings: projectSettings } = resolveProjectSettings(settings, workspace.projectId);

        if (!exists) {
          const modelSelection = resolveBotModelSelection({
            settings,
            providers,
            projectId: workspace.projectId,
            now: yield* nowMs(),
          });
          if (modelSelection === null) {
            return yield* new BotLaneEnsureError({ reason: "unavailable" });
          }
          const runtimeMode = resolveRuntimeModeForProvider(
            projectSettings.defaultRuntimeMode,
            providers,
            modelSelection,
          );
          const anchor = yield* laneStore
            .buildRecoveryAnchor(input.targetThreadId)
            .pipe(Effect.orElseSucceed(() => null));
          // A prompt never replaces the charter: the lane must keep its binding, scope, and
          // recovery anchor before the first instruction it receives.
          const intro = laneIntro({
            targetThreadId: input.targetThreadId,
            targetTitle: targetShell.title,
            anchor,
            autoRemediate: settings.botAutoRemediate,
          });
          const text =
            input.prompt === undefined
              ? intro
              : [intro, "", "## Instruction", "", input.prompt].join("\n");
          const launchId = yield* randomId();
          yield* threadLaunch
            .launch({
              commandId: CommandId.make(`bot-lane-launch:${launchId}`),
              threadId: laneThreadId,
              projectId: workspace.projectId,
              title: `Lane: ${targetShell.title}`.slice(0, 200),
              titleRenamed: true,
              modelSelection,
              runtimeMode,
              interactionMode: "default",
              workspaceStrategy: workspace.strategy,
              initialMessage: {
                messageId: MessageId.make(`bot-lane-init:${launchId}`),
                text,
                attachments: [],
              },
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(
              Effect.mapError(
                (cause) => new BotLaneEnsureError({ reason: "launch_failed", cause }),
              ),
            );
          yield* dispatchThreadCommand(laneThreadId, "bot-lane-auto-settle", (commandId) => ({
            type: "thread.auto-settle.set",
            commandId,
            threadId: laneThreadId,
            enabled: false,
          }));
          return {
            projectId: workspace.projectId,
            targetThreadId: input.targetThreadId,
            laneThreadId,
            created: true,
            lanePath,
          } satisfies BotLaneEnsureResult;
        }

        if (laneShell.archivedAt !== null) {
          yield* dispatchThreadCommand(laneThreadId, "bot-lane-unarchive", (commandId) => ({
            type: "thread.unarchive",
            commandId,
            threadId: laneThreadId,
          }));
        }
        if (laneShell.settledOverride === "settled") {
          yield* dispatchThreadCommand(laneThreadId, "bot-lane-unsettle", (commandId) => ({
            type: "thread.unsettle",
            commandId,
            threadId: laneThreadId,
            reason: "user",
          }));
        }
        const expectedTitle = `Lane: ${targetShell.title}`.slice(0, 200);
        if (laneShell.title !== expectedTitle) {
          yield* dispatchThreadCommand(laneThreadId, "bot-lane-title", (commandId) => ({
            type: "thread.metadata.update",
            commandId,
            threadId: laneThreadId,
            title: expectedTitle,
          }));
        }

        const healthySelection = resolveBotModelSelection({
          settings,
          providers,
          projectId: workspace.projectId,
          now: yield* nowMs(),
        });
        if (
          healthySelection !== null &&
          !modelSelectionsEqual(laneShell.modelSelection, healthySelection)
        ) {
          yield* dispatchThreadCommand(laneThreadId, "bot-lane-model", (commandId) => ({
            type: modelSelectionCommandType(
              laneShell.providerInstanceId as ProviderInstanceId,
              healthySelection,
            ),
            commandId,
            threadId: laneThreadId,
            modelSelection: healthySelection,
          }));
        }

        if (input.prompt !== undefined) {
          const sendId = yield* randomId();
          yield* threadManagement
            .sendToThread({
              projectId: workspace.projectId,
              threadId: laneThreadId,
              commandId: CommandId.make(`bot-lane-send:${sendId}`),
              messageId: MessageId.make(`bot-lane-msg:${sendId}`),
              text: input.prompt,
              attachments: [],
              mode: "queue",
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(
              Effect.mapError(
                (cause) => new BotLaneEnsureError({ reason: "launch_failed", cause }),
              ),
            );
        }

        return {
          projectId: workspace.projectId,
          targetThreadId: input.targetThreadId,
          laneThreadId,
          created: false,
          lanePath,
        } satisfies BotLaneEnsureResult;
      }),
    );
  });

  const bumpBypassed = Effect.fnUntraced(function* (input: {
    readonly targetThreadId: ThreadId;
    readonly targetTitle: string;
    readonly summary: string;
  }) {
    const state = stateFor(input.targetThreadId, input.targetTitle);
    state.bypassedEventCount += 1;
    state.lastEventAtMs = yield* nowMs();
    state.lastEventSummary = truncate(input.summary, 280);
    totalBypassedEventCount += 1;
  });

  const dispatchToLane: BotSupervisionLaneService["Service"]["dispatchToLane"] = Effect.fn(
    "BotSupervisionLaneService.dispatchToLane",
  )(function* (input) {
    const targetThreadId = targetThreadIdOf(input.targetThreadId);
    const shell = yield* projections
      .getThreadShell(targetThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell === null || shell.deletedAt !== null) return false;

    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null) return false;
    const autoRemediate = input.autoRemediate ?? settings.botAutoRemediate;

    const laneThreadId = botLaneThreadIdFor(targetThreadId);
    const existingLane = yield* projections
      .getThreadShell(laneThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    const laneExists = existingLane !== null && existingLane.deletedAt === null;

    const eventText = laneEventText({
      targetThreadId,
      targetTitle: shell.title,
      summary: input.summary,
      outcome: input.outcome,
      text: input.text,
      autoRemediate,
    });
    // A launch delivers the event as its single initial message; an existing lane gets a queued
    // follow-up instead. This keeps lazy creation to exactly one LLM run.
    const ensured = yield* ensureLane({
      targetThreadId,
      ...(laneExists ? {} : { prompt: eventText }),
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Bot supervision lane ensure failed", {
          targetThreadId,
          reason: error.reason,
        }).pipe(Effect.as(null)),
      ),
    );
    if (ensured === null) return false;

    if (!laneExists) {
      // The event rode along with lane creation (or with ensureLane's own queued send).
      yield* bumpBypassed({
        targetThreadId,
        targetTitle: shell.title,
        summary: input.summary,
      });
      return true;
    }

    const anchor = yield* laneStore
      .buildRecoveryAnchor(targetThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    const text = dispatchText({
      targetThreadId,
      targetTitle: shell.title,
      summary: input.summary,
      outcome: input.outcome,
      text: input.text,
      anchor,
      autoRemediate,
    });
    const sendId = yield* randomId();
    return yield* threadManagement
      .sendToThread({
        projectId: ensured.projectId,
        threadId: ensured.laneThreadId,
        commandId: CommandId.make(`bot-lane-dispatch:${ensured.laneThreadId}:${sendId}`),
        messageId: MessageId.make(`bot-lane-dispatch-msg:${ensured.laneThreadId}:${sendId}`),
        text,
        attachments: [],
        mode: "queue",
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Bot supervision lane dispatch failed", {
                targetThreadId,
                laneThreadId: ensured.laneThreadId,
                cause,
              }).pipe(Effect.as(false)),
        ),
        Effect.tap((delivered) =>
          delivered
            ? bumpBypassed({
                targetThreadId,
                targetTitle: shell.title,
                summary: input.summary,
              })
            : Effect.void,
        ),
      );
  });

  const recordBypassedEvent: BotSupervisionLaneService["Service"]["recordBypassedEvent"] =
    Effect.fn("BotSupervisionLaneService.recordBypassedEvent")(function* (input) {
      const targetThreadId = targetThreadIdOf(input.targetThreadId);
      const shell = yield* projections
        .getThreadShell(targetThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      yield* bumpBypassed({
        targetThreadId,
        targetTitle: shell?.title ?? String(targetThreadId),
        summary: input.summary,
      });
    });

  const trimInbox = () => {
    if (inbox.length <= MAX_INBOX_ITEMS) return;
    const excess = inbox.length - MAX_INBOX_ITEMS;
    const resolved = inbox.filter((entry) => entry.resolvedAtMs !== null).slice(0, excess);
    const remove = new Set(resolved.map((entry) => entry.id));
    if (remove.size < excess) {
      for (const entry of inbox) {
        if (remove.size >= excess) break;
        remove.add(entry.id);
      }
    }
    for (let index = inbox.length - 1; index >= 0; index -= 1) {
      const entry = inbox[index]!;
      if (remove.has(entry.id)) inbox.splice(index, 1);
    }
  };

  const recordEscalation: BotSupervisionLaneService["Service"]["recordEscalation"] = Effect.fn(
    "BotSupervisionLaneService.recordEscalation",
  )(function* (input) {
    const targetThreadId = targetThreadIdOf(input.targetThreadId);
    const state = stateFor(targetThreadId, input.targetTitle);
    state.escalatedEventCount += 1;
    totalEscalatedEventCount += 1;
    const dedupeKey =
      input.dedupeKey ??
      `${input.kind}\0${String(targetThreadId)}\0${String(input.requestId ?? input.summary)}`;
    const existing = inbox.find(
      (entry) => entry.dedupeKey === dedupeKey && entry.resolvedAtMs === null,
    );
    if (existing !== undefined) {
      existing.summary = input.summary;
      state.lastEventAtMs = yield* nowMs();
      state.lastEventSummary = truncate(input.summary, 280);
      return;
    }
    const atMs = yield* nowMs();
    inboxSequence += 1;
    inbox.push({
      id: `bot-router-inbox:${inboxSequence}`,
      kind: input.kind,
      dedupeKey,
      targetThreadId,
      targetTitle: input.targetTitle,
      laneThreadId: state.laneThreadId,
      summary: input.summary,
      detail: input.detail ?? null,
      requestId: input.requestId ?? null,
      createdAtMs: atMs,
      resolvedAtMs: null,
    });
    state.lastEventAtMs = atMs;
    state.lastEventSummary = truncate(input.summary, 280);
    trimInbox();
    // A milestone or escalation is worth flushing so a later recovery anchor sees it.
    yield* laneStore
      .syncLane({
        threadId: targetThreadId,
        laneThreadId: state.laneThreadId,
        flushReason: "router_escalation",
      })
      .pipe(Effect.ignore);
  });

  const resolveInboxItems: BotSupervisionLaneService["Service"]["resolveInboxItems"] = Effect.fn(
    "BotSupervisionLaneService.resolveInboxItems",
  )(function* (input) {
    const targetThreadId = targetThreadIdOf(input.targetThreadId);
    const resolvedAtMs = yield* nowMs();
    for (const entry of inbox) {
      if (entry.resolvedAtMs !== null) continue;
      if (entry.targetThreadId !== targetThreadId) continue;
      if (input.kinds !== undefined && !input.kinds.includes(entry.kind)) continue;
      if (input.requestId !== undefined && entry.requestId !== input.requestId) continue;
      entry.resolvedAtMs = resolvedAtMs;
    }
  });

  const dismissInboxItem: BotSupervisionLaneService["Service"]["dismissInboxItem"] = Effect.fn(
    "BotSupervisionLaneService.dismissInboxItem",
  )(function* (itemId) {
    const entry = inbox.find((candidate) => candidate.id === itemId);
    if (entry === undefined || entry.resolvedAtMs !== null) {
      return { ok: false } satisfies BotRouterDismissInboxItemResult;
    }
    entry.resolvedAtMs = yield* nowMs();
    return { ok: true } satisfies BotRouterDismissInboxItemResult;
  });

  const toInboxItem = (entry: InboxEntry): BotRouterInboxItem => ({
    id: entry.id,
    kind: entry.kind,
    targetThreadId: entry.targetThreadId,
    targetTitle: entry.targetTitle,
    laneThreadId: entry.laneThreadId,
    summary: entry.summary,
    detail: entry.detail,
    requestId: entry.requestId,
    createdAt: IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(entry.createdAtMs))),
    resolvedAt:
      entry.resolvedAtMs === null
        ? null
        : IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(entry.resolvedAtMs))),
  });

  const laneSummaryFor = Effect.fnUntraced(function* (
    shell: OrchestrationV2ThreadShell,
    byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
  ) {
    const laneThreadId = botLaneThreadIdFor(shell.id);
    const laneShell =
      byId.get(laneThreadId) ??
      (yield* projections.getThreadShell(laneThreadId).pipe(Effect.orElseSucceed(() => null)));
    const state = lanes.get(shell.id);
    const lanePath =
      state?.lanePath ??
      (yield* laneStore.lanePathFor(shell.id).pipe(Effect.orElseSucceed(() => null)));
    return {
      targetThreadId: shell.id,
      laneThreadId,
      targetTitle: shell.title,
      laneStatus: (laneShell?.status ?? null) as OrchestrationV2ShellThreadStatus | null,
      laneExists: laneShell !== null && laneShell.deletedAt === null,
      bypassedEventCount: NonNegativeInt.make(state?.bypassedEventCount ?? 0),
      escalatedEventCount: NonNegativeInt.make(state?.escalatedEventCount ?? 0),
      lastEventAt:
        state?.lastEventAtMs === null || state?.lastEventAtMs === undefined
          ? null
          : IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(state.lastEventAtMs))),
      lastEventSummary: state?.lastEventSummary ?? null,
      lanePath,
    } satisfies BotSupervisionLaneSummary;
  });

  const getRouterOverview: BotSupervisionLaneService["Service"]["getRouterOverview"] = Effect.fn(
    "BotSupervisionLaneService.getRouterOverview",
  )(function* () {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    const now = yield* DateTime.now;
    const snapshot = yield* projections
      .getShellSnapshot({ location: "active" })
      .pipe(Effect.orElseSucceed(() => null));
    const threads = snapshot?.threads ?? [];
    const byId = new Map(threads.map((shell) => [shell.id, shell]));
    const botThreadId = settings?.botThreadId ?? null;

    // A snapshot is authoritative for active supervision: drop in-memory states for threads that
    // were deleted, archived, unwatched, or excluded. Global totals stay as lifetime counters.
    if (snapshot !== null && settings !== null) {
      const activeTargetIds = new Set(
        threads
          .filter((shell) => isSupervisedTarget(shell, settings))
          .map((shell) => String(shell.id)),
      );
      for (const targetThreadId of lanes.keys()) {
        if (!activeTargetIds.has(String(targetThreadId))) lanes.delete(targetThreadId);
      }
    }

    let routerContextTokens: number | null = null;
    let routerContextWindowTokens: number | null = null;
    if (botThreadId !== null) {
      const records = yield* projections
        .getThreadRecords(botThreadId, ["providerTurns"], {
          latestProviderTurnUsageOnly: true,
        })
        .pipe(Effect.orElseSucceed(() => null));
      const usage = records?.providerTurns[0]?.tokenUsage;
      if (usage !== undefined) {
        routerContextTokens = usage.usedTokens;
        const maxTokens = usage.maxTokens ?? null;
        routerContextWindowTokens = maxTokens !== null && maxTokens > 0 ? maxTokens : null;
      }
    }

    const lanesOut: Array<BotSupervisionLaneSummary> =
      settings === null
        ? []
        : yield* Effect.forEach(
            threads.filter((shell) => isSupervisedTarget(shell, settings)),
            (shell) => laneSummaryFor(shell, byId),
            { concurrency: 1 },
          );

    const inboxItems = inbox
      .filter((entry) => entry.resolvedAtMs === null)
      .toSorted(
        (left, right) =>
          INBOX_PRIORITY[left.kind] - INBOX_PRIORITY[right.kind] ||
          right.createdAtMs - left.createdAtMs,
      )
      .map(toInboxItem);

    return {
      enabled: settings?.botEnabled ?? false,
      botThreadId,
      routerContextTokens:
        routerContextTokens === null ? null : NonNegativeInt.make(routerContextTokens),
      routerContextWindowTokens:
        routerContextWindowTokens === null ? null : PositiveInt.make(routerContextWindowTokens),
      totalBypassedEventCount: NonNegativeInt.make(totalBypassedEventCount),
      totalEscalatedEventCount: NonNegativeInt.make(totalEscalatedEventCount),
      inboxItems,
      lanes: lanesOut,
      updatedAt: IsoDateTime.make(DateTime.formatIso(now)),
    } satisfies BotRouterOverviewSnapshot;
  });

  return BotSupervisionLaneService.of({
    ensureLane,
    dispatchToLane,
    recordBypassedEvent,
    recordEscalation,
    resolveInboxItems,
    dismissInboxItem,
    getRouterOverview,
  });
});

export const layer = Layer.effect(BotSupervisionLaneService, make);
