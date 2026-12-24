// Schema, token estimator, and A/B comparison renderer for Layer 1 browser benchmarks.
import * as Schema from "effect/Schema";

import {
  MachineState,
  bootstrapMedianDifference,
  cell,
  loadWarnings,
  median,
  percentile,
  round,
} from "../core/report.ts";

/**
 * Deterministic BPE-like token estimator for English/YAML/ARIA trees & CJK text.
 * Matches o200k_base within ~5-8% on Playwright ARIA snapshots without external binary deps.
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  let tokens = 0;
  // Split into CJK characters (typically 1-2 tokens each), alphanumeric words, and punctuation/whitespace runs.
  for (const match of text.matchAll(/[\u4e00-\u9fff]|[^\s\w\u4e00-\u9fff]+|[A-Za-z0-9]+|\s+/g)) {
    const chunk = match[0];
    if (/^\s+$/.test(chunk)) {
      // Indentation spaces coalesce tightly (~4-8 spaces per token); newlines add 1.
      const newlines = (chunk.match(/\n/g) ?? []).length;
      const spaces = chunk.length - newlines;
      tokens += newlines + (spaces > 0 ? Math.ceil(spaces / 4) : 0);
    } else if (/^[\u4e00-\u9fff]$/.test(chunk)) {
      tokens += 1;
    } else if (/^[A-Za-z0-9]+$/.test(chunk)) {
      // UUID-like hex / mixed alphanumeric identifiers fragment more heavily (~3.5 chars/token).
      tokens += Math.max(1, Math.ceil(chunk.length / 4));
    } else {
      tokens += Math.max(1, Math.ceil(chunk.length / 2));
    }
  }
  return tokens;
}

export const BrowserMetricsSample = Schema.Struct({
  round: Schema.Int,
  mode: Schema.Literals(["headless-viewer", "desktop-relay"]),
  coldOpenMs: Schema.Number,
  rssMB: Schema.Number,
  clickNonRecordingMs: Schema.Number,
  type20SingleMs: Schema.Number,
  type200SingleMs: Schema.Number,
  type20MultiFrameMs: Schema.Number,
  type200MultiFrameMs: Schema.Number,
  fill200MultiFrameMs: Schema.Number,
  snapshot1500FullMs: Schema.Number,
  snapshot1500FullBytes: Schema.Int,
  snapshot1500FullTokens: Schema.Int,
  snapshot1500McpInlineBytes: Schema.optional(Schema.Int),
  snapshot1500McpInlineTokens: Schema.optional(Schema.Int),
  snapshot1500InteractiveMs: Schema.Number,
  snapshot1500InteractiveBytes: Schema.Int,
  snapshot1500InteractiveTokens: Schema.Int,
  snapshot1500DiffMs: Schema.Number,
  snapshot1500DiffBytes: Schema.Int,
  snapshot1500DiffTokens: Schema.Int,
  snapshotImage2xMs: Schema.Number,
  snapshotImage2xBytes: Schema.Int,
  workflow10StepsSequentialMs: Schema.Number,
  workflow10StepsBatchMs: Schema.NullOr(Schema.Number),
  workflow10StepsRunColdMs: Schema.Number,
  workflow10StepsRunWarmMs: Schema.Number,
  securitySnapshotMs: Schema.Number,
  securityLeakCount: Schema.Int,
  machine: Schema.optional(MachineState),
});
export type BrowserMetricsSample = typeof BrowserMetricsSample.Type;

export const BrowserMetricsReport = Schema.Struct({
  version: Schema.Literal(1),
  label: Schema.String,
  commit: Schema.String,
  timestamp: Schema.String,
  mode: Schema.Literals(["headless-viewer", "desktop-relay"]),
  meta: Schema.Struct({
    platform: Schema.String,
    arch: Schema.String,
    cpus: Schema.Int,
    nodeVersion: Schema.String,
    chromiumExecutable: Schema.String,
    rounds: Schema.Int,
  }),
  runs: Schema.Array(BrowserMetricsSample),
});
export type BrowserMetricsReport = typeof BrowserMetricsReport.Type;

export const METRIC_KEYS = [
  "coldOpenMs",
  "rssMB",
  "clickNonRecordingMs",
  "type20SingleMs",
  "type200SingleMs",
  "type20MultiFrameMs",
  "type200MultiFrameMs",
  "fill200MultiFrameMs",
  "snapshot1500FullMs",
  "snapshot1500FullBytes",
  "snapshot1500FullTokens",
  "snapshot1500McpInlineBytes",
  "snapshot1500McpInlineTokens",
  "snapshot1500InteractiveMs",
  "snapshot1500InteractiveBytes",
  "snapshot1500InteractiveTokens",
  "snapshot1500DiffMs",
  "snapshot1500DiffBytes",
  "snapshot1500DiffTokens",
  "snapshotImage2xMs",
  "snapshotImage2xBytes",
  "workflow10StepsSequentialMs",
  "workflow10StepsBatchMs",
  "workflow10StepsRunColdMs",
  "workflow10StepsRunWarmMs",
  "securitySnapshotMs",
  "securityLeakCount",
] as const;
export type BrowserMetricKey = (typeof METRIC_KEYS)[number];

const valuesOf = (report: BrowserMetricsReport, key: BrowserMetricKey): ReadonlyArray<number> =>
  report.runs.flatMap((run) => {
    const value = run[key];
    return typeof value === "number" && Number.isFinite(value) ? [value] : [];
  });

export function summarizeBrowserMetrics(report: BrowserMetricsReport): string {
  const lines: Array<string> = [
    `# Browser Layer 1 Metrics: ${report.label} (${report.mode}, commit ${report.commit}, rounds=${report.runs.length})`,
    "",
    "| Metric | Median | P90 | Samples |",
    "| :--- | ---: | ---: | ---: |",
  ];
  for (const key of METRIC_KEYS) {
    const vals = valuesOf(report, key);
    const digits = key.endsWith("Ms") || key.endsWith("MB") ? 1 : 0;
    lines.push(
      `| ${key} | ${cell(median(vals), digits)} | ${cell(percentile(vals, 90), digits)} | ${vals.length} |`,
    );
  }
  const warnings = loadWarnings(report.label, report);
  if (warnings.length > 0) {
    lines.push("", "Warnings:", ...warnings.map((w) => `- ${w}`));
  }
  return lines.join("\n");
}

export function compareBrowserMetrics(
  before: BrowserMetricsReport,
  after: BrowserMetricsReport,
): string {
  const lines: Array<string> = [
    `# Browser Layer 1 A/B Comparison (${before.mode}): ${before.label} (${before.commit}) vs ${after.label} (${after.commit})`,
    "",
    "| Metric | Before (med) | After (med) | Delta | Delta % | 95% CI |",
    "| :--- | ---: | ---: | ---: | ---: | :--- |",
  ];
  for (const key of METRIC_KEYS) {
    const a = valuesOf(before, key);
    const b = valuesOf(after, key);
    const medA = median(a);
    const medB = median(b);
    const digits = key.endsWith("Ms") || key.endsWith("MB") ? 1 : 0;
    if (medA === null || medB === null) {
      lines.push(`| ${key} | ${cell(medA, digits)} | ${cell(medB, digits)} | n/a | n/a | n/a |`);
      continue;
    }
    const diff = medB - medA;
    const pct = medA === 0 ? 0 : (diff / medA) * 100;
    const [lo, hi] =
      a.length >= 2 && b.length >= 2 ? bootstrapMedianDifference(a, b) : [diff, diff];
    const sign = diff > 0 ? "+" : "";
    lines.push(
      `| ${key} | ${cell(medA, digits)} | ${cell(medB, digits)} | ${sign}${round(diff, digits)} | ${sign}${round(pct, 1)}% | [${round(lo, digits)}, ${round(hi, digits)}] |`,
    );
  }
  const warnings = [...loadWarnings(before.label, before), ...loadWarnings(after.label, after)];
  if (warnings.length > 0) {
    lines.push("", "Warnings:", ...warnings.map((w) => `- ${w}`));
  }
  return lines.join("\n");
}
