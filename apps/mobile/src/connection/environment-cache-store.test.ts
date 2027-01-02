import {
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  COMPACT_THREAD_CACHE_SCHEMA_VERSION,
  type ConnectionPersistenceError,
  StoredOrchestrationThreadSnapshot,
} from "@t3tools/client-runtime/platform";
import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ProjectIconColor,
  ProjectId,
  ProviderInstanceId,
  RunId,
  TagId,
  TagName,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadDetailSnapshot,
  type TagRegistrySnapshot,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as MobileDatabase from "../persistence/mobile-database";
import { setAppBackgrounded, setListScrolling } from "../lib/list-scroll-activity";
import { make } from "./environment-cache-store";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const PROVIDER_INSTANCE_ID = ProviderInstanceId.make("codex");
const NOW = DateTime.makeUnsafe("2026-07-29T12:00:00.000Z");
const encodeLegacyThreadSnapshot = Schema.encodeEffect(
  Schema.fromJsonString(StoredOrchestrationThreadSnapshot),
);
const SHELL_SNAPSHOT: OrchestrationV2ShellSnapshot = {
  schemaVersion: 1,
  snapshotSequence: 3,
  projects: [
    {
      id: PROJECT_ID,
      title: "Project",
      workspaceRoot: "/repo",
      repositoryIdentity: null,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-07-29T12:00:00.000Z",
      updatedAt: "2026-07-29T12:00:00.000Z",
    },
  ],
  threads: [
    {
      id: THREAD_ID,
      projectId: PROJECT_ID,
      title: "Thread",
      providerInstanceId: PROVIDER_INSTANCE_ID,
      modelSelection: {
        instanceId: PROVIDER_INSTANCE_ID,
        model: "gpt-5.4",
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        rootThreadId: THREAD_ID,
        parentThreadId: null,
        relationshipToParent: null,
      },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "mobile",
      latestRunId: null,
      activeRunId: null,
      status: "idle",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: NOW,
      activityRunStartedAt: NOW,
      activityRunStatus: "running",
      hasActionableProposedPlan: false,
      itemCount: 0,
      visibleItemCount: 0,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      settledOverride: null,
      settledAt: NOW,
      unsettledAt: NOW,
      lastVisitedAt: null,
      titleRegeneration: {
        requestId: CommandId.make("title-regeneration-1"),
        startedAt: NOW,
      },
      deletedAt: null,
    },
  ],
  archivedThreads: [],
};
const THREAD_SNAPSHOT: OrchestrationV2ThreadDetailSnapshot = {
  snapshotSequence: 4,
  projection: {
    thread: {
      id: THREAD_ID,
      projectId: PROJECT_ID,
      title: "Thread",
      providerInstanceId: PROVIDER_INSTANCE_ID,
      modelSelection: {
        instanceId: PROVIDER_INSTANCE_ID,
        model: "gpt-5.4",
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        rootThreadId: THREAD_ID,
        parentThreadId: null,
        relationshipToParent: null,
      },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "mobile",
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      settledOverride: null,
      settledAt: NOW,
      lastVisitedAt: null,
      deletedAt: null,
    },
    runs: [],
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
    updatedAt: NOW,
  },
};

function cacheId(
  environmentId: EnvironmentId,
  kind: MobileDatabase.ClientCacheKind,
  cacheKey: string,
) {
  return `${environmentId}:${kind}:${cacheKey}`;
}

function threadSnapshotWithItems(): OrchestrationV2ThreadDetailSnapshot {
  const local = {
    id: TurnItemId.make("local-notice"),
    threadId: THREAD_ID,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 10,
    status: "completed" as const,
    title: null,
    startedAt: NOW,
    completedAt: NOW,
    updatedAt: NOW,
    type: "system_notice" as const,
    message: "A settled local notice.",
  };
  const hidden = { ...local, id: TurnItemId.make("hidden-notice"), ordinal: 11 };
  const inherited = {
    ...local,
    id: TurnItemId.make("inherited-notice"),
    threadId: ThreadId.make("parent-thread"),
  };
  return {
    ...THREAD_SNAPSHOT,
    historyCursor: "older-page",
    hasMoreHistory: true,
    latestLocalTurnOrdinal: 11,
    projection: {
      ...THREAD_SNAPSHOT.projection,
      turnItems: [local, hidden],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "inherited",
          sourceThreadId: inherited.threadId,
          sourceItemId: inherited.id,
          item: inherited,
        },
        {
          position: 1,
          visibility: "local",
          sourceThreadId: THREAD_ID,
          sourceItemId: local.id,
          item: local,
        },
      ],
    },
  };
}

