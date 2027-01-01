import {
  CommandId,
  type OrchestrationProjectShell,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type PullRequestSummary,
  type RunId,
  type ThreadId,
  ThreadLinkedPullRequest,
} from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { routineSpan } from "@t3tools/shared/observability";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { makeLinkedThreadsChangeDetector } from "../pullRequest/linkedThreads.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../serverActivation.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { makeNoPullRequestRechecks } from "./noPullRequestRechecks.ts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";
import * as Orchestrator from "./Orchestrator.ts";

class ThreadPullRequestServiceV2 extends Context.Service<
  ThreadPullRequestServiceV2,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ThreadPullRequestService/ThreadPullRequestServiceV2") {}

function samePullRequest(
  left: ThreadLinkedPullRequest | null | undefined,
  right: ThreadLinkedPullRequest | null,
): boolean {
  if (left == null || right === null) return left == null && right === null;
  return (
    left.projectId === right.projectId &&
    left.repository.toLowerCase() === right.repository.toLowerCase() &&
    left.number === right.number &&
    left.url === right.url
  );
}

function pullRequestPredatesThread(
  pullRequest: Pick<PullRequestSummary, "state" | "closedAt" | "mergedAt">,
  createdAt: DateTime.Utc,
): boolean {
  const terminalAt =
    pullRequest.state === "merged"
      ? pullRequest.mergedAt
      : pullRequest.state === "closed"
        ? pullRequest.closedAt
        : null;
  return terminalAt != null && Date.parse(terminalAt) < DateTime.toEpochMillis(createdAt);
}

const resolveProjectForPullRequestDiscovery = Effect.fn(
  "ThreadPullRequestServiceV2.resolveProject",
)(function* (
  project: OrchestrationProjectShell,
  repositoryIdentities: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"],
  options?: { readonly refresh?: boolean },
) {
  // Post-turn discovery refreshes 15-minute identity caches because agents may add remotes.
  const repositoryIdentity = yield* repositoryIdentities.resolve(project.workspaceRoot, {
    refresh: options?.refresh ?? false,
  });
  return {
    project: { ...project, repositoryIdentity },
    repository: sourceControlDefinitions.repositorySelector(repositoryIdentity),
  };
});

const threadPullRequestLinksEqual = Schema.toEquivalence(Schema.NullOr(ThreadLinkedPullRequest));

function projectWorkspaceMatchesSnapshot(
  currentProject: Option.Option<Pick<OrchestrationProjectShell, "workspaceRoot">>,
  expectedWorkspaceRoot: string,
): boolean {
  return (
    Option.isSome(currentProject) && currentProject.value.workspaceRoot === expectedWorkspaceRoot
  );
}

function threadMatchesPullRequestSnapshot(
  currentThread: Pick<
    OrchestrationV2ThreadShell,
    | "archivedAt"
    | "deletedAt"
    | "projectId"
    | "branch"
    | "worktreePath"
    | "linkedPullRequest"
    | "branchPullRequest"
  > | null,
  expectedThread: Pick<
    OrchestrationV2ThreadShell,
    "branch" | "worktreePath" | "linkedPullRequest" | "branchPullRequest"
  >,
  expectedProjectId: ProjectId,
): boolean {
  return (
    currentThread !== null &&
    currentThread.archivedAt === null &&
    currentThread.deletedAt === null &&
    currentThread.projectId === expectedProjectId &&
    currentThread.branch === expectedThread.branch &&
    currentThread.worktreePath === expectedThread.worktreePath &&
    threadPullRequestLinksEqual(
      currentThread.linkedPullRequest ?? null,
      expectedThread.linkedPullRequest ?? null,
    ) &&
    threadPullRequestLinksEqual(
      currentThread.branchPullRequest ?? null,
      expectedThread.branchPullRequest ?? null,
    )
  );
}

function threadCheckoutSignature(
  thread: Pick<OrchestrationV2ThreadShell, "projectId" | "branch" | "worktreePath" | "archivedAt">,
): string {
  return JSON.stringify([
    thread.projectId,
    thread.branch,
    thread.worktreePath,
    thread.archivedAt === null,
  ]);
}

const BACKFILL_ATTEMPTS = 5;
const BACKFILL_THREADS = 64;
const REPOSITORY_LOOKUP_CONCURRENCY = 4;
const HANDLED_TERMINAL_RUN_LIMIT = 2_048;
const KNOWN_THREAD_CHECKOUT_LIMIT = 4_096;
const OPEN_PR_SWEEP_BASE_INTERVAL_MS = 5 * 60_000;
const OPEN_PR_SWEEP_MAX_INTERVAL_MS = 15 * 60_000;
const OPEN_BRANCH_PR_LIMIT = 2_048;
const NO_PR_UNCHANGED_HEAD_REFRESH_TTL_MS = 15 * 60_000;
const NO_PR_UNCHANGED_HEAD_SWEEP_TTL_MS = 60 * 60_000;

interface OpenBranchPullRequestThreadState {
  readonly branchPullRequest: ThreadLinkedPullRequest | null;
  readonly linkedPullRequest: ThreadLinkedPullRequest | null;
  readonly hasPullRequests: boolean;
}

