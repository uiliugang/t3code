import { canCreateProjectInEnvironment } from "@t3tools/client-runtime/operations/projects";
import {
  groupProjectsByEnvironment,
  isMultiRepoSession,
  resolveRequiredSessionRepositories,
  resolveTargetEnvironmentSessionMatch,
} from "@t3tools/client-runtime/state/session-machine-targets";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  AuthSourceControlWriteScope,
  type EnvironmentId,
  type ProjectId,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import { useProjects } from "../state/entities";
import { type EnvironmentPresentation, useEnvironments } from "../state/environments";
import { useEnvironmentsWithScope } from "../state/session";

export type AddProjectTarget = Pick<EnvironmentOption, "environmentId" | "label" | "machine">;

export function selectAddProjectTargets(input: {
  readonly project: EnvironmentProject | null;
  readonly projectEnvironments: readonly Pick<EnvironmentOption, "environmentId">[] | undefined;
  readonly selectedProjectIds?: readonly ProjectId[] | null | undefined;
  readonly environments: readonly EnvironmentPresentation[];
  readonly allProjects: readonly EnvironmentProject[];
  readonly canClone: ReadonlySet<EnvironmentId>;
}): readonly AddProjectTarget[] {
  const { project, projectEnvironments, selectedProjectIds, environments, allProjects, canClone } =
    input;
  if (
    project === null ||
    isMultiRepoSession(project, selectedProjectIds) ||
    !(
      project.repositoryIdentity?.origin?.remoteUrl ?? project.repositoryIdentity?.locator.remoteUrl
    )
  ) {
    return [];
  }
  const projectsByEnv = groupProjectsByEnvironment(allProjects);
  const required = resolveRequiredSessionRepositories({
    activeProject: project,
    allProjects: projectsByEnv.get(project.environmentId) ?? [],
  });
  const hasProject = new Set([
    project.environmentId,
    ...(projectEnvironments ?? []).map((env) => env.environmentId),
  ]);
  return environments
    .filter(
      (environment) =>
        !hasProject.has(environment.environmentId) &&
        !(
          required?.kind === "portable" &&
          resolveTargetEnvironmentSessionMatch({
            required: required.repositories,
            targetEnvironmentId: environment.environmentId,
            allProjects: projectsByEnv.get(environment.environmentId) ?? [],
          }) !== null
        ) &&
        canClone.has(environment.environmentId) &&
        canCreateProjectInEnvironment(environment.connection.phase) &&
        environment.serverConfig !== null,
    )
    .map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      pinned: environment.pinned,
      machine: resolveEnvironmentMachineKind(environment.serverConfig),
    }))
    .toSorted((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId);
    });
}

/**
 * Connected machines that do not have the project yet and can clone it.
 * `projectEnvironments` is the project's current machine list, from
 * `useLogicalProjectEnvironments`. Projects without a git remote or multi-repo
 * sessions get none.
 */
export function useAddProjectTargets(
  project: EnvironmentProject | null,
  projectEnvironments: readonly Pick<EnvironmentOption, "environmentId">[] | undefined,
  selectedProjectIds?: readonly ProjectId[] | null,
): readonly AddProjectTarget[] {
  const { environments } = useEnvironments();
  const allProjects = useProjects();
  const canClone = useEnvironmentsWithScope(environments, AuthSourceControlWriteScope);
  return selectAddProjectTargets({
    project,
    projectEnvironments,
    selectedProjectIds,
    environments,
    allProjects,
    canClone,
  });
}