// More rows than one encoding chunk, so a cold save yields to the host mid-encode.
function threadSnapshotWithManyItems(
  snapshotSequence: number,
  message = "A settled local notice.",
): OrchestrationV2ThreadDetailSnapshot {
  const base = threadSnapshotWithItems();
  const turnItems = Array.from({ length: 40 }, (_, index) => ({
    ...base.projection.turnItems[0]!,
    id: TurnItemId.make(`notice-${snapshotSequence}-${index}`),
    ordinal: index,
    message,
  }));
  return {
    ...THREAD_SNAPSHOT,
    snapshotSequence,
    projection: {
      ...THREAD_SNAPSHOT.projection,
      turnItems,
      visibleTurnItems: turnItems.map((item, position) => ({
        position,
        visibility: "local" as const,
        sourceThreadId: THREAD_ID,
        sourceItemId: item.id,
        item,
      })),
    },
  };
}

function makeDatabase() {
  const values = new Map<string, string>();
  const schemaVersions = new Map<string, number>();
  const removed: Array<string> = [];
  const batchRemoved: Array<{
    readonly environmentId: EnvironmentId;
    readonly kind: MobileDatabase.ClientCacheKind;
    readonly cacheKeys: ReadonlyArray<string>;
  }> = [];
  const database = MobileDatabase.MobileDatabase.of({
    loadCache: (environmentId, kind, cacheKey) =>
      Effect.succeed(Option.fromUndefinedOr(values.get(cacheId(environmentId, kind, cacheKey)))),
    listCache: (kind) =>
      Effect.sync(() =>
        [...values.entries()]
          .filter(([key]) => key.split(":")[1] === kind)
          .map(([, payload]) => payload),
      ),
    listCacheKeys: (environmentId, kind) =>
      Effect.sync(() =>
        [...values.keys()]
          .filter((key) => key.startsWith(`${environmentId}:${kind}:`))
          .map((key) => key.slice(`${environmentId}:${kind}:`.length)),
      ),
    saveCache: (environmentId, kind, cacheKey, schemaVersion, payload) =>
      Effect.sync(() => {
        const id = cacheId(environmentId, kind, cacheKey);
        values.set(id, payload);
        schemaVersions.set(id, schemaVersion);
      }),
    removeCache: (environmentId, kind, cacheKey) =>
      Effect.sync(() => {
        const id = cacheId(environmentId, kind, cacheKey);
        removed.push(id);
        values.delete(id);
      }),
    removeCacheBatch: (environmentId, kind, cacheKeys) =>
      Effect.sync(() => {
        batchRemoved.push({ environmentId, kind, cacheKeys: [...cacheKeys] });
        for (const cacheKey of cacheKeys) {
          const id = cacheId(environmentId, kind, cacheKey);
          removed.push(id);
          values.delete(id);
        }
      }),
    clearCacheKind: (environmentId, kind) =>
      Effect.sync(() => {
        for (const key of values.keys()) {
          if (key.startsWith(`${environmentId}:${kind}:`)) values.delete(key);
        }
      }),
    clearEnvironmentCache: (environmentId) =>
      Effect.sync(() => {
        for (const key of values.keys()) {
          if (key.startsWith(`${environmentId}:`)) values.delete(key);
        }
      }),
    clearAllCaches: Effect.sync(() => values.clear()),
    inspectCaches: Effect.succeed([]),
    loadPreferencesJson: Effect.succeedNone,
    savePreferencesJson: () => Effect.void,
  });
  return { database, removed, batchRemoved, schemaVersions, values };
}

