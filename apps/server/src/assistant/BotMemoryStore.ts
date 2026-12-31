import {
  BOT_MEMORY_MAX_PINNED,
  BOT_MEMORY_SYNC_MAX_RECORDS,
  BotMemoryError,
  BotMemoryId,
  type BotMemoryItem,
  type BotMemoryKind,
  type BotMemoryPropagationPolicy,
  type BotMemoryScopeCounts,
  type BotMemoryScopeKind,
  type BotMemoryStatus,
  type BotMemorySyncRecord,
  type BotMemoryTrust,
  EnvironmentId,
  IsoDateTime,
  RunId,
  ThreadId,
  compareBotMemoryHlc,
  isBotMemoryRecordPortable,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  buildFts5OrQuery,
  computeMemoryCjkBigrams,
  normalizeMemoryDetail,
  normalizeMemorySummary,
  type MemoryQueryTerms,
} from "./botMemoryScoring.ts";
import type { StoredMemoryEmbedding } from "./botMemoryVector.ts";

const MAX_RECALL_LOG_ROWS = 500;
const isBotMemoryError = Schema.is(BotMemoryError);
const MemoryIdListJson = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeMemoryIdListJson = Schema.encodeSync(MemoryIdListJson);
const decodeMemoryIdListJson = Schema.decodeUnknownOption(MemoryIdListJson);

export interface BotMemoryScopeSelector {
  readonly scopeKind: BotMemoryScopeKind;
  readonly scopeKey: string;
}

export interface BotMemoryInsertRow {
  readonly id: BotMemoryId;
  readonly scopeKind: BotMemoryScopeKind;
  readonly scopeKey: string;
  readonly kind: BotMemoryKind;
  readonly summary: string;
  readonly detail: string;
  readonly pinned: boolean;
  readonly status: BotMemoryStatus;
  readonly supersededBy: BotMemoryId | null;
  readonly trust: BotMemoryTrust;
  readonly confidence: number;
  readonly sourceThreadId: ThreadId | null;
  readonly sourceRunId: RunId | null;
  readonly sourceEnvironmentId: EnvironmentId;
  readonly propagationPolicy: BotMemoryPropagationPolicy;
  readonly propagationExplicit?: boolean | undefined;
  readonly hlcPhysicalMs: number;
  readonly hlcLogical: number;
  readonly hlcEnvironmentId: EnvironmentId;
  readonly nowIso: IsoDateTime;
}

export interface BotMemoryUpdatePatch {
  readonly scopeKind?: BotMemoryScopeKind | undefined;
  readonly scopeKey?: string | undefined;
  readonly kind?: BotMemoryKind | undefined;
  readonly summary?: string | undefined;
  readonly detail?: string | undefined;
  readonly pinned?: boolean | undefined;
  readonly status?: BotMemoryStatus | undefined;
  readonly supersededBy?: BotMemoryId | null | undefined;
  readonly trust?: BotMemoryTrust | undefined;
  readonly confidence?: number | undefined;
  readonly propagationPolicy?: BotMemoryPropagationPolicy | undefined;
  readonly propagationExplicit?: boolean | undefined;
  readonly expectedUpdatedAt?: IsoDateTime | undefined;
  readonly hlcPhysicalMs: number;
  readonly hlcLogical: number;
  readonly hlcEnvironmentId: EnvironmentId;
  readonly nowIso: IsoDateTime;
  readonly deletedAt?: IsoDateTime | null | undefined;
}

export interface BotMemoryMeta {
  readonly legacyImportedAt: IsoDateTime | null;
  readonly lastDreamAt: IsoDateTime | null;
  readonly lastCaptureAt: IsoDateTime | null;
}

export interface BotMemoryFtsCandidate {
  readonly item: BotMemoryItem;
  readonly ftsRankNormalized: number;
}

export interface BotMemoryEmbeddingVectorRow {
  readonly id: BotMemoryId;
  readonly embedding: StoredMemoryEmbedding;
}

interface BotMemoryVectorScanRow {
  readonly id: string;
  readonly embedding_model?: string | null | undefined;
  readonly embedding_dim: number | null;
  readonly embedding_i8: Uint8Array | Buffer | ArrayBuffer | null;
  readonly embedding_scale: number | null;
}

interface BotMemoryRow {
  readonly id: string;
  readonly scope_kind: string;
  readonly scope_key: string;
  readonly kind: string;
  readonly summary: string;
  readonly detail: string;
  readonly pinned: number;
  readonly status: string;
  readonly superseded_by: string | null;
  readonly trust: string;
  readonly confidence: number;
  readonly recall_count: number;
  readonly helpful_count: number;
  readonly contradicted_count: number;
  readonly last_recalled_at: string | null;
  readonly source_thread_id: string | null;
  readonly source_run_id: string | null;
  readonly source_environment_id: string;
  readonly propagation_policy: string;
  readonly propagation_explicit: number;
  readonly hlc_physical_ms: number;
  readonly hlc_logical: number;
  readonly hlc_environment_id: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly deleted_at: string | null;
  readonly embedding_model: string | null;
  readonly embedding_dim: number | null;
  readonly embedding_i8: Uint8Array | Buffer | ArrayBuffer | null;
  readonly embedding_scale: number | null;
  readonly embedding_updated_at: string | null;
}

function rowToEmbedding(
  row: Pick<BotMemoryRow, "embedding_model" | "embedding_dim" | "embedding_i8" | "embedding_scale">,
): StoredMemoryEmbedding | null {
  if (
    row.embedding_model === null ||
    row.embedding_model.length === 0 ||
    row.embedding_dim === null ||
    !Number.isInteger(row.embedding_dim) ||
    row.embedding_dim <= 0 ||
    row.embedding_scale === null ||
    !Number.isFinite(row.embedding_scale) ||
    row.embedding_scale <= 0 ||
    row.embedding_i8 === null
  ) {
    return null;
  }
  const raw = row.embedding_i8;
  const bytes =
    raw instanceof Uint8Array
      ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
      : raw instanceof ArrayBuffer
        ? new Uint8Array(raw)
        : null;
  if (bytes === null || bytes.byteLength !== row.embedding_dim) {
    return null;
  }
  return {
    model: row.embedding_model,
    dim: row.embedding_dim,
    bytes,
    scale: row.embedding_scale,
  };
}

function rowToItem(row: BotMemoryRow): BotMemoryItem {
  return {
    id: BotMemoryId.make(row.id),
    scopeKind: row.scope_kind as BotMemoryScopeKind,
    scopeKey: row.scope_key,
    kind: row.kind as BotMemoryKind,
    summary: row.summary,
    detail: row.detail,
    pinned: row.pinned !== 0,
    status: row.status as BotMemoryStatus,
    supersededBy: row.superseded_by === null ? null : BotMemoryId.make(row.superseded_by),
    trust: row.trust as BotMemoryTrust,
    confidence: row.confidence,
    recallCount: row.recall_count,
    helpfulCount: row.helpful_count,
    contradictedCount: row.contradicted_count,
    lastRecalledAt: row.last_recalled_at === null ? null : IsoDateTime.make(row.last_recalled_at),
    sourceThreadId: row.source_thread_id === null ? null : ThreadId.make(row.source_thread_id),
    sourceRunId: row.source_run_id === null ? null : RunId.make(row.source_run_id),
    sourceEnvironmentId: EnvironmentId.make(row.source_environment_id),
    propagationPolicy: row.propagation_policy as BotMemoryPropagationPolicy,
    createdAt: IsoDateTime.make(row.created_at),
    updatedAt: IsoDateTime.make(row.updated_at),
    deletedAt: row.deleted_at === null ? null : IsoDateTime.make(row.deleted_at),
  };
}

function rowToSyncRecord(row: BotMemoryRow): BotMemorySyncRecord {
  const isDeleted = row.status === "deleted";
  return {
    id: BotMemoryId.make(row.id),
    scopeKind: row.scope_kind as BotMemoryScopeKind,
    scopeKey: row.scope_key,
    kind: row.kind as BotMemoryKind,
    // Never disclose withdrawn or deleted memory contents to peers over sync.
    summary: isDeleted ? "[deleted]" : row.summary,
    detail: isDeleted ? "" : row.detail,
    pinned: row.pinned !== 0,
    status: row.status as BotMemoryStatus,
    supersededBy: row.superseded_by === null ? null : BotMemoryId.make(row.superseded_by),
    trust: row.trust as BotMemoryTrust,
    confidence: row.confidence,
    sourceEnvironmentId: EnvironmentId.make(row.source_environment_id),
    propagationPolicy: row.propagation_policy as BotMemoryPropagationPolicy,
    hlcPhysicalMs: Math.max(0, Math.trunc(Number(row.hlc_physical_ms ?? 0))),
    hlcLogical: Math.max(0, Math.trunc(Number(row.hlc_logical ?? 0))),
    hlcEnvironmentId: EnvironmentId.make(row.hlc_environment_id),
    createdAt: IsoDateTime.make(row.created_at),
    updatedAt: IsoDateTime.make(row.updated_at),
    deletedAt: row.deleted_at === null ? null : IsoDateTime.make(row.deleted_at),
  };
}

