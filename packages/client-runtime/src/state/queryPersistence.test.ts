import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { runCachePersistence } from "./cachePersistence.ts";
import { EnvironmentQueryStore, persistQuery } from "./queryPersistence.ts";

const env = EnvironmentId.make("one");
const persisted = persistQuery(Schema.Struct({ title: Schema.String }));

function store(records = new Map<string, string>()) {
  return {
    load: (environmentId: EnvironmentId, key: string) =>
      Effect.sync(() => Option.fromUndefinedOr(records.get(`${environmentId}:${key}`))),
    save: (environmentId: EnvironmentId, key: string, payload: string) =>
      Effect.sync(() => {
        records.set(`${environmentId}:${key}`, payload);
      }),
  };
}

describe("query persistence", () => {
  it.effect("ignores corrupt or incompatible records", () =>
    Effect.gen(function* () {
      expect(yield* persisted.load(env, "broken")).toEqual(Option.none());
      expect(yield* persisted.load(env, "incompatible")).toEqual(Option.none());
    }).pipe(
      Effect.provideService(
        EnvironmentQueryStore,
        store(
          new Map([
            ["one:broken", "not json"],
            ["one:incompatible", '{"title":42}'],
          ]),
        ),
      ),
    ),
  );

  it.effect("persists cached snapshots without creating a runCachePersistence span", () =>
    Effect.gen(function* () {
      const spanNames: Array<string> = [];
      const tracer = Tracer.make({
        span: (options) => {
          spanNames.push(options.name);
          return new Tracer.NativeSpan(options);
        },
      });
      const queue = yield* Queue.unbounded<string>();
      const persistedValue = yield* Deferred.make<string>();
      yield* Queue.offer(queue, "snapshot-1");

      const fiber = yield* runCachePersistence(queue, (value) =>
        Deferred.succeed(persistedValue, value).pipe(
          Effect.asVoid,
          Effect.withSpan("persistSnapshot"),
        ),
      ).pipe(Effect.withTracer(tracer), Effect.forkChild({ startImmediately: true }));

      yield* TestClock.adjust("500 millis");
      expect(yield* Deferred.await(persistedValue)).toBe("snapshot-1");

      yield* Fiber.interrupt(fiber);
      expect(spanNames).toEqual(["persistSnapshot"]);
    }),
  );

  it.effect(
    "merges a burst of queued updates into the latest value after the debounce window",
    () =>
      Effect.gen(function* () {
        const queue = yield* Queue.sliding<string>(1);
        const persisted = yield* Ref.make<ReadonlyArray<string>>([]);
        const fiber = yield* runCachePersistence(
          queue,
          (value) => Ref.update(persisted, (current) => [...current, value]),
          "10 seconds",
          "1 second",
        ).pipe(Effect.forkChild({ startImmediately: true }));

        yield* Queue.offer(queue, "first");
        yield* Queue.offer(queue, "second");
        yield* Queue.offer(queue, "third");
        yield* TestClock.adjust("999 millis");
        expect(yield* Ref.get(persisted)).toEqual([]);
        yield* TestClock.adjust("1 millis");
        expect(yield* Ref.get(persisted)).toEqual(["third"]);

        yield* Fiber.interrupt(fiber);
      }),
  );

  it.effect(
    "flushes immediately at 0ms when signaled during debounce, interval backoff, or an in-flight write",
    () =>
      Effect.gen(function* () {
        const queue = yield* Queue.sliding<string>(1);
        const flush = yield* Queue.sliding<void>(1);
        const persisted = yield* Ref.make<ReadonlyArray<string>>([]);
        const blockSecond = yield* Deferred.make<void>();
        const secondStarted = yield* Deferred.make<void>();
        let writes = 0;
        const fiber = yield* runCachePersistence(
          queue,
          (value) =>
            Effect.gen(function* () {
              writes += 1;
              if (writes === 2) {
                yield* Deferred.succeed(secondStarted, undefined);
                yield* Deferred.await(blockSecond);
              }
              yield* Ref.update(persisted, (current) => [...current, value]);
            }),
          "2 minutes",
          "500 millis",
          flush,
        ).pipe(Effect.forkChild({ startImmediately: true }));

        yield* Queue.offer(queue, "snap-1");
        yield* Effect.yieldNow;
        // Flush breaks debounce immediately without advancing the clock.
        yield* Queue.offer(flush, undefined);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(yield* Ref.get(persisted)).toEqual(["snap-1"]);

        // Queue a newer snapshot while sleeping in the 2-minute interval, then flush at 0ms (no debounce wait).
        yield* Queue.offer(queue, "snap-2");
        yield* Queue.offer(flush, undefined);
        yield* Deferred.await(secondStarted);

        // While snap-2 is still writing, queue snap-3 and signal flush -> persists immediately when snap-2 finishes.
        yield* Queue.offer(queue, "snap-3");
        yield* Queue.offer(flush, undefined);
        yield* Deferred.succeed(blockSecond, undefined);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(yield* Ref.get(persisted)).toEqual(["snap-1", "snap-2", "snap-3"]);

        yield* Fiber.interrupt(fiber);
      }),
  );
});
