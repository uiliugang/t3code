import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE verification_runs ADD COLUMN parallel_strategy TEXT`;
  yield* sql`
    CREATE TABLE verification_parallel_tracks (
      track_id TEXT PRIMARY KEY NOT NULL,
      run_id TEXT NOT NULL REFERENCES verification_runs(id) ON DELETE CASCADE,
      label TEXT NOT NULL,
      thread_id TEXT NOT NULL UNIQUE,
      participant_json TEXT NOT NULL,
      host_bindings_json TEXT,
      status TEXT NOT NULL,
      latest_attempt_id TEXT,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      UNIQUE (run_id, label)
    )`;
});
