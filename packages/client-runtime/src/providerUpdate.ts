import type {
  ServerProvider,
  ServerProviderCompatibilityAdvisory,
  ServerProviderVersionAdvisory,
} from "@t3tools/contracts";
import { type M, mSource, msg } from "gt-i18n";

import { getProviderVersionLabel } from "./providerStatus.ts";

const COMPATIBILITY_TITLES = {
  graceful: msg("Limited support"),
  unsupported: msg("Unsupported version"),
  broken: msg("Known broken version"),
} as const;

export interface ProviderVersionAdvisory {
  readonly title: string;
  readonly detail: string;
  /** Updates it by hand, where T3 Code knows the command. */
  readonly updateCommand: string | null;
  readonly emphasis: "normal" | "strong";
  /** The version T3 Code recommends when the latest isn't the one to install. */
  readonly targetVersion: string | null;
}

export function getProviderVersionAdvisoryPresentation(
  advisory: ServerProviderVersionAdvisory | undefined,
  compatibility?: ServerProviderCompatibilityAdvisory | undefined,
  showCompatibility = true,
  resolve: M = mSource,
): ProviderVersionAdvisory | null {
  const latestIsIncompatible =
    compatibility?.latestVersionStatus === "broken" ||
    compatibility?.latestVersionStatus === "unsupported";
  if (
    showCompatibility &&
    compatibility &&
    (compatibility.status === "graceful" ||
      compatibility.status === "unsupported" ||
      compatibility.status === "broken")
  ) {
    const targetVersion = compatibility.recommendedVersion;
    const recommendation = getProviderVersionLabel(targetVersion) ?? compatibility.recommendedRange;
    // Latest package versions cannot be updated into recommendations requiring another package.
    const isAlreadyLatest = advisory?.status === "current";
    return {
      title: resolve(COMPATIBILITY_TITLES[compatibility.status]),
      detail:
        compatibility.message ??
        (recommendation
          ? resolve(msg`Use ${{ version: recommendation }} for full support.`)
          : resolve(msg("Update for full support."))),
      updateCommand:
        targetVersion || latestIsIncompatible || isAlreadyLatest
          ? null
          : (advisory?.updateCommand ?? null),
      emphasis: compatibility.status === "graceful" ? "normal" : "strong",
      targetVersion,
    };
  }
  if (
    !advisory ||
    advisory.status === "current" ||
    advisory.status === "unknown" ||
    latestIsIncompatible
  ) {
    return null;
  }
  const versionLabel = getProviderVersionLabel(advisory.latestVersion);
  return {
    title: resolve(msg("Update available")),
    detail:
      advisory.message ??
      (versionLabel
        ? resolve(msg`Update available: install ${{ version: versionLabel }}.`)
        : resolve(msg("Update available: install the latest provider version."))),
    updateCommand: advisory.updateCommand,
    emphasis: "normal",
    targetVersion: null,
  };
}

// npm can install a launcher without its platform package; the launcher then reports this.
const MISSING_PLATFORM_PACKAGE = "Missing optional dependency";

export function getProviderReinstallCommand(provider: ServerProvider | undefined): string | null {
  if (!provider || !provider.enabled) return null;
  const advisory = provider.versionAdvisory;
  if (
    !provider.installed ||
    provider.status !== "error" ||
    provider.version ||
    !provider.message?.includes(MISSING_PLATFORM_PACKAGE) ||
    provider.compatibilityAdvisory?.latestVersionStatus === "broken" ||
    provider.compatibilityAdvisory?.latestVersionStatus === "unsupported" ||
    advisory?.canUpdate !== true ||
    !advisory.updateCommand
  ) {
    return null;
  }
  return advisory.updateCommand;
}

// Only OpenCode reports an installed CLI apart from a running external server.
export function getProviderRestartNotice(
  provider: Pick<ServerProvider, "version" | "installedVersion" | "updateState">,
): string | null {
  return provider.updateState?.status === "succeeded" &&
    provider.installedVersion != null &&
    provider.version != null &&
    provider.installedVersion !== provider.version
    ? provider.updateState.message
    : null;
}

export function isProviderUpdateActive(provider: Pick<ServerProvider, "updateState">): boolean {
  return provider.updateState?.status === "queued" || provider.updateState?.status === "running";
}
