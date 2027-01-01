import * as Schema from "effect/Schema";
import { NonNegativeInt, RunId, ThreadId } from "./baseSchemas.ts";
import { ThreadRepositoryTarget } from "./workspace.ts";

export const SelectiveUndoScope = Schema.Struct({
  threadId: ThreadId,
  runId: RunId,
  turnCount: NonNegativeInt,
  repositoryTarget: Schema.optional(ThreadRepositoryTarget),
  repositoryPath: Schema.NullOr(Schema.NonEmptyString),
});
export type SelectiveUndoScope = typeof SelectiveUndoScope.Type;

const Selection = Schema.Struct({
  path: Schema.NonEmptyString.check(Schema.isMaxLength(4096)),
  hunk: Schema.optional(
    Schema.Array(Schema.Struct({ start: NonNegativeInt, count: NonNegativeInt })).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(128),
    ),
  ),
});
export type SelectiveUndoSelection = typeof Selection.Type;

export const SelectiveUndoInput = Schema.Struct({
  scope: SelectiveUndoScope,
  request: Schema.Union([
    Schema.Struct({ type: Schema.Literal("status") }),
    Schema.Struct({
      type: Schema.Literal("preview"),
      files: Schema.Array(Selection).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
    }),
    Schema.Struct({
      type: Schema.Literal("restore"),
      receipt: Schema.NonEmptyString,
      exclude: Schema.optional(Schema.Array(Schema.String).check(Schema.isMaxLength(32))),
    }),
    Schema.Struct({ type: Schema.Literal("confirm"), token: Schema.NonEmptyString }),
  ]),
});
export type SelectiveUndoInput = typeof SelectiveUndoInput.Type;

const Block = Schema.Struct({
  line: NonNegativeInt,
  current: Schema.String,
  proposed: Schema.String,
  status: Schema.Literals([
    "ready",
    "applied",
    "unchanged",
    "committed",
    "staged",
    "retained",
    "unattributed",
    "conflict",
    "ambiguous",
    "unsupported",
    "incomplete",
    "unmerged",
    "failed",
    "skipped",
    "uncertain",
  ]),
});
export type SelectiveUndoBlock = typeof Block.Type;

export const SelectiveUndoResult = Schema.Struct({
  workspace: Schema.String,
  repository: Schema.String,
  token: Schema.optional(Schema.String),
  receipt: Schema.optional(Schema.String),
  replacesReceipt: Schema.optional(Schema.Boolean),
  restorePaths: Schema.Array(Schema.String),
  restoring: Schema.Boolean,
  stale: Schema.Boolean,
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      action: Schema.Literals(["create", "remove", "modify"]),
      blocks: Schema.Array(Block),
    }),
  ),
});
export type SelectiveUndoResult = typeof SelectiveUndoResult.Type;

export class SelectiveUndoError extends Schema.TaggedError<SelectiveUndoError>()(
  "SelectiveUndoError",
  {
    reason: Schema.Literals(["disabled", "target", "expired", "unavailable"]),
  },
) {
  override get message() {
    return "Could not verify the turn and workspace for selective undo.";
  }
}
