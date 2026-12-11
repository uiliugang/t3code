import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_owed_delivery_idx
    ON orchestration_v2_projection_subagents(thread_id, run_id, subagent_id)
    WHERE origin = 'app_owned'
      AND status IN ('completed', 'interrupted', 'failed', 'cancelled')
      AND completion_delivery_state IN ('claimed', 'pending')
  `;
});
