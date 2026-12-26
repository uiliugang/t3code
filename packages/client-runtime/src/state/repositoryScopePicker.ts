import {
  type EnvironmentId,
  MAX_TAG_DRAFT_SCOPE_REPOSITORIES,
  resolveCanonicalTagId,
  resolveRepositoryKey as resolveContractRepositoryKey,
  resolveTagDraftScopeDefault,
  type TagId,
} from "@t3tools/contracts";
import { mSource, msg, type M } from "gt-i18n";

import type { EnvironmentProject } from "./models.ts";
import { resolveRepositoryDisplayName, SCRATCH_PROJECT_TITLE } from "./projectGrouping.ts";
import { normalizeProjectPathForComparison } from "./projects.ts";
import { type MergedTagRegistry, resolveActiveCanonicalTagIds } from "./tags.ts";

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

    rankedEntries.push({
      searchRank,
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
      const byName = compareStrings(
        left.displayName.toLowerCase(),
        right.displayName.toLowerCase(),
      );
      return byName !== 0 ? byName : compareStrings(left.repositoryKey, right.repositoryKey);
    });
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

  const isConnected = (envId: EnvironmentId): boolean =>
    connectedEnvironmentIds === undefined || connectedEnvironmentIds.has(envId);

  const pickTargetEnvironment = (
    compatibleEnvIds: ReadonlySet<EnvironmentId>,
  ): EnvironmentId | null => {
    if (compatibleEnvIds.size === 0) return null;
    if (environmentScope !== "all") {
      return compatibleEnvIds.has(environmentScope) ? environmentScope : null;
    }
    if (
      preferredEnvironmentId !== null &&
      compatibleEnvIds.has(preferredEnvironmentId) &&
      isConnected(preferredEnvironmentId)
    ) {
      return preferredEnvironmentId;
    }
    for (const envId of availableEnvironmentIds) {
      if (compatibleEnvIds.has(envId) && isConnected(envId)) {
        return envId;
      }
    }
    if (preferredEnvironmentId !== null && compatibleEnvIds.has(preferredEnvironmentId)) {
      return preferredEnvironmentId;
    }
    for (const envId of availableEnvironmentIds) {
      if (compatibleEnvIds.has(envId)) {
        return envId;
      }
    }
    for (const envId of compatibleEnvIds) {
      if (isConnected(envId)) return envId;
    }
    return Array.from(compatibleEnvIds)[0] ?? null;
  };

  const pickScratchEnvironment = (): EnvironmentId | null => {
    if (environmentScope !== "all") {
      return isConnected(environmentScope) ? environmentScope : null;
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
    preferredEnvironmentId,
    tagFilter: tag.id,
    showAllRepositories: false,
  });

  const defaultConfig = resolveTagDraftScopeDefault(tag);

  const resolveConfiguredRepositories = (): {
    readonly selectedKeys: ReadonlyArray<string>;
    readonly targetEnvironmentId: EnvironmentId;
    readonly projects: ReadonlyArray<TProject>;
  } | null => {
    if (defaultConfig.mode !== "repositories") return null;
    if (
      defaultConfig.repositoryKeys.length === 0 ||
      defaultConfig.repositoryKeys.length > MAX_TAG_DRAFT_SCOPE_REPOSITORIES
    ) {
      return null;
    }
    const matchedEntries: Array<PickerRepositoryEntry<TProject>> = [];
    for (const repoKey of defaultConfig.repositoryKeys) {
      const matches = taggedEntries.filter((entry) => entry.repositoryKey === repoKey);
      // Require an unambiguous single entry per configured repo (duplicate same-host clones fall back to picker).
      if (matches.length !== 1) return null;
      matchedEntries.push(matches[0]!);
    }
    const selectedKeys = matchedEntries.map((entry) => entry.key);
    const compatibleEnvIds = computeCompatibleEnvironmentIds(taggedEntries, selectedKeys);
    if (compatibleEnvIds === null || compatibleEnvIds.size === 0) return null;
    const targetEnvironmentId = pickTargetEnvironment(compatibleEnvIds);
    if (targetEnvironmentId === null) return null;

    const chosenProjects: Array<TProject> = [];
    for (const entry of matchedEntries) {
      const member = entry.members.find(
        (candidate) => candidate.environmentId === targetEnvironmentId,
      );
      if (!member) return null;
      chosenProjects.push(member);
    }
    return {
      selectedKeys,
      targetEnvironmentId,
      projects: chosenProjects,
    };
  };

  if (input.forcePicker) {
    const configured = resolveConfiguredRepositories();
    return {
      kind: "open-picker",
      initialTagFilter: tag.id,
      initialSelectedKeys: configured ? configured.selectedKeys : [],
    };
  }

  switch (defaultConfig.mode) {
    case "ask":
      return {
        kind: "open-picker",
        initialTagFilter: tag.id,
        initialSelectedKeys: [],
      };
    case "scratch": {
      const targetEnvironmentId = pickScratchEnvironment();
      if (targetEnvironmentId === null) {
        return {
          kind: "open-picker",
          initialTagFilter: tag.id,
          initialSelectedKeys: [],
        };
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
        return {
          kind: "open-picker",
          initialTagFilter: tag.id,
          initialSelectedKeys: [],
        };
      }
      return {
        kind: "start-repositories",
        tagId: tag.id,
        targetEnvironmentId: configured.targetEnvironmentId,
        projects: configured.projects,
      };
    }
    case "auto": {
      if (taggedEntries.length !== 1) {
        return {
          kind: "open-picker",
          initialTagFilter: tag.id,
          initialSelectedKeys: [],
        };
      }
      const singleEntry = taggedEntries[0]!;
      const targetEnvironmentId = pickTargetEnvironment(
        new Set(singleEntry.availableEnvironmentIds),
      );
      const member =
        targetEnvironmentId === null
          ? undefined
          : singleEntry.members.find(
              (candidate) => candidate.environmentId === targetEnvironmentId,
            );
      if (targetEnvironmentId === null || member === undefined) {
        return {
          kind: "open-picker",
          initialTagFilter: tag.id,
          initialSelectedKeys: [],
        };
      }
      return {
        kind: "start-repositories",
        tagId: tag.id,
        targetEnvironmentId,
        projects: [member],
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
