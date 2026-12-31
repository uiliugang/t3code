import {
  ConnectionTransientError,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { TokenStore } from "@t3tools/client-runtime/authorization";
import {
  EnvironmentId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadDetailSnapshot,
} from "@t3tools/contracts";
import {
  ConnectionCatalogDocument,
  Persistence,
  removeConnectionFromCatalog,
  putRemoteDpopTokenInCatalog,
} from "@t3tools/client-runtime/platform";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { afterEach, vi } from "vite-plus/test";

import { makeThreadProjectionFixture } from "../test-fixtures";
import * as ConnectionStorage from "./storage";

const emptyCatalog = {
  schemaVersion: 1,
  targets: [],
  profiles: [],
  credentials: [],
  remoteDpopTokens: [],
  disabledEnvironmentIds: [],
  pinnedEnvironmentIds: [],
} as const;
const decodeCatalog = Schema.decodeUnknownSync(Schema.fromJsonString(ConnectionCatalogDocument));
const encodeCatalog = Schema.encodeSync(Schema.fromJsonString(ConnectionCatalogDocument));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const THREAD_ID = ThreadId.make("thread-storage");

function threadSnapshot(
  snapshotSequence: number,
  text: string,
  itemCount = 1,
): OrchestrationV2ThreadDetailSnapshot {
  const projection = makeThreadProjectionFixture();
  const now = projection.updatedAt;
  const turnItems = Array.from({ length: itemCount }, (_, index) => ({
    id: TurnItemId.make(`notice-${snapshotSequence}-${index}`),
    threadId: THREAD_ID,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: index,
    status: "completed" as const,
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "system_notice" as const,
    message: text,
  }));
  return {
    snapshotSequence,
    projection: {
      ...projection,
      thread: {
        ...projection.thread,
        id: THREAD_ID,
        lineage: { ...projection.thread.lineage, rootThreadId: THREAD_ID },
      },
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

interface FakeTransaction {
  readonly storeName: string;
  readonly mode: IDBTransactionMode;
  readonly deleted: Array<string>;
  readonly puts: Array<string>;
}

function makeFakeIndexedDB(seed: Record<string, Record<string, unknown>> = {}) {
  const stores = new Map<string, Map<string, unknown>>();
  for (const [storeName, entries] of Object.entries(seed)) {
    stores.set(storeName, new Map(Object.entries(entries)));
  }
  const transactions: Array<FakeTransaction> = [];
  const open = vi.fn(() => {
    const database = Object.assign(new EventTarget(), {
      objectStoreNames: { contains: (name: string) => stores.has(name) },
      createObjectStore: (name: string) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return {};
      },
      close: vi.fn(),
      transaction: (storeName: string, mode: IDBTransactionMode) => {
        const data = stores.get(storeName) ?? new Map<string, unknown>();
        stores.set(storeName, data);
        const record: FakeTransaction = { storeName, mode, deleted: [], puts: [] };
        transactions.push(record);
        const transaction = Object.assign(new EventTarget(), {});
        const store = {
          delete: (key: IDBValidKey) => {
            record.deleted.push(String(key));
            data.delete(String(key));
          },
          put: (value: unknown, key: IDBValidKey) => {
            record.puts.push(String(key));
            data.set(String(key), value);
          },
          get: (key: IDBValidKey) => {
            const request = Object.assign(new EventTarget(), {
              result: data.get(String(key)),
              error: null,
            });
            queueMicrotask(() => request.dispatchEvent(new Event("success")));
            return request;
          },
        };
        Object.assign(transaction, { objectStore: () => store });
        queueMicrotask(() => transaction.dispatchEvent(new Event("complete")));
        return transaction;
      },
    });
    const request = Object.assign(new EventTarget(), { result: database, error: null });
    queueMicrotask(() => request.dispatchEvent(new Event("success")));
    return request;
  });
  vi.stubGlobal("indexedDB", { open });
  return { stores, transactions, open };
}

describe("ConnectionStorage.makeCatalogStore", () => {
  it.effect("quarantines malformed catalogs and starts from an empty document", () =>
    Effect.gen(function* () {
      const writes: string[] = [];
      const quarantined: string[] = [];
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.succeed("{not-json"),
        write: (raw) => Effect.sync(() => writes.push(raw)),
        quarantine: (raw) => Effect.sync(() => quarantined.push(raw)),
      });

      expect(yield* store.read).toEqual(emptyCatalog);
      expect(quarantined).toEqual(["{not-json"]);
      expect(writes).toHaveLength(1);
      expect(decodeCatalog(writes[0]!)).toEqual(emptyCatalog);
    }),
  );

  it.effect.each(["before reading", "before committing"] as const)(
    "keeps a deletion %s a stale endpoint update from another tab",
    (when) =>
      Effect.gen(function* () {
        const environmentId = EnvironmentId.make("test-host");
        const token = new TokenStore.RemoteDpopAccessToken({
          environmentId,
          label: "Remote",
          accountId: "test-account",
          dpopThumbprint: "test-device",
          accessToken: "test-token",
          expiresAtEpochMs: 10_000,
          endpoint: {
            providerKind: "cloudflare_tunnel",
            httpBaseUrl: "https://test.example",
            wsBaseUrl: "wss://test.example",
          },
        });
        let raw = encodeCatalog({
          ...emptyCatalog,
          targets: [new RelayConnectionTarget({ environmentId, label: "Remote" })],
          remoteDpopTokens: [token],
        });
        const backend = {
          read: Effect.sync(() => raw),
          write: (next: string) =>
            Effect.sync(() => {
              raw = next;
            }),
        };
        const second = yield* ConnectionStorage.makeCatalogStore(backend);
        const remove = second.update((doc) => removeConnectionFromCatalog(doc, environmentId));
        const first = yield* ConnectionStorage.makeCatalogStore({
          ...backend,
          writeIfCurrent: (expected, next) =>
            Effect.gen(function* () {
              if (when === "before committing") yield* remove;
              if (raw !== expected) return false;
              yield* backend.write(next);
              return true;
            }),
        });
        yield* first.read;
        if (when === "before reading") yield* remove;
        const stale = new TokenStore.RemoteDpopAccessToken({
          ...token,
          endpointNeedsDiscovery: true,
        });
        yield* first.update((doc) => putRemoteDpopTokenInCatalog(doc, stale, token.accessToken));
        // This fork tombstones a removed environment so a stale tab cannot resurrect it.
        const expected = { ...emptyCatalog, removedEnvironmentIds: [environmentId] };
        expect(decodeCatalog(raw)).toEqual(expected);
        expect(yield* first.read).toEqual(expected);
      }),
  );

  it.effect("does not hide catalog read failures", () =>
    Effect.gen(function* () {
      const failure = new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: "permission denied",
      });
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.fail(failure),
        write: () => Effect.void,
      });

      expect(yield* Effect.flip(store.read)).toBe(failure);
    }),
  );

  it.effect("a write keeps what another tab stored after this tab last read", () =>
    Effect.gen(function* () {
      let stored = encodeCatalog(emptyCatalog);
      const backend = {
        read: Effect.sync(() => stored),
        write: (raw: string) => Effect.sync(() => void (stored = raw)),
      };
      const first = yield* ConnectionStorage.makeCatalogStore(backend);
      const second = yield* ConnectionStorage.makeCatalogStore(backend);
      yield* second.read;
      const removed = EnvironmentId.make("removed");

      yield* first.update((document) => ({ ...document, removedEnvironmentIds: [removed] }));
      yield* second.update((document) => ({ ...document, disabledEnvironmentIds: [removed] }));

      expect(decodeCatalog(stored)).toMatchObject({
        disabledEnvironmentIds: [removed],
        removedEnvironmentIds: [removed],
      });
      expect((yield* first.read).disabledEnvironmentIds).toEqual([]);
      expect((yield* first.readStored).disabledEnvironmentIds).toEqual([removed]);
    }),
  );
});

