import {
  CommandId,
  type EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  IsoDateTime,
  mergeTagRegistries,
  normalizeTagDraftScopeDefault,
  ORCHESTRATION_V2_WS_METHODS,
  type RepositoryTagBinding,
  resolveActiveRepositoryBindings,
  resolveCanonicalTagId,
  resolveCanonicalTagIds,
  resolveTagDraftScopeDefault,
  type ScratchThreadTagSource,
  tagDraftScopeDefaultsEqual,
  type TagClientSyncApplyInput,
  type TagCreateInput,
  type TagDeleteInput,
  type TagDraftScopeDefault,
  type TagEntity,
  TagError,
  TagId,
  type TagRegistrySnapshot,
  type TagReorderInput,
  type TagSetRepositoryTagsInput,
  type TagSyncPayload,
  type TagSyncResult,
  type TagUpdateInput,
  type ThreadId,
  TrimmedNonEmptyString,
  WS_METHODS,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import { type EnvironmentRpcInput, requestGuarded } from "../rpc/client.ts";
import { runCachePersistence } from "./cachePersistence.ts";
import { createCommandPermissions } from "./commandPermissions.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  createRuntimeCommand,
  followStreamInEnvironment,
  withEnvironmentRpcPermissions,
} from "./runtime.ts";
import { sameData } from "./sameData.ts";

const EMPTY_TAG_REGISTRY_SNAPSHOT: TagRegistrySnapshot = Object.freeze({
  tags: [],
  repositoryTags: [],
});

export interface MergedTagRegistry {
  readonly tags: ReadonlyArray<TagEntity>;
  readonly allTags: ReadonlyArray<TagEntity>;
  readonly tagsById: ReadonlyMap<TagId, TagEntity>;
  readonly activeTagsById: ReadonlyMap<TagId, TagEntity>;
  readonly repositoryTags: ReadonlyArray<RepositoryTagBinding>;
  readonly tagIdsByRepositoryKey: ReadonlyMap<string, ReadonlyArray<TagId>>;
  readonly repositoryKeysByTagId: ReadonlyMap<TagId, ReadonlyArray<string>>;
  readonly snapshot: TagRegistrySnapshot;
}

const EMPTY_MERGED_TAG_REGISTRY: MergedTagRegistry = Object.freeze({
  tags: [],
  allTags: [],
  tagsById: new Map<TagId, TagEntity>(),
  activeTagsById: new Map<TagId, TagEntity>(),
  repositoryTags: [],
  tagIdsByRepositoryKey: new Map<string, ReadonlyArray<TagId>>(),
  repositoryKeysByTagId: new Map<TagId, ReadonlyArray<string>>(),
  snapshot: EMPTY_TAG_REGISTRY_SNAPSHOT,
});

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

export function compareTags(left: TagEntity, right: TagEntity): number {
  const byOrder = left.sortOrder - right.sortOrder;
  if (byOrder !== 0) return byOrder;
  const byName = compareStrings(left.normalizedName, right.normalizedName);
  return byName !== 0 ? byName : compareStrings(left.id, right.id);
}

export function deriveMergedTagRegistry(
  snapshots: Iterable<TagRegistrySnapshot>,
): MergedTagRegistry {
  let merged: TagRegistrySnapshot | null = null;
  for (const snapshot of snapshots) {
    merged = merged === null ? snapshot : mergeTagRegistries(merged, snapshot).merged;
  }
  if (merged === null) {
    return EMPTY_MERGED_TAG_REGISTRY;
  }

  // Run one final self-merge when only one snapshot was supplied so any active duplicate
  // names or loser-tag bindings inside a single snapshot still normalize deterministically.
  const normalized = mergeTagRegistries(merged, EMPTY_TAG_REGISTRY_SNAPSHOT).merged;

  const tagsById = new Map<TagId, TagEntity>();
  const activeTags: Array<TagEntity> = [];
  for (const tag of normalized.tags) {
    tagsById.set(tag.id, tag);
    if (tag.deletedAt === null) {
      activeTags.push(tag);
    }
  }
  activeTags.sort(compareTags);

  const activeTagsById = new Map<TagId, TagEntity>();
  for (const tag of activeTags) {
    activeTagsById.set(tag.id, tag);
  }

  const activeBindings = resolveActiveRepositoryBindings(normalized);
  const rawTagIdsByRepo = new Map<string, Set<TagId>>();
  const rawRepoKeysByTag = new Map<TagId, Set<string>>();
  for (const binding of activeBindings) {
    if (!activeTagsById.has(binding.tagId)) continue;

    let repoTags = rawTagIdsByRepo.get(binding.repositoryKey);
    if (repoTags === undefined) {
      repoTags = new Set<TagId>();
      rawTagIdsByRepo.set(binding.repositoryKey, repoTags);
    }
    repoTags.add(binding.tagId);

    let tagRepos = rawRepoKeysByTag.get(binding.tagId);
    if (tagRepos === undefined) {
      tagRepos = new Set<string>();
      rawRepoKeysByTag.set(binding.tagId, tagRepos);
    }
    tagRepos.add(binding.repositoryKey);
  }

  const tagIdsByRepositoryKey = new Map<string, ReadonlyArray<TagId>>();
  for (const [repositoryKey, tagIds] of rawTagIdsByRepo) {
    const sorted = Array.from(tagIds).sort((left, right) => {
      const leftTag = activeTagsById.get(left)!;
      const rightTag = activeTagsById.get(right)!;
      return compareTags(leftTag, rightTag);
    });
    tagIdsByRepositoryKey.set(repositoryKey, sorted);
  }

  const repositoryKeysByTagId = new Map<TagId, ReadonlyArray<string>>();
  for (const [tagId, repoKeys] of rawRepoKeysByTag) {
    repositoryKeysByTagId.set(tagId, Array.from(repoKeys).sort(compareStrings));
  }

  return {
    tags: activeTags,
    allTags: normalized.tags,
    tagsById,
    activeTagsById,
    repositoryTags: activeBindings,
    tagIdsByRepositoryKey,
    repositoryKeysByTagId,
    snapshot: normalized,
  };
}

export function getTagsForRepositoryKey(
  registry: Pick<MergedTagRegistry, "activeTagsById" | "tagIdsByRepositoryKey">,
  repositoryKey: string,
): TagEntity[] {
  const ids = registry.tagIdsByRepositoryKey.get(repositoryKey);
  if (ids === undefined) return [];
  const tags: Array<TagEntity> = [];
  for (const id of ids) {
    const tag = registry.activeTagsById.get(id);
    if (tag !== undefined) tags.push(tag);
  }
  return tags;
}

export function getTagsForRepositoryKeys(
  registry: Pick<MergedTagRegistry, "activeTagsById" | "tagIdsByRepositoryKey">,
  repositoryKeys: ReadonlyArray<string>,
): TagEntity[] {
  if (repositoryKeys.length === 0) return [];
  if (repositoryKeys.length === 1) {
    return getTagsForRepositoryKey(registry, repositoryKeys[0]!);
  }
  const seen = new Set<TagId>();
  const tags: Array<TagEntity> = [];
  for (const key of repositoryKeys) {
    const ids = registry.tagIdsByRepositoryKey.get(key);
    if (ids === undefined) continue;
    for (const id of ids) {
      if (seen.has(id)) continue;
      const tag = registry.activeTagsById.get(id);
      if (tag !== undefined) {
        seen.add(id);
        tags.push(tag);
      }
    }
  }
  if (tags.length > 1) tags.sort(compareTags);
  return tags;
}

export function resolveActiveCanonicalTagIds(
  tagIds: ReadonlyArray<TagId>,
  registry: Pick<MergedTagRegistry, "tagsById" | "activeTagsById">,
): TagId[] {
  return resolveCanonicalTagIds(tagIds, registry.tagsById).filter((id) =>
    registry.activeTagsById.has(id),
  );
}

/**
 * Resolves a single tag filter ID through `mergedIntoTagId` redirects while dropping confirmed
 * deletions and preserving unknown IDs when tag registries are still loading or partially loaded.
 */
export function resolveActiveCanonicalTagFilter(
  tagId: TagId | null,
  registry: Pick<MergedTagRegistry, "tagsById">,
): TagId | null {
  if (tagId === null) return null;
  return resolveCanonicalTagId(tagId, registry.tagsById);
}

export function getSelectionTags(
  registry: MergedTagRegistry,
  activeTagId: TagId | null,
  entries: ReadonlyArray<{ readonly tagIds: ReadonlyArray<TagId> }>,
): ReadonlyArray<TagEntity> {
  if (activeTagId === null && entries.length === 0) return [];
  return registry.tags.filter(
    (tag) =>
      (activeTagId === null || tag.id === activeTagId) &&
      entries.every((entry) => entry.tagIds.includes(tag.id)),
  );
}

