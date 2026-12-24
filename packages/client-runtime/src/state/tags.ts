import {
  CommandId,
  type EnvironmentId,
  IsoDateTime,
  mergeTagRegistries,
  ORCHESTRATION_V2_WS_METHODS,
  type RepositoryTagBinding,
  resolveActiveRepositoryBindings,
  resolveCanonicalTagId,
  resolveCanonicalTagIds,
  type ScratchThreadTagSource,
  type TagCreateInput,
  type TagDeleteInput,
  type TagEntity,
  TagError,
  TagId,
  type TagRegistrySnapshot,
  type TagReorderInput,
  type TagSetRepositoryTagsInput,
  type TagUpdateInput,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { type EnvironmentRpcInput, requestGuarded } from "../rpc/client.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  createRuntimeCommand,
  withEnvironmentRpcPermissions,
} from "./runtime.ts";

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

export function resolveActiveCanonicalTagIds(
  tagIds: ReadonlyArray<TagId>,
  registry: Pick<MergedTagRegistry, "tagsById" | "activeTagsById">,
): TagId[] {
  return resolveCanonicalTagIds(tagIds, registry.tagsById).filter((id) =>
    registry.activeTagsById.has(id),
  );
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

  const findLocalActiveAlias = (
    environmentId: EnvironmentId,
    tag: Pick<TagEntity, "id" | "normalizedName">,
  ): TagEntity | undefined => {
    const snap = options.getEnvironmentSnapshot?.(environmentId);
    if (snap === undefined) return undefined;
    const byId = new Map(snap.tags.map((entry) => [entry.id, entry]));
    const canonical = resolveCanonicalTagId(tag.id, byId);
    const direct = canonical === null ? undefined : byId.get(canonical);
    if (direct !== undefined && direct.deletedAt === null) {
      return direct;
    }
    return snap.tags.find(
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
  const ensureTagsOnEnvironment = Effect.fn("tags.ensureTagsOnEnvironment")(function* (
    environmentId: EnvironmentId,
    tagIds: ReadonlyArray<TagId>,
  ): Effect.fn.Return<ReadonlyMap<TagId, TagId>> {
    const mapping = new Map<TagId, TagId>();
    const uniqueIds = Array.from(new Set(tagIds));
    for (const requestedId of uniqueIds) {
      const tag = resolveMergedTag(requestedId);
      if (tag === undefined || tag.deletedAt !== null) {
        mapping.set(requestedId, requestedId);
        continue;
      }
      const localExisting = findLocalActiveAlias(environmentId, tag);
      if (localExisting !== undefined) {
        mapping.set(requestedId, localExisting.id);
        continue;
      }
      const created = yield* options.transport
        .create(environmentId, {
          id: tag.id,
          name: tag.name,
          color: tag.color,
          sortOrder: tag.sortOrder,
          pinnedAt: tag.pinnedAt,
          updatedAt: tag.createdAt,
        })
        .pipe(Effect.orElseSucceed(() => undefined));
      if (created !== undefined) {
        mapping.set(requestedId, created.id);
      } else {
        const fallbackLocal = findLocalActiveAlias(environmentId, tag);
        mapping.set(requestedId, fallbackLocal?.id ?? tag.id);
      }
    }
    return mapping;
  });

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

  const runFanout = Effect.fn("tags.runFanout")(function* <TPayload, TResult>(
    operation: "create" | "update" | "delete" | "setRepositoryTags" | "reorder",
    payload: TPayload,
    invoke: (environmentId: EnvironmentId, payload: TPayload) => Effect.Effect<TResult, ETag>,
    backfillTagIds: ReadonlyArray<TagId> = [],
    remapPayload?: (payload: TPayload, idMap: ReadonlyMap<TagId, TagId>) => TPayload,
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
    if (fanoutEnvironmentIds.length > 0) {
      yield* Effect.forEach(
        fanoutEnvironmentIds,
        (environmentId) =>
          invokeWithBackfill(environmentId, payload, backfillTagIds, invoke, remapPayload).pipe(
            Effect.catch((error) =>
              options.onFanoutError === undefined
                ? Effect.logWarning("Tag fan-out write failed.", {
                    environmentId,
                    operation,
                    error,
                  })
                : options.onFanoutError({ environmentId, operation, error }),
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
      return runFanout("create", payload, options.transport.create);
    },
    updateTag: (input: TagUpdateInput) => {
      const payload: TagUpdateInput = {
        ...input,
        updatedAt: input.updatedAt ?? now(),
      };
      return runFanout(
        "update",
        payload,
        options.transport.update,
        [payload.id],
        (current, idMap) => ({ ...current, id: idMap.get(current.id) ?? current.id }),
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
        options.transport.reorder,
        payload.orderedTagIds,
        (current, idMap) => ({
          ...current,
          orderedTagIds: Array.from(
            new Set(current.orderedTagIds.map((id) => idMap.get(id) ?? id)),
          ),
        }),
      );
    },
    setScratchThreadTags: Effect.fn("tags.setScratchThreadTags")(function* (
      input: SetScratchThreadTagsInput,
    ) {
      let resolvedTagIds = input.tagIds;
      if (
        input.tagIds.length > 0 &&
        (options.getMergedRegistry !== undefined || options.getMergedTagById !== undefined)
      ) {
        const idMap = yield* ensureTagsOnEnvironment(input.environmentId, input.tagIds);
        resolvedTagIds = Array.from(new Set(input.tagIds.map((id) => idMap.get(id) ?? id)));
      }
      return yield* options.transport.setScratchThreadTags({
        environmentId: input.environmentId,
        commandId: input.commandId ?? genCommandId(),
        threadId: input.threadId,
        tagIds: resolvedTagIds,
        source: input.source ?? "manual",
      });
    }),
  };
}

export interface CreateTagAtomsOptions {
  readonly connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly primaryEnvironmentIdAtom?: Atom.Atom<EnvironmentId | null>;
  readonly generateUuid?: () => string;
}

export function createTagAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  options?: CreateTagAtomsOptions,
) {
  const environmentTagsAtom = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:tags",
    tag: WS_METHODS.tagsSubscribe,
    idleTtlMs: 0,
  });

  const makeMergedRegistryAtom = (
    connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>,
  ): Atom.Atom<MergedTagRegistry> =>
    Atom.make((get) => {
      const envIds = get(connectedEnvironmentIdsAtom);
      if (envIds.length === 0) return EMPTY_MERGED_TAG_REGISTRY;
      const snapshots: Array<TagRegistrySnapshot> = [];
      for (const environmentId of envIds) {
        const result = get(environmentTagsAtom({ environmentId, input: {} }));
        if (AsyncResult.isSuccess(result)) {
          snapshots.push(result.value);
        }
      }
      return deriveMergedTagRegistry(snapshots);
    }).pipe(Atom.withLabel("merged-tag-registry"));

  const readEnvironmentSnapshot = (
    atomRegistry: Parameters<typeof withEnvironmentRpcPermissions>[1],
    environmentId: EnvironmentId,
  ): TagRegistrySnapshot | undefined => {
    const result = atomRegistry.get(environmentTagsAtom({ environmentId, input: {} }));
    return AsyncResult.isSuccess(result) ? result.value : undefined;
  };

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
        | typeof WS_METHODS.tagsReorder,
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
    mergedRegistryAtom:
      options === undefined
        ? makeMergedRegistryAtom
        : makeMergedRegistryAtom(options.connectedEnvironmentIdsAtom),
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
