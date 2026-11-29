import { remainingPercent } from "@t3tools/shared/usageLimits";
import type { ServerProvider } from "@t3tools/contracts";

import type { ProviderInstanceEntry } from "../../providerInstances";

export function providerWeeklyRemaining(limits: ServerProvider["usageLimits"]) {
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

export function collectProviderWeeklyUsage(providers: ReadonlyArray<ProviderInstanceEntry>) {
  return providers
    .filter((provider) => provider.enabled)
    .map((provider) => ({
      instanceId: provider.instanceId,
      displayName: provider.displayName,
      accentColor: provider.accentColor,
      remaining: providerWeeklyRemaining(provider.snapshot.usageLimits),
    }));
}
