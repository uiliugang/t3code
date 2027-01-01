import {
  isMeituanServiceEnabled,
  PullRequestSummary,
  WorkItem,
  WorkItemError,
  WorkItemDelivery,
  WorkItemId,
  RequirementIssueError,
  ProjectId,
  issueSourceScopeKey,
  normalizeGithubIssueSource,
  type DeliveryEvidence,
  type DeliveryPullRequestEvidence,
  type DeliveryReleaseEvidence,
  type DeliveryScope,
  type DeliveryStalePlan,
  type OrchestrationV2ThreadShell,
  type ServerSettings,
  type WorkItemMutationResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as MeituanExternalStatusCache from "../persistence/MeituanExternalStatusCache.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { forkParked } from "../serverActivation.ts";
import * as Issues from "../sourceControl/IssueService.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import {
  canonicalPullRequestKeyFromUrl,
  pullRequestUrlMatchesLink,
  pullRequestUrlsMatch,
} from "../sourceControl/threadPullRequests.ts";
import * as WorkItems from "./WorkItemService.ts";
import * as Mcm from "./McmReleaseService.ts";
import * as PlusRelease from "./PlusReleaseService.ts";
import * as DeliveryCommitVerification from "./DeliveryCommitVerificationService.ts";
import {
  decideDelivery,
  deliveryNeedsAcceptance,
  isReleaseSkipped,
  resolveDeliveryWorkItemStatus,
} from "./deliveryDecision.ts";
import * as Settings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { routineSpan } from "@t3tools/shared/observability";

export class DeliverySyncReactor extends Context.Service<
  DeliverySyncReactor,
  {
    readonly drain: () => Effect.Effect<void>;
    readonly refresh: (id: WorkItemId) => Effect.Effect<WorkItemMutationResult, WorkItemError>;
  }
>()("t3/work-items/DeliverySyncReactor") {}

const isWorkItemError = Schema.is(WorkItemError);
const sameDelivery = Schema.toEquivalence(WorkItemDelivery);
const isIssueError = Schema.is(RequirementIssueError);
const isMcmError = Schema.is(Mcm.McmReleaseError);
const decodePullRequestSummaryJson = Schema.decodeEffect(Schema.fromJsonString(PullRequestSummary));

const evidencePrKey = (delivery: WorkItemDelivery): string =>
  delivery.scope.requiredPullRequests
    .map((url) =>
      delivery.evidence.pullRequests.some((pr) => pullRequestUrlsMatch(pr.url, url) && pr.merged)
        ? "1"
        : "0",
    )
    .join("");

// Only a locally invalid plan id is unfixable at this version. A remote "not found" is handled as
// a stale plan, and other failures keep bounded backoff, as does a disabled integration.
const isNonRetryableForVersion = (cause: unknown): boolean =>
  isMcmError(cause) && cause.reason === "invalid-plan";

// Missing or removed project issue sources only heal when the project's configured sources
// change, so the backoff is parked against that configuration signature rather than the item
// version alone.
const isNonRetryableIssueTarget = (cause: unknown): boolean =>
  isIssueError(cause) && cause.reason === "invalid-target";

const issueProjectSourcesSignature = (
  saved: Pick<ServerSettings, "issueProjectSources">,
  projectId: ProjectId,
): string =>
  (saved.issueProjectSources[projectId] ?? [])
    .map((source) => {
      const normalized = normalizeGithubIssueSource(source);
      return JSON.stringify([
        normalized.provider,
        normalized.host,
        issueSourceScopeKey(normalized.provider, normalized.scope),
      ]);
    })
    .sort()
    .join("|");

type RefreshOutcome = { readonly kind: "skipped" } | { readonly kind: "synced" };

// A forbidden plan is unlikely to recover without a new version or an explicit refresh, so this
// version is parked once the threshold is reached.
const MAX_TERMINAL_MCM_FAILURE_ATTEMPTS = 3;
const MISSING_COMPLETION_STATE_SYNC_ERROR = "Choose the completed state for this ONES workflow.";
const REVERT_VERIFICATION_ERROR = /^Could not verify deployment of PR #\d+:/u;

const isConfirmableTerminalMcmFailure = (cause: unknown): boolean =>
  isMcmError(cause) && cause.reason === "forbidden";

const isRevertVerificationError = (error: string | null | undefined): boolean =>
  typeof error === "string" && REVERT_VERIFICATION_ERROR.test(error);

const shouldPersistSyncError = (
  currentSyncError: string | null | undefined,
  nextSyncError: string,
): boolean => currentSyncError !== nextSyncError && !isRevertVerificationError(currentSyncError);

const syncErrorMessage = (error: unknown): string => {
  if (isIssueError(error)) {
    const operation = error.operation === "setState" ? "setState" : "read";
    return `Could not synchronize delivery: issue ${operation} (${error.reason}). ${error.message}`;
  }
  if (isMcmError(error)) return `Could not synchronize delivery: ${error.message}`;
  if (isWorkItemError(error)) return `Could not synchronize delivery: work item ${error.code}.`;
  return "Could not synchronize delivery. Check access to PRs, MCM and the issue platform.";
};

const pickNonEmpty = (...values: Array<string | null | undefined>): string | null => {
  for (const value of values) {
    const trimmed = value?.trim() ?? "";
    if (trimmed.length > 0) return trimmed;
  }
  return null;
};

type PullRequestSnapshotLike = {
  readonly title?: string | null | undefined;
  readonly headSha?: string | null | undefined;
  readonly mergeCommitSha?: string | null | undefined;
  readonly baseBranch?: string | null | undefined;
  readonly mergedAt?: string | null | undefined;
};

const buildPullRequestEvidence = (input: {
  readonly url: string;
  readonly merged: boolean;
  readonly existing?: DeliveryPullRequestEvidence | undefined;
  readonly snapshot?: PullRequestSnapshotLike | null;
  readonly summary?: PullRequestSummary | null;
}): DeliveryPullRequestEvidence => {
  const { url, merged, existing, snapshot, summary } = input;
  const snapshotBaseBranch =
    snapshot?.headSha || snapshot?.mergeCommitSha || snapshot?.mergedAt
      ? snapshot.baseBranch
      : null;
  const mergeCommitSha = pickNonEmpty(
    summary?.mergeCommitSha,
    snapshot?.mergeCommitSha,
    existing?.mergeCommitSha,
  );
  const headSha = pickNonEmpty(summary?.headSha, snapshot?.headSha, existing?.headSha);
  const baseBranch = pickNonEmpty(summary?.baseBranch, snapshotBaseBranch, existing?.baseBranch);
  const mergedAt = pickNonEmpty(summary?.mergedAt, snapshot?.mergedAt, existing?.mergedAt);
  return {
    url,
    merged,
    ...(mergeCommitSha === null ? {} : { mergeCommitSha }),
    ...(headSha === null ? {} : { headSha }),
    ...(baseBranch === null ? {} : { baseBranch }),
    ...(mergedAt === null ? {} : { mergedAt }),
  };
};

const samePullRequestEvidence = (
  left: DeliveryPullRequestEvidence,
  right: DeliveryPullRequestEvidence,
): boolean =>
  left.url === right.url &&
  left.merged === right.merged &&
  (left.mergeCommitSha ?? null) === (right.mergeCommitSha ?? null) &&
  (left.headSha ?? null) === (right.headSha ?? null) &&
  (left.baseBranch ?? null) === (right.baseBranch ?? null) &&
  (left.mergedAt ?? null) === (right.mergedAt ?? null);

const findPullRequestSnapshot = (
  sourceThreads: ReadonlyArray<OrchestrationV2ThreadShell | null>,
  url: string,
): PullRequestSnapshotLike | null => {
  const matching = sourceThreads.flatMap((thread) =>
    thread === null
      ? []
      : (thread.pullRequests ?? []).filter((link) => pullRequestUrlMatchesLink(url, link)),
  );
  return (
    matching.find((link) => link.snapshot?.state === "merged")?.snapshot ??
    matching.find((link) => link.snapshot !== null)?.snapshot ??
    null
  );
};

