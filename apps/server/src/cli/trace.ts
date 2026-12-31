import { PositiveInt } from "@t3tools/contracts";
import { classifyTraceRecordExitTag } from "@t3tools/shared/observability";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

import { streamTraceFileLines, toRotatedTracePaths } from "../diagnostics/TraceDiagnostics.ts";
import {
  baseDirFlag,
  clientTraceFileConfig,
  DurationFromString,
  resolveCliStatePaths,
  resolveTracePathsEffect,
  traceFileConfig,
  traceMaxFilesConfig,
  tracePathCollisionError,
} from "./config.ts";

const encodePrettyUnknownJson = Schema.encodeEffect(fromJsonStringPretty(Schema.Unknown));

const decodeTraceSpanLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.String,
      durationMs: Schema.Finite,
      endTimeUnixNano: Schema.Union([Schema.BigIntFromString, Schema.FiniteFromString]),
      "service.name": Schema.optional(Schema.String),
      resourceAttributes: Schema.optional(
        Schema.Struct({ "service.name": Schema.optional(Schema.Unknown) }),
      ),
      exit: Schema.optional(Schema.Struct({ _tag: Schema.String })),
      // OTLP errors use code 2; interrupts carry effect.fiber.interrupted, or code 1 with Interrupted before Effect 4.0.2.
      status: Schema.optional(
        Schema.Struct({
          code: Schema.optional(Schema.String),
          message: Schema.optional(Schema.String),
        }),
      ),
      attributes: Schema.optional(
        Schema.Struct({ "effect.fiber.interrupted": Schema.optional(Schema.Unknown) }),
      ),
    }),
  ),
);

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function makeTraceSpanSummary(window?: { nowMs: number; duration: Duration.Duration }) {
  const sinceMs = window ? window.nowMs - Duration.toMillis(window.duration) : -Infinity;
  const sinceNanos =
    window && Duration.isFinite(window.duration)
      ? BigInt(window.nowMs) * 1_000_000n - Duration.toNanosUnsafe(window.duration)
      : undefined;
  // The CLI clock has millisecond precision; keep the current millisecond intact.
  const untilMs = window ? window.nowMs + 1 : Infinity;
  const untilNanos = window ? BigInt(untilMs) * 1_000_000n : undefined;
  const byName = new Map<string, { durations: number[]; interrupted: number; failures: number }>();
  const byService = new Map<string, number>();
  let spanCount = 0;
  let skippedLineCount = 0;
  let firstEndNanos: bigint | undefined;
  let lastEndNanos: bigint | undefined;
  let firstPrintedMs = Infinity;
  let lastPrintedMs = -Infinity;

  const addLine = (line: string) => {
    if (line.trim().length === 0) return;
    const span = Option.getOrUndefined(decodeTraceSpanLine(line));
    if (span === undefined) {
      skippedLineCount += 1;
      return;
    }
    const endMs = Number(span.endTimeUnixNano) / 1_000_000;
    // The report prints end times as dates, so skip ones outside the Date range.
    if (Option.isNone(DateTime.make(endMs))) {
      skippedLineCount += 1;
      return;
    }
    const beforeWindow =
      sinceNanos !== undefined && typeof span.endTimeUnixNano === "bigint"
        ? span.endTimeUnixNano < sinceNanos
        : endMs < sinceMs;
    const afterWindow =
      untilNanos !== undefined && typeof span.endTimeUnixNano === "bigint"
        ? span.endTimeUnixNano >= untilNanos
        : endMs >= untilMs;
    if (beforeWindow || afterWindow) return;

    spanCount += 1;
    // Epoch nanoseconds exceed float precision, so rate bounds stay exact until subtracted.
    const endNanos =
      typeof span.endTimeUnixNano === "bigint"
        ? span.endTimeUnixNano
        : BigInt(Math.round(span.endTimeUnixNano));
    if (firstEndNanos === undefined || endNanos < firstEndNanos) firstEndNanos = endNanos;
    if (lastEndNanos === undefined || endNanos > lastEndNanos) lastEndNanos = endNanos;
    const printedMs =
      typeof span.endTimeUnixNano === "bigint" ? Number(span.endTimeUnixNano / 1_000_000n) : endMs;
    firstPrintedMs = Math.min(firstPrintedMs, printedMs);
    lastPrintedMs = Math.max(lastPrintedMs, printedMs);
    const stats = byName.get(span.name) ?? { durations: [], interrupted: 0, failures: 0 };
    stats.durations.push(span.durationMs);
    const exitTag = classifyTraceRecordExitTag({
      exit: span.exit,
      status: span.status,
      attributes: span.attributes,
    });
    if (exitTag === "Interrupted") {
      stats.interrupted += 1;
    }
    if (exitTag === "Failure") {
      stats.failures += 1;
    }
    byName.set(span.name, stats);
    const serviceName =
      nonEmptyTrimmed(span["service.name"]) ??
      nonEmptyTrimmed(span.resourceAttributes?.["service.name"]);
    if (serviceName !== undefined) {
      byService.set(serviceName, (byService.get(serviceName) ?? 0) + 1);
    }
  };

  const finish = () => {
    const minutes = Number((lastEndNanos ?? 0n) - (firstEndNanos ?? 0n)) / 60_000_000_000;
    const spans = [...byName]
      .map(([name, { durations, interrupted, failures }]) => {
        const sorted = durations.toSorted((left, right) => left - right);
        const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1]!;
        return {
          name,
          count: sorted.length,
          perMinute: minutes > 0 ? sorted.length / minutes : undefined,
          p50Ms: percentile(0.5),
          p90Ms: percentile(0.9),
          maxMs: sorted[sorted.length - 1]!,
          interrupted,
          failures,
        };
      })
      .toSorted((left, right) => right.count - left.count || left.name.localeCompare(right.name));

    const services: Record<string, number> = Object.fromEntries(
      [...byService.entries()].toSorted(
        (left, right) => right[1] - left[1] || left[0].localeCompare(right[0]),
      ),
    );

    return {
      spanCount,
      skippedLineCount,
      firstEndMs: firstPrintedMs,
      lastEndMs: lastPrintedMs,
      minutes,
      services,
      spans,
    };
  };

  return { addLine, finish };
}

