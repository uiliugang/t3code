import * as DocumentText from "../provider/DocumentText.ts";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type AuthMcpClientAccess,
  BoardMemberHandle,
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type OrchestratorMcpThreadReadInput,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RuntimeRequestId,
  ProviderThreadId,
  ProviderTurnId,
  type Project,
  type RepositoryIdentity,
  RunAttemptId,
  RunId,
  type ServerProvider,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, McpServer } from "effect/ai";

import { makeRun, makeThread, runEvent } from "../../testkit/PersistenceFixtures.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import { makeSpanCollector } from "../testUtils/spanCollector.ts";
import * as TaskBudgets from "../orchestration-v2/TaskBudgets.ts";
import * as CoordinationBoardService from "../orchestration-v2/board/CoordinationBoardService.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";

// The laptop's agent delegates a task to the box through a link. The box is
// its real /mcp behind real OAuth, with one thread the test finishes; the
// laptop is its real orchestrator and toolkits. The parent here wakes as it
// would for a local child.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box", { runScopedThreadWait: true });
/** The box on a version whose thread waits name the thread's latest answer, whoever sent it. */
const olderBox = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };

type LaunchedWith = Pick<
  ThreadLaunch.ThreadLaunchInput,
  "modelSelection" | "runtimeMode" | "interactionMode"
>;

/** The thread the box launches for the task, which the test finishes. */
interface TimelineEntry {
  readonly id: TurnItemId;
  readonly runId: RunId;
  readonly text: string;
  readonly type: "assistant_message" | "error";
}

interface BoxThread {
  readonly budgets: Deferred.Deferred<TaskBudgets.TaskBudgets["Service"]>;
  readonly timeline: Ref.Ref<ReadonlyArray<TimelineEntry> | null>;
  readonly pageSize: Ref.Ref<number>;
  readonly holdRefill: Ref.Ref<boolean>;
  readonly beforeNextPage: Ref.Ref<Effect.Effect<void>>;
  readonly launched: Ref.Ref<ThreadId | null>;
  /** The link session that launched it, as the box stamps it. */
  readonly linkOrigin: Ref.Ref<{ readonly sessionId: string; readonly label: string } | null>;
  /** The parent the launch names, so the thread there can link back to it. */
  readonly delegatedFrom: Ref.Ref<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>;
  /** The model and modes it was launched with. */
  readonly launchedWith: Ref.Ref<LaunchedWith | null>;
  /** The workspace strategy resolved by the peer's launch handler. */
  readonly workspaceStrategy: Ref.Ref<ThreadLaunch.ThreadLaunchInput["workspaceStrategy"] | null>;
  /** The first message the thread there was launched with. */
  readonly message: Ref.Ref<string | null>;
  readonly status: Ref.Ref<OrchestrationV2Run["status"]>;
  readonly reply: Ref.Ref<string | null>;
  readonly error: Ref.Ref<string | null>;
  /** A later run's reply, after the task's own, as a follow-up message would leave. */
  readonly laterReply: Ref.Ref<string | null>;
  /** The reply of the wake for the later run's delegated work. */
  readonly nestedReply: Ref.Ref<string | null>;
  /** The run the box names as that wake's answer, and the reply's run. */
  readonly nestedRunId: Ref.Ref<RunId>;
  /** The model the provider there reported running the task's run. */
  readonly executedModel: Ref.Ref<string | null>;
  /** The run each wait asked for, in order. */
  readonly waitedFor: Ref.Ref<ReadonlyArray<RunId | undefined>>;
  /** The thread's run ends with a task of its own still running, whose result wakes it again. */
  readonly nested: Ref.Ref<boolean>;
  /** Completed once a wait there starts. */
  readonly waitStarted: Deferred.Deferred<void>;
  /** Completed once a wait there blocks on that task. */
  readonly nestedWaiting: Deferred.Deferred<void>;
  /** That task settled and the run it woke answered, with `laterReply`. */
  readonly nestedSettled: Deferred.Deferred<void>;
  /** Waiting there fails with this, as a thread deleted there does. */
  readonly gone: Ref.Ref<boolean>;
  readonly interrupted: Ref.Ref<number>;
  /** What each interrupt or stop there did, once per command id. */
  readonly stops: Ref.Ref<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>;
  /** The launch starts no run, as one recorded before its run was kept. */
  readonly runless: Ref.Ref<boolean>;
  /** Completed on the first interrupt there. */
  readonly interruptedOnce: Deferred.Deferred<void>;
  readonly finished: Deferred.Deferred<void>;
  /** Ends the later run a message sent there started, for a wait pinned to it. */
  readonly laterFinished: Deferred.Deferred<void>;
  readonly readStarted: Deferred.Deferred<void>;
  readonly releaseRead: Deferred.Deferred<void>;
  /** Messages sent to the thread there after its launch, each starting a later run. */
  readonly sent: Ref.Ref<ReadonlyArray<string>>;
  readonly lastSender: Ref.Ref<ThreadManagement.ThreadManagementSendInput["linkedSender"]>;
  readonly queuedStarted: Deferred.Deferred<"started" | "promoted">;
  /** Runs as the launch there is answered, before the laptop hears back. */
  readonly afterLaunch: Ref.Ref<Effect.Effect<void>>;
  /** Once set, the box's thread calls go to this real orchestration. */
  readonly real: Ref.Ref<ThreadManagement.ThreadManagementService["Service"] | null>;
}

const makeBoxThread = Effect.gen(function* () {
  return {
    budgets: yield* Deferred.make<TaskBudgets.TaskBudgets["Service"]>(),
    timeline: yield* Ref.make<ReadonlyArray<TimelineEntry> | null>(null),
    pageSize: yield* Ref.make(1),
    holdRefill: yield* Ref.make(false),
    beforeNextPage: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    launched: yield* Ref.make<ThreadId | null>(null),
    linkOrigin: yield* Ref.make<{ readonly sessionId: string; readonly label: string } | null>(
      null,
    ),
    delegatedFrom: yield* Ref.make<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>(null),
    launchedWith: yield* Ref.make<LaunchedWith | null>(null),
    workspaceStrategy: yield* Ref.make<ThreadLaunch.ThreadLaunchInput["workspaceStrategy"] | null>(
      null,
    ),
    message: yield* Ref.make<string | null>(null),
    status: yield* Ref.make<OrchestrationV2Run["status"]>("running"),
    reply: yield* Ref.make<string | null>("Working…"),
    error: yield* Ref.make<string | null>(null),
    laterReply: yield* Ref.make<string | null>(null),
    nestedReply: yield* Ref.make<string | null>(null),
    nestedRunId: yield* Ref.make(boxWakeRunId),
    executedModel: yield* Ref.make<string | null>(null),
    waitedFor: yield* Ref.make<ReadonlyArray<RunId | undefined>>([]),
    nested: yield* Ref.make(false),
    waitStarted: yield* Deferred.make<void>(),
    nestedWaiting: yield* Deferred.make<void>(),
    nestedSettled: yield* Deferred.make<void>(),
    gone: yield* Ref.make(false),
    interrupted: yield* Ref.make(0),
    stops: yield* Ref.make<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>([]),
    runless: yield* Ref.make(false),
    interruptedOnce: yield* Deferred.make<void>(),
    finished: yield* Deferred.make<void>(),
    laterFinished: yield* Deferred.make<void>(),
    readStarted: yield* Deferred.make<void>(),
    releaseRead: yield* Deferred.make<void>(),
    sent: yield* Ref.make<ReadonlyArray<string>>([]),
    lastSender:
      yield* Ref.make<ThreadManagement.ThreadManagementSendInput["linkedSender"]>(undefined),
    queuedStarted: yield* Deferred.make<"started" | "promoted">(),
    afterLaunch: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    real: yield* Ref.make<ThreadManagement.ThreadManagementService["Service"] | null>(null),
  } satisfies BoxThread;
});

const boxRepository = {
  canonicalKey: "github.com/acme/app",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "git@github.com:acme/app.git",
  },
} as const;

