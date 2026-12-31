import { VerificationDispatchRun } from "./managedExecutionThread.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import {
  CommandId,
  PositiveInt,
  VerificationRunId,
  WorkItemId,
  EnvironmentId,
  EventId,
  IsoDateTime,
  MessageId,
  NodeId,
  type OrchestrationV2Command,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  TagId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as OpenCodeRuntime from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import * as OpenCode2Adapter from "@t3tools/provider-opencode/server/v2/adapter";
import * as OpenCode2Client from "@t3tools/provider-opencode/server/v2/OpenCode2Client";
import * as OpenCode2Server from "@t3tools/provider-opencode/server/v2/OpenCode2Server";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scheduler from "effect/Scheduler";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  makeMessage,
  makeProviderSession,
  makeProviderThread,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeSpanCollector } from "../testUtils/spanCollector.ts";
import {
  ThreadWorktreeRestore,
  WorktreeRecreateError,
} from "../workspace/restoreMissingWorktree.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { runOutcome } from "./RestartBackgroundNote.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

type TurnItemOf<Type extends OrchestrationV2TurnItem["type"]> = Extract<
  OrchestrationV2TurnItem,
  { readonly type: Type }
>;

type TurnItemFields<Item extends OrchestrationV2TurnItem> = Omit<
  Item,
  | "id"
  | "threadId"
  | "runId"
  | "nodeId"
  | "providerThreadId"
  | "providerTurnId"
  | "nativeItemRef"
  | "parentItemId"
  | "ordinal"
  | "status"
  | "title"
  | "startedAt"
  | "completedAt"
  | "updatedAt"
> &
  Partial<
    Pick<
      Item,
      | "runId"
      | "nodeId"
      | "providerThreadId"
      | "providerTurnId"
      | "nativeItemRef"
      | "parentItemId"
      | "ordinal"
      | "status"
      | "title"
      | "startedAt"
      | "completedAt"
      | "updatedAt"
    >
  >;

function makeTurnItem<Type extends OrchestrationV2TurnItem["type"]>(
  threadId: ThreadId,
  itemId: TurnItemId,
  now: DateTime.Utc,
  fields: { readonly type: Type } & TurnItemFields<TurnItemOf<Type>>,
): TurnItemOf<Type> {
  const status = fields.status ?? "completed";
  return {
    id: itemId,
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status,
    title: null,
    startedAt: now,
    completedAt: status === "running" ? null : now,
    updatedAt: now,
    ...fields,
  } as TurnItemOf<Type>;
}

const driver = ProviderDriverKind.make("codex");
const codexInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" };

const makeStubAdapter = (
  instanceId: ProviderInstanceId,
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("ThreadManagementService test does not execute provider turns"),
});

const makeLayer = (options?: {
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly worktreeRestore?: Layer.Layer<ThreadWorktreeRestore>;
  readonly agentScope?: Layer.Layer<never>;
  readonly runEffectWorker?: boolean;
}) => {
  const layerDb = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.layerTest(options?.settings);
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-management-test" },
    ProviderAdapterRegistry.layerFromAdapters(
      options?.adapters ?? [makeStubAdapter(codexInstanceId)],
    ),
    {
      databaseLayer: layerDb,
      runEffectWorker: options?.runEffectWorker ?? false,
      ...(options?.settings === undefined ? {} : { settings: options.settings }),
    },
  );
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDb));
  const layerMgmt =
    options?.worktreeRestore === undefined
      ? Layer.fresh(ThreadManagementService.layer).pipe(
          Layer.provide(Layer.mergeAll(layerCore, layerReceipts, layerSettings)),
        )
      : Layer.fresh(ThreadManagementService.layerWithLegacyImporter).pipe(
          Layer.provide(
            Layer.mergeAll(
              layerCore,
              layerReceipts,
              layerSettings,
              LegacyV1ThreadImporter.layer.pipe(Layer.provide(Layer.mergeAll(layerCore, layerDb))),
              options.worktreeRestore,
            ),
          ),
        );
  const base = Layer.mergeAll(layerDb, layerCore, layerReceipts, layerSettings, layerMgmt).pipe(
    Layer.provideMerge(NodeCrypto.layer),
  );
  return options?.agentScope === undefined ? base : base.pipe(Layer.provide(options.agentScope));
};

it("stamps authoritative provenance on commands that create threads or messages", () => {
  const command: OrchestrationV2Command = {
    type: "thread.create",
    createdBy: "agent",
    creationSource: "mcp",
    commandId: CommandId.make("command:thread-management:create"),
    threadId: ThreadId.make("thread:thread-management:create"),
    projectId: ProjectId.make("project:thread-management"),
    title: "Thread management",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    linkOrigin: { sessionId: "forged", label: "Somewhere else" },
    delegatedFrom: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      threadId: ThreadId.make("thread:elsewhere"),
      title: "Somewhere else",
    },
    initialMessage: {
      messageId: MessageId.make("message:thread-management:forged"),
      text: "Forged",
      attachments: [],
    },
    verificationRun: {
      runId: VerificationRunId.make("verification"),
      workItemId: WorkItemId.make("work"),
    },
    workflowRun: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      runId: "run-1",
      workflow: "fix",
      step: "write",
    },
    scratchTags: {
      tagIds: [TagId.make("tag-forged")],
      source: "manual",
      updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    },
  };

  const stamped = ThreadManagementService.withCreationProvenance(command, {
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).toMatchObject({ createdBy: "user", creationSource: "web" });
  expect(stamped).not.toHaveProperty("linkOrigin");
  expect(stamped).not.toHaveProperty("delegatedFrom");
  expect(stamped).not.toHaveProperty("initialMessage");
  expect(stamped).not.toHaveProperty("workflowRun");
  expect(stamped).not.toHaveProperty("verificationRun");
  expect(stamped).not.toHaveProperty("scratchTags");
});

it("strips contextFork from client-dispatched delegated_task.request", () => {
  const command: OrchestrationV2Command = {
    type: "delegated_task.request",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make("command:thread-management:delegated-request"),
    parentThreadId: ThreadId.make("thread:thread-management:delegated-parent"),
    parentRunId: RunId.make("run:thread-management:delegated-parent"),
    parentNodeId: NodeId.make("node:thread-management:delegated-parent"),
    task: "Forged context fork",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    contextFork: {
      mode: "fork_parent",
      sourceThreadId: ThreadId.make("thread:thread-management:delegated-parent"),
      maxTokens: 8_000,
    },
  };

  const stamped = ThreadManagementService.withCreationProvenance(command, {
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).toMatchObject({ createdBy: "user", creationSource: "web" });
  expect(stamped).not.toHaveProperty("contextFork");
});

it.effect(
  "refuses continuation dispatch on a project-disabled instance but allows replaying an accepted command",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const layer = makeLayer({
      adapters: [makeStubAdapter(instanceId)],
      settings: {
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      },
    });

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:chokepoint:create"),
        threadId,
        projectId,
        title: "Chokepoint",
        modelSelection: { instanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const error = yield* Effect.flip(
        threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:chokepoint:disabled"),
          threadId,
          messageId: MessageId.make("message:chokepoint:disabled"),
          text: "Background task completed.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        }),
      );
      expect(error).toBeInstanceOf(
        ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
      );
      expect(error).toMatchObject({ projectId, instanceId });
      expect((yield* orchestrator.getThreadProjection(threadId)).runs).toHaveLength(0);

      const replayCommandId = CommandId.make("command:chokepoint:replay");
      yield* receipts.insertIfAbsent({
        commandId: replayCommandId,
        threadId,
        commandType: "message.dispatch",
        acceptedAt: yield* DateTime.now,
        resultSequence: 1,
        status: "accepted",
        error: null,
      });

      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: replayCommandId,
        threadId,
        messageId: MessageId.make("message:chokepoint:replay"),
        text: "Replay accepted.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }).pipe(Effect.provide(layer));
  },
);

it.effect("only the owning verification run can send a turn or change workspace while paused", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const engine = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:verification");
    const verificationRun = {
      runId: VerificationRunId.make("verification"),
      workItemId: WorkItemId.make("item"),
    };
    yield* sql`INSERT INTO verification_runs (id,request_key,work_item_id,project_id,repo_identities_hash,mode,spec_revision,digest_version,spec_hash,frozen_spec_json,status,deadline_at,started_at,updated_at) VALUES ('verification','request','item','project','repos','agent_loop',1,1,'spec','{}','paused','end','start','start')`;
    yield* engine.dispatch({
      type: "thread.create",
      threadId,
      commandId: CommandId.make("verification:create"),
      verificationRun,
      projectId: ProjectId.make("project"),
      title: "Verification",
      modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "agent",
      creationSource: "server",
    });
    const shell = yield* engine.getThreadShell(threadId);
    expect(shell?.verificationRun).toEqual(verificationRun);
    expect(shell?.lineage.workflowStep).not.toBe(true);
    const send = {
      type: "message.dispatch",
      commandId: CommandId.make("verification:send"),
      threadId,
      messageId: MessageId.make("verification:message"),
      text: "Rework",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    } as const;
    expect(yield* Effect.isFailure(engine.dispatch(send))).toBe(true);
    expect(
      yield* Effect.isFailure(
        engine.dispatch({
          type: "thread.delete",
          threadId,
          commandId: CommandId.make("verification:delete"),
        }),
      ),
    ).toBe(true);
    const change = {
      type: "thread.metadata.update",
      threadId,
      commandId: CommandId.make("verification:change"),
      branch: "new-branch",
    } as const;
    expect(yield* Effect.isFailure(engine.dispatch(change))).toBe(true);
    const dispatched = yield* engine
      .dispatch(send)
      .pipe(Effect.provideService(VerificationDispatchRun, verificationRun.runId));
    const parentRunId = dispatched.storedEvents.find((entry) => entry.event.runId !== null)?.event
      .runId;
    const wakeup = {
      ...send,
      commandId: CommandId.make("verification:delegated-wakeup"),
      messageId: MessageId.make("verification:delegated-wakeup"),
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
      delegatedCompletion: {
        parentRunId: parentRunId ?? RunId.make("run:parent"),
        generation: PositiveInt.make(1),
        taskIds: [NodeId.make("task")],
      },
    } as const;
    const wakeupError = yield* Effect.flip(engine.dispatch(wakeup));
    expect(String(wakeupError.cause)).toContain("Delegated completion delivery");
    yield* sql`UPDATE verification_runs SET status='passed'`;
    yield* engine.dispatch(change);
  }).pipe(Effect.provide(makeLayer())),
);