interface OpenBranchPullRequestRecord {
  readonly threads: ReadonlyMap<ThreadId, OpenBranchPullRequestThreadState>;
  readonly activityAtMs: number;
  readonly checkedAtMs: number;
  readonly unchangedSweeps: number;
  readonly nextRecheckAtMs: number;
}

function openBranchMatchesGroup(
  recorded: OpenBranchPullRequestRecord,
  group: ReadonlyArray<
    Pick<
      OrchestrationV2ThreadShell,
      "id" | "branchPullRequest" | "linkedPullRequest" | "pullRequests"
    >
  >,
  groupActivityAtMs: number,
): boolean {
  if (recorded.threads.size !== group.length) return false;
  if (groupActivityAtMs > recorded.activityAtMs) return false;
  return group.every((thread) => {
    const saved = recorded.threads.get(thread.id);
    return (
      saved !== undefined &&
      samePullRequest(thread.branchPullRequest, saved.branchPullRequest) &&
      samePullRequest(thread.linkedPullRequest, saved.linkedPullRequest) &&
      (thread.pullRequests ?? []).length > 0 === saved.hasPullRequests
    );
  });
}

interface RefreshRequest {
  readonly threadId: ThreadId | null;
  readonly refresh: boolean;
  readonly backfill?: boolean;
  /** Checks only the thread's tracked repositories, not its own branch. */
  readonly repositoriesOnly?: boolean;
  readonly bypassNoPrHeadCache?: boolean;
}

