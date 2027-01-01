import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE auth_pairing_links ADD COLUMN connect_account TEXT`;
  yield* sql`ALTER TABLE auth_sessions ADD COLUMN connect_account TEXT`;
  // Never backfill authorship from a message's role or its thread's owner.
  yield* sql`CREATE TABLE personal_prompts (
    message_id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    owner TEXT NOT NULL,
    digest TEXT NOT NULL,
    body TEXT NOT NULL,
    omitted INTEGER NOT NULL,
    delivered_at TEXT
  )`;
  yield* sql`CREATE INDEX personal_prompts_recent ON personal_prompts(owner, delivered_at DESC)`;
  yield* sql`CREATE INDEX personal_prompts_duplicates ON personal_prompts(owner, digest, delivered_at DESC)`;
  yield* sql`CREATE TRIGGER personal_prompt_removed AFTER DELETE ON orchestration_v2_projection_messages
    WHEN OLD.role = 'user' BEGIN
      DELETE FROM personal_prompts WHERE message_id = OLD.message_id;
    END`;
  yield* sql`CREATE TRIGGER personal_prompt_replaced AFTER UPDATE ON orchestration_v2_projection_messages
    WHEN OLD.role = 'user' AND (NEW.thread_id <> OLD.thread_id OR NEW.role <> OLD.role OR
      json_extract(OLD.payload_json, '$.text') IS NOT json_extract(NEW.payload_json, '$.text'))
    BEGIN
      DELETE FROM personal_prompts WHERE message_id = OLD.message_id;
    END`;
  yield* sql`CREATE TABLE personal_prompt_favorites (
    owner TEXT NOT NULL,
    digest TEXT NOT NULL,
    source_id TEXT NOT NULL,
    name TEXT NOT NULL,
    body TEXT NOT NULL,
    revision TEXT NOT NULL,
    used_at TEXT NOT NULL,
    PRIMARY KEY (owner, digest)
  )`;
});
