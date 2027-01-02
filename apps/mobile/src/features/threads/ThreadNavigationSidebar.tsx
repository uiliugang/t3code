import { BookmarkEntry } from "./MessageBookmarks";
import { formatProjectDisplayName } from "@t3tools/shared/projectPresentation";
import { useProjectPresentation } from "../../lib/useProjectPresentation";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { useGT, useMessages } from "gt-react-native";
import { useActiveNewTask } from "../../state/active-new-task";
import { ThreadUndoNotice } from "../home/ThreadUndoNotice";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import {
  useAppearancePreferences,
  useAndroidFloatingTabs,
} from "../settings/appearance/AppearancePreferencesProvider";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { threadSearchMatchKey } from "@t3tools/client-runtime/state/thread-search";
import {
  exitThreadSelection,
  IDLE_THREAD_SELECTION,
  type ThreadSelectionState,
} from "@t3tools/client-runtime/state/thread-selection";
import type { OpenThread } from "../home/HostPressurePill";
import type { LegendListRef } from "@legendapp/list/react-native";
import { AnimatedLegendList } from "@legendapp/list/reanimated";
import { THREAD_LIST_ROW_LAYOUT } from "./threadListAnimations";
import { useAtomValue } from "@effect/atom-react";
import { use, useMemo, useRef, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { GestureDetector, useNativeGesture } from "react-native-gesture-handler";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";
import { FLOATING_TABS } from "../layout/workspace/floating-workspace-tabs";
import { useWorkspaceTabControls } from "../layout/workspace/WorkspaceTabsContext";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useBarInset } from "../../components/ui/useBarInset";
import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";
import { useProjects, useRepositoryUsage } from "../../state/entities";
import { environmentServerConfigsAtom } from "../../state/server";
import {
  searchThreadShellsAtom,
  steadyNavigationThreadShellsAtom,
  useThreadListOnScreen,
} from "../../state/threads";
import { filterMobileNonBotProjects, isMobileBotThread } from "../bot/bot.logic";
import type { ThreadMoveDestination } from "./threadOrder";
import { useThreadListShelfPreferences } from "./use-thread-list-shelf-preferences";
import { useThreadListNow } from "./use-thread-list-now";
import {
  setMobileActionableFilterActive,
  toggleMobileActionableFilter,
  useMobileActionableFilterActive,
  useMobileSidebarTriageEnabled,
} from "../../state/sidebarTriage";
import { countActionableThreads } from "../home/homeThreadList";
import { usePendingThreadOrder } from "../../state/thread-order";
import { threadListEnvironmentsAtom } from "../../state/presentation";
import { threadRowPermissionsAtom } from "../../state/thread-row-permissions-atom";
import { DEFAULT_THREAD_ROW_PERMISSIONS } from "../../state/thread-row-permissions";
import {
  useLaunchingThreads,
  usePendingNewTasks,
  type PendingNewTask,
} from "../../state/use-pending-new-tasks";
import { useQueuedThreadKeys } from "../../state/use-thread-outbox";
import { useWorkspaceState } from "../../state/workspace";
import { useSavedEnvironmentLabels } from "../../state/use-remote-environment-registry";
import {
  useThreadListProjectFolders,
  useThreadListTagGroups,
  useThreadList,
  useThreadListSnoozePresets,
} from "./useThreadList";
import { tagEnvironment, useMergedTagRegistry } from "../../state/tags";
import { createNewTaskDraft } from "../../state/use-composer-drafts";
import { useAtomCommand } from "../../state/use-atom-command";
import { deriveTagBoundRepositories } from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  RepositoryScopePickerSheet,
  type PickerSubmissionResult,
} from "../tags/RepositoryScopePickerSheet";
import { TagEditorSheet } from "../tags/TagEditorSheet";
import { useTagQuickStart, type TagPickerLaunchState } from "../tags/useTagQuickStart";
import * as Dialog from "../../components/ui/Dialog";
import { IsoDateTime, type TagEntity } from "@t3tools/contracts";
import { uuidv4 } from "../../lib/uuid";
import { useStableCallback } from "../../lib/useStableCallback";
import { useSidebarRowThreadKey } from "./useSidebarRowThreadKey";
import { ThreadJumpHintBadge } from "../keyboard/ThreadJumpHintBadge";
import { useThreadJumpShortcuts } from "../keyboard/threadKeyboardShortcuts";
import { requestThreadMessageJump } from "@t3tools/client-runtime/thread-message-jump";
import { useThreadListSearchMatches } from "./useThreadListSearchMatches";
import { useHomeListOptions } from "../home/home-list-options";
import { useAtomValueWhileVisible } from "../home/home-route-visibility";
import { homeListFilterEnvironments } from "../home/home-list-filter-menu";
import {
  buildHomeProjectScopes,
  createHomeProjectFilterMatcher,
  expandHomeProjectFilterRefs,
  homeProjectDisplayNamesByKey,
  homeProjectIconFallbacksByKey,
  resolveHomeProjectFilterSelection,
  shouldBatchThreadUpdates,
  sortHomeProjectScopes,
} from "../home/homeThreadList";
import { SwipeableScrollGateProvider, useSwipeableScrollGate } from "../home/thread-swipe-actions";
import { usePendingTaskListActions } from "../home/usePendingTaskListActions";
import { useThreadListActions } from "../home/useThreadListActions";
import { useFabScroll } from "../home/FabScrollContext";
import { WorkspaceListHeader } from "../layout/workspace/WorkspaceListHeader";
import { WorkspaceSidebarColumn } from "../layout/workspace/WorkspaceSidebarColumn";
import { useThreadRowLayout, useThreadSwipes } from "./thread-row-layout";
import {
  renderThreadListProjectFolderRow,
  renderThreadListTagGroupRow,
  ThreadListPendingRow,
  ThreadListRow,
  ThreadListSettledShelfHeader,
  ThreadListShowMoreRow,
  ThreadListSnoozedShelfHeader,
  ThreadListWorkingShelfHeader,
} from "./thread-list-items";
import { useThreadRowProviderInstanceResolver } from "./thread-provider-instance";
import { useOpenThreadBesideMain } from "./thread-inspector-navigation";
import type { ThreadPrPresentation } from "../../state/thread-pr-presentation";
import { ThreadPrDemandProvider } from "../../state/thread-pr-demand";
import { showMoreOlderSettled } from "../../state/olderSettledShelf";
import {
  isThreadListRowItem,
  threadListRowsAreEqual,
  THREAD_LIST_SETTLED_INITIAL_COUNT,
  THREAD_LIST_SETTLED_PAGE_COUNT,
  type ThreadListRowItem,
} from "./threadList";
import {
  insertThreadListShelfSpacer,
  ThreadListShelfSpacer,
  useThreadListShelfAnchor,
  type ThreadListShelfSpacerItem,
} from "./thread-list-shelf-anchor";
import { useThreadListScrollAnchor } from "./thread-list-scroll-anchor";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useThreadSearchHistory } from "../home/useThreadSearchHistory";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { useThreadListSelection } from "./ThreadListSelectionBar";

