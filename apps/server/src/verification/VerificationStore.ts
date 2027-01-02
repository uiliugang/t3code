import {
  CommandId,
  MessageId,
  ThreadId,
  VerificationBlindReviewResult,
  VerificationAttempt,
  type VerificationAttemptId,
  VerificationCandidateManifest,
  VerificationError,
  VerificationRepoTarget,
  VerificationRun,
  VerificationTrack,
  type VerificationStartInput,
  type VerificationRunId,
  type VerificationRunStatus,
  WorkItemId,
  WorkItemParticipant,
  WorkItemVerificationSummary,
  WorkspaceCheckoutIdentity,
  VerificationSpec,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tracks from "./VerificationRepoTrackStore.ts";
import { approvalIdentity, isVerificationError } from "./VerificationCommandApprovals.ts";

const HostBindings = Schema.Array(
  Schema.Struct({
    ...VerificationRepoTarget.fields,
    cwd: Schema.NonEmptyString,
    identity: WorkspaceCheckoutIdentity,
    conversationOnly: Schema.optionalKey(Schema.Boolean),
  }),
);
const { repoTracks: _tracks, ...parentFields } = VerificationRun.fields;
const { modelSelection: _modelSelection, ...trackFields } = VerificationTrack.fields;
const TrackRow = Schema.Struct({
  ...trackFields,
  participant: Schema.fromJsonString(WorkItemParticipant),
  hostBindings: Schema.NullOr(Schema.fromJsonString(HostBindings)),
}).pipe(
  Schema.encodeKeys({
    trackId: "track_id",
    threadId: "thread_id",
    participant: "participant_json",
    hostBindings: "host_bindings_json",
    latestAttemptId: "latest_attempt_id",
    startedAt: "started_at",
    endedAt: "ended_at",
  }),
);
export type StoredTrack = typeof TrackRow.Type;
const encodeTrack = Schema.encodeEffect(TrackRow);
const decodeTrack = Schema.decodeUnknownEffect(TrackRow);
const runFields = {
  ...parentFields,
  requestKey: Schema.NonEmptyString,
  launchCommandId: Schema.NullOr(CommandId),
  initialMessageId: Schema.NullOr(MessageId),
  frozenSpec: Schema.fromJsonString(VerificationSpec),
  participant: Schema.NullOr(Schema.fromJsonString(WorkItemParticipant)),
  hostBindings: Schema.NullOr(Schema.fromJsonString(HostBindings)),
  baselineManifest: Schema.NullOr(Schema.fromJsonString(VerificationCandidateManifest)),
};
const runKeys = {
  parallelStrategy: "parallel_strategy",
  requestKey: "request_key",
  workItemId: "work_item_id",
  projectId: "project_id",
  repoIdentitiesHash: "repo_identities_hash",
  parentRunId: "parent_run_id",
  specRevision: "spec_revision",
  digestVersion: "digest_version",
  specHash: "spec_hash",
  frozenSpec: "frozen_spec_json",
  participant: "participant_json",
  launchCommandId: "launch_command_id",
  initialMessageId: "initial_message_id",
  threadId: "executor_thread_id",
  executorRunId: "executor_run_id",
  hostBindings: "host_bindings_json",
  baselineManifest: "baseline_manifest_json",
  baselineBundleSha: "baseline_bundle_sha",
  baselineMetricValue: "baseline_metric_value",
  bestAttemptId: "best_attempt_id",
  bestMetricValue: "best_metric_value",
  bestBundleSha: "best_bundle_sha",
  attemptCount: "attempt_count",
  consecutiveCodeFailures: "consecutive_code_failures",
  latestReasonCode: "latest_reason_code",
  pauseMessage: "pause_message",
  verifiedAttemptId: "verified_attempt_id",
  verifiedBundleSha: "verified_bundle_sha",
  staleReason: "stale_reason",
  deadlineAt: "deadline_at",
  stopRequestedAt: "stop_requested_at",
  startedAt: "started_at",
  updatedAt: "updated_at",
  endedAt: "ended_at",
} as const;
const RunRow = Schema.Struct(runFields).pipe(Schema.encodeKeys(runKeys));
const sameParticipant = Schema.toEquivalence(VerificationRun.fields.participant);
const decodeRunRow = Schema.decodeUnknownEffect(RunRow);
const decodeParent = (row: Record<string, unknown>) => {
  const { baseline_metric_value, best_attempt_id, best_metric_value, best_bundle_sha, ...rest } =
    row;
  return decodeRunRow({
    ...rest,
    ...(baseline_metric_value != null ? { baseline_metric_value } : {}),
    ...(best_attempt_id != null ? { best_attempt_id } : {}),
    ...(best_metric_value != null ? { best_metric_value } : {}),
    ...(best_bundle_sha != null ? { best_bundle_sha } : {}),
  });
};
const encodeRun = Schema.encodeEffect(RunRow);
export type StoredRun = typeof RunRow.Type & { readonly repoTracks?: readonly Tracks.RepoTrack[] };
export type NewRun = Pick<
  StoredRun,
  "id" | "requestKey" | "workItemId" | "projectId" | "specRevision" | "mode" | "deadlineAt"
> &
  Partial<
    Pick<
      StoredRun,
      | "repoTracks"
      | "participant"
      | "parentRunId"
      | "launchCommandId"
      | "initialMessageId"
      | "hostBindings"
      | "baselineManifest"
      | "baselineMetricValue"
      | "threadId"
    >
  > & {
    readonly spec: VerificationSpec;
    readonly tracks?: NonNullable<VerificationStartInput["tracks"]> & {
      readonly threadIds: ReadonlyArray<StoredTrack["threadId"]>;
    };
  };

const Patch = Schema.Struct({
  status: Schema.optionalKey(runFields.status),
  launchCommandId: Schema.optionalKey(runFields.launchCommandId),
  initialMessageId: Schema.optionalKey(runFields.initialMessageId),
  threadId: Schema.optionalKey(runFields.threadId),
  executorRunId: Schema.optionalKey(runFields.executorRunId),
  hostBindings: Schema.optionalKey(runFields.hostBindings),
  baselineManifest: Schema.optionalKey(runFields.baselineManifest),
  baselineBundleSha: Schema.optionalKey(runFields.baselineBundleSha),
  baselineMetricValue: runFields.baselineMetricValue,
  bestAttemptId: runFields.bestAttemptId,
  bestMetricValue: runFields.bestMetricValue,
  bestBundleSha: runFields.bestBundleSha,
  attemptCount: Schema.optionalKey(runFields.attemptCount),
  consecutiveCodeFailures: Schema.optionalKey(runFields.consecutiveCodeFailures),
  latestReasonCode: Schema.optionalKey(runFields.latestReasonCode),
  pauseMessage: Schema.optionalKey(runFields.pauseMessage),
  verifiedAttemptId: Schema.optionalKey(runFields.verifiedAttemptId),
  verifiedBundleSha: Schema.optionalKey(runFields.verifiedBundleSha),
  staleReason: Schema.optionalKey(runFields.staleReason),
  stopRequestedAt: Schema.optionalKey(runFields.stopRequestedAt),
  endedAt: Schema.optionalKey(runFields.endedAt),
}).pipe(Schema.encodeKeys(runKeys));
const encodePatch = Schema.encodeEffect(Patch);
const AttemptRow = Schema.Struct({
  ...VerificationAttempt.fields,
  blindReview: Schema.optionalKey(
    Schema.NullOr(Schema.fromJsonString(VerificationBlindReviewResult)),
  ),
  reviewThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  reviewCommandId: Schema.optionalKey(Schema.NullOr(CommandId)),
  reviewMessageId: Schema.optionalKey(Schema.NullOr(MessageId)),
  manifest: Schema.NullOr(Schema.fromJsonString(VerificationCandidateManifest)),
  changedPaths: Schema.fromJsonString(VerificationAttempt.fields.changedPaths),
  violatedPaths: Schema.fromJsonString(VerificationAttempt.fields.violatedPaths),
  checks: Schema.fromJsonString(VerificationAttempt.fields.checks),
  passed: Schema.NullOr(Schema.BooleanFromBit),
  kept: Schema.optionalKey(Schema.BooleanFromBit),
  logDir: Schema.NullOr(Schema.String),
}).pipe(
  Schema.encodeKeys({
    runId: "run_id",
    threadId: "thread_id",
    executorRunId: "executor_run_id",
    manifest: "manifest_json",
    blindReview: "blind_review_json",
    reviewThreadId: "review_thread_id",
    reviewCommandId: "review_command_id",
    reviewMessageId: "review_message_id",
    changedPaths: "changed_paths_json",
    violatedPaths: "violated_paths_json",
    checks: "checks_json",
    reasonCode: "reason_code",
    metricValue: "metric_value",
    decisionMessage: "decision_message",
    logDir: "log_dir",
    startedAt: "started_at",
    finishedAt: "finished_at",
  }),
);
const decodeAttemptRow = Schema.decodeUnknownEffect(AttemptRow);
const decodeAttempt = ({ kept, metric_value, ...row }: Record<string, unknown>) =>
  decodeAttemptRow({
    ...row,
    ...(kept != null ? { kept } : {}),
    ...(kept != null || metric_value != null ? { metric_value } : {}),
  });
const encodeAttempt = Schema.encodeEffect(AttemptRow);
const encodeIds = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(WorkItemId)));
const decodeSummary = Schema.decodeUnknownEffect(
  Schema.Struct({
    ...WorkItemVerificationSummary.fields,
    workItemId: WorkItemId,
    stale: Schema.BooleanFromBit,
  }),
);
type Query<A> = Effect.Effect<A, VerificationError>;
export type StoredAttempt = typeof AttemptRow.Type;
export type AttemptUpdate = Omit<StoredAttempt, "logDir"> & { logDir?: string | null };

