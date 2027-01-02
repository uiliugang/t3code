import {
  CommandId,
  MessageId,
  VerificationAttemptId,
  VerificationError,
  type VerificationAttempt,
  type VerificationRunId,
  type WorkItem,
  type VerificationReasonCode,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as WorkItems from "../work-items/WorkItemService.ts";
import * as Checks from "./VerificationChecks.ts";
import * as Executor from "./VerificationExecutor.ts";
import * as Store from "./VerificationStore.ts";
import * as Materializer from "./VerificationWorkspaceMaterializer.ts";
import { isVerificationError } from "./VerificationCommandApprovals.ts";
import { decideVerificationAttempt } from "./decide.ts";
import { registerTrackCleanups } from "./parallelTrackResources.ts";

type Run = Store.StoredRun;
type Track = Store.StoredTrack;
type Patch = Parameters<Store.VerificationStore["Service"]["transitionRun"]>[0]["patch"];
type Query<A> = Effect.Effect<A, VerificationError>;
const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const conflict = new VerificationError({
  code: "conflict",
  message: "Parallel verification changed.",
});
const failure = (cause: unknown) =>
  isVerificationError(cause)
    ? cause
    : new VerificationError({
        code: "persistence",
        message: "Parallel verification could not be saved.",
        cause,
      });
const settled = (track: Track) => ["passed", "failed", "cancelled"].includes(track.status);
const asRun = (run: Run, track: Track, attempt?: VerificationAttempt): Run => ({
  ...run,
  participant: track.participant,
  threadId: track.threadId,
  hostBindings: track.hostBindings,
  launchCommandId: CommandId.make("verification:" + track.trackId + ":launch"),
  initialMessageId: MessageId.make("verification:" + run.id + ":1"),
  executorRunId: attempt?.executorRunId ?? null,
  attemptCount: (attempt?.sequence ?? 1) - 1,
});

export const make = Effect.fn("VerificationParallelTracks.make")(function* (
  read: (id: VerificationRunId) => Query<Run>,
  changed: (run: Run) => Query<Run>,
) {
  const store = yield* Store.VerificationStore;
  const items = yield* WorkItems.WorkItemService;
  const sql = yield* SqlClient.SqlClient;
  const workspaces = yield* Materializer.VerificationWorkspaceMaterializer;
  const executor = yield* Executor.make;
  const checks = yield* Checks.make;
  const update = Effect.fn("VerificationParallelTracks.update")(function* (
    id: VerificationRunId,
    status: Run["status"],
    edit: (run: Run) => Query<Patch>,
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* read(id);
          if (current.status !== status) return yield* conflict;
          return yield* store.transitionRun({
            runId: id,
            expectedVersion: current.version,
            expectedStatus: status,
            patch: yield* edit(current),
          });
        }),
      )
      .pipe(Effect.mapError(failure), Effect.flatMap(changed));
  });
  const interrupt = Effect.fn("VerificationParallelTracks.interrupt")(function* (run: Run) {
    const tracks = yield* store.listTracks(run.id);
    // Always deliver every interrupt, including when a sibling refuses to stop.
    const results = yield* Effect.forEach(
      tracks,
      (track) =>
        Effect.result(
          Effect.gen(function* () {
            const attempt = track.latestAttemptId
              ? yield* store.getAttempt(track.latestAttemptId)
              : undefined;
            yield* executor.interrupt(asRun(run, track, attempt));
          }),
        ),
      { concurrency: 4 },
    );
    for (const result of results) if (result._tag === "Failure") return yield* result.failure;
    yield* workspaces.reclaimPendingCleanups(run.id);
  });
  const retire = Effect.fn("VerificationParallelTracks.retire")(function* (
    run: Run,
    cancel: boolean,
  ) {
    yield* interrupt(run);
    const tracks = yield* store.listTracks(run.id);
    const keep = new Set<VerificationAttemptId>();
    const endedAt = yield* now;
    return yield* update(run.id, run.status, (current) =>
      Effect.gen(function* () {
        if (current.version !== run.version) return yield* conflict;
        for (const track of tracks) {
          if (!cancel && track.status === "passed" && track.latestAttemptId)
            keep.add(track.latestAttemptId);
          if (settled(track)) continue;
          const reason = current.staleReason ?? current.latestReasonCode ?? "cancelled";
          yield* store.saveTrack(run.id, { ...track, status: "cancelled", endedAt });
          const attempt = track.latestAttemptId
            ? yield* store.getAttempt(track.latestAttemptId)
            : null;
          if (attempt && !attempt.finishedAt)
            yield* store.upsertAttempt({
              ...attempt,
              phase: "decided",
              decision: "stop",
              passed: false,
              reasonCode: reason,
              finishedAt: endedAt,
            });
        }
        yield* registerTrackCleanups(current, tracks, keep).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError(failure),
        );
        return {};
      }),
    );
  });
  const prepare = Effect.fn("VerificationParallelTracks.prepare")(function* (
    run: Run,
    item: WorkItem,
  ) {
    yield* checks.authorize(run.projectId, run.frozenSpec);
    const initial = yield* store.listTracks(run.id);
    const sources = yield* executor.admit(item.projectId, run.frozenSpec);
    const tracks = yield* Effect.forEach(
      initial,
      (track) =>
        Effect.gen(function* () {
          const { hostBindings } = yield* executor.prepareWorkspace(
            asRun(run, track),
            item,
            sources,
          );
          return { ...track, hostBindings };
        }),
      { concurrency: 4 },
    );
    const paths = tracks.flatMap((t) => t.hostBindings.map((binding) => binding.cwd));
    if (tracks.length < 2 || new Set(paths).size !== paths.length)
      return yield* new VerificationError({
        code: "execution",
        reasonCode: "executor_interfered",
        message: "Each track needs a separate worktree.",
      });
    const prepared = yield* update(run.id, "preparing", () =>
      Effect.gen(function* () {
        for (const track of tracks)
          yield* store.saveTrack(run.id, { ...track, status: "preparing" });
        return { hostBindings: tracks[0]!.hostBindings };
      }),
    );
    const baseline = yield* executor.captureBaseline(prepared);
    for (const track of tracks.slice(1))
      yield* executor.verifyBaseline(asRun({ ...prepared, ...baseline }, track));
    return yield* update(run.id, "preparing", () =>
      Effect.succeed({ ...baseline, status: "agent_running" as const }),
    );
  });

  const execute = Effect.fn("VerificationParallelTracks.execute")(function* (
    run: Run,
    track: Track,
    item: WorkItem,
    attempt: VerificationAttempt,
    previous: VerificationAttempt | undefined,
    deadline: number,
  ) {
    if (deadline <= (yield* Clock.currentTimeMillis))
      return { ...attempt, reasonCode: "check_timed_out" as const };
    const child = asRun(run, track, attempt);
    yield* checks.authorize(run.projectId, run.frozenSpec);
    const executorRunId = yield* executor.dispatch(child, item, previous);
    const dispatched = { ...attempt, executorRunId };
    yield* update(run.id, "agent_running", () =>
      store.upsertAttempt(dispatched).pipe(Effect.as({})),
    );
    const waited = yield* executor.wait({ ...child, executorRunId }, deadline);
    if (waited === "timed_out") return { ...dispatched, reasonCode: "check_timed_out" as const };
    const executing = { ...child, executorRunId: waited };
    const captured = yield* executor.capture(executing, { ...dispatched, executorRunId: waited });
    if (captured.reasonCode) return captured;
    const checking = { ...captured, phase: "checking" as const };
    yield* update(run.id, "agent_running", () =>
      Effect.gen(function* () {
        yield* store.upsertAttempt(checking);
        yield* store.saveTrack(run.id, { ...track, status: "checking" });
        return {};
      }),
    );
    const checked = yield* checks.execute(executing, checking, deadline);
    if (checked.reasonCode) return checked;
    const drift = yield* executor.driftedRepositories(executing, checked);
    if (drift.length) return { ...checked, reasonCode: "workspace_changed" as const };
    yield* checks.authorize(run.projectId, run.frozenSpec);
    return checked;
  });

  const compete = Effect.fn("VerificationParallelTracks.compete")(function* (
    run: Run,
    item: WorkItem,
  ) {
    const winner = yield* Deferred.make<void>();
    const tracks = (yield* store.listTracks(run.id)).filter((t) => !settled(t));
    const budget = run.frozenSpec.budget;
    const deadlineMs = Date.parse(run.deadlineAt);
    const reserve = Effect.fn("VerificationParallelTracks.reserve")(function* (
      pending: ReadonlyArray<Track>,
    ) {
      const slots: { track: Track; attempt: VerificationAttempt }[] = [];
      yield* update(run.id, "agent_running", (current) =>
        Effect.gen(function* () {
          let attemptCount = current.attemptCount;
          const startedAt = yield* now;
          for (const entry of pending) {
            if (entry.latestAttemptId) {
              const prior = yield* store.getAttempt(entry.latestAttemptId);
              if (prior && !prior.finishedAt)
                yield* store.upsertAttempt({
                  ...prior,
                  phase: "decided",
                  decision: "stop",
                  passed: false,
                  reasonCode: "cancelled",
                  finishedAt: startedAt,
                });
            }
            if (attemptCount >= budget.maxAttempts || Date.parse(startedAt) >= deadlineMs) {
              yield* store.saveTrack(run.id, { ...entry, status: "failed", endedAt: startedAt });
              continue;
            }
            const sequence = ++attemptCount;
            const id = VerificationAttemptId.make(run.id + "-" + sequence);
            const track = { ...entry, latestAttemptId: id, status: "agent_running" as const };
            const attempt: VerificationAttempt = {
              runId: run.id,
              id,
              sequence,
              threadId: track.threadId,
              executorRunId: null,
              phase: "editing",
              manifest: null,
              changedPaths: [],
              violatedPaths: [],
              checks: [],
              passed: null,
              reasonCode: null,
              decision: null,
              decisionMessage: null,
              startedAt,
              finishedAt: null,
            };
            yield* store.upsertAttempt(attempt);
            yield* store.saveTrack(run.id, track);
            slots.push({ track, attempt });
          }
          return { attemptCount };
        }),
      );
      return slots;
    });
    const first = yield* reserve(tracks);
    const all = Effect.forEach(
      first,
      (slot) =>
        Effect.gen(function* () {
          let previous: VerificationAttempt | undefined;
          let failures = 0;
          let next: typeof slot | undefined = slot;
          while (next) {
            const { track, attempt }: typeof slot = next;
            const deadline = Math.min(
              deadlineMs,
              Date.parse(attempt.startedAt) + budget.attemptTimeoutMinutes * 60000,
            );
            const remaining = deadline - (yield* Clock.currentTimeMillis);
            const result = yield* execute(run, track, item, attempt, previous, deadline).pipe(
              Effect.timeout(Math.max(0, remaining)),
              Effect.result,
            );
            let completed: VerificationAttempt;
            if (result._tag === "Failure") {
              const error = result.failure;
              if (
                isVerificationError(error) &&
                (error.code === "conflict" || error.code === "persistence")
              )
                return yield* error;
              completed = {
                ...((yield* store.getAttempt(attempt.id)) ?? attempt),
                reasonCode: isVerificationError(error)
                  ? (error.reasonCode ?? "infrastructure_error")
                  : "check_timed_out",
                decisionMessage: isVerificationError(error)
                  ? Executor.sanitizeParallelTrackDiagnostic(error.message)
                  : null,
              };
            } else completed = result.success;
            if (completed.reasonCode === "check_timed_out")
              yield* executor.interrupt(asRun(run, track, completed));
            let retry = false;
            const saved = yield* update(run.id, "agent_running", (current) =>
              Effect.gen(function* () {
                const nowMs = yield* Clock.currentTimeMillis;
                const decision = decideVerificationAttempt({
                  mode: run.mode,
                  reasonCode: completed.reasonCode,
                  previousReasonCode: previous?.reasonCode ?? null,
                  consecutiveCodeFailures: failures,
                  attemptCount: current.attemptCount,
                  budget,
                  nowMs,
                  deadlineMs,
                });
                failures = decision.consecutiveCodeFailures;
                retry = decision.decision === "rework";
                const passed = decision.decision === "accept_for_review";
                const endedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
                previous = {
                  ...completed,
                  phase: "decided",
                  passed,
                  reasonCode: decision.reasonCode,
                  decision: decision.decision,
                  finishedAt: endedAt,
                };
                yield* store.upsertAttempt(previous);
                yield* store.saveTrack(run.id, {
                  ...track,
                  status: passed ? "passed" : retry ? "queued" : "failed",
                  endedAt: retry ? null : endedAt,
                });
                if (completed.reasonCode === "approval_revoked")
                  return { status: "finalizing" as const, latestReasonCode: completed.reasonCode };
                if (passed && run.parallelStrategy === "first_pass")
                  return {
                    status: "finalizing" as const,
                    threadId: track.threadId,
                    hostBindings: track.hostBindings,
                  };
                return {};
              }),
            );
            if (saved.status === "finalizing") yield* Deferred.succeed(winner, undefined);
            if (!retry) break;
            next = (yield* reserve([track]))[0];
          }
        }),
      { concurrency: 4, discard: true },
    );
    yield* Effect.raceFirst(all, Deferred.await(winner));
  });
  const finish = Effect.fn("VerificationParallelTracks.finish")(function* (run: Run) {
    const retired = yield* retire(run, false);
    yield* workspaces.reclaimPendingCleanups(run.id).pipe(Effect.ignore);
    const passed = (yield* store.listTracks(run.id)).find((t) => t.status === "passed");
    if (!passed?.latestAttemptId) {
      return yield* update(run.id, "finalizing", () =>
        Effect.gen(function* () {
          return {
            status: "failed" as const,
            endedAt: yield* now,
            latestReasonCode: run.latestReasonCode ?? ("budget_exhausted" as const),
          };
        }),
      );
    }
    const attempt = yield* store.getAttempt(passed.latestAttemptId);
    if (!attempt) return yield* conflict;
    const finished = yield* items
      .finishVerification({
        workItemId: run.workItemId,
        runId: run.id,
        expectedRunVersion: retired.version,
        attempt,
        status: "passed",
        authorizeParallel: checks.authorize(run.projectId, run.frozenSpec),
      })
      .pipe(Effect.mapError(failure));
    if (finished.status === "failed")
      yield* workspaces.reclaimPendingCleanups(run.id).pipe(Effect.ignore);
    return yield* changed(finished);
  });
  const completedReason = Effect.fn("VerificationParallelTracks.completedReason")(function* (
    run: Run,
  ) {
    const tracks = yield* store.listTracks(run.id);
    if (tracks.some((track) => track.status === "passed")) return null;
    const reasons = yield* Effect.forEach(tracks, (track) =>
      track.latestAttemptId
        ? store.getAttempt(track.latestAttemptId).pipe(Effect.map((attempt) => attempt?.reasonCode))
        : Effect.succeed(null),
    );
    const reason = reasons[0];
    return reason && reasons.every((entry) => entry === reason) ? reason : "budget_exhausted";
  });
  const drive = Effect.fn("VerificationParallelTracks.drive")(function* (
    initial: Run,
    recovering: boolean,
  ) {
    let run = initial;
    if (run.status === "paused") {
      const remaining = Date.parse(run.deadlineAt) - (yield* Clock.currentTimeMillis);
      if (remaining > 0) yield* Effect.sleep(remaining);
      run = yield* update(run.id, "paused", () =>
        Effect.succeed({
          status: "finalizing" as const,
          latestReasonCode: "budget_exhausted" as const,
          pauseMessage: null,
        }),
      );
    }
    if (run.status === "stopping") return;
    if (run.status === "queued") {
      run = yield* update(run.id, "queued", () => Effect.succeed({ status: "preparing" as const }));
      recovering = false;
    }
    if (run.status !== "finalizing") {
      const remaining = Date.parse(run.deadlineAt) - (yield* Clock.currentTimeMillis);
      const result = yield* Effect.gen(function* () {
        if (recovering || remaining <= 0) return;
        const item = yield* items.get(run.workItemId).pipe(Effect.mapError(failure));
        if (run.status === "preparing")
          run = yield* prepare(run, item).pipe(
            Effect.timeout(run.frozenSpec.budget.attemptTimeoutMinutes * 60000),
          );
        yield* compete(run, item);
      }).pipe(Effect.timeout(Math.max(0, remaining)), Effect.result);
      run = yield* read(run.id);
      if (run.status === "stopping" || run.status === "paused") return;
      if (run.status !== "finalizing") {
        const error = result._tag === "Failure" ? result.failure : null;
        const latestReasonCode: VerificationReasonCode | null = recovering
          ? "crash_during_check"
          : isVerificationError(error)
            ? (error.reasonCode ?? "infrastructure_error")
            : error || remaining <= 0
              ? "budget_exhausted"
              : yield* completedReason(run);
        run = yield* update(run.id, run.status, () =>
          Effect.succeed({ status: "finalizing" as const, latestReasonCode }),
        );
      }
    }
    // A durable finalizing parent still owns every thread until the last interrupt settles.
    let delay = 1000;
    while (run.status === "finalizing") {
      const result = yield* Effect.result(finish(run));
      if (result._tag === "Success") return;
      yield* Effect.sleep(delay);
      delay = Math.min(30000, delay * 2);
      run = yield* read(run.id);
    }
  });
  return { drive, interrupt, retire };
});
