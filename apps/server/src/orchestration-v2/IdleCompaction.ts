import {
  isListedThreadLineage,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ThreadProjection,
  type ProviderThreadId,
} from "@t3tools/contracts";
import {
  COMPACTION_SUGGESTION_MIN_TOKENS,
  resumeCompactionAvailableAtMs,
} from "@t3tools/shared/claudeCompaction";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

import { isActiveRun } from "./CommandPolicy.ts";
import { runOutcome } from "./RestartBackgroundNote.ts";

// Claude Code's idleCompaction defaults to 200K and won't go below 100K. Below
// that a cold re-read is cheap, so compacting mostly loses context for little
// saving.
const MIN_CONTEXT_TOKENS = COMPACTION_SUGGESTION_MIN_TOKENS;
// Start this long before the cache expires: enough for the session to resume
// and send the compaction while the cache is still warm.
const LEAD_MS = 2 * 60_000;
export const BOT_ANTIGRAVITY_IDLE_COMPACTION_MIN_TOKENS = 120_000;
export const ANTIGRAVITY_IDLE_COMPACTION_DELAY_MS = 90_000;
export const ANTIGRAVITY_IDLE_COMPACTION_CACHE_WINDOW_MS = 270_000;
const ANTIGRAVITY_IDLE_COMPACTION_CLOCK_SKEW_MS = 60_000;
const CLAUDE_SESSION_CRON_TASK_PREFIX = "claude-session-cron:";

// ScheduleWakeup and session crons live only in the Claude process without
// blocking process replacement. An owed subagent wake is a background_task too; owed command
// and monitor wakes keep their kind, so IdleCompactionService asks the live session.
function blocksIdleCompaction(
  task: Pick<OrchestrationV2PendingBackgroundTask, "taskId" | "kind">,
): boolean {
  return (
    task.kind === "background_task" ||
    (task.kind === "command" && task.taskId.startsWith(CLAUDE_SESSION_CRON_TASK_PREFIX))
  );
}

export const IDLE_COMPACTION_MESSAGE_ID_PREFIX = "idle-compact:";

export interface IdleCompactionPolicy {
  readonly allowAntigravityBot?: boolean | undefined;
}

/** Extracts the run id encoded in an idle compaction message id, if present. */
export function expectedIdleCompactionRunId(messageId: string, threadId: string): string | null {
  const prefix = `${IDLE_COMPACTION_MESSAGE_ID_PREFIX}${threadId}:`;
  if (!messageId.startsWith(prefix)) return null;
  const runId = messageId.slice(prefix.length);
  return runId.length > 0 ? runId : null;
}

function latestTokenUsage(
  providerTurns: OrchestrationV2ThreadProjection["providerTurns"],
  providerThreadId: ProviderThreadId | null,
) {
  return providerTurns
    .filter((turn) => turn.providerThreadId === providerThreadId && turn.tokenUsage !== undefined)
    .map((turn) => turn.tokenUsage!)
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
}

function latestAttemptTokenUsage(
  providerTurns: OrchestrationV2ThreadProjection["providerTurns"],
  providerThreadId: ProviderThreadId | null,
  runAttemptId: string | null,
) {
  if (runAttemptId === null) return undefined;
  return providerTurns
    .filter(
      (turn) =>
        turn.providerThreadId === providerThreadId &&
        turn.runAttemptId === runAttemptId &&
        turn.tokenUsage !== undefined,
    )
    .map((turn) => turn.tokenUsage!)
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
}

/**
 * A request served fully from cache creates no cache entry and reports no TTL, but it still
 * refreshes the cache. That expiry is unknown, so it is null.
 */
function promptCacheEndMs(usage: ReturnType<typeof latestTokenUsage>): number | null {
  const endMs = Date.parse(usage?.promptCacheExpiresAt ?? "");
  return Number.isFinite(endMs) ? endMs : null;
}

export function isPromptCacheWarm(
  providerTurns: OrchestrationV2ThreadProjection["providerTurns"],
  providerThreadId: ProviderThreadId | null,
  nowMs: number,
): boolean {
  const endMs = promptCacheEndMs(latestTokenUsage(providerTurns, providerThreadId));
  return endMs !== null && nowMs < endMs;
}

export type IdleCompactionRecords = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "providerThreads"
  | "providerTurns"
  | "runtimeRequests"
  | "turnItems"
  | "contextTransfers"
>;

/**
 * When an idle Claude thread should compact, or null when it should not. The
 * window ends when the prompt cache of Claude's last request expires (1h on
 * subscriptions, 5m on API keys); compacting after that pays a full uncached
 * read.
 */
