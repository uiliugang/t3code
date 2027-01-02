import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE task_budgets (
      root_id TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      deadline INTEGER,
      notice_at INTEGER
    )
  `;
  yield* sql`CREATE INDEX task_budgets_deadline ON task_budgets(deadline) WHERE deadline IS NOT NULL`;
  yield* sql`CREATE INDEX task_budgets_notices ON task_budgets(notice_at) WHERE notice_at IS NOT NULL`;
  yield* sql`
    CREATE TABLE task_budget_members (
      thread_id TEXT PRIMARY KEY,
      root_id TEXT NOT NULL REFERENCES task_budgets(root_id) ON DELETE CASCADE
    )
  `;
  yield* sql`
    CREATE TABLE task_budget_requests (
      id TEXT PRIMARY KEY,
      root_id TEXT NOT NULL REFERENCES task_budgets(root_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
      usage TEXT NOT NULL
    )
  `;
});
