import {
  type EnvironmentId,
  repositoryGroupingDisplayNameOf,
  resolveCanonicalTagId,
  resolveRepositoryKey as resolveContractRepositoryKey,
  type TagId,
} from "@t3tools/contracts";
import { mSource, msg, type M } from "gt-i18n";

import type { EnvironmentProject } from "./models.ts";
import { SCRATCH_PROJECT_TITLE } from "./projectGrouping.ts";
import { normalizeProjectPathForComparison } from "./projects.ts";
import { type MergedTagRegistry, resolveActiveCanonicalTagIds } from "./tags.ts";

export type PickerProject = Pick<
  EnvironmentProject,
  "environmentId" | "id" | "title" | "workspaceRoot" | "repositoryIdentity" | "isScratch"
> &
  Partial<Pick<EnvironmentProject, "workspaceConfig" | "archivedAt" | "trackedFolders">>;

export interface PickerRepositoryEntry<TProject extends PickerProject = PickerProject> {
  readonly key: string;
  readonly repositoryKey: string;
  readonly displayName: string;
  readonly disambiguator: string | null;
  readonly tagIds: ReadonlyArray<TagId>;
  readonly availableEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly members: ReadonlyArray<TProject>;
  readonly selected: boolean;
  readonly disabledByEnvironmentIntersection: boolean;
  readonly disabledReason: string | null;
}

export interface PickerRepositoriesInput<TProject extends PickerProject = PickerProject> {
  readonly projects: ReadonlyArray<TProject>;
  readonly tagRegistry: Pick<
    MergedTagRegistry,
    "tagsById" | "activeTagsById" | "tagIdsByRepositoryKey"
  >;
  readonly environmentLabelsById?: ReadonlyMap<EnvironmentId, string>;
  readonly environmentScope?: EnvironmentId | "all";
  readonly preferredEnvironmentId?: EnvironmentId | null;
  readonly tagFilter?: TagId | null;
  readonly showAllRepositories?: boolean;
  readonly selectedKeys?: ReadonlyArray<string>;
  readonly searchQuery?: string;
  readonly resolveMessage?: M;
}

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

export function orderPickerEnvironments<T extends { readonly environmentId: EnvironmentId }>(
  environments: ReadonlyArray<T>,
  preferredEnvironmentId: EnvironmentId | null | undefined,
): ReadonlyArray<T> {
  if (environments.length <= 1 || preferredEnvironmentId == null) return environments;
  const preferredIndex = environments.findIndex(
    (environment) => environment.environmentId === preferredEnvironmentId,
  );
  if (preferredIndex <= 0) return environments;
  return [
    environments[preferredIndex]!,
    ...environments.slice(0, preferredIndex),
    ...environments.slice(preferredIndex + 1),
  ];
}

export function resolveInitialPickerEnvironmentScope(input: {
  readonly explicitScope?: EnvironmentId | "all" | null | undefined;
  readonly preferredEnvironmentId: EnvironmentId | null;
  readonly availableEnvironmentIds: ReadonlyArray<EnvironmentId>;
}): EnvironmentId | "all" {
  if (input.explicitScope === "all") return "all";
  if (
    input.explicitScope != null &&
    (input.availableEnvironmentIds.length === 0 ||
      input.availableEnvironmentIds.includes(input.explicitScope))
  ) {
    return input.explicitScope;
  }
  if (
    input.preferredEnvironmentId !== null &&
    input.availableEnvironmentIds.includes(input.preferredEnvironmentId)
  ) {
    return input.preferredEnvironmentId;
  }
  return "all";
}

/** Returns true for any multi-root project, including manually named combinations. */
export function isMultiRootProject(project: Pick<PickerProject, "workspaceConfig">): boolean {
  return project.workspaceConfig !== undefined && project.workspaceConfig.roots.length >= 2;
}

