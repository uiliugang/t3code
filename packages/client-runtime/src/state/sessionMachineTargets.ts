import {
  repositoryGroupingKeyOf,
  type EnvironmentId,
  type ProjectId,
  type ProjectWorkspaceRoot,
  type RepositoryIdentity,
} from "@t3tools/contracts";

import {
  buildRootsFromSelectedProjects,
  deriveAdhocGroupLogicalKey,
  deriveAutoGroupTitle,
  findMatchingGroupProject,
  resolveDraftProjectSelection,
  type ResolvedDraftProjectSelection,
} from "../operations/createWorkspace.ts";
import type { EnvironmentProject } from "./models.ts";
import {
  findSameRepositoryFolderProject,
  isPickableProjectMember,
  isRepositoryRootProject,
} from "./projectGrouping.ts";
import { normalizeProjectPathForComparison } from "./projects.ts";
import { isMultiRootProject, isScratchLikeProject } from "./repositoryScopePicker.ts";

export interface RequiredSessionRepository {
  readonly repositoryKey: string;
  readonly sourceProject: EnvironmentProject | null;
  readonly accessIntent: ProjectWorkspaceRoot["accessIntent"];
  readonly defaultBaseRef: string | undefined;
}

export type SessionRepositoryRequirements =
  | {
      readonly kind: "portable";
      readonly repositories: readonly RequiredSessionRepository[];
    }
  | {
      readonly kind: "non-portable";
    };

export function isMultiRepoSession(
  activeProject: Pick<EnvironmentProject, "workspaceConfig"> | null,
  selectedProjectIds?: readonly ProjectId[] | null,
): boolean {
  return (
    (selectedProjectIds?.length ?? 0) >= 2 ||
    (activeProject !== null && isMultiRootProject(activeProject))
  );
}

export function groupProjectsByEnvironment<
  TProject extends Pick<EnvironmentProject, "environmentId">,
>(projects: readonly TProject[]): ReadonlyMap<EnvironmentId, readonly TProject[]> {
  const byEnvironment = new Map<EnvironmentId, TProject[]>();
  for (const project of projects) {
    const existing = byEnvironment.get(project.environmentId);
    if (existing !== undefined) {
      existing.push(project);
    } else {
      byEnvironment.set(project.environmentId, [project]);
    }
  }
  return byEnvironment;
}

function buildSingleRepoLookupForEnvironment(
  environmentId: EnvironmentId,
  allProjects: readonly EnvironmentProject[],
): Map<string, EnvironmentProject> {
  const byPath = new Map<string, EnvironmentProject>();
  for (const project of allProjects) {
    if (
      project.environmentId !== environmentId ||
      isScratchLikeProject(project) ||
      isMultiRootProject(project)
    ) {
      continue;
    }
    const normalizedPath = normalizeProjectPathForComparison(project.workspaceRoot);
    if (!normalizedPath) continue;
    const existing = byPath.get(normalizedPath);
    if (existing === undefined) {
      byPath.set(normalizedPath, project);
      continue;
    }
    const existingScore =
      (isPickableProjectMember(existing) ? 2 : 0) + (existing.repositoryIdentity !== null ? 1 : 0);
    const candidateScore =
      (isPickableProjectMember(project) ? 2 : 0) + (project.repositoryIdentity !== null ? 1 : 0);
    if (candidateScore > existingScore) {
      byPath.set(normalizedPath, project);
    }
  }
  return byPath;
}

interface SourceRootSpec {
  readonly sourcePath: string;
  readonly accessIntent: ProjectWorkspaceRoot["accessIntent"];
  readonly defaultBaseRef: string | undefined;
}

function hasCustomRootSettings(req: RequiredSessionRepository): boolean {
  return req.accessIntent !== "write" || (req.defaultBaseRef ?? "HEAD") !== "HEAD";
}

/**
 * Resolves the portable Git repositories required by the current session (single-repo project,
 * saved multi-root workspace, or ad-hoc multi-repo draft). Returns `non-portable` when any
 * required folder lacks a Git repository identity.
 */