export function idleCompactionWindow(
  {
    thread,
    runs,
    messages,
    providerThreads,
    providerTurns,
    runtimeRequests,
    turnItems,
    contextTransfers,
  }: IdleCompactionRecords,
  nowMs: number,
  policy?: IdleCompactionPolicy,
): {
  readonly runId: (typeof runs)[number]["id"];
  readonly startMs: number;
  readonly endMs: number;
  readonly hasNativeBackgroundWork: boolean;
  readonly driver: "claudeAgent" | "antigravity";
} | null {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return null;
  if (thread.settledAt !== null || thread.settledOverride === "settled") return null;
  if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
    return null;
  if (!isListedThreadLineage(thread.lineage)) return null;
  // A removed or steered queued message leaves a cancelled run that never started.
  const latestRun = runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .reduce<(typeof runs)[number] | null>(
      (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
      null,
    );
  // A completed run that lost awaited background work waits for its restart-continuation note.
  if (latestRun === null || runOutcome(latestRun) !== "completed" || latestRun.completedAt === null)
    return null;
  const message = messages.find((candidate) => candidate.id === latestRun.userMessageId);
  // Never compact a compaction, so one idle spell compacts at most once.
  if (message === undefined || message.text.trim().toLowerCase() === "/compact") return null;
  // Delegated children report later as their own message, so they never count as native work.
  const pendingNativeBackgroundWork = derivePendingBackgroundWork({
    latestRun,
    runs,
    providerThreads,
    turnItems: turnItems.filter((item) => item.type !== "subagent" || item.origin !== "app_owned"),
    activeProviderThreadId: thread.activeProviderThreadId,
  });
  if (
    runtimeRequests.some((request) => request.status === "pending") ||
    // A pending merge-back belongs to the user's next message.
    contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.targetThreadId === thread.id &&
        transfer.status === "pending",
    ) ||
    pendingNativeBackgroundWork.some(blocksIdleCompaction)
  )
    return null;
  const providerThread = providerThreads.find(
    (candidate) => candidate.id === thread.activeProviderThreadId,
  );
  // The thread's current selection receives the /compact, so it must still match this session.
  if (
    providerThread === undefined ||
    providerThread.id !== latestRun.providerThreadId ||
    providerThread.providerInstanceId !== thread.providerInstanceId ||
    latestRun.providerInstanceId !== thread.providerInstanceId
  )
    return null;
  if (providerThread.driver === "claudeAgent") {
    const usage = latestTokenUsage(providerTurns, providerThread.id);
    if ((usage?.usedTokens ?? 0) < MIN_CONTEXT_TOKENS) return null;
    const endMs = promptCacheEndMs(usage);
    if (endMs === null || nowMs >= endMs) return null;
    return {
      runId: latestRun.id,
      startMs: endMs - LEAD_MS,
      endMs,
      hasNativeBackgroundWork: pendingNativeBackgroundWork.length > 0,
      driver: "claudeAgent",
    };
  }
  if (providerThread.driver === "antigravity" && policy?.allowAntigravityBot === true) {
    // Only trust fresh usage tied to the latest run's active attempt so pre-compaction turns never re-trigger.
    const usage = latestAttemptTokenUsage(
      providerTurns,
      providerThread.id,
      latestRun.activeAttemptId,
    );
    if (usage === undefined || usage.usedTokens < BOT_ANTIGRAVITY_IDLE_COMPACTION_MIN_TOKENS) {
      return null;
    }
    const anchorMs = Date.parse(usage.updatedAt);
    if (
      !Number.isFinite(anchorMs) ||
      anchorMs > nowMs + ANTIGRAVITY_IDLE_COMPACTION_CLOCK_SKEW_MS
    ) {
      return null;
    }
    const endMs = anchorMs + ANTIGRAVITY_IDLE_COMPACTION_CACHE_WINDOW_MS;
    if (nowMs >= endMs) return null;
    return {
      runId: latestRun.id,
      startMs: anchorMs + ANTIGRAVITY_IDLE_COMPACTION_DELAY_MS,
      endMs,
      hasNativeBackgroundWork: pendingNativeBackgroundWork.length > 0,
      driver: "antigravity",
    };
  }
  return null;
}

/**
 * Whether a client's "When you return" compaction came from a copy of the thread that is behind:
 * the thread is busy, or the run that ended last left a conversation that is small or still
 * cached, so an up-to-date client would have sent the message as is. Reads only that run, which a
 * dispatch always loads; a run without usage, such as a failed compaction, proves nothing.
 */
export function isStaleReturnCompaction(
  {
    thread,
    runs,
    attempts,
    providerTurns,
  }: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "attempts" | "providerTurns">,
  nowMs: number,
): boolean {
  if (runs.some((run) => run.status === "queued" || isActiveRun(run))) return true;
  const latestRun = runs
    .filter((run) => run.startedAt !== null)
    .reduce<(typeof runs)[number] | null>(
      (latest, run) => (latest === null || runRanAfter(run, latest) ? run : latest),
      null,
    );
  // A rewound run's usage describes context the conversation dropped.
  if (latestRun === null || latestRun.status === "rolled_back") return false;
  const attemptIds = new Set(
    attempts.filter((attempt) => attempt.runId === latestRun.id).map((attempt) => attempt.id),
  );
  const usage = providerTurns
    .filter(
      (turn) =>
        turn.providerThreadId === thread.activeProviderThreadId &&
        turn.runAttemptId !== null &&
        attemptIds.has(turn.runAttemptId),
    )
    .flatMap((turn) => (turn.tokenUsage === undefined ? [] : [turn.tokenUsage]))
    .reduce<(typeof providerTurns)[number]["tokenUsage"]>(
      (latest, candidate) =>
        latest === undefined || Date.parse(candidate.updatedAt) >= Date.parse(latest.updatedAt)
          ? candidate
          : latest,
      undefined,
    );
  if (usage === undefined) return false;
  if (usage.usedTokens < MIN_CONTEXT_TOKENS) return true;
  const availableAt = resumeCompactionAvailableAtMs({ provider: "claudeAgent", ...usage });
  return availableAt !== null && nowMs < availableAt;
}
