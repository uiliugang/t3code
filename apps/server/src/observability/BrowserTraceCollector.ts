import {
  isDroppableRoutineTraceRecord,
  routineSpan,
  type TraceRecord,
  type TraceSink,
} from "@t3tools/shared/observability";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export interface BrowserTraceCollectorOptions {
  readonly sampleRoutineSpans?: boolean;
}

export class BrowserTraceCollector extends Context.Service<
  BrowserTraceCollector,
  {
    readonly record: (records: ReadonlyArray<TraceRecord>) => Effect.Effect<void>;
  }
>()("t3/observability/BrowserTraceCollector") {}

/** @public */
export const make = (
  sink: TraceSink,
  options?: BrowserTraceCollectorOptions,
): BrowserTraceCollector["Service"] => {
  const sampleRoutineSpans = options?.sampleRoutineSpans === true;
  return BrowserTraceCollector.of({
    record: Effect.fn("BrowserTraceCollector.record", { attributes: routineSpan })(
      function (records) {
        return Effect.sync(() => {
          for (const record of records) {
            if (sampleRoutineSpans && isDroppableRoutineTraceRecord(record)) {
              continue;
            }
            sink.push(record);
          }
        });
      },
    ),
  });
};

export const layer = (sink: TraceSink, options?: BrowserTraceCollectorOptions) =>
  Layer.succeed(BrowserTraceCollector, make(sink, options));
