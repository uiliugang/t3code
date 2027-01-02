import * as NetAddress from "effect/net/NetAddress";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AgentScope } from "@t3tools/shared/AgentScope";
import {
  CodexSettings,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  IsoDateTime,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  type ServerProvider,
  SkillId,
  type SkillSyncedState,
  TagId,
  type TagRegistrySnapshot,
  ThreadId,
  ServerSettingsError,
  type ThreadToolOverrides,
  type McpServerProjectOverrides,
  missingWorkspaceMessage,
  type ServerSettings as ServerSettingsType,
  type ThreadPullRequestLink,
  type ThreadPullRequestWatch,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { TestClock } from "effect/testing";
import { HttpServer } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";

import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as SkillManager from "../skills/SkillManager.ts";
import * as SkillProjectionRegistry from "../skills/SkillProjectionRegistry.ts";
import * as TagService from "../tags/TagService.ts";
import * as CodexSampleUsage from "../usage/CodexSampleUsage.ts";
import * as CodexAdapter from "./Adapters/CodexAdapter.ts";
import { makeFakeCodexClient } from "./Adapters/CodexFakeClient.ts";
import {
  codexViewedIdlePolicy,
  CodexProviderCapabilities,
} from "./Adapters/CodexAdapterSupport.ts";
import { normalizeCodexThreadLoadModelSelection } from "./Adapters/CodexAdapter.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectStore from "./ProjectStore.ts";
import * as AgentPullRequestEnds from "./AgentPullRequestEnds.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import {
  defaultProviderContinuationIdentity,
  type AnyProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { makeRun } from "../../testkit/PersistenceFixtures.ts";
import { layerRealGit } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});
const layerTestDatabase = SqlitePersistence.layerMemory;
const layerTestStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(layerTestDatabase),
);
const layerTestEventSink = EventSink.layer.pipe(
  Layer.provide(Layer.mergeAll(layerTestStores, layerTestDatabase)),
);
const layerFailingReleaseEventSink = Layer.effect(
  EventSink.EventSinkV2,
  Effect.gen(function* () {
    const delegate = yield* EventSink.EventSinkV2;
    return EventSink.EventSinkV2.of({
      ...delegate,
      write: (input) =>
        input.events.some(
          (event) =>
            event.type === "provider-session.updated" &&
            (event.payload.status === "stopped" || event.payload.status === "error"),
        )
          ? Effect.fail(new EventSink.EventSinkWriteError({ eventCount: input.events.length }))
          : delegate.write(input),
    });
  }),
).pipe(Layer.provide(layerTestEventSink));

interface FlakyReleaseWrites {
  readonly failing: Ref.Ref<"none" | "session" | "session-and-requests">;
  readonly failures: Queue.Queue<void>;
  readonly pauseRequestWrites?: {
    readonly paused: Deferred.Deferred<void>;
    readonly resume: Deferred.Deferred<void>;
  };
}

const layerFlakyReleaseEventSink = (flaky: FlakyReleaseWrites) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const failing = yield* Ref.get(flaky.failing);
            const fails = input.events.some(
              (event) =>
                (failing !== "none" &&
                  event.type === "provider-session.updated" &&
                  (event.payload.status === "stopped" || event.payload.status === "error")) ||
                (failing === "session-and-requests" && event.type === "runtime-request.updated"),
            );
            const pause = flaky.pauseRequestWrites;
            if (
              pause !== undefined &&
              input.events.some((event) => event.type === "runtime-request.updated")
            ) {
              yield* Deferred.succeed(pause.paused, undefined);
              yield* Deferred.await(pause.resume);
            }
            if (!fails) return yield* delegate.write(input);
            yield* Queue.offer(flaky.failures, undefined);
            return yield* Effect.die(new Error("simulated commit failure"));
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const layerPausingAttachEventSink = (pause: {
  readonly armed: Ref.Ref<boolean>;
  readonly paused: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const attach = input.events.some((event) => event.type === "provider-session.attached");
            if (attach && (yield* Ref.getAndSet(pause.armed, false))) {
              yield* Deferred.succeed(pause.paused, undefined);
              return yield* Effect.never;
            }
            return yield* delegate.write(input);
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const layerReleaseRecordedEventSink = (recorded: Deferred.Deferred<void>) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          delegate
            .write(input)
            .pipe(
              Effect.tap(() =>
                input.events.some(
                  (event) =>
                    event.type === "provider-session.updated" &&
                    (event.payload.status === "stopped" || event.payload.status === "error"),
                )
                  ? Deferred.succeed(recorded, undefined)
                  : Effect.void,
              ),
            ),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

// Holds the first stopped/error session write before it persists.
const layerPausingReleaseStatusEventSink = (pause: {
  readonly paused: Deferred.Deferred<void>;
  readonly resume: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const releaseStatus = input.events.some(
              (event) =>
                event.type === "provider-session.updated" &&
                (event.payload.status === "stopped" || event.payload.status === "error"),
            );
            if (releaseStatus && (yield* Deferred.succeed(pause.paused, undefined))) {
              yield* Deferred.await(pause.resume);
            }
            return yield* delegate.write(input);
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const layerBeforeUnchangedWriteEventSink = (
  before: Ref.Ref<Effect.Effect<void>>,
  // One effect runs before each turn-item write, in order.
  beforeTurnItems: Ref.Ref<ReadonlyArray<Effect.Effect<void>>> | undefined,
) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        writeIfProviderThreadUnchanged: (input) =>
          Ref.getAndSet(before, Effect.void).pipe(
            Effect.flatten,
            Effect.andThen(delegate.writeIfProviderThreadUnchanged(input)),
          ),
        writeIfTurnItemUnchanged: (input) =>
          (beforeTurnItems === undefined
            ? Effect.void
            : Ref.modify(beforeTurnItems, ([next, ...rest]) => [next ?? Effect.void, rest]).pipe(
                Effect.flatten,
              )
          ).pipe(Effect.andThen(delegate.writeIfTurnItemUnchanged(input))),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

interface ToolCallSweepGate {
  readonly arrivals: Queue.Queue<ThreadId>;
  readonly gate: Deferred.Deferred<void>;
}

// Holds every released-tool-call sweep at its first read so a test can count concurrent sweeps.
const layerGatedToolCallSweepProjectionStore = (sweeps: ToolCallSweepGate) =>
  Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.gen(function* () {
      const delegate = yield* ProjectionStore.ProjectionStoreV2;
      return ProjectionStore.ProjectionStoreV2.of({
        ...delegate,
        getThreadRecords: (threadId, fields, filter) =>
          filter?.turnItemTypes?.includes("dynamic_tool") === true &&
          !filter.turnItemTypes.includes("subagent")
            ? Queue.offer(sweeps.arrivals, threadId).pipe(
                Effect.andThen(Deferred.await(sweeps.gate)),
                Effect.andThen(delegate.getThreadRecords(threadId, fields, filter)),
              )
            : delegate.getThreadRecords(threadId, fields, filter),
      });
    }),
  ).pipe(Layer.provide(layerTestStores));

const CodexCapabilities: OrchestrationV2ProviderCapabilities = CodexProviderCapabilities;
const ExclusiveCapabilities: OrchestrationV2ProviderCapabilities = {
  ...CodexCapabilities,
  sessions: {
    ...CodexCapabilities.sessions,
    supportsMultipleProviderThreadsPerSession: false,
  },
};

interface TestProviderRuntimeState {
  readonly openCount: number;
  readonly closeCount: number;
  readonly interruptCount: number;
  readonly resumeCount: number;
  readonly unloadedNativeThreadIds: ReadonlyArray<string>;
  readonly eventQueues: ReadonlyMap<
    string,
    Queue.Queue<ProviderAdapter.ProviderAdapterEvent, Cause.Done>
  >;
}

const emptyState: TestProviderRuntimeState = {
  openCount: 0,
  closeCount: 0,
  interruptCount: 0,
  resumeCount: 0,
  unloadedNativeThreadIds: [],
  eventQueues: new Map(),
};

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_DRIVER = ProviderDriverKind.make("codex");

const runtimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
} satisfies ProviderAdapter.ProviderAdapterRuntimePolicy;

function makeProviderSession(input: {
  readonly providerSessionId: ProviderSessionId;
  readonly now: DateTime.Utc;
  readonly capabilities?: OrchestrationV2ProviderCapabilities;
}): OrchestrationV2ProviderSession {
  return {
    id: input.providerSessionId,
    driver: CODEX_DRIVER,
    providerInstanceId: modelSelection.instanceId,
    status: "ready",
    cwd: process.cwd(),
    model: "gpt-5.4",
    capabilities: input.capabilities ?? CodexCapabilities,
    createdAt: input.now,
    updatedAt: input.now,
    lastError: null,
  };
}

function makeThreadCreatedEvent(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly now: DateTime.Utc;
  readonly projectId?: ProjectId;
  readonly delegatedBy?: ThreadId;
  readonly toolOverrides?: ThreadToolOverrides;
}) {
  return Effect.gen(function* () {
    const projectId =
      input.projectId ??
      (yield* input.idAllocator.allocate.project({
        fixtureName: "provider-session-manager",
      }));
    const providerThreadId = input.idAllocator.derive.providerThread({
      driver: CODEX_DRIVER,
      nativeThreadId: "native-thread",
    });
    const thread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: input.threadId,
      projectId,
      title: "Provider session manager",
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage:
        input.delegatedBy === undefined
          ? { parentThreadId: null, relationshipToParent: null, rootThreadId: input.threadId }
          : {
              parentThreadId: input.delegatedBy,
              relationshipToParent: "subagent",
              rootThreadId: input.delegatedBy,
            },
      forkedFrom: null,
      createdAt: input.now,
      updatedAt: input.now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
      ...(input.toolOverrides === undefined ? {} : { toolOverrides: input.toolOverrides }),
    };
    return {
      id: yield* input.idAllocator.allocate.event({ threadId: input.threadId }),
      type: "thread.created" as const,
      threadId: input.threadId,
      occurredAt: input.now,
      payload: thread,
    };
  });
}

function makeProviderThread(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly now: DateTime.Utc;
  readonly nativeThreadId?: string;
}): OrchestrationV2ProviderThread {
  const nativeThreadId = input.nativeThreadId ?? "native-thread";
  return {
    id: input.idAllocator.derive.providerThread({
      driver: CODEX_DRIVER,
      nativeThreadId,
    }),
    driver: CODEX_DRIVER,
    providerInstanceId: modelSelection.instanceId,
    providerSessionId: input.providerSessionId,
    appThreadId: input.threadId,
    ownerNodeId: null,
    nativeThreadRef: {
      driver: CODEX_DRIVER,
      nativeId: nativeThreadId,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

function unimplemented(detail: string) {
  return Effect.fail(
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CODEX_DRIVER,
      detail,
    }),
  );
}

const makeProviderAdapter = Effect.fnUntraced(function* (
  state: Ref.Ref<TestProviderRuntimeState>,
  options: {
    readonly failEventStream?: boolean;
    readonly normalizeThreadLoadModelSelection?: (selection: ModelSelection) => ModelSelection;
    readonly capabilities?: OrchestrationV2ProviderCapabilities;
    readonly extensionStatuses?: OrchestrationV2ProviderSession["extensionStatuses"];
    readonly startupPhase?: string;
    readonly mcpConfigs?: Ref.Ref<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >;
    readonly beforeOpen?: (
      input: ProviderAdapter.ProviderAdapterOpenSessionInput,
    ) => Effect.Effect<void>;
    readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
    readonly hasPendingBackgroundWorkForThread?: Effect.Effect<boolean>;
    readonly backgroundTasksEndWithProcess?: boolean;
    readonly canResumeAfterRestart?: boolean;
    readonly runtimeIdleTimeoutMs?: number;
    readonly hangSessionScopeClose?: boolean;
    readonly startTurn?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
    readonly interruptTurn?: Effect.Effect<void>;
    readonly beforeUnload?: Effect.Effect<void>;
    readonly unloads?: Queue.Queue<string>;
    readonly archive?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
    readonly spawnBeforeOpen?: boolean;
    readonly scopeCloseReached?: Deferred.Deferred<void>;
    readonly scopeCloseGate?: Deferred.Deferred<void>;
    readonly eventStreamsEnded?: Queue.Queue<ProviderSessionId>;
    readonly runtime?: Partial<ProviderAdapter.ProviderAdapterSessionRuntime>;
  } = {},
) {
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const countClose = Effect.addFinalizer(() =>
    Ref.update(state, (current) => ({
      ...current,
      closeCount: current.closeCount + 1,
    })).pipe(
      Effect.andThen(
        options.unloads === undefined ? Effect.void : Queue.offer(options.unloads, "close"),
      ),
    ),
  );
  // Register after countClose to wedge teardown before its finalizer, matching a provider stream that never yields.
  // A gate holds only the first scope close; later sessions close normally.
  const hangClose = Effect.addFinalizer(() =>
    (options.scopeCloseReached === undefined
      ? Effect.succeed(true)
      : Deferred.succeed(options.scopeCloseReached, undefined)
    ).pipe(
      Effect.flatMap((first) =>
        options.scopeCloseGate === undefined
          ? Effect.never
          : first
            ? Deferred.await(options.scopeCloseGate)
            : Effect.void,
      ),
    ),
  );
  return ProviderAdapter.ProviderAdapter.of({
    instanceId: ProviderInstanceId.make("codex"),
    driver: CODEX_DRIVER,
    viewedIdlePolicy: codexViewedIdlePolicy,
    getCapabilities: () => Effect.succeed(options.capabilities ?? CodexCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        if (options.spawnBeforeOpen === true) {
          yield* countClose;
          if (options.hangSessionScopeClose === true) yield* hangClose;
        }
        if (options.mcpConfigs !== undefined && options.spawnBeforeOpen === true) {
          const mcpConfig = yield* mcpSessions.read(input.threadId);
          yield* Ref.update(options.mcpConfigs, (configs) => [...configs, mcpConfig]);
        }
        if (options.beforeOpen !== undefined) {
          yield* options.beforeOpen(input);
        }
        if (options.mcpConfigs !== undefined && options.spawnBeforeOpen !== true) {
          const mcpConfig = yield* mcpSessions.read(input.threadId);
          yield* Ref.update(options.mcpConfigs, (configs) => [...configs, mcpConfig]);
        }
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent, Cause.Done>();
        let session: OrchestrationV2ProviderSession = {
          ...makeProviderSession({
            providerSessionId: input.providerSessionId,
            now,
            ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
          }),
          ...(options.extensionStatuses === undefined
            ? {}
            : { extensionStatuses: options.extensionStatuses }),
          ...(options.startupPhase === undefined ? {} : { startupPhase: options.startupPhase }),
        };
        yield* Ref.update(state, (current) => {
          const eventQueues = new Map(current.eventQueues);
          eventQueues.set(String(input.providerSessionId), events);
          return {
            ...current,
            openCount: current.openCount + 1,
            eventQueues,
          };
        });
        if (options.spawnBeforeOpen !== true) {
          yield* countClose;
          if (options.hangSessionScopeClose === true) yield* hangClose;
        }

        return {
          instanceId: ProviderInstanceId.make("codex"),
          driver: CODEX_DRIVER,
          providerSessionId: input.providerSessionId,
          ...(options.normalizeThreadLoadModelSelection === undefined
            ? {}
            : { normalizeThreadLoadModelSelection: options.normalizeThreadLoadModelSelection }),
          get providerSession() {
            return session;
          },
          events: options.failEventStream
            ? Stream.fail(
                new ProviderAdapter.ProviderAdapterEventStreamError({
                  driver: CODEX_DRIVER,
                  providerSessionId: input.providerSessionId,
                  cause: "process exited",
                }),
              )
            : Stream.fromQueue(events).pipe(
                Stream.tap((event) =>
                  Effect.sync(() => {
                    if (event.type === "provider_session.updated") session = event.providerSession;
                  }),
                ),
                Stream.ensuring(
                  options.eventStreamsEnded === undefined
                    ? Effect.void
                    : Queue.offer(options.eventStreamsEnded, input.providerSessionId),
                ),
              ),
          ...(options.backgroundTasksEndWithProcess === false
            ? {}
            : { backgroundTasksEndWithProcess: true as const }),
          ...(options.canResumeAfterRestart === undefined
            ? {}
            : { canResumeAfterRestart: options.canResumeAfterRestart }),
          ...(options.runtimeIdleTimeoutMs === undefined
            ? {}
            : { idleTimeoutMs: options.runtimeIdleTimeoutMs }),
          ...(options.hasPendingBackgroundWork === undefined
            ? {}
            : { hasPendingBackgroundWork: options.hasPendingBackgroundWork }),
          ...(options.hasPendingBackgroundWorkForThread === undefined
            ? {}
            : {
                hasPendingBackgroundWorkForThread: () => options.hasPendingBackgroundWorkForThread!,
              }),
          ensureThread: () => unimplemented("ensureThread unused in test"),
          resumeThread: (threadInput) =>
            Ref.update(state, (current) => ({
              ...current,
              resumeCount: current.resumeCount + 1,
            })).pipe(Effect.as(threadInput.providerThread)),
          startTurn: () => options.startTurn ?? Effect.void,
          resumeTurn: () => options.startTurn ?? Effect.void,
          compactThread: () => options.startTurn ?? Effect.void,
          steerTurn: () => Effect.void,
          interruptTurn: () =>
            Ref.update(state, (current) => ({
              ...current,
              interruptCount: current.interruptCount + 1,
            })).pipe(Effect.andThen(options.interruptTurn ?? Effect.void)),
          unloadThread: ({ providerThread, archive }) =>
            (options.beforeUnload ?? Effect.void).pipe(
              Effect.andThen(
                Ref.update(state, (current) => ({
                  ...current,
                  unloadedNativeThreadIds: [
                    ...current.unloadedNativeThreadIds,
                    providerThread.nativeThreadRef?.nativeId ?? "",
                  ],
                })),
              ),
              Effect.andThen(
                options.unloads === undefined
                  ? Effect.void
                  : Queue.offer(
                      options.unloads,
                      `${archive === true ? "archive" : "unload"}:${providerThread.nativeThreadRef?.nativeId}`,
                    ),
              ),
              Effect.andThen(archive === true ? (options.archive ?? Effect.void) : Effect.void),
            ),
          ...options.runtime,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => unimplemented("readThreadSnapshot unused in test"),
          rollbackThread: () => unimplemented("rollbackThread unused in test"),
          forkThread: () => unimplemented("forkThread unused in test"),
        } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
      }),
  });
});

function layerTest(input: {
  readonly state: Ref.Ref<TestProviderRuntimeState>;
  readonly idleTimeoutMs?: number;
  readonly maxIdlePinMs?: number;
  readonly failEventStream?: boolean;
  readonly normalizeThreadLoadModelSelection?: (selection: ModelSelection) => ModelSelection;
  readonly capabilities?: OrchestrationV2ProviderCapabilities;
  readonly extensionStatuses?: OrchestrationV2ProviderSession["extensionStatuses"];
  readonly startupPhase?: string;
  readonly mcpConfigs?: Ref.Ref<
    ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
  >;
  readonly beforeOpen?: (
    input: ProviderAdapter.ProviderAdapterOpenSessionInput,
  ) => Effect.Effect<void>;
  readonly registryLayer?: Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2>;
  readonly failReleaseEventWrites?: boolean;
  readonly flakyReleaseWrites?: FlakyReleaseWrites;
  readonly pauseAttachWrite?: Parameters<typeof layerPausingAttachEventSink>[0];
  readonly beforeUnchangedWrite?: Ref.Ref<Effect.Effect<void>>;
  readonly beforeTurnItemsWrite?: Ref.Ref<ReadonlyArray<Effect.Effect<void>>>;
  readonly pauseResolve?: {
    readonly armed: Ref.Ref<boolean>;
    readonly paused: Deferred.Deferred<void>;
  };
  readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
  readonly hasPendingBackgroundWorkForThread?: Effect.Effect<boolean>;
  readonly backgroundTasksEndWithProcess?: boolean;
  readonly canResumeAfterRestart?: boolean;
  readonly runtimeIdleTimeoutMs?: number;
  readonly hangSessionScopeClose?: boolean;
  readonly startTurn?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly interruptTurn?: Effect.Effect<void>;
  readonly beforeUnload?: Effect.Effect<void>;
  readonly unloads?: Queue.Queue<string>;
  readonly archive?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly spawnBeforeOpen?: boolean;
  readonly scopeCloseReached?: Deferred.Deferred<void>;
  readonly scopeCloseGate?: Deferred.Deferred<void>;
  readonly eventStreamsEnded?: Queue.Queue<ProviderSessionId>;
  readonly runtime?: Partial<ProviderAdapter.ProviderAdapterSessionRuntime>;
  readonly retired?: Deferred.Deferred<void>;
  readonly superseded?: Deferred.Deferred<void>;
  readonly releaseRecorded?: Deferred.Deferred<void>;
  readonly pauseReleaseStatusWrite?: {
    readonly paused: Deferred.Deferred<void>;
    readonly resume: Deferred.Deferred<void>;
  };
  readonly serverSettingsLayer?: ReturnType<typeof ServerSettings.layerTest>;
  readonly mcpProviderSessionsLayer?: Layer.Layer<McpProviderSessions.McpProviderSessions>;
  readonly installationGateLayer?: Layer.Layer<ProviderInstallationGate.ProviderInstallationGate>;
  readonly portDiscoveryLayer?: Layer.Layer<PortScanner.PortDiscovery>;
  readonly toolCallSweepGate?: ToolCallSweepGate;
  readonly skillManagerLayer?: Layer.Layer<SkillManager.SkillManager>;
  readonly skillProjectionRegistryLayer?: Layer.Layer<SkillProjectionRegistry.SkillProjectionRegistry>;
  readonly tagServiceLayer?: Layer.Layer<TagService.TagService>;
  readonly serverConfigLayer?: Layer.Layer<ServerConfig.ServerConfig>;
  readonly providerRegistryLayer?: Layer.Layer<ProviderRegistry.ProviderRegistry>;
  readonly providerInstanceRegistryLayer?: Layer.Layer<ProviderInstanceRegistry.ProviderInstanceRegistry>;
  readonly managedFoldersLayer?: Layer.Layer<ManagedProjectFolders.ManagedProjectFolders>;
  readonly fileSystemLayer?: Layer.Layer<FileSystem.FileSystem>;
}) {
  const layerConfiguredEventSink =
    input.flakyReleaseWrites !== undefined
      ? layerFlakyReleaseEventSink(input.flakyReleaseWrites)
      : input.pauseAttachWrite !== undefined
        ? layerPausingAttachEventSink(input.pauseAttachWrite)
        : input.beforeUnchangedWrite !== undefined
          ? layerBeforeUnchangedWriteEventSink(
              input.beforeUnchangedWrite,
              input.beforeTurnItemsWrite,
            )
          : input.failReleaseEventWrites
            ? layerFailingReleaseEventSink
            : input.releaseRecorded !== undefined
              ? layerReleaseRecordedEventSink(input.releaseRecorded)
              : input.pauseReleaseStatusWrite !== undefined
                ? layerPausingReleaseStatusEventSink(input.pauseReleaseStatusWrite)
                : layerTestEventSink;
  const layerRegistry = Layer.unwrap(
    makeProviderAdapter(input.state, {
      failEventStream: input.failEventStream ?? false,
      ...(input.normalizeThreadLoadModelSelection === undefined
        ? {}
        : { normalizeThreadLoadModelSelection: input.normalizeThreadLoadModelSelection }),
      ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
      ...(input.extensionStatuses === undefined
        ? {}
        : { extensionStatuses: input.extensionStatuses }),
      ...(input.startupPhase === undefined ? {} : { startupPhase: input.startupPhase }),
      ...(input.mcpConfigs === undefined ? {} : { mcpConfigs: input.mcpConfigs }),
      ...(input.beforeOpen === undefined ? {} : { beforeOpen: input.beforeOpen }),
      ...(input.hasPendingBackgroundWork === undefined
        ? {}
        : { hasPendingBackgroundWork: input.hasPendingBackgroundWork }),
      ...(input.hasPendingBackgroundWorkForThread === undefined
        ? {}
        : { hasPendingBackgroundWorkForThread: input.hasPendingBackgroundWorkForThread }),
      ...(input.backgroundTasksEndWithProcess === undefined
        ? {}
        : { backgroundTasksEndWithProcess: input.backgroundTasksEndWithProcess }),
      ...(input.canResumeAfterRestart === undefined
        ? {}
        : { canResumeAfterRestart: input.canResumeAfterRestart }),
      ...(input.runtimeIdleTimeoutMs === undefined
        ? {}
        : { runtimeIdleTimeoutMs: input.runtimeIdleTimeoutMs }),
      ...(input.hangSessionScopeClose === undefined
        ? {}
        : { hangSessionScopeClose: input.hangSessionScopeClose }),
      ...(input.startTurn === undefined ? {} : { startTurn: input.startTurn }),
      ...(input.interruptTurn === undefined ? {} : { interruptTurn: input.interruptTurn }),
      ...(input.beforeUnload === undefined ? {} : { beforeUnload: input.beforeUnload }),
      ...(input.unloads === undefined ? {} : { unloads: input.unloads }),
      ...(input.archive === undefined ? {} : { archive: input.archive }),
      ...(input.spawnBeforeOpen === undefined ? {} : { spawnBeforeOpen: input.spawnBeforeOpen }),
      ...(input.scopeCloseReached === undefined
        ? {}
        : { scopeCloseReached: input.scopeCloseReached }),
      ...(input.scopeCloseGate === undefined ? {} : { scopeCloseGate: input.scopeCloseGate }),
      ...(input.eventStreamsEnded === undefined
        ? {}
        : { eventStreamsEnded: input.eventStreamsEnded }),
      ...(input.runtime && { runtime: input.runtime }),
    }).pipe(
      Effect.map((adapter) =>
        ProviderAdapterRegistry.layerSingle({
          ...adapter,
          ...(input.retired && { retired: Deferred.await(input.retired) }),
          ...(input.superseded && { superseded: Deferred.await(input.superseded) }),
        }),
      ),
    ),
  );
  const layerConfiguredMcpRegistry =
    input.pauseResolve === undefined
      ? layerTestMcpRegistry
      : layerPausingMcpRegistry(input.pauseResolve);
  const layerProjectMetadata = ProjectEnrichmentService.layer.pipe(
    Layer.provide(RepositoryIdentityResolver.layer),
    Layer.provide(ProjectFaviconResolver.layer.pipe(Layer.provide(T3ProjectFileLoader.layer))),
    Layer.provideMerge(WorkspacePaths.layer),
  );
  const layerTestProjectService = RuntimeLayer.layerProjectService.pipe(
    Layer.provide(layerProjectMetadata),
    Layer.provide(layerRealGit),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provideMerge(ProjectStore.layer),
    Layer.provide(layerTestDatabase),
  );
  const layerProviderEventIngestorTest = ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProviderInstanceRegistry.layerEmpty,
        layerConfiguredEventSink,
        IdAllocator.layer,
        layerTestStores,
        ThreadCommandExecutor.layer,
      ).pipe(Layer.provideMerge(layerRealGit)),
    ),
  );
  const layerMcpProviderSessions = input.mcpProviderSessionsLayer ?? McpProviderSessions.layer;
  return Layer.mergeAll(
    layerTestStores,
    layerConfiguredEventSink,
    layerTestProjectService,
    EffectOutbox.layer.pipe(Layer.provide(layerTestDatabase)),
    IdAllocator.layer,
    layerConfiguredMcpRegistry,
    layerMcpProviderSessions,
    ThreadCommandExecutor.layer,
    AgentPullRequestEnds.layer,
    ProviderSessionManager.layerWithOptions({
      ...(input.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: input.idleTimeoutMs }),
      ...(input.maxIdlePinMs === undefined ? {} : { maxIdlePinMs: input.maxIdlePinMs }),
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          AgentPullRequestEnds.layer,
          (input.registryLayer ?? layerRegistry).pipe(Layer.provideMerge(layerMcpProviderSessions)),
          CommandOutputHub.layer.pipe(
            Layer.provide(Layer.merge(layerConfiguredEventSink, layerTestStores)),
          ),
          layerConfiguredEventSink,
          IdAllocator.layer,
          layerProviderEventIngestorTest,
          layerConfiguredMcpRegistry,
          layerTestStores,
          input.installationGateLayer ?? ProviderInstallationGate.layer,
          ThreadCommandExecutor.layer,
          ...(input.serverSettingsLayer === undefined ? [] : [input.serverSettingsLayer]),
          layerTestProjectService,
          ...(input.portDiscoveryLayer === undefined ? [] : [input.portDiscoveryLayer]),
          ...(input.skillManagerLayer === undefined ? [] : [input.skillManagerLayer]),
          ...(input.skillProjectionRegistryLayer === undefined
            ? []
            : [input.skillProjectionRegistryLayer]),
          ...(input.tagServiceLayer === undefined ? [] : [input.tagServiceLayer]),
          ...(input.serverConfigLayer === undefined ? [] : [input.serverConfigLayer]),
          ...(input.providerRegistryLayer === undefined ? [] : [input.providerRegistryLayer]),
          ...(input.providerInstanceRegistryLayer === undefined
            ? []
            : [input.providerInstanceRegistryLayer]),
          ...(input.managedFoldersLayer === undefined ? [] : [input.managedFoldersLayer]),
          ...(input.toolCallSweepGate === undefined
            ? []
            : [layerGatedToolCallSweepProjectionStore(input.toolCallSweepGate)]),
          ...(input.fileSystemLayer === undefined ? [] : [input.fileSystemLayer]),
        ),
      ),
    ),
  ).pipe(
    Layer.provideMerge(ThreadViewers.layer),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
}

