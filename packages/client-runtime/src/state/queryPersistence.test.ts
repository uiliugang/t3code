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
});
