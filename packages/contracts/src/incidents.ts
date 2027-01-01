import * as Schema from "effect/Schema";
import { AuthSessionId } from "./baseSchemas.ts";

export const IncidentSite = Schema.Literals([
  "SessionStore.markConnected",
  "SessionStore.markDisconnected",
  "AssetAccess.signingKey",
  "AttachmentUpload.signingKey",
  "TaskBudgets.timer",
  "unattributed",
]);
export type IncidentSite = typeof IncidentSite.Type;
export const incidentSites = {
  "SessionStore.markConnected": ["auth/SessionStore.ts", "SessionUpdateFailed"],
  "SessionStore.markDisconnected": ["auth/SessionStore.ts", "SessionUpdateFailed"],
  "AssetAccess.signingKey": ["assets/AssetAccess.ts", "SigningKeyUnavailable"],
  "AttachmentUpload.signingKey": ["assets/AttachmentUpload.ts", "SigningKeyUnavailable"],
  "TaskBudgets.timer": ["orchestration-v2/TaskBudgets.ts", "TimerFailed"],
  unattributed: [null, "UnattributedDefect"],
} as const satisfies Record<IncidentSite, readonly [string | null, string]>;

export const IncidentCommit = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/));
const Positive = Schema.Int.check(Schema.isGreaterThan(0));
const Name = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,80}$/));
export const IncidentTarget = Schema.Struct({
  repository: Schema.String.check(
    Schema.isPattern(/^https:\/\/github\.com\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/),
  ),
  branch: Name,
  base: IncidentCommit,
  model: Name,
  account: Name,
});
export type IncidentTarget = typeof IncidentTarget.Type;
const Timestamp = Schema.Int;
const RuleFields = {
  site: IncidentSite,
  count: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  minutes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1440 })),
  recurrence: Schema.Boolean,
};
export const IncidentRule = Schema.Struct({
  ...RuleFields,
  id: Schema.String,
  enabledAt: Schema.NullOr(Timestamp),
  author: AuthSessionId,
  target: IncidentTarget,
});
export type IncidentRule = typeof IncidentRule.Type;

export const IncidentEvent = Schema.Struct({
  id: Schema.String,
  site: IncidentSite,
  at: Timestamp,
  version: Schema.String,
  build: Schema.NullOr(IncidentCommit),
  trace: Schema.NullOr(
    Schema.Struct({
      traceId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)),
      spanId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{16}$/)),
      parent: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[0-9a-f]{16}$/))),
    }),
  ),
});
export type IncidentEvent = typeof IncidentEvent.Type;
export const IncidentFailureReason = Schema.Literals([
  "executor-unavailable",
  "model-unavailable",
  "repository-unapproved",
  "base-mismatch",
  "worktree-failed",
  "tests-failed",
  "approval-denied",
  "cancelled",
  "pr-closed",
  "receipt-unknown",
  "sync-failed",
  "rule-disabled",
  "permission-revoked",
]);
export type IncidentFailureReason = typeof IncidentFailureReason.Type;
export const IncidentReport = Schema.Struct({
  session: Schema.Literals([
    "unknown",
    "running",
    "approval",
    "completed",
    "cancelled",
    "denied",
    "failed",
    "not-started",
    "model-unavailable",
    "worktree-failed",
    "revoked",
  ]),
  tests: Schema.Literals(["unknown", "passed", "failed", "partial"]),
  revision: Schema.NullOr(IncidentCommit),
  reason: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(120)))),
  sessionUrl: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(2048)))),
  pr: Schema.NullOr(
    Schema.Struct({
      number: Positive,
      state: Schema.Literals(["open", "closed", "merged", "inaccessible", "sync-failed"]),
      mergedAt: Schema.NullOr(Timestamp),
      merge: Schema.NullOr(IncidentCommit),
    }),
  ),
});
export type IncidentReport = typeof IncidentReport.Type;
export const IncidentRound = Schema.Struct({
  id: Schema.String,
  author: AuthSessionId,
  target: IncidentTarget,
  started: Timestamp,
  rule: Schema.NullOr(IncidentRule),
  matches: Schema.Int,
  report: IncidentReport,
  syncFailed: Schema.Boolean,
  deployment: Schema.NullOr(Schema.Struct({ at: Timestamp, build: IncidentCommit })),
  pending: Schema.optionalKey(Schema.Literals(["unknown-build", "excluded", "unverified"])),
  observedFrom: Schema.NullOr(Timestamp),
  passedAt: Schema.NullOr(Timestamp),
  gap: Schema.NullOr(Schema.Literals(["coverage", "mixed", "rollback", "unverified"])),
  recurrence: Schema.NullOr(IncidentEvent),
});
export type IncidentRound = typeof IncidentRound.Type;
export const IncidentScan = Schema.Struct({
  from: Timestamp,
  until: Timestamp,
  manual: Schema.Boolean,
  status: Schema.Literals(["complete", "partial", "failed", "disabled", "restart", "revoked"]),
});
export const IncidentSummary = Schema.Struct({
  key: Schema.String,
  site: IncidentSite,
  count: Positive,
  first: Timestamp,
  last: Timestamp,
  versions: Schema.Array(Schema.String),
  decision: Schema.Literals(["unmatched", "inactive", "existing", "denied", "review", "started"]),
  rounds: Schema.Array(IncidentRound),
});
export type IncidentSummary = typeof IncidentSummary.Type;

export const IncidentSnapshot = Schema.Struct({
  canManage: Schema.Boolean,
  canRepair: Schema.Boolean,
  target: Schema.NullOr(IncidentTarget),
  enabledAt: Schema.NullOr(Timestamp),
  lastSuccess: Schema.NullOr(Timestamp),
  runtime: Schema.NullOr(IncidentCommit),
  rules: Schema.Array(IncidentRule),
  scans: Schema.Array(IncidentScan),
  incidents: Schema.Array(IncidentSummary),
  events: Schema.Array(
    Schema.Struct({ ...IncidentEvent.fields, cursor: Schema.Int, collected: Timestamp }),
  ),
  suspects: Schema.Array(IncidentCommit),
  goodBuild: Schema.NullOr(IncidentCommit),
  comparedBuild: Schema.NullOr(IncidentCommit),
  references: Schema.Array(Positive),
});
export type IncidentSnapshot = typeof IncidentSnapshot.Type;
export const IncidentQuery = Schema.Struct({
  session: AuthSessionId,
  key: Schema.optionalKey(Schema.String),
  before: Schema.optionalKey(Schema.Int),
});
export type IncidentQuery = typeof IncidentQuery.Type;
export const IncidentAction = Schema.Union([
  Schema.Struct({ type: Schema.Literal("toggle"), enabled: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("scan") }),
  Schema.Struct({
    type: Schema.Literal("rule"),
    ...RuleFields,
    id: Schema.optionalKey(Schema.String),
    enabled: Schema.Boolean,
    target: IncidentTarget,
  }),
  Schema.Struct({ type: Schema.Literal("disableRule"), id: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("repair"),
    key: Schema.String,
    previous: Schema.NullOr(Schema.String),
    target: IncidentTarget,
  }),
  Schema.Struct({
    type: Schema.Literals(["sync", "stop"]),
    key: Schema.String,
    round: Schema.String,
  }),
]);
export type IncidentAction = typeof IncidentAction.Type;
export class IncidentError extends Schema.TaggedError<IncidentError>()("IncidentError", {
  reason: Schema.Literals(["denied", "stale", "storage", "unavailable"]),
}) {
  override get message() {
    return "The incident center could not complete this request.";
  }
}
