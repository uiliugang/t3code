import * as Schema from "effect/Schema";
import { ProjectId, ThreadId, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { PreviewTabId } from "./preview.ts";

const Field = Schema.String.check(Schema.isMaxLength(2048));
const Id = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
export const BrowserTestStep = Schema.Struct({
  kind: Schema.Literals([
    "click",
    "fill",
    "select",
    "navigate",
    "reload",
    "visible",
    "text",
    "value",
  ]),
  target: Field,
  value: Field,
});
export type BrowserTestStep = typeof BrowserTestStep.Type;
const Steps = Schema.Array(BrowserTestStep).check(Schema.isMaxLength(100));
export const BrowserTestDraft = Schema.Struct({
  name: Id,
  start: Field,
  steps: Steps,
  parameters: Schema.Array(
    Schema.Struct({
      name: Id,
      kind: Schema.Literals(["required", "default", "secret"]),
      value: Field,
    }),
  ).check(Schema.isMaxLength(32)),
  timeout: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60 })),
});
export type BrowserTestDraft = typeof BrowserTestDraft.Type;
const Version = { id: Id, version: PositiveInt };
export const BrowserTestVersion = Schema.Struct({ ...Version, ...BrowserTestDraft.fields });
export type BrowserTestVersion = typeof BrowserTestVersion.Type;
const Values = Schema.Record(Id, Field);
export const BrowserTestRule = Schema.Struct({
  ...Version,
  source: Schema.Literals(["agent", "pr", "workflow"]),
  origin: Field,
  repository: Field,
  opened: Schema.Boolean,
  updated: Schema.Boolean,
  workflow: Field,
  step: Field,
  values: Values,
  retry: Schema.Boolean,
});
export type BrowserTestRule = typeof BrowserTestRule.Type;
export const BrowserTestLogLimit = 16;
const BrowserTestLogMaxBytes = 1024;
export const BrowserTestLog = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("navigation"),
    status: Schema.Literals(["1xx", "2xx", "3xx", "4xx", "5xx", "failed"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("console"),
    level: Schema.Literals(["debug", "info", "log", "warn", "error", "other"]),
  }),
  Schema.Struct({ kind: Schema.Literal("exception") }),
  Schema.Struct({
    kind: Schema.Literal("operation"),
    outcome: Schema.Literals(["ok", "assertion", "action", "environment", "blocked", "unknown"]),
  }),
]);
const BrowserTestLogs = Schema.Array(BrowserTestLog).check(
  Schema.isMaxLength(BrowserTestLogLimit),
  Schema.makeFilter(
    (logs: ReadonlyArray<typeof BrowserTestLog.Type>) =>
      JSON.stringify(logs).length <= BrowserTestLogMaxBytes ||
      "Browser test logs exceed the size limit.",
  ),
);
export const BrowserTestRun = Schema.Struct({
  runId: Id,
  test: BrowserTestVersion,
  source: Schema.Literals(["manual", "agent", "pr", "workflow"]),
  actor: Field,
  origin: Field,
  started: Schema.Number,
  ended: Schema.optionalKey(Schema.Number),
  build: Field,
  requested: Field,
  attempt: PositiveInt,
  previous: Schema.optionalKey(Id),
  repository: Schema.optionalKey(Field),
  prUrl: Schema.optionalKey(Field),
  number: Schema.optionalKey(PositiveInt),
  workflow: Schema.optionalKey(Field),
  workflowRun: Schema.optionalKey(Field),
  step: Schema.optionalKey(Field),
  parameters: Values,
  status: Schema.Literals([
    "queued",
    "running",
    "passed",
    "unchecked",
    "assertion",
    "action",
    "environment",
    "blocked",
    "cancelled",
    "unknown",
  ]),
  reason: Field,
  completed: Schema.Number,
  page: Field,
  actual: Schema.optionalKey(Field),
  logs: Schema.optionalKey(BrowserTestLogs),
});
export type BrowserTestRun = typeof BrowserTestRun.Type;
export const BrowserTestCommand = Schema.Struct({
  projectId: ProjectId,
  action: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("list"),
      id: Schema.optionalKey(Id),
      before: Schema.optionalKey(Schema.Number),
      pullRequest: Schema.optionalKey(
        Schema.Struct({ repository: Field, number: PositiveInt, sha: Field }),
      ),
      runId: Schema.optionalKey(Id),
    }),
    Schema.Struct({
      kind: Schema.Literal("save"),
      draft: BrowserTestDraft,
      base: Schema.optionalKey(Schema.Struct(Version)),
    }),
    Schema.Struct({ kind: Schema.Literal("remove"), ...Version }),
    Schema.Struct({ kind: Schema.Literal("rule"), rule: BrowserTestRule, enabled: Schema.Boolean }),
    Schema.Struct({
      kind: Schema.Literal("run"),
      ...Version,
      origin: Field,
      values: Values,
      requestId: Id,
      previous: Schema.optionalKey(Id),
    }),
    Schema.Struct({ kind: Schema.Literal("cancel"), runId: Id }),
    Schema.Struct({
      kind: Schema.Literal("record"),
      threadId: ThreadId,
      tabId: PreviewTabId,
      recordingId: Id,
      operation: Schema.Literals([
        "start",
        "poll",
        "pick",
        "resume",
        "stop",
        "sensitive",
        "normal",
      ]),
    }),
  ]),
});
export type BrowserTestCommand = typeof BrowserTestCommand.Type;
export const BrowserTestResult = Schema.Struct({
  tests: Schema.optionalKey(Schema.Array(BrowserTestVersion)),
  rules: Schema.optionalKey(Schema.Array(BrowserTestRule)),
  runs: Schema.optionalKey(Schema.Array(BrowserTestRun)),
  recording: Schema.optionalKey(
    Schema.Struct({
      start: Field,
      steps: Steps,
      picked: Schema.optionalKey(Field),
      warning: Schema.optionalKey(Field),
    }),
  ),
});
export type BrowserTestResult = typeof BrowserTestResult.Type;
export class BrowserTestError extends Schema.TaggedError<BrowserTestError>()("BrowserTestError", {
  cause: Schema.optionalKey(Schema.String),
  message: Schema.String,
}) {}
