import { useGT } from "gt-react-native";

import { AndroidScopeFilters } from "../../../components/ui/AndroidScopeFilters.android";
import {
  findAppBarMenuItem,
  menuActionsFromAppBarItems,
} from "../../../components/ui/menuActionItems";
import { useUiTranslation } from "../../../lib/useUiTranslation";
import { useSettingsScopeOptions } from "./SettingsEnvironmentFilterHeader";

export function useSettingsListScope() {
  const gt = useGT();
  const t = useUiTranslation();
  const {
    environments,
    projects,
    selectedConfiguredTargets,
    selectedTargets,
    selectedIds,
    projectGroups,
    selectedProjectKey,
  } = useSettingsScopeOptions();
  const selectedEnvironment =
    selectedTargets[0] ?? (selectedIds?.size === 1 ? selectedConfiguredTargets[0] : undefined);
  const environmentLabel =
    selectedIds === null
      ? gt`All environments`
      : selectedTargets.length > 1
        ? t("{count} selected", { count: selectedTargets.length })
        : (selectedEnvironment?.label ??
          (selectedIds.size === 0 ? t("No environment selected") : t("No environments available")));
  const projectLabel =
    selectedProjectKey === null
      ? gt`All projects`
      : (projectGroups.find((group) => group.key === selectedProjectKey)?.label ??
        gt`Unavailable project`);
  const environmentActions = menuActionsFromAppBarItems(environments.items);
  const projectActions = menuActionsFromAppBarItems(projects.items);
  const select = (id: string) =>
    (
      findAppBarMenuItem(environments.items, id) ?? findAppBarMenuItem(projects.items, id)
    )?.onPress();
  const controls = (compact: boolean) => (
    <AndroidScopeFilters
      compact={compact}
      pill
      environment={{
        title: environments.title,
        label: environmentLabel,
        active: selectedIds !== null,
        actions: environmentActions,
      }}
      project={{
        title: projects.title,
        label: projectLabel,
        active: selectedProjectKey !== null,
        actions: projectActions,
      }}
      onSelect={select}
    />
  );
  return { titleContent: controls(false), searchTrailing: controls(true) };
}
