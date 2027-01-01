import { isVerificationThread } from "./managedExecutionThread.ts";
import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2LimitRecovery,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type * as ProjectionStore from "./ProjectionStore.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

export function explicitLimitResume(recovery: OrchestrationV2LimitRecovery) {
  if (recovery.explicitResume !== undefined) return recovery.explicitResume;
  // Before the flag, a scheduler arm and its replacements used server-owned command IDs.
  const id = recovery.requestId;
  if (id === undefined) return false;
  return ![
    "limit-arm:",
    "limit-resume:",
    "command:fixture:usage-limit-recovery:retry-arm:",
    "command:runtime-reconcile:",
  ].some((prefix) => id.startsWith(prefix));
}

export function limitResumeIdentity(threadId: string, recovery: OrchestrationV2LimitRecovery) {
  return `limit-resume:${threadId}:${recovery.runId}:${Date.parse(recovery.resetAt)}:${recovery.requestId ?? "legacy"}`;
}

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  if (
    isVerificationThread(thread) ||
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  // A thread delegated from a linked environment is resumed by its parent environment,
  // whose budget and authorization this server cannot verify.
  const automatic = autoResume && !thread.lineage?.workflowStep && thread.delegatedFrom == null;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    if (!automatic && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume: automatic,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  if (recovery.autoResume && !automatic && !explicitLimitResume(recovery)) {
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-disarm:${identity}:${recovery.requestId ?? "legacy"}`),
      threadId: thread.id,
      limitRecovery: { runId: recovery.runId, resetAt: recovery.resetAt, autoResume: false },
    };
  }
  if (
    !recovery.autoResume ||
    resetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = limitResumeIdentity(thread.id, recovery);
  return {
    type: "message.dispatch",
    commandId: CommandId.make(deliveryIdentity),
    messageId: MessageId.make(deliveryIdentity),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined ? { automaticRetry: true as const } : {}),
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}
