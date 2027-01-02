import { VerificationRunId, WorkItemId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  botLaneThreadIdFor,
  IDLE_COMPACTION_TEXT,
  type OrchestrationV2DomainEvent,
  type ScheduledTask,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as BotLaneStateStore from "../assistant/BotLaneStateStore.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import {
  ANTIGRAVITY_IDLE_COMPACTION_CACHE_WINDOW_MS,
  ANTIGRAVITY_IDLE_COMPACTION_DELAY_MS,
  BOT_ANTIGRAVITY_IDLE_COMPACTION_MIN_TOKENS,
  idleCompactionWindow,
  isStaleReturnCompaction,
  type IdleCompactionRecords,
} from "./IdleCompaction.ts";
import * as IdleCompactionService from "./IdleCompactionService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const NOW_MS = Date.parse("2026-10-19T12:00:00.000Z");
const MINUTE_MS = 60_000;
const at = (offset = 0) => DateTime.makeUnsafe(NOW_MS + offset);
const threadId = ThreadId.make("idle-thread");
const runId = RunId.make("run-1");
const instanceId = ProviderInstanceId.make("claudeAgent");
const providerThreadId = ProviderThreadId.make("provider-thread");
const modelSelection = { instanceId, model: "claude-opus-5-5" };

function scheduledTaskLookupLayer(tasks: ReadonlyMap<ScheduledTaskId, ScheduledTask>) {
  const unsupported = () => Effect.die("Unexpected ScheduledTaskService call in IdleCompaction");
  return Layer.succeed(
    ScheduledTaskService.ScheduledTaskService,
    ScheduledTaskService.ScheduledTaskService.of({
      list: () => Effect.succeed({ tasks: [...tasks.values()] }),
      find: (id) => Effect.succeed(tasks.get(id) ?? null),
      findSettled: (id) => Effect.succeed(tasks.get(id) ?? null),
      subscribeList: () => Stream.empty,
      upsert: unsupported,
      setEnabled: unsupported,
      delete: unsupported,
      deleteForThread: unsupported,
      moveThreadTasks: unsupported,
      runNow: unsupported,
      rotateWebhookToken: unsupported,
      listWebhookDeliveries: unsupported,
      getWebhookDelivery: unsupported,
      triggerWebhook: unsupported,
    }),
  );
}

function records(
  usage: { readonly usedTokens?: number; readonly cacheExpiresInMs?: number } = {},
): { -readonly [Key in keyof IdleCompactionRecords]: IdleCompactionRecords[Key] } {
  const messageId = MessageId.make("message-1");
  const nodeId = NodeId.make("root-node");
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Idle thread",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: at(-MINUTE_MS),
      updatedAt: at(),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: at(),
      deletedAt: null,
    },
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: null,
        status: "completed",
        requestedAt: at(-MINUTE_MS),
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    messages: [
      {
        id: messageId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: "Explain this code",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: at(-MINUTE_MS),
        updatedAt: at(-MINUTE_MS),
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: nodeId,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: at(-MINUTE_MS),
        updatedAt: at(),
      },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("provider-turn-1"),
        providerThreadId,
        nodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        tokenUsage: {
          usedTokens: usage.usedTokens ?? 250_000,
          ...(usage.cacheExpiresInMs === undefined
            ? {}
            : { promptCacheExpiresAt: DateTime.formatIso(at(usage.cacheExpiresInMs)) }),
          updatedAt: DateTime.formatIso(at()),
        },
      },
    ],
    runtimeRequests: [],
    turnItems: [],
    contextTransfers: [],
  };
}

function seedEventsFromRecords(
  data: IdleCompactionRecords,
  prefix: string,
): Array<OrchestrationV2DomainEvent> {
  const occurredAt = at();
  return [
    {
      id: EventId.make(`${prefix}:thread`),
      type: "thread.created",
      threadId: data.thread.id,
      occurredAt,
      payload: data.thread,
    },
    ...data.providerThreads.map((providerThread, index): OrchestrationV2DomainEvent => ({
      id: EventId.make(`${prefix}:provider-thread:${index}`),
      type: "provider-thread.updated",
      threadId: data.thread.id,
      occurredAt,
      payload: providerThread,
    })),
    ...data.messages.map((message, index): OrchestrationV2DomainEvent => ({
      id: EventId.make(`${prefix}:message:${index}`),
      type: "message.updated",
      threadId: data.thread.id,
      occurredAt,
      payload: message,
    })),
    ...data.runs.map((run, index): OrchestrationV2DomainEvent => ({
      id: EventId.make(`${prefix}:run:${index}`),
      type: "run.created",
      threadId: data.thread.id,
      runId: run.id,
      occurredAt,
      payload: run,
    })),
    ...data.providerTurns.map((turn, index): OrchestrationV2DomainEvent => ({
      id: EventId.make(`${prefix}:turn:${index}`),
      type: "provider-turn.updated",
      threadId: data.thread.id,
      occurredAt,
      payload: turn,
    })),
    ...data.turnItems.map((item, index): OrchestrationV2DomainEvent => ({
      id: EventId.make(`${prefix}:item:${index}`),
      type: "turn-item.updated",
      threadId: data.thread.id,
      occurredAt,
      payload: item,
    })),
  ];
}

function botLaneLookupLayer(
  onFlush: BotLaneStateStore.BotLaneStateStore["Service"]["flushBeforeCompaction"],
) {
  const unsupported = () => Effect.die("Unexpected BotLaneStateStore call in IdleCompaction");
  return Layer.succeed(
    BotLaneStateStore.BotLaneStateStore,
    BotLaneStateStore.BotLaneStateStore.of({
      lanePathFor: unsupported,
      readLane: unsupported,
      syncLane: unsupported,
      flushBeforeCompaction: onFlush,
      buildRecoveryAnchor: unsupported,
      setWatchdogStateReader: () => Effect.void,
    }),
  );
}

