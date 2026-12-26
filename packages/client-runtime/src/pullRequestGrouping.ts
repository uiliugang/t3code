import {
  SourceControlProviderKind,
  type PullRequestInvolvement,
  type PullRequestListEntry,
  type PullRequestListResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const PullRequestListGroupBy = Schema.Literals(["repository", "involvement"]);
export type PullRequestListGroupBy = typeof PullRequestListGroupBy.Type;

export const DEFAULT_PULL_REQUEST_GROUP_BY: PullRequestListGroupBy = "repository";

export function resolvePullRequestGroupBy(
  groupBy: PullRequestListGroupBy | undefined,
): PullRequestListGroupBy {
  return groupBy ?? DEFAULT_PULL_REQUEST_GROUP_BY;
}

export type PullRequestEntryRole = "reviewing" | "authored" | null;

type ScopedPullRequestEntry = PullRequestListEntry & {
  readonly environmentId?: string | undefined;
};

export interface PullRequestRepositoryFacet {
  readonly key: string;
  readonly repository: string;
  readonly namespace: string | null;
  readonly name: string;
  readonly displayName: string;
  readonly host: string;
  readonly provider: PullRequestListEntry["provider"];
  readonly projectId: PullRequestListEntry["projectId"];
  readonly environmentId?: string | undefined;
  readonly count: number;
  readonly reviewRequestedCount: number;
  readonly latestUpdatedAt: string | null;
  readonly latestTimestamp: number;
}

export interface PullRequestRelevantSection<Entry extends ScopedPullRequestEntry> {
  readonly kind: "relevant";
  readonly key: "relevant";
  readonly entries: ReadonlyArray<Entry>;
}

export interface PullRequestRepositoryGroupSection<Entry extends ScopedPullRequestEntry> {
  readonly kind: "repository";
  readonly key: string;
  readonly repository: string;
  readonly namespace: string | null;
  readonly name: string;
  readonly host: string;
  readonly provider: Entry["provider"];
  readonly projectId: Entry["projectId"];
  readonly environmentId?: string | undefined;
  readonly sharedEnvironmentId?: string | undefined;
  readonly sharedProvider: boolean;
  readonly reviewRequestedCount: number;
  readonly latestUpdatedAt: string | null;
  readonly latestTimestamp: number;
  readonly entries: ReadonlyArray<Entry>;
}

export interface PullRequestFlatSection<Entry extends ScopedPullRequestEntry> {
  readonly kind: "flat";
  readonly key: "flat";
  readonly entries: ReadonlyArray<Entry>;
}

export type PullRequestRepositorySection<Entry extends ScopedPullRequestEntry> =
  | PullRequestRelevantSection<Entry>
  | PullRequestRepositoryGroupSection<Entry>
  | PullRequestFlatSection<Entry>;

function parseTimestamp(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function normalizeLogin(value: string | null | undefined): string | null {
  const trimmed = value?.trim().toLowerCase() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

export function pullRequestRepositoryGroupKey(
  entry: Pick<PullRequestListEntry, "host" | "repository"> & {
    readonly target?: PullRequestListEntry["target"];
  },
): string {
  const origin = entry.target
    ? `${entry.target.provider}:${entry.target.origin.trim().toLowerCase()}`
    : entry.host.trim().toLowerCase();
  return `${origin}/${entry.repository.trim().toLowerCase()}`;
}

export function splitPullRequestRepositoryName(repository: string): {
  readonly namespace: string | null;
  readonly name: string;
} {
  const trimmed = repository.trim();
  const slash = trimmed.lastIndexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) {
    return { namespace: null, name: trimmed };
  }
  return {
    namespace: trimmed.slice(0, slash),
    name: trimmed.slice(slash + 1),
  };
}

export function pullRequestRepositoryMonogram(name: string): string {
  const tokens = name
    .trim()
    .split(/[^a-zA-Z0-9\u4e00-\u9fff]+/u)
    .filter((token) => token.length > 0);
  if (tokens.length >= 2) {
    return `${tokens[0]![0] ?? ""}${tokens[1]![0] ?? ""}`.toUpperCase();
  }
  const single = tokens[0] ?? name.trim();
  return single.slice(0, 2).toUpperCase() || "PR";
}

function resolvePullRequestViewerLogin(
  entry: ScopedPullRequestEntry,
  viewers: PullRequestListResult["viewers"],
): string | null {
  const targetSource = entry.target
    ? `${entry.target.provider} ${entry.target.origin}`
    : entry.host;
  const scopedTargetKey =
    entry.environmentId === undefined ? targetSource : `${entry.environmentId} ${targetSource}`;
  const scopedHostKey =
    entry.environmentId === undefined ? entry.host : `${entry.environmentId} ${entry.host}`;
  return normalizeLogin(
    entry.viewer ??
      entry.viewerLogin ??
      viewers[scopedTargetKey] ??
      viewers[scopedHostKey] ??
      (entry.target ? undefined : viewers[entry.host]),
  );
}

export function pullRequestEntryRole(
  entry: ScopedPullRequestEntry,
  viewers: PullRequestListResult["viewers"],
): PullRequestEntryRole {
  const viewer = resolvePullRequestViewerLogin(entry, viewers);
  const authored = viewer !== null && normalizeLogin(entry.author?.login) === viewer;
  if (authored) return "authored";
  if (entry.viewerReviewRequested) return "reviewing";
  return null;
}

function comparePullRequestRepositoryPriority(
  left: {
    readonly reviewRequestedCount: number;
    readonly latestTimestamp: number;
    readonly repository: string;
  },
  right: {
    readonly reviewRequestedCount: number;
    readonly latestTimestamp: number;
    readonly repository: string;
  },
): number {
  const leftPending = left.reviewRequestedCount > 0 ? 1 : 0;
  const rightPending = right.reviewRequestedCount > 0 ? 1 : 0;
  if (leftPending !== rightPending) return rightPending - leftPending;
  if (left.latestTimestamp !== right.latestTimestamp) {
    return right.latestTimestamp - left.latestTimestamp;
  }
  return left.repository.localeCompare(right.repository);
}

function disambiguateRepositoryDisplayNames<
  Item extends {
    readonly host: string;
    readonly namespace: string | null;
    readonly name: string;
    readonly repository: string;
  },
>(items: ReadonlyArray<Item>): ReadonlyArray<Item & { readonly displayName: string }> {
  const shortNameCounts = new Map<string, number>();
  const fullRepoCounts = new Map<string, number>();
  for (const item of items) {
    const shortKey = item.name.toLowerCase();
    const fullKey = item.repository.toLowerCase();
    shortNameCounts.set(shortKey, (shortNameCounts.get(shortKey) ?? 0) + 1);
    fullRepoCounts.set(fullKey, (fullRepoCounts.get(fullKey) ?? 0) + 1);
  }
  return items.map((item) => {
    const fullCount = fullRepoCounts.get(item.repository.toLowerCase()) ?? 0;
    const shortCount = shortNameCounts.get(item.name.toLowerCase()) ?? 0;
    const displayName =
      fullCount > 1 && item.host.trim().length > 0
        ? `${item.host}/${item.repository}`
        : shortCount > 1
          ? item.repository
          : item.name;
    return { ...item, displayName };
  });
}

function collectPullRequestRepositoryFacets<Entry extends ScopedPullRequestEntry>(
  entries: ReadonlyArray<Entry>,
  roleOf: (entry: Entry) => PullRequestEntryRole,
): ReadonlyArray<PullRequestRepositoryFacet> {
  const byRepo = new Map<
    string,
    {
      readonly key: string;
      readonly repository: string;
      readonly namespace: string | null;
      readonly name: string;
      readonly host: string;
      readonly provider: Entry["provider"];
      readonly projectId: Entry["projectId"];
      readonly environmentId?: string | undefined;
      count: number;
      reviewRequestedCount: number;
      latestUpdatedAt: string | null;
      latestTimestamp: number;
    }
  >();

  for (const entry of entries) {
    const key = pullRequestRepositoryGroupKey(entry);
    const role = roleOf(entry);
    const timestamp = parseTimestamp(entry.updatedAt);
    const existing = byRepo.get(key);
    if (existing === undefined) {
      const { namespace, name } = splitPullRequestRepositoryName(entry.repository);
      byRepo.set(key, {
        key,
        repository: entry.repository,
        namespace,
        name,
        host: entry.host,
        provider: entry.provider,
        projectId: entry.projectId,
        ...(entry.environmentId === undefined ? {} : { environmentId: entry.environmentId }),
        count: 1,
        reviewRequestedCount: Number(role === "reviewing"),
        latestUpdatedAt: entry.updatedAt || null,
        latestTimestamp: timestamp,
      });
    } else {
      existing.count += 1;
      if (role === "reviewing") {
        existing.reviewRequestedCount += 1;
      }
      if (timestamp > existing.latestTimestamp) {
        existing.latestTimestamp = timestamp;
        existing.latestUpdatedAt = entry.updatedAt || null;
      }
    }
  }

  return disambiguateRepositoryDisplayNames(
    [...byRepo.values()].sort(comparePullRequestRepositoryPriority),
  );
}

/**
 * Keeps the repository quick-filter bar stable while narrowed to a single project, replacing
 * duplicate repo keys across checkouts in place and zeroing settled empty scopes.
 */
export function mergeRepositoryFacetsForScopedView(
  unscopedFacets: ReadonlyArray<PullRequestRepositoryFacet>,
  currentFacets: ReadonlyArray<PullRequestRepositoryFacet>,
  activeProject?: {
    readonly projectId: PullRequestListEntry["projectId"];
    readonly environmentId?: string | undefined;
    readonly title: string;
  },
  currentSettled = true,
): ReadonlyArray<PullRequestRepositoryFacet> {
  if (!activeProject) return currentFacets;

  const syntheticActiveFacet = (): PullRequestRepositoryFacet => {
    const { namespace, name } = splitPullRequestRepositoryName(activeProject.title);
    return {
      key: `project:${activeProject.environmentId ?? ""}:${activeProject.projectId}`,
      repository: activeProject.title,
      namespace,
      name,
      displayName: name,
      host: "",
      provider: SourceControlProviderKind.make("github"),
      projectId: activeProject.projectId,
      ...(activeProject.environmentId === undefined
        ? {}
        : { environmentId: activeProject.environmentId }),
      count: 0,
      reviewRequestedCount: 0,
      latestUpdatedAt: null,
      latestTimestamp: 0,
    };
  };

  const matchesProject = (facet: PullRequestRepositoryFacet) =>
    facet.projectId === activeProject.projectId &&
    (activeProject.environmentId === undefined ||
      facet.environmentId === undefined ||
      facet.environmentId === activeProject.environmentId);

  if (unscopedFacets.length === 0) {
    return currentFacets.length > 0 ? currentFacets : [syntheticActiveFacet()];
  }

  const activeCurrent = currentFacets.find(matchesProject) ?? currentFacets[0];
  let matched = false;
  const merged = unscopedFacets.map((facet) => {
    const isTarget =
      matchesProject(facet) || (activeCurrent !== undefined && facet.key === activeCurrent.key);
    if (!isTarget) return facet;
    matched = true;
    if (activeCurrent !== undefined) {
      return {
        ...facet,
        projectId: activeCurrent.projectId,
        ...(activeCurrent.environmentId === undefined
          ? {}
          : { environmentId: activeCurrent.environmentId }),
        count: activeCurrent.count,
        reviewRequestedCount: activeCurrent.reviewRequestedCount,
        latestUpdatedAt: activeCurrent.latestUpdatedAt,
        latestTimestamp: activeCurrent.latestTimestamp,
      };
    }
    return currentSettled
      ? {
          ...facet,
          count: 0,
          reviewRequestedCount: 0,
          latestUpdatedAt: null,
          latestTimestamp: 0,
        }
      : facet;
  });

  if (!matched) {
    const added = activeCurrent ?? (currentSettled ? syntheticActiveFacet() : undefined);
    if (added !== undefined) {
      return disambiguateRepositoryDisplayNames(
        [...merged, added].sort(comparePullRequestRepositoryPriority),
      );
    }
  }
  return merged;
}

/**
 * Pins authored/reviewing PRs into a top relevant section when viewing all involvements, then
 * groups remaining PRs by repository ordered by pending reviews followed by latest activity.
 */
export function groupPullRequestsByRepositorySchemeB<Entry extends ScopedPullRequestEntry>({
  entries,
  involvement,
  scopedToSingleProject,
  roleOf,
}: {
  readonly entries: ReadonlyArray<Entry>;
  readonly involvement: PullRequestInvolvement;
  readonly scopedToSingleProject: boolean;
  readonly roleOf: (entry: Entry) => PullRequestEntryRole;
}): {
  readonly facets: ReadonlyArray<PullRequestRepositoryFacet>;
  readonly sections: ReadonlyArray<PullRequestRepositorySection<Entry>>;
} {
  if (entries.length === 0) {
    return { facets: [], sections: [] };
  }

  const facets = collectPullRequestRepositoryFacets(entries, roleOf);
  const facetByKey = new Map(facets.map((facet) => [facet.key, facet] as const));

  if (scopedToSingleProject) {
    return {
      facets,
      sections: [{ kind: "flat", key: "flat", entries }],
    };
  }

  const sections: PullRequestRepositorySection<Entry>[] = [];
  let repoEntries: ReadonlyArray<Entry> = entries;

  if (involvement === "all") {
    const reviewing: Entry[] = [];
    const authored: Entry[] = [];
    const remaining: Entry[] = [];
    for (const entry of entries) {
      const role = roleOf(entry);
      if (role === "reviewing") {
        reviewing.push(entry);
      } else if (role === "authored") {
        authored.push(entry);
      } else {
        remaining.push(entry);
      }
    }
    const relevantEntries = [...reviewing, ...authored];
    if (relevantEntries.length > 0) {
      sections.push({
        kind: "relevant",
        key: "relevant",
        entries: relevantEntries,
      });
    }
    repoEntries = remaining;
  }

  const grouped = new Map<string, Entry[]>();
  for (const entry of repoEntries) {
    const key = pullRequestRepositoryGroupKey(entry);
    const list = grouped.get(key);
    if (list === undefined) {
      grouped.set(key, [entry]);
    } else {
      list.push(entry);
    }
  }

  const rawRepoSections = [...grouped.entries()].map(([key, items]) => {
    const first = items[0]!;
    const facet = facetByKey.get(key);
    const { namespace, name } = splitPullRequestRepositoryName(first.repository);
    let latestTimestamp = 0;
    let latestUpdatedAt: string | null = null;
    let reviewRequestedCount = 0;
    const providers = new Set<Entry["provider"]>();
    const environments = new Set<string>();

    for (const item of items) {
      providers.add(item.provider);
      if (item.environmentId !== undefined) environments.add(item.environmentId);
      if (roleOf(item) === "reviewing") {
        reviewRequestedCount += 1;
      }
      const timestamp = parseTimestamp(item.updatedAt);
      if (timestamp > latestTimestamp) {
        latestTimestamp = timestamp;
        latestUpdatedAt = item.updatedAt || null;
      }
    }

    const sharedEnvironmentId = environments.size === 1 ? [...environments][0] : undefined;

    return {
      kind: "repository" as const,
      key,
      repository: first.repository,
      namespace,
      name,
      host: first.host,
      provider: first.provider,
      projectId: first.projectId,
      ...(first.environmentId === undefined ? {} : { environmentId: first.environmentId }),
      ...(sharedEnvironmentId === undefined ? {} : { sharedEnvironmentId }),
      sharedProvider: providers.size === 1,
      reviewRequestedCount,
      latestUpdatedAt,
      latestTimestamp,
      entries: items,
      sortReviewCount: facet?.reviewRequestedCount ?? reviewRequestedCount,
      sortLatestTimestamp: facet?.latestTimestamp ?? latestTimestamp,
    };
  });

  rawRepoSections.sort((left, right) =>
    comparePullRequestRepositoryPriority(
      {
        reviewRequestedCount: left.sortReviewCount,
        latestTimestamp: left.sortLatestTimestamp,
        repository: left.repository,
      },
      {
        reviewRequestedCount: right.sortReviewCount,
        latestTimestamp: right.sortLatestTimestamp,
        repository: right.repository,
      },
    ),
  );

  for (const { sortReviewCount: _r, sortLatestTimestamp: _t, ...section } of rawRepoSections) {
    sections.push(section);
  }

  return { facets, sections };
}

export function toggleCollapsedRepository(
  collapsed: ReadonlySet<string>,
  key: string,
): ReadonlySet<string> {
  const next = new Set(collapsed);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

export function areAllRepositoriesCollapsed(
  collapsed: ReadonlySet<string>,
  visibleKeys: ReadonlyArray<string>,
): boolean {
  return visibleKeys.length > 0 && visibleKeys.every((key) => collapsed.has(key));
}

export function toggleAllRepositoriesCollapsed(
  collapsed: ReadonlySet<string>,
  visibleKeys: ReadonlyArray<string>,
): ReadonlySet<string> {
  const next = new Set(collapsed);
  if (areAllRepositoriesCollapsed(collapsed, visibleKeys)) {
    for (const key of visibleKeys) next.delete(key);
  } else {
    for (const key of visibleKeys) next.add(key);
  }
  return next;
}

export function normalizeCollapsedRepositories(
  keys: ReadonlyArray<string>,
  maxEntries = 200,
): ReadonlyArray<string> {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of keys) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }
  return unique.length > maxEntries ? unique.slice(-maxEntries) : unique;
}
