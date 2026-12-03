import { providerUsageSummary } from "@t3tools/shared/usageLimits";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts";

import type { ProviderInstanceEntry } from "../../providerInstances";

export { providerUsageSummary };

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
