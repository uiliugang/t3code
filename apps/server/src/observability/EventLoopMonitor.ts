import * as NodeOS from "node:os";
import * as NodePerfHooks from "node:perf_hooks";

import type { HostPowerSnapshot, ServerEventLoopStall } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { makeAsyncRotatingFileSink } from "@t3tools/shared/logging";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerConfig from "../config.ts";
import * as Metrics from "./Metrics.ts";

// Lag is measured against this timer, so a stall can be undercounted by up to LAG_TIMER_MS.
const LAG_TIMER_MS = 1000;
const STALL_THRESHOLD_MS = 2000;
const SAMPLE_INTERVAL = "30 seconds";
const STALL_LOG_MAX_BYTES = 256 * 1024;
// Long enough that users felt it. Shorter stalls stay in the log only.
const NOTICEABLE_STALL_MS = 5000;
// A suspended process shows almost no CPU and faults no pages, but so can a long synchronous block.
// Node's sleep and delay clocks advance together, so only a gap longer than any plausible blocking
// call is treated as suspension; 30–120 s freezes stay reported.
const SUSPECTED_SYSTEM_SLEEP_MIN_DELAY_MS = 120_000;
// Clients show what they get, so an old stall must not explain a new drop.
const NOTICEABLE_STALL_MAX_AGE_MS = 5 * 60_000;
const SERVER_RSS_PRESSURE_MIN_BYTES = 1.5 * 1024 ** 3;
const SERVER_RSS_PRESSURE_TOTAL_MEMORY_RATIO = 0.2;
const SERVER_HEAP_PRESSURE_BYTES = 1.5 * 1024 ** 3;

function isServerMemoryUnderPressure(input: {
  readonly rssBytes: number;
  readonly heapUsedBytes: number;
  readonly totalMemoryBytes: number;
}): boolean {
  const rssLimit = Math.max(
    SERVER_RSS_PRESSURE_MIN_BYTES,
    Math.round(input.totalMemoryBytes * SERVER_RSS_PRESSURE_TOTAL_MEMORY_RATIO),
  );
  return input.rssBytes >= rssLimit || input.heapUsedBytes >= SERVER_HEAP_PRESSURE_BYTES;
}

export class EventLoopMonitor extends Context.Reference<{
  /**
   * The latest stall of 5 s or more, if seen in the last 5 minutes. It samples
   * first, so a stall that ended just before a client reconnected is included.
   */
  readonly latestNoticeableStall: Effect.Effect<ServerEventLoopStall | undefined>;
  /**
   * Non-sampling check for whether the server is currently experiencing a recent severe event-loop
   * stall or elevated memory pressure, used to pause non-essential background host maintenance.
   */
  readonly isUnderResourcePressure: Effect.Effect<boolean>;
}>("t3/observability/EventLoopMonitor", {
  defaultValue: () => ({
    latestNoticeableStall: Effect.undefined,
    isUnderResourcePressure: Effect.succeed(false),
  }),
}) {}

/** Delay and active time in ms, CPU in µs. */
export interface EventLoopReadings {
  readonly delayMaxMs: number;
  readonly activeMs: number;
  readonly utilization: number;
  readonly usage: Pick<
    NodeJS.ResourceUsage,
    | "userCPUTime"
    | "systemCPUTime"
    | "majorPageFault"
    | "minorPageFault"
    | "involuntaryContextSwitches"
  >;
  readonly rssBytes: number;
  readonly heapUsedBytes: number;
  /** Wall time the readings cover. */
  readonly elapsedMs: number;
  /** Positive gap between wall-clock and monotonic elapsed time (indicates OS suspend or jump). */
  readonly wallClockSkewMs?: number;
  /** Epoch millis when the worst lag interval in this window started and ended, when known. */
  readonly stallStartedAtMs?: number;
  readonly stallEndedAtMs?: number;
  /** One-minute load average, undefined on Windows. */
  readonly loadAverage: number | undefined;
  readonly cpuCount: number;
  /** Platform that produced the readings; `process.resourceUsage().majorPageFault` is 0 on Windows. */
  readonly platform: NodeJS.Platform;
}

export type EventLoopSleepAttribution =
  | "host_power_suspend"
  | "wall_clock_skew"
  | "low_cpu_darwin_heuristic";

