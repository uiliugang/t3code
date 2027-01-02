import * as Schema from "effect/Schema";
import { MessageId, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

export const ComparisonBaseline = Schema.Struct({
  path: TrimmedNonEmptyString,
  commit: Schema.String.check(Schema.isPattern(/^(?:[\da-f]{40}|[\da-f]{64})$/)),
});
export type ComparisonBaseline = typeof ComparisonBaseline.Type;

const Candidate = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  selection: ModelSelection,
});
export const ComparisonCreate = Schema.Struct({
  projectId: ProjectId,
  task: Schema.String,
  branch: TrimmedNonEmptyString,
  startFromOrigin: Schema.Boolean,
  repositories: Schema.optionalKey(Schema.Array(Schema.Struct({ path: TrimmedNonEmptyString }))),
  candidates: Schema.Array(Candidate).check(Schema.isMinLength(2), Schema.isMaxLength(32)),
});
export type ComparisonCreate = typeof ComparisonCreate.Type;

export const ComparisonQuery = Schema.Struct({
  threadId: ThreadId,
  evidence: Schema.Boolean,
});
export type ComparisonQuery = typeof ComparisonQuery.Type;

export const ComparisonAction = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("receipt"),
    attempt: Schema.Int,
    threadId: ThreadId,
    outcome: Schema.Literals(["started", "failed", "uncertain"]),
    reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1024))),
  }),
  Schema.Struct({
    type: Schema.Literal("retry"),
    requestId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
    threadId: ThreadId,
    attempt: Schema.Int,
  }),
  Schema.Struct({
    type: Schema.Literal("verify"),
    threadId: ThreadId,
    requestId: TrimmedNonEmptyString,
    command: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
    targets: Schema.Array(ThreadId).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  }),
  Schema.Struct({
    type: Schema.Literal("review"),
    threadId: ThreadId,
    requestId: TrimmedNonEmptyString,
    model: ModelSelection,
  }),
]);
export type ComparisonAction = typeof ComparisonAction.Type;

const EvidenceFile = Schema.Struct({
  repository: Schema.String,
  path: Schema.String,
  kind: Schema.Literals(["A", "M", "D"]),
  added: Schema.NullOr(Schema.Number),
  removed: Schema.NullOr(Schema.Number),
  patch: Schema.String,
  truncated: Schema.Boolean,
});
export type ComparisonFile = typeof EvidenceFile.Type;

const ComparisonCheck = Schema.Struct({
  command: Schema.String,
  status: Schema.Literals([
    "running",
    "passed",
    "failed",
    "environment",
    "timeout",
    "cancelled",
    "unauthorized",
    "unknown",
  ]),
  log: Schema.String,
  durationMs: Schema.NullOr(Schema.Number),
  version: Schema.String,
  requestId: Schema.String,
});
export type ComparisonCheck = typeof ComparisonCheck.Type;

const Review = Schema.Struct({
  requestId: Schema.String,
  model: ModelSelection,
  status: Schema.Literals(["running", "completed", "failed"]),
  report: Schema.String,
  usage: Schema.optionalKey(Schema.NullOr(Schema.String)),
  estimate: Schema.optionalKey(Schema.NullOr(Schema.String)),
  rate: Schema.optionalKey(Schema.String),
  version: Schema.String,
  durationMs: Schema.NullOr(Schema.Number),
});
export type ComparisonReview = typeof Review.Type;

export const ComparisonCandidate = Schema.Struct({
  ...Candidate.fields,
  status: Schema.Literals([
    "preparing",
    "running",
    "waiting",
    "completed",
    "startup-failed",
    "failed",
    "cancelled",
    "uncertain",
    "unavailable",
  ]),
  attempt: Schema.Int,
  reason: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  worktree: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Schema.Number),
  endedAt: Schema.NullOr(Schema.Number),
  summary: Schema.NullOr(Schema.String),
  files: Schema.NullOr(Schema.Array(EvidenceFile)),
  version: Schema.NullOr(Schema.String),
  tests: Schema.Array(ComparisonCheck),
  verification: Schema.NullOr(ComparisonCheck),
  usage: Schema.NullOr(Schema.String),
  estimate: Schema.NullOr(Schema.String),
});
export type ComparisonCandidate = typeof ComparisonCandidate.Type;
export const ModelComparison = Schema.Struct({
  id: ThreadId,
  projectId: ProjectId,
  branch: Schema.String,
  task: Schema.String,
  baselines: Schema.Array(ComparisonBaseline),
  candidates: Schema.Array(ComparisonCandidate),
  review: Schema.NullOr(Review),
  reviewRates: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  version: Schema.String,
});
export type ModelComparison = typeof ModelComparison.Type;

export class ModelComparisonError extends Schema.TaggedError<ModelComparisonError>()(
  "ModelComparisonError",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}
