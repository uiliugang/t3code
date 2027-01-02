import { useUiTranslation } from "../../../lib/useUiTranslation";
import { useMessages } from "gt-react-native";
import { useRef } from "react";
import type { SearchBarCommands } from "react-native-screens";

import { NativeStackScreenOptions } from "../../../native/StackHeader";
import { ActionableFilterButton } from "../../home/ActionableFilterButton";
import { HomeListFilterMenus } from "../../home/HomeListFilterMenus";
import { useHardwareKeyboardCommand } from "../../keyboard/hardwareKeyboardCommands";
import { getConnectionAwareBrandHeaderOptions } from "./brand-header-options";
import { createWorkspaceListHeaderItems } from "./workspace-list-header-items";
import { useThreadSearchHistory } from "../../home/useThreadSearchHistory";
import {
  workspaceListFilterIcon,
  type WorkspaceListHeaderProps,
} from "./WorkspaceListHeader.types";

export function WorkspaceListHeader(props: WorkspaceListHeaderProps) {
  return props.sidebar ? <SidebarColumnHeader {...props} sidebar={props.sidebar} /> : null;
}

function SidebarColumnHeader(
  props: WorkspaceListHeaderProps & {
    readonly sidebar: NonNullable<WorkspaceListHeaderProps["sidebar"]>;
  },
) {
  const t = useUiTranslation();

  const m = useMessages();
  const { search, sidebar } = props;
  const searchBarRef = useRef<SearchBarCommands>(null);
  const searchHistory = useThreadSearchHistory(
    (query) => {
      searchBarRef.current?.setText(query);
      search.onChangeText(query);
      searchBarRef.current?.focus();
    },
    () => {
      searchBarRef.current?.setText("");
      search.onChangeText("");
    },
  );
  useHardwareKeyboardCommand("focusSearch", () => {
    const focus = () => searchBarRef.current?.focus();
    if (!sidebar.visible) {
      sidebar.onRequestVisibility();
      // Focus once the revealed sidebar has slid in.
      setTimeout(focus, 240);
    } else {
      focus();
    }
    return true;
  });
  const filterMenu =
    props.filter && (props.filter.items.length > 0 || searchHistory.menu)
      ? {
          accessibilityLabel: t("Filter threads"),
          icon: workspaceListFilterIcon(props.filter.customized),
          title: t("Thread list options"),
          items: [
            ...props.filter.items,
            ...(searchHistory.menu
              ? [
                  {
                    id: "search-history",
                    title: searchHistory.menu.title,
                    items: searchHistory.menu.items,
                  },
                ]
              : []),
          ],
        }
      : // The fork's callers pass no filter menu, so recent searches get their own header menu.
        !props.filter && searchHistory.menu
        ? {
            accessibilityLabel: searchHistory.menu.title,
            icon:
              typeof searchHistory.menu.icon === "string"
                ? searchHistory.menu.icon
                : searchHistory.menu.icon.ios,
            title: searchHistory.menu.title,
            items: searchHistory.menu.items,
          }
        : undefined;
  const items = createWorkspaceListHeaderItems({
    ...(filterMenu ? { filter: filterMenu } : {}),
    onOpenSettings: props.onOpenSettings,
    resolve: m,
  });

  return (
    <NativeStackScreenOptions
      optionsVersion={[items, sidebar.width, props.selection]}
      options={{
        ...getConnectionAwareBrandHeaderOptions({
          headerWidth: sidebar.width,
          trailingItemCount: items.length,
          onOpenEnvironments: props.onOpenEnvironments,
          fallbackTitleStyle: { fontSize: 18, fontWeight: "800" },
          resolve: m,
          brand: props.selection ? (
            <HomeListFilterMenus
              {...props.selection}
              onOpenEnvironments={props.onOpenEnvironments}
              trailing={
                props.selection.actionableFilter ? (
                  <ActionableFilterButton {...props.selection.actionableFilter} />
                ) : null
              }
            />
          ) : undefined,
        }),
        headerSearchBarOptions: {
          ref: searchBarRef,
          autoCapitalize: "none",
          hideNavigationBar: false,
          hideWhenScrolling: false,
          obscureBackground: false,
          placeholder: search.placeholder,
          placement: "stacked",
          onCancelButtonPress: () => {
            searchHistory.remember(search.value);
            search.onChangeText("");
          },
          onChangeText: (event) => search.onChangeText(event.nativeEvent.text),
          onSearchButtonPress: () => searchHistory.remember(search.value),
        },
        unstable_headerRightItems: () => items,
      }}
    />
  );
}
