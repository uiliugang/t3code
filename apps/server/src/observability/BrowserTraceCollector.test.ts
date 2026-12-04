import { assert, it } from "@effect/vitest";
import type { OtlpTraceRecord, TraceRecord } from "@t3tools/shared/observability";
import * as Effect from "effect/Effect";
import { describe } from "vite-plus/test";

import * as BrowserTraceCollector from "./BrowserTraceCollector.ts";

const makeRecord = (name: string, overrides: Partial<OtlpTraceRecord> = {}): OtlpTraceRecord => ({
  type: "otlp-span",
  name,
  traceId: `trace-${name}`,
  spanId: "0123456789abcdef",
  sampled: true,
  kind: "internal",
  startTimeUnixNano: "1000000",
  endTimeUnixNano: "2000000",
  durationMs: 1,
  attributes: { "t3.trace.routine": true },
  events: [],
  links: [],
  status: { code: "0" },
  resourceAttributes: {},
  scope: { attributes: {} },
  ...overrides,
});

const collect = (sampleRoutineSpans: boolean, records: ReadonlyArray<TraceRecord>) =>
  Effect.gen(function* () {
    const names: Array<string> = [];
    const collector = BrowserTraceCollector.make({
      sampleRoutineSpans,
      sink: {
        filePath: "unused",
        push: (record) => names.push(record.name),
        flush: Effect.void,
        flushSync: () => {},
        close: () => Effect.void,
      },
    });
    yield* collector.record(records);
    return names;
  });

describe("BrowserTraceCollector", () => {
  const records = [
    makeRecord("fast"),
    makeRecord("slow", { durationMs: 10 }),
    makeRecord("failed", { status: { code: "2" } }),
    makeRecord("non-routine", { attributes: {} }),
    makeRecord("logged", {
      events: [{ name: "diagnostic", timeUnixNano: "1500000", attributes: {} }],
    }),
  ];

  it.effect("drops only fast successful routine records when sampling is enabled", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* collect(true, records), ["slow", "failed", "non-routine", "logged"]);
    }),
  );

  it.effect("keeps every record when sampling is disabled", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* collect(false, records), [
        "fast",
        "slow",
        "failed",
        "non-routine",
        "logged",
      ]);
    }),
  );
});
