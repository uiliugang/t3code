import * as Schema from "effect/Schema";
import * as Parallel from "./VerificationParallelTracks.ts";
import { trackDetails } from "./parallelTrackResources.ts";
import * as DateTime from "effect/DateTime";
import {
  CommandId,
  MessageId,
  ThreadId,
  VerificationAttemptId,
  VerificationError,
  VerificationRunId,
  type VerificationAttempt,
  type VerificationInspectProjectInput,
  type VerificationInspectProjectResult,
  type VerificationGetAttemptLogInput,
  type VerificationGetAttemptLogResult,
  type VerificationGetRunInput,
  type VerificationGetRunResult,
  type VerificationListAttemptsResult,
  type VerificationReverifyInput,
  type VerificationRunActionInput,
  VerificationStartInput,
  type VerificationSuggestSpecInput,
  type VerificationSuggestSpecResult,
  type WorkItemError,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkItems from "../work-items/WorkItemService.ts";
import * as RepoTracks from "./VerificationRepoTracks.ts";
import { executionRuns, validAssignment } from "./repoTrack.ts";
import * as Review from "./VerificationBlindReview.ts";
import {
  VerificationCommandApprovals,
  isVerificationError,
} from "./VerificationCommandApprovals.ts";
import * as Drafts from "./VerificationDrafts.ts";
import { sanitizeVerificationDiagnostic } from "./VerificationExecutor.ts";
import * as Store from "./VerificationStore.ts";
import * as Materializer from "./VerificationWorkspaceMaterializer.ts";
import { decideVerificationAttempt } from "./decide.ts";
import { evaluateOptimization, improvesMetric } from "./optimization.ts";
import { computeRepoKeyHash } from "./hash.ts";

type Query<T = VerificationGetRunResult> = Effect.Effect<T, VerificationError>;
type Action = (input: VerificationRunActionInput) => Query;
type Run = Store.StoredRun;
type Patch = Parameters<Store.VerificationStore["Service"]["transitionRun"]>[0]["patch"];
export class VerificationService extends Context.Service<
  VerificationService,
  {
    readonly start: (input: VerificationStartInput) => Query;
    readonly reverify: (input: VerificationReverifyInput) => Query;
    readonly resume: Action;
    readonly pause: Action;
    readonly cancel: Action;
    readonly inspectProject: (
      input: VerificationInspectProjectInput,
    ) => Query<VerificationInspectProjectResult>;
    readonly suggestSpec: (
      input: VerificationSuggestSpecInput,
    ) => Query<VerificationSuggestSpecResult>;
    readonly getRun: (input: VerificationGetRunInput) => Query;
    readonly listAttempts: (
      input: VerificationGetRunInput,
    ) => Query<VerificationListAttemptsResult>;
    readonly getAttemptLog: (
      input: VerificationGetAttemptLogInput,
    ) => Query<VerificationGetAttemptLogResult>;
    readonly subscribeRun: (
      input: VerificationGetRunInput,
    ) => Stream.Stream<VerificationGetRunResult, VerificationError>;
    readonly recover: Query<void>;
  }
>()("t3/verification/VerificationService") {}

const itemError = (cause: WorkItemError) =>
  new VerificationError({ code: cause.code, message: cause.message, cause });
const conflict = new VerificationError({
  code: "conflict",
  message: "Verification has changed. Refresh the run.",
});
const isStartInput = Schema.is(VerificationStartInput);
const terminal = (run: Run) => ["passed", "failed", "cancelled"].includes(run.status);
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const attemptId = (run: Run, n: number) => VerificationAttemptId.make(run.id + "-" + n);
const pausedWithoutCandidate = (attempt: VerificationAttempt | undefined) =>
  attempt?.decision === "pause" &&
  attempt.reasonCode === "candidate_incomplete" &&
  !attempt.manifest;
const clampMessage = (message: string | null | undefined) =>
  sanitizeVerificationDiagnostic(message, 1000);
const make = Effect.gen(function* () {
  const store = yield* Store.VerificationStore;
  const approvals = yield* VerificationCommandApprovals;
  const items = yield* WorkItems.WorkItemService;
  const workspaces = yield* Materializer.VerificationWorkspaceMaterializer;
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const tracks = yield* RepoTracks.make;
  const { checks, executor } = tracks;
  const reviewer = yield* Review.make;
  const drafts = yield* Drafts.make;
  const fibers = yield* FiberMap.make<VerificationRunId, void, never>();
  const runLocks = yield* KeyedLock.make<VerificationRunId>();
  const updates = yield* PubSub.unbounded<VerificationRunId>();
  const read = Effect.fn("VerificationService.read")(function* (id: VerificationRunId) {
    const run = yield* store.getRun(id);
    if (!run)
      return yield* new VerificationError({
        code: "not_found",
        message: "Verification run not found.",
      });
    return run;
  });
  const changed = Effect.fn("VerificationService.changed")(function* (run: Run) {
    yield* PubSub.publish(updates, run.id);
    yield* items.notifyVerificationChanged();
    return run;
  });
  const parallel = yield* Parallel.make(read, changed);
  const transition = Effect.fn("VerificationService.transition")(function* (
    run: Run,
    patch: Patch,
    attempt?: Store.AttemptUpdate,
  ) {
    const rotateTracks =
      run.repoTracks && patch.hostBindings === null && patch.threadId === undefined;
    const update = Effect.gen(function* () {
      if (rotateTracks && run.repoTracks) {
        for (const track of run.repoTracks) {
          const threadId = ThreadId.make(yield* random.uuidV4());
          yield* tracks.update(run, {
            ...track,
            threadId,
            launchCommandId: CommandId.make(`verification:${run.id}:${threadId}:launch`),
          });
        }
      }
      return yield* store.transitionRun({
        runId: run.id,
        expectedVersion: run.version,
        expectedStatus: run.status,
        patch,
      });
    });
    const next = yield* attempt || rotateTracks
      ? sql
          .withTransaction(
            attempt ? update.pipe(Effect.tap(() => store.upsertAttempt(attempt))) : update,
          )
          .pipe(
            Effect.mapError((cause) =>
              isVerificationError(cause)
                ? cause
                : new VerificationError({
                    code: "persistence",
                    message: "Verification transition failed.",
                    cause,
                  }),
            ),
          )
      : update;
    return yield* changed(next);
  });
  const enqueueRunArtifactsCleanup = Effect.fn("VerificationService.enqueueRunArtifactsCleanup")(
    function* (
      run: Run,
      options: {
        readonly keepVerifiedRefs?: boolean;
        readonly includeLogDir?: boolean;
        readonly baselineOnly?: boolean;
      },
    ) {
      const entries: Materializer.VerificationResourceCleanupEntry[] = [];
      if (run.hostBindings?.length) {
        const attempts = options.baselineOnly
          ? []
          : yield* store.listAttempts({ runId: run.id, limit: 20 });
        const keepRefs = new Set<string>();
        if (options.keepVerifiedRefs) {
          for (const snap of run.baselineManifest?.repoSnapshots ?? []) {
            keepRefs.add(snap.checkpointRef);
          }
          const verified = attempts.find((entry) => entry.id === run.verifiedAttemptId);
          for (const snap of verified?.manifest?.repoSnapshots ?? []) {
            keepRefs.add(snap.checkpointRef);
          }
        }
        const maxSequence = options.baselineOnly
          ? 0
          : Math.min(
              run.frozenSpec.budget.maxAttempts,
              Math.max(run.attemptCount + 1, ...attempts.map((a) => a.sequence)),
            );
        for (const binding of run.hostBindings) {
          const repoHash = computeRepoKeyHash(binding.repoKey);
          for (let seq = run.mode === "verify_only" ? 1 : 0; seq <= maxSequence; seq++) {
            const refName = `refs/t3/verification/${run.id}/${repoHash}/attempt-${seq}`;
            if (!keepRefs.has(refName))
              entries.push({ kind: "git_ref", targetPath: binding.identity.commonDir, refName });
          }
        }
      }
      if (options.includeLogDir) {
        entries.push({ kind: "log_dir" });
      }
      if (entries.length === 0) return;
      yield* workspaces.registerRunCleanups(run.id, entries);
    },
  );
  const reclaimRunArtifacts = (run: Run) =>
    workspaces.reclaimPendingCleanups(run.id).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Verification artifact cleanup deferred", {
          runId: run.id,
          code: error.code,
        }),
      ),
    );
  const registerRunArtifactsCleanup = Effect.fn("VerificationService.registerRunArtifactsCleanup")(
    function* (run: Run, options: Parameters<typeof enqueueRunArtifactsCleanup>[1]) {
      yield* enqueueRunArtifactsCleanup(run, options);
      yield* reclaimRunArtifacts(run);
    },
  );
  const discardUnpublishedRefs = Effect.fn("VerificationService.discardUnpublishedRefs")(
    function* (run: Run, sequence: number) {
      const entries = (run.hostBindings ?? []).map(({ repoKey, identity }) => ({
        kind: "git_ref" as const,
        targetPath: identity.commonDir,
        refName: `refs/t3/verification/${run.id}/${computeRepoKeyHash(repoKey)}/attempt-${sequence}`,
      }));
      yield* workspaces.registerRunCleanups(run.id, entries);
      yield* workspaces.reclaimPendingCleanups(run.id);
    },
    Effect.catch(() => Effect.logWarning("Verification ref rollback deferred")),
  );
  const cleanupSupersededRuns = Effect.fn("VerificationService.cleanupSupersededRuns")(function* (
    current: Run,
    preserveRunIds: ReadonlySet<VerificationRunId>,
  ) {
    const priorRuns = yield* store.listTerminalRunsForWorkItem(current.workItemId);
    for (const prior of priorRuns) {
      if (
        prior.id === current.id ||
        preserveRunIds.has(prior.id) ||
        prior.startedAt > current.startedAt
      )
        continue;
      yield* registerRunArtifactsCleanup(prior, { includeLogDir: true }).pipe(Effect.ignore);
    }
  });
  const finishStop = Effect.fn("VerificationService.finishStop")(function* (run: Run) {
    if (run.status !== "stopping") return run;
    if (run.parallelStrategy) run = yield* parallel.retire(run, true);
    else {
      yield* reviewer.interrupt(run.id);
      yield* tracks.interrupt(run);
      yield* tracks.cleanup(run);
    }
    yield* workspaces.reclaimPendingCleanups(run.id).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Verification cleanup deferred during stop", {
          runId: run.id,
          code: error.code,
        }),
      ),
    );
    const preservedTimeoutReason =
      run.latestReasonCode === "budget_exhausted" ||
      run.latestReasonCode === "check_timed_out" ||
      run.latestReasonCode === "environment_blocked"
        ? run.latestReasonCode
        : null;
    const reason =
      run.staleReason === "spec_changed" ? "spec_changed" : (preservedTimeoutReason ?? "cancelled");
    const parentStale =
      run.staleReason === "spec_changed"
        ? ("spec_changed" as const)
        : ("workspace_changed" as const);
    const endedAt = iso(yield* Clock.currentTimeMillis);
    const cancelled = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (run.mode === "verify_only" && run.parentRunId) {
            const parent = yield* store.getRun(run.parentRunId);
            if (parent && parent.status === "passed" && parent.staleReason !== parentStale) {
              yield* store.transitionRun({
                runId: parent.id,
                expectedStatus: parent.status,
                expectedVersion: parent.version,
                patch: { staleReason: parentStale },
              });
            }
          }
          const stopped = yield* store.transitionRun({
            runId: run.id,
            expectedVersion: run.version,
            expectedStatus: run.status,
            patch: {
              status: "cancelled",
              pauseMessage: null,
              latestReasonCode: reason,
              ...(run.mode === "verify_only" && run.staleReason !== "spec_changed"
                ? { staleReason: "workspace_changed" as const }
                : {}),
              endedAt,
            },
          });
          if (!stopped.parallelStrategy) yield* enqueueRunArtifactsCleanup(stopped, {});
          return stopped;
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isVerificationError(cause)
            ? cause
            : new VerificationError({
                code: "persistence",
                message: "Verification cancellation transition failed.",
                cause,
              }),
        ),
      );
    yield* changed(cancelled);
    if (cancelled.parentRunId) yield* PubSub.publish(updates, cancelled.parentRunId);
    yield* reclaimRunArtifacts(cancelled);
    return cancelled;
  });
  const finish = Effect.fn("VerificationService.finish")(function* (
    run: Run,
    decided: VerificationAttempt,
    lastAttempt?: VerificationAttempt,
  ) {
    if (decided.decision === "accept_for_review")
      yield* checks.authorize(run.projectId, run.frozenSpec);
    const finished = yield* items
      .finishVerification({
        workItemId: run.workItemId,
        runId: run.id,
        expectedRunVersion: run.version,
        attempt: decided,
        ...(lastAttempt ? { lastAttempt } : {}),
        status: decided.decision === "stop" ? "failed" : "passed",
      })
      .pipe(Effect.mapError(itemError));
    yield* PubSub.publish(updates, run.id);
    if (run.parentRunId) {
      yield* PubSub.publish(updates, run.parentRunId);
      if (finished.status === "passed")
        yield* workspaces.reclaimPendingCleanups(run.parentRunId).pipe(Effect.ignore);
    }
    if (finished.status === "failed" && !finished.baselineManifest) {
      yield* tracks.cleanup(finished);
    }
    yield* registerRunArtifactsCleanup(finished, {
      keepVerifiedRefs: finished.status === "passed",
    }).pipe(Effect.ignore);
    return finished;
  });
  const optimize = Effect.fn("VerificationService.optimize")(function* (
    run: Run,
    attempt: VerificationAttempt,
  ) {
    const { optimization, budget } = run.frozenSpec;
    const { baselineManifest, bestMetricValue } = run;
    if (!optimization || !baselineManifest || bestMetricValue === undefined) return yield* conflict;
    const best = run.bestAttemptId ? yield* store.getAttempt(run.bestAttemptId) : undefined;
    if (
      run.bestAttemptId &&
      (!best?.kept ||
        !best.manifest ||
        best.runId !== run.id ||
        best.metricValue !== bestMetricValue ||
        best.manifest.candidateBundleSha !== run.bestBundleSha)
    )
      return yield* new VerificationError({
        code: "execution",
        reasonCode: "candidate_incomplete",
        message: "Best checkpoint is unavailable.",
      });
    yield* checks.authorize(run.projectId, run.frozenSpec);
    const deadline = Date.parse(run.deadlineAt);
    const { value, kept, targetReached, reasonCode } = evaluateOptimization(
      optimization,
      attempt,
      bestMetricValue,
      run.frozenSpec.checks.map((check) => check.id),
      yield* Clock.currentTimeMillis,
      deadline,
      budget.attemptTimeoutMinutes,
    );
    if (!attempt.manifest) {
      // Without a candidate we cannot distinguish user edits from the executor's changes.
      if (!pausedWithoutCandidate(attempt))
        return yield* new VerificationError({
          code: "execution",
          reasonCode: "candidate_incomplete",
          message:
            "No candidate snapshot was captured. Restore the best snapshot or baseline before resuming. Otherwise the run will fail and keep your edits.",
        });
      const expected = best ?? { ...attempt, manifest: baselineManifest };
      if ((yield* executor.driftedRepositories(run, expected)).length)
        return yield* finish(run, {
          ...attempt,
          decision: "stop",
          decisionMessage:
            "The workspace differs from the last kept tree or baseline. Edits were preserved.",
          finishedAt: iso(yield* Clock.currentTimeMillis),
        });
    } else if (!kept) {
      yield* executor.restoreBest(run, best?.manifest ?? baselineManifest, attempt.manifest);
    }
    const finishedAt = yield* Clock.currentTimeMillis;
    const done = attempt.sequence >= budget.maxAttempts || finishedAt >= deadline || targetReached;
    const decisionMessage = clampMessage(
      attempt.manifest
        ? `${kept ? "Keep" : "Revert"}: metric ${value ?? "unavailable"}, previous best ${bestMetricValue}. ${reasonCode ?? (kept ? "Improved." : "Insufficient improvement.")} ${attempt.decisionMessage ?? ""}`
        : "No candidate snapshot was captured. The workspace matches the last kept tree or baseline.",
    );
    const decided: VerificationAttempt = {
      ...attempt,
      metricValue: value,
      kept,
      decisionMessage,
      reasonCode,
      phase: "decided",
      decision: done ? (kept ? "accept_for_review" : "stop") : "rework",
      passed: kept,
      finishedAt: iso(finishedAt),
    };
    if (done) {
      const winner = kept ? decided : best;
      if (!winner) return yield* finish(run, { ...decided, reasonCode: "budget_exhausted" });
      return yield* finish(
        run,
        { ...winner, decision: "accept_for_review" },
        kept ? undefined : decided,
      );
    }
    const consecutiveCodeFailures =
      reasonCode &&
      ["check_failed", "check_timed_out", "output_guard_failed", "no_changes"].includes(reasonCode)
        ? run.consecutiveCodeFailures + 1
        : 0;
    const pause = consecutiveCodeFailures >= budget.maxConsecutiveFailures;
    return yield* transition(
      run,
      {
        status: pause ? "paused" : "agent_running",
        attemptCount: attempt.sequence,
        executorRunId: null,
        pauseMessage: pause ? decisionMessage : null,
        latestReasonCode: reasonCode,
        consecutiveCodeFailures,
        ...(kept && value !== null && attempt.manifest
          ? {
              bestAttemptId: attempt.id,
              bestMetricValue: value,
              bestBundleSha: attempt.manifest.candidateBundleSha,
            }
          : {}),
      },
      pause ? { ...decided, decision: "pause" } : decided,
    );
  });
  const finalize = Effect.fn("VerificationService.finalize")(function* (
    run: Run,
    attempt: VerificationAttempt,
  ) {
    if (
      run.mode === "optimize" &&
      run.baselineMetricValue !== undefined &&
      (attempt.reasonCode === null ||
        (run.status === "finalizing" && pausedWithoutCandidate(attempt)) ||
        [
          "budget_exhausted",
          "check_timed_out",
          "check_failed",
          "output_guard_failed",
          "no_changes",
          "protected_path_changed",
        ].includes(attempt.reasonCode))
    ) {
      const result = yield* Effect.result(optimize(run, attempt));
      if (result._tag === "Success") return result.success;
      const error = result.failure;
      if (error.code === "conflict" || error.code === "persistence") return yield* error;
      if (
        error.reasonCode !== "approval_revoked" &&
        error.reasonCode !== "workspace_changed" &&
        error.reasonCode !== "candidate_incomplete"
      )
        return yield* transition(run, {
          status: "paused",
          latestReasonCode: error.reasonCode ?? "infrastructure_error",
          pauseMessage: clampMessage(error.message),
        });
      attempt = { ...attempt, reasonCode: error.reasonCode, decisionMessage: error.message };
    }
    if (run.mode === "verify_only" && run.frozenSpec.optimization && !attempt.reasonCode) {
      const spec = run.frozenSpec.optimization;
      const previous = run.parentRunId
        ? (yield* store.getRun(run.parentRunId))?.bestMetricValue
        : undefined;
      if (
        !improvesMetric(spec, attempt.metricValue, run.baselineMetricValue) ||
        previous === undefined ||
        attempt.metricValue == null ||
        (spec.direction === "minimize"
          ? attempt.metricValue > previous
          : attempt.metricValue < previous)
      )
        attempt = {
          ...attempt,
          reasonCode: "output_guard_failed",
          decisionMessage: "The metric did not reproduce the verified improvement.",
        };
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const { decision, reasonCode, consecutiveCodeFailures } = decideVerificationAttempt({
      mode: run.mode,
      reasonCode: attempt.reasonCode,
      previousReasonCode: run.latestReasonCode,
      consecutiveCodeFailures: run.consecutiveCodeFailures,
      attemptCount: attempt.sequence,
      budget: run.frozenSpec.budget,
      nowMs,
      deadlineMs: Date.parse(run.deadlineAt),
    });
    const decisionMessage = clampMessage(
      run.mode === "optimize" && reasonCode === "workspace_changed"
        ? `${attempt.decisionMessage ?? "Workspace changed."} Automatic rollback was stopped.`
        : attempt.decisionMessage,
    );
    const decided: VerificationAttempt = {
      ...attempt,
      phase: "decided",
      decision,
      decisionMessage,
      passed: decision === "accept_for_review",
      reasonCode,
      finishedAt: iso(nowMs),
    };
    if (decision === "stop" && run.repoTracks && run.mode === "agent_loop") {
      const interrupted = yield* Effect.result(tracks.interrupt(run));
      if (interrupted._tag === "Failure")
        return yield* transition(run, {
          status: "stopping",
          stopRequestedAt: iso(nowMs),
          latestReasonCode: reasonCode,
        });
    }
    if (decision === "stop" || decision === "accept_for_review") {
      return yield* finish(run, decided);
    }
    const advance = decision === "rework" || consecutiveCodeFailures > run.consecutiveCodeFailures;
    return yield* transition(
      run,
      {
        status: decision === "pause" ? "paused" : "agent_running",
        pauseMessage: decision === "pause" ? decisionMessage : null,
        latestReasonCode: reasonCode,
        consecutiveCodeFailures,
        ...(advance ? { attemptCount: attempt.sequence, executorRunId: null } : {}),
      },
      decided,
    );
  });
  const stopOnUnsettledInterrupt = Effect.fn("VerificationService.stopOnUnsettledInterrupt")(
    function* (run: Run, reasonCode: VerificationAttempt["reasonCode"]) {
      return yield* transition(run, {
        status: "stopping",
        stopRequestedAt: run.stopRequestedAt ?? iso(yield* Clock.currentTimeMillis),
        latestReasonCode: reasonCode,
      });
    },
  );
  const step = Effect.fn("VerificationService.step")(function* (
    run: Run,
    attempt: Store.AttemptUpdate,
    recovering: boolean,
  ): Effect.fn.Return<Run, VerificationError> {
    const deadline = Math.min(
      Date.parse(run.deadlineAt),
      Date.parse(attempt.startedAt) + run.frozenSpec.budget.attemptTimeoutMinutes * 60000,
    );
    const remaining = deadline - (yield* Clock.currentTimeMillis);
    if (run.status === "checking" && recovering) {
      yield* discardUnpublishedRefs(run, attempt.sequence);
      return yield* finalize(run, { ...attempt, reasonCode: "crash_during_check" });
    }
    const review = run.frozenSpec.blindReview;
    if (run.status === "reviewing") {
      if (
        !review?.enabled ||
        attempt.phase !== "reviewing" ||
        attempt.reasonCode ||
        !Review.checksPassed(run, attempt) ||
        !attempt.reviewThreadId
      ) {
        return yield* finalize(run, { ...attempt, reasonCode: "review_unavailable" });
      }
      const authorize = checks.authorize(run.projectId, run.frozenSpec);
      const blindReview = yield* Review.resolveReview(
        attempt.reviewThreadId,
        attempt.blindReview,
        recovering,
        Math.min(remaining, review.timeoutSeconds * 1000),
        Effect.gen(function* () {
          yield* authorize;
          const item = yield* items.get(run.workItemId).pipe(Effect.mapError(itemError));
          return yield* reviewer.execute(run, attempt, item, authorize);
        }),
      );
      yield* authorize;
      return yield* transition(
        run,
        { status: "finalizing" },
        {
          ...attempt,
          blindReview,
          reasonCode: blindReview.verdict === "fail" ? "review_rejected" : null,
        },
      );
    }
    if (run.status === "finalizing") {
      if (review?.enabled && !attempt.reasonCode) {
        if (
          attempt.blindReview?.verdict !== "pass" ||
          !attempt.reviewThreadId ||
          attempt.blindReview.reviewThreadId !== attempt.reviewThreadId ||
          !Review.checksPassed(run, attempt)
        )
          return yield* finalize(run, { ...attempt, reasonCode: "review_unavailable" });
        yield* checks.authorize(run.projectId, run.frozenSpec);
      }
      if (
        !attempt.reasonCode &&
        (!attempt.manifest || attempt.checks.length !== run.frozenSpec.checks.length)
      )
        return yield* finalize(run, { ...attempt, reasonCode: "candidate_incomplete" });
      if (
        attempt.manifest &&
        attempt.checks.length > 0 &&
        (run.mode !== "optimize" || !attempt.reasonCode)
      ) {
        const drifted = yield* executor.driftedRepositories(run, attempt);
        if (drifted.length)
          return yield* finalize(run, {
            ...attempt,
            reasonCode: "workspace_changed",
            decisionMessage: `Workspace changed (${drifted.join(", ").slice(0, 500)}).`,
          });
      }
      return yield* finalize(run, attempt);
    }
    if (remaining <= 0) {
      const timeoutReason =
        (yield* Clock.currentTimeMillis) >= Date.parse(run.deadlineAt)
          ? ("budget_exhausted" as const)
          : run.status === "queued" || run.status === "preparing"
            ? ("environment_blocked" as const)
            : ("check_timed_out" as const);
      const interrupted = yield* Effect.result(tracks.interrupt(run));
      if (interrupted._tag === "Failure") {
        return yield* stopOnUnsettledInterrupt(run, timeoutReason);
      }
      return yield* finalize(run, { ...attempt, reasonCode: timeoutReason });
    }
    switch (run.status) {
      case "queued":
        return yield* transition(run, { status: "preparing" }, attempt);
      case "preparing": {
        yield* checks.authorize(run.projectId, run.frozenSpec);
        if (run.mode === "verify_only")
          return yield* transition(
            run,
            { status: "checkpoint_wait" },
            { ...attempt, phase: "capturing" },
          );
        if (run.mode === "optimize" && run.baselineManifest) {
          const measured = yield* Effect.result(
            checks
              .execute(
                run,
                { ...attempt, manifest: run.baselineManifest },
                deadline,
                undefined,
                true,
              )
              .pipe(Effect.timeout(remaining)),
          );
          if (
            measured._tag === "Failure" &&
            measured.failure._tag === "VerificationError" &&
            measured.failure.reasonCode === "approval_revoked"
          )
            return yield* measured.failure;
          if (
            measured._tag === "Failure" ||
            measured.success.reasonCode ||
            measured.success.metricValue == null
          )
            return yield* transition(run, {
              status: "paused",
              latestReasonCode: "environment_blocked",
              pauseMessage: "Baseline metric unavailable.",
            });
          if (
            (yield* executor.driftedRepositories(run, {
              ...attempt,
              manifest: run.baselineManifest,
            })).length
          )
            return yield* transition(run, {
              status: "paused",
              latestReasonCode: "workspace_changed",
              pauseMessage: "Workspace changed while measuring the baseline.",
            });
          const baselineMetricValue = measured.success.metricValue;
          return yield* transition(run, {
            status: "agent_running",
            baselineMetricValue,
            bestMetricValue: baselineMetricValue,
            latestReasonCode: null,
          });
        }
        if (recovering && !run.baselineManifest) {
          if (run.repoTracks) {
            yield* tracks.interrupt(run);
            yield* tracks.cleanup(run);
          }
          if (run.hostBindings) {
            yield* registerRunArtifactsCleanup(run, { baselineOnly: true }).pipe(Effect.ignore);
          }
          if (run.repoTracks) return yield* transition(run, { hostBindings: null }, attempt);
          const nextThreadId = ThreadId.make(yield* random.uuidV4());
          const rotated = yield* transition(
            run,
            {
              threadId: nextThreadId,
              hostBindings: null,
              launchCommandId: CommandId.make(`verification:${run.id}:launch:${run.version + 1}`),
            },
            { ...attempt, threadId: nextThreadId },
          );
          yield* tracks.cleanup(run);
          return rotated;
        }
        if (!run.hostBindings) {
          const item = yield* items.get(run.workItemId).pipe(Effect.mapError(itemError));
          const prepared = yield* Effect.result(
            tracks.prepare(run, item).pipe(Effect.timeout(remaining)),
          );
          if (prepared._tag === "Failure") {
            const interrupted = yield* Effect.result(tracks.interrupt(run));
            if (interrupted._tag === "Failure") {
              return yield* stopOnUnsettledInterrupt(run, "environment_blocked");
            }
            if (prepared.failure._tag === "TimeoutError") {
              return yield* new VerificationError({
                code: "execution",
                reasonCode: "environment_blocked",
                message: "Project setup timed out.",
              });
            }
            return yield* prepared.failure;
          }
          return yield* transition(run, { hostBindings: prepared.success.hostBindings });
        }
        // Drain any deferred recovery cleanups before publishing the replacement baseline ref.
        yield* workspaces.reclaimPendingCleanups(run.id);
        const baseline = yield* Effect.result(
          executor.captureBaseline(run).pipe(
            Effect.timeout(remaining),
            Effect.onError(() => discardUnpublishedRefs(run, 0)),
          ),
        );
        if (baseline._tag === "Failure") {
          const interrupted = yield* Effect.result(tracks.interrupt(run));
          if (interrupted._tag === "Failure") {
            return yield* stopOnUnsettledInterrupt(run, "environment_blocked");
          }
          if (baseline.failure._tag === "TimeoutError") {
            return yield* new VerificationError({
              code: "execution",
              reasonCode: "environment_blocked",
              message: "Baseline capture timed out.",
            });
          }
          return yield* baseline.failure;
        }
        return yield* transition(run, {
          ...baseline.success,
          status: run.mode === "optimize" ? "preparing" : "agent_running",
        });
      }
      case "agent_running": {
        if (run.repoTracks) {
          if (recovering && run.repoTracks.some((t) => t.status === "checking")) {
            yield* tracks.interrupt(run);
            return yield* finalize(run, { ...attempt, reasonCode: "crash_during_check" });
          }
          yield* workspaces.reclaimPendingCleanups(run.id);
          const item = yield* items.get(run.workItemId).pipe(Effect.mapError(itemError));
          const previous = run.attemptCount
            ? yield* store.getAttempt(attemptId(run, run.attemptCount))
            : undefined;
          const assembled = yield* tracks.assemble(run, item, attempt, previous, deadline).pipe(
            Effect.timeout(remaining),
            Effect.catchTags({
              TimeoutError: () =>
                Effect.fail(
                  new VerificationError({
                    code: "execution",
                    reasonCode: "check_timed_out",
                    message: "Repository verification timed out.",
                  }),
                ),
            }),
          );
          const assembledDecisionMessage = clampMessage(assembled.decisionMessage);
          if (!assembled.manifest && assembled.reasonCode) {
            return yield* transition(
              run,
              {
                status: "paused",
                latestReasonCode: assembled.reasonCode,
                pauseMessage: assembledDecisionMessage,
              },
              {
                ...assembled,
                decisionMessage: assembledDecisionMessage,
                phase: "decided",
                decision: "pause",
                passed: false,
                finishedAt: iso(yield* Clock.currentTimeMillis),
              },
            );
          }
          return yield* transition(
            run,
            { status: assembled.reasonCode ? "finalizing" : "checking" },
            { ...assembled, decisionMessage: assembledDecisionMessage, phase: "checking" },
          );
        }
        if (!run.executorRunId) {
          yield* checks.authorize(run.projectId, run.frozenSpec);
          const item = yield* items.get(run.workItemId).pipe(Effect.mapError(itemError));
          const previous = run.attemptCount
            ? yield* store.getAttempt(attemptId(run, run.attemptCount))
            : undefined;
          const executorRunId = yield* executor.dispatch(run, item, previous);
          return yield* transition(run, { executorRunId }, { ...attempt, executorRunId });
        }
        const waited = yield* executor.wait(run, deadline);
        if (waited === "timed_out") {
          const timeoutReason =
            (yield* Clock.currentTimeMillis) >= Date.parse(run.deadlineAt)
              ? ("budget_exhausted" as const)
              : ("check_timed_out" as const);
          const interrupted = yield* Effect.result(tracks.interrupt(run));
          if (interrupted._tag === "Failure") {
            return yield* stopOnUnsettledInterrupt(run, timeoutReason);
          }
          return yield* finalize(run, { ...attempt, reasonCode: timeoutReason });
        }
        return yield* transition(
          run,
          { status: "checkpoint_wait", executorRunId: waited },
          { ...attempt, executorRunId: waited, phase: "capturing" },
        );
      }
      case "checkpoint_wait": {
        yield* workspaces.reclaimPendingCleanups(run.id);
        const captured = yield* executor.capture(run, attempt).pipe(
          Effect.timeout(remaining),
          Effect.onError(() =>
            attempt.manifest ? Effect.void : discardUnpublishedRefs(run, attempt.sequence),
          ),
          Effect.catchTags({
            TimeoutError: () =>
              Effect.fail(
                new VerificationError({
                  code: "execution",
                  reasonCode:
                    run.mode === "optimize" ? "check_timed_out" : "checkpoint_unavailable",
                  message: "Checkpoint timed out.",
                }),
              ),
          }),
        );
        return yield* transition(
          run,
          { status: captured.reasonCode ? "finalizing" : "checking" },
          { ...captured, phase: "checking" },
        );
      }
      case "checking": {
        const result = yield* run.mode === "optimize"
          ? checks.execute(run, attempt, deadline).pipe(
              Effect.timeout(remaining),
              Effect.catchTags({
                TimeoutError: () =>
                  Effect.succeed({ ...attempt, reasonCode: "check_timed_out" as const }),
              }),
            )
          : tracks.checkAssembly(run, attempt, deadline);
        if (review?.enabled && !result.reasonCode && Review.checksPassed(run, result)) {
          if ((yield* executor.driftedRepositories(run, result)).length)
            return yield* finalize(run, { ...result, reasonCode: "workspace_changed" });
          return yield* transition(run, { status: "reviewing" }, yield* reviewer.prepare(result));
        }
        return yield* transition(run, { status: "finalizing" }, result);
      }
      default:
        return yield* conflict;
    }
  });
  const drive = Effect.fn("VerificationService.drive")(function* (
    id: VerificationRunId,
    recovering: boolean,
  ) {
    let run = yield* read(id);
    if (run.parallelStrategy) return yield* parallel.drive(run, recovering);
    while (!terminal(run) && run.status !== "stopping") {
      if (run.status === "paused") {
        if (recovering && run.repoTracks) yield* tracks.interrupt(run).pipe(Effect.ignore);
        return yield* Effect.never;
      }
      const sequence = run.attemptCount + 1;
      const key = attemptId(run, sequence);
      const attempt: VerificationAttempt = (yield* store.getAttempt(key)) ?? {
        id: key,
        sequence,
        runId: id,
        phase: "editing",
        threadId: run.threadId,
        executorRunId: run.executorRunId,
        manifest: null,
        changedPaths: [],
        violatedPaths: [],
        checks: [],
        passed: null,
        reasonCode: null,
        decision: null,
        decisionMessage: null,
        startedAt: iso(yield* Clock.currentTimeMillis),
        finishedAt: null,
      };
      const current = run;
      run = yield* step(current, attempt, recovering).pipe(
        Effect.catchIf(
          (error) => error.code !== "conflict" && error.code !== "persistence",
          (error) =>
            Effect.gen(function* () {
              if (current.repoTracks) {
                const interrupted = yield* Effect.result(tracks.interrupt(current));
                if (interrupted._tag === "Failure")
                  return yield* stopOnUnsettledInterrupt(
                    current,
                    error.reasonCode ?? "infrastructure_error",
                  );
              }
              return yield* finalize(current, {
                ...attempt,
                reasonCode: error.reasonCode ?? "infrastructure_error",
                decisionMessage: error.message,
              });
            }),
        ),
      );
      recovering = false;
    }
  });
  const schedule = Effect.fn("VerificationService.schedule")(function* (
    run: Run,
    recovering = false,
  ) {
    if (terminal(run)) return;
    const id = run.id;
    const stop = items.verificationStops.pipe(
      Stream.filter((value) => value === id),
      Stream.runHead,
      Effect.asVoid,
    );
    const settleStop = Effect.gen(function* () {
      let delayMs = 2_000;
      while (true) {
        const latestResult = yield* Effect.result(store.getRun(id));
        if (latestResult._tag === "Success") {
          const latest = latestResult.success;
          if (!latest || latest.status !== "stopping") return;
          const settled = yield* Effect.result(finishStop(latest));
          if (settled._tag === "Success") return;
          if (settled.failure.code === "not_found") return;
        }
        yield* Effect.sleep(`${delayMs} millis`);
        delayMs = Math.min(30_000, delayMs * 2);
      }
    });
    const worker = Effect.gen(function* () {
      yield* Effect.raceFirst(stop, drive(id, recovering)).pipe(
        Effect.catchTags({
          VerificationError: (error) =>
            error.code === "conflict" ? Effect.void : Effect.fail(error),
        }),
      );
      yield* settleStop;
    }).pipe(
      Effect.catch((error) =>
        Effect.logError("Verification worker failed", { id, code: error.code }),
      ),
      Effect.asVoid,
      Effect.interruptible,
    );
    yield* FiberMap.run(fibers, id, worker, { onlyIfMissing: true });
  });
  const begin = Effect.fn("VerificationService.begin")(function* (
    input: VerificationStartInput,
    parent?: Run,
  ) {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (!parent && !validAssignment(input))
          return yield* new VerificationError({
            code: "invalid_request",
            message: "Choose one agent or assign exactly one agent to each writable repository.",
          });
        const item = yield* restore(items.get(input.workItemId).pipe(Effect.mapError(itemError)));
        if (item.specRevision !== input.specRevision || parent?.staleReason === "spec_changed")
          return yield* conflict;
        const sources = yield* restore(executor.admit(item.projectId, input.spec));
        if (
          parent &&
          (sources.length !== parent.hostBindings?.length ||
            sources.some(
              ({ target, identity }) =>
                !parent.hostBindings?.some(
                  (binding) =>
                    binding.repoKey === target.repoKey &&
                    binding.identity.commonDir === identity.commonDir &&
                    binding.identity.commonDirIdentity === identity.commonDirIdentity,
                ),
            ))
        )
          return yield* conflict;
        yield* restore(checks.authorize(item.projectId, input.spec));
        const id = VerificationRunId.make(yield* random.uuidV4());
        const run = yield* items
          .beginVerification({
            id,
            requestKey: input.commandId,
            projectId: item.projectId,
            workItemId: item.id,
            specRevision: item.specRevision,
            spec: input.spec,
            deadlineAt: iso(
              (yield* Clock.currentTimeMillis) + input.spec.budget.maxWallMinutes * 60000,
            ),
            ...(parent
              ? {
                  mode: "verify_only" as const,
                  parentRunId: parent.id,
                  ...(parent.repoTracks ? { repoTracks: parent.repoTracks } : {}),
                  threadId: parent.threadId,
                  hostBindings: parent.hostBindings,
                  baselineManifest: parent.baselineManifest,
                  ...(parent.baselineMetricValue !== undefined
                    ? { baselineMetricValue: parent.baselineMetricValue }
                    : {}),
                }
              : input.repoParticipants
                ? {
                    mode: "agent_loop" as const,
                    repoTracks: yield* tracks.create(id, input.repoParticipants),
                  }
                : {
                    mode: input.spec.optimization ? ("optimize" as const) : ("agent_loop" as const),
                    ...(input.tracks
                      ? {
                          tracks: {
                            ...input.tracks,
                            threadIds: yield* Effect.forEach(input.tracks.participants, () =>
                              random.uuidV4().pipe(Effect.map((id) => ThreadId.make(id))),
                            ),
                          },
                        }
                      : {
                          participant: input.participant ?? null,
                          threadId: ThreadId.make(yield* random.uuidV4()),
                          launchCommandId: CommandId.make("verification:" + id + ":launch"),
                          initialMessageId: MessageId.make("verification:" + id + ":1"),
                        }),
                  }),
          })
          .pipe(Effect.mapError(itemError));
        const isReplay = run.id !== id;
        yield* schedule(run, isReplay);
        if (isReplay) return { run };
        const preserve = new Set<VerificationRunId>();
        const addPreservedChain = Effect.fn("VerificationService.addPreservedChain")(function* (
          seedId: VerificationRunId | null | undefined,
        ) {
          let cursor = seedId ?? null;
          for (let depth = 0; cursor && depth < 64; depth++) {
            if (preserve.has(cursor)) break;
            preserve.add(cursor);
            const loaded = yield* store.getRun(cursor);
            for (const snap of loaded?.baselineManifest?.repoSnapshots ?? []) {
              const match = /^refs\/t3\/verification\/([^/]+)\//.exec(snap.checkpointRef);
              if (match?.[1]) preserve.add(VerificationRunId.make(match[1]));
            }
            cursor = loaded?.parentRunId ?? null;
          }
        });
        for (const snap of run.baselineManifest?.repoSnapshots ?? []) {
          const match = /^refs\/t3\/verification\/([^/]+)\//.exec(snap.checkpointRef);
          if (match?.[1]) preserve.add(VerificationRunId.make(match[1]));
        }
        yield* addPreservedChain(parent?.id);
        yield* addPreservedChain(run.parentRunId);
        yield* addPreservedChain(item.submission?.verificationEvidence?.runId);
        yield* cleanupSupersededRuns(run, preserve);
        return { run };
      }),
    );
  });
  const actionRun = Effect.fn("VerificationService.actionRun")(function* (
    input: VerificationRunActionInput,
    action: VerificationRunActionInput["action"],
  ) {
    const run = yield* read(input.runId);
    if (
      input.action !== action ||
      run.version !== input.expectedVersion ||
      terminal(run) ||
      run.status === "stopping"
    )
      return yield* conflict;
    return run;
  });
  const getRun = Effect.fn("VerificationService.getRun")(function* ({
    runId,
    checkAcceptedTrees,
  }: VerificationGetRunInput) {
    const run = yield* read(runId);
    if (run.status === "stopping") yield* schedule(run);
    if (checkAcceptedTrees) {
      const item = yield* items.get(run.workItemId).pipe(Effect.mapError(itemError));
      const evidence = item.submission?.verificationEvidence;
      if (
        !run.repoTracks ||
        run.status !== "passed" ||
        run.staleReason ||
        !run.verifiedAttemptId ||
        !evidence ||
        evidence.runId !== run.id ||
        evidence.attemptId !== run.verifiedAttemptId ||
        !evidence.acceptedBundleSha ||
        evidence.acceptedBundleSha !== run.verifiedBundleSha ||
        item.status !== "done"
      )
        return yield* conflict;
      const attempt = yield* store.getAttempt(run.verifiedAttemptId);
      if (!attempt?.manifest || attempt.manifest.candidateBundleSha !== evidence.acceptedBundleSha)
        return yield* conflict;
      return { run, driftedRepoKeys: yield* executor.checkAcceptedTrees(run, attempt) };
    }
    if (run.parallelStrategy)
      return { run: { ...run, tracks: trackDetails(yield* store.listTracks(runId)) } };
    return { run };
  });
  return VerificationService.of({
    start: Effect.fn("VerificationService.start")((input) =>
      isStartInput(input)
        ? begin(input)
        : Effect.fail(
            new VerificationError({
              code: "invalid_request",
              message:
                "Choose one participant for blind review, or two to four tracks without blind review within the attempt budget.",
            }),
          ),
    ),
    reverify: Effect.fn("VerificationService.reverify")(function* ({
      parentRunId,
      commandId,
      trackId,
    }) {
      let parent = yield* read(parentRunId);
      if (parent.parallelStrategy === "all_complete") {
        const track = (yield* store.listTracks(parentRunId)).find(
          (t) => t.trackId === trackId && t.status === "passed",
        );
        if (!track?.hostBindings) return yield* conflict;
        parent = { ...parent, hostBindings: track.hostBindings, threadId: track.threadId };
      } else if (trackId) return yield* conflict;
      if (
        parent.status !== "passed" ||
        !parent.baselineManifest ||
        !parent.hostBindings ||
        (!parent.threadId && !parent.repoTracks)
      )
        return yield* conflict;
      for (const owner of executionRuns(parent)) {
        if (!owner.threadId) return yield* conflict;
        yield* executor.assertThreadIdle(owner.threadId);
      }
      return yield* begin(
        {
          commandId,
          workItemId: parent.workItemId,
          specRevision: parent.specRevision,
          spec: parent.frozenSpec,
        },
        parent,
      );
    }),
    pause: Effect.fn("VerificationService.pause")(function* (input) {
      return yield* runLocks.withLock(
        input.runId,
        Effect.uninterruptible(
          Effect.gen(function* () {
            const run = yield* actionRun(input, "pause");
            if (
              run.status === "paused" ||
              (run.parallelStrategy && (!run.baselineManifest || run.status === "finalizing"))
            )
              return yield* conflict;
            if (run.status === "reviewing") {
              // Removing the worker waits for the scoped request and checkout to close.
              yield* FiberMap.remove(fibers, run.id);
              yield* reviewer.interrupt(run.id);
              const paused = yield* transition(run, {
                status: "paused",
                pauseMessage: "Paused by user.",
              }).pipe(Effect.onError(() => schedule(run, true)));
              yield* schedule(paused);
              return { run: paused };
            }
            const paused = yield* transition(run, {
              status: "paused",
              pauseMessage: "Paused by user.",
            });
            yield* FiberMap.remove(fibers, run.id);
            yield* (
              paused.parallelStrategy ? parallel.interrupt(paused) : tracks.interrupt(paused)
            ).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Verification interrupt failed during pause", {
                  runId: paused.id,
                  code: error.code,
                }),
              ),
              Effect.ensuring(schedule(paused)),
            );
            return { run: paused };
          }),
        ),
      );
    }),
    resume: Effect.fn("VerificationService.resume")(function* (input) {
      return yield* runLocks.withLock(
        input.runId,
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const run = yield* actionRun(input, "resume");
            if (run.status !== "paused" || run.staleReason) return yield* conflict;
            yield* restore(checks.authorize(run.projectId, run.frozenSpec));
            yield* restore(executor.admit(run.projectId, run.frozenSpec));
            if (run.parallelStrategy) {
              yield* restore(parallel.interrupt(run));
              const next = yield* transition(run, { status: "agent_running", pauseMessage: null });
              yield* FiberMap.remove(fibers, run.id);
              yield* schedule(next);
              return { run: next };
            }
            yield* restore(tracks.interrupt(run));
            const previous = yield* store.getAttempt(attemptId(run, run.attemptCount + 1));
            if (
              run.mode === "optimize" &&
              run.baselineMetricValue !== undefined &&
              pausedWithoutCandidate(previous)
            ) {
              const next = yield* transition(run, { status: "finalizing", pauseMessage: null });
              yield* FiberMap.remove(fibers, run.id);
              yield* schedule(next);
              return { run: next };
            }
            const reworkProtectedPath =
              run.mode === "agent_loop" &&
              run.baselineManifest !== null &&
              previous?.reasonCode === "protected_path_changed" &&
              previous.manifest !== null &&
              previous.sequence < run.frozenSpec.budget.maxAttempts &&
              (yield* restore(executor.driftedRepositories(run, previous))).length === 0;
            const nextStatus = reworkProtectedPath
              ? "agent_running"
              : !run.baselineManifest ||
                  (run.mode === "optimize" && run.baselineMetricValue === undefined)
                ? "preparing"
                : run.mode === "verify_only" || (!run.repoTracks && previous?.manifest)
                  ? "checkpoint_wait"
                  : "agent_running";
            const rotatedPreparing =
              nextStatus === "preparing" && run.mode !== "verify_only" && !run.baselineManifest;
            if (rotatedPreparing && run.hostBindings) {
              yield* registerRunArtifactsCleanup(run, { baselineOnly: true }).pipe(Effect.ignore);
            }
            const nextThreadId =
              rotatedPreparing && !run.repoTracks
                ? ThreadId.make(yield* random.uuidV4())
                : undefined;
            const nextLaunchCommandId =
              rotatedPreparing && !run.repoTracks
                ? CommandId.make(`verification:${run.id}:launch:${run.version + 1}`)
                : undefined;
            const next = yield* transition(
              run,
              {
                status: nextStatus,
                pauseMessage: null,
                ...(reworkProtectedPath
                  ? { attemptCount: previous.sequence, executorRunId: null }
                  : {}),
                ...(nextStatus === "agent_running" ? { executorRunId: null } : {}),
                ...(rotatedPreparing ? { hostBindings: null } : {}),
                ...(nextThreadId ? { threadId: nextThreadId } : {}),
                ...(nextLaunchCommandId ? { launchCommandId: nextLaunchCommandId } : {}),
              },
              !reworkProtectedPath && previous
                ? {
                    ...previous,
                    phase: nextStatus === "checkpoint_wait" ? "capturing" : "editing",
                    ...(nextThreadId ? { threadId: nextThreadId } : {}),
                    ...(nextStatus === "agent_running" ? { executorRunId: null } : {}),
                    startedAt: iso(yield* Clock.currentTimeMillis),
                    manifest: null,
                    blindReview: null,
                    reviewThreadId: null,
                    reviewCommandId: null,
                    reviewMessageId: null,
                    changedPaths: [],
                    violatedPaths: [],
                    reasonCode: null,
                    decision: null,
                    decisionMessage: null,
                    passed: null,
                    checks: [],
                    finishedAt: null,
                  }
                : undefined,
            );
            if (rotatedPreparing) yield* tracks.cleanup(run);
            yield* FiberMap.remove(fibers, run.id);
            yield* schedule(next);
            return { run: next };
          }),
        ),
      );
    }),
    cancel: Effect.fn("VerificationService.cancel")(function* (input) {
      if (input.action !== "stop") return yield* conflict;
      return yield* runLocks.withLock(
        input.runId,
        Effect.uninterruptible(
          Effect.gen(function* () {
            const run = yield* items
              .requestVerificationStop(input)
              .pipe(Effect.mapError(itemError));
            yield* FiberMap.remove(fibers, run.id);
            const latest = yield* read(run.id);
            if (latest.status !== "stopping") return { run: latest };
            const stopped = yield* Effect.result(finishStop(latest));
            if (stopped._tag === "Success") return { run: stopped.success };
            yield* Effect.logWarning("Verification stop settlement deferred", {
              runId: latest.id,
              code: stopped.failure.code,
            });
            yield* schedule(latest);
            return { run: latest };
          }),
        ),
      );
    }),
    suggestSpec: drafts.suggestSpec,
    inspectProject: Effect.fn("VerificationService.inspectProject")(function* ({ projectId }) {
      const approvedSpecs = yield* approvals
        .listApprovedForProject(projectId)
        .pipe(Effect.orElseSucceed(() => []));
      const saved = approvedSpecs.length > 0 ? { approvedSpecs } : {};
      const inspected = yield* executor.inspectProject(projectId).pipe(Effect.result);
      if (Result.isFailure(inspected))
        return { eligible: false, reason: inspected.failure.message, repository: null, ...saved };
      const { repositories, ineligibleRepositories, sources } = inspected.success;
      const single = repositories.length === 1 ? repositories[0] : undefined;
      const templates = single
        ? yield* drafts.inspectPresets(
            sources.get(single.repoKey)!.identity.checkoutRoot,
            single.repoKey,
          )
        : {};
      return {
        supportsBlindReview: true,
        eligible: repositories.length > 0,
        supportsRepoParticipants: true,
        reason: repositories.length > 0 ? null : (ineligibleRepositories[0]?.reason ?? null),
        repository: single ? { repoKey: single.repoKey, repoIdentity: single.repoIdentity } : null,
        repositories,
        supportsOptimization: true,
        ...(ineligibleRepositories.length ? { ineligibleRepositories } : {}),
        ...saved,
        ...templates,
      };
    }),
    getRun,
    listAttempts: Effect.fn("VerificationService.listAttempts")(function* (input) {
      yield* read(input.runId);
      return { attempts: yield* store.listAttempts(input) };
    }),
    getAttemptLog: checks.getAttemptLog,
    subscribeRun: (input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(updates);
          return Stream.fromEffect(getRun(input)).pipe(
            Stream.concat(
              Stream.fromSubscription(subscription).pipe(
                Stream.filter((id) => id === input.runId),
                Stream.mapEffect(() => getRun(input)),
              ),
            ),
            Stream.changesWith((a, b) => a.run.version === b.run.version),
          );
        }),
      ),
    recover: Effect.gen(function* () {
      const pending = yield* store.listActiveRunsForRecovery();
      yield* workspaces
        .reclaimPendingCleanups()
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("Verification startup cleanup deferred", { code: error.code }),
          ),
        );
      for (const run of pending) yield* schedule(run, true);
    }),
  });
});
export const layer = Layer.effect(VerificationService, make).pipe(
  Layer.provide(TaskFolderStore.layer),
);