export function buildTagEditorScopePatch(input: {
  initial: TagDraftScopeDefault;
  mode: TagDraftScopeDefault["mode"];
  preferredEnvironmentId: EnvironmentId | null;
  rememberLastSelection: boolean;
  repositoryKeys: ReadonlyArray<string>;
  activeRepositoryKeys: ReadonlyArray<string>;
  lastSelection: TagDraftScopeDefault["lastSelection"];
  selectionCleared: boolean;
}): { readonly draftScopeDefault?: TagDraftScopeDefault | null } {
  const { initial, mode, preferredEnvironmentId, rememberLastSelection, lastSelection } = input;
  // An appearance-only edit must leave selections saved by another client intact.
  if (
    !input.selectionCleared &&
    mode === initial.mode &&
    preferredEnvironmentId === (initial.preferredEnvironmentId ?? null) &&
    rememberLastSelection === (initial.rememberLastSelection ?? false) &&
    sameData(input.repositoryKeys, initial.mode === "scratch" ? [] : (initial.repositoryKeys ?? []))
  ) {
    return {};
  }
  const preferences = {
    ...(preferredEnvironmentId === null ? {} : { preferredEnvironmentId }),
    ...(rememberLastSelection ? { rememberLastSelection } : {}),
    ...(!input.selectionCleared && lastSelection
      ? {
          lastSelection:
            mode === "scratch" ? { ...lastSelection, repositoryKeys: [] } : lastSelection,
        }
      : {}),
  };
  const repositoryKeys = (
    rememberLastSelection ? input.repositoryKeys : input.activeRepositoryKeys
  ).map((key) => TrimmedNonEmptyString.make(key));
  return {
    draftScopeDefault: normalizeTagDraftScopeDefault(
      mode === "scratch" ? { mode, ...preferences } : { mode, ...preferences, repositoryKeys },
    ),
  };
}

export function buildTagSelectionUpdate(
  tag: TagEntity,
  remember: boolean,
  environmentId: EnvironmentId,
  repositoryKeys: readonly string[],
  current: Pick<MergedTagRegistry, "activeTagsById">,
): TagUpdateInput | null {
  // Opening a scratch project can outlive a change to this tag on another device.
  const latest = current.activeTagsById.get(tag.id);
  if (!latest || !tagDraftScopeDefaultsEqual(latest.draftScopeDefault, tag.draftScopeDefault)) {
    return null;
  }
  const config = resolveTagDraftScopeDefault(tag);
  if (!remember && !config.rememberLastSelection) return null;
  const draftScopeDefault = normalizeTagDraftScopeDefault({
    ...config,
    rememberLastSelection: remember,
    ...(remember
      ? {
          lastSelection: {
            environmentId,
            repositoryKeys:
              config.mode === "scratch"
                ? []
                : repositoryKeys.map((key) => TrimmedNonEmptyString.make(key)),
          },
        }
      : {}),
  });
  return sameData(config, draftScopeDefault) ? null : { id: tag.id, draftScopeDefault };
}

export interface PartitionFilterTagsInput {
  readonly tags: ReadonlyArray<TagEntity>;
  readonly usageCountByTagId?: ReadonlyMap<TagId, number>;
  readonly activeTagId?: TagId | null;
  readonly maxVisible?: number;
}

export interface PartitionedFilterTags {
  readonly visible: ReadonlyArray<TagEntity>;
  readonly overflow: ReadonlyArray<TagEntity>;
}

/**
 * Splits filter tags into a compact row of common tags (pinned first, then most used across
 * current repositories, then tag order) plus collapsible overflow tags. If `activeTagId` falls in
 * overflow, it is promoted into the visible row so the active filter stays immediately visible.
 */
export function partitionFilterTags(input: PartitionFilterTagsInput): PartitionedFilterTags {
  const maxVisible = Math.max(0, input.maxVisible ?? 3);
  if (input.tags.length === 0) {
    return { visible: [], overflow: [] };
  }
  const usage = input.usageCountByTagId;
  const ranked = input.tags
    .map((tag, index) => ({
      tag,
      index,
      pinned: tag.pinnedAt !== null ? 1 : 0,
      count: usage?.get(tag.id) ?? 0,
    }))
    .sort((left, right) => {
      if (left.pinned !== right.pinned) return right.pinned - left.pinned;
      if (left.count !== right.count) return right.count - left.count;
      return left.index - right.index;
    })
    .map((entry) => entry.tag);

  if (ranked.length <= maxVisible) {
    return { visible: ranked, overflow: [] };
  }

  const visible = ranked.slice(0, maxVisible);
  const overflow = ranked.slice(maxVisible);
  if (input.activeTagId != null && maxVisible > 0) {
    const activeOverflowIndex = overflow.findIndex((tag) => tag.id === input.activeTagId);
    if (activeOverflowIndex >= 0) {
      const [activeTag] = overflow.splice(activeOverflowIndex, 1);
      const displaced = visible.pop();
      if (activeTag !== undefined) {
        visible.push(activeTag);
      }
      if (displaced !== undefined) {
        overflow.unshift(displaced);
      }
    }
  }
  return { visible, overflow };
}

/**
 * Derive a v4 UUID safely across browser (including plain-HTTP LAN origins where `randomUUID` is
 * absent) and React Native / Hermes (where `globalThis.crypto` may be undefined).
 */
