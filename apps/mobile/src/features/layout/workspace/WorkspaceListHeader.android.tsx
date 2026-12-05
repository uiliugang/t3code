import { useUiTranslation } from "../../../lib/useUiTranslation";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { useNavigation, useNavigationState } from "@react-navigation/native";
import { BackHandler, Keyboard, type TextInputInstance } from "react-native";

import { AppBar } from "../../../components/ui/AppBar";
import type { AppBarMenu } from "../../../components/ui/AppBar.types";
import { AndroidHeaderMenuButton } from "../../../components/ui/AndroidScreenHeader.android";
import { useHardwareKeyboardCommand } from "../../keyboard/hardwareKeyboardCommands";
import { AndroidHomeListFilters } from "../../home/AndroidHomeListFilters.android";
import { WorkspaceBrandTitle } from "./WorkspaceBrandTitle";
import { WorkspaceConnectionTitle } from "../../home/WorkspaceConnectionTitle";
import { useWorkspaceTabControls, useWorkspaceTabsSelector } from "./WorkspaceTabsContext";
import { useThreadSearchHistory } from "../../home/useThreadSearchHistory";
import {
  workspaceListFilterIcon,
  type WorkspaceListHeaderProps,
} from "./WorkspaceListHeader.types";

export function WorkspaceListHeader(props: WorkspaceListHeaderProps) {
  const t = useUiTranslation();
  const gt = useGT();

  const navigation = useNavigation();
  const workspace = useWorkspaceTabControls();
  const threadsSelected = useWorkspaceTabsSelector((state) => state.selectedTab === "threads");
  const isTabActive = workspace?.isTabActive;
  const homeFocused = useNavigationState((state) => state.routes[state.index]?.name === "Home");
  const listFocused = homeFocused && (workspace === null || threadsSelected === true);
  const { search, sidebar, selection, homeActions } = props;
  const onSearchQueryChange = search.onChangeText;
  const searchInputRef = useRef<TextInputInstance>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchHistory = useThreadSearchHistory(
    (query) => {
      setSearchOpen(true);
      onSearchQueryChange(query);
      searchInputRef.current?.focus();
    },
    () => onSearchQueryChange(""),
  );
  const searching = searchOpen || search.value.length > 0;
  const openSearch = () => {
    sidebar?.onRequestVisibility();
    setSearchOpen(true);
    return true;
  };
  useHardwareKeyboardCommand("focusSearch", openSearch);

  const closeSearch = () => {
    searchHistory.remember(search.value);
    onSearchQueryChange("");
    setSearchOpen(false);
    Keyboard.dismiss();
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to BackHandler while searching to close search on Android back
  useEffect(() => {
    if (!searching || !listFocused) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      // Frozen Home screens can keep effects alive after a detail route opens.
      const state = navigation.getState();
      if (
        !state ||
        state.routes[state.index]?.name !== "Home" ||
        isTabActive?.("threads") === false
      )
        return false;
      if (Keyboard.isVisible()) Keyboard.dismiss();
      else closeSearch();
      return true;
    });
    return () => subscription.remove();
  }, [closeSearch, searching, listFocused, navigation, isTabActive]);

  const title = selection ? t("Threads") : "T3 Code";
  const menu: AppBarMenu | undefined =
    props.filter && (props.filter.items.length > 0 || searchHistory.menu)
      ? {
          title: t("Filter threads"),
          icon: workspaceListFilterIcon(props.filter.customized),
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
      : undefined;

  const more = selection ? (
    <AndroidHeaderMenuButton
      menu={{
        title: gt`More actions`,
        icon: "ellipsis",
        items: [
          {
            id: "manage-environments",
            title: t("Manage environments"),
            icon: "desktopcomputer",
            onPress: props.onOpenEnvironments,
          },
          ...(homeActions ?? []),
          ...(props.onOpenSettings
            ? [
                {
                  id: "settings",
                  title: gt`Settings`,
                  icon: "gearshape" as const,
                  onPress: props.onOpenSettings,
                },
              ]
            : []),
          // The fork's callers pass no filter menu, so the overflow is where recent searches live.
          ...(!props.filter && searchHistory.menu
            ? [
                {
                  id: "search-history",
                  title: searchHistory.menu.title,
                  icon:
                    typeof searchHistory.menu.icon === "string"
                      ? searchHistory.menu.icon
                      : searchHistory.menu.icon.ios,
                  items: searchHistory.menu.items,
                },
              ]
            : []),
        ],
      }}
    />
  ) : null;
  const filters = selection ? (
    <AndroidHomeListFilters
      {...selection}
      compact={searching}
      pill={!sidebar}
      trailing={sidebar || searching ? more : undefined}
    />
  ) : null;

  return (
    <AppBar
      title={title}
      titleContent={
        filters ? (
          <WorkspaceConnectionTitle grow keepBrand brand={filters} />
        ) : (
          <WorkspaceBrandTitle
            accessibilityLabel={props.accessibilityLabel}
            onOpenEnvironments={props.onOpenEnvironments}
          />
        )
      }
      trailing={sidebar ? undefined : more}
      search={{
        inputRef: searchInputRef,
        value: search.value,
        onChangeText: onSearchQueryChange,
        placeholder: search.placeholder,
        accessibilityLabel: search.accessibilityLabel,
        active: searching,
        onOpen: openSearch,
        onClose: closeSearch,
        trailing: filters,
        onSubmit: () => searchHistory.remember(search.value),
        onClear: () => searchHistory.remember(search.value),
      }}
      menus={menu ? [menu] : undefined}
    />
  );
}
