import * as Context from "effect/Context";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";

import { randomUUID } from "../lib/utils";

/** `service.instance.id` for this page load, shared by every resource the UI exports. */
export const serviceInstanceId = randomUUID();

const NS_PER_MS = 1_000_000n;
const MAX_EARLY_SPANS = 64;

export interface ClientSpanInput {
  readonly name: string;
  readonly startTimeNs: bigint;
  readonly endTimeNs: bigint;
  readonly attributes?: Readonly<Record<string, unknown>> | undefined;
  readonly exit?: Exit.Exit<unknown, unknown> | undefined;
}

let delegate: Tracer.Tracer | null = null;
const earlySpans: ClientSpanInput[] = [];

function safeDateNow(): number {
  try {
    return Date.now();
  } catch {
    return 0;
  }
}

function epochMsToNanos(epochMs: number): bigint {
  const wholeMs = Math.floor(epochMs);
  const subMsNanos = Math.round((epochMs - wholeMs) * 1_000_000);
  return BigInt(wholeMs) * NS_PER_MS + BigInt(subMsNanos);
}

function readPerformanceClock(): { readonly timeOrigin: number; readonly now: number } | null {
  try {
    if (typeof performance === "undefined") return null;
    const timeOrigin = performance.timeOrigin;
    const now = performance.now();
    if (!Number.isFinite(timeOrigin) || !Number.isFinite(now)) return null;
    return { timeOrigin, now };
  } catch {
    return null;
  }
}

/**
 * Current wall-clock time as epoch nanoseconds. Falls back to `Date.now()` when the
 * high-resolution clock is missing or yields non-finite values.
 */
export function nowEpochNanos(): bigint {
  const clock = readPerformanceClock();
  if (clock !== null) {
    return epochMsToNanos(clock.timeOrigin + clock.now);
  }
  return epochMsToNanos(safeDateNow());
}

/**
 * Converts a `performance.now()` reading (same time origin as the current document) to
 * epoch nanoseconds. Non-finite readings fall back to the current wall clock.
 */
export function performanceTimeToEpochNanos(perfMs: number): bigint {
  if (!Number.isFinite(perfMs)) {
    return nowEpochNanos();
  }
  const clock = readPerformanceClock();
  if (clock !== null) {
    return epochMsToNanos(clock.timeOrigin + perfMs);
  }
  return epochMsToNanos(safeDateNow());
}

function emitSpan(tracer: Tracer.Tracer, input: ClientSpanInput): void {
  try {
    const span = tracer.span({
      name: input.name,
      startTime: input.startTimeNs,
      parent: Option.none(),
      annotations: Context.empty(),
      links: [],
      kind: "internal",
      sampled: true,
      root: true,
    });
    if (input.attributes !== undefined) {
      for (const [key, value] of Object.entries(input.attributes)) {
        if (value !== undefined) span.attribute(key, value);
      }
    }
    span.end(input.endTimeNs, input.exit ?? Exit.void);
  } catch {
    // Telemetry must never break the caller.
  }
}

function normalizeSpanInput(input: ClientSpanInput): ClientSpanInput {
  if (input.endTimeNs >= input.startTimeNs) return input;
  return { ...input, endTimeNs: input.startTimeNs };
}

export function recordClientSpan(input: ClientSpanInput): void {
  try {
    const normalized = normalizeSpanInput(input);
    if (delegate !== null) {
      emitSpan(delegate, normalized);
      return;
    }
    if (earlySpans.length >= MAX_EARLY_SPANS) {
      earlySpans.shift();
    }
    earlySpans.push(normalized);
  } catch {
    // Telemetry must never break the caller.
  }
}

export function setDelegate(next: Tracer.Tracer | null): void {
  const hadDelegate = delegate !== null;
  delegate = next;
  if (next === null) {
    // Only uninstalling an existing delegate discards buffered spans; startup clears are no-ops
    // so early spans captured in the first tick still flush to the first installed exporter.
    if (hadDelegate) earlySpans.length = 0;
    return;
  }
  if (earlySpans.length === 0) return;
  const queued = earlySpans.splice(0, earlySpans.length);
  for (const span of queued) {
    emitSpan(next, span);
  }
}

export function hasDelegate(): boolean {
  return delegate !== null;
}

// Install before exporters exist so spans reach whichever exporter is configured later.
export const layer = Layer.succeed(
  Tracer.Tracer,
  Tracer.make({
    span(options) {
      return delegate?.span(options) ?? new Tracer.NativeSpan(options);
    },
  }),
);