/**
 * Exclude both hydrated scratch projects and cached offline scratch entries whose server config
 * (`scratchWorkspaceRoot`) has not loaded yet.
 */
export function isScratchLikeProject(
  project: Pick<PickerProject, "isScratch" | "title" | "workspaceRoot" | "repositoryIdentity">,
): boolean {
  if (project.isScratch === true) return true;
  if (project.repositoryIdentity != null || project.title !== SCRATCH_PROJECT_TITLE) return false;
  return /[\\/]scratch$/i.test(project.workspaceRoot.trim().replace(/[\\/]+$/, ""));
}

function resolveRepositoryKey(project: PickerProject): string {
  return resolveContractRepositoryKey({
    environmentId: project.environmentId,
    workspaceRoot: project.workspaceRoot,
    repositoryIdentity: project.repositoryIdentity,
  });
}

export type ProjectRepositoryLookup = ReadonlyMap<string, PickerProject>;

/**
 * Builds an environment+normalized-path lookup over single-repo projects so callers resolving
 * tags across an entire picker catalog avoid O(N) scans per root or tracked folder.
 */
export function buildProjectRepositoryLookup(
  projects: ReadonlyArray<PickerProject>,
): ProjectRepositoryLookup {
  const byEnvPath = new Map<string, PickerProject>();
  for (const project of projects) {
    if (isScratchLikeProject(project) || isMultiRootProject(project)) continue;
    const envPathKey = `${project.environmentId}:${normalizeProjectPathForComparison(project.workspaceRoot)}`;
    byEnvPath.set(envPathKey, project);
  }
  return byEnvPath;
}

/**
 * Resolves all unique repository keys for a project (single-repo, multi-root workspace, and
 * tracked folders). Workspace roots and tracked folders resolve against same-environment
 * single-repo projects so git remote canonical keys match sidebar repository tag bindings.
 */
export function resolveProjectRepositoryKeys(
  project: PickerProject,
  allProjectsOrLookup: ReadonlyArray<PickerProject> | ProjectRepositoryLookup,
): string[] {
  if (isScratchLikeProject(project)) return [];
  const lookup =
    "get" in allProjectsOrLookup
      ? allProjectsOrLookup
      : buildProjectRepositoryLookup(allProjectsOrLookup);
  const seen = new Set<string>();
  const keys: Array<string> = [];
  const addKey = (key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    keys.push(key);
  };
  const resolvePathKey = (path: string): string => {
    const normalizedPath = normalizeProjectPathForComparison(path);
    const matchingSingle = lookup.get(`${project.environmentId}:${normalizedPath}`);
    if (matchingSingle) {
      return resolveRepositoryKey(matchingSingle);
    }
    if (
      project.repositoryIdentity != null &&
      !isMultiRootProject(project) &&
      normalizedPath === normalizeProjectPathForComparison(project.workspaceRoot)
    ) {
      return resolveRepositoryKey(project);
    }
    return resolveContractRepositoryKey({
      environmentId: project.environmentId,
      workspaceRoot: path,
      repositoryIdentity: null,
    });
  };

  const roots = project.workspaceConfig?.roots;
  if (roots !== undefined && roots.length > 0) {
    for (const root of roots) {
      if (root.defaultSelected === false) continue;
      addKey(resolvePathKey(root.sourcePath));
    }
  } else {
    addKey(resolveRepositoryKey(project));
  }

  if (project.trackedFolders !== undefined) {
    for (const folder of project.trackedFolders) {
      addKey(resolvePathKey(folder.path));
    }
  }

  return keys;
}

function resolveDisplayName(project: PickerProject): string {
  if (project.repositoryIdentity) {
    return (
      repositoryGroupingDisplayNameOf(project.repositoryIdentity) ??
      project.repositoryIdentity.name ??
      project.title
    );
  }
  return project.title;
}

