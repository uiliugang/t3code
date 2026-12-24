import {
  CommandId,
  type EnvironmentId,
  IsoDateTime,
  mergeTagRegistries,
  ORCHESTRATION_V2_WS_METHODS,
  type RepositoryTagBinding,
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

export const EMPTY_TAG_REGISTRY_SNAPSHOT: TagRegistrySnapshot = Object.freeze({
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

  const activeBindings: Array<RepositoryTagBinding> = [];
  const rawTagIdsByRepo = new Map<string, Set<TagId>>();
  const rawRepoKeysByTag = new Map<TagId, Set<string>>();
  for (const binding of normalized.repositoryTags) {
    if (binding.deletedAt !== null) continue;
    const canonicalId = resolveCanonicalTagId(binding.tagId, tagsById);
    if (canonicalId === null || !activeTagsById.has(canonicalId)) continue;
    activeBindings.push(
      binding.tagId === canonicalId ? binding : { ...binding, tagId: canonicalId },
    );

    let repoTags = rawTagIdsByRepo.get(binding.repositoryKey);
    if (repoTags === undefined) {
      repoTags = new Set<TagId>();
      rawTagIdsByRepo.set(binding.repositoryKey, repoTags);
    }
    repoTags.add(canonicalId);

    let tagRepos = rawRepoKeysByTag.get(canonicalId);
    if (tagRepos === undefined) {
      tagRepos = new Set<string>();
      rawRepoKeysByTag.set(canonicalId, tagRepos);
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

/** `crypto.randomUUID` is missing on plain-HTTP LAN origins; always derive v4 UUID via `getRandomValues`. */
function generateUuidV4(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function generateTagId(): TagId {
  return TagId.make(generateUuidV4());
}

export function generateTagCommandId(): CommandId {
  return CommandId.make(generateUuidV4());
}

export function makeTagMutationTimestamp(nowMs?: number): IsoDateTime {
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

export interface TagFanoutTransport<E = unknown> {
  readonly create: (
    environmentId: EnvironmentId,
    input: TagCreateInput,
  ) => Effect.Effect<TagEntity, E>;
  readonly update: (
    environmentId: EnvironmentId,
    input: TagUpdateInput,
  ) => Effect.Effect<TagEntity, E>;
  readonly delete: (
    environmentId: EnvironmentId,
    input: TagDeleteInput,
  ) => Effect.Effect<TagEntity, E>;
  readonly setRepositoryTags: (
    environmentId: EnvironmentId,
    input: TagSetRepositoryTagsInput,
  ) => Effect.Effect<TagRegistrySnapshot, E>;
  readonly reorder: (
    environmentId: EnvironmentId,
    input: TagReorderInput,
  ) => Effect.Effect<TagRegistrySnapshot, E>;
  readonly setScratchThreadTags: (input: {
    readonly environmentId: EnvironmentId;
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly tagIds: ReadonlyArray<TagId>;
    readonly source: ScratchThreadTagSource;
  }) => Effect.Effect<void, E>;
}

export interface TagFanoutWriterOptions<E = unknown> {
  readonly transport: TagFanoutTransport<E>;
  readonly getConnectedEnvironmentIds: () => ReadonlyArray<EnvironmentId>;
  readonly getPrimaryEnvironmentId?: () => EnvironmentId | null | undefined;
  readonly getMergedTagById?: (tagId: TagId) => TagEntity | undefined;
  readonly generateId?: () => TagId;
  readonly generateCommandId?: () => CommandId;
  readonly now?: () => IsoDateTime;
  readonly onFanoutError?: (context: {
    readonly environmentId: EnvironmentId;
    readonly operation: "create" | "update" | "delete" | "setRepositoryTags" | "reorder";
    readonly error: E;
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

export function createTagFanoutWriter<E = unknown>(options: TagFanoutWriterOptions<E>) {
  const genId = options.generateId ?? generateTagId;
  const genCommandId = options.generateCommandId ?? generateTagCommandId;
  const now = options.now ?? (() => makeTagMutationTimestamp());

  const backfillTagOnEnvironment = (environmentId: EnvironmentId, tagIds: ReadonlyArray<TagId>) =>
    Effect.forEach(
      tagIds,
      (tagId) => {
        const tag = options.getMergedTagById?.(tagId);
        if (tag === undefined || tag.deletedAt !== null) return Effect.void;
        return options.transport
          .create(environmentId, {
            id: tag.id,
            name: tag.name,
            color: tag.color,
            sortOrder: tag.sortOrder,
            pinnedAt: tag.pinnedAt,
            updatedAt: tag.createdAt,
          })
          .pipe(Effect.ignore);
      },
      { concurrency: 1, discard: true },
    );

  const invokeWithBackfill = <TPayload, TResult>(
    environmentId: EnvironmentId,
    payload: TPayload,
    backfillTagIds: ReadonlyArray<TagId>,
    invoke: (environmentId: EnvironmentId, payload: TPayload) => Effect.Effect<TResult, E>,
  ): Effect.Effect<TResult, E> =>
    invoke(environmentId, payload).pipe(
      Effect.catchIf(
        (error) =>
          backfillTagIds.length > 0 &&
          options.getMergedTagById !== undefined &&
          isTagNotFoundError(error),
        // Star topology: if a peer/primary lacks a tag created on another host, backfill once and retry.
        () =>
          backfillTagOnEnvironment(environmentId, backfillTagIds).pipe(
            Effect.andThen(invoke(environmentId, payload)),
          ),
      ),
    );

  const runFanout = Effect.fn("tags.runFanout")(function* <TPayload, TResult>(
    operation: "create" | "update" | "delete" | "setRepositoryTags" | "reorder",
    payload: TPayload,
    invoke: (environmentId: EnvironmentId, payload: TPayload) => Effect.Effect<TResult, E>,
    backfillTagIds: ReadonlyArray<TagId> = [],
  ): Effect.fn.Return<TagFanoutResult<TResult>, E | TagError> {
    const targets = orderTagWriteTargets(
      options.getConnectedEnvironmentIds(),
      options.getPrimaryEnvironmentId?.() ?? null,
    );
    const primaryEnvironmentId = targets[0];
    if (primaryEnvironmentId === undefined) {
      return yield* noConnectedEnvironmentError();
    }
    const value = yield* invokeWithBackfill(primaryEnvironmentId, payload, backfillTagIds, invoke);
    const fanoutEnvironmentIds = targets.slice(1);
    if (fanoutEnvironmentIds.length > 0) {
      yield* Effect.forEach(
        fanoutEnvironmentIds,
        (environmentId) =>
          invokeWithBackfill(environmentId, payload, backfillTagIds, invoke).pipe(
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
      return runFanout("update", payload, options.transport.update, [payload.id]);
    },
    deleteTag: (input: TagDeleteInput) => {
      const payload: TagDeleteInput = {
        ...input,
        updatedAt: input.updatedAt ?? now(),
      };
      return runFanout("delete", payload, options.transport.delete, [payload.id]);
    },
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
      );
    },
    reorderTags: (input: TagReorderInput) => {
      const payload: TagReorderInput = {
        ...input,
        updatedAt: input.updatedAt ?? now(),
      };
      return runFanout("reorder", payload, options.transport.reorder, payload.orderedTagIds);
    },
    setScratchThreadTags: (input: SetScratchThreadTagsInput) =>
      options.transport.setScratchThreadTags({
        environmentId: input.environmentId,
        commandId: input.commandId ?? genCommandId(),
        threadId: input.threadId,
        tagIds: input.tagIds,
        source: input.source ?? "manual",
      }),
  };
}

export interface CreateTagAtomsOptions {
  readonly connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly primaryEnvironmentIdAtom?: Atom.Atom<EnvironmentId | null>;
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

  const runOnEnvironment = <
    TTag extends
      | typeof WS_METHODS.tagsCreate
      | typeof WS_METHODS.tagsUpdate
      | typeof WS_METHODS.tagsDelete
      | typeof WS_METHODS.tagsSetRepositoryTags
      | typeof WS_METHODS.tagsReorder,
  >(
    atomRegistry: Parameters<typeof withEnvironmentRpcPermissions>[1],
    environmentId: EnvironmentId,
    tag: TTag,
    input: EnvironmentRpcInput<TTag>,
  ) =>
    EnvironmentRegistry.EnvironmentRegistry.pipe(
      Effect.flatMap((registry) =>
        registry.run(
          environmentId,
          withEnvironmentRpcPermissions(runtime, atomRegistry)(requestGuarded(tag, input)),
        ),
      ),
    );

  const readMergedRegistry = (
    atomRegistry: Parameters<typeof withEnvironmentRpcPermissions>[1],
    connectedIds: ReadonlyArray<EnvironmentId>,
  ): MergedTagRegistry => {
    const snapshots: Array<TagRegistrySnapshot> = [];
    for (const environmentId of connectedIds) {
      const result = atomRegistry.get(environmentTagsAtom({ environmentId, input: {} }));
      if (AsyncResult.isSuccess(result)) {
        snapshots.push(result.value);
      }
    }
    return deriveMergedTagRegistry(snapshots);
  };

  const backfillMissingTags = (
    atomRegistry: Parameters<typeof withEnvironmentRpcPermissions>[1],
    environmentId: EnvironmentId,
    tagIds: ReadonlyArray<TagId>,
    mergedRegistry: MergedTagRegistry,
  ) =>
    Effect.forEach(
      tagIds,
      (requestedId) => {
        const canonical = resolveCanonicalTagId(requestedId, mergedRegistry.tagsById);
        const tag = canonical === null ? undefined : mergedRegistry.activeTagsById.get(canonical);
        if (tag === undefined) return Effect.void;
        return runOnEnvironment(atomRegistry, environmentId, WS_METHODS.tagsCreate, {
          id: tag.id,
          name: tag.name,
          color: tag.color,
          sortOrder: tag.sortOrder,
          pinnedAt: tag.pinnedAt,
          updatedAt: tag.createdAt,
        }).pipe(Effect.ignore);
      },
      { concurrency: 1, discard: true },
    );

  const fanoutWithTargets = Effect.fn("tags.fanoutWithTargets")(function* <TPayload, TResult, TErr>(
    atomRegistry: Parameters<typeof withEnvironmentRpcPermissions>[1],
    operation: "create" | "update" | "delete" | "setRepositoryTags" | "reorder",
    payload: TPayload,
    connectedEnvironmentIds: ReadonlyArray<EnvironmentId>,
    primaryEnvironmentId: EnvironmentId | null | undefined,
    backfillTagIds: ReadonlyArray<TagId>,
    invoke: (
      environmentId: EnvironmentId,
      payload: TPayload,
    ) => Effect.Effect<TResult, TErr, EnvironmentRegistry.EnvironmentRegistry>,
  ) {
    const targets = orderTagWriteTargets(connectedEnvironmentIds, primaryEnvironmentId ?? null);
    const primary = targets[0];
    if (primary === undefined) {
      return yield* noConnectedEnvironmentError();
    }
    const mergedRegistry =
      backfillTagIds.length > 0 ? readMergedRegistry(atomRegistry, targets) : null;
    const invokeWithRetry = (environmentId: EnvironmentId) =>
      invoke(environmentId, payload).pipe(
        Effect.catchIf(
          (error) => mergedRegistry !== null && isTagNotFoundError(error),
          () =>
            backfillMissingTags(atomRegistry, environmentId, backfillTagIds, mergedRegistry!).pipe(
              Effect.andThen(invoke(environmentId, payload)),
            ),
        ),
      );
    const value = yield* invokeWithRetry(primary);
    const fanoutEnvironmentIds = targets.slice(1);
    if (fanoutEnvironmentIds.length > 0) {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      yield* Effect.forEach(
        fanoutEnvironmentIds,
        (environmentId) =>
          invokeWithRetry(environmentId).pipe(
            Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
            Effect.catch((error) =>
              Effect.logWarning("Tag fan-out write failed.", {
                environmentId,
                operation,
                error,
              }),
            ),
            Effect.asVoid,
          ),
        { concurrency: "unbounded", discard: true },
      ).pipe(Effect.forkDetach({ startImmediately: true }));
    }
    return { primaryEnvironmentId: primary, value, fanoutEnvironmentIds };
  });

  const makeFanoutCommand = <TInput, TPayload, TResult, TErr>(
    label: string,
    operation: "create" | "update" | "delete" | "setRepositoryTags" | "reorder",
    prepare: (input: TInput) => TPayload,
    invoke: (
      atomRegistry: Parameters<typeof withEnvironmentRpcPermissions>[1],
      environmentId: EnvironmentId,
      payload: TPayload,
    ) => Effect.Effect<TResult, TErr, EnvironmentRegistry.EnvironmentRegistry>,
    getBackfillTagIds: (payload: TPayload) => ReadonlyArray<TagId> = () => [],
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
        const prepared = prepare(input);
        return fanoutWithTargets(
          atomRegistry,
          operation,
          prepared,
          connectedIds,
          primaryId,
          getBackfillTagIds(prepared),
          (environmentId, payload) => invoke(atomRegistry, environmentId, payload),
        );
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
    createTag: makeFanoutCommand(
      "tags:fanout:create",
      "create",
      (input: TagCreateInput) => ({
        ...input,
        id: input.id ?? generateTagId(),
        updatedAt: input.updatedAt ?? makeTagMutationTimestamp(),
      }),
      (atomRegistry, environmentId, payload) =>
        runOnEnvironment(atomRegistry, environmentId, WS_METHODS.tagsCreate, payload),
    ),
    updateTag: makeFanoutCommand(
      "tags:fanout:update",
      "update",
      (input: TagUpdateInput) => ({
        ...input,
        updatedAt: input.updatedAt ?? makeTagMutationTimestamp(),
      }),
      (atomRegistry, environmentId, payload) =>
        runOnEnvironment(atomRegistry, environmentId, WS_METHODS.tagsUpdate, payload),
      (payload) => [payload.id],
    ),
    deleteTag: makeFanoutCommand(
      "tags:fanout:delete",
      "delete",
      (input: TagDeleteInput) => ({
        ...input,
        updatedAt: input.updatedAt ?? makeTagMutationTimestamp(),
      }),
      (atomRegistry, environmentId, payload) =>
        runOnEnvironment(atomRegistry, environmentId, WS_METHODS.tagsDelete, payload),
      (payload) => [payload.id],
    ),
    setRepositoryTagsFanout: makeFanoutCommand(
      "tags:fanout:set-repository-tags",
      "setRepositoryTags",
      (input: TagSetRepositoryTagsInput) => ({
        ...input,
        updatedAt: input.updatedAt ?? makeTagMutationTimestamp(),
      }),
      (atomRegistry, environmentId, payload) =>
        runOnEnvironment(atomRegistry, environmentId, WS_METHODS.tagsSetRepositoryTags, payload),
      (payload) => payload.tagIds,
    ),
    reorderTags: makeFanoutCommand(
      "tags:fanout:reorder",
      "reorder",
      (input: TagReorderInput) => ({
        ...input,
        updatedAt: input.updatedAt ?? makeTagMutationTimestamp(),
      }),
      (atomRegistry, environmentId, payload) =>
        runOnEnvironment(atomRegistry, environmentId, WS_METHODS.tagsReorder, payload),
      (payload) => payload.orderedTagIds,
    ),
    setScratchThreadTags: createRuntimeCommand(runtime, {
      label: "tags:set-scratch-thread-tags",
      execute: (input: SetScratchThreadTagsInput, atomRegistry) =>
        EnvironmentRegistry.EnvironmentRegistry.pipe(
          Effect.flatMap((registry) =>
            registry.run(
              input.environmentId,
              withEnvironmentRpcPermissions(
                runtime,
                atomRegistry,
              )(
                requestGuarded(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
                  type: "thread.setScratchTags",
                  commandId: input.commandId ?? generateTagCommandId(),
                  threadId: input.threadId,
                  tagIds: [...input.tagIds],
                  source: input.source ?? "manual",
                }),
              ),
            ),
          ),
        ),
    }),
  };
}
