import {
  CommandId,
  ThreadId,
  VerificationError,
  type VerificationAttempt,
  type VerificationRunId,
  type VerificationStartInput,
  type WorkItem,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Executor from "./VerificationExecutor.ts";
import * as Checks from "./VerificationChecks.ts";
import * as Tracks from "./VerificationRepoTrackStore.ts";
import type { StoredRun } from "./VerificationStore.ts";
import { asTrackRun, executionRuns } from "./repoTrack.ts";
import { computeCandidateBundleSha } from "./hash.ts";
import { decideVerificationAttempt, formatReworkFeedback } from "./decide.ts";

const exhausted = new VerificationError({
  code: "execution",
  reasonCode: "budget_exhausted",
  message: "Verification budget exhausted.",
});
const incomplete = new VerificationError({
  code: "execution",
  reasonCode: "candidate_incomplete",
  message: "Incomplete repository verification.",
});

function diagnostics(attempt: VerificationAttempt) {
  const snapshots = attempt.manifest?.repoSnapshots.map(({ repoKey, candidateTreeSha }) => ({
    repoKey,
    candidateTreeSha,
  }));
  return [formatReworkFeedback(attempt), JSON.stringify({ snapshots })].join("\n");
}

export const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const store = yield* Tracks.make;
  const executor = yield* Executor.make;
  const checks = yield* Checks.make;
  const create = Effect.fn("VerificationRepoTracks.create")(function* (
    id: VerificationRunId,
    participants: NonNullable<VerificationStartInput["repoParticipants"]>,
  ) {
    return yield* Effect.forEach(Object.entries(participants), ([repoKey, participant]) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(yield* random.uuidV4());
        return {
          repoKey,
          participant,
          threadId,
          launchCommandId: CommandId.make(`verification:${id}:${threadId}:launch`),
          status: "queued",
          attemptCount: 0,
          assembly: 0,
          failures: 0,
          executorRunId: null,
          latestSnapshot: null,
          feedback: null,
        } satisfies Tracks.RepoTrack;
      }),
    );
  });
  const interrupt = Effect.fn("VerificationRepoTracks.interrupt")(function* (run: StoredRun) {
    // An unresponsive provider must not cancel the interrupts for its siblings.
    const results = yield* Effect.forEach(
      executionRuns(run),
      (owner) => Effect.result(executor.interrupt(owner)),
      { concurrency: "unbounded" },
    );
    for (const result of results) if (result._tag === "Failure") return yield* result.failure;
  });
  const cleanup = Effect.fn("VerificationRepoTracks.cleanup")(function* (run: StoredRun) {
    yield* Effect.forEach(executionRuns(run), executor.cleanupUnusedThread, {
      concurrency: 4,
      discard: true,
    });
  });
  const prepare = Effect.fn("VerificationRepoTracks.prepare")(function* (
    run: StoredRun,
    item: WorkItem,
  ) {
    if (!run.repoTracks) return yield* executor.prepareWorkspace(run, item);
    const admitted = yield* executor.admit(item.projectId, run.frozenSpec);
    const prepared = yield* Effect.forEach(
      executionRuns(run),
      (owner) => executor.prepareWorkspace(owner, item, admitted),
      { concurrency: 4 },
    );
    const bindings = prepared.flatMap((p) => p.hostBindings);
    if (
      bindings.length !== admitted.length ||
      admitted.some(({ target }) => !bindings.some((b) => b.repoKey === target.repoKey))
    )
      return yield* incomplete;
    return { hostBindings: bindings.sort((a, b) => (a.repoKey < b.repoKey ? -1 : 1)) };
  });
  const runTrack = Effect.fn("VerificationRepoTracks.runTrack")(function* (
    run: StoredRun,
    initial: Tracks.RepoTrack,
    item: WorkItem,
    attempt: VerificationAttempt,
    previous: VerificationAttempt | undefined,
    deadline: number,
  ): Effect.fn.Return<VerificationAttempt, VerificationError> {
    let track = initial;
    const { budget } = run.frozenSpec;
    while (true) {
      yield* checks.authorize(run.projectId, run.frozenSpec);
      const newAssembly = track.assembly !== attempt.sequence;
      if (newAssembly || track.status === "rework") {
        if (track.attemptCount >= budget.maxAttempts) return yield* exhausted;
        track = yield* store.update(run, {
          ...track,
          status: "editing",
          attemptCount: track.attemptCount + 1,
          assembly: attempt.sequence,
          latestSnapshot: null,
          executorRunId: null,
          feedback: newAssembly ? (previous ? diagnostics(previous) : null) : track.feedback,
        });
      }
      const owner = asTrackRun(run, track);
      const executorRunId = yield* executor.dispatch(owner, item, track.feedback ?? undefined);
      track = yield* store.update(run, { ...track, status: "editing", executorRunId });
      const settled = yield* executor.wait({ ...owner, executorRunId }, deadline);
      if (settled === "timed_out")
        return yield* new VerificationError({
          code: "execution",
          reasonCode: "check_timed_out",
          message: `Repository timed out (${track.repoKey}).`,
        });
      const captured = yield* executor.capture({ ...owner, executorRunId: settled }, attempt);
      if (captured.reasonCode) {
        if (
          captured.reasonCode === "protected_path_changed" &&
          track.attemptCount < budget.maxAttempts
        )
          yield* store.update(run, { ...track, status: "rework", feedback: diagnostics(captured) });
        return { ...captured, manifest: null };
      }
      track = yield* store.update(run, { ...track, executorRunId: settled, status: "checking" });
      const local = run.frozenSpec.checks.filter((c) => c.repoKey === track.repoKey);
      const result = local.length
        ? yield* checks.execute(
            { ...run, hostBindings: owner.hostBindings },
            captured,
            deadline,
            local,
          )
        : captured;
      const snapshot = result.manifest?.repoSnapshots.find((s) => s.repoKey === track.repoKey);
      if (!snapshot) return yield* incomplete;
      if (!result.reasonCode) {
        yield* store.update(run, {
          ...track,
          status: "ready",
          latestSnapshot: snapshot,
          failures: 0,
          feedback: null,
        });
        return result;
      }
      const decision = decideVerificationAttempt({
        mode: run.mode,
        budget,
        attemptCount: track.attemptCount,
        reasonCode: result.reasonCode,
        previousReasonCode: null,
        consecutiveCodeFailures: track.failures,
        nowMs: yield* Clock.currentTimeMillis,
        deadlineMs: Date.parse(run.deadlineAt),
      });
      if (decision.consecutiveCodeFailures > track.failures) {
        track = yield* store.update(run, {
          ...track,
          status: "rework",
          feedback: diagnostics(result),
          failures: decision.consecutiveCodeFailures,
        });
      }
      if (decision.reasonCode === "budget_exhausted") return yield* exhausted;
      if (decision.decision !== "rework")
        return {
          ...result,
          manifest: null,
          reasonCode: decision.reasonCode,
          decisionMessage: `Repository verification failed (${track.repoKey}).`,
        };
    }
  });
  const assemble = Effect.fn("VerificationRepoTracks.assemble")(function* (
    run: StoredRun,
    item: WorkItem,
    attempt: VerificationAttempt,
    previous: VerificationAttempt | undefined,
    deadline: number,
  ): Effect.fn.Return<VerificationAttempt, VerificationError> {
    if (!run.repoTracks?.length || !run.baselineManifest) return yield* incomplete;
    if (
      run.repoTracks.some(
        (t) =>
          (t.assembly !== attempt.sequence || t.status === "rework") &&
          t.attemptCount >= run.frozenSpec.budget.maxAttempts,
      )
    )
      return yield* exhausted;
    const results = yield* Effect.forEach(
      run.repoTracks,
      (track) => runTrack(run, track, item, attempt, previous, deadline),
      { concurrency: 4 },
    );
    const failed = results.find((r) => r.reasonCode);
    if (failed) return failed;
    const repoSnapshots = results
      .flatMap((r) => r.manifest?.repoSnapshots ?? [])
      .sort((a, b) => (a.repoKey < b.repoKey ? -1 : 1));
    const manifest = {
      schemaVersion: 1 as const,
      baselineBundleSha: run.baselineManifest.baselineBundleSha,
      repoSnapshots,
      candidateBundleSha: computeCandidateBundleSha(repoSnapshots),
    };
    const assembled = yield* executor.capture(run, {
      ...attempt,
      manifest,
      checks: results.flatMap((r) => r.checks),
    });
    const changed = yield* executor.driftedRepositories(run, assembled);
    if (changed.length)
      return {
        ...assembled,
        reasonCode: "workspace_changed",
        decisionMessage: `Workspace changed (${changed.join(", ").slice(0, 500)}).`,
      };
    return assembled;
  });
  const checkAssembly = Effect.fn("VerificationRepoTracks.checkAssembly")(function* (
    run: StoredRun,
    attempt: VerificationAttempt,
    deadline: number,
  ) {
    if (!run.repoTracks || run.mode === "verify_only")
      return yield* checks.execute(run, attempt, deadline);
    const remaining = [
      ...run.frozenSpec.checks.filter(
        (c) => c.repoKey !== null && !run.repoTracks?.some((t) => t.repoKey === c.repoKey),
      ),
      ...run.frozenSpec.checks.filter((c) => c.repoKey === null),
    ];
    if (!remaining.length) return attempt;
    const result = yield* checks.execute(run, attempt, deadline, remaining);
    return { ...result, checks: [...attempt.checks, ...result.checks] };
  });
  return {
    create,
    update: store.update,
    executor,
    checks,
    interrupt,
    cleanup,
    prepare,
    assemble,
    checkAssembly,
  };
});
