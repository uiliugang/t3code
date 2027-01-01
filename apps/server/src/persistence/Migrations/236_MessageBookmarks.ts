import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE message_bookmark_owners (owner TEXT PRIMARY KEY) WITHOUT ROWID`;
  yield* sql`CREATE TABLE message_bookmark_logins (
    proof TEXT PRIMARY KEY, session TEXT NOT NULL, owner TEXT NOT NULL
  ) WITHOUT ROWID`;
  yield* sql`CREATE TABLE message_bookmark_restrictions (
    owner TEXT NOT NULL, project_id TEXT NOT NULL, PRIMARY KEY(owner, project_id)
  ) WITHOUT ROWID`;
  yield* sql`CREATE TABLE message_bookmarks (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, project_id TEXT NOT NULL, thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL, kind TEXT NOT NULL, digest TEXT NOT NULL, occurrence INTEGER NOT NULL,
    copies INTEGER NOT NULL, created INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
    title TEXT NOT NULL, note TEXT NOT NULL, tags TEXT NOT NULL,
    UNIQUE(owner, project_id, thread_id, message_id, kind, digest, occurrence, copies)
  )`;
});