describe("IndexedDB connection recovery", () => {
  it.effect("reopens after a forced close and finalizes the current connection", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const makeDatabase = () =>
        Object.assign(new EventTarget(), {
          close: vi.fn(),
          transaction: () => ({
            objectStore: () => ({
              get: () => {
                const request = Object.assign(new EventTarget(), {
                  result: undefined,
                  error: null,
                });
                queueMicrotask(() => request.dispatchEvent(new Event("success")));
                return request;
              },
            }),
          }),
        }) as unknown as IDBDatabase;
      const first = makeDatabase();
      const second = makeDatabase();
      const databases = [first, second];
      let openCount = 0;
      const open = vi.fn(() => {
        const request = Object.assign(new EventTarget(), {
          result: databases[openCount++],
          error: null,
        });
        queueMicrotask(() => request.dispatchEvent(new Event("success")));
        return request;
      });
      vi.stubGlobal("indexedDB", { open });

      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        const environmentId = EnvironmentId.make("env");
        const threadId = ThreadId.make("thread");
        expect(Option.isNone(yield* cache.loadThread(environmentId, threadId))).toBe(true);
        expect(open).toHaveBeenCalledTimes(1);

        first.dispatchEvent(new Event("close"));
        const recovered = yield* Effect.all(
          [cache.loadThread(environmentId, threadId), cache.loadThread(environmentId, threadId)],
          { concurrency: 2 },
        );
        expect(recovered.every(Option.isNone)).toBe(true);
        expect(open).toHaveBeenCalledTimes(2);
      }).pipe(Effect.provide(ConnectionStorage.layer));

      expect(first.close).not.toHaveBeenCalled();
      expect(second.close).toHaveBeenCalledOnce();
    }),
  );
});