export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const projectionStore = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const git = yield* GitManager.GitManager;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const gitVcs = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);
  const pendingBackfill = new Map<ThreadId, number>();
  const noPullRequestRechecks = makeNoPullRequestRechecks();
  // Branches whose per-thread branchPullRequest was verified terminal (including threads kept null
  // when a terminal PR predates them) share the idle-backoff schedule until membership or any
  // saved PR changes, or a non-terminal PR appears.
  const terminalBranchPullRequests = new Map<
    string,
    ReadonlyMap<ThreadId, ThreadLinkedPullRequest | null>
  >();
  // Already-linked open PRs are steady state for this service, which only syncs branch links:
  // scheduled sweeps back off 5m -> 10m -> 15m until the group, links, or activity change.
  const openBranchPullRequests = new Map<string, OpenBranchPullRequestRecord>();
  const rememberOpenBranchPullRequest = (key: string, record: OpenBranchPullRequestRecord) => {
    openBranchPullRequests.delete(key);
    if (openBranchPullRequests.size >= OPEN_BRANCH_PR_LIMIT) {
      const oldest = openBranchPullRequests.keys().next().value;
      if (oldest !== undefined) openBranchPullRequests.delete(oldest);
    }
    openBranchPullRequests.set(key, record);
  };
  // Tracks checkout-relevant fields per thread so non-checkout metadata updates (title, visit
  // watermark, idle-compaction no-ops) do not re-trigger PR discovery.
  const knownThreadCheckouts = new Map<ThreadId, string>();
  const rememberThreadCheckout = (threadId: ThreadId, signature: string) => {
    knownThreadCheckouts.delete(threadId);
    if (knownThreadCheckouts.size >= KNOWN_THREAD_CHECKOUT_LIMIT) {
      const oldest = knownThreadCheckouts.keys().next().value;
      if (oldest !== undefined) knownThreadCheckouts.delete(oldest);
    }
    knownThreadCheckouts.set(threadId, signature);
  };
  const noPullRequestHeadCache = new Map<
    string,
    { readonly headFingerprint: string; readonly checkedAtMs: number }
  >();
  const rememberNoPullRequestHead = (
    key: string,
    entry: { readonly headFingerprint: string; readonly checkedAtMs: number },
  ) => {
    noPullRequestHeadCache.delete(key);
    if (noPullRequestHeadCache.size >= OPEN_BRANCH_PR_LIMIT) {
      const oldest = noPullRequestHeadCache.keys().next().value;
      if (oldest !== undefined) noPullRequestHeadCache.delete(oldest);
    }
    noPullRequestHeadCache.set(key, entry);
  };
  const readBranchHeadFingerprint = Effect.fnUntraced(function* (
    cwd: string,
    branch: string,
  ): Effect.fn.Return<{
    readonly fingerprint: string;
    readonly hasRemoteTrackingRef: boolean;
  } | null> {
    if (Option.isNone(gitVcs)) return null;
    const remotesResult = yield* gitVcs.value
      .execute({
        operation: "ThreadPullRequestServiceV2.readBranchRemotes",
        cwd,
        args: ["remote"],
        allowNonZeroExit: true,
        routine: true,
      })
      .pipe(Effect.option);
    if (
      Option.isNone(remotesResult) ||
      remotesResult.value.exitCode !== 0 ||
      remotesResult.value.stdoutTruncated
    ) {
      return null;
    }
    const remoteNames = remotesResult.value.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const expectedRemoteRefs = new Set(remoteNames.map((name) => `refs/remotes/${name}/${branch}`));
    const hasGlobChars = /[*?[\]]/.test(branch) || remoteNames.some((name) => /[*?[\]]/.test(name));
    const candidateLength = remoteNames.reduce(
      (sum, name) => sum + name.length + branch.length + 15,
      0,
    );
    const refPatterns =
      hasGlobChars || candidateLength > 16_000
        ? ["refs/heads", "refs/remotes"]
        : [`refs/heads/${branch}`, ...expectedRemoteRefs];
    const result = yield* gitVcs.value
      .execute({
        operation: "ThreadPullRequestServiceV2.readBranchHeadFingerprint",
        cwd,
        args: ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(upstream)", ...refPatterns],
        allowNonZeroExit: true,
        routine: true,
      })
      .pipe(Effect.option);
    if (Option.isNone(result) || result.value.exitCode !== 0 || result.value.stdoutTruncated) {
      return null;
    }
    const localRef = `refs/heads/${branch}`;
    let localSha: string | null = null;
    let localUpstreamRef = "";
    const remoteEntries: Array<string> = [];
    for (const line of result.value.stdout.split("\n")) {
      const fields = line.split("\0");
      const ref = fields[0] ?? "";
      const sha = fields[1]?.trim() ?? "";
      if (sha.length === 0) continue;
      if (ref === localRef) {
        localSha = sha;
        localUpstreamRef = fields[2]?.trim() ?? "";
        continue;
      }
      if (!expectedRemoteRefs.has(ref)) continue;
      remoteEntries.push(`${ref}=${sha}`);
    }
    if (localSha === null) return null;
    if (localUpstreamRef.length > 0) {
      const upstreamPrefix = `${localUpstreamRef}=`;
      if (!remoteEntries.some((entry) => entry.startsWith(upstreamPrefix))) {
        const upstreamPattern = /[*?[\]]/.test(localUpstreamRef)
          ? localUpstreamRef.startsWith("refs/heads/")
            ? "refs/heads"
            : "refs/remotes"
          : localUpstreamRef;
        const upstreamResult = yield* gitVcs.value
          .execute({
            operation: "ThreadPullRequestServiceV2.readBranchUpstreamRef",
            cwd,
            args: ["for-each-ref", "--format=%(refname)%00%(objectname)", upstreamPattern],
            allowNonZeroExit: true,
            routine: true,
          })
          .pipe(Effect.option);
        let upstreamSha = "";
        if (
          Option.isSome(upstreamResult) &&
          upstreamResult.value.exitCode === 0 &&
          !upstreamResult.value.stdoutTruncated
        ) {
          for (const line of upstreamResult.value.stdout.split("\n")) {
            const fields = line.split("\0");
            if (fields[0] !== localUpstreamRef) continue;
            upstreamSha = fields[1]?.trim() ?? "";
            break;
          }
        }
        remoteEntries.push(`${localUpstreamRef}=${upstreamSha}`);
      }
    }
    remoteEntries.sort();
    return {
      fingerprint: `${localSha}\0${localUpstreamRef}\0${remoteEntries.join("\0")}`,
      hasRemoteTrackingRef: remoteEntries.length > 0 || localUpstreamRef.length > 0,
    };
  });

  const finishBackfill = (threads: ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id">>) => {
    for (const thread of threads) pendingBackfill.delete(thread.id);
  };
  const failBackfill = (threads: ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id">>) => {
    for (const thread of threads) {
      const remaining = pendingBackfill.get(thread.id);
      if (remaining === undefined) continue;
      if (remaining <= 1) pendingBackfill.delete(thread.id);
      else pendingBackfill.set(thread.id, remaining - 1);
    }
  };

  // Subagents refresh after their own runs, so sweeps can skip their payloads.
  const readThreadSnapshot = ({ threadId, backfill }: RefreshRequest) =>
    orchestrator.getPullRequestSnapshot(
      threadId === null
        ? {
            excludeSubagents: true,
            settled: backfill
              ? { recent: BACKFILL_THREADS }
              : pendingBackfill.size > 0
                ? { threadIds: [...pendingBackfill.keys()] }
                : "none",
          }
        : { threadId },
    );

  // The tracked repositories a thread changed each have their own branch, so an open pull
  // request there is linked like one the thread opened. Only a thread's own events ask: the
  // sweep would query the host for every repository of every thread each minute.
  const linkRepositoryPullRequests = Effect.fn(
    "ThreadPullRequestServiceV2.linkRepositoryPullRequests",
    { attributes: routineSpan },
  )(function* (
    thread: Pick<
      OrchestrationV2ThreadShell,
      "id" | "worktreePath" | "branch" | "archivedAt" | "pullRequests" | "linkedPullRequest"
    >,
    project: OrchestrationProjectShell,
    refresh: boolean,
  ) {
    const tracked = project.trackedFolders ?? [];
    if (tracked.length === 0 || thread.archivedAt !== null) return;
    const { checkpointScopes } = yield* orchestrator.getThreadRecords(thread.id, [
      "checkpointScopes",
    ]);
    const cwds = new Set(
      checkpointScopes.flatMap((scope) =>
        typeof scope.repositoryPath === "string" &&
        tracked.some((folder) => folder.path === scope.repositoryPath)
          ? [scope.cwd]
          : [],
      ),
    );
    yield* Effect.forEach(
      cwds,
      (cwd) =>
        Effect.gen(function* () {
          const local = yield* git.localStatus({ cwd });
          if (!local.isRepo || local.refName === null || local.isDefaultRef) return;
          // A worktree thread's repositories are on its branch. A scope recorded before the
          // thread moved still names the shared checkout, whose branch is someone else's.
          if (thread.worktreePath !== null && local.refName !== thread.branch) return;
          const detected = yield* git.branchPullRequest(
            { cwd, branch: local.refName },
            { refresh, confirmTerminal: false },
          );
          if (detected === null || detected.state !== "open") return;
          const parsed = sourceControlDefinitions.parseChangeRequestUrl(detected.url)?.link;
          const key = parsed && normalizeThreadPullRequestKey({ ...parsed, url: detected.url });
          // A link the user removed from a stack stays as a tombstone and is not added back.
          if (
            key === undefined ||
            threadPullRequestsOf(thread).some((link) => threadPullRequestKeysEqual(link, key))
          ) {
            return;
          }
          const uuid = yield* random.uuidV4();
          yield* orchestrator.dispatch({
            type: "thread.pull-request.link",
            commandId: CommandId.make(`server:thread-repository-pull-request:${thread.id}:${uuid}`),
            threadId: thread.id,
            ...key,
            url: detected.url,
            source: "created",
          });
        }).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("repository pull request lookup failed", {
                threadId: thread.id,
                cwd,
                cause: Cause.pretty(cause),
              }),
          ),
        ),
      { concurrency: REPOSITORY_LOOKUP_CONCURRENCY, discard: true },
    );
  });

  const synchronize = Effect.fn("ThreadPullRequestServiceV2.synchronize")(function* (
    request: RefreshRequest,
  ) {
    const { threads: snapshotThreads, snapshotSequence } = yield* readThreadSnapshot(request);
    for (const thread of snapshotThreads) {
      if (!knownThreadCheckouts.has(thread.id)) {
        rememberThreadCheckout(thread.id, threadCheckoutSignature(thread));
      }
    }
    const requested =
      request.threadId === null
        ? undefined
        : snapshotThreads.find((thread) => thread.id === request.threadId);
    // A thread without a branch can still link pull requests from its tracked folders.
    const projectShells =
      request.threadId === null
        ? yield* projectStore.listShells()
        : requested?.archivedAt === null
          ? yield* projectStore.listShells({ projectIds: [requested.projectId] })
          : [];
    const projects = new Map(projectShells.map((project) => [project.id, project]));
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (request.backfill) {
      for (const thread of snapshotThreads) {
        if (thread.settledOverride === "settled" || thread.settledAt !== null) {
          pendingBackfill.set(thread.id, BACKFILL_ATTEMPTS);
        }
      }
    }
    const visibleThreadIds = new Set(
      snapshotThreads.filter((thread) => thread.branch !== null).map((thread) => thread.id),
    );
    const checkedIds = request.threadId === null ? [...pendingBackfill.keys()] : [request.threadId];
    for (const threadId of checkedIds) {
      if (!visibleThreadIds.has(threadId)) pendingBackfill.delete(threadId);
    }
    const threads = snapshotThreads.filter(
      (thread) =>
        request.repositoriesOnly !== true &&
        thread.archivedAt === null &&
        ((thread.settledOverride !== "settled" && thread.settledAt === null) ||
          request.threadId !== null ||
          pendingBackfill.has(thread.id)) &&
        (thread.branch !== null || thread.branchPullRequest != null),
    );
    // Threads whose worktree is gone fall back to the project root, so they share its lookup.
    // A worktree folder can outlive its .git, and git there fails with not_a_repository.
    // An unreadable .git keeps the worktree rather than failing the whole group.
    const lookupCwds = new Map<ThreadId, string | null>();
    yield* Effect.forEach(
      threads,
      (thread) =>
        Effect.gen(function* () {
          const project = projects.get(thread.projectId);
          const cwd =
            thread.worktreePath !== null &&
            (yield* fileSystem
              .exists(path.join(thread.worktreePath, ".git"))
              .pipe(Effect.orElseSucceed(() => true)))
              ? thread.worktreePath
              : (project?.workspaceRoot ?? null);
          lookupCwds.set(thread.id, cwd);
        }),
      { concurrency: 32, discard: true },
    );
    const groups = Map.groupBy(threads, (thread) =>
      JSON.stringify([thread.projectId, lookupCwds.get(thread.id), thread.branch]),
    );

    // A thread's own events and a backfill read at once; only scheduled sweeps wait.
    const scheduled = new Map(
      request.threadId !== null
        ? []
        : [...groups].filter(([key, group]) => {
            if (group[0]!.branch === null) return false;
            if (group.some((thread) => pendingBackfill.has(thread.id))) return false;
            if (group.every((thread) => thread.branchPullRequest == null)) return true;
            const recordedTerminal = terminalBranchPullRequests.get(key);
            return (
              recordedTerminal !== undefined &&
              group.every(
                (thread) =>
                  recordedTerminal.has(thread.id) &&
                  samePullRequest(
                    thread.branchPullRequest,
                    recordedTerminal.get(thread.id) ?? null,
                  ),
              )
            );
          }),
    );
    const scheduledLookups = noPullRequestRechecks.select(
      nowMs,
      Array.from(scheduled, ([key, group]) => ({
        key,
        activityAtMs: Math.max(...group.map((thread) => DateTime.toEpochMillis(thread.updatedAt))),
      })),
    );

    const resolvedProjects = yield* Cache.make({
      capacity: Math.max(1, projects.size),
      timeToLive: Duration.infinity,
      lookup: (projectId: ProjectId) =>
        resolveProjectForPullRequestDiscovery(projects.get(projectId)!, repositoryIdentities, {
          refresh: request.refresh,
        }),
    });

    yield* Effect.forEach(
      groups,
      ([key, group]) =>
        Effect.gen(function* () {
          const first = group[0]!;
          const project = projects.get(first.projectId);
          if (project === undefined) return finishBackfill(group);
          if (scheduled.has(key) && !scheduledLookups.has(key)) return;
          const groupActivityAtMs = Math.max(
            ...group.map((thread) => DateTime.toEpochMillis(thread.updatedAt)),
          );
          const recordedOpen = openBranchPullRequests.get(key);
          if (
            request.threadId === null &&
            first.branch !== null &&
            recordedOpen !== undefined &&
            !group.some((thread) => pendingBackfill.has(thread.id)) &&
            openBranchMatchesGroup(recordedOpen, group, groupActivityAtMs) &&
            nowMs >= recordedOpen.checkedAtMs &&
            nowMs < recordedOpen.nextRecheckAtMs
          ) {
            return;
          }
          const { project: resolvedProject, repository } = yield* Cache.get(
            resolvedProjects,
            project.id,
          );
          if (first.branch !== null && repository === null) return finishBackfill(group);
          const cwd = lookupCwds.get(first.id) ?? project.workspaceRoot;
          let headFingerprint: string | null = null;
          const cachedNoPr = noPullRequestHeadCache.get(key);
          if (first.branch !== null) {
            const hasNoLinkedBranchPr =
              group.every((thread) => thread.branchPullRequest == null) &&
              !group.some((thread) => pendingBackfill.has(thread.id));
            if (hasNoLinkedBranchPr) {
              const headInfo = yield* readBranchHeadFingerprint(cwd, first.branch);
              // Repointing origin at a fork can leave every local and tracking ref unchanged.
              const identity = resolvedProject.repositoryIdentity;
              const origin = identity?.origin?.canonicalKey;
              headFingerprint =
                headInfo === null
                  ? null
                  : [identity?.canonicalKey, origin, headInfo.fingerprint].join("\0");
              if (
                request.bypassNoPrHeadCache !== true &&
                headInfo !== null &&
                !(request.refresh && headInfo.hasRemoteTrackingRef)
              ) {
                const negativeTtlMs =
                  request.threadId === null
                    ? NO_PR_UNCHANGED_HEAD_SWEEP_TTL_MS
                    : NO_PR_UNCHANGED_HEAD_REFRESH_TTL_MS;
                if (
                  cachedNoPr !== undefined &&
                  cachedNoPr.headFingerprint === headFingerprint &&
                  nowMs >= cachedNoPr.checkedAtMs &&
                  nowMs - cachedNoPr.checkedAtMs < negativeTtlMs
                ) {
                  noPullRequestRechecks.record(key, nowMs, false);
                  return;
                }
              }
            }
          }
          // A changed commit/upstream fingerprint must bypass GitManager's outer lookup cache,
          // otherwise a stale negative result would be re-cached under the new fingerprint.
          const fingerprintChanged =
            cachedNoPr !== undefined &&
            headFingerprint !== null &&
            cachedNoPr.headFingerprint !== headFingerprint;
          const freshGitState =
            cachedNoPr === undefined && headFingerprint !== null && request.threadId !== null;
          // A detected PR is confirmed against fresh git state before it is saved.
          const detected =
            first.branch === null
              ? null
              : yield* git.branchPullRequest(
                  { cwd, branch: first.branch },
                  {
                    refresh: request.refresh || fingerprintChanged,
                    ...(freshGitState ? { freshGitState: true } : {}),
                    confirmTerminal: false,
                  },
                );
          if (
            detected !== null &&
            !GitManager.branchPullRequestMatchesRepository(
              detected,
              resolvedProject.repositoryIdentity,
            )
          ) {
            if (first.branch !== null) {
              terminalBranchPullRequests.delete(key);
              openBranchPullRequests.delete(key);
              noPullRequestHeadCache.delete(key);
              noPullRequestRechecks.record(key, nowMs, false);
            }
            return finishBackfill(group);
          }
          const detectedReference =
            detected !== null && repository !== null
              ? {
                  projectId: project.id,
                  repository,
                  number: detected.number,
                  url: detected.url,
                }
              : null;

          // Only a new association is refused: a thread keeps a PR it already saved, and a PR the
          // user checked out stays with the threads made for it, however long ago it closed.
          const isHistoricalFor = (thread: (typeof group)[number]) =>
            detected !== null &&
            pullRequestPredatesThread(detected, thread.createdAt) &&
            !samePullRequest(thread.branchPullRequest, detectedReference);
          const dropsHistorical =
            detected !== null &&
            first.branch !== null &&
            group.some(isHistoricalFor) &&
            !(yield* git.checkedOutPullRequest({ cwd, branch: first.branch, url: detected.url }));

          let planFailed = false;
          const plans = yield* Effect.forEach(group, (thread) =>
            Effect.gen(function* () {
              let branchPullRequest =
                dropsHistorical && isHistoricalFor(thread) ? null : detectedReference;
              if (
                branchPullRequest === null &&
                thread.branch !== null &&
                thread.worktreePath === null &&
                thread.branchPullRequest != null
              ) {
                const previous = yield* pullRequests.summary(thread.branchPullRequest, {
                  recoverTransientFailure: false,
                });
                if (
                  previous.headBranch === thread.branch &&
                  (previous.state === "merged" || previous.state === "closed")
                ) {
                  branchPullRequest = thread.branchPullRequest;
                }
              }

              let replacement: ThreadLinkedPullRequest | undefined;
              if (
                (thread.pullRequests ?? []).length === 0 &&
                thread.linkedPullRequest != null &&
                detected?.state === "open" &&
                detectedReference !== null &&
                !samePullRequest(thread.linkedPullRequest, detectedReference)
              ) {
                const linked = yield* pullRequests.summary(thread.linkedPullRequest, {
                  recoverTransientFailure: false,
                });
                if (linked.state === "merged" || linked.state === "closed") {
                  replacement = detectedReference;
                }
              }
              if (
                samePullRequest(thread.branchPullRequest, branchPullRequest) &&
                replacement === undefined
              ) {
                pendingBackfill.delete(thread.id);
                return null;
              }
              return { thread, branchPullRequest, replacement };
            }).pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) =>
                  Effect.logWarning("thread pull request discovery failed", {
                    threadId: thread.id,
                    cause: Cause.pretty(cause),
                  }).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        planFailed = true;
                        failBackfill([thread]);
                      }),
                    ),
                    Effect.as(null),
                  ),
              ),
            ),
          );
          const updates = plans.filter((plan) => plan !== null);
          if (first.branch !== null) {
            if (
              !planFailed &&
              updates.length === 0 &&
              detected === null &&
              group.every((thread) => thread.branchPullRequest == null)
            ) {
              if (headFingerprint !== null) {
                rememberNoPullRequestHead(key, { headFingerprint, checkedAtMs: nowMs });
              }
            } else if (detected !== null || planFailed || updates.length > 0) {
              noPullRequestHeadCache.delete(key);
            }
            const alreadySettledTerminal =
              !planFailed &&
              updates.length === 0 &&
              (detected === null || detected.state !== "open") &&
              group.some((thread) => thread.branchPullRequest != null);
            if (alreadySettledTerminal) {
              terminalBranchPullRequests.set(
                key,
                new Map(group.map((thread) => [thread.id, thread.branchPullRequest ?? null])),
              );
              noPullRequestRechecks.record(key, nowMs, false);
            } else {
              terminalBranchPullRequests.delete(key);
              const hasUsableDetection =
                detected !== null && !(dropsHistorical && group.every(isHistoricalFor));
              noPullRequestRechecks.record(key, nowMs, hasUsableDetection);
            }
            if (
              !planFailed &&
              updates.length === 0 &&
              detected !== null &&
              detected.state === "open" &&
              group.some((thread) => thread.branchPullRequest != null)
            ) {
              const previousOpen = openBranchPullRequests.get(key);
              const unchangedSweeps =
                request.threadId === null &&
                previousOpen !== undefined &&
                openBranchMatchesGroup(previousOpen, group, groupActivityAtMs)
                  ? Math.min(previousOpen.unchangedSweeps + 1, 8)
                  : 0;
              const intervalMs = Math.min(
                OPEN_PR_SWEEP_MAX_INTERVAL_MS,
                OPEN_PR_SWEEP_BASE_INTERVAL_MS * 2 ** unchangedSweeps,
              );
              rememberOpenBranchPullRequest(key, {
                threads: new Map(
                  group.map((thread) => [
                    thread.id,
                    {
                      branchPullRequest: thread.branchPullRequest ?? null,
                      linkedPullRequest: thread.linkedPullRequest ?? null,
                      hasPullRequests: (thread.pullRequests ?? []).length > 0,
                    },
                  ]),
                ),
                activityAtMs: groupActivityAtMs,
                checkedAtMs: nowMs,
                unchangedSweeps,
                nextRecheckAtMs: nowMs + intervalMs,
              });
            } else {
              openBranchPullRequests.delete(key);
            }
          }
          if (updates.length === 0) return;

          if (detected !== null && first.branch !== null) {
            const current = yield* git.branchPullRequest(
              { cwd, branch: first.branch },
              { freshGitState: true },
            );
            const currentIdentity = yield* repositoryIdentities.resolve(project.workspaceRoot, {
              refresh: true,
            });
            if (
              current === null ||
              current.number !== detected.number ||
              current.url !== detected.url ||
              current.state !== detected.state ||
              current.repositoryKey !== detected.repositoryKey ||
              !GitManager.branchPullRequestMatchesRepository(current, currentIdentity)
            ) {
              return failBackfill(updates.map((update) => update.thread));
            }
          }

          yield* Effect.forEach(
            updates,
            ({ thread, branchPullRequest, replacement }) =>
              Effect.gen(function* () {
                // Discovery yields to network I/O; recheck project and thread at commit to skip stale updates.
                const currentProject = yield* projectStore.getShell(project.id);
                if (!projectWorkspaceMatchesSnapshot(currentProject, project.workspaceRoot)) {
                  return failBackfill([thread]);
                }
                if (Option.isSome(projectionStore)) {
                  const currentThread = yield* projectionStore.value.getThreadShell(thread.id);
                  if (!threadMatchesPullRequestSnapshot(currentThread, thread, project.id)) {
                    return failBackfill([thread]);
                  }
                }
                const uuid = yield* random.uuidV4();
                yield* orchestrator.dispatch({
                  type: "thread.pull-request.sync",
                  commandId: CommandId.make(`server:thread-pull-request:${thread.id}:${uuid}`),
                  threadId: thread.id,
                  projectId: project.id,
                  snapshotSequence,
                  expected: {
                    workspaceRoot: project.workspaceRoot,
                    branch: thread.branch,
                    worktreePath: thread.worktreePath,
                    linkedPullRequest: thread.linkedPullRequest ?? null,
                    branchPullRequest: thread.branchPullRequest ?? null,
                  },
                  branchPullRequest,
                  ...(replacement === undefined ? {} : { linkedPullRequest: replacement }),
                });
                pendingBackfill.delete(thread.id);
              }).pipe(
                Effect.catchCauseIf(
                  (cause) => !Cause.hasInterruptsOnly(cause),
                  (cause) =>
                    Effect.logWarning("thread pull request update failed", {
                      threadId: thread.id,
                      cause: Cause.pretty(cause),
                    }).pipe(Effect.tap(() => Effect.sync(() => failBackfill([thread])))),
                ),
              ),
            { discard: true },
          );
        }).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("thread branch pull request lookup failed", {
                threadIds: group.map((thread) => thread.id),
                cause: Cause.pretty(cause),
              }).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    openBranchPullRequests.delete(key);
                    noPullRequestHeadCache.delete(key);
                    failBackfill(group);
                  }),
                ),
              ),
          ),
        ),
      // Batch concurrent branch lookups into one GitHub GraphQL document.
      { concurrency: 32, discard: true },
    );

    const requestedProject =
      requested === undefined ? undefined : projects.get(requested.projectId);
    if (requested !== undefined && requestedProject !== undefined) {
      yield* linkRepositoryPullRequests(requested, requestedProject, request.refresh).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("repository pull request discovery failed", {
              threadId: requested.id,
              cause: Cause.pretty(cause),
            }),
        ),
      );
    }
    if (request.threadId === null) {
      noPullRequestRechecks.retain(groups);
      for (const key of terminalBranchPullRequests.keys()) {
        if (!groups.has(key)) terminalBranchPullRequests.delete(key);
      }
      for (const key of openBranchPullRequests.keys()) {
        if (!groups.has(key)) openBranchPullRequests.delete(key);
      }
    }
  });

  // At most one queued request per thread, so a turn end's events share one lookup.
  // A request after that lookup starts queues another, so later host changes are still read.
  const queuedThreadRequests = new Map<
    ThreadId,
    {
      threadId: ThreadId;
      refresh: boolean;
      repositoriesOnly: boolean;
      bypassNoPrHeadCache: boolean;
    }
  >();

  const worker = yield* makeDrainableWorker((request: RefreshRequest) =>
    Effect.suspend(() => {
      if (request.threadId !== null) queuedThreadRequests.delete(request.threadId);
      return synchronize(request);
    }).pipe(
      Effect.provideService(GitVcsDriver.BackgroundGitWork, true),
      Effect.provideService(VcsProcess.Background, true),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("thread pull request refresh failed", {
            cause: Cause.pretty(cause),
          }),
      ),
    ),
  );

  const enqueueThread = (
    threadId: ThreadId,
    refresh: boolean,
    repositoriesOnly = false,
    bypassNoPrHeadCache = false,
  ) =>
    Effect.suspend(() => {
      const queued = queuedThreadRequests.get(threadId);
      if (queued !== undefined) {
        queued.refresh ||= refresh;
        queued.repositoriesOnly &&= repositoriesOnly;
        queued.bypassNoPrHeadCache ||= bypassNoPrHeadCache;
        return Effect.void;
      }
      const request = { threadId, refresh, repositoriesOnly, bypassNoPrHeadCache };
      queuedThreadRequests.set(threadId, request);
      return worker.enqueue(request);
    });

  const linkedThreadsChange = makeLinkedThreadsChangeDetector();
  // A running linked thread can reorder its answers on every event, so reorders refresh readers at
  // most once per 10s, the cadence clients used to poll at.
  const linkedThreadReorders = yield* Queue.dropping<void>(1);

  const notifyLinkedThreads = (event: OrchestrationV2DomainEvent) => {
    switch (linkedThreadsChange(event)) {
      case "changed":
        return pullRequests.notifyLinkedThreadsChanged;
      case "reordered":
        return Queue.offer(linkedThreadReorders, undefined).pipe(Effect.asVoid);
      case null:
        return Effect.void;
    }
  };

  const processEvent = (event: OrchestrationV2DomainEvent, listeningSince: DateTime.Utc) =>
    Effect.andThen(notifyLinkedThreads(event), refreshForEvent(event, listeningSince));

  const pendingFinalizationWaits = yield* FiberMap.make<ThreadId, void, never>();
  const handledTerminalRuns = new Set<RunId>();
  const rememberHandledTerminalRun = (runId: RunId) => {
    if (handledTerminalRuns.size >= HANDLED_TERMINAL_RUN_LIMIT) {
      const oldest = handledTerminalRuns.values().next().value;
      if (oldest !== undefined) handledTerminalRuns.delete(oldest);
    }
    handledTerminalRuns.add(runId);
  };

  const enqueueAfterFinalization = (threadId: ThreadId, runId: RunId) =>
    // RunCheckoutReconciler writes branch changes inside checkpoint.capture finalization; wait so
    // discovery snapshots the reconciled branch instead of racing and failing optimistic checks.
    FiberMap.run(
      pendingFinalizationWaits,
      threadId,
      orchestrator.awaitRunFinalization(runId).pipe(Effect.andThen(enqueueThread(threadId, true))),
    );

  const refreshForEvent = (event: OrchestrationV2DomainEvent, listeningSince: DateTime.Utc) => {
    switch (event.type) {
      case "thread.created":
        if (event.payload != null) {
          if (event.payload.deletedAt !== null) {
            knownThreadCheckouts.delete(event.threadId);
            return Effect.void;
          }
          rememberThreadCheckout(event.threadId, threadCheckoutSignature(event.payload));
          if (event.payload.archivedAt !== null) return Effect.void;
        }
        return enqueueThread(event.threadId, false);
      case "thread.unarchived":
        if (event.payload != null) {
          rememberThreadCheckout(event.threadId, threadCheckoutSignature(event.payload));
        } else {
          knownThreadCheckouts.delete(event.threadId);
        }
        return enqueueThread(event.threadId, false);
      case "thread.archived":
        if (event.payload != null) {
          rememberThreadCheckout(event.threadId, threadCheckoutSignature(event.payload));
        } else {
          knownThreadCheckouts.delete(event.threadId);
        }
        return Effect.void;
      case "thread.deleted":
        knownThreadCheckouts.delete(event.threadId);
        return Effect.void;
      case "thread.metadata-updated":
        if (event.payload != null) {
          if (event.payload.deletedAt !== null) {
            knownThreadCheckouts.delete(event.threadId);
            return Effect.void;
          }
          const nextCheckout = threadCheckoutSignature(event.payload);
          const previousCheckout = knownThreadCheckouts.get(event.threadId);
          rememberThreadCheckout(event.threadId, nextCheckout);
          if (event.payload.archivedAt !== null) return Effect.void;
          if (previousCheckout === nextCheckout) return Effect.void;
        }
        return enqueueThread(event.threadId, false);
      case "thread.unsettled":
        return enqueueThread(event.threadId, true, false, true);
      case "checkpoint.captured":
        // A rollback marks checkpoints stale; a turn's own capture follows its run's lookup.
        if (event.payload.status === "stale") {
          return enqueueThread(event.threadId, true, false, true);
        }
        break;
      case "checkpoint-scope.created":
        // Capture records a tracked repository after the run's own lookup could have read it.
        if (typeof event.payload.repositoryPath === "string") {
          return enqueueThread(event.threadId, true, true);
        }
        break;
      case "run.updated":
        if (
          event.payload.status === "completed" ||
          event.payload.status === "failed" ||
          event.payload.status === "cancelled" ||
          event.payload.status === "interrupted"
        ) {
          if (handledTerminalRuns.has(event.payload.id)) {
            return Effect.void;
          }
          // Capture repeats a settled run to add its checkpoint, and delegated-completion
          // bookkeeping re-emits already-checkpointed runs; only pre-start runs first settled by
          // capture (which omits `delegatedCompletion`) still need a lookup here.
          if (
            event.payload.checkpointId != null &&
            (event.payload.delegatedCompletion !== undefined ||
              (event.payload.requestedAt != null &&
                DateTime.isGreaterThanOrEqualTo(event.payload.requestedAt, listeningSince)))
          ) {
            return Effect.void;
          }
          rememberHandledTerminalRun(event.payload.id);
          return enqueueAfterFinalization(event.threadId, event.payload.id);
        }
        break;
    }
    return Effect.void;
  };

  const start: ThreadPullRequestServiceV2["Service"]["start"] = Effect.fn(
    "ThreadPullRequestServiceV2.start",
  )(function* () {
    yield* forkParked(
      Effect.gen(function* () {
        const listeningSince = yield* DateTime.now;
        yield* Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
          processEvent(event, listeningSince),
        );
      }),
    );
    yield* forkParked(
      Queue.take(linkedThreadReorders).pipe(
        Effect.andThen(pullRequests.notifyLinkedThreadsChanged),
        Effect.andThen(Effect.sleep("10 seconds")),
        Effect.forever,
      ),
    );
    yield* forkParked(
      Effect.gen(function* () {
        yield* worker.enqueue({ threadId: null, refresh: false, backfill: true });
        yield* worker.drain;
        yield* Effect.gen(function* () {
          // The sweep only catches pull requests opened outside a turn, which
          // nobody sees without a client. Thread events still refresh headless work.
          if (!(yield* backgroundPolicy.shouldRunOpportunisticWork)) return;
          yield* worker.enqueue({ threadId: null, refresh: false });
          yield* worker.drain;
        }).pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.delay("1 minute"));
      }).pipe(Effect.asVoid),
    );
  });

  const drain = Effect.gen(function* () {
    yield* FiberMap.awaitEmpty(pendingFinalizationWaits);
    yield* worker.drain;
    yield* FiberMap.awaitEmpty(pendingFinalizationWaits);
    yield* worker.drain;
  });

  return { start, drain } satisfies ThreadPullRequestServiceV2["Service"];
});
