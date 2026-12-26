import type { ServerSettings, UsageLimitSourceConfig } from "@t3tools/contracts";
import { UsageLimitSourceId } from "@t3tools/contracts";
import { parseUrl } from "@t3tools/shared/url";
import { type M, mSource, msg } from "gt-i18n";

type UsageSources = ServerSettings["usageLimitSources"];
export type UsageSourceKind = UsageLimitSourceConfig["kind"];

export const usageSourceKindLabel = (kind: UsageSourceKind, resolve: M = mSource): string =>
  kind === "http" ? resolve(msg("HTTP quota source")) : "CLI Proxy";

/** The ID to save a source under: that of the same one, or one no other source uses. */
export function usageSourceId(
  url: string,
  sources: UsageSources,
  kind: UsageSourceKind = "cliproxy",
): UsageLimitSourceId {
  const saved = Object.entries(sources).find(
    ([, source]) => source.kind === kind && source.url === url,
  );
  if (saved) return UsageLimitSourceId.make(saved[0]);
  const slug = (parseUrl(url)?.host ?? url)
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  // Settings merge by ID, so adding a different hub must not replace an existing entry.
  const base = `${kind}-${slug || "source"}`;
  let id = base;
  for (let suffix = 2; id in sources; suffix += 1) {
    id = `${base}-${suffix}`;
  }
  return UsageLimitSourceId.make(id);
}

/** Whether a source can be saved with this address. A hub's is checked when it is first read. */
export function isUsageSourceUrl(kind: UsageSourceKind, url: string): boolean {
  if (kind !== "http") return url !== "";
  const endpoint = parseUrl(url);
  return (
    endpoint !== null &&
    /^https?:$/.test(endpoint.protocol) &&
    !endpoint.username &&
    !endpoint.password
  );
}
