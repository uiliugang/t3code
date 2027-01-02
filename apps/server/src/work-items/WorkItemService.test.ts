import * as Option from "effect/Option";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import { TextGenerators } from "../textGeneration/TextGenerators.ts";
import * as Verification from "../verification/VerificationService.ts";
import * as Approvals from "../verification/VerificationCommandApprovals.ts";
import * as Materializer from "../verification/VerificationWorkspaceMaterializer.ts";
import { makeVerificationGuard } from "../orchestration-v2/managedExecutionThread.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectFile from "../project/T3ProjectFileLoader.ts";
import * as SetupTracker from "../project/WorktreeSetupTracker.ts";
import * as RepositoryIdentity from "../project/RepositoryIdentityResolver.ts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_VERIFICATION_BUDGET,
  TextGenerationError,
  VerificationError,
  VerificationRunId,
  VerificationAttemptId,
  type WorkItemCommandInput,
  ChatAttachmentId,
  CommandId,
  botLaneThreadIdFor,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EventId,
  IssueTrackerKind,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  RequirementIssueError,
  ServerSettingsError,
  type ServerProvider,
  type OrchestrationV2Run,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ServerCommand,
  type WorkItemListResult,
  WorkItem,
  WorkItemExecutionId,
  WorkItemId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import { verificationCheckpoints } from "../../testkit/VerificationFixtures.ts";
import * as VerificationStore from "../verification/VerificationStore.ts";
import * as Checkpoints from "../orchestration-v2/CheckpointService.ts";
import * as WorkspaceRepositoryResolver from "../workspace/WorkspaceRepositoryResolver.ts";
import * as WorkspaceCleanup from "../workspace/WorkspaceCleanup.ts";
import * as PendingSettleScripts from "../orchestration-v2/PendingSettleScripts.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { verificationGit } from "../verification/git.ts";
import * as WorkItems from "./WorkItemService.ts";
import { decideWorkItem } from "./decide.ts";
import { resolveDeliveryWorkItemStatus } from "./deliveryDecision.ts";
import * as AttachmentTransfer from "../assets/AttachmentTransfer.ts";
import * as AttachmentUpload from "../assets/AttachmentUpload.ts";
import { parseThreadSegmentFromAttachmentId } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as DeliveryAutomation from "./DeliveryAutomationService.ts";
import * as Issues from "../sourceControl/IssueService.ts";
import * as DeliverySync from "./DeliverySyncReactor.ts";
import * as Mcm from "./McmReleaseService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  ThreadIssueService,
  type LinkThreadIssueInput,
  type UnlinkThreadIssueInput,
} from "../orchestration-v2/ThreadIssueService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { threadShellFromProjection } from "../orchestration-v2/ProjectionStore.ts";
import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
} from "../orchestration-v2/ProjectionStore.ts";
import { workspaceFixture, workspaceThreadFixture } from "../../testkit/workspaceFixtures.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Providers from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";

const verificationOccupancyTestLayer = Layer.mergeAll(
  Layer.succeed(TerminalManager.TerminalManager, {
    listMetadata: Effect.succeed([]),
  } as unknown as TerminalManager.TerminalManager["Service"]),
  Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, {
    isLive: () => Effect.succeed(false),
    releaseIfIdle: () => Effect.succeed(true),
  } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]),
  Layer.succeed(PendingSettleScripts.PendingSettleScripts, {
    has: () => false,
    isQueued: () => false,
    track:
      () =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect,
    unstarted: [],
    enqueue: () => Effect.succeed(false),
    settle: () => Effect.void,
    dequeue: () => Effect.void,
    isPersisted: () => Effect.succeed(false),
  } as unknown as PendingSettleScripts.PendingSettleScripts["Service"]),
);