const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-provider-session-manager")),
  getDescriptor: Effect.die("unused"),
});

const layerTestMcpRegistry = Layer.effect(
  McpSessionRegistry.McpSessionRegistry,
  McpSessionRegistry.__testing.make(),
).pipe(
  Layer.provide(Layer.succeed(HttpServer.HttpServer, fakeHttpServer)),
  Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, fakeEnvironment)),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerPausingMcpRegistry = (pause: {
  readonly armed: Ref.Ref<boolean>;
  readonly paused: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    McpSessionRegistry.McpSessionRegistry,
    Effect.gen(function* () {
      const delegate = yield* McpSessionRegistry.McpSessionRegistry;
      return McpSessionRegistry.McpSessionRegistry.of({
        ...delegate,
        resolve: (rawToken) =>
          Ref.getAndSet(pause.armed, false).pipe(
            Effect.flatMap((armed) =>
              armed
                ? Deferred.succeed(pause.paused, undefined).pipe(Effect.andThen(Effect.never))
                : delegate.resolve(rawToken),
            ),
          ),
      });
    }),
  ).pipe(Layer.provide(layerTestMcpRegistry));

const seedBrowserAccessProject = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const at = "2026-01-01T00:00:00.000Z";
    yield* projects.apply({
      aggregateKind: "project",
      aggregateId: projectId,
      sequence: 1,
      occurredAt: at,
      eventId: EventId.make(`project:${projectId}`),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Browser access project",
        workspaceRoot: process.cwd(),
        defaultModelSelection: null,
        scripts: [],
        createdAt: at,
        updatedAt: at,
      },
    });
  });

// Settings reads fail after the first `readsBeforeFailure`, as when the secret store can't be read.
const unreadableSettings =
  (readsBeforeFailure: number) => (layer: ReturnType<typeof ServerSettings.layerTest>) =>
    Layer.effect(
      ServerSettings.ServerSettingsService,
      Effect.gen(function* () {
        const service = yield* ServerSettings.ServerSettingsService;
        let reads = 0;
        return ServerSettings.ServerSettingsService.of({
          ...service,
          getSettings: Effect.suspend(() =>
            reads++ < readsBeforeFailure
              ? service.getSettings
              : Effect.fail(
                  new ServerSettingsError({
                    settingsPath: "settings.json",
                    operation: "read-secret",
                  }),
                ),
          ),
        });
      }),
    ).pipe(Layer.provide(layer));

function runBrowserAccessScenario(input: {
  readonly enableAgentBrowserAccess: boolean;
  readonly projectOverride: boolean;
  readonly deviceOverride?: boolean;
  readonly enableAgentDeviceAccess?: boolean;
  readonly enableDeviceSupport?: boolean;
  readonly createThread?: boolean;
  readonly projectExists?: boolean;
  readonly delegatedBy?: ThreadId;
  readonly toolOverrides?: ThreadToolOverrides;
  readonly settingsUnreadable?: boolean;
  readonly settingsReadsBeforeFailure?: number;
  readonly mcpServers?: ServerSettingsType["mcpServers"];
  readonly projectMcpServers?: McpServerProjectOverrides;
  readonly disabledAgentMcpServers?: ReadonlyArray<string>;
}) {
  return Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const projectId = ProjectId.make("project-provider-session-manager-browser-access");
    const threadId = ThreadId.make("thread-provider-session-manager-browser-access");

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      if (input.projectExists !== false) {
        yield* seedBrowserAccessProject(projectId);
      }
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      if (input.createThread !== false) {
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId,
              now,
              projectId,
              ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
              ...(input.toolOverrides === undefined ? {} : { toolOverrides: input.toolOverrides }),
            }),
          ],
        });
      }
      yield* manager
        .open({ threadId, providerSessionId, modelSelection, runtimePolicy })
        .pipe(Effect.ignore);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1_000,
          mcpConfigs,
          serverSettingsLayer: (input.settingsUnreadable === true ||
            input.settingsReadsBeforeFailure !== undefined
            ? unreadableSettings(input.settingsReadsBeforeFailure ?? 0)
            : (layer: ReturnType<typeof ServerSettings.layerTest>) => layer)(
            ServerSettings.layerTest({
              enableAgentBrowserAccess: input.enableAgentBrowserAccess,
              ...(input.mcpServers === undefined ? {} : { mcpServers: input.mcpServers }),
              ...(input.disabledAgentMcpServers === undefined
                ? {}
                : { disabledAgentMcpServers: input.disabledAgentMcpServers }),
              ...(input.enableAgentDeviceAccess === undefined
                ? {}
                : { enableAgentDeviceAccess: input.enableAgentDeviceAccess }),
              ...(input.enableDeviceSupport === undefined
                ? {}
                : { enableDeviceSupport: input.enableDeviceSupport }),
              projectSettingsOverrides: {
                [projectId]: {
                  enableAgentBrowserAccess: input.projectOverride,
                  ...(input.deviceOverride === undefined
                    ? {}
                    : { enableAgentDeviceAccess: input.deviceOverride }),
                  ...(input.projectMcpServers === undefined
                    ? {}
                    : { mcpServers: input.projectMcpServers }),
                },
              },
            }),
          ),
        }),
      ),
    );

    return (yield* Ref.get(mcpConfigs))[0];
  });
}

it.effect("ProviderSessionManagerV2 opens independent sessions concurrently", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const openStartedCount = yield* Ref.make(0);
    const firstOpenStarted = yield* Deferred.make<void>();
    const secondOpenStarted = yield* Deferred.make<void>();
    const releaseOpens = yield* Deferred.make<void>();
    const beforeOpen = () =>
      Effect.gen(function* () {
        const openNumber = yield* Ref.modify(openStartedCount, (count) => [count + 1, count + 1]);
        yield* Deferred.succeed(openNumber === 1 ? firstOpenStarted : secondOpenStarted, undefined);
        yield* Deferred.await(releaseOpens);
      });

    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const firstThreadId = ThreadId.make("thread-provider-session-manager-concurrent-a");
      const secondThreadId = ThreadId.make("thread-provider-session-manager-concurrent-b");
      const firstProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: firstThreadId,
      });
      const secondProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: secondThreadId,
      });

      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
          yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
        ],
      });
      const firstFiber = yield* manager
        .open({
          threadId: firstThreadId,
          providerSessionId: firstProviderSessionId,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(firstOpenStarted);
      const secondFiber = yield* manager
        .open({
          threadId: secondThreadId,
          providerSessionId: secondProviderSessionId,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkScoped);

      yield* Deferred.await(secondOpenStarted);
      assert.equal(yield* Ref.get(openStartedCount), 2);
      yield* Deferred.succeed(releaseOpens, undefined);
      const [firstRuntime, secondRuntime] = yield* Effect.all([
        Fiber.join(firstFiber),
        Fiber.join(secondFiber),
      ]);
      assert.notStrictEqual(firstRuntime, secondRuntime);
      assert.equal((yield* Ref.get(state)).openCount, 2);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen,
        }),
      ),
    );
  }),
);

it.effect("otherWorkingThreads reads only the unfinished runs of threads sharing the process", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: modelSelection.instanceId,
      });
      const [stopped, finished, working] = ["stopped", "finished", "working"].map((name) =>
        ThreadId.make(`thread-shared-process-${name}`),
      ) as [ThreadId, ThreadId, ThreadId];
      for (const threadId of [stopped, finished, working]) {
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      }
      const runId = idAllocator.derive.run({ threadId: working, ordinal: 1 });
      yield* eventSink.write({
        events: [
          {
            id: yield* idAllocator.allocate.event({ threadId: working }),
            type: "run.created",
            threadId: working,
            runId,
            driver: CODEX_DRIVER,
            occurredAt: now,
            payload: makeRun(working, runId, now, { status: "running" }),
          },
        ],
      });
      // Reading this finished run fails, and an unreadable thread counts as working.
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('obsolete-run', ${finished}, 1, 'codex', 'completed',
          '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;
      assert.deepEqual(
        yield* manager.otherWorkingThreads({ providerSessionId, threadId: stopped }),
        [working],
      );
    }).pipe(Effect.provide(Layer.merge(layerTest({ state }), layerTestDatabase)));
  }),
);

it.effect("ProviderSessionManagerV2 closes every live session for a provider instance", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const firstThreadId = ThreadId.make("thread-provider-session-manager-logout-a");
      const secondThreadId = ThreadId.make("thread-provider-session-manager-logout-b");
      const firstProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: firstThreadId,
      });
      const secondProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: secondThreadId,
      });

      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
          yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
        ],
      });
      yield* manager.open({
        threadId: firstThreadId,
        providerSessionId: firstProviderSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* manager.open({
        threadId: secondThreadId,
        providerSessionId: secondProviderSessionId,
        modelSelection,
        runtimePolicy,
      });

      yield* manager.closeInstance(modelSelection.instanceId);

      assert.isTrue(Option.isNone(yield* manager.get(firstProviderSessionId)));
      assert.isTrue(Option.isNone(yield* manager.get(secondProviderSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 2);
      // Like Codex and Claude, the fake adapter never ends its event queue; release must still stop the pump.
      const ended = [yield* Queue.take(eventStreamsEnded), yield* Queue.take(eventStreamsEnded)];
      assert.sameMembers(ended, [firstProviderSessionId, secondProviderSessionId]);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          eventStreamsEnded,
        }),
      ),
    );
  }),
);

it.effect("ProviderSessionManagerV2 releases sessions when their provider instance retires", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
    const retired = yield* Deferred.make<void>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-retired");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      assert.isTrue(yield* manager.isLive(providerSessionId));

      yield* Deferred.succeed(retired, undefined);

      assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
      assert.isFalse(yield* manager.isLive(providerSessionId));
      assert.equal((yield* Ref.get(state)).closeCount, 1);
    });

    yield* effect.pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, eventStreamsEnded, retired })),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 waits for in-flight opens before removing instance resources",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const openStarted = yield* Deferred.make<void>();
      const releaseOpen = yield* Deferred.make<void>();
      const cleanupStarted = yield* Deferred.make<void>();
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread-provider-session-manager-delete-race");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
          ],
        });
        const opening = yield* manager
          .open({ threadId, providerSessionId, modelSelection, runtimePolicy })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(openStarted);
        const deleting = yield* manager
          .withInstanceClosed(
            modelSelection.instanceId,
            Effect.gen(function* () {
              assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
              assert.equal((yield* Ref.get(state)).closeCount, 1);
              yield* Deferred.succeed(cleanupStarted, undefined);
            }),
          )
          .pipe(Effect.forkChild({ startImmediately: true }));
        assert.isFalse(yield* Deferred.isDone(cleanupStarted));
        yield* Deferred.succeed(releaseOpen, undefined);
        yield* Fiber.join(opening);
        yield* Fiber.join(deleting);
        assert.isTrue(yield* Deferred.isDone(cleanupStarted));
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            beforeOpen: () =>
              Deferred.succeed(openStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseOpen)),
              ),
          }),
        ),
      );
    }),
);

it.effect.each([false, true])(
  "a superseded adapter's session finishes its turn, then the next turn reopens (dev server listening: %s)",
  (listening) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const superseded = yield* Deferred.make<void>();
      const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-superseded");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const input = { threadId, providerSessionId, modelSelection, runtimePolicy };
        const runtime = yield* manager.open(input);
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });
        yield* runtime.resumeThread({ providerThread });
        yield* manager.holdForTurnStart(
          { providerSessionId, providerThreadId: providerThread.id, runOrdinal: 1 },
          Effect.gen(function* () {
            yield* Deferred.succeed(superseded, undefined);
            assert.isTrue(yield* manager.isLive(providerSessionId));
          }),
        );
        if (!listening) {
          assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
          assert.isFalse(yield* manager.isLive(providerSessionId));
        }
        // A listening dev server pins the session, but the next turn still opens on the new catalog.
        assert.notStrictEqual(yield* manager.open(input), runtime);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            eventStreamsEnded,
            superseded,
            ...(listening && {
              portDiscoveryLayer: PortScanner.layerTestWith({
                hasAgentServerForThreads: () => Effect.succeed(true),
              }),
            }),
          }),
        ),
      );
    }),
);

it.effect(
  "open honors synchronous superseded and retired state before async listener fibers run",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const isSuperseded = yield* Ref.make(false);
      const isRetired = yield* Ref.make(false);
      const supersededSignal = yield* Deferred.make<void>();
      const retiredSignal = yield* Deferred.make<void>();
      const current = yield* Ref.make<ProviderAdapter.ProviderAdapter["Service"] | undefined>(
        undefined,
      );
      const replacement = yield* makeProviderAdapter(state).pipe(
        Effect.provide(McpProviderSessions.layer),
      );
      const registryLayer = Layer.effect(
        ProviderAdapterRegistry.ProviderAdapterRegistryV2,
        Effect.gen(function* () {
          const base = yield* makeProviderAdapter(state);
          const first: ProviderAdapter.ProviderAdapter["Service"] = {
            ...base,
            superseded: Deferred.await(supersededSignal),
            isSuperseded: Ref.get(isSuperseded),
            retired: Deferred.await(retiredSignal),
            isRetired: Ref.get(isRetired),
          };
          yield* Ref.set(current, first);
          return ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            get: (instanceId) =>
              Ref.get(current).pipe(
                Effect.flatMap((adapter) =>
                  adapter === undefined
                    ? Effect.fail(
                        new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                          instanceId,
                        }),
                      )
                    : Effect.succeed({
                        ...adapter,
                        isCurrent: Ref.get(current).pipe(
                          Effect.map((latest) => latest === adapter),
                        ),
                      }),
                ),
              ),
            list: () => Effect.succeed([modelSelection.instanceId]),
          });
        }),
      ).pipe(Layer.provide(McpProviderSessions.layer));

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadA = ThreadId.make("thread-shared-race-a");
        const threadB = ThreadId.make("thread-shared-race-b");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: threadA, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: threadB, now }),
          ],
        });
        const inputA = { threadId: threadA, providerSessionId, modelSelection, runtimePolicy };
        const inputB = { threadId: threadB, providerSessionId, modelSelection, runtimePolicy };
        const runtime = yield* manager.open(inputA);
        const providerThreadA = makeProviderThread({
          idAllocator,
          threadId: threadA,
          providerSessionId,
          now,
        });
        yield* runtime.resumeThread({ providerThread: providerThreadA });

        yield* manager.holdForTurnStart(
          { providerSessionId, providerThreadId: providerThreadA.id, runOrdinal: 1 },
          Effect.gen(function* () {
            // Catalog-only swap: registry swapped and marked superseded, but the background
            // superseded listener fiber has not run yet.
            yield* Ref.set(isSuperseded, true);
            yield* Ref.set(current, replacement);
            const duringCatalogDrain = yield* manager.open(inputB);
            assert.strictEqual(duringCatalogDrain, runtime);
            assert.equal((yield* Ref.get(state)).closeCount, 0);

            // Background superseded listener finishes, then a non-catalog change retires the
            // draining adapter before releaseWhenRetired runs.
            yield* Deferred.succeed(supersededSignal, undefined);
            yield* Effect.yieldNow;
            yield* Ref.set(isRetired, true);
            const afterRetire = yield* manager.open(inputB);
            assert.notStrictEqual(afterRetire, runtime);
            assert.equal((yield* Ref.get(state)).closeCount, 1);
          }),
        );
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            registryLayer,
          }),
        ),
      );
    }),
);

it.effect("shared busy session survives catalog edit and drops immediately once retired", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const testSnapshot: ProviderInstance["snapshot"] = {
      resolveMaintenance: () => Effect.die("unused"),
      getSnapshot: Effect.succeed({
        provider: CODEX_DRIVER,
        driver: CODEX_DRIVER,
        instanceId: modelSelection.instanceId,
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-12-17T00:00:00.000Z",
        models: [],
        slashCommands: [],
        skills: [],
      }),
      refresh: Effect.die("unused"),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
    };
    const driver: AnyProviderDriver<McpProviderSessions.McpProviderSessions> = {
      driverKind: CODEX_DRIVER,
      metadata: { displayName: "Codex" },
      configSchema: Schema.Unknown,
      defaultConfig: () => ({}),
      create: (createInput) =>
        Effect.gen(function* () {
          const adapter = yield* makeProviderAdapter(state);
          return {
            instanceId: createInput.instanceId,
            driverKind: CODEX_DRIVER,
            continuationIdentity: defaultProviderContinuationIdentity({
              driverKind: CODEX_DRIVER,
              instanceId: createInput.instanceId,
            }),
            displayName: createInput.displayName,
            enabled: createInput.enabled,
            snapshot: testSnapshot,
            orchestrationAdapter: { ...adapter, checksVersionAtHandshake: true },
            textGeneration: {} as ProviderInstance["textGeneration"],
          };
        }),
    };
    const baseEntry = {
      driver: CODEX_DRIVER,
      enabled: true,
      config: { customModels: ["old"] },
    };
    const mcpSessions = yield* McpProviderSessions.McpProviderSessions.pipe(
      Effect.provide(McpProviderSessions.layer),
    );
    const secretResolver = SecretResolver.SecretResolver.of({
      label: (provider) => Effect.succeed(provider),
      read: () => Effect.succeed([]),
      invalidate: () => Effect.void,
    });
    const withDriverEnv = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(McpProviderSessions.McpProviderSessions, mcpSessions),
        Effect.provideService(SecretResolver.SecretResolver, secretResolver),
      );
    const { registry, mutator } = yield* ProviderInstanceRegistry.makeProviderInstanceRegistry({
      drivers: [driver],
      configMap: { [modelSelection.instanceId]: baseEntry },
    }).pipe(withDriverEnv);
    const registryLayer = ProviderAdapterRegistry.layerFromProviderInstanceRegistry.pipe(
      Layer.provide(Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, registry)),
      Layer.provide(ModelManifest.layerTest),
    );

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadA = ThreadId.make("thread-shared-superseded-a");
      const threadB = ThreadId.make("thread-shared-superseded-b");
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: modelSelection.instanceId,
      });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId: threadA, now }),
          yield* makeThreadCreatedEvent({ idAllocator, threadId: threadB, now }),
        ],
      });
      const inputA = { threadId: threadA, providerSessionId, modelSelection, runtimePolicy };
      const inputB = { threadId: threadB, providerSessionId, modelSelection, runtimePolicy };
      const runtime = yield* manager.open(inputA);
      const providerThreadA = makeProviderThread({
        idAllocator,
        threadId: threadA,
        providerSessionId,
        now,
      });
      yield* runtime.resumeThread({ providerThread: providerThreadA });

      yield* manager.holdForTurnStart(
        { providerSessionId, providerThreadId: providerThreadA.id, runOrdinal: 1 },
        Effect.gen(function* () {
          // Scenario A: catalog-only edit must not let an immediate open kill the busy session
          // before background superseded listeners run.
          yield* mutator
            .reconcile({
              [modelSelection.instanceId]: { ...baseEntry, config: { customModels: ["new"] } },
            })
            .pipe(withDriverEnv);
          const duringCatalogDrain = yield* manager.open(inputB);
          assert.strictEqual(duringCatalogDrain, runtime);
          assert.equal((yield* Ref.get(state)).closeCount, 0);

          // Let background superseded listener settle, then retire via runtime config change
          // and immediately open before releaseWhenRetired runs.
          yield* Effect.yieldNow;
          yield* mutator
            .reconcile({
              [modelSelection.instanceId]: {
                ...baseEntry,
                config: { customModels: ["new"], binaryPath: "/custom/codex" },
              },
            })
            .pipe(withDriverEnv);
          const afterRetire = yield* manager.open(inputB);
          assert.notStrictEqual(afterRetire, runtime);
          assert.equal((yield* Ref.get(state)).closeCount, 1);
        }),
      );
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          registryLayer,
        }),
      ),
    );
  }),
);

