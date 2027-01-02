import { ComparisonCandidate, ModelComparison, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const StoredCandidate = Schema.Struct({
  ...ComparisonCandidate.fields,
  retryRequestId: Schema.optional(Schema.String),
});
export const StoredComparison = Schema.Struct({
  ...ModelComparison.fields,
  mainBranchBaseline: Schema.optionalKey(Schema.Boolean),
  candidates: Schema.Array(StoredCandidate),
});
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredComparison));

export const makeComparisonLoader = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return Effect.fn("ModelComparison.load")(function* (threadId: ThreadId) {
    const [row] = yield* sql<{ data: string }>`
      SELECT data FROM model_comparisons WHERE id = (
        SELECT comparison_id FROM model_comparison_candidates WHERE thread_id = ${threadId}
      )`;
    return row ? yield* decode(row.data) : null;
  });
});

export function matchesBaselines(
  expected: ModelComparison["baselines"],
  actual: ModelComparison["baselines"] | undefined,
) {
  return (
    actual !== undefined &&
    actual.length === expected.length &&
    expected.every(({ path, commit }) =>
      actual.some((pin) => pin.path === path && pin.commit === commit),
    )
  );
}
