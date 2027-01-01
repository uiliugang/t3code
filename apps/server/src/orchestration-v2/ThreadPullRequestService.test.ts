import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  SourceControlProviderKind,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  type VcsStatusLocalResult,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as GitManager from "../git/GitManager.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadPullRequestService from "./ThreadPullRequestService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  backgroundPolicyTestLayer,
  gitManagerTestLayer,
  pullRequestServiceTestLayer,
  repositoryIdentityResolverTestLayer,
} from "../../testkit/PullRequestFixtures.ts";

describe("ThreadPullRequestServiceV2 reads", () => {
  const NOW = DateTime.makeUnsafe("2026-09-20T00:00:00.000Z");
  const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(1));

  const defaultProject = (
    overrides: Partial<OrchestrationProjectShell> = {},
  ): OrchestrationProjectShell => ({
    id: ProjectId.make("project-1"),
    title: "Project",
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    ...overrides,
  });

  const makeThread = (
    id: string,
    overrides: Partial<OrchestrationV2AppThread> = {},
  ): OrchestrationV2AppThread => {
    const threadId = ThreadId.make(id);
    return {
      id: threadId,
      projectId: ProjectId.make("project-1"),
      title: id,
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
      ...overrides,
    };
  };

  const makeLocalStatus = (refName: string, isDefaultRef: boolean): VcsStatusLocalResult => ({
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef,
    refName,
    hasWorkingTreeChanges: false,
    workingTree: {
      files: [],
      insertions: 0,
      deletions: 0,
    },
  });

  const checkpointCapturedEvent = (
    threadId: ThreadId,
    status: "ready" | "stale" = "ready",
  ): OrchestrationV2DomainEvent => ({
    type: "checkpoint.captured",
    id: EventId.make(`event:${threadId}:checkpoint`),
    threadId,
    occurredAt: NOW,
    payload: {
      id: CheckpointId.make(`checkpoint:${threadId}:1`),
      threadId,
      runId: null,
      scopeId: CheckpointScopeId.make(`scope:${threadId}:root`),
      nodeId: NodeId.make(`node:${threadId}:1`),
      parentCheckpointId: null,
      ordinalWithinScope: 1,
      appRunOrdinal: 1,
      ref: CheckpointRef.make("refs/t3/checkpoints/1"),
      status,
      files: [],
      capturedAt: NOW,
    },
  });

  const runCompletedEvent = (
    thread: OrchestrationV2AppThread,
    checkpointId: CheckpointId | null = null,
    overrides: Partial<OrchestrationV2Run> = {},
  ): OrchestrationV2DomainEvent => ({
    type: "run.updated",
    id: EventId.make(`event:${thread.id}:run:${checkpointId}`),
    threadId: thread.id,
    occurredAt: NOW,
    payload: {
      id: RunId.make("run-1"),
      threadId: thread.id,
      ordinal: 1,
      providerInstanceId: thread.providerInstanceId,
      modelSelection: thread.modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make("message-1"),
      rootNodeId: null,
      activeAttemptId: null,
      status: "completed",
      requestedAt: NOW,
      startedAt: NOW,
      completedAt: NOW,
      checkpointId,
      contextHandoffId: null,
      ...overrides,
    },
  });

  const scopeCreatedEvent = (
    scope: OrchestrationV2CheckpointScope,
  ): OrchestrationV2DomainEvent => ({
    type: "checkpoint-scope.created",
    id: EventId.make(`event:scope:${scope.id}`),
    threadId: scope.threadId,
    occurredAt: NOW,
    payload: scope,
  });

  const acmeIdentity = {
    canonicalKey: "github.com/acme/project",
    locator: {
      source: "git-remote" as const,
      remoteName: "origin",
      remoteUrl: "git@github.com:acme/project.git",
    },
    provider: SourceControlProviderKind.make("github"),
    owner: "acme",
    name: "project",
  };

  interface HarnessOptions {
    readonly projects?: ReadonlyArray<OrchestrationProjectShell>;
    readonly threads?: ReadonlyArray<OrchestrationV2AppThread>;
    readonly checkpointScopes?: ReadonlyArray<OrchestrationV2CheckpointScope>;
    readonly domainEvents?: Stream.Stream<OrchestrationV2DomainEvent>;
    readonly gitManager?: Partial<GitManager.GitManager["Service"]>;
    readonly pullRequestService?: Partial<PullRequestService.PullRequestService["Service"]>;
    readonly resolveRepositoryIdentity?: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]["resolve"];
    readonly backgroundPolicy?: Partial<BackgroundPolicy.BackgroundPolicy["Service"]>;
    readonly gitVcsDriver?: Partial<GitVcsDriver.GitVcsDriver["Service"]>;
    readonly fileSystem?: Parameters<typeof FileSystem.layerNoop>[0];
    readonly activation?: Effect.Effect<void>;
    readonly beforePullRequestSnapshot?: Effect.Effect<void, never, SqlClient.SqlClient>;
    readonly onPullRequestSnapshot?: (
      snapshot: Effect.Success<
        ReturnType<Orchestrator.OrchestratorV2Shape["getPullRequestSnapshot"]>
      >,
    ) => Effect.Effect<void>;
    readonly forwardDispatch?: boolean;
    readonly onDispatch?: (command: OrchestrationV2ServerCommand) => void;
    readonly awaitRunFinalization?: Orchestrator.OrchestratorV2Shape["awaitRunFinalization"];
    readonly getPullRequestSnapshot?: Orchestrator.OrchestratorV2Shape["getPullRequestSnapshot"];
    readonly getThreadShell?: ProjectionStore.ProjectionStoreV2Shape["getThreadShell"];
  }

  const makeHarnessLayer = (options: HarnessOptions) => {
    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "thread-pull-request-service" },
      ProviderAdapterRegistry.layerFromAdapters([]),
    ).pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(databaseLayer));

    const projectStoreLayer = ProjectStore.layer.pipe(Layer.provide(databaseLayer));

    const seedData = Layer.effectDiscard(
      Effect.gen(function* () {
        const projectStore = yield* ProjectStore.ProjectStoreV2;
        for (const project of options.projects ?? []) {
          yield* projectStore.apply({
            sequence: 0,
            eventId: EventId.make(`seed:project:${project.id}`),
            aggregateKind: "project",
            aggregateId: project.id,
            occurredAt: project.createdAt,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            payload: {
              projectId: project.id,
              title: project.title,
              workspaceRoot: project.workspaceRoot,
              defaultModelSelection: project.defaultModelSelection,
              ...(project.defaultThreadEnvMode === undefined
                ? {}
                : { defaultThreadEnvMode: project.defaultThreadEnvMode }),
              ...(project.faviconPath === undefined ? {} : { faviconPath: project.faviconPath }),
              ...(project.projectIcon === undefined ? {} : { projectIcon: project.projectIcon }),
              scripts: project.scripts,
              ...(project.trackedFolders === undefined
                ? {}
                : { trackedFolders: project.trackedFolders }),
              createdAt: project.createdAt,
              updatedAt: project.updatedAt,
            },
          });
        }
        const eventSink = yield* EventSink.EventSinkV2;
        for (const thread of options.threads ?? []) {
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`seed:thread:${thread.id}`),
                type: "thread.created",
                threadId: thread.id,
                occurredAt: thread.createdAt,
                payload: thread,
              },
            ],
          });
        }
        for (const scope of options.checkpointScopes ?? []) {
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`seed:scope:${scope.id}`),
                type: "checkpoint-scope.created",
                threadId: scope.threadId,
                occurredAt: scope.createdAt,
                payload: scope,
              },
            ],
          });
        }
      }),
    ).pipe(Layer.provide(Layer.mergeAll(projectStoreLayer, baseRuntime)));

    const decoratedOrchestrator = Layer.effect(
      Orchestrator.OrchestratorV2,
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sql = yield* SqlClient.SqlClient;
        return Orchestrator.OrchestratorV2.of({
          ...orchestrator,
          streamDomainEvents: options.domainEvents ?? Stream.never,
          ...(options.awaitRunFinalization === undefined
            ? {}
            : { awaitRunFinalization: options.awaitRunFinalization }),
          getPullRequestSnapshot: (snapshotOptions) =>
            Effect.gen(function* () {
              if (options.getPullRequestSnapshot !== undefined) {
                return yield* options.getPullRequestSnapshot(snapshotOptions);
              }
              if (options.beforePullRequestSnapshot !== undefined) {
                yield* options.beforePullRequestSnapshot.pipe(
                  Effect.provideService(SqlClient.SqlClient, sql),
                );
              }
              const snapshot = yield* orchestrator.getPullRequestSnapshot(snapshotOptions);
              if (options.onPullRequestSnapshot !== undefined) {
                yield* options.onPullRequestSnapshot(snapshot);
              }
              return snapshot;
            }),
          dispatch: (command) => {
            options.onDispatch?.(command as OrchestrationV2ServerCommand);
            if (options.forwardDispatch === false) {
              return Effect.succeed({ sequence: 2, storedEvents: [] });
            }
            return orchestrator.dispatch(command);
          },
        });
      }),
    ).pipe(Layer.provide(Layer.mergeAll(baseRuntime, databaseLayer)));

    const decoratedProjectionStore =
      options.getThreadShell === undefined
        ? Layer.empty
        : Layer.effect(
            ProjectionStore.ProjectionStoreV2,
            Effect.gen(function* () {
              const store = yield* ProjectionStore.ProjectionStoreV2;
              return ProjectionStore.ProjectionStoreV2.of({
                ...store,
                getThreadShell: options.getThreadShell!,
              });
            }),
          ).pipe(Layer.provide(baseRuntime));

    return Layer.mergeAll(
      seedData,
      projectStoreLayer,
      decoratedProjectionStore,
      decoratedOrchestrator,
      gitManagerTestLayer(options.gitManager),
      pullRequestServiceTestLayer(options.pullRequestService),
      repositoryIdentityResolverTestLayer(options.resolveRepositoryIdentity),
      backgroundPolicyTestLayer(options.backgroundPolicy),
      options.gitVcsDriver === undefined
        ? Layer.empty
        : Layer.succeed(
            GitVcsDriver.GitVcsDriver,
            options.gitVcsDriver as GitVcsDriver.GitVcsDriver["Service"],
          ),
      Layer.succeed(ServerActivation.ServerActivation, options.activation ?? Effect.void),
      Layer.succeed(SecureRandom.SecureRandom, testCrypto),
      FileSystem.layerNoop(options.fileSystem ?? {}),
      Path.layer,
    );
  };

  it.effect("does not sweep branch pull requests while no client is connected", () =>
    Effect.gen(function* () {
      // Polling active branches without a connected client wastes GitHub requests.
      const thread = makeThread("idle-branch-thread", { branch: "feature/idle" });
      const project = defaultProject({ id: thread.projectId });
      const activation = yield* Deferred.make<void>();
      const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const turnLookup = yield* Deferred.make<void>();
      const lookups: Array<{ readonly refresh: boolean; readonly background: boolean }> = [];
      const dependencies = makeHarnessLayer({
        projects: [project],
        threads: [thread],
        domainEvents: Stream.fromQueue(domainEvents),
        gitManager: {
          branchPullRequest: (_input, options) =>
            Effect.gen(function* () {
              const refresh = options?.refresh ?? false;
              const background = yield* VcsProcess.Background;
              lookups.push({ refresh, background });
              if (refresh) yield* Deferred.succeed(turnLookup, undefined);
              return null;
            }),
        },
        resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
        // No client holds an activity lease.
        backgroundPolicy: {
          shouldRunScopeWork: () => Effect.succeed(false),
          shouldRunOpportunisticWork: Effect.succeed(false),
        },
        activation: Deferred.await(activation),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadPullRequestService.make;
        yield* service.start();
        yield* Deferred.succeed(activation, undefined);

        // A finished turn still discovers the pull request for its branch.
        yield* Queue.offer(domainEvents, runCompletedEvent(thread));
        yield* Deferred.await(turnLookup);
        yield* service.drain;
        const lookupsBeforeIdle = lookups.length;

        yield* TestClock.adjust("10 minutes");
        yield* service.drain;

        expect(lookups.length).toBeGreaterThan(0);
        expect(lookups.every((lookup) => lookup.background)).toBe(true);
        expect(lookups.slice(lookupsBeforeIdle)).toEqual([]);
      }).pipe(Effect.provide(dependencies));
    }),
  );

  it.effect.each([
    {
      name: "looks up a finished turn's branch once when its checkpoint lands later",
      settlesFirst: true,
      requestedAt: NOW,
    },
    // A run left waiting by an older server settles in the commit that captures its checkpoint.
    {
      name: "looks up the branch of a run first settled by its checkpoint",
      settlesFirst: false,
      requestedAt: DateTime.subtract(NOW, { hours: 1 }),
    },
  ])("$name", ({ settlesFirst, requestedAt }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
      const thread = makeThread("finished-turn-thread", { branch: "feature/finished" });
      const project = defaultProject({ id: thread.projectId });
      const completionHandled = yield* Deferred.make<void>();
      const captureCheckpoint = yield* Deferred.make<void>();
      const captureHandled = yield* Deferred.make<void>();
      const refreshedBranches: Array<string> = [];
      const dependencies = makeHarnessLayer({
        projects: [project],
        threads: [thread],
        // Normally the run completes in its own commit and checkpoint capture commits afterwards.
        domainEvents: Stream.fromIterable(settlesFirst ? [runCompletedEvent(thread)] : []).pipe(
          Stream.concat(
            Stream.fromEffectDrain(
              Deferred.succeed(completionHandled, undefined).pipe(
                Effect.andThen(Deferred.await(captureCheckpoint)),
              ),
            ),
          ),
          Stream.concat(
            Stream.make(
              scopeCreatedEvent({
                id: CheckpointScopeId.make("scope-api"),
                threadId: thread.id,
                runId: null,
                nodeId: NodeId.make("node-api"),
                parentScopeId: null,
                providerThreadId: null,
                kind: "manual",
                ordinalWithinParent: 1,
                advancesAppRunCount: false,
                cwd: "/worktrees/task/api",
                repositoryPath: "/workspace/project/api",
                createdAt: NOW,
              }),
              checkpointCapturedEvent(thread.id),
              runCompletedEvent(thread, CheckpointId.make(`checkpoint:${thread.id}:1`), {
                requestedAt,
              }),
            ),
          ),
          Stream.concat(Stream.fromEffectDrain(Deferred.succeed(captureHandled, undefined))),
          Stream.concat(Stream.never),
        ),
        gitManager: {
          branchPullRequest: (input, options) =>
            Effect.sync(() => {
              if (options?.refresh) refreshedBranches.push(input.branch);
              return null;
            }),
        },
        resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadPullRequestService.make;
        yield* service.start();
        yield* Deferred.await(completionHandled);
        yield* service.drain;
        yield* Deferred.succeed(captureCheckpoint, undefined);
        yield* Deferred.await(captureHandled);
        yield* service.drain;
      }).pipe(Effect.provide(dependencies));

      expect(refreshedBranches).toEqual(["feature/finished"]);
    }),
  );

  it.effect("asks the host again after a rollback", () =>
    Effect.gen(function* () {
      const thread = makeThread("rolled-back-thread", { branch: "feature/rolled-back" });
      const project = defaultProject({ id: thread.projectId });
      const handled = yield* Deferred.make<void>();
      const refreshedBranches: Array<string> = [];
      const dependencies = makeHarnessLayer({
        projects: [project],
        threads: [thread],
        domainEvents: Stream.make(
          checkpointCapturedEvent(thread.id, "stale"),
          runCompletedEvent(thread, CheckpointId.make(`checkpoint:${thread.id}:1`), {
            status: "rolled_back",
          }),
        ).pipe(
          Stream.concat(Stream.fromEffectDrain(Deferred.succeed(handled, undefined))),
          Stream.concat(Stream.never),
        ),
        gitManager: {
          branchPullRequest: (input, options) =>
            Effect.sync(() => {
              if (options?.refresh) refreshedBranches.push(input.branch);
              return null;
            }),
        },
        resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadPullRequestService.make;
        yield* service.start();
        yield* Deferred.await(handled);
        yield* service.drain;
      }).pipe(Effect.provide(dependencies));

      expect(refreshedBranches).toEqual(["feature/rolled-back"]);
    }),
  );

  it.effect("refreshes linked-thread readers at most every 10s while activity reorders them", () =>
    Effect.gen(function* () {
      const link = {
        host: "github.com",
        repository: "acme/web",
        number: 7,
        url: "https://github.com/acme/web/pull/7",
        source: "agent" as const,
        linkedAt: "2026-09-20T00:00:00.000Z",
        snapshot: null,
        stack: null,
      };
      const linked = (id: string): OrchestrationV2DomainEvent => {
        const thread = makeThread(id, { pullRequests: [link] });
        return {
          type: "thread.pull-request-synced",
          id: EventId.make(`event:linked:${id}`),
          threadId: thread.id,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: NOW,
          payload: thread,
        };
      };
      const activity = (id: string, second: number): OrchestrationV2DomainEvent => {
        const occurredAt = DateTime.makeUnsafe(
          `2026-09-20T00:00:${String(second).padStart(2, "0")}Z`,
        );
        const threadId = ThreadId.make(id);
        return {
          type: "message.updated",
          id: EventId.make(`event:activity:${id}:${second}`),
          threadId,
          occurredAt,
          payload: {
            createdBy: "agent",
            creationSource: "provider",
            id: MessageId.make(`msg:${id}:${second}`),
            threadId,
            runId: null,
            nodeId: null,
            role: "assistant",
            text: "update",
            attachments: [],
            streaming: false,
            createdAt: occurredAt,
            updatedAt: occurredAt,
          },
        };
      };
      const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const notified = yield* Queue.unbounded<void>();
      const dependencies = makeHarnessLayer({
        domainEvents: Stream.fromQueue(domainEvents),
        pullRequestService: {
          notifyLinkedThreadsChanged: Queue.offer(notified, undefined).pipe(Effect.asVoid),
        },
        backgroundPolicy: {
          shouldRunOpportunisticWork: Effect.succeed(false),
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadPullRequestService.make;
        yield* service.start();

        yield* Queue.offerAll(domainEvents, [linked("a"), linked("b"), activity("a", 1)]);
        yield* Queue.takeN(notified, 3);
        // Two turns on threads linked to one pull request swap its top thread on every event.
        yield* Queue.offerAll(
          domainEvents,
          Array.from({ length: 20 }, (_, index) => activity(index % 2 ? "a" : "b", index + 2)),
        );
        // A link change still refreshes at once, and marks the burst as processed.
        yield* Queue.offer(domainEvents, linked("c"));
        yield* Queue.take(notified);
        expect(yield* Queue.size(notified)).toBe(0);

        yield* TestClock.adjust("10 seconds");
        yield* Queue.take(notified);
        yield* TestClock.adjust("10 seconds");
        expect(yield* Queue.size(notified)).toBe(0);
      }).pipe(Effect.provide(dependencies));
    }),
  );

  it.effect.each([
    {
      worktree: "a linked worktree",
      existingPaths: ["/workspace/worktree", "/workspace/worktree/.git"],
      cwd: "/workspace/worktree",
    },
    {
      worktree: "a missing folder",
      existingPaths: [],
      cwd: "/workspace/project",
    },
  ] as const)("looks up a branch whose worktree is $worktree in $cwd", ({ existingPaths, cwd }) =>
    Effect.gen(function* () {
      const thread = makeThread("worktree-thread", {
        settledOverride: "settled",
        settledAt: NOW,
        branch: "feature/worktree",
        worktreePath: "/workspace/worktree",
      });
      const project = defaultProject({ id: thread.projectId });
      const activation = yield* Deferred.make<void>();
      const sweepStarted = yield* Deferred.make<void>();
      const lookupCwds: Array<string> = [];
      const dependencies = makeHarnessLayer({
        projects: [project],
        threads: [thread],
        onPullRequestSnapshot: () => Deferred.succeed(sweepStarted, undefined).pipe(Effect.asVoid),
        gitManager: {
          branchPullRequest: (input) =>
            Effect.sync(() => {
              lookupCwds.push(input.cwd);
              return null;
            }),
        },
        resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
        activation: Deferred.await(activation),
        fileSystem: {
          exists: (path) => Effect.succeed(existingPaths.some((entry) => entry === path)),
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadPullRequestService.make;
        yield* service.start();
        yield* Deferred.succeed(activation, undefined);
        yield* Deferred.await(sweepStarted);
        yield* service.drain;
      }).pipe(Effect.provide(dependencies));

      expect(lookupCwds).toEqual([cwd]);
    }),
  );

  it.effect.each([
    // The repositories are the project's own checkouts, each on whatever branch it is on.
    { name: "in the project folder", checkouts: "/workspace/wrapper", branch: null },
    // The repositories are the thread's worktrees; `web` stands for a checkout off its branch.
    { name: "in a task folder", checkouts: "/worktrees/wrapper/task", branch: "feature/api" },
  ])(
    "links the open pull request of each tracked repository a thread $name changed",
    ({ checkouts, branch }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const thread = makeThread("repositories-thread", {
            branch,
            worktreePath: branch === null ? null : checkouts,
          });
          const project = defaultProject({
            id: thread.projectId,
            title: "Wrapper",
            workspaceRoot: "/workspace/wrapper",
            trackedFolders: ["api", "web", "docs"].map((name) => ({
              name,
              path: `/workspace/wrapper/${name}`,
            })),
          });
          // The thread changed api and web, and a folder the project no longer tracks.
          const checkpointScopes: ReadonlyArray<OrchestrationV2CheckpointScope> = [
            "api",
            "web",
            "removed",
          ].map((name, index) => ({
            id: CheckpointScopeId.make(`scope-${name}`),
            threadId: thread.id,
            runId: null,
            nodeId: NodeId.make(`node-${name}`),
            parentScopeId: null,
            providerThreadId: null,
            kind: "manual",
            ordinalWithinParent: index,
            advancesAppRunCount: false,
            cwd: `${checkouts}/${name}`,
            repositoryPath: `/workspace/wrapper/${name}`,
            createdAt: NOW,
          }));
          const activation = yield* Deferred.make<void>();
          const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
          const lookedUp = yield* Queue.unbounded<void>();
          const lookups: Array<{ readonly cwd: string; readonly branch: string }> = [];
          const dispatched: Array<OrchestrationV2ServerCommand> = [];
          const linkSpans: Array<Tracer.NativeSpan> = [];
          const linkTracer = Tracer.make({
            span(options) {
              const span = new Tracer.NativeSpan(options);
              if (span.name === "ThreadPullRequestServiceV2.linkRepositoryPullRequests") {
                linkSpans.push(span);
              }
              return span;
            },
          });
          const dependencies = makeHarnessLayer({
            projects: [project],
            threads: [thread],
            checkpointScopes,
            domainEvents: Stream.fromQueue(domainEvents),
            onDispatch: (command) => {
              dispatched.push(command);
            },
            gitManager: {
              localStatus: ({ cwd }) =>
                Effect.succeed(
                  makeLocalStatus(
                    cwd.endsWith("/api") ? "feature/api" : branch === null ? "main" : "other",
                    !cwd.endsWith("/api") && branch === null,
                  ),
                ),
              branchPullRequest: (input) =>
                Queue.offer(lookedUp, undefined).pipe(
                  Effect.map(() => {
                    lookups.push(input);
                    return {
                      number: 7,
                      title: "API change",
                      url: "https://github.com/Acme/API/pull/7",
                      baseRef: "main",
                      headRef: input.branch,
                      state: "open" as const,
                      repositoryKey: "github.com/acme/api",
                      updatedAt: null,
                    };
                  }),
                ),
            },
            backgroundPolicy: {
              shouldRunScopeWork: () => Effect.succeed(false),
              shouldRunOpportunisticWork: Effect.succeed(false),
            },
            activation: Deferred.await(activation),
          });
          yield* Effect.gen(function* () {
            const service = yield* ThreadPullRequestService.make;
            yield* service.start();
            yield* Deferred.succeed(activation, undefined);
            // The startup sweep asks no repository.
            yield* service.drain;
            expect(lookups).toEqual([]);

            // The first capture that finds a changed repository records its scope.
            yield* Queue.offer(domainEvents, scopeCreatedEvent(checkpointScopes[0]!));
            yield* Queue.take(lookedUp);
            yield* service.drain;

            // Only the repository on a branch of its own is asked, and nothing touches the
            // thread's own branch.
            expect(lookups).toEqual([{ cwd: `${checkouts}/api`, branch: "feature/api" }]);
            expect(dispatched).toMatchObject([
              {
                type: "thread.pull-request.link",
                threadId: thread.id,
                host: "github.com",
                repository: "acme/api",
                number: 7,
                source: "created",
              },
            ]);

            // The real Orchestrator persisted the link above, so a second turn does not re-link it.
            yield* Queue.offer(domainEvents, runCompletedEvent(thread));
            yield* Queue.take(lookedUp);
            yield* service.drain;
            expect(dispatched).toHaveLength(1);
          }).pipe(Effect.provide(dependencies), Effect.withTracer(linkTracer));
          expect(linkSpans.length).toBeGreaterThan(0);
          expect(linkSpans.every((span) => span.attributes.get("t3.trace.routine") === true)).toBe(
            true,
          );
        }),
      ),
  );

  it.effect.each([
    { state: "open", checkedOut: false },
    { state: "merged", checkedOut: false },
    { state: "merged", checkedOut: true },
  ] as const)(
    "associates a $state branch PR (checkedOut=$checkedOut) only with threads that predate its completion or saved it",
    ({ state, checkedOut }) =>
      Effect.gen(function* () {
        const reference = {
          projectId: ProjectId.make("project-1"),
          repository: "acme/project",
          number: 42,
          url: "https://github.com/acme/project/pull/42",
        };
        const terminalAt = "2026-09-19T00:00:00.000Z";
        const detected = {
          number: 42,
          url: reference.url,
          title: "Previous staging work",
          baseRef: "main",
          headRef: "staging",
          state,
          updatedAt: terminalAt,
          closedAt: null,
          mergedAt: state === "merged" ? terminalAt : null,
          repositoryKey: "github.com/acme/project",
        };
        const threads = [
          makeThread("older", { createdAt: DateTime.makeUnsafe("2026-09-18T00:00:00Z") }),
          makeThread("same-time", { createdAt: DateTime.makeUnsafe(terminalAt) }),
          makeThread("new"),
          makeThread("saved", { branchPullRequest: reference }),
          makeThread("explicit", { linkedPullRequest: reference }),
        ].map((thread) => ({ ...thread, branch: "staging" }));
        const project = defaultProject({ id: reference.projectId });
        const activation = yield* Deferred.make<void>();
        const sweepStarted = yield* Deferred.make<void>();
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const dependencies = makeHarnessLayer({
          projects: [project],
          threads,
          onPullRequestSnapshot: () =>
            Deferred.succeed(sweepStarted, undefined).pipe(Effect.asVoid),
          onDispatch: (command) => {
            commands.push(command);
          },
          gitManager: {
            branchPullRequest: () => Effect.succeed(detected),
            checkedOutPullRequest: () => Effect.succeed(checkedOut),
          },
          pullRequestService: {
            summary: () =>
              Effect.succeed({
                ...detected,
                ...reference,
                provider: SourceControlProviderKind.make("github"),
                baseBranch: detected.baseRef,
                headBranch: detected.headRef,
              }),
          },
          resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
          activation: Deferred.await(activation),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          yield* Deferred.await(sweepStarted);
          yield* service.drain;
        }).pipe(Effect.provide(dependencies));

        const sortedActual = commands
          .map((command) => {
            if (command.type !== "thread.pull-request.sync") throw new Error(command.type);
            expect(command).not.toHaveProperty("linkedPullRequest");
            return [command.threadId, command.branchPullRequest] as const;
          })
          .toSorted(([left], [right]) => left.localeCompare(right));
        const sortedExpected = (
          state === "open" || checkedOut
            ? ["older", "same-time", "new", "explicit"]
            : ["older", "same-time"]
        )
          .toSorted((left, right) => left.localeCompare(right))
          .map((id) => [id, reference] as const);

        expect(sortedActual).toEqual(sortedExpected);
      }),
  );

  it.effect.each([{ sameBranch: false }, { sameBranch: true }] as const)(
    "restores a merged automatic PR only for its own branch (sameBranch=$sameBranch)",
    ({ sameBranch }) =>
      Effect.gen(function* () {
        const savedReference = {
          projectId: ProjectId.make("project-1"),
          repository: "acme/project",
          number: 42,
          url: "https://github.com/acme/project/pull/42",
        };
        const thread = makeThread("branch-pr-thread", {
          branch: "main",
          branchPullRequest: savedReference,
          linkedPullRequest: savedReference,
        });
        const project = defaultProject({ id: thread.projectId });
        const activation = yield* Deferred.make<void>();
        const sweepStarted = yield* Deferred.make<void>();
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const snapshotSpans: Array<Tracer.NativeSpan> = [];
        const snapshotTracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            if (span.name === "ProjectionStore.getPullRequestSnapshot") {
              snapshotSpans.push(span);
            }
            return span;
          },
        });
        let snapshotThread: unknown;
        let dropped = false;
        const dependencies = makeHarnessLayer({
          projects: [project],
          threads: [thread],
          beforePullRequestSnapshot: Effect.gen(function* () {
            if (dropped) return;
            dropped = true;
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO orchestration_events (
                sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, actor_kind, payload_json, metadata_json, application_event_version
              ) VALUES (7, 'pr-discovery', 'thread', ${thread.id}, 2, 'thread.created',
                '2026-09-20T00:00:00.000Z', 'system', '{}', '{}', 2)`;
            for (const table of [
              "orchestration_v2_projection_turn_items",
              "orchestration_v2_projection_messages",
              "orchestration_v2_projection_provider_threads",
              "orchestration_v2_projection_runs",
            ]) {
              yield* sql.unsafe(`DROP TABLE ${table}`);
            }
          }).pipe(Effect.orDie),
          onPullRequestSnapshot: (snapshot) => {
            snapshotThread = snapshot.threads[0];
            return Deferred.succeed(sweepStarted, undefined).pipe(Effect.asVoid);
          },
          // The projection tables above were intentionally dropped to prove snapshot isolation.
          forwardDispatch: false,
          onDispatch: (command) => {
            commands.push(command);
          },
          gitManager: {
            branchPullRequest: () => Effect.succeed(null),
          },
          pullRequestService: {
            summary: () =>
              Effect.succeed({
                ...savedReference,
                provider: SourceControlProviderKind.make("github"),
                title: "Previous branch work",
                state: "merged",
                headBranch: sameBranch ? "main" : "feature/previous-work",
                baseBranch: "release",
                updatedAt: "2026-09-19T00:00:00.000Z",
              }),
          },
          resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
          activation: Deferred.await(activation),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          yield* Deferred.await(sweepStarted);
          yield* service.drain;
        }).pipe(Effect.provide(dependencies), Effect.withTracer(snapshotTracer));

        expect(snapshotSpans[0]?.attributes.get("t3.trace.routine")).toBe(true);
        expect(snapshotThread).toHaveProperty("createdAt", NOW);
        if (sameBranch) {
          expect(commands).toEqual([]);
        } else {
          expect(commands).toHaveLength(1);
          expect(commands[0]).toMatchObject({
            type: "thread.pull-request.sync",
            threadId: thread.id,
            snapshotSequence: 7,
            expected: {
              workspaceRoot: project.workspaceRoot,
              branch: thread.branch,
              worktreePath: thread.worktreePath,
              linkedPullRequest: savedReference,
              branchPullRequest: savedReference,
            },
            branchPullRequest: null,
          });
          expect(commands[0]).not.toHaveProperty("linkedPullRequest");
        }
      }),
  );

  const mergedPullRequest43 = {
    number: 43,
    title: "Replacement work",
    url: "https://github.com/acme/project/pull/43",
    baseRef: "main",
    headRef: "feature/replaced",
    state: "merged" as const,
    repositoryKey: "github.com/acme/project",
    updatedAt: "2026-09-19T00:00:00.000Z",
    closedAt: null,
    mergedAt: "2026-09-19T00:00:00.000Z",
  };

  it.effect.each([
    { name: "reopened", fresh: { ...mergedPullRequest43, state: "open" as const }, writes: false },
    { name: "the same merged PR", fresh: mergedPullRequest43, writes: true },
  ])("saves a remembered merged PR only when fresh git state finds $name", ({ fresh, writes }) =>
    Effect.gen(function* () {
      const savedReference = {
        projectId: ProjectId.make("project-1"),
        repository: "acme/project",
        number: 42,
        url: "https://github.com/acme/project/pull/42",
      };
      const thread = makeThread("replaced-branch-thread", {
        createdAt: DateTime.makeUnsafe("2026-09-01T00:00:00.000Z"),
        branch: mergedPullRequest43.headRef,
        branchPullRequest: savedReference,
      });
      const project = defaultProject({ id: thread.projectId });
      const activation = yield* Deferred.make<void>();
      const sweeps = yield* Queue.unbounded<void>();
      const commands: Array<OrchestrationV2ServerCommand> = [];
      const dependencies = makeHarnessLayer({
        projects: [project],
        threads: [thread],
        onPullRequestSnapshot: () => Queue.offer(sweeps, undefined).pipe(Effect.asVoid),
        onDispatch: (command) => {
          commands.push(command);
        },
        // Only the fresh read disagrees with the remembered detection.
        gitManager: {
          branchPullRequest: (_input, options) =>
            Effect.succeed(options?.freshGitState === true ? fresh : mergedPullRequest43),
        },
        resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
        backgroundPolicy: {
          shouldRunOpportunisticWork: Effect.succeed(true),
        },
        activation: Deferred.await(activation),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadPullRequestService.make;
        yield* service.start();
        yield* Deferred.succeed(activation, undefined);
        yield* Queue.take(sweeps);
        yield* service.drain;
      }).pipe(Effect.provide(dependencies));

      expect(
        commands.map((command) =>
          command.type === "thread.pull-request.sync" ? command.branchPullRequest : command.type,
        ),
      ).toEqual(
        writes
          ? [
              {
                projectId: project.id,
                repository: "acme/project",
                number: 43,
                url: mergedPullRequest43.url,
              },
            ]
          : [],
      );
    }),
  );

  it.effect(
    "waits for run finalization before snapshotting branch pull requests on terminal run updates",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("finalizing-branch-thread");
        const runId = RunId.make("run:finalizing-branch");
        let currentBranch: string | null = "feature/before-detach";
        const project = defaultProject();
        const activation = yield* Deferred.make<void>();
        const finalizationWaitStarted = yield* Deferred.make<void>();
        const finalizationDone = yield* Deferred.make<void>();
        const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const awaitedRuns: Array<RunId> = [];
        const branchLookups: Array<string> = [];
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const dependencies = makeHarnessLayer({
          projects: [project],
          threads: [makeThread(threadId, { branch: currentBranch })],
          domainEvents: Stream.fromQueue(domainEvents),
          awaitRunFinalization: (id) =>
            Effect.gen(function* () {
              awaitedRuns.push(id);
              yield* Deferred.succeed(finalizationWaitStarted, undefined);
              yield* Deferred.await(finalizationDone);
            }),
          getPullRequestSnapshot: () =>
            Effect.succeed({
              schemaVersion: 2,
              snapshotSequence: 2,
              threads: [
                {
                  ...ProjectionStore.threadShellFromProjection(
                    ProjectionStore.emptyProjection({
                      type: "thread.created",
                      id: EventId.make(`seed:${threadId}:shell`),
                      threadId,
                      occurredAt: NOW,
                      payload: makeThread(threadId, { branch: currentBranch }),
                    }),
                  ),
                  branch: currentBranch,
                },
              ],
              archivedThreads: [],
            }),
          onDispatch: (command) => {
            commands.push(command);
          },
          gitManager: {
            branchPullRequest: ({ branch }) =>
              Effect.sync(() => {
                branchLookups.push(branch);
                return mergedPullRequest43;
              }),
          },
          resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
          backgroundPolicy: {
            shouldRunOpportunisticWork: Effect.succeed(false),
          },
          activation: Deferred.await(activation),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          yield* service.drain;

          yield* Queue.offer(domainEvents, {
            type: "run.updated",
            threadId,
            payload: { id: runId, status: "completed" },
          } as OrchestrationV2DomainEvent);
          yield* Deferred.await(finalizationWaitStarted);
          expect(branchLookups).toEqual([]);

          // Simulate RunCheckoutReconciler detaching HEAD before finalization completes.
          currentBranch = null;
          yield* Deferred.succeed(finalizationDone, undefined);
          yield* service.drain;
        }).pipe(Effect.provide(dependencies));

        expect(awaitedRuns).toEqual([runId]);
        expect(branchLookups).toEqual([]);
        expect(commands).toEqual([]);
      }),
  );

  it.effect(
    "skips stale thread.pull-request.sync dispatch when the thread changes during pull request discovery",
    () =>
      Effect.gen(function* () {
        const thread = makeThread("stale-during-discovery", {
          createdAt: DateTime.makeUnsafe("2026-09-01T00:00:00.000Z"),
          branch: mergedPullRequest43.headRef,
        });
        let persistedThread: OrchestrationV2ThreadShell = ProjectionStore.threadShellFromProjection(
          ProjectionStore.emptyProjection({
            type: "thread.created",
            id: EventId.make("seed:stale-during-discovery:shell"),
            threadId: thread.id,
            occurredAt: NOW,
            payload: thread,
          }),
        );
        const project = defaultProject();
        const activation = yield* Deferred.make<void>();
        const sweepStarted = yield* Deferred.make<void>();
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const dependencies = makeHarnessLayer({
          projects: [project],
          threads: [thread],
          onPullRequestSnapshot: () =>
            Deferred.succeed(sweepStarted, undefined).pipe(Effect.asVoid),
          getThreadShell: () => Effect.sync(() => persistedThread),
          onDispatch: (command) => {
            commands.push(command);
          },
          gitManager: {
            branchPullRequest: () =>
              Effect.sync(() => {
                // Simulate the thread detaching HEAD while GitHub discovery is in flight.
                persistedThread = { ...persistedThread, branch: null };
                return mergedPullRequest43;
              }),
          },
          resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
          backgroundPolicy: {
            shouldRunOpportunisticWork: Effect.succeed(true),
          },
          activation: Deferred.await(activation),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          yield* Deferred.await(sweepStarted);
          yield* service.drain;
        }).pipe(Effect.provide(dependencies));

        expect(commands).toEqual([]);
      }),
  );

  it.effect(
    "resolves each project once per synchronize sweep across multiple active branches",
    () =>
      Effect.gen(function* () {
        const project = defaultProject();
        const branches = [
          { id: "branch-one", branch: "feature/one", number: 101 },
          { id: "branch-two", branch: "feature/two", number: 102 },
          { id: "branch-three", branch: "feature/three", number: 103 },
        ];
        const threads = branches.map(({ id, branch }) => makeThread(id, { branch }));
        const prByBranch = new Map(
          branches.map(({ branch, number }) => [
            branch,
            {
              number,
              title: `PR for ${branch}`,
              url: `https://github.com/acme/project/pull/${number}`,
              baseRef: "main",
              headRef: branch,
              state: "open" as const,
              repositoryKey: "github.com/acme/project",
              updatedAt: "2026-09-20T00:00:00.000Z",
            },
          ]),
        );
        const activation = yield* Deferred.make<void>();
        const sweepStarted = yield* Deferred.make<void>();
        const resolveCalls: Array<{ readonly cwd: string; readonly refresh: boolean }> = [];
        const resolveProjectSpans: Array<Tracer.NativeSpan> = [];
        const resolveTracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            if (span.name === "ThreadPullRequestServiceV2.resolveProject") {
              resolveProjectSpans.push(span);
            }
            return span;
          },
        });
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const dependencies = makeHarnessLayer({
          projects: [project],
          threads,
          onPullRequestSnapshot: () =>
            Deferred.succeed(sweepStarted, undefined).pipe(Effect.asVoid),
          onDispatch: (command) => {
            commands.push(command);
          },
          gitManager: {
            branchPullRequest: ({ branch }) => Effect.succeed(prByBranch.get(branch) ?? null),
          },
          resolveRepositoryIdentity: (cwd, options) =>
            Effect.sync(() => {
              resolveCalls.push({ cwd, refresh: options?.refresh ?? false });
              return acmeIdentity;
            }),
          backgroundPolicy: {
            shouldRunOpportunisticWork: Effect.succeed(false),
          },
          activation: Deferred.await(activation),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          yield* Deferred.await(sweepStarted);
          yield* service.drain;
        }).pipe(Effect.provide(dependencies), Effect.withTracer(resolveTracer));

        expect(resolveProjectSpans).toHaveLength(1);
        expect(resolveCalls.filter((call) => !call.refresh)).toEqual([
          { cwd: project.workspaceRoot, refresh: false },
        ]);
        const synced = commands
          .map((command) => {
            if (command.type !== "thread.pull-request.sync") throw new Error(command.type);
            return [command.threadId, command.branchPullRequest?.number ?? null] as const;
          })
          .toSorted(([left], [right]) => left.localeCompare(right));
        expect(synced).toEqual([
          ["branch-one", 101],
          ["branch-three", 103],
          ["branch-two", 102],
        ]);
      }),
  );

  it.effect.each([
    {
      name: "historical PR predating the thread",
      detected: {
        number: 42,
        title: "Old merged work",
        url: "https://github.com/acme/project/pull/42",
        baseRef: "main",
        headRef: "feature/reused",
        state: "merged" as const,
        repositoryKey: "github.com/acme/project",
        updatedAt: "2026-09-19T00:00:00.000Z",
        closedAt: null,
        mergedAt: "2026-09-19T00:00:00.000Z",
      },
      expectedCheckedOutCalls: 1,
    },
    {
      name: "PR belonging to a different repository",
      detected: {
        number: 42,
        title: "Fork PR",
        url: "https://github.com/other/project/pull/42",
        baseRef: "main",
        headRef: "feature/reused",
        state: "open" as const,
        repositoryKey: "github.com/other/project",
        updatedAt: "2026-09-20T00:00:00.000Z",
        closedAt: null,
        mergedAt: null,
      },
      expectedCheckedOutCalls: 0,
    },
  ])(
    "paces scheduled rechecks when a branch only yields a $name",
    ({ detected, expectedCheckedOutCalls }) =>
      Effect.gen(function* () {
        const thread = makeThread("rejected-pr-thread", {
          createdAt: NOW,
          updatedAt: NOW,
          branch: detected.headRef,
        });
        const project = defaultProject({ id: thread.projectId });
        const activation = yield* Deferred.make<void>();
        const sweeps = yield* Queue.unbounded<void>();
        let branchLookups = 0;
        let checkedOutLookups = 0;
        const dependencies = makeHarnessLayer({
          projects: [project],
          threads: [thread],
          onPullRequestSnapshot: () => Queue.offer(sweeps, undefined).pipe(Effect.asVoid),
          gitManager: {
            branchPullRequest: () =>
              Effect.sync(() => {
                branchLookups += 1;
                return detected;
              }),
            checkedOutPullRequest: () =>
              Effect.sync(() => {
                checkedOutLookups += 1;
                return false;
              }),
          },
          resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
          backgroundPolicy: {
            shouldRunOpportunisticWork: Effect.succeed(true),
          },
          activation: Deferred.await(activation),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBe(1);
          expect(checkedOutLookups).toBe(expectedCheckedOutCalls);

          // Next 1-minute scheduled sweep must honor noPullRequestRechecks backoff instead of re-polling.
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBe(1);
          expect(checkedOutLookups).toBe(expectedCheckedOutCalls);
        }).pipe(Effect.provide(dependencies));
      }),
  );

  it.effect(
    "paces scheduled sweeps for linked terminal and steady open branch PRs while keeping turn events immediate",
    () =>
      Effect.gen(function* () {
        const mergedRef = {
          projectId: ProjectId.make("project-1"),
          repository: "acme/project",
          number: 42,
          url: "https://github.com/acme/project/pull/42",
        };
        const openRef = {
          projectId: ProjectId.make("project-1"),
          repository: "acme/project",
          number: 44,
          url: "https://github.com/acme/project/pull/44",
        };
        const mergedThread = makeThread("merged-linked-thread", {
          createdAt: DateTime.makeUnsafe("2026-09-01T00:00:00.000Z"),
          updatedAt: NOW,
          branch: "feature/merged",
          branchPullRequest: mergedRef,
        });
        const openThread = makeThread("open-linked-thread", {
          createdAt: DateTime.makeUnsafe("2026-09-01T00:00:00.000Z"),
          updatedAt: NOW,
          branch: "feature/open",
          branchPullRequest: openRef,
        });
        const project = defaultProject({ id: mergedRef.projectId });
        const activation = yield* Deferred.make<void>();
        const sweeps = yield* Queue.unbounded<void>();
        const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const lookupsByBranch = new Map<string, number>();
        let mergedBranchCurrent: GitManager.GitBranchPullRequest = {
          number: 42,
          title: "Merged work",
          url: mergedRef.url,
          baseRef: "main",
          headRef: "feature/merged",
          state: "merged",
          repositoryKey: "github.com/acme/project",
          updatedAt: "2026-09-19T00:00:00.000Z",
          closedAt: null,
          mergedAt: "2026-09-19T00:00:00.000Z",
        };
        const openBranchCurrent: GitManager.GitBranchPullRequest = {
          number: 44,
          title: "Open work",
          url: openRef.url,
          baseRef: "main",
          headRef: "feature/open",
          state: "open",
          repositoryKey: "github.com/acme/project",
          updatedAt: "2026-09-20T00:00:00.000Z",
          closedAt: null,
          mergedAt: null,
        };
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const dependencies = makeHarnessLayer({
          projects: [project],
          threads: [mergedThread, openThread],
          domainEvents: Stream.fromQueue(domainEvents),
          onPullRequestSnapshot: () => Queue.offer(sweeps, undefined).pipe(Effect.asVoid),
          onDispatch: (command) => {
            commands.push(command);
          },
          gitManager: {
            branchPullRequest: ({ branch }) =>
              Effect.sync(() => {
                lookupsByBranch.set(branch, (lookupsByBranch.get(branch) ?? 0) + 1);
                return branch === "feature/merged" ? mergedBranchCurrent : openBranchCurrent;
              }),
          },
          resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
          backgroundPolicy: {
            shouldRunOpportunisticWork: Effect.succeed(true),
          },
          activation: Deferred.await(activation),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(lookupsByBranch.get("feature/merged")).toBe(1);
          expect(lookupsByBranch.get("feature/open")).toBe(1);

          // Next 1-minute sweep skips the already-linked merged PR and the steady open PR.
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(lookupsByBranch.get("feature/merged")).toBe(1);
          expect(lookupsByBranch.get("feature/open")).toBe(1);

          // A turn completion on the merged-PR thread still refreshes immediately and unpaces if a new open PR appears.
          mergedBranchCurrent = {
            number: 45,
            title: "Follow-up PR",
            url: "https://github.com/acme/project/pull/45",
            baseRef: "main",
            headRef: "feature/merged",
            state: "open",
            repositoryKey: "github.com/acme/project",
            updatedAt: "2026-09-20T00:02:00.000Z",
            closedAt: null,
            mergedAt: null,
          };
          yield* Queue.offer(domainEvents, runCompletedEvent(mergedThread));
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(lookupsByBranch.get("feature/merged")).toBe(3);
          expect(commands).toContainEqual(
            expect.objectContaining({
              type: "thread.pull-request.sync",
              threadId: mergedThread.id,
              branchPullRequest: expect.objectContaining({ number: 45 }),
            }),
          );

          yield* TestClock.adjust("1 minute");
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(lookupsByBranch.get("feature/merged")).toBe(4);

          // The steady open PR backs off to its 5-minute recheck while the newer open PR stays paced.
          for (let minute = 0; minute < 3; minute++) {
            yield* TestClock.adjust("1 minute");
            yield* Queue.take(sweeps);
            yield* service.drain;
          }
          expect(lookupsByBranch.get("feature/open")).toBe(2);
          expect(lookupsByBranch.get("feature/merged")).toBe(4);
        }).pipe(Effect.provide(dependencies));
      }),
  );

  it.effect(
    "backs off steady open PR sweeps from 5m to 15m while rechecking immediately on thread changes",
    () =>
      Effect.gen(function* () {
        const startMs = DateTime.toEpochMillis(NOW);
        yield* TestClock.setTime(startMs);
        const openRef = {
          projectId: ProjectId.make("project-1"),
          repository: "acme/project",
          number: 44,
          url: "https://github.com/acme/project/pull/44",
        };
        const baseThread = makeThread("steady-open-thread", {
          createdAt: NOW,
          updatedAt: NOW,
          branch: "feature/steady",
          branchPullRequest: openRef,
        });
        const project = defaultProject({ id: openRef.projectId });
        const openDetection: GitManager.GitBranchPullRequest = {
          number: 44,
          title: "Steady work",
          url: openRef.url,
          baseRef: "main",
          headRef: "feature/steady",
          state: "open",
          repositoryKey: "github.com/acme/project",
          updatedAt: "2026-09-20T00:00:00.000Z",
          closedAt: null,
          mergedAt: null,
        };
        const mergedDetection: GitManager.GitBranchPullRequest = {
          ...openDetection,
          title: "Steady work merged",
          state: "merged",
          updatedAt: "2026-09-20T01:00:00.000Z",
          mergedAt: "2026-09-20T01:00:00.000Z",
        };
        const activation = yield* Deferred.make<void>();
        const sweeps = yield* Queue.unbounded<void>();
        const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        let currentThreads: ReadonlyArray<OrchestrationV2AppThread> = [baseThread];
        let detected = openDetection;
        let branchLookups = 0;
        let rewindToMs: number | null = null;
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const dependencies = makeHarnessLayer({
          projects: [project],
          threads: [baseThread],
          domainEvents: Stream.fromQueue(domainEvents),
          getPullRequestSnapshot: () =>
            Effect.gen(function* () {
              if (rewindToMs !== null) {
                const target = rewindToMs;
                rewindToMs = null;
                yield* TestClock.setTime(target);
              }
              yield* Queue.offer(sweeps, undefined);
              return { snapshotSequence: 1, threads: currentThreads };
            }),
          onDispatch: (command) => {
            commands.push(command);
          },
          gitManager: {
            branchPullRequest: () =>
              Effect.sync(() => {
                branchLookups += 1;
                return detected;
              }),
          },
          resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
          backgroundPolicy: {
            shouldRunOpportunisticWork: Effect.succeed(true),
          },
          activation: Deferred.await(activation),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          const takeSweep = Effect.gen(function* () {
            yield* Queue.take(sweeps);
            yield* service.drain;
          });
          const advanceSweeps = (count: number) =>
            Effect.gen(function* () {
              for (let index = 0; index < count; index++) {
                yield* TestClock.adjust("1 minute");
                yield* takeSweep;
              }
            });
          yield* takeSweep;
          expect(branchLookups).toBe(1);

          // Steady open PR sweeps back off 5m -> 10m -> 15m.
          yield* advanceSweeps(4);
          expect(branchLookups).toBe(1);
          yield* advanceSweeps(1);
          expect(branchLookups).toBe(2);
          yield* advanceSweeps(9);
          expect(branchLookups).toBe(2);
          yield* advanceSweeps(1);
          expect(branchLookups).toBe(3);
          yield* advanceSweeps(14);
          expect(branchLookups).toBe(3);
          yield* advanceSweeps(1);
          expect(branchLookups).toBe(4);
          yield* advanceSweeps(14);
          expect(branchLookups).toBe(4);
          yield* advanceSweeps(1);
          expect(branchLookups).toBe(5);

          yield* Queue.offer(domainEvents, runCompletedEvent(baseThread));
          yield* takeSweep;
          expect(branchLookups).toBe(6);

          const updatedThread = {
            ...baseThread,
            updatedAt: DateTime.add(NOW, { minutes: 46 }),
          };
          currentThreads = [updatedThread];
          yield* advanceSweeps(1);
          expect(branchLookups).toBe(7);

          const joinedThread = makeThread("steady-open-joined-thread", {
            createdAt: NOW,
            updatedAt: DateTime.add(NOW, { minutes: 47 }),
            branch: "feature/steady",
            branchPullRequest: openRef,
          });
          currentThreads = [updatedThread, joinedThread];
          yield* advanceSweeps(1);
          expect(branchLookups).toBe(8);
          currentThreads = [updatedThread];
          yield* advanceSweeps(1);
          expect(branchLookups).toBe(9);

          const linkedThread = { ...updatedThread, linkedPullRequest: openRef };
          currentThreads = [linkedThread];
          yield* advanceSweeps(1);
          expect(branchLookups).toBe(10);

          // A clock rollback forces one recheck, then the schedule resumes.
          rewindToMs = startMs + 40 * 60_000;
          yield* advanceSweeps(1);
          expect(branchLookups).toBe(11);
          yield* advanceSweeps(1);
          expect(branchLookups).toBe(11);

          // Switching open -> terminal drops the open record and terminal backoff takes over.
          detected = mergedDetection;
          yield* Queue.offer(
            domainEvents,
            runCompletedEvent(linkedThread, null, { id: RunId.make("run-2") }),
          );
          yield* takeSweep;
          expect(branchLookups).toBe(12);
          expect(commands).toEqual([]);

          yield* advanceSweeps(1);
          expect(branchLookups).toBe(12);
        }).pipe(Effect.provide(dependencies));
      }),
  );

  it.effect(
    "paces scheduled sweeps for mixed terminal-PR branch groups where newer threads drop the historical PR",
    () =>
      Effect.gen(function* () {
        const mergedRef = {
          projectId: ProjectId.make("project-1"),
          repository: "acme/project",
          number: 42,
          url: "https://github.com/acme/project/pull/42",
        };
        const olderThread = makeThread("mixed-older-thread", {
          createdAt: DateTime.makeUnsafe("2026-09-01T00:00:00.000Z"),
          updatedAt: NOW,
          branch: "feature/mixed",
          branchPullRequest: mergedRef,
        });
        const newerThread = makeThread("mixed-newer-thread", {
          createdAt: NOW,
          updatedAt: NOW,
          branch: "feature/mixed",
          branchPullRequest: null,
        });
        const joiningThread = makeThread("mixed-joining-thread", {
          createdAt: NOW,
          updatedAt: NOW,
          branch: "feature/mixed",
          branchPullRequest: null,
        });
        let activeThreads = [olderThread, newerThread];
        const project = defaultProject({ id: mergedRef.projectId });
        const activation = yield* Deferred.make<void>();
        const sweeps = yield* Queue.unbounded<void>();
        let branchLookups = 0;
        let checkedOutLookups = 0;
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const detected: GitManager.GitBranchPullRequest = {
          number: 42,
          title: "Merged work",
          url: mergedRef.url,
          baseRef: "main",
          headRef: "feature/mixed",
          state: "merged",
          repositoryKey: "github.com/acme/project",
          updatedAt: "2026-09-19T00:00:00.000Z",
          closedAt: null,
          mergedAt: "2026-09-19T00:00:00.000Z",
        };
        const dependencies = makeHarnessLayer({
          projects: [project],
          getPullRequestSnapshot: () =>
            Effect.sync(() => ({
              snapshotSequence: 1,
              threads: activeThreads,
            })).pipe(Effect.tap(() => Queue.offer(sweeps, undefined))),
          onDispatch: (command) => {
            commands.push(command);
          },
          gitManager: {
            branchPullRequest: () =>
              Effect.sync(() => {
                branchLookups += 1;
                return detected;
              }),
            checkedOutPullRequest: () =>
              Effect.sync(() => {
                checkedOutLookups += 1;
                return false;
              }),
          },
          resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
          backgroundPolicy: {
            shouldRunOpportunisticWork: Effect.succeed(true),
          },
          activation: Deferred.await(activation),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBe(1);
          expect(checkedOutLookups).toBe(1);
          expect(commands).toEqual([]);

          // Next 1-minute sweep honors backoff for the mixed linked/historical terminal group.
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBe(1);
          expect(checkedOutLookups).toBe(1);

          // Adding an unverified thread to the group forces one recheck, then backoff resumes.
          activeThreads = [olderThread, newerThread, joiningThread];
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBe(2);
          expect(checkedOutLookups).toBe(2);

          yield* TestClock.adjust("1 minute");
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBe(2);
          expect(checkedOutLookups).toBe(2);
        }).pipe(Effect.provide(dependencies));
      }),
  );

  it.effect(
    "skips redundant refresh lookups for delegated-completion and repeated terminal run.updated events",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
        const thread = makeThread("delegated-bookkeeping-thread", { branch: "feature/delegated" });
        const project = defaultProject({ id: thread.projectId });
        const run1 = RunId.make("run-1");
        const run2 = RunId.make("run-2");
        const preStartRun = RunId.make("run-pre-start");
        const checkpoint1 = CheckpointId.make(`checkpoint:${thread.id}:1`);
        const preStartCheckpoint = CheckpointId.make(`checkpoint:${thread.id}:0`);
        const delegatedCohort = {
          disposition: "open" as const,
          nextGeneration: 2,
          delivery: null,
        };
        const run1Handled = yield* Deferred.make<void>();
        const releaseBookkeeping = yield* Deferred.make<void>();
        const bookkeepingHandled = yield* Deferred.make<void>();
        const releaseRun2 = yield* Deferred.make<void>();
        const run2Handled = yield* Deferred.make<void>();
        const refreshedBranches: Array<string> = [];
        const dependencies = makeHarnessLayer({
          projects: [project],
          threads: [thread],
          domainEvents: Stream.make(runCompletedEvent(thread, null, { id: run1 })).pipe(
            Stream.concat(
              Stream.fromEffectDrain(
                Deferred.succeed(run1Handled, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseBookkeeping)),
                ),
              ),
            ),
            Stream.concat(
              Stream.make(
                runCompletedEvent(thread, null, { id: run1, delegatedCompletion: delegatedCohort }),
                runCompletedEvent(thread, checkpoint1, {
                  id: run1,
                  delegatedCompletion: delegatedCohort,
                }),
                runCompletedEvent(thread, preStartCheckpoint, {
                  id: preStartRun,
                  requestedAt: DateTime.subtract(NOW, { hours: 1 }),
                  delegatedCompletion: delegatedCohort,
                }),
              ),
            ),
            Stream.concat(
              Stream.fromEffectDrain(
                Deferred.succeed(bookkeepingHandled, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseRun2)),
                ),
              ),
            ),
            Stream.concat(Stream.make(runCompletedEvent(thread, null, { id: run2 }))),
            Stream.concat(Stream.fromEffectDrain(Deferred.succeed(run2Handled, undefined))),
            Stream.concat(Stream.never),
          ),
          gitManager: {
            branchPullRequest: (input, options) =>
              Effect.sync(() => {
                if (options?.refresh) refreshedBranches.push(input.branch);
                return null;
              }),
          },
          resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
          backgroundPolicy: {
            shouldRunOpportunisticWork: Effect.succeed(false),
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Deferred.await(run1Handled);
          yield* service.drain;
          expect(refreshedBranches).toEqual(["feature/delegated"]);

          yield* Deferred.succeed(releaseBookkeeping, undefined);
          yield* Deferred.await(bookkeepingHandled);
          yield* service.drain;
          expect(refreshedBranches).toEqual(["feature/delegated"]);

          yield* Deferred.succeed(releaseRun2, undefined);
          yield* Deferred.await(run2Handled);
          yield* service.drain;
          expect(refreshedBranches).toEqual(["feature/delegated", "feature/delegated"]);
        }).pipe(Effect.provide(dependencies));
      }),
  );

  it.effect(
    "skips branch lookups for non-checkout thread.metadata-updated events while honoring branch changes",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
        let currentThread = makeThread("metadata-thread", {
          branch: "feature/initial",
          title: "Initial title",
        });
        const project = defaultProject({ id: currentThread.projectId });
        const metadataEvent = (
          suffix: string,
          payload: OrchestrationV2AppThread,
        ): OrchestrationV2DomainEvent => ({
          type: "thread.metadata-updated",
          id: EventId.make(`event:${payload.id}:metadata:${suffix}`),
          threadId: payload.id,
          providerInstanceId: payload.providerInstanceId,
          occurredAt: NOW,
          payload,
        });
        const sweeps = yield* Queue.unbounded<void>();
        const releaseMetadata = yield* Deferred.make<void>();
        const nonCheckoutHandled = yield* Deferred.make<void>();
        const releaseBranchChange = yield* Deferred.make<void>();
        const branchChangeHandled = yield* Deferred.make<void>();
        const lookedUpBranches: Array<string> = [];
        const renamedThread = {
          ...currentThread,
          title: "Renamed title",
          lastVisitedAt: NOW,
        };
        const switchedBranchThread = {
          ...renamedThread,
          branch: "feature/switched",
        };
        const dependencies = makeHarnessLayer({
          projects: [project],
          threads: [currentThread],
          getPullRequestSnapshot: () =>
            Effect.sync(() => ({
              snapshotSequence: 1,
              threads: [currentThread],
              archivedThreads: [],
            })).pipe(Effect.tap(() => Queue.offer(sweeps, undefined))),
          domainEvents: Stream.fromEffectDrain(Deferred.await(releaseMetadata)).pipe(
            Stream.concat(Stream.make(metadataEvent("rename", renamedThread))),
            Stream.concat(
              Stream.fromEffectDrain(
                Deferred.succeed(nonCheckoutHandled, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseBranchChange)),
                ),
              ),
            ),
            Stream.concat(
              Stream.fromEffectDrain(
                Effect.sync(() => {
                  currentThread = switchedBranchThread;
                }),
              ),
            ),
            Stream.concat(Stream.make(metadataEvent("branch", switchedBranchThread))),
            Stream.concat(Stream.fromEffectDrain(Deferred.succeed(branchChangeHandled, undefined))),
            Stream.concat(Stream.never),
          ),
          gitManager: {
            branchPullRequest: (input) =>
              Effect.sync(() => {
                lookedUpBranches.push(input.branch);
                return null;
              }),
          },
          resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
          backgroundPolicy: {
            shouldRunOpportunisticWork: Effect.succeed(false),
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(lookedUpBranches).toEqual(["feature/initial"]);

          yield* Deferred.succeed(releaseMetadata, undefined);
          yield* Deferred.await(nonCheckoutHandled);
          yield* service.drain;
          expect(lookedUpBranches).toEqual(["feature/initial"]);

          yield* Deferred.succeed(releaseBranchChange, undefined);
          yield* Deferred.await(branchChangeHandled);
          yield* service.drain;
          expect(lookedUpBranches).toEqual(["feature/initial", "feature/switched"]);
        }).pipe(Effect.provide(dependencies));
      }),
  );

  it.effect(
    "skips local-only branch PR lookups on unchanged head fingerprints within turn and sweep negative-cache windows",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
        const thread = makeThread("no-pr-negative-cache-thread", { branch: "feature/no-pr" });
        const project = defaultProject({ id: thread.projectId });
        const sweeps = yield* Queue.unbounded<void>();
        const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        let branchLookups = 0;
        let localSha = "a".repeat(40);
        let opportunisticSweeps = false;
        const turnCompleted = (suffix: string) =>
          runCompletedEvent(thread, null, { id: RunId.make(`run-${suffix}`) });
        const refs = () => `refs/heads/feature/no-pr\0${localSha}\n`;
        const dependencies = makeHarnessLayer({
          projects: [project],
          threads: [thread],
          domainEvents: Stream.fromQueue(domainEvents),
          onPullRequestSnapshot: () => Queue.offer(sweeps, undefined).pipe(Effect.asVoid),
          gitManager: {
            branchPullRequest: () =>
              Effect.sync(() => {
                branchLookups += 1;
                return null;
              }),
          },
          gitVcsDriver: {
            execute: (input) =>
              Effect.succeed({
                exitCode: 0 as never,
                stdout:
                  input.args[0] === "remote"
                    ? "origin\n"
                    : input.args[0] === "for-each-ref"
                      ? refs()
                      : "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
          },
          resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
          backgroundPolicy: {
            shouldRunOpportunisticWork: Effect.sync(() => opportunisticSweeps),
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBe(1);

          yield* Queue.offer(domainEvents, turnCompleted("first"));
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBe(1);

          yield* TestClock.adjust("14 minutes");
          yield* Queue.offer(domainEvents, turnCompleted("at-14m"));
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBe(1);

          yield* TestClock.adjust("1 minute");
          yield* Queue.offer(domainEvents, turnCompleted("at-15m"));
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBe(2);

          yield* TestClock.adjust("30 minutes");
          opportunisticSweeps = true;
          yield* TestClock.adjust("1 minute");
          opportunisticSweeps = false;
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBe(2);
        }).pipe(Effect.provide(dependencies));
      }),
  );

  it.effect(
    "refreshes a pushed branch's PR lookup after a turn even when its head fingerprint is unchanged",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
        const thread = makeThread("pushed-branch-pr-thread", {
          branch: "feature/pushed-pr",
        });
        const project = defaultProject({ id: thread.projectId });
        const sweeps = yield* Queue.unbounded<void>();
        const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const commands: Array<OrchestrationV2ServerCommand> = [];
        let branchLookups = 0;
        let prAvailable = false;
        const detected = {
          number: 7,
          url: "https://github.com/acme/project/pull/7",
          title: "Opened via gh",
          baseRef: "main",
          headRef: "feature/pushed-pr",
          state: "open" as const,
          updatedAt: "2026-09-20T00:00:00.000Z",
          closedAt: null,
          mergedAt: null,
          repositoryKey: "github.com/acme/project",
        };
        const refs = () =>
          `refs/heads/feature/pushed-pr\0${"a".repeat(40)}\nrefs/remotes/origin/feature/pushed-pr\0${"b".repeat(40)}\n`;
        const dependencies = makeHarnessLayer({
          projects: [project],
          threads: [thread],
          domainEvents: Stream.fromQueue(domainEvents),
          onPullRequestSnapshot: () => Queue.offer(sweeps, undefined).pipe(Effect.asVoid),
          onDispatch: (command) => {
            commands.push(command);
          },
          gitManager: {
            branchPullRequest: () =>
              Effect.sync(() => {
                branchLookups += 1;
                return prAvailable ? detected : null;
              }),
          },
          gitVcsDriver: {
            execute: (input) =>
              Effect.succeed({
                exitCode: 0 as never,
                stdout:
                  input.args[0] === "remote"
                    ? "origin\n"
                    : input.args[0] === "for-each-ref"
                      ? refs()
                      : "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
          },
          resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
          backgroundPolicy: {
            shouldRunOpportunisticWork: Effect.succeed(false),
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBe(1);

          prAvailable = true;
          yield* Queue.offer(
            domainEvents,
            runCompletedEvent(thread, null, { id: RunId.make("run-pushed-pr") }),
          );
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBeGreaterThan(1);
          expect(commands).toContainEqual(
            expect.objectContaining({
              type: "thread.pull-request.sync",
              threadId: thread.id,
              branchPullRequest: expect.objectContaining({
                number: 7,
                url: detected.url,
              }),
            }),
          );
        }).pipe(Effect.provide(dependencies));
      }),
  );

  it.effect(
    "scheduled sweeps keep the 60-minute unchanged-head negative cache for pushed branches",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
        const thread = makeThread("sweep-no-pr-thread", { branch: "feature/sweep-no-pr" });
        const project = defaultProject({ id: thread.projectId });
        const sweeps = yield* Queue.unbounded<void>();
        let branchLookups = 0;
        let opportunisticSweeps = false;
        const refs = () =>
          `refs/heads/feature/sweep-no-pr\0${"a".repeat(40)}\nrefs/remotes/origin/feature/sweep-no-pr\0${"b".repeat(40)}\n`;
        const dependencies = makeHarnessLayer({
          projects: [project],
          threads: [thread],
          domainEvents: Stream.never,
          onPullRequestSnapshot: () => Queue.offer(sweeps, undefined).pipe(Effect.asVoid),
          gitManager: {
            branchPullRequest: () =>
              Effect.sync(() => {
                branchLookups += 1;
                return null;
              }),
          },
          gitVcsDriver: {
            execute: (input) =>
              Effect.succeed({
                exitCode: 0 as never,
                stdout:
                  input.args[0] === "remote"
                    ? "origin\n"
                    : input.args[0] === "for-each-ref"
                      ? refs()
                      : "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
          },
          resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
          backgroundPolicy: {
            shouldRunOpportunisticWork: Effect.sync(() => opportunisticSweeps),
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBe(1);

          yield* TestClock.adjust("30 minutes");
          opportunisticSweeps = true;
          yield* TestClock.adjust("1 minute");
          opportunisticSweeps = false;
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBe(1);

          yield* TestClock.adjust("29 minutes");
          opportunisticSweeps = true;
          yield* TestClock.adjust("1 minute");
          opportunisticSweeps = false;
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBe(2);
        }).pipe(Effect.provide(dependencies));
      }),
  );

  it.effect(
    "invalidates the no-PR negative cache when the local head or remote tracking ref moves",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
        const thread = makeThread("no-pr-moving-head-thread", { branch: "feature/moving" });
        const project = defaultProject({ id: thread.projectId });
        const sweeps = yield* Queue.unbounded<void>();
        const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        let branchLookups = 0;
        let localSha = "a".repeat(40);
        let remoteSha = "b".repeat(40);
        const threadCreated = (suffix: string): OrchestrationV2DomainEvent => ({
          type: "thread.created",
          id: EventId.make(`event:${thread.id}:created:${suffix}`),
          threadId: thread.id,
          occurredAt: NOW,
          payload: thread,
        });
        const refs = () =>
          `refs/heads/feature/moving\0${localSha}\nrefs/remotes/origin/feature/moving\0${remoteSha}\n`;
        const dependencies = makeHarnessLayer({
          projects: [project],
          threads: [thread],
          domainEvents: Stream.fromQueue(domainEvents),
          onPullRequestSnapshot: () => Queue.offer(sweeps, undefined).pipe(Effect.asVoid),
          gitManager: {
            branchPullRequest: () =>
              Effect.sync(() => {
                branchLookups += 1;
                return null;
              }),
          },
          gitVcsDriver: {
            execute: (input) =>
              Effect.succeed({
                exitCode: 0 as never,
                stdout:
                  input.args[0] === "remote"
                    ? "origin\n"
                    : input.args[0] === "for-each-ref"
                      ? refs()
                      : "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
          },
          resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
          backgroundPolicy: {
            shouldRunOpportunisticWork: Effect.succeed(false),
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBe(1);

          yield* Queue.offer(domainEvents, threadCreated("cached"));
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBe(1);

          localSha = "c".repeat(40);
          yield* Queue.offer(domainEvents, threadCreated("local-moved"));
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBe(2);

          remoteSha = "d".repeat(40);
          yield* Queue.offer(domainEvents, threadCreated("remote-moved"));
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBe(3);
        }).pipe(Effect.provide(dependencies));
      }),
  );

  it.effect(
    "detects a PR on a branch whose differently named upstream is not matched by the branch-name ref glob",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
        const branch = "review-local";
        const upstreamRef = "refs/remotes/origin/feature/foo";
        const thread = makeThread("differently-named-upstream-thread", { branch });
        const project = defaultProject({ id: thread.projectId });
        const sweeps = yield* Queue.unbounded<void>();
        const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const commands: Array<OrchestrationV2ServerCommand> = [];
        let branchLookups = 0;
        let prAvailable = false;
        const localSha = "a".repeat(40);
        const upstreamSha = "b".repeat(40);
        const detected = {
          number: 7,
          url: "https://github.com/acme/project/pull/7",
          title: "Opened via gh",
          baseRef: "main",
          headRef: "feature/foo",
          state: "open" as const,
          updatedAt: "2026-09-20T00:00:00.000Z",
          closedAt: null,
          mergedAt: null,
          repositoryKey: "github.com/acme/project",
        };
        const dependencies = makeHarnessLayer({
          projects: [project],
          threads: [thread],
          domainEvents: Stream.fromQueue(domainEvents),
          onPullRequestSnapshot: () => Queue.offer(sweeps, undefined).pipe(Effect.asVoid),
          onDispatch: (command) => {
            commands.push(command);
          },
          gitManager: {
            branchPullRequest: () =>
              Effect.sync(() => {
                branchLookups += 1;
                return prAvailable ? detected : null;
              }),
          },
          gitVcsDriver: {
            execute: (input) =>
              Effect.succeed({
                exitCode: 0 as never,
                stdout:
                  input.args[0] === "remote"
                    ? "origin\n"
                    : input.args[0] !== "for-each-ref"
                      ? ""
                      : input.args.includes(upstreamRef)
                        ? `${upstreamRef}\0${upstreamSha}\n`
                        : `refs/heads/${branch}\0${localSha}\0${upstreamRef}\n`,
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
          },
          resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
          backgroundPolicy: {
            shouldRunOpportunisticWork: Effect.succeed(false),
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBe(1);

          yield* Queue.offer(
            domainEvents,
            runCompletedEvent(thread, null, { id: RunId.make("run-turn-1") }),
          );
          yield* Queue.take(sweeps);
          yield* service.drain;

          prAvailable = true;
          yield* Queue.offer(
            domainEvents,
            runCompletedEvent(thread, null, { id: RunId.make("run-turn-2") }),
          );
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBeGreaterThan(1);
          expect(commands).toContainEqual(
            expect.objectContaining({
              type: "thread.pull-request.sync",
              threadId: thread.id,
              branchPullRequest: expect.objectContaining({
                number: 7,
                url: detected.url,
              }),
            }),
          );
        }).pipe(Effect.provide(dependencies));
      }),
  );

  it.effect(
    "refreshes a cached no-PR branch lookup when its fingerprint moves on a non-refresh event",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
        const branch = "feature/fingerprint-refresh";
        const thread = makeThread("fingerprint-refresh-thread", { branch });
        const project = defaultProject({ id: thread.projectId });
        const sweeps = yield* Queue.unbounded<void>();
        const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const refreshOptions: Array<{ readonly refresh?: boolean } | undefined> = [];
        let localSha = "a".repeat(40);
        let prAvailable = false;
        const detected = {
          number: 8,
          url: "https://github.com/acme/project/pull/8",
          title: "Opened via gh",
          baseRef: "main",
          headRef: branch,
          state: "open" as const,
          updatedAt: "2026-09-20T00:00:00.000Z",
          closedAt: null,
          mergedAt: null,
          repositoryKey: "github.com/acme/project",
        };
        const threadCreated = (suffix: string): OrchestrationV2DomainEvent => ({
          type: "thread.created",
          id: EventId.make(`event:${thread.id}:created:${suffix}`),
          threadId: thread.id,
          occurredAt: NOW,
          payload: thread,
        });
        const refs = () => `refs/heads/${branch}\0${localSha}\n`;
        const dependencies = makeHarnessLayer({
          projects: [project],
          threads: [thread],
          domainEvents: Stream.fromQueue(domainEvents),
          onPullRequestSnapshot: () => Queue.offer(sweeps, undefined).pipe(Effect.asVoid),
          onDispatch: (command) => {
            commands.push(command);
          },
          gitManager: {
            branchPullRequest: (_input, options) =>
              Effect.sync(() => {
                refreshOptions.push(options);
                return prAvailable ? detected : null;
              }),
          },
          gitVcsDriver: {
            execute: (input) =>
              Effect.succeed({
                exitCode: 0 as never,
                stdout:
                  input.args[0] === "remote"
                    ? "origin\n"
                    : input.args[0] === "for-each-ref"
                      ? refs()
                      : "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
          },
          resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
          backgroundPolicy: {
            shouldRunOpportunisticWork: Effect.succeed(false),
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(refreshOptions).toHaveLength(1);
          expect(refreshOptions[0]).toEqual(
            expect.objectContaining({ refresh: false, confirmTerminal: false }),
          );

          localSha = "c".repeat(40);
          prAvailable = true;
          yield* Queue.offer(domainEvents, threadCreated("head-moved"));
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(refreshOptions.length).toBeGreaterThanOrEqual(2);
          expect(refreshOptions[1]).toEqual(
            expect.objectContaining({ refresh: true, confirmTerminal: false }),
          );
          expect(commands).toContainEqual(
            expect.objectContaining({
              type: "thread.pull-request.sync",
              threadId: thread.id,
              branchPullRequest: expect.objectContaining({
                number: 8,
                url: detected.url,
              }),
            }),
          );
        }).pipe(Effect.provide(dependencies));
      }),
  );

  it.effect.each(["upstream", "repository"] as const)(
    "invalidates the no-PR fingerprint cache when switching %s at unchanged SHAs",
    (change) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
        const branch = "feature/switch-upstream";
        const thread = makeThread("switch-upstream-thread", { branch });
        const project = defaultProject({ id: thread.projectId });
        const sweeps = yield* Queue.unbounded<void>();
        const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const refreshOptions: Array<
          { readonly refresh?: boolean; readonly freshGitState?: boolean } | undefined
        > = [];
        const sha = "a".repeat(40);
        let upstreamRef = `refs/remotes/origin/${branch}`;
        let identity =
          change === "repository"
            ? {
                ...acmeIdentity,
                canonicalKey: "github.com/old/project",
                owner: "old",
                locator: { ...acmeIdentity.locator, remoteUrl: "git@github.com:old/project.git" },
              }
            : acmeIdentity;
        let prAvailable = false;
        const detected = {
          number: 9,
          url: "https://github.com/acme/project/pull/9",
          title: "Fork PR",
          baseRef: "main",
          headRef: branch,
          state: "open" as const,
          updatedAt: "2026-09-20T00:00:00.000Z",
          closedAt: null,
          mergedAt: null,
          repositoryKey: "github.com/acme/project",
        };
        const threadUnarchived = (suffix: string): OrchestrationV2DomainEvent => ({
          type: "thread.unarchived",
          id: EventId.make(`event:${thread.id}:unarchived:${suffix}`),
          threadId: thread.id,
          occurredAt: NOW,
          payload: thread,
        });
        const refs = () =>
          [
            `refs/heads/${branch}\0${sha}\0${upstreamRef}`,
            `refs/remotes/origin/${branch}\0${sha}\0`,
            `refs/remotes/fork/${branch}\0${sha}\0`,
          ].join("\n") + "\n";
        const dependencies = makeHarnessLayer({
          projects: [project],
          threads: [thread],
          domainEvents: Stream.fromQueue(domainEvents),
          onPullRequestSnapshot: () => Queue.offer(sweeps, undefined).pipe(Effect.asVoid),
          onDispatch: (command) => {
            commands.push(command);
          },
          gitManager: {
            branchPullRequest: (_input, options) =>
              Effect.sync(() => {
                refreshOptions.push(options);
                return prAvailable ? detected : null;
              }),
          },
          gitVcsDriver: {
            execute: (input) =>
              Effect.succeed({
                exitCode: 0 as never,
                stdout:
                  input.args[0] === "remote"
                    ? "origin\nfork\n"
                    : input.args[0] === "for-each-ref"
                      ? refs()
                      : "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
          },
          resolveRepositoryIdentity: () => Effect.succeed(identity),
          backgroundPolicy: {
            shouldRunOpportunisticWork: Effect.succeed(false),
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(refreshOptions).toHaveLength(1);

          if (change === "upstream") upstreamRef = `refs/remotes/fork/${branch}`;
          else identity = acmeIdentity;
          prAvailable = true;
          yield* Queue.offer(domainEvents, threadUnarchived(change));
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(refreshOptions.length).toBeGreaterThanOrEqual(2);
          expect(refreshOptions[1]).toEqual(
            expect.objectContaining({ refresh: true, confirmTerminal: false }),
          );
          expect(commands).toContainEqual(
            expect.objectContaining({
              type: "thread.pull-request.sync",
              threadId: thread.id,
              branchPullRequest: expect.objectContaining({
                number: 9,
                url: detected.url,
              }),
            }),
          );
        }).pipe(Effect.provide(dependencies));
      }),
  );

  it.effect(
    "retains no-PR head fingerprints across archive sweeps and requests fresh git state on cold thread events",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
        const branch = "feature/archive-unarchive";
        const coldBranch = "feature/cold-create";
        let activeThreads: Array<ReturnType<typeof makeThread>> = [
          makeThread("archive-thread", { branch }),
        ];
        const archivedThread = activeThreads[0]!;
        const coldThread = makeThread("cold-thread", { branch: coldBranch });
        const project = defaultProject({ id: archivedThread.projectId });
        const sweeps = yield* Queue.unbounded<void>();
        const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const calls: Array<{
          readonly branch: string;
          readonly options:
            | { readonly refresh?: boolean; readonly freshGitState?: boolean }
            | undefined;
        }> = [];
        let branchSha = "a".repeat(40);
        const coldSha = "d".repeat(40);
        const toShell = (thread: ReturnType<typeof makeThread>) => ({
          ...ProjectionStore.threadShellFromProjection(
            ProjectionStore.emptyProjection({
              type: "thread.created",
              id: EventId.make(`seed:${thread.id}:shell`),
              threadId: thread.id,
              occurredAt: NOW,
              payload: thread,
            }),
          ),
          branch: thread.branch,
        });
        const dependencies = makeHarnessLayer({
          projects: [project],
          threads: [archivedThread, coldThread],
          domainEvents: Stream.fromQueue(domainEvents),
          getPullRequestSnapshot: (snapshotOptions) =>
            Queue.offer(sweeps, undefined).pipe(
              Effect.as({
                schemaVersion: 2 as const,
                snapshotSequence: 2,
                threads: (snapshotOptions?.threadId !== undefined
                  ? activeThreads.filter((thread) => thread.id === snapshotOptions.threadId)
                  : activeThreads
                ).map(toShell),
                archivedThreads: [],
              }),
            ),
          gitManager: {
            branchPullRequest: (input, options) =>
              Effect.sync(() => {
                calls.push({ branch: input.branch, options });
                return null;
              }),
          },
          gitVcsDriver: {
            execute: (input) =>
              Effect.succeed({
                exitCode: 0 as never,
                stdout:
                  input.args[0] === "remote"
                    ? "origin\n"
                    : input.args[0] !== "for-each-ref"
                      ? ""
                      : input.args.includes(`refs/heads/${coldBranch}`)
                        ? `refs/heads/${coldBranch}\0${coldSha}\0\n`
                        : `refs/heads/${branch}\0${branchSha}\0\n`,
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
          },
          resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
          backgroundPolicy: {
            shouldRunOpportunisticWork: Effect.succeed(true),
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(calls).toHaveLength(1);

          // Archive the thread and let one scheduled sweep run without it.
          activeThreads = [];
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(sweeps);
          yield* service.drain;
          yield* Queue.clear(sweeps);

          // Externally advance the branch and unarchive: the retained fingerprint must detect
          // the move and force refresh: true instead of trusting GitManager's outer cache.
          branchSha = "b".repeat(40);
          activeThreads = [archivedThread];
          yield* Queue.offer(domainEvents, {
            type: "thread.unarchived",
            id: EventId.make("event:archive-thread:unarchived"),
            threadId: archivedThread.id,
            occurredAt: NOW,
            payload: archivedThread,
          });
          yield* Queue.take(sweeps);
          yield* service.drain;
          yield* Queue.clear(sweeps);
          expect(calls[calls.length - 1]).toEqual({
            branch,
            options: expect.objectContaining({ refresh: true, confirmTerminal: false }),
          });

          // A cold thread event (no prior noPullRequestHeadCache entry) requests freshGitState: true.
          activeThreads = [archivedThread, coldThread];
          yield* Queue.offer(domainEvents, {
            type: "thread.created",
            id: EventId.make("event:cold-thread:created"),
            threadId: coldThread.id,
            occurredAt: NOW,
            payload: coldThread,
          });
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(calls[calls.length - 1]).toEqual({
            branch: coldBranch,
            options: expect.objectContaining({
              refresh: false,
              freshGitState: true,
              confirmTerminal: false,
            }),
          });
        }).pipe(Effect.provide(dependencies));
      }),
  );

  it.effect("bypasses the no-PR negative cache after rollback and on thread.unsettled", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
      const thread = makeThread("no-pr-bypass-thread", { branch: "feature/bypass" });
      const project = defaultProject({ id: thread.projectId });
      const sweeps = yield* Queue.unbounded<void>();
      const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      let branchLookups = 0;
      const refs = () => `refs/heads/feature/bypass\0${"a".repeat(40)}\n`;
      const unsettled = (suffix: string): OrchestrationV2DomainEvent => ({
        id: EventId.make(`event:${thread.id}:unsettled:${suffix}`),
        type: "thread.unsettled",
        threadId: thread.id,
        occurredAt: NOW,
        payload: thread,
      });
      const dependencies = makeHarnessLayer({
        projects: [project],
        threads: [thread],
        domainEvents: Stream.fromQueue(domainEvents),
        onPullRequestSnapshot: () => Queue.offer(sweeps, undefined).pipe(Effect.asVoid),
        gitManager: {
          branchPullRequest: () =>
            Effect.sync(() => {
              branchLookups += 1;
              return null;
            }),
        },
        gitVcsDriver: {
          execute: (input) =>
            Effect.succeed({
              exitCode: 0 as never,
              stdout:
                input.args[0] === "remote"
                  ? "origin\n"
                  : input.args[0] === "for-each-ref"
                    ? refs()
                    : "",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            }),
        },
        resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
        backgroundPolicy: {
          shouldRunOpportunisticWork: Effect.succeed(false),
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadPullRequestService.make;
        yield* service.start();
        yield* Queue.take(sweeps);
        yield* service.drain;
        expect(branchLookups).toBe(1);

        yield* Queue.offer(domainEvents, checkpointCapturedEvent(thread.id, "stale"));
        yield* Queue.take(sweeps);
        yield* service.drain;
        expect(branchLookups).toBe(2);

        yield* Queue.offer(domainEvents, unsettled("1"));
        yield* Queue.take(sweeps);
        yield* service.drain;
        expect(branchLookups).toBe(3);
      }).pipe(Effect.provide(dependencies));
    }),
  );

  it.effect(
    "matches remote names containing slashes in head fingerprints and refreshes after turns",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
        const branch = "feature";
        const thread = makeThread("slashed-remote-thread", { branch });
        const project = defaultProject({ id: thread.projectId });
        const sweeps = yield* Queue.unbounded<void>();
        const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const commands: Array<OrchestrationV2ServerCommand> = [];
        let branchLookups = 0;
        let prAvailable = false;
        const forEachRefCalls: Array<ReadonlyArray<string>> = [];
        const detected = {
          number: 10,
          url: "https://github.com/acme/project/pull/10",
          title: "Pushed to slashed remote",
          baseRef: "main",
          headRef: branch,
          state: "open" as const,
          updatedAt: "2026-09-20T00:00:00.000Z",
          closedAt: null,
          mergedAt: null,
          repositoryKey: "github.com/acme/project",
        };
        const sha = "e".repeat(40);
        const dependencies = makeHarnessLayer({
          projects: [project],
          threads: [thread],
          domainEvents: Stream.fromQueue(domainEvents),
          onPullRequestSnapshot: () => Queue.offer(sweeps, undefined).pipe(Effect.asVoid),
          onDispatch: (command) => {
            commands.push(command);
          },
          gitManager: {
            branchPullRequest: () =>
              Effect.sync(() => {
                branchLookups += 1;
                return prAvailable ? detected : null;
              }),
          },
          gitVcsDriver: {
            execute: (input) =>
              Effect.sync(() => {
                if (input.args[0] === "remote") {
                  return {
                    exitCode: 0 as never,
                    stdout: "origin\nteam/fork\n",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  };
                }
                if (input.args[0] === "for-each-ref") {
                  forEachRefCalls.push(input.args);
                  return {
                    exitCode: 0 as never,
                    stdout: [
                      `refs/heads/${branch}\0${sha}\0`,
                      `refs/remotes/team/fork/${branch}\0${sha}\0`,
                    ].join("\n"),
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  };
                }
                return {
                  exitCode: 0 as never,
                  stdout: "",
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                };
              }),
          },
          resolveRepositoryIdentity: () => Effect.succeed(acmeIdentity),
          backgroundPolicy: {
            shouldRunOpportunisticWork: Effect.succeed(false),
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadPullRequestService.make;
          yield* service.start();
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBe(1);
          expect(forEachRefCalls[0]).toContain(`refs/remotes/team/fork/${branch}`);

          prAvailable = true;
          yield* Queue.offer(
            domainEvents,
            runCompletedEvent(thread, null, { id: RunId.make("run-slashed-remote") }),
          );
          yield* Queue.take(sweeps);
          yield* service.drain;
          expect(branchLookups).toBeGreaterThan(1);
          expect(commands).toContainEqual(
            expect.objectContaining({
              type: "thread.pull-request.sync",
              threadId: thread.id,
              branchPullRequest: expect.objectContaining({
                number: 10,
                url: detected.url,
              }),
            }),
          );
        }).pipe(Effect.provide(dependencies));
      }),
  );
});