/** The box's projects: more than a page, with an archived clone first and this repository's last. */
const boxProjects: ReadonlyArray<Project> = [
  {
    id: ProjectId.make("project:box-archived"),
    title: "old app",
    workspaceRoot: "/srv/old-app",
    repositoryIdentity: boxRepository,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    archivedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  },
  ...Array.from({ length: 120 }, (_, index) => ({
    id: ProjectId.make(`project:box-other-${index}`),
    title: `other ${index}`,
    workspaceRoot: `/srv/other-${index}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  })),
  {
    id: boxProject,
    title: "app",
    workspaceRoot: "/srv/app",
    repositoryIdentity: boxRepository,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  },
];

interface ServeBoxOptions {
  readonly workspaceRoot?: string;
  readonly defaultThreadEnvMode?: "local" | "worktree";
}

const serveBox = (
  thread: BoxThread,
  boxProviders?: Ref.Ref<ReadonlyArray<ServerProvider>>,
  options?: ServeBoxOptions,
) =>
  Effect.gen(function* () {
    const peer = yield* servePeer(box, boxToolkitLayer(thread, boxProviders, options));
    // Fake /srv/app paths do not exist on disk; default those fixture peers to local unless
    // a test supplies a real repository or explicitly overrides the mode.
    const defaultThreadEnvMode =
      options?.defaultThreadEnvMode ?? (options?.workspaceRoot === undefined ? "local" : undefined);
    if (defaultThreadEnvMode !== undefined) {
      yield* peer.settings.updateSettings({ defaultThreadEnvMode });
    }
    return peer;
  });

const boxRunId = RunId.make("run:box");
const boxLaterRunId = RunId.make("run:box-later");
const boxQueuedRunId = RunId.make("run:box-queued");
const boxWakeRunId = RunId.make("run:box-wake");
const continuationOf = (runId: RunId) => RunId.make(`${runId}:restarted`);

const boxToolkitLayer = (
  thread: BoxThread,
  boxProviders?: Ref.Ref<ReadonlyArray<ServerProvider>>,
  options?: ServeBoxOptions,
) => {
  const projectsForBox =
    options?.workspaceRoot === undefined
      ? boxProjects
      : boxProjects.map((project) =>
          project.id === boxProject
            ? { ...project, workspaceRoot: options.workspaceRoot! }
            : project,
        );
  const runId = boxRunId;
  const interrupts = new Set<string>();
  const shellOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      if ((yield* Ref.get(thread.launched)) !== threadId) return null;
      const linkOrigin = yield* Ref.get(thread.linkOrigin);
      const delegatedFrom = yield* Ref.get(thread.delegatedFrom);
      const launchedWith = yield* Ref.get(thread.launchedWith);
      return {
        ...liveThreadShell(threadId, { runtimeMode: "full-access" }),
        projectId: boxProject,
        ...(launchedWith === null
          ? {}
          : {
              providerInstanceId: launchedWith.modelSelection.instanceId,
              modelSelection: launchedWith.modelSelection,
            }),
        ...(linkOrigin === null ? {} : { linkOrigin }),
        ...(delegatedFrom == null ? {} : { delegatedFrom }),
      };
    });
  const runOf = (
    status: OrchestrationV2Run["status"],
    id: RunId = runId,
    ordinal = 1,
    userMessageId: MessageId = MessageId.make(`msg:${id}`),
  ): OrchestrationV2Run => ({
    id,
    threadId: ThreadId.make("thread:box"),
    ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId,
    rootNodeId: null,
    activeAttemptId: RunAttemptId.make("attempt:box"),
    status,
    requestedAt: DateTime.makeUnsafe(0),
    startedAt: DateTime.makeUnsafe(0),
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  });
  const providerTurnOf = (model: string): OrchestrationV2ProviderTurn => ({
    id: ProviderTurnId.make("turn:box"),
    providerThreadId: ProviderThreadId.make("provider-thread:box"),
    nodeId: NodeId.make("node:box"),
    runAttemptId: RunAttemptId.make("attempt:box"),
    nativeTurnRef: null,
    ordinal: 1,
    status: "completed",
    startedAt: DateTime.makeUnsafe(0),
    completedAt: DateTime.makeUnsafe(0),
    model,
  });
  const projectionOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const shell = yield* shellOf(threadId);
      if (shell === null) return null;
      const status = yield* Ref.get(thread.status);
      const runless = yield* Ref.get(thread.runless);
      const model = yield* Ref.get(thread.executedModel);
      const sent = yield* Ref.get(thread.sent);
      const laterEnded = yield* Deferred.isDone(thread.laterFinished);
      return {
        ...idleThreadProjection(shell),
        runs: runless
          ? []
          : [
              runOf(status),
              ...(sent.length === 0
                ? []
                : [runOf(laterEnded ? "completed" : "running", boxLaterRunId, 2)]),
            ],
        providerTurns: model === null ? [] : [providerTurnOf(model)],
      };
    });
  const requireThreadRecords = (threadId: ThreadId) =>
    projectionOf(threadId).pipe(
      Effect.filterOrFail(
        (projection): projection is NonNullable<typeof projection> => projection !== null,
        () => new Orchestrator.OrchestratorProjectionError({ threadId }),
      ),
    );
  const requireProjectThreadRecords = (input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
  }) =>
    projectionOf(input.threadId).pipe(
      Effect.filterOrFail(
        (projection): projection is NonNullable<typeof projection> => projection !== null,
        () =>
          new ThreadManagement.ThreadManagementThreadNotFoundError({
            projectId: input.projectId,
            threadId: input.threadId,
          }),
      ),
    );
  // One record per command id, as its receipt replays a repeat.
  const recordStop = (commandId: string, kind: "interrupt" | "thread.stop" | "delegated-tasks") =>
    Effect.gen(function* () {
      if (interrupts.has(`${kind}:${commandId}`)) return;
      interrupts.add(`${kind}:${commandId}`);
      yield* Ref.update(thread.stops, (seen) => [...seen, kind]);
      if (kind !== "delegated-tasks") {
        yield* Ref.update(thread.interrupted, (count) => count + 1);
        yield* Deferred.succeed(thread.interruptedOnce, undefined);
      }
    });
  type Threads = ThreadManagement.ThreadManagementService["Service"];
  // Once `thread.real` is set, each call goes to that orchestration instead of the fakes below.
  const there = <A, E, B, F>(
    fake: Effect.Effect<A, E>,
    real: (threads: Threads) => Effect.Effect<B, F>,
  ) =>
    Ref.get(thread.real).pipe(
      Effect.flatMap((threads): Effect.Effect<A | B, E | F> =>
        threads === null ? fake : real(threads),
      ),
    );
  let queuedStartSeen = false;
  const mocked = {
    getThreadShell: shellOf,
    getProjectThreadRecords: (input) => requireProjectThreadRecords(input),
    getThreadRecords: (threadId) => requireThreadRecords(threadId),
    getRunCount: (threadId) =>
      requireThreadRecords(threadId).pipe(Effect.map((projection) => projection.runs.length)),
    waitForThread: (input) =>
      Effect.gen(function* () {
        yield* Ref.update(thread.waitedFor, (seen) => [...seen, input.runId]);
        yield* Deferred.succeed(thread.waitStarted, undefined);
        // A thread with no run has nothing to wait for.
        if (yield* Ref.get(thread.runless)) {
          return { threadId: input.threadId, run: null, timedOut: false };
        }
        if (yield* Ref.get(thread.gone)) {
          return yield* new ThreadManagement.ThreadManagementThreadNotFoundError({
            projectId: boxProject,
            threadId: input.threadId,
          });
        }
        // The queued run's own task stays open while the follow-up ahead of it settles.
        if (input.runId === boxQueuedRunId) {
          if ((yield* Deferred.await(thread.queuedStarted)) === "promoted") {
            yield* Deferred.await(thread.laterFinished);
            return {
              threadId: input.threadId,
              run: runOf("completed", boxLaterRunId),
              timedOut: false,
            };
          }
          if (queuedStartSeen) return yield* Effect.never;
          queuedStartSeen = true;
          return {
            threadId: input.threadId,
            run: runOf("running", boxQueuedRunId),
            timedOut: true,
          };
        }
        if (input.runId === boxLaterRunId) {
          const laterDone = yield* Deferred.await(thread.laterFinished).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          // As the box does, the run's own task holds the wait; a message queued behind does not.
          if (
            Option.isSome(laterDone) &&
            input.untilDelegatedWorkSettled === true &&
            (yield* Ref.get(thread.nested))
          ) {
            yield* Deferred.succeed(thread.nestedWaiting, undefined);
            yield* Deferred.await(thread.nestedSettled);
          }
          const woke =
            Option.isSome(laterDone) &&
            input.untilDelegatedWorkSettled === true &&
            (yield* Ref.get(thread.nestedReply)) !== null;
          return {
            threadId: input.threadId,
            run: runOf(Option.isSome(laterDone) ? "completed" : "running", boxLaterRunId),
            timedOut: Option.isNone(laterDone),
            ...(woke
              ? {
                  resultRun: runOf("completed", yield* Ref.get(thread.nestedRunId)),
                }
              : {}),
          };
        }
        const done = yield* Deferred.await(thread.finished).pipe(
          Effect.timeoutOption(input.timeoutMs),
        );
        // Only a waiter that asks waits past the run for the thread's own task.
        if (
          Option.isSome(done) &&
          input.untilDelegatedWorkSettled === true &&
          (yield* Ref.get(thread.nested))
        ) {
          yield* Deferred.succeed(thread.nestedWaiting, undefined);
          const settled = yield* Deferred.await(thread.nestedSettled).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          return {
            threadId: input.threadId,
            run: runOf(yield* Ref.get(thread.status), runId),
            timedOut: Option.isNone(settled),
            ...(Option.isSome(settled) ? { resultRun: runOf("completed", boxLaterRunId) } : {}),
          };
        }
        // Unpinned, a wait reports the latest run: a later one once there is one.
        const later = input.runId === undefined && (yield* Ref.get(thread.laterReply)) !== null;
        return {
          threadId: input.threadId,
          run: runOf(
            later ? "completed" : yield* Ref.get(thread.status),
            later ? boxLaterRunId : runId,
          ),
          timedOut: Option.isNone(done),
        };
      }),
    getTimelinePage: (threadId, options) =>
      Effect.gen(function* () {
        const { beforePosition } = options;
        if (beforePosition !== undefined && beforePosition < Number.MAX_SAFE_INTEGER) {
          yield* Ref.getAndSet(thread.beforeNextPage, Effect.void).pipe(Effect.flatten);
        }
        if (options.itemId !== undefined && (yield* Ref.get(thread.holdRefill))) {
          yield* Deferred.succeed(thread.readStarted, undefined);
          yield* Deferred.await(thread.releaseRead);
        }
        const reply = yield* Ref.get(thread.reply);
        const later = yield* Ref.get(thread.laterReply);
        const wakeReply = yield* Ref.get(thread.nestedReply);
        const wakeRunId = yield* Ref.get(thread.nestedRunId);
        const error = yield* Ref.get(thread.error);
        // One item per page, with errors available only in the activity view.
        const replies = (
          (yield* Ref.get(thread.timeline)) ?? [
            ...(reply === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:reply"),
                    runId,
                    text: reply,
                    type: "assistant_message",
                  },
                ]),
            ...(error === null
              ? []
              : [{ id: TurnItemId.make("item:error"), runId, text: error, type: "error" }]),
            ...(later === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:later-reply"),
                    runId: boxLaterRunId,
                    text: later,
                    type: "assistant_message",
                  },
                ]),
            ...(wakeReply === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:wake-reply"),
                    runId: wakeRunId,
                    text: wakeReply,
                    type: "assistant_message",
                  },
                ]),
          ]
        )
          // Position 0 is the task's prompt, which the follower reads past.
          .map((entry, index) => ({ ...entry, position: index + 1 }));
        const visible =
          options.itemId === undefined
            ? replies.filter(
                (entry) => options.view === "activity" || entry.type === "assistant_message",
              )
            : replies.filter((entry) => entry.id === options.itemId);
        const pageSize = yield* Ref.get(thread.pageSize);
        const matching =
          beforePosition === undefined
            ? visible
                .filter((entry) => entry.position > (options.afterPosition ?? -1))
                .slice(0, pageSize)
            : visible.filter((entry) => entry.position < beforePosition).slice(-pageSize);
        return {
          items: matching.map(({ id, runId: itemRunId, text, position, type }) => {
            const baseItem = {
              id,
              threadId,
              runId: itemRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed" as const,
              title: null,
              startedAt: DateTime.makeUnsafe(0),
              completedAt: DateTime.makeUnsafe(0),
              updatedAt: DateTime.makeUnsafe(0),
            };
            const item: OrchestrationV2TurnItem =
              type === "error"
                ? {
                    ...baseItem,
                    type: "error",
                    failure: {
                      class: "provider_error",
                      message: text,
                      code: null,
                      retryable: null,
                    },
                  }
                : {
                    ...baseItem,
                    type: "assistant_message",
                    messageId: MessageId.make(`message:${id}`),
                    text,
                    streaming: false,
                  };
            return {
              position,
              visibility: "local" as const,
              sourceThreadId: threadId,
              sourceItemId: id,
              item,
            };
          }),
          totalItems: replies.length + 1,
          hasMore:
            options.itemId === undefined &&
            matching.length > 0 &&
            visible.some((entry) => entry.position > matching.at(-1)!.position),
          hasEarlier:
            beforePosition !== undefined &&
            matching.length > 0 &&
            visible[0]!.position < matching[0]!.position,
        };
      }),
    interruptThread: (input) =>
      recordStop(input.commandId, "interrupt").pipe(
        Effect.as({
          type: "interrupt_requested" as const,
          run: runOf("running"),
          dispatch: { sequence: 0, storedEvents: [] },
        }),
      ),
    dispatch: (command) =>
      command.type === "thread.stop"
        ? recordStop(command.commandId, "thread.stop").pipe(
            Effect.as({ sequence: 0, storedEvents: [] }),
          )
        : Effect.die(`The box does not expect ${command.type}`),
    stopDelegatedTasks: (input) => recordStop(input.commandId, "delegated-tasks"),
    sendToThread: (input) =>
      Ref.update(thread.sent, (seen) => [...seen, input.text]).pipe(
        Effect.andThen(Ref.set(thread.lastSender, input.linkedSender)),
        Effect.as({
          dispatch: { sequence: 0, storedEvents: [] },
          message: {
            id: input.messageId,
            threadId: input.threadId,
            runId: input.mode === "queue" ? boxQueuedRunId : boxLaterRunId,
            nodeId: null,
            createdBy: "agent" as const,
            creationSource: "mcp" as const,
            role: "user" as const,
            text: input.text,
            attachments: [],
            turnId: null,
            streaming: false,
            createdAt: DateTime.makeUnsafe(0),
            updatedAt: DateTime.makeUnsafe(0),
          },
          run:
            input.mode === "queue"
              ? runOf("queued", boxQueuedRunId, 2, input.messageId)
              : runOf("running", boxLaterRunId, 2, input.messageId),
          turnItem: null,
          delivery: input.mode === "queue" ? ("queued" as const) : ("started" as const),
        }),
      ),
  } satisfies Partial<Threads>;
  const layerBoxCore = (() => {
    const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
    const layerStores = Layer.mergeAll(
      layerDatabase,
      EventStore.layer.pipe(Layer.provide(layerDatabase)),
      ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
    );
    const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
      { name: "remote-delegation-box" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        continuationRequests: Layer.succeed(
          ProviderContinuationRequests.ProviderContinuationRequests,
          { offer: () => Effect.void, take: Effect.never },
        ),
      },
    );
    const layerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-remote-delegation-box-",
    }).pipe(Layer.provide(NodeServices.layer));
    const layerBoxSecrets = ServerSecretStore.layer.pipe(
      Layer.provideMerge(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return ThreadManagement.layer.pipe(
      Layer.provideMerge(DocumentText.layer),
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
      Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
      Layer.provideMerge(layerStores),
      Layer.provideMerge(layerBoxSecrets),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
  })();
  const layerBoxThreads = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (base) =>
      ThreadManagement.ThreadManagementService.of({
        ...base,
        getThreadShell: (threadId) =>
          there(mocked.getThreadShell(threadId), (real) => real.getThreadShell(threadId)),
        listProjectThreads: (input) =>
          Effect.gen(function* () {
            if (input.threadId !== undefined) {
              const shell = yield* shellOf(input.threadId);
              if (shell !== null) return [shell];
            }
            return yield* base.listProjectThreads(input);
          }),
        readShellSnapshot: (input) =>
          base.readShellSnapshot(input).pipe(
            Effect.map(
              Effect.flatMap((snapshot) =>
                Effect.gen(function* () {
                  if (input?.location === "archive") return snapshot;
                  const launchedId = yield* Ref.get(thread.launched);
                  if (
                    launchedId === null ||
                    (input?.threadIds !== undefined && !input.threadIds.includes(launchedId)) ||
                    snapshot.threads.some((entry) => entry.id === launchedId)
                  ) {
                    return snapshot;
                  }
                  const shell = yield* shellOf(launchedId);
                  return shell === null
                    ? snapshot
                    : { ...snapshot, threads: [shell, ...snapshot.threads] };
                }),
              ),
            ),
          ),
        getShellSnapshot: (input) =>
          Effect.gen(function* () {
            const snapshot = yield* base.getShellSnapshot(input);
            if (input?.location === "archive") return snapshot;
            const launchedId = yield* Ref.get(thread.launched);
            if (
              launchedId === null ||
              (input?.threadIds !== undefined && !input.threadIds.includes(launchedId)) ||
              snapshot.threads.some((entry) => entry.id === launchedId)
            ) {
              return snapshot;
            }
            const shell = yield* shellOf(launchedId);
            return shell === null
              ? snapshot
              : { ...snapshot, threads: [shell, ...snapshot.threads] };
          }),
        getProjectThreadRecords: (input, kinds, options) =>
          there(requireProjectThreadRecords(input), (real) =>
            real.getProjectThreadRecords(input, kinds, options),
          ),
        getThreadRecords: (threadId, kinds, options) =>
          there(requireThreadRecords(threadId), (real) =>
            real.getThreadRecords(threadId, kinds, options),
          ),
        getRunCount: (threadId) =>
          there(mocked.getRunCount(threadId), (real) => real.getRunCount(threadId)),
        waitForThread: (input) =>
          there(mocked.waitForThread(input), (real) => real.waitForThread(input)),
        getTimelinePage: (threadId, options) =>
          there(mocked.getTimelinePage(threadId, options), (real) =>
            real.getTimelinePage(threadId, options),
          ),
        getMessagesById: (threadId, ids) =>
          there(Effect.succeed(new Map()), (real) => real.getMessagesById(threadId, ids)),
        interruptThread: (input) =>
          there(mocked.interruptThread(input), (real) => real.interruptThread(input)),
        dispatch: (command) =>
          there(mocked.dispatch(command), (real) =>
            recordStop(command.commandId, "thread.stop").pipe(
              Effect.when(Effect.succeed(command.type === "thread.stop")),
              Effect.andThen(real.dispatch(command)),
            ),
          ),
        stopDelegatedTasks: (input) =>
          there(mocked.stopDelegatedTasks(input), (real) =>
            recordStop(input.commandId, "delegated-tasks").pipe(
              Effect.andThen(real.stopDelegatedTasks(input)),
            ),
          ),
        sendToThread: (input) =>
          there(mocked.sendToThread(input), (real) => real.sendToThread(input)),
      }),
    ),
  );
  const layerBoxLaunches = Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.map(ThreadLaunch.ThreadLaunchService, (real) =>
      ThreadLaunch.ThreadLaunchService.of({
        ...real,
        launch: (input) =>
          Ref.get(thread.runless).pipe(
            Effect.flatMap((runless) =>
              Ref.set(thread.launched, input.threadId!).pipe(
                Effect.andThen(Ref.set(thread.linkOrigin, input.linkOrigin ?? null)),
                Effect.andThen(Ref.set(thread.delegatedFrom, input.delegatedFrom ?? null)),
                Effect.andThen(Ref.set(thread.message, input.initialMessage?.text ?? null)),
                Effect.andThen(
                  Ref.set(thread.launchedWith, {
                    modelSelection: input.modelSelection,
                    runtimeMode: input.runtimeMode,
                    interactionMode: input.interactionMode,
                  }),
                ),
                Effect.andThen(Ref.set(thread.workspaceStrategy, input.workspaceStrategy)),
                Effect.andThen(Effect.flatten(Ref.get(thread.afterLaunch))),
                Effect.as({
                  threadId: input.threadId!,
                  projection: {
                    ...idleThreadProjection({
                      ...liveThreadShell(input.threadId!, {
                        runtimeMode: input.runtimeMode,
                        interactionMode: input.interactionMode,
                      }),
                      projectId: input.projectId,
                      title: input.title,
                      modelSelection: input.modelSelection ?? modelSelection,
                    }),
                    runs:
                      input.initialMessage?.messageId && !runless
                        ? [runOf("running", runId, 1, input.initialMessage.messageId)]
                        : [],
                  },
                  resumed: false,
                }),
              ),
            ),
          ),
      }),
    ),
  );
  const makeBoxAdapter = (
    provider: Pick<ServerProvider, "instanceId" | "driver">,
  ): ProviderAdapter.ProviderAdapter["Service"] => ({
    instanceId: provider.instanceId,
    driver: provider.driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("No provider process needed"),
  });
  const layerBoxProviders =
    boxProviders === undefined
      ? ProviderRegistryMock.layer([boxClaude])
      : Layer.effect(
          ProviderRegistry.ProviderRegistry,
          Effect.map(ProviderRegistry.ProviderRegistry, (real) =>
            ProviderRegistry.ProviderRegistry.of({
              ...real,
              getProviders: Ref.get(boxProviders),
              refreshInstance: () => Ref.get(boxProviders),
            }),
          ),
        ).pipe(Layer.provide(ProviderRegistryMock.layer([boxClaude])));
  const layerBoxAdapters =
    boxProviders === undefined
      ? ProviderAdapterRegistry.layerFromAdapters([makeBoxAdapter(boxClaude)])
      : Layer.unwrap(
          Effect.map(Ref.get(boxProviders), (providers) =>
            ProviderAdapterRegistry.layerFromAdapters(providers.map(makeBoxAdapter)),
          ),
        );
  const layerBoxEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(box.environmentId),
    getDescriptor: Effect.succeed(box),
  });
  const layerBoxPeerLinks = PeerMcpClient.layer.pipe(
    Layer.provideMerge(PeerLinks.layer),
    Layer.provide(FetchHttpClient.layer),
  );
  const layerBoxSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
    Layer.provide(layerBoxPeerLinks),
    Layer.provide(layerBoxEnv),
    Layer.provide(FetchHttpClient.layer),
  );
  return Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    Layer.effectDiscard(
      Effect.flatMap(TaskBudgets.TaskBudgets, (budgets) =>
        Deferred.succeed(thread.budgets, budgets),
      ),
    ),
    McpHttpServer.layerThreadToolkit,
    McpHttpServer.layerProjectRegistration,
  ).pipe(
    Layer.provide(DocumentText.layer),
    Layer.provide(layerBoxThreads),
    Layer.provide(layerBoxLaunches),
    Layer.provide(
      Layer.effect(
        ManagedProjectFolders.ManagedProjectFolders,
        Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) =>
          ManagedProjectFolders.ManagedProjectFolders.of({ ...real, namedProjectsRoot: "/p" }),
        ),
      ),
    ),
    Layer.provide(layerBoxProviders),
    Layer.provide(layerBoxAdapters),
    Layer.provide(
      Layer.effect(
        ProjectService.ProjectService,
        Effect.map(ProjectService.ProjectService, (real) =>
          ProjectService.ProjectService.of({
            ...real,
            getById: (id) =>
              Effect.succeed(
                Option.fromNullishOr(projectsForBox.find((project) => project.id === id)),
              ),
            // More than a page, so finding the project with this repository pages.
            listPage: ({ cursor, limit }) =>
              Effect.succeed({
                projects: projectsForBox.slice(cursor, cursor + limit),
                nextCursor: cursor + limit < projectsForBox.length ? cursor + limit : null,
              }),
          }),
        ),
      ),
    ),
    Layer.provide(layerBoxSupport),
    Layer.provide(layerBoxCore),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "remote-delegation", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "remote-delegation", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** The box's only provider: a Claude instance, under its own id. */
const boxClaude: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude-box"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-13T00:00:00.000Z",
  models: [
    { slug: "claude-sonnet-4-6", name: "Claude Sonnet", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapter["Service"];

/**
 * The laptop: a real orchestrator (in-memory SQLite) whose parent thread has
 * a live run, the real orchestrator toolkit, and RemoteDelegation. Built in
 * its own scope so a test can tear it down and build it again on the same
 * database, as a restart does.
 */
const makeLaptop = (
  database: Context.Context<SqlClient.SqlClient>,
  offers: SubscriptionRef.SubscriptionRef<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >,
  /** The laptop's links from before a restart, which keep their sessions there. */
  kept?: Context.Context<Layer.Success<ReturnType<typeof layerLinkingEnvironment>>>,
  /** Runs as each follow attempt here starts, on its follower's fiber. */
  beforeFollow: Effect.Effect<void, Orchestrator.OrchestratorV2Error> = Effect.void,
  workspaceRoot = "/home/me/app",
  /** Lets a test fail an orchestration dispatch, such as recording a remote task. */
  failDispatch?: (command: { readonly type: string; readonly commandId: CommandId }) => boolean,
) =>
  Effect.gen(function* () {
    const linking = kept ?? (yield* layerLinkingEnvironment(laptop).pipe(Layer.build));
    const layerDatabase = Layer.succeedContext(database);
    const layerOrchestrator = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "remote-delegation-laptop" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        {
          databaseLayer: layerDatabase,
          settings: { taskBudgetsEnabled: true },
          runEffectWorker: false,
          continuationRequests: Layer.succeed(
            ProviderContinuationRequests.ProviderContinuationRequests,
            {
              offer: (request) => SubscriptionRef.update(offers, (seen) => [...seen, request]),
              take: Effect.never,
            },
          ),
        },
      ),
    );
    const layerThreads = ThreadManagement.layer.pipe(
      Layer.provideMerge(DocumentText.layer),
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    );
    const laptopProject: Project = {
      id: ProjectId.make("project:laptop"),
      title: "app",
      workspaceRoot,
      // A cold enrichment cache: the project itself reports no identity yet.
      repositoryIdentity: null,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
      deletedAt: null,
    };
    const laptopRepoIdentity: RepositoryIdentity = {
      canonicalKey: "github.com/acme/app",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:acme/app.git",
      },
    };
    const layerHere = McpHttpServer.layerOrchestratorToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(CoordinationBoardService.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(
        RemoteDelegation.layer.pipe(
          Layer.provide(
            Layer.effect(
              ThreadManagement.ThreadManagementService,
              Effect.gen(function* () {
                const threads = yield* ThreadManagement.ThreadManagementService;
                return {
                  ...threads,
                  getThreadEventSequence: (threadId: ThreadId) =>
                    beforeFollow.pipe(Effect.andThen(threads.getThreadEventSequence(threadId))),
                  dispatch: (command) =>
                    failDispatch?.(command) === true
                      ? Effect.fail(
                          new Orchestrator.OrchestratorDispatchError({
                            commandId: command.commandId,
                            commandType: command.type,
                            cause: new Error("record failed for test"),
                          }),
                        )
                      : threads.dispatch(command),
                };
              }),
            ),
          ),
          Layer.provideMerge(PeerForwarding.layer),
          Layer.provide(
            Layer.effect(
              ProjectService.ProjectService,
              Effect.map(ProjectService.ProjectService, (real) =>
                ProjectService.ProjectService.of({
                  ...real,
                  getById: () => Effect.succeedSome(laptopProject),
                }),
              ),
            ),
          ),
          Layer.provide(
            Layer.effect(
              RepositoryIdentityResolver.RepositoryIdentityResolver,
              Effect.map(RepositoryIdentityResolver.RepositoryIdentityResolver, (real) =>
                RepositoryIdentityResolver.RepositoryIdentityResolver.of({
                  ...real,
                  resolve: (cwd) =>
                    Effect.succeed(cwd === "/home/me/app" ? laptopRepoIdentity : null),
                }),
              ),
            ),
          ),
        ),
      ),
      Layer.provide(McpToolkitSupport.layerMcpToolkitSupport),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(NodeCrypto.layer),
      Layer.provideMerge(layerThreads),
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-remote-delegation-laptop-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
      Layer.provide(NodeServices.layer),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    const server = Context.get(here, McpServer.McpServer);
    return {
      links: Context.get(linking, PeerLinks.PeerLinks),
      orchestrator: Context.get(here, Orchestrator.OrchestratorV2),
      remote: Context.get(here, RemoteDelegation.RemoteDelegation),
      boards: Context.get(here, CoordinationBoardService.CoordinationBoardService),
      budgets: Context.get(here, TaskBudgets.TaskBudgets),
      threads: Context.get(here, ThreadManagement.ThreadManagementService),
      projections: Context.get(here, ProjectionStore.ProjectionStoreV2),
      sink: Context.get(here, EventSink.EventSinkV2),
      call: (name: string, args: Record<string, unknown>, scope = parentScope) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          ),
    };
  });

const parentThreadId = ThreadId.make("thread:laptop-parent");
const parentRunId = RunId.make("run:laptop-parent");
const parentRootNode = NodeId.make("node:laptop-parent:root");
const parentScope: McpInvocationContext.McpInvocationScope = {
  environmentId: laptop.environmentId,
  requestNamespace: "provider-session:laptop-parent",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session:laptop-parent",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

/** The laptop's parent thread, mid-turn when its agent delegates. */
const seedParent = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  parentModelSelection: ModelSelection = modelSelection,
  worktreePath: string | null = null,
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make("provider-thread:laptop-parent");
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:laptop"),
      title: "Laptop parent",
      modelSelection: parentModelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath,
    });
    yield* laptopEnv.sink.write({
      commandId: CommandId.make("command:seed:laptop-parent"),
      events: [
        {
          id: EventId.make("event:seed-provider-thread:laptop-parent"),
          type: "provider-thread.updated",
          threadId: parentThreadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: parentThreadId,
            ownerNodeId: parentRootNode,
            nativeThreadRef: { driver, nativeId: "native:laptop-parent", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("event:seed-node:laptop-parent"),
          type: "node.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRootNode,
            threadId: parentThreadId,
            runId: parentRunId,
            parentNodeId: null,
            rootNodeId: parentRootNode,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make("event:seed-run:laptop-parent"),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRunId,
            threadId: parentThreadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection: parentModelSelection,
            providerThreadId,
            userMessageId: MessageId.make("message:seed-user:laptop-parent"),
            rootNodeId: parentRootNode,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
  });

const seedParentConversation = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  texts: {
    readonly userText?: string;
    readonly assistantText?: string;
    readonly commandId?: string;
    readonly eventPrefix?: string;
  } = {},
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make("provider-thread:laptop-parent");
    const commandId = texts.commandId ?? "command:seed-parent-conversation";
    const eventPrefix = texts.eventPrefix ?? "event:seed-parent";
    const base = (id: string, ordinal: number) => ({
      id: TurnItemId.make(`turn-item:${id}`),
      threadId: parentThreadId,
      runId: parentRunId,
      nodeId: parentRootNode,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    });
    yield* laptopEnv.sink.write({
      commandId: CommandId.make(commandId),
      events: [
        {
          id: EventId.make(`${eventPrefix}-user`),
          type: "turn-item.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            ...base("parent-user", 1),
            type: "user_message",
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("message:parent-user"),
            inputIntent: "turn_start",
            text: texts.userText ?? "Parent conversation context alpha.",
            attachments: [],
          },
        },
        {
          id: EventId.make(`${eventPrefix}-assistant`),
          type: "turn-item.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            ...base("parent-assistant", 2),
            type: "assistant_message",
            messageId: MessageId.make("message:parent-assistant"),
            text: texts.assistantText ?? "Parent assistant decision beta.",
            streaming: false,
          },
        },
      ],
    });
  });

const seedHistoryThread = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  input: {
    readonly threadId: ThreadId;
    readonly title: string;
    readonly commandPrefix: string;
    readonly text: string;
  },
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make(`provider-thread:${input.threadId}`);
    const runId = RunId.make(`run:${input.threadId}`);
    const rootNodeId = NodeId.make(`node:root:${input.threadId}`);
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`${input.commandPrefix}:create`),
      threadId: input.threadId,
      projectId: ProjectId.make("project:laptop"),
      title: input.title,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* laptopEnv.sink.write({
      commandId: CommandId.make(`${input.commandPrefix}:seed`),
      events: [
        {
          id: EventId.make(`${input.commandPrefix}:provider-thread`),
          type: "provider-thread.updated",
          threadId: input.threadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: input.threadId,
            ownerNodeId: rootNodeId,
            nativeThreadRef: { driver, nativeId: `native:${input.threadId}`, strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`${input.commandPrefix}:node`),
          type: "node.updated",
          threadId: input.threadId,
          runId,
          nodeId: rootNodeId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: rootNodeId,
            threadId: input.threadId,
            runId,
            parentNodeId: null,
            rootNodeId,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make(`${input.commandPrefix}:run`),
          type: "run.updated",
          threadId: input.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId: input.threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`message:${input.commandPrefix}:user`),
            rootNodeId,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        {
          id: EventId.make(`${input.commandPrefix}:user-turn`),
          type: "turn-item.updated",
          threadId: input.threadId,
          runId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`turn-item:${input.commandPrefix}:user`),
            threadId: input.threadId,
            runId,
            nodeId: rootNodeId,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make(`message:${input.commandPrefix}:user`),
            inputIntent: "turn_start",
            text: input.text,
            attachments: [],
          },
        },
        {
          id: EventId.make(`${input.commandPrefix}:assistant-turn`),
          type: "turn-item.updated",
          threadId: input.threadId,
          runId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`turn-item:${input.commandPrefix}:assistant`),
            threadId: input.threadId,
            runId,
            nodeId: rootNodeId,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make(`message:${input.commandPrefix}:assistant`),
            text: `${input.text} reply`,
            streaming: false,
          },
        },
      ],
    });
  });

const delegateToBox = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>) =>
  laptopEnv
    .call("delegate_task", {
      task: "Run the full suite on the box.",
      target: {
        environmentId: box.environmentId,
        providerInstanceId: instanceId,
        model: "gpt-5.4",
      },
      mode: "async",
      clientRequestId: "suite-on-box",
    })
    .pipe(
      Effect.map((result) => {
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        return result.structuredContent as {
          taskId: NodeId;
          status: string;
          childThreadId: null;
          remoteChild: { environmentId: string; threadId: ThreadId; label: string };
          link?: string;
        };
      }),
    );

/** Waits until the task here has the result its thread there ended with. */
const taskResult = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>, taskId: NodeId) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.result !== null,
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

const captureThreadReads = (
  nativeFetch: typeof globalThis.fetch,
  /** True drops the read; a message refuses it as an invalid call. */
  dropRead?: (input: OrchestratorMcpThreadReadInput) => boolean | string | undefined,
) => {
  const reads: Array<OrchestratorMcpThreadReadInput> = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
    if (body?.startsWith("{")) {
      const rpc: {
        id?: number | string;
        method?: string;
        params?: { name?: string; arguments?: OrchestratorMcpThreadReadInput };
      } = JSON.parse(body);
      if (
        rpc.method === "tools/call" &&
        rpc.params?.name === "t3_thread_read" &&
        rpc.params.arguments !== undefined
      ) {
        reads.push(rpc.params.arguments);
        const dropped = dropRead?.(rpc.params.arguments);
        if (typeof dropped === "string") {
          const error = { code: -32602, message: dropped };
          return Promise.resolve(Response.json({ jsonrpc: "2.0", id: rpc.id, error }));
        }
        if (dropped) {
          return Promise.resolve(new Response(null, { status: 503 }));
        }
      }
    }
    return nativeFetch(input, init);
  };
  return { reads, fetch };
};

const setupDelegation = (options?: {
  readonly access?: AuthMcpClientAccess;
  readonly parentModelSelection?: ModelSelection;
  readonly startRemote?: boolean;
  readonly workspaceRoot?: string;
  readonly failDispatch?: (command: {
    readonly type: string;
    readonly commandId: CommandId;
  }) => boolean;
}) =>
  Effect.gen(function* () {
    const thread = yield* makeBoxThread;
    const b = yield* serveBox(thread);
    const offers = yield* SubscriptionRef.make<
      ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
    >([]);
    const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
    const a = yield* makeLaptop(
      database,
      offers,
      undefined,
      Effect.void,
      options?.workspaceRoot,
      options?.failDispatch,
    );
    if (options?.startRemote) yield* a.remote.start();
    yield* linkTo(a.links, b, options?.access ?? "full-access");
    yield* seedParent(a, options?.parentModelSelection, options?.workspaceRoot ?? null);
    return { thread, b, offers, database, a };
  });

it.effect("a task delegated to the box wakes the laptop's parent when it ends there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, offers, a } = yield* setupDelegation();

      const delegated = yield* delegateToBox(a);
      expect(delegated).toMatchObject({
        status: "running",
        childThreadId: null,
        remoteChild: { environmentId: box.environmentId, label: "Box" },
      });
      // The box launched it in the project with the same repository.
      expect(yield* Ref.get(thread.launched)).toBe(delegated.remoteChild.threadId);
      // Its link opens the thread there, so the parent can mention it like any other.
      expect(delegated.link).toBe(
        `[Laptop parent](t3-thread://v2/${box.environmentId}/${delegated.remoteChild.threadId})`,
      );
      // ...naming the parent here, so the thread there links back to it.
      expect(yield* Ref.get(thread.delegatedFrom)).toEqual({
        environmentId: laptop.environmentId,
        threadId: parentThreadId,
        title: "Laptop parent",
      });
      // A retry with the same key launches nothing new and records nothing new.
      const retried = yield* delegateToBox(a);
      expect(retried.taskId).toBe(delegated.taskId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);

      // Its provider there has not started the turn yet.
      yield* Ref.set(thread.status, "starting");
      const starting = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(starting.structuredContent).toMatchObject({
        status: "starting",
        workState: "working",
      });
      yield* Ref.set(thread.status, "running");

      const historyReads: Array<string> = [];
      const historyTracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /\bSELECT\s+payload_json\s+FROM orchestration_v2_projection_(?:runs|context_transfers)\b/i.test(
                query,
              )
            ) {
              historyReads.push(query);
            }
          };
          return span;
        },
      });
      const running = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(historyTracer));
      expect(running.structuredContent).toMatchObject({
        taskId: delegated.taskId,
        childThreadId: null,
        remoteChild: delegated.remoteChild,
        status: "running",
        workState: "working",
        summary: null,
        hasPendingQuestion: false,
        pendingApproval: null,
      });
      // A running task there needs its local row, not the parent's run or transfer history.
      expect(historyReads).toEqual([]);

      yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "All 412 tests pass on the box." });
      // The parent's live run claims the result, as for a child here.
      const parentRun = (yield* a.orchestrator.getThreadProjection(parentThreadId)).runs.find(
        (run) => run.id === parentRunId,
      );
      expect(parentRun?.delegatedCompletion?.delivery?.taskIds).toEqual([delegated.taskId]);
      // The wake is offered after the result commits, so the result can be seen first.
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);

      const messageReads: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /SELECT[\s\S]*FROM orchestration_v2_projection_messages/i.test(query)
            ) {
              messageReads.push(query);
            }
          };
          return span;
        },
      });
      const status = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(tracer));
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        summary: "All 412 tests pass on the box.",
        latestTerminalStatus: "completed",
        latestTerminalSummary: null,
      });
      // Delivery validation still reads messages; choosing the observer does not need another read.
      expect(messageReads).toHaveLength(2);
      expect(messageReads.filter((query) => !/\bmessage_id\s+IN\b/i.test(query))).toHaveLength(1);
      const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
        state: "acknowledged",
        observedByRunId: parentRunId,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "sends fork_parent context to the box as a bounded handoff block and records its source",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation();
        yield* seedParentConversation(a);
        const request = {
          task: "Continue from the laptop context.",
          contextMode: "fork_parent" as const,
          contextMaxTokens: 2_048,
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          mode: "async" as const,
          clientRequestId: "fork-parent-on-box",
        };
        const result = yield* a.call("delegate_task", request);
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        const message = yield* Ref.get(thread.message);
        expect(message).toContain("<delegated_context_handoff");
        expect(message).toContain('mode="fork_parent"');
        expect(message).toContain('source_was_running="true"');
        expect(message).toContain("Parent conversation context alpha.");
        expect(message).toContain("Parent assistant decision beta.");
        expect(message).toContain(`environmentId:"${laptop.environmentId}"`);
        expect(message).toContain("read-only background context");

        const taskId = (result.structuredContent as { taskId: NodeId }).taskId;
        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const task = parent.subagents.find((candidate) => candidate.id === taskId);
        expect(task?.contextSource).toMatchObject({
          mode: "fork_parent",
          sourceThreadId: parentThreadId,
          sourceWasRunning: true,
          tokenBudget: 2_048,
        });
        const status = yield* a.call("task_status", { taskId });
        expect(
          (status.structuredContent as { contextSource?: unknown }).contextSource,
        ).toMatchObject({
          mode: "fork_parent",
          sourceThreadId: parentThreadId,
        });

        const retried = yield* a.call("delegate_task", request);
        expect(retried.isError).toBe(false);
        expect((retried.structuredContent as { taskId: NodeId }).taskId).toBe(taskId);
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "sends fork_thread context from another accessible laptop thread and replays it on retry",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation();
        const sourceThreadId = ThreadId.make("thread:laptop-context-source");
        yield* seedHistoryThread(a, {
          threadId: sourceThreadId,
          title: "Laptop source",
          commandPrefix: "source-context",
          text: "Source thread context gamma.",
        });
        const request = {
          task: "Use the other thread context.",
          contextMode: "fork_thread" as const,
          contextSourceThreadId: sourceThreadId,
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          mode: "async" as const,
          clientRequestId: "fork-thread-on-box",
        };
        const result = yield* a.call("delegate_task", request);
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        const message = yield* Ref.get(thread.message);
        expect(message).toContain('mode="fork_thread"');
        expect(message).toContain(`source_thread_id="${sourceThreadId}"`);
        expect(message).toContain("Source thread context gamma.");
        expect(message).toContain(`environmentId:"${laptop.environmentId}"`);
        const taskId = (result.structuredContent as { taskId: NodeId }).taskId;
        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        expect(
          parent.subagents.find((candidate) => candidate.id === taskId)?.contextSource,
        ).toMatchObject({
          mode: "fork_thread",
          sourceThreadId,
        });
        expect(
          parent.subagents.find((candidate) => candidate.id === taskId)?.contextSource?.tokenBudget,
        ).toBe(8_000);

        const retried = yield* a.call("delegate_task", request);
        expect(retried.isError).toBe(false);
        expect((retried.structuredContent as { taskId: NodeId }).taskId).toBe(taskId);
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "sends a recovery-pointer handoff to the box when every source item exceeds the byte budget",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation();
        yield* seedParentConversation(a, {
          userText: "u".repeat(9_000),
          assistantText: "v".repeat(9_000),
        });
        const result = yield* a.call("delegate_task", {
          task: "Continue from the large parent context.",
          contextMode: "fork_parent",
          contextMaxTokens: 2_048,
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          mode: "async",
          clientRequestId: "fork-parent-recovery-pointer",
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        const message = yield* Ref.get(thread.message);
        expect(message).toContain('<delegated_context_handoff mode="fork_parent"');
        expect(message).toContain('selected_items="0"');
        expect(message).toContain('omitted_items="2"');
        expect(message).toContain("Selected 0 intact items; omitted 2 items.");
        expect(message).toContain("Omitted item IDs");
        expect(message).toContain("turn-item:parent-user");
        const taskId = (result.structuredContent as { taskId: NodeId }).taskId;
        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        expect(
          parent.subagents.find((candidate) => candidate.id === taskId)?.contextSource,
        ).toMatchObject({
          mode: "fork_parent",
          sourceThreadId: parentThreadId,
          selectedItems: 0,
          omittedItems: 2,
          tokenBudget: 2_048,
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "fails explicitly on the box route when contextMaxTokens cannot fit even the coverage header",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a } = yield* setupDelegation();
        const longSourceThreadId = ThreadId.make(`thread:context-too-large-${"x".repeat(5_000)}`);
        yield* seedHistoryThread(a, {
          threadId: longSourceThreadId,
          title: "Long source",
          commandPrefix: "long-context",
          text: "Source context.",
        });
        const result = yield* a.call("delegate_task", {
          task: "Use the long context.",
          contextMode: "fork_thread",
          contextSourceThreadId: longSourceThreadId,
          contextMaxTokens: 2_048,
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          mode: "async",
          clientRequestId: "fork-thread-budget-refusal",
        });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain("invalid_request");
        expect(JSON.stringify(result.content)).toContain("contextMaxTokens budget");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps forked context for a long task on a clean checkout with attach-local-diff", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();
      yield* seedParentConversation(a);
      const task = "x".repeat(75_000);
      const result = yield* a.call("delegate_task", {
        task,
        contextMode: "fork_parent",
        workspaceContextMode: "attach-local-diff",
        target: {
          environmentId: box.environmentId,
          providerInstanceId: instanceId,
          model: "gpt-5.4",
        },
        mode: "async",
        clientRequestId: "fork-context-long-clean",
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      const message = (yield* Ref.get(thread.message)) ?? "";
      expect(message.length).toBeLessThanOrEqual(120_000);
      expect(message).toContain(task);
      expect(message).toContain("<delegated_context_handoff");
      expect(message).toContain("Parent conversation context alpha.");
      expect(message).not.toContain("<local_uncommitted_diff");
      const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(parent.subagents[0]?.contextSource).toMatchObject({
        mode: "fork_parent",
        sourceThreadId: parentThreadId,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "fails explicitly when a non-empty forked context snapshot cannot fit in the remote prompt",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a } = yield* setupDelegation();
        yield* seedParentConversation(a, {
          userText: "/x ".repeat(800),
          assistantText: "/x ".repeat(800),
        });
        const result = yield* a.call("delegate_task", {
          task: "y".repeat(115_748),
          contextMode: "fork_parent",
          workspaceContextMode: "remote-repo-only",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          mode: "async",
          clientRequestId: "fork-context-no-room",
        });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain(
          "leaves no room within the 120,000-character remote message limit to attach the requested forked context snapshot",
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "fails loudly instead of launching cold when ordinary-prose forked context has no room",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a } = yield* setupDelegation();
        yield* seedParentConversation(a);
        const result = yield* a.call("delegate_task", {
          task: "y".repeat(119_500),
          contextMode: "fork_parent",
          workspaceContextMode: "remote-repo-only",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          mode: "async",
          clientRequestId: "fork-context-normal-prose-no-room",
        });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain("invalid_request");
        expect(JSON.stringify(result.content)).toContain(
          "leaves no room within the 120,000-character remote message limit to attach the requested forked context snapshot",
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "reserves the actual bounded snapshot size so a small dirty diff and forked context both fit",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const repo = yield* fs.makeTempDirectoryScoped({ prefix: "t3-remote-fork-diff-" });
        const git = yield* GitVcsDriver.GitVcsDriver;
        const runGit = (args: ReadonlyArray<string>) =>
          git.execute({ operation: "test.setupRepo", cwd: repo, args });
        yield* runGit(["init", "-b", "main"]);
        yield* fs.writeFileString(`${repo}/app.ts`, "export const value = 1;\n");
        yield* runGit(["add", "app.ts"]);
        yield* runGit(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init"]);
        yield* fs.writeFileString(`${repo}/app.ts`, "export const value = 2;\n");

        const { thread, a } = yield* setupDelegation({ workspaceRoot: repo });
        yield* seedParentConversation(a, {
          userText: "Parent context alpha.",
          assistantText: "Parent decision beta.",
        });
        const task = "x".repeat(100_000);
        const result = yield* a.call("delegate_task", {
          task,
          contextMode: "fork_parent",
          workspaceContextMode: "attach-local-diff",
          target: {
            environmentId: box.environmentId,
            projectId: boxProject,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          mode: "async",
          clientRequestId: "fork-context-long-dirty",
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        const message = (yield* Ref.get(thread.message)) ?? "";
        expect(message.length).toBeLessThanOrEqual(120_000);
        expect(message).toContain(task);
        expect(message).toContain("<local_uncommitted_diff");
        expect(message).toContain("+export const value = 2;");
        expect(message).toContain("<delegated_context_handoff");
        expect(message).toContain("Parent context alpha.");
        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        expect(parent.subagents[0]?.attachedLocalDiff).toMatchObject({
          filesChanged: 1,
          truncated: false,
        });
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeHttpServer.layerTest,
          GitVcsDriver.layer.pipe(
            Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-remote-fork-git-" })),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
    ),
);

it.effect("rejects an oversized remote task prompt instead of truncating it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a } = yield* setupDelegation();
      const result = yield* a.call("delegate_task", {
        task: "z".repeat(120_000),
        role: "implementation",
        workspaceContextMode: "remote-repo-only",
        target: {
          environmentId: box.environmentId,
          providerInstanceId: instanceId,
          model: "gpt-5.4",
        },
        mode: "async",
        clientRequestId: "oversized-remote-prompt",
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(
        "leaves no room within the 120,000-character remote message limit",
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("preserves remote observation guards with no active parent run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, offers, a } = yield* setupDelegation();
      const delegated = yield* delegateToBox(a);

      yield* Ref.set(thread.reply, "Remote result remains available.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);
      yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );

      const parent = yield* a.projections.getThreadRecords(parentThreadId, ["runs", "subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(parent.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
      const parentRun = parent.runs.find((run) => run.id === parentRunId);
      if (parentRun === undefined) return yield* Effect.die("The parent run was not seeded.");
      const now = yield* DateTime.now;
      const completedParentRun: OrchestrationV2Run = {
        ...parentRun,
        status: "completed",
        completedAt: now,
      };
      yield* a.sink.write({
        commandId: CommandId.make("command:change-remote-result-observer"),
        events: [
          {
            id: EventId.make("event:change-remote-result-observer"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: completedParentRun.id,
            providerInstanceId: completedParentRun.providerInstanceId,
            occurredAt: now,
            payload: completedParentRun,
          },
        ],
      });

      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.isError).toBe(true);
      expect(status.content).toEqual([
        {
          type: "text",
          text: JSON.stringify({
            _tag: "OrchestratorMcpFailure",
            code: "parent_not_active",
            message: "The calling provider no longer owns an active thread run.",
          }),
        },
      ]);
      const unacknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(unacknowledged.subagents[0]?.result).toBe("Remote result remains available.");
      expect(unacknowledged.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task named only by environment inherits the parent's model, within the link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // An explicit Standard must survive, or a Daybreak default there would replace it.
      const parentModelSelection = {
        ...modelSelection,
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "cyberAccessProgram", value: "standard" },
        ],
      };
      // The parent runs with full access; the link allows less.
      const { thread, a } = yield* setupDelegation({
        access: "auto-accept-edits",
        parentModelSelection,
      });

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      // The parent's model and options, and the link's modes rather than the parent's.
      expect(yield* Ref.get(thread.launchedWith)).toEqual({
        modelSelection: parentModelSelection,
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
      });

      // Asking for more than the link allows is still refused there.
      const broader = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
        runtimeMode: "full-access",
        clientRequestId: "broader",
      });
      expect(broader.isError).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { access: "auto-accept-edits", keepsMode: false },
  { access: "full-access", keepsMode: true },
] as const)(
  "a task inheriting over a $access link carries the parent's agent mode: $keepsMode",
  ({ access, keepsMode }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const effort = { id: "reasoningEffort", value: "high" };
        const mode = { id: "_t3/session-mode", value: "yolo" };
        const { thread, a } = yield* setupDelegation({
          access,
          parentModelSelection: { ...modelSelection, options: [effort, mode] },
        });

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId },
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection.options).toEqual(
          keepsMode ? [effort, mode] : [effort],
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task naming another driver there runs on it with the options saved there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, b } = yield* setupDelegation();
      const saved = {
        instanceId: boxClaude.instanceId,
        model: "claude-sonnet-4-6",
        options: [{ id: "effort", value: "high" }],
      };
      yield* b.settings.updateSettings({ defaultModelSelection: saved });

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: {
          environmentId: box.environmentId,
          driverKind: "claudeAgent",
          model: "claude-sonnet-4-6",
        },
      });
      expect(result.isError).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual(saved);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("follows an open task again after the laptop restarts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // The laptop before the restart delegates, then goes away.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          return yield* delegateToBox(before);
        }),
      );
      // The task finishes on the box while the laptop is down.
      yield* Ref.set(thread.reply, "Finished while you were away.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);

      const after = yield* makeLaptop(database, offers);
      // The link lives in the laptop's own store, so it needs linking again here.
      yield* linkTo(after.links, b, "full-access");
      yield* after.remote.start();
      const task = yield* taskResult(after, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "Finished while you were away." });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("fails the task when the box revokes the link, and cancel interrupts it there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, b, a } = yield* setupDelegation();

      const cancelled = yield* delegateToBox(a);
      const cancel = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        reason: "Not needed",
      });
      expect(cancel.structuredContent).toEqual({
        taskId: cancelled.taskId,
        status: "cancel_requested",
      });
      // Cancelling stops the thread there as Stop does: its queue and its own tasks too.
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      expect(yield* taskResult(a, cancelled.taskId)).toMatchObject({ status: "cancelled" });

      // Cancelling again, once the result is in, still stops what came after it there.
      const again = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        clientRequestId: "cancel-again",
      });
      expect(again.structuredContent).toEqual({ taskId: cancelled.taskId, status: "cancelled" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);
      // ...and a retry of that cancel stops nothing new.
      yield* a.call("task_cancel", { taskId: cancelled.taskId, clientRequestId: "cancel-again" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);

      // A second task, then the box revokes the link before it ends.
      const revoked = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          clientRequestId: "second",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      const [session] = yield* b.linkedSessions;
      yield* b.auth.revokeSession(session!.sessionId);
      yield* Deferred.succeed(thread.finished, undefined);
      const failed = yield* taskResult(a, revoked.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toBe(
        "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task's result is its own run's whole last reply, not a later run's", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();

      const result = yield* a.call("delegate_task", {
        task: "Review the diff.",
        role: "review",
        target: { environmentId: box.environmentId },
        clientRequestId: "review-on-box",
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      const { taskId } = result.structuredContent as { taskId: NodeId };
      // The role reaches the thread there, as it does a child here.
      expect(yield* Ref.get(thread.message)).toBe(
        "Act as the review sub-agent for this task.\n\nReview the diff.",
      );

      // A reply longer than one read, then a later run's reply on the same thread.
      const long = "x".repeat(45_000);
      yield* Ref.set(thread.reply, long);
      yield* Ref.set(thread.laterReply, "Someone else asked a follow-up.");
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, taskId);
      expect(task?.status).toBe("completed");
      expect(task?.result).toBe(
        `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${long}`,
      );
      const status = yield* a.call("task_status", { taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: "gpt-5.4-mini",
      });
      // Every wait was for the run the launch started.
      const waits = yield* Ref.get(thread.waitedFor);
      expect(waits.length).toBeGreaterThan(0);
      expect(waits.every((runId) => runId === boxRunId)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task whose thread there waits on its own task ends with the answer after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();
      const delegated = yield* delegateToBox(a);

      // The task's run there ends after delegating a review of its own.
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.reply, "Started a review; I will answer when it reports.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, delegated.taskId).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");

      // The review reports and wakes the thread there, whose next run answers.
      yield* Ref.set(thread.laterReply, "The review found two issues; both are fixed.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "The review found two issues; both are fixed.",
      });
      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: null,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the same key from another provider session is another task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a } = yield* setupDelegation();

      const first = yield* delegateToBox(a);
      const later = yield* a.call(
        "delegate_task",
        {
          task: "Run the full suite on the box.",
          target: { environmentId: box.environmentId },
          clientRequestId: "suite-on-box",
        },
        { ...parentScope, requestNamespace: "provider-session:laptop-parent-2" },
      );
      expect(later.isError, JSON.stringify(later.content)).toBe(false);
      const second = later.structuredContent as {
        taskId: NodeId;
        remoteChild: { threadId: ThreadId };
      };
      expect(second.taskId).not.toBe(first.taskId);
      expect(second.remoteChild.threadId).not.toBe(first.remoteChild.threadId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reports the failed remote run's error instead of its earlier reply", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, offers, a } = yield* setupDelegation();
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "Working before the provider failed.");
      const error = "Provider failed: authentication expired on the destination.";
      yield* Ref.set(thread.error, error);
      yield* Ref.set(thread.status, "failed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "failed",
        result: error,
      });
      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.structuredContent).toMatchObject({
        status: "failed",
        summary: error,
        latestTerminalStatus: "failed",
        latestTerminalSummary: null,
      });
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["tail-error", "middle-error", "reply-fallback", "cancel-refill"] as const)(
  "reads a failed task through full activity pages (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const { thread, a } = yield* setupDelegation();
          const delegated = yield* delegateToBox(a);
          const result = `Provider details: ${"detail ".repeat(8_000)}end.`;
          const middle = scenario !== "tail-error";
          const ownType = scenario === "reply-fallback" ? "assistant_message" : "error";
          const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
            Array.from({ length: count }, (_, index) => ({
              id: TurnItemId.make(`${prefix}:${index}`),
              runId,
              text: "discarded history ".repeat(120),
              type: "assistant_message",
            }));
          const timeline: Array<TimelineEntry> = [
            ...history(middle ? 150 : 300, boxRunId, "before"),
            { id: TurnItemId.make("selected"), runId: boxRunId, text: result, type: ownType },
            ...(middle ? history(200, boxLaterRunId, "later") : []),
            {
              id: TurnItemId.make("other-error"),
              runId: boxLaterRunId,
              text: "Wrong run",
              type: "error",
            },
          ];
          yield* Ref.set(thread.timeline, timeline);
          yield* Ref.set(thread.pageSize, 100);
          yield* Ref.set(thread.status, "failed");
          if (scenario === "cancel-refill") yield* Ref.set(thread.holdRefill, true);
          yield* Deferred.succeed(thread.finished, undefined);
          if (scenario === "cancel-refill") {
            yield* Deferred.await(thread.readStarted);
            yield* a.threads.stopDelegatedTasks({
              threadId: parentThreadId,
              commandId: CommandId.make("command:stop:mid-refill"),
            });
            yield* Deferred.succeed(thread.releaseRead, undefined);
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
            yield* Deferred.await(thread.interruptedOnce);
            expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
          } else {
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
              status: "failed",
              result,
            });
          }
          const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
          expect(pages[0]).toMatchObject({ view: "activity", maxCharsPerItem: 20_000 });
          // Only the newest page carries whole texts; a result further back is read on its own.
          for (const read of pages.slice(1)) expect(read.maxCharsPerItem).toBe(1);
          const cursors = pages.map((read) => read.beforePosition ?? -1);
          expect(cursors[0]).toBe(Number.MAX_SAFE_INTEGER);
          expect(cursors).toEqual([...new Set(cursors)].sort((left, right) => right - left));
          if (scenario === "tail-error") expect(pages).toHaveLength(1);
          const refills = reads.filter((read) => read.itemId !== undefined);
          expect(refills[0]).toMatchObject({ itemId: "selected", textOffset: middle ? 1 : 20_000 });
          if (scenario !== "cancel-refill") expect(refills).toHaveLength(middle ? 3 : 2);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }),
);

const refusals = {
  "older-peer":
    "Invalid parameters for tool 't3_thread_read': Unknown argument \"beforePosition\". Accepted arguments: threadId, afterPosition.",
  "oldest-peer":
    "Invalid parameters for tool 't3_thread_read': Expected no excess property\n  at [\"beforePosition\"]",
};

it.effect.each([
  "terminal",
  "long",
  "later-run",
  "late-item",
  "growing",
  "shrinking",
  "cancel",
  "no-run",
  "interrupted",
  "older-peer",
  "oldest-peer",
] as const)("reads a task's reply from the newest page back (%s)", (scenario) =>
  Effect.gen(function* () {
    const refusal =
      scenario === "older-peer" || scenario === "oldest-peer" ? refusals[scenario] : undefined;
    const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch, (input) =>
      input.beforePosition === undefined ? undefined : refusal,
    );
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation();
        const result =
          scenario === "long"
            ? `Complete ${"detail ".repeat(12_000)}end.`
            : "Authoritative result.";
        const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
          Array.from({ length: count }, (_, index) => ({
            id: TurnItemId.make(`${prefix}:${index}`),
            runId,
            text: "History",
            type: "assistant_message",
          }));
        const last = ["terminal", "long", "no-run", "interrupted"].includes(scenario);
        const timeline: Array<TimelineEntry> = [
          ...history(150, boxRunId, "before"),
          {
            id: TurnItemId.make("selected"),
            runId: scenario === "no-run" ? boxLaterRunId : boxRunId,
            text: result,
            type: "assistant_message",
          },
          // One full page, so the reply is the first item of the next.
          ...(last ? [] : history(scenario === "late-item" ? 10 : 200, boxLaterRunId, "later")),
        ];
        yield* Ref.set(thread.timeline, timeline);
        yield* Ref.set(thread.pageSize, scenario === "late-item" ? 10 : 100);
        const changed =
          scenario === "growing"
            ? [...timeline, ...history(101, boxLaterRunId, "growth")]
            : scenario === "shrinking"
              ? timeline.slice(0, 151)
              : scenario === "late-item"
                ? [...history(1, boxRunId, "late"), ...timeline]
                : undefined;
        if (changed !== undefined) {
          yield* Ref.set(thread.beforeNextPage, Ref.set(thread.timeline, changed));
        }
        if (scenario === "cancel") {
          yield* Ref.set(
            thread.beforeNextPage,
            Effect.gen(function* () {
              yield* Deferred.succeed(thread.readStarted, undefined);
              yield* Deferred.await(thread.releaseRead);
            }),
          );
        }
        if (scenario === "no-run") yield* Ref.set(thread.runless, true);
        const delegated = yield* delegateToBox(a);
        const status = scenario === "interrupted" ? scenario : "completed";
        const modelNote = scenario === "terminal" || scenario === "long";
        if (modelNote) yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
        yield* Ref.set(thread.status, status);
        yield* Deferred.succeed(thread.finished, undefined);
        if (scenario === "cancel") {
          yield* Deferred.await(thread.readStarted);
          yield* a.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:next-page"),
          });
          yield* Deferred.succeed(thread.releaseRead, undefined);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
          yield* Deferred.await(thread.interruptedOnce);
          expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
        } else {
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
            status,
            result: modelNote
              ? `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${result}`
              : result,
          });
        }
        const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
        const cursors = pages.map((read) => read.beforePosition);
        expect(cursors[0]).toBe(Number.MAX_SAFE_INTEGER);
        if (last) expect(pages).toHaveLength(1);
        if (refusal !== undefined) {
          // Asked once, then scanned from the start with the cursor every peer accepts.
          expect(cursors.slice(1).every((cursor) => cursor === undefined)).toBe(true);
          expect(pages.at(1)?.afterPosition).toBe(0);
        }
        // Positions that moved between two pages start the read over.
        const restarts = cursors.filter((cursor) => cursor === Number.MAX_SAFE_INTEGER).length;
        expect(restarts).toBe(scenario === "late-item" || scenario === "shrinking" ? 2 : 1);
        const refills = reads.filter((read) => read.itemId !== undefined);
        if (scenario === "long")
          expect(refills.map((read) => read.textOffset)).toEqual([20_000, 40_000, 60_000, 80_000]);
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  }),
);

