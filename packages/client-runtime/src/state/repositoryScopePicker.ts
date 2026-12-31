import {
  type EnvironmentId,
  isListedThreadLineage,
  isOlderSettledThreadShell,
  MAX_TAG_DRAFT_SCOPE_REPOSITORIES,
  ProjectId,
  resolveCanonicalTagId,
  resolveRepositoryKey as resolveContractRepositoryKey,
  resolveTagDraftScopeDefault,
  type ScopedProjectRef,
  type TagDraftScopeDefault,
  type TagId,
} from "@t3tools/contracts";
import { mSource, msg, type M } from "gt-i18n";

import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import type { OlderSettled } from "./olderSettledThreads.ts";
import { resolveRepositoryDisplayName, SCRATCH_PROJECT_TITLE } from "./projectGrouping.ts";
import { normalizeProjectPathForComparison } from "./projects.ts";
import { type MergedTagRegistry, resolveActiveCanonicalTagIds } from "./tags.ts";
import { resolveThreadActivityTimestamp, toSortableTimestamp } from "./threadSort.ts";

export type PickerProject = Pick<
  EnvironmentProject,
  "environmentId" | "id" | "title" | "workspaceRoot" | "repositoryIdentity" | "isScratch"
> &
  Partial<
    Pick<EnvironmentProject, "hasCustomTitle" | "workspaceConfig" | "archivedAt" | "trackedFolders">
  >;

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

export interface RepositoryUsageStat {
  readonly count: number;
  readonly lastUsedAtMs: number;
}

export interface RepositoryUsageLookup {
  /** Usage aggregated per physical single-repo project (`${environmentId}\0${projectId}`). */
  readonly byProjectKey: ReadonlyMap<string, RepositoryUsageStat>;
  /** Usage aggregated across all environments per canonical `repositoryKey`. */
  readonly byRepositoryKey: ReadonlyMap<string, RepositoryUsageStat>;
}

export const EMPTY_REPOSITORY_USAGE: RepositoryUsageLookup = Object.freeze({
  byProjectKey: new Map<string, RepositoryUsageStat>(),
  byRepositoryKey: new Map<string, RepositoryUsageStat>(),
});

const EMPTY_USAGE_STAT: RepositoryUsageStat = Object.freeze({ count: 0, lastUsedAtMs: 0 });

export type RepositoryUsageThread = Pick<
  EnvironmentThreadShell,
  "environmentId" | "projectId" | "updatedAt" | "createdAt"
> &
  Partial<
    Pick<
      EnvironmentThreadShell,
      | "archivedAt"
      | "deletedAt"
      | "lineage"
      | "latestUserMessageAt"
      | "latestRun"
      | "workspaceConfiguration"
    >
  > & {
    readonly workspace?:
      | {
          readonly bindings?: ReadonlyArray<{ readonly sourcePathAtBind: string }> | undefined;
        }
      | undefined;
    readonly source?:
      | Pick<
          EnvironmentThreadShell["source"],
          "lineage" | "delegatedFrom" | "settledOverride" | "settledAt"
        >
      | undefined;
  };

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
  readonly repositoryUsage?: RepositoryUsageLookup;
  readonly resolveMessage?: M;
}

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function sameUsageStatMap(
  left: ReadonlyMap<string, RepositoryUsageStat>,
  right: ReadonlyMap<string, RepositoryUsageStat>,
): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const [key, leftStat] of left) {
    const rightStat = right.get(key);
    if (
      rightStat === undefined ||
      leftStat.count !== rightStat.count ||
      leftStat.lastUsedAtMs !== rightStat.lastUsedAtMs
    ) {
      return false;
    }
  }
  return true;
}

export function sameRepositoryUsageLookup(
  previous: RepositoryUsageLookup,
  next: RepositoryUsageLookup,
): boolean {
  return (
    previous === next ||
    (sameUsageStatMap(previous.byProjectKey, next.byProjectKey) &&
      sameUsageStatMap(previous.byRepositoryKey, next.byRepositoryKey))
  );
}

export function compareRepositoryUsageStats(
  left: RepositoryUsageStat | undefined,
  right: RepositoryUsageStat | undefined,
): number {
  const leftCount = left?.count ?? 0;
  const rightCount = right?.count ?? 0;
  if (leftCount !== rightCount) return rightCount - leftCount;
  const leftLastUsed = left?.lastUsedAtMs ?? 0;
  const rightLastUsed = right?.lastUsedAtMs ?? 0;
  if (leftLastUsed !== rightLastUsed) return rightLastUsed - leftLastUsed;
  return 0;
}

export function resolveScopedProjectUsage(
  projects: ReadonlyArray<Pick<PickerProject, "environmentId" | "id">>,
  usage: RepositoryUsageLookup | undefined,
): RepositoryUsageStat {
  if (usage === undefined || usage.byProjectKey.size === 0) return EMPTY_USAGE_STAT;
  let count = 0;
  let lastUsedAtMs = 0;
  for (const project of projects) {
    const stat = usage.byProjectKey.get(`${project.environmentId}\0${project.id}`);
    if (stat === undefined) continue;
    count += stat.count;
    if (stat.lastUsedAtMs > lastUsedAtMs) {
      lastUsedAtMs = stat.lastUsedAtMs;
    }
  }
  return count === 0 && lastUsedAtMs === 0 ? EMPTY_USAGE_STAT : { count, lastUsedAtMs };
}

function resolveUsageThreadTimestampMs(thread: RepositoryUsageThread): number {
  const activity = resolveThreadActivityTimestamp({
    latestUserMessageAt: thread.latestUserMessageAt ?? null,
    latestRun: thread.latestRun ?? null,
    updatedAt: thread.updatedAt,
  });
  return toSortableTimestamp(activity ?? undefined) ?? toSortableTimestamp(thread.createdAt) ?? 0;
}

/**
 * Aggregates repository usage counts and latest activity across loaded listed threads and
 * unloaded older settled counts, crediting each constituent repository of multi-root workspaces.
 */
export function deriveRepositoryUsageStats<
  TProject extends PickerProject = PickerProject,
  TThread extends RepositoryUsageThread = RepositoryUsageThread,
