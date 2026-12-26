import { usageSourceId } from "@t3tools/client-runtime/usage-sources";
import { type UnifiedSettings, type UsageLimitSourceId } from "@t3tools/contracts";

export const DEFAULT_OPENAI_COSTS_URL = "https://api.openai.com/v1/organization/costs";
export const DEFAULT_OPENAI_MONTHLY_BUDGET_USD = "200";
export const DEFAULT_MEITUAN_OIDC_URL = "https://ssosv.sankuai.com";

export function parseMonthlyBudgetInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function sourceIdFromUrl(
  url: string,
  sources: UnifiedSettings["usageLimitSources"],
  kind: "http" | "cliproxy" = "cliproxy",
): UsageLimitSourceId {
  return usageSourceId(url, sources, kind);
}
