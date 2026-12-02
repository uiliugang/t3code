import { remainingPercent } from "@t3tools/shared/usageLimits";
import type {
  ProviderInstanceId,
  ServerProvider,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts";

import type { ProviderInstanceEntry } from "../../providerInstances";

function providerWeeklyRemaining(limits: ServerProvider["usageLimits"]) {
  const weekly = limits?.unavailable
    ? []
    : (limits?.windows.filter((window) => window.kind === "weekly") ?? []);
  // Overall allowances take precedence over model-specific weekly windows.
  const window =
    weekly.find((window) => window.id === "seven_day" || window.id === "secondary") ??
    weekly.reduce<(typeof weekly)[number] | undefined>(
      (selected, window) =>
        selected === undefined || window.usedPercent > selected.usedPercent ? window : selected,
      undefined,
    );
  return window ? remainingPercent(window) : null;
}

export function providerUsageSummary(
  instanceId: ProviderInstanceId,
  limits: ServerProvider["usageLimits"],
  sources: UsageLimitSourceSnapshots,
) {
  const windows = sources.flatMap((source) =>
    source.kind === "http" && !source.error
      ? (source.quotaAccounts ?? []).flatMap((account) =>
          account.providerInstanceId === instanceId ? account.windows : [],
        )
      : [],
  );
  const quotaWindow = windows.reduce<(typeof windows)[number] | undefined>(
    (selected, window) =>
      selected === undefined || window.usedPercent > selected.usedPercent ? window : selected,
    undefined,
  );
  return quotaWindow
    ? { remaining: remainingPercent(quotaWindow), quotaWindow }
    : { remaining: providerWeeklyRemaining(limits) };
}

export function collectProviderWeeklyUsage(
  providers: ReadonlyArray<ProviderInstanceEntry>,
  sources: UsageLimitSourceSnapshots = [],
) {
  return providers
    .filter((provider) => provider.enabled)
    .map((provider) => ({
      instanceId: provider.instanceId,
      displayName: provider.displayName,
      accentColor: provider.accentColor,
      ...providerUsageSummary(provider.instanceId, provider.snapshot.usageLimits, sources),
    }));
}
