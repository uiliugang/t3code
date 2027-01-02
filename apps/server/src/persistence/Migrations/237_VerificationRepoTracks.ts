import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE verification_repo_tracks (
      run_id TEXT NOT NULL REFERENCES verification_runs(id) ON DELETE CASCADE,
      repo_key TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      launch_command_id TEXT NOT NULL,
      participant_json TEXT NOT NULL,
      executor_run_id TEXT,
      status TEXT NOT NULL,
      latest_snapshot_json TEXT,
      attempt_count INTEGER NOT NULL,
      assembly INTEGER NOT NULL,
      failures INTEGER NOT NULL,
      feedback TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (run_id, repo_key),
      UNIQUE (run_id, thread_id)
    )
  `;
  yield* sql`CREATE INDEX idx_verification_repo_tracks_thread ON verification_repo_tracks(thread_id, run_id)`;
});
