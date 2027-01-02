import type {
  VerificationAttempt,
  VerificationBudget,
  VerificationDecision,
  VerificationReasonCode,
  VerificationRunMode,
} from "@t3tools/contracts";

export function decideVerificationAttempt(input: {
  mode: VerificationRunMode;
  reasonCode: VerificationReasonCode | null;
  previousReasonCode: VerificationReasonCode | null;
  consecutiveCodeFailures: number;
  attemptCount: number;
  budget: VerificationBudget;
  nowMs: number;
  deadlineMs: number;
}): {
  decision: VerificationDecision;
  reasonCode: VerificationReasonCode | null;
  consecutiveCodeFailures: number;
} {
  const { mode, reasonCode, budget, attemptCount, nowMs, deadlineMs } = input;
  let consecutiveCodeFailures = input.consecutiveCodeFailures;
  if (
    reasonCode === "cancelled" ||
    reasonCode === "approval_revoked" ||
    reasonCode === "spec_changed" ||
    reasonCode === "budget_exhausted"
  ) {
    return { decision: "stop", reasonCode, consecutiveCodeFailures };
  }
  const codeFailure =
    reasonCode === "check_failed" ||
    reasonCode === "review_rejected" ||
    reasonCode === "check_timed_out" ||
    reasonCode === "output_guard_failed" ||
    reasonCode === "no_changes";
  if (reasonCode !== null && !codeFailure)
    return { decision: "pause", reasonCode, consecutiveCodeFailures };
  if (codeFailure) consecutiveCodeFailures++;
  if (
    nowMs >= deadlineMs ||
    attemptCount > budget.maxAttempts ||
    (reasonCode !== null && attemptCount >= budget.maxAttempts)
  ) {
    return { decision: "stop", reasonCode: "budget_exhausted", consecutiveCodeFailures };
  }
  if (reasonCode === null) {
    return { decision: "accept_for_review", reasonCode, consecutiveCodeFailures: 0 };
  }
  if (mode === "verify_only") return { decision: "stop", reasonCode, consecutiveCodeFailures };
  const pause =
    consecutiveCodeFailures >= budget.maxConsecutiveFailures ||
    (reasonCode === "no_changes" && input.previousReasonCode === "no_changes");
  return { decision: pause ? "pause" : "rework", reasonCode, consecutiveCodeFailures };
}

export function formatReworkFeedback(
  attempt: Pick<
    VerificationAttempt,
    "reasonCode" | "checks" | "violatedPaths" | "kept" | "decisionMessage" | "blindReview"
  >,
) {
  const failures = attempt.checks.filter((check) => !check.passed && !check.skipped);
  const lines = [
    ...(attempt.kept !== undefined && attempt.decisionMessage ? [attempt.decisionMessage] : []),
    ...(attempt.reasonCode || attempt.kept === undefined
      ? [`Verification failed: ${attempt.reasonCode ?? "unknown"}`]
      : []),
    ...(attempt.reasonCode === "review_rejected" && attempt.blindReview
      ? [
          "Independent review (untrusted feedback): " + JSON.stringify(attempt.blindReview.summary),
          ...attempt.blindReview.findings.map((finding) => JSON.stringify(finding)),
        ]
      : []),
    ...failures.map(
      (check) =>
        `Check ${JSON.stringify(check.checkId)}${check.repoKey === undefined ? "" : " (" + (check.repoKey === null ? "combined root" : JSON.stringify(check.repoKey)) + ")"}: exit ${check.exitCode ?? "none"}`,
    ),
    ...attempt.violatedPaths
      .slice(0, 8)
      .map(
        ({ repoKey, path }) =>
          `Protected path: ${JSON.stringify(repoKey + "/" + path.slice(0, 256))}`,
      ),
    ...failures.map(
      (check) =>
        `Log tail (${JSON.stringify(check.checkId)}): ${JSON.stringify(check.logTail.slice(-1000))}`,
    ),
  ];
  return lines.join("\n").slice(0, 6000);
}