>(input: {
  readonly projects: ReadonlyArray<TProject>;
  readonly threads: ReadonlyArray<TThread>;
  readonly olderSettledByEnvironment?: ReadonlyMap<EnvironmentId, OlderSettled | null>;
  readonly excludeThread?: (thread: TThread) => boolean;
}): RepositoryUsageLookup {
  const projectByScopedKey = new Map<string, TProject>();
  for (const project of input.projects) {
    projectByScopedKey.set(`${project.environmentId}\0${project.id}`, project);
  }
  const singleRepoLookup = buildProjectRepositoryLookup(input.projects);

  const byProjectKey = new Map<string, { count: number; lastUsedAtMs: number }>();
  const byRepositoryKey = new Map<string, { count: number; lastUsedAtMs: number }>();

  const creditTargets = (
    targets: ReadonlyArray<{ readonly projectKey: string | null; readonly repositoryKey: string }>,
    delta: number,
    timestampMs: number,
  ) => {
    if (delta <= 0 || targets.length === 0) return;
    const seenProjectKeys = new Set<string>();
    const seenRepositoryKeys = new Set<string>();
    for (const target of targets) {
      if (target.projectKey !== null && !seenProjectKeys.has(target.projectKey)) {
        seenProjectKeys.add(target.projectKey);
        const existing = byProjectKey.get(target.projectKey);
        if (existing === undefined) {
          byProjectKey.set(target.projectKey, { count: delta, lastUsedAtMs: timestampMs });
        } else {
          existing.count += delta;
          if (timestampMs > existing.lastUsedAtMs) existing.lastUsedAtMs = timestampMs;
        }
      }
      if (!seenRepositoryKeys.has(target.repositoryKey)) {
        seenRepositoryKeys.add(target.repositoryKey);
        const existing = byRepositoryKey.get(target.repositoryKey);
        if (existing === undefined) {
          byRepositoryKey.set(target.repositoryKey, { count: delta, lastUsedAtMs: timestampMs });
        } else {
          existing.count += delta;
          if (timestampMs > existing.lastUsedAtMs) existing.lastUsedAtMs = timestampMs;
        }
      }
    }
  };

  const resolvePathTarget = (
    environmentId: EnvironmentId,
    path: string,
    ownerProject: TProject | undefined,
  ): { readonly projectKey: string | null; readonly repositoryKey: string } => {
    const normalizedPath = normalizeProjectPathForComparison(path);
    const matchingSingle = singleRepoLookup.get(`${environmentId}:${normalizedPath}`);
    if (matchingSingle !== undefined) {
      return {
        projectKey: `${matchingSingle.environmentId}\0${matchingSingle.id}`,
        repositoryKey: resolveRepositoryKey(matchingSingle),
      };
    }
    if (
      ownerProject !== undefined &&
      ownerProject.repositoryIdentity != null &&
      !isMultiRootProject(ownerProject) &&
      normalizedPath === normalizeProjectPathForComparison(ownerProject.workspaceRoot)
    ) {
      return {
        projectKey: `${ownerProject.environmentId}\0${ownerProject.id}`,
        repositoryKey: resolveRepositoryKey(ownerProject),
      };
    }
    return {
      projectKey: null,
      repositoryKey: resolveContractRepositoryKey({
        environmentId,
        workspaceRoot: path,
        repositoryIdentity: null,
      }),
    };
  };

  const resolveProjectTargets = (
    project: TProject,
  ): Array<{ readonly projectKey: string | null; readonly repositoryKey: string }> => {
    if (isScratchLikeProject(project)) return [];
    const targets: Array<{ readonly projectKey: string | null; readonly repositoryKey: string }> =
      [];
    const roots = project.workspaceConfig?.roots;
    if (roots !== undefined && roots.length > 0) {
      for (const root of roots) {
        if (root.defaultSelected === false) continue;
        targets.push(resolvePathTarget(project.environmentId, root.sourcePath, project));
      }
    } else {
      targets.push({
        projectKey: `${project.environmentId}\0${project.id}`,
        repositoryKey: resolveRepositoryKey(project),
      });
    }
    if (project.trackedFolders !== undefined) {
      for (const folder of project.trackedFolders) {
        targets.push(resolvePathTarget(project.environmentId, folder.path, project));
      }
    }
    return targets;
  };

  const loadedOlderSettledByScopedProjectKey = new Map<string, number>();

  for (const thread of input.threads) {
    if (thread.archivedAt != null || thread.deletedAt != null) continue;
    const scopedProjectKey = `${thread.environmentId}\0${thread.projectId}`;
    const older = input.olderSettledByEnvironment?.get(thread.environmentId) ?? null;
    if (
      older !== null &&
      thread.source !== undefined &&
      isOlderSettledThreadShell(thread.source, older.beforeMs)
    ) {
      loadedOlderSettledByScopedProjectKey.set(
        scopedProjectKey,
        (loadedOlderSettledByScopedProjectKey.get(scopedProjectKey) ?? 0) + 1,
      );
    }
    if (thread.lineage !== undefined && !isListedThreadLineage(thread.lineage)) continue;
    if (input.excludeThread?.(thread)) continue;

    const project = projectByScopedKey.get(scopedProjectKey);
    const targets: Array<{ readonly projectKey: string | null; readonly repositoryKey: string }> =
      [];
    const bindings = thread.workspace?.bindings;
    if (bindings !== undefined && bindings.length > 0) {
      for (const binding of bindings) {
        targets.push(resolvePathTarget(thread.environmentId, binding.sourcePathAtBind, project));
      }
    } else if (
      thread.workspaceConfiguration?.roots !== undefined &&
      thread.workspaceConfiguration.roots.length > 0
    ) {
      for (const root of thread.workspaceConfiguration.roots) {
        if (root.defaultSelected === false) continue;
        targets.push(resolvePathTarget(thread.environmentId, root.sourcePath, project));
      }
    } else if (project !== undefined && !isScratchLikeProject(project)) {
      const roots = project.workspaceConfig?.roots;
      if (roots !== undefined && roots.length > 0) {
        for (const root of roots) {
          if (root.defaultSelected === false) continue;
          targets.push(resolvePathTarget(project.environmentId, root.sourcePath, project));
        }
      } else {
        targets.push({
          projectKey: `${project.environmentId}\0${project.id}`,
          repositoryKey: resolveRepositoryKey(project),
        });
      }
    }
    if (project !== undefined && !isScratchLikeProject(project) && project.trackedFolders) {
      for (const folder of project.trackedFolders) {
        targets.push(resolvePathTarget(project.environmentId, folder.path, project));
      }
    }
    creditTargets(targets, 1, resolveUsageThreadTimestampMs(thread));
  }

  if (input.olderSettledByEnvironment !== undefined) {
    for (const [environmentId, older] of input.olderSettledByEnvironment) {
      if (older === null) continue;
      for (const [projectId, serverCount] of older.counts) {
        const scopedProjectKey = `${environmentId}\0${projectId}`;
        const loadedOlder = loadedOlderSettledByScopedProjectKey.get(scopedProjectKey) ?? 0;
        const unloaded = Math.max(0, serverCount - loadedOlder);
        if (unloaded === 0) continue;
        const project = projectByScopedKey.get(scopedProjectKey);
        if (project === undefined || isScratchLikeProject(project)) continue;
        creditTargets(resolveProjectTargets(project), unloaded, 0);
      }
    }
  }

  if (byProjectKey.size === 0 && byRepositoryKey.size === 0) {
    return EMPTY_REPOSITORY_USAGE;
  }
  return { byProjectKey, byRepositoryKey };
}