/** A conversation on another provider, then a fresh-session schedule run on Claude. */
function scheduledFreshRunAfterConversation(
  usage: Parameters<typeof records>[0],
): IdleCompactionRecords {
  const data = records(usage);
  const conversationId = ProviderThreadId.make("conversation-provider-thread");
  const codex = ProviderInstanceId.make("codex");
  const messageId = MessageId.make("message-2");
  const scheduledTaskId = ScheduledTaskId.make("task-1");
  const conversation = data.runs[0]!;
  const session = data.providerThreads[0]!;
  const scheduledRun = {
    ...conversation,
    id: RunId.make("run-2"),
    ordinal: 2,
    userMessageId: messageId,
    freshContext: true,
  };
  return {
    ...data,
    runs: [
      { ...conversation, providerInstanceId: codex, providerThreadId: conversationId },
      scheduledRun,
    ],
    messages: [
      ...data.messages,
      { ...data.messages[0]!, id: messageId, runId: scheduledRun.id, scheduledTaskId },
    ],
    providerThreads: [
      {
        ...session,
        id: conversationId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: codex,
        ownerNodeId: null,
      },
      { ...session, ownerNodeId: null, firstRunOrdinal: 2, lastRunOrdinal: 2 },
    ],
    turnItems: [
      {
        id: TurnItemId.make("item-1"),
        type: "user_message",
        threadId,
        runId: scheduledRun.id,
        nodeId: scheduledRun.rootNodeId,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: at(-MINUTE_MS),
        completedAt: at(-MINUTE_MS),
        updatedAt: at(-MINUTE_MS),
        createdBy: "agent",
        creationSource: "server",
        messageId,
        scheduledTaskId,
        inputIntent: "turn_start",
        text: "Check the build",
        attachments: [],
      },
    ],
  };
}

function makeIdleCompactionRuntime(input: {
  readonly settings: Partial<Parameters<typeof ServerSettings.layerTest>[0]>;
  readonly tasks?: ReadonlyMap<ScheduledTaskId, ScheduledTask>;
  readonly botLane?: BotLaneStateStore.BotLaneStateStore["Service"]["flushBeforeCompaction"];
  readonly mapThread?: (thread: IdleCompactionRecords["thread"]) => IdleCompactionRecords["thread"];
  readonly onHistoryRead?: () => void;
  readonly onDispatch?: (commandId: CommandId) => void;
}) {
  const databaseLayer = SqlitePersistence.layerMemory;
  const baseRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "idle-compaction" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer,
      runEffectWorker: false,
      settings: input.settings,
    },
  );
  const layerProjectionStore =
    input.onHistoryRead === undefined && input.mapThread === undefined
      ? Layer.empty
      : Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.gen(function* () {
            const store = yield* ProjectionStore.ProjectionStoreV2;
            return ProjectionStore.ProjectionStoreV2.of({
              ...store,
              getThread: (targetThreadId) =>
                store
                  .getThread(targetThreadId)
                  .pipe(
                    Effect.map((thread) => (input.mapThread ? input.mapThread(thread) : thread)),
                  ),
              getThreadRecords: (targetThreadId, fields, options) => {
                input.onHistoryRead?.();
                return store
                  .getThreadRecords(targetThreadId, fields, options)
                  .pipe(
                    Effect.map((records) =>
                      input.mapThread
                        ? { ...records, thread: input.mapThread(records.thread) }
                        : records,
                    ),
                  );
              },
            });
          }),
        ).pipe(Layer.provide(baseRuntime));
  const layerOrchestrator =
    input.onDispatch === undefined
      ? Layer.empty
      : Layer.effect(
          Orchestrator.OrchestratorV2,
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            return Orchestrator.OrchestratorV2.of({
              ...orchestrator,
              dispatch: (command) =>
                Effect.sync(() => {
                  input.onDispatch?.(command.commandId);
                  return { sequence: 1, storedEvents: [] };
                }),
            });
          }),
        ).pipe(Layer.provide(baseRuntime));
  return Layer.mergeAll(
    baseRuntime,
    ServerSettings.layerTest(input.settings),
    scheduledTaskLookupLayer(input.tasks ?? new Map()),
    input.botLane ? botLaneLookupLayer(input.botLane) : Layer.empty,
    layerProjectionStore,
    layerOrchestrator,
  );
}

