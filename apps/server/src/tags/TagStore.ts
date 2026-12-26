import {
  EnvironmentId,
  IsoDateTime,
  normalizeTagDraftScopeDefault,
  ProjectIconColor,
  type RepositoryTagBinding,
  TagDraftScopeDefault,
  TagError,
  type TagEntity,
  TagId,
  TagName,
  type TagSyncPayload,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

interface TagDbRow {
  readonly tag_id: string;
  readonly name: string;
  readonly normalized_name: string;
  readonly color: string;
  readonly sort_order: number;
  readonly pinned_at: string | null;
  readonly draft_scope_default_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly updated_by_environment_id: string;
  readonly deleted_at: string | null;
  readonly merged_into_tag_id: string | null;
}

interface RepositoryTagDbRow {
  readonly repository_key: string;
  readonly tag_id: string;
  readonly updated_at: string;
  readonly updated_by_environment_id: string;
  readonly deleted_at: string | null;
}

const decodeColor = Schema.decodeUnknownSync(ProjectIconColor);
const decodeDraftScopeDefaultOption = Schema.decodeUnknownOption(TagDraftScopeDefault);

const parseDraftScopeDefault = (raw: string | null): TagDraftScopeDefault | null => {
  if (raw === null || raw.trim().length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    const decoded = decodeDraftScopeDefaultOption(parsed);
    return Option.isSome(decoded) ? normalizeTagDraftScopeDefault(decoded.value) : null;
  } catch {
    return null;
  }
};

const serializeDraftScopeDefault = (
  value: TagDraftScopeDefault | null | undefined,
): string | null => {
  const normalized = normalizeTagDraftScopeDefault(value);
  return normalized === null ? null : JSON.stringify(normalized);
};

const toTagEntity = (row: TagDbRow): TagEntity => ({
  id: TagId.make(row.tag_id),
  name: TagName.make(row.name),
  normalizedName: row.normalized_name,
  color: decodeColor(row.color),
  sortOrder: row.sort_order,
  pinnedAt: row.pinned_at === null ? null : IsoDateTime.make(row.pinned_at),
  draftScopeDefault: parseDraftScopeDefault(row.draft_scope_default_json),
  createdAt: IsoDateTime.make(row.created_at),
  updatedAt: IsoDateTime.make(row.updated_at),
  updatedByEnvironmentId: EnvironmentId.make(row.updated_by_environment_id),
  deletedAt: row.deleted_at === null ? null : IsoDateTime.make(row.deleted_at),
  mergedIntoTagId: row.merged_into_tag_id === null ? null : TagId.make(row.merged_into_tag_id),
});

const toBinding = (row: RepositoryTagDbRow): RepositoryTagBinding => ({
  repositoryKey: TrimmedNonEmptyString.make(row.repository_key),
  tagId: TagId.make(row.tag_id),
  updatedAt: IsoDateTime.make(row.updated_at),
  updatedByEnvironmentId: EnvironmentId.make(row.updated_by_environment_id),
  deletedAt: row.deleted_at === null ? null : IsoDateTime.make(row.deleted_at),
});

const mapStorageError = (operation: string) => (cause: unknown) =>
  Effect.logWarning(`TagStore.${operation} failed`, { cause }).pipe(
    Effect.andThen(
      Effect.fail(
        new TagError({
          reason: "storage",
          message: `Tag storage operation '${operation}' failed.`,
        }),
      ),
    ),
  );

export class TagStore extends Context.Service<
  TagStore,
  {
    readonly snapshot: Effect.Effect<TagSyncPayload, TagError>;
    readonly getActiveTags: Effect.Effect<ReadonlyArray<TagEntity>, TagError>;
    readonly getActiveRepositoryBindings: Effect.Effect<
      ReadonlyArray<RepositoryTagBinding>,
      TagError
    >;
    readonly applyBatch: (batch: TagSyncPayload) => Effect.Effect<void, TagError>;
  }
>()("t3/tags/TagStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const listAllTags = sql<TagDbRow>`
    SELECT
      tag_id,
      name,
      normalized_name,
      color,
      sort_order,
      pinned_at,
      draft_scope_default_json,
      created_at,
      updated_at,
      updated_by_environment_id,
      deleted_at,
      merged_into_tag_id
    FROM tags
    ORDER BY sort_order ASC, tag_id ASC
  `.pipe(Effect.map((rows) => rows.map(toTagEntity)));

  const listAllBindings = sql<RepositoryTagDbRow>`
    SELECT
      repository_key,
      tag_id,
      updated_at,
      updated_by_environment_id,
      deleted_at
    FROM repository_tags
    ORDER BY repository_key ASC, tag_id ASC
  `.pipe(Effect.map((rows) => rows.map(toBinding)));

  const snapshot: TagStore["Service"]["snapshot"] = Effect.gen(function* () {
    const [tags, repositoryTags] = yield* Effect.all([listAllTags, listAllBindings]);
    return { tags, repositoryTags };
  }).pipe(Effect.withSpan("TagStore.snapshot"), Effect.catch(mapStorageError("snapshot")));

  const getActiveTags: TagStore["Service"]["getActiveTags"] = sql<TagDbRow>`
    SELECT
      tag_id,
      name,
      normalized_name,
      color,
      sort_order,
      pinned_at,
      draft_scope_default_json,
      created_at,
      updated_at,
      updated_by_environment_id,
      deleted_at,
      merged_into_tag_id
    FROM tags
    WHERE deleted_at IS NULL
    ORDER BY sort_order ASC, tag_id ASC
  `.pipe(
    Effect.map((rows) => rows.map(toTagEntity)),
    Effect.catch(mapStorageError("getActiveTags")),
  );

  const getActiveRepositoryBindings: TagStore["Service"]["getActiveRepositoryBindings"] =
    sql<RepositoryTagDbRow>`
      SELECT
        repository_key,
        tag_id,
        updated_at,
        updated_by_environment_id,
        deleted_at
      FROM repository_tags
      WHERE deleted_at IS NULL
      ORDER BY repository_key ASC, tag_id ASC
    `.pipe(
      Effect.map((rows) => rows.map(toBinding)),
      Effect.catch(mapStorageError("getActiveRepositoryBindings")),
    );

  const applyBatch: TagStore["Service"]["applyBatch"] = Effect.fn("TagStore.applyBatch")(
    function* (batch) {
      if (batch.tags.length === 0 && batch.repositoryTags.length === 0) {
        return;
      }
      // Write tombstones first, then temporarily park active rows being updated so legal active
      // name swaps/rotations (e.g. a=X,b=Y -> a=Y,b=X) never collide on the active UNIQUE index.
      const tombstones = batch.tags.filter((tag) => tag.deletedAt !== null);
      const activeTags = batch.tags.filter((tag) => tag.deletedAt === null);
      const upsertTag = (tag: TagEntity) => sql`
        INSERT INTO tags (
          tag_id,
          name,
          normalized_name,
          color,
          sort_order,
          pinned_at,
          draft_scope_default_json,
          created_at,
          updated_at,
          updated_by_environment_id,
          deleted_at,
          merged_into_tag_id
        ) VALUES (
          ${tag.id},
          ${tag.name},
          ${tag.normalizedName},
          ${tag.color},
          ${tag.sortOrder},
          ${tag.pinnedAt},
          ${serializeDraftScopeDefault(tag.draftScopeDefault)},
          ${tag.createdAt},
          ${tag.updatedAt},
          ${tag.updatedByEnvironmentId},
          ${tag.deletedAt},
          ${tag.mergedIntoTagId}
        )
        ON CONFLICT (tag_id) DO UPDATE SET
          name = excluded.name,
          normalized_name = excluded.normalized_name,
          color = excluded.color,
          sort_order = excluded.sort_order,
          pinned_at = excluded.pinned_at,
          draft_scope_default_json = excluded.draft_scope_default_json,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at,
          updated_by_environment_id = excluded.updated_by_environment_id,
          deleted_at = excluded.deleted_at,
          merged_into_tag_id = excluded.merged_into_tag_id
      `;
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            for (const tag of tombstones) {
              yield* upsertTag(tag);
            }
            if (activeTags.length >= 2) {
              for (const tag of activeTags) {
                yield* sql`
                  UPDATE tags
                  SET normalized_name = ${`__t3_swap__:${tag.id}`}
                  WHERE tag_id = ${tag.id} AND deleted_at IS NULL
                `;
              }
            }
            for (const tag of activeTags) {
              yield* upsertTag(tag);
            }
            for (const binding of batch.repositoryTags) {
              yield* sql`
                INSERT INTO repository_tags (
                  repository_key,
                  tag_id,
                  updated_at,
                  updated_by_environment_id,
                  deleted_at
                ) VALUES (
                  ${binding.repositoryKey},
                  ${binding.tagId},
                  ${binding.updatedAt},
                  ${binding.updatedByEnvironmentId},
                  ${binding.deletedAt}
                )
                ON CONFLICT (repository_key, tag_id) DO UPDATE SET
                  updated_at = excluded.updated_at,
                  updated_by_environment_id = excluded.updated_by_environment_id,
                  deleted_at = excluded.deleted_at
              `;
            }
          }),
        )
        .pipe(Effect.catch(mapStorageError("applyBatch")));
    },
  );

  return TagStore.of({
    snapshot,
    getActiveTags,
    getActiveRepositoryBindings,
    applyBatch,
  });
});

export const layer = Layer.effect(TagStore, make);