it.effect("fails the task when its thread there is gone, or the link here is", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();

      yield* Ref.set(thread.gone, true);
      const gone = yield* delegateToBox(a);
      const failed = yield* taskResult(a, gone.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toContain("was not found");

      // The link is forgotten here while the task runs there.
      yield* Ref.set(thread.gone, false);
      const forgotten = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: { environmentId: box.environmentId },
          clientRequestId: "forgotten",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      yield* a.links.unlink(box.environmentId);
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const unlinked = yield* taskResult(a, forgotten.taskId);
      expect(unlinked?.status).toBe("failed");
      expect(unlinked?.result).toContain("not linked to");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancel ends the task here even when the link is gone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();

      const delegated = yield* delegateToBox(a);
      yield* Deferred.await(thread.waitStarted);
      yield* a.links.unlink(box.environmentId);
      const cancel = yield* a.call("task_cancel", { taskId: delegated.taskId });
      expect(cancel.structuredContent).toEqual({
        taskId: delegated.taskId,
        status: "cancel_requested",
      });
      const task = yield* taskResult(a, delegated.taskId);
      expect(task?.status).toBe("cancelled");
      expect(task?.result).toContain("could not be stopped in Box");
      expect(yield* Ref.get(thread.interrupted)).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stopping the parent stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();

      const delegated = yield* delegateToBox(a);
      // What the delegated-tasks.stop effect runs once the parent's Stop commits.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent"),
        reason: "User stopped",
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "interrupted",
        result: "Stopped with its parent: User stopped",
      });
      // The follower sees it ended here and stops it there.
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the parent's Stop queues stopping a task that runs only there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { database, a } = yield* setupDelegation();

      yield* delegateToBox(a);
      yield* a.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:thread-stop:remote-only"),
        threadId: parentThreadId,
        reason: "User stopped",
      });
      const sql = Context.get(database, SqlClient.SqlClient);
      const outbox = yield* sql<{ readonly effect_type: string }>`
        SELECT effect_type
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${parentThreadId}
      `;
      expect(outbox.some((row) => row.effect_type === "delegated-tasks.stop")).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A follower retry schedule the test steps: each failed attempt is offered, then waits for `retry`. */