function storedServerConfig(cwd: string, environmentId = ENVIRONMENT_ID) {
  return JSON.stringify({
    schemaVersion: 1,
    environmentId,
    config: {
      environment: {
        environmentId,
        label: "Host",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "1.0.0",
        capabilities: { repositoryIdentity: true },
      },
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: [],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "t3_session",
      },
      cwd,
      keybindingsConfigPath: "/tmp/keybindings.json",
      keybindings: [],
      issues: [],
      providers: [],
      availableEditors: [],
      observability: {
        logsDirectoryPath: "/tmp/logs",
        localTracingEnabled: false,
        otlpTracesEnabled: false,
        otlpMetricsEnabled: false,
        otlpLogsEnabled: false,
      },
      settings: {},
    },
  });
}

describe("mobile SQLite environment cache store", () => {
  it.effect("decodes a server config once until its stored text changes", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const id = cacheId(ENVIRONMENT_ID, "server-config", "config");
      const raw = storedServerConfig("/repo");
      memory.values.set(id, raw);
      using parse = vi.spyOn(JSON, "parse");

      const load = store.loadServerConfig(ENVIRONMENT_ID);
      const loaded = [...(yield* Effect.all([load, load], { concurrency: 2 })), yield* load];
      expect(loaded.map((config) => Option.getOrThrow(config).cwd)).toEqual([
        "/repo",
        "/repo",
        "/repo",
      ]);
      expect(parse.mock.calls.filter(([text]) => text === raw)).toHaveLength(1);

      memory.values.set(id, storedServerConfig("/moved"));
      expect(Option.getOrThrow(yield* load).cwd).toBe("/moved");
      // Settings clears the database directly, without going through this store.
      yield* memory.database.clearAllCaches;
      expect(yield* load).toEqual(Option.none());
    }),
  );

  it.effect("decodes each server config once at launch however many machines are saved", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const machines = Array.from({ length: 24 }, (_, index) =>
        EnvironmentId.make(`machine-${index}`),
      );
      for (const id of machines) {
        memory.values.set(cacheId(id, "server-config", "config"), storedServerConfig("/repo", id));
      }
      using parse = vi.spyOn(JSON, "parse");

      // App start reads them all, then every connect reads its own again.
      yield* Effect.forEach(machines, store.loadServerConfig);
      yield* Effect.forEach(machines, store.loadServerConfig);
      expect(parse).toHaveBeenCalledTimes(machines.length);
    }),
  );

  it.effect("loads a full record and saves it compact without losing items", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const snapshot = threadSnapshotWithItems();
      const id = cacheId(ENVIRONMENT_ID, "thread", THREAD_ID);
      const raw = yield* encodeLegacyThreadSnapshot({
        schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
        environmentId: ENVIRONMENT_ID,
        threadId: THREAD_ID,
        snapshot,
      });
      memory.values.set(id, raw);
      const loaded = Option.getOrThrow(yield* store.loadThread(ENVIRONMENT_ID, THREAD_ID));
      expect(loaded).toEqual(snapshot);
      expect(memory.values.get(id)).toBe(raw);
      yield* store.saveThread(ENVIRONMENT_ID, loaded);
      expect(memory.schemaVersions.get(id)).toBe(COMPACT_THREAD_CACHE_SCHEMA_VERSION);
      expect(Option.getOrThrow(yield* store.loadThread(ENVIRONMENT_ID, THREAD_ID))).toEqual(
        snapshot,
      );
      expect(memory.removed).toEqual([]);
    }),
  );

  it.effect("discards corrupt or partial thread records so they can be refetched", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const id = cacheId(ENVIRONMENT_ID, "thread", THREAD_ID);
      yield* store.saveThread(ENVIRONMENT_ID, threadSnapshotWithItems());
      const raw = memory.values.get(id)!;
      const partial = JSON.parse(raw);
      delete partial.snapshot.projection.visibleTurnItems;
      const invalidItem = JSON.parse(raw);
      delete invalidItem.snapshot.projection.visibleTurnItems[1].item.message;
      const corruptions = [
        partial,
        invalidItem,
        ...[
          (value: typeof partial) => {
            delete value.snapshot.turnItemCount;
          },
          (value: typeof partial) => {
            delete value.snapshot.turnItemsOmitLocalVisible;
          },
          (value: typeof partial) => {
            value.snapshot.turnItemsOmitLocalVisible = false;
          },
          (value: typeof partial) => {
            value.snapshot.projection.visibleTurnItems.pop();
          },
          (value: typeof partial) => {
            value.snapshot.projection.visibleTurnItems.shift();
          },
          (value: typeof partial) => {
            value.snapshot.projection.turnItems.pop();
          },
          (value: typeof partial) => {
            value.snapshot.turnItemCount = 0;
          },
          (value: typeof partial) => {
            value.snapshot.projection.visibleTurnItems[1].sourceItemId = "wrong-item";
          },
          (value: typeof partial) => {
            value.snapshot.projection.visibleTurnItems[1].visibility = "inherited";
          },
          (value: typeof partial) => {
            value.snapshot.projection.visibleTurnItems[1].item.threadId = "wrong-thread";
          },
          (value: typeof partial) => {
            value.snapshot.projection.thread.id = "wrong-thread";
          },
          (value: typeof partial) => {
            value.snapshot.projection.turnItems.push(
              value.snapshot.projection.visibleTurnItems[1].item,
            );
          },
          (value: typeof partial) => {
            value.snapshot.projection.visibleTurnItems.push(
              value.snapshot.projection.visibleTurnItems[1],
            );
          },
        ].map((corrupt) => {
          const value = JSON.parse(raw);
          corrupt(value);
          return value;
        }),
      ];
      const invalidRecords = ["{broken", ...corruptions.map((value) => JSON.stringify(value))];
      for (const invalid of invalidRecords) {
        memory.values.set(id, invalid);
        expect(yield* store.loadThread(ENVIRONMENT_ID, THREAD_ID)).toEqual(Option.none());
        expect(memory.values.has(id)).toBe(false);
      }
      expect(memory.removed).toEqual(invalidRecords.map(() => id));
      yield* store.saveThread(ENVIRONMENT_ID, threadSnapshotWithItems());
      expect(Option.getOrThrow(yield* store.loadThread(ENVIRONMENT_ID, THREAD_ID))).toEqual(
        threadSnapshotWithItems(),
      );
    }),
  );

  it.effect("round-trips compact exactly and restores shared items before returning", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const original = threadSnapshotWithItems();
      const local = original.projection.visibleTurnItems[1]!;
      const inherited = original.projection.visibleTurnItems[0]!;
      const synthetic = { ...local.item, id: TurnItemId.make("synthetic-notice"), ordinal: 12 };
      const fork = {
        id: TurnItemId.make("fork-marker"),
        threadId: THREAD_ID,
        runId: null,
        nodeId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed" as const,
        title: null,
        startedAt: null,
        completedAt: NOW,
        updatedAt: NOW,
        type: "fork" as const,
        source: {
          type: "run" as const,
          threadId: ThreadId.make("parent-thread"),
          runId: RunId.make("parent-run"),
        },
        targetThreadId: THREAD_ID,
      };
      const snapshot = {
        ...original,
        projection: {
          ...original.projection,
          turnItems: [local.item, synthetic, original.projection.turnItems[1]!],
          visibleTurnItems: [
            { ...local, position: 0 },
            {
              ...inherited,
              position: 1,
              sourceItemId: local.sourceItemId,
              item: { ...inherited.item, id: local.item.id },
            },
            {
              ...local,
              position: 2,
              visibility: "synthetic" as const,
              sourceItemId: synthetic.id,
              item: synthetic,
            },
            {
              position: 3,
              visibility: "synthetic" as const,
              sourceThreadId: fork.source.threadId,
              sourceItemId: fork.id,
              item: fork,
            },
          ],
        },
      };
      yield* store.saveThread(ENVIRONMENT_ID, snapshot);
      const id = cacheId(ENVIRONMENT_ID, "thread", THREAD_ID);
      const encoded = JSON.parse(memory.values.get(id)!);
      expect(encoded.schemaVersion).toBe(COMPACT_THREAD_CACHE_SCHEMA_VERSION);
      expect(memory.schemaVersions.get(id)).toBe(COMPACT_THREAD_CACHE_SCHEMA_VERSION);
      expect(encoded.snapshot.turnItemsOmitLocalVisible).toBe(true);
      expect(encoded.snapshot.turnItemCount).toBe(3);
      expect(encoded.snapshot.visibleTurnItemCount).toBe(4);
      expect(encoded.snapshot.projection.turnItems.map((item: { id: string }) => item.id)).toEqual([
        "hidden-notice",
      ]);

      const duplicate = JSON.parse(memory.values.get(id)!);
      duplicate.snapshot.projection.visibleTurnItems.push({
        ...duplicate.snapshot.projection.visibleTurnItems[1],
        position: 4,
      });
      duplicate.snapshot.visibleTurnItemCount += 1;
      memory.values.set(id, JSON.stringify(duplicate));
      expect(yield* store.loadThread(ENVIRONMENT_ID, THREAD_ID)).toEqual(Option.none());
      expect(memory.values.has(id)).toBe(false);
      expect(memory.removed).toEqual([id]);
      yield* store.saveThread(ENVIRONMENT_ID, snapshot);

      const loaded = Option.getOrThrow(yield* store.loadThread(ENVIRONMENT_ID, THREAD_ID));
      expect(loaded).toEqual(snapshot);
      expect(loaded).not.toHaveProperty("turnItemsOmitLocalVisible");
      expect(loaded).not.toHaveProperty("turnItemCount");
      expect(loaded).not.toHaveProperty("visibleTurnItemCount");
      expect(loaded.projection.turnItems[0]).toBe(loaded.projection.visibleTurnItems[0]!.item);
      expect(loaded.projection.turnItems[1]).toBe(loaded.projection.visibleTurnItems[2]!.item);
      expect(snapshot.projection.turnItems).toHaveLength(3);
    }),
  );

  it.effect("returns cached threads before their pull request links, which load after", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const link: ThreadPullRequestLink = {
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 42,
        url: "https://github.com/pingdotgg/t3code/pull/42",
        source: "agent",
        linkedAt: "2026-07-29T12:00:00.000Z",
        snapshot: null,
        stack: null,
      };
      const linked = { ...SHELL_SNAPSHOT.threads[0]!, pullRequests: [link] };
      const unlinked = { ...SHELL_SNAPSHOT.threads[0]!, id: ThreadId.make("thread-2") };
      yield* store.saveShell(ENVIRONMENT_ID, {
        ...SHELL_SNAPSHOT,
        threads: [linked, unlinked],
      });

      const shell = Option.getOrThrow(yield* store.loadShell(ENVIRONMENT_ID));
      expect(shell.threads.map((thread) => thread.pullRequests)).toEqual([undefined, undefined]);
      const links = yield* Effect.forkChild(shell.loadPullRequests!);
      yield* TestClock.adjust("1 millis");
      expect([...(yield* Fiber.join(links))]).toEqual([[THREAD_ID, [link]]]);
    }),
  );

  it.effect("does not write a save that a removal, clear, or newer save overtook", () =>
    Effect.gen(function* () {
      const id = cacheId(ENVIRONMENT_ID, "thread", THREAD_ID);
      const overtake = Effect.fn("overtake")(function* (
        later: (
          store: Effect.Success<ReturnType<typeof make>>,
        ) => Effect.Effect<void, ConnectionPersistenceError>,
      ) {
        const memory = makeDatabase();
        const store = yield* make().pipe(
          Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
        );
        const older = yield* store
          .saveThread(ENVIRONMENT_ID, threadSnapshotWithManyItems(1))
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* later(store);
        yield* Fiber.join(older);
        return { memory, store };
      });

      const removed = yield* overtake((store) => store.removeThread(ENVIRONMENT_ID, THREAD_ID));
      expect(removed.memory.values.has(id)).toBe(false);
      const cleared = yield* overtake((store) => store.clear(ENVIRONMENT_ID));
      expect(cleared.memory.values.has(id)).toBe(false);
      const replaced = yield* overtake((store) =>
        store.saveThread(ENVIRONMENT_ID, { ...THREAD_SNAPSHOT, snapshotSequence: 2 }),
      );
      const kept = yield* replaced.store.loadThread(ENVIRONMENT_ID, THREAD_ID);
      expect(Option.getOrThrow(kept).snapshotSequence).toBe(2);
    }),
  );

  it.effect("defers cache writes while a list is scrolling and flushes once idle", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const scrollOwner = {};
      setListScrolling(true, scrollOwner);
      try {
        const shellSave = yield* store
          .saveShell(ENVIRONMENT_ID, SHELL_SNAPSHOT)
          .pipe(Effect.forkChild({ startImmediately: true }));
        const olderThreadSave = yield* store
          .saveThread(ENVIRONMENT_ID, { ...THREAD_SNAPSHOT, snapshotSequence: 1 })
          .pipe(Effect.forkChild({ startImmediately: true }));
        const newerThreadSave = yield* store
          .saveThread(ENVIRONMENT_ID, { ...THREAD_SNAPSHOT, snapshotSequence: 2 })
          .pipe(Effect.forkChild({ startImmediately: true }));

        yield* Effect.yieldNow;
        expect(memory.values.has(cacheId(ENVIRONMENT_ID, "shell", "snapshot"))).toBe(false);
        expect(memory.values.has(cacheId(ENVIRONMENT_ID, "thread", THREAD_ID))).toBe(false);

        setListScrolling(false, scrollOwner);
        yield* Fiber.join(shellSave);
        yield* Fiber.join(olderThreadSave);
        yield* Fiber.join(newerThreadSave);

        expect(memory.values.has(cacheId(ENVIRONMENT_ID, "shell", "snapshot"))).toBe(true);
        const kept = yield* store.loadThread(ENVIRONMENT_ID, THREAD_ID);
        expect(Option.getOrThrow(kept).snapshotSequence).toBe(2);
      } finally {
        setListScrolling(false, scrollOwner);
      }
    }),
  );

  it.effect(
    "wakes an in-flight save paused on a frozen host timer when backgrounded and ignores late scroll events",
    () =>
      Effect.gen(function* () {
        const memory = makeDatabase();
        const store = yield* make().pipe(
          Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
        );
        const originalSetTimeout = globalThis.setTimeout;
        const frozenTimers: Array<() => void> = [];
        globalThis.setTimeout = ((fn: () => void) => {
          frozenTimers.push(fn);
          return frozenTimers.length as unknown as ReturnType<typeof setTimeout>;
        }) as typeof setTimeout;
        const scrollOwner = {};
        const multiSectionSnapshot: OrchestrationV2ThreadDetailSnapshot = {
          ...THREAD_SNAPSHOT,
          snapshotSequence: 10,
          projection: {
            ...THREAD_SNAPSHOT.projection,
            runs: [
              {
                id: RunId.make("run-yield"),
                threadId: THREAD_ID,
                ordinal: 1,
                providerInstanceId: PROVIDER_INSTANCE_ID,
                modelSelection: THREAD_SNAPSHOT.projection.thread.modelSelection,
                providerThreadId: null,
                userMessageId: MessageId.make("msg-yield"),
                rootNodeId: null,
                activeAttemptId: null,
                status: "completed",
                requestedAt: NOW,
                startedAt: NOW,
                completedAt: NOW,
                checkpointId: null,
                contextHandoffId: null,
              },
            ],
            turnItems: [
              {
                id: TurnItemId.make("item-yield"),
                threadId: THREAD_ID,
                runId: RunId.make("run-yield"),
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                type: "command_execution",
                status: "completed",
                title: null,
                startedAt: NOW,
                completedAt: NOW,
                updatedAt: NOW,
                input: "echo hi",
                output: "hi",
                exitCode: 0,
              },
            ],
          },
        };
        try {
          // Start an in-flight save while foregrounded; encoding yields into the frozen host timer.
          const firstSave = yield* store
            .saveThread(ENVIRONMENT_ID, multiSectionSnapshot)
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(frozenTimers.length).toBeGreaterThan(0);
          expect(memory.values.has(cacheId(ENVIRONMENT_ID, "thread", THREAD_ID))).toBe(false);

          // Backgrounding wakes the suspended yield immediately without firing any host timer.
          setAppBackgrounded(true);
          yield* Fiber.join(firstSave);
          expect(
            Option.getOrThrow(yield* store.loadThread(ENVIRONMENT_ID, THREAD_ID)).snapshotSequence,
          ).toBe(10);

          // Late scroll-begin events arriving after backgrounding must not block subsequent flushes.
          setListScrolling(true, scrollOwner);
          yield* store.saveThread(ENVIRONMENT_ID, { ...THREAD_SNAPSHOT, snapshotSequence: 11 });
          expect(
            Option.getOrThrow(yield* store.loadThread(ENVIRONMENT_ID, THREAD_ID)).snapshotSequence,
          ).toBe(11);
        } finally {
          setAppBackgrounded(false);
          setListScrolling(false, scrollOwner);
          globalThis.setTimeout = originalSetTimeout;
        }
      }),
  );

  it.effect(
    "round-trips cached tag snapshots, discards corrupt records, and clears on environment removal",
    () =>
      Effect.gen(function* () {
        const memory = makeDatabase();
        const store = yield* make().pipe(
          Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
        );
        const tagId = TagId.make("11111111-1111-4111-8111-111111111111");
        const timestamp = IsoDateTime.make("2026-12-24T00:00:00.000Z");
        const snapshot: TagRegistrySnapshot = {
          tags: [
            {
              id: tagId,
              name: TagName.make("T3code"),
              normalizedName: "t3code",
              color: ProjectIconColor.make("blue"),
              sortOrder: 0,
              pinnedAt: null,
              createdAt: timestamp,
              updatedAt: timestamp,
              updatedByEnvironmentId: ENVIRONMENT_ID,
              deletedAt: null,
              mergedIntoTagId: null,
            },
          ],
          repositoryTags: [
            {
              repositoryKey: TrimmedNonEmptyString.make("github.com/org/t3code"),
              tagId,
              updatedAt: timestamp,
              updatedByEnvironmentId: ENVIRONMENT_ID,
              deletedAt: null,
            },
          ],
        };

        expect(yield* store.loadTags(ENVIRONMENT_ID)).toEqual(Option.none());
        yield* store.saveTags(ENVIRONMENT_ID, snapshot);
        expect(Option.getOrThrow(yield* store.loadTags(ENVIRONMENT_ID))).toEqual(snapshot);

        const id = cacheId(ENVIRONMENT_ID, "tags", "snapshot");
        memory.values.set(id, "{not valid json");
        expect(yield* store.loadTags(ENVIRONMENT_ID)).toEqual(Option.none());
        expect(memory.removed).toContain(id);

        yield* store.saveTags(ENVIRONMENT_ID, snapshot);
        yield* store.clear(ENVIRONMENT_ID);
        expect(yield* store.loadTags(ENVIRONMENT_ID)).toEqual(Option.none());
      }),
  );

  it.effect("removes cached checkout refs in one batch", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const otherEnvironmentId = EnvironmentId.make("environment-2");
      memory.values.set(cacheId(ENVIRONMENT_ID, "vcs-refs", "/repo-a"), "a");
      memory.values.set(cacheId(ENVIRONMENT_ID, "vcs-refs", "/repo-b"), "b");
      memory.values.set(cacheId(ENVIRONMENT_ID, "vcs-refs", "/repo-c"), "c");
      memory.values.set(cacheId(otherEnvironmentId, "vcs-refs", "/repo-a"), "other-a");
      memory.values.set(cacheId(otherEnvironmentId, "vcs-refs", "/repo-d"), "other-d");

      expect((yield* store.listVcsRefsCwds!(ENVIRONMENT_ID)).toSorted()).toEqual([
        "/repo-a",
        "/repo-b",
        "/repo-c",
      ]);
      expect((yield* store.listVcsRefsCwds!(otherEnvironmentId)).toSorted()).toEqual([
        "/repo-a",
        "/repo-d",
      ]);

      yield* store.removeVcsRefsBatch!(ENVIRONMENT_ID, ["/repo-a", "/repo-b"]);

      expect(memory.batchRemoved).toEqual([
        {
          environmentId: ENVIRONMENT_ID,
          kind: "vcs-refs",
          cacheKeys: ["/repo-a", "/repo-b"],
        },
      ]);
      expect(memory.values.has(cacheId(ENVIRONMENT_ID, "vcs-refs", "/repo-a"))).toBe(false);
      expect(memory.values.has(cacheId(ENVIRONMENT_ID, "vcs-refs", "/repo-b"))).toBe(false);
      expect(memory.values.has(cacheId(ENVIRONMENT_ID, "vcs-refs", "/repo-c"))).toBe(true);
      expect(yield* store.listVcsRefsCwds!(ENVIRONMENT_ID)).toEqual(["/repo-c"]);
      expect((yield* store.listVcsRefsCwds!(otherEnvironmentId)).toSorted()).toEqual([
        "/repo-a",
        "/repo-d",
      ]);
    }),
  );
});
