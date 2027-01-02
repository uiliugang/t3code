import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { repositoryGroupingKeyOf, type RepositoryIdentity } from "./environment.ts";
import { ProjectIconColor } from "./project.ts";

function normalizeRepositoryPath(value: string): string {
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

const TAG_ID_MAX_LENGTH = 64;
const TAG_NAME_MAX_LENGTH = 40;
const TAG_ICON_NAME_MAX_LENGTH = 64;
export const MAX_AUTO_SCRATCH_TAGS = 2;
export const MAX_TAG_DRAFT_SCOPE_REPOSITORIES = 16;

export const TagIconName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(TAG_ICON_NAME_MAX_LENGTH),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
);
export type TagIconName = typeof TagIconName.Type;

const CURATED_TAG_ICON_NAMES = [
  "compass",
  "terminal",
  "code-2",
  "layers",
  "server",
  "database",
  "cloud",
  "globe",
  "smartphone",
  "monitor",
  "bot",
  "brain",
  "rocket",
  "box",
  "wrench",
  "flask-conical",
  "shield-check",
  "book-open",
  "briefcase",
  "target",
  "zap",
  "network",
  "star",
] as const;
export type CuratedTagIconName = (typeof CURATED_TAG_ICON_NAMES)[number];

export function normalizeTagIconName(value: TagIconName | null | undefined): TagIconName | null {
  if (value == null) return null;
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed.length > TAG_ICON_NAME_MAX_LENGTH) return null;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(trimmed)) return null;
  return TagIconName.make(trimmed);
}

const TagDraftScopeRepositoryKeys = Schema.Array(TrimmedNonEmptyString).check(
  Schema.isMaxLength(MAX_TAG_DRAFT_SCOPE_REPOSITORIES),
);

const TagDraftScopePreferenceFields = {
  preferredEnvironmentId: Schema.optionalKey(Schema.NullOr(EnvironmentId)),
  rememberLastSelection: Schema.optionalKey(Schema.Boolean),
  lastSelection: Schema.optionalKey(
    Schema.Struct({
      environmentId: EnvironmentId,
      repositoryKeys: TagDraftScopeRepositoryKeys,
    }),
  ),
};

export const TagDraftScopeDefault = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("auto"),
    ...TagDraftScopePreferenceFields,
    repositoryKeys: Schema.optionalKey(TagDraftScopeRepositoryKeys),
  }),
  Schema.Struct({
    mode: Schema.Literal("ask"),
    ...TagDraftScopePreferenceFields,
    repositoryKeys: Schema.optionalKey(TagDraftScopeRepositoryKeys),
  }),
  Schema.Struct({
    mode: Schema.Literal("scratch"),
    ...TagDraftScopePreferenceFields,
  }),
  Schema.Struct({
    mode: Schema.Literal("repositories"),
    ...TagDraftScopePreferenceFields,
    repositoryKeys: TagDraftScopeRepositoryKeys,
  }),
]);
export type TagDraftScopeDefault = typeof TagDraftScopeDefault.Type;

function normalizePreferredEnvironmentId(
  value: EnvironmentId | null | undefined,
): EnvironmentId | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? EnvironmentId.make(trimmed) : null;
}

function normalizeDraftScopeRepositoryKeys(
  keys: ReadonlyArray<typeof TrimmedNonEmptyString.Type> | undefined,
): ReadonlyArray<typeof TrimmedNonEmptyString.Type> {
  if (keys === undefined || keys.length === 0) return [];
  return Array.from(new Set(keys.map((key) => key.trim()).filter((key) => key.length > 0)))
    .sort()
    .map((key) => TrimmedNonEmptyString.make(key));
}

