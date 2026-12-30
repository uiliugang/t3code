import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import {
  groupProjectsByEnvironment,
  isMultiRepoSession,
  resolveRequiredSessionRepositories,
  resolveTargetEnvironmentSessionMatch,
} from "@t3tools/client-runtime/state/session-machine-targets";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ProjectId,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import {
  selectGroupProjectPerEnvironment,
  selectProjectGroupingSettings,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { useProjects } from "../state/entities";
import {
  type EnvironmentPresentation,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { useEnvironmentsWithScope } from "../state/session";
import { useClientSettings } from "./useSettings";

export function selectLogicalProjectEnvironments(input: {
  readonly activeProject: EnvironmentProject | null;
  readonly scratchDraft: boolean;
  readonly unsentChat?: boolean;
  readonly selectedProjectIds?: readonly ProjectId[] | null | undefined;
  readonly environments: readonly EnvironmentPresentation[];
  readonly allProjects: readonly EnvironmentProject[];
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly projectGroupingSettings: ProjectGroupingSettings;
  readonly canCreateWorkspace: ReadonlySet<EnvironmentId>;
}): readonly EnvironmentOption[] {
  const {
    activeProject,
    scratchDraft,
    unsentChat = false,
    selectedProjectIds,
    environments,
    allProjects,
    primaryEnvironmentId,
    projectGroupingSettings,
    canCreateWorkspace,
  } = input;

  if (!activeProject) return [];
  const environmentById = new Map(
    environments.map((environment) => [environment.environmentId, environment]),
  );
  const envs: EnvironmentOption[] = [];
  const seenEnvironmentIds = new Set<EnvironmentId>();
  const pushEnvironment = (
    environmentId: EnvironmentId,
    projectId: ProjectId | null,
    matchedSelectedProjectIds?: readonly ProjectId[],
  ) => {
    if (seenEnvironmentIds.has(environmentId)) return;
    seenEnvironmentIds.add(environmentId);
    const environment = environmentById.get(environmentId) ?? null;
    envs.push({
      environmentId,
      projectId,
      ...(matchedSelectedProjectIds !== undefined
        ? { selectedProjectIds: matchedSelectedProjectIds }
        : {}),
      label: environment?.label ?? environmentId,
      isPrimary: environmentId === primaryEnvironmentId,
      pinned: environment?.pinned === true,
      machine: resolveEnvironmentMachineKind(environment?.serverConfig ?? null),
    });
  };
  if (scratchDraft) {
    for (const environment of environments) {
      const scratchRoot = availableScratchWorkspaceRoot(
        environment.connection.phase,
        environment.serverConfig,
      );
      if (scratchRoot === null && environment.environmentId !== activeProject.environmentId)
        continue;
      const scratchProject =
        environment.environmentId === activeProject.environmentId
          ? activeProject
          : allProjects.find(
              (p) =>
                p.environmentId === environment.environmentId && isScratchProject(p, scratchRoot),
            );
      pushEnvironment(environment.environmentId, scratchProject?.id ?? null);
    }
  } else {
    const multiRepo = isMultiRepoSession(activeProject, selectedProjectIds);
    if (multiRepo) {
      pushEnvironment(
        activeProject.environmentId,
        activeProject.id,
        selectedProjectIds && selectedProjectIds.length >= 2 ? selectedProjectIds : undefined,
      );
      const projectsByEnv = groupProjectsByEnvironment(allProjects);
      const required = resolveRequiredSessionRepositories({
        activeProject,
        allProjects: projectsByEnv.get(activeProject.environmentId) ?? [],
        selectedProjectIds,
      });
      if (required?.kind === "portable") {
        for (const environment of environments) {
          if (seenEnvironmentIds.has(environment.environmentId)) continue;
          const match = resolveTargetEnvironmentSessionMatch({
            required: required.repositories,
            targetEnvironmentId: environment.environmentId,
            allProjects: projectsByEnv.get(environment.environmentId) ?? [],
            sameFolder: unsentChat,
            supportsMultiRepositoryWorkspaces:
              environment.serverConfig?.environment.capabilities.multiRepositoryWorkspaces === true,
            canCreateWorkspace: canCreateWorkspace.has(environment.environmentId),
          });
          if (match === null) continue;
          if (match.kind === "adhoc-group") {
            pushEnvironment(
              environment.environmentId,
              match.primaryProject.id,
              match.selectedProjectIds,
            );
          } else {
            pushEnvironment(environment.environmentId, match.project.id);
          }
        }
      }
    } else {
      for (const project of selectGroupProjectPerEnvironment(
        activeProject,
        allProjects,
        projectGroupingSettings,
        { sameFolder: unsentChat },
      )) {
        pushEnvironment(project.environmentId, project.id);
      }
    }
  }
  envs.sort((a, b) => {
    const aPinned = a.pinned === true;
    const bPinned = b.pinned === true;
    if (aPinned !== bPinned) return aPinned ? -1 : 1;
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    return a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId);
  });
  return envs;
}

export function useLogicalProjectEnvironments(
  activeProject: EnvironmentProject | null,
  scratchDraft: boolean,
  /** An unsent chat can move machine, so each machine offers the chat's own folder of the repository. */
  unsentChat = false,
  selectedProjectIds?: readonly ProjectId[] | null,
): readonly EnvironmentOption[] {
  const { environments } = useEnvironments();
  const canCreateWorkspace = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const allProjects = useProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);

  return selectLogicalProjectEnvironments({
    activeProject,
    scratchDraft,
    unsentChat,
    selectedProjectIds,
    environments,
    allProjects,
    primaryEnvironmentId,
    projectGroupingSettings,
    canCreateWorkspace,
  });
}