export type EventLoopPauseClassification =
  | { readonly kind: "none" }
  | {
      readonly kind: "sleep";
      readonly delayMaxMs: number;
      readonly attribution: EventLoopSleepAttribution;
    }
  | {
      readonly kind: "stall";
      readonly delayMaxMs: number;
    };

/**
 * Largest lateness of a fixed timer, with the pending gap included at each take. Node's
 * `monitorEventLoopDelay` drops the first gap after every reset, so a stall spanning a sample,
 * including one a connecting client triggers, never showed in it.
 */
export const makeLagTracker = (timerMs: number, startedAt: number) => {
  let previousAt = startedAt;
  let maxLagMs = 0;
  let maxLagEndedAt: number | undefined;
  const tick = (now: number) => {
    const lagMs = now - previousAt - timerMs;
    if (lagMs > maxLagMs) {
      maxLagMs = lagMs;
      maxLagEndedAt = now;
    }
    previousAt = now;
  };
  const takeDetail = (now: number) => {
    tick(now);
    const lagMs = maxLagMs;
    const endedAt = maxLagEndedAt;
    maxLagMs = 0;
    maxLagEndedAt = undefined;
    return { lagMs, endedAt };
  };
  return {
    tick,
    takeDetail,
    take: (now: number) => takeDetail(now).lagMs,
  };
};

const makeNodeSampler = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const lag = makeLagTracker(LAG_TIMER_MS, NodePerfHooks.performance.now());
  yield* Effect.sync(() => lag.tick(NodePerfHooks.performance.now())).pipe(
    Effect.repeat(Schedule.spaced(`${LAG_TIMER_MS} millis`)),
    Effect.forkScoped,
  );
  let elu = NodePerfHooks.performance.eventLoopUtilization();
  let usage = process.resourceUsage();
  let sampledAt = NodePerfHooks.performance.now();
  let sampledWallAt = yield* Clock.currentTimeMillis;

  return Effect.gen(function* () {
    const nextElu = NodePerfHooks.performance.eventLoopUtilization();
    const nextUsage = process.resourceUsage();
    const nextSampledAt = NodePerfHooks.performance.now();
    const nextWallAt = yield* Clock.currentTimeMillis;
    const memory = process.memoryUsage();
    const loop = NodePerfHooks.performance.eventLoopUtilization(nextElu, elu);
    const lagDetail = lag.takeDetail(nextSampledAt);
    const delayMaxMs = Math.round(lagDetail.lagMs);
    const monoElapsedMs = nextSampledAt - sampledAt;
    const wallElapsedMs = nextWallAt - sampledWallAt;
    const wallClockSkewMs = Math.max(0, Math.round(wallElapsedMs - monoElapsedMs));
    const stallEndedAtMs =
      lagDetail.endedAt !== undefined && delayMaxMs > 0
        ? Math.round(nextWallAt - Math.max(0, nextSampledAt - lagDetail.endedAt))
        : undefined;
    const stallStartedAtMs = stallEndedAtMs !== undefined ? stallEndedAtMs - delayMaxMs : undefined;
    const readings: EventLoopReadings = {
      delayMaxMs,
      activeMs: loop.active,
      utilization: loop.utilization,
      usage: {
        userCPUTime: nextUsage.userCPUTime - usage.userCPUTime,
        systemCPUTime: nextUsage.systemCPUTime - usage.systemCPUTime,
        majorPageFault: nextUsage.majorPageFault - usage.majorPageFault,
        minorPageFault: nextUsage.minorPageFault - usage.minorPageFault,
        involuntaryContextSwitches:
          nextUsage.involuntaryContextSwitches - usage.involuntaryContextSwitches,
      },
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      elapsedMs: monoElapsedMs,
      wallClockSkewMs,
      ...(stallStartedAtMs !== undefined ? { stallStartedAtMs } : {}),
      ...(stallEndedAtMs !== undefined ? { stallEndedAtMs } : {}),
      // Windows has no load average and reports 0, which a running process never sees elsewhere.
      loadAverage: NodeOS.loadavg()[0] || undefined,
      cpuCount: NodeOS.availableParallelism(),
      platform,
    };
    elu = nextElu;
    usage = nextUsage;
    sampledAt = nextSampledAt;
    sampledWallAt = nextWallAt;
    return readings;
  });
});

