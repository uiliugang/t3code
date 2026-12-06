import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react-native";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { RowPressable } from "../../components/ui/RowPressable";
import { cn } from "../../lib/cn";
import {
  THREAD_LIST_V2_ROW_DIVIDER_CLASS_NAME,
  selectedThreadRowColors,
} from "../threads/thread-list-v2-row-appearance";
import { type HomeFirstMateStatus } from "./firstMate.logic";

export {
  buildMobileFirstMateSupervisionPatch,
  filterMobileNonFirstMateProjects,
  isMobileFirstMateSupervisionEligible,
  isMobileFirstMateThread,
  isMobileThreadSupervisedByFirstMate,
  summarizeMobileFirstMateStatus,
  type HomeFirstMateStatus,
} from "./firstMate.logic";

export interface HomeFirstMateEntry {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly status: HomeFirstMateStatus;
  readonly disabled: boolean;
  readonly opening: boolean;
  readonly onPress: () => void;
}

export function HomeFirstMateBanner({
  entry,
  pane,
  selected,
}: {
  readonly entry: HomeFirstMateEntry;
  readonly pane: "sidebar" | "screen";
  readonly selected: boolean;
}) {
  const gt = useGT();
  const sidebarPane = pane === "sidebar";
  const { status, opening, disabled, onPress } = entry;

  let subtitle = gt`Coordinator`;
  if (opening) {
    subtitle = gt`Opening…`;
  } else if (status.firstMateNeedsInput) {
    subtitle = gt`Needs input`;
  } else if (status.firstMateWorking) {
    subtitle = gt`Working`;
  } else if (status.pendingSupervisedCount > 0) {
    const count = status.pendingSupervisedCount;
    subtitle = gt`${plural({ count }, { one: part`${{ count }} thread needs input`, other: part`${{ count }} threads need input` })}`;
  } else if (status.workingSupervisedCount > 0) {
    const count = status.workingSupervisedCount;
    subtitle = gt`${plural({ count }, { one: part`${{ count }} active supervised thread`, other: part`${{ count }} active supervised threads` })}`;
  }

  const title = gt`First Mate`;

  return (
    <View className={sidebarPane ? "mb-1" : undefined}>
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={gt`${{ title }}, ${{ subtitle }}`}
        accessibilityState={{ disabled, busy: opening, selected }}
        disabled={disabled}
        onPress={onPress}
        className={cn(
          sidebarPane ? "rounded-xl px-3 py-2.5" : "px-5 py-3",
          sidebarPane
            ? selected
              ? "border border-drawer-border bg-thread-selected"
              : "bg-drawer"
            : selected && "bg-thread-selected",
          disabled && !opening && "opacity-60",
        )}
      >
        <View className="flex-row items-center gap-3">
          <View
            className={cn(
              "h-8 w-8 items-center justify-center rounded-full",
              selected ? "bg-background/15" : "bg-surface",
            )}
          >
            <SymbolView
              name="safari"
              size={17}
              tintColorClassName={
                selected ? selectedThreadRowColors.iconTintClassName : "accent-icon"
              }
            />
          </View>
          <View className="min-w-0 flex-1">
            <Text
              numberOfLines={1}
              className={cn(
                "text-[15px] font-t3-semibold",
                selected ? selectedThreadRowColors.foregroundClassName : "text-foreground",
              )}
            >
              {title}
            </Text>
            <Text
              numberOfLines={1}
              className={cn(
                "text-[13px]",
                selected
                  ? selectedThreadRowColors.mutedForegroundClassName
                  : "text-muted-foreground",
              )}
            >
              {subtitle}
            </Text>
          </View>
          {opening ? (
            <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
          ) : (
            <SymbolView
              name="chevron.right"
              size={13}
              tintColorClassName={
                selected ? selectedThreadRowColors.mutedIconTintClassName : "accent-icon-muted"
              }
            />
          )}
        </View>
      </RowPressable>
      {!sidebarPane && THREAD_LIST_V2_ROW_DIVIDER_CLASS_NAME ? (
        <View className={THREAD_LIST_V2_ROW_DIVIDER_CLASS_NAME} />
      ) : null}
    </View>
  );
}
