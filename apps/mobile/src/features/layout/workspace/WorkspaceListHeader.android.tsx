import { useUiTranslation } from "../../../lib/useUiTranslation";

import { useEffect, useState } from "react";
import { useNavigation, useNavigationState } from "@react-navigation/native";
import { BackHandler, Keyboard } from "react-native";

import { AppBar } from "../../../components/ui/AppBar";
import type { AppBarMenu } from "../../../components/ui/AppBar.types";
import { AppText } from "../../../components/ui/AppText";
import { useHardwareKeyboardCommand } from "../../keyboard/hardwareKeyboardCommands";
import { AndroidHomeListFilters } from "../../home/AndroidHomeListFilters.android";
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

  const title = selection ? t("Threads") : "T3 Code";
  const menu: AppBarMenu | undefined =
    props.filter && props.filter.items.length > 0
      ? {
          title: t("Filter threads"),
          icon: workspaceListFilterIcon(props.filter.customized),
          items: props.filter.items,
        }
      : undefined;

  return (
    <>
      <AppBar
        title={title}
        titleContent={
          selection ? (
            <WorkspaceConnectionTitle
              grow
              keepBrand
              brand={
                <AppText
                  accessibilityRole="header"
                  textRole="headline"
                  numberOfLines={1}
                  className="min-w-0 shrink font-t3-semibold text-header-foreground"
                >
                  {title}
                </AppText>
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
      {selection ? (
        <AndroidHomeListFilters
          {...selection}
          moreActions={[
            {
              id: "manage-environments",
              title: t("Manage environments"),
              icon: "desktopcomputer",
              onPress: props.onOpenEnvironments,
            },
            ...(homeActions ?? []),
          ]}
        />
      ) : null}
    </>
  );
}
