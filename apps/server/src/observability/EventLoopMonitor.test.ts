import { assert, describe, it } from "@effect/vitest";

import * as EventLoopMonitor from "./EventLoopMonitor.ts";

const ms = (value: number) => value * 1e6;

// Node reports a stall of S as a gap of up to S + 1 s, the histogram resolution.
const stalled: EventLoopMonitor.EventLoopReadings = {
  delayMaxNs: ms(5_950),
  activeMs: 6_200,
  utilization: 0.176,
  usage: {
    userCPUTime: 310_400,
    systemCPUTime: 95_600,
    majorPageFault: 8_412,
    minorPageFault: 20_031,
    involuntaryContextSwitches: 57,
  },
  rssBytes: 1536 * 1024 * 1024,
  heapUsedBytes: 512 * 1024 * 1024,
  elapsedMs: 30_000,
  loadAverage: 219.43,
  cpuCount: 18,
};

describe("EventLoopMonitor", () => {
  it("ignores delay the loop spent idle, such as a system sleep", () => {
    const asleep: EventLoopMonitor.EventLoopReadings = {
      ...stalled,
      delayMaxNs: ms(600_000),
      activeMs: 900,
    };
    assert.isUndefined(EventLoopMonitor.stallMs(asleep));
    assert.strictEqual(EventLoopMonitor.stallMs({ ...asleep, activeMs: 600_000 }), 599_000);
  });

  it("flags server memory pressure based on RSS share of host RAM or heap ceiling", () => {
    const gib = 1024 ** 3;
    assert.isFalse(
      EventLoopMonitor.isServerMemoryUnderPressure({
        rssBytes: 512 * 1024 ** 2,
        heapUsedBytes: 256 * 1024 ** 2,
        totalMemoryBytes: 18 * gib,
      }),
    );
    assert.isTrue(
      EventLoopMonitor.isServerMemoryUnderPressure({
        rssBytes: Math.ceil(18 * gib * EventLoopMonitor.SERVER_RSS_PRESSURE_TOTAL_MEMORY_RATIO),
        heapUsedBytes: 256 * 1024 ** 2,
        totalMemoryBytes: 18 * gib,
      }),
    );
    assert.isTrue(
      EventLoopMonitor.isServerMemoryUnderPressure({
        rssBytes: EventLoopMonitor.SERVER_RSS_PRESSURE_MIN_BYTES,
        heapUsedBytes: 256 * 1024 ** 2,
        totalMemoryBytes: 4 * gib,
      }),
    );
    assert.isTrue(
      EventLoopMonitor.isServerMemoryUnderPressure({
        rssBytes: 512 * 1024 ** 2,
        heapUsedBytes: EventLoopMonitor.SERVER_HEAP_PRESSURE_BYTES,
        totalMemoryBytes: 32 * gib,
      }),
    );
  });
});
