import {
  BoardEventId,
  BoardId,
  BoardMemberHandle,
  BoardWakeId,
  CommandId,
  EnvironmentId,
  isBoardReservedActorHandle,
  liveQuestionRequestIds,
  MessageId,
  OrchestratorMcpThreadSendResult,
  type CoordinationBoard,
  type CoordinationBoardControlInput,
  CoordinationBoardError,
  CoordinationBoardGuardrails,
  type CoordinationBoardMember,
  type CoordinationBoardMessage,
  type CoordinationBoardModeCeiling,
  type CoordinationBoardPostMessageInput,
  CoordinationBoardPostMessageResult,
  type CoordinationBoardReadInput,
  type CoordinationBoardReadResult,
  type CoordinationBoardRelayWakeInput,
  type CoordinationBoardRelayWakeResult,
  type CoordinationBoardStatus,
  type CoordinationBoardStreamItem,
  type CoordinationBoardWakeOutcome,
  type CoordinationBoardWakeStatus,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  ThreadId,
  TrimmedNonEmptyString,
  WorkItemId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as TaskBudgets from "../TaskBudgets.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import { followUpOwnerRun } from "../CommandPolicy.ts";
import { DispatchModeLimit } from "../DispatchModeLimit.ts";
import * as EventSinkV2 from "../EventSink.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import { needsRemoteStop } from "../remoteDelegatedTask.ts";
import * as ThreadManagementService from "../ThreadManagementService.ts";
import * as Guardrails from "./CoordinationBoardGuardrails.ts";

const COORDINATOR_HANDLE = "coordinator";
const SENDER_HANDLE = "user";
const SYSTEM_HANDLE = "system";
const MESSAGE_PAGE_BUDGET_BYTES = 24 * 1024;
const MAX_MESSAGE_PAGE_SIZE = 50;
const MAX_TITLE_LENGTH = 200;

export interface CoordinationBoardCaller {
  readonly type: "user";
  readonly handle?: string;
  readonly environmentId?: EnvironmentId;
  readonly environmentLabel?: string;
}

export interface CoordinationBoardAgentCaller {
  readonly type: "agent";
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly provider?: string;
  readonly environmentLabel?: string;
  /**
   * The modes the calling agent may act in, from its thread here or the
   * forwarding link's `T3-Mode-Limit`. Wakes stay within it as well as the
   * board ceiling.
   */
  readonly callerLimits?: Guardrails.BoardModes;
}

export type CoordinationBoardActorContext = CoordinationBoardCaller | CoordinationBoardAgentCaller;

export interface CoordinationBoardSetupMemberInput {
  readonly handle: string;
  readonly role?: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly providerInstanceId?: ProviderInstanceId;
  readonly driver?: ProviderDriverKind;
  readonly model?: string;
  readonly environmentLabel?: string;
}

export interface CoordinationBoardSetupInput {
  readonly ownerThreadId: ThreadId;
  readonly callerThreadId?: ThreadId;
  readonly title?: string;
  readonly workItemId?: WorkItemId | null;
  readonly guardrails?: Partial<CoordinationBoardGuardrails>;
  readonly modeCeiling?: CoordinationBoardModeCeiling;
  readonly members?: ReadonlyArray<CoordinationBoardSetupMemberInput>;
  readonly removeHandles?: ReadonlyArray<string>;
}

export interface CoordinationBoardRegisterDelegatedMemberInput extends CoordinationBoardSetupMemberInput {
  readonly ownerThreadId: ThreadId;
}

interface BoardRow {
  readonly board_id: string;
  readonly host_environment_id: string;
  readonly owner_thread_id: string;
  readonly work_item_id: string | null;
  readonly project_id: string;
  readonly title: string;
  readonly status: string;
  readonly last_event_seq: number;
  readonly last_message_seq: number;
  readonly mode_ceiling_json: string;
  readonly guardrails_json: string;
  readonly circuit_state_json: string;
  readonly created_at: string;
  readonly updated_at: string;
}

interface MemberRow {
  readonly board_id: string;
  readonly handle: string;
  readonly role: string | null;
  readonly environment_id: string;
  readonly thread_id: string;
  readonly provider_instance_id: string | null;
  readonly driver: string | null;
  readonly model: string | null;
  readonly last_read_seq: number;
  readonly joined_at: string;
  readonly removed_at: string | null;
  readonly is_owner: number;
  readonly environment_label: string | null;
}

interface EventRow {
  readonly board_id: string;
  readonly event_seq: number;
  readonly event_id: string;
  readonly event_type: string;
  readonly message_seq: number | null;
  readonly payload_json: string;
  readonly created_at: string;
}

interface WakeRow {
  readonly rowid: number;
  readonly wake_id: string;
  readonly board_id: string;
  readonly source_seq: number;
  readonly from_handle: string;
  readonly target_handle: string;
  readonly target_environment_id: string;
  readonly target_thread_id: string;
  readonly effective_mode_limit_json: string;
  readonly sender_thread_json: string | null;
  readonly status: string;
  readonly attempt_count: number;
  readonly next_attempt_at: string;
  readonly last_error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface MessagePayload {
  readonly actorType: "agent" | "user" | "system";
  readonly authorHandle: string;
  readonly authorThreadId: string | null;
  readonly authorEnvironmentId: string | null;
  readonly authorProvider: string | null;
  readonly authorEnvironmentLabel: string | null;
  readonly body: string;
  readonly mentions: ReadonlyArray<string>;
  readonly replyToSeq: number | null;
}

interface SenderThreadRef {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
}

interface BoardInvalidation {
  readonly boardId: string;
  readonly affectedThreadIds: ReadonlyArray<ThreadId>;
}

interface NowInfo {
  readonly iso: string;
  readonly ms: number;
}

interface WakeResolution {
  readonly status: Guardrails.BoardWakeStoredStatus;
  readonly reason?: string;
}

interface StoredWakeModes extends CoordinationBoardModeCeiling {
  readonly humanAuthorized?: boolean;
  readonly relayed?: boolean;
}

interface MemberStatusContext {
  readonly ownerThreadId: string;
  readonly shellCache: Map<string, OrchestrationV2ThreadShell | null>;
  readonly subagentCache: Map<string, ReadonlyArray<OrchestrationV2Subagent> | null>;
}

const BOARD_STATUS_EVENT_TYPES: ReadonlyArray<OrchestrationV2DomainEvent["type"]> = [
  "thread.created",
  "run.created",
  "run.updated",
  "run-attempt.created",
  "run-attempt.updated",
  "subagent.updated",
  "runtime-request.updated",
  "provider-session.detached",
];

const isBoardError = Schema.is(CoordinationBoardError);
const decodeGuardrailsOption = Schema.decodeUnknownOption(CoordinationBoardGuardrails);
const decodePostMessageResultOption = Schema.decodeUnknownOption(
  CoordinationBoardPostMessageResult,
);
const encodeJson = (value: unknown): string => JSON.stringify(value);

const parseJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

const parseStatus = (raw: string): CoordinationBoardStatus =>
  raw === "paused" ? "paused" : raw === "closed" ? "closed" : "active";

const parseWakeStatus = (raw: string): CoordinationBoardWakeStatus => {
  switch (raw) {
    case "pending":
      return "queued";
    case "dispatched":
    case "skipped_already_working":
    case "skipped_not_requested":
    case "blocked_ping_pong":
    case "blocked_rate_limit":
    case "blocked_cooldown":
    case "blocked_permission":
    case "blocked_waiting_for_human":
    case "blocked_offline":
    case "failed":
      return raw;
    default:
      return "failed";
  }
};

const parseStoredWakeStatus = (raw: string): Guardrails.BoardWakeStoredStatus =>
  raw === "pending" ? "pending" : parseWakeStatus(raw);

const parseCircuit = (json: string): Guardrails.StoredCircuitState => {
  const parsed = parseJson(json);
  if (typeof parsed !== "object" || parsed === null) return Guardrails.CLOSED_CIRCUIT;
  const record = parsed as Record<string, unknown>;
  const status = record.status === "open" ? "open" : "closed";
  const trippedAt = typeof record.trippedAt === "string" ? record.trippedAt : null;
  const trippedReason = typeof record.trippedReason === "string" ? record.trippedReason : null;
  const pair = Array.isArray(record.trippedPair) ? record.trippedPair : null;
  const trippedPair =
    pair !== null && pair.length === 2 && typeof pair[0] === "string" && typeof pair[1] === "string"
      ? ([pair[0], pair[1]] as const)
      : null;
  return { status, trippedAt, trippedReason, trippedPair };
};

const parseGuardrails = (json: string): CoordinationBoardGuardrails => {
  const decoded = decodeGuardrailsOption(parseJson(json));
  return Option.isSome(decoded) ? decoded.value : Guardrails.normalizeGuardrails();
};

const parseModeCeiling = (json: string): CoordinationBoardModeCeiling => {
  const parsed = parseJson(json);
  if (typeof parsed === "object" && parsed !== null) {
    const record = parsed as Record<string, unknown>;
    if (
      (record.runtimeMode === "approval-required" ||
        record.runtimeMode === "auto-accept-edits" ||
        record.runtimeMode === "auto" ||
        record.runtimeMode === "full-access") &&
      (record.interactionMode === "plan" || record.interactionMode === "default")
    ) {
      return {
        runtimeMode: record.runtimeMode,
        interactionMode: record.interactionMode,
      };
    }
  }
  return { runtimeMode: "approval-required", interactionMode: "plan" };
};

const parseStoredWakeModes = (
  json: string,
): {
  readonly modes: CoordinationBoardModeCeiling;
  readonly humanAuthorized: boolean;
  readonly relayed: boolean;
} => {
  const parsed = parseJson(json);
  const record =
    typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
  return {
    modes: parseModeCeiling(json),
    humanAuthorized: record?.humanAuthorized === true,
    relayed: record?.relayed === true,
  };
};

const parseMessagePayload = (json: string): MessagePayload | null => {
  const parsed = parseJson(json);
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  const actorType =
    record.actorType === "user" || record.actorType === "system" ? record.actorType : "agent";
  return {
    actorType,
    authorHandle: typeof record.authorHandle === "string" ? record.authorHandle : "unknown",
    authorThreadId: typeof record.authorThreadId === "string" ? record.authorThreadId : null,
    authorEnvironmentId:
      typeof record.authorEnvironmentId === "string" ? record.authorEnvironmentId : null,
    authorProvider: typeof record.authorProvider === "string" ? record.authorProvider : null,
    authorEnvironmentLabel:
      typeof record.authorEnvironmentLabel === "string" ? record.authorEnvironmentLabel : null,
    body: typeof record.body === "string" ? record.body : "",
    mentions: Array.isArray(record.mentions)
      ? record.mentions.filter((value): value is string => typeof value === "string")
      : [],
    replyToSeq: typeof record.replyToSeq === "number" ? record.replyToSeq : null,
  };
};

const parseSenderThread = (json: string | null): SenderThreadRef | null => {
  if (json === null) return null;
  const parsed = parseJson(json);
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.environmentId !== "string" || typeof record.threadId !== "string") {
    return null;
  }
  return {
    environmentId: record.environmentId,
    threadId: record.threadId,
    title: typeof record.title === "string" ? record.title : "Coordination board",
  };
};

const parseIsoMs = (iso: string): number => {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
};

const isoNow = DateTime.now.pipe(
  Effect.map((now): NowInfo => ({
    iso: DateTime.formatIso(now),
    ms: DateTime.toEpochMillis(now),
  })),
);

const messageEventBySeq = (events: ReadonlyArray<EventRow>) => {
  const bySeq = new Map<number, EventRow>();
  for (const event of events) {
    if (event.event_type === "message.posted" && event.message_seq !== null) {
      bySeq.set(event.message_seq, event);
    }
  }
  return bySeq;
};

const computeResetEventSeq = (events: ReadonlyArray<EventRow>): number => {
  let reset = 0;
  for (const event of events) {
    if (event.event_type === "circuit.reset") {
      if (event.event_seq > reset) reset = event.event_seq;
      continue;
    }
    if (event.event_type === "message.posted") {
      const payload = parseMessagePayload(event.payload_json);
      if (payload?.actorType === "user" && event.event_seq > reset) {
        reset = event.event_seq;
      }
    }
  }
  return reset;
};

const buildHistory = (
  events: ReadonlyArray<EventRow>,
  wakes: ReadonlyArray<WakeRow>,
): ReadonlyArray<Guardrails.WakeHistoryEntry> => {
  const eventsBySeq = messageEventBySeq(events);
  return wakes.map((wake, index) => {
    const sourceEvent = eventsBySeq.get(wake.source_seq);
    const payload =
      sourceEvent === undefined ? null : parseMessagePayload(sourceEvent.payload_json);
    const storedModes = parseStoredWakeModes(wake.effective_mode_limit_json);
    const actorType =
      wake.from_handle === SYSTEM_HANDLE
        ? "system"
        : storedModes.humanAuthorized || wake.from_handle === SENDER_HANDLE
          ? "user"
          : (payload?.actorType ?? "agent");
    return {
      fromHandle: wake.from_handle,
      toHandle: wake.target_handle,
      sourceEventSeq: sourceEvent?.event_seq ?? 0,
      sequence: index,
      atMs: parseIsoMs(wake.created_at),
      status: parseStoredWakeStatus(wake.status),
      actorType,
    };
  });
};

const wakeOutcomeOfRow = (row: WakeRow): CoordinationBoardWakeOutcome => ({
  handle: BoardMemberHandle.make(row.target_handle),
  targetEnvironmentId: EnvironmentId.make(row.target_environment_id),
  targetThreadId: ThreadId.make(row.target_thread_id),
  status: parseWakeStatus(row.status),
  ...(row.last_error === null ? {} : { reason: row.last_error }),
});

const buildMessage = (
  event: EventRow,
  payload: MessagePayload,
  wakes: ReadonlyArray<WakeRow>,
): CoordinationBoardMessage | null => {
  if (event.message_seq === null) return null;
  return {
    seq: event.message_seq,
    eventSeq: event.event_seq,
    eventId: BoardEventId.make(event.event_id),
    actorType: payload.actorType,
    authorHandle: payload.authorHandle,
    authorThreadId: payload.authorThreadId === null ? null : ThreadId.make(payload.authorThreadId),
    authorEnvironmentId:
      payload.authorEnvironmentId === null ? null : EnvironmentId.make(payload.authorEnvironmentId),
    authorProvider: payload.authorProvider,
    ...(payload.authorEnvironmentLabel === null
      ? {}
      : { authorEnvironmentLabel: payload.authorEnvironmentLabel }),
    body: payload.body,
    mentions: payload.mentions,
    replyToSeq: payload.replyToSeq,
    wakes: wakes.map(wakeOutcomeOfRow),
    occurredAt: event.created_at,
  };
};

const ACTIVE_SHELL_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

const isShellActive = (shell: OrchestrationV2ThreadShell): boolean =>
  shell.activeRunId !== null || ACTIVE_SHELL_STATUSES.has(shell.status);

const truncateSummary = (value: string): string => {
  const chars = Array.from(value);
  return chars.length <= 280 ? value : chars.slice(0, 280).join("");
};

export class CoordinationBoardService extends Context.Service<
  CoordinationBoardService,
  {
    readonly setupBoard: (
      input: CoordinationBoardSetupInput,
    ) => Effect.Effect<CoordinationBoard, CoordinationBoardError>;
    readonly setupBoardForDelegation: (input: {
      readonly ownerThreadId: ThreadId;
      readonly handle: string;
      readonly allowExistingHandle: boolean;
    }) => Effect.Effect<
      { readonly board: CoordinationBoard; readonly created: boolean },
      CoordinationBoardError
    >;
    readonly releaseDelegationPreparation: (
      boardId: BoardId,
      options?: { readonly discardIfEmpty?: boolean },
    ) => Effect.Effect<void, CoordinationBoardError>;
    readonly registerDelegatedMember: (
      input: CoordinationBoardRegisterDelegatedMemberInput,
    ) => Effect.Effect<CoordinationBoard, CoordinationBoardError>;
    readonly postMessage: (
      input: CoordinationBoardPostMessageInput,
      caller: CoordinationBoardActorContext,
    ) => Effect.Effect<CoordinationBoardPostMessageResult, CoordinationBoardError>;
    readonly readBoard: (
      input: CoordinationBoardReadInput,
      caller: CoordinationBoardActorContext,
    ) => Effect.Effect<CoordinationBoardReadResult, CoordinationBoardError>;
    readonly getBoardForThread: (
      threadId: ThreadId,
    ) => Effect.Effect<{ readonly board: CoordinationBoard | null }, CoordinationBoardError>;
    readonly subscribeThread: (
      threadId: ThreadId,
    ) => Stream.Stream<CoordinationBoardStreamItem, CoordinationBoardError>;
    readonly controlBoard: (
      input: CoordinationBoardControlInput,
    ) => Effect.Effect<CoordinationBoard, CoordinationBoardError>;
    readonly relayBlockedWake: (
      input: CoordinationBoardRelayWakeInput,
    ) => Effect.Effect<CoordinationBoardRelayWakeResult, CoordinationBoardError>;
    readonly drainWakes: () => Effect.Effect<void, CoordinationBoardError>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/orchestration-v2/board/CoordinationBoardService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const peerLinksOption = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const budgets = Option.getOrUndefined(yield* Effect.serviceOption(TaskBudgets.TaskBudgets));
  const remote = Option.getOrUndefined(
    yield* Effect.serviceOption(RemoteDelegation.RemoteDelegation),
  );
  const peerMcpOption = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
  const eventSinkOption = yield* Effect.serviceOption(EventSinkV2.EventSinkV2);
  const hostEnvironmentId = yield* environment.getEnvironmentId;
  const hostLabel = (yield* environment.getDescriptor).label;
  const encoder = new TextEncoder();
  const boardLocks = yield* KeyedLock.make<string>();
  const invalidationPubSub = yield* PubSub.unbounded<BoardInvalidation>();
  const wakeSignal = yield* Queue.sliding<string>(1);
  const inFlightWakes = new Map<string, symbol>();
  const activeDelegationPrepCounts = new Map<BoardId, number>();
  // Boards created by setupBoardForDelegation that are still empty and unclaimed.
  const delegationCreatedBoards = new Set<BoardId>();

  const uuid = random.uuidV4().pipe(Effect.orDie);

  const mapError = (operation: string) => (error: unknown) =>
    isBoardError(error)
      ? Effect.fail(error)
      : Effect.logWarning(`CoordinationBoardService.${operation} failed`, { cause: error }).pipe(
          Effect.andThen(
            Effect.fail(
              new CoordinationBoardError({
                code: "persistence",
                message: `Coordination board ${operation} failed.`,
              }),
            ),
          ),
        );

  const fail = (code: CoordinationBoardError["code"], message: string) =>
    new CoordinationBoardError({ code, message });

  const environmentLabelFor = (environmentId: string): Effect.Effect<string | undefined> => {
    if (environmentId === hostEnvironmentId) return Effect.succeed(hostLabel);
    if (Option.isNone(peerLinksOption))
      return Effect.void.pipe(Effect.as<string | undefined>(undefined));
    return peerLinksOption.value.get(EnvironmentId.make(environmentId)).pipe(
      Effect.map((link) => (Option.isSome(link) ? link.value.label : undefined)),
      Effect.orElseSucceed(() => undefined),
    );
  };

  const findBoardRowById = Effect.fnUntraced(function* (boardId: string) {
    const rows = yield* sql<BoardRow>`
      SELECT
        board_id, host_environment_id, owner_thread_id, work_item_id, project_id, title, status,
        last_event_seq, last_message_seq, mode_ceiling_json, guardrails_json, circuit_state_json,
        created_at, updated_at
      FROM coordination_boards
      WHERE board_id = ${boardId}
    `;
    return rows[0] ?? null;
  });

  const findActiveBoardByOwner = Effect.fnUntraced(function* (ownerThreadId: string) {
    const rows = yield* sql<BoardRow>`
      SELECT
        board_id, host_environment_id, owner_thread_id, work_item_id, project_id, title, status,
        last_event_seq, last_message_seq, mode_ceiling_json, guardrails_json, circuit_state_json,
        created_at, updated_at
      FROM coordination_boards
      WHERE owner_thread_id = ${ownerThreadId} AND status <> 'closed'
      ORDER BY updated_at DESC
      LIMIT 1
    `;
    return rows[0] ?? null;
  });

  const findBoardRowForThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const rows = yield* sql<BoardRow>`
      SELECT
        b.board_id, b.host_environment_id, b.owner_thread_id, b.work_item_id, b.project_id,
        b.title, b.status, b.last_event_seq, b.last_message_seq, b.mode_ceiling_json,
        b.guardrails_json, b.circuit_state_json, b.created_at, b.updated_at
      FROM coordination_boards AS b
      JOIN (
        SELECT board_id FROM coordination_boards WHERE owner_thread_id = ${threadId}
        UNION
        SELECT board_id FROM coordination_board_members
        WHERE environment_id = ${hostEnvironmentId}
          AND thread_id = ${threadId}
          AND removed_at IS NULL
      ) AS candidates ON candidates.board_id = b.board_id
      ORDER BY CASE WHEN b.status = 'closed' THEN 1 ELSE 0 END, b.updated_at DESC
      LIMIT 1
    `;
    return rows[0] ?? null;
  });

  const loadMembers = Effect.fnUntraced(function* (boardId: string) {
    return yield* sql<MemberRow>`
      SELECT
        board_id, handle, role, environment_id, thread_id, provider_instance_id, driver, model,
        last_read_seq, joined_at, removed_at, is_owner, environment_label
      FROM coordination_board_members
      WHERE board_id = ${boardId}
      ORDER BY is_owner DESC, joined_at ASC, handle ASC
    `;
  });

  const loadEvents = Effect.fnUntraced(function* (boardId: string) {
    return yield* sql<EventRow>`
      SELECT board_id, event_seq, event_id, event_type, message_seq, payload_json, created_at
      FROM coordination_board_events
      WHERE board_id = ${boardId}
      ORDER BY event_seq ASC
    `;
  });

  const loadWakes = Effect.fnUntraced(function* (boardId: string) {
    return yield* sql<WakeRow>`
      SELECT
        rowid AS rowid, wake_id, board_id, source_seq, from_handle, target_handle,
        target_environment_id, target_thread_id, effective_mode_limit_json, sender_thread_json,
        status, attempt_count, next_attempt_at, last_error, created_at, updated_at
      FROM coordination_board_wake_outbox
      WHERE board_id = ${boardId}
      ORDER BY rowid ASC
    `;
  });

  const loadMessagePayload = Effect.fnUntraced(function* (boardId: string, seq: number) {
    const rows = yield* sql<EventRow>`
      SELECT board_id, event_seq, event_id, event_type, message_seq, payload_json, created_at
      FROM coordination_board_events
      WHERE board_id = ${boardId} AND event_type = 'message.posted' AND message_seq = ${seq}
      LIMIT 1
    `;
    const row = rows[0];
    return row === undefined ? null : parseMessagePayload(row.payload_json);
  });

  const loadMessageEventBySeq = Effect.fnUntraced(function* (boardId: string, seq: number) {
    const rows = yield* sql<EventRow>`
      SELECT board_id, event_seq, event_id, event_type, message_seq, payload_json, created_at
      FROM coordination_board_events
      WHERE board_id = ${boardId} AND event_type = 'message.posted' AND message_seq = ${seq}
      LIMIT 1
    `;
    return rows[0] ?? null;
  });

  const insertEvent = (
    boardId: string,
    eventSeq: number,
    eventId: BoardEventId,
    eventType: string,
    messageSeq: number | null,
    payload: unknown,
    createdAt: string,
  ) =>
    sql`
      INSERT INTO coordination_board_events
        (board_id, event_seq, event_id, event_type, message_seq, payload_json, created_at)
      VALUES
        (${boardId}, ${eventSeq}, ${eventId}, ${eventType}, ${messageSeq}, ${encodeJson(payload)}, ${createdAt})
    `;

  const updateBoardRow = (row: BoardRow) =>
    sql`
      UPDATE coordination_boards
      SET host_environment_id = ${row.host_environment_id},
          owner_thread_id = ${row.owner_thread_id},
          work_item_id = ${row.work_item_id},
          project_id = ${row.project_id},
          title = ${row.title},
          status = ${row.status},
          last_event_seq = ${row.last_event_seq},
          last_message_seq = ${row.last_message_seq},
          mode_ceiling_json = ${row.mode_ceiling_json},
          guardrails_json = ${row.guardrails_json},
          circuit_state_json = ${row.circuit_state_json},
          created_at = ${row.created_at},
          updated_at = ${row.updated_at}
      WHERE board_id = ${row.board_id}
    `;

  const insertMember = (row: MemberRow) =>
    sql`
      INSERT INTO coordination_board_members
        (board_id, handle, role, environment_id, thread_id, provider_instance_id, driver, model,
         last_read_seq, joined_at, removed_at, is_owner, environment_label)
      VALUES
        (${row.board_id}, ${row.handle}, ${row.role}, ${row.environment_id}, ${row.thread_id},
         ${row.provider_instance_id}, ${row.driver}, ${row.model}, ${row.last_read_seq},
         ${row.joined_at}, ${row.removed_at}, ${row.is_owner}, ${row.environment_label})
    `;

  const updateMember = (row: MemberRow) =>
    sql`
      UPDATE coordination_board_members
      SET role = ${row.role},
          environment_id = ${row.environment_id},
          thread_id = ${row.thread_id},
          provider_instance_id = ${row.provider_instance_id},
          driver = ${row.driver},
          model = ${row.model},
          last_read_seq = ${row.last_read_seq},
          joined_at = ${row.joined_at},
          removed_at = ${row.removed_at},
          is_owner = ${row.is_owner},
          environment_label = ${row.environment_label}
      WHERE board_id = ${row.board_id} AND handle = ${row.handle}
    `;

  const insertWake = (row: Omit<WakeRow, "rowid">) =>
    sql`
      INSERT INTO coordination_board_wake_outbox
        (wake_id, board_id, source_seq, from_handle, target_handle, target_environment_id,
         target_thread_id, effective_mode_limit_json, sender_thread_json, status, attempt_count,
         next_attempt_at, last_error, created_at, updated_at)
      VALUES
        (${row.wake_id}, ${row.board_id}, ${row.source_seq}, ${row.from_handle}, ${row.target_handle},
         ${row.target_environment_id}, ${row.target_thread_id}, ${row.effective_mode_limit_json},
         ${row.sender_thread_json}, ${row.status}, ${row.attempt_count}, ${row.next_attempt_at},
         ${row.last_error}, ${row.created_at}, ${row.updated_at})
    `;

  const activeThreadIdsForBoard = Effect.fnUntraced(function* (boardId: string) {
    const rows = yield* sql<{ readonly thread_id: string }>`
      SELECT DISTINCT thread_id FROM coordination_board_members
      WHERE board_id = ${boardId}
        AND environment_id = ${hostEnvironmentId}
        AND removed_at IS NULL
    `;
    return rows.map((row) => ThreadId.make(row.thread_id));
  });

  const publishBoardChange = Effect.fnUntraced(function* (
    boardId: string,
    extraAffectedThreadIds: ReadonlyArray<ThreadId> = [],
  ) {
    const activeThreadIds = yield* activeThreadIdsForBoard(boardId);
    const affectedThreadIds = Array.from(new Set([...activeThreadIds, ...extraAffectedThreadIds]));
    yield* PubSub.publish(invalidationPubSub, {
      boardId,
      affectedThreadIds,
    }).pipe(Effect.asVoid);
  });

  const findActiveMember = Effect.fnUntraced(function* (
    boardId: string,
    environmentId: string,
    threadId: string,
  ) {
    const rows = yield* sql<MemberRow>`
      SELECT
        board_id, handle, role, environment_id, thread_id, provider_instance_id, driver, model,
        last_read_seq, joined_at, removed_at, is_owner, environment_label
      FROM coordination_board_members
      WHERE board_id = ${boardId}
        AND environment_id = ${environmentId}
        AND thread_id = ${threadId}
        AND removed_at IS NULL
      LIMIT 1
    `;
    return rows[0] ?? null;
  });

  const makeStatusContext = (ownerThreadId: string): MemberStatusContext => ({
    ownerThreadId,
    shellCache: new Map<string, OrchestrationV2ThreadShell | null>(),
    subagentCache: new Map<string, ReadonlyArray<OrchestrationV2Subagent> | null>(),
  });

  const resolveRemoteMemberStatus = Effect.fnUntraced(function* (
    member: MemberRow,
    context: MemberStatusContext,
  ): Effect.fn.Return<CoordinationBoardMember["status"]> {
    let subagents = context.subagentCache.get(context.ownerThreadId);
    if (subagents === undefined) {
      const records = yield* projections
        .getThreadRecords(ThreadId.make(context.ownerThreadId), ["subagents"])
        .pipe(Effect.orElseSucceed(() => null));
      subagents = records === null ? null : records.subagents;
      context.subagentCache.set(context.ownerThreadId, subagents);
    }
    if (subagents !== null) {
      const matching = subagents.filter(
        (subagent) =>
          subagent.remoteChild?.environmentId === member.environment_id &&
          subagent.remoteChild.threadId === member.thread_id,
      );
      if (matching.length > 0) {
        const latest = matching.reduce((best, candidate) =>
          DateTime.toEpochMillis(candidate.updatedAt) >= DateTime.toEpochMillis(best.updatedAt)
            ? candidate
            : best,
        );
        switch (latest.status) {
          case "running":
          case "pending":
            return "working";
          case "waiting":
          case "idle":
            return "waiting";
          case "completed":
          case "failed":
          case "cancelled":
          case "interrupted":
            return "completed";
        }
      }
    }
    if (Option.isNone(peerLinksOption)) return "offline";
    const link = yield* peerLinksOption.value
      .get(EnvironmentId.make(member.environment_id))
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(link)) return "offline";
    const now = yield* DateTime.now;
    const expiresAt = link.value.expiresAt as DateTime.Utc | undefined;
    if (
      expiresAt === undefined ||
      !DateTime.isDateTime(expiresAt) ||
      DateTime.isLessThanOrEqualTo(expiresAt, now)
    ) {
      return "offline";
    }
    if (link.value.lastError !== null) return "offline";
    return "waiting";
  });

  const resolveMemberStatus = Effect.fnUntraced(function* (
    member: MemberRow,
    context: MemberStatusContext,
  ): Effect.fn.Return<CoordinationBoardMember["status"]> {
    if (member.removed_at !== null) return "offline";
    if (member.environment_id !== hostEnvironmentId) {
      return yield* resolveRemoteMemberStatus(member, context);
    }
    let shell = context.shellCache.get(member.thread_id);
    if (shell === undefined) {
      shell = yield* projections
        .getThreadShell(ThreadId.make(member.thread_id))
        .pipe(Effect.orElseSucceed(() => null));
      context.shellCache.set(member.thread_id, shell);
    }
    if (shell === null || shell.deletedAt !== null) return "offline";
    if (shell.pendingRuntimeRequest !== null) return "blocked_approval";
    if (shell.status === "running" || shell.status === "preparing" || shell.status === "starting") {
      return "working";
    }
    if (shell.status === "queued" || shell.status === "waiting") return "waiting";
    if (shell.status === "completed") return "completed";
    if (shell.status === "idle") {
      if (shell.archivedAt !== null || shell.settledAt !== null) return "completed";
      if (shell.latestRunId !== null && shell.latestRunCompletedAt != null) return "completed";
      return "waiting";
    }
    return shell.latestRunCompletedAt != null ? "completed" : "waiting";
  });

  const buildMember = Effect.fnUntraced(function* (
    row: MemberRow,
    context: MemberStatusContext,
  ): Effect.fn.Return<CoordinationBoardMember> {
    const status = yield* resolveMemberStatus(row, context);
    const label = row.environment_label ?? (yield* environmentLabelFor(row.environment_id));
    return {
      handle: BoardMemberHandle.make(row.handle),
      ...(row.role === null ? {} : { role: row.role }),
      environmentId: EnvironmentId.make(row.environment_id),
      threadId: ThreadId.make(row.thread_id),
      ...(row.provider_instance_id === null
        ? {}
        : { providerInstanceId: ProviderInstanceId.make(row.provider_instance_id) }),
      ...(row.driver === null ? {} : { driver: ProviderDriverKind.make(row.driver) }),
      ...(row.model === null ? {} : { model: row.model }),
      status,
      lastReadSeq: row.last_read_seq,
      joinedAt: row.joined_at,
      removedAt: row.removed_at,
      isOwner: row.is_owner === 1,
      ...(label === undefined ? {} : { environmentLabel: label }),
    };
  });

  const buildMembers = Effect.fnUntraced(function* (boardId: string, ownerThreadId: string) {
    const rows = yield* loadMembers(boardId);
    const context = makeStatusContext(ownerThreadId);
    return yield* Effect.forEach(rows, (row) => buildMember(row, context));
  });

  const buildMessages = (
    events: ReadonlyArray<EventRow>,
    wakes: ReadonlyArray<WakeRow>,
  ): ReadonlyArray<CoordinationBoardMessage> => {
    const wakesBySeq = new Map<number, Array<WakeRow>>();
    for (const wake of wakes) {
      const list = wakesBySeq.get(wake.source_seq);
      if (list === undefined) wakesBySeq.set(wake.source_seq, [wake]);
      else list.push(wake);
    }
    const messages: Array<CoordinationBoardMessage> = [];
    for (const event of events) {
      if (event.event_type !== "message.posted" || event.message_seq === null) continue;
      const payload = parseMessagePayload(event.payload_json);
      if (payload === null) continue;
      const message = buildMessage(event, payload, wakesBySeq.get(event.message_seq) ?? []);
      if (message !== null) messages.push(message);
    }
    return messages.sort((left, right) => left.seq - right.seq);
  };

  const boundInlineMessages = (
    messages: ReadonlyArray<CoordinationBoardMessage>,
  ): ReadonlyArray<CoordinationBoardMessage> => {
    const tail = messages.slice(-MAX_MESSAGE_PAGE_SIZE);
    const selected: Array<CoordinationBoardMessage> = [];
    let bytes = 0;
    for (let index = tail.length - 1; index >= 0; index -= 1) {
      const message = tail[index]!;
      const size = encoder.encode(encodeJson(message)).byteLength;
      if (selected.length > 0 && bytes + size > MESSAGE_PAGE_BUDGET_BYTES) break;
      selected.push(message);
      bytes += size;
    }
    return selected.reverse();
  };

  const buildBoard = Effect.fnUntraced(function* (row: BoardRow, nowMs: number) {
    const members = yield* buildMembers(row.board_id, row.owner_thread_id);
    const events = yield* loadEvents(row.board_id);
    const wakes = yield* loadWakes(row.board_id);
    const messages = boundInlineMessages(buildMessages(events, wakes));
    const history = buildHistory(events, wakes);
    const resetEventSeq = computeResetEventSeq(events);
    const guardrails = parseGuardrails(row.guardrails_json);
    const circuitState = Guardrails.computeCircuitState({
      stored: parseCircuit(row.circuit_state_json),
      guardrails,
      history,
      nowMs,
      resetEventSeq,
    });
    const board: CoordinationBoard = {
      boardId: BoardId.make(row.board_id),
      hostEnvironmentId: EnvironmentId.make(row.host_environment_id),
      ownerThreadId: ThreadId.make(row.owner_thread_id),
      workItemId: row.work_item_id === null ? null : WorkItemId.make(row.work_item_id),
      projectId: ProjectId.make(row.project_id),
      title: TrimmedNonEmptyString.make(row.title),
      status: parseStatus(row.status),
      lastEventSeq: row.last_event_seq,
      lastMessageSeq: row.last_message_seq,
      modeCeiling: parseModeCeiling(row.mode_ceiling_json),
      guardrails,
      circuitState,
      members,
      messages,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    return board;
  });

  const withBoardLockImpl = Effect.fnUntraced(function* <A, E>(
    boardId: string,
    effect: Effect.Effect<A, E | CoordinationBoardError>,
  ) {
    const initial = yield* findBoardRowById(boardId);
    if (initial === null) {
      return yield* fail("not_found", "Coordination board was not found.");
    }
    return yield* boardLocks.withLock(`owner:${initial.owner_thread_id}`, effect);
  });
  const withBoardLock = <A, E>(
    boardId: string,
    effect: Effect.Effect<A, E | CoordinationBoardError>,
  ): Effect.Effect<A, CoordinationBoardError> =>
    withBoardLockImpl(boardId, effect).pipe(Effect.catch(mapError("lockBoard")));

  const parseMemberHandle = (
    raw: string,
  ):
    | { readonly ok: true; readonly handle: string }
    | { readonly ok: false; readonly error: CoordinationBoardError } => {
    const validation = Guardrails.validateMentions([raw], 1);
    if (!validation.ok) {
      return {
        ok: false,
        error: fail(validation.code, validation.message),
      };
    }
    const handle = validation.handles[0]!;
    if (isBoardReservedActorHandle(handle)) {
      return {
        ok: false,
        error: fail(
          "invalid_request",
          `"${handle}" is reserved for board messages and cannot be a member handle.`,
        ),
      };
    }
    return { ok: true, handle };
  };

  const resolveOwnerShell = (ownerThreadId: ThreadId) =>
    projections
      .getThreadShell(ownerThreadId)
      .pipe(
        Effect.map((shell) =>
          shell === null || shell.deletedAt !== null
            ? fail("not_found", "The owner thread for this coordination board was not found.")
            : shell,
        ),
      );

  /** A member thread may post or read with its boardId omitted when exactly one active board owns it. */
  const resolveBoardId = Effect.fnUntraced(function* (
    inputBoardId: BoardId | undefined,
    caller: CoordinationBoardActorContext,
  ): Effect.fn.Return<BoardId, CoordinationBoardError> {
    if (inputBoardId !== undefined) return inputBoardId;
    if (caller.type !== "agent") {
      return yield* fail(
        "invalid_request",
        "boardId is required when the caller is not a member thread.",
      );
    }
    const rows = yield* sql<{ readonly board_id: string }>`
      SELECT DISTINCT b.board_id AS board_id
      FROM coordination_boards AS b
      JOIN coordination_board_members AS m ON m.board_id = b.board_id
      WHERE m.environment_id = ${caller.environmentId}
        AND m.thread_id = ${caller.threadId}
        AND m.removed_at IS NULL
        AND b.status <> 'closed'
      ORDER BY b.board_id ASC
    `.pipe(Effect.catch(mapError("resolveBoardId")));
    if (rows.length === 0) {
      return yield* fail(
        "invalid_request",
        "This thread is not an active member of any coordination board. Pass boardId, or have the coordinator register it with board_setup.",
      );
    }
    if (rows.length > 1) {
      return yield* fail(
        "invalid_request",
        `This thread belongs to multiple active coordination boards (${rows.map((row) => row.board_id).join(", ")}). Pass boardId.`,
      );
    }
    return BoardId.make(rows[0]!.board_id);
  });

  const setupBoardUnlocked = Effect.fnUntraced(function* (input: CoordinationBoardSetupInput) {
    const now = yield* isoNow;
    const ownerShell = yield* resolveOwnerShell(input.ownerThreadId);
    if (isBoardError(ownerShell)) {
      return yield* ownerShell;
    }
    const existing = yield* findActiveBoardByOwner(input.ownerThreadId);
    if (existing === null) {
      const memberBoards = yield* sql<{ readonly board_id: string }>`
              SELECT b.board_id AS board_id
              FROM coordination_board_members AS m
              JOIN coordination_boards AS b ON b.board_id = m.board_id
              WHERE m.environment_id = ${hostEnvironmentId}
                AND m.thread_id = ${input.ownerThreadId}
                AND m.removed_at IS NULL
                AND b.status <> 'closed'
              LIMIT 1
            `;
      if (memberBoards[0] !== undefined) {
        return yield* fail(
          "forbidden",
          `Only the coordinator thread may configure board ${memberBoards[0].board_id}; this thread is only a member.`,
        );
      }
    }
    const title =
      input.title === undefined ? (existing?.title ?? "Coordination board") : input.title.trim();
    if (title.length === 0 || title.length > MAX_TITLE_LENGTH) {
      return yield* fail(
        "invalid_request",
        `Board title must be 1-${MAX_TITLE_LENGTH} characters.`,
      );
    }
    const existingGuardrails =
      existing === null ? undefined : parseGuardrails(existing.guardrails_json);
    const guardrails = Guardrails.normalizeGuardrails({
      ...existingGuardrails,
      ...input.guardrails,
    });
    const modeCeiling: CoordinationBoardModeCeiling =
      input.modeCeiling ??
      (existing === null
        ? {
            runtimeMode: ownerShell.runtimeMode,
            interactionMode: ownerShell.interactionMode,
          }
        : parseModeCeiling(existing.mode_ceiling_json));
    const workItemId =
      input.workItemId === undefined ? (existing?.work_item_id ?? null) : input.workItemId;

    const preparedMembers: Array<{
      readonly member: CoordinationBoardSetupMemberInput;
      readonly handle: string;
      readonly label: string | undefined;
    }> = [];
    for (const member of input.members ?? []) {
      const parsed = parseMemberHandle(member.handle);
      if (!parsed.ok) return yield* parsed.error;
      if (parsed.handle === COORDINATOR_HANDLE) {
        if (member.environmentId !== hostEnvironmentId || member.threadId !== input.ownerThreadId) {
          return yield* fail("invalid_request", "@coordinator is reserved for the owner thread.");
        }
        continue;
      }
      const label = member.environmentLabel ?? (yield* environmentLabelFor(member.environmentId));
      preparedMembers.push({ member, handle: parsed.handle, label });
    }

    const row = yield* sql.withTransaction(
      Effect.gen(function* () {
        const isCreate = existing === null;
        const removedThreadIds: Array<ThreadId> = [];
        const configChanged =
          existing !== null &&
          (title !== existing.title ||
            encodeJson(guardrails) !== encodeJson(parseGuardrails(existing.guardrails_json)) ||
            encodeJson(modeCeiling) !== encodeJson(parseModeCeiling(existing.mode_ceiling_json)) ||
            workItemId !== existing.work_item_id);
        const boardId = existing?.board_id ?? BoardId.make(`board:${String(yield* uuid)}`);
        let currentRow: BoardRow = existing ?? {
          board_id: boardId,
          host_environment_id: hostEnvironmentId,
          owner_thread_id: input.ownerThreadId,
          work_item_id: workItemId,
          project_id: ownerShell.projectId,
          title,
          status: "active",
          last_event_seq: 0,
          last_message_seq: 0,
          mode_ceiling_json: encodeJson(modeCeiling),
          guardrails_json: encodeJson(guardrails),
          circuit_state_json: encodeJson(Guardrails.CLOSED_CIRCUIT),
          created_at: now.iso,
          updated_at: now.iso,
        };

        if (isCreate) {
          yield* sql`
                  INSERT INTO coordination_boards
                    (board_id, host_environment_id, owner_thread_id, work_item_id, project_id,
                     title, status, last_event_seq, last_message_seq, mode_ceiling_json,
                     guardrails_json, circuit_state_json, created_at, updated_at)
                  VALUES
                    (${currentRow.board_id}, ${currentRow.host_environment_id},
                     ${currentRow.owner_thread_id}, ${currentRow.work_item_id},
                     ${currentRow.project_id}, ${currentRow.title}, ${currentRow.status},
                     ${currentRow.last_event_seq}, ${currentRow.last_message_seq},
                     ${currentRow.mode_ceiling_json}, ${currentRow.guardrails_json},
                     ${currentRow.circuit_state_json}, ${currentRow.created_at},
                     ${currentRow.updated_at})
                `;
        }

        const memberRows: Array<MemberRow> = [...(yield* loadMembers(boardId))];
        const memberByHandle = new Map(memberRows.map((member) => [member.handle, member]));
        const changedHandles: Array<string> = [];
        const removedHandles: Array<string> = [];

        const existingOwner = memberByHandle.get(COORDINATOR_HANDLE);
        const desiredOwner: MemberRow = {
          board_id: boardId,
          handle: COORDINATOR_HANDLE,
          role: existingOwner?.role ?? "coordinator",
          environment_id: hostEnvironmentId,
          thread_id: input.ownerThreadId,
          provider_instance_id: ownerShell.providerInstanceId,
          driver: existingOwner?.driver ?? null,
          model: ownerShell.modelSelection?.model ?? existingOwner?.model ?? null,
          last_read_seq: existingOwner?.last_read_seq ?? 0,
          joined_at: existingOwner?.joined_at ?? now.iso,
          removed_at: null,
          is_owner: 1,
          environment_label: hostLabel,
        };
        if (existingOwner === undefined) {
          const conflict = memberRows.find(
            (member) =>
              member.handle !== COORDINATOR_HANDLE &&
              member.environment_id === hostEnvironmentId &&
              member.thread_id === input.ownerThreadId &&
              member.removed_at === null,
          );
          if (conflict !== undefined) {
            return yield* fail(
              "invalid_request",
              `Owner thread is already registered as @${conflict.handle}.`,
            );
          }
          yield* insertMember(desiredOwner);
          memberByHandle.set(COORDINATOR_HANDLE, desiredOwner);
          memberRows.push(desiredOwner);
          changedHandles.push(COORDINATOR_HANDLE);
        } else {
          const differs =
            existingOwner.role !== desiredOwner.role ||
            existingOwner.environment_id !== desiredOwner.environment_id ||
            existingOwner.thread_id !== desiredOwner.thread_id ||
            existingOwner.provider_instance_id !== desiredOwner.provider_instance_id ||
            existingOwner.model !== desiredOwner.model ||
            existingOwner.removed_at !== null ||
            existingOwner.is_owner !== 1 ||
            existingOwner.environment_label !== desiredOwner.environment_label;
          if (differs) {
            yield* updateMember(desiredOwner);
            memberByHandle.set(COORDINATOR_HANDLE, desiredOwner);
            const ownerIndex = memberRows.findIndex(
              (candidate) => candidate.handle === COORDINATOR_HANDLE,
            );
            if (ownerIndex >= 0) memberRows[ownerIndex] = desiredOwner;
            changedHandles.push(COORDINATOR_HANDLE);
          }
        }

        for (const { member, handle, label } of preparedMembers) {
          const existingMember = memberByHandle.get(handle);
          if (existingMember === undefined) {
            const threadConflict = memberRows.find(
              (candidate) =>
                candidate.handle !== handle &&
                candidate.environment_id === member.environmentId &&
                candidate.thread_id === member.threadId &&
                candidate.removed_at === null,
            );
            if (threadConflict !== undefined) {
              return yield* fail(
                "invalid_request",
                `Thread is already registered as @${threadConflict.handle}.`,
              );
            }
            const desired: MemberRow = {
              board_id: boardId,
              handle,
              role: member.role ?? null,
              environment_id: member.environmentId,
              thread_id: member.threadId,
              provider_instance_id: member.providerInstanceId ?? null,
              driver: member.driver ?? null,
              model: member.model ?? null,
              last_read_seq: 0,
              joined_at: now.iso,
              removed_at: null,
              is_owner: 0,
              environment_label: label ?? null,
            };
            yield* insertMember(desired);
            memberByHandle.set(handle, desired);
            memberRows.push(desired);
            changedHandles.push(handle);
            continue;
          }
          if (
            existingMember.removed_at === null &&
            (existingMember.environment_id !== member.environmentId ||
              existingMember.thread_id !== member.threadId)
          ) {
            return yield* fail(
              "invalid_request",
              `Handle @${handle} is already assigned to another thread.`,
            );
          }
          if (existingMember.removed_at !== null) {
            const threadConflict = memberRows.find(
              (candidate) =>
                candidate.handle !== handle &&
                candidate.environment_id === member.environmentId &&
                candidate.thread_id === member.threadId &&
                candidate.removed_at === null,
            );
            if (threadConflict !== undefined) {
              return yield* fail(
                "invalid_request",
                `Thread is already registered as @${threadConflict.handle}.`,
              );
            }
          }
          const sameThread =
            existingMember.environment_id === member.environmentId &&
            existingMember.thread_id === member.threadId;
          const reregisteredDifferentThread = existingMember.removed_at !== null && !sameThread;
          if (reregisteredDifferentThread && existingMember.environment_id === hostEnvironmentId) {
            removedThreadIds.push(ThreadId.make(existingMember.thread_id));
          }
          const desired: MemberRow = reregisteredDifferentThread
            ? {
                ...existingMember,
                role: member.role ?? null,
                environment_id: member.environmentId,
                thread_id: member.threadId,
                provider_instance_id: member.providerInstanceId ?? null,
                driver: member.driver ?? null,
                model: member.model ?? null,
                last_read_seq: 0,
                joined_at: now.iso,
                removed_at: null,
                environment_label: label ?? null,
              }
            : {
                ...existingMember,
                role: member.role ?? existingMember.role,
                environment_id: member.environmentId,
                thread_id: member.threadId,
                provider_instance_id:
                  member.providerInstanceId ?? existingMember.provider_instance_id,
                driver: member.driver ?? existingMember.driver,
                model: member.model ?? existingMember.model,
                removed_at: null,
                environment_label: label ?? existingMember.environment_label,
              };
          const differs =
            existingMember.role !== desired.role ||
            existingMember.environment_id !== desired.environment_id ||
            existingMember.thread_id !== desired.thread_id ||
            existingMember.provider_instance_id !== desired.provider_instance_id ||
            existingMember.driver !== desired.driver ||
            existingMember.model !== desired.model ||
            existingMember.last_read_seq !== desired.last_read_seq ||
            existingMember.joined_at !== desired.joined_at ||
            existingMember.removed_at !== desired.removed_at ||
            existingMember.environment_label !== desired.environment_label;
          if (differs) {
            yield* updateMember(desired);
            memberByHandle.set(handle, desired);
            const index = memberRows.findIndex((candidate) => candidate.handle === handle);
            if (index >= 0) memberRows[index] = desired;
            changedHandles.push(handle);
          }
        }

        for (const raw of input.removeHandles ?? []) {
          const handle = raw.trim().toLowerCase();
          if (handle === COORDINATOR_HANDLE) {
            return yield* fail("invalid_request", "@coordinator cannot be removed.");
          }
          const existingMember = memberByHandle.get(handle);
          if (existingMember === undefined || existingMember.removed_at !== null) {
            continue;
          }
          const desired: MemberRow = { ...existingMember, removed_at: now.iso };
          yield* updateMember(desired);
          memberByHandle.set(handle, desired);
          removedHandles.push(handle);
          if (existingMember.environment_id === hostEnvironmentId) {
            removedThreadIds.push(ThreadId.make(existingMember.thread_id));
          }
        }

        const changed =
          isCreate || configChanged || changedHandles.length > 0 || removedHandles.length > 0;
        if (!changed) return { row: currentRow, removedThreadIds };

        const nextSeq = currentRow.last_event_seq + 1;
        currentRow = {
          ...currentRow,
          title,
          work_item_id: workItemId,
          mode_ceiling_json: encodeJson(modeCeiling),
          guardrails_json: encodeJson(guardrails),
          last_event_seq: nextSeq,
          updated_at: now.iso,
        };
        yield* updateBoardRow(currentRow);
        yield* insertEvent(
          boardId,
          nextSeq,
          BoardEventId.make(`bev:${String(yield* uuid)}`),
          isCreate ? "board.created" : "board.updated",
          null,
          {
            title,
            ownerThreadId: input.ownerThreadId,
            ...(changedHandles.length === 0 ? {} : { registeredHandles: changedHandles }),
            ...(removedHandles.length === 0 ? {} : { removedHandles }),
          },
          now.iso,
        );
        return { row: currentRow, removedThreadIds };
      }),
    );

    if (preparedMembers.length > 0) {
      delegationCreatedBoards.delete(BoardId.make(row.row.board_id));
    }
    const board = yield* buildBoard(row.row, now.ms);
    yield* publishBoardChange(row.row.board_id, row.removedThreadIds);
    return board;
  });

  const setupBoardInternal = Effect.fn("CoordinationBoardService.setupBoard")(function* (
    input: CoordinationBoardSetupInput,
  ) {
    if (input.callerThreadId !== undefined && input.callerThreadId !== input.ownerThreadId) {
      return yield* fail("forbidden", "Only the owner thread may configure this board.");
    }
    return yield* boardLocks
      .withLock(`owner:${input.ownerThreadId}`, setupBoardUnlocked(input))
      .pipe(Effect.catch(mapError("setupBoard")));
  });

  const setupBoard: CoordinationBoardService["Service"]["setupBoard"] = (input) =>
    setupBoardInternal(input);

  /** Drops one preparation hold; returns how many holds remain on the board. */
  const decrementDelegationPrep = (boardId: BoardId): number => {
    const current = activeDelegationPrepCounts.get(boardId) ?? 0;
    if (current <= 1) {
      activeDelegationPrepCounts.delete(boardId);
      return 0;
    }
    activeDelegationPrepCounts.set(boardId, current - 1);
    return current - 1;
  };

  const releaseDelegationPreparationImpl = Effect.fn(
    "CoordinationBoardService.releaseDelegationPreparation",
  )(function* (boardId: BoardId, options?: { readonly discardIfEmpty?: boolean }) {
    const initial = yield* findBoardRowById(boardId);
    if (initial === null) {
      decrementDelegationPrep(boardId);
      delegationCreatedBoards.delete(boardId);
      return;
    }
    const ownerThreadId = initial.owner_thread_id;
    const deleted = yield* boardLocks.withLock(
      `owner:${ownerThreadId}`,
      Effect.gen(function* () {
        const remaining = yield* Effect.sync(() => decrementDelegationPrep(boardId));
        // A release that explicitly preserves the board must permanently revoke the
        // auto-created discard flag: a later failing call must never delete a board that a
        // live child or pinned route depends on.
        if (options?.discardIfEmpty !== true) {
          delegationCreatedBoards.delete(boardId);
          return false;
        }
        if (remaining !== 0) return false;
        if (!delegationCreatedBoards.has(boardId)) return false;
        const keepBoard = () => {
          delegationCreatedBoards.delete(boardId);
          return false;
        };
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            const row = yield* findBoardRowById(boardId);
            if (row === null) return keepBoard();
            if (row.last_message_seq > 0) return keepBoard();
            const members = yield* loadMembers(boardId);
            const activeMembers = members.filter((member) => member.removed_at === null);
            if (
              activeMembers.length > 1 ||
              activeMembers.some((member) => member.handle !== COORDINATOR_HANDLE)
            ) {
              return keepBoard();
            }
            const wakes = yield* loadWakes(boardId);
            if (wakes.length > 0) return keepBoard();
            const events = yield* loadEvents(boardId);
            if (
              events.some(
                (event) =>
                  event.event_type !== "board.created" && event.event_type !== "board.updated",
              )
            ) {
              return keepBoard();
            }
            yield* sql`DELETE FROM coordination_board_wake_outbox WHERE board_id = ${boardId}`;
            yield* sql`DELETE FROM coordination_board_commands WHERE board_id = ${boardId}`;
            yield* sql`DELETE FROM coordination_board_events WHERE board_id = ${boardId}`;
            yield* sql`DELETE FROM coordination_board_members WHERE board_id = ${boardId}`;
            yield* sql`DELETE FROM coordination_boards WHERE board_id = ${boardId}`;
            delegationCreatedBoards.delete(boardId);
            return true;
          }),
        );
      }),
    );
    if (deleted) {
      yield* publishBoardChange(boardId, [ThreadId.make(ownerThreadId)]);
    }
  });
  const releaseDelegationPreparation: CoordinationBoardService["Service"]["releaseDelegationPreparation"] =
    (boardId, options) =>
      releaseDelegationPreparationImpl(boardId, options).pipe(
        Effect.catch(mapError("releaseDelegationPreparation")),
      );

  const setupBoardForDelegationInternal = Effect.fn(
    "CoordinationBoardService.setupBoardForDelegation",
  )(function* (
    input: Parameters<CoordinationBoardService["Service"]["setupBoardForDelegation"]>[0],
  ) {
    const parsedHandle = parseMemberHandle(input.handle);
    if (!parsedHandle.ok) return yield* parsedHandle.error;
    if (parsedHandle.handle === COORDINATOR_HANDLE) {
      return yield* fail(
        "invalid_request",
        "@coordinator is reserved for the owner thread. Choose a different handle for the delegated child.",
      );
    }
    return yield* boardLocks.withLock(
      `owner:${input.ownerThreadId}`,
      Effect.gen(function* () {
        const existing = yield* findActiveBoardByOwner(input.ownerThreadId);
        if (existing !== null && !input.allowExistingHandle) {
          const members = yield* loadMembers(existing.board_id);
          const conflict = members.find(
            (member) => member.handle === parsedHandle.handle && member.removed_at === null,
          );
          if (conflict !== undefined) {
            return yield* fail(
              "invalid_request",
              `Handle @${parsedHandle.handle} is already registered on this coordination board. Choose a different handle.`,
            );
          }
        }
        const board = yield* setupBoardUnlocked({
          ownerThreadId: input.ownerThreadId,
          callerThreadId: input.ownerThreadId,
        }).pipe(Effect.catch(mapError("setupBoard")));
        activeDelegationPrepCounts.set(
          board.boardId,
          (activeDelegationPrepCounts.get(board.boardId) ?? 0) + 1,
        );
        if (existing === null) delegationCreatedBoards.add(board.boardId);
        return { board, created: existing === null };
      }),
    );
  });
  const setupBoardForDelegation: CoordinationBoardService["Service"]["setupBoardForDelegation"] = (
    input,
  ) =>
    setupBoardForDelegationInternal(input).pipe(Effect.catch(mapError("setupBoardForDelegation")));

  const senderThreadRef = (input: {
    readonly environmentId: string;
    readonly threadId: string;
    readonly title: string;
  }): SenderThreadRef => ({
    environmentId: input.environmentId,
    threadId: input.threadId,
    title: input.title.slice(0, 200),
  });

  const postMessageImpl = Effect.fn("CoordinationBoardService.postMessage")(function* (
    input: CoordinationBoardPostMessageInput,
    caller: CoordinationBoardActorContext,
  ) {
    const boardId = yield* resolveBoardId(input.boardId, caller);
    const initial = yield* findBoardRowById(boardId);
    if (initial === null) {
      return yield* fail("not_found", "Coordination board was not found.");
    }
    return yield* boardLocks
      .withLock(
        `owner:${initial.owner_thread_id}`,
        Effect.gen(function* () {
          const now = yield* isoNow;
          const boardRow = yield* findBoardRowById(boardId);
          if (boardRow === null) {
            return yield* fail("not_found", "Coordination board was not found.");
          }
          const membersBefore = yield* loadMembers(boardRow.board_id);
          const callerMember =
            caller.type === "agent"
              ? (membersBefore.find(
                  (member) =>
                    member.environment_id === caller.environmentId &&
                    member.thread_id === caller.threadId &&
                    member.removed_at === null,
                ) ?? null)
              : null;
          if (caller.type === "agent" && callerMember === null) {
            return yield* fail(
              "forbidden",
              "Only active board members may read or post on this board.",
            );
          }

          if (Guardrails.mentionsBroadcast(input.body)) {
            return yield* fail(
              "broadcast_not_allowed",
              "Broadcast mentions (@all, @everyone, @here) are not allowed on coordination boards.",
            );
          }

          const guardrails = parseGuardrails(boardRow.guardrails_json);
          const mentionValidation = Guardrails.validateMentions(
            input.mentions ?? [],
            guardrails.maxMentionsPerPost,
          );
          if (!mentionValidation.ok) {
            return yield* fail(mentionValidation.code, mentionValidation.message);
          }
          const mentionHandles = mentionValidation.handles;
          const activeMembers = membersBefore.filter((member) => member.removed_at === null);
          const memberByHandle = new Map(activeMembers.map((member) => [member.handle, member]));
          for (const handle of mentionHandles) {
            if (!memberByHandle.has(handle)) {
              return yield* fail("invalid_request", `Unknown board member @${handle}.`);
            }
          }

          const body = input.body.trim();
          const callerIdentity =
            caller.type === "user" ? "user" : `agent:${caller.environmentId}:${caller.threadId}`;
          const digestPayload = encodeJson([
            boardRow.board_id,
            callerIdentity,
            body,
            mentionHandles,
            input.replyToSeq ?? null,
            input.wake ?? true,
          ]);
          const payloadDigest = yield* digest
            .digestHex(Digest.sha256, encoder.encode(digestPayload))
            .pipe(Effect.orDie);

          const commandId =
            input.clientRequestId === undefined
              ? null
              : `post:${boardRow.board_id}:${callerIdentity}:${input.clientRequestId}`;
          if (commandId !== null) {
            const receipts = yield* sql<{
              readonly payload_digest: string;
              readonly result_json: string;
            }>`
            SELECT payload_digest, result_json FROM coordination_board_commands
            WHERE command_id = ${commandId}
          `;
            const receipt = receipts[0];
            if (receipt !== undefined) {
              if (receipt.payload_digest !== payloadDigest) {
                return yield* fail(
                  "invalid_request",
                  "clientRequestId was already used for a different board message.",
                );
              }
              const decoded = decodePostMessageResultOption(parseJson(receipt.result_json));
              if (Option.isNone(decoded)) {
                return yield* fail(
                  "persistence",
                  "Stored coordination board response could not be decoded.",
                );
              }
              return decoded.value;
            }
          }

          if (boardRow.status === "closed") {
            return yield* fail("board_closed", "This coordination board is closed.");
          }
          if (boardRow.last_message_seq >= guardrails.maxMessages) {
            return yield* fail(
              "invalid_request",
              `This board reached its maximum of ${guardrails.maxMessages} messages.`,
            );
          }
          if (input.replyToSeq !== undefined && input.replyToSeq > boardRow.last_message_seq) {
            return yield* fail("invalid_request", "replyToSeq refers to a missing message.");
          }

          const authorMember = caller.type === "agent" ? callerMember : null;
          const authorHandle =
            caller.type === "user"
              ? (caller.handle ?? SENDER_HANDLE)
              : (authorMember?.handle ?? SENDER_HANDLE);
          const authorThreadId = caller.type === "agent" ? caller.threadId : null;
          const authorEnvironmentId =
            caller.type === "agent"
              ? caller.environmentId
              : (caller.environmentId ?? hostEnvironmentId);
          const authorProvider =
            caller.type === "agent"
              ? (caller.provider ??
                authorMember?.driver ??
                authorMember?.provider_instance_id ??
                null)
              : null;
          const authorEnvironmentLabel =
            caller.type === "agent"
              ? (authorMember?.environment_label ??
                caller.environmentLabel ??
                (yield* environmentLabelFor(authorEnvironmentId)) ??
                null)
              : (caller.environmentLabel ?? hostLabel);

          const senderShell =
            caller.type === "agent" && caller.environmentId === hostEnvironmentId
              ? yield* projections
                  .getThreadShell(caller.threadId)
                  .pipe(Effect.orElseSucceed(() => null))
              : null;
          const boardModeCeiling = parseModeCeiling(boardRow.mode_ceiling_json);
          let effectiveMode: CoordinationBoardModeCeiling = boardModeCeiling;
          if (senderShell !== null) {
            effectiveMode = Guardrails.minModeCeiling(
              {
                runtimeMode: senderShell.runtimeMode,
                interactionMode: senderShell.interactionMode,
              },
              effectiveMode,
            );
          }
          if (caller.type === "agent" && caller.callerLimits !== undefined) {
            effectiveMode = Guardrails.minModeCeiling(caller.callerLimits, effectiveMode);
          }
          const senderRef = senderThreadRef({
            environmentId: caller.type === "agent" ? authorEnvironmentId : hostEnvironmentId,
            threadId: caller.type === "agent" ? caller.threadId : boardRow.owner_thread_id,
            title:
              senderShell?.title ?? (caller.type === "agent" ? `@${authorHandle}` : boardRow.title),
          });

          const targetShells = new Map<string, OrchestrationV2ThreadShell | null>();
          for (const handle of mentionHandles) {
            const target = memberByHandle.get(handle);
            if (target === undefined || target.environment_id !== hostEnvironmentId) continue;
            const shell = yield* projections
              .getThreadShell(ThreadId.make(target.thread_id))
              .pipe(Effect.orElseSucceed(() => null));
            targetShells.set(handle, shell);
          }

          const txResult = yield* sql.withTransaction(
            Effect.gen(function* () {
              const freshRow = yield* findBoardRowById(boardRow.board_id);
              if (freshRow === null) {
                return yield* fail("not_found", "Coordination board was not found.");
              }
              const currentStatus = parseStatus(freshRow.status);
              if (currentStatus === "closed") {
                return yield* fail("board_closed", "This coordination board is closed.");
              }
              if (freshRow.last_message_seq >= guardrails.maxMessages) {
                return yield* fail(
                  "invalid_request",
                  `This board reached its maximum of ${guardrails.maxMessages} messages.`,
                );
              }
              if (input.replyToSeq !== undefined && input.replyToSeq > freshRow.last_message_seq) {
                return yield* fail("invalid_request", "replyToSeq refers to a missing message.");
              }

              let nextEventSeq = freshRow.last_event_seq;
              const messageSeq = freshRow.last_message_seq + 1;
              const messageEventId = BoardEventId.make(`bev:${String(yield* uuid)}`);
              const messageEventSeq = nextEventSeq + 1;
              nextEventSeq = messageEventSeq;
              const payload: MessagePayload = {
                actorType: caller.type === "user" ? "user" : "agent",
                authorHandle,
                authorThreadId,
                authorEnvironmentId,
                authorProvider,
                authorEnvironmentLabel,
                body,
                mentions: mentionHandles,
                replyToSeq: input.replyToSeq ?? null,
              };
              yield* insertEvent(
                freshRow.board_id,
                messageEventSeq,
                messageEventId,
                "message.posted",
                messageSeq,
                payload,
                now.iso,
              );

              let storedCircuit = parseCircuit(freshRow.circuit_state_json);
              if (caller.type === "user" && storedCircuit.status === "open") {
                storedCircuit = Guardrails.CLOSED_CIRCUIT;
                const resetId = BoardEventId.make(`bev:${String(yield* uuid)}`);
                const resetSeq = nextEventSeq + 1;
                nextEventSeq = resetSeq;
                yield* insertEvent(
                  freshRow.board_id,
                  resetSeq,
                  resetId,
                  "circuit.reset",
                  null,
                  { reason: "human_message" },
                  now.iso,
                );
              }

              const eventsSoFar = yield* loadEvents(freshRow.board_id);
              const wakesSoFar = yield* loadWakes(freshRow.board_id);
              const historyEntries: Array<Guardrails.WakeHistoryEntry> = [
                ...buildHistory(eventsSoFar, wakesSoFar),
              ];
              let sequence = historyEntries.length;
              const resetEventSeq = computeResetEventSeq(eventsSoFar);
              const wakesForMessage: Array<Omit<WakeRow, "rowid">> = [];
              const wakeOutcomes: Array<CoordinationBoardWakeOutcome> = [];
              let autoWakesEnqueued = 0;

              const recordWake = Effect.fnUntraced(function* (
                target: MemberRow,
                status: Guardrails.BoardWakeStoredStatus,
                reason?: string,
                fromHandle: string = authorHandle,
                effectiveForWake: StoredWakeModes = effectiveMode,
                senderForWake: SenderThreadRef = senderRef,
              ) {
                const wakeRow: Omit<WakeRow, "rowid"> = {
                  wake_id: BoardWakeId.make(`wake:${String(yield* uuid)}`),
                  board_id: freshRow.board_id,
                  source_seq: messageSeq,
                  from_handle: fromHandle,
                  target_handle: target.handle,
                  target_environment_id: target.environment_id,
                  target_thread_id: target.thread_id,
                  effective_mode_limit_json: encodeJson(effectiveForWake),
                  sender_thread_json: encodeJson(senderForWake),
                  status,
                  attempt_count: 0,
                  next_attempt_at: now.iso,
                  last_error: reason ?? null,
                  created_at: now.iso,
                  updated_at: now.iso,
                };
                yield* insertWake(wakeRow);
                wakesForMessage.push(wakeRow);
                historyEntries.push({
                  fromHandle,
                  toHandle: target.handle,
                  sourceEventSeq: messageEventSeq,
                  sequence: sequence++,
                  atMs: now.ms,
                  status,
                  actorType:
                    fromHandle === SYSTEM_HANDLE
                      ? "system"
                      : effectiveForWake.humanAuthorized === true
                        ? "user"
                        : payload.actorType,
                });
                wakeOutcomes.push({
                  handle: BoardMemberHandle.make(target.handle),
                  targetEnvironmentId: EnvironmentId.make(target.environment_id),
                  targetThreadId: ThreadId.make(target.thread_id),
                  status: parseWakeStatus(status),
                  ...(reason === undefined ? {} : { reason }),
                });
              });

              const enqueueEscalation = Effect.gen(function* () {
                const coordinator = activeMembers.find(
                  (member) => member.handle === COORDINATOR_HANDLE,
                );
                if (coordinator === undefined) {
                  yield* Effect.logWarning(
                    "Coordination board circuit tripped without a coordinator member",
                    { boardId: freshRow.board_id },
                  );
                  return;
                }
                const escalationSender = senderThreadRef({
                  environmentId: authorEnvironmentId,
                  threadId: authorThreadId ?? freshRow.owner_thread_id,
                  title:
                    senderShell?.title ??
                    (authorThreadId === null ? freshRow.title : `@${authorHandle}`),
                });
                yield* recordWake(
                  coordinator,
                  "pending",
                  undefined,
                  SYSTEM_HANDLE,
                  { ...boardModeCeiling, humanAuthorized: true },
                  escalationSender,
                );
              });

              const wakeRequested = input.wake !== false && currentStatus === "active";

              for (const handle of mentionHandles) {
                const target = memberByHandle.get(handle);
                if (target === undefined) continue;
                if (caller.type === "agent" && handle === authorHandle) {
                  yield* recordWake(target, "skipped_not_requested", "self_mention");
                  continue;
                }
                if (!wakeRequested) {
                  yield* recordWake(
                    target,
                    "skipped_not_requested",
                    currentStatus === "paused" ? "board_paused" : "wake_not_requested",
                  );
                  continue;
                }
                if (caller.type === "user") {
                  yield* recordWake(target, "pending", undefined, authorHandle, {
                    ...boardModeCeiling,
                    humanAuthorized: true,
                  });
                  continue;
                }
                if (autoWakesEnqueued >= guardrails.maxAutoWakesPerPost) {
                  yield* recordWake(target, "blocked_rate_limit", "max_auto_wakes_per_post");
                  continue;
                }
                const targetShell =
                  target.environment_id === hostEnvironmentId
                    ? (targetShells.get(handle) ?? null)
                    : null;
                const targetAvailable =
                  target.environment_id !== hostEnvironmentId ||
                  (targetShell !== null && targetShell.deletedAt === null);
                const targetModes =
                  targetShell === null
                    ? null
                    : {
                        runtimeMode: targetShell.runtimeMode,
                        interactionMode: targetShell.interactionMode,
                      };
                const decision = Guardrails.evaluateAgentWake({
                  guardrails,
                  history: historyEntries,
                  nowMs: now.ms,
                  resetEventSeq,
                  circuitOpen: storedCircuit.status === "open",
                  trippedReason: storedCircuit.trippedReason,
                  fromHandle: authorHandle,
                  toHandle: handle,
                  effectiveMode,
                  targetModes,
                  targetAvailable,
                });
                if (decision.status === "queued") {
                  yield* recordWake(target, "pending");
                  autoWakesEnqueued += 1;
                  continue;
                }
                if ("trip" in decision && decision.trip !== undefined) {
                  const trip = decision.trip;
                  const trippedPair =
                    trip.pair === null ? null : ([trip.pair[0], trip.pair[1]] as const);
                  storedCircuit = {
                    status: "open",
                    trippedAt: now.iso,
                    trippedReason: trip.reason,
                    trippedPair,
                  };
                  const tripEventId = BoardEventId.make(`bev:${String(yield* uuid)}`);
                  const tripSeq = nextEventSeq + 1;
                  nextEventSeq = tripSeq;
                  yield* insertEvent(
                    freshRow.board_id,
                    tripSeq,
                    tripEventId,
                    "circuit.tripped",
                    null,
                    {
                      reason: trip.reason,
                      pair: trippedPair,
                      pairStreak: trip.pairStreak,
                      autoWakesInWindow: trip.autoWakesInWindow,
                      limits: {
                        maxPairConsecutiveWakes: guardrails.maxPairConsecutiveWakes,
                        maxBoardAutoWakes: guardrails.maxBoardAutoWakes,
                      },
                    },
                    now.iso,
                  );
                  yield* recordWake(target, decision.status, decision.reason);
                  yield* enqueueEscalation;
                  continue;
                }
                yield* recordWake(target, decision.status, decision.reason);
              }

              const finalHistory = historyEntries;
              const finalCircuitState = Guardrails.computeCircuitState({
                stored: storedCircuit,
                guardrails,
                history: finalHistory,
                nowMs: now.ms,
                resetEventSeq,
              });

              const updatedRow: BoardRow = {
                ...freshRow,
                last_event_seq: nextEventSeq,
                last_message_seq: messageSeq,
                circuit_state_json: encodeJson(storedCircuit),
                updated_at: now.iso,
              };
              yield* updateBoardRow(updatedRow);

              if (caller.type === "agent") {
                yield* sql`
                  UPDATE coordination_board_members
                  SET last_read_seq =
                    CASE WHEN last_read_seq < ${messageSeq} THEN ${messageSeq} ELSE last_read_seq END
                  WHERE board_id = ${freshRow.board_id}
                    AND handle = ${authorHandle}
                    AND removed_at IS NULL
                `;
              }

              if (commandId !== null) {
                const result: CoordinationBoardPostMessageResult = {
                  boardId: BoardId.make(freshRow.board_id),
                  seq: messageSeq,
                  postedAt: now.iso,
                  wakes: wakeOutcomes,
                  circuitState: finalCircuitState,
                };
                yield* sql`
                INSERT INTO coordination_board_commands
                  (command_id, board_id, payload_digest, result_json, created_at)
                VALUES
                  (${commandId}, ${freshRow.board_id}, ${payloadDigest},
                   ${encodeJson(result)}, ${now.iso})
              `;
              }

              return {
                boardId: freshRow.board_id,
                seq: messageSeq,
                needsWake: wakesForMessage.some((wake) => wake.status === "pending"),
                result: {
                  boardId: BoardId.make(freshRow.board_id),
                  seq: messageSeq,
                  postedAt: now.iso,
                  wakes: wakeOutcomes,
                  circuitState: finalCircuitState,
                } satisfies CoordinationBoardPostMessageResult,
              };
            }),
          );

          delegationCreatedBoards.delete(BoardId.make(txResult.boardId));
          yield* publishBoardChange(txResult.boardId);
          if (txResult.needsWake) {
            yield* Queue.offer(wakeSignal, txResult.boardId).pipe(Effect.asVoid);
          }
          return txResult.result;
        }),
      )
      .pipe(Effect.catch(mapError("postMessage")));
  });

  const postMessage: CoordinationBoardService["Service"]["postMessage"] = (input, caller) =>
    postMessageImpl(input, caller).pipe(Effect.catch(mapError("postMessage")));

  const readBoard = Effect.fn("CoordinationBoardService.readBoard")(function* (
    input: CoordinationBoardReadInput,
    caller: CoordinationBoardActorContext,
  ) {
    const boardId = yield* resolveBoardId(input.boardId, caller);
    return yield* withBoardLock(
      boardId,
      Effect.gen(function* () {
        const boardRow = yield* findBoardRowById(boardId);
        if (boardRow === null) {
          return yield* fail("not_found", "Coordination board was not found.");
        }
        const members = yield* loadMembers(boardRow.board_id);
        const callerMember =
          caller.type === "agent"
            ? (members.find(
                (member) =>
                  member.environment_id === caller.environmentId &&
                  member.thread_id === caller.threadId &&
                  member.removed_at === null,
              ) ?? null)
            : null;
        if (caller.type === "agent" && callerMember === null) {
          return yield* fail(
            "forbidden",
            "Only active board members may read or post on this board.",
          );
        }

        const events = yield* loadEvents(boardRow.board_id);
        const wakes = yield* loadWakes(boardRow.board_id);
        const allMessages = buildMessages(events, wakes);
        const sinceSeq = input.sinceSeq ?? 0;
        const limit = Math.min(
          MAX_MESSAGE_PAGE_SIZE,
          Math.max(1, input.limit ?? MAX_MESSAGE_PAGE_SIZE),
        );
        const candidates = allMessages
          .filter((message) => message.seq > sinceSeq)
          .slice(0, limit + 1);
        const selected: Array<CoordinationBoardMessage> = [];
        let bytes = 0;
        let budgetTruncated = false;
        for (const message of candidates) {
          if (selected.length >= limit) break;
          const size = encoder.encode(encodeJson(message)).byteLength;
          if (selected.length > 0 && bytes + size > MESSAGE_PAGE_BUDGET_BYTES) {
            budgetTruncated = true;
            break;
          }
          selected.push(message);
          bytes += size;
        }
        const hasMore = budgetTruncated || candidates.length > selected.length;

        const lastSelectedSeq = selected[selected.length - 1]?.seq;
        if (caller.type === "agent" && callerMember !== null && lastSelectedSeq !== undefined) {
          yield* sql`
            UPDATE coordination_board_members
            SET last_read_seq =
              CASE WHEN last_read_seq < ${lastSelectedSeq} THEN ${lastSelectedSeq} ELSE last_read_seq END
            WHERE board_id = ${boardRow.board_id}
              AND handle = ${callerMember.handle}
              AND removed_at IS NULL
          `;
        }

        const nowMs = yield* isoNow.pipe(Effect.map((now) => now.ms));
        const history = buildHistory(events, wakes);
        const resetEventSeq = computeResetEventSeq(events);
        const guardrails = parseGuardrails(boardRow.guardrails_json);
        const circuitState = Guardrails.computeCircuitState({
          stored: parseCircuit(boardRow.circuit_state_json),
          guardrails,
          history,
          nowMs,
          resetEventSeq,
        });
        const statusContext = makeStatusContext(boardRow.owner_thread_id);
        const membersForResult =
          caller.type === "agent" && callerMember !== null && lastSelectedSeq !== undefined
            ? members.map((member) =>
                member.handle === callerMember.handle
                  ? {
                      ...member,
                      last_read_seq: Math.max(member.last_read_seq, lastSelectedSeq),
                    }
                  : member,
              )
            : members;
        const builtMembers = yield* Effect.forEach(membersForResult, (member) =>
          buildMember(member, statusContext),
        );

        return {
          boardId: BoardId.make(boardRow.board_id),
          messages: selected,
          hasMore,
          lastMessageSeq: boardRow.last_message_seq,
          lastEventSeq: boardRow.last_event_seq,
          members: builtMembers,
          circuitState,
          guardrails,
          status: parseStatus(boardRow.status),
          updatedAt: boardRow.updated_at,
        } satisfies CoordinationBoardReadResult;
      }),
    );
  });

  const getBoardForThreadImpl = Effect.fn("CoordinationBoardService.getBoardForThread")(function* (
    threadId: ThreadId,
  ) {
    const row = yield* findBoardRowForThread(threadId);
    if (row === null) return { board: null };
    const now = yield* isoNow;
    const board = yield* buildBoard(row, now.ms);
    return { board };
  });
  const getBoardForThread = (threadId: ThreadId) =>
    getBoardForThreadImpl(threadId).pipe(Effect.catch(mapError("getBoardForThread")));

  const subscribeThread = (
    threadId: ThreadId,
  ): Stream.Stream<CoordinationBoardStreamItem, CoordinationBoardError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(invalidationPubSub);
        const initial = yield* getBoardForThread(threadId);
        const initialItem: CoordinationBoardStreamItem = {
          kind: "snapshot",
          board: initial.board,
        };
        const updates = yield* Queue.sliding<CoordinationBoardStreamItem>(1);
        const lastEmittedJson = yield* Ref.make(
          encodeJson(
            initial.board === null
              ? ({ kind: "snapshot", board: null } satisfies CoordinationBoardStreamItem)
              : ({ kind: "updated", board: initial.board } satisfies CoordinationBoardStreamItem),
          ),
        );
        const refreshSignal = yield* Queue.sliding<void>(1);
        const watchedThreads = new Map<ThreadId, Fiber.Fiber<void, never>>();
        const signalRefresh = Queue.offer(refreshSignal, undefined).pipe(Effect.asVoid);

        const syncWatches = Effect.fnUntraced(function* (board: CoordinationBoard | null) {
          if (Option.isNone(eventSinkOption)) return;
          const desired = new Set<ThreadId>();
          if (board !== null) {
            desired.add(board.ownerThreadId);
            for (const member of board.members) {
              if (member.removedAt === null && member.environmentId === hostEnvironmentId) {
                desired.add(member.threadId);
              }
            }
          }
          for (const [watchedId, fiber] of watchedThreads) {
            if (desired.has(watchedId)) continue;
            watchedThreads.delete(watchedId);
            yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
          }
          for (const watchedId of desired) {
            if (watchedThreads.has(watchedId)) continue;
            const sink = eventSinkOption.value;
            const fiber = yield* Effect.forkScoped(
              Effect.gen(function* () {
                const afterSequence = yield* sink
                  .latestSequence({ threadId: watchedId })
                  .pipe(Effect.orElseSucceed(() => 0));
                yield* sink
                  .stream({
                    threadId: watchedId,
                    afterSequence,
                    eventType: BOARD_STATUS_EVENT_TYPES,
                  })
                  .pipe(
                    Stream.runForEach(() => signalRefresh),
                    Effect.ignore,
                  );
              }),
            );
            watchedThreads.set(watchedId, fiber);
          }
        });

        const refresh = Effect.fnUntraced(function* () {
          const result = yield* getBoardForThread(threadId);
          const board = result.board;
          const item: CoordinationBoardStreamItem =
            board === null ? { kind: "snapshot", board: null } : { kind: "updated", board };
          const itemJson = encodeJson(item);
          const shouldOffer = yield* Ref.modify(lastEmittedJson, (last) =>
            last === itemJson ? ([false, last] as const) : ([true, itemJson] as const),
          );
          if (shouldOffer) {
            yield* Queue.offer(updates, item).pipe(Effect.asVoid);
          }
          yield* syncWatches(board);
        });

        yield* Effect.forkScoped(
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((invalidation) => invalidation.affectedThreadIds.includes(threadId)),
            Stream.runForEach(() => signalRefresh),
          ),
        );
        yield* Effect.forkScoped(
          Effect.gen(function* () {
            yield* syncWatches(initial.board);
            yield* Stream.fromQueue(refreshSignal).pipe(
              Stream.runForEach(() => refresh().pipe(Effect.ignore)),
            );
          }),
        );
        return Stream.concat(Stream.succeed(initialItem), Stream.fromQueue(updates));
      }),
    );

  const controlBoardImpl = Effect.fn("CoordinationBoardService.controlBoard")(function* (
    input: CoordinationBoardControlInput,
  ) {
    const initial = yield* findBoardRowById(input.boardId);
    if (initial === null) {
      return yield* fail("not_found", "Coordination board was not found.");
    }
    const result = yield* boardLocks
      .withLock(
        `owner:${initial.owner_thread_id}`,
        sql.withTransaction(
          Effect.gen(function* () {
            const now = yield* isoNow;
            const boardRow = yield* findBoardRowById(input.boardId);
            if (boardRow === null) {
              return yield* fail("not_found", "Coordination board was not found.");
            }
            const currentStatus = parseStatus(boardRow.status);
            let updatedRow: BoardRow = boardRow;
            let eventType: string | null = null;
            const eventPayload: Record<string, unknown> =
              input.reason === undefined ? {} : { reason: input.reason };
            switch (input.action) {
              case "reset_breaker": {
                eventType = "circuit.reset";
                updatedRow = {
                  ...boardRow,
                  circuit_state_json: encodeJson(Guardrails.CLOSED_CIRCUIT),
                };
                eventPayload.action = "reset_breaker";
                break;
              }
              case "pause": {
                if (currentStatus === "closed") {
                  return yield* fail("board_closed", "This coordination board is closed.");
                }
                if (currentStatus !== "paused") {
                  eventType = "board.paused";
                  updatedRow = { ...boardRow, status: "paused" };
                }
                break;
              }
              case "resume": {
                if (currentStatus === "closed") {
                  return yield* fail("board_closed", "This coordination board is closed.");
                }
                if (currentStatus !== "active") {
                  eventType = "board.resumed";
                  updatedRow = { ...boardRow, status: "active" };
                }
                break;
              }
              case "close": {
                if (currentStatus !== "closed") {
                  eventType = "board.closed";
                  updatedRow = { ...boardRow, status: "closed" };
                  yield* sql`
                    UPDATE coordination_board_wake_outbox
                    SET status = 'skipped_not_requested',
                        last_error = 'board_closed',
                        updated_at = ${now.iso}
                    WHERE board_id = ${boardRow.board_id} AND status = 'pending'
                  `;
                }
                break;
              }
            }
            if (eventType !== null) {
              const nextSeq = updatedRow.last_event_seq + 1;
              const eventId = BoardEventId.make(`bev:${String(yield* uuid)}`);
              yield* insertEvent(
                updatedRow.board_id,
                nextSeq,
                eventId,
                eventType,
                null,
                eventPayload,
                now.iso,
              );
              updatedRow = {
                ...updatedRow,
                last_event_seq: nextSeq,
                updated_at: now.iso,
              };
              yield* updateBoardRow(updatedRow);
            }
            const board = yield* buildBoard(updatedRow, now.ms);
            return { board, changed: eventType !== null, boardId: updatedRow.board_id };
          }),
        ),
      )
      .pipe(Effect.catch(mapError("controlBoard")));
    if (result.changed) yield* publishBoardChange(result.boardId);
    return result.board;
  });

  const relayBlockedWakeImpl = Effect.fn("CoordinationBoardService.relayBlockedWake")(function* (
    input: CoordinationBoardRelayWakeInput,
  ) {
    const initial = yield* findBoardRowById(input.boardId);
    if (initial === null) {
      return yield* fail("not_found", "Coordination board was not found.");
    }
    const outcome = yield* boardLocks
      .withLock(
        `owner:${initial.owner_thread_id}`,
        sql.withTransaction(
          Effect.gen(function* () {
            const now = yield* isoNow;
            const boardRow = yield* findBoardRowById(input.boardId);
            if (boardRow === null) {
              return yield* fail("not_found", "Coordination board was not found.");
            }
            const boardStatus = parseStatus(boardRow.status);
            if (boardStatus === "closed") {
              return yield* fail("board_closed", "This coordination board is closed.");
            }
            if (boardStatus === "paused") {
              return yield* fail(
                "invalid_request",
                "This coordination board is paused. Resume it before relaying blocked wakes.",
              );
            }
            const messageEvent = yield* loadMessageEventBySeq(boardRow.board_id, input.seq);
            if (messageEvent === null) {
              return yield* fail("not_found", "Board message was not found.");
            }
            const members = yield* loadMembers(boardRow.board_id);
            const target = members.find(
              (member) => member.handle === input.targetHandle && member.removed_at === null,
            );
            if (target === undefined) {
              return yield* fail("invalid_request", `Unknown board member @${input.targetHandle}.`);
            }
            const existingRows = yield* sql<WakeRow>`
              SELECT
                rowid AS rowid, wake_id, board_id, source_seq, from_handle, target_handle,
                target_environment_id, target_thread_id, effective_mode_limit_json,
                sender_thread_json, status, attempt_count, next_attempt_at, last_error,
                created_at, updated_at
              FROM coordination_board_wake_outbox
              WHERE board_id = ${boardRow.board_id}
                AND source_seq = ${input.seq}
                AND target_handle = ${input.targetHandle}
                AND from_handle <> ${SYSTEM_HANDLE}
              ORDER BY rowid DESC
              LIMIT 1
            `;
            const existing = existingRows[0];
            if (existing === undefined) {
              return yield* fail(
                "invalid_request",
                "This message did not target the selected member.",
              );
            }
            const existingStatus = existing.status;
            if (
              existingStatus === "pending" ||
              existingStatus === "dispatched" ||
              existingStatus === "skipped_already_working"
            ) {
              const events = yield* loadEvents(boardRow.board_id);
              const wakes = yield* loadWakes(boardRow.board_id);
              const circuitState = Guardrails.computeCircuitState({
                stored: parseCircuit(boardRow.circuit_state_json),
                guardrails: parseGuardrails(boardRow.guardrails_json),
                history: buildHistory(events, wakes),
                nowMs: now.ms,
                resetEventSeq: computeResetEventSeq(events),
              });
              return {
                notifyWake: false,
                result: {
                  boardId: BoardId.make(boardRow.board_id),
                  seq: input.seq,
                  wake: wakeOutcomeOfRow(existing),
                  circuitState,
                } satisfies CoordinationBoardRelayWakeResult,
              };
            }
            if (!existingStatus.startsWith("blocked_") && existingStatus !== "failed") {
              return yield* fail("invalid_request", "This wake was not blocked.");
            }

            const coordinator =
              members.find(
                (member) => member.handle === COORDINATOR_HANDLE && member.removed_at === null,
              ) ?? null;
            const ownerShell = yield* projections
              .getThreadShell(ThreadId.make(boardRow.owner_thread_id))
              .pipe(Effect.orElseSucceed(() => null));
            const sender =
              coordinator === null
                ? null
                : senderThreadRef({
                    environmentId: coordinator.environment_id,
                    threadId: coordinator.thread_id,
                    title: ownerShell?.title ?? boardRow.title,
                  });

            let storedCircuit = parseCircuit(boardRow.circuit_state_json);
            let nextEventSeq = boardRow.last_event_seq;
            if (storedCircuit.status === "open") {
              storedCircuit = Guardrails.CLOSED_CIRCUIT;
              const resetSeq = nextEventSeq + 1;
              nextEventSeq = resetSeq;
              yield* insertEvent(
                boardRow.board_id,
                resetSeq,
                BoardEventId.make(`bev:${String(yield* uuid)}`),
                "circuit.reset",
                null,
                { reason: "relay" },
                now.iso,
              );
            }
            const relaySeq = nextEventSeq + 1;
            const relayEventId = BoardEventId.make(`bev:${String(yield* uuid)}`);
            nextEventSeq = relaySeq;
            yield* insertEvent(
              boardRow.board_id,
              relaySeq,
              relayEventId,
              "wake.relayed",
              null,
              {
                wakeId: existing.wake_id,
                sourceSeq: input.seq,
                targetHandle: input.targetHandle,
              },
              now.iso,
            );
            const relayedModes: StoredWakeModes = {
              runtimeMode: "full-access",
              interactionMode: "default",
              humanAuthorized: true,
              relayed: true,
            };
            yield* sql`
              UPDATE coordination_board_wake_outbox
              SET status = 'pending',
                  effective_mode_limit_json = ${encodeJson(relayedModes)},
                  sender_thread_json = ${sender === null ? null : encodeJson(sender)},
                  next_attempt_at = ${now.iso},
                  last_error = NULL,
                  updated_at = ${now.iso}
              WHERE wake_id = ${existing.wake_id}
            `;
            const updatedRow: BoardRow = {
              ...boardRow,
              last_event_seq: nextEventSeq,
              circuit_state_json: encodeJson(storedCircuit),
              updated_at: now.iso,
            };
            yield* updateBoardRow(updatedRow);

            const events = yield* loadEvents(boardRow.board_id);
            const wakes = yield* loadWakes(boardRow.board_id);
            const resetSeq = computeResetEventSeq(events);
            const guardrails = parseGuardrails(boardRow.guardrails_json);
            const history = buildHistory(events, wakes);
            const circuitState = Guardrails.computeCircuitState({
              stored: storedCircuit,
              guardrails,
              history,
              nowMs: now.ms,
              resetEventSeq: resetSeq,
            });
            const updatedWake = wakes.find((wake) => wake.wake_id === existing.wake_id) ?? {
              ...existing,
              status: "pending",
            };
            const wake = wakeOutcomeOfRow({
              ...updatedWake,
              status: "pending",
              last_error: null,
            });
            return {
              notifyWake: true,
              result: {
                boardId: BoardId.make(boardRow.board_id),
                seq: input.seq,
                wake,
                circuitState,
              } satisfies CoordinationBoardRelayWakeResult,
            };
          }),
        ),
      )
      .pipe(Effect.catch(mapError("relayBlockedWake")));
    if (outcome.notifyWake) {
      yield* publishBoardChange(outcome.result.boardId);
      yield* Queue.offer(wakeSignal, outcome.result.boardId).pipe(Effect.asVoid);
    }
    return outcome.result;
  });

  const controlBoard: CoordinationBoardService["Service"]["controlBoard"] = (input) =>
    controlBoardImpl(input).pipe(Effect.catch(mapError("controlBoard")));

  const relayBlockedWake: CoordinationBoardService["Service"]["relayBlockedWake"] = (input) =>
    relayBlockedWakeImpl(input).pipe(Effect.catch(mapError("relayBlockedWake")));

  const pendingHumanQuestion = Effect.fnUntraced(function* (
    shell: OrchestrationV2ThreadShell,
    threadId: ThreadId,
  ): Effect.fn.Return<boolean> {
    if (shell.pendingRuntimeRequest !== null) return true;
    const records = yield* threads
      .getThreadRecords(threadId, ["runtimeRequests", "providerTurns"], {
        runtimeRequestStatuses: ["pending"],
        runningProviderTurnsOnly: true,
      })
      .pipe(Effect.orElseSucceed(() => null));
    return records !== null && liveQuestionRequestIds(records).length > 0;
  });

  const buildWakeText = (board: BoardRow, wake: WakeRow, payload: MessagePayload): string => {
    if (wake.from_handle === SYSTEM_HANDLE) {
      const circuit = parseCircuit(board.circuit_state_json);
      const reason = circuit.trippedReason ?? "circuit breaker open";
      return `Coordination board "${board.title}" (${board.board_id}) stopped autonomous wakes after message #${wake.source_seq}: ${reason}. Review the board and reset the breaker when ready.`;
    }
    const stored = parseStoredWakeModes(wake.effective_mode_limit_json);
    const who = wake.from_handle === SENDER_HANDLE ? "the user" : `@${wake.from_handle}`;
    const relayNote = stored.relayed ? "\n\nRelayed by user." : "";
    return `Coordination board "${board.title}" (${board.board_id}) message #${wake.source_seq} from ${who}:\n\n${payload.body}\n\nRead the board and reply there.${relayNote}`;
  };

  const classifyLocalSendError = (error: {
    readonly _tag: string;
    readonly mode?: "runtime" | "interaction";
  }): WakeResolution => {
    if (error._tag === "OrchestratorThreadAboveModeLimitError") {
      return {
        status: "blocked_permission",
        reason: error.mode === "runtime" ? "runtime_mode_limit" : "interaction_mode_limit",
      };
    }
    if (error._tag === "OrchestratorSteerBlockedByQuestionError") {
      return { status: "blocked_waiting_for_human", reason: "pending_human_request" };
    }
    if (error._tag === "ThreadManagementThreadNotFoundError") {
      return { status: "blocked_offline", reason: "thread_not_found" };
    }
    if (error._tag === "ThreadManagementThreadArchivedError") {
      return { status: "blocked_offline", reason: "thread_archived" };
    }
    return { status: "failed", reason: error._tag };
  };

  const classifyRemoteSendError = (error: {
    readonly code: string;
    readonly _tag?: string;
  }): WakeResolution => {
    if (PeerMcpClient.isPeerLinkExpiredFailure(error)) {
      return { status: "blocked_offline", reason: "link_expired" };
    }
    if (
      error.code === "runtime_mode_escalation_denied" ||
      error.code === "interaction_mode_escalation_denied"
    ) {
      return { status: "blocked_permission", reason: error.code };
    }
    if (error.code === "capability_denied") {
      return { status: "blocked_permission", reason: "capability_denied" };
    }
    if (error.code === "thread_not_found") {
      return { status: "blocked_offline", reason: "thread_not_found" };
    }
    if (error.code === "thread_not_sendable") {
      return { status: "blocked_waiting_for_human", reason: "thread_not_sendable" };
    }
    if (error.code === "invalid_request") {
      return { status: "failed", reason: error.code };
    }
    return { status: "blocked_offline", reason: "peer_unreachable" };
  };

  const resolveWake = Effect.fnUntraced(function* (
    wake: WakeRow,
    _now: NowInfo,
  ): Effect.fn.Return<WakeResolution, SqlError.SqlError> {
    const board = yield* findBoardRowById(wake.board_id);
    if (board === null) return { status: "failed", reason: "board_not_found" };
    if (board.status === "closed") {
      return { status: "skipped_not_requested", reason: "board_closed" };
    }
    if (board.status === "paused") {
      return { status: "skipped_not_requested", reason: "board_paused" };
    }
    const payload = yield* loadMessagePayload(wake.board_id, wake.source_seq);
    const text =
      payload === null
        ? `Coordination board "${board.title}" (${board.board_id}) message #${wake.source_seq}.`
        : buildWakeText(board, wake, payload);
    const storedModes = parseStoredWakeModes(wake.effective_mode_limit_json);
    const effective = storedModes.modes;
    const wakeKey = storedModes.relayed
      ? `${wake.wake_id}:relay:${wake.attempt_count + 1}`
      : wake.wake_id;
    const bypassesModeLimit =
      storedModes.humanAuthorized ||
      (wake.from_handle === SYSTEM_HANDLE && wake.target_handle === COORDINATOR_HANDLE);
    const sender = parseSenderThread(wake.sender_thread_json);
    const activeMember = yield* findActiveMember(
      wake.board_id,
      wake.target_environment_id,
      wake.target_thread_id,
    );
    if (activeMember === null) {
      return { status: "blocked_offline", reason: "member_removed" };
    }

    if (wake.target_environment_id !== hostEnvironmentId) {
      if (Option.isNone(peerMcpOption)) {
        return { status: "blocked_offline", reason: "peer_links_unavailable" };
      }
      const ownerId = ThreadId.make(board.owner_thread_id);
      const metered = budgets && (yield* budgets.metered(ownerId));
      if (budgets) {
        const denied = yield* budgets
          .check(ownerId)
          .pipe(Effect.orElseSucceed(() => "unavailable"));
        if (denied) return { status: "failed", reason: "task_budget" };
      }
      if (remote || metered) {
        // Read the worker queue first. Once Stop leaves it, the task projection
        // records any outstanding remote stop even if the owner has a new run.
        const [stopping] = yield* sql`
          SELECT 1 FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${ownerId} AND effect_type = 'delegated-tasks.stop'
            AND status IN ('pending', 'running') LIMIT 1
        `;
        const owner = yield* projections
          .getThreadRecords(ownerId, ["runs", "subagents"], {
            runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
            includeLatestExecutedRun: true,
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (!owner) return { status: "failed", reason: "owner_unavailable" };
        const tracked = owner.subagents.filter(
          ({ remoteChild }) =>
            remoteChild?.environmentId === wake.target_environment_id &&
            remoteChild.threadId === wake.target_thread_id,
        );
        // A manually added peer outside this task cannot report usage to its budget.
        if (metered && (tracked.length === 0 || !remote)) {
          return { status: "failed", reason: "untracked_remote_budget" };
        }
        // A follower owns only its current run. Until its result is recorded,
        // a queued second run could start without anyone answering admission.
        if (tracked.some((task) => task.result === null)) {
          return { status: "skipped_already_working", reason: "target_working" };
        }
        if (tracked.length > 0) {
          const run = followUpOwnerRun(owner.runs);
          if (
            !run?.rootNodeId ||
            (yield* projections
              .hasRunInterruptRequest(ownerId, run.id)
              .pipe(Effect.orElseSucceed(() => true)))
          ) {
            return { status: "failed", reason: "owner_stopped" };
          }
          if (stopping || tracked.some(needsRemoteStop)) {
            return {
              status: wake.attempt_count < 6 ? "pending" : "failed",
              reason: "remote_stop_pending",
            };
          }
        }
      }
      // After a local takeover, only a message from the delegating parent restores
      // owner admission. The wake text and mode ceiling still belong to the author.
      const remoteSender: OrchestrationV2LinkedSender | undefined = metered
        ? { environmentId: hostEnvironmentId, threadId: ownerId, title: board.title }
        : sender === null
          ? undefined
          : {
              environmentId: EnvironmentId.make(sender.environmentId),
              threadId: ThreadId.make(sender.threadId),
              title: sender.title,
            };
      const remoteLimits = bypassesModeLimit
        ? { runtimeMode: "full-access" as const, interactionMode: "default" as const }
        : { runtimeMode: effective.runtimeMode, interactionMode: effective.interactionMode };
      const environmentId = EnvironmentId.make(wake.target_environment_id);
      const request = { message: text, clientRequestId: wakeKey };
      return yield* peerMcpOption.value
        .call({
          environmentId,
          tool: "t3_thread_send",
          arguments: {
            threadId: wake.target_thread_id,
            mode: "auto",
            ...request,
          },
          limits: remoteLimits,
          ...(remoteSender === undefined ? {} : { sender: remoteSender }),
          success: OrchestratorMcpThreadSendResult,
        })
        .pipe(
          Effect.timeoutOption(Duration.seconds(15)),
          // The original follower stops when its task ends. Only the board owner can
          // resume admission and usage reporting for its child, even on a sibling mention.
          Effect.flatMap((result): Effect.Effect<WakeResolution> => {
            if (Option.isNone(result)) {
              return Effect.succeed({ status: "blocked_offline", reason: "peer_timeout" });
            }
            if (!remote) return Effect.succeed({ status: "dispatched" });
            // A concurrent Stop can reject follow-up bookkeeping after delivery.
            // Never offer another send for a message already accepted by the peer.
            return remote
              .followUp({ thread: { threadId: ownerId } }, environmentId, request, result.value)
              .pipe(
                Effect.match({
                  onSuccess: (): WakeResolution => ({ status: "dispatched" }),
                  onFailure: (): WakeResolution => ({
                    status: "dispatched",
                    reason: "follow_up_failed",
                  }),
                }),
              );
          }),
          Effect.catch((error) => Effect.succeed(classifyRemoteSendError(error))),
        );
    }

    const targetThreadId = ThreadId.make(wake.target_thread_id);
    const targetShell = yield* projections
      .getThreadShell(targetThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (targetShell === null || targetShell.deletedAt !== null) {
      return { status: "blocked_offline", reason: "thread_not_found" };
    }
    if (yield* pendingHumanQuestion(targetShell, targetThreadId)) {
      return { status: "blocked_waiting_for_human", reason: "pending_human_request" };
    }
    if (isShellActive(targetShell)) {
      return { status: "skipped_already_working", reason: "target_working" };
    }
    const summary =
      wake.from_handle === SYSTEM_HANDLE
        ? `Coordination board breaker tripped (#${wake.source_seq})`
        : `Coordination board message from @${wake.from_handle} (#${wake.source_seq})`;
    const senderFields =
      sender === null
        ? {}
        : sender.environmentId === hostEnvironmentId
          ? { senderThreadId: ThreadId.make(sender.threadId) }
          : {
              linkedSender: {
                environmentId: EnvironmentId.make(sender.environmentId),
                threadId: ThreadId.make(sender.threadId),
                title: sender.title,
              } satisfies OrchestrationV2LinkedSender,
            };
    const localSend = threads.sendToThread({
      projectId: targetShell.projectId,
      commandId: CommandId.make(`coordination-board-wake:${wakeKey}`),
      threadId: targetShell.id,
      messageId: MessageId.make(`message:coordination-board-wake:${wakeKey}`),
      ...senderFields,
      text,
      attachments: [],
      notification: {
        source: {
          kind: "coordination_board",
          boardId: TrimmedNonEmptyString.make(wake.board_id),
          fromHandle: wake.from_handle,
          seq: wake.source_seq,
        },
        outcome: "updated",
        summary: TrimmedNonEmptyString.make(truncateSummary(summary)),
      },
      mode: "queue",
      createdBy: "agent",
      creationSource: "server",
    });
    const limitedSend = bypassesModeLimit
      ? localSend
      : Effect.provideService(localSend, DispatchModeLimit, {
          runtimeMode: effective.runtimeMode,
          interactionMode: effective.interactionMode,
        });
    return yield* limitedSend.pipe(
      Effect.as<WakeResolution>({ status: "dispatched" }),
      Effect.catch((error) => Effect.succeed(classifyLocalSendError(error))),
    );
  });

  const recordWakeOutcome = Effect.fnUntraced(function* (
    wake: WakeRow,
    resolution: WakeResolution,
    now: NowInfo,
  ) {
    if (resolution.status === "pending") {
      const retryAt = DateTime.formatIso(
        DateTime.makeUnsafe(now.ms + Math.min(30_000, 5_000 * 2 ** wake.attempt_count)),
      );
      yield* sql`
        UPDATE coordination_board_wake_outbox
        SET next_attempt_at = ${retryAt}, attempt_count = attempt_count + 1,
            last_error = ${resolution.reason ?? null}, updated_at = ${now.iso}
        WHERE wake_id = ${wake.wake_id} AND status = 'pending'
      `;
      return null;
    }
    const ownerRows = yield* sql<{ readonly owner_thread_id: string }>`
      SELECT owner_thread_id FROM coordination_boards WHERE board_id = ${wake.board_id}
    `;
    const ownerThreadId = ownerRows[0]?.owner_thread_id;
    if (ownerThreadId === undefined) return null;
    return yield* boardLocks.withLock(
      `owner:${ownerThreadId}`,
      sql.withTransaction(
        Effect.gen(function* () {
          const currentRows = yield* sql<{ readonly status: string }>`
            SELECT status FROM coordination_board_wake_outbox WHERE wake_id = ${wake.wake_id}
          `;
          if (currentRows[0]?.status !== "pending") return null;
          yield* sql`
            UPDATE coordination_board_wake_outbox
            SET status = ${resolution.status},
                attempt_count = attempt_count + 1,
                last_error = ${resolution.reason ?? null},
                updated_at = ${now.iso}
            WHERE wake_id = ${wake.wake_id}
          `;
          const board = yield* findBoardRowById(wake.board_id);
          if (board === null) return null;
          const nextSeq = board.last_event_seq + 1;
          const eventType = resolution.status === "dispatched" ? "wake.dispatched" : "wake.blocked";
          yield* insertEvent(
            board.board_id,
            nextSeq,
            BoardEventId.make(`bev:${String(yield* uuid)}`),
            eventType,
            null,
            {
              wakeId: wake.wake_id,
              sourceSeq: wake.source_seq,
              fromHandle: wake.from_handle,
              targetHandle: wake.target_handle,
              status: parseWakeStatus(resolution.status),
              ...(resolution.reason === undefined ? {} : { reason: resolution.reason }),
            },
            now.iso,
          );
          const updatedBoard: BoardRow = {
            ...board,
            last_event_seq: nextSeq,
            updated_at: now.iso,
          };
          yield* updateBoardRow(updatedBoard);
          return updatedBoard;
        }),
      ),
    );
  });

  const drainWakesInternal = Effect.fnUntraced(function* () {
    yield* Effect.acquireUseRelease(
      boardLocks.withLock(
        "wakes:claim",
        Effect.gen(function* () {
          const now = yield* isoNow;
          const rows = yield* sql<WakeRow>`
            SELECT
              rowid AS rowid, wake_id, board_id, source_seq, from_handle, target_handle,
              target_environment_id, target_thread_id, effective_mode_limit_json,
              sender_thread_json, status, attempt_count, next_attempt_at, last_error,
              created_at, updated_at
            FROM coordination_board_wake_outbox
            WHERE status = 'pending' AND next_attempt_at <= ${now.iso}
            ORDER BY rowid ASC
          `;
          const claimed = rows.filter((row) => !inFlightWakes.has(row.wake_id));
          const claimToken = Symbol("wake-claim");
          for (const row of claimed) inFlightWakes.set(row.wake_id, claimToken);
          return { pending: claimed, claimToken };
        }),
      ),
      ({ pending, claimToken }) =>
        Effect.forEach(
          pending,
          (wake) =>
            Effect.gen(function* () {
              const now = yield* isoNow;
              const work = resolveWake(wake, now);
              const resolution = yield* remote && wake.target_environment_id !== hostEnvironmentId
                ? remote.withThreadLock(
                    EnvironmentId.make(wake.target_environment_id),
                    ThreadId.make(wake.target_thread_id),
                    work,
                  )
                : work;
              const outcomeNow = yield* isoNow;
              const updatedBoard = yield* recordWakeOutcome(wake, resolution, outcomeNow);
              if (updatedBoard !== null) {
                yield* publishBoardChange(updatedBoard.board_id);
              }
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Coordination board wake dispatch failed", {
                  wakeId: wake.wake_id,
                  cause,
                }),
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  if (inFlightWakes.get(wake.wake_id) === claimToken) {
                    inFlightWakes.delete(wake.wake_id);
                  }
                }),
              ),
            ),
          { concurrency: 4 },
        ),
      ({ pending, claimToken }) =>
        Effect.sync(() => {
          for (const wake of pending) {
            if (inFlightWakes.get(wake.wake_id) === claimToken) {
              inFlightWakes.delete(wake.wake_id);
            }
          }
        }),
    );
  });

  const drainWakes = Effect.fn("CoordinationBoardService.drainWakes")(function* () {
    yield* drainWakesInternal().pipe(Effect.catch(mapError("drainWakes")));
  });

  const start = Effect.fn("CoordinationBoardService.start")(function* () {
    const logFailure = (cause: unknown) =>
      isBoardError(cause)
        ? Effect.logWarning("Coordination board wake drain failed", {
            code: cause.code,
          })
        : Effect.logWarning("Coordination board wake drain failed", { cause });
    yield* Effect.forkScoped(
      Stream.runForEach(Stream.fromQueue(wakeSignal), () =>
        drainWakesInternal().pipe(Effect.catch(logFailure)),
      ),
    );
    yield* Effect.forkScoped(
      drainWakesInternal().pipe(
        Effect.catch(logFailure),
        Effect.repeat(Schedule.spaced(Duration.seconds(5))),
      ),
    );
  });

  const registerDelegatedMember = Effect.fn("CoordinationBoardService.registerDelegatedMember")(
    function* (input: CoordinationBoardRegisterDelegatedMemberInput) {
      const board = yield* setupBoardInternal({
        ownerThreadId: input.ownerThreadId,
        callerThreadId: input.ownerThreadId,
        members: [
          {
            handle: input.handle,
            ...(input.role === undefined ? {} : { role: input.role }),
            environmentId: input.environmentId,
            threadId: input.threadId,
            ...(input.providerInstanceId === undefined
              ? {}
              : { providerInstanceId: input.providerInstanceId }),
            ...(input.driver === undefined ? {} : { driver: input.driver }),
            ...(input.model === undefined ? {} : { model: input.model }),
            ...(input.environmentLabel === undefined
              ? {}
              : { environmentLabel: input.environmentLabel }),
          },
        ],
      });
      delegationCreatedBoards.delete(board.boardId);
      return board;
    },
  );

  return CoordinationBoardService.of({
    setupBoard,
    setupBoardForDelegation,
    releaseDelegationPreparation,
    registerDelegatedMember,
    postMessage,
    readBoard,
    getBoardForThread,
    subscribeThread,
    controlBoard,
    relayBlockedWake,
    drainWakes,
    start,
  });
});

export const layer = Layer.effect(CoordinationBoardService, make);