export function generateTagUuidV4(): string {
  const bytes = new Uint8Array(16);
  const getRandomValues = globalThis.crypto?.getRandomValues;
  if (typeof getRandomValues === "function") {
    getRandomValues.call(globalThis.crypto, bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      // oxlint-disable-next-line effecttsgo/global-random -- Hermes fallback when crypto.getRandomValues is absent; mobile injects expo-crypto uuidv4.
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function generateTagId(): TagId {
  return TagId.make(generateTagUuidV4());
}

function generateTagCommandId(): CommandId {
  return CommandId.make(generateTagUuidV4());
}

function makeTagMutationTimestamp(nowMs?: number): IsoDateTime {
  const dateTime =
    nowMs === undefined
      ? // oxlint-disable-next-line effecttsgo/global-date -- client mutation stamps run outside Effect services.
        DateTime.makeUnsafe(Date.now())
      : DateTime.makeUnsafe(nowMs);
  return IsoDateTime.make(DateTime.formatIso(dateTime));
}

export function orderTagWriteTargets(
  connectedEnvironmentIds: ReadonlyArray<EnvironmentId>,
  primaryEnvironmentId?: EnvironmentId | null,
): EnvironmentId[] {
  const unique: Array<EnvironmentId> = [];
  const seen = new Set<EnvironmentId>();
  for (const environmentId of connectedEnvironmentIds) {
    if (seen.has(environmentId)) continue;
    seen.add(environmentId);
    unique.push(environmentId);
  }
  if (unique.length <= 1 || primaryEnvironmentId == null || !seen.has(primaryEnvironmentId)) {
    return unique;
  }
  return [primaryEnvironmentId, ...unique.filter((id) => id !== primaryEnvironmentId)];
}

export interface SetScratchThreadTagsInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly tagIds: ReadonlyArray<TagId>;
  readonly source?: ScratchThreadTagSource;
  readonly commandId?: CommandId;
  /**
   * When true (initial draft delivery), drops unresolvable/stale destination tags and retries on
   * server `InvalidScratchTagId` rejections so valid tags still land. Explicit edits keep this
   * false so failed creation or missing destination tags surface an error.
   */
  readonly allowPartial?: boolean;
}

export interface TagFanoutResult<A> {
  readonly primaryEnvironmentId: EnvironmentId;
  readonly value: A;
  readonly fanoutEnvironmentIds: ReadonlyArray<EnvironmentId>;
}

export interface TagFanoutTransport<ETag = TagError, EScratch = ETag> {
  readonly create: (
    environmentId: EnvironmentId,
    input: TagCreateInput,
  ) => Effect.Effect<TagEntity, ETag>;
  readonly update: (
    environmentId: EnvironmentId,
    input: TagUpdateInput,
  ) => Effect.Effect<TagEntity, ETag>;
  readonly delete: (
    environmentId: EnvironmentId,
    input: TagDeleteInput,
  ) => Effect.Effect<TagEntity, ETag>;
  readonly setRepositoryTags: (
    environmentId: EnvironmentId,
    input: TagSetRepositoryTagsInput,
  ) => Effect.Effect<TagRegistrySnapshot, ETag>;
  readonly reorder: (
    environmentId: EnvironmentId,
    input: TagReorderInput,
  ) => Effect.Effect<TagRegistrySnapshot, ETag>;
  readonly syncApply?: (
    environmentId: EnvironmentId,
    input: TagClientSyncApplyInput,
  ) => Effect.Effect<TagSyncResult, ETag>;
  readonly setScratchThreadTags: (input: {
    readonly environmentId: EnvironmentId;
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly tagIds: ReadonlyArray<TagId>;
    readonly source: ScratchThreadTagSource;
  }) => Effect.Effect<void, EScratch>;
}

export interface TagFanoutWriterOptions<ETag = TagError, EScratch = ETag> {
  readonly transport: TagFanoutTransport<ETag, EScratch>;
  readonly getConnectedEnvironmentIds: () => ReadonlyArray<EnvironmentId>;
  readonly getPrimaryEnvironmentId?: () => EnvironmentId | null | undefined;
  readonly getMergedTagById?: (tagId: TagId) => TagEntity | undefined;
  readonly getMergedRegistry?: () => MergedTagRegistry | undefined;
  readonly getEnvironmentSnapshot?: (
    environmentId: EnvironmentId,
  ) => TagRegistrySnapshot | undefined;
  readonly generateId?: () => TagId;
  readonly generateCommandId?: () => CommandId;
  readonly now?: () => IsoDateTime;
  readonly onFanoutError?: (context: {
    readonly environmentId: EnvironmentId;
    readonly operation: "create" | "update" | "delete" | "setRepositoryTags" | "reorder";
    readonly error: ETag;
  }) => Effect.Effect<void>;
}

function isTagNotFoundError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const record = error as {
    readonly _tag?: unknown;
    readonly reason?: unknown;
    readonly message?: unknown;
  };
  if (record._tag === "TagError" && record.reason === "not_found") return true;
  return typeof record.message === "string" && /was not found|does not exist/i.test(record.message);
}

function findRejectedScratchTagId(
  error: unknown,
  candidateTagIds: ReadonlyArray<TagId>,
  depth = 0,
): TagId | null {
  if (depth > 3 || error === null || error === undefined) return null;
  const matchInText = (text: string): TagId | null => {
    for (const id of candidateTagIds) {
      if (text.includes(`InvalidScratchTagId: Tag '${id}' does not exist or has been deleted.`)) {
        return id;
      }
    }
    return null;
  };
  if (typeof error === "string") {
    return matchInText(error);
  }
  if (typeof error !== "object") return null;
  const record = error as {
    readonly message?: unknown;
    readonly detail?: unknown;
    readonly cause?: unknown;
  };
  for (const field of [record.detail, record.message]) {
    if (typeof field === "string") {
      const matched = matchInText(field);
      if (matched !== null) return matched;
    }
  }
  return findRejectedScratchTagId(record.cause, candidateTagIds, depth + 1);
}

function noConnectedEnvironmentError(): TagError {
  return new TagError({
    reason: "storage",
    message: "No connected environment is available to write tag changes.",
  });
}

export function createTagFanoutWriter<ETag = TagError, EScratch = ETag>(
  options: TagFanoutWriterOptions<ETag, EScratch>,
) {
  const genId = options.generateId ?? generateTagId;
  const genCommandId = options.generateCommandId ?? generateTagCommandId;
  const now = options.now ?? (() => makeTagMutationTimestamp());

  const resolveMergedTag = (tagId: TagId): TagEntity | undefined => {
    const registry = options.getMergedRegistry?.();
    if (registry !== undefined) {
      const canonical = resolveCanonicalTagId(tagId, registry.tagsById);
      const live = canonical === null ? undefined : registry.activeTagsById.get(canonical);
      if (live !== undefined) return live;
      return registry.tagsById.get(tagId);
    }
    return options.getMergedTagById?.(tagId);
  };

  const findLocalCanonicalActiveTag = (
    environmentId: EnvironmentId,
    tagId: TagId,
  ): TagEntity | undefined => {
    const snap = options.getEnvironmentSnapshot?.(environmentId);
    if (snap === undefined) return undefined;
    const byId = new Map(snap.tags.map((entry) => [entry.id, entry]));
    const canonical = resolveCanonicalTagId(tagId, byId);
    const direct = canonical === null ? undefined : byId.get(canonical);
    return direct !== undefined && direct.deletedAt === null ? direct : undefined;
  };

  const findLocalActiveAlias = (
    environmentId: EnvironmentId,
    tag: Pick<TagEntity, "id" | "normalizedName">,
  ): TagEntity | undefined => {
    const direct = findLocalCanonicalActiveTag(environmentId, tag.id);
    if (direct !== undefined) return direct;
    const snap = options.getEnvironmentSnapshot?.(environmentId);
    return snap?.tags.find(
      (entry) => entry.deletedAt === null && entry.normalizedName === tag.normalizedName,
    );
  };

  const collectAliasIdsForDelete = (
    environmentId: EnvironmentId,
    requestedId: TagId,
  ): ReadonlyArray<TagId> => {
    const registry = options.getMergedRegistry?.();
    const targetTag = resolveMergedTag(requestedId);
    const canonicalId =
      registry !== undefined
        ? (resolveCanonicalTagId(requestedId, registry.tagsById) ?? requestedId)
        : (targetTag?.id ?? requestedId);
    const candidateIds = new Set<TagId>([requestedId, canonicalId]);
    if (registry !== undefined) {
      for (const entry of registry.allTags) {
        if (
          resolveCanonicalTagId(entry.id, registry.tagsById) === canonicalId ||
          (targetTag !== undefined && entry.normalizedName === targetTag.normalizedName)
        ) {
          candidateIds.add(entry.id);
        }
      }
    }
    const snap = options.getEnvironmentSnapshot?.(environmentId);
    if (snap === undefined) {
      return Array.from(candidateIds);
    }
    const localIds: Array<TagId> = [];
    for (const entry of snap.tags) {
      if (entry.deletedAt !== null) continue;
      if (
        candidateIds.has(entry.id) ||
        (targetTag !== undefined && entry.normalizedName === targetTag.normalizedName)
      ) {
        localIds.push(entry.id);
      }
    }
    return localIds;
  };

  /**
   * Ensure each requested tag exists on `environmentId`, mapping to an existing same-name local
   * tag if the host is non-peered and already holds a duplicate under a different ID, or
   * backfilling via `transport.create` when missing.
   */
  const ensureTagsOnEnvironmentDetailed = Effect.fn("tags.ensureTagsOnEnvironment")(function* (
    environmentId: EnvironmentId,
    tagIds: ReadonlyArray<TagId>,
  ): Effect.fn.Return<{
    readonly idMap: ReadonlyMap<TagId, TagId>;
    readonly confirmedIds: ReadonlySet<TagId>;
  }> {
    const idMap = new Map<TagId, TagId>();
    const confirmedIds = new Set<TagId>();
    const uniqueIds = Array.from(new Set(tagIds));
    for (const requestedId of uniqueIds) {
      const tag = resolveMergedTag(requestedId);
      if (tag === undefined || tag.deletedAt !== null) {
        idMap.set(requestedId, requestedId);
        continue;
      }
      const localExisting =
        options.transport.syncApply !== undefined
          ? findLocalCanonicalActiveTag(environmentId, tag.id)
          : findLocalActiveAlias(environmentId, tag);
      if (localExisting !== undefined) {
        idMap.set(requestedId, localExisting.id);
        confirmedIds.add(localExisting.id);
        continue;
      }
      if (options.transport.syncApply !== undefined) {
        const synced = yield* options.transport
          .syncApply(environmentId, { payload: { tags: [tag], repositoryTags: [] } })
          .pipe(Effect.orElseSucceed(() => undefined));
        if (synced !== undefined) {
          const syncedById = new Map(synced.snapshot.tags.map((entry) => [entry.id, entry]));
          const canonical = resolveCanonicalTagId(tag.id, syncedById);
          idMap.set(requestedId, canonical ?? tag.id);
          if (canonical !== null) {
            confirmedIds.add(canonical);
          }
          continue;
        }
      } else {
        const created = yield* options.transport
          .create(environmentId, {
            id: tag.id,
            name: tag.name,
            color: tag.color,
            ...(tag.icon === undefined ? {} : { icon: tag.icon }),
            sortOrder: tag.sortOrder,
            pinnedAt: tag.pinnedAt,
            ...(tag.draftScopeDefault === undefined
              ? {}
              : { draftScopeDefault: tag.draftScopeDefault }),
            updatedAt: tag.createdAt,
          })
          .pipe(Effect.orElseSucceed(() => undefined));
        if (created !== undefined) {
          idMap.set(requestedId, created.id);
          confirmedIds.add(created.id);
          continue;
        }
      }
      const fallbackLocal = findLocalActiveAlias(environmentId, tag);
      if (fallbackLocal !== undefined) {
        idMap.set(requestedId, fallbackLocal.id);
        confirmedIds.add(fallbackLocal.id);
      } else {
        idMap.set(requestedId, tag.id);
      }
    }
    return { idMap, confirmedIds };
  });

  const ensureTagsOnEnvironment = (
    environmentId: EnvironmentId,
    tagIds: ReadonlyArray<TagId>,
  ): Effect.Effect<ReadonlyMap<TagId, TagId>> =>
    ensureTagsOnEnvironmentDetailed(environmentId, tagIds).pipe(
      Effect.map((result) => result.idMap),
    );

  const invokeWithBackfill = <TPayload, TResult>(
    environmentId: EnvironmentId,
    payload: TPayload,
    backfillTagIds: ReadonlyArray<TagId>,
    invoke: (environmentId: EnvironmentId, payload: TPayload) => Effect.Effect<TResult, ETag>,
    remapPayload?: (payload: TPayload, idMap: ReadonlyMap<TagId, TagId>) => TPayload,
  ): Effect.Effect<TResult, ETag> =>
    invoke(environmentId, payload).pipe(
      Effect.catchIf(
        (error) =>
          backfillTagIds.length > 0 &&
          (options.getMergedRegistry !== undefined || options.getMergedTagById !== undefined) &&
          isTagNotFoundError(error),
        // Star topology: if a peer/primary lacks a tag created on another host, backfill/resolve once and retry.
        () =>
          ensureTagsOnEnvironment(environmentId, backfillTagIds).pipe(
            Effect.flatMap((idMap) =>
              invoke(
                environmentId,
                remapPayload === undefined ? payload : remapPayload(payload, idMap),
              ),
            ),
          ),
      ),
    );

  const collectRenamedAliases = (
    updated: TagEntity,
    preUpdateNormalizedName: string | undefined,
    targetEnvironmentId: EnvironmentId,
  ): ReadonlyArray<TagEntity> => {
    const aliases = new Map<TagId, TagEntity>();
    const visit = (tags: ReadonlyArray<TagEntity>) => {
      const byId = new Map(tags.map((entry) => [entry.id, entry]));
      for (const entry of tags) {
        if (entry.id === updated.id || aliases.has(entry.id)) continue;
        const pointsToUpdated =
          entry.mergedIntoTagId === updated.id ||
          resolveCanonicalTagId(entry.id, byId) === updated.id;
        const samePreUpdateName =
          preUpdateNormalizedName !== undefined &&
          entry.deletedAt === null &&
          entry.normalizedName === preUpdateNormalizedName;
        if (!pointsToUpdated && !samePreUpdateName) continue;
        aliases.set(entry.id, {
          ...entry,
          name: updated.name,
          normalizedName: updated.normalizedName,
          updatedAt: updated.updatedAt,
          updatedByEnvironmentId: updated.updatedByEnvironmentId,
          deletedAt: updated.updatedAt,
          mergedIntoTagId: updated.id,
        });
      }
    };
    const merged = options.getMergedRegistry?.();
    if (merged !== undefined) visit(merged.allTags);
    const targetSnap = options.getEnvironmentSnapshot?.(targetEnvironmentId);
    if (targetSnap !== undefined) visit(targetSnap.tags);
    return Array.from(aliases.values());
  };

  const runFanout = Effect.fn("tags.runFanout")(function* <TPayload, TResult>(
    operation: "create" | "update" | "delete" | "setRepositoryTags" | "reorder",
    payload: TPayload,
    invoke: (environmentId: EnvironmentId, payload: TPayload) => Effect.Effect<TResult, ETag>,
    backfillTagIds: ReadonlyArray<TagId> = [],
    remapPayload?: (payload: TPayload, idMap: ReadonlyMap<TagId, TagId>) => TPayload,
    toSyncPayload?: (value: TResult, targetEnvironmentId: EnvironmentId) => TagSyncPayload | null,
  ): Effect.fn.Return<TagFanoutResult<TResult>, ETag | TagError> {
    const targets = orderTagWriteTargets(
      options.getConnectedEnvironmentIds(),
      options.getPrimaryEnvironmentId?.() ?? null,
    );
    const primaryEnvironmentId = targets[0];
    if (primaryEnvironmentId === undefined) {
      return yield* noConnectedEnvironmentError();
    }
    const value = yield* invokeWithBackfill(
      primaryEnvironmentId,
      payload,
      backfillTagIds,
      invoke,
      remapPayload,
    );
    const fanoutEnvironmentIds = targets.slice(1);
    const syncApply = options.transport.syncApply;
    if (fanoutEnvironmentIds.length > 0) {
      yield* Effect.forEach(
        fanoutEnvironmentIds,
        (environmentId) => {
          // Replicate the primary's committed record so secondary environments preserve
          // `updatedByEnvironmentId = primaryEnvironmentId` instead of stamping competing LWW
          // versions with the same `updatedAt` (an older peer with a higher ID would strip newer
          // fields and win tie-breaking back over primary).
          const syncPayload =
            syncApply !== undefined && toSyncPayload !== undefined
              ? toSyncPayload(value, environmentId)
              : null;
          const replicate: Effect.Effect<void, ETag> =
            syncApply !== undefined && syncPayload !== null
              ? syncApply(environmentId, {
                  payload: syncPayload,
                  sourceEnvironmentId: primaryEnvironmentId,
                }).pipe(Effect.asVoid)
              : invokeWithBackfill(
                  environmentId,
                  payload,
                  backfillTagIds,
                  invoke,
                  remapPayload,
                ).pipe(Effect.asVoid);
          return replicate.pipe(
            Effect.catch((error) =>
              options.onFanoutError === undefined
                ? Effect.logWarning("Tag fan-out write failed.", {
                    environmentId,
                    operation,
                    error,
                  })
                : options.onFanoutError({ environmentId, operation, error }),
            ),
          );
        },
        { concurrency: "unbounded", discard: true },
      ).pipe(Effect.forkDetach({ startImmediately: true }));
    }
    return {
      primaryEnvironmentId,
      value,
      fanoutEnvironmentIds,
    };
  });

  const deleteOnEnvironment = Effect.fn("tags.deleteOnEnvironment")(function* (
    environmentId: EnvironmentId,
    payload: TagDeleteInput,
    isPrimary: boolean,
  ): Effect.fn.Return<TagEntity, ETag> {
    const localAliases = collectAliasIdsForDelete(environmentId, payload.id);
    if (localAliases.length === 0) {
      if (!isPrimary) {
        const target = resolveMergedTag(payload.id);
        if (target !== undefined) {
          return { ...target, deletedAt: payload.updatedAt ?? now() };
        }
      }
      return yield* invokeWithBackfill(environmentId, payload, [payload.id], (env, next) =>
        options.transport.delete(env, next),
      );
    }
    let lastDeleted: TagEntity | undefined;
    for (const aliasId of localAliases) {
      const deleted = yield* options.transport
        .delete(environmentId, { ...payload, id: aliasId })
        .pipe(
          Effect.catchIf(
            (error) => localAliases.length > 1 && isTagNotFoundError(error),
            () => Effect.undefined,
          ),
        );
      if (deleted !== undefined) {
        lastDeleted = deleted;
      }
    }
    if (lastDeleted !== undefined) {
      return lastDeleted;
    }
    return yield* invokeWithBackfill(environmentId, payload, [payload.id], (env, next) =>
      options.transport.delete(env, next),
    );
  });

  return {
    createTag: (input: TagCreateInput) => {
      const payload: TagCreateInput = {
        ...input,
        id: input.id ?? genId(),
        updatedAt: input.updatedAt ?? now(),
      };
      return runFanout("create", payload, options.transport.create, [], undefined, (created) => ({
        tags: [created],
        repositoryTags: [],
      }));
    },
    updateTag: (input: TagUpdateInput) => {
      const payload: TagUpdateInput = {
        ...input,
        updatedAt: input.updatedAt ?? now(),
      };
      const preUpdateNormalizedName = resolveMergedTag(payload.id)?.normalizedName;
      return runFanout(
        "update",
        payload,
        options.transport.update,
        [payload.id],
        (current, idMap) => ({ ...current, id: idMap.get(current.id) ?? current.id }),
        (updated, targetEnvironmentId) => {
          const renamed =
            payload.name !== undefined && updated.normalizedName !== preUpdateNormalizedName;
          return {
            tags: renamed
              ? [
                  updated,
                  ...collectRenamedAliases(updated, preUpdateNormalizedName, targetEnvironmentId),
                ]
              : [updated],
            repositoryTags: [],
          };
        },
      );
    },
    deleteTag: Effect.fn("tags.deleteTag")(function* (input: TagDeleteInput) {
      const payload: TagDeleteInput = {
        ...input,
        updatedAt: input.updatedAt ?? now(),
      };
      const targets = orderTagWriteTargets(
        options.getConnectedEnvironmentIds(),
        options.getPrimaryEnvironmentId?.() ?? null,
      );
      const primaryEnvironmentId = targets[0];
      if (primaryEnvironmentId === undefined) {
        return yield* noConnectedEnvironmentError();
      }
      const value = yield* deleteOnEnvironment(primaryEnvironmentId, payload, true);
      const fanoutEnvironmentIds = targets.slice(1);
      if (fanoutEnvironmentIds.length > 0) {
        yield* Effect.forEach(
          fanoutEnvironmentIds,
          (environmentId) =>
            deleteOnEnvironment(environmentId, payload, false).pipe(
              Effect.catch((error) =>
                options.onFanoutError === undefined
                  ? Effect.logWarning("Tag fan-out write failed.", {
                      environmentId,
                      operation: "delete",
                      error,
                    })
                  : options.onFanoutError({ environmentId, operation: "delete", error }),
              ),
              Effect.asVoid,
            ),
          { concurrency: "unbounded", discard: true },
        ).pipe(Effect.forkDetach({ startImmediately: true }));
      }
      return {
        primaryEnvironmentId,
        value,
        fanoutEnvironmentIds,
      };
    }),
    setRepositoryTags: (input: TagSetRepositoryTagsInput) => {
      const payload: TagSetRepositoryTagsInput = {
        ...input,
        updatedAt: input.updatedAt ?? now(),
      };
      // Binding updates never touch TagEntity metadata; fanning out `setRepositoryTags` directly
      // ensures secondary-only bindings for this repository are also tombstoned.
      return runFanout(
        "setRepositoryTags",
        payload,
        options.transport.setRepositoryTags,
        payload.tagIds,
        (current, idMap) => ({
          ...current,
          tagIds: Array.from(new Set(current.tagIds.map((id) => idMap.get(id) ?? id))),
        }),
      );
    },
    reorderTags: (input: TagReorderInput) => {
      const payload: TagReorderInput = {
        ...input,
        updatedAt: input.updatedAt ?? now(),
      };
      return runFanout(
        "reorder",
        payload,
        (environmentId, current) =>
          options.getMergedRegistry !== undefined || options.getMergedTagById !== undefined
            ? ensureTagsOnEnvironment(environmentId, current.orderedTagIds).pipe(
                Effect.flatMap((idMap) =>
                  options.transport.reorder(environmentId, {
                    ...current,
                    orderedTagIds: Array.from(
                      new Set(current.orderedTagIds.map((id) => idMap.get(id) ?? id)),
                    ),
                  }),
                ),
              )
            : options.transport.reorder(environmentId, current),
        payload.orderedTagIds,
        (current, idMap) => ({
          ...current,
          orderedTagIds: Array.from(
            new Set(current.orderedTagIds.map((id) => idMap.get(id) ?? id)),
          ),
        }),
        (snapshot) => ({ tags: snapshot.tags, repositoryTags: [] }),
      );
    },
    setScratchThreadTags: Effect.fn("tags.setScratchThreadTags")(function* (
      input: SetScratchThreadTagsInput,
    ) {
      let resolvedTagIds = input.tagIds;
      const source = input.source ?? "manual";
      const allowPartial = input.allowPartial === true;
      if (resolvedTagIds.length === 0) {
        return yield* options.transport.setScratchThreadTags({
          environmentId: input.environmentId,
          commandId: input.commandId ?? genCommandId(),
          threadId: input.threadId,
          tagIds: [],
          source,
        });
      }
      const mergedRegistry = options.getMergedRegistry?.();
      if (!allowPartial) {
        if (mergedRegistry !== undefined || options.getMergedTagById !== undefined) {
          const idMap = yield* ensureTagsOnEnvironment(input.environmentId, resolvedTagIds);
          resolvedTagIds = Array.from(new Set(resolvedTagIds.map((id) => idMap.get(id) ?? id)));
        }
        return yield* options.transport.setScratchThreadTags({
          environmentId: input.environmentId,
          commandId: input.commandId ?? genCommandId(),
          threadId: input.threadId,
          tagIds: resolvedTagIds,
          source,
        });
      }
      if (mergedRegistry !== undefined) {
        resolvedTagIds = resolveCanonicalTagIds(resolvedTagIds, mergedRegistry.tagsById);
      }
      let confirmedIds: ReadonlySet<TagId> | null = null;
      if (
        resolvedTagIds.length > 0 &&
        (mergedRegistry !== undefined || options.getMergedTagById !== undefined)
      ) {
        const ensured = yield* ensureTagsOnEnvironmentDetailed(input.environmentId, resolvedTagIds);
        confirmedIds = ensured.confirmedIds;
        resolvedTagIds = Array.from(
          new Set(resolvedTagIds.map((id) => ensured.idMap.get(id) ?? id)),
        );
      }
      const envSnap = options.getEnvironmentSnapshot?.(input.environmentId);
      if (resolvedTagIds.length > 0 && envSnap !== undefined) {
        // Resolve against the destination snapshot so unknown/unbackfilled remote tags cannot
        // cause the destination server to reject the entire manual assignment.
        const envTagsById = new Map(envSnap.tags.map((tag) => [tag.id, tag]));
        const destinationIds: Array<TagId> = [];
        const seen = new Set<TagId>();
        for (const id of resolvedTagIds) {
          let candidate: TagId | null = null;
          if (confirmedIds?.has(id)) {
            candidate = id;
          } else {
            const canonical = resolveCanonicalTagId(id, envTagsById);
            const target = canonical === null ? undefined : envTagsById.get(canonical);
            if (target !== undefined && target.deletedAt === null) {
              candidate = target.id;
            }
          }
          if (candidate !== null && !seen.has(candidate)) {
            seen.add(candidate);
            destinationIds.push(candidate);
          }
        }
        resolvedTagIds = destinationIds;
      }
      if (resolvedTagIds.length === 0) {
        return;
      }
      const dispatchWithInvalidTagRetry = (
        tagIds: ReadonlyArray<TagId>,
        commandId: CommandId,
      ): Effect.Effect<void, EScratch> =>
        options.transport
          .setScratchThreadTags({
            environmentId: input.environmentId,
            commandId,
            threadId: input.threadId,
            tagIds,
            source,
          })
          .pipe(
            Effect.catchIf(
              (error) => findRejectedScratchTagId(error, tagIds) !== null,
              (error) => {
                const invalidId = findRejectedScratchTagId(error, tagIds)!;
                const remaining = tagIds.filter((id) => id !== invalidId);
                if (remaining.length === 0) {
                  return Effect.void;
                }
                return dispatchWithInvalidTagRetry(remaining, genCommandId());
              },
            ),
          );
      return yield* dispatchWithInvalidTagRetry(resolvedTagIds, input.commandId ?? genCommandId());
    }),
  };
}

export interface ReconcileConnectedTagsEnvironment {
  readonly environmentId: EnvironmentId;
  readonly capabilities?: Pick<ExecutionEnvironmentCapabilities, "repositoryTags"> | undefined;
  readonly hasWritePermission: boolean;
  readonly snapshot: TagRegistrySnapshot | undefined;
}

export interface ReconcileConnectedTagsFailure<E = unknown> {
  readonly environmentId: EnvironmentId;
  readonly error: E;
}

export interface ReconcileConnectedTagsInput<E = unknown> {
  readonly environments: ReadonlyArray<ReconcileConnectedTagsEnvironment>;
  readonly syncApply: (
    environmentId: EnvironmentId,
    input: TagClientSyncApplyInput,
  ) => Effect.Effect<TagSyncResult, E>;
  readonly onError?: (failure: ReconcileConnectedTagsFailure<E>) => Effect.Effect<void>;
}

export interface ReconcileConnectedTagsResult<E = unknown> {
  readonly mergedSnapshot: TagRegistrySnapshot;
  readonly eligibleEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly skippedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly appliedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly snapshotsByEnvironment: ReadonlyMap<EnvironmentId, TagRegistrySnapshot>;
  readonly failures: ReadonlyArray<ReconcileConnectedTagsFailure<E>>;
}

const hasTagDelta = (payload: TagRegistrySnapshot): boolean =>
  payload.tags.length > 0 || payload.repositoryTags.length > 0;

function pickTagDeltaSourceEnvironmentId(
  target: ReconcileConnectedTagsEnvironment & { readonly snapshot: TagRegistrySnapshot },
  eligible: ReadonlyArray<
    ReconcileConnectedTagsEnvironment & { readonly snapshot: TagRegistrySnapshot }
  >,
): EnvironmentId | undefined {
  let soleContributor: EnvironmentId | undefined;
  for (const candidate of eligible) {
    if (candidate.environmentId === target.environmentId) continue;
    const deltaFromCandidate = mergeTagRegistries(target.snapshot, candidate.snapshot).changed;
    if (!hasTagDelta(deltaFromCandidate)) continue;
    if (soleContributor !== undefined) {
      return undefined;
    }
    soleContributor = candidate.environmentId;
  }
  return soleContributor;
}

/**
 * Reconciles repository tags and bindings bidirectionally across connected environments that
 * advertise `capabilities.repositoryTags` and grant `AuthOrchestrationOperateScope`.
 */
export const reconcileConnectedTags = Effect.fn("tags.reconcileConnectedTags")(function* <
  E = unknown,
>(input: ReconcileConnectedTagsInput<E>): Effect.fn.Return<ReconcileConnectedTagsResult<E>> {
  const seenEnvironmentIds = new Set<EnvironmentId>();
  const eligible: Array<
    ReconcileConnectedTagsEnvironment & { readonly snapshot: TagRegistrySnapshot }
  > = [];
  const skippedEnvironmentIds: Array<EnvironmentId> = [];
  const snapshotsByEnvironment = new Map<EnvironmentId, TagRegistrySnapshot>();

  for (const environment of input.environments) {
    if (seenEnvironmentIds.has(environment.environmentId)) continue;
    seenEnvironmentIds.add(environment.environmentId);
    if (environment.snapshot !== undefined) {
      snapshotsByEnvironment.set(environment.environmentId, environment.snapshot);
    }
    if (
      environment.capabilities?.repositoryTags === true &&
      environment.hasWritePermission &&
      environment.snapshot !== undefined
    ) {
      eligible.push({
        ...environment,
        snapshot: environment.snapshot,
      });
    } else {
      skippedEnvironmentIds.push(environment.environmentId);
    }
  }

  const eligibleEnvironmentIds = eligible.map((env) => env.environmentId);
  if (eligible.length === 0) {
    return {
      mergedSnapshot: EMPTY_TAG_REGISTRY_SNAPSHOT,
      eligibleEnvironmentIds,
      skippedEnvironmentIds,
      appliedEnvironmentIds: [],
      snapshotsByEnvironment,
      failures: [],
    };
  }

  let mergedSnapshot: TagRegistrySnapshot = EMPTY_TAG_REGISTRY_SNAPSHOT;
  for (const env of eligible) {
    mergedSnapshot = mergeTagRegistries(mergedSnapshot, env.snapshot).merged;
  }
  if (eligible.length === 1) {
    mergedSnapshot = mergeTagRegistries(mergedSnapshot, EMPTY_TAG_REGISTRY_SNAPSHOT).merged;
    return {
      mergedSnapshot,
      eligibleEnvironmentIds,
      skippedEnvironmentIds,
      appliedEnvironmentIds: [],
      snapshotsByEnvironment,
      failures: [],
    };
  }

  const appliedEnvironmentIds: Array<EnvironmentId> = [];
  const failures: Array<ReconcileConnectedTagsFailure<E>> = [];

  for (const target of eligible) {
    const missingDelta = mergeTagRegistries(target.snapshot, mergedSnapshot).changed;
    if (!hasTagDelta(missingDelta)) {
      continue;
    }
    const sourceEnvironmentId = pickTagDeltaSourceEnvironmentId(target, eligible);
    const applyInput: TagClientSyncApplyInput =
      sourceEnvironmentId === undefined
        ? { payload: missingDelta }
        : { payload: missingDelta, sourceEnvironmentId };
    const applied = yield* input.syncApply(target.environmentId, applyInput).pipe(
      Effect.matchEffect({
        onFailure: (error) => {
          const failure: ReconcileConnectedTagsFailure<E> = {
            environmentId: target.environmentId,
            error,
          };
          failures.push(failure);
          return (
            input.onError === undefined
              ? Effect.logWarning("Tag client bridge reconciliation failed for environment.", {
                  environmentId: target.environmentId,
                  error,
                })
              : input.onError(failure)
          ).pipe(Effect.as(null));
        },
        onSuccess: (result) => Effect.succeed(result),
      }),
    );
    if (applied !== null) {
      appliedEnvironmentIds.push(target.environmentId);
      snapshotsByEnvironment.set(target.environmentId, applied.snapshot);
      mergedSnapshot = mergeTagRegistries(mergedSnapshot, applied.snapshot).merged;
    }
  }

  return {
    mergedSnapshot,
    eligibleEnvironmentIds,
    skippedEnvironmentIds,
    appliedEnvironmentIds,
    snapshotsByEnvironment,
    failures,
  };
});

export interface ReconcileTagsCommandInput {
  readonly environments?: ReadonlyArray<
    Omit<ReconcileConnectedTagsEnvironment, "snapshot"> & {
      readonly snapshot?: TagRegistrySnapshot | undefined;
    }
  >;
  readonly environmentIds?: ReadonlyArray<EnvironmentId>;
}

const DEFAULT_TAG_SUBSCRIPTION_FIRST_FRAME_TIMEOUT_MS = 5_000;
const TAG_CACHE_PERSIST_INTERVAL = "2 seconds";

export interface EnvironmentTagCacheState {
  readonly cacheRead: boolean;
  readonly snapshot: TagRegistrySnapshot | null;
}

const EMPTY_ENVIRONMENT_TAG_CACHE_STATE: EnvironmentTagCacheState = Object.freeze({
  cacheRead: false,
  snapshot: null,
});

interface SharedTagCacheEntry {
  readonly state: SubscriptionRef.SubscriptionRef<EnvironmentTagCacheState>;
  readonly persistenceLock: Semaphore.Semaphore;
  lastPersisted: TagRegistrySnapshot | undefined;
  lastPersistedLoaded: boolean;
  readers: number;
}

function createSharedTagCacheRegistry() {
  const entries = new Map<EnvironmentId, SharedTagCacheEntry>();
  const acquire = (environmentId: EnvironmentId) =>
    Effect.acquireRelease(
      Effect.gen(function* () {
        let entry = entries.get(environmentId);
        if (entry === undefined) {
          const state = yield* SubscriptionRef.make<EnvironmentTagCacheState>(
            EMPTY_ENVIRONMENT_TAG_CACHE_STATE,
          );
          entry = entries.get(environmentId);
          if (entry === undefined) {
            entry = {
              state,
              persistenceLock: Semaphore.makeUnsafe(1),
              lastPersisted: undefined,
              lastPersistedLoaded: false,
              readers: 0,
            };
            entries.set(environmentId, entry);
          }
        }
        entry.readers += 1;
        return entry;
      }),
      (entry) =>
        Effect.sync(() => {
          entry.readers -= 1;
          if (entry.readers === 0 && entries.get(environmentId) === entry) {
            entries.delete(environmentId);
          }
        }),
    );

  const loadPersistedOnce = (
    entry: SharedTagCacheEntry,
    environmentId: EnvironmentId,
    cache: Persistence.EnvironmentCacheStore["Service"],
  ) =>
    entry.persistenceLock.withPermit(
      Effect.gen(function* () {
        if (entry.lastPersistedLoaded) return;
        const cached = yield* cache.loadTags(environmentId).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not load cached environment tags.", {
              environmentId,
              error: String(error),
            }).pipe(Effect.as(Option.none<TagRegistrySnapshot>())),
          ),
        );
        entry.lastPersistedLoaded = true;
        entry.lastPersisted = Option.getOrUndefined(cached);
      }),
    );

  return { acquire, loadPersistedOnce };
}

