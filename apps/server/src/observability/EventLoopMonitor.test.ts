import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import {
  classifyEventLoopPause,
  EventLoopMonitor,
  type EventLoopReadings,
  layerWith,
  makeLagTracker,
} from "./EventLoopMonitor.ts";
import * as Metrics from "./Metrics.ts";

const makeReadings = (overrides: Partial<EventLoopReadings> = {}): EventLoopReadings => ({
  delayMaxMs: 8_000,
  activeMs: 8_500,
  utilization: 0.9,
  usage: {
    userCPUTime: 7_000_000,
    systemCPUTime: 500_000,
    majorPageFault: 0,
    minorPageFault: 10,
    involuntaryContextSwitches: 5,
  },
  rssBytes: 256 * 1024 * 1024,
  heapUsedBytes: 128 * 1024 * 1024,
  elapsedMs: 30_000,
  wallClockSkewMs: 0,
  loadAverage: 1.5,
  cpuCount: 8,
  platform: "darwin",
  ...overrides,
});

const basePower = {
  source: "electron-main" as const,
  idle: "false" as const,
  idleSeconds: 0,
  locked: "false" as const,
  onBattery: "false" as const,
  lowPowerMode: "false" as const,
  thermalState: "nominal" as const,
  stale: false,
};

describe("makeLagTracker", () => {
  it("reports a stall that starts right after an on-demand sample", () => {
    const lag = makeLagTracker(1_000, 0);
    for (let now = 1_000; now <= 20_000; now += 1_000) lag.tick(now);
    // A connecting client samples, then the loop blocks until the scheduled sample runs.
    assert.strictEqual(lag.take(20_000), 0);
    assert.deepStrictEqual(lag.takeDetail(35_200), { lagMs: 14_200, endedAt: 35_200 });
    lag.tick(35_210);
    assert.deepStrictEqual(lag.takeDetail(36_000), { lagMs: 0, endedAt: undefined });
  });
});

describe("classifyEventLoopPause", () => {
  it("attributes short host suspend pauses (including idle sleep) as sleep via HostPowerMonitor", () => {
    expect(
      classifyEventLoopPause(makeReadings({ delayMaxMs: 15_000, activeMs: 15_500 }), true),
    ).toEqual({
      kind: "sleep",
      delayMaxMs: 15_000,
      attribution: "host_power_suspend",
    });
    expect(
      classifyEventLoopPause(makeReadings({ delayMaxMs: 19_000, activeMs: 500 }), true),
    ).toEqual({
      kind: "sleep",
      delayMaxMs: 19_000,
      attribution: "host_power_suspend",
    });
  });

  it("attributes low-CPU wall-clock jumps as sleep without suppressing high-CPU stalls", () => {
    expect(
      classifyEventLoopPause(
        makeReadings({
          delayMaxMs: 12_000,
          activeMs: 12_500,
          wallClockSkewMs: 11_500,
          usage: {
            userCPUTime: 100_000,
            systemCPUTime: 50_000,
            majorPageFault: 0,
            minorPageFault: 0,
            involuntaryContextSwitches: 0,
          },
        }),
      ),
    ).toEqual({
      kind: "sleep",
      delayMaxMs: 12_000,
      attribution: "wall_clock_skew",
    });

    expect(
      classifyEventLoopPause(
        makeReadings({
          delayMaxMs: 10_000,
          activeMs: 10_200,
          wallClockSkewMs: 2_500,
        }),
      ),
    ).toEqual({
      kind: "stall",
      delayMaxMs: 10_000,
    });
  });

  it("falls back to the macOS low-CPU heuristic for long suspends", () => {
    expect(
      classifyEventLoopPause(
        makeReadings({
          delayMaxMs: 150_000,
          activeMs: 150_500,
          wallClockSkewMs: 0,
          usage: {
            userCPUTime: 200_000,
            systemCPUTime: 100_000,
            majorPageFault: 5,
            minorPageFault: 0,
            involuntaryContextSwitches: 0,
          },
        }),
      ),
    ).toEqual({
      kind: "sleep",
      delayMaxMs: 150_000,
      attribution: "low_cpu_darwin_heuristic",
    });
  });
});

