import { isManagedExecutionThread } from "../orchestration-v2/managedExecutionThread.ts";
import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationProjectShell,
  type OrchestrationV2NotificationSource,
  type OrchestrationV2RunStatus,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type PullRequestListEntry,
  type PullRequestListResult,
  type ServerSettings,
  type ThreadId,
  type ThreadPullRequestKey,
  type ThreadPullRequestLink,
  TrimmedNonEmptyString,
  effectiveBotName,
  botLaneThreadIdFor,
  isBotLaneThreadId,
} from "@t3tools/contracts";
import { modelSelectionCommandType, modelSelectionsEqual } from "@t3tools/shared/model";
import { routineSpan } from "@t3tools/shared/routineSpan";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { isTerminalRunStatus } from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as PullRequestWatchService from "../pullRequest/PullRequestWatchService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  isRewatchableAutoMergeCancellation,
  normalizeThreadPullRequestKey,
  threadPullRequestKeyOf,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as BotIssueTriageService from "./BotIssueTriageService.ts";
import * as BotMemoryEvolutionService from "./BotMemoryEvolutionService.ts";
import * as BotMemoryService from "./BotMemoryService.ts";
import * as BotService from "./BotService.ts";
import * as BotSupervisionLaneService from "./BotSupervisionLaneService.ts";
import * as BotWatchdogService from "./BotWatchdogService.ts";
import { BOT_FOLDER, buildBotAgentsMd, formatBotReplyLanguageDirective } from "./botCharter.ts";
import {
  isAutoWatchableOpenPullRequest,
  isPostUnwatchConflictCandidate,
  isSettledThreadShell,
  isThreadActivelyRunning,
} from "./botSupervisionReconcile.ts";

const PR_SWEEP_INTERVAL: Duration.Input = "10 minutes";
const PR_SWEEP_INTERVAL_MS = 10 * 60_000;
const PR_DISCOVERY_MAX_BACKOFF_MS = 60 * 60_000;
const STALE_RUN_SWEEP_INTERVAL: Duration.Input = "5 minutes";
const ISSUE_TRIAGE_SWEEP_INTERVAL: Duration.Input = "5 minutes";
const MEMORY_EMBEDDING_BACKFILL_INTERVAL: Duration.Input = "5 minutes";
const MEMORY_DREAM_SWEEP_INTERVAL: Duration.Input = "12 hours";
const STALE_RUN_THRESHOLD_MS = 20 * 60_000;
const PR_DISCOVERY_LIMIT = 20;
const PR_DISCOVERY_PROJECT_CONCURRENCY = 2;
const PR_DISCOVERY_MAX_BACKGROUND_TARGETS_PER_SWEEP = 6;
const MAX_AUTO_ATTACHED_WATCHES = 500;
const MAX_EMPTY_DISCOVERY_BACKOFF_ENTRIES = 1_000;
/** Every run status for which `!isTerminalRunStatus(status)` holds, so the status index answers the read. */
const NON_TERMINAL_RUN_STATUSES = [
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
] as const satisfies ReadonlyArray<OrchestrationV2RunStatus>;

type MonitorNotificationSource = Extract<
  OrchestrationV2NotificationSource,
  { readonly kind: "monitor" }
>;

interface SettingsSnapshot {
  readonly botEnabled: boolean;
  readonly botGlobalSupervision: boolean;
  readonly botThreadId: ThreadId | null;
  readonly botName: string;
  readonly botModelSelection: ModelSelection | null;
  readonly botLaneModelSelection: ModelSelection | null;
}

type PullRequestWatchIdentity = Pick<
  ThreadPullRequestKey,
  "host" | "repository" | "number" | "target"
>;

interface DiscoveryTargetState {
  readonly sweeps: number;
  readonly recordedAtMs: number;
  readonly nextSweepAtMs: number;
  readonly activitySignature: string;
  readonly watchedPrIdentities: ReadonlyArray<PullRequestWatchIdentity>;
}

interface ActionableOrphanPullRequest {
  readonly project: OrchestrationProjectShell;
  readonly pr: PullRequestListEntry;
  readonly issues: ReadonlyArray<string>;
  readonly thread?: OrchestrationV2ThreadShell | undefined;
}

interface StaleThreadCandidate {
  readonly thread: OrchestrationV2ThreadShell;
  readonly staleKey: string;
  readonly elapsedMinutes: number;
}

export class BotSweeper extends Context.Service<
  BotSweeper,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/assistant/BotSweeper") {}

function toEpochMillis(value: DateTime.Utc | string | null | undefined): number | null {
  if (value == null) return null;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return DateTime.toEpochMillis(value);
}

function isTopLevelActiveThread(shell: OrchestrationV2ThreadShell, botThreadId: ThreadId): boolean {
  return (
    shell.id !== botThreadId &&
    shell.deletedAt === null &&
    shell.archivedAt === null &&
    shell.lineage.relationshipToParent !== "subagent" &&
    shell.lineage.sideChat !== true
  );
}

function isSupervisedTopLevelThread(
  shell: OrchestrationV2ThreadShell,
  settings: Pick<
    ServerSettings,
    "botThreadId" | "botGlobalSupervision" | "botWatchedThreadIds" | "botExcludedThreadIds"
  >,
): boolean {
  if (settings.botThreadId === null) return false;
  // Supervision lanes are monitored by the watchdog as their own target kind.
  if (isBotLaneThreadId(shell.id)) return false;
  // A task delegated from a linked environment is supervised and continued by its parent.
  if (isManagedExecutionThread(shell) || shell.delegatedFrom != null) return false;
  if (!isTopLevelActiveThread(shell, settings.botThreadId)) return false;
  if (isSettledThreadShell(shell)) return false;
  if (settings.botExcludedThreadIds.includes(shell.id)) return false;
  return settings.botGlobalSupervision || settings.botWatchedThreadIds.includes(shell.id);
}

/** Whether a monitor wake about this pull request backs the source. */
function monitorSourceCoversPullRequest(
  source: MonitorNotificationSource,
  key: ReturnType<typeof normalizeThreadPullRequestKey>,
): boolean {
  return [source.pullRequest, ...(source.otherPullRequests ?? [])].some(
    (stamp) => stamp !== undefined && threadPullRequestKeysEqual(key, stamp),
  );
}

function actionableIssuesForPullRequest(pr: PullRequestListEntry): ReadonlyArray<string> {
  const issues: Array<string> = [];
  if (pr.checksState === "failing") issues.push("CI checks failing");
  if (pr.mergeability === "conflicting") issues.push("merge conflicts");
  if (pr.reviewDecision === "changes-requested") issues.push("changes requested");
  return issues;
}

function formatOrphanPrWake(
  botName: string,
  items: ReadonlyArray<ActionableOrphanPullRequest>,
  autoRemediate: boolean,
  environmentId: Parameters<typeof formatThreadLink>[0]["environmentId"],
  replyLanguage: ServerSettings["botReplyLanguage"],
): string {
  const guidance = autoRemediate
    ? "Launch or reuse a worktree thread on the PR branch (`t3_thread_launch` / `t3_thread_send`) to inspect and remediate these issues, then report back to the user."
    : "Inspect the PR with `pull_request_read` and report the issues to the user for direction.";
  const lines = items.map(({ project, pr, issues, thread }) => {
    const threadPart =
      thread === undefined
        ? ""
        : `, thread: ${formatThreadLink({ environmentId, threadId: thread.id }, thread.title)}`;
    return `- ${pr.repository}#${pr.number} "${pr.title}" (${pr.url}, projectId: ${project.id}, branch: \`${pr.headBranch}\`${threadPart}): ${issues.join(", ")}.`;
  });
  return [
    `${effectiveBotName(botName)} PR auto-discovery found authored pull request(s) needing attention (now watched):`,
    "",
    ...lines,
    "",
    guidance,
    formatBotReplyLanguageDirective(replyLanguage),
  ].join("\n");
}

function formatStaleRunWake(
  botName: string,
  items: ReadonlyArray<StaleThreadCandidate>,
  environmentId: Parameters<typeof formatThreadLink>[0]["environmentId"],
  replyLanguage: ServerSettings["botReplyLanguage"],
): string {
  const lines = items.map(({ thread, elapsedMinutes }) => {
    const link = formatThreadLink({ environmentId, threadId: thread.id }, thread.title);
    return `- ${link} (${thread.id}): Running with no activity for ${elapsedMinutes} minutes. Inspect with \`t3_thread_read\` to see if it is stalled, then recover or alert the user.`;
  });
  return [
    `${effectiveBotName(botName)} stale run watchdog detected potentially stalled thread(s):`,
    "",
    ...lines,
    "",
    formatBotReplyLanguageDirective(replyLanguage),
  ].join("\n");
}