describe("browser GitHub routing permissions", () => {
  it.effect("revokes across runtimes before storage events and resists stale catalog writes", () =>
    Effect.gen(function* () {
      const values = new Map<string, string>();
      const localStorage: Storage = {
        get length() {
          return values.size;
        },
        key: (index) => [...values.keys()][index] ?? null,
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => {
          values.set(key, value);
        },
        removeItem: (key) => {
          values.delete(key);
        },
        clear: () => {
          values.clear();
        },
      };
      const firstBrowser = Object.assign(new EventTarget(), { localStorage });
      const secondBrowser = Object.assign(new EventTarget(), { localStorage });
      const first = ConnectionStorage.makeBrowserPullRequestRoutingPermissions(firstBrowser);
      const second = ConnectionStorage.makeBrowserPullRequestRoutingPermissions(secondBrowser);
      const entry = {
        target: new PrimaryConnectionTarget({
          environmentId: EnvironmentId.make("first"),
          label: "First",
          httpBaseUrl: "http://localhost:3000",
          wsBaseUrl: "ws://localhost:3000",
        }),
        profile: Option.none(),
        enabled: true,
      };
      const other = {
        ...entry,
        target: new PrimaryConnectionTarget({
          ...entry.target,
          environmentId: EnvironmentId.make("second"),
        }),
      };
      expect(yield* first.get(entry)).toBe("off");
      yield* first.set(entry, "read-write");
      expect(yield* second.get(entry)).toBe("read-write");
      const oldPermissions = Option.getOrThrow(yield* Stream.runHead(first.changes));
      const staleCatalog = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.succeed(
          encodeCatalog({ ...emptyCatalog, githubRoutingPermissions: oldPermissions }),
        ),
        write: () => Effect.void,
      });
      yield* staleCatalog.read;
      const listening = yield* Deferred.make<void>();
      const revoked = yield* Deferred.make<void>();
      yield* second.changes.pipe(
        Stream.runForEach((permissions) =>
          Deferred.succeed(permissions.length > 0 ? listening : revoked, undefined),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(listening);

      yield* first.set(entry, "off");
      expect(yield* second.get(entry)).toBe("off");
      secondBrowser.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
      yield* Deferred.await(revoked);
      yield* second.set(other, "read");
      yield* staleCatalog.update((document) => ({ ...document, accountId: "updated" }));
      expect(yield* second.get(entry)).toBe("off");
      expect(yield* first.get(other)).toBe("read");
      expect(
        yield* ConnectionStorage.makeBrowserPullRequestRoutingPermissions(firstBrowser).get(entry),
      ).toBe("off");

      yield* first.set(entry, "read-write");
      yield* second.forget(entry.target.environmentId);
      expect(yield* first.get(entry)).toBe("off");
      expect(yield* first.get(other)).toBe("read");
      vi.spyOn(localStorage, "setItem").mockImplementation(() => {
        throw new Error("Storage unavailable");
      });
      expect(yield* first.set(entry, "read-write").pipe(Effect.flip)).toBeInstanceOf(
        ConnectionTransientError,
      );
      expect(yield* second.get(entry)).toBe("off");
    }),
  );
});

