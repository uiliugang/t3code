import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE verification_runs ADD COLUMN baseline_metric_value REAL`;
  yield* sql`ALTER TABLE verification_runs ADD COLUMN best_attempt_id TEXT`;
  yield* sql`ALTER TABLE verification_runs ADD COLUMN best_metric_value REAL`;
  yield* sql`ALTER TABLE verification_runs ADD COLUMN best_bundle_sha TEXT`;
  yield* sql`ALTER TABLE verification_attempts ADD COLUMN metric_value REAL`;
  yield* sql`ALTER TABLE verification_attempts ADD COLUMN kept INTEGER`;
});
