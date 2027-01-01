import * as Schema from "effect/Schema";
import {
  CheckpointRef,
  CommandId,
  IsoDateTime,
  NonBlankString,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  VerificationAttemptId,
  VerificationRunId,
  WorkItemId,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { WorkItemParticipant } from "./workItemParticipant.ts";

export const VerificationRunMode = Schema.Literals(["agent_loop", "verify_only", "optimize"]);
export type VerificationRunMode = typeof VerificationRunMode.Type;
export const VerificationRunStatus = Schema.Literals([
  "queued",
  "preparing",
  "agent_running",
  "checkpoint_wait",
  "checking",
  "reviewing",
  "finalizing",
  "paused",
  "stopping",
  "passed",
  "failed",
  "cancelled",
]);
export type VerificationRunStatus = typeof VerificationRunStatus.Type;
export const VerificationReasonCode = Schema.Literals([
  "check_failed",
  "review_rejected",
  "review_unavailable",
  "check_timed_out",
  "output_guard_failed",
  "no_changes",
  "protected_path_changed",
  "workspace_changed",
  "candidate_incomplete",
  "environment_blocked",
  "checkpoint_unavailable",
  "executor_interfered",
  "crash_during_check",
  "infrastructure_error",
  "approval_revoked",
  "spec_changed",
  "budget_exhausted",
  "cancelled",
]);
export type VerificationReasonCode = typeof VerificationReasonCode.Type;
export const VerificationDecision = Schema.Literals([
  "accept_for_review",
  "rework",
  "pause",
  "stop",
]);
export type VerificationDecision = typeof VerificationDecision.Type;

const boundedInt = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));
const DigestVersion = Schema.Literal(1);
const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const GitSha = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
const CheckId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
export const VerificationRepoKey = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
export type VerificationRepoKey = typeof VerificationRepoKey.Type;
export const VerificationRepoIdentity = Schema.Struct({
  kind: Schema.Literals(["remote", "local"]),
  canonicalId: TrimmedNonEmptyString,
});
export type VerificationRepoIdentity = typeof VerificationRepoIdentity.Type;
const Repository = { repoKey: VerificationRepoKey, repoIdentity: VerificationRepoIdentity };
export const VerificationRepoTarget = Schema.Struct({
  ...Repository,
  readOnly: Schema.optionalKey(Schema.Boolean),
});
export type VerificationRepoTarget = typeof VerificationRepoTarget.Type;
export const VerificationRepoSnapshot = Schema.Struct({
  ...Repository,
  baseCommitSha: GitSha,
  baselineTreeSha: GitSha,
  candidateCommitSha: GitSha,
  candidateTreeSha: GitSha,
  checkpointRef: CheckpointRef,
  branch: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
});
export type VerificationRepoSnapshot = typeof VerificationRepoSnapshot.Type;
export const VerificationCandidateManifest = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  baselineBundleSha: Digest,
  candidateBundleSha: Digest,
  repoSnapshots: Schema.Array(VerificationRepoSnapshot).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(32),
  ),
});
export type VerificationCandidateManifest = typeof VerificationCandidateManifest.Type;
export const VerificationRepoPathRule = Schema.Struct({
  repoKey: VerificationRepoKey,
  pattern: NonBlankString.check(Schema.isMaxLength(512)),
});
export type VerificationRepoPathRule = typeof VerificationRepoPathRule.Type;
export const VerificationRepoPath = Schema.Struct({
  repoKey: VerificationRepoKey,
  path: Schema.String.check(Schema.isMinLength(1)),
});
export type VerificationRepoPath = typeof VerificationRepoPath.Type;

