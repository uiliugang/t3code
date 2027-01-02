import { useUiTranslation } from "../../../lib/useUiTranslation";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { useNavigation, useNavigationState } from "@react-navigation/native";
import { BackHandler, Keyboard, Pressable, View, type TextInputInstance } from "react-native";

import { AppBar } from "../../../components/ui/AppBar";
import type { AppBarMenu } from "../../../components/ui/AppBar.types";
import { AppText as Text } from "../../../components/ui/AppText";
import { useHardwareKeyboardCommand } from "../../keyboard/hardwareKeyboardCommands";
import {
  AndroidHomeListFilters,
  HomeFilterTriggerButton,
} from "../../home/AndroidHomeListFilters.android";
import { ActionableFilterButton } from "../../home/ActionableFilterButton";
import { hasCustomizedHomeFilters, HomeFilterSheet } from "../../home/HomeFilterSheet";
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
  const { search, sidebar, selection } = props;
  const onSearchQueryChange = search.onChangeText;
  const searchInputRef = useRef<TextInputInstance>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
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

  const title = "T3 Code";
  const menu: AppBarMenu | undefined =
    props.filter && props.filter.items.length > 0
      ? {
          title: t("Filter threads"),
          icon: workspaceListFilterIcon(props.filter.customized),
          items: props.filter.items,
        }
      : undefined;

  const hasActiveFilters = selection
    ? hasCustomizedHomeFilters({
        selectedProjectCount: selection.selectedProjectKeys.length,
        viewOptions: selection.viewOptions,
      })
    : false;

  // Keep Home header focused on Filter + Search + New thread (Add project / Archive / Settings live in Workbench).
  const headerTrailing = selection ? (
    <View className="flex-row items-center">
      {selection.actionableFilter ? (
        <ActionableFilterButton {...selection.actionableFilter} />
      ) : null}
      <HomeFilterTriggerButton
        active={hasActiveFilters}
        open={filterSheetOpen}
        onPress={() => setFilterSheetOpen(true)}
      />
    </View>
  ) : undefined;
  const headerActions = props.onStartNewTask
    ? [
        {
          accessibilityLabel: gt`New thread`,
          icon: "square.and.pencil" as const,
          onPress: props.onStartNewTask,
        },
      ]
    : undefined;

  const leadingTitle = selection ? (
    <AndroidHomeListFilters
      {...selection}
      onOpenEnvironments={props.onOpenEnvironments}
      onOpenFilterSheet={() => setFilterSheetOpen(true)}
    />
  ) : null;

  const showRecentSearches =
    searching && search.value.trim().length === 0 && searchHistory.queries.length > 0;

  const searchFilterStrip =
    selection || showRecentSearches ? (
      <View className="min-w-0 flex-1 gap-1.5">
        {selection ? (
          <AndroidHomeListFilters
            {...selection}
            compact
            onOpenEnvironments={props.onOpenEnvironments}
            onOpenFilterSheet={() => setFilterSheetOpen(true)}
            searchMessages={props.searchMessages}
            onToggleSearchMessages={props.onToggleSearchMessages}
          />
        ) : null}
        {showRecentSearches ? (
          <View className="gap-1.5 border-t border-border-subtle pt-2 pb-1">
            <View className="flex-row items-center justify-between px-0.5">
              <Text className="text-xs font-t3-medium text-foreground-muted">
                {gt`Recent searches`}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Clear search history`}
                hitSlop={8}
                onPress={searchHistory.clear}
                className="px-1.5 py-0.5 active:opacity-60"
              >
                <Text className="text-xs font-t3-medium text-foreground-muted">{gt`Clear`}</Text>
              </Pressable>
            </View>
            <View className="flex-row flex-wrap gap-1.5">
              {searchHistory.queries.map((query) => (
                <Pressable
                  key={query}
                  accessibilityRole="button"
                  accessibilityLabel={query}
                  onPress={() => {
                    onSearchQueryChange(query);
                    searchInputRef.current?.focus();
                  }}
                  className="min-h-[36px] justify-center rounded-lg bg-subtle px-2.5 py-1 active:opacity-70"
                >
                  <Text numberOfLines={1} className="max-w-44 text-xs text-foreground">
                    {query}
                  </Text>
                </Pressable>
              ))}
            </View>
          </View>
        ) : null}
      </View>
    ) : null;

  return (
    <>
      <AppBar
        title={title}
        titleContent={
          leadingTitle ? (
            <WorkspaceConnectionTitle grow keepBrand brand={leadingTitle} />
          ) : (
            <WorkspaceBrandTitle
              accessibilityLabel={props.accessibilityLabel}
              onOpenEnvironments={props.onOpenEnvironments}
            />
          )
        }
        trailing={headerTrailing}
        actions={headerActions}
        search={{
          inputRef: searchInputRef,
          value: search.value,
          onChangeText: onSearchQueryChange,
          placeholder: search.placeholder,
          accessibilityLabel: search.accessibilityLabel,
          active: searching,
          onOpen: openSearch,
          onClose: closeSearch,
          trailing: searchFilterStrip,
          onSubmit: () => searchHistory.remember(search.value),
          onClear: () => searchHistory.remember(search.value),
        }}
        menus={menu ? [menu] : undefined}
      />
      {selection ? (
        <HomeFilterSheet
          open={filterSheetOpen}
          onClose={() => setFilterSheetOpen(false)}
          projects={selection.projects}
          selectedProjectKeys={selection.selectedProjectKeys}
          hiddenProjectKeys={selection.hiddenProjectKeys}
          onProjectsChange={selection.onProjectsChange}
          viewOptions={selection.viewOptions}
          shelfCounts={props.shelfCounts}
        />
      ) : null}
    </>
  );
}