describe("idleCompactionWindow", () => {
  it("skips small contexts, unknown expiry, other providers, switched threads, compactions, and side chats", () => {
    const cache = { cacheExpiresInMs: 60 * MINUTE_MS };
    expect(idleCompactionWindow(records({ ...cache, usedTokens: 199_999 }), NOW_MS)).toBeNull();
    expect(idleCompactionWindow(records(), NOW_MS)).toBeNull();
    const codex = records(cache);
    codex.providerThreads = [
      { ...codex.providerThreads[0]!, driver: ProviderDriverKind.make("codex") },
    ];
    expect(idleCompactionWindow(codex, NOW_MS)).toBeNull();
    const switched = records(cache);
    switched.thread = { ...switched.thread, providerInstanceId: ProviderInstanceId.make("codex") };
    expect(idleCompactionWindow(switched, NOW_MS)).toBeNull();
    const compacted = records(cache);
    compacted.messages = [{ ...compacted.messages[0]!, text: "/compact" }];
    expect(idleCompactionWindow(compacted, NOW_MS)).toBeNull();
    const steered = records(cache);
    steered.runs = [
      ...steered.runs,
      {
        ...steered.runs[0]!,
        id: RunId.make("run-2"),
        ordinal: 2,
        userMessageId: MessageId.make("message-2"),
        status: "cancelled",
        startedAt: null,
      },
    ];
    expect(idleCompactionWindow(steered, NOW_MS)?.runId).toBe(runId);
    // A turn Claude itself reported as cancelled did run, so it stays the latest.
    steered.runs = steered.runs.map((run) => ({ ...run, startedAt: at(-MINUTE_MS) }));
    expect(idleCompactionWindow(steered, NOW_MS)).toBeNull();
    const archived = records(cache);
    archived.thread = { ...archived.thread, archivedAt: at() };
    expect(idleCompactionWindow(archived, NOW_MS)).toBeNull();
    const sideChat = records(cache);
    expect(idleCompactionWindow(sideChat, NOW_MS)).not.toBeNull();
    sideChat.thread = {
      ...sideChat.thread,
      lineage: { ...sideChat.thread.lineage, relationshipToParent: "fork", sideChat: true },
    };
    expect(idleCompactionWindow(sideChat, NOW_MS)).toBeNull();
  });

  it("computes the estimated warm-cache window only for an Antigravity Bot router thread with fresh active-attempt usage >= 120K", () => {
    const agInstance = ProviderInstanceId.make("antigravity");
    const activeAttemptId = RunAttemptId.make("attempt-active");
    const staleAttemptId = RunAttemptId.make("attempt-stale");
    const makeAgRecords = (options?: {
      readonly usedTokens?: number;
      readonly runAttemptId?: RunAttemptId;
      readonly idleMs?: number;
    }): IdleCompactionRecords => {
      const base = records({ usedTokens: options?.usedTokens ?? 120_000 });
      const completedAt = at(-(options?.idleMs ?? 0));
      return {
        ...base,
        thread: {
          ...base.thread,
          providerInstanceId: agInstance,
          modelSelection: { instanceId: agInstance, model: "gemini-3-pro" },
        },
        runs: [
          {
            ...base.runs[0]!,
            activeAttemptId,
            providerInstanceId: agInstance,
            modelSelection: { instanceId: agInstance, model: "gemini-3-pro" },
            completedAt,
          },
        ],
        providerThreads: [
          {
            ...base.providerThreads[0]!,
            driver: ProviderDriverKind.make("antigravity"),
            providerInstanceId: agInstance,
          },
        ],
        providerTurns: [
          {
            ...base.providerTurns[0]!,
            runAttemptId: options?.runAttemptId ?? activeAttemptId,
            tokenUsage: {
              usedTokens: options?.usedTokens ?? BOT_ANTIGRAVITY_IDLE_COMPACTION_MIN_TOKENS,
              updatedAt: DateTime.formatIso(completedAt),
            },
          },
        ],
      };
    };

    // Non-Bot Antigravity thread is never eligible.
    expect(idleCompactionWindow(makeAgRecords(), NOW_MS)).toBeNull();
    // Below 120,000 tokens is skipped.
    expect(
      idleCompactionWindow(makeAgRecords({ usedTokens: 119_999 }), NOW_MS, {
        allowAntigravityBot: true,
      }),
    ).toBeNull();
    // Stale retry attempt usage is ignored.
    expect(
      idleCompactionWindow(makeAgRecords({ runAttemptId: staleAttemptId }), NOW_MS, {
        allowAntigravityBot: true,
      }),
    ).toBeNull();
    // Fresh active-attempt usage >= 120K opens the [90s, 270s) estimated window.
    const eligible = idleCompactionWindow(makeAgRecords(), NOW_MS, {
      allowAntigravityBot: true,
    });
    expect(eligible).toEqual({
      driver: "antigravity",
      runId,
      startMs: NOW_MS + ANTIGRAVITY_IDLE_COMPACTION_DELAY_MS,
      endMs: NOW_MS + ANTIGRAVITY_IDLE_COMPACTION_CACHE_WINDOW_MS,
      hasNativeBackgroundWork: false,
    });
    // Past the 270s cache window is skipped.
    expect(
      idleCompactionWindow(
        makeAgRecords({ idleMs: ANTIGRAVITY_IDLE_COMPACTION_CACHE_WINDOW_MS }),
        NOW_MS,
        { allowAntigravityBot: true },
      ),
    ).toBeNull();
  });
});

