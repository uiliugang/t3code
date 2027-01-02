import * as Schema from "effect/Schema";
import { MessageId, NonNegativeInt, ProjectId, ThreadId } from "./baseSchemas.ts";

const personal = {
  title: Schema.String.check(Schema.isMaxLength(256)),
  note: Schema.String.check(Schema.isMaxLength(16384)),
  tags: Schema.String.check(Schema.isMaxLength(1024)),
};
const position = {
  kind: Schema.Literals(["message", "paragraph", "code"]),
  index: NonNegativeInt,
};
const target = { threadId: ThreadId, messageId: MessageId };
const proof = Schema.RedactedFromValue(Schema.String.check(Schema.isMaxLength(128)));
const ownerId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const edit = { id: Schema.NonEmptyString, revision: NonNegativeInt };
export const MessageBookmarkInput = Schema.Union([
  Schema.Struct({ type: Schema.Literal("register") }),
  Schema.Struct({ type: Schema.Literal("unlock"), key: proof }),
  Schema.Struct({
    type: Schema.Literal("setProjectAccess"),
    ownerId,
    projectId: ProjectId,
    readable: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("lock"), proof }),
  Schema.Struct({ type: Schema.Literal("list"), proof, cursor: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ type: Schema.Literal("inspect"), proof, ...target }),
  Schema.Struct({ type: Schema.Literal("verify"), proof, ...target, version: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("create"),
    proof,
    ...target,
    ...position,
    version: Schema.String,
    ...personal,
  }),
  Schema.Struct({ type: Schema.Literal("edit"), proof, ...edit, ...personal }),
  Schema.Struct({ type: Schema.Literal("remove"), proof, ...edit }),
  Schema.Struct({ type: Schema.Literal("read"), proof, id: Schema.NonEmptyString }),
]);
export type MessageBookmarkInput = typeof MessageBookmarkInput.Type;

const MessageBookmark = Schema.Struct({
  ...edit,
  ...personal,
  ...position,
  createdAt: Schema.Number,
  source: Schema.NullOr(
    Schema.Struct({
      ...target,
      projectId: ProjectId,
      project: Schema.String,
      thread: Schema.String,
      version: Schema.String,
    }),
  ),
  lost: Schema.Boolean,
});
export type MessageBookmark = typeof MessageBookmark.Type;

export const MessageBookmarkResult = Schema.Union([
  Schema.Struct({
    type: Schema.Literals(["locked", "unavailable", "removed", "conflict", "unchanged", "ok"]),
  }),
  Schema.Struct({ type: Schema.Literal("registered"), key: proof }),
  Schema.Struct({ type: Schema.Literal("unlocked"), proof, ownerId: Schema.optionalKey(ownerId) }),
  Schema.Struct({
    type: Schema.Literal("list"),
    ownerId: Schema.optionalKey(ownerId),
    items: Schema.Array(MessageBookmark),
    cursor: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("saved"), id: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("content"),
    text: Schema.String,
    citationStart: Schema.optionalKey(NonNegativeInt),
    bookmarkTextHash: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))),
    version: Schema.String,
    ...position,
  }),
]);
export type MessageBookmarkResult = typeof MessageBookmarkResult.Type;
export class MessageBookmarkError extends Schema.TaggedError<MessageBookmarkError>()(
  "MessageBookmarkError",
  {},
) {}