export class VerificationStore extends Context.Service<
  VerificationStore,
  {
    readonly listTracks: (id: VerificationRunId) => Query<ReadonlyArray<StoredTrack>>;
    readonly saveTrack: (id: VerificationRunId, track: StoredTrack) => Query<void>;
    readonly getRun: (id: VerificationRunId) => Query<StoredRun | undefined>;
    readonly getRunByRequestKey: (key: string) => Query<StoredRun | undefined>;
    readonly getActiveRunForWorkItem: (id: WorkItemId) => Query<StoredRun | undefined>;
    readonly getLatestRunForWorkItem: (id: WorkItemId) => Query<StoredRun | undefined>;
    readonly listTerminalRunsForWorkItem: (id: WorkItemId) => Query<ReadonlyArray<StoredRun>>;
    readonly getLatestSummariesByWorkItemIds: (
      ids: ReadonlyArray<WorkItemId>,
    ) => Query<ReadonlyMap<WorkItemId, WorkItemVerificationSummary>>;
    readonly listActiveRunsForRecovery: () => Query<ReadonlyArray<StoredRun>>;
    readonly createRun: (input: NewRun) => Query<StoredRun>;
    readonly transitionRun: (input: {
      runId: VerificationRunId;
      expectedStatus: VerificationRunStatus;
      expectedVersion: number;
      patch: typeof Patch.Type;
    }) => Query<StoredRun>;
    readonly markRunsStaleForWorkItem: (input: {
      workItemId: WorkItemId;
      reason: NonNullable<StoredRun["staleReason"]>;
      now: string;
    }) => Query<void>;
    readonly upsertAttempt: (attempt: AttemptUpdate) => Query<StoredAttempt>;
    readonly getAttempt: (id: VerificationAttemptId) => Query<StoredAttempt | undefined>;
    readonly listAttempts: (input: {
      runId: VerificationRunId;
      cursor?: number;
      limit?: number;
    }) => Query<ReadonlyArray<StoredAttempt>>;
  }