const GuardLiterals = Schema.Array(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
).check(Schema.isMaxLength(4));
export const VerificationOutputGuards = Schema.Struct({
  mustContain: GuardLiterals,
  mustNotContain: GuardLiterals,
});
export type VerificationOutputGuards = typeof VerificationOutputGuards.Type;
export const VerificationCheckSpec = Schema.Struct({
  id: CheckId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  repoKey: Schema.NullOr(VerificationRepoKey),
  command: NonBlankString.check(Schema.isMaxLength(4096)),
  cwd: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  timeoutSeconds: boundedInt(5, 1800),
  outputGuards: Schema.optionalKey(VerificationOutputGuards),
});
export type VerificationCheckSpec = typeof VerificationCheckSpec.Type;
const PortOffset = boundedInt(0, 19);
export const VerificationManagedServiceSpec = Schema.Struct({
  id: CheckId.check(Schema.isPattern(/^[a-zA-Z0-9_]+$/)),
  name: VerificationCheckSpec.fields.name,
  repoKey: VerificationRepoKey,
  command: VerificationCheckSpec.fields.command,
  cwd: VerificationCheckSpec.fields.cwd,
  readiness: Schema.Union([
    Schema.Struct({ type: Schema.Literal("tcp"), portOffset: PortOffset }),
    Schema.Struct({
      type: Schema.Literal("http"),
      portOffset: PortOffset,
      path: NonBlankString.check(Schema.isMaxLength(1024), Schema.isPattern(/^\/(?!\/)[^\s\\#]*$/)),
    }),
  ]),
  startupTimeoutSeconds: boundedInt(5, 120),
});
export type VerificationManagedServiceSpec = typeof VerificationManagedServiceSpec.Type;
export const VerificationBudget = Schema.Struct({
  maxAttempts: boundedInt(1, 20),
  attemptTimeoutMinutes: boundedInt(2, 60),
  maxWallMinutes: boundedInt(5, 480),
  maxConsecutiveFailures: boundedInt(1, 10),
});
export type VerificationBudget = typeof VerificationBudget.Type;
export const DEFAULT_VERIFICATION_BUDGET = {
  maxAttempts: 5,
  attemptTimeoutMinutes: 15,
  maxWallMinutes: 60,
  maxConsecutiveFailures: 3,
} as const satisfies VerificationBudget;
export const DEFAULT_BASELINE_TEST_PRESET_VERSION = 1;
export const DEFAULT_VERIFICATION_PROTECTED_PATHS = [
  "**/package.json",
  "**/package-lock.json",
  "**/pnpm-lock.yaml",
  "**/yarn.lock",
  "**/bun.lock",
  "**/tsconfig*.json",
  "**/vitest.config.*",
  "**/jest.config.*",
  "**/vite.config.*",
  "**/Makefile",
  "**/go.mod",
  "**/go.sum",
  "**/pyproject.toml",
  "**/pytest.ini",
  ".github/workflows/**",
] as const;
export const VerificationOptimizationSpec = Schema.Struct({
  metricCheckId: CheckId,
  extractor: Schema.Union([
    Schema.Struct({
      type: Schema.Literal("regex"),
      pattern: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
      group: boundedInt(1, 5),
    }),
    Schema.Struct({
      type: Schema.Literal("json_path"),
      path: TrimmedNonEmptyString.check(
        Schema.isMaxLength(512),
        Schema.isPattern(/^[^.\s]+(?:\.[^.\s]+)*$/),
      ),
    }),
  ]),
  direction: Schema.Literals(["maximize", "minimize"]),
  targetValue: Schema.optionalKey(Schema.Finite),
  minImprovementDelta: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type VerificationOptimizationSpec = typeof VerificationOptimizationSpec.Type;
export const VerificationBlindReviewSpec = Schema.Struct({
  enabled: Schema.Boolean,
  modelSelection: ModelSelection,
  timeoutSeconds: boundedInt(30, 600),
});
export type VerificationBlindReviewSpec = typeof VerificationBlindReviewSpec.Type;
export const VerificationBlindReviewResult = Schema.Struct({
  verdict: Schema.Literals(["pass", "fail"]),
  summary: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
  findings: Schema.Array(
    Schema.Struct({
      severity: Schema.Literals(["blocking", "warning"]),
      file: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
      message: TrimmedNonEmptyString.check(Schema.isMaxLength(1000)),
    }),
  ).check(Schema.isMaxLength(32)),
  reviewThreadId: Schema.NullOr(ThreadId),
  durationMs: NonNegativeInt,
});
export type VerificationBlindReviewResult = typeof VerificationBlindReviewResult.Type;
export const VerificationSpec = Schema.Struct({
  blindReview: Schema.optionalKey(VerificationBlindReviewSpec),
  digestVersion: DigestVersion,
  repositories: Schema.Array(VerificationRepoTarget).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(32),
  ),
  checks: Schema.Array(VerificationCheckSpec).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  services: Schema.optionalKey(
    Schema.Array(VerificationManagedServiceSpec).check(Schema.isMaxLength(4)),
  ),
  protectedPaths: Schema.Array(VerificationRepoPathRule).check(Schema.isMaxLength(64)),
  protectBaselineTests: Schema.Boolean,
  baselineTestPresetVersion: Schema.Literal(DEFAULT_BASELINE_TEST_PRESET_VERSION),
  requireChanges: Schema.Boolean,
  budget: VerificationBudget,
  optimization: Schema.optionalKey(VerificationOptimizationSpec),
});
export type VerificationSpec = typeof VerificationSpec.Type;

const presetIdentity = {
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(64), Schema.isPattern(/^[-\w.]+$/)),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  description: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(300))),
};
const protectedPatterns = Schema.Array(VerificationRepoPathRule.fields.pattern).check(
  Schema.isMaxLength(64),
);
const presetCheck = Schema.Struct({
  ...VerificationCheckSpec.fields,
  id: Schema.optionalKey(CheckId.check(Schema.isPattern(/^[-\w.]+$/))),
  repoKey: Schema.optionalKey(VerificationCheckSpec.fields.repoKey),
  timeoutSeconds: Schema.optionalKey(VerificationCheckSpec.fields.timeoutSeconds),
});
export const T3VerificationPreset = Schema.Struct({
  ...presetIdentity,
  checks: Schema.Array(presetCheck).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  protectedPaths: Schema.optionalKey(protectedPatterns),
  protectBaselineTests: Schema.optionalKey(Schema.Boolean),
  requireChanges: Schema.optionalKey(Schema.Boolean),
  budget: Schema.optionalKey(
    Schema.Struct({
      maxAttempts: Schema.optionalKey(VerificationBudget.fields.maxAttempts),
      attemptTimeoutMinutes: Schema.optionalKey(VerificationBudget.fields.attemptTimeoutMinutes),
      maxWallMinutes: Schema.optionalKey(VerificationBudget.fields.maxWallMinutes),
      maxConsecutiveFailures: Schema.optionalKey(VerificationBudget.fields.maxConsecutiveFailures),
    }),
  ),
});
export type T3VerificationPreset = typeof T3VerificationPreset.Type;
export const VerificationSuggestedDraft = Schema.Struct({
  checks: VerificationSpec.fields.checks,
  protectedPaths: protectedPatterns,
  protectBaselineTests: Schema.Boolean,
  requireChanges: Schema.Boolean,
  budget: VerificationBudget,
});
export type VerificationSuggestedDraft = typeof VerificationSuggestedDraft.Type;
export const VerificationProjectPreset = Schema.Struct({
  ...presetIdentity,
  ...VerificationSuggestedDraft.fields,
});
export type VerificationProjectPreset = typeof VerificationProjectPreset.Type;

export const VerificationCheckResult = Schema.Struct({
  checkId: CheckId,
  repoKey: Schema.optionalKey(Schema.NullOr(VerificationRepoKey)),
  skipped: Schema.optionalKey(Schema.Literal(true)),
  passed: Schema.Boolean,
  exitCode: Schema.NullOr(Schema.Int),
  timedOut: Schema.Boolean,
  outputGuardFailed: Schema.Boolean,
  durationMs: NonNegativeInt,
  // Older hosts have no id. Null means this execution could not publish a file.
  logId: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isUUID()))),
  logTail: Schema.String.check(Schema.isMaxLength(4096)),
});
export type VerificationCheckResult = typeof VerificationCheckResult.Type;
export const VerificationAttempt = Schema.Struct({
  id: VerificationAttemptId,
  runId: VerificationRunId,
  sequence: boundedInt(1, 20),
  metricValue: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  kept: Schema.optionalKey(Schema.Boolean),
  phase: Schema.Literals(["editing", "capturing", "checking", "reviewing", "decided"]),
  blindReview: Schema.optionalKey(Schema.NullOr(VerificationBlindReviewResult)),
  threadId: Schema.NullOr(ThreadId),
  executorRunId: Schema.NullOr(RunId),
  manifest: Schema.NullOr(VerificationCandidateManifest),
  changedPaths: Schema.Array(VerificationRepoPath),
  violatedPaths: Schema.Array(VerificationRepoPath),
  checks: Schema.Array(VerificationCheckResult).check(Schema.isMaxLength(8)),
  passed: Schema.NullOr(Schema.Boolean),
  reasonCode: Schema.NullOr(VerificationReasonCode),
  decision: Schema.NullOr(VerificationDecision),
  decisionMessage: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1000))),
  startedAt: IsoDateTime,
  finishedAt: Schema.NullOr(IsoDateTime),
});
export type VerificationAttempt = typeof VerificationAttempt.Type;
const RunState = {
  mode: VerificationRunMode,
  parentRunId: Schema.NullOr(VerificationRunId),
  threadId: Schema.NullOr(ThreadId),
  specRevision: PositiveInt,
  status: VerificationRunStatus,
  attemptCount: boundedInt(0, 20),
  latestReasonCode: Schema.NullOr(VerificationReasonCode),
  verifiedAttemptId: Schema.NullOr(VerificationAttemptId),
  verifiedBundleSha: Schema.NullOr(Digest),
  staleReason: Schema.NullOr(Schema.Literals(["spec_changed", "workspace_changed"])),
  updatedAt: IsoDateTime,
};
const SpecIdentity = {
  projectId: ProjectId,
  repoIdentitiesHash: Digest,
  digestVersion: DigestVersion,
  specHash: Digest,
};
export const VerificationRepoTrack = Schema.Struct({
  repoKey: VerificationRepoKey,
  threadId: ThreadId,
  attemptCount: boundedInt(0, 20),
  status: Schema.Literals([
    "queued",
    "editing",
    "checking",
    "ready",
    "rework",
    "cancelled",
    "failed",
  ]),
});
export const VerificationTrackStrategy = Schema.Literals(["first_pass", "all_complete"]);
export const VerificationTrack = Schema.Struct({
  trackId: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  threadId: ThreadId,
  modelSelection: WorkItemParticipant.fields.modelSelection,
  status: VerificationRunStatus,
  latestAttemptId: Schema.NullOr(VerificationAttemptId),
  startedAt: IsoDateTime,
  endedAt: Schema.NullOr(IsoDateTime),
});
export type VerificationTrack = typeof VerificationTrack.Type;
export const VerificationRun = Schema.Struct({
  parallelStrategy: Schema.optionalKey(Schema.NullOr(VerificationTrackStrategy)),
  tracks: Schema.optionalKey(Schema.Array(VerificationTrack).check(Schema.isMaxLength(4))),
  repoTracks: Schema.optionalKey(Schema.Array(VerificationRepoTrack).check(Schema.isMaxLength(32))),
  id: VerificationRunId,
  version: PositiveInt,
  workItemId: WorkItemId,
  ...SpecIdentity,
  ...RunState,
  frozenSpec: VerificationSpec,
  participant: Schema.NullOr(WorkItemParticipant),
  executorRunId: Schema.NullOr(RunId),
  baselineBundleSha: Schema.NullOr(Digest),
  baselineMetricValue: Schema.optionalKey(Schema.Finite),
  bestAttemptId: Schema.optionalKey(VerificationAttemptId),
  bestMetricValue: Schema.optionalKey(Schema.Finite),
  bestBundleSha: Schema.optionalKey(Digest),
  consecutiveCodeFailures: NonNegativeInt,
  pauseMessage: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1000))),
  deadlineAt: IsoDateTime,
  stopRequestedAt: Schema.NullOr(IsoDateTime),
  startedAt: IsoDateTime,
  endedAt: Schema.NullOr(IsoDateTime),
});
export type VerificationRun = typeof VerificationRun.Type;
export const WorkItemVerificationSummary = Schema.Struct({
  runId: VerificationRunId,
  ...RunState,
  maxAttempts: VerificationBudget.fields.maxAttempts,
  repoCount: boundedInt(1, 32),
  stale: Schema.Boolean,
});
export type WorkItemVerificationSummary = typeof WorkItemVerificationSummary.Type;
export const WorkItemVerificationEvidence = Schema.Struct({
  blindReview: Schema.optionalKey(VerificationBlindReviewResult),
  runId: VerificationRunId,
  attemptId: VerificationAttemptId,
  specHash: Digest,
  manifest: VerificationCandidateManifest,
  verifiedAt: IsoDateTime,
  trackId: Schema.optionalKey(TrimmedNonEmptyString),
  requiresTrackSelection: Schema.optionalKey(Schema.Boolean),
  acceptedBundleSha: Schema.optionalKey(Digest),
  acceptedVerifiedAt: Schema.optionalKey(IsoDateTime),
});
export type WorkItemVerificationEvidence = typeof WorkItemVerificationEvidence.Type;

