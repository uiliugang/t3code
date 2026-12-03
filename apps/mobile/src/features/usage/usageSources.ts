import type {
  EnvironmentId,
  UsageLimitSourceConfig,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts";

export interface UsageSourceEntry {
  readonly id: string;
  readonly source: UsageLimitSourceConfig;
  /** Absent while the source is disabled or has not reported yet. */
  readonly snapshot: UsageLimitSourceSnapshot | undefined;
}

export interface UsageSourceEnvironmentGroup {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly entries: readonly UsageSourceEntry[];
}

interface UsageSourcesPresentation {
  readonly entry: { readonly target: { readonly label: string } };
  readonly serverConfig: {
    readonly settings?: {
      readonly usageLimitSources: Readonly<Record<string, UsageLimitSourceConfig>>;
    };
    readonly usageLimitSources?: readonly UsageLimitSourceSnapshot[];
  } | null;
}

/** HTTP sources from settings, so disabled and not-yet-read sources stay listed. */
export function collectUsageSourceGroups(
  presentations: ReadonlyMap<EnvironmentId, UsageSourcesPresentation>,
): readonly UsageSourceEnvironmentGroup[] {
  return [...presentations]
    .map(([environmentId, presentation]) => {
      const snapshots = presentation.serverConfig?.usageLimitSources ?? [];
      const entries = Object.entries(presentation.serverConfig?.settings?.usageLimitSources ?? {})
        .filter(([, source]) => source.kind === "http")
        .map(([id, source]) => ({
          id,
          source,
          snapshot: snapshots.find((candidate) => candidate.id === id),
        }))
        .sort(
          (left, right) =>
            (left.source.label ?? left.id).localeCompare(right.source.label ?? right.id) ||
            left.id.localeCompare(right.id),
        );
      return { environmentId, label: presentation.entry.target.label, entries };
    })
    .sort((left, right) => left.label.localeCompare(right.label));
}
