import { useGT } from "gt-react-native";

import { AndroidAnchoredMenu } from "../../../components/ui/AndroidAnchoredMenu.android";
import {
  AndroidFilterBar,
  AndroidFilterButton,
} from "../../../components/ui/AndroidFilterBar.android";
import type { AppSymbolName } from "../../../components/ui/AppSymbol";
import type { AppBarMenuItem } from "../../../components/ui/AppBar.types";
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
  const controls = (compact: boolean) => (
    <AndroidFilterBar>
      <ScopeMenuButton
        group={environments}
        label={environmentLabel}
        active={selectedIds !== null}
        icon={compact ? "desktopcomputer" : undefined}
      />
      <ScopeMenuButton
        group={projects}
        label={projectLabel}
        active={selectedProjectKey !== null}
        icon={compact ? "folder" : undefined}
      />
    </AndroidFilterBar>
  );
  return { titleContent: controls(false), searchTrailing: controls(true) };
}

function ScopeMenuButton(props: {
  readonly group: { readonly title: string; readonly items: readonly AppBarMenuItem[] };
  readonly label: string;
  readonly active: boolean;
  readonly icon?: AppSymbolName;
}) {
  return (
    <AndroidAnchoredMenu
      className="min-w-0 max-w-full shrink"
      title={props.group.title}
      actions={menuActionsFromAppBarItems(props.group.items)}
      onPressAction={({ nativeEvent }) =>
        findAppBarMenuItem(props.group.items, nativeEvent.event)?.onPress()
      }
    >
      {(open) => (
        <AndroidFilterButton
          label={props.label}
          accessibilityLabel={props.group.title}
          accessibilityValue={props.label}
          active={props.active}
          icon={props.icon}
          onPress={open}
        />
      )}
    </AndroidAnchoredMenu>
  );
}