export function normalizeTagDraftScopeDefault(
  value: TagDraftScopeDefault | null | undefined,
): TagDraftScopeDefault | null {
  if (value == null) return null;
  const preferredEnvironmentId = normalizePreferredEnvironmentId(value.preferredEnvironmentId);
  const lastEnvironmentId = normalizePreferredEnvironmentId(value.lastSelection?.environmentId);
  const preferences = {
    ...(preferredEnvironmentId === null ? {} : { preferredEnvironmentId }),
    ...(value.rememberLastSelection ? { rememberLastSelection: true } : {}),
    ...(lastEnvironmentId === null
      ? {}
      : {
          lastSelection: {
            environmentId: lastEnvironmentId,
            repositoryKeys: normalizeDraftScopeRepositoryKeys(value.lastSelection?.repositoryKeys),
          },
        }),
  };
  if (value.mode === "scratch") {
    return { mode: "scratch", ...preferences };
  }
  const repositoryKeys = normalizeDraftScopeRepositoryKeys(value.repositoryKeys);
  if (value.mode === "repositories" && (repositoryKeys.length > 0 || value.rememberLastSelection)) {
    return { mode: "repositories", ...preferences, repositoryKeys };
  }
  if (
    value.mode !== "ask" &&
    repositoryKeys.length === 0 &&
    Object.keys(preferences).length === 0
  ) {
    return null;
  }
  return {
    mode: value.mode === "ask" ? "ask" : "auto",
    ...preferences,
    ...(repositoryKeys.length > 0 ? { repositoryKeys } : {}),
  };
}

export function resolveTagDraftScopeDefault(
  tag: { readonly draftScopeDefault?: TagDraftScopeDefault | null | undefined } | null | undefined,
): TagDraftScopeDefault {
  return normalizeTagDraftScopeDefault(tag?.draftScopeDefault) ?? { mode: "auto" };
}

export function resolveTagPreferredEnvironmentId(
  tag: { readonly draftScopeDefault?: TagDraftScopeDefault | null | undefined } | null | undefined,
): EnvironmentId | null {
  return resolveTagDraftScopeDefault(tag).preferredEnvironmentId ?? null;
}

export function resolveTagPreferredRepositoryKeys(
  tag: { readonly draftScopeDefault?: TagDraftScopeDefault | null | undefined } | null | undefined,
): ReadonlyArray<typeof TrimmedNonEmptyString.Type> {
  const resolved = resolveTagDraftScopeDefault(tag);
  if (resolved.mode === "scratch") return [];
  return resolved.repositoryKeys ?? [];
}

export function tagDraftScopeDefaultsEqual(
  left: TagDraftScopeDefault | null | undefined,
  right: TagDraftScopeDefault | null | undefined,
): boolean {
  return Equal.equals(normalizeTagDraftScopeDefault(left), normalizeTagDraftScopeDefault(right));
}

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
  icon: Schema.optionalKey(Schema.NullOr(TagIconName)),
  sortOrder: Schema.Number,
  pinnedAt: Schema.NullOr(IsoDateTime),
  draftScopeDefault: Schema.optionalKey(Schema.NullOr(TagDraftScopeDefault)),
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
  icon: Schema.optional(Schema.NullOr(TagIconName)),
  sortOrder: Schema.optional(Schema.Number),
  pinnedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  draftScopeDefault: Schema.optional(Schema.NullOr(TagDraftScopeDefault)),
  updatedAt: Schema.optional(IsoDateTime),
});
export type TagCreateInput = typeof TagCreateInput.Type;

