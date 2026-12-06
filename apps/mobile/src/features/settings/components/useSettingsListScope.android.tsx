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
  const { environments, selectedConfiguredTargets, selectedTargets, selectedIds } =
    useSettingsScopeOptions();
  const selectedEnvironment =
    selectedTargets[0] ?? (selectedIds?.size === 1 ? selectedConfiguredTargets[0] : undefined);
  const environmentAccessibilityValue =
    selectedIds === null
      ? gt`All environments`
      : selectedTargets.length > 1
        ? t("{count} selected", { count: selectedTargets.length })
        : (selectedEnvironment?.label ??
          (selectedIds.size === 0 ? t("No environment selected") : t("No environments available")));
  const environmentLabel = selectedIds === null ? gt`Environment` : environmentAccessibilityValue;
  const environmentActions = menuActionsFromAppBarItems(environments.items);
  const controls = (compact: boolean) => (
    <AndroidScopeFilters
      compact={compact}
      pill
      environment={{
        title: environments.title,
        label: environmentLabel,
        accessibilityValue: environmentAccessibilityValue,
        active: selectedIds !== null,
        actions: environmentActions,
      }}
      onSelect={(id) => findAppBarMenuItem(environments.items, id)?.onPress()}
    />
  );
  return { titleContent: controls(false), searchTrailing: controls(true) };
}
