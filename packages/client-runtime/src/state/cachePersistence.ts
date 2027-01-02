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
  flush?: Queue.Queue<void>,
) {
  const sleepOrFlush = (duration: Duration.Input): Effect.Effect<"timeout" | "flushed"> =>
    flush === undefined
      ? Effect.sleep(duration).pipe(Effect.as("timeout" as const))
      : Queue.take(flush).pipe(
          Effect.as("flushed" as const),
          Effect.timeoutOrElse({
            duration,
            orElse: () => Effect.succeed("timeout" as const),
          }),
        );

  let flushed = false;
  while (true) {
    let next = yield* Queue.take(queue);
    if (!flushed) {
      yield* sleepOrFlush(debounce);
    }
    next = Option.getOrElse(yield* Queue.poll(queue), () => next);
    flushed = false;
    yield* persist(next);
    if (flush !== undefined && Option.isSome(yield* Queue.poll(flush))) {
      flushed = true;
      continue;
    }
    const wake = yield* sleepOrFlush(interval);
    if (wake === "flushed") {
      flushed = true;
    }
  }
});
