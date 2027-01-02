import type { MenuAction } from "@react-native-menu/menu";
import { useGT, useMessages } from "gt-react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { useContentTopInset } from "../../components/ui/useBarInset";
import { usePaneRole } from "../../components/ui/Pane";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useActiveNewTask } from "../../state/active-new-task";
import {
  setMobileActionableFilterActive,
  useMobileActionableFilterActive,
  useMobileSidebarTriageEnabled,
} from "../../state/sidebarTriage";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import type { ThreadMoveDestination } from "../threads/threadOrder";
import type { LegendListRef, LegendListState } from "@legendapp/list/react-native";
import { AnimatedLegendList } from "@legendapp/list/reanimated";
import { THREAD_LIST_ROW_LAYOUT } from "../threads/threadListAnimations";
import {
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { threadSearchMatchKey } from "@t3tools/client-runtime/state/thread-search";
import type { ThreadSelectionState } from "@t3tools/client-runtime/state/thread-selection";
import { type EnvironmentId, type SidebarProjectGroupingMode } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import {
  use,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  useWindowDimensions,
  View,
  type ScrollViewProps,
  type GestureResponderEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { NativeScrollViewMarker as ScrollViewMarker } from "../../native/NativeScrollViewMarker";
import { GestureDetector, useNativeGesture } from "react-native-gesture-handler";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { cn } from "../../lib/cn";
import {
  ANDROID_READING_MAX_WIDTH,
  deriveCenteredContentHorizontalPadding,
} from "../../lib/layout";
import { EmptyState } from "../../components/ui/EmptyState";
import { FloatingActionButton } from "../../components/ui/FloatingActionButton";
import type { WorkspaceEnvironment, WorkspaceState } from "../../state/workspaceModel";
import { useSavedEnvironmentLabels } from "../../state/use-remote-environment-registry";
import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";
import { NativePrimaryColumnContext } from "../../native/v5-workspace-context";
import {
  useNativeColumnLayoutMetrics,
  useNativeLayoutMetrics,
} from "../../native/native-layout-metrics";
import { useWorkspaceListEmptyTopInset } from "../layout/workspace/workspace-list-insets";
import { useNativeWorkspaceColumnsSupported } from "../../native/NativeWorkspaceColumns";
import { requestThreadMessageJump } from "@t3tools/client-runtime/thread-message-jump";
import { useThreadListSearchMatches } from "../threads/useThreadListSearchMatches";
import {
  useThreadListProjectFolders,
  useThreadListTagGroups,
  useThreadList,
  useThreadListSnoozePresets,
} from "../threads/useThreadList";
import { useRepositoryUsage } from "../../state/entities";
import { useStableCallback } from "../../lib/useStableCallback";
import { useMergedTagRegistry, tagEnvironment } from "../../state/tags";
import { deriveTagBoundRepositories } from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  RepositoryScopePickerSheet,
  type PickerSubmissionResult,
} from "../tags/RepositoryScopePickerSheet";
import { TagEditorSheet } from "../tags/TagEditorSheet";
import { useTagQuickStart, type TagPickerLaunchState } from "../tags/useTagQuickStart";
import * as Dialog from "../../components/ui/Dialog";
import type { SidebarGroupKind } from "@t3tools/client-runtime/state/sidebar-tag-projection";
import { IsoDateTime, type TagEntity } from "@t3tools/contracts";
import {
  DEFAULT_SIDEBAR_GROUP_BY,
  DEFAULT_SIDEBAR_TAG_MEMBERSHIP_MODE,
  type SidebarGroupBy,
  type SidebarTagMembershipMode,
} from "@t3tools/contracts/settings";
import { filterVisibleEnvironmentIds } from "../../state/global-environment-filter";
import { TagGlyph } from "../tags/TagGlyph";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSidebarRowThreadKey } from "../threads/useSidebarRowThreadKey";
import { useThreadListNow } from "../threads/use-thread-list-now";
import { useSearchScrollRestoration } from "../layout/workspace/useSearchScrollRestoration";
import { ThreadJumpHintBadge } from "../keyboard/ThreadJumpHintBadge";
import { useThreadJumpShortcuts } from "../keyboard/threadKeyboardShortcuts";
import { usePendingThreadOrder } from "../../state/thread-order";
import { threadListEnvironmentsAtom } from "../../state/presentation";
import { threadRowPermissionsAtom } from "../../state/thread-row-permissions-atom";
import { DEFAULT_THREAD_ROW_PERMISSIONS } from "../../state/thread-row-permissions";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import { useQueuedThreadKeys } from "../../state/use-thread-outbox";
import { showMoreOlderSettled } from "../../state/olderSettledShelf";
import { useThreadRowLayout, useThreadSwipes } from "../threads/thread-row-layout";
import {
  renderThreadListProjectFolderRow,
  renderThreadListTagGroupRow,
  ThreadListPendingRow,
  ThreadListRow,
  ThreadListSettledShelfHeader,
  ThreadListShowMoreRow,
  ThreadListSnoozedShelfHeader,
  ThreadListWorkingShelfHeader,
} from "../threads/thread-list-items";
import { useThreadRowProviderInstanceResolver } from "../threads/thread-provider-instance";
import { useOpenThreadPullRequests } from "../threads/use-open-thread-pull-requests";
import { useOpenThreadBesideMain } from "../threads/thread-inspector-navigation";
import type { ThreadPrPresentation } from "../../state/thread-pr-presentation";
import {
  isThreadListRowItem,
  threadListRowsAreEqual,
  THREAD_LIST_SETTLED_INITIAL_COUNT,
  THREAD_LIST_SETTLED_PAGE_COUNT,
  type ThreadListRowItem,
} from "../threads/threadList";
import {
  insertThreadListShelfSpacer,
  ThreadListShelfSpacer,
  useThreadListShelfAnchor,
  type ThreadListShelfSpacerItem,
} from "../threads/thread-list-shelf-anchor";
import { useThreadListScrollAnchor } from "../threads/thread-list-scroll-anchor";
import { useThreadListShelfPreferences } from "../threads/use-thread-list-shelf-preferences";
import type {
  HomeListFilterMenuEnvironment,
  HomeListFilterMenuProject,
  HomeListViewOptions,
} from "./home-list-filter-menu";
import { HomeFilterSheet } from "./HomeFilterSheet";
import {
  buildHomeProjectScopes,
  createHomeProjectFilterMatcher,
  expandHomeProjectFilterRefs,
  homeProjectDisplayNamesByKey,
  homeProjectIconFallbacksByKey,
  type HomeProjectScope,
  type HomeProjectSortOrder,
} from "./homeThreadList";
import { createSwipeRowActivation } from "./swipe-row-activation";
import { SwipeableScrollGateProvider, useSwipeableScrollGate } from "./thread-swipe-actions";
import { resolveHomeListBottomClearance } from "./AndroidHomeFab.shared";
import { FabTopContext, useFabScroll } from "./FabScrollContext";
import { useAndroidFloatingTabs } from "../settings/appearance/AppearancePreferencesProvider";
import { holdLaunchSplashForHomeRows, settleLaunchSplashHomeRows } from "./home-launch-splash";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../layout/workspace/WorkspaceTabsContext";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { deriveHomeEmptyState } from "./home-empty-state";
import type { OpenThread } from "./HostPressurePill";
import { ThreadUndoNotice } from "./ThreadUndoNotice";
import {
  useThreadListSelection,
  type BulkThreadListHandlers,
} from "../threads/ThreadListSelectionBar";