const formatSkippedLines = (count: number) =>
  count === 1 ? "Skipped 1 line that is not a span." : `Skipped ${count} lines that are not spans.`;

const formatMs = (ms: number) =>
  Math.round(ms) < 1_000 ? `${Math.round(ms)}ms` : `${Math.round(ms / 100) / 10}s`;

function formatTraceSummary(
  summary: ReturnType<ReturnType<typeof makeTraceSpanSummary>["finish"]>,
  limit: number,
) {
  const header = ["span", "count", "/min", "p50", "p90", "max", "interrupted", "failed"];
  const rows = summary.spans
    .slice(0, limit)
    .map((span) => [
      span.name,
      String(span.count),
      span.perMinute === undefined
        ? "-"
        : span.perMinute < 0.1
          ? "<0.1"
          : span.perMinute.toFixed(1),
      formatMs(span.p50Ms),
      formatMs(span.p90Ms),
      formatMs(span.maxMs),
      String(span.interrupted),
      String(span.failures),
    ]);
  const table = [header, ...rows];
  const widths = header.map((_, column) =>
    table.reduce((max, row) => Math.max(max, row[column]!.length), 0),
  );
  const formatIso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
  const hiddenCount = summary.spans.length - limit;
  const serviceEntries = Object.entries(summary.services);
  return [
    `${summary.spanCount} ${summary.spanCount === 1 ? "span" : "spans"} ended from ${formatIso(summary.firstEndMs)} to ${formatIso(summary.lastEndMs)} (${summary.minutes.toFixed(1).replace(/\.0+$/, "")} min).`,
    ...(serviceEntries.length > 0
      ? [`Services: ${serviceEntries.map(([name, count]) => `${name} (${count})`).join(", ")}`]
      : []),
    ...(summary.skippedLineCount > 0 ? [formatSkippedLines(summary.skippedLineCount)] : []),
    "",
    ...table.map((row) =>
      row
        .map((cell, column) =>
          column === 0 ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!),
        )
        .join("  "),
    ),
    ...(hiddenCount > 0
      ? [
          "",
          `${hiddenCount} more ${hiddenCount === 1 ? "span name" : "span names"}. Use --limit to show more.`,
        ]
      : []),
  ].join("\n");
}

export type TraceSummarySource = "server" | "client" | "all";

