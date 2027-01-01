import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE pull_request_review_progress (
      provider TEXT NOT NULL,
      host TEXT NOT NULL,
      repository TEXT NOT NULL,
      number INTEGER NOT NULL,
      account_id TEXT NOT NULL,
      sha TEXT NOT NULL,
      revision INTEGER NOT NULL,
      PRIMARY KEY (provider, host, repository, number, account_id)
    ) WITHOUT ROWID
  `;
});
