import * as Tracer from "effect/Tracer";

export function makeSpanCollector(onEnd?: (span: Tracer.NativeSpan) => void) {
  const ended: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        ended.push(span);
        onEnd?.(span);
      };
      return span;
    },
  });
  return { ended, tracer };
}
