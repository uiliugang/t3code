import { UsageDay } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import type * as Tracer from "effect/Tracer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Sqlite from "../persistence/Sqlite.ts";
import { readUsageOutputThroughput } from "./usageOutputThroughput.ts";

it.effect("runs throughput aggregation on a reader connection", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-throughput-reader-" });
    const spans: Tracer.Span[] = [];
    const observe: Statement.Transformer = (statement, _sql, _fiber, span) =>
      Effect.sync(() => {
        spans.push(span);
        return statement;
      });
    const day = UsageDay.make("2026-11-01");
    yield* readUsageOutputThroughput(
      { sinceDay: day, untilDay: day, timeZone: "UTC" },
      new Map(),
    ).pipe(
      Effect.provideService(Statement.CurrentTransformer, observe),
      Effect.provideService(Statement.SpanPropagationEnabled, true),
      Effect.provide(Sqlite.layerFromPath(path.join(directory, "test.sqlite"))),
    );
    assert.deepStrictEqual(
      spans.map((span) => span.attributes.get("db.connection")),
      ["reader"],
    );
    spans.length = 0;
    const earlierDay = UsageDay.make("2026-10-31");
    assert.isUndefined(
      yield* readUsageOutputThroughput(
        { sinceDay: day, untilDay: earlierDay, timeZone: "UTC" },
        new Map(),
      ).pipe(
        Effect.provideService(Statement.CurrentTransformer, observe),
        Effect.provideService(Statement.SpanPropagationEnabled, true),
        Effect.provide(Sqlite.layerFromPath(path.join(directory, "test.sqlite"))),
      ),
    );
    assert.isUndefined(
      yield* readUsageOutputThroughput(
        {
          sinceDay: earlierDay,
          untilDay: day,
          resolution: "hour",
          sinceTime: "2026-10-31T00:00:00Z",
          untilTime: "2026-11-01T01:00:00Z",
          timeZone: "UTC",
        },
        new Map(),
      ).pipe(
        Effect.provideService(Statement.CurrentTransformer, observe),
        Effect.provideService(Statement.SpanPropagationEnabled, true),
        Effect.provide(Sqlite.layerFromPath(path.join(directory, "test.sqlite"))),
      ),
    );
    assert.lengthOf(spans, 0);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("aggregates only measured root turns in the selected window and models", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES ('run', 'thread', 1, 'codex_byok', 'completed', '2026-11-01T06:59:00.000Z', '{}'),
        ('rolled-back-run', 'thread', 4, 'codex_byok', 'rolled_back', '2026-11-01T06:59:00.000Z', '{}'),
        ('opencode-run', 'thread', 2, 'opencode', 'completed', '2026-11-01T06:59:00.000Z', '{}'),
        ('claude-run', 'thread', 3, 'custom-claude', 'completed', '2026-11-01T06:59:00.000Z', '{}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_run_attempts
        (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
      VALUES ('attempt', 'thread', 'run', 1, 'root', 'codex_byok', 'provider-thread', 'completed', '{}'),
        ('superseded-attempt', 'thread', 'run', 2, 'superseded-root', 'codex_byok', 'provider-thread', 'superseded', '{}'),
        ('rolled-back-attempt', 'thread', 'rolled-back-run', 1, 'rb-root', 'codex_byok', 'provider-thread', 'completed', '{}'),
        ('purged-completed-attempt', 'deleted-thread', 'purged-run-1', 1, 'purged-root-1', 'codex_byok', 'provider-thread', 'completed', '{}'),
        ('purged-modelless-attempt', 'deleted-thread', 'purged-run-3', 1, 'purged-root-3', 'codex_byok', 'provider-thread', 'completed', '{}'),
        ('purged-failed-attempt', 'deleted-thread', 'purged-run-2', 1, 'purged-root-2', 'codex_byok', 'provider-thread', 'failed', '{}'),
        ('opencode-attempt', 'thread', 'opencode-run', 1, 'opencode-root', 'opencode', 'opencode-thread', 'completed', '{}'),
        ('claude-attempt', 'thread', 'claude-run', 1, 'claude-root', 'custom-claude', 'claude-thread', 'completed', '{}')
    `;
    yield* sql`
      INSERT INTO orchestration_events
        (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version)
      VALUES (
        'event-purged-running',
        'thread',
        'deleted-thread',
        1,
        'run.updated',
        '2026-11-01T06:59:58.000Z',
        'server',
        ${JSON.stringify({
          id: "purged-run-3",
          activeAttemptId: "purged-modelless-attempt",
          status: "running",
          modelSelection: { instanceId: "codex_byok", model: "purged-from-event" },
        })},
        '{}',
        2
      )
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_threads
        (provider_thread_id, thread_id, provider, driver, provider_instance_id, status, updated_at, payload_json)
      VALUES ('provider-thread', 'thread', 'codex_byok', 'codex', 'codex_byok', 'idle', '2026-11-01T06:59:00.000Z', '{}'),
        ('claude-thread', 'thread', 'custom-claude', 'claudeAgent', 'custom-claude', 'idle', '2026-11-01T06:59:00.000Z', '{}')
    `;
    const complete = { usageStatus: "complete", outputTokens: 100 };
    const previous = "2026-11-01T06:59:59.999Z";
    const opening = "2026-11-01T07:00:00.000Z";
    const closing = "2026-11-02T08:00:00.000Z";
    for (const [index, [completedAt, startedAt, model, usage, node]] of [
      [
        opening,
        "2026-11-01T06:59:59.500Z",
        "fast-alias",
        { ...complete, models: ["fast"] },
        "root",
      ],
      [
        opening,
        "2026-11-01T06:59:59.000Z",
        "slow",
        { ...complete, models: ["fast", "slow"] },
        "root",
      ],
      ["2026-11-02T07:59:59.999Z", "2026-11-02T07:59:57.999Z", "slow", complete, "root"],
      [previous, "2026-11-01T06:59:00.000Z", "fast", complete, "root"],
      [closing, "2026-11-02T07:59:30.000Z", "fast", complete, "root"],
      [opening, previous, "fast", { ...complete, usageStatus: "partial" }, "root"],
      [opening, previous, "fast", { ...complete, localCommand: true }, "root"],
      [opening, previous, "fast", complete, "child"],
      [opening, opening, "fast", complete, "root"],
    ].entries()) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_turns
          (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal,
           status, started_at, completed_at, payload_json)
        VALUES (${`turn-${index}`}, 'thread', 'provider-thread', ${node}, 'attempt', ${index + 1},
          'completed', ${startedAt}, ${completedAt}, ${JSON.stringify({ model, turnTokenUsage: usage })})
      `;
    }
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal,
         status, started_at, completed_at, payload_json)
      VALUES ('superseded-turn', 'thread', 'provider-thread', 'superseded-root', 'superseded-attempt', 99,
          'completed', '2026-11-01T06:59:59.000Z', ${opening},
          ${JSON.stringify({ model: "fast", turnTokenUsage: { ...complete, models: ["fast"] } })}),
        ('rolled-back-turn', 'thread', 'provider-thread', 'rb-root', 'rolled-back-attempt', 100,
          'completed', '2026-11-01T06:59:59.000Z', ${opening},
          ${JSON.stringify({ model: "fast", turnTokenUsage: { ...complete, models: ["fast"] } })}),
        ('purged-completed-turn', 'deleted-thread', 'provider-thread', 'purged-root-1', 'purged-completed-attempt', 101,
          'completed', '2026-11-01T06:59:59.000Z', ${opening},
          ${JSON.stringify({ model: "purged", turnTokenUsage: { ...complete, models: ["purged"] } })}),
        ('purged-modelless-turn', 'deleted-thread', 'provider-thread', 'purged-root-3', 'purged-modelless-attempt', 103,
          'completed', '2026-11-01T06:59:59.000Z', ${opening},
          ${JSON.stringify({ turnTokenUsage: complete })}),
        ('purged-failed-turn', 'deleted-thread', 'provider-thread', 'purged-root-2', 'purged-failed-attempt', 102,
          'completed', '2026-11-01T06:59:59.000Z', ${opening},
          ${JSON.stringify({ model: "purged", turnTokenUsage: { ...complete, models: ["purged"] } })})
    `;
    const day = UsageDay.make("2026-11-01");
    const input = { sinceDay: day, untilDay: day, timeZone: "America/Los_Angeles" };
    const aliases = new Map([["slow", "slow-alias"]]);
    assert.deepStrictEqual(yield* readUsageOutputThroughput(input, aliases), [
      { provider: "codex", outputTokens: 100, durationMs: 1000 },
      { provider: "codex", model: "fast", outputTokens: 100, durationMs: 500 },
      { provider: "codex", model: "purged", outputTokens: 100, durationMs: 1000 },
      { provider: "codex", model: "purged-from-event", outputTokens: 100, durationMs: 1000 },
      { provider: "codex", model: "slow-alias", outputTokens: 100, durationMs: 2000 },
    ]);
    assert.deepStrictEqual(
      yield* readUsageOutputThroughput(
        { ...input, modelFilter: { exclude: [{ model: "purged-from-event" }] } },
        aliases,
      ),
      [
        { provider: "codex", outputTokens: 100, durationMs: 1000 },
        { provider: "codex", model: "fast", outputTokens: 100, durationMs: 500 },
        { provider: "codex", model: "purged", outputTokens: 100, durationMs: 1000 },
        { provider: "codex", model: "slow-alias", outputTokens: 100, durationMs: 2000 },
      ],
    );
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal,
         status, started_at, completed_at, payload_json)
      VALUES ('claude-turn', 'thread', 'claude-thread', 'claude-root', 'claude-attempt', 1,
        'completed', '2026-11-01T06:59:59.000Z', ${opening},
        ${JSON.stringify({ turnTokenUsage: { ...complete, models: ["custom-model"] } })})
    `;
    assert.deepStrictEqual(
      yield* readUsageOutputThroughput(
        { ...input, modelFilter: { include: [{ provider: "claude", model: "custom-model" }] } },
        new Map(),
      ),
      [{ provider: "claude", model: "custom-model", outputTokens: 100, durationMs: 1000 }],
    );
    for (const [index, models] of [
      ["openrouter/vendor/model"],
      ["openrouter/vendor/model", "anthropic/sonnet"],
    ].entries()) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_turns
          (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal,
           status, started_at, completed_at, payload_json)
        VALUES (${`opencode-${index}`}, 'thread', 'opencode-thread', 'opencode-root', 'opencode-attempt', ${index + 1},
          'completed', '2026-11-01T06:59:59.000Z', ${opening},
          ${JSON.stringify({ turnTokenUsage: { ...complete, models } })})
      `;
    }
    assert.deepStrictEqual(
      yield* readUsageOutputThroughput(
        { ...input, modelFilter: { include: [{ provider: "opencode", model: "vendor/model" }] } },
        new Map([["vendor/model", "renamed-model"]]),
      ),
      [{ provider: "opencode", model: "renamed-model", outputTokens: 100, durationMs: 1000 }],
    );
    assert.deepStrictEqual(
      yield* readUsageOutputThroughput(
        {
          ...input,
          modelFilter: { include: [{ model: "vendor/model" }, { model: "sonnet" }] },
        },
        new Map(),
      ),
      [
        { provider: "opencode", outputTokens: 100, durationMs: 1000 },
        { provider: "opencode", model: "vendor/model", outputTokens: 100, durationMs: 1000 },
      ],
    );
    assert.deepStrictEqual(
      yield* readUsageOutputThroughput(
        {
          ...input,
          modelFilter: { include: [{ provider: "codex", model: "slow" }] },
        },
        aliases,
      ),
      [{ provider: "codex", model: "slow-alias", outputTokens: 100, durationMs: 2000 }],
    );
    assert.deepStrictEqual(
      yield* readUsageOutputThroughput(
        {
          ...input,
          resolution: "hour",
          sinceTime: opening,
          untilTime: "2026-11-01T08:00:00.000Z",
        },
        aliases,
      ),
      [
        { provider: "claude", model: "custom-model", outputTokens: 100, durationMs: 1000 },
        { provider: "codex", outputTokens: 100, durationMs: 1000 },
        { provider: "codex", model: "fast", outputTokens: 100, durationMs: 500 },
        { provider: "codex", model: "purged", outputTokens: 100, durationMs: 1000 },
        { provider: "codex", model: "purged-from-event", outputTokens: 100, durationMs: 1000 },
        { provider: "opencode", outputTokens: 100, durationMs: 1000 },
        { provider: "opencode", model: "vendor/model", outputTokens: 100, durationMs: 1000 },
      ],
    );
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect(
  "matches Antigravity thinking-suffixed turns to scanned base models without collapsing suffixed usage models",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('ag-run', 'thread', 1, 'antigravity', 'completed', '2026-11-01T06:59:00.000Z', '{}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_run_attempts
          (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
        VALUES ('ag-attempt', 'thread', 'ag-run', 1, 'ag-root', 'antigravity', 'ag-thread', 'completed', '{}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, driver, provider_instance_id, status, updated_at, payload_json)
        VALUES ('ag-thread', 'thread', 'antigravity', 'antigravity', 'antigravity', 'idle', '2026-11-01T06:59:00.000Z', '{}')
      `;
      const complete = { usageStatus: "complete", outputTokens: 200 };
      const opening = "2026-11-01T07:00:00.000Z";
      for (const [index, [startedAt, model]] of [
        ["2026-11-01T06:59:58.000Z", "gemini-4-neon-high"],
        ["2026-11-01T06:59:59.000Z", "gemini-neon-low"],
        ["2026-11-01T06:59:59.000Z", "gemini-4-neon-max"],
        ["2026-11-01T06:59:57.000Z", "gemini-helium-high"],
        ["2026-11-01T06:59:58.000Z", "gemini-helium-minimal"],
        ["2026-11-01T06:59:56.000Z", "gemini-4-hydrogen-tiered-xhigh"],
        ["2026-11-01T06:59:57.000Z", "gemini-4-hydrogen-orchestrator"],
        ["2026-11-01T06:59:57.000Z", "gemini-pro-orchestrator-neon"],
        ["2026-11-01T06:59:55.000Z", "claude-opus-5-5-high"],
        ["2026-11-01T06:59:54.000Z", "claude-opus-5-5-low"],
        ["2026-11-01T06:59:59.000Z", "qwen-max"],
      ].entries()) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_turns
            (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal,
             status, started_at, completed_at, payload_json)
          VALUES (${`ag-turn-${index}`}, 'thread', 'ag-thread', 'ag-root', 'ag-attempt', ${index + 1},
            'completed', ${startedAt}, ${opening},
            ${JSON.stringify({ model, turnTokenUsage: { ...complete, models: [model] } })})
        `;
      }
      const day = UsageDay.make("2026-11-01");
      const input = { sinceDay: day, untilDay: day, timeZone: "UTC" };
      const scannedBuckets = [
        { provider: "antigravity", model: "gemini-4-neon" },
        { provider: "antigravity", model: "gemini-4-helium" },
        { provider: "antigravity", model: "gemini-4-hydrogen" },
        { provider: "antigravity", model: "claude-opus-5-5-high" },
        { provider: "antigravity", model: "qwen" },
      ];
      assert.deepStrictEqual(yield* readUsageOutputThroughput(input, new Map(), scannedBuckets), [
        {
          provider: "antigravity",
          model: "claude-opus-5-5-high",
          outputTokens: 200,
          durationMs: 5000,
        },
        {
          provider: "antigravity",
          model: "claude-opus-5-5-low",
          outputTokens: 200,
          durationMs: 6000,
        },
        {
          provider: "antigravity",
          model: "gemini-4-hydrogen-orchestrator",
          outputTokens: 200,
          durationMs: 3000,
        },
        {
          provider: "antigravity",
          model: "gemini-4-hydrogen",
          outputTokens: 200,
          durationMs: 4000,
        },
        { provider: "antigravity", model: "gemini-4-neon", outputTokens: 600, durationMs: 4000 },
        {
          provider: "antigravity",
          model: "gemini-4-helium",
          outputTokens: 400,
          durationMs: 5000,
        },
        {
          provider: "antigravity",
          model: "gemini-pro-orchestrator-neon",
          outputTokens: 200,
          durationMs: 3000,
        },
        { provider: "antigravity", model: "qwen-max", outputTokens: 200, durationMs: 1000 },
      ]);
      assert.deepStrictEqual(
        yield* readUsageOutputThroughput(
          {
            ...input,
            modelFilter: {
              include: [
                { provider: "antigravity", model: "gemini-4-neon" },
                { provider: "antigravity", model: "gemini-4-helium" },
              ],
            },
          },
          new Map(),
          [
            { provider: "antigravity", model: "gemini-4-neon" },
            { provider: "antigravity", model: "gemini-4-helium" },
          ],
        ),
        [
          { provider: "antigravity", model: "gemini-4-neon", outputTokens: 600, durationMs: 4000 },
          {
            provider: "antigravity",
            model: "gemini-4-helium",
            outputTokens: 400,
            durationMs: 5000,
          },
        ],
      );
      assert.deepStrictEqual(
        yield* readUsageOutputThroughput(
          {
            ...input,
            modelFilter: {
              exclude: [
                { provider: "antigravity", model: "gemini-4-neon" },
                { provider: "antigravity", model: "gemini-4-helium" },
              ],
            },
          },
          new Map(),
          [
            { provider: "antigravity", model: "gemini-4-hydrogen" },
            { provider: "antigravity", model: "claude-opus-5-5-high" },
          ],
        ),
        [
          {
            provider: "antigravity",
            model: "claude-opus-5-5-high",
            outputTokens: 200,
            durationMs: 5000,
          },
          {
            provider: "antigravity",
            model: "claude-opus-5-5-low",
            outputTokens: 200,
            durationMs: 6000,
          },
          {
            provider: "antigravity",
            model: "gemini-4-hydrogen-orchestrator",
            outputTokens: 200,
            durationMs: 3000,
          },
          {
            provider: "antigravity",
            model: "gemini-4-hydrogen",
            outputTokens: 200,
            durationMs: 4000,
          },
          {
            provider: "antigravity",
            model: "gemini-pro-orchestrator-neon",
            outputTokens: 200,
            durationMs: 3000,
          },
          { provider: "antigravity", model: "qwen-max", outputTokens: 200, durationMs: 1000 },
        ],
      );
      assert.deepStrictEqual(
        yield* readUsageOutputThroughput(
          input,
          new Map([
            ["gemini-4-neon", "neon-custom"],
            ["gemini-4-helium", "helium-custom"],
          ]),
          [
            { provider: "antigravity", model: "neon-custom" },
            { provider: "antigravity", model: "helium-custom" },
            { provider: "antigravity", model: "gemini-4-hydrogen" },
            { provider: "antigravity", model: "claude-opus-5-5-high" },
          ],
        ),
        [
          {
            provider: "antigravity",
            model: "claude-opus-5-5-high",
            outputTokens: 200,
            durationMs: 5000,
          },
          {
            provider: "antigravity",
            model: "claude-opus-5-5-low",
            outputTokens: 200,
            durationMs: 6000,
          },
          {
            provider: "antigravity",
            model: "gemini-4-hydrogen-orchestrator",
            outputTokens: 200,
            durationMs: 3000,
          },
          {
            provider: "antigravity",
            model: "gemini-4-hydrogen",
            outputTokens: 200,
            durationMs: 4000,
          },
          { provider: "antigravity", model: "neon-custom", outputTokens: 600, durationMs: 4000 },
          { provider: "antigravity", model: "helium-custom", outputTokens: 400, durationMs: 5000 },
          {
            provider: "antigravity",
            model: "gemini-pro-orchestrator-neon",
            outputTokens: 200,
            durationMs: 3000,
          },
          { provider: "antigravity", model: "qwen-max", outputTokens: 200, durationMs: 1000 },
        ],
      );
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);