/**
 * macOS sleep and App Nap inflate both the delay and the active time, so those readings can
 * look like multi-minute stalls. Real work over that span burns CPU, and real paging shows up
 * in major page faults; near-zero of both means the process was suspended, not blocked.
 */
const isSuspectedSystemSleep = (readings: EventLoopReadings, delayMs: number): boolean => {
  if (delayMs < SUSPECTED_SYSTEM_SLEEP_MIN_DELAY_MS) return false;
  const cpuMs = (readings.usage.userCPUTime + readings.usage.systemCPUTime) / 1000;
  // Only macOS sleep and App Nap are recovered here, and only there does `majorPageFault`
  // distinguish suspension from a real low-CPU stall. Elsewhere report the stall instead of
  // guessing sleep from a reading the OS may not populate.
  const pageFaultsPointToSleep =
    readings.platform === "darwin" && readings.usage.majorPageFault < 50;
  return cpuMs / delayMs < 0.08 && pageFaultsPointToSleep;
};

export const classifyEventLoopPause = (
  readings: EventLoopReadings,
  sawHostSuspend = false,
): EventLoopPauseClassification => {
  const { delayMaxMs, activeMs } = readings;
  if (delayMaxMs <= STALL_THRESHOLD_MS) return { kind: "none" };
  if (sawHostSuspend) {
    return { kind: "sleep", delayMaxMs, attribution: "host_power_suspend" };
  }
  const cpuMs = (readings.usage.userCPUTime + readings.usage.systemCPUTime) / 1000;
  if ((readings.wallClockSkewMs ?? 0) >= STALL_THRESHOLD_MS && cpuMs / delayMaxMs < 0.25) {
    return { kind: "sleep", delayMaxMs, attribution: "wall_clock_skew" };
  }
  // libuv clocks run during macOS/Windows sleep; idle poll time distinguishes it from stalls.
  if (activeMs < delayMaxMs) return { kind: "none" };
  if (isSuspectedSystemSleep(readings, delayMaxMs)) {
    return { kind: "sleep", delayMaxMs, attribution: "low_cpu_darwin_heuristic" };
  }
  return { kind: "stall", delayMaxMs };
};

// Untraced: it runs inside every 30-second tick, which already has the monitor's own span.
const recordGauges = Effect.fnUntraced(function* (
  readings: EventLoopReadings,
  recordDelayMax: boolean,
) {
  const cpuMs = (readings.usage.userCPUTime + readings.usage.systemCPUTime) / 1000;
  yield* Metric.update(Metrics.serverResidentBytes, readings.rssBytes);
  yield* Metric.update(Metrics.serverHeapUsedBytes, readings.heapUsedBytes);
  yield* Metric.update(Metrics.serverEventLoopUtilization, readings.utilization);
  if (recordDelayMax) {
    yield* Metric.update(Metrics.serverEventLoopDelayMax, readings.delayMaxMs);
  }
  if (readings.elapsedMs > 0) {
    yield* Metric.update(Metrics.serverCpuUtilization, cpuMs / readings.elapsedMs);
  }
});

const encodeStallLine = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export interface StallLogOptions {
  readonly filePath: string;
  readonly maxBytes: number;
}

interface HostSuspendInterval {
  readonly startMs: number;
  readonly endMs: number | null;
}

const SUSPEND_INTERVAL_RETENTION_MS = NOTICEABLE_STALL_MAX_AGE_MS;

function recordHostPowerTransition(
  intervals: ReadonlyArray<HostSuspendInterval>,
  snapshot: HostPowerSnapshot,
): ReadonlyArray<HostSuspendInterval> {
  const atMs = DateTime.toEpochMillis(snapshot.updatedAt);
  const activeSuspend = snapshot.suspended && !snapshot.stale;
  const pruned = intervals.filter(
    (interval) => interval.endMs === null || atMs - interval.endMs <= SUSPEND_INTERVAL_RETENTION_MS,
  );
  const last = pruned.at(-1);
  if (activeSuspend) {
    if (last !== undefined && last.endMs === null) return pruned;
    return [...pruned, { startMs: atMs, endMs: null }];
  }
  if (last === undefined || last.endMs !== null) return pruned;
  return [...pruned.slice(0, -1), { startMs: last.startMs, endMs: Math.max(last.startMs, atMs) }];
}

