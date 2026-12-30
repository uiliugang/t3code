import {
  DEFAULT_SIDEBAR_GROUP_BY,
  DEFAULT_SIDEBAR_TAG_MEMBERSHIP_MODE,
  type SidebarGroupBy,
  type SidebarTagMembershipMode,
} from "@t3tools/contracts/settings";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { cn } from "../../lib/cn";
import { useThreadListShelfPreferences } from "../threads/use-thread-list-shelf-preferences";
import type { HomeListFilterMenuProject, HomeListViewOptions } from "./home-list-filter-menu";

export interface HomeFilterSheetShelfCounts {
  readonly working?: number;
  readonly snoozed?: number;
  readonly settled?: number;
}

export interface HomeFilterSheetProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly projects: ReadonlyArray<HomeListFilterMenuProject>;
  readonly selectedProjectKeys: ReadonlyArray<string>;
  readonly hiddenProjectKeys?: ReadonlyArray<string>;
  readonly onProjectsChange: (projectKeys: ReadonlyArray<string>) => void;
  readonly viewOptions?: HomeListViewOptions;
  readonly shelfCounts?: HomeFilterSheetShelfCounts;
}

export function hasCustomizedHomeFilters(input: {
  readonly selectedProjectCount: number;
  readonly viewOptions?: HomeListViewOptions;
}): boolean {
  const groupBy = input.viewOptions?.groupBy ?? DEFAULT_SIDEBAR_GROUP_BY;
  const membershipMode = input.viewOptions?.membershipMode ?? DEFAULT_SIDEBAR_TAG_MEMBERSHIP_MODE;
  return (
    input.selectedProjectCount > 0 ||
    groupBy !== DEFAULT_SIDEBAR_GROUP_BY ||
    (groupBy !== "none" && membershipMode !== DEFAULT_SIDEBAR_TAG_MEMBERSHIP_MODE)
  );
}

