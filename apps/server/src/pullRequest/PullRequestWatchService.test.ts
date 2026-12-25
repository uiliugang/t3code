import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  SourceControlProviderKind,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationV2AppThread,
  type OrchestrationV2ServerCommand as OrchestrationCommand,
  type PullRequestAutoMergeSettleInput,
  type PullRequestCheck,
  type PullRequestMergeCapabilities,
  type PullRequestSummary,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import {
  PullRequestProviderError,
  type ProviderChangeRequestSummary,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as PullRequestWatchService from "./PullRequestWatchService.ts";
import type { PullRequestTarget } from "./pullRequestTarget.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const NOW = DateTime.makeUnsafe("2026-08-20T00:00:00.000Z");

function makeProject(): OrchestrationProjectShell {
  return {
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    repositoryIdentity: {
      canonicalKey: "github.com/t3tools/t3code",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:T3Tools/T3Code.git",
      },
      provider: SourceControlProviderKind.make("github"),
      displayName: "T3Tools/T3Code",
      owner: "T3Tools",
      name: "T3Code",
    },
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
}

function makeThread(
  pullRequests: ReadonlyArray<ThreadPullRequestLink>,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    pullRequests,
    lineage: {
      rootThreadId: THREAD_ID,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: DateTime.makeUnsafe("2026-08-01T00:00:00.000Z"),
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeLink(
  number: number,
  overrides: Partial<ThreadPullRequestLink> & {
    readonly headBranch?: string;
  } = {},
): ThreadPullRequestLink {
  const { headBranch, ...rest } = overrides;
  return {
    host: "github.com",
    repository: "t3tools/t3code",
    number,
    url: `https://github.com/t3tools/t3code/pull/${number}`,
    source: "manual",
    linkedAt: "2026-08-10T00:00:00.000Z",
    snapshot:
      headBranch === undefined
        ? null
        : {
            state: "open",
            title: `PR ${number}`,
            headBranch,
            baseBranch: "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: "2026-08-27T00:00:00.000Z",
          },
    stack: null,
    ...rest,
  };
}

interface HarnessOptions {
  readonly project?: OrchestrationProjectShell;
  readonly checkoutProject?: OrchestrationProjectShell;
  readonly extraProjects?: ReadonlyArray<OrchestrationProjectShell>;
  readonly thread?: OrchestrationV2AppThread;
  readonly readFailure?: PullRequestProviderError;
  readonly readState?: PullRequestSummary["state"];
  readonly readChecksState?: PullRequestSummary["checksState"];
  readonly detailChecks?: ReadonlyArray<PullRequestCheck>;
  readonly detailIsDraft?: boolean;
  readonly detailMergeCapabilities?: PullRequestMergeCapabilities;
  readonly detailEntered?: Deferred.Deferred<void>;
  readonly detailRelease?: Deferred.Deferred<void>;
  readonly mergeActionSummary?: ProviderChangeRequestSummary;
  readonly snoozedUntil?: string;
  readonly onSummaryCwd?: (cwd: string) => void;
  readonly onDetailCwd?: (cwd: string) => void;
  readonly summaryGate?:
    | {
        readonly started: Deferred.Deferred<void>;
        readonly release: Deferred.Deferred<void>;
      }
    | undefined;
}

const makeHarness = Effect.fn("makePullRequestWatchHarness")(function* (
  options: HarnessOptions = {},
) {
  const commands = yield* Ref.make<ReadonlyArray<OrchestrationCommand>>([]);
  const thread = options.thread ?? makeThread([]);
  let draws = 0;
  const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(++draws));

  const databaseLayer = SqlitePersistence.layerMemory;
  const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "pr-watch-service" },
    ProviderAdapterRegistry.layerFromAdapters([]),
  ).pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(databaseLayer));

  const runtimeContext = yield* Layer.build(runtimeLayer);
  const engine = Context.get(runtimeContext, Orchestrator.OrchestratorV2);
  const eventSink = Context.get(runtimeContext, EventSink.EventSinkV2);
  const seededThread =
    options.snoozedUntil === undefined
      ? thread
      : { ...thread, snoozedUntil: DateTime.makeUnsafe(options.snoozedUntil) };
  yield* eventSink.write({
    events: [
      {
        id: EventId.make(`event:seed:${thread.id}`),
        type: "thread.created",
        threadId: thread.id,
        occurredAt: NOW,
        payload: seededThread,
      },
    ],
  });

  const observedOrchestrator = Layer.succeed(Orchestrator.OrchestratorV2, {
    ...engine,
    dispatch: (command) =>
      Ref.update(commands, (recorded) => [...recorded, command]).pipe(
        Effect.andThen(engine.dispatch(command)),
      ),
  });

  const mergeActions = yield* Ref.make<ReadonlyArray<unknown>>([]);
  const prHarness = yield* makePullRequestServiceHarness({
    projects: [options.project ?? makeProject(), ...(options.extraProjects ?? [])],
    ...(options.checkoutProject === undefined ? {} : { checkoutProject: options.checkoutProject }),
    providers: [
      fakePullRequestProvider("github", {
        capabilities: {
          diff: true,
          comment: true,
          actions: ["merge"],
          mergeMethods: ["merge", "squash", "rebase"],
          search: false,
          review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
          reviewers: { request: false, listCandidates: false },
        },
        getChangeRequestSummary: ({ cwd, number, repository }) =>
          Effect.gen(function* () {
            options.onSummaryCwd?.(cwd);
            if (options.summaryGate !== undefined) {
              yield* Deferred.succeed(options.summaryGate.started, undefined);
              yield* Deferred.await(options.summaryGate.release);
            }
            if (options.readFailure !== undefined) return yield* options.readFailure;
            return {
              number,
              title: "Pull request",
              url: `https://github.com/${repository}/pull/${number}`,
              state: options.readState ?? "open",
              isDraft: options.detailIsDraft ?? false,
              headBranch: "feature",
              baseBranch: "main",
              author: { login: "julius", name: null, avatarUrl: null },
              createdAt: "2026-08-19T00:00:00.000Z",
              updatedAt: "2026-08-20T00:00:00.000Z",
              labels: [],
              ...(options.readChecksState === undefined
                ? {}
                : { checksState: options.readChecksState }),
            };
          }),
        getChangeRequest: ({ cwd, number, repository }) =>
          Effect.gen(function* () {
            options.onDetailCwd?.(cwd);
            if (options.detailEntered !== undefined) {
              yield* Deferred.succeed(options.detailEntered, undefined);
            }
            if (options.detailRelease !== undefined) {
              yield* Deferred.await(options.detailRelease);
            }
            if (options.readFailure !== undefined) {
              return yield* options.readFailure;
            }
            return {
              number,
              title: "Pull request",
              body: "",
              url: `https://github.com/${repository}/pull/${number}`,
              state: options.readState ?? "open",
              isDraft: options.detailIsDraft ?? false,
              mergeability: "mergeable" as const,
              headBranch: "feature",
              headSha: "deadbeef01",
              baseBranch: "main",
              author: { login: "julius", name: null, avatarUrl: null },
              additions: 1,
              deletions: 0,
              changedFiles: 1,
              createdAt: "2026-08-19T00:00:00.000Z",
              updatedAt: "2026-08-20T00:00:00.000Z",
              mergedAt: null,
              closedAt: null,
              reviewers: [],
              reviewRequestLogins: [],
              labels: [],
              checks: options.detailChecks ?? [
                { name: "ci", status: "pending", description: null, url: null },
              ],
              mergeCapabilities: options.detailMergeCapabilities ?? {
                merge: true,
                squash: true,
                rebase: true,
              },
              viewerPermissions: {
                actions: ["merge"],
                comment: true,
                resolve: true,
                verdicts: [],
                requestReviewers: false,
              },
            };
          }),
        getViewerPermissions: () =>
          Effect.succeed({
            actions: ["merge"],
            comment: true,
            resolve: true,
            verdicts: [],
            requestReviewers: false,
            headSha: "deadbeef01",
          }),
        runAction: (input) =>
          Ref.update(mergeActions, (existing) => [...existing, input]).pipe(
            Effect.as(options.mergeActionSummary),
          ),
      }),
    ],
  });

  const dependencies = Layer.mergeAll(
    observedOrchestrator,
    prHarness.layer,
    Layer.succeed(ProjectService.ProjectService, prHarness.projectService),
    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
  );
  const service = yield* PullRequestWatchService.PullRequestWatchService.pipe(
    Effect.provide(PullRequestWatchService.layer.pipe(Layer.provide(dependencies))),
  );
  return {
    commands,
    mergeActions,
    dispatch: (command: OrchestrationCommand) => engine.dispatch(command),
    getThread: () => engine.getThreadShell(THREAD_ID),
    setWatching: (
      watching: boolean,
      target: PullRequestTarget,
      options?: {
        readonly skipIfPreviouslyWatched?: boolean;
        readonly requireExistingLink?: boolean;
        readonly until?: "checks" | "merged";
        readonly verifyStillEligible?: (() => Effect.Effect<boolean>) | undefined;
      },
    ) =>
      service.setWatching({
        threadId: THREAD_ID,
        target,
        watching,
        ...(options === undefined ? {} : options),
      }),
    setAutoMergeSettle: (input: Omit<PullRequestAutoMergeSettleInput, "threadId">) =>
      service.setAutoMergeSettle({ threadId: THREAD_ID, ...input }),
  };
});