/**
 * Matches a search query against repository texts and tag names:
 * - Queries prefixed with `#` match tags only (bare `#` matches any tagged entry).
 * - Plain queries match repositories (rank 0) or tags (rank 1), prioritizing repository matches.
 */
export function matchRepositoryOrTagSearch(input: {
  readonly query: string;
  readonly repositoryTexts: ReadonlyArray<string>;
  readonly tagNames: ReadonlyArray<string>;
}): 0 | 1 | null {
  const rawQuery = input.query.trim().normalize("NFC");
  if (rawQuery.length === 0) return 0;

  const isTagOnlySearch = rawQuery.startsWith("#");
  const normalizedQuery = rawQuery.toLowerCase();
  const normalizedTagQuery = isTagOnlySearch
    ? rawQuery.slice(1).trim().toLowerCase()
    : normalizedQuery;

  const matchesTag = isTagOnlySearch
    ? normalizedTagQuery.length === 0
      ? input.tagNames.length > 0
      : input.tagNames.some((name) =>
          name.normalize("NFC").toLowerCase().includes(normalizedTagQuery),
        )
    : input.tagNames.some((name) =>
        name.normalize("NFC").toLowerCase().includes(normalizedTagQuery),
      );

  if (isTagOnlySearch) {
    return matchesTag ? 0 : null;
  }

  const matchesRepo = input.repositoryTexts.some((text) =>
    text.normalize("NFC").toLowerCase().includes(normalizedQuery),
  );
  if (matchesRepo) return 0;
  return matchesTag ? 1 : null;
}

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

export type ThreadRepositoryPathInput = {
  readonly environmentId: EnvironmentId;
  readonly projectId: string;
  readonly workspaceConfiguration?:
    | {
        readonly roots: ReadonlyArray<{
          readonly sourcePath: string;
          readonly defaultSelected?: boolean | undefined;
        }>;
      }
    | undefined;
  readonly workspace?:
    | {
        readonly bindings?: ReadonlyArray<{ readonly sourcePathAtBind: string }> | undefined;
      }
    | undefined;
};

type ScopeProjectLike = Pick<EnvironmentProject, "environmentId" | "id" | "workspaceRoot"> &
  Partial<
    Pick<EnvironmentProject, "workspaceConfig" | "isScratch" | "title" | "repositoryIdentity">
  >;

/**
 * Resolves a thread's normalized repository source paths in canonical ownership priority:
 * 1) `workspace.bindings[].sourcePathAtBind`
 * 2) `workspaceConfiguration.roots` (enabled roots)
 * 3) owning project's `workspaceConfig.roots` or `workspaceRoot`
 */
export function resolveThreadRepositoryPaths(
  thread: ThreadRepositoryPathInput,
  project: ScopeProjectLike | undefined,
): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  const add = (rawPath: string) => {
    const normalized = normalizeProjectPathForComparison(rawPath);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    paths.push(normalized);
  };

  const bindings = thread.workspace?.bindings;
  if (bindings !== undefined && bindings.length > 0) {
    for (const binding of bindings) add(binding.sourcePathAtBind);
    return paths;
  }

  const threadRoots = thread.workspaceConfiguration?.roots;
  if (threadRoots !== undefined && threadRoots.length > 0) {
    for (const root of threadRoots) {
      if (root.defaultSelected === false) continue;
      add(root.sourcePath);
    }
    return paths;
  }

  if (
    project !== undefined &&
    !isScratchLikeProject({
      ...(project.isScratch === undefined ? {} : { isScratch: project.isScratch }),
      title: project.title ?? "",
      workspaceRoot: project.workspaceRoot,
      repositoryIdentity: project.repositoryIdentity ?? null,
    })
  ) {
    const projectRoots = project.workspaceConfig?.roots;
    if (projectRoots !== undefined && projectRoots.length > 0) {
      for (const root of projectRoots) {
        if (root.defaultSelected === false) continue;
        add(root.sourcePath);
      }
    } else {
      add(project.workspaceRoot);
    }
  }

  return paths;
}

/**
 * Builds a thread-level predicate matching single-repo selections against both direct project
 * membership and historical/active multi-repo threads' actual repository ownership.
 */