it.effect("reopens on the replacement adapter when a catalog edit lands during cold open", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const firstOpenStarted = yield* Deferred.make<void>();
    const releaseFirstOpen = yield* Deferred.make<void>();
    let adapterCount = 0;
    const testSnapshot: ProviderInstance["snapshot"] = {
      resolveMaintenance: () => Effect.die("unused"),
      getSnapshot: Effect.succeed({
        provider: CODEX_DRIVER,
        driver: CODEX_DRIVER,
        instanceId: modelSelection.instanceId,
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-12-17T00:00:00.000Z",
        models: [],
        slashCommands: [],
        skills: [],
      }),
      refresh: Effect.die("unused"),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
    };
    const driver: AnyProviderDriver<McpProviderSessions.McpProviderSessions> = {
      driverKind: CODEX_DRIVER,
      metadata: { displayName: "Codex" },
      configSchema: Schema.Unknown,
      defaultConfig: () => ({}),
      create: (createInput) =>
        Effect.gen(function* () {
          const isFirst = ++adapterCount === 1;
          const adapter = yield* makeProviderAdapter(
            state,
            isFirst
              ? {
                  beforeOpen: () =>
                    Deferred.succeed(firstOpenStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseFirstOpen)),
                    ),
                }
              : undefined,
          );
          return {
            instanceId: createInput.instanceId,
            driverKind: CODEX_DRIVER,
            continuationIdentity: defaultProviderContinuationIdentity({
              driverKind: CODEX_DRIVER,
              instanceId: createInput.instanceId,
            }),
            displayName: createInput.displayName,
            enabled: createInput.enabled,
            snapshot: testSnapshot,
            orchestrationAdapter: { ...adapter, checksVersionAtHandshake: true },
            textGeneration: {} as ProviderInstance["textGeneration"],
          };
        }),
    };
    const baseEntry = {
      driver: CODEX_DRIVER,
      enabled: true,
      config: { customModels: ["old"] },
    };
    const mcpSessions = yield* McpProviderSessions.McpProviderSessions.pipe(
      Effect.provide(McpProviderSessions.layer),
    );
    const secretResolver = SecretResolver.SecretResolver.of({
      label: (provider) => Effect.succeed(provider),
      read: () => Effect.succeed([]),
      invalidate: () => Effect.void,
    });
    const withDriverEnv = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(McpProviderSessions.McpProviderSessions, mcpSessions),
        Effect.provideService(SecretResolver.SecretResolver, secretResolver),
      );
    const { registry, mutator } = yield* ProviderInstanceRegistry.makeProviderInstanceRegistry({
      drivers: [driver],
      configMap: { [modelSelection.instanceId]: baseEntry },
    }).pipe(withDriverEnv);
    const firstAdapter = (yield* registry.getInstance(modelSelection.instanceId))!
      .orchestrationAdapter;
    const registryLayer = ProviderAdapterRegistry.layerFromProviderInstanceRegistry.pipe(
      Layer.provide(Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, registry)),
      Layer.provide(ModelManifest.layerTest),
    );

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-cold-open-catalog-swap");
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: modelSelection.instanceId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const openFiber = yield* manager
        .open({ threadId, providerSessionId, modelSelection, runtimePolicy })
        .pipe(Effect.forkScoped);

      yield* Deferred.await(firstOpenStarted);
      yield* mutator
        .reconcile({
          [modelSelection.instanceId]: { ...baseEntry, config: { customModels: ["new"] } },
        })
        .pipe(withDriverEnv);
      yield* Deferred.succeed(releaseFirstOpen, undefined);

      yield* Fiber.join(openFiber);
      yield* Effect.yieldNow;
      assert.isTrue(yield* manager.isLive(providerSessionId));
      assert.equal((yield* Ref.get(state)).openCount, 2);
      assert.equal((yield* Ref.get(state)).closeCount, 1);
      assert.isTrue(yield* firstAdapter.isRetired!);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          registryLayer,
        }),
      ),
    );
  }),
);

const NO_MAC = "00:00:00:00:00:00";
it.effect.each<{
  readonly outcome: string;
  readonly address: string | undefined;
  /** Hardware address by IP address of the interfaces that are up after the change. */
  readonly up?: Readonly<Record<string, string>>;
  readonly reopens?: boolean;
  readonly shared?: boolean;
  readonly listening?: boolean;
  readonly unmarked?: boolean;
  readonly wakingUp?: boolean;
  readonly working?: boolean;
  readonly hidden?: boolean;
}>([
  { outcome: "reopens an idle session", address: "192.168.7.5", reopens: true },
  {
    outcome: "reopens an idle session behind a new VPN",
    address: "10.9.0.2",
    up: { "10.0.1.2": "aa:00:00:00:00:01", "10.9.0.2": NO_MAC },
    reopens: true,
  },
  {
    outcome: "keeps a session whose network is still up",
    address: "10.0.1.3",
    up: { "10.0.1.2": "aa:00:00:00:00:01", "10.0.1.3": "aa:00:00:00:00:02" },
  },
  { outcome: "keeps a session with a dev server", address: "192.168.7.5", listening: true },
  { outcome: "keeps a session not marked for this", address: "192.168.7.5", unmarked: true },
  { outcome: "keeps a session while offline", address: undefined },
  { outcome: "keeps a session in a sandbox", address: "192.168.7.5", hidden: true },
  { outcome: "keeps a session that just woke up", address: "192.168.7.5", wakingUp: true },
  {
    outcome: "keeps a shared thread that still works",
    address: "192.168.7.5",
    shared: true,
    working: true,
  },
  { outcome: "unloads its own thread from a shared one", address: "192.168.7.5", shared: true },
])("after a network change the next turn $outcome", (row) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const address = yield* Ref.make<string | undefined>("10.0.1.2");
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: modelSelection.instanceId,
      });
      const start = Effect.fnUntraced(function* (nativeThreadId: string) {
        const threadId = ThreadId.make(`thread-provider-session-manager-${nativeThreadId}`);
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const open = manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        const runtime = yield* open;
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
          nativeThreadId,
        });
        yield* runtime.resumeThread({ providerThread });
        return { open, runtime, providerThread };
      });
      const idle = yield* start("idle");
      const nextTurns = Effect.gen(function* () {
        if (!row.reopens) assert.strictEqual(yield* idle.open, idle.runtime);
        yield* Ref.set(address, row.address);
        assert.equal((yield* idle.open) !== idle.runtime, row.reopens === true);
      });
      if (row.shared) {
        const busy = yield* start("busy");
        yield* manager.holdForTurnStart(
          { providerSessionId, providerThreadId: busy.providerThread.id, runOrdinal: 1 },
          nextTurns,
        );
      } else {
        yield* nextTurns;
      }
      const { unloadedNativeThreadIds } = yield* Ref.get(state);
      assert.deepEqual(unloadedNativeThreadIds, row.shared && !row.working ? ["idle"] : []);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          ...(!row.shared && { capabilities: ExclusiveCapabilities }),
          runtime: {
            ...(!row.unmarked && { releaseOnNetworkChange: Effect.succeed(!row.wakingUp) }),
            ...(row.working && { hasPendingBackgroundWorkForThread: () => Effect.succeed(true) }),
          },
          portDiscoveryLayer: PortScanner.layerTestWith({
            hasAgentServerForThreads: () => Effect.succeed(row.listening === true),
          }),
        }),
      ),
      Effect.provideService(HostProcess.InternetAddress, Ref.get(address)),
      Effect.provideService(HostProcess.NetworkInterfaces, () => {
        if (row.hidden) throw new Error("Unknown system error 97");
        return {
          up: Object.entries(row.up ?? { [row.address ?? ""]: "aa:00:00:00:00:03" }).map(
            ([ip, mac]) => ({
              address: ip,
              mac,
              netmask: "255.255.255.0",
              family: "IPv4" as const,
              internal: false,
              cidr: null,
            }),
          ),
        };
      }),
    );
  }),
);

it.effect(
  "a replaced program reopens a shared session unless another thread is starting on it",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const replaced = yield* Ref.make(false);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        const open = Effect.fnUntraced(function* (name: string) {
          const threadId = ThreadId.make(`thread-provider-session-manager-${name}`);
          yield* eventSink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
          });
          return manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        });
        const openFirst = Effect.scoped(yield* open("first"));
        const openSecond = yield* open("second");
        const original = yield* openFirst;
        yield* Ref.set(replaced, true);
        const reopened = yield* openFirst;
        assert.notStrictEqual(reopened, original);
        yield* Ref.set(replaced, false);
        yield* Effect.gen(function* () {
          assert.strictEqual(yield* openSecond, reopened);
          yield* Ref.set(replaced, true);
          assert.strictEqual(yield* openFirst, reopened);
        }).pipe(Effect.scoped);
        // The second thread's start ended without a turn.
        assert.notStrictEqual(yield* openFirst, reopened);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            runtime: { programReplaced: Ref.get(replaced) },
          }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 opens a duplicate session only once", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const openStartedCount = yield* Ref.make(0);
    const firstOpenStarted = yield* Deferred.make<void>();
    const releaseOpen = yield* Deferred.make<void>();
    const beforeOpen = () =>
      Ref.updateAndGet(openStartedCount, (count) => count + 1).pipe(
        Effect.tap(() => Deferred.succeed(firstOpenStarted, undefined)),
        Effect.andThen(Deferred.await(releaseOpen)),
      );

    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-single-flight");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const open = manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const firstFiber = yield* open.pipe(Effect.forkScoped);
      yield* Deferred.await(firstOpenStarted);
      const secondFiber = yield* open.pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.equal(yield* Ref.get(openStartedCount), 1);

      yield* Deferred.succeed(releaseOpen, undefined);
      const [firstRuntime, secondRuntime] = yield* Effect.all([
        Fiber.join(firstFiber),
        Fiber.join(secondFiber),
      ]);
      assert.strictEqual(firstRuntime, secondRuntime);
      assert.equal((yield* Ref.get(state)).openCount, 1);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen,
        }),
      ),
    );
  }),
);

it.effect.each(["replacement", "removal"] as const)(
  "ProviderSessionManagerV2 retires stale runtimes on %s without losing native resume state",
  (change) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const current = yield* Ref.make<ProviderAdapter.ProviderAdapter["Service"] | undefined>(
        undefined,
      );
      const opened = yield* Ref.make<
        ReadonlyArray<ProviderAdapter.ProviderAdapterOpenSessionInput>
      >([]);
      const beforeOpen = (input: ProviderAdapter.ProviderAdapterOpenSessionInput) =>
        Ref.update(opened, (inputs) => [...inputs, input]);
      const registryLayer = Layer.effect(
        ProviderAdapterRegistry.ProviderAdapterRegistryV2,
        Effect.gen(function* () {
          yield* Ref.set(current, yield* makeProviderAdapter(state, { beforeOpen }));
          return ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            get: (instanceId) =>
              Ref.get(current).pipe(
                Effect.flatMap((adapter) =>
                  adapter === undefined
                    ? Effect.fail(
                        new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                          instanceId,
                        }),
                      )
                    : Effect.succeed({
                        ...adapter,
                        isCurrent: Ref.get(current).pipe(
                          Effect.map((latest) => latest === adapter),
                        ),
                      }),
                ),
              ),
            list: () => Effect.succeed([modelSelection.instanceId]),
          });
        }),
      ).pipe(Layer.provide(McpProviderSessions.layer));

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread-provider-runtime-replacement");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const now = yield* DateTime.now;
        const nativeThreadId = "native-thread";
        const providerThread = {
          ...makeProviderThread({ idAllocator, threadId, providerSessionId, now, nativeThreadId }),
          nativeConversationHeadRef: {
            driver: CODEX_DRIVER,
            nativeId: "native-head",
            strength: "strong" as const,
          },
          nativeMetadata: { itemIdentityVersion: 2 as const, modelSelection },
        };
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "provider-thread.updated",
              threadId,
              occurredAt: now,
              payload: providerThread,
            },
          ],
        });
        const input = {
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
          initialNativeThreadId: nativeThreadId,
          initialProviderItemIdentityVersion: 2 as const,
        };
        const original = yield* manager.open(input);
        yield* original.resumeThread({ providerThread, threadId, modelSelection, runtimePolicy });
        assert.strictEqual(yield* manager.open(input), original);
        assert.equal((yield* Ref.get(state)).openCount, 1);
        const resumeFromSession = original.providerSession;

        yield* Ref.set(
          current,
          change === "removal" ? undefined : yield* makeProviderAdapter(state, { beforeOpen }),
        );
        const open = manager.open({ ...input, resumeFromSession }).pipe(Effect.result);
        const [result, concurrent] = yield* Effect.all([open, open], {
          concurrency: "unbounded",
        });
        assert.equal((yield* Ref.get(state)).closeCount, 1);
        if (change === "replacement") {
          assert.equal(result._tag, "Success");
          if (result._tag !== "Success") return;
          assert.equal(concurrent._tag, "Success");
          if (concurrent._tag !== "Success") return;
          assert.strictEqual(concurrent.success, result.success);
          assert.notStrictEqual(result.success, original);
          assert.strictEqual(yield* manager.open(input), result.success);
          assert.equal((yield* Ref.get(state)).openCount, 2);
          const reopened = (yield* Ref.get(opened)).at(-1)!;
          assert.equal(reopened.initialNativeThreadId, input.initialNativeThreadId);
          assert.equal(reopened.initialProviderItemIdentityVersion, 2);
          assert.deepEqual(reopened.resumeFromSession, resumeFromSession);
          yield* result.success.resumeThread({
            providerThread,
            threadId,
            modelSelection,
            runtimePolicy,
          });
          assert.equal((yield* Ref.get(state)).resumeCount, 2);
        } else {
          assert.equal(result._tag, "Failure");
          assert.isFalse(yield* manager.isLive(providerSessionId));
        }
        const { providerThreads } = yield* projections.getThreadRecords(threadId, [
          "providerThreads",
        ]);
        assert.deepEqual(providerThreads[0]?.nativeThreadRef, providerThread.nativeThreadRef);
        assert.deepEqual(
          providerThreads[0]?.nativeConversationHeadRef,
          providerThread.nativeConversationHeadRef,
        );
        assert.deepEqual(providerThreads[0]?.nativeMetadata, providerThread.nativeMetadata);
        assert.equal(providerThreads[0]?.status, "idle");
      }).pipe(Effect.provide(layerTest({ state, registryLayer, idleTimeoutMs: 60_000 })));
    }),
);

it.effect(
  "ProviderSessionManagerV2 starts a thread's session without its last agent's OOM kill",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const owner = ThreadId.make("thread-provider-session-manager-oom-owner");
      const joiner = ThreadId.make("thread-provider-session-manager-oom-joiner");
      const oomKilledThreads = new Set<string>([owner, joiner]);
      const agentScope = {
        ...AgentScope.defaultValue(),
        oomKilled: (id: string) => Effect.sync(() => oomKilledThreads.has(id)),
        clear: (id: string) => Effect.sync(() => void oomKilledThreads.delete(id)),
      };

      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: owner,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: owner, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: joiner, now }),
          ],
        });
        yield* manager.open({ threadId: owner, providerSessionId, modelSelection, runtimePolicy });
        assert.isFalse(yield* agentScope.oomKilled(owner));

        yield* manager.open({ threadId: joiner, providerSessionId, modelSelection, runtimePolicy });
        assert.isFalse(yield* agentScope.oomKilled(joiner));

        oomKilledThreads.add(owner);
        yield* manager.open({ threadId: owner, providerSessionId, modelSelection, runtimePolicy });
        assert.isTrue(yield* agentScope.oomKilled(owner));
        assert.equal((yield* Ref.get(state)).openCount, 1);
      });

      yield* effect.pipe(
        Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })),
        Effect.provideService(AgentScope, agentScope),
      );
    }),
);

it.effect("ProviderSessionManagerV2 cleans up an open interrupted mid-handshake", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const handshakeStarted = yield* Deferred.make<void>();
    const holdHandshake = yield* Ref.make(true);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-interrupted-open");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });

      const opening = yield* manager
        .open({ threadId, providerSessionId, modelSelection, runtimePolicy })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(handshakeStarted);
      const issued = (yield* Ref.get(mcpConfigs)).at(-1);
      const token = issued?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(token);
      assert.isDefined(yield* registry.resolve(token!));

      yield* Fiber.interrupt(opening);

      assert.equal((yield* Ref.get(state)).closeCount, 1);
      assert.isUndefined(yield* registry.resolve(token!));
      assert.isUndefined(yield* mcpSessions.read(threadId));
      assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));

      yield* Ref.set(holdHandshake, false);
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      const replacement = (yield* Ref.get(mcpConfigs)).at(-1);
      const replacementToken = replacement?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(replacementToken);
      assert.notEqual(replacementToken, token);
      const projection = yield* projectionStore.getThreadProjection(threadId);
      assert.equal(projection.providerSessions.at(-1)?.status, "ready");

      yield* manager.close(providerSessionId);
      assert.isUndefined(yield* registry.resolve(replacementToken!));
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          mcpConfigs,
          beforeOpen: () =>
            Ref.get(holdHandshake).pipe(
              Effect.flatMap((hold) =>
                hold
                  ? Deferred.succeed(handshakeStarted, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.void,
              ),
            ),
          spawnBeforeOpen: true,
        }),
      ),
    );
  }),
);

// regression: #15571 an interrupted session start did not clean up
it.effect("ProviderSessionManagerV2 still idles out a session releaseUnlessBusy kept", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-kept-idles");
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: modelSelection.instanceId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const providerThread = makeProviderThread({
        idAllocator,
        threadId,
        providerSessionId,
        now,
        nativeThreadId: `native-${threadId}`,
      });
      const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
      yield* runtime.startTurn({
        appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
        threadId,
        runId,
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
        rootNodeId: idAllocator.derive.rootNode({ runId }),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
          text: "turn",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });

      const change = yield* manager
        .withInstanceClosed(
          modelSelection.instanceId,
          Effect.die("Must not change a busy provider"),
          true,
        )
        .pipe(Effect.result);
      assert.equal(change._tag, "Failure");
      assert.isTrue(yield* manager.isLive(providerSessionId));

      assert.isFalse(
        yield* manager.releaseUnlessBusy({
          providerSessionId,
          ownProviderThreadIds: [providerThread.id],
          throughRunOrdinal: 1,
          keepIf: Effect.succeed(true),
          reason: "manual_shutdown",
        }),
      );
      assert.isTrue(yield* manager.isLive(providerSessionId));
      // The stopped run 1 never reports its end.
      yield* TestClock.adjust("2 seconds");
      assert.isFalse(yield* manager.isLive(providerSessionId));
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })));
  }),
);

it.effect(
  "ProviderSessionManagerV2 keeps a shared session a sibling is busy on when releasing",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const stopping = ThreadId.make("thread-provider-session-manager-release-stopping");
        const sibling = ThreadId.make("thread-provider-session-manager-release-sibling");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: stopping, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: sibling, now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId: stopping,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* manager.open({
          threadId: sibling,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const providerThreadOf = (threadId: ThreadId) =>
          makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
            nativeThreadId: `native-${threadId}`,
          });
        const runId = idAllocator.derive.run({ threadId: sibling, ordinal: 1 });
        yield* runtime.startTurn({
          appThread: (yield* projectionStore.getThreadProjection(sibling)).thread,
          threadId: sibling,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId }),
          providerThread: providerThreadOf(sibling),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: yield* idAllocator.allocate.message({ threadId: sibling, ordinal: 1 }),
            text: "turn",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        });
        const release = (own: ThreadId) =>
          manager.releaseUnlessBusy({
            providerSessionId,
            ownProviderThreadIds: [providerThreadOf(own).id],
            throughRunOrdinal: 1,
            reason: "manual_shutdown",
          });

        assert.isFalse(yield* release(stopping));
        assert.isTrue(yield* manager.isLive(providerSessionId));
        assert.isTrue(yield* release(sibling));
        assert.isFalse(yield* manager.isLive(providerSessionId));

        // A turn that starts on a runtime released meanwhile fails instead of running on it.
        const startOnReleasedRuntime = Effect.gen(function* () {
          const lateRunId = idAllocator.derive.run({ threadId: stopping, ordinal: 1 });
          return yield* Effect.flip(
            runtime.startTurn({
              appThread: (yield* projectionStore.getThreadProjection(stopping)).thread,
              threadId: stopping,
              runId: lateRunId,
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: idAllocator.derive.runAttempt({ runId: lateRunId, attemptOrdinal: 1 }),
              rootNodeId: idAllocator.derive.rootNode({ runId: lateRunId }),
              providerThread: providerThreadOf(stopping),
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: yield* idAllocator.allocate.message({ threadId: stopping, ordinal: 1 }),
                text: "turn",
                attachments: [],
              },
              modelSelection,
              runtimePolicy,
            }),
          );
        });
        assert.equal((yield* startOnReleasedRuntime)._tag, "ProviderAdapterTurnStartError");

        // Nor may it leave its turn busy on a replacement opened under the same id.
        yield* manager.open({
          threadId: sibling,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.equal((yield* startOnReleasedRuntime)._tag, "ProviderAdapterTurnStartError");
        assert.isTrue(yield* release(sibling));
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60 * 60_000 })));
    }),
);

it.effect("ProviderSessionManagerV2 stops a session still opening when its layer shuts down", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const handshakeStarted = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-shutdown-during-open");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager
        .open({ threadId, providerSessionId, modelSelection, runtimePolicy })
        .pipe(Effect.forkDetach);
      yield* Deferred.await(handshakeStarted);
      assert.equal((yield* Ref.get(state)).closeCount, 0);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen: () =>
            Deferred.succeed(handshakeStarted, undefined).pipe(Effect.andThen(Effect.never)),
          spawnBeforeOpen: true,
        }),
      ),
    );

    assert.equal((yield* Ref.get(state)).closeCount, 1);
  }),
);

it.effect(
  "ProviderSessionManagerV2 projects idle extension statuses and rejects a retired runtime's updates",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread-extension-status");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const firstClient = yield* runtime.subscribeEvents!();
        const secondClient = yield* runtime.subscribeEvents!();
        const oldQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(oldQueue);
        const statuses = [{ key: "watch", text: "Watching 4 files" }];
        yield* Queue.offer(oldQueue!, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: { ...runtime.providerSession, extensionStatuses: statuses },
        });
        yield* Effect.all([
          firstClient.events.pipe(Stream.runHead),
          secondClient.events.pipe(Stream.runHead),
        ]);
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions.at(-1)
            ?.extensionStatuses,
          statuses,
        );
        const reused = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.deepEqual(reused.providerSession.extensionStatuses, statuses);
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "provider-session.updated",
              threadId,
              driver: CODEX_DRIVER,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: yield* DateTime.now,
              payload: reused.providerSession,
            },
          ],
        });
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions.at(-1)
            ?.extensionStatuses,
          statuses,
        );
        yield* manager.close(providerSessionId);
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions.at(-1)
            ?.extensionStatuses,
          [],
        );
        const replacement = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const replacementClient = yield* replacement.subscribeEvents!();
        const newQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(newQueue);
        yield* Queue.offer(oldQueue!, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: {
            ...runtime.providerSession,
            extensionStatuses: [{ key: "stale", text: "Old session" }],
          },
        });
        yield* Queue.offer(newQueue!, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: {
            ...replacement.providerSession,
            extensionStatuses: [{ key: "new", text: "New session" }],
          },
        });
        yield* replacementClient.events.pipe(Stream.runHead);
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions.at(-1)
            ?.extensionStatuses,
          [{ key: "new", text: "New session" }],
        );
        assert.lengthOf((yield* projectionStore.getThreadProjection(threadId)).messages, 0);
        assert.lengthOf((yield* projectionStore.getThreadProjection(threadId)).turnItems, 0);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            extensionStatuses: [{ key: "initial", text: "Watching" }],
          }),
        ),
      );
    }),
);