interface HomeScreenProps {
  /** Whether this list is the one on screen; see `useHomeRouteVisible`. */
  readonly visible: boolean;
  readonly selection: ThreadSelectionState;
  readonly onSelectionChange: (
    next: ThreadSelectionState | ((current: ThreadSelectionState) => ThreadSelectionState),
  ) => void;
  readonly onHasSelectableThreadsChange?: (hasSelectableThreads: boolean) => void;
  readonly bulkActions: BulkThreadListHandlers;
  readonly onOpenThread: OpenThread;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly pendingTasks: ReadonlyArray<PendingNewTask>;
  readonly catalogState: WorkspaceState;
  readonly environments: ReadonlyArray<
    HomeListFilterMenuEnvironment & Pick<WorkspaceEnvironment, "connectionState">
  >;
  readonly excludedEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly isEnvironmentFiltered?: boolean;
  readonly hasUnfilteredThreads?: boolean;
  readonly projectFilterOptions?: ReadonlyArray<HomeListFilterMenuProject>;
  readonly selectedProjectKeys?: ReadonlyArray<string>;
  readonly hiddenProjectKeys?: ReadonlyArray<string>;
  readonly onProjectsChange?: (projectKeys: ReadonlyArray<string>) => void;
  readonly onClearEnvironmentFilter?: () => void;
  readonly onResetGrouping?: () => void;
  readonly viewOptions?: HomeListViewOptions;
  readonly searchQuery: string;
  readonly searchMessages?: boolean;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedProjectScopes: ReadonlyArray<HomeProjectScope>;
  readonly projectSortOrder: HomeProjectSortOrder;
  readonly projectGroupingMode: SidebarProjectGroupingMode;
  readonly onSearchQueryChange: (query: string) => void;
  readonly onAddConnection: () => void;
  readonly onOpenSettings: () => void;
  readonly onStartNewTask: () => void;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
  readonly onArchiveThread: (thread: EnvironmentThreadShell) => void;
  readonly onDeleteThread: (thread: EnvironmentThreadShell) => void;
  readonly onSettleThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly onSnoozeThread: (
    thread: EnvironmentThreadShell,
    snoozedUntil: string,
  ) => Promise<boolean>;
  readonly onUnsnoozeThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly onUnsettleThread: (thread: EnvironmentThreadShell) => void;
  readonly onPinThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly onUnpinThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly onSetThreadAutoSettle: (
    thread: EnvironmentThreadShell,
    enabled: boolean,
  ) => Promise<boolean>;
  readonly onMoveThread: (
    thread: EnvironmentThreadShell,
    direction: ThreadMoveDestination,
    options?: {
      readonly skipActiveReorder?: boolean;
      readonly actionableOnly?: boolean;
      readonly workingShelfEnabled?: boolean;
      readonly ignoreInboxReturns?: boolean;
    },
  ) => Promise<boolean>;
  readonly onRenameThread: (thread: EnvironmentThreadShell) => void;
  readonly onRegenerateThreadTitle: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly onSelectPendingTask: (pendingTask: PendingNewTask) => void;
  readonly onDeletePendingTask: (pendingTask: PendingNewTask) => void;
  readonly onNewThreadOnBranch: (thread: EnvironmentThreadShell) => void;
  readonly onNewThreadInProject: (project: EnvironmentProject) => void;
  readonly onPickerResolved?: (result: PickerSubmissionResult) => void;
  readonly sidebarGroupBy?: SidebarGroupBy;
  readonly sidebarTagMembershipMode?: SidebarTagMembershipMode;
  readonly tagGroupSortOrder?: "sort_order" | "recent_activity";
  readonly collapsedTagGroupKeys?: ReadonlySet<string>;
  readonly onToggleTagGroup?: (groupKey: string) => void;
  /** Pull-to-refresh: retries environments that are not connected, then settles the spinner. */
  readonly onRefresh: () => Promise<void> | void;
}

const ESTIMATED_THREAD_LIST_ROW_HEIGHT = 72;

type HomeListItem = ThreadListRowItem | ThreadListShelfSpacerItem;
// Rows away from the viewport skip their swipe actions (see
// swipe-row-activation), so render further ahead: a fast fling then reaches
// rows that are already built instead of rows still being rebuilt.
const THREAD_LIST_DRAW_DISTANCE = 1_000;

interface ListScrollTarget {
  readonly index: number;
  readonly viewOffset: number;
}

const ANDROID_LIST_TOP_SPACER_HEIGHT = 16;

/** The row at the top of the list and how far it sits from the viewport's top edge. */
function createListScrollAnchor() {
  let anchor: { readonly key: string; readonly viewOffset: number } | null = null;
  return {
    record: (state: LegendListState | undefined) => {
      const row = state?.data[state.start] as { readonly key: string } | undefined;
      if (!state || !row) return;
      // Row positions exclude the list header (the spacer below); the scroll offset includes it.
      const top = state.positionAtIndex(state.start) + ANDROID_LIST_TOP_SPACER_HEIGHT;
      anchor = { key: row.key, viewOffset: top - state.scroll };
    },
    resolve: (rows: ReadonlyArray<{ readonly key: string }>): ListScrollTarget | undefined => {
      if (!anchor) return undefined;
      const key = anchor.key;
      const index = rows.findIndex((row) => row.key === key);
      return index < 0 ? undefined : { index, viewOffset: anchor.viewOffset };
    },
  };
}

function HomeTopContentSpacer() {
  return <View style={{ height: ANDROID_LIST_TOP_SPACER_HEIGHT }} />;
}

function EmptyShelfHeader(props: { readonly label: string; readonly sidebarPane: boolean }) {
  const textToneClassName = props.sidebarPane
    ? "text-drawer-foreground-muted"
    : "text-foreground-muted";
  return (
    <View
      className={cn("min-h-8 flex-row items-center gap-2", props.sidebarPane ? "px-3" : "px-5")}
    >
      <Text
        className={cn("min-w-0 flex-1 text-xs font-t3-medium", textToneClassName)}
        numberOfLines={1}
      >
        {props.label}
      </Text>
      <Text className={cn("shrink-0 text-xs tabular-nums", textToneClassName)}>0</Text>
    </View>
  );
}

function EmptyTagGroupHeader(props: {
  readonly kind: SidebarGroupKind;
  readonly tag: TagEntity | null;
  readonly tagId: TagEntity["id"] | null;
  readonly label: string;
  readonly pinned: boolean;
  readonly sidebarPane: boolean;
  readonly onNewThreadForTag?: (tagId: TagEntity["id"]) => void;
  readonly onChooseRepositoriesForTag?: (tagId: TagEntity["id"]) => void;
  readonly onTogglePinTag?: (tag: TagEntity) => void;
  readonly onEditTag?: (tag: TagEntity) => void;
  readonly onDeleteTag?: (tag: TagEntity) => void;
}) {
  const gt = useGT();
  const mutedText = props.sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-muted";
  const mutedTint = props.sidebarPane
    ? "accent-drawer-foreground-muted"
    : "accent-foreground-muted";
  const tag = props.kind === "tag" ? props.tag : null;
  const menuActions: MenuAction[] =
    tag === null
      ? []
      : [
          ...(props.onChooseRepositoriesForTag
            ? [
                {
                  id: "choose-repositories",
                  title: gt`Choose repositories…`,
                  image: "folder.badge.plus",
                },
              ]
            : []),
          ...(props.onTogglePinTag
            ? [
                {
                  id: "pin-toggle",
                  title: props.pinned ? gt`Unpin tag` : gt`Pin tag`,
                  image: props.pinned ? "pin.slash" : "pin",
                },
              ]
            : []),
          ...(props.onEditTag ? [{ id: "edit", title: gt`Edit tag`, image: "pencil" }] : []),
          ...(props.onDeleteTag
            ? [
                {
                  id: "delete",
                  title: gt`Delete tag`,
                  image: "trash",
                  attributes: { destructive: true },
                },
              ]
            : []),
        ];
  const rowContent = (
    <View className="min-h-10 flex-1 flex-row items-center gap-2 pr-2 android:min-h-[48px]">
      {tag !== null ? (
        <TagGlyph icon={tag.icon} color={tag.color} size={14} tintColorClassName={mutedTint} />
      ) : props.kind === "scratch" ? (
        <SymbolView name="text.bubble" size={14} tintColorClassName={mutedTint} type="monochrome" />
      ) : (
        <SymbolView name="folder" size={14} tintColorClassName={mutedTint} type="monochrome" />
      )}
      <Text
        className={cn(
          "min-w-0 flex-1 text-base font-t3-medium",
          props.sidebarPane ? "text-drawer-foreground" : "text-foreground",
        )}
        numberOfLines={1}
      >
        {props.label}
      </Text>
      {props.pinned ? (
        <SymbolView name="pin" size={11} tintColorClassName={mutedTint} type="monochrome" />
      ) : null}
      <Text className={cn("shrink-0 text-xs tabular-nums", mutedText)}>0</Text>
    </View>
  );

  return (
    <View
      className={cn("mt-2 flex-row items-center", props.sidebarPane ? "pl-3 pr-2" : "pl-5 pr-4")}
    >
      {menuActions.length > 0 && tag !== null ? (
        <Menu
          accessibilityLabel={gt`Tag actions for ${{ tag: props.label }}`}
          actions={menuActions}
          longPressAccessibilityLabel={gt`More actions`}
          onPressAction={({ nativeEvent }) => {
            if (nativeEvent.event === "choose-repositories")
              props.onChooseRepositoriesForTag?.(tag.id);
            else if (nativeEvent.event === "pin-toggle") props.onTogglePinTag?.(tag);
            else if (nativeEvent.event === "edit") props.onEditTag?.(tag);
            else if (nativeEvent.event === "delete") props.onDeleteTag?.(tag);
          }}
          shouldOpenOnLongPress
          className="flex-1"
        >
          {rowContent}
        </Menu>
      ) : (
        rowContent
      )}
      {props.kind === "tag" && props.tagId !== null && props.onNewThreadForTag ? (
        <Pressable
          accessibilityLabel={gt`New thread in ${{ tag: props.label }}`}
          accessibilityRole="button"
          className="h-10 w-8 items-center justify-center android:h-[48px] android:w-[48px]"
          onPress={() => props.onNewThreadForTag?.(props.tagId!)}
          style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
        >
          <SymbolView name="plus" size={14} tintColorClassName={mutedTint} type="monochrome" />
        </Pressable>
      ) : null}
    </View>
  );
}

