import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(ssh_environments)
  `;
  if (!columns.some((column) => column.name === "desired_connected")) {
    yield* sql`ALTER TABLE ssh_environments ADD COLUMN desired_connected INTEGER NOT NULL DEFAULT 0`;
  }
});