const makePersistLiveTagStream =
  (sharedCache: ReturnType<typeof createSharedTagCacheRegistry>) =>
  <E, R>(
    stream: Stream.Stream<TagRegistrySnapshot, E, R>,
  ): Stream.Stream<TagRegistrySnapshot, E, R | EnvironmentSupervisor.EnvironmentSupervisor> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
        const environmentId = supervisor.target.environmentId;
        const entry = yield* sharedCache.acquire(environmentId);
        const publishInMemory = (snapshot: TagRegistrySnapshot) =>
          SubscriptionRef.update(entry.state, (current) =>
            current.snapshot !== null && sameData(current.snapshot, snapshot)
              ? current.cacheRead
                ? current
                : { cacheRead: true, snapshot: current.snapshot }
              : { cacheRead: true, snapshot },
          );

        const cache = yield* Effect.serviceOption(Persistence.EnvironmentCacheStore);
        if (Option.isNone(cache)) {
          return stream.pipe(Stream.tap(publishInMemory));
        }

        const registry = yield* Effect.serviceOption(EnvironmentRegistry.EnvironmentRegistry);
        const checkRegistered = Option.match(registry, {
          onNone: () => Effect.succeed(true),
          onSome: (service) =>
            service.entries === undefined
              ? Effect.succeed(true)
              : SubscriptionRef.get(service.entries).pipe(
                  Effect.map((registered) => registered.has(environmentId)),
                ),
        });
        // Only a removal counts: an environment the registry never listed still saves its cache.
        const isEnvironmentRegistered = (yield* checkRegistered)
          ? checkRegistered
          : Effect.succeed(true);
        const persistence = yield* Queue.sliding<TagRegistrySnapshot>(1);
        const pendingPersistence = yield* Ref.make<Option.Option<TagRegistrySnapshot>>(
          Option.none(),
        );

        const persist = Effect.fnUntraced(function* (snapshot: TagRegistrySnapshot) {
          if (!(yield* isEnvironmentRegistered)) return true;
          if (!entry.lastPersistedLoaded) {
            const cached = yield* cache.value
              .loadTags(environmentId)
              .pipe(Effect.orElseSucceed(() => Option.none<TagRegistrySnapshot>()));
            entry.lastPersistedLoaded = true;
            entry.lastPersisted = Option.getOrUndefined(cached);
          }
          if (entry.lastPersisted !== undefined && sameData(entry.lastPersisted, snapshot)) {
            return true;
          }
          const saved = yield* cache.value.saveTags(environmentId, snapshot).pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.logWarning("Could not persist cached environment tags.", {
                environmentId,
                error: String(error),
              }).pipe(Effect.as(false)),
            ),
          );
          if (saved) {
            entry.lastPersisted = snapshot;
          }
          return saved;
        }, entry.persistenceLock.withPermit);

        const persistPending = Effect.fnUntraced(function* (snapshot: TagRegistrySnapshot) {
          if (!(yield* persist(snapshot))) return;
          yield* Ref.update(pendingPersistence, (pending) =>
            Option.isSome(pending) && pending.value === snapshot ? Option.none() : pending,
          );
        });

        yield* Effect.addFinalizer(() =>
          Ref.get(pendingPersistence).pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.void,
                onSome: (snapshot) => persist(snapshot).pipe(Effect.asVoid),
              }),
            ),
          ),
        );

        yield* runCachePersistence(persistence, persistPending, TAG_CACHE_PERSIST_INTERVAL).pipe(
          Effect.forkScoped,
        );

        return stream.pipe(
          Stream.tap((snapshot) =>
            publishInMemory(snapshot).pipe(
              Effect.andThen(Ref.set(pendingPersistence, Option.some(snapshot))),
              Effect.andThen(Queue.offer(persistence, snapshot)),
              Effect.asVoid,
            ),
          ),
        );
      }),
    );

