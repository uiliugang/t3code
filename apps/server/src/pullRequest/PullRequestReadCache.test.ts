import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import { PullRequestOperationError } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Hash from "effect/Hash";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as TestClock from "effect/testing/TestClock";
import * as PullRequestReadCache from "./PullRequestReadCache.ts";

const cacheLayer = (directory: string) =>
  PullRequestReadCache.make.pipe(Effect.provide(KeyValueStore.layerFileSystem(directory)));

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("PR filesystem cache", (it) => {
  it.effect("clears in-flight reads before a new service can reuse them", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pr-cache-" });
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const cache = yield* cacheLayer(directory);
      const read = yield* cache
        .get(
          "summary",
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as("old"),
          ),
          ["pr"],
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const invalidate = yield* cache
        .invalidate("pr")
        .pipe(Effect.forkChild({ startImmediately: true }));
      // Another PR's invalidation does not wait on this read; this one's does.
      yield* cache.invalidate("other-pr");
      assert.isUndefined(invalidate.pollUnsafe());
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(read);
      yield* Fiber.join(invalidate);
      const restarted = yield* cacheLayer(directory);
      assert.strictEqual(yield* restarted.get("summary", Effect.succeed("new"), ["pr"]), "new");
    }),
  );

  it.effect("invalidates only the changed scope across restarts and coalesces its next reads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pr-cache-" });
      let reads = 0;
      const lookup = Effect.sync(() => String(++reads));
      const cache = yield* cacheLayer(directory);
      yield* cache.get("first", lookup, ["project", "pr-1"]);
      yield* cache.get("second", lookup, ["project", "pr-2"]);
      yield* cache.get("third", lookup, ["other-project", "pr-3"]);
      yield* cache.invalidate("pr-1");
      const restarted = yield* cacheLayer(directory);
      const answers = yield* Effect.all(
        Array.from({ length: 10 }, () => restarted.get("first", lookup, ["project", "pr-1"])),
        { concurrency: 10 },
      );
      assert.deepStrictEqual(answers, Array(10).fill("4"));
      assert.strictEqual(yield* restarted.get("second", lookup, ["project", "pr-2"]), "2");
      yield* restarted.invalidate("project");
      const again = yield* cacheLayer(directory);
      assert.strictEqual(yield* again.get("second", lookup, ["project", "pr-2"]), "5");
      assert.strictEqual(yield* again.get("third", lookup, ["other-project", "pr-3"]), "3");
      assert.strictEqual(reads, 5);
      const files = (yield* fs.readDirectory(directory)).length;
      for (let index = 0; index < 3; index++) {
        yield* again.invalidate("pr-1");
        yield* again.get("first", lookup, ["project", "pr-1"]);
      }
      assert.strictEqual((yield* fs.readDirectory(directory)).length, files);
    }),
  );

  it.effect("expires cached reads after the TTL", () =>
    Effect.gen(function* () {
      const cache = yield* PullRequestReadCache.make;
      let reads = 0;
      const lookup = Effect.sync(() => `read-${++reads}`);
      assert.strictEqual(yield* cache.get("summary", lookup, ["pr"]), "read-1");
      yield* TestClock.adjust("61 seconds");
      assert.strictEqual(yield* cache.get("summary", lookup, ["pr"]), "read-1");
      yield* TestClock.adjust(PullRequestReadCache.PULL_REQUEST_READ_CACHE_TTL_MS - 61_000);
      assert.strictEqual(yield* cache.get("summary", lookup, ["pr"]), "read-2");
      assert.strictEqual(reads, 2);
    }).pipe(Effect.provide(KeyValueStore.layerMemory)),
  );

  it.effect("does not persist failed GitHub reads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pr-cache-" });
      const cache = yield* cacheLayer(directory);
      const error = new PullRequestOperationError({ operation: "summary", detail: "unavailable" });
      yield* cache.get("summary", Effect.fail(error)).pipe(Effect.flip);
      const restarted = yield* cacheLayer(directory);
      assert.strictEqual(yield* restarted.get("summary", Effect.succeed("recovered")), "recovered");
    }),
  );

  it.effect("cancels abandoned reads without blocking invalidation", () =>
    Effect.gen(function* () {
      const cache = yield* PullRequestReadCache.make;
      const started = yield* Deferred.make<void>();
      const read = yield* cache
        .get("summary", Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)), [
          "pr",
        ])
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(read);
      yield* cache.invalidate("pr");
      assert.strictEqual(yield* cache.get("summary", Effect.succeed("fresh"), ["pr"]), "fresh");
    }).pipe(Effect.provide(KeyValueStore.layerMemory)),
  );

  it.effect(
    "invalidates multiple scopes in one backing write while preserving unrelated scopes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pr-cache-batch-" });
        const baseLayer = KeyValueStore.layerFileSystem(directory);
        let revisionWrites = 0;
        const countingStore = Layer.effect(
          KeyValueStore.KeyValueStore,
          Effect.gen(function* () {
            const store = yield* KeyValueStore.KeyValueStore;
            return KeyValueStore.make({
              ...store,
              set: (key, value) =>
                Effect.suspend(() => {
                  if (key === "revisions") revisionWrites += 1;
                  return store.set(key, value);
                }),
            });
          }),
        ).pipe(Layer.provide(baseLayer));

        const cache = yield* PullRequestReadCache.make.pipe(Effect.provide(countingStore));
        let reads = 0;
        const lookup = Effect.sync(() => String(++reads));
        yield* cache.get("first", lookup, ["project", "pr-1"]);
        yield* cache.get("second", lookup, ["repo", "pr-2"]);
        yield* cache.get("third", lookup, ["other-project", "pr-3"]);

        yield* cache.invalidateMany(["pr-1", "repo", "pr-1"]);
        assert.strictEqual(revisionWrites, 1);

        yield* cache.invalidateMany([]);
        assert.strictEqual(revisionWrites, 1);

        const restarted = yield* cacheLayer(directory);
        assert.strictEqual(yield* restarted.get("first", lookup, ["project", "pr-1"]), "4");
        assert.strictEqual(yield* restarted.get("second", lookup, ["repo", "pr-2"]), "5");
        assert.strictEqual(yield* restarted.get("third", lookup, ["other-project", "pr-3"]), "3");
      }),
  );

  it.effect("locks reads and invalidations by exact scope instead of a shared stripe", () =>
    Effect.gen(function* () {
      const cache = yield* PullRequestReadCache.make;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const read = yield* cache
        .get(
          "summary",
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as("old"),
          ),
          ["project", "pr-a"],
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const stripe = (scope: string) => (Hash.string(scope) >>> 0) % 64;
      const collidingScope = Array.from(
        { length: 128 },
        (_, index) => `pr-collision-${index}`,
      ).find((scope) => stripe(scope) === stripe("pr-a"));
      assert.isDefined(collidingScope);
      const unrelated = yield* cache
        .invalidateMany([collidingScope!])
        .pipe(Effect.forkChild({ startImmediately: true }));
      assert.isDefined(unrelated.pollUnsafe());
      yield* Fiber.join(unrelated);
      const invalidateShared = yield* cache
        .invalidate("pr-a")
        .pipe(Effect.forkChild({ startImmediately: true }));
      assert.isUndefined(invalidateShared.pollUnsafe());
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(read);
      yield* Fiber.join(invalidateShared);
    }).pipe(Effect.provide(KeyValueStore.layerMemory)),
  );

  it.effect("does not wedge a scope when waiting reads or invalidations are interrupted", () =>
    Effect.gen(function* () {
      const cache = yield* PullRequestReadCache.make;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const read = yield* cache
        .get(
          "summary",
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as("old"),
          ),
          ["pr"],
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const invalidate = yield* cache
        .invalidate("pr")
        .pipe(Effect.forkChild({ startImmediately: true }));
      const queuedRead = yield* cache
        .get("other", Effect.succeed("queued"), ["pr"])
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Fiber.interrupt(invalidate);
      yield* Fiber.interrupt(queuedRead);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(read);
      yield* cache.invalidate("pr");
      assert.strictEqual(yield* cache.get("summary", Effect.succeed("fresh"), ["pr"]), "fresh");
    }).pipe(Effect.provide(KeyValueStore.layerMemory)),
  );
});
