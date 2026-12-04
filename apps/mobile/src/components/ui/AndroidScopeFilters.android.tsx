import { useWindowDimensions } from "react-native";

import { AndroidAnchoredMenu } from "./AndroidAnchoredMenu.android";
import { AndroidFilterBar, AndroidFilterButton } from "./AndroidFilterBar.android";
import type { AppSymbolName } from "./AppSymbol";
import type { MenuProps } from "./Menu.types";

export interface AndroidScopeFilter {
  readonly title: string;
  readonly label: string;
  readonly displayLabel?: string;
  readonly active: boolean;
  readonly actions: MenuProps["actions"];
}

export function AndroidScopeFilters(props: {
  readonly environment: AndroidScopeFilter;
  readonly project?: AndroidScopeFilter;
  readonly onSelect: (id: string) => void;
  readonly compact?: boolean;
  readonly pill?: boolean;
}) {
  const { width, fontScale } = useWindowDimensions();
  const compact = props.compact || width < 380 || fontScale >= 1.5;
  return (
    <AndroidFilterBar>
      <ScopeFilterMenu
        filter={props.environment}
        icon={compact ? "desktopcomputer" : undefined}
        pill={props.pill}
        onSelect={props.onSelect}
      />
      {props.project ? (
        <ScopeFilterMenu
          filter={props.project}
          icon={compact ? "folder" : undefined}
          pill={props.pill}
          onSelect={props.onSelect}
        />
      ) : null}
    </AndroidFilterBar>
  );
}

function ScopeFilterMenu(props: {
  readonly filter: AndroidScopeFilter;
  readonly onSelect: (id: string) => void;
  readonly icon?: AppSymbolName;
  readonly pill?: boolean;
}) {
  const { filter } = props;
  return (
    <AndroidAnchoredMenu
      className="min-w-0 max-w-full shrink"
      title={filter.title}
      actions={filter.actions}
      onPressAction={({ nativeEvent }) => props.onSelect(nativeEvent.event)}
    >
      {(open) => (
        <AndroidFilterButton
          label={filter.displayLabel ?? filter.label}
          accessibilityLabel={filter.title}
          accessibilityValue={filter.label}
          active={filter.active}
          icon={props.icon}
          pill={props.pill}
          onPress={open}
        />
      )}
    </AndroidAnchoredMenu>
  );
}
