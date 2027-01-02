import {
  BotRouterInboxDecisionPayload,
  BotRouterInboxIssueCreatePayload,
  BotRouterInboxItemKind,
  BotRouterInboxLaneAttentionPayload,
  BotRouterInboxWatchdogPayload,
  BotWatchdogCircuitState,
  BotWatchdogFaultKind,
  BotWatchdogHealthStatus,
  BotWatchdogTargetKind,
  NonNegativeInt,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const WATCHDOG_STATE_VERSION = 1 as const;

export const PersistedWatchdogTarget = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  targetKind: BotWatchdogTargetKind,
  healthStatus: BotWatchdogHealthStatus,
  circuitState: BotWatchdogCircuitState,
  faultKind: Schema.NullOr(BotWatchdogFaultKind),
  recoveryCount: NonNegativeInt,
  lastErrorFingerprint: Schema.NullOr(Schema.String),
  lastErrorSummary: Schema.NullOr(Schema.String),
  fingerprintCounts: Schema.Record(Schema.String, NonNegativeInt),
  nextRetryAtMs: Schema.NullOr(Schema.Number),
  mutedUntilMs: Schema.NullOr(Schema.Number),
  confirmationReason: Schema.NullOr(Schema.String),
  lastObservedFailureRunId: Schema.NullOr(RunId),
  lastRecoveredAtMs: Schema.NullOr(Schema.Number),
});
export type PersistedWatchdogTarget = typeof PersistedWatchdogTarget.Type;

export const WatchdogState = Schema.Struct({
  version: Schema.Literal(WATCHDOG_STATE_VERSION),
  targets: Schema.Array(PersistedWatchdogTarget),
});
export type WatchdogState = typeof WatchdogState.Type;

export const decodeWatchdogState = Schema.decodeUnknownOption(Schema.fromJsonString(WatchdogState));
export const encodeWatchdogState = Schema.encodeSync(fromJsonStringPretty(WatchdogState));
export const emptyWatchdogState = (): WatchdogState => ({
  version: WATCHDOG_STATE_VERSION,
  targets: [],
});

export const INBOX_STATE_VERSION = 1 as const;

/** True for epoch milliseconds that `DateTime.make` can represent, so persisted timestamps stay renderable. */
export const isValidPersistedMillis = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && Option.isSome(DateTime.make(value));

export const PersistedInboxEntry = Schema.Struct({
  id: Schema.String,
  kind: BotRouterInboxItemKind,
  dedupeKey: Schema.String,
  targetThreadId: Schema.NullOr(ThreadId),
  targetTitle: Schema.String,
  laneThreadId: Schema.NullOr(ThreadId),
  summary: Schema.String,
  detail: Schema.NullOr(Schema.String),
  requestId: Schema.NullOr(RuntimeRequestId),
  createdAtMs: Schema.Number,
  resolvedAtMs: Schema.NullOr(Schema.Number),
  updatedSeq: Schema.Number,
  decision: Schema.optional(BotRouterInboxDecisionPayload),
  issueCreate: Schema.optional(BotRouterInboxIssueCreatePayload),
  watchdog: Schema.optional(BotRouterInboxWatchdogPayload),
  laneAttention: Schema.optional(BotRouterInboxLaneAttentionPayload),
});
export type PersistedInboxEntry = typeof PersistedInboxEntry.Type;

export const PersistedMilestoneToken = Schema.Struct({
  key: Schema.String,
  token: Schema.String,
});
export type PersistedMilestoneToken = typeof PersistedMilestoneToken.Type;

export const PersistedDeferredLocalHold = Schema.Struct({
  targetThreadId: ThreadId,
  targetTitle: Schema.String,
  summary: Schema.String,
  detail: Schema.NullOr(Schema.String),
  createdAtMs: Schema.Number,
  updatedSeq: Schema.Number,
});
export type PersistedDeferredLocalHold = typeof PersistedDeferredLocalHold.Type;

export const InboxState = Schema.Struct({
  version: Schema.Literal(INBOX_STATE_VERSION),
  entries: Schema.Array(PersistedInboxEntry),
  /** Stored separately from `entries` so older servers ignore `decision_needed` without dropping state. */
  decisionEntries: Schema.optional(Schema.Array(PersistedInboxEntry)),
  notifiedMilestoneTokens: Schema.optional(Schema.Array(PersistedMilestoneToken)),
  botLaunchedThreadIds: Schema.optional(Schema.Array(ThreadId)),
  suppressedCompletionWakeThreadIds: Schema.optional(Schema.Array(ThreadId)),
  deferredLocalThreadIds: Schema.optional(Schema.Array(ThreadId)),
  deferredLocalHolds: Schema.optional(Schema.Array(PersistedDeferredLocalHold)),
  dismissedDecisionKeys: Schema.optional(Schema.Array(Schema.String)),
});
export type InboxState = typeof InboxState.Type;

export const decodeInboxState = Schema.decodeUnknownOption(Schema.fromJsonString(InboxState));
export const encodeInboxState = Schema.encodeSync(fromJsonStringPretty(InboxState));
export const emptyInboxState = (): InboxState => ({ version: INBOX_STATE_VERSION, entries: [] });