export function createThreadProjectScopeMatcher(
  selectedProjects: ReadonlyArray<
    Pick<EnvironmentProject, "environmentId" | "id" | "workspaceRoot"> &
      Partial<Pick<EnvironmentProject, "isScratch">>
  >,
  allProjects: ReadonlyArray<ScopeProjectLike>,
): (thread: ThreadRepositoryPathInput) => boolean {
  const directProjectKeys = new Set<string>();
  const selectedPathsByEnv = new Map<EnvironmentId, Set<string>>();

  for (const project of selectedProjects) {
    directProjectKeys.add(`${project.environmentId}:${project.id}`);
    if (project.isScratch === true) continue;
    const normalizedPath = normalizeProjectPathForComparison(project.workspaceRoot);
    if (!normalizedPath) continue;
    let paths = selectedPathsByEnv.get(project.environmentId);
    if (paths === undefined) {
      paths = new Set<string>();
      selectedPathsByEnv.set(project.environmentId, paths);
    }
    paths.add(normalizedPath);
  }

  if (selectedPathsByEnv.size === 0) {
    return (thread) => directProjectKeys.has(`${thread.environmentId}:${thread.projectId}`);
  }

  const projectByKey = new Map<string, ScopeProjectLike>();
  for (const project of allProjects) {
    projectByKey.set(`${project.environmentId}:${project.id}`, project);
  }

  return (thread) => {
    const key = `${thread.environmentId}:${thread.projectId}`;
    if (directProjectKeys.has(key)) return true;
    const targetPaths = selectedPathsByEnv.get(thread.environmentId);
    if (targetPaths === undefined) return false;
    const threadPaths = resolveThreadRepositoryPaths(thread, projectByKey.get(key));
    return threadPaths.some((path) => targetPaths.has(path));
  };
}

/**
 * Expands a single-repository project selection to include candidate multi-root container projects
 * on the same environment for server queries (search, archive, older settled pagination).
 * Includes containers with any matching root (even disabled ones, for historical threads) plus
 * containers referenced by loaded threads whose actual bindings/config match.
 */
