import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type { OtlpTraceRecord, TraceSink } from "@t3tools/shared/observability";
import * as BrowserTraceCollector from "../observability/BrowserTraceCollector.ts";
import * as TraceDiagnostics from "./TraceDiagnostics.ts";

function ns(ms: number): string {
  return String(BigInt(ms) * 1_000_000n);
}

function record(input: {
  readonly name: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly startMs: number;
  readonly durationMs: number;
  readonly exit?: { readonly _tag: "Success" | "Failure" | "Interrupted"; readonly cause?: string };
  readonly attributes?: Readonly<Record<string, unknown>>;
  readonly events?: ReadonlyArray<unknown>;
}) {
  return JSON.stringify({
    type: "effect-span",
    name: input.name,
    traceId: input.traceId,
    spanId: input.spanId,
    ...(input.parentSpanId === undefined ? {} : { parentSpanId: input.parentSpanId }),
    sampled: true,
    kind: "internal",
    startTimeUnixNano: ns(input.startMs),
    endTimeUnixNano: ns(input.startMs + input.durationMs),
    durationMs: input.durationMs,
    attributes: input.attributes ?? {},
    events: input.events ?? [],
    links: [],
    exit: input.exit ?? { _tag: "Success" },
  });
}

const traceFilePath = "/tmp/server.trace.ndjson";
const readAt = DateTime.makeUnsafe("2026-05-05T10:00:00.000Z");

function aggregateLines(lines: ReadonlyArray<string>) {
  const aggregator = TraceDiagnostics.makeTraceDiagnosticsAggregator();
  lines.forEach(aggregator.addLine);
  return aggregator.finish({
    traceFilePath,
    scannedFilePaths: TraceDiagnostics.toRotatedTracePaths(traceFilePath, 1),
    readAt,
  });
}

function readTraces(fileSystem: Partial<FileSystem.FileSystem>) {
  return TraceDiagnostics.readTraceDiagnostics({ traceFilePath, maxFiles: 1, readAt }).pipe(
    Effect.provide(TraceDiagnostics.layer.pipe(Layer.provide(FileSystem.layerNoop(fileSystem)))),
  );
}

