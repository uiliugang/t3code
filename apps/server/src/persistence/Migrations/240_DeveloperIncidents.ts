import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE developer_incident_state (
    environment TEXT PRIMARY KEY, state TEXT NOT NULL
  ) WITHOUT ROWID`;
  yield* sql`CREATE TABLE developer_runtime_log (
    environment TEXT NOT NULL, id TEXT NOT NULL, incident TEXT NOT NULL,
    occurred INTEGER NOT NULL, event TEXT NOT NULL, collected INTEGER,
    UNIQUE (environment, id)
  )`;
  yield* sql`CREATE INDEX developer_incident_pending ON developer_runtime_log(environment, collected)
    WHERE collected IS NULL`;
  yield* sql`CREATE INDEX developer_incident_history ON developer_runtime_log(environment, incident, occurred)`;
});
