import {
  type TaskBudgetLimits,
  type TaskBudgetMetric,
  type TaskBudgetSnapshot,
  taskBudgetMetrics,
  taskBudgetValue,
} from "@t3tools/contracts";
import { msg, type M } from "gt-i18n";

export const budgetLabels = {
  minutes: msg("Execution time (min)"),
  tokens: msg("Tokens"),
  usd: msg("Estimated cost (USD)"),
  agents: msg("Subagents"),
  retries: msg("Automatic retries"),
};

export function budgetStatus(budget: TaskBudgetSnapshot, m: M) {
  switch (budget.status) {
    case "ended":
      return m(msg("Task ended"));
    case "paused":
      return m(msg("Paused until you add budget"));
    case "draining":
      return m(msg("Budget exhausted. Finishing current requests."));
    case "open":
      if (budget.exhausted.length) return m(msg("Action limit reached"));
      if (budget.warning.length) return m(msg("80% of budget used"));
      return m(msg("Task budget"));
  }
}

export function budgetLine(budget: TaskBudgetSnapshot, key: TaskBudgetMetric, m: M) {
  const limits = { ...budget.defaults, ...budget.overrides };
  const partial =
    (key === "tokens" && budget.incompleteTokens) || (key === "usd" && budget.incompleteCost);
  const number = (value: number) => value.toLocaleString(undefined, { maximumFractionDigits: 9 });
  const used = key === "minutes" ? budget.used.seconds : budget.used[key];
  const limit = limits[key];
  const amount = (value: number) =>
    key === "minutes" ? m(msg`${{ seconds: number(value) }} s`) : number(value);
  const shown =
    partial && !used
      ? m(msg("Unknown"))
      : partial
        ? m(msg`At least ${{ amount: amount(used) }}`)
        : amount(used);
  if (limit == null) return shown + " / " + m(msg("Unlimited"));
  const cap = key === "minutes" ? limit * 60 : limit;
  const summary = shown + " / " + amount(cap);
  if (used > cap) return summary + " · " + m(msg`${{ amount: amount(used - cap) }} over`);
  if (partial) return summary;
  return summary + " · " + m(msg`${{ amount: amount(cap - used) }} left`);
}

export type BudgetFields = Partial<Record<TaskBudgetMetric, string>>;
export function parseBudgetFields(fields: BudgetFields, extending = false) {
  const limits: { -readonly [K in keyof TaskBudgetLimits]: TaskBudgetLimits[K] } = {};
  const invalid: TaskBudgetMetric[] = [];
  for (const key of taskBudgetMetrics) {
    const value = fields[key]?.trim();
    if (value === undefined) continue;
    if (!value) {
      if (!extending) limits[key] = null;
      continue;
    }
    const zeroAllowed = !extending && (key === "agents" || key === "retries");
    if (
      !(key === "usd" ? /^\d+(?:\.\d{1,2})?$/ : /^\d+$/).test(value) ||
      (!zeroAllowed && Number(value) === 0) ||
      !Number.isSafeInteger(Math.round(Number(value) * (key === "usd" ? 100 : 1)))
    )
      invalid.push(key);
    else limits[key] = Number(value);
  }
  return { limits, invalid };
}

export function extendBudgetPreview(budget: TaskBudgetSnapshot, amounts: TaskBudgetLimits) {
  const caps = { ...budget.defaults, ...budget.overrides };
  for (const key of taskBudgetMetrics) {
    const cap = caps[key];
    if (cap != null && amounts[key]) caps[key] = Number((cap + amounts[key]).toFixed(2));
  }
  return {
    caps,
    blocked: taskBudgetMetrics.filter((key) => {
      const limit = caps[key];
      return limit != null && taskBudgetValue(budget.used, key) >= limit;
    }),
  };
}
