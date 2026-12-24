import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS tags (
      tag_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      normalized_name TEXT NOT NULL,
      color TEXT NOT NULL,
      sort_order INTEGER NOT NULL,
      pinned_at TEXT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by_environment_id TEXT NOT NULL,
      deleted_at TEXT NULL,
      merged_into_tag_id TEXT NULL
    )
  `;

  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS tags_active_normalized_name_idx
    ON tags(normalized_name)
    WHERE deleted_at IS NULL
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS repository_tags (
      repository_key TEXT NOT NULL,
      tag_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by_environment_id TEXT NOT NULL,
      deleted_at TEXT NULL,
      PRIMARY KEY (repository_key, tag_id)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS repository_tags_active_tag_idx
    ON repository_tags(tag_id)
    WHERE deleted_at IS NULL
  `;
});
