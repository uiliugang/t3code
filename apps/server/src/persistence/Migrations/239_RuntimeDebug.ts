import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE runtime_debug (
    thread_id TEXT PRIMARY KEY,
    active INTEGER NOT NULL,
    data TEXT NOT NULL
  )`;
});
