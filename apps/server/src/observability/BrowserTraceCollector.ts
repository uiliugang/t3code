import {
  isDroppableRoutineTraceRecord,
  type TraceRecord,
  type TraceSink,
} from "@t3tools/shared/observability";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class BrowserTraceCollector extends Context.Service<
  BrowserTraceCollector,
  {
    readonly record: (records: ReadonlyArray<TraceRecord>) => Effect.Effect<void>;
  }
>()("t3/observability/BrowserTraceCollector") {}

export interface BrowserTraceCollectorOptions {
  readonly sink: TraceSink;
  /** Applies the server trace file's routine success sampling to browser-exported spans. */
  readonly sampleRoutineSpans?: boolean;
}

/** @public */
export const make = ({
  sink,
  sampleRoutineSpans = false,
}: BrowserTraceCollectorOptions): BrowserTraceCollector["Service"] =>
  BrowserTraceCollector.of({
    record: Effect.fn("BrowserTraceCollector.record")(function (records) {
      return Effect.sync(() => {
        for (const record of records) {
          if (sampleRoutineSpans && isDroppableRoutineTraceRecord(record)) continue;
          sink.push(record);
        }
      });
    }),
  });

export const layer = (options: BrowserTraceCollectorOptions) =>
  Layer.succeed(BrowserTraceCollector, make(options));
