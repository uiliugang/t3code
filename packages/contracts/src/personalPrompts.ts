import * as Schema from "effect/Schema";
import { AuthSessionId, MessageId, NonNegativeInt, ProjectId } from "./baseSchemas.ts";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "./chatAttachment.ts";

const selection = {
  projectId: ProjectId,
  messageId: MessageId,
  digest: Schema.String,
  revision: Schema.NullOr(Schema.String),
};

export const PersonalPromptRow = Schema.Struct({
  ...selection,
  project: Schema.String,
  time: Schema.String,
  snippet: Schema.String,
  name: Schema.String,
  favorite: Schema.Boolean,
  omitted: Schema.Boolean,
});
export type PersonalPromptRow = typeof PersonalPromptRow.Type;

export const PersonalPromptRead = Schema.Struct({
  sessionId: AuthSessionId,
  request: Schema.Union([
    Schema.Struct({
      type: Schema.Literal("search"),
      query: Schema.String.check(Schema.isMaxLength(500)),
      projectId: Schema.NullOr(ProjectId),
      favorites: Schema.Boolean,
      offset: NonNegativeInt,
    }),
    Schema.Struct({ type: Schema.Literal("preview"), ...selection }),
  ]),
});
export type PersonalPromptRead = typeof PersonalPromptRead.Type;

export const PersonalPromptWrite = Schema.Struct({
  sessionId: AuthSessionId,
  ...selection,
  change: Schema.Union([
    Schema.Struct({ type: Schema.Literals(["add", "remove", "insert"]) }),
    Schema.Struct({
      type: Schema.Literal("edit"),
      name: Schema.String.check(Schema.isMaxLength(120)),
      body: Schema.String.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
    }),
  ]),
});
export type PersonalPromptWrite = typeof PersonalPromptWrite.Type;

export const PersonalPromptResult = Schema.Struct({
  rows: Schema.Array(PersonalPromptRow),
  more: Schema.Boolean,
  body: Schema.NullOr(Schema.String),
  unavailable: Schema.Boolean,
  /** Only returned to an editor whose original source is still readable. */
  conflict: Schema.optionalKey(
    Schema.Struct({
      revision: Schema.String,
      name: Schema.String,
      body: Schema.String,
    }),
  ),
});
export type PersonalPromptResult = typeof PersonalPromptResult.Type;

export class PersonalPromptError extends Schema.TaggedError<PersonalPromptError>()(
  "PersonalPromptError",
  { cause: Schema.optionalKey(Schema.String) },
) {
  override get message() {
    return "Could not access personal prompts.";
  }
}