const steppedRetries = Effect.gen(function* () {
  const failed = yield* Queue.unbounded<void>();
  const retry = yield* Queue.unbounded<void>();
  const schedule = Schedule.forever.pipe(
    Schedule.tap(() => Queue.offer(failed, undefined).pipe(Effect.andThen(Queue.take(retry)))),
  );
  return { failed, retry, schedule };
});

it.effect("a follower that keeps hitting defects fails the task and wakes the parent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const attempts = yield* Ref.make(0);
      // The defect carries internal detail that the task's result must not.
      const beforeFollow = Ref.update(attempts, (count) => count + 1).pipe(
        Effect.andThen(Effect.die(new Error("A follow attempt hit a bug: defect-detail-4f1c9e"))),
      );
      const a = yield* makeLaptop(database, offers, undefined, beforeFollow).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* Queue.take(retries.failed).pipe(
        Effect.andThen(Queue.offer(retries.retry, undefined)),
        Effect.forever,
        Effect.forkScoped,
      );

      const delegated = yield* delegateToBox(a);
      const task = yield* taskResult(a, delegated.taskId);
      expect(yield* Ref.get(attempts)).toBe(3);
      expect(task?.status).toBe("failed");
      expect(task?.result).toContain(delegated.remoteChild.threadId);
      expect(task?.result).not.toContain("defect-detail-4f1c9e");
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** Waits until the task here records that the `stopCount`th Stop after its result reached there. */
const stoppedThere = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  taskId: NodeId,
  // `null` for a cancel's stop, which carries no count.
  stopCount: number | null = 1,
) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.remoteChild?.stoppedThere === true &&
          stored.event.payload.remoteChild.stopCount === (stopCount ?? undefined),
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

