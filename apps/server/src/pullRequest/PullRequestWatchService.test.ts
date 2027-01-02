import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  botLaneThreadIdFor,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ServerSettingsError,
  SourceControlProviderKind,
  ThreadId,
  TurnItemId,
  type OrchestrationProjectShell,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand as OrchestrationCommand,
  type OrchestrationV2ThreadShell,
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
import { vi } from "vite-plus/test";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as DocumentText from "../provider/DocumentText.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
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
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly registerCodexAdapter?: boolean;
  readonly readFailure?: PullRequestProviderError;
  readonly readState?: PullRequestSummary["state"];
  readonly readChecksState?: PullRequestSummary["checksState"];
  readonly detailChecks?: ReadonlyArray<PullRequestCheck>;
  readonly detailIsDraft?: boolean;
  readonly detailMergeCapabilities?: PullRequestMergeCapabilities;
  readonly detailEntered?: Deferred.Deferred<void>;
  readonly detailRelease?: Deferred.Deferred<void>;
  readonly mergeActionSummary?: ProviderChangeRequestSummary;
  readonly onMergeAction?: (context: {
    readonly getThread: () => Effect.Effect<OrchestrationV2ThreadShell | null>;
  }) => Effect.Effect<void, PullRequestProviderError>;
  readonly snoozedUntil?: string;
  readonly onSummaryCwd?: (cwd: string) => void;
  readonly onDetailCwd?: (cwd: string) => void;
  readonly summaryGate?:
    | {
        readonly started: Deferred.Deferred<void>;
        readonly release: Deferred.Deferred<void>;
      }
    | undefined;
  readonly dispatchGate?:
    | {
        readonly match: (command: OrchestrationCommand) => boolean;
        readonly afterCommit?: boolean;
        readonly started: Deferred.Deferred<void>;
        readonly release: Deferred.Deferred<void>;
      }
    | undefined;
  readonly beforeDispatch?: ((command: OrchestrationCommand) => Effect.Effect<void>) | undefined;
  readonly onDispatchResult?: (result: Orchestrator.OrchestratorV2DispatchResult) => void;
  readonly withThreadManagement?: boolean;
  readonly failSettingsReadRef?: Ref.Ref<boolean> | undefined;
  readonly onSettingsRead?: (() => Effect.Effect<void>) | undefined;
  readonly threadShellGate?:
    | {
        readonly match: (threadId: ThreadId, shell: OrchestrationV2ThreadShell | null) => boolean;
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
  const baseServerSettingsLayer = ServerSettings.layerTest(options.settings);
  const serverSettingsLayer =
    options.failSettingsReadRef === undefined
      ? baseServerSettingsLayer
      : Layer.effect(
          ServerSettings.ServerSettingsService,
          Effect.gen(function* () {
            const base = yield* ServerSettings.ServerSettingsService;
            const failRef = options.failSettingsReadRef!;
            return ServerSettings.ServerSettingsService.of({
              ...base,
              getSettings: (options.onSettingsRead?.() ?? Effect.void).pipe(
                Effect.andThen(Ref.get(failRef)),
                Effect.flatMap((shouldFail) =>
                  shouldFail
                    ? Effect.fail(
                        new ServerSettingsError({
                          settingsPath: "/tmp/test-settings.json",
                          operation: "read-file",
                          detail: "Transient settings read failure.",
                        }),
                      )
                    : base.getSettings,
                ),
              ),
            });
          }),
        ).pipe(Layer.provide(baseServerSettingsLayer));
  const codexStubAdapter = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("no provider session expected"),
  };
  const baseRuntimeLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "pr-watch-service" },
    ProviderAdapterRegistry.layerFromAdapters(
      options.registerCodexAdapter === true
        ? ([codexStubAdapter] as unknown as Parameters<
            typeof ProviderAdapterRegistry.layerFromAdapters
          >[0])
        : [],
    ),
    {
      serverSettingsLayer,
      ...(options.registerCodexAdapter === true ? { runEffectWorker: false } : {}),
    },
  ).pipe(
    Layer.provideMerge(serverSettingsLayer),
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(databaseLayer),
  );
  const projectionLayer = ProjectionStore.layer.pipe(Layer.provide(databaseLayer));
  const runtimeLayer = Layer.mergeAll(baseRuntimeLayer, projectionLayer);

  const runtimeContext = yield* Layer.build(runtimeLayer);
  const engine = Context.get(runtimeContext, Orchestrator.OrchestratorV2);
  const executor = Context.get(runtimeContext, ThreadCommandExecutor.ThreadCommandExecutor);
  const eventSink = Context.get(runtimeContext, EventSink.EventSinkV2);
  const projectionStore = Context.get(runtimeContext, ProjectionStore.ProjectionStoreV2);
  const serverSettings = Context.get(runtimeContext, ServerSettings.ServerSettingsService);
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

  let threadShellGateUsed = false;
  const observedOrchestrator = Layer.succeed(Orchestrator.OrchestratorV2, {
    ...engine,
    dispatch: (command) =>
      Effect.gen(function* () {
        const gate = options.dispatchGate;
        const pause = gate?.match(command)
          ? Deferred.succeed(gate.started, undefined).pipe(
              Effect.andThen(Deferred.await(gate.release)),
            )
          : Effect.void;
        if (!gate?.afterCommit) yield* pause;
        if (options.beforeDispatch !== undefined) {
          yield* options.beforeDispatch(command);
        }
        yield* Ref.update(commands, (recorded) => [...recorded, command]);
        const result = yield* engine.dispatch(command);
        options.onDispatchResult?.(result);
        if (gate?.afterCommit) yield* pause;
        return result;
      }),
    getThreadShell: (threadId) =>
      Effect.gen(function* () {
        let shell = yield* engine.getThreadShell(threadId);
        if (
          !threadShellGateUsed &&
          options.threadShellGate !== undefined &&
          options.threadShellGate.match(threadId, shell)
        ) {
          threadShellGateUsed = true;
          yield* Deferred.succeed(options.threadShellGate.started, undefined);
          yield* Deferred.await(options.threadShellGate.release);
          shell = yield* engine.getThreadShell(threadId);
        }
        return shell;
      }),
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
            Effect.andThen(
              options.onMergeAction?.({
                getThread: () => engine.getThreadShell(thread.id).pipe(Effect.orDie),
              }) ?? Effect.void,
            ),
            Effect.as(options.mergeActionSummary),
          ),
      }),
    ],
  });

  const threadManagementContext = options.withThreadManagement
    ? yield* Layer.build(
        ThreadManagementService.layer.pipe(
          Layer.provide(DocumentText.layer),
          Layer.provide(Layer.succeedContext(runtimeContext)),
          Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(databaseLayer))),
          Layer.provide(databaseLayer),
          Layer.provide(ServerSettings.layerTest({})),
          Layer.provide(NodeServices.layer),
          Layer.provide(NodeCrypto.layer),
        ),
      )
    : null;
  const threadManagementLayer =
    threadManagementContext === null
      ? Layer.empty
      : Layer.succeed(
          ThreadManagementService.ThreadManagementService,
          Context.get(threadManagementContext, ThreadManagementService.ThreadManagementService),
        );

  const dependencies = Layer.mergeAll(
    observedOrchestrator,
    Layer.succeed(ProjectionStore.ProjectionStoreV2, projectionStore),
    threadManagementLayer,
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
    engine,
    executor,
    serverSettings,
    streamDomainEvents: engine.streamDomainEvents,
    dispatch: (command: OrchestrationCommand) => engine.dispatch(command),
    writeEvents: (events: ReadonlyArray<OrchestrationV2DomainEvent>) => eventSink.write({ events }),
    getThread: (threadId: ThreadId = THREAD_ID) => engine.getThreadShell(threadId),
    getProjection: (threadId: ThreadId = THREAD_ID) =>
      projectionStore.getThreadProjection(threadId),
    setWatching: (
      watching: boolean,
      target: PullRequestTarget,
      options?: {
        readonly threadId?: ThreadId;
        readonly skipIfPreviouslyWatched?: boolean;
        readonly requireExistingLink?: boolean;
        readonly until?: "checks" | "merged";
        readonly verifyStillEligible?: (() => Effect.Effect<boolean>) | undefined;
        readonly expectedWatchStartedAt?: string | undefined;
        readonly expectedWatchRequestedAt?: string | undefined;
        readonly skipIfAutoMerge?: boolean | undefined;
        readonly requireActiveWatchOnThreadId?: ThreadId | undefined;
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
    "skipIfPreviouslyWatched re-arms after server auto-merge cancellation and respects later explicit unwatch",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const cancelledWatch = {
            startedAt: "2026-08-20T00:00:00.000Z",
            headSha: "deadbeef01",
            failedChecks: ["Test Web 2"],
            passed: false,
            passedChecks: [],
            remarksThrough: "2026-08-20T00:00:00.000Z",
            remarkIds: [],
            conflicting: false,
            wakes: 0,
          };
          const harness = yield* makeHarness({
            thread: makeThread([
              makeLink(31, {
                headBranch: "auto-merge-cancelled",
                endedWatch: cancelledWatch,
                autoMergeOutcome: {
                  status: "cancelled",
                  at: "2026-08-20T00:05:00.000Z",
                  reason: "checks-failed",
                  detail: "Test Web 2",
                },
              }),
              makeLink(32, {
                headBranch: "auto-merge-unreadable",
                endedWatch: cancelledWatch,
                autoMergeOutcome: {
                  status: "cancelled",
                  at: "2026-08-20T00:05:00.000Z",
                  reason: "unreadable",
                },
              }),
              makeLink(34, {
                headBranch: "auto-merge-explicit-unwatch-before-rearm",
                endedWatch: cancelledWatch,
                autoMergeOutcome: {
                  status: "cancelled",
                  at: "2026-08-20T00:05:00.000Z",
                  reason: "head-changed",
                },
              }),
            ]),
            detailChecks: [{ name: "Test Web 2", status: "failure", description: null, url: null }],
          });

          const unreadable = yield* harness.setWatching(
            true,
            { repository: "t3tools/t3code", number: 32 },
            { skipIfPreviouslyWatched: true, until: "merged" },
          );
          expect(unreadable).toMatchObject({ number: 32, watching: false, wasWatching: false });

          // Explicit unwatch on an already-unwatched rewatchable auto-merge cancellation clears
          // autoMergeOutcome so later conditional auto-watches do not re-arm it.
          const explicitlyUnwatched = yield* harness.setWatching(false, {
            repository: "t3tools/t3code",
            number: 34,
          });
          expect(explicitlyUnwatched).toMatchObject({
            number: 34,
            watching: false,
            wasWatching: false,
          });
          const afterDirectUnwatch = (yield* harness.getThread())?.pullRequests?.find(
            (link) => link.number === 34,
          );
          expect(afterDirectUnwatch?.endedWatch).toBeDefined();
          expect(afterDirectUnwatch?.autoMergeOutcome).toBeUndefined();
          const skippedAfterDirectUnwatch = yield* harness.setWatching(
            true,
            { repository: "t3tools/t3code", number: 34 },
            { skipIfPreviouslyWatched: true, until: "merged" },
          );
          expect(skippedAfterDirectUnwatch).toMatchObject({
            number: 34,
            watching: false,
            wasWatching: false,
          });

          const rearmed = yield* harness.setWatching(
            true,
            { repository: "t3tools/t3code", number: 31 },
            { skipIfPreviouslyWatched: true, until: "merged" },
          );
          expect(rearmed).toMatchObject({ number: 31, watching: true, wasWatching: false });
          const afterRearm = (yield* harness.getThread())?.pullRequests?.find(
            (link) => link.number === 31,
          );
          expect(afterRearm?.watch).toBeDefined();
          expect(afterRearm?.watch?.headSha).toBe("deadbeef01");
          expect(afterRearm?.watch?.failedChecks).toEqual(["Test Web 2"]);
          expect(afterRearm?.autoMergeOutcome?.status).toBe("cancelled");

          // Explicitly unwatching the re-armed watch clears the carried-over auto-merge outcome
          // so subsequent conditional auto-watches never reopen it.
          const stopped = yield* harness.setWatching(false, {
            repository: "t3tools/t3code",
            number: 31,
          });
          expect(stopped).toMatchObject({ number: 31, watching: false, wasWatching: true });
          const afterStop = (yield* harness.getThread())?.pullRequests?.find(
            (link) => link.number === 31,
          );
          expect(afterStop?.watch).toBeUndefined();
          expect(afterStop?.endedWatch).toBeDefined();
          expect(afterStop?.autoMergeOutcome).toBeUndefined();

          const skippedAfterExplicitStop = yield* harness.setWatching(
            true,
            { repository: "t3tools/t3code", number: 31 },
            { skipIfPreviouslyWatched: true, until: "merged" },
          );
          expect(skippedAfterExplicitStop).toMatchObject({
            number: 31,
            watching: false,
            wasWatching: false,
          });
        }),
      ),
  );

  it.effect(
    "blocks agent re-watch while stopped and allows re-arming once the stopped run is rolled_back",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const cancelledWatch = {
            startedAt: "2026-08-20T00:00:00.000Z",
            headSha: "deadbeef01",
            failedChecks: ["Test Web 2"],
            passed: false,
            passedChecks: [],
            remarksThrough: "2026-08-20T00:00:00.000Z",
            remarkIds: [],
            conflicting: false,
            wakes: 0,
          };
          const harness = yield* makeHarness({
            thread: makeThread([
              makeLink(33, {
                headBranch: "auto-merge-rollback",
                endedWatch: cancelledWatch,
                autoMergeOutcome: {
                  status: "cancelled",
                  at: "2026-08-20T00:05:00.000Z",
                  reason: "checks-failed",
                  detail: "Test Web 2",
                },
              }),
            ]),
            detailChecks: [{ name: "Test Web 2", status: "failure", description: null, url: null }],
          });
          const run1 = {
            id: RunId.make("run:stop-rollback:1"),
            threadId: THREAD_ID,
            ordinal: 1,
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            providerThreadId: null,
            userMessageId: MessageId.make("msg:stop-rollback:1"),
            rootNodeId: NodeId.make("node:stop-rollback:1"),
            activeAttemptId: null,
            status: "completed" as const,
            queuePosition: null,
            requestedAt: NOW,
            startedAt: NOW,
            completedAt: NOW,
            checkpointId: null,
            contextHandoffId: null,
          };
          const run2 = {
            ...run1,
            id: RunId.make("run:stop-rollback:2"),
            ordinal: 2,
            userMessageId: MessageId.make("msg:stop-rollback:2"),
            rootNodeId: NodeId.make("node:stop-rollback:2"),
            status: "interrupted" as const,
          };
          yield* harness.writeEvents([
            {
              id: EventId.make("evt:stop-rollback:run1"),
              type: "run.created",
              threadId: THREAD_ID,
              runId: run1.id,
              occurredAt: NOW,
              payload: run1,
            },
            {
              id: EventId.make("evt:stop-rollback:run2"),
              type: "run.created",
              threadId: THREAD_ID,
              runId: run2.id,
              occurredAt: NOW,
              payload: run2,
            },
            {
              id: EventId.make("evt:stop-rollback:interrupt"),
              type: "turn-item.updated",
              threadId: THREAD_ID,
              runId: run2.id,
              occurredAt: NOW,
              payload: {
                id: TurnItemId.make("item:stop-rollback:interrupt"),
                threadId: THREAD_ID,
                runId: run2.id,
                nodeId: run2.rootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "completed",
                title: null,
                startedAt: NOW,
                completedAt: NOW,
                updatedAt: NOW,
                type: "run_interrupt_request",
                message: "Stopped by user",
              },
            },
          ]);

          const blockedWhileStopped = yield* harness
            .setWatching(
              true,
              { repository: "t3tools/t3code", number: 33 },
              { skipIfPreviouslyWatched: true, until: "merged" },
            )
            .pipe(Effect.flip);
          expect(blockedWhileStopped._tag).toBe("PullRequestWatchFailedError");

          // Rolling back the stopped run leaves its interrupt item in history while marking the
          // run rolled_back; watch re-arming must now check the prior non-rolled-back run.
          yield* harness.writeEvents([
            {
              id: EventId.make("evt:stop-rollback:run2-rolled-back"),
              type: "run.updated",
              threadId: THREAD_ID,
              runId: run2.id,
              occurredAt: NOW,
              payload: { ...run2, status: "rolled_back" },
            },
          ]);

          const rearmedAfterRollback = yield* harness.setWatching(
            true,
            { repository: "t3tools/t3code", number: 33 },
            { skipIfPreviouslyWatched: true, until: "merged" },
          );
          expect(rearmedAfterRollback).toMatchObject({
            number: 33,
            watching: true,
            wasWatching: false,
          });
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

  it.effect("skips a stop when eligibility is revoked before dispatch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const started = yield* harness.setWatching(true, { number: 9 });
        expect(started).toMatchObject({ number: 9, watching: true, wasWatching: false });
        const commandsBefore = yield* Ref.get(harness.commands);
        const stopped = yield* harness.setWatching(
          false,
          { number: 9 },
          { verifyStillEligible: () => Effect.succeed(false) },
        );
        expect(stopped).toMatchObject({ number: 9, watching: true, wasWatching: true });
        expect(yield* Ref.get(harness.commands)).toEqual(commandsBefore);
        const persisted = yield* harness.getThread();
        expect(persisted?.pullRequests?.find((link) => link.number === 9)?.watch).toBeDefined();
      }),
    ),
  );

  it.effect(
    "requireActiveWatchOnThreadId keeps a source watch when the required thread cancels while the stop is queued",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sourceThreadId = THREAD_ID;
          const botThreadId = ThreadId.make("thread-bot");
          const link = {
            url: "https://github.com/t3tools/t3code/pull/7",
            source: "manual" as const,
          };
          const gateStarted = yield* Deferred.make<void>();
          const gateRelease = yield* Deferred.make<void>();
          const harness = yield* makeHarness({
            thread: makeThread([makeLink(7, { headBranch: "feature" })]),
            dispatchGate: {
              match: (command) =>
                command.type === "thread.pull-request.watch" &&
                !command.watching &&
                command.threadId === sourceThreadId &&
                command.requireActiveWatchOnThreadId === botThreadId,
              started: gateStarted,
              release: gateRelease,
            },
          });
          yield* harness.writeEvents([
            {
              id: EventId.make(`event:seed:${botThreadId}`),
              type: "thread.created",
              threadId: botThreadId,
              occurredAt: NOW,
              payload: makeThread([makeLink(7, { headBranch: "feature" })], {
                id: botThreadId,
                lineage: {
                  rootThreadId: botThreadId,
                  parentThreadId: null,
                  relationshipToParent: null,
                },
              }),
            },
          ]);
          for (const [threadId, commandId, until] of [
            [sourceThreadId, "seed-source-watch", undefined],
            [botThreadId, "seed-bot-watch", "merged"],
          ] as const) {
            yield* harness.dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make(commandId),
              threadId,
              host: "github.com",
              repository: "t3tools/t3code",
              number: 7,
              watching: true,
              ...(until === undefined ? {} : { until }),
              link,
            });
          }
          const watchOf = (threadId: ThreadId) =>
            harness
              .getThread(threadId)
              .pipe(
                Effect.map((thread) =>
                  thread?.pullRequests?.find((candidate) => candidate.number === 7),
                ),
              );
          const sourceWatch = (yield* watchOf(sourceThreadId))?.watch;
          const botWatch = (yield* watchOf(botThreadId))?.watch;
          expect(sourceWatch).toBeDefined();
          expect(botWatch).toBeDefined();

          const stopFiber = yield* Effect.forkChild(
            harness.setWatching(
              false,
              { repository: "t3tools/t3code", number: 7 },
              {
                threadId: sourceThreadId,
                expectedWatchStartedAt: sourceWatch!.startedAt,
                expectedWatchRequestedAt: sourceWatch!.requestedAt ?? sourceWatch!.startedAt,
                skipIfAutoMerge: true,
                requireActiveWatchOnThreadId: botThreadId,
              },
            ),
          );
          yield* Deferred.await(gateStarted);

          // The Bot cancels its own watch while the source stop is still queued.
          yield* harness.setWatching(
            false,
            { repository: "t3tools/t3code", number: 7 },
            { threadId: botThreadId },
          );
          expect((yield* watchOf(botThreadId))?.watch).toBeUndefined();

          yield* Deferred.succeed(gateRelease, undefined);
          const stopped = yield* Fiber.join(stopFiber);
          expect(stopped.watching).toBe(true);
          const sourceAfter = (yield* watchOf(sourceThreadId))?.watch;
          expect(sourceAfter).toBeDefined();
          expect(sourceAfter?.startedAt).toBe(sourceWatch!.startedAt);
        }),
      ),
  );

  it.effect(
    "requireActiveWatchOnThreadId stops the source watch while the required thread still watches",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sourceThreadId = THREAD_ID;
          const botThreadId = ThreadId.make("thread-bot");
          const link = {
            url: "https://github.com/t3tools/t3code/pull/7",
            source: "manual" as const,
          };
          const harness = yield* makeHarness({
            thread: makeThread([makeLink(7, { headBranch: "feature" })]),
          });
          yield* harness.writeEvents([
            {
              id: EventId.make(`event:seed:${botThreadId}`),
              type: "thread.created",
              threadId: botThreadId,
              occurredAt: NOW,
              payload: makeThread([makeLink(7, { headBranch: "feature" })], {
                id: botThreadId,
                lineage: {
                  rootThreadId: botThreadId,
                  parentThreadId: null,
                  relationshipToParent: null,
                },
              }),
            },
          ]);
          for (const [threadId, commandId, until] of [
            [sourceThreadId, "seed-source-watch", undefined],
            [botThreadId, "seed-bot-watch", "merged"],
          ] as const) {
            yield* harness.dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make(commandId),
              threadId,
              host: "github.com",
              repository: "t3tools/t3code",
              number: 7,
              watching: true,
              ...(until === undefined ? {} : { until }),
              link,
            });
          }
          const sourceBefore = (yield* harness.getThread(sourceThreadId))?.pullRequests?.find(
            (candidate) => candidate.number === 7,
          )?.watch;
          expect(sourceBefore).toBeDefined();

          const stopped = yield* harness.setWatching(
            false,
            { repository: "t3tools/t3code", number: 7 },
            {
              threadId: sourceThreadId,
              expectedWatchStartedAt: sourceBefore!.startedAt,
              expectedWatchRequestedAt: sourceBefore!.requestedAt ?? sourceBefore!.startedAt,
              skipIfAutoMerge: true,
              requireActiveWatchOnThreadId: botThreadId,
            },
          );
          expect(stopped).toMatchObject({ number: 7, watching: false, wasWatching: true });
          const sourceAfter = (yield* harness.getThread(sourceThreadId))?.pullRequests?.find(
            (candidate) => candidate.number === 7,
          );
          expect(sourceAfter?.watch).toBeUndefined();
          const botAfter = (yield* harness.getThread(botThreadId))?.pullRequests?.find(
            (candidate) => candidate.number === 7,
          );
          expect(botAfter?.watch).toBeDefined();
        }),
      ),
  );

  it.effect(
    "requireActiveWatchOnThreadId keeps the source watch when the required thread is snoozed while the stop is queued",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sourceThreadId = THREAD_ID;
          const botThreadId = ThreadId.make("thread-bot");
          const link = {
            url: "https://github.com/t3tools/t3code/pull/7",
            source: "manual" as const,
          };
          const gateStarted = yield* Deferred.make<void>();
          const gateRelease = yield* Deferred.make<void>();
          const harness = yield* makeHarness({
            thread: makeThread([makeLink(7, { headBranch: "feature" })]),
            dispatchGate: {
              match: (command) =>
                command.type === "thread.pull-request.watch" &&
                !command.watching &&
                command.threadId === sourceThreadId &&
                command.requireActiveWatchOnThreadId === botThreadId,
              started: gateStarted,
              release: gateRelease,
            },
          });
          yield* harness.writeEvents([
            {
              id: EventId.make(`event:seed:${botThreadId}`),
              type: "thread.created",
              threadId: botThreadId,
              occurredAt: NOW,
              payload: makeThread([makeLink(7, { headBranch: "feature" })], {
                id: botThreadId,
                lineage: {
                  rootThreadId: botThreadId,
                  parentThreadId: null,
                  relationshipToParent: null,
                },
              }),
            },
          ]);
          for (const [threadId, commandId, until] of [
            [sourceThreadId, "seed-source-watch", undefined],
            [botThreadId, "seed-bot-watch", "merged"],
          ] as const) {
            yield* harness.dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make(commandId),
              threadId,
              host: "github.com",
              repository: "t3tools/t3code",
              number: 7,
              watching: true,
              ...(until === undefined ? {} : { until }),
              link,
            });
          }
          const watchOf = (threadId: ThreadId) =>
            harness
              .getThread(threadId)
              .pipe(
                Effect.map((thread) =>
                  thread?.pullRequests?.find((candidate) => candidate.number === 7),
                ),
              );
          const sourceWatch = (yield* watchOf(sourceThreadId))?.watch;
          expect(sourceWatch).toBeDefined();

          const stopFiber = yield* Effect.forkChild(
            harness.setWatching(
              false,
              { repository: "t3tools/t3code", number: 7 },
              {
                threadId: sourceThreadId,
                expectedWatchStartedAt: sourceWatch!.startedAt,
                expectedWatchRequestedAt: sourceWatch!.requestedAt ?? sourceWatch!.startedAt,
                skipIfAutoMerge: true,
                requireActiveWatchOnThreadId: botThreadId,
              },
            ),
          );
          yield* Deferred.await(gateStarted);

          // The Bot is snoozed while the source stop is still queued, so its plain watch stops polling.
          yield* harness.dispatch({
            type: "thread.snooze",
            commandId: CommandId.make("snooze-bot-while-stop-queued"),
            threadId: botThreadId,
            snoozedUntil: "9999-12-31T23:59:59.000Z",
          });
          expect((yield* watchOf(botThreadId))?.watch).toBeDefined();
          expect((yield* harness.getThread(botThreadId))?.snoozedUntil).toBeDefined();

          yield* Deferred.succeed(gateRelease, undefined);
          const stopped = yield* Fiber.join(stopFiber);
          expect(stopped.watching).toBe(true);
          const sourceAfter = (yield* watchOf(sourceThreadId))?.watch;
          expect(sourceAfter).toBeDefined();
          expect(sourceAfter?.startedAt).toBe(sourceWatch!.startedAt);
        }),
      ),
  );

  it.effect(
    "requireActiveWatchOnThreadId stops the source watch for a snoozed Bot whose watch has auto-merge armed",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sourceThreadId = THREAD_ID;
          const botThreadId = ThreadId.make("thread-bot");
          const link = {
            url: "https://github.com/t3tools/t3code/pull/7",
            source: "manual" as const,
          };
          const harness = yield* makeHarness({
            thread: makeThread([makeLink(7, { headBranch: "feature" })]),
          });
          yield* harness.writeEvents([
            {
              id: EventId.make(`event:seed:${botThreadId}`),
              type: "thread.created",
              threadId: botThreadId,
              occurredAt: NOW,
              payload: makeThread([makeLink(7, { headBranch: "feature" })], {
                id: botThreadId,
                lineage: {
                  rootThreadId: botThreadId,
                  parentThreadId: null,
                  relationshipToParent: null,
                },
              }),
            },
          ]);
          yield* harness.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("seed-source-watch"),
            threadId: sourceThreadId,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 7,
            watching: true,
            link,
          });
          yield* harness.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("seed-bot-auto-merge-watch"),
            threadId: botThreadId,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 7,
            watching: true,
            until: "merged",
            headSha: "deadbeef01",
            autoMerge: { settleOnMerge: true, armedAt: "2026-08-20T00:00:00.000Z" },
            link,
          });
          yield* harness.dispatch({
            type: "thread.snooze",
            commandId: CommandId.make("snooze-bot-with-auto-merge"),
            threadId: botThreadId,
            snoozedUntil: "9999-12-31T23:59:59.000Z",
          });
          const sourceWatch = (yield* harness.getThread(sourceThreadId))?.pullRequests?.find(
            (candidate) => candidate.number === 7,
          )?.watch;
          expect(sourceWatch).toBeDefined();

          const stopped = yield* harness.setWatching(
            false,
            { repository: "t3tools/t3code", number: 7 },
            {
              threadId: sourceThreadId,
              expectedWatchStartedAt: sourceWatch!.startedAt,
              expectedWatchRequestedAt: sourceWatch!.requestedAt ?? sourceWatch!.startedAt,
              skipIfAutoMerge: true,
              requireActiveWatchOnThreadId: botThreadId,
            },
          );
          expect(stopped).toMatchObject({ number: 7, watching: false, wasWatching: true });
          const sourceAfter = (yield* harness.getThread(sourceThreadId))?.pullRequests?.find(
            (candidate) => candidate.number === 7,
          );
          expect(sourceAfter?.watch).toBeUndefined();
          const botAfter = (yield* harness.getThread(botThreadId))?.pullRequests?.find(
            (candidate) => candidate.number === 7,
          );
          expect(botAfter?.watch?.autoMerge).toBeDefined();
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
    "merges and defers settlement when a turn is running, clears the merged watch, and settles on turn completion",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const watchedLink: ThreadPullRequestLink = {
            ...makeLink(11, { headBranch: "feature" }),
            watch: {
              startedAt: "2026-08-20T00:00:00.000Z",
              headSha: "deadbeef01",
              failedChecks: [],
              passed: false,
              passedChecks: [],
              remarksThrough: "2026-08-20T00:00:00.000Z",
              remarkIds: [],
              conflicting: false,
              wakes: 0,
              checksPending: false,
            },
          };
          const harness = yield* makeHarness({
            withThreadManagement: true,
            thread: makeThread([watchedLink]),
            detailChecks: [{ name: "ci", status: "success", description: null, url: null }],
          });
          const run = {
            id: RunId.make("run:auto-merge-running:1"),
            threadId: THREAD_ID,
            ordinal: 1,
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5.4",
            },
            providerThreadId: null,
            userMessageId: MessageId.make("msg:auto-merge-running:1"),
            rootNodeId: NodeId.make("node:auto-merge-running:1"),
            activeAttemptId: null,
            status: "running" as const,
            queuePosition: null,
            requestedAt: NOW,
            startedAt: NOW,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          };
          yield* harness.writeEvents([
            {
              id: EventId.make("evt:auto-merge-running:run"),
              type: "run.created",
              threadId: THREAD_ID,
              runId: run.id,
              occurredAt: NOW,
              payload: run,
            },
          ]);

          const settledEvent = yield* harness.engine
            .streamStoredEventsFrom({
              threadId: THREAD_ID,
              afterSequence: 0,
              eventType: "thread.settled",
            })
            .pipe(Stream.runHead, Effect.forkChild);

          const result = yield* harness.setAutoMergeSettle({ enabled: true });
          expect(result).toMatchObject({
            status: "merged",
            number: 11,
            settlement: "deferred",
          });
          expect(yield* Ref.get(harness.mergeActions)).toHaveLength(1);
          const whileRunning = yield* harness.getThread();
          expect(whileRunning?.settledOverride).not.toBe("settled");
          expect(whileRunning?.pullRequests?.[0]?.watch).toBeUndefined();

          const completedAt = DateTime.makeUnsafe("2026-08-20T00:01:00.000Z");
          yield* harness.writeEvents([
            {
              id: EventId.make("evt:auto-merge-running:complete"),
              type: "run.updated",
              threadId: THREAD_ID,
              runId: run.id,
              occurredAt: completedAt,
              payload: { ...run, status: "completed", completedAt },
            },
          ]);
          yield* Fiber.join(settledEvent);
          const settled = yield* harness.getThread();
          expect(settled?.settledOverride).toBe("settled");
        }),
      ),
  );

  it.effect(
    "merges without failing and leaves the thread open when a user message is queued or approval is pending",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const watchedLink: ThreadPullRequestLink = {
            ...makeLink(12, { headBranch: "feature" }),
            watch: {
              startedAt: "2026-08-20T00:00:00.000Z",
              headSha: "deadbeef01",
              failedChecks: [],
              passed: false,
              passedChecks: [],
              remarksThrough: "2026-08-20T00:00:00.000Z",
              remarkIds: [],
              conflicting: false,
              wakes: 0,
              checksPending: false,
            },
          };
          let watchDuringMerge: ThreadPullRequestLink["watch"] | "not-checked" = "not-checked";
          const queuedHarness = yield* makeHarness({
            withThreadManagement: true,
            thread: makeThread([watchedLink]),
            detailChecks: [{ name: "ci", status: "success", description: null, url: null }],
            onMergeAction: ({ getThread }) =>
              Effect.gen(function* () {
                const current = yield* getThread();
                watchDuringMerge = current?.pullRequests?.[0]?.watch;
              }),
          });
          const activeRunId = RunId.make("run:auto-merge-queued:active");
          const queuedMessageId = MessageId.make("msg:auto-merge-queued:1");
          const queuedRunId = RunId.make("run:auto-merge-queued:1");
          const queuedNodeId = NodeId.make("node:auto-merge-queued:1");
          yield* queuedHarness.writeEvents([
            {
              id: EventId.make("evt:auto-merge-queued:active-run"),
              type: "run.created",
              threadId: THREAD_ID,
              runId: activeRunId,
              occurredAt: NOW,
              payload: {
                id: activeRunId,
                threadId: THREAD_ID,
                ordinal: 1,
                providerInstanceId: ProviderInstanceId.make("codex"),
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-5.4",
                },
                providerThreadId: null,
                userMessageId: MessageId.make("msg:auto-merge-queued:active"),
                rootNodeId: NodeId.make("node:auto-merge-queued:active"),
                activeAttemptId: null,
                status: "running",
                queuePosition: null,
                requestedAt: NOW,
                startedAt: NOW,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
            {
              id: EventId.make("evt:auto-merge-queued:msg"),
              type: "message.updated",
              threadId: THREAD_ID,
              runId: queuedRunId,
              occurredAt: NOW,
              payload: {
                id: queuedMessageId,
                threadId: THREAD_ID,
                runId: queuedRunId,
                nodeId: queuedNodeId,
                role: "user",
                createdBy: "user",
                creationSource: "web",
                text: "Follow up after merge",
                attachments: [],
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            },
            {
              id: EventId.make("evt:auto-merge-queued:run"),
              type: "run.created",
              threadId: THREAD_ID,
              runId: queuedRunId,
              occurredAt: NOW,
              payload: {
                id: queuedRunId,
                threadId: THREAD_ID,
                ordinal: 2,
                providerInstanceId: ProviderInstanceId.make("codex"),
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-5.4",
                },
                providerThreadId: null,
                userMessageId: queuedMessageId,
                rootNodeId: queuedNodeId,
                activeAttemptId: null,
                status: "queued",
                queuePosition: 1,
                requestedAt: NOW,
                startedAt: null,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ]);
          const queuedResult = yield* queuedHarness.setAutoMergeSettle({ enabled: true });
          // Pre-existing watch stays untouched while runAction("merge") executes so merge failures
          // never clobber watch cursors or resurrect externally stopped watches; it clears on merge.
          expect(watchDuringMerge).toEqual(watchedLink.watch);
          expect(queuedResult).toMatchObject({
            status: "merged",
            number: 12,
            settlement: "skipped",
            settlementReason: "queued-message",
          });
          expect(yield* Ref.get(queuedHarness.mergeActions)).toHaveLength(1);
          const afterQueued = yield* queuedHarness.getThread();
          expect(afterQueued?.settledOverride).not.toBe("settled");
          expect(afterQueued?.pullRequests?.[0]?.watch).toBeUndefined();

          const failedMergeHarness = yield* makeHarness({
            withThreadManagement: true,
            thread: makeThread([watchedLink]),
            detailChecks: [{ name: "ci", status: "success", description: null, url: null }],
            onMergeAction: () =>
              Effect.fail(
                new PullRequestProviderError({
                  provider: SourceControlProviderKind.make("github"),
                  operation: "merge",
                  reason: "failed",
                  detail: "Branch protection rejected merge",
                }),
              ),
          });
          const failedMergeResult = yield* Effect.result(
            failedMergeHarness.setAutoMergeSettle({ enabled: true }),
          );
          expect(failedMergeResult._tag).toBe("Failure");
          const afterFailedMerge = yield* failedMergeHarness.getThread();
          expect(afterFailedMerge?.pullRequests?.[0]?.watch).toEqual(watchedLink.watch);

          const approvalHarness = yield* makeHarness({
            withThreadManagement: true,
            thread: makeThread([makeLink(13, { headBranch: "feature" })]),
            readState: "merged",
          });
          yield* approvalHarness.writeEvents([
            {
              id: EventId.make("evt:auto-merge-approval:req"),
              type: "runtime-request.updated",
              threadId: THREAD_ID,
              runId: RunId.make("run:auto-merge-approval:1"),
              occurredAt: NOW,
              payload: {
                id: RuntimeRequestId.make("req:auto-merge-approval:1"),
                nodeId: NodeId.make("node:auto-merge-approval:1"),
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "command",
                status: "pending",
                responseCapability: {
                  type: "live",
                  providerSessionId: ProviderSessionId.make("session:auto-merge-approval:1"),
                },
                createdAt: NOW,
                resolvedAt: null,
              },
            },
          ]);
          const approvalResult = yield* approvalHarness.setAutoMergeSettle({ enabled: true });
          expect(approvalResult).toMatchObject({
            status: "already-merged",
            number: 13,
            settlement: "skipped",
            settlementReason: "waiting-on-user",
          });
          expect((yield* approvalHarness.getThread())?.settledOverride).not.toBe("settled");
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

  it.effect("conditional stop never stops a concurrently armed auto-merge or replaced watch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const t0Ms = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"));
        const t0 = DateTime.formatIso(DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"));
        const t1Ms = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-08-20T00:00:01.000Z"));
        const t1 = DateTime.formatIso(DateTime.makeUnsafe("2026-08-20T00:00:01.000Z"));
        const link = {
          url: "https://github.com/t3tools/t3code/pull/7",
          source: "manual" as const,
        };
        const scenarios = [
          {
            concurrent: "none",
            expectedWatching: false,
            expectedStartedAt: undefined,
            expectedAutoMerge: false,
          },
          {
            concurrent: "autoMergeSameMs",
            expectedWatching: true,
            expectedStartedAt: t0,
            expectedAutoMerge: true,
          },
          {
            concurrent: "autoMergeNewStartedAt",
            expectedWatching: true,
            expectedStartedAt: t1,
            expectedAutoMerge: true,
          },
          {
            concurrent: "replacement",
            expectedWatching: true,
            expectedStartedAt: t1,
            expectedAutoMerge: false,
          },
          {
            concurrent: "renewedRequestedAt",
            expectedWatching: true,
            expectedStartedAt: t0,
            expectedAutoMerge: false,
          },
        ] as const;

        for (const scenario of scenarios) {
          yield* TestClock.setTime(t0Ms);
          const gateStarted = yield* Deferred.make<void>();
          const gateRelease = yield* Deferred.make<void>();
          const harness = yield* makeHarness({
            thread: makeThread([makeLink(7, { headBranch: "feature" })]),
            dispatchGate: {
              match: (command) =>
                command.type === "thread.pull-request.watch" &&
                !command.watching &&
                command.expectedWatchStartedAt !== undefined,
              started: gateStarted,
              release: gateRelease,
            },
          });
          yield* harness.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`seed-watch-${scenario.concurrent}`),
            threadId: THREAD_ID,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 7,
            watching: true,
            link,
          });
          const seeded = (yield* harness.getThread())?.pullRequests?.find(
            (candidate) => candidate.number === 7,
          );
          const startedAt = seeded?.watch?.startedAt;
          expect(startedAt).toBe(t0);

          const stopFiber = yield* Effect.forkChild(
            harness.setWatching(
              false,
              { repository: "t3tools/t3code", number: 7 },
              {
                expectedWatchStartedAt: startedAt,
                ...(scenario.concurrent === "renewedRequestedAt"
                  ? { expectedWatchRequestedAt: startedAt }
                  : {}),
                skipIfAutoMerge: true,
              },
            ),
          );
          yield* Deferred.await(gateStarted);

          if (scenario.concurrent === "autoMergeSameMs") {
            yield* harness.dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make("concurrent-auto-merge-same-ms"),
              threadId: THREAD_ID,
              host: "github.com",
              repository: "t3tools/t3code",
              number: 7,
              watching: true,
              until: "merged",
              headSha: "deadbeef01",
              autoMerge: { settleOnMerge: true, armedAt: t0 },
              link,
            });
          } else if (scenario.concurrent === "autoMergeNewStartedAt") {
            yield* TestClock.setTime(t1Ms);
            yield* harness.dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make("concurrent-auto-merge-new-started-at"),
              threadId: THREAD_ID,
              host: "github.com",
              repository: "t3tools/t3code",
              number: 7,
              watching: true,
              until: "merged",
              headSha: "deadbeef01",
              autoMerge: { settleOnMerge: true, armedAt: t1 },
              link,
            });
          } else if (scenario.concurrent === "renewedRequestedAt") {
            yield* TestClock.setTime(t1Ms);
            yield* harness.dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make("concurrent-renew-requested-at"),
              threadId: THREAD_ID,
              host: "github.com",
              repository: "t3tools/t3code",
              number: 7,
              watching: true,
              until: "merged",
              link,
            });
          } else if (scenario.concurrent === "replacement") {
            yield* TestClock.setTime(t1Ms);
            yield* harness.dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make("concurrent-replace-stop"),
              threadId: THREAD_ID,
              host: "github.com",
              repository: "t3tools/t3code",
              number: 7,
              watching: false,
            });
            yield* harness.dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make("concurrent-replace-watch"),
              threadId: THREAD_ID,
              host: "github.com",
              repository: "t3tools/t3code",
              number: 7,
              watching: true,
              link,
            });
          }

          yield* Deferred.succeed(gateRelease, undefined);
          const result = yield* Fiber.join(stopFiber);
          const persisted = (yield* harness.getThread())?.pullRequests?.find(
            (candidate) => candidate.number === 7,
          );
          expect(result.watching).toBe(scenario.expectedWatching);
          expect(persisted?.watch !== undefined).toBe(scenario.expectedWatching);
          expect(persisted?.watch?.startedAt).toBe(scenario.expectedStartedAt);
          expect(persisted?.watch?.autoMerge !== undefined).toBe(scenario.expectedAutoMerge);
          if (scenario.concurrent === "renewedRequestedAt") {
            expect(persisted?.watch?.until).toBe("merged");
            expect(persisted?.watch?.requestedAt).toBe(t1);
          }
        }
      }),
    ),
  );

  it.effect("conditional stop skips a watch renewed to merged while keeping its startedAt", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const t0Ms = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"));
        const t0 = DateTime.formatIso(DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"));
        const t1Ms = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-08-20T00:00:01.000Z"));
        const t1 = DateTime.formatIso(DateTime.makeUnsafe("2026-08-20T00:00:01.000Z"));
        const link = {
          url: "https://github.com/t3tools/t3code/pull/7",
          source: "manual" as const,
        };
        yield* TestClock.setTime(t0Ms);
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(7, { headBranch: "feature" })]),
        });
        yield* harness.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("seed-renewable-watch"),
          threadId: THREAD_ID,
          host: "github.com",
          repository: "t3tools/t3code",
          number: 7,
          watching: true,
          link,
        });
        const seeded = (yield* harness.getThread())?.pullRequests?.find(
          (candidate) => candidate.number === 7,
        );
        expect(seeded?.watch?.startedAt).toBe(t0);

        yield* TestClock.setTime(t1Ms);
        const renewed = yield* harness.setWatching(
          true,
          { repository: "t3tools/t3code", number: 7 },
          { until: "merged" },
        );
        expect(renewed.watching).toBe(true);
        const renewedLink = (yield* harness.getThread())?.pullRequests?.find(
          (candidate) => candidate.number === 7,
        );
        expect(renewedLink?.watch?.startedAt).toBe(t0);
        expect(renewedLink?.watch?.requestedAt).toBe(t1);
        expect(renewedLink?.watch?.until).toBe("merged");

        const stopped = yield* harness.setWatching(
          false,
          { repository: "t3tools/t3code", number: 7 },
          {
            expectedWatchStartedAt: t0,
            expectedWatchRequestedAt: t0,
            skipIfAutoMerge: true,
          },
        );
        expect(stopped.watching).toBe(true);
        expect(stopped.wasWatching).toBe(true);
        const persisted = (yield* harness.getThread())?.pullRequests?.find(
          (candidate) => candidate.number === 7,
        );
        expect(persisted?.watch?.startedAt).toBe(t0);
        expect(persisted?.watch?.requestedAt).toBe(t1);
        expect(persisted?.watch?.until).toBe("merged");
      }),
    ),
  );

  it.effect(
    "an explicit renewal does not bypass an external stop when the conditional stop was skipped",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const otherThreadId = ThreadId.make("thread-other");
          const stopEntered = yield* Deferred.make<void>();
          const stopRelease = yield* Deferred.make<void>();
          const renewEntered = yield* Deferred.make<void>();
          const renewRelease = yield* Deferred.make<void>();
          const harness = yield* makeHarness({
            thread: makeThread([makeLink(7, { headBranch: "feature" })]),
            beforeDispatch: (command) => {
              if (command.type !== "thread.pull-request.watch") return Effect.void;
              if (!command.watching && command.requireActiveWatchOnThreadId === otherThreadId) {
                return Effect.gen(function* () {
                  yield* Deferred.succeed(stopEntered, undefined);
                  yield* Deferred.await(stopRelease);
                });
              }
              if (command.watching && command.expectedEndedWatch === null) {
                return Effect.gen(function* () {
                  yield* Deferred.succeed(renewEntered, undefined);
                  yield* Deferred.await(renewRelease);
                });
              }
              return Effect.void;
            },
          });
          yield* harness.writeEvents([
            {
              id: EventId.make(`event:seed:${otherThreadId}`),
              type: "thread.created",
              threadId: otherThreadId,
              occurredAt: NOW,
              payload: makeThread([], {
                id: otherThreadId,
                lineage: {
                  rootThreadId: otherThreadId,
                  parentThreadId: null,
                  relationshipToParent: null,
                },
              }),
            },
          ]);
          yield* harness.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("seed-skipped-stop-watch"),
            threadId: THREAD_ID,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 7,
            watching: true,
            link: { url: "https://github.com/t3tools/t3code/pull/7", source: "manual" },
          });
          const seededWatch = (yield* harness.getThread())?.pullRequests?.find(
            (candidate) => candidate.number === 7,
          )?.watch;
          expect(seededWatch).toBeDefined();

          const stopFiber = yield* Effect.forkChild(
            harness.setWatching(
              false,
              { repository: "t3tools/t3code", number: 7 },
              {
                expectedWatchStartedAt: seededWatch!.startedAt,
                expectedWatchRequestedAt: seededWatch!.requestedAt ?? seededWatch!.startedAt,
                skipIfAutoMerge: true,
                requireActiveWatchOnThreadId: otherThreadId,
              },
            ),
          );
          yield* Deferred.await(stopEntered);

          const renewFiber = yield* Effect.forkChild(
            harness.setWatching(
              true,
              { repository: "t3tools/t3code", number: 7 },
              { until: "merged" },
            ),
          );
          yield* Deferred.await(renewEntered);

          // The required thread does not watch the PR, so the engine skips this conditional stop.
          yield* Deferred.succeed(stopRelease, undefined);
          const skippedStop = yield* Fiber.join(stopFiber);
          expect(skippedStop).toMatchObject({ number: 7, watching: true, wasWatching: true });

          // An external client stops the watch while the renewal is still queued.
          yield* harness.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("external-stop-before-renew"),
            threadId: THREAD_ID,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 7,
            watching: false,
          });

          yield* Deferred.succeed(renewRelease, undefined);
          const renewed = yield* Fiber.join(renewFiber);
          expect(renewed).toMatchObject({ number: 7, watching: false, wasWatching: true });
          const persisted = (yield* harness.getThread())?.pullRequests?.find(
            (candidate) => candidate.number === 7,
          );
          expect(persisted?.watch).toBeUndefined();
          expect(persisted?.endedWatch?.startedAt).toBe(seededWatch!.startedAt);
        }),
      ),
  );

  it.effect.each([
    { stopKind: "conditional stop", endedBy: "service" },
    { stopKind: "plain stop", endedBy: "service" },
    { stopKind: "auto-merge cancellation", endedBy: "service" },
    { stopKind: "conditional stop", endedBy: "client" },
    { stopKind: "plain stop", endedBy: "client" },
    { stopKind: "auto-merge cancellation", endedBy: "client" },
    { stopKind: "plain stop", endedBy: "failed checks" },
    { stopKind: "auto-merge cancellation", endedBy: "failed checks" },
  ] as const)(
    "renewal behind $stopKind when the watch ends via $endedBy",
    ({ stopKind, endedBy }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const stopEntered = yield* Deferred.make<void>();
          const stopRelease = yield* Deferred.make<void>();
          const renewEntered = yield* Deferred.make<void>();
          const renewRelease = yield* Deferred.make<void>();
          const target = { repository: "t3tools/t3code", number: 7 };
          const results: Orchestrator.OrchestratorV2DispatchResult[] = [];
          const harness = yield* makeHarness({
            onDispatchResult: (result) => results.push(result),
            thread: makeThread([makeLink(7, { headBranch: "feature" })]),
            beforeDispatch: (command) => {
              if (command.type !== "thread.pull-request.watch") return Effect.void;
              return command.watching
                ? Deferred.succeed(renewEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(renewRelease)),
                  )
                : Deferred.succeed(stopEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(stopRelease)),
                  );
            },
          });
          yield* harness.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("seed-watch-before-race"),
            threadId: THREAD_ID,
            host: "github.com",
            ...target,
            watching: true,
            ...(endedBy === "failed checks" || stopKind === "auto-merge cancellation"
              ? { autoMerge: { settleOnMerge: true, armedAt: DateTime.formatIso(NOW) } }
              : {}),
            link: { url: "https://github.com/t3tools/t3code/pull/7", source: "manual" },
          });
          const seededWatch = (yield* harness.getThread())?.pullRequests?.find(
            (candidate) => candidate.number === 7,
          )?.watch;
          expect(seededWatch).toBeDefined();

          const stopFiber = yield* Effect.forkChild(
            Effect.gen(function* () {
              if (stopKind === "auto-merge cancellation") {
                return yield* harness.setAutoMergeSettle({ enabled: false, ...target });
              }
              return yield* harness.setWatching(
                false,
                target,
                stopKind === "conditional stop"
                  ? {
                      expectedWatchStartedAt: seededWatch!.startedAt,
                      expectedWatchRequestedAt: seededWatch!.requestedAt ?? seededWatch!.startedAt,
                      skipIfAutoMerge: true,
                    }
                  : {},
              );
            }),
          );
          yield* Deferred.await(stopEntered);

          const renewFiber = yield* Effect.forkChild(
            harness.setWatching(true, target, { until: "merged" }),
          );
          yield* Deferred.await(renewEntered);

          // Both calls have read the active watch. The reactor or a client can end it first.
          if (endedBy === "failed checks") {
            yield* harness.dispatch({
              type: "thread.pull-request-watch.sync",
              commandId: CommandId.make("checks-failed-before-service-stop"),
              threadId: THREAD_ID,
              host: "github.com",
              ...target,
              startedAt: seededWatch!.startedAt,
              watch: null,
              autoMergeOutcome: {
                status: "cancelled",
                at: DateTime.formatIso(NOW),
                reason: "checks-failed",
              },
            });
            expect((yield* harness.getThread())?.pullRequests?.[0]?.autoMergeOutcome).toMatchObject(
              { reason: "checks-failed" },
            );
          } else if (endedBy === "client") {
            const stop = {
              type: "thread.pull-request.watch",
              commandId: CommandId.make("external-stop-before-service-stop"),
              threadId: THREAD_ID,
              host: "github.com",
              ...target,
              watching: false,
            } as const;
            expect((yield* harness.dispatch(stop)).stoppedWatchStartedAt).toBe(
              seededWatch!.startedAt,
            );
            const replay = yield* harness.dispatch(stop);
            expect(replay.replayed).toBe(true);
            expect(replay.stoppedWatchStartedAt).toBeUndefined();
          }

          yield* Deferred.succeed(stopRelease, undefined);
          expect(yield* Fiber.join(stopFiber)).toMatchObject(
            stopKind === "auto-merge cancellation"
              ? { number: 7, status: "cancelled" }
              : { number: 7, watching: false, wasWatching: true },
          );
          const retry = endedBy === "service";
          expect(results[0]?.storedEvents).toHaveLength(endedBy === "client" ? 0 : 1);
          expect(results[0]?.stoppedWatchStartedAt).toBe(
            retry ? seededWatch!.startedAt : undefined,
          );

          yield* Deferred.succeed(renewRelease, undefined);
          const renewed = yield* Fiber.join(renewFiber);
          expect(renewed).toMatchObject({ number: 7, watching: retry, wasWatching: true });
          expect(yield* Ref.get(harness.commands)).toMatchObject([
            { watching: false },
            { watching: true, expectedEndedWatch: null },
            ...(retry ? [{ watching: true, expectedEndedWatch: seededWatch!.startedAt }] : []),
          ]);
          const persisted = (yield* harness.getThread())?.pullRequests?.find(
            (candidate) => candidate.number === 7,
          );
          expect(persisted?.autoMergeOutcome).toBeUndefined();
          if (retry) {
            expect(persisted?.watch?.until).toBe("merged");
          } else {
            expect(persisted?.watch).toBeUndefined();
            expect(persisted?.endedWatch?.startedAt).toBe(seededWatch!.startedAt);
          }
        }),
      ),
  );

  it.effect("a forked source lock and a cross-thread conditional stop do not deadlock", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sourceThreadId = ThreadId.make("thread-z");
        const targetThreadId = ThreadId.make("thread-a");
        const sourceRunId = RunId.make("run:lock-fork-source");
        const harness = yield* makeHarness({
          thread: makeThread([], {
            id: sourceThreadId,
            lineage: {
              rootThreadId: sourceThreadId,
              parentThreadId: null,
              relationshipToParent: null,
            },
          }),
        });
        yield* harness.writeEvents([
          {
            id: EventId.make("event:lock-fork-source-run"),
            type: "run.created",
            threadId: sourceThreadId,
            occurredAt: NOW,
            payload: {
              id: sourceRunId,
              threadId: sourceThreadId,
              ordinal: 1,
              providerInstanceId: ProviderInstanceId.make("codex"),
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
              providerThreadId: null,
              userMessageId: MessageId.make("message:lock-fork-source"),
              rootNodeId: null,
              activeAttemptId: null,
              status: "completed",
              queuePosition: null,
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ]);

        // A placeholder command holds the source thread's lock while both cross-thread
        // commands are launched.
        const holding = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const holderFiber = yield* harness.executor
          .withLock(
            sourceThreadId,
            Effect.gen(function* () {
              yield* Deferred.succeed(holding, undefined);
              yield* Deferred.await(release);
            }),
          )
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(holding);

        const forkWaitingOnSource = yield* Deferred.make<void>();
        const { withLock, withDeletionLock } = harness.executor;
        const observeLock: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withLock"] = (
          key,
          effect,
        ) =>
          key === sourceThreadId
            ? Deferred.succeed(forkWaitingOnSource, undefined).pipe(
                Effect.andThen(withLock(key, effect)),
              )
            : withLock(key, effect);
        using _lockSpy = vi.spyOn(harness.executor, "withLock").mockImplementation(observeLock);

        const forkFiber = yield* harness
          .dispatch({
            type: "thread.fork",
            commandId: CommandId.make("fork-z-to-a"),
            sourceThreadId,
            targetThreadId,
            sourcePoint: { type: "run", runId: sourceRunId },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(forkWaitingOnSource);

        const stopQueued = yield* Deferred.make<void>();
        const observeStop: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withDeletionLock"] =
          (effect) =>
            Deferred.succeed(stopQueued, undefined).pipe(Effect.andThen(withDeletionLock(effect)));
        using _stopSpy = vi
          .spyOn(harness.executor, "withDeletionLock")
          .mockImplementation(observeStop);
        const stopFiber = yield* harness
          .dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("stop-z-while-a-watches"),
            threadId: sourceThreadId,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 7,
            watching: false,
            requireActiveWatchOnThreadId: targetThreadId,
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(stopQueued);
        expect(yield* harness.executor.activeKeys).toEqual([sourceThreadId]);

        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(holderFiber);
        yield* Fiber.join(forkFiber);
        expect((yield* Fiber.join(stopFiber)).storedEvents).toHaveLength(0);
        expect((yield* harness.getThread(targetThreadId))?.id).toBe(targetThreadId);
      }),
    ),
  );

  it.effect.each(["conditional", "plain"] as const)(
    "a %s stop for an earlier watch does not let a renewal resurrect its replacement",
    (stopKind) =>
      Effect.scoped(
        Effect.gen(function* () {
          const t1Ms = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"));
          const t1 = DateTime.formatIso(DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"));
          const t2Ms = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-08-20T00:00:01.000Z"));
          const t2 = DateTime.formatIso(DateTime.makeUnsafe("2026-08-20T00:00:01.000Z"));
          const link = {
            url: "https://github.com/t3tools/t3code/pull/7",
            source: "manual" as const,
          };
          yield* TestClock.setTime(t1Ms);
          const stopPaused = yield* Deferred.make<void>();
          const stopRelease = yield* Deferred.make<void>();
          const renewPaused = yield* Deferred.make<void>();
          const renewRelease = yield* Deferred.make<void>();
          const harness = yield* makeHarness({
            thread: makeThread([makeLink(7, { headBranch: "feature" })]),
            threadShellGate: {
              match: (threadId, shell) =>
                threadId === THREAD_ID &&
                shell?.pullRequests?.find((candidate) => candidate.number === 7)?.watch ===
                  undefined,
              started: stopPaused,
              release: stopRelease,
            },
            dispatchGate: {
              match: (command) =>
                command.type === "thread.pull-request.watch" &&
                command.watching &&
                command.number === 7 &&
                command.until === "merged",
              afterCommit: stopKind === "plain",
              started: renewPaused,
              release: renewRelease,
            },
          });

          yield* harness.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("seed-w1"),
            threadId: THREAD_ID,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 7,
            watching: true,
            link,
          });
          const watchOf = () =>
            harness
              .getThread()
              .pipe(
                Effect.map((thread) =>
                  thread?.pullRequests?.find((candidate) => candidate.number === 7),
                ),
              );
          const w1 = (yield* watchOf())?.watch;
          expect(w1?.startedAt).toBe(t1);

          // Call 1 stops W1 and pauses after committing, before its finalizer can bound `through`.
          const stopFiber = yield* Effect.forkChild(
            harness.setWatching(
              false,
              { repository: "t3tools/t3code", number: 7 },
              stopKind === "conditional" ? { expectedWatchStartedAt: t1 } : {},
            ),
          );
          yield* Deferred.await(stopPaused);

          // A client starts a replacement watch W2 while call 1 is still in flight.
          yield* TestClock.setTime(t2Ms);
          yield* harness.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("client-w2"),
            threadId: THREAD_ID,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 7,
            watching: true,
            link,
          });
          const w2 = (yield* watchOf())?.watch;
          expect(w2?.startedAt).toBe(t2);

          // Stop W2 either before the renewal dispatches or after it commits but before readback.
          const renewFiber = yield* Effect.forkChild(
            harness.setWatching(
              true,
              { repository: "t3tools/t3code", number: 7 },
              { until: "merged" },
            ),
          );
          yield* Deferred.await(renewPaused);
          if (stopKind === "plain") {
            expect((yield* watchOf())?.watch?.until).toBe("merged");
          }
          yield* harness.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("external-stop-w2"),
            threadId: THREAD_ID,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 7,
            watching: false,
          });
          yield* Deferred.succeed(renewRelease, undefined);
          yield* Deferred.succeed(stopRelease, undefined);

          const stopped = yield* Fiber.join(stopFiber);
          const renewed = yield* Fiber.join(renewFiber);
          expect(stopped).toMatchObject({ number: 7, watching: false, wasWatching: true });
          expect(renewed).toMatchObject({ number: 7, watching: false, wasWatching: true });
          expect(yield* Ref.get(harness.commands)).toHaveLength(2);
          const persisted = yield* watchOf();
          expect(persisted?.watch).toBeUndefined();
          expect(persisted?.endedWatch?.startedAt).toBe(t2);
        }),
      ),
  );

  it.effect.each(["plain", "auto-merge cancel", "still pending"] as const)(
    "a committed renewal respects an external stop with a delayed %s stop",
    (stopKind) =>
      Effect.scoped(
        Effect.gen(function* () {
          const stopPaused = yield* Deferred.make<void>();
          const stopRelease = yield* Deferred.make<void>();
          const renewPaused = yield* Deferred.make<void>();
          const renewRelease = yield* Deferred.make<void>();
          yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
          const eventCounts: number[] = [];
          const target = { repository: "t3tools/t3code", number: 7 };
          const harness = yield* makeHarness({
            thread: makeThread([makeLink(7, { headBranch: "feature" })]),
            beforeDispatch: (command) =>
              command.type === "thread.pull-request.watch" && !command.watching
                ? Deferred.succeed(stopPaused, undefined).pipe(
                    Effect.andThen(Deferred.await(stopRelease)),
                  )
                : Effect.void,
            dispatchGate: {
              match: (command) => command.type === "thread.pull-request.watch" && command.watching,
              afterCommit: true,
              started: renewPaused,
              release: renewRelease,
            },
            onDispatchResult: (result) => eventCounts.push(result.storedEvents.length),
          });
          const clientWatch = (id: string, watching: boolean) =>
            harness.dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make(id),
              threadId: THREAD_ID,
              host: "github.com",
              ...target,
              watching,
            });
          yield* clientWatch("seed-w1", true);
          expect((yield* harness.getThread())?.pullRequests?.[0]?.watch?.startedAt).toBe(
            DateTime.formatIso(NOW),
          );
          const stop = yield* Effect.forkChild(
            stopKind === "auto-merge cancel"
              ? harness.setAutoMergeSettle({ enabled: false, ...target }).pipe(Effect.asVoid)
              : harness.setWatching(false, target).pipe(Effect.asVoid),
          );
          yield* Deferred.await(stopPaused);
          if (stopKind !== "still pending") {
            yield* clientWatch("end-w1", false);
            yield* TestClock.adjust("1 second");
            yield* clientWatch("seed-w2", true);
          }
          const startedAt = DateTime.formatIso(yield* DateTime.now);
          const renewal = yield* Effect.forkChild(
            harness.setWatching(true, target, { until: "merged" }),
          );
          yield* Deferred.await(renewPaused);
          expect((yield* harness.getThread())?.pullRequests?.[0]?.watch).toMatchObject({
            startedAt,
            until: "merged",
          });
          yield* clientWatch("external-stop", false);

          const finishStop = Deferred.succeed(stopRelease, undefined).pipe(
            Effect.andThen(Fiber.join(stop)),
          );
          if (stopKind !== "still pending") yield* finishStop;
          yield* Deferred.succeed(renewRelease, undefined);
          expect(yield* Fiber.join(renewal)).toMatchObject({ watching: false, wasWatching: true });
          if (stopKind === "still pending") yield* finishStop;
          expect(eventCounts).toEqual([1, 0]);
          const persisted = (yield* harness.getThread())?.pullRequests?.[0];
          expect(persisted?.watch).toBeUndefined();
          expect(persisted?.endedWatch?.startedAt).toBe(startedAt);
        }),
      ),
  );

  it.effect(
    "a conditional stop does not clear a rewatchable auto-merge cancellation when no watch is active",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const cancelledWatch = {
            startedAt: "2026-08-20T00:00:00.000Z",
            headSha: "deadbeef01",
            failedChecks: [],
            passed: false,
            passedChecks: [],
            remarksThrough: "2026-08-20T00:00:00.000Z",
            remarkIds: [],
            conflicting: false,
            wakes: 0,
          };
          const outcome = {
            status: "cancelled" as const,
            at: "2026-08-20T00:05:00.000Z",
            reason: "head-changed" as const,
          };
          const harness = yield* makeHarness({
            thread: makeThread([
              makeLink(7, {
                headBranch: "auto-merge-cancelled",
                endedWatch: cancelledWatch,
                autoMergeOutcome: outcome,
              }),
            ]),
          });
          const result = yield* harness.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("conditional-stop-without-watch"),
            threadId: THREAD_ID,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 7,
            watching: false,
            skipIfAutoMerge: true,
          });
          expect(result.storedEvents).toHaveLength(0);
          const persisted = (yield* harness.getThread())?.pullRequests?.find(
            (link) => link.number === 7,
          );
          expect(persisted?.watch).toBeUndefined();
          expect(persisted?.endedWatch).toEqual(cancelledWatch);
          expect(persisted?.autoMergeOutcome).toEqual(outcome);
        }),
      ),
  );

  it.effect(
    "requireActiveWatchOnThreadId keeps the source watch when the required thread only holds a short-lived checks watch",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sourceThreadId = THREAD_ID;
          const ownerThreadId = ThreadId.make("thread-owner-checks-only");
          const link = {
            url: "https://github.com/t3tools/t3code/pull/7",
            source: "manual" as const,
          };
          const harness = yield* makeHarness({
            thread: makeThread([makeLink(7, { headBranch: "feature" })]),
          });
          yield* harness.writeEvents([
            {
              id: EventId.make(`event:seed:${ownerThreadId}`),
              type: "thread.created",
              threadId: ownerThreadId,
              occurredAt: NOW,
              payload: makeThread([makeLink(7, { headBranch: "feature" })], {
                id: ownerThreadId,
                lineage: {
                  rootThreadId: ownerThreadId,
                  parentThreadId: null,
                  relationshipToParent: null,
                },
              }),
            },
          ]);
          for (const [threadId, commandId] of [
            [sourceThreadId, "seed-source-watch"],
            [ownerThreadId, "seed-owner-short-watch"],
          ] as const) {
            yield* harness.dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make(commandId),
              threadId,
              host: "github.com",
              repository: "t3tools/t3code",
              number: 7,
              watching: true,
              link,
            });
          }
          const sourceBefore = (yield* harness.getThread(sourceThreadId))?.pullRequests?.find(
            (candidate) => candidate.number === 7,
          )?.watch;
          expect(sourceBefore).toBeDefined();

          const result = yield* harness.setWatching(
            false,
            { repository: "t3tools/t3code", number: 7 },
            {
              threadId: sourceThreadId,
              expectedWatchStartedAt: sourceBefore!.startedAt,
              expectedWatchRequestedAt: sourceBefore!.requestedAt ?? sourceBefore!.startedAt,
              skipIfAutoMerge: true,
              requireActiveWatchOnThreadId: ownerThreadId,
            },
          );
          expect(result).toMatchObject({ number: 7, watching: true, wasWatching: true });
          const sourceAfter = (yield* harness.getThread(sourceThreadId))?.pullRequests?.find(
            (candidate) => candidate.number === 7,
          );
          expect(sourceAfter?.watch).toBeDefined();
        }),
      ),
  );

  it.effect(
    "Orchestrator clears and suppresses a bot:lane monitor pull-request wake when botAutoRemediate turns off on idle and queued paths",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const targetThreadId = ThreadId.make("thread-supervised-target");
          const laneThreadId = botLaneThreadIdFor(targetThreadId);
          const botThreadId = ThreadId.make("thread-bot-router");
          const harness = yield* makeHarness({
            thread: makeThread([], { id: targetThreadId }),
            registerCodexAdapter: true,
            settings: {
              botEnabled: true,
              botThreadId,
              botGlobalSupervision: true,
              botAutoRemediate: true,
            },
          });
          yield* harness.writeEvents([
            {
              id: EventId.make(`event:seed:${laneThreadId}`),
              type: "thread.created",
              threadId: laneThreadId,
              occurredAt: NOW,
              payload: makeThread([makeLink(7, { headBranch: "feature" })], {
                id: laneThreadId,
                lineage: {
                  rootThreadId: laneThreadId,
                  parentThreadId: null,
                  relationshipToParent: null,
                },
              }),
            },
          ]);
          yield* harness.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("seed-lane-watch"),
            threadId: laneThreadId,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 7,
            watching: true,
            until: "merged",
            link: {
              url: "https://github.com/t3tools/t3code/pull/7",
              source: "manual",
            },
          });
          const activeWatch = (yield* harness.getThread(laneThreadId))?.pullRequests?.find(
            (candidate) => candidate.number === 7,
          )?.watch;
          expect(activeWatch?.until).toBe("merged");

          // 1. Dynamic permission downgrade before idle PR wake: watch is cleared and no run is dispatched.
          yield* harness.serverSettings.updateSettings({ botAutoRemediate: false });
          yield* harness.dispatch({
            type: "thread.pull-request-watch.sync",
            commandId: CommandId.make("lane-pr-wake-after-disable"),
            threadId: laneThreadId,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 7,
            startedAt: activeWatch!.startedAt,
            watch: { ...activeWatch!, wakes: 1 },
            wake: {
              messageId: MessageId.make("pr-wake-idle-blocked"),
              text: "PR #7 checks failed.",
              notification: {
                source: { kind: "monitor" },
                outcome: "failed",
                summary: "PR #7 checks failed.",
              },
            },
          });
          const laneAfterIdleBlock = yield* harness.getThread(laneThreadId);
          expect(
            laneAfterIdleBlock?.pullRequests?.find((candidate) => candidate.number === 7)?.watch,
          ).toBeUndefined();
          expect(laneAfterIdleBlock?.latestRunId).toBeNull();

          // 2. Queued PR wake while lane is busy, then botAutoRemediate turns off before active run ends: queued wake is cancelled.
          yield* harness.serverSettings.updateSettings({ botAutoRemediate: true });
          yield* harness.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("reseed-lane-watch"),
            threadId: laneThreadId,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 7,
            watching: true,
            until: "merged",
            link: {
              url: "https://github.com/t3tools/t3code/pull/7",
              source: "manual",
            },
          });
          const reseededWatch = (yield* harness.getThread(laneThreadId))?.pullRequests?.find(
            (candidate) => candidate.number === 7,
          )?.watch;
          expect(reseededWatch?.until).toBe("merged");

          const activeRunId = RunId.make("run-lane-active");
          const activeProviderThreadId = ProviderThreadId.make("provider-thread-lane-active");
          const activeRunPayload = {
            id: activeRunId,
            threadId: laneThreadId,
            ordinal: 1,
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5.4",
            },
            providerThreadId: activeProviderThreadId,
            userMessageId: MessageId.make("msg-lane-active"),
            rootNodeId: NodeId.make("node-lane-active"),
            activeAttemptId: null,
            status: "running" as const,
            queuePosition: null,
            requestedAt: NOW,
            startedAt: NOW,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          };
          yield* harness.writeEvents([
            {
              id: EventId.make("event:lane-active-provider-thread"),
              type: "provider-thread.updated",
              threadId: laneThreadId,
              occurredAt: NOW,
              payload: {
                id: activeProviderThreadId,
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: ProviderInstanceId.make("codex"),
                providerSessionId: null,
                appThreadId: laneThreadId,
                ownerNodeId: NodeId.make("node-lane-active"),
                nativeThreadRef: null,
                nativeConversationHeadRef: null,
                status: "active",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            },
            {
              id: EventId.make("event:lane-active-run"),
              type: "run.created",
              threadId: laneThreadId,
              runId: activeRunId,
              occurredAt: NOW,
              payload: activeRunPayload,
            },
          ]);

          // While botAutoRemediate is true and lane is busy, monitor wake is queued.
          yield* harness.dispatch({
            type: "thread.pull-request-watch.sync",
            commandId: CommandId.make("lane-pr-wake-queued"),
            threadId: laneThreadId,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 7,
            startedAt: reseededWatch!.startedAt,
            watch: { ...reseededWatch!, wakes: 1 },
            wake: {
              messageId: MessageId.make("pr-wake-queued-blocked"),
              text: "PR #7 has new comments.",
              notification: {
                source: { kind: "monitor" },
                outcome: "completed",
                summary: "PR #7 has new comments.",
              },
            },
          });
          const queuedBeforeDisable = yield* harness.getProjection(laneThreadId);
          expect(
            queuedBeforeDisable.runs.filter((candidate) => candidate.status === "queued"),
          ).toHaveLength(1);

          // User disables botAutoRemediate while the wake is queued; completing the active run cancels the stale queued wake instead of running it.
          yield* harness.serverSettings.updateSettings({ botAutoRemediate: false });
          const cancelledWakeFiber = yield* harness.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.threadId === laneThreadId &&
                event.payload.id !== activeRunId &&
                event.payload.status === "cancelled",
            ),
            Stream.runHead,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* harness.writeEvents([
            {
              id: EventId.make("event:lane-active-run-completed"),
              type: "run.updated",
              threadId: laneThreadId,
              runId: activeRunId,
              occurredAt: NOW,
              payload: {
                ...activeRunPayload,
                status: "completed",
                completedAt: NOW,
              },
            },
          ]);
          const cancelledWake = yield* Fiber.join(cancelledWakeFiber);
          expect(cancelledWake._tag).toBe("Some");
          const afterComplete = yield* harness.getProjection(laneThreadId);
          expect(
            afterComplete.runs.filter((candidate) => candidate.status === "queued"),
          ).toHaveLength(0);
          expect(
            afterComplete.runs.filter((candidate) => candidate.status === "cancelled"),
          ).toHaveLength(1);
          expect(
            afterComplete.runs
              .filter((candidate) => candidate.status === "completed")
              .map((candidate) => candidate.id),
          ).toEqual([activeRunId]);
        }),
      ),
  );

  it.effect(
    "requireActiveWatchOnThreadId keeps the source watch when a required lane loses supervision permission while the stop is queued",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sourceThreadId = THREAD_ID;
          const laneThreadId = botLaneThreadIdFor(sourceThreadId);
          const botThreadId = ThreadId.make("thread-bot-router");
          const link = {
            url: "https://github.com/t3tools/t3code/pull/7",
            source: "manual" as const,
          };
          const gateStarted = yield* Deferred.make<void>();
          const gateRelease = yield* Deferred.make<void>();
          const harness = yield* makeHarness({
            thread: makeThread([makeLink(7, { headBranch: "feature" })]),
            settings: {
              botEnabled: true,
              botThreadId,
              botGlobalSupervision: true,
              botAutoRemediate: true,
            },
            dispatchGate: {
              match: (command) =>
                command.type === "thread.pull-request.watch" &&
                command.threadId === sourceThreadId &&
                command.watching === false,
              started: gateStarted,
              release: gateRelease,
            },
          });
          yield* harness.writeEvents([
            {
              id: EventId.make(`event:seed:${laneThreadId}`),
              type: "thread.created",
              threadId: laneThreadId,
              occurredAt: NOW,
              payload: makeThread([makeLink(7, { headBranch: "feature" })], {
                id: laneThreadId,
                lineage: {
                  rootThreadId: laneThreadId,
                  parentThreadId: null,
                  relationshipToParent: null,
                },
              }),
            },
          ]);
          for (const [threadId, commandId, until] of [
            [sourceThreadId, "seed-source-watch", undefined],
            [laneThreadId, "seed-lane-watch", "merged"],
          ] as const) {
            yield* harness.dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make(commandId),
              threadId,
              host: "github.com",
              repository: "t3tools/t3code",
              number: 7,
              watching: true,
              ...(until === undefined ? {} : { until }),
              link,
            });
          }
          const sourceBefore = (yield* harness.getThread(sourceThreadId))?.pullRequests?.find(
            (candidate) => candidate.number === 7,
          )?.watch;
          expect(sourceBefore).toBeDefined();

          const stopFiber = yield* Effect.forkChild(
            harness.setWatching(
              false,
              { repository: "t3tools/t3code", number: 7 },
              {
                threadId: sourceThreadId,
                expectedWatchStartedAt: sourceBefore!.startedAt,
                expectedWatchRequestedAt: sourceBefore!.requestedAt ?? sourceBefore!.startedAt,
                skipIfAutoMerge: true,
                requireActiveWatchOnThreadId: laneThreadId,
              },
            ),
          );
          yield* Deferred.await(gateStarted);

          // Revoke lane auto-remediate permission while the cross-thread stop is waiting to acquire locks.
          yield* harness.serverSettings.updateSettings({ botAutoRemediate: false });
          yield* Deferred.succeed(gateRelease, undefined);

          const result = yield* Fiber.join(stopFiber);
          expect(result).toMatchObject({ number: 7, watching: true, wasWatching: true });
          const sourceAfter = (yield* harness.getThread(sourceThreadId))?.pullRequests?.find(
            (candidate) => candidate.number === 7,
          );
          expect(sourceAfter?.watch?.startedAt).toBe(sourceBefore!.startedAt);
        }),
      ),
  );

  it.effect(
    "preserves a supervision lane watch and queued monitor wake when settings read fails transiently",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const targetThreadId = THREAD_ID;
          const laneThreadId = botLaneThreadIdFor(targetThreadId);
          const botThreadId = ThreadId.make("thread-bot-router");
          const failSettingsReadRef = yield* Ref.make(false);
          const settingsReadAttempts = yield* Queue.unbounded<void>();
          const harness = yield* makeHarness({
            thread: makeThread([makeLink(7, { headBranch: "feature" })]),
            registerCodexAdapter: true,
            failSettingsReadRef,
            onSettingsRead: () => Queue.offer(settingsReadAttempts, undefined).pipe(Effect.asVoid),
            settings: {
              botEnabled: true,
              botThreadId,
              botGlobalSupervision: true,
              botAutoRemediate: true,
            },
          });
          yield* harness.writeEvents([
            {
              id: EventId.make(`event:seed:${laneThreadId}`),
              type: "thread.created",
              threadId: laneThreadId,
              occurredAt: NOW,
              payload: makeThread([makeLink(7, { headBranch: "feature" })], {
                id: laneThreadId,
                lineage: {
                  rootThreadId: laneThreadId,
                  parentThreadId: null,
                  relationshipToParent: null,
                },
              }),
            },
          ]);
          yield* harness.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("seed-lane-watch-transient"),
            threadId: laneThreadId,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 7,
            watching: true,
            until: "merged",
            link: {
              url: "https://github.com/t3tools/t3code/pull/7",
              source: "manual",
            },
          });
          const seededWatch = (yield* harness.getThread(laneThreadId))?.pullRequests?.find(
            (candidate) => candidate.number === 7,
          )?.watch;
          expect(seededWatch).toBeDefined();

          // 1. Idle lane sync during transient settings failure rejects for retry and keeps the watch active (never persists endedWatch).
          yield* Ref.set(failSettingsReadRef, true);
          const failedSync = yield* harness
            .dispatch({
              type: "thread.pull-request-watch.sync",
              commandId: CommandId.make("lane-pr-wake-transient-error"),
              threadId: laneThreadId,
              host: "github.com",
              repository: "t3tools/t3code",
              number: 7,
              startedAt: seededWatch!.startedAt,
              watch: { ...seededWatch!, wakes: 1 },
              wake: {
                messageId: MessageId.make("pr-wake-transient-error"),
                text: "PR #7 has failing checks.",
                notification: {
                  source: { kind: "monitor" },
                  outcome: "completed",
                  summary: "PR #7 has failing checks.",
                },
              },
            })
            .pipe(Effect.result);
          expect(failedSync._tag).toBe("Failure");
          const laneAfterTransientError = yield* harness.getThread(laneThreadId);
          const prAfterTransientError = laneAfterTransientError?.pullRequests?.find(
            (candidate) => candidate.number === 7,
          );
          expect(prAfterTransientError?.watch?.startedAt).toBe(seededWatch!.startedAt);
          expect(prAfterTransientError?.endedWatch).toBeUndefined();

          // 2. Queued monitor wake during transient settings failure stays queued (neither cancelled nor started)
          // and drains automatically via the scheduled retry once settings reads recover.
          yield* Ref.set(failSettingsReadRef, false);
          const activeRunId = RunId.make("run-lane-transient-active");
          const activeProviderThreadId = ProviderThreadId.make("provider-thread-lane-transient");
          const activeRunPayload = {
            id: activeRunId,
            threadId: laneThreadId,
            ordinal: 1,
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5.4",
            },
            providerThreadId: activeProviderThreadId,
            userMessageId: MessageId.make("msg-lane-transient-active"),
            rootNodeId: NodeId.make("node-lane-transient-active"),
            activeAttemptId: null,
            status: "running" as const,
            queuePosition: null,
            requestedAt: NOW,
            startedAt: NOW,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          };
          yield* harness.writeEvents([
            {
              id: EventId.make("event:lane-transient-provider-thread"),
              type: "provider-thread.updated",
              threadId: laneThreadId,
              occurredAt: NOW,
              payload: {
                id: activeProviderThreadId,
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: ProviderInstanceId.make("codex"),
                providerSessionId: null,
                appThreadId: laneThreadId,
                ownerNodeId: NodeId.make("node-lane-transient-active"),
                nativeThreadRef: null,
                nativeConversationHeadRef: null,
                status: "active",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            },
            {
              id: EventId.make("event:lane-transient-active-run"),
              type: "run.created",
              threadId: laneThreadId,
              runId: activeRunId,
              occurredAt: NOW,
              payload: activeRunPayload,
            },
          ]);
          yield* harness.dispatch({
            type: "thread.pull-request-watch.sync",
            commandId: CommandId.make("lane-pr-wake-queued-transient"),
            threadId: laneThreadId,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 7,
            startedAt: seededWatch!.startedAt,
            watch: null,
            wake: {
              messageId: MessageId.make("pr-wake-queued-transient"),
              text: "PR #7 merged.",
              notification: {
                source: { kind: "monitor" },
                outcome: "completed",
                summary: "PR #7 merged.",
              },
            },
          });
          yield* Queue.takeAll(settingsReadAttempts);
          yield* Ref.set(failSettingsReadRef, true);
          yield* harness.writeEvents([
            {
              id: EventId.make("event:lane-transient-active-run-completed"),
              type: "run.updated",
              threadId: laneThreadId,
              runId: activeRunId,
              occurredAt: NOW,
              payload: {
                ...activeRunPayload,
                status: "completed",
                completedAt: NOW,
              },
            },
          ]);
          // Wait for startNextQueuedRun's initial permission check to observe the failure and schedule retry #1.
          yield* Queue.take(settingsReadAttempts);
          yield* Effect.yieldNow;
          const afterTransientComplete = yield* harness.getProjection(laneThreadId);
          expect(
            afterTransientComplete.runs.filter((candidate) => candidate.status === "queued"),
          ).toHaveLength(1);
          expect(
            afterTransientComplete.runs.filter((candidate) => candidate.status === "cancelled"),
          ).toHaveLength(0);
          expect(
            afterTransientComplete.runs.filter((candidate) => candidate.status === "starting"),
          ).toHaveLength(0);

          // Retry #1 at +1s still hits the transient failure -> wake remains queued and backs off to 2s.
          yield* TestClock.adjust("1 second");
          yield* Queue.take(settingsReadAttempts);
          yield* Effect.yieldNow;
          const afterFirstRetry = yield* harness.getProjection(laneThreadId);
          expect(
            afterFirstRetry.runs.filter((candidate) => candidate.status === "queued"),
          ).toHaveLength(1);
          expect(
            afterFirstRetry.runs.filter((candidate) => candidate.status === "cancelled"),
          ).toHaveLength(0);

          // Once settings reads recover, retry #2 at +2s starts the terminal wake even though the watch already ended.
          yield* Ref.set(failSettingsReadRef, false);
          const startedWakeFiber = yield* harness.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.threadId === laneThreadId &&
                event.payload.id !== activeRunId &&
                event.payload.status === "starting",
            ),
            Stream.runHead,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* TestClock.adjust("2 seconds");
          const startedWake = yield* Fiber.join(startedWakeFiber);
          expect(startedWake._tag).toBe("Some");
        }),
      ),
  );

  it.effect(
    "preserves a snoozed supervision lane watch on in-flight non-autoMerge sync and keeps queued terminal wakes uncancelled under usage_limit snooze",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const targetThreadId = THREAD_ID;
          const laneThreadId = botLaneThreadIdFor(targetThreadId);
          const botThreadId = ThreadId.make("thread-bot-router");
          const snoozedUntil = DateTime.makeUnsafe(DateTime.toEpochMillis(NOW) + 600_000);
          const harness = yield* makeHarness({
            thread: makeThread([makeLink(7, { headBranch: "feature" })]),
            registerCodexAdapter: true,
            settings: {
              botEnabled: true,
              botThreadId,
              botGlobalSupervision: true,
              botAutoRemediate: true,
            },
          });
          yield* harness.writeEvents([
            {
              id: EventId.make(`event:seed:${laneThreadId}`),
              type: "thread.created",
              threadId: laneThreadId,
              occurredAt: NOW,
              payload: makeThread([makeLink(7, { headBranch: "feature" })], {
                id: laneThreadId,
                lineage: {
                  rootThreadId: laneThreadId,
                  parentThreadId: null,
                  relationshipToParent: null,
                },
              }),
            },
          ]);
          yield* harness.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("seed-snoozed-lane-watch"),
            threadId: laneThreadId,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 7,
            watching: true,
            until: "merged",
            link: {
              url: "https://github.com/t3tools/t3code/pull/7",
              source: "manual",
            },
          });
          const seededWatch = (yield* harness.getThread(laneThreadId))?.pullRequests?.find(
            (candidate) => candidate.number === 7,
          )?.watch;
          expect(seededWatch?.until).toBe("merged");

          // Snooze the lane (e.g. temporary usage_limit recovery or manual snooze).
          const laneBeforeSnooze = (yield* harness.getProjection(laneThreadId)).thread;
          yield* harness.writeEvents([
            {
              id: EventId.make("event:snooze-lane"),
              type: "thread.metadata-updated",
              threadId: laneThreadId,
              occurredAt: NOW,
              payload: {
                ...laneBeforeSnooze,
                snoozedUntil,
              },
            },
          ]);

          // 1. In-flight non-autoMerge monitor sync while snoozed fails for retry and preserves the active watch (no endedWatch).
          const deferredSync = yield* harness
            .dispatch({
              type: "thread.pull-request-watch.sync",
              commandId: CommandId.make("lane-pr-wake-while-snoozed"),
              threadId: laneThreadId,
              host: "github.com",
              repository: "t3tools/t3code",
              number: 7,
              startedAt: seededWatch!.startedAt,
              watch: { ...seededWatch!, wakes: 1 },
              wake: {
                messageId: MessageId.make("pr-wake-while-snoozed"),
                text: "PR #7 has failing checks.",
                notification: {
                  source: { kind: "monitor" },
                  outcome: "completed",
                  summary: "PR #7 has failing checks.",
                },
              },
            })
            .pipe(Effect.result);
          expect(deferredSync._tag).toBe("Failure");
          const prAfterSnoozedSync = (yield* harness.getThread(laneThreadId))?.pullRequests?.find(
            (candidate) => candidate.number === 7,
          );
          expect(prAfterSnoozedSync?.watch?.startedAt).toBe(seededWatch!.startedAt);
          expect(prAfterSnoozedSync?.endedWatch).toBeUndefined();

          // 2. A terminal PR wake queued before usage_limit snooze must NOT be cancelled when queue promotion runs while snoozed.
          yield* harness.writeEvents([
            {
              id: EventId.make("event:unsnooze-lane-for-queue"),
              type: "thread.metadata-updated",
              threadId: laneThreadId,
              occurredAt: NOW,
              payload: {
                ...(yield* harness.getProjection(laneThreadId)).thread,
                snoozedUntil: null,
              },
            },
          ]);
          const activeRunId = RunId.make("run-lane-limit-active");
          const activeProviderThreadId = ProviderThreadId.make("provider-thread-lane-limit");
          const activeRunPayload = {
            id: activeRunId,
            threadId: laneThreadId,
            ordinal: 1,
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5.4",
            },
            providerThreadId: activeProviderThreadId,
            userMessageId: MessageId.make("msg-lane-limit-active"),
            rootNodeId: NodeId.make("node-lane-limit-active"),
            activeAttemptId: null,
            status: "running" as const,
            queuePosition: null,
            requestedAt: NOW,
            startedAt: NOW,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          };
          yield* harness.writeEvents([
            {
              id: EventId.make("event:lane-limit-provider-thread"),
              type: "provider-thread.updated",
              threadId: laneThreadId,
              occurredAt: NOW,
              payload: {
                id: activeProviderThreadId,
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: ProviderInstanceId.make("codex"),
                providerSessionId: null,
                appThreadId: laneThreadId,
                ownerNodeId: NodeId.make("node-lane-limit-active"),
                nativeThreadRef: null,
                nativeConversationHeadRef: null,
                status: "active",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            },
            {
              id: EventId.make("event:lane-limit-active-run"),
              type: "run.created",
              threadId: laneThreadId,
              runId: activeRunId,
              occurredAt: NOW,
              payload: activeRunPayload,
            },
          ]);
          yield* harness.dispatch({
            type: "thread.pull-request-watch.sync",
            commandId: CommandId.make("lane-pr-wake-queued-before-limit"),
            threadId: laneThreadId,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 7,
            startedAt: seededWatch!.startedAt,
            watch: null,
            wake: {
              messageId: MessageId.make("pr-wake-queued-before-limit"),
              text: "PR #7 merged.",
              notification: {
                source: { kind: "monitor" },
                outcome: "completed",
                summary: "PR #7 merged.",
              },
            },
          });
          // Run 1 fails with usage_limit and the lane gets snoozed until resetAt; queue promotion holds Run 2 without cancelling it.
          yield* harness.writeEvents([
            {
              id: EventId.make("event:lane-limit-snooze"),
              type: "thread.metadata-updated",
              threadId: laneThreadId,
              occurredAt: NOW,
              payload: {
                ...(yield* harness.getProjection(laneThreadId)).thread,
                snoozedUntil,
              },
            },
            {
              id: EventId.make("event:lane-limit-failure-item"),
              type: "turn-item.updated",
              threadId: laneThreadId,
              runId: activeRunId,
              nodeId: NodeId.make("node-lane-limit-active"),
              occurredAt: NOW,
              payload: {
                id: TurnItemId.make("item-lane-limit-failure"),
                threadId: laneThreadId,
                runId: activeRunId,
                nodeId: NodeId.make("node-lane-limit-active"),
                providerThreadId: activeProviderThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                type: "error",
                title: "Usage limit reached",
                failure: {
                  class: "usage_limit",
                  code: "usageLimitExceeded",
                  message: "Usage limit reached",
                  retryable: true,
                  resetAt: DateTime.formatIso(snoozedUntil),
                },
                status: "failed",
                startedAt: NOW,
                completedAt: NOW,
                updatedAt: NOW,
              },
            },
            {
              id: EventId.make("event:lane-limit-active-run-failed"),
              type: "run.updated",
              threadId: laneThreadId,
              runId: activeRunId,
              occurredAt: NOW,
              payload: {
                ...activeRunPayload,
                status: "failed",
                completedAt: NOW,
              },
            },
          ]);
          // Trigger an unrelated PR watch mutation on the lane while snoozed (which invokes startNextQueuedRun).
          yield* harness.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("lane-other-pr-watch-while-snoozed"),
            threadId: laneThreadId,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 8,
            watching: true,
            until: "merged",
            link: {
              url: "https://github.com/t3tools/t3code/pull/8",
              source: "manual",
            },
          });
          const projectionWhileSnoozed = yield* harness.getProjection(laneThreadId);
          expect(
            projectionWhileSnoozed.runs.filter((candidate) => candidate.status === "queued"),
          ).toHaveLength(1);
          expect(
            projectionWhileSnoozed.runs.filter((candidate) => candidate.status === "cancelled"),
          ).toHaveLength(0);
        }),
      ),
  );
});
