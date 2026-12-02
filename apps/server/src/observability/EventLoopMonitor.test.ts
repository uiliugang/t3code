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
  platform: "darwin",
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

  it("treats a multi-minute low-CPU macOS sleep as suspension, not a stall", () => {
    // Woke from a two-minute sleep: delay and active time both jumped, but almost no CPU ran.
    const slept: EventLoopMonitor.EventLoopReadings = {
      ...stalled,
      delayMaxNs: ms(121_000),
      activeMs: 120_000,
      usage: {
        ...stalled.usage,
        userCPUTime: 84_000,
        systemCPUTime: 110_000,
        majorPageFault: 0,
      },
    };
    assert.isTrue(EventLoopMonitor.isSuspectedSystemSleep(slept, 120_000));
    assert.isUndefined(EventLoopMonitor.stallMs(slept));
  });

  it("reports a 35-second App Nap-sized gap because it is not long enough to prove sleep", () => {
    // App Nap can pause the loop for tens of seconds, but a real synchronous block looks the same.
    // Below the suspension threshold the stall is reported instead of silently discarded.
    const appNap: EventLoopMonitor.EventLoopReadings = {
      ...stalled,
      delayMaxNs: ms(36_000),
      activeMs: 36_000,
      usage: {
        ...stalled.usage,
        userCPUTime: 429_000,
        systemCPUTime: 213_000,
        majorPageFault: 2,
      },
    };
    assert.isFalse(EventLoopMonitor.isSuspectedSystemSleep(appNap, 35_000));
    assert.strictEqual(EventLoopMonitor.stallMs(appNap), 35_000);
  });

  it("does not mistake a real low-CPU synchronous block for suspension", () => {
    // A blocking execFileSync, a slow fsyncSync or a lock wait burns almost no CPU and faults no
    // pages, but the user felt it. Only gaps near a whole sample interval count as sleep.
    const blocking: EventLoopMonitor.EventLoopReadings = {
      ...stalled,
      delayMaxNs: ms(9_000),
      activeMs: 9_000,
      usage: {
        ...stalled.usage,
        userCPUTime: 20_000,
        systemCPUTime: 15_000,
        majorPageFault: 0,
      },
    };
    assert.isFalse(EventLoopMonitor.isSuspectedSystemSleep(blocking, 8_000));
    assert.strictEqual(EventLoopMonitor.stallMs(blocking), 8_000);
  });

  it("reports a real 32-second macOS block instead of discarding it as sleep", () => {
    // A synchronous wait blocks the loop with almost no CPU and no page faults. It is below the
    // suspension threshold, so it must be logged rather than filtered as sleep.
    const syncBlock: EventLoopMonitor.EventLoopReadings = {
      ...stalled,
      delayMaxNs: ms(33_403),
      activeMs: 32_505,
      elapsedMs: 33_403,
      usage: {
        ...stalled.usage,
        userCPUTime: 1_917,
        systemCPUTime: 0,
        majorPageFault: 0,
      },
    };
    assert.isFalse(EventLoopMonitor.isSuspectedSystemSleep(syncBlock, 32_403));
    assert.strictEqual(EventLoopMonitor.stallMs(syncBlock), 32_403);
  });

  it("reports a low-CPU long stall on platforms without macOS sleep detection", () => {
    const linuxStall: EventLoopMonitor.EventLoopReadings = {
      ...stalled,
      platform: "linux",
      delayMaxNs: ms(41_000),
      activeMs: 41_000,
      usage: {
        ...stalled.usage,
        userCPUTime: 20_000,
        systemCPUTime: 15_000,
        majorPageFault: 0,
      },
    };
    assert.isFalse(EventLoopMonitor.isSuspectedSystemSleep(linuxStall, 40_000));
    assert.strictEqual(EventLoopMonitor.stallMs(linuxStall), 40_000);
  });

  it("still reports real high-CPU stalls that page", () => {
    const blocked: EventLoopMonitor.EventLoopReadings = {
      ...stalled,
      delayMaxNs: ms(9_500),
      activeMs: 9_500,
      usage: {
        ...stalled.usage,
        userCPUTime: 4_350_000,
        systemCPUTime: 3_359_000,
        majorPageFault: 81,
      },
    };
    assert.isFalse(EventLoopMonitor.isSuspectedSystemSleep(blocked, 8_500));
    assert.strictEqual(EventLoopMonitor.stallMs(blocked), 8_500);

    // A long, paging stall stays reported too, not filtered as sleep.
    const longBlocked: EventLoopMonitor.EventLoopReadings = {
      ...stalled,
      delayMaxNs: ms(45_000),
      activeMs: 45_000,
      usage: {
        ...stalled.usage,
        userCPUTime: 4_350_000,
        systemCPUTime: 3_359_000,
        majorPageFault: 81,
      },
    };
    assert.isFalse(EventLoopMonitor.isSuspectedSystemSleep(longBlocked, 44_000));
    assert.strictEqual(EventLoopMonitor.stallMs(longBlocked), 44_000);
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