>()("t3/verification/VerificationStore") {}

const failed = (cause: unknown) =>
  isVerificationError(cause)
    ? cause
    : new VerificationError({
        code: "persistence",
        message: "Could not access verification records.",
        cause,
      });
const conflict = () =>
  new VerificationError({
    code: "conflict",
    message: "The verification run changed or another run is active.",
  });
const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tracks = yield* Tracks.make;
  const decodeRun = Effect.fn("VerificationStore.decodeRun")(function* (
    row: Record<string, unknown>,
  ): Effect.fn.Return<StoredRun, VerificationError> {
    const parent = yield* decodeParent(row).pipe(Effect.mapError(failed));
    if (parent.threadId) return parent;
    const repoTracks = yield* tracks.list(parent.id);
    return repoTracks.length ? { ...parent, repoTracks } : parent;
  });
  const active = sql`status IN ('queued','preparing','agent_running','checkpoint_wait','checking','reviewing','finalizing','paused','stopping')`;
  const getRunByRequestKey = Effect.fn("VerificationStore.getRunByRequestKey")(function* (
    key: string,
  ) {
    const [row] = yield* sql`SELECT * FROM verification_runs WHERE request_key = ${key}`;
    return row && (yield* decodeRun(row));
  }, Effect.mapError(failed));
  const listTracks = Effect.fn("VerificationStore.listTracks")(function* (id: VerificationRunId) {
    const rows =
      yield* sql`SELECT * FROM verification_parallel_tracks WHERE run_id = ${id} ORDER BY label`;
    return yield* Effect.forEach(rows, (row) => decodeTrack(row));
  }, Effect.mapError(failed));
  return VerificationStore.of({
    listTracks,
    saveTrack: Effect.fn("VerificationStore.saveTrack")(function* (id, track) {
      const row = yield* encodeTrack(track);
      const updated = yield* sql`UPDATE verification_parallel_tracks
        SET ${sql.update(row, ["track_id", "label", "participant_json", "thread_id", "started_at"])}
        WHERE run_id = ${id} AND track_id = ${track.trackId} RETURNING track_id`;
      if (!updated.length) return yield* conflict();
    }, Effect.mapError(failed)),
    getRunByRequestKey,
    getRun: Effect.fn("VerificationStore.getRun")(function* (id) {
      const [row] = yield* sql`SELECT * FROM verification_runs WHERE id = ${id}`;
      return row && (yield* decodeRun(row));
    }, Effect.mapError(failed)),
    getActiveRunForWorkItem: Effect.fn("VerificationStore.getActiveRunForWorkItem")(function* (id) {
      const [row] =
        yield* sql`SELECT * FROM verification_runs WHERE work_item_id = ${id} AND ${active}`;
      return row && (yield* decodeRun(row));
    }, Effect.mapError(failed)),
    getLatestRunForWorkItem: Effect.fn("VerificationStore.getLatestRunForWorkItem")(function* (id) {
      const [row] =
        yield* sql`SELECT * FROM verification_runs WHERE work_item_id = ${id} ORDER BY updated_at DESC, rowid DESC LIMIT 1`;
      return row && (yield* decodeRun(row));
    }, Effect.mapError(failed)),
    listTerminalRunsForWorkItem: Effect.fn("VerificationStore.listTerminalRunsForWorkItem")(
      function* (id) {
        const rows =
          yield* sql`SELECT * FROM verification_runs WHERE work_item_id = ${id} AND status IN ('passed','failed','cancelled') ORDER BY updated_at DESC, rowid DESC`;
        return yield* Effect.forEach(rows, (row) => decodeRun(row));
      },
      Effect.mapError(failed),
    ),
    getLatestSummariesByWorkItemIds: Effect.fn("VerificationStore.getLatestSummariesByWorkItemIds")(
      function* (ids) {
        const summaries = new Map<WorkItemId, WorkItemVerificationSummary>();
        if (!ids.length) return summaries;
        const rows = yield* sql`
        SELECT work_item_id AS workItemId, id AS runId, mode, parent_run_id AS parentRunId,
          executor_thread_id AS threadId, spec_revision AS specRevision, status, attempt_count AS attemptCount,
          latest_reason_code AS latestReasonCode, verified_attempt_id AS verifiedAttemptId,
          verified_bundle_sha AS verifiedBundleSha, stale_reason AS staleReason, updated_at AS updatedAt,
          CASE WHEN mode = 'verify_only' THEN 1 ELSE json_extract(frozen_spec_json, '$.budget.maxAttempts') END AS maxAttempts,
          json_array_length(frozen_spec_json, '$.repositories') AS repoCount, stale_reason IS NOT NULL AS stale
        FROM verification_runs WHERE rowid IN (
          SELECT (SELECT rowid FROM verification_runs WHERE work_item_id = requested.value
            ORDER BY updated_at DESC, rowid DESC LIMIT 1)
          FROM json_each(${yield* encodeIds(ids)}) AS requested
        )`;
        for (const row of rows) {
          const { workItemId, ...summary } = yield* decodeSummary(row);
          summaries.set(workItemId, summary);
        }
        return summaries;
      },
      Effect.mapError(failed),
    ),
    listActiveRunsForRecovery: Effect.fn("VerificationStore.listActiveRunsForRecovery")(
      function* () {
        const rows = yield* sql`SELECT * FROM verification_runs WHERE ${active}`;
        return yield* Effect.forEach(rows, (row) => decodeRun(row));
      },
      Effect.mapError(failed),
    ),
    createRun: Effect.fn("VerificationStore.createRun")(function* (input) {
      const identity = yield* approvalIdentity(input);
      const now = yield* nowIso;
      const record = yield* encodeRun({
        ...identity,
        ...(input.tracks ? { parallelStrategy: input.tracks.strategy } : {}),
        id: input.id,
        requestKey: input.requestKey,
        workItemId: input.workItemId,
        specRevision: input.specRevision,
        mode: input.mode,
        parentRunId: input.parentRunId ?? null,
        participant: input.participant ?? null,
        launchCommandId: input.launchCommandId ?? null,
        initialMessageId: input.initialMessageId ?? null,
        threadId: input.threadId ?? null,
        executorRunId: null,
        hostBindings: input.hostBindings ?? null,
        baselineManifest: input.baselineManifest ?? null,
        ...(input.baselineMetricValue !== undefined
          ? { baselineMetricValue: input.baselineMetricValue }
          : {}),
        baselineBundleSha: input.baselineManifest?.baselineBundleSha ?? null,
        version: 1,
        status: "queued",
        attemptCount: 0,
        consecutiveCodeFailures: 0,
        latestReasonCode: null,
        pauseMessage: null,
        verifiedAttemptId: null,
        verifiedBundleSha: null,
        staleReason: null,
        deadlineAt: input.deadlineAt,
        stopRequestedAt: null,
        startedAt: now,
        updatedAt: now,
        endedAt: null,
      });
      const [row] =
        yield* sql`INSERT INTO verification_runs ${sql.insert(record)} ON CONFLICT DO NOTHING RETURNING *`;
      if (row) {
        if (input.repoTracks?.length) yield* tracks.insert(input.id, input.repoTracks);
        if (input.tracks) {
          for (const [index, participant] of input.tracks.participants.entries()) {
            const label = String.fromCharCode(65 + index);
            const track = yield* encodeTrack({
              trackId: input.id + "-" + label,
              label,
              threadId: input.tracks.threadIds[index]!,
              participant,
              hostBindings: null,
              status: "queued",
              latestAttemptId: null,
              startedAt: now,
              endedAt: null,
            });
            yield* sql`INSERT INTO verification_parallel_tracks ${sql.insert({ ...track, run_id: input.id })}`;
          }
        }
        return yield* decodeRun(row);
      }
      const prior = yield* getRunByRequestKey(input.requestKey);
      if (
        !prior ||
        prior.workItemId !== input.workItemId ||
        prior.specRevision !== input.specRevision ||
        prior.specHash !== identity.specHash ||
        prior.mode !== input.mode ||
        (input.mode === "verify_only" && prior.threadId !== input.threadId) ||
        (prior.parallelStrategy ?? undefined) !== input.tracks?.strategy ||
        (input.tracks &&
          !Schema.toEquivalence(Schema.Array(WorkItemParticipant))(
            (yield* listTracks(prior.id)).map((track) => track.participant),
            input.tracks.participants,
          )) ||
        !sameParticipant(prior.participant, input.participant ?? null) ||
        prior.repoTracks?.length !== input.repoTracks?.length ||
        prior.repoTracks?.some(
          (track) =>
            !sameParticipant(
              track.participant,
              input.repoTracks?.find((t) => t.repoKey === track.repoKey)?.participant ?? null,
            ),
        ) ||
        prior.parentRunId !== (input.parentRunId ?? null)
      )
        return yield* conflict();
      return prior;
    }, Effect.mapError(failed)),
    transitionRun: Effect.fn("VerificationStore.transitionRun")(function* ({
      runId,
      expectedStatus,
      expectedVersion,
      patch,
    }) {
      const updates = yield* encodePatch(patch);
      const [row] = yield* sql`
        UPDATE verification_runs SET ${sql.update({ ...updates, updated_at: yield* nowIso })}, version = version + 1
        WHERE id = ${runId} AND status = ${expectedStatus} AND version = ${expectedVersion} RETURNING *`;
      if (!row) return yield* conflict();
      if (patch.status === "cancelled" || patch.status === "failed") {
        yield* sql`UPDATE verification_repo_tracks SET status=${patch.status},updated_at=${yield* nowIso} WHERE run_id=${runId}`;
      }
      return yield* decodeRun(row);
    }, Effect.mapError(failed)),
    markRunsStaleForWorkItem: Effect.fn("VerificationStore.markRunsStaleForWorkItem")(function* ({
      workItemId,
      reason,
      now,
    }) {
      yield* sql`
        UPDATE verification_runs SET stale_reason = ${reason}, updated_at = ${now}, version = version + 1,
          stop_requested_at = CASE WHEN ${active} THEN COALESCE(stop_requested_at, ${now}) ELSE stop_requested_at END,
          status = CASE WHEN ${active} THEN 'stopping' ELSE status END
        WHERE work_item_id = ${workItemId}
          AND (stale_reason IS NOT ${reason} OR (${active} AND status <> 'stopping'))`;
    }, Effect.mapError(failed)),
    upsertAttempt: Effect.fn("VerificationStore.upsertAttempt")(function* (attempt) {
      const encoded = yield* encodeAttempt({ ...attempt, logDir: attempt.logDir ?? null });
      const record = {
        ...encoded,
        kept: encoded.kept ?? null,
        metric_value: encoded.metric_value ?? null,
      };
      const [row] = yield* sql`
        INSERT INTO verification_attempts ${sql.insert(record)}
        ON CONFLICT(run_id,sequence) DO UPDATE SET ${sql.update(record, ["id", "run_id", "sequence", "log_dir"])},
          log_dir = COALESCE(excluded.log_dir, verification_attempts.log_dir)
        WHERE id = excluded.id RETURNING *`;
      if (!row) return yield* conflict();
      return yield* decodeAttempt(row);
    }, Effect.mapError(failed)),
    getAttempt: Effect.fn("VerificationStore.getAttempt")(function* (id) {
      const [row] = yield* sql`SELECT * FROM verification_attempts WHERE id = ${id}`;
      return row && (yield* decodeAttempt(row));
    }, Effect.mapError(failed)),
    listAttempts: Effect.fn("VerificationStore.listAttempts")(function* ({
      runId,
      cursor = 0,
      limit = 20,
    }) {
      const rows =
        yield* sql`SELECT * FROM verification_attempts WHERE run_id = ${runId} AND sequence > ${cursor} ORDER BY sequence LIMIT ${Math.min(20, Math.max(1, limit))}`;
      return yield* Effect.forEach(rows, (row) => decodeAttempt(row));
    }, Effect.mapError(failed)),
  });
});
export const layer = Layer.effect(VerificationStore, make);
