import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE verification_command_approvals (
      project_id TEXT NOT NULL,
      repo_identities_hash TEXT NOT NULL,
      digest_version INTEGER NOT NULL,
      spec_hash TEXT NOT NULL,
      spec_json TEXT NOT NULL,
      approved_at TEXT NOT NULL,
      revoked_at TEXT,
      PRIMARY KEY (project_id, repo_identities_hash, digest_version, spec_hash)
    )
  `;
  yield* sql`
    CREATE TABLE verification_runs (
      id TEXT PRIMARY KEY NOT NULL,
      request_key TEXT NOT NULL UNIQUE,
      version INTEGER NOT NULL DEFAULT 1,
      work_item_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      repo_identities_hash TEXT NOT NULL,
      mode TEXT NOT NULL,
      parent_run_id TEXT,
      spec_revision INTEGER NOT NULL,
      digest_version INTEGER NOT NULL,
      spec_hash TEXT NOT NULL,
      frozen_spec_json TEXT NOT NULL,
      participant_json TEXT,
      launch_command_id TEXT,
      initial_message_id TEXT,
      executor_thread_id TEXT,
      executor_run_id TEXT,
      host_bindings_json TEXT,
      baseline_manifest_json TEXT,
      baseline_bundle_sha TEXT,
      status TEXT NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      consecutive_code_failures INTEGER NOT NULL DEFAULT 0,
      latest_reason_code TEXT,
      pause_message TEXT,
      verified_attempt_id TEXT,
      verified_bundle_sha TEXT,
      stale_reason TEXT,
      deadline_at TEXT NOT NULL,
      stop_requested_at TEXT,
      started_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      ended_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX idx_verification_runs_work_item
    ON verification_runs (work_item_id, updated_at DESC, id DESC)
  `;
  yield* sql`
    CREATE INDEX idx_verification_runs_active_status ON verification_runs (status)
    WHERE status IN ('queued','preparing','agent_running','checkpoint_wait','checking','finalizing','paused','stopping')
  `;
  yield* sql`
    CREATE INDEX idx_verification_runs_active_thread ON verification_runs (executor_thread_id)
    WHERE executor_thread_id IS NOT NULL
      AND status IN ('queued','preparing','agent_running','checkpoint_wait','checking','finalizing','paused','stopping')
  `;
  yield* sql`
    CREATE UNIQUE INDEX uq_verification_runs_active_per_work_item ON verification_runs (work_item_id)
    WHERE status IN ('queued','preparing','agent_running','checkpoint_wait','checking','finalizing','paused','stopping')
  `;
  yield* sql`
    CREATE TABLE verification_attempts (
      id TEXT PRIMARY KEY NOT NULL,
      run_id TEXT NOT NULL REFERENCES verification_runs(id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL,
      phase TEXT NOT NULL,
      thread_id TEXT,
      executor_run_id TEXT,
      manifest_json TEXT,
      changed_paths_json TEXT NOT NULL DEFAULT '[]',
      violated_paths_json TEXT NOT NULL DEFAULT '[]',
      checks_json TEXT NOT NULL DEFAULT '[]',
      passed INTEGER,
      reason_code TEXT,
      decision TEXT,
      decision_message TEXT,
      log_dir TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      UNIQUE (run_id, sequence)
    )
  `;
  yield* sql`
    CREATE TABLE verification_resource_cleanups (
      id TEXT PRIMARY KEY NOT NULL,
      run_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      target_path TEXT,
      ref_name TEXT,
      created_at TEXT NOT NULL,
      cleaned_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX idx_verification_cleanups_pending
    ON verification_resource_cleanups (cleaned_at) WHERE cleaned_at IS NULL
  `;
});
