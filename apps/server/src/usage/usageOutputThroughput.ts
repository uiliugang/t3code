import { UsageProviderKind, type UsageSummary, type UsageSummaryInput } from "@t3tools/contracts";
import { parseOpenCodeModelSlug } from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { matchAntigravityUsageModel } from "../provider/Drivers/antigravityUsageReader.ts";
import { keepsUsageRecord } from "./usageAggregation.ts";

const isUsageProvider = Schema.is(UsageProviderKind);
const decodeMixedModels = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

type ThroughputSample = NonNullable<UsageSummary["outputThroughput"]>[number];
const MAX_HOURLY_WINDOW_MS = 24 * 60 * 60 * 1000;

interface UsageOutputThroughputRow {
  readonly provider: string;
  readonly model: string | null;
  readonly mixedModels: string | null;
  readonly outputTokens: number;
  readonly durationMs: number;
}

export const readUsageOutputThroughputRows = Effect.fn("UsageService.readOutputThroughput")(
  function* (input: UsageSummaryInput) {
    if (input.sinceDay > input.untilDay) return undefined;
    const start = DateTime.make(`${input.sinceDay}T00:00:00Z`);
    const lastDay = DateTime.make(`${input.untilDay}T00:00:00Z`);
    if (Option.isNone(start) || Option.isNone(lastDay)) return undefined;
    const localMidnight = (date: DateTime.Utc) =>
      DateTime.makeZoned(date, { timeZone: input.timeZone, adjustForTimeZone: true });
    const from: Option.Option<DateTime.DateTime> =
      input.resolution === "hour"
        ? DateTime.make(input.sinceTime ?? "")
        : localMidnight(start.value);
    const until: Option.Option<DateTime.DateTime> =
      input.resolution === "hour"
        ? DateTime.make(input.untilTime ?? "")
        : localMidnight(DateTime.add(lastDay.value, { days: 1 }));
    if (Option.isNone(from) || Option.isNone(until)) return undefined;
    const durationMs = DateTime.toEpochMillis(until.value) - DateTime.toEpochMillis(from.value);
    if (durationMs <= 0 || (input.resolution === "hour" && durationMs > MAX_HOURLY_WINDOW_MS)) {
      return undefined;
    }

    const sql = yield* SqlClient.SqlClient;
    return yield* sql<UsageOutputThroughputRow>`
      WITH samples AS MATERIALIZED (
        SELECT
          CASE COALESCE(providerThread.driver, attempt.provider)
            WHEN 'claudeAgent' THEN 'claude'
            ELSE COALESCE(providerThread.driver, attempt.provider)
          END AS provider,
          CASE
            WHEN json_array_length(turn.payload_json, '$.turnTokenUsage.models') > 1 THEN NULL
            WHEN json_array_length(turn.payload_json, '$.turnTokenUsage.models') = 1
              THEN json_extract(turn.payload_json, '$.turnTokenUsage.models[0]')
            ELSE COALESCE(
              json_extract(turn.payload_json, '$.model'),
              json_extract(run.payload_json, '$.executedModel'),
              json_extract(run.payload_json, '$.modelSelection.model'),
              CASE
                WHEN run.run_id IS NULL THEN (
                  SELECT COALESCE(
                    json_extract(event.payload_json, '$.executedModel'),
                    json_extract(event.payload_json, '$.modelSelection.model')
                  )
                  FROM orchestration_events AS event
                    INDEXED BY orchestration_events_v2_run_updated_idx
                  WHERE event.application_event_version = 2
                    AND event.aggregate_kind = 'thread'
                    AND event.stream_id = attempt.thread_id
                    AND event.event_type = 'run.updated'
                    AND json_extract(event.payload_json, '$.id') = attempt.run_id
                    AND json_extract(event.payload_json, '$.activeAttemptId') = attempt.attempt_id
                    AND json_extract(event.payload_json, '$.status') = 'running'
                  ORDER BY event.sequence DESC
                  LIMIT 1
                )
              END,
              ''
            )
          END AS model,
          CASE WHEN ${input.modelFilter !== undefined ? 1 : 0}
            AND json_array_length(turn.payload_json, '$.turnTokenUsage.models') > 1
            THEN json_extract(turn.payload_json, '$.turnTokenUsage.models') END AS mixedModels,
          json_extract(turn.payload_json, '$.turnTokenUsage.outputTokens') AS outputTokens,
          CAST(ROUND(1000 * (unixepoch(turn.completed_at, 'subsec') - unixepoch(turn.started_at, 'subsec'))) AS INTEGER) AS durationMs
        FROM orchestration_v2_projection_provider_turns AS turn
        JOIN orchestration_v2_projection_run_attempts AS attempt
          ON attempt.attempt_id = turn.run_attempt_id AND attempt.root_node_id = turn.node_id
        -- purgeDeletedThread removes projection_runs while keeping attempts, turns, and running
        -- run.updated events for usage history.
        LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = attempt.run_id
        LEFT JOIN orchestration_v2_projection_provider_threads AS providerThread
          ON providerThread.provider_thread_id = turn.provider_thread_id
        WHERE turn.status = 'completed'
          AND attempt.status = 'completed'
          AND (run.status IS NULL OR run.status = 'completed')
          AND turn.completed_at >= ${DateTime.formatIso(from.value)}
          AND turn.completed_at < ${DateTime.formatIso(until.value)}
          AND turn.started_at < turn.completed_at
          AND json_extract(turn.payload_json, '$.turnTokenUsage.usageStatus') = 'complete'
          AND COALESCE(json_extract(turn.payload_json, '$.turnTokenUsage.localCommand'), 0) = 0
          AND json_extract(turn.payload_json, '$.turnTokenUsage.outputTokens') > 0
      )
      SELECT
        provider,
        model,
        mixedModels,
        SUM(outputTokens) AS outputTokens,
        SUM(durationMs) AS durationMs
      FROM samples
      GROUP BY 1, 2, 3
      ORDER BY 1, 2, 3
    `.pipe(NodeSqliteClient.readOnly);
  },
);

