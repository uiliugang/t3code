import {
  PullRequestOperationError,
  type PullRequestCompareInput,
  type PullRequestComparison,
  type PullRequestMarkReviewedInput,
  type PullRequestRef,
  type PullRequestReviewCheckpoint,
  type PullRequestReviewProgress,
  type PullRequestReviewSaveResult,
  type PullRequestSubmitReviewInput,
} from "@t3tools/contracts";
import { PullRequestWebOrigin } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as PullRequestFilesViewed from "../persistence/PullRequestFilesViewed.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { PullRequestError, SupportedProject } from "./PullRequestService.ts";

const unavailable = (cause?: unknown) =>
  new PullRequestOperationError({
    operation: "incrementalReview",
    detail: "The review account, access or selected commits could not be verified.",
    ...(cause === undefined ? {} : { cause }),
  });

const target = (project: SupportedProject, number: number) => ({
  cwd: project.project.workspaceRoot,
  host: project.host,
  repository: project.repository,
  number,
});

export const make = Effect.fn("IncrementalReview.make")(function* (
  requireProject: (input: PullRequestRef) => Effect.Effect<SupportedProject, PullRequestError>,
) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const store = yield* PullRequestFilesViewed.PullRequestFilesViewedRepository;
  const started = yield* Clock.currentTimeNanos;
  // Toggling the feature advances the settings generation synchronously, so a quick disable
  // and re-enable rejects prior sessions without relying on the async change stream.
  const epoch = Effect.map(
    settings.reviewProgressGeneration,
    (generation) => `${started}:${generation}`,
  );

  const snapshot = Effect.fn("IncrementalReview.snapshot")(function* () {
    return yield* settings
      .withSettingsSnapshot((current) =>
        Effect.map(epoch, (value) => ({
          enabled: current.incrementalPrReviewEnabled,
          epoch: value,
        })),
      )
      .pipe(Effect.mapError(unavailable));
  });

  const enabled = Effect.fn("IncrementalReview.enabled")(function* (
    checkpoint?: PullRequestReviewCheckpoint,
  ) {
    const current = yield* snapshot();
    if (!current.enabled || (checkpoint && checkpoint.epoch !== current.epoch)) {
      return yield* unavailable();
    }
    return current.epoch;
  });

  const reviewKey = (project: SupportedProject, number: number, viewer: string) => ({
    provider: project.kind,
    host: project.origin,
    repository: project.remote,
    number,
    viewer,
  });

  const withAccount = Effect.fn("IncrementalReview.withAccount")(function* <A>(
    project: SupportedProject,
    ref: PullRequestRef,
    checkpoint: PullRequestReviewCheckpoint | undefined,
    use: (identity: { accountId: string; viewer: string }) => Effect.Effect<A, PullRequestError>,
  ): Effect.fn.Return<A, PullRequestError> {
    const pin = project.api.withReviewCredential ?? project.api.withVerifiedCredential;
    if (project.inferredOrigin || !pin) return yield* unavailable();
    const result = yield* pin(target(project, ref.number), ({ accountId, viewer }) => {
      if (
        !accountId.trim() ||
        !viewer.trim() ||
        (ref.expectedAccountId && ref.expectedAccountId !== accountId) ||
        (checkpoint && checkpoint.accountId !== accountId)
      )
        return Effect.fail(unavailable());
      return use({ accountId, viewer }).pipe(Effect.result);
    }).pipe(
      Effect.provideService(PullRequestWebOrigin, project.origin),
      Effect.mapError(unavailable),
    );
    return yield* Effect.fromResult(result);
  });

  const access = Effect.fn("IncrementalReview.access")(function* (
    project: SupportedProject,
    number: number,
  ) {
    const viewer = yield* project.api
      .getViewerPermissions({
        ...target(project, number),
        includeUpdateBranch: false,
        includeHeadSha: true,
      })
      .pipe(Effect.mapError(unavailable));
    return viewer.headSha;
  });

  const reviewProgress = Effect.fn("IncrementalReview.reviewProgress")(function* (
    input: PullRequestRef,
  ): Effect.fn.Return<PullRequestReviewProgress, PullRequestError> {
    const session = yield* enabled();
    const project = yield* requireProject(input);
    return yield* withAccount(project, input, undefined, (identity) =>
      Effect.gen(function* () {
        yield* access(project, input.number);
        const key = reviewKey(project, input.number, identity.accountId);
        const progress = yield* store.reviewProgress(key).pipe(Effect.mapError(unavailable));
        if ((yield* enabled()) !== session) return yield* unavailable();
        return { ...identity, ...progress, host: project.host, epoch: session };
      }),
    );
  });

  const save = Effect.fn("IncrementalReview.save")(function* (
    project: SupportedProject,
    input: PullRequestMarkReviewedInput,
  ): Effect.fn.Return<PullRequestReviewSaveResult, PullRequestError> {
    const { checkpoint, sha } = input;
    const key = reviewKey(project, input.number, checkpoint.accountId);
    return yield* settings
      .withSettingsSnapshot((current) =>
        Effect.flatMap(epoch, (currentEpoch) => {
          return current.incrementalPrReviewEnabled && checkpoint.epoch === currentEpoch
            ? store.markReviewed({ ...key, sha, revision: checkpoint.revision }).pipe(
                Effect.map((saved) => (saved ? ("saved" as const) : ("conflict" as const))),
                Effect.orElseSucceed(() => "failed" as const),
              )
            : Effect.succeed("unverified" as const);
        }),
      )
      .pipe(Effect.mapError(unavailable));
  });

  const markReviewed = Effect.fn("IncrementalReview.markReviewed")(function* (
    input: PullRequestMarkReviewedInput,
  ) {
    yield* enabled(input.checkpoint);
    const project = yield* requireProject(input);
    return yield* withAccount(project, input, input.checkpoint, () =>
      Effect.gen(function* () {
        const head = yield* access(project, input.number);
        if (head !== input.sha) {
          const activity = yield* project.api
            .getChangeRequestActivity(target(project, input.number))
            .pipe(Effect.mapError(unavailable));
          if (!activity.commits.some((commit) => commit.oid === input.sha))
            return yield* unavailable();
        }
        return yield* save(project, input);
      }),
    );
  });

  const compare = Effect.fn("IncrementalReview.compare")(function* (
    input: PullRequestCompareInput,
  ): Effect.fn.Return<PullRequestComparison, PullRequestError> {
    const session = yield* enabled(input.checkpoint);
    const project = yield* requireProject(input);
    const compareCommits = project.api.compareCommits;
    if (!project.api.capabilities.compareCommits || !compareCommits || input.from === input.to)
      return yield* unavailable();
    return yield* withAccount(project, input, input.checkpoint, ({ accountId }) =>
      Effect.gen(function* () {
        const ref = target(project, input.number);
        const head = yield* access(project, input.number);
        const progress = input.checkpoint
          ? yield* store
              .reviewProgress(reviewKey(project, input.number, accountId))
              .pipe(Effect.mapError(unavailable))
          : null;
        if (input.checkpoint && input.checkpoint.revision !== progress?.revision)
          return yield* unavailable();
        const activity = yield* project.api
          .getChangeRequestActivity(ref)
          .pipe(Effect.orElseSucceed(() => null));
        // A saved baseline can be off the first page or have disappeared in a force push.
        const belongs = (sha: string) =>
          sha === head || activity?.commits.some((commit) => commit.oid === sha);
        if ((!belongs(input.from) && progress?.sha !== input.from) || !belongs(input.to))
          return yield* unavailable();
        const diff = yield* compareCommits({
          ...ref,
          from: input.from,
          to: input.to,
          cursor: input.cursor,
        }).pipe(Effect.mapError(unavailable));
        if ((yield* enabled(input.checkpoint)) !== session) return yield* unavailable();
        return {
          ...diff,
          threads: diff.historyRewritten ? [] : (activity?.reviewThreads ?? []),
          threadsIncomplete:
            !activity || activity.reviewThreadsTruncated === true || activity.commentsTruncated,
        };
      }),
    );
  });

  const withReview = Effect.fn("IncrementalReview.withReview")(function* <A>(
    project: SupportedProject,
    input: PullRequestSubmitReviewInput,
    operation: Effect.Effect<A, PullRequestError>,
  ) {
    if (!input.recordReview) return yield* operation;
    yield* enabled(input.recordReview);
    return yield* withAccount(project, input, input.recordReview, () => operation);
  });

  const afterReview = Effect.fn("IncrementalReview.afterReview")(function* (
    project: SupportedProject,
    input: PullRequestSubmitReviewInput,
    sha: string | undefined,
  ): Effect.fn.Return<PullRequestReviewSaveResult | undefined, PullRequestError> {
    if (!input.recordReview) return undefined;
    if (!sha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) return "unverified";
    yield* enabled(input.recordReview);
    // GitLab's summary and verdict APIs (except approval) have no commit parameter.
    if (
      project.kind === "gitlab" &&
      input.verdict !== "approve" &&
      (yield* access(project, input.number)) !== sha
    ) {
      return "unverified";
    }
    return yield* save(project, { ...input, checkpoint: input.recordReview, sha });
  });

  return { reviewProgress, markReviewed, compare, withReview, afterReview };
});