export function expandScopedProjectRefsWithMultiRootContainers(
  selectedProjects: ReadonlyArray<
    Pick<EnvironmentProject, "environmentId" | "id" | "workspaceRoot"> &
      Partial<Pick<EnvironmentProject, "isScratch">>
  >,
  allProjects: ReadonlyArray<ScopeProjectLike>,
  loadedThreads?: ReadonlyArray<ThreadRepositoryPathInput>,
): ScopedProjectRef[] {
  const refs: ScopedProjectRef[] = [];
  const seen = new Set<string>();
  const selectedPathsByEnv = new Map<EnvironmentId, Set<string>>();

  const addRef = (environmentId: EnvironmentId, projectId: EnvironmentProject["id"]) => {
    const key = `${environmentId}:${projectId}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({ environmentId, projectId });
  };

  for (const project of selectedProjects) {
    addRef(project.environmentId, project.id);
    if (project.isScratch === true) continue;
    const normalizedPath = normalizeProjectPathForComparison(project.workspaceRoot);
    if (!normalizedPath) continue;
    let paths = selectedPathsByEnv.get(project.environmentId);
    if (paths === undefined) {
      paths = new Set<string>();
      selectedPathsByEnv.set(project.environmentId, paths);
    }
    paths.add(normalizedPath);
  }

  if (selectedPathsByEnv.size === 0) return refs;

  const projectByKey = new Map<string, ScopeProjectLike>();
  for (const candidate of allProjects) {
    projectByKey.set(`${candidate.environmentId}:${candidate.id}`, candidate);
    if (candidate.isScratch === true || !isMultiRootProject(candidate)) continue;
    const targetPaths = selectedPathsByEnv.get(candidate.environmentId);
    if (targetPaths === undefined) continue;
    const roots = candidate.workspaceConfig?.roots ?? [];
    if (roots.some((root) => targetPaths.has(normalizeProjectPathForComparison(root.sourcePath)))) {
      addRef(candidate.environmentId, candidate.id);
    }
  }

  if (loadedThreads !== undefined) {
    for (const thread of loadedThreads) {
      const key = `${thread.environmentId}:${thread.projectId}`;
      if (seen.has(key)) continue;
      const targetPaths = selectedPathsByEnv.get(thread.environmentId);
      if (targetPaths === undefined) continue;
      const threadPaths = resolveThreadRepositoryPaths(thread, projectByKey.get(key));
      if (threadPaths.some((path) => targetPaths.has(path))) {
        addRef(thread.environmentId, projectByKey.get(key)?.id ?? ProjectId.make(thread.projectId));
      }
    }
  }

  return refs;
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
  const query = input.searchQuery?.trim() ?? "";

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
        displayName: resolveRepositoryDisplayName(repositoryKey, sharedProjects),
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
          displayName: resolveRepositoryDisplayName(repositoryKey, cloneProjects),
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

  const rankedEntries: Array<{
    readonly entry: PickerRepositoryEntry<TProject>;
    readonly searchRank: 0 | 1;
    readonly scopedUsage: RepositoryUsageStat;
    readonly repoUsage: RepositoryUsageStat;
  }> = [];
  for (const entry of rawEntries) {
    const selected = selectedKeySet.has(entry.key);
    if (!selected && canonicalTagFilter !== null && !showAllRepositories) {
      if (!entry.tagIds.includes(canonicalTagFilter)) {
        continue;
      }
    }
    let searchRank: 0 | 1 = 0;
    if (query.length > 0) {
      const envLabels = entry.availableEnvironmentIds
        .map((envId) => environmentLabelsById?.get(envId) ?? envId)
        .join(" ");
      const tagNames = entry.tagIds.flatMap((tagId) => {
        const tag = input.tagRegistry.activeTagsById.get(tagId);
        return tag ? [tag.name, tag.normalizedName] : [];
      });
      const matchRank = matchRepositoryOrTagSearch({
        query,
        repositoryTexts: [
          entry.displayName,
          entry.repositoryKey,
          entry.disambiguator ?? "",
          envLabels,
          ...entry.members.map((member) => member.workspaceRoot),
        ],
        tagNames,
      });
      if (matchRank === null) {
        continue;
      }
      searchRank = matchRank;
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

    const scopedUsage = resolveScopedProjectUsage(entry.members, input.repositoryUsage);
    const repoUsage =
      input.repositoryUsage?.byRepositoryKey.get(entry.repositoryKey) ?? EMPTY_USAGE_STAT;

    rankedEntries.push({
      searchRank,
      scopedUsage,
      repoUsage,
      entry: {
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
      },
    });
  }

  rankedEntries.sort((left, right) => {
    if (left.searchRank !== right.searchRank) {
      return left.searchRank - right.searchRank;
    }
    if (preferredEnvironmentId !== null && environmentScope === "all") {
      const leftHasPreferred = left.entry.availableEnvironmentIds.includes(preferredEnvironmentId);
      const rightHasPreferred =
        right.entry.availableEnvironmentIds.includes(preferredEnvironmentId);
      if (leftHasPreferred !== rightHasPreferred) return leftHasPreferred ? -1 : 1;
    }
    const byScopedUsage = compareRepositoryUsageStats(left.scopedUsage, right.scopedUsage);
    if (byScopedUsage !== 0) return byScopedUsage;
    const byRepoUsage = compareRepositoryUsageStats(left.repoUsage, right.repoUsage);
    if (byRepoUsage !== 0) return byRepoUsage;
    const byName = compareStrings(
      left.entry.displayName.toLowerCase(),
      right.entry.displayName.toLowerCase(),
    );
    if (byName !== 0) return byName;
    const byDisambiguator = compareStrings(
      left.entry.disambiguator ?? "",
      right.entry.disambiguator ?? "",
    );
    return byDisambiguator !== 0
      ? byDisambiguator
      : compareStrings(left.entry.key, right.entry.key);
  });

  return rankedEntries.map((item) => item.entry);
}

export interface TagBoundRepositoryOption {
  readonly repositoryKey: string;
  readonly displayName: string;
  readonly availableEnvironmentIds: ReadonlyArray<EnvironmentId>;
}

/**
 * Lists deduplicated single repositories currently bound to `tagId` (including offline bindings
 * present only in `tagRegistry`) for configuring a tag's default new-thread scope.
 */
export function deriveTagBoundRepositories<TProject extends PickerProject = PickerProject>(input: {
  readonly tagId: TagId;
  readonly projects: ReadonlyArray<TProject>;
  readonly tagRegistry: Pick<
    MergedTagRegistry,
    "tagsById" | "activeTagsById" | "tagIdsByRepositoryKey" | "repositoryKeysByTagId"
  >;
  readonly environmentLabelsById?: ReadonlyMap<EnvironmentId, string>;
  readonly preferredEnvironmentId?: EnvironmentId | null;
  readonly repositoryUsage?: RepositoryUsageLookup;
}): TagBoundRepositoryOption[] {
  const canonicalTagId = resolveCanonicalTagId(input.tagId, input.tagRegistry.tagsById);
  if (canonicalTagId === null) return [];

  const entries = derivePickerRepositories({
    projects: input.projects,
    tagRegistry: input.tagRegistry,
    ...(input.environmentLabelsById === undefined
      ? {}
      : { environmentLabelsById: input.environmentLabelsById }),
    environmentScope: "all",
    preferredEnvironmentId: input.preferredEnvironmentId ?? null,
    tagFilter: canonicalTagId,
    showAllRepositories: false,
    ...(input.repositoryUsage === undefined ? {} : { repositoryUsage: input.repositoryUsage }),
  });

  const byRepoKey = new Map<
    string,
    {
      readonly repositoryKey: string;
      readonly displayName: string;
      readonly envIds: Set<EnvironmentId>;
    }
  >();

  for (const entry of entries) {
    let existing = byRepoKey.get(entry.repositoryKey);
    if (!existing) {
      existing = {
        repositoryKey: entry.repositoryKey,
        displayName: entry.displayName,
        envIds: new Set<EnvironmentId>(),
      };
      byRepoKey.set(entry.repositoryKey, existing);
    }
    for (const envId of entry.availableEnvironmentIds) {
      existing.envIds.add(envId);
    }
  }

  for (const boundRepoKey of input.tagRegistry.repositoryKeysByTagId.get(canonicalTagId) ?? []) {
    if (!byRepoKey.has(boundRepoKey)) {
      byRepoKey.set(boundRepoKey, {
        repositoryKey: boundRepoKey,
        displayName: resolveRepositoryDisplayName(boundRepoKey, []),
        envIds: new Set<EnvironmentId>(),
      });
    }
  }

  return Array.from(byRepoKey.values())
    .map((item) => ({
      repositoryKey: item.repositoryKey,
      displayName: item.displayName,
      availableEnvironmentIds: Array.from(item.envIds),
    }))
    .sort((left, right) => {
      const byUsage = compareRepositoryUsageStats(
        input.repositoryUsage?.byRepositoryKey.get(left.repositoryKey),
        input.repositoryUsage?.byRepositoryKey.get(right.repositoryKey),
      );
      if (byUsage !== 0) return byUsage;
      const byName = compareStrings(
        left.displayName.toLowerCase(),
        right.displayName.toLowerCase(),
      );
      return byName !== 0 ? byName : compareStrings(left.repositoryKey, right.repositoryKey);
    });
}

export function resolveDraftPreferences(config: TagDraftScopeDefault) {
  const selection = config.rememberLastSelection ? config.lastSelection : undefined;
  return {
    selection,
    preferredEnvironmentId: config.rememberLastSelection
      ? (selection?.environmentId ?? null)
      : (config.preferredEnvironmentId ?? null),
    repositoryKeys:
      config.mode === "scratch"
        ? []
        : config.rememberLastSelection
          ? (selection?.repositoryKeys ?? [])
          : (config.repositoryKeys ?? []),
  };
}

function matchTagRepositories<TProject extends PickerProject>(
  entries: ReadonlyArray<PickerRepositoryEntry<TProject>>,
  repositoryKeys: ReadonlyArray<string>,
) {
  if (repositoryKeys.length === 0 || repositoryKeys.length > MAX_TAG_DRAFT_SCOPE_REPOSITORIES) {
    return null;
  }
  const matched: Array<PickerRepositoryEntry<TProject>> = [];
  for (const key of repositoryKeys) {
    const matches = entries.filter((entry) => entry.repositoryKey === key);
    // A repository key alone cannot distinguish multiple clones on one host.
    if (matches.length !== 1) return null;
    matched.push(matches[0]!);
  }
  return matched;
}

export interface ResolveTagPickerPreferencesInput<TProject extends PickerProject = PickerProject> {
  readonly tagId: TagId | null;
  readonly projects: ReadonlyArray<TProject>;
  readonly tagRegistry: Pick<
    MergedTagRegistry,
    "tagsById" | "activeTagsById" | "tagIdsByRepositoryKey"
  >;
  readonly environmentLabelsById?: ReadonlyMap<EnvironmentId, string> | undefined;
  readonly explicitEnvironmentScope?: EnvironmentId | "all" | null | undefined;
  readonly defaultEnvironmentScope: EnvironmentId | "all";
  readonly defaultPreferredEnvironmentId?: EnvironmentId | null | undefined;
  readonly availableEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly connectedEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
  readonly resolveMessage?: M | undefined;
}

export interface ResolvedTagPickerPreferences {
  readonly environmentScope: EnvironmentId | "all";
  readonly selectedKeys: ReadonlyArray<string>;
  readonly usedPreferredEnvironment: boolean;
  readonly usedPreferredRepositories: boolean;
}

/**
 * Resolves a tag's preferred server and preferred sub-repositories for the picker, falling back
 * to defaults whenever the server holds no repos for the tag or any preferred repo is missing.
 */
export function resolveTagPickerPreferences<TProject extends PickerProject = PickerProject>(
  input: ResolveTagPickerPreferencesInput<TProject>,
): ResolvedTagPickerPreferences {
  const canonicalTagId =
    input.tagId === null ? null : resolveCanonicalTagId(input.tagId, input.tagRegistry.tagsById);
  const tag =
    canonicalTagId === null ? null : (input.tagRegistry.activeTagsById.get(canonicalTagId) ?? null);
  if (tag === null) {
    return {
      environmentScope: input.defaultEnvironmentScope,
      selectedKeys: [],
      usedPreferredEnvironment: false,
      usedPreferredRepositories: false,
    };
  }

  const isConnected = (envId: EnvironmentId): boolean =>
    input.connectedEnvironmentIds === undefined || input.connectedEnvironmentIds.has(envId);

  const getTaggedEntries = (
    scope: EnvironmentId | "all",
  ): ReadonlyArray<PickerRepositoryEntry<TProject>> =>
    derivePickerRepositories({
      projects: input.projects,
      tagRegistry: input.tagRegistry,
      ...(input.environmentLabelsById === undefined
        ? {}
        : { environmentLabelsById: input.environmentLabelsById }),
      environmentScope: scope,
      preferredEnvironmentId: input.defaultPreferredEnvironmentId ?? null,
      tagFilter: tag.id,
      showAllRepositories: false,
      ...(input.resolveMessage === undefined ? {} : { resolveMessage: input.resolveMessage }),
    });

  const matchPreferredKeys = (
    entries: ReadonlyArray<PickerRepositoryEntry<TProject>>,
    preferredRepoKeys: ReadonlyArray<string>,
    scope: EnvironmentId | "all",
  ): ReadonlyArray<string> | null => {
    const matchedEntries = matchTagRepositories(entries, preferredRepoKeys);
    if (matchedEntries === null) return null;
    const matchedKeys = matchedEntries.map((entry) => entry.key);
    if (scope === "all") {
      const compatibleEnvIds = computeCompatibleEnvironmentIds(entries, matchedKeys);
      if (compatibleEnvIds === null || compatibleEnvIds.size === 0) return null;
      if (
        input.connectedEnvironmentIds !== undefined &&
        !Array.from(compatibleEnvIds).some((envId) => isConnected(envId))
      ) {
        return null;
      }
    }
    return matchedKeys;
  };

  const defaultConfig = resolveTagDraftScopeDefault(tag);
  const {
    selection,
    preferredEnvironmentId: preferredEnvId,
    repositoryKeys: preferredRepoKeys,
  } = resolveDraftPreferences(defaultConfig);
  const explicitScope = input.explicitEnvironmentScope ?? null;

  let environmentScope: EnvironmentId | "all" = explicitScope ?? input.defaultEnvironmentScope;
  let usedPreferredEnvironment = false;
  let scopedEntries: ReadonlyArray<PickerRepositoryEntry<TProject>> | null = null;

  const canUsePreferredEnv =
    preferredEnvId !== null &&
    (explicitScope === null || explicitScope === preferredEnvId) &&
    (input.availableEnvironmentIds.length === 0 ||
      input.availableEnvironmentIds.includes(preferredEnvId)) &&
    isConnected(preferredEnvId);

  if (canUsePreferredEnv) {
    if (defaultConfig.mode === "scratch" || selection?.repositoryKeys.length === 0) {
      environmentScope = preferredEnvId;
      usedPreferredEnvironment = true;
    } else {
      const preferredEnvEntries = getTaggedEntries(preferredEnvId);
      if (preferredEnvEntries.length > 0) {
        environmentScope = preferredEnvId;
        usedPreferredEnvironment = true;
        scopedEntries = preferredEnvEntries;
      }
    }
  }

  if (!usedPreferredEnvironment && explicitScope === null && environmentScope !== "all") {
    const defaultEntries = getTaggedEntries(environmentScope);
    if (defaultEntries.length === 0 && getTaggedEntries("all").length > 0) {
      environmentScope = "all";
    } else {
      scopedEntries = defaultEntries;
    }
  }

  // Remembered repositories belong to one machine, even if another has identical remotes.
  if (preferredRepoKeys.length > 0 && (!selection || usedPreferredEnvironment)) {
    const entriesInScope = scopedEntries ?? getTaggedEntries(environmentScope);
    const directMatches = matchPreferredKeys(entriesInScope, preferredRepoKeys, environmentScope);
    if (directMatches !== null) {
      return {
        environmentScope,
        selectedKeys: directMatches,
        usedPreferredEnvironment,
        usedPreferredRepositories: true,
      };
    }
    // When no tag-specific server is active and default scope is a single machine (e.g. local host),
    // allow preferred sub-repositories hosted on another visible machine by widening to "all".
    if (!usedPreferredEnvironment && explicitScope === null && environmentScope !== "all") {
      const allMatches = matchPreferredKeys(getTaggedEntries("all"), preferredRepoKeys, "all");
      if (allMatches !== null) {
        return {
          environmentScope: "all",
          selectedKeys: allMatches,
          usedPreferredEnvironment: false,
          usedPreferredRepositories: true,
        };
      }
    }
  }

  return {
    environmentScope,
    selectedKeys: [],
    usedPreferredEnvironment,
    usedPreferredRepositories: false,
  };
}

export interface ResolveTagQuickStartInput<TProject extends PickerProject = PickerProject> {
  readonly tagId: TagId;
  readonly projects: ReadonlyArray<TProject>;
  readonly tagRegistry: Pick<
    MergedTagRegistry,
    "tagsById" | "activeTagsById" | "tagIdsByRepositoryKey"
  >;
  readonly environmentLabelsById?: ReadonlyMap<EnvironmentId, string> | undefined;
  readonly environmentScope?: EnvironmentId | "all" | undefined;
  readonly preferredEnvironmentId?: EnvironmentId | null | undefined;
  readonly availableEnvironmentIds?: ReadonlyArray<EnvironmentId> | undefined;
  readonly connectedEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
  readonly forcePicker?: boolean | undefined;
}

export type TagQuickStartAction<TProject extends PickerProject = PickerProject> =
  | {
      readonly kind: "open-picker";
      readonly initialTagFilter: TagId;
      readonly initialSelectedKeys: ReadonlyArray<string>;
      readonly initialEnvironmentScope?: EnvironmentId | "all" | undefined;
    }
  | {
      readonly kind: "start-scratch";
      readonly tagId: TagId;
      readonly targetEnvironmentId: EnvironmentId;
      readonly initialScratchTagIds: ReadonlyArray<TagId>;
    }
  | {
      readonly kind: "start-repositories";
      readonly tagId: TagId;
      readonly targetEnvironmentId: EnvironmentId;
      readonly projects: ReadonlyArray<TProject>;
      readonly usedPreferredEnvironment?: boolean | undefined;
    };

/**
 * Resolves clicking `+` on a tag header into a direct draft start (`auto` single repo, configured
 * `repositories` combo, or `scratch`) or a picker launch (`ask`, `forcePicker`, or fallback).
 */
export function resolveTagQuickStartAction<TProject extends PickerProject = PickerProject>(
  input: ResolveTagQuickStartInput<TProject>,
): TagQuickStartAction<TProject> {
  const canonicalTagId = resolveCanonicalTagId(input.tagId, input.tagRegistry.tagsById);
  const tag =
    canonicalTagId !== null ? (input.tagRegistry.activeTagsById.get(canonicalTagId) ?? null) : null;
  if (tag === null) {
    return {
      kind: "open-picker",
      initialTagFilter: input.tagId,
      initialSelectedKeys: [],
    };
  }

  const environmentScope = input.environmentScope ?? "all";
  const preferredEnvironmentId = input.preferredEnvironmentId ?? null;
  const availableEnvironmentIds = input.availableEnvironmentIds ?? [];
  const connectedEnvironmentIds = input.connectedEnvironmentIds;
  const defaultConfig = resolveTagDraftScopeDefault(tag);
  const {
    selection,
    preferredEnvironmentId: tagPreferredEnvId,
    repositoryKeys,
  } = resolveDraftPreferences(defaultConfig);

  const isConnected = (envId: EnvironmentId): boolean =>
    connectedEnvironmentIds === undefined || connectedEnvironmentIds.has(envId);

  const isAvailable = (envId: EnvironmentId): boolean =>
    availableEnvironmentIds.length === 0 || availableEnvironmentIds.includes(envId);

  const tagPreferredEnvEligible =
    tagPreferredEnvId !== null &&
    (environmentScope === "all" || environmentScope === tagPreferredEnvId) &&
    isAvailable(tagPreferredEnvId) &&
    isConnected(tagPreferredEnvId);

  const tagPreferredEnvEntries = tagPreferredEnvEligible
    ? derivePickerRepositories({
        projects: input.projects,
        tagRegistry: input.tagRegistry,
        ...(input.environmentLabelsById === undefined
          ? {}
          : { environmentLabelsById: input.environmentLabelsById }),
        environmentScope: tagPreferredEnvId,
        preferredEnvironmentId: tagPreferredEnvId,
        tagFilter: tag.id,
        showAllRepositories: false,
      })
    : [];
  const activeTagPreferredEnvId = tagPreferredEnvEntries.length > 0 ? tagPreferredEnvId : null;

  const pickTargetEnvironment = (
    compatibleEnvIds: ReadonlySet<EnvironmentId>,
  ): { readonly environmentId: EnvironmentId; readonly usedTagPreferred: boolean } | null => {
    if (compatibleEnvIds.size === 0) return null;
    if (environmentScope !== "all") {
      if (!compatibleEnvIds.has(environmentScope)) return null;
      return {
        environmentId: environmentScope,
        usedTagPreferred: activeTagPreferredEnvId === environmentScope,
      };
    }
    if (
      activeTagPreferredEnvId !== null &&
      compatibleEnvIds.has(activeTagPreferredEnvId) &&
      isConnected(activeTagPreferredEnvId)
    ) {
      return { environmentId: activeTagPreferredEnvId, usedTagPreferred: true };
    }
    if (
      preferredEnvironmentId !== null &&
      compatibleEnvIds.has(preferredEnvironmentId) &&
      isConnected(preferredEnvironmentId)
    ) {
      return { environmentId: preferredEnvironmentId, usedTagPreferred: false };
    }
    for (const envId of availableEnvironmentIds) {
      if (compatibleEnvIds.has(envId) && isConnected(envId)) {
        return { environmentId: envId, usedTagPreferred: false };
      }
    }
    if (preferredEnvironmentId !== null && compatibleEnvIds.has(preferredEnvironmentId)) {
      return { environmentId: preferredEnvironmentId, usedTagPreferred: false };
    }
    for (const envId of availableEnvironmentIds) {
      if (compatibleEnvIds.has(envId)) {
        return { environmentId: envId, usedTagPreferred: false };
      }
    }
    for (const envId of compatibleEnvIds) {
      if (isConnected(envId)) return { environmentId: envId, usedTagPreferred: false };
    }
    const first = Array.from(compatibleEnvIds)[0] ?? null;
    return first === null ? null : { environmentId: first, usedTagPreferred: false };
  };

  const pickScratchEnvironment = (): EnvironmentId | null => {
    if (environmentScope !== "all") {
      return isConnected(environmentScope) ? environmentScope : null;
    }
    if (
      tagPreferredEnvId !== null &&
      isAvailable(tagPreferredEnvId) &&
      isConnected(tagPreferredEnvId)
    ) {
      return tagPreferredEnvId;
    }
    if (preferredEnvironmentId !== null && isConnected(preferredEnvironmentId)) {
      return preferredEnvironmentId;
    }
    for (const envId of availableEnvironmentIds) {
      if (isConnected(envId)) return envId;
    }
    return preferredEnvironmentId ?? availableEnvironmentIds[0] ?? null;
  };

  const taggedEntries = derivePickerRepositories({
    projects: input.projects,
    tagRegistry: input.tagRegistry,
    ...(input.environmentLabelsById === undefined
      ? {}
      : { environmentLabelsById: input.environmentLabelsById }),
    environmentScope,
    preferredEnvironmentId: activeTagPreferredEnvId ?? preferredEnvironmentId,
    tagFilter: tag.id,
    showAllRepositories: false,
  });

  const openPickerAction = (): TagQuickStartAction<TProject> => {
    const prefs = resolveTagPickerPreferences({
      tagId: tag.id,
      projects: input.projects,
      tagRegistry: input.tagRegistry,
      environmentLabelsById: input.environmentLabelsById,
      explicitEnvironmentScope: environmentScope === "all" ? null : environmentScope,
      defaultEnvironmentScope: environmentScope,
      defaultPreferredEnvironmentId: preferredEnvironmentId,
      availableEnvironmentIds,
      connectedEnvironmentIds,
    });
    return {
      kind: "open-picker",
      initialTagFilter: tag.id,
      initialSelectedKeys: prefs.selectedKeys,
      ...(prefs.usedPreferredEnvironment || environmentScope !== "all"
        ? { initialEnvironmentScope: prefs.environmentScope }
        : {}),
    };
  };

  const resolveConfiguredRepositories = (): {
    readonly selectedKeys: ReadonlyArray<string>;
    readonly targetEnvironmentId: EnvironmentId;
    readonly projects: ReadonlyArray<TProject>;
    readonly usedPreferredEnvironment: boolean;
  } | null => {
    if (defaultConfig.rememberLastSelection && (!selection || activeTagPreferredEnvId === null)) {
      return null;
    }
    const candidateEntries =
      activeTagPreferredEnvId !== null ? tagPreferredEnvEntries : taggedEntries;
    const matchedEntries = matchTagRepositories(candidateEntries, repositoryKeys);
    if (matchedEntries === null) return null;
    const selectedKeys = matchedEntries.map((entry) => entry.key);
    const compatibleEnvIds = computeCompatibleEnvironmentIds(candidateEntries, selectedKeys);
    if (compatibleEnvIds === null || compatibleEnvIds.size === 0) return null;
    const pickedTarget = pickTargetEnvironment(compatibleEnvIds);
    if (pickedTarget === null) return null;

    const chosenProjects: Array<TProject> = [];
    for (const entry of matchedEntries) {
      const member = entry.members.find(
        (candidate) => candidate.environmentId === pickedTarget.environmentId,
      );
      if (!member) return null;
      chosenProjects.push(member);
    }
    return {
      selectedKeys,
      targetEnvironmentId: pickedTarget.environmentId,
      projects: chosenProjects,
      usedPreferredEnvironment: pickedTarget.usedTagPreferred,
    };
  };

  const useRememberedEnvironment =
    selection !== undefined &&
    (environmentScope === "all" || environmentScope === selection.environmentId);
  if (
    input.forcePicker ||
    (useRememberedEnvironment && !tagPreferredEnvEligible) ||
    (defaultConfig.rememberLastSelection &&
      environmentScope !== "all" &&
      (!isConnected(environmentScope) || !isAvailable(environmentScope)))
  ) {
    return openPickerAction();
  }

  switch (defaultConfig.mode) {
    case "ask":
      return openPickerAction();
    case "scratch": {
      const targetEnvironmentId = pickScratchEnvironment();
      if (targetEnvironmentId === null) {
        return openPickerAction();
      }
      return {
        kind: "start-scratch",
        tagId: tag.id,
        targetEnvironmentId,
        initialScratchTagIds: [tag.id],
      };
    }
    case "repositories": {
      const configured = resolveConfiguredRepositories();
      if (configured === null) {
        return openPickerAction();
      }
      return {
        kind: "start-repositories",
        tagId: tag.id,
        targetEnvironmentId: configured.targetEnvironmentId,
        projects: configured.projects,
        ...(configured.usedPreferredEnvironment ? { usedPreferredEnvironment: true } : {}),
      };
    }
    case "auto": {
      if (taggedEntries.length !== 1 || selection?.repositoryKeys.length === 0) {
        return openPickerAction();
      }
      if (
        useRememberedEnvironment &&
        (activeTagPreferredEnvId === null ||
          !matchTagRepositories(tagPreferredEnvEntries, repositoryKeys))
      ) {
        return openPickerAction();
      }
      const singleEntry = taggedEntries[0]!;
      const pickedTarget = pickTargetEnvironment(new Set(singleEntry.availableEnvironmentIds));
      const member =
        pickedTarget === null
          ? undefined
          : singleEntry.members.find(
              (candidate) => candidate.environmentId === pickedTarget.environmentId,
            );
      if (pickedTarget === null || member === undefined) {
        return openPickerAction();
      }
      return {
        kind: "start-repositories",
        tagId: tag.id,
        targetEnvironmentId: pickedTarget.environmentId,
        projects: [member],
        ...(pickedTarget.usedTagPreferred ? { usedPreferredEnvironment: true } : {}),
      };
    }
  }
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