describe("TraceDiagnostics", () => {
  it.effect("aggregates failures, slow spans, log levels, and parse errors", () =>
    Effect.sync(() => {
      const diagnostics = aggregateLines([
        record({
          name: "server.getConfig",
          traceId: "trace-a",
          spanId: "span-a",
          startMs: 1_000,
          durationMs: 50,
        }),
        "not-json",
        record({
          name: "orchestration.dispatch",
          traceId: "trace-b",
          spanId: "span-b",
          startMs: 2_000,
          durationMs: 1_500,
          exit: { _tag: "Failure", cause: "Provider crashed" },
          events: [
            {
              name: "provider failed",
              timeUnixNano: ns(3_400),
              attributes: { "effect.logLevel": "Error" },
            },
          ],
        }),
        record({
          name: "orchestration.dispatch",
          traceId: "trace-c",
          spanId: "span-c",
          startMs: 4_000,
          durationMs: 250,
          exit: { _tag: "Failure", cause: "Provider crashed" },
        }),
        record({
          name: "git.status",
          traceId: "trace-d",
          spanId: "span-d",
          startMs: 5_000,
          durationMs: 25,
          exit: { _tag: "Interrupted", cause: "Interrupted" },
          events: [
            {
              name: "status delayed",
              timeUnixNano: ns(5_010),
              attributes: { "effect.logLevel": "Warning" },
            },
          ],
        }),
      ]);

      assert.equal(diagnostics.recordCount, 4);
      assert.equal(DateTime.formatIso(diagnostics.readAt), "2026-05-05T10:00:00.000Z");
      assert.equal(
        Option.match(diagnostics.firstSpanAt, {
          onNone: () => null,
          onSome: DateTime.formatIso,
        }),
        "1970-01-01T00:00:01.000Z",
      );
      assert.equal(
        Option.match(diagnostics.lastSpanAt, {
          onNone: () => null,
          onSome: DateTime.formatIso,
        }),
        "1970-01-01T00:00:05.025Z",
      );
      assert.equal(diagnostics.parseErrorCount, 1);
      assert.equal(diagnostics.failureCount, 2);
      assert.equal(diagnostics.interruptionCount, 1);
      assert.equal(diagnostics.slowSpanCount, 1);
      assert.equal(diagnostics.logLevelCounts.Error, 1);
      assert.equal(diagnostics.logLevelCounts.Warning, 1);
      assert.equal(diagnostics.commonFailures[0]?.name, "orchestration.dispatch");
      assert.equal(diagnostics.commonFailures[0]?.count, 2);
      assert.equal(diagnostics.latestFailures[0]?.traceId, "trace-c");
      assert.equal(diagnostics.slowestSpans[0]?.traceId, "trace-b");
      assert.equal(diagnostics.latestWarningAndErrorLogs[0]?.message, "status delayed");
      assert.equal(diagnostics.topSpansByCount[0]?.name, "orchestration.dispatch");
    }),
  );

  it.effect("counts a cascaded failure once under its root cause", () =>
    Effect.sync(() => {
      const diagnostics = aggregateLines([
        record({
          name: "provider.call",
          traceId: "trace-cascade",
          spanId: "span-leaf",
          parentSpanId: "span-middle",
          startMs: 1_000,
          durationMs: 10,
          exit: {
            _tag: "Failure",
            cause: "TypeError: boom\n    at leaf (/repo/leaf.ts:1:1)",
          },
        }),
        record({
          name: "runner.run",
          traceId: "trace-cascade",
          spanId: "span-middle",
          parentSpanId: "span-root",
          startMs: 900,
          durationMs: 100,
          exit: {
            _tag: "Failure",
            cause: "TypeError: boom\n    at runner (/repo/runner.ts:2:2)",
          },
        }),
        record({
          name: "orchestration.dispatch",
          traceId: "trace-cascade",
          spanId: "span-root",
          startMs: 800,
          durationMs: 200,
          exit: {
            _tag: "Failure",
            cause: "TypeError: boom\n    at dispatch (/repo/dispatch.ts:3:3)",
          },
        }),
      ]);

      assert.equal(diagnostics.failureCount, 3);
      assert.equal(diagnostics.commonFailures.length, 1);
      assert.equal(diagnostics.commonFailures[0]?.name, "provider.call");
      assert.equal(diagnostics.commonFailures[0]?.cause, "TypeError: boom");
      assert.equal(diagnostics.commonFailures[0]?.count, 1);
      assert.deepEqual(
        diagnostics.latestFailures.map((failure) => failure.name),
        ["provider.call"],
      );
    }),
  );

  it.effect("keeps long-lived lifecycle spans out of the slow span list", () =>
    Effect.sync(() => {
      const longLived: ReadonlyArray<Parameters<typeof record>[0]> = [
        {
          name: "AcpAdapterV2.watchPromptInactivity",
          traceId: "trace-wait",
          spanId: "span-wait",
          startMs: 1_000,
          durationMs: 3_600_000,
          exit: { _tag: "Interrupted", cause: "Interrupted" },
        },
        {
          name: "desktop.app",
          traceId: "trace-app",
          spanId: "span-app",
          startMs: 2_000,
          durationMs: 1_800_000,
        },
        {
          name: "runBackendProcess",
          traceId: "trace-process",
          spanId: "span-process",
          startMs: 3_000,
          durationMs: 1_700_000,
        },
        {
          name: "desktop.backendProcess.awaitExit",
          traceId: "trace-exit",
          spanId: "span-exit",
          startMs: 4_000,
          durationMs: 1_600_000,
        },
        {
          name: "LoopbackTunnel.serve",
          traceId: "trace-tunnel",
          spanId: "span-tunnel",
          startMs: 5_000,
          durationMs: 1_500_000,
        },
        {
          name: "session/prompt",
          traceId: "trace-prompt",
          spanId: "span-prompt",
          startMs: 6_000,
          durationMs: 1_400_000,
        },
        {
          name: "ClaudeAdapterV2.prompt",
          traceId: "trace-adapter",
          spanId: "span-adapter",
          startMs: 7_000,
          durationMs: 1_300_000,
        },
        {
          name: "runtime.websocket",
          traceId: "trace-upgrade",
          spanId: "span-upgrade",
          startMs: 8_000,
          durationMs: 1_200_000,
          attributes: { "http.response.status_code": 101 },
        },
        {
          name: "ThreadManagementService.waitForThread",
          traceId: "trace-wait-thread",
          spanId: "span-wait-thread",
          startMs: 8_100,
          durationMs: 480_000,
        },
        {
          name: "OrchestratorMcpService.waitForThread",
          traceId: "trace-mcp-wait",
          spanId: "span-mcp-wait",
          startMs: 8_200,
          durationMs: 470_000,
        },
        {
          name: "WechatBridge.receive",
          traceId: "trace-wechat-receive",
          spanId: "span-wechat-receive",
          startMs: 8_300,
          durationMs: 20_000,
        },
        {
          name: "WechatClient.updates",
          traceId: "trace-wechat-updates",
          spanId: "span-wechat-updates",
          startMs: 8_400,
          durationMs: 19_000,
        },
        {
          name: "WechatClient.request",
          traceId: "trace-wechat-poll",
          spanId: "span-wechat-poll",
          startMs: 8_500,
          durationMs: 18_500,
          attributes: { "t3.trace.long_poll": true },
          exit: { _tag: "Failure", cause: "Poll failed" },
        },
        {
          name: "POST",
          traceId: "trace-wechat-http",
          spanId: "span-wechat-http",
          startMs: 8_600,
          durationMs: 18_000,
          attributes: { "url.path": "/ilink/bot/getupdates" },
        },
      ];
      const diagnostics = aggregateLines([
        ...longLived.map(record),
        record({
          name: "tool.exec",
          traceId: "trace-request",
          spanId: "span-request",
          startMs: 9_000,
          durationMs: 1_500,
        }),
        record({
          name: "WechatClient.request",
          traceId: "trace-wechat-send",
          spanId: "span-wechat-send",
          startMs: 9_100,
          durationMs: 1_400,
        }),
      ]);

      assert.equal(diagnostics.slowSpanCount, 2);
      assert.deepEqual(
        diagnostics.slowestSpans.map((span) => ({ name: span.name, traceId: span.traceId })),
        [
          { name: "tool.exec", traceId: "trace-request" },
          { name: "WechatClient.request", traceId: "trace-wechat-send" },
        ],
      );
      assert.equal(diagnostics.failureCount, 1);
      assert.equal(diagnostics.commonFailures.length, 1);
      assert.equal(diagnostics.commonFailures[0]?.name, "WechatClient.request");
      assert.equal(diagnostics.commonFailures[0]?.cause, "Poll failed");
      assert.equal(diagnostics.commonFailures[0]?.count, 1);
    }),
  );

  it.effect("streams rotated files into the same result as reading them whole", () =>
    Effect.gen(function* () {
      const files = new Map([
        [
          `${traceFilePath}.1`,
          [
            record({
              name: "server.getConfig",
              traceId: "trace-a",
              spanId: "span-a",
              startMs: 1_000,
              durationMs: 50,
            }),
            "not-json",
            record({
              name: "orchestration.dispatch",
              traceId: "trace-b",
              spanId: "span-b",
              startMs: 2_000,
              durationMs: 1_500,
              exit: { _tag: "Failure", cause: "Provider crashed: café 🔥" },
            }),
            "",
          ].join("\r\n"),
        ],
        [
          traceFilePath,
          [
            record({
              name: "git.status",
              traceId: "trace-c",
              spanId: "span-c",
              startMs: 3_000,
              durationMs: 25,
              exit: { _tag: "Interrupted", cause: "Interrupted" },
              events: [
                {
                  name: "status delayed ⏳",
                  timeUnixNano: ns(3_010),
                  attributes: { "effect.logLevel": "Warning" },
                },
              ],
            }),
            "",
            record({
              name: "orchestration.dispatch",
              traceId: "trace-d",
              spanId: "span-d",
              startMs: 4_000,
              durationMs: 250,
              exit: { _tag: "Failure", cause: "Provider crashed: café 🔥" },
            }),
          ].join("\n"),
        ],
      ]);
      const encoder = new TextEncoder();

      const diagnostics = yield* readTraces({
        stream: (path) =>
          Stream.fromIterable(
            Array.from(encoder.encode(files.get(path)), (byte) => Uint8Array.of(byte)),
          ),
      });

      assert.equal(diagnostics.recordCount, 4);
      assert.deepStrictEqual(
        diagnostics,
        aggregateLines([...files.values()].flatMap((text) => text.split(/\r?\n/))),
      );
    }),
  );
});

