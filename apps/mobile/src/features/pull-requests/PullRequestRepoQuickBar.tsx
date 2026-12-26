import type { PullRequestRepositoryFacet } from "@t3tools/client-runtime/pull-request-grouping";
import { useGT } from "gt-react-native";
import { Platform, Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

const STRIP_STYLE =
  Platform.OS === "android"
    ? { paddingHorizontal: 12, paddingTop: 2, paddingBottom: 10, gap: 6 }
    : { paddingHorizontal: 16, paddingTop: 0, paddingBottom: 10, gap: 6 };

export function PullRequestRepoQuickBar(props: {
  readonly sidebar?: boolean;
  readonly facets: readonly PullRequestRepositoryFacet[];
  readonly totalCount: number;
  readonly selectedProjectId: string | undefined;
  readonly selectedProjectEnvironmentId: string | undefined;
  readonly onSelectRepository: (facet: PullRequestRepositoryFacet | null) => void;
  readonly canToggleCollapseAll: boolean;
  readonly allCollapsed: boolean;
  readonly onToggleCollapseAll: () => void;
}) {
  const gt = useGT();
  const isAllSelected = props.selectedProjectId === undefined;
  const matchesSelected = (facet: PullRequestRepositoryFacet) =>
    facet.projectId === props.selectedProjectId &&
    (props.selectedProjectEnvironmentId === undefined ||
      facet.environmentId === undefined ||
      facet.environmentId === props.selectedProjectEnvironmentId);

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={
        props.sidebar && Platform.OS === "android"
          ? { ...STRIP_STYLE, paddingHorizontal: 20 }
          : STRIP_STYLE
      }
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`All repositories`}
        accessibilityState={{ selected: isAllSelected }}
        hitSlop={6}
        onPress={() => props.onSelectRepository(null)}
        className={cn(
          "min-h-8 flex-row items-center gap-1.5 rounded-lg px-2.5 py-1 active:opacity-70",
          isAllSelected ? "bg-foreground" : "bg-subtle",
        )}
      >
        <Text
          numberOfLines={1}
          className={cn(
            "text-xs font-t3-medium",
            isAllSelected ? "text-screen" : "text-foreground-muted",
          )}
        >
          {gt`All repos`}
        </Text>
        <Text
          className={cn(
            "text-2xs tabular-nums",
            isAllSelected ? "text-screen/75" : "text-foreground-tertiary",
          )}
        >
          {props.totalCount}
        </Text>
      </Pressable>

      {props.facets.map((facet) => {
        const selected = matchesSelected(facet);
        return (
          <Pressable
            key={facet.key}
            accessibilityRole="button"
            accessibilityLabel={facet.repository}
            accessibilityState={{ selected }}
            hitSlop={6}
            onPress={() => props.onSelectRepository(selected ? null : facet)}
            className={cn(
              "min-h-8 flex-row items-center gap-1.5 rounded-lg px-2.5 py-1 active:opacity-70",
              selected ? "bg-foreground" : "bg-subtle",
            )}
          >
            {facet.reviewRequestedCount > 0 ? (
              <View
                className={cn("h-1.5 w-1.5 rounded-full", selected ? "bg-screen/85" : "bg-primary")}
              />
            ) : null}
            <Text
              numberOfLines={1}
              className={cn(
                "max-w-[160px] text-xs font-t3-medium",
                selected ? "text-screen" : "text-foreground-muted",
              )}
            >
              {facet.displayName}
            </Text>
            <Text
              className={cn(
                "text-2xs tabular-nums",
                selected ? "text-screen/75" : "text-foreground-tertiary",
              )}
            >
              {facet.count}
            </Text>
          </Pressable>
        );
      })}

      {props.canToggleCollapseAll ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={props.allCollapsed ? gt`Expand all` : gt`Collapse all`}
          hitSlop={6}
          onPress={props.onToggleCollapseAll}
          className="min-h-8 flex-row items-center rounded-lg px-2.5 py-1 active:opacity-70"
        >
          <Text numberOfLines={1} className="text-xs font-t3-medium text-foreground-muted">
            {props.allCollapsed ? gt`Expand all` : gt`Collapse all`}
          </Text>
        </Pressable>
      ) : null}
    </ScrollView>
  );
}