it.effect.each(["idle", "background", "probe-error", "new-activity"] as const)(
  "ProviderSessionManagerV2 cleanup releases only idle sessions: %s",
  (scenario) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const probe = yield* Ref.make<Effect.Effect<boolean>>(Effect.succeed(false));
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("cleanup-idle-session");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
          ],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        yield* Ref.set(
          probe,
          scenario === "background"
            ? Effect.succeed(true)
            : scenario === "probe-error"
              ? Effect.fail("unavailable").pipe(Effect.orDie)
              : scenario === "new-activity"
                ? Ref.set(probe, Effect.succeed(false)).pipe(
                    Effect.andThen(manager.get(providerSessionId)),
                    Effect.as(false),
                    Effect.orDie,
                  )
                : Effect.succeed(false),
        );
        assert.equal(yield* manager.releaseIfIdle(providerSessionId), scenario === "idle");
        assert.equal(yield* manager.isLive(providerSessionId), scenario !== "idle");
        if (scenario !== "idle") {
          yield* Ref.set(probe, Effect.succeed(false));
          assert.isTrue(yield* manager.releaseIfIdle(providerSessionId));
        }
        assert.equal((yield* Ref.get(state)).closeCount, 1);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            hasPendingBackgroundWork: Ref.get(probe).pipe(Effect.flatten),
          }),
        ),
      );
    }),
);

it.effect.each([
  { resume: "native resume", supportsNativeResume: true, minutes: 2 },
  { resume: "native resume and a viewer", supportsNativeResume: true, viewed: true, minutes: 8 },
  {
    resume: "native resume, its own process and a viewer",
    supportsNativeResume: true,
    shared: false,
    viewed: true,
    minutes: 8,
  },
  { resume: "no native resume", supportsNativeResume: false, minutes: 30 },
  {
    resume: "turn resume but no restart resume",
    supportsNativeResume: true,
    canResumeAfterRestart: false,
    minutes: 30,
  },
  {
    resume: "restart resume and its own idle timeout",
    supportsNativeResume: true,
    canResumeAfterRestart: true,
    runtimeIdleTimeoutMs: 30 * 60_000,
    minutes: 30,
  },
])(
  "ProviderSessionManagerV2 releases an idle session with $resume after $minutes minutes",
  ({
    supportsNativeResume,
    canResumeAfterRestart,
    runtimeIdleTimeoutMs,
    shared = true,
    viewed,
    minutes,
  }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const capabilities = {
        ...CodexCapabilities,
        sessions: {
          ...CodexCapabilities.sessions,
          supportsMultipleProviderThreadsPerSession: shared,
        },
        turns: { ...CodexCapabilities.turns, supportsNativeResume },
      };
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread-default-idle-timeout");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        if (viewed) {
          yield* (yield* ThreadViewers.ThreadViewers).view(threadId);
          const thread = { idAllocator, threadId, providerSessionId, now: yield* DateTime.now };
          const previous = makeProviderThread({ ...thread, nativeThreadId: "before-clear" });
          yield* runtime.resumeThread({ providerThread: previous });
          yield* manager.holdForTurnStart(
            { providerSessionId, providerThreadId: previous.id, runOrdinal: 1 },
            Effect.void,
          );
          yield* runtime.resumeThread({ providerThread: makeProviderThread(thread) });
        }
        yield* TestClock.adjust(minutes * 60_000 - 1_000);
        assert.isTrue(yield* manager.isLive(providerSessionId));
        if (viewed) {
          assert.deepEqual(
            (yield* Ref.get(state)).unloadedNativeThreadIds,
            shared ? ["before-clear"] : [],
          );
        }
        yield* TestClock.adjust("1 second");
        assert.isFalse(yield* manager.isLive(providerSessionId));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities,
            ...(canResumeAfterRestart === undefined ? {} : { canResumeAfterRestart }),
            ...(runtimeIdleTimeoutMs === undefined ? {} : { runtimeIdleTimeoutMs }),
          }),
        ),
      );
    }),
);

it.effect.each(["completed", "interrupted"] as const)(
  "ProviderSessionManagerV2 keeps a session while its baseline waits, then releases it (%s)",
  (outcome) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-turn-start-waits-on-baseline");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
          nativeThreadId: `native-${threadId}`,
        });
        const baselineDone = yield* Deferred.make<void>();
        const baselineStarted = yield* Deferred.make<void>();
        const waiting = yield* manager
          .holdForTurnStart(
            { providerSessionId, providerThreadId: providerThread.id, runOrdinal: 1 },
            Deferred.succeed(baselineStarted, undefined).pipe(
              Effect.andThen(Deferred.await(baselineDone)),
            ),
          )
          .pipe(Effect.forkChild);

        yield* Deferred.await(baselineStarted);
        yield* TestClock.adjust("5 seconds");
        assert.isTrue(yield* manager.isLive(providerSessionId));

        if (outcome === "interrupted") yield* Fiber.interrupt(waiting);
        else {
          yield* Deferred.succeed(baselineDone, undefined);
          yield* Fiber.join(waiting);
        }
        yield* TestClock.adjust("2 seconds");
        assert.isFalse(yield* manager.isLive(providerSessionId));
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })));
    }),
);
it.effect("ProviderSessionManagerV2 interrupts event subscriptions on server shutdown", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-shutdown-subscription");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const bufferedSubscription = yield* runtime.subscribeEvents!();
      const activeSubscription = yield* runtime.subscribeEvents!();
      const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
      assert.isDefined(adapterQueue);
      yield* Queue.offer(adapterQueue!, {
        type: "provider_session.updated",
        driver: CODEX_DRIVER,
        providerSession: runtime.providerSession,
      });
      assert.isTrue(Option.isSome(yield* activeSubscription.events.pipe(Stream.runHead)));

      yield* manager.shutdown;

      const exit = yield* bufferedSubscription.events.pipe(Stream.runCollect, Effect.exit);
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
  }),
);

it.effect("ProviderSessionManagerV2 drains subscribers when the provider stops", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const unloads = yield* Queue.unbounded<string>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-provider-stop");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const subscription = yield* runtime.subscribeEvents!();
      const collected = yield* subscription.events.pipe(Stream.runCollect, Effect.forkScoped);
      const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
      assert.isDefined(adapterQueue);
      const providerThreadId = idAllocator.derive.providerThread({
        driver: CODEX_DRIVER,
        nativeThreadId: "provider-stop-thread",
      });
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: CODEX_DRIVER,
        nativeTurnId: "provider-stop-turn",
      });
      yield* Queue.offer(adapterQueue!, {
        type: "turn.terminal",
        driver: CODEX_DRIVER,
        providerThreadId,
        providerTurnId,
        runOrdinal: 1,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Queue.offer(adapterQueue!, {
        type: "provider_session.updated",
        driver: CODEX_DRIVER,
        providerSession: {
          ...runtime.providerSession,
          status: "stopped",
          updatedAt: now,
        },
      });
      yield* Queue.end(adapterQueue!);

      const events = Array.from(yield* Fiber.join(collected));
      assert.deepEqual(
        events.map((event) => event.type),
        ["turn.terminal", "provider_session.updated"],
      );
      assert.equal(yield* Queue.take(unloads), "close");
      assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 1);
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, unloads })));
  }),
);

it.effect(
  "ProviderSessionManagerV2 sweeps a released thread's cut-off tool calls once, not once per subscriber",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const sweeps: ToolCallSweepGate = {
        arrivals: yield* Queue.unbounded<ThreadId>(),
        gate: yield* Deferred.make<void>(),
      };
      const subscriberCount = 4;
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-release-sweep");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "provider-thread.updated",
              threadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
            },
          ],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const consumers = yield* Effect.forEach(Array.from({ length: subscriberCount }), () =>
          runtime.subscribeEvents!().pipe(
            Effect.flatMap((subscription) =>
              subscription.events.pipe(Stream.runDrain, Effect.exit, Effect.forkScoped),
            ),
          ),
        );
        const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(adapterQueue);
        yield* Queue.offer(adapterQueue!, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: { ...runtime.providerSession, status: "stopped", updatedAt: now },
        });
        yield* Queue.end(adapterQueue!);
        yield* Effect.forEach(consumers, Fiber.join, { discard: true });
        // Every subscriber has closed, so each post-drain sweep has been started.
        yield* Effect.yieldNow;

        // One sweep for the release records and one post-drain sweep for the single thread.
        const sweepsStarted = yield* Queue.size(sweeps.arrivals);
        yield* Deferred.succeed(sweeps.gate, undefined);
        assert.isAtMost(sweepsStarted, 2);
      });

      yield* effect.pipe(
        Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, toolCallSweepGate: sweeps })),
      );
    }),
);

it.effect("a pull request watch started by the current run counts as a pending wake", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-watch-wake");
      const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
      const threadCreated = yield* makeThreadCreatedEvent({ idAllocator, threadId, now });

      yield* eventSink.write({
        events: [
          threadCreated,
          {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "run.created",
            threadId,
            runId,
            nodeId: idAllocator.derive.rootNode({ runId }),
            driver: CODEX_DRIVER,
            occurredAt: now,
            payload: makeRun(threadId, runId, now, { status: "running" }),
          },
        ],
      });
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const captured = (yield* Ref.get(mcpConfigs))[0];
      assert.isDefined(captured);

      const later = DateTime.formatIso(DateTime.add(now, { seconds: 1 }));
      const watch: ThreadPullRequestWatch = {
        startedAt: later,
        headSha: "abc123",
        failedChecks: [],
        passed: false,
        passedChecks: [],
        checksPending: true,
        remarksThrough: later,
        remarkIds: [],
        conflicting: false,
        wakes: 0,
      };
      const hasPendingWakeWith = Effect.fnUntraced(function* (
        fields: Pick<ThreadPullRequestLink, "watch" | "endedWatch">,
      ) {
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "thread.pull-request-synced",
              threadId,
              occurredAt: now,
              payload: {
                ...threadCreated.payload,
                pullRequests: [
                  {
                    host: "github.com",
                    repository: "pingdotgg/t3code",
                    number: 1,
                    url: "https://github.com/pingdotgg/t3code/pull/1",
                    source: "agent",
                    linkedAt: later,
                    snapshot: null,
                    stack: null,
                    ...fields,
                  },
                ],
              },
            },
          ],
        });
        return yield* captured!.hasPendingWake!;
      });

      assert.isFalse(yield* hasPendingWakeWith({}));
      assert.isFalse(yield* hasPendingWakeWith({ endedWatch: watch }));
      assert.isTrue(yield* hasPendingWakeWith({ watch }));
      // These can all stop waiting without news, which would leave a paused goal stuck.
      const { checksPending: _unread, ...unreadWatch } = watch;
      for (const silent of [
        { ...watch, checksPending: false },
        unreadWatch,
        { ...watch, checksAwaitedSince: later },
        { ...watch, passed: true, passedChecks: ["test"] },
      ]) {
        assert.isFalse(yield* hasPendingWakeWith({ watch: silent }));
      }
      const untilMerged = { watch: { ...unreadWatch, until: "merged" as const } };
      assert.isTrue(yield* hasPendingWakeWith(untilMerged));

      // The agent merged it itself: the read under way ends the watch without a wake.
      const { byThread } = yield* AgentPullRequestEnds.AgentPullRequestEnds;
      const merged = (number: number) =>
        new Map([["merge", { named: new Set([number]), succeeded: true }]]);
      byThread.set(threadId, merged(1));
      assert.isFalse(yield* hasPendingWakeWith(untilMerged));
      byThread.set(threadId, merged(2));
      assert.isTrue(yield* hasPendingWakeWith(untilMerged));
      byThread.delete(threadId);

      const earlier = DateTime.formatIso(DateTime.subtract(now, { minutes: 1 }));
      const olderWatch = { ...watch, startedAt: earlier };
      assert.isFalse(yield* hasPendingWakeWith({ watch: olderWatch }));
      assert.isTrue(yield* hasPendingWakeWith({ watch: { ...olderWatch, requestedAt: later } }));

      // A goal woken by its own watch waits for it again in the next run.
      yield* eventSink.write({
        events: [
          {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "provider-thread.updated",
            threadId,
            driver: CODEX_DRIVER,
            occurredAt: now,
            payload: {
              ...makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
              goal: { objective: "Land the PR", status: "active", startedAt: earlier },
            },
          },
        ],
      });
      assert.isTrue(yield* hasPendingWakeWith({ watch: olderWatch }));
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000, mcpConfigs })));
  }),
);

it.effect(
  "ProviderSessionManagerV2 issues MCP credentials before opening and revokes them on close",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-mcp");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        const captured = (yield* Ref.get(mcpConfigs))[0];
        assert.isDefined(captured);
        assert.equal(captured?.threadId, threadId);
        assert.equal(captured?.providerInstanceId, modelSelection.instanceId);
        assert.equal(captured?.endpoint, "http://127.0.0.1:43123/mcp");
        const token = captured?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(token);
        const resolved = yield* registry.resolve(token!);
        assert.equal(resolved?.thread.threadId, threadId);
        assert.deepEqual(
          resolved?.capabilities,
          new Set(["preview", "orchestration", "worktree", "pull-requests", "issues"]),
        );

        assert.isFalse(yield* captured!.hasPendingWake!);

        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const nodeId = idAllocator.derive.rootNode({ runId });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "run.created",
              threadId,
              runId,
              nodeId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: makeRun(threadId, runId, now, { status: "completed" }),
            },
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "subagent.updated",
              threadId,
              nodeId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: nodeId,
                threadId,
                runId,
                parentNodeId: nodeId,
                origin: "app_owned",
                createdBy: "agent",
                driver: CODEX_DRIVER,
                providerInstanceId: modelSelection.instanceId,
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: "Delegated work",
                title: null,
                model: null,
                status: "running",
                result: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              },
            },
          ],
        });
        assert.isTrue(yield* captured!.hasPendingWake!);

        yield* manager.close(providerSessionId);
        assert.isUndefined(yield* mcpSessions.read(threadId));
        assert.isUndefined(yield* registry.resolve(token!));
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpConfigs,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 withholds the preview capability when agent browser access is off",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-no-browser");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        const captured = (yield* Ref.get(mcpConfigs))[0];
        assert.isDefined(captured);
        assert.equal(captured?.browserToolsAvailable, false);
        const token = captured?.authorizationHeader.replace(/^Bearer\s+/, "");
        const resolved = yield* registry.resolve(token!);
        assert.deepEqual(
          resolved?.capabilities,
          new Set(["orchestration", "worktree", "pull-requests", "issues", "device"]),
        );

        yield* manager.close(providerSessionId);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpConfigs,
            serverSettingsLayer: ServerSettings.layerTest({
              enableAgentBrowserAccess: false,
            }).pipe(Layer.orDie),
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 keeps the agent's own servers off when the thread can't be read",
  () =>
    Effect.gen(function* () {
      const captured = yield* runBrowserAccessScenario({
        enableAgentBrowserAccess: true,
        projectOverride: true,
        createThread: false,
        disabledAgentMcpServers: ["figma"],
        // A settings reload can fail after the first read; the list it already had must stay.
        settingsReadsBeforeFailure: 1,
      });
      assert.equal(captured?.browserToolsAvailable, false);
      assert.deepEqual(captured?.tools?.disabledAgentMcpServers, ["figma"]);
    }),
);

it.effect("ProviderSessionManagerV2 honors a project browser-access opt-out", () =>
  Effect.gen(function* () {
    const captured = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: true,
      projectOverride: false,
    });
    assert.isDefined(captured);
    assert.equal(captured?.browserToolsAvailable, false);
  }),
);

it.effect("a terminal detach and feedback on a deleted thread revoke the MCP credential", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-terminal-detach");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      const issued = (yield* Ref.get(mcpConfigs)).at(-1);
      const token = issued?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(yield* registry.resolve(token!));

      yield* manager.detach({
        providerSessionId,
        threadId,
        detail: "Thread deleted.",
        revokeMcpCredential: true,
      });
      assert.isUndefined(yield* registry.resolve(token!));
      assert.isUndefined(yield* mcpSessions.read(threadId));

      yield* manager.release({ providerSessionId, reason: "idle_timeout" });
      const getOrReopen = manager.getOrReopen({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy: Effect.succeed(runtimePolicy),
        expectedDriver: CODEX_DRIVER,
      });
      const reopened = yield* getOrReopen;
      assert.strictEqual(yield* getOrReopen, reopened);
      const { openCount, resumeCount } = yield* Ref.get(state);
      assert.deepEqual({ openCount, resumeCount }, { openCount: 2, resumeCount: 0 });
      const reissued = (yield* Ref.get(mcpConfigs)).at(-1);
      const reopenedToken = reissued?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(yield* registry.resolve(reopenedToken!));

      const created = yield* makeThreadCreatedEvent({ idAllocator, threadId, now });
      yield* eventSink.write({
        events: [
          { ...created, type: "thread.deleted", payload: { ...created.payload, deletedAt: now } },
        ],
      });
      const refused = yield* Effect.flip(getOrReopen);
      assert.equal(refused._tag, "ProviderSessionOpenError");
      assert.isUndefined(yield* registry.resolve(reopenedToken!));
      assert.isUndefined(yield* mcpSessions.read(threadId));
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1_000,
          mcpConfigs,
          startTurn: Effect.die("Unexpected turn"),
        }),
      ),
    );
  }),
);

