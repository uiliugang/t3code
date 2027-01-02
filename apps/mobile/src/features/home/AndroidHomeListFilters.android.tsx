import { useGT } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";

import { GlobalEnvironmentPill } from "../../components/GlobalEnvironmentPickerSheet";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { cn } from "../../lib/cn";
import { useGlobalEnvironmentFilter } from "../../state/global-environment-filter";
import { useThreadListShelfPreferences } from "../threads/use-thread-list-shelf-preferences";
import { hasCustomizedHomeFilters } from "./HomeFilterSheet";
import type { HomeListSelection } from "./home-list-filter-menu";

export function HomeFilterTriggerButton(props: {
  readonly active: boolean;
  readonly open: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const { buttonSize, iconSize } = useAndroidControlSizing();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Filter and view`}
      accessibilityState={{ expanded: props.open, selected: props.active }}
      onPress={props.onPress}
      className="items-center justify-center active:opacity-70"
      style={{ width: buttonSize, height: buttonSize }}
    >
      <View className="relative items-center justify-center">
        <SymbolView
          name="line.3.horizontal.decrease"
          size={iconSize}
          emphasized={props.active}
          tintColorClassName="accent-foreground"
          type="monochrome"
        />
        {props.active ? (
          <View
            pointerEvents="none"
            className="absolute -right-1 -top-1 size-2 rounded-full bg-foreground"
          />
        ) : null}
      </View>
    </Pressable>
  );
}

export function AndroidHomeListFilters(
  props: HomeListSelection & {
    readonly compact?: boolean;
    readonly onOpenEnvironments?: () => void;
    readonly onOpenFilterSheet?: () => void;
    readonly searchMessages?: boolean;
    readonly onToggleSearchMessages?: () => void;
  },
) {
  const gt = useGT();
  const knownIds = props.environments.map((environment) => environment.environmentId);
  const envFilter = useGlobalEnvironmentFilter(knownIds);
  const shelfPrefs = useThreadListShelfPreferences();
  const showEnvPill = props.environments.length > 1 || envFilter.isFiltered;

  if (!props.compact) {
    return (
      <View className="min-w-0 flex-1 flex-row items-center gap-2">
        <Text
          textRole="title"
          numberOfLines={1}
          className="shrink-0 font-t3-semibold text-foreground"
        >
          T3 Code
        </Text>
        {showEnvPill ? (
          <GlobalEnvironmentPill compact onManageEnvironments={props.onOpenEnvironments} />
        ) : null}
      </View>
    );
  }

  const projectCount = props.selectedProjectKeys.length;
  const singleSelectedProject = props.projects.find(
    (project) => project.key === props.selectedProjectKeys[0],
  )?.label;
  const projectLabel =
    projectCount > 1
      ? gt`${{ count: projectCount }} projects`
      : (singleSelectedProject ?? gt`All repositories`);
  const filterActive = hasCustomizedHomeFilters({
    selectedProjectCount: projectCount,
    viewOptions: props.viewOptions,
  });
  const searchMessagesActive = props.searchMessages !== false;

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="flex-row items-center gap-1.5"
    >
      <GlobalEnvironmentPill compact onManageEnvironments={props.onOpenEnvironments} />
      {props.onOpenFilterSheet ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Filter and view: ${{ scope: projectLabel }}`}
          accessibilityState={{ selected: filterActive }}
          onPress={props.onOpenFilterSheet}
          className="min-h-[44px] justify-center active:opacity-75 android:min-h-[48px]"
        >
          <View
            className={cn(
              "h-8 max-w-44 flex-row items-center gap-1.5 rounded-lg border px-2.5",
              filterActive ? "border-input-border bg-subtle" : "border-border bg-screen",
            )}
          >
            <SymbolView
              name={projectCount > 0 ? "folder" : "line.3.horizontal.decrease"}
              size={13}
              tintColorClassName={filterActive ? "accent-foreground" : "accent-foreground-muted"}
              type="monochrome"
            />
            <Text
              numberOfLines={1}
              className={cn(
                "min-w-0 shrink text-xs font-t3-medium",
                filterActive ? "text-foreground" : "text-foreground-muted",
              )}
            >
              {projectLabel}
            </Text>
            <SymbolView
              name="chevron.down"
              size={11}
              tintColorClassName="accent-foreground-muted"
              type="monochrome"
            />
          </View>
        </Pressable>
      ) : null}
      <Pressable
        accessibilityRole="checkbox"
        accessibilityLabel={gt`Include settled`}
        accessibilityState={{ checked: shelfPrefs.settledShelfExpanded }}
        onPress={shelfPrefs.toggleSettledShelf}
        className="min-h-[44px] justify-center active:opacity-75 android:min-h-[48px]"
      >
        <View
          className={cn(
            "h-8 flex-row items-center rounded-lg border px-2.5",
            shelfPrefs.settledShelfExpanded
              ? "border-primary bg-primary/15"
              : "border-border bg-subtle",
          )}
        >
          <Text
            numberOfLines={1}
            className={cn(
              "text-xs font-t3-medium",
              shelfPrefs.settledShelfExpanded ? "text-primary-text" : "text-foreground-muted",
            )}
          >
            {gt`Include settled`}
          </Text>
        </View>
      </Pressable>
      {props.onToggleSearchMessages ? (
        <Pressable
          accessibilityRole="checkbox"
          accessibilityLabel={gt`Search messages`}
          accessibilityState={{ checked: searchMessagesActive }}
          onPress={props.onToggleSearchMessages}
          className="min-h-[44px] justify-center active:opacity-75 android:min-h-[48px]"
        >
          <View
            className={cn(
              "h-8 flex-row items-center rounded-lg border px-2.5",
              searchMessagesActive ? "border-primary bg-primary/15" : "border-border bg-subtle",
            )}
          >
            <Text
              numberOfLines={1}
              className={cn(
                "text-xs font-t3-medium",
                searchMessagesActive ? "text-primary-text" : "text-foreground-muted",
              )}
            >
              {gt`Search messages`}
            </Text>
          </View>
        </Pressable>
      ) : null}
    </ScrollView>
  );
}