export function summarizeUsageOutputThroughput(
  rows: ReadonlyArray<UsageOutputThroughputRow>,
  input: UsageSummaryInput,
  modelAliases: ReadonlyMap<string, string>,
  scannedBuckets?: ReadonlyArray<{ readonly provider: string; readonly model: string }>,
): ReadonlyArray<ThroughputSample> | undefined {
  const knownAntigravityModels = new Set<string>();
  for (const bucket of scannedBuckets ?? []) {
    if (bucket.provider === "antigravity") knownAntigravityModels.add(bucket.model);
  }
  for (const [from, to] of modelAliases) {
    if (knownAntigravityModels.has(to)) knownAntigravityModels.add(from);
  }
  for (const selector of [
    ...(input.modelFilter?.include ?? []),
    ...(input.modelFilter?.exclude ?? []),
  ]) {
    if (selector.provider === undefined || selector.provider === "antigravity") {
      knownAntigravityModels.add(selector.model);
    }
  }
  const merged = new Map<
    string,
    {
      readonly provider: ThroughputSample["provider"];
      readonly model?: string;
      outputTokens: number;
      durationMs: number;
    }
  >();
  for (const row of rows) {
    if (row.durationMs <= 0 || !isUsageProvider(row.provider)) continue;
    const usageModel = (model: string) =>
      row.provider === "opencode"
        ? (parseOpenCodeModelSlug(model)?.modelID ?? model)
        : row.provider === "antigravity"
          ? matchAntigravityUsageModel(model, knownAntigravityModels)
          : model;
    const model = usageModel(row.model?.trim() ?? "");
    if (row.mixedModels !== null) {
      const models = decodeMixedModels(row.mixedModels);
      if (
        Option.isNone(models) ||
        !models.value.every((entry) =>
          keepsUsageRecord(input.modelFilter, { provider: row.provider, model: usageModel(entry) }),
        )
      )
        continue;
    } else if (!keepsUsageRecord(input.modelFilter, { provider: row.provider, model })) {
      continue;
    }
    const outputModel = model === "" ? undefined : (modelAliases.get(model) ?? model);
    const key = outputModel === undefined ? `${row.provider}\0` : `${row.provider}\0${outputModel}`;
    const existing = merged.get(key);
    if (existing !== undefined) {
      existing.outputTokens += row.outputTokens;
      existing.durationMs += row.durationMs;
    } else {
      merged.set(key, {
        provider: row.provider,
        ...(outputModel === undefined ? {} : { model: outputModel }),
        outputTokens: row.outputTokens,
        durationMs: row.durationMs,
      });
    }
  }
  return merged.size === 0 ? undefined : [...merged.values()];
}

// Thin convenience wrapper over readUsageOutputThroughputRows (which owns the span).
export const readUsageOutputThroughput = Effect.fnUntraced(function* (
  input: UsageSummaryInput,
  modelAliases: ReadonlyMap<string, string>,
  scannedBuckets?: ReadonlyArray<{ readonly provider: string; readonly model: string }>,
) {
  const rows = yield* readUsageOutputThroughputRows(input);
  return rows === undefined
    ? undefined
    : summarizeUsageOutputThroughput(rows, input, modelAliases, scannedBuckets);
});