const startRunningTurn = Effect.fn(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`${threadId}:first`),
    threadId,
    messageId: MessageId.make(`${threadId}:first`),
    text: "Running turn",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
  const projection = yield* orchestrator.getThreadProjection(threadId);
  const run = projection.runs[0]!;
  const now = yield* DateTime.now;
  const providerThreadId = run.providerThreadId ?? ProviderThreadId.make(`${threadId}:pt`);
  yield* eventSink.write({
    events: [
      {
        id: EventId.make(`${threadId}:run-running`),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "running", startedAt: now },
      },
      {
        id: EventId.make(`${threadId}:turn-running`),
        type: "provider-turn.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make(`${threadId}:turn`),
          providerThreadId,
          nodeId: run.rootNodeId!,
          runAttemptId: run.activeAttemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      },
    ],
  });
  return { run: { ...run, status: "running" as const, startedAt: now }, now };
});

it.effect.each([
  { label: "fails a send that starts a turn", running: false },
  { label: "still steers a running turn", running: true },
  { label: "fails a fresh send while a turn runs", running: true, extra: { freshContext: true } },
  {
    label: "fails an output-schema send while a turn runs",
    running: true,
    extra: { outputSchema: { type: "object" } },
  },
])("sendToThread with an unrecoverable missing worktree $label", ({ running, extra }) => {
  const projectId = ProjectId.make(`project:worktree-gone:${running}`);
  const threadId = ThreadId.make(`thread:worktree-gone:${running}`);
  const layer = makeLayer({
    worktreeRestore: Layer.succeed(ThreadWorktreeRestore, {
      takeRecreated: () => Effect.undefined,
      restoreLeased: () => Effect.void,
      restore: () =>
        Effect.fail(
          new WorktreeRecreateError({
            worktreePath: "/worktrees/gone",
            branch: "t3/gone",
            cause: new Error("branch_checked_out_in_worktree"),
          }),
        ),
    }),
  });

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId,
      title: "Missing worktree",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "t3/gone",
      worktreePath: "/worktrees/gone",
      createdBy: "user",
      creationSource: "web",
    });

    if (running) {
      yield* startRunningTurn(threadId);
    }

    const result = yield* Effect.result(
      threads.sendToThread({
        projectId,
        threadId,
        commandId: CommandId.make(`${threadId}:send`),
        messageId: MessageId.make(`${threadId}:send`),
        text: "Reply with ok.",
        attachments: [],
        mode: "auto",
        ...extra,
        createdBy: "agent",
        creationSource: "mcp",
      }),
    );

    const steers = running && extra === undefined;
    if (steers) {
      expect(result._tag).toBe("Success");
    } else {
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure._tag).toBe("ThreadManagementWorktreeRestoreError");
      }
    }
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  {
    label: "an idle thread starting a notification run",
    mode: "queue" as const,
    running: false,
    expected: "started" as const,
  },
  {
    label: "a notification queued behind a running turn",
    mode: "queue" as const,
    running: true,
    expected: "queued" as const,
  },
])(
  "sendToThread recognizes the derived notification turn item for $label",
  ({ mode, running, expected }) => {
    const projectId = ProjectId.make(`project:notification-item:${running}`);
    const threadId = ThreadId.make(`thread:notification-item:${running}`);
    const messageId = MessageId.make(`message:notification-item:${running}`);
    const layer = makeLayer();

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId,
        title: "Notification item",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      if (running) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:first`),
          threadId,
          messageId: MessageId.make(`${threadId}:first`),
          text: "Running turn",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const run = projection.runs[0]!;
        const now = yield* DateTime.now;
        const providerThreadId = run.providerThreadId ?? ProviderThreadId.make(`${threadId}:pt`);
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}:run-running`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "running", startedAt: now },
            },
            {
              id: EventId.make(`${threadId}:turn-running`),
              type: "provider-turn.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: {
                id: ProviderTurnId.make(`${threadId}:turn`),
                providerThreadId,
                nodeId: run.rootNodeId!,
                runAttemptId: run.activeAttemptId,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
      }

      const result = yield* threads.sendToThread({
        projectId,
        threadId,
        commandId: CommandId.make(`${threadId}:notify`),
        messageId,
        text: "Run completed",
        attachments: [],
        notification: {
          source: { kind: "monitor" },
          outcome: "completed",
          summary: "Run completed",
        },
        mode,
        createdBy: "agent",
        creationSource: "server",
      });
      expect(result.delivery).toBe(expected);
      if (!running) {
        expect(result.turnItem?.type).toBe("notification");
      }
    }).pipe(Effect.provide(layer));
  },
);

it.effect("sendToThread steer starts one turn when no turn is running", () => {
  const projectId = ProjectId.make("project:steer-idle");
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const create = (threadId: ThreadId) =>
      orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId,
        title: "Steer",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
    const send = (threadId: ThreadId, mode: "steer" | "restart", key: string) =>
      threads.sendToThread({
        projectId,
        threadId,
        commandId: CommandId.make(`${threadId}:${key}`),
        messageId: MessageId.make(`${threadId}:${key}`),
        text: key,
        attachments: [],
        mode,
        createdBy: "agent",
        creationSource: "mcp",
      });

    const idle = ThreadId.make("thread:steer-idle");
    yield* create(idle);
    expect((yield* Effect.flip(send(idle, "restart", "restart")))._tag).toBe(
      "ThreadManagementNoSteerableRunError",
    );
    const started = yield* send(idle, "steer", "steer");
    expect(started.delivery).toBe("started");
    const retried = yield* send(idle, "steer", "steer");
    expect(retried).toMatchObject({ delivery: "started", dispatch: { replayed: true } });
    expect(retried.run.id).toBe(started.run.id);
    // The new turn has not reached its provider, so the next steer waits behind it.
    expect((yield* send(idle, "steer", "second")).delivery).toBe("queued");
    const projection = yield* orchestrator.getThreadProjection(idle);
    expect(projection.messages.map((message) => message.text)).toEqual(["steer", "second"]);

    // The turn is stopped after the send picks it and before the dispatch takes the thread lock.
    const ending = ThreadId.make("thread:steer-ending");
    yield* create(ending);
    const { run, now } = yield* startRunningTurn(ending);
    const getThreadRecords = orchestrator.getThreadRecords;
    vi.spyOn(orchestrator, "getThreadRecords").mockImplementationOnce(
      (...args: Parameters<typeof getThreadRecords>) =>
        getThreadRecords(...args).pipe(
          Effect.tap(() =>
            eventSink
              .write({
                events: [
                  {
                    id: EventId.make(`${ending}:run-interrupted`),
                    type: "run.updated",
                    threadId: ending,
                    runId: run.id,
                    occurredAt: now,
                    payload: { ...run, status: "interrupted", completedAt: now },
                  },
                ],
              })
              .pipe(Effect.orDie),
          ),
        ),
    );
    const late = yield* send(ending, "steer", "late");
    expect(late.delivery).toBe("started");
    expect(late.run.id).not.toBe(run.id);
  }).pipe(Effect.provide(makeLayer()));
});