export class BotMemoryStore extends Context.Service<
  BotMemoryStore,
  {
    readonly getById: (id: BotMemoryId) => Effect.Effect<BotMemoryItem | null, BotMemoryError>;
    readonly getByIds: (
      ids: ReadonlyArray<BotMemoryId>,
    ) => Effect.Effect<ReadonlyArray<BotMemoryItem>, BotMemoryError>;
    readonly list: (input: {
      readonly scopeKind?: BotMemoryScopeKind | undefined;
      readonly scopeKey?: string | undefined;
      readonly kind?: BotMemoryKind | undefined;
      readonly status?: BotMemoryStatus | undefined;
      readonly includeInactive?: boolean | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<BotMemoryItem>, BotMemoryError>;
    readonly listPinned: (
      limit: number,
    ) => Effect.Effect<ReadonlyArray<BotMemoryItem>, BotMemoryError>;
    readonly listActiveInScopes: (input: {
      readonly scopes: ReadonlyArray<BotMemoryScopeSelector>;
      readonly kinds?: ReadonlyArray<BotMemoryKind> | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<BotMemoryItem>, BotMemoryError>;
    readonly listActiveEmbeddingVectorsInScopes: (input: {
      readonly scopes: ReadonlyArray<BotMemoryScopeSelector>;
      readonly kinds?: ReadonlyArray<BotMemoryKind> | undefined;
      readonly activeModelId?: string | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<BotMemoryEmbeddingVectorRow>, BotMemoryError>;
    readonly updateEmbedding: (input: {
      readonly id: BotMemoryId;
      readonly model: string;
      readonly dim: number;
      readonly bytes: Uint8Array;
      readonly scale: number;
      readonly nowIso: IsoDateTime;
    }) => Effect.Effect<void, BotMemoryError>;
    readonly clearAllEmbeddings: () => Effect.Effect<number, BotMemoryError>;
    readonly listNeedingEmbedding: (input: {
      readonly activeModelId: string;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<BotMemoryItem>, BotMemoryError>;
    readonly countIndexedForModel: (activeModelId: string) => Effect.Effect<number, BotMemoryError>;
    readonly searchFtsCandidates: (input: {
      readonly terms: MemoryQueryTerms;
      readonly scopes: ReadonlyArray<BotMemoryScopeSelector>;
      readonly kinds?: ReadonlyArray<BotMemoryKind> | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<BotMemoryFtsCandidate>, BotMemoryError>;
    readonly getScopeCounts: () => Effect.Effect<
      {
        readonly scopeCounts: BotMemoryScopeCounts;
        readonly totalActive: number;
        readonly pinnedCount: number;
      },
      BotMemoryError
    >;
    readonly insert: (row: BotMemoryInsertRow) => Effect.Effect<BotMemoryItem, BotMemoryError>;
    readonly update: (
      id: BotMemoryId,
      patch: BotMemoryUpdatePatch,
    ) => Effect.Effect<BotMemoryItem | null, BotMemoryError>;
    readonly markSuperseded: (input: {
      readonly oldId: BotMemoryId;
      readonly newId: BotMemoryId;
      readonly nowIso: IsoDateTime;
      readonly hlcPhysicalMs: number;
      readonly hlcEnvironmentId: EnvironmentId;
    }) => Effect.Effect<void, BotMemoryError>;
    readonly softDelete: (input: {
      readonly id: BotMemoryId;
      readonly nowIso: IsoDateTime;
      readonly hlcPhysicalMs: number;
      readonly hlcEnvironmentId: EnvironmentId;
    }) => Effect.Effect<boolean, BotMemoryError>;
    readonly recordRecall: (input: {
      readonly logId: string;
      readonly threadId: ThreadId;
      readonly memoryIds: ReadonlyArray<BotMemoryId>;
      readonly channel: string;
      readonly nowIso: IsoDateTime;
    }) => Effect.Effect<void, BotMemoryError>;
    readonly getRecentRecalledMemoryIds: (
      threadId: ThreadId,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<BotMemoryId>, BotMemoryError>;
    readonly applyFeedback: (input: {
      readonly ids: ReadonlyArray<BotMemoryId>;
      readonly outcome: "helpful" | "contradicted";
      readonly nowIso: IsoDateTime;
      readonly hlcPhysicalMs?: number | undefined;
      readonly hlcEnvironmentId: EnvironmentId;
    }) => Effect.Effect<number, BotMemoryError>;
    readonly rewardThreadHandoffs: (input: {
      readonly threadId: ThreadId;
      readonly nowIso: IsoDateTime;
      readonly hlcPhysicalMs?: number | undefined;
      readonly hlcEnvironmentId: EnvironmentId;
    }) => Effect.Effect<number, BotMemoryError>;
    readonly rewardManualMessageHandoffs: (input: {
      readonly claimId: string;
      readonly threadId: ThreadId;
      readonly memoryIds: ReadonlyArray<BotMemoryId>;
      readonly nowIso: IsoDateTime;
      readonly hlcPhysicalMs?: number | undefined;
      readonly hlcEnvironmentId: EnvironmentId;
    }) => Effect.Effect<number, BotMemoryError>;
    readonly withdrawSharedAndInsertPrivate: (input: {
      readonly oldId: BotMemoryId;
      readonly expectedUpdatedAt?: IsoDateTime | undefined;
      readonly newRow: BotMemoryInsertRow;
      readonly hlcPhysicalMs: number;
      readonly hlcEnvironmentId: EnvironmentId;
      readonly nowIso: IsoDateTime;
    }) => Effect.Effect<BotMemoryItem | null, BotMemoryError>;
    readonly listExplicitPrivateIds: () => Effect.Effect<ReadonlySet<string>, BotMemoryError>;
    readonly reconcileFromMarkdown: (input: {
      readonly exportLimit: number;
      readonly validateCurrentItems?:
        | ((
            currentItems: ReadonlyArray<BotMemoryItem>,
            explicitPrivateIds: ReadonlySet<string>,
          ) => Effect.Effect<void, BotMemoryError>)
        | undefined;
      readonly entries: ReadonlyArray<{
        readonly id: BotMemoryId;
        readonly scopeKind: BotMemoryScopeKind;
        readonly scopeKey: string;
        readonly kind: BotMemoryKind;
        readonly pinned: boolean;
        readonly localOnly: boolean;
        readonly summary: string;
        readonly detail: string;
        readonly propagationPolicy: BotMemoryPropagationPolicy;
      }>;
      readonly selfEnvironmentId: EnvironmentId;
      readonly nowMs: number;
      readonly nowIso: IsoDateTime;
    }) => Effect.Effect<
      {
        readonly activeItems: ReadonlyArray<BotMemoryItem>;
        readonly explicitPrivateIds: ReadonlySet<string>;
        readonly changed: boolean;
        readonly reembedIds: ReadonlyArray<BotMemoryId>;
      },
      BotMemoryError
    >;
    readonly listPortableForSync: (input?: {
      readonly afterId?: BotMemoryId | null | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<
      {
        readonly records: ReadonlyArray<BotMemorySyncRecord>;
        readonly nextAfterId: BotMemoryId | null;
      },
      BotMemoryError
    >;
    readonly promoteLocalPortableMemories: (input: {
      readonly hlcPhysicalMs: number;
      readonly hlcEnvironmentId: EnvironmentId;
      readonly nowIso: IsoDateTime;
    }) => Effect.Effect<number, BotMemoryError>;
    readonly applyRemoteSyncRecords: (input: {
      readonly records: ReadonlyArray<BotMemorySyncRecord>;
      readonly selfEnvironmentId: EnvironmentId;
      readonly nowMs: number;
      readonly nowIso: IsoDateTime;
      readonly reconcilePins?: boolean | undefined;
      readonly forceReconcilePins?: boolean | undefined;
    }) => Effect.Effect<
      {
        readonly appliedCount: number;
        readonly reembedIds: ReadonlyArray<BotMemoryId>;
        readonly unpinnedPortableCount: number;
      },
      BotMemoryError
    >;
    readonly reconcilePinBudget: (input: {
      readonly selfEnvironmentId: EnvironmentId;
      readonly nowMs: number;
      readonly nowIso: IsoDateTime;
    }) => Effect.Effect<{ readonly unpinnedPortableCount: number }, BotMemoryError>;
    readonly getMeta: () => Effect.Effect<BotMemoryMeta, BotMemoryError>;
    readonly updateMeta: (patch: {
      readonly legacyImportedAt?: IsoDateTime | undefined;
      readonly lastDreamAt?: IsoDateTime | undefined;
      readonly lastCaptureAt?: IsoDateTime | undefined;
    }) => Effect.Effect<void, BotMemoryError>;
  }
>()("t3/assistant/BotMemoryStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  let hlcInitialized = false;
  let lastHlcPhysicalMs = 0;
  let lastHlcLogical = 0;

  const observeHlc = (physicalMs: number, logical: number): void => {
    const safePhysical = Math.max(0, Math.trunc(physicalMs));
    const safeLogical = Math.max(0, Math.trunc(logical));
    if (safePhysical > lastHlcPhysicalMs) {
      lastHlcPhysicalMs = safePhysical;
      lastHlcLogical = safeLogical;
    } else if (safePhysical === lastHlcPhysicalMs && safeLogical > lastHlcLogical) {
      lastHlcLogical = safeLogical;
    }
  };

  // Seed store-wide HLC high-water mark from persisted rows once inside a write transaction.
  const ensureHlcInitialized = Effect.fnUntraced(function* () {
    if (hlcInitialized) return;
    const rows = yield* sql<{
      readonly hlc_physical_ms: number;
      readonly hlc_logical: number;
    }>`
      SELECT hlc_physical_ms, hlc_logical
      FROM bot_memories
      ORDER BY hlc_physical_ms DESC, hlc_logical DESC
      LIMIT 1
    `;
    const top = rows[0];
    if (top !== undefined) {
      observeHlc(Number(top.hlc_physical_ms ?? 0), Number(top.hlc_logical ?? 0));
    }
    hlcInitialized = true;
  });

  const advanceMonotonicHlc = (
    nowMs: number,
    existing?: { readonly hlc_physical_ms?: number | null; readonly hlc_logical?: number | null },
  ): { readonly physicalMs: number; readonly logical: number } => {
    const safeNow = Math.max(0, Math.trunc(nowMs));
    const rowPhysical =
      existing?.hlc_physical_ms == null
        ? 0
        : Math.max(0, Math.trunc(Number(existing.hlc_physical_ms)));
    const rowLogical =
      existing?.hlc_logical == null ? -1 : Math.max(0, Math.trunc(Number(existing.hlc_logical)));
    const maxObservedPhysical = Math.max(lastHlcPhysicalMs, rowPhysical);

    let physicalMs: number;
    let logical: number;
    if (safeNow > maxObservedPhysical) {
      physicalMs = safeNow;
      logical = 0;
    } else {
      physicalMs = maxObservedPhysical;
      const maxLogicalAtPhysical = Math.max(
        lastHlcPhysicalMs === physicalMs ? lastHlcLogical : -1,
        rowPhysical === physicalMs ? rowLogical : -1,
      );
      logical = maxLogicalAtPhysical + 1;
    }
    lastHlcPhysicalMs = physicalMs;
    lastHlcLogical = logical;
    return { physicalMs, logical };
  };

  const ioError = (cause: unknown) => new BotMemoryError({ reason: "io_failed", cause });

  const hasVirtualTable = (name: string) =>
    sql`SELECT 1 FROM sqlite_master WHERE name = ${name}`.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orElseSucceed(() => false),
    );

  const getById: BotMemoryStore["Service"]["getById"] = Effect.fn("BotMemoryStore.getById")(
    function* (id) {
      const rows = yield* sql<BotMemoryRow>`
        SELECT * FROM bot_memories WHERE id = ${id} LIMIT 1
      `.pipe(Effect.mapError(ioError));
      return rows[0] === undefined ? null : rowToItem(rows[0]);
    },
  );

  const getByIds: BotMemoryStore["Service"]["getByIds"] = Effect.fn("BotMemoryStore.getByIds")(
    function* (ids) {
      if (ids.length === 0) return [];
      const rows = yield* sql<BotMemoryRow>`
        SELECT * FROM bot_memories WHERE ${sql.in("id", ids)}
      `.pipe(Effect.mapError(ioError));
      const byId = new Map(rows.map((row) => [row.id, rowToItem(row)] as const));
      const ordered: Array<BotMemoryItem> = [];
      for (const id of ids) {
        const item = byId.get(id);
        if (item !== undefined) ordered.push(item);
      }
      return ordered;
    },
  );

  const list: BotMemoryStore["Service"]["list"] = Effect.fn("BotMemoryStore.list")(
    function* (input) {
      const limit = input.limit ?? 100;
      const rows = yield* sql<BotMemoryRow>`
      SELECT * FROM bot_memories
      WHERE status != 'deleted'
        ${input.scopeKind !== undefined ? sql`AND scope_kind = ${input.scopeKind}` : sql``}
        ${input.scopeKey !== undefined ? sql`AND scope_key = ${input.scopeKey}` : sql``}
        ${input.kind !== undefined ? sql`AND kind = ${input.kind}` : sql``}
        ${
          input.status !== undefined
            ? sql`AND status = ${input.status}`
            : input.includeInactive === true
              ? sql``
              : sql`AND status IN ('active', 'paused')`
        }
      ORDER BY pinned DESC, updated_at DESC, id ASC
      LIMIT ${limit}
    `.pipe(Effect.mapError(ioError));
      return rows.map(rowToItem);
    },
  );

  const listPinned: BotMemoryStore["Service"]["listPinned"] = Effect.fn(
    "BotMemoryStore.listPinned",
  )(function* (limit) {
    const rows = yield* sql<BotMemoryRow>`
      SELECT * FROM bot_memories
      WHERE status = 'active' AND pinned = 1
      ORDER BY updated_at DESC
      LIMIT ${limit}
    `.pipe(Effect.mapError(ioError));
    return rows.map(rowToItem);
  });

  const filterMatchingRows = (
    rows: ReadonlyArray<BotMemoryRow>,
    scopes: ReadonlyArray<BotMemoryScopeSelector>,
    kinds?: ReadonlyArray<BotMemoryKind>,
  ): ReadonlyArray<BotMemoryRow> => {
    const scopeKeys = new Set(scopes.map((s) => `${s.scopeKind}\0${s.scopeKey}`));
    const kindSet = kinds !== undefined && kinds.length > 0 ? new Set(kinds) : null;
    const matched: Array<BotMemoryRow> = [];
    for (const row of rows) {
      if (row.status !== "active") continue;
      if (scopeKeys.size > 0 && !scopeKeys.has(`${row.scope_kind}\0${row.scope_key}`)) continue;
      if (kindSet !== null && !kindSet.has(row.kind as BotMemoryKind)) continue;
      matched.push(row);
    }
    return matched;
  };

  const filterRowsByScopesAndKinds = (
    rows: ReadonlyArray<BotMemoryRow>,
    scopes: ReadonlyArray<BotMemoryScopeSelector>,
    kinds?: ReadonlyArray<BotMemoryKind>,
  ): ReadonlyArray<BotMemoryItem> => filterMatchingRows(rows, scopes, kinds).map(rowToItem);

  const listActiveInScopes: BotMemoryStore["Service"]["listActiveInScopes"] = Effect.fn(
    "BotMemoryStore.listActiveInScopes",
  )(function* (input) {
    if (input.scopes.length === 0) return [];
    const limit = input.limit ?? 300;
    const scopeKeys = Array.from(new Set(input.scopes.map((s) => s.scopeKey)));
    const rows = yield* sql<BotMemoryRow>`
      SELECT * FROM bot_memories
      WHERE status = 'active'
        AND ${sql.in("scope_key", scopeKeys)}
      ORDER BY pinned DESC, updated_at DESC, id ASC
      LIMIT ${limit}
    `.pipe(Effect.mapError(ioError));
    return filterRowsByScopesAndKinds(rows, input.scopes, input.kinds);
  });

  const listActiveEmbeddingVectorsInScopes: BotMemoryStore["Service"]["listActiveEmbeddingVectorsInScopes"] =
    Effect.fn("BotMemoryStore.listActiveEmbeddingVectorsInScopes")(function* (input) {
      if (input.scopes.length === 0) return [];
      const limit = input.limit ?? 20_000;
      const seenScopes = new Set<string>();
      const uniqueScopes: Array<BotMemoryScopeSelector> = [];
      for (const scope of input.scopes) {
        const key = `${scope.scopeKind}\0${scope.scopeKey}`;
        if (seenScopes.has(key)) continue;
        seenScopes.add(key);
        uniqueScopes.push(scope);
      }
      const scopePredicates = uniqueScopes.map(
        (scope) => sql`(scope_kind = ${scope.scopeKind} AND scope_key = ${scope.scopeKey})`,
      );
      const kinds = input.kinds !== undefined && input.kinds.length > 0 ? input.kinds : null;
      const rows = yield* sql<BotMemoryVectorScanRow>`
        SELECT id,
          ${input.activeModelId === undefined ? sql`embedding_model,` : sql``}
          embedding_dim, embedding_i8, embedding_scale
        FROM bot_memories
        WHERE status = 'active'
          AND (${sql.or(scopePredicates)})
          ${kinds !== null ? sql`AND ${sql.in("kind", kinds)}` : sql``}
          AND embedding_i8 IS NOT NULL
          ${input.activeModelId !== undefined ? sql`AND embedding_model = ${input.activeModelId}` : sql``}
        ORDER BY updated_at DESC
        LIMIT ${limit}
      `.pipe(Effect.mapError(ioError));
      const matched: Array<BotMemoryEmbeddingVectorRow> = [];
      for (const row of rows) {
        const embedding = rowToEmbedding({
          embedding_model: input.activeModelId ?? row.embedding_model ?? null,
          embedding_dim: row.embedding_dim,
          embedding_i8: row.embedding_i8,
          embedding_scale: row.embedding_scale,
        });
        if (embedding === null) continue;
        matched.push({
          id: BotMemoryId.make(row.id),
          embedding,
        });
      }
      return matched;
    });

  const updateEmbedding: BotMemoryStore["Service"]["updateEmbedding"] = Effect.fn(
    "BotMemoryStore.updateEmbedding",
  )(function* (input) {
    yield* sql`
      UPDATE bot_memories
      SET embedding_model = ${input.model},
          embedding_dim = ${input.dim},
          embedding_i8 = ${input.bytes},
          embedding_scale = ${input.scale},
          embedding_updated_at = ${input.nowIso}
      WHERE id = ${input.id} AND status != 'deleted'
    `.pipe(Effect.mapError(ioError));
  });

  const clearAllEmbeddings: BotMemoryStore["Service"]["clearAllEmbeddings"] = Effect.fn(
    "BotMemoryStore.clearAllEmbeddings",
  )(function* () {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            UPDATE bot_memories
            SET embedding_model = NULL,
                embedding_dim = NULL,
                embedding_i8 = NULL,
                embedding_scale = NULL,
                embedding_updated_at = NULL
            WHERE status != 'deleted'
              AND (
                embedding_model IS NOT NULL
                OR embedding_dim IS NOT NULL
                OR embedding_i8 IS NOT NULL
                OR embedding_scale IS NOT NULL
                OR embedding_updated_at IS NOT NULL
              )
          `;
          const rows = yield* sql<{ readonly cnt: number }>`SELECT changes() AS cnt`;
          return Number(rows[0]?.cnt ?? 0);
        }),
      )
      .pipe(Effect.mapError(ioError));
  });

  const listNeedingEmbedding: BotMemoryStore["Service"]["listNeedingEmbedding"] = Effect.fn(
    "BotMemoryStore.listNeedingEmbedding",
  )(function* (input) {
    const limit = input.limit ?? 200;
    const rows = yield* sql<BotMemoryRow>`
      SELECT * FROM bot_memories
      WHERE status = 'active'
        AND (
          embedding_model IS NULL
          OR embedding_model != ${input.activeModelId}
          OR embedding_i8 IS NULL
        )
      ORDER BY pinned DESC, updated_at DESC, id ASC
      LIMIT ${limit}
    `.pipe(Effect.mapError(ioError));
    return rows.map(rowToItem);
  });

  const countIndexedForModel: BotMemoryStore["Service"]["countIndexedForModel"] = Effect.fn(
    "BotMemoryStore.countIndexedForModel",
  )(function* (activeModelId) {
    const rows = yield* sql<{ readonly cnt: number }>`
      SELECT COUNT(*) AS cnt
      FROM bot_memories
      WHERE status = 'active'
        AND embedding_model = ${activeModelId}
        AND embedding_i8 IS NOT NULL
    `.pipe(Effect.mapError(ioError));
    return Number(rows[0]?.cnt ?? 0);
  });

  const searchFtsCandidates: BotMemoryStore["Service"]["searchFtsCandidates"] = Effect.fn(
    "BotMemoryStore.searchFtsCandidates",
  )(function* (input) {
    if (input.scopes.length === 0) return [];
    const { terms } = input;
    const candidateLimit = Math.min(120, Math.max(20, (input.limit ?? 10) * 6));
    const scopeKeys = Array.from(new Set(input.scopes.map((s) => s.scopeKey)));

    const rankById = new Map<string, { readonly item: BotMemoryItem; rank: number }>();

    const ingestFtsRows = (rows: ReadonlyArray<BotMemoryRow & { readonly fts_rank: number }>) => {
      const filtered = filterRowsByScopesAndKinds(rows, input.scopes, input.kinds);
      const rankLookup = new Map(rows.map((r) => [r.id, r.fts_rank] as const));
      for (const item of filtered) {
        // SQLite FTS5 bm25() returns more-negative values for stronger matches.
        const rawRank = rankLookup.get(item.id) ?? 0;
        const normalized = 1 / (1 + Math.exp(rawRank * 0.25));
        const existing = rankById.get(item.id);
        if (existing === undefined || normalized > existing.rank) {
          rankById.set(item.id, { item, rank: normalized });
        }
      }
    };

    const trigramQuery = buildFts5OrQuery(terms.trigramTokens, 24, terms.ftsTrigramTokens);
    if (trigramQuery !== null && (yield* hasVirtualTable("bot_memories_fts"))) {
      const ftsRows = yield* sql<BotMemoryRow & { readonly fts_rank: number }>`
        SELECT m.*, bm25(bot_memories_fts) AS fts_rank
        FROM bot_memories_fts
        JOIN bot_memories AS m ON m.rowid = bot_memories_fts.rowid
        WHERE bot_memories_fts MATCH ${trigramQuery}
          AND m.status = 'active'
          AND ${sql.in("m.scope_key", scopeKeys)}
        ORDER BY fts_rank
        LIMIT ${candidateLimit}
      `.pipe(Effect.orElseSucceed(() => []));
      ingestFtsRows(ftsRows);
    }

    const cjkQuery = buildFts5OrQuery(terms.literalFtsCjkBigrams, 24, terms.ftsCjkBigrams);
    if (cjkQuery !== null && (yield* hasVirtualTable("bot_memories_cjk_fts"))) {
      const cjkRows = yield* sql<BotMemoryRow & { readonly fts_rank: number }>`
        SELECT m.*, bm25(bot_memories_cjk_fts) AS fts_rank
        FROM bot_memories_cjk_fts
        JOIN bot_memories AS m ON m.rowid = bot_memories_cjk_fts.rowid
        WHERE bot_memories_cjk_fts MATCH ${cjkQuery}
          AND m.status = 'active'
          AND ${sql.in("m.scope_key", scopeKeys)}
        ORDER BY fts_rank
        LIMIT ${candidateLimit}
      `.pipe(Effect.orElseSucceed(() => []));
      ingestFtsRows(cjkRows);
    }

    return Array.from(rankById.values()).map(({ item, rank }) => ({
      item,
      ftsRankNormalized: rank,
    }));
  });

  const getScopeCounts: BotMemoryStore["Service"]["getScopeCounts"] = Effect.fn(
    "BotMemoryStore.getScopeCounts",
  )(function* () {
    const rows = yield* sql<{
      readonly scope_kind: string;
      readonly cnt: number;
      readonly pinned_cnt: number;
    }>`
      SELECT scope_kind, COUNT(*) AS cnt, SUM(CASE WHEN pinned != 0 THEN 1 ELSE 0 END) AS pinned_cnt
      FROM bot_memories
      WHERE status = 'active'
      GROUP BY scope_kind
    `.pipe(Effect.mapError(ioError));

    let globalCount = 0;
    let tagCount = 0;
    let repoCount = 0;
    let envCount = 0;
    let pinnedCount = 0;

    for (const row of rows) {
      const count = Number(row.cnt ?? 0);
      pinnedCount += Number(row.pinned_cnt ?? 0);
      switch (row.scope_kind) {
        case "global":
          globalCount = count;
          break;
        case "tag":
          tagCount = count;
          break;
        case "repo":
          repoCount = count;
          break;
        case "env":
          envCount = count;
          break;
      }
    }

    return {
      scopeCounts: {
        global: globalCount,
        tag: tagCount,
        repo: repoCount,
        env: envCount,
      },
      totalActive: globalCount + tagCount + repoCount + envCount,
      pinnedCount,
    };
  });

  const insert: BotMemoryStore["Service"]["insert"] = Effect.fn("BotMemoryStore.insert")(
    function* (row) {
      const bigrams = computeMemoryCjkBigrams(row.summary, row.detail);
      const inserted = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* ensureHlcInitialized();
            const hlc = advanceMonotonicHlc(row.hlcPhysicalMs);
            yield* sql`
              INSERT INTO bot_memories (
                id, scope_kind, scope_key, kind, summary, detail, cjk_bigrams,
                pinned, status, superseded_by, trust, confidence,
                recall_count, helpful_count, contradicted_count, last_recalled_at,
                source_thread_id, source_run_id, source_environment_id,
                propagation_policy, propagation_explicit, hlc_physical_ms, hlc_logical, hlc_environment_id,
                created_at, updated_at, deleted_at
              ) VALUES (
                ${row.id}, ${row.scopeKind}, ${row.scopeKey}, ${row.kind}, ${row.summary}, ${row.detail}, ${bigrams},
                ${row.pinned ? 1 : 0}, ${row.status}, ${row.supersededBy}, ${row.trust}, ${row.confidence},
                0, 0, 0, NULL,
                ${row.sourceThreadId}, ${row.sourceRunId}, ${row.sourceEnvironmentId},
                ${row.propagationPolicy}, ${row.propagationExplicit ? 1 : 0}, ${hlc.physicalMs}, ${hlc.logical}, ${row.hlcEnvironmentId},
                ${row.nowIso}, ${row.nowIso}, NULL
              )
            `;
            const rows = yield* sql<BotMemoryRow>`
              SELECT * FROM bot_memories WHERE id = ${row.id} LIMIT 1
            `;
            return rows[0] === undefined ? null : rowToItem(rows[0]);
          }),
        )
        .pipe(Effect.mapError(ioError));

      if (inserted === null) {
        return yield* new BotMemoryError({ reason: "io_failed" });
      }
      return inserted;
    },
  );

  const update: BotMemoryStore["Service"]["update"] = Effect.fn("BotMemoryStore.update")(
    function* (id, patch) {
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* ensureHlcInitialized();
            const existingRows = yield* sql<BotMemoryRow>`
              SELECT * FROM bot_memories WHERE id = ${id} LIMIT 1
            `;
            const existingRow = existingRows[0];
            if (existingRow === undefined) return null;
            if (
              patch.expectedUpdatedAt !== undefined &&
              existingRow.updated_at !== patch.expectedUpdatedAt
            ) {
              return yield* new BotMemoryError({ reason: "conflict" });
            }
            const existing = rowToItem(existingRow);

            const nextScopeKind = patch.scopeKind ?? existing.scopeKind;
            const nextScopeKey = patch.scopeKey ?? existing.scopeKey;
            const nextKind = patch.kind ?? existing.kind;
            const nextSummary = patch.summary ?? existing.summary;
            const nextDetail = patch.detail ?? existing.detail;
            const nextPinned = patch.pinned ?? existing.pinned;
            const nextStatus = patch.status ?? existing.status;
            const nextSupersededBy =
              patch.supersededBy !== undefined ? patch.supersededBy : existing.supersededBy;
            const nextTrust = patch.trust ?? existing.trust;
            const nextConfidence = patch.confidence ?? existing.confidence;
            const nextPropagation = patch.propagationPolicy ?? existing.propagationPolicy;
            const nextPropagationExplicit =
              patch.propagationExplicit !== undefined
                ? patch.propagationExplicit
                  ? 1
                  : 0
                : existingRow.propagation_explicit;
            const nextDeletedAt =
              patch.deletedAt !== undefined ? patch.deletedAt : existing.deletedAt;
            const bigrams = computeMemoryCjkBigrams(nextSummary, nextDetail);
            const clearEmbedding = patch.summary !== undefined || patch.detail !== undefined;
            const hlc = advanceMonotonicHlc(patch.hlcPhysicalMs, existingRow);

            yield* sql`
              UPDATE bot_memories
              SET scope_kind = ${nextScopeKind},
                  scope_key = ${nextScopeKey},
                  kind = ${nextKind},
                  summary = ${nextSummary},
                  detail = ${nextDetail},
                  cjk_bigrams = ${bigrams},
                  pinned = ${nextPinned ? 1 : 0},
                  status = ${nextStatus},
                  superseded_by = ${nextSupersededBy},
                  trust = ${nextTrust},
                  confidence = ${nextConfidence},
                  propagation_policy = ${nextPropagation},
                  propagation_explicit = ${nextPropagationExplicit},
                  hlc_physical_ms = ${hlc.physicalMs},
                  hlc_logical = ${hlc.logical},
                  hlc_environment_id = ${patch.hlcEnvironmentId},
                  updated_at = ${patch.nowIso},
                  deleted_at = ${nextDeletedAt}${
                    clearEmbedding
                      ? sql`,
                  embedding_model = NULL,
                  embedding_dim = NULL,
                  embedding_i8 = NULL,
                  embedding_scale = NULL,
                  embedding_updated_at = NULL`
                      : sql``
                  }
              WHERE id = ${id}
            `;
            const updatedRows = yield* sql<BotMemoryRow>`
              SELECT * FROM bot_memories WHERE id = ${id} LIMIT 1
            `;
            return updatedRows[0] === undefined ? null : rowToItem(updatedRows[0]);
          }),
        )
        .pipe(Effect.mapError((error) => (isBotMemoryError(error) ? error : ioError(error))));
    },
  );

  const markSuperseded: BotMemoryStore["Service"]["markSuperseded"] = Effect.fn(
    "BotMemoryStore.markSuperseded",
  )(function* (input) {
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* ensureHlcInitialized();
          const rows = yield* sql<BotMemoryRow>`
            SELECT * FROM bot_memories
            WHERE id = ${input.oldId} AND status IN ('active', 'paused')
            LIMIT 1
          `;
          const existing = rows[0];
          if (existing === undefined) return;
          const hlc = advanceMonotonicHlc(input.hlcPhysicalMs, existing);
          yield* sql`
            UPDATE bot_memories
            SET status = 'superseded',
                superseded_by = ${input.newId},
                pinned = 0,
                hlc_physical_ms = ${hlc.physicalMs},
                hlc_logical = ${hlc.logical},
                hlc_environment_id = ${input.hlcEnvironmentId},
                updated_at = ${input.nowIso}
            WHERE id = ${input.oldId} AND status IN ('active', 'paused')
          `;
        }),
      )
      .pipe(Effect.mapError(ioError));
  });

  const softDelete: BotMemoryStore["Service"]["softDelete"] = Effect.fn(
    "BotMemoryStore.softDelete",
  )(function* (input) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* ensureHlcInitialized();
          const rows = yield* sql<BotMemoryRow>`
            SELECT * FROM bot_memories WHERE id = ${input.id} LIMIT 1
          `;
          const existing = rows[0];
          if (existing === undefined || existing.status === "deleted") return false;
          const hlc = advanceMonotonicHlc(input.hlcPhysicalMs, existing);
          yield* sql`
            UPDATE bot_memories
            SET status = 'deleted',
                pinned = 0,
                deleted_at = ${input.nowIso},
                hlc_physical_ms = ${hlc.physicalMs},
                hlc_logical = ${hlc.logical},
                hlc_environment_id = ${input.hlcEnvironmentId},
                updated_at = ${input.nowIso}
            WHERE id = ${input.id}
          `;
          return true;
        }),
      )
      .pipe(Effect.mapError(ioError));
  });

  const recordRecall: BotMemoryStore["Service"]["recordRecall"] = Effect.fn(
    "BotMemoryStore.recordRecall",
  )(function* (input) {
    if (input.memoryIds.length === 0) return;
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
          INSERT OR IGNORE INTO bot_memory_recall_log (id, thread_id, memory_ids_json, channel, created_at)
          VALUES (
            ${input.logId},
            ${input.threadId},
            ${encodeMemoryIdListJson(input.memoryIds)},
            ${input.channel},
            ${input.nowIso}
          )
        `;
          const insertedRows = yield* sql<{ readonly cnt: number }>`SELECT changes() AS cnt`;
          if (Number(insertedRows[0]?.cnt ?? 0) === 0) return;
          yield* sql`
          UPDATE bot_memories
          SET recall_count = recall_count + 1,
              last_recalled_at = ${input.nowIso}
          WHERE ${sql.in("id", input.memoryIds)}
        `;
          yield* sql`
          DELETE FROM bot_memory_recall_log
          WHERE id NOT IN (
            SELECT id FROM bot_memory_recall_log
            ORDER BY created_at DESC
            LIMIT ${MAX_RECALL_LOG_ROWS}
          )
        `;
        }),
      )
      .pipe(Effect.mapError(ioError));
  });

  const getRecentRecalledMemoryIds: BotMemoryStore["Service"]["getRecentRecalledMemoryIds"] =
    Effect.fn("BotMemoryStore.getRecentRecalledMemoryIds")(function* (threadId, limit) {
      const rows = yield* sql<{ readonly memory_ids_json: string }>`
        SELECT memory_ids_json
        FROM bot_memory_recall_log
        WHERE thread_id = ${threadId}
        ORDER BY created_at DESC
        LIMIT ${limit}
      `.pipe(Effect.mapError(ioError));
      const ids = new Set<BotMemoryId>();
      for (const row of rows) {
        const parsed = decodeMemoryIdListJson(row.memory_ids_json);
        if (Option.isSome(parsed)) {
          for (const entry of parsed.value) {
            if (entry.trim().length > 0) {
              ids.add(BotMemoryId.make(entry));
            }
          }
        }
      }
      return [...ids];
    });

  const applyFeedback: BotMemoryStore["Service"]["applyFeedback"] = Effect.fn(
    "BotMemoryStore.applyFeedback",
  )(function* (input) {
    if (input.ids.length === 0) return 0;
    const nowMs = input.hlcPhysicalMs ?? (Date.parse(input.nowIso) || 0);
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* ensureHlcInitialized();
          const rows = yield* sql<BotMemoryRow>`
            SELECT * FROM bot_memories
            WHERE status = 'active' AND ${sql.in("id", input.ids)}
          `;
          let updated = 0;
          for (const row of rows) {
            const hlc = advanceMonotonicHlc(nowMs, row);
            const hlcEnvId = input.hlcEnvironmentId;
            if (input.outcome === "helpful") {
              const nextConfidence = Math.min(1, Math.round((row.confidence + 0.04) * 100) / 100);
              yield* sql`
                UPDATE bot_memories
                SET helpful_count = helpful_count + 1,
                    confidence = ${nextConfidence},
                    hlc_physical_ms = ${hlc.physicalMs},
                    hlc_logical = ${hlc.logical},
                    hlc_environment_id = ${hlcEnvId},
                    updated_at = ${input.nowIso}
                WHERE id = ${row.id}
              `;
            } else {
              const nextContradicted = row.contradicted_count + 1;
              const nextConfidence = Math.max(0.1, Math.round((row.confidence - 0.18) * 100) / 100);
              // Auto-pause repeatedly contradicted unverified bot observations so bad assumptions stop firing.
              const shouldPause = row.trust === "bot_observed" && nextContradicted >= 3;
              yield* sql`
                UPDATE bot_memories
                SET contradicted_count = ${nextContradicted},
                    confidence = ${nextConfidence},
                    status = ${shouldPause ? "paused" : row.status},
                    pinned = ${shouldPause ? 0 : row.pinned},
                    hlc_physical_ms = ${hlc.physicalMs},
                    hlc_logical = ${hlc.logical},
                    hlc_environment_id = ${hlcEnvId},
                    updated_at = ${input.nowIso}
                WHERE id = ${row.id}
              `;
            }
            updated += 1;
          }
          return updated;
        }),
      )
      .pipe(Effect.mapError(ioError));
  });

  const rewardThreadHandoffs: BotMemoryStore["Service"]["rewardThreadHandoffs"] = Effect.fn(
    "BotMemoryStore.rewardThreadHandoffs",
  )(function* (input) {
    const nowMs = input.hlcPhysicalMs ?? (Date.parse(input.nowIso) || 0);
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* ensureHlcInitialized();
          const rows = yield* sql<{
            readonly id: string;
            readonly memory_ids_json: string;
          }>`
            SELECT id, memory_ids_json
            FROM bot_memory_recall_log
            WHERE thread_id = ${input.threadId}
              AND channel IN ('handoff:auto', 'handoff:router_selected')
          `;
          if (rows.length === 0) return 0;

          const logIds = rows.map((row) => row.id);
          const memoryIds = new Set<BotMemoryId>();
          for (const row of rows) {
            const parsed = decodeMemoryIdListJson(row.memory_ids_json);
            if (Option.isSome(parsed)) {
              for (const entry of parsed.value) {
                if (entry.trim().length > 0) memoryIds.add(BotMemoryId.make(entry));
              }
            }
          }

          yield* sql`
            UPDATE bot_memory_recall_log
            SET channel = channel || ':rewarded'
            WHERE ${sql.in("id", logIds)}
          `;
          if (memoryIds.size === 0) return 0;

          const ids = [...memoryIds];
          const items = yield* sql<BotMemoryRow>`
            SELECT * FROM bot_memories
            WHERE status = 'active' AND ${sql.in("id", ids)}
          `;
          let updated = 0;
          for (const row of items) {
            const hlc = advanceMonotonicHlc(nowMs, row);
            const nextConfidence = Math.min(1, Math.round((row.confidence + 0.04) * 100) / 100);
            yield* sql`
              UPDATE bot_memories
              SET helpful_count = helpful_count + 1,
                  confidence = ${nextConfidence},
                  hlc_physical_ms = ${hlc.physicalMs},
                  hlc_logical = ${hlc.logical},
                  hlc_environment_id = ${input.hlcEnvironmentId},
                  updated_at = ${input.nowIso}
              WHERE id = ${row.id}
            `;
            updated += 1;
          }
          return updated;
        }),
      )
      .pipe(Effect.mapError(ioError));
  });

  const rewardManualMessageHandoffs: BotMemoryStore["Service"]["rewardManualMessageHandoffs"] =
    Effect.fn("BotMemoryStore.rewardManualMessageHandoffs")(function* (input) {
      if (input.memoryIds.length === 0) return 0;
      const nowMs = input.hlcPhysicalMs ?? (Date.parse(input.nowIso) || 0);
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* ensureHlcInitialized();
            // Shares the exact `bot_memory_recall_log.id` primary key with `packForHandoff`,
            // so logged handoffs and repeated completions are atomically deduplicated per event.
            yield* sql`
              INSERT OR IGNORE INTO bot_memory_recall_log (id, thread_id, memory_ids_json, channel, created_at)
              VALUES (
                ${input.claimId},
                ${input.threadId},
                ${encodeMemoryIdListJson(input.memoryIds)},
                'handoff:manual:rewarded',
                ${input.nowIso}
              )
            `;
            const claimedRows = yield* sql<{ readonly cnt: number }>`SELECT changes() AS cnt`;
            if (Number(claimedRows[0]?.cnt ?? 0) === 0) return 0;

            const items = yield* sql<BotMemoryRow>`
              SELECT * FROM bot_memories
              WHERE status = 'active' AND ${sql.in("id", input.memoryIds)}
            `;
            let updated = 0;
            for (const row of items) {
              const hlc = advanceMonotonicHlc(nowMs, row);
              const nextConfidence = Math.min(1, Math.round((row.confidence + 0.04) * 100) / 100);
              yield* sql`
                UPDATE bot_memories
                SET helpful_count = helpful_count + 1,
                    confidence = ${nextConfidence},
                    hlc_physical_ms = ${hlc.physicalMs},
                    hlc_logical = ${hlc.logical},
                    hlc_environment_id = ${input.hlcEnvironmentId},
                    updated_at = ${input.nowIso}
                WHERE id = ${row.id}
              `;
              updated += 1;
            }
            return updated;
          }),
        )
        .pipe(Effect.mapError(ioError));
    });

  const withdrawSharedAndInsertPrivate: BotMemoryStore["Service"]["withdrawSharedAndInsertPrivate"] =
    Effect.fn("BotMemoryStore.withdrawSharedAndInsertPrivate")(function* (input) {
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* ensureHlcInitialized();
            const rows = yield* sql<BotMemoryRow>`
              SELECT * FROM bot_memories WHERE id = ${input.oldId} LIMIT 1
            `;
            const oldRow = rows[0];
            if (oldRow === undefined || oldRow.status === "deleted") return null;
            if (
              input.expectedUpdatedAt !== undefined &&
              oldRow.updated_at !== input.expectedUpdatedAt
            ) {
              return yield* new BotMemoryError({ reason: "conflict" });
            }

            const tombstoneHlc = advanceMonotonicHlc(input.hlcPhysicalMs, oldRow);
            yield* sql`
              UPDATE bot_memories
              SET status = 'deleted',
                  pinned = 0,
                  summary = '[deleted]',
                  detail = '',
                  cjk_bigrams = '',
                  embedding_model = NULL,
                  embedding_dim = NULL,
                  embedding_i8 = NULL,
                  embedding_scale = NULL,
                  embedding_updated_at = NULL,
                  deleted_at = ${input.nowIso},
                  hlc_physical_ms = ${tombstoneHlc.physicalMs},
                  hlc_logical = ${tombstoneHlc.logical},
                  hlc_environment_id = ${input.hlcEnvironmentId},
                  updated_at = ${input.nowIso}
              WHERE id = ${input.oldId}
            `;

            const newHlc = advanceMonotonicHlc(input.newRow.hlcPhysicalMs);
            const bigrams = computeMemoryCjkBigrams(input.newRow.summary, input.newRow.detail);
            yield* sql`
              INSERT INTO bot_memories (
                id, scope_kind, scope_key, kind, summary, detail, cjk_bigrams,
                pinned, status, superseded_by, trust, confidence,
                recall_count, helpful_count, contradicted_count, last_recalled_at,
                source_thread_id, source_run_id, source_environment_id,
                propagation_policy, propagation_explicit, hlc_physical_ms, hlc_logical, hlc_environment_id,
                created_at, updated_at, deleted_at
              ) VALUES (
                ${input.newRow.id}, ${input.newRow.scopeKind}, ${input.newRow.scopeKey}, ${input.newRow.kind},
                ${input.newRow.summary}, ${input.newRow.detail}, ${bigrams},
                ${input.newRow.pinned ? 1 : 0}, ${input.newRow.status}, ${input.newRow.supersededBy},
                ${input.newRow.trust}, ${input.newRow.confidence},
                ${oldRow.recall_count}, ${oldRow.helpful_count}, ${oldRow.contradicted_count}, ${oldRow.last_recalled_at},
                ${input.newRow.sourceThreadId}, ${input.newRow.sourceRunId}, ${input.newRow.sourceEnvironmentId},
                ${input.newRow.propagationPolicy}, ${input.newRow.propagationExplicit ? 1 : 0}, ${newHlc.physicalMs}, ${newHlc.logical}, ${input.newRow.hlcEnvironmentId},
                ${oldRow.created_at}, ${input.nowIso}, NULL
              )
            `;
            const inserted = yield* sql<BotMemoryRow>`
              SELECT * FROM bot_memories WHERE id = ${input.newRow.id} LIMIT 1
            `;
            return inserted[0] === undefined ? null : rowToItem(inserted[0]);
          }),
        )
        .pipe(Effect.mapError((error) => (isBotMemoryError(error) ? error : ioError(error))));
    });

  const listExplicitPrivateIds: BotMemoryStore["Service"]["listExplicitPrivateIds"] = Effect.fn(
    "BotMemoryStore.listExplicitPrivateIds",
  )(function* () {
    const rows = yield* sql<{ readonly id: string }>`
      SELECT id FROM bot_memories
      WHERE status = 'active'
        AND propagation_explicit = 1
        AND propagation_policy != 'trusted-all'
    `.pipe(Effect.mapError(ioError));
    return new Set(rows.map((row) => row.id));
  });

  const reconcileFromMarkdown: BotMemoryStore["Service"]["reconcileFromMarkdown"] = Effect.fn(
    "BotMemoryStore.reconcileFromMarkdown",
  )(function* (input) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* ensureHlcInitialized();
          const existingRows = yield* sql<BotMemoryRow>`
            SELECT * FROM bot_memories
            WHERE status = 'active'
            ORDER BY pinned DESC, updated_at DESC, id ASC
            LIMIT ${input.exportLimit}
          `;
          const existingActive = existingRows.map(rowToItem);
          const existingRowById = new Map(existingRows.map((row) => [row.id, row] as const));
          const initialExplicitPrivateIds = new Set(
            existingRows
              .filter(
                (row) => row.propagation_explicit !== 0 && row.propagation_policy !== "trusted-all",
              )
              .map((row) => row.id),
          );

          if (input.validateCurrentItems !== undefined) {
            yield* input.validateCurrentItems(existingActive, initialExplicitPrivateIds);
          }

          const existingQueues = new Map<string, Array<BotMemoryItem>>();
          for (const item of existingActive) {
            const key = `${item.scopeKind}\0${item.scopeKey}\0${item.summary.toLowerCase()}`;
            const list = existingQueues.get(key) ?? [];
            list.push(item);
            existingQueues.set(key, list);
          }

          const matchedIds = new Set<BotMemoryId>();
          const reembedIds: Array<BotMemoryId> = [];
          let changed = false;

          for (const entry of input.entries) {
            const key = `${entry.scopeKind}\0${entry.scopeKey}\0${entry.summary.toLowerCase()}`;
            const queue = existingQueues.get(key);
            let existing: BotMemoryItem | undefined;
            if (queue !== undefined && queue.length > 0) {
              const exactPrivacyAndDetailIdx = queue.findIndex(
                (candidate) =>
                  initialExplicitPrivateIds.has(candidate.id) === entry.localOnly &&
                  candidate.detail === entry.detail,
              );
              const exactPrivacyIdx =
                exactPrivacyAndDetailIdx >= 0
                  ? exactPrivacyAndDetailIdx
                  : queue.findIndex(
                      (candidate) =>
                        initialExplicitPrivateIds.has(candidate.id) === entry.localOnly,
                    );
              const matchIdx = exactPrivacyIdx >= 0 ? exactPrivacyIdx : 0;
              existing = queue.splice(matchIdx, 1)[0];
            }
            if (existing !== undefined) {
              matchedIds.add(existing.id);
              const existingRow = existingRowById.get(existing.id);
              const nextAllowsSync =
                entry.scopeKind !== "env" &&
                entry.kind !== "episode" &&
                !(entry.scopeKind === "repo" && entry.scopeKey.startsWith("folder:"));
              const nextPropagation: BotMemoryPropagationPolicy =
                entry.localOnly || !nextAllowsSync ? "local-only" : existing.propagationPolicy;
              const nextExplicit =
                entry.localOnly || (existingRow?.propagation_explicit ?? 0) !== 0;

              // Withdrawing a shared record into a private kind/policy tombstones the shared ID
              // and inserts a separate private identity so peers remove the old shared copy.
              if (
                existing.propagationPolicy === "trusted-all" &&
                nextPropagation !== "trusted-all"
              ) {
                const tombstoneHlc = advanceMonotonicHlc(input.nowMs, existingRow);
                yield* sql`
                  UPDATE bot_memories
                  SET status = 'deleted',
                      pinned = 0,
                      summary = '[deleted]',
                      detail = '',
                      cjk_bigrams = '',
                      embedding_model = NULL,
                      embedding_dim = NULL,
                      embedding_i8 = NULL,
                      embedding_scale = NULL,
                      embedding_updated_at = NULL,
                      deleted_at = ${input.nowIso},
                      hlc_physical_ms = ${tombstoneHlc.physicalMs},
                      hlc_logical = ${tombstoneHlc.logical},
                      hlc_environment_id = ${input.selfEnvironmentId},
                      updated_at = ${input.nowIso}
                  WHERE id = ${existing.id}
                `;
                const newHlc = advanceMonotonicHlc(input.nowMs);
                const bigrams = computeMemoryCjkBigrams(entry.summary, entry.detail);
                yield* sql`
                  INSERT INTO bot_memories (
                    id, scope_kind, scope_key, kind, summary, detail, cjk_bigrams,
                    pinned, status, superseded_by, trust, confidence,
                    recall_count, helpful_count, contradicted_count, last_recalled_at,
                    source_thread_id, source_run_id, source_environment_id,
                    propagation_policy, propagation_explicit, hlc_physical_ms, hlc_logical, hlc_environment_id,
                    created_at, updated_at, deleted_at
                  ) VALUES (
                    ${entry.id}, ${entry.scopeKind}, ${entry.scopeKey}, ${entry.kind},
                    ${entry.summary}, ${entry.detail}, ${bigrams},
                    ${entry.pinned ? 1 : 0}, 'active', NULL,
                    ${existing.trust}, ${existing.confidence},
                    ${existingRow?.recall_count ?? 0}, ${existingRow?.helpful_count ?? 0},
                    ${existingRow?.contradicted_count ?? 0}, ${existingRow?.last_recalled_at ?? null},
                    ${existingRow?.source_thread_id ?? null}, ${existingRow?.source_run_id ?? null},
                    ${input.selfEnvironmentId},
                    ${nextPropagation}, ${entry.localOnly ? 1 : 0},
                    ${newHlc.physicalMs}, ${newHlc.logical}, ${input.selfEnvironmentId},
                    ${existingRow?.created_at ?? input.nowIso}, ${input.nowIso}, NULL
                  )
                `;
                changed = true;
                reembedIds.push(entry.id);
                continue;
              }

              const summaryChanged = entry.summary !== existing.summary;
              const detailChanged = entry.detail !== existing.detail;
              const textChanged = summaryChanged || detailChanged;
              const metaChanged =
                entry.kind !== existing.kind ||
                entry.pinned !== existing.pinned ||
                nextPropagation !== existing.propagationPolicy ||
                nextExplicit !== ((existingRow?.propagation_explicit ?? 0) !== 0) ||
                textChanged;
              if (metaChanged) {
                const hlc = advanceMonotonicHlc(input.nowMs, existingRow);
                const bigrams = computeMemoryCjkBigrams(entry.summary, entry.detail);
                yield* sql`
                  UPDATE bot_memories
                  SET kind = ${entry.kind},
                      summary = ${entry.summary},
                      detail = ${entry.detail},
                      cjk_bigrams = ${bigrams},
                      pinned = ${entry.pinned ? 1 : 0},
                      propagation_policy = ${nextPropagation},
                      propagation_explicit = ${nextExplicit ? 1 : 0},
                      hlc_physical_ms = ${hlc.physicalMs},
                      hlc_logical = ${hlc.logical},
                      hlc_environment_id = ${input.selfEnvironmentId},
                      updated_at = ${input.nowIso}${
                        textChanged
                          ? sql`,
                      embedding_model = NULL,
                      embedding_dim = NULL,
                      embedding_i8 = NULL,
                      embedding_scale = NULL,
                      embedding_updated_at = NULL`
                          : sql``
                      }
                  WHERE id = ${existing.id}
                `;
                changed = true;
                if (textChanged) reembedIds.push(existing.id);
              }
              continue;
            }

            const hlc = advanceMonotonicHlc(input.nowMs);
            const bigrams = computeMemoryCjkBigrams(entry.summary, entry.detail);
            yield* sql`
              INSERT INTO bot_memories (
                id, scope_kind, scope_key, kind, summary, detail, cjk_bigrams,
                pinned, status, superseded_by, trust, confidence,
                recall_count, helpful_count, contradicted_count, last_recalled_at,
                source_thread_id, source_run_id, source_environment_id,
                propagation_policy, propagation_explicit, hlc_physical_ms, hlc_logical, hlc_environment_id,
                created_at, updated_at, deleted_at
              ) VALUES (
                ${entry.id}, ${entry.scopeKind}, ${entry.scopeKey}, ${entry.kind},
                ${entry.summary}, ${entry.detail}, ${bigrams},
                ${entry.pinned ? 1 : 0}, 'active', NULL,
                'user_explicit', 0.95,
                0, 0, 0, NULL,
                NULL, NULL, ${input.selfEnvironmentId},
                ${entry.propagationPolicy}, ${entry.localOnly ? 1 : 0}, ${hlc.physicalMs}, ${hlc.logical}, ${input.selfEnvironmentId},
                ${input.nowIso}, ${input.nowIso}, NULL
              )
            `;
            changed = true;
            reembedIds.push(entry.id);
          }

          for (const item of existingActive) {
            if (matchedIds.has(item.id)) continue;
            const existingRow = existingRowById.get(item.id);
            const hlc = advanceMonotonicHlc(input.nowMs, existingRow);
            yield* sql`
              UPDATE bot_memories
              SET status = 'deleted',
                  pinned = 0,
                  deleted_at = ${input.nowIso},
                  hlc_physical_ms = ${hlc.physicalMs},
                  hlc_logical = ${hlc.logical},
                  hlc_environment_id = ${input.selfEnvironmentId},
                  updated_at = ${input.nowIso}
              WHERE id = ${item.id}
            `;
            changed = true;
          }

          // Enforce L0 pin cap atomically inside the same transaction.
          const pinnedRows = yield* sql<BotMemoryRow>`
            SELECT * FROM bot_memories
            WHERE status = 'active' AND pinned = 1
            ORDER BY updated_at DESC, id ASC
          `;
          if (pinnedRows.length > BOT_MEMORY_MAX_PINNED) {
            for (const overflow of pinnedRows.slice(BOT_MEMORY_MAX_PINNED)) {
              const hlc = advanceMonotonicHlc(input.nowMs, overflow);
              yield* sql`
                UPDATE bot_memories
                SET pinned = 0,
                    hlc_physical_ms = ${hlc.physicalMs},
                    hlc_logical = ${hlc.logical},
                    hlc_environment_id = ${input.selfEnvironmentId},
                    updated_at = ${input.nowIso}
                WHERE id = ${overflow.id}
              `;
              changed = true;
            }
          }

          const finalRows = yield* sql<BotMemoryRow>`
            SELECT * FROM bot_memories
            WHERE status = 'active'
            ORDER BY pinned DESC, updated_at DESC, id ASC
            LIMIT ${input.exportLimit}
          `;
          const finalExplicitPrivateIds = new Set(
            finalRows
              .filter(
                (row) => row.propagation_explicit !== 0 && row.propagation_policy !== "trusted-all",
              )
              .map((row) => row.id),
          );
          return {
            activeItems: finalRows.map(rowToItem),
            explicitPrivateIds: finalExplicitPrivateIds,
            changed,
            reembedIds,
          };
        }),
      )
      .pipe(Effect.mapError((error) => (isBotMemoryError(error) ? error : ioError(error))));
  });

  const listPortableForSync: BotMemoryStore["Service"]["listPortableForSync"] = Effect.fn(
    "BotMemoryStore.listPortableForSync",
  )(function* (input) {
    const cappedLimit = Math.min(BOT_MEMORY_SYNC_MAX_RECORDS, Math.max(1, input?.limit ?? 500));
    const afterId = input?.afterId ?? null;
    const rows = yield* sql<BotMemoryRow>`
      SELECT * FROM bot_memories
      WHERE propagation_policy = 'trusted-all'
        AND scope_kind != 'env'
        AND kind != 'episode'
        AND NOT (scope_kind = 'repo' AND scope_key LIKE 'folder:%')
        ${afterId !== null ? sql`AND id > ${afterId}` : sql``}
      ORDER BY id ASC
      LIMIT ${cappedLimit + 1}
    `.pipe(Effect.mapError(ioError));
    const hasMore = rows.length > cappedLimit;
    const pageRows = hasMore ? rows.slice(0, cappedLimit) : rows;
    const records = pageRows.map(rowToSyncRecord);
    const lastRecord = records[records.length - 1];
    return {
      records,
      nextAfterId: hasMore && lastRecord !== undefined ? lastRecord.id : null,
    };
  });

  const promoteLocalPortableMemories: BotMemoryStore["Service"]["promoteLocalPortableMemories"] =
    Effect.fn("BotMemoryStore.promoteLocalPortableMemories")(function* (input) {
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* ensureHlcInitialized();
            const rows = yield* sql<BotMemoryRow>`
              SELECT * FROM bot_memories
              WHERE propagation_policy = 'local-only'
                AND propagation_explicit = 0
                AND status IN ('active', 'paused')
                AND scope_kind != 'env'
                AND kind != 'episode'
                AND NOT (scope_kind = 'repo' AND scope_key LIKE 'folder:%')
            `;
            let count = 0;
            for (const row of rows) {
              const hlc = advanceMonotonicHlc(input.hlcPhysicalMs, row);
              yield* sql`
                UPDATE bot_memories
                SET propagation_policy = 'trusted-all',
                    hlc_physical_ms = ${hlc.physicalMs},
                    hlc_logical = ${hlc.logical},
                    hlc_environment_id = ${input.hlcEnvironmentId},
                    updated_at = ${input.nowIso}
                WHERE id = ${row.id}
              `;
              count += 1;
            }
            return count;
          }),
        )
        .pipe(Effect.mapError(ioError));
    });

  const reconcilePinBudgetInTransaction = Effect.fnUntraced(function* (input: {
    readonly selfEnvironmentId: EnvironmentId;
    readonly nowMs: number;
    readonly nowIso: IsoDateTime;
  }) {
    let unpinnedPortableCount = 0;
    const pinnedRows = yield* sql<BotMemoryRow>`
      SELECT * FROM bot_memories
      WHERE status = 'active' AND pinned = 1
      ORDER BY hlc_physical_ms DESC, hlc_logical DESC, hlc_environment_id DESC, id DESC
    `;
    if (pinnedRows.length > BOT_MEMORY_MAX_PINNED) {
      for (const overflow of pinnedRows.slice(BOT_MEMORY_MAX_PINNED)) {
        const hlc = advanceMonotonicHlc(input.nowMs, overflow);
        yield* sql`
          UPDATE bot_memories
          SET pinned = 0,
              hlc_physical_ms = ${hlc.physicalMs},
              hlc_logical = ${hlc.logical},
              hlc_environment_id = ${input.selfEnvironmentId},
              updated_at = ${input.nowIso}
          WHERE id = ${overflow.id}
        `;
        if (overflow.propagation_policy === "trusted-all") {
          unpinnedPortableCount += 1;
        }
      }
    }
    return unpinnedPortableCount;
  });

  const reconcilePinBudget: BotMemoryStore["Service"]["reconcilePinBudget"] = Effect.fn(
    "BotMemoryStore.reconcilePinBudget",
  )(function* (input) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* ensureHlcInitialized();
          const unpinnedPortableCount = yield* reconcilePinBudgetInTransaction(input);
          return { unpinnedPortableCount };
        }),
      )
      .pipe(Effect.mapError(ioError));
  });

  const applyRemoteSyncRecords: BotMemoryStore["Service"]["applyRemoteSyncRecords"] = Effect.fn(
    "BotMemoryStore.applyRemoteSyncRecords",
  )(function* (input) {
    if (input.records.length === 0 && input.forceReconcilePins !== true) {
      return { appliedCount: 0, reembedIds: [], unpinnedPortableCount: 0 };
    }
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* ensureHlcInitialized();
          let appliedCount = 0;
          const reembedIds: Array<BotMemoryId> = [];

          for (const record of input.records.slice(0, BOT_MEMORY_SYNC_MAX_RECORDS)) {
            if (!isBotMemoryRecordPortable(record)) continue;
            const isDeleted = record.status === "deleted";
            const summary = isDeleted ? "[deleted]" : normalizeMemorySummary(record.summary);
            if (summary.length === 0) continue;
            const safeSummary = summary;
            const safeDetail = isDeleted ? "" : normalizeMemoryDetail(record.detail);
            const bigrams = isDeleted ? "" : computeMemoryCjkBigrams(safeSummary, safeDetail);

            const existingRows = yield* sql<BotMemoryRow>`
              SELECT * FROM bot_memories WHERE id = ${record.id} LIMIT 1
            `;
            const existing = existingRows[0];

            if (existing === undefined) {
              yield* sql`
                INSERT INTO bot_memories (
                  id, scope_kind, scope_key, kind, summary, detail, cjk_bigrams,
                  pinned, status, superseded_by, trust, confidence,
                  recall_count, helpful_count, contradicted_count, last_recalled_at,
                  source_thread_id, source_run_id, source_environment_id,
                  propagation_policy, hlc_physical_ms, hlc_logical, hlc_environment_id,
                  created_at, updated_at, deleted_at
                ) VALUES (
                  ${record.id}, ${record.scopeKind}, ${record.scopeKey}, ${record.kind},
                  ${safeSummary}, ${safeDetail}, ${bigrams},
                  ${record.pinned ? 1 : 0}, ${record.status}, ${record.supersededBy},
                  ${record.trust}, ${record.confidence},
                  0, 0, 0, NULL,
                  NULL, NULL, ${record.sourceEnvironmentId},
                  ${record.propagationPolicy}, ${record.hlcPhysicalMs}, ${record.hlcLogical},
                  ${record.hlcEnvironmentId},
                  ${record.createdAt}, ${record.updatedAt}, ${record.deletedAt}
                )
              `;
              observeHlc(record.hlcPhysicalMs, record.hlcLogical);
              appliedCount += 1;
              if (record.status === "active") reembedIds.push(record.id);
              continue;
            }

            // Never let an inbound remote record overwrite an existing active/paused non-portable record.
            const existingPortable = isBotMemoryRecordPortable({
              scopeKind: existing.scope_kind as BotMemoryScopeKind,
              scopeKey: existing.scope_key,
              kind: existing.kind as BotMemoryKind,
              propagationPolicy: existing.propagation_policy as BotMemoryPropagationPolicy,
            });
            if (!existingPortable && existing.status !== "deleted") {
              continue;
            }

            const hlcCmp = compareBotMemoryHlc(record, {
              hlcPhysicalMs: Math.max(0, Math.trunc(Number(existing.hlc_physical_ms ?? 0))),
              hlcLogical: Math.max(0, Math.trunc(Number(existing.hlc_logical ?? 0))),
              hlcEnvironmentId: EnvironmentId.make(existing.hlc_environment_id),
            });
            if (hlcCmp <= 0) continue;

            const textChanged = safeSummary !== existing.summary || safeDetail !== existing.detail;
            const clearEmbedding = textChanged || record.status !== "active";

            yield* sql`
              UPDATE bot_memories
              SET scope_kind = ${record.scopeKind},
                  scope_key = ${record.scopeKey},
                  kind = ${record.kind},
                  summary = ${safeSummary},
                  detail = ${safeDetail},
                  cjk_bigrams = ${bigrams},
                  pinned = ${record.pinned ? 1 : 0},
                  status = ${record.status},
                  superseded_by = ${record.supersededBy},
                  trust = ${record.trust},
                  confidence = ${record.confidence},
                  propagation_policy = ${record.propagationPolicy},
                  hlc_physical_ms = ${record.hlcPhysicalMs},
                  hlc_logical = ${record.hlcLogical},
                  hlc_environment_id = ${record.hlcEnvironmentId},
                  updated_at = ${record.updatedAt},
                  deleted_at = ${record.deletedAt}${
                    clearEmbedding
                      ? sql`,
                  embedding_model = NULL,
                  embedding_dim = NULL,
                  embedding_i8 = NULL,
                  embedding_scale = NULL,
                  embedding_updated_at = NULL`
                      : sql``
                  }
              WHERE id = ${record.id}
            `;
            observeHlc(record.hlcPhysicalMs, record.hlcLogical);
            appliedCount += 1;
            if (record.status === "active" && (textChanged || existing.status !== "active")) {
              reembedIds.push(record.id);
            }
          }

          // Only reconcile L0 pin budget once a complete snapshot/batch sequence has merged.
          const unpinnedPortableCount =
            (appliedCount > 0 || input.forceReconcilePins === true) && input.reconcilePins !== false
              ? yield* reconcilePinBudgetInTransaction(input)
              : 0;

          return { appliedCount, reembedIds, unpinnedPortableCount };
        }),
      )
      .pipe(Effect.mapError(ioError));
  });

  const getMeta: BotMemoryStore["Service"]["getMeta"] = Effect.fn("BotMemoryStore.getMeta")(
    function* () {
      const rows = yield* sql<{
        readonly legacy_imported_at: string | null;
        readonly last_dream_at: string | null;
        readonly last_capture_at: string | null;
      }>`
        SELECT legacy_imported_at, last_dream_at, last_capture_at
        FROM bot_memory_meta
        WHERE id = 1
        LIMIT 1
      `.pipe(Effect.mapError(ioError));
      const row = rows[0];
      return {
        legacyImportedAt:
          row?.legacy_imported_at == null ? null : IsoDateTime.make(row.legacy_imported_at),
        lastDreamAt: row?.last_dream_at == null ? null : IsoDateTime.make(row.last_dream_at),
        lastCaptureAt: row?.last_capture_at == null ? null : IsoDateTime.make(row.last_capture_at),
      };
    },
  );

  const updateMeta: BotMemoryStore["Service"]["updateMeta"] = Effect.fn(
    "BotMemoryStore.updateMeta",
  )(function* (patch) {
    yield* sql`INSERT OR IGNORE INTO bot_memory_meta (id) VALUES (1)`;
    if (patch.legacyImportedAt !== undefined) {
      yield* sql`
          UPDATE bot_memory_meta SET legacy_imported_at = ${patch.legacyImportedAt} WHERE id = 1
        `;
    }
    if (patch.lastDreamAt !== undefined) {
      yield* sql`
          UPDATE bot_memory_meta SET last_dream_at = ${patch.lastDreamAt} WHERE id = 1
        `;
    }
    if (patch.lastCaptureAt !== undefined) {
      yield* sql`
          UPDATE bot_memory_meta SET last_capture_at = ${patch.lastCaptureAt} WHERE id = 1
        `;
    }
  }, Effect.mapError(ioError));

  return BotMemoryStore.of({
    getById,
    getByIds,
    list,
    listPinned,
    listActiveInScopes,
    listActiveEmbeddingVectorsInScopes,
    updateEmbedding,
    clearAllEmbeddings,
    listNeedingEmbedding,
    countIndexedForModel,
    searchFtsCandidates,
    getScopeCounts,
    insert,
    update,
    markSuperseded,
    softDelete,
    recordRecall,
    getRecentRecalledMemoryIds,
    applyFeedback,
    rewardThreadHandoffs,
    rewardManualMessageHandoffs,
    withdrawSharedAndInsertPrivate,
    listExplicitPrivateIds,
    reconcileFromMarkdown,
    listPortableForSync,
    promoteLocalPortableMemories,
    applyRemoteSyncRecords,
    reconcilePinBudget,
    getMeta,
    updateMeta,
  });
});

export const layer = Layer.effect(BotMemoryStore, make);
