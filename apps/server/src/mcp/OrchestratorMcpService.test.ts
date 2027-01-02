import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { virtualModelReference } from "@t3tools/shared/virtualModels";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AgentId,
  CommandId,
  ContextTransferId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  type ExecutionEnvironmentDescriptor,
  GitCommandError,
  IsoDateTime,
  isLiveSubagentShell,
  MessageId,
  type ModelSelection,
  NodeId,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  type OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpThreadListResult,
  type Project,
  OrchestratorMcpFailure,
  OrchestratorMcpTarget,
  type OrchestrationV2Command,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadShellSnapshot,
  peerProviderPolicyKey,
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
  ScheduledTaskId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  resolveRepositoryKey,
  RunId,
  RuntimeRequestId,
  TagId,
  TagName,
  ThreadId,
  TurnItemId,
  botLaneThreadIdFor,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
  UsageLimitSourceId,
  WorkspaceRootId,
  TrimmedNonEmptyString,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { makeThread, runEvent, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { makeSpanCollector } from "../testUtils/spanCollector.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ProjectionRecordFilter } from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import {
  OrchestratorProjectionError,
  OrchestratorThreadAboveModeLimitError,
} from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as PeerModelCatalogService from "../peer/PeerModelCatalogService.ts";
import * as PeerRouteDecisionStore from "../peer/PeerRouteDecisionStore.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import { buildUnavailableProviderSnapshot } from "../provider/unavailableProviderSnapshot.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceProvisioner from "../workspace/WorkspaceProvisioner.ts";
import * as WorkspaceRepositoryResolver from "../workspace/WorkspaceRepositoryResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TagService from "../tags/TagService.ts";
import * as TagStore from "../tags/TagStore.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as ContextHandoffService from "../orchestration-v2/ContextHandoffService.ts";
import * as ContextHandoffDelivery from "../orchestration-v2/ContextHandoffDelivery.ts";
import { resolveRuntimeMode, taskPrompt } from "./delegatedTaskModes.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const decodeTarget = Schema.decodeUnknownEffect(OrchestratorMcpTarget);

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const defaultEnvDescriptor: ExecutionEnvironmentDescriptor = {
  environmentId: EnvironmentId.make("environment:mcp-service-test"),
  label: "MCP Test",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0-test",
  capabilities: {
    repositoryIdentity: true,
    mcpModeLimitHeader: true,
    linkFence: true,
  },
};

const makeStubAdapter = (
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind = ProviderDriverKind.make("codex"),
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed in this test."),
});

const makeThreadProjection = (
  id: ThreadId,
  overrides: Partial<Omit<OrchestrationV2ThreadProjection, "thread">> & {
    readonly thread?: Partial<OrchestrationV2ThreadProjection["thread"]>;
  } = {},
): OrchestrationV2ThreadProjection => {
  const base = idleThreadProjection(liveThreadShell(id));
  const { thread: threadOverrides, ...rest } = overrides;
  return {
    ...base,
    ...rest,
    thread: { ...base.thread, ...threadOverrides },
  };
};

const makeSubagent = (
  overrides: Partial<OrchestrationV2Subagent> & {
    readonly id: NodeId;
    readonly threadId: ThreadId;
  },
): OrchestrationV2Subagent => ({
  runId: null,
  parentNodeId: NodeId.make("node:parent-root"),
  origin: "app_owned",
  createdBy: "agent",
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerThreadId: null,
  childThreadId: null,
  nativeTaskRef: null,
  prompt: "Task prompt",
  title: null,
  model: "gpt-5.4",
  status: "running",
  result: null,
  startedAt: null,
  completedAt: null,
  updatedAt: EPOCH,
  ...overrides,
});

const makeRun = (
  overrides: Partial<OrchestrationV2Run> & {
    readonly id: RunId;
    readonly threadId: ThreadId;
  },
): OrchestrationV2Run => ({
  ordinal: 1,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: MessageId.make(`message:${overrides.id}`),
  rootNodeId: null,
  activeAttemptId: null,
  status: "running",
  requestedAt: EPOCH,
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

const makeMessage = (
  overrides: Partial<OrchestrationV2ConversationMessage> & {
    readonly id: MessageId;
    readonly threadId: ThreadId;
    readonly text: string;
  },
): OrchestrationV2ConversationMessage => ({
  createdBy: "agent",
  creationSource: "provider",
  runId: null,
  nodeId: null,
  role: "assistant",
  attachments: [],
  streaming: false,
  createdAt: EPOCH,
  updatedAt: EPOCH,
  ...overrides,
});

const makeContextTransfer = (
  overrides: Partial<OrchestrationV2ContextTransfer> & {
    readonly id: ContextTransferId;
    readonly sourceThreadId: ThreadId;
    readonly targetThreadId: ThreadId;
    readonly sourcePoint: OrchestrationV2ContextTransfer["sourcePoint"];
  },
): OrchestrationV2ContextTransfer => ({
  type: "subagent_result",
  basePoint: null,
  sourceProviderInstanceId: null,
  targetProviderInstanceId: null,
  targetRunId: null,
  status: "consumed",
  resolution: null,
  createdBy: "agent",
  error: null,
  createdAt: EPOCH,
  updatedAt: EPOCH,
  consumedAt: EPOCH,
  ...overrides,
});

const makeRuntimeRequest = (
  overrides: Partial<OrchestrationV2RuntimeRequest> & {
    readonly id: RuntimeRequestId;
    readonly nodeId: NodeId;
  },
): OrchestrationV2RuntimeRequest => ({
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "user_input",
  status: "pending",
  responseCapability: {
    type: "live",
    providerSessionId: ProviderSessionId.make("provider-session:test"),
  },
  createdAt: EPOCH,
  resolvedAt: null,
  ...overrides,
});

const makeExecutionNode = (
  overrides: Partial<OrchestrationV2ExecutionNode> & {
    readonly id: NodeId;
    readonly threadId: ThreadId;
  },
): OrchestrationV2ExecutionNode => ({
  runId: null,
  parentNodeId: null,
  rootNodeId: overrides.id,
  kind: "root_turn",
  status: "running",
  countsForRun: true,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  runtimeRequestId: null,
  checkpointScopeId: null,
  startedAt: EPOCH,
  completedAt: null,
  ...overrides,
});

const makeProject = (
  overrides: Partial<Project> & {
    readonly id: ProjectId;
    readonly workspaceRoot: string;
  },
): Project => ({
  title: overrides.id,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-10-18T00:00:00.000Z",
  updatedAt: "2026-10-18T00:00:00.000Z",
  deletedAt: null,
  ...overrides,
});

const emptyDispatchResult: Orchestrator.OrchestratorV2DispatchResult = {
  sequence: 1,
  storedEvents: [],
};

const subagentUpdatedEvent = (
  sequence: number,
  payload: OrchestrationV2Subagent,
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`event:subagent:${sequence}:${payload.id}`),
    type: "subagent.updated",
    threadId: payload.threadId,
    occurredAt: EPOCH,
    payload,
  },
});

const runCreatedEvent = (
  sequence: number,
  payload: OrchestrationV2Run,
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`event:run-created:${sequence}:${payload.id}`),
    type: "run.created",
    threadId: payload.threadId,
    runId: payload.id,
    occurredAt: EPOCH,
    payload,
  },
});

const runUpdatedEvent = (
  sequence: number,
  payload: OrchestrationV2Run,
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`event:run-updated:${sequence}:${payload.id}`),
    type: "run.updated",
    threadId: payload.threadId,
    runId: payload.id,
    occurredAt: EPOCH,
    payload,
  },
});

const runtimeRequestUpdatedEvent = (
  sequence: number,
  threadId: ThreadId,
  payload: OrchestrationV2RuntimeRequest,
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`event:runtime-request:${sequence}:${payload.id}`),
    type: "runtime-request.updated",
    threadId,
    occurredAt: EPOCH,
    payload,
  },
});

const simulatedDispatchError = (command: OrchestrationV2ServerCommand, detail: string) =>
  new Orchestrator.OrchestratorDispatchError({
    commandId: command.commandId,
    commandType: command.type,
    cause: new Error(detail),
  });

const makeShellSnapshot = (
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): OrchestrationV2ThreadShellSnapshot => ({
  schemaVersion: 1,
  snapshotSequence: 0,
  threads,
  archivedThreads: [],
});

type TestServerSettingsInput = Parameters<typeof ServerSettings.layerTest>[0];

const layerMcpSupportBase = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-mcp-service-support-",
  name: "mcp-service-support",
  environmentDescriptor: defaultEnvDescriptor,
});

type McpSupportBase = Layer.Success<typeof layerMcpSupportBase>;

interface McpServiceOverrides {
  readonly settings?: TestServerSettingsInput;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly usageLimitSources?: UsageLimitSourceSnapshots;
  readonly wrapProviderRegistry?: (
    real: ProviderRegistry.ProviderRegistry["Service"],
  ) => ProviderRegistry.ProviderRegistry["Service"];
  readonly adapterInstanceIds?: ReadonlyArray<ProviderInstanceId>;
  readonly wrapThreads?: (
    real: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"];
  readonly wrapThreadLaunch?: (
    real: ThreadLaunchService.ThreadLaunchService["Service"],
  ) => ThreadLaunchService.ThreadLaunchService["Service"];
  readonly wrapGit?: (
    real: GitVcsDriver.GitVcsDriver["Service"],
  ) => GitVcsDriver.GitVcsDriver["Service"];
  readonly wrapProjects?: (
    real: ProjectService.ProjectService["Service"],
  ) => ProjectService.ProjectService["Service"];
  readonly wrapScheduledTasks?: (
    real: ScheduledTaskService.ScheduledTaskService["Service"],
  ) => ScheduledTaskService.ScheduledTaskService["Service"];
  readonly withoutSql?: boolean;
  readonly peerModelCatalog?: PeerModelCatalogService.PeerModelCatalogService["Service"];
  readonly peerForwarding?: PeerForwarding.PeerForwarding["Service"];
  readonly peerRouteDecisions?: PeerRouteDecisionStore.PeerRouteDecisionStoreShape;
  readonly wrapPeerLinks?: (real: PeerLinks.PeerLinks["Service"]) => PeerLinks.PeerLinks["Service"];
  readonly repositoryIdentities?: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"];
  readonly wrapRemoteDelegation?: (
    real: RemoteDelegation.RemoteDelegation["Service"],
  ) => RemoteDelegation.RemoteDelegation["Service"];
}

const layerOrchestratorMcp = (
  overrides: McpServiceOverrides = {},
): Layer.Layer<OrchestratorMcpService.OrchestratorMcpService, never, McpSupportBase> => {
  let layer: Layer.Layer<OrchestratorMcpService.OrchestratorMcpService, never, McpSupportBase> =
    OrchestratorMcpService.layer;
  if (overrides.settings !== undefined) {
    layer = layer.pipe(
      Layer.provide(ServerSettings.layerTest(overrides.settings).pipe(Layer.orDie)),
    );
  }
  if (overrides.providers !== undefined || overrides.wrapProviderRegistry !== undefined) {
    const base = ProviderRegistryMock.layer(overrides.providers ?? []);
    const providerLayer =
      overrides.wrapProviderRegistry === undefined
        ? base
        : Layer.effect(
            ProviderRegistry.ProviderRegistry,
            Effect.map(ProviderRegistry.ProviderRegistry, overrides.wrapProviderRegistry),
          ).pipe(Layer.provide(base));
    layer = layer.pipe(Layer.provide(providerLayer));
  }
  if (overrides.adapterInstanceIds !== undefined) {
    layer = layer.pipe(
      Layer.provide(
        ProviderAdapterRegistry.layerFromAdapters(
          overrides.adapterInstanceIds.map((instanceId) => makeStubAdapter(instanceId)),
        ),
      ),
    );
  }
  if (overrides.wrapThreads !== undefined) {
    const wrap = overrides.wrapThreads;
    layer = layer.pipe(
      Layer.provide(
        Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.map(ThreadManagementService.ThreadManagementService, wrap),
        ),
      ),
    );
  }
  if (overrides.wrapThreadLaunch !== undefined) {
    const wrap = overrides.wrapThreadLaunch;
    layer = layer.pipe(
      Layer.provide(
        Layer.effect(
          ThreadLaunchService.ThreadLaunchService,
          Effect.map(ThreadLaunchService.ThreadLaunchService, wrap),
        ),
      ),
    );
  }
  if (overrides.wrapGit !== undefined) {
    const wrap = overrides.wrapGit;
    layer = layer.pipe(
      Layer.provide(
        Layer.effect(GitVcsDriver.GitVcsDriver, Effect.map(GitVcsDriver.GitVcsDriver, wrap)),
      ),
    );
  }
  if (overrides.wrapProjects !== undefined) {
    const wrap = overrides.wrapProjects;
    layer = layer.pipe(
      Layer.provide(
        Layer.effect(
          ProjectService.ProjectService,
          Effect.map(ProjectService.ProjectService, wrap),
        ),
      ),
    );
  }
  if (overrides.wrapScheduledTasks !== undefined) {
    const wrap = overrides.wrapScheduledTasks;
    layer = layer.pipe(
      Layer.provide(
        Layer.effect(
          ScheduledTaskService.ScheduledTaskService,
          Effect.map(ScheduledTaskService.ScheduledTaskService, wrap),
        ),
      ),
    );
  }
  if (overrides.usageLimitSources !== undefined) {
    const snapshots = overrides.usageLimitSources;
    layer = layer.pipe(
      Layer.provide(
        Layer.succeed(
          UsageLimitSources.UsageLimitSources,
          UsageLimitSources.UsageLimitSources.of({
            current: Effect.succeed(snapshots),
            streamChanges: Stream.empty,
            refresh: Effect.void,
            refreshSource: () => Effect.void,
            consumeResetCredit: () => Effect.succeed({ outcome: "nothingToReset" }),
          }),
        ),
      ),
    );
  }
  if (overrides.peerModelCatalog !== undefined) {
    layer = layer.pipe(
      Layer.provide(
        Layer.succeed(PeerModelCatalogService.PeerModelCatalogService, overrides.peerModelCatalog),
      ),
    );
  }
  if (overrides.peerForwarding !== undefined) {
    layer = layer.pipe(
      Layer.provide(Layer.succeed(PeerForwarding.PeerForwarding, overrides.peerForwarding)),
    );
  }
  if (overrides.peerRouteDecisions !== undefined) {
    layer = layer.pipe(
      Layer.provide(
        Layer.succeed(PeerRouteDecisionStore.PeerRouteDecisionStore, overrides.peerRouteDecisions),
      ),
    );
  }
  if (overrides.wrapPeerLinks !== undefined) {
    const wrap = overrides.wrapPeerLinks;
    layer = layer.pipe(
      Layer.provide(Layer.effect(PeerLinks.PeerLinks, Effect.map(PeerLinks.PeerLinks, wrap))),
    );
  }
  if (overrides.repositoryIdentities !== undefined) {
    layer = layer.pipe(
      Layer.provide(
        Layer.succeed(
          RepositoryIdentityResolver.RepositoryIdentityResolver,
          overrides.repositoryIdentities,
        ),
      ),
    );
  }
  if (overrides.wrapRemoteDelegation !== undefined) {
    const wrap = overrides.wrapRemoteDelegation;
    layer = layer.pipe(
      Layer.provide(
        Layer.effect(
          RemoteDelegation.RemoteDelegation,
          Effect.map(RemoteDelegation.RemoteDelegation, wrap),
        ),
      ),
    );
  }
  if (overrides.withoutSql === true) {
    const inner = layer;
    layer = Layer.effect(
      OrchestratorMcpService.OrchestratorMcpService,
      Layer.build(inner).pipe(
        Effect.scoped,
        Effect.map((built) => Context.get(built, OrchestratorMcpService.OrchestratorMcpService)),
        Effect.updateContext((ctx) => Context.omit(SqlClient.SqlClient)(ctx) as typeof ctx),
      ),
    );
  }
  return layer;
};

const layerIsolatedMcpEnvironment = (options: {
  readonly name: string;
  readonly runtimePolicyOverride?: { readonly cwd?: string };
  readonly settings?: TestServerSettingsInput;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly adapters: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly dbPath?: string;
  readonly wrapThreads?: (
    real: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"];
  readonly wrapRemoteDelegation?: (
    real: RemoteDelegation.RemoteDelegation["Service"],
    orchestrator: Orchestrator.OrchestratorV2["Service"],
  ) => RemoteDelegation.RemoteDelegation["Service"];
  readonly realWorkspaceProvisioner?: boolean;
}) => {
  const layerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: `t3-${options.name}-`,
  }).pipe(Layer.provide(NodeServices.layer));
  const layerDatabase = (
    options.dbPath === undefined
      ? SqlitePersistence.layerMemory
      : SqlitePersistence.layerFromPath(options.dbPath)
  ).pipe(Layer.provide(NodeServices.layer));
  const layerSettings = ServerSettings.layerTest(options.settings ?? {});
  const layerAdapters = ProviderAdapterRegistry.layerFromAdapters(options.adapters);
  const layerStores = Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provideMerge(layerDatabase));
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    {
      name: options.name,
      ...(options.runtimePolicyOverride === undefined
        ? {}
        : { runtimePolicyOverride: options.runtimePolicyOverride }),
    },
    layerAdapters,
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      continuationRequests: Layer.succeed(
        ProviderContinuationRequests.ProviderContinuationRequests,
        { offer: () => Effect.void, take: Effect.never },
      ),
    },
  );
  const layerSecrets = ServerSecretStore.layer.pipe(
    Layer.provideMerge(layerConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerThreadsBase = ThreadManagementService.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, layerSettings)),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
    Layer.provideMerge(layerSecrets),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(defaultEnvDescriptor.environmentId),
    getDescriptor: Effect.succeed(defaultEnvDescriptor),
  });
  const layerPeerLinks = PeerMcpClient.layer.pipe(
    Layer.provideMerge(PeerLinks.layer),
    Layer.provide(FetchHttpClient.layer),
  );
  const layerProvisioner =
    options.realWorkspaceProvisioner === true
      ? (() => {
          const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
          const layerGit = GitVcsDriver.layer.pipe(
            Layer.provideMerge(layerConfig),
            Layer.provide(layerNode),
          );
          const layerVcsRegistry = VcsDriverRegistry.layer.pipe(
            Layer.provide(VcsProcess.layer.pipe(Layer.provide(layerNode))),
            Layer.provide(layerConfig),
            Layer.provide(layerNode),
          );
          const layerCheckpoints = CheckpointStore.layer.pipe(
            Layer.provide(layerGit),
            Layer.provide(layerVcsRegistry),
            Layer.provide(layerNode),
          );
          const layerTerminals = Layer.effect(
            TerminalManager.TerminalManager,
            Effect.flatMap(ServerConfig.ServerConfig, (config) =>
              TerminalManager.makeWithOptions({
                logsDir: config.terminalLogsDir,
                ptyAdapter: { spawn: () => Effect.die("unused pty") },
              }),
            ),
          ).pipe(
            Layer.provide(ProcessRunner.layer),
            Layer.provide(layerConfig),
            Layer.provide(layerNode),
          );
          return WorkspaceProvisioner.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                layerGit,
                layerConfig,
                layerSettings,
                layerDatabase,
                layerCheckpoints,
                layerTerminals,
                WorktreeSetupTracker.layer,
                Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
                  runForThread: () => Effect.succeed({ status: "no-script" as const }),
                }),
                WorkspaceRepositoryResolver.layer.pipe(
                  Layer.provide(layerGit),
                  Layer.provide(layerNode),
                ),
                layerNode,
              ),
            ),
          );
        })()
      : undefined;
  const layerToolkitSupport =
    layerProvisioner === undefined
      ? McpToolkitSupport.layerMcpToolkitSupport
      : McpToolkitSupport.layerMcpToolkitSupport.pipe(Layer.provide(layerProvisioner));
  const layerSupport = layerToolkitSupport.pipe(
    Layer.provideMerge(layerPeerLinks),
    Layer.provideMerge(layerEnv),
    Layer.provideMerge(layerThreadsBase),
    Layer.provideMerge(layerAdapters),
    Layer.provide(FetchHttpClient.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerProviders = ProviderRegistryMock.layer(options.providers ?? []);
  const layerThreads =
    options.wrapThreads === undefined
      ? Layer.empty
      : Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.map(ThreadManagementService.ThreadManagementService, options.wrapThreads),
        );
  const layerRemote =
    options.wrapRemoteDelegation === undefined
      ? Layer.empty
      : Layer.effect(
          RemoteDelegation.RemoteDelegation,
          Effect.gen(function* () {
            const real = yield* RemoteDelegation.RemoteDelegation;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            return options.wrapRemoteDelegation!(real, orchestrator);
          }),
        );
  return OrchestratorMcpService.layer.pipe(
    Layer.provide(layerProviders),
    Layer.provide(layerAdapters),
    Layer.provide(layerThreads),
    Layer.provide(layerRemote),
    Layer.provideMerge(layerSupport),
    Layer.fresh,
  );
};

it.layer(layerMcpSupportBase)("OrchestratorMcpService", (it) => {
  it.effect("retries terminal acknowledgement with a fresh command id", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-ack-parent");
      const childThreadId = ThreadId.make("thread:mcp-ack-child");
      const childRunId = RunId.make("run:mcp-ack-child");
      const taskId = NodeId.make("node:mcp-ack-task");
      const resultTransferId = ContextTransferId.make("transfer:mcp-ack-result");
      const acknowledgementCommandIds = yield* Ref.make<ReadonlyArray<string>>([]);
      const acknowledgementAttempts = yield* Ref.make(0);
      const completedTask = makeSubagent({
        id: taskId,
        threadId: parentThreadId,
        childThreadId,
        title: "Merge",
        model: "gpt-5.6-terra",
        status: "completed",
        result: "terminal result",
        completionDelivery: { state: "pending", observedByRunId: null },
      });
      const parentProjection = makeThreadProjection(parentThreadId, {
        subagents: [completedTask],
      });
      const childProjection = makeThreadProjection(childThreadId, {
        thread: { title: "Child" },
        runs: [
          makeRun({
            id: childRunId,
            threadId: childThreadId,
            ordinal: 1,
            status: "completed",
            startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          }),
          makeRun({
            id: RunId.make("run:mcp-ack-continuation"),
            threadId: childThreadId,
            ordinal: 2,
            status: "failed",
            startedAt: DateTime.makeUnsafe("2026-10-03T10:02:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00Z"),
          }),
        ],
        contextTransfers: [
          makeContextTransfer({
            id: resultTransferId,
            sourceThreadId: childThreadId,
            targetThreadId: parentThreadId,
            sourcePoint: { threadId: childThreadId, runId: childRunId },
          }),
        ],
        messages: [
          makeMessage({
            id: MessageId.make("message:mcp-ack-result"),
            threadId: childThreadId,
            runId: childRunId,
            role: "assistant",
            text: "terminal result",
            createdAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
            updatedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          }),
        ],
      });
      let hasNestedWork = true;
      let settleAfterTaskRead = false;
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-ack"),
        requestNamespace: "provider-session:mcp-ack",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-ack",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const pending = yield* service.taskStatus(scope, taskId);
        assert.equal(pending.status, "running");
        assert.equal(pending.workState, "waiting_for_children");
        assert.isNull(pending.summary);
        assert.isNull(pending.resultContextTransferId);
        assert.equal(yield* Ref.get(acknowledgementAttempts), 0);
        hasNestedWork = false;
        const error = yield* service.taskStatus(scope, taskId).pipe(Effect.flip);
        assert.equal(error.code, "orchestration_error");

        // Completion lands after task selection, before the remaining parent/child reads.
        hasNestedWork = true;
        settleAfterTaskRead = true;
        const result = yield* service.taskStatus(scope, taskId);
        assert.equal(result.status, "completed");
        assert.equal(result.summary, "terminal result");
        assert.equal(result.latestTerminalRunId, childRunId);
        assert.equal(result.latestTerminalStatus, "completed");
        assert.equal(result.resultContextTransferId, resultTransferId);
        const commandIds = yield* Ref.get(acknowledgementCommandIds);
        assert.equal(commandIds.length, 2);
        assert.notEqual(commandIds[0], commandIds[1]);

        const missing = yield* service
          .taskStatus(scope, NodeId.make("node:mcp-ack-missing"))
          .pipe(Effect.flip);
        assert.equal(missing.code, "task_not_found");
        assert.include(missing.message, "No delegated task with id node:mcp-ack-missing");
        assert.include(missing.message, `${taskId} (Merge)`);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.sync(() => {
                    if (threadId !== parentThreadId) {
                      return hasNestedWork
                        ? {
                            ...childProjection,
                            contextTransfers: [],
                            subagents: [{ ...completedTask, status: "running" as const }],
                          }
                        : childProjection;
                    }
                    const snapshot = hasNestedWork
                      ? {
                          ...parentProjection,
                          subagents: parentProjection.subagents.map((task) => ({
                            ...task,
                            result: null,
                            status: "running" as const,
                          })),
                        }
                      : parentProjection;
                    if (settleAfterTaskRead) {
                      settleAfterTaskRead = false;
                      hasNestedWork = false;
                    }
                    return snapshot;
                  }),
                delegatedTaskResultPending: () => Effect.succeed(false),
                findAppOwnedTaskThreadId: () => Effect.succeed(null),
                dispatch: (command) =>
                  Ref.update(acknowledgementCommandIds, (commandIds) => [
                    ...commandIds,
                    String(command.commandId),
                  ]).pipe(
                    Effect.andThen(Ref.updateAndGet(acknowledgementAttempts, (count) => count + 1)),
                    Effect.flatMap((attempt) =>
                      attempt === 1
                        ? Effect.fail(
                            simulatedDispatchError(command, "simulated acknowledgement failure"),
                          )
                        : Effect.succeed(emptyDispatchResult),
                    ),
                  ),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("reports a restart-cut child as working until its continuation settles", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-restart-parent");
      const childThreadId = ThreadId.make("thread:mcp-restart-child");
      const taskId = NodeId.make("node:mcp-restart-task");
      const cutRunId = RunId.make("run:mcp-restart-child");
      const continuationRunId = RunId.make("run:mcp-restart-continuation");
      const dispatched = yield* Ref.make(0);
      let awaitsRestart = true;
      let readFails = true;
      const parentProjection = makeThreadProjection(parentThreadId, {
        subagents: [
          makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            model: "gpt-5.6-terra",
            status: "running",
            completionDelivery: { state: "pending", observedByRunId: null },
          }),
        ],
      });
      const baseChildRuns: ReadonlyArray<OrchestrationV2Run> = [
        makeRun({
          id: cutRunId,
          threadId: childThreadId,
          ordinal: 1,
          status: "cancelled",
          delegatedTaskId: taskId,
          startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
          completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00Z"),
        }),
        makeRun({
          id: RunId.make("run:mcp-restart-later"),
          threadId: childThreadId,
          ordinal: 2,
          status: "running",
        }),
      ];
      const childProjection = makeThreadProjection(childThreadId, {
        thread: { title: "Child" },
        runs: baseChildRuns,
      });
      let childRuns: ReadonlyArray<OrchestrationV2Run> = baseChildRuns;
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-restart"),
        requestNamespace: "provider-session:mcp-restart",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-restart",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const failed = yield* service.taskStatus(scope, taskId).pipe(Effect.flip);
        assert.equal(failed.code, "orchestration_error");
        assert.equal(yield* Ref.get(dispatched), 0);
        readFails = false;
        const held = yield* service.taskStatus(scope, taskId);
        assert.equal(held.status, "running");
        assert.equal(held.workState, "working");
        assert.isNull(held.summary);
        assert.isNull(held.latestTerminalRunId);
        assert.isNull(held.latestTerminalStatus);
        assert.equal(yield* Ref.get(dispatched), 0);

        const continuationRun = makeRun({
          id: continuationRunId,
          threadId: childThreadId,
          ordinal: 3,
          status: "running",
          delegatedTaskId: taskId,
          startedAt: DateTime.makeUnsafe("2026-10-03T10:06:00Z"),
          restartContinuationOfRunId: cutRunId,
        });
        childRuns = [...baseChildRuns, continuationRun];
        const continuing = yield* service.taskStatus(scope, taskId);
        assert.equal(continuing.status, "running");
        assert.isNull(continuing.latestTerminalRunId);
        assert.isNull(continuing.latestTerminalStatus);

        // A second restart cut the continuation, and its own continuation declined.
        childRuns = [
          ...baseChildRuns,
          {
            ...continuationRun,
            status: "cancelled",
            completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          },
        ];
        awaitsRestart = false;
        const settled = yield* service.taskStatus(scope, taskId);
        assert.equal(settled.status, "cancelled");
        assert.equal(settled.latestTerminalRunId, continuationRunId);
        assert.equal(settled.latestTerminalStatus, "cancelled");
        assert.equal(yield* Ref.get(dispatched), 1);

        // A continuation cancelled before it started leaves the cut run as the result.
        childRuns = [
          ...baseChildRuns,
          { ...continuationRun, status: "cancelled", startedAt: null },
        ];
        const unstarted = yield* service.taskStatus(scope, taskId);
        assert.equal(unstarted.latestTerminalRunId, cutRunId);
        assert.equal(unstarted.latestTerminalStatus, "cancelled");

        // That unstarted continuation was itself continued, so the whole chain is still live.
        childRuns = [
          ...baseChildRuns,
          { ...continuationRun, status: "cancelled", startedAt: null },
          {
            ...continuationRun,
            id: RunId.make("run:mcp-restart-continuation-2"),
            ordinal: 4,
            restartContinuationOfRunId: continuationRunId,
          },
        ];
        const chained = yield* service.taskStatus(scope, taskId);
        assert.isNull(chained.latestTerminalRunId);
        assert.isNull(chained.latestTerminalStatus);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId
                      ? parentProjection
                      : { ...childProjection, runs: childRuns },
                  ),
                delegatedTaskResultPending: () =>
                  readFails
                    ? Effect.fail(new OrchestratorProjectionError({ threadId: childThreadId }))
                    : Effect.succeed(awaitsRestart),
                dispatch: () =>
                  Ref.update(dispatched, (count) => count + 1).pipe(Effect.as(emptyDispatchResult)),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("takes a silent run's report only from the same task's earlier runs", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-report-parent");
      const childThreadId = ThreadId.make("thread:mcp-report-child");
      const taskA = NodeId.make("node:mcp-report-task-a");
      const taskB = NodeId.make("node:mcp-report-task-b");
      const silent = "Child task completed without an assistant result.";
      const parentProjection = makeThreadProjection(parentThreadId, {
        subagents: [taskA, taskB].map((id) =>
          makeSubagent({
            id,
            threadId: parentThreadId,
            childThreadId,
            model: "gpt-5.6-terra",
            status: "running",
          }),
        ),
      });
      const run = (ordinal: number, delegatedTaskId: NodeId) =>
        makeRun({
          id: RunId.make(`run:mcp-report-${ordinal}`),
          threadId: childThreadId,
          ordinal,
          status: "completed",
          delegatedTaskId,
          startedAt: DateTime.makeUnsafe(`2026-10-24T10:0${ordinal}:00Z`),
          completedAt: DateTime.makeUnsafe(`2026-10-24T10:0${ordinal}:30Z`),
        });
      const runs = [run(1, taskA), run(2, taskA), run(3, taskB)];
      let reports: ReadonlyArray<readonly [number, string]> = [];
      // The wrapper ignores run filters, so every report is loaded whichever runs are asked for.
      const childProjection = () =>
        makeThreadProjection(childThreadId, {
          thread: { title: "Child task" },
          runs,
          messages: reports.map(([ordinal, text]) =>
            makeMessage({
              id: MessageId.make(`message:mcp-report-${ordinal}`),
              threadId: childThreadId,
              runId: runs[ordinal - 1]!.id,
              role: "assistant",
              text,
              createdAt: runs[ordinal - 1]!.completedAt!,
              updatedAt: runs[ordinal - 1]!.completedAt!,
            }),
          ),
        });
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-report"),
        requestNamespace: "provider-session:mcp-report",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-report",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        // Task A reported, then a run queued behind the report ended without text.
        reports = [[1, "REPORT-A"]];
        const reported = yield* service.taskStatus(scope, taskA);
        assert.equal(reported.status, "completed");
        assert.equal(reported.summary, "REPORT-A");
        assert.equal(reported.latestTerminalRunId, runs[2]!.id);
        assert.equal(reported.latestTerminalSummary, silent);
        assert.equal((yield* service.taskStatus(scope, taskB)).summary, silent);

        // A later task's report is not the result of a task that said nothing.
        reports = [[3, "REPORT-B"]];
        const quiet = yield* service.taskStatus(scope, taskA);
        assert.equal(quiet.summary, silent);
        assert.equal(quiet.latestTerminalSummary, "REPORT-B");
        assert.equal((yield* service.taskStatus(scope, taskB)).summary, "REPORT-B");
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId ? parentProjection : childProjection(),
                  ),
                delegatedTaskResultPending: () => Effect.succeed(false),
                dispatch: () => Effect.succeed(emptyDispatchResult),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("tells the parent to end its turn only while its task still runs", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-next-parent");
      const childThreadId = ThreadId.make("thread:mcp-next-child");
      const taskId = NodeId.make("node:mcp-next-task");
      const followupTaskId = NodeId.make("node:mcp-next-peer-followup");
      let finished = false;
      let firstRun = false;
      let quietFollowup = false;
      let joined = false;
      let pendingRequest: "live" | "message" | null = null;
      const parentProjection = () =>
        makeThreadProjection(parentThreadId, {
          subagents: [
            makeSubagent({
              id: taskId,
              threadId: parentThreadId,
              childThreadId,
              model: "gpt-5.6-terra",
              status: finished ? "completed" : "running",
              result: finished ? "done" : null,
              completionDelivery: { state: "pending", observedByRunId: null },
            }),
            ...(quietFollowup
              ? [
                  makeSubagent({
                    id: followupTaskId,
                    threadId: parentThreadId,
                    childThreadId,
                    model: "gpt-5.6-terra",
                    status: "running",
                    result: null,
                    completionDelivery: { state: "pending", observedByRunId: null },
                  }),
                ]
              : []),
          ],
        });
      const childRun = (): OrchestrationV2Run =>
        makeRun({
          id: RunId.make("run:mcp-next-child"),
          threadId: childThreadId,
          ordinal: 1,
          status: finished && !firstRun ? "completed" : "running",
          // A task's first run is untagged; the child's fork node names the task.
          ...(quietFollowup
            ? { delegatedTaskId: followupTaskId }
            : firstRun
              ? {}
              : { delegatedTaskId: taskId }),
        });
      const childProjection = () =>
        makeThreadProjection(childThreadId, {
          thread: {
            title: "Child task",
            forkedFrom: { type: "node", nodeId: taskId },
          },
          runs: [childRun()],
          messages: joined
            ? [
                makeMessage({
                  id: MessageId.make("message:mcp-next-steer"),
                  threadId: childThreadId,
                  runId: childRun().id,
                  role: "user",
                  text: "also lint",
                  senderThreadId: parentThreadId,
                }),
              ]
            : [],
          runtimeRequests:
            pendingRequest === null
              ? []
              : [
                  makeRuntimeRequest({
                    id: RuntimeRequestId.make("request:mcp-next"),
                    nodeId: NodeId.make("node:mcp-next-child-root"),
                    kind: "user_input",
                    status: "pending",
                    responseCapability:
                      pendingRequest === "live"
                        ? {
                            type: "live",
                            providerSessionId: ProviderSessionId.make("provider-session:mcp-next"),
                          }
                        : { type: "message" },
                  }),
                ],
        });
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-next"),
        requestNamespace: "provider-session:mcp-next",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-next",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const running = yield* service.taskStatus(scope, taskId);
        assert.equal(running.status, "running");
        assert.equal(running.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
        const waiting = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(waiting.timedOut);
        assert.equal(waiting.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);

        // A child waiting on a question or approval needs an answer, not a wake.
        pendingRequest = "live";
        const asking = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(asking.timedOut);
        assert.notProperty(asking, "next");

        // A question answered by message does not stop the child.
        pendingRequest = "message";
        const working = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(working.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
        pendingRequest = null;

        firstRun = true;
        const first = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(first.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);

        // An untagged run after the task has its result is no longer that task.
        finished = true;
        const followUp = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(followUp.timedOut);
        assert.notProperty(followUp, "next");
        firstRun = false;

        const completed = yield* service.taskStatus(scope, taskId);
        assert.equal(completed.status, "completed");
        assert.notProperty(completed, "next");
        const waited = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(waited.status, "completed");
        assert.notProperty(waited, "next");

        // A peer-initiated follow-up is tracked quietly and will not wake the parent.
        finished = false;
        quietFollowup = true;
        const quietStatus = yield* service.taskStatus(scope, followupTaskId);
        assert.equal(quietStatus.status, "running");
        assert.notProperty(quietStatus, "next");
        const quietWait = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(quietWait.timedOut);
        assert.notProperty(quietWait, "next");

        // The parent's steer into it is owed the result, so the wake is promised again.
        joined = true;
        const joinedStatus = yield* service.taskStatus(scope, followupTaskId);
        assert.equal(joinedStatus.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
        const joinedWait = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(joinedWait.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
        joined = false;
        quietFollowup = false;
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId ? parentProjection() : childProjection(),
                  ),
                getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
                getProjectThreadRecords: () => Effect.succeed(childProjection()),
                waitForThread: () =>
                  Effect.succeed({
                    threadId: childThreadId,
                    run: childRun(),
                    timedOut: !finished || firstRun,
                  }),
                dispatch: () => Effect.succeed(emptyDispatchResult),
              }),
          }),
        ),
      );
    }),
  );

  it.effect.each(["no runs", "a finished run"] as const)(
    "cancels an orphaned follow-up through its parent when the child has %s",
    (childState) =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-orphan-parent");
        const childThreadId = ThreadId.make("thread:mcp-orphan-child");
        const taskId = NodeId.make("node:mcp-orphan-task");
        const parentRunId = RunId.make("run:mcp-orphan-parent");
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const status = yield* Ref.make<OrchestrationV2Subagent["status"]>("running");
        const parentProjection = (taskStatus: OrchestrationV2Subagent["status"]) =>
          makeThreadProjection(parentThreadId, {
            subagents: [
              makeSubagent({
                id: taskId,
                threadId: parentThreadId,
                runId: parentRunId,
                childThreadId,
                model: "gpt-5.6-terra",
                status: taskStatus,
                completionDelivery: { state: "pending", observedByRunId: null },
              }),
            ],
          });
        // A finished run whose binding to the follow-up was lost.
        const childProjection = makeThreadProjection(childThreadId, {
          thread: { title: "Child" },
          runs:
            childState === "no runs"
              ? []
              : [
                  makeRun({
                    id: RunId.make("run:mcp-orphan-child"),
                    threadId: childThreadId,
                    ordinal: 1,
                    status: "completed",
                  }),
                ],
        });
        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-orphan"),
          requestNamespace: "provider-session:mcp-orphan",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:mcp-orphan",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.cancelTask(scope, {
            taskId,
            clientRequestId: "cancel-orphan-task",
          });
          assert.deepEqual(result, { taskId, status: "cancelled" });
          const commands = yield* Ref.get(dispatched);
          // A child whose run finished can still run another turn's work, so it is stopped too.
          assert.deepEqual(
            commands.flatMap((command) =>
              command.type === "thread.stop" ? [command.threadId] : [],
            ),
            childState === "a finished run" ? [childThreadId] : [],
          );
          const stop = commands.find((command) => command.type === "subagent.stop");
          if (stop?.type !== "subagent.stop") return;
          assert.deepEqual(
            { threadId: stop.threadId, runId: stop.runId, subagentId: stop.subagentId },
            { threadId: parentThreadId, runId: parentRunId, subagentId: taskId },
          );
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  getThreadRecords: (threadId) =>
                    threadId === parentThreadId
                      ? Effect.map(Ref.get(status), parentProjection)
                      : Effect.succeed(childProjection),
                  getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
                  listAppOwnedChildThreadIds: () => Effect.succeed([]),
                  delegatedTaskResultPending: () => Effect.succeed(false),
                  stopDelegatedTasks: () => Effect.void,
                  cancelDelegatedTask: ({ command }) =>
                    Ref.update(dispatched, (commands) => [...commands, command]),
                  // The orchestrator's subagent.stop repair is covered in ThreadStop.test.ts.
                  dispatch: (command) =>
                    Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                      Effect.andThen(
                        command.type === "subagent.stop"
                          ? Ref.set(status, "cancelled")
                          : Effect.void,
                      ),
                      Effect.as(emptyDispatchResult),
                    ),
                }),
            }),
          ),
        );
      }),
  );

  it.effect("returns cancel requested when post-stop disposal fails", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-dispose-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-dispose-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const parentProjection = makeThreadProjection(parentThreadId, {
        subagents: [
          makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            model: "gpt-5.6-terra",
            completionDelivery: { state: "pending", observedByRunId: null },
          }),
        ],
      });
      const childProjection = makeThreadProjection(childThreadId, {
        thread: { title: "Child" },
        runs: [makeRun({ id: childRunId, threadId: childThreadId, status: "running" })],
      });
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-failed"),
        requestNamespace: "provider-session:mcp-cancel-dispose-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-dispose-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.cancelTask(scope, {
          taskId,
          clientRequestId: "cancel-dispose-failed-task",
        });
        assert.equal(result.status, "cancel_requested");
        assert.deepEqual(
          (yield* Ref.get(dispatched)).map((command) => command.type),
          ["thread.stop", "delegated_task.completion-delivery.dispose"],
        );
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
                getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
                listAppOwnedChildThreadIds: () => Effect.succeed([]),
                dispatch: (command) =>
                  Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                    Effect.andThen(
                      command.type === "delegated_task.completion-delivery.dispose"
                        ? Effect.fail(simulatedDispatchError(command, "simulated disposal failure"))
                        : Effect.succeed(emptyDispatchResult),
                    ),
                  ),
                stopDelegatedTasks: () => Effect.void,
                cancelDelegatedTask: ({ command, stopDescendants }) =>
                  stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
                    Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
                  ),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("refuses to cancel a task whose child now runs above the parent's modes", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-dispose-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-dispose-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const parentProjection = makeThreadProjection(parentThreadId, {
        thread: { runtimeMode: "approval-required", interactionMode: "plan" },
        subagents: [
          makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            model: "gpt-5.6-terra",
            completionDelivery: { state: "pending", observedByRunId: null },
          }),
        ],
      });
      const childProjection = makeThreadProjection(childThreadId, {
        thread: { title: "Child" },
        runs: [makeRun({ id: childRunId, threadId: childThreadId, status: "running" })],
      });
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-failed"),
        requestNamespace: "provider-session:mcp-cancel-dispose-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-dispose-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-above-modes" })
          .pipe(Effect.flip);
        assert.equal(error.code, "runtime_mode_escalation_denied");
        assert.deepEqual(yield* Ref.get(dispatched), []);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
                getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
                listAppOwnedChildThreadIds: () => Effect.succeed([]),
                dispatch: (command) =>
                  Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                    Effect.andThen(
                      command.type === "delegated_task.completion-delivery.dispose"
                        ? Effect.fail(simulatedDispatchError(command, "simulated disposal failure"))
                        : Effect.succeed(emptyDispatchResult),
                    ),
                  ),
                stopDelegatedTasks: () => Effect.void,
                cancelDelegatedTask: ({ command, stopDescendants }) =>
                  stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
                    Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
                  ),
              }),
          }),
        ),
      );
    }),
  );

  const cancelOverRaisedGrandchild = (
    child: {
      readonly raisedDuringStop?: boolean;
      readonly stopParent?: boolean;
    } = {},
  ) =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-grandchild-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-grandchild-child");
      const grandchildThreadId = ThreadId.make("thread:mcp-cancel-grandchild-grandchild");
      const taskId = NodeId.make("node:mcp-cancel-grandchild-task");
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const stoppedBelow = yield* Ref.make(false);
      const subagentReads = yield* Ref.make<ReadonlyArray<ProjectionRecordFilter | undefined>>([]);
      const appOwnedTask = (
        id: string,
        threadId: ThreadId,
        childId: ThreadId,
        settled?: "settled",
      ) =>
        makeSubagent({
          id: NodeId.make(id),
          threadId,
          childThreadId: childId,
          model: "gpt-5.6-terra",
          status: settled === undefined ? "running" : "completed",
          result: settled === undefined ? null : "Done.",
          completionDelivery: {
            state: settled === undefined ? "pending" : "delivered",
            observedByRunId: null,
          },
        });
      // Older tasks the parent and child dispatched and that have long settled.
      const settledThreadId = ThreadId.make("thread:mcp-cancel-grandchild-settled");
      const projections = new Map<ThreadId, OrchestrationV2ThreadProjection>([
        [
          parentThreadId,
          makeThreadProjection(parentThreadId, {
            thread: { runtimeMode: "approval-required", interactionMode: "default" },
            subagents: [
              appOwnedTask(
                "node:mcp-cancel-grandchild-old",
                parentThreadId,
                settledThreadId,
                "settled",
              ),
              appOwnedTask(taskId, parentThreadId, childThreadId),
            ],
          }),
        ],
        [
          childThreadId,
          makeThreadProjection(childThreadId, {
            thread: { title: "Child" },
            runs: [
              makeRun({
                id: RunId.make("run:mcp-cancel-grandchild-child"),
                threadId: childThreadId,
                status: "running",
              }),
            ],
            subagents: [
              appOwnedTask(
                "node:mcp-cancel-grandchild-done",
                childThreadId,
                settledThreadId,
                "settled",
              ),
              appOwnedTask("node:mcp-cancel-grandchild-below", childThreadId, grandchildThreadId),
            ],
          }),
        ],
        [settledThreadId, makeThreadProjection(settledThreadId)],
        [grandchildThreadId, makeThreadProjection(grandchildThreadId)],
      ]);
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-grandchild"),
        requestNamespace: "provider-session:mcp-cancel-grandchild",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-grandchild",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      return yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error =
          child.stopParent === true
            ? yield* service
                .interruptThread(scope, {
                  threadId: parentThreadId,
                  stop: true,
                  clientRequestId: "stop-grandchild-above-modes",
                })
                .pipe(Effect.flip)
            : yield* service
                .cancelTask(scope, { taskId, clientRequestId: "cancel-grandchild-above-modes" })
                .pipe(Effect.flip);
        // No read decodes every task a thread has dispatched.
        for (const filter of yield* Ref.get(subagentReads)) {
          assert.isTrue(
            filter?.subagentIds !== undefined || filter?.omitSettledSubagents !== undefined,
          );
        }
        return {
          code: error.code,
          dispatched: yield* Ref.get(dispatched),
          stoppedBelow: yield* Ref.get(stoppedBelow),
        };
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId, fields, filter) =>
                  ((fields as ReadonlyArray<string>).includes("subagents")
                    ? Ref.update(subagentReads, (reads) => [...reads, filter])
                    : Effect.void
                  ).pipe(Effect.as(projections.get(threadId)!)),
                listAppOwnedChildThreadIds: (threadId) =>
                  Effect.succeed(
                    projections
                      .get(threadId)!
                      .subagents.flatMap((task) =>
                        task.origin === "app_owned" && task.childThreadId !== null
                          ? [task.childThreadId]
                          : [],
                      ),
                  ),
                getThreadShell: (threadId) =>
                  Effect.succeed(
                    threadId === grandchildThreadId && child.raisedDuringStop !== true
                      ? liveThreadShell(threadId)
                      : liveThreadShell(threadId, { runtimeMode: "approval-required" }),
                  ),
                dispatch: (command) =>
                  Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                    Effect.as(emptyDispatchResult),
                  ),
                cancelDelegatedTask: ({ command, stopDescendants }) =>
                  stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
                    Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
                  ),
                stopDelegatedTasks: () =>
                  Effect.gen(function* () {
                    const limit = yield* DispatchModeLimit;
                    if (child.raisedDuringStop === true && limit?.refused !== undefined) {
                      const refusal: DispatchModeRefusal = {
                        threadId: grandchildThreadId,
                        mode: "runtime",
                        runtimeMode: "full-access",
                        interactionMode: "default",
                      };
                      yield* Ref.set(limit.refused, refusal);
                      return yield* new OrchestratorThreadAboveModeLimitError({
                        commandId: CommandId.make("stop-grandchild"),
                        threadId: grandchildThreadId,
                        mode: "runtime",
                        runtimeMode: "full-access",
                        interactionMode: "default",
                      });
                    }
                    yield* Ref.set(stoppedBelow, true);
                  }),
              }),
          }),
        ),
      );
    });

  it.effect("refuses to cancel a task when a task under it now runs above the parent's modes", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* cancelOverRaisedGrandchild(), {
        code: "runtime_mode_escalation_denied",
        dispatched: [],
        stoppedBelow: false,
      });
    }),
  );

  it.effect("stops a thread's tasks within the caller's modes", () =>
    Effect.gen(function* () {
      const outcome = yield* cancelOverRaisedGrandchild({
        raisedDuringStop: true,
        stopParent: true,
      });
      assert.equal(outcome.code, "runtime_mode_escalation_denied");
      assert.isFalse(outcome.stoppedBelow);
      assert.deepInclude(outcome.dispatched[0], { type: "thread.stop", stopDelegatedTasks: false });
    }),
  );
});

it.layer(layerMcpSupportBase)("OrchestratorMcpService provider resolution", (it) => {
  const parentThreadId = ThreadId.make("thread:mcp-providers-parent");
  const childThreadId = ThreadId.make("thread:mcp-providers-child");
  const parentRunId = RunId.make("run:mcp-providers-parent");
  const parentNodeId = NodeId.make("node:mcp-providers-root");
  const taskId = NodeId.make("node:mcp-providers-task");
  const projectId = ProjectId.make("project:mcp-providers");
  const codexInstanceId = ProviderInstanceId.make("codex");
  const antigravityInstanceId = ProviderInstanceId.make("antigravity");

  const scope: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-providers"),
    requestNamespace: "provider-session:mcp-providers",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "provider-session:mcp-providers",
      providerInstanceId: codexInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  const providerSnapshot = (input: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly model?: string;
    readonly enabled?: boolean;
  }): ServerProvider => ({
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: input.enabled ?? true,
    installed: input.enabled !== false,
    version: input.enabled === false ? null : "test",
    status: input.enabled === false ? "disabled" : "ready",
    auth: { status: input.enabled === false ? "unknown" : "authenticated" },
    ...(input.enabled === false ? { message: "Provider is disabled in T3 Code settings." } : {}),
    checkedAt: "2026-09-13T00:00:00.000Z",
    models:
      input.model === undefined
        ? []
        : [{ slug: input.model, name: input.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  });

  const parentProjection = (
    subagents: ReadonlyArray<OrchestrationV2Subagent>,
    modelSelection: ModelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" },
  ): OrchestrationV2ThreadProjection =>
    makeThreadProjection(parentThreadId, {
      thread: {
        projectId,
        title: "MCP parent",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      },
      runs: [
        makeRun({
          id: parentRunId,
          threadId: parentThreadId,
          ordinal: 1,
          status: "running",
          rootNodeId: parentNodeId,
          providerInstanceId: codexInstanceId,
          modelSelection,
        }),
      ],
      subagents,
    });

  const childProjection = makeThreadProjection(childThreadId, {
    thread: { title: "Child" },
  });

  it.effect(
    "routes profiles by id, slug and name with explicit overrides and scope filtering",
    () =>
      Effect.gen(function* () {
        const commands: Array<unknown> = [];
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: codexInstanceId,
          model: "gpt-5.4",
          status: "running",
          result: null,
        };
        const profile = {
          id: "review-profile",
          name: "Code Reviewer",
          slug: "review",
          description: "Inspect patches",
          prompt: "Review carefully.",
          modelSelection: {
            instanceId: codexInstanceId,
            model: "gpt-5.4",
            options: [
              { id: "reasoningEffort", value: "high" },
              { id: "serviceTier", value: "default" },
            ],
          },
        };
        const descriptors = [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select" as const,
            options: [
              { id: "high", label: "High" },
              { id: "low", label: "Low" },
            ],
          },
          {
            id: "serviceTier",
            label: "Speed",
            type: "select" as const,
            options: [{ id: "default", label: "Standard" }],
          },
        ];
        const provider = {
          ...providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          models: ["gpt-5.4", "alternate-model"].map((slug) => ({
            slug,
            name: slug,
            isCustom: false,
            capabilities: { optionDescriptors: descriptors },
          })),
        };
        const layer = layerIsolatedMcpEnvironment({
          name: "mcp-fork-profile-0",
          settings: {
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [antigravityInstanceId]: { enabled: false } } },
            },
            delegationProfiles: [
              profile,
              {
                id: "legacy",
                name: "Legacy Reviewer",
                description: profile.description,
                prompt: profile.prompt,
                modelSelection: profile.modelSelection,
              },
              { ...profile, id: "hidden", slug: "hidden", capabilities: { mcpDelegate: false } },
              {
                ...profile,
                id: "disabled",
                slug: "disabled",
                modelSelection: { instanceId: antigravityInstanceId, model: "other" },
              },
            ],
          },
          providers: [
            provider,
            providerSnapshot({
              instanceId: antigravityInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
              model: "other",
              enabled: true,
            }),
          ],
          adapters: [codexInstanceId, antigravityInstanceId].map((instanceId) =>
            makeStubAdapter(
              instanceId,
              ProviderDriverKind.make(
                String(instanceId).includes("antigravity") ? "antigravity" : "codex",
              ),
            ),
          ),
          wrapThreads: (real) =>
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              hasReceipt: () => Effect.succeed(false),
              getThreadRecords: (id) =>
                Effect.succeed(
                  id === parentThreadId
                    ? parentProjection(commands.length ? [task as never] : [])
                    : childProjection,
                ),
              dispatch: (command) =>
                Effect.sync(() => {
                  commands.push(command);
                  return {
                    sequence: 1,
                    storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                  } as never;
                }),
            }),
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const capabilities = yield* service.capabilities(scope, { search: "patches" });
          assert.deepEqual(
            capabilities.profiles?.map((entry) => entry.id),
            ["review-profile", "legacy"],
          );
          for (const identifier of [
            "review-profile",
            "REVIEW",
            "code reviewer",
            "legacy-reviewer",
          ]) {
            yield* service.delegateTask(scope, {
              profile: identifier,
              task: "Inspect change.",
              clientRequestId: identifier,
            });
          }
          assert.deepInclude(commands[0], {
            task: "Review carefully.\n\nInspect change.",
            delegationProfileName: "Code Reviewer",
            title: "Inspect change.",
            modelSelection: profile.modelSelection,
          });
          for (const identifier of ["missing", "hidden"]) {
            const error = yield* service
              .delegateTask(scope, { profile: identifier, task: "Inspect" })
              .pipe(Effect.flip);
            assert.equal(error.code, "invalid_request");
            assert.include(error.message, "review");
            // The project disables this profile's provider, so it must not be advertised.
            assert.notInclude(error.message, "disabled");
          }
          const remote = yield* service
            .delegateTask(scope, {
              profile: "review",
              task: "Inspect",
              target: { environmentId: EnvironmentId.make("remote") },
            })
            .pipe(Effect.flip);
          assert.equal(remote.code, "invalid_request");
          yield* service.delegateTask(scope, {
            profile: "review",
            task: "Inspect",
            target: { options: [] },
            clientRequestId: "clear-options",
          });
          assert.deepEqual((commands.at(-1) as { modelSelection: unknown }).modelSelection, {
            instanceId: codexInstanceId,
            model: "gpt-5.4",
            options: [],
          });
          yield* service.delegateTask(scope, {
            profile: "review",
            task: "Inspect",
            target: {
              model: "alternate-model",
              options: [{ id: "reasoningEffort", value: "low" }],
            },
            clientRequestId: "override-options",
          });
          assert.deepEqual((commands.at(-1) as { modelSelection: unknown }).modelSelection, {
            instanceId: codexInstanceId,
            model: "alternate-model",
            options: [
              { id: "reasoningEffort", value: "low" },
              { id: "serviceTier", value: "default" },
            ],
          });
          // Naming the profile's own instance and its driver must not count as a provider switch.
          yield* service.delegateTask(scope, {
            profile: "review",
            task: "Inspect",
            target: {
              providerInstanceId: codexInstanceId,
              driverKind: ProviderDriverKind.make("codex"),
            },
            clientRequestId: "same-instance-and-driver",
          });
          assert.deepEqual((commands.at(-1) as { modelSelection: unknown }).modelSelection, {
            instanceId: codexInstanceId,
            model: "gpt-5.4",
            options: [
              { id: "reasoningEffort", value: "high" },
              { id: "serviceTier", value: "default" },
            ],
          });
          // Overriding a profile option must not hide a duplicate the caller passed twice.
          const dispatched = commands.length;
          const duplicate = yield* service
            .delegateTask(scope, {
              profile: "review",
              task: "Inspect",
              target: {
                options: [
                  { id: "reasoningEffort", value: "low" },
                  { id: "reasoningEffort", value: "high" },
                ],
              },
              clientRequestId: "duplicate-options",
            })
            .pipe(Effect.flip);
          assert.equal(duplicate.code, "invalid_request");
          assert.include(duplicate.message, "specified more than once");
          assert.lengthOf(commands, dispatched);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("drops profile options the overridden target model does not declare or accept", () =>
    Effect.gen(function* () {
      const commands: Array<unknown> = [];
      const task = {
        id: taskId,
        threadId: parentThreadId,
        origin: "app_owned",
        childThreadId,
        providerInstanceId: codexInstanceId,
        model: "gpt-6.1-sol",
        status: "running",
        result: null,
      };
      const reasoningEffort = {
        id: "reasoningEffort",
        label: "Reasoning",
        type: "select" as const,
        options: [
          { id: "high", label: "High" },
          { id: "low", label: "Low" },
        ],
      };
      const serviceTier = {
        id: "serviceTier",
        label: "Speed",
        type: "select" as const,
        options: [
          { id: "ultrafast", label: "Ultrafast" },
          { id: "standard", label: "Standard" },
        ],
      };
      const provider = {
        ...providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
        }),
        models: [
          {
            slug: "gpt-6.2-sol",
            name: "gpt-6.2-sol",
            isCustom: false,
            capabilities: { optionDescriptors: [reasoningEffort, serviceTier] },
          },
          {
            slug: "gpt-6.1-sol",
            name: "gpt-6.1-sol",
            isCustom: false,
            // It declares the same option but no longer accepts the profile's value.
            capabilities: {
              optionDescriptors: [
                reasoningEffort,
                { ...serviceTier, options: [{ id: "standard", label: "Standard" }] },
              ],
            },
          },
        ],
      };
      const layer = layerIsolatedMcpEnvironment({
        name: "mcp-fork-profile-1",
        settings: {
          delegationProfiles: [
            {
              id: "review-profile",
              name: "Code Reviewer",
              slug: "review",
              description: "Inspect patches",
              prompt: "Review carefully.",
              modelSelection: {
                instanceId: codexInstanceId,
                model: "gpt-6.2-sol",
                options: [
                  { id: "serviceTier", value: "ultrafast" },
                  { id: "reasoningEffort", value: "high" },
                ],
              },
            },
          ],
        },
        providers: [provider],
        adapters: [codexInstanceId].map((instanceId) =>
          makeStubAdapter(
            instanceId,
            ProviderDriverKind.make(
              String(instanceId).includes("antigravity") ? "antigravity" : "codex",
            ),
          ),
        ),
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (id) =>
              Effect.succeed(
                id === parentThreadId
                  ? parentProjection(commands.length > 0 ? [task as never] : [])
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
      });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* service.delegateTask(scope, {
          profile: "review",
          task: "Quick check.",
          target: { model: "gpt-6.1-sol" },
          clientRequestId: "override-model",
        });
        assert.deepEqual((commands.at(-1) as { modelSelection: unknown }).modelSelection, {
          instanceId: codexInstanceId,
          model: "gpt-6.1-sol",
          options: [{ id: "reasoningEffort", value: "high" }],
        });
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("drops stale profile option values but still rejects explicit invalid options", () =>
    Effect.gen(function* () {
      const commands: Array<unknown> = [];
      const task = {
        id: taskId,
        threadId: parentThreadId,
        origin: "app_owned",
        childThreadId,
        providerInstanceId: codexInstanceId,
        model: "gpt-6.2-sol",
        status: "running",
        result: null,
      };
      const reasoningEffort = {
        id: "reasoningEffort",
        label: "Reasoning",
        type: "select" as const,
        options: [
          { id: "high", label: "High" },
          { id: "low", label: "Low" },
        ],
      };
      const serviceTier = {
        id: "serviceTier",
        label: "Speed",
        type: "select" as const,
        options: [{ id: "standard", label: "Standard" }],
      };
      const fastMode = { id: "fastMode", label: "Fast", type: "boolean" as const };
      const provider = {
        ...providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
        }),
        models: [
          {
            slug: "gpt-6.2-sol",
            name: "gpt-6.2-sol",
            isCustom: false,
            capabilities: { optionDescriptors: [reasoningEffort, serviceTier, fastMode] },
          },
        ],
      };
      const layer = layerIsolatedMcpEnvironment({
        name: "mcp-fork-profile-2",
        settings: {
          delegationProfiles: [
            {
              id: "stale-profile",
              name: "Stale Reviewer",
              slug: "stale",
              prompt: "Review carefully.",
              modelSelection: {
                instanceId: codexInstanceId,
                model: "gpt-6.2-sol",
                options: [
                  { id: "reasoningEffort", value: "high" },
                  { id: "retiredTier", value: "legacy" },
                  { id: "serviceTier", value: "ultrafast" },
                  { id: "fastMode", value: "yes" },
                ],
              },
            },
          ],
        },
        providers: [provider],
        adapters: [codexInstanceId].map((instanceId) =>
          makeStubAdapter(
            instanceId,
            ProviderDriverKind.make(
              String(instanceId).includes("antigravity") ? "antigravity" : "codex",
            ),
          ),
        ),
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (id) =>
              Effect.succeed(
                id === parentThreadId
                  ? parentProjection(commands.length > 0 ? [task as never] : [])
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
      });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* service.delegateTask(scope, {
          profile: "stale",
          task: "Quick check.",
          clientRequestId: "stale-option",
        });
        assert.deepEqual((commands.at(-1) as { modelSelection: unknown }).modelSelection, {
          instanceId: codexInstanceId,
          model: "gpt-6.2-sol",
          options: [{ id: "reasoningEffort", value: "high" }],
        });
        // Explicit options are the caller's own mistake; they must still fail loudly.
        const unknown = yield* service
          .delegateTask(scope, {
            profile: "stale",
            task: "Quick check.",
            target: { options: [{ id: "bogus", value: "x" }] },
            clientRequestId: "explicit-invalid",
          })
          .pipe(Effect.flip);
        assert.equal(unknown.code, "invalid_request");
        assert.include(unknown.message, "Unknown option bogus");
        const unsupportedValue = yield* service
          .delegateTask(scope, {
            profile: "stale",
            task: "Quick check.",
            target: { options: [{ id: "serviceTier", value: "ultrafast" }] },
            clientRequestId: "explicit-invalid-value",
          })
          .pipe(Effect.flip);
        assert.equal(unsupportedValue.code, "invalid_request");
        assert.include(unsupportedValue.message, "must be one of: standard");
        assert.lengthOf(commands, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("reports only the profile option values its model still accepts", () =>
    Effect.gen(function* () {
      const reasoningEffort = {
        id: "reasoningEffort",
        label: "Reasoning",
        type: "select" as const,
        options: [
          { id: "high", label: "High" },
          { id: "low", label: "Low" },
        ],
      };
      const serviceTier = {
        id: "serviceTier",
        label: "Speed",
        type: "select" as const,
        options: [{ id: "standard", label: "Standard" }],
      };
      const fastMode = { id: "fastMode", label: "Fast", type: "boolean" as const };
      const provider = {
        ...providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
        }),
        models: [
          {
            slug: "gpt-6.2-sol",
            name: "gpt-6.2-sol",
            isCustom: false,
            capabilities: { optionDescriptors: [reasoningEffort, serviceTier, fastMode] },
          },
        ],
      };
      const layer = layerIsolatedMcpEnvironment({
        name: "mcp-fork-profile-3",
        settings: {
          delegationProfiles: [
            {
              id: "mixed",
              name: "Mixed Reviewer",
              prompt: "Review carefully.",
              modelSelection: {
                instanceId: codexInstanceId,
                model: "gpt-6.2-sol",
                options: [
                  { id: "reasoningEffort", value: "high" },
                  { id: "retiredTier", value: "legacy" },
                  { id: "serviceTier", value: "ultrafast" },
                  { id: "fastMode", value: "yes" },
                ],
              },
            },
            {
              id: "stale",
              name: "Stale Reviewer",
              prompt: "Review carefully.",
              modelSelection: {
                instanceId: codexInstanceId,
                model: "gpt-6.2-sol",
                options: [{ id: "retiredTier", value: "legacy" }],
              },
            },
          ],
        },
        providers: [provider],
        adapters: [codexInstanceId].map((instanceId) =>
          makeStubAdapter(
            instanceId,
            ProviderDriverKind.make(
              String(instanceId).includes("antigravity") ? "antigravity" : "codex",
            ),
          ),
        ),
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (id) =>
              Effect.succeed(id === parentThreadId ? parentProjection([]) : childProjection),
            dispatch: () => Effect.die("capabilities must not dispatch"),
          }),
      });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const capabilities = yield* service.capabilities(scope);
        const mixed = capabilities.profiles?.find((entry) => entry.id === "mixed");
        assert.deepEqual(mixed?.options, [{ id: "reasoningEffort", value: "high" }]);
        const stale = capabilities.profiles?.find((entry) => entry.id === "stale");
        assert.notProperty(stale, "options");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("replays an accepted delegation after its profile is deleted", () =>
    Effect.gen(function* () {
      const commands: Array<unknown> = [];
      const task = {
        id: taskId,
        threadId: parentThreadId,
        origin: "app_owned",
        childThreadId,
        providerInstanceId: codexInstanceId,
        model: "gpt-5.4",
        status: "running",
        result: null,
      };
      const layer = layerIsolatedMcpEnvironment({
        name: "mcp-fork-profile-4",
        settings: { delegationProfiles: [] },
        providers: [
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ],
        adapters: [codexInstanceId].map((instanceId) =>
          makeStubAdapter(
            instanceId,
            ProviderDriverKind.make(
              String(instanceId).includes("antigravity") ? "antigravity" : "codex",
            ),
          ),
        ),
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            hasReceipt: () => Effect.succeed(true),
            getThreadRecords: (id) =>
              Effect.succeed(
                id === parentThreadId ? parentProjection([task as never]) : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
            getThreadShell: () => Effect.succeed(null),
          }),
      });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* service.delegateTask(scope, {
          profile: "review",
          task: "Inspect",
          clientRequestId: "retry-after-delete",
        });
        assert.lengthOf(commands, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("rejects an inactive parent before reporting an unknown profile", () =>
    Effect.gen(function* () {
      const inactiveParent = {
        ...parentProjection([]),
        runs: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layer = layerIsolatedMcpEnvironment({
        name: "mcp-fork-profile-5",
        settings: { delegationProfiles: [] },
        providers: [
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ],
        adapters: [codexInstanceId].map((instanceId) =>
          makeStubAdapter(
            instanceId,
            ProviderDriverKind.make(
              String(instanceId).includes("antigravity") ? "antigravity" : "codex",
            ),
          ),
        ),
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (id) =>
              Effect.succeed(id === parentThreadId ? inactiveParent : childProjection),
            getThreadShell: () => Effect.succeed(null),
          }),
      });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .delegateTask(scope, { profile: "missing", task: "Inspect" })
          .pipe(Effect.flip);
        assert.equal(error.code, "parent_not_active");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "exposes only the parent provider's subagent tiers and supports inherit and override targets",
    () =>
      Effect.gen(function* () {
        const commands: Array<unknown> = [];
        const antigravityId = ProviderInstanceId.make("antigravity");
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: antigravityId,
          model: "gemini-3-pro",
          status: "running",
          result: null,
        };
        const antigravityParent = {
          ...parentProjection([task as never]),
          thread: {
            ...parentProjection([task as never]).thread,
            modelSelection: { instanceId: antigravityId, model: "gemini-3-pro" },
          },
          runs: [
            {
              ...parentProjection([task as never]).runs[0]!,
              providerInstanceId: antigravityId,
            },
          ],
        } as unknown as OrchestrationV2ThreadProjection;
        const antigravityScope = {
          ...scope,
          thread: { ...scope.thread!, providerInstanceId: antigravityId },
        };
        const layer = layerIsolatedMcpEnvironment({
          name: "mcp-fork-profile-6",
          settings: {
            providerInstances: {
              [antigravityId]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
            },
            delegationProfiles: [
              {
                id: "provider:antigravity",
                name: "Antigravity",
                providerInstanceId: antigravityId,
                capabilities: { mcpDelegate: true },
                tiers: [
                  {
                    id: "default",
                    slug: "default",
                    name: "Default",
                    description: "General subagent inheriting parent model",
                    prompt: "Be concise.",
                  },
                  {
                    id: "frontend",
                    slug: "frontend",
                    name: "Frontend",
                    description: "Web UI tasks",
                    modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                    prompt: "Focus on React components.",
                  },
                ],
              },
              {
                id: "provider:codex",
                name: "Codex",
                providerInstanceId: codexInstanceId,
                capabilities: { mcpDelegate: true },
                tiers: [
                  {
                    id: "codex-only",
                    slug: "codex-only",
                    name: "Codex Only",
                    description: "Should not appear for Antigravity parent",
                  },
                ],
              },
            ],
          },
          providers: [
            providerSnapshot({
              instanceId: antigravityId,
              driver: ProviderDriverKind.make("antigravity"),
              model: "gemini-3-pro",
              enabled: true,
            }),
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
              enabled: true,
            }),
          ],
          adapters: [antigravityId, codexInstanceId].map((instanceId) =>
            makeStubAdapter(
              instanceId,
              ProviderDriverKind.make(
                String(instanceId).includes("antigravity") ? "antigravity" : "codex",
              ),
            ),
          ),
          wrapThreads: (real) =>
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              hasReceipt: () => Effect.succeed(false),
              getThreadRecords: (id) =>
                Effect.succeed(id === parentThreadId ? antigravityParent : childProjection),
              dispatch: (command) =>
                Effect.sync(() => {
                  commands.push(command);
                  return {
                    sequence: 1,
                    storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                  } as never;
                }),
              getThreadShell: () => Effect.succeed(null),
            }),
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const caps = yield* service.capabilities(antigravityScope, {});
          assert.deepEqual(
            caps.profiles?.map((entry) => ({
              slug: entry.slug,
              providerInstanceId: entry.providerInstanceId,
              model: entry.model,
              inheritsParentModel: entry.inheritsParentModel,
            })),
            [
              {
                slug: "default",
                providerInstanceId: antigravityId,
                model: "gemini-3-pro",
                inheritsParentModel: true,
              },
              {
                slug: "frontend",
                providerInstanceId: codexInstanceId,
                model: "gpt-5.4",
                inheritsParentModel: undefined,
              },
            ],
          );

          yield* service.delegateTask(antigravityScope, {
            profile: "default",
            task: "Summarize module",
            clientRequestId: "inherit-tier",
          });
          assert.deepInclude(commands[0], {
            task: "Be concise.\n\nSummarize module",
            delegationProfileName: "Default",
            modelSelection: { instanceId: antigravityId, model: "gemini-3-pro" },
          });

          yield* service.delegateTask(antigravityScope, {
            profile: "frontend",
            task: "Update button",
            clientRequestId: "override-tier",
          });
          assert.deepInclude(commands[1], {
            task: "Focus on React components.\n\nUpdate button",
            delegationProfileName: "Frontend",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
          });

          // Switching back to native delegation mode hides provider-scoped tiers from MCP.
          const settingsService = yield* ServerSettings.ServerSettingsService;
          yield* settingsService.updateSettings({ subagentDelegationMode: "native" });
          const nativeCaps = yield* service.capabilities(antigravityScope, {});
          assert.deepEqual(nativeCaps.profiles, []);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each([
    "parent completion",
    "nested child completion",
    "child run completion",
    "child question",
    "child approval",
    "Node fetch's 300 s idle timeout",
  ] as const)("a task wait still returns on %s", (wake) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const subscribed = yield* Deferred.make<void>();
      const nestedId = NodeId.make("node:mcp-wait-nested");
      const childRunId = RunId.make("run:mcp-wait-child");
      const childRootId = NodeId.make("node:mcp-wait-child-root");
      const eventThreadId = wake === "parent completion" ? parentThreadId : childThreadId;
      const eventType =
        wake === "child run completion"
          ? "run.updated"
          : wake === "child question" || wake === "child approval"
            ? "runtime-request.updated"
            : "subagent.updated";
      const terminal = wake.endsWith("completion");
      let ready = false;
      const task = () =>
        makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          providerInstanceId: codexInstanceId,
          childThreadId,
          model: "gpt-5.4",
          status: ready && terminal ? "completed" : "running",
          result: ready && wake === "parent completion" ? "done" : null,
        });
      const childRun = () =>
        makeRun({
          id: childRunId,
          threadId: childThreadId,
          ordinal: 1,
          status:
            wake === "nested child completion" || (ready && terminal) ? "completed" : "running",
          startedAt: DateTime.makeUnsafe(0),
          completedAt: ready && terminal ? DateTime.makeUnsafe(1) : null,
        });
      const pendingRequest = () =>
        makeRuntimeRequest({
          id: RuntimeRequestId.make("request:mcp-wait-answer"),
          nodeId: childRootId,
          kind: wake === "child question" ? "user_input" : "command",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("provider-session:mcp-wait"),
          },
          createdAt: DateTime.makeUnsafe(0),
        });
      const child = () =>
        makeThreadProjection(childThreadId, {
          thread: { title: "Child" },
          runs: [childRun()],
          subagents:
            wake === "nested child completion"
              ? [
                  makeSubagent({
                    id: nestedId,
                    threadId: childThreadId,
                    status: ready ? "completed" : "running",
                  }),
                ]
              : [],
          nodes: [
            makeExecutionNode({
              id: childRootId,
              threadId: childThreadId,
              runId: childRunId,
            }),
          ],
          runtimeRequests: ready && !terminal ? [pendingRequest()] : [],
        });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .delegateTask(scope, { task: "Review the change.", mode: "wait" })
          .pipe(Effect.forkChild);
        yield* Deferred.await(subscribed);
        if (wake === "Node fetch's 300 s idle timeout") {
          // Nothing is written during the wait, so undici drops the call at 300 s, before any handle.
          const beforeClientTimeout = yield* Fiber.join(waiting).pipe(
            Effect.timeoutOption(Duration.seconds(299)),
            Effect.forkChild,
          );
          yield* TestClock.adjust(Duration.seconds(299));
          const result = yield* Fiber.join(beforeClientTimeout);
          assert.isTrue(
            Option.isSome(result),
            "a wait without timeoutMs was still silent at 299 s, so a Node MCP client loses the taskId",
          );
          if (Option.isSome(result)) {
            assert.equal(result.value.taskId, taskId);
            assert.isTrue(result.value.waitTimedOut);
          }
          return;
        }
        ready = true;
        if (wake === "parent completion") {
          yield* Queue.offer(events, subagentUpdatedEvent(2, { ...task(), id: nestedId }));
        }
        const wakeEvent: OrchestrationV2StoredEvent =
          eventType === "run.updated"
            ? runUpdatedEvent(3, childRun())
            : eventType === "runtime-request.updated"
              ? runtimeRequestUpdatedEvent(3, eventThreadId, pendingRequest())
              : subagentUpdatedEvent(
                  3,
                  wake === "parent completion"
                    ? task()
                    : makeSubagent({
                        id: nestedId,
                        threadId: eventThreadId,
                        status: "completed",
                      }),
                );
        yield* Queue.offer(events, wakeEvent);
        const result = yield* Fiber.join(waiting);
        assert.isFalse(result.waitTimedOut);
        if (terminal) {
          assert.equal(result.status, "completed");
          if (wake === "parent completion") assert.equal(result.summary, "done");
        } else {
          assert.equal(result.status, "running");
          if (wake === "child question") assert.isTrue(result.hasPendingQuestion);
          else {
            assert.deepEqual(result.pendingApproval, {
              requestId: "request:mcp-wait-answer",
              kind: "command",
              runId: childRunId,
            });
          }
        }
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            providers: [
              providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
            ],
            adapterInstanceIds: [codexInstanceId],
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                hasReceipt: () => Effect.succeed(false),
                assertProviderInstanceEnabled: () => Effect.void,
                isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                getThreadRecords: (threadId) =>
                  Effect.sync(() =>
                    threadId === parentThreadId ? parentProjection([task()]) : child(),
                  ),
                getThreadEventSequence: () => Effect.succeed(0),
                delegatedTaskResultPending: () => Effect.succeed(false),
                streamStoredEventsFrom: (input) =>
                  input?.threadId === eventThreadId && input.eventType === eventType
                    ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                        Stream.drain,
                        Stream.concat(Stream.fromQueue(events)),
                      )
                    : Stream.never,
                dispatch: () =>
                  Effect.succeed({
                    sequence: 1,
                    storedEvents: [subagentUpdatedEvent(1, task())],
                  }),
              }),
          }),
        ),
      );
    }),
  );

  it.effect.each([
    { name: "default", timeoutMs: undefined, budgetMs: 30_000 },
    { name: "capped", timeoutMs: 3_600_000, budgetMs: 45_000 },
  ])("returns task and thread handles at the $name wait budget", (scenario) =>
    Effect.gen(function* () {
      const collector = makeSpanCollector();
      const subscribed = yield* Deferred.make<void>();
      const returned = yield* Deferred.make<void>();
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const threadWaitBudgets = yield* Ref.make<ReadonlyArray<number | undefined>>([]);
      const task = makeSubagent({
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        providerInstanceId: codexInstanceId,
        childThreadId,
        model: "gpt-5.4",
        status: "running",
      });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const budget = scenario.timeoutMs === undefined ? {} : { timeoutMs: scenario.timeoutMs };
        const waiting = yield* service
          .delegateTask(scope, { task: "Review the change.", mode: "wait", ...budget })
          .pipe(
            Effect.tap(() => Deferred.succeed(returned, undefined)),
            Effect.forkChild,
          );
        yield* Deferred.await(subscribed);
        yield* TestClock.adjust(Duration.millis(scenario.budgetMs - 1));
        assert.isFalse(yield* Deferred.isDone(returned));
        yield* TestClock.adjust(Duration.millis(1));
        const result = yield* Fiber.join(waiting);
        assert.include(result, { taskId, childThreadId, status: "running", waitTimedOut: true });
        assert.include((yield* Ref.get(dispatched)).at(-1), {
          type: "delegated_task.wake-policy",
          completionWake: "always",
        });

        if (scenario.timeoutMs === undefined) {
          yield* service.waitForThread(scope, { threadId: parentThreadId });
          assert.deepEqual(yield* Ref.get(threadWaitBudgets), [scenario.budgetMs]);
          assert.deepEqual(
            collector.ended
              .filter((span) => span.name === "OrchestratorMcpService.waitForThread")
              .map((span) => span.attributes.get("t3.trace.long_poll")),
            [true],
          );
        } else {
          const overCap = yield* service
            .waitForThread(scope, { threadId: parentThreadId, timeoutMs: scenario.timeoutMs })
            .pipe(Effect.flip);
          assert.equal(overCap.code, "invalid_request");
          assert.include(overCap.message, "45000");
          const nonPositive = yield* service
            .waitForThread(scope, { threadId: parentThreadId, timeoutMs: 0 })
            .pipe(Effect.flip);
          assert.equal(nonPositive.code, "invalid_request");
          assert.include(nonPositive.message, "45000");
          assert.deepEqual(yield* Ref.get(threadWaitBudgets), []);

          yield* service.waitForThread(scope, {
            threadId: parentThreadId,
            timeoutMs: scenario.budgetMs,
          });
          // Older linked peers still send 50 s slices and stay compatible.
          yield* service.waitForThread(
            {
              ...scope,
              thread: undefined,
              client: { sessionId: "peer", label: "peer", access: "auto", linked: true },
            },
            { threadId: parentThreadId, timeoutMs: 50_000 },
          );
          assert.deepEqual(yield* Ref.get(threadWaitBudgets), [
            scenario.budgetMs,
            scenario.budgetMs,
          ]);
          assert.deepEqual(
            collector.ended
              .filter((span) => span.name === "OrchestratorMcpService.waitForThread")
              .map((span) => span.attributes.get("t3.trace.long_poll")),
            [undefined, undefined, true, true],
          );
        }
      }).pipe(
        Effect.provideService(Tracer.Tracer, collector.tracer),
        Effect.provide(
          layerOrchestratorMcp({
            providers: [
              providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
            ],
            adapterInstanceIds: [codexInstanceId],
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                hasReceipt: () => Effect.succeed(false),
                assertProviderInstanceEnabled: () => Effect.void,
                isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId
                      ? parentProjection([task as never])
                      : childProjection,
                  ),
                getProjectThreadRecords: (input) =>
                  Effect.succeed(
                    input.threadId === parentThreadId
                      ? parentProjection([task as never])
                      : childProjection,
                  ),
                getThreadEventSequence: () => Effect.succeed(0),
                delegatedTaskResultPending: () => Effect.succeed(false),
                streamStoredEventsFrom: () =>
                  Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.never),
                  ),
                waitForThread: (input) =>
                  Ref.update(threadWaitBudgets, (budgets) => [...budgets, input.timeoutMs]).pipe(
                    Effect.as({ threadId: parentThreadId, run: null, timedOut: true }),
                  ),
                dispatch: (command) =>
                  Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                    Effect.as({
                      sequence: 1,
                      storedEvents: [subagentUpdatedEvent(1, task)],
                    }),
                  ),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("keeps a secret request pending for its ten-minute default", () =>
    Effect.gen(function* () {
      const pending = yield* Deferred.make<void>();
      const returned = yield* Deferred.make<void>();
      const statuses = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .requestSecret(scope, {
            label: "Token",
            reason: "Connect the account.",
          })
          .pipe(
            Effect.tap(() => Deferred.succeed(returned, undefined)),
            Effect.forkChild,
          );
        yield* Deferred.await(pending);
        yield* TestClock.adjust(Duration.millis(600_000 - 1));
        assert.isFalse(yield* Deferred.isDone(returned));
        assert.deepEqual(yield* Ref.get(statuses), ["pending"]);
        yield* TestClock.adjust(Duration.millis(1));
        assert.include(yield* Fiber.join(waiting), { status: "timed_out" });
        assert.deepEqual(yield* Ref.get(statuses), ["pending", "cancelled"]);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: () => Effect.succeed(parentProjection([])),
                dispatch: (command) => {
                  if (command.type !== "secret_request.record") {
                    return Effect.die("Unexpected command");
                  }
                  return Ref.update(statuses, (values) => [...values, command.secretStatus]).pipe(
                    Effect.andThen(Deferred.succeed(pending, undefined)),
                    Effect.as(emptyDispatchResult),
                  );
                },
              }),
          }),
        ),
      );
    }),
  );

  // Command receipts dedupe by commandId, so a later run reusing the identity gets no card.
  it.effect("opens a new secret card when a later run reuses a clientRequestId", () =>
    Effect.gen(function* () {
      const runId = yield* Ref.make(parentRunId);
      const pending = yield* Queue.unbounded<{
        readonly commandId: CommandId;
        readonly turnItemId: string;
      }>();
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const ask = Effect.gen(function* () {
          const call = yield* service
            .requestSecret(scope, {
              label: "Router API key",
              reason: "Reads the firewall rules.",
              clientRequestId: "router-key",
              timeoutMs: 1_000,
            })
            .pipe(Effect.forkChild);
          const card = yield* Queue.take(pending);
          yield* TestClock.adjust(Duration.seconds(1));
          assert.include(yield* Fiber.join(call), { status: "timed_out" });
          return card;
        });

        const first = yield* ask;
        assert.deepEqual(yield* ask, first);
        yield* Ref.set(runId, RunId.make("run:mcp-providers-parent-later"));
        const later = yield* ask;
        assert.notEqual(later.commandId, first.commandId);
        assert.notEqual(later.turnItemId, first.turnItemId);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: () =>
                  Ref.get(runId).pipe(
                    Effect.map((id) => {
                      const projection = parentProjection([]);
                      return {
                        ...projection,
                        runs: projection.runs.map((run) => ({ ...run, id })),
                      };
                    }),
                  ),
                dispatch: (command) => {
                  if (command.type !== "secret_request.record") {
                    return Effect.die("Unexpected command");
                  }
                  return (
                    command.secretStatus === "pending"
                      ? Queue.offer(pending, {
                          commandId: command.commandId,
                          turnItemId: command.turnItemId,
                        })
                      : Effect.void
                  ).pipe(Effect.as(emptyDispatchResult));
                },
              }),
          }),
        ),
      );
    }),
  );

  it.effect(
    "advertises orchestration capability from registered adapters rather than a driver allowlist",
    () =>
      Effect.gen(function* () {
        const disabledAntigravityInstanceId = ProviderInstanceId.make("antigravity-alt");
        const disabledWithoutAdapterInstanceId = ProviderInstanceId.make("codex-without-adapter");
        const projectDisabledInstanceId = ProviderInstanceId.make("codex-project-off");
        const forkOnlyInstanceId = ProviderInstanceId.make("forkOnly");
        const forkShadow = yield* buildUnavailableProviderSnapshot({
          driverKind: "forkOnly",
          instanceId: forkOnlyInstanceId,
          reason: "Driver 'forkOnly' is not registered in this build.",
          checkedAt: "2026-09-13T00:00:00.000Z",
        });
        let providers: ReadonlyArray<ServerProvider> = [
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-sonnet-4-6",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("pi"),
            driver: ProviderDriverKind.make("pi"),
            model: "pi-model",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("acpRegistry"),
            driver: ProviderDriverKind.make("acpRegistry"),
            model: "acp-model",
          }),
          providerSnapshot({
            instanceId: antigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "ant-model",
          }),
          providerSnapshot({
            instanceId: disabledAntigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "ant-model",
            enabled: false,
          }),
          providerSnapshot({
            instanceId: disabledWithoutAdapterInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
            enabled: false,
          }),
          providerSnapshot({
            instanceId: projectDisabledInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          forkShadow,
        ];

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const capabilities = yield* service.capabilities(scope);
          const byId = new Map(
            capabilities.providers.map((provider) => [provider.providerInstanceId, provider]),
          );
          for (const provider of providers) {
            assert.deepEqual(
              byId.get(provider.instanceId)?.models.map((model) => model.id),
              provider.models.map((model) => model.slug),
            );
          }

          providers = providers.map((provider) => ({
            ...provider,
            models: [
              ...provider.models,
              {
                slug: `${provider.driver}/custom-model-after-refresh`,
                name: "Custom model",
                isCustom: true,
                capabilities: null,
              },
            ],
          }));
          const refreshed = yield* service.capabilities(scope);
          for (const provider of providers) {
            assert.deepEqual(
              refreshed.providers
                .find((entry) => entry.providerInstanceId === provider.instanceId)
                ?.models.map((model) => model.id),
              provider.models.map((model) => model.slug),
            );
          }

          for (const instanceId of [
            codexInstanceId,
            ProviderInstanceId.make("claudeAgent"),
            ProviderInstanceId.make("pi"),
            ProviderInstanceId.make("acpRegistry"),
            antigravityInstanceId,
          ]) {
            const entry = byId.get(instanceId);
            assert.isDefined(entry);
            assert.isTrue(
              entry!.canRunChildTask,
              `expected ${instanceId} to advertise canRunChildTask`,
            );
            assert.isTrue(entry!.canRunCrossProviderChildTask);
            assert.deepEqual(entry!.constraints, []);
          }

          const disabled = byId.get(disabledAntigravityInstanceId);
          assert.isDefined(disabled);
          assert.isFalse(disabled!.canRunChildTask);
          assert.isFalse(disabled!.canRunCrossProviderChildTask);
          assert.deepEqual(disabled!.constraints, ["Provider instance is disabled."]);

          const projectDisabled = byId.get(projectDisabledInstanceId);
          assert.isDefined(projectDisabled);
          assert.isFalse(projectDisabled!.canRunChildTask);
          assert.deepEqual(projectDisabled!.constraints, ["Provider instance is disabled."]);

          const disabledWithoutAdapter = byId.get(disabledWithoutAdapterInstanceId);
          assert.isDefined(disabledWithoutAdapter);
          assert.isFalse(disabledWithoutAdapter!.canRunChildTask);
          assert.isFalse(disabledWithoutAdapter!.canRunCrossProviderChildTask);
          assert.deepEqual(disabledWithoutAdapter!.constraints, [
            "No V2 provider adapter is registered.",
            "Provider instance is disabled.",
          ]);

          const fork = byId.get(forkOnlyInstanceId);
          assert.isDefined(fork);
          assert.isFalse(fork!.canRunChildTask);
          assert.isFalse(fork!.canRunCrossProviderChildTask);
          assert.deepEqual(fork!.constraints, [
            "No V2 provider adapter is registered.",
            "Driver 'forkOnly' is not registered in this build.",
            "Provider instance is disabled.",
          ]);
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              settings: {
                providerInstances: {
                  [ProviderInstanceId.make("pi")]: {
                    driver: ProviderDriverKind.make("pi"),
                    enabled: true,
                  },
                  [ProviderInstanceId.make("acpRegistry")]: {
                    driver: ProviderDriverKind.make("acpRegistry"),
                    enabled: true,
                  },
                  [antigravityInstanceId]: {
                    driver: ProviderDriverKind.make("antigravity"),
                    enabled: true,
                  },
                  [projectDisabledInstanceId]: { driver: ProviderDriverKind.make("codex") },
                },
                projectSettingsOverrides: {
                  [projectId]: {
                    providerInstances: { [projectDisabledInstanceId]: { enabled: false } },
                  },
                },
              },
              wrapProviderRegistry: (real) =>
                ProviderRegistry.ProviderRegistry.of({
                  ...real,
                  getProviders: Effect.sync(() => providers),
                }),
              adapterInstanceIds: [
                codexInstanceId,
                projectDisabledInstanceId,
                ProviderInstanceId.make("claudeAgent"),
                ProviderInstanceId.make("pi"),
                ProviderInstanceId.make("acpRegistry"),
                antigravityInstanceId,
                disabledAntigravityInstanceId,
              ],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  getThreadRecords: () => Effect.succeed(parentProjection([])),
                }),
            }),
          ),
        );
      }),
  );

  describe("listed models", () => {
    const opencodeInstanceId = ProviderInstanceId.make("opencode");
    const model = (slug: string, extra: Partial<ServerProvider["models"][number]> = {}) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
      ...extra,
    });
    const opencodeSlugs = Array.from(
      { length: 12 },
      (_, index) => `oc/m${String(index + 1).padStart(2, "0")}`,
    );
    const catalog: ReadonlyArray<ServerProvider> = [
      {
        ...providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
        }),
        displayName: "Codex",
        models: [
          model("gpt-6", {
            name: "Sol",
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Reasoning",
                  description: "How hard the model thinks.",
                  type: "select",
                  options: [
                    { id: "low", label: "Low", description: "Fast." },
                    { id: "high", label: "High", isDefault: true },
                    { id: "ultrathink", label: "Ultrathink" },
                  ],
                  promptInjectedValues: ["ultrathink"],
                },
                { id: "fastMode", label: "Fast", type: "boolean" },
                {
                  id: "agent",
                  label: "Agent",
                  type: "select",
                  options: [{ id: "build", label: "Build" }],
                  currentValue: "build",
                },
              ],
            },
          }),
          model("gpt-5", { name: "Code Legacy", isLegacy: true }),
          model("gpt-4", { isLegacy: true }),
          model("gpt-3", { name: "GPT-3", isLegacy: true }),
          model("my-alpha", { isCustom: true }),
        ],
      },
      {
        ...providerSnapshot({
          instanceId: opencodeInstanceId,
          driver: ProviderDriverKind.make("opencode"),
        }),
        models: [
          ...opencodeSlugs.map((slug) =>
            model(slug, {
              isLegacy: slug === "oc/m03",
              ...(slug === "oc/m10" ? { aliases: ["oc/m10-previous"] } : {}),
            }),
          ),
          model("oc-custom", { isCustom: true }),
        ],
      },
    ];

    const capabilitiesWith = (search?: string, providers = catalog) =>
      Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.capabilities(scope, search === undefined ? {} : { search });
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            settings: {
              favorites: [
                { provider: codexInstanceId, model: "gpt-4" },
                { provider: opencodeInstanceId, model: "oc/m10-previous" },
              ],
              providerModelPreferences: {
                [opencodeInstanceId]: { hiddenModels: ["oc/m02"], modelOrder: ["oc/m12"] },
              },
            },
            providers,
            adapterInstanceIds: [codexInstanceId, opencodeInstanceId],
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: () =>
                  Effect.succeed(
                    parentProjection([], { instanceId: codexInstanceId, model: "gpt-3" }),
                  ),
              }),
          }),
        ),
      );

    const listing = (capabilities: OrchestratorMcpCapabilitiesResult) =>
      capabilities.providers.map((provider) => ({
        id: provider.providerInstanceId,
        models: provider.models.map((entry) => entry.id),
        omitted: provider.omittedModels ?? 0,
      }));

    it.effect(
      "skips legacy models, lists the first 8 of large catalogs, and keeps pinned models",
      () =>
        Effect.gen(function* () {
          assert.deepEqual(listing(yield* capabilitiesWith()), [
            // gpt-4 is a favorite and gpt-3 is the caller's model; legacy gpt-5 is left out.
            { id: codexInstanceId, models: ["gpt-6", "gpt-4", "gpt-3", "my-alpha"], omitted: 1 },
            {
              id: opencodeInstanceId,
              models: [
                "oc/m12",
                "oc/m01",
                "oc/m04",
                "oc/m05",
                "oc/m06",
                "oc/m07",
                "oc/m08",
                "oc/m09",
                "oc/m10",
                "oc-custom",
              ],
              omitted: 2,
            },
          ]);
        }),
    );

    it.effect("search matches every word and caps each provider's matches", () =>
      Effect.gen(function* () {
        assert.deepEqual(listing(yield* capabilitiesWith("GPT 5")), [
          { id: codexInstanceId, models: ["gpt-5"], omitted: 0 },
          { id: opencodeInstanceId, models: [], omitted: 0 },
        ]);
        const opencode = listing(yield* capabilitiesWith("oc/m"))[1];
        assert.deepEqual(opencode, {
          id: opencodeInstanceId,
          models: ["oc/m12", "oc/m01", "oc/m03", "oc/m04", "oc/m05", "oc/m06", "oc/m07", "oc/m08"],
          omitted: 3,
        });
        // A word naming the provider matches all its models, so legacy ones stay out.
        assert.deepEqual(listing(yield* capabilitiesWith("Codex")), [
          { id: codexInstanceId, models: ["gpt-6", "gpt-4", "gpt-3", "my-alpha"], omitted: 1 },
          { id: opencodeInstanceId, models: [], omitted: 0 },
        ]);
        assert.deepEqual(listing(yield* capabilitiesWith(" ")), listing(yield* capabilitiesWith()));
        for (const search of ["code", "codex code", "  CODE  "]) {
          assert.deepEqual(listing(yield* capabilitiesWith(search))[0], {
            id: codexInstanceId,
            models: ["gpt-5"],
            omitted: 0,
          });
        }
        assert.deepEqual(
          listing(yield* capabilitiesWith("open"))[1],
          listing(yield* capabilitiesWith())[1],
        );
        assert.deepEqual(listing(yield* capabilitiesWith("codex gpt 5"))[0], {
          id: codexInstanceId,
          models: ["gpt-5"],
          omitted: 0,
        });
      }),
    );

    it.effect("search matches accents written precomposed or with combining marks", () =>
      Effect.gen(function* () {
        // The name is decomposed (NFD); searches arrive in either form, or as an unaccented prefix.
        const [codex, opencode] = catalog;
        const providers = [
          { ...codex!, models: [...codex!.models, model("gpt-7", { name: "Cafe\u0301" })] },
          opencode!,
        ];
        for (const search of ["cafe", "caf\u00e9", "CAFE\u0301"]) {
          assert.deepEqual(listing(yield* capabilitiesWith(search, providers))[0], {
            id: codexInstanceId,
            models: ["gpt-7"],
            omitted: 0,
          });
        }
      }),
    );

    it.effect("describes models by id, distinct label, and option values", () =>
      Effect.gen(function* () {
        const codex = (yield* capabilitiesWith()).providers[0];
        assert.deepEqual(codex?.models.slice(0, 4), [
          {
            id: "gpt-6",
            label: "Sol",
            options: [
              { id: "effort", values: ["low", "high"], default: "high" },
              { id: "fastMode", values: [false, true] },
              { id: "agent", values: ["build"], default: "build" },
            ],
          },
          { id: "gpt-4", favorite: true },
          { id: "gpt-3" },
          { id: "my-alpha" },
        ]);
      }),
    );
  });

  it.effect.each(["already advertised", "newly advertised", "still unavailable"] as const)(
    "rechecks a delegated model that is %s",
    (availability) =>
      Effect.gen(function* () {
        const museInstanceId = ProviderInstanceId.make("muse");
        const model = "muse-wonder-1.0";
        const provider = (advertisedModel: string) =>
          providerSnapshot({
            instanceId: museInstanceId,
            driver: ProviderDriverKind.make("muse"),
            model: advertisedModel,
          });
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const refreshedInstances: Array<ProviderInstanceId> = [];
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          childThreadId,
          providerInstanceId: museInstanceId,
          driver: ProviderDriverKind.make("muse"),
          model,
          status: "running",
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const delegation = service.delegateTask(scope, {
            task: "Review the change.",
            target: { providerInstanceId: museInstanceId, model },
            mode: "async",
            clientRequestId: availability,
          });
          if (availability === "still unavailable") {
            const error = yield* delegation.pipe(Effect.flip);
            assert.equal(error.code, "model_unavailable");
            assert.deepEqual(commands, []);
          } else {
            const result = yield* delegation;
            assert.equal(result.model, model);
            assert.equal(commands.length, 1);
            assert.deepEqual((commands[0] as { modelSelection: unknown }).modelSelection, {
              instanceId: museInstanceId,
              model,
            });
          }
          assert.deepEqual(
            refreshedInstances,
            availability === "already advertised" ? [] : [museInstanceId],
          );
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              providers: [
                provider(availability === "already advertised" ? model : "muse-spark-1.3"),
              ],
              wrapProviderRegistry: (real) =>
                ProviderRegistry.ProviderRegistry.of({
                  ...real,
                  refreshInstance: (instanceId) =>
                    Effect.sync(() => {
                      refreshedInstances.push(instanceId);
                      return [
                        provider(availability === "still unavailable" ? "muse-spark-1.3" : model),
                      ];
                    }),
                }),
              adapterInstanceIds: [museInstanceId],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  hasReceipt: () => Effect.succeed(false),
                  getThreadRecords: (threadId) =>
                    Effect.succeed(
                      threadId === parentThreadId
                        ? parentProjection(commands.length > 0 ? [task as never] : [])
                        : {
                            ...childProjection,
                            thread: {
                              ...childProjection.thread,
                              providerInstanceId: museInstanceId,
                              modelSelection: { instanceId: museInstanceId, model },
                            },
                          },
                    ),
                  dispatch: (command) =>
                    Effect.sync(() => {
                      commands.push(command);
                      return {
                        sequence: 1,
                        storedEvents: [subagentUpdatedEvent(1, task)],
                      };
                    }),
                }),
            }),
          ),
        );
      }),
  );

  it.effect("re-probes a signed-out provider before reporting it unable to run a child task", () =>
    Effect.gen(function* () {
      const piInstanceId = ProviderInstanceId.make("pi");
      const pi = providerSnapshot({
        instanceId: piInstanceId,
        driver: ProviderDriverKind.make("pi"),
        model: "pi-model",
      });
      const codex = providerSnapshot({
        instanceId: codexInstanceId,
        driver: ProviderDriverKind.make("codex"),
        model: "gpt-5.4",
      });
      let providers: ReadonlyArray<ServerProvider> = [
        codex,
        { ...pi, status: "warning", auth: { status: "unauthenticated" } },
      ];
      const refreshedInstances: Array<ProviderInstanceId> = [];
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const capabilities = yield* service.capabilities(scope);
        const entry = capabilities.providers.find(
          (provider) => provider.providerInstanceId === piInstanceId,
        );
        assert.equal(entry?.canRunChildTask, true);
        assert.deepEqual(refreshedInstances, [piInstanceId]);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            settings: {
              providerInstances: {
                [piInstanceId]: { driver: ProviderDriverKind.make("pi"), enabled: true },
              },
            },
            wrapProviderRegistry: (real) =>
              ProviderRegistry.ProviderRegistry.of({
                ...real,
                getProviders: Effect.sync(() => providers),
                refreshInstance: (instanceId) =>
                  Effect.sync(() => {
                    refreshedInstances.push(instanceId);
                    providers = [codex, pi];
                    return providers;
                  }),
              }),
            adapterInstanceIds: [codexInstanceId, piInstanceId],
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: () => Effect.succeed(parentProjection([])),
              }),
          }),
        ),
      );
    }),
  );

  // docs/user/multi-repo-projects.md: each repository branches from the thread's base branch.
  it.effect(
    "starts a worktree child of a multi-repository project from the parent task folder's branch",
    () =>
      Effect.gen(function* () {
        // The parent works in its task folder on its own branch; the project folder is not a repository.
        const workspaceRoot = "/work/several-repos";
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          childThreadId,
          providerInstanceId: codexInstanceId,
          model: "gpt-5.4",
          status: "running",
        });
        const notARepository = (cwd: string) =>
          new GitCommandError({
            operation: "GitVcsDriver.resolveCommit",
            command: "git rev-parse --verify HEAD^{commit}",
            cwd,
            detail: "fatal: not a git repository (or any of the parent directories): .git",
          });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service
            .delegateTask(scope, {
              task: "Add a line to a/README.md.",
              isolation: "worktree",
              mode: "async",
              clientRequestId: "worktree-several-repos-parent-branch",
            })
            .pipe(Effect.result);
          assert.isTrue(
            Result.isSuccess(result),
            `worktree isolation was refused: ${Result.isFailure(result) ? result.failure.message : ""}`,
          );
          assert.deepInclude((commands[0] as { workspaceStrategy?: object }).workspaceStrategy, {
            baseRef: "feature/parent",
            repositories: [{ path: `${workspaceRoot}/a` }],
          });
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              providers: [
                providerSnapshot({
                  instanceId: codexInstanceId,
                  driver: ProviderDriverKind.make("codex"),
                  model: "gpt-5.4",
                }),
              ],
              adapterInstanceIds: [codexInstanceId],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  hasReceipt: () => Effect.succeed(false),
                  getThreadRecords: (threadId) =>
                    Effect.succeed(
                      threadId === parentThreadId
                        ? (() => {
                            const parent = parentProjection(
                              commands.length > 0 ? [task as never] : [],
                            );
                            return {
                              ...parent,
                              thread: {
                                ...parent.thread,
                                worktreePath: "/work/task-folders/parent/several-repos",
                                branch: "feature/parent",
                              },
                            };
                          })()
                        : childProjection,
                    ),
                  dispatch: (command) =>
                    Effect.sync(() => {
                      commands.push(command);
                      return {
                        sequence: 1,
                        storedEvents: [subagentUpdatedEvent(1, task)],
                      };
                    }),
                }),
              wrapProjects: (real) =>
                ProjectService.ProjectService.of({
                  ...real,
                  getById: () =>
                    Effect.succeedSome(
                      makeProject({ id: projectId, title: "parent", workspaceRoot }),
                    ),
                }),
              wrapThreadLaunch: (real) =>
                ThreadLaunchService.ThreadLaunchService.of({
                  ...real,
                  isNonGitProject: () => Effect.succeed(true),
                  childWorktreeRepositories: () => Effect.succeed([{ path: `${workspaceRoot}/a` }]),
                }),
              wrapGit: (real) =>
                GitVcsDriver.GitVcsDriver.of({
                  ...real,
                  resolveCommit: ({ cwd }) => Effect.fail(notARepository(cwd)),
                }),
            }),
          ),
        );
      }),
  );

  // docs/user/multi-repo-projects.md: each repository starts from the thread's base branch
  // where it has one, so the child's launch has to carry the parent's branch, not only its commit.
  it.effect(
    "names the parent's branch as a worktree child's base so other repositories can match it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const workspaceRoot = yield* fileSystem.realPath(
            yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-mcp-delegate-base-" }),
          );
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "delegate@example.test"],
            ["config", "user.name", "Delegate"],
            ["commit", "--allow-empty", "-m", "main"],
            ["checkout", "-b", "release"],
            ["commit", "--allow-empty", "-m", "release"],
          ]) {
            yield* git.execute({ operation: "delegate-base-test", cwd: workspaceRoot, args });
          }
          const commands: Array<OrchestrationV2ServerCommand> = [];
          const task = makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            providerInstanceId: codexInstanceId,
            model: "gpt-5.4",
            status: "running",
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            yield* service.delegateTask(scope, {
              task: "Change a and b together.",
              isolation: "worktree",
              mode: "async",
              clientRequestId: "worktree-parent-branch",
            });
            const workspaceStrategy = (commands[0] as { workspaceStrategy?: unknown })
              .workspaceStrategy;
            assert.include(
              JSON.stringify(workspaceStrategy),
              "release",
              "the child's workspace names only the parent's commit, so other repositories fall back to their default branch",
            );
          }).pipe(
            Effect.provide(
              layerOrchestratorMcp({
                providers: [
                  providerSnapshot({
                    instanceId: codexInstanceId,
                    driver: ProviderDriverKind.make("codex"),
                    model: "gpt-5.4",
                  }),
                ],
                adapterInstanceIds: [codexInstanceId],
                wrapThreads: (real) =>
                  ThreadManagementService.ThreadManagementService.of({
                    ...real,
                    hasReceipt: () => Effect.succeed(false),
                    getThreadRecords: (threadId) =>
                      Effect.succeed(
                        threadId === parentThreadId
                          ? (() => {
                              const parent = parentProjection(
                                commands.length > 0 ? [task as never] : [],
                              );
                              return {
                                ...parent,
                                thread: { ...parent.thread, worktreePath: null, branch: "release" },
                              };
                            })()
                          : childProjection,
                      ),
                    dispatch: (command) =>
                      Effect.sync(() => {
                        commands.push(command);
                        return {
                          sequence: 1,
                          storedEvents: [subagentUpdatedEvent(1, task)],
                        };
                      }),
                  }),
                wrapProjects: (real) =>
                  ProjectService.ProjectService.of({
                    ...real,
                    getById: () =>
                      Effect.succeedSome(
                        makeProject({ id: projectId, title: "parent", workspaceRoot }),
                      ),
                  }),
                wrapThreadLaunch: (real) =>
                  ThreadLaunchService.ThreadLaunchService.of({
                    ...real,
                    isNonGitProject: () => Effect.succeed(false),
                  }),
              }),
            ),
          );
        }),
      ),
  );

  it.effect(
    "refuses shared delegation for multi-repository parents before provider resolution without blocking cross-project or remote work",
    () =>
      Effect.gen(function* () {
        const multiRootProjectId = ProjectId.make("project:mcp-multi-root");
        const singleRepoProjectId = ProjectId.make("project:mcp-single-repo");
        const remoteEnvironmentId = EnvironmentId.make("environment:peer-remote");
        const multiRootConfig = {
          version: 1,
          roots: [
            {
              id: WorkspaceRootId.make("root-a"),
              alias: "repo-a",
              sourcePath: "/work/multi-a",
              description: "",
              defaultSelected: true,
              accessIntent: "write" as const,
            },
            {
              id: WorkspaceRootId.make("root-b"),
              alias: "repo-b",
              sourcePath: "/work/multi-b",
              description: "",
              defaultSelected: true,
              accessIntent: "write" as const,
            },
          ],
        };
        const multiRootProject = makeProject({
          id: multiRootProjectId,
          title: "multi",
          workspaceRoot: "/work/multi",
          workspaceConfig: multiRootConfig,
        });
        const singleRepoProject = makeProject({
          id: singleRepoProjectId,
          title: "single",
          workspaceRoot: "/work/single",
        });
        const remoteTaskId = NodeId.make("node:mcp-remote-target-task");
        const localTask = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          childThreadId,
          providerInstanceId: codexInstanceId,
          model: "gpt-5.4",
          status: "running",
        });
        const remoteTask = makeSubagent({
          id: remoteTaskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          providerInstanceId: codexInstanceId,
          model: "gpt-5.4",
          status: "running",
          remoteChild: {
            environmentId: remoteEnvironmentId,
            threadId: ThreadId.make("thread:remote-target-child"),
            label: "Remote",
            runId: RunId.make("run:remote-target-child"),
          },
        });
        const dispatched: Array<OrchestrationV2ServerCommand> = [];
        const remoteTargets: Array<NonNullable<OrchestratorMcpDelegateTaskInput["target"]>> = [];
        let providerReads = 0;
        let gitCalls = 0;
        let threadLaunchReads = 0;
        let remoteDelegations = 0;
        const remoteOnlyModel = "gpt-remote-only";
        let threadOverride: Partial<OrchestrationV2ThreadProjection["thread"]> = {};
        const makeParentProjection = () => {
          const base = parentProjection([localTask, remoteTask]);
          return {
            ...base,
            thread: {
              ...base.thread,
              projectId: multiRootProjectId,
              ...threadOverride,
            },
          };
        };
        const layer = layerOrchestratorMcp({
          providers: [
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ],
          adapterInstanceIds: [codexInstanceId],
          peerModelCatalog: {
            localCatalog: Effect.succeed({
              environmentId: defaultEnvDescriptor.environmentId,
              environmentLabel: defaultEnvDescriptor.label,
              fetchedAt: "2026-12-29T00:00:00.000Z",
              providers: [],
            }),
            listPeerCatalogs: () =>
              Effect.succeed({
                environments: [
                  {
                    environmentId: remoteEnvironmentId,
                    label: "Remote",
                    status: "reachable" as const,
                    access: "full-access" as const,
                    fetchedAt: "2026-12-29T00:00:00.000Z",
                    partial: false,
                    providers: [
                      {
                        providerInstanceId: codexInstanceId,
                        driverKind: ProviderDriverKind.make("codex"),
                        displayName: "Remote Codex",
                        canRunChildTask: true,
                        quotaStatus: "available" as const,
                        unavailableReasons: [],
                        models: [
                          {
                            slug: remoteOnlyModel,
                            name: "Remote Only",
                            quotaStatus: "available" as const,
                          },
                        ],
                      },
                    ],
                  },
                ],
              }),
            evict: () => Effect.void,
            start: Effect.void,
          },
          wrapPeerLinks: (real) =>
            PeerLinks.PeerLinks.of({
              ...real,
              names: Effect.succeed([{ environmentId: remoteEnvironmentId, label: "Remote" }]),
            }),
          wrapProviderRegistry: (real) =>
            ProviderRegistry.ProviderRegistry.of({
              ...real,
              getProviders: Effect.sync(() => {
                providerReads += 1;
              }).pipe(Effect.andThen(real.getProviders)),
            }),
          wrapGit: (real) =>
            GitVcsDriver.GitVcsDriver.of({
              ...real,
              resolveCommit: (input) =>
                Effect.sync(() => {
                  gitCalls += 1;
                }).pipe(Effect.andThen(real.resolveCommit(input))),
              execute: (input) =>
                Effect.sync(() => {
                  gitCalls += 1;
                }).pipe(Effect.andThen(real.execute(input))),
            }),
          wrapThreadLaunch: (real) =>
            ThreadLaunchService.ThreadLaunchService.of({
              ...real,
              isNonGitProject: (id) =>
                Effect.sync(() => {
                  threadLaunchReads += 1;
                }).pipe(Effect.andThen(real.isNonGitProject(id))),
            }),
          wrapProjects: (real) =>
            ProjectService.ProjectService.of({
              ...real,
              getById: (id) =>
                Effect.succeedSome(
                  id === singleRepoProjectId ? singleRepoProject : multiRootProject,
                ),
            }),
          wrapThreads: (real) =>
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              hasReceipt: () => Effect.succeed(false),
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              assertProviderInstanceEnabled: () => Effect.void,
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId ? makeParentProjection() : childProjection,
                ),
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command);
                  return {
                    sequence: 1,
                    storedEvents: [subagentUpdatedEvent(1, localTask)],
                  };
                }),
            }),
          wrapRemoteDelegation: (real) =>
            RemoteDelegation.RemoteDelegation.of({
              ...real,
              delegate: (_scope, delegateInput) =>
                Effect.sync(() => {
                  remoteDelegations += 1;
                  if (delegateInput.target !== undefined) remoteTargets.push(delegateInput.target);
                  return { taskId: remoteTaskId, initialRunStatus: "running" as const };
                }),
            }),
        });
        const runDelegate = (input: OrchestratorMcpDelegateTaskInput) =>
          Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            return yield* service.delegateTask(scope, input).pipe(Effect.result);
          }).pipe(Effect.provide(layer));
        const multiRepoMessage =
          "Delegate multi-repository work with worktree isolation so the child receives a complete independent repository group.";

        threadOverride = { workspaceConfiguration: multiRootConfig };
        const shared = yield* runDelegate({
          task: "Inspect both repositories.",
          isolation: "shared",
          mode: "async",
          clientRequestId: "multi-shared-thread-config",
        });
        assert.isTrue(Result.isFailure(shared));
        if (Result.isFailure(shared)) {
          assert.equal(shared.failure.code, "invalid_request");
          assert.equal(shared.failure.message, multiRepoMessage);
        }
        assert.equal(providerReads, 0);
        assert.equal(gitCalls, 0);
        assert.equal(threadLaunchReads, 0);

        threadOverride = {};
        const omitted = yield* runDelegate({
          task: "Inspect both repositories.",
          mode: "async",
          clientRequestId: "multi-omitted-project-config",
        });
        assert.isTrue(Result.isFailure(omitted));
        if (Result.isFailure(omitted)) {
          assert.equal(omitted.failure.code, "invalid_request");
          assert.equal(omitted.failure.message, multiRepoMessage);
        }
        assert.equal(providerReads, 0);
        assert.equal(gitCalls, 0);
        assert.equal(threadLaunchReads, 0);

        threadOverride = { workspaceConfiguration: multiRootConfig };
        const crossProject = yield* runDelegate({
          task: "Inspect the single repository.",
          target: { projectId: singleRepoProjectId },
          isolation: "shared",
          mode: "async",
          clientRequestId: "cross-project-single-repo",
        });
        assert.isTrue(Result.isSuccess(crossProject));
        const crossCommand = dispatched.find(
          (command) => command.type === "delegated_task.request",
        ) as Extract<OrchestrationV2ServerCommand, { type: "delegated_task.request" }> | undefined;
        assert.equal(crossCommand?.projectId, singleRepoProjectId);
        assert.deepEqual(crossCommand?.workspaceStrategy, { type: "root" });

        const remote = yield* runDelegate({
          task: "Inspect the remote repository.",
          target: {
            environmentId: remoteEnvironmentId,
            providerInstanceId: codexInstanceId,
            model: "gpt-5.4",
          },
          isolation: "shared",
          workspaceContextMode: "remote-repo-only",
          mode: "async",
          clientRequestId: "explicit-remote-multi-repo",
        });
        assert.isTrue(Result.isSuccess(remote));
        assert.equal(remoteDelegations, 1);

        threadOverride = { workspaceConfiguration: multiRootConfig };
        const autoRouted = yield* runDelegate({
          task: "Inspect the remote repository.",
          target: { model: remoteOnlyModel },
          workspaceContextMode: "remote-repo-only",
          mode: "async",
          clientRequestId: "linked-auto-route-multi-repo",
        });
        assert.isTrue(Result.isSuccess(autoRouted));
        assert.equal(remoteDelegations, 2);
        assert.equal(remoteTargets.at(-1)?.environmentId, remoteEnvironmentId);
        assert.equal(remoteTargets.at(-1)?.model, remoteOnlyModel);

        threadOverride = { workspaceConfiguration: multiRootConfig };
        const dispatchedBeforeLocalShared = dispatched.length;
        const localShared = yield* runDelegate({
          task: "Inspect both repositories in place.",
          target: { model: "gpt-5.4" },
          isolation: "shared",
          mode: "async",
          clientRequestId: "linked-local-model-shared-multi-repo",
        });
        assert.isTrue(Result.isFailure(localShared));
        if (Result.isFailure(localShared)) {
          assert.equal(localShared.failure.code, "invalid_request");
          assert.equal(localShared.failure.message, multiRepoMessage);
        }
        assert.equal(dispatched.length, dispatchedBeforeLocalShared);
        assert.equal(gitCalls, 0);
        assert.equal(threadLaunchReads, 0);
      }),
  );

  it.effect(
    "refuses to pin or fall back locally for a shared multi-repository delegation when its remote target is unavailable",
    () =>
      Effect.gen(function* () {
        const multiRootProjectId = ProjectId.make("project:mcp-multi-root-fallback");
        const remoteEnvironmentId = EnvironmentId.make("environment:mcp-remote-fallback");
        const remoteInstanceId = ProviderInstanceId.make("codex-remote-fallback");
        const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
        const remoteTaskId = NodeId.make("node:mcp-remote-fallback-task");
        const multiRootConfig = {
          version: 1,
          roots: [
            {
              id: WorkspaceRootId.make("root-a"),
              alias: "repo-a",
              sourcePath: "/work/multi-a",
              description: "",
              defaultSelected: true,
              accessIntent: "write" as const,
            },
            {
              id: WorkspaceRootId.make("root-b"),
              alias: "repo-b",
              sourcePath: "/work/multi-b",
              description: "",
              defaultSelected: true,
              accessIntent: "write" as const,
            },
          ],
        };
        const multiRootProject = makeProject({
          id: multiRootProjectId,
          title: "multi",
          workspaceRoot: "/work/multi",
          workspaceConfig: multiRootConfig,
        });
        const remoteTask = makeSubagent({
          id: remoteTaskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          providerInstanceId: remoteInstanceId,
          model: "gpt-remote",
          status: "running",
          remoteChild: {
            environmentId: remoteEnvironmentId,
            threadId: ThreadId.make("thread:remote-fallback-child"),
            label: "Remote",
            runId: RunId.make("run:remote-fallback-child"),
          },
        });
        const localCommands: Array<OrchestrationV2ServerCommand> = [];
        const remoteTargets: Array<NonNullable<OrchestratorMcpDelegateTaskInput["target"]>> = [];
        const decisions = new Map<string, PeerRouteDecisionStore.PeerRouteDecision>();
        const pinnedDecisions: Array<PeerRouteDecisionStore.PeerRouteDecision> = [];
        let remoteUnavailable = true;
        const makeParentProjection = () => {
          const base = parentProjection([remoteTask]);
          return {
            ...base,
            thread: {
              ...base.thread,
              projectId: multiRootProjectId,
              workspaceConfiguration: multiRootConfig,
            },
          };
        };
        const layer = layerOrchestratorMcp({
          settings: {
            virtualModels: {
              "backup-vm": {
                name: "Backup VM",
                binding: { instanceId: claudeInstanceId, model: "claude-opus-4-6" },
              },
            },
            peerProviderPolicies: {
              [peerProviderPolicyKey(remoteEnvironmentId, remoteInstanceId)]: {
                mode: "virtual-model-fallback",
                virtualModelId: "backup-vm",
              },
            },
          },
          providers: [
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            providerSnapshot({
              instanceId: claudeInstanceId,
              driver: ProviderDriverKind.make("claudeAgent"),
              model: "claude-opus-4-6",
            }),
          ],
          adapterInstanceIds: [codexInstanceId, claudeInstanceId],
          peerRouteDecisions: {
            withKeyLock: (_key, effect) => effect,
            get: (key) => Effect.succeed(decisions.get(key)),
            pin: (key, decision) =>
              Effect.sync(() => {
                decisions.set(key, decision);
                pinnedDecisions.push(decision);
              }),
            clear: (key) =>
              Effect.sync(() => {
                decisions.delete(key);
              }),
          },
          wrapProjects: (real) =>
            ProjectService.ProjectService.of({
              ...real,
              getById: () => Effect.succeedSome(multiRootProject),
            }),
          wrapThreads: (real) =>
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              hasReceipt: () => Effect.succeed(false),
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              assertProviderInstanceEnabled: () => Effect.void,
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId ? makeParentProjection() : childProjection,
                ),
              dispatch: (command) =>
                Effect.sync(() => {
                  localCommands.push(command);
                  return {
                    sequence: 1,
                    storedEvents: [subagentUpdatedEvent(1, remoteTask)],
                  };
                }),
            }),
          wrapRemoteDelegation: (real) =>
            RemoteDelegation.RemoteDelegation.of({
              ...real,
              delegate: (_scope, delegateInput) => {
                if (remoteUnavailable) {
                  return Effect.fail(
                    new PeerMcpClient.PeerTransportFailure({
                      code: "orchestration_error",
                      message: "Remote unreachable",
                      loss: {
                        kind: "unreachable",
                        label: "Remote",
                        urls: ["https://remote.example"],
                      },
                    }),
                  );
                }
                return Effect.sync(() => {
                  if (delegateInput.target !== undefined) remoteTargets.push(delegateInput.target);
                  return { taskId: remoteTaskId, initialRunStatus: "running" as const };
                });
              },
            }),
        });
        const request = {
          task: "Inspect the remote repository.",
          target: {
            environmentId: remoteEnvironmentId,
            providerInstanceId: remoteInstanceId,
            model: "gpt-remote",
          },
          isolation: "shared" as const,
          workspaceContextMode: "remote-repo-only" as const,
          mode: "async" as const,
          clientRequestId: "multi-shared-remote-fallback",
        };
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const failed = yield* service.delegateTask(scope, request).pipe(Effect.result);
          assert.isTrue(Result.isFailure(failed));
          if (Result.isFailure(failed)) {
            assert.equal(failed.failure.code, "orchestration_error");
            assert.include(failed.failure.message, "Remote unreachable");
          }
          assert.equal(localCommands.length, 0);
          assert.isFalse(pinnedDecisions.some((decision) => decision.kind === "local"));
          assert.isFalse(
            Array.from(decisions.values()).some((decision) => decision.kind === "local"),
          );

          remoteUnavailable = false;
          const retried = yield* service.delegateTask(scope, request).pipe(Effect.result);
          assert.isTrue(Result.isSuccess(retried));
          if (Result.isSuccess(retried)) {
            assert.equal(retried.success.taskId, remoteTaskId);
          }
          assert.equal(localCommands.length, 0);
          assert.equal(remoteTargets.at(-1)?.environmentId, remoteEnvironmentId);
          assert.equal(remoteTargets.at(-1)?.model, "gpt-remote");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("driver-only delegation skips an instance the project turned off", () =>
    Effect.gen(function* () {
      const altInstanceId = ProviderInstanceId.make("codex-alt");
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const task = makeSubagent({
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        providerInstanceId: altInstanceId,
        childThreadId,
        prompt: "Summarize the diff.",
        model: "gpt-5.4",
        status: "running",
      });
      let delegated = false;

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.delegateTask(scope, {
          task: "Summarize the diff.",
          target: { driverKind: ProviderDriverKind.make("codex") },
          mode: "async",
          clientRequestId: "delegate-driver-skip-disabled-1",
        });
        assert.equal(result.status, "running");
        const commands = yield* Ref.get(dispatched);
        assert.equal(commands.length, 1);
        const request = commands[0] as {
          modelSelection: { instanceId: string; model: string };
        };
        assert.equal(request.modelSelection.instanceId, altInstanceId);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            providers: [
              providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
              providerSnapshot({
                instanceId: altInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
            ],
            adapterInstanceIds: [codexInstanceId, altInstanceId],
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                hasReceipt: () => Effect.succeed(false),
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId
                      ? parentProjection(delegated ? [task as never] : [])
                      : childProjection,
                  ),
                isProviderInstanceEnabledForProject: ({ instanceId }) =>
                  Effect.succeed(instanceId !== codexInstanceId),
                assertProviderInstanceEnabled: ({ projectId, instanceId }) =>
                  instanceId === codexInstanceId
                    ? Effect.fail(
                        new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                          projectId,
                          instanceId,
                        }),
                      )
                    : Effect.void,
                dispatch: (command) =>
                  Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        delegated = true;
                      }),
                    ),
                    Effect.as({
                      sequence: 1,
                      storedEvents: [subagentUpdatedEvent(1, task)],
                    }),
                  ),
              }),
          }),
        ),
      );
    }),
  );

  it.effect(
    "excludes zero-quota providers and models from capabilities and refuses delegating to them while allowing non-zero and unknown quotas",
    () =>
      Effect.gen(function* () {
        const catpawId = ProviderInstanceId.make("claudeAgent_catpaw");
        const claudeBackupId = ProviderInstanceId.make("claudeAgent_backup");
        const antigravityId = ProviderInstanceId.make("antigravity");
        const unknownId = ProviderInstanceId.make("codex-unknown");
        const checkedAt = "2026-01-01T00:00:00.000Z";
        const futureReset = "2099-01-01T00:00:00.000Z";
        const refreshedInstances: Array<ProviderInstanceId> = [];
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          providerInstanceId: claudeBackupId,
          childThreadId,
          prompt: "Check logs.",
          model: "claude-sonnet",
          status: "running",
        });
        let delegated = false;

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const caps = yield* service.capabilities(scope);
          const capOf = (id: ProviderInstanceId) =>
            caps.providers.find((entry) => entry.providerInstanceId === id);

          assert.equal(capOf(catpawId)?.canRunChildTask, false);
          assert.isTrue(capOf(catpawId)?.constraints.some((text) => text.includes("0%")) === true);
          assert.isUndefined(
            caps.profiles?.find((profile) => profile.providerInstanceId === catpawId),
          );
          assert.equal(capOf(claudeBackupId)?.canRunChildTask, true);
          assert.equal(capOf(unknownId)?.canRunChildTask, true);
          assert.isDefined(
            caps.profiles?.find((profile) => profile.providerInstanceId === claudeBackupId),
          );
          assert.equal(capOf(antigravityId)?.canRunChildTask, true);
          assert.deepEqual(
            capOf(antigravityId)?.models.map((model) => model.id),
            ["claude-opus-5-5"],
          );

          const httpError = yield* Effect.flip(
            service.delegateTask(scope, {
              task: "Check logs.",
              target: { providerInstanceId: catpawId, model: "claude-sonnet" },
              mode: "async",
              clientRequestId: "delegate-quota-http-zero",
            }),
          );
          assert.equal(httpError.code, "provider_unavailable");
          assert.include(httpError.message, "0%");
          assert.deepEqual(refreshedInstances, []);

          const nativeError = yield* Effect.flip(
            service.delegateTask(scope, {
              task: "Check logs.",
              target: { providerInstanceId: antigravityId, model: "gemini-4-neon" },
              mode: "async",
              clientRequestId: "delegate-quota-native-zero",
            }),
          );
          assert.equal(nativeError.code, "provider_unavailable");
          assert.include(nativeError.message, "0%");

          const ok = yield* service.delegateTask(scope, {
            task: "Check logs.",
            target: { driverKind: ProviderDriverKind.make("claudeAgent") },
            mode: "async",
            clientRequestId: "delegate-quota-driver-skip",
          });
          assert.equal(ok.status, "running");
          const commands = yield* Ref.get(dispatched);
          assert.equal(commands.length, 1);
          const request = commands[0] as { modelSelection: { instanceId: string } };
          assert.equal(request.modelSelection.instanceId, claudeBackupId);
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              settings: {
                providerInstances: {
                  [catpawId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
                  [claudeBackupId]: {
                    driver: ProviderDriverKind.make("claudeAgent"),
                    enabled: true,
                  },
                  [antigravityId]: {
                    driver: ProviderDriverKind.make("antigravity"),
                    enabled: true,
                  },
                  [unknownId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
                },
                delegationProfiles: [
                  {
                    id: "zero-profile",
                    name: "Zero Profile",
                    modelSelection: { instanceId: catpawId, model: "claude-sonnet" },
                  },
                  {
                    id: "healthy-profile",
                    name: "Healthy Profile",
                    modelSelection: { instanceId: claudeBackupId, model: "claude-sonnet" },
                  },
                ],
              },
              providers: [
                providerSnapshot({
                  instanceId: codexInstanceId,
                  driver: ProviderDriverKind.make("codex"),
                  model: "gpt-5.4",
                }),
                providerSnapshot({
                  instanceId: catpawId,
                  driver: ProviderDriverKind.make("claudeAgent"),
                  model: "claude-sonnet",
                }),
                {
                  ...providerSnapshot({
                    instanceId: claudeBackupId,
                    driver: ProviderDriverKind.make("claudeAgent"),
                    model: "claude-sonnet",
                  }),
                  usageLimits: {
                    checkedAt,
                    windows: [
                      {
                        id: "five_hour",
                        kind: "session",
                        label: "5-hour",
                        usedPercent: 40,
                        resetsAt: futureReset,
                      },
                    ],
                  },
                },
                {
                  ...providerSnapshot({
                    instanceId: antigravityId,
                    driver: ProviderDriverKind.make("antigravity"),
                    model: "gemini-4-neon",
                  }),
                  models: [
                    {
                      slug: "gemini-4-neon",
                      name: "Gemini 4 Neon",
                      isCustom: false,
                      capabilities: null,
                    },
                    {
                      slug: "claude-opus-5-5",
                      name: "Claude Opus 5.5",
                      isCustom: false,
                      capabilities: null,
                    },
                  ],
                  usageLimits: {
                    checkedAt,
                    windows: [
                      {
                        id: "gemini-5h",
                        kind: "session",
                        label: "Gemini · 5-hour",
                        usedPercent: 100,
                        resetsAt: futureReset,
                      },
                      {
                        id: "3p-5h",
                        kind: "session",
                        label: "Claude and GPT · 5-hour",
                        usedPercent: 20,
                        resetsAt: futureReset,
                      },
                    ],
                  },
                },
                providerSnapshot({
                  instanceId: unknownId,
                  driver: ProviderDriverKind.make("codex"),
                  model: "gpt-5.4",
                }),
              ],
              usageLimitSources: [
                {
                  id: UsageLimitSourceId.make("meituan-oidc"),
                  kind: "http",
                  label: "Meituan OIDC",
                  checkedAt,
                  accounts: [],
                  quotaAccounts: [
                    {
                      id: "catpaw-personal",
                      label: "CatPaw Console",
                      providerInstanceId: catpawId,
                      windows: [
                        {
                          id: "catpaw_daily",
                          kind: "other",
                          label: "Daily",
                          usedPercent: 100,
                          resetsAt: futureReset,
                        },
                      ],
                    },
                  ],
                },
              ],
              wrapProviderRegistry: (real) =>
                ProviderRegistry.ProviderRegistry.of({
                  ...real,
                  refreshInstance: (instanceId) =>
                    Effect.sync(() => {
                      refreshedInstances.push(instanceId);
                    }).pipe(Effect.andThen(real.getProviders)),
                }),
              adapterInstanceIds: [
                codexInstanceId,
                catpawId,
                claudeBackupId,
                antigravityId,
                unknownId,
              ],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  hasReceipt: () => Effect.succeed(false),
                  isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                  assertProviderInstanceEnabled: () => Effect.void,
                  getThreadRecords: (threadId) =>
                    Effect.succeed(
                      threadId === parentThreadId
                        ? parentProjection(delegated ? [task as never] : [])
                        : childProjection,
                    ),
                  dispatch: (command) =>
                    Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                      Effect.andThen(
                        Effect.sync(() => {
                          delegated = true;
                        }),
                      ),
                      Effect.as({
                        sequence: 1,
                        storedEvents: [subagentUpdatedEvent(1, task)],
                      }),
                    ),
                }),
            }),
          ),
        );
      }),
  );

  it.effect(
    "keeps OpenCode available when only go_* quota is 0%, skips model-pool-exhausted instances on driverKind, rechecks quota before dispatch, and gates subagent/workflow t3_thread_send",
    () =>
      Effect.gen(function* () {
        const openCodeId = ProviderInstanceId.make("opencode");
        const claudeAId = ProviderInstanceId.make("claudeA");
        const claudeBId = ProviderInstanceId.make("claudeB");
        const checkedAt = "2026-01-01T00:00:00.000Z";
        const futureReset = "2099-01-01T00:00:00.000Z";
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const sentCalls = yield* Ref.make<number>(0);
        const quotaRef = yield* Ref.make<UsageLimitSourceSnapshots>([]);

        const claudeAProvider: ServerProvider = {
          ...providerSnapshot({
            instanceId: claudeAId,
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-opus-4-6",
          }),
          models: [
            {
              slug: "claude-opus-4-6",
              name: "Claude Opus 4.6",
              isCustom: false,
              capabilities: null,
            },
            {
              slug: "claude-sonnet-4-6",
              name: "Claude Sonnet 4.6",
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
                usedPercent: 20,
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
        const claudeBProvider: ServerProvider = {
          ...providerSnapshot({
            instanceId: claudeBId,
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-opus-4-6",
          }),
          models: claudeAProvider.models,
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
        const openCodeProvider: ServerProvider = {
          ...providerSnapshot({
            instanceId: openCodeId,
            driver: ProviderDriverKind.make("opencode"),
            model: "opencode-go/big-pickle",
          }),
          models: [
            {
              slug: "opencode-go/big-pickle",
              name: "Go Big Pickle",
              isCustom: false,
              capabilities: null,
            },
            {
              slug: "anthropic/claude-sonnet-4-6",
              name: "Claude Sonnet",
              isCustom: false,
              capabilities: null,
            },
          ],
          usageLimits: {
            checkedAt,
            windows: [
              {
                id: "go_weekly",
                kind: "weekly",
                label: "Go weekly",
                usedPercent: 100,
                resetsAt: futureReset,
              },
            ],
          },
        };

        const claudeParentRun = makeRun({
          id: parentRunId,
          threadId: parentThreadId,
          rootNodeId: parentNodeId,
          providerInstanceId: claudeAId,
          modelSelection: { instanceId: claudeAId, model: "claude-opus-4-6" },
        });
        const claudeParentScope: McpInvocationScope = {
          ...scope,
          thread: {
            ...scope.thread!,
            providerInstanceId: claudeAId,
          },
        };
        const taskOnB = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          providerInstanceId: claudeBId,
          childThreadId,
          prompt: "Check.",
          model: "claude-opus-4-6",
          status: "running",
        });
        const subagentThreadId = ThreadId.make("thread:subagent-zero");
        const remoteWorkflowThreadId = ThreadId.make("thread:remote-workflow-zero");
        const activeSubagentRunId = RunId.make("run:subagent-active");
        const activeAttemptId = "attempt:subagent-active" as never;
        let delegated = false;
        let triggerRaceExhaustion = false;
        const acceptedSendIds = new Set<string>();

        const makeTestLayer = () =>
          layerOrchestratorMcp({
            settings: {
              providerInstances: {
                [claudeAId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
                [claudeBId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
                [openCodeId]: { driver: ProviderDriverKind.make("opencode"), enabled: true },
              },
            },
            providers: [claudeAProvider, claudeBProvider, openCodeProvider],
            adapterInstanceIds: [claudeAId, claudeBId, openCodeId],
            wrapProjects: (real) =>
              ProjectService.ProjectService.of({
                ...real,
                getById: () =>
                  Effect.succeedSome(
                    makeProject({ id: projectId, title: "parent", workspaceRoot: "/work/repo" }),
                  ),
              }),
            wrapThreadLaunch: (real) =>
              ThreadLaunchService.ThreadLaunchService.of({
                ...real,
                isNonGitProject: () => Effect.succeed(false),
              }),
            wrapGit: (real) =>
              GitVcsDriver.GitVcsDriver.of({
                ...real,
                resolveCommit: () =>
                  Effect.gen(function* () {
                    if (triggerRaceExhaustion) {
                      yield* Ref.set(quotaRef, [
                        {
                          id: UsageLimitSourceId.make("race-http"),
                          kind: "http",
                          label: "Race Quota",
                          checkedAt,
                          accounts: [],
                          quotaAccounts: [
                            {
                              id: "race-b",
                              label: "Race B",
                              providerInstanceId: claudeBId,
                              windows: [
                                {
                                  id: "daily",
                                  kind: "other",
                                  label: "Daily",
                                  usedPercent: 100,
                                  resetsAt: futureReset,
                                },
                              ],
                            },
                          ],
                        },
                      ]);
                    }
                    return { commitSha: "abc1234" };
                  }),
              }),
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                hasReceipt: (commandId) => Effect.succeed(acceptedSendIds.has(commandId)),
                isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                assertProviderInstanceEnabled: () => Effect.void,
                getThreadShell: (id) => {
                  if (id === parentThreadId) {
                    return Effect.succeed({
                      ...liveThreadShell(parentThreadId),
                      projectId,
                      providerInstanceId: claudeAId,
                      modelSelection: { instanceId: claudeAId, model: "claude-opus-4-6" },
                    });
                  }
                  if (id === subagentThreadId) {
                    return Effect.succeed({
                      ...liveThreadShell(subagentThreadId),
                      projectId,
                      providerInstanceId: claudeAId,
                      modelSelection: { instanceId: claudeAId, model: "claude-opus-4-6" },
                      lineage: {
                        rootThreadId: parentThreadId,
                        parentThreadId,
                        relationshipToParent: "subagent" as const,
                      },
                    });
                  }
                  if (id === remoteWorkflowThreadId) {
                    return Effect.succeed({
                      ...liveThreadShell(remoteWorkflowThreadId),
                      projectId,
                      providerInstanceId: claudeAId,
                      modelSelection: { instanceId: claudeAId, model: "claude-opus-4-6" },
                      workflowRun: {
                        environmentId: EnvironmentId.make("env:caller"),
                        runId: "run-1",
                        workflow: "patrol",
                        step: "triage",
                      },
                    });
                  }
                  return Effect.succeed(null);
                },
                getProjectThreadRecords: ({ threadId }) => {
                  if (threadId === subagentThreadId) {
                    return Effect.succeed({
                      ...idleThreadProjection({
                        ...liveThreadShell(subagentThreadId),
                        projectId,
                        providerInstanceId: claudeAId,
                        modelSelection: { instanceId: claudeAId, model: "claude-opus-4-6" },
                        lineage: {
                          rootThreadId: parentThreadId,
                          parentThreadId,
                          relationshipToParent: "subagent" as const,
                        },
                      }),
                      runs: [
                        makeRun({
                          id: activeSubagentRunId,
                          threadId: subagentThreadId,
                          providerInstanceId: claudeAId,
                          modelSelection: { instanceId: claudeAId, model: "claude-opus-4-6" },
                          status: "running",
                          activeAttemptId,
                        }),
                      ],
                      providerTurns: [
                        {
                          id: ProviderTurnId.make("pt:subagent-active"),
                          threadId: subagentThreadId,
                          runId: activeSubagentRunId,
                          runAttemptId: activeAttemptId,
                          providerThreadId: ProviderThreadId.make("p:subagent"),
                          providerInstanceId: claudeAId,
                          nativeTurnId: "native:1",
                          status: "running",
                          startedAt: EPOCH,
                          completedAt: null,
                          updatedAt: EPOCH,
                        },
                      ],
                    } as never);
                  }
                  if (threadId === remoteWorkflowThreadId) {
                    return Effect.succeed(
                      idleThreadProjection({
                        ...liveThreadShell(remoteWorkflowThreadId),
                        projectId,
                        providerInstanceId: claudeAId,
                        modelSelection: { instanceId: claudeAId, model: "claude-opus-4-6" },
                        workflowRun: {
                          environmentId: EnvironmentId.make("env:caller"),
                          runId: "run-1",
                          workflow: "patrol",
                          step: "triage",
                        },
                      }) as never,
                    );
                  }
                  return Effect.succeed(childProjection as never);
                },
                getThreadRecords: (threadId) => {
                  if (threadId === parentThreadId) {
                    const base = parentProjection(delegated ? [taskOnB as never] : []);
                    return Effect.succeed({
                      ...base,
                      thread: {
                        ...base.thread,
                        providerInstanceId: claudeAId,
                        modelSelection: { instanceId: claudeAId, model: "claude-opus-4-6" },
                      },
                      runs: [claudeParentRun],
                    } as never);
                  }
                  if (threadId === subagentThreadId) {
                    return Effect.succeed({
                      ...idleThreadProjection({
                        ...liveThreadShell(subagentThreadId),
                        projectId,
                        providerInstanceId: claudeAId,
                        modelSelection: { instanceId: claudeAId, model: "claude-opus-4-6" },
                        lineage: {
                          rootThreadId: parentThreadId,
                          parentThreadId,
                          relationshipToParent: "subagent" as const,
                        },
                      }),
                      runs: [
                        makeRun({
                          id: activeSubagentRunId,
                          threadId: subagentThreadId,
                          providerInstanceId: claudeAId,
                          modelSelection: { instanceId: claudeAId, model: "claude-opus-4-6" },
                          status: "running",
                          activeAttemptId,
                        }),
                      ],
                      providerTurns: [
                        {
                          id: ProviderTurnId.make("pt:subagent-active"),
                          threadId: subagentThreadId,
                          runId: activeSubagentRunId,
                          runAttemptId: activeAttemptId,
                          providerThreadId: ProviderThreadId.make("p:subagent"),
                          providerInstanceId: claudeAId,
                          nativeTurnId: "native:1",
                          status: "running",
                          startedAt: EPOCH,
                          completedAt: null,
                          updatedAt: EPOCH,
                        },
                      ],
                    } as never);
                  }
                  if (threadId === remoteWorkflowThreadId) {
                    return Effect.succeed(
                      idleThreadProjection({
                        ...liveThreadShell(remoteWorkflowThreadId),
                        projectId,
                        providerInstanceId: claudeAId,
                        modelSelection: { instanceId: claudeAId, model: "claude-opus-4-6" },
                        workflowRun: {
                          environmentId: EnvironmentId.make("env:caller"),
                          runId: "run-1",
                          workflow: "patrol",
                          step: "triage",
                        },
                      }) as never,
                    );
                  }
                  return Effect.succeed(childProjection as never);
                },
                sendToThread: (sendInput) =>
                  Ref.update(sentCalls, (n) => n + 1).pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        acceptedSendIds.add(sendInput.commandId);
                      }),
                    ),
                    Effect.as({
                      threadId: sendInput.threadId,
                      message: {
                        id: sendInput.messageId,
                        text: sendInput.text,
                        runId: null,
                      },
                      run: makeRun({
                        id: RunId.make("run:sent-ok"),
                        threadId: sendInput.threadId,
                        providerInstanceId: claudeAId,
                        modelSelection: { instanceId: claudeAId, model: "claude-opus-4-6" },
                      }),
                      turnItem: null,
                      delivery:
                        sendInput.mode === "steer" || sendInput.mode === "auto"
                          ? ("steered" as const)
                          : ("queued" as const),
                      dispatch: { sequence: 1, storedEvents: [] },
                    } as never),
                  ),
                dispatch: (command) =>
                  Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        delegated = true;
                      }),
                    ),
                    Effect.as({
                      sequence: 1,
                      storedEvents: [subagentUpdatedEvent(1, taskOnB)],
                    }),
                  ),
              }),
          }).pipe(
            Layer.provide(
              Layer.succeed(
                UsageLimitSources.UsageLimitSources,
                UsageLimitSources.UsageLimitSources.of({
                  current: Ref.get(quotaRef),
                  streamChanges: Stream.empty,
                  refresh: Effect.void,
                  refreshSource: () => Effect.void,
                  consumeResetCredit: () => Effect.succeed({ outcome: "nothingToReset" }),
                }),
              ),
            ),
          );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;

          // Finding #5: OpenCode with go_weekly at 100% stays usable for non-go models.
          const caps = yield* service.capabilities(claudeParentScope);
          const openCodeCap = caps.providers.find(
            (entry) => entry.providerInstanceId === openCodeId,
          );
          assert.equal(openCodeCap?.canRunChildTask, true);
          assert.deepEqual(
            openCodeCap?.models.map((model) => model.id),
            ["anthropic/claude-sonnet-4-6"],
          );

          // Finding #6: driverKind skips parent claudeA whose inherited Opus pool is 0% and picks claudeB.
          const ok = yield* service.delegateTask(claudeParentScope, {
            task: "Check.",
            target: { driverKind: ProviderDriverKind.make("claudeAgent") },
            mode: "async",
            clientRequestId: "delegate-skip-opus-pool",
          });
          assert.equal(ok.status, "running");
          const commands = yield* Ref.get(dispatched);
          assert.equal(
            (commands[0] as { modelSelection: { instanceId: string } }).modelSelection.instanceId,
            claudeBId,
          );

          // Finding #10: if quota drops to 0% during worktree prep, pre-dispatch recheck refuses it.
          triggerRaceExhaustion = true;
          const raceError = yield* Effect.flip(
            service.delegateTask(claudeParentScope, {
              task: "Race worktree.",
              target: { providerInstanceId: claudeBId, model: "claude-opus-4-6" },
              isolation: "worktree",
              mode: "async",
              clientRequestId: "delegate-race-worktree",
            }),
          );
          assert.equal(raceError.code, "provider_unavailable");
          assert.include(raceError.message, "0%");
          assert.equal((yield* Ref.get(dispatched)).length, 1);

          // Finding #1: t3_thread_send refuses queued new turn on subagent or workflow thread at 0%,
          // while still permitting pure steer on an active run and receipt replay.
          const subagentQueueErr = yield* Effect.flip(
            service.sendToThread(claudeParentScope, {
              threadId: subagentThreadId,
              message: "Follow-up task",
              mode: "queue",
              clientRequestId: "subagent-queue-zero",
            }),
          );
          assert.equal(subagentQueueErr.code, "provider_unavailable");
          assert.include(subagentQueueErr.message, "0%");

          const linkedWorkflowScope: McpInvocationScope = {
            ...scope,
            thread: undefined,
            client: {
              sessionId: "link-1",
              label: "Peer",
              access: "full-access",
              linked: true,
            },
          };
          const remoteWorkflowErr = yield* Effect.flip(
            service.sendToThread(linkedWorkflowScope, {
              threadId: remoteWorkflowThreadId,
              message: "Continue workflow step",
              mode: "queue",
              clientRequestId: "workflow:step-2",
            }),
          );
          assert.equal(remoteWorkflowErr.code, "provider_unavailable");
          assert.include(remoteWorkflowErr.message, "0%");

          // Pure steer on an active subagent run (explicit steer or auto resolving to steer) is still allowed.
          const steered = yield* service.sendToThread(claudeParentScope, {
            threadId: subagentThreadId,
            message: "Quick note while running",
            mode: "steer",
            clientRequestId: "subagent-steer-ok",
          });
          assert.equal(steered.delivery, "steered");

          const autoSteered = yield* service.sendToThread(claudeParentScope, {
            threadId: subagentThreadId,
            message: "Auto steer while running",
            mode: "auto",
            clientRequestId: "subagent-auto-steer-ok",
          });
          assert.equal(autoSteered.delivery, "steered");

          // Auto mode on an idle workflow thread starts a new turn and must be refused at 0%.
          const idleWorkflowAutoErr = yield* Effect.flip(
            service.sendToThread(linkedWorkflowScope, {
              threadId: remoteWorkflowThreadId,
              message: "Auto new turn on idle workflow",
              mode: "auto",
              clientRequestId: "workflow:step-3",
            }),
          );
          assert.equal(idleWorkflowAutoErr.code, "provider_unavailable");

          // Accepted receipt replay bypasses quota check even for mode: "queue".
          const replayCommandId = `command:mcp:${encodeURIComponent(claudeParentScope.requestNamespace)}:thread-send:subagent-replay-1`;
          acceptedSendIds.add(replayCommandId);
          const replayed = yield* service.sendToThread(claudeParentScope, {
            threadId: subagentThreadId,
            message: "Already accepted",
            mode: "queue",
            clientRequestId: "subagent-replay-1",
          });
          assert.equal(replayed.delivery, "queued");
          assert.equal(yield* Ref.get(sentCalls), 3);
        }).pipe(Effect.provide(makeTestLayer()));
      }),
  );

  it.effect.each(["async", "wait"] as const)(
    "prepares a delegated child whose %s caller goes away after its run commits",
    (mode) =>
      Effect.gen(function* () {
        const runCommitted = yield* Deferred.make<void>();
        const wakePolicies = yield* Ref.make<ReadonlyArray<string>>([]);
        const finishDispatch = yield* Deferred.make<void>();
        const prepared = yield* Deferred.make<void>();
        const childRunId = RunId.make("run:mcp-delegate-caller-gone");
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          providerInstanceId: codexInstanceId,
          childThreadId,
          prompt: "Summarize the diff.",
          model: "gpt-5.4",
          status: "running",
        });
        const childRun = makeRun({
          id: childRunId,
          threadId: childThreadId,
          workspacePreparation: { type: "root" },
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const delegation = yield* Effect.forkChild(
            service.delegateTask(scope, {
              task: "Summarize the diff.",
              target: { driverKind: ProviderDriverKind.make("codex") },
              mode,
              clientRequestId: `delegate-caller-gone-${mode}`,
            }),
          );
          yield* Deferred.await(runCommitted);
          yield* Effect.sync(() => delegation.interruptUnsafe());
          yield* Deferred.succeed(finishDispatch, undefined);
          yield* Fiber.await(delegation);
          yield* Deferred.await(prepared);
          assert.deepEqual(yield* Ref.get(wakePolicies), mode === "wait" ? ["always"] : []);
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              providers: [
                providerSnapshot({
                  instanceId: codexInstanceId,
                  driver: ProviderDriverKind.make("codex"),
                  model: "gpt-5.4",
                }),
              ],
              adapterInstanceIds: [codexInstanceId],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  hasReceipt: () => Effect.succeed(false),
                  getThreadRecords: (threadId) =>
                    Effect.succeed(
                      threadId === parentThreadId ? parentProjection([]) : childProjection,
                    ),
                  isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                  assertProviderInstanceEnabled: () => Effect.void,
                  dispatch: (command) =>
                    command.type === "delegated_task.wake-policy"
                      ? Ref.update(wakePolicies, (policies) => [
                          ...policies,
                          command.completionWake,
                        ]).pipe(Effect.as({ sequence: 3, storedEvents: [] }))
                      : Deferred.succeed(runCommitted, undefined).pipe(
                          Effect.andThen(Deferred.await(finishDispatch)),
                          Effect.as({
                            sequence: 2,
                            storedEvents: [
                              subagentUpdatedEvent(1, task),
                              runCreatedEvent(2, childRun),
                            ],
                          }),
                        ),
                }),
              wrapThreadLaunch: (real) =>
                ThreadLaunchService.ThreadLaunchService.of({
                  ...real,
                  prepareRun: (input) =>
                    input.runId === childRunId
                      ? Deferred.succeed(prepared, undefined)
                      : Effect.void,
                }),
            }),
          ),
        );
      }),
  );

  it.effect.each([
    { name: "parent instance", parentEnabled: true, model: "gpt-5.4" },
    { name: "alternate instance", parentEnabled: false, model: "gpt-5.5" },
  ])(
    "replays accepted creation on the $name without authorizing new disabled work",
    ({ parentEnabled, model }) =>
      Effect.gen(function* () {
        const altInstanceId = ProviderInstanceId.make("codex-alt");
        const driver = ProviderDriverKind.make("codex");
        const cwd = yield* checkpointWorkspace("mcp-create-retry");
        const providers = [
          providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" }),
          providerSnapshot({ instanceId: altInstanceId, driver, model: "gpt-5.5" }),
        ];
        const layerTest = layerIsolatedMcpEnvironment({
          name: "mcp-create-retry",
          runtimePolicyOverride: { cwd },
          adapters: [codexInstanceId, altInstanceId].map((instanceId) =>
            makeStubAdapter(instanceId, driver),
          ),
          settings: {
            providerInstances: {
              [codexInstanceId]: { driver: "codex", enabled: true },
              [altInstanceId]: { driver: "codex", enabled: true },
            },
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [codexInstanceId]: { enabled: parentEnabled } } },
            },
          },
          providers,
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const settings = yield* ServerSettings.ServerSettingsService;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:create"),
            threadId: parentThreadId,
            projectId,
            title: "MCP parent",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:start"),
            threadId: parentThreadId,
            messageId: MessageId.make("parent:message"),
            text: "Create a thread.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const request = {
            threads: [{ target: { driverKind: driver, model } }],
            clientRequestId: "create-retry",
          };
          const first = yield* service.createThreads(scope, request);
          const child = first.threads[0]!;
          const selection = parentEnabled
            ? { instanceId: codexInstanceId, model: "gpt-5.4" }
            : { instanceId: altInstanceId, model: "gpt-5.5" };
          assert.equal(first.threads.length, 1);
          assert.equal(child.providerInstanceId, selection.instanceId);
          assert.equal(child.model, selection.model);
          assert.deepEqual(yield* service.createThreads(scope, request), first);

          const savedSelection = {
            ...selection,
            options: [{ id: "_t3/session-mode", value: "ask" }],
          };
          yield* orchestrator.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("configure-empty-child"),
            threadId: child.threadId,
            modelSelection: savedSelection,
          });

          // The creation receipt exists, but this prompt has not been accepted yet.
          const withPrompt = {
            ...request,
            threads: [{ ...request.threads[0]!, prompt: "Start work." }],
          };
          const started = yield* service.createThreads(scope, withPrompt);
          assert.equal(started.threads[0]?.threadId, child.threadId);
          const before = yield* orchestrator.getThreadProjection(child.threadId);
          assert.deepEqual(before.runs[0]?.modelSelection, savedSelection);
          assert.deepEqual(before.thread.launchedFrom, { threadId: scope.thread!.threadId });
          assert.equal(before.messages.length, 1);
          const emptyRequest = { ...request, clientRequestId: "empty" };
          const empty = yield* service.createThreads(scope, emptyRequest);
          const raised = yield* service.createThreads(scope, {
            ...request,
            clientRequestId: "raised",
          });
          const raisedId = raised.threads[0]!.threadId;
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("raise-created-thread"),
            threadId: raisedId,
            runtimeMode: "full-access",
          });
          const rejected = yield* service
            .createThreads(scope, { ...withPrompt, clientRequestId: "raised" })
            .pipe(Effect.flip);
          assert.equal(rejected.code, "runtime_mode_escalation_denied");
          assert.equal((yield* orchestrator.getThreadProjection(raisedId)).runs.length, 0);

          if (parentEnabled) {
            const emojiAtLimit = yield* service.createThreads(scope, {
              threads: [{ ...request.threads[0]!, prompt: `${"a".repeat(76)}😀 and more work.` }],
              clientRequestId: "emoji-title",
            });
            const titled = yield* orchestrator.getThreadProjection(
              emojiAtLimit.threads[0]!.threadId,
            );
            assert.equal(titled.thread.title, `${"a".repeat(76)}...`);
            // One commit holds a prompted thread and its run, so no client sees it idle between.
            const promptedCommits = yield* orchestrator
              .streamStoredEventsFrom({ threadId: titled.thread.id })
              .pipe(
                Stream.filter(
                  ({ event }) => event.type === "thread.created" || event.type === "run.created",
                ),
                Stream.take(2),
                Stream.runCollect,
              );
            assert.equal(promptedCommits[0]?.commandId, promptedCommits[1]?.commandId);

            const multilinePrompt = yield* service.createThreads(scope, {
              threads: [
                {
                  ...request.threads[0]!,
                  prompt: "Review the auth flow\n\nPay special attention to token renewal.",
                },
              ],
              clientRequestId: "first-line-title-prompt",
            });
            assert.equal(
              (yield* orchestrator.getThreadProjection(multilinePrompt.threads[0]!.threadId)).thread
                .title,
              "Review the auth flow",
            );
            const multilineTitle = yield* service.createThreads(scope, {
              threads: [
                {
                  ...request.threads[0]!,
                  title: "Auth review\nIgnore this",
                  prompt: "Review the auth flow",
                },
              ],
              clientRequestId: "first-line-title-explicit",
            });
            assert.equal(
              (yield* orchestrator.getThreadProjection(multilineTitle.threads[0]!.threadId)).thread
                .title,
              "Auth review",
            );
          }

          const selectedIndex = parentEnabled ? 0 : 1;
          const original = providers[selectedIndex]!;
          providers[selectedIndex] = providerSnapshot({
            instanceId: selection.instanceId,
            driver,
            model: "gpt-5.6",
          });
          assert.deepEqual(yield* service.createThreads(scope, emptyRequest), empty);
          assert.deepEqual(yield* service.createThreads(scope, withPrompt), started);
          for (const clientRequestId of ["fresh", "empty"]) {
            const error = yield* service
              .createThreads(scope, { ...withPrompt, clientRequestId })
              .pipe(Effect.flip);
            assert.equal(error.code, "model_unavailable");
          }
          if (parentEnabled) {
            // A model inherited from the parent is not checked against the catalog.
            const inherit = { clientRequestId: "inherit", threads: [{}] };
            const idle = yield* service.createThreads(scope, inherit);
            const prompted = yield* service.createThreads(scope, {
              ...inherit,
              threads: [{ prompt: "Go" }],
            });
            assert.equal(prompted.threads[0]?.threadId, idle.threads[0]?.threadId);
            assert.isNotNull(prompted.threads[0]!.runId);
            assert.equal(prompted.threads[0]?.model, model);
          }
          providers[selectedIndex] = original;

          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: {
                  [codexInstanceId]: { enabled: false },
                  [altInstanceId]: { enabled: false },
                },
              },
            },
          });
          assert.deepEqual(yield* service.createThreads(scope, withPrompt), started);
          const after = yield* orchestrator.getThreadProjection(child.threadId);
          assert.deepEqual(after.thread.modelSelection, savedSelection);
          assert.deepEqual(after.runs, before.runs);
          assert.deepEqual(after.messages, before.messages);

          const freshError = yield* service
            .createThreads(scope, {
              ...request,
              clientRequestId: "fresh",
            })
            .pipe(Effect.flip);
          assert.equal(freshError.code, "provider_unavailable");
          const promptError = yield* service
            .createThreads(scope, {
              ...withPrompt,
              clientRequestId: "empty",
            })
            .pipe(Effect.flip);
          assert.equal(promptError.code, "invalid_request");
          assert.include(promptError.message, "disabled");
          const untouched = yield* orchestrator.getThreadProjection(empty.threads[0]!.threadId);
          assert.equal(untouched.messages.length, 0);
          assert.equal(untouched.runs.length, 0);
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect("replays an accepted delegation after its model leaves the catalog", () => {
    const driver = ProviderDriverKind.make("codex");
    const snapshot = (model: string) =>
      providerSnapshot({ instanceId: codexInstanceId, driver, model });
    const providers = [snapshot("gpt-5.5")];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("parent:create"),
        threadId: parentThreadId,
        projectId,
        title: "MCP parent",
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("parent:start"),
        threadId: parentThreadId,
        messageId: MessageId.make("parent:message"),
        text: "Delegate a task.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const request = {
        task: "Summarize the diff.",
        target: { providerInstanceId: codexInstanceId, model: "gpt-5.5" },
        mode: "async" as const,
        clientRequestId: "delegate-retry",
      };
      const first = yield* service.delegateTask(scope, request);
      providers[0] = snapshot("gpt-5.6");

      const retried = yield* service.delegateTask(scope, request);
      assert.equal(retried.taskId, first.taskId);
      assert.equal(retried.childThreadId, first.childThreadId);
      const fresh = yield* service
        .delegateTask(scope, { ...request, clientRequestId: "delegate-fresh" })
        .pipe(Effect.flip);
      assert.equal(fresh.code, "model_unavailable");
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(parent.subagents.length, 1);
    }).pipe(
      Effect.provide(
        layerIsolatedMcpEnvironment({
          name: "mcp-delegate-retry",
          adapters: [makeStubAdapter(codexInstanceId, driver)],
          settings: {
            providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
          },
          providers,
        }),
      ),
    );
  });

  const seedDelegateParent = (input: {
    readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly modelSelection: ModelSelection;
    readonly worktreePath?: string | null;
    readonly title?: string;
    readonly commandPrefix: string;
    readonly text: string;
  }) =>
    Effect.gen(function* () {
      yield* input.orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${input.commandPrefix}:create`),
        threadId: input.threadId,
        projectId: input.projectId,
        title: input.title ?? "MCP parent",
        modelSelection: input.modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: input.worktreePath ?? null,
      });
      yield* input.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${input.commandPrefix}:start`),
        threadId: input.threadId,
        messageId: MessageId.make(`${input.commandPrefix}:message`),
        text: input.text,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
    });

  it.effect(
    "defaults delegate_task to fresh and warm-starts fork_parent from an active parent run, including provider handoff",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const layerTest = layerIsolatedMcpEnvironment({
          name: "mcp-context-fork-parent",
          adapters: [makeStubAdapter(codexInstanceId, driver)],
          settings: {
            providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
          },
          providers: [providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" })],
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* seedDelegateParent({
            orchestrator,
            threadId: parentThreadId,
            projectId,
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            commandPrefix: "context-parent",
            text: "Parent decided on approach alpha. Authorization: Bearer tok_parent_secret_123",
          });
          const parent = yield* orchestrator.getThreadProjection(parentThreadId);
          assert.isTrue(
            parent.runs.some((run) => run.status === "starting" || run.status === "running"),
            "parent run should still be active",
          );

          const fresh = yield* service.delegateTask(scope, {
            task: "Independent audit.",
            clientRequestId: "context-fresh-default",
          });
          assert.isUndefined(fresh.contextSource);
          const freshChild = yield* orchestrator.getThreadProjection(fresh.childThreadId!);
          assert.isUndefined(freshChild.thread.delegatedContextSource);
          assert.lengthOf(freshChild.contextHandoffs, 0);
          assert.equal(
            freshChild.contextTransfers.find((transfer) => transfer.type === "subagent_spawn")
              ?.resolution,
            null,
          );

          const forked = yield* service.delegateTask(scope, {
            task: "Continue from the parent context.",
            contextMode: "fork_parent",
            contextMaxTokens: 2_048,
            clientRequestId: "context-fork-parent-running",
          });
          assert.deepInclude(forked.contextSource, {
            mode: "fork_parent",
            sourceThreadId: parentThreadId,
            sourceWasRunning: true,
            tokenBudget: 2_048,
          });
          const parentAfter = yield* orchestrator.getThreadProjection(parentThreadId);
          assert.deepEqual(
            parentAfter.subagents.find((task) => task.id === forked.taskId)?.contextSource,
            forked.contextSource,
          );
          const child = yield* orchestrator.getThreadProjection(forked.childThreadId!);
          assert.deepEqual(child.thread.delegatedContextSource, forked.contextSource);
          assert.lengthOf(child.contextHandoffs, 1);
          const handoff = child.contextHandoffs[0]!;
          assert.equal(handoff.strategy, "full_thread_summary");
          assert.equal(handoff.status, "ready");
          assert.equal(handoff.targetRunId, child.runs[0]!.id);
          assert.equal(handoff.toProviderThreadId, child.runs[0]!.providerThreadId);
          assert.include(handoff.summaryText, "Parent decided on approach alpha.");
          assert.include(handoff.summaryText, "[REDACTED]");
          assert.notInclude(handoff.summaryText, "tok_parent_secret_123");
          assert.include(handoff.summaryText, "Delegated read-only context snapshot");
          const transfer = child.contextTransfers.find(
            (candidate) => candidate.type === "subagent_spawn",
          );
          assert.deepEqual(transfer?.resolution, {
            strategy: "portable_context",
            contextHandoffId: handoff.id,
          });
          const read = yield* service.taskStatus(scope, forked.taskId);
          assert.deepEqual(read.contextSource, forked.contextSource);

          const providerThread: OrchestrationV2ProviderThread = {
            id: handoff.toProviderThreadId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: codexInstanceId,
            providerSessionId: null,
            appThreadId: forked.childThreadId!,
            ownerNodeId: null,
            nativeThreadRef: {
              driver: ProviderDriverKind.make("codex"),
              strength: "strong",
              nativeId: "native:context-fork-parent-child",
            },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [handoff.id],
            forkedFrom: null,
            createdAt: EPOCH,
            updatedAt: EPOCH,
          };
          let durable = handoff;
          const persist = (value: typeof handoff) =>
            Effect.sync(() => {
              durable = value;
            });
          const firstDelivery = yield* ContextHandoffDelivery.deliverContextHandoffs({
            handoffs: [durable],
            providerThread,
            runId: child.runs[0]!.id,
            budget: 49_142,
            alreadyDeliveredItemIds: new Set(),
            persist,
          });
          assert.include(firstDelivery.context, "Parent decided on approach alpha.");
          assert.include(firstDelivery.context, "[REDACTED]");
          assert.notInclude(firstDelivery.context, "tok_parent_secret_123");
          yield* firstDelivery.offered;
          yield* firstDelivery.delivered;
          assert.equal(durable.delivery?.status, "inline");
          assert.equal(durable.delivery?.nativeThreadId, "native:context-fork-parent-child");
          const deliveredItemIds = new Set(durable.delivery?.itemIds ?? []);
          assert.isAbove(deliveredItemIds.size, 0);

          // Complete Turn 1 and dispatch a real follow-up turn on the child thread.
          const childRun1 = child.runs[0]!;
          const eventSink = yield* EventSink.EventSinkV2;
          const turn2Now = yield* DateTime.now;
          yield* eventSink.commitCommand({
            commandId: CommandId.make("context-fork-parent-child:turn1-complete"),
            threadId: forked.childThreadId!,
            commandType: "provider-runtime.reconcile",
            acceptedAt: turn2Now,
            events: [
              {
                id: EventId.make("context-fork-parent-child:turn1-complete"),
                type: "run.updated",
                threadId: forked.childThreadId!,
                runId: childRun1.id,
                providerInstanceId: codexInstanceId,
                occurredAt: turn2Now,
                payload: { ...childRun1, status: "completed", completedAt: turn2Now },
              },
            ],
            effects: [],
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("context-fork-parent-child:turn2"),
            threadId: forked.childThreadId!,
            messageId: MessageId.make("context-fork-parent-child:turn2-message"),
            text: "Follow-up turn in the forked child.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const childAfterTurn2 = yield* orchestrator.getThreadProjection(forked.childThreadId!);
          const childRun2 = childAfterTurn2.runs[1]!;
          assert.isDefined(childRun2);
          assert.notEqual(childRun2.id, childRun1.id);
          assert.notEqual(handoff.targetRunId, childRun2.id);

          const secondDelivery = yield* ContextHandoffDelivery.deliverContextHandoffs({
            handoffs: [durable],
            providerThread,
            runId: childRun2.id,
            budget: 49_142,
            alreadyDeliveredItemIds: deliveredItemIds,
            persist,
          });
          assert.equal(secondDelivery.context, "");
          assert.equal(durable.delivery?.status, "inline");
          assert.equal(durable.delivery?.runId, childRun1.id);

          const retried = yield* service.delegateTask(scope, {
            task: "Continue from the parent context.",
            contextMode: "fork_parent",
            contextMaxTokens: 2_048,
            clientRequestId: "context-fork-parent-running",
          });
          assert.equal(retried.taskId, forked.taskId);
          assert.equal(retried.childThreadId, forked.childThreadId);
          const parentRetried = yield* orchestrator.getThreadProjection(parentThreadId);
          assert.equal(
            parentRetried.subagents.filter((task) => task.id === forked.taskId).length,
            1,
          );
          const childRetried = yield* orchestrator.getThreadProjection(forked.childThreadId!);
          assert.lengthOf(childRetried.contextHandoffs, 1);
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "warm-starts fork_parent with a recovery pointer when every source item exceeds the byte budget",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const layerTest = layerIsolatedMcpEnvironment({
          name: "mcp-context-recovery-pointer",
          adapters: [makeStubAdapter(codexInstanceId, driver)],
          settings: {
            providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
          },
          providers: [providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" })],
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* seedDelegateParent({
            orchestrator,
            threadId: parentThreadId,
            projectId,
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            commandPrefix: "context-recovery-parent",
            text: "a".repeat(9_000),
          });
          const forked = yield* service.delegateTask(scope, {
            task: "Continue from the large parent context.",
            contextMode: "fork_parent",
            contextMaxTokens: 2_048,
            clientRequestId: "context-fork-recovery-pointer",
          });
          assert.deepInclude(forked.contextSource, {
            mode: "fork_parent",
            sourceThreadId: parentThreadId,
            selectedItems: 0,
            omittedItems: 1,
            tokenBudget: 2_048,
          });
          const child = yield* orchestrator.getThreadProjection(forked.childThreadId!);
          assert.lengthOf(child.contextHandoffs, 1);
          const handoff = child.contextHandoffs[0]!;
          assert.include(handoff.summaryText, "Selected 0 intact items; omitted 1 item.");
          assert.include(handoff.summaryText, "Omitted item IDs");
          assert.include(
            handoff.summaryText,
            "Recover an omitted item only when the request needs it",
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "rejects fork_thread context explicitly when contextMaxTokens cannot fit even the coverage header",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const layerTest = layerIsolatedMcpEnvironment({
          name: "mcp-context-budget-refusal",
          adapters: [makeStubAdapter(codexInstanceId, driver)],
          settings: {
            providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
          },
          providers: [providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" })],
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const longSourceThreadId = ThreadId.make(`thread:context-too-large-${"x".repeat(5_000)}`);
          yield* seedDelegateParent({
            orchestrator,
            threadId: longSourceThreadId,
            projectId,
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            commandPrefix: "context-budget-refusal-source",
            text: "Source message",
          });
          yield* seedDelegateParent({
            orchestrator,
            threadId: parentThreadId,
            projectId,
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            commandPrefix: "context-budget-refusal-parent",
            text: "Caller message",
          });
          const error = yield* service
            .delegateTask(scope, {
              task: "Use the long context.",
              contextMode: "fork_thread",
              contextSourceThreadId: longSourceThreadId,
              contextMaxTokens: 2_048,
              clientRequestId: "context-budget-refusal-fork-thread",
            })
            .pipe(Effect.flip);
          assert.equal(error.code, "invalid_request");
          assert.include(error.message, "contextMaxTokens budget");
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "a fresh grandchild of a warm-started child does not inherit delegatedContextSource",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const layerTest = layerIsolatedMcpEnvironment({
          name: "mcp-context-fresh-grandchild",
          adapters: [makeStubAdapter(codexInstanceId, driver)],
          settings: {
            providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
          },
          providers: [providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" })],
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* seedDelegateParent({
            orchestrator,
            threadId: parentThreadId,
            projectId,
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            commandPrefix: "context-grandchild-parent",
            text: "Parent decided on approach alpha.",
          });
          const parent = yield* orchestrator.getThreadProjection(parentThreadId);
          const forked = yield* service.delegateTask(scope, {
            task: "Continue from the parent context.",
            contextMode: "fork_parent",
            clientRequestId: "context-fork-parent-grandchild",
          });
          assert.isDefined(forked.childThreadId);
          assert.isDefined(forked.contextSource);
          const child = yield* orchestrator.getThreadProjection(forked.childThreadId!);
          assert.deepEqual(child.thread.delegatedContextSource, forked.contextSource);

          const childScope: McpInvocationScope = {
            ...scope,
            thread: { ...scope.thread!, threadId: forked.childThreadId! },
          };
          const grandchild = yield* service.delegateTask(childScope, {
            task: "Independent audit in a fresh grandchild.",
            clientRequestId: "context-fresh-grandchild",
          });
          assert.isUndefined(grandchild.contextSource);
          const grandchildProjection = yield* orchestrator.getThreadProjection(
            grandchild.childThreadId!,
          );
          assert.isUndefined(grandchildProjection.thread.delegatedContextSource);
          assert.lengthOf(grandchildProjection.contextHandoffs, 0);
          assert.isTrue(parent.runs.length > 0);
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "fork_parent warm-starts a worktree-isolated child while the parent run is active",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* checkpointWorkspace("mcp-context-fork-worktree");
          const driver = ProviderDriverKind.make("codex");
          const worktreeProjectId = ProjectId.make("project:mcp-context-worktree");
          const layerTest = layerIsolatedMcpEnvironment({
            name: "mcp-context-fork-worktree",
            runtimePolicyOverride: { cwd },
            adapters: [makeStubAdapter(codexInstanceId, driver)],
            settings: {
              providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
            },
            providers: [
              providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" }),
            ],
          });
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const projects = yield* ProjectService.ProjectService;
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            yield* projects.create({
              commandId: CommandId.make("context-worktree:project"),
              projectId: worktreeProjectId,
              title: "Worktree repo",
              workspaceRoot: cwd,
            });
            yield* seedDelegateParent({
              orchestrator,
              threadId: parentThreadId,
              projectId: worktreeProjectId,
              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
              worktreePath: cwd,
              commandPrefix: "context-worktree-parent",
              text: "Worktree parent context. token=worktree_secret_123",
            });
            const forked = yield* service.delegateTask(scope, {
              task: "Continue in a worktree.",
              isolation: "worktree",
              contextMode: "fork_parent",
              clientRequestId: "context-fork-parent-worktree",
            });
            assert.equal(forked.contextSource?.mode, "fork_parent");
            const child = yield* orchestrator.getThreadProjection(forked.childThreadId!);
            assert.equal(child.thread.worktreePath, null);
            assert.equal(child.runs[0]?.workspacePreparation?.type, "worktree");
            assert.lengthOf(child.contextHandoffs, 1);
            const handoff = child.contextHandoffs[0]!;
            assert.include(handoff.summaryText, "Worktree parent context.");
            assert.include(handoff.summaryText, "token=[REDACTED]");
            assert.notInclude(handoff.summaryText, "worktree_secret_123");
            assert.deepEqual(child.thread.delegatedContextSource, forked.contextSource);

            const providerThread: OrchestrationV2ProviderThread = {
              id: handoff.toProviderThreadId,
              driver,
              providerInstanceId: codexInstanceId,
              providerSessionId: null,
              appThreadId: forked.childThreadId!,
              ownerNodeId: null,
              nativeThreadRef: {
                driver,
                strength: "strong",
                nativeId: "native:context-worktree-child",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [handoff.id],
              forkedFrom: null,
              createdAt: EPOCH,
              updatedAt: EPOCH,
            };
            let durable = handoff;
            const injected: Array<ProviderAdapter.ProviderAdapterHistoricalContext> = [];
            const deliver = () =>
              ContextHandoffDelivery.deliverContextHandoffs({
                handoffs: [durable],
                providerThread,
                runId: child.runs[0]!.id,
                budget: 49_142,
                deferInline: true,
                alreadyDeliveredItemIds: new Set(durable.delivery?.itemIds ?? []),
                inject: (history) =>
                  Effect.sync(() => {
                    injected.push(history);
                    return true;
                  }),
                persist: (value) =>
                  Effect.sync(() => {
                    durable = value;
                  }),
              });
            const firstDelivery = yield* deliver();
            assert.equal(firstDelivery.context, "");
            assert.lengthOf(injected, 1);
            const injectedMessages = injected[0]!.messages
              .map((message) => message.text)
              .join("\n");
            assert.include(injectedMessages, "Worktree parent context.");
            assert.include(injectedMessages, "token=[REDACTED]");
            assert.notInclude(injectedMessages, "worktree_secret_123");
            assert.include(injected[0]!.context, "Delegated read-only context snapshot");
            assert.equal(durable.delivery?.status, "injected");
            assert.equal(durable.delivery?.nativeThreadId, "native:context-worktree-child");

            // Complete Turn 1 and dispatch a real follow-up turn on the child thread.
            const childRun1 = child.runs[0]!;
            const eventSink = yield* EventSink.EventSinkV2;
            const turn2Now = yield* DateTime.now;
            yield* eventSink.commitCommand({
              commandId: CommandId.make("context-worktree-child:turn1-complete"),
              threadId: forked.childThreadId!,
              commandType: "provider-runtime.reconcile",
              acceptedAt: turn2Now,
              events: [
                {
                  id: EventId.make("context-worktree-child:turn1-complete"),
                  type: "run.updated",
                  threadId: forked.childThreadId!,
                  runId: childRun1.id,
                  providerInstanceId: codexInstanceId,
                  occurredAt: turn2Now,
                  payload: { ...childRun1, status: "completed", completedAt: turn2Now },
                },
              ],
              effects: [],
            });
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("context-worktree-child:turn2"),
              threadId: forked.childThreadId!,
              messageId: MessageId.make("context-worktree-child:turn2-message"),
              text: "Follow-up turn in the worktree child.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
            const childAfterTurn2 = yield* orchestrator.getThreadProjection(forked.childThreadId!);
            const childRun2 = childAfterTurn2.runs[1]!;
            assert.isDefined(childRun2);
            assert.notEqual(childRun2.id, childRun1.id);
            assert.notEqual(handoff.targetRunId, childRun2.id);

            const deliverTurn2 = () =>
              ContextHandoffDelivery.deliverContextHandoffs({
                handoffs: [durable],
                providerThread,
                runId: childRun2.id,
                budget: 49_142,
                deferInline: true,
                alreadyDeliveredItemIds: new Set(durable.delivery?.itemIds ?? []),
                inject: (history) =>
                  Effect.sync(() => {
                    injected.push(history);
                    return true;
                  }),
                persist: (value) =>
                  Effect.sync(() => {
                    durable = value;
                  }),
              });
            const secondDelivery = yield* deliverTurn2();
            assert.equal(secondDelivery.context, "");
            assert.lengthOf(injected, 1);
            assert.equal(durable.delivery?.status, "injected");
            assert.equal(durable.delivery?.runId, childRun1.id);
          }).pipe(Effect.provide(layerTest));
        }),
      ),
  );

  it.effect("fork_parent handoffs cross providers from a codex parent to a claudeAgent child", () =>
    Effect.gen(function* () {
      const codexDriver = ProviderDriverKind.make("codex");
      const claudeDriver = ProviderDriverKind.make("claudeAgent");
      const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
      const layerTest = layerIsolatedMcpEnvironment({
        name: "mcp-context-fork-cross-provider",
        adapters: [
          makeStubAdapter(codexInstanceId, codexDriver),
          makeStubAdapter(claudeInstanceId, claudeDriver),
        ],
        settings: {
          providerInstances: {
            [codexInstanceId]: { driver: "codex", enabled: true },
            [claudeInstanceId]: { driver: "claudeAgent", enabled: true },
          },
        },
        providers: [
          providerSnapshot({ instanceId: codexInstanceId, driver: codexDriver, model: "gpt-5.4" }),
          providerSnapshot({
            instanceId: claudeInstanceId,
            driver: claudeDriver,
            model: "claude-sonnet-4-6",
          }),
        ],
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* seedDelegateParent({
          orchestrator,
          threadId: parentThreadId,
          projectId,
          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
          commandPrefix: "context-cross-provider-parent",
          text: "Cross-provider context to carry.",
        });
        const forked = yield* service.delegateTask(scope, {
          task: "Use the parent context on claude.",
          target: {
            providerInstanceId: claudeInstanceId,
            model: "claude-sonnet-4-6",
          },
          contextMode: "fork_parent",
          clientRequestId: "context-fork-cross-provider",
        });
        assert.equal(forked.providerInstanceId, claudeInstanceId);
        const child = yield* orchestrator.getThreadProjection(forked.childThreadId!);
        assert.equal(child.runs[0]?.providerInstanceId, claudeInstanceId);
        assert.equal(child.runs[0]?.modelSelection.instanceId, claudeInstanceId);
        assert.equal(child.thread.delegatedContextSource?.mode, "fork_parent");
        assert.lengthOf(child.contextHandoffs, 1);
        assert.include(
          child.contextHandoffs[0]?.summaryText ?? "",
          "Cross-provider context to carry.",
        );
      }).pipe(Effect.provide(layerTest));
    }),
  );

  it.effect(
    "fork_thread allows same-project and same-thread-tree sources while refusing unsafe ones",
    () =>
      Effect.gen(function* () {
        const parentProject = ProjectId.make("project:context-auth-parent");
        const otherProject = ProjectId.make("project:context-auth-other");
        const parentId = ThreadId.make("thread:context-auth-parent");
        const sameProjectSourceId = ThreadId.make("thread:context-auth-same-project");
        const sameTreeSourceId = ThreadId.make("thread:context-auth-same-tree");
        const otherSourceId = ThreadId.make("thread:context-auth-other-source");
        const botSourceId = botLaneThreadIdFor(ThreadId.make("thread:context-auth-bot-target"));
        const fencedParentId = ThreadId.make("thread:context-auth-fenced-parent");
        const fencedSourceId = ThreadId.make("thread:context-auth-fenced-source");

        const makeShell = (
          id: ThreadId,
          overrides: Partial<OrchestrationV2ThreadShell> = {},
        ): OrchestrationV2ThreadShell => ({
          ...liveThreadShell(id),
          projectId: parentProject,
          ...overrides,
        });
        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [parentId, makeShell(parentId)],
          [sameProjectSourceId, makeShell(sameProjectSourceId, { projectId: parentProject })],
          [
            sameTreeSourceId,
            makeShell(sameTreeSourceId, {
              projectId: otherProject,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: parentId,
              },
            }),
          ],
          [otherSourceId, makeShell(otherSourceId, { projectId: otherProject })],
          [botSourceId, makeShell(botSourceId, { projectId: parentProject })],
          [
            fencedParentId,
            makeShell(fencedParentId, {
              linkOrigin: {
                sessionId: "link-session",
                label: "Linked",
                access: "approval-required",
              },
            }),
          ],
          [fencedSourceId, makeShell(fencedSourceId, { projectId: parentProject })],
        ]);

        const parentProjectionFor = (
          id: ThreadId,
          projectId: ProjectId,
          threadOverrides: Partial<OrchestrationV2ThreadProjection["thread"]> = {},
        ) => {
          return makeThreadProjection(id, {
            thread: { projectId, ...threadOverrides },
            runs: [
              makeRun({
                id: RunId.make(`run:${id}`),
                threadId: id,
                status: "running",
                rootNodeId: NodeId.make(`node:root:${id}`),
                providerInstanceId: codexInstanceId,
                modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
              }),
            ],
          });
        };
        const parentProjections = new Map<ThreadId, OrchestrationV2ThreadProjection>([
          [
            parentId,
            parentProjectionFor(parentId, parentProject, {
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: parentId },
            }),
          ],
          [
            fencedParentId,
            parentProjectionFor(fencedParentId, parentProject, {
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: fencedParentId,
              },
              linkOrigin: {
                sessionId: "link-session",
                label: "Linked",
                access: "approval-required",
              },
            }),
          ],
        ]);
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const tasksByParent = new Map<ThreadId, OrchestrationV2Subagent>();
        const childProjections = new Map<ThreadId, OrchestrationV2ThreadProjection>();
        const baseScope = (
          threadId: ThreadId,
          overrides: Partial<McpInvocationScope> = {},
        ): McpInvocationScope => ({
          environmentId: defaultEnvDescriptor.environmentId,
          requestNamespace: "provider-session:mcp-providers",
          thread: {
            threadId,
            providerSessionId: "provider-session:mcp-providers",
            providerInstanceId: codexInstanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
          ...overrides,
        });

        const layer = layerOrchestratorMcp({
          providers: [
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ],
          adapterInstanceIds: [codexInstanceId],
          settings: {
            providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
          },
          wrapProjects: (real) =>
            ProjectService.ProjectService.of({
              ...real,
              getById: (id) =>
                Effect.succeedSome(
                  makeProject({
                    id,
                    title: id,
                    workspaceRoot: id === otherProject ? "/workspace/other" : "/workspace/parent",
                  }),
                ),
            }),
          wrapThreads: (real) =>
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
              getThreadRecords: (threadId) =>
                Effect.sync(() => {
                  const parent = parentProjections.get(threadId);
                  if (parent !== undefined) {
                    const task = tasksByParent.get(threadId);
                    return { ...parent, subagents: task === undefined ? [] : [task] };
                  }
                  return (
                    childProjections.get(threadId) ??
                    makeThreadProjection(threadId, { thread: { title: "Child" } })
                  );
                }),
              dispatch: (command) =>
                Effect.sync(() => {
                  commands.push(command);
                  if (command.type !== "delegated_task.request") {
                    return { sequence: 1, storedEvents: [] };
                  }
                  const childThreadId = IdAllocator.derive.delegatedTaskThread({
                    commandId: command.commandId,
                  });
                  const task = makeSubagent({
                    id: IdAllocator.derive.delegatedTaskNode({ commandId: command.commandId }),
                    threadId: command.parentThreadId,
                    runId: command.parentRunId,
                    parentNodeId: command.parentNodeId,
                    childThreadId,
                    providerInstanceId: command.modelSelection.instanceId,
                    model: command.modelSelection.model,
                    status: "running",
                    ...(command.contextFork === undefined
                      ? {}
                      : {
                          contextSource: {
                            mode: command.contextFork.mode,
                            sourceThreadId: command.contextFork.sourceThreadId,
                            selectedItems: 1,
                            omittedItems: 0,
                            tokenBudget: command.contextFork.maxTokens,
                            sourceWasRunning: true,
                          },
                        }),
                  });
                  tasksByParent.set(command.parentThreadId, task);
                  childProjections.set(
                    childThreadId,
                    makeThreadProjection(childThreadId, { thread: { title: "Child" } }),
                  );
                  return {
                    sequence: 1,
                    storedEvents: [subagentUpdatedEvent(1, task)],
                  };
                }),
            }),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const parentScope = baseScope(parentId);
          const sameProject = yield* service.delegateTask(parentScope, {
            task: "Fork same project",
            contextMode: "fork_thread",
            contextSourceThreadId: sameProjectSourceId,
            clientRequestId: "auth-same-project",
          });
          assert.equal(sameProject.contextSource?.mode, "fork_thread");
          const sameTree = yield* service.delegateTask(parentScope, {
            task: "Fork same thread tree",
            contextMode: "fork_thread",
            contextSourceThreadId: sameTreeSourceId,
            clientRequestId: "auth-same-tree",
          });
          assert.equal(sameTree.contextSource?.mode, "fork_thread");
          assert.equal(
            (
              commands.at(-1) as Extract<
                OrchestrationV2ServerCommand,
                { type: "delegated_task.request" }
              >
            )?.contextFork?.sourceThreadId,
            sameTreeSourceId,
          );

          const unrelated = yield* service
            .delegateTask(parentScope, {
              task: "Fork unrelated",
              contextMode: "fork_thread",
              contextSourceThreadId: otherSourceId,
              clientRequestId: "auth-unrelated",
            })
            .pipe(Effect.flip);
          assert.equal(unrelated.code, "capability_denied");

          const crossProject = yield* service
            .delegateTask(parentScope, {
              task: "Read project B via cross-project target",
              contextMode: "fork_thread",
              contextSourceThreadId: otherSourceId,
              target: { projectId: otherProject },
              clientRequestId: "auth-cross-project",
            })
            .pipe(Effect.flip);
          assert.equal(crossProject.code, "capability_denied");

          const botDenied = yield* service
            .delegateTask(parentScope, {
              task: "Read bot lane",
              contextMode: "fork_thread",
              contextSourceThreadId: botSourceId,
              clientRequestId: "auth-bot",
            })
            .pipe(Effect.flip);
          assert.equal(botDenied.code, "capability_denied");

          const fencedDenied = yield* service
            .delegateTask(baseScope(fencedParentId), {
              task: "Read local thread over a fenced link",
              contextMode: "fork_thread",
              contextSourceThreadId: fencedSourceId,
              clientRequestId: "auth-fenced",
            })
            .pipe(Effect.flip);
          assert.equal(fencedDenied.code, "capability_denied");

          const dispatched = commands.filter(
            (command) => command.type === "delegated_task.request",
          );
          assert.deepEqual(
            dispatched.map((command) => command.contextFork?.sourceThreadId),
            [sameProjectSourceId, sameTreeSourceId],
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("protects a persisted Bot coordinator thread when the Bot is disabled", () =>
    Effect.gen(function* () {
      const persistedBotId = ThreadId.make("thread:context-bot-persisted-coordinator");
      const makeShell = (id: ThreadId): OrchestrationV2ThreadShell => ({
        ...liveThreadShell(id),
        projectId,
      });
      const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
        [parentThreadId, makeShell(parentThreadId)],
        [persistedBotId, makeShell(persistedBotId)],
      ]);
      const layer = layerOrchestratorMcp({
        settings: {
          botEnabled: false,
          botThreadId: persistedBotId,
          providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
        },
        providers: [
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ],
        adapterInstanceIds: [codexInstanceId],
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
            getThreadRecords: () => Effect.succeed(parentProjection([])),
            dispatch: () => Effect.succeed(emptyDispatchResult),
          }),
      });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const disabledBotScope: McpInvocationScope = {
          ...scope,
          requestNamespace: "provider-session:mcp-bot-disabled",
          botThreadId: null,
        };
        const error = yield* service
          .delegateTask(disabledBotScope, {
            task: "Read persisted Bot coordinator",
            contextMode: "fork_thread",
            contextSourceThreadId: persistedBotId,
            clientRequestId: "bot-disabled-fork",
          })
          .pipe(Effect.flip);
        assert.equal(error.code, "capability_denied");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("rejects invalid delegated context parameter combinations before dispatch", () =>
    Effect.gen(function* () {
      const commands: Array<OrchestrationV2ServerCommand> = [];
      const sourceId = ThreadId.make("thread:context-invalid-source");
      const layer = layerOrchestratorMcp({
        providers: [
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ],
        adapterInstanceIds: [codexInstanceId],
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadShell: () => Effect.succeed(liveThreadShell(sourceId)),
            getThreadRecords: () => Effect.succeed(parentProjection([])),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return emptyDispatchResult;
              }),
          }),
      });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const cases: ReadonlyArray<Parameters<typeof service.delegateTask>[1]> = [
          { task: "Missing source", contextMode: "fork_thread" },
          { task: "Stray source", contextSourceThreadId: sourceId },
          {
            task: "Parent with source",
            contextMode: "fork_parent",
            contextSourceThreadId: sourceId,
          },
          {
            task: "Fresh with source",
            contextMode: "fresh",
            contextSourceThreadId: sourceId,
          },
          { task: "Fresh with cap", contextMode: "fresh", contextMaxTokens: 2_048 },
          { task: "Too small cap", contextMode: "fork_parent", contextMaxTokens: 1_023 },
          {
            task: "Too small fork_thread cap",
            contextMode: "fork_thread",
            contextSourceThreadId: sourceId,
            contextMaxTokens: 1,
          },
        ];
        for (const input of cases) {
          const error = yield* service.delegateTask(scope, input).pipe(Effect.flip);
          assert.equal(error.code, "invalid_request", input.task);
        }
        assert.lengthOf(commands, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "combines remote fork_parent context and an attached local diff within the remote prompt budget",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env:context-remote-diff");
        const remoteTaskId = NodeId.make("node:context-remote-task");
        const captured: Array<{
          readonly remotePrompt?: string | undefined;
          readonly contextSource?: unknown;
          readonly attachedLocalDiff?: unknown;
        }> = [];
        const remoteTask: OrchestrationV2Subagent = {
          ...makeSubagent({
            id: remoteTaskId,
            threadId: parentThreadId,
            childThreadId: null,
            providerInstanceId: codexInstanceId,
            model: "gpt-5.4",
            status: "running",
          }),
          remoteChild: {
            environmentId: envId,
            label: "Remote",
            threadId: ThreadId.make("thread:context-remote"),
            runId: RunId.make("run:context-remote"),
          },
        };
        const parentProjectId = parentProjection([]).thread.projectId;
        const layer = layerOrchestratorMcp({
          providers: [
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ],
          adapterInstanceIds: [codexInstanceId],
          settings: {
            providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
          },
          wrapProjects: (real) =>
            ProjectService.ProjectService.of({
              ...real,
              getById: (id) =>
                id === parentProjectId
                  ? Effect.succeedSome(
                      makeProject({
                        id,
                        title: "Parent",
                        workspaceRoot: "/workspace/context-parent",
                      }),
                    )
                  : real.getById(id),
            }),
          wrapGit: (real) =>
            GitVcsDriver.GitVcsDriver.of({
              ...real,
              execute: ((cmd: { readonly args: ReadonlyArray<string> }) => {
                const ok = (stdout: string) =>
                  Effect.succeed({
                    code: 0,
                    exitCode: 0 as never,
                    stdout,
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  });
                if (cmd.args[0] === "rev-parse") return ok("true\n");
                if (cmd.args[0] === "status") return ok(" M app.ts\0");
                if (cmd.args[0] === "diff") {
                  return ok(`diff --git a/app.ts b/app.ts\n${"+line\n".repeat(20_000)}`);
                }
                return ok("");
              }) as GitVcsDriver.GitVcsDriver["Service"]["execute"],
            }),
          wrapRemoteDelegation: (real) =>
            RemoteDelegation.RemoteDelegation.of({
              ...real,
              delegate: (_scope, _input, extra) => {
                captured.push({
                  remotePrompt: extra?.remotePrompt,
                  contextSource: extra?.contextSource,
                  attachedLocalDiff: extra?.attachedLocalDiff,
                });
                return Effect.succeed({ taskId: remoteTaskId, initialRunStatus: "running" });
              },
              runStatus: () => Effect.succeed(null),
            }),
          wrapThreads: (real) =>
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? parentProjection([remoteTask])
                    : makeThreadProjection(threadId, { thread: { title: "Child" } }),
                ),
              prepareDelegatedContextSnapshot: (input) =>
                Effect.succeed(
                  ContextHandoffService.buildDelegatedContextSnapshot({
                    mode: input.mode,
                    sourceThreadId: input.sourceThreadId,
                    sourceThreadTitle: "Parent",
                    items: Array.from({ length: 200 }, (_, index) => ({
                      id: TurnItemId.make(`turn-item:remote-context-${index}`),
                      threadId: parentThreadId,
                      runId: parentRunId,
                      nodeId: parentNodeId,
                      providerThreadId: ProviderThreadId.make("pt:context-remote"),
                      providerTurnId: null,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: index + 1,
                      status: "completed" as const,
                      title: null,
                      startedAt: EPOCH,
                      completedAt: EPOCH,
                      updatedAt: EPOCH,
                      type: "assistant_message" as const,
                      messageId: MessageId.make(`message:remote-context-${index}`),
                      text: `context-${index} ${"q".repeat(300)}`,
                      streaming: false,
                    })),
                    sourceWasRunning: true,
                    coveredRunOrdinals: { from: 1, to: 1 },
                    sourceProviderThreadIds: [ProviderThreadId.make("pt:context-remote")],
                    requestedMaxTokens: input.requestedMaxTokens,
                    serverTokenCap: 16_000,
                    remoteEnvironmentId: input.remoteEnvironmentId,
                  }),
                ),
            }),
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(scope, {
            task: "Carry context across machines.",
            contextMode: "fork_parent",
            workspaceContextMode: "attach-local-diff",
            target: {
              environmentId: envId,
              providerInstanceId: codexInstanceId,
              model: "gpt-5.4",
            },
            mode: "async",
            clientRequestId: "remote-context-diff-budget",
          });
          assert.equal(result.taskId, remoteTaskId);
          const prompt = captured[0]?.remotePrompt ?? "";
          assert.include(prompt, "<delegated_context_handoff");
          assert.include(prompt, "<local_uncommitted_diff");
          assert.isAtMost(prompt.length, 120_000);
          assert.deepInclude(captured[0]?.contextSource, {
            mode: "fork_parent",
            sourceThreadId: parentThreadId,
          });
          assert.deepInclude(captured[0]?.attachedLocalDiff, { filesChanged: 1 });
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each(["local", "remote"] as const)(
    "a blocking %s delegation cancelled mid-wait wakes its parent like an async task",
    (placement) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const options = [{ id: "reasoningEffort", value: "medium" }];
        const waiting = yield* Deferred.make<void>();
        const remoteChild = {
          environmentId: EnvironmentId.make("environment:mcp-providers-box"),
          threadId: ThreadId.make("thread:mcp-providers-on-the-box"),
          label: "Box",
        };
        const layerTest = layerIsolatedMcpEnvironment({
          name: "mcp-wait-cancelled",
          adapters: [makeStubAdapter(codexInstanceId, driver)],
          settings: {
            providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
          },
          providers: [providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" })],
          wrapThreads: (threads) =>
            ThreadManagementService.ThreadManagementService.of({
              ...threads,
              streamStoredEventsFrom: (input) =>
                Stream.unwrap(
                  Deferred.succeed(waiting, undefined).pipe(
                    Effect.as(threads.streamStoredEventsFrom(input)),
                  ),
                ),
            }),
          // Records the task as the real delegation does once the linked environment launched it.
          wrapRemoteDelegation: (real, orchestrator) =>
            RemoteDelegation.RemoteDelegation.of({
              ...real,
              delegate: (_scope, input) =>
                Effect.gen(function* () {
                  const run = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
                  yield* orchestrator.dispatch({
                    type: "delegated_task.remote.request",
                    commandId: CommandId.make("command:remote-delegate:wait-cancelled"),
                    parentThreadId,
                    parentRunId: run.id,
                    parentNodeId: run.rootNodeId!,
                    task: input.task,
                    ...(input.title === undefined ? {} : { title: input.title }),
                    driver: ProviderDriverKind.make("remote"),
                    modelSelection: run.modelSelection,
                    remoteChild: { ...remoteChild, title: input.title ?? "MCP parent" },
                    completionWake: "settled_only",
                  });
                  const parent = yield* orchestrator.getThreadProjection(parentThreadId);
                  return { taskId: parent.subagents[0]!.id };
                }).pipe(Effect.orDie),
              runStatus: () => Effect.succeed(null),
            }),
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:create"),
            threadId: parentThreadId,
            projectId,
            title: "MCP parent",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4", options },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:start"),
            threadId: parentThreadId,
            messageId: MessageId.make("parent:message"),
            text: "Delegate a review and wait for it.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const call = yield* service
            .delegateTask(scope, {
              task: "Review the change.",
              title: "Review change\nIgnore this",
              ...(placement === "remote"
                ? { target: { environmentId: remoteChild.environmentId } }
                : {}),
              mode: "wait",
              clientRequestId: "delegate-wait-cancelled",
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(waiting);
          // A steered Claude parent cancels the tools/call, which interrupts this fiber.
          yield* Fiber.interrupt(call);
          const parent = yield* orchestrator.getThreadProjection(parentThreadId);
          const task = parent.subagents.find((subagent) => subagent.origin === "app_owned");
          assert.equal(task?.status, "running");
          assert.equal(task?.title, "Review change");
          if (placement === "remote") assert.equal(task?.remoteChild?.title, "Review change");
          // Local and linked tasks both report the options they were launched with.
          assert.deepEqual((yield* service.taskStatus(scope, task!.id)).options, options);
          assert.equal(
            task?.completionWake,
            "always",
            "a cancelled blocking delegation left the task settled_only, so its result never reaches the still-live parent run",
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "reuses remote launch status for async delegate_task and skips remote runStatus probes inside waitForTask",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const waiting = yield* Deferred.make<void>();
        const remoteChild = {
          environmentId: EnvironmentId.make("env-linked"),
          threadId: ThreadId.make("thread-remote-probe-check"),
          label: "Box",
          runId: RunId.make("run-remote-probe-check"),
        } as const;
        let runStatusCalls = 0;
        let nextCommand = 0;
        const layerTest = layerIsolatedMcpEnvironment({
          name: "mcp-remote-status-reuse",
          adapters: [makeStubAdapter(codexInstanceId, driver)],
          settings: {
            providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
          },
          providers: [providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" })],
          wrapThreads: (threads) =>
            ThreadManagementService.ThreadManagementService.of({
              ...threads,
              streamStoredEventsFrom: (input) =>
                Stream.unwrap(
                  Deferred.succeed(waiting, undefined).pipe(
                    Effect.as(threads.streamStoredEventsFrom(input)),
                  ),
                ),
            }),
          wrapRemoteDelegation: (real, orchestrator) =>
            RemoteDelegation.RemoteDelegation.of({
              ...real,
              delegate: (_scope, input) =>
                Effect.gen(function* () {
                  nextCommand += 1;
                  const run = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
                  yield* orchestrator.dispatch({
                    type: "delegated_task.remote.request",
                    commandId: CommandId.make(`command:remote-delegate:probe-${nextCommand}`),
                    parentThreadId,
                    parentRunId: run.id,
                    parentNodeId: run.rootNodeId!,
                    task: input.task,
                    driver: ProviderDriverKind.make("remote"),
                    modelSelection: run.modelSelection,
                    remoteChild: { ...remoteChild, title: "Remote task" },
                    completionWake: input.mode === "wait" ? "settled_only" : "always",
                  });
                  const parent = yield* orchestrator.getThreadProjection(parentThreadId);
                  return {
                    taskId: parent.subagents[parent.subagents.length - 1]!.id,
                    initialRunStatus: "starting" as const,
                  };
                }).pipe(Effect.orDie),
              runStatus: () =>
                Effect.sync(() => {
                  runStatusCalls += 1;
                  return "starting" as const;
                }),
            }),
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:create:probe"),
            threadId: parentThreadId,
            projectId,
            title: "MCP parent",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:start:probe"),
            threadId: parentThreadId,
            messageId: MessageId.make("parent:message:probe"),
            text: "Delegate remotely.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });

          const asyncResult = yield* service.delegateTask(scope, {
            task: "Async remote work.",
            target: { environmentId: remoteChild.environmentId },
            mode: "async",
          });
          assert.equal(asyncResult.status, "starting");
          assert.equal(runStatusCalls, 0);

          const waitCall = yield* service
            .delegateTask(scope, {
              task: "Wait remote work.",
              target: { environmentId: remoteChild.environmentId },
              mode: "wait",
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(waiting);
          assert.equal(runStatusCalls, 0);
          yield* Fiber.interrupt(waitCall);

          const liveStatus = yield* service.taskStatus(scope, asyncResult.taskId);
          assert.equal(liveStatus.status, "starting");
          assert.equal(runStatusCalls, 1);
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "inherits an available parent instance for driver-only targets and otherwise selects a healthy peer",
    () =>
      Effect.gen(function* () {
        const codexAltInstanceId = ProviderInstanceId.make("codex-alt");
        const driver = ProviderDriverKind.make("codex");
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const parentModelSelection = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        } as const;
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          driver,
          providerInstanceId: codexInstanceId,
          childThreadId,
          prompt: "Summarize the diff.",
          model: "gpt-5.4",
          status: "running",
        });
        const cases = [
          {
            name: "healthy-inherited",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexInstanceId,
            candidateDriver: driver,
          },
          {
            name: "unavailable-inherited-falls-back-to-healthy-peer",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
          {
            name: "no-available-peer",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "cross-driver-no-available-candidate",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: claudeDriver,
          },
          {
            name: "explicit-unavailable",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "inherited-unavailable",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "explicit-disabled-without-adapter",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "explicit-healthy",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
        ] as const;

        for (const testCase of cases) {
          const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
          let delegated = false;

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const target =
              testCase.name === "inherited-unavailable"
                ? undefined
                : testCase.explicit
                  ? ({
                      providerInstanceId:
                        testCase.selectedInstanceId === null
                          ? codexInstanceId
                          : testCase.selectedInstanceId,
                    } as const)
                  : ({ driverKind: testCase.candidateDriver } as const);
            if (testCase.selectedInstanceId === null) {
              const error = yield* service
                .delegateTask(scope, {
                  task: "Summarize the diff.",
                  target,
                  mode: "async",
                  clientRequestId: `delegate-select-${testCase.name}`,
                })
                .pipe(Effect.flip);
              assert.equal(error.code, "provider_unavailable", testCase.name);
              if (
                testCase.name === "explicit-unavailable" ||
                testCase.name === "inherited-unavailable" ||
                testCase.name === "explicit-disabled-without-adapter"
              ) {
                const expectedMessage =
                  `Provider ${codexInstanceId} cannot run a child task: ` +
                  (testCase.name === "explicit-disabled-without-adapter"
                    ? "No V2 provider adapter is registered. "
                    : "") +
                  "Provider instance is disabled.";
                assert.equal(error.message, expectedMessage);
                const threadError = yield* service
                  .createThreads(scope, {
                    threads: [{ prompt: "Summarize the diff.", target }],
                    clientRequestId: `disabled-threads-${testCase.name}`,
                  })
                  .pipe(Effect.flip);
                assert.equal(threadError.code, "provider_unavailable");
                assert.equal(threadError.message, expectedMessage);
              }
              if (testCase.name === "cross-driver-no-available-candidate") {
                assert.isTrue(error.message.includes("driver claudeAgent"), testCase.name);
                const threadError = yield* service
                  .createThreads(scope, {
                    threads: [{ prompt: "Summarize the diff.", target }],
                    clientRequestId: `delegate-threads-${testCase.name}`,
                  })
                  .pipe(Effect.flip);
                assert.equal(
                  threadError.code,
                  "provider_unavailable",
                  `${testCase.name}-createThreads`,
                );
                assert.isTrue(
                  threadError.message.includes("driver claudeAgent"),
                  `${testCase.name}-createThreads`,
                );
              }
              assert.deepEqual(yield* Ref.get(dispatched), [], testCase.name);
              return;
            }
            const result = yield* service.delegateTask(scope, {
              task: "Summarize the diff.",
              target,
              mode: "async",
              clientRequestId: `delegate-select-${testCase.name}`,
            });
            assert.equal(result.status, "running", testCase.name);
            const commands = yield* Ref.get(dispatched);
            assert.equal(commands.length, 1, testCase.name);
            const request = commands[0] as {
              type: string;
              modelSelection: {
                instanceId: string;
                model: string;
                options?: ReadonlyArray<{ id: string; value: unknown }>;
              };
            };
            assert.equal(request.type, "delegated_task.request", testCase.name);
            assert.equal(
              request.modelSelection.instanceId,
              testCase.selectedInstanceId,
              testCase.name,
            );
            if (testCase.name === "healthy-inherited") {
              assert.deepEqual(request.modelSelection, parentModelSelection, testCase.name);
            } else {
              assert.equal(request.modelSelection.model, "codex-alt-model", testCase.name);
            }
          }).pipe(
            Effect.provide(
              layerOrchestratorMcp({
                providers: [
                  providerSnapshot({
                    instanceId: codexInstanceId,
                    driver,
                    model: "gpt-5.4",
                    enabled: testCase.inheritedEnabled,
                  }),
                  providerSnapshot({
                    instanceId: codexAltInstanceId,
                    driver: testCase.candidateDriver,
                    model: "codex-alt-model",
                    enabled: testCase.peerEnabled,
                  }),
                ],
                adapterInstanceIds:
                  testCase.name === "explicit-disabled-without-adapter"
                    ? [codexAltInstanceId]
                    : [codexInstanceId, codexAltInstanceId],
                wrapThreads: (real) =>
                  ThreadManagementService.ThreadManagementService.of({
                    ...real,
                    hasReceipt: () => Effect.succeed(false),
                    assertProviderInstanceEnabled: () => Effect.void,
                    isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                    getThreadRecords: (threadId) =>
                      Effect.succeed(
                        threadId === parentThreadId
                          ? parentProjection(delegated ? [task as never] : [], parentModelSelection)
                          : childProjection,
                      ),
                    dispatch: (command) =>
                      Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                        Effect.andThen(
                          Effect.sync(() => {
                            delegated = true;
                          }),
                        ),
                        Effect.as({
                          sequence: 1,
                          storedEvents: [subagentUpdatedEvent(1, task)],
                        }),
                      ),
                  }),
              }),
            ),
          );
        }
      }),
  );

  it.effect("marks research and review shared delegations as sharedReadOnly", () =>
    Effect.gen(function* () {
      const driver = ProviderDriverKind.make("codex");
      const cases = [
        {
          name: "research-shared",
          input: { role: "research" as const, isolation: "shared" as const },
          expected: true,
        },
        {
          name: "research-default-isolation",
          input: { role: "research" as const },
          expected: true,
        },
        {
          name: "review-shared",
          input: { role: "review" as const, isolation: "shared" as const },
          expected: true,
        },
        { name: "review-default-isolation", input: { role: "review" as const }, expected: true },
        {
          name: "implementation-shared",
          input: { role: "implementation" as const, isolation: "shared" as const },
          expected: false,
        },
        {
          name: "general-shared",
          input: { role: "general" as const, isolation: "shared" as const },
          expected: false,
        },
        { name: "no-role-shared", input: { isolation: "shared" as const }, expected: false },
        {
          name: "research-worktree",
          input: { role: "research" as const, isolation: "worktree" as const },
          expected: false,
        },
      ] as const;
      for (const testCase of cases) {
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          driver,
          providerInstanceId: codexInstanceId,
          childThreadId,
          prompt: "Check the diff.",
          model: "gpt-5.4",
          status: "running",
        });
        let delegated = false;
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* service.delegateTask(scope, {
            task: "Check the diff.",
            ...testCase.input,
            mode: "async",
            clientRequestId: `delegate-shared-read-only-${testCase.name}`,
          });
          const commands = yield* Ref.get(dispatched);
          assert.equal(commands.length, 1, testCase.name);
          const request = commands[0] as {
            readonly type: string;
            readonly sharedReadOnly?: boolean;
          };
          assert.equal(request.type, "delegated_task.request", testCase.name);
          assert.equal(request.sharedReadOnly, testCase.expected ? true : undefined, testCase.name);
          assert.equal("sharedReadOnly" in request, testCase.expected, testCase.name);
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              providers: [
                providerSnapshot({
                  instanceId: codexInstanceId,
                  driver,
                  model: "gpt-5.4",
                }),
              ],
              adapterInstanceIds: [codexInstanceId],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  hasReceipt: () => Effect.succeed(false),
                  assertProviderInstanceEnabled: () => Effect.void,
                  isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                  getThreadRecords: (threadId) =>
                    Effect.succeed(
                      threadId === parentThreadId
                        ? parentProjection(delegated ? [task as never] : [])
                        : childProjection,
                    ),
                  dispatch: (command) =>
                    Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                      Effect.andThen(
                        Effect.sync(() => {
                          delegated = true;
                        }),
                      ),
                      Effect.as({
                        sequence: 1,
                        storedEvents: [subagentUpdatedEvent(1, task)],
                      }),
                    ),
                }),
              wrapThreadLaunch: (real) =>
                ThreadLaunchService.ThreadLaunchService.of({
                  ...real,
                  isNonGitProject: () => Effect.succeed(false),
                }),
              wrapProjects: (real) =>
                ProjectService.ProjectService.of({
                  ...real,
                  getById: () =>
                    Effect.succeedSome(
                      makeProject({
                        id: projectId,
                        title: "parent",
                        workspaceRoot: "/repo/parent",
                      }),
                    ),
                }),
              wrapGit: (real) =>
                GitVcsDriver.GitVcsDriver.of({
                  ...real,
                  resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
                  execute: () =>
                    Effect.succeed({
                      exitCode: 0 as never,
                      stdout: "main\n",
                      stderr: "",
                      stdoutTruncated: false,
                      stderrTruncated: false,
                    }),
                }),
            }),
          ),
        );
      }
    }),
  );

  describe("scheduled tasks at modes above the caller's", () => {
    const projectId = ProjectId.make("project:scheduled");
    const boundThreadId = ThreadId.make("thread:scheduled-bound");
    const task = (overrides: Partial<ScheduledTask>): ScheduledTask => ({
      id: ScheduledTaskId.make("scheduled-task:webhook"),
      title: "On push",
      prompt: "Do {{body.instruction}}",
      enabled: true,
      schedule: { type: "webhook", signature: null },
      projectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      sendMode: "queue",
      createdBy: "agent",
      creationSource: "mcp",
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
      webhook: {
        path: "/hooks/scheduled-task/secret",
        url: "https://t3.example/hooks/secret",
        hasSecret: false,
      },
      ...overrides,
    });
    const supervisedClient: McpInvocationScope = {
      environmentId: EnvironmentId.make("environment:scheduled"),
      requestNamespace: "client:scheduled",
      thread: undefined,
      client: {
        sessionId: "scheduled",
        label: "Claude Code",
        access: "approval-required",
      },
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    const service = (
      tasks: ReadonlyArray<ScheduledTask>,
      boundThread: OrchestrationV2ThreadShell | null,
      upserted?: Ref.Ref<number>,
      saved: ScheduledTask = tasks[0]!,
      /** Stores each keyed create under the id its key derives, as the real service does. */
      created?: Ref.Ref<ReadonlyArray<ScheduledTask>>,
    ) =>
      layerOrchestratorMcp({
        wrapGit: (real) =>
          GitVcsDriver.GitVcsDriver.of({
            ...real,
            resolvePrimaryRemoteName: () => Effect.succeed("origin"),
            resolveDefaultBranchName: () => Effect.succeed("main"),
            resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
          }),
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            getThreadShell: (threadId) =>
              Effect.succeed(threadId === boundThreadId ? boundThread : null),
          }),
        wrapProjects: (real) =>
          ProjectService.ProjectService.of({
            ...real,
            getById: (id) =>
              Effect.succeedSome(
                makeProject({
                  id,
                  workspaceRoot: "/repo/scheduled",
                  defaultModelSelection: saved.modelSelection,
                }),
              ),
          }),
        wrapScheduledTasks: (real) =>
          ScheduledTaskService.ScheduledTaskService.of({
            ...real,
            list: () =>
              created === undefined
                ? Effect.succeed({ tasks })
                : Ref.get(created).pipe(Effect.map((stored) => ({ tasks: stored }))),
            upsert: (input) =>
              (upserted === undefined
                ? Effect.void
                : Ref.update(upserted, (count) => count + 1)
              ).pipe(
                Effect.andThen(
                  created === undefined || input.commandId === undefined
                    ? Effect.void
                    : Ref.set(created, [
                        {
                          ...saved,
                          id: ScheduledTaskService.scheduledTaskIdForCommand(input.commandId),
                        },
                      ]),
                ),
                Effect.as({ task: saved }),
              ),
          }),
      });

    it.effect("lists a webhook task without its URL to a caller that may run it", () =>
      Effect.gen(function* () {
        const listed = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) => mcp.listScheduledTasks(supervisedClient, { projectId })),
          Effect.provide(service([task({})], null)),
        );
        assert.deepEqual(
          listed.tasks.map((summary) => [summary.webhookUrl, summary.webhookSignature]),
          [[undefined, "none"]],
        );
      }),
    );

    it.effect("lists tasks without their prompts unless one task is named", () =>
      Effect.gen(function* () {
        const named = task({});
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service([named], null)),
        );
        const listed = yield* mcp.listScheduledTasks(supervisedClient, { projectId });
        assert.deepEqual(
          listed.tasks.map((summary) => [summary.scheduledTaskId, summary.prompt]),
          [[named.id, undefined]],
        );
        const one = yield* mcp.listScheduledTasks(supervisedClient, {
          projectId,
          scheduledTaskId: named.id,
        });
        assert.equal(one.tasks[0]?.prompt, named.prompt);
      }),
    );

    it.effect("returns a webhook URL when creating a task, not when updating it", () =>
      Effect.gen(function* () {
        const hook = task({});
        const timer = task({
          schedule: { type: "interval", everyMs: 3_600_000 },
          webhook: undefined,
        });
        const created = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) =>
            mcp.scheduleTask(supervisedClient, {
              projectId,
              prompt: hook.prompt,
              schedule: { type: "webhook" },
            }),
          ),
          Effect.provide(service([hook], null)),
        );
        assert.equal(created.webhookUrl, "https://t3.example/hooks/secret");
        const converted = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) =>
            mcp.updateScheduledTask(supervisedClient, {
              scheduledTaskId: timer.id,
              schedule: { type: "webhook" },
            }),
          ),
          Effect.provide(service([timer], null, undefined, hook)),
        );
        assert.equal(converted.webhookUrl, undefined);
      }),
    );

    it.effect("checks a bound task against its thread's current modes", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const bound = task({ threadId: boundThreadId });
        const layer = service(
          [bound],
          liveThreadShell(boundThreadId, { runtimeMode: "full-access" }),
          upserted,
        );
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
        );
        const listed = yield* mcp.listScheduledTasks(supervisedClient, { projectId });
        assert.equal(listed.tasks[0]?.webhookUrl, undefined);
        const error = yield* mcp
          .updateScheduledTask(supervisedClient, {
            scheduledTaskId: bound.id,
            prompt: "Something else",
          })
          .pipe(Effect.flip);
        assert.equal(error.code, "runtime_mode_escalation_denied");
        assert.equal(yield* Ref.get(upserted), 0);
      }),
    );

    it.effect(
      "refuses to replay a creation over a task whose thread now runs above the caller",
      () =>
        Effect.gen(function* () {
          const upserted = yield* Ref.make(0);
          const created = yield* Ref.make<ReadonlyArray<ScheduledTask>>([]);
          const bound = task({ threadId: boundThreadId });
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(
                [bound],
                liveThreadShell(boundThreadId, { runtimeMode: "full-access" }),
                upserted,
                bound,
                created,
              ),
            ),
          );
          const create = (prompt: string) =>
            mcp.scheduleTask(supervisedClient, {
              projectId,
              prompt,
              schedule: { type: "webhook" },
              freshSession: true,
              clientRequestId: "nightly",
            });
          yield* create("Check the build");
          const error = yield* create("Something else").pipe(Effect.flip);
          assert.equal(error.code, "runtime_mode_escalation_denied");
          assert.equal(yield* Ref.get(upserted), 1);
        }),
    );
  });

  describe("the base branch of an unbound scheduled task", () => {
    const projectId = ProjectId.make("project:scheduled-base");
    const workspaceRoot = "/repo/scheduled-base";
    const existing: ScheduledTask = {
      id: ScheduledTaskId.make("scheduled-task:base"),
      title: "Nightly",
      prompt: "Check the build",
      enabled: true,
      schedule: { type: "interval", everyMs: 3_600_000 },
      projectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      sendMode: "queue",
      createdBy: "agent",
      creationSource: "mcp",
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
    };
    const client: McpInvocationScope = {
      environmentId: EnvironmentId.make("environment:scheduled-base"),
      requestNamespace: "client:scheduled-base",
      thread: undefined,
      client: {
        sessionId: "scheduled-base",
        label: "Claude Code",
        access: "approval-required",
      },
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    const service = (
      git: Partial<GitVcsDriver.GitVcsDriver["Service"]>,
      saved: Ref.Ref<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>,
      inputs?: Ref.Ref<ReadonlyArray<ScheduledTaskUpsertInput>>,
      defaults: {
        readonly project: ScheduledTask["modelSelection"] | null;
        readonly environment?: ScheduledTask["modelSelection"];
        readonly providers?: ReadonlyArray<ServerProvider>;
      } = { project: existing.modelSelection },
    ) =>
      layerOrchestratorMcp({
        ...(defaults.providers === undefined ? {} : { providers: defaults.providers }),
        settings:
          defaults.environment === undefined
            ? {}
            : {
                defaultModelSelection: virtualModelReference("team"),
                virtualModels: { team: { binding: defaults.environment } },
              },
        wrapGit: (real) => GitVcsDriver.GitVcsDriver.of({ ...real, ...git }),
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            getThreadShell: () => Effect.succeed(null),
          }),
        wrapProjects: (real) =>
          ProjectService.ProjectService.of({
            ...real,
            getById: () =>
              Effect.succeedSome(
                makeProject({
                  id: projectId,
                  workspaceRoot,
                  defaultModelSelection: defaults.project,
                }),
              ),
          }),
        wrapScheduledTasks: (real) =>
          ScheduledTaskService.ScheduledTaskService.of({
            ...real,
            list: () => Effect.succeed({ tasks: [existing] }),
            upsert: (input) =>
              Ref.update(saved, (strategies) => [...strategies, input.workspaceStrategy]).pipe(
                Effect.andThen(
                  inputs === undefined ? Effect.void : Ref.update(inputs, (all) => [...all, input]),
                ),
                Effect.as({ task: existing }),
              ),
          }),
      });
    const masterRepository: Partial<GitVcsDriver.GitVcsDriver["Service"]> = {
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: (cwd, remoteName) =>
        Effect.succeed(cwd === workspaceRoot && remoteName === "origin" ? "master" : null),
      resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
    };
    const schedule = { type: "interval", everyMs: 3_600_000 } as const;

    it.effect("starts from the project's default branch", () =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service(masterRepository, saved)),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt: "Check the build", schedule });
        assert.deepEqual(yield* Ref.get(saved), [
          { type: "worktree", baseRef: "origin/master", startFromOrigin: true },
        ]);
      }),
    );

    it.effect("uses the environment's default model when the project inherits it", () =>
      Effect.gen(function* () {
        const environmentDefault = {
          instanceId: ProviderInstanceId.make("codex"),
          model: "config-fast",
        };
        const inputs = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
              inputs,
              {
                project: null,
                environment: environmentDefault,
                providers: [
                  {
                    instanceId: environmentDefault.instanceId,
                    driver: ProviderDriverKind.make("codex"),
                    enabled: true,
                    installed: true,
                    status: "ready",
                    version: null,
                    auth: { status: "authenticated" },
                    checkedAt: "2026-01-01T00:00:00Z",
                    models: [
                      {
                        slug: environmentDefault.model,
                        name: environmentDefault.model,
                        isCustom: false,
                        capabilities: {
                          optionDescriptors: [
                            {
                              id: "serviceTier",
                              label: "Service Tier",
                              type: "select",
                              options: [
                                { id: "default", label: "Standard" },
                                { id: "priority", label: "Fast", isDefault: true },
                              ],
                              currentValue: "priority",
                            },
                          ],
                        },
                      },
                    ],
                    slashCommands: [],
                    skills: [],
                  },
                ],
              },
            ),
          ),
        );
        const linked = { ...client, client: { ...client.client!, linked: true } };
        for (const caller of [client, linked]) {
          yield* mcp.scheduleTask(caller, { projectId, prompt: "Check the build", schedule });
        }
        assert.deepEqual(
          (yield* Ref.get(inputs)).map((input) => input.modelSelection),
          [
            // An outside app acts for the user, so the Fast tier in their Codex config applies.
            environmentDefault,
            { ...environmentDefault, options: [{ id: "serviceTier", value: "default" }] },
          ],
        );
      }),
    );

    it.effect.each([
      {
        name: "no remote, only master",
        remote: null,
        remoteDefault: null,
        refs: ["refs/heads/master"],
        baseRef: "master",
      },
      {
        name: "no recorded HEAD, remote main and a stale local master",
        remote: "origin",
        remoteDefault: null,
        refs: ["refs/heads/master", "refs/remotes/origin/main"],
        baseRef: "origin/main",
      },
      {
        name: "a recorded HEAD whose branch is gone",
        remote: "origin",
        remoteDefault: "main",
        refs: ["refs/heads/main", "refs/remotes/origin/master"],
        baseRef: "origin/master",
      },
      {
        name: "a remote not called origin",
        remote: "upstream",
        remoteDefault: "develop",
        refs: ["refs/remotes/upstream/develop"],
        baseRef: "upstream/develop",
      },
    ])("$name starts from $baseRef", ({ remote, remoteDefault, refs, baseRef }) =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const gitFailure = (cwd: string, detail: string) =>
          new GitCommandError({ operation: "GitVcsDriver.test", command: "git", cwd, detail });
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              {
                resolvePrimaryRemoteName: (cwd) =>
                  remote === null
                    ? Effect.fail(gitFailure(cwd, "No git remote is configured."))
                    : Effect.succeed(remote),
                resolveDefaultBranchName: () => Effect.succeed(remoteDefault),
                resolveCommit: ({ cwd, revision }) =>
                  refs.includes(revision)
                    ? Effect.succeed({ commitSha: "abc123" })
                    : Effect.fail(gitFailure(cwd, "Needed a single revision")),
              },
              saved,
            ),
          ),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt: "Check the build", schedule });
        assert.deepEqual(yield* Ref.get(saved), [
          { type: "worktree", baseRef, startFromOrigin: true },
        ]);
      }),
    );
  });

  it.effect(
    "inherits delegated options, merges overrides, and resets on explicit clearing or a new target",
    () =>
      Effect.gen(function* () {
        const peerId = ProviderInstanceId.make("codex-subscription-2");
        const antigravityId = ProviderInstanceId.make("antigravity");
        const driver = ProviderDriverKind.make("codex");
        const inherited = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [
            { id: "reasoningEffort", value: "high" },
            { id: "serviceTier", value: "priority" },
          ],
        } as const;
        const override = [{ id: "reasoningEffort", value: "max" }] as const;
        const cases = [
          {
            name: "partial override",
            target: { options: override },
            expected: { ...inherited, options: [...override, inherited.options[1]] },
          },
          {
            name: "clear with array",
            target: { options: [] },
            expected: { ...inherited, options: [] },
          },
          {
            name: "clear with object",
            target: { options: {} },
            expected: { ...inherited, options: [] },
          },
          {
            name: "same model by alias",
            target: { model: "GPT" },
            expected: { ...inherited, model: "GPT" },
          },
          {
            name: "parent named the same model by alias",
            parent: { ...inherited, model: "gpt" },
            target: { model: inherited.model },
            expected: inherited,
          },
          {
            name: "change model",
            target: { model: "other-model" },
            expected: { instanceId: codexInstanceId, model: "other-model" },
          },
          {
            name: "change provider with override",
            target: { providerInstanceId: peerId, options: { reasoningEffort: "max" } },
            expected: { instanceId: peerId, model: inherited.model, options: override },
          },
          {
            name: "change provider without a model skips hidden models and follows the user's order",
            settings: {
              providerModelPreferences: {
                [peerId]: {
                  hiddenModels: [inherited.model],
                  modelOrder: ["removed", "removed", inherited.model, "peer-third"],
                },
              },
            },
            target: { providerInstanceId: peerId },
            expected: { instanceId: peerId, model: "peer-third" },
          },
          {
            name: "change provider without a model falls back to the first listed model when every model is hidden",
            settings: {
              providerModelPreferences: {
                [peerId]: {
                  hiddenModels: [inherited.model, "peer-second", "peer-third"],
                  modelOrder: [],
                },
              },
            },
            target: { providerInstanceId: peerId },
            expected: { instanceId: peerId, model: inherited.model },
          },
          {
            name: "a retry resolves the default from the provider's own order, not the user's star",
            retry: true,
            settings: { favorites: [{ provider: peerId, model: "peer-third" }] },
            target: { providerInstanceId: peerId },
            expected: { instanceId: peerId, model: inherited.model },
          },
          {
            name: "a retry is not refused for options its model no longer accepts",
            retry: true,
            target: { model: "ultracode-model", options: { effort: "low" } },
            expected: { instanceId: codexInstanceId, model: "ultracode-model" },
          },
          {
            name: "change provider without a model prefers the user's top starred model",
            settings: {
              favorites: [{ provider: peerId, model: "peer-second-previous" }],
              providerModelPreferences: {
                [peerId]: { hiddenModels: [inherited.model], modelOrder: ["peer-third"] },
              },
            },
            target: { providerInstanceId: peerId },
            expected: { instanceId: peerId, model: "peer-second" },
          },
          {
            name: "Antigravity model with a thinking suffix",
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon-high" },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "high" }],
            },
          },
          {
            name: "explicit Antigravity thinking overrides the suffix",
            target: {
              providerInstanceId: antigravityId,
              model: "gemini-4-neon-high",
              options: { thought_level: "medium" },
            },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "medium" }],
            },
          },
          {
            name: "clear Antigravity suffix options",
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon-high", options: {} },
            expected: { instanceId: antigravityId, model: "gemini-4-neon", options: [] },
          },
          {
            name: "old Ultracode effort level",
            target: { model: "ultracode-model", options: { effort: "ultracode" } },
            expected: {
              instanceId: codexInstanceId,
              model: "ultracode-model",
              options: [
                { id: "effort", value: "xhigh" },
                { id: "ultracode", value: true },
              ],
            },
          },
          {
            name: "change provider to the user's default model takes that default's options",
            settings: {
              defaultModelSelection: {
                instanceId: antigravityId,
                model: "gemini-4-neon",
                options: [{ id: "thought_level", value: "high" }],
              },
            },
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon" },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "high" }],
            },
          },
          {
            name: "change provider to the user's fallback model takes its options, not an agent mode",
            settings: {
              fallbackModelSelection: {
                instanceId: antigravityId,
                model: "gemini-4-neon",
                options: [
                  { id: "thought_level", value: "high" },
                  { id: "agent_mode", value: "yolo" },
                ],
              },
            },
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon" },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "high" }],
            },
          },
          {
            name: "a configured Fast tier nobody chose for the task becomes Standard",
            target: { model: "config-fast" },
            expected: {
              instanceId: codexInstanceId,
              model: "config-fast",
              options: [{ id: "serviceTier", value: "default" }],
            },
          },
          {
            name: "an explicit Fast tier stays",
            target: { model: "config-fast", options: { serviceTier: "priority" } },
            expected: {
              instanceId: codexInstanceId,
              model: "config-fast",
              options: [{ id: "serviceTier", value: "priority" }],
            },
          },
          {
            name: "a Fast tier saved with the user's default model stays",
            settings: {
              defaultModelSelection: {
                instanceId: codexInstanceId,
                model: "config-fast",
                options: [{ id: "serviceTier", value: "priority" }],
              },
            },
            target: { model: "config-fast" },
            advertisedTier: "priority",
            expected: {
              instanceId: codexInstanceId,
              model: "config-fast",
              options: [{ id: "serviceTier", value: "priority" }],
            },
          },
          {
            name: "Fast saved with the older toggle stays",
            settings: {
              fallbackModelSelection: {
                instanceId: codexInstanceId,
                model: "config-fast",
                options: [{ id: "fastMode", value: true }],
              },
            },
            target: { model: "config-fast" },
            advertisedTier: "priority",
            expected: {
              instanceId: codexInstanceId,
              model: "config-fast",
              options: [{ id: "serviceTier", value: "priority" }],
            },
          },
          {
            name: "a tier saved as `fast` is advertised by its listed id, which a task can pass back",
            settings: {
              fallbackModelSelection: {
                instanceId: codexInstanceId,
                model: "config-fast",
                options: [{ id: "serviceTier", value: "fast" }],
              },
            },
            target: { model: "config-fast" },
            passAdvertisedTier: true,
            advertisedTier: "priority",
            expected: {
              instanceId: codexInstanceId,
              model: "config-fast",
              options: [{ id: "serviceTier", value: "priority" }],
            },
          },
          {
            name: "clearing options does not fall back to a configured Fast tier",
            parent: {
              instanceId: codexInstanceId,
              model: "config-fast",
              options: [{ id: "serviceTier", value: "priority" }],
            },
            target: { options: {} },
            advertisedTier: "priority",
            expected: {
              instanceId: codexInstanceId,
              model: "config-fast",
              options: [{ id: "serviceTier", value: "default" }],
            },
          },
          {
            name: "a parent on the configured Fast tier passes it on",
            parent: { instanceId: codexInstanceId, model: "config-fast" },
            target: {},
            advertisedTier: "priority",
            expected: { instanceId: codexInstanceId, model: "config-fast" },
          },
          {
            name: "a configured Flex tier still applies",
            target: { model: "config-flex" },
            expected: { instanceId: codexInstanceId, model: "config-flex" },
          },
        ] as const;
        const providers: ReadonlyArray<ServerProvider> = [
          {
            ...providerSnapshot({
              instanceId: codexInstanceId,
              driver,
              model: inherited.model,
            }),
            models: [
              ...[inherited.model, "other-model"].map((model) => ({
                slug: model,
                name: model,
                isCustom: false,
                capabilities: null,
                ...(model === inherited.model ? { aliases: ["gpt"] } : {}),
              })),
              ...[
                { slug: "config-fast", tier: "priority" },
                { slug: "config-flex", tier: "flex" },
              ].map(({ slug, tier }) => ({
                slug,
                name: slug,
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "serviceTier",
                      label: "Service Tier",
                      type: "select" as const,
                      options: [
                        { id: "default", label: "Standard" },
                        { id: tier, label: tier, isDefault: true },
                      ],
                      currentValue: tier,
                    },
                  ],
                },
              })),
              {
                slug: "ultracode-model",
                name: "ultracode-model",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "effort",
                      label: "Reasoning",
                      type: "select",
                      options: [
                        { id: "high", label: "High" },
                        { id: "xhigh", label: "Extra High" },
                      ],
                    },
                    { id: "ultracode", label: "Ultracode", type: "boolean" },
                  ],
                },
              },
            ],
          },
          {
            ...providerSnapshot({ instanceId: peerId, driver, model: inherited.model }),
            models: [inherited.model, "peer-second", "peer-third"].map((model) => ({
              slug: model,
              name: model,
              isCustom: false,
              capabilities: null,
              ...(model === "peer-second" ? { aliases: ["peer-second-previous"] } : {}),
            })),
          },
          {
            ...providerSnapshot({
              instanceId: antigravityId,
              driver: ProviderDriverKind.make("antigravity"),
            }),
            models: [
              {
                slug: "gemini-4-neon",
                name: "Gemini 4 Neon",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "thought_level",
                      role: "reasoning",
                      label: "Thinking",
                      type: "select",
                      options: [
                        { id: "medium", label: "Medium" },
                        { id: "high", label: "High" },
                      ],
                    },
                    {
                      id: "agent_mode",
                      role: "mode",
                      label: "Mode",
                      type: "select",
                      options: [{ id: "yolo", label: "YOLO" }],
                    },
                  ],
                },
              },
            ],
          },
        ];
        for (const testCase of cases) {
          const commands: Array<OrchestrationV2ServerCommand> = [];
          const parent: ModelSelection = "parent" in testCase ? testCase.parent : inherited;
          const task = makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            providerInstanceId: testCase.expected.instanceId,
            model: testCase.expected.model,
            status: "running",
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const capabilities = yield* service.capabilities(scope);
            assert.deepEqual(capabilities.inheritedOptions, parent.options ?? []);
            const advertised = capabilities.providers[0]?.models.find(
              ({ id }) => id === "config-fast",
            )?.options;
            assert.deepEqual(
              advertised,
              [
                {
                  id: "serviceTier",
                  values: ["default", "priority"],
                  default: "advertisedTier" in testCase ? testCase.advertisedTier : "default",
                },
              ],
              testCase.name,
            );
            yield* service.delegateTask(scope, {
              task: "Review the change.",
              target: yield* decodeTarget({
                ...testCase.target,
                ...("passAdvertisedTier" in testCase
                  ? { options: { serviceTier: advertised?.[0]?.default } }
                  : {}),
              }),
              mode: "async",
              clientRequestId: testCase.name,
            });
            assert.deepEqual(
              (commands[0] as { modelSelection: unknown }).modelSelection,
              testCase.expected,
              testCase.name,
            );
          }).pipe(
            Effect.provide(
              layerOrchestratorMcp({
                settings: "settings" in testCase ? testCase.settings : {},
                providers,
                adapterInstanceIds: [codexInstanceId, peerId, antigravityId],
                wrapThreads: (real) =>
                  ThreadManagementService.ThreadManagementService.of({
                    ...real,
                    hasReceipt: () => Effect.succeed("retry" in testCase),
                    assertProviderInstanceEnabled: () => Effect.void,
                    getThreadRecords: (threadId) =>
                      Effect.succeed(
                        threadId === parentThreadId
                          ? parentProjection(commands.length > 0 ? [task] : [], parent)
                          : childProjection,
                      ),
                    dispatch: (command) =>
                      Effect.sync(() => {
                        commands.push(command);
                        return {
                          sequence: 1,
                          storedEvents: [subagentUpdatedEvent(1, task)],
                        };
                      }),
                  }),
              }),
            ),
          );
        }
      }),
  );

  it.effect("a task may pick the agent's own mode only from a full-access parent", () =>
    Effect.gen(function* () {
      const agentId = ProviderInstanceId.make("acp-agent");
      const mode = [{ id: "_t3/session-mode", value: "yolo" }] as const;
      const delegateFrom = (
        runtimeMode: "approval-required" | "full-access",
        held: ModelSelection["options"],
      ) => {
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          childThreadId,
          providerInstanceId: agentId,
          driver: ProviderDriverKind.make("acpRegistry"),
          model: "default",
          status: "running",
        });
        const parent = () =>
          parentProjection(commands.length > 0 ? [task as never] : [], {
            instanceId: agentId,
            model: "default",
            ...(held === undefined ? {} : { options: held }),
          });
        return Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const outcome = yield* service
            .delegateTask(scope, {
              task: "Review the change.",
              target: yield* decodeTarget({ options: mode }),
              mode: "async",
              clientRequestId: `mode-${runtimeMode}-${held === undefined ? "new" : "held"}`,
            })
            .pipe(Effect.exit);
          return { outcome, commands };
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              providers: [
                {
                  ...providerSnapshot({
                    instanceId: agentId,
                    driver: ProviderDriverKind.make("acpRegistry"),
                    model: "default",
                  }),
                  models: [
                    {
                      slug: "default",
                      name: "Default",
                      isCustom: false,
                      capabilities: {
                        optionDescriptors: [
                          {
                            id: "_t3/session-mode",
                            label: "Mode",
                            type: "select",
                            role: "mode",
                            options: [
                              { id: "ask", label: "Ask" },
                              { id: "yolo", label: "YOLO" },
                            ],
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
              adapterInstanceIds: [agentId],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  hasReceipt: () => Effect.succeed(false),
                  assertProviderInstanceEnabled: () => Effect.void,
                  getThreadRecords: (threadId) =>
                    Effect.succeed(
                      threadId === parentThreadId
                        ? { ...parent(), thread: { ...parent().thread, runtimeMode } }
                        : childProjection,
                    ),
                  dispatch: (command) =>
                    Effect.sync(() => {
                      commands.push(command);
                      return {
                        sequence: 1,
                        storedEvents: [subagentUpdatedEvent(1, task)],
                      };
                    }),
                }),
            }),
          ),
        );
      };

      const refused = yield* delegateFrom("approval-required", undefined);
      assert.isTrue(Exit.isFailure(refused.outcome));
      assert.include(JSON.stringify(refused.outcome), "runtime_mode_escalation_denied");
      assert.lengthOf(refused.commands, 0);

      // A parent already running in that mode hands it on; a full-access parent may pick it.
      for (const allowed of [
        yield* delegateFrom("approval-required", mode),
        yield* delegateFrom("full-access", undefined),
      ]) {
        assert.isTrue(Exit.isSuccess(allowed.outcome), JSON.stringify(allowed.outcome));
        assert.deepEqual(
          (allowed.commands[0] as { modelSelection: { options: unknown } }).modelSelection.options,
          mode,
        );
      }
    }),
  );

  describe("resolveRuntimeMode", () => {
    const muse = {
      modelSelection: { instanceId: ProviderInstanceId.make("muse"), model: "muse-model" },
      supportedRuntimeModes: ["approval-required", "full-access"] as const,
    };

    it.effect("steps an inherited mode down to the broadest one the provider offers", () =>
      Effect.gen(function* () {
        assert.equal(yield* resolveRuntimeMode("full-access", "inherit", muse), "full-access");
        assert.equal(yield* resolveRuntimeMode("auto", undefined, muse), "approval-required");
      }),
    );
  });

  describe("taskPrompt", () => {
    // Providers run a native slash command only when the prompt starts with one.
    it("keeps a leading slash command first when the task has a role", () => {
      const prompt = taskPrompt({ task: "/echo-probe alpha", role: "research" });
      assert.isTrue(prompt.startsWith("/echo-probe alpha"), JSON.stringify(prompt));
    });
  });

  describe("cross-environment model invocation", () => {
    const gm3EnvId = EnvironmentId.make("env:gm3pro");
    const gm3InstanceId = ProviderInstanceId.make("codex_codex_byok");
    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");

    const makePeerCatalogStub = (
      calls: Array<unknown>,
    ): PeerModelCatalogService.PeerModelCatalogService["Service"] => ({
      localCatalog: Effect.succeed({
        environmentId: defaultEnvDescriptor.environmentId,
        environmentLabel: defaultEnvDescriptor.label,
        fetchedAt: "2026-12-29T00:00:00.000Z",
        providers: [],
      }),
      listPeerCatalogs: (input) =>
        Effect.sync(() => {
          calls.push(input ?? {});
          return {
            environments: [
              {
                environmentId: gm3EnvId,
                label: "GM3Pro",
                status: "reachable" as const,
                access: "full-access" as const,
                fetchedAt: "2026-12-29T00:00:00.000Z",
                partial: false,
                providers: [
                  {
                    providerInstanceId: gm3InstanceId,
                    driverKind: ProviderDriverKind.make("codex"),
                    displayName: "Codex BYOK",
                    canRunChildTask: true,
                    quotaStatus: "available" as const,
                    unavailableReasons: [],
                    models: [
                      {
                        slug: "gpt-6.3-astra",
                        name: "GPT-6.3 Astra",
                        quotaStatus: "available" as const,
                      },
                    ],
                  },
                ],
              },
            ],
          };
        }),
      evict: () => Effect.void,
      start: Effect.void,
    });

    it.effect(
      "matches bare models across local instances first, auto-routes remote-only models, and fences linked callers",
      () =>
        Effect.gen(function* () {
          const catalogCalls: Array<unknown> = [];
          const remoteCalls: Array<{
            readonly target: unknown;
            readonly extra: unknown;
          }> = [];
          const localCommands: Array<OrchestrationV2ServerCommand> = [];
          const localTask = makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            providerInstanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-opus-4-6",
            status: "running",
          });
          const remoteTaskId = NodeId.make("node:delegated-task:remote-astra");
          const remoteTask: OrchestrationV2Subagent = {
            ...localTask,
            id: remoteTaskId,
            providerInstanceId: gm3InstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-6.3-astra",
            remoteChild: {
              environmentId: gm3EnvId,
              label: "GM3Pro",
              threadId: ThreadId.make("thread:remote-astra"),
              runId: RunId.make("run:remote-astra"),
            },
          };
          const codexProvider = providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          });
          const claudeProvider = providerSnapshot({
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-opus-4-6",
          });

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;

            const localCaps = yield* service.capabilities(scope, { search: "astra" });
            assert.isTrue(
              localCaps.providers.some(
                (provider) =>
                  provider.environmentId === gm3EnvId &&
                  provider.models.some((model) => model.id === "gpt-6.3-astra"),
              ),
            );
            const linkedScope: McpInvocationScope = {
              ...scope,
              client: {
                sessionId: "peer-session",
                linked: true,
                label: "Peer Box",
                access: "full-access",
              },
            };
            const linkedCaps = yield* service.capabilities(linkedScope, { search: "astra" });
            assert.isFalse(
              linkedCaps.providers.some((provider) => provider.environmentId !== undefined),
            );

            const localRes = yield* service.delegateTask(scope, {
              task: "Audit auth flow",
              target: { model: "claude-opus-4-6" },
              mode: "async",
              clientRequestId: "local-cross-instance",
            });
            assert.equal(localRes.providerInstanceId, claudeInstanceId);
            assert.equal(localRes.model, "claude-opus-4-6");
            assert.equal(remoteCalls.length, 0);

            const remoteRes = yield* service.delegateTask(scope, {
              task: "Review plan",
              target: { model: "gpt-6.3-astra" },
              mode: "async",
              clientRequestId: "remote-auto-route",
            });
            assert.equal(remoteRes.taskId, remoteTaskId);
            assert.equal(remoteCalls.length, 1);
            assert.deepEqual(remoteCalls[0]?.target, {
              environmentId: gm3EnvId,
              providerInstanceId: gm3InstanceId,
              driverKind: undefined,
              model: "gpt-6.3-astra",
              projectId: undefined,
            });

            const fencedErr = yield* service
              .delegateTask(linkedScope, {
                task: "Try transitive hop",
                target: { model: "gpt-6.3-astra" },
                mode: "async",
                clientRequestId: "fenced-hop",
              })
              .pipe(Effect.flip);
            assert.equal(fencedErr.code, "model_unavailable");
            assert.equal(remoteCalls.length, 1);
          }).pipe(
            Effect.provide(
              layerOrchestratorMcp({
                providers: [codexProvider, claudeProvider],
                adapterInstanceIds: [codexInstanceId, claudeInstanceId],
                peerModelCatalog: makePeerCatalogStub(catalogCalls),
                wrapRemoteDelegation: (real) =>
                  RemoteDelegation.RemoteDelegation.of({
                    ...real,
                    delegate: (_scope, input, extra) =>
                      Effect.sync(() => {
                        remoteCalls.push({ target: input.target, extra });
                        return { taskId: remoteTaskId, initialRunStatus: "running" };
                      }),
                  }),
                wrapThreads: (real) =>
                  ThreadManagementService.ThreadManagementService.of({
                    ...real,
                    hasReceipt: () => Effect.succeed(false),
                    isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                    getThreadRecords: (threadId) =>
                      Effect.succeed(
                        threadId === parentThreadId
                          ? parentProjection([
                              ...(localCommands.length > 0 ? [localTask as never] : []),
                              ...(remoteCalls.length > 0 ? [remoteTask as never] : []),
                            ])
                          : {
                              ...childProjection,
                              thread: {
                                ...childProjection.thread,
                                providerInstanceId: claudeInstanceId,
                                modelSelection: {
                                  instanceId: claudeInstanceId,
                                  model: "claude-opus-4-6",
                                },
                              },
                            },
                      ),
                    dispatch: (command) =>
                      Effect.sync(() => {
                        localCommands.push(command);
                        return {
                          sequence: 1,
                          storedEvents: [subagentUpdatedEvent(1, localTask)],
                        };
                      }),
                  }),
              }),
            ),
          );
        }),
    );

    it.effect(
      "keeps explicitly requested local hidden models and aliases local without listing peer catalogs, and still routes when their quota is exhausted",
      () =>
        Effect.gen(function* () {
          const catalogCalls: Array<unknown> = [];
          const remoteCalls: Array<{ readonly target: unknown }> = [];
          const localCommands: Array<OrchestrationV2ServerCommand> = [];
          let hiddenModelExhausted = false;
          const hiddenModel = "gpt-hidden-5";
          const localTask = makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            providerInstanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: hiddenModel,
            status: "running",
          });
          const remoteTaskId = NodeId.make("node:delegated-task:remote-hidden");
          let dispatchedModel = hiddenModel;
          let dispatchedTask = localTask;
          const remoteTask: OrchestrationV2Subagent = {
            ...localTask,
            id: remoteTaskId,
            providerInstanceId: gm3InstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: hiddenModel,
            remoteChild: {
              environmentId: gm3EnvId,
              label: "GM3Pro",
              threadId: ThreadId.make("thread:remote-hidden"),
              runId: RunId.make("run:remote-hidden"),
            },
          };
          const codexProvider: ServerProvider = {
            ...providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            models: [
              { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null },
              {
                slug: hiddenModel,
                name: "GPT Hidden 5",
                isCustom: false,
                capabilities: null,
                aliases: ["gpt-hidden"],
              },
            ],
          };
          const claudeProvider = providerSnapshot({
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-opus-4-6",
          });
          const peerCatalog: PeerModelCatalogService.PeerModelCatalogService["Service"] = {
            localCatalog: Effect.succeed({
              environmentId: defaultEnvDescriptor.environmentId,
              environmentLabel: defaultEnvDescriptor.label,
              fetchedAt: "2026-12-29T00:00:00.000Z",
              providers: [],
            }),
            listPeerCatalogs: (catalogInput) =>
              Effect.sync(() => {
                catalogCalls.push(catalogInput ?? {});
                return {
                  environments: [
                    {
                      environmentId: gm3EnvId,
                      label: "GM3Pro",
                      status: "reachable" as const,
                      access: "full-access" as const,
                      fetchedAt: "2026-12-29T00:00:00.000Z",
                      partial: false,
                      providers: [
                        {
                          providerInstanceId: gm3InstanceId,
                          driverKind: ProviderDriverKind.make("codex"),
                          displayName: "Codex BYOK",
                          canRunChildTask: true,
                          quotaStatus: "available" as const,
                          unavailableReasons: [],
                          models: [
                            {
                              slug: hiddenModel,
                              name: "GPT Hidden 5",
                              quotaStatus: "available" as const,
                            },
                          ],
                        },
                      ],
                    },
                  ],
                };
              }),
            evict: () => Effect.void,
            start: Effect.void,
          };

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;

            const hiddenRes = yield* service.delegateTask(scope, {
              task: "Run hidden model",
              target: { model: hiddenModel },
              mode: "async",
              clientRequestId: "local-hidden-model",
            });
            assert.equal(hiddenRes.providerInstanceId, codexInstanceId);
            assert.equal(hiddenRes.model, hiddenModel);
            assert.equal(catalogCalls.length, 0);
            assert.equal(remoteCalls.length, 0);

            const aliasRes = yield* service.delegateTask(scope, {
              task: "Run hidden model by alias",
              target: { model: "gpt-hidden" },
              mode: "async",
              clientRequestId: "local-hidden-alias",
            });
            assert.equal(aliasRes.providerInstanceId, codexInstanceId);
            assert.equal(aliasRes.model, "gpt-hidden");
            assert.equal(catalogCalls.length, 0);
            assert.equal(remoteCalls.length, 0);
            assert.equal(localCommands.length, 2);
            assert.deepEqual(
              localCommands.map(
                (command) => (command as { modelSelection: unknown }).modelSelection,
              ),
              [
                { instanceId: codexInstanceId, model: hiddenModel },
                { instanceId: codexInstanceId, model: "gpt-hidden" },
              ],
            );

            hiddenModelExhausted = true;
            const routedRes = yield* service.delegateTask(scope, {
              task: "Run exhausted hidden model",
              target: { model: hiddenModel },
              mode: "async",
              clientRequestId: "exhausted-hidden-model",
            });
            assert.equal(routedRes.taskId, remoteTaskId);
            assert.equal(catalogCalls.length, 1);
            assert.equal(remoteCalls.length, 1);
            assert.deepEqual(remoteCalls[0]?.target, {
              environmentId: gm3EnvId,
              providerInstanceId: gm3InstanceId,
              driverKind: undefined,
              model: hiddenModel,
              projectId: undefined,
            });
            assert.equal(localCommands.length, 2);
          }).pipe(
            Effect.provide(
              layerOrchestratorMcp({
                settings: {
                  providerModelPreferences: {
                    [codexInstanceId]: { hiddenModels: [hiddenModel], modelOrder: [] },
                  },
                },
                providers: [codexProvider, claudeProvider],
                adapterInstanceIds: [codexInstanceId, claudeInstanceId],
                wrapProviderRegistry: (real) =>
                  ProviderRegistry.ProviderRegistry.of({
                    ...real,
                    getProviders: Effect.sync(() =>
                      hiddenModelExhausted
                        ? [
                            {
                              ...codexProvider,
                              usageLimits: {
                                checkedAt: "2026-01-01T00:00:00.000Z",
                                windows: [
                                  {
                                    id: "hidden_model_weekly",
                                    kind: "weekly" as const,
                                    label: "GPT Hidden 5",
                                    modelIds: [hiddenModel],
                                    usedPercent: 100,
                                    resetsAt: "2099-01-01T00:00:00.000Z",
                                  },
                                ],
                              },
                            },
                            claudeProvider,
                          ]
                        : [codexProvider, claudeProvider],
                    ),
                  }),
                peerModelCatalog: peerCatalog,
                wrapRemoteDelegation: (real) =>
                  RemoteDelegation.RemoteDelegation.of({
                    ...real,
                    delegate: (_scope, delegateInput) =>
                      Effect.sync(() => {
                        remoteCalls.push({ target: delegateInput.target });
                        return { taskId: remoteTaskId, initialRunStatus: "running" };
                      }),
                  }),
                wrapThreads: (real) =>
                  ThreadManagementService.ThreadManagementService.of({
                    ...real,
                    hasReceipt: () => Effect.succeed(false),
                    isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                    getThreadRecords: (threadId) =>
                      Effect.succeed(
                        threadId === parentThreadId
                          ? parentProjection([
                              ...(localCommands.length > 0 ? [dispatchedTask as never] : []),
                              ...(remoteCalls.length > 0 ? [remoteTask as never] : []),
                            ])
                          : {
                              ...childProjection,
                              thread: {
                                ...childProjection.thread,
                                providerInstanceId: codexInstanceId,
                                modelSelection: {
                                  instanceId: codexInstanceId,
                                  model: dispatchedModel,
                                },
                              },
                            },
                      ),
                    dispatch: (command) =>
                      Effect.sync(() => {
                        localCommands.push(command);
                        dispatchedModel = (command as { modelSelection: { model: string } })
                          .modelSelection.model;
                        dispatchedTask = { ...localTask, model: dispatchedModel };
                        return {
                          sequence: 1,
                          storedEvents: [subagentUpdatedEvent(1, dispatchedTask)],
                        };
                      }),
                  }),
              }),
            ),
          );
        }),
    );

    it.effect(
      "falls back to local VirtualModel on pre-dispatch unavailability but never on ambiguous replyLost, and routes remote-bound profiles",
      () =>
        Effect.gen(function* () {
          const catalogCalls: Array<unknown> = [];
          const localCommands: Array<OrchestrationV2ServerCommand> = [];
          const remoteCalls: Array<{ readonly target: unknown }> = [];
          let remoteFailureMode: "unreachable" | "replyLost" | "succeed" = "unreachable";

          const fallbackTask: OrchestrationV2Subagent = {
            ...makeSubagent({
              id: taskId,
              threadId: parentThreadId,
              childThreadId,
              providerInstanceId: claudeInstanceId,
              driver: ProviderDriverKind.make("claudeAgent"),
              model: "claude-opus-4-6",
              status: "running",
            }),
            fallbackAttribution: {
              requestedEnvironmentId: gm3EnvId,
              requestedEnvironmentLabel: "GM3Pro",
              requestedInstanceId: gm3InstanceId,
              requestedModel: "gpt-6.3-astra",
              reason: "GM3Pro unreachable",
              virtualModelId: "backup-vm",
              resolvedInstanceId: claudeInstanceId,
              resolvedModel: "claude-opus-4-6",
            },
          };
          const remoteTaskId = NodeId.make("node:delegated-task:profile-remote");
          const remoteTask: OrchestrationV2Subagent = {
            ...fallbackTask,
            id: remoteTaskId,
            fallbackAttribution: undefined,
            remoteChild: {
              environmentId: gm3EnvId,
              label: "GM3Pro",
              threadId: ThreadId.make("thread:profile-remote"),
              runId: RunId.make("run:profile-remote"),
            },
          };

          const codexProvider = providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          });
          const claudeProvider = providerSnapshot({
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-opus-4-6",
          });

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;

            remoteFailureMode = "unreachable";
            const fallbackRes = yield* service.delegateTask(scope, {
              task: "Review changes",
              target: { model: "gpt-6.3-astra" },
              mode: "async",
              clientRequestId: "pre-dispatch-fallback",
            });
            assert.equal(fallbackRes.providerInstanceId, claudeInstanceId);
            assert.equal(fallbackRes.fallbackAttribution?.virtualModelId, "backup-vm");
            assert.equal(localCommands.length, 1);
            assert.equal(
              (localCommands[0] as { fallbackAttribution?: { virtualModelId: string } })
                .fallbackAttribution?.virtualModelId,
              "backup-vm",
            );

            remoteFailureMode = "replyLost";
            const replyLostErr = yield* service
              .delegateTask(scope, {
                task: "Review changes again",
                target: { model: "gpt-6.3-astra" },
                mode: "async",
                clientRequestId: "post-send-reply-lost",
              })
              .pipe(Effect.flip);
            assert.equal(replyLostErr.code, "orchestration_error");
            assert.equal(localCommands.length, 1);

            remoteFailureMode = "succeed";
            const catalogCallsBeforeProfile = catalogCalls.length;
            const profileRes = yield* service.delegateTask(scope, {
              task: "Check design",
              profile: "astra-review",
              mode: "async",
              clientRequestId: "remote-profile",
            });
            assert.equal(profileRes.taskId, remoteTaskId);
            assert.equal(
              (remoteCalls.at(-1)?.target as { environmentId?: EnvironmentId })?.environmentId,
              gm3EnvId,
            );
            assert.equal(catalogCalls.length, catalogCallsBeforeProfile);
          }).pipe(
            Effect.provide(
              layerOrchestratorMcp({
                providers: [codexProvider, claudeProvider],
                adapterInstanceIds: [codexInstanceId, claudeInstanceId],
                settings: {
                  virtualModels: {
                    "backup-vm": {
                      name: "Backup VM",
                      binding: { instanceId: claudeInstanceId, model: "claude-opus-4-6" },
                    },
                  },
                  peerProviderPolicies: {
                    [peerProviderPolicyKey(gm3EnvId, gm3InstanceId)]: {
                      mode: "virtual-model-fallback",
                      virtualModelId: "backup-vm",
                    },
                  },
                  delegationProfiles: [
                    {
                      id: "profile-astra",
                      slug: "astra-review",
                      name: "Astra Reviewer",
                      environmentId: gm3EnvId,
                      modelSelection: { instanceId: gm3InstanceId, model: "gpt-6.3-astra" },
                    },
                  ],
                },
                peerModelCatalog: makePeerCatalogStub(catalogCalls),
                wrapRemoteDelegation: (real) =>
                  RemoteDelegation.RemoteDelegation.of({
                    ...real,
                    delegate: (_scope, input) => {
                      remoteCalls.push({ target: input.target });
                      if (remoteFailureMode === "unreachable") {
                        return Effect.fail(
                          new PeerMcpClient.PeerTransportFailure({
                            code: "orchestration_error",
                            message: "GM3Pro unreachable",
                            loss: {
                              kind: "unreachable",
                              label: "GM3Pro",
                              urls: ["https://gm3pro.example"],
                            },
                          }),
                        );
                      }
                      if (remoteFailureMode === "replyLost") {
                        return Effect.fail(
                          new PeerMcpClient.PeerTransportFailure({
                            code: "orchestration_error",
                            message: "Connection dropped after tool request was sent",
                            loss: { kind: "replyLost" },
                          }),
                        );
                      }
                      return Effect.succeed({ taskId: remoteTaskId, initialRunStatus: "running" });
                    },
                  }),
                wrapThreads: (real) =>
                  ThreadManagementService.ThreadManagementService.of({
                    ...real,
                    hasReceipt: () => Effect.succeed(false),
                    isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                    getThreadRecords: (threadId) =>
                      Effect.succeed(
                        threadId === parentThreadId
                          ? parentProjection([
                              ...(localCommands.length > 0 ? [fallbackTask as never] : []),
                              ...(remoteFailureMode === "succeed" ? [remoteTask as never] : []),
                            ])
                          : {
                              ...childProjection,
                              thread: {
                                ...childProjection.thread,
                                providerInstanceId: claudeInstanceId,
                                modelSelection: {
                                  instanceId: claudeInstanceId,
                                  model: "claude-opus-4-6",
                                },
                              },
                            },
                      ),
                    dispatch: (command) =>
                      Effect.sync(() => {
                        localCommands.push(command);
                        return {
                          sequence: 1,
                          storedEvents: [subagentUpdatedEvent(1, fallbackTask)],
                        };
                      }),
                  }),
              }),
            ),
          );
        }),
    );

    it.effect(
      "pins dispatched remote routes durably across restart/priority change, recovers exact remote receipts, enforces dirty retries, matches repos, and respects explicit fallback & includeLinkedEnvironments=false",
      () =>
        Effect.gen(function* () {
          const envPeerA = EnvironmentId.make("env:peer-a-priority");
          const envPeerB = EnvironmentId.make("env:peer-b-matching-repo");
          const remoteProjB = ProjectId.make("project:remote-repo-b");
          const remoteProjExplicit = ProjectId.make("project:remote-explicit-only");
          const codexProvider = providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          });
          const claudeProvider = providerSnapshot({
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-opus-4-6",
          });
          const twoPeerCatalog = (
            calls: Array<unknown>,
          ): PeerModelCatalogService.PeerModelCatalogService["Service"] => ({
            localCatalog: Effect.succeed({
              environmentId: defaultEnvDescriptor.environmentId,
              environmentLabel: defaultEnvDescriptor.label,
              fetchedAt: "2026-12-29T00:00:00.000Z",
              providers: [],
            }),
            listPeerCatalogs: (input) =>
              Effect.sync(() => {
                calls.push(input ?? {});
                return {
                  environments: [
                    {
                      environmentId: envPeerA,
                      label: "PeerA",
                      status: "reachable" as const,
                      access: "full-access" as const,
                      fetchedAt: "2026-12-29T00:00:00.000Z",
                      partial: false,
                      providers: [
                        {
                          providerInstanceId: gm3InstanceId,
                          driverKind: ProviderDriverKind.make("codex"),
                          displayName: "Codex A",
                          canRunChildTask: true,
                          quotaStatus: "available" as const,
                          unavailableReasons: [],
                          models: [
                            {
                              slug: "gpt-6.3-astra",
                              name: "GPT-6.3 Astra",
                              quotaStatus: "available" as const,
                            },
                          ],
                        },
                      ],
                    },
                    {
                      environmentId: envPeerB,
                      label: "PeerB",
                      status: "reachable" as const,
                      access: "full-access" as const,
                      fetchedAt: "2026-12-29T00:00:00.000Z",
                      partial: false,
                      providers: [
                        {
                          providerInstanceId: gm3InstanceId,
                          driverKind: ProviderDriverKind.make("codex"),
                          displayName: "Codex B",
                          canRunChildTask: true,
                          quotaStatus: "available" as const,
                          unavailableReasons: [],
                          models: [
                            {
                              slug: "gpt-6.3-astra",
                              name: "GPT-6.3 Astra",
                              quotaStatus: "available" as const,
                            },
                          ],
                        },
                      ],
                    },
                  ],
                };
              }),
            evict: () => Effect.void,
            start: Effect.void,
          });

          // 1. Matching repo on PeerB beats higher routing priority on PeerA, and durable SQLite pin survives service re-instantiation after replyLost.
          const repoCalls: Array<EnvironmentId> = [];
          const peerForwardingStub = {
            call: (_scope: unknown, _tool: unknown, envId: EnvironmentId) =>
              Effect.sync(() => {
                repoCalls.push(envId);
                return {
                  projects:
                    envId === envPeerB
                      ? [
                          {
                            id: remoteProjB,
                            title: "Matched Repo",
                            workspaceRoot: "/remote/repo",
                            repositoryIdentity: { canonicalKey: "github.com/acme/app" },
                          },
                        ]
                      : [],
                  nextCursor: null,
                };
              }),
          } as unknown as PeerForwarding.PeerForwarding["Service"];
          const repoIdStub = {
            resolve: () =>
              Effect.succeed({
                canonicalKey: "github.com/acme/app",
                locator: "https://github.com/acme/app.git",
              }),
          } as unknown as RepositoryIdentityResolver.RepositoryIdentityResolver["Service"];

          const remoteDispatches: Array<{
            readonly envId: EnvironmentId;
            readonly extra: RemoteDelegation.RemoteDelegationExtra | undefined;
          }> = [];
          const replyLostTaskId = NodeId.make("node:delegated-task:pinned-replay");
          const replyLostTask: OrchestrationV2Subagent = {
            ...makeSubagent({
              id: replyLostTaskId,
              threadId: parentThreadId,
              childThreadId,
              providerInstanceId: gm3InstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-6.3-astra",
              status: "running",
            }),
            remoteChild: {
              environmentId: envPeerB,
              label: "PeerB",
              threadId: ThreadId.make("thread:remote-peer-b"),
              runId: RunId.make("run:remote-peer-b"),
            },
          };
          const wrapParentProject = (real: ProjectService.ProjectService["Service"]) =>
            ProjectService.ProjectService.of({
              ...real,
              getById: (id) =>
                id === parentProjection([]).thread.projectId
                  ? Effect.succeedSome({
                      id,
                      title: "Acme App",
                      workspaceRoot: "/workspace/acme-app",
                      repositoryIdentity: {
                        canonicalKey: "github.com/acme/app",
                        locator: {
                          source: "git-remote",
                          remoteName: "origin",
                          remoteUrl: "https://github.com/acme/app.git",
                        },
                      },
                      defaultModelSelection: null,
                      scripts: [],
                      createdAt: "2026-12-29T00:00:00.000Z",
                      updatedAt: "2026-12-29T00:00:00.000Z",
                      deletedAt: null,
                    })
                  : real.getById(id),
            });
          const buildRepoLayer = (
            priority: ReadonlyArray<EnvironmentId>,
            failWithReplyLost: boolean,
          ) =>
            layerOrchestratorMcp({
              providers: [codexProvider, claudeProvider],
              adapterInstanceIds: [codexInstanceId, claudeInstanceId],
              settings: { peerModelRoutingPriority: priority },
              peerModelCatalog: twoPeerCatalog([]),
              peerForwarding: peerForwardingStub,
              repositoryIdentities: repoIdStub,
              wrapProjects: wrapParentProject,
              wrapRemoteDelegation: (real) =>
                RemoteDelegation.RemoteDelegation.of({
                  ...real,
                  delegate: (_scope, input, extra) => {
                    remoteDispatches.push({ envId: input.target.environmentId, extra });
                    if (failWithReplyLost) {
                      return Effect.fail(
                        new PeerMcpClient.PeerTransportFailure({
                          code: "orchestration_error",
                          message: "Dropped before reply",
                          loss: { kind: "replyLost" },
                        }),
                      );
                    }
                    return Effect.succeed({ taskId: replyLostTaskId, initialRunStatus: "running" });
                  },
                }),
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  hasReceipt: () => Effect.succeed(false),
                  isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                  getThreadRecords: () =>
                    Effect.succeed(parentProjection([replyLostTask as never])),
                }),
            });

          // First instance: PeerA has higher priority, PeerB has matching repo -> picks PeerB, passes remoteProjectId, hits replyLost.
          const firstErr = yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            return yield* service
              .delegateTask(scope, {
                task: "Run on matched repo",
                target: { model: "gpt-6.3-astra" },
                mode: "async",
                clientRequestId: "durable-pin-req-1",
              })
              .pipe(Effect.flip);
          }).pipe(Effect.provide(buildRepoLayer([envPeerA, envPeerB], true)));
          assert.equal(firstErr.code, "orchestration_error");
          assert.equal(remoteDispatches[0]?.envId, envPeerB);
          assert.equal(remoteDispatches[0]?.extra?.remoteProjectId, remoteProjB);

          // Second fresh service instance (simulating restart against same SQLite) with flipped priority: MUST replay to pinned PeerB!
          const replayed = yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            return yield* service.delegateTask(scope, {
              task: "Run on matched repo",
              target: { model: "gpt-6.3-astra" },
              mode: "async",
              clientRequestId: "durable-pin-req-1",
            });
          }).pipe(Effect.provide(buildRepoLayer([envPeerA], false)));
          assert.equal(replayed.taskId, replyLostTaskId);
          assert.equal(remoteDispatches[1]?.envId, envPeerB);
          assert.equal(remoteDispatches[1]?.extra?.remoteProjectId, remoteProjB);

          // 2. Exact remote receipt recovery handles `:`, `/`, Unicode, and prefix collisions without re-launching.
          const specialKeys = ["job", "job-2", "job:1", "job/1", "评审"] as const;
          const exactTasks = new Map<NodeId, OrchestrationV2Subagent>();
          const receiptIds = new Set<CommandId>();
          for (const reqKey of specialKeys) {
            const rCmd = CommandId.make(
              `command:mcp:${encodeURIComponent(scope.requestNamespace)}:remote-delegate:${encodeURIComponent(reqKey)}`,
            );
            receiptIds.add(rCmd);
            const derivedId = IdAllocator.derive.delegatedTaskNode({ commandId: rCmd });
            exactTasks.set(derivedId, {
              ...replyLostTask,
              id: derivedId,
            });
          }
          const missingCmd = CommandId.make(
            `command:mcp:${encodeURIComponent(scope.requestNamespace)}:remote-delegate:${encodeURIComponent("missing-task-key")}`,
          );
          receiptIds.add(missingCmd);
          let unexpectedRemoteLaunch = 0;
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            for (const reqKey of specialKeys) {
              const recovered = yield* service.delegateTask(scope, {
                task: "Recover receipt",
                target: { model: "gpt-6.3-astra" },
                mode: "async",
                clientRequestId: reqKey,
              });
              const rCmd = CommandId.make(
                `command:mcp:${encodeURIComponent(scope.requestNamespace)}:remote-delegate:${encodeURIComponent(reqKey)}`,
              );
              assert.equal(
                recovered.taskId,
                IdAllocator.derive.delegatedTaskNode({ commandId: rCmd }),
              );
            }
            const missingErr = yield* service
              .delegateTask(scope, {
                task: "Missing receipt task",
                target: { model: "gpt-6.3-astra" },
                mode: "async",
                clientRequestId: "missing-task-key",
              })
              .pipe(Effect.flip);
            assert.equal(missingErr.code, "orchestration_error");
            assert.equal(unexpectedRemoteLaunch, 0);
          }).pipe(
            Effect.provide(
              layerOrchestratorMcp({
                providers: [codexProvider, claudeProvider],
                adapterInstanceIds: [codexInstanceId, claudeInstanceId],
                wrapRemoteDelegation: (real) =>
                  RemoteDelegation.RemoteDelegation.of({
                    ...real,
                    delegate: () => {
                      unexpectedRemoteLaunch += 1;
                      return Effect.die("must not launch duplicate task");
                    },
                  }),
                wrapThreads: (real) =>
                  ThreadManagementService.ThreadManagementService.of({
                    ...real,
                    hasReceipt: (cmdId) => Effect.succeed(receiptIds.has(cmdId)),
                    getThreadRecords: (_tid, _fields, filter) =>
                      Effect.succeed(
                        parentProjection(
                          (filter?.subagentIds ?? [])
                            .map((id) => exactTasks.get(id))
                            .filter((t): t is OrchestrationV2Subagent => t !== undefined) as never,
                        ),
                      ),
                  }),
              }),
            ),
          );

          // 3. Dirty workspace rejection never creates a replay bypass; same clientRequestId re-runs guard & honors mode choice.
          const dirtyRemotePrompts: Array<string | undefined> = [];
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const firstDirty = yield* service
              .delegateTask(scope, {
                task: "Review dirty repo",
                target: { model: "gpt-6.3-astra" },
                mode: "async",
                clientRequestId: "dirty-req-1",
              })
              .pipe(Effect.flip);
            assert.equal(firstDirty.code, "workspace_dirty_confirmation_required");

            // Retrying exact same clientRequestId in auto mode MUST reject again.
            const secondDirty = yield* service
              .delegateTask(scope, {
                task: "Review dirty repo",
                target: { model: "gpt-6.3-astra" },
                mode: "async",
                clientRequestId: "dirty-req-1",
              })
              .pipe(Effect.flip);
            assert.equal(secondDirty.code, "workspace_dirty_confirmation_required");
            assert.equal(dirtyRemotePrompts.length, 0);

            // Retrying same clientRequestId with attach-local-diff attaches the diff and succeeds.
            const withDiff = yield* service.delegateTask(scope, {
              task: "Review dirty repo",
              target: { model: "gpt-6.3-astra" },
              workspaceContextMode: "attach-local-diff",
              mode: "async",
              clientRequestId: "dirty-req-1",
            });
            assert.equal(withDiff.taskId, replyLostTaskId);
            assert.include(dirtyRemotePrompts[0] ?? "", "local_uncommitted_diff");

            // Retrying a fresh dirty request with remote-repo-only proceeds without diff.
            const remoteOnly = yield* service.delegateTask(scope, {
              task: "Review dirty repo",
              target: { model: "gpt-6.3-astra" },
              workspaceContextMode: "remote-repo-only",
              mode: "async",
              clientRequestId: "dirty-req-2",
            });
            assert.equal(remoteOnly.taskId, replyLostTaskId);
            assert.notInclude(dirtyRemotePrompts[1] ?? "", "local_uncommitted_diff");
          }).pipe(
            Effect.provide(
              layerOrchestratorMcp({
                providers: [codexProvider, claudeProvider],
                adapterInstanceIds: [codexInstanceId, claudeInstanceId],
                peerModelCatalog: makePeerCatalogStub([]),
                wrapProjects: wrapParentProject,
                wrapGit: (real) =>
                  GitVcsDriver.GitVcsDriver.of({
                    ...real,
                    execute: ((cmd: { readonly args: ReadonlyArray<string> }) => {
                      const ok = (stdout: string) =>
                        Effect.succeed({
                          code: 0,
                          exitCode: 0 as never,
                          stdout,
                          stderr: "",
                          stdoutTruncated: false,
                          stderrTruncated: false,
                        });
                      if (cmd.args[0] === "rev-parse") return ok("true\n");
                      if (cmd.args[0] === "status") return ok(" M app.ts\0");
                      if (cmd.args[0] === "diff" && !cmd.args.includes("--cached")) {
                        return ok("diff --git a/app.ts b/app.ts\n@@ -1 +1 @@\n-old\n+new\n");
                      }
                      return ok("");
                    }) as GitVcsDriver.GitVcsDriver["Service"]["execute"],
                  }),
                wrapRemoteDelegation: (real) =>
                  RemoteDelegation.RemoteDelegation.of({
                    ...real,
                    delegate: (_scope, _input, extra) => {
                      dirtyRemotePrompts.push(extra?.remotePrompt);
                      return Effect.succeed({
                        taskId: replyLostTaskId,
                        initialRunStatus: "running",
                      });
                    },
                  }),
                wrapThreads: (real) =>
                  ThreadManagementService.ThreadManagementService.of({
                    ...real,
                    hasReceipt: () => Effect.succeed(false),
                    isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                    getThreadRecords: () =>
                      Effect.succeed(parentProjection([replyLostTask as never])),
                  }),
              }),
            ),
          );

          // 4. Explicit remote PeerLinkExpiredFailure falls back cleanly (no leaked remote projectId/options, sanitized reason),
          //    replaying with local receipt NEVER calls remote again, and includeLinkedEnvironments=false skips peer calls.
          const expiredLocalCommands: Array<OrchestrationV2ServerCommand> = [];
          const expiredLocalReceipts = new Set<CommandId>();
          let expiredRemoteAttempts = 0;
          const capCatalogCalls: Array<unknown> = [];
          const localFallbackTask: OrchestrationV2Subagent = {
            ...makeSubagent({
              id: taskId,
              threadId: parentThreadId,
              childThreadId,
              providerInstanceId: claudeInstanceId,
              driver: ProviderDriverKind.make("claudeAgent"),
              model: "claude-opus-4-6",
              status: "running",
            }),
            fallbackAttribution: {
              requestedEnvironmentId: gm3EnvId,
              requestedEnvironmentLabel: "GM3Pro",
              requestedInstanceId: gm3InstanceId,
              requestedModel: "gpt-6.3-astra",
              reason: "GM3Pro: linked environment session expired.",
              virtualModelId: "backup-vm",
              resolvedInstanceId: claudeInstanceId,
              resolvedModel: "claude-opus-4-6",
            },
          };
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;

            // includeLinkedEnvironments: false skips peer queries even when remote profiles exist.
            const capsOff = yield* service.capabilities(scope, {
              search: "astra",
              includeLinkedEnvironments: false,
            });
            assert.equal(capCatalogCalls.length, 0);
            assert.isFalse(capsOff.providers.some((p) => p.environmentId !== undefined));

            // Explicit remote request with remote projectId + remote-only option hits expired link -> local fallback cleanly.
            const fellBack = yield* service.delegateTask(scope, {
              task: "Run on expired peer",
              target: {
                environmentId: gm3EnvId,
                projectId: remoteProjExplicit,
                providerInstanceId: gm3InstanceId,
                model: "gpt-6.3-astra",
                options: [{ id: "reasoningEffort", value: "xhigh" }],
              },
              mode: "async",
              clientRequestId: "expired-explicit-fallback",
            });
            assert.equal(fellBack.providerInstanceId, claudeInstanceId);
            assert.equal(expiredRemoteAttempts, 1);
            assert.equal(capCatalogCalls.length, 0);
            const dispatched = expiredLocalCommands[0] as {
              readonly projectId?: ProjectId;
              readonly modelSelection: { readonly options?: ReadonlyArray<unknown> };
              readonly fallbackAttribution?: { readonly reason: string };
            };
            assert.equal(dispatched.projectId, undefined);
            assert.equal(dispatched.modelSelection.options, undefined);
            assert.notInclude(dispatched.fallbackAttribution?.reason ?? "", "https://");
            assert.include(dispatched.fallbackAttribution?.reason ?? "", "expired");

            // Replaying the exact same explicit remote request after local receipt exists MUST NOT call remote again.
            const localReplay = yield* service.delegateTask(scope, {
              task: "Run on expired peer",
              target: {
                environmentId: gm3EnvId,
                projectId: remoteProjExplicit,
                providerInstanceId: gm3InstanceId,
                model: "gpt-6.3-astra",
                options: [{ id: "reasoningEffort", value: "xhigh" }],
              },
              mode: "async",
              clientRequestId: "expired-explicit-fallback",
            });
            assert.equal(localReplay.providerInstanceId, claudeInstanceId);
            assert.equal(expiredRemoteAttempts, 1);
          }).pipe(
            Effect.provide(
              layerOrchestratorMcp({
                providers: [codexProvider, claudeProvider],
                adapterInstanceIds: [codexInstanceId, claudeInstanceId],
                settings: {
                  virtualModels: {
                    "backup-vm": {
                      name: "Backup VM",
                      binding: { instanceId: claudeInstanceId, model: "claude-opus-4-6" },
                    },
                  },
                  peerProviderPolicies: {
                    [peerProviderPolicyKey(gm3EnvId, gm3InstanceId)]: {
                      mode: "virtual-model-fallback",
                      virtualModelId: "backup-vm",
                    },
                  },
                  delegationProfiles: [
                    {
                      id: "profile-remote-cap",
                      slug: "astra-cap",
                      name: "Astra Cap",
                      environmentId: gm3EnvId,
                      modelSelection: { instanceId: gm3InstanceId, model: "gpt-6.3-astra" },
                    },
                  ],
                },
                peerModelCatalog: makePeerCatalogStub(capCatalogCalls),
                wrapRemoteDelegation: (real) =>
                  RemoteDelegation.RemoteDelegation.of({
                    ...real,
                    delegate: () => {
                      expiredRemoteAttempts += 1;
                      return Effect.fail(
                        new PeerMcpClient.PeerLinkExpiredFailure({
                          code: "capability_denied",
                          message: "Expired token at https://secret-host.internal/mcp",
                        }),
                      );
                    },
                  }),
                wrapThreads: (real) =>
                  ThreadManagementService.ThreadManagementService.of({
                    ...real,
                    hasReceipt: (cmdId) => Effect.succeed(expiredLocalReceipts.has(cmdId)),
                    isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                    getThreadRecords: (threadId) =>
                      Effect.succeed(
                        threadId === parentThreadId
                          ? parentProjection(
                              expiredLocalCommands.length > 0 ? [localFallbackTask as never] : [],
                            )
                          : {
                              ...childProjection,
                              thread: {
                                ...childProjection.thread,
                                providerInstanceId: claudeInstanceId,
                                modelSelection: {
                                  instanceId: claudeInstanceId,
                                  model: "claude-opus-4-6",
                                },
                              },
                            },
                      ),
                    dispatch: (command) =>
                      Effect.sync(() => {
                        expiredLocalCommands.push(command);
                        if ("commandId" in command && command.commandId !== undefined) {
                          expiredLocalReceipts.add(command.commandId);
                        }
                        return {
                          sequence: 1,
                          storedEvents: [subagentUpdatedEvent(1, localFallbackTask)],
                        };
                      }),
                  }),
              }),
            ),
          );
        }),
    );

    it.effect(
      "enforces agent routing locks, remote projectId mapping, balanced cursor, local-to-remote fallbacks, and parent toolOverrides",
      () =>
        Effect.gen(function* () {
          const localEnvId = defaultEnvDescriptor.environmentId;
          const peerA = EnvironmentId.make("env:agent-peer-a");
          const peerB = EnvironmentId.make("env:agent-peer-b");
          const localProjectId = ProjectId.make("project:local-agent-routing");
          const remoteProjA = ProjectId.make("project:remote-a");
          const remoteProjB = ProjectId.make("project:remote-b");
          const agentParentThreadId = ThreadId.make("thread:agent-parent");
          const agentChildThreadId = ThreadId.make("thread:agent-child");
          const agentTaskId = NodeId.make("node:delegated-task:agent-route");
          const agentScope: McpInvocationScope = {
            environmentId: localEnvId,
            requestNamespace: "provider:agent-route",
            thread: {
              threadId: agentParentThreadId,
              providerSessionId: "provider:agent-route",
              providerInstanceId: codexInstanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 0,
          };

          const baseCodexProvider = providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-local-a",
          });
          const agentCodexProvider: ServerProvider = {
            ...baseCodexProvider,
            models: [
              {
                slug: "gpt-local-a",
                name: "GPT Local A",
                isCustom: false,
                capabilities: { optionDescriptors: [] },
              },
              {
                slug: "gpt-local-b",
                name: "GPT Local B",
                isCustom: false,
                capabilities: { optionDescriptors: [] },
              },
            ],
          };
          const agentClaudeProvider: ServerProvider = {
            ...providerSnapshot({
              instanceId: claudeInstanceId,
              driver: ProviderDriverKind.make("claudeAgent"),
              model: "claude-local",
            }),
            workspaceSnapshots: [],
          };

          const makeAgentPeerCatalog = (
            peers: ReadonlyArray<{ readonly envId: EnvironmentId; readonly label: string }>,
          ): PeerModelCatalogService.PeerModelCatalogService["Service"] => ({
            localCatalog: Effect.succeed({
              environmentId: localEnvId,
              environmentLabel: defaultEnvDescriptor.label,
              fetchedAt: "2027-01-02T00:00:00.000Z",
              providers: [],
            }),
            listPeerCatalogs: () =>
              Effect.succeed({
                environments: peers.map((peer) => ({
                  environmentId: peer.envId,
                  label: peer.label,
                  access: "full-access" as const,
                  status: "reachable" as const,
                  providers: [
                    {
                      providerInstanceId: codexInstanceId,
                      driverKind: ProviderDriverKind.make("codex"),
                      displayName: "Codex",
                      models: [
                        {
                          slug: "gpt-remote",
                          name: "GPT Remote",
                          quotaStatus: "available" as const,
                        },
                      ],
                      canRunChildTask: true,
                      quotaStatus: "available" as const,
                      unavailableReasons: [],
                    },
                  ],
                  availableSkills: [],
                  availableMcpServers: ["github"],
                  fetchedAt: "2027-01-02T00:00:00.000Z",
                })),
              }),
            evict: () => Effect.void,
            start: Effect.void,
          });

          const peerForwardingStub = {
            call: (_scope: unknown, _tool: unknown, envId: EnvironmentId) =>
              Effect.succeed({
                projects: [
                  {
                    id: envId === peerA ? remoteProjA : remoteProjB,
                    title: "Acme Repo",
                    workspaceRoot: "/remote/acme",
                    repositoryIdentity: { canonicalKey: "github.com/acme/agent-repo" },
                  },
                ],
                nextCursor: null,
              }),
          } as unknown as PeerForwarding.PeerForwarding["Service"];

          const repoIdStub = {
            resolve: () =>
              Effect.succeed({
                canonicalKey: "github.com/acme/agent-repo",
                locator: "https://github.com/acme/agent-repo.git",
              }),
          } as unknown as RepositoryIdentityResolver.RepositoryIdentityResolver["Service"];

          const parentProj = (
            toolOverrides?: {
              readonly mcpServers?: Readonly<Record<string, boolean>>;
            },
            subagents: ReadonlyArray<OrchestrationV2Subagent> = [],
          ): OrchestrationV2ThreadProjection => {
            const base = parentProjection(subagents);
            return {
              ...base,
              thread: {
                ...base.thread,
                id: agentParentThreadId,
                projectId: localProjectId,
                providerInstanceId: codexInstanceId,
                modelSelection: { instanceId: codexInstanceId, model: "gpt-local-a" },
                runtimeMode: "full-access",
                interactionMode: "default",
                ...(toolOverrides === undefined ? {} : { toolOverrides }),
              },
              runs: base.runs.map((run) => ({
                ...run,
                threadId: agentParentThreadId,
                providerInstanceId: codexInstanceId,
                modelSelection: { instanceId: codexInstanceId, model: "gpt-local-a" },
              })),
            };
          };

          const runAgentTest = (options: {
            readonly agentId: AgentId;
            readonly agent: {
              readonly id: AgentId;
              readonly name: string;
              readonly model: { readonly kind: "virtual"; readonly virtualModelId: string };
              readonly mcp?: {
                readonly mode: "inherit" | "allowlist";
                readonly include?: ReadonlyArray<string>;
                readonly required?: ReadonlyArray<string>;
              };
              readonly skills?: {
                readonly mode: "inherit" | "allowlist";
                readonly include?: ReadonlyArray<string>;
                readonly required?: ReadonlyArray<string>;
              };
            };
            readonly virtualModel: {
              readonly binding: null;
              readonly strategy: "failover" | "balanced";
              readonly targets: ReadonlyArray<{
                readonly environmentId?: EnvironmentId;
                readonly instanceId: ProviderInstanceId;
                readonly model: string;
                readonly weight?: number;
              }>;
            };
            readonly delegationProfiles?: ReadonlyArray<{
              readonly id: string;
              readonly name: string;
              readonly prompt: string;
              readonly environmentId?: EnvironmentId;
              readonly modelSelection?: {
                readonly instanceId: ProviderInstanceId;
                readonly model: string;
              };
            }>;
            readonly parentOverrides?: { readonly mcpServers?: Readonly<Record<string, boolean>> };
            readonly failFirstRemote?: boolean;
            readonly providers?: ReadonlyArray<ServerProvider>;
            readonly wrapProviderRegistry?: McpServiceOverrides["wrapProviderRegistry"];
            readonly remoteCalls?: Array<{
              readonly envId: EnvironmentId;
              readonly providerInstanceId?: ProviderInstanceId | undefined;
              readonly model?: string | undefined;
              readonly sourceProjectId: ProjectId | undefined;
              readonly remoteProjectId: ProjectId | undefined;
              readonly targetProjectId: ProjectId | undefined;
            }>;
            readonly localCommands?: Array<{
              readonly modelSelection: {
                readonly instanceId: ProviderInstanceId;
                readonly model: string;
              };
            }>;
            readonly run: (
              service: OrchestratorMcpService.OrchestratorMcpService["Service"],
            ) => Effect.Effect<void, OrchestratorMcpFailure>;
          }) => {
            let remoteAttempt = 0;
            let lastSubagent: OrchestrationV2Subagent | undefined;
            const localDispatched = options.localCommands ?? [];
            const remoteDispatched = options.remoteCalls ?? [];
            return Effect.gen(function* () {
              const service = yield* OrchestratorMcpService.OrchestratorMcpService;
              yield* options.run(service);
            }).pipe(
              Effect.provide(
                layerOrchestratorMcp({
                  providers: options.providers ?? [agentCodexProvider, agentClaudeProvider],
                  ...(options.wrapProviderRegistry === undefined
                    ? {}
                    : { wrapProviderRegistry: options.wrapProviderRegistry }),
                  adapterInstanceIds: [codexInstanceId, claudeInstanceId],
                  settings: {
                    mcpServers: {
                      github: {
                        enabled: true,
                        transport: { type: "http", url: "https://gh.example/mcp", headers: [] },
                      },
                    },
                    ...(options.delegationProfiles === undefined
                      ? {}
                      : { delegationProfiles: options.delegationProfiles as never }),
                    agents: {
                      [options.agentId]: options.agent as never,
                    },
                    virtualModels: {
                      [options.agent.model.virtualModelId]: options.virtualModel,
                    },
                  },
                  peerModelCatalog: makeAgentPeerCatalog([
                    { envId: peerA, label: "PeerA" },
                    { envId: peerB, label: "PeerB" },
                  ]),
                  peerForwarding: peerForwardingStub,
                  repositoryIdentities: repoIdStub,
                  wrapProjects: (real) =>
                    ProjectService.ProjectService.of({
                      ...real,
                      getById: (id) =>
                        id === localProjectId
                          ? Effect.succeedSome({
                              id: localProjectId,
                              title: "Agent Repo",
                              workspaceRoot: "/workspace/agent-repo",
                              repositoryIdentity: {
                                canonicalKey: "github.com/acme/agent-repo",
                                locator: {
                                  source: "git-remote",
                                  remoteName: "origin",
                                  remoteUrl: "https://github.com/acme/agent-repo.git",
                                },
                              },
                              defaultModelSelection: null,
                              scripts: [],
                              createdAt: "2027-01-02T00:00:00.000Z",
                              updatedAt: "2027-01-02T00:00:00.000Z",
                              deletedAt: null,
                            })
                          : real.getById(id),
                    }),
                  wrapGit: (real) =>
                    GitVcsDriver.GitVcsDriver.of({
                      ...real,
                      resolveCommit: () =>
                        Effect.succeed({ commitSha: "0123456789abcdef0123456789abcdef01234567" }),
                      execute: (() =>
                        Effect.succeed({
                          code: 0,
                          exitCode: 0 as never,
                          stdout: "",
                          stderr: "",
                          stdoutTruncated: false,
                          stderrTruncated: false,
                        })) as GitVcsDriver.GitVcsDriver["Service"]["execute"],
                    }),
                  wrapRemoteDelegation: (real) =>
                    RemoteDelegation.RemoteDelegation.of({
                      ...real,
                      delegate: (_scope, input, extra) => {
                        remoteAttempt += 1;
                        remoteDispatched.push({
                          envId: input.target.environmentId,
                          providerInstanceId: input.target.providerInstanceId,
                          model: input.target.model,
                          sourceProjectId: extra?.sourceProjectId,
                          remoteProjectId: extra?.remoteProjectId,
                          targetProjectId: input.target.projectId,
                        });
                        if (options.failFirstRemote && remoteAttempt === 1) {
                          return Effect.fail(
                            new OrchestratorMcpFailure({
                              code: "provider_unavailable",
                              message: "PeerA unavailable",
                            }),
                          );
                        }
                        lastSubagent = {
                          ...makeSubagent({
                            id: agentTaskId,
                            threadId: agentParentThreadId,
                            childThreadId: agentChildThreadId,
                            providerInstanceId: codexInstanceId,
                            driver: ProviderDriverKind.make("codex"),
                            model: "gpt-remote",
                            status: "running",
                          }),
                          remoteChild: {
                            environmentId: input.target.environmentId,
                            label: "RemotePeer",
                            threadId: agentChildThreadId,
                            runId: RunId.make("run:remote-child"),
                          },
                        };
                        return Effect.succeed({
                          taskId: agentTaskId,
                          initialRunStatus: "running",
                        });
                      },
                    }),
                  wrapThreads: (real) =>
                    ThreadManagementService.ThreadManagementService.of({
                      ...real,
                      hasReceipt: () => Effect.succeed(false),
                      isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                      getThreadRecords: (threadId) =>
                        Effect.succeed(
                          threadId === agentParentThreadId
                            ? parentProj(
                                options.parentOverrides,
                                lastSubagent === undefined ? [] : [lastSubagent],
                              )
                            : makeThreadProjection(agentChildThreadId, {
                                thread: {
                                  projectId: localProjectId,
                                  providerInstanceId: codexInstanceId,
                                  modelSelection: {
                                    instanceId: codexInstanceId,
                                    model: "gpt-local-a",
                                  },
                                  runtimeMode: "full-access",
                                  interactionMode: "default",
                                },
                              }),
                        ),
                      dispatch: (command) =>
                        Effect.sync(() => {
                          if (command.type === "delegated_task.request") {
                            localDispatched.push({ modelSelection: command.modelSelection });
                          }
                          const subagent = makeSubagent({
                            id: agentTaskId,
                            threadId: agentParentThreadId,
                            childThreadId: agentChildThreadId,
                            providerInstanceId:
                              command.type === "delegated_task.request"
                                ? command.modelSelection.instanceId
                                : codexInstanceId,
                            driver: ProviderDriverKind.make("codex"),
                            model:
                              command.type === "delegated_task.request"
                                ? command.modelSelection.model
                                : "gpt-local-a",
                            status: "running",
                          });
                          lastSubagent = subagent;
                          return {
                            sequence: 1,
                            storedEvents: [subagentUpdatedEvent(1, subagent)],
                          };
                        }),
                    }),
                }),
              ),
            );
          };

          // P1 #2: Explicit local environmentId locks routing to local even when remote has higher weight.
          const lockAgentId = AgentId.make("agent-lock-local");
          const lockLocal: Array<{
            readonly modelSelection: {
              readonly instanceId: ProviderInstanceId;
              readonly model: string;
            };
          }> = [];
          const lockRemote: Array<{
            readonly envId: EnvironmentId;
            readonly sourceProjectId: ProjectId | undefined;
            readonly remoteProjectId: ProjectId | undefined;
            readonly targetProjectId: ProjectId | undefined;
          }> = [];
          yield* runAgentTest({
            agentId: lockAgentId,
            agent: {
              id: lockAgentId,
              name: "Lock Local",
              model: { kind: "virtual", virtualModelId: "vm-lock" },
            },
            virtualModel: {
              binding: null,
              strategy: "failover",
              targets: [
                {
                  environmentId: peerA,
                  instanceId: codexInstanceId,
                  model: "gpt-remote",
                  weight: 10,
                },
                {
                  environmentId: localEnvId,
                  instanceId: codexInstanceId,
                  model: "gpt-local-a",
                  weight: 1,
                },
              ],
            },
            localCommands: lockLocal,
            remoteCalls: lockRemote,
            run: (service) =>
              Effect.gen(function* () {
                yield* service.delegateTask(agentScope, {
                  task: "Stay local",
                  agentRef: { ownerEnvironmentId: localEnvId, agentId: lockAgentId },
                  target: { environmentId: localEnvId },
                  isolation: "worktree",
                  mode: "async",
                });
                assert.lengthOf(lockRemote, 0);
                assert.deepEqual(lockLocal, [
                  { modelSelection: { instanceId: codexInstanceId, model: "gpt-local-a" } },
                ]);
              }),
          });

          // P1 #3: Auto cross-machine routing uses remoteProjectIdByEnvironment on both primary and fallback.
          const remoteMapAgentId = AgentId.make("agent-remote-map");
          const mappedRemoteCalls: Array<{
            readonly envId: EnvironmentId;
            readonly providerInstanceId?: ProviderInstanceId | undefined;
            readonly model?: string | undefined;
            readonly sourceProjectId: ProjectId | undefined;
            readonly remoteProjectId: ProjectId | undefined;
            readonly targetProjectId: ProjectId | undefined;
          }> = [];
          yield* runAgentTest({
            agentId: remoteMapAgentId,
            agent: {
              id: remoteMapAgentId,
              name: "Remote Map",
              model: { kind: "virtual", virtualModelId: "vm-remote-map" },
            },
            virtualModel: {
              binding: null,
              strategy: "failover",
              targets: [
                { environmentId: peerA, instanceId: codexInstanceId, model: "gpt-remote" },
                { environmentId: peerB, instanceId: codexInstanceId, model: "gpt-remote" },
              ],
            },
            failFirstRemote: true,
            remoteCalls: mappedRemoteCalls,
            run: (service) =>
              Effect.gen(function* () {
                yield* service.delegateTask(agentScope, {
                  task: "Route across peers",
                  agentRef: { ownerEnvironmentId: localEnvId, agentId: remoteMapAgentId },
                  target: { projectId: localProjectId },
                  isolation: "worktree",
                  mode: "async",
                });
                assert.deepEqual(mappedRemoteCalls, [
                  {
                    envId: peerA,
                    providerInstanceId: codexInstanceId,
                    model: "gpt-remote",
                    sourceProjectId: localProjectId,
                    remoteProjectId: remoteProjA,
                    targetProjectId: remoteProjA,
                  },
                  {
                    envId: peerB,
                    providerInstanceId: codexInstanceId,
                    model: "gpt-remote",
                    sourceProjectId: localProjectId,
                    remoteProjectId: remoteProjB,
                    targetProjectId: remoteProjB,
                  },
                ]);
              }),
          });

          // P2 #1: Balanced strategy uses FNV-1a selectionCursor derived from commandId.
          const balancedAgentId = AgentId.make("agent-balanced");
          const balancedLocal: Array<{
            readonly modelSelection: {
              readonly instanceId: ProviderInstanceId;
              readonly model: string;
            };
          }> = [];
          yield* runAgentTest({
            agentId: balancedAgentId,
            agent: {
              id: balancedAgentId,
              name: "Balanced",
              model: { kind: "virtual", virtualModelId: "vm-balanced" },
            },
            virtualModel: {
              binding: null,
              strategy: "balanced",
              targets: [
                {
                  environmentId: localEnvId,
                  instanceId: codexInstanceId,
                  model: "gpt-local-a",
                  weight: 1,
                },
                {
                  environmentId: localEnvId,
                  instanceId: codexInstanceId,
                  model: "gpt-local-b",
                  weight: 1,
                },
              ],
            },
            localCommands: balancedLocal,
            run: (service) =>
              Effect.gen(function* () {
                const seen = new Set<string>();
                for (let i = 0; i < 12; i += 1) {
                  yield* service.delegateTask(agentScope, {
                    task: `Balanced task ${i}`,
                    agentRef: { ownerEnvironmentId: localEnvId, agentId: balancedAgentId },
                    mode: "async",
                    clientRequestId: `balanced-req-${i}`,
                  });
                  seen.add(balancedLocal.at(-1)!.modelSelection.model);
                }
                assert.deepEqual([...seen].sort(), ["gpt-local-a", "gpt-local-b"]);
              }),
          });

          // P2 #2: Local primary deterministic pre-dispatch failure falls over to agentRouteFallbacks (remote with mapped projectId).
          const localFailoverAgentId = AgentId.make("agent-local-failover");
          const failoverRemoteCalls: Array<{
            readonly envId: EnvironmentId;
            readonly providerInstanceId?: ProviderInstanceId | undefined;
            readonly model?: string | undefined;
            readonly sourceProjectId: ProjectId | undefined;
            readonly remoteProjectId: ProjectId | undefined;
            readonly targetProjectId: ProjectId | undefined;
          }> = [];
          yield* runAgentTest({
            agentId: localFailoverAgentId,
            agent: {
              id: localFailoverAgentId,
              name: "Local Failover",
              model: { kind: "virtual", virtualModelId: "vm-local-failover" },
            },
            virtualModel: {
              binding: null,
              strategy: "failover",
              targets: [
                { environmentId: localEnvId, instanceId: claudeInstanceId, model: "claude-local" },
                { environmentId: peerB, instanceId: codexInstanceId, model: "gpt-remote" },
              ],
            },
            providers: [
              agentCodexProvider,
              {
                ...agentClaudeProvider,
                workspaceSnapshots: [
                  {
                    cwd: "/workspace/agent-repo",
                    checkedAt: "2027-01-02T00:00:00.000Z",
                    models: [
                      {
                        slug: "other-claude-model",
                        name: "Other Claude",
                        isCustom: false,
                        capabilities: { optionDescriptors: [] },
                      },
                    ],
                    slashCommands: [],
                    skills: [],
                  },
                ],
              },
            ],
            remoteCalls: failoverRemoteCalls,
            run: (service) =>
              Effect.gen(function* () {
                yield* service.delegateTask(agentScope, {
                  task: "Fallback from local to remote",
                  agentRef: { ownerEnvironmentId: localEnvId, agentId: localFailoverAgentId },
                  target: { projectId: localProjectId },
                  isolation: "worktree",
                  mode: "async",
                });
                assert.deepEqual(failoverRemoteCalls, [
                  {
                    envId: peerB,
                    providerInstanceId: codexInstanceId,
                    model: "gpt-remote",
                    sourceProjectId: localProjectId,
                    remoteProjectId: remoteProjB,
                    targetProjectId: remoteProjB,
                  },
                ]);
              }),
          });

          // P2 #5: parent.thread.toolOverrides disabling required MCP excludes local candidate and rejects explicit local target.
          const mcpAgentId = AgentId.make("agent-mcp-override");
          const mcpRemoteCalls: Array<{
            readonly envId: EnvironmentId;
            readonly sourceProjectId: ProjectId | undefined;
            readonly remoteProjectId: ProjectId | undefined;
            readonly targetProjectId: ProjectId | undefined;
          }> = [];
          yield* runAgentTest({
            agentId: mcpAgentId,
            agent: {
              id: mcpAgentId,
              name: "MCP Required Agent",
              model: { kind: "virtual", virtualModelId: "vm-mcp-override" },
              mcp: { mode: "inherit", required: ["github"] },
            },
            virtualModel: {
              binding: null,
              strategy: "failover",
              targets: [
                { environmentId: localEnvId, instanceId: codexInstanceId, model: "gpt-local-a" },
                { environmentId: peerB, instanceId: codexInstanceId, model: "gpt-remote" },
              ],
            },
            parentOverrides: { mcpServers: { github: false } },
            remoteCalls: mcpRemoteCalls,
            run: (service) =>
              Effect.gen(function* () {
                yield* service.delegateTask(agentScope, {
                  task: "Needs github",
                  agentRef: { ownerEnvironmentId: localEnvId, agentId: mcpAgentId },
                  isolation: "worktree",
                  mode: "async",
                });
                assert.equal(mcpRemoteCalls[0]?.envId, peerB);

                const explicitExit = yield* Effect.exit(
                  service.delegateTask(agentScope, {
                    task: "Needs github locally",
                    agentRef: { ownerEnvironmentId: localEnvId, agentId: mcpAgentId },
                    target: {
                      environmentId: localEnvId,
                      providerInstanceId: codexInstanceId,
                      model: "gpt-local-a",
                    },
                    mode: "async",
                  }),
                );
                assert.isTrue(Exit.isFailure(explicitExit));
                if (Exit.isFailure(explicitExit)) {
                  const explicitErr = explicitExit.cause.reasons.find(
                    (reason) => reason._tag === "Fail",
                  )?.error as OrchestratorMcpFailure;
                  assert.equal(explicitErr.code, "provider_unavailable");
                  assert.include(explicitErr.message, "github");
                }
              }),
          });

          // P1 #2 (profile): Explicit local environmentId lock + remote profile still stays local.
          const lockProfileAgentId = AgentId.make("agent-lock-local-profile");
          const lockProfileLocal: Array<{
            readonly modelSelection: {
              readonly instanceId: ProviderInstanceId;
              readonly model: string;
            };
          }> = [];
          const lockProfileRemote: Array<{
            readonly envId: EnvironmentId;
            readonly providerInstanceId?: ProviderInstanceId | undefined;
            readonly model?: string | undefined;
            readonly sourceProjectId: ProjectId | undefined;
            readonly remoteProjectId: ProjectId | undefined;
            readonly targetProjectId: ProjectId | undefined;
          }> = [];
          yield* runAgentTest({
            agentId: lockProfileAgentId,
            agent: {
              id: lockProfileAgentId,
              name: "Lock Local With Remote Profile",
              model: { kind: "virtual", virtualModelId: "vm-lock-profile" },
            },
            virtualModel: {
              binding: null,
              strategy: "failover",
              targets: [
                { environmentId: peerA, instanceId: codexInstanceId, model: "gpt-remote" },
                { environmentId: localEnvId, instanceId: codexInstanceId, model: "gpt-local-a" },
              ],
            },
            delegationProfiles: [
              {
                id: "remote-peer-profile",
                name: "Remote Peer Profile",
                prompt: "Be thorough.",
                environmentId: peerA,
                modelSelection: { instanceId: codexInstanceId, model: "gpt-remote" },
              },
            ],
            localCommands: lockProfileLocal,
            remoteCalls: lockProfileRemote,
            run: (service) =>
              Effect.gen(function* () {
                yield* service.delegateTask(agentScope, {
                  task: "Stay local despite remote profile",
                  agentRef: { ownerEnvironmentId: localEnvId, agentId: lockProfileAgentId },
                  profile: "remote-peer-profile",
                  target: { environmentId: localEnvId },
                  isolation: "worktree",
                  mode: "async",
                });
                assert.lengthOf(lockProfileRemote, 0);
                assert.deepEqual(lockProfileLocal, [
                  { modelSelection: { instanceId: codexInstanceId, model: "gpt-local-a" } },
                ]);

                // Without agentRef: explicit local lock with a remote-only model and remote profile
                // must never fall through to cross-environment auto-routing.
                const lockedRemoteModelExit = yield* Effect.exit(
                  service.delegateTask(agentScope, {
                    task: "Stay local even for remote-only model",
                    profile: "remote-peer-profile",
                    target: { environmentId: localEnvId, model: "gpt-remote" },
                    isolation: "worktree",
                    mode: "async",
                  }),
                );
                assert.isTrue(Exit.isFailure(lockedRemoteModelExit));
                assert.lengthOf(lockProfileRemote, 0);

                // Without agentRef: explicitly naming the same remote environment as the profile
                // (omitting model) preserves the profile's remote instance and model.
                yield* service.delegateTask(agentScope, {
                  task: "Use remote profile on matching explicit peer",
                  profile: "remote-peer-profile",
                  target: { environmentId: peerA },
                  isolation: "worktree",
                  mode: "async",
                });
                assert.lengthOf(lockProfileRemote, 1);
                assert.equal(lockProfileRemote[0]?.envId, peerA);
                assert.equal(lockProfileRemote[0]?.providerInstanceId, codexInstanceId);
                assert.equal(lockProfileRemote[0]?.model, "gpt-remote");
              }),
          });

          // P2 #2 (final quota recheck): When primary exhausts quota right before dispatch, fall over to next healthy candidate.
          const finalQuotaAgentId = AgentId.make("agent-final-quota-fallback");
          const finalQuotaLocal: Array<{
            readonly modelSelection: {
              readonly instanceId: ProviderInstanceId;
              readonly model: string;
            };
          }> = [];
          let providerReads = 0;
          yield* runAgentTest({
            agentId: finalQuotaAgentId,
            agent: {
              id: finalQuotaAgentId,
              name: "Final Quota Fallback",
              model: { kind: "virtual", virtualModelId: "vm-final-quota" },
            },
            virtualModel: {
              binding: null,
              strategy: "failover",
              targets: [
                { environmentId: localEnvId, instanceId: codexInstanceId, model: "gpt-local-a" },
                { environmentId: localEnvId, instanceId: codexInstanceId, model: "gpt-local-b" },
              ],
            },
            wrapProviderRegistry: (real) => ({
              ...real,
              getProviders: Effect.sync(() => {
                providerReads += 1;
                if (providerReads >= 2) {
                  return [
                    {
                      ...agentCodexProvider,
                      usageLimits: {
                        checkedAt: "2027-01-02T00:00:00.000Z",
                        windows: [
                          {
                            id: "w-a",
                            label: "gpt-local-a",
                            modelIds: ["gpt-local-a"],
                            usedPercent: 100,
                            resetsAt: "2099-01-02T05:00:00.000Z",
                          },
                          {
                            id: "w-b",
                            label: "gpt-local-b",
                            modelIds: ["gpt-local-b"],
                            usedPercent: 10,
                            resetsAt: "2099-01-02T05:00:00.000Z",
                          },
                        ],
                      },
                    },
                    agentClaudeProvider,
                  ] as ReadonlyArray<ServerProvider>;
                }
                return [agentCodexProvider, agentClaudeProvider];
              }),
            }),
            localCommands: finalQuotaLocal,
            run: (service) =>
              Effect.gen(function* () {
                yield* service.delegateTask(agentScope, {
                  task: "Failover on fresh quota check",
                  agentRef: { ownerEnvironmentId: localEnvId, agentId: finalQuotaAgentId },
                  mode: "async",
                });
                assert.deepEqual(finalQuotaLocal, [
                  { modelSelection: { instanceId: codexInstanceId, model: "gpt-local-b" } },
                ]);
              }),
          });

          // P2 #4 (explicit model): Required skill check evaluates against the resolved target instance, not parent's instance.
          const explicitSkillAgentId = AgentId.make("agent-explicit-resolved-skill");
          const explicitSkillLocal: Array<{
            readonly modelSelection: {
              readonly instanceId: ProviderInstanceId;
              readonly model: string;
            };
          }> = [];
          yield* runAgentTest({
            agentId: explicitSkillAgentId,
            agent: {
              id: explicitSkillAgentId,
              name: "Claude Skill Agent",
              model: { kind: "virtual", virtualModelId: "vm-claude-skill" },
              skills: { mode: "allowlist", include: ["claude-only"], required: ["claude-only"] },
            },
            virtualModel: {
              binding: null,
              strategy: "failover",
              targets: [
                { environmentId: localEnvId, instanceId: claudeInstanceId, model: "claude-local" },
              ],
            },
            providers: [
              { ...agentCodexProvider, skills: [] },
              {
                ...agentClaudeProvider,
                skills: [{ name: "claude-only", path: "/skills/claude-only", enabled: true }],
              },
            ],
            localCommands: explicitSkillLocal,
            run: (service) =>
              Effect.gen(function* () {
                // Parent runs on codex (lacks claude-only); explicit model resolves to claudeAgent (has claude-only).
                yield* service.delegateTask(agentScope, {
                  task: "Use explicit claude model",
                  agentRef: { ownerEnvironmentId: localEnvId, agentId: explicitSkillAgentId },
                  target: { model: "claude-local" },
                  mode: "async",
                });
                assert.deepEqual(explicitSkillLocal, [
                  { modelSelection: { instanceId: claudeInstanceId, model: "claude-local" } },
                ]);
              }),
          });
        }),
    );
  });
});

it.layer(layerMcpSupportBase)("OrchestratorMcpService thread lookup", (it) => {
  const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:thread-lookup"),
    requestNamespace: "client:thread-lookup",
    thread: undefined,
    client: { sessionId: "thread-lookup", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  it.effect("refuses waiting without orchestration capability before reading the target", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const error = yield* mcp
        .waitForThread({ ...client, capabilities: new Set() }, { threadId: bareId })
        .pipe(Effect.flip);
      assert.equal(error.code, "capability_denied");
    }).pipe(
      Effect.provide(
        layerOrchestratorMcp({
          wrapThreads: (real) =>
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              getThreadShell: () => Effect.die("Unauthorized target access"),
            }),
        }),
      ),
    ),
  );
  it.effect("rejects a supervision lane messaging the Router, another lane, or itself", () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:lane-send");
      const botThreadId = ThreadId.make("bot:router-lane-send");
      const targetThreadId = ThreadId.make("thread:lane-send-target");
      const otherTargetThreadId = ThreadId.make("thread:lane-send-other");
      const laneThreadId = botLaneThreadIdFor(targetThreadId);
      const otherLaneThreadId = botLaneThreadIdFor(otherTargetThreadId);
      const botShell: OrchestrationV2ThreadShell = {
        ...liveThreadShell(botThreadId),
        projectId,
        title: "Router",
      };
      const targetShell: OrchestrationV2ThreadShell = {
        ...liveThreadShell(targetThreadId),
        projectId,
        title: "Target",
        status: "running",
      };
      const otherTargetShell: OrchestrationV2ThreadShell = {
        ...liveThreadShell(otherTargetThreadId),
        projectId,
        title: "Other target",
        status: "running",
      };
      const laneShell: OrchestrationV2ThreadShell = {
        ...liveThreadShell(laneThreadId, { activeRunId: RunId.make("run:lane-send-active") }),
        projectId,
        title: "Lane: Target",
        status: "running",
      };
      const otherLaneShell: OrchestrationV2ThreadShell = {
        ...liveThreadShell(otherLaneThreadId),
        projectId,
        title: "Lane: Other",
        status: "running",
      };
      const shells = [botShell, targetShell, otherTargetShell, laneShell, otherLaneShell];
      const byId = new Map(shells.map((shell) => [shell.id, shell] as const));
      const sends: Array<ThreadManagementService.ThreadManagementSendInput> = [];
      const layer = layerOrchestratorMcp({
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            getThreadShell: (threadId) =>
              Effect.succeed(shells.find((shell) => shell.id === threadId) ?? null),
            getThreadRecords: (threadId) =>
              Effect.succeed({
                thread: byId.get(threadId)!,
                runs: [],
                messages: [],
                turnItems: [],
                subagents: [],
                runtimeRequests: [],
                providerThreads: [],
                providerTurns: [],
                nodes: [],
              } as never),
            getProjectThreadRecords: (input) =>
              Effect.succeed({ thread: byId.get(input.threadId)! } as never),
            sendToThread: (sendInput) =>
              Effect.sync(() => {
                sends.push(sendInput);
                return {
                  dispatch: { sequence: 1, storedEvents: [] },
                  message: { id: sendInput.messageId, text: sendInput.text, runId: null },
                  run: {
                    id: RunId.make("run:lane-send-created"),
                    status: "queued",
                    ordinal: 1,
                    threadId: sendInput.threadId,
                  },
                  turnItem: null,
                  delivery: "queued",
                } as never;
              }),
          }),
      });
      const laneScope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:lane-send"),
        requestNamespace: "client:lane-send",
        thread: {
          threadId: laneThreadId,
          providerSessionId: "provider-session:lane-send",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
        botThreadId,
      };

      yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const toRouter = yield* Effect.result(
          mcp.sendToThread(laneScope, {
            environmentId: EnvironmentId.make("environment:lane-send"),
            threadId: botThreadId,
            message: "Report directly",
          }),
        );
        assert.isTrue(Result.isFailure(toRouter));
        if (Result.isFailure(toRouter)) {
          assert.equal(toRouter.failure.code, "invalid_request");
          assert.include(toRouter.failure.message, "t3_bot_lane_escalate");
        }
        const toOtherLane = yield* Effect.result(
          mcp.sendToThread(laneScope, {
            environmentId: EnvironmentId.make("environment:lane-send"),
            threadId: otherLaneThreadId,
            message: "Cross-lane message",
          }),
        );
        assert.isTrue(Result.isFailure(toOtherLane));
        if (Result.isFailure(toOtherLane)) {
          assert.equal(toOtherLane.failure.code, "invalid_request");
          assert.include(toOtherLane.failure.message, "another supervision lane");
        }
        const toSelf = yield* Effect.result(
          mcp.sendToThread(laneScope, {
            environmentId: EnvironmentId.make("environment:lane-send"),
            threadId: laneThreadId,
            message: "Self message",
          }),
        );
        assert.isTrue(Result.isFailure(toSelf));
        if (Result.isFailure(toSelf)) {
          assert.equal(toSelf.failure.code, "invalid_request");
          assert.include(toSelf.failure.message, "another supervision lane or itself");
        }
        assert.lengthOf(sends, 0);

        const toTarget = yield* mcp.sendToThread(laneScope, {
          environmentId: EnvironmentId.make("environment:lane-send"),
          threadId: targetThreadId,
          message: "Drive the target thread",
        });
        assert.equal(toTarget.threadId, targetThreadId);
        assert.lengthOf(sends, 1);
        assert.equal(sends[0]?.threadId, targetThreadId);
        assert.equal(sends[0]?.senderThreadId, laneThreadId);
      }).pipe(Effect.provide(layer));
    }),
  );
});

it.layer(layerMcpSupportBase)("OrchestratorMcpService thread list", (it) => {
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:thread-list"),
    requestNamespace: "client:thread-list",
    thread: undefined,
    client: { sessionId: "thread-list", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };
  const shell = (
    id: string,
    projectId: string,
    snoozed: boolean,
    waiting = false,
    pinned = false,
  ): OrchestrationV2ThreadShell => ({
    ...liveThreadShell(ThreadId.make(id)),
    projectId: ProjectId.make(projectId),
    status: "completed",
    snoozedUntil: snoozed ? DateTime.makeUnsafe("2099-01-01T00:00:00Z") : null,
    pinnedAt: pinned ? DateTime.makeUnsafe("2026-01-01T00:00:00Z") : null,
    blockedOnThreadWait: waiting,
    pendingBackgroundTasks: waiting
      ? [
          {
            taskId: "task-subagent",
            kind: "subagent",
            description: "Review the diff",
            parentTaskId: "task-parent",
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: ThreadId.make("thread:b-child"),
          },
          { taskId: "task-tests", kind: "command", awaited: true },
        ]
      : [],
  });
  const shells: ReadonlyArray<OrchestrationV2ThreadShell> = [
    shell("thread:a-snoozed", "project:a", true),
    {
      ...shell("thread:a-awake", "project:a", false),
      title: "Re\u0301sume\u0301 parser fix",
    },
    shell("thread:b-snoozed", "project:b", true, true, true),
    {
      ...shell("thread:a-awaiting-command", "project:a", false),
      activityRunStatus: null,
      pendingBackgroundTasks: [{ taskId: "sleep-600", kind: "command", awaited: true }],
    },
    {
      ...shell("thread:c-settled", "project:c", false),
      settledOverride: "settled",
      settledAt: DateTime.makeUnsafe("2026-01-02T00:00:00Z"),
    },
    {
      ...shell("thread:c-awaiting-command", "project:c", false),
      activityRunStatus: null,
      pendingBackgroundTasks: [{ taskId: "sleep-600", kind: "command", awaited: true }],
    },
  ];
  const activePage =
    (
      threads: ReadonlyArray<OrchestrationV2ThreadShell>,
    ): ThreadManagementService.ThreadManagementService["Service"]["listActiveThreadPage"] =>
    ({ projectId, archived, cursor, limit }) => {
      const matching = threads.filter(
        (thread) =>
          (thread.archivedAt !== null) === (archived === true) &&
          (projectId === null || thread.projectId === projectId),
      );
      return Effect.succeed({
        total: matching.length,
        threads: matching.slice(cursor, cursor + limit),
      });
    };
  const shellRequests: Array<ReadonlyArray<ThreadId>> = [];
  const service = layerOrchestratorMcp({
    wrapThreads: (real) =>
      ThreadManagementService.ThreadManagementService.of({
        ...real,
        listActiveThreadPage: activePage(shells),
        listProjectThreads: (input) =>
          Effect.succeed(
            shells.filter(
              (thread) =>
                (input.projectId === undefined || thread.projectId === input.projectId) &&
                (input.threadId === undefined || thread.id === input.threadId) &&
                (thread.archivedAt !== null) === (input.archived === true) &&
                (!input.liveCandidatesOnly || isLiveSubagentShell(thread)),
            ),
          ),
        readShellSnapshot: (options) => {
          const threadIds = options?.threadIds ?? shells.map((thread) => thread.id);
          shellRequests.push(threadIds);
          const requested = shells.filter((thread) => threadIds.includes(thread.id));
          return Effect.succeed(Effect.succeed(makeShellSnapshot(requested)));
        },
      }),
    wrapProjects: (real) =>
      ProjectService.ProjectService.of({
        ...real,
        getById: (id) =>
          shells.some((thread) => thread.projectId === id)
            ? Effect.succeedSome(makeProject({ id, title: id, workspaceRoot: `/projects/${id}` }))
            : Effect.succeedNone,
      }),
  });

  it.effect("lists snoozed threads across every project with allProjects", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp.listThreads(client, {
        allProjects: true,
        projectId: ProjectId.make("project:a"),
        snoozed: true,
      });
      assert.equal(listed.projectId, null);
      assert.deepStrictEqual(
        listed.threads.map((thread) => [thread.threadId, thread.projectId]),
        [
          [ThreadId.make("thread:a-snoozed"), ProjectId.make("project:a")],
          [ThreadId.make("thread:b-snoozed"), ProjectId.make("project:b")],
        ],
      );
      assert.deepStrictEqual(
        listed.threads.map((thread) => thread.pinned),
        [false, true],
      );
      assert.deepStrictEqual(
        listed.threads.map((thread) => [thread.blockedOnThreadWait, thread.pendingBackgroundTasks]),
        [
          [false, []],
          [
            true,
            [
              {
                taskId: "task-subagent",
                kind: "subagent",
                description: "Review the diff",
                childThreadId: ThreadId.make("thread:b-child"),
              },
              { taskId: "task-tests", kind: "command", awaited: true },
            ],
          ],
        ],
      );
    }).pipe(Effect.provide(service)),
  );

  it.effect("keeps tied archived threads on separate pages", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const ids = [ThreadId.make("thread:archive-Z"), ThreadId.make("thread:archive-a")];
      for (const id of ids) {
        yield* store.apply(
          threadCreatedEvent(`create:${id}`, makeThread(id, EPOCH, { archivedAt: EPOCH })),
        );
      }
      ids.sort((a, b) => b.localeCompare(a));
      for (const [cursor, id] of ids.entries()) {
        const page = yield* mcp.listThreads(client, {
          allProjects: true,
          archived: true,
          limit: 1,
          cursor,
        });
        assert.equal(page.total, ids.length);
        assert.equal(page.nextCursor, cursor === 0 ? 1 : null);
        assert.deepStrictEqual(
          page.threads.map((thread) => [thread.threadId, thread.archivedAt]),
          [[id, DateTime.formatIso(EPOCH)]],
        );
      }
      const active = yield* mcp.listThreads(client, { allProjects: true });
      assert.isFalse(active.threads.some((thread) => ids.includes(thread.threadId)));
    }).pipe(Effect.provide(layerOrchestratorMcp())),
  );

  it.effect("does not list the copy of a moved thread as an ordinary active thread", () => {
    const destinationThreadId = ThreadId.make("thread:import:moved");
    const threads: ReadonlyArray<OrchestrationV2ThreadShell> = [
      shell("thread:stays", "project:a", false),
      {
        ...shell("thread:moved", "project:a", false),
        handoff: {
          state: "departed",
          handoffId: "handoff:moved",
          environmentId: EnvironmentId.make("environment:destination"),
          label: "Destination",
          threadId: destinationThreadId,
        },
      },
    ];
    const moved = layerOrchestratorMcp({
      wrapThreads: (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          listProjectThreads: () => Effect.succeed(threads),
          readShellSnapshot: (options) =>
            Effect.succeed(
              Effect.succeed(
                makeShellSnapshot(
                  threads.filter((thread) => options?.threadIds?.includes(thread.id) ?? true),
                ),
              ),
            ),
        }),
    });
    return Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp.listThreads(client, { allProjects: true, settled: false });
      // Leaving the copy out and naming its destination both tell the caller where the thread is.
      const unmarked = listed.threads.filter(
        (thread) =>
          thread.threadId !== "thread:stays" &&
          !JSON.stringify(thread).includes(destinationThreadId),
      );
      assert.deepStrictEqual(
        unmarked.map((thread) => thread.threadId),
        [],
      );
      assert.isTrue(listed.threads.some((thread) => thread.threadId === "thread:stays"));
    }).pipe(Effect.provide(moved));
  });

  it.effect("counts a thread holding awaited background work as live in the status filter", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp.listThreads(client, {
        projectId: ProjectId.make("project:a"),
        statuses: ["preparing", "queued", "starting", "running", "waiting"],
      });
      assert.deepStrictEqual(
        listed.threads.map((thread) => thread.threadId),
        ["thread:a-awaiting-command"],
      );
    }).pipe(Effect.provide(service)),
  );

  it.effect("builds shells only for the threads on the page", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      shellRequests.length = 0;
      const listed = yield* mcp.listThreads(client, {
        projectId: ProjectId.make("project:a"),
        limit: 1,
      });
      assert.deepStrictEqual(
        [listed.threads.map((thread) => thread.threadId), listed.total, listed.nextCursor],
        [["thread:a-snoozed"], 3, 1],
      );
      assert.deepStrictEqual(shellRequests, [[ThreadId.make("thread:a-snoozed")]]);
    }).pipe(Effect.provide(service)),
  );

  it.effect(
    "keeps total and pagination consistent when either on-page or off-page candidates drift without a SQL snapshot",
    () =>
      Effect.gen(function* () {
        const firstId = ThreadId.make("thread:a-first");
        const secondId = ThreadId.make("thread:a-second");
        const firstCompleted = shell("thread:a-first", "project:a", false);
        const secondCompleted = shell("thread:a-second", "project:a", false);
        const makeRunning = (base: OrchestrationV2ThreadShell): OrchestrationV2ThreadShell => ({
          ...base,
          status: "running",
          activityRunStatus: "running",
        });

        for (const drifting of ["first", "second"] as const) {
          const shellsById = new Map<ThreadId, OrchestrationV2ThreadShell>([
            [firstId, drifting === "first" ? makeRunning(firstCompleted) : firstCompleted],
            [secondId, drifting === "second" ? makeRunning(secondCompleted) : secondCompleted],
          ]);
          const mockService = layerOrchestratorMcp({
            withoutSql: true,
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                listProjectThreads: () =>
                  Effect.succeed([
                    { ...firstCompleted, knownStatus: "completed" as const },
                    { ...secondCompleted, knownStatus: "completed" as const },
                  ]),
                readShellSnapshot: (options) =>
                  Effect.succeed(
                    Effect.succeed(
                      makeShellSnapshot(
                        (options?.threadIds ?? []).flatMap((id) => shellsById.get(id) ?? []),
                      ),
                    ),
                  ),
              }),
            wrapProjects: (real) =>
              ProjectService.ProjectService.of({
                ...real,
                getById: (id) =>
                  id === ProjectId.make("project:a")
                    ? Effect.succeedSome(
                        makeProject({ id, title: id, workspaceRoot: `/projects/${id}` }),
                      )
                    : Effect.succeedNone,
              }),
          });
          const listed = yield* Effect.gen(function* () {
            const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
            return yield* mcp.listThreads(client, {
              projectId: ProjectId.make("project:a"),
              statuses: ["completed"],
              limit: 1,
            });
          }).pipe(Effect.provide(mockService));
          assert.deepStrictEqual(
            listed.threads.map((thread) => thread.threadId),
            [drifting === "first" ? secondId : firstId],
          );
          assert.equal(listed.total, 1);
          assert.equal(listed.nextCursor, null);
        }
      }),
  );

  it.effect(
    "reads listProjectThreads and shell snapshots from one SQLite WAL snapshot across concurrent run starts",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-list-snapshot-" });
          const dbPath = path.join(tmpDir, "statev2.sqlite");
          const afterList = yield* Deferred.make<void>();
          const writeDone = yield* Deferred.make<void>();
          let hookArmed = false;

          const projectId = ProjectId.make("project:wal-snapshot");
          const threadId = ThreadId.make("thread:wal-snapshot");
          const modelSelection: ModelSelection = {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4",
          };

          const walLayer = layerIsolatedMcpEnvironment({
            name: "mcp-list-wal-snapshot",
            adapters: [
              makeStubAdapter(ProviderInstanceId.make("codex"), ProviderDriverKind.make("codex")),
            ],
            dbPath,
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                listProjectThreads: (input) =>
                  Effect.gen(function* () {
                    const listed = yield* real.listProjectThreads(input);
                    if (hookArmed) {
                      hookArmed = false;
                      yield* Deferred.succeed(afterList, undefined);
                      yield* Deferred.await(writeDone);
                    }
                    return listed;
                  }),
              }),
          });

          yield* Effect.gen(function* () {
            const projects = yield* ProjectService.ProjectService;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;

            yield* projects.create({
              commandId: CommandId.make("cmd:wal:project"),
              projectId,
              title: "WAL Snapshot",
              workspaceRoot: tmpDir,
            });
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("cmd:wal:create"),
              threadId,
              projectId,
              title: "Idle thread",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });

            // Start a turn on the writer connection while listThreads sits between
            // candidate listing and shell loading on its read-only WAL transaction.
            const writerFiber = yield* Effect.gen(function* () {
              yield* Deferred.await(afterList);
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("cmd:wal:start-1"),
                threadId,
                messageId: MessageId.make("msg:wal:1"),
                text: "Start turn",
                attachments: [],
                dispatchMode: { type: "start_immediately" },
                createdBy: "user",
                creationSource: "web",
              });
            }).pipe(Effect.ensuring(Deferred.succeed(writeDone, undefined)), Effect.forkChild);

            hookArmed = true;
            const duringRace = yield* mcp.listThreads(client, {
              projectId,
              statuses: ["idle"],
            });
            yield* Fiber.join(writerFiber);

            assert.equal(duringRace.total, 1);
            assert.deepStrictEqual(
              duringRace.threads.map((thread) => [thread.threadId, thread.status]),
              [[threadId, "idle"]],
            );

            // After the read snapshot closes, the committed new run is visible.
            const afterRace = yield* mcp.listThreads(client, {
              projectId,
              statuses: ["idle"],
            });
            assert.equal(afterRace.total, 0);
            assert.deepStrictEqual(afterRace.threads, []);
          }).pipe(Effect.provide(walLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("never holds every thread's shell at once to fill a page of finished threads", () => {
    const projectId = ProjectId.make("project:many-finished");
    const threadCount = 1_200;
    const requestSizes: Array<number> = [];
    const recorded = layerOrchestratorMcp({
      wrapThreads: (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          readShellSnapshot: (options) => {
            requestSizes.push(options?.threadIds?.length ?? Number.POSITIVE_INFINITY);
            return real.readShellSnapshot(options);
          },
        }),
    });
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      for (let index = 0; index < threadCount; index += 1) {
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:many-finished-${index}`),
          threadId: ThreadId.make(`thread:many-finished-${index}`),
          projectId,
          title: `Thread ${index}`,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "system",
          creationSource: "server",
        });
      }
      const listed = yield* mcp.listThreads(client, {
        allProjects: true,
        statuses: ["failed", "interrupted", "cancelled"],
        limit: 12,
      });
      assert.deepStrictEqual([listed.threads, listed.total], [[], 0]);
      assert.isBelow(Math.max(0, ...requestSizes), threadCount);
    }).pipe(Effect.provide(recorded));
  });

  it.effect("a finished-only page keeps its status when a new run starts during the read", () => {
    const listed = Deferred.makeUnsafe<void>();
    const resume = Deferred.makeUnsafe<void>();
    const service = layerOrchestratorMcp({
      wrapThreads: (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          listProjectThreads: (query) =>
            real
              .listProjectThreads(query)
              .pipe(
                Effect.tap(Deferred.succeed(listed, undefined)),
                Effect.tap(Deferred.await(resume)),
              ),
        }),
    });
    return Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:changing-status");
      const title = "Changing status mid-page";
      yield* store.apply(
        threadCreatedEvent("list:created", { ...makeThread(threadId, EPOCH), title }),
      );
      const start = (ordinal: number, status: "completed" | "running") =>
        store.apply(
          runEvent(
            `list:run:${ordinal}`,
            "run.created",
            makeRun({
              id: RunId.make(`run:changing-status:${ordinal}`),
              ordinal,
              status,
              threadId,
              startedAt: EPOCH,
              completedAt: status === "completed" ? EPOCH : null,
            }),
          ),
        );
      yield* start(1, "completed");
      const read = mcp.listThreads(client, {
        allProjects: true,
        titleContains: title,
        statuses: ["completed"],
        limit: 1,
      });
      const first = yield* Effect.forkChild(read);
      yield* Deferred.await(listed);
      const writer = yield* start(2, "running").pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(resume, undefined);
      const page = yield* Fiber.join(first);
      yield* Fiber.join(writer);
      assert.deepStrictEqual(
        page.threads.map((thread) => thread.status),
        ["completed"],
      );
      assert.equal(page.total, 1);
      assert.equal((yield* read).total, 0);
    }).pipe(Effect.provide(service));
  });

  it.effect("keeps a page within the result budget and resumes at the thread left out", () => {
    // One page by `limit`, so only the size cap can split it.
    const threads = Array.from({ length: 100 }, (_, index) =>
      shell(`thread:paged-${index}`, "project:paged", false),
    );
    // The first thread has no shell, so the cursor runs one ahead of the rows listed.
    const withShells = threads.slice(1);
    const paged = layerOrchestratorMcp({
      wrapThreads: (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          listActiveThreadPage: activePage(threads),
          readShellSnapshot: (options) => {
            const threadIds = options?.threadIds ?? [];
            return Effect.succeed(
              Effect.succeed(
                makeShellSnapshot(withShells.filter((thread) => threadIds.includes(thread.id))),
              ),
            );
          },
        }),
    });
    return Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed: Array<ThreadId> = [];
      let pages = 0;
      let cursor: number | null = 0;
      while (cursor !== null) {
        const page: OrchestratorMcpThreadListResult = yield* mcp.listThreads(client, {
          allProjects: true,
          limit: 100,
          cursor,
        });
        // Claude Code saves MCP results over ~25k tokens to a file instead of showing them.
        assert.isAtMost(Buffer.byteLength(JSON.stringify(page), "utf8"), 30_000);
        listed.push(...page.threads.map((thread) => thread.threadId));
        pages += 1;
        cursor = page.nextCursor;
      }
      assert.isAbove(pages, 1);
      assert.deepStrictEqual(
        listed,
        withShells.map((thread) => thread.id),
      );
    }).pipe(Effect.provide(paged));
  });

  it.effect(
    "keeps a page within the result budget when one row's background command is long",
    () => {
      const threads = [
        {
          ...shell("thread:long-command", "project:long", false),
          pendingBackgroundTasks: [
            { taskId: "shell-1", kind: "command" as const, description: "x".repeat(40_000) },
          ],
        },
        shell("thread:after-long-command", "project:long", false),
      ];
      const long = layerOrchestratorMcp({
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            listActiveThreadPage: activePage(threads),
            readShellSnapshot: (options) => {
              const threadIds = options?.threadIds ?? [];
              return Effect.succeed(
                Effect.succeed(
                  makeShellSnapshot(threads.filter((thread) => threadIds.includes(thread.id))),
                ),
              );
            },
          }),
      });
      return Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const page = yield* mcp.listThreads(client, { allProjects: true, limit: 1 });
        assert.deepStrictEqual(
          [page.threads.map((thread) => thread.threadId), page.nextCursor],
          [["thread:long-command"], 1],
        );
        assert.isAtMost(Buffer.byteLength(JSON.stringify(page), "utf8"), 30_000);
      }).pipe(Effect.provide(long));
    },
  );
});

it.live(
  "delegates multi-repository worktree children from non-Git parent containers and cross-project multi-repository targets",
  () => {
    const codexInstanceId = ProviderInstanceId.make("codex");
    const driver = ProviderDriverKind.make("codex");
    const modelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" };
    const provider: ServerProvider = {
      instanceId: codexInstanceId,
      driver,
      enabled: true,
      installed: true,
      version: "test",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-09-13T00:00:00.000Z",
      models: [{ slug: "gpt-5.4", name: "gpt-5.4", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
    };
    const delegatedCommands: Array<
      Extract<OrchestrationV2ServerCommand, { type: "delegated_task.request" }>
    > = [];
    const layer = layerIsolatedMcpEnvironment({
      name: "mcp-multi-repo-delegate",
      settings: {
        providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
        branchNamingMode: "static",
      },
      providers: [provider],
      adapters: [makeStubAdapter(codexInstanceId, driver)],
      realWorkspaceProvisioner: true,
      wrapThreads: (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type === "delegated_task.request") delegatedCommands.push(command);
              return yield* real.dispatch(command);
            }),
        }),
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projects = yield* ProjectService.ProjectService;
        const launches = yield* ThreadLaunchService.ThreadLaunchService;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;

        const tempRoot = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-multi-repo-" }),
        );
        const initRepo = (
          name: string,
          baseBranch: string,
          feature?: { readonly branch: string; readonly message: string },
        ) =>
          Effect.gen(function* () {
            const repoDir = path.join(tempRoot, name);
            yield* fs.makeDirectory(repoDir);
            const commands: Array<ReadonlyArray<string>> = [
              ["init", "-b", baseBranch],
              ["config", "user.email", "delegate@example.test"],
              ["config", "user.name", "Delegate"],
              ["commit", "--allow-empty", "-m", `${name} base`],
              ...(feature === undefined
                ? []
                : [
                    ["checkout", "-b", feature.branch],
                    ["commit", "--allow-empty", "-m", feature.message],
                  ]),
            ];
            for (const args of commands) {
              yield* git.execute({ operation: "mcp-multi-repo-test", cwd: repoDir, args });
            }
            return yield* fs.realPath(repoDir);
          });
        const repoA = yield* initRepo("repo-a", "main", {
          branch: "feature/a",
          message: "repo-a feature",
        });
        const repoB = yield* initRepo("repo-b", "main", {
          branch: "feature/b",
          message: "repo-b feature",
        });
        const targetRepoA = yield* initRepo("target-repo-a", "main");
        const targetRepoB = yield* initRepo("target-repo-b", "main", {
          branch: "other",
          message: "target-repo-b other",
        });
        const sourceRepo = yield* initRepo("source-repo", "main");

        const rootConfig = (
          roots: ReadonlyArray<{
            readonly id: string;
            readonly alias: string;
            readonly sourcePath: string;
            readonly defaultBaseRef?: string;
          }>,
        ) => ({
          roots: roots.map((root) => ({
            id: WorkspaceRootId.make(root.id),
            alias: TrimmedNonEmptyString.make(root.alias),
            sourcePath: TrimmedNonEmptyString.make(root.sourcePath),
            description: "",
            defaultSelected: true,
            accessIntent: "write" as const,
            ...(root.defaultBaseRef === undefined ? {} : { defaultBaseRef: root.defaultBaseRef }),
          })),
        });
        const multiProject = yield* projects.create({
          commandId: CommandId.make("mcp-multi-repo-project"),
          projectId: ProjectId.make("project:mcp-multi-repo-delegate"),
          title: TrimmedNonEmptyString.make("multi repo"),
          workspaceRoot: repoA,
          workspaceConfig: rootConfig([
            { id: "root-a", alias: "repo-a", sourcePath: repoA },
            { id: "root-b", alias: "repo-b", sourcePath: repoB },
          ]),
        });
        const targetProject = yield* projects.create({
          commandId: CommandId.make("mcp-multi-repo-target-project"),
          projectId: ProjectId.make("project:mcp-multi-repo-target"),
          title: TrimmedNonEmptyString.make("target multi repo"),
          workspaceRoot: targetRepoA,
          workspaceConfig: rootConfig([
            {
              id: "target-root-a",
              alias: "target-repo-a",
              sourcePath: targetRepoA,
              defaultBaseRef: "HEAD",
            },
            {
              id: "target-root-b",
              alias: "target-repo-b",
              sourcePath: targetRepoB,
              defaultBaseRef: "main",
            },
          ]),
        });
        const sourceProject = yield* projects.create({
          commandId: CommandId.make("mcp-cross-source-project"),
          projectId: ProjectId.make("project:mcp-cross-source"),
          title: TrimmedNonEmptyString.make("source repo"),
          workspaceRoot: sourceRepo,
        });

        const settledStatuses = new Set(["starting", "failed", "cancelled"]);
        const waitPrepared = (threadId: ThreadId) =>
          Effect.gen(function* () {
            const current = yield* threads.getThreadProjection(threadId);
            if (settledStatuses.has(current.runs[0]?.status ?? "")) return current;
            yield* threads.streamStoredEventsFrom({ threadId, eventType: "run.updated" }).pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "run.updated" &&
                  settledStatuses.has(stored.event.payload.status),
              ),
              Stream.take(1),
              Stream.runDrain,
            );
            return yield* threads.getThreadProjection(threadId);
          });
        const expectPrepared = (threadId: ThreadId, label: string) =>
          waitPrepared(threadId).pipe(
            Effect.tap((projection) =>
              Effect.sync(() => {
                assert.equal(
                  projection.runs[0]?.status,
                  "starting",
                  `${label}: expected the run to leave preparing, got ${projection.runs[0]?.status}`,
                );
              }),
            ),
          );
        const launchParent = (input: {
          readonly key: string;
          readonly projectId: ProjectId;
          readonly strategy: ThreadLaunchService.ThreadLaunchWorkspaceStrategy;
          readonly title: string;
        }) =>
          Effect.gen(function* () {
            const launched = yield* launches.launch({
              commandId: CommandId.make(`launch:${input.key}`),
              threadId: ThreadId.make(`thread:${input.key}`),
              projectId: input.projectId,
              title: input.title,
              titleRenamed: true,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              workspaceStrategy: input.strategy,
              initialMessage: {
                messageId: MessageId.make(`message:${input.key}`),
                text: "Work on the repositories in this parent thread.",
                attachments: [],
              },
              createdBy: "user",
              creationSource: "web",
            });
            const prepared = yield* expectPrepared(launched.threadId, input.key);
            return prepared;
          });
        const scopeFor = (threadId: ThreadId): McpInvocationScope => ({
          environmentId: defaultEnvDescriptor.environmentId,
          requestNamespace: `provider-session:${threadId}`,
          thread: {
            threadId,
            providerSessionId: `provider-session:${threadId}`,
            providerInstanceId: codexInstanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        });
        const delegateWorktree = (input: {
          readonly key: string;
          readonly parentThreadId: ThreadId;
          readonly projectId?: ProjectId;
        }) =>
          Effect.gen(function* () {
            const delegated = yield* service.delegateTask(scopeFor(input.parentThreadId), {
              task: "Change both repositories in an isolated worktree.",
              title: `Worktree ${input.key}`,
              ...(input.projectId === undefined ? {} : { target: { projectId: input.projectId } }),
              isolation: "worktree",
              mode: "async",
              clientRequestId: `delegate:${input.key}`,
            });
            const parent = yield* orchestrator.getThreadProjection(input.parentThreadId);
            const childThreadId = parent.subagents.find(
              (task) => task.id === delegated.taskId,
            )?.childThreadId;
            assert.isNotNull(childThreadId ?? null);
            const child = yield* expectPrepared(childThreadId!, input.key);
            return { child, childThreadId: childThreadId! };
          });
        const commitOf = (cwd: string, revision: string) =>
          git.resolveCommit({ cwd, revision }).pipe(Effect.map((commit) => commit.commitSha));
        const headOf = (cwd: string) => commitOf(cwd, "HEAD");
        const assertSameProjectChild = (input: {
          readonly parent: OrchestrationV2ThreadProjection;
          readonly childThreadId: ThreadId;
        }) =>
          Effect.gen(function* () {
            const child = yield* orchestrator.getThreadProjection(input.childThreadId);
            const parentBindings = input.parent.thread.workspace?.bindings ?? [];
            const childBindings = child.thread.workspace?.bindings ?? [];
            assert.lengthOf(parentBindings, 2);
            assert.lengthOf(childBindings, 2);
            assert.deepEqual(
              childBindings.map((binding) => binding.rootId).toSorted(),
              parentBindings.map((binding) => binding.rootId).toSorted(),
            );
            for (const parentBinding of parentBindings) {
              const childBinding = childBindings.find(
                (binding) => binding.rootId === parentBinding.rootId,
              )!;
              assert.notEqual(childBinding.executionPath, parentBinding.executionPath);
              assert.equal(
                yield* headOf(childBinding.executionPath),
                yield* headOf(parentBinding.executionPath),
              );
            }
          });

        const parentExisting = yield* launchParent({
          key: "multi-parent-existing",
          projectId: multiProject.id,
          strategy: { type: "root" },
          title: "Parent existing",
        });
        assert.equal(parentExisting.thread.workspace?.mode, "existing");
        const existingChild = yield* delegateWorktree({
          key: "multi-child-existing",
          parentThreadId: parentExisting.thread.id,
        });
        yield* assertSameProjectChild({
          parent: parentExisting,
          childThreadId: existingChild.childThreadId,
        });

        const parentIsolated = yield* launchParent({
          key: "multi-parent-isolated",
          projectId: multiProject.id,
          strategy: {
            type: "worktree",
            baseRef: "HEAD",
            branch: "parent-isolated",
            startFromOrigin: false,
          },
          title: "Parent isolated",
        });
        assert.equal(parentIsolated.thread.workspace?.mode, "isolated");
        const isolatedChild = yield* delegateWorktree({
          key: "multi-child-isolated",
          parentThreadId: parentIsolated.thread.id,
        });
        yield* assertSameProjectChild({
          parent: parentIsolated,
          childThreadId: isolatedChild.childThreadId,
        });

        const tempParentKey = "multi-parent-temp";
        const tempParentThreadId = ThreadId.make(`thread:${tempParentKey}`);
        yield* launches.launch({
          commandId: CommandId.make(`launch:${tempParentKey}`),
          threadId: tempParentThreadId,
          projectId: multiProject.id,
          title: "Parent temp branch",
          titleRenamed: true,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "worktree", baseRef: "HEAD", startFromOrigin: false },
          createdBy: "user",
          creationSource: "web",
        });
        yield* threads
          .streamStoredEventsFrom({
            threadId: tempParentThreadId,
            eventType: "thread.metadata-updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "thread.metadata-updated" &&
                stored.event.payload.workspace !== undefined,
            ),
            Stream.take(1),
            Stream.runDrain,
          );
        const parentTemp = yield* orchestrator.getThreadProjection(tempParentThreadId);
        const tempBindings = parentTemp.thread.workspace?.bindings ?? [];
        assert.lengthOf(tempBindings, 2);
        for (const binding of tempBindings) {
          assert.match(binding.launchBranch ?? "", /^t3-multi-/);
        }
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`start:${tempParentKey}`),
          threadId: tempParentThreadId,
          messageId: MessageId.make(`message:${tempParentKey}`),
          text: "Work on the repositories in this parent thread.",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const tempBeforeDelegation = delegatedCommands.length;
        const tempDelegation = yield* service.delegateTask(scopeFor(tempParentThreadId), {
          task: "Change both repositories in an isolated worktree.",
          title: "Worktree multi-child-temp",
          isolation: "worktree",
          mode: "async",
          clientRequestId: "delegate:multi-child-temp",
        });
        const tempParentAfterDelegate = yield* orchestrator.getThreadProjection(tempParentThreadId);
        const tempChildThreadId = tempParentAfterDelegate.subagents.find(
          (task) => task.id === tempDelegation.taskId,
        )?.childThreadId;
        assert.isNotNull(tempChildThreadId ?? null);
        const tempDelegationCommand = delegatedCommands
          .slice(tempBeforeDelegation)
          .find((command) => command.type === "delegated_task.request");
        assert.isNotNull(tempDelegationCommand ?? null);
        const tempWorkspaceStrategy = tempDelegationCommand!.workspaceStrategy;
        assert.equal(tempWorkspaceStrategy?.type, "worktree");
        const tempBaseRefByRootId =
          tempWorkspaceStrategy?.type === "worktree"
            ? tempWorkspaceStrategy.baseRefByRootId
            : undefined;
        assert.isNotNull(tempBaseRefByRootId ?? null);
        const tempBaseRefValues = Object.values(tempBaseRefByRootId!);
        assert.lengthOf(tempBaseRefValues, 2);
        for (const baseRef of tempBaseRefValues) {
          assert.match(baseRef, /^[0-9a-f]{40}$/);
          assert.notMatch(baseRef, /^t3-multi-/);
        }
        yield* expectPrepared(tempChildThreadId!, "multi-child-temp");
        yield* assertSameProjectChild({
          parent: tempParentAfterDelegate,
          childThreadId: tempChildThreadId!,
        });

        const sourceParent = yield* launchParent({
          key: "cross-source-parent",
          projectId: sourceProject.id,
          strategy: { type: "root" },
          title: "Source parent",
        });
        const expectedTargetHeads = new Map<string, string>([
          ["target-root-a", yield* headOf(targetRepoA)],
          ["target-root-b", yield* commitOf(targetRepoB, "main")],
        ]);
        assert.notEqual(
          yield* commitOf(targetRepoB, "main"),
          yield* headOf(targetRepoB),
          "the target repository is checked out on another branch than its defaultBaseRef",
        );
        const crossBeforeDelegation = delegatedCommands.length;
        const crossChild = yield* delegateWorktree({
          key: "cross-multi-child",
          parentThreadId: sourceParent.thread.id,
          projectId: targetProject.id,
        });
        const crossDelegationCommand = delegatedCommands
          .slice(crossBeforeDelegation)
          .find((command) => command.type === "delegated_task.request");
        assert.isNotNull(crossDelegationCommand ?? null);
        const crossWorkspaceStrategy = crossDelegationCommand!.workspaceStrategy;
        assert.equal(crossWorkspaceStrategy?.type, "worktree");
        const crossBaseRefByRootId =
          crossWorkspaceStrategy?.type === "worktree"
            ? crossWorkspaceStrategy.baseRefByRootId
            : undefined;
        assert.isNotNull(crossBaseRefByRootId ?? null);
        const crossRootABaseRef = crossBaseRefByRootId![WorkspaceRootId.make("target-root-a")];
        assert.notEqual(crossRootABaseRef, "HEAD");
        assert.match(crossRootABaseRef ?? "", /^(main|[0-9a-f]{40})$/);
        assert.equal(crossBaseRefByRootId![WorkspaceRootId.make("target-root-b")], "main");
        const crossThread = yield* orchestrator.getThreadProjection(crossChild.childThreadId);
        assert.equal(crossThread.thread.projectId, targetProject.id);
        assert.deepEqual(crossThread.thread.workspaceConfiguration, targetProject.workspaceConfig);
        const crossBindings = crossThread.thread.workspace?.bindings ?? [];
        assert.lengthOf(crossBindings, 2);
        for (const binding of crossBindings) {
          const expectedHead = expectedTargetHeads.get(binding.rootId);
          assert.isDefined(expectedHead);
          assert.notEqual(
            binding.executionPath,
            binding.sourcePathAtBind,
            "the child must get independent checkouts",
          );
          assert.equal(yield* headOf(binding.executionPath), expectedHead);
        }
      }).pipe(
        Effect.provide(
          layer.pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
        ),
      ),
    );
  },
);

describe("OrchestratorMcpService thread stop", () => {
  const driver = ProviderDriverKind.make("codex");
  const instanceId = ProviderInstanceId.make("codex");
  const modelSelection = { instanceId, model: "gpt-5.4" };
  const threadId = ThreadId.make("thread:mcp-stop");
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-stop"),
    requestNamespace: "client:mcp-stop",
    thread: undefined,
    client: { sessionId: "mcp-stop", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  // A provider whose turns run until they are interrupted.
  const liveAdapter = (cwd: string): ProviderAdapter.ProviderAdapter["Service"] => ({
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId: appThreadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${appThreadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: `native:${appThreadId}`, strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: null,
                ordinal: turn.providerTurnOrdinal,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            }).pipe(Effect.asVoid),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  });

  it.effect(
    "t3_thread_interrupt stop reports the run it interrupted on a running turn with a queued message",
    () =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("mcp-thread-stop");
        const layerTest = layerIsolatedMcpEnvironment({
          name: "mcp-thread-stop",
          adapters: [liveAdapter(cwd)],
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const send = (text: string, type: "start_immediately" | "queue_after_active") =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`send:${text}`),
              threadId,
              messageId: MessageId.make(`message:${text}`),
              text,
              attachments: [],
              dispatchMode: { type },
              createdBy: "user",
              creationSource: "web",
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId: ProjectId.make("project:mcp-stop"),
            title: "Stop",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const running = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* send("work", "start_immediately");
          yield* worker.drain();
          yield* Fiber.join(running);
          yield* send("later", "queue_after_active");
          const before = yield* orchestrator.getThreadProjection(threadId);
          const runningRun = before.runs.find((run) => run.status === "running")!;
          assert.equal(before.runs.filter((run) => run.status === "queued").length, 1);
          // A task the thread delegated, running when the thread is stopped.
          const childRunning = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" &&
                event.threadId !== threadId &&
                event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("delegate"),
            parentThreadId: threadId,
            parentRunId: runningRun.id,
            parentNodeId: runningRun.rootNodeId!,
            task: "child work",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          const childThreadId = (yield* orchestrator.getThreadProjection(threadId)).subagents[0]!
            .childThreadId!;

          const stopped = yield* service.interruptThread(client, {
            threadId,
            stop: true,
            clientRequestId: "stop",
            reason: "Make room",
          });
          assert.deepEqual(stopped, {
            threadId,
            runId: runningRun.id,
            status: "interrupt_requested",
          });
          // An agent's Stop must not read as the user's, on its thread or a task it delegated.
          const interruptMessages = (id: ThreadId) =>
            orchestrator
              .getThreadProjection(id)
              .pipe(
                Effect.map(({ turnItems }) =>
                  turnItems.flatMap((item) =>
                    item.type === "run_interrupt_request" ? [item.message] : [],
                  ),
                ),
              );
          const expectedMessage = "Stopped by an agent: Make room";
          assert.deepEqual(yield* interruptMessages(threadId), [expectedMessage]);
          assert.deepEqual(yield* interruptMessages(childThreadId), [expectedMessage]);
        }).pipe(Effect.provide(layerTest));
      }),
  );

  // A linked workflow keeps the run it started, so its stop names the one the restart cut off.
  it.effect("t3_thread_interrupt of a run that a restart cut off stops its continuation", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("mcp-thread-interrupt-restarted");
      const layerTest = layerIsolatedMcpEnvironment({
        name: "mcp-thread-interrupt-restarted",
        adapters: [liveAdapter(cwd)],
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:mcp-interrupt-restarted"),
          title: "Restarted",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:work"),
          threadId,
          messageId: MessageId.make("message:work"),
          text: "work",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "mcp",
        });
        const cut = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const now = yield* DateTime.now;
        yield* eventSink.commitCommand({
          commandId: CommandId.make("restart"),
          threadId,
          commandType: "provider-runtime.reconcile",
          acceptedAt: now,
          events: [
            {
              id: EventId.make("event:restart-cut"),
              type: "run.updated",
              threadId,
              runId: cut.id,
              occurredAt: now,
              payload: { ...cut, status: "cancelled", completedAt: now },
            },
          ],
          effects: [],
        });
        const running = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("continue"),
          threadId,
          messageId: MessageId.make("message:continue"),
          text: "Note: the T3 server restarted.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          restartContinuationOfRunId: cut.id,
          createdBy: "agent",
          creationSource: "server",
        });
        yield* worker.drain();
        yield* Fiber.join(running);
        const continuation = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
        assert.equal(continuation.status, "running");

        assert.deepEqual(yield* service.interruptThread(client, { threadId, runId: cut.id }), {
          threadId,
          runId: continuation.id,
          status: "interrupt_requested",
        });
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(threadId)).turnItems.flatMap((item) =>
            item.type === "run_interrupt_request" ? [item.runId] : [],
          ),
          [continuation.id],
        );
      }).pipe(Effect.provide(layerTest));
    }),
  );

  it.effect("t3_thread_send refuses a different message under a clientRequestId already used", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("mcp-thread-send-reused-key");
      const layerTest = layerIsolatedMcpEnvironment({
        name: "mcp-thread-send-reused-key",
        adapters: [liveAdapter(cwd)],
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:mcp-send-reused-key"),
          title: "Reused key",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const running = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:work"),
          threadId,
          messageId: MessageId.make("message:work"),
          text: "work",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(running);

        const first = yield* service.sendToThread(client, {
          threadId,
          message: "Message A",
          mode: "queue",
          clientRequestId: "k1",
        });
        assert.equal(first.delivery, "queued");
        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("edit:k1"),
          threadId,
          runId: RunId.make(first.runId),
          text: "Message A, edited by the user",
        });

        // The same call again is a retry and returns the first result, even after an edit.
        const retried = yield* service.sendToThread(client, {
          threadId,
          message: "Message A",
          mode: "queue",
          clientRequestId: "k1",
        });
        assert.equal(retried.runId, first.runId);

        const reused = yield* service
          .sendToThread(client, {
            threadId,
            message: "Message B",
            mode: "queue",
            clientRequestId: "k1",
          })
          .pipe(Effect.result);
        const texts = (yield* orchestrator.getThreadProjection(threadId)).messages.map(
          (message) => message.text,
        );
        // Either B is refused with an error, or it is delivered; never dropped in silence.
        assert.isTrue(
          Result.isFailure(reused) || texts.includes("Message B"),
          `Message B was neither refused nor delivered: ${JSON.stringify({ reused, texts })}`,
        );
      }).pipe(Effect.provide(layerTest));
    }),
  );

  it.effect(
    "delegate_task inherits canonical parent repo and manual scratch tags within the same project/environment, ignores auto scratch tags, and isolates cross-project and cross-environment delegates",
    () =>
      Effect.gen(function* () {
        const provider: ServerProvider = {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: "test",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-09-13T00:00:00.000Z",
          models: [{ slug: "gpt-5.4", name: "gpt-5.4", isCustom: false, capabilities: null }],
          slashCommands: [],
          skills: [],
        };
        const repoProjectId = ProjectId.make("project:tag-inherit-repo");
        const otherProjectId = ProjectId.make("project:tag-inherit-other");
        const scratchProjectId = ProjectId.make("project:tag-inherit-scratch");
        const remoteEnvironmentId = EnvironmentId.make("environment:peer-remote");

        const dispatchedCommands: Array<OrchestrationV2ServerCommand> = [];
        const remoteDelegateCalls: Array<Record<string, unknown>> = [];
        const dcimTagId = TagId.make("tag-dcim");
        const manualScratchTagId = TagId.make("tag-manual-scratch");
        const autoScratchTagId = TagId.make("tag-auto-scratch");
        const repoKey = resolveRepositoryKey({
          environmentId: defaultEnvDescriptor.environmentId,
          workspaceRoot: "/workspace/dcim-repo",
        });

        const baseAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
          openSession: () => Effect.die("Tag inheritance test does not open provider sessions"),
        };

        const layerTagTest = Layer.mergeAll(
          TagService.layer.pipe(
            Layer.provide(TagStore.layer),
            Layer.provide(
              Layer.succeed(ServerEnvironment.ServerEnvironment, {
                getEnvironmentId: Effect.succeed(defaultEnvDescriptor.environmentId),
                getDescriptor: Effect.succeed(defaultEnvDescriptor),
              }),
            ),
          ),
        );

        const baseLayer = layerIsolatedMcpEnvironment({
          name: "delegate-tag-inheritance",
          providers: [provider],
          adapters: [baseAdapter],
        });

        const layerEnv = baseLayer.pipe(
          Layer.provideMerge(
            layerTagTest.pipe(
              Layer.provide(SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer))),
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        );

        const runDelegationScenario = (input: {
          readonly parentThreadId: ThreadId;
          readonly projectId: ProjectId;
          readonly scratchTags?: {
            readonly tagIds: ReadonlyArray<TagId>;
            readonly source: "auto" | "manual";
            readonly updatedAt: IsoDateTime;
          };
          readonly isScratch?: boolean;
          readonly delegateTarget?: {
            readonly projectId?: ProjectId;
            readonly environmentId?: EnvironmentId;
          };
          readonly clientRequestId: string;
        }) =>
          Effect.gen(function* () {
            const tags = yield* TagService.TagService;
            yield* tags
              .create({ id: dcimTagId, name: TagName.make("dcim"), color: "blue" })
              .pipe(Effect.ignore);
            yield* tags
              .create({
                id: manualScratchTagId,
                name: TagName.make("manual-scratch"),
                color: "emerald",
              })
              .pipe(Effect.ignore);
            yield* tags
              .create({
                id: autoScratchTagId,
                name: TagName.make("auto-scratch"),
                color: "amber",
              })
              .pipe(Effect.ignore);
            yield* tags.setRepositoryTags({ repositoryKey: repoKey, tagIds: [dcimTagId] });

            const projectMap = new Map<ProjectId, Project>([
              [
                repoProjectId,
                {
                  id: repoProjectId,
                  title: "DCIM Repo",
                  workspaceRoot: "/workspace/dcim-repo",
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
                  updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
                  deletedAt: null,
                },
              ],
              [
                otherProjectId,
                {
                  id: otherProjectId,
                  title: "Other Repo",
                  workspaceRoot: "/workspace/other-repo",
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
                  updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
                  deletedAt: null,
                },
              ],
              [
                scratchProjectId,
                {
                  id: scratchProjectId,
                  title: "Scratch",
                  workspaceRoot: "/workspace/scratch",
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
                  updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
                  deletedAt: null,
                },
              ],
            ]);

            const parentProjection = makeThreadProjection(input.parentThreadId, {
              thread: {
                projectId: input.projectId,
                providerInstanceId: ProviderInstanceId.make("codex"),
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-5.4",
                },
                runtimeMode: "full-access",
                interactionMode: "default",
                ...(input.scratchTags === undefined ? {} : { scratchTags: input.scratchTags }),
              },
            });
            const activeRun = makeRun({
              id: RunId.make(`run:${input.parentThreadId}`),
              threadId: input.parentThreadId,
              providerThreadId: ProviderThreadId.make(`pth:${input.parentThreadId}`),
              rootNodeId: NodeId.make(`node:root:${input.parentThreadId}`),
              startedAt: EPOCH,
            });
            const parentWithState: OrchestrationV2ThreadProjection = {
              ...parentProjection,
              runs: [activeRun],
            };
            const childThreadId = ThreadId.make(`thread:child:${input.clientRequestId}`);
            const taskId = NodeId.make(`node:task:${input.clientRequestId}`);
            const task = makeSubagent({
              id: taskId,
              threadId: input.parentThreadId,
              runId: activeRun.id,
              parentNodeId: activeRun.rootNodeId!,
              childThreadId,
              prompt: "Check work",
              title: "Child",
              startedAt: EPOCH,
            });
            const childProjection = makeThreadProjection(childThreadId, {
              thread: {
                projectId: input.delegateTarget?.projectId ?? input.projectId,
                providerInstanceId: ProviderInstanceId.make("codex"),
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-5.4",
                },
              },
            });

            const scope: McpInvocationScope = {
              environmentId: defaultEnvDescriptor.environmentId,
              capabilities: new Set(["orchestration"]),
              issuedAt: 0,
              requestNamespace: "tag-test",
              client: undefined,
              thread: {
                threadId: input.parentThreadId,
                providerInstanceId: ProviderInstanceId.make("codex"),
                providerSessionId: ProviderSessionId.make("session:tag-test"),
              },
            };

            const mcpLayer = OrchestratorMcpService.layer.pipe(
              Layer.provide(
                Layer.succeed(ServerEnvironment.ServerEnvironment, {
                  getEnvironmentId: Effect.succeed(defaultEnvDescriptor.environmentId),
                  getDescriptor: Effect.succeed(defaultEnvDescriptor),
                }),
              ),
              Layer.provide(Layer.succeed(TagService.TagService, tags)),
              Layer.provide(
                Layer.succeed(
                  ProjectService.ProjectService,
                  ProjectService.ProjectService.of({
                    ...(yield* ProjectService.ProjectService),
                    getById: (id) => Effect.succeed(Option.fromNullishOr(projectMap.get(id))),
                  }),
                ),
              ),
              Layer.provide(
                Layer.succeed(
                  ThreadManagementService.ThreadManagementService,
                  ThreadManagementService.ThreadManagementService.of({
                    ...(yield* ThreadManagementService.ThreadManagementService),
                    hasReceipt: () => Effect.succeed(false),
                    assertProviderInstanceEnabled: () => Effect.void,
                    getThreadRecords: (threadId) =>
                      Effect.succeed(
                        threadId === input.parentThreadId
                          ? { ...parentWithState, subagents: [task] }
                          : childProjection,
                      ),
                    dispatch: (command) =>
                      Effect.sync(() => {
                        dispatchedCommands.push(command);
                        return {
                          sequence: 1,
                          storedEvents: [
                            {
                              sequence: 1,
                              commandId: command.commandId,
                              event: {
                                id: EventId.make(`evt:${input.clientRequestId}`),
                                type: "subagent.updated",
                                threadId: input.parentThreadId,
                                occurredAt: EPOCH,
                                payload: task,
                              },
                            },
                          ],
                        };
                      }),
                  }),
                ),
              ),
              Layer.provide(ProviderRegistryMock.layer([provider])),
              Layer.provide(ProviderAdapterRegistry.layerFromAdapters([baseAdapter])),
              Layer.provide(
                Layer.succeed(
                  RemoteDelegation.RemoteDelegation,
                  RemoteDelegation.RemoteDelegation.of({
                    ...(yield* RemoteDelegation.RemoteDelegation),
                    delegate: (_s, req) =>
                      Effect.sync(() => {
                        remoteDelegateCalls.push(req as unknown as Record<string, unknown>);
                        return {
                          taskId,
                          initialRunStatus: "starting" as const,
                        };
                      }),
                  }),
                ),
              ),
              Layer.provide(
                Layer.succeed(
                  ManagedProjectFolders.ManagedProjectFolders,
                  ManagedProjectFolders.ManagedProjectFolders.of({
                    ...(yield* ManagedProjectFolders.ManagedProjectFolders),
                    isScratchProject: (id) => Effect.succeed(id === scratchProjectId),
                  }),
                ),
              ),
            );

            const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
              Effect.provide(mcpLayer),
            );
            yield* mcp.delegateTask(scope, {
              task: "Inspect changes",
              mode: "async",
              clientRequestId: input.clientRequestId,
              ...(input.delegateTarget === undefined ? {} : { target: input.delegateTarget }),
            });
          });

        // Use real layerEnv + direct verification for all 5 delegation cases.
        yield* Effect.gen(function* () {
          // 1. Same-project repo thread -> inherits canonical repo tag (#dcim).
          yield* runDelegationScenario({
            parentThreadId: ThreadId.make("thread:parent-repo"),
            projectId: repoProjectId,
            clientRequestId: "same-project-repo",
          });
          // 2. Same-project scratch thread with manual scratchTags -> inherits manual tag.
          yield* runDelegationScenario({
            parentThreadId: ThreadId.make("thread:parent-scratch-manual"),
            projectId: scratchProjectId,
            isScratch: true,
            scratchTags: {
              tagIds: [manualScratchTagId],
              source: "manual",
              updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
            },
            clientRequestId: "same-project-scratch-manual",
          });
          // 3. Same-project scratch thread with auto scratchTags -> does NOT inherit auto tag!
          yield* runDelegationScenario({
            parentThreadId: ThreadId.make("thread:parent-scratch-auto"),
            projectId: scratchProjectId,
            isScratch: true,
            scratchTags: {
              tagIds: [autoScratchTagId],
              source: "auto",
              updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
            },
            clientRequestId: "same-project-scratch-auto",
          });
          // 4. Cross-project delegation from #dcim repo thread -> does NOT inherit #dcim tag!
          yield* runDelegationScenario({
            parentThreadId: ThreadId.make("thread:parent-cross-project"),
            projectId: repoProjectId,
            delegateTarget: { projectId: otherProjectId },
            clientRequestId: "cross-project",
          });
          // 5. Cross-environment delegation to linked peer -> routes to RemoteDelegation with no inherited tags!
          yield* runDelegationScenario({
            parentThreadId: ThreadId.make("thread:parent-remote-env"),
            projectId: repoProjectId,
            delegateTarget: { environmentId: remoteEnvironmentId },
            clientRequestId: "cross-environment",
          });
        }).pipe(Effect.provide(layerEnv));

        const delegated = dispatchedCommands.filter(
          (
            cmd,
          ): cmd is Extract<
            OrchestrationV2ServerCommand,
            { readonly type: "delegated_task.request" }
          > => cmd.type === "delegated_task.request",
        );
        assert.equal(delegated.length, 4);
        assert.deepEqual(delegated[0]?.inheritedTagIds, [dcimTagId]);
        assert.deepEqual(delegated[1]?.inheritedTagIds, [manualScratchTagId]);
        assert.isUndefined(delegated[2]?.inheritedTagIds);
        assert.isUndefined(delegated[3]?.inheritedTagIds);
        assert.equal(delegated[3]?.projectId, otherProjectId);

        assert.equal(remoteDelegateCalls.length, 1);
        assert.isUndefined(remoteDelegateCalls[0]?.inheritedTagIds);
        assert.isUndefined(remoteDelegateCalls[0]?.scratchTags);
      }),
  );

  it.effect(
    "strips scratchTags from client thread.create commands and ignores scratchTags on repository-bound projects in Orchestrator",
    () =>
      Effect.gen(function* () {
        const provider: ServerProvider = {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: "test",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-09-13T00:00:00.000Z",
          models: [{ slug: "gpt-5.4", name: "gpt-5.4", isCustom: false, capabilities: null }],
          slashCommands: [],
          skills: [],
        };
        const baseAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
          openSession: () => Effect.die("unused"),
        };
        const layerEnv = layerIsolatedMcpEnvironment({
          name: "thread-create-scratch-tags-guard",
          providers: [provider],
          adapters: [baseAdapter],
        });

        const clientCommand: OrchestrationV2Command = {
          type: "thread.create",
          commandId: CommandId.make("cmd:client-forged-scratch-tags"),
          threadId: ThreadId.make("thread:client-forged-scratch-tags"),
          projectId: ProjectId.make("project:repo-guarded"),
          title: "Client forged scratch tags",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4",
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          scratchTags: {
            tagIds: [TagId.make("tag-dcim")],
            source: "manual",
            updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
          },
          createdBy: "user",
          creationSource: "web",
        };
        const sanitized = ThreadManagementService.withCreationProvenance(clientCommand, {
          createdBy: "user",
          creationSource: "web",
        });
        assert.isUndefined(
          (sanitized as { readonly scratchTags?: unknown }).scratchTags,
          "withCreationProvenance must strip scratchTags from client thread.create",
        );

        // Even a direct Orchestrator dispatch against a non-scratch repository project ignores scratchTags.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-guarded-repo-" });
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const projects = yield* ProjectService.ProjectService;
            const guardedProjectId = ProjectId.make("project:repo-guarded-direct");
            const created = yield* projects.create({
              commandId: CommandId.make("cmd:project-guarded-repo"),
              projectId: guardedProjectId,
              title: "Guarded Repo Project",
              workspaceRoot: repoDir,
            });
            const threadId = ThreadId.make("thread:repo-direct-create");
            yield* orchestrator.dispatch({
              ...clientCommand,
              commandId: CommandId.make("cmd:repo-direct-create"),
              threadId,
              projectId: created.id,
            });
            const projection = yield* orchestrator.getThreadProjection(threadId);
            assert.isUndefined(projection.thread.scratchTags);
          }).pipe(Effect.provide(layerEnv)),
        );
      }),
  );

  it("inherits saved options from a virtual model default binding", () => {
    const provider: ServerProvider = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: "test",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-09-13T00:00:00.000Z",
      models: [
        {
          slug: "claude-opus-4-6",
          name: "Opus",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "effort",
                label: "Effort",
                type: "select",
                options: [
                  { id: "low", label: "Low" },
                  { id: "medium", label: "Medium" },
                  { id: "high", label: "High" },
                ],
              },
              {
                id: "agentMode",
                label: "Mode",
                type: "select",
                options: [
                  { id: "default", label: "Default" },
                  { id: "plan", label: "Plan" },
                ],
                role: "mode",
              },
            ],
          },
        },
      ],
      slashCommands: [],
      skills: [],
      supportedRuntimeModes: ["full-access"],
    };
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: virtualModelReference("team"),
      virtualModels: {
        team: {
          binding: {
            instanceId: provider.instanceId,
            model: "claude-opus-4-6",
            options: [
              { id: "effort", value: "high" },
              { id: "agentMode", value: "plan" },
            ],
          },
        },
      },
    };
    assert.deepEqual(
      OrchestratorMcpService.savedModelOptions(settings, provider, "claude-opus-4-6"),
      [{ id: "effort", value: "high" }],
    );
    assert.equal(
      OrchestratorMcpService.savedModelOptions(settings, provider, "other-model"),
      undefined,
    );
  });
});