const projectId = ProjectId.make("project:tasks");
const encodeVerificationError = Schema.encodeSync(Schema.fromJsonString(VerificationError));
const now = "2026-11-09T01:00:00.000Z";
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "test" };
const participant = {
  assignment: "Implement the feature",
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  workspaceStrategy: { type: "root" },
} as const;
const command = (suffix: string) => CommandId.make(`task-test:${suffix}`);
const proposalProvider: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: now,
  models: [{ slug: "test", name: "test", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  supportedRuntimeModes: ["auto", "full-access", "approval-required"],
  supportsReadOnly: true,
};

function projection(threadId: ThreadId): OrchestrationV2ThreadProjection {
  const at = DateTime.makeUnsafe(now);
  const thread = {
    ...workspaceThreadFixture(),
    id: threadId,
    projectId,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  };
  const run: OrchestrationV2Run = {
    id: RunId.make(`run:${threadId}`),
    threadId,
    ordinal: 1,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`message:${threadId}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: "running",
    requestedAt: at,
    startedAt: at,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  return {
    thread,
    runs: [run],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: at,
  };
}

function setup(
  events?: Queue.Queue<OrchestrationV2DomainEvent>,
  eventStream?: Stream.Stream<OrchestrationV2DomainEvent>,
  settingsLayer = ServerSettings.layerTest(),
  providers: ReadonlyArray<ServerProvider> = [],
) {
  const projections = new Map<ThreadId, OrchestrationV2ThreadProjection>();
  const references: LinkThreadIssueInput[] = [];
  const unreferences: UnlinkThreadIssueInput[] = [];
  const recordBarriers = new Map<ThreadId, Effect.Effect<void>>();
  const threadRecordReads: ThreadId[] = [];
  const threadRecordCalls: Array<{
    readonly threadId: ThreadId;
    readonly fields: ReadonlyArray<ProjectionRecordField>;
    readonly filter: ProjectionRecordFilter | undefined;
  }> = [];
  const launched: Array<Parameters<ThreadLaunch.ThreadLaunchService["Service"]["launch"]>[0]> = [];
  const stopped: ThreadId[] = [];
  const dispatched = new Map<CommandId, OrchestrationV2ServerCommand>();
  const failures = {
    shell: false,
    records: false,
    launch: false,
    launchCreatesShell: true,
    dispatchReply: false,
    unsupported: false,
  };
  const draftRequests: Array<{ readonly projectId: ProjectId; readonly context: string }> = [];
  const dependencies = Layer.mergeAll(
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(providers),
    }),
    Layer.mock(Providers.ProviderInstanceRegistry)({
      getInstance: () =>
        Effect.succeed({
          orchestrationAdapter: {
            getCapabilities: () =>
              Effect.succeed({ runtimePolicy: { supportsReadOnly: !failures.unsupported } }),
          },
        } as unknown as ProviderInstance),
    }),
    Layer.mock(TextGeneration.TextGeneration)({
      generateWorkItemDraft: (input) => {
        draftRequests.push({ projectId: input.projectId, context: input.context });
        return Effect.succeed({
          title: "Draft",
          description: "Goal",
          constraints: [],
          acceptanceCriteria: ["Observable result"],
        });
      },
    }),
    settingsLayer,
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      launch: (input) =>
        Effect.gen(function* () {
          const result = yield* Effect.sync(() => {
            const threadId = input.threadId ?? ThreadId.make("missing");
            launched.push(input);
            if (failures.launch && !failures.launchCreatesShell) {
              return {
                threadId,
                projection: null as never,
                resumed: launched.some(
                  (prior) => prior !== input && prior.commandId === input.commandId,
                ),
              };
            }
            const current = projections.get(threadId) ?? projection(threadId);
            projections.set(threadId, current);
            return {
              threadId,
              projection: current,
              resumed: launched.some(
                (prior) => prior !== input && prior.commandId === input.commandId,
              ),
            };
          });
          if (failures.launch)
            return yield* new ThreadLaunch.ThreadLaunchError({
              operation: "dispatch-message",
              commandId: input.commandId,
              projectId: input.projectId,
              threadId: result.threadId,
              cause: new Error("Lost launch response"),
            });
          return result;
        }),
    }),
    Layer.mock(ThreadIssueService)({
      link: (input) =>
        Effect.sync(() => {
          references.push(input);
          return { alreadyLinked: false };
        }),
      unlink: (input) =>
        Effect.sync(() => {
          unreferences.push(input);
          return { wasLinked: true };
        }),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      streamDomainEvents:
        eventStream ?? (events === undefined ? Stream.never : Stream.fromQueue(events)),
      getThreadShell: (id) =>
        failures.shell
          ? Effect.fail(new Orchestrator.OrchestratorProjectionError({ threadId: id }))
          : Effect.succeed(
              projections.has(id)
                ? threadShellFromProjection(projections.get(id) ?? projection(id))
                : null,
            ),
      getThreadRecords: (id, fields, filter) =>
        failures.records
          ? Effect.fail(new Orchestrator.OrchestratorProjectionError({ threadId: id }))
          : Effect.sync(() => {
              threadRecordReads.push(id);
              threadRecordCalls.push({ threadId: id, fields, filter });
            }).pipe(
              Effect.andThen(Effect.succeed(projections.get(id) ?? projection(id))),
              Effect.tap(() => recordBarriers.get(id) ?? Effect.void),
            ),
      interruptThread: (input) =>
        Effect.sync(() => {
          stopped.push(input.threadId);
          const current = projections.get(input.threadId);
          if (current)
            projections.set(input.threadId, {
              ...current,
              runs: current.runs.map((run) => ({
                ...run,
                status: "interrupted",
                completedAt: DateTime.makeUnsafe(now),
              })),
            });
          return { type: "no_active_run" };
        }),
      dispatch: (input) =>
        Effect.gen(function* () {
          if (dispatched.has(input.commandId)) return { sequence: 1, storedEvents: [] };
          dispatched.set(input.commandId, input);
          if (input.type === "thread.fork") {
            const source = projections.get(input.sourceThreadId)!;
            projections.set(input.targetThreadId, {
              ...projection(input.targetThreadId),
              thread: {
                ...source.thread,
                id: input.targetThreadId,
                lineage: {
                  ...source.thread.lineage,
                  parentThreadId: input.sourceThreadId,
                  relationshipToParent: "fork",
                  sideChat: input.sideChat,
                },
              },
              runs: [],
            });
          }
          if (input.type === "message.dispatch") {
            const current = projections.get(input.threadId)!;
            projections.set(input.threadId, {
              ...current,
              runs: projection(input.threadId).runs.map((run) => ({
                ...run,
                userMessageId: input.messageId,
              })),
            });
            if (failures.dispatchReply)
              return yield* new Orchestrator.OrchestratorProjectionError({
                threadId: input.threadId,
              });
          }
          if (input.type === "thread.stop") {
            const current = projections.get(input.threadId);
            if (
              input.expectedRunIds !== undefined &&
              current?.runs.some((run) => !input.expectedRunIds?.includes(run.id))
            )
              return yield* new Orchestrator.OrchestratorDispatchError({
                commandId: input.commandId,
                commandType: input.type,
                cause: "The thread has work outside this stop request's execution scope.",
              });
            stopped.push(input.threadId);
            if (current)
              projections.set(input.threadId, {
                ...current,
                runs: current.runs.map((run) => ({
                  ...run,
                  status: "interrupted",
                  completedAt: DateTime.makeUnsafe(now),
                })),
              });
          }
          return { sequence: 1, storedEvents: [] };
        }),
      listAppOwnedChildThreadIds: () => Effect.succeed([]),
      stopDelegatedTasks: () => Effect.void,
    }),
    Layer.mock(ProjectStore.ProjectStoreV2)({
      get: (id) =>
        Effect.succeedSome({
          projectId: id,
          title: "Project",
          hasCustomTitle: false,
          workspaceRoot: "/repo",
          trackedFolders: [],
          defaultModelSelection: modelSelection,
          defaultThreadEnvMode: null,
          autoPull: false,
          faviconPath: null,
          projectIcon: null,
          scripts: [],
          pinnedAt: null,
          archivedAt: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        }),
    }),
  );
  const layer = WorkItems.layer.pipe(
    Layer.provideMerge(VerificationStore.layer),
    Layer.provideMerge(verificationCheckpoints),
    Layer.provideMerge(dependencies),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-work-items-" })),
    Layer.provideMerge(DocumentText.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(Sqlite.layerMemory),
  );
  return {
    layer,
    dependencies,
    projections,
    references,
    unreferences,
    recordBarriers,
    threadRecordReads,
    threadRecordCalls,
    launched,
    stopped,
    failures,
    events,
    dispatched,
    draftRequests,
  };
}

const createInput = (suffix: string) =>
  ({
    type: "create",
    commandId: command(suffix),
    projectId,
    title: "Implement board",
    description: "Keep the original behavior",
    constraints: ["Keep data local"],
    acceptanceCriteria: ["Two agents can run independently"],
    priority: "P1",
    sources: [],
  }) as const;

const create = (service: WorkItems.WorkItemService["Service"], suffix = "create") =>
  service.mutate(createInput(suffix));

const completeTodo = (item: WorkItem) =>
  ({
    type: "complete_todo",
    commandId: command(`complete:${item.id}:${item.version}`),
    id: item.id,
    expectedVersion: item.version,
  }) as const;

it.effect("generates an editable draft without persisting or dispatching a task", () => {
  const { layer, launched } = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const draft = yield* service.generateDraft({ projectId, context: "Goal" });
    assert.equal(draft.title, "Draft");
    assert.deepEqual((yield* service.list({ projectId })).items, []);
    assert.deepEqual(launched, []);
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.effect(
  "preserves local history and invalidates delivery confirmation when scope changes",
  () => {
    const test = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const { item } = yield* create(service);
      assert.equal(item.delivery, undefined);
      const linked = yield* service.mutate({
        type: "link_issue",
        commandId: command("link"),
        id: item.id,
        expectedVersion: item.version,
        issue: {
          provider: "github",
          repository: "acme/app",
          id: "1",
          url: "https://github.com/acme/app/issues/1",
        },
      });
      const run = yield* service.beginVerification(verificationInput(linked.item, "delivery"));
      const active = yield* service.get(item.id);
      yield* checkVerificationExclusion(service, active);
      const confirmed = yield* service.mutate({
        type: "confirm_scope",
        commandId: command("confirm"),
        id: item.id,
        expectedVersion: active.version,
        scopeRevision: 1,
      });
      const synced = yield* service.recordDelivery(item.id, confirmed.item.version, {
        ...confirmed.item.delivery!,
        syncedRevision: 1,
      });
      const changed = yield* service.mutate({
        type: "delivery_scope",
        commandId: command("scope"),
        id: item.id,
        expectedVersion: synced.version,
        requiredPullRequests: ["https://github.com/acme/app/pull/2"],
        changedServices: [],
      });
      assert.equal(changed.item.delivery?.scope.revision, 2);
      assert.equal(changed.item.delivery?.scope.confirmedRevision, null);
      assert.ok(changed.item.delivery?.evidence.anomaly);
      assert.deepEqual(changed.item.constraints, item.constraints);
      assert.deepEqual((yield* service.get(item.id)).delivery, changed.item.delivery);
      const stale = yield* Effect.result(
        service.mutate({
          type: "confirm_scope",
          commandId: command("stale"),
          id: item.id,
          expectedVersion: changed.item.version,
          scopeRevision: 1,
        }),
      );
      assert.equal(stale._tag, "Failure");
      const refreshed = yield* service.get(item.id);
      assert.equal(refreshed.specRevision, item.specRevision);
      assert.equal(refreshed.verification?.status, "queued");
      assert.isNull(refreshed.verification?.staleReason);
      const edited = yield* service.mutate({
        ...createInput("edit-delivery"),
        type: "update",
        id: item.id,
        description: "New goal",
        expectedVersion: refreshed.version,
      });
      assert.equal(edited.item.specRevision, item.specRevision + 1);
      const stopping = (yield* service.get(item.id)).verification;
      assert.equal(stopping?.runId, run.id);
      assert.equal(stopping?.status, "stopping");
      assert.equal(stopping?.staleReason, "spec_changed");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("leaves reference URLs unassociated until the agent identifies a delivery goal", () =>
  Effect.gen(function* () {
    const consumed = yield* Deferred.make<void>();
    const threadId = ThreadId.make("reference-source");
    const event: OrchestrationV2DomainEvent = {
      id: EventId.make("reference-message"),
      type: "message.updated",
      threadId,
      occurredAt: DateTime.makeUnsafe(now),
      payload: {
        id: MessageId.make("reference-message"),
        threadId,
        runId: null,
        nodeId: null,
        createdBy: "user",
        creationSource: "web",
        role: "user",
        text: "Only explain this background issue; do not implement it: https://github.com/acme/app/issues/42",
        attachments: [],
        streaming: false,
        createdAt: DateTime.makeUnsafe(now),
        updatedAt: DateTime.makeUnsafe(now),
      },
    };
    const test = setup(
      undefined,
      Stream.make(event).pipe(Stream.ensuring(Deferred.succeed(consumed, undefined))),
    );
    test.projections.set(threadId, projection(threadId));
    yield* Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      yield* Deferred.await(consumed);
      assert.deepEqual((yield* service.list({ threadId })).items, []);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  }),
);

it.effect("registers an external delivery once without starting a conversation or release", () => {
  const test = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const url = "https://mep.sankuai.com/app/ones/space/123/workItem/requirement/detail/42";
    const input = {
      type: "start_delivery",
      commandId: command("register"),
      projectId,
      title: "Track the requirement",
      issue: {
        provider: "meituan",
        repository: "123",
        id: "42",
        url: "https://mep.sankuai.com/app/ones/space/123/workItem/requirement?openDrawerIssueId=42",
      },
    } as const;
    const denied = yield* Effect.flip(service.mutate(input, ThreadId.make("agent")));
    assert.equal(denied.code, "invalid_request");
    const mismatch = yield* Effect.flip(
      service.mutate({ ...input, issue: { ...input.issue, id: "43" } }),
    );
    assert.equal(mismatch.code, "invalid_request");
    assert.deepEqual((yield* service.list({ projectId })).items, []);

    const { item } = yield* service.mutate(input);
    assert.equal(item.status, "in_progress");
    assert.deepEqual(item.delivery?.issue, { ...input.issue, url });
    assert.equal(item.delivery?.scope.confirmedRevision, null);
    assert.deepEqual(item.sources, []);
    assert.deepEqual(item.executions, []);
    assert.deepEqual((yield* service.list({ projectId, issueUrl: url })).item, item);
    assert.equal((yield* Effect.flip(service.mutate(completeTodo(item)))).code, "invalid_state");
    const archived = yield* service.mutate({
      type: "archive",
      commandId: command("archive-delivery"),
      id: item.id,
      expectedVersion: item.version,
      archived: true,
    });
    const again = {
      ...input,
      commandId: command("already-registered"),
      title: "Do not replace this title",
      issue: { ...input.issue, url },
    };
    assert.deepEqual(yield* service.mutate(again), archived);
    assert.deepEqual((yield* service.mutate(input)).item, item);
    assert.deepEqual(yield* service.get(item.id), archived.item);
    assert.equal((yield* service.list({ projectId })).items.length, 1);
    yield* service.drain();
    assert.deepEqual(test.references, []);
    assert.deepEqual(test.launched, []);
    assert.equal(test.dispatched.size, 0);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("deduplicates issue conversations and preserves explicit unlinking across replay", () => {
  const test = setup();
  const threadId = ThreadId.make("issue-source");
  test.projections.set(threadId, projection(threadId));
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const input = {
      projectId,
      threadId,
      title: "Deliver reconnect fix",
      automatic: true,
      issue: {
        provider: "github",
        repository: "acme/app",
        id: "1",
        url: "https://github.com/acme/app/issues/1",
      },
    } as const;
    const first = yield* service.associateIssue(input);
    assert.deepEqual(test.references.at(-1), {
      threadId,
      ref: {
        projectId,
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope: "acme/app",
        key: "1",
      },
      url: input.issue.url,
      displayKey: "#1",
      title: input.title,
      source: "agent",
    });
    const repeated = yield* service.associateIssue(input);
    assert.equal(first.id, repeated.id);
    assert.equal(repeated.sources.length, 1);
    const referencesBeforeRegistration = test.references.length;
    const registered = yield* service.mutate({
      type: "start_delivery",
      commandId: command("existing-issue"),
      projectId,
      issue: {
        ...input.issue,
        repository: "Acme/App",
        url: "https://github.com/Acme/App/issues/1/?ref=ledger",
      },
      title: "New title",
    });
    assert.deepEqual(registered.item, first);
    assert.equal(test.references.length, referencesBeforeRegistration);
    assert.equal((yield* service.list({ threadId })).items[0]?.id, first.id);
    assert.equal((yield* service.list({ issueUrl: input.issue.url })).item?.id, first.id);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`WITH RECURSIVE newer(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM newer WHERE n < 101)
      INSERT INTO work_items (id, project_id, updated_at, active_count, item_json)
      SELECT 'newer-' || n, project_id, '2026-11-10T01:00:00.000Z', 0,
        json_remove(json_set(item_json, '$.id', 'newer-' || n), '$.delivery')
      FROM work_items, newer WHERE id = ${first.id}`;
    assert.equal(
      (yield* service.list({ limit: 100 })).items.some((item) => item.id === first.id),
      false,
    );
    const tracked = yield* service.list({ issueUrls: [input.issue.url], limit: 100 });
    assert.deepEqual(
      tracked.items.map((item) => item.id),
      [first.id],
    );
    assert.equal(tracked.nextCursor, null);
    assert.equal(tracked.item, undefined);
    assert.deepEqual(tracked.candidates, []);
    yield* sql`DELETE FROM work_items WHERE id LIKE 'newer-%'`;
    const unlinked = yield* service.mutate({
      type: "unlink_issue_thread",
      commandId: command("unlink"),
      id: first.id,
      expectedVersion: first.version,
      threadId,
    });
    assert.equal(unlinked.item.sources.length, 0);
    const priorReferences = test.references.length;
    assert.equal((yield* service.associateIssue(input)).sources.length, 0);
    assert.equal(test.references.length, priorReferences);
    assert.equal((yield* service.list({ threadId })).items.length, 0);
    assert.equal((yield* service.associateIssue({ ...input, automatic: false })).sources.length, 1);
    assert.equal(test.references.at(-1)?.source, "manual");
    const otherThreadId = ThreadId.make("other-project-source");
    const otherProjectId = ProjectId.make("other-project");
    const other = projection(otherThreadId);
    test.projections.set(otherThreadId, {
      ...other,
      thread: { ...other.thread, projectId: otherProjectId },
    });
    const shared = yield* service.associateIssue({
      ...input,
      projectId: otherProjectId,
      threadId: otherThreadId,
    });
    assert.equal(shared.id, first.id);
    assert.equal(shared.sources.length, 2);
    assert.equal((yield* service.list({ projectId: otherProjectId })).items[0]?.id, first.id);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("syncs thread issue links and projects when linking and unlinking a task issue", () => {
  const test = setup();
  const threadId = ThreadId.make("issue-sync-thread");
  test.projections.set(threadId, projection(threadId));
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const sql = yield* SqlClient.SqlClient;
    const created = yield* service.mutate({
      type: "create",
      commandId: command("issue-sync-create"),
      projectId,
      title: "Issue sync",
      description: "Track issue links",
      constraints: [],
      acceptanceCriteria: [],
      priority: "P2",
      sources: [{ threadId, title: "Linked conversation" }],
    });
    const linked = yield* service.mutate({
      type: "link_issue",
      commandId: command("issue-sync-link"),
      id: created.item.id,
      expectedVersion: created.item.version,
      issue: {
        provider: "github",
        repository: "acme/app",
        id: "77",
        url: "https://github.com/acme/app/issues/77",
      },
    });
    assert.deepEqual(test.references.at(-1), {
      threadId,
      ref: {
        projectId,
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope: "acme/app",
        key: "77",
      },
      url: "https://github.com/acme/app/issues/77",
      displayKey: "#77",
      title: "Linked conversation",
      source: "manual",
    });
    const projectRows = yield* sql<{
      project_id: string;
    }>`SELECT project_id FROM work_item_issue_projects WHERE work_item_id = ${created.item.id}`;
    assert.deepEqual(
      projectRows.map((row) => row.project_id),
      [projectId],
    );
    yield* service.mutate({
      type: "unlink_issue_thread",
      commandId: command("issue-sync-unlink"),
      id: linked.item.id,
      expectedVersion: linked.item.version,
      threadId,
    });
    assert.deepEqual(test.unreferences.at(-1), {
      threadId,
      key: {
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope: "acme/app",
        key: "77",
        url: "https://github.com/acme/app/issues/77",
      },
    });
    const projectsAfterUnlink = yield* sql<{
      project_id: string;
    }>`SELECT project_id FROM work_item_issue_projects WHERE work_item_id = ${created.item.id}`;
    assert.deepEqual(
      projectsAfterUnlink.map((row) => row.project_id),
      [projectId],
    );
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "reuses the original issue creation action after a client remount or lost dispatch reply",
  () => {
    const test = setup(
      undefined,
      undefined,
      ServerSettings.layerTest({ sourceControlHosts: { meituan: { mis: "acme.user" } } }),
    );
    const threadId = ThreadId.make("create-issue-source");
    test.projections.set(threadId, projection(threadId));
    const source = { provider: "github", host: "github.com", scope: "acme/app" } as const;
    const mepSource = { provider: "meituan", host: "mep.sankuai.com", scope: "123" } as const;
    const layer = DeliveryAutomation.layer.pipe(
      Layer.provide(test.dependencies),
      Layer.provide(
        Layer.mock(Issues.IssueService)({
          sources: () =>
            Effect.succeed([
              { projectId, repository: "acme/app", sources: [source, mepSource], manual: true },
            ]),
        }),
      ),
      Layer.provideMerge(test.layer),
    );
    return Effect.gen(function* () {
      const automation = yield* DeliveryAutomation.DeliveryAutomationService;
      const service = yield* WorkItems.WorkItemService;
      test.failures.unsupported = true;
      const unsupported = yield* Effect.result(
        automation.createIssue({ commandId: command("unsupported"), threadId, source }),
      );
      assert.equal(unsupported._tag, "Failure");
      assert.equal((yield* service.list({ projectId })).items.length, 0);
      test.failures.unsupported = false;
      const ready = test.projections.get(threadId)!;
      for (const blocked of [
        {
          ...ready,
          thread: {
            ...ready.thread,
            lineage: { ...ready.thread.lineage, relationshipToParent: "subagent" as const },
          },
        },
        {
          ...ready,
          thread: {
            ...ready.thread,
            delegatedFrom: {
              environmentId: EnvironmentId.make("remote"),
              threadId: ThreadId.make("remote-parent"),
              title: "Remote parent",
            },
          },
        },
      ]) {
        test.projections.set(threadId, blocked);
        const refused = yield* Effect.result(
          automation.createIssue({ commandId: command("blocked-parent"), threadId, source }),
        );
        assert.equal(refused._tag, "Failure");
        assert.equal((yield* service.list({ projectId })).items.length, 0);
      }
      test.projections.set(threadId, {
        ...ready,
        thread: { ...ready.thread, worktreePath: null },
        runs: ready.runs.map((run) => ({
          ...run,
          status: "preparing",
          startedAt: null,
          workspacePreparation: { type: "worktree", baseRef: "main" },
        })),
      });
      const preparing = yield* Effect.result(
        automation.createIssue({ commandId: command("preparing"), threadId, source }),
      );
      assert.equal(preparing._tag, "Failure");
      assert.equal((yield* service.list({ projectId })).items.length, 0);
      test.projections.set(threadId, ready);
      const first = yield* automation.createIssue({
        commandId: command("create-issue"),
        threadId,
        source,
      });
      assert.equal(first.item.executions[0]?.sideChatOf, threadId);
      test.failures.dispatchReply = true;
      yield* service.drain();
      const repeated = yield* automation.createIssue({
        commandId: command("create-issue-remount"),
        threadId,
        source,
      });
      yield* service.drain();
      assert.equal(first.item.id, repeated.item.id);
      assert.equal(first.item.executions[0]?.id, repeated.item.executions[0]?.id);
      assert.equal((yield* service.get(first.item.id)).executions.length, 1);
      assert.equal(test.launched.length, 0);
      const execution = (yield* service.get(first.item.id)).executions[0]!;
      const sideChat = test.projections.get(execution.threadId)!;
      assert.equal(sideChat.thread.lineage.sideChat, true);
      assert.equal(sideChat.thread.lineage.parentThreadId, threadId);
      assert.equal(
        sideChat.thread.worktreePath,
        test.projections.get(threadId)!.thread.worktreePath,
      );
      assert.equal(sideChat.runs.length, 1);
      assert.equal(sideChat.runs[0]?.id, execution.runId);
      assert.equal(test.projections.get(threadId)!.runs.length, 1);
      assert.equal(
        [...test.dispatched.values()].filter((entry) => entry.type === "message.dispatch").length,
        1,
      );
      const refused = yield* Effect.result(
        automation.createIssue({
          commandId: command("bad-destination"),
          threadId,
          source: { ...source, scope: "other/repo" },
        }),
      );
      assert.equal(refused._tag, "Failure");
      test.failures.dispatchReply = false;
      test.projections.set(execution.threadId, {
        ...sideChat,
        thread: { ...sideChat.thread, deletedAt: DateTime.makeUnsafe(now) },
      });
      const [restarted, concurrent] = yield* Effect.all(
        [
          automation.createIssue({
            commandId: command("create-issue-after-delete"),
            threadId,
            source,
          }),
          automation.createIssue({
            commandId: command("create-issue-concurrent"),
            threadId,
            source,
          }),
        ],
        { concurrency: "unbounded" },
      );
      yield* service.drain();
      assert.equal(restarted.item.id, first.item.id);
      assert.equal(restarted.item.executions.length, 2);
      const replacement = restarted.item.executions.at(-1)!;
      assert.equal(concurrent.item.executions.at(-1)?.id, replacement.id);
      assert.notEqual(replacement.threadId, execution.threadId);
      assert.equal(replacement.sideChatOf, threadId);
      const retried = yield* automation.createIssue({
        commandId: command("create-issue-retry-replacement"),
        threadId,
        source,
      });
      assert.equal(retried.item.executions.length, 2);
      assert.equal(retried.item.executions.at(-1)?.id, replacement.id);
      test.projections.delete(replacement.threadId);
      const missing = yield* automation.createIssue({
        commandId: command("create-issue-after-missing"),
        threadId,
        source,
      });
      assert.equal(missing.item.id, first.item.id);
      assert.equal(missing.item.executions.length, 3);
      assert.equal((yield* service.list({ projectId })).items.length, 1);
      assert.isFalse(/acme\.user|customField13642/u.test(execution.prompt));
      yield* TestClock.setTime(Date.parse("2026-11-08T16:30:00Z"));
      const mep = yield* automation.createIssue({
        commandId: command("create-mep-issue"),
        threadId,
        source: mepSource,
      });
      const prompt = mep.item.executions[0]!.prompt;
      assert.isTrue(prompt.includes("acme.user"));
      assert.isTrue(prompt.includes("customField13642"));
      assert.isTrue(prompt.includes("2026-11-13"));
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.effect(
  "authorizes only the assigned side chat and never repeats an uncertain external creation",
  () => {
    const test = setup();
    const threadId = ThreadId.make("issue-action-source");
    test.projections.set(threadId, projection(threadId));
    const source = { provider: "github", host: "github.com", scope: "acme/app" } as const;
    let creates = 0;
    let failure: "outcome-unknown" | "unavailable" | null = "outcome-unknown";
    const layer = DeliveryAutomation.layer.pipe(
      Layer.provide(test.dependencies),
      Layer.provide(
        Layer.mock(Issues.IssueService)({
          sources: () =>
            Effect.succeed([
              { projectId, repository: "acme/app", sources: [source], manual: true },
            ]),
          metadata: () => Effect.succeed({ subtypes: [], fields: [] }),
          read: () =>
            Effect.succeed({
              id: "42",
              url: "https://github.com/acme/app/issues/42",
              title: "Issue",
              body: "",
              bodyFormat: "markdown",
              state: "OPEN",
              stateCategory: "todo",
              type: "REQUIREMENT",
              assignees: [],
              priority: "",
              updatedAt: now,
              transitions: [],
            }),
          create: () =>
            Effect.gen(function* () {
              creates++;
              if (failure)
                return yield* new RequirementIssueError({ operation: "create", reason: failure });
              return {
                id: String(41 + creates),
                url: `https://github.com/acme/app/issues/${41 + creates}`,
                title: "Issue",
                body: "",
                bodyFormat: "markdown",
                state: "OPEN",
                stateCategory: "todo",
                type: "REQUIREMENT",
                assignees: [],
                priority: "",
                updatedAt: now,
                transitions: [],
              };
            }),
        }),
      ),
      Layer.provideMerge(test.layer),
    );
    return Effect.gen(function* () {
      const automation = yield* DeliveryAutomation.DeliveryAutomationService;
      const { item } = yield* automation.createIssue({
        commandId: command("authorized-create"),
        threadId,
        source,
      });
      let sideChatId = item.executions[0]!.threadId;
      const action = {
        operation: "create",
        type: "REQUIREMENT",
        subtype: "",
        title: "Issue",
        body: "From conversation",
        assignees: [],
        fields: {},
      } as const;
      const denied = yield* Effect.result(
        automation.issueAction({ id: item.id, action }, threadId),
      );
      assert.equal(denied._tag, "Failure");
      assert.equal(creates, 0);
      const metadata = yield* automation.issueAction(
        { id: item.id, action: { operation: "metadata", type: "REQUIREMENT", subtype: "" } },
        sideChatId,
      );
      assert.deepEqual(metadata, { subtypes: [], fields: [] });
      const failed = yield* Effect.result(
        automation.issueAction({ id: item.id, action }, sideChatId),
      );
      assert.equal(failed._tag, "Failure");
      failure = null;
      const retry = yield* Effect.result(
        automation.issueAction({ id: item.id, action }, sideChatId),
      );
      assert.equal(retry._tag, "Failure");
      assert.equal(creates, 1);
      const service = yield* WorkItems.WorkItemService;
      yield* service.drain();
      const sideChat = test.projections.get(sideChatId)!;
      test.projections.set(sideChatId, {
        ...sideChat,
        thread: { ...sideChat.thread, deletedAt: DateTime.makeUnsafe(now) },
      });
      const restarted = yield* automation.createIssue({
        commandId: command("uncertain-create-after-delete"),
        threadId,
        source,
      });
      sideChatId = restarted.item.executions.at(-1)!.threadId;
      assert.notEqual(sideChatId, item.executions[0]!.threadId);
      const uncertain = yield* Effect.result(
        automation.issueAction({ id: item.id, action }, sideChatId),
      );
      assert.equal(uncertain._tag, "Failure");
      assert.equal(creates, 1);
      const wrongSource = yield* Effect.result(
        automation.issueAction(
          {
            id: item.id,
            action: { operation: "recover", url: "https://github.com/other/app/issues/42" },
          },
          sideChatId,
        ),
      );
      assert.equal(wrongSource._tag, "Failure");
      const recovered = yield* automation.issueAction(
        {
          id: item.id,
          action: { operation: "recover", url: "https://github.com/acme/app/issues/42" },
        },
        sideChatId,
      );
      assert.isTrue("item" in recovered);
      if ("item" in recovered) assert.equal(recovered.item.delivery?.issue.id, "42");
      yield* automation.issueAction({ id: item.id, action }, sideChatId);
      assert.equal(creates, 1);
      const linked = yield* automation.createIssue({
        commandId: command("already-linked-create"),
        threadId,
        source,
      });
      assert.equal(linked.item.delivery?.issue.id, "42");
      assert.equal(linked.item.executions.length, 2);
      const nextId = ThreadId.make("issue-action-next");
      test.projections.set(nextId, projection(nextId));
      const next = yield* automation.createIssue({
        commandId: command("issue-next"),
        threadId: nextId,
        source,
      });
      const nextSideChat = next.item.executions[0]!.threadId;
      failure = "unavailable";
      const unavailable = yield* Effect.result(
        automation.issueAction({ id: next.item.id, action }, nextSideChat),
      );
      assert.equal(unavailable._tag, "Failure");
      failure = null;
      const completed = yield* automation.issueAction({ id: next.item.id, action }, nextSideChat);
      assert.isTrue("item" in completed);
      if ("item" in completed) assert.equal(completed.item.delivery?.issue.id, "44");
      yield* automation.issueAction({ id: next.item.id, action }, nextSideChat);
      assert.equal(creates, 3);
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.effect(
  "keeps a proposal's title and body and files each command as a separate issue task",
  () => {
    const test = setup();
    const threadId = ThreadId.make("proposal-source");
    test.projections.set(threadId, projection(threadId));
    const source = { provider: "github", host: "github.com", scope: "acme/app" } as const;
    const layer = DeliveryAutomation.layer.pipe(
      Layer.provide(test.dependencies),
      Layer.provide(
        Layer.mock(Issues.IssueService)({
          sources: () =>
            Effect.succeed([
              { projectId, repository: "acme/app", sources: [source], manual: true },
            ]),
        }),
      ),
      Layer.provideMerge(test.layer),
    );
    return Effect.gen(function* () {
      const automation = yield* DeliveryAutomation.DeliveryAutomationService;
      const service = yield* WorkItems.WorkItemService;
      const sql = yield* SqlClient.SqlClient;
      const first = yield* automation.createIssueFromProposal({
        commandId: command("proposal-one"),
        projectId,
        source,
        title: "Release checklist",
        body: "Please file the release checklist",
        sourceThreadId: threadId,
      });
      assert.equal(first.item.title, "Release checklist");
      assert.equal(first.item.description, "Please file the release checklist");
      assert.deepEqual(
        first.item.sources.map((entry) => entry.threadId),
        [threadId],
      );
      const sideChat = first.item.executions.at(-1)!;
      assert.equal(sideChat.sideChatOf, threadId);
      assert.equal(first.threadId, sideChat.threadId);
      const actions = yield* sql<{
        payload_json: string;
      }>`SELECT payload_json FROM work_item_delivery_actions WHERE work_item_id = ${first.item.id} AND kind = 'create_issue_thread'`;
      assert.equal(actions.length, 1);
      assert.equal(JSON.parse(actions[0]!.payload_json).threadId, String(sideChat.threadId));

      const second = yield* automation.createIssueFromProposal({
        commandId: command("proposal-two"),
        projectId,
        source,
        title: "Second checklist",
        body: "A second, distinct proposal",
        sourceThreadId: threadId,
      });
      assert.notEqual(second.item.id, first.item.id);
      assert.equal(second.item.title, "Second checklist");
      assert.equal(second.item.description, "A second, distinct proposal");
      assert.equal((yield* service.list({ projectId })).items.length, 2);
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.effect(
  "files a proposal without a source thread in its own read-only execution and authorizes only it",
  () => {
    const test = setup(undefined, undefined, ServerSettings.layerTest(), [proposalProvider]);
    const source = { provider: "github", host: "github.com", scope: "acme/app" } as const;
    const layer = DeliveryAutomation.layer.pipe(
      Layer.provide(test.dependencies),
      Layer.provide(
        Layer.mock(Issues.IssueService)({
          sources: () =>
            Effect.succeed([
              { projectId, repository: "acme/app", sources: [source], manual: true },
            ]),
          metadata: () => Effect.succeed({ subtypes: [], fields: [] }),
        }),
      ),
      Layer.provideMerge(test.layer),
    );
    return Effect.gen(function* () {
      const automation = yield* DeliveryAutomation.DeliveryAutomationService;
      const service = yield* WorkItems.WorkItemService;
      const sql = yield* SqlClient.SqlClient;
      const created = yield* automation.createIssueFromProposal({
        commandId: command("proposal-standalone"),
        projectId,
        source,
        title: "Standalone proposal",
        body: "No source conversation is eligible",
      });
      yield* service.drain();
      const creationExecution = created.item.executions.at(-1)!;
      assert.isUndefined(creationExecution.sideChatOf);
      assert.isTrue(creationExecution.readOnlyWorkspace);
      assert.isTrue(test.launched.at(-1)?.readOnlyWorkspace);
      assert.equal(created.threadId, creationExecution.threadId);
      const actions = yield* sql<{
        payload_json: string;
      }>`SELECT payload_json FROM work_item_delivery_actions WHERE work_item_id = ${created.item.id} AND kind = 'create_issue_thread'`;
      assert.equal(actions.length, 1);
      assert.equal(
        JSON.parse(actions[0]!.payload_json).threadId,
        String(creationExecution.threadId),
      );

      const action = {
        operation: "metadata",
        type: "REQUIREMENT",
        subtype: "",
      } as const;
      const allowed = yield* automation.issueAction(
        { id: created.item.id, action },
        creationExecution.threadId,
      );
      assert.deepEqual(allowed, { subtypes: [], fields: [] });

      const other = (yield* service.mutate({
        type: "start",
        commandId: command("proposal-other-execution"),
        id: created.item.id,
        specRevision: created.item.specRevision,
        participants: [{ ...participant }],
      })).item;
      const otherThreadId = other.executions.at(-1)!.threadId;
      assert.notEqual(otherThreadId, creationExecution.threadId);
      const denied = yield* Effect.result(
        automation.issueAction({ id: created.item.id, action }, otherThreadId),
      );
      assert.equal(denied._tag, "Failure");
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.effect("keeps an ineligible source conversation out of a proposal's description", () => {
  const test = setup(undefined, undefined, ServerSettings.layerTest(), [proposalProvider]);
  const source = { provider: "github", host: "github.com", scope: "acme/app" } as const;
  const crossProjectId = ThreadId.make("proposal-cross-project");
  const crossProject = projection(crossProjectId);
  const transcript = (threadId: ThreadId, text: string) => ({
    id: MessageId.make(`message:${threadId}`),
    threadId,
    runId: null,
    nodeId: null,
    role: "user" as const,
    text,
    attachments: [],
    streaming: false,
    createdBy: "user" as const,
    creationSource: "web" as const,
    createdAt: DateTime.makeUnsafe(now),
    updatedAt: DateTime.makeUnsafe(now),
  });
  test.projections.set(crossProjectId, {
    ...crossProject,
    thread: { ...crossProject.thread, projectId: ProjectId.make("other") },
    messages: [transcript(crossProjectId, "SECRET CROSS-PROJECT TRANSCRIPT")],
  });
  const deletedId = ThreadId.make("proposal-deleted");
  const deleted = projection(deletedId);
  test.projections.set(deletedId, {
    ...deleted,
    thread: { ...deleted.thread, deletedAt: DateTime.makeUnsafe(now) },
    messages: [transcript(deletedId, "SECRET DELETED TRANSCRIPT")],
  });
  const layer = DeliveryAutomation.layer.pipe(
    Layer.provide(test.dependencies),
    Layer.provide(
      Layer.mock(Issues.IssueService)({
        sources: () =>
          Effect.succeed([{ projectId, repository: "acme/app", sources: [source], manual: true }]),
        metadata: () => Effect.succeed({ subtypes: [], fields: [] }),
      }),
    ),
    Layer.provideMerge(test.layer),
  );
  return Effect.gen(function* () {
    const automation = yield* DeliveryAutomation.DeliveryAutomationService;
    for (const sourceThreadId of [crossProjectId, deletedId]) {
      const created = yield* automation.createIssueFromProposal({
        commandId: command(`proposal-leak-${sourceThreadId}`),
        projectId,
        source,
        title: "Leak check",
        sourceThreadId,
      });
      assert.equal(created.item.description, "");
      const execution = created.item.executions.at(-1)!;
      assert.isUndefined(execution.sideChatOf);
      assert.isTrue(execution.readOnlyWorkspace);
    }
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.effect("rejects unavailable side chat sources and sources outside the task project", () => {
  const test = setup();
  const otherId = ThreadId.make("other-project");
  const other = projection(otherId);
  test.projections.set(otherId, {
    ...other,
    thread: { ...other.thread, projectId: ProjectId.make("other") },
  });
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const { item } = yield* create(service);
    for (const sideChatOf of [ThreadId.make("missing"), otherId]) {
      const refused = yield* Effect.result(
        service.mutate({
          type: "start",
          commandId: command(sideChatOf),
          id: item.id,
          specRevision: 1,
          participants: [{ ...participant, sideChatOf }],
        }),
      );
      assert.equal(refused._tag, "Failure");
    }
    assert.equal((yield* service.get(item.id)).executions.length, 0);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("allows side chats to report only their own execution through MCP", () => {
  const test = setup();
  const parentId = ThreadId.make("report-source");
  test.projections.set(parentId, projection(parentId));
  const layer = McpHttpServer.layerWorkItemToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(test.dependencies),
    Layer.provide(Layer.mock(DeliveryAutomation.DeliveryAutomationService)({})),
    Layer.provideMerge(test.layer),
  );
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const server = yield* McpServer.McpServer;
    const { item } = yield* create(service);
    const started = yield* service.mutate({
      type: "start",
      commandId: command("report-side-chat"),
      id: item.id,
      specRevision: 1,
      participants: [{ ...participant, sideChatOf: parentId }],
    });
    yield* service.drain();
    const execution = started.item.executions[0]!;
    const call = (name: string, callerThreadId: ThreadId, submitted = false) =>
      server
        .callTool({
          name,
          arguments: {
            commandId: command(`${name}:${callerThreadId}`),
            id: item.id,
            executionId: execution.id,
            specRevision: 1,
            summary: "Issue creation progress",
            artifacts: [],
            ...(name === "work_item_report" ? { submitted } : {}),
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("report-environment"),
            requestNamespace: "report-session",
            thread: {
              threadId: callerThreadId,
              providerSessionId: "report-session",
              providerInstanceId: modelSelection.instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"] as const),
            issuedAt: 0,
          }),
          Effect.provideService(
            McpSchema.McpServerClient,
            McpSchema.McpServerClient.of({
              clientId: 1,
              protocolVersion: "2025-06-18",
              clientCapabilities: {},
              clientInfo: { name: "report-test", version: "1" },
              initializePayload: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "report-test", version: "1" },
              },
              getClient: Effect.die("unused"),
            }),
          ),
        );
    const report = yield* call("work_item_report", execution.threadId);
    assert.notEqual(report.isError, true);
    assert.equal((yield* service.get(item.id)).executions[0]?.summary, "Issue creation progress");
    const submitted = yield* call("work_item_submit", execution.threadId);
    assert.notEqual(submitted.isError, true);
    assert.equal((yield* service.get(item.id)).executions[0]?.submitted, true);
    const foreignId = ThreadId.make("foreign-side-chat");
    const foreign = projection(foreignId);
    test.projections.set(foreignId, {
      ...foreign,
      thread: { ...foreign.thread, lineage: { ...foreign.thread.lineage, sideChat: true } },
    });
    assert.equal((yield* call("work_item_report", foreignId)).isError, true);
    const own = test.projections.get(execution.threadId)!;
    test.projections.set(execution.threadId, {
      ...own,
      runs: own.runs.map((run) => ({ ...run, status: "completed" })),
    });
    assert.equal((yield* call("work_item_report", execution.threadId)).isError, true);
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.effect(
  "resumes an unfinished issue side chat without replacing its task or creation attempt",
  () => {
    const test = setup();
    const parentId = ThreadId.make("resume-issue-source");
    test.projections.set(parentId, projection(parentId));
    const source = { provider: "github", host: "github.com", scope: "acme/app" } as const;
    const layer = DeliveryAutomation.layer.pipe(
      Layer.provide(test.dependencies),
      Layer.provide(
        Layer.mock(Issues.IssueService)({
          sources: () =>
            Effect.succeed([
              { projectId, repository: "acme/app", sources: [source], manual: true },
            ]),
        }),
      ),
      Layer.provideMerge(test.layer),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(now)));
      const service = yield* WorkItems.WorkItemService;
      const automation = yield* DeliveryAutomation.DeliveryAutomationService;
      const sql = yield* SqlClient.SqlClient;
      const { item } = yield* automation.createIssue({
        commandId: command("resume-issue"),
        threadId: parentId,
        source,
      });
      yield* service.drain();
      const execution = (yield* service.get(item.id)).executions[0]!;
      yield* sql`INSERT INTO work_item_delivery_actions (work_item_id, scope_revision, kind, payload_json) VALUES (${item.id}, 0, 'issue_create_attempt', '{}')`;
      yield* service.mutate({
        type: "stop",
        commandId: command("stop-issue"),
        id: item.id,
        executionId: execution.id,
      });
      yield* service.drain();
      assert.equal((yield* service.get(item.id)).executions[0]?.status, "cancelled");
      const current = test.projections.get(execution.threadId)!;
      const root = current.runs[0]!;
      const continued = {
        ...root,
        id: RunId.make("issue-user-continuation"),
        userMessageId: MessageId.make("issue-continue"),
        ordinal: 2,
        status: "running" as const,
        completedAt: null,
      };
      const message = {
        id: continued.userMessageId,
        threadId: execution.threadId,
        runId: continued.id,
        nodeId: null,
        role: "user" as const,
        text: "Continue the issue task",
        attachments: [],
        streaming: false,
        createdBy: "user" as const,
        creationSource: "web" as const,
        createdAt: DateTime.makeUnsafe(now),
        updatedAt: DateTime.makeUnsafe(now),
      };
      for (const blocked of [
        {
          ...current,
          runs: [...current.runs, continued],
          messages: [{ ...message, createdBy: "agent" as const, creationSource: "mcp" as const }],
        },
        {
          ...current,
          runs: [...current.runs, { ...continued, status: "queued" as const }],
          messages: [message],
        },
        {
          ...current,
          thread: { ...current.thread, lineage: { ...current.thread.lineage, sideChat: false } },
          runs: [...current.runs, continued],
          messages: [message],
        },
      ]) {
        test.projections.set(execution.threadId, blocked);
        yield* service.drain();
        assert.equal((yield* service.get(item.id)).executions[0]?.runId, root.id);
        assert.equal((yield* service.get(item.id)).executions[0]?.status, "cancelled");
      }
      test.projections.set(execution.threadId, {
        ...current,
        runs: [...current.runs, continued],
        messages: [message],
      });
      const refreshRead = yield* Deferred.make<void>();
      const releaseRefresh = yield* Deferred.make<void>();
      test.recordBarriers.set(
        execution.threadId,
        Deferred.succeed(refreshRead, undefined).pipe(
          Effect.andThen(Deferred.await(releaseRefresh)),
        ),
      );
      const refresh = yield* service.drain().pipe(Effect.forkChild);
      yield* Deferred.await(refreshRead);
      const archived = yield* service.mutate({
        type: "archive",
        commandId: command("archive-during-resume"),
        id: item.id,
        expectedVersion: (yield* service.get(item.id)).version,
        archived: true,
      });
      test.recordBarriers.delete(execution.threadId);
      yield* Deferred.succeed(releaseRefresh, undefined);
      yield* Fiber.join(refresh);
      yield* service.drain();
      const archivedExecution = (yield* service.get(item.id)).executions[0]!;
      assert.equal(archivedExecution.runId, root.id);
      assert.equal(archivedExecution.status, "cancelled");
      yield* service.mutate({
        type: "archive",
        commandId: command("restore-before-resume"),
        id: item.id,
        expectedVersion: archived.item.version,
        archived: false,
      });
      yield* service.mutate(
        {
          type: "report",
          commandId: command("report-before-resume-refresh"),
          id: item.id,
          executionId: execution.id,
          specRevision: 1,
          summary: "Continued issue creation",
          artifacts: ["https://example.com/issue-evidence"],
          submitted: true,
        },
        execution.threadId,
      );
      yield* service.drain();
      const resumed = (yield* service.get(item.id)).executions[0]!;
      assert.equal(resumed.id, execution.id);
      assert.equal(resumed.runId, continued.id);
      assert.equal(resumed.status, "running");
      assert.equal(resumed.stopRequested, false);
      assert.equal(resumed.summary, "Continued issue creation");
      assert.equal(resumed.submitted, true);
      assert.deepEqual(resumed.artifacts, ["https://example.com/issue-evidence"]);
      assert.equal(
        (yield* sql`SELECT 1 FROM work_item_delivery_actions WHERE work_item_id = ${item.id} AND kind = 'issue_create_attempt'`)
          .length,
        1,
      );
      yield* service.mutate({
        type: "stop",
        commandId: command("stop-resumed-issue"),
        id: item.id,
        executionId: execution.id,
      });
      yield* service.drain();
      assert.equal((yield* service.get(item.id)).executions[0]?.status, "cancelled");
      assert.equal(test.stopped.length, 2);
      const immediate = {
        ...continued,
        id: RunId.make("issue-immediate-stop"),
        userMessageId: MessageId.make("issue-immediate-request"),
        ordinal: 3,
      };
      const stopped = test.projections.get(execution.threadId)!;
      test.projections.set(execution.threadId, {
        ...stopped,
        runs: [...stopped.runs, immediate],
        messages: [
          ...stopped.messages,
          { ...message, id: immediate.userMessageId, runId: immediate.id },
        ],
      });
      yield* sql`INSERT INTO work_item_outbox (execution_id, work_item_id, effect_type, command_id) VALUES (${execution.id}, ${item.id}, 'stop', 'retained-previous-stop')`;
      test.failures.records = true;
      const unavailableStop = yield* Effect.result(
        service.mutate({
          type: "stop",
          commandId: command("stop-before-resume-refresh"),
          id: item.id,
          executionId: execution.id,
        }),
      );
      assert.equal(unavailableStop._tag, "Failure");
      test.failures.records = false;
      yield* service.mutate({
        type: "stop",
        commandId: command("stop-before-resume-refresh"),
        id: item.id,
        executionId: execution.id,
      });
      yield* service.drain();
      const immediatelyStopped = (yield* service.get(item.id)).executions[0]!;
      assert.equal(immediatelyStopped.runId, immediate.id);
      assert.equal(immediatelyStopped.status, "cancelled");
      assert.equal(test.stopped.length, 3);
      assert.equal(
        (yield* sql`SELECT 1 FROM work_item_outbox WHERE execution_id = ${execution.id} AND effect_type = 'stop'`)
          .length,
        0,
      );
      const finalRun = {
        ...continued,
        id: RunId.make("issue-final-run"),
        userMessageId: MessageId.make("issue-final-request"),
        ordinal: 4,
        status: "completed" as const,
        completedAt: DateTime.makeUnsafe(now),
      };
      test.projections.set(execution.threadId, {
        ...current,
        runs: [
          ...current.runs,
          { ...continued, status: "interrupted", completedAt: DateTime.makeUnsafe(now) },
          { ...immediate, status: "interrupted", completedAt: DateTime.makeUnsafe(now) },
          finalRun,
        ],
        messages: [
          message,
          { ...message, id: finalRun.userMessageId, runId: finalRun.id },
          {
            ...message,
            id: MessageId.make("issue-result"),
            runId: finalRun.id,
            createdBy: "agent",
            creationSource: "provider",
            role: "assistant",
            text: "Recovered the issue",
          },
        ],
      });
      yield* service.mutate({
        type: "link_issue",
        commandId: command("link-before-refresh"),
        id: item.id,
        expectedVersion: (yield* service.get(item.id)).version,
        issue: {
          provider: "github",
          repository: "acme/app",
          id: "42",
          url: "https://github.com/acme/app/issues/42",
        },
      });
      yield* service.drain();
      const completed = (yield* service.get(item.id)).executions[0]!;
      assert.equal(completed.status, "completed");
      assert.equal(completed.runId, finalRun.id);
      assert.equal(completed.summary, "Recovered the issue");
      assert.equal((yield* service.get(item.id)).executions.length, 1);
      const finished = test.projections.get(execution.threadId)!;
      const later = {
        ...finalRun,
        id: RunId.make("post-issue-chat"),
        userMessageId: MessageId.make("post-issue-message"),
        ordinal: 5,
        requestedAt: DateTime.makeUnsafe("2026-11-09T01:00:01.000Z"),
        status: "running" as const,
        completedAt: null,
      };
      test.projections.set(execution.threadId, {
        ...finished,
        runs: [...finished.runs, later],
        messages: [...finished.messages, { ...message, id: later.userMessageId, runId: later.id }],
      });
      yield* service.drain();
      assert.equal((yield* service.get(item.id)).executions[0]?.runId, finalRun.id);
      assert.equal((yield* service.get(item.id)).executions[0]?.status, "completed");
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.effect(
  "deduplicates the same dispatch while permitting parallel agents and stopping only one",
  () => {
    const test = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const sql = yield* SqlClient.SqlClient;
      const { item } = yield* create(service);
      const input = {
        type: "start",
        commandId: command("start"),
        id: item.id,
        specRevision: 1,
        participants: [participant, { ...participant, assignment: "Review the design" }],
      } as const;
      const first = yield* service.mutate(input);
      const retry = yield* service.mutate(input);
      assert.deepEqual(
        retry.item.executions.map((entry) => entry.id),
        first.item.executions.map((entry) => entry.id),
      );
      yield* service.drain();
      assert.equal(test.launched.length, 2);
      const firstExecution = first.item.executions[0];
      const secondExecution = first.item.executions[1];
      assert.ok(firstExecution && secondExecution);
      const stopping = yield* service.mutate({
        type: "stop",
        commandId: command("stop"),
        id: item.id,
        executionId: firstExecution.id,
      });
      assert.equal(
        stopping.item.executions.find((entry) => entry.id === secondExecution.id)?.stopRequested,
        false,
      );
      yield* service.drain();
      assert.deepEqual(test.stopped, [firstExecution.threadId]);
      const final = yield* service.get(item.id);
      assert.equal(
        final.executions.find((entry) => entry.id === firstExecution.id)?.status,
        "cancelled",
      );
      assert.equal(
        final.executions.find((entry) => entry.id === secondExecution.id)?.status,
        "running",
      );
      const events = yield* sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM work_item_events WHERE event_type = 'start'`;
      assert.equal(events[0]?.count, 1);
      const conflict = yield* Effect.result(
        service.mutate({ ...input, participants: [participant] }),
      );
      assert.equal(conflict._tag, "Failure");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("keeps work item events bounded to start and link_issue markers", () => {
  const test = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const sql = yield* SqlClient.SqlClient;
    const { item } = yield* create(service, "event-bounds");
    yield* service.mutate({
      type: "link_issue",
      commandId: command("event-bounds-link"),
      id: item.id,
      expectedVersion: item.version,
      issue: {
        provider: "github",
        repository: "acme/app",
        id: "1",
        url: "https://github.com/acme/app/issues/1",
      },
    });
    const started = yield* service.mutate({
      type: "start",
      commandId: command("event-bounds-start"),
      id: item.id,
      specRevision: 1,
      participants: [participant],
    });
    yield* service.drain();
    const current = yield* service.get(item.id);
    yield* service.recordDelivery(current.id, current.version, {
      ...current.delivery!,
      syncedRevision: 1,
    });
    yield* service.mutate({
      type: "update",
      commandId: command("event-bounds-update"),
      id: item.id,
      expectedVersion: (yield* service.get(item.id)).version,
      title: "Updated",
      description: item.description,
      constraints: item.constraints,
      acceptanceCriteria: item.acceptanceCriteria,
      priority: item.priority,
      sources: item.sources,
    });
    assert.equal(started.item.executions.length, 1);
    const events = yield* sql<{
      event_type: string;
      payload_json: string;
    }>`SELECT event_type, payload_json FROM work_item_events WHERE work_item_id = ${item.id} ORDER BY event_type`;
    assert.deepEqual(
      events.map((event) => event.event_type),
      ["link_issue", "start"],
    );
    assert.isTrue(events.every((event) => event.payload_json === "{}"));
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("prunes old work item command receipts while retaining delivery issue keys", () => {
  const test = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const sql = yield* SqlClient.SqlClient;
    const { item } = yield* create(service, "command-bounds");
    yield* sql`WITH RECURSIVE newer(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM newer WHERE n < 550)
      INSERT INTO work_item_commands (command_id, input_json, result_json)
      SELECT 'seed:' || n, '{}', '{}' FROM newer`;
    for (const index of [1, 2, 3])
      yield* sql`INSERT INTO work_item_commands (command_id, input_json, result_json) VALUES (${`delivery:issue:keep-${index}`}, '{}', '{}')`;
    yield* service.mutate({
      type: "update",
      commandId: command("command-bounds-update"),
      id: item.id,
      expectedVersion: item.version,
      title: "Updated",
      description: item.description,
      constraints: item.constraints,
      acceptanceCriteria: item.acceptanceCriteria,
      priority: item.priority,
      sources: item.sources,
    });
    const remaining = yield* sql<{
      command_id: string;
    }>`SELECT command_id FROM work_item_commands WHERE command_id NOT LIKE 'delivery:issue:%' ORDER BY rowid DESC`;
    assert.equal(remaining.length, 500);
    assert.equal(remaining[0]?.command_id, "task-test:command-bounds-update");
    assert.isFalse(remaining.some((row) => row.command_id === "seed:1"));
    const deliveryKeys = yield* sql<{
      count: number;
    }>`SELECT COUNT(*) AS count FROM work_item_commands WHERE command_id LIKE 'delivery:issue:%'`;
    assert.equal(deliveryKeys[0]?.count, 3);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "freezes requirements and recovers durable launches with stable command and message identifiers",
  () => {
    const test = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const sql = yield* SqlClient.SqlClient;
      const { item } = yield* create(service);
      const started = yield* service.mutate({
        type: "start",
        commandId: command("start"),
        id: item.id,
        specRevision: 1,
        participants: [participant],
      });
      const execution = started.item.executions[0];
      assert.ok(execution);
      yield* service.mutate({
        type: "update",
        commandId: command("update"),
        id: item.id,
        expectedVersion: started.item.version,
        title: "A changed title",
        description: "A new requirement",
        constraints: [],
        acceptanceCriteria: [],
        priority: "P1",
        sources: [],
      });
      yield* service.drain();
      assert.ok(test.launched[0]?.initialMessage?.text.includes("Keep the original behavior"));
      assert.equal(test.launched[0]?.initialMessage?.text.includes("A new requirement"), false);
      yield* sql`INSERT INTO work_item_outbox (execution_id, work_item_id, effect_type, command_id) VALUES (${execution.id}, ${item.id}, 'launch', ${`work-item:${execution.id}:launch`})`;
      yield* service.drain();
      assert.equal(test.launched.length, 2);
      assert.equal(test.launched[0]?.commandId, test.launched[1]?.commandId);
      assert.equal(
        test.launched[0]?.initialMessage?.messageId,
        test.launched[1]?.initialMessage?.messageId,
      );
      const current = yield* service.get(item.id);
      assert.equal(current.executions.length, 1);
      assert.equal(current.executions[0]?.specRevision, 1);
      assert.equal(current.specRevision, 2);
      const stale = yield* Effect.result(
        service.mutate({
          type: "submit",
          commandId: command("old-submit"),
          id: item.id,
          expectedVersion: current.version,
          specRevision: 1,
          executionIds: [execution.id],
          summary: "Old result",
          artifacts: [],
        }),
      );
      assert.equal(stale._tag, "Failure");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("holds completion for children and requires explicit current-version review", () => {
  const test = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const { item } = yield* create(service);
    const started = yield* service.mutate({
      type: "start",
      commandId: command("start"),
      id: item.id,
      specRevision: 1,
      participants: [participant],
    });
    yield* service.drain();
    const execution = started.item.executions[0];
    assert.ok(execution);
    const current = test.projections.get(execution.threadId);
    assert.ok(current);
    const approvalNodeId = NodeId.make("approval-owned-root");
    const approval = {
      id: RuntimeRequestId.make("approval-owned"),
      nodeId: approvalNodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "command",
      status: "pending",
      responseCapability: { type: "message" },
      createdAt: DateTime.makeUnsafe(now),
      resolvedAt: null,
    } as const;
    const unrelatedApproval = {
      ...approval,
      id: RuntimeRequestId.make("approval-unrelated"),
      nodeId: NodeId.make("unrelated-root"),
      kind: "mcp-elicitation",
    } as const;
    test.projections.set(execution.threadId, {
      ...current,
      runs: current.runs.map((run) => ({ ...run, rootNodeId: approvalNodeId })),
      runtimeRequests: [approval, unrelatedApproval],
    });
    yield* service.drain();
    assert.equal((yield* service.get(item.id)).executions[0]?.status, "waiting");
    test.projections.set(execution.threadId, {
      ...current,
      runs: current.runs.map((run) => ({ ...run, rootNodeId: approvalNodeId })),
      runtimeRequests: [
        { ...approval, status: "resolved", resolvedAt: DateTime.makeUnsafe(now) },
        unrelatedApproval,
      ],
    });
    yield* service.drain();
    assert.equal((yield* service.get(item.id)).executions[0]?.status, "running");
    const child = {
      id: NodeId.make("child"),
      threadId: execution.threadId,
      runId: current.runs[0]?.id ?? null,
      parentNodeId: NodeId.make("parent"),
      origin: "app_owned",
      createdBy: "agent",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: modelSelection.instanceId,
      providerThreadId: null,
      childThreadId: ThreadId.make("child-thread"),
      nativeTaskRef: null,
      prompt: "Review",
      title: null,
      model: null,
      status: "running",
      result: null,
      startedAt: DateTime.makeUnsafe(now),
      completedAt: null,
      updatedAt: DateTime.makeUnsafe(now),
    } as const;
    test.projections.set(execution.threadId, {
      ...current,
      runs: current.runs.map((run) => ({
        ...run,
        status: "completed",
        completedAt: DateTime.makeUnsafe(now),
      })),
      subagents: [child],
    });
    yield* service.drain();
    let task = yield* service.get(item.id);
    assert.equal(task.executions[0]?.status, "waiting");
    assert.equal(task.status, "in_progress");
    assert.equal((yield* Effect.flip(service.mutate(completeTodo(task)))).code, "invalid_state");
    const premature = yield* Effect.result(
      service.mutate({
        type: "submit",
        commandId: command("premature"),
        id: task.id,
        expectedVersion: task.version,
        specRevision: 1,
        executionIds: [execution.id],
        summary: "Done",
        artifacts: [],
      }),
    );
    assert.equal(premature._tag, "Failure");
    test.projections.set(execution.threadId, {
      ...current,
      runs: current.runs.map((run) => ({
        ...run,
        status: "completed",
        completedAt: DateTime.makeUnsafe(now),
      })),
      subagents: [{ ...child, status: "completed" }],
    });
    yield* service.drain();
    task = yield* service.get(item.id);
    assert.equal(task.executions[0]?.status, "completed");
    assert.equal(task.status, "in_progress");
    assert.equal((yield* Effect.flip(service.mutate(completeTodo(task)))).code, "invalid_state");
    const submitted = yield* service.mutate({
      type: "submit",
      commandId: command("submit"),
      id: task.id,
      expectedVersion: task.version,
      specRevision: 1,
      executionIds: [execution.id],
      summary: "Implemented",
      artifacts: ["src/board.ts"],
    });
    const forbidden = yield* Effect.result(
      service.mutate(
        {
          type: "review",
          commandId: command("agent-accept"),
          id: task.id,
          expectedVersion: submitted.item.version,
          decision: "accept",
          note: "",
        },
        execution.threadId,
      ),
    );
    assert.equal(forbidden._tag, "Failure");
    const accepted = yield* service.mutate({
      type: "review",
      commandId: command("accept"),
      id: task.id,
      expectedVersion: submitted.item.version,
      decision: "accept",
      note: "Verified",
    });
    assert.equal(accepted.item.status, "done");
    const reopened = yield* service.mutate({
      type: "reopen",
      commandId: command("reopen"),
      id: task.id,
      expectedVersion: accepted.item.version,
    });
    assert.equal(reopened.item.status, "todo");
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("streams work items when unrelated provider secrets cannot be read", () => {
  const settingsLayer = Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.map(ServerSettings.ServerSettingsService, (settings) => ({
      ...settings,
      getSettings: Effect.fail(
        new ServerSettingsError({ settingsPath: "settings.json", operation: "read-secret" }),
      ),
    })),
  ).pipe(Layer.provide(ServerSettings.layerTest()));
  const test = setup(undefined, undefined, settingsLayer);
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const { item } = yield* create(service);
    const [initial] = yield* service
      .subscribeList({ projectId })
      .pipe(Stream.take(1), Stream.runCollect);
    assert.deepEqual(
      initial?.items.map(({ id }) => id),
      [item.id],
    );
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("rejects reports from conversations that do not own the execution", () => {
  const test = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const sourceId = ThreadId.make("source");
    test.projections.set(sourceId, projection(sourceId));
    const { item } = yield* create(service);
    const started = yield* service.mutate({
      type: "start",
      commandId: command("start"),
      id: item.id,
      specRevision: 1,
      participants: [participant],
    });
    const execution = started.item.executions[0];
    assert.ok(execution);
    const wrongCaller = yield* Effect.result(
      service.mutate(
        {
          type: "report",
          commandId: command("report"),
          id: item.id,
          executionId: execution.id,
          specRevision: 1,
          summary: "Done",
          artifacts: [],
          submitted: true,
        },
        sourceId,
      ),
    );
    assert.equal(wrongCaller._tag, "Failure");
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "paginates all tasks and keeps a detail subscription addressable after its card moves",
  () => {
    const test = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const first = yield* create(service, "one");
      yield* create(service, "two");
      const page = yield* service.list({ projectId, limit: 1 });
      assert.equal(page.items.length, 1);
      assert.ok(page.nextCursor);
      const next = yield* service.list({ projectId, limit: 1, cursor: page.nextCursor });
      assert.equal(next.items.length, 1);
      assert.notEqual(next.items[0]?.id, page.items[0]?.id);
      const details = yield* service.list({ projectId, id: first.item.id });
      assert.equal(details.items[0]?.id, first.item.id);
      assert.equal(details.item?.id, first.item.id);
      assert.equal("executions" in page.items[0]!, false);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("retains uncertain launch and stop requests until reads recover", () => {
  const test = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const sql = yield* SqlClient.SqlClient;
    const { item } = yield* create(service);
    test.failures.shell = true;
    test.failures.launch = true;
    const started = yield* service.mutate({
      type: "start",
      commandId: command("uncertain-start"),
      id: item.id,
      specRevision: 1,
      participants: [participant],
    });
    const execution = started.item.executions[0];
    assert.ok(execution);
    yield* service.drain();
    assert.equal((yield* service.get(item.id)).executions[0]?.status, "recovering");
    assert.equal(
      (yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM work_item_outbox`)[0]?.count,
      1,
    );
    test.failures.shell = false;
    test.failures.records = true;
    yield* service.drain();
    assert.equal(
      (yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM work_item_outbox`)[0]?.count,
      1,
    );
    test.failures.launch = false;
    test.failures.records = false;
    yield* service.drain();
    assert.equal((yield* service.get(item.id)).executions[0]?.status, "running");
    assert.equal(new Set(test.launched.map((request) => request.commandId)).size, 1);
    test.failures.shell = true;
    yield* service.mutate({
      type: "stop",
      commandId: command("uncertain-stop"),
      id: item.id,
      executionId: execution.id,
    });
    yield* service.drain();
    assert.notEqual((yield* service.get(item.id)).executions[0]?.status, "cancelled");
    assert.equal(test.stopped.length, 0);
    assert.equal(
      (yield* sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM work_item_outbox WHERE effect_type = 'stop'`)[0]?.count,
      1,
    );
    test.failures.shell = false;
    yield* service.drain();
    assert.equal((yield* service.get(item.id)).executions[0]?.status, "cancelled");
    assert.deepEqual(test.stopped, [execution.threadId]);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("clears lingering stop outbox rows for terminal and missing executions", () => {
  const test = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const sql = yield* SqlClient.SqlClient;
    const { item } = yield* create(service, "stale-stop");
    const started = yield* service.mutate({
      type: "start",
      commandId: command("stale-stop-start"),
      id: item.id,
      specRevision: 1,
      participants: [participant],
    });
    const execution = started.item.executions[0];
    assert.ok(execution);
    yield* service.drain();
    const current = yield* service.get(item.id);
    const cancelled: WorkItem = {
      ...current,
      executions: current.executions.map((entry) =>
        entry.id === execution.id ? { ...entry, status: "cancelled" as const } : entry,
      ),
    };
    yield* sql`UPDATE work_items SET item_json = ${yield* encodeWorkItemForTest(cancelled)} WHERE id = ${item.id}`;
    yield* sql`INSERT INTO work_item_outbox (execution_id, work_item_id, effect_type, command_id, caller_thread_id, caller_limits_json) VALUES (${execution.id}, ${item.id}, 'stop', 'stale-stop', 'missing-caller', NULL)`;
    yield* sql`INSERT INTO work_item_outbox (execution_id, work_item_id, effect_type, command_id) VALUES (${WorkItemExecutionId.make("missing-execution")}, ${item.id}, 'stop', 'orphan-stop')`;
    yield* service.drain();
    assert.equal((yield* service.get(item.id)).executions[0]?.status, "cancelled");
    assert.equal(
      (yield* sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM work_item_outbox WHERE work_item_id = ${item.id}`)[0]?.count,
      0,
    );
    assert.deepEqual(test.stopped, []);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "skips soft-deleted threads when syncing issue links and rejects associating them",
  () => {
    const test = setup();
    const deletedThreadId = ThreadId.make("deleted-issue-source");
    const aliveThreadId = ThreadId.make("alive-issue-source");
    const deleted = projection(deletedThreadId);
    test.projections.set(deletedThreadId, {
      ...deleted,
      thread: { ...deleted.thread, deletedAt: DateTime.makeUnsafe(now) },
    });
    test.projections.set(aliveThreadId, projection(aliveThreadId));
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const created = yield* service.mutate({
        type: "create",
        commandId: command("deleted-issue-create"),
        projectId,
        title: "Deleted source",
        description: "Skip deleted conversations",
        constraints: [],
        acceptanceCriteria: [],
        priority: "P2",
        sources: [
          { threadId: deletedThreadId, title: "Deleted conversation" },
          { threadId: aliveThreadId, title: "Alive conversation" },
        ],
      });
      const issue = {
        provider: "github",
        repository: "acme/app",
        id: "88",
        url: "https://github.com/acme/app/issues/88",
      } as const;
      const linked = yield* service.mutate({
        type: "link_issue",
        commandId: command("deleted-issue-link"),
        id: created.item.id,
        expectedVersion: created.item.version,
        issue,
      });
      assert.deepEqual(
        test.references.map((reference) => reference.threadId),
        [aliveThreadId],
      );
      const unlinkedDeleted = yield* service.mutate({
        type: "unlink_issue_thread",
        commandId: command("deleted-issue-unlink-deleted"),
        id: linked.item.id,
        expectedVersion: linked.item.version,
        threadId: deletedThreadId,
      });
      assert.equal(test.unreferences.length, 0);
      const unlinkedAlive = yield* service.mutate({
        type: "unlink_issue_thread",
        commandId: command("deleted-issue-unlink-alive"),
        id: unlinkedDeleted.item.id,
        expectedVersion: unlinkedDeleted.item.version,
        threadId: aliveThreadId,
      });
      assert.deepEqual(
        test.unreferences.map((reference) => reference.threadId),
        [aliveThreadId],
      );
      assert.equal(unlinkedAlive.item.sources.length, 0);
      const rejected = yield* Effect.result(
        service.associateIssue({
          projectId,
          threadId: deletedThreadId,
          title: "Deleted conversation",
          automatic: true,
          issue: { ...issue, id: "89", url: "https://github.com/acme/app/issues/89" },
        }),
      );
      assert.equal(rejected._tag, "Failure");
      if (rejected._tag === "Failure") assert.equal(rejected.failure.code, "invalid_request");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("delivery_scope keeps a pending stop ceiling for a non-delivery execution", () => {
  const test = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const sql = yield* SqlClient.SqlClient;
    const created = yield* create(service, "scope-stop-limits");
    const linked = yield* service.mutate({
      type: "link_issue",
      commandId: command("scope-stop-limits-link"),
      id: created.item.id,
      expectedVersion: created.item.version,
      issue: {
        provider: "github",
        repository: "acme/app",
        id: "55",
        url: "https://github.com/acme/app/issues/55",
      },
    });
    const started = yield* service.mutate({
      type: "start",
      commandId: command("scope-stop-limits-start"),
      id: linked.item.id,
      specRevision: linked.item.specRevision,
      participants: [participant],
    });
    yield* service.drain();
    const execution = started.item.executions[0];
    assert.ok(execution);
    const current = test.projections.get(execution.threadId);
    assert.ok(current);
    test.projections.set(execution.threadId, {
      ...current,
      thread: { ...current.thread, runtimeMode: "full-access" },
    });
    yield* service.mutate(
      {
        type: "stop",
        commandId: command("scope-stop-limits-stop"),
        id: linked.item.id,
        executionId: execution.id,
      },
      undefined,
      { runtimeMode: "approval-required", interactionMode: "default" },
    );
    yield* service.drain();
    const before = yield* sql<{
      command_id: string;
      caller_limits_json: string;
    }>`SELECT command_id, caller_limits_json FROM work_item_outbox WHERE effect_type = 'stop' AND execution_id = ${execution.id}`;
    assert.equal(before.length, 1);
    assert.ok(before[0]?.caller_limits_json.includes("approval-required"));
    const item = yield* service.get(linked.item.id);
    const scoped = yield* service.mutate(
      {
        type: "delivery_scope",
        commandId: command("scope-stop-limits-scope"),
        id: item.id,
        expectedVersion: item.version,
        requiredPullRequests: ["https://github.com/acme/app/pull/9"],
        changedServices: [],
      },
      ThreadId.make("agent-thread"),
    );
    assert.equal(scoped.item.delivery?.scope.revision, 2);
    const after = yield* sql<{
      command_id: string;
      caller_limits_json: string;
    }>`SELECT command_id, caller_limits_json FROM work_item_outbox WHERE effect_type = 'stop' AND execution_id = ${execution.id}`;
    assert.deepEqual(after, before);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "retains an external MCP client's permission ceiling until a queued stop executes",
  () => {
    const test = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const sql = yield* SqlClient.SqlClient;
      const { item } = yield* create(service);
      const started = yield* service.mutate({
        type: "start",
        commandId: command("client-limits-start"),
        id: item.id,
        specRevision: 1,
        participants: [participant],
      });
      yield* service.drain();
      const execution = started.item.executions[0];
      assert.ok(execution);
      const current = test.projections.get(execution.threadId);
      assert.ok(current);
      test.projections.set(execution.threadId, {
        ...current,
        thread: { ...current.thread, runtimeMode: "full-access" },
      });
      yield* service.mutate(
        {
          type: "stop",
          commandId: command("client-limits-stop"),
          id: item.id,
          executionId: execution.id,
        },
        undefined,
        { runtimeMode: "approval-required", interactionMode: "default" },
      );
      yield* service.drain();
      assert.deepEqual(test.stopped, []);
      assert.notEqual((yield* service.get(item.id)).executions[0]?.status, "cancelled");
      const rows = yield* sql<{
        caller_thread_id: string | null;
        caller_limits_json: string;
      }>`SELECT caller_thread_id, caller_limits_json FROM work_item_outbox WHERE effect_type = 'stop'`;
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.caller_thread_id, null);
      assert.ok(rows[0]?.caller_limits_json.includes("approval-required"));
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("does not replace a failed execution with a later unrelated successful run", () => {
  const test = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const { item } = yield* create(service);
    yield* service.mutate({
      type: "start",
      commandId: command("start"),
      id: item.id,
      specRevision: 1,
      participants: [participant],
    });
    yield* service.drain();
    const execution = (yield* service.get(item.id)).executions[0];
    assert.ok(execution);
    const refreshCall = test.threadRecordCalls.find(
      (call) => call.threadId === execution.threadId && call.fields.includes("runtimeRequests"),
    );
    assert.isDefined(refreshCall);
    assert.notInclude(refreshCall.fields, "turnItems");
    assert.deepEqual(refreshCall.filter, { runtimeRequestStatuses: ["pending"] });
    assert.isFalse(test.threadRecordCalls.some((call) => call.fields.includes("turnItems")));
    const current = test.projections.get(execution.threadId);
    const root = current?.runs[0];
    assert.ok(current && root);
    const unrelated = {
      ...root,
      id: RunId.make("unrelated-success"),
      userMessageId: MessageId.make("unrelated-request"),
      ordinal: 2,
      status: "completed",
      completedAt: DateTime.makeUnsafe(now),
    } as const;
    test.projections.set(execution.threadId, {
      ...current,
      runs: [{ ...root, status: "failed", completedAt: DateTime.makeUnsafe(now) }, unrelated],
      turnItems: [
        {
          id: TurnItemId.make("owned-failure"),
          threadId: execution.threadId,
          runId: root.id,
          nodeId: root.rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "failed",
          title: null,
          startedAt: null,
          completedAt: DateTime.makeUnsafe(now),
          updatedAt: DateTime.makeUnsafe(now),
          type: "error",
          failure: {
            class: "validation_error",
            message: "Branch policy requires main.",
            code: null,
            retryable: false,
          },
        },
      ],
      messages: [
        {
          createdBy: "user",
          creationSource: "web",
          id: MessageId.make("unrelated-response"),
          threadId: execution.threadId,
          runId: unrelated.id,
          nodeId: null,
          role: "assistant",
          text: "A successful result for a different request",
          attachments: [],
          streaming: false,
          createdAt: DateTime.makeUnsafe(now),
          updatedAt: DateTime.makeUnsafe(now),
        },
      ],
    });
    yield* service.drain();
    const failureCalls = test.threadRecordCalls.filter(
      (call) => call.threadId === execution.threadId && call.fields.includes("turnItems"),
    );
    assert.equal(failureCalls.length, 1);
    assert.deepEqual(failureCalls[0]?.fields, ["turnItems"]);
    assert.deepEqual(failureCalls[0]?.filter, {
      turnItemRunId: root.id,
      turnItemTypes: ["error"],
      turnItemStatuses: ["failed"],
    });
    const result = (yield* service.get(item.id)).executions[0];
    assert.equal(result?.status, "failed");
    assert.equal(result?.error, "Branch policy requires main.");
    assert.equal(result?.summary.includes("different request"), false);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "follows explicit completion wakes while excluding a notification steered into an unrelated run",
  () => {
    const test = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const { item } = yield* create(service);
      yield* service.mutate({
        type: "start",
        commandId: command("start"),
        id: item.id,
        specRevision: 1,
        participants: [participant],
      });
      yield* service.drain();
      const execution = (yield* service.get(item.id)).executions[0];
      assert.ok(execution);
      const current = test.projections.get(execution.threadId);
      const root = current?.runs[0];
      assert.ok(current && root);
      const wake = {
        ...root,
        id: RunId.make("owned-wake"),
        userMessageId: MessageId.make("wake-request"),
        ordinal: 2,
        status: "completed",
        completedAt: DateTime.makeUnsafe(now),
      } as const;
      const unrelated = {
        ...wake,
        id: RunId.make("unrelated-run"),
        userMessageId: MessageId.make("unrelated-request"),
        ordinal: 3,
      };
      const message = {
        createdBy: "agent",
        creationSource: "server",
        threadId: execution.threadId,
        nodeId: null,
        role: "user",
        text: "Completion notification",
        attachments: [],
        streaming: false,
        createdAt: DateTime.makeUnsafe(now),
        updatedAt: DateTime.makeUnsafe(now),
      } as const;
      const completion = { parentRunId: root.id, generation: 1, taskIds: [] };
      test.projections.set(execution.threadId, {
        ...current,
        runs: [
          { ...root, status: "completed", completedAt: DateTime.makeUnsafe(now) },
          wake,
          unrelated,
        ],
        messages: [
          { ...message, id: wake.userMessageId, runId: wake.id, delegatedCompletion: completion },
          {
            ...message,
            createdBy: "user",
            creationSource: "web",
            id: unrelated.userMessageId,
            runId: unrelated.id,
            text: "Unrelated request",
          },
          {
            ...message,
            id: MessageId.make("steered-completion"),
            runId: unrelated.id,
            delegatedCompletion: completion,
          },
          {
            ...message,
            id: MessageId.make("owned-response"),
            runId: wake.id,
            role: "assistant",
            text: "The owned final result",
          },
          {
            ...message,
            id: MessageId.make("unrelated-response"),
            runId: unrelated.id,
            role: "assistant",
            text: "An unrelated final result",
          },
        ],
      });
      yield* service.drain();
      const result = (yield* service.get(item.id)).executions[0];
      assert.equal(result?.status, "completed");
      assert.equal(result?.summary, "The owned final result");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("retains a stop conflict without interrupting an unrelated active run", () => {
  const test = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const sql = yield* SqlClient.SqlClient;
    const { item } = yield* create(service);
    yield* service.mutate({
      type: "start",
      commandId: command("start"),
      id: item.id,
      specRevision: 1,
      participants: [participant],
    });
    yield* service.drain();
    const execution = (yield* service.get(item.id)).executions[0];
    assert.ok(execution);
    const current = test.projections.get(execution.threadId);
    const root = current?.runs[0];
    assert.ok(current && root);
    const unrelated = {
      ...root,
      id: RunId.make("unrelated-running"),
      userMessageId: MessageId.make("unrelated-user"),
      ordinal: 2,
    };
    test.projections.set(execution.threadId, { ...current, runs: [root, unrelated] });
    yield* service.mutate({
      type: "stop",
      commandId: command("stop"),
      id: item.id,
      executionId: execution.id,
    });
    yield* service.drain();
    assert.equal(test.stopped.length, 0);
    assert.equal(
      test.projections.get(execution.threadId)?.runs.find((run) => run.id === unrelated.id)?.status,
      "running",
    );
    const stopped = (yield* service.get(item.id)).executions[0];
    assert.equal(stopped?.status, "recovering");
    assert.ok(stopped?.error?.includes("unrelated work"));
    assert.equal(
      (yield* sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM work_item_outbox WHERE effect_type = 'stop'`)[0]?.count,
      1,
    );
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "freezes the selected workspace and checkpoint evidence without borrowing a later run's code",
  () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const test = setup(events);
      return yield* Effect.gen(function* () {
        const service = yield* WorkItems.WorkItemService;
        const { item } = yield* create(service);
        yield* service.mutate({
          type: "start",
          commandId: command("start"),
          id: item.id,
          specRevision: 1,
          participants: [participant],
        });
        yield* service.drain();
        const execution = (yield* service.get(item.id)).executions[0];
        assert.ok(execution);
        const current = test.projections.get(execution.threadId);
        const root = current?.runs[0];
        assert.ok(current && root);
        const scopeId = CheckpointScopeId.make("owned-scope");
        test.projections.set(execution.threadId, {
          ...current,
          thread: { ...current.thread, worktreePath: null },
          runs: [
            {
              ...root,
              status: "preparing",
              workspacePreparation: { type: "worktree", baseRef: "main" },
            },
          ],
        });
        yield* service.drain();
        assert.equal((yield* service.get(item.id)).executions[0]?.resolvedWorkspacePath, null);
        test.projections.set(execution.threadId, {
          ...current,
          thread: { ...current.thread, worktreePath: "/work/owned", branch: "feature/owned" },
        });
        yield* service.drain();
        const checkpointId = CheckpointId.make("owned-checkpoint");
        const checkpointRef = CheckpointRef.make("refs/t3/owned-checkpoint");
        const unrelated = {
          ...root,
          id: RunId.make("other-code-run"),
          userMessageId: MessageId.make("other-code-user"),
          ordinal: 2,
          status: "completed",
          completedAt: DateTime.makeUnsafe(now),
        } as const;
        test.projections.set(execution.threadId, {
          ...current,
          runs: [{ ...root, status: "completed", completedAt: DateTime.makeUnsafe(now) }],
        });
        yield* service.drain();
        assert.equal((yield* service.get(item.id)).executions[0]?.status, "completed");
        assert.isNull((yield* service.get(item.id)).executions[0]?.checkpointRef);
        test.projections.set(execution.threadId, {
          ...current,
          thread: {
            ...current.thread,
            worktreePath: "/work/unrelated",
            branch: "feature/unrelated",
          },
          runs: [
            { ...root, status: "completed", completedAt: DateTime.makeUnsafe(now) },
            unrelated,
          ],
          checkpointScopes: [
            {
              id: scopeId,
              threadId: execution.threadId,
              runId: root.id,
              nodeId: NodeId.make("root"),
              parentScopeId: null,
              providerThreadId: null,
              kind: "root_run",
              ordinalWithinParent: 1,
              advancesAppRunCount: true,
              cwd: "/work/owned",
              createdAt: DateTime.makeUnsafe(now),
            },
          ],
          checkpoints: [
            {
              id: checkpointId,
              threadId: execution.threadId,
              scopeId,
              runId: root.id,
              nodeId: NodeId.make("root"),
              parentCheckpointId: null,
              ordinalWithinScope: 1,
              appRunOrdinal: 1,
              ref: checkpointRef,
              status: "ready",
              files: [],
              capturedAt: DateTime.makeUnsafe(now),
            },
            {
              id: CheckpointId.make("unrelated-checkpoint"),
              threadId: execution.threadId,
              scopeId,
              runId: unrelated.id,
              nodeId: NodeId.make("other-node"),
              parentCheckpointId: null,
              ordinalWithinScope: 2,
              appRunOrdinal: 2,
              ref: CheckpointRef.make("refs/t3/unrelated-checkpoint"),
              status: "ready",
              files: [],
              capturedAt: DateTime.makeUnsafe("2026-11-09T02:00:00Z"),
            },
          ],
        });
        const captured = test.projections.get(execution.threadId)?.checkpoints[0];
        assert.ok(captured);
        yield* Queue.offer(events, {
          id: EventId.make("late-checkpoint-event"),
          type: "checkpoint.captured",
          threadId: execution.threadId,
          occurredAt: DateTime.makeUnsafe(now),
          payload: captured,
        });
        const observed = yield* service.subscribeList({ id: item.id }).pipe(
          Stream.filter((result) => result.item?.executions[0]?.checkpointRef === checkpointRef),
          Stream.runHead,
        );
        assert.isTrue(observed._tag === "Some");
        const finished = yield* service.get(item.id);
        assert.equal(finished.executions[0]?.resolvedWorkspacePath, "/work/owned");
        assert.equal(finished.executions[0]?.branch, "feature/owned");
        assert.equal(finished.executions[0]?.checkpointRef, checkpointRef);
        const submitted = yield* service.mutate({
          type: "submit",
          commandId: command("submit-evidence"),
          id: item.id,
          expectedVersion: finished.version,
          specRevision: 1,
          executionIds: [execution.id],
          summary: "Selected the owned delivery",
          artifacts: [],
        });
        assert.equal(
          submitted.item.submission?.executionEvidence?.[0]?.checkpointRef,
          checkpointRef,
        );
        assert.equal(
          submitted.item.submission?.executionEvidence?.[0]?.workspacePath,
          "/work/owned",
        );
        test.projections.set(execution.threadId, {
          ...current,
          thread: {
            ...current.thread,
            worktreePath: "/work/changed-again",
            branch: "another-branch",
          },
        });
        yield* service.drain();
        assert.equal(
          (yield* service.get(item.id)).submission?.executionEvidence?.[0]?.branch,
          "feature/owned",
        );
      }).pipe(Effect.provide(test.layer), Effect.scoped);
    }),
);

it.effect(
  "generates a work item draft from conversation messages and validates project ownership",
  () => {
    const test = setup();
    const threadId = ThreadId.make("draft-source");
    const otherThreadId = ThreadId.make("draft-other-project");
    const base = projection(threadId);
    test.projections.set(threadId, {
      ...base,
      thread: { ...base.thread, title: "Fix issue creation" },
      messages: [
        {
          createdBy: "user",
          creationSource: "web",
          id: MessageId.make("m1"),
          threadId,
          runId: null,
          nodeId: null,
          role: "user",
          text: "Direct form should auto-fill from the thread",
          attachments: [],
          streaming: false,
          createdAt: DateTime.makeUnsafe(now),
          updatedAt: DateTime.makeUnsafe(now),
        },
        {
          createdBy: "agent",
          creationSource: "provider",
          id: MessageId.make("m2"),
          threadId,
          runId: null,
          nodeId: null,
          role: "assistant",
          text: "Still streaming",
          attachments: [],
          streaming: true,
          createdAt: DateTime.makeUnsafe(now),
          updatedAt: DateTime.makeUnsafe(now),
        },
      ],
    });
    const other = projection(otherThreadId);
    test.projections.set(otherThreadId, {
      ...other,
      thread: { ...other.thread, projectId: ProjectId.make("other-project") },
    });
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const draft = yield* service.generateDraft({
        projectId,
        threadId,
        context: "Extra user note",
      });
      assert.equal(draft.title, "Draft");
      assert.equal(test.draftRequests.length, 1);
      assert.include(test.draftRequests[0]!.context, "Conversation title: Fix issue creation");
      assert.include(
        test.draftRequests[0]!.context,
        "user: Direct form should auto-fill from the thread",
      );
      assert.notInclude(test.draftRequests[0]!.context, "Still streaming");
      assert.include(test.draftRequests[0]!.context, "Extra user note");

      const wrongProject = yield* Effect.result(
        service.generateDraft({ projectId, threadId: otherThreadId }),
      );
      assert.equal(wrongProject._tag, "Failure");
      const emptyContext = yield* Effect.result(
        service.generateDraft({ projectId, context: "   " }),
      );
      assert.equal(emptyContext._tag, "Failure");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("rejects a soft-deleted conversation when generating a draft", () => {
  const test = setup();
  const threadId = ThreadId.make("draft-deleted");
  const base = projection(threadId);
  test.projections.set(threadId, {
    ...base,
    thread: { ...base.thread, deletedAt: DateTime.makeUnsafe(now) },
  });
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const failure = yield* Effect.flip(
      service.generateDraft({ projectId, threadId, context: "Extra user note" }),
    );
    assert.equal(failure._tag, "WorkItemError");
    assert.equal(failure.code, "not_found");
    assert.deepEqual(test.draftRequests, []);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("keeps the conversation title and the transcript tail within the context limit", () => {
  const test = setup();
  const threadId = ThreadId.make("draft-long-transcript");
  const base = projection(threadId);
  const longText = `TRANSCRIPT_HEAD${"x".repeat(20_000)}TRANSCRIPT_TAIL`;
  test.projections.set(threadId, {
    ...base,
    thread: { ...base.thread, title: "Fix issue creation" },
    messages: [
      {
        createdBy: "user",
        creationSource: "web",
        id: MessageId.make("long-message"),
        threadId,
        runId: null,
        nodeId: null,
        role: "user",
        text: longText,
        attachments: [],
        streaming: false,
        createdAt: DateTime.makeUnsafe(now),
        updatedAt: DateTime.makeUnsafe(now),
      },
    ],
  });
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    yield* service.generateDraft({
      projectId,
      threadId,
      context: "Extra user note",
    });
    assert.equal(test.draftRequests.length, 1);
    const context = test.draftRequests[0]!.context;
    assert.isAtMost(context.length, 7_000);
    assert.isTrue(context.startsWith("Conversation title: Fix issue creation"));
    assert.include(context, "TRANSCRIPT_HEAD");
    assert.include(context, "[...]");
    assert.include(context, "TRANSCRIPT_TAIL");
    assert.include(context, "Additional context:\nExtra user note");
    assert.isTrue(context.endsWith("Additional context:\nExtra user note"));
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
const uploadImage = Effect.fn("test.uploadImage")(function* (
  bytes = png,
  type: "image" | "file" = "image",
) {
  const image = {
    type: "image",
    name: "todo.png",
    mimeType: "image/png",
    sizeBytes: bytes.length,
  } as const;
  const claims = yield* AttachmentUpload.createAttachmentUpload({ ...image, type });
  assert.isTrue((yield* AttachmentUpload.storeAttachmentUpload(claims, bytes)).ok);
  return { ...image, id: ChatAttachmentId.make(claims.attachmentId) };
});

it.effect(
  "keeps todo images through retries, edits and reopening without sending them in lists",
  () =>
    Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const pending = yield* uploadImage();
      const input = { ...createInput("with-image"), images: [pending] };
      const { item } = yield* service.mutate(input);
      const image = item.images![0]!;
      assert.equal(parseThreadSegmentFromAttachmentId(image.id), `work-item-${item.id}`);
      yield* AttachmentUpload.deletePendingAttachment(pending.id);
      assert.deepEqual((yield* service.mutate(input)).item, item);
      assert.equal((yield* Effect.flip(service.mutate({ ...input, images: [] }))).code, "conflict");
      const { items } = yield* service.list({ projectId });
      assert.lengthOf(items, 1);
      assert.equal(items[0]!.imageCount, 1);
      assert.notProperty(items[0]!, "images");
      assert.equal(
        (yield* Effect.flip(service.mutate({ ...createInput("reuse"), images: [image] }))).code,
        "invalid_request",
      );
      const { item: edited } = yield* service.mutate({
        ...createInput("edit"),
        type: "update",
        id: item.id,
        expectedVersion: item.version,
        title: "Edited todo",
      });
      const { item: done } = yield* service.mutate(completeTodo(edited));
      yield* service.mutate({
        type: "reopen",
        commandId: command("reopen"),
        id: done.id,
        expectedVersion: done.version,
      });
      assert.deepEqual((yield* service.list({ id: item.id })).item?.images, item.images);
      const stored = yield* AttachmentTransfer.readChunk({ attachmentId: image.id, offset: 0 });
      assert.deepEqual(stored.data, png);
    }).pipe(Effect.provide(setup().layer), Effect.scoped),
);

it.effect("rejects disguised uploads and removes todo image copies when persistence fails", () =>
  Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const fs = yield* FileSystem.FileSystem;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const sql = yield* SqlClient.SqlClient;
    const pending = yield* uploadImage();
    const disguised = yield* uploadImage(new TextEncoder().encode("not an image"));
    const file = yield* uploadImage(png, "file");
    const before = yield* fs.readDirectory(attachmentsDir);
    const input = { ...createInput("image-retry"), images: [pending] };
    for (const other of [disguised, file, pending, { ...disguised, sizeBytes: 123 }]) {
      const error = yield* Effect.flip(service.mutate({ ...input, images: [pending, other] }));
      assert.equal(error.code, "invalid_request");
    }
    yield* sql`CREATE TRIGGER reject_receipt BEFORE INSERT ON work_item_commands
      BEGIN SELECT RAISE(ABORT, 'receipt failed'); END`;
    assert.equal((yield* Effect.flip(service.mutate(input))).code, "persistence");
    assert.deepEqual((yield* service.list({})).items, []);
    assert.sameMembers(yield* fs.readDirectory(attachmentsDir), before);
    yield* sql`DROP TRIGGER reject_receipt`;
    assert.lengthOf((yield* service.mutate(input)).item.images!, 1);
  }).pipe(Effect.provide(setup().layer), Effect.scoped),
);

it.effect("binds a zero-form Todo to a launched thread and archives it reversibly", () =>
  Effect.gen(function* () {
    const test = setup();
    const threadId = ThreadId.make("todo-thread");
    test.projections.set(threadId, projection(threadId));
    yield* Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const todo = (yield* create(service, "todo")).item;
      assert.equal(todo.status, "todo");
      assert.isUndefined(todo.delivery);

      const attached = yield* service.attachTodoThread({
        id: todo.id,
        projectId,
        threadId,
        title: "Todo thread",
      });
      assert.equal(attached.status, "in_progress");
      assert.equal(attached.projectId, projectId);
      assert.deepEqual(
        attached.sources.map((source) => source.threadId),
        [threadId],
      );

      const active = yield* service.listActiveFull(100);
      assert.isTrue(active.some((item) => item.id === todo.id));

      const archived = yield* service.archiveTodo({ id: todo.id, archived: true });
      assert.isTrue(archived.archived);
      assert.isFalse((yield* service.listActiveFull(100)).some((item) => item.id === todo.id));
      assert.equal(
        (yield* Effect.flip(service.mutate(completeTodo(archived)))).code,
        "invalid_state",
      );

      const unarchived = yield* service.archiveTodo({ id: todo.id, archived: false });
      assert.isFalse(unarchived.archived);
      assert.isTrue((yield* service.listActiveFull(100)).some((item) => item.id === todo.id));
      const complete = completeTodo(unarchived);
      assert.equal(
        (yield* Effect.flip(service.mutate(complete, threadId))).code,
        "invalid_request",
      );
      assert.equal((yield* Effect.flip(service.mutate(completeTodo(attached)))).code, "conflict");
      const { item: done } = yield* service.mutate(complete);
      assert.equal(done.status, "done");
      assert.equal(done.acceptedAt, done.updatedAt);
      assert.isNull(done.submission);
      assert.deepEqual(done.sources, attached.sources);
      assert.deepEqual(yield* service.listTodos({}), []);
      assert.deepEqual((yield* service.mutate(complete)).item, done);
      assert.equal((yield* Effect.flip(service.mutate(completeTodo(done)))).code, "invalid_state");
      const { item: reopened } = yield* service.mutate({
        type: "reopen",
        commandId: command("reopen-todo"),
        id: done.id,
        expectedVersion: done.version,
      });
      assert.equal(reopened.status, "todo");
      assert.isNull(reopened.acceptedAt);
      assert.deepEqual(yield* service.listTodos({}), [reopened]);
      const { item: inReview } = yield* service.mutate({
        type: "submit",
        commandId: command("manual-review"),
        id: reopened.id,
        expectedVersion: reopened.version,
        specRevision: reopened.specRevision,
        executionIds: [],
        summary: "Review this manually",
        artifacts: [],
      });
      assert.equal(
        (yield* Effect.flip(service.mutate(completeTodo(inReview)))).code,
        "invalid_state",
      );
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  }),
);

it.effect("synchronizes the project column when a Todo is rebound to another project", () => {
  const test = setup();
  const targetProjectId = ProjectId.make("project:target");
  const threadId = ThreadId.make("todo-rebind-thread");
  const base = projection(threadId);
  test.projections.set(threadId, {
    ...base,
    thread: { ...base.thread, projectId: targetProjectId },
  });
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const todo = (yield* create(service, "rebind")).item;
    const attached = yield* service.attachTodoThread({
      id: todo.id,
      projectId: targetProjectId,
      threadId,
      title: "Rebound Todo",
    });
    assert.equal(attached.projectId, targetProjectId);
    const listed = yield* service.list({ projectId: targetProjectId });
    assert.isTrue(listed.items.some((item) => item.id === todo.id));
    const todos = yield* service.listTodos({ projectId: targetProjectId });
    assert.deepEqual(
      todos.map((item) => item.id),
      [todo.id],
    );
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("filters Todos in SQL so newer delivery items never crowd them out", () => {
  const test = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    yield* TestClock.setTime(Date.parse("2026-11-09T01:00:00.000Z"));
    const todo = (yield* create(service, "crowded-todo")).item;
    for (const [suffix, at] of [
      ["100", "2026-11-09T02:00:00.000Z"],
      ["200", "2026-11-09T03:00:00.000Z"],
      ["300", "2026-11-09T04:00:00.000Z"],
    ] as const) {
      yield* TestClock.setTime(Date.parse(at));
      const { item } = yield* create(service, suffix);
      yield* service.mutate({
        type: "link_issue",
        commandId: command(`${suffix}-link`),
        id: item.id,
        expectedVersion: item.version,
        issue: {
          provider: "github",
          repository: "acme/app",
          id: suffix,
          url: `https://github.com/acme/app/issues/${suffix}`,
        },
      });
    }
    const todos = yield* service.listTodos({ limit: 2 });
    assert.deepEqual(
      todos.map((item) => item.id),
      [todo.id],
    );
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "does not emit subscribeList updates or trigger refreshExecutions on idempotent mutate replay",
  () => {
    const test = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const { item } = yield* create(service, "replay-item");
      const started = yield* service.mutate({
        type: "start",
        commandId: command("replay-start"),
        id: item.id,
        specRevision: 1,
        participants: [participant],
      });
      yield* service.drain();
      yield* TestClock.adjust("0 seconds");

      const emissions = yield* Queue.unbounded<WorkItemListResult>();
      yield* service.subscribeList({ projectId }).pipe(
        Stream.runForEach((result) => Queue.offer(emissions, result)),
        Effect.forkScoped,
      );
      const initial = yield* Queue.take(emissions);
      assert.equal(initial.items[0]?.title, "Implement board");
      const readsBeforeReplay = test.threadRecordReads.length;

      const replayed = yield* service.mutate({
        type: "start",
        commandId: command("replay-start"),
        id: item.id,
        specRevision: 1,
        participants: [participant],
      });
      assert.equal(replayed.item.version, started.item.version);
      yield* TestClock.adjust("0 seconds");

      assert.equal(test.threadRecordReads.length, readsBeforeReplay);
      assert.equal(yield* Queue.size(emissions), 0);

      const latest = yield* service.get(item.id);
      yield* service.mutate({
        type: "update",
        commandId: command("replay-rename"),
        id: item.id,
        expectedVersion: latest.version,
        title: "Updated board",
        description: latest.description,
        constraints: latest.constraints,
        acceptanceCriteria: latest.acceptanceCriteria,
        priority: latest.priority,
        sources: latest.sources,
      });
      const updated = yield* Queue.take(emissions);
      assert.equal(updated.items[0]?.title, "Updated board");

      // Replay still wakes pending recovery when an earlier outbox effect remains unconsumed.
      const recoverable = (yield* create(service, "replay-recover-item")).item;
      test.failures.shell = true;
      test.failures.launch = true;
      yield* service.mutate({
        type: "start",
        commandId: command("replay-recover-start"),
        id: recoverable.id,
        specRevision: 1,
        participants: [participant],
      });
      yield* service.drain();
      yield* TestClock.adjust("0 seconds");
      assert.equal((yield* service.get(recoverable.id)).executions[0]?.status, "recovering");
      test.failures.shell = false;
      test.failures.launch = false;
      yield* TestClock.adjust("0 seconds");
      assert.equal((yield* service.get(recoverable.id)).executions[0]?.status, "recovering");

      const recovered = service.subscribeList({ id: recoverable.id }).pipe(
        Stream.filter((result) => result.item?.executions[0]?.status === "running"),
        Stream.runHead,
      );
      const recoverFiber = yield* Effect.forkScoped(recovered);
      yield* service.mutate({
        type: "start",
        commandId: command("replay-recover-start"),
        id: recoverable.id,
        specRevision: 1,
        participants: [participant],
      });
      const recoveredResult = yield* Fiber.join(recoverFiber);
      assert.isTrue(recoveredResult._tag === "Some");
      assert.equal((yield* service.get(recoverable.id)).executions[0]?.status, "running");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "skips subscribeList notifications for no-op drain and archiveTodo calls while emitting real changes",
  () => {
    const test = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const todo = (yield* create(service, "noop-todo")).item;
      const active = (yield* create(service, "noop-active")).item;
      yield* service.mutate({
        type: "start",
        commandId: command("noop-start"),
        id: active.id,
        specRevision: 1,
        participants: [participant],
      });
      yield* service.drain();
      yield* TestClock.adjust("0 seconds");

      const emissions = yield* Queue.unbounded<WorkItemListResult>();
      yield* service.subscribeList({ projectId }).pipe(
        Stream.runForEach((result) => Queue.offer(emissions, result)),
        Effect.forkScoped,
      );
      const initial = yield* Queue.take(emissions);
      assert.equal(initial.items.length, 2);

      yield* service.drain();
      const unchangedTodo = yield* service.archiveTodo({ id: todo.id, archived: false });
      assert.isFalse(unchangedTodo.archived);
      yield* TestClock.adjust("0 seconds");

      assert.equal(yield* Queue.size(emissions), 0);

      yield* service.archiveTodo({ id: todo.id, archived: true });
      const archivedEmission = yield* Queue.take(emissions);
      assert.isTrue(archivedEmission.items.find((entry) => entry.id === todo.id)?.archived);

      const execution = (yield* service.get(active.id)).executions[0];
      assert.ok(execution);
      const current = test.projections.get(execution.threadId);
      const root = current?.runs[0];
      assert.ok(current && root);
      test.projections.set(execution.threadId, {
        ...current,
        runs: [{ ...root, status: "completed", completedAt: DateTime.makeUnsafe(now) }],
      });
      yield* service.drain();
      const completedEmission = yield* Queue.take(emissions);
      assert.equal(
        completedEmission.items.find((entry) => entry.id === active.id)?.activeExecutionCount,
        0,
      );
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "treats an externally completed ONES issue as complete and blocks automatic delivery launches",
  () => {
    const test = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const sql = yield* SqlClient.SqlClient;
      const { item } = yield* create(service, "external-done");
      const linked = yield* service.mutate({
        type: "link_issue",
        commandId: command("external-done-link"),
        id: item.id,
        expectedVersion: item.version,
        issue: {
          provider: "meituan",
          repository: "123",
          id: "1",
          url: "https://mep.sankuai.com/app/ones/space/123/workItem/requirement/detail/1",
        },
      });
      const pr = "https://github.com/acme/app/pull/1";
      const scoped = yield* service.mutate({
        type: "delivery_scope",
        commandId: command("external-done-scope"),
        id: item.id,
        expectedVersion: linked.item.version,
        requiredPullRequests: [pr],
        changedServices: [{ appkey: "acme.api", target: "prod", revision: pr }],
      });
      const confirmed = yield* service.mutate({
        type: "confirm_scope",
        commandId: command("external-done-confirm"),
        id: item.id,
        expectedVersion: scoped.item.version,
        scopeRevision: scoped.item.delivery!.scope.revision,
      });
      const recorded = yield* service.recordDelivery(item.id, confirmed.item.version, {
        ...confirmed.item.delivery!,
        externalStateCategory: "done",
        evidence: {
          ...confirmed.item.delivery!.evidence,
          pullRequests: [{ url: pr, merged: true }],
        },
      });
      const listed = yield* service.list({ projectId, id: item.id });
      const summary = listed.items[0]?.deliverySummary;
      assert.equal(summary?.progress, "delivery_complete");
      assert.equal(summary?.synced, true);
      assert.equal(summary?.error, null);
      assert.equal(summary?.releasedServices, 0);
      assert.equal(summary?.changedServices, 1);

      const refused = yield* Effect.result(
        service.mutate({
          type: "start",
          commandId: command("external-done-start"),
          id: item.id,
          specRevision: recorded.specRevision,
          deliveryRevision: recorded.delivery!.scope.revision,
          participants: [{ ...participant }],
        }),
      );
      assert.equal(refused._tag, "Failure");
      if (refused._tag === "Failure") {
        assert.equal(refused.failure.code, "invalid_state");
        assert.equal(refused.failure.message, "The external issue is already completed.");
      }
      assert.equal((yield* service.get(item.id)).executions.length, 0);

      const executionId = WorkItemExecutionId.make("residual-mcm");
      const seeded: WorkItem = {
        ...recorded,
        executions: [
          {
            id: executionId,
            workItemId: item.id,
            threadId: ThreadId.make("residual-mcm-thread"),
            runId: null,
            assignment: "Create MCM plan",
            prompt: "Create MCM plan",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            specRevision: recorded.specRevision,
            deliveryRevision: recorded.delivery!.scope.revision,
            specSnapshot: {
              description: recorded.description,
              constraints: recorded.constraints,
              acceptanceCriteria: recorded.acceptanceCriteria,
            },
            status: "queued",
            summary: "",
            artifacts: [],
            submitted: false,
            stopRequested: false,
            error: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
        version: recorded.version + 1,
      };
      const encodeItem = Schema.encodeEffect(Schema.fromJsonString(WorkItem));
      yield* sql`UPDATE work_items SET item_json = ${yield* encodeItem(seeded)}, active_count = 1 WHERE id = ${item.id}`;
      yield* sql`INSERT INTO work_item_outbox (execution_id, work_item_id, effect_type, command_id) VALUES (${executionId}, ${item.id}, 'launch', 'work-item:residual-mcm:launch')`;
      yield* service.drain();
      const afterDrain = yield* service.get(item.id);
      assert.equal(afterDrain.executions[0]?.status, "cancelled");
      assert.equal(afterDrain.executions[0]?.error, "The external issue is already completed.");
      assert.equal(test.launched.length, 0);
      const outbox = yield* sql<{
        found: number;
      }>`SELECT 1 AS found FROM work_item_outbox WHERE execution_id = ${executionId}`;
      assert.equal(outbox.length, 0);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

const autoCloseDeliveryItem = (
  service: WorkItems.WorkItemService["Service"],
  suffix: string,
  issueId = "1",
) =>
  Effect.gen(function* () {
    const { item } = yield* create(service, suffix);
    const linked = yield* service.mutate({
      type: "link_issue",
      commandId: command(`${suffix}-link`),
      id: item.id,
      expectedVersion: item.version,
      issue: {
        provider: "github",
        repository: "acme/app",
        id: issueId,
        url: `https://github.com/acme/app/issues/${issueId}`,
      },
    });
    const pr = "https://github.com/acme/app/pull/1";
    const scoped = yield* service.mutate({
      type: "delivery_scope",
      commandId: command(`${suffix}-scope`),
      id: item.id,
      expectedVersion: linked.item.version,
      requiredPullRequests: [pr],
      changedServices: [],
    });
    const confirmed = yield* service.mutate({
      type: "confirm_scope",
      commandId: command(`${suffix}-confirm`),
      id: item.id,
      expectedVersion: scoped.item.version,
      scopeRevision: scoped.item.delivery!.scope.revision,
    });
    const closed = yield* service.recordDelivery(item.id, confirmed.item.version, {
      ...confirmed.item.delivery!,
      syncedRevision: confirmed.item.delivery!.scope.revision,
      externalStateCategory: "done",
      evidence: {
        ...confirmed.item.delivery!.evidence,
        pullRequests: [{ url: pr, merged: true }],
      },
    });
    return { item, pr, closed };
  });

it.effect(
  "closes delivery work items as done without faking acceptance and rolls back anomalies",
  () => {
    const test = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const { item, pr, closed } = yield* autoCloseDeliveryItem(service, "auto-close");
      assert.equal(closed.status, "done");
      assert.equal(closed.acceptedAt, null);

      const anomaly = yield* service.recordDelivery(item.id, closed.version, {
        ...closed.delivery!,
        evidence: {
          ...closed.delivery!.evidence,
          anomaly: "Deployment rolled back",
        },
      });
      assert.equal(anomaly.status, "in_progress");
      assert.equal(anomaly.acceptedAt, null);

      const recovered = yield* service.recordDelivery(item.id, anomaly.version, {
        ...anomaly.delivery!,
        evidence: { ...anomaly.delivery!.evidence, anomaly: null },
      });
      assert.equal(recovered.status, "done");

      const reopened = yield* service.recordDelivery(item.id, recovered.version, {
        ...recovered.delivery!,
        syncedRevision: undefined,
        externalStateCategory: "todo",
        scope: { ...recovered.delivery!.scope, confirmedRevision: null },
        evidence: {
          ...recovered.delivery!.evidence,
          pullRequests: [{ url: pr, merged: false }],
        },
      });
      assert.equal(reopened.status, "in_progress");
      assert.equal(reopened.acceptedAt, null);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "rolls back automatically closed items on delivery commands and allows a later start",
  () => {
    const test = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const sql = yield* SqlClient.SqlClient;

      const scoped = yield* autoCloseDeliveryItem(service, "cmd-scope", "2");
      const afterScope = yield* service.mutate({
        type: "delivery_scope",
        commandId: command("cmd-scope-change"),
        id: scoped.item.id,
        expectedVersion: scoped.closed.version,
        requiredPullRequests: ["https://github.com/acme/app/pull/2"],
        changedServices: [],
      });
      assert.equal(afterScope.item.status, "in_progress");
      const startedAfterScope = yield* service.mutate({
        type: "start",
        commandId: command("cmd-scope-start"),
        id: scoped.item.id,
        specRevision: afterScope.item.specRevision,
        participants: [{ ...participant }],
      });
      assert.equal(startedAfterScope.item.executions.length, 1);

      const exception = yield* autoCloseDeliveryItem(service, "cmd-exception", "3");
      const afterException = yield* service.mutate({
        type: "delivery_exception",
        commandId: command("cmd-exception-report"),
        id: exception.item.id,
        expectedVersion: exception.closed.version,
        reason: "Deployment rolled back",
      });
      assert.equal(afterException.item.status, "in_progress");
      assert.ok(afterException.item.delivery?.evidence.anomaly);
      const startedAfterException = yield* service.mutate({
        type: "start",
        commandId: command("cmd-exception-start"),
        id: exception.item.id,
        specRevision: afterException.item.specRevision,
        participants: [{ ...participant }],
      });
      assert.equal(startedAfterException.item.executions.length, 1);

      const reopen = yield* autoCloseDeliveryItem(service, "cmd-reopen", "4");
      const encodeItem = Schema.encodeEffect(Schema.fromJsonString(WorkItem));
      const seeded: WorkItem = {
        ...reopen.closed,
        version: reopen.closed.version + 1,
        delivery: {
          ...reopen.closed.delivery!,
          evidence: {
            ...reopen.closed.delivery!.evidence,
            anomaly: "The external issue was reopened.",
          },
        },
      };
      yield* sql`UPDATE work_items SET item_json = ${yield* encodeItem(seeded)} WHERE id = ${seeded.id}`;
      const afterReopen = yield* service.mutate({
        type: "reopen_delivery",
        commandId: command("cmd-reopen-delivery"),
        id: seeded.id,
        expectedVersion: seeded.version,
        state: "open",
      });
      assert.equal(afterReopen.item.status, "in_progress");
      const startedAfterReopen = yield* service.mutate({
        type: "start",
        commandId: command("cmd-reopen-start"),
        id: seeded.id,
        specRevision: afterReopen.item.specRevision,
        participants: [{ ...participant }],
      });
      assert.equal(startedAfterReopen.item.executions.length, 1);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

const encodeWorkItemForTest = Schema.encodeEffect(Schema.fromJsonString(WorkItem));

const createMeituanDelivery = (
  service: WorkItems.WorkItemService["Service"],
  suffix: string,
  options: {
    readonly sources?: WorkItem["sources"];
    readonly merged?: boolean;
    readonly issueId?: string;
    readonly planIds?: ReadonlyArray<string>;
  } = {},
) =>
  Effect.gen(function* () {
    const created = yield* service.mutate({
      type: "create",
      commandId: command(`${suffix}-create`),
      projectId,
      title: "Deliver Meituan requirement",
      description: "Ship it",
      constraints: [],
      acceptanceCriteria: [],
      priority: "P1",
      sources: options.sources ?? [],
    });
    const issueId = options.issueId ?? "1";
    const linked = yield* service.mutate({
      type: "link_issue",
      commandId: command(`${suffix}-link`),
      id: created.item.id,
      expectedVersion: created.item.version,
      issue: {
        provider: "meituan",
        repository: "123",
        id: issueId,
        url: `https://mep.sankuai.com/app/ones/space/123/workItem/requirement/detail/${issueId}`,
      },
    });
    const pr = "https://github.com/acme/app/pull/1";
    const scoped = yield* service.mutate({
      type: "delivery_scope",
      commandId: command(`${suffix}-scope`),
      id: created.item.id,
      expectedVersion: linked.item.version,
      requiredPullRequests: [pr],
      changedServices: [{ appkey: "acme.api", target: "prod", revision: pr }],
    });
    const confirmed = yield* service.mutate({
      type: "confirm_scope",
      commandId: command(`${suffix}-confirm`),
      id: created.item.id,
      expectedVersion: scoped.item.version,
      scopeRevision: scoped.item.delivery!.scope.revision,
    });
    const delivered = yield* service.recordDelivery(created.item.id, confirmed.item.version, {
      ...confirmed.item.delivery!,
      evidence: {
        ...confirmed.item.delivery!.evidence,
        pullRequests: [{ url: pr, merged: options.merged ?? true }],
        planIds: [...(options.planIds ?? [])],
      },
    });
    return { item: delivered, pr, revision: delivered.delivery!.scope.revision };
  });

const createGithubDelivery = (
  service: WorkItems.WorkItemService["Service"],
  suffix: string,
  issueId = "1",
) =>
  Effect.gen(function* () {
    const created = yield* create(service, suffix);
    const linked = yield* service.mutate({
      type: "link_issue",
      commandId: command(`${suffix}-link`),
      id: created.item.id,
      expectedVersion: created.item.version,
      issue: {
        provider: "github",
        repository: "acme/app",
        id: issueId,
        url: `https://github.com/acme/app/issues/${issueId}`,
      },
    });
    const pr = "https://github.com/acme/app/pull/1";
    const scoped = yield* service.mutate({
      type: "delivery_scope",
      commandId: command(`${suffix}-scope`),
      id: created.item.id,
      expectedVersion: linked.item.version,
      requiredPullRequests: [pr],
      changedServices: [],
    });
    const confirmed = yield* service.mutate({
      type: "confirm_scope",
      commandId: command(`${suffix}-confirm`),
      id: created.item.id,
      expectedVersion: scoped.item.version,
      scopeRevision: scoped.item.delivery!.scope.revision,
    });
    const delivered = yield* service.recordDelivery(created.item.id, confirmed.item.version, {
      ...confirmed.item.delivery!,
      evidence: {
        ...confirmed.item.delivery!.evidence,
        pullRequests: [{ url: pr, merged: true }],
      },
    });
    return { item: delivered, pr, revision: delivered.delivery!.scope.revision };
  });

it.effect("validates skip_release and requires the owner client", () => {
  const test = setup(
    undefined,
    undefined,
    ServerSettings.layerTest({ meituanIntegrationEnabled: true }),
  );
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const expectRejected = (
      effect: Effect.Effect<unknown, { readonly message: string; readonly code: string }>,
      message: string,
      code = "invalid_state",
    ) =>
      Effect.gen(function* () {
        const result = yield* Effect.result(effect);
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert.equal(result.failure.message, message);
          assert.equal(result.failure.code, code);
        }
      });

    const github = yield* createGithubDelivery(service, "skip-github", "1");
    yield* expectRejected(
      service.mutate({
        type: "skip_release",
        commandId: command("skip-github-cmd"),
        id: github.item.id,
        expectedVersion: github.item.version,
        scopeRevision: github.revision,
      }),
      "Skipping release is only available for ONES deliveries.",
    );

    const created = yield* create(service, "skip-unconfirmed");
    const unconfirmedLinked = yield* service.mutate({
      type: "link_issue",
      commandId: command("skip-unconfirmed-link"),
      id: created.item.id,
      expectedVersion: created.item.version,
      issue: {
        provider: "meituan",
        repository: "123",
        id: "2",
        url: "https://mep.sankuai.com/app/ones/space/123/workItem/requirement/detail/2",
      },
    });
    const unconfirmedScoped = yield* service.mutate({
      type: "delivery_scope",
      commandId: command("skip-unconfirmed-scope"),
      id: created.item.id,
      expectedVersion: unconfirmedLinked.item.version,
      requiredPullRequests: ["https://github.com/acme/app/pull/1"],
      changedServices: [
        {
          appkey: "acme.api",
          target: "prod",
          revision: "https://github.com/acme/app/pull/1",
        },
      ],
    });
    yield* expectRejected(
      service.mutate({
        type: "skip_release",
        commandId: command("skip-unconfirmed-cmd"),
        id: created.item.id,
        expectedVersion: unconfirmedScoped.item.version,
        scopeRevision: unconfirmedScoped.item.delivery!.scope.revision,
      }),
      "Confirm the current delivery scope first.",
    );

    const unmerged = yield* createMeituanDelivery(service, "skip-unmerged", {
      issueId: "3",
      merged: false,
    });
    yield* expectRejected(
      service.mutate({
        type: "skip_release",
        commandId: command("skip-unmerged-cmd"),
        id: unmerged.item.id,
        expectedVersion: unmerged.item.version,
        scopeRevision: unmerged.revision,
      }),
      "Wait for every required pull request to merge before skipping release.",
    );

    const merged = yield* createMeituanDelivery(service, "skip-merged", { issueId: "4" });
    yield* expectRejected(
      service.mutate({
        type: "skip_release",
        commandId: command("skip-wrong-scope-cmd"),
        id: merged.item.id,
        expectedVersion: merged.item.version,
        scopeRevision: merged.revision + 1,
      }),
      "Skip release for the current delivery scope.",
    );
    yield* expectRejected(
      service.mutate(
        {
          type: "skip_release",
          commandId: command("skip-agent-cmd"),
          id: merged.item.id,
          expectedVersion: merged.item.version,
          scopeRevision: merged.revision,
        },
        ThreadId.make("agent-thread"),
      ),
      "This action requires the task owner's client.",
      "invalid_request",
    );

    const anomalous = yield* service.recordDelivery(merged.item.id, merged.item.version, {
      ...merged.item.delivery!,
      evidence: { ...merged.item.delivery!.evidence, anomaly: "Deployment rolled back" },
    });
    yield* expectRejected(
      service.mutate({
        type: "skip_release",
        commandId: command("skip-anomaly-cmd"),
        id: merged.item.id,
        expectedVersion: anomalous.version,
        scopeRevision: merged.revision,
      }),
      "Resolve the delivery exception first.",
    );

    const anomalousClean = yield* service.recordDelivery(merged.item.id, anomalous.version, {
      ...anomalous.delivery!,
      evidence: { ...anomalous.delivery!.evidence, anomaly: null },
    });
    const skipped = yield* service.mutate({
      type: "skip_release",
      commandId: command("skip-valid-cmd"),
      id: merged.item.id,
      expectedVersion: anomalousClean.version,
      scopeRevision: merged.revision,
    });
    assert.equal(skipped.item.delivery?.releaseSkippedRevision, merged.revision);
    assert.isNull(skipped.item.delivery?.syncError ?? null);
    assert.equal(skipped.item.status, "todo");
    yield* expectRejected(
      service.mutate({
        type: "skip_release",
        commandId: command("skip-repeat-cmd"),
        id: merged.item.id,
        expectedVersion: skipped.item.version,
        scopeRevision: merged.revision,
      }),
      "Release was already skipped for this delivery.",
    );
    yield* expectRejected(
      service.mutate({
        type: "start",
        commandId: command("skip-start-cmd"),
        id: merged.item.id,
        specRevision: skipped.item.specRevision,
        deliveryRevision: merged.revision,
        participants: [{ ...participant }],
      }),
      "Release was skipped for this delivery.",
    );
    const scopedAgain = yield* service.mutate({
      type: "delivery_scope",
      commandId: command("skip-rescope-cmd"),
      id: merged.item.id,
      expectedVersion: skipped.item.version,
      requiredPullRequests: [merged.pr],
      changedServices: [{ appkey: "acme.api", target: "prod", revision: merged.pr }],
    });
    assert.isUndefined(scopedAgain.item.delivery?.releaseSkippedRevision);
    assert.equal(scopedAgain.item.delivery?.scope.revision, merged.revision + 1);

    const done = yield* createMeituanDelivery(service, "skip-done", { issueId: "5" });
    const closed = yield* service.recordDelivery(done.item.id, done.item.version, {
      ...done.item.delivery!,
      syncedRevision: done.revision,
      externalStateCategory: "done",
    });
    assert.equal(closed.status, "done");
    yield* expectRejected(
      service.mutate({
        type: "skip_release",
        commandId: command("skip-done-cmd"),
        id: done.item.id,
        expectedVersion: closed.version,
        scopeRevision: done.revision,
      }),
      "This task is already complete.",
    );
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect.each([
  {
    label: "meituanIntegrationEnabled=false",
    overrides: { meituanIntegrationEnabled: false },
  },
  {
    label: "meituanRequirementsEnabled=false",
    overrides: { meituanIntegrationEnabled: true, meituanRequirementsEnabled: false },
  },
] as const)(
  "rejects skip_release when the Meituan requirements integration is disabled ($label)",
  ({ label, overrides }) => {
    const test = setup(undefined, undefined, ServerSettings.layerTest(overrides));
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const merged = yield* createMeituanDelivery(service, `skip-disabled-${label}`, {
        issueId: "9",
      });
      const result = yield* Effect.result(
        service.mutate({
          type: "skip_release",
          commandId: command(`skip-disabled-cmd-${label}`),
          id: merged.item.id,
          expectedVersion: merged.item.version,
          scopeRevision: merged.revision,
        }),
      );
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.equal(result.failure.code, "invalid_state");
        assert.equal(result.failure.message, "Enable the Meituan requirements integration first.");
      }
      const current = yield* service.get(merged.item.id);
      assert.isUndefined(current.delivery?.releaseSkippedRevision);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "skip_release stops active MCM runs, cancels queued launches, and reports delivery summaries",
  () => {
    const test = setup(
      undefined,
      undefined,
      ServerSettings.layerTest({ meituanIntegrationEnabled: true }),
    );
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const sql = yield* SqlClient.SqlClient;
      const merged = yield* createMeituanDelivery(service, "skip-active", { issueId: "1" });
      yield* service.mutate({
        type: "start",
        commandId: command("skip-active-start"),
        id: merged.item.id,
        specRevision: merged.item.specRevision,
        deliveryRevision: merged.revision,
        participants: [{ ...participant, assignment: "Create MCM plan" }],
      });
      yield* service.drain();
      const execution = (yield* service.get(merged.item.id)).executions[0]!;
      const before = (yield* service.list({ projectId, id: merged.item.id })).items[0]!
        .deliverySummary;
      assert.equal(before?.progress, "awaiting_plan");
      assert.equal(before?.activeMcmThreadId, execution.threadId);
      assert.isUndefined(before?.releaseSkipped);

      const current = yield* service.get(merged.item.id);
      const skipped = yield* service.mutate({
        type: "skip_release",
        commandId: command("skip-active-cmd"),
        id: merged.item.id,
        expectedVersion: current.version,
        scopeRevision: merged.revision,
      });
      assert.equal(skipped.item.executions[0]?.status, "stopping");
      assert.isTrue(skipped.item.executions[0]?.stopRequested);
      assert.equal(skipped.item.status, "in_progress");
      const afterSkip = (yield* service.list({ projectId, id: merged.item.id })).items[0]!
        .deliverySummary;
      assert.equal(afterSkip?.progress, "delivery_complete");
      assert.equal(afterSkip?.releaseSkipped, true);
      assert.equal(afterSkip?.synced, false);

      yield* service.drain();
      assert.ok(test.stopped.includes(execution.threadId));
      const drained = yield* service.get(merged.item.id);
      assert.equal(drained.executions[0]?.status, "cancelled");
      assert.equal(
        (yield* sql<{
          found: number;
        }>`SELECT 1 AS found FROM work_item_outbox WHERE execution_id = ${execution.id}`).length,
        0,
      );
      const afterDrain = (yield* service.list({ projectId, id: merged.item.id })).items[0]!
        .deliverySummary;
      assert.isUndefined(afterDrain?.activeMcmThreadId);

      const launchedBeforeQueued = test.launched.length;
      const queued = yield* createMeituanDelivery(service, "skip-queued", { issueId: "2" });
      const marked = yield* service.mutate({
        type: "skip_release",
        commandId: command("skip-queued-cmd"),
        id: queued.item.id,
        expectedVersion: queued.item.version,
        scopeRevision: queued.revision,
      });
      const executionId = WorkItemExecutionId.make("queued-mcm");
      const seeded: WorkItem = {
        ...marked.item,
        version: marked.item.version + 1,
        executions: [
          {
            id: executionId,
            workItemId: queued.item.id,
            threadId: ThreadId.make("queued-mcm-thread"),
            runId: null,
            assignment: "Create MCM plan",
            prompt: "Create MCM plan",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            specRevision: marked.item.specRevision,
            deliveryRevision: queued.revision,
            specSnapshot: {
              description: marked.item.description,
              constraints: marked.item.constraints,
              acceptanceCriteria: marked.item.acceptanceCriteria,
            },
            status: "queued",
            summary: "",
            artifacts: [],
            submitted: false,
            stopRequested: false,
            error: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      };
      yield* sql`UPDATE work_items SET item_json = ${yield* encodeWorkItemForTest(seeded)}, active_count = 1 WHERE id = ${queued.item.id}`;
      yield* sql`INSERT INTO work_item_outbox (execution_id, work_item_id, effect_type, command_id) VALUES (${executionId}, ${queued.item.id}, 'launch', 'work-item:queued-mcm:launch')`;
      yield* service.drain();
      const queuedAfter = yield* service.get(queued.item.id);
      assert.equal(queuedAfter.executions[0]?.status, "cancelled");
      assert.equal(queuedAfter.executions[0]?.error, "Release was skipped for this delivery.");
      assert.equal(test.launched.length, launchedBeforeQueued);
      assert.equal(
        (yield* sql<{
          found: number;
        }>`SELECT 1 AS found FROM work_item_outbox WHERE execution_id = ${executionId}`).length,
        0,
      );
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

const meituanAutomationSetup = () => {
  const test = setup(
    undefined,
    undefined,
    ServerSettings.layerTest({ meituanIntegrationEnabled: true }),
    [proposalProvider],
  );
  return {
    test,
    layer: DeliveryAutomation.layer.pipe(
      Layer.provide(test.dependencies),
      Layer.provide(
        Layer.succeed(Issues.IssueService, {} as unknown as Issues.IssueService["Service"]),
      ),
      Layer.provideMerge(test.layer),
    ),
  };
};

it.effect("creates MCM plans explicitly and reuses active and completed sessions", () => {
  const { test, layer } = meituanAutomationSetup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const automation = yield* DeliveryAutomation.DeliveryAutomationService;
    const sourceId = ThreadId.make("mcm-source");
    test.projections.set(sourceId, projection(sourceId));
    const merged = yield* createMeituanDelivery(service, "mcm-create", {
      issueId: "1",
      sources: [{ threadId: sourceId, title: "Source" }],
    });
    const withError = yield* service.recordDelivery(merged.item.id, merged.item.version, {
      ...merged.item.delivery!,
      syncError: "Could not synchronize delivery: MCM plan missing.",
    });

    const first = yield* automation.createMcmPlan({ id: merged.item.id });
    assert.isFalse(first.reused);
    assert.equal(first.item.delivery?.syncError, null);
    assert.equal(first.item.executions.length, 1);
    const execution = first.item.executions[0]!;
    assert.equal(execution.deliveryRevision, merged.revision);
    assert.isTrue(execution.assignment.includes("Use the mcm-cli skill"));
    assert.isTrue(execution.assignment.includes(merged.item.delivery!.issue.url));
    assert.isTrue(execution.assignment.includes(merged.item.id));
    assert.equal(execution.interactionMode, "default");
    assert.deepEqual(execution.workspaceStrategy, { type: "root" });

    const reusedActive = yield* automation.createMcmPlan({ id: merged.item.id });
    assert.isTrue(reusedActive.reused);
    assert.equal(reusedActive.threadId, execution.threadId);
    assert.equal(reusedActive.item.executions.length, 1);

    yield* service.drain();
    test.projections.set(execution.threadId, projection(execution.threadId));
    const current = yield* service.get(merged.item.id);
    const completed: WorkItem = {
      ...current,
      version: current.version + 1,
      executions: current.executions.map((entry) =>
        entry.id === execution.id ? { ...entry, status: "completed" as const } : entry,
      ),
    };
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE work_items SET item_json = ${yield* encodeWorkItemForTest(completed)} WHERE id = ${completed.id}`;
    const reusedCompleted = yield* automation.createMcmPlan({ id: merged.item.id });
    assert.isTrue(reusedCompleted.reused);
    assert.equal(reusedCompleted.threadId, execution.threadId);
    assert.equal(reusedCompleted.item.executions.length, 1);
    assert.equal(
      withError.delivery?.syncError,
      "Could not synchronize delivery: MCM plan missing.",
    );
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.effect("retries MCM plans after failed, cancelled, or deleted-thread sessions", () => {
  const { test, layer } = meituanAutomationSetup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const automation = yield* DeliveryAutomation.DeliveryAutomationService;
    const sql = yield* SqlClient.SqlClient;
    const merged = yield* createMeituanDelivery(service, "mcm-retry", {
      issueId: "1",
      planIds: ["123"],
    });
    const first = yield* automation.createMcmPlan({ id: merged.item.id });
    const firstExecution = first.item.executions[0]!;
    yield* service.drain();

    const setLatestStatus = (status: "failed" | "cancelled" | "completed") =>
      Effect.gen(function* () {
        const current = yield* service.get(merged.item.id);
        const latest = current.executions.at(-1)!;
        const next: WorkItem = {
          ...current,
          version: current.version + 1,
          executions: current.executions.map((entry) =>
            entry.id === latest.id ? { ...entry, status } : entry,
          ),
        };
        yield* sql`UPDATE work_items SET item_json = ${yield* encodeWorkItemForTest(next)} WHERE id = ${next.id}`;
        return { latest, next };
      });

    const { latest: failed } = yield* setLatestStatus("failed");
    const retried = yield* automation.createMcmPlan({ id: merged.item.id });
    assert.isFalse(retried.reused);
    assert.equal(retried.item.executions.length, 2);
    assert.equal(retried.item.executions.at(-1)?.deliveryRevision, merged.revision);
    const action = yield* sql<{
      payload_json: string;
    }>`SELECT payload_json FROM work_item_delivery_actions WHERE work_item_id = ${merged.item.id} AND scope_revision = ${merged.revision} AND kind = 'create_mcm'`;
    assert.equal(action.length, 1);
    assert.equal(
      JSON.parse(action[0]!.payload_json).commandId,
      `delivery:mcm:${merged.item.id}:${merged.revision}:retry:${failed.id}`,
    );
    yield* service.drain();

    const { latest: cancelled } = yield* setLatestStatus("cancelled");
    const retriedAgain = yield* automation.createMcmPlan({ id: merged.item.id });
    assert.isFalse(retriedAgain.reused);
    assert.equal(retriedAgain.item.executions.length, 3);
    const secondAction = yield* sql<{
      payload_json: string;
    }>`SELECT payload_json FROM work_item_delivery_actions WHERE work_item_id = ${merged.item.id} AND scope_revision = ${merged.revision} AND kind = 'create_mcm'`;
    assert.equal(secondAction.length, 1);
    assert.equal(
      JSON.parse(secondAction[0]!.payload_json).commandId,
      `delivery:mcm:${merged.item.id}:${merged.revision}:retry:${cancelled.id}`,
    );
    yield* service.drain();

    const { latest: completed } = yield* setLatestStatus("completed");
    test.projections.delete(completed.threadId);
    const retriedDeleted = yield* automation.createMcmPlan({ id: merged.item.id });
    assert.isFalse(retriedDeleted.reused);
    assert.equal(retriedDeleted.item.executions.length, 4);
    assert.equal(
      JSON.parse(
        (yield* sql<{
          payload_json: string;
        }>`SELECT payload_json FROM work_item_delivery_actions WHERE work_item_id = ${merged.item.id} AND scope_revision = ${merged.revision} AND kind = 'create_mcm'`)[0]!
          .payload_json,
      ).commandId,
      `delivery:mcm:${merged.item.id}:${merged.revision}:retry:${completed.id}`,
    );
    assert.equal(retriedDeleted.threadId, retriedDeleted.item.executions.at(-1)?.threadId);
    assert.notEqual(retriedDeleted.threadId, firstExecution.threadId);
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.effect(
  "uses the fallback bot model when no live source thread exists and replays interrupted actions",
  () => {
    const { layer } = meituanAutomationSetup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const automation = yield* DeliveryAutomation.DeliveryAutomationService;
      const sql = yield* SqlClient.SqlClient;
      const merged = yield* createMeituanDelivery(service, "mcm-fallback", { issueId: "1" });
      const created = yield* automation.createMcmPlan({ id: merged.item.id });
      assert.isFalse(created.reused);
      const execution = created.item.executions[0]!;
      assert.equal(execution.modelSelection.instanceId, modelSelection.instanceId);
      assert.equal(execution.modelSelection.model, modelSelection.model);
      assert.equal(execution.runtimeMode, "approval-required");
      assert.deepEqual(execution.workspaceStrategy, { type: "root" });

      const replayTarget = yield* createMeituanDelivery(service, "mcm-replay", { issueId: "2" });
      const saved = {
        type: "start",
        commandId: `delivery:mcm:${replayTarget.item.id}:${replayTarget.revision}`,
        id: replayTarget.item.id,
        specRevision: replayTarget.item.specRevision,
        deliveryRevision: replayTarget.revision,
        participants: [
          {
            assignment: "Replay the saved MCM assignment",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
          },
        ],
      };
      yield* sql`INSERT INTO work_item_delivery_actions (work_item_id, scope_revision, kind, payload_json) VALUES (${replayTarget.item.id}, ${replayTarget.revision}, 'create_mcm', ${JSON.stringify(saved)})`;
      const replayed = yield* automation.createMcmPlan({ id: replayTarget.item.id });
      assert.isFalse(replayed.reused);
      assert.equal(replayed.item.executions.length, 1);
      assert.equal(replayed.item.executions[0]?.assignment, "Replay the saved MCM assignment");
      const row = yield* sql<{
        payload_json: string;
      }>`SELECT payload_json FROM work_item_delivery_actions WHERE work_item_id = ${replayTarget.item.id} AND scope_revision = ${replayTarget.revision} AND kind = 'create_mcm'`;
      assert.equal(JSON.parse(row[0]!.payload_json).commandId, saved.commandId);
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.effect("replays an interrupted MCM plan action at the current spec revision", () => {
  const { layer } = meituanAutomationSetup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const automation = yield* DeliveryAutomation.DeliveryAutomationService;
    const sql = yield* SqlClient.SqlClient;
    const merged = yield* createMeituanDelivery(service, "mcm-spec-drift", { issueId: "2" });
    const saved = {
      type: "start",
      commandId: `delivery:mcm:${merged.item.id}:${merged.revision}`,
      id: merged.item.id,
      specRevision: merged.item.specRevision,
      deliveryRevision: merged.revision,
      participants: [
        {
          assignment: "Replay at the current spec revision",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
        },
      ],
    };
    yield* sql`INSERT INTO work_item_delivery_actions (work_item_id, scope_revision, kind, payload_json) VALUES (${merged.item.id}, ${merged.revision}, 'create_mcm', ${JSON.stringify(saved)})`;
    const current = yield* service.get(merged.item.id);
    const updated = yield* service.mutate({
      type: "update",
      commandId: command("mcm-spec-drift-update"),
      id: current.id,
      expectedVersion: current.version,
      title: current.title,
      description: "Revised requirements",
      constraints: current.constraints,
      acceptanceCriteria: current.acceptanceCriteria,
      priority: current.priority,
      sources: current.sources,
    });
    assert.equal(updated.item.specRevision, saved.specRevision + 1);

    const replayed = yield* automation.createMcmPlan({ id: merged.item.id });
    assert.isFalse(replayed.reused);
    assert.equal(replayed.item.executions.length, 1);
    assert.equal(replayed.item.executions[0]?.specRevision, updated.item.specRevision);
    assert.equal(replayed.item.executions[0]?.assignment, "Replay at the current spec revision");
    const row = yield* sql<{
      payload_json: string;
    }>`SELECT payload_json FROM work_item_delivery_actions WHERE work_item_id = ${merged.item.id} AND scope_revision = ${merged.revision} AND kind = 'create_mcm'`;
    assert.equal(JSON.parse(row[0]!.payload_json).specRevision, updated.item.specRevision);
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.effect("rejects creating MCM plans outside eligible Meituan delivery states", () => {
  const { layer } = meituanAutomationSetup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const automation = yield* DeliveryAutomation.DeliveryAutomationService;
    const expectRejected = (id: WorkItem["id"], message: string, code = "invalid_state") =>
      Effect.gen(function* () {
        const result = yield* Effect.result(automation.createMcmPlan({ id }));
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert.equal(result.failure.message, message);
          assert.equal(result.failure.code, code);
        }
      });

    const unmerged = yield* createMeituanDelivery(service, "mcm-unmerged", {
      issueId: "1",
      merged: false,
    });
    yield* expectRejected(
      unmerged.item.id,
      "Wait for every required pull request to merge before creating an MCM plan.",
    );

    const github = yield* createGithubDelivery(service, "mcm-github", "2");
    yield* expectRejected(
      github.item.id,
      "Creating an MCM plan is only available for ONES deliveries.",
    );

    const skipped = yield* createMeituanDelivery(service, "mcm-skipped", { issueId: "3" });
    const skippedItem = yield* service.mutate({
      type: "skip_release",
      commandId: command("mcm-skipped-cmd"),
      id: skipped.item.id,
      expectedVersion: skipped.item.version,
      scopeRevision: skipped.revision,
    });
    yield* expectRejected(skippedItem.item.id, "This delivery is already complete.");

    const done = yield* createMeituanDelivery(service, "mcm-done", { issueId: "4" });
    yield* service.recordDelivery(done.item.id, done.item.version, {
      ...done.item.delivery!,
      syncedRevision: done.revision,
      externalStateCategory: "done",
    });
    yield* expectRejected(done.item.id, "This task is already complete.");

    const verifying = yield* createMeituanDelivery(service, "mcm-verifying", { issueId: "5" });
    yield* service.beginVerification(verificationInput(verifying.item, "before-mcm"));
    yield* expectRejected(
      verifying.item.id,
      "Stop verification and wait for cleanup before changing this task.",
    );
    const current = yield* service.get(verifying.item.id);
    const skippedDuringVerification = yield* Effect.flip(
      service.mutate({
        type: "skip_release",
        commandId: command("skip-while-verifying"),
        id: current.id,
        expectedVersion: current.version,
        scopeRevision: verifying.revision,
      }),
    );
    assert.equal(skippedDuringVerification.code, "invalid_state");
    const sql = yield* SqlClient.SqlClient;
    assert.isEmpty(
      yield* sql`SELECT 1 FROM work_item_delivery_actions WHERE work_item_id = ${current.id} AND kind = 'create_mcm'`,
    );

    const missing = yield* Effect.result(
      automation.createMcmPlan({ id: WorkItemId.make("missing-item") }),
    );
    assert.equal(missing._tag, "Failure");
    if (missing._tag === "Failure") assert.equal(missing.failure.code, "not_found");
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.effect(
  "createMcmPlan starts a new session when stale plans appeared after the completed run",
  () => {
    const { test, layer } = meituanAutomationSetup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const automation = yield* DeliveryAutomation.DeliveryAutomationService;
      const sourceId = ThreadId.make("mcm-stale-source");
      test.projections.set(sourceId, projection(sourceId));
      const merged = yield* createMeituanDelivery(service, "mcm-stale", {
        issueId: "1",
        sources: [{ threadId: sourceId, title: "Source" }],
      });
      const first = yield* automation.createMcmPlan({ id: merged.item.id });
      assert.isFalse(first.reused);
      const firstExecution = first.item.executions[0]!;
      yield* service.drain();
      test.projections.set(firstExecution.threadId, projection(firstExecution.threadId));
      const current = yield* service.get(merged.item.id);
      const completed: WorkItem = {
        ...current,
        version: current.version + 1,
        executions: current.executions.map((entry) =>
          entry.id === firstExecution.id ? { ...entry, status: "completed" as const } : entry,
        ),
      };
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE work_items SET item_json = ${yield* encodeWorkItemForTest(completed)} WHERE id = ${completed.id}`;
      const withStale = yield* service.recordDelivery(merged.item.id, completed.version, {
        ...completed.delivery!,
        evidence: {
          ...completed.delivery!.evidence,
          stalePlans: [
            {
              planId: "1139273",
              reason: "not_found",
              detectedAt: "9999-12-31T00:00:00.000Z",
            },
          ],
        },
      });
      const second = yield* automation.createMcmPlan({ id: merged.item.id });
      assert.isFalse(second.reused);
      assert.equal(second.item.executions.length, 2);
      assert.notEqual(second.threadId, firstExecution.threadId);
      const secondExecution = second.item.executions.at(-1)!;
      assert.isTrue(secondExecution.assignment.includes("Stale MCM plans"));
      assert.isTrue(secondExecution.assignment.includes("#1139273"));
      assert.equal(withStale.delivery?.evidence.stalePlans?.length, 1);
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.effect(
  "release_plans unbinds, rebinds, and dismisses stale plans while clearing sync errors",
  () => {
    const { layer } = meituanAutomationSetup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const merged = yield* createMeituanDelivery(service, "release-plans", {
        issueId: "1",
        planIds: ["111", "222"],
      });
      const withState = yield* service.recordDelivery(merged.item.id, merged.item.version, {
        ...merged.item.delivery!,
        syncError: "Could not verify deployment of PR #1: commit abcdef1 reverted it.",
        evidence: {
          ...merged.item.delivery!.evidence,
          releases: [
            {
              appkey: "acme.api",
              target: "prod",
              revision: merged.pr,
              planId: "111",
              completed: true,
            },
            {
              appkey: "acme.api",
              target: "prod",
              revision: merged.pr,
              planId: "222",
              completed: true,
            },
          ],
          stalePlans: [
            { planId: "333", reason: "not_found", detectedAt: "2026-11-09T01:00:00.000Z" },
            { planId: "444", reason: "cancelled", detectedAt: "2026-11-09T01:00:00.000Z" },
          ],
        },
      });

      const unbound = yield* service.mutate({
        type: "release_plans",
        commandId: command("release-plans-unbind"),
        id: merged.item.id,
        expectedVersion: withState.version,
        planIds: ["111"],
        dismissStalePlanIds: ["333"],
      });
      assert.deepEqual(unbound.item.delivery?.evidence.planIds, ["111"]);
      assert.equal(unbound.item.delivery?.syncError, null);
      assert.deepEqual(
        unbound.item.delivery?.evidence.releases.map((release) => release.planId),
        ["111"],
      );
      const unboundStale = unbound.item.delivery?.evidence.stalePlans ?? [];
      assert.deepEqual(
        unboundStale.map((entry) => [entry.planId, entry.reason]),
        [
          ["444", "cancelled"],
          ["222", "unbound"],
        ],
      );
      const unboundEntry = unboundStale.find((entry) => entry.planId === "222");
      assert.notEqual(unboundEntry?.detectedAt, "2026-11-09T01:00:00.000Z");

      const rebound = yield* service.mutate({
        type: "release_plans",
        commandId: command("release-plans-rebind"),
        id: merged.item.id,
        expectedVersion: unbound.item.version,
        planIds: [" 111 ", "222", "111"],
      });
      assert.deepEqual(rebound.item.delivery?.evidence.planIds, ["111", "222"]);
      assert.deepEqual(
        (rebound.item.delivery?.evidence.stalePlans ?? []).map((entry) => entry.planId),
        ["444"],
      );

      const dismissed = yield* service.mutate({
        type: "release_plans",
        commandId: command("release-plans-dismiss"),
        id: merged.item.id,
        expectedVersion: rebound.item.version,
        planIds: ["111", "222"],
        dismissStalePlanIds: ["444"],
      });
      assert.isUndefined(dismissed.item.delivery?.evidence.stalePlans);
      assert.equal(dismissed.item.delivery?.syncError, null);
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.effect(
  "delivery summaries derive superseded plan ids, verification source priority, and verified commit from releases",
  () => {
    const { layer } = meituanAutomationSetup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;

      const staleAndSuperseded = yield* createMeituanDelivery(service, "summary-stale", {
        issueId: "1",
      });
      yield* service.recordDelivery(staleAndSuperseded.item.id, staleAndSuperseded.item.version, {
        ...staleAndSuperseded.item.delivery!,
        evidence: {
          ...staleAndSuperseded.item.delivery!.evidence,
          releases: [
            {
              appkey: "acme.api",
              target: "prod",
              revision: staleAndSuperseded.pr,
              planId: "1139671",
              completed: true,
              verificationSource: "superseded_mcm",
              verifiedCommitSha: "abc1234",
            },
          ],
          stalePlans: [
            {
              planId: "1139273",
              reason: "not_found",
              detectedAt: "2026-11-09T01:00:00.000Z",
              supersededByPlanId: "1139671",
              verifiedCommitSha: "abc1234",
            },
          ],
        },
      });
      const staleSummary = (yield* service.list({ projectId, id: staleAndSuperseded.item.id }))
        .items[0]?.deliverySummary;
      assert.deepEqual(staleSummary?.supersededByPlanIds, ["1139671"]);
      assert.equal(staleSummary?.stalePlanCount, 1);
      assert.equal(staleSummary?.releaseVerificationSource, "superseded_mcm");
      assert.equal(staleSummary?.verifiedCommitSha, "abc1234");

      const piggybacked = yield* createMeituanDelivery(service, "summary-piggyback", {
        issueId: "2",
      });
      yield* service.recordDelivery(piggybacked.item.id, piggybacked.item.version, {
        ...piggybacked.item.delivery!,
        evidence: {
          ...piggybacked.item.delivery!.evidence,
          releases: [
            {
              appkey: "acme.api",
              target: "prod",
              revision: piggybacked.pr,
              planId: "1139671",
              completed: true,
              verificationSource: "superseded_mcm",
            },
          ],
        },
      });
      const piggybackedSummary = (yield* service.list({ projectId, id: piggybacked.item.id }))
        .items[0]?.deliverySummary;
      assert.deepEqual(piggybackedSummary?.supersededByPlanIds, ["1139671"]);
      assert.isUndefined(piggybackedSummary?.stalePlanCount);

      const created = yield* service.mutate({
        type: "create",
        commandId: command("summary-mixed-create"),
        projectId,
        title: "Deliver mixed services",
        description: "Ship it",
        constraints: [],
        acceptanceCriteria: [],
        priority: "P1",
        sources: [],
      });
      const linked = yield* service.mutate({
        type: "link_issue",
        commandId: command("summary-mixed-link"),
        id: created.item.id,
        expectedVersion: created.item.version,
        issue: {
          provider: "meituan",
          repository: "123",
          id: "3",
          url: "https://mep.sankuai.com/app/ones/space/123/workItem/requirement/detail/3",
        },
      });
      const pr = "https://github.com/acme/app/pull/1";
      const scoped = yield* service.mutate({
        type: "delivery_scope",
        commandId: command("summary-mixed-scope"),
        id: created.item.id,
        expectedVersion: linked.item.version,
        requiredPullRequests: [pr],
        changedServices: [
          { appkey: "acme.api", target: "prod", revision: pr },
          { appkey: "acme.web", target: "prod", revision: pr },
        ],
      });
      const confirmed = yield* service.mutate({
        type: "confirm_scope",
        commandId: command("summary-mixed-confirm"),
        id: created.item.id,
        expectedVersion: scoped.item.version,
        scopeRevision: scoped.item.delivery!.scope.revision,
      });
      yield* service.recordDelivery(created.item.id, confirmed.item.version, {
        ...confirmed.item.delivery!,
        evidence: {
          ...confirmed.item.delivery!.evidence,
          pullRequests: [{ url: pr, merged: true }],
          releases: [
            {
              appkey: "acme.api",
              target: "prod",
              revision: pr,
              planId: "111",
              completed: true,
              verificationSource: "direct_mcm",
            },
            {
              appkey: "acme.web",
              target: "prod",
              revision: pr,
              planId: "222",
              completed: true,
              verificationSource: "plus_live_commit",
              verifiedCommitSha: "def5678",
            },
          ],
        },
      });
      const mixedSummary = (yield* service.list({ projectId, id: created.item.id })).items[0]
        ?.deliverySummary;
      assert.equal(mixedSummary?.releaseVerificationSource, "plus_live_commit");
      assert.equal(mixedSummary?.verifiedCommitSha, "def5678");
      assert.isUndefined(mixedSummary?.supersededByPlanIds);
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.effect("PR-only deliveries ignore leftover prior releases when summarizing", () => {
  const { layer } = meituanAutomationSetup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const created = yield* service.mutate({
      type: "create",
      commandId: command("summary-pr-only-create"),
      projectId,
      title: "Deliver pull request only",
      description: "Ship it",
      constraints: [],
      acceptanceCriteria: [],
      priority: "P1",
      sources: [],
    });
    const linked = yield* service.mutate({
      type: "link_issue",
      commandId: command("summary-pr-only-link"),
      id: created.item.id,
      expectedVersion: created.item.version,
      issue: {
        provider: "meituan",
        repository: "123",
        id: "4",
        url: "https://mep.sankuai.com/app/ones/space/123/workItem/requirement/detail/4",
      },
    });
    const pr = "https://github.com/acme/app/pull/1";
    const scoped = yield* service.mutate({
      type: "delivery_scope",
      commandId: command("summary-pr-only-scope"),
      id: created.item.id,
      expectedVersion: linked.item.version,
      requiredPullRequests: [pr],
      changedServices: [],
    });
    const confirmed = yield* service.mutate({
      type: "confirm_scope",
      commandId: command("summary-pr-only-confirm"),
      id: created.item.id,
      expectedVersion: scoped.item.version,
      scopeRevision: scoped.item.delivery!.scope.revision,
    });
    yield* service.recordDelivery(created.item.id, confirmed.item.version, {
      ...confirmed.item.delivery!,
      evidence: {
        ...confirmed.item.delivery!.evidence,
        pullRequests: [{ url: pr, merged: true }],
        releases: [
          {
            appkey: "acme.api",
            target: "prod",
            revision: pr,
            planId: "1139671",
            completed: true,
            verificationSource: "superseded_mcm",
            verifiedCommitSha: "abc1234",
          },
        ],
        stalePlans: [
          {
            planId: "1139273",
            reason: "not_found",
            detectedAt: "2026-11-09T01:00:00.000Z",
            supersededByPlanId: "1139671",
            verifiedCommitSha: "abc1234",
          },
        ],
      },
    });
    const summary = (yield* service.list({ projectId, id: created.item.id })).items[0]
      ?.deliverySummary;
    assert.equal(summary?.changedServices, 0);
    assert.isUndefined(summary?.releaseVerificationSource);
    assert.isUndefined(summary?.supersededByPlanIds);
    assert.isUndefined(summary?.verifiedCommitSha);
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.effect("release_plans keeps syncError when only stale plans are dismissed", () => {
  const { layer } = meituanAutomationSetup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const merged = yield* createMeituanDelivery(service, "release-plans-dismiss-only", {
      issueId: "1",
      planIds: ["111"],
    });
    const withState = yield* service.recordDelivery(merged.item.id, merged.item.version, {
      ...merged.item.delivery!,
      syncError: "Could not verify deployment of PR #1: commit abcdef1 reverted it.",
      evidence: {
        ...merged.item.delivery!.evidence,
        stalePlans: [
          { planId: "333", reason: "not_found", detectedAt: "2026-11-09T01:00:00.000Z" },
        ],
      },
    });
    const dismissed = yield* service.mutate({
      type: "release_plans",
      commandId: command("release-plans-dismiss-only-cmd"),
      id: merged.item.id,
      expectedVersion: withState.version,
      planIds: ["111"],
      dismissStalePlanIds: ["333"],
    });
    assert.isUndefined(dismissed.item.delivery?.evidence.stalePlans);
    assert.equal(
      dismissed.item.delivery?.syncError,
      "Could not verify deployment of PR #1: commit abcdef1 reverted it.",
    );
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.effect("records Bot-launched provenance and watches started work item threads", () => {
  const botThreadId = ThreadId.make("bot:work-item-watcher");
  const laneCallerId = botLaneThreadIdFor(ThreadId.make("thread:lane-owner"));
  const codingCallerId = ThreadId.make("thread:coding-caller");
  const test = setup(
    undefined,
    undefined,
    ServerSettings.layerTest({ botEnabled: true, botThreadId }),
  );
  test.projections.set(botThreadId, projection(botThreadId));
  test.projections.set(laneCallerId, projection(laneCallerId));
  test.projections.set(codingCallerId, projection(codingCallerId));
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const settings = yield* ServerSettings.ServerSettingsService;

    // 1. Bot caller: provenance is stamped and the launched thread is watched.
    const botCreate = yield* create(service, "watch-bot-create");
    const botStarted = yield* service.mutate(
      {
        type: "start",
        commandId: command("watch-bot-start"),
        id: botCreate.item.id,
        specRevision: 1,
        participants: [participant],
      },
      botThreadId,
    );
    const botExecution = botStarted.item.executions[0]!;
    yield* service.drain();
    const botLaunch = test.launched.find((entry) => entry.threadId === botExecution.threadId);
    assert.equal(botLaunch?.createdBy, "agent");
    assert.deepEqual(botLaunch?.launchedFrom, { threadId: botThreadId });
    assert.equal(botLaunch?.initialMessage?.senderThreadId, botThreadId);
    assert.include((yield* settings.getSettings).botWatchedThreadIds, botExecution.threadId);

    // A restart can replay the launch after the execution was saved but before outbox deletion.
    const sql = yield* SqlClient.SqlClient;
    yield* settings.updateBotSupervisionLists(() => ({
      botWatchedThreadIds: [],
      botExcludedThreadIds: [botExecution.threadId],
    }));
    yield* sql`INSERT INTO work_item_outbox (execution_id, work_item_id, effect_type, command_id, caller_thread_id)
      VALUES (${botExecution.id}, ${botCreate.item.id}, 'launch', ${`work-item:${botExecution.id}:launch`}, ${botThreadId})`;
    yield* service.drain();
    const afterReplay = yield* settings.getSettings;
    assert.include(afterReplay.botExcludedThreadIds, botExecution.threadId);
    assert.notInclude(afterReplay.botWatchedThreadIds, botExecution.threadId);

    // 2. Bot lane caller: also watched.
    const laneCreate = yield* create(service, "watch-lane-create");
    const laneStarted = yield* service.mutate(
      {
        type: "start",
        commandId: command("watch-lane-start"),
        id: laneCreate.item.id,
        specRevision: 1,
        participants: [participant],
      },
      laneCallerId,
    );
    const laneExecution = laneStarted.item.executions[0]!;
    yield* service.drain();
    const laneLaunch = test.launched.find((entry) => entry.threadId === laneExecution.threadId);
    assert.equal(laneLaunch?.createdBy, "agent");
    assert.deepEqual(laneLaunch?.launchedFrom, { threadId: laneCallerId });
    assert.equal(laneLaunch?.initialMessage?.senderThreadId, laneCallerId);
    assert.include((yield* settings.getSettings).botWatchedThreadIds, laneExecution.threadId);

    // 3. Coding caller: provenance stamped but supervision lists untouched.
    const codingCreate = yield* create(service, "watch-coding-create");
    const beforeCoding = yield* settings.getSettings;
    const codingStarted = yield* service.mutate(
      {
        type: "start",
        commandId: command("watch-coding-start"),
        id: codingCreate.item.id,
        specRevision: 1,
        participants: [participant],
      },
      codingCallerId,
    );
    const codingExecution = codingStarted.item.executions[0]!;
    yield* service.drain();
    const codingLaunch = test.launched.find((entry) => entry.threadId === codingExecution.threadId);
    assert.equal(codingLaunch?.createdBy, "agent");
    assert.deepEqual(codingLaunch?.launchedFrom, { threadId: codingCallerId });
    assert.equal(codingLaunch?.initialMessage?.senderThreadId, codingCallerId);
    const afterCoding = yield* settings.getSettings;
    assert.deepEqual(afterCoding.botWatchedThreadIds, beforeCoding.botWatchedThreadIds);
    assert.deepEqual(afterCoding.botExcludedThreadIds, beforeCoding.botExcludedThreadIds);

    // 4. UI/no caller: user provenance, lists untouched.
    const userCreate = yield* create(service, "watch-user-create");
    const beforeUser = yield* settings.getSettings;
    const userStarted = yield* service.mutate({
      type: "start",
      commandId: command("watch-user-start"),
      id: userCreate.item.id,
      specRevision: 1,
      participants: [participant],
    });
    const userExecution = userStarted.item.executions[0]!;
    yield* service.drain();
    const userLaunch = test.launched.find((entry) => entry.threadId === userExecution.threadId);
    assert.equal(userLaunch?.createdBy, "user");
    assert.isUndefined(userLaunch?.launchedFrom);
    assert.isUndefined(userLaunch?.initialMessage?.senderThreadId);
    const afterUser = yield* settings.getSettings;
    assert.deepEqual(afterUser.botWatchedThreadIds, beforeUser.botWatchedThreadIds);
    assert.deepEqual(afterUser.botExcludedThreadIds, beforeUser.botExcludedThreadIds);

    // 5. Disabled Bot still stamps provenance but never touches supervision lists.
    yield* settings.updateSettings({ botEnabled: false });
    const beforeDisabled = yield* settings.getSettings;
    const disabledCreate = yield* create(service, "watch-disabled-create");
    const disabledStarted = yield* service.mutate(
      {
        type: "start",
        commandId: command("watch-disabled-start"),
        id: disabledCreate.item.id,
        specRevision: 1,
        participants: [participant],
      },
      botThreadId,
    );
    const disabledExecution = disabledStarted.item.executions[0]!;
    yield* service.drain();
    const disabledLaunch = test.launched.find(
      (entry) => entry.threadId === disabledExecution.threadId,
    );
    assert.equal(disabledLaunch?.createdBy, "agent");
    assert.deepEqual(disabledLaunch?.launchedFrom, { threadId: botThreadId });
    assert.equal(disabledLaunch?.initialMessage?.senderThreadId, botThreadId);
    const afterDisabled = yield* settings.getSettings;
    assert.deepEqual(afterDisabled.botWatchedThreadIds, beforeDisabled.botWatchedThreadIds);
    assert.deepEqual(afterDisabled.botExcludedThreadIds, beforeDisabled.botExcludedThreadIds);
    yield* settings.updateSettings({ botEnabled: true });

    // 6. A failed launch whose thread never materialized must not leave a phantom watch entry.
    test.failures.launch = true;
    test.failures.launchCreatesShell = false;
    const failedCreate = yield* create(service, "watch-failed-create");
    const failedStarted = yield* service.mutate(
      {
        type: "start",
        commandId: command("watch-failed-start"),
        id: failedCreate.item.id,
        specRevision: 1,
        participants: [participant],
      },
      botThreadId,
    );
    const failedExecution = failedStarted.item.executions[0]!;
    yield* service.drain();
    assert.equal((yield* service.get(failedCreate.item.id)).executions[0]?.status, "failed");
    assert.isFalse(test.projections.has(failedExecution.threadId));
    assert.notInclude((yield* settings.getSettings).botWatchedThreadIds, failedExecution.threadId);

    // 7. A failed launch that may have created its thread recovers and gets watched.
    test.failures.launch = true;
    test.failures.launchCreatesShell = true;
    test.failures.records = true;
    const recoverCreate = yield* create(service, "watch-recover-create");
    const recoverStarted = yield* service.mutate(
      {
        type: "start",
        commandId: command("watch-recover-start"),
        id: recoverCreate.item.id,
        specRevision: 1,
        participants: [participant],
      },
      botThreadId,
    );
    const recoverExecution = recoverStarted.item.executions[0]!;
    yield* service.drain();
    assert.equal((yield* service.get(recoverCreate.item.id)).executions[0]?.status, "recovering");
    assert.include((yield* settings.getSettings).botWatchedThreadIds, recoverExecution.threadId);

    // 8. A manual exclusion made while recovering survives subsequent retries and recovery.
    yield* settings.updateBotSupervisionLists((current) => ({
      botWatchedThreadIds: current.botWatchedThreadIds.filter(
        (id) => id !== recoverExecution.threadId,
      ),
      botExcludedThreadIds: [...current.botExcludedThreadIds, recoverExecution.threadId],
    }));
    yield* service.drain();
    const afterRetryFailure = yield* settings.getSettings;
    assert.include(afterRetryFailure.botExcludedThreadIds, recoverExecution.threadId);
    assert.notInclude(afterRetryFailure.botWatchedThreadIds, recoverExecution.threadId);

    test.failures.launch = false;
    test.failures.records = false;
    yield* service.drain();
    const afterRecover = yield* settings.getSettings;
    assert.include(afterRecover.botExcludedThreadIds, recoverExecution.threadId);
    assert.notInclude(afterRecover.botWatchedThreadIds, recoverExecution.threadId);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

const verificationInput = (item: WorkItem, key: string): VerificationStore.NewRun => ({
  id: VerificationRunId.make(key),
  requestKey: key,
  workItemId: item.id,
  projectId: item.projectId,
  mode: "agent_loop",
  participant,
  specRevision: item.specRevision,
  deadlineAt: DateTime.formatIso(
    DateTime.add(DateTime.makeUnsafe(item.createdAt), {
      minutes: DEFAULT_VERIFICATION_BUDGET.maxWallMinutes,
    }),
  ),
  spec: {
    digestVersion: 1,
    repositories: [{ repoKey: "app", repoIdentity: { kind: "local", canonicalId: "app" } }],
    checks: [{ id: "test", name: "Test", command: "vp test", repoKey: "app", timeoutSeconds: 10 }],
    budget: DEFAULT_VERIFICATION_BUDGET,
    protectBaselineTests: true,
    baselineTestPresetVersion: 1,
    protectedPaths: [],
    requireChanges: true,
  },
});

const checkVerificationExclusion = Effect.fn("test.checkVerificationExclusion")(function* (
  service: WorkItems.WorkItemService["Service"],
  item: WorkItem,
) {
  const existing = { id: item.id, expectedVersion: item.version, commandId: command("blocked") };
  const commands: WorkItemCommandInput[] = [
    { ...existing, type: "start", specRevision: 1, participants: [participant] },
    {
      ...existing,
      type: "submit",
      specRevision: 1,
      summary: "manual",
      executionIds: [],
      artifacts: [],
    },
    {
      ...existing,
      type: "link_issue",
      issue: {
        provider: "github",
        repository: "acme/app",
        id: "1",
        url: "https://github.com/acme/app/issues/1",
      },
    },
    completeTodo(item),
  ];
  if (item.delivery)
    commands.push({
      type: "start_delivery",
      commandId: command("duplicate-delivery"),
      projectId: item.projectId,
      title: item.title,
      issue: item.delivery.issue,
    });
  for (const input of commands)
    assert.equal((yield* Effect.flip(service.mutate(input))).code, "invalid_state");
  assert.equal(
    (yield* Effect.flip(
      service.attachTodoThread({
        id: item.id,
        projectId,
        threadId: ThreadId.make("todo"),
        title: item.title,
      }),
    )).code,
    "invalid_state",
  );
  assert.equal(
    (yield* Effect.flip(service.archiveTodo({ id: item.id, archived: true }))).code,
    "invalid_state",
  );
});

it.effect(
  "keeps a stopping verification exclusive until cleanup and invalidates runs on a spec edit",
  () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const store = yield* VerificationStore.VerificationStore;
      const { item } = yield* create(service);
      const input = verificationInput(item, "first");
      const run = yield* service.beginVerification(input);
      assert.deepEqual(yield* service.beginVerification(input), run);
      const active = yield* service.get(item.id);
      assert.equal(active.version, 2);
      assert.equal(active.status, "in_progress");
      yield* checkVerificationExclusion(service, active);
      const stopped = yield* service.requestVerificationStop({
        runId: run.id,
        expectedVersion: run.version,
      });
      assert.isNotNull(stopped.stopRequestedAt);
      assert.equal(stopped.status, "stopping");
      assert.equal(
        (yield* Effect.flip(
          service.mutate({
            type: "archive",
            id: item.id,
            expectedVersion: active.version,
            commandId: command("archive"),
            archived: true,
          }),
        )).code,
        "invalid_state",
      );
      const next = verificationInput(active, "next");
      assert.equal((yield* Effect.flip(service.beginVerification(next))).code, "invalid_state");
      yield* store.transitionRun({
        runId: run.id,
        expectedStatus: "stopping",
        expectedVersion: stopped.version,
        patch: { status: "cancelled" },
      });
      yield* service.beginVerification(next);
      const updated = yield* service.mutate({
        ...createInput("edit"),
        type: "update",
        id: item.id,
        expectedVersion: (yield* service.get(item.id)).version,
        description: "changed",
      });
      assert.equal(updated.item.specRevision, 2);
      const stale = yield* store.getRun(next.id);
      assert.equal(stale?.status, "stopping");
      assert.isNotNull(stale?.stopRequestedAt);
      assert.equal(stale?.staleReason, "spec_changed");
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.effect("serializes issue closure with verification on just the closing card", () =>
  Effect.gen(function* () {
    const closing = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    let closed = false;
    const detail = () => ({
      id: "1",
      url: "https://github.com/acme/app/issues/1",
      title: "Ship it",
      state: closed ? "completed" : "open",
      stateCategory: closed ? ("done" as const) : ("todo" as const),
      type: "issue",
      assignees: [],
      priority: "",
      updatedAt: now,
      body: "",
      bodyFormat: "markdown" as const,
      transitions: [],
    });
    const unexpected = () => Effect.die("Unexpected external request");
    const layer = DeliverySync.layer.pipe(
      Layer.provide(Layer.succeed(Mcm.McmReleaseService, { read: unexpected })),
      Layer.provide(
        Layer.succeed(Issues.IssueService, {
          trackerSources: unexpected(),
          sources: unexpected,
          list: unexpected,
          metadata: unexpected,
          people: unexpected,
          create: unexpected,
          read: () => Effect.sync(detail),
          setState: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(closing, undefined);
              yield* Deferred.await(finish);
              closed = true;
              return detail();
            }),
        }),
      ),
      Layer.provideMerge(setup().layer),
    );
    yield* Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      const { item } = yield* createGithubDelivery(service, "closing");
      const { item: other } = yield* create(service, "unrelated");
      const refresh = yield* sync.refresh(item.id).pipe(Effect.forkChild);
      yield* Deferred.await(closing);
      const start = yield* service
        .beginVerification(verificationInput(item, "same-card"))
        .pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
      yield* service.beginVerification(verificationInput(other, "another-card"));
      assert.isUndefined((yield* service.get(item.id)).verification);
      yield* Deferred.succeed(finish, undefined);
      assert.equal((yield* Fiber.join(refresh)).item.status, "done");
      const denied = yield* Fiber.join(start);
      assert.equal(denied._tag, "Failure");
      if (denied._tag === "Failure") assert.equal(denied.failure.code, "invalid_state");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.live.each(["github", "meituan"] as const)(
  "rechecks the actual Git tree before accepting a %s delivery despite concurrent sync",
  (provider) => {
    const { layer } = meituanAutomationSetup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const store = yield* VerificationStore.VerificationStore;
      const fs = yield* FileSystem.FileSystem;
      const checkpoints = yield* Checkpoints.CheckpointServiceV2;
      const resolver = yield* WorkspaceRepositoryResolver.WorkspaceRepositoryResolver;
      const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      yield* verificationGit(cwd, ["init"]);
      yield* verificationGit(cwd, [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "base",
      ]);
      const identity = yield* resolver.inspect(cwd);
      const target = {
        repoKey: "app",
        repoIdentity: { kind: "local", canonicalId: identity.commonDir },
      } as const;
      const hostBindings = [{ ...target, cwd, identity }];
      const { item } = yield* provider === "github"
        ? createGithubDelivery(service, "verified-github")
        : createMeituanDelivery(service, "verified-ones");
      const input = verificationInput(item, "verified");
      const baselineManifest = yield* checkpoints.captureVerificationManifest({
        repositories: hostBindings,
        runId: input.id,
        sequence: 0,
      });
      yield* fs.writeFileString(cwd + "/app.ts", "candidate");
      const manifest = yield* checkpoints.captureVerificationManifest({
        repositories: hostBindings,
        runId: input.id,
        sequence: 1,
        baseline: baselineManifest,
      });
      const start = {
        ...input,
        hostBindings,
        baselineManifest,
        spec: { ...input.spec, repositories: [target] },
      };
      const run = yield* service.beginVerification(start);
      assert.deepEqual(run.baselineManifest, baselineManifest);
      const active = yield* service.get(item.id);
      yield* checkVerificationExclusion(service, active);
      const synced = yield* service.recordDelivery(item.id, active.version, {
        ...active.delivery!,
        ...(provider === "github"
          ? { externalStateCategory: "done", syncedRevision: active.delivery!.scope.revision }
          : {}),
        lastSyncedAt: now,
      });
      assert.equal(synced.status, "in_progress");
      assert.equal(synced.specRevision, item.specRevision);
      const finish = (current: VerificationStore.StoredRun, passed: boolean) =>
        service.finishVerification({
          runId: current.id,
          workItemId: item.id,
          expectedRunVersion: current.version,
          status: passed ? "passed" : "failed",
          attempt: {
            id: VerificationAttemptId.make("attempt-" + current.id),
            runId: current.id,
            sequence: 1,
            phase: "decided",
            threadId: null,
            executorRunId: null,
            manifest,
            changedPaths: [],
            violatedPaths: [],
            checks: [
              {
                checkId: "test",
                passed,
                exitCode: passed ? 0 : 1,
                timedOut: false,
                outputGuardFailed: false,
                durationMs: 2,
                logTail: "",
              },
            ],
            passed,
            reasonCode: passed ? null : "check_failed",
            decision: passed ? "accept_for_review" : "stop",
            decisionMessage: null,
            startedAt: now,
            finishedAt: now,
          },
        });
      const passed = yield* finish(run, true);
      assert.deepEqual(yield* finish(run, true), passed);
      if (provider === "github") {
        const { item: rejected } = yield* service.mutate({
          type: "review",
          commandId: command("reject-merged"),
          id: item.id,
          decision: "changes",
          note: "",
          expectedVersion: (yield* service.get(item.id)).version,
        });
        const refreshed = yield* service.recordDelivery(item.id, rejected.version, {
          ...rejected.delivery!,
          syncError: null,
        });
        assert.equal(refreshed.status, "in_progress");
        assert.isNull(refreshed.submission);
        assert.isUndefined(
          (yield* service.list({ id: item.id })).items[0]?.hasVerificationEvidence,
        );
        const next = yield* service.beginVerification({
          ...start,
          id: VerificationRunId.make("after-rejection"),
          requestKey: "after-rejection",
        });
        yield* finish(next, true);
      }
      const submitted = yield* service.get(item.id);
      const review = yield* service.recordDelivery(item.id, submitted.version, {
        ...submitted.delivery!,
        syncError: null,
      });
      assert.equal(review.status, "in_review");
      assert.deepEqual(review.submission, submitted.submission);
      assert.equal(review.specRevision, item.specRevision);
      for (const edit of [{ title: "Revised title" }, { description: "Revised requirements" }]) {
        const revised = decideWorkItem({
          item: review,
          command: {
            type: "update",
            id: review.id,
            commandId: command("edit"),
            expectedVersion: review.version,
            title: review.title,
            description: review.description,
            constraints: review.constraints,
            acceptanceCriteria: review.acceptanceCriteria,
            sources: review.sources,
            priority: review.priority,
            ...edit,
          },
          now: review.updatedAt,
        });
        assert.equal(revised.specRevision, review.specRevision + 1);
        assert.isNull(revised.submission);
        assert.isTrue(revised.deliveryAcceptanceRequired);
        assert.equal(resolveDeliveryWorkItemStatus(revised, review.delivery!), "in_progress");
      }
      const parentRunId = review.submission!.verificationEvidence!.runId;
      assert.equal(parentRunId, provider === "github" ? "after-rejection" : run.id);
      yield* checkVerificationExclusion(service, review);
      const accept = {
        type: "review",
        id: item.id,
        decision: "accept",
        note: "",
        commandId: command("accept"),
        expectedVersion: review.version,
      } as const;
      yield* fs.writeFileString(cwd + "/app.ts", "drift");
      assert.include((yield* Effect.flip(service.mutate(accept))).message, "verification only");
      assert.equal((yield* service.get(item.id)).verification?.staleReason, "workspace_changed");
      yield* fs.writeFileString(cwd + "/app.ts", "candidate");
      const recheck = (key: string) =>
        service.beginVerification({
          ...start,
          id: VerificationRunId.make(key),
          requestKey: key,
          mode: "verify_only",
          parentRunId,
        });
      const retry = yield* recheck("retry");
      assert.equal(
        (yield* Effect.flip(service.mutate({ ...accept, decision: "changes" }))).code,
        "invalid_state",
      );
      assert.equal((yield* Effect.flip(service.mutate(accept))).code, "invalid_state");
      yield* finish(retry, false);
      const failed = yield* service.get(item.id);
      assert.equal(failed.status, "in_review");
      assert.isTrue(failed.verification?.stale);
      assert.equal((yield* Effect.flip(service.mutate(accept))).code, "invalid_state");
      const verified = yield* finish(yield* recheck("retry2"), true);
      const [attempt] = yield* store.listAttempts({ runId: verified.id, limit: 1 });
      assert.deepEqual(attempt?.manifest, manifest);
      assert.isTrue(attempt?.passed);
      assert.deepEqual(yield* store.listAttempts({ runId: verified.id, cursor: 1 }), []);
      assert.equal((yield* Effect.flip(service.mutate(accept))).code, "conflict");
      const done = yield* service.mutate({
        ...accept,
        expectedVersion: (yield* service.get(item.id)).version,
      });
      assert.equal(done.item.status, "done");
      assert.deepEqual(done.item.delivery, review.delivery);
      const listed = (yield* service.list({ id: item.id })).items[0]!;
      assert.equal(listed.canManageAcceptedRelease, provider === "meituan" ? true : undefined);
      const summary = listed.deliverySummary;
      assert.equal(
        summary?.progress,
        provider === "github" ? "delivery_complete" : "awaiting_plan",
      );
      assert.equal(summary?.synced, provider === "github");
      assert.equal(
        done.item.submission?.verificationEvidence?.acceptedBundleSha,
        manifest.candidateBundleSha,
      );
      assert.equal(
        done.item.submission?.verificationEvidence?.acceptedVerifiedAt,
        done.item.acceptedAt,
      );
      if (provider === "meituan") {
        const automation = yield* DeliveryAutomation.DeliveryAutomationService;
        const scopeRevision = done.item.delivery!.scope.revision;
        assert.isEmpty(done.item.executions);
        const forged = yield* Effect.flip(
          service.mutate({
            type: "start",
            commandId: command("untrusted-delivery-start"),
            id: item.id,
            deliveryRevision: scopeRevision,
            specRevision: done.item.specRevision,
            participants: [participant],
          }),
        );
        assert.equal(forged.code, "invalid_state");
        const draft = yield* automation.createMcmPlan({ id: item.id });
        assert.equal(draft.item.status, "done");
        assert.deepEqual(draft.item.submission, done.item.submission);
        assert.equal(draft.item.acceptedAt, done.item.acceptedAt);
        assert.equal(draft.item.executions[0]?.deliveryRevision, scopeRevision);
        const bound = yield* service.mutate({
          type: "release_plans",
          commandId: command("bind-after-accept"),
          id: item.id,
          expectedVersion: draft.item.version,
          planIds: ["123"],
        });
        const skipped = yield* service.mutate({
          type: "skip_release",
          commandId: command("skip-after-accept"),
          id: item.id,
          expectedVersion: bound.item.version,
          scopeRevision,
        });
        assert.equal(skipped.item.delivery?.releaseSkippedRevision, scopeRevision);
        assert.equal(skipped.item.status, "done");
        assert.deepEqual(skipped.item.submission, done.item.submission);
      }
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.effect(
  "paginates tasks before projecting the latest run and never stores the projection",
  () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const store = yield* VerificationStore.VerificationStore;
      const sql = yield* SqlClient.SqlClient;
      const { item } = yield* create(service);
      for (let i = 0; i < 100; i++) yield* create(service, "page-" + i);
      const run = yield* service.beginVerification(verificationInput(item, "before"));
      yield* store.transitionRun({
        runId: run.id,
        expectedVersion: run.version,
        expectedStatus: run.status,
        patch: { status: "failed" },
      });
      const latest = yield* service.beginVerification(verificationInput(item, "after"));
      const first = yield* service.list({ limit: 100 });
      const last = yield* service.list({ limit: 100, cursor: first.nextCursor! });
      assert.lengthOf(first.items, 100);
      assert.lengthOf(last.items, 1);
      const all = [...first.items, ...last.items];
      assert.equal(new Set(all.map((row) => row.id)).size, 101);
      assert.deepEqual(
        all.flatMap((row) => (row.verification ? [row.verification.runId] : [])),
        [latest.id],
      );
      assert.deepEqual(first.candidates, []);
      const detail = yield* service.list({ id: item.id });
      assert.deepEqual(detail.item?.verification, (yield* service.get(item.id)).verification);
      assert.deepEqual(
        yield* sql`SELECT id FROM work_items WHERE json_type(item_json,'$.verification') IS NOT NULL`,
        [],
      );
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);
describe("verification execution", () => {
  type Race =
    | "revoked"
    | "all_complete"
    | "first_pass"
    | "cancel"
    | "spec_changed"
    | "budget"
    | "blocked"
    | "provider_fail";
  type Mode = "single" | "combined" | "split" | "blind" | "revoked";
  type Scenario =
    | "target"
    | "budget"
    | "none"
    | "blocked"
    | "wall"
    | "restored"
    | "timeout"
    | "drift";
  const runVerificationFixture = (mode: Mode, optimize?: Scenario, race?: Race) => () =>
    Effect.gen(function* () {
      const combined = mode === "combined" || mode === "split";
      const split = mode === "split";
      const blind = mode === "blind";
      const expireWall = optimize === "wall" || optimize === "restored";
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const source = root + "/project";
      const executor = root + "/executor";
      const cwd = combined ? source + "/api" : source;
      const agent = combined ? executor + "/api" : executor;
      const service = yield* WorkItems.WorkItemService;
      const store = yield* VerificationStore.VerificationStore;
      const projects = yield* ProjectStore.ProjectStoreV2;
      const project = yield* projects
        .get(projectId)
        .pipe(Effect.orDie, Effect.map(Option.getOrThrow));
      yield* fs.makeDirectory(cwd, { recursive: true });
      yield* verificationGit(cwd, ["init"]);
      yield* fs.writeFileString(cwd + "/old.test.ts", "original");
      yield* verificationGit(cwd, ["add", "."]);
      yield* verificationGit(cwd, [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "base",
      ]);
      yield* verificationGit(cwd, ["worktree", "add", "--detach", agent, "HEAD"]);
      if (split) yield* verificationGit(agent, ["switch", "-c", "api-feature"]);
      if (combined) {
        yield* verificationGit(source, ["init", "web"]);
        yield* fs.writeFileString(source + "/web/contract", "passed");
        yield* verificationGit(source + "/web", ["add", "."]);
        yield* verificationGit(source + "/web", [
          "-c",
          "user.name=test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "-m",
          "base",
        ]);
        yield* verificationGit(source + "/web", [
          "worktree",
          "add",
          "--detach",
          executor + "/web",
          "HEAD",
        ]);
        if (split) {
          yield* verificationGit(executor + "/web", ["switch", "-c", "web-feature"]);
          const folders = yield* TaskFolderStore.TaskFolderStore;
          for (const name of ["api", "web"]) {
            const worktree = executor + "/" + name;
            yield* folders.put({
              projectId,
              root: worktree,
              projectRoot: source,
              anchor: source + "/" + name,
              projectPath: worktree,
              projectIsWorktree: true,
              repositories: [],
            });
          }
        } else
          yield* (yield* TaskFolderStore.TaskFolderStore).put({
            projectId,
            root: executor,
            projectRoot: source,
            anchor: source,
            projectPath: executor,
            projectIsWorktree: false,
            repositories: ["web", "api"].map((name) => ({
              name,
              repositoryPath: source + "/" + name,
              worktreePath: executor + "/" + name,
            })),
          });
      }
      const { item } = yield* createMeituanDelivery(service, "loop-ones");
      const sessions = new Map<ThreadId, OrchestrationV2ThreadProjection>();
      const deletedSessions = new Map<ThreadId, OrchestrationV2ThreadProjection>();
      const getThreadShell = (id: ThreadId) =>
        Effect.succeed(sessions.has(id) ? threadShellFromProjection(sessions.get(id)!) : null);
      const second = root + "/second";
      if (race) yield* verificationGit(cwd, ["worktree", "add", "--detach", second, "HEAD"]);
      const webStarted = yield* Deferred.make<void>();
      const apiRetried = yield* Deferred.make<void>();
      const messages: string[] = [];
      const previousFiles: string[] = [];
      const database = yield* SqlClient.SqlClient;
      const running = yield* Deferred.make<void>();
      const runner = yield* ProcessRunner.make();
      const setupTracker = yield* SetupTracker.WorktreeSetupTracker;
      const scratch = (yield* ServerConfig.ServerConfig).baseDir + "/scratch";
      yield* fs.makeDirectory(scratch, { recursive: true });
      const multi = ProjectId.make("multi");
      const plain = ProjectId.make("plain");
      const empty = root + "/empty";
      yield* fs.makeDirectory(empty);
      const scratchId = ProjectId.make("scratch");
      const prompts: string[] = [];
      const draftDirectories: string[] = [];
      let suggestedDirectory = "";
      let failGeneration = false;
      const reviews: string[] = [];
      const reviewDirectories: string[] = [];
      const reviewStarted = yield* Queue.unbounded<void>();
      let reviewMode: "normal" | "block" | "invalid" | "offline" = "normal";
      let aborted = 0;
      let timeoutPending = optimize === "timeout";
      const threads = Layer.succeed(ThreadManagement.ThreadManagementService, {
        ...(yield* ThreadManagement.ThreadManagementService),
        getThreadProjection: (id) => Effect.succeed(sessions.get(id) ?? deletedSessions.get(id)!),
        getProjectThreadRecords: (({ threadId }, _fields, filter) => {
          const proj = sessions.get(threadId) ?? deletedSessions.get(threadId)!;
          const turnItems = proj.turnItems.filter((item) => {
            if (
              filter?.turnItemRunIds &&
              (!item.runId || !filter.turnItemRunIds.includes(item.runId))
            )
              return false;
            if (filter?.turnItemTypes && !filter.turnItemTypes.includes(item.type)) return false;
            if (filter?.turnItemStatuses && !filter.turnItemStatuses.includes(item.status))
              return false;
            return true;
          });
          return Effect.succeed({ ...proj, turnItems });
        }) as ThreadManagement.ThreadManagementServiceShape["getProjectThreadRecords"],
        getThreadRecords: (id) => Effect.sync(() => sessions.get(id) ?? deletedSessions.get(id)!),
        getThreadShell,
        dispatch: (input) =>
          Effect.sync(() => {
            assert.equal(input.type, "thread.delete");
            if (input.type === "thread.delete") {
              const current = sessions.get(input.threadId);
              if (current) {
                sessions.delete(input.threadId);
                deletedSessions.set(input.threadId, {
                  ...current,
                  thread: { ...current.thread, deletedAt: DateTime.makeUnsafe(now) },
                });
              }
            }
            return { sequence: 1, storedEvents: [] };
          }),
        getThreadEventSequence: () => Effect.succeed(0),
        sendToThread: (input) =>
          Effect.gen(function* () {
            const current = sessions.get(input.threadId)!;
            const other = current.thread.worktreePath === second;
            messages.push(input.text);
            const id = RunId.make("owned-" + messages.length);
            const checkpointId = CheckpointId.make("end-" + id);
            const failedProvider = race === "provider_fail" && other;
            const run = {
              ...projection(input.threadId).runs[0]!,
              id,
              userMessageId: input.messageId,
              status: failedProvider ? ("failed" as const) : ("completed" as const),
              checkpointId: failedProvider ? null : checkpointId,
            };
            if (split) {
              if (current.thread.worktreePath === agent) {
                yield* Deferred.await(webStarted);
                if (current.runs.length === 1) {
                  assert.include(input.text, "unit-api");
                  yield* Deferred.succeed(apiRetried, undefined);
                }
                if (current.runs.length > 0)
                  yield* fs.writeFileString(
                    agent + "/new.test.ts",
                    current.runs.length === 1 ? "empty" : "passed",
                  );
              } else {
                yield* Deferred.succeed(webStarted, undefined);
                yield* Deferred.await(apiRetried);
              }
              const task = yield* service.get(item.id);
              assert.equal(task.status, "in_progress");
              assert.isNull(task.submission);
            } else if (optimize) {
              previousFiles.push(
                yield* fs
                  .readFileString(agent + "/score")
                  .pipe(Effect.orElseSucceed(() => "baseline")),
              );
              if (expireWall && messages.length === 2) {
                yield* database`UPDATE verification_runs SET deadline_at = '2000-01-01T00:00:00.000Z' WHERE id = ${current.thread.verificationRun!.runId}`;
              }
              const values =
                optimize === "none"
                  ? ["NaN", "100"]
                  : optimize === "budget"
                    ? ["90", "NaN"]
                    : ["90", "95", "78"];
              yield* fs.writeFileString(agent + "/score", values[messages.length - 1] ?? "0");
            } else
              yield* fs.writeFileString(
                (other ? second : agent) + "/new.test.ts",
                race === "cancel" || race === "spec_changed" || (race === "first_pass" && other)
                  ? "cancel"
                  : race === "blocked"
                    ? "blocked"
                    : race === "budget"
                      ? "empty"
                      : race
                        ? other
                          ? "other"
                          : "passed"
                        : messages.length === 1
                          ? "empty"
                          : "passed",
              );
            sessions.set(input.threadId, {
              ...current,
              runs: [...current.runs, run],
              turnItems: failedProvider
                ? [
                    ...current.turnItems,
                    {
                      id: TurnItemId.make("parallel-err-" + id),
                      threadId: input.threadId,
                      runId: id,
                      nodeId: run.rootNodeId,
                      providerThreadId: null,
                      providerTurnId: null,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: current.turnItems.length + 1,
                      status: "failed" as const,
                      title: null,
                      startedAt: DateTime.makeUnsafe(now),
                      completedAt: DateTime.makeUnsafe(now),
                      updatedAt: DateTime.makeUnsafe(now),
                      type: "error" as const,
                      failure: {
                        class: "unknown" as const,
                        message: "Raw failure Bearer sk-secret1234567890123456",
                        code: null,
                        retryable: false,
                      },
                    },
                  ]
                : current.turnItems,
              checkpoints: failedProvider
                ? current.checkpoints
                : [
                    {
                      id: checkpointId,
                      threadId: input.threadId,
                      scopeId: CheckpointScopeId.make("root"),
                      runId: id,
                      nodeId: NodeId.make("root"),
                      parentCheckpointId: null,
                      ordinalWithinScope: 1,
                      appRunOrdinal: 1,
                      ref: CheckpointRef.make("refs/test"),
                      status: combined && !split ? "missing" : "ready",
                      files: [],
                      capturedAt: DateTime.makeUnsafe(now),
                    },
                  ],
            });
            if (race === "first_pass" && !other) yield* Deferred.await(running);
            return {
              run,
              message: {
                id: input.messageId,
                threadId: input.threadId,
                runId: id,
                nodeId: null,
                role: "user",
                text: input.text,
                attachments: [],
                streaming: false,
                createdBy: input.createdBy,
                creationSource: input.creationSource,
                createdAt: DateTime.makeUnsafe(now),
                updatedAt: DateTime.makeUnsafe(now),
              },
              delivery: "started",
              turnItem: null,
              dispatch: { sequence: 1, storedEvents: [] },
            } satisfies ThreadManagement.ThreadManagementSendResult;
          }).pipe(Effect.orDie),
        waitForThread: (input) => {
          const timedOut = timeoutPending && messages.length === 2;
          if (timedOut) timeoutPending = false;
          return Effect.succeed({
            threadId: input.threadId,
            run: sessions.get(input.threadId)!.runs.find((r) => r.id === input.runId) ?? null,
            timedOut,
          });
        },
        interruptThread: () => Effect.succeed({ type: "no_active_run" }),
        stopDelegatedTasks: () => Effect.void,
      });
      const dependencies = Layer.mergeAll(
        Layer.succeed(TextGenerators, {
          listModels: () => Effect.succeed({ models: [] }),
          runner: (id, opts) =>
            Effect.sync(() => {
              assert.equal(id, "isolated");
              assert.isTrue(opts?.strictJson);
              if (reviewMode === "offline") return undefined;
              return (request) =>
                Effect.gen(function* () {
                  assert.notEqual(request.cwd, agent);
                  assert.deepEqual(yield* fs.readDirectory(request.cwd).pipe(Effect.orDie), []);
                  const directory = yield* fs.stat(request.cwd).pipe(Effect.orDie);
                  assert.equal(directory.mode & 0o777, 0o500);
                  assert.notInclude(reviewDirectories, request.cwd);
                  reviewDirectories.push(request.cwd);
                  assert.isUndefined(request.investigate);
                  assert.isUndefined(request.attachments);
                  reviews.push(request.prompt);
                  if (reviewMode === "block") {
                    return yield* Queue.offer(reviewStarted, undefined).pipe(
                      Effect.andThen(Effect.never),
                      Effect.ensuring(
                        Effect.sync(() => {
                          aborted++;
                        }),
                      ),
                    );
                  }
                  const result =
                    reviews.length === 1
                      ? {
                          verdict: "fail",
                          summary: "Needs changes",
                          findings: [
                            {
                              severity: "blocking",
                              file: "new.test.ts",
                              message: "first defect",
                            },
                            { severity: "blocking", message: "second defect" },
                          ],
                        }
                      : { verdict: "pass", summary: "Reviewed", findings: [] };
                  // oxlint-disable-next-line t3code/no-inline-schema-compile -- The fixture validates the request's actual output schema.
                  return yield* Schema.decodeEffect(request.outputSchema)(
                    reviewMode === "invalid" ? "not JSON" : result,
                  ).pipe(
                    Effect.mapError(
                      (cause) =>
                        new TextGenerationError({
                          operation: request.operation,
                          detail: "invalid",
                          cause,
                        }),
                    ),
                  );
                });
            }),
        }),
        Layer.succeed(TextGeneration.TextGeneration, {
          ...(yield* TextGeneration.TextGeneration),
          generateVerificationDraft: ({ context, cwd: directory }) =>
            Effect.gen(function* () {
              prompts.push(context);
              draftDirectories.push(directory);
              assert.deepEqual(yield* fs.readDirectory(directory).pipe(Effect.orDie), []);
              if (failGeneration) {
                return yield* new TextGenerationError({
                  operation: "generateVerificationDraft",
                  detail: "private-api-error",
                });
              }
              return {
                checks: [
                  {
                    name: "Tests",
                    command: "npm test",
                    timeoutSeconds: 180,
                    cwd: suggestedDirectory,
                    outputGuards: { mustContain: [], mustNotContain: [] },
                  },
                ],
                rationale: "Run the test target.",
              };
            }),
        }),
        Layer.succeed(ProjectStore.ProjectStoreV2, {
          ...projects,
          get: (id) =>
            Effect.succeedSome({
              ...project,
              projectId: id,
              workspaceRoot: id === scratchId ? scratch : id === plain ? empty : source,
              trackedFolders: id === multi ? [{ path: agent, name: "second" }] : [],
            }),
        }),
        Layer.succeed(Approvals.VerificationCommandApprovals, {
          isApproved: () =>
            race !== "revoked" && mode !== "revoked"
              ? Effect.succeed(true)
              : database`SELECT id FROM verification_runs WHERE status = 'finalizing'`.pipe(
                  Effect.map((rows) => rows.length === 0),
                  Effect.orDie,
                ),
          listApprovedForProject: () => Effect.succeed([]),
        }),
        Layer.succeed(ThreadLaunch.ThreadLaunchService, {
          ...(yield* ThreadLaunch.ThreadLaunchService),
          launch: (input) =>
            Effect.gen(function* () {
              const threadId = input.threadId!;
              yield* setupTracker.begin({
                threadId,
                branch: null,
                baseRef: null,
                stages: [],
                fiber: null,
              });
              yield* setupTracker.finish(threadId, "done");
              const base = projection(threadId);
              const selected =
                input.workspaceStrategy.type === "worktree"
                  ? input.workspaceStrategy.repositories
                  : undefined;
              if (split) assert.lengthOf(selected!, 1);
              const worktreePath = split
                ? selected![0]!.path.replace(source, executor)
                : input.modelSelection?.model === "other"
                  ? second
                  : executor;
              const workspaceTemplate = workspaceFixture({ projectId: input.projectId });
              const trackWorkspace = race
                ? {
                    ...workspaceTemplate,
                    resources: [
                      {
                        ...workspaceTemplate.resources[0]!,
                        name: "track",
                        checkoutRoot: worktreePath,
                        identity: {
                          ...workspaceTemplate.resources[0]!.identity,
                          checkoutRoot: worktreePath,
                        },
                      },
                    ],
                    bindings: [
                      {
                        ...workspaceTemplate.bindings[0]!,
                        alias: "track",
                        sourcePathAtBind: worktreePath,
                        executionPath: worktreePath,
                      },
                    ],
                  }
                : undefined;
              const current = {
                ...base,
                thread: {
                  ...base.thread,
                  worktreePath,
                  ...(trackWorkspace ? { workspace: trackWorkspace } : {}),
                  verificationRun: input.verificationRun!,
                },
                runs: [],
              };
              sessions.set(threadId, current);
              return { threadId, projection: current, resumed: false };
            }),
        }),
        RepositoryIdentity.layer,
        ProjectFile.layer,
        ManagedPolicy.layerTest(),
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: (input) =>
            runner.run({
              ...input,
              onStdoutChunk: (chunk) => {
                input.onStdoutChunk?.(chunk);
                if (new TextDecoder().decode(chunk).includes("running"))
                  Deferred.doneUnsafe(running, Effect.void);
              },
            }),
        }),
        Materializer.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              threads,
              verificationOccupancyTestLayer,
              Layer.succeed(WorkspaceCleanup.WorkspaceCleanup, {
                remove: () => Effect.void,
              }),
            ),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const verification = yield* Verification.VerificationService;
        const inspection = yield* verification.inspectProject({ projectId });
        assert.isTrue(inspection.eligible);
        if (!combined) {
          assert.deepEqual(inspection.repository, {
            repoKey: ".",
            repoIdentity: { kind: "local", canonicalId: cwd + "/.git" },
          });
          const shared = yield* verification.inspectProject({ projectId: multi });
          assert.isTrue(shared.eligible);
          assert.isNull(shared.repository);
          assert.lengthOf(shared.repositories!, 2);
          for (const [id, reason] of [
            [scratchId, "Scratch"],
            [plain, "root of a Git repository"],
          ] as const) {
            const result = yield* verification.inspectProject({ projectId: id });
            assert.isFalse(result.eligible);
            assert.isNull(result.repository);
            assert.include(result.reason, reason);
          }
        }
        if (mode === "single" && !optimize && !race) {
          assert.isNull(inspection.reason);
          const configPath = cwd + "/t3.json";
          const check = { name: "Tests", command: "npm test" };
          const preset = { id: "quick", name: "Quick", checks: [check] };
          yield* fs.writeFileString(
            configPath,
            JSON.stringify({
              verification: {
                presets: [
                  preset,
                  {
                    ...preset,
                    id: "full",
                    checks: [
                      check,
                      {
                        ...check,
                        cwd: "web",
                        outputGuards: { mustContain: ["OK"], mustNotContain: [] },
                      },
                    ],
                    protectedPaths: [],
                    budget: { maxAttempts: 2 },
                  },
                ],
              },
            }),
          );
          const templates = (yield* verification.inspectProject({ projectId })).presets!;
          assert.equal(templates[0]?.checks[0]?.timeoutSeconds, 180);
          assert.isNotEmpty(templates[0]?.protectedPaths ?? []);
          assert.deepEqual(templates[1]?.protectedPaths, []);
          assert.deepEqual(templates[1]?.budget, {
            ...DEFAULT_VERIFICATION_BUDGET,
            maxAttempts: 2,
          });
          assert.deepEqual(templates[1]?.checks[1], {
            ...check,
            id: "check-2",
            repoKey: ".",
            timeoutSeconds: 180,
            cwd: "web",
            outputGuards: { mustContain: ["OK"], mustNotContain: [] },
          });
          for (const bad of [
            '{"verification":',
            JSON.stringify({ verification: { presets: [preset, preset] } }),
            JSON.stringify({
              verification: { presets: [{ ...preset, checks: [{ ...check, cwd: "../escape" }] }] },
            }),
          ]) {
            yield* fs.writeFileString(configPath, bad);
            const invalid = yield* verification.inspectProject({ projectId });
            assert.isTrue(invalid.eligible);
            assert.isUndefined(invalid.presets);
            assert.isNotEmpty(invalid.presetError ?? "");
          }
          yield* fs.writeFileString(
            configPath,
            JSON.stringify({ worktreeLayout: { create: "custom" }, verification: { presets: 1 } }),
          );
          const custom = yield* verification.inspectProject({ projectId });
          assert.isFalse(custom.eligible);
          assert.include(custom.reason, "Custom worktree layouts");
          yield* fs.remove(configPath);
          const request = { projectId, workItemId: item.id };
          const denied = yield* Effect.flip(
            verification.suggestSpec({ ...request, projectId: multi }),
          );
          assert.equal(denied.code, "invalid_request");
          assert.isEmpty(prompts);
          yield* fs.writeFileString(
            cwd + "/package.json",
            JSON.stringify({ scripts: { "test:unit": "private-script-body" } }),
          );
          const suggestion = yield* verification.suggestSpec(request);
          assert.deepEqual(suggestion.detectedSources, ["package.json"]);
          assert.deepEqual(JSON.parse(prompts[0]!), {
            title: item.title,
            description: item.description,
            constraints: item.constraints,
            acceptanceCriteria: item.acceptanceCriteria,
            detected: [{ source: "package.json", scripts: ["test:unit"] }],
          });
          assert.isFalse(yield* fs.exists(draftDirectories[0]!));
          assert.equal(suggestion.draft.checks[0]?.repoKey, ".");
          suggestedDirectory = "../escape";
          assert.equal((yield* Effect.flip(verification.suggestSpec(request))).code, "execution");
          failGeneration = true;
          const draftFailure = yield* Effect.flip(verification.suggestSpec(request));
          assert.equal(draftFailure.code, "execution");
          assert.notInclude(encodeVerificationError(draftFailure), "private-api-error");
          assert.isFalse(yield* fs.exists(draftDirectories[2]!));
          yield* fs.remove(cwd + "/package.json");
        }
        const settled = Effect.fn("test.settled")(function* (runId: VerificationRunId) {
          return (yield* verification.subscribeRun({ runId }).pipe(
            Stream.filter(({ run }) =>
              ["passed", "failed", "paused", "cancelled"].includes(run.status),
            ),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          )).run;
        });
        if (optimize) {
          const spec = {
            ...verificationInput(item, "optimize").spec,
            repositories: [inspection.repository!],
            checks: [
              {
                id: "unit",
                name: "Unit",
                command:
                  optimize === "drift"
                    ? 'if test "$(cat score)" = 95; then echo changed > old.test.ts; fi'
                    : "test -f score",
                repoKey: ".",
                timeoutSeconds: 10,
              },
              {
                id: "metric",
                name: "Score",
                command:
                  optimize === "blocked"
                    ? "echo NaN"
                    : "if test -f score; then cat score; else echo 100; fi",
                repoKey: ".",
                timeoutSeconds: 10,
              },
            ],
            optimization: {
              metricCheckId: "metric",
              direction: "minimize" as const,
              extractor: { type: "regex" as const, pattern: "([0-9]+)", group: 1 },
              targetValue: 80,
            },
            budget: {
              ...DEFAULT_VERIFICATION_BUDGET,
              maxAttempts: optimize === "target" || expireWall || optimize === "timeout" ? 5 : 2,
            },
          };
          const started = yield* verification.start({
            commandId: command("optimize"),
            workItemId: item.id,
            specRevision: 1,
            spec,
            participant,
          });
          const result = yield* settled(started.run.id);
          assert.equal(result.mode, "optimize");
          if (optimize === "blocked") {
            assert.deepEqual(
              [result.status, result.latestReasonCode, messages.length],
              ["paused", "environment_blocked", 0],
            );
            assert.isUndefined(result.baselineMetricValue);
            assert.isNotNull(result.baselineBundleSha);
            return;
          }
          assert.equal(result.baselineMetricValue, 100);
          const { attempts } = yield* verification.listAttempts({ runId: result.id });
          const review = yield* service.get(item.id);
          assert.isFalse(yield* fs.exists(source + "/score"));
          if (optimize === "drift" || expireWall || optimize === "timeout") {
            const reason = optimize === "drift" ? "workspace_changed" : "candidate_incomplete";
            assert.deepEqual([result.status, result.latestReasonCode], ["paused", reason]);
            assert.deepEqual([attempts[1]!.decision, attempts[1]!.reasonCode], ["pause", reason]);
            assert.equal(attempts[1]!.decisionMessage, result.pauseMessage);
            assert.isNotNull(result.pauseMessage);
            assert.equal(result.bestAttemptId, attempts[0]!.id);
            assert.equal(yield* fs.readFileString(agent + "/score"), "95");
            assert.isNull(review.submission);
            if (optimize === "drift") return;
            const restored = optimize !== "wall";
            yield* fs.writeFileString(agent + "/score", restored ? "90" : "user edit");
            yield* verification.resume({
              runId: result.id,
              expectedVersion: result.version,
              action: "resume",
            });
            const ended = yield* settled(result.id);
            assert.deepEqual(
              [ended.status, ended.latestReasonCode],
              restored ? ["passed", null] : ["failed", "candidate_incomplete"],
            );
            assert.equal(ended.deadlineAt, result.deadlineAt);
            if (optimize === "timeout") {
              assert.equal(ended.attemptCount, 3);
              assert.deepEqual(previousFiles, ["baseline", "90", "90"]);
              const history = (yield* verification.listAttempts({ runId: ended.id })).attempts;
              assert.equal(history[1]!.reasonCode, "candidate_incomplete");
              assert.equal(history[1]!.startedAt, attempts[1]!.startedAt);
              assert.equal(ended.verifiedAttemptId, history[2]!.id);
              return;
            }
            assert.equal(ended.attemptCount, 2);
            assert.lengthOf(messages, 2);
            assert.equal(yield* fs.readFileString(agent + "/score"), restored ? "90" : "user edit");
            const submitted = (yield* service.get(item.id)).submission;
            if (restored) assert.equal(submitted?.verificationEvidence?.attemptId, attempts[0]!.id);
            else assert.isNull(submitted);
            assert.isUndefined(yield* store.getActiveRunForWorkItem(item.id));
            return;
          }
          if (optimize === "none") {
            assert.deepEqual(
              [result.status, result.latestReasonCode],
              ["failed", "budget_exhausted"],
            );
            assert.isUndefined(result.bestAttemptId);
            assert.deepEqual(previousFiles, ["baseline", "baseline"]);
            assert.isFalse(yield* fs.exists(agent + "/score"));
            assert.isNull(review.submission);
            return;
          }
          const target = optimize === "target";
          assert.deepEqual(
            [result.status, result.latestReasonCode, result.pauseMessage],
            ["passed", null, null],
          );
          assert.equal(review.status, "in_review");
          assert.deepEqual(previousFiles, target ? ["baseline", "90", "90"] : ["baseline", "90"]);
          assert.deepEqual(
            attempts.map((a) => [a.metricValue, a.kept]),
            target
              ? [
                  [90, true],
                  [95, false],
                  [78, true],
                ]
              : [
                  [90, true],
                  [null, false],
                ],
          );
          if (target) assert.include(messages[2]!, "metric 95, previous best 90");
          const winner = attempts[target ? 2 : 0]!;
          assert.equal(result.attemptCount, attempts.length);
          assert.equal(result.bestAttemptId, winner.id);
          assert.equal(result.bestMetricValue, target ? 78 : 90);
          assert.equal(result.bestBundleSha, winner.manifest?.candidateBundleSha);
          assert.equal(review.submission?.verificationEvidence?.attemptId, winner.id);
          assert.equal(yield* fs.readFileString(agent + "/score"), target ? "78" : "90");
          if (optimize === "budget") {
            const rechecked = yield* verification.reverify({
              parentRunId: result.id,
              commandId: command("recheck-score"),
            });
            const again = yield* settled(rechecked.run.id);
            assert.deepEqual(
              [again.mode, again.status, again.baselineMetricValue, again.bestMetricValue],
              ["verify_only", "passed", 100, 90],
            );
            assert.equal(again.verifiedBundleSha, result.bestBundleSha);
          }
          return;
        }
        if (combined) {
          assert.isNull(inspection.repository);
          const repositories = inspection.repositories!.map(({ repoKey, repoIdentity }) => ({
            repoKey,
            repoIdentity,
            readOnly: !split && repoKey === "web",
          }));
          assert.sameMembers(
            repositories.map((repo) => repo.repoKey),
            ["api", "web"],
          );
          const spec = {
            ...verificationInput(item, "combined").spec,
            repositories,
            checks: [
              {
                id: "unit-api",
                repoKey: "api",
                command: 'test -f new.test.ts && test -n "$T3_VERIFY_PORT_API"',
              },
              { id: "unit-web", repoKey: "web", command: "test -f contract" },
              {
                id: "contract",
                repoKey: null,
                command: `if test -f api/drift; then echo drift > "${executor}/web/contract"; fi; cmp web/contract api/new.test.ts`,
              },
              {
                id: "e2e",
                repoKey: null,
                command: `node -e 'fetch("http://127.0.0.1:"+process.env.T3_VERIFY_PORT_API).then(r=>r.text()).then(t=>{if(t!=="passed")process.exit(1)})'`,
              },
            ].map((check) => ({ ...check, name: check.id, timeoutSeconds: 10 })),
            services: [
              {
                id: "api",
                name: "API",
                repoKey: "api",
                command: `node -e 'require("http").createServer((_,r)=>r.end(require("fs").readFileSync("new.test.ts"))).listen(+process.env.T3_VERIFY_PORT_API,"127.0.0.1")'`,
                readiness: { type: "http" as const, portOffset: 2, path: "/健康" },
                startupTimeoutSeconds: 10,
              },
            ],
          };
          const repoParticipants = {
            api: participant,
            web: { ...participant, assignment: "Implement frontend" },
          };
          if (split) {
            const request = {
              commandId: command("invalid"),
              workItemId: item.id,
              specRevision: 1,
              spec,
            };
            for (const input of [
              request,
              { ...request, repoParticipants: { api: participant } },
              { ...request, participant, repoParticipants },
              {
                ...request,
                repoParticipants,
                spec: {
                  ...spec,
                  optimization: {
                    metricCheckId: "unit-api",
                    direction: "maximize" as const,
                    extractor: { type: "json_path" as const, path: "score" },
                  },
                },
              },
              {
                ...request,
                repoParticipants,
                spec: {
                  ...spec,
                  repositories: repositories.map((r) => ({
                    ...r,
                    readOnly: r.repoKey === "api",
                  })),
                },
              },
            ]) {
              assert.equal((yield* Effect.flip(verification.start(input))).code, "invalid_request");
            }
          }
          const started = yield* verification.start({
            commandId: command("combined"),
            workItemId: item.id,
            specRevision: 1,
            spec,
            ...(split ? { repoParticipants } : { participant }),
          });
          const result = yield* settled(started.run.id);
          assert.deepEqual(
            [result.status, result.latestReasonCode, result.pauseMessage],
            ["passed", null, null],
          );
          const { attempts } = yield* verification.listAttempts({ runId: result.id });
          assert.deepEqual(
            attempts[0]!.checks.map((c) => [c.repoKey, c.passed, c.skipped ?? false]),
            [
              ["api", true, false],
              ["web", true, false],
              [null, false, false],
              [null, false, true],
            ],
          );
          if (split) {
            assert.deepEqual(
              result.repoTracks?.map((t) => [t.repoKey, t.status, t.attemptCount]),
              [
                ["api", "ready", 3],
                ["web", "ready", 2],
              ],
            );
            assert.equal(sessions.size, 2);
            assert.equal(
              new Set([...sessions.values()].flatMap((s) => s.runs.map((r) => r.userMessageId)))
                .size,
              5,
            );
            for (const message of messages.slice(-2)) {
              assert.include(message, "contract");
              assert.include(message, "candidateTreeSha");
              assert.include(message, "web");
              assert.include(message, "api");
            }
          } else assert.include(messages[1]!, "contract");
          assert.deepEqual(attempts[1]!.changedPaths, [{ repoKey: "api", path: "new.test.ts" }]);
          const review = yield* service.get(item.id);
          assert.equal(review.status, "in_review");
          yield* fs.writeFileString(executor + "/web/contract", "edited");
          const accept = (current: WorkItem) =>
            service.mutate({
              ...createInput("accept-" + current.version),
              type: "review",
              id: item.id,
              expectedVersion: current.version,
              decision: "accept",
              note: "done",
            });
          const drifted = yield* Effect.flip(accept(review));
          assert.equal(drifted.code, "invalid_state");
          assert.include(drifted.message, "web");
          if (split) yield* fs.writeFileString(executor + "/web/contract", "passed");
          const again = yield* verification.reverify({
            parentRunId: result.id,
            commandId: command("readonly"),
          });
          if (split) {
            const guard = yield* makeVerificationGuard;
            for (const entry of sessions.values()) assert.isTrue(yield* guard(entry.thread));
            const rechecked = yield* settled(again.run.id);
            assert.equal(rechecked.status, "passed");
            assert.equal(rechecked.baselineBundleSha, result.baselineBundleSha);
            const accepted = yield* accept(yield* service.get(item.id));
            assert.equal(accepted.item.status, "done");
            const preflight = verification.getRun({
              runId: rechecked.id,
              checkAcceptedTrees: true,
            });
            assert.deepEqual((yield* preflight).driftedRepoKeys, ["api"]);
            yield* verificationGit(agent, ["add", "."]);
            yield* verificationGit(agent, [
              "-c",
              "user.name=test",
              "-c",
              "user.email=test@example.com",
              "commit",
              "-m",
              "release",
            ]);
            assert.deepEqual((yield* preflight).driftedRepoKeys, []);
            yield* fs.writeFileString(executor + "/web/contract", "stale");
            assert.deepEqual((yield* preflight).driftedRepoKeys, ["web"]);
            return;
          }
          const paused = yield* settled(again.run.id);
          assert.equal(paused.latestReasonCode, "protected_path_changed");
          assert.deepEqual(
            (yield* verification.listAttempts({ runId: paused.id })).attempts[0]!.violatedPaths,
            [{ repoKey: "web", path: "contract" }],
          );
          yield* fs.writeFileString(executor + "/web/contract", "passed");
          yield* fs.writeFileString(agent + "/drift", "during checks");
          yield* verification.resume({
            runId: paused.id,
            expectedVersion: paused.version,
            action: "resume",
          });
          const interfered = yield* settled(paused.id);
          assert.equal(interfered.latestReasonCode, "workspace_changed");
          assert.include(interfered.pauseMessage, "web");
          yield* fs.remove(agent + "/drift");
          yield* fs.writeFileString(executor + "/web/contract", "passed");
          yield* verification.resume({
            runId: interfered.id,
            expectedVersion: interfered.version,
            action: "resume",
          });
          const passed = yield* settled(paused.id);
          assert.equal(passed.status, "passed");
          assert.equal(passed.baselineBundleSha, result.baselineBundleSha);
          yield* verificationGit(executor, ["init", "unexpected"]);
          const extraRepo = yield* Effect.flip(accept(yield* service.get(item.id)));
          assert.equal(extraRepo.code, "invalid_state");
          assert.include(extraRepo.message, "verification only");
          yield* fs.remove(executor + "/unexpected", { recursive: true });
          const clean = yield* verification.reverify({
            parentRunId: passed.id,
            commandId: command("clean"),
          });
          assert.equal((yield* settled(clean.run.id)).status, "passed");
          assert.equal((yield* accept(yield* service.get(item.id))).item.status, "done");
          const sql = yield* SqlClient.SqlClient;
          assert.isEmpty(
            yield* sql`SELECT * FROM verification_resource_cleanups WHERE cleaned_at IS NULL AND kind IN ('temp_check_dir','service_group')`,
          );
          return;
        }
        const spec = {
          ...verificationInput(item, "loop").spec,
          ...(blind
            ? {
                blindReview: {
                  enabled: true,
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("isolated"),
                    model: "review",
                  },
                  timeoutSeconds: 30,
                },
              }
            : {}),
          repositories: [
            {
              repoKey: "app",
              repoIdentity: { kind: "local" as const, canonicalId: cwd + "/.git" },
            },
          ],
          checks: [
            {
              id: "test",
              name: "Tests",
              repoKey: "app",
              timeoutSeconds: race ? 120 : 10,
              command: `touch artifact; case "$(cat new.test.ts)" in
                  cancel) echo running; exec sleep 120 ;;
                  blocked) echo BEFORE; head -c 40000 /dev/zero; exit 127 ;;
                  drift) echo changed > "${agent}/new.test.ts"; echo AFTER; head -c 40000 /dev/zero; echo OK ;;
                  passed|other) echo OK ;;
                  *) echo '0 tests验证🚀'; head -c 2300000 /dev/zero; echo OK ;;
                esac`,
              outputGuards: { mustContain: ["OK"], mustNotContain: ["0 tests"] },
            },
          ],
        };
        if (race) {
          const start = {
            workItemId: item.id,
            commandId: command("race"),
            specRevision: 1,
            spec: { ...spec, budget: { ...spec.budget, maxAttempts: race === "budget" ? 3 : 2 } },
            tracks: {
              strategy: race === "first_pass" ? "first_pass" : "all_complete",
              participants: [
                participant,
                { ...participant, modelSelection: { ...modelSelection, model: "other" } },
              ],
            },
          } as const;
          if (race === "first_pass") {
            const mixed = yield* Effect.flip(
              verification.start({
                ...start,
                spec: {
                  ...start.spec,
                  blindReview: { enabled: true, modelSelection, timeoutSeconds: 180 },
                },
              }),
            );
            assert.equal(mixed.code, "invalid_request");
            assert.isUndefined(yield* store.getActiveRunForWorkItem(item.id));
          }
          const { run } = yield* verification.start(start);
          const runId = run.id;
          const sql = yield* SqlClient.SqlClient;
          if (race === "cancel" || race === "spec_changed") {
            yield* Deferred.await(running);
            const live = (yield* verification.subscribeRun({ runId }).pipe(
              Stream.filter(
                ({ run }) => run.tracks?.every((t) => t.status === "checking") === true,
              ),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            )).run;
            if (race === "cancel")
              yield* verification.cancel({
                runId,
                expectedVersion: live.version,
                action: "stop",
              });
            else {
              const current = yield* service.get(item.id);
              yield* service.mutate({
                type: "update",
                commandId: command("edit"),
                id: item.id,
                expectedVersion: current.version,
                title: current.title,
                description: current.description + " changed",
                constraints: current.constraints,
                acceptanceCriteria: current.acceptanceCriteria,
                priority: current.priority,
                sources: current.sources,
              });
            }
          }
          const result = yield* settled(runId);
          const attempts = (yield* verification.listAttempts({ runId })).attempts;
          assert.equal(attempts.length, start.spec.budget.maxAttempts);
          assert.equal(new Set(attempts.map((a) => a.threadId)).size, 2);
          assert.isEmpty(
            yield* sql`SELECT id FROM verification_resource_cleanups WHERE cleaned_at IS NULL AND kind = 'temp_check_dir'`,
          );
          assert.isUndefined(yield* store.getActiveRunForWorkItem(item.id));
          if (race === "blocked") {
            assert.deepEqual(
              attempts.map((a) => a.checks[0]?.exitCode),
              [127, 127],
            );
            assert.deepEqual(
              [result.status, result.latestReasonCode],
              ["failed", "environment_blocked"],
            );
            assert.isNull((yield* service.get(item.id)).submission);
            assert.isEmpty([...sessions.keys()]);
            return;
          }
          if (race === "revoked") {
            assert.equal(result.status, "failed");
            assert.equal(result.latestReasonCode, "approval_revoked");
            assert.isNull((yield* service.get(item.id)).submission);
            assert.isEmpty([...sessions.keys()]);
            return;
          }
          assert.sameMembers(
            [...sessions.keys()],
            result
              .tracks!.filter((track) => track.status === "passed")
              .map((track) => track.threadId),
          );
          assert.isEmpty(
            yield* sql`SELECT id FROM verification_resource_cleanups WHERE cleaned_at IS NULL AND kind IN ('track_thread', 'git_ref')`,
          );
          if (race === "budget" || race === "cancel" || race === "spec_changed") {
            assert.equal(result.status, race === "budget" ? "failed" : "cancelled");
            assert.equal(
              result.latestReasonCode,
              race === "budget"
                ? "budget_exhausted"
                : race === "cancel"
                  ? "cancelled"
                  : "spec_changed",
            );
            assert.isNull((yield* service.get(item.id)).submission);
            return;
          }
          if (race === "provider_fail") {
            assert.equal(result.status, "passed");
            assert.deepEqual(
              result.tracks?.map((t) => t.status),
              ["passed", "failed"],
            );
            const passedAttempt = attempts.find((a) => a.id === result.tracks![0]!.latestAttemptId);
            const failedAttempt = attempts.find((a) => a.id === result.tracks![1]!.latestAttemptId);
            assert.isNull(passedAttempt?.decisionMessage);
            assert.equal(
              failedAttempt?.decisionMessage,
              "Verification executor encountered an infrastructure error.",
            );
            assert.notInclude(failedAttempt?.decisionMessage ?? "", "sk-secret1234567890123456");
            assert.notInclude(failedAttempt?.decisionMessage ?? "", "Open the execution chat");
            return;
          }
          assert.equal(result.status, "passed");
          assert.deepEqual(
            result.tracks?.map((t) => t.status),
            ["passed", race === "first_pass" ? "cancelled" : "passed"],
          );
          const review = yield* service.get(item.id);
          assert.equal(review.status, "in_review");
          if (race === "first_pass") {
            assert.equal(review.submission?.verificationEvidence?.attemptId, attempts[0]!.id);
            return;
          }
          const accept = {
            type: "review",
            id: item.id,
            expectedVersion: review.version,
            commandId: command("select"),
            decision: "accept",
            note: "",
          } as const;
          yield* Effect.flip(service.mutate(accept));
          yield* Effect.flip(service.mutate({ ...accept, trackId: "missing" }));
          const trackId = result.tracks![1]!.trackId;
          yield* fs.writeFileString(agent + "/new.test.ts", "unselected workspace drift");
          const selected = (yield* service.mutate({ ...accept, trackId })).item;
          assert.equal(selected.status, "done");
          assert.equal(selected.submission?.verificationEvidence?.trackId, trackId);
          assert.equal(
            selected.submission?.verificationEvidence?.acceptedBundleSha,
            attempts[1]!.manifest!.candidateBundleSha,
          );
          assert.notEqual(
            attempts[0]!.manifest!.candidateBundleSha,
            attempts[1]!.manifest!.candidateBundleSha,
          );
          yield* Effect.flip(
            service.mutate({
              ...accept,
              commandId: command("again"),
              trackId: result.tracks![0]!.trackId,
            }),
          );
          assert.deepEqual(
            yield* sql`SELECT target_path FROM verification_resource_cleanups WHERE kind = 'track_thread'`,
            [{ target_path: result.tracks![0]!.threadId }],
          );
          assert.deepEqual(
            yield* sql`SELECT ref_name FROM verification_resource_cleanups WHERE kind = 'git_ref'`,
            [{ ref_name: attempts[0]!.manifest!.repoSnapshots[0]!.checkpointRef }],
          );
          return;
        }
        const started = yield* verification.start({
          commandId: command("loop"),
          workItemId: item.id,
          specRevision: 1,
          spec,
          participant,
        });
        const result = yield* settled(started.run.id);
        if (mode === "revoked") {
          const attempts = (yield* verification.listAttempts({ runId: result.id })).attempts;
          assert.isTrue(attempts.at(-1)?.checks[0]?.passed);
          assert.deepEqual(
            [result.status, result.latestReasonCode],
            ["failed", "approval_revoked"],
          );
          assert.isNull((yield* service.get(item.id)).submission);
          return;
        }
        assert.deepEqual([result.status, result.latestReasonCode], ["passed", null]);
        if (blind) {
          assert.equal(messages.length, 3);
          assert.equal(reviews.length, 2);
          for (const dir of reviewDirectories) assert.isFalse(yield* fs.exists(dir));
          assert.include(messages[2]!, "first defect");
          assert.include(messages[2]!, "second defect");
          assert.include(reviews[0]!, "+passed");
          assert.include(reviews[0]!, item.title);
          assert.notInclude(reviews[0]!, "0 tests");
          assert.notInclude(reviews[0]!, "touch artifact");
          assert.notInclude(reviews[1]!, "first defect");
          const attempts = (yield* verification.listAttempts({ runId: result.id })).attempts;
          assert.isNotOk(attempts[0]?.blindReview);
          assert.equal(attempts[1]?.reasonCode, "review_rejected");
          assert.equal(attempts[1]?.blindReview?.findings.length, 2);
          assert.notEqual(
            attempts[1]?.blindReview?.reviewThreadId,
            attempts[2]?.blindReview?.reviewThreadId,
          );
          const reviewed = yield* service.get(item.id);
          assert.equal(reviewed.status, "in_review");
          assert.deepEqual(
            reviewed.submission?.verificationEvidence?.blindReview,
            attempts[2]?.blindReview,
          );
          reviewMode = "invalid";
          const retry = yield* verification.reverify({
            parentRunId: result.id,
            commandId: command("review-retry"),
          });
          const runId = retry.run.id;
          const invalid = yield* settled(runId);
          assert.equal(invalid.latestReasonCode, "review_unavailable");
          assert.equal(invalid.consecutiveCodeFailures, 0);
          reviewMode = "offline";
          yield* verification.resume({
            runId,
            expectedVersion: invalid.version,
            action: "resume",
          });
          const offline = yield* settled(runId);
          assert.equal(offline.latestReasonCode, "review_unavailable");
          reviewMode = "block";
          yield* verification.resume({
            runId,
            expectedVersion: offline.version,
            action: "resume",
          });
          yield* Queue.take(reviewStarted);
          const active = (yield* verification.getRun({ runId })).run;
          assert.equal(active.status, "reviewing");
          const original = yield* store.getAttempt(VerificationAttemptId.make(runId + "-1"));
          assert.isOk(original?.reviewThreadId);
          const paused = (yield* verification.pause({
            runId,
            expectedVersion: active.version,
            action: "pause",
          })).run;
          assert.equal(aborted, 1);
          assert.equal(paused.status, "paused");
          yield* verification.resume({
            runId,
            expectedVersion: paused.version,
            action: "resume",
          });
          yield* Queue.take(reviewStarted);
          const reviewing = yield* verification.getRun({ runId });
          const resumed = yield* store.getAttempt(VerificationAttemptId.make(runId + "-1"));
          assert.isOk(resumed?.reviewThreadId);
          assert.notEqual(resumed!.reviewThreadId, original!.reviewThreadId);
          assert.isNull(resumed!.blindReview);
          assert.equal(
            (yield* verification.cancel({
              runId,
              expectedVersion: reviewing.run.version,
              action: "stop",
            })).run.status,
            "cancelled",
          );
          assert.equal(aborted, 2);
          const late = yield* Effect.flip(
            service.finishVerification({
              workItemId: item.id,
              runId,
              expectedRunVersion: reviewing.run.version,
              attempt: {
                ...resumed!,
                phase: "decided",
                decision: "accept_for_review",
                passed: true,
                finishedAt: DateTime.formatIso(yield* DateTime.now),
                blindReview: {
                  verdict: "pass",
                  summary: "Late verdict",
                  findings: [],
                  reviewThreadId: resumed!.reviewThreadId!,
                  durationMs: 1,
                },
              },
              status: "passed",
            }),
          );
          assert.equal(late.code, "conflict");
          assert.equal((yield* verification.getRun({ runId })).run.status, "cancelled");
          assert.equal(
            (yield* service.get(item.id)).submission?.verificationEvidence?.runId,
            result.id,
          );
          const changed = yield* verification.reverify({
            parentRunId: result.id,
            commandId: command("review-update"),
          });
          yield* Queue.take(reviewStarted);
          yield* service.mutate({
            ...createInput("edit-while-reviewing"),
            type: "update",
            id: item.id,
            expectedVersion: (yield* service.get(item.id)).version,
            description: "new requirements",
          });
          assert.equal((yield* settled(changed.run.id)).latestReasonCode, "spec_changed");
          assert.equal(aborted, 3);
          const sql = yield* SqlClient.SqlClient;
          assert.isEmpty(
            yield* sql`SELECT id FROM verification_resource_cleanups WHERE cleaned_at IS NULL AND kind = 'temp_check_dir'`,
          );
          return;
        }
        assert.equal(messages.length, 2);
        assert.include(messages[1]!, "output_guard_failed");
        const { attempts } = yield* verification.listAttempts({ runId: result.id });
        assert.equal(attempts[0]?.decision, "rework");
        assert.equal(attempts[0]?.checks[0]?.exitCode, 0);
        const log = yield* verification.getAttemptLog({
          attemptId: attempts[0]!.id,
          checkId: "test",
          limit: 7,
        });
        assert.deepEqual(log, { text: "0 tests", nextOffset: 7 });
        const page = (offset: number, limit: number) =>
          verification.getAttemptLog({
            attemptId: attempts[0]!.id,
            checkId: "test",
            offset,
            limit,
          });
        const first = yield* page(log.nextOffset!, 4);
        const second = yield* page(first.nextOffset!, 4);
        const third = yield* page(second.nextOffset!, 3);
        assert.equal(first.text + second.text + third.text, "验证🚀\n");
        assert.equal(third.nextOffset, 18);
        assert.isFalse(yield* fs.exists(agent + "/artifact"));
        assert.equal((yield* service.get(item.id)).status, "in_review");
        const again = yield* verification.reverify({
          parentRunId: result.id,
          commandId: command("again"),
        });
        const refreshed = yield* settled(again.run.id);
        assert.equal(refreshed.status, "passed");
        assert.equal(refreshed.baselineBundleSha, result.baselineBundleSha);
        assert.isTrue(
          (yield* service.list({ id: item.id })).items.find((row) => row.id === item.id)
            ?.hasVerificationEvidence,
        );
        yield* fs.writeFileString(agent + "/new.test.ts", "blocked");
        const retry = yield* verification.reverify({
          parentRunId: refreshed.id,
          commandId: command("blocked-test"),
        });
        const r1BaselineRef = (yield* store.getRun(result.id))?.baselineManifest?.repoSnapshots[0]
          ?.checkpointRef;
        assert.isString(r1BaselineRef);
        assert.include(
          yield* verificationGit(cwd, ["for-each-ref", "--format=%(refname)", r1BaselineRef!]),
          r1BaselineRef!,
        );
        const blocked = yield* settled(retry.run.id);
        assert.equal(blocked.latestReasonCode, "environment_blocked");
        assert.equal(blocked.consecutiveCodeFailures, 0);
        const [before] = (yield* verification.listAttempts({ runId: blocked.id })).attempts;
        const oldLog = {
          attemptId: before!.id,
          checkId: "test",
          logId: before!.checks[0]!.logId!,
          limit: 16384,
        };
        const beforePage = yield* verification.getAttemptLog(oldLog);
        assert.isTrue(beforePage.text.startsWith("BEFORE"));
        assert.equal(beforePage.nextOffset, 16384);
        yield* fs.writeFileString(agent + "/new.test.ts", "drift");
        yield* verification.resume({
          runId: blocked.id,
          expectedVersion: blocked.version,
          action: "resume",
        });
        const drift = yield* settled(blocked.id);
        assert.equal(drift.latestReasonCode, "workspace_changed");
        const [after] = (yield* verification.listAttempts({ runId: drift.id })).attempts;
        assert.equal(after!.id, before!.id);
        const nextLog = { ...oldLog, logId: after!.checks[0]!.logId! };
        assert.isString(oldLog.logId);
        assert.isString(nextLog.logId);
        assert.notEqual(nextLog.logId, oldLog.logId);
        const stalePage = yield* Effect.flip(
          verification.getAttemptLog({ ...oldLog, offset: beforePage.nextOffset! }),
        );
        assert.equal(stalePage.code, "conflict");
        assert.isTrue((yield* verification.getAttemptLog(nextLog)).text.startsWith("AFTER"));
        const cancelled = yield* verification.cancel({
          runId: drift.id,
          expectedVersion: drift.version,
          action: "stop",
        });
        assert.equal(cancelled.run.status, "cancelled");
        assert.equal((yield* store.getRun(refreshed.id))?.staleReason, "workspace_changed");
        const acceptStale = yield* Effect.flip(
          service.mutate({
            ...createInput("accept-after-cancelled-reverify"),
            type: "review",
            id: item.id,
            expectedVersion: (yield* service.get(item.id)).version,
            decision: "accept",
            note: "should fail",
          }),
        );
        assert.equal(acceptStale.code, "invalid_state");
        yield* fs.writeFileString(agent + "/new.test.ts", "cancel");
        const active = yield* verification.reverify({
          parentRunId: refreshed.id,
          commandId: command("live-cancel"),
        });
        const runId = active.run.id;
        yield* Deferred.await(running);
        const live = yield* verification.getRun({ runId });
        const stopped = yield* verification.cancel({
          runId,
          expectedVersion: live.run.version,
          action: "stop",
        });
        assert.equal(stopped.run.status, "cancelled");
        const [partial] = (yield* verification.listAttempts({ runId })).attempts;
        assert.include(
          (yield* verification.getAttemptLog({ attemptId: partial!.id, checkId: "test" })).text,
          "running",
        );
        const sql = yield* SqlClient.SqlClient;
        assert.isEmpty(
          yield* sql`SELECT id FROM verification_resource_cleanups WHERE cleaned_at IS NULL`,
        );
        yield* fs.writeFileString(agent + "/new.test.ts", "empty");
        const failed = yield* verification.reverify({
          parentRunId: refreshed.id,
          commandId: command("failed"),
        });
        assert.equal((yield* settled(failed.run.id)).status, "failed");
        assert.equal((yield* service.get(item.id)).status, "in_review");
        assert.equal((yield* store.getRun(refreshed.id))?.staleReason, "workspace_changed");
        assert.equal(messages.length, 2);
        const edited = yield* service.mutate({
          ...createInput("edit-verified"),
          type: "update",
          id: item.id,
          expectedVersion: (yield* service.get(item.id)).version,
          description: "changed",
        });
        assert.isNull(edited.item.submission);
        assert.equal((yield* store.getRun(refreshed.id))?.staleReason, "spec_changed");
        assert.equal(
          (yield* Effect.flip(
            verification.reverify({ parentRunId: refreshed.id, commandId: command("stale") }),
          )).code,
          "conflict",
        );
        const recoveryItem = (yield* create(service, "recovery")).item;
        const queued = yield* service.beginVerification(verificationInput(recoveryItem, "crashed"));
        yield* store.transitionRun({
          runId: queued.id,
          expectedStatus: "queued",
          expectedVersion: queued.version,
          patch: { status: "checking" },
        });
        const reviewing = yield* service.beginVerification(
          verificationInput((yield* create(service, "reviewing")).item, "reviewing"),
        );
        yield* store.transitionRun({
          runId: reviewing.id,
          expectedStatus: "queued",
          expectedVersion: reviewing.version,
          patch: { status: "reviewing" },
        });
        const stopping = yield* service.beginVerification(
          verificationInput((yield* create(service, "stop")).item, "stop"),
        );
        yield* service.requestVerificationStop({
          runId: stopping.id,
          expectedVersion: stopping.version,
        });
        yield* verification.recover;
        const paused = yield* settled(queued.id);
        assert.equal(paused.latestReasonCode, "crash_during_check");
        assert.equal(paused.consecutiveCodeFailures, 0);
        assert.equal((yield* settled(stopping.id)).status, "cancelled");
        assert.equal((yield* settled(reviewing.id)).latestReasonCode, "review_unavailable");
        assert.isEmpty(reviews);
      }).pipe(Effect.provide(Verification.layer.pipe(Layer.provide(dependencies))));
    }).pipe(
      Effect.provide(
        TaskFolderStore.layer.pipe(
          Layer.provideMerge(Layer.merge(SetupTracker.layer, setup().layer)),
        ),
      ),
      Effect.scoped,
    );
  it.live.each([
    "first_pass",
    "all_complete",
    "revoked",
    "blocked",
    "budget",
    "cancel",
    "spec_changed",
    "provider_fail",
  ] as const)("parallel verification %s", (race) =>
    runVerificationFixture("single", undefined, race)(),
  );
  it.live(
    "rejects a single agent submission when approval is revoked after the last check",
    runVerificationFixture("revoked"),
  );
  it.live(
    "isolates blind reviews, reworks findings, rechecks and interrupts an outstanding review",
    runVerificationFixture("blind"),
  );
  it.live(
    "restores the best metric tree before the next turn and submits on target",
    runVerificationFixture("single", "target"),
  );
  it.live(
    "keeps earlier evidence when an invalid final metric exhausts the budget",
    runVerificationFixture("single", "budget"),
  );
  it.live(
    "pauses optimization without rolling back when a check reports workspace drift",
    runVerificationFixture("single", "drift"),
  );
  it.live(
    "preserves edits when the wall budget expires before the candidate is captured",
    runVerificationFixture("single", "wall"),
  );
  it.live(
    "submits only the restored best snapshot on resume after the wall budget expires",
    runVerificationFixture("single", "restored"),
  );
  it.live(
    "counts an uncaptured timed out attempt before continuing from the restored best tree",
    runVerificationFixture("single", "timeout"),
  );
  it.live(
    "restores baseline and fails the budget without a strict improvement",
    runVerificationFixture("single", "none"),
  );
  it.live(
    "pauses before dispatch when the frozen baseline metric is invalid",
    runVerificationFixture("single", "blocked"),
  );
  it.live(
    "reworks false greens in isolation, rechecks the original baseline and retires stale evidence",
    runVerificationFixture("single"),
  );
  it.live(
    "reworks a combined repository contract, checks a managed HTTP service and blocks read-only drift before acceptance",
    runVerificationFixture("combined"),
  );
  it.live(
    "isolates repository agents, retries L1 locally and verifies assembled trees through acceptance",
    runVerificationFixture("split"),
  );
});

it.live(
  "protects reverify thread guard, pauses provider failures without rework loops, rotates preparing resume threads, and surfaces revocable approvals",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const service = yield* WorkItems.WorkItemService;
      const store = yield* VerificationStore.VerificationStore;
      const projects = yield* ProjectStore.ProjectStoreV2;
      const project = yield* projects
        .get(projectId)
        .pipe(Effect.orDie, Effect.map(Option.getOrThrow));
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const cwd = root + "/repo";
      const agent = root + "/agent";
      yield* fs.makeDirectory(cwd, { recursive: true });
      yield* verificationGit(cwd, ["init"]);
      yield* fs.writeFileString(cwd + "/app.txt", "base\n");
      yield* verificationGit(cwd, ["add", "."]);
      yield* verificationGit(cwd, [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "base",
      ]);
      yield* verificationGit(cwd, ["worktree", "add", "--detach", agent, "HEAD"]);
      const setupTracker = yield* SetupTracker.WorktreeSetupTracker;
      let current = projection(ThreadId.make("placeholder"));
      let nextTurnStatus: "completed" | "failed" | "interrupted" = "failed";
      let failSetupOnce = true;
      let stuckStop = false;
      const splitSessions = new Map<ThreadId, typeof current>();
      const interrupted = new Set<ThreadId>();
      const stoppedChildren = new Set<ThreadId>();
      let onInterrupt: (() => void) | undefined;
      let touchProtectedOnce = false;
      let failCheckpointOnce = false;
      let addLiveAnswerOnce = false;
      let launchErrorOnce: VerificationError | null = null;
      const sentMessageIds: string[] = [];
      const sentTexts: string[] = [];
      const launchedThreadIds: string[] = [];
      const runner = yield* ProcessRunner.make();
      const dependencies = Layer.mergeAll(
        Layer.succeed(TextGenerators, {
          runner: () => Effect.undefined,
          listModels: () => Effect.succeed({ models: [] }),
        }),
        Layer.succeed(ProcessRunner.ProcessRunner, runner),
        Layer.succeed(ProjectStore.ProjectStoreV2, {
          ...projects,
          get: () => Effect.succeedSome({ ...project, workspaceRoot: cwd }),
        }),
        Layer.succeed(ThreadLaunch.ThreadLaunchService, {
          ...(yield* ThreadLaunch.ThreadLaunchService),
          launch: (input) =>
            Effect.gen(function* () {
              if (launchErrorOnce) {
                const err = launchErrorOnce;
                launchErrorOnce = null;
                return yield* Effect.fail(err as never);
              }
              const threadId = input.threadId!;
              launchedThreadIds.push(threadId);
              yield* setupTracker.begin({
                threadId,
                branch: null,
                baseRef: null,
                stages: [],
                fiber: null,
              });
              if (failSetupOnce) {
                failSetupOnce = false;
                yield* setupTracker.finish(threadId, "failed", "setup failed");
              } else {
                yield* setupTracker.finish(threadId, "done");
              }
              const base = projection(threadId);
              current = {
                ...base,
                thread: {
                  ...base.thread,
                  worktreePath: agent,
                  verificationRun: input.verificationRun!,
                },
                runs: [],
              };
              return { threadId, projection: current, resumed: false };
            }),
        }),
        Layer.succeed(ThreadManagement.ThreadManagementService, {
          ...(yield* ThreadManagement.ThreadManagementService),
          getThreadProjection: (id) => Effect.succeed(splitSessions.get(id) ?? current),
          getProjectThreadRecords: (({ threadId }, _fields, filter) => {
            const proj = splitSessions.get(threadId) ?? current;
            const turnItems = proj.turnItems.filter((item) => {
              if (
                filter?.turnItemRunIds &&
                (!item.runId || !filter.turnItemRunIds.includes(item.runId))
              )
                return false;
              if (filter?.turnItemTypes && !filter.turnItemTypes.includes(item.type)) return false;
              if (filter?.turnItemStatuses && !filter.turnItemStatuses.includes(item.status))
                return false;
              return true;
            });
            return Effect.succeed({ ...proj, turnItems });
          }) as ThreadManagement.ThreadManagementServiceShape["getProjectThreadRecords"],
          getThreadShell: (id) =>
            Effect.succeed(threadShellFromProjection(splitSessions.get(id) ?? current)),
          getThreadEventSequence: () => Effect.succeed(0),
          sendToThread: (input) =>
            Effect.gen(function* () {
              sentMessageIds.push(input.messageId);
              sentTexts.push(input.text);
              const id = RunId.make("turn-" + sentMessageIds.length);
              const checkpointId = CheckpointId.make("cp-" + id);
              const status = nextTurnStatus;
              if (status === "completed") {
                if (touchProtectedOnce) {
                  touchProtectedOnce = false;
                  yield* fs.writeFileString(agent + "/protected.txt", "touched\n");
                } else {
                  yield* fs.remove(agent + "/protected.txt", { force: true });
                  yield* fs.writeFileString(
                    agent + "/app.txt",
                    "updated-" + sentMessageIds.length + "\n",
                  );
                }
              }
              const run = {
                ...projection(input.threadId).runs[0]!,
                id,
                userMessageId: input.messageId,
                status,
                checkpointId: status === "completed" ? checkpointId : null,
              };
              const failedCheckpoint = status === "completed" && failCheckpointOnce;
              if (failedCheckpoint) failCheckpointOnce = false;
              const liveReply = status === "completed" && addLiveAnswerOnce;
              if (liveReply) addLiveAnswerOnce = false;
              current = {
                ...current,
                runs: [...current.runs, run],
                turnItems:
                  status === "failed"
                    ? [
                        ...current.turnItems,
                        {
                          id: TurnItemId.make("err-other-run-" + id),
                          threadId: input.threadId,
                          runId: RunId.make("unrelated-run"),
                          nodeId: run.rootNodeId,
                          providerThreadId: null,
                          providerTurnId: null,
                          nativeItemRef: null,
                          parentItemId: null,
                          ordinal: current.turnItems.length + 1,
                          status: "failed" as const,
                          title: null,
                          startedAt: DateTime.makeUnsafe(now),
                          completedAt: DateTime.makeUnsafe(now),
                          updatedAt: DateTime.makeUnsafe(now),
                          type: "error" as const,
                          failure: {
                            class: "usage_limit" as const,
                            message: "Other run error must not match",
                            code: null,
                            retryable: true,
                          },
                        },
                        {
                          id: TurnItemId.make("err-root-" + id),
                          threadId: input.threadId,
                          runId: id,
                          nodeId: run.rootNodeId,
                          providerThreadId: null,
                          providerTurnId: null,
                          nativeItemRef: null,
                          parentItemId: null,
                          ordinal: current.turnItems.length + 2,
                          status: "failed" as const,
                          title: null,
                          startedAt: DateTime.makeUnsafe(now),
                          completedAt: DateTime.makeUnsafe(now),
                          updatedAt: DateTime.makeUnsafe(now),
                          type: "error" as const,
                          failure: {
                            class: "unknown" as const,
                            message: "Incomplete response returned, reason: max_output_tokens",
                            code: null,
                            retryable: false,
                          },
                        },
                        {
                          id: TurnItemId.make("err-other-node-" + id),
                          threadId: input.threadId,
                          runId: id,
                          nodeId: NodeId.make("child-node"),
                          providerThreadId: null,
                          providerTurnId: null,
                          nativeItemRef: null,
                          parentItemId: null,
                          ordinal: current.turnItems.length + 3,
                          status: "failed" as const,
                          title: null,
                          startedAt: DateTime.makeUnsafe("2026-11-09T01:00:01.000Z"),
                          completedAt: DateTime.makeUnsafe("2026-11-09T01:00:01.000Z"),
                          updatedAt: DateTime.makeUnsafe("2026-11-09T01:00:01.000Z"),
                          type: "error" as const,
                          failure: {
                            class: "transport_error" as const,
                            message: "Later child node error must not override root failure",
                            code: null,
                            retryable: true,
                          },
                        },
                      ]
                    : current.turnItems,
                messages: liveReply
                  ? [
                      ...current.messages,
                      {
                        id: MessageId.make("async-answer:req-1"),
                        threadId: input.threadId,
                        runId: id,
                        nodeId: null,
                        role: "user" as const,
                        text: "Yes, keep going",
                        attachments: [],
                        streaming: false,
                        createdBy: "user" as const,
                        creationSource: "web" as const,
                        createdAt: DateTime.makeUnsafe(now),
                        updatedAt: DateTime.makeUnsafe(now),
                      },
                    ]
                  : current.messages,
                checkpoints:
                  status === "completed"
                    ? [
                        ...current.checkpoints,
                        {
                          id: checkpointId,
                          threadId: input.threadId,
                          scopeId: CheckpointScopeId.make("root"),
                          runId: id,
                          nodeId: NodeId.make("root"),
                          parentCheckpointId: null,
                          ordinalWithinScope: current.checkpoints.length + 1,
                          appRunOrdinal: current.checkpoints.length + 1,
                          ref: CheckpointRef.make("refs/test"),
                          status: failedCheckpoint ? ("error" as const) : ("ready" as const),
                          files: [],
                          capturedAt: DateTime.makeUnsafe(now),
                        },
                      ]
                    : current.checkpoints,
              };
              return {
                run,
                message: {
                  id: input.messageId,
                  threadId: input.threadId,
                  runId: id,
                  nodeId: null,
                  role: "user",
                  text: input.text,
                  attachments: [],
                  streaming: false,
                  createdBy: input.createdBy,
                  creationSource: input.creationSource,
                  createdAt: DateTime.makeUnsafe(now),
                  updatedAt: DateTime.makeUnsafe(now),
                },
                delivery: "started",
                turnItem: null,
                dispatch: { sequence: 1, storedEvents: [] },
              } satisfies ThreadManagement.ThreadManagementSendResult;
            }).pipe(Effect.orDie),
          waitForThread: (input) =>
            Effect.succeed({
              threadId: input.threadId,
              run:
                (splitSessions.get(input.threadId) ?? current).runs.find(
                  (r) => r.id === input.runId,
                ) ?? null,
              timedOut: stuckStop,
            }),
          interruptThread: (input) => {
            onInterrupt?.();
            onInterrupt = undefined;
            interrupted.add(input.threadId);
            const target = (splitSessions.get(input.threadId) ?? current).runs.find(
              (r) => r.id === input.runId,
            );
            if (!target && input.runId)
              return Effect.fail(
                new ThreadManagement.ThreadManagementRunNotFoundError({
                  threadId: input.threadId,
                  runId: input.runId,
                }),
              );
            if (target?.status === "completed")
              return Effect.succeed({
                type: "already_terminal" as const,
                run: { ...target, status: "completed" as const },
              });
            return Effect.succeed(
              stuckStop
                ? {
                    type: "interrupt_requested" as const,
                    run: target ?? current.runs[0]!,
                    dispatch: { sequence: 1, storedEvents: [] },
                  }
                : { type: "no_active_run" as const },
            );
          },
          forceStopThread: () => Effect.succeed({ status: "releasing" } as never),
          stopDelegatedTasks: ({ threadId }) =>
            Effect.sync(() => {
              stoppedChildren.add(threadId);
            }),
        }),
        RepositoryIdentity.layer,
        ProjectFile.layer,
        ManagedPolicy.layerTest(),
        Approvals.layer,
        Materializer.layer.pipe(Layer.provide(verificationOccupancyTestLayer)),
      );
      yield* Effect.gen(function* () {
        const verification = yield* Verification.VerificationService;
        const sql = yield* SqlClient.SqlClient;
        const guard = yield* makeVerificationGuard;
        const spec = {
          ...verificationInput((yield* create(service, "guard-case")).item, "spec").spec,
          repositories: [
            {
              repoKey: ".",
              repoIdentity: { kind: "local" as const, canonicalId: cwd + "/.git" },
            },
          ],
          checks: [{ id: "ok", name: "OK", repoKey: ".", command: "echo ok", timeoutSeconds: 10 }],
        };
        const unapproved = (yield* create(service, "unapproved")).item;
        const rejected = yield* Effect.flip(
          verification.start({
            commandId: command("unapproved"),
            workItemId: unapproved.id,
            specRevision: unapproved.specRevision,
            spec,
            participant: verificationInput(unapproved, "unapproved").participant!,
          }),
        );
        assert.equal(rejected.code, "approval_required");
        const approved = yield* Approvals.approvalIdentity({ projectId, spec });
        const approvedAt = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
        yield* sql`
          INSERT INTO verification_command_approvals (project_id, repo_identities_hash, digest_version, spec_hash, spec_json, approved_at)
          VALUES (${approved.projectId}, ${approved.repoIdentitiesHash}, ${approved.digestVersion}, ${approved.specHash}, ${JSON.stringify(approved.frozenSpec)}, ${approvedAt})
        `;
        const inspected = yield* verification.inspectProject({ projectId });
        assert.isTrue(inspected.eligible);
        assert.equal(inspected.approvedSpecs?.length, 1);
        assert.equal(inspected.approvedSpecs?.[0]?.specHash, approved.specHash);

        const settled = Effect.fn("test.settled2")(function* (runId: VerificationRunId) {
          return (yield* verification.subscribeRun({ runId }).pipe(
            Stream.filter(({ run }) =>
              ["passed", "failed", "paused", "cancelled"].includes(run.status),
            ),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          )).run;
        });

        const { item } = yield* createGithubDelivery(service, "resume-prepare-and-provider-fail");
        const started = yield* verification.start({
          commandId: command("start-prepare"),
          workItemId: item.id,
          specRevision: 1,
          spec,
          participant: verificationInput(item, "start-prepare").participant!,
        });
        const prepPaused = yield* settled(started.run.id);
        assert.equal(prepPaused.status, "paused");
        yield* checkVerificationExclusion(service, yield* service.get(item.id));
        assert.equal(prepPaused.latestReasonCode, "environment_blocked");
        assert.isNull(prepPaused.baselineBundleSha);
        const firstThreadId = prepPaused.threadId!;

        // Resuming during preparing rotates to a fresh threadId so stale setup state cannot wedge it.
        const resumedAfterPrep = yield* verification.resume({
          runId: prepPaused.id,
          expectedVersion: prepPaused.version,
          action: "resume",
        });
        assert.notEqual(resumedAfterPrep.run.threadId, firstThreadId);
        // First provider turn fails -> must pause with infrastructure_error (not check_failed rework loop)
        // and surface a safe root-failure diagnostic summary without attributing child-node errors.
        const providerPaused = yield* settled(prepPaused.id);
        assert.equal(providerPaused.status, "paused");
        assert.equal(providerPaused.latestReasonCode, "infrastructure_error");
        assert.equal(
          providerPaused.pauseMessage,
          "Model output reached the token limit (max_output_tokens). Check the model or gateway output limit.",
        );
        assert.equal(providerPaused.attemptCount, 0);
        assert.equal(sentMessageIds.length, 1);

        // Next resume dispatches a :r1 continuation turn and completes cleanly.
        nextTurnStatus = "completed";
        yield* verification.resume({
          runId: providerPaused.id,
          expectedVersion: providerPaused.version,
          action: "resume",
        });
        const passed = yield* settled(prepPaused.id);
        assert.equal(
          passed.status,
          "passed",
          JSON.stringify([passed.latestReasonCode, passed.pauseMessage]),
        );
        assert.isNull(passed.pauseMessage);
        assert.isNull((yield* store.getAttempt(passed.verifiedAttemptId!))?.decisionMessage);
        assert.equal(sentMessageIds.length, 2);
        assert.isTrue(sentMessageIds[1]!.endsWith(":r1"));
        assert.equal(launchedThreadIds.length, 2);

        // While parent is passed, thread guard is inactive; once a verify_only child is active on the same thread, guard is active.
        assert.isFalse(yield* guard(current.thread));
        // Reverify must reject while an ordinary follow-up run is still active on the reused thread.
        const activeFollowUp = {
          ...projection(current.thread.id).runs[0]!,
          id: RunId.make("active-followup"),
          status: "running" as const,
        };
        const savedRuns = current.runs;
        current = { ...current, runs: [...savedRuns, activeFollowUp] };
        assert.equal(
          (yield* Effect.flip(
            verification.reverify({
              parentRunId: passed.id,
              commandId: command("reverify-busy-thread"),
            }),
          )).code,
          "conflict",
        );
        current = { ...current, runs: savedRuns };
        const childRun = yield* service.beginVerification({
          id: VerificationRunId.make("verify-only-guard-child"),
          requestKey: "verify-only-guard-child",
          projectId,
          workItemId: item.id,
          specRevision: 1,
          spec,
          deadlineAt: DateTime.formatIso(
            DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 60_000),
          ),
          mode: "verify_only",
          parentRunId: passed.id,
          threadId: passed.threadId,
          hostBindings: (yield* store.getRun(passed.id))!.hostBindings,
          baselineManifest: (yield* store.getRun(passed.id))!.baselineManifest,
        });
        assert.isTrue(yield* guard(current.thread));
        yield* verification.cancel({
          runId: childRun.id,
          expectedVersion: childRun.version,
          action: "stop",
        });
        assert.isFalse(yield* guard(current.thread));

        for (const archived of [true, false]) {
          const result = yield* service.mutate({
            type: "archive",
            commandId: command("review-archive-" + archived),
            id: item.id,
            expectedVersion: (yield* service.get(item.id)).version,
            archived,
          });
          assert.equal(result.item.submission?.verificationEvidence?.runId, passed.id);
        }
        const changes = yield* service.mutate({
          type: "review",
          commandId: command("request-changes"),
          id: item.id,
          expectedVersion: (yield* service.get(item.id)).version,
          decision: "changes",
          note: "Please revise",
        });
        assert.equal(changes.item.status, "in_progress");
        assert.isNull(changes.item.submission);
        assert.isUndefined(
          (yield* service.list({ id: item.id })).items[0]?.hasVerificationEvidence,
        );
        const ordinary = yield* service.mutate({
          type: "start",
          commandId: command("start-after-changes"),
          id: item.id,
          specRevision: item.specRevision,
          participants: [participant],
        });
        assert.lengthOf(ordinary.item.executions, 1);
        assert.equal(
          (yield* Effect.flip(service.beginVerification(verificationInput(item, "while-active"))))
            .code,
          "invalid_state",
        );

        // Expired preparing during crash recovery must classify as environment_blocked (paused), not check_timed_out rework.
        const expiredItem = (yield* create(service, "expired-preparing")).item;
        const expiredRun = yield* service.beginVerification({
          ...verificationInput(expiredItem, "expired-preparing"),
          spec,
        });
        yield* store.transitionRun({
          runId: expiredRun.id,
          expectedStatus: "queued",
          expectedVersion: expiredRun.version,
          patch: { status: "preparing" },
        });
        yield* store.upsertAttempt({
          id: VerificationAttemptId.make(expiredRun.id + "-1"),
          runId: expiredRun.id,
          sequence: 1,
          phase: "editing",
          threadId: expiredRun.threadId,
          executorRunId: null,
          manifest: null,
          changedPaths: [],
          violatedPaths: [],
          checks: [],
          passed: null,
          reasonCode: null,
          decision: null,
          decisionMessage: null,
          startedAt: DateTime.formatIso(
            DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - 20 * 60_000),
          ),
          finishedAt: null,
        });
        yield* verification.recover;
        const expiredPaused = yield* settled(expiredRun.id);
        assert.equal(expiredPaused.status, "paused");
        assert.equal(expiredPaused.latestReasonCode, "environment_blocked");
        assert.equal(expiredPaused.attemptCount, 0);

        // Stuck stop keeps the run in stopping until executor settles instead of releasing exclusivity early.
        const stopItem = (yield* create(service, "stuck-stop")).item;
        const stopRun = yield* service.beginVerification({
          ...verificationInput(stopItem, "stuck-stop"),
          spec,
          threadId: current.thread.id,
        });
        current = {
          ...current,
          thread: {
            ...current.thread,
            verificationRun: { workItemId: stopItem.id, runId: stopRun.id },
          },
          runs: [
            {
              ...projection(current.thread.id).runs[0]!,
              id: RunId.make("still-running"),
              status: "running",
            },
          ],
        };
        const runningStop = yield* store.transitionRun({
          runId: stopRun.id,
          expectedStatus: "queued",
          expectedVersion: stopRun.version,
          patch: { status: "agent_running", executorRunId: RunId.make("still-running") },
        });
        stuckStop = true;
        const stuckResult = yield* verification.cancel({
          runId: runningStop.id,
          expectedVersion: runningStop.version,
          action: "stop",
        });
        assert.equal(stuckResult.run.status, "stopping");
        assert.isTrue(yield* guard(current.thread));
        stuckStop = false;
        current = { ...current, runs: [] };
        assert.equal((yield* settled(runningStop.id)).status, "cancelled");

        for (const action of ["cancel", "edit", "deadline"] as const) {
          const key = "repo-stop-" + action;
          const task = (yield* create(service, key)).item;
          const { participant: _single, ...base } = verificationInput(task, key);
          const repoTracks = ["api", "web"].map((repoKey) => ({
            repoKey,
            threadId: ThreadId.make(key + repoKey),
            launchCommandId: command(key + repoKey),
            participant,
            status: "editing" as const,
            executorRunId: RunId.make(key + repoKey),
            attemptCount: 1,
            latestSnapshot: null,
            assembly: 1,
            failures: 0,
            feedback: null,
          }));
          const parent = yield* service.beginVerification({
            ...base,
            repoTracks,
            deadlineAt: DateTime.formatIso(
              DateTime.makeUnsafe(
                (yield* Clock.currentTimeMillis) + (action === "deadline" ? -1 : 60000),
              ),
            ),
            spec: {
              ...spec,
              repositories: repoTracks.map(({ repoKey }) => ({
                repoKey,
                repoIdentity: { kind: "local" as const, canonicalId: repoKey },
              })),
              checks: [{ ...spec.checks[0]!, repoKey: null }],
            },
          });
          for (const track of repoTracks) {
            const shell = projection(track.threadId);
            splitSessions.set(track.threadId, {
              ...shell,
              thread: {
                ...shell.thread,
                verificationRun: { workItemId: task.id, runId: parent.id },
              },
              runs: [{ ...shell.runs[0]!, id: track.executorRunId, status: "running" }],
            });
          }
          const active = yield* store.transitionRun({
            runId: parent.id,
            expectedStatus: "queued",
            expectedVersion: parent.version,
            patch: { status: action === "edit" ? "paused" : "agent_running" },
          });
          stuckStop = true;
          if (action === "cancel") {
            assert.equal(
              (yield* verification.cancel({
                runId: active.id,
                expectedVersion: active.version,
                action: "stop",
              })).run.status,
              "stopping",
            );
          } else {
            if (action === "edit")
              yield* service.mutate({
                ...createInput(key + "-edit"),
                type: "update",
                id: task.id,
                expectedVersion: (yield* service.get(task.id)).version,
                description: "changed",
              });
            yield* verification.recover;
            yield* verification.subscribeRun({ runId: active.id }).pipe(
              Stream.filter(({ run }) => run.status === "stopping"),
              Stream.runHead,
            );
          }
          const first = splitSessions.get(repoTracks[0]!.threadId)!;
          splitSessions.set(first.thread.id, { ...first, runs: [] });
          for (const track of repoTracks)
            assert.isTrue(yield* guard(splitSessions.get(track.threadId)!.thread));
          assert.equal((yield* store.getActiveRunForWorkItem(task.id))?.id, active.id);
          const last = splitSessions.get(repoTracks[1]!.threadId)!;
          splitSessions.set(last.thread.id, { ...last, runs: [] });
          stuckStop = false;
          const cancelled = yield* settled(active.id);
          assert.equal(cancelled.status, "cancelled");
          assert.equal(
            cancelled.latestReasonCode,
            action === "edit"
              ? "spec_changed"
              : action === "deadline"
                ? "budget_exhausted"
                : "cancelled",
          );
          for (const track of repoTracks) {
            assert.isTrue(interrupted.has(track.threadId));
            assert.isTrue(stoppedChildren.has(track.threadId));
            assert.isFalse(yield* guard(splitSessions.get(track.threadId)!.thread));
          }
        }

        // Crash recovery rotating preparing followed by setup failure must settle cleanly to paused, not strand in preparing.
        const rotItem = (yield* create(service, "rotate-fail")).item;
        const rotRun = yield* service.beginVerification({
          ...verificationInput(rotItem, "rotate-fail"),
          spec,
        });
        const rotOrigThread = rotRun.threadId;
        yield* store.transitionRun({
          runId: rotRun.id,
          expectedStatus: "queued",
          expectedVersion: rotRun.version,
          patch: { status: "preparing" },
        });
        failSetupOnce = true;
        yield* verification.recover;
        const rotPaused = yield* settled(rotRun.id);
        assert.equal(rotPaused.status, "paused");
        assert.equal(rotPaused.latestReasonCode, "environment_blocked");
        assert.notEqual(rotPaused.threadId, rotOrigThread);
        const rotCancelled = yield* verification.cancel({
          runId: rotPaused.id,
          expectedVersion: rotPaused.version,
          action: "stop",
        });
        assert.equal(rotCancelled.run.status, "cancelled");
        assert.equal(rotCancelled.run.latestReasonCode, "cancelled");
        assert.isNull(rotCancelled.run.pauseMessage);

        // The parent can finish and delegate between reading the projection and interrupting it.
        const subItem = (yield* create(service, "delegated-stop")).item;
        const subRun = yield* service.beginVerification({
          ...verificationInput(subItem, "delegated-stop"),
          spec,
          threadId: current.thread.id,
        });
        const completedParent = {
          ...projection(current.thread.id).runs[0]!,
          id: RunId.make("parent-done"),
          status: "completed" as const,
        };
        current = {
          ...current,
          thread: {
            ...current.thread,
            verificationRun: { workItemId: subItem.id, runId: subRun.id },
          },
          runs: [completedParent],
          subagents: [
            {
              id: NodeId.make("child-subagent"),
              threadId: current.thread.id,
              parentNodeId: completedParent.rootNodeId,
              runId: completedParent.id,
              kind: "delegated_task",
              title: "Child",
              status: "running",
              createdAt: DateTime.makeUnsafe(now),
              updatedAt: DateTime.makeUnsafe(now),
              startedAt: DateTime.makeUnsafe(now),
              completedAt: null,
              role: null,
              targetThreadId: null,
              targetEnvironmentId: null,
              model: null,
              summary: null,
              error: null,
              completionDelivery: null,
            } as never,
          ],
        };
        const delegated = current;
        current = {
          ...current,
          runs: [{ ...completedParent, status: "running" }],
          subagents: [],
        };
        onInterrupt = () => {
          current = delegated;
        };
        const subRunning = yield* store.transitionRun({
          runId: subRun.id,
          expectedStatus: "queued",
          expectedVersion: subRun.version,
          patch: { status: "agent_running", executorRunId: completedParent.id },
        });
        const subStopping = yield* verification.cancel({
          runId: subRunning.id,
          expectedVersion: subRunning.version,
          action: "stop",
        });
        assert.equal(subStopping.run.status, "stopping");
        assert.isTrue(yield* guard(current.thread));
        current = { ...current, subagents: [] };
        assert.equal((yield* settled(subRunning.id)).status, "cancelled");

        // Deadline expiration with maxAttempts=1 and unsettled executor keeps ownership in stopping until settled,
        // and repeated requirement edits while stopping do not strand settleStop.
        const dlItem = (yield* create(service, "deadline-stopping")).item;
        const dlRun = yield* service.beginVerification({
          ...verificationInput(dlItem, "deadline-stopping"),
          spec: { ...spec, budget: { ...spec.budget, maxAttempts: 1 } },
          deadlineAt: DateTime.formatIso(
            DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - 1_000),
          ),
          threadId: current.thread.id,
        });
        current = {
          ...current,
          thread: {
            ...current.thread,
            verificationRun: { workItemId: dlItem.id, runId: dlRun.id },
          },
          runs: [
            {
              ...projection(current.thread.id).runs[0]!,
              id: RunId.make("deadline-still-running"),
              status: "running",
            },
          ],
        };
        yield* store.transitionRun({
          runId: dlRun.id,
          expectedStatus: "queued",
          expectedVersion: dlRun.version,
          patch: { status: "agent_running", executorRunId: RunId.make("deadline-still-running") },
        });
        stuckStop = true;
        yield* verification.recover;
        const dlStopping = (yield* verification.subscribeRun({ runId: dlRun.id }).pipe(
          Stream.filter(({ run }) => run.status === "stopping"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        )).run;
        assert.equal(dlStopping.status, "stopping");
        assert.equal(dlStopping.latestReasonCode, "budget_exhausted");
        assert.isTrue(yield* guard(current.thread));
        const editedOnce = yield* service.mutate({
          ...createInput("edit-while-stopping-1"),
          type: "update",
          id: dlItem.id,
          expectedVersion: (yield* service.get(dlItem.id)).version,
          description: "edit-1",
        });
        const versionAfterEdit1 = (yield* store.getRun(dlRun.id))!.version;
        yield* service.mutate({
          ...createInput("edit-while-stopping-2"),
          type: "update",
          id: dlItem.id,
          expectedVersion: editedOnce.item.version,
          description: "edit-2",
        });
        assert.equal((yield* store.getRun(dlRun.id))!.version, versionAfterEdit1);
        stuckStop = false;
        current = { ...current, runs: [] };
        const dlCancelled = yield* settled(dlRun.id);
        assert.equal(dlCancelled.status, "cancelled");
        assert.equal(dlCancelled.latestReasonCode, "spec_changed");

        // Resuming an agent_loop paused on protected_path_changed with an unchanged worktree must
        // advance into rework with Protected path feedback instead of looping in checkpoint_wait.
        const protectedSpec = {
          ...spec,
          protectedPaths: [{ repoKey: ".", pattern: "protected.txt" }],
        };
        const protectedApproved = yield* Approvals.approvalIdentity({
          projectId,
          spec: protectedSpec,
        });
        yield* sql`
          INSERT INTO verification_command_approvals (project_id, repo_identities_hash, digest_version, spec_hash, spec_json, approved_at)
          VALUES (${protectedApproved.projectId}, ${protectedApproved.repoIdentitiesHash}, ${protectedApproved.digestVersion}, ${protectedApproved.specHash}, ${JSON.stringify(protectedApproved.frozenSpec)}, ${approvedAt})
        `;
        const protItem = (yield* create(service, "protected-resume")).item;
        touchProtectedOnce = true;
        addLiveAnswerOnce = true;
        nextTurnStatus = "completed";
        const protStarted = yield* verification.start({
          commandId: command("start-protected-resume"),
          workItemId: protItem.id,
          specRevision: 1,
          spec: protectedSpec,
          participant: verificationInput(protItem, "start-protected-resume").participant!,
        });
        const protPaused = yield* settled(protStarted.run.id);
        assert.equal(protPaused.status, "paused");
        assert.equal(protPaused.latestReasonCode, "protected_path_changed");
        const resumedProtected = yield* verification.resume({
          runId: protPaused.id,
          expectedVersion: protPaused.version,
          action: "resume",
        });
        assert.equal(resumedProtected.run.status, "agent_running");
        assert.equal(resumedProtected.run.attemptCount, 1);
        const protPassed = yield* settled(protPaused.id);
        assert.equal(protPassed.status, "passed");
        assert.include(sentTexts.at(-1)!, "Protected path:");

        // Persisted non-ready checkpoint pauses with checkpoint_unavailable; resume must dispatch a
        // fresh :r1 retry turn instead of looping on the same failed checkpoint.
        const ckptItem = (yield* create(service, "failed-ckpt-resume")).item;
        failCheckpointOnce = true;
        nextTurnStatus = "completed";
        const ckptStarted = yield* verification.start({
          commandId: command("start-failed-ckpt"),
          workItemId: ckptItem.id,
          specRevision: 1,
          spec,
          participant: verificationInput(ckptItem, "start-failed-ckpt").participant!,
        });
        const ckptPaused = yield* settled(ckptStarted.run.id);
        assert.equal(ckptPaused.status, "paused");
        assert.equal(ckptPaused.latestReasonCode, "checkpoint_unavailable");
        const beforeRetryCount = sentMessageIds.length;
        yield* verification.resume({
          runId: ckptPaused.id,
          expectedVersion: ckptPaused.version,
          action: "resume",
        });
        const ckptPassed = yield* settled(ckptPaused.id);
        assert.equal(ckptPassed.status, "passed");
        assert.equal(sentMessageIds.length, beforeRetryCount + 1);
        assert.isTrue(sentMessageIds.at(-1)!.endsWith(":r1"));

        // Any VerificationError flowing to persisted pauseMessage/decisionMessage must be sanitized.
        const secretItem = (yield* create(service, "sanitized-diagnostic")).item;
        launchErrorOnce = new VerificationError({
          code: "execution",
          reasonCode: "environment_blocked",
          message:
            "Gateway failed\nAuthorization: Bearer sk-secret-token-123456\nhttps://user:pass@example.com/api?token=topsecret",
        });
        const secretStarted = yield* verification.start({
          commandId: command("start-sanitized-diagnostic"),
          workItemId: secretItem.id,
          specRevision: 1,
          spec,
          participant: verificationInput(secretItem, "start-sanitized-diagnostic").participant!,
        });
        const secretPaused = yield* settled(secretStarted.run.id);
        assert.equal(secretPaused.status, "paused");
        assert.equal(secretPaused.latestReasonCode, "environment_blocked");
        assert.isNotNull(secretPaused.pauseMessage);
        assert.notInclude(secretPaused.pauseMessage!, "sk-secret-token-123456");
        assert.notInclude(secretPaused.pauseMessage!, "pass@example.com");
        assert.notInclude(secretPaused.pauseMessage!, "topsecret");
        assert.notInclude(secretPaused.pauseMessage!, "\n");
        const secretAttempts = (yield* verification.listAttempts({ runId: secretPaused.id }))
          .attempts;
        assert.equal(secretAttempts[0]?.decisionMessage, secretPaused.pauseMessage);

        // Revoking removes the approvals from inspectProject.
        const revokedAt = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
        yield* sql`
          UPDATE verification_command_approvals SET revoked_at = ${revokedAt}
          WHERE project_id = ${approved.projectId}
            AND repo_identities_hash = ${approved.repoIdentitiesHash}
            AND digest_version = ${approved.digestVersion}
            AND spec_hash IN (${approved.specHash}, ${protectedApproved.specHash})
        `;
        const afterRevoke = yield* verification.inspectProject({ projectId });
        assert.isUndefined(afterRevoke.approvedSpecs);
      }).pipe(Effect.provide(Verification.layer.pipe(Layer.provideMerge(dependencies))));
    }).pipe(Effect.provide(Layer.merge(SetupTracker.layer, setup().layer)), Effect.scoped),
);
