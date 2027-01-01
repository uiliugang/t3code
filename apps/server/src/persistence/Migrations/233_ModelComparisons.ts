import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE model_comparisons (
    id TEXT PRIMARY KEY, data TEXT NOT NULL
  ) WITHOUT ROWID`;
  yield* sql`CREATE TABLE model_comparison_candidates (
    thread_id TEXT PRIMARY KEY,
    comparison_id TEXT NOT NULL REFERENCES model_comparisons(id) ON DELETE CASCADE
  ) WITHOUT ROWID`;
  yield* sql`CREATE TABLE model_comparison_requests (
    comparison_id TEXT NOT NULL REFERENCES model_comparisons(id) ON DELETE CASCADE,
    request_id TEXT NOT NULL,
    PRIMARY KEY (comparison_id, request_id)
  ) WITHOUT ROWID`;
  yield* sql`CREATE INDEX model_comparison_batch ON model_comparison_candidates(comparison_id)`;
});
