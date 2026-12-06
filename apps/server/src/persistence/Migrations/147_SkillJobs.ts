import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Jobs live in their own table so skill_catalog stays small; older runtimes only decode the catalog
// payload, and embedding a growing job list there would make every read and write pay for it.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS skill_jobs (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      skill_id TEXT,
      created_at TEXT NOT NULL,
      finished_at TEXT,
      payload TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_skill_jobs_status ON skill_jobs (status)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_skill_jobs_skill_id ON skill_jobs (skill_id)`;
});