export function resolveRequiredSessionRepositories(input: {
  readonly activeProject: EnvironmentProject | null;
  readonly allProjects: readonly EnvironmentProject[];
  readonly selectedProjectIds?: readonly ProjectId[] | null | undefined;
}): SessionRepositoryRequirements | null {
  const { activeProject, allProjects } = input;
  if (activeProject === null || isScratchLikeProject(activeProject)) {
    return null;
  }

  const singleRepoByPath = buildSingleRepoLookupForEnvironment(
    activeProject.environmentId,
    allProjects,
  );
  const activeWorkspaceRootNormalized = normalizeProjectPathForComparison(
    activeProject.workspaceRoot,
  );

  const lookupSourceRepo = (
    sourcePath: string,
  ): {
    readonly identity: RepositoryIdentity;
    readonly sourceProject: EnvironmentProject | null;
  } | null => {
    const normalized = normalizeProjectPathForComparison(sourcePath);
    if (!normalized) return null;
    const matched = singleRepoByPath.get(normalized);
    if (matched?.repositoryIdentity) {
      return { identity: matched.repositoryIdentity, sourceProject: matched };
    }
    if (normalized === activeWorkspaceRootNormalized && activeProject.repositoryIdentity) {
      return {
        identity: activeProject.repositoryIdentity,
        sourceProject: isMultiRootProject(activeProject) ? null : activeProject,
      };
    }
    return null;
  };

  let sourceRoots: SourceRootSpec[] | null = null;

  if (input.selectedProjectIds && input.selectedProjectIds.length >= 2) {
    const byId = new Map<ProjectId, EnvironmentProject>();
    for (const project of allProjects) {
      if (
        project.environmentId === activeProject.environmentId &&
        isPickableProjectMember(project) &&
        !isScratchLikeProject(project)
      ) {
        byId.set(project.id, project);
      }
    }
    const orderedSelected = input.selectedProjectIds.flatMap((id) => {
      const found = byId.get(id);
      return found ? [found] : [];
    });
    if (orderedSelected.length !== input.selectedProjectIds.length) {
      return { kind: "non-portable" };
    }
    const flattened = buildRootsFromSelectedProjects(orderedSelected);
    if (flattened === null) return { kind: "non-portable" };
    sourceRoots = flattened.roots.map((root) => ({
      sourcePath: root.sourcePath,
      accessIntent: root.accessIntent,
      defaultBaseRef: root.defaultBaseRef,
    }));
  }

  if (sourceRoots === null && isMultiRootProject(activeProject)) {
    sourceRoots = activeProject
      .workspaceConfig!.roots.filter((root) => root.defaultSelected !== false)
      .map((root) => ({
        sourcePath: root.sourcePath,
        accessIntent: root.accessIntent,
        defaultBaseRef: root.defaultBaseRef,
      }));
  }

  if (sourceRoots === null) {
    const singleRoot =
      activeProject.workspaceConfig?.roots.length === 1
        ? activeProject.workspaceConfig.roots[0]
        : undefined;
    if (activeProject.repositoryIdentity) {
      return {
        kind: "portable",
        repositories: [
          {
            repositoryKey: repositoryGroupingKeyOf(activeProject.repositoryIdentity),
            sourceProject: activeProject,
            accessIntent: singleRoot?.accessIntent ?? "write",
            defaultBaseRef: singleRoot?.defaultBaseRef,
          },
        ],
      };
    }
    sourceRoots = [
      {
        sourcePath: singleRoot?.sourcePath ?? activeProject.workspaceRoot,
        accessIntent: singleRoot?.accessIntent ?? "write",
        defaultBaseRef: singleRoot?.defaultBaseRef,
      },
    ];
  }

  const indexByKey = new Map<string, number>();
  const repositories: RequiredSessionRepository[] = [];
  for (const root of sourceRoots) {
    const resolved = lookupSourceRepo(root.sourcePath);
    if (resolved === null) {
      return { kind: "non-portable" };
    }
    const repositoryKey = repositoryGroupingKeyOf(resolved.identity);
    const existingIndex = indexByKey.get(repositoryKey);
    if (existingIndex !== undefined) {
      const existing = repositories[existingIndex]!;
      if (root.accessIntent === "read_only" && existing.accessIntent !== "read_only") {
        repositories[existingIndex] = { ...existing, accessIntent: "read_only" };
      }
      continue;
    }
    indexByKey.set(repositoryKey, repositories.length);
    repositories.push({
      repositoryKey,
      sourceProject: resolved.sourceProject,
      accessIntent: root.accessIntent,
      defaultBaseRef: root.defaultBaseRef,
    });
  }

  if (repositories.length === 0) return { kind: "non-portable" };
  return { kind: "portable", repositories };
}

/**
 * Matches `targetEnvironmentId` against `required` repos, reusing an existing single/multi-repo
 * project or composing via tagrepo (`allowCustomRootCompose` opts in for non-default roots).
 */
