import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Serves thread-to-snapshot lookups without scanning every snapshot's payload JSON.
  yield* sql`
    CREATE TABLE IF NOT EXISTS managed_worktree_snapshot_threads (
      thread_id TEXT NOT NULL,
      group_id TEXT NOT NULL,
      PRIMARY KEY (thread_id, group_id)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS managed_worktree_snapshot_threads_group_id_idx
    ON managed_worktree_snapshot_threads(group_id)
  `;

  yield* sql`
    INSERT OR IGNORE INTO managed_worktree_snapshot_threads (
      thread_id,
      group_id
    )
    SELECT DISTINCT json_extract(t.value, '$.id'), s.group_id
    FROM managed_worktree_snapshots AS s,
      json_each(
        CASE WHEN json_valid(s.payload_json) THEN s.payload_json ELSE '{}' END,
        '$.threads'
      ) AS t
    WHERE json_valid(s.payload_json)
      AND json_type(s.payload_json, '$.threads') = 'array'
      AND t.type = 'object'
      AND json_type(t.value, '$.id') = 'text'
      AND trim(json_extract(t.value, '$.id')) <> ''
  `;

  // Clears any previous rows for the same group first so INSERT OR REPLACE
  // (which skips the delete trigger when recursive_triggers is OFF) stays in sync.
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS managed_worktree_snapshot_threads_ai
    AFTER INSERT ON managed_worktree_snapshots
    BEGIN
      DELETE FROM managed_worktree_snapshot_threads
      WHERE group_id = NEW.group_id;

      INSERT OR IGNORE INTO managed_worktree_snapshot_threads (
        thread_id,
        group_id
      )
      SELECT DISTINCT json_extract(t.value, '$.id'), NEW.group_id
      FROM json_each(
        CASE WHEN json_valid(NEW.payload_json) THEN NEW.payload_json ELSE '{}' END,
        '$.threads'
      ) AS t
      WHERE json_valid(NEW.payload_json)
        AND json_type(NEW.payload_json, '$.threads') = 'array'
        AND t.type = 'object'
        AND json_type(t.value, '$.id') = 'text'
        AND trim(json_extract(t.value, '$.id')) <> '';
    END
  `;

  // Always clears the previous rows first so an update to invalid JSON drops stale index entries.
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS managed_worktree_snapshot_threads_au
    AFTER UPDATE OF group_id, payload_json ON managed_worktree_snapshots
    BEGIN
      DELETE FROM managed_worktree_snapshot_threads
      WHERE group_id IN (OLD.group_id, NEW.group_id);

      INSERT OR IGNORE INTO managed_worktree_snapshot_threads (
        thread_id,
        group_id
      )
      SELECT DISTINCT json_extract(t.value, '$.id'), NEW.group_id
      FROM json_each(
        CASE WHEN json_valid(NEW.payload_json) THEN NEW.payload_json ELSE '{}' END,
        '$.threads'
      ) AS t
      WHERE json_valid(NEW.payload_json)
        AND json_type(NEW.payload_json, '$.threads') = 'array'
        AND t.type = 'object'
        AND json_type(t.value, '$.id') = 'text'
        AND trim(json_extract(t.value, '$.id')) <> '';
    END
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS managed_worktree_snapshot_threads_ad
    AFTER DELETE ON managed_worktree_snapshots
    BEGIN
      DELETE FROM managed_worktree_snapshot_threads
      WHERE group_id = OLD.group_id;
    END
  `;

  // Serves StorageCleanup.workspaceReferences Arm 1 without scanning every thread's JSON.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_active_workspace_id_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.workspace.id') END
    )
    WHERE deleted_at IS NULL
      AND archived_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.workspace.id') END IS NOT NULL
  `;
});
