import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

// Debounce before each persist so bursts collapse to the latest queued value.
// Long-lived loop fiber stays untraced so it never accumulates span events or logs interrupt noise.
export const runCachePersistence = Effect.fnUntraced(function* <A, E, R>(
  queue: Queue.Queue<A>,
  persist: (value: A) => Effect.Effect<void, E, R>,
  interval: Duration.Input = "10 seconds",
  debounce: Duration.Input = "500 millis",
) {
  while (true) {
    let next = yield* Queue.take(queue);
    yield* Effect.sleep(debounce);
    next = Option.getOrElse(yield* Queue.poll(queue), () => next);
    yield* persist(next);
    yield* Effect.sleep(interval);
  }
});