function uniquePathDisambiguators(paths: ReadonlyArray<string>): Map<string, string> {
  const segmentsByPath = new Map<string, ReadonlyArray<string>>();
  for (const raw of paths) {
    const parts = raw
      .replace(/[\\/]+$/, "")
      .split(/[\\/]+/)
      .filter(Boolean);
    segmentsByPath.set(raw, parts);
  }
  const result = new Map<string, string>();
  const maxDepth = Math.max(1, ...Array.from(segmentsByPath.values(), (parts) => parts.length));
  let remaining = [...paths];
  for (let depth = 1; depth <= maxDepth && remaining.length > 0; depth += 1) {
    const counts = new Map<string, number>();
    const candidateByPath = new Map<string, string>();
    for (const raw of remaining) {
      const parts = segmentsByPath.get(raw) ?? [];
      const suffix = parts.length > 0 ? parts.slice(-depth).join("/") : raw;
      candidateByPath.set(raw, suffix);
      counts.set(suffix.toLowerCase(), (counts.get(suffix.toLowerCase()) ?? 0) + 1);
    }
    const nextRemaining: Array<string> = [];
    for (const raw of remaining) {
      const candidate = candidateByPath.get(raw) ?? raw;
      if ((counts.get(candidate.toLowerCase()) ?? 0) === 1 || depth === maxDepth) {
        result.set(raw, candidate);
      } else {
        nextRemaining.push(raw);
      }
    }
    remaining = nextRemaining;
  }
  return result;
}

export function computeCompatibleEnvironmentIds(
  entries: ReadonlyArray<Pick<PickerRepositoryEntry, "key" | "availableEnvironmentIds">>,
  selectedKeys: ReadonlyArray<string>,
): ReadonlySet<EnvironmentId> | null {
  if (selectedKeys.length === 0) return null;
  const selectedKeySet = new Set(selectedKeys);
  let intersection: Set<EnvironmentId> | null = null;
  for (const entry of entries) {
    if (!selectedKeySet.has(entry.key)) continue;
    const entryEnvs = new Set(entry.availableEnvironmentIds);
    if (intersection === null) {
      intersection = entryEnvs;
    } else {
      for (const envId of intersection) {
        if (!entryEnvs.has(envId)) {
          intersection.delete(envId);
        }
      }
    }
  }
  return intersection;
}

