import { makeForegroundWorkTracker } from "../orchestration-v2/foregroundWork.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import {
  isBotLaneThreadId,
  isListedThreadLineage,
  type ClientActivityLease,
  type EnvironmentId,
  type OrchestrationV2DomainEvent,
  type Project,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import {
  RelayApi,
  RelayAgentActivityPublishRateLimitedError,
  RelayAuthInvalidError,
  type RelayAgentActivityPublishProofPayload,
  type RelayAgentActivityWakeProofPayload,
  RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import {
  type SubagentRequestAwareness,
  projectThreadAwarenessV2,
  subagentUserWait,
  turnItemCanChangeUserWait,
} from "@t3tools/shared/agentAwareness";
import { boundedAdd } from "@t3tools/shared/boundedSet";
import { routineSpan } from "@t3tools/shared/observability";
import {
  backgroundWorkHoldsCompletion,
  monitorHoldsWakeCompletion,
  turnItemUpdateCanEndBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import {
  normalizeRelayIssuer,
  RELAY_ACTIVITY_PUBLISH_TYP,
  RELAY_ACTIVITY_WAKE_TYP,
} from "@t3tools/shared/relayJwt";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";
import type { OrchestratorV2Error } from "../orchestration-v2/Orchestrator.ts";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import { AGENT_ACTIVITY_PENDING_REMOVALS_SECRET } from "../cloud/config.ts";
import { readAgentActivityRelay, isOfficialActivityRelay } from "./AgentAwarenessRelayConfig.ts";
import { EnvironmentSigningKey } from "../cloud/environmentKeys.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { transportErrorCode } from "../httpClientErrors.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";

export class AgentAwarenessRelay extends Context.Service<
  AgentAwarenessRelay,
  {
    readonly publishThread: (threadId: ThreadId) => Effect.Effect<void>;
    readonly readActivity: () => Effect.Effect<
      ReadonlyArray<RelayAgentActivityState>,
      | ProjectService.ProjectOperationError
      | OrchestratorV2Error
      | ServerSecretStore.SecretStoreError
    >;
    readonly drain: Effect.Effect<void>;
    readonly requestCatchUp: () => Effect.Effect<void>;
    /** Call once the link's credential is gone, before another link is stored. */
    readonly forgetLink: Effect.Effect<void>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/relay/AgentAwarenessRelay") {}

function eventThreadId(event: OrchestrationV2DomainEvent): ThreadId {
  return event.threadId;
}

function shouldPublishAgentAwarenessEvent(
  event: OrchestrationV2DomainEvent,
  foreground: boolean,
): boolean {
  if (event.type === "thread.created" && event.payload.historyOrigin === "v1_import") {
    return false;
  }
  switch (event.type) {
    case "thread.created":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.metadata-updated":
    case "thread.pull-request-link-updated":
    case "thread.pull-request-synced":
    case "thread.issue-synced":
    case "thread.settled":
    case "thread.model-selection-updated":
    case "thread.provider-switched":
    case "run.created":
    case "run.updated":
    case "runtime-request.updated":
    case "subagent.updated":
    case "provider-thread.updated":
      return true;
    // Unsettling must not re-alert a dismissed result.
    case "thread.unsettled":
    case "thread.guest-share-updated":
    case "thread.snoozed":
    case "thread.unsnoozed":
    case "thread.auto-settle-set":
    case "thread.pinned":
    case "thread.unpinned":
    case "thread.pin-reordered":
    case "thread.active-reordered":
    case "thread.tags-updated":
    case "thread.tool-overrides-updated":
    case "thread.visited":
    case "thread.visit-recorded":
    case "thread.marked-unread":
    case "thread.runtime-mode-updated":
    case "thread.interaction-mode-updated":
    case "run.background-work-cancelled":
    case "run.output-submitted":
    case "run-attempt.created":
    case "run-attempt.updated":
    case "node.updated":
    case "provider-session.attached":
    case "provider-session.updated":
    case "provider-session.detached":
    case "provider-turn.updated":
      return false;
    case "turn-item.updated":
      return (
        turnItemCanChangeUserWait(event.payload) ||
        (!foreground && turnItemUpdateCanEndBackgroundWork(event.payload))
      );
    case "message.updated":
    case "plan.updated":
    case "checkpoint-scope.created":
    case "checkpoint.captured":
    case "checkpoint.rollback-requested":
    case "context-handoff.updated":
    case "context-transfer.created":
    case "context-transfer.updated":
      return false;
  }
}

export const makeAgentAwarenessPublishWorker = Effect.fnUntraced(function* <R>(
  publish: (threadId: ThreadId) => Effect.Effect<void, never, R>,
) {
  const queued = new Set<ThreadId>();
  const worker = yield* makeDrainableWorker((threadId: ThreadId) =>
    Effect.sync(() => queued.delete(threadId)).pipe(Effect.andThen(publish(threadId))),
  );
  const enqueue = (threadId: ThreadId) =>
    Effect.suspend(() => {
      if (queued.has(threadId)) return Effect.void;
      // Remove queued IDs when processing starts so publication can queue one later update.
      queued.add(threadId);
      return worker.enqueue(threadId);
    }).pipe(Effect.uninterruptible);
  return { enqueue, drain: worker.drain };
});

function agentAwarenessPublishIdentity(
  state: RelayAgentActivityState | null,
  subagentRequest: SubagentRequestAwareness | null = null,
  latestRunId: AgentAwarenessThread["latestRunId"] = null,
): string {
  if (state === null) {
    return "null";
  }
  const { updatedAt: _updatedAt, modelTitle, ...rest } = state;
  // The relay alerts on every result or wait it receives, and picking another model is not a new one.
  const meaningfulState = isHeartbeatPhase(state.phase) ? { ...rest, modelTitle } : rest;
  // A publish pause can hide the running phase between two results, just as
  // a child's next request reads the same as its last one but is a new wait.
  const id =
    state.phase === "completed" || state.phase === "failed"
      ? latestRunId
      : (subagentRequest?.requestId ?? null);
  return JSON.stringify(id === null ? meaningfulState : [meaningfulState, id]);
}

const CLEARED_PUBLISH_IDENTITY = agentAwarenessPublishIdentity(null);

// A published tombstone stays recorded so repeats are skipped, but it is not live state.
function hasLivePublishedState(
  publishedStateByThread: ReadonlyMap<ThreadId, string>,
  threadId: ThreadId,
): boolean {
  const identity = publishedStateByThread.get(threadId);
  return identity !== undefined && identity !== CLEARED_PUBLISH_IDENTITY;
}

function resolveAgentActivityPublishingStartupState(input: {
  readonly relayConfigured: boolean;
  readonly publishEnabled: boolean;
}): "waiting-for-link" | "disabled" | "enabled" {
  if (!input.relayConfigured) {
    return "waiting-for-link";
  }
  return input.publishEnabled ? "enabled" : "disabled";
}

/** How long a finished turn waits to be read before phones alert, while someone is at a computer. */
export const PHONE_ALERT_HOLD_MS = 2 * 60 * 1000;
// A result left unsent by a restart still alerts when it is at most this old.
const RESTARTED_ALERT_MAX_AGE_MS = 5 * 60 * 1000;

/** A finished turn whose alert has not gone out. */
interface HeldCompletion {
  readonly runId: AgentAwarenessThread["latestRunId"];
  readonly projectId: string | null;
  readonly state: RelayAgentActivityState;
  /** A visit from this time on has seen the result. */
  readonly resultAtMs: number;
  /** Left unsent by the process before this one, so it has waited already. */
  readonly restarted: boolean;
  /** Whether the completion passed its initial 5-second confirmation. */
  confirmed: boolean;
  /** When an earlier unread result of this thread was due, so back-to-back turns still alert. */
  dueMs: number | null;
  /** Earliest unread timestamp behind an inherited dueMs, if any. */
  dueSinceMs: number | null;
  /** Set while the alert waits to be read. */
  holdUntilMs?: number;
  /** The relay drops alerts stamped over two minutes ago, so a late one is stamped when it goes out. */
  releasedAt?: string;
}

// The relay marks a Live Activity stale 10 minutes after each push, so a long run with no phase
// change must be re-published sooner or iOS shows "Out of date".
const RELAY_AGENT_ACTIVITY_HEARTBEAT_INTERVAL_MS = 4 * 60 * 1000;
// Skip threads refreshed within the last 3 minutes so a recent publish is not immediately repeated
// on the next 4-minute tick; worst-case renewal stays under 7 minutes inside the 10-minute window.
const RELAY_AGENT_ACTIVITY_HEARTBEAT_MIN_AGE_NANOS = 3n * 60n * 1_000_000_000n;

// Waiting phases are left out: Android keys alerts by phase and time, so a fresh time would re-alert.
function isHeartbeatPhase(phase: RelayAgentActivityState["phase"] | undefined): boolean {
  return phase === "starting" || phase === "running";
}

function isWaitingPhase(phase: RelayAgentActivityState["phase"] | undefined): boolean {
  return phase === "waiting_for_approval" || phase === "waiting_for_input";
}

function isActivePhase(phase: RelayAgentActivityState["phase"] | undefined): boolean {
  return isHeartbeatPhase(phase) || isWaitingPhase(phase);
}

// The same wait reads the same apart from the project title, which a rename changes.
function waitIdentity(
  state: RelayAgentActivityState,
  subagentRequest: SubagentRequestAwareness | null,
): string {
  return agentAwarenessPublishIdentity({ ...state, projectTitle: "" }, subagentRequest);
}

const PersistedHeldCompletion = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  resultAtMs: Schema.Number,
  projectId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  state: Schema.optionalKey(RelayAgentActivityState),
  read: Schema.optionalKey(Schema.Boolean),
  dueMs: Schema.optionalKey(Schema.Number),
  unreadSinceMs: Schema.optionalKey(Schema.Number),
  unreadResultTimes: Schema.optionalKey(Schema.Array(Schema.Number)),
});
type PersistedHeldCompletionEntry = Omit<typeof PersistedHeldCompletion.Type, "threadId">;

const MAX_UNREAD_RESULT_TIMES = 32;

function mergeUnreadResultTimes(
  existing: ReadonlyArray<number> | undefined,
  addedMs?: number,
): ReadonlyArray<number> {
  const next = new Set(existing ?? []);
  if (addedMs !== undefined) next.add(addedMs);
  const sorted = [...next].sort((a, b) => a - b);
  return sorted.length > MAX_UNREAD_RESULT_TIMES ? sorted.slice(-MAX_UNREAD_RESULT_TIMES) : sorted;
}

function pruneUnreadResultTimes(
  thread: Pick<AgentAwarenessThread, "lastVisitedAt">,
  times: ReadonlyArray<number> | undefined,
): ReadonlyArray<number> {
  if (times === undefined || times.length === 0) return [];
  return times.filter((resultAtMs) => !resultReadSince(thread, resultAtMs));
}

function sameNumberArray(
  a: ReadonlyArray<number> | undefined,
  b: ReadonlyArray<number> | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function toPersistedHeldFields(entry: PersistedHeldCompletionEntry): PersistedHeldCompletionEntry {
  return {
    runId: entry.runId,
    resultAtMs: entry.resultAtMs,
    ...(entry.projectId !== undefined ? { projectId: entry.projectId } : {}),
    ...(entry.state !== undefined ? { state: entry.state } : {}),
    ...(entry.read !== undefined ? { read: entry.read } : {}),
    ...(entry.dueMs !== undefined ? { dueMs: entry.dueMs } : {}),
    ...(entry.unreadSinceMs !== undefined ? { unreadSinceMs: entry.unreadSinceMs } : {}),
    ...(entry.unreadResultTimes !== undefined
      ? { unreadResultTimes: entry.unreadResultTimes }
      : {}),
  };
}

function persistedDueMs(entry: PersistedHeldCompletionEntry | undefined): number | null {
  if (entry === undefined || entry.state === undefined) return null;
  return entry.dueMs ?? entry.resultAtMs + PHONE_ALERT_HOLD_MS;
}

function sameRelayAgentActivityState(
  a: RelayAgentActivityState | undefined,
  b: RelayAgentActivityState | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return (
    a.environmentId === b.environmentId &&
    a.threadId === b.threadId &&
    a.projectTitle === b.projectTitle &&
    a.threadTitle === b.threadTitle &&
    a.phase === b.phase &&
    a.headline === b.headline &&
    a.detail === b.detail &&
    a.modelTitle === b.modelTitle &&
    a.updatedAt === b.updatedAt &&
    a.deepLink === b.deepLink
  );
}

const PendingRemovalsJson = Schema.fromJsonString(
  Schema.Struct({
    source: Schema.String,
    threads: Schema.Array(ThreadId),
    heldCompletions: Schema.optionalKey(Schema.Array(PersistedHeldCompletion)),
  }),
);
const decodePendingRemovals = Schema.decodeUnknownOption(PendingRemovalsJson);
const encodePendingRemovals = Schema.encodeEffect(PendingRemovalsJson);

const RELAY_AGENT_ACTIVITY_DETAIL_MAX_LENGTH = 160;
const TERMINAL_ACTIVITY_TTL_MS = 15 * 60_000;
const REDACTED_RELAY_AGENT_FAILURE_DETAIL = "The agent run failed.";
const RELAY_AGENT_ACTIVITY_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000] as const;
const isRelayAuthInvalidError = Schema.is(RelayAuthInvalidError);
const isRelayPublishRateLimitedError = Schema.is(RelayAgentActivityPublishRateLimitedError);
// Nothing else re-queues a thread when the network returns, so a lost terminal state is retried until it lands.
const RELAY_AGENT_ACTIVITY_STEADY_RETRY_DELAY_MS = 60_000;
// A 404/410 from the relay wake endpoint means this relay/environment does not support it right now;
// back off exponentially at the environment level instead of retrying every thread or probing hourly forever.
const RELAY_AGENT_ACTIVITY_UNSUPPORTED_COOLDOWN_MS = 60 * 60_000;
const RELAY_AGENT_ACTIVITY_UNSUPPORTED_MAX_COOLDOWN_MS = 24 * 60 * 60_000;
// A transient transport or gateway failure is shared by every active thread, so one per-endpoint
// cooldown with exponential backoff replaces a burst of concurrent DNS/HTTP attempts.
const RELAY_AGENT_ACTIVITY_TRANSPORT_COOLDOWN_MS = 3_000;
const RELAY_AGENT_ACTIVITY_TRANSPORT_MAX_COOLDOWN_MS = 30_000;
// Subagents and side chats never own a relay row; remember the ones that vanished so a deleted
// child is not mistaken for a top-level thread that still needs its tombstone.
const UNLISTED_THREAD_ID_LIMIT = 4_096;
const DELEGATED_THREAD_ID_PREFIX = "thread:delegated-task:";

function httpResponseStatus(value: unknown): number | null {
  if (!HttpClientError.isHttpClientError(value)) return null;
  const reason = value.reason;
  if (!("response" in reason) || reason.response === undefined) return null;
  return reason.response.status;
}

function isTransportFailure(value: unknown): boolean {
  if (Cause.isTimeoutError(value)) return true;
  if (!HttpClientError.isHttpClientError(value)) return false;
  if (value.reason._tag === "TransportError") return true;
  const status = httpResponseStatus(value);
  return status === 502 || status === 504;
}

// Node also reports ECONNRESET after a POST may have landed. Only this handshake failure rules that out.
function isTlsHandshakeReset(value: unknown): boolean {
  if (!HttpClientError.isHttpClientError(value) || value.reason._tag !== "TransportError")
    return false;
  const cause = value.reason.cause;
  return (
    cause instanceof Error &&
    "code" in cause &&
    cause.code === "ECONNRESET" &&
    cause.message ===
      "Client network socket disconnected before secure TLS connection was established"
  );
}

function causeHasTransportFailure(cause: Cause.Cause<unknown>): boolean {
  return cause.reasons.some(
    (reason) =>
      (Cause.isFailReason(reason) && isTransportFailure(reason.error)) ||
      (Cause.isDieReason(reason) && isTransportFailure(reason.defect)),
  );
}

function unsupportedWakeStatus(value: unknown): number | null {
  const status = httpResponseStatus(value);
  return status === 404 || status === 410 ? status : null;
}

function sanitizeRelayAgentActivityState(
  state: RelayAgentActivityState | null,
): RelayAgentActivityState | null {
  if (state === null) {
    return null;
  }
  const { detail: _detail, ...rest } = state;
  const detail = (state.phase === "failed" ? REDACTED_RELAY_AGENT_FAILURE_DETAIL : state.detail)
    ?.trim()
    .slice(0, RELAY_AGENT_ACTIVITY_DETAIL_MAX_LENGTH)
    .trim();
  return {
    ...rest,
    projectTitle: rest.projectTitle.slice(0, 120).trimEnd(),
    threadTitle: rest.threadTitle.slice(0, 120).trimEnd(),
    modelTitle: rest.modelTitle.slice(0, 120).trimEnd(),
    ...(detail ? { detail } : {}),
  };
}

function activityPriority(state: RelayAgentActivityState) {
  if (state.phase === "waiting_for_input" || state.phase === "waiting_for_approval") return 0;
  if (state.phase === "completed" || state.phase === "failed") return 2;
  return 1;
}

function relayEnvironmentClient(token: string) {
  return HttpClient.mapRequest(HttpClientRequest.setHeader("authorization", `Bearer ${token}`));
}

function deliveryStats(
  deliveries: ReadonlyArray<{
    readonly ok: boolean;
    readonly queued?: boolean | undefined;
    readonly kind: string;
    readonly apnsStatus?: number | null;
    readonly apnsReason?: string | null;
  }>,
) {
  let queued = 0;
  let successful = 0;
  let failed = 0;
  const failedReasons: string[] = [];
  const kinds = new Set<string>();

  for (const delivery of deliveries) {
    kinds.add(delivery.kind);
    if (delivery.queued) {
      queued += 1;
      continue;
    }
    if (delivery.ok) {
      successful += 1;
      continue;
    }
    failed += 1;
    failedReasons.push(`${delivery.apnsStatus ?? "transport"}:${delivery.apnsReason ?? "unknown"}`);
  }

  return {
    total: deliveries.length,
    queued,
    successful,
    failed,
    kinds: [...kinds],
    failedReasons,
  };
}

const withRoutineSpans = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.updateService(effect, References.TracerSpanAnnotations, (annotations) => ({
    ...annotations,
    ...routineSpan,
  }));

const makeWakeProof = Effect.fn("AgentAwarenessRelay.makeWakeProof", {
  attributes: routineSpan,
})(function* (input: {
  readonly relayIssuer: string;
  readonly environmentId: EnvironmentId;
  readonly jti: string;
}) {
  const now = yield* DateTime.now;
  const expiresAt = DateTime.add(now, { minutes: 5 });
  const payload = {
    iss: `t3-env:${input.environmentId}`,
    aud: normalizeRelayIssuer(input.relayIssuer),
    sub: input.environmentId,
    jti: input.jti,
    iat: Math.floor(now.epochMilliseconds / 1_000),
    exp: Math.floor(expiresAt.epochMilliseconds / 1_000),
    environmentId: input.environmentId,
  } satisfies RelayAgentActivityWakeProofPayload;
  const signingKey = yield* EnvironmentSigningKey;
  return yield* withRoutineSpans(signingKey.sign({ typ: RELAY_ACTIVITY_WAKE_TYP, payload }));
});

const makePublishProof = Effect.fn("AgentAwarenessRelay.makePublishProof", {
  attributes: routineSpan,
})(function* (input: {
  readonly relayIssuer: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly state: RelayAgentActivityState | null;
  readonly jti: string;
}) {
  const now = yield* DateTime.now;
  const payload = {
    iss: `t3-env:${input.environmentId}`,
    aud: normalizeRelayIssuer(input.relayIssuer),
    sub: input.environmentId,
    jti: input.jti,
    iat: Math.floor(now.epochMilliseconds / 1_000),
    exp: Math.floor(DateTime.add(now, { minutes: 5 }).epochMilliseconds / 1_000),
    environmentId: input.environmentId,
    threadId: input.threadId,
    state: input.state,
  } satisfies RelayAgentActivityPublishProofPayload;
  const signingKey = yield* EnvironmentSigningKey;
  return yield* withRoutineSpans(signingKey.sign({ typ: RELAY_ACTIVITY_PUBLISH_TYP, payload }));
});

function describeThreadShellForAwareness(
  thread: Option.Option<AgentAwarenessThread>,
): Record<string, unknown> {
  if (Option.isNone(thread)) {
    return { found: false };
  }
  const shell = thread.value;
  return {
    found: true,
    status: shell.status,
    activityRunStatus: shell.activityRunStatus ?? null,
    activeRunId: shell.activeRunId ?? null,
    latestRunId: shell.latestRunId ?? null,
    pendingRuntimeRequestKind: shell.pendingRuntimeRequest?.kind ?? null,
    hasActionableProposedPlan: shell.hasActionableProposedPlan,
  };
}

interface SubagentRequest {
  readonly topLevelThreadId: ThreadId;
  readonly requestId: string;
}

interface SubagentAlert {
  readonly requestId: string;
  readonly updatedAt: string;
}

const waitingUser = (thread: AgentAwarenessThread | null) =>
  thread !== null && thread.archivedAt === null ? subagentUserWait(thread) : null;

function resolveAgentAwarenessRelayPublishSnapshot(input: {
  readonly environmentId: EnvironmentId;
  readonly thread: Option.Option<AgentAwarenessThread>;
  readonly project: Option.Option<Project>;
  readonly pendingSubagentRequest: SubagentRequestAwareness | null;
}): {
  readonly projectId: string | null;
  readonly state: RelayAgentActivityState | null;
  /** The child request behind the state's wait, when the parent isn't waiting itself. */
  readonly subagentWait: SubagentRequestAwareness | null;
  readonly reason: "snapshot" | "thread-not-found" | "project-not-found";
} {
  if (Option.isNone(input.thread)) {
    return {
      projectId: null,
      state: null,
      subagentWait: null,
      reason: "thread-not-found",
    };
  }
  if (Option.isNone(input.project)) {
    return {
      projectId: input.thread.value.projectId,
      state: null,
      subagentWait: null,
      reason: "project-not-found",
    };
  }
  const awarenessInput = {
    environmentId: input.environmentId,
    project: input.project.value,
    thread: input.thread.value,
  };
  const state = projectThreadAwarenessV2({
    ...awarenessInput,
    pendingSubagentRequest: input.pendingSubagentRequest,
  });
  const childDrivesWait =
    input.pendingSubagentRequest !== null &&
    state?.phase !== projectThreadAwarenessV2(awarenessInput)?.phase;
  return {
    projectId: input.thread.value.projectId,
    state: snoozedCompletion(input.thread.value, state)
      ? null
      : sanitizeRelayAgentActivityState(state),
    subagentWait: childDrivesWait ? input.pendingSubagentRequest : null,
    reason: "snapshot",
  };
}

// Checked at completion time, so a completion processed after the wake stays silent too.
function snoozedCompletion(
  thread: AgentAwarenessThread,
  state: { readonly phase: string } | null,
): boolean {
  if (state?.phase !== "completed" || thread.latestRunCompletedAt == null) return false;
  const completedAt = DateTime.toEpochMillis(thread.latestRunCompletedAt);
  if (thread.snoozedAt != null && completedAt < DateTime.toEpochMillis(thread.snoozedAt)) {
    return false;
  }
  return isSnoozed(thread, completedAt);
}

function terminalWorkSinceStart(thread: AgentAwarenessThread, startedAt: number): boolean {
  return (
    thread.latestRunCompletedAt != null &&
    DateTime.toEpochMillis(thread.latestRunCompletedAt) > startedAt
  );
}

/** The run has ended, but its result is still to come from background work. */
function backgroundOwesResult(thread: AgentAwarenessThread): boolean {
  return (
    (thread.activityRunStatus ?? thread.status) === "completed" &&
    (backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []) ||
      monitorHoldsWakeCompletion(thread))
  );
}