function HomeScrollView(props: ComponentProps<typeof ScrollView>) {
  const primaryColumn = use(NativePrimaryColumnContext);
  const sidebarSurface = usePaneRole() === "sidebar" && primaryColumn !== null;
  if (Platform.OS !== "ios") return <ScrollView {...props} />;

  // Register the scroll view explicitly; layout and header siblings hide it from UIKit.
  return (
    <ScrollViewMarker style={{ flex: 1 }}>
      <ScrollView
        {...props}
        // UIKit's scroll-edge material needs the scroll view's own surface color.
        className={cn(props.className, sidebarSurface ? "bg-drawer" : "bg-screen")}
      />
    </ScrollViewMarker>
  );
}

function renderHomeScrollView(props: ScrollViewProps) {
  // The list passes its content and ref in these props; keep the marker inside the real ScrollView.
  return <HomeScrollView {...props} />;
}

export function HomeScreen(props: HomeScreenProps) {
  const t = useUiTranslation();
  const gt = useGT();
  const rowLayout = useThreadRowLayout();
  const threadSwipes = useThreadSwipes();
  const m = useMessages();
  const usesNativeWorkspaceColumns = useNativeWorkspaceColumnsSupported();
  const workspace = useWorkspaceTabControls();
  const threadsTab = useWorkspaceTabsSelector((state) => state.tabs.threads);
  const [initialScrollOffset] = useState(() => workspace?.getScrollOffset("threads") ?? 0);
  const [scrollAnchor] = useState(createListScrollAnchor);
  const primaryColumn = use(NativePrimaryColumnContext);
  const sidebarSurface = usePaneRole() === "sidebar" && primaryColumn !== null;
  const contentBackground = sidebarSurface ? "bg-drawer" : "bg-screen";
  const containerClassName = cn("flex-1", contentBackground);
  const [scopeFilterSheetOpen, setScopeFilterSheetOpen] = useState(false);
  const columnMetrics = useNativeColumnLayoutMetrics();
  const activeNewTask = useActiveNewTask();
  const sidebarRowThreadKey = useSidebarRowThreadKey(primaryColumn?.selectedThreadKey ?? null);
  const selectedThreadKey = activeNewTask ? null : sidebarRowThreadKey;
  const fullSwipeWidth = primaryColumn && columnMetrics ? columnMetrics.width - 20 : undefined;
  const queuedThreadKeys = useQueuedThreadKeys();
  const openSwipeableRef = useRef<SwipeableMethods | null>(null);
  const homeScrollGesture = useNativeGesture();
  const [refreshing, setRefreshing] = useState(false);
  const handleRefresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    void Promise.resolve(props.onRefresh()).finally(() => setRefreshing(false));
  };
  const insets = useSafeAreaInsets();
  const contentTopInset = useContentTopInset();
  const emptyTopInset = useWorkspaceListEmptyTopInset();
  const fabTop = use(FabTopContext);
  const floatingTabsEnabled = useAndroidFloatingTabs();
  const screenMetrics = useNativeLayoutMetrics();
  const contentSideInsets = usesNativeWorkspaceColumns
    ? (columnMetrics ?? screenMetrics)?.safeArea
    : undefined;
  // Wide Android lists need reading-width gutters to clear edges and camera cutouts.
  const { width: windowWidth } = useWindowDimensions();
  const androidListGutter =
    Platform.OS === "android"
      ? deriveCenteredContentHorizontalPadding({
          viewportWidth: windowWidth,
          maxContentWidth: ANDROID_READING_MAX_WIDTH,
          minimumPadding: 0,
        })
      : 0;
  const iosBottomClearance = Math.max(
    columnMetrics?.safeArea.bottom ?? insets.bottom,
    24,
    workspace?.bottomClearance ?? 0,
  );
  const searchEnvironmentIds =
    props.selectedEnvironmentId === null
      ? props.environments
          .filter((environment) => environment.connectionState === "connected")
          .map((environment) => environment.environmentId)
      : props.environments.some(
            (environment) =>
              environment.environmentId === props.selectedEnvironmentId &&
              environment.connectionState === "connected",
          )
        ? [props.selectedEnvironmentId]
        : [];
  const handleSwipeableWillOpen = (methods: SwipeableMethods) => {
    if (openSwipeableRef.current !== methods) {
      openSwipeableRef.current?.close();
      openSwipeableRef.current = methods;
    }
  };

  const handleSwipeableClose = (methods: SwipeableMethods) => {
    if (openSwipeableRef.current === methods) {
      openSwipeableRef.current = null;
    }
  };

  const handleScrollBeginDrag = () => {
    openSwipeableRef.current?.close();
  };
  const openThreadPullRequests = useOpenThreadPullRequests();
  const openThreadBesideMain = useOpenThreadBesideMain();
  const handleOpenInSidePanel = (thread: EnvironmentThreadShell) => {
    openSwipeableRef.current?.close();
    openThreadBesideMain?.open({
      environmentId: String(thread.environmentId),
      threadId: String(thread.id),
    });
  };
  const handleOpenThreadPullRequests = (
    thread: EnvironmentThreadShell,
    pr: ThreadPrPresentation,
  ) => {
    openSwipeableRef.current?.close();
    openThreadPullRequests(thread, pr);
  };
  const onFabScroll = useFabScroll();
  const listRef = useRef<LegendListRef>(null);
  const searchMode = threadsTab?.searchMode;
  const restoredOffset = threadsTab?.scrollOffset;
  useSearchScrollRestoration(searchMode, () => {
    if (restoredOffset === undefined) return;
    void listRef.current?.scrollToOffset({
      offset: restoredOffset - contentTopInset,
      animated: false,
    });
  });
  const swipeRowActivation = createSwipeRowActivation();
  const activateVisibleRows = (rows: ReadonlyArray<HomeListItem>) => {
    const state = listRef.current?.getState();
    if (state === undefined || !(state.end >= 0)) return;
    swipeRowActivation.activate(
      rows.slice(Math.max(0, state.start - 2), state.end + 3).map((row) => row.key),
    );
  };
  // Status-bar, accessibility and programmatic scrolls bypass the gate; activate visible rows after settling.
  const activationTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the row activation timer on unmount
  useEffect(() => () => clearTimeout(activationTimerRef.current), []);
  const hasSearchQuery = props.searchQuery.trim().length > 0;
  const handleListScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    onFabScroll?.(event);
    // A shrinking result list clamps the offset; keep the pre-search position for the list's remount.
    if (!hasSearchQuery) {
      workspace?.recordScrollOffset(
        "threads",
        Math.max(0, event.nativeEvent.contentOffset.y + contentTopInset),
      );
      if (Platform.OS === "android") scrollAnchor.record(listRef.current?.getState());
    }
    clearTimeout(activationTimerRef.current);
    activationTimerRef.current = setTimeout(
      () => activateVisibleRows(listRef.current?.getState().data ?? []),
      200,
    );
  };
  const trackListTouches = (event: GestureResponderEvent, started: boolean) => {
    const { changedTouches, touches } = event.nativeEvent;
    swipeRowActivation.trackTouches(
      started ? changedTouches.map((touch) => String(touch.identifier)) : [],
      touches.map((touch) => String(touch.identifier)),
    );
  };
  const { swipeEnabled, scrollGateHandlers } = useSwipeableScrollGate({
    onScroll: handleListScroll,
    onScrollBeginDrag: handleScrollBeginDrag,
  });

  const { projects, selectedEnvironmentId, projectGroupingMode } = props;
  const projectScopes = useMemo(
    () =>
      buildHomeProjectScopes(
        {
          projects,
          environmentId: selectedEnvironmentId,
          projectGroupingMode,
        },
        m,
      ),
    [projects, selectedEnvironmentId, projectGroupingMode, m],
  );
  const projectIconFallbacksByKey = useMemo(
    () => homeProjectIconFallbacksByKey(projectScopes),
    [projectScopes],
  );
  const projectByKey = (() => {
    const map = new Map<string, EnvironmentProject>();
    for (const project of props.projects) {
      map.set(scopedProjectKey(project.environmentId, project.id), project);
    }
    return map;
  })();

  const { selectedProjectScopes } = props;
  const projectRefs = useMemo(
    () => expandHomeProjectFilterRefs(selectedProjectScopes, projects, props.threads),
    [selectedProjectScopes, projects, props.threads],
  );
  const matchesProjectScope = useMemo(
    () => createHomeProjectFilterMatcher(selectedProjectScopes, projects),
    [selectedProjectScopes, projects],
  );
  // One selected project scope drives folder grouping; several selections show every folder.
  const v2ScopedProjectGroup =
    selectedProjectScopes.length === 1 ? (selectedProjectScopes[0] ?? null) : null;
  const projectDisplayNameByKey = useMemo(
    () => homeProjectDisplayNamesByKey(projects, projectScopes),
    [projects, projectScopes],
  );
  const v2ProjectTitleByProjectKey = projectDisplayNameByKey;
  const environmentLabelsById = useSavedEnvironmentLabels();
  const {
    search: threadSearch,
    searchMatches: threadSearchMatchByKey,
    projectTitleByKey: searchProjectTitleByKey,
    environmentLabelById: searchEnvironmentLabelById,
  } = useThreadListSearchMatches({
    threads: props.threads,
    projects: props.projects,
    projectDisplayNameByKey,
    environmentLabelsById,
    environmentIds: props.searchMessages === false ? [] : searchEnvironmentIds,
    projectRefs,
    query: props.searchQuery,
  });
  const handleSettleThread = props.onSettleThread;
  const handleSnoozeThread = props.onSnoozeThread;
  const handleUnsnoozeThread = props.onUnsnoozeThread;
  const handlePinThread = props.onPinThread;
  const onMoveThread = props.onMoveThread;
  const handleUnpinThread = props.onUnpinThread;
  const handleSetThreadAutoSettle = props.onSetThreadAutoSettle;
  const handleRegenerateThreadTitle = props.onRegenerateThreadTitle;
  const handleRenameThread = props.onRenameThread;
  const handleDeleteThread = props.onDeleteThread;
  const handleUnsettleThread = props.onUnsettleThread;
  const [noticeClearance, setNoticeClearance] = useState(0);
  const [settledVisibleCount, setSettledVisibleCount] = useState(THREAD_LIST_SETTLED_INITIAL_COUNT);
  const settledResetKey = JSON.stringify([
    props.selectedEnvironmentId,
    selectedProjectScopes.map((scope) => scope.key),
    props.searchQuery.trim(),
  ]);
  const [lastSettledResetKey, setLastSettledResetKey] = useState(settledResetKey);
  if (lastSettledResetKey !== settledResetKey) {
    setLastSettledResetKey(settledResetKey);
    setSettledVisibleCount(THREAD_LIST_SETTLED_INITIAL_COUNT);
  }
  const showMoreSettled = () =>
    setSettledVisibleCount((count) => count + THREAD_LIST_SETTLED_PAGE_COUNT);
  const {
    loaded: shelfPreferencesLoaded,
    settledShelfExpanded,
    snoozedShelfExpanded,
    workingShelfEnabled,
    workingShelfExpanded,
    boringSidebarMultilineRows,
    sidebarGroupBy: prefSidebarGroupBy,
    sidebarTagMembershipMode: prefSidebarTagMembershipMode,
    tagGroupSortOrder: prefTagGroupSortOrder,
    collapsedProjectFolderKeys,
    collapsedTagGroupKeys: prefCollapsedTagGroupKeys,
    toggleSettledShelf,
    toggleSnoozedShelf,
    toggleWorkingShelf,
    toggleProjectFolder,
    toggleTagGroup: prefToggleTagGroup,
  } = useThreadListShelfPreferences();
  const sidebarGroupBy = props.sidebarGroupBy ?? prefSidebarGroupBy;
  const sidebarTagMembershipMode = props.sidebarTagMembershipMode ?? prefSidebarTagMembershipMode;
  const tagGroupSortOrder = props.tagGroupSortOrder ?? prefTagGroupSortOrder;
  const collapsedTagGroupKeys = props.collapsedTagGroupKeys ?? prefCollapsedTagGroupKeys;
  const toggleTagGroup = props.onToggleTagGroup ?? prefToggleTagGroup;
  const triageEnabled = useMobileSidebarTriageEnabled();
  const actionableFilterActive = useMobileActionableFilterActive();
  const actionableOnly = triageEnabled && actionableFilterActive;
  const [triageCollapsedTagGroupKeys, setTriageCollapsedTagGroupKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [wasActionableOnly, setWasActionableOnly] = useState(actionableOnly);
  if (wasActionableOnly !== actionableOnly) {
    setWasActionableOnly(actionableOnly);
    if (actionableOnly) {
      setTriageCollapsedTagGroupKeys(new Set());
    }
  }
  const effectiveCollapsedTagGroupKeys = actionableOnly
    ? triageCollapsedTagGroupKeys
    : collapsedTagGroupKeys;
  const effectiveToggleTagGroup = (groupKey: string) => {
    if (actionableOnly) {
      setTriageCollapsedTagGroupKeys((current) => {
        const next = new Set(current);
        if (!next.delete(groupKey)) next.add(groupKey);
        return next;
      });
      return;
    }
    toggleTagGroup(groupKey);
  };
  const isGrouped = sidebarGroupBy !== "none";
  const effectiveWorkingShelfEnabled = workingShelfEnabled && !isGrouped;
  const handleMoveThread = useStableCallback(
    (thread: EnvironmentThreadShell, direction: ThreadMoveDestination) =>
      onMoveThread(thread, direction, {
        actionableOnly,
        workingShelfEnabled: actionableOnly
          ? isGrouped || workingShelfEnabled
          : effectiveWorkingShelfEnabled,
        ignoreInboxReturns: isGrouped,
      }),
  );
  const tagRegistry = useMergedTagRegistry();
  const updateTag = useAtomCommand(tagEnvironment.updateTag, { reportFailure: false });
  const deleteTag = useAtomCommand(tagEnvironment.deleteTag, { reportFailure: false });
  const [pickerLaunch, setPickerLaunch] = useState<TagPickerLaunchState | null>(null);
  const [editingTag, setEditingTag] = useState<TagEntity | null>(null);
  const tagEditRepositoryUsage = useRepositoryUsage(editingTag !== null);
  const {
    projectFolders,
    scopeByKey: folderScopeByKey,
    preferredProjectKey: preferredFolderProjectKey,
    toggleShowAll: toggleProjectFolderShowAll,
    resolveNewThreadProject,
  } = useThreadListProjectFolders({
    enabled: false,
    projectScopes,
    threads: props.threads,
    filterScope: v2ScopedProjectGroup,
    collapsedKeys: collapsedProjectFolderKeys,
    selectedThreadKey,
  });
  const { buildGroupedProjection, toggleShowAll: toggleTagGroupShowAll } = useThreadListTagGroups({
    groupBy: sidebarGroupBy,
    membershipMode: sidebarTagMembershipMode,
    tagGroupSortOrder,
    projects: props.projects,
    tagRegistry,
    collapsedKeys: effectiveCollapsedTagGroupKeys,
    selectedThreadKey,
    hideEmptyPinnedTags: actionableOnly,
    preserveThreadOrder: actionableOnly,
  });
  const now = useThreadListNow(props.threads);
  const listEnvironments = useAtomValue(threadListEnvironmentsAtom);
  const {
    providersByEnvironmentId,
    machineByEnvironmentId,
    settlementEnvironmentIds,
    snoozeEnvironmentIds,
    snoozePresetsByEnvironmentId,
    pinningEnvironmentIds,
    autoSettleOptOutEnvironmentIds,
    pinReorderEnvironmentIds,
    activeReorderEnvironmentIds,
    titleRegenerationEnvironmentIds,
  } = listEnvironments;
  const pickerEnvironments = props.environments.map((env) => ({
    environmentId: env.environmentId,
    label: env.label,
    connected: env.connectionState === "connected",
    machineKind: machineByEnvironmentId.get(env.environmentId) ?? "server",
  }));
  const handlePickerResolved = (result: PickerSubmissionResult) => {
    if (props.onPickerResolved) {
      props.onPickerResolved(result);
    } else {
      props.onNewThreadInProject(result.project);
    }
  };
  const startTagQuickThread = useTagQuickStart({
    projects: props.projects,
    tagRegistry,
    environments: pickerEnvironments,
    selectedEnvironmentId: props.selectedEnvironmentId,
    onOpenPicker: setPickerLaunch,
    onResolved: handlePickerResolved,
  });
  const rowPermissionsByEnvironmentId = useAtomValue(threadRowPermissionsAtom);
  const { locale: snoozeMenuLocale, presetsByEnvironment: resolvedSnoozePresets } =
    useThreadListSnoozePresets(snoozePresetsByEnvironmentId, now);
  const resolveProviderInstance = useThreadRowProviderInstanceResolver(providersByEnvironmentId);
  const pendingOrder = usePendingThreadOrder();
  const effectiveSettlementEnvironmentIds = useMemo(
    () =>
      props.excludedEnvironmentIds && props.excludedEnvironmentIds.size > 0
        ? new Set(
            filterVisibleEnvironmentIds(
              [...settlementEnvironmentIds],
              props.excludedEnvironmentIds,
            ),
          )
        : settlementEnvironmentIds,
    [props.excludedEnvironmentIds, settlementEnvironmentIds],
  );
  const {
    layout: threadListLayout,
    items: threadListItems,
    contentOnlyThreadKeys,
    olderSettledShelf,
    olderSettledFailed,
  } = useThreadList({
    threads: props.threads,
    pendingTasks: props.pendingTasks,
    environmentId: props.selectedEnvironmentId,
    projectRefs,
    matchesProjectScope,
    searchQuery: props.searchQuery,
    searchMatches: threadSearchMatchByKey,
    projectTitleByKey: searchProjectTitleByKey,
    ...(searchEnvironmentLabelById === undefined
      ? {}
      : { environmentLabelById: searchEnvironmentLabelById }),
    settlementEnvironmentIds: effectiveSettlementEnvironmentIds,
    snoozeEnvironmentIds,
    pinReorderEnvironmentIds,
    activeReorderEnvironmentIds,
    queuedThreadKeys,
    settledLimit: settledVisibleCount,
    now,
    pendingOrder,
    shelfPreferencesLoaded,
    workingShelfEnabled: effectiveWorkingShelfEnabled,
    workingShelfExpanded,
    actionableOnly,
    projectFolders,
    buildGroupedProjection,
    snoozedShelfExpanded,
    settledShelfExpanded,
    selectedThreadKey,
  });
  // Called as `props.onSelectThread(...)`, the compiler would cache this handler on the whole
  // props object, which is new on every render of Home's parent.
  const { onSelectThread, onNewThreadInProject } = props;
  // A row listed for a message match opens the thread at that message, by
  // tap or by shortcut.
  const selectThread = (thread: EnvironmentThreadShell) => {
    const key = threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id });
    const messageId = contentOnlyThreadKeys.has(key)
      ? threadSearchMatchByKey.get(key)?.messageId
      : undefined;
    if (messageId) {
      requestThreadMessageJump(scopedThreadKey(thread.environmentId, thread.id), messageId);
    }
    onSelectThread(thread);
  };
  const visibleThreads = threadListItems.flatMap((item) =>
    item.type === "list-thread" ? [item.item.thread] : [],
  );
  const hasVisibleThreads = visibleThreads.length > 0;
  const { onHasSelectableThreadsChange } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors filtered visible thread availability up to HomeRouteScreen's Android header filter menu
  useEffect(() => {
    onHasSelectableThreadsChange?.(hasVisibleThreads);
  }, [hasVisibleThreads, onHasSelectableThreadsChange]);
  const { selectionMode, selectedThreadKeys, startSelection, toggleSelection, selectionBar } =
    useThreadListSelection({
      selection: props.selection,
      onSelectionChange: props.onSelectionChange,
      visibleThreads,
      active: props.visible,
      now,
      listEnvironments,
      rowPermissionsByEnvironmentId,
      resolvedSnoozePresets,
      queuedThreadKeys,
      actions: props.bulkActions,
      onBeforeEnterSelection: () => openSwipeableRef.current?.close(),
    });
  const homeListItems = insertThreadListShelfSpacer(threadListItems);
  const hasPinnedEmptyTag =
    sidebarGroupBy === "tag" && tagRegistry.tags.some((tag) => tag.pinnedAt !== null);
  const hasAnyThreads =
    props.hasUnfilteredThreads === true ||
    props.threads.some((thread) => thread.archivedAt === null) ||
    props.pendingTasks.length > 0 ||
    threadListLayout.settledCount > 0 ||
    hasPinnedEmptyTag;
  const listPaddingBottom = Math.max(
    noticeClearance,
    Platform.OS === "ios"
      ? iosBottomClearance
      : floatingTabsEnabled && workspace
        ? workspace.bottomClearance
        : resolveHomeListBottomClearance(
            workspace?.bottomClearance,
            Math.max(insets.bottom, 16, (fabTop ?? 0) + 12),
          ),
  );
  const listMounted = hasAnyThreads && (Platform.OS !== "android" || threadListItems.length > 0);
  // Android unmounts the list for an empty search. A remount measures rows afresh, so a pixel
  // offset drifts; anchor on the row that was at the top when returning to the unfiltered list.
  const [lastListMounted, setLastListMounted] = useState(listMounted);
  const [remountScrollIndex, setRemountScrollIndex] = useState<ListScrollTarget | undefined>();
  if (lastListMounted !== listMounted) {
    setLastListMounted(listMounted);
    setRemountScrollIndex(
      listMounted && Platform.OS === "android" && !hasSearchQuery
        ? scrollAnchor.resolve(homeListItems)
        : undefined,
    );
  }
  const shelfAnchor = useThreadListShelfAnchor({
    listRef,
    listMounted,
    estimatedItemSize: ESTIMATED_THREAD_LIST_ROW_HEIGHT,
    nativeTopInset: Platform.OS === "ios" ? contentTopInset : 0,
    paddingBottom: listPaddingBottom,
    hasShelves: homeListItems !== threadListItems,
  });
  const { bindContainer, maintainVisibleContentPosition } = useThreadListScrollAnchor(
    homeListItems,
    props.visible &&
      !hasSearchQuery &&
      (searchMode === undefined || searchMode === "resting") &&
      pendingOrder === null &&
      activeNewTask === null &&
      shelfPreferencesLoaded,
    props.selectedEnvironmentId,
    v2ScopedProjectGroup?.key ?? null,
    () => listRef.current?.getState(),
  );
  const jumpHintByKey = useThreadJumpShortcuts(
    threadListItems,
    props.visible,
    selectThread,
    props.onSelectPendingTask,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the list's visible range after commit to enable swipe gestures on those rows
  useEffect(() => {
    if (swipeEnabled) activateVisibleRows(homeListItems);
  }, [activateVisibleRows, homeListItems, swipeEnabled]);

  const homeItemsAreEqual = (previous: HomeListItem, item: HomeListItem): boolean => {
    if (previous.type === "list-shelf-spacer" && item.type === "list-shelf-spacer") {
      return true;
    }
    if (isThreadListRowItem(previous) && isThreadListRowItem(item)) {
      return threadListRowsAreEqual(previous, item);
    }
    return false;
  };

  const renderV2Item = ({ item }: { readonly item: HomeListItem }) => {
    // Pending rows place their own hint, below the section divider they may start with.
    const jumpHint = item.type === "list-pending" ? undefined : jumpHintByKey?.get(item.key);
    // Always a fragment, so the hint coming and going never remounts the row under it.
    return (
      <>
        {renderV2Row(item)}
        {jumpHint ? <ThreadJumpHintBadge label={jumpHint} /> : null}
      </>
    );
  };
  const renderV2Row = (item: HomeListItem) => {
    if (item.type === "list-shelf-spacer") {
      return <ThreadListShelfSpacer store={shelfAnchor.store} />;
    }
    if (item.type === "list-pending") {
      const pendingScopeKey = scopedProjectKey(
        item.pendingTask.environmentId,
        item.pendingTask.projectId,
      );
      return (
        <ThreadListPendingRow
          pane={sidebarSurface ? "sidebar" : "screen"}
          pendingTask={item.pendingTask}
          rowLayout={rowLayout}
          selected={
            activeNewTask?.pendingKey === item.pendingTask.key ||
            (item.pendingTask.kind === "pending" &&
              scopedThreadKey(item.pendingTask.environmentId, item.pendingTask.message.threadId) ===
                selectedThreadKey)
          }
          project={projectByKey.get(pendingScopeKey) ?? null}
          projectTitle={v2ProjectTitleByProjectKey.get(pendingScopeKey)}
          projectDisplayName={projectDisplayNameByKey.get(pendingScopeKey) ?? null}
          projectIconFallbacks={projectIconFallbacksByKey.get(pendingScopeKey)}
          environmentLabel={
            environmentLabelsById.size > 1
              ? (environmentLabelsById.get(item.pendingTask.environmentId) ?? null)
              : null
          }
          environmentMachine={machineByEnvironmentId.get(item.pendingTask.environmentId)}
          showPendingDivider={item.showPendingDivider}
          jumpHint={jumpHintByKey?.get(item.key)}
          showTrailingDivider={item.showTrailingDivider}
          onSelectPendingTask={props.onSelectPendingTask}
          onDeletePendingTask={props.onDeletePendingTask}
          fullSwipeWidth={fullSwipeWidth}
          onSwipeableClose={handleSwipeableClose}
          onSwipeableWillOpen={handleSwipeableWillOpen}
          simultaneousSwipeGesture={homeScrollGesture}
          activationKey={item.key}
        />
      );
    }
    if (item.type === "list-tag-group" || item.type === "list-tag-group-more") {
      if (item.type === "list-tag-group" && item.totalCount === 0) {
        return (
          <EmptyTagGroupHeader
            kind={item.kind}
            tag={item.tag}
            tagId={item.tagId}
            label={item.label}
            pinned={item.pinned}
            sidebarPane={sidebarSurface}
            onNewThreadForTag={(tagId) => startTagQuickThread(tagId)}
            onChooseRepositoriesForTag={(tagId) =>
              startTagQuickThread(tagId, { forcePicker: true })
            }
            onTogglePinTag={(tag) => {
              void updateTag({
                id: tag.id,
                pinnedAt: tag.pinnedAt === null ? IsoDateTime.make(new Date().toISOString()) : null,
              });
            }}
            onEditTag={(tag) => setEditingTag(tag)}
            onDeleteTag={(tag) => {
              const boundRepoCount = tagRegistry.repositoryKeysByTagId.get(tag.id)?.length ?? 0;
              Dialog.confirm({
                title: gt`Delete tag “${{ name: tag.name }}”?`,
                message:
                  boundRepoCount > 0
                    ? gt`This will unbind ${{ count: boundRepoCount }} repositories. Threads and code will not be deleted.`
                    : gt`Threads and code will not be deleted.`,
                confirmText: gt`Delete`,
                cancelText: gt`Cancel`,
                destructive: true,
                onConfirm: () => {
                  void deleteTag({ id: tag.id });
                },
              });
            }}
          />
        );
      }
      return renderThreadListTagGroupRow({
        item,
        onToggle: effectiveToggleTagGroup,
        onToggleShowAll: toggleTagGroupShowAll,
        onNewThreadForTag: (tagId) => startTagQuickThread(tagId),
        onChooseRepositoriesForTag: (tagId) => startTagQuickThread(tagId, { forcePicker: true }),
        onTogglePinTag: (tag) => {
          void updateTag({
            id: tag.id,
            pinnedAt: tag.pinnedAt === null ? IsoDateTime.make(new Date().toISOString()) : null,
          });
        },
        onEditTag: (tag) => setEditingTag(tag),
        onDeleteTag: (tag) => {
          const boundRepoCount = tagRegistry.repositoryKeysByTagId.get(tag.id)?.length ?? 0;
          Dialog.confirm({
            title: gt`Delete tag “${{ name: tag.name }}”?`,
            message:
              boundRepoCount > 0
                ? gt`This will unbind ${{ count: boundRepoCount }} repositories. Threads and code will not be deleted.`
                : gt`Threads and code will not be deleted.`,
            confirmText: gt`Delete`,
            cancelText: gt`Cancel`,
            destructive: true,
            onConfirm: () => {
              void deleteTag({ id: tag.id });
            },
          });
        },
        pane: sidebarSurface ? "sidebar" : "screen",
      });
    }
    if (item.type === "list-project-folder" || item.type === "list-project-folder-more") {
      return renderThreadListProjectFolderRow({
        item,
        scopeByKey: folderScopeByKey,
        resolveNewThreadProject: (scope) =>
          resolveNewThreadProject(
            scope,
            (id) => rowPermissionsByEnvironmentId.get(id)?.canOperateThread ?? false,
          ),
        onNewThreadInProject,
        onToggle: toggleProjectFolder,
        onToggleShowAll: toggleProjectFolderShowAll,
        pane: sidebarSurface ? "sidebar" : "screen",
      });
    }
    if (item.type === "list-working-shelf") {
      if (item.count === 0) {
        return <EmptyShelfHeader label={gt`Working`} sidebarPane={sidebarSurface} />;
      }
      return (
        <ThreadListWorkingShelfHeader
          count={item.count}
          disabled={item.disabled}
          expanded={item.expanded}
          onToggle={toggleWorkingShelf}
          pane={sidebarSurface ? "sidebar" : "screen"}
        />
      );
    }
    if (item.type === "list-snoozed-shelf") {
      if (item.count === 0) {
        return <EmptyShelfHeader label={gt`Snoozed`} sidebarPane={sidebarSurface} />;
      }
      return (
        <ThreadListSnoozedShelfHeader
          count={item.count}
          disabled={item.disabled}
          expanded={item.expanded}
          onToggle={toggleSnoozedShelf}
          pane={sidebarSurface ? "sidebar" : "screen"}
        />
      );
    }
    if (item.type === "list-settled-shelf") {
      if (item.count === 0) {
        return <EmptyShelfHeader label={gt`Settled`} sidebarPane={sidebarSurface} />;
      }
      return (
        <ThreadListSettledShelfHeader
          count={item.count}
          disabled={item.disabled}
          expanded={item.expanded}
          onToggle={toggleSettledShelf}
          pane={sidebarSurface ? "sidebar" : "screen"}
        />
      );
    }
    const thread = item.item.thread;
    const threadKey = scopedThreadKey(thread.environmentId, thread.id);
    const threadProject =
      projectByKey.get(scopedProjectKey(thread.environmentId, thread.projectId)) ?? null;
    const rowPermissions =
      rowPermissionsByEnvironmentId.get(thread.environmentId) ?? DEFAULT_THREAD_ROW_PERMISSIONS;
    return (
      <ThreadListRow
        threadSwipes={threadSwipes}
        rowLayout={rowLayout}
        folderRowsMultiline={boringSidebarMultilineRows}
        pane={sidebarSurface ? "sidebar" : "screen"}
        isScratchThread={threadProject?.isScratch === true}
        secondaryTags={
          sidebarTagMembershipMode === "single" &&
          item.item.secondaryTagIds !== undefined &&
          item.item.secondaryTagIds.length > 0
            ? item.item.secondaryTagIds.flatMap((id) => {
                const tag = tagRegistry.activeTagsById.get(id);
                return tag
                  ? [{ id: tag.id, name: tag.name, color: tag.color, icon: tag.icon ?? null }]
                  : [];
              })
            : undefined
        }
        selected={threadKey === selectedThreadKey}
        selectionMode={selectionMode}
        multiSelected={selectedThreadKeys.has(threadKey)}
        onStartMultiSelect={startSelection}
        onToggleMultiSelect={toggleSelection}
        fullSwipeWidth={fullSwipeWidth}
        onNewThreadOnBranch={props.onNewThreadOnBranch}
        thread={thread}
        variant={item.item.variant}
        hasQueuedMessages={item.hasQueuedMessages}
        snoozed={item.item.snoozed}
        pinned={item.item.pinned}
        wokeAt={item.item.wokeAt}
        snoozePresetMinute={item.snoozePresetMinute}
        resolvedSnoozePresets={
          item.snoozePresetMinute === undefined
            ? undefined
            : resolvedSnoozePresets.get(thread.environmentId)
        }
        snoozeWakeLabelText={item.snoozeWakeLabelText}
        timeLabel={item.timeLabel}
        showTrailingDivider={item.showTrailingDivider}
        project={projectByKey.get(scopedProjectKey(thread.environmentId, thread.projectId)) ?? null}
        projectDisplayName={
          projectDisplayNameByKey.get(scopedProjectKey(thread.environmentId, thread.projectId)) ??
          null
        }
        projectIconFallbacks={projectIconFallbacksByKey.get(
          scopedProjectKey(thread.environmentId, thread.projectId),
        )}
        providerInstance={resolveProviderInstance(thread)}
        providers={providersByEnvironmentId.get(thread.environmentId)}
        environmentLabel={
          environmentLabelsById.size > 1
            ? (environmentLabelsById.get(thread.environmentId) ?? null)
            : null
        }
        environmentMachine={machineByEnvironmentId.get(thread.environmentId)}
        searchMatch={
          // Only rows listed for their messages show one and open at it.
          contentOnlyThreadKeys.has(
            threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
          )
            ? threadSearchMatchByKey.get(
                threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
              )
            : undefined
        }
        searchQuery={threadSearch.query}
        onSelectThread={selectThread}
        onOpenInSidePanel={
          openThreadBesideMain?.canOpen({
            environmentId: String(thread.environmentId),
            threadId: String(thread.id),
          })
            ? handleOpenInSidePanel
            : undefined
        }
        onOpenThreadPullRequests={handleOpenThreadPullRequests}
        onDeleteThread={handleDeleteThread}
        onArchiveThread={props.onArchiveThread}
        onRenameThread={handleRenameThread}
        onRegenerateThreadTitle={handleRegenerateThreadTitle}
        titleRegenerationSupported={titleRegenerationEnvironmentIds.has(thread.environmentId)}
        canOperateThread={rowPermissions.canOperateThread}
        triageOnly={rowPermissions.triageOnly}
        canShareWithGuest={rowPermissions.canShareWithGuest}
        canMoveThreads={rowPermissions.canMoveThreads}
        settlementSupported={settlementEnvironmentIds.has(thread.environmentId)}
        onSettleThread={handleSettleThread}
        snoozeSupported={snoozeEnvironmentIds.has(thread.environmentId)}
        snoozePresets={snoozePresetsByEnvironmentId.get(thread.environmentId)}
        pinningSupported={pinningEnvironmentIds.has(thread.environmentId)}
        autoSettleOptOutSupported={autoSettleOptOutEnvironmentIds.has(thread.environmentId)}
        reorderSupported={item.reorderSupported}
        canMoveUp={item.canMoveUp}
        canMoveDown={item.canMoveDown}
        moveUpDestination={item.moveUpDestination}
        moveDownDestination={item.moveDownDestination}
        onSnoozeThread={handleSnoozeThread}
        onUnsnoozeThread={handleUnsnoozeThread}
        onUnsettleThread={handleUnsettleThread}
        onPinThread={handlePinThread}
        onUnpinThread={handleUnpinThread}
        onSetThreadAutoSettle={handleSetThreadAutoSettle}
        onMoveThread={handleMoveThread}
        onSwipeableClose={handleSwipeableClose}
        onSwipeableWillOpen={handleSwipeableWillOpen}
        simultaneousSwipeGesture={homeScrollGesture}
        activationKey={item.key}
      />
    );
  };
  const v2KeyExtractor = (item: HomeListItem) => item.key;

  // extraData changes invalidate every visible row; put reorder support and the minute clock on items to limit updates.
  const v2ExtraData = {
    jumpHintByKey,
    snoozeMenuLocale,
    activeNewTask,
    projectByKey,
    projectIconFallbacksByKey,
    projectTitleByProjectKey: v2ProjectTitleByProjectKey,
    providersByEnvironmentId,
    machineByEnvironmentId,
    settlementEnvironmentIds,
    snoozeEnvironmentIds,
    pinningEnvironmentIds,
    autoSettleOptOutEnvironmentIds,
    titleRegenerationEnvironmentIds,
    snoozePresetsByEnvironmentId,
    rowPermissionsByEnvironmentId,
    environmentLabelsById,
    searchQuery: props.searchQuery,
    selectedThreadKey,
    canOpenInSidePanel: openThreadBesideMain !== null,
    selectionMode,
    selectedThreadKeys,
    preferredFolderProjectKey,
    folderScopeByKey,
    threadSearchMatchByKey,
    rowLayout,
    threadSwipes,
    boringSidebarMultilineRows,
    sidebarGroupBy,
    sidebarTagMembershipMode,
    tagRegistry,
  };

  // A hidden list gets no layout, so it never reports its rows as laid out.
  const hasRowsToLayOut = props.visible && hasAnyThreads && threadListItems.length > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the native launch splash, which is outside React, until the rows are gone or this list unmounts; a layout effect runs before the splash hides in this commit
  useLayoutEffect(() => {
    return hasRowsToLayOut ? holdLaunchSplashForHomeRows() : undefined;
  }, [hasRowsToLayOut]);
  const selectedEnvironmentLabel =
    props.selectedEnvironmentId === null
      ? null
      : (environmentLabelsById.get(props.selectedEnvironmentId) ?? gt`this environment`);
  const hasActiveProjectScope = selectedProjectScopes.length > 0;
  const hasActiveEnvironmentScope = props.isEnvironmentFiltered === true;
  const hasEmptyEnvironmentSelection = hasActiveEnvironmentScope && props.environments.length === 0;
  const hasActiveGroupingScope =
    sidebarGroupBy !== DEFAULT_SIDEBAR_GROUP_BY ||
    (sidebarGroupBy !== "none" && sidebarTagMembershipMode !== DEFAULT_SIDEBAR_TAG_MEMBERSHIP_MODE);
  // GlobalEnvironmentPill already shows the selected environment in the header, so only surface
  // the scope bar for local project/grouping filters or when every environment is excluded.
  const showActiveScopeBar =
    hasActiveProjectScope || hasActiveGroupingScope || hasEmptyEnvironmentSelection;
  const activeScopeParts: string[] = [];
  if (hasEmptyEnvironmentSelection) {
    activeScopeParts.push(gt`No environments`);
  }
  if (hasActiveProjectScope) {
    activeScopeParts.push(
      selectedProjectScopes.length === 1
        ? selectedProjectScopes[0]!.title
        : gt`${{ count: selectedProjectScopes.length }} projects`,
    );
  }
  if (hasActiveGroupingScope) {
    activeScopeParts.push(
      sidebarGroupBy === "repository"
        ? gt`Repos`
        : sidebarGroupBy === "none"
          ? gt`Flat`
          : gt`Single-home`,
    );
  }
  const activeScopeSummary = activeScopeParts.join(" · ");
  const clearAllActiveScopes = () => {
    if (hasActiveProjectScope) {
      props.onProjectsChange?.([...(props.hiddenProjectKeys ?? [])]);
    }
    if (hasEmptyEnvironmentSelection) {
      props.onClearEnvironmentFilter?.();
    }
    if (hasActiveGroupingScope) {
      props.onResetGrouping?.();
    }
  };
  const canAdjustFilters =
    props.projectFilterOptions !== undefined && props.onProjectsChange !== undefined;
  const activeScopeBar = showActiveScopeBar ? (
    <View className="min-h-10 flex-row items-center gap-2 border-b border-border-subtle bg-screen px-4 py-1.5">
      <SymbolView
        name="line.3.horizontal.decrease"
        size={13}
        tintColorClassName="accent-foreground-muted"
        type="monochrome"
      />
      <Text
        numberOfLines={1}
        className="min-w-0 flex-1 text-xs font-t3-medium text-foreground-muted"
      >
        {activeScopeSummary}
      </Text>
      {canAdjustFilters ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Adjust`}
          hitSlop={8}
          onPress={() => setScopeFilterSheetOpen(true)}
          className="rounded-md px-2 py-1 active:bg-subtle"
        >
          <Text className="text-xs font-t3-semibold text-foreground">{gt`Adjust`}</Text>
        </Pressable>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Clear`}
        hitSlop={8}
        onPress={clearAllActiveScopes}
        className="rounded-md px-2 py-1 active:bg-subtle"
      >
        <Text className="text-xs font-t3-medium text-foreground-muted">{gt`Clear`}</Text>
      </Pressable>
    </View>
  ) : null;
  const scopeFilterSheet = canAdjustFilters ? (
    <HomeFilterSheet
      open={scopeFilterSheetOpen}
      onClose={() => setScopeFilterSheetOpen(false)}
      projects={props.projectFilterOptions!}
      selectedProjectKeys={props.selectedProjectKeys ?? []}
      hiddenProjectKeys={props.hiddenProjectKeys}
      onProjectsChange={props.onProjectsChange!}
      viewOptions={props.viewOptions}
      shelfCounts={{
        working: threadListLayout.workingCount,
        snoozed: threadListLayout.snoozedCount,
        settled: threadListLayout.settledCount,
      }}
    />
  ) : null;
  const emptyState = deriveHomeEmptyState(props.catalogState, props.projects.length, m);
  const bottomNotice = (
    <ThreadUndoNotice
      visible={props.visible}
      onOpenThread={props.onOpenThread}
      onClearanceChange={setNoticeClearance}
      selectionBar={selectionBar}
    />
  );

  if (!hasAnyThreads) {
    return (
      <View className={containerClassName}>
        <ScreenContent surface={sidebarSurface ? "drawer" : "screen"}>
          <View
            className={cn(
              "flex-1 items-center justify-center px-8",
              Platform.OS !== "android" && contentBackground,
            )}
            style={{
              paddingBottom:
                Platform.OS === "ios" ? iosBottomClearance : Math.max(insets.bottom, 24),
              paddingTop: emptyTopInset,
              paddingLeft: 32 + (contentSideInsets?.left ?? 0),
              paddingRight: 32 + (contentSideInsets?.right ?? 0),
            }}
          >
            <View className="w-full max-w-[430px]">
              <EmptyState
                icon={
                  emptyState.loading
                    ? undefined
                    : emptyState.showsAddEnvironment
                      ? "server.rack"
                      : "bubble.left.and.bubble.right"
                }
                title={emptyState.title}
                detail={emptyState.detail}
                actionLabel={emptyState.showsAddEnvironment ? t("Add environment") : undefined}
                onAction={emptyState.showsAddEnvironment ? props.onAddConnection : undefined}
                action={
                  Platform.OS === "android" && emptyState.showsAddEnvironment ? (
                    <FloatingActionButton
                      label={t("Add environment")}
                      icon="plus"
                      variant="extended"
                      tone="primary"
                      onPress={props.onAddConnection}
                    />
                  ) : undefined
                }
                variant="plain"
              />
              {emptyState.loading ? (
                <View className="mt-4 items-center">
                  <AppActivityIndicator colorClassName="accent-icon-muted" />
                </View>
              ) : null}
            </View>
          </View>
        </ScreenContent>
        {bottomNotice}
      </View>
    );
  }

  const hasNoActionableRows =
    actionableOnly &&
    !hasSearchQuery &&
    threadListLayout.items.every((item) => item.variant === "slim");
  const actionableEmptyBanner =
    hasNoActionableRows && threadListItems.length > 0 ? (
      <View className="px-4 py-4">
        <EmptyState
          icon="tray"
          title={gt`No threads needing your action`}
          detail={gt`All active threads are currently working, waiting, or settled.`}
          actionLabel={gt`Show all threads`}
          onAction={() => setMobileActionableFilterActive(false)}
          variant="plain"
        />
      </View>
    ) : null;
  const baseListHeader =
    Platform.OS === "ios" ? (
      activeScopeBar
    ) : showActiveScopeBar ? (
      <View style={{ height: 8 }} />
    ) : (
      <HomeTopContentSpacer />
    );
  const listHeader = actionableEmptyBanner ? (
    <>
      {baseListHeader}
      {actionableEmptyBanner}
    </>
  ) : (
    baseListHeader
  );

  const v2ListEmpty =
    hasSearchQuery && threadSearch.isPending ? (
      <EmptyState
        icon="magnifyingglass"
        title={t("Searching thread messages…")}
        detail={t('Looking for "{query}" in messages.', { query: props.searchQuery })}
        variant={Platform.OS === "android" ? "plain" : undefined}
      />
    ) : hasSearchQuery && threadSearch.failed ? (
      <EmptyState
        icon="exclamationmark.triangle"
        title={gt`Search failed`}
        detail={gt`Couldn't search messages for "${{ query: props.searchQuery }}". Change the search to try again.`}
        variant={Platform.OS === "android" ? "plain" : undefined}
      />
    ) : hasSearchQuery ? (
      <EmptyState
        icon="magnifyingglass"
        title={t("No results")}
        detail={t('No threads matching "{query}".', { query: props.searchQuery })}
        variant={Platform.OS === "android" ? "plain" : undefined}
      />
    ) : actionableOnly ? (
      <EmptyState
        icon="tray"
        title={gt`No threads needing your action`}
        detail={gt`All active threads are currently working, waiting, or settled.`}
        actionLabel={gt`Show all threads`}
        onAction={() => setMobileActionableFilterActive(false)}
        variant={Platform.OS === "android" ? "plain" : undefined}
      />
    ) : selectedProjectScopes.length > 0 ? (
      <EmptyState
        icon="bubble.left.and.bubble.right"
        title={
          selectedProjectScopes.length === 1
            ? t("No threads in {name}", { name: selectedProjectScopes[0]!.title })
            : gt`No threads in selected projects`
        }
        detail={t("Choose another project or create a new task.")}
        variant={Platform.OS === "android" ? "plain" : undefined}
      />
    ) : hasActiveEnvironmentScope && props.environments.length === 0 ? (
      <EmptyState
        icon="server.rack"
        title={gt`No environments selected`}
        detail={gt`Select an environment or clear filters to view threads.`}
        variant={Platform.OS === "android" ? "plain" : undefined}
      />
    ) : selectedEnvironmentLabel ? (
      <EmptyState
        icon="bubble.left.and.bubble.right"
        title={t("No threads in {name}", { name: selectedEnvironmentLabel })}
        detail={t("Choose another environment or create a new task.")}
        variant={Platform.OS === "android" ? "plain" : undefined}
      />
    ) : hasActiveEnvironmentScope ? (
      <EmptyState
        icon="bubble.left.and.bubble.right"
        title={gt`No threads in selected environments`}
        detail={gt`Choose another environment or clear filters.`}
        variant={Platform.OS === "android" ? "plain" : undefined}
      />
    ) : (
      <EmptyState
        title={t("No threads yet")}
        detail={t("Create a task to start a new coding session.")}
        variant={Platform.OS === "android" ? "plain" : undefined}
      />
    );

  if (Platform.OS === "android" && threadListItems.length === 0) {
    return (
      <View className={containerClassName}>
        <ScreenContent surface="screen">
          {activeScopeBar}
          <View
            className="flex-1 items-center justify-center px-4"
            style={{ paddingBottom: insets.bottom }}
          >
            {v2ListEmpty}
          </View>
        </ScreenContent>
        {bottomNotice}
        {scopeFilterSheet}
      </View>
    );
  }

  return (
    <View className={containerClassName}>
      <ScreenContent surface="screen">
        {Platform.OS === "android" ? activeScopeBar : null}
        <View
          ref={bindContainer}
          className={cn("flex-1", Platform.OS !== "android" && contentBackground)}
        >
          <SwipeableScrollGateProvider enabled={swipeEnabled} activation={swipeRowActivation}>
            <GestureDetector gesture={homeScrollGesture}>
              <AnimatedLegendList
                itemLayoutAnimation={THREAD_LIST_ROW_LAYOUT}
                ref={listRef}
                onRefresh={handleRefresh}
                refreshing={refreshing}
                onLayout={shelfAnchor.sync}
                onLoad={() => {
                  settleLaunchSplashHomeRows();
                  shelfAnchor.sync();
                  activateVisibleRows(homeListItems);
                }}
                onTouchStart={(event) => trackListTouches(event, true)}
                onTouchEnd={(event) => trackListTouches(event, false)}
                onTouchCancel={(event) => trackListTouches(event, false)}
                renderScrollComponent={Platform.OS === "ios" ? renderHomeScrollView : undefined}
                data={homeListItems}
                renderItem={renderV2Item}
                keyExtractor={v2KeyExtractor}
                getItemType={(item) =>
                  item.type === "list-thread"
                    ? `list-thread:${item.item.variant}${item.item.variant === "folder" && boringSidebarMultilineRows ? "-multiline" : ""}`
                    : item.type
                }
                itemsAreEqual={homeItemsAreEqual}
                estimatedItemSize={ESTIMATED_THREAD_LIST_ROW_HEIGHT}
                drawDistance={THREAD_LIST_DRAW_DISTANCE}
                maintainVisibleContentPosition={maintainVisibleContentPosition}
                recycleItems
                extraData={v2ExtraData}
                ListHeaderComponent={listHeader}
                ListFooterComponent={
                  settledShelfExpanded && threadListLayout.hiddenSettledCount > 0 ? (
                    <ThreadListShowMoreRow
                      pane={sidebarSurface ? "sidebar" : "screen"}
                      hiddenCount={threadListLayout.hiddenSettledCount}
                      {...(olderSettledShelf.loading
                        ? { state: "loading" as const }
                        : olderSettledFailed
                          ? { state: "failed" as const }
                          : {})}
                      onPress={() =>
                        showMoreOlderSettled(olderSettledShelf, olderSettledFailed, showMoreSettled)
                      }
                    />
                  ) : null
                }
                ListEmptyComponent={v2ListEmpty}
                style={{ flex: 1 }}
                automaticallyAdjustsScrollIndicatorInsets={Platform.OS === "ios"}
                contentInsetAdjustmentBehavior="never"
                contentInset={Platform.OS === "ios" ? { top: contentTopInset } : undefined}
                initialScrollIndex={remountScrollIndex}
                initialScrollOffset={
                  remountScrollIndex === undefined && initialScrollOffset > 0
                    ? initialScrollOffset - contentTopInset
                    : undefined
                }
                showsVerticalScrollIndicator={false}
                keyboardDismissMode="on-drag"
                keyboardShouldPersistTaps="handled"
                {...scrollGateHandlers}
                scrollEventThrottle={16}
                contentContainerStyle={{
                  paddingLeft:
                    (contentSideInsets?.left ?? 0) + (sidebarSurface ? 8 : 0) + androidListGutter,
                  paddingRight:
                    (contentSideInsets?.right ?? 0) + (sidebarSurface ? 8 : 0) + androidListGutter,
                  paddingBottom: listPaddingBottom,
                }}
              />
            </GestureDetector>
          </SwipeableScrollGateProvider>
        </View>
      </ScreenContent>
      {bottomNotice}
      {scopeFilterSheet}
      {pickerLaunch !== null ? (
        <RepositoryScopePickerSheet
          projects={props.projects}
          tagRegistry={tagRegistry}
          environments={pickerEnvironments}
          initialTagFilter={pickerLaunch.initialTagFilter}
          initialSelectedKeys={pickerLaunch.initialSelectedKeys}
          initialEnvironmentId={props.selectedEnvironmentId}
          initialEnvironmentScope={pickerLaunch.initialEnvironmentScope}
          onClose={() => setPickerLaunch(null)}
          onResolved={handlePickerResolved}
        />
      ) : null}
      {editingTag !== null ? (
        <TagEditorSheet
          mode="edit"
          initialTag={editingTag}
          existingTags={tagRegistry.allTags}
          boundRepositories={deriveTagBoundRepositories({
            tagId: editingTag.id,
            projects: props.projects,
            tagRegistry,
            environmentLabelsById,
            preferredEnvironmentId: props.selectedEnvironmentId,
            repositoryUsage: tagEditRepositoryUsage,
          })}
          environments={pickerEnvironments}
          environmentLabelsById={environmentLabelsById}
          onClose={() => setEditingTag(null)}
          onSubmit={async (input) => {
            const res = await updateTag({
              id: editingTag.id,
              ...input,
            });
            return res._tag === "Success";
          }}
        />
      ) : null}
    </View>
  );
}