function sameOptionalModelSelection(
  left: ModelSelection | null,
  right: ModelSelection | null,
): boolean {
  if (left === null && right === null) return true;
  return left !== null && right !== null && modelSelectionsEqual(left, right);
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const pullRequestWatches = yield* PullRequestWatchService.PullRequestWatchService;
  const engine = yield* Orchestrator.OrchestratorV2;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const botService = yield* BotService.BotService;
  const watchdog = yield* Effect.serviceOption(BotWatchdogService.BotWatchdogService);
  const laneService = yield* Effect.serviceOption(
    BotSupervisionLaneService.BotSupervisionLaneService,
  );
  const issueTriage = yield* Effect.serviceOption(BotIssueTriageService.BotIssueTriageService);
  const memoryEvolution = yield* Effect.serviceOption(
    BotMemoryEvolutionService.BotMemoryEvolutionService,
  );
  const botMemory = yield* Effect.serviceOption(BotMemoryService.BotMemoryService);
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const random = yield* SecureRandom.SecureRandom;

  const autoAttachedWatches = new Set<string>();
  const rememberAutoAttachedWatch = (key: string) => {
    autoAttachedWatches.delete(key);
    autoAttachedWatches.add(key);
    if (autoAttachedWatches.size > MAX_AUTO_ATTACHED_WATCHES) {
      const oldest = autoAttachedWatches.values().next().value;
      if (oldest !== undefined) autoAttachedWatches.delete(oldest);
    }
  };
  const readThreadShellChecked = (threadId: ThreadId) =>
    projections.getThreadShell(threadId).pipe(
      Effect.map((shell) => ({ ok: true as const, shell })),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed({ ok: false as const }),
      ),
    );
  type PullRequestThreadLinks = {
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
  };
  const readPullRequestThreadLinks = (options?: { readonly watchedOnly?: boolean }) =>
    typeof projections.getThreadsWithPullRequests === "function"
      ? projections.getThreadsWithPullRequests(undefined, options).pipe(
          Effect.map((threads): ReadonlyArray<PullRequestThreadLinks> => threads),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
          ),
        )
      : Effect.succeed(null);
  const isLiveSupervisedShell = (shell: OrchestrationV2ThreadShell | null) =>
    shell !== null &&
    shell.deletedAt === null &&
    shell.archivedAt === null &&
    !isSettledThreadShell(shell);
  const isSupervisedTargetStillEligible = Effect.fn("BotSweeper.isSupervisedTargetStillEligible")(
    function* (targetThreadId: ThreadId) {
      const shellRead = yield* readThreadShellChecked(targetThreadId);
      if (!(shellRead.ok && isLiveSupervisedShell(shellRead.shell))) return false;
      const latest = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
      return (
        latest !== null &&
        latest.botEnabled &&
        latest.botThreadId !== null &&
        latest.botThreadId !== targetThreadId &&
        !latest.botExcludedThreadIds.includes(targetThreadId) &&
        (latest.botGlobalSupervision || latest.botWatchedThreadIds.includes(targetThreadId))
      );
    },
  );
  const isBotStillSupervisingOrphans = Effect.fn("BotSweeper.isBotStillSupervisingOrphans")(
    function* (botThreadId: ThreadId) {
      const shellRead = yield* readThreadShellChecked(botThreadId);
      if (!(shellRead.ok && isLiveSupervisedShell(shellRead.shell))) return false;
      const latest = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
      return (
        latest !== null &&
        latest.botEnabled &&
        latest.botGlobalSupervision &&
        latest.botThreadId === botThreadId
      );
    },
  );
  const alertedStaleRuns = new Set<string>();
  const unlinkingPullRequests = new Set<string>();
  const discoveryStateByTarget = new Map<string, DiscoveryTargetState>();
  const rememberDiscoveryTargetState = (targetKey: string, entry: DiscoveryTargetState) => {
    discoveryStateByTarget.delete(targetKey);
    if (discoveryStateByTarget.size >= MAX_EMPTY_DISCOVERY_BACKOFF_ENTRIES) {
      const oldest = discoveryStateByTarget.keys().next().value;
      if (oldest !== undefined) discoveryStateByTarget.delete(oldest);
    }
    discoveryStateByTarget.set(targetKey, entry);
  };
  let backgroundDiscoveryCursor = 0;
  const charterSyncMutex = yield* Semaphore.make(1);
  let latestCharterSettings: ServerSettings | null = null;
  let lastSnapshot: SettingsSnapshot | null = null;

  const unlinkMergedBotPullRequests = Effect.fn("BotSweeper.unlinkMergedBotPullRequests")(
    function* (botThreadId: ThreadId, links: ReadonlyArray<ThreadPullRequestLink>) {
      const pending: Array<{
        readonly unlinkKey: string;
        readonly key: ReturnType<typeof normalizeThreadPullRequestKey>;
      }> = [];
      // Read only the live runs and their monitor wakes, not the whole Bot thread history.
      let activeMonitorSources: ReadonlyArray<MonitorNotificationSource> | null | undefined;
      const readActiveMonitorSources = Effect.gen(function* () {
        const active = yield* projections.getThreadRecords(botThreadId, ["runs"], {
          runStatuses: NON_TERMINAL_RUN_STATUSES,
        });
        if (active.runs.length === 0) return [] as ReadonlyArray<MonitorNotificationSource>;
        const messages = yield* projections.getThreadRecords(botThreadId, ["messages"], {
          messageIds: active.runs.map((run) => run.userMessageId),
          monitorNotificationsOnly: true,
        });
        const byId = new Map(messages.messages.map((message) => [message.id, message]));
        return active.runs.flatMap((run) => {
          const source = byId.get(run.userMessageId)?.notification?.source;
          return source?.kind === "monitor" ? [source] : [];
        });
      }).pipe(Effect.orElseSucceed(() => null));
      for (const link of visibleThreadPullRequests(links)) {
        // Leave watched links until PullRequestWatchReactor ends the watch and wakes Bot.
        if (link.snapshot?.state !== "merged" || link.watch !== undefined) continue;
        const key = normalizeThreadPullRequestKey(link);
        // A wake queued when the watch ended may still wait behind Bot's busy run. Unlinking now
        // would make its monitor stamp stale and cancel it; prune again once that run ends.
        if (link.endedWatch !== undefined) {
          if (activeMonitorSources === undefined) {
            activeMonitorSources = yield* readActiveMonitorSources;
          }
          // A failed read keeps the link so a later sweep can re-check it.
          if (
            activeMonitorSources === null ||
            activeMonitorSources.some((source) => monitorSourceCoversPullRequest(source, key))
          ) {
            continue;
          }
        }
        const unlinkKey = `${botThreadId}\0${threadPullRequestKeyOf(key)}`;
        if (unlinkingPullRequests.has(unlinkKey)) continue;
        unlinkingPullRequests.add(unlinkKey);
        pending.push({ unlinkKey, key });
      }
      if (pending.length === 0) return;
      yield* Effect.forEach(
        pending,
        ({ unlinkKey, key }) =>
          Effect.gen(function* () {
            const uuid = yield* random.uuidV4().pipe(Effect.orDie);
            yield* engine
              .dispatch({
                type: "thread.pull-request.unlink",
                commandId: CommandId.make(`server:bot-pr-unlink:${botThreadId}:${uuid}`),
                threadId: botThreadId,
                ...key,
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.interrupt
                    : Effect.logWarning("unlinking merged Bot pull request failed", {
                        botThreadId,
                        pullRequest: threadPullRequestKeyOf(key),
                        cause,
                      }),
                ),
              );
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                unlinkingPullRequests.delete(unlinkKey);
              }),
            ),
          ),
        { discard: true },
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            for (const { unlinkKey } of pending) {
              unlinkingPullRequests.delete(unlinkKey);
            }
          }),
        ),
      );
    },
  );

  const pruneMergedBotPullRequests = Effect.fn("BotSweeper.pruneMergedBotPullRequests")(function* (
    botThreadId: ThreadId,
    shell?: OrchestrationV2ThreadShell,
  ) {
    const botShell =
      shell ??
      (yield* projections.getThreadShell(botThreadId).pipe(Effect.orElseSucceed(() => null)));
    if (botShell === null || botShell.deletedAt !== null || botShell.archivedAt !== null) {
      return;
    }
    yield* unlinkMergedBotPullRequests(botThreadId, threadPullRequestsOf(botShell));
  });

  const resolveBotWorkspaceDir = Effect.fnUntraced(function* (
    settings?: ServerSettings,
    knownShell?: OrchestrationV2ThreadShell | null,
  ) {
    const botThreadId = settings?.botThreadId ?? null;
    const botShell =
      knownShell !== undefined
        ? knownShell
        : botThreadId !== null
          ? yield* projections.getThreadShell(botThreadId).pipe(Effect.orElseSucceed(() => null))
          : null;
    if (botShell?.worktreePath != null && botShell.worktreePath.length > 0) {
      return botShell.worktreePath;
    }
    const scratchRoot = yield* managedFolders.scratchRoot;
    return Option.isSome(scratchRoot)
      ? path.join(scratchRoot.value, BOT_FOLDER)
      : path.resolve(config.baseDir, BOT_FOLDER);
  });

  const syncCharterIfNeeded = Effect.fn("BotSweeper.syncCharterIfNeeded")(function* () {
    yield* charterSyncMutex.withPermit(
      Effect.gen(function* () {
        const settings = latestCharterSettings;
        if (settings === null || !settings.botEnabled) return;
        const botWorkspaceDir = yield* resolveBotWorkspaceDir(settings);
        const agentsPath = path.join(botWorkspaceDir, "AGENTS.md");
        const existing = yield* fileSystem.readFileString(agentsPath).pipe(
          Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot charter read failed", { agentsPath, cause }).pipe(
                  Effect.as(undefined),
                ),
          ),
        );
        // The workspace owns AGENTS.md; never create it before BotService initializes the workspace.
        if (existing === null || existing === undefined) return;
        const expected = buildBotAgentsMd({
          botName: settings.botName,
          globalSupervision: settings.botGlobalSupervision,
          autoRemediate: settings.botAutoRemediate,
          customInstructions: settings.botCustomInstructions,
          threadMemoryHandoff: settings.botThreadMemoryHandoff,
          replyLanguage: settings.botReplyLanguage,
          worktreeReuse: settings.botWorktreeReuse,
        });
        if (existing === expected) return;
        if (latestCharterSettings !== settings) return;
        yield* fileSystem
          .writeFileString(agentsPath, expected)
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("Bot live charter sync failed", { agentsPath, cause }),
            ),
          );
      }),
    );
  });

  const dispatchMonitorWake = Effect.fn("BotSweeper.dispatchMonitorWake")(function* (input: {
    readonly botThreadId: ThreadId;
    readonly kind: "pr-discovery" | "stale-runs";
    readonly outcome: "updated" | "failed";
    readonly summary: string;
    readonly text: string;
  }) {
    const uuid = yield* random.uuidV4().pipe(Effect.orDie);
    yield* engine
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:bot-${input.kind}:${input.botThreadId}:${uuid}`),
        threadId: input.botThreadId,
        messageId: MessageId.make(`message:bot-${input.kind}:${input.botThreadId}:${uuid}`),
        text: input.text,
        notification: {
          source: { kind: "monitor" },
          outcome: input.outcome,
          summary: TrimmedNonEmptyString.make(input.summary),
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("dispatching Bot sweeper wake failed", {
                botThreadId: input.botThreadId,
                kind: input.kind,
                cause,
              }),
        ),
      );
  });

  // Untraced: runs on every settings update; skips immediately when Bot settings are unchanged.
  const syncSettings = Effect.fnUntraced(function* (settings: ServerSettings) {
    latestCharterSettings = settings;
    const prevSnapshot = lastSnapshot;
    const nextBotName = effectiveBotName(settings.botName);
    lastSnapshot = {
      botEnabled: settings.botEnabled,
      botGlobalSupervision: settings.botGlobalSupervision,
      botThreadId: settings.botThreadId,
      botName: nextBotName,
      botModelSelection: settings.botModelSelection,
      botLaneModelSelection: settings.botLaneModelSelection,
    };
    if (
      !settings.botEnabled ||
      (prevSnapshot !== null && prevSnapshot.botGlobalSupervision !== settings.botGlobalSupervision)
    ) {
      discoveryStateByTarget.clear();
    }

    if (Option.isSome(issueTriage)) {
      yield* issueTriage.value.syncSettings(settings).pipe(Effect.ignore);
    }

    if (
      settings.botEnabled &&
      (prevSnapshot === null || !prevSnapshot.botEnabled || settings.botThreadId === null)
    ) {
      yield* botService.ensure({}).pipe(Effect.ignore);
    }

    if (settings.botEnabled) {
      yield* syncCharterIfNeeded();
    }

    if (settings.botThreadId !== null) {
      const botThreadId = settings.botThreadId;
      if (prevSnapshot !== null && prevSnapshot.botThreadId !== botThreadId) {
        yield* pruneMergedBotPullRequests(botThreadId);
      }
      const nameChanged = prevSnapshot !== null && prevSnapshot.botName !== nextBotName;
      const modelSettingChanged =
        prevSnapshot !== null
          ? !sameOptionalModelSelection(prevSnapshot.botModelSelection, settings.botModelSelection)
          : settings.botModelSelection !== null;
      const laneModelSettingChanged =
        prevSnapshot !== null
          ? !sameOptionalModelSelection(
              prevSnapshot.botLaneModelSelection,
              settings.botLaneModelSelection,
            )
          : settings.botLaneModelSelection !== null;
      if (laneModelSettingChanged && Option.isSome(laneService)) {
        yield* laneService.value.syncLaneModels().pipe(Effect.ignore);
      }

      if (nameChanged || modelSettingChanged) {
        const botShell = yield* projections
          .getThreadShell(botThreadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (botShell === null || botShell.deletedAt === null) {
          if (nameChanged) {
            const nextTitle = TrimmedNonEmptyString.make(nextBotName);
            if (botShell === null || botShell.title !== nextTitle) {
              const uuid = yield* random.uuidV4().pipe(Effect.orDie);
              yield* engine
                .dispatch({
                  type: "thread.metadata.update",
                  commandId: CommandId.make(`server:bot-title:${botThreadId}:${uuid}`),
                  threadId: botThreadId,
                  title: nextTitle,
                })
                .pipe(
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause)
                      ? Effect.interrupt
                      : Effect.logWarning("Bot live title sync failed", {
                          botThreadId,
                          cause,
                        }),
                  ),
                );
            }
          }

          if (modelSettingChanged) {
            let targetModelSelection = settings.botModelSelection;
            if (targetModelSelection === null && botShell !== null) {
              const registry = providerRegistry;
              if (Option.isSome(registry)) {
                targetModelSelection = BotService.resolveBotModelSelection({
                  settings,
                  providers: yield* registry.value.getProviders,
                  projectId: botShell.projectId,
                  now: DateTime.toEpochMillis(yield* DateTime.now),
                });
              }
            }
            if (
              targetModelSelection !== null &&
              (botShell === null ||
                !modelSelectionsEqual(botShell.modelSelection, targetModelSelection))
            ) {
              const commandType =
                botShell !== null
                  ? modelSelectionCommandType(botShell.providerInstanceId, targetModelSelection)
                  : ("thread.model-selection.set" as const);
              const uuid = yield* random.uuidV4().pipe(Effect.orDie);
              yield* engine
                .dispatch({
                  type: commandType,
                  commandId: CommandId.make(`server:bot-model:${botThreadId}:${uuid}`),
                  threadId: botThreadId,
                  modelSelection: targetModelSelection,
                })
                .pipe(
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause)
                      ? Effect.interrupt
                      : Effect.logWarning("Bot live model sync failed", {
                          botThreadId,
                          cause,
                        }),
                  ),
                );
            }
            if (
              Option.isSome(laneService) &&
              targetModelSelection !== null &&
              botShell !== null &&
              modelSelectionsEqual(botShell.modelSelection, targetModelSelection)
            ) {
              yield* laneService.value.syncLaneModels().pipe(Effect.ignore);
            }
          }
        }
      }
    }
  });

  const sweepAuthoredPullRequests = Effect.fn("BotSweeper.sweepAuthoredPullRequests", {
    attributes: routineSpan,
  })(
    function* () {
      const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (settings === null || !settings.botEnabled || settings.botThreadId === null) {
        return;
      }
      if (
        Option.isSome(laneService) &&
        typeof laneService.value.pruneStaleInboxEntries === "function"
      ) {
        yield* laneService.value.pruneStaleInboxEntries().pipe(Effect.ignore);
      }
      if (!(yield* backgroundPolicy.shouldRunHostWork)) return;

      const botThreadId = settings.botThreadId;
      const botShell = yield* projections
        .getThreadShell(botThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      // A deleted or archived Bot thread has nothing to supervise, and watching it would fail.
      if (botShell === null || botShell.deletedAt !== null || botShell.archivedAt !== null) return;
      // Merged links are pruned even with global supervision off; it only gates discovery below.
      yield* pruneMergedBotPullRequests(botThreadId, botShell);
      if (!settings.botGlobalSupervision && settings.botWatchedThreadIds.length === 0) return;

      const excludedIds = new Set(settings.botExcludedThreadIds);
      const candidateWatchedIds = settings.botWatchedThreadIds.filter(
        (id) => id !== botThreadId && !isBotLaneThreadId(id) && !excludedIds.has(id),
      );
      if (!settings.botGlobalSupervision && candidateWatchedIds.length === 0) return;
      const candidateWatchedIdSet = settings.botGlobalSupervision
        ? null
        : new Set(candidateWatchedIds);
      const snapshotEffect = projections.getShellSnapshot(
        settings.botGlobalSupervision
          ? { location: "active", listedOnly: true, unsettledOnly: true }
          : {
              location: "active",
              listedOnly: true,
              unsettledOnly: true,
              threadIds: candidateWatchedIds,
            },
      );
      // Every PR-link consumer also looks at subagent, lane, and settled threads, so read those
      // through the pull-request index instead of loading full shells.
      const [snapshot, indexedPullRequestThreads] = yield* Effect.all(
        [
          snapshotEffect.pipe(Effect.orElseSucceed(() => null)),
          readPullRequestThreadLinks(),
        ] as const,
        { concurrency: "unbounded" },
      );
      const pullRequestThreads =
        indexedPullRequestThreads ??
        (yield* projections.getShellSnapshot({ location: "active" }).pipe(
          Effect.orElseSucceed(() => null),
          Effect.map((fallback) =>
            fallback === null
              ? null
              : fallback.threads.filter(
                  (thread) => thread.deletedAt === null && thread.archivedAt === null,
                ),
          ),
        ));
      const allPullRequestThreads = pullRequestThreads ?? [];
      const activeThreads =
        snapshot === null
          ? []
          : snapshot.threads.filter(
              (thread) =>
                thread.deletedAt === null &&
                thread.archivedAt === null &&
                (candidateWatchedIdSet === null || candidateWatchedIdSet.has(thread.id)),
            );
      const activeThreadLinkViews =
        candidateWatchedIdSet === null
          ? allPullRequestThreads
          : allPullRequestThreads.filter((thread) => candidateWatchedIdSet.has(thread.id));
      const pullRequestThreadById = new Map(
        allPullRequestThreads.map((thread) => [thread.id, thread] as const),
      );

      const watchedPullRequestKeys = new Set<string>();
      const watchedPullRequestSources: Array<PullRequestWatchIdentity> = [];
      const rememberWatchedPullRequest = (source: PullRequestWatchIdentity) => {
        const key = threadPullRequestKeyOf(source);
        if (watchedPullRequestKeys.has(key)) return;
        watchedPullRequestKeys.add(key);
        watchedPullRequestSources.push(source);
      };
      const isPullRequestWatched = (source: PullRequestWatchIdentity): boolean =>
        watchedPullRequestKeys.has(threadPullRequestKeyOf(source)) ||
        watchedPullRequestSources.some((watched) => threadPullRequestKeysEqual(watched, source));
      for (const thread of allPullRequestThreads) {
        for (const link of threadPullRequestsOf(thread)) {
          if (link.watch != null) rememberWatchedPullRequest(link);
        }
      }

      // Local zero-LLM fallback: open linked PRs on supervised threads get watched from existing
      // thread snapshots so restarts and missed syncs cannot leave a PR unobserved.
      // Link keys may normalize a target from the URL that list entries omit; keep the links too.
      const stepAAttemptedLinks: Array<ThreadPullRequestLink> = [];
      for (const thread of activeThreads) {
        if (!isSupervisedTopLevelThread(thread, settings)) continue;
        for (const link of visibleThreadPullRequests(threadPullRequestsOf(thread))) {
          if (!isAutoWatchableOpenPullRequest(link)) continue;
          if (isPullRequestWatched(link)) continue;
          const prKey = threadPullRequestKeyOf(link);
          const attachKey = `${thread.id}:${prKey}`;
          if (autoAttachedWatches.has(attachKey) && !isRewatchableAutoMergeCancellation(link)) {
            continue;
          }
          if (!(yield* isSupervisedTargetStillEligible(thread.id))) continue;
          // Step B must not recreate a link that step A just failed to attach (e.g. concurrent
          // unlink) without requireExistingLink.
          stepAAttemptedLinks.push(link);
          yield* pullRequestWatches
            .setWatching({
              threadId: thread.id,
              projectId: thread.projectId,
              target: {
                url: link.url,
                host: link.host,
                repository: link.repository,
                number: link.number,
                ...(link.target === undefined ? {} : { target: link.target }),
              },
              watching: true,
              until: "merged",
              skipIfPreviouslyWatched: true,
              // Never recreate a link the user unlinked or dismissed since this sweep read it.
              requireExistingLink: true,
              verifyStillEligible: () => isSupervisedTargetStillEligible(thread.id),
            })
            .pipe(
              Effect.tap((result) =>
                Effect.sync(() => {
                  if (result.watching === true) {
                    rememberAutoAttachedWatch(attachKey);
                    rememberWatchedPullRequest(link);
                  }
                }),
              ),
              Effect.ignore,
            );
        }
      }

      const botWorkspaceDir = path.resolve(yield* resolveBotWorkspaceDir(settings, botShell));
      const projectShells = yield* projects.listShells().pipe(Effect.orElseSucceed(() => []));
      const candidateProjects = projectShells.filter(
        (project) =>
          project.repositoryIdentity != null &&
          path.resolve(project.workspaceRoot) !== botWorkspaceDir,
      );
      const projectsWithBranchThreads = new Set(
        activeThreads
          .filter(
            (thread) =>
              isSupervisedTopLevelThread(thread, settings) &&
              typeof thread.branch === "string" &&
              thread.branch.length > 0,
          )
          .map((thread) => thread.projectId),
      );
      const scopedProjects = settings.botGlobalSupervision
        ? candidateProjects.filter(
            (project) => project.archivedAt == null || projectsWithBranchThreads.has(project.id),
          )
        : candidateProjects.filter((project) => projectsWithBranchThreads.has(project.id));
      if (scopedProjects.length === 0) {
        discoveryStateByTarget.clear();
        return;
      }

      // Single-repository projects sharing a canonical repository need only one PR listing;
      // multi-root projects stay distinct so every tracked or configured root is still listed.
      type DiscoveryTarget = {
        readonly targetKey: string;
        project: OrchestrationProjectShell;
        readonly projectIds: Set<ProjectId>;
      };
      const discoveryTargets: Array<DiscoveryTarget> = [];
      const singleRepoTargetsByKey = new Map<string, DiscoveryTarget>();
      for (const project of scopedProjects) {
        const isSingleRepository =
          (project.trackedFolders?.length ?? 0) === 0 &&
          (project.workspaceConfig?.roots.length ?? 0) <= 1;
        const canonicalKey =
          isSingleRepository &&
          typeof project.repositoryIdentity?.canonicalKey === "string" &&
          project.repositoryIdentity.canonicalKey.length > 0
            ? project.repositoryIdentity.canonicalKey.toLowerCase()
            : null;
        if (canonicalKey !== null) {
          const existing = singleRepoTargetsByKey.get(canonicalKey);
          if (existing !== undefined) {
            existing.projectIds.add(project.id);
            if (existing.project.archivedAt != null && project.archivedAt == null) {
              existing.project = project;
            }
            continue;
          }
          const created: DiscoveryTarget = {
            targetKey: `repo:${canonicalKey}`,
            project,
            projectIds: new Set([project.id]),
          };
          singleRepoTargetsByKey.set(canonicalKey, created);
          discoveryTargets.push(created);
        } else {
          discoveryTargets.push({
            targetKey: `project:${project.id}`,
            project,
            projectIds: new Set([project.id]),
          });
        }
      }

      const sweepStartedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
      const supervisedThreadsByProject = new Map<ProjectId, Array<OrchestrationV2ThreadShell>>();
      for (const thread of activeThreads) {
        if (!isSupervisedTopLevelThread(thread, settings)) continue;
        const bucket = supervisedThreadsByProject.get(thread.projectId);
        if (bucket !== undefined) {
          bucket.push(thread);
        } else {
          supervisedThreadsByProject.set(thread.projectId, [thread]);
        }
      }
      const activitySignatureOf = (target: DiscoveryTarget): string => {
        const threadParts: Array<string> = [];
        for (const projectId of target.projectIds) {
          const threads = supervisedThreadsByProject.get(projectId);
          if (threads === undefined) continue;
          for (const thread of threads) {
            threadParts.push(
              `${thread.id}:${toEpochMillis(thread.updatedAt) ?? 0}:${thread.branch ?? ""}:${thread.status}`,
            );
          }
        }
        threadParts.sort();
        const linkParts: Array<string> = [];
        for (const thread of activeThreadLinkViews) {
          if (!target.projectIds.has(thread.projectId)) continue;
          for (const link of visibleThreadPullRequests(threadPullRequestsOf(thread))) {
            linkParts.push(
              `${threadPullRequestKeyOf(link)}:${link.snapshot?.state ?? ""}:${link.snapshot?.updatedAt ?? ""}`,
            );
          }
        }
        linkParts.sort();
        const rootParts = target.targetKey.startsWith("project:")
          ? [
              target.project.workspaceRoot,
              ...(target.project.trackedFolders ?? []).map((folder) => folder.path).toSorted(),
              ...(target.project.workspaceConfig?.roots ?? [])
                .map((root) => root.sourcePath)
                .toSorted(),
            ]
          : [];
        return JSON.stringify([threadParts, linkParts, rootParts]);
      };

      type ClassifiedDiscoveryTarget = DiscoveryTarget & {
        readonly activitySignature: string;
      };
      const activeTargetKeys = new Set<string>();
      const dirtyDiscoveryTargets: Array<ClassifiedDiscoveryTarget> = [];
      const backgroundDiscoveryCandidates = new Map<string, ClassifiedDiscoveryTarget>();
      for (const target of discoveryTargets) {
        activeTargetKeys.add(target.targetKey);
        const activitySignature = activitySignatureOf(target);
        const hasActiveThreads = [...target.projectIds].some(
          (projectId) => (supervisedThreadsByProject.get(projectId)?.length ?? 0) > 0,
        );
        const classified: ClassifiedDiscoveryTarget = {
          ...target,
          activitySignature,
        };
        const previous = discoveryStateByTarget.get(target.targetKey);
        if (previous === undefined) {
          if (hasActiveThreads) {
            dirtyDiscoveryTargets.push(classified);
          } else {
            backgroundDiscoveryCandidates.set(target.targetKey, classified);
          }
          continue;
        }
        const watchLost = previous.watchedPrIdentities.some(
          (identity) => !isPullRequestWatched(identity),
        );
        const signatureChanged = previous.activitySignature !== activitySignature;
        if (signatureChanged || watchLost) {
          dirtyDiscoveryTargets.push(classified);
          continue;
        }
        if (
          sweepStartedAtMs >= previous.recordedAtMs &&
          sweepStartedAtMs < previous.nextSweepAtMs
        ) {
          continue;
        }
        backgroundDiscoveryCandidates.set(target.targetKey, classified);
      }
      for (const key of discoveryStateByTarget.keys()) {
        if (!activeTargetKeys.has(key)) discoveryStateByTarget.delete(key);
      }

      const backgroundDiscoveryTargets: Array<ClassifiedDiscoveryTarget> = [];
      if (backgroundDiscoveryCandidates.size > 0 && discoveryTargets.length > 0) {
        const totalTargets = discoveryTargets.length;
        const startIndex = backgroundDiscoveryCursor % totalTargets;
        let lastPickedIndex = -1;
        for (
          let offset = 0;
          offset < totalTargets &&
          backgroundDiscoveryTargets.length < PR_DISCOVERY_MAX_BACKGROUND_TARGETS_PER_SWEEP;
          offset += 1
        ) {
          const index = (startIndex + offset) % totalTargets;
          const target = discoveryTargets[index];
          if (target === undefined) continue;
          const candidate = backgroundDiscoveryCandidates.get(target.targetKey);
          if (candidate === undefined) continue;
          backgroundDiscoveryTargets.push(candidate);
          lastPickedIndex = index;
        }
        if (lastPickedIndex >= 0) {
          backgroundDiscoveryCursor = (lastPickedIndex + 1) % totalTargets;
        }
      }

      const dueDiscoveryTargets: Array<ClassifiedDiscoveryTarget> = [
        ...dirtyDiscoveryTargets,
        ...backgroundDiscoveryTargets,
      ];
      if (dueDiscoveryTargets.length === 0) return;

      const actionableOrphanPrs: Array<ActionableOrphanPullRequest> = [];
      const actionableDiscoveryTargetKeys = new Set<string>();
      const watchedOpenPrIdentitiesOf = (listed: PullRequestListResult) => {
        const identities: PullRequestWatchIdentity[] = [];
        for (const entry of listed.entries) {
          if (entry.state !== "open" || entry.isDraft === true) continue;
          const identity: PullRequestWatchIdentity = {
            host: entry.host,
            repository: entry.repository,
            number: entry.number,
            ...(entry.target === undefined ? {} : { target: entry.target }),
          };
          if (isPullRequestWatched(identity)) identities.push(identity);
        }
        return identities;
      };
      const recordDiscoveryTargetState = (input: {
        readonly targetKey: string;
        readonly activitySignature: string;
        readonly listed: PullRequestListResult | null;
        readonly actionable: boolean;
      }) => {
        const { targetKey, activitySignature, listed, actionable } = input;
        const previous = discoveryStateByTarget.get(targetKey);
        const sameSignature =
          previous !== undefined && previous.activitySignature === activitySignature;
        const backoffState = (sweeps: number) => ({
          sweeps,
          recordedAtMs: sweepStartedAtMs,
          nextSweepAtMs:
            sweepStartedAtMs +
            Math.min(PR_SWEEP_INTERVAL_MS * 2 ** Math.min(sweeps, 3), PR_DISCOVERY_MAX_BACKOFF_MS),
          activitySignature,
        });
        if (listed === null || listed.errors.length > 0) {
          const sweeps = sameSignature ? previous.sweeps + 1 : 1;
          rememberDiscoveryTargetState(targetKey, {
            ...backoffState(sweeps),
            // A watch lost during a failed listing must not keep the target dirty forever: only
            // identities still watched now survive, so normal backoff resumes after this failure.
            watchedPrIdentities: sameSignature
              ? previous.watchedPrIdentities.filter((identity) => isPullRequestWatched(identity))
              : [],
          });
          return;
        }
        const watchedPrIdentities = watchedOpenPrIdentitiesOf(listed);
        if (actionable) {
          rememberDiscoveryTargetState(targetKey, {
            sweeps: 0,
            recordedAtMs: sweepStartedAtMs,
            nextSweepAtMs: sweepStartedAtMs + PR_SWEEP_INTERVAL_MS,
            activitySignature,
            watchedPrIdentities,
          });
          return;
        }
        const sweeps = sameSignature ? previous.sweeps + 1 : 1;
        rememberDiscoveryTargetState(targetKey, {
          ...backoffState(sweeps),
          watchedPrIdentities,
        });
      };

      yield* pullRequests.withSharedProjectReads(
        Effect.gen(function* () {
          // Non-batched providers (e.g. CLI-backed repos) otherwise block the sweep serially per project.
          const listedByTarget = yield* Effect.forEach(
            dueDiscoveryTargets,
            (target) =>
              pullRequests
                .list(
                  {
                    projectId: target.project.id,
                    state: "open",
                    involvement: "authored",
                    limit: PR_DISCOVERY_LIMIT,
                  },
                  target.project.workspaceRoot,
                )
                .pipe(
                  Effect.orElseSucceed(() => null),
                  Effect.map((listed) => ({ ...target, listed })),
                ),
            { concurrency: PR_DISCOVERY_PROJECT_CONCURRENCY },
          );

          for (const {
            targetKey,
            activitySignature,
            project,
            projectIds,
            listed,
          } of listedByTarget) {
            if (listed === null) {
              recordDiscoveryTargetState({
                targetKey,
                activitySignature,
                listed,
                actionable: false,
              });
              continue;
            }
            for (const pr of listed.entries) {
              if (pr.state !== "open" || pr.isDraft === true) continue;
              const prIdentity: PullRequestWatchIdentity = {
                host: pr.host,
                repository: pr.repository,
                number: pr.number,
                ...(pr.target === undefined ? {} : { target: pr.target }),
              };
              const prKey = threadPullRequestKeyOf(prIdentity);

              if (isPullRequestWatched(prIdentity)) {
                continue;
              }
              const activeLinksForPr = allPullRequestThreads
                .filter((thread) => thread.id !== botThreadId)
                .flatMap((thread) =>
                  threadPullRequestsOf(thread).filter((link) =>
                    threadPullRequestKeysEqual(link, pr),
                  ),
                );
              const botLinksForPr = threadPullRequestsOf(botShell).filter((link) =>
                threadPullRequestKeysEqual(link, pr),
              );
              const postUnwatchConflict = isPostUnwatchConflictCandidate({
                pr,
                activeThreadLinks: activeLinksForPr,
                botThreadLinks: botLinksForPr,
              });
              if (postUnwatchConflict) {
                const supervisedActiveThreads = activeThreads.filter((thread) =>
                  isSupervisedTopLevelThread(thread, settings),
                );
                const byMostRecentlyUpdated = (
                  left: OrchestrationV2ThreadShell,
                  right: OrchestrationV2ThreadShell,
                ) => (toEpochMillis(right.updatedAt) ?? 0) - (toEpochMillis(left.updatedAt) ?? 0);
                const laneShellFor = (thread: OrchestrationV2ThreadShell) =>
                  pullRequestThreadById.get(botLaneThreadIdFor(thread.id));
                const matchingThread =
                  supervisedActiveThreads
                    .filter(
                      (thread) =>
                        projectIds.has(thread.projectId) && thread.branch === pr.headBranch,
                    )
                    .toSorted(byMostRecentlyUpdated)[0] ??
                  supervisedActiveThreads
                    .filter((thread) => {
                      if (
                        visibleThreadPullRequests(threadPullRequestsOf(thread)).some((link) =>
                          threadPullRequestKeysEqual(link, pr),
                        )
                      ) {
                        return true;
                      }
                      const laneShell = laneShellFor(thread);
                      return (
                        laneShell !== undefined &&
                        visibleThreadPullRequests(threadPullRequestsOf(laneShell)).some((link) =>
                          threadPullRequestKeysEqual(link, pr),
                        )
                      );
                    })
                    .toSorted(byMostRecentlyUpdated)[0];
                // An excluded or settled thread's ended watch must never be hijacked onto the Bot.
                if (matchingThread === undefined) continue;
                if (!(yield* isSupervisedTargetStillEligible(matchingThread.id))) continue;
                const verifyStillEligible = Effect.fnUntraced(function* () {
                  if (!(yield* isSupervisedTargetStillEligible(matchingThread.id))) return false;
                  const botShellRead = yield* readThreadShellChecked(botThreadId);
                  if (
                    !botShellRead.ok ||
                    botShellRead.shell === null ||
                    botShellRead.shell.deletedAt !== null ||
                    botShellRead.shell.archivedAt !== null
                  ) {
                    return false;
                  }
                  const latestSettingsForBot = yield* serverSettings.getSettings.pipe(
                    Effect.orElseSucceed(() => null),
                  );
                  if (
                    latestSettingsForBot === null ||
                    !latestSettingsForBot.botEnabled ||
                    latestSettingsForBot.botThreadId !== botThreadId
                  ) {
                    return false;
                  }
                  const watchedThreadsNow = yield* readPullRequestThreadLinks({
                    watchedOnly: true,
                  });
                  if (watchedThreadsNow !== null) {
                    if (
                      watchedThreadsNow.some(
                        (thread) =>
                          thread.id !== botThreadId &&
                          threadPullRequestsOf(thread).some(
                            (link) =>
                              link.source !== "stack-dismissed" &&
                              link.watch !== undefined &&
                              link.endedWatch === undefined &&
                              threadPullRequestKeysEqual(link, pr),
                          ),
                      )
                    ) {
                      return false;
                    }
                  } else if (typeof projections.getShellSnapshot === "function") {
                    const snapshotNow = yield* projections
                      .getShellSnapshot({ location: "active" })
                      .pipe(Effect.orElseSucceed(() => null));
                    if (
                      snapshotNow !== null &&
                      snapshotNow.threads.some(
                        (thread) =>
                          thread.id !== botThreadId &&
                          threadPullRequestsOf(thread).some(
                            (link) =>
                              link.source !== "stack-dismissed" &&
                              link.watch !== undefined &&
                              link.endedWatch === undefined &&
                              threadPullRequestKeysEqual(link, pr),
                          ),
                      )
                    ) {
                      return false;
                    }
                  }
                  return true;
                });
                const reattachedResult = yield* pullRequestWatches
                  .setWatching({
                    threadId: botThreadId,
                    projectId: project.id,
                    target: {
                      url: pr.url,
                      host: pr.host,
                      repository: pr.repository,
                      number: pr.number,
                      ...(pr.target === undefined ? {} : { target: pr.target }),
                    },
                    watching: true,
                    until: "merged",
                    skipIfPreviouslyWatched: true,
                    verifyStillEligible,
                  })
                  .pipe(Effect.orElseSucceed(() => null));
                if (
                  reattachedResult === null ||
                  reattachedResult.watching !== true ||
                  reattachedResult.wasWatching ||
                  reattachedResult.state !== undefined
                ) {
                  continue;
                }
                rememberWatchedPullRequest(prIdentity);
                const readEligibleFreshTarget = Effect.fnUntraced(function* () {
                  const latestSettings = yield* serverSettings.getSettings.pipe(
                    Effect.orElseSucceed(() => null),
                  );
                  if (
                    latestSettings === null ||
                    !latestSettings.botEnabled ||
                    latestSettings.botThreadId !== botThreadId
                  ) {
                    return null;
                  }
                  const latestTargetRead = yield* readThreadShellChecked(matchingThread.id);
                  if (!latestTargetRead.ok || latestTargetRead.shell === null) return null;
                  if (
                    !isSupervisedTopLevelThread(latestTargetRead.shell, latestSettings) ||
                    isThreadActivelyRunning(latestTargetRead.shell)
                  ) {
                    return null;
                  }
                  return { settings: latestSettings, shell: latestTargetRead.shell };
                });
                const freshState = yield* readEligibleFreshTarget();
                if (freshState === null) continue;
                const freshTarget = freshState.shell;
                const issues = actionableIssuesForPullRequest(pr);
                const prLabel = `${pr.repository}#${pr.number}`;
                if (freshState.settings.botAutoRemediate && Option.isSome(laneService)) {
                  const dispatched = yield* laneService.value
                    .dispatchToLane({
                      targetThreadId: freshTarget.id,
                      summary: `Pull request ${prLabel} has merge conflicts on "${freshTarget.title}"`,
                      formatSummary: (targetTitle) =>
                        `Pull request ${prLabel} has merge conflicts on "${targetTitle}"`,
                      outcome: "failed",
                      autoRemediate: true,
                      requiresAutoRemediate: true,
                      text: `Pull request ${prLabel} "${pr.title}" (${pr.url}) became conflicting after its watch ended. Inspect it with \`pull_request_read\`, resolve the conflict in the coding thread, push the branch, and verify checks.`,
                      formatEventText: (autoRemediate, targetTitle) =>
                        [
                          `Pull request ${prLabel} "${pr.title}" (${pr.url}) became conflicting after its watch ended${targetTitle === undefined ? "" : ` on "${targetTitle}"`}.`,
                          "",
                          autoRemediate
                            ? "Inspect it with `pull_request_read`, resolve the conflict in the coding thread, push the branch, and verify checks."
                            : "Inspect it with `pull_request_read` and report the conflict to the user for direction.",
                        ].join("\n"),
                    })
                    .pipe(
                      Effect.catchCause((cause) =>
                        Cause.hasInterruptsOnly(cause)
                          ? Effect.interrupt
                          : Effect.logWarning("Bot sweeper conflict remediation failed", {
                              targetThreadId: freshTarget.id,
                              pullRequest: prLabel,
                              cause,
                            }).pipe(Effect.as(false)),
                      ),
                    );
                  if (!dispatched) {
                    const postDispatchState = yield* readEligibleFreshTarget();
                    if (postDispatchState !== null) {
                      actionableDiscoveryTargetKeys.add(targetKey);
                      actionableOrphanPrs.push({
                        project,
                        pr,
                        issues,
                        thread: postDispatchState.shell,
                      });
                    }
                  }
                } else {
                  actionableDiscoveryTargetKeys.add(targetKey);
                  actionableOrphanPrs.push({ project, pr, issues, thread: freshTarget });
                }
                continue;
              }

              const matchingBranchThread = activeThreads
                .filter(
                  (thread) =>
                    projectIds.has(thread.projectId) &&
                    thread.branch === pr.headBranch &&
                    isSupervisedTopLevelThread(thread, settings),
                )
                .toSorted(
                  (left, right) =>
                    (toEpochMillis(right.updatedAt) ?? 0) - (toEpochMillis(left.updatedAt) ?? 0),
                )[0];
              const rewatchTargetThreadId = matchingBranchThread?.id ?? botThreadId;

              // Respect active and ended watches; only re-arm a rewatchable auto-merge
              // cancellation already owned by the thread Step B will attach (never hijack
              // excluded, settled, lane, or other-branch threads onto Bot).
              const alreadyHandled = activeThreadLinkViews.some((thread) =>
                threadPullRequestsOf(thread).some(
                  (link) =>
                    threadPullRequestKeysEqual(link, pr) &&
                    ((link.source !== "stack-dismissed" && link.watch != null) ||
                      (link.endedWatch != null &&
                        !(
                          thread.id === rewatchTargetThreadId &&
                          isRewatchableAutoMergeCancellation(link)
                        ))),
                ),
              );
              if (alreadyHandled) {
                continue;
              }
              if (
                stepAAttemptedLinks.some((link) => threadPullRequestKeysEqual(link, prIdentity))
              ) {
                continue;
              }

              if (matchingBranchThread !== undefined) {
                const matchingLinks = threadPullRequestsOf(matchingBranchThread).filter((link) =>
                  threadPullRequestKeysEqual(link, prIdentity),
                );
                const endedWatch = matchingLinks.some(
                  (link) =>
                    link.source === "stack-dismissed" ||
                    (link.endedWatch !== undefined && !isRewatchableAutoMergeCancellation(link)),
                );
                // An explicit unwatch, dismissal, or terminal watch end stays closed;
                // auto-discovery must never reopen it and create a wake loop.
                if (endedWatch) continue;
                const rewatchableAutoMergeCancel = matchingLinks.some(
                  isRewatchableAutoMergeCancellation,
                );
                const attachKey = `${matchingBranchThread.id}:${prKey}`;
                if (autoAttachedWatches.has(attachKey) && !rewatchableAutoMergeCancel) continue;
                if (!(yield* isSupervisedTargetStillEligible(matchingBranchThread.id))) continue;
                yield* pullRequestWatches
                  .setWatching({
                    threadId: matchingBranchThread.id,
                    projectId: matchingBranchThread.projectId,
                    target: {
                      url: pr.url,
                      host: pr.host,
                      repository: pr.repository,
                      number: pr.number,
                      ...(pr.target === undefined ? {} : { target: pr.target }),
                    },
                    watching: true,
                    until: "merged",
                    skipIfPreviouslyWatched: true,
                    verifyStillEligible: () =>
                      isSupervisedTargetStillEligible(matchingBranchThread.id),
                  })
                  .pipe(
                    Effect.tap((result) =>
                      Effect.sync(() => {
                        if (result.watching === true) {
                          rememberAutoAttachedWatch(attachKey);
                          rememberWatchedPullRequest(prIdentity);
                        }
                      }),
                    ),
                    Effect.ignore,
                  );
                continue;
              }

              // Single-thread supervision and archived projects never hijack unrelated orphan PRs onto the Bot.
              if (!settings.botGlobalSupervision || project.archivedAt != null) continue;
              const botMatchingLinks = threadPullRequestsOf(botShell).filter((link) =>
                threadPullRequestKeysEqual(link, prIdentity),
              );
              const botEndedWatch = botMatchingLinks.some(
                (link) =>
                  link.source === "stack-dismissed" ||
                  (link.endedWatch !== undefined && !isRewatchableAutoMergeCancellation(link)),
              );
              if (botEndedWatch) continue;

              const botRewatchableAutoMergeCancel = botMatchingLinks.some(
                isRewatchableAutoMergeCancellation,
              );
              const orphanAttachKey = `${botThreadId}:${prKey}`;
              if (autoAttachedWatches.has(orphanAttachKey) && !botRewatchableAutoMergeCancel) {
                continue;
              }
              if (!(yield* isBotStillSupervisingOrphans(botThreadId))) continue;
              const attached = yield* pullRequestWatches
                .setWatching({
                  threadId: botThreadId,
                  projectId: project.id,
                  target: {
                    url: pr.url,
                    host: pr.host,
                    repository: pr.repository,
                    number: pr.number,
                    ...(pr.target === undefined ? {} : { target: pr.target }),
                  },
                  watching: true,
                  until: "merged",
                  skipIfPreviouslyWatched: true,
                  verifyStillEligible: () => isBotStillSupervisingOrphans(botThreadId),
                })
                .pipe(
                  Effect.tap((result) =>
                    Effect.sync(() => {
                      if (result.watching === true) {
                        rememberAutoAttachedWatch(orphanAttachKey);
                        rememberWatchedPullRequest(prIdentity);
                      }
                    }),
                  ),
                  Effect.map((result) => result.watching === true),
                  Effect.orElseSucceed(() => false),
                );
              if (!attached) continue;

              const issues = actionableIssuesForPullRequest(pr);
              if (issues.length > 0) {
                actionableDiscoveryTargetKeys.add(targetKey);
                actionableOrphanPrs.push({ project, pr, issues });
              }
            }
            recordDiscoveryTargetState({
              targetKey,
              activitySignature,
              listed,
              actionable:
                listed.errors.length === 0 && actionableDiscoveryTargetKeys.has(targetKey),
            });
          }
        }),
      );

      if (actionableOrphanPrs.length > 0) {
        const freshWakeSettings = yield* serverSettings.getSettings.pipe(
          Effect.orElseSucceed(() => null),
        );
        if (
          freshWakeSettings === null ||
          !freshWakeSettings.botEnabled ||
          freshWakeSettings.botThreadId !== botThreadId
        ) {
          return;
        }
        const summary =
          actionableOrphanPrs.length === 1
            ? `Discovered PR ${actionableOrphanPrs[0]!.pr.repository}#${actionableOrphanPrs[0]!.pr.number} needing attention`
            : `Discovered ${actionableOrphanPrs.length} authored PRs needing attention`;
        const environmentId = yield* environment.getEnvironmentId;
        yield* dispatchMonitorWake({
          botThreadId,
          kind: "pr-discovery",
          outcome: "failed",
          summary,
          text: formatOrphanPrWake(
            freshWakeSettings.botName,
            actionableOrphanPrs,
            freshWakeSettings.botAutoRemediate,
            environmentId,
            freshWakeSettings.botReplyLanguage,
          ),
        });
      }
    },
    Effect.provideService(VcsProcess.Background, true),
  );

  const sweepStaleRuns = Effect.fn("BotSweeper.sweepStaleRuns", {
    attributes: routineSpan,
  })(function* () {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null || !settings.botEnabled || settings.botThreadId === null) {
      return;
    }
    // The dedicated watchdog supersedes this legacy 5-minute stale-run sweep.
    if (Option.isSome(watchdog)) return;
    if (!(yield* backgroundPolicy.shouldRunHostWork)) return;

    const botThreadId = settings.botThreadId;
    const botShell = yield* projections
      .getThreadShell(botThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (botShell === null || botShell.deletedAt !== null || botShell.archivedAt !== null) {
      return;
    }

    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const staleThreadIds = settings.botGlobalSupervision
      ? undefined
      : settings.botWatchedThreadIds.filter(
          (id) =>
            id !== botThreadId &&
            !isBotLaneThreadId(id) &&
            !settings.botExcludedThreadIds.includes(id),
        );
    if (staleThreadIds !== undefined && staleThreadIds.length === 0) {
      alertedStaleRuns.clear();
      return;
    }
    const snapshot = yield* projections
      .getShellSnapshot({
        location: "active",
        listedOnly: true,
        unsettledOnly: true,
        ...(staleThreadIds === undefined ? {} : { threadIds: staleThreadIds }),
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (snapshot === null) return;

    const activeRunningKeys = new Set<string>();
    const newlyStale: Array<StaleThreadCandidate> = [];

    for (const shell of snapshot.threads) {
      if (!isSupervisedTopLevelThread(shell, settings)) continue;
      const isRunning = shell.status === "running" || shell.activityRunStatus === "running";
      if (!isRunning) continue;

      const activeRunKey = shell.activeRunId ?? shell.latestRunId ?? "active";
      const staleKey = `${shell.id}:${activeRunKey}`;
      activeRunningKeys.add(staleKey);

      if (shell.pendingRuntimeRequest !== null) continue;
      if (shell.blockedOnThreadWait === true) continue;
      if ((shell.pendingBackgroundTasks?.length ?? 0) > 0) continue;

      const lastActivityAt =
        toEpochMillis(shell.updatedAt) ?? toEpochMillis(shell.activityRunStartedAt);
      if (lastActivityAt === null) continue;
      const elapsedMs = now - lastActivityAt;
      if (elapsedMs < STALE_RUN_THRESHOLD_MS) continue;
      if (alertedStaleRuns.has(staleKey)) continue;

      newlyStale.push({
        thread: shell,
        staleKey,
        elapsedMinutes: Math.floor(elapsedMs / 60_000),
      });
    }

    for (const key of alertedStaleRuns) {
      if (!activeRunningKeys.has(key)) {
        alertedStaleRuns.delete(key);
      }
    }

    if (newlyStale.length === 0) return;
    for (const item of newlyStale) {
      alertedStaleRuns.add(item.staleKey);
    }

    const environmentId = yield* environment.getEnvironmentId;
    const summary =
      newlyStale.length === 1
        ? `Supervised thread "${newlyStale[0]!.thread.title}" may be stalled`
        : `${newlyStale.length} supervised threads may be stalled`;
    yield* dispatchMonitorWake({
      botThreadId,
      kind: "stale-runs",
      outcome: "updated",
      summary,
      text: formatStaleRunWake(
        settings.botName,
        newlyStale,
        environmentId,
        settings.botReplyLanguage,
      ),
    });
  });

  const runPeriodicLoop = (
    name: string,
    interval: Duration.Input,
    tick: () => Effect.Effect<void>,
  ) =>
    Effect.forever(
      Effect.sleep(interval).pipe(
        Effect.andThen(tick()),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning(`${name} tick failed`, { cause }),
        ),
      ),
    );

  const start: BotSweeper["Service"]["start"] = Effect.fn("BotSweeper.start")(function* () {
    const initial = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (initial !== null) {
      latestCharterSettings = initial;
      const initialName = effectiveBotName(initial.botName);
      lastSnapshot = {
        botEnabled: initial.botEnabled,
        botGlobalSupervision: initial.botGlobalSupervision,
        botThreadId: initial.botThreadId,
        botName: initialName,
        botModelSelection: initial.botModelSelection,
        botLaneModelSelection: initial.botLaneModelSelection,
      };
      if (initial.botEnabled) {
        yield* forkParked(syncCharterIfNeeded());
      }
      if (initial.botEnabled && initial.botThreadId === null) {
        yield* forkParked(botService.ensure({}).pipe(Effect.ignore));
      }
      if (Option.isSome(issueTriage)) {
        // Starting the watermark may read the tracker, so do not hold up service activation.
        yield* forkParked(issueTriage.value.syncSettings(initial).pipe(Effect.ignore));
      }
    }

    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) => {
        const botThreadId = lastSnapshot?.botThreadId ?? null;
        if (botThreadId === null || event.threadId !== botThreadId) {
          return Effect.void;
        }
        // A merged wake holds its PR link until its run ends; prune as soon as it does.
        if (event.type === "run.updated") {
          return isTerminalRunStatus(event.payload.status)
            ? pruneMergedBotPullRequests(botThreadId)
            : Effect.void;
        }
        if (
          event.type === "thread.model-selection-updated" ||
          event.type === "thread.provider-switched"
        ) {
          return Option.isSome(laneService) ? laneService.value.syncLaneModels() : Effect.void;
        }
        if (
          event.type !== "thread.pull-request-link-updated" &&
          event.type !== "thread.pull-request-synced"
        ) {
          return Effect.void;
        }
        if (
          event.type === "thread.pull-request-synced" &&
          (event.payload.deletedAt !== null || event.payload.archivedAt !== null)
        ) {
          return Effect.void;
        }
        const links =
          event.type === "thread.pull-request-link-updated"
            ? [event.payload]
            : threadPullRequestsOf(event.payload);
        return unlinkMergedBotPullRequests(botThreadId, links);
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Bot merged pull request unlink stream failed", { cause }),
        ),
      ),
    );
    yield* forkParked(
      Stream.runForEach(serverSettings.streamChanges, (settings) => syncSettings(settings)).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Bot live settings sync stream failed", { cause }),
        ),
      ),
    );
    // Subscribe first, then prune existing links so no update lands in the gap.
    if (initial?.botThreadId != null) {
      const botThreadId = initial.botThreadId;
      yield* forkParked(
        pruneMergedBotPullRequests(botThreadId).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot startup merged pull request prune failed", {
                  botThreadId,
                  cause,
                }),
          ),
        ),
      );
      if (initial.botEnabled && Option.isSome(laneService)) {
        yield* forkParked(
          laneService.value
            .syncLaneModels()
            .pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Effect.logWarning("Bot startup lane model sync failed", { cause }),
              ),
            ),
        );
      }
    }
    yield* forkParked(
      runPeriodicLoop(
        "Bot authored PR auto-discovery",
        PR_SWEEP_INTERVAL,
        sweepAuthoredPullRequests,
      ),
    );
    yield* forkParked(
      runPeriodicLoop("Bot stale run watchdog", STALE_RUN_SWEEP_INTERVAL, sweepStaleRuns),
    );
    yield* forkParked(
      runPeriodicLoop(
        "Bot new issue triage",
        ISSUE_TRIAGE_SWEEP_INTERVAL,
        Option.isSome(issueTriage)
          ? () =>
              Effect.gen(function* () {
                const added = yield* issueTriage.value.sweepNewIssues({ automatic: true });
                if (added > 0 && Option.isSome(laneService)) {
                  yield* laneService.value.notifyOverviewChanged();
                }
              })
          : () => Effect.void,
      ),
    );
    yield* forkParked(
      runPeriodicLoop(
        "Bot memory Dream consolidation",
        MEMORY_DREAM_SWEEP_INTERVAL,
        Option.isSome(memoryEvolution)
          ? () =>
              Effect.gen(function* () {
                const current = yield* serverSettings.getSettings.pipe(
                  Effect.orElseSucceed(() => null),
                );
                if (current === null || !current.botEnabled || !current.botAutoMemoryCapture) {
                  return;
                }
                yield* memoryEvolution.value.runDream({ force: false }).pipe(Effect.ignore);
              })
          : () => Effect.void,
      ),
    );
    yield* forkParked(
      runPeriodicLoop(
        "Bot memory embedding backfill",
        MEMORY_EMBEDDING_BACKFILL_INTERVAL,
        Option.isSome(botMemory)
          ? () =>
              Effect.gen(function* () {
                const current = yield* serverSettings.getSettings.pipe(
                  Effect.orElseSucceed(() => null),
                );
                if (current === null || !current.botEnabled) {
                  return;
                }
                if (!(yield* backgroundPolicy.shouldRunHostWork)) return;
                yield* botMemory.value
                  .backfillEmbeddings({ limit: 32, allowInstall: false })
                  .pipe(Effect.ignore);
              })
          : () => Effect.void,
      ),
    );
  });

  return BotSweeper.of({ start });
});

export const layer = Layer.effect(BotSweeper, make);
