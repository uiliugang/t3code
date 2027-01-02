import { resolveThreadConnectionStatus, type EnvironmentThreadShell } from "./models.ts";
import {
  effectiveSnoozed,
  hasQueuedTurnStart,
  hasUnseenPermissionDenial,
  hasUnseenRunFailure,
  threadWokeAt,
  type ThreadSnoozeShell,
} from "./threadSettled.ts";

export type ThreadListStatus =
  | "connecting"
  | "reconnecting"
  | "offline"
  | "approval"
  | "input"
  | "action"
  | "request"
  | "preparing"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "ready";

export type ThreadListStatusInput = Pick<
  EnvironmentThreadShell,
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "runtime"
  | "blockedOnThreadWait"
  | "connectionPhase"
  | "remoteWorking"
> & {
  readonly pendingBackgroundTasks?: EnvironmentThreadShell["pendingBackgroundTasks"] | undefined;
  readonly source?: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest"> | undefined;
};

export type ThreadUnseenCompletionInput = Pick<EnvironmentThreadShell, "latestRun"> & {
  readonly lastVisitedAt?: string | null | undefined;
  readonly source?:
    | Pick<EnvironmentThreadShell["source"], "latestRunQuiet" | "lastResultAt">
    | undefined;
};

export type ThreadListRowStatusInput = ThreadListStatusInput &
  ThreadUnseenCompletionInput &
  Parameters<typeof hasUnseenPermissionDenial>[0];

export function hasUnseenCompletion(thread: ThreadUnseenCompletionInput): boolean {
  // A scheduled check that said nothing has no result to mark Done, but the one before it may.
  const completedAtMs =
    thread.source?.latestRunQuiet === true
      ? (thread.source.lastResultAt?.epochMilliseconds ?? NaN)
      : Date.parse(thread.latestRun?.completedAt ?? "");
  if (Number.isNaN(completedAtMs)) return false;
  if (thread.latestRun?.status === "interrupted" || thread.latestRun?.status === "cancelled") {
    return false;
  }
  if (!thread.lastVisitedAt) return false;
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAtMs)) return true;
  return completedAtMs > lastVisitedAtMs;
}

/** Input with no question to answer: the agent waits on work only the user can finish. */
export function waitsOnlyOnUserAction(
  thread: Pick<
    ThreadListStatusInput,
    "pendingSubagentRequest" | "source" | "pendingBackgroundTasks"
  >,
): boolean {
  return (
    thread.pendingSubagentRequest !== "user_input" &&
    thread.source?.pendingRuntimeRequest?.kind !== "user_input" &&
    (thread.pendingBackgroundTasks ?? []).some((task) => task.needsUserAction === true)
  );
}

export function resolveThreadRequest(thread: ThreadListStatusInput) {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return "approval";
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return waitsOnlyOnUserAction(thread) ? "action" : "input";
  }
  // A guest is waiting on the owner; the agent's own requests come first.
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return "request";
  }
  return null;
}