function overlapsHostSuspend(
  intervals: ReadonlyArray<HostSuspendInterval>,
  rangeStartMs: number,
  rangeEndMs: number,
): boolean {
  return intervals.some((interval) => {
    if (interval.endMs === null) {
      return interval.startMs <= rangeEndMs;
    }
    if (interval.startMs === interval.endMs) {
      return interval.startMs >= rangeStartMs && interval.startMs <= rangeEndMs;
    }
    return interval.startMs < rangeEndMs && interval.endMs > rangeStartMs;
  });
}

export const layerWith = (
  makeSampler: Effect.Effect<Effect.Effect<EventLoopReadings>, never, Scope.Scope>,
  stallLog: StallLogOptions,
) =>
  Layer.effect(
    EventLoopMonitor,
    Effect.gen(function* () {
      const sample = yield* makeSampler;
      const hostPower = yield* Effect.serviceOption(HostPowerMonitor.HostPowerMonitor);
      // Clients sample on connect as well as the timer, and the sampler resets shared state.
      const sampling = yield* Semaphore.make(1);
      const warmedUp = yield* Ref.make(false);
      const latestMemoryPressure = yield* Ref.make(false);
      const suspendIntervalsRef = yield* Ref.make<ReadonlyArray<HostSuspendInterval>>([]);
      const lastSampleWallMsRef = yield* Ref.make(yield* Clock.currentTimeMillis);
      const observePowerSnapshot = (snapshot: HostPowerSnapshot) =>
        Ref.update(suspendIntervalsRef, (intervals) =>
          recordHostPowerTransition(intervals, snapshot),
        );
      if (Option.isSome(hostPower)) {
        yield* observePowerSnapshot(yield* hostPower.value.snapshot);
        yield* hostPower.value.streamChanges.pipe(
          Stream.runForEach(observePowerSnapshot),
          Effect.forkScoped,
        );
      }
      const latestNoticeableStall = yield* Ref.make<
        { readonly stall: ServerEventLoopStall; readonly detectedAtMs: number } | undefined
      >(undefined);
      const stallSink = yield* makeAsyncRotatingFileSink({
        filePath: stallLog.filePath,
        maxBytes: stallLog.maxBytes,
        maxFiles: 1,
      }).pipe(
        Effect.catch(() =>
          Effect.logWarning("event loop stall log unavailable", {
            filePath: stallLog.filePath,
          }).pipe(Effect.as(undefined)),
        ),
      );
      const didHostSuspendOverlap = Effect.fnUntraced(function* (
        readings: EventLoopReadings,
        windowStartMs: number,
        windowEndMs: number,
      ) {
        if (Option.isSome(hostPower)) {
          yield* observePowerSnapshot(yield* hostPower.value.snapshot);
        }
        const intervals = yield* Ref.get(suspendIntervalsRef);
        if (intervals.length === 0) return false;
        const rangeStartMs = readings.stallStartedAtMs ?? windowStartMs;
        const rangeEndMs = readings.stallEndedAtMs ?? windowEndMs;
        return overlapsHostSuspend(intervals, rangeStartMs, rangeEndMs);
      });
      const tick = Effect.gen(function* () {
        const readings = yield* sample;
        const windowEndMs = yield* Clock.currentTimeMillis;
        const windowStartMs = yield* Ref.getAndSet(lastSampleWallMsRef, windowEndMs);
        const sawHostSuspend = yield* didHostSuspendOverlap(readings, windowStartMs, windowEndMs);
        const pause = classifyEventLoopPause(readings, sawHostSuspend);
        yield* recordGauges(readings, pause.kind !== "sleep");
        yield* Ref.set(
          latestMemoryPressure,
          isServerMemoryUnderPressure({
            rssBytes: readings.rssBytes,
            heapUsedBytes: readings.heapUsedBytes,
            totalMemoryBytes: NodeOS.totalmem(),
          }),
        );
        if (pause.kind === "none") return;
        const formatOptionalIso = (epochMs: number | undefined) =>
          epochMs === undefined ? undefined : DateTime.formatIso(DateTime.makeUnsafe(epochMs));
        const stallStartedAt = formatOptionalIso(readings.stallStartedAtMs);
        const stallEndedAt = formatOptionalIso(readings.stallEndedAtMs);
        if (pause.kind === "sleep") {
          yield* Effect.logDebug("event loop paused across host sleep/resume", {
            delayMaxMs: pause.delayMaxMs,
            attribution: pause.attribution,
            ...(readings.wallClockSkewMs !== undefined
              ? { wallClockSkewMs: readings.wallClockSkewMs }
              : {}),
            ...(stallStartedAt !== undefined ? { stallStartedAt } : {}),
            ...(stallEndedAt !== undefined ? { stallEndedAt } : {}),
          });
          return;
        }
        const { delayMaxMs } = pause;
        const { utilization, usage, rssBytes, loadAverage, cpuCount } = readings;
        const now = yield* DateTime.now;
        const detectedAt = DateTime.formatIso(now);
        if (delayMaxMs >= NOTICEABLE_STALL_MS) {
          yield* Ref.set(latestNoticeableStall, {
            detectedAtMs: DateTime.toEpochMillis(now),
            stall: {
              detectedAt,
              durationMs: delayMaxMs,
              ...(loadAverage === undefined
                ? {}
                : { loadAverage: Math.round(loadAverage * 10) / 10 }),
              cpuCount,
            },
          });
        }
        const attributes = {
          delayMaxMs,
          utilization: Math.round(utilization * 100) / 100,
          cpuUserMs: Math.round(usage.userCPUTime / 1000),
          cpuSystemMs: Math.round(usage.systemCPUTime / 1000),
          majorPageFaults: usage.majorPageFault,
          minorPageFaults: usage.minorPageFault,
          involuntaryContextSwitches: usage.involuntaryContextSwitches,
          rssMb: Math.round(rssBytes / 1024 / 1024),
          ...(readings.wallClockSkewMs !== undefined
            ? { wallClockSkewMs: readings.wallClockSkewMs }
            : {}),
          ...(stallStartedAt !== undefined ? { stallStartedAt } : {}),
          ...(stallEndedAt !== undefined ? { stallEndedAt } : {}),
        };
        yield* Effect.logWarning(`event loop stalled for ${delayMaxMs} ms`).pipe(
          Effect.withSpan("server.eventLoop.stall", { root: true, level: "Warn", attributes }),
        );
        if (stallSink !== undefined) {
          yield* encodeStallLine({ time: detectedAt, ...attributes }).pipe(
            Effect.flatMap((line) => stallSink.write(`${line}\n`)),
            Effect.catch(() =>
              Effect.logWarning("event loop stall log write failed", {
                filePath: stallLog.filePath,
              }),
            ),
          );
        }
      }).pipe(sampling.withPermits(1));
      const wait = Effect.sleep(SAMPLE_INTERVAL);
      // The first sample includes migrations and bootstrap; skip expected startup stalls.
      yield* wait.pipe(
        Effect.andThen(
          sampling.withPermits(1)(
            sample.pipe(
              Effect.andThen(Clock.currentTimeMillis),
              Effect.flatMap((now) => Ref.set(lastSampleWallMsRef, now)),
            ),
          ),
        ),
        Effect.andThen(Ref.set(warmedUp, true)),
        Effect.andThen(wait.pipe(Effect.andThen(tick), Effect.forever)),
        Effect.forkScoped,
      );

      return EventLoopMonitor.of({
        latestNoticeableStall: Effect.gen(function* () {
          if (yield* Ref.get(warmedUp)) yield* tick;
          const latest = yield* Ref.get(latestNoticeableStall);
          if (latest === undefined) return undefined;
          const ageMs = DateTime.toEpochMillis(yield* DateTime.now) - latest.detectedAtMs;
          return ageMs <= NOTICEABLE_STALL_MAX_AGE_MS ? latest.stall : undefined;
        }),
        isUnderResourcePressure: Effect.gen(function* () {
          if (yield* Ref.get(latestMemoryPressure)) return true;
          const latest = yield* Ref.get(latestNoticeableStall);
          if (latest === undefined) return false;
          const ageMs = DateTime.toEpochMillis(yield* DateTime.now) - latest.detectedAtMs;
          return ageMs <= NOTICEABLE_STALL_MAX_AGE_MS;
        }),
      });
    }),
  );

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { serverTracePath } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return layerWith(makeNodeSampler, {
      filePath: path.join(path.dirname(serverTracePath), "event-loop-stalls.ndjson"),
      maxBytes: STALL_LOG_MAX_BYTES,
    });
  }),
);