const needsCommitVerification = (delivery: WorkItemDelivery, releaseSkipped: boolean): boolean => {
  if (releaseSkipped) return false;
  const releases = delivery.evidence.releases;
  if (
    releases.some(
      (release) =>
        release.verificationSource === "superseded_mcm" ||
        release.verificationSource === "plus_live_commit",
    )
  )
    return true;
  return delivery.scope.changedServices.some((service) => {
    const covering = releases.find((release) => releaseCoversService(release, service));
    return (
      covering === undefined ||
      covering.verificationSource === "superseded_mcm" ||
      covering.verificationSource === "plus_live_commit"
    );
  });
};

const releaseCoversService = (
  release: DeliveryReleaseEvidence,
  service: DeliveryScope["changedServices"][number],
): boolean =>
  release.completed &&
  release.appkey === service.appkey &&
  release.target === service.target &&
  release.revision === service.revision;

const isSuccessfulPipeline = (pipeline: PlusRelease.PlusPipeline): boolean =>
  pipeline.status?.toLowerCase() === "success" &&
  pipeline.state?.toLowerCase() === "finished" &&
  pipeline.finished === true;

const liveDeploymentForProbe = (
  probe: PlusRelease.PlusLiveRelease,
): {
  readonly commits: ReadonlyArray<string>;
  readonly pipelineId: string | null;
  readonly verifiedCommitSha: string;
} | null => {
  if (probe.kind !== "live") return null;
  if (probe.inUsePackages.length > 0) {
    if (!probe.hasConfirmedDeploySuccess) return null;
    const totalPercentage = probe.inUsePackages.reduce((sum, pkg) => sum + pkg.percentage, 0);
    if (totalPercentage < 99.5) return null;
    if (probe.inUsePackages.some((pkg) => pkg.commitSha === null)) return null;
    const commits = [
      ...new Set(probe.inUsePackages.flatMap((pkg) => (pkg.commitSha ? [pkg.commitSha] : []))),
    ];
    if (commits.length === 0) return null;
    const matchedPipeline =
      probe.latestSuccessfulPipeline !== null &&
      probe.latestSuccessfulPipeline.commitSha !== null &&
      commits.includes(probe.latestSuccessfulPipeline.commitSha)
        ? probe.latestSuccessfulPipeline
        : (probe.recentPipelines.find(
            (pipeline) =>
              isSuccessfulPipeline(pipeline) &&
              pipeline.commitSha !== null &&
              commits.includes(pipeline.commitSha),
          ) ?? null);
    return {
      commits,
      pipelineId: matchedPipeline?.id ?? null,
      verifiedCommitSha: matchedPipeline?.commitSha ?? commits[0]!,
    };
  }
  if (probe.releaseType?.toLowerCase() === "web" && probe.latestSuccessfulPipeline !== null) {
    const pipeline = probe.latestSuccessfulPipeline;
    if (pipeline.commitSha === null) return null;
    return {
      commits: [pipeline.commitSha],
      pipelineId: pipeline.id,
      verifiedCommitSha: pipeline.commitSha,
    };
  }
  return null;
};

const liveCommitShasForRollbackCheck = (
  probe: PlusRelease.PlusLiveRelease,
): ReadonlyArray<string> => {
  if (probe.kind !== "live") return [];
  if (probe.inUsePackages.length > 0) {
    return [
      ...new Set(probe.inUsePackages.flatMap((pkg) => (pkg.commitSha ? [pkg.commitSha] : []))),
    ];
  }
  if (probe.releaseType?.toLowerCase() === "web" && probe.latestSuccessfulPipeline?.commitSha) {
    return [probe.latestSuccessfulPipeline.commitSha];
  }
  return [];
};

type PullRequestRead = {
  readonly evidence: DeliveryPullRequestEvidence;
  readonly parsed: ReturnType<typeof sourceControlDefinitions.parseChangeRequestUrl>;
  readonly title: string | null;
};

type PlanReadEntry =
  | {
      readonly kind: "active";
      readonly planId: string;
      readonly releases: DeliveryEvidence["releases"];
    }
  | {
      readonly kind: "keep_existing";
      readonly planId: string;
      readonly releases: DeliveryEvidence["releases"];
    }
  | {
      readonly kind: "stale";
      readonly planId: string;
      readonly reason: "not_found" | "cancelled";
      readonly releases: [];
    };

