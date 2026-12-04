import { resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { useGT } from "gt-react-native";

import type { AppBarMenu } from "../../../components/ui/AppBar.types";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../../components/EnvironmentMachineSymbol";
import { useSettingsEnvironmentFilter } from "../settings-environment-filter";

export function useSettingsScopeOptions() {
  const gt = useGT();
  const {
    availableTargets,
    selectedConfiguredTargets,
    selectedTargets,
    selectedIds,
    selectAll,
    toggleEnvironment,
    projectGroups,
    selectableProjectGroups,
    selectedProjectKey,
    selectProject,
  } = useSettingsEnvironmentFilter();
  const environments = {
    id: "environments",
    title: gt`Environments`,
    inline: true,
    compactSection: true,
    items: [
      {
        id: "all",
        title: gt`All connected environments`,
        icon: "server.rack",
        selected: selectedIds === null,
        onPress: selectAll,
      },
      ...availableTargets.map((entry) => ({
        id: `environment:${entry.environmentId}`,
        title: entry.label,
        icon: ENVIRONMENT_MACHINE_SYMBOLS[resolveEnvironmentMachineKind(entry.serverConfig)],
        subtitle: entry.displayUrl ?? undefined,
        selected: selectedIds === null || selectedIds.has(entry.environmentId),
        onPress: () => toggleEnvironment(entry.environmentId),
      })),
    ],
  };
  const projects = {
    id: "projects",
    title: gt`Projects`,
    inline: true,
    compactSection: true,
    items: [
      {
        id: "project:all",
        title: gt`All projects`,
        icon: "folder",
        selected: selectedProjectKey === null,
        onPress: () => selectProject(null),
      },
      ...selectableProjectGroups.map((group) => ({
        id: `project:${group.key}`,
        title: group.label,
        icon: group.archived ? "archivebox" : "folder",
        subtitle: group.archived ? gt`Archived` : undefined,
        selected: selectedProjectKey === group.key,
        onPress: () => selectProject(group.key),
      })),
    ],
  };
  return {
    environments,
    projects,
    selectedConfiguredTargets,
    selectedTargets,
    selectedIds,
    projectGroups,
    selectedProjectKey,
  };
}

/** The settings scope filter, as an `AppBar` menu. */
export function useSettingsEnvironmentMenu(): AppBarMenu {
  const gt = useGT();
  const { environments, projects, selectedIds, selectedProjectKey } = useSettingsScopeOptions();
  return {
    title: gt`Settings scope`,
    icon:
      selectedIds === null && selectedProjectKey === null
        ? "line.3.horizontal.decrease"
        : "line.3.horizontal.decrease.circle.fill",
    items: [environments, projects],
  };
}