export function derivePickerRepositories<TProject extends PickerProject = PickerProject>(
  input: PickerRepositoriesInput<TProject>,
): PickerRepositoryEntry<TProject>[] {
  const environmentScope = input.environmentScope ?? "all";
  const preferredEnvironmentId = input.preferredEnvironmentId ?? null;
  const showAllRepositories = input.showAllRepositories ?? false;
  const selectedKeySet = new Set(input.selectedKeys ?? []);
  const environmentLabelsById = input.environmentLabelsById;
  const resolveMessage = input.resolveMessage ?? mSource;
  const query = input.searchQuery?.trim().toLowerCase() ?? "";

  const compareEnvironmentIds = (left: EnvironmentId, right: EnvironmentId): number => {
    if (preferredEnvironmentId !== null) {
      const leftPreferred = left === preferredEnvironmentId;
      const rightPreferred = right === preferredEnvironmentId;
      if (leftPreferred !== rightPreferred) return leftPreferred ? -1 : 1;
    }
    const leftLabel = (environmentLabelsById?.get(left) ?? left).toLowerCase();
    const rightLabel = (environmentLabelsById?.get(right) ?? right).toLowerCase();
    const byLabel = compareStrings(leftLabel, rightLabel);
    return byLabel !== 0 ? byLabel : compareStrings(left, right);
  };

  const canonicalTagFilter =
    input.tagFilter == null
      ? null
      : resolveCanonicalTagId(input.tagFilter, input.tagRegistry.tagsById);

  const allSingleRepoProjects = input.projects.filter(
    (project) =>
      !isScratchLikeProject(project) && project.archivedAt == null && !isMultiRootProject(project),
  );
  // Detect same-machine multi-clones from full projects so switching environmentScope keeps keys stable.
  const multiCloneEnvKeys = new Set<string>();
  const allPathsByRepoEnv = new Map<string, Set<string>>();
  for (const project of allSingleRepoProjects) {
    const repoEnvKey = `${resolveRepositoryKey(project)}\0${project.environmentId}`;
    let paths = allPathsByRepoEnv.get(repoEnvKey);
    if (paths === undefined) {
      paths = new Set<string>();
      allPathsByRepoEnv.set(repoEnvKey, paths);
    }
    paths.add(normalizeProjectPathForComparison(project.workspaceRoot));
    if (paths.size > 1) multiCloneEnvKeys.add(repoEnvKey);
  }

  const singleRepoProjects =
    environmentScope === "all"
      ? allSingleRepoProjects
      : allSingleRepoProjects.filter((project) => project.environmentId === environmentScope);

  // Group by repositoryKey to emit either a shared repo entry or per-clone entries on multi-clone hosts.
  const byRepoKey = new Map<string, Array<TProject>>();
  for (const project of singleRepoProjects) {
    const repositoryKey = resolveRepositoryKey(project);
    const list = byRepoKey.get(repositoryKey);
    if (list === undefined) {
      byRepoKey.set(repositoryKey, [project]);
    } else {
      list.push(project);
    }
  }

  interface RawEntry {
    readonly key: string;
    readonly repositoryKey: string;
    readonly displayName: string;
    readonly disambiguator: string | null;
    readonly tagIds: ReadonlyArray<TagId>;
    readonly availableEnvironmentIds: ReadonlyArray<EnvironmentId>;
    readonly members: ReadonlyArray<TProject>;
  }

  const rawEntries: Array<RawEntry> = [];
  for (const [repositoryKey, projects] of byRepoKey) {
    const tagIds = resolveActiveCanonicalTagIds(
      input.tagRegistry.tagIdsByRepositoryKey.get(repositoryKey) ?? [],
      input.tagRegistry,
    );

    const sharedProjects: Array<TProject> = [];
    const multiCloneProjectsByEnv = new Map<EnvironmentId, Array<TProject>>();
    for (const project of projects) {
      if (multiCloneEnvKeys.has(`${repositoryKey}\0${project.environmentId}`)) {
        const list = multiCloneProjectsByEnv.get(project.environmentId);
        if (list === undefined) {
          multiCloneProjectsByEnv.set(project.environmentId, [project]);
        } else {
          list.push(project);
        }
      } else {
        sharedProjects.push(project);
      }
    }

    if (sharedProjects.length > 0) {
      const availableEnvironmentIds = Array.from(
        new Set(sharedProjects.map((project) => project.environmentId)),
      ).sort(compareEnvironmentIds);
      rawEntries.push({
        key: repositoryKey,
        repositoryKey,
        displayName: resolveDisplayName(sharedProjects[0]!),
        disambiguator: null,
        tagIds,
        availableEnvironmentIds,
        members: sharedProjects,
      });
    }

    // Same-machine duplicate clones: list each distinct clone separately with unique path suffix.
    for (const [envId, envProjects] of multiCloneProjectsByEnv) {
      const clonesByPath = new Map<string, Array<TProject>>();
      for (const project of envProjects) {
        const normalizedPath = normalizeProjectPathForComparison(project.workspaceRoot);
        const list = clonesByPath.get(normalizedPath);
        if (list === undefined) {
          clonesByPath.set(normalizedPath, [project]);
        } else {
          list.push(project);
        }
      }
      const representatives = Array.from(clonesByPath.values(), (list) => list[0]!);
      const disambiguatorByRoot = uniquePathDisambiguators(
        representatives.map((project) => project.workspaceRoot),
      );
      for (const [normalizedPath, cloneProjects] of clonesByPath) {
        const representative = cloneProjects[0]!;
        rawEntries.push({
          key: `${repositoryKey}::${envId}::${normalizedPath}`,
          repositoryKey,
          displayName: resolveDisplayName(representative),
          disambiguator:
            disambiguatorByRoot.get(representative.workspaceRoot) ?? representative.workspaceRoot,
          tagIds,
          availableEnvironmentIds: [envId],
          members: cloneProjects,
        });
      }
    }
  }

  // Compute environment intersection across ALL eligible entries (not just currently filtered rows).
  const compatibleEnvironmentIds =
    environmentScope === "all"
      ? computeCompatibleEnvironmentIds(rawEntries, input.selectedKeys ?? [])
      : null;

  const result: Array<PickerRepositoryEntry<TProject>> = [];
  for (const entry of rawEntries) {
    const selected = selectedKeySet.has(entry.key);
    if (!selected && canonicalTagFilter !== null && !showAllRepositories) {
      if (!entry.tagIds.includes(canonicalTagFilter)) {
        continue;
      }
    }
    if (query.length > 0) {
      const envLabels = entry.availableEnvironmentIds
        .map((envId) => environmentLabelsById?.get(envId) ?? envId)
        .join(" ");
      const haystack = [
        entry.displayName,
        entry.repositoryKey,
        entry.disambiguator ?? "",
        envLabels,
        ...entry.members.map((member) => member.workspaceRoot),
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(query)) {
        continue;
      }
    }

    const disabledByEnvironmentIntersection =
      !selected &&
      compatibleEnvironmentIds !== null &&
      !entry.availableEnvironmentIds.some((envId) => compatibleEnvironmentIds.has(envId));

    const envLabelList = entry.availableEnvironmentIds
      .map((envId) => environmentLabelsById?.get(envId) ?? envId)
      .join(", ");
    const disabledReason = disabledByEnvironmentIntersection
      ? resolveMessage(
          msg`Only available on ${{ environments: envLabelList }}; no common environment with selected repositories.`,
        )
      : null;

    result.push({
      key: entry.key,
      repositoryKey: entry.repositoryKey,
      displayName: entry.displayName,
      disambiguator: entry.disambiguator,
      tagIds: entry.tagIds,
      availableEnvironmentIds: entry.availableEnvironmentIds,
      members: entry.members,
      selected,
      disabledByEnvironmentIntersection,
      disabledReason,
    });
  }

  result.sort((left, right) => {
    if (preferredEnvironmentId !== null && environmentScope === "all") {
      const leftHasPreferred = left.availableEnvironmentIds.includes(preferredEnvironmentId);
      const rightHasPreferred = right.availableEnvironmentIds.includes(preferredEnvironmentId);
      if (leftHasPreferred !== rightHasPreferred) return leftHasPreferred ? -1 : 1;
    }
    const byName = compareStrings(left.displayName.toLowerCase(), right.displayName.toLowerCase());
    if (byName !== 0) return byName;
    const byDisambiguator = compareStrings(left.disambiguator ?? "", right.disambiguator ?? "");
    return byDisambiguator !== 0 ? byDisambiguator : compareStrings(left.key, right.key);
  });

  return result;
}

/**
 * Entry intent when opening the new-thread picker from global `+` or `#tagA +`:
 * - Any repo-bound thread (`selectedRepoCount >= 1`) never locks `initialTagFilter`.
 * - A scratch thread (`selectedRepoCount === 0`) opened from `#tagA +` pre-fills `[tagA]`.
 */
export function resolveNewThreadTagIntent(input: {
  readonly initialTagFilter: TagId | null;
  readonly selectedRepoCount: number;
}): { readonly initialScratchTagIds: TagId[] | null } {
  if (input.selectedRepoCount >= 1 || input.initialTagFilter === null) {
    return { initialScratchTagIds: null };
  }
  return { initialScratchTagIds: [input.initialTagFilter] };
}
