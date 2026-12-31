import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import type { OtlpTraceRecord, TraceRecord, TraceSink } from "@t3tools/shared/observability";
import { routineSpan } from "@t3tools/shared/routineSpan";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ResourceAttribution from "../resourceTelemetry/ResourceAttribution.ts";
import * as BrowserTraceCollector from "./BrowserTraceCollector.ts";
import * as Observability from "./Observability.ts";

const span = (overrides: Partial<OtlpTraceRecord>): OtlpTraceRecord => ({
  type: "otlp-span",
  name: "EnvironmentRegistry.getEntry",
  kind: "internal",
  traceId: "0af7651916cd43dd8448eb211c80319c",
  spanId: "b7ad6b7169203331",
  sampled: true,
  startTimeUnixNano: "1000000",
  endTimeUnixNano: "1100000",
  durationMs: 0.1,
  attributes: routineSpan,
  events: [],
  links: [],
  resourceAttributes: {},
  scope: { attributes: {} },
  status: { code: "0" },
  ...overrides,
});

const collect = (records: ReadonlyArray<TraceRecord>, sampleRoutineSpans: boolean) =>
  Effect.gen(function* () {
    const written: Array<string> = [];
    const sink: TraceSink = {
      filePath: "unused",
      push: (record) => written.push(record.spanId),
      flush: Effect.void,
      flushSync: () => {},
      close: () => Effect.void,
    };
    yield* BrowserTraceCollector.make(sink, { sampleRoutineSpans }).record(records);
    return written;
  });

it.effect("samples fast successful routine client spans like local routine spans", () =>
  Effect.gen(function* () {
    const records = [
      span({ spanId: "routine-fast" }),
      span({ spanId: "routine-sampled00" }),
      span({ spanId: "not-routine", attributes: {} }),
      span({ spanId: "slow", durationMs: 25 }),
      span({ spanId: "failed", status: { code: "2", message: "boom" } }),
      span({
        spanId: "interrupted",
        attributes: { ...routineSpan, "effect.fiber.interrupted": true },
      }),
      span({
        spanId: "with-event",
        events: [{ name: "log", timeUnixNano: "1050000", attributes: {} }],
      }),
    ];

    expect(yield* collect(records, true)).toEqual([
      "routine-sampled00",
      "not-routine",
      "slow",
      "failed",
      "interrupted",
      "with-event",
    ]);
    expect(yield* collect(records, false)).toHaveLength(records.length);
  }),
);

it.effect("normalizes browser spans with a default service.name and canonical exit", () =>
  Effect.gen(function* () {
    const written: Array<TraceRecord> = [];
    const sink: TraceSink = {
      filePath: "unused",
      push: (record) => written.push(record),
      flush: Effect.void,
      flushSync: () => {},
      close: () => Effect.void,
    };
    const input: Array<OtlpTraceRecord> = [
      span({ spanId: "default-service", status: { code: "0" } }),
      span({
        spanId: "resource-service",
        resourceAttributes: { "service.name": "  t3code-electron  " },
        status: { code: "2", message: "  boom  " },
      }),
      span({
        spanId: "done-stream",
        status: {
          code: "2",
          message: '{"~effect/Cause/Done":"~effect/Cause/Done","_tag":"Done"}',
        },
      }),
    ];

    yield* BrowserTraceCollector.make(sink).record(input);

    assert.equal(written.length, 3);
    const [defaultService, resourceService, doneStream] = written;
    assert.equal(defaultService?.type, "otlp-span");
    assert.equal(
      defaultService?.type === "otlp-span" ? defaultService["service.name"] : null,
      "t3code-web",
    );
    assert.deepStrictEqual(defaultService?.type === "otlp-span" ? defaultService.exit : null, {
      _tag: "Success",
    });
    assert.equal(
      resourceService?.type === "otlp-span" ? resourceService["service.name"] : null,
      "t3code-electron",
    );
    assert.deepStrictEqual(resourceService?.type === "otlp-span" ? resourceService.exit : null, {
      _tag: "Failure",
      cause: "boom",
    });
    assert.deepStrictEqual(doneStream?.type === "otlp-span" ? doneStream.exit : null, {
      _tag: "Success",
    });
    assert.isUndefined(input[0]?.["service.name"]);
    assert.isUndefined(input[0]?.exit);
  }),
);

it.effect("keeps browser spans out of server.trace.ndjson", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-client-trace-split-" });
      const derivedPaths = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
      const observabilityLayer = Observability.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(process.cwd(), baseDir),
            ResourceAttribution.layer,
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("unexpected export")),
            ),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const collector = yield* BrowserTraceCollector.BrowserTraceCollector;
        yield* collector.record([
          span({
            spanId: "browser-only",
            attributes: {},
            resourceAttributes: { "service.name": "t3code-web" },
          }),
        ]);
      }).pipe(Effect.provide(observabilityLayer));

      const clientTrace = yield* fs
        .readFileString(derivedPaths.clientTracePath)
        .pipe(Effect.orElseSucceed(() => ""));
      const serverTrace = yield* fs
        .readFileString(derivedPaths.serverTracePath)
        .pipe(Effect.orElseSucceed(() => ""));

      const clientRecords = clientTrace
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.equal(clientRecords.length, 1);
      assert.equal(clientRecords[0]?.spanId, "browser-only");
      assert.equal(clientRecords[0]?.type, "otlp-span");
      assert.equal(clientRecords[0]?.["service.name"], "t3code-web");
      assert.deepStrictEqual(clientRecords[0]?.exit, { _tag: "Success" });
      assert.notInclude(serverTrace, '"otlp-span"');
      assert.notInclude(serverTrace, "browser-only");
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);
