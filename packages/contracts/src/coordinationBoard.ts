import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  WorkItemId,
} from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

const makeBoardId = <Brand extends string>(brand: Parameters<typeof Schema.brand<Brand>>[0]) => {
  return TrimmedNonEmptyString.pipe(Schema.brand<Brand>(brand));
};

export const BoardId = makeBoardId("BoardId");
export type BoardId = typeof BoardId.Type;
export const BoardEventId = makeBoardId("BoardEventId");
export type BoardEventId = typeof BoardEventId.Type;
export const BoardWakeId = makeBoardId("BoardWakeId");
export type BoardWakeId = typeof BoardWakeId.Type;

/** Broadcast targets are never member handles; posts naming them are rejected. */
const BOARD_BROADCAST_HANDLES: ReadonlySet<string> = new Set(["all", "everyone", "here"]);

const BOARD_HANDLE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,23}$/;

/** Actor identities the server writes as message authors; never member handles. */
const BOARD_RESERVED_ACTOR_HANDLES: ReadonlySet<string> = new Set(["user", "system"]);

/** Reserved words a post or mention may not address as a member. */
export const isBoardBroadcastHandle = (value: string): boolean =>
  BOARD_BROADCAST_HANDLES.has(value.trim().toLowerCase()) || value.trim() === "*";

/** Actor handles ("user", "system") used for non-member board messages. */
export const isBoardReservedActorHandle = (value: string): boolean =>
  BOARD_RESERVED_ACTOR_HANDLES.has(value.trim().toLowerCase());

/** Trimmed lowercase handle; reserved broadcast and actor words fail decode explicitly. */
export const BoardMemberHandle = TrimmedNonEmptyString.check(Schema.isPattern(BOARD_HANDLE_PATTERN))
  .check(
    Schema.makeFilter((value: string) => {
      if (BOARD_BROADCAST_HANDLES.has(value)) {
        return `"${value}" is reserved for broadcasts and cannot be a member handle.`;
      }
      if (BOARD_RESERVED_ACTOR_HANDLES.has(value)) {
        return `"${value}" is reserved for board messages and cannot be a member handle.`;
      }
      return true;
    }),
  )
  .pipe(Schema.brand("BoardMemberHandle"));
export type BoardMemberHandle = typeof BoardMemberHandle.Type;

export const CoordinationBoardStatus = Schema.Literals(["active", "paused", "closed"]);
export type CoordinationBoardStatus = typeof CoordinationBoardStatus.Type;

export const CoordinationBoardMemberStatus = Schema.Literals([
  "working",
  "waiting",
  "completed",
  "blocked_approval",
  "offline",
]);
export type CoordinationBoardMemberStatus = typeof CoordinationBoardMemberStatus.Type;

export const CoordinationBoardWakeStatus = Schema.Literals([
  "queued",
  "dispatched",
  "skipped_already_working",
  "skipped_not_requested",
  "blocked_ping_pong",
  "blocked_rate_limit",
  "blocked_cooldown",
  "blocked_permission",
  "blocked_waiting_for_human",
  "blocked_offline",
  "failed",
]);
export type CoordinationBoardWakeStatus = typeof CoordinationBoardWakeStatus.Type;

const guardrailField = (minimum: number, maximum: number, fallback: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum })).pipe(
    Schema.withDecodingDefault(Effect.succeed(fallback)),
  );

export const COORDINATION_BOARD_DEFAULT_GUARDRAILS = {
  maxPairConsecutiveWakes: 4,
  pairWindowMinutes: 15,
  maxBoardAutoWakes: 12,
  boardWindowMinutes: 30,
  maxMessages: 200,
  targetCooldownSeconds: 10,
  maxMentionsPerPost: 3,
  maxAutoWakesPerPost: 2,
} as const;

export const CoordinationBoardGuardrails = Schema.Struct({
  maxPairConsecutiveWakes: guardrailField(1, 10, 4),
  pairWindowMinutes: guardrailField(1, 60, 15),
  maxBoardAutoWakes: guardrailField(1, 40, 12),
  boardWindowMinutes: guardrailField(1, 120, 30),
  maxMessages: guardrailField(10, 500, 200),
  targetCooldownSeconds: guardrailField(0, 300, 10),
  maxMentionsPerPost: guardrailField(1, 3, 3),
  maxAutoWakesPerPost: guardrailField(1, 2, 2),
});
export type CoordinationBoardGuardrails = typeof CoordinationBoardGuardrails.Type;