describe("EventLoopMonitor sleep attribution", () => {
  it.effect(
    "suppresses overlapping suspend pauses, skips idle-sleep delay gauges, and reports non-overlapping real stalls",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-event-loop-monitor-" });
        const logPath = path.join(dir, "event-loop-stalls.ndjson");

        yield* TestClock.setTime(1_700_000_000_000);
        const hostPower = yield* HostPowerMonitor.make();
        // T0 = 1_700_000_000_000, warmup completes at T0 + 30s.
        const t0 = 1_700_000_000_000;
        const idleSample = makeReadings({ delayMaxMs: 0, activeMs: 10 });
        let nextSample: EventLoopReadings = idleSample;

        const monitorLayer = layerWith(
          Effect.succeed(
            Effect.sync(() => {
              const current = nextSample;
              nextSample = idleSample;
              return current;
            }),
          ),
          { filePath: logPath, maxBytes: 64 * 1024 },
        ).pipe(Layer.provide(Layer.succeed(HostPowerMonitor.HostPowerMonitor, hostPower)));

        const context = yield* Layer.build(monitorLayer);
        const monitor = yield* Effect.service(EventLoopMonitor).pipe(Effect.provide(context));

        // Reset delay gauge baseline and complete warmup at T0 + 30s.
        yield* Metric.update(Metrics.serverEventLoopDelayMax, 123);
        yield* TestClock.adjust(Duration.seconds(30));

        // Suspend starts at T0 + 40s.
        yield* TestClock.adjust(Duration.seconds(10));
        yield* hostPower.report({
          ...basePower,
          suspended: true,
          updatedAt: yield* DateTime.now,
        });
        yield* Effect.yieldNow;

        // Sample runs at T0 + 59s BEFORE resume arrives (idle sleep: activeMs=500 < delayMaxMs=19000).
        yield* TestClock.adjust(Duration.seconds(19));
        nextSample = makeReadings({
          delayMaxMs: 19_000,
          activeMs: 500,
          stallStartedAtMs: t0 + 40_000,
          stallEndedAtMs: t0 + 59_000,
        });
        expect(yield* monitor.latestNoticeableStall).toBeUndefined();
        expect(yield* monitor.isUnderResourcePressure).toBe(false);
        expect((yield* Metric.value(Metrics.serverEventLoopDelayMax)).value).toBe(123);

        // Resume arrives at T0 + 59.5s.
        yield* TestClock.adjust(Duration.millis(500));
        yield* hostPower.report({
          ...basePower,
          suspended: false,
          updatedAt: yield* DateTime.now,
        });
        yield* Effect.yieldNow;

        // Real 7.2s stall starting 100ms after resume (T0 + 59.6s .. T0 + 67.6s -> reported interval
        // T0 + 60.4s .. T0 + 67.6s) must NOT overlap the ended suspend at T0 + 59.5s.
        yield* TestClock.adjust(Duration.millis(8_100));
        nextSample = makeReadings({
          delayMaxMs: 7_200,
          activeMs: 7_500,
          stallStartedAtMs: t0 + 60_400,
          stallEndedAtMs: t0 + 67_600,
        });
        expect(yield* monitor.latestNoticeableStall).toMatchObject({ durationMs: 7_200 });
        expect(yield* monitor.isUnderResourcePressure).toBe(true);
        expect((yield* Metric.value(Metrics.serverEventLoopDelayMax)).value).toBe(7_200);

        // Real 8s stall at T0 + 69s .. T0 + 77s must also be reported.
        yield* TestClock.adjust(Duration.millis(9_400));
        nextSample = makeReadings({
          delayMaxMs: 8_000,
          activeMs: 8_500,
          stallStartedAtMs: t0 + 69_000,
          stallEndedAtMs: t0 + 77_000,
        });
        expect(yield* monitor.latestNoticeableStall).toMatchObject({ durationMs: 8_000 });
        expect(yield* monitor.isUnderResourcePressure).toBe(true);
        expect((yield* Metric.value(Metrics.serverEventLoopDelayMax)).value).toBe(8_000);

        // Brief suspend at T0 + 93s .. T0 + 94s does NOT overlap real 7s stall at T0 + 82s .. T0 + 89s.
        yield* TestClock.adjust(Duration.seconds(16));
        yield* hostPower.report({
          ...basePower,
          suspended: true,
          updatedAt: yield* DateTime.now,
        });
        yield* TestClock.adjust(Duration.seconds(1));
        yield* hostPower.report({
          ...basePower,
          suspended: false,
          updatedAt: yield* DateTime.now,
        });
        yield* Effect.yieldNow;
        nextSample = makeReadings({
          delayMaxMs: 7_000,
          activeMs: 7_500,
          stallStartedAtMs: t0 + 82_000,
          stallEndedAtMs: t0 + 89_000,
        });
        expect(yield* monitor.latestNoticeableStall).toMatchObject({ durationMs: 7_000 });

        // Stale suspended snapshot closes any open suspend interval so later real stalls are reported.
        yield* TestClock.adjust(Duration.seconds(2));
        yield* hostPower.report({
          ...basePower,
          suspended: true,
          stale: false,
          updatedAt: yield* DateTime.now,
        });
        yield* TestClock.adjust(Duration.seconds(1));
        yield* hostPower.report({
          ...basePower,
          suspended: true,
          stale: true,
          updatedAt: yield* DateTime.now,
        });
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.seconds(11));
        nextSample = makeReadings({
          delayMaxMs: 6_000,
          activeMs: 6_400,
          stallStartedAtMs: t0 + 102_000,
          stallEndedAtMs: t0 + 108_000,
        });
        expect(yield* monitor.latestNoticeableStall).toMatchObject({ durationMs: 6_000 });

        const logContent = yield* fs.readFileString(logPath);
        const lines = logContent
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(lines.map((entry: { delayMaxMs: number }) => entry.delayMaxMs)).toEqual([
          7_200, 8_000, 7_000, 6_000,
        ]);
        expect(lines[1]).toMatchObject({
          delayMaxMs: 8_000,
          stallStartedAt: DateTime.formatIso(DateTime.makeUnsafe(t0 + 69_000)),
          stallEndedAt: DateTime.formatIso(DateTime.makeUnsafe(t0 + 77_000)),
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