export function resolveThreadListStatus(thread: ThreadListStatusInput): ThreadListStatus {
  const request = resolveThreadRequest(thread);
  if (request) return request;
  const connectionStatus = resolveThreadConnectionStatus(thread);
  if (connectionStatus !== null) return connectionStatus;
  if (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) {
    return "waiting";
  }
  if (thread.runtime?.status === "preparing") {
    return "preparing";
  }
  if (
    thread.runtime !== null &&
    ["queued", "starting", "running", "waiting"].includes(thread.runtime.status)
  ) {
    return "working";
  }
  if (thread.runtime?.status === "idle") {
    return "waiting";
  }
  if (thread.remoteWorking) return "working";
  if (thread.runtime?.status === "failed") {
    return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  return "ready";
}

/** Row status: a failure the user has already opened settles to ready, like Done. */
export function resolveThreadListRowStatus(thread: ThreadListRowStatusInput): ThreadListStatus {
  const status = resolveThreadListStatus(thread);
  // To everything but the row, a run that ended on blocked tool calls is a finished one.
  if (status === "ready" && hasUnseenPermissionDenial(thread)) return "action";
  // A runtime failure without a failed run has nothing to date it, so it stays.
  if (status !== "failed" || thread.latestRun?.status !== "failed") return status;
  return hasUnseenRunFailure(thread) ? status : "ready";
}

/** Whether a row steps back visually: it is busy, or it is read and has nothing new. */
export function shouldRecedeThreadListRow(input: {
  readonly status: ThreadListStatus;
  readonly isUnread: boolean;
  readonly isWoke: boolean;
  readonly isActive: boolean;
  readonly isSelected: boolean;
}): boolean {
  if (
    input.isActive ||
    input.isSelected ||
    input.status === "input" ||
    input.status === "action" ||
    input.status === "request"
  ) {
    return false;
  }
  if (input.status === "preparing" || input.status === "working" || input.status === "waiting") {
    return true;
  }
  if (input.status === "ready" || input.status === "approval") {
    return !input.isUnread && !input.isWoke;
  }
  return false;
}

export type ThreadListRowEmphasis = "emphasized" | "normal" | "receded";

/**
 * Triage visual hierarchy: explicit requests, unread completions, woke/failed runs, and active
 * rows are emphasized; read ready rows stay at full foreground weight as the reading baseline;
 * busy (`preparing` / `working` / `waiting`) rows recede.
 */
export function resolveThreadListRowEmphasis(input: {
  readonly status: ThreadListStatus;
  readonly isUnread: boolean;
  readonly isWoke: boolean;
  readonly isActive: boolean;
  readonly isSelected: boolean;
}): ThreadListRowEmphasis {
  if (
    input.isActive ||
    input.isSelected ||
    input.status === "approval" ||
    input.status === "input" ||
    input.status === "action" ||
    input.status === "request" ||
    input.status === "failed" ||
    input.status === "limited" ||
    input.isUnread ||
    input.isWoke
  ) {
    return "emphasized";
  }
  if (input.status === "preparing" || input.status === "working" || input.status === "waiting") {
    return "receded";
  }
  return "normal";
}

export type ThreadPendingAttentionInput = ThreadListStatusInput &
  Partial<Pick<EnvironmentThreadShell, "hasActionableProposedPlan">>;

/** Explicit requests or actionable proposed plans that warrant active attention indicators. */
export function isThreadPendingAttention(thread: ThreadPendingAttentionInput): boolean {
  return resolveThreadRequest(thread) !== null || thread.hasActionableProposedPlan === true;
}

export type ThreadActionableInput = ThreadListRowStatusInput &
  ThreadSnoozeShell &
  Partial<
    Pick<
      EnvironmentThreadShell,
      "archivedAt" | "settledOverride" | "hasActionableProposedPlan" | "source"
    >
  >;

/**
 * Whether an active thread is currently in the user's court ("Needs my action").
 * Reading a completed thread never removes it; only starting a new turn, snoozing, settling,
 * or archiving does.
 */
export function isThreadActionable(
  thread: ThreadActionableInput,
  options: {
    readonly now: string;
    readonly lastVisitedAt?: string | null | undefined;
    readonly queued?: boolean | undefined;
  },
): boolean {
  if (thread.archivedAt != null) return false;
  if (options.queued === true) return false;
  if (thread.settledOverride === "settled") return false;
  if (effectiveSnoozed(thread, { now: options.now })) return false;
  // Explicit requests (approval, input, action, guest message) win over queued-turn grace or busy runtimes.
  if (resolveThreadRequest(thread) !== null) return true;
  if (hasQueuedTurnStart(thread, { now: options.now })) return false;

  const lastVisitedAt =
    options.lastVisitedAt !== undefined ? options.lastVisitedAt : thread.lastVisitedAt;
  const rowInput = lastVisitedAt === thread.lastVisitedAt ? thread : { ...thread, lastVisitedAt };
  const status = resolveThreadListRowStatus(rowInput);

  if (
    status === "approval" ||
    status === "input" ||
    status === "action" ||
    status === "request" ||
    status === "failed" ||
    status === "limited"
  ) {
    return true;
  }
  if (
    status === "preparing" ||
    status === "working" ||
    status === "waiting" ||
    status === "connecting" ||
    status === "reconnecting" ||
    status === "offline"
  ) {
    return false;
  }

  // Only consider proposed plans once the thread is no longer busy or offline.
  if (thread.hasActionableProposedPlan === true) return true;
  // Exclude brand-new blank threads that have never produced a run or woken from snooze.
  if (hasUnseenCompletion(rowInput)) return true;
  if (threadWokeAt(thread, { now: options.now }) !== null) return true;
  return thread.latestRun !== null;
}

/** Cycle to the next actionable key in `orderedKeys`, wrapping around. */
export function resolveNextActionableThreadKey(input: {
  readonly orderedKeys: ReadonlyArray<string>;
  readonly actionableKeys: ReadonlySet<string>;
  readonly currentKey: string | null;
}): string | null {
  const candidates = input.orderedKeys.filter((key) => input.actionableKeys.has(key));
  if (candidates.length === 0) return null;
  if (input.currentKey === null) return candidates[0] ?? null;
  const currentInOrdered = input.orderedKeys.indexOf(input.currentKey);
  if (currentInOrdered === -1) return candidates[0] ?? null;
  for (let offset = 1; offset <= input.orderedKeys.length; offset += 1) {
    const candidate = input.orderedKeys[(currentInOrdered + offset) % input.orderedKeys.length]!;
    if (input.actionableKeys.has(candidate)) {
      return candidate;
    }
  }
  return candidates[0] ?? null;
}