function resultReadSince(
  thread: Pick<AgentAwarenessThread, "lastVisitedAt">,
  resultAtMs: number,
): boolean {
  return thread.lastVisitedAt != null && DateTime.toEpochMillis(thread.lastVisitedAt) >= resultAtMs;
}

export function resolveAgentAwarenessRelayActiveThreadIds(input: {
  readonly environmentId: EnvironmentId;
  readonly startedAt: number;
  readonly projects: ReadonlyArray<Pick<Project, "id" | "title">>;
  readonly threads: ReadonlyArray<AgentAwarenessThread>;
}): ReadonlyArray<ThreadId> {
  const projectById = new Map(input.projects.map((project) => [project.id, project]));
  return input.threads
    .filter((thread) => {
      // Publishing a waiting subagent republishes its top-level thread.
      if (subagentUserWait(thread) !== null) return true;
      const project = projectById.get(thread.projectId);
      if (!project) {
        return false;
      }
      const state = projectThreadAwarenessV2({
        environmentId: input.environmentId,
        project,
        thread,
      });
      return (
        state !== null &&
        (state.phase !== "completed" && state.phase !== "failed"
          ? true
          : terminalWorkSinceStart(thread, input.startedAt))
      );
    })
    .map((thread) => thread.id);
}

export interface AgentAwarenessSource {
  readonly threads: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    "getAgentAwarenessSnapshot" | "listActiveShellIndex" | "streamDomainEvents"
  >;
  readonly projects: Pick<ProjectService.ProjectService["Service"], "getById" | "snapshot">;
  readonly clientLeases: Effect.Effect<ReadonlyArray<ClientActivityLease>>;
  readonly holdPhoneAlerts: Effect.Effect<boolean>;
}

