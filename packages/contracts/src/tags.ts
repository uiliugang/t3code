import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { repositoryGroupingKeyOf, type RepositoryIdentity } from "./environment.ts";
import { ProjectIconColor } from "./project.ts";

export function normalizeRepositoryPath(value: string): string {
  const trimmed = value.trim();
  const isRoot = trimmed === "/" || trimmed === "\\" || /^[a-zA-Z]:[/\\]$/.test(trimmed);
  let normalized = trimmed;
  if (trimmed.length > 0 && !isRoot && !/^[a-zA-Z]:$/.test(trimmed)) {
    const stripped = trimmed.startsWith("/")
      ? trimmed.replace(/\/+$/g, "")
      : trimmed.replace(/[\\/]+$/g, "");
    if (stripped.length > 0) {
      normalized = /^[a-zA-Z]:$/.test(stripped) ? `${stripped}\\` : stripped;
    }
  }
  if (/^[a-zA-Z]:([/\\]|$)/.test(normalized) || normalized.startsWith("\\\\")) {
    return normalized.replaceAll("/", "\\").toLowerCase();
  }
  return normalized;
}

export function resolveRepositoryKey(input: {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly repositoryIdentity?:
    | Pick<RepositoryIdentity, "canonicalKey" | "origin">
    | null
    | undefined;
}): string {
  if (input.repositoryIdentity != null) {
    return repositoryGroupingKeyOf(input.repositoryIdentity);
  }
  return `folder:${input.environmentId}:${normalizeRepositoryPath(input.workspaceRoot)}`;
}

export const TAG_ID_MAX_LENGTH = 64;
export const TAG_NAME_MAX_LENGTH = 40;
export const MAX_AUTO_SCRATCH_TAGS = 2;

export const TagId = TrimmedNonEmptyString.check(Schema.isMaxLength(TAG_ID_MAX_LENGTH)).pipe(
  Schema.brand("TagId"),
);
export type TagId = typeof TagId.Type;

export const TagName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(TAG_NAME_MAX_LENGTH),
  Schema.makeFilter((value) =>
    /[\p{Cc}]/u.test(value) ? "A tag name must be a single line of text." : true,
  ),
);
export type TagName = typeof TagName.Type;

