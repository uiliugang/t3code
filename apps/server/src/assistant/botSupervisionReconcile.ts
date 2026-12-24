import type {
  OrchestrationV2ThreadShell,
  ThreadId,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import { ThreadId as ThreadIdSchema } from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import {
  threadPullRequestKeyOf,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";

export const PR_FAULT_MAX_ESCALATIONS = 2;
const PR_FAULT_ESCALATION_COOLDOWN_MS = 10 * 60_000;
export const MAX_PERSISTED_PR_FAULT_ENTRIES = 500;
export const MAX_PERSISTED_FAILED_RUN_WAKE_KEYS = 500;

export type PullRequestFaultKind = "failing" | "conflicting" | "changes-requested";

export function isExplicitlyUnwatchedPullRequest(link: ThreadPullRequestLink): boolean {
  return link.watch === undefined && link.endedWatch !== undefined;
}

export function extractOpenPullRequestFaults(
  link: ThreadPullRequestLink,
): ReadonlyArray<PullRequestFaultKind> {
  if (
    link.source === "stack-dismissed" ||
    link.snapshot === null ||
    link.snapshot.state !== "open" ||
    link.snapshot.isDraft === true ||
    isExplicitlyUnwatchedPullRequest(link)
  ) {
    return [];
  }
  const faults: Array<PullRequestFaultKind> = [];
  if (link.snapshot.checksState === "failing") faults.push("failing");
  if (link.snapshot.mergeability === "conflicting") faults.push("conflicting");
  if (link.snapshot.reviewDecision === "changes-requested") faults.push("changes-requested");
  return faults.toSorted();
}

export const isPullRequestFaultKind = (value: string): value is PullRequestFaultKind =>
  value === "failing" || value === "conflicting" || value === "changes-requested";

/**
 * True only for a live, open, non-draft, non-unwatched PR with explicit recovery evidence for
 * this single fault dimension. Missing/null fields never count as recovery.
 */
export function isPullRequestFaultDimensionResolved(
  link: ThreadPullRequestLink,
  dimension: PullRequestFaultKind,
): boolean {
  if (
    link.source === "stack-dismissed" ||
    link.snapshot === null ||
    link.snapshot.state !== "open" ||
    link.snapshot.isDraft === true ||
    isExplicitlyUnwatchedPullRequest(link)
  ) {
    return false;
  }
  if (dimension === "failing") {
    return link.snapshot.checksState === "passing";
  }
  if (dimension === "conflicting") {
    return link.snapshot.mergeability === "mergeable";
  }
  return (
    link.snapshot.reviewDecision !== undefined &&
    link.snapshot.reviewDecision !== null &&
    link.snapshot.reviewDecision !== "changes-requested"
  );
}

/**
 * True only when a previously faulty open PR has no current faults and explicit evidence that
 * every recorded fault dimension recovered. Missing/null fields never count as recovery.
 */
export function isPullRequestFaultResolved(
  link: ThreadPullRequestLink,
  existingFaultSignature: string,
): boolean {
  if (extractOpenPullRequestFaults(link).length > 0) return false;
  for (const part of existingFaultSignature.split(",")) {
    if (
      part.length > 0 &&
      isPullRequestFaultKind(part) &&
      !isPullRequestFaultDimensionResolved(link, part)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Merges current faults with historical dimensions that still lack positive recovery evidence.
 * A link with no current faults never inherits historical faults (draft, terminal, unwatched, or
 * pending links must not fabricate faults).
 */
export function mergeUnresolvedFaultDimensions(
  link: ThreadPullRequestLink,
  existingFaultSignature: string | undefined,
  currentFaults: ReadonlyArray<PullRequestFaultKind>,
): ReadonlyArray<PullRequestFaultKind> {
  if (currentFaults.length === 0) return [];
  const merged = new Set<PullRequestFaultKind>(currentFaults);
  if (existingFaultSignature !== undefined) {
    for (const part of existingFaultSignature.split(",")) {
      if (
        part.length > 0 &&
        isPullRequestFaultKind(part) &&
        !isPullRequestFaultDimensionResolved(link, part)
      ) {
        merged.add(part);
      }
    }
  }
  return [...merged].toSorted();
}

export function isAutoWatchableOpenPullRequest(link: ThreadPullRequestLink): boolean {
  return (
    link.source !== "stack-dismissed" &&
    link.snapshot !== null &&
    link.snapshot.state === "open" &&
    link.snapshot.isDraft !== true &&
    link.watch === undefined &&
    link.endedWatch === undefined
  );
}

export function prFaultCardDedupeKeyPrefixes(threadId: ThreadId): readonly [string, string] {
  return [`${String(threadId)}\0pr_fault_attention\0`, `${String(threadId)}\0pr_fault_blocker\0`];
}

export function hasOpenLinkedPullRequest(shell: OrchestrationV2ThreadShell | null): boolean;
export function hasOpenLinkedPullRequest(links: ReadonlyArray<ThreadPullRequestLink>): boolean;
export function hasOpenLinkedPullRequest(
  value: OrchestrationV2ThreadShell | ReadonlyArray<ThreadPullRequestLink> | null,
): boolean {
  if (value === null) return false;
  if (Array.isArray(value)) {
    return value.some((link) => link.watch !== undefined || link.snapshot?.state === "open");
  }
  const shell = value as OrchestrationV2ThreadShell;
  if (shell.deletedAt !== null) return false;
  return visibleThreadPullRequests(threadPullRequestsOf(shell)).some(
    (link) => link.watch !== undefined || link.snapshot?.state === "open",
  );
}

export function isSettledThreadShell(
  thread: Pick<OrchestrationV2ThreadShell, "settledOverride" | "settledAt">,
): boolean {
  return (
    thread.settledOverride === "settled" ||
    (thread.settledOverride !== "active" && thread.settledAt !== null)
  );
}

const ACTIVE_THREAD_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
]);

export function isThreadActivelyRunning(shell: OrchestrationV2ThreadShell): boolean {
  return (
    shell.activeRunId != null ||
    ACTIVE_THREAD_STATUSES.has(shell.status) ||
    (shell.activityRunStatus != null && ACTIVE_THREAD_STATUSES.has(shell.activityRunStatus)) ||
    backgroundWorkHoldsCompletion(
      (shell.pendingBackgroundTasks ?? []).filter((task) => !isPullRequestWatchTask(task)),
    ) ||
    (shell.runningSubagentCount ?? 0) > 0 ||
    shell.blockedOnThreadWait === true
  );
}

interface PullRequestFaultFingerprint {
  readonly prKey: string;
  readonly prUrl: string;
  readonly headSha: string | null;
  readonly faultSignature: string;
  readonly fingerprint: string;
}

export function pullRequestFaultFingerprint(
  link: ThreadPullRequestLink,
  faults: ReadonlyArray<PullRequestFaultKind>,
): PullRequestFaultFingerprint {
  const headSha = link.watch?.headSha ?? link.endedWatch?.headSha ?? null;
  const faultSignature = faults.toSorted().join(",");
  return {
    prKey: threadPullRequestKeyOf(link),
    prUrl: link.url,
    headSha,
    faultSignature,
    fingerprint: `${link.url}\0${headSha ?? "no-head"}\0${faultSignature}`,
  };
}

const PersistedPrFaultEntry = Schema.Struct({
  threadId: ThreadIdSchema,
  prKey: Schema.String,
  prUrl: Schema.String,
  headSha: Schema.NullOr(Schema.String),
  faultSignature: Schema.String,
  fingerprint: Schema.String,
  lastRunId: Schema.NullOr(Schema.String),
  lastAction: Schema.Literals(["attention_card", "lane_wake", "blocker"]),
  escalatedCount: Schema.Number,
  lastEscalatedAtMs: Schema.Number,
  blockerEscalated: Schema.Boolean,
});
export type PersistedPrFaultEntry = typeof PersistedPrFaultEntry.Type;

const trimFailedRunWakeKeys = (keys: ReadonlyArray<string>): ReadonlyArray<string> =>
  keys.slice(-MAX_PERSISTED_FAILED_RUN_WAKE_KEYS);

const FailedRunWakeKeys = Schema.Array(Schema.String).pipe(
  Schema.decodeTo(
    Schema.Array(Schema.String),
    SchemaTransformation.transform({
      decode: trimFailedRunWakeKeys,
      encode: trimFailedRunWakeKeys,
    }),
  ),
  Schema.withDecodingDefault(Effect.succeed([])),
);

const SupervisionReconcileState = Schema.Struct({
  version: Schema.Literal(1),
  prFaults: Schema.Array(PersistedPrFaultEntry),
  deliveryExceptions: Schema.optional(Schema.Array(Schema.String)),
  failedRunWakeKeys: FailedRunWakeKeys,
});

export const decodeSupervisionReconcileState = Schema.decodeUnknownOption(
  Schema.fromJsonString(SupervisionReconcileState),
);
export const encodeSupervisionReconcileState = Schema.encodeSync(
  fromJsonStringPretty(SupervisionReconcileState),
);

type PrFaultAction =
  | "skip"
  | "adopt_head_only"
  | "record_attention_card"
  | "wake_lane"
  | "escalate_blocker";

interface EvaluatePrFaultActionInput {
  readonly existing: PersistedPrFaultEntry | undefined;
  readonly current: {
    readonly headSha: string | null;
    readonly faultSignature: string;
  };
  readonly currentRunId: string | null;
  readonly nowMs: number;
  readonly autoRemediate: boolean;
  readonly allowRetryAfterRun: boolean;
  readonly maxEscalations?: number;
  readonly cooldownMs?: number;
}

const headShaCompatible = (left: string | null, right: string | null): boolean =>
  left === right || left === null || right === null;

export function evaluatePrFaultAction(input: EvaluatePrFaultActionInput): PrFaultAction {
  const {
    existing,
    current,
    currentRunId,
    nowMs,
    autoRemediate,
    allowRetryAfterRun,
    maxEscalations = PR_FAULT_MAX_ESCALATIONS,
    cooldownMs = PR_FAULT_ESCALATION_COOLDOWN_MS,
  } = input;
  const sameSignature =
    existing !== undefined && existing.faultSignature === current.faultSignature;
  const sameHead = existing !== undefined && headShaCompatible(existing.headSha, current.headSha);
  const adoptedHeadOnly =
    existing !== undefined && existing.headSha === null && current.headSha !== null;

  if (existing?.blockerEscalated === true) {
    return adoptedHeadOnly ? "adopt_head_only" : "skip";
  }

  if (!autoRemediate) {
    if (
      existing !== undefined &&
      sameSignature &&
      sameHead &&
      (existing.lastAction === "attention_card" || existing.lastAction === "blocker")
    ) {
      if (allowRetryAfterRun && currentRunId !== null && currentRunId !== existing.lastRunId) {
        return "record_attention_card";
      }
      return adoptedHeadOnly ? "adopt_head_only" : "skip";
    }
    return "record_attention_card";
  }

  if (existing !== undefined && existing.escalatedCount >= maxEscalations) {
    return "escalate_blocker";
  }

  if (existing !== undefined && existing.lastAction === "lane_wake" && sameSignature) {
    if (sameHead) {
      if (allowRetryAfterRun && currentRunId !== null && currentRunId !== existing.lastRunId) {
        return "wake_lane";
      }
      return adoptedHeadOnly ? "adopt_head_only" : "skip";
    }
    if (currentRunId !== existing.lastRunId || nowMs - existing.lastEscalatedAtMs >= cooldownMs) {
      return "wake_lane";
    }
    return "skip";
  }

  return "wake_lane";
}