it.effect(
  "waitForThread waits past an ended run for delegated work, not for an independent queued message",
  () => {
    const projectId = ProjectId.make("project:thread-management:wait");
    const parentId = ThreadId.make("thread:thread-management:wait-parent");
    const { ended, tracer } = makeSpanCollector();
    const layer = makeLayer();

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const now = yield* DateTime.now;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("wait:parent:create"),
        threadId: parentId,
        projectId,
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("wait:parent:first"),
        threadId: parentId,
        messageId: MessageId.make("wait:parent:first"),
        text: "Delegate work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("wait:parent:queued"),
        threadId: parentId,
        messageId: MessageId.make("wait:parent:queued"),
        text: "Independent queued send",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const firstRun = (yield* orchestrator.getThreadProjection(parentId)).runs[0]!;

      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("wait:delegate"),
        parentThreadId: parentId,
        parentRunId: firstRun.id,
        parentNodeId: firstRun.rootNodeId!,
        task: "Do child work",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const parentAfterDelegate = yield* orchestrator.getThreadProjection(parentId);
      const subagent = parentAfterDelegate.subagents[0]!;
      const childId = subagent.childThreadId!;

      // Parent's first run completes while its delegated child is still running.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("wait:parent:run1-complete"),
            type: "run.updated",
            threadId: parentId,
            runId: firstRun.id,
            occurredAt: now,
            payload: { ...firstRun, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });

      // Waiting with untilDelegatedWorkSettled stays open while the child is still running.
      const wait = threads.waitForThread({
        projectId,
        threadId: parentId,
        runId: firstRun.id,
        untilDelegatedWorkSettled: true,
        timeoutMs: 60_000,
      });
      const waiter = yield* wait.pipe(Effect.forkChild);
      yield* TestClock.adjust("50 millis");
      expect(waiter.pollUnsafe()).toBeUndefined();

      // Hold a second wait's read after it saw the child still running.
      const getThreadRecords = orchestrator.getThreadRecords;
      const sawRunning = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const reads = vi
        .spyOn(orchestrator, "getThreadRecords")
        .mockImplementation((threadId, fields, options) => {
          const read = getThreadRecords(threadId, fields, options);
          return fields.includes("subagents") && !Deferred.isDoneUnsafe(sawRunning)
            ? read.pipe(
                Effect.tap(() =>
                  Deferred.succeed(sawRunning, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                  ),
                ),
              )
            : read;
        });
      yield* Effect.addFinalizer(() => Effect.sync(() => reads.mockRestore()));
      const readingWaiter = yield* wait.pipe(Effect.forkChild);
      yield* Deferred.await(sawRunning);

      // Completing the delegated child (without finishing the unrelated queued run) resolves the wait.
      const childRun = (yield* orchestrator.getThreadProjection(childId)).runs[0]!;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("wait:child:complete"),
            type: "run.updated",
            threadId: childId,
            runId: childRun.id,
            occurredAt: now,
            payload: { ...childRun, status: "completed", completedAt: now },
          },
          {
            id: EventId.make("wait:task:complete"),
            type: "subagent.updated",
            threadId: parentId,
            runId: firstRun.id,
            occurredAt: now,
            payload: {
              ...subagent,
              status: "completed",
              result: "Done",
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("wait:task:dispose"),
        parentThreadId: parentId,
        taskId: subagent.id,
      });

      // No later event would wake this wait, so it must not decide from the held read.
      const lateWaiter = yield* wait.pipe(
        // Runs it up to the held read before the release.
        Effect.provideService(Scheduler.MaxOpsBeforeYield, Number.POSITIVE_INFINITY),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(release, undefined);

      for (const fiber of [waiter, readingWaiter, lateWaiter]) {
        expect(yield* Fiber.join(fiber)).toMatchObject({
          timedOut: false,
          run: { id: firstRun.id, status: "completed" },
          resultRun: { id: firstRun.id },
        });
      }

      // Once the work settles, two simultaneous waits need one delegated work read.
      reads.mockClear();
      yield* Effect.all([wait, wait], { concurrency: "unbounded" }).pipe(
        Effect.provideService(Scheduler.MaxOpsBeforeYield, Number.POSITIVE_INFINITY),
      );
      expect(reads.mock.calls.filter(([, fields]) => fields.includes("subagents"))).toHaveLength(1);

      const waitSpans = ended.filter(
        (span) => span.name === "ThreadManagementService.waitForThread",
      );
      expect(
        waitSpans.filter((span) => span.attributes.get("t3.trace.long_lived") === true).length,
      ).toBeGreaterThanOrEqual(1);
      expect(
        waitSpans.filter((span) => span.attributes.get("t3.trace.long_lived") === undefined).length,
      ).toBeGreaterThanOrEqual(1);
    }).pipe(Effect.withTracer(tracer), Effect.provide(layer));
  },
);

/** A queued message that Send now moved into the running turn, and named waits on it. */
const promotedMessage = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const thread = makeThread(ThreadId.make("thread:promoted"), now);
  const active = makeRun(thread.id, RunId.make("active"), now, { status: "running" });
  const original = makeRun(thread.id, RunId.make("original"), now, {
    ordinal: 2,
    status: "cancelled",
    startedAt: null,
    completedAt: now,
  });
  const message = makeMessage(thread.id, original.userMessageId, now, {
    role: "user",
    runId: active.id,
  });
  const steer = {
    id: IdAllocator.derive.userTurnItem({ messageId: message.id }),
    type: "user_message",
    threadId: thread.id,
    runId: active.id,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "pending",
    title: null,
    createdBy: "user",
    creationSource: "web",
    messageId: message.id,
    inputIntent: "promoted_queued_to_steer",
    text: message.text,
    attachments: [],
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  } satisfies OrchestrationV2TurnItem;
  yield* sink.write({
    events: [
      threadCreatedEvent("thread", thread),
      runEvent("active", "run.created", active),
      runEvent("original", "run.created", original),
      messageUpdatedEvent("promoted", message),
      turnItemUpdatedEvent("steer", steer),
    ],
  });
  const wait = Effect.fnUntraced(function* (
    options: Pick<
      Parameters<typeof threads.waitForThread>[0],
      "questionCursor" | "untilDelegatedWorkSettled" | "untilStarted"
    > = {},
  ) {
    const waiter = yield* threads
      .waitForThread({
        threadId: thread.id,
        projectId: thread.projectId,
        runId: original.id,
        timeoutMs: 15_000,
        ...options,
      })
      .pipe(Effect.forkChild);
    yield* TestClock.adjust(0);
    return waiter;
  });
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const hasUnreadSteer = orchestrator.hasUnreadSteer;
  const sawUnread = yield* Deferred.make<void>();
  vi.spyOn(orchestrator, "hasUnreadSteer").mockImplementation((...args) =>
    hasUnreadSteer(...args).pipe(
      Effect.tap((unread) => (unread ? Deferred.succeed(sawUnread, undefined) : Effect.void)),
    ),
  );
  const retry = makeRun(active.threadId, RunId.make("retry"), now, {
    ordinal: 3,
    userMessageId: message.id,
    status: "queued",
  });
  const requeue = sink.write({
    events: [
      runEvent("retry", "run.created", retry),
      messageUpdatedEvent("requeued", { ...message, runId: retry.id }),
      turnItemUpdatedEvent("steer-requeued", {
        ...steer,
        runId: retry.id,
        inputIntent: "queued_turn",
      }),
    ],
  });
  const endHost = sink.write({
    events: [
      runEvent("active-done", "run.updated", { ...active, status: "completed", completedAt: now }),
    ],
  });
  const endRetry = sink.write({
    events: [
      runEvent("retry-done", "run.updated", {
        ...retry,
        status: "completed",
        startedAt: now,
        completedAt: now,
      }),
    ],
  });
  return {
    sink,
    now,
    active,
    steer,
    wait,
    retry,
    requeue,
    endHost,
    endRetry,
    sawUnread: Deferred.await(sawUnread),
  };
});