const awaitSubscriptionAtomValue = <A, E>(
  atomRegistry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  timeoutMs: number,
): Effect.Effect<A | undefined> =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* AtomRegistry.mount(atomRegistry, atom);
      const initial = atomRegistry.get(atom);
      if (AsyncResult.isSuccess(initial)) {
        return initial.value;
      }
      if (AsyncResult.isFailure(initial) && !initial.waiting) {
        return undefined;
      }
      const settled = yield* Effect.callback<A | undefined>((resume) => {
        const current = atomRegistry.get(atom);
        if (AsyncResult.isSuccess(current)) {
          resume(Effect.succeed(current.value));
          return;
        }
        if (AsyncResult.isFailure(current) && !current.waiting) {
          resume(Effect.undefined);
          return;
        }
        const unsubscribe = atomRegistry.subscribe(atom, (next) => {
          if (AsyncResult.isSuccess(next)) {
            unsubscribe();
            resume(Effect.succeed(next.value));
          } else if (AsyncResult.isFailure(next) && !next.waiting) {
            unsubscribe();
            resume(Effect.undefined);
          }
        });
        return Effect.sync(unsubscribe);
      }).pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));
      return Option.getOrUndefined(settled);
    }),
  );

export interface CreateTagAtomsOptions {
  readonly connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  /**
   * Environments whose persisted/retained tag snapshots stay merged while offline or connecting
   * (typically every enabled environment from the catalog). Defaults to `connectedEnvironmentIdsAtom`.
   */
  readonly cachedEnvironmentIdsAtom?: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly primaryEnvironmentIdAtom?: Atom.Atom<EnvironmentId | null>;
  readonly getEnvironmentCapabilities?: (
    atomRegistry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ) => Pick<ExecutionEnvironmentCapabilities, "repositoryTags"> | undefined;
  readonly subscriptionFirstFrameTimeoutMs?: number;
  readonly generateUuid?: () => string;
}