type SidebarListItem =
  | ThreadListRowItem
  | ThreadListShelfSpacerItem
  | {
      readonly type: "list-show-more";
      readonly key: string;
      readonly hiddenCount: number;
      readonly state?: "loading" | "failed";
    };

interface ThreadNavigationSidebarProps {
  readonly width: number;
  readonly visible: boolean;
  readonly selectedThreadKey: string | null;
  readonly onOpenSettings: () => void;
  readonly onOpenEnvironmentSettings: () => void;
  readonly onStartNewTask?: () => void;
  readonly onNewThreadOnBranch: (thread: EnvironmentThreadShell) => void;
  readonly onNewThreadInProject: (project: EnvironmentProject) => void;
  readonly onOpenPendingTask: (pendingTask: PendingNewTask) => void;
  readonly onSearchQueryChange: (query: string) => void;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
  /** Opens a thread by id, such as one named in a warning whose shell is not loaded. */
  readonly onOpenThread: OpenThread;
  readonly onOpenThreadPullRequests: (
    thread: EnvironmentThreadShell,
    pr: ThreadPrPresentation,
  ) => void;
  readonly onRequestVisibility: () => void;
  readonly searchQuery: string;
}

export function ThreadNavigationSidebar(props: ThreadNavigationSidebarProps) {
  return (
    <ThreadPrDemandProvider visible={props.visible}>
      <WorkspaceSidebarColumn width={props.width}>
        <ThreadNavigationSidebarPane {...props} />
      </WorkspaceSidebarColumn>
    </ThreadPrDemandProvider>
  );
}

