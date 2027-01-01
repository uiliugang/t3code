import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS coordination_boards (
      board_id TEXT PRIMARY KEY,
      host_environment_id TEXT NOT NULL,
      owner_thread_id TEXT NOT NULL,
      work_item_id TEXT,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      last_event_seq INTEGER NOT NULL DEFAULT 0,
      last_message_seq INTEGER NOT NULL DEFAULT 0,
      mode_ceiling_json TEXT NOT NULL,
      guardrails_json TEXT NOT NULL,
      circuit_state_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_coordination_boards_active_owner
    ON coordination_boards (owner_thread_id) WHERE status <> 'closed'
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_coordination_boards_owner
    ON coordination_boards (owner_thread_id, updated_at)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS coordination_board_members (
      board_id TEXT NOT NULL REFERENCES coordination_boards(board_id) ON DELETE CASCADE ON UPDATE CASCADE,
      handle TEXT NOT NULL,
      role TEXT,
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      provider_instance_id TEXT,
      driver TEXT,
      model TEXT,
      last_read_seq INTEGER NOT NULL DEFAULT 0,
      joined_at TEXT NOT NULL,
      removed_at TEXT,
      is_owner INTEGER NOT NULL DEFAULT 0,
      environment_label TEXT,
      PRIMARY KEY (board_id, handle)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_coordination_board_members_active_thread
    ON coordination_board_members (board_id, environment_id, thread_id)
    WHERE removed_at IS NULL
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_coordination_board_members_thread
    ON coordination_board_members (environment_id, thread_id)
    WHERE removed_at IS NULL
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS coordination_board_events (
      board_id TEXT NOT NULL REFERENCES coordination_boards(board_id) ON DELETE CASCADE ON UPDATE CASCADE,
      event_seq INTEGER NOT NULL,
      event_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      message_seq INTEGER,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (board_id, event_seq)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_coordination_board_events_message
    ON coordination_board_events (board_id, message_seq)
    WHERE message_seq IS NOT NULL
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_coordination_board_events_type
    ON coordination_board_events (board_id, event_type, event_seq)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS coordination_board_commands (
      command_id TEXT PRIMARY KEY,
      board_id TEXT NOT NULL REFERENCES coordination_boards(board_id) ON DELETE CASCADE ON UPDATE CASCADE,
      payload_digest TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS coordination_board_wake_outbox (
      wake_id TEXT PRIMARY KEY,
      board_id TEXT NOT NULL REFERENCES coordination_boards(board_id) ON DELETE CASCADE ON UPDATE CASCADE,
      source_seq INTEGER NOT NULL,
      from_handle TEXT NOT NULL,
      target_handle TEXT NOT NULL,
      target_environment_id TEXT NOT NULL,
      target_thread_id TEXT NOT NULL,
      effective_mode_limit_json TEXT NOT NULL,
      sender_thread_json TEXT,
      status TEXT NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT NOT NULL,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_coordination_board_wake_outbox_pending
    ON coordination_board_wake_outbox (status, next_attempt_at)
    WHERE status = 'pending'
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_coordination_board_wake_outbox_source
    ON coordination_board_wake_outbox (board_id, source_seq)
  `;
});
