import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Settled effects are pruned in small batches ordered by completion time. None of the existing
// indexes covered that order, so every batch, including the empty tail scan, walked every
// succeeded or cancelled row. The predicate must match the prune's exactly or SQLite will not use
// the partial index.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_effect_outbox_prune_idx
    ON orchestration_v2_effect_outbox (COALESCE(completed_at, updated_at))
    WHERE status IN ('succeeded', 'cancelled')
  `;
});
