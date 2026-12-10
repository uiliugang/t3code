import {
  BotWatchdogError,
  type BotWatchdogActionInput,
  type BotWatchdogActionResult,
  type BotWatchdogCircuitState,
  type BotWatchdogFaultKind,
  type BotWatchdogHealthStatus,
  type BotWatchdogLogAction,
  type BotWatchdogLogEntry,
  type BotWatchdogSnapshot,
  type BotWatchdogTargetKind,
  type BotWatchdogTargetSnapshot,
  CommandId,
  IsoDateTime,
  MessageId,
  type MilestoneEvent,
  NonNegativeInt,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  PositiveInt,
  type RunId,
  type ServerSettings,
  type ThreadId,
  TrimmedNonEmptyString,
  effectiveBotName,
  isCompactionCommandMessage,
} from "@t3tools/contracts";
import { isPullRequestWatchTask } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { BotLaneStateStore } from "./BotLaneStateStore.ts";
import * as BotService from "./BotService.ts";

/** 30s–60s zero-token deterministic probe. */
const WATCHDOG_TIER1_INTERVAL: Duration.Duration = Duration.seconds(45);
const BACKOFF_SCHEDULE_MS = [30_000, 2 * 60_000, 5 * 60_000] as const;
const MAX_RECOVERY_ATTEMPTS = 3;
const STALE_RUN_THRESHOLD_MS = 20 * 60_000;
const QUEUED_STUCK_THRESHOLD_MS = 5 * 60_000;
const ZOMBIE_BACKGROUND_WAIT_THRESHOLD_MS = 30 * 60_000;
const MAX_LOG_ENTRIES = 100;

const NON_TERMINAL_TURN_ITEM_STATUSES: ReadonlySet<OrchestrationV2TurnItem["status"]> = new Set([
  "pending",
  "running",
  "waiting",
]);

const TERMINAL_RUN_STATUSES: ReadonlySet<OrchestrationV2ThreadShell["status"]> = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
]);

const HIGH_RISK_COMMAND_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly label: string;
}> = [
  {
    pattern: /\bgit\s+push\b[^\n]*(?:--force(?:-with-lease)?|\s-f\b)/iu,
    label: "git push --force",
  },
  { pattern: /\bgit\s+reset\s+--hard\b/iu, label: "git reset --hard" },
  { pattern: /\bgit\s+clean\s+-[a-z]*f/iu, label: "git clean -f" },
  { pattern: /\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r/iu, label: "rm -rf" },
  { pattern: /\bgh\s+pr\s+merge\b/iu, label: "gh pr merge" },
  { pattern: /\bgh\s+release\b/iu, label: "gh release" },
  { pattern: /\b(?:npm|pnpm|yarn|cargo)\s+publish\b/iu, label: "package publish" },
  { pattern: /\bdocker\s+push\b/iu, label: "docker push" },
  { pattern: /\bkubectl\s+(?:apply|delete)\b/iu, label: "kubectl apply/delete" },
  { pattern: /\bterraform\s+(?:apply|destroy)\b/iu, label: "terraform apply/destroy" },
  { pattern: /\bDROP\s+TABLE\b/iu, label: "DROP TABLE" },
  { pattern: /\bTRUNCATE\b/iu, label: "TRUNCATE" },
  { pattern: /\bcurl\b[^\n]*-X\s*(?:POST|PUT|DELETE|PATCH)\b/iu, label: "curl write method" },
  {
    pattern: /\b(?:deploy|release)\b[^\n]*\b(?:prod|production|deploy|release)\b/iu,
    label: "deploy/release",
  },
];

const HIGH_RISK_DYNAMIC_TOOLS: ReadonlySet<string> = new Set([
  "pull_request_merge",
  "work_item_report_release",
  "work_item_create_issue",
  "work_item_associate_issue",
  "create_issue",
  "comment_on_issue",
  "link_issue",
  "link_pull_request",
  "pull_request_create",
  "pull_request_review",
  "pull_request_respond",
]);

interface HighRiskInterruptionBoundary {
  readonly highRisk: boolean;
  readonly reason: string | null;
}

function isoFromMillis(ms: number): IsoDateTime {
  return IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(ms)));
}

function millisOf(value: DateTime.Utc | string | null | undefined): number | null {
  if (value == null) return null;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return DateTime.toEpochMillis(value);
}

function latestActivityMillis(shell: OrchestrationV2ThreadShell): number | null {
  const candidates = [
    millisOf(shell.updatedAt),
    millisOf(shell.activityRunStartedAt),
    millisOf(shell.latestRunStartedAt),
    millisOf(shell.latestUserMessageAt),
  ].filter((value): value is number => value !== null);
  return candidates.length === 0 ? null : Math.max(...candidates);
}

function isSettledOrSnoozed(shell: OrchestrationV2ThreadShell, nowMs: number): boolean {
  const snoozedUntil = millisOf(shell.snoozedUntil);
  if (snoozedUntil !== null && snoozedUntil > nowMs) return true;
  if (shell.settledOverride === "active") return false;
  return shell.settledAt != null;
}

function isSupervisedThread(
  shell: Pick<
    OrchestrationV2ThreadShell,
    "id" | "deletedAt" | "archivedAt" | "lineage" | "settledAt" | "settledOverride"
  >,
  settings: Pick<
    ServerSettings,
    "botThreadId" | "botGlobalSupervision" | "botWatchedThreadIds" | "botExcludedThreadIds"
  >,
): boolean {
  if (settings.botThreadId === null) return false;
  if (shell.id === settings.botThreadId) return false;
  if (shell.deletedAt !== null || shell.archivedAt !== null) return false;
  if (shell.lineage.relationshipToParent === "subagent" || shell.lineage.sideChat === true) {
    return false;
  }
  if (settings.botExcludedThreadIds.includes(shell.id)) return false;
  return settings.botGlobalSupervision || settings.botWatchedThreadIds.includes(shell.id);
}

const UUID_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu;
const ISO_PATTERN = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gu;
const ENTITY_ID_PATTERN =
  /\b(?:run|msg|message|thread|cmd|command|node|req|request|attempt|checkpoint)[:_-][A-Za-z0-9_-]+/giu;
const HEX_HASH_PATTERN = /\b[0-9a-f]{12,}\b/giu;
const TEMP_PATH_PATTERN = /\/(?:tmp|private\/var|var\/folders|Users\/[^/\s]+)\/[^\s]*/gu;
const LINE_COLUMN_PATTERN = /:\d+:\d+\b/gu;
const PID_PATTERN = /\bpid[=: ]?\d+\b/giu;
const NUMBER_PATTERN = /\b\d+(?:\.\d+)?\b/gu;