export const TagUpdateInput = Schema.Struct({
  id: TagId,
  name: Schema.optional(TagName),
  color: Schema.optional(ProjectIconColor),
  icon: Schema.optional(Schema.NullOr(TagIconName)),
  sortOrder: Schema.optional(Schema.Number),
  pinnedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  draftScopeDefault: Schema.optional(Schema.NullOr(TagDraftScopeDefault)),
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

export const TagClientSyncApplyInput = Schema.Struct({
  payload: TagSyncPayload,
  sourceEnvironmentId: Schema.optional(EnvironmentId),
});
export type TagClientSyncApplyInput = typeof TagClientSyncApplyInput.Type;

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

const DRAFT_SCOPE_MODE_RANK = {
  auto: 0,
  ask: 1,
  repositories: 2,
  scratch: 3,
} as const;

function pickStringMin<T extends string>(left: T | undefined, right: T | undefined): T | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return compareStrings(left, right) <= 0 ? left : right;
}

function mergeEqualLwwLastSelection(
  left: TagDraftScopeDefault["lastSelection"],
  right: TagDraftScopeDefault["lastSelection"],
): TagDraftScopeDefault["lastSelection"] {
  if (left === undefined) return right;
  if (right === undefined) return left;
  const environmentId = pickStringMin(left.environmentId, right.environmentId)!;
  const repositoryKeys = normalizeDraftScopeRepositoryKeys([
    ...left.repositoryKeys,
    ...right.repositoryKeys,
  ]).slice(0, MAX_TAG_DRAFT_SCOPE_REPOSITORIES);
  return { environmentId, repositoryKeys };
}

function mergeEqualLwwDraftScopeDefault(
  left: TagDraftScopeDefault | null | undefined,
  right: TagDraftScopeDefault | null | undefined,
): TagDraftScopeDefault | null {
  const a = normalizeTagDraftScopeDefault(left);
  const b = normalizeTagDraftScopeDefault(right);
  if (a === null) return b;
  if (b === null) return a;
  if (tagDraftScopeDefaultsEqual(a, b)) return a;
  // Total order with `scratch` as the absorbing top mode so mode+repositoryKeys join is associative.
  const mode = DRAFT_SCOPE_MODE_RANK[a.mode] >= DRAFT_SCOPE_MODE_RANK[b.mode] ? a.mode : b.mode;
  const preferredEnvironmentId = pickStringMin(
    a.preferredEnvironmentId ?? undefined,
    b.preferredEnvironmentId ?? undefined,
  );
  const rememberLastSelection =
    a.rememberLastSelection === true || b.rememberLastSelection === true;
  const lastSelection = mergeEqualLwwLastSelection(a.lastSelection, b.lastSelection);
  const preferences = {
    ...(preferredEnvironmentId === undefined ? {} : { preferredEnvironmentId }),
    ...(rememberLastSelection ? { rememberLastSelection: true } : {}),
    ...(lastSelection === undefined ? {} : { lastSelection }),
  };
  if (mode === "scratch") {
    return normalizeTagDraftScopeDefault({ mode: "scratch", ...preferences });
  }
  const repositoryKeys = normalizeDraftScopeRepositoryKeys([
    ...(a.mode === "scratch" ? [] : (a.repositoryKeys ?? [])),
    ...(b.mode === "scratch" ? [] : (b.repositoryKeys ?? [])),
  ]).slice(0, MAX_TAG_DRAFT_SCOPE_REPOSITORIES);
  return normalizeTagDraftScopeDefault(
    mode === "repositories"
      ? { mode: "repositories", ...preferences, repositoryKeys }
      : { mode, ...preferences, ...(repositoryKeys.length > 0 ? { repositoryKeys } : {}) },
  );
}

/**
 * Commutative join for two copies of the exact same `(id, updatedAt, updatedByEnvironmentId)` LWW
 * write: an older server/client decoding the tag strips newer optional fields (`icon`,
 * `draftScopeDefault` preference fields), so equal-LWW merges keep the richer fields regardless of
 * snapshot order. Newer writes always have a strictly larger `updatedAt` and replace completely.
 */
function mergeEqualLwwTag(left: TagEntity, right: TagEntity): TagEntity {
  const icon = pickStringMin(left.icon ?? undefined, right.icon ?? undefined) ?? null;
  const draftScopeDefault = mergeEqualLwwDraftScopeDefault(
    left.draftScopeDefault,
    right.draftScopeDefault,
  );
  if (
    (left.icon ?? null) === icon &&
    tagDraftScopeDefaultsEqual(left.draftScopeDefault, draftScopeDefault)
  ) {
    return left;
  }
  return {
    ...left,
    icon,
    draftScopeDefault,
  };
}

const maxIso = (left: IsoDateTime, right: IsoDateTime): IsoDateTime =>
  left >= right ? left : right;

const tagsEqual = (left: TagEntity, right: TagEntity): boolean =>
  left.id === right.id &&
  left.name === right.name &&
  left.normalizedName === right.normalizedName &&
  left.color === right.color &&
  (left.icon ?? null) === (right.icon ?? null) &&
  left.sortOrder === right.sortOrder &&
  left.pinnedAt === right.pinnedAt &&
  tagDraftScopeDefaultsEqual(left.draftScopeDefault, right.draftScopeDefault) &&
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

/**
 * Strip derived duplicate-name auto-merge fields (`mergedIntoTagId !== null`) to recover the raw
 * LWW tag record. User-initiated deletions (`deletedAt !== null && mergedIntoTagId === null`) are
 * preserved untouched so merging snapshots in any order is associative, commutative, and idempotent.
 */
const toRawTag = (tag: TagEntity): TagEntity =>
  tag.mergedIntoTagId !== null ? { ...tag, deletedAt: null, mergedIntoTagId: null } : tag;

/**
 * Resolve the effective active `(repositoryKey, canonicalTagId)` bindings from a snapshot by
 * folding all raw bindings (including aliases and tombstones) per canonical active tag via LWW.
 */
export function resolveActiveRepositoryBindings(snapshot: TagSyncPayload): RepositoryTagBinding[] {
  const tagsById = new Map<TagId, TagEntity>();
  for (const tag of snapshot.tags) {
    tagsById.set(tag.id, tag);
  }
  const latestByCanonical = new Map<string, RepositoryTagBinding>();
  for (const binding of snapshot.repositoryTags) {
    const canonicalId = resolveCanonicalTagId(binding.tagId, tagsById);
    if (canonicalId === null) continue;
    const targetTag = tagsById.get(canonicalId);
    if (targetTag === undefined || targetTag.deletedAt !== null) continue;
    const key = bindingMapKey(binding.repositoryKey, canonicalId);
    const existing = latestByCanonical.get(key);
    if (existing === undefined || compareLww(binding, existing) > 0) {
      latestByCanonical.set(key, {
        ...binding,
        tagId: canonicalId,
      });
    }
  }
  return Array.from(latestByCanonical.values())
    .filter((binding) => binding.deletedAt === null)
    .sort((left, right) => {
      const byRepo = compareStrings(left.repositoryKey, right.repositoryKey);
      return byRepo !== 0 ? byRepo : compareStrings(left.tagId, right.tagId);
    });
}

export function mergeTagRegistries(
  local: TagSyncPayload,
  remote: TagSyncPayload,
): { merged: TagSyncPayload; changed: TagSyncPayload } {
  const localTagsById = new Map<TagId, TagEntity>();
  for (const tag of local.tags) {
    localTagsById.set(tag.id, tag);
  }

  // Step 1 & 2: Pure LWW merge over raw tag records (order-independent semilattice join).
  const rawTagsById = new Map<TagId, TagEntity>();
  const mergeRawTag = (tag: TagEntity) => {
    const raw = toRawTag(tag);
    const existing = rawTagsById.get(raw.id);
    if (existing === undefined) {
      rawTagsById.set(raw.id, raw);
      return;
    }
    const cmp = compareLww(raw, existing);
    if (cmp > 0) {
      rawTagsById.set(raw.id, raw);
    } else if (cmp === 0) {
      rawTagsById.set(raw.id, mergeEqualLwwTag(existing, raw));
    }
  };
  for (const tag of local.tags) {
    mergeRawTag(tag);
  }
  for (const remoteTag of remote.tags) {
    mergeRawTag(remoteTag);
  }

  // Step 3: Deterministically derive duplicate-name auto-merges by (createdAt, id) without
  // mutating raw LWW (updatedAt, updatedByEnvironmentId), keeping all merge orders associative.
  const mergedTagsById = new Map<TagId, TagEntity>(rawTagsById);
  const activeByNormalizedName = new Map<string, Array<TagEntity>>();
  for (const tag of rawTagsById.values()) {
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
      mergedTagsById.set(loser.id, {
        ...loser,
        deletedAt: mergeDeletedAt,
        mergedIntoTagId: winner.id,
      });
    }
  }

  // Step 4: Pure LWW merge on raw repository bindings (never destructively rewritten during merge;
  // effective bindings are projected deterministically via `resolveActiveRepositoryBindings`).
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

  const mergedTags = Array.from(mergedTagsById.values()).sort((left, right) => {
    const byOrder = left.sortOrder - right.sortOrder;
    return byOrder !== 0 ? byOrder : compareStrings(left.id, right.id);
  });
  const mergedBindings = Array.from(mergedBindingsByKey.values()).sort((left, right) => {
    const byRepo = compareStrings(left.repositoryKey, right.repositoryKey);
    return byRepo !== 0 ? byRepo : compareStrings(left.tagId, right.tagId);
  });

  const changedTagMap = new Map<TagId, TagEntity>();
  for (const tag of mergedTags) {
    const previous = localTagsById.get(tag.id);
    if (previous === undefined || !tagsEqual(previous, tag)) {
      changedTagMap.set(tag.id, tag);
      // Keep delta payloads self-contained: if a merged loser changed, include its winner too.
      if (tag.mergedIntoTagId !== null) {
        const winner = mergedTagsById.get(tag.mergedIntoTagId);
        if (winner !== undefined && !changedTagMap.has(winner.id)) {
          changedTagMap.set(winner.id, winner);
        }
      }
    }
  }
  const changedTags = Array.from(changedTagMap.values()).sort((left, right) => {
    const byOrder = left.sortOrder - right.sortOrder;
    return byOrder !== 0 ? byOrder : compareStrings(left.id, right.id);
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