it.effect("stopping the parent stops follow-up work on a task there that has its result", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation({ startRemote: true });
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "All green.",
      });

      // The parent sends the thread there a follow-up, which starts a run there as a new task.
      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
      expect(yield* Ref.get(thread.sent)).toEqual(["Now run the slow suite too."]);
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-after-result"),
      });
      // The thread there is stopped as Stop does, for each task, and the first keeps its result.
      const task = yield* stoppedThere(a, delegated.taskId);
      expect(yield* stoppedThere(a, followUpId, null)).toMatchObject({ status: "interrupted" });
      expect((yield* Ref.get(thread.stops)).toSorted()).toEqual([
        "delegated-tasks",
        "delegated-tasks",
        "thread.stop",
        "thread.stop",
      ]);
      expect(task).toMatchObject({ status: "completed", result: "All green." });
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);

      // A second Stop owes a second stop there, not a replay of the first.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-again"),
      });
      expect(yield* stoppedThere(a, delegated.taskId, 2)).toMatchObject({ status: "completed" });
      expect(yield* stoppedThere(a, followUpId, 1)).toMatchObject({ status: "interrupted" });
      expect(yield* Ref.get(thread.interrupted)).toBe(4);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "checks every linked start against reconciled owner usage without interrupting the live turn",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation({ startRemote: true });
        const owner = a.budgets;
        const executor = yield* Deferred.await(thread.budgets);
        const now = yield* DateTime.now;
        const request = (id: ThreadId, name: string) => ({
          thread: makeThread(id, now),
          run: makeRun(id, RunId.make(name), now, { rootNodeId: NodeId.make("node:" + name) }),
          attempt: { id: RunAttemptId.make("attempt:" + name), reason: "initial" as const },
          automaticRetry: false,
        });
        const usage = (input: ReturnType<typeof request>, tokens: number) => ({
          sequence: 1,
          commandId: null,
          event: {
            ...runEvent("usage", "run.updated", input.run),
            type: "provider-turn.updated" as const,
            payload: {
              id: ProviderTurnId.make("turn:" + input.run.id),
              nodeId: input.run.rootNodeId!,
              providerThreadId: ProviderThreadId.make("provider:" + input.run.id),
              runAttemptId: input.attempt.id,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running" as const,
              startedAt: now,
              completedAt: null,
              turnTokenUsage: {
                usageScope: "main_agent" as const,
                usageStatus: "complete" as const,
                hasSubagents: false,
                inputTokens: tokens,
                outputTokens: 0,
                reportedCostUsd: tokens / 1000,
              },
            },
          },
        });
        yield* owner.change({
          threadId: parentThreadId,
          revision: 0,
          action: { type: "set", overrides: { tokens: 1000, agents: 2, retries: 1 }, restore: [] },
        });
        const parent = request(parentThreadId, "parent");
        expect(yield* owner.begin(parent)).toBeNull();
        yield* owner.record([usage(parent, 600)]);
        const delegated = yield* delegateToBox(a);
        const id = delegated.remoteChild.threadId;
        const delegatedFrom = yield* Ref.get(thread.delegatedFrom);
        expect(delegatedFrom?.budgetAdmission).toBe(true);
        const child = request(id, "child");
        expect(
          yield* executor.begin({
            ...child,
            thread: { ...child.thread, delegatedFrom: delegatedFrom! },
          }),
        ).toBeNull();
        expect(yield* executor.begin({ ...child, retryOrdinal: 2 })).toBeNull();
        expect(yield* owner.begin({ ...parent, retryOrdinal: 2 })).not.toBeNull();
        expect(yield* executor.begin({ ...child, retryOrdinal: 3 })).not.toBeNull();
        yield* owner.change({
          threadId: parentThreadId,
          revision: 1,
          action: { type: "extend", amounts: { retries: 1 } },
        });
        expect(
          yield* owner.admitRemote(
            parentThreadId,
            { environmentId: box.environmentId, threadId: id },
            {
              id: "interrupted-before-commit",
              action: "retries",
              reserve: true,
            },
          ),
        ).toBe(true);
        expect(yield* owner.check(parentThreadId, "retries")).not.toBeNull();
        for (const tokens of [100, 250, 400]) {
          yield* executor.record([usage(child, tokens)]);
          expect((yield* executor.check(id)) === null).toBe(tokens < 400);
          expect((yield* budgetSnapshot(a)).used.tokens).toBe(600 + tokens);
        }
        expect(yield* executor.begin(request(id, "later"))).not.toBeNull();
        expect(yield* executor.reserveRemote(id, "another")).not.toBeNull();
        const nested = request(ThreadId.make("grandchild"), "nested");
        expect(
          yield* executor.begin({
            ...nested,
            thread: {
              ...nested.thread,
              lineage: {
                parentThreadId: id,
                rootThreadId: id,
                relationshipToParent: "subagent",
              },
            },
          }),
        ).not.toBeNull();
        expect(yield* Ref.get(thread.interrupted)).toBe(0);
        yield* executor.record([
          usage(child, 450),
          { sequence: 2, commandId: null, event: runEvent("done", "run.updated", child.run) },
        ]);
        yield* Ref.set(thread.reply, "Finished.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "Finished.",
        });
        expect(yield* budgetSnapshot(a)).toMatchObject({
          status: "draining",
          inFlight: 1,
          used: { tokens: 1050, usd: 1.05, retries: 1, agents: 1 },
          members: [
            { threadId: parentThreadId, tokens: 600 },
            { environmentId: box.environmentId, threadId: id, tokens: 450 },
          ],
        });
        yield* owner.change({
          threadId: parentThreadId,
          revision: 2,
          action: { type: "extend", amounts: { tokens: 100 } },
        });
        yield* owner.record([
          { sequence: 3, commandId: null, event: runEvent("done", "run.updated", parent.run) },
        ]);
        expect(yield* owner.check(parentThreadId, "retries")).toBeNull();
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "charges one remote child across follow-ups and checks the parent before forwarding",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation({ startRemote: true });
        yield* a.budgets.change({
          threadId: parentThreadId,
          revision: 0,
          action: { type: "set", overrides: { agents: 1, tokens: 150 }, restore: [] },
        });
        const delegated = yield* delegateToBox(a);
        const child = {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
        };
        const report = (tokens: number) =>
          a.budgets.reportRemote(parentThreadId, child, {
            tokens,
            usd: tokens / 1000,
            incompleteTokens: false,
            incompleteCost: false,
          });
        yield* report(100);
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);
        const send = (message: string) => a.call("t3_thread_send", { ...child, message });
        const sent = yield* send("Continue");
        expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
        yield* report(150);
        yield* report(100);
        const snapshot = Option.getOrThrow(
          yield* Stream.runHead(a.budgets.subscribe(parentThreadId)),
        )[0]!;
        yield* Deferred.succeed(thread.laterFinished, undefined);
        yield* taskResult(a, (sent.structuredContent as { taskId: NodeId }).taskId);
        expect(snapshot.used).toMatchObject({ agents: 1, tokens: 150, usd: 0.15 });
        expect(snapshot.status).toBe("draining");
        expect((yield* send("Over budget")).isError).toBe(true);
        yield* a.budgets.change({ threadId: parentThreadId, revision: 1, action: { type: "end" } });
        expect((yield* send("After end")).isError).toBe(true);
        expect(yield* Ref.get(thread.sent)).toEqual(["Continue"]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "follows a board wake on a finished remote child and blocks further sends after budget end",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a, database } = yield* setupDelegation({ startRemote: true });
        const delegated = yield* delegateToBox(a);
        const board = yield* a.boards.setupBoard({
          ownerThreadId: parentThreadId,
          guardrails: { targetCooldownSeconds: 0 },
          members: [
            {
              handle: "reviewer",
              environmentId: box.environmentId,
              threadId: delegated.remoteChild.threadId,
            },
            {
              handle: "outside",
              environmentId: box.environmentId,
              threadId: ThreadId.make("untracked"),
            },
          ],
        });
        const wake = (body: string, handle = "reviewer") =>
          Effect.gen(function* () {
            const post = yield* a.boards.postMessage(
              { boardId: board.boardId, body, mentions: [BoardMemberHandle.make(handle)] },
              handle === "outside"
                ? { type: "user" }
                : {
                    type: "agent",
                    environmentId: box.environmentId,
                    threadId: ThreadId.make("untracked"),
                  },
            );
            yield* a.boards.drainWakes();
            const state = yield* a.boards.getBoardForThread(parentThreadId);
            return state.board?.messages.find((m) => m.seq === post.seq)?.wakes[0];
          });
        expect(yield* wake("Untracked", "outside")).toMatchObject({
          status: "failed",
          reason: "untracked_remote_budget",
        });
        expect(yield* wake("Before completion")).toMatchObject({
          status: "skipped_already_working",
        });
        expect(yield* Ref.get(thread.sent)).toHaveLength(0);
        const sql = Context.get(database, SqlClient.SqlClient);
        // The parent has a fresh run, but its previous Stop is still in the worker queue.
        yield* sql`INSERT INTO orchestration_v2_effect_outbox
          (effect_id, command_id, thread_id, effect_type, payload_json, status, available_at, created_at, updated_at)
          VALUES ('stop-board', 'stop-parent', ${parentThreadId}, 'delegated-tasks.stop', '{}',
            'running', '2026-01-01', '2026-01-01', '2026-01-01')`;
        expect(yield* wake("Check again")).toMatchObject({ status: "queued" });
        expect(yield* Ref.get(thread.sent)).toHaveLength(0);
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);
        yield* sql`UPDATE coordination_board_wake_outbox SET next_attempt_at = created_at WHERE status = 'pending'`;
        yield* a.boards.drainWakes();
        expect(yield* Ref.get(thread.sent)).toHaveLength(0);
        yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded' WHERE effect_id = 'stop-board'`;
        yield* sql`UPDATE coordination_board_wake_outbox SET next_attempt_at = created_at WHERE status = 'pending'`;
        yield* a.boards.drainWakes();
        const retried = yield* a.boards.getBoardForThread(parentThreadId);
        expect(
          retried.board?.messages.find((m) => m.body === "Check again")?.wakes[0],
        ).toMatchObject({
          status: "dispatched",
        });
        expect(yield* Ref.get(thread.lastSender)).toMatchObject({
          environmentId: laptop.environmentId,
          threadId: parentThreadId,
        });
        expect((yield* Ref.get(thread.sent))[0]).toContain("from @outside");
        const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
        expect(tasks).toHaveLength(2);
        const followUp = tasks.find((task) => task.id !== delegated.taskId)!;
        expect(followUp.remoteChild?.threadId).toBe(delegated.remoteChild.threadId);
        yield* Deferred.succeed(thread.laterFinished, undefined);
        yield* taskResult(a, followUp.id);
        yield* a.orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("command:thread-stop:board-owner"),
          threadId: parentThreadId,
          reason: "User stopped",
        });
        expect(yield* wake("After stop")).toMatchObject({
          status: "failed",
          reason: "owner_stopped",
        });
        yield* a.budgets.change({ threadId: parentThreadId, revision: 0, action: { type: "end" } });
        expect(yield* wake("After end")).toMatchObject({
          status: "failed",
          reason: "task_budget",
        });
        expect(yield* Ref.get(thread.sent)).toHaveLength(1);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up sent after the parent's own run ended is still a task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, offers, a } = yield* setupDelegation({ startRemote: true });
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      // The parent's turn ends, while a background agent of its own still holds its credential.
      const now = yield* DateTime.now;
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const run = projection.runs.find((candidate) => candidate.id === parentRunId)!;
      yield* a.sink.write({
        commandId: CommandId.make("command:seed:laptop-parent-ended"),
        events: [
          {
            id: EventId.make("event:seed-background-agent:laptop-parent"),
            type: "provider-thread.updated",
            threadId: parentThreadId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...projection.providerThreads[0]!,
              pendingBackgroundTasks: [{ taskId: "native-agent", kind: "subagent" }],
              updatedAt: now,
            },
          },
          {
            id: EventId.make("event:seed-run-ended:laptop-parent"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: parentRootNode,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });

      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUp = sent.structuredContent as { taskId?: NodeId };
      expect(followUp.taskId, JSON.stringify(followUp)).toBeDefined();
      expect(followUp.taskId).not.toContain("%25");
      expect(followUp.taskId!.length).toBeLessThan(100);
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.find((task) => task.id === followUp.taskId)).toMatchObject({
        runId: parentRunId,
        status: "running",
      });

      // Its run there ends with its own reply, and the parent wakes for it.
      const wakes = (
        seen: ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>,
      ) => seen.filter((offer) => offer.threadId === parentThreadId).length;
      const wokenBefore = wakes(yield* SubscriptionRef.get(offers));
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, followUp.taskId!)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => wakes(seen) > wokenBefore),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up is still a task when an old run of its parent cannot be read", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, database, a } = yield* setupDelegation({ startRemote: true });
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      const now = yield* DateTime.now;
      const { runs } = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const run = runs.find((candidate) => candidate.id === parentRunId)!;
      const oldRunId = RunId.make("run:laptop-parent:old");
      yield* a.sink.write({
        commandId: CommandId.make("command:seed:laptop-parent-old-run"),
        events: [
          {
            id: EventId.make("event:seed-old-run:laptop-parent"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: oldRunId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...run,
              id: oldRunId,
              ordinal: run.ordinal + 1,
              rootNodeId: null,
              status: "completed",
              completedAt: now,
            },
          },
        ],
      });
      const sql = Context.get(database, SqlClient.SqlClient);
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}'
        WHERE run_id = ${oldRunId}`;

      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      expect(sent.structuredContent).toHaveProperty("taskId");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "names remote follow-up task ids with a short digest free of nested percent-encoding",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation({ startRemote: true });
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "All green.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);
        const remoteThreadId = delegated.remoteChild.threadId;
        const send = (clientRequestId: string, message: string) =>
          a
            .call("t3_thread_send", {
              environmentId: box.environmentId,
              threadId: remoteThreadId,
              message,
              clientRequestId,
            })
            .pipe(
              Effect.map((sent) => {
                expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
                return sent.structuredContent as {
                  readonly taskId?: NodeId;
                  readonly messageId?: MessageId;
                };
              }),
            );
        const shortFollowUpId = /^node:delegated-task:command-remote-followup-[A-Za-z0-9_-]{22}$/;

        const first = yield* send("follow-up-short-1", "Now run the slow suite too.");
        expect(String(first.messageId)).toContain("%3A");
        expect(first.taskId).toMatch(shortFollowUpId);
        expect(first.taskId).not.toContain("%");

        const beforeReplay = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents
          .length;
        const replayed = yield* send("follow-up-short-1", "Now run the slow suite too.");
        expect(replayed.taskId).toBe(first.taskId);
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.length).toBe(
          beforeReplay,
        );

        const second = yield* send("follow-up-short-2", "Then run the e2e suite too.");
        expect(second.taskId).toMatch(shortFollowUpId);
        expect(second.taskId).not.toBe(first.taskId);

        const status = yield* a.call("task_status", { taskId: first.taskId! });
        expect(status.isError, JSON.stringify(status.content)).toBe(false);
        expect(status.structuredContent).toMatchObject({ taskId: first.taskId });

        const cancel = yield* a.call("task_cancel", {
          taskId: first.taskId!,
          clientRequestId: "cancel-short-1",
        });
        expect(cancel.isError, JSON.stringify(cancel.content)).toBe(false);
        expect(cancel.structuredContent).toEqual({
          taskId: first.taskId,
          status: "cancel_requested",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["percent-encoded", "hex-digest"] as const)(
  "keeps a historical %s remote follow-up task addressable and replayable",
  (format) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation({ startRemote: false });
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "All green.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        const finished = yield* taskResult(a, delegated.taskId);
        expect(finished?.result).toBe("All green.");
        yield* Ref.set(thread.status, "running");

        const remoteThreadId = delegated.remoteChild.threadId;
        const legacyMessageId = MessageId.make(
          "message:mcp:remote-task%3Athread%3Alaptop-parent:send-thread:legacy-key",
        );
        // The digest is the persisted command ID for this tuple in nightly.20261230.616.
        const legacyCommandId = CommandId.make(
          format === "hex-digest"
            ? "command:remote-followup:7d2807d4f21ab7c925b5fda03fe90238"
            : `command:remote-followup:${encodeURIComponent(parentThreadId)}:${encodeURIComponent(box.environmentId)}:${encodeURIComponent(legacyMessageId)}`,
        );
        const legacyTaskId = IdAllocator.derive.delegatedTaskNode({
          commandId: legacyCommandId,
        });
        if (format === "percent-encoded") expect(legacyTaskId).toContain("%25253A");

        yield* a.orchestrator.dispatch({
          type: "delegated_task.remote.request",
          commandId: legacyCommandId,
          parentThreadId,
          parentRunId,
          parentNodeId: parentRootNode,
          task: "Historical follow-up",
          driver: finished!.driver,
          modelSelection: { instanceId: finished!.providerInstanceId, model: finished!.model! },
          remoteChild: {
            environmentId: box.environmentId,
            threadId: remoteThreadId,
            label: "Box",
            runId: boxRunId,
          },
          completionWake: "always",
        });
        const beforeReplay = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents
          .length;

        const replayed = yield* a.remote.followUp(
          parentScope,
          box.environmentId,
          { message: "Replay historical follow-up", clientRequestId: "legacy-replay" },
          {
            threadId: remoteThreadId,
            messageId: legacyMessageId,
            runId: boxRunId,
            status: "running",
            delivery: "started",
          },
        );
        expect(replayed.taskId).toBe(legacyTaskId);
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.length).toBe(
          beforeReplay,
        );

        const status = yield* a.call("task_status", { taskId: legacyTaskId });
        expect(status.isError, JSON.stringify(status.content)).toBe(false);
        expect(status.structuredContent).toMatchObject({ taskId: legacyTaskId });

        const cancel = yield* a.call("task_cancel", {
          taskId: legacyTaskId,
          clientRequestId: "cancel-legacy-1",
        });
        expect(cancel.isError, JSON.stringify(cancel.content)).toBe(false);
        expect(cancel.structuredContent).toEqual({
          taskId: legacyTaskId,
          status: "cancel_requested",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A finished task there, then one follow-up that starts its run and, unless told not to, one queued behind it. */
const followUpsBehindEachOther = Effect.fnUntraced(function* (
  queueBehind = true,
  realRuns = false,
) {
  const { thread, b, a } = yield* setupDelegation({ startRemote: true });
  const delegated = yield* delegateToBox(a);
  yield* Ref.set(thread.reply, "All green.");
  yield* Ref.set(thread.status, "completed");
  yield* Deferred.succeed(thread.finished, undefined);
  yield* taskResult(a, delegated.taskId);
  const remoteThreadId = delegated.remoteChild.threadId;
  if (realRuns) {
    yield* a.orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("command:create:box-follow-ups"),
      createdBy: "user",
      creationSource: "web",
      threadId: remoteThreadId,
      projectId: boxProject,
      title: "Suite on the box",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* Ref.set(thread.real, a.threads);
  }
  const send = (message: string, mode?: "queue") =>
    a
      .call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: remoteThreadId,
        message,
        ...(mode === undefined ? {} : { mode }),
      })
      .pipe(
        Effect.map((sent) => {
          expect(sent.isError, JSON.stringify(sent.structuredContent)).toBe(false);
          return (sent.structuredContent as { taskId: NodeId }).taskId;
        }),
      );
  const started = yield* send("Now run the slow suite too.");
  const queued = queueBehind ? yield* send("Then the e2e suite.", "queue") : undefined;
  return { thread, a, b, started, queued, remoteThreadId, send };
});

it.effect("a linked question wakes its parent once and an answer withdraws the queued wake", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
      const run = (yield* a.orchestrator.getThreadProjection(remoteThreadId)).runs[0]!;
      const now = yield* DateTime.now;
      const request = {
        id: RuntimeRequestId.make("request:node-version"),
        nodeId: run.rootNodeId!,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: {
          type: "live",
          providerSessionId: ProviderSessionId.make("session:box"),
        },
        createdAt: now,
        resolvedAt: null,
      } as const;
      const event = {
        id: EventId.make("event:question"),
        type: "runtime-request.updated",
        threadId: remoteThreadId,
        runId: run.id,
        occurredAt: now,
        payload: request,
      } as const;
      yield* a.sink.write({ events: [event] });
      const wakes = a.orchestrator.streamStoredEventsFrom({
        threadId: parentThreadId,
        afterSequence: 0,
        eventType: "message.updated",
      });
      const wake = yield* wakes.pipe(
        Stream.filterMap(({ event }) =>
          event.type === "message.updated" && event.payload.text.includes(request.id)
            ? Result.succeed(event.payload)
            : Result.failVoid,
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(wake.text).toContain(box.environmentId);
      expect(wake.text).toContain(remoteThreadId);
      expect(wake.notification?.sourceRunId).toBe(parentRunId);
      expect(wake.notification?.source).toMatchObject({
        kind: "delegated_task",
        taskIds: [started],
      });
      yield* a.sink.write({
        events: [
          {
            ...event,
            id: EventId.make("event:answered"),
            payload: { ...request, status: "resolved", resolvedAt: now },
          },
        ],
      });
      yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.userMessageId === wake.id &&
              event.payload.status === "cancelled",
          ),
          Stream.runHead,
        );
      const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(parent.messages.filter((message) => message.text.includes(request.id))).toHaveLength(
        1,
      );
      expect(parent.subagents.find((task) => task.id === started)?.result).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "cancelling a queued remote task leaves the rest of the queue unheld after a failed read",
  () =>
    Effect.gen(function* () {
      let statusUnavailable = false;
      const { fetch } = captureThreadReads(
        yield* FetchHttpClient.Fetch,
        (input) => statusUnavailable && input.limit === 1 && input.runLimit === 50,
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { a, queued, remoteThreadId } = yield* followUpsBehindEachOther(true, true);
          const localMessageId = MessageId.make("message:box-local");
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:send:box-local"),
            createdBy: "user",
            creationSource: "web",
            threadId: remoteThreadId,
            messageId: localMessageId,
            text: "Summarize the suite results afterward.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
          const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
          const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
          const targetRunId = parent.subagents.find((task) => task.id === queued)?.remoteChild
            ?.runId;
          expect(before.runs.find((run) => run.id === targetRunId)?.status).toBe("queued");
          const localRun = before.runs.find((run) => run.userMessageId === localMessageId);
          expect(localRun?.status).toBe("queued");
          expect(localRun?.queueHeld ?? false).toBe(false);
          statusUnavailable = true;
          const cancel = yield* a.call("task_cancel", { taskId: queued });
          expect(cancel.structuredContent).toEqual({ taskId: queued, status: "cancel_requested" });

          const after = yield* a.orchestrator.getThreadProjection(remoteThreadId);
          expect(after.runs.find((run) => run.id === localRun?.id)?.queueHeld ?? false).toBe(false);
        }),
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancels a queued remote follow-up beyond the recent runs page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, queued, remoteThreadId } = yield* followUpsBehindEachOther(true, true);
      const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const targetId = parent.subagents.find((task) => task.id === queued)?.remoteChild?.runId;
      for (let i = 0; i < 50; i++) {
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:newer:${i}`),
          messageId: MessageId.make(`message:newer:${i}`),
          createdBy: "user",
          creationSource: "web",
          threadId: remoteThreadId,
          text: "Newer work",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
      }
      const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
      const target = before.runs.find((run) => run.id === targetId)!;
      const active = before.runs.find((run) => run.status === "starting")!;
      expect(target.status).toBe("queued");
      expect(before.runs.filter((run) => run.ordinal > target.ordinal)).toHaveLength(50);

      yield* a.call("task_cancel", { taskId: queued });

      const { runs } = yield* a.orchestrator.getThreadProjection(remoteThreadId);
      expect({
        target: runs.find((run) => run.id === targetId)?.status,
        active: runs.find((run) => run.id === active.id)?.status,
        newerHeld: runs.filter((run) => run.ordinal > target.ordinal && run.queueHeld).length,
      }).toEqual({ target: "cancelled", active: "starting", newerHeld: 0 });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "cancelling an active remote follow-up beyond the recent runs page stops its thread",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const activeId = parent.subagents.find((task) => task.id === started)?.remoteChild?.runId;
        for (let i = 0; i < 50; i++) {
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:newer:${i}`),
            messageId: MessageId.make(`message:newer:${i}`),
            createdBy: "user",
            creationSource: "web",
            threadId: remoteThreadId,
            text: "Newer work",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
        }
        const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
        const active = before.runs.find((run) => run.id === activeId)!;
        expect(active.status).toBe("starting");
        expect(before.runs.filter((run) => run.ordinal > active.ordinal)).toHaveLength(50);

        yield* a.call("task_cancel", { taskId: started });

        const { runs } = yield* a.orchestrator.getThreadProjection(remoteThreadId);
        expect({
          active: runs.find((run) => run.id === activeId)?.status,
          newerHeld: runs.filter((run) => run.ordinal > active.ordinal && run.queueHeld).length,
        }).toEqual({ active: "interrupted", newerHeld: 50 });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up queued there is pending here until its run starts there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, queued } = yield* followUpsBehindEachOther();
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.find((task) => task.id === queued)?.status).toBe("pending");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up queued there runs here once its run starts there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, queued } = yield* followUpsBehindEachOther();
      yield* Deferred.succeed(thread.queuedStarted, "started");
      const started = yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === queued &&
              stored.event.payload.status === "running",
          ),
          Stream.runHead,
        );
      expect(Option.isSome(started)).toBe(true);
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(projection.nodes.find((node) => node.id === queued)?.status).toBe("running");
      expect(
        projection.turnItems.find((item) => item.type === "subagent" && item.subagentId === queued)
          ?.status,
      ).toBe("running");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("remote follow-ups promoted into one turn read and deliver its answer once", () =>
  Effect.gen(function* () {
    const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const { thread, a, started, queued } = yield* followUpsBehindEachOther();
        reads.length = 0;
        yield* Ref.set(thread.pageSize, 100);
        // A different turn gave the same answer. It still gets its own delivery.
        yield* Ref.set(thread.laterReply, "All green.");
        yield* Deferred.succeed(thread.queuedStarted, "promoted");
        yield* Deferred.succeed(thread.laterFinished, undefined);
        const tasks = yield* Effect.all([taskResult(a, started), taskResult(a, queued!)]);
        for (const task of tasks) {
          expect(task).toMatchObject({ status: "completed", result: "All green." });
        }
        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const deliveries = parent.runs.flatMap(
          (run) => run.delegatedCompletion?.delivery?.taskIds ?? [],
        );
        expect(deliveries.filter((id) => id === started || id === queued)).toHaveLength(1);
        expect(reads).toHaveLength(1);
      }),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up ends here when its own run ends there, with another queued behind it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, started } = yield* followUpsBehindEachOther();
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up whose run there waits on its own task ends with the answer after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, started, send } = yield* followUpsBehindEachOther(false);
      // The follow-up's run there ends after delegating a review of its own.
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.laterReply, "Started the review.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, started).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");

      // The next send queues while the thread there is answering the review's result.
      yield* send("Then the e2e suite.", "queue");
      yield* Ref.set(thread.nestedReply, "The review found nothing.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The review found nothing.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up keeps its own answer when an older box names another's restarted run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, b, started, send } = yield* followUpsBehindEachOther(false);
      yield* Ref.set(b.descriptor, olderBox);
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      yield* Deferred.await(thread.nestedWaiting);

      // The send queued behind it runs and restarts there, and the box names that as the answer.
      yield* send("Then the e2e suite.", "queue");
      yield* Ref.set(thread.nestedRunId, continuationOf(boxQueuedRunId));
      yield* Ref.set(thread.nestedReply, "The e2e suite passes.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a parent stopped while the box is unreachable still stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(database, offers).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      // The box sleeps as soon as the task is there, so its follower's first attempt fails.
      yield* Ref.set(
        thread.afterLaunch,
        Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere")),
      );
      const delegated = yield* delegateToBox(a);
      yield* Queue.take(retries.failed);
      // The parent is stopped meanwhile.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-offline"),
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });

      // Once the box is back, the follower's next attempt stops the task there.
      yield* Ref.set(b.descriptor, box);
      yield* Queue.offer(retries.retry, undefined);
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task cancelled while the box is unreachable is stopped there after a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // Its links outlive the restart, so the box knows it as the same link session.
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      // The laptop cancels while the box sleeps, then restarts before it wakes.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const task = yield* delegateToBox(before);
          yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
          yield* before.call("task_cancel", { taskId: task.taskId });
          expect(yield* taskResult(before, task.taskId)).toMatchObject({ status: "cancelled" });
          return task;
        }),
      );
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* Ref.set(b.descriptor, box);
      const after = yield* makeLaptop(database, offers, linking);
      yield* after.remote.start();
      yield* Deferred.await(thread.interruptedOnce);
      // Once the stop is recorded, nothing is owed there any more.
      yield* stoppedThere(after, delegated.taskId, null);
      expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([]);
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      // The result here is still the cancel's.
      expect(yield* taskResult(after, delegated.taskId)).toMatchObject({ status: "cancelled" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "remote driverKind picks a model-available instance and still replays after its quota drops to 0%",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkedAt = "2026-09-13T00:00:00.000Z";
        const futureReset = "2099-09-13T00:00:00.000Z";
        const claudeA: ServerProvider = {
          ...boxClaude,
          instanceId: ProviderInstanceId.make("claude-box-a"),
          models: [
            { slug: "claude-opus-4-6", name: "Claude Opus", isCustom: false, capabilities: null },
            {
              slug: "claude-sonnet-4-6",
              name: "Claude Sonnet",
              isCustom: false,
              capabilities: null,
            },
          ],
          usageLimits: {
            checkedAt,
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "5-hour",
                usedPercent: 10,
                resetsAt: futureReset,
              },
              {
                id: "seven_day_opus",
                kind: "weekly",
                label: "Opus · Weekly",
                usedPercent: 100,
                resetsAt: futureReset,
              },
            ],
          },
        };
        const claudeB: ServerProvider = {
          ...boxClaude,
          instanceId: ProviderInstanceId.make("claude-box-b"),
          models: claudeA.models,
          usageLimits: {
            checkedAt,
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "5-hour",
                usedPercent: 10,
                resetsAt: futureReset,
              },
            ],
          },
        };
        const boxProviders = yield* Ref.make<ReadonlyArray<ServerProvider>>([claudeA, claudeB]);
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread, boxProviders);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);

        // First call: claudeA has 0% on Opus (Sonnet still ok), so driverKind + Opus picks claudeB.
        const first = yield* a.call("delegate_task", {
          task: "Review on box.",
          target: {
            environmentId: box.environmentId,
            driverKind: "claudeAgent",
            model: "claude-opus-4-6",
          },
          clientRequestId: "remote-driver-replay-quota",
        });
        expect(first.isError, JSON.stringify(first.content)).toBe(false);
        const firstTaskId = (first.structuredContent as { taskId: NodeId }).taskId;
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection.instanceId).toBe(
          claudeB.instanceId,
        );

        // Now ALL Claude instances on the box drop to 0% quota; retrying the same clientRequestId must replay.
        yield* Ref.set(boxProviders, [
          {
            ...claudeA,
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: "five_hour",
                  kind: "session",
                  label: "5-hour",
                  usedPercent: 100,
                  resetsAt: futureReset,
                },
              ],
            },
          },
          {
            ...claudeB,
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: "five_hour",
                  kind: "session",
                  label: "5-hour",
                  usedPercent: 100,
                  resetsAt: futureReset,
                },
              ],
            },
          },
        ]);

        const retried = yield* a.call("delegate_task", {
          task: "Review on box.",
          target: {
            environmentId: box.environmentId,
            driverKind: "claudeAgent",
            model: "claude-opus-4-6",
          },
          clientRequestId: "remote-driver-replay-quota",
        });
        expect(retried.isError, JSON.stringify(retried.content)).toBe(false);
        expect((retried.structuredContent as { taskId: NodeId }).taskId).toBe(firstTaskId);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "annotates RemoteDelegation.followOnce with t3.trace.long_poll only on the remote wait path",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const waitFollowed = yield* Deferred.make<void>();
        const stopFollowed = yield* Deferred.make<void>();
        const { ended, tracer } = makeSpanCollector((span) => {
          if (span.name !== "RemoteDelegation.followOnce") return;
          if (span.attributes.get("t3.trace.long_poll") === true) {
            Deferred.doneUnsafe(waitFollowed, Effect.void);
          } else {
            Deferred.doneUnsafe(stopFollowed, Effect.void);
          }
        });
        yield* Effect.gen(function* () {
          const { thread, a } = yield* setupDelegation();
          const cancelled = yield* delegateToBox(a);
          yield* Deferred.await(thread.waitStarted);
          // Cancel while the remote follower is waiting: the first followOnce waits (long_poll),
          // and the second stops the already-ended task without waiting (not long_poll).
          const cancel = yield* a.call("task_cancel", {
            taskId: cancelled.taskId,
            reason: "Not needed",
          });
          expect(cancel.isError).toBe(false);
          yield* Deferred.await(waitFollowed);
          yield* Deferred.await(stopFollowed);
        }).pipe(Effect.provideService(Tracer.Tracer, tracer));

        const followSpans = ended.filter((span) => span.name === "RemoteDelegation.followOnce");
        expect(followSpans.map((span) => span.attributes.get("t3.trace.long_poll"))).toEqual([
          true,
          undefined,
        ]);
        expect(followSpans.every((span) => Option.isNone(span.parent))).toBe(true);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "RemoteDelegation.recoverParent forks detached followers without waiting for recovered tasks to finish",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);

        const delegated = yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeLaptop(database, offers);
            yield* linkTo(before.links, b, "full-access");
            yield* seedParent(before);
            return yield* delegateToBox(before);
          }),
        );

        const recoverEnded = yield* Deferred.make<void>();
        const followEnded = yield* Deferred.make<void>();
        const { ended, tracer } = makeSpanCollector((span) => {
          if (span.name === "RemoteDelegation.recoverParent") {
            Deferred.doneUnsafe(recoverEnded, Effect.void);
          } else if (span.name === "RemoteDelegation.followOnce") {
            Deferred.doneUnsafe(followEnded, Effect.void);
          }
        });

        yield* Effect.gen(function* () {
          const after = yield* makeLaptop(database, offers);
          yield* linkTo(after.links, b, "full-access");
          yield* after.remote.start();
          // Recovery must finish before the remote task completes, rather than holding recoverParent open.
          yield* Deferred.await(recoverEnded);
          yield* Deferred.await(thread.waitStarted);

          yield* Ref.set(thread.reply, "Finished after recovery.");
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);

          const task = yield* taskResult(after, delegated.taskId);
          expect(task).toMatchObject({ status: "completed", result: "Finished after recovery." });
          yield* Deferred.await(followEnded);
        }).pipe(Effect.provideService(Tracer.Tracer, tracer));

        const recoverSpans = ended.filter((span) => span.name === "RemoteDelegation.recoverParent");
        const followSpans = ended.filter((span) => span.name === "RemoteDelegation.followOnce");
        expect(recoverSpans).toHaveLength(1);
        expect(followSpans.length).toBeGreaterThanOrEqual(1);
        expect(followSpans.every((span) => Option.isNone(span.parent))).toBe(true);
        expect(followSpans.every((span) => span.traceId !== recoverSpans[0]!.traceId)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "defers remote delegate_task workspace strategy to the peer default when isolation is omitted, while explicit shared forces root",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const repo = yield* fs.makeTempDirectoryScoped({ prefix: "t3-remote-delegate-iso-" });
        const git = yield* GitVcsDriver.GitVcsDriver;
        const remoteOrigin = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-remote-iso-origin-",
        });
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: remoteOrigin,
          args: ["init", "--bare", "-b", "main"],
        });
        for (const args of [
          ["init", "-b", "main"],
          ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
          ["remote", "add", "origin", remoteOrigin],
          ["push", "-u", "origin", "main"],
          ["remote", "set-head", "origin", "main"],
          ["checkout", "-b", "lg/wip-on-main-checkout"],
        ]) {
          yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
        }

        const wireLaunches: Array<Record<string, unknown>> = [];
        const nativeFetch = yield* FetchHttpClient.Fetch;
        const recordingFetch: typeof globalThis.fetch = (input, init) => {
          const body =
            init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
          if (body?.startsWith("{")) {
            const rpc: {
              method?: string;
              params?: { name?: string; arguments?: Record<string, unknown> };
            } = JSON.parse(body);
            if (
              rpc.method === "tools/call" &&
              rpc.params?.name === "t3_thread_launch" &&
              rpc.params.arguments !== undefined
            ) {
              wireLaunches.push(rpc.params.arguments);
            }
          }
          return nativeFetch(input, init);
        };

        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread, undefined, {
          workspaceRoot: repo,
          defaultThreadEnvMode: "worktree",
        });
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);

        yield* Effect.gen(function* () {
          // 1. Omitted isolation omits workspaceStrategy on the wire and follows peer's worktree default.
          const omittedWorktree = yield* a.call("delegate_task", {
            task: "Design option A.",
            target: { environmentId: box.environmentId },
            clientRequestId: "iso-omitted-worktree",
          });
          expect(omittedWorktree.isError, JSON.stringify(omittedWorktree.content)).toBe(false);
          expect(wireLaunches.at(-1)).not.toHaveProperty("workspaceStrategy");
          expect(yield* Ref.get(thread.workspaceStrategy)).toMatchObject({
            type: "worktree",
            baseRef: "origin/main",
            startFromOrigin: true,
          });

          // 2. Explicit isolation:"shared" sends workspaceStrategy:{type:"root"} even when peer defaults to worktree.
          const explicitShared = yield* a.call("delegate_task", {
            task: "Inspect shared checkout.",
            isolation: "shared",
            target: { environmentId: box.environmentId },
            clientRequestId: "iso-explicit-shared",
          });
          expect(explicitShared.isError, JSON.stringify(explicitShared.content)).toBe(false);
          expect(wireLaunches.at(-1)?.workspaceStrategy).toEqual({ type: "root" });
          expect(yield* Ref.get(thread.workspaceStrategy)).toEqual({ type: "root" });

          // 3. Omitted isolation follows peer's local default when the peer prefers local checkouts.
          yield* b.settings.updateSettings({ defaultThreadEnvMode: "local" });
          const omittedLocal = yield* a.call("delegate_task", {
            task: "Follow local default.",
            target: { environmentId: box.environmentId },
            clientRequestId: "iso-omitted-local",
          });
          expect(omittedLocal.isError, JSON.stringify(omittedLocal.content)).toBe(false);
          expect(wireLaunches.at(-1)).not.toHaveProperty("workspaceStrategy");
          expect(yield* Ref.get(thread.workspaceStrategy)).toEqual({ type: "root" });

          // 4. Explicit isolation:"worktree" overrides peer's local default.
          const explicitWorktree = yield* a.call("delegate_task", {
            task: "Create isolated worktree.",
            isolation: "worktree",
            target: { environmentId: box.environmentId },
            clientRequestId: "iso-explicit-worktree",
          });
          expect(explicitWorktree.isError, JSON.stringify(explicitWorktree.content)).toBe(false);
          expect(wireLaunches.at(-1)?.workspaceStrategy).toEqual({
            type: "worktree",
            startFromOrigin: true,
          });
          expect(yield* Ref.get(thread.workspaceStrategy)).toMatchObject({
            type: "worktree",
            baseRef: "origin/main",
            startFromOrigin: true,
          });
        }).pipe(Effect.provideService(FetchHttpClient.Fetch, recordingFetch));
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeHttpServer.layerTest,
          GitVcsDriver.layer.pipe(
            Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-remote-iso-git-" })),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
    ),
);

const interceptToolCalls = (
  nativeFetch: typeof globalThis.fetch,
  intercept: (
    name: string,
    args: Record<string, unknown> | undefined,
    id: number | string | undefined,
  ) => Response | undefined,
) => {
  const fetch: typeof globalThis.fetch = (input, init) => {
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
    if (body?.startsWith("{")) {
      const rpc: {
        id?: number | string;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      } = JSON.parse(body);
      if (rpc.method === "tools/call" && rpc.params?.name !== undefined) {
        const response = intercept(rpc.params.name, rpc.params.arguments, rpc.id);
        if (response !== undefined) return Promise.resolve(response);
      }
    }
    return nativeFetch(input, init);
  };
  return fetch;
};

const mcpFailure = (id: number | string | undefined, code: string, message: string) =>
  Response.json({
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text: JSON.stringify({ code, message }) }],
      isError: true,
    },
  });

const budgetSnapshot = (a: Effect.Success<ReturnType<typeof makeLaptop>>) =>
  Stream.runHead(a.budgets.subscribe(parentThreadId)).pipe(
    Effect.map((rows) => Option.getOrThrow(rows)[0]!),
  );

it.effect("releases a remote reservation when the launch definitely did not start", () =>
  Effect.gen(function* () {
    let refuseLaunch = true;
    const fetch = interceptToolCalls(yield* FetchHttpClient.Fetch, (name, _args, id) =>
      name === "t3_thread_launch" && refuseLaunch
        ? mcpFailure(id, "provider_unavailable", "No provider there can run a child task.")
        : undefined,
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        const { a } = yield* setupDelegation();
        yield* a.budgets.change({
          threadId: parentThreadId,
          revision: 0,
          action: { type: "set", overrides: { agents: 1, tokens: 1000 }, restore: [] },
        });
        const failed = yield* a.call("delegate_task", {
          task: "Run on the box.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          mode: "async",
          clientRequestId: "budget-not-started",
        });
        expect(failed.isError).toBe(true);
        const afterFailure = yield* budgetSnapshot(a);
        expect(afterFailure.remotePending).toBe(false);
        expect(afterFailure.uncertain).toBe(false);
        expect(yield* a.budgets.check(parentThreadId, "agents")).toBeNull();
        refuseLaunch = false;
        const delegated = yield* delegateToBox(a);
        expect(delegated.remoteChild.threadId).toBeDefined();
      }),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "keeps an uncertain remote launch reserved, verifies before replay, and releases manually",
  () =>
    Effect.gen(function* () {
      let launchCalls = 0;
      let dropLaunch = true;
      let failVerification = true;
      const fetch = interceptToolCalls(yield* FetchHttpClient.Fetch, (name) => {
        if (name === "t3_thread_launch" && dropLaunch) {
          launchCalls++;
          return new Response(null, { status: 503 });
        }
        if (name === "t3_thread_list" && failVerification) {
          return new Response(null, { status: 503 });
        }
        return undefined;
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { a } = yield* setupDelegation();
          yield* a.budgets.change({
            threadId: parentThreadId,
            revision: 0,
            action: { type: "set", overrides: { agents: 1, tokens: 1000 }, restore: [] },
          });
          const attempt = () =>
            a.call("delegate_task", {
              task: "Run on the box.",
              target: {
                environmentId: box.environmentId,
                providerInstanceId: instanceId,
                model: "gpt-5.4",
              },
              mode: "async",
              clientRequestId: "budget-uncertain",
            });
          const failed = yield* attempt();
          expect(failed.isError).toBe(true);
          expect(launchCalls).toBe(1);
          const held = yield* budgetSnapshot(a);
          expect(held.remotePending).toBe(true);
          expect(held.uncertain).toBe(true);
          expect(yield* a.budgets.check(parentThreadId, "agents")).not.toBeNull();

          // A retry must verify the earlier attempt before replaying the launch.
          const retried = yield* attempt();
          expect(retried.isError).toBe(true);
          expect(launchCalls).toBe(1);
          const stillHeld = yield* budgetSnapshot(a);
          expect(stillHeld.remotePending).toBe(true);
          expect(stillHeld.uncertain).toBe(true);

          const released = yield* a.budgets.change({
            threadId: parentThreadId,
            revision: stillHeld.revision,
            action: { type: "release" },
          });
          expect(released.remotePending).toBe(false);
          expect(released.uncertain).toBe(false);
          expect(yield* a.budgets.check(parentThreadId, "agents")).toBeNull();
          dropLaunch = false;
          failVerification = false;
          const delegated = yield* attempt();
          expect(delegated.isError, JSON.stringify(delegated.content)).toBe(false);
        }),
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps an unrecorded remote launch uncertain until a retry verifies and records it", () =>
  Effect.gen(function* () {
    let failRecord = true;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation({
          failDispatch: (command) => failRecord && command.type === "delegated_task.remote.request",
        });
        yield* a.budgets.change({
          threadId: parentThreadId,
          revision: 0,
          action: { type: "set", overrides: { agents: 1, tokens: 1000 }, restore: [] },
        });
        const attempt = () =>
          a.call("delegate_task", {
            task: "Run on the box.",
            target: {
              environmentId: box.environmentId,
              providerInstanceId: instanceId,
              model: "gpt-5.4",
            },
            mode: "async",
            clientRequestId: "budget-record-failed",
          });
        const failed = yield* attempt();
        expect(failed.isError).toBe(true);
        expect(yield* Ref.get(thread.launched)).not.toBeNull();
        const held = yield* budgetSnapshot(a);
        expect(held.remotePending).toBe(true);
        expect(held.uncertain).toBe(true);
        expect(yield* a.budgets.check(parentThreadId, "agents")).not.toBeNull();

        failRecord = false;
        const recorded = yield* attempt();
        expect(recorded.isError, JSON.stringify(recorded.content)).toBe(false);
        const settled = yield* budgetSnapshot(a);
        expect(settled.inFlight).toBe(1);
        expect(settled.uncertain).toBe(false);
        const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
        expect(projection.subagents).toHaveLength(1);
      }),
    );
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