/** Folds run-specific noise so repeated failures of one shape share a fingerprint. */
export function normalizeErrorFingerprint(input: {
  readonly faultKind: string;
  readonly errorClass?: string | null | undefined;
  readonly errorCode?: string | null | undefined;
  readonly errorMessage?: string | null | undefined;
}): string {
  const raw = [input.errorClass, input.errorCode, input.errorMessage]
    .map((part) => part?.trim() ?? "")
    .filter((part) => part.length > 0)
    .join(" ");
  const normalized = raw
    .replace(UUID_PATTERN, "<uuid>")
    .replace(ISO_PATTERN, "<time>")
    .replace(ENTITY_ID_PATTERN, "<id>")
    .replace(HEX_HASH_PATTERN, "<hash>")
    .replace(TEMP_PATH_PATTERN, "<path>")
    .replace(LINE_COLUMN_PATTERN, ":<line>")
    .replace(PID_PATTERN, "pid:<pid>")
    .replace(NUMBER_PATTERN, "<n>")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
  return `${input.faultKind}:${normalized.length === 0 ? "unknown" : normalized}`;
}

function highRiskCommandReason(input: string): string | null {
  const match = HIGH_RISK_COMMAND_PATTERNS.find((entry) => entry.pattern.test(input));
  return match === undefined ? null : match.label;
}

/** Whether resuming an interrupted run could repeat a destructive or externally visible action. */
function detectHighRiskInterruptionBoundary(input: {
  readonly shell: Pick<OrchestrationV2ThreadShell, "pendingRuntimeRequest">;
  readonly runtimeRequests: ReadonlyArray<Pick<OrchestrationV2RuntimeRequest, "status">>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): HighRiskInterruptionBoundary {
  if (input.shell.pendingRuntimeRequest !== null) {
    return { highRisk: true, reason: "pending runtime request" };
  }
  if (input.runtimeRequests.some((request) => request.status === "pending")) {
    return { highRisk: true, reason: "unresolved runtime request" };
  }
  for (const item of input.turnItems) {
    if (
      NON_TERMINAL_TURN_ITEM_STATUSES.has(item.status) &&
      (item.type === "approval_request" ||
        item.type === "secret_request" ||
        item.type === "link_request" ||
        item.type === "handoff_request" ||
        item.type === "user_input_request")
    ) {
      return { highRisk: true, reason: `unresolved ${item.type}` };
    }
    if (item.type === "command_execution") {
      const reason = highRiskCommandReason(item.input);
      if (reason !== null) return { highRisk: true, reason };
    }
    if (item.type === "dynamic_tool") {
      const toolName = item.toolName === null ? "" : String(item.toolName);
      if (HIGH_RISK_DYNAMIC_TOOLS.has(toolName)) {
        return { highRisk: true, reason: `external tool ${toolName}` };
      }
    }
  }
  return { highRisk: false, reason: null };
}

interface TargetState {
  readonly threadId: ThreadId;
  targetKind: BotWatchdogTargetKind;
  title: string;
  healthStatus: BotWatchdogHealthStatus;
  circuitState: BotWatchdogCircuitState;
  faultKind: BotWatchdogFaultKind | null;
  recoveryCount: number;
  lastErrorFingerprint: string | null;
  lastErrorSummary: string | null;
  nextRetryAtMs: number | null;
  mutedUntilMs: number | null;
  lastCheckedAtMs: number | null;
  lastRecoveredAtMs: number | null;
  lanePath: string | null;
  confirmationReason: string | null;
  activeRunKey: string | null;
  readonly fingerprintCounts: Map<string, number>;
}

export class BotWatchdogService extends Context.Service<
  BotWatchdogService,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly probeOnce: () => Effect.Effect<void>;
    readonly handleThreadMilestone: (event: MilestoneEvent) => Effect.Effect<void>;
    readonly getSnapshot: () => Effect.Effect<BotWatchdogSnapshot>;
    readonly performAction: (
      input: BotWatchdogActionInput,
    ) => Effect.Effect<BotWatchdogActionResult, BotWatchdogError>;
    readonly isCircuitOpen: (threadId: ThreadId) => Effect.Effect<boolean>;
    readonly isMuted: (threadId: ThreadId) => Effect.Effect<boolean>;
  }
>()("t3/assistant/BotWatchdogService") {}

function freshState(input: {
  readonly threadId: ThreadId;
  readonly targetKind: BotWatchdogTargetKind;
  readonly title: string;
}): TargetState {
  return {
    threadId: input.threadId,
    targetKind: input.targetKind,
    title: input.title,
    healthStatus: "healthy",
    circuitState: "closed",
    faultKind: null,
    recoveryCount: 0,
    lastErrorFingerprint: null,
    lastErrorSummary: null,
    nextRetryAtMs: null,
    mutedUntilMs: null,
    lastCheckedAtMs: null,
    lastRecoveredAtMs: null,
    lanePath: null,
    confirmationReason: null,
    activeRunKey: null,
    fingerprintCounts: new Map(),
  };
}