export class VerificationError extends Schema.TaggedError<VerificationError>()(
  "VerificationError",
  {
    reasonCode: Schema.optional(VerificationReasonCode),
    code: Schema.Literals([
      "invalid_request",
      "invalid_state",
      "not_found",
      "conflict",
      "approval_required",
      "unsupported",
      "persistence",
      "execution",
    ]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const VerificationApproveSpecInput = Schema.Struct({
  projectId: ProjectId,
  spec: VerificationSpec,
});
export type VerificationApproveSpecInput = typeof VerificationApproveSpecInput.Type;
export const VerificationApproveSpecResult = Schema.Struct({
  ...SpecIdentity,
  approvedAt: IsoDateTime,
});
export type VerificationApproveSpecResult = typeof VerificationApproveSpecResult.Type;
export const VerificationRevokeSpecInput = Schema.Struct(SpecIdentity);
export type VerificationRevokeSpecInput = typeof VerificationRevokeSpecInput.Type;
export const VerificationRevokeSpecResult = Schema.Struct({ revokedAt: IsoDateTime });
export type VerificationRevokeSpecResult = typeof VerificationRevokeSpecResult.Type;
export const VerificationStartInput = Schema.Struct({
  commandId: CommandId,
  workItemId: WorkItemId,
  specRevision: PositiveInt,
  spec: VerificationSpec,
  participant: Schema.optionalKey(WorkItemParticipant),
  repoParticipants: Schema.optionalKey(Schema.Record(VerificationRepoKey, WorkItemParticipant)),
  tracks: Schema.optionalKey(
    Schema.Struct({
      strategy: VerificationTrackStrategy,
      participants: Schema.Array(WorkItemParticipant).check(
        Schema.isMinLength(2),
        Schema.isMaxLength(4),
      ),
    }),
  ),
}).check(
  Schema.makeFilter(
    (input) =>
      [input.tracks, input.participant, input.repoParticipants].filter(Boolean).length === 1 &&
      (!input.spec.optimization || !input.spec.blindReview?.enabled) &&
      (!(input.tracks || input.repoParticipants) ||
        !(input.spec.optimization || input.spec.blindReview?.enabled)) &&
      (!input.tracks ||
        (!input.spec.blindReview?.enabled &&
          input.tracks.participants.length <= input.spec.budget.maxAttempts)),
  ),
);
export type VerificationStartInput = typeof VerificationStartInput.Type;
export const VerificationStartResult = Schema.Struct({ run: VerificationRun });
export type VerificationStartResult = typeof VerificationStartResult.Type;
export const VerificationReverifyInput = Schema.Struct({
  commandId: CommandId,
  parentRunId: VerificationRunId,
  trackId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type VerificationReverifyInput = typeof VerificationReverifyInput.Type;
export const VerificationReverifyResult = VerificationStartResult;
export type VerificationReverifyResult = typeof VerificationReverifyResult.Type;
export const VerificationRunActionInput = Schema.Struct({
  runId: VerificationRunId,
  expectedVersion: PositiveInt,
  action: Schema.Literals(["pause", "resume", "stop"]),
});
export type VerificationRunActionInput = typeof VerificationRunActionInput.Type;
export const VerificationRunActionResult = VerificationStartResult;
export type VerificationRunActionResult = typeof VerificationRunActionResult.Type;
export const VerificationApprovedSpec = Schema.Struct({
  ...SpecIdentity,
  spec: VerificationSpec,
  approvedAt: IsoDateTime,
});
export type VerificationApprovedSpec = typeof VerificationApprovedSpec.Type;
export const VerificationInspectProjectInput = Schema.Struct({ projectId: ProjectId });
export type VerificationInspectProjectInput = typeof VerificationInspectProjectInput.Type;
export const VerificationInspectedRepository = Schema.Struct({
  ...Repository,
  defaultBranch: Schema.NullOr(TrimmedNonEmptyString),
  checkoutRootLabel: TrimmedNonEmptyString,
  eligible: Schema.Boolean,
  reason: Schema.NullOr(Schema.String),
});
export type VerificationInspectedRepository = typeof VerificationInspectedRepository.Type;
export const VerificationInspectProjectResult = Schema.Struct({
  supportsBlindReview: Schema.optionalKey(Schema.Boolean),
  eligible: Schema.Boolean,
  supportsRepoParticipants: Schema.optionalKey(Schema.Boolean),
  reason: Schema.NullOr(Schema.String),
  repository: Schema.NullOr(VerificationRepoTarget),
  repositories: Schema.optionalKey(Schema.Array(VerificationInspectedRepository)),
  ineligibleRepositories: Schema.optionalKey(Schema.Array(VerificationInspectedRepository)),
  supportsOptimization: Schema.optionalKey(Schema.Boolean),
  approvedSpecs: Schema.optionalKey(Schema.Array(VerificationApprovedSpec)),
  presets: Schema.optionalKey(
    Schema.Array(VerificationProjectPreset).check(Schema.isMaxLength(16)),
  ),
  presetError: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(500)))),
});
export type VerificationInspectProjectResult = typeof VerificationInspectProjectResult.Type;
export const VerificationSuggestSpecInput = Schema.Struct({
  workItemId: WorkItemId,
  projectId: ProjectId,
});
export type VerificationSuggestSpecInput = typeof VerificationSuggestSpecInput.Type;
export const VerificationSuggestSpecResult = Schema.Struct({
  draft: VerificationSuggestedDraft,
  rationale: Schema.String,
  detectedSources: Schema.Array(Schema.String),
});
export type VerificationSuggestSpecResult = typeof VerificationSuggestSpecResult.Type;
export const VerificationGetRunInput = Schema.Struct({
  runId: VerificationRunId,
  checkAcceptedTrees: Schema.optionalKey(Schema.Boolean),
});
export type VerificationGetRunInput = typeof VerificationGetRunInput.Type;
export const VerificationGetRunResult = Schema.Struct({
  ...VerificationStartResult.fields,
  driftedRepoKeys: Schema.optionalKey(Schema.Array(VerificationRepoKey)),
});
export type VerificationGetRunResult = typeof VerificationGetRunResult.Type;
export const VerificationListAttemptsInput = Schema.Struct({ runId: VerificationRunId });
export type VerificationListAttemptsInput = typeof VerificationListAttemptsInput.Type;
export const VerificationListAttemptsResult = Schema.Struct({
  attempts: Schema.Array(VerificationAttempt).check(Schema.isMaxLength(20)),
});
export type VerificationListAttemptsResult = typeof VerificationListAttemptsResult.Type;
export const VerificationGetAttemptLogInput = Schema.Struct({
  attemptId: VerificationAttemptId,
  checkId: CheckId,
  logId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
  offset: Schema.optionalKey(NonNegativeInt),
  limit: Schema.optionalKey(boundedInt(1, 65536)),
});
export type VerificationGetAttemptLogInput = typeof VerificationGetAttemptLogInput.Type;
export const VerificationGetAttemptLogResult = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(65536)),
  nextOffset: Schema.NullOr(NonNegativeInt),
});
export type VerificationGetAttemptLogResult = typeof VerificationGetAttemptLogResult.Type;