function formatTraceSummaryJson(
  summary: ReturnType<ReturnType<typeof makeTraceSpanSummary>["finish"]>,
  source: TraceSummarySource,
  traceFilePaths: ReadonlyArray<string>,
  limit: number,
  failures: ReadonlyArray<{ readonly message: string }>,
) {
  const formatEndAt = (ms: number) =>
    Number.isFinite(ms) ? DateTime.formatIso(DateTime.makeUnsafe(ms)) : null;
  return {
    source,
    traceFilePaths: [...traceFilePaths],
    spanCount: summary.spanCount,
    skippedLineCount: summary.skippedLineCount,
    firstEndAt: formatEndAt(summary.firstEndMs),
    lastEndAt: formatEndAt(summary.lastEndMs),
    minutes: summary.minutes,
    services: summary.services,
    totalSpanNames: summary.spans.length,
    spans: summary.spans.slice(0, limit),
    partialFailure: failures.length > 0,
    errors: failures.map((failure) => failure.message),
  };
}

const sourceFlag = Flag.Literals("source", ["server", "client", "all"]).pipe(
  Flag.withDescription("Which trace to summarize: server, browser client, or both."),
  Flag.withDefault("server"),
);

const traceSummaryCommand = Command.make("summary", {
  baseDir: baseDirFlag,
  since: Flag.String("since").pipe(
    Flag.withSchema(DurationFromString),
    Flag.withDescription("Only count spans that ended in this window, for example 30m or 2h."),
    Flag.optional,
  ),
  limit: Flag.Int("limit").pipe(
    Flag.withSchema(PositiveInt),
    Flag.withDescription("Number of span names to show, busiest first."),
    Flag.withDefault(25),
  ),
  source: sourceFlag,
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print the summary as JSON."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Summarize the local trace files: counts, rates, and latency."),
  Command.withHandler(
    Effect.fn("cli.trace.summary")(function* (flags) {
      const fs = yield* FileSystem.FileSystem;
      const { derivedPaths } = yield* resolveCliStatePaths(flags);
      const traceFile = yield* traceFileConfig;
      const clientTraceFile = yield* clientTraceFileConfig;
      const resolvedTracePaths = yield* resolveTracePathsEffect({
        traceFile,
        clientTraceFile,
        derivedPaths,
      });
      const traceCollisionError = tracePathCollisionError(resolvedTracePaths);
      if (traceCollisionError !== null) {
        return yield* traceCollisionError;
      }
      const { serverTracePath, clientTracePath } = resolvedTracePaths;
      const source: TraceSummarySource = flags.source;
      const mainTraceFilePaths = [
        ...(source === "server" || source === "all" ? [serverTracePath] : []),
        ...(source === "client" || source === "all" ? [clientTracePath] : []),
      ];
      const maxFiles = yield* traceMaxFilesConfig;
      const traceFilePaths = [
        ...new Set(
          mainTraceFilePaths.flatMap((filePath) => toRotatedTracePaths(filePath, maxFiles)),
        ),
      ];
      const window = Option.isSome(flags.since)
        ? { nowMs: yield* Clock.currentTimeMillis, duration: flags.since.value }
        : undefined;
      const summarizer = makeTraceSpanSummary(window);
      const reads = yield* Effect.forEach(traceFilePaths, (filePath) =>
        streamTraceFileLines(fs, filePath, summarizer.addLine).pipe(Effect.result),
      );
      const summary = summarizer.finish();
      const failures = reads.filter(Result.isFailure);
      const firstFailure = failures[0];
      if (
        firstFailure &&
        summary.spanCount === 0 &&
        !reads.some((read) => Result.isSuccess(read) && read.success)
      ) {
        return yield* firstFailure.failure;
      }
      for (const { failure } of failures) {
        yield* Console.error(failure.message);
      }

      if (flags.json) {
        yield* Console.log(
          yield* encodePrettyUnknownJson(
            formatTraceSummaryJson(
              summary,
              source,
              traceFilePaths,
              flags.limit,
              failures.map(({ failure }) => failure),
            ),
          ),
        );
        return;
      }

      yield* Console.log(
        summary.spanCount === 0
          ? `No spans found in ${mainTraceFilePaths.join(", ")} or ${mainTraceFilePaths.length > 1 ? "their" : "its"} rotated files${window === undefined ? "" : " in that window"}.${summary.skippedLineCount > 0 ? ` ${formatSkippedLines(summary.skippedLineCount)}` : ""}`
          : formatTraceSummary(summary, flags.limit),
      );
    }),
  ),
);

export const traceCommand = Command.make("trace").pipe(
  Command.withDescription("Inspect local trace files."),
  Command.withSubcommands([traceSummaryCommand]),
);