function resetState(state: TargetState, nowMs: number): void {
  state.circuitState = "closed";
  state.recoveryCount = 0;
  state.fingerprintCounts.clear();
  state.nextRetryAtMs = null;
  state.lastErrorFingerprint = null;
  state.lastErrorSummary = null;
  state.faultKind = null;
  state.confirmationReason = null;
  if (state.mutedUntilMs !== null && state.mutedUntilMs <= nowMs) {
    state.mutedUntilMs = null;
  }
  state.healthStatus = state.mutedUntilMs !== null ? "muted" : "healthy";
}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const botService = yield* BotService.BotService;
  const laneStore = yield* BotLaneStateStore;

  const targets = new Map<ThreadId, TargetState>();
  let botTarget: TargetState | null = null;
  const logs: Array<BotWatchdogLogEntry> = [];
  const reportedAlerts = new Set<string>();
  const selfHealKeys = new Set<string>();
  let logSequence = 0;

  const appendLog = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId | null;
    readonly targetKind: BotWatchdogTargetKind;
    readonly action: BotWatchdogLogAction;
    readonly faultKind: BotWatchdogFaultKind | null;
    readonly fingerprint: string | null;
    readonly message: string;
  }) {
    const now = yield* DateTime.now;
    logSequence += 1;
    logs.push({
      id: `bot-watchdog-log:${logSequence}`,
      at: IsoDateTime.make(DateTime.formatIso(now)),
      threadId: input.threadId,
      targetKind: input.targetKind,
      action: input.action,
      faultKind: input.faultKind,
      fingerprint: input.fingerprint,
      message: input.message,
    });
    if (logs.length > MAX_LOG_ENTRIES) {
      logs.splice(0, logs.length - MAX_LOG_ENTRIES);
    }
  });

  const toTargetSnapshot = (state: TargetState): BotWatchdogTargetSnapshot => ({
    threadId: state.threadId,
    title: state.title,
    targetKind: state.targetKind,
    healthStatus: state.healthStatus,
    circuitState: state.circuitState,
    faultKind: state.faultKind,
    recoveryCount: NonNegativeInt.make(state.recoveryCount),
    maxRecoveryAttempts: PositiveInt.make(MAX_RECOVERY_ATTEMPTS),
    lastErrorFingerprint: state.lastErrorFingerprint,
    lastErrorSummary: state.lastErrorSummary,
    nextRetryAt: state.nextRetryAtMs === null ? null : isoFromMillis(state.nextRetryAtMs),
    mutedUntil: state.mutedUntilMs === null ? null : isoFromMillis(state.mutedUntilMs),
    lastCheckedAt: state.lastCheckedAtMs === null ? null : isoFromMillis(state.lastCheckedAtMs),
    lastRecoveredAt:
      state.lastRecoveredAtMs === null ? null : isoFromMillis(state.lastRecoveredAtMs),
    lanePath: state.lanePath,
    confirmationReason: state.confirmationReason,
  });

  const toLaneWatchdog = (state: TargetState) => ({
    healthStatus: state.healthStatus,
    circuitState: state.circuitState,
    recoveryCount: state.recoveryCount,
    maxRecoveryAttempts: MAX_RECOVERY_ATTEMPTS,
    faultKind: state.faultKind,
    lastErrorFingerprint: state.lastErrorFingerprint,
    lastErrorSummary: state.lastErrorSummary,
    nextRetryAt:
      state.nextRetryAtMs === null
        ? null
        : DateTime.formatIso(DateTime.makeUnsafe(state.nextRetryAtMs)),
    mutedUntil:
      state.mutedUntilMs === null
        ? null
        : DateTime.formatIso(DateTime.makeUnsafe(state.mutedUntilMs)),
  });

  const syncLane = Effect.fnUntraced(function* (
    state: TargetState,
    shell: OrchestrationV2ThreadShell,
    flushReason: string,
  ) {
    yield* laneStore
      .syncLane({
        threadId: state.threadId,
        shell,
        watchdog: toLaneWatchdog(state),
        flushReason,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Bot lane sync failed", { threadId: state.threadId, cause }),
        ),
      );
  });

  const stateFor = (input: {
    readonly threadId: ThreadId;
    readonly targetKind: BotWatchdogTargetKind;
    readonly title: string;
  }): TargetState => {
    if (input.targetKind === "bot_router") {
      if (botTarget === null) {
        botTarget = freshState(input);
      } else {
        botTarget.title = input.title;
      }
      return botTarget;
    }
    const existing = targets.get(input.threadId);
    if (existing !== undefined) {
      existing.title = input.title;
      existing.targetKind = input.targetKind;
      return existing;
    }
    const created = freshState(input);
    targets.set(input.threadId, created);
    return created;
  };

  const refreshLanePath = Effect.fnUntraced(function* (state: TargetState) {
    const lanePath = yield* laneStore
      .lanePathFor(state.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    state.lanePath = lanePath;
  });

  const resetTarget = Effect.fn("BotWatchdogService.resetTarget")(function* (threadId: ThreadId) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const state =
      botTarget !== null && botTarget.threadId === threadId ? botTarget : targets.get(threadId);
    if (state === undefined || state === null) return;
    resetState(state, nowMs);
    yield* appendLog({
      threadId,
      targetKind: state.targetKind,
      action: "circuit_reset",
      faultKind: null,
      fingerprint: null,
      message: "Human activity or a completed run reset the watchdog.",
    });
    const shell = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell !== null) yield* syncLane(state, shell, "reset");
  });

  const openCircuit = Effect.fn("BotWatchdogService.openCircuit")(function* (
    state: TargetState,
    fingerprint: string,
    reason: string,
  ) {
    state.circuitState = "open";
    state.healthStatus = "circuit_open";
    state.nextRetryAtMs = null;
    yield* appendLog({
      threadId: state.threadId,
      targetKind: state.targetKind,
      action: "circuit_open",
      faultKind: state.faultKind,
      fingerprint,
      message: reason,
    });
  });

  const dispatchAlert = Effect.fnUntraced(function* (input: {
    readonly settings: ServerSettings;
    readonly threadId: ThreadId;
    readonly fingerprint: string;
    readonly summary: string;
    readonly text: string;
  }) {
    const botThreadId = input.settings.botThreadId;
    if (botThreadId === null) return;
    // The Bot cannot alert itself: record the alert and stop.
    if (botThreadId === input.threadId) return;
    const key = `${input.threadId}\0${input.fingerprint}`;
    if (reportedAlerts.has(key)) return;
    reportedAlerts.add(key);
    if (reportedAlerts.size > 500) {
      const oldest = reportedAlerts.values().next().value;
      if (oldest !== undefined) reportedAlerts.delete(oldest);
    }
    const commandId = CommandId.make(
      `server:bot-watchdog-alert:${input.threadId}:${input.fingerprint}`,
    );
    const messageId = MessageId.make(`bot-watchdog-alert:${input.threadId}:${input.fingerprint}`);
    yield* engine
      .dispatch({
        type: "message.dispatch",
        commandId,
        threadId: botThreadId,
        messageId,
        text: input.text,
        notification: {
          source: { kind: "monitor" },
          outcome: "failed",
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
            : Effect.logWarning("dispatching Bot watchdog alert failed", {
                threadId: input.threadId,
                cause,
              }),
        ),
      );
  });

  const dispatchResume = Effect.fn("BotWatchdogService.dispatchResume")(function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly attempt: number;
  }) {
    const anchor = yield* laneStore
      .buildRecoveryAnchor(input.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    const text =
      anchor ??
      "<lane_state_anchor>\n(no lane state was available)\n</lane_state_anchor>\n\nThe previous run was interrupted before it settled. Continue the task from where it stopped, then report the outcome.";
    const commandId = CommandId.make(
      `server:bot-watchdog-resume:${input.threadId}:${input.runId}:${input.attempt}`,
    );
    const messageId = MessageId.make(
      `bot-watchdog-resume:${input.threadId}:${input.runId}:${input.attempt}`,
    );
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId,
      threadId: input.threadId,
      messageId,
      text,
      attachments: [],
      manualContinuationOfRunId: input.runId,
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const markFailure = Effect.fnUntraced(function* (input: {
    readonly state: TargetState;
    readonly fingerprint: string;
    readonly summary: string;
    readonly faultKind: BotWatchdogFaultKind;
  }) {
    const { state } = input;
    state.faultKind = input.faultKind;
    state.lastErrorFingerprint = input.fingerprint;
    state.lastErrorSummary = input.summary;
    state.healthStatus = "degraded";
    const count = (state.fingerprintCounts.get(input.fingerprint) ?? 0) + 1;
    state.fingerprintCounts.set(input.fingerprint, count);
    yield* appendLog({
      threadId: state.threadId,
      targetKind: state.targetKind,
      action: "alert",
      faultKind: input.faultKind,
      fingerprint: input.fingerprint,
      message: `Observed ${input.faultKind} (${count}/${MAX_RECOVERY_ATTEMPTS}): ${input.summary}`,
    });
    if (count >= MAX_RECOVERY_ATTEMPTS) {
      yield* openCircuit(state, input.fingerprint, "Repeated identical failure reached the limit");
      return true;
    }
    return false;
  });

  const detectZombieSubagent = Effect.fnUntraced(function* (input: {
    readonly shell: OrchestrationV2ThreadShell;
    readonly byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
    readonly nowMs: number;
  }) {
    const { shell, byId, nowMs } = input;
    if (shell.pendingRuntimeRequest !== null) return null;
    const nonPrTasks = (shell.pendingBackgroundTasks ?? []).filter(
      (task) => !isPullRequestWatchTask(task),
    );
    const blocked = shell.blockedOnThreadWait === true || nonPrTasks.length > 0;
    if (!blocked) return null;

    const records = yield* projections
      .getThreadRecords(shell.id, ["subagents"])
      .pipe(Effect.orElseSucceed(() => null));
    const childIds = new Set<ThreadId>();
    for (const task of nonPrTasks) {
      if ("childThreadId" in task && task.childThreadId !== undefined) {
        childIds.add(task.childThreadId);
      }
    }
    if (records !== null) {
      for (const subagent of records.subagents) {
        // A completed child no longer holds the parent; every other state may still be awaited.
        if (subagent.childThreadId !== null && subagent.status !== "completed") {
          childIds.add(subagent.childThreadId);
        }
      }
    }

    if (childIds.size === 0) {
      const lastActivity = latestActivityMillis(shell);
      if (lastActivity === null) return null;
      return nowMs - lastActivity >= ZOMBIE_BACKGROUND_WAIT_THRESHOLD_MS
        ? "opaque background wait went silent"
        : null;
    }

    for (const childId of childIds) {
      const child =
        byId.get(childId) ??
        (yield* projections.getThreadShell(childId).pipe(Effect.orElseSucceed(() => null)));
      if (child === null || child.deletedAt !== null || child.archivedAt !== null) {
        return `awaited child ${String(childId)} is gone`;
      }
      if (
        child.status === "failed" ||
        child.status === "interrupted" ||
        child.status === "cancelled"
      ) {
        return `awaited child ${String(childId)} ended ${child.status}`;
      }
      if (child.pendingRuntimeRequest !== null) continue;
      const childActivity = latestActivityMillis(child);
      if (childActivity !== null && nowMs - childActivity >= STALE_RUN_THRESHOLD_MS) {
        return `awaited child ${String(childId)} was silent for 20 minutes`;
      }
    }
    return null;
  });

  const evaluateBot = Effect.fn("BotWatchdogService.evaluateBot")(function* (input: {
    readonly settings: ServerSettings;
    readonly shell: OrchestrationV2ThreadShell | null;
    readonly nowMs: number;
    readonly byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  }) {
    const botThreadId = input.settings.botThreadId;
    if (botThreadId === null) return;
    const state = stateFor({
      threadId: botThreadId,
      targetKind: "bot_router",
      title: input.shell?.title ?? effectiveBotName(input.settings.botName),
    });
    state.lastCheckedAtMs = input.nowMs;
    yield* refreshLanePath(state);

    if (state.mutedUntilMs !== null && state.mutedUntilMs > input.nowMs) {
      state.healthStatus = "muted";
      return;
    }
    if (state.circuitState === "open") {
      state.healthStatus = "circuit_open";
      return;
    }

    const shell = input.shell;
    if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) {
      state.faultKind = "bot_self_unhealthy";
      state.lastErrorSummary = "Bot thread is missing, deleted, or archived";
      const healKey = `${botThreadId}:missing`;
      if (!selfHealKeys.has(healKey) || state.recoveryCount < MAX_RECOVERY_ATTEMPTS) {
        const due = state.nextRetryAtMs;
        if (due === null || input.nowMs >= due) {
          selfHealKeys.add(healKey);
          const ensured = yield* botService.ensure({}).pipe(Effect.orElseSucceed(() => null));
          state.recoveryCount = Math.min(state.recoveryCount + 1, MAX_RECOVERY_ATTEMPTS);
          state.nextRetryAtMs =
            input.nowMs +
            BACKOFF_SCHEDULE_MS[Math.min(state.recoveryCount - 1, BACKOFF_SCHEDULE_MS.length - 1)]!;
          state.lastRecoveredAtMs = input.nowMs;
          state.healthStatus = "degraded";
          yield* appendLog({
            threadId: botThreadId,
            targetKind: "bot_router",
            action: "self_heal",
            faultKind: "bot_self_unhealthy",
            fingerprint: normalizeErrorFingerprint({
              faultKind: "bot_self_unhealthy",
              errorMessage: state.lastErrorSummary,
            }),
            message:
              ensured === null
                ? "Bot self-heal could not relaunch the Bot session"
                : "Bot self-heal re-ensured the Bot session",
          });
        }
      }
      if (state.recoveryCount >= MAX_RECOVERY_ATTEMPTS) {
        yield* openCircuit(
          state,
          normalizeErrorFingerprint({
            faultKind: "bot_self_unhealthy",
            errorMessage: state.lastErrorSummary,
          }),
          "Bot self-heal reached the retry limit",
        );
      }
      return;
    }

    if (shell.pendingRuntimeRequest !== null) {
      state.healthStatus = "awaiting_input";
      return;
    }
    if (shell.status === "interrupted") {
      yield* evaluateInterrupted({
        settings: input.settings,
        shell,
        state,
        nowMs: input.nowMs,
        byId: input.byId,
      });
      return;
    }
    if (shell.status === "failed") {
      const fingerprint = normalizeErrorFingerprint({
        faultKind: "bot_self_unhealthy",
        errorClass: shell.lastErrorClass,
        errorCode: shell.lastErrorCode,
        errorMessage: shell.lastError,
      });
      yield* markFailure({
        state,
        fingerprint,
        summary: shell.lastError ?? "Bot thread run failed",
        faultKind: "bot_self_unhealthy",
      });
      return;
    }
    const queued =
      shell.status === "queued" || shell.status === "preparing" || shell.status === "starting";
    const lastActivity = latestActivityMillis(shell);
    if (
      queued &&
      lastActivity !== null &&
      input.nowMs - lastActivity >= QUEUED_STUCK_THRESHOLD_MS
    ) {
      state.healthStatus = "stalled";
      state.faultKind = "queue_stuck";
      yield* appendLog({
        threadId: botThreadId,
        targetKind: "bot_router",
        action: "alert",
        faultKind: "queue_stuck",
        fingerprint: null,
        message: "Bot queue did not advance for 5 minutes",
      });
      return;
    }
    const running = shell.status === "running" || shell.activityRunStatus === "running";
    if (running && lastActivity !== null && input.nowMs - lastActivity >= STALE_RUN_THRESHOLD_MS) {
      state.healthStatus = "stalled";
      state.faultKind = "silent_stall";
      yield* appendLog({
        threadId: botThreadId,
        targetKind: "bot_router",
        action: "alert",
        faultKind: "silent_stall",
        fingerprint: null,
        message: "Bot run went silent for 20 minutes",
      });
      return;
    }
    if (!TERMINAL_RUN_STATUSES.has(shell.status)) {
      resetState(state, input.nowMs);
    }
  });

  const evaluateInterrupted = Effect.fn("BotWatchdogService.evaluateInterrupted")(
    function* (input: {
      readonly settings: ServerSettings;
      readonly shell: OrchestrationV2ThreadShell;
      readonly state: TargetState;
      readonly nowMs: number;
      readonly byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
    }) {
      const { settings, shell, state, nowMs } = input;
      const runId = shell.latestRunId ?? shell.activeRunId;
      if (runId === null) return;
      if (shell.latestRunStopRequested === true) {
        state.healthStatus = "degraded";
        state.faultKind = null;
        state.nextRetryAtMs = null;
        return;
      }
      if (isSettledOrSnoozed(shell, nowMs)) return;
      if (shell.activeRunId !== null && shell.activeRunId !== runId) return;

      const runKey = `${shell.id}\0${runId}`;
      if (state.activeRunKey !== runKey) {
        state.activeRunKey = runKey;
        state.recoveryCount = 0;
        state.fingerprintCounts.clear();
        state.nextRetryAtMs = null;
        state.lastErrorFingerprint = null;
        state.lastErrorSummary = null;
        state.confirmationReason = null;
        if (state.circuitState === "closed") state.healthStatus = "degraded";
      }

      const records = yield* projections
        .getThreadRecords(shell.id, ["turnItems", "runtimeRequests"], { runIds: [runId] })
        .pipe(Effect.orElseSucceed(() => null));
      const turnItems = (records?.turnItems ?? []).filter((item) => item.runId === runId);
      const stoppedByRequest = turnItems.some(
        (item) =>
          item.type === "run_interrupt_request" &&
          item.status !== "cancelled" &&
          item.status !== "failed",
      );
      if (stoppedByRequest) {
        state.healthStatus = "degraded";
        state.faultKind = null;
        state.nextRetryAtMs = null;
        return;
      }

      const boundary = detectHighRiskInterruptionBoundary({
        shell,
        runtimeRequests: records?.runtimeRequests ?? [],
        turnItems,
      });
      const fingerprint = normalizeErrorFingerprint({
        faultKind: "restart_orphan",
        errorClass: shell.lastErrorClass,
        errorCode: shell.lastErrorCode,
        errorMessage: shell.lastError,
      });
      const summary = shell.lastError?.trim() ?? `run ${String(runId)} was interrupted`;

      if (boundary.highRisk || !settings.botAutoRemediate) {
        state.healthStatus = "awaiting_confirmation";
        state.faultKind = "restart_orphan";
        state.confirmationReason = boundary.reason ?? "auto-remediation is disabled for this Bot";
        state.nextRetryAtMs = null;
        yield* appendLog({
          threadId: shell.id,
          targetKind: state.targetKind,
          action: "escalate_confirmation",
          faultKind: "restart_orphan",
          fingerprint,
          message: `Automatic resume withheld: ${state.confirmationReason}`,
        });
        const botName = effectiveBotName(settings.botName);
        yield* dispatchAlert({
          settings,
          threadId: shell.id,
          fingerprint,
          summary: `Bot watchdog withheld auto-resume on "${shell.title}"`,
          text: [
            `${botName} watchdog withheld automatic recovery.`,
            "",
            `- Thread: ${String(shell.id)} "${shell.title}"`,
            `- Interrupted run: ${String(runId)}`,
            `- Reason: ${state.confirmationReason}`,
            "",
            "Inspect the lane state and the thread, then confirm with the user or call `bot.watchdog.action` with `recover_now` and `force: true`.",
          ].join("\n"),
        });
        yield* syncLane(state, shell, "awaiting_confirmation");
        return;
      }

      if (state.circuitState === "open") {
        state.healthStatus = "circuit_open";
        return;
      }

      state.faultKind = "restart_orphan";
      state.lastErrorFingerprint = fingerprint;
      state.lastErrorSummary = summary;

      if (state.recoveryCount >= MAX_RECOVERY_ATTEMPTS) {
        yield* openCircuit(state, fingerprint, "Recovery attempt limit reached");
        yield* syncLane(state, shell, "circuit_open");
        return;
      }

      if (state.nextRetryAtMs === null) {
        state.nextRetryAtMs = nowMs + BACKOFF_SCHEDULE_MS[0]!;
        state.healthStatus = "stalled";
        yield* syncLane(state, shell, "backoff_scheduled");
        return;
      }
      if (nowMs < state.nextRetryAtMs) {
        state.healthStatus = "stalled";
        return;
      }

      const attempt = state.recoveryCount + 1;
      yield* dispatchResume({ threadId: shell.id, runId, attempt }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Bot watchdog resume dispatch failed", {
                threadId: shell.id,
                runId,
                cause,
              }),
        ),
      );
      state.recoveryCount = attempt;
      state.lastRecoveredAtMs = nowMs;
      state.healthStatus = "degraded";
      state.nextRetryAtMs =
        attempt >= MAX_RECOVERY_ATTEMPTS
          ? null
          : nowMs + BACKOFF_SCHEDULE_MS[Math.min(attempt, BACKOFF_SCHEDULE_MS.length - 1)]!;
      const fingerprintCount = (state.fingerprintCounts.get(fingerprint) ?? 0) + 1;
      state.fingerprintCounts.set(fingerprint, fingerprintCount);
      yield* appendLog({
        threadId: shell.id,
        targetKind: state.targetKind,
        action: "auto_resume",
        faultKind: "restart_orphan",
        fingerprint,
        message: `Automatic resume attempt ${attempt}/${MAX_RECOVERY_ATTEMPTS} for run ${String(runId)}`,
      });
      yield* syncLane(state, shell, "auto_resume");

      if (attempt >= MAX_RECOVERY_ATTEMPTS || fingerprintCount >= MAX_RECOVERY_ATTEMPTS) {
        yield* openCircuit(state, fingerprint, "Recovery attempt limit reached");
        yield* dispatchAlert({
          settings,
          threadId: shell.id,
          fingerprint,
          summary: `Bot watchdog circuit opened on "${shell.title}"`,
          text: [
            `${effectiveBotName(settings.botName)} watchdog circuit opened after repeated recovery attempts.`,
            "",
            `- Thread: ${String(shell.id)} "${shell.title}"`,
            `- Run: ${String(runId)}`,
            `- Fingerprint: ${fingerprint}`,
            `- Last error: ${summary}`,
            "",
            "Automatic retries are frozen. Inspect the thread and reset the circuit when it is safe.",
          ].join("\n"),
        });
        yield* syncLane(state, shell, "circuit_open");
      }
    },
  );

  const evaluateSupervised = Effect.fn("BotWatchdogService.evaluateSupervised")(function* (input: {
    readonly settings: ServerSettings;
    readonly shell: OrchestrationV2ThreadShell;
    readonly nowMs: number;
    readonly byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  }) {
    const { settings, shell, nowMs } = input;
    const state = stateFor({
      threadId: shell.id,
      targetKind: "supervised_thread",
      title: shell.title,
    });
    state.lastCheckedAtMs = nowMs;
    yield* refreshLanePath(state);

    if (state.mutedUntilMs !== null && state.mutedUntilMs > nowMs) {
      state.healthStatus = "muted";
      return;
    }
    if (state.circuitState === "open") {
      state.healthStatus = "circuit_open";
      return;
    }
    if (shell.pendingRuntimeRequest !== null) {
      state.healthStatus = "awaiting_input";
      state.faultKind = null;
      state.nextRetryAtMs = null;
      return;
    }
    if (shell.status === "interrupted") {
      yield* evaluateInterrupted({ settings, shell, state, nowMs, byId: input.byId });
      return;
    }
    if (shell.status === "failed") {
      const fingerprint = normalizeErrorFingerprint({
        faultKind: "repeated_failure",
        errorClass: shell.lastErrorClass,
        errorCode: shell.lastErrorCode,
        errorMessage: shell.lastError,
      });
      const summary = shell.lastError?.trim() ?? "run failed";
      const circuitOpened = yield* markFailure({
        state,
        fingerprint,
        summary,
        faultKind: "repeated_failure",
      });
      if (circuitOpened) {
        yield* dispatchAlert({
          settings,
          threadId: shell.id,
          fingerprint,
          summary: `Bot watchdog circuit opened on "${shell.title}"`,
          text: [
            `${effectiveBotName(settings.botName)} watchdog circuit opened after repeated failures.`,
            "",
            `- Thread: ${String(shell.id)} "${shell.title}"`,
            `- Fingerprint: ${fingerprint}`,
            `- Last error: ${summary}`,
          ].join("\n"),
        });
      }
      yield* syncLane(state, shell, "failure");
      return;
    }

    if (isSettledOrSnoozed(shell, nowMs)) return;

    const queued =
      shell.status === "queued" || shell.status === "preparing" || shell.status === "starting";
    const lastActivity = latestActivityMillis(shell);
    if (queued) {
      if (lastActivity !== null && nowMs - lastActivity >= QUEUED_STUCK_THRESHOLD_MS) {
        state.healthStatus = "stalled";
        state.faultKind = "queue_stuck";
        yield* appendLog({
          threadId: shell.id,
          targetKind: state.targetKind,
          action: "alert",
          faultKind: "queue_stuck",
          fingerprint: null,
          message: "Queued run did not advance for 5 minutes",
        });
        yield* syncLane(state, shell, "queue_stuck");
      } else {
        resetState(state, nowMs);
      }
      return;
    }

    const zombie = yield* detectZombieSubagent({ shell, byId: input.byId, nowMs });
    if (zombie !== null) {
      state.healthStatus = "stalled";
      state.faultKind = "zombie_subagent";
      const fingerprint = normalizeErrorFingerprint({
        faultKind: "zombie_subagent",
        errorMessage: zombie,
      });
      state.lastErrorFingerprint = fingerprint;
      state.lastErrorSummary = zombie;
      yield* appendLog({
        threadId: shell.id,
        targetKind: state.targetKind,
        action: "alert",
        faultKind: "zombie_subagent",
        fingerprint,
        message: zombie,
      });
      yield* dispatchAlert({
        settings,
        threadId: shell.id,
        fingerprint,
        summary: `Bot watchdog broke a zombie wait on "${shell.title}"`,
        text: [
          `${effectiveBotName(settings.botName)} watchdog detected a zombie subagent wait.`,
          "",
          `- Thread: ${String(shell.id)} "${shell.title}"`,
          `- Detail: ${zombie}`,
          "",
          "Inspect the child thread and decide whether to stop or re-drive the parent.",
        ].join("\n"),
      });
      yield* syncLane(state, shell, "zombie_subagent");
      return;
    }

    const nonPrTasks = (shell.pendingBackgroundTasks ?? []).filter(
      (task) => !isPullRequestWatchTask(task),
    );
    if (shell.blockedOnThreadWait === true || nonPrTasks.length > 0) {
      state.healthStatus = "degraded";
      return;
    }

    const running =
      shell.status === "running" ||
      shell.status === "waiting" ||
      shell.activityRunStatus === "running";
    if (running && lastActivity !== null && nowMs - lastActivity >= STALE_RUN_THRESHOLD_MS) {
      state.healthStatus = "stalled";
      state.faultKind = "silent_stall";
      const fingerprint = normalizeErrorFingerprint({
        faultKind: "silent_stall",
        errorMessage: `no activity for ${Math.floor((nowMs - lastActivity) / 60_000)} minutes`,
      });
      state.lastErrorFingerprint = fingerprint;
      state.lastErrorSummary = `no activity for ${Math.floor((nowMs - lastActivity) / 60_000)} minutes`;
      yield* appendLog({
        threadId: shell.id,
        targetKind: state.targetKind,
        action: "alert",
        faultKind: "silent_stall",
        fingerprint,
        message: state.lastErrorSummary,
      });
      yield* dispatchAlert({
        settings,
        threadId: shell.id,
        fingerprint,
        summary: `Bot watchdog saw a silent run on "${shell.title}"`,
        text: [
          `${effectiveBotName(settings.botName)} watchdog detected a silent run.`,
          "",
          `- Thread: ${String(shell.id)} "${shell.title}"`,
          `- Detail: ${state.lastErrorSummary}`,
          "",
          "Inspect the thread with `t3_thread_read` and decide whether to retry or stop.",
        ].join("\n"),
      });
      yield* syncLane(state, shell, "silent_stall");
      return;
    }

    if (!TERMINAL_RUN_STATUSES.has(shell.status)) {
      resetState(state, nowMs);
    }
  });

  const probeOnce: BotWatchdogService["Service"]["probeOnce"] = Effect.fn(
    "BotWatchdogService.probeOnce",
  )(function* () {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null || !settings.botEnabled) return;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const snapshot = yield* projections
      .getShellSnapshot({ location: "active" })
      .pipe(Effect.orElseSucceed(() => null));
    const threads = snapshot?.threads ?? [];
    const byId = new Map(threads.map((thread) => [thread.id, thread]));

    const botShell =
      settings.botThreadId === null
        ? null
        : (byId.get(settings.botThreadId) ??
          (yield* projections
            .getThreadShell(settings.botThreadId)
            .pipe(Effect.orElseSucceed(() => null))));
    yield* evaluateBot({ settings, shell: botShell, nowMs, byId });

    const supervisedIds = new Set<ThreadId>();
    for (const shell of threads) {
      if (!isSupervisedThread(shell, settings)) continue;
      supervisedIds.add(shell.id);
      yield* evaluateSupervised({ settings, shell, nowMs, byId });
    }
    for (const threadId of targets.keys()) {
      if (!supervisedIds.has(threadId)) targets.delete(threadId);
    }
  });

  const handleThreadMilestone: BotWatchdogService["Service"]["handleThreadMilestone"] = Effect.fn(
    "BotWatchdogService.handleThreadMilestone",
  )(function* (event) {
    if (event.threadId === null) return;
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null || !settings.botEnabled) return;
    const threadId = event.threadId;
    const isBot = settings.botThreadId === threadId;
    const shell = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (!isBot && (shell === null || !isSupervisedThread(shell, settings))) return;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const byId = new Map<ThreadId, OrchestrationV2ThreadShell>();
    if (shell !== null) byId.set(shell.id, shell);

    if (event.type !== "thread.run_settled") return;
    if (event.outcome === "completed" || event.outcome === "cancelled") {
      yield* resetTarget(threadId);
      return;
    }
    if (event.outcome === "failed") {
      if (shell === null) return;
      const state = stateFor({
        threadId,
        targetKind: isBot ? "bot_router" : "supervised_thread",
        title: shell.title,
      });
      state.lastCheckedAtMs = nowMs;
      const fingerprint = normalizeErrorFingerprint({
        faultKind: isBot ? "bot_self_unhealthy" : "repeated_failure",
        errorClass: shell.lastErrorClass,
        errorCode: shell.lastErrorCode,
        errorMessage: shell.lastError,
      });
      yield* markFailure({
        state,
        fingerprint,
        summary: shell.lastError?.trim() ?? "run failed",
        faultKind: isBot ? "bot_self_unhealthy" : "repeated_failure",
      });
      yield* refreshLanePath(state);
      yield* syncLane(state, shell, "failure");
      return;
    }
    if (event.outcome !== "interrupted") return;
    if (shell === null) return;
    const state = stateFor({
      threadId,
      targetKind: isBot ? "bot_router" : "supervised_thread",
      title: shell.title,
    });
    state.lastCheckedAtMs = nowMs;
    yield* refreshLanePath(state);
    yield* evaluateInterrupted({ settings, shell, state, nowMs, byId });
  });

  const getSnapshot: BotWatchdogService["Service"]["getSnapshot"] = Effect.fn(
    "BotWatchdogService.getSnapshot",
  )(function* () {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    const now = yield* DateTime.now;
    const targetSnapshots = [...targets.values()]
      .map(toTargetSnapshot)
      .toSorted((left, right) => String(left.threadId).localeCompare(String(right.threadId)));
    return {
      enabled: settings?.botEnabled ?? false,
      tier1IntervalSeconds: PositiveInt.make(Duration.toSeconds(WATCHDOG_TIER1_INTERVAL)),
      botTarget: botTarget === null ? null : toTargetSnapshot(botTarget),
      targets: targetSnapshots,
      logs: [...logs],
      updatedAt: IsoDateTime.make(DateTime.formatIso(now)),
    } satisfies BotWatchdogSnapshot;
  });

  const isCircuitOpen: BotWatchdogService["Service"]["isCircuitOpen"] = (threadId) =>
    Effect.sync(() => {
      const state =
        botTarget !== null && botTarget.threadId === threadId ? botTarget : targets.get(threadId);
      return state?.circuitState === "open";
    });

  const isMuted: BotWatchdogService["Service"]["isMuted"] = Effect.fn("BotWatchdogService.isMuted")(
    function* (threadId) {
      const state =
        botTarget !== null && botTarget.threadId === threadId ? botTarget : targets.get(threadId);
      if (state === undefined || state === null || state.mutedUntilMs === null) return false;
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      return state.mutedUntilMs > nowMs;
    },
  );

  const performAction: BotWatchdogService["Service"]["performAction"] = Effect.fn(
    "BotWatchdogService.performAction",
  )(function* (input) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError((cause) => new BotWatchdogError({ reason: "action_failed", cause })),
    );
    if (!settings.botEnabled) {
      return yield* new BotWatchdogError({ reason: "disabled" });
    }
    const threadId = input.threadId;
    const isBot = settings.botThreadId === threadId;
    let state = isBot && botTarget !== null ? botTarget : targets.get(threadId);
    let shell = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.mapError((cause) => new BotWatchdogError({ reason: "action_failed", cause })));
    if (shell === null) {
      return yield* new BotWatchdogError({ reason: "not_found" });
    }
    if (!isBot && !isSupervisedThread(shell, settings)) {
      return yield* new BotWatchdogError({ reason: "not_supervised" });
    }
    state ??= stateFor({
      threadId,
      targetKind: isBot ? "bot_router" : "supervised_thread",
      title: shell.title,
    });
    yield* refreshLanePath(state);
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);

    switch (input.action) {
      case "recover_now": {
        if (state.healthStatus === "awaiting_confirmation" && input.force !== true) {
          return yield* new BotWatchdogError({ reason: "confirmation_required" });
        }
        resetState(state, nowMs);
        state.confirmationReason = null;
        const runId = shell.latestRunId ?? shell.activeRunId;
        if (shell.status === "interrupted" && runId !== null) {
          yield* dispatchResume({ threadId, runId, attempt: 1 }).pipe(
            Effect.mapError((cause) => new BotWatchdogError({ reason: "action_failed", cause })),
          );
          state.recoveryCount = 1;
          state.lastRecoveredAtMs = nowMs;
          state.healthStatus = "degraded";
          state.faultKind = "restart_orphan";
          state.nextRetryAtMs = nowMs + BACKOFF_SCHEDULE_MS[1]!;
          yield* syncLane(state, shell, "manual_recover");
        } else {
          yield* syncLane(state, shell, "manual_recover");
        }
        yield* appendLog({
          threadId,
          targetKind: state.targetKind,
          action: "manual_recover",
          faultKind: state.faultKind,
          fingerprint: state.lastErrorFingerprint,
          message: "Manual recovery requested",
        });
        return {
          ok: true,
          target: toTargetSnapshot(state),
          message:
            shell.status === "interrupted"
              ? "Recovery dispatched."
              : "Watchdog state reset; the thread was not interrupted.",
        };
      }
      case "reset_circuit": {
        resetState(state, nowMs);
        yield* syncLane(state, shell, "reset_circuit");
        yield* appendLog({
          threadId,
          targetKind: state.targetKind,
          action: "circuit_reset",
          faultKind: null,
          fingerprint: null,
          message: "Circuit reset manually",
        });
        return { ok: true, target: toTargetSnapshot(state), message: "Circuit reset." };
      }
      case "mute": {
        const minutes = input.durationMinutes === undefined ? 60 : Number(input.durationMinutes);
        state.mutedUntilMs = nowMs + minutes * 60_000;
        state.healthStatus = "muted";
        yield* appendLog({
          threadId,
          targetKind: state.targetKind,
          action: "mute",
          faultKind: state.faultKind,
          fingerprint: state.lastErrorFingerprint,
          message: `Muted for ${minutes} minutes`,
        });
        yield* syncLane(state, shell, "mute");
        return {
          ok: true,
          target: toTargetSnapshot(state),
          message: `Muted for ${minutes} minutes.`,
        };
      }
      case "unmute": {
        state.mutedUntilMs = null;
        state.healthStatus = state.circuitState === "open" ? "circuit_open" : "healthy";
        yield* appendLog({
          threadId,
          targetKind: state.targetKind,
          action: "unmute",
          faultKind: state.faultKind,
          fingerprint: state.lastErrorFingerprint,
          message: "Unmuted",
        });
        yield* syncLane(state, shell, "unmute");
        return { ok: true, target: toTargetSnapshot(state), message: "Unmuted." };
      }
    }
  });

  // Untraced: runs for every domain event and returns immediately for most of them.
  const handleDomainEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null || !settings.botEnabled) return;
    const isBot = settings.botThreadId === event.threadId;
    const isTarget = isBot || targets.has(event.threadId);
    if (!isTarget && !isBot) {
      // Only supervised threads and the Bot itself participate in compaction flushing.
      const shell = yield* projections
        .getThreadShell(event.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell === null || !isSupervisedThread(shell, settings)) return;
    }

    if (event.type === "message.updated") {
      const message = event.payload;
      if (
        message.role === "user" &&
        message.createdBy === "user" &&
        message.notification === undefined
      ) {
        yield* resetTarget(event.threadId);
      }
      if (isCompactionCommandMessage(message)) {
        const result = yield* laneStore
          .flushBeforeCompaction(event.threadId, "manual_compaction")
          .pipe(Effect.orElseSucceed(() => null));
        if (result !== null) {
          yield* appendLog({
            threadId: event.threadId,
            targetKind: isBot ? "bot_router" : "supervision_lane",
            action: "pre_compaction_flush",
            faultKind: null,
            fingerprint: null,
            message: "Flushed lane state before /compact",
          });
        }
      }
      return;
    }
    if (event.type === "turn-item.updated" && event.payload.type === "compaction") {
      const result = yield* laneStore
        .flushBeforeCompaction(event.threadId, "provider_compaction")
        .pipe(Effect.orElseSucceed(() => null));
      if (result !== null) {
        yield* appendLog({
          threadId: event.threadId,
          targetKind: isBot ? "bot_router" : "supervision_lane",
          action: "pre_compaction_flush",
          faultKind: null,
          fingerprint: null,
          message: "Flushed lane state after a compaction turn item",
        });
      }
      return;
    }
    if (event.type === "run.updated" && event.payload.status === "completed") {
      yield* resetTarget(event.threadId);
    }
  });

  const start: BotWatchdogService["Service"]["start"] = Effect.fn("BotWatchdogService.start")(
    function* () {
      yield* forkParked(
        Effect.gen(function* () {
          if (yield* backgroundPolicy.shouldRunHostWork) {
            yield* probeOnce().pipe(Effect.ignore);
          }
          return yield* Effect.forever(
            Effect.gen(function* () {
              yield* Effect.sleep(WATCHDOG_TIER1_INTERVAL);
              if (!(yield* backgroundPolicy.shouldRunHostWork)) return;
              yield* probeOnce().pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.interrupt
                    : Effect.logWarning("Bot watchdog probe failed", { cause }),
                ),
              );
            }),
          );
        }),
      );
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) => handleDomainEvent(event)).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot watchdog domain event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return BotWatchdogService.of({
    start,
    probeOnce,
    handleThreadMilestone,
    getSnapshot,
    performAction,
    isCircuitOpen,
    isMuted,
  });
});

export const layer = Layer.effect(BotWatchdogService, make);
