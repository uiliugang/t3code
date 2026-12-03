import { useUiTranslation } from "../../../lib/useUiTranslation";

import { useEffect, useState } from "react";
import { useNavigation, useNavigationState } from "@react-navigation/native";
import { BackHandler, Keyboard, View } from "react-native";

import { AppBar } from "../../../components/ui/AppBar";
import type { AppBarMenu } from "../../../components/ui/AppBar.types";
import { AppText } from "../../../components/ui/AppText";
import { useHardwareKeyboardCommand } from "../../keyboard/hardwareKeyboardCommands";
import { HomeListFilterMenus } from "../../home/HomeListFilterMenus";
import { homeListScopeMenuItems } from "../../home/home-list-filter-menu";
import { WorkspaceBrandTitle } from "./WorkspaceBrandTitle";
import { WorkspaceConnectionTitle } from "../../home/WorkspaceConnectionTitle";
import { useWorkspaceTabControls, useWorkspaceTabsSelector } from "./WorkspaceTabsContext";
import {
  workspaceListFilterIcon,
  type WorkspaceListHeaderProps,
} from "./WorkspaceListHeader.types";

export function WorkspaceListHeader(props: WorkspaceListHeaderProps) {
  const t = useUiTranslation();

  const navigation = useNavigation();
  const workspace = useWorkspaceTabControls();
  const threadsSelected = useWorkspaceTabsSelector((state) => state.selectedTab === "threads");
  const isTabActive = workspace?.isTabActive;
  const homeFocused = useNavigationState((state) => state.routes[state.index]?.name === "Home");
  const listFocused = homeFocused && (workspace === null || threadsSelected === true);
  const { search, sidebar, selection, homeActions } = props;
  const onSearchQueryChange = search.onChangeText;
  const [searchOpen, setSearchOpen] = useState(false);
  const searching = searchOpen || search.value.length > 0;
  const openSearch = () => {
    sidebar?.onRequestVisibility();
    setSearchOpen(true);
    return true;
  };
  useHardwareKeyboardCommand("focusSearch", openSearch);

  const closeSearch = () => {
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

  const isHomeHeader = selection !== undefined && homeActions !== undefined;
  const title = isHomeHeader ? t("Threads") : "T3 Code";
  const environmentLabel = selection?.environments.find(
    (environment) => environment.environmentId === selection.selectedEnvironmentId,
  )?.label;
  const projectLabel = selection?.projects.find(
    (project) => project.key === selection.selectedProjectKey,
  )?.label;
  const scope =
    [environmentLabel, projectLabel].filter(Boolean).join(" · ") || t("All environments");
  const menu: AppBarMenu | undefined = isHomeHeader
    ? {
        title: t("Thread list options"),
        icon: workspaceListFilterIcon(environmentLabel !== undefined || projectLabel !== undefined),
        items: [...homeListScopeMenuItems(selection, props.onOpenEnvironments, t), ...homeActions],
      }
    : props.filter && props.filter.items.length > 0
      ? {
          title: t("Filter threads"),
          icon: workspaceListFilterIcon(props.filter.customized),
          items: props.filter.items,
        }
      : undefined;

  return (
    <AppBar
      title={title}
      titleContent={
        isHomeHeader ? (
          <WorkspaceConnectionTitle
            grow
            keepBrand
            brand={
              <View className="min-w-0 shrink flex-row items-baseline gap-2">
                <AppText
                  accessibilityRole="header"
                  textRole="headline"
                  numberOfLines={1}
                  className="font-t3-semibold text-header-foreground"
                >
                  {title}
                </AppText>
                <AppText
                  textRole="footnote"
                  numberOfLines={1}
                  className="shrink text-foreground-muted"
                >
                  {scope}
                </AppText>
              </View>
            }
          />
        ) : selection ? (
          <WorkspaceConnectionTitle
            grow
            keepBrand
            onPress={props.onOpenEnvironments}
            brand={
              <HomeListFilterMenus {...selection} onOpenEnvironments={props.onOpenEnvironments} />
            }
          />
        ) : (
          <WorkspaceBrandTitle
            accessibilityLabel={props.accessibilityLabel}
            onOpenEnvironments={props.onOpenEnvironments}
          />
        )
      }
      search={{
        value: search.value,
        onChangeText: onSearchQueryChange,
        placeholder: search.placeholder,
        accessibilityLabel: search.accessibilityLabel,
        active: searching,
        onOpen: openSearch,
        onClose: closeSearch,
      }}
      menus={menu ? [menu] : undefined}
    />
  );
}