it.effect.each([
  { name: "default load key", normalizeThreadLoadModelSelection: undefined },
  {
    name: "Codex load key",
    normalizeThreadLoadModelSelection: normalizeCodexThreadLoadModelSelection,
  },
])(
  "ProviderSessionManagerV2 opens one shared runtime, broadcasts events, and detaches threads independently ($name)",
  ({ normalizeThreadLoadModelSelection }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-shared-runtime",
        });
        const firstThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-shared-runtime-a",
          projectId,
        });
        const secondThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-shared-runtime-b",
          projectId,
        });
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });

        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
          ],
        });
        const firstProviderThread = makeProviderThread({
          idAllocator,
          threadId: firstThreadId,
          providerSessionId,
          now,
        });
        const secondProviderThread = makeProviderThread({
          idAllocator,
          threadId: secondThreadId,
          providerSessionId,
          now,
          nativeThreadId: "native-thread-second",
        });
        const firstRunId = idAllocator.derive.run({ threadId: firstThreadId, ordinal: 1 });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId: firstThreadId }),
              type: "provider-thread.updated",
              threadId: firstThreadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: firstProviderThread,
            },
            {
              id: yield* idAllocator.allocate.event({ threadId: firstThreadId }),
              type: "provider-turn.updated",
              threadId: firstThreadId,
              runId: firstRunId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: {
                id: idAllocator.derive.providerTurn({
                  driver: CODEX_DRIVER,
                  nativeTurnId: "native-turn-shared-runtime-a",
                }),
                providerThreadId: firstProviderThread.id,
                nodeId: idAllocator.derive.rootNode({ runId: firstRunId }),
                runAttemptId: null,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
        const firstRuntime = yield* manager.open({
          threadId: firstThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const secondRuntime = yield* manager.open({
          threadId: secondThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        assert.strictEqual(firstRuntime, secondRuntime);
        assert.equal((yield* Ref.get(state)).openCount, 1);
        const resumeSecondThread = secondRuntime.resumeThread({
          providerThread: secondProviderThread,
          threadId: secondThreadId,
          modelSelection: {
            ...modelSelection,
            options: [{ id: "reasoningEffort", value: "medium" }],
          },
          runtimePolicy,
        });
        yield* resumeSecondThread;
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, 1);
        let resumeCount = 1;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const appThread = (yield* projectionStore.getThreadProjection(secondThreadId)).thread;
        const turnEvents = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(turnEvents);
        for (const [index, effort] of ["medium", "high", "medium"].entries()) {
          const selection = {
            ...modelSelection,
            options: [{ id: "reasoningEffort", value: effort }],
          } satisfies ModelSelection;
          yield* secondRuntime.resumeThread({
            providerThread: secondProviderThread,
            threadId: secondThreadId,
            modelSelection: selection,
            runtimePolicy,
          });
          const ordinal = index + 1;
          const runId = idAllocator.derive.run({ threadId: secondThreadId, ordinal });
          yield* secondRuntime.startTurn({
            appThread,
            threadId: secondThreadId,
            runId,
            runOrdinal: ordinal,
            providerTurnOrdinal: ordinal,
            attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
            rootNodeId: idAllocator.derive.rootNode({ runId }),
            providerThread: secondProviderThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: yield* idAllocator.allocate.message({
                threadId: secondThreadId,
                ordinal,
              }),
              text: "turn",
              attachments: [],
            },
            modelSelection: selection,
            runtimePolicy,
          });
          const subscription = yield* secondRuntime.subscribeEvents!();
          const terminal = yield* subscription.events.pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
            Effect.forkScoped,
          );
          yield* Queue.offer(turnEvents!, {
            type: "turn.terminal",
            driver: CODEX_DRIVER,
            providerThreadId: secondProviderThread.id,
            providerTurnId: idAllocator.derive.providerTurn({
              driver: CODEX_DRIVER,
              nativeTurnId: `native-effort-turn-${ordinal}`,
            }),
            runOrdinal: ordinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Fiber.join(terminal);
          if (normalizeThreadLoadModelSelection === undefined && index > 0) resumeCount++;
          assert.equal((yield* Ref.get(state)).resumeCount, resumeCount, `${effort} effort reload`);
        }
        yield* secondRuntime.resumeThread({
          providerThread: secondProviderThread,
          threadId: secondThreadId,
          modelSelection: { ...modelSelection, model: "gpt-5.4-mini" },
          runtimePolicy,
        });
        assert.equal((yield* Ref.get(state)).resumeCount, ++resumeCount);
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, ++resumeCount);
        const subscribe = firstRuntime.subscribeEvents;
        assert.isDefined(subscribe);
        if (subscribe === undefined) return;
        const firstSubscription = yield* subscribe();
        const secondSubscription = yield* subscribe();
        const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(queue);
        yield* Queue.offer(queue!, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: firstRuntime.providerSession,
        });
        const received = yield* Effect.all([
          firstSubscription.events.pipe(Stream.runHead),
          secondSubscription.events.pipe(Stream.runHead),
        ]);
        assert.isTrue(received.every(Option.isSome));
        assert.isTrue(
          received.every(
            (event) => Option.isSome(event) && event.value.type === "provider_session.updated",
          ),
        );

        yield* manager.detach({ providerSessionId, threadId: secondThreadId });
        yield* manager.open({
          threadId: secondThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, ++resumeCount);

        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, []);

        const reloadCases = [
          {
            name: "other model options",
            providerThread: secondProviderThread,
            selection: {
              ...modelSelection,
              options: [{ id: "serviceTier", value: "priority" }],
            },
            policy: runtimePolicy,
          },
          {
            name: "runtime policy",
            providerThread: secondProviderThread,
            selection: modelSelection,
            policy: { ...runtimePolicy, interactionMode: "plan" },
          },
        ] satisfies ReadonlyArray<{
          name: string;
          providerThread: OrchestrationV2ProviderThread;
          selection: ModelSelection;
          policy: ProviderAdapter.ProviderAdapterRuntimePolicy;
        }>;
        for (const { name, providerThread, selection, policy } of reloadCases) {
          const before = (yield* Ref.get(state)).resumeCount;
          yield* secondRuntime.resumeThread({
            providerThread,
            threadId: secondThreadId,
            modelSelection: selection,
            runtimePolicy: policy,
          });
          assert.equal((yield* Ref.get(state)).resumeCount, before + 1, `${name} did not reload`);
        }

        // Undecodable, so a detach that reads finished turns fails to interrupt the running one.
        yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
          (provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, payload_json)
          VALUES ('finished-turn', ${firstThreadId}, ${firstProviderThread.id}, 'finished-node', 0,
            'completed', '{}')`;
        yield* manager.detach({ providerSessionId, threadId: firstThreadId });
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(state)).closeCount, 0);
        assert.equal((yield* Ref.get(state)).interruptCount, 1);
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, ["native-thread"]);

        yield* manager.detach({ providerSessionId, threadId: secondThreadId });
        yield* TestClock.adjust("1 second");
        yield* Effect.yieldNow;
        assert.equal((yield* Ref.get(state)).closeCount, 1);
      });

      yield* effect.pipe(
        Effect.provide(
          Layer.merge(
            layerTest({
              state,
              idleTimeoutMs: 1000,
              ...(normalizeThreadLoadModelSelection === undefined
                ? {}
                : { normalizeThreadLoadModelSelection }),
              serverSettingsLayer: ServerSettings.layerTest(),
            }),
            layerTestDatabase,
          ),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 archives a settled child delegated from a linked environment",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const unloads = yield* Queue.unbounded<string>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-linked-child");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        const created = yield* makeThreadCreatedEvent({ idAllocator, threadId, now });
        yield* eventSink.write({
          events: [
            {
              ...created,
              payload: {
                ...created.payload,
                // The parent thread and its task record exist only in the linked environment.
                delegatedFrom: {
                  environmentId: EnvironmentId.make("linked-environment"),
                  threadId: ThreadId.make("thread-parent-in-linked-environment"),
                  title: "Parent",
                },
                settledOverride: "settled",
                settledAt: now,
              },
            },
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "provider-thread.updated",
              threadId,
              occurredAt: now,
              payload: makeProviderThread({
                idAllocator,
                threadId,
                providerSessionId,
                now,
                nativeThreadId: "native-linked-child",
              }),
            },
          ],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        yield* manager.detach({ providerSessionId, threadId });
        assert.deepEqual(yield* Queue.clear(unloads), ["archive:native-linked-child"]);
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000, unloads })), Effect.scoped);
    }),
);

it.effect(
  "ProviderSessionManagerV2 archives an unsettled child of a linked environment only once its run ends",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const unloads = yield* Queue.unbounded<string>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-linked-child-run");
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        const created = yield* makeThreadCreatedEvent({ idAllocator, threadId, now });
        yield* eventSink.write({
          events: [
            {
              ...created,
              payload: {
                ...created.payload,
                delegatedFrom: {
                  environmentId: EnvironmentId.make("linked-environment"),
                  threadId: ThreadId.make("thread-parent-in-linked-environment"),
                  title: "Parent",
                },
              },
            },
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "provider-thread.updated",
              threadId,
              occurredAt: now,
              payload: makeProviderThread({
                idAllocator,
                threadId,
                providerSessionId,
                now,
                nativeThreadId: "native-linked-child",
              }),
            },
          ],
        });
        for (const [status, unload] of [
          ["running", "unload:native-linked-child"],
          ["completed", "archive:native-linked-child"],
        ] as const) {
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: status === "running" ? "run.created" : "run.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: makeRun(threadId, runId, now, { status }),
              },
            ],
          });
          yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
          yield* manager.detach({ providerSessionId, threadId });
          assert.deepEqual(yield* Queue.clear(unloads), [unload]);
        }
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000, unloads })), Effect.scoped);
    }),
);

it.effect(
  "ProviderSessionManagerV2 rejects a second thread when the provider runtime is exclusive",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-exclusive-runtime",
        });
        const firstThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-exclusive-runtime-a",
          projectId,
        });
        const secondThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-exclusive-runtime-b",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: firstThreadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
          ],
        });

        yield* manager.open({
          threadId: firstThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const error = yield* manager
          .open({
            threadId: secondThreadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.flip);

        assert.equal(error._tag, "ProviderSessionOpenError");
        assert.equal((yield* Ref.get(state)).openCount, 1);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            capabilities: ExclusiveCapabilities,
            serverSettingsLayer: ServerSettings.layerTest(),
          }),
        ),
      );
    }),
);

it.effect.each(["missing", "file"] as const)(
  "rejects a %s workspace before opening a provider session",
  (workspaceState) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      const cwd = `${root}/workspace`;
      if (workspaceState === "file") yield* fileSystem.writeFileString(cwd, "not a directory");
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const threadId = ThreadId.make(`thread-${workspaceState}-workspace`);
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId,
              now: yield* DateTime.now,
            }),
          ],
        });
        const error = yield* manager
          .open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy: { ...runtimePolicy, cwd },
          })
          .pipe(Effect.flip);
        assert.instanceOf(error, ProviderWorkspaceMissingError);
        assert.equal(error.message, missingWorkspaceMessage(cwd));
        assert.equal((yield* Ref.get(state)).openCount, 0);
        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions,
          [],
        );
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("rejects an unreachable workspace before opening a provider session", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped();
    const layerUnreachableFolder = Layer.succeed(FileSystem.FileSystem, {
      ...fileSystem,
      stat: (path) =>
        path === cwd
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: "stat",
                pathOrDescriptor: path,
              }),
            )
          : fileSystem.stat(path),
    });
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadId = ThreadId.make("thread-unreachable-workspace");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
        ],
      });
      const result = yield* manager
        .open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy: { ...runtimePolicy, cwd },
        })
        .pipe(Effect.result);
      assert.equal((yield* Ref.get(state)).openCount, 0);
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.instanceOf(result.failure, ProviderWorkspaceMissingError);
      }
    }).pipe(
      Effect.provide(
        layerTest({ state, idleTimeoutMs: 60_000, fileSystemLayer: layerUnreachableFolder }),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("ProviderSessionManagerV2 withholds device tools while device support is off", () =>
  Effect.gen(function* () {
    const global = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      enableAgentDeviceAccess: true,
      enableDeviceSupport: false,
    });
    assert.isFalse(
      global?.capabilities?.has("device"),
      "global agent device access granted device tools with device support off",
    );
    const project = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      deviceOverride: true,
      enableDeviceSupport: false,
    });
    assert.isFalse(
      project?.capabilities?.has("device"),
      "project agent device access granted device tools with device support off",
    );
    const missingProject = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      enableAgentDeviceAccess: true,
      enableDeviceSupport: false,
      projectExists: false,
    });
    assert.isFalse(
      missingProject?.capabilities?.has("device"),
      "agent device access granted device tools with device support off for a missing project",
    );
  }),
);

// regression: #49432 the four-hour idle pin cap killed background work that dies with its process
it.effect(
  "ProviderSessionManagerV2 defers idle release while an attached thread has a listening agent server, and releases on stop or detach",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const listeningThreads = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
      const probes = yield* Queue.unbounded<boolean>();
      const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
      const portDiscoveryLayer = PortScanner.layerTestWith({
        hasAgentServerForThreads: (threadIds) =>
          Ref.get(listeningThreads).pipe(
            Effect.map((active) => [...threadIds].some((id) => active.has(id))),
            Effect.tap((found) => Queue.offer(probes, found)),
          ),
      });

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-dev-server-pin",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-dev-server-pin",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* Ref.set(listeningThreads, new Set([threadId]));
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });

        const nextIdleCheck = TestClock.adjust("1 minute").pipe(
          Effect.andThen(
            Effect.raceFirst(
              Queue.take(probes).pipe(Effect.as("probed" as const)),
              Queue.take(eventStreamsEnded).pipe(Effect.as("released" as const)),
            ),
          ),
        );

        // Stays alive across idle checks even past maxIdlePinMs while the dev server listens.
        for (let minute = 0; minute < 5; minute += 1) {
          assert.equal(yield* nextIdleCheck, "probed");
        }
        assert.isTrue(yield* manager.isLive(providerSessionId));
        assert.equal((yield* Ref.get(state)).closeCount, 0);

        // Once the dev server stops, the next idle check releases the session.
        yield* Ref.set(listeningThreads, new Set());
        assert.equal(yield* nextIdleCheck, "probed");
        assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
        assert.isFalse(yield* manager.isLive(providerSessionId));
        assert.equal((yield* Ref.get(state)).closeCount, 1);

        // Explicit detach (settle/archive) still releases immediately even while a server listens.
        yield* Ref.set(listeningThreads, new Set([threadId]));
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        assert.isTrue(yield* manager.isLive(providerSessionId));
        yield* manager.detach({ providerSessionId, threadId, detail: "Thread settled." });
        assert.isFalse(yield* manager.isLive(providerSessionId));
        assert.equal((yield* Ref.get(state)).closeCount, 2);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ExclusiveCapabilities,
            idleTimeoutMs: 60_000,
            maxIdlePinMs: 2 * 60_000,
            backgroundTasksEndWithProcess: false,
            eventStreamsEnded,
            portDiscoveryLayer,
          }),
        ),
        Effect.scoped,
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 reopens an idle single-thread session when agent tools change",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const settingsBox: { service?: ServerSettings.ServerSettingsService["Service"] } = {};
      const settingsLayer = Layer.effect(
        ServerSettings.ServerSettingsService,
        Effect.gen(function* () {
          const service = yield* ServerSettings.ServerSettingsService;
          settingsBox.service = service;
          return service;
        }),
      ).pipe(Layer.provide(ServerSettings.layerTest({ meituanIntegrationEnabled: false })));
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-meituan-toggle");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const open = () =>
          manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });

        const firstRuntime = yield* open();
        assert.equal((yield* Ref.get(state)).openCount, 1);
        const first = (yield* Ref.get(mcpConfigs)).at(-1);
        assert.isFalse(
          first?.tools?.servers.some((server) => server.name === "mt-sso-mcp") ?? true,
        );
        assert.strictEqual(yield* open(), firstRuntime);
        assert.equal((yield* Ref.get(state)).openCount, 1);

        const settings = settingsBox.service;
        assert.isDefined(settings);
        yield* settings!.updateSettings({ meituanIntegrationEnabled: true });
        yield* open();
        assert.equal((yield* Ref.get(state)).openCount, 2);
        assert.equal((yield* Ref.get(state)).closeCount, 1);
        const enabled = (yield* Ref.get(mcpConfigs)).at(-1);
        assert.isTrue(
          enabled?.tools?.servers.some((server) => server.name === "mt-sso-mcp") ?? false,
        );
        const secondRuntime = yield* open();
        assert.strictEqual(yield* open(), secondRuntime);
        assert.equal((yield* Ref.get(state)).openCount, 2);

        yield* settings!.updateSettings({ meituanIntegrationEnabled: false });
        yield* open();
        assert.equal((yield* Ref.get(state)).openCount, 3);
        assert.equal((yield* Ref.get(state)).closeCount, 2);
        const disabled = (yield* Ref.get(mcpConfigs)).at(-1);
        assert.isFalse(
          disabled?.tools?.servers.some((server) => server.name === "mt-sso-mcp") ?? true,
        );
        yield* manager.close(providerSessionId);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ExclusiveCapabilities,
            idleTimeoutMs: 60_000,
            mcpConfigs,
            serverSettingsLayer: settingsLayer,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 never revokes a replacement credential when attaching to a released session",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      // -1 disarmed; n > 0 skips n reads then pauses on the next one.
      const pauseArmed = yield* Ref.make(-1);
      const readPaused = yield* Deferred.make<void>();
      const resumeRead = yield* Deferred.make<void>();
      const pausingSessionsLayer = Layer.effect(
        McpProviderSessions.McpProviderSessions,
        Effect.gen(function* () {
          const delegate = yield* McpProviderSessions.McpProviderSessions;
          return McpProviderSessions.McpProviderSessions.of({
            ...delegate,
            read: (threadId) =>
              Effect.gen(function* () {
                const remaining = yield* Ref.get(pauseArmed);
                if (remaining === 0) {
                  yield* Ref.set(pauseArmed, -1);
                  yield* Deferred.succeed(readPaused, undefined);
                  yield* Deferred.await(resumeRead);
                } else if (remaining > 0) {
                  yield* Ref.set(pauseArmed, remaining - 1);
                }
                return yield* delegate.read(threadId);
              }),
          });
        }),
      ).pipe(Layer.provide(McpProviderSessions.layer));
      const settingsBox: { service?: ServerSettings.ServerSettingsService["Service"] } = {};
      const settingsLayer = Layer.effect(
        ServerSettings.ServerSettingsService,
        Effect.gen(function* () {
          const service = yield* ServerSettings.ServerSettingsService;
          settingsBox.service = service;
          return service;
        }),
      ).pipe(Layer.provide(ServerSettings.layerTest({ meituanIntegrationEnabled: false })));

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-stale-attach");
        const firstSessionId = ProviderSessionId.make("provider-session-stale-attach-first");
        const replacementSessionId = ProviderSessionId.make(
          "provider-session-stale-attach-replacement",
        );
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          threadId,
          providerSessionId: firstSessionId,
          modelSelection,
          runtimePolicy,
        });
        const firstCredential = yield* mcpSessions.read(threadId);
        assert.isDefined(firstCredential);

        // Skip the attach prepare read and pause on the post-reuse read.
        yield* Ref.set(pauseArmed, 1);
        const staleOpen = yield* manager
          .open({
            threadId,
            providerSessionId: firstSessionId,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(readPaused);

        // Release the session the stale open observed, then open a replacement for the thread.
        yield* manager.close(firstSessionId);
        yield* manager.open({
          threadId,
          providerSessionId: replacementSessionId,
          modelSelection,
          runtimePolicy,
        });
        const replacementCredential = yield* mcpSessions.read(threadId);
        assert.isDefined(replacementCredential);
        assert.notEqual(
          replacementCredential?.providerSessionId,
          firstCredential?.providerSessionId,
        );
        const replacementToken = replacementCredential?.authorizationHeader.replace(
          /^Bearer\s+/,
          "",
        );
        assert.isDefined(replacementToken);
        // A capability change would make a stale prepare revoke and reissue the credential.
        const settings = settingsBox.service;
        assert.isDefined(settings);
        yield* settings!.updateSettings({ enableAgentBrowserAccess: false });

        yield* Deferred.succeed(resumeRead, undefined);
        yield* Fiber.join(staleOpen);

        const current = yield* mcpSessions.read(threadId);
        assert.equal(current?.providerSessionId, replacementCredential?.providerSessionId);
        assert.isDefined(yield* registry.resolve(replacementToken!));
        assert.isTrue(yield* manager.isLive(replacementSessionId));
        assert.isFalse(yield* manager.isLive(firstSessionId));
        yield* manager.close(replacementSessionId);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ExclusiveCapabilities,
            idleTimeoutMs: 60_000,
            mcpConfigs,
            serverSettingsLayer: settingsLayer,
            mcpProviderSessionsLayer: pausingSessionsLayer,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 skips re-reading tools while a single-thread session has a busy turn",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const settingsBox: { service?: ServerSettings.ServerSettingsService["Service"] } = {};
      const settingsLayer = Layer.effect(
        ServerSettings.ServerSettingsService,
        Effect.gen(function* () {
          const service = yield* ServerSettings.ServerSettingsService;
          settingsBox.service = service;
          return service;
        }),
      ).pipe(Layer.provide(ServerSettings.layerTest({ meituanIntegrationEnabled: false })));
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-busy-toggle");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const credential = yield* mcpSessions.read(threadId);
        assert.isDefined(credential);
        const token = credential?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(token);
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
          nativeThreadId: `native-${threadId}`,
        });
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        yield* runtime.startTurn({
          appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
          threadId,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId }),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
            text: "turn",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        });

        const settings = settingsBox.service;
        assert.isDefined(settings);
        yield* settings!.updateSettings({ meituanIntegrationEnabled: true });
        const reopened = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.strictEqual(reopened, runtime);
        assert.equal((yield* Ref.get(state)).openCount, 1);
        assert.equal((yield* Ref.get(state)).closeCount, 0);
        const after = yield* mcpSessions.read(threadId);
        assert.equal(after?.providerSessionId, credential?.providerSessionId);
        assert.isFalse(
          after?.tools?.servers.some((server) => server.name === "mt-sso-mcp") ?? true,
        );
        assert.isDefined(yield* registry.resolve(token!));
        yield* manager.close(providerSessionId);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ExclusiveCapabilities,
            idleTimeoutMs: 60_000,
            serverSettingsLayer: settingsLayer,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 refreshes an idle shared-session thread while a sibling thread is busy",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const turnStarted = yield* Deferred.make<void>();
      const turnGate = yield* Deferred.make<void>();
      const settingsBox: { service?: ServerSettings.ServerSettingsService["Service"] } = {};
      const settingsLayer = Layer.effect(
        ServerSettings.ServerSettingsService,
        Effect.gen(function* () {
          const service = yield* ServerSettings.ServerSettingsService;
          settingsBox.service = service;
          return service;
        }),
      ).pipe(Layer.provide(ServerSettings.layerTest({ meituanIntegrationEnabled: false })));

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const busyThreadId = ThreadId.make("thread-provider-session-manager-shared-busy");
        const idleThreadId = ThreadId.make("thread-provider-session-manager-shared-idle");
        const providerSessionId = ProviderSessionId.make("provider-session-shared-meituan-toggle");
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: busyThreadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: idleThreadId, now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId: busyThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const idleRuntime = yield* manager.open({
          threadId: idleThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.strictEqual(idleRuntime, runtime);
        const busyCredential = yield* mcpSessions.read(busyThreadId);
        assert.isDefined(busyCredential);
        const busyToken = busyCredential?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(busyToken);
        const hasSso = (config: McpProviderSession.McpProviderSessionConfig | undefined) =>
          config?.tools?.servers.some((server) => server.name === "mt-sso-mcp") ?? false;

        const providerThread = makeProviderThread({
          idAllocator,
          threadId: busyThreadId,
          providerSessionId,
          now,
          nativeThreadId: `native-${busyThreadId}`,
        });
        const runId = idAllocator.derive.run({ threadId: busyThreadId, ordinal: 1 });
        const turnFiber = yield* runtime
          .startTurn({
            appThread: (yield* projectionStore.getThreadProjection(busyThreadId)).thread,
            threadId: busyThreadId,
            runId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
            rootNodeId: idAllocator.derive.rootNode({ runId }),
            providerThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: yield* idAllocator.allocate.message({
                threadId: busyThreadId,
                ordinal: 1,
              }),
              text: "turn",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(turnStarted);
        assert.isFalse(hasSso(yield* mcpSessions.read(idleThreadId)));

        const settings = settingsBox.service;
        assert.isDefined(settings);
        yield* settings!.updateSettings({ meituanIntegrationEnabled: true });
        yield* manager.open({
          threadId: idleThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.isTrue(hasSso(yield* mcpSessions.read(idleThreadId)));
        yield* manager.open({
          threadId: busyThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.isFalse(hasSso(yield* mcpSessions.read(busyThreadId)));
        assert.equal(
          (yield* mcpSessions.read(busyThreadId))?.providerSessionId,
          busyCredential?.providerSessionId,
        );
        assert.isDefined(yield* registry.resolve(busyToken!));

        yield* settings!.updateSettings({ meituanIntegrationEnabled: false });
        yield* manager.open({
          threadId: idleThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.isFalse(hasSso(yield* mcpSessions.read(idleThreadId)));
        assert.isDefined(yield* registry.resolve(busyToken!));
        assert.equal(
          (yield* mcpSessions.read(busyThreadId))?.providerSessionId,
          busyCredential?.providerSessionId,
        );

        yield* Deferred.succeed(turnGate, undefined);
        yield* Fiber.join(turnFiber);
        yield* manager.close(providerSessionId);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            serverSettingsLayer: settingsLayer,
            startTurn: Deferred.succeed(turnStarted, undefined).pipe(
              Effect.andThen(Deferred.await(turnGate)),
              Effect.asVoid,
            ),
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 skips a late shared-session prepare after its session was closed and replaced",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const holderThreadId = ThreadId.make("thread-provider-session-manager-race-holder");
      const threadId = ThreadId.make("thread-provider-session-manager-race-replacement");
      const firstSessionId = ProviderSessionId.make("provider-session-race-first");
      const replacementSessionId = ProviderSessionId.make("provider-session-race-replacement");
      const replacementPaused = yield* Deferred.make<void>();
      const replacementResume = yield* Deferred.make<void>();
      const targetAttaching = yield* Deferred.make<void>();
      const pausedReplacement = yield* Ref.make(false);
      const setConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig>
      >([]);
      const pausingSessionsLayer = Layer.effect(
        McpProviderSessions.McpProviderSessions,
        Effect.gen(function* () {
          const delegate = yield* McpProviderSessions.McpProviderSessions;
          return McpProviderSessions.McpProviderSessions.of({
            ...delegate,
            read: (readThreadId) =>
              Effect.gen(function* () {
                if (
                  readThreadId === threadId &&
                  (yield* Ref.modify(pausedReplacement, (paused) => [!paused, true]))
                ) {
                  yield* Deferred.succeed(replacementPaused, undefined);
                  yield* Deferred.await(replacementResume);
                }
                return yield* delegate.read(readThreadId);
              }),
            set: (config) =>
              Ref.update(setConfigs, (configs) => [...configs, config]).pipe(
                Effect.andThen(delegate.set(config)),
              ),
          });
        }),
      ).pipe(Layer.provide(McpProviderSessions.layer));
      const agentScope = {
        ...AgentScope.defaultValue(),
        clear: (clearedThreadId: string) =>
          clearedThreadId === threadId
            ? Deferred.succeed(targetAttaching, undefined).pipe(Effect.asVoid)
            : Effect.void,
      };
      const settingsBox: { service?: ServerSettings.ServerSettingsService["Service"] } = {};
      const settingsLayer = Layer.effect(
        ServerSettings.ServerSettingsService,
        Effect.gen(function* () {
          const service = yield* ServerSettings.ServerSettingsService;
          settingsBox.service = service;
          return service;
        }),
      ).pipe(Layer.provide(ServerSettings.layerTest({ meituanIntegrationEnabled: false })));

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: holderThreadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
          ],
        });
        yield* manager.open({
          threadId: holderThreadId,
          providerSessionId: firstSessionId,
          modelSelection,
          runtimePolicy,
        });
        const firstCredential = yield* mcpSessions.read(holderThreadId);
        assert.isDefined(firstCredential);

        // Hold threadId's MCP prepare lock inside replacementOpen before attaching threadId to firstSessionId.
        const replacementOpen = yield* manager
          .open({
            threadId,
            providerSessionId: replacementSessionId,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(replacementPaused);

        const targetOpen = yield* manager
          .open({
            threadId,
            providerSessionId: firstSessionId,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(targetAttaching);
        // Let targetOpen advance from agentScope.clear through the synchronous attachThread into mcpPrepareLock.
        yield* Effect.yieldNow;

        yield* manager.close(firstSessionId);
        const settings = settingsBox.service;
        assert.isDefined(settings);
        yield* settings!.updateSettings({ enableAgentBrowserAccess: false });
        yield* Deferred.succeed(replacementResume, undefined);
        const replacementRuntime = yield* Fiber.join(replacementOpen);
        assert.isDefined(replacementRuntime);
        yield* Fiber.join(targetOpen);

        assert.isTrue(yield* manager.isLive(replacementSessionId));
        assert.isFalse(yield* manager.isLive(firstSessionId));
        const threadConfigs = (yield* Ref.get(setConfigs)).filter(
          (config) => config.providerSessionId !== firstCredential?.providerSessionId,
        );
        assert.equal(threadConfigs.length, 1);
        const replacementConfig = threadConfigs[0];
        assert.isDefined(replacementConfig);
        const replacementToken = replacementConfig?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(replacementToken);
        assert.isDefined(yield* registry.resolve(replacementToken!));
        assert.equal(
          (yield* mcpSessions.read(threadId))?.providerSessionId,
          replacementConfig?.providerSessionId,
        );
        yield* manager.close(replacementSessionId);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: CodexCapabilities,
            idleTimeoutMs: 60_000,
            serverSettingsLayer: settingsLayer,
            mcpProviderSessionsLayer: pausingSessionsLayer,
          }),
        ),
        Effect.provideService(AgentScope, agentScope),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 clears a credential prepared after its session was closed without a replacement",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const readCount = yield* Ref.make(0);
      const stalePaused = yield* Deferred.make<void>();
      const staleResume = yield* Deferred.make<void>();
      const setConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig>
      >([]);
      const pausingSessionsLayer = Layer.effect(
        McpProviderSessions.McpProviderSessions,
        Effect.gen(function* () {
          const delegate = yield* McpProviderSessions.McpProviderSessions;
          return McpProviderSessions.McpProviderSessions.of({
            ...delegate,
            read: (threadId) =>
              Effect.gen(function* () {
                const count = yield* Ref.updateAndGet(readCount, (value) => value + 1);
                if (count === 3) {
                  yield* Deferred.succeed(stalePaused, undefined);
                  yield* Deferred.await(staleResume);
                }
                return yield* delegate.read(threadId);
              }),
            set: (config) =>
              Ref.update(setConfigs, (configs) => [...configs, config]).pipe(
                Effect.andThen(delegate.set(config)),
              ),
          });
        }),
      ).pipe(Layer.provide(McpProviderSessions.layer));
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-race-clear");
        const providerSessionId = ProviderSessionId.make("provider-session-race-clear");
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const staleOpen = yield* manager
          .open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(stalePaused);

        yield* manager.close(providerSessionId);
        yield* Deferred.succeed(staleResume, undefined);
        yield* Fiber.join(staleOpen);

        const issued = (yield* Ref.get(setConfigs)).at(-1);
        assert.isDefined(issued);
        const issuedToken = issued?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(issuedToken);
        assert.isUndefined(yield* registry.resolve(issuedToken!));
        assert.isUndefined(yield* mcpSessions.read(threadId));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ExclusiveCapabilities,
            idleTimeoutMs: 60_000,
            mcpProviderSessionsLayer: pausingSessionsLayer,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 retries a deferred single-thread tool reopen on the next idle open",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const pauseReads = yield* Ref.make(-1);
      const readPaused = yield* Deferred.make<void>();
      const resumeRead = yield* Deferred.make<void>();
      const turnStarted = yield* Deferred.make<void>();
      const turnGate = yield* Deferred.make<void>();
      const pausingSessionsLayer = Layer.effect(
        McpProviderSessions.McpProviderSessions,
        Effect.gen(function* () {
          const delegate = yield* McpProviderSessions.McpProviderSessions;
          return McpProviderSessions.McpProviderSessions.of({
            ...delegate,
            read: (threadId) =>
              Effect.gen(function* () {
                const shouldPause = yield* Ref.modify(pauseReads, (remaining) => [
                  remaining === 0,
                  remaining > 0 ? remaining - 1 : -1,
                ]);
                if (shouldPause) {
                  yield* Deferred.succeed(readPaused, undefined);
                  yield* Deferred.await(resumeRead);
                }
                return yield* delegate.read(threadId);
              }),
          });
        }),
      ).pipe(Layer.provide(McpProviderSessions.layer));
      const settingsBox: { service?: ServerSettings.ServerSettingsService["Service"] } = {};
      const settingsLayer = Layer.effect(
        ServerSettings.ServerSettingsService,
        Effect.gen(function* () {
          const service = yield* ServerSettings.ServerSettingsService;
          settingsBox.service = service;
          return service;
        }),
      ).pipe(Layer.provide(ServerSettings.layerTest({ meituanIntegrationEnabled: false })));

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-deferred-reopen");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const open = () =>
          manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        const firstRuntime = yield* open();
        assert.equal((yield* Ref.get(state)).openCount, 1);

        const settings = settingsBox.service;
        assert.isDefined(settings);
        yield* settings!.updateSettings({ meituanIntegrationEnabled: true });

        // Skip the prepare read and pause on the post-reuse read, when attach has finished.
        yield* Ref.set(pauseReads, 1);
        const deferredOpen = yield* open().pipe(Effect.forkScoped);
        yield* Deferred.await(readPaused);

        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
          nativeThreadId: `native-${threadId}`,
        });
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const turnFiber = yield* firstRuntime
          .startTurn({
            appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
            threadId,
            runId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
            rootNodeId: idAllocator.derive.rootNode({ runId }),
            providerThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
              text: "hold the session",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(turnStarted);
        yield* Deferred.succeed(resumeRead, undefined);

        assert.strictEqual(yield* Fiber.join(deferredOpen), firstRuntime);
        assert.equal((yield* Ref.get(state)).openCount, 1);
        assert.isTrue(
          (yield* mcpSessions.read(threadId))?.tools?.servers.some(
            (server) => server.name === "mt-sso-mcp",
          ) ?? false,
        );

        const subscription = yield* firstRuntime.subscribeEvents!();
        const terminalSeen = yield* subscription.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
          Effect.forkScoped,
        );
        const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(adapterQueue);
        yield* Queue.offer(adapterQueue!, {
          type: "turn.terminal",
          driver: CODEX_DRIVER,
          providerThreadId: providerThread.id,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: CODEX_DRIVER,
            nativeTurnId: `native-turn-${threadId}`,
          }),
          runOrdinal: 1,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        assert.isTrue(Option.isSome(yield* Fiber.join(terminalSeen)));
        yield* Deferred.succeed(turnGate, undefined);
        yield* Fiber.join(turnFiber);

        const reopened = yield* open();
        assert.notStrictEqual(reopened, firstRuntime);
        assert.equal((yield* Ref.get(state)).openCount, 2);
        assert.equal((yield* Ref.get(state)).closeCount, 1);
        assert.isTrue(
          (yield* mcpSessions.read(threadId))?.tools?.servers.some(
            (server) => server.name === "mt-sso-mcp",
          ) ?? false,
        );
        yield* manager.close(providerSessionId);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ExclusiveCapabilities,
            idleTimeoutMs: 60_000,
            serverSettingsLayer: settingsLayer,
            mcpProviderSessionsLayer: pausingSessionsLayer,
            startTurn: Deferred.succeed(turnStarted, undefined).pipe(
              Effect.andThen(Deferred.await(turnGate)),
              Effect.asVoid,
            ),
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 revokes a credential issued by an interrupted already-attached prepare",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const armed = yield* Ref.make(false);
      const paused = yield* Deferred.make<void>();
      const neverResume = yield* Deferred.make<void>();
      const captured = yield* Ref.make<McpProviderSession.McpProviderSessionConfig | undefined>(
        undefined,
      );
      const pausingSessionsLayer = Layer.effect(
        McpProviderSessions.McpProviderSessions,
        Effect.gen(function* () {
          const delegate = yield* McpProviderSessions.McpProviderSessions;
          return McpProviderSessions.McpProviderSessions.of({
            ...delegate,
            set: (config) =>
              Effect.gen(function* () {
                if (yield* Ref.getAndSet(armed, false)) {
                  yield* Ref.set(captured, config);
                  yield* Deferred.succeed(paused, undefined);
                  yield* Deferred.await(neverResume);
                }
                return yield* delegate.set(config);
              }),
          });
        }),
      ).pipe(Layer.provide(McpProviderSessions.layer));
      const settingsBox: { service?: ServerSettings.ServerSettingsService["Service"] } = {};
      const settingsLayer = Layer.effect(
        ServerSettings.ServerSettingsService,
        Effect.gen(function* () {
          const service = yield* ServerSettings.ServerSettingsService;
          settingsBox.service = service;
          return service;
        }),
      ).pipe(Layer.provide(ServerSettings.layerTest({ meituanIntegrationEnabled: false })));

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-interrupted-reattach");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        const firstCredential = yield* mcpSessions.read(threadId);
        assert.isDefined(firstCredential);

        const settings = settingsBox.service;
        assert.isDefined(settings);
        yield* settings!.updateSettings({ enableAgentBrowserAccess: false });
        yield* Ref.set(armed, true);
        const openFiber = yield* manager
          .open({ threadId, providerSessionId, modelSelection, runtimePolicy })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(paused);
        const issuedConfig = yield* Ref.get(captured);
        assert.isDefined(issuedConfig);
        assert.notEqual(issuedConfig?.providerSessionId, firstCredential?.providerSessionId);
        const issuedToken = issuedConfig?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(issuedToken);
        assert.isDefined(yield* registry.resolve(issuedToken!));

        yield* Fiber.interrupt(openFiber);

        assert.isUndefined(yield* registry.resolve(issuedToken!));
        assert.isUndefined(yield* mcpSessions.read(threadId));
        assert.isTrue(yield* manager.isLive(providerSessionId));
        assert.equal((yield* Ref.get(state)).openCount, 1);
        yield* manager.close(providerSessionId);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ExclusiveCapabilities,
            idleTimeoutMs: 60_000,
            serverSettingsLayer: settingsLayer,
            mcpProviderSessionsLayer: pausingSessionsLayer,
          }),
        ),
      );
    }),
);

it.effect(
  "Codex warm session preserves v1 lease and avoids thread/resume across real installedDigest v1 -> v2 upgrade via ProviderSessionManager + SkillProjectionRegistry + CodexAdapter",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-psm-codex-v1v2-" });
      const envId = EnvironmentId.make("environment-provider-session-manager");
      const skillId = SkillId.make("common-tool");
      const v1 = "digest-v1";
      const v2 = "digest-v2";
      const v1Dir = path.join(stateDir, "skills", "versions", skillId, v1);
      const v2Dir = path.join(stateDir, "skills", "versions", skillId, v2);
      for (const [dir, body] of [
        [v1Dir, "v1 instructions"],
        [v2Dir, "v2 instructions"],
      ] as const) {
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* fs.writeFileString(
          path.join(dir, "SKILL.md"),
          `---\nname: common-tool\ndescription: Common tool\n---\n${body}\n`,
        );
      }
      const realV1Dir = yield* fs.realPath(v1Dir);
      const realV2Dir = yield* fs.realPath(v2Dir);
      const realV1File = yield* fs.realPath(path.join(v1Dir, "SKILL.md"));

      const now = yield* DateTime.now;
      const nowIso = IsoDateTime.make(DateTime.formatIso(now));
      const clock = { physicalMs: 1_700_000_000_000, logical: 0, environmentId: envId };
      const buildState = (installedDigest: string): SkillSyncedState => ({
        environmentId: envId,
        definitions: [
          {
            id: skillId,
            createdAt: nowIso,
            createdByEnvironmentId: envId,
            meta: {
              value: {
                name: "common-tool",
                description: "Common tool",
                source: {
                  kind: "local",
                  sourceId: "local",
                  locator: "/tmp/common-tool",
                  requestedSkill: "common-tool",
                },
                policy: "manual",
              },
              clock,
            },
            desiredRelease: {
              value: {
                digest: installedDigest,
                changeKind: "manual",
                updatedByEnvironmentId: envId,
              },
              clock,
            },
            propagation: { value: { mode: "local-only", originEnvironmentId: envId }, clock },
            scope: {
              value: { environments: { mode: "all" }, tags: { mode: "all" } },
              clock,
            },
            deleted: { value: null, clock },
          },
        ],
        installations: [
          {
            skillId,
            environmentId: envId,
            installedDigest,
            actualDigest: installedDigest,
            availableUpstreamDigest: null,
            status: "installed",
            failureReason: null,
            failureDetail: null,
            localVersions: [v1, v2],
            cliExports: [],
            lastSyncedAt: nowIso,
          },
        ],
        releases: [v1, v2].map((digest) => ({
          skillId,
          digest,
          createdAt: nowIso,
          declaredName: "common-tool",
          description: "Common tool",
          capabilities: {
            hasScripts: false,
            hasReferences: false,
            hasHooks: false,
            disableModelInvocation: false,
            userInvocable: true,
            nativeFeaturesRequired: [],
          },
          fileCount: 1,
          totalBytes: 64,
        })),
      });

      const currentSyncedState = yield* Ref.make(buildState(v1));
      const syncPubSub = yield* PubSub.unbounded<SkillSyncedState>();
      const fakeSkillManager = {
        listSyncedState: Ref.get(currentSyncedState),
        syncedChanges: Stream.concat(
          Stream.fromEffect(Ref.get(currentSyncedState)),
          Stream.fromPubSub(syncPubSub),
        ),
      } as unknown as SkillManager.SkillManager["Service"];

      const testServerConfig = ServerConfig.ServerConfig.of({
        ...(yield* ServerConfig.ServerConfig.pipe(
          Effect.provide(ServerConfig.layerTest(stateDir, { prefix: "t3-psm-cfg-" })),
        )),
        stateDir,
      });
      const projectionRegistry = yield* SkillProjectionRegistry.SkillProjectionRegistry.pipe(
        Effect.provide(
          SkillProjectionRegistry.layer.pipe(
            Layer.provide(Layer.succeed(ServerConfig.ServerConfig, testServerConfig)),
          ),
        ),
      );
      const sharedMcpSessions = yield* McpProviderSessions.McpProviderSessions.pipe(
        Effect.provide(McpProviderSessions.layer),
      );
      const sharedIdAllocator = yield* IdAllocator.IdAllocatorV2.pipe(
        Effect.provide(IdAllocator.layer),
      );
      const fake = yield* makeFakeCodexClient({
        onRequest: (method, params, ctrl, fallback) =>
          method === "thread/unsubscribe"
            ? ctrl
                .emitNotification("thread/closed", {
                  threadId: (params as { readonly threadId: string }).threadId,
                })
                .pipe(Effect.as({ status: "unsubscribed" }))
            : fallback(),
      });
      const codexAdapter = yield* CodexAdapter.makeCodexAdapter({
        instanceId: modelSelection.instanceId,
        settings: DEFAULT_CODEX_SETTINGS,
        environment: {},
        clientFactory: { open: () => Effect.succeed(fake.client) },
        digest: yield* Digest.Digest,
        fileSystem: fs,
        idAllocator: sharedIdAllocator,
        serverConfig: testServerConfig,
        sampleUsage: yield* CodexSampleUsage.CodexSampleUsage.pipe(
          Effect.provide(CodexSampleUsage.layer),
          Effect.provideService(ServerConfig.ServerConfig, testServerConfig),
        ),
      }).pipe(Effect.provideService(McpProviderSessions.McpProviderSessions, sharedMcpSessions));

      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;

        const thread1Id = ThreadId.make("thread-codex-warm-v1");
        const thread2Id = ThreadId.make("thread-codex-fresh-v2");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: thread1Id, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: thread2Id, now }),
          ],
        });

        const runtime = yield* manager.open({
          threadId: thread1Id,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const pThread1 = yield* runtime.ensureThread({
          threadId: thread1Id,
          modelSelection,
          runtimePolicy,
        });
        const appThread1 = yield* projectionStore.getThread(thread1Id);
        const fingerprintBeforeUpgrade = (yield* mcpSessions.read(thread1Id))?.tools?.fingerprint;
        assert.isDefined(fingerprintBeforeUpgrade);
        assert.deepEqual(
          [...(yield* projectionRegistry.activeLeasedVersions)],
          [`${skillId}/${v1}`],
        );

        // Turn 1 on T1 with S@v1.
        yield* runtime.startTurn({
          threadId: thread1Id,
          appThread: appThread1,
          providerThread: pThread1,
          runId: RunId.make("run:codex-v1-1"),
          runOrdinal: 1,
          attemptId: RunAttemptId.make("attempt:codex-v1-1"),
          rootNodeId: NodeId.make("node:codex-v1-1"),
          providerTurnOrdinal: 1,
          message: {
            messageId: MessageId.make("msg:codex-v1-1"),
            text: "Turn 1",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection,
          runtimePolicy,
        });
        const nativeThread1Id = pThread1.nativeThreadRef!.nativeId;
        yield* fake.controller.emitNotification("turn/completed", {
          threadId: nativeThread1Id,
          turn: { id: "fake-codex-turn-1", items: [], status: "completed", error: null },
        });
        yield* Effect.yieldNow;

        // Upgrade installedDigest v1 -> v2 and publish syncedChanges.
        const upgraded = buildState(v2);
        yield* Ref.set(currentSyncedState, upgraded);
        yield* PubSub.publish(syncPubSub, upgraded);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        // Turn 2 on warm T1: must keep v1 lease, keep tools.fingerprint, and trigger 0 thread/resume!
        yield* runtime.startTurn({
          threadId: thread1Id,
          appThread: appThread1,
          providerThread: pThread1,
          runId: RunId.make("run:codex-v1-2"),
          runOrdinal: 2,
          attemptId: RunAttemptId.make("attempt:codex-v1-2"),
          rootNodeId: NodeId.make("node:codex-v1-2"),
          providerTurnOrdinal: 2,
          message: {
            messageId: MessageId.make("msg:codex-v1-2"),
            text: "Turn 2",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection,
          runtimePolicy,
        });
        assert.equal(
          (yield* mcpSessions.read(thread1Id))?.tools?.fingerprint,
          fingerprintBeforeUpgrade,
        );
        assert.deepEqual(
          [...(yield* projectionRegistry.activeLeasedVersions)],
          [`${skillId}/${v1}`],
        );
        assert.equal(
          fake.controller.requests().filter((r) => r.method === "thread/resume").length,
          0,
        );
        yield* fake.controller.emitNotification("turn/completed", {
          threadId: nativeThread1Id,
          turn: { id: "fake-codex-turn-2", items: [], status: "completed", error: null },
        });
        yield* Effect.yieldNow;

        // A brand-new Thread T2 started after the upgrade gets v2 and masks T1's leased v1 path,
        // without copying v1 into T2's desired extraRoots.
        yield* manager.open({
          threadId: thread2Id,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const pThread2 = yield* runtime.ensureThread({
          threadId: thread2Id,
          modelSelection,
          runtimePolicy,
        });
        assert.deepEqual(
          [...(yield* projectionRegistry.activeLeasedVersions)].toSorted(),
          [`${skillId}/${v1}`, `${skillId}/${v2}`].toSorted(),
        );
        const thread2StartConfig = (
          fake.controller
            .requests()
            .filter((r) => r.method === "thread/start")
            .at(-1)?.params as { readonly config?: Record<string, unknown> }
        )?.config;
        assert.deepEqual(thread2StartConfig?.skills, {
          config: [{ path: realV1File, enabled: false }],
        });
        const rootsWithBoth = (
          fake.controller.requests().findLast((r) => r.method === "skills/extraRoots/set")
            ?.params as { readonly extraRoots: ReadonlyArray<string> }
        )?.extraRoots;
        assert.deepEqual(rootsWithBoth, [realV1Dir, realV2Dir].toSorted());

        // Unloading T1 removes v1 from shared extraRoots while keeping T2's v2 mounted!
        yield* runtime.unloadThread!({ providerThread: pThread1, awaitClosed: true });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const rootsAfterT1Unload = (
          fake.controller.requests().findLast((r) => r.method === "skills/extraRoots/set")
            ?.params as { readonly extraRoots: ReadonlyArray<string> }
        )?.extraRoots;
        assert.deepEqual(rootsAfterT1Unload, [realV2Dir]);
        assert.isDefined(pThread2.nativeThreadRef?.nativeId);

        yield* manager.close(providerSessionId);
        assert.deepEqual([...(yield* projectionRegistry.activeLeasedVersions)], []);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            registryLayer: ProviderAdapterRegistry.layerSingle(codexAdapter),
            mcpProviderSessionsLayer: Layer.succeed(
              McpProviderSessions.McpProviderSessions,
              sharedMcpSessions,
            ),
            skillManagerLayer: Layer.succeed(SkillManager.SkillManager, fakeSkillManager),
            skillProjectionRegistryLayer: Layer.succeed(
              SkillProjectionRegistry.SkillProjectionRegistry,
              projectionRegistry,
            ),
            serverConfigLayer: Layer.succeed(ServerConfig.ServerConfig, testServerConfig),
            managedFoldersLayer: Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
              isScratchProject: () => Effect.succeed(true),
            } as unknown as ManagedProjectFolders.ManagedProjectFolders["Service"]),
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "Codex prevents out-of-scope skill v1 -> v2 leakage on shared app-server via name disable and reloads conflict exact-path threads when shadowed by a project skill",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-psm-codex-leak-" });
      const envId = EnvironmentId.make("environment-provider-session-manager");
      const dcimTagId = TagId.make("tag-dcim");
      const dcimSkillId = SkillId.make("dcim-ops");
      const v1 = "digest-dcim-v1";
      const v2 = "digest-dcim-v2";
      const v1Dir = path.join(stateDir, "skills", "versions", dcimSkillId, v1);
      const v2Dir = path.join(stateDir, "skills", "versions", dcimSkillId, v2);
      for (const [dir, body] of [
        [v1Dir, "dcim v1"],
        [v2Dir, "dcim v2"],
      ] as const) {
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* fs.writeFileString(
          path.join(dir, "SKILL.md"),
          `---\nname: dcim-ops\ndescription: DCIM ops\n---\n${body}\n`,
        );
      }
      const realV1File = yield* fs.realPath(path.join(v1Dir, "SKILL.md"));
      const realV2File = yield* fs.realPath(path.join(v2Dir, "SKILL.md"));

      const now = yield* DateTime.now;
      const nowIso = IsoDateTime.make(DateTime.formatIso(now));
      const clock = { physicalMs: 1_700_000_000_000, logical: 0, environmentId: envId };
      const buildState = (installedDigest: string): SkillSyncedState => ({
        environmentId: envId,
        definitions: [
          {
            id: dcimSkillId,
            createdAt: nowIso,
            createdByEnvironmentId: envId,
            meta: {
              value: {
                name: "dcim-ops",
                description: "DCIM ops",
                source: {
                  kind: "local",
                  sourceId: "local",
                  locator: "/tmp/dcim-ops",
                  requestedSkill: "dcim-ops",
                },
                policy: "manual",
              },
              clock,
            },
            desiredRelease: {
              value: {
                digest: installedDigest,
                changeKind: "manual",
                updatedByEnvironmentId: envId,
              },
              clock,
            },
            propagation: { value: { mode: "local-only", originEnvironmentId: envId }, clock },
            scope: {
              value: {
                environments: { mode: "all" },
                tags: { mode: "selected", ids: [dcimTagId] },
              },
              clock,
            },
            deleted: { value: null, clock },
          },
        ],
        installations: [
          {
            skillId: dcimSkillId,
            environmentId: envId,
            installedDigest,
            actualDigest: installedDigest,
            availableUpstreamDigest: null,
            status: "installed",
            failureReason: null,
            failureDetail: null,
            localVersions: [v1, v2],
            cliExports: [],
            lastSyncedAt: nowIso,
          },
        ],
        releases: [v1, v2].map((digest) => ({
          skillId: dcimSkillId,
          digest,
          createdAt: nowIso,
          declaredName: "dcim-ops",
          description: "DCIM ops",
          capabilities: {
            hasScripts: false,
            hasReferences: false,
            hasHooks: false,
            disableModelInvocation: false,
            userInvocable: true,
            nativeFeaturesRequired: [],
          },
          fileCount: 1,
          totalBytes: 64,
        })),
      });

      const currentSyncedState = yield* Ref.make(buildState(v1));
      const syncPubSub = yield* PubSub.unbounded<SkillSyncedState>();
      const fakeSkillManager = {
        listSyncedState: Ref.get(currentSyncedState),
        syncedChanges: Stream.concat(
          Stream.fromEffect(Ref.get(currentSyncedState)),
          Stream.fromPubSub(syncPubSub),
        ),
      } as unknown as SkillManager.SkillManager["Service"];

      const tagSnapshot: TagRegistrySnapshot = {
        tags: [
          {
            id: dcimTagId,
            name: "dcim",
            normalizedName: "dcim",
            color: "blue",
            sortOrder: 0,
            pinnedAt: null,
            createdAt: nowIso,
            updatedAt: nowIso,
            updatedByEnvironmentId: envId,
            deletedAt: null,
            mergedIntoTagId: null,
          },
        ],
        repositoryTags: [],
      };
      const fakeTagService = {
        snapshot: Effect.succeed(tagSnapshot),
        changes: Stream.fromEffect(Effect.succeed(tagSnapshot)),
      } as unknown as TagService.TagService["Service"];

      const shadowCwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-psm-shadow-cwd-" });
      const emptyProviderRegistry = yield* ProviderRegistry.ProviderRegistry.pipe(
        Effect.provide(ProviderRegistry.layerEmpty),
      );
      const fakeProviderRegistry = ProviderRegistry.ProviderRegistry.of({
        ...emptyProviderRegistry,
        getProviders: Effect.succeed([
          {
            instanceId: modelSelection.instanceId,
            driver: CODEX_DRIVER,
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: nowIso,
            models: [],
            slashCommands: [],
            skills: [],
            workspaceSnapshots: [
              {
                cwd: shadowCwd,
                checkedAt: nowIso,
                skills: [
                  {
                    name: "dcim-ops",
                    path: `${shadowCwd}/.agents/skills/dcim-ops/SKILL.md`,
                    scope: "project",
                    enabled: true,
                  },
                ],
                slashCommands: [],
              },
            ],
          } satisfies ServerProvider,
        ]),
      });

      const testServerConfig = ServerConfig.ServerConfig.of({
        ...(yield* ServerConfig.ServerConfig.pipe(
          Effect.provide(ServerConfig.layerTest(stateDir, { prefix: "t3-psm-leak-cfg-" })),
        )),
        stateDir,
      });
      const projectionRegistry = yield* SkillProjectionRegistry.SkillProjectionRegistry.pipe(
        Effect.provide(
          SkillProjectionRegistry.layer.pipe(
            Layer.provide(Layer.succeed(ServerConfig.ServerConfig, testServerConfig)),
          ),
        ),
      );
      const sharedMcpSessions = yield* McpProviderSessions.McpProviderSessions.pipe(
        Effect.provide(McpProviderSessions.layer),
      );
      const sharedIdAllocator = yield* IdAllocator.IdAllocatorV2.pipe(
        Effect.provide(IdAllocator.layer),
      );
      const fake = yield* makeFakeCodexClient({
        onRequest: (method, params, ctrl, fallback) =>
          method === "thread/unsubscribe"
            ? ctrl
                .emitNotification("thread/closed", {
                  threadId: (params as { readonly threadId: string }).threadId,
                })
                .pipe(Effect.as({ status: "unsubscribed" }))
            : fallback(),
      });
      const codexAdapter = yield* CodexAdapter.makeCodexAdapter({
        instanceId: modelSelection.instanceId,
        settings: DEFAULT_CODEX_SETTINGS,
        environment: {},
        clientFactory: { open: () => Effect.succeed(fake.client) },
        digest: yield* Digest.Digest,
        fileSystem: fs,
        idAllocator: sharedIdAllocator,
        serverConfig: testServerConfig,
        sampleUsage: yield* CodexSampleUsage.CodexSampleUsage.pipe(
          Effect.provide(CodexSampleUsage.layer),
          Effect.provideService(ServerConfig.ServerConfig, testServerConfig),
        ),
      }).pipe(Effect.provideService(McpProviderSessions.McpProviderSessions, sharedMcpSessions));

      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;

        const threadAId = ThreadId.make("thread-untagged-no-conflict");
        const threadBId = ThreadId.make("thread-tagged-dcim");
        const threadCId = ThreadId.make("thread-untagged-project-shadow");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        const baseA = yield* makeThreadCreatedEvent({ idAllocator, threadId: threadAId, now });
        const baseB = yield* makeThreadCreatedEvent({ idAllocator, threadId: threadBId, now });
        const baseC = yield* makeThreadCreatedEvent({ idAllocator, threadId: threadCId, now });
        yield* eventSink.write({
          events: [
            baseA,
            {
              ...baseB,
              payload: {
                ...baseB.payload,
                scratchTags: { tagIds: [dcimTagId], source: "manual" as const, updatedAt: nowIso },
              },
            },
            {
              ...baseC,
              payload: {
                ...baseC.payload,
                worktreePath: shadowCwd,
              },
            },
          ],
        });

        const runtime = yield* manager.open({
          threadId: threadAId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const pThreadA = yield* runtime.ensureThread({
          threadId: threadAId,
          modelSelection,
          runtimePolicy,
        });
        yield* manager.open({
          threadId: threadCId,
          providerSessionId,
          modelSelection,
          runtimePolicy: { ...runtimePolicy, cwd: shadowCwd },
        });
        const pThreadC = yield* runtime.ensureThread({
          threadId: threadCId,
          modelSelection,
          runtimePolicy: { ...runtimePolicy, cwd: shadowCwd },
        });

        const startConfigs = fake.controller
          .requests()
          .filter((r) => r.method === "thread/start")
          .map((r) => (r.params as { readonly config?: Record<string, unknown> }).config);
        // Thread A (no conflict): disables dcim-ops by name (blocks all future versions).
        assert.deepEqual(startConfigs[0]?.skills, {
          config: [{ name: "dcim-ops", enabled: false }],
        });
        // Thread C (shadowed by project skill dcim-ops): disables managed dcim-ops@v1 by exact path.
        assert.deepEqual(startConfigs[1]?.skills, {
          config: [{ path: realV1File, enabled: false }],
        });

        // Upgrade dcim-ops v1 -> v2, emit syncedChanges, and start Thread B (#dcim) on the same shared app-server.
        const upgraded = buildState(v2);
        yield* Ref.set(currentSyncedState, upgraded);
        yield* PubSub.publish(syncPubSub, upgraded);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        yield* manager.open({
          threadId: threadBId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const pThreadB = yield* runtime.ensureThread({
          threadId: threadBId,
          modelSelection,
          runtimePolicy,
        });
        assert.isDefined(pThreadB.nativeThreadRef?.nativeId);

        // Thread A Turn 2: dcim-ops@v2 is already blocked by name -> 0 reloads, 0 leaks!
        const appThreadA = yield* projectionStore.getThread(threadAId);
        yield* runtime.startTurn({
          threadId: threadAId,
          appThread: appThreadA,
          providerThread: pThreadA,
          runId: RunId.make("run:thread-a-2"),
          runOrdinal: 1,
          attemptId: RunAttemptId.make("attempt:thread-a-2"),
          rootNodeId: NodeId.make("node:thread-a-2"),
          providerTurnOrdinal: 1,
          message: {
            messageId: MessageId.make("msg:thread-a-2"),
            text: "Check status",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection,
          runtimePolicy,
        });
        assert.equal(
          fake.controller
            .requests()
            .filter(
              (r) =>
                r.method === "thread/resume" &&
                (r.params as { readonly threadId?: string }).threadId ===
                  pThreadA.nativeThreadRef?.nativeId,
            ).length,
          0,
        );
        assert.isFalse(
          yield* codexAdapter.needsOwnTurn!({
            text: "Run $dcim-ops",
            providerThreadId: pThreadA.id,
          }),
        );
        yield* fake.controller.emitNotification("turn/completed", {
          threadId: pThreadA.nativeThreadRef!.nativeId,
          turn: { id: "fake-codex-turn-1", items: [], status: "completed", error: null },
        });
        yield* Effect.yieldNow;

        // Thread C Turn 2 (project skill shadows managed dcim-ops): exact conflict path changed to v2,
        // so warmKey invalidates and triggers thread/resume with exact v2 path disabled!
        const appThreadC = yield* projectionStore.getThread(threadCId);
        yield* runtime.startTurn({
          threadId: threadCId,
          appThread: appThreadC,
          providerThread: pThreadC,
          runId: RunId.make("run:thread-c-2"),
          runOrdinal: 1,
          attemptId: RunAttemptId.make("attempt:thread-c-2"),
          rootNodeId: NodeId.make("node:thread-c-2"),
          providerTurnOrdinal: 1,
          message: {
            messageId: MessageId.make("msg:thread-c-2"),
            text: "Use project skill",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection,
          runtimePolicy: { ...runtimePolicy, cwd: shadowCwd },
        });
        const threadCResumes = fake.controller
          .requests()
          .filter(
            (r) =>
              r.method === "thread/resume" &&
              (r.params as { readonly threadId?: string }).threadId ===
                pThreadC.nativeThreadRef?.nativeId,
          );
        assert.equal(threadCResumes.length, 1);
        const resumedConfigC = (
          threadCResumes[0]?.params as { readonly config?: Record<string, unknown> }
        )?.config;
        assert.deepEqual(resumedConfigC?.skills, {
          config: [{ path: realV2File, enabled: false }],
        });
        // Verify shared Codex app-server only mounts active leased v2 root (v1 is never left mounted).
        const extraRootsCalls = fake.controller
          .requests()
          .filter((r) => r.method === "skills/extraRoots/set");
        const lastExtraRoots = (
          extraRootsCalls.at(-1)?.params as
            | { readonly extraRoots?: ReadonlyArray<string> }
            | undefined
        )?.extraRoots;
        assert.deepEqual(lastExtraRoots, [path.dirname(realV2File)]);

        yield* manager.close(providerSessionId);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            registryLayer: ProviderAdapterRegistry.layerSingle(codexAdapter),
            mcpProviderSessionsLayer: Layer.succeed(
              McpProviderSessions.McpProviderSessions,
              sharedMcpSessions,
            ),
            skillManagerLayer: Layer.succeed(SkillManager.SkillManager, fakeSkillManager),
            skillProjectionRegistryLayer: Layer.succeed(
              SkillProjectionRegistry.SkillProjectionRegistry,
              projectionRegistry,
            ),
            tagServiceLayer: Layer.succeed(TagService.TagService, fakeTagService),
            providerRegistryLayer: Layer.succeed(
              ProviderRegistry.ProviderRegistry,
              fakeProviderRegistry,
            ),
            serverConfigLayer: Layer.succeed(ServerConfig.ServerConfig, testServerConfig),
            managedFoldersLayer: Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
              isScratchProject: () => Effect.succeed(true),
            } as unknown as ManagedProjectFolders.ManagedProjectFolders["Service"]),
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "ProviderSessionManagerV2 prevents skill lease leaks on interrupted prepare or failed reused open and retains retired leases while a live session survives",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-psm-lease-lifecycle-" });
      const envId = EnvironmentId.make("environment-provider-session-manager");
      const dcimTagId = TagId.make("tag-dcim");
      const commonSkillId = SkillId.make("common-tool");
      const dcimSkillId = SkillId.make("dcim-ops");
      const digestCommon = "digest-common-1";
      const digestDcim = "digest-dcim-1";
      for (const [skillId, digest, name] of [
        [commonSkillId, digestCommon, "common-tool"],
        [dcimSkillId, digestDcim, "dcim-ops"],
      ] as const) {
        const dir = path.join(stateDir, "skills", "versions", skillId, digest);
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* fs.writeFileString(path.join(dir, "SKILL.md"), `---\nname: ${name}\n---\n`);
      }

      const now = yield* DateTime.now;
      const nowIso = IsoDateTime.make(DateTime.formatIso(now));
      const clock = { physicalMs: 1_700_000_000_000, logical: 0, environmentId: envId };
      const syncedState: SkillSyncedState = {
        environmentId: envId,
        definitions: [
          {
            id: commonSkillId,
            createdAt: nowIso,
            createdByEnvironmentId: envId,
            meta: {
              value: {
                name: "common-tool",
                description: "Common",
                source: {
                  kind: "local",
                  sourceId: "local",
                  locator: "/tmp/common",
                  requestedSkill: "common-tool",
                },
                policy: "manual",
              },
              clock,
            },
            desiredRelease: {
              value: { digest: digestCommon, changeKind: "manual", updatedByEnvironmentId: envId },
              clock,
            },
            propagation: { value: { mode: "local-only", originEnvironmentId: envId }, clock },
            scope: { value: { environments: { mode: "all" }, tags: { mode: "all" } }, clock },
            deleted: { value: null, clock },
          },
          {
            id: dcimSkillId,
            createdAt: nowIso,
            createdByEnvironmentId: envId,
            meta: {
              value: {
                name: "dcim-ops",
                description: "DCIM",
                source: {
                  kind: "local",
                  sourceId: "local",
                  locator: "/tmp/dcim",
                  requestedSkill: "dcim-ops",
                },
                policy: "manual",
              },
              clock,
            },
            desiredRelease: {
              value: { digest: digestDcim, changeKind: "manual", updatedByEnvironmentId: envId },
              clock,
            },
            propagation: { value: { mode: "local-only", originEnvironmentId: envId }, clock },
            scope: {
              value: {
                environments: { mode: "all" },
                tags: { mode: "selected", ids: [dcimTagId] },
              },
              clock,
            },
            deleted: { value: null, clock },
          },
        ],
        installations: [
          {
            skillId: commonSkillId,
            environmentId: envId,
            installedDigest: digestCommon,
            actualDigest: digestCommon,
            availableUpstreamDigest: null,
            status: "installed",
            failureReason: null,
            failureDetail: null,
            localVersions: [digestCommon],
            cliExports: [],
            lastSyncedAt: nowIso,
          },
          {
            skillId: dcimSkillId,
            environmentId: envId,
            installedDigest: digestDcim,
            actualDigest: digestDcim,
            availableUpstreamDigest: null,
            status: "installed",
            failureReason: null,
            failureDetail: null,
            localVersions: [digestDcim],
            cliExports: [],
            lastSyncedAt: nowIso,
          },
        ],
        releases: [
          {
            skillId: commonSkillId,
            digest: digestCommon,
            createdAt: nowIso,
            declaredName: "common-tool",
            description: "Common",
            capabilities: {
              hasScripts: false,
              hasReferences: false,
              hasHooks: false,
              disableModelInvocation: false,
              userInvocable: true,
              nativeFeaturesRequired: [],
            },
            fileCount: 1,
            totalBytes: 64,
          },
          {
            skillId: dcimSkillId,
            digest: digestDcim,
            createdAt: nowIso,
            declaredName: "dcim-ops",
            description: "DCIM",
            capabilities: {
              hasScripts: false,
              hasReferences: false,
              hasHooks: false,
              disableModelInvocation: false,
              userInvocable: true,
              nativeFeaturesRequired: [],
            },
            fileCount: 1,
            totalBytes: 64,
          },
        ],
      };

      const tagSnapshot: TagRegistrySnapshot = {
        tags: [
          {
            id: dcimTagId,
            name: "dcim",
            normalizedName: "dcim",
            color: "blue",
            sortOrder: 0,
            pinnedAt: null,
            createdAt: nowIso,
            updatedAt: nowIso,
            updatedByEnvironmentId: envId,
            deletedAt: null,
            mergedIntoTagId: null,
          },
        ],
        repositoryTags: [],
      };

      const testServerConfig = ServerConfig.ServerConfig.of({
        ...(yield* ServerConfig.ServerConfig.pipe(
          Effect.provide(ServerConfig.layerTest(stateDir, { prefix: "t3-psm-lease-cfg-" })),
        )),
        stateDir,
      });
      const projectionRegistry = yield* SkillProjectionRegistry.SkillProjectionRegistry.pipe(
        Effect.provide(
          SkillProjectionRegistry.layer.pipe(
            Layer.provide(Layer.succeed(ServerConfig.ServerConfig, testServerConfig)),
          ),
        ),
      );
      const listSyncedStateCalls = yield* Ref.make(0);
      const fakeSkillManager = {
        listSyncedState: Ref.update(listSyncedStateCalls, (n) => n + 1).pipe(
          Effect.andThen(Effect.succeed(syncedState)),
        ),
        syncedChanges: Stream.fromEffect(Effect.succeed(syncedState)),
      } as unknown as SkillManager.SkillManager["Service"];
      const fakeTagService = {
        snapshot: Effect.succeed(tagSnapshot),
        changes: Stream.fromEffect(Effect.succeed(tagSnapshot)),
      } as unknown as TagService.TagService["Service"];

      const state = yield* Ref.make(emptyState);
      const pauseSetArmed = yield* Ref.make(false);
      const pauseSetHit = yield* Deferred.make<void>();
      const neverResume = yield* Deferred.make<void>();
      const failOpenRef = yield* Ref.make(false);

      const rawMcpSessions = yield* McpProviderSessions.McpProviderSessions.pipe(
        Effect.provide(McpProviderSessions.layer),
      );
      const pausingSessions = McpProviderSessions.McpProviderSessions.of({
        ...rawMcpSessions,
        set: (config) =>
          Effect.gen(function* () {
            if (yield* Ref.getAndSet(pauseSetArmed, false)) {
              yield* Deferred.succeed(pauseSetHit, undefined);
              yield* Deferred.await(neverResume);
            }
            return yield* rawMcpSessions.set(config);
          }),
      });
      const pausingSessionsLayer = Layer.succeed(
        McpProviderSessions.McpProviderSessions,
        pausingSessions,
      );

      const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
      const claudeSelection: ModelSelection = {
        instanceId: claudeInstanceId,
        model: "claude-sonnet-4-6",
      };
      const baseClaudeAdapter = yield* makeProviderAdapter(state, {
        capabilities: ExclusiveCapabilities,
      }).pipe(Effect.provide(pausingSessionsLayer));
      const claudeAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
        ...baseClaudeAdapter,
        instanceId: claudeInstanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        openSession: (openInput) =>
          Ref.get(failOpenRef).pipe(
            Effect.flatMap((fail) =>
              fail
                ? Effect.fail(
                    new ProviderAdapter.ProviderAdapterProtocolError({
                      driver: ProviderDriverKind.make("claudeAgent"),
                      detail: "simulated open failure",
                    }),
                  )
                : baseClaudeAdapter.openSession(openInput).pipe(
                    Effect.map((runtime) => ({
                      ...runtime,
                      instanceId: claudeInstanceId,
                      driver: ProviderDriverKind.make("claudeAgent"),
                    })),
                  ),
            ),
          ),
      };

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const mcpRegistry = yield* McpSessionRegistry.McpSessionRegistry;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;

        // 1. Interrupted prepareMcpSession must NOT leak the newly leased Claude projection.
        const interruptedThreadId = ThreadId.make("thread-lease-interrupted");
        const interruptedSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: claudeInstanceId,
          threadId: interruptedThreadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId: interruptedThreadId,
              now,
            }),
          ],
        });
        yield* Ref.set(pauseSetArmed, true);
        const interruptedFiber = yield* manager
          .open({
            threadId: interruptedThreadId,
            providerSessionId: interruptedSessionId,
            modelSelection: claudeSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(pauseSetHit);
        yield* Fiber.interrupt(interruptedFiber);

        assert.equal((yield* projectionRegistry.activeLeasedProjections).size, 0);
        assert.equal((yield* projectionRegistry.activeLeasedVersions).size, 0);

        // 2. Failed open() with a REUSED credential (prepared.issued === false) must still release
        //    its skill lease when no other live session holds the thread.
        const failedReuseThreadId = ThreadId.make("thread-lease-failed-reuse");
        const failedReuseSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: claudeInstanceId,
          threadId: failedReuseThreadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId: failedReuseThreadId,
              now,
            }),
          ],
        });
        const preIssued = yield* mcpRegistry.issue({
          threadId: failedReuseThreadId,
          providerInstanceId: claudeInstanceId,
          browserToolsAvailable: true,
          capabilities: new Set([
            "orchestration",
            "worktree",
            "pull-requests",
            "issues",
            "preview",
          ]),
          subagent: false,
        });
        yield* mcpSessions.set(preIssued.config);
        yield* Ref.set(failOpenRef, true);
        const openFailure = yield* Effect.exit(
          manager.open({
            threadId: failedReuseThreadId,
            providerSessionId: failedReuseSessionId,
            modelSelection: claudeSelection,
            runtimePolicy,
          }),
        );
        assert.isTrue(Exit.isFailure(openFailure));
        assert.equal((yield* projectionRegistry.activeLeasedProjections).size, 0);
        assert.equal((yield* projectionRegistry.activeLeasedVersions).size, 0);
        yield* Ref.set(failOpenRef, false);

        // 3. Refreshing managed skills on a live session (e.g. before Claude rejects replacement due
        //    to background work) must retain the old projection lease in retiredSkillScopesByThread
        //    until the session actually closes, then release BOTH scopes cleanly.
        const liveThreadId = ThreadId.make("thread-lease-live-retained");
        const liveSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: claudeInstanceId,
          threadId: liveThreadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId: liveThreadId, now })],
        });
        const liveRuntime = yield* manager.open({
          threadId: liveThreadId,
          providerSessionId: liveSessionId,
          modelSelection: claudeSelection,
          runtimePolicy,
        });
        const initialMcp = yield* mcpSessions.read(liveThreadId);
        assert.isDefined(initialMcp?.tools?.managedSkills?.claudePluginDir);
        const initialProjections = [...(yield* projectionRegistry.activeLeasedProjections)];
        assert.equal(initialProjections.length, 1);
        // Re-attaching the idle warm thread right after the first native-projection lease must
        // reuse the prepared skills state instead of paying another full resolution.
        const listCallsAfterLiveOpen = yield* Ref.get(listSyncedStateCalls);
        const liveReopen = yield* manager.open({
          threadId: liveThreadId,
          providerSessionId: liveSessionId,
          modelSelection: claudeSelection,
          runtimePolicy,
        });
        assert.equal(liveReopen.providerSession.id, liveRuntime.providerSession.id);
        assert.equal(yield* Ref.get(listSyncedStateCalls), listCallsAfterLiveOpen);

        // Trigger refreshGatewayTools with #dcim tag added -> leases a second projection while the
        // live session is still attached.
        const baseThread = yield* projectionStore.getThread(liveThreadId);
        const updatedMcp = yield* initialMcp!.refreshGatewayTools!({
          ...baseThread,
          scratchTags: { tagIds: [dcimTagId], source: "manual", updatedAt: nowIso },
        });
        assert.isDefined(updatedMcp?.tools?.managedSkills?.claudePluginDir);
        assert.notEqual(
          updatedMcp?.tools?.managedSkills?.claudePluginDir,
          initialMcp?.tools?.managedSkills?.claudePluginDir,
        );
        // BOTH the old (retired) and new projections remain leased while the live session survives!
        const duringLiveProjections = yield* projectionRegistry.activeLeasedProjections;
        assert.equal(duringLiveProjections.size, 2);
        assert.isTrue(duringLiveProjections.has(initialProjections[0]!));

        // Closing the session releases BOTH the active lease and all retired scopes (zero leak).
        yield* manager.close(liveSessionId);
        assert.equal((yield* projectionRegistry.activeLeasedProjections).size, 0);
        assert.equal((yield* projectionRegistry.activeLeasedVersions).size, 0);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            registryLayer: ProviderAdapterRegistry.layerSingle(claudeAdapter),
            mcpProviderSessionsLayer: pausingSessionsLayer,
            serverSettingsLayer: ServerSettings.layerTest(DEFAULT_SERVER_SETTINGS),
            skillManagerLayer: Layer.succeed(SkillManager.SkillManager, fakeSkillManager),
            skillProjectionRegistryLayer: Layer.succeed(
              SkillProjectionRegistry.SkillProjectionRegistry,
              projectionRegistry,
            ),
            tagServiceLayer: Layer.succeed(TagService.TagService, fakeTagService),
            serverConfigLayer: Layer.succeed(ServerConfig.ServerConfig, testServerConfig),
            managedFoldersLayer: Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
              isScratchProject: () => Effect.succeed(true),
            } as unknown as ManagedProjectFolders.ManagedProjectFolders["Service"]),
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "MCP-fallback warm session refreshes skill v1 -> v2 and disableModelInvocation immediately without disconnecting (M2)",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-psm-mcp-fallback-m2-" });
      const envId = EnvironmentId.make("env-local");
      const now = yield* DateTime.now;
      const nowIso = IsoDateTime.make(DateTime.formatIso(now));
      const skillId = SkillId.make("ops-check");
      const digestV1 = "digest-ops-v1";
      const digestV2 = "digest-ops-v2";

      const v1Dir = path.join(stateDir, "skills", "versions", skillId, digestV1);
      const v2Dir = path.join(stateDir, "skills", "versions", skillId, digestV2);
      yield* fs.makeDirectory(v1Dir, { recursive: true });
      yield* fs.makeDirectory(v2Dir, { recursive: true });
      yield* fs.writeFileString(
        path.join(v1Dir, "SKILL.md"),
        "---\nname: ops-check\ndescription: Ops v1\n---\nV1\n",
      );
      yield* fs.writeFileString(
        path.join(v2Dir, "SKILL.md"),
        "---\nname: ops-check\ndescription: Ops v2 manual only\ndisable-model-invocation: true\n---\nV2\n",
      );

      const makeSynced = (digest: string, disableModelInvocation: boolean): SkillSyncedState => {
        const clock = { physicalMs: 1_700_000_000_000, logical: 0, environmentId: envId };
        return {
          environmentId: envId,
          definitions: [
            {
              id: skillId,
              createdAt: nowIso,
              createdByEnvironmentId: envId,
              meta: {
                value: {
                  name: "ops-check",
                  description: disableModelInvocation ? "Ops v2 manual only" : "Ops v1",
                  source: {
                    kind: "local",
                    sourceId: "local",
                    locator: "/tmp/ops-check",
                    requestedSkill: "ops-check",
                  },
                  policy: "manual",
                },
                clock,
              },
              desiredRelease: {
                value: { digest, changeKind: "manual", updatedByEnvironmentId: envId },
                clock,
              },
              propagation: { value: { mode: "local-only", originEnvironmentId: envId }, clock },
              scope: { value: { environments: { mode: "all" }, tags: { mode: "all" } }, clock },
              deleted: { value: null, clock },
            },
          ],
          installations: [
            {
              skillId,
              environmentId: envId,
              installedDigest: digest,
              actualDigest: digest,
              availableUpstreamDigest: null,
              status: "installed",
              failureReason: null,
              failureDetail: null,
              localVersions: [digest],
              cliExports: [],
              lastSyncedAt: nowIso,
            },
          ],
          releases: [
            {
              skillId,
              digest,
              createdAt: nowIso,
              declaredName: "ops-check",
              description: disableModelInvocation ? "Ops v2 manual only" : "Ops v1",
              capabilities: {
                hasScripts: false,
                hasReferences: false,
                hasHooks: false,
                disableModelInvocation,
                userInvocable: true,
                nativeFeaturesRequired: [],
              },
              fileCount: 1,
              totalBytes: 64,
            },
          ],
        };
      };

      const syncedRef = yield* SubscriptionRef.make<SkillSyncedState>(makeSynced(digestV1, false));
      const testServerConfig = ServerConfig.ServerConfig.of({
        ...(yield* ServerConfig.ServerConfig.pipe(
          Effect.provide(ServerConfig.layerTest(stateDir, { prefix: "t3-psm-m2-cfg-" })),
        )),
        stateDir,
      });
      const projectionRegistry = yield* SkillProjectionRegistry.SkillProjectionRegistry.pipe(
        Effect.provide(
          SkillProjectionRegistry.layer.pipe(
            Layer.provide(Layer.succeed(ServerConfig.ServerConfig, testServerConfig)),
          ),
        ),
      );
      const listSyncedStateCalls = yield* Ref.make(0);
      const fakeSkillManager = {
        listSyncedState: Ref.update(listSyncedStateCalls, (n) => n + 1).pipe(
          Effect.andThen(SubscriptionRef.get(syncedRef)),
        ),
        syncedChanges: SubscriptionRef.changes(syncedRef),
      } as unknown as SkillManager.SkillManager["Service"];
      const fakeTagService = {
        snapshot: Effect.succeed({ tags: [], repositoryTags: [] } satisfies TagRegistrySnapshot),
        changes: Stream.fromEffect(
          Effect.succeed({ tags: [], repositoryTags: [] } satisfies TagRegistrySnapshot),
        ),
      } as unknown as TagService.TagService["Service"];

      const state = yield* Ref.make(emptyState);
      const rawMcpSessions = yield* McpProviderSessions.McpProviderSessions.pipe(
        Effect.provide(McpProviderSessions.layer),
      );
      const mcpSessionsLayer = Layer.succeed(
        McpProviderSessions.McpProviderSessions,
        rawMcpSessions,
      );

      const agInstanceId = ProviderInstanceId.make("antigravity");
      const agSelection: ModelSelection = {
        instanceId: agInstanceId,
        model: "gemini-3-flash",
      };
      const baseAdapter = yield* makeProviderAdapter(state, {
        capabilities: ExclusiveCapabilities,
      }).pipe(Effect.provide(mcpSessionsLayer));
      const agAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
        ...baseAdapter,
        instanceId: agInstanceId,
        driver: ProviderDriverKind.make("antigravity"),
        openSession: (openInput) =>
          baseAdapter.openSession(openInput).pipe(
            Effect.map((runtime) => ({
              ...runtime,
              instanceId: agInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
            })),
          ),
      };

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;

        const threadId = ThreadId.make("thread-m2-mcp-fallback");
        const sessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: agInstanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });

        const runtime1 = yield* manager.open({
          threadId,
          providerSessionId: sessionId,
          modelSelection: agSelection,
          runtimePolicy,
        });
        const initialMcp = yield* mcpSessions.read(threadId);
        assert.equal(initialMcp?.tools?.managedSkills?.mcpFallbackSkills.length, 1);
        assert.equal(initialMcp?.tools?.managedSkills?.mcpFallbackSkills[0]?.digest, digestV1);
        assert.equal(
          initialMcp?.tools?.managedSkills?.mcpFallbackSkills[0]?.disableModelInvocation,
          false,
        );
        const initialListCalls = yield* Ref.get(listSyncedStateCalls);
        assert.isAtLeast(initialListCalls, 1);

        // Re-attaching an idle warm thread with unchanged inputs reuses the prepared skills state.
        const idleReopen = yield* manager.open({
          threadId,
          providerSessionId: sessionId,
          modelSelection: agSelection,
          runtimePolicy,
        });
        assert.equal(idleReopen.providerSession.id, runtime1.providerSession.id);
        assert.equal(yield* Ref.get(listSyncedStateCalls), initialListCalls);

        // Upgrade skill v1 -> v2 with disableModelInvocation: true while warm session stays open.
        yield* SubscriptionRef.set(syncedRef, makeSynced(digestV2, true));
        yield* Effect.yieldNow;

        const thread = yield* projectionStore.getThread(threadId);
        const refreshed = yield* initialMcp!.refreshGatewayTools!(thread);
        assert.equal(refreshed?.tools?.managedSkills?.mcpFallbackSkills[0]?.digest, digestV2);
        assert.equal(
          refreshed?.tools?.managedSkills?.mcpFallbackSkills[0]?.disableModelInvocation,
          true,
        );
        const afterRefreshListCalls = yield* Ref.get(listSyncedStateCalls);
        assert.equal(afterRefreshListCalls, initialListCalls + 1);

        // Stored mcpSession matches immediately and warm open() reuses the live session without disconnecting.
        const storedMcp = yield* mcpSessions.read(threadId);
        assert.equal(storedMcp?.tools?.managedSkills?.mcpFallbackSkills[0]?.digest, digestV2);
        assert.equal(
          storedMcp?.tools?.managedSkills?.mcpFallbackSkills[0]?.disableModelInvocation,
          true,
        );

        const runtime2 = yield* manager.open({
          threadId,
          providerSessionId: sessionId,
          modelSelection: agSelection,
          runtimePolicy,
        });
        assert.equal(runtime2.providerSession.id, runtime1.providerSession.id);
        assert.equal((yield* Ref.get(state)).openCount, 1);
        const afterOpenMcp = yield* mcpSessions.read(threadId);
        assert.equal(afterOpenMcp?.tools?.managedSkills?.mcpFallbackSkills[0]?.digest, digestV2);
        assert.equal(
          afterOpenMcp?.tools?.managedSkills?.mcpFallbackSkills[0]?.disableModelInvocation,
          true,
        );
        assert.equal(yield* Ref.get(listSyncedStateCalls), afterRefreshListCalls);

        // Active leased version changes invalidate the prepared state without synced changes.
        const openWarm = () =>
          manager.open({
            threadId,
            providerSessionId: sessionId,
            modelSelection: agSelection,
            runtimePolicy,
          });
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* projectionRegistry.leaseCodexVersionRoots([{ skillId, digest: digestV1 }]);
            const beforeLeaseOpen = yield* Ref.get(listSyncedStateCalls);
            yield* openWarm();
            assert.equal(yield* Ref.get(listSyncedStateCalls), beforeLeaseOpen + 1);
          }),
        );
        const beforeReleasedOpen = yield* Ref.get(listSyncedStateCalls);
        yield* openWarm();
        assert.equal(yield* Ref.get(listSyncedStateCalls), beforeReleasedOpen + 1);

        // Thread input changes force re-resolution before the next prepare.
        const threadOverride: OrchestrationV2AppThread = {
          ...(yield* projectionStore.getThread(threadId)),
          scratchTags: {
            source: "manual",
            tagIds: [TagId.make("tag-override")],
            updatedAt: nowIso,
          },
        };
        const beforeOverrideRefresh = yield* Ref.get(listSyncedStateCalls);
        const overridden = yield* (yield* mcpSessions.read(threadId))!.refreshGatewayTools!(
          threadOverride,
        );
        assert.equal(yield* Ref.get(listSyncedStateCalls), beforeOverrideRefresh + 1);
        assert.equal(overridden?.tools?.managedSkills?.mcpFallbackSkills[0]?.digest, digestV2);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            registryLayer: ProviderAdapterRegistry.layerSingle(agAdapter),
            mcpProviderSessionsLayer: mcpSessionsLayer,
            serverSettingsLayer: ServerSettings.layerTest(DEFAULT_SERVER_SETTINGS),
            skillManagerLayer: Layer.succeed(SkillManager.SkillManager, fakeSkillManager),
            skillProjectionRegistryLayer: Layer.succeed(
              SkillProjectionRegistry.SkillProjectionRegistry,
              projectionRegistry,
            ),
            tagServiceLayer: Layer.succeed(TagService.TagService, fakeTagService),
            serverConfigLayer: Layer.succeed(ServerConfig.ServerConfig, testServerConfig),
            managedFoldersLayer: Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
              isScratchProject: () => Effect.succeed(true),
            } as unknown as ManagedProjectFolders.ManagedProjectFolders["Service"]),
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "refreshGatewayTools updates Antigravity nativeIndexedSkillIds in-place without restarting the warm session when profile sync or native skills change",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-psm-ag-native-idx-" });
      const exportRoot = path.join(stateDir, "home", ".gemini", "config", "skills");
      const profileRoot = path.join(stateDir, "profile", "config", "skills");
      yield* fs.makeDirectory(path.join(exportRoot, "review"), { recursive: true });
      yield* fs.makeDirectory(path.join(profileRoot, "review"), { recursive: true });
      const profileSkillFile = path.join(profileRoot, "review", "SKILL.md");
      yield* fs.writeFileString(profileSkillFile, "---\nname: review\n---\n");

      const now = yield* DateTime.now;
      const nowIso = IsoDateTime.make(DateTime.formatIso(now));
      const envId = EnvironmentId.make("env:local");
      const agInstanceId = ProviderInstanceId.make("antigravity");
      const skillId = SkillId.make("sk-ag-warm-review");
      const digestV1 = "digest-ag-warm-v1";
      const clock = { physicalMs: 1_700_000_000_000, logical: 0, environmentId: envId };
      const syncedState: SkillSyncedState = {
        environmentId: envId,
        definitions: [
          {
            id: skillId,
            createdAt: nowIso,
            createdByEnvironmentId: envId,
            meta: {
              value: {
                name: "review",
                description: "Review diffs",
                source: {
                  kind: "local",
                  sourceId: "local",
                  locator: "/tmp/review",
                  requestedSkill: "review",
                },
                policy: "manual",
              },
              clock,
            },
            desiredRelease: {
              value: { digest: digestV1, changeKind: "manual", updatedByEnvironmentId: envId },
              clock,
            },
            propagation: { value: { mode: "local-only", originEnvironmentId: envId }, clock },
            scope: { value: { environments: { mode: "all" }, tags: { mode: "all" } }, clock },
            deleted: { value: null, clock },
          },
        ],
        installations: [
          {
            skillId,
            environmentId: envId,
            installedDigest: digestV1,
            actualDigest: digestV1,
            availableUpstreamDigest: null,
            status: "installed",
            failureReason: null,
            failureDetail: null,
            localVersions: [digestV1],
            cliExports: [
              {
                targetId: "antigravity",
                directory: exportRoot,
                entryName: "review",
                exportedDigest: digestV1,
                status: "exported",
              },
            ],
            lastSyncedAt: nowIso,
          },
        ],
        releases: [
          {
            skillId,
            digest: digestV1,
            createdAt: nowIso,
            declaredName: "review",
            description: "Review diffs",
            capabilities: {
              hasScripts: false,
              hasReferences: false,
              hasHooks: false,
              disableModelInvocation: false,
              userInvocable: true,
              nativeFeaturesRequired: [],
            },
            fileCount: 1,
            totalBytes: 64,
          },
        ],
      };

      const makeProviders = (skills: ServerProvider["skills"]): ReadonlyArray<ServerProvider> => [
        {
          instanceId: agInstanceId,
          driver: ProviderDriverKind.make("antigravity"),
          enabled: true,
          installed: true,
          version: "1.5.30",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: nowIso,
          models: [],
          slashCommands: [],
          skills,
        },
      ];
      const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(makeProviders([]));
      const providersChangesPubSub = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
      const publishProviders = (skills: ServerProvider["skills"]) =>
        Effect.gen(function* () {
          const next = makeProviders(skills);
          yield* Ref.set(providersRef, next);
          yield* PubSub.publish(providersChangesPubSub, next);
        });
      const syncedUserSkillsRef = yield* SubscriptionRef.make<{
        readonly entries: ReadonlyArray<{
          readonly sourceRoot: string;
          readonly destinationRoot: string;
          readonly entryName: string;
          readonly packageDigest: string;
        }>;
        readonly userSkills: ServerProvider["skills"];
      }>({ entries: [], userSkills: [] });
      const testServerConfig = ServerConfig.ServerConfig.of({
        ...(yield* ServerConfig.ServerConfig.pipe(
          Effect.provide(ServerConfig.layerTest(stateDir, { prefix: "t3-psm-ag-native-cfg-" })),
        )),
        stateDir,
      });
      const projectionRegistry = yield* SkillProjectionRegistry.SkillProjectionRegistry.pipe(
        Effect.provide(
          SkillProjectionRegistry.layer.pipe(
            Layer.provide(Layer.succeed(ServerConfig.ServerConfig, testServerConfig)),
          ),
        ),
      );
      const state = yield* Ref.make(emptyState);
      const rawMcpSessions = yield* McpProviderSessions.McpProviderSessions.pipe(
        Effect.provide(McpProviderSessions.layer),
      );
      const mcpSessionsLayer = Layer.succeed(
        McpProviderSessions.McpProviderSessions,
        rawMcpSessions,
      );
      const agSelection: ModelSelection = {
        instanceId: agInstanceId,
        model: "gemini-3-flash",
      };
      const baseAdapter = yield* makeProviderAdapter(state, {
        capabilities: ExclusiveCapabilities,
      }).pipe(Effect.provide(mcpSessionsLayer));
      const agAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
        ...baseAdapter,
        instanceId: agInstanceId,
        driver: ProviderDriverKind.make("antigravity"),
        openSession: (openInput) =>
          baseAdapter.openSession(openInput).pipe(
            Effect.map((runtime) => ({
              ...runtime,
              instanceId: agInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
            })),
          ),
      };

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;

        const threadId = ThreadId.make("thread-ag-native-refresh");
        const sessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: agInstanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });

        const runtime1 = yield* manager.open({
          threadId,
          providerSessionId: sessionId,
          modelSelection: agSelection,
          runtimePolicy,
        });
        const initialMcp = yield* mcpSessions.read(threadId);
        // Cold start: empty native snapshot & empty sync cache -> full index retained (nativeIndexedSkillIds absent).
        assert.isUndefined(initialMcp?.tools?.managedSkills?.nativeIndexedSkillIds);

        // 1. Profile sync completes while ProviderRegistry native snapshot is still empty -> still retains index.
        const validEntries = [
          {
            sourceRoot: exportRoot,
            destinationRoot: profileRoot,
            entryName: "review",
            packageDigest: digestV1,
          },
        ];
        yield* SubscriptionRef.set(syncedUserSkillsRef, {
          entries: validEntries,
          userSkills: [{ name: "review", path: profileSkillFile, scope: "user", enabled: true }],
        });
        const thread = yield* projectionStore.getThread(threadId);
        const afterSyncOnly = yield* initialMcp!.refreshGatewayTools!(thread);
        assert.isUndefined(afterSyncOnly?.tools?.managedSkills?.nativeIndexedSkillIds);

        // 2. Native snapshot populates via first PubSub emission (no initial replay) -> watcher bumps skillsDependencyRevision and warm session refreshes in-place.
        yield* publishProviders([
          { name: "review", path: profileSkillFile, scope: "user", enabled: true },
        ]);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const afterNativeDiscovery = yield* afterSyncOnly!.refreshGatewayTools!(thread);
        assert.deepEqual(afterNativeDiscovery?.tools?.managedSkills?.nativeIndexedSkillIds, [
          skillId,
        ]);

        // 3. Same-batch sync updates userInvocationOnly: true before ProviderRegistry catches up -> managedSkillsInputKey revokes dedupe immediately without cross-batch drift.
        yield* SubscriptionRef.set(syncedUserSkillsRef, {
          entries: validEntries,
          userSkills: [
            {
              name: "review",
              path: profileSkillFile,
              scope: "user",
              enabled: true,
              userInvocationOnly: true,
            },
          ],
        });
        const afterSameBatchUserOnly = yield* afterNativeDiscovery!.refreshGatewayTools!(thread);
        assert.isUndefined(afterSameBatchUserOnly?.tools?.managedSkills?.nativeIndexedSkillIds);

        // 4. Restore same-batch userSkills, then flip userInvocationOnly: true on ProviderRegistry PubSub -> watcher revokes dedupe in-place.
        yield* SubscriptionRef.set(syncedUserSkillsRef, {
          entries: validEntries,
          userSkills: [{ name: "review", path: profileSkillFile, scope: "user", enabled: true }],
        });
        const afterBatchRestored = yield* afterSameBatchUserOnly!.refreshGatewayTools!(thread);
        assert.deepEqual(afterBatchRestored?.tools?.managedSkills?.nativeIndexedSkillIds, [
          skillId,
        ]);

        yield* publishProviders([
          {
            name: "review",
            path: profileSkillFile,
            scope: "user",
            enabled: true,
            userInvocationOnly: true,
          },
        ]);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const afterUserOnlyFlip = yield* afterBatchRestored!.refreshGatewayTools!(thread);
        assert.isUndefined(afterUserOnlyFlip?.tools?.managedSkills?.nativeIndexedSkillIds);

        // 5. Re-enabling model invocation restores dedupe, and dropping sync cache revokes it via managedSkillsInputKey.
        yield* publishProviders([
          { name: "review", path: profileSkillFile, scope: "user", enabled: true },
        ]);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const afterRestored = yield* afterUserOnlyFlip!.refreshGatewayTools!(thread);
        assert.deepEqual(afterRestored?.tools?.managedSkills?.nativeIndexedSkillIds, [skillId]);

        yield* SubscriptionRef.set(syncedUserSkillsRef, { entries: [], userSkills: [] });
        const afterSyncDropped = yield* afterRestored!.refreshGatewayTools!(thread);
        assert.isUndefined(afterSyncDropped?.tools?.managedSkills?.nativeIndexedSkillIds);

        // Warm session was never restarted across all transitions.
        const runtime2 = yield* manager.open({
          threadId,
          providerSessionId: sessionId,
          modelSelection: agSelection,
          runtimePolicy,
        });
        assert.equal(runtime2.providerSession.id, runtime1.providerSession.id);
        assert.equal((yield* Ref.get(state)).openCount, 1);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            registryLayer: ProviderAdapterRegistry.layerSingle(agAdapter),
            mcpProviderSessionsLayer: mcpSessionsLayer,
            serverSettingsLayer: ServerSettings.layerTest(DEFAULT_SERVER_SETTINGS),
            skillManagerLayer: Layer.succeed(SkillManager.SkillManager, {
              listSyncedState: Effect.succeed(syncedState),
              syncedChanges: Stream.fromEffect(Effect.succeed(syncedState)),
            } as unknown as SkillManager.SkillManager["Service"]),
            skillProjectionRegistryLayer: Layer.succeed(
              SkillProjectionRegistry.SkillProjectionRegistry,
              projectionRegistry,
            ),
            tagServiceLayer: Layer.succeed(TagService.TagService, {
              snapshot: Effect.succeed({
                tags: [],
                repositoryTags: [],
              } satisfies TagRegistrySnapshot),
              changes: Stream.fromEffect(
                Effect.succeed({ tags: [], repositoryTags: [] } satisfies TagRegistrySnapshot),
              ),
            } as unknown as TagService.TagService["Service"]),
            serverConfigLayer: Layer.succeed(ServerConfig.ServerConfig, testServerConfig),
            providerRegistryLayer: Layer.succeed(ProviderRegistry.ProviderRegistry, {
              getProviders: Ref.get(providersRef),
              streamChanges: Stream.fromPubSub(providersChangesPubSub),
            } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
            providerInstanceRegistryLayer: Layer.succeed(
              ProviderInstanceRegistry.ProviderInstanceRegistry,
              {
                getInstance: (id: ProviderInstanceId) =>
                  Effect.succeed(
                    id === agInstanceId
                      ? ({
                          instanceId: agInstanceId,
                          syncedUserSkills: SubscriptionRef.get(syncedUserSkillsRef),
                        } as unknown as import("@t3tools/provider-core/server/driver").ProviderInstance)
                      : undefined,
                  ),
              } as unknown as ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
            ),
            managedFoldersLayer: Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
              isScratchProject: () => Effect.succeed(true),
            } as unknown as ManagedProjectFolders.ManagedProjectFolders["Service"]),
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each([
  { name: "right after it leaves the live map", pauseWrite: false },
  { name: "while its records are written", pauseWrite: true },
])("a release completes when its caller is interrupted $name", ({ pauseWrite }) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const paused = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-interrupted-release");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });

      const releasing = yield* manager
        .release({
          providerSessionId,
          reason: "manual_shutdown",
          ...(pauseWrite
            ? {}
            : {
                // Evaluated as the entry is removed, so the interrupt is pending once it is gone.
                keepIf: Deferred.succeed(paused, undefined).pipe(
                  Effect.andThen(Deferred.await(resume)),
                  Effect.as(false),
                ),
              }),
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(paused);
      // The RPC server interrupts an open request when its client disconnects.
      const interrupting = yield* Fiber.interrupt(releasing).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(interrupting);

      const { providerSessions } = yield* projectionStore.getThreadRecords(threadId, [
        "providerSessions",
      ]);
      assert.deepEqual(
        {
          live: yield* manager.isLive(providerSessionId),
          closeCount: (yield* Ref.get(state)).closeCount,
          statuses: providerSessions.map((session) => session.status),
        },
        { live: false, closeCount: 1, statuses: ["stopped"] },
      );
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          ...(pauseWrite ? { pauseReleaseStatusWrite: { paused, resume } } : {}),
        }),
      ),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 defers idle release while a delegated task will still wake the thread",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const probes = yield* Queue.unbounded<void>();
      const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-delegate-pin");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const nodeId = idAllocator.derive.rootNode({ runId });
        const writeTask = Effect.fnUntraced(function* (status: "running" | "completed") {
          const done = status === "completed";
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "subagent.updated",
                threadId,
                nodeId,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: {
                  id: nodeId,
                  threadId,
                  runId,
                  parentNodeId: nodeId,
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: CODEX_DRIVER,
                  providerInstanceId: modelSelection.instanceId,
                  providerThreadId: null,
                  childThreadId: null,
                  nativeTaskRef: null,
                  prompt: "Delegated work",
                  title: null,
                  model: null,
                  ...(done
                    ? { completionDelivery: { state: "delivered", observedByRunId: null } }
                    : {}),
                  status,
                  result: done ? "Done." : null,
                  startedAt: now,
                  completedAt: done ? now : null,
                  updatedAt: now,
                },
              },
            ],
          });
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "run.created",
              threadId,
              runId,
              nodeId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: makeRun(threadId, runId, now, { status: "completed" }),
            },
          ],
        });
        yield* writeTask("running");
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });

        const nextIdleCheck = TestClock.adjust("30 minutes").pipe(
          Effect.andThen(
            Effect.raceFirst(
              Queue.take(probes).pipe(Effect.as("probed" as const)),
              Queue.take(eventStreamsEnded).pipe(Effect.as("released" as const)),
            ),
          ),
        );
        assert.equal(yield* nextIdleCheck, "probed");
        assert.equal(yield* nextIdleCheck, "probed");
        assert.isTrue(yield* manager.isLive(providerSessionId));

        yield* writeTask("completed");
        assert.equal(yield* nextIdleCheck, "probed");
        assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
        assert.isFalse(yield* manager.isLive(providerSessionId));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ExclusiveCapabilities,
            canResumeAfterRestart: true,
            runtimeIdleTimeoutMs: 30 * 60_000,
            backgroundTasksEndWithProcess: false,
            hasPendingBackgroundWork: Queue.offer(probes, undefined).pipe(Effect.as(false)),
            eventStreamsEnded,
          }),
        ),
        Effect.scoped,
      );
    }),
);