describe("IndexedDB vcs ref batches and thread packing", () => {
  it.effect(
    "skips transactions for empty vcs ref batches and removes multiple checkouts in one transaction",
    () =>
      Effect.gen(function* () {
        const { stores, transactions, open } = makeFakeIndexedDB({
          "vcs-refs": {
            "env:/repo-a": "a",
            "env:/repo-b": "b",
            "env:/repo-c": "c",
          },
        });
        vi.stubGlobal("window", {});
        const environmentId = EnvironmentId.make("env");

        yield* Effect.gen(function* () {
          const cache = yield* Persistence.EnvironmentCacheStore;
          yield* cache.removeVcsRefsBatch!(environmentId, []);
          yield* cache.removeVcsRefsBatch!(environmentId, ["", ""]);
          expect(transactions).toEqual([]);
          expect(open).not.toHaveBeenCalled();

          yield* cache.removeVcsRefsBatch!(environmentId, ["/repo-a", "/repo-a", "/repo-b", ""]);
          expect(transactions).toHaveLength(1);
          expect(transactions[0]).toMatchObject({ storeName: "vcs-refs", mode: "readwrite" });
          expect(transactions[0]!.deleted).toEqual(["env:/repo-a", "env:/repo-b"]);
          expect([...stores.get("vcs-refs")!.keys()]).toEqual(["env:/repo-c"]);
        }).pipe(Effect.provide(ConnectionStorage.layer));
      }),
  );

  it.effect("aborts packaging an outdated thread save before writing to IndexedDB", () =>
    Effect.gen(function* () {
      const { stores } = makeFakeIndexedDB();
      vi.stubGlobal("window", {});
      const idleCallbacks: Array<(deadline: IdleDeadline) => void> = [];
      vi.stubGlobal("requestIdleCallback", (callback: (deadline: IdleDeadline) => void) => {
        idleCallbacks.push(callback);
        return idleCallbacks.length;
      });
      vi.stubGlobal("cancelIdleCallback", vi.fn());
      const deadline = (timeRemaining: number): IdleDeadline => ({
        didTimeout: false,
        timeRemaining: () => timeRemaining,
      });
      const resumeIdle = (timeRemaining: number) => {
        const callback = idleCallbacks.shift();
        if (callback === undefined) throw new Error("No idle callback queued");
        callback(deadline(timeRemaining));
      };
      const environmentId = EnvironmentId.make("env");
      const first = threadSnapshot(1, "large-payload ".repeat(4000));
      const second = threadSnapshot(2, "small-payload");

      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        const firstSave = yield* cache
          .saveThread(environmentId, first)
          .pipe(Effect.forkChild({ startImmediately: true }));
        expect(idleCallbacks).toHaveLength(1);
        // Finish encoding; packaging waits for its first idle slice.
        resumeIdle(50);
        expect(idleCallbacks).toHaveLength(1);
        // Give packaging no budget so it writes the first chunk and yields before the second.
        resumeIdle(0);
        yield* Effect.yieldNow;
        expect(idleCallbacks).toHaveLength(1);

        const secondSave = yield* cache
          .saveThread(environmentId, second)
          .pipe(Effect.forkChild({ startImmediately: true }));
        expect(idleCallbacks).toHaveLength(2);
        // The superseded save resumes, sees it is stale, and aborts its compressor.
        resumeIdle(50);
        yield* Fiber.join(firstSave);
        expect(stores.get("thread")?.size ?? 0).toBe(0);

        // Let the newer save finish encoding and packing.
        resumeIdle(50);
        resumeIdle(50);
        yield* Fiber.join(secondSave);
        expect(yield* cache.loadThread(environmentId, THREAD_ID)).toEqual(Option.some(second));
      }).pipe(Effect.provide(ConnectionStorage.layer));
    }),
  );
});