export function HomeFilterSheet(props: HomeFilterSheetProps) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const [query, setQuery] = useState("");
  const shelfPrefs = useThreadListShelfPreferences();

  if (!props.open) return null;

  const groupBy: SidebarGroupBy = props.viewOptions?.groupBy ?? shelfPrefs.sidebarGroupBy;
  const membershipMode: SidebarTagMembershipMode =
    props.viewOptions?.membershipMode ?? shelfPrefs.sidebarTagMembershipMode;
  const onGroupByChange = props.viewOptions?.onGroupByChange ?? shelfPrefs.setSidebarGroupBy;
  const onMembershipModeChange =
    props.viewOptions?.onMembershipModeChange ?? shelfPrefs.setSidebarTagMembershipMode;

  const selectedProjects = new Set(props.selectedProjectKeys);
  const hiddenProjectKeys = props.hiddenProjectKeys ?? [];
  const hasCustomized = hasCustomizedHomeFilters({
    selectedProjectCount: selectedProjects.size,
    viewOptions: {
      groupBy,
      membershipMode,
      onGroupByChange,
      onMembershipModeChange,
    },
  });

  const normalizedQuery = query.trim().toLocaleLowerCase();
  const filteredProjects =
    normalizedQuery.length === 0
      ? props.projects
      : props.projects.filter((project) =>
          project.label.toLocaleLowerCase().includes(normalizedQuery),
        );

  const toggleProject = (key: string) => {
    const nextSelected = new Set(props.selectedProjectKeys);
    if (nextSelected.has(key)) nextSelected.delete(key);
    else nextSelected.add(key);
    props.onProjectsChange([
      ...props.projects.filter((project) => nextSelected.has(project.key)).map((p) => p.key),
      ...hiddenProjectKeys,
    ]);
  };

  const clearProjects = () => {
    props.onProjectsChange([...hiddenProjectKeys]);
  };

  const resetAll = () => {
    clearProjects();
    if (groupBy !== DEFAULT_SIDEBAR_GROUP_BY) {
      onGroupByChange(DEFAULT_SIDEBAR_GROUP_BY);
    }
    if (membershipMode !== DEFAULT_SIDEBAR_TAG_MEMBERSHIP_MODE) {
      onMembershipModeChange(DEFAULT_SIDEBAR_TAG_MEMBERSHIP_MODE);
    }
  };

  const groupByOptions: ReadonlyArray<{ readonly value: SidebarGroupBy; readonly label: string }> =
    [
      { value: "tag", label: gt`Tags` },
      { value: "repository", label: gt`Repos` },
      { value: "none", label: gt`Flat` },
    ];

  const membershipOptions: ReadonlyArray<{
    readonly value: SidebarTagMembershipMode;
    readonly label: string;
  }> = [
    { value: "multi", label: gt`Multi-home` },
    { value: "single", label: gt`Single-home` },
  ];

  const shelfOptions: ReadonlyArray<{
    readonly key: "working" | "snoozed" | "settled";
    readonly label: string;
    readonly checked: boolean;
    readonly count: number | undefined;
    readonly onPress: () => void;
  }> = [
    {
      key: "working",
      label: gt`Working`,
      checked: shelfPrefs.workingShelfExpanded,
      count: props.shelfCounts?.working,
      onPress: shelfPrefs.toggleWorkingShelf,
    },
    {
      key: "snoozed",
      label: gt`Snoozed`,
      checked: shelfPrefs.snoozedShelfExpanded,
      count: props.shelfCounts?.snoozed,
      onPress: shelfPrefs.toggleSnoozedShelf,
    },
    {
      key: "settled",
      label: gt`Settled`,
      checked: shelfPrefs.settledShelfExpanded,
      count: props.shelfCounts?.settled,
      onPress: shelfPrefs.toggleSettledShelf,
    },
  ];

  const handleClose = () => {
    setQuery("");
    props.onClose();
  };

  return (
    <Sheet open={props.open} expanded title={gt`Filters`} onClose={handleClose}>
      <SheetScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-5 px-4 pt-3"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) + 32 }}
      >
        <View className="gap-2">
          <View className="flex-row items-center justify-between px-1">
            <Text className="text-xs font-t3-medium text-foreground-muted">{gt`Group by`}</Text>
            {hasCustomized ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Reset filters`}
                hitSlop={8}
                onPress={resetAll}
                className="active:opacity-60"
              >
                <Text className="text-xs font-t3-medium text-foreground-muted">{gt`Reset`}</Text>
              </Pressable>
            ) : null}
          </View>

          <View
            accessibilityRole="radiogroup"
            accessibilityLabel={gt`Group by`}
            className="flex-row gap-1 rounded-xl border border-border-subtle bg-subtle p-1"
          >
            {groupByOptions.map((option) => {
              const selected = groupBy === option.value;
              return (
                <Pressable
                  key={option.value}
                  accessibilityRole="radio"
                  accessibilityLabel={option.label}
                  accessibilityState={{ checked: selected }}
                  onPress={() => onGroupByChange(option.value)}
                  className={cn(
                    "min-h-9 flex-1 items-center justify-center rounded-lg px-2",
                    selected ? "border border-border-subtle bg-screen" : "active:bg-screen/70",
                  )}
                >
                  <Text
                    numberOfLines={1}
                    className={cn(
                      "text-xs",
                      selected
                        ? "font-t3-semibold text-foreground"
                        : "font-t3-medium text-foreground-muted",
                    )}
                  >
                    {option.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {groupBy !== "none" ? (
            <View
              accessibilityRole="radiogroup"
              accessibilityLabel={gt`Tag membership`}
              className="flex-row gap-1 rounded-xl border border-border-subtle bg-subtle p-1"
            >
              {membershipOptions.map((option) => {
                const selected = membershipMode === option.value;
                return (
                  <Pressable
                    key={option.value}
                    accessibilityRole="radio"
                    accessibilityLabel={option.label}
                    accessibilityState={{ checked: selected }}
                    onPress={() => onMembershipModeChange(option.value)}
                    className={cn(
                      "min-h-8 flex-1 items-center justify-center rounded-lg px-2",
                      selected ? "border border-border-subtle bg-screen" : "active:bg-screen/60",
                    )}
                  >
                    <Text
                      numberOfLines={1}
                      className={cn(
                        "text-xs font-t3-medium",
                        selected ? "text-foreground" : "text-foreground-muted",
                      )}
                    >
                      {option.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </View>

        <View className="gap-1.5">
          <Text className="px-1 text-xs font-t3-medium text-foreground-muted">{gt`Sections`}</Text>
          <View className="gap-1">
            {shelfOptions.map((option) => {
              const count = option.count ?? 0;
              const statusText = option.checked
                ? gt`Shown (${{ count }})`
                : gt`Hidden (${{ count }})`;
              return (
                <Pressable
                  key={option.key}
                  accessibilityRole="checkbox"
                  accessibilityLabel={`${option.label}, ${statusText}`}
                  accessibilityState={{ checked: option.checked }}
                  onPress={option.onPress}
                  className={cn(
                    "min-h-[44px] flex-row items-center justify-between rounded-xl px-3 py-2 android:min-h-[48px]",
                    option.checked ? "bg-subtle" : "active:bg-subtle/60",
                  )}
                >
                  <Text
                    numberOfLines={1}
                    className={cn(
                      "text-sm",
                      option.checked
                        ? "font-t3-medium text-foreground"
                        : "font-t3-regular text-foreground-muted",
                    )}
                  >
                    {option.label}
                  </Text>
                  <Text
                    numberOfLines={1}
                    className={cn(
                      "text-xs tabular-nums",
                      option.checked
                        ? "font-t3-semibold text-foreground"
                        : "font-t3-medium text-foreground-muted",
                    )}
                  >
                    {statusText}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        <View className="gap-2">
          <View className="flex-row items-center justify-between px-1">
            <Text className="text-xs font-t3-medium text-foreground-muted">{gt`Repositories`}</Text>
            {selectedProjects.size > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`All repositories`}
                hitSlop={8}
                onPress={clearProjects}
                className="active:opacity-60"
              >
                <Text className="text-xs font-t3-medium text-foreground-muted">
                  {gt`All repositories`}
                </Text>
              </Pressable>
            ) : null}
          </View>

          {props.projects.length > 0 ? (
            <View className="flex-row items-center gap-2 rounded-xl border border-input-border bg-input px-3">
              <SymbolView
                name="magnifyingglass"
                size={15}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
              />
              <AppTextInput
                accessibilityLabel={gt`Search repositories`}
                placeholder={gt`Search repositories`}
                value={query}
                onChangeText={setQuery}
                autoCapitalize="none"
                autoCorrect={false}
                className="min-h-10 flex-1 border-0 bg-transparent px-0 py-1.5 text-sm"
              />
              {query.length > 0 ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Clear search`}
                  hitSlop={8}
                  onPress={() => setQuery("")}
                  className="size-7 items-center justify-center active:opacity-60"
                >
                  <SymbolView
                    name="xmark.circle.fill"
                    size={15}
                    tintColorClassName="accent-icon-muted"
                    type="monochrome"
                  />
                </Pressable>
              ) : null}
            </View>
          ) : null}

          <View className="gap-1">
            {normalizedQuery.length === 0 ? (
              <Pressable
                accessibilityRole="checkbox"
                accessibilityLabel={gt`All repositories`}
                accessibilityState={{ checked: selectedProjects.size === 0 }}
                onPress={clearProjects}
                className={cn(
                  "min-h-11 flex-row items-center gap-3 rounded-xl px-3 py-2",
                  selectedProjects.size === 0 ? "bg-subtle" : "active:bg-subtle/70",
                )}
              >
                <View
                  className={cn(
                    "size-5 items-center justify-center rounded-md border",
                    selectedProjects.size === 0
                      ? "border-foreground bg-foreground"
                      : "border-input-border bg-transparent",
                  )}
                >
                  {selectedProjects.size === 0 ? (
                    <SymbolView
                      name="checkmark"
                      size={12}
                      tintColorClassName="accent-screen"
                      type="monochrome"
                    />
                  ) : null}
                </View>
                <Text className="min-w-0 flex-1 text-sm font-t3-medium text-foreground">
                  {gt`All repositories`}
                </Text>
              </Pressable>
            ) : null}

            {filteredProjects.length === 0 ? (
              <Text className="px-3 py-4 text-center text-xs text-foreground-muted">
                {props.projects.length === 0 ? gt`No projects yet` : gt`No matching repositories`}
              </Text>
            ) : (
              filteredProjects.map((project) => {
                const checked = selectedProjects.has(project.key);
                return (
                  <Pressable
                    key={project.key}
                    accessibilityRole="checkbox"
                    accessibilityLabel={project.label}
                    accessibilityState={{ checked }}
                    onPress={() => toggleProject(project.key)}
                    className={cn(
                      "min-h-11 flex-row items-center gap-3 rounded-xl px-3 py-2",
                      checked ? "bg-subtle/65" : "active:bg-subtle/60",
                    )}
                  >
                    <View
                      className={cn(
                        "size-5 items-center justify-center rounded-md border",
                        checked
                          ? "border-foreground bg-foreground"
                          : "border-input-border bg-transparent",
                      )}
                    >
                      {checked ? (
                        <SymbolView
                          name="checkmark"
                          size={12}
                          tintColorClassName="accent-screen"
                          type="monochrome"
                        />
                      ) : null}
                    </View>
                    <SymbolView
                      name="folder"
                      size={15}
                      tintColorClassName={checked ? "accent-foreground" : "accent-foreground-muted"}
                      type="monochrome"
                    />
                    <Text
                      numberOfLines={1}
                      className="min-w-0 flex-1 text-sm font-t3-medium text-foreground"
                    >
                      {project.label}
                    </Text>
                  </Pressable>
                );
              })
            )}
          </View>
        </View>
      </SheetScrollView>
    </Sheet>
  );
}