describe("IdleCompactionService", () => {
  it.effect.each([
    { mode: "onReturn", reads: 0 },
    { mode: "beforeCacheExpires", reads: 1 },
    { mode: "beforeCacheExpires", verification: true, reads: 0 },
    { mode: "beforeCacheExpires", override: "off", reads: 0 },
    { mode: "beforeCacheExpires", projectDisabled: true, reads: 0 },
    { mode: "beforeCacheExpires", driver: "codex", instance: "codex", reads: 0 },
    { mode: "beforeCacheExpires", unconfigured: true, reads: 1 },
  ] as const)(
    "loads history only for eligible idle compaction: $mode/$override/$projectDisabled/$instance/$unconfigured",
    (scenario) => {
      const test = {
        override: "default",
        projectDisabled: false,
        ...scenario,
      } as const;
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const selectedInstance = ProviderInstanceId.make(
          "instance" in test ? test.instance : "claudeAgent",
        );
        const driver = ProviderDriverKind.make("driver" in test ? test.driver : "claudeAgent");
        const base = records({ cacheExpiresInMs: 2 * MINUTE_MS });
        const data: IdleCompactionRecords = {
          ...base,
          thread: {
            ...base.thread,
            ...("verification" in test
              ? {
                  verificationRun: {
                    runId: VerificationRunId.make("verification"),
                    workItemId: WorkItemId.make("item"),
                  },
                }
              : {}),
            providerInstanceId: selectedInstance,
            modelSelection: { ...base.thread.modelSelection, instanceId: selectedInstance },
          },
          runs: base.runs.map((run) => ({
            ...run,
            providerInstanceId: selectedInstance,
            modelSelection: { ...run.modelSelection, instanceId: selectedInstance },
          })),
          providerThreads: base.providerThreads.map((thread) => ({
            ...thread,
            driver,
            providerInstanceId: selectedInstance,
          })),
        };
        let historyReads = 0;
        let dispatches = 0;
        let longLived: unknown;
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "IdleCompactionService.compactWhenDue") {
                longLived = span.attributes.get("t3.trace.long_lived");
                Deferred.doneUnsafe(done, Effect.void);
              }
            };
            return span;
          },
        });
        const runtimeLayer = makeIdleCompactionRuntime({
          settings: {
            idleCompaction: test.mode,
            providerInstances:
              "unconfigured" in test
                ? {}
                : {
                    [selectedInstance]: {
                      driver,
                      enabled: true,
                      config: { idleCompaction: test.override },
                    },
                  },
            projectSettingsOverrides: test.projectDisabled
              ? {
                  [data.thread.projectId]: {
                    providerInstances: { [selectedInstance]: { enabled: false } },
                  },
                }
              : {},
          },
          onHistoryRead: () => {
            historyReads++;
          },
          onDispatch: () => {
            dispatches++;
          },
        });
        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.write({ events: seedEventsFromRecords(data, "eligible") });
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          yield* Effect.yieldNow;
          yield* sink.write({
            events: [
              {
                id: EventId.make("idle-completed"),
                type: "run.updated",
                threadId,
                runId,
                occurredAt: at(),
                payload: data.runs[0]!,
              },
            ],
          });
          yield* Deferred.await(done);
        }).pipe(Effect.provide(runtimeLayer), Effect.withTracer(tracer));
        expect(historyReads).toBe(test.reads);
        expect(dispatches).toBe(test.reads);
        expect(longLived).toBeUndefined();
      });
    },
  );

  it.effect("keeps the latest run's compaction when an earlier run reports completed again", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const base = records({ cacheExpiresInMs: 10 * MINUTE_MS });
      const laterRunId = RunId.make("run-2");
      const laterMessageId = MessageId.make("message-2");
      const earlierRun = base.runs[0]!;
      const laterRun = {
        ...earlierRun,
        id: laterRunId,
        ordinal: 2,
        userMessageId: laterMessageId,
      };
      const cancelledRun = {
        ...earlierRun,
        id: RunId.make("run-3"),
        ordinal: 3,
        userMessageId: MessageId.make("message-3"),
        status: "cancelled" as const,
        startedAt: null,
      };
      const data: IdleCompactionRecords = {
        ...base,
        runs: [earlierRun, laterRun, cancelledRun],
        messages: [
          ...base.messages,
          { ...base.messages[0]!, id: laterMessageId, runId: laterRunId, text: "Keep going" },
        ],
        providerThreads: [{ ...base.providerThreads[0]!, lastRunOrdinal: 2 }],
      };
      const dispatched: Array<string> = [];
      const dispatchedSignal = yield* Deferred.make<void>();
      const runtimeLayer = makeIdleCompactionRuntime({
        settings: { idleCompaction: "beforeCacheExpires" },
        onDispatch: (commandId) => {
          dispatched.push(commandId);
          Deferred.doneUnsafe(dispatchedSignal, Effect.void);
        },
      });
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({ events: seedEventsFromRecords(data, "retarget") });
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* Effect.yieldNow;
        // Run 2 is already completed in storage; emit only run 1's late completion so dispatch
        // proves IdleCompactionService retargeted from run 1 to run 2.
        yield* sink.write({
          events: [
            {
              id: EventId.make(`completed-${earlierRun.id}`),
              type: "run.updated",
              threadId,
              runId: earlierRun.id,
              occurredAt: at(),
              payload: earlierRun,
            },
          ],
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* TestClock.adjust(9 * MINUTE_MS);
        yield* Deferred.await(dispatchedSignal);
      }).pipe(Effect.provide(runtimeLayer));
      expect(dispatched).toEqual(["server:idle-compact:idle-thread:run-2"]);
    }),
  );

  it.effect.each([
    { label: "after the cache expires", nextRunInMs: 2 * 60 * MINUTE_MS, dispatches: 1 },
    { label: "while the cache is warm", nextRunInMs: 30 * MINUTE_MS, dispatches: 0 },
    {
      label: "after expiry, but another task continues the thread while the cache is warm",
      nextRunInMs: 6 * 60 * MINUTE_MS,
      otherTaskNextRunInMs: 30 * MINUTE_MS,
      dispatches: 0,
    },
    {
      label: "after expiry and the completed one-time task has no next run",
      nextRunInMs: 60 * MINUTE_MS,
      once: "retained",
      otherTaskNextRunInMs: 6 * 60 * MINUTE_MS,
      dispatches: 1,
    },
    {
      label: "after expiry and the completed one-time task was removed",
      nextRunInMs: 60 * MINUTE_MS,
      once: "removed",
      otherTaskNextRunInMs: 6 * 60 * MINUTE_MS,
      dispatches: 1,
    },
    {
      label: "unknown because a webhook starts it, though another task runs after expiry",
      nextRunInMs: 60 * MINUTE_MS,
      webhook: true,
      otherTaskNextRunInMs: 6 * 60 * MINUTE_MS,
      dispatches: 0,
    },
    {
      label: "absent after the only one-time task finishes",
      nextRunInMs: 60 * MINUTE_MS,
      once: "removed",
      dispatches: 0,
    },
    {
      label: "after expiry, but its checkpoint is still capturing",
      nextRunInMs: 2 * 60 * MINUTE_MS,
      capturing: true,
      dispatches: 0,
    },
    {
      label: "after expiry, and its capture committed before the effect settled",
      nextRunInMs: 2 * 60 * MINUTE_MS,
      capturing: true,
      captured: true,
      dispatches: 1,
    },
    {
      label: "in a fresh session",
      nextRunInMs: 2 * 60 * MINUTE_MS,
      threadMode: "fresh_session",
      dispatches: 0,
    },
  ] as const)("compacts a scheduled run at once when its next run is $label", (test) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const taskId = ScheduledTaskId.make("task-1");
      const base = records({ cacheExpiresInMs: 60 * MINUTE_MS });
      const data: IdleCompactionRecords = {
        ...base,
        runs: base.runs.map((run) =>
          "captured" in test ? { ...run, checkpointId: CheckpointId.make("checkpoint-1") } : run,
        ),
        messages: [{ ...base.messages[0]!, scheduledTaskId: taskId }],
      };
      let dispatches = 0;
      const done = yield* Deferred.make<void>();
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);
            if (span.name === "IdleCompactionService.compactWhenDue") {
              Deferred.doneUnsafe(done, Effect.void);
            }
          };
          return span;
        },
      });
      const task: ScheduledTask = {
        id: taskId,
        title: "Daily check",
        prompt: "Check the build",
        enabled: true,
        schedule: { type: "interval", everyMs: test.nextRunInMs },
        projectId: data.thread.projectId,
        threadId,
        threadMode: "threadMode" in test ? test.threadMode : "continue",
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        sendMode: "queue",
        createdBy: "user",
        creationSource: "web",
        createdAt: DateTime.formatIso(at(-MINUTE_MS)),
        updatedAt: DateTime.formatIso(at()),
        lastRunAt: DateTime.formatIso(at(-MINUTE_MS)),
        nextRunAt: DateTime.formatIso(at(test.nextRunInMs)),
        lastRunStatus: "succeeded",
        lastRunError: null,
        runCount: 1,
      };
      const tasks = new Map([[taskId, task]]);
      if ("otherTaskNextRunInMs" in test) {
        const otherTaskId = ScheduledTaskId.make("task-2");
        tasks.set(otherTaskId, {
          ...task,
          id: otherTaskId,
          schedule: { type: "interval", everyMs: test.otherTaskNextRunInMs },
          nextRunAt: DateTime.formatIso(at(test.otherTaskNextRunInMs)),
        });
      }
      if ("once" in test) {
        tasks.set(taskId, {
          ...task,
          schedule: { type: "once", runAt: DateTime.formatIso(at(-MINUTE_MS)) },
          nextRunAt: null,
        });
        if (test.once === "removed") tasks.delete(taskId);
      }
      if ("webhook" in test) {
        tasks.set(taskId, {
          ...task,
          schedule: { type: "webhook", signature: null },
          nextRunAt: null,
        });
      }
      const runtimeLayer = makeIdleCompactionRuntime({
        settings: { idleCompaction: "onReturn" },
        tasks,
        onDispatch: () => {
          dispatches++;
        },
      });
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* sink.write({ events: seedEventsFromRecords(data, "scheduled") });
        if ("capturing" in test) {
          yield* outbox.enqueue([
            {
              id: "effect:idle-compaction-capture",
              commandId: CommandId.make("command:idle-compaction-capture"),
              threadId,
              request: {
                type: "checkpoint.capture",
                runId,
                scopeId: CheckpointScopeId.make("scope:idle-compaction-capture"),
              },
            },
          ]);
        }
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* Effect.yieldNow;
        yield* sink.write({
          events: [
            {
              id: EventId.make("scheduled-completed"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: at(),
              payload: data.runs[0]!,
            },
          ],
        });
        yield* Deferred.await(done);
      }).pipe(Effect.provide(runtimeLayer), Effect.withTracer(tracer));
      expect(dispatches).toBe(test.dispatches);
    }),
  );

  it.effect("flushes the Bot lane state before dispatching /compact", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const data = records({ cacheExpiresInMs: 2 * MINUTE_MS });
      let flushes = 0;
      let dispatches = 0;
      const done = yield* Deferred.make<void>();
      const runtimeLayer = makeIdleCompactionRuntime({
        settings: {
          idleCompaction: "beforeCacheExpires",
          botEnabled: true,
          botThreadId: threadId,
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: {},
            },
          },
        },
        botLane: (targetThreadId, reason) =>
          Effect.sync(() => {
            flushes++;
            expect(targetThreadId).toBe(threadId);
            expect(reason).toBe("idle_compaction");
            return null;
          }),
        onDispatch: () => {
          dispatches++;
          Deferred.doneUnsafe(done, Effect.void);
        },
      });
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({ events: seedEventsFromRecords(data, "bot-flush") });
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* Effect.yieldNow;
        yield* sink.write({
          events: [
            {
              id: EventId.make("idle-completed-flush"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: at(),
              payload: data.runs[0]!,
            },
          ],
        });
        yield* Deferred.await(done);
      }).pipe(Effect.provide(runtimeLayer));
      expect(flushes).toBe(1);
      expect(dispatches).toBe(1);
    }),
  );

  it.effect("does not flush a workflow step thread's lane", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const data = records({ cacheExpiresInMs: 2 * MINUTE_MS });
      let flushes = 0;
      let dispatches = 0;
      const done = yield* Deferred.make<void>();
      const runtimeLayer = makeIdleCompactionRuntime({
        settings: {
          idleCompaction: "beforeCacheExpires",
          botEnabled: true,
          botThreadId: ThreadId.make("bot:other"),
          botGlobalSupervision: true,
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: {},
            },
          },
        },
        mapThread: (thread) => ({
          ...thread,
          workflowRun: {
            environmentId: EnvironmentId.make("env:idle-compaction"),
            runId: "workflow-run",
            workflow: "release",
            step: "verify",
          },
        }),
        botLane: () =>
          Effect.sync(() => {
            flushes++;
            return null;
          }),
        onDispatch: () => {
          dispatches++;
          Deferred.doneUnsafe(done, Effect.void);
        },
      });
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({ events: seedEventsFromRecords(data, "bot-workflow") });
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* Effect.yieldNow;
        yield* sink.write({
          events: [
            {
              id: EventId.make("idle-completed-workflow"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: at(),
              payload: data.runs[0]!,
            },
          ],
        });
        yield* Deferred.await(done);
      }).pipe(Effect.provide(runtimeLayer));
      expect(flushes).toBe(0);
      expect(dispatches).toBe(1);
    }),
  );

  // A Snooze or Settle that commits after the service's snapshot must not be undone by the stale
  // /compact. After a fresh-session schedule run, the /compact would hand the other provider's
  // conversation to an empty session, where it fails and marks the thread failed.
  it.effect.each([
    {
      label: "the user snoozed",
      seed: records,
      command: { type: "thread.snooze", snoozedUntil: DateTime.formatIso(at(60 * MINUTE_MS)) },
    },
    { label: "the user settled", seed: records, command: { type: "thread.settle" } },
    {
      label: "whose conversation is on another provider than its last scheduled run",
      seed: scheduledFreshRunAfterConversation,
      command: undefined,
    },
    // Losing this override lets a merged PR settle the thread over an open question.
    {
      label: "the user un-settled",
      seed: records,
      command: { type: "thread.unsettle", reason: "user" },
    },
  ] as const)("does not undo the state of a thread $label with an idle compaction", (test) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const settings = { idleCompaction: "beforeCacheExpires" } as const;
      const adapterFor = (driver: string) => ({
        instanceId: ProviderInstanceId.make(driver),
        driver: ProviderDriverKind.make(driver),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("no provider session expected"),
      });
      const adapters = [adapterFor("claudeAgent"), adapterFor("codex")] as unknown as Parameters<
        typeof ProviderAdapterRegistry.layerFromAdapters
      >[0];
      const runtimeLayer = Layer.mergeAll(
        ProviderReplayHarness.layerWithRegistry(
          { name: "idle-compaction-stale" },
          ProviderAdapterRegistry.layerFromAdapters(adapters),
          { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false, settings },
        ),
        ServerSettings.layerTest(settings),
      );
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const data = test.seed({ cacheExpiresInMs: 2 * MINUTE_MS });
        const latestRunId = data.runs.at(-1)!.id;
        yield* sink.write({ events: seedEventsFromRecords(data, "stale") });
        if (test.command !== undefined) {
          yield* orchestrator.dispatch({
            ...test.command,
            threadId,
            commandId: CommandId.make("user-action"),
          });
        }
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:idle-compact:${threadId}:${latestRunId}`),
          messageId: MessageId.make(`idle-compact:${threadId}:${latestRunId}`),
          threadId,
          text: IDLE_COMPACTION_TEXT,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          idleCompaction: "beforeCacheExpires",
          dispatchMode: { type: "start_immediately" },
        });
        const after = yield* projections.getThreadProjection(threadId);
        if (test.command?.type === "thread.unsettle") {
          expect(after.runs).toHaveLength(data.runs.length + 1);
          expect(after.thread.settledOverride).toBe("active");
          return;
        }
        expect(after.runs.map((run) => run.id)).toEqual(data.runs.map((run) => run.id));
        if (test.command?.type === "thread.snooze") {
          expect(after.thread.snoozedUntil).not.toBeNull();
        } else if (test.command?.type === "thread.settle") {
          expect(after.thread.settledOverride).toBe("settled");
        }
      }).pipe(Effect.provide(runtimeLayer));
    }),
  );

  it.effect.each([
    { botEnabled: false, flushes: 0 },
    { botEnabled: true, flushes: 1 },
  ] as const)(
    "flushes a supervision lane's target only while the Bot is enabled (botEnabled: $botEnabled)",
    (test) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const laneTargetThreadId = ThreadId.make("thread:bot-lane-target");
        const laneThreadId = botLaneThreadIdFor(laneTargetThreadId);
        const base = records({ cacheExpiresInMs: 2 * MINUTE_MS });
        const data: IdleCompactionRecords = {
          ...base,
          thread: { ...base.thread, id: laneThreadId },
          runs: base.runs.map((run) => ({ ...run, threadId: laneThreadId })),
          messages: base.messages.map((message) => ({ ...message, threadId: laneThreadId })),
          providerThreads: base.providerThreads.map((pt) => ({ ...pt, appThreadId: laneThreadId })),
        };
        const flushedTargets: Array<ThreadId> = [];
        let dispatches = 0;
        const done = yield* Deferred.make<void>();
        const runtimeLayer = makeIdleCompactionRuntime({
          settings: {
            idleCompaction: "beforeCacheExpires",
            botEnabled: test.botEnabled,
            botThreadId: ThreadId.make("bot:router"),
            botGlobalSupervision: true,
            providerInstances: {
              [instanceId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                config: {},
              },
            },
          },
          botLane: (targetThreadId) =>
            Effect.sync(() => {
              flushedTargets.push(targetThreadId);
              return null;
            }),
          onDispatch: () => {
            dispatches++;
            Deferred.doneUnsafe(done, Effect.void);
          },
        });
        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.write({ events: seedEventsFromRecords(data, `bot-lane:${test.botEnabled}`) });
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          yield* Effect.yieldNow;
          yield* sink.write({
            events: [
              {
                id: EventId.make("idle-completed-lane"),
                type: "run.updated",
                threadId: laneThreadId,
                runId,
                occurredAt: at(),
                payload: data.runs[0]!,
              },
            ],
          });
          yield* Deferred.await(done);
        }).pipe(Effect.provide(runtimeLayer));
        expect(flushedTargets).toHaveLength(test.flushes);
        if (test.flushes > 0) expect(flushedTargets[0]).toBe(laneTargetThreadId);
        expect(dispatches).toBe(1);
      }),
  );

  // The client offers this /compact from its own copy of the thread, which is behind while it
  // syncs. A /compact that failed reports no usage, so the conversation is still large and cold.
  it.effect.each([
    { label: "another device kept the cache warm", usage: {}, compacts: false },
    { label: "a run is under way", usage: { idleMs: 80 * MINUTE_MS }, busy: true, compacts: false },
    {
      label: "another device already compacted",
      usage: { idleMs: 80 * MINUTE_MS, usedTokens: 40_000 },
      text: "/compact",
      compacts: false,
    },
    {
      label: "the last /compact failed",
      usage: { idleMs: 80 * MINUTE_MS },
      text: "/compact",
      compacts: true,
    },
    { label: "the cache expired", usage: { idleMs: 80 * MINUTE_MS }, compacts: true },
    { label: "the last run reported no usage", usage: null, compacts: true },
  ] as const)("on return, when $label, compacting is $compacts", (test) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const settings = { idleCompaction: "onReturn" } as const;
      const adapter = {
        instanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("no provider session expected"),
      };
      const runtimeLayer = Layer.mergeAll(
        ProviderReplayHarness.layerWithRegistry(
          { name: "return-compaction-stale" },
          ProviderAdapterRegistry.layerFromAdapters([adapter] as unknown as Parameters<
            typeof ProviderAdapterRegistry.layerFromAdapters
          >[0]),
          { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false, settings },
        ),
        ServerSettings.layerTest(settings),
      );
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const data = records();
        const attemptId = RunAttemptId.make("attempt-1");
        const idleMs = test.usage?.idleMs ?? MINUTE_MS;
        const run = {
          ...data.runs[0]!,
          activeAttemptId: attemptId,
          completedAt: "busy" in test ? null : at(-idleMs),
          status: "busy" in test ? ("running" as const) : ("completed" as const),
        };
        const turn = { ...data.providerTurns[0]!, runAttemptId: attemptId };
        const seed = {
          ...data,
          runs: [run],
          messages: [{ ...data.messages[0]!, text: "text" in test ? test.text : "Explain" }],
          providerTurns: [
            test.usage === null
              ? { ...turn, tokenUsage: undefined }
              : {
                  ...turn,
                  tokenUsage: {
                    usedTokens: "usedTokens" in test.usage ? test.usage.usedTokens : 250_000,
                    updatedAt: DateTime.formatIso(at(-idleMs)),
                  },
                },
          ],
        };
        yield* sink.write({
          events: [
            ...seedEventsFromRecords(seed, "return"),
            {
              id: EventId.make("return:attempt"),
              type: "run-attempt.created",
              threadId,
              runId,
              occurredAt: at(-idleMs),
              payload: {
                id: attemptId,
                runId,
                attemptOrdinal: 1,
                rootNodeId: turn.nodeId,
                providerInstanceId: instanceId,
                providerThreadId,
                providerTurnId: turn.id,
                reason: "initial",
                status: "busy" in test ? "running" : "completed",
                startedAt: at(-idleMs),
                completedAt: "busy" in test ? null : at(-idleMs),
              },
            },
          ],
        });
        const stored = yield* projections.getThreadProjection(threadId);
        expect(isStaleReturnCompaction(stored, NOW_MS)).toBe(!test.compacts);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("return-compact"),
          messageId: MessageId.make("return-compact"),
          threadId,
          text: "/compact",
          attachments: [],
          createdBy: "user",
          creationSource: "mobile",
          idleCompaction: "onReturn",
          dispatchMode: { type: "queue_after_active" },
        });
        const after = yield* projections.getThreadProjection(threadId);
        expect(after.runs).toHaveLength(test.compacts ? 2 : 1);
      }).pipe(Effect.provide(runtimeLayer));
    }),
  );

  it.effect(
    "compacts an idle Antigravity Bot router thread inside [90s, 270s) and rejects stale runId or out-of-window dispatches in Orchestrator",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const agInstance = ProviderInstanceId.make("antigravity");
        const activeAttemptId = RunAttemptId.make("attempt-ag-1");
        const makeAgSeed = (idleMs: number): IdleCompactionRecords => {
          const base = records({ usedTokens: 150_000 });
          const completedAt = at(-idleMs);
          return {
            ...base,
            thread: {
              ...base.thread,
              providerInstanceId: agInstance,
              modelSelection: { instanceId: agInstance, model: "gemini-3-pro" },
            },
            runs: [
              {
                ...base.runs[0]!,
                activeAttemptId,
                providerInstanceId: agInstance,
                modelSelection: { instanceId: agInstance, model: "gemini-3-pro" },
                completedAt,
              },
            ],
            providerThreads: [
              {
                ...base.providerThreads[0]!,
                driver: ProviderDriverKind.make("antigravity"),
                providerInstanceId: agInstance,
              },
            ],
            providerTurns: [
              {
                ...base.providerTurns[0]!,
                runAttemptId: activeAttemptId,
                tokenUsage: {
                  usedTokens: 150_000,
                  updatedAt: DateTime.formatIso(completedAt),
                },
              },
            ],
          };
        };

        // 1. IdleCompactionService skips non-Bot Antigravity threads and dispatches for the Bot router thread at 90s.
        const dispatched: Array<string> = [];
        const dispatchedSignal = yield* Deferred.make<void>();
        const compactSpanDone = yield* Deferred.make<unknown>();
        const sleepTracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "IdleCompactionService.compactWhenDue") {
                Deferred.doneUnsafe(
                  compactSpanDone,
                  Effect.succeed(span.attributes.get("t3.trace.long_lived")),
                );
              }
            };
            return span;
          },
        });
        const botSettings = {
          idleCompaction: "beforeCacheExpires" as const,
          botEnabled: true,
          botThreadId: threadId,
          providerInstances: {
            [agInstance]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
          },
        };
        const serviceLayer = makeIdleCompactionRuntime({
          settings: botSettings,
          onDispatch: (commandId) => {
            dispatched.push(commandId);
            Deferred.doneUnsafe(dispatchedSignal, Effect.void);
          },
        });
        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const seed = makeAgSeed(0);
          // Seed a stale retry attempt with a later usage timestamp so the test proves the service
          // filters providerTurns by activeAttemptId in SQLite rather than taking global LIMIT 1.
          const staleTurn = {
            ...seed.providerTurns[0]!,
            id: ProviderTurnId.make("provider-turn-stale-retry"),
            ordinal: 2,
            runAttemptId: RunAttemptId.make("attempt-ag-stale"),
            tokenUsage: {
              usedTokens: 50_000,
              updatedAt: DateTime.formatIso(at(5_000)),
            },
          };
          yield* sink.write({
            events: seedEventsFromRecords(
              { ...seed, providerTurns: [...seed.providerTurns, staleTurn] },
              "ag-bot",
            ),
          });
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          yield* Effect.yieldNow;
          yield* sink.write({
            events: [
              {
                id: EventId.make("ag-bot-completed"),
                type: "run.updated",
                threadId,
                runId,
                occurredAt: at(),
                payload: seed.runs[0]!,
              },
            ],
          });
          yield* TestClock.adjust(`${ANTIGRAVITY_IDLE_COMPACTION_DELAY_MS - 1_000} millis`);
          expect(dispatched).toEqual([]);
          yield* TestClock.adjust("1 second");
          yield* Deferred.await(dispatchedSignal);
          expect(dispatched).toEqual([`server:idle-compact:${threadId}:${runId}`]);
          expect(yield* Deferred.await(compactSpanDone)).toBe(true);
        }).pipe(Effect.provide(serviceLayer), Effect.withTracer(sleepTracer));

        // 2. Orchestrator dispatch guard rejects early (< 90s), stale runId, and expired (>= 270s) dispatches, and accepts in-window matching runId.
        const adapter = {
          instanceId: agInstance,
          driver: ProviderDriverKind.make("antigravity"),
          getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: () => Effect.die("no provider session expected"),
        };
        const runGuardCase = (input: {
          readonly idleMs: number;
          readonly messageIdRunId: RunId;
          readonly expectAccepted: boolean;
        }) =>
          Effect.gen(function* () {
            yield* TestClock.setTime(NOW_MS);
            const runtimeLayer = Layer.mergeAll(
              ProviderReplayHarness.layerWithRegistry(
                { name: `ag-guard-${input.idleMs}-${input.messageIdRunId}` },
                ProviderAdapterRegistry.layerFromAdapters([adapter] as unknown as Parameters<
                  typeof ProviderAdapterRegistry.layerFromAdapters
                >[0]),
                {
                  databaseLayer: SqlitePersistence.layerMemory,
                  runEffectWorker: false,
                  settings: botSettings,
                },
              ),
              ServerSettings.layerTest(botSettings),
            );
            yield* Effect.gen(function* () {
              const sink = yield* EventSink.EventSinkV2;
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              const projections = yield* ProjectionStore.ProjectionStoreV2;
              const seed = makeAgSeed(input.idleMs);
              yield* sink.write({ events: seedEventsFromRecords(seed, "ag-guard") });
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`idle-compact:${threadId}:${input.messageIdRunId}`),
                messageId: MessageId.make(`idle-compact:${threadId}:${input.messageIdRunId}`),
                threadId,
                text: IDLE_COMPACTION_TEXT,
                attachments: [],
                createdBy: "agent",
                creationSource: "server",
                idleCompaction: "beforeCacheExpires",
                dispatchMode: { type: "queue_after_active" },
              });
              const after = yield* projections.getThreadProjection(threadId);
              expect(after.runs).toHaveLength(input.expectAccepted ? 2 : 1);
            }).pipe(Effect.provide(runtimeLayer));
          });

        // Early (< 90s): rejected.
        yield* runGuardCase({ idleMs: 30_000, messageIdRunId: runId, expectAccepted: false });
        // Stale runId (new run completed in window): rejected.
        yield* runGuardCase({
          idleMs: 120_000,
          messageIdRunId: RunId.make("run-previous"),
          expectAccepted: false,
        });
        // Expired (>= 270s): rejected.
        yield* runGuardCase({
          idleMs: ANTIGRAVITY_IDLE_COMPACTION_CACHE_WINDOW_MS,
          messageIdRunId: runId,
          expectAccepted: false,
        });
        // In-window matching runId: accepted.
        yield* runGuardCase({ idleMs: 120_000, messageIdRunId: runId, expectAccepted: true });
      }),
  );
});