it.effect.each([
  { label: "", options: {} },
  { label: " when its question cursor changed", options: { questionCursor: "answered" } },
])("waitForThread holds an ended host for its unread promoted message$label", ({ options }) =>
  Effect.gen(function* () {
    const { wait, retry, requeue, endHost, endRetry, sawUnread } = yield* promotedMessage;
    yield* endHost;
    const waiter = yield* wait(options);
    const premature = yield* Effect.raceFirst(Fiber.join(waiter), sawUnread);
    expect(premature).toBeUndefined();
    yield* requeue;
    yield* endRetry;
    expect(yield* Fiber.join(waiter)).toMatchObject({ timedOut: false, run: { id: retry.id } });
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("waitForThread untilStarted settles on an ended host with an unread message", () =>
  Effect.gen(function* () {
    const { wait, active, endHost } = yield* promotedMessage;
    yield* endHost;
    const waiter = yield* wait({ untilStarted: true });
    yield* TestClock.adjust(15_000);
    expect(yield* Fiber.join(waiter)).toMatchObject({ timedOut: false, run: { id: active.id } });
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("waitForThread sees a declined promoted message cancelled while its host runs", () =>
  Effect.gen(function* () {
    const { sink, now, wait, retry, requeue } = yield* promotedMessage;
    const waiter = yield* wait();
    yield* requeue;
    yield* sink.write({
      events: [
        runEvent("retry-cancelled", "run.updated", {
          ...retry,
          status: "cancelled",
          completedAt: now,
        }),
      ],
    });
    expect(yield* Fiber.join(waiter)).toMatchObject({
      timedOut: false,
      run: { id: retry.id, status: "cancelled" },
    });
  }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "waitForThread follows a promoted message back to the queue when steering is declined",
  () =>
    Effect.gen(function* () {
      const { wait, retry, requeue, endHost, endRetry } = yield* promotedMessage;
      const waiter = yield* wait({ untilDelegatedWorkSettled: true });
      yield* requeue;
      yield* endHost;
      yield* endRetry;
      const waited = yield* Fiber.join(waiter);
      expect(waited.run?.id).toBe(retry.id);
      expect(waited.resultRun?.id).toBe(retry.id);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect.each([{ read: true }, { read: false }])(
  "a restart holds a steer for resending only when its provider has no record of it ($read)",
  ({ read }) =>
    Effect.gen(function* () {
      const { sink, now, active, steer } = yield* promotedMessage;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const providerThread = makeProviderThread(
        active.threadId,
        ProviderThreadId.make("provider-thread:cut"),
        now,
      );
      yield* sink.write({
        commandId: CommandId.make("command:runtime-reconcile:cut"),
        events: [
          providerThreadUpdatedEvent("cut-provider-thread", providerThread),
          turnItemUpdatedEvent("cut-steer", {
            ...steer,
            providerThreadId: providerThread.id,
            providerTurnId: ProviderTurnId.make("turn:cut"),
          }),
          runEvent("cut", "run.updated", {
            ...active,
            providerThreadId: providerThread.id,
            status: "cancelled",
            completedAt: now,
          }),
        ],
      });

      yield* orchestrator.recoverDelegatedTasks;

      const { runs, turnItems } = yield* orchestrator.getThreadProjection(active.threadId);
      expect(runs.filter((run) => run.queueHeld === true)).toHaveLength(read ? 0 : 1);
      expect(turnItems.find((item) => item.id === steer.id)).toMatchObject(
        read ? { runId: active.id, status: "completed" } : { inputIntent: "queued_turn" },
      );
    }).pipe(
      Effect.provide(
        makeLayer({
          adapters: [
            {
              ...makeStubAdapter(codexInstanceId),
              readSteers: ({ steers }) =>
                Effect.succeed(
                  read
                    ? steers.flatMap((steer) =>
                        steer.providerTurnId === "turn:cut" ? [steer.messageId] : [],
                      )
                    : [],
                ),
            },
          ],
        }),
      ),
    ),
);

it.effect("waitForThread settles once Stop discards the promoted message's unread steer", () =>
  Effect.gen(function* () {
    const { sink, now, active, steer, wait, sawUnread } = yield* promotedMessage;
    const waiter = yield* wait({ untilDelegatedWorkSettled: true });
    yield* sink.write({
      events: [
        runEvent("active-stopped", "run.updated", {
          ...active,
          status: "interrupted",
          completedAt: now,
        }),
      ],
    });
    yield* sawUnread;
    yield* sink.write({
      events: [
        turnItemUpdatedEvent("steer-discarded", {
          ...steer,
          status: "cancelled",
          completedAt: now,
        }),
      ],
    });
    const waited = yield* Fiber.join(waiter);
    expect(waited).toMatchObject({ timedOut: false, resultRun: { id: active.id } });
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("waitForThread returns the result of the turn that answered a cut run's question", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread:cut-question"), now);
    const cut = makeRun(thread.id, RunId.make("cut"), now, {
      status: "cancelled",
      completedAt: now,
      outputSchema: { type: "object" },
    });
    const requestId = RuntimeRequestId.make("request:color");
    const nodeId = NodeId.make("node:color");
    yield* sink.write({
      events: [
        threadCreatedEvent("thread", thread),
        runEvent("cut", "run.created", cut),
        {
          id: EventId.make("question-node"),
          type: "node.updated",
          threadId: thread.id,
          runId: cut.id,
          nodeId,
          occurredAt: now,
          payload: {
            id: nodeId,
            threadId: thread.id,
            runId: cut.id,
            parentNodeId: null,
            rootNodeId: nodeId,
            kind: "user_input_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make("question-request"),
          type: "runtime-request.updated",
          threadId: thread.id,
          nodeId,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        },
        turnItemUpdatedEvent(
          "question",
          makeTurnItem(thread.id, TurnItemId.make("question"), now, {
            type: "user_input_request",
            runId: cut.id,
            nodeId,
            status: "waiting",
            completedAt: null,
            requestId,
            questions: [{ id: "color", header: "Color", question: "Which color?", options: [] }],
          }),
        ),
      ],
    });
    const wait = threads.waitForThread({
      threadId: thread.id,
      projectId: thread.projectId,
      runId: cut.id,
      timeoutMs: 15_000,
    });
    const unanswered = yield* wait.pipe(Effect.forkChild);
    yield* TestClock.adjust(15_000);
    expect(yield* Fiber.join(unanswered)).toMatchObject({ timedOut: true, run: { id: cut.id } });

    const waiter = yield* wait.pipe(Effect.forkChild);
    yield* TestClock.adjust(0);
    yield* orchestrator.dispatch({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer"),
      threadId: thread.id,
      requestId,
      answers: { color: "Teal" },
    });
    const { runId } = yield* threads.submitRunOutput({
      threadId: thread.id,
      commandId: CommandId.make("submit"),
      json: '{"color":"Teal"}',
    });
    expect(runId).not.toBe(cut.id);
    const answer = (yield* orchestrator.getThreadProjection(thread.id)).runs.find(
      (run) => run.id === runId,
    )!;
    yield* sink.write({
      events: [
        runEvent("answer-done", "run.updated", {
          ...answer,
          status: "completed",
          startedAt: now,
          completedAt: now,
        }),
      ],
    });
    expect(yield* Fiber.join(waiter)).toMatchObject({
      timedOut: false,
      run: { id: runId, status: "completed", output: { value: { color: "Teal" } } },
    });
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("waitForThread leaves a cut run when its answer was steered into another run", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread:steered-answer"), now);
    const outputSchema = { type: "object" };
    const cut = makeRun(thread.id, RunId.make("cut"), now, {
      status: "cancelled",
      completedAt: now,
      outputSchema,
    });
    const other = makeRun(thread.id, RunId.make("other"), now, {
      ordinal: 2,
      completedAt: now,
      outputSchema,
      output: { value: { count: 3 }, submittedAt: DateTime.formatIso(now) },
    });
    const requestId = RuntimeRequestId.make("request:color");
    yield* sink.write({
      events: [
        threadCreatedEvent("thread", thread),
        runEvent("cut", "run.created", cut),
        runEvent("other", "run.created", other),
        turnItemUpdatedEvent(
          "question",
          makeTurnItem(thread.id, TurnItemId.make("question"), now, {
            type: "user_input_request",
            runId: cut.id,
            requestId,
            questions: [{ id: "color", header: "Color", question: "Which color?", options: [] }],
          }),
        ),
        messageUpdatedEvent(
          "answer",
          makeMessage(thread.id, MessageId.make(`async-answer:${requestId}`), now, {
            role: "user",
            runId: other.id,
          }),
        ),
      ],
    });
    const waited = yield* threads.waitForThread({
      threadId: thread.id,
      projectId: thread.projectId,
      runId: cut.id,
      timeoutMs: 15_000,
    });
    expect(waited).toMatchObject({ timedOut: false, run: { id: cut.id, status: "cancelled" } });
  }).pipe(Effect.provide(makeLayer())),
);

// The first run awaits a command that a later message's run leaves open.
const awaitedCommandBeforeLaterRun = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const sink = yield* EventSink.EventSinkV2;
  const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
  const now = yield* DateTime.now;
  const thread = makeThread(ThreadId.make("thread:restart-wait"), now);
  const session = makeProviderSession(ProviderSessionId.make("session:restart-wait"), now);
  const providerThreadId = ProviderThreadId.make("provider-thread:restart-wait");
  const awaiting = makeRun(thread.id, RunId.make("awaiting"), now, { providerThreadId });
  const later = makeRun(thread.id, RunId.make("later"), now, { ordinal: 2, providerThreadId });
  yield* sink.write({
    events: [
      threadCreatedEvent("thread", thread),
      {
        id: EventId.make("session"),
        type: "provider-session.attached",
        threadId: thread.id,
        driver: session.driver,
        providerInstanceId: session.providerInstanceId,
        occurredAt: now,
        payload: session,
      },
      ...[awaiting, later].flatMap((run) => [
        runEvent(`run:${run.id}`, "run.created", run),
        messageUpdatedEvent(
          `message:${run.id}`,
          makeMessage(thread.id, run.userMessageId, now, { role: "user", runId: run.id }),
        ),
      ]),
      providerThreadUpdatedEvent(
        "roster",
        makeProviderThread(thread.id, providerThreadId, now, {
          providerSessionId: session.id,
          nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
          lastRunOrdinal: 2,
          pendingBackgroundTasks: [
            { taskId: "build", kind: "command", awaited: true, runId: awaiting.id },
          ],
        }),
      ),
    ],
  });
  return { threads, sink, recovery, now, thread, providerThreadId, awaiting, later };
});

it.effect(
  "waitForThread holds a run whose awaited command a restart cut after a later message",
  () =>
    Effect.gen(function* () {
      const { threads, sink, recovery, now, thread, providerThreadId, awaiting, later } =
        yield* awaitedCommandBeforeLaterRun;
      const wait = threads.waitForThread({
        threadId: thread.id,
        projectId: thread.projectId,
        runId: awaiting.id,
        untilDelegatedWorkSettled: true,
        timeoutMs: 15_000,
      });
      const waiter = yield* wait.pipe(Effect.forkChild);
      yield* TestClock.adjust(0);

      yield* recovery.reconcile("startup");
      yield* TestClock.adjust(15_000);

      // The restart continuation, still to run, restarts the command and gives the final reply.
      const waited = yield* Fiber.join(waiter);
      expect(waited.resultRun?.id).toBeUndefined();
      expect(waited.timedOut).toBe(true);

      const continuation = makeRun(thread.id, RunId.make("continuation"), now, {
        ordinal: 3,
        providerThreadId,
        restartContinuationOfRunId: later.id,
      });
      yield* sink.commitCommand({
        commandId: CommandId.make("continued"),
        threadId: thread.id,
        commandType: "message.dispatch",
        acceptedAt: now,
        events: [runEvent("run:continuation", "run.created", continuation)],
        effects: [],
        cancelUnsettledEffects: {
          effectTypes: ["provider-runtime.continue"],
          reason: "The continuation ran.",
        },
      });
      expect((yield* wait).resultRun?.id).toBe(continuation.id);

      // Claude reports each stopped shell after resuming. Those wakes have no report of their own.
      const wakes = ["wake-1", "wake-2"].map((id, index) =>
        makeRun(thread.id, RunId.make(id), now, { ordinal: 4 + index, providerThreadId }),
      );
      const reply = (run: typeof continuation, text: string) =>
        turnItemUpdatedEvent(
          `reply:${run.id}`,
          makeTurnItem(thread.id, TurnItemId.make(`reply:${run.id}`), now, {
            type: "assistant_message",
            messageId: MessageId.make(`answer:${run.id}`),
            runId: run.id,
            text,
            streaming: false,
          }),
        );
      yield* sink.write({
        events: [
          reply(continuation, "FINAL"),
          ...wakes.flatMap((wake) => [
            runEvent(`run:${wake.id}`, "run.created", wake),
            messageUpdatedEvent(
              `message:${wake.id}`,
              makeMessage(thread.id, wake.userMessageId, now, {
                role: "user",
                runId: wake.id,
                notification: {
                  source: { kind: "background_task" },
                  outcome: "updated",
                  summary: "Background activity updated",
                },
              }),
            ),
          ]),
        ],
      });
      const named = yield* wait;
      yield* sink.write({ events: wakes.map((wake) => reply(wake, "  ")) });
      const waitUnscoped = threads.waitForThread({
        threadId: thread.id,
        projectId: thread.projectId,
        untilDelegatedWorkSettled: true,
        timeoutMs: 1000,
      });
      const unscoped = yield* waitUnscoped;
      expect([named.resultRun?.id, unscoped.resultRun?.id]).toEqual([
        continuation.id,
        continuation.id,
      ]);

      // A question steered into the last wake went unanswered; FINAL is not its answer.
      yield* sink.write({
        events: [
          messageUpdatedEvent(
            "steer",
            makeMessage(thread.id, MessageId.make("steer"), now, {
              role: "user",
              runId: RunId.make("wake-2"),
            }),
          ),
        ],
      });
      expect((yield* waitUnscoped).resultRun?.id).toBe("wake-2");
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "waitForThread names the reporting run when a delegated completion wake says nothing",
  () =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:silent-completion-wake"), now);
      const parent = makeRun(thread.id, RunId.make("parent"), now);
      const wake = makeRun(thread.id, RunId.make("wake"), now, { ordinal: 2 });
      yield* sink.write({
        events: [
          threadCreatedEvent("thread", thread),
          runEvent("run:parent", "run.created", parent),
          messageUpdatedEvent(
            "message:parent",
            makeMessage(thread.id, parent.userMessageId, now, { role: "user", runId: parent.id }),
          ),
          turnItemUpdatedEvent(
            "reply:parent",
            makeTurnItem(thread.id, TurnItemId.make("reply:parent"), now, {
              type: "assistant_message",
              messageId: MessageId.make("answer:parent"),
              runId: parent.id,
              text: "FINAL",
              streaming: false,
            }),
          ),
          runEvent("run:wake", "run.created", wake),
          messageUpdatedEvent(
            "message:wake",
            makeMessage(thread.id, wake.userMessageId, now, {
              role: "user",
              runId: wake.id,
              delegatedCompletion: {
                parentRunId: parent.id,
                generation: 1,
                taskIds: [NodeId.make("task")],
              },
            }),
          ),
        ],
      });
      const wait = (runId?: RunId) =>
        threads
          .waitForThread({
            threadId: thread.id,
            projectId: thread.projectId,
            ...(runId === undefined ? {} : { runId }),
            untilDelegatedWorkSettled: true,
            timeoutMs: 1000,
          })
          .pipe(Effect.map(({ resultRun }) => resultRun?.id));
      expect([yield* wait(parent.id), yield* wait()]).toEqual([parent.id, parent.id]);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "waitForThread untilOutput returns the result a restart's rerun submitted after a later message",
  () =>
    Effect.gen(function* () {
      const { threads, sink, recovery, now, thread, providerThreadId, awaiting, later } =
        yield* awaitedCommandBeforeLaterRun;
      const outputSchema = { required: ["built"] };
      yield* sink.write({
        events: [runEvent("run:asked", "run.updated", { ...awaiting, outputSchema })],
      });
      yield* recovery.reconcile("startup");
      const continuation = makeRun(thread.id, RunId.make("continuation"), now, {
        ordinal: 3,
        providerThreadId,
        restartContinuationOfRunId: later.id,
        outputSchema,
        status: "running",
        completedAt: null,
      });
      yield* sink.commitCommand({
        commandId: CommandId.make("continued"),
        threadId: thread.id,
        commandType: "message.dispatch",
        acceptedAt: now,
        events: [runEvent("run:continuation", "run.created", continuation)],
        effects: [],
        cancelUnsettledEffects: {
          effectTypes: ["provider-runtime.continue"],
          reason: "The continuation ran.",
        },
      });

      const startWait = threads
        .waitForThread({
          threadId: thread.id,
          projectId: thread.projectId,
          runId: awaiting.id,
          untilOutput: true,
          timeoutMs: 1000,
        })
        .pipe(Effect.forkChild);
      // A workflow step reads an unfinished rerun as a stopped turn, so a timeout names the asked run.
      const early = yield* startWait;
      yield* TestClock.adjust(1000);
      expect(yield* Fiber.join(early)).toMatchObject({ timedOut: true, run: { id: awaiting.id } });

      const waiter = yield* startWait;
      yield* TestClock.adjust(0);
      yield* sink.write({
        events: [
          runEvent("run:continuation:done", "run.updated", {
            ...continuation,
            status: "completed",
            completedAt: now,
            output: { value: { built: true }, submittedAt: DateTime.formatIso(now) },
          }),
        ],
      });
      yield* TestClock.adjust(1000);
      const waited = yield* Fiber.join(waiter);
      expect({ timedOut: waited.timedOut, output: waited.run?.output?.value }).toEqual({
        timedOut: false,
        output: { built: true },
      });
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "waitForThread answers for a finished run while a restart reruns an earlier run's command",
  () =>
    Effect.gen(function* () {
      const { threads, sink, recovery, now, thread, providerThreadId, awaiting, later } =
        yield* awaitedCommandBeforeLaterRun;
      yield* recovery.reconcile("startup");
      yield* sink.commitCommand({
        commandId: CommandId.make("continued"),
        threadId: thread.id,
        commandType: "message.dispatch",
        acceptedAt: now,
        events: [
          runEvent(
            "run:continuation",
            "run.created",
            makeRun(thread.id, RunId.make("continuation"), now, {
              ordinal: 3,
              providerThreadId,
              restartContinuationOfRunId: later.id,
              status: "running",
              completedAt: null,
            }),
          ),
        ],
        effects: [],
        cancelUnsettledEffects: {
          effectTypes: ["provider-runtime.continue"],
          reason: "The continuation ran.",
        },
      });

      const waiter = yield* threads
        .waitForThread({
          threadId: thread.id,
          projectId: thread.projectId,
          runId: later.id,
          untilDelegatedWorkSettled: true,
          timeoutMs: 1000,
        })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust(1000);
      const waited = yield* Fiber.join(waiter);
      expect({ timedOut: waited.timedOut, resultRun: waited.resultRun?.id }).toEqual({
        timedOut: false,
        resultRun: later.id,
      });
      expect(runOutcome(waited.resultRun!)).toBe("completed");

      // The rerun command finishes and wakes the agent, which reports for the earlier run.
      const wake = makeRun(thread.id, RunId.make("wake"), now, { ordinal: 4, providerThreadId });
      yield* sink.write({
        events: [
          runEvent(
            "run:continuation:done",
            "run.updated",
            makeRun(thread.id, RunId.make("continuation"), now, {
              ordinal: 3,
              providerThreadId,
              restartContinuationOfRunId: later.id,
            }),
          ),
          runEvent("run:wake", "run.created", wake),
          messageUpdatedEvent(
            "message:wake",
            makeMessage(thread.id, wake.userMessageId, now, {
              role: "user",
              runId: wake.id,
              notification: {
                source: { kind: "command" },
                outcome: "completed",
                summary: "Build finished",
              },
            }),
          ),
        ],
      });
      const resultFor = (runId: RunId) =>
        threads
          .waitForThread({
            threadId: thread.id,
            projectId: thread.projectId,
            runId,
            untilDelegatedWorkSettled: true,
            timeoutMs: 1000,
          })
          .pipe(Effect.map(({ resultRun }) => resultRun?.id));
      expect([yield* resultFor(later.id), yield* resultFor(awaiting.id)]).toEqual([
        later.id,
        wake.id,
      ]);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect("stopDelegatedTasks reads no finished child on its own", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const sink = yield* EventSink.EventSinkV2;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const now = yield* DateTime.now;
    const stopFamily = Effect.fnUntraced(function* (finished: number) {
      const parentId = ThreadId.make(`thread:stop-${finished}`);
      // Its own records look finished, but the parent's task is still running.
      const busyId = ThreadId.make(`${parentId}:busy`);
      const childIds = [
        ...Array.from({ length: finished }, (_, index) => ThreadId.make(`${parentId}:${index}`)),
        busyId,
      ];
      yield* sink.write({
        events: [
          threadCreatedEvent(parentId, makeThread(parentId, now)),
          ...childIds.flatMap((childId) => [
            threadCreatedEvent(`created:${childId}`, makeThread(childId, now)),
            runEvent(`run:${childId}`, "run.created", makeRun(childId, RunId.make(childId), now)),
            {
              id: EventId.make(`task:${childId}`),
              type: "subagent.updated" as const,
              threadId: parentId,
              occurredAt: now,
              payload: {
                id: NodeId.make(`task:${childId}`),
                threadId: parentId,
                runId: null,
                parentNodeId: NodeId.make("parent-node"),
                origin: "app_owned" as const,
                createdBy: "agent" as const,
                driver,
                providerInstanceId: codexInstanceId,
                providerThreadId: null,
                childThreadId: childId,
                nativeTaskRef: null,
                prompt: "Do child work",
                title: null,
                model: null,
                status: childId === busyId ? ("running" as const) : ("completed" as const),
                result: childId === busyId ? null : "Done",
                startedAt: now,
                completedAt: childId === busyId ? null : now,
                updatedAt: now,
              },
            },
          ]),
        ],
      });
      let queries = 0;
      const tracer = Tracer.make({
        span(options) {
          if (options.name === "sqlite") queries += 1;
          return new Tracer.NativeSpan(options);
        },
      });
      const commandId = CommandId.make(parentId);
      yield* threads
        .stopDelegatedTasks({ threadId: parentId, commandId })
        .pipe(Effect.withTracer(tracer));
      const stopped = yield* receipts.getByCommandId(CommandId.make(`${commandId}:stop:${busyId}`));
      expect(Option.isSome(stopped)).toBe(true);
      return queries;
    });
    const one = yield* stopFamily(1);
    expect(one).toBeGreaterThan(0);
    expect(yield* stopFamily(20)).toBe(one);
  }).pipe(Effect.provide(makeLayer())),
);

const stopHistoryId = ThreadId.make("thread:stop-remote-history");
const finishedRemoteChild = {
  environmentId: EnvironmentId.make("environment:box"),
  threadId: ThreadId.make("thread:there"),
  label: "Box",
  stoppedThere: true,
};
const delegatedTaskEvent = (
  id: string,
  now: DateTime.Utc,
  fields: Partial<OrchestrationV2Subagent>,
) => ({
  id: EventId.make(`task:${id}:${fields.status ?? "completed"}`),
  type: "subagent.updated" as const,
  threadId: stopHistoryId,
  occurredAt: now,
  payload: {
    id: NodeId.make(id),
    threadId: stopHistoryId,
    runId: null,
    parentNodeId: NodeId.make("parent-node"),
    origin: "app_owned" as const,
    createdBy: "agent" as const,
    driver,
    providerInstanceId: codexInstanceId,
    providerThreadId: null,
    childThreadId: null,
    nativeTaskRef: null,
    prompt: "Do child work",
    title: null,
    model: null,
    status: "completed" as const,
    result: "Done",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    ...fields,
  },
});

it.effect("stopDelegatedTasks stops running work before finished remote tasks at any depth", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const childId = ThreadId.make(`${stopHistoryId}:child`);
    const nestedId = ThreadId.make(`${stopHistoryId}:nested`);
    const nestedTask = delegatedTaskEvent("nested-remote", now, {
      threadId: nestedId,
      remoteChild: finishedRemoteChild,
    });
    yield* sink.write({
      events: [
        threadCreatedEvent("parent", makeThread(stopHistoryId, now)),
        threadCreatedEvent("child", makeThread(childId, now)),
        runEvent("child-run", "run.created", makeRun(childId, RunId.make("child-run"), now)),
        delegatedTaskEvent("remote-old", now, { remoteChild: finishedRemoteChild }),
        delegatedTaskEvent("remote-new", now, {
          remoteChild: finishedRemoteChild,
          startedAt: DateTime.add(now, { seconds: 1 }),
        }),
        // Walked before the running tasks, with a finished remote task of its own.
        threadCreatedEvent("nested", makeThread(nestedId, now)),
        { ...nestedTask, threadId: nestedId },
        delegatedTaskEvent("nested", now, {
          childThreadId: nestedId,
          status: "running",
          result: null,
          startedAt: DateTime.add(now, { seconds: 1 }),
          completedAt: null,
        }),
        delegatedTaskEvent("running", now, {
          childThreadId: childId,
          status: "running",
          result: null,
          startedAt: DateTime.add(now, { seconds: 2 }),
          completedAt: null,
        }),
        delegatedTaskEvent("remote-running", now, {
          remoteChild: { ...finishedRemoteChild, stoppedThere: undefined },
          status: "running",
          result: null,
          startedAt: DateTime.add(now, { seconds: 3 }),
          completedAt: null,
        }),
      ],
    });
    const sent: Array<unknown> = [];
    yield* threads.stopDelegatedTasks({
      threadId: stopHistoryId,
      commandId: CommandId.make("stop"),
      remoteDispatch: (command) =>
        Effect.gen(function* () {
          const childStop = yield* receipts.getByCommandId(CommandId.make(`stop:stop:${childId}`));
          const nestedStop = yield* receipts.getByCommandId(
            CommandId.make(`stop:stop:nested-remote`),
          );
          sent.push({
            command,
            childStopped: Option.isSome(childStop),
            nestedRemoteStopped: Option.isSome(nestedStop),
          });
          return yield* orchestrator.dispatch(command);
        }).pipe(Effect.orDie),
    });
    expect(sent).toMatchObject([
      {
        command: { type: "delegated_task.remote.complete", taskId: "remote-running" },
        childStopped: true,
        nestedRemoteStopped: false,
      },
      {
        command: { type: "delegated_task.remote.stop", taskId: "remote-old" },
        childStopped: true,
      },
      {
        command: { type: "delegated_task.remote.stop", taskId: "remote-new" },
        childStopped: true,
      },
    ]);
    const nested = yield* threads.getThreadRecords(nestedId, ["subagents"]);
    expect(nested.subagents[0]?.remoteChild?.stoppedThere).toBe(false);
  }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "a stopDelegatedTasks retried after its events are pruned stops no remote task again",
  () =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const startedAt = DateTime.add(now, { seconds: 1 });
      yield* sink.write({
        events: [
          threadCreatedEvent("parent", makeThread(stopHistoryId, now)),
          delegatedTaskEvent("finished", now, { remoteChild: finishedRemoteChild }),
          delegatedTaskEvent("finishing", now, {
            remoteChild: { ...finishedRemoteChild, stoppedThere: undefined },
            status: "running",
            result: null,
            startedAt,
            completedAt: null,
          }),
        ],
      });
      const stop = { threadId: stopHistoryId, commandId: CommandId.make("stop") };
      yield* threads.stopDelegatedTasks({
        ...stop,
        remoteDispatch: (command) =>
          Effect.gen(function* () {
            // Its result lands after Stop read it as running.
            if (command.type === "delegated_task.remote.complete") {
              yield* sink
                .write({
                  events: [
                    delegatedTaskEvent("finishing", now, {
                      remoteChild: finishedRemoteChild,
                      startedAt,
                    }),
                  ],
                })
                .pipe(Effect.orDie);
            }
            return yield* orchestrator.dispatch(command);
          }),
      });
      yield* sql`DELETE FROM orchestration_events`;

      yield* threads.stopDelegatedTasks(stop);
      const { subagents } = yield* threads.getThreadRecords(stopHistoryId, ["subagents"]);
      expect(subagents.map((task) => [task.id, task.remoteChild?.stopCount])).toEqual([
        ["finished", 1],
        ["finishing", 1],
      ]);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect.each(["active read", "dispatch"] as const)(
  "interruptThread reports a named run that finishes before %s",
  (phase) =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("thread:interrupt-race");
      const projectId = ProjectId.make("project:interrupt-race");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId,
        title: "Interrupt race",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const { run, now } = yield* startRunningTurn(threadId);
      const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      const finish = sink.write({
        events: [
          {
            id: EventId.make("turn-completed"),
            type: "provider-turn.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...turn, status: "completed", completedAt: now },
          },
          runEvent("run-completed", "run.updated", {
            ...run,
            status: "completed",
            completedAt: now,
          }),
        ],
      });
      const dispatch = orchestrator.dispatch;
      const read = orchestrator.getThreadRecords;
      const finishFirst =
        phase === "active read"
          ? vi
              .spyOn(orchestrator, "getThreadRecords")
              .mockImplementationOnce((...args) =>
                read(...args).pipe(Effect.tap(() => finish.pipe(Effect.orDie))),
              )
          : vi
              .spyOn(orchestrator, "dispatch")
              .mockImplementation((command) =>
                finish.pipe(Effect.orDie, Effect.andThen(dispatch(command))),
              );
      yield* Effect.addFinalizer(() => Effect.sync(() => finishFirst.mockRestore()));

      const result = yield* threads.interruptThread({
        projectId,
        threadId,
        commandId: CommandId.make("interrupt"),
        runId: run.id,
      });

      expect(result).toMatchObject({
        type: "already_terminal",
        run: { id: run.id, status: "completed" },
      });
    }).pipe(Effect.provide(makeLayer())),
);

it.effect("a background wait does not read the provider threads of the thread's subagents", () => {
  const providerSessionId = ProviderSessionId.make("session:coordinator");
  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:coordinator");
    const providerThread = makeProviderThread(
      threadId,
      ProviderThreadId.make("provider-thread:coordinator"),
      now,
      { providerSessionId },
    );
    const childThreadId = ThreadId.make("thread:finished-child");
    const childProviderThread = makeProviderThread(
      childThreadId,
      ProviderThreadId.make("provider-thread:finished-child"),
      now,
    );
    yield* sink.write({
      events: [
        threadCreatedEvent(
          "coordinator",
          makeThread(threadId, now, { activeProviderThreadId: providerThread.id }),
        ),
        providerThreadUpdatedEvent("coordinator-provider-thread", providerThread),
        threadCreatedEvent("child", makeThread(childThreadId, now)),
        providerThreadUpdatedEvent("child-provider-thread", childProviderThread),
        {
          id: EventId.make("task"),
          type: "subagent.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: NodeId.make("task"),
            threadId,
            runId: null,
            parentNodeId: NodeId.make("parent-node"),
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId: codexInstanceId,
            providerThreadId: childProviderThread.id,
            childThreadId,
            nativeTaskRef: null,
            prompt: "Do child work",
            title: null,
            model: null,
            status: "completed",
            result: "Done",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        },
      ],
    });
    yield* sessions.open({
      threadId,
      providerSessionId,
      modelSelection,
      runtimePolicy: {
        cwd: process.cwd(),
        runtimeMode: "full-access",
        interactionMode: "default",
      },
    });

    // Reading this provider thread fails.
    yield* sql`UPDATE orchestration_v2_projection_provider_threads
      SET payload_json = '{"obsolete":true}' WHERE provider_thread_id = ${childProviderThread.id}`;

    const result = yield* threads.awaitBackgroundTasks({
      threadId,
      taskIds: ["build"],
      awaited: true,
    });
    expect(result).toEqual({ matched: ["build"], unmatched: [] });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      makeLayer({
        adapters: [
          {
            ...makeStubAdapter(codexInstanceId),
            openSession: () =>
              Effect.map(
                DateTime.now,
                (now) =>
                  ({
                    instanceId: codexInstanceId,
                    driver,
                    providerSessionId,
                    providerSession: makeProviderSession(providerSessionId, now),
                    events: Stream.never,
                    awaitBackgroundTasks: ({
                      taskIds,
                    }: {
                      readonly taskIds: ReadonlyArray<string>;
                    }) => Effect.succeed({ matched: taskIds }),
                  }) as unknown as ProviderAdapter.ProviderAdapterSessionRuntime,
              ),
          },
        ],
      }),
    ),
  );
});

it.effect("forceStopThread refuses once a newer run has started without killing anything", () => {
  const projectId = ProjectId.make("project:thread-management:force-stop");
  const threadId = ThreadId.make("thread:thread-management:force-stop");
  let killed = false;
  const layer = makeLayer({
    agentScope: Layer.succeed(AgentScope, {
      ...AgentScope.defaultValue(),
      kill: () => Effect.sync(() => (killed = true)),
    }),
  });

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const now = yield* DateTime.now;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("force-stop:create"),
      threadId,
      projectId,
      title: "Force stop",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("force-stop:run1"),
      threadId,
      messageId: MessageId.make("force-stop:run1"),
      text: "First run",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("force-stop:run1-done"),
          type: "run.updated",
          threadId,
          runId: run1.id,
          occurredAt: now,
          payload: { ...run1, status: "completed", completedAt: now },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("force-stop:run2"),
      threadId,
      messageId: MessageId.make("force-stop:run2"),
      text: "Newer run",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });

    const error = yield* Effect.flip(threads.forceStopThread({ threadId, runId: run1.id }));
    expect(error.reason).toBe("superseded");
    expect(killed).toBe(false);
  }).pipe(Effect.provide(layer));
});

it.effect("forceStopThread ends the OpenCode server when no other thread is working", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("opencode");
    const selection = { instanceId, model: "opencode/big-pickle" };
    const threadId = ThreadId.make("thread:force-stop-opencode");
    const providerSessionId = ProviderSessionId.make("provider-session:force-stop-opencode");
    let running = 0;
    const server = yield* OpenCode2Server.make({
      binaryPath: "opencode",
      serverUrl: "",
      serverPassword: "",
      directory: "/project",
      environment: {},
    }).pipe(
      Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
        startOpenCodeServerProcess: ({
          verify,
        }: Parameters<
          OpenCodeRuntime.OpenCodeRuntime["Service"]["startOpenCodeServerProcess"]
        >[0]) =>
          Effect.gen(function* () {
            const url = "http://127.0.0.1:4096";
            yield* Effect.acquireRelease(
              Effect.sync(() => (running += 1)),
              () => Effect.sync(() => (running -= 1)),
            );
            const version = yield* verify!(url);
            // A frozen process never exits by itself and still counts as running.
            return { url, version, isRunning: Effect.succeed(true), exitCode: Effect.never };
          }),
      } as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"]),
      Effect.provide(
        OpenCode2Client.layer.pipe(
          Layer.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request, url) =>
                Effect.sync(() =>
                  HttpClientResponse.fromWeb(
                    request,
                    url.pathname === "/api/event"
                      ? new Response(new ReadableStream(), {
                          headers: { "content-type": "text/event-stream" },
                        })
                      : Response.json(
                          url.pathname === "/api/info"
                            ? { version: "2.0.18", pid: 1, urls: [], paths: { tmp: "/tmp" } }
                            : { location: { directory: "/project" }, data: [] },
                        ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
    const adapter = yield* OpenCode2Adapter.make(instanceId).pipe(
      Effect.provideService(OpenCode2Server.OpenCode2Server, server),
      Effect.provide(
        Layer.mergeAll(
          TestProviderHost.layer(),
          IdAllocator.layer,
          McpProviderSessions.layer,
          ProviderContinuationRequests.layer,
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          threadCreatedEvent("force-stop-opencode:thread", {
            ...makeThread(threadId, now),
            modelSelection: selection,
            providerInstanceId: instanceId,
          }),
        ],
      });
      yield* sessions
        .open({
          threadId,
          providerSessionId,
          modelSelection: selection,
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          },
        })
        .pipe(Effect.scoped);
      yield* sink.write({
        events: [
          providerThreadUpdatedEvent(
            "force-stop-opencode:provider-thread",
            makeProviderThread(threadId, ProviderThreadId.make("pt:force-stop-opencode"), now, {
              driver: adapter.driver,
              providerInstanceId: instanceId,
              providerSessionId,
            }),
          ),
        ],
      });
      expect(running).toBe(1);

      expect(yield* threads.forceStopThread({ threadId })).toEqual({
        outcome: "released",
        sharedWithThreadIds: [],
      });
      expect(running).toBe(0);
    }).pipe(Effect.provide(makeLayer({ adapters: [adapter] })));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("hydrates an unimported v1_import source thread before reading delegated context", () => {
  const projectId = ProjectId.make("project:thread-management:delegated-v1");
  const parentId = ThreadId.make("thread:thread-management:delegated-v1-parent");
  const dispatchSourceId = ThreadId.make("thread:thread-management:delegated-v1-dispatch-source");
  const snapshotSourceId = ThreadId.make("thread:thread-management:delegated-v1-snapshot-source");
  const layer = makeLayer({
    worktreeRestore: Layer.succeed(ThreadWorktreeRestore, {
      takeRecreated: () => Effect.undefined,
      restoreLeased: () => Effect.void,
      restore: () => Effect.void,
    }),
  });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;

    yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, scripts_json, created_at, updated_at
        ) VALUES (
          ${projectId}, 'Delegated V1 project', '/tmp/delegated-v1', '[]',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        )
      `;
    for (const [threadId, title] of [
      [dispatchSourceId, "Legacy dispatch source"],
      [snapshotSourceId, "Legacy snapshot source"],
    ] as const) {
      yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, model_selection_json, runtime_mode,
            interaction_mode, created_at, updated_at
          ) VALUES (
            ${threadId}, ${projectId}, ${title},
            '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', 'default',
            '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
          )
        `;
      yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, role, text, is_streaming, created_at, updated_at
          ) VALUES
            (${`${threadId}:old-user`}, ${threadId}, 'user', 'Old legacy question', 0,
              '2026-01-01T01:00:00.000Z', '2026-01-01T01:00:00.000Z'),
            (${`${threadId}:old-assistant`}, ${threadId}, 'assistant', 'Old legacy answer', 0,
              '2026-01-01T02:00:00.000Z', '2026-01-01T02:00:00.000Z'),
            (${`${threadId}:latest-user`}, ${threadId}, 'user', 'Latest legacy question', 0,
              '2026-01-01T03:00:00.000Z', '2026-01-01T03:00:00.000Z'),
            (${`${threadId}:latest-assistant`}, ${threadId}, 'assistant', 'Latest legacy answer', 0,
              '2026-01-01T04:00:00.000Z', '2026-01-01T04:00:00.000Z')
        `;
    }
    yield* importer.reconcileShells;

    const importedAt = (threadId: ThreadId) =>
      sql<{ readonly transcript_imported_at: string | null }>`
          SELECT transcript_imported_at
          FROM orchestration_v2_legacy_imports
          WHERE thread_id = ${threadId}
        `.pipe(Effect.map((rows) => rows[0]?.transcript_imported_at ?? null));
    expect(yield* importedAt(dispatchSourceId)).toBeNull();
    expect(yield* importedAt(snapshotSourceId)).toBeNull();

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("delegated-v1:parent:create"),
      threadId: parentId,
      projectId,
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("delegated-v1:parent:first"),
      threadId: parentId,
      messageId: MessageId.make("delegated-v1:parent:first"),
      text: "Delegate work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* orchestrator.getThreadProjection(parentId)).runs[0]!;

    yield* threads.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegated-v1:delegate"),
      parentThreadId: parentId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Use the legacy context",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      contextFork: { mode: "fork_thread", sourceThreadId: dispatchSourceId, maxTokens: 8_000 },
      createdBy: "agent",
      creationSource: "mcp",
    });

    expect(yield* importedAt(dispatchSourceId)).not.toBeNull();
    expect(yield* importedAt(snapshotSourceId)).toBeNull();
    const parentAfterDelegate = yield* orchestrator.getThreadProjection(parentId);
    const subagent = parentAfterDelegate.subagents[0]!;
    expect(subagent.contextSource?.sourceThreadId).toBe(dispatchSourceId);
    expect(subagent.contextSource?.selectedItems).toBeGreaterThan(0);
    const dispatchedSource = yield* orchestrator.getThreadProjection(dispatchSourceId);
    expect(dispatchedSource.messages.map((message) => message.text)).toContain(
      "Old legacy question",
    );

    const snapshot = yield* threads.prepareDelegatedContextSnapshot({
      mode: "fork_thread",
      sourceThreadId: snapshotSourceId,
    });
    expect(yield* importedAt(snapshotSourceId)).not.toBeNull();
    expect(snapshot.hasContent).toBe(true);
    expect(snapshot.summaryText).toContain("Old legacy answer");
    expect(snapshot.contextSource?.sourceThreadId).toBe(snapshotSourceId);
  }).pipe(Effect.provide(layer));
});
