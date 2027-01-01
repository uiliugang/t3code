import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE browser_tests (
    project_id TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, definition TEXT NOT NULL,
    removed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(project_id,id,version)
  )`;
  yield* sql`CREATE TABLE browser_test_rules (
    project_id TEXT NOT NULL, id TEXT NOT NULL, source TEXT NOT NULL, rule TEXT NOT NULL,
    enabled_at INTEGER NOT NULL, PRIMARY KEY(project_id,id,source)
  )`;
  yield* sql`CREATE TABLE browser_test_runs (
    run_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, id TEXT NOT NULL,
    event TEXT UNIQUE NOT NULL, started INTEGER NOT NULL, report TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX browser_test_history ON browser_test_runs(project_id,id,started DESC)`;
});