export const layer = Layer.effect(
  DeliverySyncReactor,
  Effect.gen(function* () {
    const items = yield* WorkItems.WorkItemService;
    const threads = yield* Threads.ThreadManagementService;
    const issues = yield* Issues.IssueService;
    const mcm = yield* Mcm.McmReleaseService;
    const sql = yield* SqlClient.SqlClient;
    const settings = yield* Settings.ServerSettingsService;
    const pullRequestsService = yield* Effect.serviceOption(PullRequestService.PullRequestService);
    const meituanCache = yield* Effect.serviceOption(
      MeituanExternalStatusCache.MeituanExternalStatusCache,
    );
    const plusRelease = yield* Effect.serviceOption(PlusRelease.PlusReleaseService);
    const commitVerification = yield* Effect.serviceOption(
      DeliveryCommitVerification.DeliveryCommitVerificationService,
    );
    const backgroundPolicy = yield* Effect.serviceOption(BackgroundPolicy.BackgroundPolicy);
    const itemLocks = yield* KeyedLock.make<WorkItemId>();
    const drainSerial = yield* Semaphore.make(1);
    // Drain workers pause claiming new items while a manual refresh runs, so backlog syncs never
    // delay a user-triggered refresh; per-item locks let unrelated items proceed concurrently.
    let activeManualRefreshes = 0;
    let manualRefreshesIdle = Deferred.makeUnsafe<void>();

    const awaitManualRefreshes = Effect.gen(function* () {
      while (activeManualRefreshes > 0) {
        yield* Deferred.await(manualRefreshesIdle);
      }
    });
    const beginManualRefresh = Effect.sync(() => {
      if (activeManualRefreshes === 0) manualRefreshesIdle = Deferred.makeUnsafe<void>();
      activeManualRefreshes += 1;
    });
    const endManualRefresh = Effect.gen(function* () {
      activeManualRefreshes -= 1;
      if (activeManualRefreshes === 0) {
        yield* Deferred.succeed(manualRefreshesIdle, undefined);
      }
    });

    const cachedMeituanPr = Effect.fnUntraced(function* (link: {
      readonly host: string;
      readonly repository: string;
      readonly number: number;
    }) {
      if (Option.isNone(meituanCache)) return null;
      const cached = yield* meituanCache.value.get({
        service: "sourceControl",
        kind: "pr",
        canonicalKey: MeituanExternalStatusCache.meituanPrCacheKey(link),
        ttlMs: (entry) =>
          entry.state === "closed"
            ? MeituanExternalStatusCache.MEITUAN_PR_CLOSED_TTL_MS
            : MeituanExternalStatusCache.MEITUAN_PR_OPEN_TTL_MS,
      });
      if (Option.isNone(cached)) return null;
      const decoded = yield* decodePullRequestSummaryJson(cached.value.payloadJson).pipe(
        Effect.option,
      );
      return {
        merged: cached.value.state === "merged",
        summary: Option.isSome(decoded) ? decoded.value : null,
      };
    });

    const cachedMeituanPrMerged = Effect.fnUntraced(function* (link: {
      readonly host: string;
      readonly repository: string;
      readonly number: number;
    }) {
      const cached = yield* cachedMeituanPr(link);
      return cached === null ? null : cached.merged;
    });

    const inspectPlusLive = Effect.fnUntraced(function* (input: {
      readonly appkey: string;
      readonly target: string;
      readonly repository: string;
      readonly forceRefresh: boolean;
    }) {
      if (Option.isNone(plusRelease)) return null;
      return yield* plusRelease.value
        .inspectLiveRelease({
          appkey: input.appkey,
          target: input.target,
          repository: input.repository,
          ...(input.forceRefresh ? { forceRefresh: true } : {}),
        })
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("delivery.plus-probe-failed", {
              appkey: input.appkey,
              target: input.target,
              cause,
            }).pipe(Effect.as(null)),
          ),
        );
    });

    const resolveRequiredPullRequestState = Effect.fnUntraced(function* (
      item: WorkItem,
      sourceThreads: ReadonlyArray<OrchestrationV2ThreadShell | null>,
      url: string,
      forceRefresh: boolean,
      localOnly = false,
    ) {
      const matching = sourceThreads.flatMap((thread) =>
        thread === null
          ? []
          : (thread.pullRequests ?? [])
              .filter((link) => pullRequestUrlMatchesLink(url, link))
              .map((link) => ({ thread, link })),
      );
      const mergedInThread = matching.some(({ link }) => link.snapshot?.state === "merged");
      const parsed = sourceControlDefinitions.parseChangeRequestUrl(url);
      const meituanLink =
        parsed !== null && parsed.definition.kind === "meituan" ? parsed.link : null;
      if (!forceRefresh && mergedInThread)
        return {
          merged: true as boolean | null,
          summary: null as PullRequestSummary | null,
          cachedSummary: null as PullRequestSummary | null,
          parsed,
        };
      let cachedSummary: PullRequestSummary | null = null;
      if (!forceRefresh && meituanLink !== null) {
        const cached = yield* cachedMeituanPr(meituanLink);
        if (cached !== null)
          return {
            merged: cached.merged as boolean | null,
            summary: null as PullRequestSummary | null,
            cachedSummary: cached.summary,
            parsed,
          };
      }
      if (localOnly)
        return { merged: null as boolean | null, summary: null, cachedSummary, parsed };
      const needsProvider =
        forceRefresh ||
        matching.every(
          ({ thread, link }) =>
            link.snapshot === null ||
            thread.settledOverride === "settled" ||
            thread.settledAt !== null,
        );
      const pullRequestKey = canonicalPullRequestKeyFromUrl(url);
      if (Option.isSome(pullRequestsService) && pullRequestKey !== null && needsProvider) {
        const summary = yield* pullRequestsService.value
          .summary(
            { projectId: item.projectId, ...pullRequestKey },
            { bypassCache: forceRefresh, recoverTransientFailure: false },
          )
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Failed to resolve pull request state for delivery", {
                projectId: item.projectId,
                number: pullRequestKey.number,
                cause,
              }).pipe(Effect.as(null)),
            ),
          );
        return {
          merged: summary === null ? null : summary.state === "merged",
          summary,
          cachedSummary,
          parsed,
        };
      }
      if (!needsProvider) return { merged: mergedInThread, summary: null, cachedSummary, parsed };
      return {
        merged: matching.some(({ link }) => link.snapshot !== null) ? mergedInThread : null,
        summary: null,
        cachedSummary,
        parsed,
      };
    });

    const refresh = Effect.fn("DeliverySyncReactor.refresh")(function* (
      initial: WorkItem,
      // Reports each version this attempt wrote, so a failure handler can tell its own update from
      // a concurrent external edit without stamping a stale error on the newer version.
      onWritten?: (item: WorkItem) => void,
      options?: { readonly forceRefresh?: boolean },
    ) {
      const forceRefresh = options?.forceRefresh === true;
      let item = initial;
      if (item.delivery === undefined || item.archived) return { kind: "skipped" } as const;
      if (
        item.delivery.issue.provider === "meituan" &&
        !isMeituanServiceEnabled(yield* settings.getSettings, "requirements")
      )
        return { kind: "skipped" } as const;
      let delivery: WorkItemDelivery = item.delivery;
      const scope = delivery.scope;
      if (scope.confirmedRevision !== scope.revision && !delivery.reopenRequest) {
        if (scope.requiredPullRequests.length === 0) return { kind: "skipped" } as const;
        // An unconfirmed scope may refresh PR merge evidence locally (or from the provider on an
        // explicit refresh), but must never read or write the external issue or query MCM.
        const sourceThreads = yield* Effect.forEach(item.sources, (source) =>
          threads.getThreadShell(source.threadId),
        );
        const pullRequests = yield* Effect.forEach(
          scope.requiredPullRequests,
          (url) =>
            Effect.gen(function* () {
              const existing = delivery.evidence.pullRequests.find((pr) =>
                pullRequestUrlsMatch(pr.url, url),
              );
              const state = yield* resolveRequiredPullRequestState(
                item,
                sourceThreads,
                url,
                forceRefresh,
                !forceRefresh,
              );
              const snapshot = findPullRequestSnapshot(sourceThreads, url);
              return buildPullRequestEvidence({
                url,
                merged: state.merged ?? existing?.merged ?? false,
                existing,
                snapshot,
                summary: state.summary ?? state.cachedSummary,
              });
            }),
          { concurrency: 2 },
        );
        const evidenceChanged =
          pullRequests.length !== delivery.evidence.pullRequests.length ||
          pullRequests.some((pr, index) => {
            const current = delivery.evidence.pullRequests[index];
            return current === undefined || !samePullRequestEvidence(current, pr);
          });
        const clearSyncError = delivery.syncError !== undefined && delivery.syncError !== null;
        if (evidenceChanged || clearSyncError) {
          item = yield* items.recordDelivery(item.id, item.version, {
            ...delivery,
            evidence: { ...delivery.evidence, pullRequests },
            ...(clearSyncError ? { syncError: null } : {}),
            ...(forceRefresh ? { lastSyncedAt: DateTime.formatIso(yield* DateTime.now) } : {}),
          });
          onWritten?.(item);
        }
        return { kind: "synced" } as const;
      }
      const releaseSkipped = isReleaseSkipped(delivery);
      const bypassIssueCache =
        forceRefresh ||
        delivery.reopenRequest !== undefined ||
        delivery.syncedRevision !== undefined ||
        delivery.externalStateCategory === "done" ||
        (releaseSkipped && delivery.syncedRevision === undefined);
      const target = {
        projectId: item.projectId,
        provider: delivery.issue.provider,
        scope: delivery.issue.repository,
        id: delivery.issue.id,
      };
      const readIssueBasic = () =>
        issues.read({
          ...target,
          includeTransitions: false,
          ...(bypassIssueCache ? { forceRefresh: true } : {}),
        });
      if (delivery.reopenRequest) {
        if (delivery.reopenRequest.scopeRevision !== scope.revision)
          return { kind: "skipped" } as const;
        const detail = yield* readIssueBasic();
        const current = yield* items.get(item.id);
        if (current.version !== item.version) return { kind: "skipped" } as const;
        if (detail.stateCategory === "done")
          yield* issues.setState({ ...target, state: delivery.reopenRequest.state });
        const verified = yield* issues.read({
          ...target,
          includeTransitions: false,
          forceRefresh: true,
        });
        if (verified.stateCategory === "done")
          return yield* new WorkItemError({
            code: "execution",
            message: "The issue could not be reopened.",
          });
        item = yield* items.recordDelivery(item.id, item.version, {
          ...delivery,
          reopenRequest: undefined,
          releaseSkippedRevision: undefined,
          syncedRevision: undefined,
          externalState: verified.state,
          externalStateCategory: verified.stateCategory,
          syncError: null,
          scope: { ...scope, confirmedRevision: null },
          evidence: { ...delivery.evidence, anomaly: null },
        });
        if (item.delivery) delivery = item.delivery;
        onWritten?.(item);
        return { kind: "synced" } as const;
      }
      const readOnePlan = Effect.fnUntraced(function* (
        planId: string,
      ): Effect.fn.Return<PlanReadEntry, Mcm.McmReleaseError> {
        const priorForPlan = delivery.evidence.releases.filter(
          (release) => release.planId === planId,
        );
        const fallback = mcm
          .read(planId, scope.changedServices, { forceRefresh })
          .pipe(Effect.map((releases): PlanReadEntry => ({ kind: "active", planId, releases })));
        const inspectMethod = mcm.inspect;
        const inspected =
          inspectMethod === undefined
            ? fallback
            : inspectMethod(planId, scope.changedServices, { forceRefresh }).pipe(
                Effect.catchCauseIf(
                  (cause) => !Cause.hasInterruptsOnly(cause),
                  (cause) => {
                    const failure = Cause.findErrorOption(cause);
                    if (Option.isSome(failure) && isMcmError(failure.value))
                      return Effect.fail(failure.value);
                    return fallback;
                  },
                ),
              );
        const result = yield* inspected;
        if ("cancelled" in result) {
          if (result.cancelled) {
            if (priorForPlan.length > 0)
              return { kind: "keep_existing", planId, releases: priorForPlan };
            return { kind: "stale", planId, reason: "cancelled", releases: [] };
          }
          return { kind: "active", planId, releases: result.releases };
        }
        return result;
      });
      const readPlanResults = releaseSkipped
        ? Effect.succeed([] as ReadonlyArray<PlanReadEntry>)
        : Effect.forEach(
            delivery.evidence.planIds,
            (planId) =>
              readOnePlan(planId).pipe(
                Effect.catchTags({
                  McmReleaseError: (cause) =>
                    cause.reason === "not-found"
                      ? Effect.gen(function* () {
                          const priorForPlan = delivery.evidence.releases.filter(
                            (release) => release.planId === planId,
                          );
                          if (priorForPlan.length > 0)
                            return {
                              kind: "keep_existing" as const,
                              planId,
                              releases: priorForPlan,
                            };
                          yield* Effect.logWarning("delivery.mcm-plan-not-found", {
                            id: item.id,
                            planId,
                            cause,
                          });
                          return {
                            kind: "stale" as const,
                            planId,
                            reason: "not_found" as const,
                            releases: [] as [],
                          };
                        })
                      : Effect.fail(cause),
                }),
              ),
            { concurrency: 2 },
          );
      const sourceThreadsForPullRequests = yield* Effect.forEach(item.sources, (source) =>
        threads.getThreadShell(source.threadId),
      );
      const worktreePaths = sourceThreadsForPullRequests.flatMap((thread) => {
        const path = thread?.worktreePath;
        return typeof path === "string" && path.trim().length > 0 ? [path.trim()] : [];
      });
      const readPullRequests = Effect.gen(function* () {
        if (scope.requiredPullRequests.length === 0) return [] as Array<PullRequestRead>;
        return yield* Effect.forEach(
          scope.requiredPullRequests,
          (url) =>
            Effect.gen(function* () {
              const existing = delivery.evidence.pullRequests.find((pr) =>
                pullRequestUrlsMatch(pr.url, url),
              );
              const state = yield* resolveRequiredPullRequestState(
                item,
                sourceThreadsForPullRequests,
                url,
                forceRefresh,
              );
              const snapshot = findPullRequestSnapshot(sourceThreadsForPullRequests, url);
              const merged = state.merged ?? existing?.merged ?? false;
              let evidence = buildPullRequestEvidence({
                url,
                merged,
                existing,
                snapshot,
                summary: state.summary ?? state.cachedSummary,
              });
              let title =
                state.summary?.title ?? state.cachedSummary?.title ?? snapshot?.title ?? null;
              if (
                merged &&
                state.parsed !== null &&
                state.parsed.definition.kind === "meituan" &&
                Option.isSome(commitVerification) &&
                needsCommitVerification(delivery, releaseSkipped)
              ) {
                const link = state.parsed.link;
                let summary = state.summary ?? state.cachedSummary;
                const needsSummaryRefresh =
                  Option.isSome(pullRequestsService) &&
                  summary === null &&
                  (!evidence.headSha ||
                    !evidence.baseBranch ||
                    !evidence.mergeCommitSha ||
                    !evidence.mergedAt);
                const needsLegacySummaryUpgrade =
                  Option.isSome(pullRequestsService) &&
                  state.summary === null &&
                  state.cachedSummary !== null &&
                  !evidence.mergeCommitSha &&
                  !evidence.headSha;
                if (needsSummaryRefresh || needsLegacySummaryUpgrade) {
                  summary = yield* pullRequestsService.value
                    .summary(
                      { projectId: item.projectId, ...link },
                      {
                        bypassCache: needsLegacySummaryUpgrade ? true : forceRefresh,
                        recoverTransientFailure: false,
                      },
                    )
                    .pipe(
                      Effect.catch((cause) =>
                        Effect.logWarning("Failed to resolve pull request anchor for delivery", {
                          projectId: item.projectId,
                          number: link.number,
                          cause,
                        }).pipe(Effect.as(null)),
                      ),
                    );
                  if (summary !== null) {
                    evidence = buildPullRequestEvidence({
                      url,
                      merged,
                      existing,
                      snapshot,
                      summary,
                    });
                    title = summary.title ?? title;
                  }
                }
                if (!evidence.mergeCommitSha) {
                  const resolved = yield* commitVerification.value.resolveMergedPullRequestAnchor({
                    projectId: item.projectId,
                    sourceWorktreePaths: worktreePaths,
                    repository: link.repository,
                    prNumber: link.number,
                    headSha: evidence.headSha ?? summary?.headSha ?? null,
                    baseBranch: evidence.baseBranch ?? summary?.baseBranch ?? null,
                    prTitle: summary?.title ?? title ?? null,
                    createdAt: null,
                    forceRefresh,
                  });
                  evidence = {
                    ...evidence,
                    ...(resolved.mergeCommitSha && !evidence.mergeCommitSha
                      ? { mergeCommitSha: resolved.mergeCommitSha }
                      : {}),
                    ...(resolved.mergedAt && !evidence.mergedAt
                      ? { mergedAt: resolved.mergedAt }
                      : {}),
                    ...(resolved.headSha && !evidence.headSha ? { headSha: resolved.headSha } : {}),
                    ...(resolved.baseBranch && !evidence.baseBranch
                      ? { baseBranch: resolved.baseBranch }
                      : {}),
                  };
                }
              }
              return { evidence, parsed: state.parsed, title } satisfies PullRequestRead;
            }),
          { concurrency: 2 },
        );
      });
      // Issue, MCM plan, and PR state reads are independent on the normal confirmed path.
      const [initialDetail, planReads, prReads] = yield* Effect.all(
        [readIssueBasic(), readPlanResults, readPullRequests],
        { concurrency: "unbounded" },
      );
      let detail = initialDetail;
      const pullRequests = prReads.map((read) => read.evidence);
      const findPrRead = (url: string) =>
        prReads.find((read) => pullRequestUrlsMatch(read.evidence.url, url));
      const findPrEvidence = (url: string) =>
        pullRequests.find((pr) => pullRequestUrlsMatch(pr.url, url));
      let releases: Array<DeliveryReleaseEvidence>;
      let finalPlanIds: ReadonlyArray<string>;
      let stalePlans: ReadonlyArray<DeliveryStalePlan>;
      let syncErrorFromProbe: string | null = null;
      let hadInconclusiveProbe = false;
      let newlyVerified = false;
      if (releaseSkipped) {
        releases = [...delivery.evidence.releases];
        finalPlanIds = delivery.evidence.planIds;
        stalePlans = delivery.evidence.stalePlans ?? [];
      } else {
        const detectedAt = DateTime.formatIso(yield* DateTime.now);
        const activePlanIds: Array<string> = [];
        const newlyStalePlans: Array<{
          readonly planId: string;
          readonly reason: "not_found" | "cancelled";
        }> = [];
        delivery.evidence.planIds.forEach((planId, index) => {
          const entry = planReads[index];
          if (entry?.kind === "stale") newlyStalePlans.push({ planId, reason: entry.reason });
          else activePlanIds.push(planId);
        });
        const staleById = new Map<string, DeliveryStalePlan>();
        for (const entry of delivery.evidence.stalePlans ?? []) {
          if (activePlanIds.includes(entry.planId)) continue;
          staleById.set(entry.planId, entry);
        }
        for (const stale of newlyStalePlans) {
          if (!staleById.has(stale.planId))
            staleById.set(stale.planId, {
              planId: stale.planId,
              reason: stale.reason,
              detectedAt,
            });
        }
        releases = planReads.flatMap((entry) =>
          entry.kind === "stale" ? [] : [...entry.releases],
        );
        const providerIsMeituan = delivery.issue.provider === "meituan";
        const services = scope.changedServices;
        const previousVerifiedReleases = delivery.evidence.releases.filter(
          (release) =>
            release.verificationSource === "superseded_mcm" ||
            release.verificationSource === "plus_live_commit",
        );
        const rollbackCheckedServiceKeys = new Set<string>();
        const serviceVerificationKey = (
          service: DeliveryScope["changedServices"][number],
        ): string => `${service.appkey}\0${service.target}\0${service.revision}`;
        if (providerIsMeituan) {
          for (const release of previousVerifiedReleases) {
            const service = services.find((candidate) => releaseCoversService(release, candidate));
            if (service === undefined) continue;
            if (releases.some((candidate) => releaseCoversService(candidate, service))) continue;
            let preserve = true;
            if (
              Option.isSome(plusRelease) &&
              Option.isSome(commitVerification) &&
              release.verifiedCommitSha
            ) {
              const parsed = sourceControlDefinitions.parseChangeRequestUrl(service.revision);
              if (parsed !== null && parsed.definition.kind === "meituan") {
                const prEvidence = findPrEvidence(service.revision);
                const prRead = findPrRead(service.revision);
                const probe = yield* inspectPlusLive({
                  appkey: service.appkey,
                  target: service.target,
                  repository: parsed.link.repository,
                  forceRefresh,
                });
                if (probe === null || probe.kind !== "live") {
                  hadInconclusiveProbe = true;
                } else {
                  const liveCommits = liveCommitShasForRollbackCheck(probe);
                  if (liveCommits.length === 0) {
                    hadInconclusiveProbe = true;
                  } else {
                    const verification = yield* commitVerification.value.verifyCommitDeployed({
                      projectId: item.projectId,
                      sourceWorktreePaths: worktreePaths,
                      repository: parsed.link.repository,
                      prCommitSha:
                        prEvidence?.mergeCommitSha ??
                        prEvidence?.headSha ??
                        release.verifiedCommitSha,
                      headSha: prEvidence?.headSha ?? null,
                      prNumber: parsed.link.number,
                      prTitle: prRead?.title ?? null,
                      baseBranch: prEvidence?.baseBranch ?? null,
                      prodCommitShas: liveCommits,
                      forceRefresh,
                    });
                    if (verification.status === "unverifiable") {
                      hadInconclusiveProbe = true;
                    } else if (verification.status === "reverted") {
                      preserve = false;
                      rollbackCheckedServiceKeys.add(serviceVerificationKey(service));
                      if (syncErrorFromProbe === null) {
                        const shortSha = verification.revertCommitSha.slice(0, 7);
                        syncErrorFromProbe = `Could not verify deployment of PR #${parsed.link.number}: commit ${shortSha} reverted it (${verification.revertSubject}). Confirm whether to redeploy or reopen the issue.`;
                      }
                    } else if (verification.status === "not_deployed") {
                      preserve = false;
                      rollbackCheckedServiceKeys.add(serviceVerificationKey(service));
                    }
                  }
                }
              }
            }
            if (preserve) releases.push(release);
          }
          const allRequiredMerged = scope.requiredPullRequests.every((url) =>
            pullRequests.some((pr) => pullRequestUrlsMatch(pr.url, url) && pr.merged),
          );
          const canProbe =
            Option.isSome(plusRelease) &&
            Option.isSome(commitVerification) &&
            (allRequiredMerged || staleById.size > 0);
          if (canProbe) {
            const probeOutcomes = yield* Effect.forEach(
              services,
              (service) =>
                Effect.gen(function* () {
                  if (rollbackCheckedServiceKeys.has(serviceVerificationKey(service))) return null;
                  if (releases.some((release) => releaseCoversService(release, service)))
                    return null;
                  const prEvidence = findPrEvidence(service.revision);
                  if (prEvidence === undefined || !prEvidence.merged) return null;
                  const parsed = sourceControlDefinitions.parseChangeRequestUrl(service.revision);
                  if (parsed === null || parsed.definition.kind !== "meituan") return null;
                  const link = parsed.link;
                  const probe = yield* inspectPlusLive({
                    appkey: service.appkey,
                    target: service.target,
                    repository: link.repository,
                    forceRefresh,
                  });
                  if (probe === null) {
                    hadInconclusiveProbe = true;
                    return { kind: "skipped" as const };
                  }
                  if (probe.kind !== "live") return { kind: "skipped" as const };
                  const deployment = liveDeploymentForProbe(probe);
                  if (deployment === null) return { kind: "not_deployed" as const };
                  const prCommitSha = prEvidence.mergeCommitSha ?? prEvidence.headSha ?? null;
                  if (prCommitSha === null) return { kind: "not_deployed" as const };
                  const prRead = findPrRead(service.revision);
                  const verification = yield* commitVerification.value.verifyCommitDeployed({
                    projectId: item.projectId,
                    sourceWorktreePaths: worktreePaths,
                    repository: link.repository,
                    prCommitSha,
                    headSha: prEvidence.headSha ?? null,
                    prNumber: link.number,
                    prTitle: prRead?.title ?? null,
                    baseBranch: prEvidence.baseBranch ?? null,
                    prodCommitShas: deployment.commits,
                    forceRefresh,
                  });
                  if (verification.status === "unverifiable") {
                    hadInconclusiveProbe = true;
                    return { kind: "skipped" as const };
                  }
                  if (verification.status === "reverted") {
                    const shortSha = verification.revertCommitSha.slice(0, 7);
                    return {
                      kind: "reverted" as const,
                      message: `Could not verify deployment of PR #${link.number}: commit ${shortSha} reverted it (${verification.revertSubject}). Confirm whether to redeploy or reopen the issue.`,
                    };
                  }
                  if (verification.status !== "deployed") return { kind: "not_deployed" as const };
                  let supersededPlanId: string | null = null;
                  const findPlan = mcm.findPlanByPipelineId;
                  if (deployment.pipelineId !== null && findPlan !== undefined) {
                    supersededPlanId = yield* findPlan({
                      appkey: service.appkey,
                      target: service.target,
                      pipelineId: deployment.pipelineId,
                      ...(forceRefresh ? { forceRefresh: true } : {}),
                    }).pipe(
                      Effect.catchCauseIf(
                        (cause) => !Cause.hasInterruptsOnly(cause),
                        () => Effect.succeed(null),
                      ),
                    );
                  }
                  const verificationSource =
                    supersededPlanId !== null
                      ? ("superseded_mcm" as const)
                      : ("plus_live_commit" as const);
                  const planId =
                    supersededPlanId ??
                    (deployment.pipelineId !== null
                      ? `plus:${deployment.pipelineId}`
                      : `plus:${deployment.verifiedCommitSha.slice(0, 7)}`);
                  return {
                    kind: "released" as const,
                    release: {
                      ...service,
                      planId,
                      completed: true,
                      verificationSource,
                      verifiedCommitSha: deployment.verifiedCommitSha,
                      ...(deployment.pipelineId === null
                        ? {}
                        : { pipelineId: deployment.pipelineId }),
                      verifiedAt: detectedAt,
                    } satisfies DeliveryReleaseEvidence,
                  };
                }),
              { concurrency: 1 },
            );
            for (const outcome of probeOutcomes) {
              if (outcome === null) continue;
              if (outcome.kind === "released") {
                releases.push(outcome.release);
                newlyVerified = true;
              } else if (outcome.kind === "reverted" && syncErrorFromProbe === null)
                syncErrorFromProbe = outcome.message;
            }
          }
        }
        const allServicesCovered =
          services.length > 0 &&
          services.every((service) =>
            releases.some((release) => releaseCoversService(release, service)),
          );
        const supersededRelease = releases.find(
          (release) => release.verificationSource === "superseded_mcm",
        );
        const plusLiveRelease = releases.find(
          (release) => release.verificationSource === "plus_live_commit",
        );
        const directRelease =
          releases.find(
            (release) =>
              release.verificationSource === "direct_mcm" &&
              services.some((service) => releaseCoversService(release, service)),
          ) ?? releases.find((release) => release.verificationSource === "direct_mcm");
        const annotation = !allServicesCovered
          ? null
          : supersededRelease !== undefined
            ? {
                supersededByPlanId: supersededRelease.planId as string | null,
                verifiedCommitSha: supersededRelease.verifiedCommitSha ?? null,
              }
            : plusLiveRelease !== undefined
              ? {
                  supersededByPlanId: null as string | null,
                  verifiedCommitSha: plusLiveRelease.verifiedCommitSha ?? null,
                }
              : directRelease !== undefined
                ? {
                    supersededByPlanId: directRelease.planId as string | null,
                    verifiedCommitSha: null as string | null,
                  }
                : null;
        let staleList = [...staleById.values()];
        if (annotation !== null) {
          staleList = staleList.map((entry) =>
            entry.reason === "unbound"
              ? entry
              : {
                  ...entry,
                  supersededByPlanId:
                    annotation.supersededByPlanId ?? entry.supersededByPlanId ?? null,
                  verifiedCommitSha:
                    annotation.verifiedCommitSha ?? entry.verifiedCommitSha ?? null,
                },
          );
        }
        let nextPlanIds = [...activePlanIds];
        if (allServicesCovered) {
          const coveringPlanIds = new Set(
            releases.filter((release) => release.completed).map((release) => release.planId),
          );
          const remainingDrafts = nextPlanIds.filter((planId) => !coveringPlanIds.has(planId));
          if (remainingDrafts.length > 0) {
            nextPlanIds = nextPlanIds.filter((planId) => coveringPlanIds.has(planId));
            const staleIds = new Set(staleList.map((entry) => entry.planId));
            for (const planId of remainingDrafts) {
              if (staleIds.has(planId)) continue;
              staleList.push({
                planId,
                reason: "superseded",
                detectedAt,
                ...(annotation === null
                  ? {}
                  : {
                      supersededByPlanId: annotation.supersededByPlanId,
                      verifiedCommitSha: annotation.verifiedCommitSha,
                    }),
              });
            }
          }
        }
        finalPlanIds = nextPlanIds;
        stalePlans = staleList;
      }
      const hadCompleteRelease = delivery.evidence.releases.length > 0;
      const {
        stalePlans: _previousStalePlans,
        anomaly: previousAnomaly,
        ...evidenceBase
      } = delivery.evidence;
      let anomaly = previousAnomaly;
      if (
        delivery.syncedRevision !== undefined &&
        hadCompleteRelease &&
        releases.length < delivery.evidence.releases.length
      )
        anomaly =
          "A previously completed deployment no longer covers this delivery. Confirm whether to reopen the issue.";
      const wasExternallyCompleted =
        delivery.syncedRevision !== undefined ||
        (delivery.externalStateCategory === "done" &&
          decideDelivery(
            delivery.issue.provider,
            scope,
            delivery.evidence,
            delivery.externalStateCategory,
            { releaseSkipped },
          ).progress === "delivery_complete");
      if (wasExternallyCompleted && detail.stateCategory !== "done")
        anomaly = "The external issue was reopened. Confirm before resuming automatic completion.";
      const evidence: DeliveryEvidence = {
        ...evidenceBase,
        anomaly,
        pullRequests,
        releases,
        planIds: [...finalPlanIds],
        ...(stalePlans.length > 0 ? { stalePlans } : {}),
      };
      const decision = decideDelivery(
        delivery.issue.provider,
        scope,
        evidence,
        detail.stateCategory,
        { releaseSkipped },
      );
      // ONES needs the full transition list only when it is about to close the issue, so that the
      // completed-state choice and the write can be derived from the current workflow.
      if (
        delivery.issue.provider === "meituan" &&
        decision.nextAction === "complete_external" &&
        detail.stateCategory !== "done"
      )
        detail = yield* issues.read({
          ...target,
          includeTransitions: true,
          ...(bypassIssueCache ? { forceRefresh: true } : {}),
        });
      const completedTransitions = detail.transitions.filter(
        (transition) => transition.category === "DONE",
      );
      const state =
        delivery.issue.provider === "github"
          ? "completed"
          : (delivery.completionState ??
            (completedTransitions.length === 1 ? completedTransitions[0]?.value : undefined));
      const missingCompletionState =
        decision.nextAction === "complete_external" &&
        detail.stateCategory !== "done" &&
        (state === undefined ||
          (delivery.issue.provider === "meituan" &&
            !completedTransitions.some((transition) => transition.value === state)));
      const preserveRevertWarning =
        decision.nextAction === "none" &&
        syncErrorFromProbe === null &&
        hadInconclusiveProbe &&
        isRevertVerificationError(delivery.syncError) &&
        !newlyVerified &&
        decision.progress !== "delivery_complete";
      const updated = {
        ...delivery,
        evidence,
        externalState: detail.state,
        externalStateCategory: detail.stateCategory,
        syncError: missingCompletionState
          ? MISSING_COMPLETION_STATE_SYNC_ERROR
          : syncErrorFromProbe !== null
            ? syncErrorFromProbe
            : decision.nextAction !== "none" && delivery.syncedRevision === undefined
              ? (delivery.syncError ?? null)
              : preserveRevertWarning
                ? (delivery.syncError ?? null)
                : null,
      };
      if (
        !sameDelivery(updated, delivery) ||
        resolveDeliveryWorkItemStatus(item, updated) !== item.status
      ) {
        delivery = { ...updated, lastSyncedAt: DateTime.formatIso(yield* DateTime.now) };
        item = yield* items.recordDelivery(item.id, item.version, delivery);
        onWritten?.(item);
      }
      if (decision.nextAction === "complete_external" && delivery.syncedRevision === undefined) {
        if (detail.stateCategory === "done") {
          item = yield* items.recordDelivery(item.id, item.version, {
            ...delivery,
            syncedRevision: scope.revision,
            syncError: null,
          });
          if (item.delivery) delivery = item.delivery;
          onWritten?.(item);
          return { kind: "synced" } as const;
        }
        if (
          state === undefined ||
          (delivery.issue.provider === "meituan" &&
            !completedTransitions.some((transition) => transition.value === state))
        ) {
          return { kind: "synced" } as const;
        }
        // Acquire before the final read, outside the global writer and SQLite transaction.
        return yield* items.withDeliveryCompletionLock(
          item.id,
          Effect.gen(function* () {
            const current = yield* items.get(item.id);
            if (
              current.version !== item.version ||
              deliveryNeedsAcceptance(current) ||
              current.delivery?.scope.confirmedRevision !== scope.revision
            )
              return { kind: "skipped" } as const;
            yield* issues.setState({ ...target, state });
            const verified = yield* issues.read({
              ...target,
              includeTransitions: false,
              forceRefresh: true,
            });
            if (verified.stateCategory !== "done")
              return yield* new WorkItemError({
                code: "execution",
                message: "The external issue completion could not be confirmed.",
              });
            item = yield* items.recordDelivery(item.id, item.version, {
              ...current.delivery,
              syncedRevision: scope.revision,
              externalState: verified.state,
              externalStateCategory: verified.stateCategory,
              syncError: null,
            });
            onWritten?.(item);
            return { kind: "synced" } as const;
          }),
        );
      }
      return { kind: "synced" } as const;
    });

    const SYNC_FAILURE_BASE_BACKOFF_MS = 60_000;
    const SYNC_FAILURE_MAX_BACKOFF_MS = 15 * 60_000;
    const STEADY_SETTLED_POLL_INTERVAL_MS = 15 * 60_000;
    const STEADY_SETTLED_MAX_POLL_INTERVAL_MS = 60 * 60_000;
    const STEADY_AWAITING_MERGE_POLL_INTERVAL_MS = 5 * 60_000;
    const STEADY_AWAITING_MERGE_MAX_POLL_INTERVAL_MS = 15 * 60_000;
    const STEADY_AWAITING_RELEASE_POLL_INTERVAL_MS = 5 * 60_000;
    const STEADY_AWAITING_RELEASE_MAX_POLL_INTERVAL_MS = 15 * 60_000;
    type SyncFailureBackoff = {
      readonly attempts: number;
      readonly consecutiveTerminalMcmAttempts: number;
      readonly nextAttemptAtMs: number;
      readonly version: number;
      readonly issueSourcesSignature?: string;
    };
    type SteadyPollEntry = {
      readonly version: number;
      readonly kind: "settled" | "awaiting_merge" | "awaiting_release";
      readonly prKey: string;
      readonly unchangedPolls: number;
      readonly nextPollAtMs: number;
    };
    const failureBackoffByItemId = new Map<WorkItemId, SyncFailureBackoff>();
    const steadyPollByItemId = new Map<WorkItemId, SteadyPollEntry>();
    let lastDrainedId: WorkItemId | undefined;

    const recordFailureBackoff = Effect.fnUntraced(function* (
      id: WorkItemId,
      projectId: ProjectId,
      initialVersion: number,
      currentVersion: number,
      backoff: SyncFailureBackoff | undefined,
      cause: unknown,
    ) {
      const attempts = backoff?.version === initialVersion ? backoff.attempts + 1 : 1;
      const consecutiveTerminalMcmAttempts = isConfirmableTerminalMcmFailure(cause)
        ? (backoff?.version === initialVersion ? backoff.consecutiveTerminalMcmAttempts : 0) + 1
        : 0;
      // Only a new item version can fix a permanently invalid plan, and a forbidden plan is
      // unlikely to recover on its own, so park this version instead of polling it forever.
      if (
        isNonRetryableForVersion(cause) ||
        consecutiveTerminalMcmAttempts >= MAX_TERMINAL_MCM_FAILURE_ATTEMPTS
      ) {
        failureBackoffByItemId.set(id, {
          attempts,
          consecutiveTerminalMcmAttempts,
          nextAttemptAtMs: Number.POSITIVE_INFINITY,
          version: currentVersion,
        });
        return;
      }
      if (isNonRetryableIssueTarget(cause)) {
        const issueSourcesSignature = yield* settings.getSettings.pipe(
          Effect.map((saved) => issueProjectSourcesSignature(saved, projectId)),
          Effect.orElseSucceed(() => ""),
        );
        failureBackoffByItemId.set(id, {
          attempts,
          consecutiveTerminalMcmAttempts,
          nextAttemptAtMs: Number.POSITIVE_INFINITY,
          version: currentVersion,
          issueSourcesSignature,
        });
        return;
      }
      const delayMs = Math.min(
        SYNC_FAILURE_MAX_BACKOFF_MS,
        SYNC_FAILURE_BASE_BACKOFF_MS * Math.pow(2, attempts - 1),
      );
      failureBackoffByItemId.set(id, {
        attempts,
        consecutiveTerminalMcmAttempts,
        nextAttemptAtMs: (yield* Clock.currentTimeMillis) + delayMs,
        version: currentVersion,
      });
    });

    // Runs inside drainOnce's span to avoid per-item span overhead when checking local PR snapshots.
    const loadMergedPullRequestKey = Effect.fnUntraced(function* (item: WorkItem) {
      const delivery = item.delivery;
      if (delivery === undefined) return "";
      const pullRequests = yield* Effect.forEach(item.sources, (source) =>
        threads.getThreadShell(source.threadId),
      );
      const links = pullRequests.flatMap((thread) => thread?.pullRequests ?? []);
      const keys: string[] = [];
      for (const url of delivery.scope.requiredPullRequests) {
        const mergedInThread = links.some(
          (link) => pullRequestUrlMatchesLink(url, link) && link.snapshot?.state === "merged",
        );
        if (mergedInThread) {
          keys.push("1");
          continue;
        }
        const parsed = sourceControlDefinitions.parseChangeRequestUrl(url);
        if (
          parsed !== null &&
          parsed.definition.kind === "meituan" &&
          Option.isSome(meituanCache)
        ) {
          const cached = yield* cachedMeituanPrMerged(parsed.link);
          keys.push(cached === true ? "1" : "0");
        } else {
          keys.push("0");
        }
      }
      return keys.join("");
    });

    const recordSteadyPoll = Effect.fnUntraced(function* (
      latest: WorkItem,
      previousSteady?: SteadyPollEntry,
    ) {
      const delivery = latest.delivery;
      if (delivery === undefined || latest.archived || delivery.reopenRequest !== undefined) {
        return;
      }
      const awaitingCompletionState = delivery.syncError === MISSING_COMPLETION_STATE_SYNC_ERROR;
      const revertWarning = isRevertVerificationError(delivery.syncError);
      if (Boolean(delivery.syncError) && !awaitingCompletionState && !revertWarning) {
        return;
      }
      const scope = delivery.scope;
      const now = yield* Clock.currentTimeMillis;
      // Consecutive unchanged polls back off (settled 15m -> 30m -> 60m; awaiting_merge,
      // awaiting_plan, awaiting_release and revert warnings 5m -> 10m -> 15m) so idle items do
      // not spawn CLI reads indefinitely; edits, PR merge progress, or manual refresh reset the
      // cadence.
      const nextBackoffEntry = (
        kind: SteadyPollEntry["kind"],
        baseIntervalMs: number,
        maxIntervalMs: number,
        prKey = "",
      ): SteadyPollEntry => {
        const unchangedPolls =
          previousSteady !== undefined &&
          previousSteady.kind === kind &&
          previousSteady.version === latest.version &&
          previousSteady.prKey === prKey
            ? Math.min(previousSteady.unchangedPolls + 1, 8)
            : 0;
        const intervalMs = Math.min(maxIntervalMs, baseIntervalMs * Math.pow(2, unchangedPolls));
        return {
          version: latest.version,
          kind,
          prKey,
          unchangedPolls,
          nextPollAtMs: now + intervalMs,
        };
      };
      if (awaitingCompletionState) {
        // Waiting for the user to choose a workflow completion state: check back on the slow
        // settled cadence to catch an external close, while any local edit bumps `version` and
        // wakes the next drain immediately.
        steadyPollByItemId.set(
          latest.id,
          nextBackoffEntry(
            "settled",
            STEADY_SETTLED_POLL_INTERVAL_MS,
            STEADY_SETTLED_MAX_POLL_INTERVAL_MS,
          ),
        );
        return;
      }
      if (scope.confirmedRevision !== scope.revision) {
        if (scope.requiredPullRequests.length === 0) return;
        const prKey = yield* loadMergedPullRequestKey(latest);
        steadyPollByItemId.set(
          latest.id,
          nextBackoffEntry(
            "awaiting_merge",
            STEADY_AWAITING_MERGE_POLL_INTERVAL_MS,
            STEADY_AWAITING_MERGE_MAX_POLL_INTERVAL_MS,
            prKey,
          ),
        );
        return;
      }
      const allPullRequestsMerged = scope.requiredPullRequests.every((url) =>
        delivery.evidence.pullRequests.some((pr) => pullRequestUrlsMatch(pr.url, url) && pr.merged),
      );
      if (
        delivery.syncedRevision === scope.revision ||
        (allPullRequestsMerged && delivery.externalStateCategory === "done") ||
        delivery.evidence.anomaly !== null ||
        scope.requiredPullRequests.length === 0
      ) {
        steadyPollByItemId.set(
          latest.id,
          nextBackoffEntry(
            "settled",
            STEADY_SETTLED_POLL_INTERVAL_MS,
            STEADY_SETTLED_MAX_POLL_INTERVAL_MS,
          ),
        );
        return;
      }
      if (!allPullRequestsMerged) {
        steadyPollByItemId.set(
          latest.id,
          nextBackoffEntry(
            "awaiting_merge",
            STEADY_AWAITING_MERGE_POLL_INTERVAL_MS,
            STEADY_AWAITING_MERGE_MAX_POLL_INTERVAL_MS,
            evidencePrKey(delivery),
          ),
        );
      } else {
        steadyPollByItemId.set(
          latest.id,
          nextBackoffEntry(
            "awaiting_release",
            STEADY_AWAITING_RELEASE_POLL_INTERVAL_MS,
            STEADY_AWAITING_RELEASE_MAX_POLL_INTERVAL_MS,
          ),
        );
      }
    });

    const drainOnce = Effect.fn("DeliverySyncReactor.drain", { attributes: routineSpan })(
      function* (respectSteadyPollInterval: boolean) {
        yield* drainSerial
          .withPermits(1)(
            Effect.gen(function* () {
              const deadline = (yield* Clock.currentTimeMillis) + 30_000;
              const savedSettings = yield* settings.getSettings.pipe(
                Effect.orElseSucceed((): ServerSettings | null => null),
              );
              const rows = yield* sql<{
                id: WorkItemId;
              }>`SELECT id FROM work_items WHERE json_extract(item_json, '$.delivery') IS NOT NULL AND json_extract(item_json, '$.archived') = 0 ORDER BY id`;
              const activeIds = new Set(rows.map((row) => row.id));
              for (const id of failureBackoffByItemId.keys()) {
                if (!activeIds.has(id)) failureBackoffByItemId.delete(id);
              }
              for (const id of steadyPollByItemId.keys()) {
                if (!activeIds.has(id)) steadyPollByItemId.delete(id);
              }
              const start = rows.findIndex(
                (row) => lastDrainedId === undefined || row.id > lastDrainedId,
              );
              const ordered = start < 0 ? rows : [...rows.slice(start), ...rows.slice(0, start)];
              let cursor = 0;
              let visitedLastId: WorkItemId | undefined;
              const runWorker = Effect.gen(function* () {
                while (true) {
                  yield* awaitManualRefreshes;
                  if ((yield* Clock.currentTimeMillis) >= deadline) return;
                  if (cursor >= ordered.length) return;
                  const { id } = ordered[cursor++]!;
                  visitedLastId = id;
                  yield* itemLocks.withLock(
                    id,
                    Effect.gen(function* () {
                      const loaded = yield* items.get(id).pipe(Effect.result);
                      if (loaded._tag === "Failure") {
                        yield* Effect.logWarning("delivery.load-failed", {
                          id,
                          cause: loaded.failure,
                        });
                        return;
                      }
                      const item = loaded.success;
                      if (item.delivery === undefined || item.archived) return;
                      const now = yield* Clock.currentTimeMillis;
                      const backoff = failureBackoffByItemId.get(item.id);
                      if (backoff !== undefined && backoff.version === item.version) {
                        const issueSourcesChanged =
                          backoff.issueSourcesSignature !== undefined &&
                          savedSettings !== null &&
                          issueProjectSourcesSignature(savedSettings, item.projectId) !==
                            backoff.issueSourcesSignature;
                        if (!issueSourcesChanged && now < backoff.nextAttemptAtMs) {
                          return;
                        }
                      }
                      failureBackoffByItemId.delete(item.id);
                      let previousSteady: SteadyPollEntry | undefined;
                      if (respectSteadyPollInterval) {
                        const steady = steadyPollByItemId.get(item.id);
                        if (steady !== undefined && steady.version === item.version) {
                          if (now < steady.nextPollAtMs) {
                            if (steady.kind === "settled" || steady.kind === "awaiting_release") {
                              return;
                            }
                            const currentPrKey = yield* loadMergedPullRequestKey(item).pipe(
                              Effect.result,
                            );
                            if (currentPrKey._tag === "Failure") {
                              yield* Effect.logWarning("delivery.pr-snapshot-check-failed", {
                                id: item.id,
                                cause: currentPrKey.failure,
                              });
                              return;
                            }
                            if (currentPrKey.success === steady.prKey) return;
                          } else {
                            previousSteady = steady;
                          }
                        }
                      }
                      steadyPollByItemId.delete(item.id);
                      if (
                        item.delivery.scope.confirmedRevision !== item.delivery.scope.revision &&
                        !item.delivery.reopenRequest &&
                        item.delivery.scope.requiredPullRequests.length === 0
                      ) {
                        return;
                      }
                      // Track the latest version this attempt itself wrote. A version beyond it
                      // can only come from a concurrent external edit.
                      const attempt = { item };
                      const outcome: RefreshOutcome = yield* refresh(
                        item,
                        (written) => {
                          attempt.item = written;
                        },
                        { forceRefresh: false },
                      ).pipe(
                        Effect.catch((cause) =>
                          Effect.gen(function* () {
                            yield* Effect.logWarning("delivery.sync-failed", {
                              id: item.id,
                              cause,
                            });
                            const syncError = syncErrorMessage(cause);
                            let current = yield* items.get(WorkItemId.make(item.id));
                            // The user may have fixed the item while this attempt was in flight.
                            // A newer version owns its own state, so never stamp this failure on it
                            // or park it behind the old version's backoff.
                            if (current.version !== attempt.item.version)
                              return { kind: "skipped" as const };
                            if (
                              current.delivery !== undefined &&
                              shouldPersistSyncError(current.delivery.syncError, syncError)
                            ) {
                              current = yield* items.recordDelivery(current.id, current.version, {
                                ...current.delivery,
                                syncError,
                              });
                            }
                            yield* recordFailureBackoff(
                              item.id,
                              item.projectId,
                              item.version,
                              current.version,
                              backoff,
                              cause,
                            );
                            return { kind: "skipped" as const };
                          }),
                        ),
                      );
                      if (outcome.kind === "synced") {
                        yield* recordSteadyPoll(attempt.item, previousSteady);
                      }
                    }).pipe(Effect.ignoreCause({ log: true })),
                  );
                }
              });
              yield* Effect.all([runWorker, runWorker], { concurrency: 2, discard: true });
              if (visitedLastId !== undefined) lastDrainedId = visitedLastId;
            }),
          )
          .pipe(Effect.ignoreCause({ log: true }));
      },
    );
    const refreshDelivery = Effect.fn("DeliverySyncReactor.refreshDelivery")(
      function* (id: WorkItemId) {
        yield* Effect.acquireUseRelease(
          beginManualRefresh,
          () =>
            itemLocks.withLock(
              id,
              Effect.gen(function* () {
                const previousBackoff = failureBackoffByItemId.get(id);
                failureBackoffByItemId.delete(id);
                steadyPollByItemId.delete(id);
                const initial = yield* items.get(id);
                const attempt = { item: initial };
                const outcome: RefreshOutcome = yield* refresh(
                  attempt.item,
                  (written) => {
                    attempt.item = written;
                  },
                  { forceRefresh: true },
                ).pipe(
                  Effect.tapError((cause) =>
                    Effect.gen(function* () {
                      const current = yield* items.get(id).pipe(Effect.option);
                      if (
                        Option.isNone(current) ||
                        current.value.version !== attempt.item.version
                      ) {
                        return;
                      }
                      let latest = current.value;
                      const syncError = syncErrorMessage(cause);
                      if (
                        latest.delivery !== undefined &&
                        shouldPersistSyncError(latest.delivery.syncError, syncError)
                      ) {
                        const recorded = yield* items
                          .recordDelivery(latest.id, latest.version, {
                            ...latest.delivery,
                            syncError,
                          })
                          .pipe(Effect.option);
                        if (Option.isSome(recorded)) {
                          latest = recorded.value;
                        }
                      }
                      yield* recordFailureBackoff(
                        id,
                        initial.projectId,
                        initial.version,
                        latest.version,
                        previousBackoff,
                        cause,
                      );
                    }),
                  ),
                );
                if (outcome.kind === "synced") {
                  yield* recordSteadyPoll(attempt.item);
                }
              }),
            ),
          () => endManualRefresh,
        );
        return { item: yield* items.get(id) };
      },
      Effect.mapError((cause) =>
        isWorkItemError(cause)
          ? cause
          : new WorkItemError({
              code: "execution",
              message: syncErrorMessage(cause),
              cause,
            }),
      ),
    );
    // Delegates directly to drainOnce so background and explicit drains share one span definition.
    const drain = Effect.fnUntraced(function* () {
      yield* drainOnce(false);
    });
    const periodicDrain = Option.isNone(backgroundPolicy)
      ? drainOnce(true)
      : backgroundPolicy.value.shouldRunHostWork.pipe(
          Effect.flatMap((allowed) => (allowed ? drainOnce(true) : Effect.void)),
        );
    yield* forkParked(
      periodicDrain.pipe(
        Effect.provideService(GitVcsDriver.BackgroundGitWork, true),
        Effect.provideService(VcsProcess.Background, true),
        Effect.repeat(Schedule.spaced("1 minute")),
        Effect.asVoid,
      ),
    );
    return { drain, refresh: refreshDelivery };
  }),
);
