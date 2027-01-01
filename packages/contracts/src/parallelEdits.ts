import * as Schema from "effect/Schema";
import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

// A zero count denotes the gap after `start` lines, including the gap at the beginning.
const Location = Schema.Struct({ start: Schema.Number, count: Schema.Number });
export type EditLocation = typeof Location.Type;

const EditBlock = Schema.Struct({
  before: Location,
  after: Location,
  removed: Schema.Array(Schema.String),
  added: Schema.Array(Schema.String),
});
export type EditBlock = typeof EditBlock.Type;

const ParallelEdit = Schema.Struct({
  id: Schema.String,
  peer: ThreadId,
  title: Schema.String,
  repository: Schema.String,
  cwd: Schema.String,
  peerCwd: Schema.String,
  original: Schema.String,
  path: Schema.String,
  peerPath: Schema.String,
  base: Schema.NullOr(Schema.String),
  overlap: Schema.NullOr(Location),
  ignored: Schema.Boolean,
  reason: Schema.NullOr(Schema.Literals(["binary", "limit", "baseline", "mapping", "pending"])),
});
export type ParallelEdit = typeof ParallelEdit.Type;

export const ParallelEditRequest = Schema.Struct({
  threadId: ThreadId,
  detailId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ParallelEditRequest = typeof ParallelEditRequest.Type;

export const ParallelEditSnapshot = Schema.Struct({
  limited: Schema.Boolean,
  edits: Schema.Array(ParallelEdit),
  detail: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      current: Schema.Array(EditBlock),
      other: Schema.Array(EditBlock),
    }),
  ),
});
export type ParallelEditSnapshot = typeof ParallelEditSnapshot.Type;

export const ParallelEditPreference = Schema.Struct({
  threadId: ThreadId,
  id: TrimmedNonEmptyString,
  ignored: Schema.Boolean,
});
export type ParallelEditPreference = typeof ParallelEditPreference.Type;
