import {
  AgentSnapshot,
  DelegatedTaskAttachedLocalDiff,
  DelegatedTaskContextSource,
  DelegatedTaskFallbackAttribution,
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderOptionSelection,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export const PeerRouteDecision = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("local"),
    modelSelection: ModelSelection,
    fallbackAttribution: Schema.optional(DelegatedTaskFallbackAttribution),
  }),
  Schema.Struct({
    kind: Schema.Literal("remote"),
    environmentId: EnvironmentId,
    environmentLabel: Schema.String,
    providerInstanceId: Schema.optional(ProviderInstanceId),
    driverKind: Schema.optional(ProviderDriverKind),
    model: Schema.optional(Schema.String),
    options: Schema.optional(Schema.Array(ProviderOptionSelection)),
    sourceProjectId: Schema.optional(ProjectId),
    remoteProjectId: Schema.optional(ProjectId),
    scratch: Schema.optional(Schema.Boolean),
    fallbackAttribution: Schema.optional(DelegatedTaskFallbackAttribution),
    attachedLocalDiff: Schema.optional(DelegatedTaskAttachedLocalDiff),
    contextSource: Schema.optional(DelegatedTaskContextSource),
    remotePrompt: Schema.optional(Schema.String),
    agent: Schema.optional(AgentSnapshot),
  }),
]);
export type PeerRouteDecision = typeof PeerRouteDecision.Type;

const decodeDecisionJson = Schema.decodeUnknownOption(Schema.fromJsonString(PeerRouteDecision));
const encodeDecisionJson = Schema.encodeSync(Schema.fromJsonString(PeerRouteDecision));

const MAX_STORED_DECISIONS = 4096;
const PRUNE_EVERY_WRITES = 64;

export interface PeerRouteDecisionStoreShape {
  readonly withKeyLock: <A, E, R>(
    decisionKey: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly get: (decisionKey: string) => Effect.Effect<PeerRouteDecision | undefined>;
  readonly pin: (decisionKey: string, decision: PeerRouteDecision) => Effect.Effect<void>;
  readonly clear: (decisionKey: string) => Effect.Effect<void>;
}

/**
 * Durable per-request-key route pin store plus per-key serialization lock.
 * Only post-guard, pre-send ("dispatched") remote decisions and accepted local fallbacks are pinned,
 * so restarts or cache evictions never re-route an in-flight request to a different machine.
 */
export class PeerRouteDecisionStore extends Context.Service<
  PeerRouteDecisionStore,
  PeerRouteDecisionStoreShape
>()("t3/peer/PeerRouteDecisionStore") {}

export const makeStore = Effect.fn("PeerRouteDecisionStore.makeStore")(function* (
  sqlOption: Option.Option<SqlClient.SqlClient>,
): Effect.fn.Return<PeerRouteDecisionStoreShape> {
  const lock = yield* KeyedLock.make<string>();
  const memory = new Map<string, PeerRouteDecision>();
  let writesSincePrune = 0;

  const setMemory = (decisionKey: string, decision: PeerRouteDecision) => {
    memory.delete(decisionKey);
    if (memory.size >= MAX_STORED_DECISIONS) {
      const oldest = memory.keys().next().value;
      if (oldest !== undefined) memory.delete(oldest);
    }
    memory.set(decisionKey, decision);
  };

  const get: PeerRouteDecisionStoreShape["get"] = Effect.fn("PeerRouteDecisionStore.get")(
    function* (decisionKey) {
      if (Option.isSome(sqlOption)) {
        const sql = sqlOption.value;
        const rows = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json
          FROM peer_route_decisions
          WHERE decision_key = ${decisionKey}
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => undefined));
        if (rows !== undefined) {
          const row = rows[0];
          if (row === undefined) return undefined;
          const decoded = decodeDecisionJson(row.payload_json);
          return Option.getOrUndefined(decoded);
        }
      }
      return memory.get(decisionKey);
    },
  );

  const pin: PeerRouteDecisionStoreShape["pin"] = Effect.fn("PeerRouteDecisionStore.pin")(
    function* (decisionKey, decision) {
      setMemory(decisionKey, decision);
      if (Option.isNone(sqlOption)) return;
      const sql = sqlOption.value;
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const payloadJson = encodeDecisionJson(decision);
      yield* sql`
        INSERT OR REPLACE INTO peer_route_decisions (decision_key, payload_json, updated_at)
        VALUES (${decisionKey}, ${payloadJson}, ${nowMs})
      `.pipe(Effect.ignore);
      writesSincePrune += 1;
      if (writesSincePrune >= PRUNE_EVERY_WRITES) {
        writesSincePrune = 0;
        yield* sql`
          DELETE FROM peer_route_decisions
          WHERE decision_key IN (
            SELECT decision_key
            FROM peer_route_decisions
            ORDER BY updated_at DESC
            LIMIT -1 OFFSET ${MAX_STORED_DECISIONS}
          )
        `.pipe(Effect.ignore);
      }
    },
  );

  const clear: PeerRouteDecisionStoreShape["clear"] = Effect.fn("PeerRouteDecisionStore.clear")(
    function* (decisionKey) {
      memory.delete(decisionKey);
      if (Option.isNone(sqlOption)) return;
      const sql = sqlOption.value;
      yield* sql`
        DELETE FROM peer_route_decisions
        WHERE decision_key = ${decisionKey}
      `.pipe(Effect.ignore);
    },
  );

  return {
    withKeyLock: (decisionKey, effect) => lock.withLock(decisionKey, effect),
    get,
    pin,
    clear,
  };
});

export const layer: Layer.Layer<PeerRouteDecisionStore> = Layer.effect(
  PeerRouteDecisionStore,
  Effect.gen(function* () {
    const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);
    return yield* makeStore(sqlOption);
  }),
);