export function normalizeTagName(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

export const TagEntity = Schema.Struct({
  id: TagId,
  name: TagName,
  normalizedName: Schema.String,
  color: ProjectIconColor,
  sortOrder: Schema.Number,
  pinnedAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  updatedByEnvironmentId: EnvironmentId,
  deletedAt: Schema.NullOr(IsoDateTime),
  mergedIntoTagId: Schema.NullOr(TagId),
});
export type TagEntity = typeof TagEntity.Type;

export const RepositoryTagBinding = Schema.Struct({
  repositoryKey: TrimmedNonEmptyString,
  tagId: TagId,
  updatedAt: IsoDateTime,
  updatedByEnvironmentId: EnvironmentId,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type RepositoryTagBinding = typeof RepositoryTagBinding.Type;

export const ScratchThreadTagSource = Schema.Literals(["auto", "manual"]);
export type ScratchThreadTagSource = typeof ScratchThreadTagSource.Type;

export const ScratchThreadTagAssignment = Schema.Struct({
  tagIds: Schema.Array(TagId),
  source: ScratchThreadTagSource,
  updatedAt: IsoDateTime,
});
export type ScratchThreadTagAssignment = typeof ScratchThreadTagAssignment.Type;

export const TagSyncPayload = Schema.Struct({
  tags: Schema.Array(TagEntity),
  repositoryTags: Schema.Array(RepositoryTagBinding),
});
export type TagSyncPayload = typeof TagSyncPayload.Type;

export const TagSyncResult = Schema.Struct({
  changed: TagSyncPayload,
  snapshot: TagSyncPayload,
});
export type TagSyncResult = typeof TagSyncResult.Type;

export const TagRegistrySnapshot = TagSyncPayload;
export type TagRegistrySnapshot = TagSyncPayload;

export const TagCreateInput = Schema.Struct({
  id: Schema.optional(TagId),
  name: TagName,
  color: ProjectIconColor,
  sortOrder: Schema.optional(Schema.Number),
  pinnedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  updatedAt: Schema.optional(IsoDateTime),
});
export type TagCreateInput = typeof TagCreateInput.Type;

export const TagUpdateInput = Schema.Struct({
  id: TagId,
  name: Schema.optional(TagName),
  color: Schema.optional(ProjectIconColor),
  sortOrder: Schema.optional(Schema.Number),
  pinnedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  updatedAt: Schema.optional(IsoDateTime),
});
export type TagUpdateInput = typeof TagUpdateInput.Type;

export const TagDeleteInput = Schema.Struct({
  id: TagId,
  updatedAt: Schema.optional(IsoDateTime),
});
export type TagDeleteInput = typeof TagDeleteInput.Type;

export const TagSetRepositoryTagsInput = Schema.Struct({
  repositoryKey: TrimmedNonEmptyString,
  tagIds: Schema.Array(TagId),
  updatedAt: Schema.optional(IsoDateTime),
});
export type TagSetRepositoryTagsInput = typeof TagSetRepositoryTagsInput.Type;

export const TagReorderInput = Schema.Struct({
  orderedTagIds: Schema.Array(TagId),
  updatedAt: Schema.optional(IsoDateTime),
});
export type TagReorderInput = typeof TagReorderInput.Type;

export class TagError extends Schema.TaggedError<TagError>()("TagError", {
  reason: Schema.Literals(["not_found", "conflict", "invalid", "storage"]),
  message: Schema.String,
}) {}

export function resolveCanonicalTagId(
  tagId: TagId,
  tagsById: ReadonlyMap<TagId, TagEntity>,
): TagId | null {
  let currentId: TagId = tagId;
  const visited = new Set<TagId>();
  while (true) {
    if (visited.has(currentId)) return null;
    visited.add(currentId);
    const entity = tagsById.get(currentId);
    if (entity === undefined) {
      return currentId;
    }
    if (entity.mergedIntoTagId !== null) {
      currentId = entity.mergedIntoTagId;
      continue;
    }
    if (entity.deletedAt !== null) {
      return null;
    }
    return entity.id;
  }
}

export function resolveCanonicalTagIds(
  tagIds: readonly TagId[],
  tagsById: ReadonlyMap<TagId, TagEntity>,
): TagId[] {
  const result: Array<TagId> = [];
  const seen = new Set<TagId>();
  for (const tagId of tagIds) {
    const canonical = resolveCanonicalTagId(tagId, tagsById);
    if (canonical === null || seen.has(canonical)) continue;
    seen.add(canonical);
    result.push(canonical);
  }
  return result;
}

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const compareLww = (
  left: { readonly updatedAt: IsoDateTime; readonly updatedByEnvironmentId: EnvironmentId },
  right: { readonly updatedAt: IsoDateTime; readonly updatedByEnvironmentId: EnvironmentId },
): number => {
  const byTime = compareStrings(left.updatedAt, right.updatedAt);
  return byTime !== 0
    ? byTime
    : compareStrings(left.updatedByEnvironmentId, right.updatedByEnvironmentId);
};

const compareDuplicateWinner = (left: TagEntity, right: TagEntity): number => {
  const byCreatedAt = compareStrings(left.createdAt, right.createdAt);
  return byCreatedAt !== 0 ? byCreatedAt : compareStrings(left.id, right.id);
};

const maxIso = (left: IsoDateTime, right: IsoDateTime): IsoDateTime =>
  left >= right ? left : right;

const nextIsoAfter = (
  base: IsoDateTime,
  envId: EnvironmentId,
  beat: { readonly updatedAt: IsoDateTime; readonly updatedByEnvironmentId: EnvironmentId },
): IsoDateTime => {
  if (compareLww({ updatedAt: base, updatedByEnvironmentId: envId }, beat) > 0) {
    return base;
  }
  const parsed = DateTime.make(beat.updatedAt);
  const next =
    parsed._tag === "Some"
      ? DateTime.add(parsed.value, { milliseconds: 1 })
      : DateTime.makeUnsafe(Date.parse(beat.updatedAt) + 1);
  return IsoDateTime.make(DateTime.formatIso(next));
};

const tagsEqual = (left: TagEntity, right: TagEntity): boolean =>
  left.id === right.id &&
  left.name === right.name &&
  left.normalizedName === right.normalizedName &&
  left.color === right.color &&
  left.sortOrder === right.sortOrder &&
  left.pinnedAt === right.pinnedAt &&
  left.createdAt === right.createdAt &&
  left.updatedAt === right.updatedAt &&
  left.updatedByEnvironmentId === right.updatedByEnvironmentId &&
  left.deletedAt === right.deletedAt &&
  left.mergedIntoTagId === right.mergedIntoTagId;

const bindingsEqual = (left: RepositoryTagBinding, right: RepositoryTagBinding): boolean =>
  left.repositoryKey === right.repositoryKey &&
  left.tagId === right.tagId &&
  left.updatedAt === right.updatedAt &&
  left.updatedByEnvironmentId === right.updatedByEnvironmentId &&
  left.deletedAt === right.deletedAt;

const bindingMapKey = (repositoryKey: string, tagId: TagId): string => `${repositoryKey}\0${tagId}`;

export function mergeTagRegistries(
  local: TagSyncPayload,
  remote: TagSyncPayload,
): { merged: TagSyncPayload; changed: TagSyncPayload } {
  const localTagsById = new Map<TagId, TagEntity>();
  for (const tag of local.tags) {
    localTagsById.set(tag.id, tag);
  }
  const mergedTagsById = new Map<TagId, TagEntity>(localTagsById);

  for (const remoteTag of remote.tags) {
    const existing = mergedTagsById.get(remoteTag.id);
    if (existing === undefined || compareLww(remoteTag, existing) > 0) {
      mergedTagsById.set(remoteTag.id, remoteTag);
    }
  }

  // Merge active duplicates deterministically by (createdAt, id) so all nodes pick one winner.
  const activeByNormalizedName = new Map<string, Array<TagEntity>>();
  for (const tag of mergedTagsById.values()) {
    if (tag.deletedAt !== null) continue;
    const key = normalizeTagName(tag.normalizedName || tag.name);
    const group = activeByNormalizedName.get(key);
    if (group === undefined) {
      activeByNormalizedName.set(key, [tag]);
    } else {
      group.push(tag);
    }
  }

  for (const group of activeByNormalizedName.values()) {
    if (group.length < 2) continue;
    group.sort(compareDuplicateWinner);
    const winner = group[0]!;
    for (let i = 1; i < group.length; i++) {
      const loser = group[i]!;
      const mergeDeletedAt = maxIso(loser.updatedAt, winner.updatedAt);
      const mergeUpdatedAt = nextIsoAfter(mergeDeletedAt, winner.updatedByEnvironmentId, loser);
      mergedTagsById.set(loser.id, {
        ...loser,
        deletedAt: mergeDeletedAt,
        mergedIntoTagId: winner.id,
        updatedAt: mergeUpdatedAt,
        updatedByEnvironmentId: winner.updatedByEnvironmentId,
      });
    }
  }

  const localBindingsByKey = new Map<string, RepositoryTagBinding>();
  for (const binding of local.repositoryTags) {
    localBindingsByKey.set(bindingMapKey(binding.repositoryKey, binding.tagId), binding);
  }
  const mergedBindingsByKey = new Map<string, RepositoryTagBinding>(localBindingsByKey);

  for (const remoteBinding of remote.repositoryTags) {
    const key = bindingMapKey(remoteBinding.repositoryKey, remoteBinding.tagId);
    const existing = mergedBindingsByKey.get(key);
    if (existing === undefined || compareLww(remoteBinding, existing) > 0) {
      mergedBindingsByKey.set(key, remoteBinding);
    }
  }

  // Rewrite active bindings that reference a merged loser tag onto its canonical winner.
  const bindingsSnapshot = Array.from(mergedBindingsByKey.values());
  for (const binding of bindingsSnapshot) {
    if (binding.deletedAt !== null) continue;
    const sourceTag = mergedTagsById.get(binding.tagId);
    if (sourceTag === undefined || sourceTag.mergedIntoTagId === null) continue;
    const canonicalId = resolveCanonicalTagId(binding.tagId, mergedTagsById);
    if (canonicalId === binding.tagId) continue;

    if (canonicalId !== null) {
      const targetKey = bindingMapKey(binding.repositoryKey, canonicalId);
      const existingTarget = mergedBindingsByKey.get(targetKey);
      const rewritten: RepositoryTagBinding = {
        repositoryKey: binding.repositoryKey,
        tagId: canonicalId,
        updatedAt: binding.updatedAt,
        updatedByEnvironmentId: binding.updatedByEnvironmentId,
        deletedAt: null,
      };
      if (existingTarget === undefined || compareLww(rewritten, existingTarget) > 0) {
        mergedBindingsByKey.set(targetKey, rewritten);
      }
    }

    const loserKey = bindingMapKey(binding.repositoryKey, binding.tagId);
    const tombstoneAt = maxIso(sourceTag.updatedAt, binding.updatedAt);
    const updatedAt = nextIsoAfter(tombstoneAt, sourceTag.updatedByEnvironmentId, binding);
    mergedBindingsByKey.set(loserKey, {
      ...binding,
      deletedAt: tombstoneAt,
      updatedAt,
      updatedByEnvironmentId: sourceTag.updatedByEnvironmentId,
    });
  }

  const mergedTags = Array.from(mergedTagsById.values()).sort((left, right) => {
    const byOrder = left.sortOrder - right.sortOrder;
    return byOrder !== 0 ? byOrder : compareStrings(left.id, right.id);
  });
  const mergedBindings = Array.from(mergedBindingsByKey.values()).sort((left, right) => {
    const byRepo = compareStrings(left.repositoryKey, right.repositoryKey);
    return byRepo !== 0 ? byRepo : compareStrings(left.tagId, right.tagId);
  });

  const changedTags = mergedTags.filter((tag) => {
    const previous = localTagsById.get(tag.id);
    return previous === undefined || !tagsEqual(previous, tag);
  });
  const changedBindings = mergedBindings.filter((binding) => {
    const previous = localBindingsByKey.get(bindingMapKey(binding.repositoryKey, binding.tagId));
    return previous === undefined || !bindingsEqual(previous, binding);
  });

  return {
    merged: { tags: mergedTags, repositoryTags: mergedBindings },
    changed: { tags: changedTags, repositoryTags: changedBindings },
  };
}
