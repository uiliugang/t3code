import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// ProjectionStore.getLimitRecoveryWakeAt otherwise parses every thread's payload. Keep the WHERE
// and index expressions identical to that query's; json_valid keeps a malformed payload writable.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orchestration_v2_projection_threads_limit_recovery_wake
    ON orchestration_v2_projection_threads (
      CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.limitRecovery.resetAt') END,
      CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.snoozedUntil') END
    )
    WHERE deleted_at IS NULL
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.limitRecovery.autoResume') = 1
  `;
});