/** @public */
export const makeWithSource = Effect.fn("AgentAwarenessRelay.makeWithSource")(function* ({
  threads,
  projects,
  clientLeases,
  holdPhoneAlerts,
}: AgentAwarenessSource) {
  const httpClient = yield* HttpClient.HttpClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const publishing = yield* Semaphore.make(1);
  const signingKey = yield* EnvironmentSigningKey;
  const scope = yield* Effect.scope;
  let startedAt = (yield* DateTime.now).epochMilliseconds;
  let changedPublisher = false;
  const catchUpRequests = yield* Queue.dropping<void>(1);
  const activityBootstrap = yield* Semaphore.make(1);
  const activityDetails = new Map<ThreadId, RelayAgentActivityState | null>();
  let activitySource: RelayConfig | undefined;
  const unconfirmedWakes = new Set<ThreadId>();
  const catchUpIdle = yield* Latch.make(true);
  const publishedStateByThreadRef = yield* Ref.make(new Map<ThreadId, string>());
  // Threads last published as starting or running, the only ones the heartbeat renews. `due` stays
  // true once a sweep owes one a re-publish until that publish succeeds, so a failed one is retried.
  const workingThreadHeartbeats = new Map<
    ThreadId,
    { readonly lastPublishedAtNanos: bigint; due: boolean }
  >();
  // A project rename emits no thread event, so the sweep re-reads waiting threads. The thread's time
  // can move without a new wait, so a rename keeps the published time and Android does not re-alert.
  const publishedWaitByThread = new Map<
    ThreadId,
    { readonly identity: string; readonly updatedAt: string }
  >();
  // Android keys alerts by phase and time, so a child's unchanged request keeps
  // its first alert time through parent renames, relinks and the parent's own requests.
  const childAlertByThread = new Map<ThreadId, SubagentAlert>();
  const subagentRequests = new Map<ThreadId, SubagentRequest>();
  // Removals the relay has not confirmed. Persisted because a restart loses the hold and retry
  // timers, and nothing else re-sends a removal; the relay would show the row until its 24 h TTL.
  const pendingRemovals = new Set<ThreadId>();
  const persistedHeldCompletions = new Map<ThreadId, PersistedHeldCompletionEntry>();
  // Confirmed unread completion timestamps for this thread, sorted ascending so partial delayed
  // read receipts preserve the earliest remaining unread hold deadline regardless of arrival order.
  const unreadResultTimes = new Map<ThreadId, ReadonlyArray<number>>();
  const syncUnreadResultTimes = (
    thread: Pick<AgentAwarenessThread, "id" | "lastVisitedAt">,
  ): ReadonlyArray<number> => {
    const next = pruneUnreadResultTimes(thread, unreadResultTimes.get(thread.id));
    if (next.length === 0) {
      unreadResultTimes.delete(thread.id);
      return [];
    }
    unreadResultTimes.set(thread.id, next);
    return next;
  };
  // Last completed run published for this thread and its latest confirmed phase, so renames do not
  // republish it, cleared runs stay cleared on retries, and transient waits recover without re-holding.
  const publishedCompletedRun = new Map<
    ThreadId,
    {
      readonly runId: AgentAwarenessThread["latestRunId"];
      readonly updatedAt: string;
      readonly publishedPhase: "completed" | "other" | "cleared";
    }
  >();
  let savedRemovals = yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET).pipe(
    Effect.map(Option.flatMap((bytes) => decodePendingRemovals(new TextDecoder().decode(bytes)))),
    Effect.orElseSucceed(() => Option.none()),
  );
  const savePendingRemovals = Effect.suspend(() =>
    encodePendingRemovals({
      source: publishedRelayConfig?.source ?? "",
      threads: [...pendingRemovals],
      ...(persistedHeldCompletions.size > 0
        ? {
            heldCompletions: [...persistedHeldCompletions].map(([threadId, entry]) => ({
              threadId,
              ...toPersistedHeldFields(entry),
            })),
          }
        : {}),
    }),
  ).pipe(
    Effect.flatMap((json) =>
      secrets.set(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET, new TextEncoder().encode(json)),
    ),
    Effect.catch((error) =>
      Effect.logWarning("failed to save pending agent activity removals", { error }),
    ),
  );
  const setPersistedHeldCompletion = (
    threadId: ThreadId,
    entry: PersistedHeldCompletionEntry | null,
  ) =>
    Effect.suspend(() => {
      const current = persistedHeldCompletions.get(threadId);
      if (entry === null) {
        if (current === undefined) return Effect.void;
        persistedHeldCompletions.delete(threadId);
        return savePendingRemovals;
      }
      if (
        current !== undefined &&
        current.runId === entry.runId &&
        current.resultAtMs === entry.resultAtMs &&
        current.projectId === entry.projectId &&
        current.read === entry.read &&
        current.dueMs === entry.dueMs &&
        current.unreadSinceMs === entry.unreadSinceMs &&
        sameNumberArray(current.unreadResultTimes, entry.unreadResultTimes) &&
        sameRelayAgentActivityState(current.state, entry.state) &&
        pendingRemovals.has(threadId)
      ) {
        return Effect.void;
      }
      persistedHeldCompletions.set(threadId, toPersistedHeldFields(entry));
      pendingRemovals.add(threadId);
      return savePendingRemovals;
    });
  const setPendingRemoval = (threadId: ThreadId, pending: boolean, keepPersistedHeld = false) =>
    Effect.suspend(() => {
      const hadRemoval = pendingRemovals.has(threadId);
      const hadHeld = !pending && !keepPersistedHeld && persistedHeldCompletions.delete(threadId);
      if (hadRemoval === pending && !hadHeld) return Effect.void;
      if (pending) pendingRemovals.add(threadId);
      else pendingRemovals.delete(threadId);
      return savePendingRemovals;
    });

  const readRelayConfig = readAgentActivityRelay(secrets);
  type RelayConfig = NonNullable<Effect.Success<typeof readRelayConfig>>;
  const sameRelay = (a: RelayConfig | undefined, b: RelayConfig) =>
    a?.url === b.url &&
    a.issuer === b.issuer &&
    a.environmentCredential === b.environmentCredential;

  const makeRelayClient = (relayConfig: {
    readonly url: string;
    readonly environmentCredential: string;
  }) =>
    HttpApiClient.makeWith(RelayApi, {
      baseUrl: relayConfig.url,
      httpClient: relayEnvironmentClient(relayConfig.environmentCredential)(httpClient),
    });

  type PublishedRelay = RelayConfig & {
    readonly client: Effect.Success<ReturnType<typeof makeRelayClient>>;
    readonly source: string;
  };
  let publishedRelayConfig: PublishedRelay | undefined;
  let unsupportedWakeBlockedUntilNanos: bigint | null = null;
  let transportBlockedUntilNanos: bigint | null = null;
  let transportFailureAttempts = 0;
  const clearTransportCooldown = () => {
    transportBlockedUntilNanos = null;
    transportFailureAttempts = 0;
  };
  const nextTransportCooldownMs = () => {
    transportFailureAttempts += 1;
    const exponent = Math.min(transportFailureAttempts - 1, 10);
    return Math.min(
      RELAY_AGENT_ACTIVITY_TRANSPORT_MAX_COOLDOWN_MS,
      RELAY_AGENT_ACTIVITY_TRANSPORT_COOLDOWN_MS * 2 ** exponent,
    );
  };
  const unlistedThreadIds = new Set<string>();
  let unsupportedWakeAttempts = 0;
  let unsupportedWakeProbePending = false;
  let unsupportedWakeTimer: Fiber.Fiber<void> | undefined;
  let officialRelayCompatibility = false;
  const clearUnsupportedWake = Effect.gen(function* () {
    officialRelayCompatibility = false;
    unsupportedWakeAttempts = 0;
    unsupportedWakeBlockedUntilNanos = null;
    unsupportedWakeProbePending = false;
    if (unsupportedWakeTimer !== undefined) {
      const timer = unsupportedWakeTimer;
      unsupportedWakeTimer = undefined;
      yield* Fiber.interrupt(timer);
    }
  });

  // Confirm through the same worker so tombstones cannot race live updates; recovery clears the deadline.
  const publishConfirmDeadlines = new Map<ThreadId, number>();
  // Completions waiting to be confirmed or read, so a thread that settles meanwhile still alerts.
  const heldCompletions = new Map<ThreadId, HeldCompletion>();
  // Runs read before they alerted. Later updates to the thread must not alert for them. Kept across
  // links, like the read itself.
  const readRuns = new Map<ThreadId, AgentAwarenessThread["latestRunId"]>();
  // Runs seen ended with background work still going. Their result lands when that work ends.
  const backgroundRuns = new Map<ThreadId, AgentAwarenessThread["latestRunId"]>();
  let lastUserMessage: { readonly atMs: number; readonly fromPhone: boolean } | null = null;
  const atComputer = Effect.map(clientLeases, (leases) =>
    BackgroundPolicy.isComputerInUse(
      leases,
      lastUserMessage?.fromPhone === true ? lastUserMessage.atMs : null,
    ),
  );
  let schedulePublishConfirm: (threadId: ThreadId, delayMs?: number) => Effect.Effect<void> = () =>
    Effect.void;
  // Bumped when the link is forgotten, so nothing armed or in flight under it reaches the next.
  let linkGeneration = 0;
  const publishRetries = new Map<
    ThreadId,
    { readonly attempts: number; timer: Fiber.Fiber<void> | undefined }
  >();
  const forcedPublishes = new Set<ThreadId>();
  const cancelPublishRetry = Effect.fnUntraced(function* (threadId: ThreadId) {
    const retry = publishRetries.get(threadId);
    publishRetries.delete(threadId);
    if (retry?.timer !== undefined) yield* Fiber.interrupt(retry.timer);
  });
  const cancelPublishRetries = Effect.suspend(() =>
    Effect.forEach([...publishRetries.keys()], cancelPublishRetry, { discard: true }),
  );
  let schedulePublishRetry: (threadId: ThreadId, minDelayMs?: number) => Effect.Effect<void> = () =>
    Effect.void;
  // A not_authorized rejection is permanent for this credential; relinking stores a new one.
  let rejectedRelay: RelayConfig | undefined;
  const canPublish = (config: RelayConfig) =>
    config.publishAgentActivity && !sameRelay(rejectedRelay, config);
  let enqueueTopLevelPublish: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;
  const clearActivityDetails = () => {
    activitySource = undefined;
    activityDetails.clear();
  };
  // The relay limits publishes per environment, so a 429 pauses every thread. Threads that change
  // during the pause publish their latest state once when it ends. Monotonic time, like the other
  // cooldowns: a wall clock that jumps back or forward must not extend or shrink the pause.
  let publishPausedUntilNanos: bigint | null = null;
  const pausedThreads = new Set<ThreadId>();
  const pausePublishing = Effect.fnUntraced(function* (
    threadId: ThreadId,
    retryAfterSeconds: number,
  ) {
    pausedThreads.add(threadId);
    yield* cancelPublishRetry(threadId);
    const nowNanos = yield* Clock.monotonicTimeNanos;
    if (publishPausedUntilNanos !== null && nowNanos < publishPausedUntilNanos) return;
    const pausedUntilNanos = nowNanos + BigInt(retryAfterSeconds) * 1_000_000_000n;
    publishPausedUntilNanos = pausedUntilNanos;
    yield* Effect.logWarning("T3 Connect is rate limiting agent activity; pausing publishes", {
      retryAfterSeconds,
    });
    yield* Effect.gen(function* () {
      yield* Effect.sleep(retryAfterSeconds * 1_000);
      // Node timers truncate to milliseconds, so this sleep can wake just before the deadline;
      // sleeping again until the deadline has really passed keeps the retry-after promise.
      let now = yield* Clock.monotonicTimeNanos;
      let early = publishPausedUntilNanos === pausedUntilNanos && now < pausedUntilNanos;
      while (early) {
        const remaining = pausedUntilNanos - now;
        yield* Effect.sleep(Math.max(1, Number((remaining + 999_999n) / 1_000_000n)));
        now = yield* Clock.monotonicTimeNanos;
        early = publishPausedUntilNanos === pausedUntilNanos && now < pausedUntilNanos;
      }
      // A newer pause owns pausedThreads; its timer resumes them instead.
      if (publishPausedUntilNanos !== pausedUntilNanos) return;
      publishPausedUntilNanos = null;
      const threads = [...pausedThreads];
      pausedThreads.clear();
      yield* Effect.forEach(threads, (id) => enqueueTopLevelPublish(id), { discard: true });
    }).pipe(Effect.forkIn(scope));
  });
  const resetPublishedConnection = Effect.gen(function* () {
    publishedRelayConfig = undefined;
    clearTransportCooldown();
    yield* clearUnsupportedWake;
    publishConfirmDeadlines.clear();
    heldCompletions.clear();
    persistedHeldCompletions.clear();
    unreadResultTimes.clear();
    publishedCompletedRun.clear();
    backgroundRuns.clear();
    unconfirmedWakes.clear();
    yield* activityBootstrap.withPermit(Effect.sync(clearActivityDetails));
    workingThreadHeartbeats.clear();
    publishedWaitByThread.clear();
    yield* Ref.set(publishedStateByThreadRef, new Map());
  });

  // Everything published or owed belongs to the link, so the next link must not replay it. This
  // never waits on a publish: unlink has to answer within the CLI's deadline. The rate limit is
  // the environment's, so its deadline stays.
  const dropConnection = Effect.suspend(() => {
    savedRemovals = Option.none();
    changedPublisher = true;
    pendingRemovals.clear();
    persistedHeldCompletions.clear();
    pausedThreads.clear();
    forcedPublishes.clear();
    return Effect.all(
      [
        cancelPublishRetries,
        resetPublishedConnection,
        secrets
          .remove(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET)
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to clear pending agent activity removals", { error }),
            ),
          ),
      ],
      { discard: true },
    );
  });
  const forgetLink = Effect.suspend(() => {
    linkGeneration += 1;
    return dropConnection;
  }).pipe(Effect.uninterruptible, Effect.withSpan("AgentAwarenessRelay.forgetLink"));

  const selectRelayConfig = Effect.fn("AgentAwarenessRelay.selectRelayConfig", {
    attributes: routineSpan,
  })(function* (relayConfig: RelayConfig) {
    if (publishedRelayConfig && sameRelay(publishedRelayConfig, relayConfig))
      return publishedRelayConfig;
    if (publishedRelayConfig) {
      if (publishedRelayConfig.url !== relayConfig.url) publishPausedUntilNanos = null;
      yield* dropConnection;
    }
    if (changedPublisher) startedAt = (yield* DateTime.now).epochMilliseconds;
    // A restart can follow a switch made by another process. Never replay a removal
    // without proving which binding owned it, or persist a second copy of the token.
    const key = [relayConfig.url, relayConfig.issuer, relayConfig.environmentCredential].join("\n");
    const source = Hex.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(key)).pipe(Effect.orDie),
    );
    if (Option.isSome(savedRemovals) && savedRemovals.value.source === source) {
      for (const id of savedRemovals.value.threads) pendingRemovals.add(id);
      for (const entry of savedRemovals.value.heldCompletions ?? []) {
        persistedHeldCompletions.set(entry.threadId, toPersistedHeldFields(entry));
        pendingRemovals.add(entry.threadId);
        if (entry.read !== true) {
          if (entry.unreadResultTimes !== undefined && entry.unreadResultTimes.length > 0) {
            unreadResultTimes.set(entry.threadId, mergeUnreadResultTimes(entry.unreadResultTimes));
          } else if (entry.dueMs !== undefined || entry.state !== undefined) {
            const legacySinceMs =
              entry.unreadSinceMs ??
              (entry.dueMs !== undefined ? entry.dueMs - PHONE_ALERT_HOLD_MS : entry.resultAtMs);
            unreadResultTimes.set(
              entry.threadId,
              entry.state !== undefined
                ? mergeUnreadResultTimes([legacySinceMs], entry.resultAtMs)
                : [legacySinceMs],
            );
          }
        }
      }
    }
    savedRemovals = Option.none();
    if (activitySource && !sameRelay(activitySource, relayConfig)) {
      yield* activityBootstrap.withPermit(Effect.sync(clearActivityDetails));
    }
    publishedRelayConfig = { ...relayConfig, source, client: yield* makeRelayClient(relayConfig) };
    return publishedRelayConfig;
  });

  // Recheck after signing, especially before a late 404 can trigger a plaintext legacy publish.
  const ensureCurrent = Effect.fnUntraced(function* (relay: PublishedRelay) {
    const current = yield* readRelayConfig;
    if (
      publishedRelayConfig !== relay ||
      !current?.publishAgentActivity ||
      !sameRelay(relay, current)
    ) {
      return yield* Effect.interrupt;
    }
  });

  const publishLegacyActivity = Effect.fn("AgentAwarenessRelay.publishLegacyActivity")(function* (
    relayConfig: PublishedRelay,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) {
    unconfirmedWakes.add(threadId);
    const activity = activityDetails.get(threadId);
    // Keep this allowlist aligned with the compatibility disclosure, not future private fields.
    const state = activity
      ? {
          environmentId: activity.environmentId,
          threadId: activity.threadId,
          projectTitle: activity.projectTitle,
          threadTitle: activity.threadTitle,
          modelTitle: activity.modelTitle,
          phase: activity.phase,
          headline: activity.headline,
          updatedAt: activity.updatedAt,
          deepLink: activity.deepLink,
        }
      : null;
    const proof = yield* makePublishProof({
      relayIssuer: relayConfig.issuer,
      environmentId,
      threadId,
      state,
      jti: yield* random.uuidV4(),
    }).pipe(Effect.provideService(EnvironmentSigningKey, signingKey));
    yield* ensureCurrent(relayConfig);
    const response = yield* relayConfig.client.server
      .publishAgentActivity({
        params: { environmentId, threadId },
        payload: { state, proof },
      })
      .pipe(Effect.timeout("10 seconds"));
    clearTransportCooldown();
    unconfirmedWakes.delete(threadId);
    yield* Effect.logInfo("agent activity compatibility publish completed", {
      environmentId,
      threadId,
      ok: response.ok,
      deliveries: deliveryStats(response.deliveries),
    });
  });

  const wakeEnvironment = Effect.fnUntraced(function* (
    relayConfig: PublishedRelay,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) {
    const proof = yield* makeWakeProof({
      relayIssuer: relayConfig.issuer,
      environmentId,
      jti: yield* random.uuidV4(),
    }).pipe(Effect.provideService(EnvironmentSigningKey, signingKey));

    yield* ensureCurrent(relayConfig);
    const isOfficialCompatibilityProbe = officialRelayCompatibility;
    const wake = relayConfig.client.server.wakeAgentActivity({
      params: { environmentId },
      payload: { proof },
    });
    const wakeRequest = wake.pipe(
      Effect.catchIf(
        (error) => transportFailureAttempts === 0 && isTlsHandshakeReset(error),
        () => ensureCurrent(relayConfig).pipe(Effect.andThen(wake)),
      ),
      Effect.timeout("10 seconds"),
    );
    const result = yield* (
      isOfficialCompatibilityProbe
        ? wakeRequest.pipe(Effect.provideService(HttpClient.TracerDisabledWhen, () => true))
        : wakeRequest
    ).pipe(Effect.result);
    if (relayConfig !== publishedRelayConfig) return;
    if (result._tag === "Failure") {
      const status = unsupportedWakeStatus(result.failure);
      if (status === null) return yield* result.failure;
      const nextUnsupportedAttempts = unsupportedWakeAttempts + 1;
      const cooldownMs = Math.min(
        RELAY_AGENT_ACTIVITY_UNSUPPORTED_MAX_COOLDOWN_MS,
        RELAY_AGENT_ACTIVITY_UNSUPPORTED_COOLDOWN_MS * 2 ** (nextUnsupportedAttempts - 1),
      );
      yield* clearUnsupportedWake;
      unsupportedWakeAttempts = nextUnsupportedAttempts;
      // Custom relays must never silently downgrade from encrypted wake delivery.
      officialRelayCompatibility =
        status === 404 && isOfficialActivityRelay(relayConfig.url, relayConfig.issuer);
      unsupportedWakeBlockedUntilNanos =
        (yield* Clock.monotonicTimeNanos) + BigInt(cooldownMs) * 1_000_000n;
      unsupportedWakeTimer = yield* Effect.sleep(cooldownMs).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (relayConfig !== publishedRelayConfig) return Effect.void;
            unsupportedWakeBlockedUntilNanos = null;
            unsupportedWakeTimer = undefined;
            unsupportedWakeProbePending = true;
            return enqueueTopLevelPublish(threadId);
          }),
        ),
        Effect.forkIn(scope),
      );
      if (!officialRelayCompatibility) {
        unconfirmedWakes.clear();
        yield* cancelPublishRetries;
      }
      const logFields = {
        threadId,
        status,
        cooldownMs,
        officialRelayCompatibility,
      };
      yield* isOfficialCompatibilityProbe && officialRelayCompatibility
        ? Effect.logDebug(
            "agent activity wake endpoint still unavailable; backing off probe",
            logFields,
          )
        : Effect.logWarning(
            "agent activity wake endpoint unavailable; retrying after cooldown",
            logFields,
          );
      if (officialRelayCompatibility) {
        yield* Effect.annotateCurrentSpan({
          "relay.activity.mode": "legacy",
          "relay.activity.fallback": "wake_unsupported",
        });
        yield* publishLegacyActivity(relayConfig, environmentId, threadId);
      }
      return;
    }
    const response = result.success;
    clearTransportCooldown();
    yield* clearUnsupportedWake;
    unconfirmedWakes.delete(threadId);
    yield* Effect.logInfo("agent activity publish completed", {
      environmentId,
      threadId,
      ok: response.ok,
      deliveries: deliveryStats(response.deliveries),
    });
  });

  // Untraced: its sole caller wraps it in the AgentAwarenessRelay.publishThread span.
  const publishThreadUnsafe = Effect.fnUntraced(function* (threadId: ThreadId) {
    const config = yield* readRelayConfig;
    if (!config || !canPublish(config)) {
      if (publishedRelayConfig) yield* dropConnection;
      else yield* cancelPublishRetries;
      return false;
    }
    const relayConfig = yield* selectRelayConfig(config);
    if (
      publishPausedUntilNanos !== null &&
      (yield* Clock.monotonicTimeNanos) < publishPausedUntilNanos
    ) {
      pausedThreads.add(threadId);
      yield* cancelPublishRetry(threadId);
      return true;
    }
    const environmentId = yield* serverEnvironment.getEnvironmentId;

    // Returns whether the caller must keep this thread's retry: a deferred publish has not landed,
    // while a skipped or delivered one has nothing left to retry.
    const publishState = Effect.fn("relay.agent_activity.publish")(function* (input: {
      readonly projectId: string | null;
      readonly state: RelayAgentActivityState | null;
      readonly reason: string;
    }) {
      // A phone can fetch as soon as FCM accepts the wake, before the relay returns its response.
      if (input.state === null && activitySource !== undefined) activityDetails.delete(threadId);
      else activityDetails.set(threadId, input.state);

      const relayKind = isOfficialActivityRelay(relayConfig.url, relayConfig.issuer)
        ? "official"
        : "custom";
      const nowNanos = yield* Clock.monotonicTimeNanos;
      // One transport failure is shared by every active thread; a short endpoint cooldown keeps each
      // of them from repeating the same DNS/HTTP attempt, and their own retries land the state after.
      // It precedes the compatibility-wake cooldown so a legacy publish cannot hit the network while
      // the relay transport is known to be down.
      if (transportBlockedUntilNanos !== null && nowNanos < transportBlockedUntilNanos) {
        yield* Effect.annotateCurrentSpan({
          "relay.activity.kind": relayKind,
          "relay.activity.mode": "transport_cooldown",
        });
        yield* Effect.logDebug("agent activity publish deferred; relay transport cooling down", {
          environmentId,
          threadId,
          remainingMs: Number((transportBlockedUntilNanos - nowNanos) / 1_000_000n),
        });
        unconfirmedWakes.add(threadId);
        yield* schedulePublishRetry(
          threadId,
          Math.max(1, Math.ceil(Number(transportBlockedUntilNanos - nowNanos) / 1_000_000)),
        );
        return true;
      }
      if (
        unsupportedWakeBlockedUntilNanos !== null &&
        nowNanos < unsupportedWakeBlockedUntilNanos
      ) {
        if (officialRelayCompatibility) {
          yield* Effect.annotateCurrentSpan({
            "relay.activity.kind": relayKind,
            "relay.activity.mode": "legacy",
          });
          yield* publishLegacyActivity(relayConfig, environmentId, threadId);
          return false;
        }
        yield* Effect.annotateCurrentSpan({
          "relay.activity.kind": relayKind,
          "relay.activity.mode": "unsupported_cooldown",
        });
        yield* Effect.logDebug("agent activity wake skipped; endpoint in unsupported cooldown", {
          environmentId,
          threadId,
          remainingMs: Number((unsupportedWakeBlockedUntilNanos - nowNanos) / 1_000_000n),
        });
        return false;
      }

      yield* Effect.annotateCurrentSpan({
        "relay.activity.kind": relayKind,
        "relay.activity.mode": "wake",
      });

      yield* Effect.logInfo("publishing agent activity for thread", {
        environmentId,
        threadId,
        projectId: input.projectId,
        statePhase: input.state?.phase ?? null,
        hasState: input.state !== null,
        reason: input.reason,
      });

      unconfirmedWakes.add(threadId);
      yield* wakeEnvironment(relayConfig, environmentId, threadId);
      return false;
    });

    // Read only this thread; full shell reads would make each activity event scale with all threads.
    const threadShell = yield* readAwarenessThread(threadId);
    yield* trackSubagentRequest(threadId, threadShell);
    const publishedStateByThread = yield* Ref.get(publishedStateByThreadRef);
    const relayMayHoldRow =
      hasLivePublishedState(publishedStateByThread, threadId) || pendingRemovals.has(threadId);
    if (
      threadShell !== null &&
      (!isListedThreadLineage(threadShell.lineage) || isBotLaneThreadId(threadId))
    ) {
      boundedAdd(unlistedThreadIds, threadId, UNLISTED_THREAD_ID_LIMIT);
      // Subagents and side chats have no relay rows to clear; per-event tombstones would needlessly redeliver user aggregates.
      if (!relayMayHoldRow) return false;
    } else if (
      threadShell === null &&
      (unlistedThreadIds.has(threadId) ||
        isBotLaneThreadId(threadId) ||
        threadId.startsWith(DELEGATED_THREAD_ID_PREFIX)) &&
      !relayMayHoldRow
    ) {
      // A removed subagent leaves no relay row either, so its tombstone would only redeliver aggregates.
      return false;
    }
    const latestRunId = threadShell?.latestRunId ?? null;
    if (threadShell === null || threadShell.archivedAt !== null) {
      backgroundRuns.delete(threadId);
      unreadResultTimes.delete(threadId);
      publishedCompletedRun.delete(threadId);
      if (threadShell === null) readRuns.delete(threadId);
      if (persistedHeldCompletions.has(threadId)) {
        yield* setPersistedHeldCompletion(threadId, null);
      }
    } else {
      const activeTimes = syncUnreadResultTimes(threadShell);
      const trackedHeld = heldCompletions.get(threadId);
      if (
        trackedHeld !== undefined &&
        !trackedHeld.restarted &&
        trackedHeld.holdUntilMs === undefined
      ) {
        const earliestUnreadMs = activeTimes[0] ?? null;
        trackedHeld.dueMs =
          earliestUnreadMs === null ? null : earliestUnreadMs + PHONE_ALERT_HOLD_MS;
        trackedHeld.dueSinceMs = earliestUnreadMs;
      }
      if (backgroundOwesResult(threadShell)) {
        backgroundRuns.set(threadId, threadShell.latestRunId);
      } else if (backgroundRuns.has(threadId) && backgroundRuns.get(threadId) !== latestRunId) {
        backgroundRuns.delete(threadId);
      }
    }
    const persistedHeld = persistedHeldCompletions.get(threadId);
    if (persistedHeld?.read === true && persistedHeld.runId === latestRunId) {
      readRuns.set(threadId, latestRunId);
    }
    const thread =
      threadShell === null || threadShell.archivedAt !== null
        ? Option.none<AgentAwarenessThread>()
        : Option.some(threadShell);
    const project = Option.isSome(thread)
      ? yield* projects.getById(thread.value.projectId)
      : Option.none<Project>();
    let snapshot = resolveAgentAwarenessRelayPublishSnapshot({
      environmentId,
      thread,
      project,
      pendingSubagentRequest: yield* currentSubagentRequestFor(threadId),
    });
    if (readRuns.has(threadId)) {
      if (readRuns.get(threadId) !== latestRunId) readRuns.delete(threadId);
      else if (snapshot.state?.phase === "completed") snapshot = { ...snapshot, state: null };
    }
    const publishedCompleted = publishedCompletedRun.get(threadId);
    const alreadyClearedCompleted =
      snapshot.state?.phase === "completed" &&
      publishedCompleted?.publishedPhase === "cleared" &&
      publishedCompleted.runId === latestRunId;
    if (alreadyClearedCompleted) {
      snapshot = { ...snapshot, state: null };
    }
    const keepsPersistedForQuietFollowUp =
      persistedHeld !== undefined &&
      persistedHeld.read !== true &&
      persistedHeld.state !== undefined &&
      threadShell !== null &&
      threadShell.archivedAt === null &&
      (threadShell.latestRunQuiet === true || isHeartbeatPhase(snapshot.state?.phase));
    const keepsPersistedForSuccessor =
      persistedHeld !== undefined &&
      persistedHeld.read !== true &&
      threadShell !== null &&
      threadShell.archivedAt === null &&
      (snapshot.state?.phase === "completed" ||
        (threadShell.settledOverride === "settled" && threadShell.latestRunQuiet !== true));
    const keepsPersistedForPendingDue =
      persistedHeld !== undefined &&
      persistedHeld.read !== true &&
      ((persistedHeld.unreadResultTimes?.length ?? 0) > 0 || persistedHeld.dueMs !== undefined) &&
      unreadResultTimes.has(threadId) &&
      threadShell !== null &&
      threadShell.archivedAt === null &&
      isActivePhase(snapshot.state?.phase);
    if (
      persistedHeld !== undefined &&
      persistedHeld.runId !== latestRunId &&
      !keepsPersistedForQuietFollowUp &&
      !keepsPersistedForSuccessor &&
      !keepsPersistedForPendingDue
    ) {
      yield* setPersistedHeldCompletion(threadId, null);
    } else if (
      keepsPersistedForPendingDue &&
      isWaitingPhase(snapshot.state?.phase) &&
      persistedHeld.state !== undefined
    ) {
      const activeTimes = unreadResultTimes.get(threadId);
      if (activeTimes !== undefined && activeTimes.length > 0) {
        const earliestUnreadMs = activeTimes[0]!;
        // Keep the old runId so a visit while waiting still clears the stale deadline
        // without masking the waiting run's own resultAtMs when it completes.
        yield* setPersistedHeldCompletion(threadId, {
          runId: persistedHeld.runId,
          resultAtMs: persistedHeld.resultAtMs,
          unreadResultTimes: activeTimes,
          dueMs: earliestUnreadMs + PHONE_ALERT_HOLD_MS,
          unreadSinceMs: earliestUnreadMs,
        });
      }
    }
    if (
      keepsPersistedForQuietFollowUp &&
      isHeartbeatPhase(snapshot.state?.phase) &&
      !heldCompletions.has(threadId) &&
      Option.isSome(thread) &&
      persistedHeld.runId !== latestRunId &&
      persistedHeld.state !== undefined
    ) {
      const dueMs = persistedDueMs(persistedHeld);
      heldCompletions.set(threadId, {
        runId: persistedHeld.runId,
        projectId: persistedHeld.projectId ?? thread.value.projectId,
        state: persistedHeld.state,
        resultAtMs: persistedHeld.resultAtMs,
        restarted: true,
        confirmed: true,
        dueMs,
        dueSinceMs:
          dueMs === null ? null : (persistedHeld.unreadSinceMs ?? persistedHeld.resultAtMs),
      });
    }
    // A timer or queued event can be the first to observe a switch. It cannot
    // remove a row the new publisher has never created.
    if (
      changedPublisher &&
      snapshot.state === null &&
      !relayMayHoldRow &&
      !unconfirmedWakes.has(threadId) &&
      !heldCompletions.has(threadId)
    )
      return false;
    const publishIdentity = agentAwarenessPublishIdentity(
      snapshot.state,
      snapshot.subagentWait,
      threadShell?.latestRunId,
    );
    if (
      (snapshot.state?.phase === "completed" || snapshot.state?.phase === "failed") &&
      !relayMayHoldRow
    ) {
      const completedAfterStart =
        Option.isSome(thread) &&
        (terminalWorkSinceStart(thread.value, startedAt) ||
          (snapshot.state.phase === "completed" && backgroundRuns.get(threadId) === latestRunId));
      if (!completedAfterStart) return false;
    }
    const heartbeatDue =
      workingThreadHeartbeats.get(threadId)?.due === true &&
      isHeartbeatPhase(snapshot.state?.phase) &&
      publishedStateByThread.get(threadId) === publishIdentity;
    const clearFinishedBackgroundRun = (state: RelayAgentActivityState | null) => {
      if (
        backgroundRuns.get(threadId) === latestRunId &&
        !heldCompletions.has(threadId) &&
        !(threadShell !== null && backgroundOwesResult(threadShell)) &&
        (state === null || state.phase === "completed" || state.phase === "failed")
      ) {
        backgroundRuns.delete(threadId);
      }
    };
    const endConfirmation = () => {
      publishConfirmDeadlines.delete(threadId);
      // The next run can end without a word, so a result nobody has read outlives its start.
      const held = heldCompletions.get(threadId);
      const nextRunWorks = held?.runId !== latestRunId && isHeartbeatPhase(snapshot.state?.phase);
      if ((!held?.confirmed && held?.holdUntilMs === undefined) || !nextRunWorks)
        heldCompletions.delete(threadId);
    };
    const alreadyPublishedCompleted =
      snapshot.state?.phase === "completed" &&
      publishedCompleted !== undefined &&
      publishedCompleted.runId === latestRunId;
    const skipAlreadyPublishedCompleted =
      alreadyPublishedCompleted && publishedCompleted.publishedPhase === "completed";
    if (
      (skipAlreadyPublishedCompleted || publishedStateByThread.get(threadId) === publishIdentity) &&
      !unconfirmedWakes.has(threadId) &&
      !heartbeatDue &&
      // A held completion settled after an earlier clear still has to alert.
      !(
        snapshot.state === null &&
        (heldCompletions.has(threadId) ||
          pendingRemovals.has(threadId) ||
          persistedHeldCompletions.has(threadId))
      )
    ) {
      if (skipAlreadyPublishedCompleted && snapshot.state !== null) {
        const cached = activityDetails.get(threadId);
        if (cached?.phase === "completed") {
          activityDetails.set(threadId, {
            ...snapshot.state,
            updatedAt: cached.updatedAt,
          });
        }
      }
      // Clear moot deadlines so later transient nulls cannot skip their deferral window.
      endConfirmation();
      clearFinishedBackgroundRun(snapshot.state);
      yield* setPendingRemoval(
        threadId,
        false,
        heldCompletions.has(threadId) ||
          keepsPersistedForQuietFollowUp ||
          keepsPersistedForPendingDue,
      );
      yield* Effect.logDebug("agent activity publish skipped; projected state unchanged", {
        environmentId,
        threadId,
        reason: snapshot.reason,
      });
      return false;
    }

    // Confirm tombstones over live state to avoid removing active cards.
    // Confirm completion: a run can end moments before its continuation starts, and the relay
    // alerts on every move into completed.
    const requiresConfirmation =
      (snapshot.state === null && !alreadyClearedCompleted) ||
      (snapshot.state?.phase === "completed" && !alreadyPublishedCompleted);
    if (snapshot.state === null && relayMayHoldRow) yield* setPendingRemoval(threadId, true);
    if (requiresConfirmation) {
      const nowMs = (yield* DateTime.now).epochMilliseconds;
      let held = heldCompletions.get(threadId);
      const persisted = persistedHeldCompletions.get(threadId);
      const isFromBackground = backgroundRuns.get(threadId) === latestRunId;
      if (
        snapshot.state?.phase === "completed" &&
        Option.isSome(thread) &&
        held?.runId !== latestRunId
      ) {
        const persistedResultAtMs =
          persisted?.runId === latestRunId
            ? persisted.resultAtMs
            : persisted !== undefined &&
                persisted.read !== true &&
                persisted.runId !== latestRunId &&
                !isFromBackground
              ? thread.value.latestRunCompletedAt == null
                ? nowMs
                : DateTime.toEpochMillis(thread.value.latestRunCompletedAt)
              : undefined;
        held = holdCompletion(
          thread.value,
          snapshot.projectId,
          snapshot.state,
          held,
          nowMs,
          persistedResultAtMs,
          persisted?.runId === latestRunId && persisted.state !== undefined,
          persisted?.runId === latestRunId ? persistedDueMs(persisted) : null,
          persisted?.runId === latestRunId ? persisted.unreadSinceMs : undefined,
        );
        heldCompletions.set(threadId, held);
        publishConfirmDeadlines.delete(threadId);
      } else if (
        snapshot.state === null &&
        held === undefined &&
        Option.isSome(thread) &&
        persisted !== undefined &&
        persisted.read !== true
      ) {
        const sameRunSettled =
          persisted.runId === latestRunId && thread.value.settledOverride === "settled";
        const quietFollowUp =
          persisted.runId !== latestRunId &&
          thread.value.latestRunQuiet === true &&
          persisted.state !== undefined;
        const nonQuietSettledSuccessor =
          persisted.runId !== latestRunId &&
          thread.value.latestRunQuiet !== true &&
          thread.value.settledOverride === "settled";
        if (sameRunSettled || quietFollowUp) {
          if (
            resultReadSince(thread.value, persisted.resultAtMs) ||
            nowMs - persisted.resultAtMs >= RESTARTED_ALERT_MAX_AGE_MS
          ) {
            readRuns.set(threadId, latestRunId);
            backgroundRuns.delete(threadId);
            unreadResultTimes.delete(threadId);
            yield* setPersistedHeldCompletion(threadId, {
              runId: latestRunId,
              resultAtMs: persisted.resultAtMs,
              read: true,
            });
          } else if (sameRunSettled) {
            const unsettled = resolveAgentAwarenessRelayPublishSnapshot({
              environmentId,
              thread: Option.some({ ...thread.value, settledOverride: null }),
              project,
              pendingSubagentRequest: null,
            });
            if (unsettled.state?.phase === "completed") {
              const dueMs = persisted.dueMs ?? persistedDueMs(persisted);
              held = {
                runId: persisted.runId,
                projectId: unsettled.projectId,
                state: unsettled.state,
                resultAtMs: persisted.resultAtMs,
                restarted: true,
                confirmed: persisted.state !== undefined,
                dueMs,
                dueSinceMs:
                  dueMs === null ? null : (persisted.unreadSinceMs ?? persisted.resultAtMs),
              };
              heldCompletions.set(threadId, held);
            } else {
              yield* setPersistedHeldCompletion(threadId, null);
            }
          } else if (persisted.state !== undefined) {
            const dueMs = persistedDueMs(persisted);
            held = {
              runId: persisted.runId,
              projectId: persisted.projectId ?? thread.value.projectId,
              state: persisted.state,
              resultAtMs: persisted.resultAtMs,
              restarted: true,
              confirmed: true,
              dueMs,
              dueSinceMs: dueMs === null ? null : (persisted.unreadSinceMs ?? persisted.resultAtMs),
            };
            heldCompletions.set(threadId, held);
          }
        } else if (nonQuietSettledSuccessor) {
          const unsettled = resolveAgentAwarenessRelayPublishSnapshot({
            environmentId,
            thread: Option.some({ ...thread.value, settledOverride: null }),
            project,
            pendingSubagentRequest: null,
          });
          if (unsettled.state?.phase === "completed") {
            const previousDueMs = persistedDueMs(persisted);
            const previous: HeldCompletion | undefined =
              persisted.state === undefined
                ? undefined
                : {
                    runId: persisted.runId,
                    projectId: persisted.projectId ?? thread.value.projectId,
                    state: persisted.state,
                    resultAtMs: persisted.resultAtMs,
                    restarted: true,
                    confirmed: true,
                    dueMs: previousDueMs,
                    dueSinceMs:
                      previousDueMs === null
                        ? null
                        : (persisted.unreadSinceMs ?? persisted.resultAtMs),
                  };
            const run2CompletedAtMs = isFromBackground
              ? undefined
              : thread.value.latestRunCompletedAt == null
                ? nowMs
                : DateTime.toEpochMillis(thread.value.latestRunCompletedAt);
            held = holdCompletion(
              thread.value,
              unsettled.projectId,
              unsettled.state,
              previous,
              nowMs,
              run2CompletedAtMs,
              false,
              null,
            );
            heldCompletions.set(threadId, held);
            publishConfirmDeadlines.delete(threadId);
          } else {
            yield* setPersistedHeldCompletion(threadId, null);
          }
        }
      } else if (
        snapshot.state === null &&
        held === undefined &&
        Option.isSome(thread) &&
        thread.value.settledOverride === "settled" &&
        thread.value.latestRunQuiet !== true &&
        readRuns.get(threadId) !== latestRunId &&
        hasLivePublishedState(publishedStateByThread, threadId) &&
        (terminalWorkSinceStart(thread.value, startedAt) ||
          (isFromBackground && latestRunId !== null))
      ) {
        const unsettled = resolveAgentAwarenessRelayPublishSnapshot({
          environmentId,
          thread: Option.some({ ...thread.value, settledOverride: null }),
          project,
          pendingSubagentRequest: null,
        });
        if (
          unsettled.state?.phase === "completed" &&
          !(publishedCompleted !== undefined && publishedCompleted.runId === latestRunId)
        ) {
          held = holdCompletion(
            thread.value,
            unsettled.projectId,
            unsettled.state,
            undefined,
            nowMs,
          );
          heldCompletions.set(threadId, held);
          publishConfirmDeadlines.delete(threadId);
        }
      }
      // What to alert, which the thread can hide: its next run said nothing, or it was settled. A
      // quiet run usually settles the thread too, so it is checked first.
      // Other queued or silent runs also project to null, and those replace the result.
      let hidden: RelayAgentActivityState | null = null;
      if (snapshot.state === null && held !== undefined && Option.isSome(thread)) {
        if (
          (held.holdUntilMs !== undefined || held.confirmed) &&
          held.runId !== latestRunId &&
          thread.value.latestRunQuiet === true
        ) {
          hidden = held.state;
        } else if (thread.value.settledOverride === "settled") {
          const unsettled = resolveAgentAwarenessRelayPublishSnapshot({
            environmentId,
            thread: Option.some({ ...thread.value, settledOverride: null }),
            project,
            pendingSubagentRequest: null,
          });
          if (unsettled.state?.phase === "completed") {
            hidden = unsettled.state;
            if (held.runId !== latestRunId) {
              held = holdCompletion(
                thread.value,
                unsettled.projectId,
                unsettled.state,
                held,
                nowMs,
                persisted?.runId === latestRunId ? persisted.resultAtMs : undefined,
                persisted?.runId === latestRunId && persisted.state !== undefined,
                persisted?.runId === latestRunId ? persistedDueMs(persisted) : null,
                persisted?.runId === latestRunId ? persisted.unreadSinceMs : undefined,
              );
              heldCompletions.set(threadId, held);
              publishConfirmDeadlines.delete(threadId);
            }
          }
        }
      }
      const completion =
        snapshot.state?.phase === "completed"
          ? snapshot.state
          : hidden?.phase === "completed"
            ? hidden
            : null;
      const hidePendingCompletion = () => {
        if (activityDetails.get(threadId)?.phase === "completed") {
          if (activitySource !== undefined) activityDetails.delete(threadId);
          else activityDetails.set(threadId, null);
        }
      };

      if (completion === null || held?.holdUntilMs === undefined) {
        const persistPendingHeld = (currentHeld: HeldCompletion) => {
          const activeTimes = Option.isSome(thread)
            ? syncUnreadResultTimes(thread.value)
            : (unreadResultTimes.get(threadId) ?? []);
          if (!currentHeld.restarted && currentHeld.holdUntilMs === undefined) {
            const earliestUnreadMs = activeTimes[0] ?? null;
            currentHeld.dueMs =
              earliestUnreadMs === null ? null : earliestUnreadMs + PHONE_ALERT_HOLD_MS;
            currentHeld.dueSinceMs = earliestUnreadMs;
          }
          if (currentHeld.confirmed || currentHeld.holdUntilMs !== undefined) {
            const mergedTimes = mergeUnreadResultTimes(activeTimes, currentHeld.resultAtMs);
            const persistedTimes = Option.isSome(thread)
              ? pruneUnreadResultTimes(thread.value, mergedTimes)
              : mergedTimes;
            const earliestMs = persistedTimes[0];
            return setPersistedHeldCompletion(threadId, {
              runId: currentHeld.runId,
              resultAtMs: currentHeld.resultAtMs,
              projectId: currentHeld.projectId,
              state: currentHeld.state,
              ...(persistedTimes.length > 0 ? { unreadResultTimes: persistedTimes } : {}),
              dueMs:
                currentHeld.holdUntilMs ??
                (earliestMs !== undefined ? earliestMs + PHONE_ALERT_HOLD_MS : undefined) ??
                currentHeld.dueMs ??
                currentHeld.resultAtMs + PHONE_ALERT_HOLD_MS,
              unreadSinceMs: earliestMs ?? currentHeld.resultAtMs,
            });
          }
          if (activeTimes.length > 0) {
            const earliestMs = activeTimes[0]!;
            return setPersistedHeldCompletion(threadId, {
              runId: currentHeld.runId,
              resultAtMs: currentHeld.resultAtMs,
              unreadResultTimes: activeTimes,
              dueMs: earliestMs + PHONE_ALERT_HOLD_MS,
              unreadSinceMs: earliestMs,
            });
          }
          return setPersistedHeldCompletion(threadId, {
            runId: currentHeld.runId,
            resultAtMs: currentHeld.resultAtMs,
          });
        };
        const deadline = publishConfirmDeadlines.get(threadId);
        if (deadline === undefined) {
          if (completion !== null && held !== undefined) {
            hidePendingCompletion();
            yield* persistPendingHeld(held);
          } else if (completion !== null) {
            hidePendingCompletion();
          }
          publishConfirmDeadlines.set(threadId, nowMs + 5_000);
          yield* Effect.logInfo("agent activity publish deferred pending confirmation", {
            environmentId,
            threadId,
            reason: snapshot.reason,
            statePhase: snapshot.state?.phase ?? null,
            shell: describeThreadShellForAwareness(thread),
          });
          yield* schedulePublishConfirm(threadId);
          return false;
        }
        if (nowMs < deadline) {
          if (completion !== null && held !== undefined) {
            hidePendingCompletion();
            yield* persistPendingHeld(held);
          } else if (completion !== null) {
            hidePendingCompletion();
          }
          return false;
        }
        yield* Effect.logInfo("agent activity deferred publish confirmed", {
          environmentId,
          threadId,
          reason: snapshot.reason,
          statePhase: snapshot.state?.phase ?? null,
          shell: describeThreadShellForAwareness(thread),
        });
      }

      if (completion !== null && held !== undefined && Option.isSome(thread)) {
        const wait = yield* phoneAlertWait(thread.value, held, nowMs);
        if (wait === "read") {
          // Clear the card through a fresh pass, which sees the run as read.
          readRuns.set(threadId, latestRunId);
          backgroundRuns.delete(threadId);
          unreadResultTimes.delete(threadId);
          heldCompletions.delete(threadId);
          publishConfirmDeadlines.set(threadId, nowMs);
          yield* setPersistedHeldCompletion(threadId, {
            runId: latestRunId,
            resultAtMs: held.resultAtMs,
            read: true,
          });
          yield* setPendingRemoval(threadId, true);
          yield* enqueueTopLevelPublish(threadId);
          return false;
        }
        if (wait === "hold") {
          held.confirmed = true;
          hidePendingCompletion();
          publishConfirmDeadlines.delete(threadId);
          const activeTimes = mergeUnreadResultTimes(
            syncUnreadResultTimes(thread.value),
            held.resultAtMs,
          );
          unreadResultTimes.set(threadId, activeTimes);
          const earliestMs = activeTimes[0]!;
          const dueMs = Math.min(
            earliestMs + PHONE_ALERT_HOLD_MS,
            held.holdUntilMs ?? held.resultAtMs + PHONE_ALERT_HOLD_MS,
          );
          // A restart loses the hold, and the removal list then sends the result.
          yield* setPersistedHeldCompletion(threadId, {
            runId: held.runId,
            resultAtMs: held.resultAtMs,
            projectId: held.projectId,
            state: held.state,
            unreadResultTimes: activeTimes,
            dueMs,
            unreadSinceMs: earliestMs,
          });
          yield* setPendingRemoval(threadId, true);
          return false;
        }
        const alert =
          held.releasedAt === undefined
            ? completion
            : { ...completion, updatedAt: held.releasedAt };
        if (snapshot.state === null) {
          // Alert the hidden completion, then clear the card on a new window.
          yield* setPendingRemoval(threadId, true);
          const keepRetry = yield* publishState({
            projectId: held.projectId,
            state: alert,
            reason: snapshot.reason,
          });
          if (keepRetry) return true;
          unreadResultTimes.delete(threadId);
          publishedCompletedRun.set(threadId, {
            runId: held.runId,
            updatedAt: alert.updatedAt,
            publishedPhase: "completed",
          });
          heldCompletions.delete(threadId);
          yield* setPersistedHeldCompletion(threadId, {
            runId: latestRunId,
            resultAtMs: held.resultAtMs,
            read: true,
          });
          if (backgroundRuns.get(threadId) === held.runId) backgroundRuns.delete(threadId);
          workingThreadHeartbeats.delete(threadId);
          publishedWaitByThread.delete(threadId);
          publishConfirmDeadlines.set(threadId, nowMs + 5_000);
          yield* Ref.update(publishedStateByThreadRef, (publishedStates) =>
            new Map(publishedStates).set(
              threadId,
              agentAwarenessPublishIdentity(alert, null, held.runId),
            ),
          );
          yield* schedulePublishConfirm(threadId);
          return false;
        }
        snapshot = { ...snapshot, state: alert };
      }
    } else {
      endConfirmation();
    }

    if (snapshot.reason === "thread-not-found") {
      yield* Effect.logDebug("publishing agent activity tombstone; thread not found", {
        environmentId,
        threadId,
      });
    } else if (snapshot.reason === "project-not-found") {
      yield* Effect.logDebug("publishing agent activity tombstone; project not found", {
        environmentId,
        threadId,
        projectId: snapshot.projectId,
      });
    }

    const childRequestId = snapshot.subagentWait?.requestId;
    const childAlert = childAlertByThread.get(threadId);
    const publishedWait = publishedWaitByThread.get(threadId);
    const projectedState =
      snapshot.state !== null &&
      childRequestId !== undefined &&
      childAlert?.requestId === childRequestId
        ? { ...snapshot.state, updatedAt: childAlert.updatedAt }
        : snapshot.state !== null &&
            publishedWait !== undefined &&
            publishedWait.identity === waitIdentity(snapshot.state, snapshot.subagentWait)
          ? { ...snapshot.state, updatedAt: publishedWait.updatedAt }
          : alreadyPublishedCompleted && snapshot.state !== null
            ? { ...snapshot.state, updatedAt: publishedCompleted.updatedAt }
            : snapshot.state;
    // A fresh time makes the relay push again, which renews the activity's stale date.
    const state =
      heartbeatDue && projectedState !== null
        ? { ...projectedState, updatedAt: DateTime.formatIso(yield* DateTime.now) }
        : projectedState;
    const keepRetry = yield* publishState({
      projectId: snapshot.projectId,
      state,
      reason: snapshot.reason,
    });
    // A cooldown deferral recorded no identity, so its retry must publish this snapshot again.
    if (keepRetry) return true;
    if (state?.phase === "completed" || state?.phase === "failed") {
      unreadResultTimes.delete(threadId);
    }
    if (state?.phase === "completed") {
      publishedCompletedRun.set(threadId, {
        runId: latestRunId,
        updatedAt: state.updatedAt,
        publishedPhase: "completed",
      });
    } else if (state === null) {
      const existing = publishedCompletedRun.get(threadId);
      if (existing !== undefined && existing.runId === latestRunId) {
        publishedCompletedRun.set(threadId, { ...existing, publishedPhase: "cleared" });
      } else {
        publishedCompletedRun.delete(threadId);
      }
    } else {
      const existing = publishedCompletedRun.get(threadId);
      if (
        latestRunId !== null &&
        existing !== undefined &&
        existing.runId === latestRunId &&
        (isHeartbeatPhase(state.phase) || isWaitingPhase(state.phase))
      ) {
        if (existing.publishedPhase !== "cleared") {
          publishedCompletedRun.set(threadId, { ...existing, publishedPhase: "other" });
        }
      } else {
        publishedCompletedRun.delete(threadId);
      }
    }
    if (state !== null && childRequestId !== undefined) {
      childAlertByThread.set(threadId, { requestId: childRequestId, updatedAt: state.updatedAt });
    }
    endConfirmation();
    clearFinishedBackgroundRun(state);
    if (isHeartbeatPhase(state?.phase)) {
      workingThreadHeartbeats.set(threadId, {
        lastPublishedAtNanos: yield* Clock.monotonicTimeNanos,
        due: false,
      });
    } else {
      workingThreadHeartbeats.delete(threadId);
    }
    if (state !== null && isWaitingPhase(state.phase)) {
      publishedWaitByThread.set(threadId, {
        identity: waitIdentity(state, snapshot.subagentWait),
        updatedAt: state.updatedAt,
      });
    } else {
      publishedWaitByThread.delete(threadId);
    }
    yield* Ref.update(publishedStateByThreadRef, (publishedStates) =>
      new Map(publishedStates).set(threadId, publishIdentity),
    );
    yield* setPendingRemoval(
      threadId,
      false,
      heldCompletions.has(threadId) ||
        keepsPersistedForQuietFollowUp ||
        keepsPersistedForPendingDue,
    );
    return false;
  });

  const holdCompletion = (
    thread: AgentAwarenessThread,
    projectId: string | null,
    state: RelayAgentActivityState,
    previous: HeldCompletion | undefined,
    nowMs: number,
    persistedResultAtMs?: number,
    persistedConfirmed = false,
    persistedDueMs: number | null = null,
    persistedUnreadSinceMs?: number,
  ): HeldCompletion => {
    const completedAtMs =
      thread.latestRunCompletedAt == null
        ? nowMs
        : DateTime.toEpochMillis(thread.latestRunCompletedAt);
    const fromBackground = backgroundRuns.get(thread.id) === thread.latestRunId;
    const restarted = !fromBackground && completedAtMs <= startedAt;
    const activeTimes = syncUnreadResultTimes(thread);
    const earliestActiveMs = activeTimes[0] ?? null;
    const inheritedDueMs =
      earliestActiveMs === null ? null : earliestActiveMs + PHONE_ALERT_HOLD_MS;
    const previousDueMs = previous?.holdUntilMs ?? (previous?.confirmed ? previous.dueMs : null);
    const previousDueSinceMs = previous?.dueSinceMs ?? previous?.resultAtMs ?? null;
    const usePersistedDue = persistedConfirmed && persistedDueMs !== null;
    const useInheritedDue =
      !usePersistedDue && inheritedDueMs !== null && earliestActiveMs !== null;
    const usePreviousDue =
      !usePersistedDue &&
      !useInheritedDue &&
      previous !== undefined &&
      previousDueMs !== null &&
      !resultReadSince(thread, previousDueSinceMs ?? previous.resultAtMs);
    const dueMs = usePersistedDue
      ? persistedDueMs
      : useInheritedDue
        ? inheritedDueMs
        : usePreviousDue
          ? previousDueMs
          : null;
    const dueSinceMs = usePersistedDue
      ? (persistedUnreadSinceMs ?? persistedResultAtMs ?? completedAtMs)
      : useInheritedDue
        ? earliestActiveMs
        : usePreviousDue
          ? previousDueSinceMs
          : null;
    return {
      runId: thread.latestRunId,
      projectId,
      state,
      // Other updates can follow a turn, and clients hold back the visit for those. After a restart
      // the result may have come from background work, so a repeat alert beats a lost one.
      resultAtMs:
        persistedResultAtMs ??
        (fromBackground || restarted ? DateTime.toEpochMillis(thread.updatedAt) : completedAtMs),
      restarted,
      confirmed: persistedConfirmed,
      dueMs,
      dueSinceMs,
    };
  };

  /** Whether a confirmed completion waits for a computer user to read it, was read, or alerts now. */
  const phoneAlertWait = Effect.fnUntraced(function* (
    thread: AgentAwarenessThread,
    held: HeldCompletion,
    nowMs: number,
  ) {
    const resultAgeMs = nowMs - held.resultAtMs;
    if (held.restarted && resultAgeMs >= RESTARTED_ALERT_MAX_AGE_MS) {
      return "read";
    }
    const activeTimes = syncUnreadResultTimes(thread);
    if (held.holdUntilMs === undefined) {
      if (held.restarted) {
        if (resultReadSince(thread, held.resultAtMs)) return "read";
        held.holdUntilMs = nowMs;
      } else {
        // The relay stays silent for an older result, such as one replayed to a new link.
        if (resultAgeMs >= PHONE_ALERT_HOLD_MS) return "alert";
        if (!(yield* holdPhoneAlerts)) return "alert";
        if (!(yield* atComputer)) return "alert";
        const earliestUnreadMs = activeTimes[0] ?? null;
        held.dueMs = earliestUnreadMs === null ? null : earliestUnreadMs + PHONE_ALERT_HOLD_MS;
        held.dueSinceMs = earliestUnreadMs;
        held.holdUntilMs = Math.min(held.dueMs ?? Infinity, held.resultAtMs + PHONE_ALERT_HOLD_MS);
      }
      if (nowMs < held.holdUntilMs && !resultReadSince(thread, held.resultAtMs)) {
        yield* Effect.logInfo("phone alert held while the user is at a computer", {
          threadId: thread.id,
        });
        yield* schedulePublishConfirm(thread.id, held.holdUntilMs - nowMs);
        return "hold";
      }
    }
    const read = resultReadSince(thread, held.resultAtMs);
    if (!read && !held.restarted) {
      const refreshedTimes = mergeUnreadResultTimes(activeTimes, held.resultAtMs);
      const nextEarliestMs = refreshedTimes[0]!;
      const refreshedUntilMs = Math.min(
        nextEarliestMs + PHONE_ALERT_HOLD_MS,
        held.resultAtMs + PHONE_ALERT_HOLD_MS,
      );
      if (refreshedUntilMs > held.holdUntilMs) {
        held.holdUntilMs = refreshedUntilMs;
        held.dueMs = nextEarliestMs + PHONE_ALERT_HOLD_MS;
        held.dueSinceMs = nextEarliestMs;
        if (nowMs < held.holdUntilMs) {
          yield* schedulePublishConfirm(thread.id, held.holdUntilMs - nowMs);
          return "hold";
        }
      }
    }
    if (!read && nowMs < held.holdUntilMs) return "hold";
    if (held.releasedAt === undefined) {
      yield* Effect.logInfo("phone alert hold ended", {
        threadId: thread.id,
        outcome: read ? "read" : "sent",
        atComputer: yield* atComputer,
      });
    }
    if (read) return "read";
    held.releasedAt ??= DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    return "alert";
  });

  const readAwarenessThread = (threadId: ThreadId) =>
    threads
      .getAgentAwarenessSnapshot(threadId)
      .pipe(Effect.map((snapshot) => snapshot.threads[0] ?? null));

  // The subagent helpers below are untraced: they run per event inside
  // publishThreadUnsafe, whose span already covers them.
  const findTopLevelThreadId = Effect.fnUntraced(function* (child: AgentAwarenessThread) {
    const seen = new Set<ThreadId>([child.id]);
    let current: AgentAwarenessThread | null = child;
    while (
      current?.lineage.relationshipToParent === "subagent" ||
      current?.lineage.sideChat === true
    ) {
      const parentId: ThreadId | null = current.lineage.parentThreadId;
      if (parentId === null || seen.has(parentId)) return null;
      seen.add(parentId);
      current = yield* readAwarenessThread(parentId);
    }
    return current?.id ?? null;
  });

  const trackSubagentRequest = Effect.fnUntraced(function* (
    threadId: ThreadId,
    threadShell: AgentAwarenessThread | null,
  ) {
    const requestId = waitingUser(threadShell)?.id;
    const previous = subagentRequests.get(threadId);
    // An unchanged wait still republishes its parent: a relink catch-up reaches it only here.
    if (threadShell === null || requestId === undefined) {
      if (previous === undefined) return;
      subagentRequests.delete(threadId);
      yield* enqueueTopLevelPublish(previous.topLevelThreadId);
      return;
    }
    const topLevelThreadId =
      previous?.topLevelThreadId ?? (yield* findTopLevelThreadId(threadShell));
    if (topLevelThreadId === null) return;
    subagentRequests.set(threadId, { topLevelThreadId, requestId });
    yield* enqueueTopLevelPublish(topLevelThreadId);
  });

  // The map can miss a child's update while publishing is off or the relay is
  // unlinked, so each waiting child is re-read before its parent is published.
  const currentSubagentRequestFor = Effect.fnUntraced(function* (topLevelThreadId: ThreadId) {
    let pending: SubagentRequestAwareness | null = null;
    for (const [childId, entry] of subagentRequests) {
      if (entry.topLevelThreadId !== topLevelThreadId) continue;
      const child = yield* readAwarenessThread(childId);
      const wait = waitingUser(child);
      if (child === null || wait === null) {
        subagentRequests.delete(childId);
        continue;
      }
      if (wait.id !== entry.requestId)
        subagentRequests.set(childId, { ...entry, requestId: wait.id });
      // The newest wait is the one to announce.
      if (pending === null || DateTime.isGreaterThan(child.updatedAt, pending.updatedAt)) {
        pending = {
          requestId: wait.id,
          updatedAt: child.updatedAt,
          waitsForInput: wait.waitsForInput,
        };
      }
    }
    return pending;
  });

  const processThreadPublish = Effect.fnUntraced(function* (threadId: ThreadId) {
    const generation = linkGeneration;
    const forced = forcedPublishes.delete(threadId);
    const retry = publishRetries.get(threadId);
    if (retry?.timer !== undefined) {
      // Stream events queued while an attempt was in flight must not preempt its newly armed backoff.
      if (!forced) return;
      const timer = retry.timer;
      retry.timer = undefined;
      yield* Fiber.interrupt(timer);
    }
    yield* publishThreadUnsafe(threadId).pipe(
      Effect.tap((keepRetry) =>
        Effect.gen(function* () {
          // The wake covers the entire environment, even when the last thread has since settled.
          // A publish deferred by a transport cooldown must not probe the wake endpoint.
          if (
            !keepRetry &&
            publishedRelayConfig !== undefined &&
            (unsupportedWakeProbePending ||
              (unsupportedWakeBlockedUntilNanos !== null &&
                (yield* Clock.monotonicTimeNanos) >= unsupportedWakeBlockedUntilNanos))
          ) {
            yield* wakeEnvironment(
              publishedRelayConfig,
              yield* serverEnvironment.getEnvironmentId,
              threadId,
            );
          }
          // A publish deferred by a transport cooldown keeps its scheduled retry.
          if (!keepRetry) yield* cancelPublishRetry(threadId);
        }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause) || generation !== linkGeneration) return Effect.void;
        return Effect.gen(function* () {
          const error = Cause.findErrorOption(cause);
          if (
            publishedRelayConfig !== undefined &&
            Option.isSome(error) &&
            isRelayAuthInvalidError(error.value) &&
            error.value.reason === "not_authorized"
          ) {
            rejectedRelay = publishedRelayConfig;
            yield* Effect.logWarning(
              "T3 Connect rejected this environment's link; agent activity publishing stops until it is linked again",
            );
            yield* cancelPublishRetries;
            return;
          }
          if (Option.isSome(error) && isRelayPublishRateLimitedError(error.value)) {
            return yield* pausePublishing(threadId, error.value.retryAfterSeconds);
          }
          const transportFailure = causeHasTransportFailure(cause);
          const transportCooldownMs = transportFailure ? nextTransportCooldownMs() : undefined;
          if (transportCooldownMs !== undefined) {
            transportBlockedUntilNanos =
              (yield* Clock.monotonicTimeNanos) + BigInt(transportCooldownMs) * 1_000_000n;
          }
          yield* Effect.logWarning("agent activity publish failed", {
            threadId,
            transportCode: Option.isSome(error) ? transportErrorCode(error.value) : undefined,
            cause: Cause.pretty(cause),
          });
          yield* schedulePublishRetry(threadId, transportCooldownMs);
        });
      }),
      Effect.withSpan("AgentAwarenessRelay.publishThread", { attributes: routineSpan }),
    );
    // The link was forgotten while this publish ran, so what it recorded belongs to no link.
    if (generation !== linkGeneration) yield* forgetLink;
  });

  // Catch-up can replace a binding, so it must not mutate the worker's state mid-publish.
  const worker = yield* makeAgentAwarenessPublishWorker((id) =>
    publishing.withPermit(processThreadPublish(id)),
  );
  // While a failed publish waits out its backoff, its timer already publishes the newest snapshot;
  // restarting the worker from a stream event would keep the first backoff step from ever landing.
  const enqueueThreadPublish = (threadId: ThreadId) =>
    Effect.suspend(() =>
      publishRetries.get(threadId)?.timer === undefined ? worker.enqueue(threadId) : Effect.void,
    );
  enqueueTopLevelPublish = enqueueThreadPublish;
  // An explicit publish is user- or catch-up-driven, so it supersedes a pending backoff.
  const publishThread: AgentAwarenessRelay["Service"]["publishThread"] = (threadId) =>
    Effect.sync(() => {
      forcedPublishes.add(threadId);
    }).pipe(
      Effect.andThen(cancelPublishRetry(threadId)),
      Effect.andThen(worker.enqueue(threadId)),
      Effect.andThen(worker.drain),
    );

  schedulePublishRetry = Effect.fnUntraced(function* (threadId: ThreadId, minDelayMs?: number) {
    const attempts = publishRetries.get(threadId)?.attempts ?? 0;
    const backoffMs =
      RELAY_AGENT_ACTIVITY_RETRY_DELAYS_MS[attempts] ?? RELAY_AGENT_ACTIVITY_STEADY_RETRY_DELAY_MS;
    // A publish deferred by a transport cooldown waits out the remaining cooldown, so it lands
    // once instead of waking mid-cooldown and deferring again.
    const delayMs = Math.max(backoffMs, minDelayMs ?? 0);
    if (attempts === RELAY_AGENT_ACTIVITY_RETRY_DELAYS_MS.length) {
      yield* Effect.logWarning(
        "agent activity publish retry budget exhausted; retrying every minute",
        {
          threadId,
        },
      );
    }
    const retry = {
      attempts: attempts + 1,
      timer: undefined as Fiber.Fiber<void> | undefined,
    };
    publishRetries.set(threadId, retry);
    const timer = yield* Effect.sleep(delayMs).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (publishRetries.get(threadId) !== retry) return Effect.void;
          retry.timer = undefined;
          return worker.enqueue(threadId);
        }),
      ),
      Effect.forkIn(scope),
    );
    if (publishRetries.get(threadId) !== retry) {
      yield* Fiber.interrupt(timer);
    } else {
      retry.timer = timer;
    }
  });

  const readActivitySnapshot = Effect.fn("AgentAwarenessRelay.readActivitySnapshot")(function* (
    completedAfterMs?: number,
  ) {
    const projectSnapshot = yield* projects.snapshot;
    // With a cutoff the store narrows to catch-up candidates and already includes live subagents;
    // without one this is the broad seed read, which still lists live children separately.
    const activitySnapshot =
      completedAfterMs === undefined
        ? yield* threads.getAgentAwarenessSnapshot()
        : yield* threads.getAgentAwarenessSnapshot(undefined, {
            completedAfter: DateTime.formatIso(DateTime.makeUnsafe(completedAfterMs)),
          });
    const liveChildren =
      completedAfterMs === undefined
        ? yield* Effect.forEach(
            (yield* threads.listActiveShellIndex()).filter(
              (thread) => thread.lineage.relationshipToParent === "subagent" && thread.mayBeLive,
            ),
            (thread) => readAwarenessThread(thread.id),
          )
        : [];
    return {
      projects: projectSnapshot.projects,
      threads: [...activitySnapshot.threads, ...liveChildren.filter((thread) => thread !== null)],
    };
  });

  const seedActivity = Effect.fn("AgentAwarenessRelay.seedActivity")(function* (
    environmentId: EnvironmentId,
    snapshot: Effect.Success<ReturnType<typeof readActivitySnapshot>>,
    config: RelayConfig,
  ) {
    if (sameRelay(activitySource, config)) return;
    if (activitySource) clearActivityDetails();
    const projectById = new Map(snapshot.projects.map((project) => [project.id, project]));
    const waits = new Map<ThreadId, SubagentRequestAwareness>();
    for (const child of snapshot.threads) {
      const wait = waitingUser(child);
      if (wait === null) continue;
      const parentId = yield* findTopLevelThreadId(child);
      if (parentId === null) continue;
      const prior = waits.get(parentId);
      if (!prior || DateTime.isGreaterThan(child.updatedAt, prior.updatedAt)) {
        waits.set(parentId, {
          requestId: wait.id,
          updatedAt: child.updatedAt,
          waitsForInput: wait.waitsForInput,
        });
      }
    }
    for (const thread of snapshot.threads) {
      if (activityDetails.has(thread.id) || thread.archivedAt !== null) continue;
      const { state } = resolveAgentAwarenessRelayPublishSnapshot({
        environmentId,
        thread: Option.some(thread),
        project: Option.fromUndefinedOr(projectById.get(thread.projectId)),
        pendingSubagentRequest: waits.get(thread.id) ?? null,
      });
      if (
        changedPublisher &&
        (state?.phase === "completed" || state?.phase === "failed") &&
        !terminalWorkSinceStart(thread, startedAt)
      )
        continue;
      if (
        state?.phase === "completed" &&
        (terminalWorkSinceStart(thread, startedAt) ||
          readRuns.get(thread.id) === thread.latestRunId ||
          heldCompletions.has(thread.id) ||
          publishConfirmDeadlines.has(thread.id) ||
          pendingRemovals.has(thread.id) ||
          persistedHeldCompletions.has(thread.id) ||
          (Option.isSome(savedRemovals) &&
            (savedRemovals.value.threads.includes(thread.id) ||
              (savedRemovals.value.heldCompletions?.some((entry) => entry.threadId === thread.id) ??
                false))))
      ) {
        continue;
      }
      if (state !== null) activityDetails.set(thread.id, state);
    }
    activitySource = config;
  });

  const readActivity = Effect.fn("AgentAwarenessRelay.readActivity")(function* () {
    const config = yield* readRelayConfig;
    if (!config || !canPublish(config)) {
      yield* activityBootstrap.withPermit(Effect.sync(clearActivityDetails));
      return [];
    }
    if (!sameRelay(activitySource, config)) {
      yield* activityBootstrap.withPermit(
        Effect.gen(function* () {
          if (sameRelay(activitySource, config)) return;
          yield* seedActivity(
            yield* serverEnvironment.getEnvironmentId,
            yield* readActivitySnapshot(),
            config,
          );
        }),
      );
      const current = yield* readRelayConfig;
      if (!current || !canPublish(current) || !sameRelay(config, current)) return [];
    }
    const now = (yield* DateTime.now).epochMilliseconds;
    const current: RelayAgentActivityState[] = [];
    for (const [id, state] of activityDetails) {
      if (
        state === null ||
        ((state.phase === "completed" || state.phase === "failed") &&
          Date.parse(state.updatedAt) + TERMINAL_ACTIVITY_TTL_MS < now)
      ) {
        activityDetails.delete(id);
      } else {
        current.push(state);
      }
    }
    return current
      .sort(
        (a, b) =>
          activityPriority(a) - activityPriority(b) ||
          b.updatedAt.localeCompare(a.updatedAt) ||
          a.threadId.localeCompare(b.threadId),
      )
      .slice(0, 32);
  });

  const publishActiveThreadsUnsafe = Effect.gen(function* () {
    const relayConfig = yield* readRelayConfig;
    if (!relayConfig || !canPublish(relayConfig)) {
      yield* cancelPublishRetries;
      if (publishedRelayConfig && (!relayConfig || !sameRelay(publishedRelayConfig, relayConfig)))
        yield* dropConnection;
      yield* activityBootstrap.withPermit(Effect.sync(clearActivityDetails));
      return relayConfig ? ("disabled" as const) : ("unlinked" as const);
    }
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    yield* selectRelayConfig(relayConfig);
    const snapshot = yield* readActivitySnapshot(startedAt);
    yield* activityBootstrap.withPermit(seedActivity(environmentId, snapshot, relayConfig));
    const activeThreadIds = new Set([
      ...resolveAgentAwarenessRelayActiveThreadIds({
        environmentId,
        startedAt,
        ...snapshot,
      }),
      ...pendingRemovals,
    ]);
    if (activeThreadIds.size === 0) {
      yield* Effect.logDebug("agent activity snapshot has no publishable threads");
      return "published" as const;
    }
    yield* Effect.logInfo("publishing active agent activity snapshot", {
      count: activeThreadIds.size,
    });
    yield* Effect.forEach(activeThreadIds, enqueueThreadPublish, { discard: true });
    return "published" as const;
  });

  // Both unlinked and publishing-disabled environments can remain steady for the lifetime
  // of the process, so back off from 5 s to 60 s instead of polling secret files every 5 s.
  // Local config updates wake immediately via `catchUpRequests`, while backoff still picks up
  // cross-process `t3 connect publish` within a minute. Keep this untraced for the same reason.
  const publishActiveThreadsWhenConfigured = Effect.fnUntraced(function* (
    logEnabledWhenReady: boolean,
  ) {
    let idleRetryDelayMs = 5_000;
    while (true) {
      const result = yield* catchUpIdle.close.pipe(
        Effect.andThen(publishing.withPermit(publishActiveThreadsUnsafe)),
        Effect.tap(() => worker.drain),
        Effect.orElseSucceed(() => "failed" as const),
        Effect.tap((outcome) => {
          if (outcome !== "published" || !logEnabledWhenReady) return Effect.void;
          return readRelayConfig.pipe(
            Effect.orElseSucceed(() => null),
            Effect.flatMap((relayConfig) =>
              Effect.logInfo("agent activity publishing enabled after link reconciliation", {
                relayUrl: relayConfig?.url,
              }),
            ),
          );
        }),
        Effect.ensuring(catchUpIdle.open),
      );
      if (result === "published") {
        logEnabledWhenReady = false;
        idleRetryDelayMs = 5_000;
        yield* Queue.take(catchUpRequests);
        continue;
      }
      const isIdleState = result === "unlinked" || result === "disabled";
      const retryDelayMs = isIdleState ? idleRetryDelayMs : 5_000;
      yield* Effect.race(Effect.sleep(retryDelayMs), Queue.take(catchUpRequests));
      if (isIdleState) {
        idleRetryDelayMs = Math.min(idleRetryDelayMs * 2, 60_000);
      } else {
        idleRetryDelayMs = 5_000;
      }
    }
  });

  schedulePublishConfirm = (threadId, delayMs = 5_000) => {
    const connection = publishedRelayConfig;
    return Effect.forkIn(
      Effect.sleep(delayMs).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            connection === publishedRelayConfig ? worker.enqueue(threadId) : Effect.void,
          ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("deferred agent activity confirmation failed", {
            threadId,
            cause: Cause.pretty(cause),
          }),
        ),
      ),
      scope,
    ).pipe(Effect.asVoid);
  };

  const start: AgentAwarenessRelay["Service"]["start"] = Effect.fn("AgentAwarenessRelay.start")(
    function* () {
      const relayConfig = yield* readRelayConfig.pipe(Effect.orElseSucceed(() => null));
      const startupState = resolveAgentActivityPublishingStartupState({
        relayConfigured: relayConfig !== null,
        publishEnabled: relayConfig?.publishAgentActivity ?? false,
      });
      switch (startupState) {
        case "waiting-for-link":
          yield* Effect.logInfo(
            "agent activity publishing standby; waiting for T3 Connect link reconciliation",
          );
          break;
        case "disabled":
          yield* Effect.logInfo("agent activity publishing disabled by T3 Connect configuration");
          break;
        case "enabled":
          yield* Effect.logInfo("agent activity publishing enabled", {
            relayUrl: relayConfig?.url,
          });
          break;
      }
      yield* forkParked(
        Effect.sleep("1 second").pipe(
          Effect.andThen(publishActiveThreadsWhenConfigured(startupState !== "enabled")),
        ),
      );
      yield* forkParked(
        Effect.forever(
          Effect.sleep(RELAY_AGENT_ACTIVITY_HEARTBEAT_INTERVAL_MS).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                const nowNanos = yield* Clock.monotonicTimeNanos;
                // Marked before any enqueue yields, so a thread that finishes meanwhile stays gone.
                const dueWorkingThreadIds: Array<ThreadId> = [];
                for (const [threadId, entry] of workingThreadHeartbeats) {
                  if (
                    entry.due ||
                    nowNanos - entry.lastPublishedAtNanos >=
                      RELAY_AGENT_ACTIVITY_HEARTBEAT_MIN_AGE_NANOS
                  ) {
                    entry.due = true;
                    dueWorkingThreadIds.push(threadId);
                  }
                }
                yield* Effect.forEach(
                  [...dueWorkingThreadIds, ...publishedWaitByThread.keys()],
                  enqueueThreadPublish,
                  {
                    discard: true,
                  },
                );
              }),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("agent activity heartbeat sweep failed", {
                cause: Cause.pretty(cause),
              }),
            ),
          ),
        ),
      );
      const isForegroundItem = makeForegroundWorkTracker();
      yield* forkParked(
        Stream.runForEach(threads.streamDomainEvents, (event) => {
          const threadId = eventThreadId(event);
          if (
            event.type === "turn-item.updated" &&
            event.payload.type === "user_message" &&
            event.payload.createdBy === "user"
          ) {
            const atMs = DateTime.toEpochMillis(event.payload.startedAt ?? event.occurredAt);
            if (lastUserMessage === null || atMs >= lastUserMessage.atMs) {
              lastUserMessage = { atMs, fromPhone: event.payload.creationSource === "mobile" };
            }
          }
          const mayReadHeld =
            (event.type === "thread.visit-recorded" || event.type === "thread.visited") &&
            (heldCompletions.get(threadId)?.holdUntilMs !== undefined ||
              unreadResultTimes.has(threadId));
          if (!mayReadHeld && !shouldPublishAgentAwarenessEvent(event, isForegroundItem(event))) {
            return Effect.void;
          }
          if (threadId.startsWith(DELEGATED_THREAD_ID_PREFIX)) {
            boundedAdd(unlistedThreadIds, threadId, UNLISTED_THREAD_ID_LIMIT);
          }
          return Effect.logDebug("agent activity publishing queued thread publish", {
            eventType: event.type,
            threadId,
          }).pipe(Effect.andThen(enqueueThreadPublish(threadId)));
        }),
      );
    },
  );

  return AgentAwarenessRelay.of({
    publishThread,
    readActivity,
    drain: catchUpIdle.await.pipe(Effect.andThen(worker.drain)),
    requestCatchUp: Effect.fn("AgentAwarenessRelay.requestCatchUp")(function () {
      return Queue.offer(catchUpRequests, undefined).pipe(Effect.asVoid);
    }),
    forgetLink,
    start,
  });
});

/** @public */
export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const background = yield* BackgroundPolicy.BackgroundPolicy;
  const settings = yield* ServerSettings.ServerSettingsService;
  return yield* makeWithSource({
    threads,
    projects,
    clientLeases: Effect.map(background.snapshot, (snapshot) => snapshot.leases),
    holdPhoneAlerts: settings.getSettings.pipe(
      Effect.map((current) => current.holdPhoneAlertsAtComputer),
      Effect.orElseSucceed(() => true),
    ),
  });
});

export const layer = Layer.effect(AgentAwarenessRelay, make);