function ThreadNavigationSidebarPane(props: ThreadNavigationSidebarProps) {
  const t = useUiTranslation();
  const { capitalizeProjectNames } = useProjectPresentation();
  const gt = useGT();
  const searchHistory = useThreadSearchHistory(props.onSearchQueryChange);
  const rowLayout = useThreadRowLayout();
  const threadSwipes = useThreadSwipes();
  const messages = useMessages();
  const floatingTabsEnabled = useAndroidFloatingTabs();
  const { themeVariables: materialTheme } = useAppearancePreferences();
  const drawerColor = materialTheme["--color-drawer"];

  const insets = useSafeAreaInsets();
  const barInset = useBarInset();
  const { fabSize } = useAndroidControlSizing();
  const workspace = useWorkspaceTabControls();
  const listRef = useRef<LegendListRef>(null);
  const rawProjects = useProjects();
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const searching = props.searchQuery.trim().length > 0;
  // The workspace keeps a hidden sidebar mounted. Search results read live rows, so the held
  // list is off screen and catches up meanwhile.
  const rawThreads = useAtomValueWhileVisible(
    searching ? searchThreadShellsAtom : steadyNavigationThreadShellsAtom,
    tabActive,
  );
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const threads = useMemo(
    () => rawThreads.filter((thread) => !isMobileBotThread(thread, serverConfigs)),
    [rawThreads, serverConfigs],
  );
  const projects = useMemo(
    () => filterMobileNonBotProjects(rawProjects, rawThreads, serverConfigs),
    [rawProjects, rawThreads, serverConfigs],
  );
  const selectedThreadKey = useSidebarRowThreadKey(props.selectedThreadKey);
  const { environments: workspaceEnvironments, state: catalogState } = useWorkspaceState();
  const environmentLabelsById = useSavedEnvironmentLabels();
  const openSwipeableRef = useRef<SwipeableMethods | null>(null);
  const sidebarScrollGesture = useNativeGesture();
  const threadListActions = useThreadListActions();
  const {
    archiveThread,
    confirmDeleteThread,
    settleThread,
    snoozeThread,
    unsnoozeThread,
    unsettleThread,
    pinThread,
    unpinThread,
    setThreadAutoSettle,
    moveThread,
    renameThread,
    regenerateThreadTitle,
  } = threadListActions;
  const [selection, setSelection] = useState<ThreadSelectionState>(IDLE_THREAD_SELECTION);
  const pendingTasks = usePendingNewTasks();
  const launchingThreads = useLaunchingThreads(threads);
  const activeNewTask = useActiveNewTask();
  const queuedThreadKeys = useQueuedThreadKeys();
  const selectDetail = useSelectWorkspaceDetail();
  const { confirmDeletePendingTask } = usePendingTaskListActions((params) =>
    selectDetail({ name: "Thread", params }),
  );
  const listEnvironments = useAtomValue(threadListEnvironmentsAtom);
  const environments = homeListFilterEnvironments(
    workspaceEnvironments,
    listEnvironments.machineByEnvironmentId,
  );
  const availableEnvironmentIds = new Set(
    environments.map((environment) => environment.environmentId),
  );
  const { options, setSelectedEnvironmentId, setSelectedProjectKeys } =
    useHomeListOptions(availableEnvironmentIds);
  const searchEnvironmentIds =
    options.selectedEnvironmentId === null
      ? workspaceEnvironments
          .filter((environment) => environment.connectionState === "connected")
          .map((environment) => environment.environmentId)
      : workspaceEnvironments.some(
            (environment) =>
              environment.environmentId === options.selectedEnvironmentId &&
              environment.connectionState === "connected",
          )
        ? [options.selectedEnvironmentId]
        : [];
  const projectScopes = useMemo(
    () =>
      buildHomeProjectScopes(
        {
          projects,
          environmentId: options.selectedEnvironmentId,
          projectGroupingMode: options.projectGroupingMode,
        },
        messages,
      ),
    [projects, options.selectedEnvironmentId, options.projectGroupingMode, messages],
  );
  const projectFilterOptions = pickableProjectGroups(
    sortHomeProjectScopes({
      scopes: projectScopes,
      threads,
      pendingTasks: [],
      projectSortOrder: "updated_at",
      allProjects: projects,
    }),
  ).map((scope) => ({
    key: scope.key,
    label: scope.representative.isScratch
      ? t("No project")
      : formatProjectDisplayName(scope.title, capitalizeProjectNames),
  }));
  const projectIconFallbacksByKey = useMemo(
    () => homeProjectIconFallbacksByKey(projectScopes),
    [projectScopes],
  );
  const projectDisplayNameByKey = useMemo(
    () => homeProjectDisplayNamesByKey(projects, projectScopes),
    [projects, projectScopes],
  );
  const projectTitleByProjectKey = projectDisplayNameByKey;
  const { selectedProjectKeys, projectGroupingMode } = options;
  const { selectedProjectScopes, hiddenProjectKeys } = useMemo(
    () =>
      resolveHomeProjectFilterSelection(projectScopes, projects, {
        selectedProjectKeys,
        projectGroupingMode,
      }),
    [projectScopes, projects, selectedProjectKeys, projectGroupingMode],
  );
  useThreadListOnScreen(
    tabActive &&
      props.visible &&
      !searching &&
      shouldBatchThreadUpdates(
        selectedProjectScopes.length ? selectedProjectScopes : projectScopes,
      ),
  );
  // Folder grouping and the list anchor narrow to one selection; several selections show all.
  const selectedProjectScope =
    selectedProjectScopes.length === 1 ? (selectedProjectScopes[0] ?? null) : null;
  const selectedProjectKey =
    selectedProjectKeys.length === 1 ? (selectedProjectKeys[0] ?? null) : null;
  const projectRefs = useMemo(
    () => expandHomeProjectFilterRefs(selectedProjectScopes, projects, threads),
    [selectedProjectScopes, projects, threads],
  );
  const matchesProjectScope = useMemo(
    () => createHomeProjectFilterMatcher(selectedProjectScopes, projects),
    [selectedProjectScopes, projects],
  );
  // This map reaches LegendList's extraData, which re-renders every row whenever it changes
  // identity; the hook keeps it stable.
  const {
    search: threadSearch,
    searchMatches: threadSearchMatchByKey,
    projectTitleByKey: searchProjectTitleByKey,
    environmentLabelById: searchEnvironmentLabelById,
  } = useThreadListSearchMatches({
    threads,
    projects,
    projectDisplayNameByKey,
    environmentLabelsById,
    environmentIds: searchEnvironmentIds,
    projectRefs,
    query: props.searchQuery,
  });
  const projectByKey = useMemo(() => {
    const map = new Map<string, EnvironmentProject>();
    for (const project of projects) {
      map.set(scopedProjectKey(project.environmentId, project.id), project);
    }
    return map;
  }, [projects]);

  const [noticeClearance, setNoticeClearance] = useState(0);
  const [settledVisibleCount, setSettledVisibleCount] = useState(THREAD_LIST_SETTLED_INITIAL_COUNT);
  const listActive = tabActive && props.visible;
  const settledResetKey = JSON.stringify([
    options.selectedEnvironmentId,
    selectedProjectScopes.map((scope) => scope.key),
    props.searchQuery.trim(),
  ]);
  const [lastSettledResetKey, setLastSettledResetKey] = useState(settledResetKey);
  const resetSelection = lastSettledResetKey !== settledResetKey;
  if (resetSelection) {
    setLastSettledResetKey(settledResetKey);
    setSettledVisibleCount(THREAD_LIST_SETTLED_INITIAL_COUNT);
  }
  const effectiveSelection =
    (resetSelection || !listActive) && selection.active ? exitThreadSelection() : selection;
  if (effectiveSelection !== selection) {
    setSelection(effectiveSelection);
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
    sidebarGroupBy,
    sidebarTagMembershipMode,
    tagGroupSortOrder,
    collapsedProjectFolderKeys,
    collapsedTagGroupKeys,
    toggleSettledShelf,
    toggleSnoozedShelf,
    toggleWorkingShelf,
    toggleProjectFolder,
    toggleTagGroup,
    setSidebarGroupBy,
    setSidebarTagMembershipMode,
  } = useThreadListShelfPreferences();
  const tagRegistry = useMergedTagRegistry();
  const updateTag = useAtomCommand(tagEnvironment.updateTag, { reportFailure: false });
  const deleteTag = useAtomCommand(tagEnvironment.deleteTag, { reportFailure: false });
  const [pickerLaunch, setPickerLaunch] = useState<TagPickerLaunchState | null>(null);
  const [editingTag, setEditingTag] = useState<TagEntity | null>(null);
  const tagEditRepositoryUsage = useRepositoryUsage(editingTag !== null);
  const pickerEnvironments = environments.map((env) => ({
    environmentId: env.environmentId,
    label: env.label,
    connected: env.connectionState === "connected",
    machineKind: listEnvironments.machineByEnvironmentId.get(env.environmentId) ?? "server",
  }));
  const handlePickerResolved = (result: PickerSubmissionResult) => {
    const draftId =
      result.initialScratchTagIds !== null && result.initialScratchTagIds.length > 0
        ? createNewTaskDraft(
            {
              environmentId: result.project.environmentId,
              projectId: result.project.id,
            },
            { initialScratchTagIds: result.initialScratchTagIds },
          )
        : undefined;
    selectDetail({
      name: "Thread",
      params: {
        draft: {
          requestId: uuidv4(),
          environmentId: String(result.project.environmentId),
          projectId: String(result.project.id),
          title: result.project.title,
          ...(draftId === undefined ? {} : { draftId }),
        },
      },
    });
  };
  const startTagQuickThread = useTagQuickStart({
    projects,
    tagRegistry,
    environments: pickerEnvironments,
    selectedEnvironmentId: options.selectedEnvironmentId,
    onOpenPicker: setPickerLaunch,
    onResolved: handlePickerResolved,
  });
  const {
    projectFolders,
    scopeByKey: folderScopeByKey,
    preferredProjectKey: preferredFolderProjectKey,
    toggleShowAll: toggleProjectFolderShowAll,
    resolveNewThreadProject,
  } = useThreadListProjectFolders({
    enabled: false,
    projectScopes,
    threads: launchingThreads,
    filterScope: selectedProjectScope,
    collapsedKeys: collapsedProjectFolderKeys,
    selectedThreadKey,
  });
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
      moveThread(thread, direction, {
        actionableOnly,
        workingShelfEnabled: actionableOnly
          ? isGrouped || workingShelfEnabled
          : effectiveWorkingShelfEnabled,
        ignoreInboxReturns: isGrouped,
      }),
  );
  const { buildGroupedProjection, toggleShowAll: toggleTagGroupShowAll } = useThreadListTagGroups({
    groupBy: sidebarGroupBy,
    membershipMode: sidebarTagMembershipMode,
    tagGroupSortOrder,
    projects,
    tagRegistry,
    collapsedKeys: effectiveCollapsedTagGroupKeys,
    selectedThreadKey,
    hideEmptyPinnedTags: actionableOnly,
    preserveThreadOrder: actionableOnly,
  });
  const now = useThreadListNow(threads);
  const actionableCounts = useMemo(
    () =>
      triageEnabled
        ? countActionableThreads({
            threads: launchingThreads,
            environmentId: options.selectedEnvironmentId,
            matchesProjectScope,
            now,
            queuedThreadKeys,
          })
        : { count: 0, hasPendingAttention: false },
    [
      launchingThreads,
      matchesProjectScope,
      now,
      options.selectedEnvironmentId,
      queuedThreadKeys,
      triageEnabled,
    ],
  );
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
  const rowPermissionsByEnvironmentId = useAtomValue(threadRowPermissionsAtom);
  const { locale: snoozeMenuLocale, presetsByEnvironment: resolvedSnoozePresets } =
    useThreadListSnoozePresets(snoozePresetsByEnvironmentId, now);
  const resolveProviderInstance = useThreadRowProviderInstanceResolver(providersByEnvironmentId);
  const pendingOrder = usePendingThreadOrder();
  const {
    layout: threadListLayout,
    items: threadListItems,
    contentOnlyThreadKeys,
    olderSettledShelf,
    olderSettledFailed,
  } = useThreadList({
    threads: launchingThreads,
    pendingTasks,
    environmentId: options.selectedEnvironmentId,
    projectRefs,
    matchesProjectScope,
    searchQuery: props.searchQuery,
    searchMatches: threadSearchMatchByKey,
    projectTitleByKey: searchProjectTitleByKey,
    ...(searchEnvironmentLabelById === undefined
      ? {}
      : { environmentLabelById: searchEnvironmentLabelById }),
    settlementEnvironmentIds,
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
  const visibleThreads = threadListItems.flatMap((item) =>
    item.type === "list-thread" ? [item.item.thread] : [],
  );
  const { selectionMode, selectedThreadKeys, startSelection, toggleSelection, selectionBar } =
    useThreadListSelection({
      selection: effectiveSelection,
      onSelectionChange: setSelection,
      visibleThreads,
      active: listActive,
      now,
      listEnvironments,
      rowPermissionsByEnvironmentId,
      resolvedSnoozePresets,
      queuedThreadKeys,
      actions: threadListActions,
      onBeforeEnterSelection: () => openSwipeableRef.current?.close(),
    });
  const baseListItems: readonly Exclude<SidebarListItem, ThreadListShelfSpacerItem>[] =
    settledShelfExpanded && threadListLayout.hiddenSettledCount > 0
      ? [
          ...threadListItems,
          {
            type: "list-show-more",
            key: "list-show-more",
            hiddenCount: threadListLayout.hiddenSettledCount,
            ...(olderSettledShelf.loading
              ? { state: "loading" as const }
              : olderSettledFailed
                ? { state: "failed" as const }
                : {}),
          },
        ]
      : threadListItems;
  const listItems: readonly SidebarListItem[] = insertThreadListShelfSpacer(baseListItems);
  const iosListPaddingBottom = Math.max(noticeClearance, Math.max(insets.bottom, 16) + 16);
  const androidListPaddingBottom = Math.max(
    // The list ends this inset above the bottom the notice measures from.
    noticeClearance - insets.bottom,
    floatingTabsEnabled
      ? (workspace?.bottomClearance ??
          insets.bottom + FLOATING_TABS.bottom + FLOATING_TABS.edge + fabSize) - insets.bottom
      : 16,
  );
  const shelfAnchor = useThreadListShelfAnchor({
    listRef,
    listMounted: Platform.OS === "ios" || listItems.length > 0,
    estimatedItemSize: 64,
    nativeTopInset: Platform.OS === "ios" ? barInset : 0,
    paddingBottom: Platform.OS === "ios" ? iosListPaddingBottom : androidListPaddingBottom,
    hasShelves: listItems !== baseListItems,
  });
  const { bindContainer, maintainVisibleContentPosition } = useThreadListScrollAnchor(
    listItems,
    tabActive &&
      props.visible &&
      !searching &&
      pendingOrder === null &&
      activeNewTask === null &&
      shelfPreferencesLoaded,
    options.selectedEnvironmentId,
    selectedProjectKey,
    () => listRef.current?.getState(),
  );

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
  // Destructure callback props; capturing all props would invalidate these row-closing handlers on unrelated changes.
  const { onSelectThread, onOpenThreadPullRequests, onNewThreadInProject, searchQuery } = props;
  // A row listed for a message match opens the thread at that message, by
  // tap or by shortcut.
  const handleSelectThread = (thread: EnvironmentThreadShell) => {
    const key = threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id });
    const messageId = contentOnlyThreadKeys.has(key)
      ? threadSearchMatchByKey.get(key)?.messageId
      : undefined;
    if (messageId) {
      requestThreadMessageJump(scopedThreadKey(thread.environmentId, thread.id), messageId);
    }
    searchHistory.remember(searchQuery);
    onSelectThread(thread);
    openSwipeableRef.current?.close();
  };
  const handleOpenThreadPullRequests = (
    thread: EnvironmentThreadShell,
    pr: ThreadPrPresentation,
  ) => {
    onOpenThreadPullRequests(thread, pr);
    openSwipeableRef.current?.close();
  };
  const openThreadBesideMain = useOpenThreadBesideMain();
  const handleOpenInSidePanel = (thread: EnvironmentThreadShell) => {
    openSwipeableRef.current?.close();
    openThreadBesideMain?.open({
      environmentId: String(thread.environmentId),
      threadId: String(thread.id),
    });
  };
  const handleScrollBeginDrag = () => {
    openSwipeableRef.current?.close();
  };
  const onFabScroll = useFabScroll();
  const { swipeEnabled, scrollGateHandlers } = useSwipeableScrollGate({
    onScroll: onFabScroll,
    onScrollBeginDrag: handleScrollBeginDrag,
  });
  const jumpHintByKey = useThreadJumpShortcuts(
    threadListItems,
    listActive,
    handleSelectThread,
    props.onOpenPendingTask,
  );
  // Recycle equality needs project/search data for titles and favicons; keep reorder support and the minute clock on items to limit updates.
  const listExtraData = {
    jumpHintByKey,
    snoozeMenuLocale,
    activeNewTask,
    selectedThreadKey: selectedThreadKey ?? "",
    canOpenInSidePanel: openThreadBesideMain !== null,
    selectionMode,
    selectedThreadKeys,
    preferredFolderProjectKey,
    folderScopeByKey,
    projectByKey,
    projectIconFallbacksByKey,
    projectTitleByProjectKey,
    environmentLabelsById,
    providersByEnvironmentId,
    machineByEnvironmentId,
    settlementEnvironmentIds,
    snoozeEnvironmentIds,
    pinningEnvironmentIds,
    autoSettleOptOutEnvironmentIds,
    titleRegenerationEnvironmentIds,
    snoozePresetsByEnvironmentId,
    rowPermissionsByEnvironmentId,
    threadSearchMatchByKey,
    rowLayout,
    threadSwipes,
    boringSidebarMultilineRows,
    sidebarGroupBy,
    sidebarTagMembershipMode,
    tagRegistry,
  };
  const sidebarItemsAreEqual = (previous: SidebarListItem, item: SidebarListItem): boolean => {
    if (previous.type === "list-shelf-spacer" && item.type === "list-shelf-spacer") {
      return true;
    }
    if (isThreadListRowItem(previous) && isThreadListRowItem(item)) {
      return threadListRowsAreEqual(previous, item);
    }
    if (previous.type === "list-show-more" && item.type === "list-show-more") {
      return previous.hiddenCount === item.hiddenCount && previous.state === item.state;
    }
    return false;
  };
  const renderListItem = ({ item }: { readonly item: SidebarListItem }) => {
    // Pending rows place their own hint, below the section divider they may start with.
    const jumpHint = item.type === "list-pending" ? undefined : jumpHintByKey?.get(item.key);
    // Always a fragment, so the hint coming and going never remounts the row under it.
    return (
      <>
        {renderListRow(item)}
        {jumpHint ? <ThreadJumpHintBadge label={jumpHint} /> : null}
      </>
    );
  };
  const renderListRow = (item: SidebarListItem) => {
    switch (item.type) {
      case "list-shelf-spacer":
        return <ThreadListShelfSpacer store={shelfAnchor.store} />;
      case "list-pending": {
        const pendingScopeKey = scopedProjectKey(
          item.pendingTask.environmentId,
          item.pendingTask.projectId,
        );
        return (
          <ThreadListPendingRow
            pendingTask={item.pendingTask}
            rowLayout={rowLayout}
            selected={
              activeNewTask?.pendingKey === item.pendingTask.key ||
              (item.pendingTask.kind === "pending" &&
                scopedThreadKey(
                  item.pendingTask.environmentId,
                  item.pendingTask.message.threadId,
                ) === selectedThreadKey)
            }
            project={projectByKey.get(pendingScopeKey) ?? null}
            projectDisplayName={projectDisplayNameByKey.get(pendingScopeKey) ?? null}
            projectIconFallbacks={projectIconFallbacksByKey.get(pendingScopeKey)}
            environmentLabel={
              environmentLabelsById.size > 1
                ? (environmentLabelsById.get(item.pendingTask.environmentId) ?? null)
                : null
            }
            environmentMachine={machineByEnvironmentId.get(item.pendingTask.environmentId)}
            pane="sidebar"
            showPendingDivider={item.showPendingDivider}
            jumpHint={jumpHintByKey?.get(item.key)}
            onSelectPendingTask={props.onOpenPendingTask}
            onDeletePendingTask={confirmDeletePendingTask}
            fullSwipeWidth={props.width - 20}
            onSwipeableClose={handleSwipeableClose}
            onSwipeableWillOpen={handleSwipeableWillOpen}
            simultaneousSwipeGesture={sidebarScrollGesture}
          />
        );
      }
      case "list-thread": {
        const thread = item.item.thread;
        const threadKey = scopedThreadKey(thread.environmentId, thread.id);
        const scopeKey = scopedProjectKey(thread.environmentId, thread.projectId);
        const threadProject = projectByKey.get(scopeKey) ?? null;
        const rowPermissions =
          rowPermissionsByEnvironmentId.get(thread.environmentId) ?? DEFAULT_THREAD_ROW_PERMISSIONS;
        return (
          <ThreadListRow
            threadSwipes={threadSwipes}
            rowLayout={rowLayout}
            folderRowsMultiline={boringSidebarMultilineRows}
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
            selectionMode={selectionMode}
            multiSelected={selectedThreadKeys.has(threadKey)}
            onStartMultiSelect={startSelection}
            onToggleMultiSelect={toggleSelection}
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
            project={projectByKey.get(scopeKey) ?? null}
            projectDisplayName={projectDisplayNameByKey.get(scopeKey) ?? null}
            projectIconFallbacks={projectIconFallbacksByKey.get(scopeKey)}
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
                    threadSearchMatchKey({
                      environmentId: thread.environmentId,
                      threadId: thread.id,
                    }),
                  )
                : undefined
            }
            searchQuery={threadSearch.query}
            pane="sidebar"
            selected={
              !activeNewTask &&
              scopedThreadKey(thread.environmentId, thread.id) === selectedThreadKey
            }
            fullSwipeWidth={props.width - 20}
            onSelectThread={handleSelectThread}
            onOpenInSidePanel={
              openThreadBesideMain?.canOpen({
                environmentId: String(thread.environmentId),
                threadId: String(thread.id),
              })
                ? handleOpenInSidePanel
                : undefined
            }
            onOpenThreadPullRequests={handleOpenThreadPullRequests}
            onDeleteThread={confirmDeleteThread}
            onArchiveThread={archiveThread}
            onRenameThread={renameThread}
            onRegenerateThreadTitle={regenerateThreadTitle}
            titleRegenerationSupported={titleRegenerationEnvironmentIds.has(thread.environmentId)}
            canOperateThread={rowPermissions.canOperateThread}
            triageOnly={rowPermissions.triageOnly}
            canShareWithGuest={rowPermissions.canShareWithGuest}
            canMoveThreads={rowPermissions.canMoveThreads}
            settlementSupported={settlementEnvironmentIds.has(thread.environmentId)}
            onSettleThread={settleThread}
            snoozeSupported={snoozeEnvironmentIds.has(thread.environmentId)}
            snoozePresets={snoozePresetsByEnvironmentId.get(thread.environmentId)}
            pinningSupported={pinningEnvironmentIds.has(thread.environmentId)}
            autoSettleOptOutSupported={autoSettleOptOutEnvironmentIds.has(thread.environmentId)}
            reorderSupported={item.reorderSupported}
            canMoveUp={item.canMoveUp}
            canMoveDown={item.canMoveDown}
            moveUpDestination={item.moveUpDestination}
            moveDownDestination={item.moveDownDestination}
            onSnoozeThread={snoozeThread}
            onUnsnoozeThread={unsnoozeThread}
            onUnsettleThread={unsettleThread}
            onPinThread={pinThread}
            onUnpinThread={unpinThread}
            onSetThreadAutoSettle={setThreadAutoSettle}
            onMoveThread={handleMoveThread}
            onSwipeableClose={handleSwipeableClose}
            onSwipeableWillOpen={handleSwipeableWillOpen}
            simultaneousSwipeGesture={sidebarScrollGesture}
          />
        );
      }
      case "list-tag-group":
      case "list-tag-group-more":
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
          pane: "sidebar",
        });
      case "list-project-folder":
      case "list-project-folder-more":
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
          pane: "sidebar",
        });
      case "list-working-shelf":
        return (
          <ThreadListWorkingShelfHeader
            count={item.count}
            disabled={item.disabled}
            expanded={item.expanded}
            onToggle={toggleWorkingShelf}
            pane="sidebar"
          />
        );
      case "list-snoozed-shelf":
        return (
          <ThreadListSnoozedShelfHeader
            count={item.count}
            disabled={item.disabled}
            expanded={item.expanded}
            onToggle={toggleSnoozedShelf}
            pane="sidebar"
          />
        );
      case "list-settled-shelf":
        return (
          <ThreadListSettledShelfHeader
            count={item.count}
            disabled={item.disabled}
            expanded={item.expanded}
            onToggle={toggleSettledShelf}
            pane="sidebar"
          />
        );
      case "list-show-more":
        return (
          <ThreadListShowMoreRow
            pane="sidebar"
            hiddenCount={item.hiddenCount}
            {...(item.state === undefined ? {} : { state: item.state })}
            onPress={() =>
              showMoreOlderSettled(olderSettledShelf, olderSettledFailed, showMoreSettled)
            }
          />
        );
    }
  };
  const header = (
    <WorkspaceListHeader
      accessibilityLabel={gt`${{ appName: "T3 Code" }}, Threads`}
      onOpenEnvironments={props.onOpenEnvironmentSettings}
      onOpenSettings={props.onOpenSettings}
      onStartNewTask={
        Platform.OS === "android" && floatingTabsEnabled && catalogState.hasConnections
          ? props.onStartNewTask
          : undefined
      }
      search={{
        value: props.searchQuery,
        onChangeText: props.onSearchQueryChange,
        placeholder: gt({ context: "search field placeholder" })`Search`,
        accessibilityLabel: gt`Search threads`,
      }}
      selection={{
        environments,
        projects: projectFilterOptions,
        selectedEnvironmentId: options.selectedEnvironmentId,
        selectedProjectKeys: selectedProjectScopes.map((scope) => scope.key),
        hiddenProjectKeys,
        onEnvironmentChange: setSelectedEnvironmentId,
        onProjectsChange: setSelectedProjectKeys,
        viewOptions: {
          groupBy: sidebarGroupBy,
          membershipMode: sidebarTagMembershipMode,
          onGroupByChange: setSidebarGroupBy,
          onMembershipModeChange: setSidebarTagMembershipMode,
        },
        ...(triageEnabled
          ? {
              actionableFilter: {
                active: actionableOnly,
                count: actionableCounts.count,
                hasPendingAttention: actionableCounts.hasPendingAttention,
                onToggle: () => {
                  toggleMobileActionableFilter();
                },
              },
            }
          : {}),
      }}
      sidebar={{
        width: props.width,
        visible: props.visible,
        onRequestVisibility: props.onRequestVisibility,
      }}
    />
  );
  const showAddEnvironment =
    !catalogState.isLoadingConnections &&
    !catalogState.hasReadyEnvironment &&
    !catalogState.hasConnectingEnvironment;
  const hasNoActionableRows =
    actionableOnly &&
    props.searchQuery.trim().length === 0 &&
    threadListLayout.items.every((item) => item.variant === "slim");
  const actionableEmptyHeader =
    hasNoActionableRows && listItems.length > 0 ? (
      <View className="items-center gap-2 px-3 py-5">
        <Text className="text-center text-sm text-drawer-foreground-muted">
          {gt`No threads needing your action`}
        </Text>
        <Button
          tone="secondary"
          size="compact"
          label={gt`Show all threads`}
          onPress={() => setMobileActionableFilterActive(false)}
        />
      </View>
    ) : null;
  const listEmpty = (
    <View>
      <Text
        className={
          Platform.OS === "android"
            ? "px-4 py-4 text-center text-sm text-drawer-foreground-muted"
            : "px-2 py-4 text-sm text-drawer-foreground-muted"
        }
      >
        {catalogState.isLoadingConnections
          ? gt`Loading threads…`
          : showAddEnvironment
            ? gt`No environments connected`
            : props.searchQuery.trim().length > 0
              ? threadSearch.isPending
                ? gt`Searching thread messages…`
                : threadSearch.failed
                  ? gt`Couldn't search thread messages`
                  : gt`No matching threads`
              : actionableOnly
                ? gt`No threads needing your action`
                : selectedProjectScopes.length === 1
                  ? gt`No threads in ${{ project: selectedProjectScopes[0]!.title }}`
                  : selectedProjectScopes.length > 1
                    ? gt`No threads in selected projects`
                    : gt`No threads yet`}
      </Text>
      {showAddEnvironment ? (
        <View className={Platform.OS === "android" ? "self-center" : "px-2"}>
          <Button
            tone="primary"
            size="compact"
            icon="plus"
            label={gt`Add environment`}
            onPress={props.onOpenEnvironmentSettings}
          />
        </View>
      ) : actionableOnly && props.searchQuery.trim().length === 0 ? (
        <View className={Platform.OS === "android" ? "self-center" : "px-2"}>
          <Button
            tone="secondary"
            size="compact"
            label={gt`Show all threads`}
            onPress={() => setMobileActionableFilterActive(false)}
          />
        </View>
      ) : null}
    </View>
  );

  const tagOverlays = (
    <>
      {pickerLaunch !== null ? (
        <RepositoryScopePickerSheet
          projects={projects}
          tagRegistry={tagRegistry}
          environments={pickerEnvironments}
          initialTagFilter={pickerLaunch.initialTagFilter}
          initialSelectedKeys={pickerLaunch.initialSelectedKeys}
          initialEnvironmentId={options.selectedEnvironmentId}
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
            projects,
            tagRegistry,
            environmentLabelsById,
            preferredEnvironmentId: options.selectedEnvironmentId,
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
    </>
  );

  if (Platform.OS === "ios") {
    return (
      <>
        {header}
        <BookmarkEntry
          environmentId={options.selectedEnvironmentId ?? searchEnvironmentIds[0] ?? null}
        />
        <View ref={bindContainer} className="flex-1">
          <SwipeableScrollGateProvider enabled={swipeEnabled}>
            <GestureDetector gesture={sidebarScrollGesture}>
              <AnimatedLegendList
                ref={listRef}
                onLayout={shelfAnchor.sync}
                onLoad={shelfAnchor.sync}
                renderScrollComponent={NativeScrollView}
                itemLayoutAnimation={THREAD_LIST_ROW_LAYOUT}
                data={listItems}
                drawDistance={500}
                estimatedItemSize={64}
                maintainVisibleContentPosition={maintainVisibleContentPosition}
                extraData={listExtraData}
                getItemType={(item) =>
                  item.type === "list-thread"
                    ? `list-thread:${item.item.variant}${item.item.variant === "folder" && boringSidebarMultilineRows ? "-multiline" : ""}`
                    : item.type
                }
                itemsAreEqual={sidebarItemsAreEqual}
                keyExtractor={(item) => item.key}
                renderItem={renderListItem}
                automaticallyAdjustsScrollIndicatorInsets
                // The column lays the list under its bar, glass or solid; UIKit insets it past both.
                contentInsetAdjustmentBehavior="automatic"
                contentContainerStyle={[
                  styles.threadListContent,
                  {
                    paddingBottom: iosListPaddingBottom,
                    paddingTop: 6,
                  },
                ]}
                keyboardDismissMode="on-drag"
                keyboardShouldPersistTaps="handled"
                {...scrollGateHandlers}
                recycleItems
                scrollEventThrottle={16}
                showsVerticalScrollIndicator={false}
                style={styles.threadList}
                ListHeaderComponent={actionableEmptyHeader}
                ListEmptyComponent={listEmpty}
              />
            </GestureDetector>
          </SwipeableScrollGateProvider>
          <ThreadUndoNotice
            visible={props.visible}
            onOpenThread={props.onOpenThread}
            onClearanceChange={setNoticeClearance}
            selectionBar={selectionBar}
          />
          {tagOverlays}
        </View>
      </>
    );
  }

  return (
    <View testID="thread-navigation-sidebar" className="flex-1 bg-header">
      {header}
      <BookmarkEntry
        environmentId={options.selectedEnvironmentId ?? searchEnvironmentIds[0] ?? null}
      />
      <View
        ref={bindContainer}
        className="flex-1"
        style={{
          marginHorizontal: 4,
          paddingBottom: insets.bottom,
          backgroundColor: drawerColor,
          borderTopLeftRadius: 28,
          borderTopRightRadius: 28,
          overflow: "hidden",
        }}
      >
        {listItems.length === 0 ? (
          <View className="flex-1 items-center justify-center">{listEmpty}</View>
        ) : (
          <SwipeableScrollGateProvider enabled={swipeEnabled}>
            <GestureDetector gesture={sidebarScrollGesture}>
              {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- The Android sidebar has no native header to register with. */}
              <AnimatedLegendList
                ref={listRef}
                onLayout={shelfAnchor.sync}
                onLoad={shelfAnchor.sync}
                itemLayoutAnimation={THREAD_LIST_ROW_LAYOUT}
                data={listItems}
                drawDistance={500}
                estimatedItemSize={64}
                maintainVisibleContentPosition={maintainVisibleContentPosition}
                extraData={listExtraData}
                getItemType={(item) =>
                  item.type === "list-thread"
                    ? `list-thread:${item.item.variant}${item.item.variant === "folder" && boringSidebarMultilineRows ? "-multiline" : ""}`
                    : item.type
                }
                itemsAreEqual={sidebarItemsAreEqual}
                keyExtractor={(item) => item.key}
                renderItem={renderListItem}
                contentContainerStyle={{
                  paddingBottom: androidListPaddingBottom,
                  paddingTop: 6,
                }}
                keyboardDismissMode="on-drag"
                keyboardShouldPersistTaps="handled"
                {...scrollGateHandlers}
                recycleItems
                scrollEventThrottle={16}
                showsVerticalScrollIndicator={false}
                style={styles.threadList}
                ListHeaderComponent={actionableEmptyHeader}
                ListEmptyComponent={listEmpty}
              />
            </GestureDetector>
          </SwipeableScrollGateProvider>
        )}
      </View>
      <ThreadUndoNotice
        visible={props.visible}
        onOpenThread={props.onOpenThread}
        onClearanceChange={setNoticeClearance}
        selectionBar={selectionBar}
      />
      {tagOverlays}
    </View>
  );
}

const styles = StyleSheet.create({
  threadList: {
    flex: 1,
  },
  threadListContent: {
    paddingHorizontal: 8,
  },
});
