import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE worktree_reuse_origins (
      thread_id TEXT PRIMARY KEY NOT NULL,
      origin TEXT NOT NULL,
      project_id TEXT NOT NULL,
      scheduled_task_id TEXT,
      created_at TEXT NOT NULL
    )`;
  yield* sql`
    CREATE INDEX worktree_reuse_origins_project_idx
      ON worktree_reuse_origins (project_id, scheduled_task_id, created_at DESC)`;
  yield* sql`
    CREATE TABLE worktree_reuse_transfers (
      transfer_id TEXT PRIMARY KEY NOT NULL,
      source_thread_id TEXT NOT NULL,
      target_thread_id TEXT NOT NULL,
      source_path TEXT NOT NULL UNIQUE,
      target_path TEXT NOT NULL UNIQUE,
      source_branch TEXT NOT NULL,
      source_head_sha TEXT NOT NULL,
      target_branch TEXT NOT NULL,
      target_base_commit TEXT NOT NULL,
      expected_common_dir TEXT NOT NULL,
      expected_git_dir TEXT NOT NULL,
      expected_common_dir_identity_json TEXT NOT NULL,
      expected_git_dir_identity_json TEXT NOT NULL,
      recovery_group_id TEXT,
      recovery_ref TEXT,
      stage TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`;
});