describe("PullRequestWatchService", () => {
  it.effect("links an unlinked watch even while the host has a transient read failure", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cases: ReadonlyArray<readonly [HarnessOptions, boolean | undefined]> = [
          [{ readChecksState: "pending" }, true],
          [{ readChecksState: "failing" }, false],
          [{}, false],
          [
            {
              readFailure: new PullRequestProviderError({
                provider: SourceControlProviderKind.make("github"),
                operation: "getChangeRequestSummary",
                reason: "failed",
                detail: "The host is temporarily unavailable.",
              }),
            },
            undefined,
          ],
        ];
        for (const [options, checksPending] of cases) {
          const harness = yield* makeHarness(options);
          const result = yield* harness.setWatching(true, {
            url: "https://github.com/t3tools/t3code/pull/9",
          });
          expect(result).toMatchObject({ number: 9, wasWatching: false });
          const commands = yield* Ref.get(harness.commands);
          expect(commands).toMatchObject([
            {
              type: "thread.pull-request.watch",
              number: 9,
              watching: true,
              link: { url: "https://github.com/t3tools/t3code/pull/9", source: "agent" },
            },
          ]);
          const [command] = commands;
          expect(command?.type === "thread.pull-request.watch" ? command.checksPending : null).toBe(
            checksPending,
          );
          const persisted = yield* harness.getThread();
          expect(persisted?.pullRequests?.some((link) => link.number === 9 && link.watch)).toBe(
            true,
          );
        }
      }),
    ),
  );

  it.effect("tells the caller when the checks already passed, since no wake will report it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({ readChecksState: "passing" });
        const result = yield* harness.setWatching(true, {
          url: "https://github.com/t3tools/t3code/pull/9",
        });
        expect(result).toMatchObject({ wasWatching: false, checksState: "passing" });
      }),
    ),
  );

  it.effect("watches and unwatches a PR named by number alone in the project's repository", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        expect(yield* harness.setWatching(true, { number: 9 })).toMatchObject({
          host: "github.com",
          repository: "t3tools/t3code",
          number: 9,
          watching: true,
        });
        expect(yield* harness.setWatching(false, { number: 9 })).toMatchObject({
          repository: "t3tools/t3code",
          number: 9,
          wasWatching: true,
        });
      }),
    ),
  );

  it.effect("watches and unwatches the branch's PR when the call names none", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(7)], {
            branch: "feature",
            branchPullRequest: {
              projectId: PROJECT_ID,
              repository: "t3tools/t3code",
              number: 9,
              url: "https://github.com/t3tools/t3code/pull/9",
            },
          }),
        });
        expect(yield* harness.setWatching(true, {})).toMatchObject({ number: 9, watching: true });
        expect(yield* harness.setWatching(false, {})).toMatchObject({
          number: 9,
          wasWatching: true,
        });
        // A repository alone names no pull request, and may not be the branch's.
        expect(
          yield* harness.setWatching(false, { repository: "acme/web" }).pipe(Effect.flip),
        ).toMatchObject({ _tag: "PullRequestTargetIncompleteError" });

        const none = yield* makeHarness({ thread: makeThread([makeLink(7)]) });
        expect(yield* none.setWatching(false, {}).pipe(Effect.flip)).toMatchObject({
          _tag: "PullRequestBranchHasNoneError",
        });
      }),
    ),
  );
  it.effect("reports merged PRs without watching and keeps an active watch usable offline", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const freshMerged = yield* makeHarness({ readState: "merged" });
        expect(
          yield* freshMerged.setWatching(true, { repository: "t3tools/t3code", number: 1 }),
        ).toMatchObject({ number: 1, watching: false, wasWatching: false, state: "merged" });
        expect(yield* Ref.get(freshMerged.commands)).toEqual([]);

        const watch = {
          startedAt: "2026-08-20T00:00:00.000Z",
          headSha: null,
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: "2026-08-20T00:00:00.000Z",
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        };
        const merged = makeLink(1, { headBranch: "done" });
        const harness = yield* makeHarness({
          readFailure: new PullRequestProviderError({
            provider: SourceControlProviderKind.make("github"),
            operation: "getChangeRequestSummary",
            reason: "missing-tool",
            detail: "gh is not installed.",
          }),
          thread: makeThread([
            { ...merged, snapshot: merged.snapshot && { ...merged.snapshot, state: "merged" } },
            makeLink(2, { headBranch: "idle" }),
            makeLink(3, { headBranch: "watched", watch }),
          ]),
        });
        expect(
          yield* harness.setWatching(true, { repository: "t3tools/t3code", number: 1 }),
        ).toMatchObject({ number: 1, watching: false, state: "merged" });
        expect(
          yield* harness.setWatching(true, { repository: "t3tools/t3code", number: 3 }),
        ).toMatchObject({ watching: true, wasWatching: true });
        expect(
          yield* harness.setWatching(false, { repository: "t3tools/t3code", number: 3 }),
        ).toMatchObject({ wasWatching: true });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { type: "thread.pull-request.watch", number: 3, watching: true },
          { type: "thread.pull-request.watch", number: 3, watching: false },
        ]);
        const persisted = yield* harness.getThread();
        expect(persisted?.pullRequests?.find((link) => link.number === 3)?.watch).toBeUndefined();
      }),
    ),
  );

  it.effect("watches a PR linked before a repository rename on its existing link", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // link_pull_request on the old name stores the old repository with the URL the host reports.
        const linked = makeLink(9, {
          repository: "t3tools/old-name",
          url: "https://github.com/t3tools/new-name/pull/9",
          source: "agent",
          headBranch: "feature",
        });
        const harness = yield* makeHarness({ thread: makeThread([linked]) });
        yield* harness.setWatching(true, { url: "https://github.com/t3tools/new-name/pull/9" });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          {
            type: "thread.pull-request.watch",
            host: "github.com",
            repository: "t3tools/old-name",
            number: 9,
            watching: true,
          },
        ]);
      }),
    ),
  );

  it.effect("skipIfPreviouslyWatched never reopens a stopped watch or reads the host again", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const watch = {
          startedAt: "2026-08-20T00:00:00.000Z",
          headSha: null,
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: "2026-08-20T00:00:00.000Z",
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        };
        const readFailure = new PullRequestProviderError({
          provider: SourceControlProviderKind.make("github"),
          operation: "getChangeRequestSummary",
          reason: "missing-tool",
          detail: "gh is not installed.",
        });
        const harness = yield* makeHarness({
          readFailure,
          thread: makeThread([
            makeLink(1, { headBranch: "stopped", endedWatch: watch }),
            makeLink(2, { headBranch: "watched", watch }),
          ]),
        });
        expect(
          yield* harness.setWatching(
            true,
            { repository: "t3tools/t3code", number: 1 },
            { skipIfPreviouslyWatched: true },
          ),
        ).toMatchObject({ number: 1, watching: false, wasWatching: false });
        expect(
          yield* harness.setWatching(
            true,
            { repository: "t3tools/t3code", number: 2 },
            { skipIfPreviouslyWatched: true },
          ),
        ).toMatchObject({ number: 2, watching: true, wasWatching: true });
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    ),
  );

  it.effect(
    "skipIfPreviouslyWatched sends expectedEndedWatch null for a fresh conditional watch",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          const result = yield* harness.setWatching(
            true,
            { repository: "t3tools/t3code", number: 7 },
            { skipIfPreviouslyWatched: true },
          );
          expect(result).toMatchObject({ number: 7, watching: true, wasWatching: false });
          const commands = yield* Ref.get(harness.commands);
          expect(commands).toMatchObject([
            { type: "thread.pull-request.watch", number: 7, watching: true },
          ]);
          expect(
            commands[0]?.type === "thread.pull-request.watch"
              ? commands[0].expectedEndedWatch
              : "missing",
          ).toBeNull();
        }),
      ),
  );

  it.effect(
    "skipIfPreviouslyWatched skips dispatching when a concurrent user watch starts during summary",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const gateStarted = yield* Deferred.make<void>();
          const gateRelease = yield* Deferred.make<void>();
          const harness = yield* makeHarness({
            thread: makeThread([makeLink(7, { headBranch: "feature" })]),
            summaryGate: { started: gateStarted, release: gateRelease },
          });
          const fiber = yield* Effect.forkChild(
            harness.setWatching(
              true,
              { repository: "t3tools/t3code", number: 7 },
              { skipIfPreviouslyWatched: true, until: "merged" },
            ),
          );
          yield* Deferred.await(gateStarted);

          // A user starts a checks-scoped watch while the service is paused on the summary read.
          yield* harness.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("user-watch-until-checks"),
            threadId: THREAD_ID,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 7,
            watching: true,
            until: "checks",
            link: {
              url: "https://github.com/t3tools/t3code/pull/7",
              source: "manual",
            },
          });

          yield* Deferred.succeed(gateRelease, undefined);
          const result = yield* Fiber.join(fiber);
          expect(result).toMatchObject({ number: 7, watching: true });

          const commands = yield* Ref.get(harness.commands);
          expect(commands).toHaveLength(1);
          expect(commands[0]).toMatchObject({
            type: "thread.pull-request.watch",
            number: 7,
            watching: true,
            until: "merged",
            skipIfAlreadyWatched: true,
            expectedEndedWatch: null,
          });
          const persisted = yield* harness.getThread();
          const link = persisted?.pullRequests?.find((candidate) => candidate.number === 7);
          expect(link?.watch).toBeDefined();
          // `until: "checks"` is the default and omits the field; a merged override would set it.
          expect(link?.watch?.until).toBeUndefined();
          expect(link?.watch?.until ?? "checks").toBe("checks");
        }),
      ),
  );

  it.effect("requireExistingLink does not recreate a link unlinked during the summary read", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const gateStarted = yield* Deferred.make<void>();
        const gateRelease = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(11, { source: "agent", headBranch: "feature" })]),
          summaryGate: { started: gateStarted, release: gateRelease },
        });
        const fiber = yield* Effect.forkChild(
          harness.setWatching(
            true,
            { repository: "t3tools/t3code", number: 11 },
            { skipIfPreviouslyWatched: true, requireExistingLink: true, until: "merged" },
          ),
        );
        yield* Deferred.await(gateStarted);

        yield* harness.dispatch({
          type: "thread.pull-request.unlink",
          commandId: CommandId.make("user-unlink-during-summary"),
          threadId: THREAD_ID,
          host: "github.com",
          repository: "t3tools/t3code",
          number: 11,
        });

        yield* Deferred.succeed(gateRelease, undefined);
        const result = yield* Fiber.join(fiber);
        expect(result).toMatchObject({ number: 11, watching: false, wasWatching: false });

        const commands = yield* Ref.get(harness.commands);
        expect(commands).toMatchObject([
          {
            type: "thread.pull-request.watch",
            number: 11,
            watching: true,
            requireExistingLink: true,
          },
        ]);
        const persisted = yield* harness.getThread();
        expect(persisted?.pullRequests?.some((link) => link.number === 11)).toBe(false);
      }),
    ),
  );

  it.effect("skips an auto-watch when eligibility is revoked during the summary read", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const gateStarted = yield* Deferred.make<void>();
        const gateRelease = yield* Deferred.make<void>();
        const eligible = yield* Ref.make(true);
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(13, { source: "agent", headBranch: "feature" })]),
          summaryGate: { started: gateStarted, release: gateRelease },
        });
        const fiber = yield* Effect.forkChild(
          harness.setWatching(
            true,
            { repository: "t3tools/t3code", number: 13 },
            {
              skipIfPreviouslyWatched: true,
              requireExistingLink: true,
              until: "merged",
              verifyStillEligible: () => Ref.get(eligible),
            },
          ),
        );
        yield* Deferred.await(gateStarted);
        yield* Ref.set(eligible, false);
        yield* Deferred.succeed(gateRelease, undefined);
        const result = yield* Fiber.join(fiber);
        expect(result).toMatchObject({ number: 13, watching: false, wasWatching: false });
        expect(yield* Ref.get(harness.commands)).toEqual([]);
        const persisted = yield* harness.getThread();
        const link = persisted?.pullRequests?.find((candidate) => candidate.number === 13);
        expect(link?.watch).toBeUndefined();
      }),
    ),
  );

  it.effect("skipIfPreviouslyWatched skips dispatching for a remote draft pull request", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({ detailIsDraft: true });
        const skipped = yield* harness.setWatching(
          true,
          { repository: "t3tools/t3code", number: 7 },
          { skipIfPreviouslyWatched: true, until: "merged" },
        );
        expect(skipped).toMatchObject({ number: 7, watching: false, wasWatching: false });
        expect(yield* Ref.get(harness.commands)).toEqual([]);
        const persisted = yield* harness.getThread();
        expect(persisted?.pullRequests?.some((link) => link.number === 7)).toBe(false);

        const explicit = yield* harness.setWatching(true, {
          repository: "t3tools/t3code",
          number: 7,
        });
        expect(explicit).toMatchObject({ number: 7, watching: true });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          {
            type: "thread.pull-request.watch",
            number: 7,
            watching: true,
          },
        ]);
      }),
    ),
  );

  it.effect(
    "skipIfAlreadyWatched refuses to rebuild a stack-dismissed link while explicit watch re-watches",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            thread: makeThread([makeLink(12, { source: "stack-dismissed" })]),
          });
          yield* harness.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("skip-dismissed-link"),
            threadId: THREAD_ID,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 12,
            watching: true,
            skipIfAlreadyWatched: true,
            link: {
              url: "https://github.com/t3tools/t3code/pull/12",
              source: "agent",
            },
          });
          const skipped = yield* harness.getThread();
          const dismissed = skipped?.pullRequests?.find((link) => link.number === 12);
          expect(dismissed?.source).toBe("stack-dismissed");
          expect(dismissed?.watch).toBeUndefined();

          yield* harness.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("explicit-rewatch-dismissed-link"),
            threadId: THREAD_ID,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 12,
            watching: true,
            link: {
              url: "https://github.com/t3tools/t3code/pull/12",
              source: "agent",
            },
          });
          const rewatching = yield* harness.getThread();
          const relinked = rewatching?.pullRequests?.find((link) => link.number === 12);
          expect(relinked?.source).toBe("agent");
          expect(relinked?.watch).toBeDefined();
        }),
      ),
  );

  it.effect("refuses a watch from a subagent thread, whose parent owns the pull request", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(1, { headBranch: "feature" })], {
            lineage: {
              rootThreadId: ThreadId.make("parent"),
              parentThreadId: ThreadId.make("parent"),
              relationshipToParent: "subagent",
            },
          }),
        });
        const error = yield* harness
          .setWatching(true, { repository: "t3tools/t3code", number: 1 })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "PullRequestWatchFromSubagentError" });
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    ),
  );

  it.effect("does not end a watch silently on a thread snoozed with no end time", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const watch = {
          startedAt: "2026-08-20T00:00:00.000Z",
          headSha: null,
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: "2026-08-20T00:00:00.000Z",
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        };
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(3, { headBranch: "approved", watch })]),
          snoozedUntil: "9999-12-31T23:59:59.000Z",
        });
        const result = yield* harness.setWatching(false, {
          repository: "t3tools/t3code",
          number: 3,
        });
        expect(result).toMatchObject({ wasWatching: true });
        // The watch was the only thing that could bring this thread back, so ending it must either
        // wake the thread or tell the agent it is still snoozed.
        const wokeThread = (yield* Ref.get(harness.commands)).some(
          (command) => command.type === "thread.unsnooze",
        );
        const toldStillSnoozed = JSON.stringify(result).toLowerCase().includes("snooze");
        expect({ wokeThread, toldStillSnoozed }).not.toEqual({
          wokeThread: false,
          toldStillSnoozed: false,
        });
      }),
    ),
  );

  it.effect("arms auto-merge while checks are pending and cancels cleanly", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(5, { headBranch: "feature" })]),
          detailChecks: [{ name: "ci", status: "pending", description: null, url: null }],
          detailMergeCapabilities: { merge: false, squash: true, rebase: false },
        });
        const armed = yield* harness.setAutoMergeSettle({ enabled: true });
        expect(armed).toMatchObject({
          status: "armed",
          number: 5,
          mergeMethod: "squash",
        });
        const afterArm = yield* harness.getThread();
        expect(afterArm?.pullRequests?.[0]?.watch?.autoMerge).toMatchObject({
          settleOnMerge: true,
          mergeMethod: "squash",
          pinnedHeadSha: "deadbeef01",
        });

        const cancelled = yield* harness.setAutoMergeSettle({ enabled: false });
        expect(cancelled).toMatchObject({ status: "cancelled", number: 5 });
        const afterCancel = yield* harness.getThread();
        expect(afterCancel?.pullRequests?.[0]?.watch).toBeUndefined();
      }),
    ),
  );

  it.effect("merges and settles immediately when checks are already green", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(6, { headBranch: "feature" })]),
          detailChecks: [{ name: "ci", status: "success", description: null, url: null }],
        });
        const merged = yield* harness.setAutoMergeSettle({ enabled: true });
        expect(merged).toMatchObject({ status: "merged", number: 6, mergeMethod: "merge" });
        expect(yield* Ref.get(harness.mergeActions)).toHaveLength(1);
        const after = yield* harness.getThread();
        expect(after?.settledOverride).toBe("settled");
      }),
    ),
  );

  it.effect("refuses to arm auto-merge on a draft pull request", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(7, { headBranch: "feature" })]),
          detailIsDraft: true,
        });
        const error = yield* harness.setAutoMergeSettle({ enabled: true }).pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "PullRequestOperationError" });
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    ),
  );

  it.effect("aborts arming when a concurrent cancel arrives while detail is in flight", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const detailEntered = yield* Deferred.make<void>();
        const detailRelease = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(8, { headBranch: "feature" })]),
          detailChecks: [{ name: "ci", status: "success", description: null, url: null }],
          detailEntered,
          detailRelease,
        });
        const armFiber = yield* Effect.forkChild(harness.setAutoMergeSettle({ enabled: true }));
        yield* Deferred.await(detailEntered);
        const cancelResult = yield* harness.setAutoMergeSettle({ enabled: false });
        expect(cancelResult).toMatchObject({ status: "cancelled", number: 8 });
        yield* Deferred.succeed(detailRelease, undefined);
        const armResult = yield* Fiber.join(armFiber);
        expect(armResult).toMatchObject({ status: "cancelled", number: 8 });
        expect(yield* Ref.get(harness.mergeActions)).toHaveLength(0);
        const after = yield* harness.getThread();
        expect(after?.settledOverride).not.toBe("settled");
        expect(after?.pullRequests?.[0]?.watch).toBeUndefined();
      }),
    ),
  );

  it.effect("arms instead of settling when merge enqueues into a merge queue", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(10, { headBranch: "feature" })]),
          detailChecks: [{ name: "ci", status: "success", description: null, url: null }],
          mergeActionSummary: {
            number: 10,
            title: "Queued PR",
            url: "https://github.com/t3tools/t3code/pull/10",
            state: "open",
            isDraft: false,
            headBranch: "feature",
            baseBranch: "main",
            author: { login: "julius", name: null, avatarUrl: null },
            updatedAt: "2026-08-20T00:00:00.000Z",
            mergeQueue: { position: 1, state: "queued" },
          },
        });
        const result = yield* harness.setAutoMergeSettle({ enabled: true });
        expect(result).toMatchObject({ status: "armed", number: 10 });
        expect(yield* Ref.get(harness.mergeActions)).toHaveLength(1);
        const after = yield* harness.getThread();
        expect(after?.settledOverride).not.toBe("settled");
        expect(after?.pullRequests?.[0]?.watch?.autoMerge?.settleOnMerge).toBe(true);
      }),
    ),
  );

  it.effect(
    "ignores created PRs from other repositories on the same branch when watching without a target",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const ownLink = makeLink(7, { source: "created", headBranch: "feature" });
          const otherRepoLink: ThreadPullRequestLink = {
            ...makeLink(8, { source: "created", headBranch: "feature" }),
            repository: "other/repo",
            url: "https://github.com/other/repo/pull/8",
          };
          const harness = yield* makeHarness({
            thread: makeThread([ownLink, otherRepoLink], {
              branch: "feature",
              branchPullRequest: null,
            }),
          });
          const result = yield* harness.setWatching(true, {});
          expect(result.repository).toBe("t3tools/t3code");
          expect(result.number).toBe(7);
        }),
      ),
  );

  it.effect(
    "matches a newly created upstream PR on a fork and handles projects without repositoryIdentity",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseProject = makeProject();
          const forkProject: OrchestrationProjectShell = {
            ...baseProject,
            repositoryIdentity: {
              ...baseProject.repositoryIdentity!,
              origin: {
                canonicalKey: "github.com/contributor/t3code",
                remoteUrl: "git@github.com:contributor/t3code.git",
                displayName: "contributor/t3code",
              },
            },
          };
          const upstreamLink = makeLink(7, { source: "created", headBranch: "feature" });
          const forkHarness = yield* makeHarness({
            project: forkProject,
            thread: makeThread([upstreamLink], { branch: "feature", branchPullRequest: null }),
          });
          const forkResult = yield* forkHarness.setWatching(true, {});
          expect(forkResult.repository).toBe("t3tools/t3code");
          expect(forkResult.number).toBe(7);

          const crossHostForkProject: OrchestrationProjectShell = {
            ...baseProject,
            repositoryIdentity: {
              canonicalKey: "gitlab.com/t3tools/t3code",
              locator: {
                source: "git-remote",
                remoteName: "upstream",
                remoteUrl: "git@gitlab.com:t3tools/t3code.git",
              },
              provider: SourceControlProviderKind.make("gitlab"),
              displayName: "t3tools/t3code",
              origin: {
                canonicalKey: "github.com/contributor/t3code",
                remoteUrl: "git@github.com:contributor/t3code.git",
                displayName: "contributor/t3code",
              },
            },
          };
          const crossUpstreamLink: ThreadPullRequestLink = {
            ...makeLink(9, { source: "created", headBranch: "feature" }),
            host: "gitlab.com",
            repository: "t3tools/t3code",
            url: "https://gitlab.com/t3tools/t3code/-/merge_requests/9",
          };
          const crossOriginLink: ThreadPullRequestLink = {
            ...makeLink(42, { source: "created", headBranch: "feature" }),
            host: "github.com",
            repository: "contributor/t3code",
            url: "https://github.com/contributor/t3code/pull/42",
          };
          const crossOnlyHarness = yield* makeHarness({
            project: crossHostForkProject,
            thread: makeThread([crossOriginLink], { branch: "feature", branchPullRequest: null }),
          });
          const crossOnlyResult = yield* crossOnlyHarness.setWatching(true, {});
          expect(crossOnlyResult.host).toBe("github.com");
          expect(crossOnlyResult.repository).toBe("contributor/t3code");
          expect(crossOnlyResult.number).toBe(42);

          const crossLatestHarness = yield* makeHarness({
            project: crossHostForkProject,
            thread: makeThread([crossUpstreamLink, crossOriginLink], {
              branch: "feature",
              branchPullRequest: null,
            }),
          });
          const crossLatestResult = yield* crossLatestHarness.setWatching(true, {});
          expect(crossLatestResult.host).toBe("github.com");
          expect(crossLatestResult.repository).toBe("contributor/t3code");
          expect(crossLatestResult.number).toBe(42);

          const noIdentityProject: OrchestrationProjectShell = {
            ...baseProject,
            repositoryIdentity: null,
          };
          const siblingGithubProject: OrchestrationProjectShell = {
            ...baseProject,
            id: ProjectId.make("project-github-host"),
            workspaceRoot: "/workspace/sibling",
          };
          const singleHarness = yield* makeHarness({
            project: noIdentityProject,
            extraProjects: [siblingGithubProject],
            thread: makeThread([upstreamLink], { branch: "feature", branchPullRequest: null }),
          });
          const singleResult = yield* singleHarness.setWatching(true, {});
          expect(singleResult.repository).toBe("t3tools/t3code");
          expect(singleResult.number).toBe(7);

          const otherRepoLink: ThreadPullRequestLink = {
            ...makeLink(8, { source: "created", headBranch: "feature" }),
            repository: "other/repo",
            url: "https://github.com/other/repo/pull/8",
          };
          const ambiguousHarness = yield* makeHarness({
            project: noIdentityProject,
            extraProjects: [siblingGithubProject],
            thread: makeThread([upstreamLink, otherRepoLink], {
              branch: "feature",
              branchPullRequest: null,
            }),
          });
          const ambiguousError = yield* Effect.flip(ambiguousHarness.setWatching(true, {}));
          expect(ambiguousError._tag).toBe("PullRequestBranchHasNoneError");
        }),
      ),
  );

  it.effect(
    "propagates pinned projectWorkspaceRoot to watch refresh and auto-merge reads after project move",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const movedProject: OrchestrationProjectShell = {
            ...makeProject(),
            workspaceRoot: "/workspace/moved-project",
            repositoryIdentity: {
              canonicalKey: "github.com/other/moved-repo",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "git@github.com:other/moved-repo.git",
              },
              displayName: "other/moved-repo",
              provider: SourceControlProviderKind.make("github"),
            },
          };
          const pinnedCheckoutProject: OrchestrationProjectShell = {
            ...makeProject(),
            workspaceRoot: "/workspace/pinned-thread-root",
          };
          const summaryCwds: Array<string> = [];
          const detailCwds: Array<string> = [];
          const harness = yield* makeHarness({
            project: movedProject,
            checkoutProject: pinnedCheckoutProject,
            thread: makeThread([makeLink(12, { source: "created", headBranch: "feature" })], {
              projectWorkspaceRoot: "/workspace/pinned-thread-root",
              branch: "feature",
              branchPullRequest: null,
            }),
            onSummaryCwd: (cwd) => summaryCwds.push(cwd),
            onDetailCwd: (cwd) => detailCwds.push(cwd),
          });

          const watched = yield* harness.setWatching(true, {});
          expect(watched.repository).toBe("t3tools/t3code");
          expect(watched.number).toBe(12);
          expect(summaryCwds.length).toBeGreaterThan(0);
          expect(summaryCwds.every((cwd) => cwd === "/workspace/pinned-thread-root")).toBe(true);

          const armed = yield* harness.setAutoMergeSettle({ enabled: true });
          expect(armed).toMatchObject({ status: "armed", number: 12 });
          expect(detailCwds.length).toBeGreaterThan(0);
          expect(detailCwds.every((cwd) => cwd === "/workspace/pinned-thread-root")).toBe(true);
        }),
      ),
  );
});
