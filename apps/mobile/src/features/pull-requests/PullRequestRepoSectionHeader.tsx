import {
  pullRequestRepositoryMonogram,
  type PullRequestRepositoryGroupSection,
} from "@t3tools/client-runtime/pull-request-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { useGT, plural, part } from "gt-react-native";
import { memo } from "react";
import { Pressable, View } from "react-native";

import { ProjectFavicon } from "../../components/ProjectFavicon";
import { RelativeTime } from "../../components/RelativeTime";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import type { EnvironmentPullRequestListEntry } from "./pullRequestList";

export type MobileInvolvementGroupKey = "authored" | "reviewRequested" | "others";

export const PullRequestRelevantSectionHeader = memo(
  function PullRequestRelevantSectionHeader(props: {
    readonly count: number;
    readonly sidebar: boolean;
  }) {
    const gt = useGT();
    const muted = props.sidebar ? "text-drawer-foreground-muted" : "text-foreground-muted";
    const foreground = props.sidebar ? "text-drawer-foreground" : "text-foreground";
    return (
      <View
        className={cn("flex-row items-center gap-2 pt-2 pb-1.5", props.sidebar ? "px-3" : "px-4")}
      >
        <View className="w-5 items-center justify-center">
          <SymbolView name="person.crop.circle" size={14} tintColorClassName="accent-primary" />
        </View>
        <Text className={cn("text-xs font-t3-semibold", foreground)}>{gt`Relevant to you`}</Text>
        <Text className={cn("text-xs tabular-nums", muted)}>{props.count}</Text>
      </View>
    );
  },
);

export const PullRequestInvolvementSectionHeader = memo(
  function PullRequestInvolvementSectionHeader(props: {
    readonly group: MobileInvolvementGroupKey;
    readonly count: number;
    readonly sidebar: boolean;
  }) {
    const gt = useGT();
    const muted = props.sidebar ? "text-drawer-foreground-muted" : "text-foreground-muted";
    const foreground = props.sidebar ? "text-drawer-foreground" : "text-foreground";
    const iconName =
      props.group === "authored"
        ? "person.crop.circle"
        : props.group === "reviewRequested"
          ? "eye"
          : "person.2";
    const label =
      props.group === "authored"
        ? gt`Authored`
        : props.group === "reviewRequested"
          ? gt`Review requested`
          : gt`Others`;
    return (
      <View
        className={cn("flex-row items-center gap-2 pt-2.5 pb-1.5", props.sidebar ? "px-3" : "px-4")}
      >
        <View className="w-5 items-center justify-center">
          <SymbolView
            name={iconName}
            size={14}
            tintColorClassName={
              props.sidebar ? "accent-drawer-foreground-muted" : "accent-icon-muted"
            }
          />
        </View>
        <Text className={cn("text-xs font-t3-semibold", foreground)}>{label}</Text>
        <Text className={cn("text-xs tabular-nums", muted)}>{props.count}</Text>
      </View>
    );
  },
);

export const PullRequestRepoSectionHeader = memo(function PullRequestRepoSectionHeader(props: {
  readonly section: PullRequestRepositoryGroupSection<EnvironmentPullRequestListEntry>;
  readonly collapsed: boolean;
  readonly disabled?: boolean;
  readonly sidebar: boolean;
  readonly project: EnvironmentProject | undefined;
  readonly onToggle: (key: string) => void;
}) {
  const gt = useGT();
  const { section, collapsed, disabled = false, sidebar, project } = props;
  const foreground = sidebar ? "text-drawer-foreground" : "text-foreground";
  const muted = sidebar ? "text-drawer-foreground-muted" : "text-foreground-muted";
  const tertiary = sidebar ? "text-drawer-foreground-muted" : "text-foreground-tertiary";
  const reviewCount = section.reviewRequestedCount;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={section.repository}
      accessibilityState={{ expanded: !collapsed, disabled }}
      disabled={disabled}
      onPress={() => props.onToggle(section.key)}
      className={cn(
        "flex-row items-center gap-2.5 py-2.5",
        sidebar
          ? disabled
            ? "px-3"
            : "px-3 active:bg-thread-hover"
          : disabled
            ? "px-4"
            : "px-4 active:bg-row-hover",
      )}
    >
      <View className="w-5 items-center justify-center">
        <SymbolView
          name={collapsed ? "chevron.right" : "chevron.down"}
          size={12}
          tintColorClassName={sidebar ? "accent-drawer-foreground-muted" : "accent-icon-muted"}
        />
      </View>

      {project ? (
        <ProjectFavicon
          environmentId={project.environmentId}
          projectId={project.id}
          projectTitle={project.title}
          workspaceRoot={project.workspaceRoot}
          faviconPath={project.faviconPath}
          projectIcon={project.projectIcon}
          workspaceConfig={project.workspaceConfig}
          size={18}
        />
      ) : (
        <View className="h-[18px] w-[18px] items-center justify-center rounded-[5px] bg-subtle">
          <Text className={cn("text-[9px] font-t3-semibold", muted)}>
            {pullRequestRepositoryMonogram(section.name)}
          </Text>
        </View>
      )}

      <View className="min-w-0 flex-1 flex-row items-baseline gap-1.5">
        <Text numberOfLines={1} className="min-w-0 shrink">
          {section.namespace ? (
            <Text className={cn("text-xs", muted)}>{section.namespace}/</Text>
          ) : null}
          <Text className={cn("text-sm font-t3-semibold", foreground)}>{section.name}</Text>
        </Text>
        <Text className={cn("shrink-0 text-xs tabular-nums", tertiary)}>
          {section.entries.length}
        </Text>
      </View>

      <View className="shrink-0 flex-row items-center gap-2">
        {reviewCount > 0 ? (
          <View className="flex-row items-center gap-1">
            <View className="h-1.5 w-1.5 rounded-full bg-primary" />
            <Text className="text-2xs font-t3-medium text-primary-text tabular-nums">
              {gt`${plural(
                { count: reviewCount },
                {
                  one: part`${{ count: reviewCount }} to review`,
                  other: part`${{ count: reviewCount }} to review`,
                },
              )}`}
            </Text>
          </View>
        ) : null}
        {collapsed && section.latestUpdatedAt ? (
          <Text className={cn("text-2xs tabular-nums", tertiary)}>
            <RelativeTime timestamp={section.latestUpdatedAt} />
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
});
