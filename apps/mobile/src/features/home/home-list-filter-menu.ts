import { canCreateProjectInEnvironment } from "@t3tools/client-runtime/operations/projects";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";

import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import type { WorkspaceEnvironment } from "../../state/workspaceModel";

export interface HomeListFilterMenuEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export function homeListFilterEnvironments(environments: ReadonlyArray<WorkspaceEnvironment>) {
  return Arr.sort(
    environments
      .filter((environment) => environment.isEnabled)
      .map((environment) => ({
        environmentId: environment.environmentId,
        label: environment.environmentLabel,
        connectionState: environment.connectionState,
      })),
    Order.mapInput(Order.String, (environment: { readonly label: string }) => environment.label),
  );
}

export interface HomeListFilterMenuProject {
  readonly key: string;
  readonly label: string;
}

/** The home thread list's environment and project scope. */
export interface HomeListSelection {
  readonly environments: ReadonlyArray<HomeListFilterMenuEnvironment>;
  readonly projects: ReadonlyArray<HomeListFilterMenuProject>;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedProjectKey: string | null;
  readonly onEnvironmentChange: (environmentId: EnvironmentId | null) => void;
  readonly onProjectChange: (projectKey: string | null) => void;
}

export function homeListScopeMenuItems(
  selection: HomeListSelection,
  onOpenEnvironments: () => void,
  t: (label: string) => string,
) {
  return [
    {
      id: "environment",
      title: t("Environment"),
      icon: "desktopcomputer",
      items: [
        {
          id: "all-environments",
          title: t("All environments"),
          selected: selection.selectedEnvironmentId === null,
          onPress: () => selection.onEnvironmentChange(null),
        },
        ...selection.environments.map((environment) => ({
          id: `environment:${environment.environmentId}`,
          title: environment.label,
          selected: environment.environmentId === selection.selectedEnvironmentId,
          onPress: () => selection.onEnvironmentChange(environment.environmentId),
        })),
        {
          id: "manage-environments",
          title: t("Manage environments"),
          onPress: onOpenEnvironments,
        },
      ],
    },
    {
      id: "project",
      title: t("Project"),
      icon: "folder",
      items: [
        {
          id: "all-projects",
          title: t("All projects"),
          selected: selection.selectedProjectKey === null,
          onPress: () => selection.onProjectChange(null),
        },
        ...selection.projects.map((project) => ({
          id: `project:${project.key}`,
          title: project.label,
          selected: project.key === selection.selectedProjectKey,
          onPress: () => selection.onProjectChange(project.key),
        })),
      ],
    },
  ] as const satisfies ReadonlyArray<AppBarMenuItem>;
}

export function homeAddProjectTarget(
  environments: ReturnType<typeof homeListFilterEnvironments>,
  permittedEnvironments: ReadonlySet<EnvironmentId>,
  selectedEnvironmentId: EnvironmentId | null,
): EnvironmentId | null {
  return (
    environments.find(
      ({ environmentId, connectionState }) =>
        (selectedEnvironmentId === null || selectedEnvironmentId === environmentId) &&
        canCreateProjectInEnvironment(connectionState) &&
        permittedEnvironments.has(environmentId),
    )?.environmentId ?? null
  );
}
