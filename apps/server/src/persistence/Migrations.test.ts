import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { EnvironmentId, EventId, MessageId, ThreadId } from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import * as Ref from "effect/Ref";
import * as Logger from "effect/Logger";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

import {
  BUILD_MIGRATION_HEAD,
  checkMigrations,
  migrationManifest,
  runMigrations,
} from "./Migrations.ts";
import CoordinationBoards from "./Migrations/244_CoordinationBoards.ts";
import ScheduledTaskAgentRef from "./Migrations/248_ScheduledTaskAgentRef.ts";
import personalPrompts from "./Migrations/232_PersonalPrompts.ts";
import modelComparisons from "./Migrations/233_ModelComparisons.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { workspaceFixture, workspaceThreadFixture } from "../../testkit/workspaceFixtures.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = BUILD_MIGRATION_HEAD + 1;
const upgradeVersions = [
  54, 78, 79, 80, 87, 90, 96, 97, 98, 99, 100, 101, 102, 108, 119, 126, 129, 137, 141, 155, 156,
  159,
];

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

describe("runMigrations", () => {
  it.effect("refuses to start when another migration took a V2 id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'FutureMainMigration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 54 }), []);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: FutureMainMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses to start when a later id would skip V2 migrations", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const [headId, headName] = migrationManifest.at(-1)!;
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${headId}, ${headName})
      `;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: nothing)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "reserves retired Notes migration 138 without creating tables or deleting existing notes",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        assert.deepStrictEqual(
          yield* sql`SELECT name FROM sqlite_master WHERE name IN ('project_notes', 'project_note_mutations')`,
          [],
        );
        yield* sql`CREATE TABLE project_notes (markdown TEXT NOT NULL)`;
        yield* sql`INSERT INTO project_notes VALUES ('保留已保存的笔记')`;
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* sql`SELECT markdown FROM project_notes`, [
          { markdown: "保留已保存的笔记" },
        ]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each(upgradeVersions)(
    "upgrades the database from migration %s and preserves existing records and migration history",
    (id) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: id });
        if (id >= 87) {
          yield* sql`INSERT INTO wechat_deliveries (id, generation, text, status, created_at, attempts, next_at)
          VALUES ('legacy', 'g', 'existing delivery', 'pending', 0, 0, 0)`;
        }
        assert.deepStrictEqual(
          yield* runMigrations(),
          migrationManifest.filter(([migrationId]) => migrationId > id),
        );
        assert.deepStrictEqual(yield* history, migrationManifest);
        assert.deepStrictEqual(
          yield* sql`SELECT name FROM sqlite_schema WHERE type = 'index'
            AND name = 'orchestration_v2_projection_run_attempts_superseded_idx'`,
          [{ name: "orchestration_v2_projection_run_attempts_superseded_idx" }],
        );
        if (id >= 87) {
          assert.deepStrictEqual(
            yield* sql`SELECT text, request_json FROM wechat_deliveries WHERE id = 'legacy'`,
            [{ text: "existing delivery", request_json: null }],
          );
        }
        const pairingColumns = yield* sql<{ name: string }>`PRAGMA table_info(auth_pairing_links)`;
        assert.includeMembers(
          pairingColumns.map(({ name }) => name),
          ["requires_connect_approval", "requested_client_json", "connect_denied"],
        );
        const approvedDevices = yield* sql`SELECT * FROM auth_connect_devices`;
        assert.deepStrictEqual(approvedDevices, []);
        assert.isAbove(yield* v2TableCount, 0);
        const taskColumns = yield* sql<{
          readonly name: string;
        }>`PRAGMA table_info(scheduled_tasks)`;
        assert.include(
          taskColumns.map(({ name }) => name),
          "thread_mode",
        );
        yield* sql`INSERT INTO managed_worktree_snapshots (group_id, payload_json) VALUES ('group', '{}')`;
        yield* sql`INSERT INTO skill_catalog (id, payload) VALUES (1, '{}')`;
        const deliveryTables = yield* sql<{ name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table'
        AND name IN ('work_item_delivery_actions', 'work_item_issue_projects') ORDER BY name
      `;
        assert.deepStrictEqual(
          deliveryTables.map(({ name }) => name),
          ["work_item_delivery_actions", "work_item_issue_projects"],
        );
        const meituanCacheIndexes = yield* sql<{ name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'index'
          AND name = 'meituan_external_status_cache_last_accessed_idx'
        `;
        assert.deepStrictEqual(meituanCacheIndexes, [
          { name: "meituan_external_status_cache_last_accessed_idx" },
        ]);
        const meituanCacheColumns = yield* sql<{ name: string }>`
          PRAGMA table_info(meituan_external_status_cache)
        `;
        assert.includeMembers(
          meituanCacheColumns.map(({ name }) => name),
          [
            "kind",
            "canonical_key",
            "state",
            "is_terminal",
            "payload_json",
            "fetched_at",
            "last_accessed_at",
          ],
        );
        const indexes = yield* sql<{ name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'index'
        AND name LIKE 'orchestration_v2_projection_turn_items_active_%'
        ORDER BY name
      `;
        assert.deepStrictEqual(
          indexes.map(({ name }) => name),
          ["orchestration_v2_projection_turn_items_active_ordinal_idx"],
        );
        const perfIndexes = yield* sql<{ name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'index'
          AND name IN (
            'orchestration_v2_effect_outbox_claim_idx',
            'orchestration_v2_projection_threads_active_shell_idx',
            'orchestration_v2_projection_turn_items_window_ordinal_idx',
            'orchestration_v2_projection_turn_items_fold_run_idx',
            'orchestration_v2_projection_nodes_root_idx',
            'orchestration_v2_projection_threads_limit_recovery_wake_idx',
            'orchestration_v2_projection_threads_pending_handoff_idx',
            'orchestration_v2_projection_threads_worktree_lookup_idx',
            'orchestration_v2_projection_threads_issues_idx',
            'orchestration_v2_projection_context_transfers_subagent_result_idx',
            'orchestration_v2_effect_outbox_prune_idx',
            'workflow_steps_thread'
          )
          ORDER BY name
        `;
        assert.deepStrictEqual(
          perfIndexes.map(({ name }) => name),
          [
            "orchestration_v2_effect_outbox_claim_idx",
            "orchestration_v2_effect_outbox_prune_idx",
            "orchestration_v2_projection_context_transfers_subagent_result_idx",
            "orchestration_v2_projection_nodes_root_idx",
            "orchestration_v2_projection_threads_active_shell_idx",
            "orchestration_v2_projection_threads_issues_idx",
            "orchestration_v2_projection_threads_limit_recovery_wake_idx",
            "orchestration_v2_projection_threads_pending_handoff_idx",
            "orchestration_v2_projection_threads_worktree_lookup_idx",
            "orchestration_v2_projection_turn_items_fold_run_idx",
            "orchestration_v2_projection_turn_items_window_ordinal_idx",
            "workflow_steps_thread",
          ],
        );
        yield* Effect.gen(function* () {
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const thread = workspaceThreadFixture(workspaceFixture());
          yield* store.apply({
            id: EventId.make("migration-shell-thread"),
            type: "thread.created",
            threadId: thread.id,
            occurredAt: thread.createdAt,
            payload: thread,
          });
          const snapshot = yield* store.getShellSnapshot();
          assert.deepStrictEqual(
            snapshot.threads.map(({ id }) => id),
            [thread.id],
          );
          assert.deepStrictEqual(snapshot.threads[0]?.workspace, thread.workspace);
        }).pipe(Effect.provide(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest))));
        // query_only rejects the write lock that an already-current CLI startup must avoid.
        yield* sql`PRAGMA query_only = ON`;
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* history, migrationManifest);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at exactly 54, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const loggedSteps: Array<Progress | null> = [];
      let output = "";
      const pretty = Logger.consolePretty({ mode: "tty", colors: false });
      const logger = Logger.make((options) => {
        pretty.log(options);
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
          loggedSteps.push(databaseMigrationProgress(output.slice(-4_000)));
        }
      });
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args) => {
              output += `${NodeUtil.format(...args)}\n`;
            },
          }),
        ),
        v2Migrations,
      );
      assert.deepStrictEqual(
        steps.map((step) => step && { current: step.current, total: step.total }),
        v2Migrations.map((_, index) => ({ current: index + 1, total: v2Migrations.length })),
      );
      assert.isTrue(steps.some((step) => step?.long));
      assert.deepStrictEqual(loggedSteps, steps);
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
        [],
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 92 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const current = yield* Ref.make<Progress | null>(null);
      const exit = yield* Effect.exit(
        runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 95),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects unknown migrations but permits a lower partial target", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      const failure = yield* Effect.flip(runMigrations());
      assert.equal(failure._tag, "MigrationError");
      assert.include(failure.message, `${newerMigrationId}_NewerV2Migration`);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks one webhook task's claimed deliveries in delivery order", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
        WHERE task_id = 'task' AND state IN ('dispatching', 'running', 'completed', 'failed')
        ORDER BY due_at, rowid LIMIT 1
      `;
      const details = rows.map((row) => row.detail);
      assert.isTrue(
        details.some(
          (detail) =>
            detail.includes("idx_webhook_pending_task_due") && detail.includes("task_id=?"),
        ),
        details.join("\n"),
      );
      assert.isFalse(
        details.some((detail) => detail.includes("TEMP B-TREE")),
        details.join("\n"),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks the provider thread that owns a native id, past malformed payloads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 192 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver, provider_instance_id)
        VALUES
          ('owned', 'thread-a', 'codex', 'idle', '2026-01-01', '{"nativeThreadRef":{"nativeId":"n1"}}', 'codex', 'codex'),
          ('broken', 'thread-b', 'codex', 'idle', '2026-01-01', 'not json', 'codex', 'codex')
      `;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT 1 FROM orchestration_v2_projection_provider_threads
        WHERE driver = 'codex'
          AND provider_instance_id = 'codex'
          AND thread_id IS NOT 'thread-c'
          AND (
            CASE
              WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
            END
          ) = 'n1'
        LIMIT 1
      `;
      const details = rows.map((row) => row.detail).join("\n");
      assert.include(details, "orchestration_v2_projection_provider_threads_native_id_idx");
      assert.include(details, "<expr>=?");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("strips image bytes stored before #49136 from tool rows with a viewedImagePath", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 151 });
      const data = "iVBORw0KGgo".padEnd(4096, "A");
      const payload = {
        id: "item-read",
        threadId: "thread-1",
        type: "dynamic_tool",
        status: "completed",
        toolName: "Read",
        viewedImagePath: "/repo/shot.png",
        input: { file_path: "/repo/shot.png" },
        output: {
          content: [{ type: "image", source: { type: "base64", data, media_type: "image/png" } }],
          structuredContent: { type: "image", file: { type: "image/png", sizeBytes: 3072 } },
        },
      };
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES (
          'item-read', 'thread-1', 1, 'dynamic_tool', 'completed',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify(payload)}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
          application_event_version
        )
        VALUES (
          'event-read', 'thread', 'thread-1', 0, 'turn-item.updated', '2026-12-01T00:00:00.000Z',
          NULL, NULL, NULL, 'provider', ${JSON.stringify(payload)}, '{}', 2
        )
      `;

      yield* runMigrations();

      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'item-read'
      `;
      const source = JSON.parse(row!.payload_json).output.content[0].source;
      assert.isUndefined(source.data);
      assert.strictEqual(source.sizeBytes, 3072);
      const [event] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE event_id = 'event-read'
      `;
      assert.deepStrictEqual(JSON.parse(event!.payload_json), JSON.parse(row!.payload_json));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "drops orchestration_v2_projection_threads_active_group_idx in migration 207 and ignores legacy $.group payloads",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 206 });
        const before = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'index' AND name = 'orchestration_v2_projection_threads_active_group_idx'
        `;
        assert.strictEqual(before.length, 1);

        yield* runMigrations({ toMigrationInclusive: 207 });
        const after = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'index' AND name = 'orchestration_v2_projection_threads_active_group_idx'
        `;
        assert.strictEqual(after.length, 0);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "adds nullable tag_ids_json column to scheduled_tasks in migration 210 without breaking existing rows",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 209 });
        yield* sql`
          INSERT INTO scheduled_tasks (
            task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
            workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
            created_by, creation_source, created_at, updated_at, next_run_at,
            last_run_at, last_run_status, last_run_error, run_count
          ) VALUES (
            'task-legacy', 'Legacy', 'Run check', 1, '{"type":"interval","everyMs":60000}',
            'project:legacy', NULL, '{"type":"root"}',
            '{"instanceId":"codex","model":"gpt-5"}', 'full-access', 'default',
            'user', 'web', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
            NULL, NULL, 'never', NULL, 0
          )
        `;

        yield* runMigrations({ toMigrationInclusive: 210 });
        const columns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(scheduled_tasks)
        `;
        assert.isTrue(columns.some((col) => col.name === "tag_ids_json"));
        const rows = yield* sql<{ readonly task_id: string; readonly tag_ids_json: string | null }>`
          SELECT task_id, tag_ids_json FROM scheduled_tasks WHERE task_id = 'task-legacy'
        `;
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0]?.tag_ids_json, null);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "backfills 2-char engineering ASCII tokens into bot_memories_cjk_fts in migration 215",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 214 });
        yield* sql`
          INSERT INTO bot_memories (
            id, scope_kind, scope_key, kind, summary, detail, cjk_bigrams,
            pinned, status, superseded_by, trust, confidence,
            recall_count, helpful_count, contradicted_count, last_recalled_at,
            source_thread_id, source_run_id, source_environment_id,
            propagation_policy, propagation_explicit, hlc_physical_ms, hlc_logical, hlc_environment_id,
            created_at, updated_at, deleted_at
          ) VALUES (
            'mem-legacy-r8', 'repo', 'github.com/acme/mobile-sdk', 'lesson',
            'Android release must keep R8 ProGuard rules for PR review', '',
            NULL, 0, 'active', NULL, 'lane_outcome', 0.9,
            0, 0, 0, NULL, NULL, NULL, 'env:test',
            'local-only', 0, 1000, 0, 'env:test',
            '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL
          )
        `;

        yield* runMigrations({ toMigrationInclusive: 215 });
        const [updatedRow] = yield* sql<{ readonly cjk_bigrams: string | null }>`
          SELECT cjk_bigrams FROM bot_memories WHERE id = 'mem-legacy-r8'
        `;
        assert.include(updatedRow?.cjk_bigrams ?? "", "r8");
        assert.include(updatedRow?.cjk_bigrams ?? "", "pr");

        const ftsMatches = yield* sql<{ readonly id: string }>`
          SELECT m.id
          FROM bot_memories_cjk_fts
          JOIN bot_memories AS m ON m.rowid = bot_memories_cjk_fts.rowid
          WHERE bot_memories_cjk_fts MATCH '"r8"'
        `;
        assert.deepStrictEqual(
          ftsMatches.map((row) => row.id),
          ["mem-legacy-r8"],
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("builds the authored and resuming message indexes past a malformed user message", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 216 });
      yield* sql`
          INSERT INTO orchestration_v2_projection_messages
            (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
          VALUES ('broken', 'thread-a', 'user', 0, '2026-01-01', '2026-01-01', 'not json')
        `;

      yield* runMigrations({ toMigrationInclusive: 219 });

      const indexes = yield* sql`PRAGMA index_list(orchestration_v2_projection_messages)`;
      assert.includeMembers(
        indexes.map((index) => index.name),
        [
          "orchestration_v2_projection_messages_latest_authored_idx",
          "orchestration_v2_projection_messages_resuming_idx",
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("builds the non-idle message indexes past a malformed user message", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 224 });
      yield* sql`
          INSERT INTO orchestration_v2_projection_messages
            (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
          VALUES ('broken', 'thread-a', 'user', 0, '2026-01-01', '2026-01-01', 'not json')
        `;

      yield* runMigrations({ toMigrationInclusive: 225 });

      const indexes = yield* sql`PRAGMA index_list(orchestration_v2_projection_messages)`;
      assert.includeMembers(
        indexes.map((index) => index.name),
        [
          "orchestration_v2_projection_messages_latest_user_non_idle_idx",
          "orchestration_v2_projection_messages_latest_authored_idx",
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refreshes the search text of settled messages with multiline or quoted code", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 220 });
      const code = "Find `before\nold\\_東京\nafter`.";
      const stale = "Find `before\nold_東京\nafter`.";
      const quote = serializeAssistantCitation({
        version: 1,
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        messageId: MessageId.make("message"),
        text: "東京",
        start: 0,
        end: 2,
        prefix: "",
        suffix: "",
      });
      const insert = (
        id: string,
        streaming: number,
        text: string,
        searchText: string | null,
      ) => sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text
        ) VALUES (
          ${id}, 'thread', 'user', ${streaming}, '2026-12-01T00:00:00.000Z',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify({ text })}, ${searchText}
        )
      `;
      yield* insert("code", 0, code, stale);
      yield* insert("quote", 0, `See \`${quote}\`.`, null);
      yield* insert("streaming", 1, code, stale);

      yield* runMigrations({ toMigrationInclusive: 221 });

      const rows = yield* sql`
        SELECT message_id, search_text, cjk_bigrams
        FROM orchestration_v2_projection_messages ORDER BY message_id
      `;
      assert.deepStrictEqual(rows, [
        { message_id: "code", search_text: null, cjk_bigrams: "東京" },
        { message_id: "quote", search_text: "See `東京`.", cjk_bigrams: "東京" },
        { message_id: "streaming", search_text: stale, cjk_bigrams: null },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("migration 222 backfills and maintains work_item_threads across writes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* runMigrations({ toMigrationInclusive: 221 });
      const initialJson = JSON.stringify({
        id: "wi-1",
        sources: [{ threadId: "thread-src-1" }, { threadId: "thread-src-1" }],
        executions: [{ threadId: "thread-exec-1" }],
      });
      yield* sql`
        INSERT INTO work_items (id, project_id, updated_at, active_count, item_json)
        VALUES ('wi-1', 'proj-1', '2026-12-27T00:00:00.000Z', 1, ${initialJson})
      `;

      yield* runMigrations({ toMigrationInclusive: 222 });

      const readIndex = sql`
        SELECT role, thread_id, work_item_id
        FROM work_item_threads
        ORDER BY role, thread_id, work_item_id
      `;
      assert.deepStrictEqual(yield* readIndex, [
        { role: "execution", thread_id: "thread-exec-1", work_item_id: "wi-1" },
        { role: "source", thread_id: "thread-src-1", work_item_id: "wi-1" },
      ]);

      const updatedJson = JSON.stringify({
        id: "wi-1",
        sources: [{ threadId: "thread-src-2" }],
        executions: [{ threadId: "thread-exec-2" }],
      });
      yield* sql`UPDATE work_items SET item_json = ${updatedJson} WHERE id = 'wi-1'`;
      assert.deepStrictEqual(yield* readIndex, [
        { role: "execution", thread_id: "thread-exec-2", work_item_id: "wi-1" },
        { role: "source", thread_id: "thread-src-2", work_item_id: "wi-1" },
      ]);

      const replacedJson = JSON.stringify({
        id: "wi-1",
        sources: [{ threadId: "thread-src-3" }],
        executions: [],
        delivery: { issue: { url: "https://github.com/org/repo/issues/1" } },
      });
      yield* sql`
        INSERT OR REPLACE INTO work_items (id, project_id, updated_at, active_count, item_json)
        VALUES ('wi-1', 'proj-1', '2026-12-27T00:01:00.000Z', 0, ${replacedJson})
      `;
      assert.deepStrictEqual(yield* readIndex, [
        { role: "source", thread_id: "thread-src-3", work_item_id: "wi-1" },
      ]);

      // Cross-ID INSERT OR REPLACE on unique issue URL cascades deletion of the replaced id.
      const crossIdReplacedJson = JSON.stringify({
        id: "wi-2",
        sources: [{ threadId: "thread-src-4" }],
        executions: [{ threadId: "thread-exec-4" }],
        delivery: { issue: { url: "https://github.com/org/repo/issues/1" } },
      });
      yield* sql`
        INSERT OR REPLACE INTO work_items (id, project_id, updated_at, active_count, item_json)
        VALUES ('wi-2', 'proj-1', '2026-12-27T00:02:00.000Z', 1, ${crossIdReplacedJson})
      `;
      assert.deepStrictEqual(yield* readIndex, [
        { role: "execution", thread_id: "thread-exec-4", work_item_id: "wi-2" },
        { role: "source", thread_id: "thread-src-4", work_item_id: "wi-2" },
      ]);

      yield* sql`DELETE FROM work_items WHERE id = 'wi-2'`;
      assert.deepStrictEqual(yield* readIndex, []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "migration 223 repairs cross-project subagent workspace roots without touching moved root threads",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 222 });
        const now = "2026-12-28T00:00:00.000Z";
        const targetWorkspaceConfig = {
          version: 1,
          roots: [
            {
              id: "r1",
              alias: "app",
              sourcePath: "/work/multi",
              description: "App repository",
              defaultSelected: true,
              accessIntent: "write",
            },
          ],
        };
        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, scripts_json, created_at, updated_at, workspace_config_json
          ) VALUES
            ('proj-scratch', 'No project', '/tmp/scratch', '[]', ${now}, ${now}, NULL),
            ('proj-repo', 'T3code', '/work/t3code', '[]', ${now}, ${now}, NULL),
            ('proj-null-cfg', 'NullCfg', '/work/null-cfg', '[]', ${now}, ${now}, 'null'),
            ('proj-multi', 'Multi', '/work/multi', '[]', ${now}, ${now}, ${JSON.stringify(targetWorkspaceConfig)})
        `;
        const insertThread = (
          threadId: string,
          projectId: string,
          payload: Record<string, unknown>,
        ) =>
          sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              created_at, updated_at, payload_json
            ) VALUES (
              ${threadId}, ${projectId}, ${threadId}, 'codex', 'full-access', 'default',
              ${now}, ${now}, ${JSON.stringify(payload)}
            )
          `;

        yield* insertThread("bot-parent", "proj-scratch", {
          id: "bot-parent",
          projectId: "proj-scratch",
          projectWorkspaceRoot: "/tmp/scratch",
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "bot-parent" },
        });
        // Corrupted cross-project subagent targeting single-repo project (leaked parent root + config).
        yield* insertThread("child-single", "proj-repo", {
          id: "child-single",
          projectId: "proj-repo",
          projectWorkspaceRoot: "/tmp/scratch",
          workspaceConfiguration: { version: 1, roots: [] },
          lineage: {
            parentThreadId: "bot-parent",
            relationshipToParent: "subagent",
            rootThreadId: "bot-parent",
          },
        });
        // Nested grandchild/native subagent that inherited the corrupted scratch root via child-single.
        yield* insertThread("grandchild-native", "proj-repo", {
          id: "grandchild-native",
          projectId: "proj-repo",
          projectWorkspaceRoot: "/tmp/scratch",
          lineage: {
            parentThreadId: "child-single",
            relationshipToParent: "subagent",
            rootThreadId: "bot-parent",
          },
        });
        // Corrupted cross-project subagent targeting a project whose workspace_config_json is 'null'.
        yield* insertThread("child-null-cfg", "proj-null-cfg", {
          id: "child-null-cfg",
          projectId: "proj-null-cfg",
          projectWorkspaceRoot: "/tmp/scratch",
          workspaceConfiguration: { version: 1, roots: [] },
          lineage: {
            parentThreadId: "bot-parent",
            relationshipToParent: "subagent",
            rootThreadId: "bot-parent",
          },
        });
        // Corrupted cross-project subagent targeting multi-repo project (unbound).
        yield* insertThread("child-multi", "proj-multi", {
          id: "child-multi",
          projectId: "proj-multi",
          projectWorkspaceRoot: "/tmp/scratch",
          lineage: {
            parentThreadId: "bot-parent",
            relationshipToParent: "subagent",
            rootThreadId: "bot-parent",
          },
        });
        // Cross-project subagent with an already-bound multi-repo workspace must stay untouched.
        yield* insertThread("child-bound-workspace", "proj-multi", {
          id: "child-bound-workspace",
          projectId: "proj-multi",
          projectWorkspaceRoot: "/tmp/scratch",
          workspace: { id: "ws-1" },
          lineage: {
            parentThreadId: "bot-parent",
            relationshipToParent: "subagent",
            rootThreadId: "bot-parent",
          },
        });
        // Non-subagent thread with legitimately pinned legacy root after a project directory move.
        yield* insertThread("moved-root", "proj-repo", {
          id: "moved-root",
          projectId: "proj-repo",
          projectWorkspaceRoot: "/work/old-t3code",
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "moved-root" },
        });

        yield* runMigrations({ toMigrationInclusive: 223 });

        const rows = yield* sql<{ readonly thread_id: string; readonly payload_json: string }>`
          SELECT thread_id, payload_json
          FROM orchestration_v2_projection_threads
          WHERE thread_id IN (
            'child-single',
            'grandchild-native',
            'child-null-cfg',
            'child-multi',
            'child-bound-workspace',
            'moved-root'
          )
          ORDER BY thread_id
        `;
        const byId = new Map(rows.map((row) => [row.thread_id, JSON.parse(row.payload_json)]));
        assert.strictEqual(byId.get("child-single").projectWorkspaceRoot, "/work/t3code");
        assert.isUndefined(byId.get("child-single").workspaceConfiguration);
        assert.strictEqual(byId.get("grandchild-native").projectWorkspaceRoot, "/work/t3code");
        assert.strictEqual(byId.get("child-null-cfg").projectWorkspaceRoot, "/work/null-cfg");
        assert.isFalse("workspaceConfiguration" in byId.get("child-null-cfg"));
        assert.strictEqual(byId.get("child-multi").projectWorkspaceRoot, "/work/multi");
        assert.deepStrictEqual(
          byId.get("child-multi").workspaceConfiguration,
          targetWorkspaceConfig,
        );
        assert.strictEqual(byId.get("child-bound-workspace").projectWorkspaceRoot, "/tmp/scratch");
        assert.strictEqual(byId.get("moved-root").projectWorkspaceRoot, "/work/old-t3code");
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades from 227 through personal prompts and parallel verification", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 227 });
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 231 }), [
        [228, "SharedSessionSubagentIndexes"],
        [229, "LaunchNotices"],
        [230, "VerificationRuns"],
        [231, "ScheduledTaskSilentWhenNoOp"],
      ]);
      assert.deepStrictEqual(yield* runMigrations(), [
        [232, "PersonalPrompts"],
        [233, "ModelComparisons"],
        [234, "TaskBudgets"],
        [235, "PullRequestReviewProgress"],
        [236, "MessageBookmarks"],
        [237, "VerificationRepoTracks"],
        [238, "BrowserTests"],
        [239, "RuntimeDebug"],
        [240, "DeveloperIncidents"],
        [241, "VerificationOptimization"],
        [242, "VerificationBlindReview"],
        [243, "VerificationParallelTracks"],
        [244, "CoordinationBoards"],
        [245, "SubagentThreadIndex"],
        [246, "RunInstanceExecutionOrder"],
        [247, "FewerTurnItemIndexes"],
        [248, "ScheduledTaskAgentRef"],
      ]);
      assert.deepStrictEqual(yield* sql`SELECT owner FROM personal_prompts`, []);
      assert.deepStrictEqual(yield* sql`SELECT revision FROM personal_prompt_favorites`, []);
      const indexes = yield* sql<{ readonly name: string; readonly sql: string }>`
        SELECT name, sql
        FROM sqlite_master
        WHERE type = 'index'
          AND name IN (
            'orchestration_v2_projection_provider_threads_session_idx',
            'orchestration_v2_projection_subagents_provider_thread_idx'
          )
        ORDER BY name
      `;
      assert.deepStrictEqual(
        indexes.map((row) => row.name),
        [
          "orchestration_v2_projection_provider_threads_session_idx",
          "orchestration_v2_projection_subagents_provider_thread_idx",
        ],
      );
      assert.include(indexes[0]!.sql, "(provider_session_id, provider_thread_id)");
      assert.include(indexes[1]!.sql, "(provider_thread_id, thread_id)");

      const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(launch_notices)`;
      assert.deepStrictEqual(
        columns.map((column) => column.name),
        [
          "notice_key",
          "caller_thread_id",
          "environment_id",
          "thread_id",
          "project_id",
          "run_id",
          "link",
          "expires_at",
        ],
      );

      const scheduledTaskColumns = yield* sql<{
        readonly name: string;
        readonly dflt_value: string | null;
      }>`PRAGMA table_info(scheduled_tasks)`;
      const silentColumn = scheduledTaskColumns.find(
        (column) => column.name === "silent_when_no_op",
      );
      assert.isDefined(silentColumn);
      assert.strictEqual(silentColumn!.dflt_value, "0");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("preserves comparison data when personal prompts take the preview migration id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 231 });
      yield* modelComparisons;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (232, 'ModelComparisons')`;
      yield* sql`INSERT INTO model_comparisons (id, data) VALUES ('comparison', '{}')`;
      yield* sql`PRAGMA query_only = ON`;
      assert.strictEqual((yield* checkMigrations()).latest, 232);
      yield* sql`PRAGMA query_only = OFF`;
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 233 }), [
        [232, "PersonalPrompts"],
      ]);
      assert.deepStrictEqual(yield* sql`SELECT id FROM model_comparisons`, [{ id: "comparison" }]);
      assert.deepStrictEqual(yield* sql`SELECT owner FROM personal_prompts`, []);
      yield* runMigrations();
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "preserves the 231 prompt preview when installing main's scheduled task migration",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 230 });
        yield* personalPrompts;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (231, 'PersonalPrompts')`;
        yield* sql`INSERT INTO personal_prompt_favorites (owner,digest,source_id,name,body,revision,used_at)
        VALUES ('owner','digest','message','name','edited text','v1','2026-12-01T00:00:00Z')`;
        yield* sql`PRAGMA query_only = ON`;
        assert.strictEqual((yield* checkMigrations()).latest, 231);
        yield* sql`PRAGMA query_only = OFF`;
        assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 232 }), [
          [231, "ScheduledTaskSilentWhenNoOp"],
        ]);
        yield* runMigrations();
        assert.deepStrictEqual(yield* history, migrationManifest);
        assert.deepStrictEqual(
          yield* sql`SELECT silent_when_no_op FROM scheduled_tasks LIMIT 0`,
          [],
        );
        assert.deepStrictEqual(yield* sql`SELECT body, revision FROM personal_prompt_favorites`, [
          { body: "edited text", revision: "v1" },
        ]);
        yield* sql`PRAGMA query_only = ON`;
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([230, 232, 233])(
    "preserves boards from the preview that used migration %s",
    (id) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: id - 1 });
        yield* CoordinationBoards;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${id}, 'CoordinationBoards')`;
        yield* sql`
        INSERT INTO coordination_boards (
          board_id, host_environment_id, owner_thread_id, project_id, title, status,
          mode_ceiling_json, guardrails_json, circuit_state_json, created_at, updated_at
        ) VALUES ('preview', 'host', 'owner', 'project', 'handoff', 'active', '{}', '{}', '{}', 't', 't')
      `;
        yield* sql`PRAGMA query_only = ON`;
        assert.strictEqual((yield* checkMigrations()).latest, id);
        yield* sql`PRAGMA query_only = OFF`;
        assert.deepStrictEqual(
          yield* runMigrations(),
          migrationManifest.filter(([step]) => step >= id),
        );
        assert.deepStrictEqual(yield* history, migrationManifest);
        assert.deepStrictEqual(yield* sql`SELECT title FROM coordination_boards`, [
          { title: "handoff" },
        ]);
        assert.deepStrictEqual(yield* sql`SELECT id FROM model_comparisons`, []);
        assert.deepStrictEqual(yield* sql`SELECT owner FROM personal_prompts`, []);
        assert.deepStrictEqual(yield* sql`SELECT id FROM verification_runs`, []);
        assert.deepStrictEqual(yield* sql`SELECT silent_when_no_op FROM scheduled_tasks`, []);
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades from 243 to 244 with coordination board tables and indexes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 243 });
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 244 }), [
        [244, "CoordinationBoards"],
      ]);

      const tables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'table'
            AND name IN (
              'coordination_boards',
              'coordination_board_members',
              'coordination_board_events',
              'coordination_board_commands',
              'coordination_board_wake_outbox'
            )
          ORDER BY name
        `;
      assert.deepStrictEqual(
        tables.map((table) => table.name),
        [
          "coordination_board_commands",
          "coordination_board_events",
          "coordination_board_members",
          "coordination_board_wake_outbox",
          "coordination_boards",
        ],
      );

      const indexes = yield* sql<{ readonly name: string; readonly sql: string }>`
          SELECT name, sql FROM sqlite_master
          WHERE type = 'index'
            AND name IN (
              'idx_coordination_board_members_active_thread',
              'idx_coordination_board_members_thread',
              'idx_coordination_board_events_message',
              'idx_coordination_board_events_type',
              'idx_coordination_board_wake_outbox_pending',
              'idx_coordination_board_wake_outbox_source'
            )
          ORDER BY name
        `;
      assert.deepStrictEqual(
        indexes.map((index) => index.name),
        [
          "idx_coordination_board_events_message",
          "idx_coordination_board_events_type",
          "idx_coordination_board_members_active_thread",
          "idx_coordination_board_members_thread",
          "idx_coordination_board_wake_outbox_pending",
          "idx_coordination_board_wake_outbox_source",
        ],
      );
      const byName = new Map(indexes.map((index) => [index.name, index.sql]));
      assert.include(
        byName.get("idx_coordination_board_members_active_thread") ?? "",
        "WHERE removed_at IS NULL",
      );
      assert.include(
        byName.get("idx_coordination_board_members_thread") ?? "",
        "WHERE removed_at IS NULL",
      );
      assert.include(
        byName.get("idx_coordination_board_events_message") ?? "",
        "WHERE message_seq IS NOT NULL",
      );
      assert.include(
        byName.get("idx_coordination_board_wake_outbox_pending") ?? "",
        "WHERE status = 'pending'",
      );

      const memberColumns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(coordination_board_members)
        `;
      assert.deepStrictEqual(
        memberColumns.map((column) => column.name),
        [
          "board_id",
          "handle",
          "role",
          "environment_id",
          "thread_id",
          "provider_instance_id",
          "driver",
          "model",
          "last_read_seq",
          "joined_at",
          "removed_at",
          "is_owner",
          "environment_label",
        ],
      );
      const outboxColumns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(coordination_board_wake_outbox)
        `;
      assert.deepStrictEqual(
        outboxColumns.map((column) => column.name),
        [
          "wake_id",
          "board_id",
          "source_seq",
          "from_handle",
          "target_handle",
          "target_environment_id",
          "target_thread_id",
          "effective_mode_limit_json",
          "sender_thread_json",
          "status",
          "attempt_count",
          "next_attempt_at",
          "last_error",
          "created_at",
          "updated_at",
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

// The npm launcher reads the highest migration id from these file names.
it.effect(
  "upgrades from 244 to 247 with new indexes, drops redundant turn-item indexes, and stays idempotent",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 244 });
      const applied = yield* runMigrations({ toMigrationInclusive: 247 });
      assert.deepStrictEqual(applied, [
        [245, "SubagentThreadIndex"],
        [246, "RunInstanceExecutionOrder"],
        [247, "FewerTurnItemIndexes"],
      ]);

      const subagentIdx = yield* sql<{ name: string }>`
      SELECT name FROM sqlite_master
      WHERE type = 'index' AND name = 'orchestration_v2_projection_subagents_id_thread_idx'
    `;
      assert.strictEqual(subagentIdx.length, 1);

      const [runInstanceIdx] = yield* sql<{ sql: string }>`
      SELECT sql FROM sqlite_master
      WHERE type = 'index' AND name = 'orchestration_v2_projection_runs_thread_instance_idx'
    `;
      assert.include(runInstanceIdx?.sql ?? "", "completed_at IS NULL");
      assert.include(runInstanceIdx?.sql ?? "", "ordinal DESC");

      const dropped = yield* sql<{ name: string }>`
      SELECT name FROM sqlite_master
      WHERE type = 'index' AND name IN (
        'orchestration_v2_projection_turn_items_thread_ordinal_idx',
        'orchestration_v2_projection_turn_items_run_ordinal_idx',
        'orchestration_v2_projection_turn_items_thread_run_idx',
        'orchestration_v2_projection_turn_items_active_run_idx',
        'orchestration_v2_projection_turn_items_recovery_idx'
      )
    `;
      assert.deepStrictEqual(dropped, []);

      const triggers = yield* sql<{ name: string; sql: string }>`
      SELECT name, sql FROM sqlite_master
      WHERE type = 'trigger' AND name IN (
        'orchestration_v2_thread_item_counts_run_insert',
        'orchestration_v2_thread_item_counts_run_delete'
      )
      ORDER BY name
    `;
      assert.strictEqual(triggers.length, 2);
      for (const trigger of triggers) {
        assert.include(trigger.sql, "inline_work_output >= 0");
      }

      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 247 }), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect.each([244, 245])(
  "preserves scheduled_tasks.agent_ref_json when upgrading from preview migration %s_ScheduledTaskAgentRef",
  (previewId) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: previewId - 1 });
      yield* ScheduledTaskAgentRef;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${previewId}, 'ScheduledTaskAgentRef')`;
      const storedRef = JSON.stringify({
        ownerEnvironmentId: "env-local",
        agentId: "agent-preview",
      });
      yield* sql`
        INSERT INTO scheduled_tasks (
          task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
          workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
          created_by, creation_source, created_at, updated_at, next_run_at,
          last_run_at, last_run_status, last_run_error, run_count, agent_ref_json
        ) VALUES (
          'task-preview-agent', 'Preview Agent Task', 'Run check', 1,
          '{"type":"interval","everyMs":60000}', 'project:preview', NULL, '{"type":"root"}',
          '{"instanceId":"codex","model":"gpt-5"}', 'full-access', 'default',
          'user', 'web', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
          NULL, NULL, 'never', NULL, 0, ${storedRef}
        )
      `;

      yield* sql`PRAGMA query_only = ON`;
      assert.strictEqual((yield* checkMigrations()).latest, previewId);
      yield* sql`PRAGMA query_only = OFF`;

      assert.deepStrictEqual(
        yield* runMigrations(),
        migrationManifest.filter(([step]) => step >= previewId),
      );
      assert.deepStrictEqual(yield* history, migrationManifest);
      const rows = yield* sql<{ readonly task_id: string; readonly agent_ref_json: string | null }>`
        SELECT task_id, agent_ref_json FROM scheduled_tasks WHERE task_id = 'task-preview-agent'
      `;
      assert.deepStrictEqual(rows, [{ task_id: "task-preview-agent", agent_ref_json: storedRef }]);
      const subagentIdx = yield* sql<{ name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND name = 'orchestration_v2_projection_subagents_id_thread_idx'
      `;
      assert.strictEqual(subagentIdx.length, 1);

      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
