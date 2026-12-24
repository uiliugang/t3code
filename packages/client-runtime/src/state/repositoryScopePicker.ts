import {
  type EnvironmentId,
  repositoryGroupingDisplayNameOf,
  repositoryGroupingKeyOf,
  resolveCanonicalTagId,
  type TagId,
} from "@t3tools/contracts";
import { mSource, msg, type M } from "gt-i18n";

import type { EnvironmentProject } from "./models.ts";
import { normalizeProjectPathForComparison } from "./projects.ts";
import { type MergedTagRegistry, resolveActiveCanonicalTagIds } from "./tags.ts";

export type PickerProject = Pick<
  EnvironmentProject,
  "environmentId" | "id" | "title" | "workspaceRoot" | "repositoryIdentity" | "isScratch"
> &
  Partial<Pick<EnvironmentProject, "workspaceConfig" | "archivedAt">>;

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
  readonly tagFilter?: TagId | null;
  readonly showAllRepositories?: boolean;
  readonly selectedKeys?: ReadonlyArray<string>;
  readonly searchQuery?: string;
  readonly resolveMessage?: M;
}

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

/** Returns true for any multi-root project, including manually named combinations. */
export function isMultiRootProject(project: Pick<PickerProject, "workspaceConfig">): boolean {
  return project.workspaceConfig !== undefined && project.workspaceConfig.roots.length >= 2;
}

function resolveRepositoryKey(project: PickerProject): string {
  if (project.repositoryIdentity) {
    return repositoryGroupingKeyOf(project.repositoryIdentity);
  }
  return `folder:${project.environmentId}:${normalizeProjectPathForComparison(project.workspaceRoot)}`;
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

function parentPathHint(workspaceRoot: string): string | null {
  const trimmed = workspaceRoot.replace(/[\\/]+$/, "");
  const sep = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (sep <= 0) return null;
  const parent = trimmed.slice(0, sep);
  const parentSep = Math.max(parent.lastIndexOf("/"), parent.lastIndexOf("\\"));
  return parentSep >= 0 ? parent.slice(parentSep + 1) || parent : parent;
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
  const showAllRepositories = input.showAllRepositories ?? false;
  const selectedKeySet = new Set(input.selectedKeys ?? []);
  const environmentLabelsById = input.environmentLabelsById;
  const resolveMessage = input.resolveMessage ?? mSource;
  const query = input.searchQuery?.trim().toLowerCase() ?? "";

  const canonicalTagFilter =
    input.tagFilter == null
      ? null
      : resolveCanonicalTagId(input.tagFilter, input.tagRegistry.tagsById);

  const singleRepoProjects = input.projects.filter(
    (project) =>
      !project.isScratch &&
      project.archivedAt == null &&
      !isMultiRootProject(project) &&
      (environmentScope === "all" || project.environmentId === environmentScope),
  );

  // Group by repositoryKey to detect same-machine duplicate clones.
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

    const distinctPathsByEnv = new Map<EnvironmentId, Set<string>>();
    for (const project of projects) {
      const normalizedPath = normalizeProjectPathForComparison(project.workspaceRoot);
      let paths = distinctPathsByEnv.get(project.environmentId);
      if (paths === undefined) {
        paths = new Set<string>();
        distinctPathsByEnv.set(project.environmentId, paths);
      }
      paths.add(normalizedPath);
    }

    const hasSameMachineMultiClone = Array.from(distinctPathsByEnv.values()).some(
      (paths) => paths.size > 1,
    );

    if (!hasSameMachineMultiClone) {
      const availableEnvironmentIds = Array.from(
        new Set(projects.map((project) => project.environmentId)),
      ).sort(compareStrings);
      rawEntries.push({
        key: repositoryKey,
        repositoryKey,
        displayName: resolveDisplayName(projects[0]!),
        disambiguator: null,
        tagIds,
        availableEnvironmentIds,
        members: projects,
      });
      continue;
    }

    // Same-machine duplicate clones: list each distinct clone separately with path disambiguator.
    const clonesByEnvPath = new Map<string, Array<TProject>>();
    for (const project of projects) {
      const normalizedPath = normalizeProjectPathForComparison(project.workspaceRoot);
      const cloneKey = `${project.environmentId}:${normalizedPath}`;
      const list = clonesByEnvPath.get(cloneKey);
      if (list === undefined) {
        clonesByEnvPath.set(cloneKey, [project]);
      } else {
        list.push(project);
      }
    }

    for (const cloneProjects of clonesByEnvPath.values()) {
      const representative = cloneProjects[0]!;
      const normalizedPath = normalizeProjectPathForComparison(representative.workspaceRoot);
      const hint = parentPathHint(representative.workspaceRoot);
      rawEntries.push({
        key: `${repositoryKey}::${representative.environmentId}::${normalizedPath}`,
        repositoryKey,
        displayName: resolveDisplayName(representative),
        disambiguator:
          hint && hint.toLowerCase() !== resolveDisplayName(representative).toLowerCase()
            ? hint
            : representative.workspaceRoot,
        tagIds,
        availableEnvironmentIds: [representative.environmentId],
        members: cloneProjects,
      });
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