export function resolveTargetEnvironmentSessionMatch<TProject extends EnvironmentProject>(input: {
  readonly required: readonly RequiredSessionRepository[];
  readonly targetEnvironmentId: EnvironmentId;
  readonly allProjects: readonly TProject[];
  readonly sameFolder?: boolean;
  readonly supportsMultiRepositoryWorkspaces?: boolean;
  readonly canCreateWorkspace?: boolean;
  readonly includeSetupScripts?: boolean;
  readonly allowCustomRootCompose?: boolean;
}): ResolvedDraftProjectSelection<TProject> | null {
  if (input.required.length === 0) return null;

  const targetEnvProjects: TProject[] = [];
  const targetSingleRepoProjects: TProject[] = [];
  for (const project of input.allProjects) {
    if (
      project.environmentId !== input.targetEnvironmentId ||
      !isPickableProjectMember(project) ||
      isScratchLikeProject(project)
    ) {
      continue;
    }
    targetEnvProjects.push(project);
    if (!isMultiRootProject(project)) {
      targetSingleRepoProjects.push(project);
    }
  }

  const matchedPairs: Array<{
    readonly project: TProject;
    readonly req: RequiredSessionRepository;
  }> = [];
  const seenProjectIds = new Set<ProjectId>();
  for (const req of input.required) {
    const candidates = targetSingleRepoProjects.filter(
      (project) =>
        project.repositoryIdentity != null &&
        repositoryGroupingKeyOf(project.repositoryIdentity) === req.repositoryKey,
    );
    if (candidates.length === 0) return null;

    const picked =
      (input.sameFolder && req.sourceProject !== null
        ? findSameRepositoryFolderProject(req.sourceProject, candidates)
        : undefined) ??
      candidates.find(isRepositoryRootProject) ??
      candidates[0]!;

    if (!seenProjectIds.has(picked.id)) {
      seenProjectIds.add(picked.id);
      matchedPairs.push({ project: picked, req });
    }
  }

  if (matchedPairs.length === 0) return null;
  const matchedProjects = matchedPairs.map((pair) => pair.project);
  if (matchedProjects.length === 1) {
    return resolveDraftProjectSelection(matchedProjects, targetEnvProjects);
  }

  if (input.supportsMultiRepositoryWorkspaces === false) {
    return null;
  }

  const hasCustomSettings = matchedPairs.some((pair) => hasCustomRootSettings(pair.req));
  if (!hasCustomSettings) {
    const resolved = resolveDraftProjectSelection(
      matchedProjects,
      targetEnvProjects,
      input.includeSetupScripts !== undefined
        ? { includeSetupScripts: input.includeSetupScripts }
        : undefined,
    );
    if (resolved === null) return null;
    if (resolved.kind === "adhoc-group" && input.canCreateWorkspace === false) {
      return null;
    }
    return resolved;
  }

  const baseFlattened = buildRootsFromSelectedProjects(
    matchedProjects,
    input.includeSetupScripts !== undefined
      ? { includeSetupScripts: input.includeSetupScripts }
      : undefined,
  );
  if (baseFlattened === null) return null;

  const reqByPath = new Map(
    matchedPairs.map((pair) => [
      normalizeProjectPathForComparison(pair.project.workspaceRoot),
      pair.req,
    ]),
  );
  const customFlattened = {
    roots: baseFlattened.roots.map((root) => {
      const req = reqByPath.get(normalizeProjectPathForComparison(root.sourcePath));
      if (!req) return root;
      const { defaultBaseRef: _ignored, ...rest } = root;
      return {
        ...rest,
        accessIntent: req.accessIntent,
        ...(req.defaultBaseRef ? { defaultBaseRef: req.defaultBaseRef } : {}),
      };
    }),
  };

  const primaryProject = matchedProjects[0]!;
  const existingGroup = findMatchingGroupProject(
    targetEnvProjects,
    primaryProject.environmentId,
    customFlattened,
  );
  if (existingGroup) {
    return {
      kind: "existing-group",
      project: existingGroup,
      projectRef: {
        environmentId: existingGroup.environmentId,
        projectId: existingGroup.id,
      },
    };
  }

  if (input.canCreateWorkspace === false || input.allowCustomRootCompose !== true) {
    return null;
  }

  return {
    kind: "adhoc-group",
    primaryProject,
    primaryProjectRef: {
      environmentId: primaryProject.environmentId,
      projectId: primaryProject.id,
    },
    selectedProjectIds: matchedProjects.map((project) => project.id),
    flattened: customFlattened,
    title: deriveAutoGroupTitle(customFlattened.roots),
    logicalProjectKey: deriveAdhocGroupLogicalKey(
      primaryProject.environmentId,
      customFlattened.roots,
    ),
  };
}
