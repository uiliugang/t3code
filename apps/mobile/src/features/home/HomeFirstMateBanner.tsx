import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentId, ServerSettings, ThreadId } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react-native";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { RowPressable } from "../../components/ui/RowPressable";
import { cn } from "../../lib/cn";
import { scopedProjectKey } from "../../lib/scopedEntities";
import {
  THREAD_LIST_V2_ROW_DIVIDER_CLASS_NAME,
  selectedThreadRowColors,
} from "../threads/thread-list-v2-row-appearance";

const FIRST_MATE_PROJECT_TITLE = "First Mate";
const FIRST_MATE_WORKSPACE_ROOT_PATTERN = /(?:^|[/\\])first-mate[/\\]?$/i;

export interface HomeFirstMateStatus {
  readonly firstMateThread: EnvironmentThreadShell | null;
  readonly firstMateNeedsInput: boolean;
  readonly firstMateWorking: boolean;
  readonly pendingSupervisedCount: number;
  readonly workingSupervisedCount: number;
}

export interface HomeFirstMateEntry {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly status: HomeFirstMateStatus;
  readonly disabled: boolean;
  readonly opening: boolean;
  readonly onPress: () => void;
}

export function isMobileFirstMateThread(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "archivedAt">,
  serverConfigs: ReadonlyMap<EnvironmentId, { readonly settings: ServerSettings }>,
): boolean {
  if (thread.archivedAt !== null) return false;
  const settings = serverConfigs.get(thread.environmentId)?.settings;
  return settings?.firstMateEnabled === true && settings.firstMateThreadId === thread.id;
}

export function filterMobileNonFirstMateProjects<
  P extends Pick<EnvironmentProject, "environmentId" | "id" | "title" | "workspaceRoot">,
>(
  projects: readonly P[],
  threads: readonly Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "projectId" | "archivedAt"
  >[],
  serverConfigs: ReadonlyMap<EnvironmentId, { readonly settings: ServerSettings }>,
): P[] {
  const firstMateProjectKeys = new Set<string>();
  const nonFirstMateProjectKeys = new Set<string>();
  for (const thread of threads) {
    if (isMobileFirstMateThread(thread, serverConfigs)) {
      firstMateProjectKeys.add(scopedProjectKey(thread.environmentId, thread.projectId));
    } else if (thread.archivedAt === null) {
      nonFirstMateProjectKeys.add(scopedProjectKey(thread.environmentId, thread.projectId));
    }
  }
  return projects.filter((project) => {
    const key = scopedProjectKey(project.environmentId, project.id);
    if (nonFirstMateProjectKeys.has(key)) return true;
    const settings = serverConfigs.get(project.environmentId)?.settings;
    if (settings?.firstMateEnabled !== true) return true;
    if (firstMateProjectKeys.has(key)) return false;
    return !(
      project.title === FIRST_MATE_PROJECT_TITLE &&
      FIRST_MATE_WORKSPACE_ROOT_PATTERN.test(project.workspaceRoot)
    );
  });
}

export function summarizeMobileFirstMateStatus(input: {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings;
  readonly threads: readonly EnvironmentThreadShell[];
}): HomeFirstMateStatus {
  const { environmentId, settings, threads } = input;
  let firstMateThread: EnvironmentThreadShell | null = null;
  let pendingSupervisedCount = 0;
  let workingSupervisedCount = 0;

  for (const thread of threads) {
    if (thread.environmentId !== environmentId || thread.archivedAt !== null) continue;
    if (settings.firstMateThreadId !== null && thread.id === settings.firstMateThreadId) {
      firstMateThread = thread;
      continue;
    }
    if (
      thread.lineage.relationshipToParent === "subagent" ||
      thread.lineage.sideChat === true ||
      settings.firstMateExcludedThreadIds.includes(thread.id)
    ) {
      continue;
    }
    const supervised =
      settings.firstMateGlobalSupervision || settings.firstMateWatchedThreadIds.includes(thread.id);
    if (!supervised) continue;

    if (thread.hasPendingApprovals || thread.hasPendingUserInput) {
      pendingSupervisedCount += 1;
    } else if (isThreadWorking(thread)) {
      workingSupervisedCount += 1;
    }
  }

  return {
    firstMateThread,
    firstMateNeedsInput: Boolean(
      firstMateThread &&
      (firstMateThread.hasPendingApprovals || firstMateThread.hasPendingUserInput),
    ),
    firstMateWorking: Boolean(firstMateThread && isThreadWorking(firstMateThread)),
    pendingSupervisedCount,
    workingSupervisedCount,
  };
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
