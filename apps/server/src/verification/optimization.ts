import type { VerificationAttempt, VerificationOptimizationSpec } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as NodeWorkerThreads from "node:worker_threads";

type Extractor = VerificationOptimizationSpec["extractor"];

const matchMetric = Effect.fn("Verification.matchMetric")(function* (
  extractor: Extract<Extractor, { type: "regex" }>,
  text: string,
) {
  if (extractor.pattern.length > 200) return null;
  return yield* Effect.acquireUseRelease(
    Effect.try({
      try: () =>
        new NodeWorkerThreads.Worker(
          `const { workerData, parentPort } = require("node:worker_threads");
       const { pattern, group, text } = workerData;
       parentPort.postMessage(new RegExp(pattern).exec(text)?.[group]);`,
          { eval: true, workerData: { ...extractor, text }, execArgv: [] },
        ),
      catch: () => null,
    }),
    (worker) =>
      Effect.callback<number | null>((resume) => {
        worker.once("message", (raw: unknown) => {
          const value = typeof raw === "string" && raw.trim() ? Number(raw) : NaN;
          resume(Effect.succeed(Number.isFinite(value) ? value : null));
        });
        worker.once("error", () => resume(Effect.succeed(null)));
        worker.once("exit", () => resume(Effect.succeed(null)));
      }).pipe(Effect.timeout("500 millis")),
    (worker) => Effect.promise(() => worker.terminate()),
  ).pipe(Effect.orElseSucceed(() => null));
});

export const extractMetric = Effect.fn("Verification.extractMetric")(function* (
  extractor: Extractor,
  bytes: Buffer,
) {
  if (extractor.type === "regex")
    return yield* matchMetric(extractor, bytes.subarray(-65536).toString());
  return jsonMetric(extractor.path, bytes.toString());
});

function jsonMetric(path: string, text: string) {
  try {
    let value: unknown = JSON.parse(text);
    for (const key of path.split(".")) {
      if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) return null;
      value = (value as Record<string, unknown>)[key];
    }
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

export function improvesMetric(
  spec: VerificationOptimizationSpec,
  value: number | null | undefined,
  previous: number | undefined,
) {
  if (
    value == null ||
    !Number.isFinite(value) ||
    previous === undefined ||
    !Number.isFinite(previous)
  )
    return false;
  const delta = spec.direction === "minimize" ? previous - value : value - previous;
  return delta > 0 && delta >= (spec.minImprovementDelta ?? 0);
}

export function reachedTarget(
  { targetValue, direction }: VerificationOptimizationSpec,
  value: number,
) {
  return (
    targetValue !== undefined &&
    (direction === "minimize" ? value <= targetValue : value >= targetValue)
  );
}

export function evaluateOptimization(
  spec: VerificationOptimizationSpec,
  attempt: Pick<
    VerificationAttempt,
    "reasonCode" | "checks" | "violatedPaths" | "manifest" | "metricValue" | "startedAt"
  >,
  previous: number,
  checkIds: readonly string[],
  now: number,
  deadline: number,
  timeoutMinutes: number,
) {
  const expired = now >= deadline || now >= Date.parse(attempt.startedAt) + timeoutMinutes * 60000;
  const value = attempt.metricValue ?? null;
  const reasonCode =
    attempt.reasonCode ??
    (expired ? "check_timed_out" : value === null ? "output_guard_failed" : null);
  const kept =
    reasonCode === null &&
    !!attempt.manifest &&
    !attempt.violatedPaths.length &&
    attempt.checks.length === checkIds.length &&
    checkIds.every((id, index) => {
      const result = attempt.checks[index];
      return result?.checkId === id && result.passed && !result.skipped;
    }) &&
    improvesMetric(spec, value, previous);
  return {
    value,
    reasonCode,
    kept,
    targetReached: kept && value !== null && reachedTarget(spec, value),
  };
}
