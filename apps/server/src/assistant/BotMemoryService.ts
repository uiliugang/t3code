import {
  BOT_MEMORY_AUTO_HANDOFF_MAX_CHARS,
  BOT_MEMORY_AUTO_HANDOFF_MAX_ITEMS,
  BOT_MEMORY_AUTO_HANDOFF_MIN_SCORE,
  BOT_MEMORY_HANDOFF_MAX_CHARS,
  BOT_MEMORY_HANDOFF_MAX_ITEMS,
  BOT_MEMORY_MAX_PINNED,
  BOT_MEMORY_SEARCH_DEFAULT_LIMIT,
  BOT_MEMORY_SEARCH_DEFAULT_MIN_SCORE,
  type BotMemoryEmbeddingStatus,
  BotMemoryError,
  BotMemoryId,
  type BotMemoryItem,
  type BotMemoryKind,
  type BotMemoryListInput,
  type BotMemoryListResult,
  type BotMemoryMutateInput,
  type BotMemoryMutateResult,
  type BotMemoryPackInput,
  type BotMemoryPackResult,
  type BotMemoryPropagationPolicy,
  type BotMemoryScopeKind,
  type BotMemorySearchInput,
  type BotMemorySearchResult,
  type BotMemorySummarySnapshot,
  type BotMemorySyncPayload,
  type BotMemorySyncResult,
  type BotMemoryTrust,
  type EnvironmentId,
  IsoDateTime,
  type ProjectId,
  type TagId,
  type ThreadId,
  resolveCanonicalTagIds,
  resolveRepositoryKey,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TagService from "../tags/TagService.ts";
import { resolveBotWorkspaceDir } from "./botCharter.ts";
import {
  applyMmr,
  buildCorpusTermStats,
  createMemoryTextCache,
  extractHandoffSearchQuery,
  formatHandoffBlock,
  hasNearDuplicateConflict,
  higherMemoryTrust,
  mergeMemoryDetails,
  normalizeMemoryDetail,
  normalizeMemorySummary,
  parseMemoryMarkdownDocument,
  renderMemoriesAsMarkdown,
  scoreMemoryItem,
  scoreMemoryItemDetailed,
  toCompactMemoryItem,
  tokenJaccardSimilarity,
  tokenizeMemoryQuery,
  type ScoredMemoryCandidate,
} from "./botMemoryScoring.ts";
import * as BotMemoryEmbeddingService from "./BotMemoryEmbeddingService.ts";
import * as BotMemoryStore from "./BotMemoryStore.ts";
import {
  fuseHybridMemories,
  prescreenEmbeddings,
  type HybridFusionCandidate,
  type QuantizedEmbeddingInt8,
} from "./botMemoryVector.ts";

const NEAR_DUPLICATE_JACCARD_THRESHOLD = 0.85;
const EMBEDDING_BACKFILL_BATCH_SIZE = 32;
const EMBEDDING_BACKFILL_DEFAULT_LIMIT = 200;
const EMBEDDING_FORCE_REINDEX_MAX_LIMIT = 2_000;
const BOT_MEMORY_MARKDOWN_LIMIT = 500;
const HYBRID_VECTOR_PRESCREEN_MIN_TOP_K = 60;

function formatMemoryPassage(item: Pick<BotMemoryItem, "summary" | "detail">): string {
  return item.detail.trim().length > 0 ? `${item.summary}\n${item.detail}` : item.summary;
}

export interface ResolvedProjectMemoryScope {
  readonly repositoryKey: string | null;
  readonly tagIds: ReadonlyArray<TagId>;
}

export interface BotMemorySyncChangeEvent {
  readonly sourcePeerEnvironmentId?: EnvironmentId | undefined;
}

export class BotMemoryService extends Context.Service<
  BotMemoryService,
  {
    readonly ensureLegacyImported: () => Effect.Effect<void, BotMemoryError>;
    readonly resolveProjectScope: (
      projectId: ProjectId,
    ) => Effect.Effect<ResolvedProjectMemoryScope>;
    readonly list: (
      input?: BotMemoryListInput,
    ) => Effect.Effect<BotMemoryListResult, BotMemoryError>;
    readonly get: (id: BotMemoryId) => Effect.Effect<BotMemoryItem | null, BotMemoryError>;
    readonly search: (
      input: BotMemorySearchInput & { readonly projectId?: ProjectId | undefined },
    ) => Effect.Effect<BotMemorySearchResult, BotMemoryError>;
    readonly mutate: (
      input: Exclude<BotMemoryMutateInput, { readonly action: "dream" }>,
    ) => Effect.Effect<BotMemoryMutateResult, BotMemoryError>;
    readonly packForHandoff: (
      input: BotMemoryPackInput & {
        readonly projectId?: ProjectId | undefined;
        readonly title?: string | undefined;
      },
    ) => Effect.Effect<BotMemoryPackResult, BotMemoryError>;
    readonly recordHandoffRecall: (input: {
      readonly threadId: ThreadId;
      readonly memoryIds: ReadonlyArray<BotMemoryId>;
      readonly mode: "router_selected" | "auto";
      readonly handoffId?: string | undefined;
    }) => Effect.Effect<void>;
    readonly getL0Summary: () => Effect.Effect<BotMemorySummarySnapshot, BotMemoryError>;
    /** Read-only active/pinned counts for diagnostics without triggering legacy markdown import. */
    readonly getScopeCountsReadOnly: () => Effect.Effect<
      { readonly totalActive: number; readonly pinnedCount: number } | null,
      BotMemoryError
    >;
    readonly exportMarkdown: () => Effect.Effect<string, BotMemoryError>;
    readonly replaceFromMarkdown: (
      input:
        | string
        | {
            readonly content: string;
            readonly validateCurrentMarkdown?:
              | ((currentMarkdown: string) => Effect.Effect<void, BotMemoryError>)
              | undefined;
          },
    ) => Effect.Effect<string, BotMemoryError>;
    readonly exportSyncSnapshot: (afterId?: BotMemoryId | null) => Effect.Effect<
      {
        readonly records: BotMemorySyncPayload["records"];
        readonly nextAfterId: BotMemoryId | null;
      },
      BotMemoryError
    >;
    readonly promotePortableMemoriesForSync: () => Effect.Effect<number, BotMemoryError>;
    readonly applyRemoteSync: (
      payload: BotMemorySyncPayload,
      sourcePeerEnvironmentId?: EnvironmentId,
      options?: {
        readonly reconcilePins?: boolean | undefined;
        readonly isPullSnapshot?: boolean | undefined;
      },
    ) => Effect.Effect<BotMemorySyncResult, BotMemoryError>;
    readonly reconcileSyncPins: () => Effect.Effect<number, BotMemoryError>;
    readonly withSyncPull: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    readonly notifySyncChange: (sourcePeerEnvironmentId?: EnvironmentId) => Effect.Effect<void>;
    readonly syncChanges: Stream.Stream<BotMemorySyncChangeEvent>;
    readonly getEmbeddingStatus: () => Effect.Effect<BotMemoryEmbeddingStatus, BotMemoryError>;
    readonly backfillEmbeddings: (input?: {
      readonly limit?: number | undefined;
      readonly force?: boolean | undefined;
      readonly allowInstall?: boolean | undefined;
    }) => Effect.Effect<BotMemoryEmbeddingStatus, BotMemoryError>;
  }
>()("t3/assistant/BotMemoryService") {}

function defaultPropagationPolicy(
  scopeKind: BotMemoryScopeKind,
  scopeKey: string,
  kind: BotMemoryKind,
  syncEnabled: boolean,
): BotMemoryPropagationPolicy {
  if (!syncEnabled) return "local-only";
  if (scopeKind === "env" || kind === "episode") return "local-only";
  if (scopeKind === "repo" && scopeKey.startsWith("folder:")) return "local-only";
  return "trusted-all";
}

function normalizeScope(input: {
  readonly scopeKind?: BotMemoryScopeKind | undefined;
  readonly scopeKey?: string | undefined;
  readonly selfEnvironmentId: EnvironmentId;
  readonly canonicalTagId?: ((tagId: TagId) => TagId | null) | undefined;
}): { readonly scopeKind: BotMemoryScopeKind; readonly scopeKey: string } {
  const scopeKind = input.scopeKind ?? "global";
  if (scopeKind === "global") {
    return { scopeKind: "global", scopeKey: "global" };
  }
  if (scopeKind === "env") {
    return { scopeKind: "env", scopeKey: String(input.selfEnvironmentId) };
  }
  const rawKey = input.scopeKey?.trim() ?? "";
  if (rawKey.length === 0) {
    return { scopeKind: "global", scopeKey: "global" };
  }
  if (scopeKind === "tag" && input.canonicalTagId !== undefined) {
    const resolved = input.canonicalTagId(rawKey as TagId);
    return { scopeKind: "tag", scopeKey: String(resolved ?? rawKey) };
  }
  return { scopeKind, scopeKey: rawKey };
}

const make = Effect.gen(function* () {
  const store = yield* BotMemoryStore.BotMemoryStore;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const managedFolders = yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders);
  const projectService = yield* Effect.serviceOption(ProjectService.ProjectService);
  const tagService = yield* Effect.serviceOption(TagService.TagService);
  const embeddingService = yield* Effect.serviceOption(
    BotMemoryEmbeddingService.BotMemoryEmbeddingService,
  );
  const importMutex = yield* Semaphore.make(1);
  const backfillMutex = yield* Semaphore.make(1);
  const syncChangesPubSub = yield* PubSub.sliding<BotMemorySyncChangeEvent>(32);
  let legacyImportChecked = false;
  const INBOUND_SYNC_BATCH_TTL_MS = 30_000;
  let activeSyncPullCount = 0;
  let pendingPinReconcile = false;
  const activeInboundBatchPeers = new Map<EnvironmentId, number>();

  const pruneExpiredInboundBatches = (nowMs: number) => {
    for (const [peerId, seenAtMs] of activeInboundBatchPeers) {
      if (nowMs - seenAtMs > INBOUND_SYNC_BATCH_TTL_MS) {
        activeInboundBatchPeers.delete(peerId);
      }
    }
  };

  const notifySyncChange: BotMemoryService["Service"]["notifySyncChange"] = Effect.fnUntraced(
    function* (sourcePeerEnvironmentId) {
      yield* PubSub.publish(syncChangesPubSub, { sourcePeerEnvironmentId }).pipe(Effect.asVoid);
    },
  );

  const nowParts = Effect.fnUntraced(function* () {
    const now = yield* DateTime.now;
    return {
      nowMs: DateTime.toEpochMillis(now),
      nowIso: IsoDateTime.make(DateTime.formatIso(now)),
    };
  });

  const requireBotEnabled = Effect.fnUntraced(function* () {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError((cause) => new BotMemoryError({ reason: "io_failed", cause })),
    );
    if (!settings.botEnabled) {
      return yield* new BotMemoryError({ reason: "disabled" });
    }
    return settings;
  });

  const getSelfEnvId = Effect.fnUntraced(function* () {
    const descriptor = yield* environment.getDescriptor.pipe(
      Effect.mapError((cause) => new BotMemoryError({ reason: "io_failed", cause })),
    );
    return descriptor.environmentId;
  });

  const loadTagsMap = Effect.fnUntraced(function* () {
    if (Option.isNone(tagService)) return null;
    const snapshot = yield* tagService.value.snapshot.pipe(Effect.orElseSucceed(() => null));
    if (snapshot === null) return null;
    return {
      tagsById: new Map(snapshot.tags.map((tag) => [tag.id, tag] as const)),
      repositoryTags: snapshot.repositoryTags,
    };
  });

  const resolveProjectScope: BotMemoryService["Service"]["resolveProjectScope"] = Effect.fn(
    "BotMemoryService.resolveProjectScope",
  )(function* (projectId) {
    if (Option.isNone(projectService)) {
      return { repositoryKey: null, tagIds: [] };
    }
    const projectOpt = yield* projectService.value
      .getById(projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(projectOpt)) {
      return { repositoryKey: null, tagIds: [] };
    }
    const project = projectOpt.value;
    const selfEnvId = yield* environment.getDescriptor.pipe(
      Effect.map((d) => d.environmentId),
      Effect.orElseSucceed(() => null),
    );
    if (selfEnvId === null) {
      return { repositoryKey: null, tagIds: [] };
    }
    const repositoryKey = resolveRepositoryKey({
      environmentId: selfEnvId,
      workspaceRoot: project.workspaceRoot,
      repositoryIdentity: project.repositoryIdentity,
    });
    const tagData = yield* loadTagsMap();
    if (tagData === null) {
      return { repositoryKey, tagIds: [] };
    }
    const boundTagIds = tagData.repositoryTags
      .filter((binding) => binding.deletedAt === null && binding.repositoryKey === repositoryKey)
      .map((binding) => binding.tagId);
    const canonical = resolveCanonicalTagIds(boundTagIds, tagData.tagsById);
    return { repositoryKey, tagIds: canonical };
  });

  const ensureLegacyImported: BotMemoryService["Service"]["ensureLegacyImported"] = Effect.fn(
    "BotMemoryService.ensureLegacyImported",
  )(function* () {
    if (legacyImportChecked) return;
    yield* importMutex.withPermit(
      Effect.gen(function* () {
        if (legacyImportChecked) return;
        const meta = yield* store.getMeta();
        if (meta.legacyImportedAt !== null) {
          legacyImportChecked = true;
          return;
        }
        const { nowMs, nowIso } = yield* nowParts();
        const scratchRoot = Option.isSome(managedFolders)
          ? Option.getOrNull(yield* managedFolders.value.scratchRoot)
          : null;
        const botDir = resolveBotWorkspaceDir({ path, scratchRoot, baseDir: config.baseDir });
        const legacyPath = path.join(botDir, "MEMORY.md");
        const content = yield* fileSystem
          .readFileString(legacyPath)
          .pipe(Effect.orElseSucceed(() => null));

        if (content !== null && content.trim().length > 0) {
          const parsedDoc = parseMemoryMarkdownDocument(content);
          const selfEnvId = yield* getSelfEnvId();
          const tagData = yield* loadTagsMap();
          const canonicalTagId =
            tagData === null
              ? undefined
              : (tagId: TagId) => resolveCanonicalTagIds([tagId], tagData.tagsById)[0] ?? null;
          const [existing, explicitPrivateIds] = yield* Effect.all([
            store.list({ status: "active", limit: 500 }),
            store.listExplicitPrivateIds(),
          ]);
          const seenKeys = new Set(
            existing.map(
              (item) =>
                `${item.scopeKind}\0${item.scopeKey}\0${explicitPrivateIds.has(item.id) ? "local" : "default"}\0${item.summary.toLowerCase()}\0${item.detail.trim().toLowerCase()}`,
            ),
          );
          for (const entry of parsedDoc.entries) {
            const scope = normalizeScope({
              scopeKind: entry.scopeKind,
              scopeKey: entry.scopeKey,
              selfEnvironmentId: selfEnvId,
              canonicalTagId,
            });
            const dedupeKey = `${scope.scopeKind}\0${scope.scopeKey}\0${entry.localOnly ? "local" : "default"}\0${entry.summary.toLowerCase()}\0${entry.detail.trim().toLowerCase()}`;
            if (seenKeys.has(dedupeKey)) continue;
            seenKeys.add(dedupeKey);
            const id = BotMemoryId.make(
              yield* random
                .uuidV4()
                .pipe(
                  Effect.mapError((cause) => new BotMemoryError({ reason: "io_failed", cause })),
                ),
            );
            yield* store.insert({
              id,
              scopeKind: scope.scopeKind,
              scopeKey: scope.scopeKey,
              kind: entry.kind,
              summary: entry.summary,
              detail: entry.detail,
              pinned: entry.pinned,
              status: "active",
              supersededBy: null,
              trust: "user_explicit",
              confidence: 0.9,
              sourceThreadId: null,
              sourceRunId: null,
              sourceEnvironmentId: selfEnvId,
              propagationPolicy: "local-only",
              propagationExplicit: entry.localOnly,
              hlcPhysicalMs: nowMs,
              hlcLogical: 0,
              hlcEnvironmentId: selfEnvId,
              nowIso,
            });
          }
        }

        yield* store.updateMeta({ legacyImportedAt: nowIso });
        legacyImportChecked = true;
      }),
    );
  });

  const enforcePinBudget = Effect.fnUntraced(function* (
    excludeId: BotMemoryId,
    nowMs: number,
    nowIso: IsoDateTime,
    selfEnvId: EnvironmentId,
  ) {
    const pinned = yield* store.listPinned(BOT_MEMORY_MAX_PINNED + 5);
    const others = pinned.filter((item) => item.id !== excludeId);
    if (others.length < BOT_MEMORY_MAX_PINNED) return;
    // Unpin oldest pinned entries beyond the hard cap so L0 core never bloats.
    const toUnpin = others.slice(BOT_MEMORY_MAX_PINNED - 1);
    for (const stale of toUnpin) {
      yield* store.update(stale.id, {
        pinned: false,
        hlcPhysicalMs: nowMs,
        hlcLogical: 0,
        hlcEnvironmentId: selfEnvId,
        nowIso,
      });
    }
  });

  const list: BotMemoryService["Service"]["list"] = Effect.fn("BotMemoryService.list")(
    function* (input) {
      yield* requireBotEnabled();
      yield* ensureLegacyImported();
      const query = input?.query?.trim() ?? "";
      const rawItems = yield* store.list({
        scopeKind: input?.scopeKind,
        scopeKey: input?.scopeKey,
        kind: input?.kind,
        status: input?.status,
        includeInactive: input?.includeInactive,
        limit: query.length > 0 ? 1_000 : (input?.limit ?? 100),
      });

      const filteredItems =
        query.length === 0
          ? rawItems
          : rawItems
              .filter((item) => {
                const needle = query.normalize("NFC").toLowerCase();
                const haystack = `${item.summary}\n${item.detail}\n${item.scopeKey}`
                  .normalize("NFC")
                  .toLowerCase();
                return haystack.includes(needle);
              })
              .slice(0, input?.limit ?? 100);

      const [{ scopeCounts, totalActive, pinnedCount }, meta] = yield* Effect.all([
        store.getScopeCounts(),
        store.getMeta(),
      ]);
      const embeddingStatus = yield* computeEmbeddingStatus(totalActive);

      return {
        items: filteredItems,
        scopeCounts,
        totalActive,
        pinnedCount,
        lastDreamAt: meta.lastDreamAt,
        embeddingStatus,
      };
    },
  );

  // Untraced: shares caller span for list, getEmbeddingStatus, and backfillEmbeddings.
  const computeEmbeddingStatus = Effect.fnUntraced(function* (knownTotalActive?: number) {
    const totalActive =
      knownTotalActive !== undefined
        ? knownTotalActive
        : (yield* store.getScopeCounts()).totalActive;
    if (Option.isNone(embeddingService)) {
      return {
        mode: "off" as const,
        modelId: null,
        state: "disabled" as const,
        indexedCount: 0,
        totalActive,
        pendingCount: 0,
        lastError: null,
      } satisfies BotMemoryEmbeddingStatus;
    }
    const runtime = yield* embeddingService.value.getRuntimeSnapshot();
    if (runtime.mode === "off" || runtime.modelId === null) {
      return {
        mode: runtime.mode,
        modelId: runtime.modelId,
        state: runtime.mode === "off" ? ("disabled" as const) : runtime.state,
        indexedCount: 0,
        totalActive,
        pendingCount: 0,
        lastError: runtime.lastError,
      } satisfies BotMemoryEmbeddingStatus;
    }
    const indexedCount = yield* store.countIndexedForModel(runtime.modelId);
    const pendingCount = Math.max(0, totalActive - indexedCount);
    const state = pendingCount === 0 && runtime.state !== "error" ? "ready" : runtime.state;
    return {
      mode: runtime.mode,
      modelId: runtime.modelId,
      state,
      indexedCount,
      totalActive,
      pendingCount,
      lastError: runtime.lastError,
    } satisfies BotMemoryEmbeddingStatus;
  });

  // Untraced: fire-and-forget helper triggered after create/update writes.
  const scheduleSingleEmbed = Effect.fnUntraced(function* (item: BotMemoryItem) {
    if (Option.isNone(embeddingService)) return;
    const activeConfig = yield* embeddingService.value.getActiveConfig();
    if (activeConfig.mode === "off" || activeConfig.modelId === null) return;
    const task = Effect.gen(function* () {
      const embedded = yield* embeddingService.value.embedPassages([formatMemoryPassage(item)], {
        allowInstall: false,
      });
      const vector = embedded?.embeddings[0];
      if (embedded === null || vector === undefined) return;
      const { nowIso } = yield* nowParts();
      yield* store.updateEmbedding({
        id: item.id,
        model: embedded.modelId,
        dim: vector.dim,
        bytes: vector.bytes,
        scale: vector.scale,
        nowIso,
      });
    }).pipe(Effect.ignore);
    yield* Effect.forkDetach(task);
  });

  const getEmbeddingStatus: BotMemoryService["Service"]["getEmbeddingStatus"] = Effect.fn(
    "BotMemoryService.getEmbeddingStatus",
  )(function* () {
    yield* requireBotEnabled();
    yield* ensureLegacyImported();
    return yield* computeEmbeddingStatus();
  });

  const backfillEmbeddings: BotMemoryService["Service"]["backfillEmbeddings"] = Effect.fn(
    "BotMemoryService.backfillEmbeddings",
  )(function* (input) {
    yield* requireBotEnabled();
    yield* ensureLegacyImported();
    if (Option.isNone(embeddingService)) {
      return yield* computeEmbeddingStatus();
    }
    return yield* backfillMutex.withPermit(
      Effect.gen(function* () {
        const activeConfig = yield* embeddingService.value.getActiveConfig();
        if (activeConfig.mode === "off" || activeConfig.modelId === null) {
          return yield* computeEmbeddingStatus();
        }
        const allowInstall = input?.allowInstall === true;
        // Prepare backend first so a download/API failure never wipes existing valid embeddings.
        const prepared = yield* embeddingService.value.prepare({ allowInstall });
        const activeModelId = prepared.modelId ?? activeConfig.modelId;
        if (prepared.mode === "off" || activeModelId === null || prepared.state === "error") {
          return yield* computeEmbeddingStatus();
        }
        const force = input?.force === true;
        const targets = force
          ? yield* store.list({
              status: "active",
              limit: input?.limit ?? EMBEDDING_FORCE_REINDEX_MAX_LIMIT,
            })
          : yield* store.listNeedingEmbedding({
              activeModelId,
              limit: input?.limit ?? EMBEDDING_BACKFILL_DEFAULT_LIMIT,
            });
        for (let offset = 0; offset < targets.length; offset += EMBEDDING_BACKFILL_BATCH_SIZE) {
          const batch = targets.slice(offset, offset + EMBEDDING_BACKFILL_BATCH_SIZE);
          const embedded = yield* embeddingService.value.embedPassages(
            batch.map(formatMemoryPassage),
            { allowInstall },
          );
          if (embedded === null || embedded.embeddings.length !== batch.length) {
            break;
          }
          const { nowIso } = yield* nowParts();
          for (let i = 0; i < batch.length; i += 1) {
            const item = batch[i]!;
            const vector = embedded.embeddings[i]!;
            yield* store.updateEmbedding({
              id: item.id,
              model: embedded.modelId,
              dim: vector.dim,
              bytes: vector.bytes,
              scale: vector.scale,
              nowIso,
            });
          }
        }
        return yield* computeEmbeddingStatus();
      }),
    );
  });

  const get: BotMemoryService["Service"]["get"] = Effect.fn("BotMemoryService.get")(function* (id) {
    yield* requireBotEnabled();
    yield* ensureLegacyImported();
    return yield* store.getById(id);
  });

  const buildSearchScopes = Effect.fnUntraced(function* (input: {
    readonly projectId?: ProjectId | undefined;
    readonly repositoryKey?: string | undefined;
    readonly tagIds?: ReadonlyArray<TagId> | undefined;
    readonly includeGlobal?: boolean | undefined;
    readonly includeEnv?: boolean | undefined;
  }) {
    const selfEnvId = yield* getSelfEnvId();
    const scopes: Array<BotMemoryStore.BotMemoryScopeSelector> = [];
    const seen = new Set<string>();
    const pushScope = (scopeKind: BotMemoryScopeKind, scopeKey: string) => {
      const key = `${scopeKind}\0${scopeKey}`;
      if (seen.has(key)) return;
      seen.add(key);
      scopes.push({ scopeKind, scopeKey });
    };

    let resolvedRepoKey = input.repositoryKey?.trim() || null;
    const tagIdSet = new Set<TagId>(input.tagIds ?? []);

    if (input.projectId !== undefined) {
      const projectScope = yield* resolveProjectScope(input.projectId);
      resolvedRepoKey ??= projectScope.repositoryKey;
      for (const tagId of projectScope.tagIds) {
        tagIdSet.add(tagId);
      }
    }

    if (resolvedRepoKey !== null) {
      pushScope("repo", resolvedRepoKey);
    }

    if (tagIdSet.size > 0) {
      const tagData = yield* loadTagsMap();
      const canonicalIds =
        tagData !== null ? resolveCanonicalTagIds([...tagIdSet], tagData.tagsById) : [...tagIdSet];
      for (const tagId of canonicalIds) {
        pushScope("tag", String(tagId));
      }
    }

    if (input.includeEnv !== false) {
      pushScope("env", String(selfEnvId));
    }
    if (input.includeGlobal !== false) {
      pushScope("global", "global");
    }

    return scopes;
  });

  const prepare = createMemoryTextCache();
  const search: BotMemoryService["Service"]["search"] = Effect.fn("BotMemoryService.search")(
    function* (input) {
      yield* requireBotEnabled();
      yield* ensureLegacyImported();

      const scopes = yield* buildSearchScopes({
        projectId: input.projectId,
        repositoryKey: input.repositoryKey,
        tagIds: input.tagIds,
        includeGlobal: input.includeGlobal,
        includeEnv: input.includeEnv,
      });
      if (scopes.length === 0) {
        return { items: [], totalCandidates: 0, truncated: false };
      }

      const limit = input.limit ?? BOT_MEMORY_SEARCH_DEFAULT_LIMIT;
      const minScore = input.minScore ?? BOT_MEMORY_SEARCH_DEFAULT_MIN_SCORE;
      const terms = tokenizeMemoryQuery(input.query);
      const { nowMs, nowIso } = yield* nowParts();

      // Combine FTS5 candidates with bounded in-scope scan so short tokens (<3 chars, e.g. "PR", "CI", "vp") never miss.
      const ftsCandidates = yield* store.searchFtsCandidates({
        terms,
        scopes,
        kinds: input.kinds,
        limit: limit * 4,
      });
      const ftsRankById = new Map(
        ftsCandidates.map((entry) => [entry.item.id, entry.ftsRankNormalized] as const),
      );

      const candidateMap = new Map<BotMemoryId, BotMemoryItem>();
      for (const entry of ftsCandidates) {
        candidateMap.set(entry.item.id, entry.item);
      }

      const needsFallbackScan =
        candidateMap.size < limit * 3 ||
        terms.hasUnindexedShortToken ||
        terms.cjkSingleChars.length > 0;
      if (needsFallbackScan) {
        const scopedItems = yield* store.listActiveInScopes({
          scopes,
          kinds: input.kinds,
          limit: 300,
        });
        for (const item of scopedItems) {
          if (!candidateMap.has(item.id)) {
            candidateMap.set(item.id, item);
          }
        }
      }

      let queryVec: {
        readonly modelId: string;
        readonly embedding: QuantizedEmbeddingInt8;
      } | null = null;
      if (Option.isSome(embeddingService)) {
        const activeConfig = yield* embeddingService.value.getActiveConfig();
        if (activeConfig.mode !== "off" && activeConfig.modelId !== null) {
          queryVec = yield* embeddingService.value.embedQuery(input.query);
        }
      }

      if (queryVec !== null) {
        const scopedVectors = yield* store.listActiveEmbeddingVectorsInScopes({
          scopes,
          kinds: input.kinds,
          activeModelId: queryVec.modelId,
        });
        const prescreened = prescreenEmbeddings({
          entries: scopedVectors,
          queryEmbedding: queryVec.embedding,
          activeModelId: queryVec.modelId,
          topK: Math.max(HYBRID_VECTOR_PRESCREEN_MIN_TOP_K, limit * 4),
          includeCosineIds: new Set(candidateMap.keys()),
        });
        if (prescreened !== null) {
          const missingIds = prescreened.topEntries
            .map((entry) => entry.id)
            .filter((id) => !candidateMap.has(id));
          if (missingIds.length > 0) {
            const fetchedItems = yield* store.getByIds(missingIds);
            for (const item of fetchedItems) {
              if (item.status === "active") {
                candidateMap.set(item.id, item);
              }
            }
          }

          const mergedCandidates = Array.from(candidateMap.values());
          const corpusStats = buildCorpusTermStats(mergedCandidates, terms, prepare);
          const hybridCandidates: ReadonlyArray<HybridFusionCandidate> = mergedCandidates.map(
            (item) => {
              const lexical = scoreMemoryItemDetailed({
                prepare,
                item,
                terms,
                nowMs,
                ftsRankNormalized: ftsRankById.get(item.id),
                corpusStats,
              });
              return {
                item,
                sparseScore: lexical.score,
                entityConflict: lexical.entityConflict,
                embedding: null,
                precomputedCosine: prescreened.cosineById.get(item.id) ?? null,
              };
            },
          );
          const fused = fuseHybridMemories({
            candidates: hybridCandidates,
            queryEmbedding: queryVec.embedding,
            activeModelId: queryVec.modelId,
            gateMode: input.gateMode ?? "router",
            minSparseScore: minScore,
            limit,
            corpusDistribution: prescreened.distribution,
          });

          if (
            input.recordRecall !== false &&
            fused.length > 0 &&
            input.callerThreadId !== undefined
          ) {
            const logId = yield* random
              .uuidV4()
              .pipe(Effect.orElseSucceed(() => `recall-${nowMs}`));
            yield* store
              .recordRecall({
                logId,
                threadId: input.callerThreadId,
                memoryIds: fused.map((entry) => entry.item.id),
                channel: "search",
                nowIso,
              })
              .pipe(Effect.ignore);
          }

          return {
            items: fused.map((entry) =>
              toCompactMemoryItem(entry.item, {
                score: entry.score,
                includeDetail: input.includeDetail,
              }),
            ),
            totalCandidates: fused.length,
            truncated: false,
          };
        }
      }

      const candidates = Array.from(candidateMap.values());
      const corpusStats = buildCorpusTermStats(candidates, terms, prepare);
      const scored: Array<ScoredMemoryCandidate> = [];
      for (const item of candidates) {
        const score = scoreMemoryItem({
          prepare,
          item,
          terms,
          nowMs,
          ftsRankNormalized: ftsRankById.get(item.id),
          corpusStats,
        });
        if (score >= minScore) {
          scored.push({ item, score });
        }
      }

      const ranked = applyMmr(scored, limit);

      if (input.recordRecall !== false && ranked.length > 0 && input.callerThreadId !== undefined) {
        const logId = yield* random.uuidV4().pipe(Effect.orElseSucceed(() => `recall-${nowMs}`));
        yield* store
          .recordRecall({
            logId,
            threadId: input.callerThreadId,
            memoryIds: ranked.map((entry) => entry.item.id),
            channel: "search",
            nowIso,
          })
          .pipe(Effect.ignore);
      }

      return {
        items: ranked.map((entry) =>
          toCompactMemoryItem(entry.item, {
            score: entry.score,
            includeDetail: input.includeDetail,
          }),
        ),
        totalCandidates: scored.length,
        truncated: scored.length > ranked.length,
      };
    },
  );

  const mutate: BotMemoryService["Service"]["mutate"] = Effect.fn("BotMemoryService.mutate")(
    function* (input) {
      const settings = yield* requireBotEnabled();
      yield* ensureLegacyImported();
      const selfEnvId = yield* getSelfEnvId();
      const { nowMs, nowIso } = yield* nowParts();

      switch (input.action) {
        case "create": {
          const summary = normalizeMemorySummary(input.summary);
          if (summary.length === 0) {
            return yield* new BotMemoryError({ reason: "invalid" });
          }
          const detail = normalizeMemoryDetail(input.detail ?? "");
          const tagData = yield* loadTagsMap();
          const scope = normalizeScope({
            scopeKind: input.scopeKind,
            scopeKey: input.scopeKey,
            selfEnvironmentId: selfEnvId,
            canonicalTagId:
              tagData === null
                ? undefined
                : (tagId) => resolveCanonicalTagIds([tagId], tagData.tagsById)[0] ?? null,
          });
          const kind: BotMemoryKind = input.kind ?? "fact";
          const trust: BotMemoryTrust = input.trust ?? "user_explicit";
          const pinned = input.pinned ?? false;
          const allowsSync =
            defaultPropagationPolicy(scope.scopeKind, scope.scopeKey, kind, true) === "trusted-all";
          const propagationPolicy: BotMemoryPropagationPolicy =
            input.propagationPolicy !== undefined
              ? allowsSync
                ? input.propagationPolicy
                : "local-only"
              : defaultPropagationPolicy(
                  scope.scopeKind,
                  scope.scopeKey,
                  kind,
                  settings.botMemorySyncEnabled,
                );
          const propagationExplicit = input.propagationPolicy !== undefined;

          // Heuristic near-duplicate guard within the same scope & compatible propagation policy.
          // Never overwrite when numeric/entity/polarity conflicts exist (e.g. port 8081 vs 8082).
          const existingInScope = yield* store.listActiveInScopes({
            scopes: [scope],
            limit: 120,
          });
          for (const candidate of existingInScope) {
            if (candidate.propagationPolicy !== propagationPolicy) continue;
            const isExactSummary = candidate.summary.toLowerCase() === summary.toLowerCase();
            const sim = isExactSummary ? 1 : tokenJaccardSimilarity(candidate.summary, summary);
            if (
              (isExactSummary || sim >= NEAR_DUPLICATE_JACCARD_THRESHOLD) &&
              !hasNearDuplicateConflict(candidate.summary, summary, candidate.detail, detail)
            ) {
              if (pinned && !candidate.pinned) {
                yield* enforcePinBudget(candidate.id, nowMs, nowIso, selfEnvId);
              }
              const mergedDetail = mergeMemoryDetails(detail, candidate.detail);
              const updated = yield* store.update(candidate.id, {
                kind,
                summary,
                detail: mergedDetail,
                pinned: pinned || candidate.pinned,
                trust: higherMemoryTrust(candidate.trust, trust),
                confidence: Math.max(candidate.confidence, input.confidence ?? 0.85),
                propagationExplicit: propagationExplicit ? true : undefined,
                hlcPhysicalMs: nowMs,
                hlcLogical: 0,
                hlcEnvironmentId: selfEnvId,
                nowIso,
              });
              if (updated !== null) {
                yield* scheduleSingleEmbed(updated);
                if (settings.botMemorySyncEnabled && updated.propagationPolicy === "trusted-all") {
                  yield* notifySyncChange();
                }
              }
              return { item: updated, affectedCount: 1 };
            }
          }

          const id = BotMemoryId.make(
            yield* random
              .uuidV4()
              .pipe(Effect.mapError((cause) => new BotMemoryError({ reason: "io_failed", cause }))),
          );
          if (pinned) {
            yield* enforcePinBudget(id, nowMs, nowIso, selfEnvId);
          }

          const created = yield* store.insert({
            id,
            scopeKind: scope.scopeKind,
            scopeKey: scope.scopeKey,
            kind,
            summary,
            detail,
            pinned,
            status: "active",
            supersededBy: null,
            trust,
            confidence: input.confidence ?? (trust === "user_explicit" ? 0.95 : 0.8),
            sourceThreadId: input.sourceThreadId ?? null,
            sourceRunId: input.sourceRunId ?? null,
            sourceEnvironmentId: selfEnvId,
            propagationPolicy,
            propagationExplicit,
            hlcPhysicalMs: nowMs,
            hlcLogical: 0,
            hlcEnvironmentId: selfEnvId,
            nowIso,
          });
          yield* scheduleSingleEmbed(created);
          if (settings.botMemorySyncEnabled && propagationPolicy === "trusted-all") {
            yield* notifySyncChange();
          }
          return { item: created, affectedCount: 1 };
        }

        case "update": {
          const existing = yield* store.getById(input.id);
          if (existing === null || existing.status === "deleted") {
            return yield* new BotMemoryError({ reason: "not_found" });
          }
          const tagData = yield* loadTagsMap();
          const nextScope =
            input.scopeKind !== undefined || input.scopeKey !== undefined
              ? normalizeScope({
                  scopeKind: input.scopeKind ?? existing.scopeKind,
                  scopeKey: input.scopeKey ?? existing.scopeKey,
                  selfEnvironmentId: selfEnvId,
                  canonicalTagId:
                    tagData === null
                      ? undefined
                      : (tagId) => resolveCanonicalTagIds([tagId], tagData.tagsById)[0] ?? null,
                })
              : undefined;
          const nextSummary =
            input.summary !== undefined ? normalizeMemorySummary(input.summary) : undefined;
          const nextDetail =
            input.detail !== undefined ? normalizeMemoryDetail(input.detail) : undefined;
          if (input.pinned === true && !existing.pinned) {
            yield* enforcePinBudget(existing.id, nowMs, nowIso, selfEnvId);
          }
          const nextScopeKind = nextScope?.scopeKind ?? existing.scopeKind;
          const nextScopeKey = nextScope?.scopeKey ?? existing.scopeKey;
          const nextKind = input.kind ?? existing.kind;
          const targetAllowsSync =
            defaultPropagationPolicy(nextScopeKind, nextScopeKey, nextKind, true) === "trusted-all";

          // Never silently widen an explicit restriction; only narrow when moving into a non-portable scope/kind.
          const nextPropagation: BotMemoryPropagationPolicy =
            input.propagationPolicy !== undefined
              ? targetAllowsSync
                ? input.propagationPolicy
                : "local-only"
              : !targetAllowsSync
                ? "local-only"
                : existing.propagationPolicy;

          // Withdrawing a shared record into a private scope/policy tombstones the shared ID for peers
          // and stores the private content under a new local identity.
          if (existing.propagationPolicy === "trusted-all" && nextPropagation !== "trusted-all") {
            const newId = BotMemoryId.make(
              yield* random
                .uuidV4()
                .pipe(
                  Effect.mapError((cause) => new BotMemoryError({ reason: "io_failed", cause })),
                ),
            );
            const moved = yield* store.withdrawSharedAndInsertPrivate({
              oldId: existing.id,
              expectedUpdatedAt: input.expectedUpdatedAt,
              newRow: {
                id: newId,
                scopeKind: nextScopeKind,
                scopeKey: nextScopeKey,
                kind: nextKind,
                summary: nextSummary ?? existing.summary,
                detail: nextDetail ?? existing.detail,
                pinned: input.pinned ?? existing.pinned,
                status: input.status ?? existing.status,
                supersededBy: existing.supersededBy,
                trust: existing.trust,
                confidence: input.confidence ?? existing.confidence,
                sourceThreadId: existing.sourceThreadId,
                sourceRunId: existing.sourceRunId,
                sourceEnvironmentId: selfEnvId,
                propagationPolicy: nextPropagation,
                propagationExplicit: input.propagationPolicy !== undefined,
                hlcPhysicalMs: nowMs,
                hlcLogical: 0,
                hlcEnvironmentId: selfEnvId,
                nowIso,
              },
              hlcPhysicalMs: nowMs,
              hlcEnvironmentId: selfEnvId,
              nowIso,
            });
            if (moved !== null) {
              yield* scheduleSingleEmbed(moved);
            }
            if (settings.botMemorySyncEnabled) {
              yield* notifySyncChange();
            }
            return { item: moved, affectedCount: moved === null ? 0 : 1 };
          }

          const updated = yield* store.update(input.id, {
            scopeKind: nextScope?.scopeKind,
            scopeKey: nextScope?.scopeKey,
            kind: input.kind,
            summary: nextSummary,
            detail: nextDetail,
            pinned: input.pinned,
            status: input.status,
            confidence: input.confidence,
            propagationPolicy: nextPropagation,
            propagationExplicit: input.propagationPolicy !== undefined ? true : undefined,
            expectedUpdatedAt: input.expectedUpdatedAt,
            hlcPhysicalMs: nowMs,
            hlcLogical: 0,
            hlcEnvironmentId: selfEnvId,
            nowIso,
          });
          if (updated !== null && (input.summary !== undefined || input.detail !== undefined)) {
            yield* scheduleSingleEmbed(updated);
          }
          if (
            updated !== null &&
            settings.botMemorySyncEnabled &&
            (updated.propagationPolicy === "trusted-all" ||
              existing.propagationPolicy === "trusted-all")
          ) {
            yield* notifySyncChange();
          }
          return { item: updated, affectedCount: updated === null ? 0 : 1 };
        }

        case "delete": {
          const existing = yield* store.getById(input.id);
          const deleted = yield* store.softDelete({
            id: input.id,
            nowIso,
            hlcPhysicalMs: nowMs,
            hlcEnvironmentId: selfEnvId,
          });
          if (
            deleted &&
            settings.botMemorySyncEnabled &&
            existing?.propagationPolicy === "trusted-all"
          ) {
            yield* notifySyncChange();
          }
          return { item: null, affectedCount: deleted ? 1 : 0 };
        }

        case "feedback": {
          const count = yield* store.applyFeedback({
            ids: input.ids,
            outcome: input.outcome,
            nowIso,
            hlcPhysicalMs: nowMs,
            hlcEnvironmentId: selfEnvId,
          });
          if (count > 0 && settings.botMemorySyncEnabled) {
            yield* notifySyncChange();
          }
          return { item: null, affectedCount: count };
        }

        case "reindex": {
          const force = input.force === true;
          const embeddingStatus = yield* backfillEmbeddings({
            limit: force ? EMBEDDING_FORCE_REINDEX_MAX_LIMIT : EMBEDDING_BACKFILL_DEFAULT_LIMIT,
            force,
            allowInstall: true,
          });
          return {
            item: null,
            embeddingStatus,
            affectedCount: embeddingStatus.indexedCount,
          };
        }
      }
    },
  );

  const packForHandoff: BotMemoryService["Service"]["packForHandoff"] = Effect.fn(
    "BotMemoryService.packForHandoff",
  )(function* (input) {
    const settings = yield* requireBotEnabled();
    yield* ensureLegacyImported();

    if (settings.botThreadMemoryHandoff === "off") {
      return { block: "", memoryIds: [], itemCount: 0, charCount: 0, disabled: true };
    }

    const mode = input.mode ?? "router_selected";
    if (mode === "auto" && settings.botThreadMemoryHandoff !== "auto") {
      return { block: "", memoryIds: [], itemCount: 0, charCount: 0, disabled: true };
    }

    const maxItems =
      input.maxItems ??
      (mode === "auto" ? BOT_MEMORY_AUTO_HANDOFF_MAX_ITEMS : BOT_MEMORY_HANDOFF_MAX_ITEMS);
    const maxChars =
      input.maxChars ??
      (mode === "auto" ? BOT_MEMORY_AUTO_HANDOFF_MAX_CHARS : BOT_MEMORY_HANDOFF_MAX_CHARS);

    let items: ReadonlyArray<BotMemoryItem> = [];
    if (input.ids !== undefined && input.ids.length > 0) {
      const fetched = yield* store.getByIds(input.ids);
      items = fetched.filter((item) => item.status === "active").slice(0, maxItems);
    } else if (input.query !== undefined && input.query.trim().length > 0) {
      const effectiveQuery =
        mode === "auto" ? extractHandoffSearchQuery(input.query, input.title) : input.query.trim();
      if (effectiveQuery.length > 0) {
        const found = yield* search({
          query: effectiveQuery,
          projectId: input.projectId,
          repositoryKey: input.repositoryKey,
          tagIds: input.tagIds,
          limit: maxItems,
          minScore:
            mode === "auto"
              ? BOT_MEMORY_AUTO_HANDOFF_MIN_SCORE
              : BOT_MEMORY_SEARCH_DEFAULT_MIN_SCORE,
          gateMode: mode === "auto" ? "auto" : "router",
          recordRecall: false,
        });
        if (found.items.length > 0) {
          items = yield* store.getByIds(found.items.map((item) => item.id));
        }
      }
    }

    const { nowMs, nowIso } = yield* nowParts();
    const handoffId = yield* random.uuidV4().pipe(Effect.orElseSucceed(() => `handoff-${nowMs}`));
    const { block, includedIds } = formatHandoffBlock({ items, mode, maxChars, handoffId });

    if (includedIds.length > 0 && input.targetThreadId !== undefined) {
      yield* store
        .recordRecall({
          logId: handoffId,
          threadId: input.targetThreadId,
          memoryIds: includedIds,
          channel: `handoff:${mode}`,
          nowIso,
        })
        .pipe(Effect.ignore);
    }

    return {
      block,
      memoryIds: [...includedIds],
      itemCount: includedIds.length,
      charCount: block.length,
      disabled: false,
    };
  });

  const recordHandoffRecall: BotMemoryService["Service"]["recordHandoffRecall"] = Effect.fn(
    "BotMemoryService.recordHandoffRecall",
  )(function* (input) {
    if (input.memoryIds.length === 0) return;
    const { nowMs, nowIso } = yield* nowParts();
    const logId =
      input.handoffId !== undefined && input.handoffId.length > 0
        ? input.handoffId
        : yield* random.uuidV4().pipe(Effect.orElseSucceed(() => `handoff-${nowMs}`));
    yield* store
      .recordRecall({
        logId,
        threadId: input.threadId,
        memoryIds: input.memoryIds,
        channel: `handoff:${input.mode}`,
        nowIso,
      })
      .pipe(Effect.ignore);
  });

  const getL0Summary: BotMemoryService["Service"]["getL0Summary"] = Effect.fn(
    "BotMemoryService.getL0Summary",
  )(function* () {
    yield* requireBotEnabled();
    yield* ensureLegacyImported();
    const [{ scopeCounts, totalActive, pinnedCount }, pinned, meta] = yield* Effect.all([
      store.getScopeCounts(),
      store.listPinned(BOT_MEMORY_MAX_PINNED),
      store.getMeta(),
    ]);
    return {
      totalActive,
      pinnedCount,
      scopeCounts,
      pinnedItems: pinned.map((item) => toCompactMemoryItem(item)),
      lastDreamAt: meta.lastDreamAt,
    };
  });

  const getScopeCountsReadOnly: BotMemoryService["Service"]["getScopeCountsReadOnly"] = Effect.fn(
    "BotMemoryService.getScopeCountsReadOnly",
  )(function* () {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError((cause) => new BotMemoryError({ reason: "io_failed", cause })),
    );
    if (!settings.botEnabled) return null;
    const counts = yield* store.getScopeCounts();
    return { totalActive: counts.totalActive, pinnedCount: counts.pinnedCount };
  });

  const exportMarkdown: BotMemoryService["Service"]["exportMarkdown"] = Effect.fn(
    "BotMemoryService.exportMarkdown",
  )(function* () {
    const settings = yield* requireBotEnabled();
    yield* ensureLegacyImported();
    const [items, explicitPrivateIds] = yield* Effect.all([
      store.list({ status: "active", limit: BOT_MEMORY_MARKDOWN_LIMIT }),
      store.listExplicitPrivateIds(),
    ]);
    return renderMemoriesAsMarkdown(items, settings.botName, { explicitPrivateIds });
  });

  const replaceFromMarkdown: BotMemoryService["Service"]["replaceFromMarkdown"] = Effect.fn(
    "BotMemoryService.replaceFromMarkdown",
  )(function* (rawInput) {
    const content = typeof rawInput === "string" ? rawInput : rawInput.content;
    const validateCurrentMarkdown =
      typeof rawInput === "string" ? undefined : rawInput.validateCurrentMarkdown;
    const settings = yield* requireBotEnabled();
    yield* ensureLegacyImported();
    const selfEnvId = yield* getSelfEnvId();
    const { nowMs, nowIso } = yield* nowParts();
    const tagData = yield* loadTagsMap();
    const canonicalTagId =
      tagData === null
        ? undefined
        : (tagId: TagId) => resolveCanonicalTagIds([tagId], tagData.tagsById)[0] ?? null;

    const parsedDoc = parseMemoryMarkdownDocument(content, { strictScopes: true });
    if (parsedDoc.invalidScopeLines.length > 0 || parsedDoc.unknownHeadings.length > 0) {
      return yield* new BotMemoryError({ reason: "invalid" });
    }

    const entries = yield* Effect.forEach(parsedDoc.entries, (entry) =>
      Effect.gen(function* () {
        const scope = normalizeScope({
          scopeKind: entry.scopeKind,
          scopeKey: entry.scopeKey,
          selfEnvironmentId: selfEnvId,
          canonicalTagId,
        });
        const id = BotMemoryId.make(
          yield* random
            .uuidV4()
            .pipe(Effect.mapError((cause) => new BotMemoryError({ reason: "io_failed", cause }))),
        );
        return {
          id,
          scopeKind: scope.scopeKind,
          scopeKey: scope.scopeKey,
          kind: entry.kind,
          pinned: entry.pinned,
          localOnly: entry.localOnly,
          summary: entry.summary,
          detail: entry.detail,
          propagationPolicy: entry.localOnly
            ? ("local-only" as const)
            : defaultPropagationPolicy(
                scope.scopeKind,
                scope.scopeKey,
                entry.kind,
                settings.botMemorySyncEnabled,
              ),
        };
      }),
    );

    const reconciled = yield* store.reconcileFromMarkdown({
      exportLimit: BOT_MEMORY_MARKDOWN_LIMIT,
      validateCurrentItems:
        validateCurrentMarkdown === undefined
          ? undefined
          : (currentItems, explicitPrivateIds) =>
              validateCurrentMarkdown(
                renderMemoriesAsMarkdown(currentItems, settings.botName, { explicitPrivateIds }),
              ),
      entries,
      selfEnvironmentId: selfEnvId,
      nowMs,
      nowIso,
    });

    if (reconciled.reembedIds.length > 0) {
      const toEmbed = yield* store.getByIds(reconciled.reembedIds);
      for (const item of toEmbed) {
        yield* scheduleSingleEmbed(item);
      }
    }
    if (reconciled.changed && settings.botMemorySyncEnabled) {
      yield* notifySyncChange();
    }
    return renderMemoriesAsMarkdown(reconciled.activeItems, settings.botName, {
      explicitPrivateIds: reconciled.explicitPrivateIds,
    });
  });

  const exportSyncSnapshot: BotMemoryService["Service"]["exportSyncSnapshot"] = Effect.fn(
    "BotMemoryService.exportSyncSnapshot",
  )(function* (afterId) {
    const settings = yield* requireBotEnabled();
    if (!settings.botMemorySyncEnabled) {
      return yield* new BotMemoryError({ reason: "disabled" });
    }
    yield* ensureLegacyImported();
    return yield* store.listPortableForSync({ afterId });
  });

  const promotePortableMemoriesForSync: BotMemoryService["Service"]["promotePortableMemoriesForSync"] =
    Effect.fn("BotMemoryService.promotePortableMemoriesForSync")(function* () {
      const settings = yield* requireBotEnabled();
      if (!settings.botMemorySyncEnabled) return 0;
      yield* ensureLegacyImported();
      const selfEnvId = yield* getSelfEnvId();
      const { nowMs, nowIso } = yield* nowParts();
      return yield* store.promoteLocalPortableMemories({
        hlcPhysicalMs: nowMs,
        hlcEnvironmentId: selfEnvId,
        nowIso,
      });
    });

  const applyRemoteSync: BotMemoryService["Service"]["applyRemoteSync"] = Effect.fn(
    "BotMemoryService.applyRemoteSync",
  )(function* (payload, sourcePeerEnvironmentId, options) {
    const settings = yield* requireBotEnabled();
    if (!settings.botMemorySyncEnabled) {
      return yield* new BotMemoryError({ reason: "disabled" });
    }
    yield* ensureLegacyImported();
    const selfEnvId = yield* getSelfEnvId();
    const { nowMs, nowIso } = yield* nowParts();
    pruneExpiredInboundBatches(nowMs);
    const isInboundPush =
      options?.isPullSnapshot !== true &&
      (payload.records.length > 0 || payload.moreBatches !== undefined);
    if (isInboundPush && sourcePeerEnvironmentId !== undefined) {
      if (payload.moreBatches === true) {
        activeInboundBatchPeers.set(sourcePeerEnvironmentId, nowMs);
      } else {
        activeInboundBatchPeers.delete(sourcePeerEnvironmentId);
      }
    }
    const deferPins =
      payload.moreBatches === true ||
      options?.reconcilePins === false ||
      activeSyncPullCount > 0 ||
      activeInboundBatchPeers.size > 0;
    const shouldRunDeferredReconcile = !deferPins && pendingPinReconcile;
    const { appliedCount, reembedIds, unpinnedPortableCount } = yield* store.applyRemoteSyncRecords(
      {
        records: payload.records,
        selfEnvironmentId: selfEnvId,
        nowMs,
        nowIso,
        reconcilePins: !deferPins,
        forceReconcilePins: shouldRunDeferredReconcile,
      },
    );
    if (deferPins) {
      if (appliedCount > 0) pendingPinReconcile = true;
    } else {
      pendingPinReconcile = false;
    }
    if (reembedIds.length > 0) {
      const toEmbed = yield* store.getByIds(reembedIds);
      for (const item of toEmbed) {
        yield* scheduleSingleEmbed(item);
      }
    }
    if (unpinnedPortableCount > 0) {
      // Versioned pin-budget unpins must also propagate back to the sender so peers converge.
      yield* notifySyncChange();
    } else if (appliedCount > 0) {
      yield* notifySyncChange(sourcePeerEnvironmentId);
    }
    const page = yield* store.listPortableForSync({ afterId: payload.afterId });
    return {
      appliedCount,
      snapshot: { records: page.records },
      nextAfterId: page.nextAfterId,
    };
  });

  const reconcileSyncPins: BotMemoryService["Service"]["reconcileSyncPins"] = Effect.fn(
    "BotMemoryService.reconcileSyncPins",
  )(function* () {
    const settings = yield* requireBotEnabled();
    const selfEnvId = yield* getSelfEnvId();
    const { nowMs, nowIso } = yield* nowParts();
    pruneExpiredInboundBatches(nowMs);
    if (activeSyncPullCount > 0 || activeInboundBatchPeers.size > 0) {
      pendingPinReconcile = true;
      return 0;
    }
    pendingPinReconcile = false;
    const { unpinnedPortableCount } = yield* store.reconcilePinBudget({
      selfEnvironmentId: selfEnvId,
      nowMs,
      nowIso,
    });
    if (unpinnedPortableCount > 0 && settings.botMemorySyncEnabled) {
      yield* notifySyncChange();
    }
    return unpinnedPortableCount;
  });

  const withSyncPull: BotMemoryService["Service"]["withSyncPull"] = (effect) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        activeSyncPullCount += 1;
      }),
      () => effect,
      (_, exit) =>
        Effect.gen(function* () {
          activeSyncPullCount = Math.max(0, activeSyncPullCount - 1);
          if (Exit.isSuccess(exit) && activeSyncPullCount === 0 && pendingPinReconcile) {
            yield* reconcileSyncPins().pipe(Effect.ignore);
          }
        }),
    );

  return BotMemoryService.of({
    ensureLegacyImported,
    resolveProjectScope,
    list,
    get,
    search,
    mutate,
    packForHandoff,
    recordHandoffRecall,
    getL0Summary,
    getScopeCountsReadOnly,
    exportMarkdown,
    replaceFromMarkdown,
    exportSyncSnapshot,
    promotePortableMemoriesForSync,
    applyRemoteSync,
    reconcileSyncPins,
    withSyncPull,
    notifySyncChange,
    syncChanges: Stream.fromPubSub(syncChangesPubSub),
    getEmbeddingStatus,
    backfillEmbeddings,
  });
});

export const layer = Layer.effect(BotMemoryService, make);
