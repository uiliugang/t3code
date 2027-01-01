import * as Schema from "effect/Schema";
import { ProjectId, ThreadId } from "./baseSchemas.ts";
import { ChatImageAttachment } from "./chatAttachment.ts";
import { ModelSelection } from "./modelSelection.ts";

const Note = Schema.String.check(Schema.isMaxLength(12000));
const Field = Schema.String.check(Schema.isMaxLength(512));
const DebugEdit = Schema.Struct({
  file: Schema.optionalKey(Schema.String),
  line: Schema.Int,
  before: Schema.String,
  after: Schema.String,
  purpose: Schema.String,
  fields: Schema.optionalKey(Schema.Array(Schema.String)),
  action: Schema.optionalKey(Schema.Literals(["write", "ignore", "observe"])),
});
const DebugPlanFile = Schema.Struct({
  path: Schema.String,
  hash: Schema.String,
});
export const DebugAssessment = Schema.Struct({
  steps: Schema.String,
  causes: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      status: Schema.Literals(["confirmed", "excluded", "unknown"]),
      evidence: Schema.String,
      next: Schema.String,
    }),
  ),
  result: Schema.String,
  verification: Schema.Literals(["passed", "failed", "mismatch", "unverified", "aborted"]),
});
export type DebugAssessment = typeof DebugAssessment.Type;
export const DebugRound = Schema.Struct({
  id: Schema.String,
  at: Schema.Number,
  source: Schema.Literals(["report", "manual", "browser", "terminal", "preview"]),
  version: Schema.String,
  command: Schema.String,
  evidence: Schema.String,
  assessment: Schema.NullOr(DebugAssessment),
});
export type DebugRound = typeof DebugRound.Type;
export const DebugPlan = Schema.Struct({
  browser: Schema.Boolean,
  file: Schema.String,
  files: Schema.optionalKey(Schema.Array(DebugPlanFile)),
  fields: Schema.optionalKey(Schema.Array(Schema.String)),
  runs: Schema.optionalKey(Schema.Int),
  appliedAt: Schema.NullOr(Schema.Number),
  id: Schema.String,
  kind: Schema.Literals(["probe", "fix"]),
  edits: Schema.Array(DebugEdit),
  fingerprint: Schema.String,
  deadline: Schema.Number,
  command: Schema.String,
});
export type DebugPlan = typeof DebugPlan.Type;
export const RuntimeDebugSession = Schema.Struct({
  id: Schema.String,
  revision: Schema.Int,
  threadId: ThreadId,
  projectId: ProjectId,
  model: ModelSelection,
  root: Schema.String,
  repository: Schema.String,
  target: Schema.String,
  file: Schema.String,
  files: Schema.optionalKey(Schema.Array(Schema.String)),
  problem: Schema.String,
  rounds: Schema.Array(DebugRound),
  phase: Schema.Literals([
    "ready",
    "analyzing",
    "proposed",
    "approved",
    "armed",
    "running",
    "ended",
  ]),
  plan: Schema.NullOr(DebugPlan),
  expansion: Schema.optionalKey(Schema.NullOr(DebugPlan)),
  fix: Schema.NullOr(DebugPlan),
  cleanup: Schema.Literals(["none", "pending", "clean", "manual", "unknown"]),
  details: Schema.String,
  notice: Schema.String,
});
export type RuntimeDebugSession = typeof RuntimeDebugSession.Type;
export const RuntimeDebugQuery = Schema.Struct({ threadId: ThreadId });
export const RuntimeDebugAction = Schema.Struct({
  threadId: ThreadId,
  revision: Schema.Int,
  id: Field,
  request: Schema.Union([
    Schema.Struct({
      type: Schema.Literal("start"),
      problem: Note,
      model: ModelSelection,
      repository: Field,
      target: Field,
      file: Field,
      attachments: Schema.optionalKey(Schema.Array(ChatImageAttachment)),
    }),
    Schema.Struct({
      type: Schema.Literal("report"),
      source: Schema.Literals(["manual", "browser"]),
      evidence: Note,
      attachments: Schema.optionalKey(Schema.Array(ChatImageAttachment)),
    }),
    Schema.Struct({
      type: Schema.Literal("analyze"),
      browser: Schema.optionalKey(Schema.Boolean),
      intent: Schema.Literals(["review", "probe", "fix"]),
      instructions: Note,
      command: Field,
      file: Field,
      files: Schema.optionalKey(Schema.Array(Field)),
    }),
    Schema.Struct({
      type: Schema.Literal("expand"),
      browser: Schema.optionalKey(Schema.Boolean),
      intent: Schema.Literal("probe"),
      instructions: Note,
      command: Field,
      file: Field,
      files: Schema.optionalKey(Schema.Array(Field)),
      extendDeadline: Schema.optionalKey(Schema.Boolean),
      additionalRounds: Schema.optionalKey(Schema.Int),
    }),
    Schema.Struct({ type: Schema.Literals(["confirm", "write"]), planId: Field }),
    Schema.Struct({ type: Schema.Literal("confirmExpansion"), planId: Field }),
    Schema.Struct({ type: Schema.Literal("rejectExpansion"), planId: Field }),
    Schema.Struct({ type: Schema.Literals(["run", "preview"]), command: Field }),
    Schema.Struct({ type: Schema.Literals(["reject", "stop", "end", "cleanup"]) }),
  ]),
});
export type RuntimeDebugAction = typeof RuntimeDebugAction.Type;
export class RuntimeDebugError extends Schema.TaggedError<RuntimeDebugError>()(
  "RuntimeDebugError",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}
