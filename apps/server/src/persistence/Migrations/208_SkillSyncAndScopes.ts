import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS skill_definitions (
      skill_id TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      updated_clock TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS skill_installations (
      skill_id TEXT PRIMARY KEY,
      payload TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS skill_hlc_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      physical_ms INTEGER NOT NULL,
      logical INTEGER NOT NULL
    )
  `;
});