describe("BrowserTraceCollector", () => {
  it.effect("samples fast routine browser spans only when sampleRoutineSpans is enabled", () =>
    Effect.gen(function* () {
      const makeRecord = (name: string, durationMs: number): OtlpTraceRecord => ({
        type: "otlp-span",
        name,
        kind: "internal",
        traceId: "1".repeat(32),
        spanId: "1".repeat(14) + "01",
        sampled: true,
        startTimeUnixNano: ns(1_000),
        endTimeUnixNano: ns(1_000 + durationMs),
        durationMs,
        attributes: { "t3.trace.routine": true },
        resourceAttributes: {},
        scope: { attributes: {} },
        events: [],
        links: [],
        status: { code: "0" },
      });
      const records = [makeRecord("fast-routine", 2), makeRecord("slow-routine", 15)];

      const sampledNames: string[] = [];
      const sampledSink: TraceSink = {
        filePath: "unused",
        push: (entry) => sampledNames.push(entry.name),
        flush: Effect.void,
        flushSync: () => {},
        close: () => Effect.void,
      };
      yield* BrowserTraceCollector.make(sampledSink, { sampleRoutineSpans: true }).record(records);
      assert.deepStrictEqual(sampledNames, ["slow-routine"]);

      const unsampledNames: string[] = [];
      const unsampledSink: TraceSink = {
        ...sampledSink,
        push: (entry) => unsampledNames.push(entry.name),
      };
      yield* BrowserTraceCollector.make(unsampledSink).record(records);
      assert.deepStrictEqual(unsampledNames, ["fast-routine", "slow-routine"]);
    }),
  );
});