export function createTagAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  options?: CreateTagAtomsOptions,
) {
  const sharedCache = createSharedTagCacheRegistry();
  const environmentTagsAtom = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:tags",
    tag: WS_METHODS.tagsSubscribe,
    idleTtlMs: 0,
    transform: makePersistLiveTagStream(sharedCache),
  });

  const cachedEnvironmentTagsAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom(
        followStreamInEnvironment(
          environmentId,
          Stream.unwrap(
            Effect.gen(function* () {
              const entry = yield* sharedCache.acquire(environmentId);
              const cache = yield* Effect.serviceOption(Persistence.EnvironmentCacheStore);
              if (Option.isSome(cache)) {
                yield* sharedCache.loadPersistedOnce(entry, environmentId, cache.value);
              } else {
                entry.lastPersistedLoaded = true;
              }
              yield* SubscriptionRef.update(entry.state, (current) =>
                current.snapshot !== null
                  ? current.cacheRead
                    ? current
                    : { cacheRead: true, snapshot: current.snapshot }
                  : { cacheRead: true, snapshot: entry.lastPersisted ?? null },
              );
              return SubscriptionRef.changes(entry.state);
            }),
          ),
        ),
        { initialValue: EMPTY_ENVIRONMENT_TAG_CACHE_STATE },
      )
      .pipe(Atom.withLabel(`environment-data:tags:cache:${environmentId}`)),
  );

  const cachedEnvironmentTagsValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      AsyncResult.getOrElse(
        get(cachedEnvironmentTagsAtom(environmentId)),
        () => EMPTY_ENVIRONMENT_TAG_CACHE_STATE,
      ),
    ).pipe(Atom.withLabel(`environment-data:tags:cache-value:${environmentId}`)),
  );

  const cacheReadAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(cachedEnvironmentTagsValueAtom(environmentId)).cacheRead).pipe(
      Atom.withLabel(`environment-data:tags:cache-read:${environmentId}`),
    ),
  );

  const syncApply = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:tags:sync-apply",
    tag: WS_METHODS.tagsSyncApply,
  });
  const tagSyncPermissions = createCommandPermissions(runtime, WS_METHODS.tagsSyncApply);
  const firstFrameTimeoutMs =
    options?.subscriptionFirstFrameTimeoutMs ?? DEFAULT_TAG_SUBSCRIPTION_FIRST_FRAME_TIMEOUT_MS;

  const makeMergedRegistryAtom = (
    connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>,
    cachedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>> = connectedEnvironmentIdsAtom,
  ): Atom.Atom<MergedTagRegistry> => {
    const connectedSetAtom = Atom.make((get): ReadonlySet<EnvironmentId> => {
      const ids = get(connectedEnvironmentIdsAtom);
      const previous = Option.getOrNull(get.self<ReadonlySet<EnvironmentId>>());
      if (
        previous !== null &&
        previous.size === ids.length &&
        ids.every((id) => previous.has(id))
      ) {
        return previous;
      }
      return new Set(ids);
    }).pipe(Atom.withLabel("tag-connected-environment-id-set"));

    const isConnectedAtom = Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get) => get(connectedSetAtom).has(environmentId)).pipe(
        Atom.withLabel(`environment-data:tags:connected:${environmentId}`),
      ),
    );

    const effectiveSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get): TagRegistrySnapshot | null => {
        const previous = Option.getOrNull(get.self<TagRegistrySnapshot | null>());
        const cached = get(cachedEnvironmentTagsValueAtom(environmentId));
        if (get(isConnectedAtom(environmentId))) {
          const live = get(environmentTagsAtom({ environmentId, input: {} }));
          if (AsyncResult.isSuccess(live)) {
            return previous !== null && sameData(previous, live.value) ? previous : live.value;
          }
        }
        return previous ?? cached.snapshot;
      }).pipe(Atom.withLabel(`environment-data:tags:effective:${environmentId}`)),
    );

    const stateAtom = Atom.make(
      (
        get,
      ): {
        readonly snapshots: ReadonlyArray<TagRegistrySnapshot>;
        readonly merged: MergedTagRegistry;
      } => {
        const cachedIds = get(cachedEnvironmentIdsAtom);
        const connectedIds =
          cachedEnvironmentIdsAtom === connectedEnvironmentIdsAtom
            ? cachedIds
            : get(connectedEnvironmentIdsAtom);
        const seen = new Set<EnvironmentId>();
        const snapshots: Array<TagRegistrySnapshot> = [];
        const visit = (environmentId: EnvironmentId) => {
          if (seen.has(environmentId)) return;
          seen.add(environmentId);
          const snapshot = get(effectiveSnapshotAtom(environmentId));
          if (snapshot !== null) {
            snapshots.push(snapshot);
          }
        };
        for (const environmentId of cachedIds) visit(environmentId);
        if (connectedIds !== cachedIds) {
          for (const environmentId of connectedIds) visit(environmentId);
        }
        const previous = Option.getOrNull(
          get.self<{
            readonly snapshots: ReadonlyArray<TagRegistrySnapshot>;
            readonly merged: MergedTagRegistry;
          }>(),
        );
        if (
          previous !== null &&
          previous.snapshots.length === snapshots.length &&
          snapshots.every((snapshot, index) => snapshot === previous.snapshots[index])
        ) {
          return previous;
        }
        return {
          snapshots,
          merged:
            snapshots.length === 0 ? EMPTY_MERGED_TAG_REGISTRY : deriveMergedTagRegistry(snapshots),
        };
      },
    ).pipe(Atom.withLabel("merged-tag-registry-state"));

    return Atom.make((get) => get(stateAtom).merged).pipe(Atom.withLabel("merged-tag-registry"));
  };

  const readEnvironmentSnapshot = (
    atomRegistry: Parameters<typeof withEnvironmentRpcPermissions>[1],
    environmentId: EnvironmentId,
  ): TagRegistrySnapshot | undefined => {
    const result = atomRegistry.get(environmentTagsAtom({ environmentId, input: {} }));
    return AsyncResult.isSuccess(result) ? result.value : undefined;
  };

  const awaitEnvironmentSnapshot = (
    atomRegistry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ): Effect.Effect<TagRegistrySnapshot | undefined> =>
    awaitSubscriptionAtomValue(
      atomRegistry,
      environmentTagsAtom({ environmentId, input: {} }),
      firstFrameTimeoutMs,
    );

  const readMergedRegistry = (
    atomRegistry: Parameters<typeof withEnvironmentRpcPermissions>[1],
    connectedIds: ReadonlyArray<EnvironmentId>,
  ): MergedTagRegistry => {
    const snapshots: Array<TagRegistrySnapshot> = [];
    for (const environmentId of connectedIds) {
      const snap = readEnvironmentSnapshot(atomRegistry, environmentId);
      if (snap !== undefined) {
        snapshots.push(snap);
      }
    }
    return deriveMergedTagRegistry(snapshots);
  };

  const makeWriter = (
    registry: EnvironmentRegistry.EnvironmentRegistry["Service"],
    atomRegistry: Parameters<typeof withEnvironmentRpcPermissions>[1],
    connectedIds: ReadonlyArray<EnvironmentId>,
    primaryId: EnvironmentId | null | undefined,
  ) => {
    const runEnv = <
      TTag extends
        | typeof WS_METHODS.tagsCreate
        | typeof WS_METHODS.tagsUpdate
        | typeof WS_METHODS.tagsDelete
        | typeof WS_METHODS.tagsSetRepositoryTags
        | typeof WS_METHODS.tagsReorder
        | typeof WS_METHODS.tagsSyncApply,
    >(
      environmentId: EnvironmentId,
      tag: TTag,
      input: EnvironmentRpcInput<TTag>,
    ) =>
      registry.run(
        environmentId,
        withEnvironmentRpcPermissions(runtime, atomRegistry)(requestGuarded(tag, input)),
      );
    return createTagFanoutWriter({
      transport: {
        create: (environmentId, input) => runEnv(environmentId, WS_METHODS.tagsCreate, input),
        update: (environmentId, input) => runEnv(environmentId, WS_METHODS.tagsUpdate, input),
        delete: (environmentId, input) => runEnv(environmentId, WS_METHODS.tagsDelete, input),
        setRepositoryTags: (environmentId, input) =>
          runEnv(environmentId, WS_METHODS.tagsSetRepositoryTags, input),
        reorder: (environmentId, input) => runEnv(environmentId, WS_METHODS.tagsReorder, input),
        syncApply: (environmentId, input) => runEnv(environmentId, WS_METHODS.tagsSyncApply, input),
        setScratchThreadTags: (input) =>
          registry
            .run(
              input.environmentId,
              withEnvironmentRpcPermissions(
                runtime,
                atomRegistry,
              )(
                requestGuarded(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
                  type: "thread.setScratchTags",
                  commandId: input.commandId,
                  threadId: input.threadId,
                  tagIds: [...input.tagIds],
                  source: input.source,
                }),
              ),
            )
            .pipe(Effect.asVoid),
      },
      getConnectedEnvironmentIds: () => connectedIds,
      getPrimaryEnvironmentId: () => primaryId ?? null,
      getMergedRegistry: () => readMergedRegistry(atomRegistry, connectedIds),
      getEnvironmentSnapshot: (environmentId) =>
        readEnvironmentSnapshot(atomRegistry, environmentId),
      ...(options?.generateUuid === undefined
        ? {}
        : {
            generateId: () => TagId.make(options.generateUuid!()),
            generateCommandId: () => CommandId.make(options.generateUuid!()),
          }),
    });
  };

  type AtomTagWriter = ReturnType<typeof makeWriter>;

  const withWriter = <TResult, TErr>(
    atomRegistry: Parameters<typeof withEnvironmentRpcPermissions>[1],
    connectedIds: ReadonlyArray<EnvironmentId>,
    primaryId: EnvironmentId | null | undefined,
    run: (writer: AtomTagWriter) => Effect.Effect<TResult, TErr>,
  ) =>
    EnvironmentRegistry.EnvironmentRegistry.pipe(
      Effect.flatMap((registry) =>
        run(makeWriter(registry, atomRegistry, connectedIds, primaryId)),
      ),
    );

  const makeFanoutCommand = <TInput, TResult, TErr>(
    label: string,
    run: (writer: AtomTagWriter, input: TInput) => Effect.Effect<TResult, TErr>,
  ) =>
    createRuntimeCommand(runtime, {
      label,
      execute: (
        input: TInput & {
          readonly connectedEnvironmentIds?: ReadonlyArray<EnvironmentId>;
          readonly primaryEnvironmentId?: EnvironmentId | null;
        },
        atomRegistry,
      ) => {
        const connectedIds =
          input.connectedEnvironmentIds ??
          (options === undefined ? [] : atomRegistry.get(options.connectedEnvironmentIdsAtom));
        const primaryId =
          input.primaryEnvironmentId !== undefined
            ? input.primaryEnvironmentId
            : options?.primaryEnvironmentIdAtom === undefined
              ? null
              : atomRegistry.get(options.primaryEnvironmentIdAtom);
        return withWriter(atomRegistry, connectedIds, primaryId, (writer) => run(writer, input));
      },
    });

  return {
    environmentTagsAtom,
    cachedEnvironmentTagsAtom,
    cacheReadAtom,
    mergedRegistryAtom:
      options === undefined
        ? makeMergedRegistryAtom
        : makeMergedRegistryAtom(
            options.connectedEnvironmentIdsAtom,
            options.cachedEnvironmentIdsAtom ?? options.connectedEnvironmentIdsAtom,
          ),
    makeMergedRegistryAtom,
    create: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:tags:create",
      tag: WS_METHODS.tagsCreate,
    }),
    update: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:tags:update",
      tag: WS_METHODS.tagsUpdate,
    }),
    delete: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:tags:delete",
      tag: WS_METHODS.tagsDelete,
    }),
    setRepositoryTags: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:tags:set-repository-tags",
      tag: WS_METHODS.tagsSetRepositoryTags,
    }),
    reorder: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:tags:reorder",
      tag: WS_METHODS.tagsReorder,
    }),
    syncApply,
    reconcileTags: createRuntimeCommand(runtime, {
      label: "tags:reconcile",
      execute: Effect.fn("tags.reconcileTags")(function* (
        input: ReconcileTagsCommandInput | undefined,
        atomRegistry,
      ) {
        let environments: Array<ReconcileConnectedTagsEnvironment>;
        if (input?.environments !== undefined) {
          environments = yield* Effect.forEach(
            input.environments,
            Effect.fnUntraced(function* (env): Effect.fn.Return<ReconcileConnectedTagsEnvironment> {
              const authorizedWrite = env.hasWritePermission
                ? yield* tagSyncPermissions.authorize(atomRegistry, env.environmentId).pipe(
                    Effect.as(true),
                    Effect.orElseSucceed(() => false),
                  )
                : false;
              const hasWritePermission = env.hasWritePermission && authorizedWrite;
              const snapshot =
                env.snapshot !== undefined
                  ? env.snapshot
                  : hasWritePermission && env.capabilities?.repositoryTags === true
                    ? yield* awaitEnvironmentSnapshot(atomRegistry, env.environmentId)
                    : undefined;
              return {
                ...env,
                hasWritePermission,
                snapshot,
              };
            }),
            { concurrency: "unbounded" },
          );
        } else {
          const envIds: ReadonlyArray<EnvironmentId> =
            input?.environmentIds ??
            (options === undefined ? [] : atomRegistry.get(options.connectedEnvironmentIdsAtom));
          environments = yield* Effect.forEach(
            envIds,
            Effect.fnUntraced(function* (
              environmentId: EnvironmentId,
            ): Effect.fn.Return<ReconcileConnectedTagsEnvironment> {
              const hasWritePermission = yield* tagSyncPermissions
                .authorize(atomRegistry, environmentId)
                .pipe(
                  Effect.as(true),
                  Effect.orElseSucceed(() => false),
                );
              const capabilities =
                options?.getEnvironmentCapabilities !== undefined
                  ? options.getEnvironmentCapabilities(atomRegistry, environmentId)
                  : { repositoryTags: true };
              const snapshot =
                hasWritePermission && capabilities?.repositoryTags === true
                  ? yield* awaitEnvironmentSnapshot(atomRegistry, environmentId)
                  : undefined;
              return {
                environmentId,
                capabilities,
                hasWritePermission,
                snapshot,
              };
            }),
            { concurrency: "unbounded" },
          );
        }
        return yield* reconcileConnectedTags({
          environments,
          syncApply: (environmentId, applyInput) =>
            syncApply.run(atomRegistry, { environmentId, input: applyInput }),
        });
      }),
    }),
    createTag: makeFanoutCommand("tags:fanout:create", (writer, input: TagCreateInput) =>
      writer.createTag(input),
    ),
    updateTag: makeFanoutCommand("tags:fanout:update", (writer, input: TagUpdateInput) =>
      writer.updateTag(input),
    ),
    deleteTag: makeFanoutCommand("tags:fanout:delete", (writer, input: TagDeleteInput) =>
      writer.deleteTag(input),
    ),
    setRepositoryTagsFanout: makeFanoutCommand(
      "tags:fanout:set-repository-tags",
      (writer, input: TagSetRepositoryTagsInput) => writer.setRepositoryTags(input),
    ),
    reorderTags: makeFanoutCommand("tags:fanout:reorder", (writer, input: TagReorderInput) =>
      writer.reorderTags(input),
    ),
    setScratchThreadTags: createRuntimeCommand(runtime, {
      label: "tags:set-scratch-thread-tags",
      execute: Effect.fn("tags.setScratchThreadTags")(function* (
        input: SetScratchThreadTagsInput,
        atomRegistry,
      ) {
        const connectedIds =
          options === undefined
            ? [input.environmentId]
            : atomRegistry.get(options.connectedEnvironmentIdsAtom);
        if (options !== undefined && !connectedIds.includes(input.environmentId)) {
          return yield* new TagError({
            reason: "storage",
            message: "This environment does not support repository tags yet.",
          });
        }
        const primaryId =
          options?.primaryEnvironmentIdAtom === undefined
            ? null
            : atomRegistry.get(options.primaryEnvironmentIdAtom);
        return yield* withWriter(atomRegistry, connectedIds, primaryId, (writer) =>
          writer.setScratchThreadTags(input),
        );
      }),
    }),
  };
}
