import * as Schema from "effect/Schema";
import { EnvironmentId, NonNegativeInt, PositiveInt, ProjectId, ThreadId } from "./baseSchemas.ts";

export const taskBudgetMetrics = ["minutes", "tokens", "usd", "agents", "retries"] as const;
export type TaskBudgetMetric = (typeof taskBudgetMetrics)[number];

const dollars = Schema.Number.check(
  Schema.isGreaterThan(0),
  Schema.makeFilter(
    (value) =>
      Number.isSafeInteger(Math.round(value * 100)) && Math.round(value * 100) / 100 === value,
  ),
);

// Missing fields inherit the saved project snapshot. An explicit null removes the limit.
export const TaskBudgetLimits = Schema.Struct({
  minutes: Schema.optionalKey(Schema.NullOr(PositiveInt)),
  tokens: Schema.optionalKey(Schema.NullOr(PositiveInt)),
  usd: Schema.optionalKey(Schema.NullOr(dollars)),
  agents: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  retries: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
});
export type TaskBudgetLimits = typeof TaskBudgetLimits.Type;

export const TaskBudgetUsage = Schema.Struct({
  seconds: Schema.Number,
  tokens: NonNegativeInt,
  usd: Schema.Number,
  agents: NonNegativeInt,
  retries: NonNegativeInt,
});
export type TaskBudgetUsage = typeof TaskBudgetUsage.Type;

export const LinkedTaskUsage = Schema.Struct({
  tokens: NonNegativeInt,
  usd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  incompleteTokens: Schema.Boolean,
  incompleteCost: Schema.Boolean,
  agents: Schema.optionalKey(NonNegativeInt),
  retries: Schema.optionalKey(NonNegativeInt),
  agentGrantIds: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isUUID()))),
});
export type LinkedTaskUsage = typeof LinkedTaskUsage.Type;

export const TaskBudgetSnapshot = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  projectId: ProjectId,
  revision: NonNegativeInt,
  defaults: TaskBudgetLimits,
  currentDefaults: TaskBudgetLimits,
  overrides: TaskBudgetLimits,
  used: TaskBudgetUsage,
  members: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      environmentId: Schema.optionalKey(EnvironmentId),
      tokens: NonNegativeInt,
      usd: Schema.Number,
    }),
  ),
  prices: Schema.Array(
    Schema.Struct({
      model: Schema.String,
      inputPerMillion: Schema.Number,
      outputPerMillion: Schema.Number,
      cacheReadPerMillion: Schema.Number,
      cacheWritePerMillion: Schema.Number,
    }),
  ),
  incompleteTokens: Schema.Boolean,
  incompleteCost: Schema.Boolean,
  remotePending: Schema.Boolean,
  inFlight: NonNegativeInt,
  uncertain: Schema.Boolean,
  status: Schema.Literals(["open", "draining", "paused", "ended"]),
  warning: Schema.Array(Schema.Literals(taskBudgetMetrics)),
  exhausted: Schema.Array(Schema.Literals(taskBudgetMetrics)),
  noticeId: NonNegativeInt,
});
export type TaskBudgetSnapshot = typeof TaskBudgetSnapshot.Type;

export const TaskBudgetChange = Schema.Struct({
  threadId: ThreadId,
  revision: NonNegativeInt,
  action: Schema.Union([
    Schema.Struct({ type: Schema.Literal("end") }),
    Schema.Struct({ type: Schema.Literal("release") }),
    Schema.Struct({
      type: Schema.Literal("set"),
      overrides: TaskBudgetLimits,
      restore: Schema.Array(Schema.Literals(taskBudgetMetrics)),
    }),
    Schema.Struct({ type: Schema.Literal("extend"), amounts: TaskBudgetLimits }),
  ]),
});
export type TaskBudgetChange = typeof TaskBudgetChange.Type;

export class TaskBudgetError extends Schema.TaggedError<TaskBudgetError>()("TaskBudgetError", {
  reason: Schema.Literals(["stale", "ended", "disabled", "missing", "storage", "invalid"]),
}) {
  override get message() {
    switch (this.reason) {
      case "stale":
        return "This budget has changed. Check the latest limits before continuing.";
      case "ended":
        return "This task has ended.";
      case "disabled":
        return "Task budgets are disabled for this environment.";
      case "missing":
        return "Task not found.";
      case "storage":
        return "Could not access task budgets.";
      case "invalid":
        return "Invalid task budget.";
    }
  }
}

export function taskBudgetValue(used: TaskBudgetUsage, metric: TaskBudgetMetric) {
  return metric === "minutes" ? used.seconds / 60 : used[metric];
}
