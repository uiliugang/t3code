import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE verification_attempts ADD COLUMN blind_review_json TEXT`;
  yield* sql`ALTER TABLE verification_attempts ADD COLUMN review_thread_id TEXT`;
  yield* sql`ALTER TABLE verification_attempts ADD COLUMN review_command_id TEXT`;
  yield* sql`ALTER TABLE verification_attempts ADD COLUMN review_message_id TEXT`;
  const active = sql`status IN ('queued','preparing','agent_running','checkpoint_wait','checking','reviewing','finalizing','paused','stopping')`;
  yield* sql`DROP INDEX idx_verification_runs_active_status`;
  yield* sql`DROP INDEX idx_verification_runs_active_thread`;
  yield* sql`DROP INDEX uq_verification_runs_active_per_work_item`;
  yield* sql`CREATE INDEX idx_verification_runs_active_status ON verification_runs (status) WHERE ${active}`;
  yield* sql`CREATE INDEX idx_verification_runs_active_thread ON verification_runs (executor_thread_id)
    WHERE executor_thread_id IS NOT NULL AND ${active}`;
  yield* sql`CREATE UNIQUE INDEX uq_verification_runs_active_per_work_item ON verification_runs (work_item_id) WHERE ${active}`;
});
