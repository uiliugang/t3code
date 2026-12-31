import {
  type EnvironmentId,
  IsoDateTime,
  MAX_TAG_DRAFT_SCOPE_REPOSITORIES,
  mergeTagRegistries,
  normalizeTagDraftScopeDefault,
  normalizeTagIconName,
  normalizeTagName,
  type ProjectIconColor,
  type RepositoryTagBinding,
  resolveActiveRepositoryBindings,
  resolveCanonicalTagId,
  resolveCanonicalTagIds,
  type TagCreateInput,
  type TagDeleteInput,
  type TagDraftScopeDefault,
  type TagEntity,
  TagError,
  type TagIconName,
  TagId,
  type TagName,
  type TagRegistrySnapshot,
  type TagReorderInput,
  type TagSetRepositoryTagsInput,
  type TagSyncPayload,
  type TagSyncResult,
  type TagUpdateInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as TagStore from "./TagStore.ts";

export interface TagSyncDeltaEvent {
  readonly changed: TagSyncPayload;
  readonly sourcePeerEnvironmentId?: EnvironmentId | undefined;
}

export interface TagListEntry {
  readonly tag: TagEntity;
  readonly repositoryKeys: ReadonlyArray<string>;
}

const DEFAULT_TAG_COLORS: ReadonlyArray<ProjectIconColor> = [
  "blue",
  "emerald",
  "amber",
  "violet",
  "cyan",
  "rose",
  "indigo",
  "teal",
];

const hasChanges = (batch: TagSyncPayload): boolean =>
  batch.tags.length > 0 || batch.repositoryTags.length > 0;

export class TagService extends Context.Service<
  TagService,
  {
    readonly snapshot: Effect.Effect<TagRegistrySnapshot, TagError>;
    readonly changes: Stream.Stream<TagRegistrySnapshot, TagError>;
    readonly syncChanges: Stream.Stream<TagSyncDeltaEvent>;
    readonly listActive: (options?: {
      readonly includeEmpty?: boolean | undefined;
      readonly pinnedOnly?: boolean | undefined;
    }) => Effect.Effect<ReadonlyArray<TagListEntry>, TagError>;
    readonly listActiveTags: Effect.Effect<ReadonlyArray<TagEntity>, TagError>;
    readonly resolveCanonicalTagId: (tagId: TagId) => Effect.Effect<TagId | null, TagError>;
    readonly resolveCanonicalTagIds: (
      tagIds: ReadonlyArray<TagId>,
    ) => Effect.Effect<TagId[], TagError>;
    readonly create: (input: TagCreateInput) => Effect.Effect<TagEntity, TagError>;
    readonly update: (input: TagUpdateInput) => Effect.Effect<TagEntity, TagError>;
    readonly upsert: (input: {
      readonly id?: TagId | undefined;
      readonly name: TagName;
      readonly color?: ProjectIconColor | undefined;
      readonly icon?: TagIconName | null | undefined;
      readonly sortOrder?: number | undefined;
      readonly pinned?: boolean | undefined;
      readonly updatedAt?: IsoDateTime | undefined;
    }) => Effect.Effect<TagEntity, TagError>;
    readonly delete: (input: TagDeleteInput) => Effect.Effect<TagEntity, TagError>;
    readonly setRepositoryTags: (
      input: TagSetRepositoryTagsInput,
    ) => Effect.Effect<TagRegistrySnapshot, TagError>;
    readonly reorder: (input: TagReorderInput) => Effect.Effect<TagRegistrySnapshot, TagError>;
    readonly applyRemoteSync: (
      remote: TagSyncPayload,
      sourcePeerEnvironmentId?: EnvironmentId,
    ) => Effect.Effect<TagSyncResult, TagError>;
  }
>()("t3/tags/TagService") {}

const make = Effect.gen(function* () {
  const store = yield* TagStore.TagStore;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const random = yield* SecureRandom.SecureRandom;
  const writeLock = Semaphore.makeUnsafe(1);
  const snapshotPubSub = yield* PubSub.unbounded<TagRegistrySnapshot>();
  const syncDeltaPubSub = yield* PubSub.unbounded<TagSyncDeltaEvent>();

  const nowIso = DateTime.now.pipe(Effect.map((now) => IsoDateTime.make(DateTime.formatIso(now))));

  const publish = (
    snapshot: TagRegistrySnapshot,
    changed: TagSyncPayload,
    sourcePeerEnvironmentId?: EnvironmentId,
  ) =>
    Effect.all(
      [
        PubSub.publish(snapshotPubSub, snapshot),
        hasChanges(changed)
          ? PubSub.publish(syncDeltaPubSub, { changed, sourcePeerEnvironmentId })
          : Effect.void,
      ],
      { discard: true },
    );

  const commitBatch = Effect.fn("TagService.commitBatch")(function* (
    batch: TagSyncPayload,
    sourcePeerEnvironmentId?: EnvironmentId,
  ) {
    if (!hasChanges(batch)) {
      return yield* store.snapshot;
    }
    yield* store.applyBatch(batch);
    const nextSnapshot = yield* store.snapshot;
    yield* publish(nextSnapshot, batch, sourcePeerEnvironmentId);
    return nextSnapshot;
  });

  const snapshot = store.snapshot;
  const listActiveTags = store.getActiveTags;

  const listActive: TagService["Service"]["listActive"] = Effect.fn("TagService.listActive")(
    function* (options) {
      const current = yield* store.snapshot;
      const reposByTagId = new Map<TagId, Array<string>>();
      for (const binding of resolveActiveRepositoryBindings(current)) {
        const list = reposByTagId.get(binding.tagId);
        if (list === undefined) {
          reposByTagId.set(binding.tagId, [binding.repositoryKey]);
        } else if (!list.includes(binding.repositoryKey)) {
          list.push(binding.repositoryKey);
        }
      }
      const includeEmpty = options?.includeEmpty ?? true;
      const pinnedOnly = options?.pinnedOnly ?? false;
      return current.tags
        .filter((tag) => {
          if (tag.deletedAt !== null) return false;
          if (pinnedOnly && tag.pinnedAt === null) return false;
          const repos = reposByTagId.get(tag.id) ?? [];
          if (!includeEmpty && repos.length === 0) return false;
          return true;
        })
        .sort((left, right) =>
          left.sortOrder !== right.sortOrder
            ? left.sortOrder - right.sortOrder
            : left.id < right.id
              ? -1
              : left.id > right.id
                ? 1
                : 0,
        )
        .map((tag) => ({
          tag,
          repositoryKeys: (reposByTagId.get(tag.id) ?? []).toSorted(),
        }));
    },
  );

  const changes: TagService["Service"]["changes"] = Stream.unwrap(
    Effect.gen(function* () {
      // Subscribe before reading the snapshot so concurrent mutations cannot fall in between.
      const subscription = yield* PubSub.subscribe(snapshotPubSub);
      const initial = yield* store.snapshot;
      return Stream.concat(Stream.succeed(initial), Stream.fromSubscription(subscription));
    }),
  );

  const syncChanges: TagService["Service"]["syncChanges"] = Stream.fromPubSub(syncDeltaPubSub);

  const resolveCanonicalTagIdOp: TagService["Service"]["resolveCanonicalTagId"] = (tagId) =>
    store.snapshot.pipe(
      Effect.map((current) =>
        resolveCanonicalTagId(tagId, new Map(current.tags.map((tag) => [tag.id, tag]))),
      ),
    );

  const resolveCanonicalTagIdsOp: TagService["Service"]["resolveCanonicalTagIds"] = (tagIds) =>
    store.snapshot.pipe(
      Effect.map((current) =>
        resolveCanonicalTagIds(tagIds, new Map(current.tags.map((tag) => [tag.id, tag]))),
      ),
    );

  const validateDraftScopeDefault = (
    value: TagDraftScopeDefault | null | undefined,
  ): Effect.Effect<TagDraftScopeDefault | null, TagError> => {
    const normalized = normalizeTagDraftScopeDefault(value);
    if (
      normalized !== null &&
      ((normalized.mode !== "scratch" &&
        (normalized.repositoryKeys?.length ?? 0) > MAX_TAG_DRAFT_SCOPE_REPOSITORIES) ||
        (normalized.lastSelection?.repositoryKeys.length ?? 0) > MAX_TAG_DRAFT_SCOPE_REPOSITORIES)
    ) {
      return Effect.fail(
        new TagError({
          reason: "invalid",
          message: `Default repositories cannot exceed ${MAX_TAG_DRAFT_SCOPE_REPOSITORIES} repositories.`,
        }),
      );
    }
    return Effect.succeed(normalized);
  };

  const create: TagService["Service"]["create"] = (input) =>
    writeLock.withPermit(
      Effect.gen(function* () {
        const nextDraftScopeDefault =
          input.draftScopeDefault === undefined
            ? undefined
            : yield* validateDraftScopeDefault(input.draftScopeDefault);
        const [current, descriptor, timestamp] = yield* Effect.all([
          store.snapshot,
          environment.getDescriptor,
          input.updatedAt === undefined ? nowIso : Effect.succeed(input.updatedAt),
        ]);
        const normalizedName = normalizeTagName(input.name);
        const existingById =
          input.id === undefined ? undefined : current.tags.find((tag) => tag.id === input.id);
        if (existingById !== undefined) {
          // Never overwrite or resurrect merge tombstones or user-deleted tags via `create`.
          if (existingById.mergedIntoTagId !== null) {
            if (existingById.normalizedName === normalizedName) {
              const tagsById = new Map(current.tags.map((tag) => [tag.id, tag]));
              const canonical = resolveCanonicalTagId(existingById.id, tagsById);
              const target = canonical === null ? undefined : tagsById.get(canonical);
              return target !== undefined && target.deletedAt === null ? target : existingById;
            }
            return yield* new TagError({
              reason: "conflict",
              message: `Tag '${existingById.id}' has already been merged and cannot be recreated.`,
            });
          }
          if (existingById.deletedAt !== null) {
            if (existingById.updatedAt >= timestamp) {
              return existingById;
            }
            return yield* new TagError({
              reason: "conflict",
              message: `Tag '${existingById.id}' was deleted and cannot be recreated with the same ID.`,
            });
          }
          // Idempotent retry for client fan-out sharing the same pre-generated TagId.
          if (existingById.updatedAt >= timestamp) {
            return existingById;
          }
          const conflict = current.tags.find(
            (tag) =>
              tag.deletedAt === null &&
              tag.id !== existingById.id &&
              tag.normalizedName === normalizedName,
          );
          if (conflict !== undefined) {
            return yield* new TagError({
              reason: "conflict",
              message: `A tag named "${input.name}" already exists.`,
            });
          }
          const updated: TagEntity = {
            ...existingById,
            name: input.name,
            normalizedName,
            color: input.color,
            icon:
              input.icon === undefined
                ? (existingById.icon ?? null)
                : normalizeTagIconName(input.icon),
            sortOrder: input.sortOrder ?? existingById.sortOrder,
            pinnedAt: input.pinnedAt !== undefined ? input.pinnedAt : existingById.pinnedAt,
            draftScopeDefault:
              nextDraftScopeDefault !== undefined
                ? nextDraftScopeDefault
                : (existingById.draftScopeDefault ?? null),
            updatedAt: timestamp,
            updatedByEnvironmentId: descriptor.environmentId,
            deletedAt: null,
            mergedIntoTagId: null,
          };
          yield* commitBatch({ tags: [updated], repositoryTags: [] });
          return updated;
        }

        const existingByName = current.tags.find(
          (tag) => tag.deletedAt === null && tag.normalizedName === normalizedName,
        );
        if (existingByName !== undefined) {
          return yield* new TagError({
            reason: "conflict",
            message: `A tag named "${input.name}" already exists.`,
          });
        }

        const activeTags = current.tags.filter((tag) => tag.deletedAt === null);
        const nextSortOrder =
          input.sortOrder ??
          (activeTags.length === 0 ? 0 : Math.max(...activeTags.map((tag) => tag.sortOrder)) + 1);
        const id = input.id ?? TagId.make(yield* random.uuidV4());
        const entity: TagEntity = {
          id,
          name: input.name,
          normalizedName,
          color: input.color,
          icon: normalizeTagIconName(input.icon),
          sortOrder: Math.trunc(nextSortOrder),
          pinnedAt: input.pinnedAt ?? null,
          draftScopeDefault: nextDraftScopeDefault ?? null,
          createdAt: timestamp,
          updatedAt: timestamp,
          updatedByEnvironmentId: descriptor.environmentId,
          deletedAt: null,
          mergedIntoTagId: null,
        };
        yield* commitBatch({ tags: [entity], repositoryTags: [] });
        return entity;
      }),
    );

  const update: TagService["Service"]["update"] = (input) =>
    writeLock.withPermit(
      Effect.gen(function* () {
        const nextDraftScopeDefault =
          input.draftScopeDefault === undefined
            ? undefined
            : yield* validateDraftScopeDefault(input.draftScopeDefault);
        const [current, descriptor, timestamp] = yield* Effect.all([
          store.snapshot,
          environment.getDescriptor,
          input.updatedAt === undefined ? nowIso : Effect.succeed(input.updatedAt),
        ]);
        const tagsById = new Map(current.tags.map((tag) => [tag.id, tag]));
        const canonicalId = resolveCanonicalTagId(input.id, tagsById);
        const existing = canonicalId === null ? undefined : tagsById.get(canonicalId);
        if (existing === undefined || existing.deletedAt !== null) {
          return yield* new TagError({
            reason: "not_found",
            message: `Tag '${input.id}' was not found.`,
          });
        }
        if (input.updatedAt !== undefined && existing.updatedAt >= timestamp) {
          return existing;
        }
        const nextName = input.name ?? existing.name;
        const nextNormalizedName = normalizeTagName(nextName);
        if (nextNormalizedName !== existing.normalizedName) {
          const conflict = current.tags.find(
            (tag) =>
              tag.deletedAt === null &&
              tag.id !== existing.id &&
              tag.normalizedName === nextNormalizedName,
          );
          if (conflict !== undefined) {
            return yield* new TagError({
              reason: "conflict",
              message: `A tag named "${nextName}" already exists.`,
            });
          }
        }
        const updated: TagEntity = {
          ...existing,
          name: nextName,
          normalizedName: nextNormalizedName,
          color: input.color ?? existing.color,
          icon:
            input.icon === undefined ? (existing.icon ?? null) : normalizeTagIconName(input.icon),
          sortOrder:
            input.sortOrder === undefined ? existing.sortOrder : Math.trunc(input.sortOrder),
          pinnedAt: input.pinnedAt === undefined ? existing.pinnedAt : input.pinnedAt,
          draftScopeDefault:
            nextDraftScopeDefault === undefined
              ? (existing.draftScopeDefault ?? null)
              : nextDraftScopeDefault,
          updatedAt: timestamp,
          updatedByEnvironmentId: descriptor.environmentId,
        };
        // Keep merged duplicate aliases aligned on online rename so old duplicate names never resurrect.
        const updatedAliases: Array<TagEntity> =
          nextNormalizedName === existing.normalizedName
            ? []
            : current.tags
                .filter(
                  (tag) =>
                    tag.id !== existing.id &&
                    tag.mergedIntoTagId !== null &&
                    resolveCanonicalTagId(tag.id, tagsById) === existing.id,
                )
                .map((alias) => ({
                  ...alias,
                  name: nextName,
                  normalizedName: nextNormalizedName,
                  updatedAt: timestamp,
                  updatedByEnvironmentId: descriptor.environmentId,
                  deletedAt: timestamp,
                  mergedIntoTagId: existing.id,
                }));
        yield* commitBatch({ tags: [updated, ...updatedAliases], repositoryTags: [] });
        return updated;
      }),
    );

  const upsert: TagService["Service"]["upsert"] = (input) =>
    writeLock.withPermit(
      Effect.gen(function* () {
        const [current, descriptor, timestamp] = yield* Effect.all([
          store.snapshot,
          environment.getDescriptor,
          input.updatedAt === undefined ? nowIso : Effect.succeed(input.updatedAt),
        ]);
        const normalizedName = normalizeTagName(input.name);
        const tagsById = new Map(current.tags.map((tag) => [tag.id, tag]));
        let existing: TagEntity | undefined;
        if (input.id !== undefined) {
          const raw = tagsById.get(input.id);
          if (raw !== undefined) {
            if (raw.mergedIntoTagId !== null) {
              const canonical = resolveCanonicalTagId(raw.id, tagsById);
              const live = canonical === null ? undefined : tagsById.get(canonical);
              if (live === undefined || live.deletedAt !== null) {
                return yield* new TagError({
                  reason: "not_found",
                  message: `Tag '${input.id}' has been deleted.`,
                });
              }
              existing = live;
            } else if (raw.deletedAt !== null) {
              return yield* new TagError({
                reason: "not_found",
                message: `Tag '${input.id}' has been deleted and cannot be updated.`,
              });
            } else {
              existing = raw;
            }
          }
        } else {
          existing = current.tags.find(
            (tag) => tag.deletedAt === null && tag.normalizedName === normalizedName,
          );
        }
        if (existing !== undefined) {
          const conflict = current.tags.find(
            (tag) =>
              tag.deletedAt === null &&
              tag.id !== existing.id &&
              tag.normalizedName === normalizedName,
          );
          if (conflict !== undefined) {
            return yield* new TagError({
              reason: "conflict",
              message: `A tag named "${input.name}" already exists.`,
            });
          }
          const updated: TagEntity = {
            ...existing,
            name: input.name,
            normalizedName,
            color: input.color ?? existing.color,
            icon:
              input.icon === undefined ? (existing.icon ?? null) : normalizeTagIconName(input.icon),
            sortOrder:
              input.sortOrder === undefined ? existing.sortOrder : Math.trunc(input.sortOrder),
            pinnedAt:
              input.pinned === undefined
                ? existing.pinnedAt
                : input.pinned
                  ? (existing.pinnedAt ?? timestamp)
                  : null,
            draftScopeDefault: existing.draftScopeDefault ?? null,
            updatedAt: timestamp,
            updatedByEnvironmentId: descriptor.environmentId,
          };
          const updatedAliases: Array<TagEntity> =
            normalizedName === existing.normalizedName
              ? []
              : current.tags
                  .filter(
                    (tag) =>
                      tag.id !== existing.id &&
                      tag.mergedIntoTagId !== null &&
                      resolveCanonicalTagId(tag.id, tagsById) === existing.id,
                  )
                  .map((alias) => ({
                    ...alias,
                    name: input.name,
                    normalizedName,
                    updatedAt: timestamp,
                    updatedByEnvironmentId: descriptor.environmentId,
                    deletedAt: timestamp,
                    mergedIntoTagId: existing.id,
                  }));
          yield* commitBatch({ tags: [updated, ...updatedAliases], repositoryTags: [] });
          return updated;
        }
        const activeTags = current.tags.filter((tag) => tag.deletedAt === null);
        const nextSortOrder =
          input.sortOrder ??
          (activeTags.length === 0 ? 0 : Math.max(...activeTags.map((tag) => tag.sortOrder)) + 1);
        const color =
          input.color ?? DEFAULT_TAG_COLORS[activeTags.length % DEFAULT_TAG_COLORS.length]!;
        const id = input.id ?? TagId.make(yield* random.uuidV4());
        const entity: TagEntity = {
          id,
          name: input.name,
          normalizedName,
          color,
          icon: normalizeTagIconName(input.icon),
          sortOrder: Math.trunc(nextSortOrder),
          pinnedAt: input.pinned ? timestamp : null,
          draftScopeDefault: null,
          createdAt: timestamp,
          updatedAt: timestamp,
          updatedByEnvironmentId: descriptor.environmentId,
          deletedAt: null,
          mergedIntoTagId: null,
        };
        yield* commitBatch({ tags: [entity], repositoryTags: [] });
        return entity;
      }),
    );

  const remove: TagService["Service"]["delete"] = (input) =>
    writeLock.withPermit(
      Effect.gen(function* () {
        const [current, descriptor, timestamp] = yield* Effect.all([
          store.snapshot,
          environment.getDescriptor,
          input.updatedAt === undefined ? nowIso : Effect.succeed(input.updatedAt),
        ]);
        const tagsById = new Map(current.tags.map((tag) => [tag.id, tag]));
        const raw = tagsById.get(input.id);
        if (raw === undefined) {
          return yield* new TagError({
            reason: "not_found",
            message: `Tag '${input.id}' was not found.`,
          });
        }
        // Never overwrite a merge tombstone's mergedIntoTagId; redirect delete to the live winner.
        const target =
          raw.mergedIntoTagId !== null
            ? (() => {
                const canonical = resolveCanonicalTagId(raw.id, tagsById);
                return canonical === null ? raw : (tagsById.get(canonical) ?? raw);
              })()
            : raw;
        if (target.deletedAt !== null) {
          return target;
        }
        if (input.updatedAt !== undefined && target.updatedAt >= timestamp) {
          return target;
        }
        const deleted: TagEntity = {
          ...target,
          pinnedAt: null,
          draftScopeDefault: null,
          updatedAt: timestamp,
          updatedByEnvironmentId: descriptor.environmentId,
          deletedAt: timestamp,
          mergedIntoTagId: null,
        };
        // User-deleting a tag also user-deletes any merged aliases so deleting after a merge
        // never resurrects old duplicate names when synced across nodes.
        const mergedAliases = current.tags.filter(
          (tag) =>
            tag.id !== target.id &&
            tag.mergedIntoTagId !== null &&
            resolveCanonicalTagId(tag.id, tagsById) === target.id,
        );
        const deletedAliases: Array<TagEntity> = mergedAliases.map((alias) => ({
          ...alias,
          pinnedAt: null,
          draftScopeDefault: null,
          updatedAt: timestamp,
          updatedByEnvironmentId: descriptor.environmentId,
          deletedAt: timestamp,
          mergedIntoTagId: null,
        }));
        const deletedTagIds = new Set<TagId>([
          target.id,
          ...mergedAliases.map((alias) => alias.id),
        ]);
        const cascadedBindings: Array<RepositoryTagBinding> = current.repositoryTags
          .filter((binding) => deletedTagIds.has(binding.tagId) && binding.deletedAt === null)
          .map((binding) => ({
            ...binding,
            updatedAt: timestamp,
            updatedByEnvironmentId: descriptor.environmentId,
            deletedAt: timestamp,
          }));
        yield* commitBatch({
          tags: [deleted, ...deletedAliases],
          repositoryTags: cascadedBindings,
        });
        return deleted;
      }),
    );

  const setRepositoryTags: TagService["Service"]["setRepositoryTags"] = (input) =>
    writeLock.withPermit(
      Effect.gen(function* () {
        const [current, descriptor, timestamp] = yield* Effect.all([
          store.snapshot,
          environment.getDescriptor,
          input.updatedAt === undefined ? nowIso : Effect.succeed(input.updatedAt),
        ]);
        const tagsById = new Map(current.tags.map((tag) => [tag.id, tag]));
        const resolvedIds = new Set<TagId>();
        for (const requestedId of input.tagIds) {
          const canonical = resolveCanonicalTagId(requestedId, tagsById);
          const target = canonical === null ? undefined : tagsById.get(canonical);
          if (target === undefined || target.deletedAt !== null) {
            return yield* new TagError({
              reason: "not_found",
              message: `Tag '${requestedId}' does not exist or has been deleted.`,
            });
          }
          resolvedIds.add(target.id);
        }

        const existingForRepo = new Map<TagId, RepositoryTagBinding>();
        const activeCanonicalForRepo = new Map<TagId, RepositoryTagBinding>();
        for (const binding of current.repositoryTags) {
          if (binding.repositoryKey === input.repositoryKey) {
            existingForRepo.set(binding.tagId, binding);
          }
        }
        for (const binding of resolveActiveRepositoryBindings(current)) {
          if (binding.repositoryKey === input.repositoryKey) {
            activeCanonicalForRepo.set(binding.tagId, binding);
          }
        }

        const changedBindings: Array<RepositoryTagBinding> = [];
        for (const tagId of resolvedIds) {
          const existing = existingForRepo.get(tagId);
          const activeCanonical = activeCanonicalForRepo.get(tagId);
          if (
            input.updatedAt !== undefined &&
            existing !== undefined &&
            existing.updatedAt >= timestamp
          ) {
            continue;
          }
          if (activeCanonical === undefined) {
            changedBindings.push({
              repositoryKey: input.repositoryKey,
              tagId,
              updatedAt: timestamp,
              updatedByEnvironmentId: descriptor.environmentId,
              deletedAt: null,
            });
          }
        }
        for (const [tagId, existing] of existingForRepo) {
          if (input.updatedAt !== undefined && existing.updatedAt >= timestamp) {
            continue;
          }
          const canonical = resolveCanonicalTagId(tagId, tagsById);
          if (existing.deletedAt === null && (canonical === null || !resolvedIds.has(canonical))) {
            changedBindings.push({
              ...existing,
              updatedAt: timestamp,
              updatedByEnvironmentId: descriptor.environmentId,
              deletedAt: timestamp,
            });
          }
        }
        return yield* commitBatch({ tags: [], repositoryTags: changedBindings });
      }),
    );

  const reorder: TagService["Service"]["reorder"] = (input) =>
    writeLock.withPermit(
      Effect.gen(function* () {
        const [current, descriptor, timestamp] = yield* Effect.all([
          store.snapshot,
          environment.getDescriptor,
          input.updatedAt === undefined ? nowIso : Effect.succeed(input.updatedAt),
        ]);
        const activeTags = current.tags.filter((tag) => tag.deletedAt === null);
        const activeById = new Map(activeTags.map((tag) => [tag.id, tag]));
        const tagsById = new Map(current.tags.map((t) => [t.id, t]));
        const ordered: Array<TagEntity> = [];
        const seen = new Set<TagId>();
        for (const id of input.orderedTagIds) {
          const canonical = resolveCanonicalTagId(id, tagsById);
          if (canonical === null || seen.has(canonical)) continue;
          const tag = activeById.get(canonical);
          if (tag === undefined) continue;
          seen.add(canonical);
          ordered.push(tag);
        }
        for (const tag of activeTags) {
          if (!seen.has(tag.id)) {
            ordered.push(tag);
          }
        }
        const changedTags: Array<TagEntity> = [];
        for (const [index, tag] of ordered.entries()) {
          if (tag.sortOrder === index) continue;
          if (input.updatedAt !== undefined && tag.updatedAt >= timestamp) continue;
          changedTags.push({
            ...tag,
            sortOrder: index,
            updatedAt: timestamp,
            updatedByEnvironmentId: descriptor.environmentId,
          });
        }
        return yield* commitBatch({ tags: changedTags, repositoryTags: [] });
      }),
    );

  const applyRemoteSync: TagService["Service"]["applyRemoteSync"] = (
    remote,
    sourcePeerEnvironmentId,
  ) =>
    writeLock.withPermit(
      Effect.gen(function* () {
        const validatedRemoteTags = yield* Effect.forEach(remote.tags, (tag) =>
          tag.draftScopeDefault === undefined
            ? Effect.succeed(tag)
            : validateDraftScopeDefault(tag.draftScopeDefault).pipe(
                Effect.map((draftScopeDefault) => ({ ...tag, draftScopeDefault })),
              ),
        );
        const [local, descriptor] = yield* Effect.all([store.snapshot, environment.getDescriptor]);
        const effectiveSourceEnvironmentId =
          sourcePeerEnvironmentId === descriptor.environmentId
            ? undefined
            : sourcePeerEnvironmentId;
        const { merged, changed } = mergeTagRegistries(local, {
          tags: validatedRemoteTags,
          repositoryTags: remote.repositoryTags,
        });
        if (!hasChanges(changed)) {
          return { changed, snapshot: local };
        }
        yield* store.applyBatch(changed);
        yield* publish(merged, changed, effectiveSourceEnvironmentId);
        return { changed, snapshot: merged };
      }),
    );

  return TagService.of({
    snapshot,
    changes,
    syncChanges,
    listActive,
    listActiveTags,
    resolveCanonicalTagId: resolveCanonicalTagIdOp,
    resolveCanonicalTagIds: resolveCanonicalTagIdsOp,
    create,
    update,
    upsert,
    delete: remove,
    setRepositoryTags,
    reorder,
    applyRemoteSync,
  });
});

export const layer = Layer.effect(TagService, make);