export const CoordinationBoardCircuitState = Schema.Struct({
  status: Schema.Literals(["closed", "open"]),
  autoWakesInWindow: NonNegativeInt,
  autoWakesLimit: PositiveInt,
  pairStreakMax: NonNegativeInt,
  pairStreakLimit: PositiveInt,
  trippedAt: Schema.NullOr(IsoDateTime),
  trippedReason: Schema.NullOr(Schema.String),
  trippedPair: Schema.NullOr(Schema.Tuple([Schema.String, Schema.String])),
});
export type CoordinationBoardCircuitState = typeof CoordinationBoardCircuitState.Type;

const BoardRole = TrimmedNonEmptyString.check(Schema.isMaxLength(80));

export const CoordinationBoardMember = Schema.Struct({
  handle: BoardMemberHandle,
  role: Schema.optionalKey(BoardRole),
  environmentId: EnvironmentId,
  threadId: ThreadId,
  providerInstanceId: Schema.optionalKey(ProviderInstanceId),
  driver: Schema.optionalKey(ProviderDriverKind),
  model: Schema.optionalKey(Schema.String),
  status: CoordinationBoardMemberStatus,
  lastReadSeq: NonNegativeInt,
  joinedAt: IsoDateTime,
  removedAt: Schema.NullOr(IsoDateTime),
  isOwner: Schema.Boolean,
  environmentLabel: Schema.optionalKey(Schema.String),
});
export type CoordinationBoardMember = typeof CoordinationBoardMember.Type;

export const CoordinationBoardWakeOutcome = Schema.Struct({
  handle: BoardMemberHandle,
  targetEnvironmentId: EnvironmentId,
  targetThreadId: ThreadId,
  status: CoordinationBoardWakeStatus,
  reason: Schema.optionalKey(Schema.String),
});
export type CoordinationBoardWakeOutcome = typeof CoordinationBoardWakeOutcome.Type;

export const CoordinationBoardMessage = Schema.Struct({
  seq: PositiveInt,
  eventSeq: PositiveInt,
  eventId: BoardEventId,
  actorType: Schema.Literals(["agent", "user", "system"]),
  authorHandle: Schema.String,
  authorThreadId: Schema.NullOr(ThreadId),
  authorEnvironmentId: Schema.NullOr(EnvironmentId),
  authorProvider: Schema.NullOr(Schema.String),
  authorEnvironmentLabel: Schema.optionalKey(Schema.NullOr(Schema.String)),
  body: Schema.String,
  mentions: Schema.Array(Schema.String),
  replyToSeq: Schema.NullOr(PositiveInt),
  wakes: Schema.Array(CoordinationBoardWakeOutcome),
  occurredAt: IsoDateTime,
});
export type CoordinationBoardMessage = typeof CoordinationBoardMessage.Type;

export const CoordinationBoardModeCeiling = Schema.Struct({
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});
export type CoordinationBoardModeCeiling = typeof CoordinationBoardModeCeiling.Type;

export const CoordinationBoard = Schema.Struct({
  boardId: BoardId,
  hostEnvironmentId: EnvironmentId,
  ownerThreadId: ThreadId,
  workItemId: Schema.NullOr(WorkItemId),
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  status: CoordinationBoardStatus,
  lastEventSeq: NonNegativeInt,
  lastMessageSeq: NonNegativeInt,
  modeCeiling: CoordinationBoardModeCeiling,
  guardrails: CoordinationBoardGuardrails,
  circuitState: CoordinationBoardCircuitState,
  members: Schema.Array(CoordinationBoardMember),
  messages: Schema.Array(CoordinationBoardMessage),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type CoordinationBoard = typeof CoordinationBoard.Type;

export const CoordinationBoardStreamItem = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("snapshot"), board: Schema.NullOr(CoordinationBoard) }),
  Schema.Struct({ kind: Schema.Literal("updated"), board: CoordinationBoard }),
]);
export type CoordinationBoardStreamItem = typeof CoordinationBoardStreamItem.Type;

export const CoordinationBoardGetForThreadInput = Schema.Struct({
  threadId: ThreadId,
});
export type CoordinationBoardGetForThreadInput = typeof CoordinationBoardGetForThreadInput.Type;

export const CoordinationBoardGetForThreadResult = Schema.Struct({
  board: Schema.NullOr(CoordinationBoard),
});
export type CoordinationBoardGetForThreadResult = typeof CoordinationBoardGetForThreadResult.Type;

export const CoordinationBoardSubscribeThreadInput = Schema.Struct({
  threadId: ThreadId,
});
export type CoordinationBoardSubscribeThreadInput =
  typeof CoordinationBoardSubscribeThreadInput.Type;

export const CoordinationBoardPostMessageInput = Schema.Struct({
  /** Omitted only by a member thread, resolved when it belongs to exactly one active board. */
  boardId: Schema.optionalKey(BoardId),
  body: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
  mentions: Schema.optionalKey(Schema.Array(BoardMemberHandle).check(Schema.isMaxLength(3))),
  replyToSeq: Schema.optionalKey(PositiveInt),
  wake: Schema.optionalKey(Schema.Boolean),
  clientRequestId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
});
export type CoordinationBoardPostMessageInput = typeof CoordinationBoardPostMessageInput.Type;

export const CoordinationBoardPostMessageResult = Schema.Struct({
  boardId: BoardId,
  seq: PositiveInt,
  postedAt: IsoDateTime,
  wakes: Schema.Array(CoordinationBoardWakeOutcome),
  circuitState: CoordinationBoardCircuitState,
});
export type CoordinationBoardPostMessageResult = typeof CoordinationBoardPostMessageResult.Type;

export const CoordinationBoardControlAction = Schema.Literals([
  "reset_breaker",
  "pause",
  "resume",
  "close",
]);
export type CoordinationBoardControlAction = typeof CoordinationBoardControlAction.Type;

export const CoordinationBoardControlInput = Schema.Struct({
  boardId: BoardId,
  action: CoordinationBoardControlAction,
  reason: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
});
export type CoordinationBoardControlInput = typeof CoordinationBoardControlInput.Type;

export const CoordinationBoardRelayWakeInput = Schema.Struct({
  boardId: BoardId,
  seq: PositiveInt,
  targetHandle: BoardMemberHandle,
});
export type CoordinationBoardRelayWakeInput = typeof CoordinationBoardRelayWakeInput.Type;

export const CoordinationBoardRelayWakeResult = Schema.Struct({
  boardId: BoardId,
  seq: PositiveInt,
  wake: CoordinationBoardWakeOutcome,
  circuitState: CoordinationBoardCircuitState,
});
export type CoordinationBoardRelayWakeResult = typeof CoordinationBoardRelayWakeResult.Type;

export const CoordinationBoardReadInput = Schema.Struct({
  /** Omitted only by a member thread, resolved when it belongs to exactly one active board. */
  boardId: Schema.optionalKey(BoardId),
  sinceSeq: Schema.optionalKey(NonNegativeInt),
  limit: Schema.optionalKey(PositiveInt),
});
export type CoordinationBoardReadInput = typeof CoordinationBoardReadInput.Type;

export const CoordinationBoardReadResult = Schema.Struct({
  boardId: BoardId,
  messages: Schema.Array(CoordinationBoardMessage),
  hasMore: Schema.Boolean,
  lastMessageSeq: NonNegativeInt,
  lastEventSeq: NonNegativeInt,
  members: Schema.Array(CoordinationBoardMember),
  circuitState: CoordinationBoardCircuitState,
  guardrails: CoordinationBoardGuardrails,
  status: CoordinationBoardStatus,
  updatedAt: IsoDateTime,
});
export type CoordinationBoardReadResult = typeof CoordinationBoardReadResult.Type;

export const CoordinationBoardErrorCode = Schema.Literals([
  "not_found",
  "forbidden",
  "invalid_request",
  "board_closed",
  "broadcast_not_allowed",
  "mode_escalation_denied",
  "persistence",
  "wake_failed",
]);
export type CoordinationBoardErrorCode = typeof CoordinationBoardErrorCode.Type;

export class CoordinationBoardError extends Schema.TaggedError<CoordinationBoardError>()(
  "CoordinationBoardError",
  {
    code: CoordinationBoardErrorCode,
    message: Schema.String,
  },
) {}
