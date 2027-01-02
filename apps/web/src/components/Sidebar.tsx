import { BookmarkEntry } from "./chat/MessageBookmarks";
import { useUiTranslation } from "../hooks/useUiTranslation";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useGT, useMessages, plural, part, type M } from "gt-react";

import { useSearchQueryHistoryStore } from "../searchQueryHistoryStore";
import { attachSidebarTree } from "../lib/sidebarTree";
import { type EnvironmentId, type ScopedProjectRef } from "@t3tools/contracts";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  dropThreadContext,
  endThreadContextDrag,
  moveThreadContextDrag as moveThreadContextDragGhost,
} from "./chat/threadContextDrag";
import { discardComposerDraft } from "../lib/discardComposerDraft";
import { requestCustomSnooze } from "./customSnoozeDialogStore";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import {
  closestCenter,
  DndContext,
  pointerWithin,
  useSensor,
  useSensors,
  type AutoScrollOptions,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type Modifier,
} from "@dnd-kit/core";
import {
  SortableContext,
  verticalListSortingStrategy,
  type SortingStrategy,
} from "@dnd-kit/sortable";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  canSnooze,
  effectiveSnoozed,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  asLaunchingThread,
  createInboxReturnTracker,
  inboxActiveOrder,
  isThreadWorking,
  sortInboxThreadsByReturn,
} from "@t3tools/client-runtime/state/thread-inbox";
import {
  createMemoizedSettledThreadSorter,
  deriveThreadListShelves,
  partitionThreadList,
  PROJECT_FOLDER_PREVIEW_COUNT,
  resolveOlderSettledScopes,
  searchThreadList,
  THREAD_LIST_SETTLED_INITIAL_COUNT,
  THREAD_LIST_SETTLED_PAGE_COUNT,
} from "@t3tools/client-runtime/state/thread-list";
import {
  activeSortKeys,
  sortActiveThreadsByOrderKey,
  sortSettledThreads,
} from "@t3tools/client-runtime/state/thread-sort";
import {
  filterSearchableThreads,
  groupProjectIdsByEnvironment,
  nextShownOrder,
  threadSearchMatchKey,
  threadSearchSubject,
  type ShownOrder,
} from "@t3tools/client-runtime/state/thread-search";
import { foldSearchQuery, rankMessageMatches } from "@t3tools/shared/paletteSearch";
import { findForMessageMatch, openThreadFindOnQuery } from "./chat/threadFindStore";
import {
  threadRuntimeCanArchive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  parseScopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
  scopedProjectKey,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  type ContextMenuSource,
  type ScopedThreadRef,
  type TagEntity,
  type TagId,
  type ThreadId,
} from "@t3tools/contracts";
import { resolveDraftProjectSelection } from "@t3tools/client-runtime/operations/create-workspace";
import { normalizeProjectPathForComparison } from "@t3tools/client-runtime/state/projects";
import {
  deriveTagBoundRepositories,
  isMultiRootProject,
  orderPickerEnvironments,
  resolveTagQuickStartAction,
  resolveThreadRepositoryPaths,
  type ThreadRepositoryPathInput,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  buildSidebarGroupedSections,
  computeScratchTagDropUpdate,
} from "@t3tools/client-runtime/state/sidebar-tag-projection";
import { resolveActiveCanonicalTagIds } from "@t3tools/client-runtime/state/tags";
import {
  hasUnseenCompletion,
  isThreadActionable,
  isThreadPendingAttention,
  resolveNextActionableThreadKey,
} from "@t3tools/client-runtime/state/thread-status";
import { resolveListedAncestorThreadRef } from "@t3tools/client-runtime/state/threads";

import { ChevronDownIcon, InboxIcon, PlusIcon } from "lucide-react";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { type AnyRouter, type HistoryState, useMatches, useRouter } from "@tanstack/react-router";
import { useShallow } from "zustand/react/shallow";

import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { isElectron } from "../env";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
  threadTraversalDirectionFromCommand,
} from "../keybindings";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { isMacPlatform } from "~/lib/utils";
import { readLocalApi } from "../localApi";
import { configuredHostedAppUrl } from "../hostedPairing";
import { useSidebarPendingFileDropStore } from "../sidebarPendingFileDropStore";
import {
  registerJumpToNextActionableThread,
  setSidebarActionableFilterActive,
  toggleSidebarActionableFilter,
  useSidebarActionableFilterActive,
} from "../sidebarTriageStore";
import { SidebarFolderDrop } from "./sidebar/SidebarFolderDrop";
import {
  buildProjectGroups,
  isSubfolderOfRepositoryGroup,
  memberIconFallbacks,
  pickableProjectGroups,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  buildProjectDisambiguatorMap,
  buildSidebarProjectPickerEntries,
  filterSidebarProjectScopeKeysByEnvironment,
  formatDisambiguatedProjectName,
  projectGroupsSpanEnvironments,
  resolveSidebarProjectScope,
  createSidebarProjectScopeKeyResolver,
  getSidebarProjectSettingsKey,
  type SidebarProjectSnapshot,
} from "../sidebarProjectGrouping";
import { resolveProjectExpanded, useUiStateStore } from "../uiStateStore";
import { resolveProjectRepositoryKey, useMergedTagRegistry, useTagActions } from "../state/tags";
import {
  RepositoryScopePicker,
  resolvePickerClientHostEnvironmentId,
  type RepositoryScopePickerSelection,
} from "./RepositoryScopePicker";
import { ScratchThreadTagDialog, TagEditDialog } from "./ScratchThreadTagDialog";
import { useIsClientHostEnvironment } from "../state/clientHostEnvironment";
import { localEnvironmentIdAtom } from "../state/primaryEnvironment";
import { useScratchProject } from "../hooks/useScratchProject";
import {
  SidebarTagGroupHeader,
  TAG_GROUP_DROP_PREFIX,
  tagGroupRowId,
} from "./sidebar/SidebarTagGroupHeader";
import {
  getThreadKeysToDeselectAfterDelete,
  useThreadSelectionStore,
} from "../threadSelectionStore";
import {
  canTurnThreadIntoProject,
  useMarkThreadVisited,
  useThreadActions,
} from "../hooks/useThreadActions";
import {
  buildThreadAutoMergeMenuOption,
  useThreadAutoMergeAction,
} from "../hooks/useThreadAutoMergeAction";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useProjectPin } from "../hooks/useProjectGroupUpdate";
import { useSidebarProjectGroupViews } from "../hooks/useSidebarProjectGroups";
import { isCommandPaletteOpen, openCommandPalette } from "../commandPaletteBus";
import { registerAdvanceToNextThread } from "../advanceToNextThread";
import { registerSettleAndAdvance, registerSnoozeAndAdvance } from "../settleAndAdvance";
import { resolveThreadActionProjectRef, startNewThreadFromContext } from "../lib/chatThreadActions";
import { readNewThreadProjectRef } from "../lib/newThreadProject";
import { useClientSettings } from "../hooks/useSettings";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { useNowMinute } from "../hooks/useNowMinute";
import {
  useEnvironmentIdentities,
  useConnectedEnvironmentIds,
  useEnvironmentMachines,
  usePrimaryEnvironmentId,
} from "../state/environments";
import {
  readProjects,
  readThreadShell,
  useAllEnvironmentProjectSnapshotsReady,
  useDelegatedUnderParent,
  useProjects,
  useRepositoryUsage,
  useServerConfigs,
  useQuietThreadShells,
} from "../state/entities";
import { usePagePanelRef } from "../state/pagePanel";
import { environmentPresentations } from "../state/presentation";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../state/server";
import { environmentProjects } from "../state/projects";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../state/olderSettledShelf";
import { useThreadSearch } from "../state/queries";
import { threadTriagePermitted, useOrchestrationCommand } from "../state/use-orchestration-command";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentsWithScope,
} from "../state/session";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { canShareWithGuestAtom } from "./chat/guestShareAvailability";
import { openGuestShareDialog } from "./chat/guestShareDialogState";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import { canMoveThreadWorkspace, openThreadWorkspaceDialog } from "../state/threadWorkspace";
import { openThreadHandoffDialog, readCanMoveThreads } from "../state/threadHandoff";
import {
  buildThreadRouteParams,
  resolveActiveThreadRouteRef,
  resolveThreadRouteTarget,
} from "../threadRoutes";
import type { SidebarThreadSummary } from "../types";
import { resolveSidebarRowLayout } from "./sidebar/sidebarRowLayout";
import { cn } from "~/lib/utils";
import {
  buildDraftActionMenuItems,
  buildSidebarThreadMenuItems,
  canMarkLatestRunUnread,
  joinMenuGroups,
  isThreadTriageAction,
  threadActionRequiresOperate,
} from "./threadActionMenu.logic";
import { closeThreadPopout, isThreadPoppedOut, threadPopoutsSupported } from "../threadPopoutStore";
import { useRightPanelStore } from "../rightPanelStore";
import { popOutThread } from "../threadPopoutActions";
import {
  usePreviousThreadHighlightEnabled,
  usePreviousThreadHighlightStyle,
} from "../hooks/usePreviousThreadHighlight";
import { usePreviousVisitedThreadKey } from "./recentThreads/recentThreadVisitsStore";
import {
  applySidebarThreadDrop,
  groupSidebarThreadsByProject,
  sidebarFolderExpansionKeys,
  buildBulkTitleRegenerationContextMenuItem,
  buildBulkUnpinContextMenuItem,
  deleteSelectedThreadEntries,
  isSidebarNestedLinkClick,
  isTrailingDoubleClick,
  orderItemsByPreferredIds,
  planGroupedSidebarReorder,
  planSidebarThreadDrop,
  resolveAdjacentThreadId,
  resolvePreviousTrailSegments,
  resolveSidebarSweepKeys,
  resolveSidebarDropTarget,
  resolveSidebarDropVerb,
  resolveSidebarReorderableThreadKeys,
  scopeSidebarDelegatedUnderParent,
  shouldCreateNewThreadInCurrentProject,
  resolveScopedNewThreadProjectRef,
  shouldNavigateAfterThreadPark,
  resolveThreadLastVisitedAt,
  sidebarListItemId,
  sidebarThreadKeyAtY,
  useSnoozeWakeClock,
  threadShortcutContext,
  useThreadJumpHintsVisible,
  type PreviousTrailSegment,
  type SidebarListItem,
  type SidebarSection,
} from "./Sidebar.logic";
import {
  createSidebarCollisionDetection,
  createSidebarSortingStrategy,
  rejectCollisionsAtOrBelowY,
  restrictBelowSidebarLabel,
  restrictCarriedRowsToScrollContent,
} from "./Sidebar.drag";
import { SidebarPointerSensor } from "./Sidebar.pointer";
import { createSidebarListMotion } from "./Sidebar.motion";
import { createSidebarShiftGuard } from "./Sidebar.shiftGuard";
import {
  pickSnoozePreset,
  resolveSnoozePresets,
  snoozeWakeLabel,
  type SnoozePreset,
} from "./Sidebar.snooze";
import { deriveProviderEntriesByEnvironment } from "../providerInstances";
import { useStableCallback } from "../hooks/useStableCallback";
import {
  resolveSidebarRouteReveal,
  type SidebarRouteReveal,
  suppressSidebarRouteScopeWiden,
  useActiveRowReveal,
} from "./sidebar/routeReveal";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { titleRegenerationToast } from "./threadTitleRegenerationToast";
import { copyThreadReference } from "../lib/copyThreadReference";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { blockConfirmationShortcut, isInsideKeybindingCapture } from "../shortcuts/dispatcher";
import { SidebarContent, SidebarGroup, SidebarMenuButton, useSidebarMobile } from "./ui/sidebar";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import {
  SidebarChromeHeader,
  SidebarChromeNotices,
  SidebarNavigationRail,
} from "./sidebar/SidebarChrome";
import { useEnvironmentFilterLabel } from "./sidebar/SidebarEnvironmentFilter";
import { SidebarProjectScopeMenu } from "./sidebar/SidebarProjectScopeMenu";
import { isSidebarUtilityPage } from "./sidebar/mainAppLocation";
import { onNavigationBlocked } from "../lib/navigationBlockers";
import {
  buildBotSupervisionPatch,
  collectBotProjectKeys,
  filterNonBotProjects,
  isBotStandaloneProject,
  isBotSupervisionEligible,
  isBotThread,
  isThreadSupervisedByBot,
  localizedBotName,
} from "../lib/bot";
import { restoreFocusOnThreadReenter } from "../lib/terminalFocus";
import { SidebarThreadHeader } from "./sidebar/SidebarThreadHeader";
import {
  SidebarArchivedSearchItems,
  useSidebarArchivedShelf,
} from "./sidebar/SidebarArchivedThreads";
import { CollapsibleSectionHeader } from "./ui/collapsible-section-header";
import {
  resolveActiveExcludedEnvironmentIds,
  resolveSidebarEnvironmentId,
  useSidebarPreferences,
  useSidebarShelfVisibility,
} from "./sidebar/sidebarPreferences";
import {
  composerDraftHasUserContent,
  DraftId,
  threadHasUnsentDraft,
  useComposerDraftStore,
  usePromotingDraftThreadKeys,
} from "../composerDraftStore";
import { useComposerHandleContext } from "../composerHandleContext";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import {
  SidebarSearchResultRow,
  SortableThreadRow,
  type SidebarProviderEntry,
  type SidebarSweepAction,
} from "./sidebar/SidebarThreadRow";
import {
  draftTerminalLabel,
  SidebarDraftBlock,
  useDraftTerminalLabels,
  useSidebarDrafts,
} from "./sidebar/SidebarDraftBlock";
import {
  SidebarDragBoundary,
  SidebarSectionHeader,
  SidebarSectionPlaceholder,
} from "./sidebar/SidebarListMarkers";

declare module "@tanstack/react-router" {
  interface HistoryState {
    sidebarFileDropId?: string;
  }
}

let nextFileDropNavigationId = 0;

function sameSidebarProviderEntries(
  left: ReadonlyMap<string, SidebarProviderEntry>,
  right: ReadonlyMap<string, SidebarProviderEntry>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [instanceId, entry] of right) {
    const other = left.get(instanceId);
    if (
      other === undefined ||
      other.driverKind !== entry.driverKind ||
      other.enabled !== entry.enabled ||
      other.displayName !== entry.displayName ||
      other.accentColor !== entry.accentColor ||
      other.acpRegistryAgentId !== entry.acpRegistryAgentId ||
      other.acpRegistryIconUrl !== entry.acpRegistryIconUrl ||
      other.models !== entry.models
    ) {
      return false;
    }
  }
  return true;
}

// Resolve providers per environment because default instance ids collide across environments.
export const sidebarProviderEntriesAtom = Atom.make((get) => {
  const providersByEnvironment = get(environmentPresentations.providersByEnvironmentAtom);
  const derived = deriveProviderEntriesByEnvironment(
    [...get(environmentPresentations.serverConfigsAtom)].map(
      ([environmentId, config]) =>
        [environmentId, providersByEnvironment.get(environmentId) ?? [], config.settings] as const,
    ),
  );
  const previous = Option.getOrNull(
    get.self<ReadonlyMap<string, ReadonlyMap<string, SidebarProviderEntry>>>(),
  );
  const next = new Map<string, ReadonlyMap<string, SidebarProviderEntry>>();
  let changed = previous === null || previous.size !== derived.size;
  for (const [environmentId, entries] of derived) {
    const prior = previous?.get(environmentId);
    if (prior !== undefined && sameSidebarProviderEntries(prior, entries)) {
      next.set(environmentId, prior);
    } else {
      next.set(environmentId, entries);
      changed = true;
    }
  }
  return !changed && previous !== null ? previous : next;
}).pipe(Atom.withLabel("sidebar-provider-entries"));

// Most sidebar renders, such as each environment's reconnect, leave a row's props unchanged.
const MemoSortableThreadRow = memo(SortableThreadRow);

// Rows call the strategy only while dragging, so between drags one fixed strategy keeps them still.
const IDLE_SORTING_STRATEGY = () => null;

// A new strategy changes SortableContext's value, which re-renders every row. React Compiler can't
// memoize one built in the sidebar body from the derived drag order, but it memoizes one built here.
function SidebarSortableContext({
  children,
  items,
  dragging,
  enabled,
  settledOrder,
  settledExpanded,
  settledVisibleCount,
  routeThreadKey,
  snoozedThreadCount,
}: Required<
  Omit<Parameters<typeof createSidebarSortingStrategy>[0], "cardHeight" | "slimHeight">
> & {
  dragging: boolean;
  children: ReactNode;
}) {
  const strategy = dragging
    ? createSidebarSortingStrategy({
        items,
        enabled,
        settledOrder,
        settledExpanded,
        settledVisibleCount,
        routeThreadKey,
        snoozedThreadCount,
      })
    : IDLE_SORTING_STRATEGY;
  return (
    <SortableContext items={items.map(sidebarListItemId)} strategy={strategy}>
      {children}
    </SortableContext>
  );
}

function SidebarGroupedSortableContext({
  ids,
  extraDropIds,
  dragging,
  children,
}: {
  ids: readonly string[];
  extraDropIds?: readonly string[];
  dragging: boolean;
  children: ReactNode;
}) {
  const rowCount = ids.length;
  const items =
    extraDropIds !== undefined && extraDropIds.length > 0 ? [...ids, ...extraDropIds] : [...ids];
  const strategy: SortingStrategy = (args) => {
    // Keep sibling rows stationary while hovering an appended tag-group header drop target,
    // without letting overIndex become -1 (which would snap the dragged row back home).
    if (args.activeIndex < 0 || args.overIndex >= rowCount || args.index >= rowCount) return null;
    return verticalListSortingStrategy(
      args.rects.length > rowCount ? { ...args, rects: args.rects.slice(0, rowCount) } : args,
    );
  };
  return (
    <SortableContext items={items} strategy={dragging ? strategy : IDLE_SORTING_STRATEGY}>
      {children}
    </SortableContext>
  );
}

const EMPTY_PROVIDER_ENTRIES: ReadonlyMap<string, SidebarProviderEntry> = new Map();
const EMPTY_THREADS: readonly EnvironmentThreadShell[] = [];
const EMPTY_DRAFT_IDS: readonly DraftId[] = [];

const REVEAL_ROW_CLASS_NAME =
  "flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground aria-disabled:cursor-default";
const SETTLED_SHELF_EXPANDED_KEY = "t3code:sidebar:settled-expanded";
const SNOOZED_SHELF_EXPANDED_KEY = "t3code:sidebar:snoozed-expanded";
const WORKING_SHELF_EXPANDED_KEY = "t3code:sidebar:working-expanded";
const ARCHIVED_SHELF_EXPANDED_KEY = "t3code:sidebar:archived-expanded";
const COLLAPSED_TAG_GROUPS_KEY = "t3code:sidebar:collapsed-tag-groups";
const COLLAPSED_TAG_GROUPS_SCHEMA = Schema.Array(Schema.String);
const EMPTY_COLLAPSED_TAG_GROUPS: readonly string[] = [];

const inboxReturns = createInboxReturnTracker();
const sortSettled = createMemoizedSettledThreadSorter<EnvironmentThreadShell>();

type SidebarOptimisticDrop = {
  readonly key: string;
  readonly sourceSection: SidebarSection;
  readonly section: "pinned" | "active" | "settled";
  readonly occurredAt: string;
  readonly clearsSnooze: boolean;
  readonly order: readonly string[] | null;
  readonly keysAtDrop: ReadonlyMap<string, string | null>;
  readonly assignedKeys: ReadonlyMap<string, string>;
};

/** Stays in the section its rename began in, so a run or a settle does not take the typed title. */
interface SidebarRenamingRow {
  readonly key: string;
  readonly section: SidebarSection;
}

interface SidebarThreadPartitionInput {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly observedThreads: readonly EnvironmentThreadShell[];
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly matchesProjectScope: ((thread: ThreadRepositoryPathInput) => boolean) | null;
  /** Tasks linked environments run for a listed thread; they show under it. */
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly preserveMovedKeys: ReadonlySet<string>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly optimisticDrop: SidebarOptimisticDrop | null;
  readonly renamingRow: SidebarRenamingRow | null;
  readonly workingShelfEnabled: boolean;
  /** Boring mode: folders list active threads by the user's latest message. */
  readonly sortActiveBySend: boolean;
  // Snooze wakes, the queued-turn grace and the Working shelf's exit grace depend
  // on the clock, so the minute tick, the precise snooze-wake tick and the inbox
  // tracker's expiry version are inputs: a new key repartitions.
  readonly clockKey: string;
}

function scrollSidebarToTop(content: HTMLElement | null) {
  content?.closest("[data-slot=scroll-area-viewport]")?.scrollTo({ top: 0 });
}

function threadShellKey(thread: Pick<SidebarThreadSummary, "environmentId" | "id">): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

const NO_DRAGGED_ORDER: readonly string[] = [];
function resolveDraggedSettledOrder(
  drag: { readonly activeKey: string; readonly occurredAt: string },
  threadByKey: ReadonlyMap<string, EnvironmentThreadShell>,
  settledThreads: readonly EnvironmentThreadShell[],
) {
  const thread = threadByKey.get(drag.activeKey);
  if (thread === undefined) return NO_DRAGGED_ORDER;
  return sortSettledThreads([
    ...settledThreads.filter((candidate) => threadShellKey(candidate) !== drag.activeKey),
    applySidebarThreadDrop(thread, "settled", drag.occurredAt),
  ]).map(threadShellKey);
}

function routeThreadOnly(
  threads: readonly EnvironmentThreadShell[],
  routeThreadKey: string | null,
): readonly EnvironmentThreadShell[] {
  if (routeThreadKey === null) return EMPTY_THREADS;
  const routeThread = threads.find((thread) => threadShellKey(thread) === routeThreadKey);
  return routeThread === undefined ? EMPTY_THREADS : [routeThread];
}

// Separate hooks cache maps independently of later Sidebar hooks and preserve dnd-kit inputs.
function useSidebarThreads(input: {
  readonly projectScopeKey: string | null;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly matchesProjectScope: ((thread: ThreadRepositoryPathInput) => boolean) | null;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly optimisticDrop: SidebarOptimisticDrop | null;
  readonly renamingRow: SidebarRenamingRow | null;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly observedThreads: readonly EnvironmentThreadShell[];
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly routeRowThreadKey: string | null;
  readonly departingThreadKey: string | null;
  // Set in boring mode: the project groups to fold active threads into, in order.
  readonly folderGroups: readonly SidebarProjectSnapshot[] | null;
  // Keeps folders with no active threads, so a project the user filtered to or pinned can start one.
  readonly keepEmptyFolders: (group: SidebarProjectSnapshot) => boolean;
  // When true, disables the Working shelf (used for Tag / Repository grouped views).
  readonly disableWorkingShelf?: boolean;
  readonly showSnoozedShelf?: boolean;
  readonly showSettledShelf?: boolean;
}) {
  const {
    projectScopeKey,
    scopedProjectKeys,
    matchesProjectScope,
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    renamingRow,
    threads,
    delegatedUnderParent,
    routeRowThreadKey,
    departingThreadKey,
    folderGroups,
    keepEmptyFolders: keepEmpty,
    disableWorkingShelf = false,
    showSnoozedShelf = true,
    showSettledShelf = true,
  } = input;
  const shelfRouteThreadKey = routeRowThreadKey === departingThreadKey ? null : routeRowThreadKey;
  // Grouped views already separate active work, so only flat mode shows the Working shelf.
  const workingShelfEnabled =
    useClientSettings((s) => s.sidebarWorkingShelfEnabled) &&
    folderGroups === null &&
    !disableWorkingShelf;
  const inboxReturnsVersion = useSyncExternalStore(
    inboxReturns.subscribe,
    inboxReturns.getSnapshot,
  );
  const nowMinute = useNowMinute();
  const movedDraftKeys = useComposerDraftStore(
    useShallow((state) =>
      threads.flatMap((thread) =>
        thread.handoff?.state === "departed" &&
        threadHasUnsentDraft(state, scopeThreadRef(thread.environmentId, thread.id))
          ? [`${thread.environmentId}\u0000${thread.id}`]
          : [],
      ),
    ),
  );
  const preserveMovedKeys = new Set(movedDraftKeys);
  // Minute-quantized clocks would delay second-precise snooze wakes by up to a minute.
  const snoozeWakeClock = useSnoozeWakeClock(threads);
  const [settledShelfExpanded, setSettledShelfExpanded] = useLocalStorage(
    SETTLED_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const [snoozedShelfExpanded, setSnoozedShelfExpanded] = useLocalStorage(
    SNOOZED_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const [workingShelfExpanded, setWorkingShelfExpanded] = useLocalStorage(
    WORKING_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  // Shared with the old per-project sidebar, so folders keep their open state.
  const projectExpandedById = useUiStateStore((store) => store.projectExpandedById);
  const setProjectExpanded = useUiStateStore((store) => store.setProjectExpanded);
  const [showAllFolderKeys, setShowAllFolderKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [settledTail, setSettledTail] = useState({
    scopeKey: projectScopeKey,
    count: THREAD_LIST_SETTLED_INITIAL_COUNT,
  });
  if (settledTail.scopeKey !== projectScopeKey) {
    setSettledTail({ scopeKey: projectScopeKey, count: THREAD_LIST_SETTLED_INITIAL_COUNT });
  }
  const settledVisibleCount =
    settledTail.scopeKey === projectScopeKey
      ? settledTail.count
      : THREAD_LIST_SETTLED_INITIAL_COUNT;

  const partition = partitionSidebarThreads({
    threads,
    observedThreads: input.observedThreads,
    scopedProjectKeys,
    matchesProjectScope,
    delegatedUnderParent,
    preserveMovedKeys,
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    renamingRow,
    workingShelfEnabled,
    sortActiveBySend: folderGroups !== null,
    clockKey: `${nowMinute}:${snoozeWakeClock}:${inboxReturnsVersion}`,
  });

  const { pinnedThreads, activeThreads, workingThreads, snoozedThreads, settledThreads } =
    partition;
  // Older settled threads load in pages; the shelf lists them only as far as they are loaded.
  const olderSettledShelf = useOlderSettledShelf({
    scopes: resolveOlderSettledScopes({
      environmentIds: [...serverConfigs.keys()],
      scopedProjectKeys,
    }),
    expanded: showSettledShelf && settledShelfExpanded,
    visibleCount: settledVisibleCount,
  });
  const shelves = deriveThreadListShelves({
    workingThreads,
    snoozedThreads,
    settledThreads,
    workingShelfExpanded,
    snoozedShelfExpanded,
    settledShelfExpanded,
    workingRouteThreadKey: routeRowThreadKey,
    parkedRouteThreadKey: shelfRouteThreadKey,
    settledLimit: settledVisibleCount,
    isListedSettled: olderSettledShelf.isListed,
    unloadedSettledCount: olderSettledShelf.unloadedCount(partition.visibleThreads),
  });
  const olderSettledFailed = useOlderSettledShelfGrowth(
    olderSettledShelf,
    shelves.listedSettledThreads,
  );
  const {
    settledCount,
    hiddenSettledCount,
    renderedSettledThreads,
    visibleSnoozedThreads,
    visibleWorkingThreads,
  } = shelves;
  const projectFolders =
    folderGroups === null
      ? null
      : groupSidebarThreadsByProject(folderGroups, activeThreads, keepEmpty).map((folder) => {
          const collapsed = !resolveProjectExpanded(
            projectExpandedById,
            sidebarFolderExpansionKeys(folder.group),
          );
          const showAll = !collapsed && showAllFolderKeys.has(folder.group.projectKey);
          // A closed folder previews nothing; either way the open thread stays listed.
          const previewCount = collapsed ? 0 : PROJECT_FOLDER_PREVIEW_COUNT;
          const tail = folder.threads.slice(previewCount);
          const hidden = tail.filter((thread) => threadShellKey(thread) !== routeRowThreadKey);
          const listsAll = showAll || hidden.length === 0;
          return {
            group: folder.group,
            collapsed,
            threads: listsAll
              ? folder.threads
              : [
                  ...folder.threads.slice(0, previewCount),
                  ...routeThreadOnly(tail, routeRowThreadKey),
                ],
            hiddenThreads: listsAll ? EMPTY_THREADS : hidden,
            canShowLess: showAll && hidden.length > 0,
          };
        });
  const gatedSnoozedThreads = showSnoozedShelf ? visibleSnoozedThreads : EMPTY_THREADS;
  const gatedSettledThreads = showSettledShelf ? renderedSettledThreads : EMPTY_THREADS;
  const orderedThreads = [
    ...pinnedThreads,
    ...(projectFolders === null
      ? activeThreads
      : projectFolders.flatMap((folder) => folder.threads)),
    ...visibleWorkingThreads,
    ...gatedSnoozedThreads,
    ...gatedSettledThreads,
  ];
  const sectionByThreadKey = new Map<string, SidebarSection>();
  for (const [list, section] of [
    [pinnedThreads, "pinned"],
    [activeThreads, "active"],
    [workingThreads, "working"],
    [snoozedThreads, "snoozed"],
    [settledThreads, "settled"],
  ] as const) {
    for (const thread of list) sectionByThreadKey.set(threadShellKey(thread), section);
  }
  return {
    ...partition,
    threads,
    searchableThreads: [
      ...pinnedThreads,
      ...activeThreads,
      ...workingThreads,
      ...snoozedThreads,
      ...settledThreads,
    ],
    settledVisibleCount,
    settledCount,
    olderSettledShelf,
    olderSettledFailed,
    hiddenSettledCount,
    showMoreSettled: () =>
      setSettledTail((current) => ({
        scopeKey: current.scopeKey,
        count: current.count + THREAD_LIST_SETTLED_PAGE_COUNT,
      })),
    settledShelfExpanded,
    toggleSettledShelf: () => setSettledShelfExpanded((value) => !value),
    snoozedShelfExpanded,
    toggleSnoozedShelf: () => setSnoozedShelfExpanded((value) => !value),
    workingShelfEnabled,
    workingShelfExpanded,
    toggleWorkingShelf: () => setWorkingShelfExpanded((value) => !value),
    projectFolders,
    toggleProjectFolder: (group: SidebarProjectSnapshot) => {
      const keys = sidebarFolderExpansionKeys(group);
      setProjectExpanded(keys, !resolveProjectExpanded(projectExpandedById, keys));
    },
    toggleProjectFolderShowAll: (projectKey: string) =>
      setShowAllFolderKeys((current) => {
        const next = new Set(current);
        if (!next.delete(projectKey)) next.add(projectKey);
        return next;
      }),
    renderedSettledThreads: gatedSettledThreads,
    visibleSnoozedThreads: gatedSnoozedThreads,
    visibleWorkingThreads,
    orderedThreadKeys: orderedThreads.map(threadShellKey),
    // Include collapsed Working threads so actionable filter promotions and next-actionable jumps always resolve.
    threadByKey: new Map(
      [...orderedThreads, ...workingThreads].map(
        (thread) => [threadShellKey(thread), thread] as const,
      ),
    ),
    settledThreadKeys: new Set(settledThreads.map(threadShellKey)),
    snoozedThreadKeys: new Set(snoozedThreads.map(threadShellKey)),
    sectionByThreadKey,
    pinnedKeys: pinnedThreads.map(threadShellKey),
    activeKeys: activeThreads.map(threadShellKey),
    pinnedKeysById: new Map(
      threads.map((thread) => [threadShellKey(thread), thread.pinOrderKey ?? null] as const),
    ),
    activeKeysById: new Map([
      ...threads.map((thread) => [threadShellKey(thread), thread.activeOrderKey ?? null] as const),
      ...[
        ...activeSortKeys(
          activeThreads,
          workingShelfEnabled ? inboxActiveOrder(partition.inboxReturnAt) : undefined,
          partition.visibleThreads,
        ),
      ].map(([thread, key]) => [threadShellKey(thread), key] as const),
    ]),
  };
}

function partitionSidebarThreads(input: SidebarThreadPartitionInput) {
  const {
    threads,
    scopedProjectKeys,
    matchesProjectScope,
    delegatedUnderParent,
    serverConfigs,
    optimisticDrop,
    renamingRow,
    workingShelfEnabled,
    sortActiveBySend,
  } = input;
  const preciseNow = new Date().toISOString();
  // A filtered-out thread is still active and can return while its environment is hidden.
  const inboxObservation = inboxReturns.observe(
    workingShelfEnabled ? (input.observedThreads ?? threads) : null,
  );
  // Availability gates dragging only; sorting stays consistent across clients.
  const partition = partitionThreadList({
    threads,
    now: preciseNow,
    scopedProjectKeys,
    matchesProjectScope,
    delegatedUnderParent,
    workingShelfEnabled,
    sortActiveBySend,
    isWorking: inboxObservation.isWorking,
    inboxReturnAt: inboxObservation.returnedAt,
    sortSettled,
    heldRow: renamingRow,
    overrideThread:
      optimisticDrop === null
        ? undefined
        : (thread, threadKey) => {
            if (optimisticDrop.key !== threadKey) {
              // A drop can pin a member of the thread's group. Hold it in Pinned until that lands.
              const orderKey = optimisticDrop.assignedKeys.get(threadKey);
              return optimisticDrop.section === "pinned" &&
                orderKey !== undefined &&
                thread.pinnedAt == null
                ? {
                    section: "pinned",
                    thread: {
                      ...thread,
                      pinnedAt: optimisticDrop.occurredAt,
                      pinOrderKey: orderKey,
                    },
                  }
                : null;
            }
            const projected = applySidebarThreadDrop(
              thread,
              optimisticDrop.section,
              optimisticDrop.occurredAt,
              optimisticDrop.assignedKeys.get(threadKey),
            );
            const section: SidebarSection =
              optimisticDrop.section === "pinned"
                ? "pinned"
                : optimisticDrop.section === "settled"
                  ? "settled"
                  : workingShelfEnabled && isThreadWorking(projected)
                    ? "working"
                    : "active";
            return {
              section,
              thread: optimisticDrop.clearsSnooze
                ? projected
                : { ...projected, snoozedAt: thread.snoozedAt, snoozedUntil: thread.snoozedUntil },
            };
          },
  });
  const draggableThreadKeys = resolveSidebarReorderableThreadKeys({
    threads: partition.visibleThreads,
    serverConfigs,
    connectedEnvironmentIds: input.connectedEnvironmentIds,
  });
  return {
    pinnedThreads:
      optimisticDrop?.section !== "pinned" || optimisticDrop.order === null
        ? partition.pinnedThreads
        : orderItemsByPreferredIds({
            items: partition.pinnedThreads,
            preferredIds: optimisticDrop.order,
            getId: threadShellKey,
          }),
    draggableThreadKeys,
    activeThreads:
      optimisticDrop?.section !== "active" || optimisticDrop.order === null
        ? partition.activeThreads
        : orderItemsByPreferredIds({
            items: partition.activeThreads,
            preferredIds: optimisticDrop.order,
            getId: threadShellKey,
          }),
    workingThreads: partition.workingThreads,
    snoozedThreads: partition.snoozedThreads,
    settledThreads: partition.settledThreads,
    visibleThreads: partition.visibleThreads,
    snoozeNow: preciseNow,
    inboxReturnAt: inboxObservation.returnedAt,
  };
}

function isOptimisticDropReleased(input: {
  readonly optimisticDrop: SidebarOptimisticDrop;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly pinnedKeys: readonly string[];
  readonly activeKeys: readonly string[];
  readonly now: string;
}): boolean {
  const { optimisticDrop, threads, pinnedKeys, activeKeys, now } = input;
  const canonicalByKey = new Map(
    threads.map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      thread,
    ]),
  );
  const thread = canonicalByKey.get(optimisticDrop.key);
  if (thread === undefined || thread.archivedAt !== null) {
    return true;
  }
  const canonicalSection = effectiveSnoozed(thread, { now })
    ? "snoozed"
    : thread.settledOverride === "settled"
      ? "settled"
      : thread.pinnedAt != null
        ? "pinned"
        : "active";
  if (
    canonicalSection !== optimisticDrop.sourceSection &&
    canonicalSection !== optimisticDrop.section
  ) {
    return true;
  }
  if (optimisticDrop.order === null) {
    // Settle emits unpin/unsnooze too; hold projected fields and sort times until the whole move completes.
    if (
      canonicalSection === optimisticDrop.section &&
      thread.pinnedAt == null &&
      (!optimisticDrop.clearsSnooze || thread.snoozedUntil == null)
    ) {
      return true;
    }
    return false;
  }
  if (canonicalSection !== optimisticDrop.section) return false;
  if (optimisticDrop.clearsSnooze && thread.snoozedUntil != null) return false;
  const destinationKeys = optimisticDrop.section === "pinned" ? pinnedKeys : activeKeys;
  const canonicalDestination = destinationKeys.flatMap((key) => {
    const canonical = canonicalByKey.get(key);
    return canonical === undefined ? [] : [canonical];
  });
  const keyByThread = new Map(
    canonicalDestination.map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      (optimisticDrop.section === "pinned" ? thread.pinOrderKey : thread.activeOrderKey) ?? null,
    ]),
  );
  const heldOrder = optimisticDrop.order;
  const heldKeys = new Set(heldOrder);
  const membershipChanged =
    destinationKeys.length !== heldOrder.length ||
    destinationKeys.some((key) => !heldKeys.has(key));
  const foreignKeyLanded = destinationKeys.some((threadKey) => {
    const currentKey = keyByThread.get(threadKey) ?? null;
    if (currentKey === (optimisticDrop.keysAtDrop.get(threadKey) ?? null)) return false;
    return currentKey !== optimisticDrop.assignedKeys.get(threadKey);
  });
  const allAssignmentsLanded = [...optimisticDrop.assignedKeys].every(
    ([threadKey, orderKey]) => keyByThread.get(threadKey) === orderKey,
  );
  return membershipChanged || foreignKeyLanded || allAssignmentsLanded;
}

// Build maps in a hook so the compiler can prove they are frozen and cache them.
function useSidebarLookups(
  environmentId: EnvironmentId | null,
  excludedEnvironmentIds: ReadonlySet<EnvironmentId>,
  environments: ReturnType<typeof useEnvironmentIdentities>,
) {
  const isVisibleEnvironment = (id: EnvironmentId) =>
    (environmentId === null || id === environmentId) && !excludedEnvironmentIds.has(id);
  const allProjects = useProjects();
  const projects =
    environmentId === null && excludedEnvironmentIds.size === 0
      ? allProjects
      : allProjects.filter((project) => isVisibleEnvironment(project.environmentId));
  const allServerConfigs = useServerConfigs();
  const serverConfigs =
    environmentId === null && excludedEnvironmentIds.size === 0
      ? allServerConfigs
      : new Map([...allServerConfigs].filter(([id]) => isVisibleEnvironment(id)));
  const providerEntriesByEnvironment = useAtomValue(sidebarProviderEntriesAtom);
  const { projectGroups, allGroupsByKey } = useSidebarProjectGroupViews(
    environmentId,
    excludedEnvironmentIds,
  );
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project] as const),
  );
  const projectDisplayNameByKey = new Map<string, string>([
    ...projects
      .filter((project) => isMultiRootProject(project))
      .map((project) => [`${project.environmentId}:${project.id}`, project.title] as const),
    ...projectGroups.flatMap((group) =>
      group.memberProjectRefs.map((ref) => {
        const key = `${ref.environmentId}:${ref.projectId}` as const;
        const project = projectByKey.get(key);
        return [
          key,
          project && isSubfolderOfRepositoryGroup(group.projectKey, project)
            ? project.title
            : group.displayName,
        ] as const;
      }),
    ),
  ]);
  // Built from projects alone, not the sidebar's groups, which are rebuilt on every thread update
  // and would hand every row new arrays.
  const projectIconFallbacksByKey = new Map(
    buildProjectGroups({
      projects,
      settings: groupingSettings,
      preferredEnvironmentId: primaryEnvironmentId,
      groupScratchProjects: true,
    }).flatMap((group) => {
      const members = group.members.map((member) => member.project);
      return members.flatMap((member) => {
        const fallbacks = memberIconFallbacks(members, group.representative, member);
        return fallbacks.length > 0
          ? [[`${member.environmentId}:${member.id}`, fallbacks] as const]
          : [];
      });
    }),
  );
  return {
    hasAnyProjects: allProjects.length > 0,
    allProjects,
    projects,
    allServerConfigs,
    serverConfigs,
    projectGroups,
    allGroupsByKey,
    environmentLabelById,
    providerEntriesByEnvironment,
    projectByKey,
    projectDisplayNameByKey,
    projectIconFallbacksByKey,
  };
}

function canOperateThreads(
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId">>,
  triage = false,
): boolean {
  return threads.every((thread) =>
    triage
      ? threadTriagePermitted(thread.environmentId)
      : readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope),
  );
}

function checkThreadOperations(
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId">>,
  triage = false,
  m: M,
): boolean {
  if (canOperateThreads(threads, triage)) return true;
  toastManager.add({
    type: "error",
    title: m(msg("Thread action unavailable")),
    description: m(msg("This connection cannot change one or more selected threads.")),
  });
  return false;
}

const SIDEBAR_DRAG_DISTANCE = 6;

// dnd-kit's 20% edge zone at full speed runs the list away while the pointer rests near the bottom.
const SIDEBAR_AUTO_SCROLL: AutoScrollOptions = { threshold: { x: 0, y: 0.05 }, acceleration: 3 };

const SIDEBAR_DRAG_LABEL_HEIGHT = 24;

const threadSearchResultId = (index: number) => `sidebar-thread-search-result-${index}`;

// Continuations that outlive a render read the open thread from the router.
function readRouteThreadKey(router: AnyRouter): string | null {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const draft =
    target?.kind === "draft"
      ? useComposerDraftStore.getState().getDraftSession(target.draftId)
      : null;
  const ref = resolveActiveThreadRouteRef(target, draft);
  return ref === null ? null : scopedThreadKey(ref);
}

export default function Sidebar({ routeReveal }: { routeReveal: SidebarRouteReveal }) {
  const m = useMessages();
  const t = useUiTranslation();
  const gt = useGT();
  const messages = useMessages();
  const [sidebarPreferences, setSidebarPreferences] = useSidebarPreferences();
  const excludedIds = useUiStateStore((store) => store.sidebarExcludedEnvironmentIds);
  const environments = useEnvironmentIdentities();
  const excludedEnvironmentIds = resolveActiveExcludedEnvironmentIds(
    excludedIds,
    environments.map((environment) => environment.environmentId),
  );
  const environmentFilterId = resolveSidebarEnvironmentId(
    sidebarPreferences.environmentId,
    environments,
  );
  const isVisibleEnvironment = (id: EnvironmentId) =>
    (environmentFilterId === null || id === environmentFilterId) && !excludedEnvironmentIds.has(id);
  const {
    hasAnyProjects,
    allProjects,
    projects,
    allServerConfigs,
    serverConfigs,
    projectGroups,
    allGroupsByKey,
    environmentLabelById,
    providerEntriesByEnvironment,
    projectByKey,
    projectDisplayNameByKey,
    projectIconFallbacksByKey,
  } = useSidebarLookups(environmentFilterId, excludedEnvironmentIds, environments);
  const allDelegatedUnderParent = useDelegatedUnderParent();
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const composerRef = useComposerHandleContext();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const confirmThreadDelete = useClientSettings((s) => s.confirmThreadDelete);
  const confirmThreadArchive = useClientSettings((s) => s.confirmThreadArchive);
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const threadPopoutWindowsEnabled = useClientSettings((s) => s.threadPopoutWindowsEnabled);
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const {
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    unpinThread,
    confirmAndUnpinThread,
    turnThreadIntoProject,
    reorderPinnedThread,
    reorderActiveThread,
    markThreadUnread,
    archiveThread,
    deleteThread,
  } = useThreadActions();
  const { armAutoMerge, cancelAutoMerge } = useThreadAutoMergeAction();
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const regenerateThreadTitle = useOrchestrationCommand(threadEnvironment.regenerateTitle, {
    reportFailure: false,
  });
  const updateServerSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const { copyToClipboard: copyPathToClipboard } = useCopyToClipboard<{ path: string }>({
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to copy path`,
          description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
        }),
      );
    },
  });
  const { copyToClipboard: copyBranchToClipboard } = useCopyToClipboard<{ branch: string }>({
    target: {
      target: "branch name",
      unavailableMessage: msg("Clipboard API is unavailable while copying branch name."),
      failureMessage: msg("Failed to copy branch name to the clipboard."),
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to copy branch`,
          description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
        }),
      );
    },
  });
  const { copyToClipboard: copyThreadIdToClipboard } = useCopyToClipboard<{ threadId: ThreadId }>({
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to copy thread ID`,
          description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
        }),
      );
    },
  });
  const sidebarGroupBy = useClientSettings((settings) => settings.sidebarGroupBy);
  const sidebarTagMembershipMode = useClientSettings(
    (settings) => settings.sidebarTagMembershipMode,
  );
  const triageEnabled = useClientSettings((settings) => settings.sidebarTriageEnabled);
  const actionableFilterActive = useSidebarActionableFilterActive();
  const actionableOnly = triageEnabled && actionableFilterActive;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears module-level filter state if the Labs flag is disabled via settings import or reset
  useEffect(() => {
    if (!triageEnabled && actionableFilterActive) {
      setSidebarActionableFilterActive(false);
    }
  }, [actionableFilterActive, triageEnabled]);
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
  const isTagGrouped = sidebarGroupBy !== "none";
  const tagRegistry = useMergedTagRegistry();
  const { updateTag, deleteTag, setScratchThreadTags } = useTagActions();
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const [collapsedTagGroupKeysList, setCollapsedTagGroupKeysList] = useLocalStorage(
    COLLAPSED_TAG_GROUPS_KEY,
    EMPTY_COLLAPSED_TAG_GROUPS,
    COLLAPSED_TAG_GROUPS_SCHEMA,
  );
  const collapsedTagGroupKeys = new Set(collapsedTagGroupKeysList);
  const toggleTagGroup = (groupKey: string) => {
    if (actionableOnly) {
      setTriageCollapsedTagGroupKeys((current) => {
        const next = new Set(current);
        if (!next.delete(groupKey)) next.add(groupKey);
        return next;
      });
      return;
    }
    setCollapsedTagGroupKeysList((current) =>
      current.includes(groupKey)
        ? current.filter((key) => key !== groupKey)
        : [...current, groupKey],
    );
  };
  const [showAllTagGroupKeys, setShowAllTagGroupKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const toggleTagGroupShowAll = (groupKey: string) => {
    setShowAllTagGroupKeys((current) => {
      const next = new Set(current);
      if (!next.delete(groupKey)) next.add(groupKey);
      return next;
    });
  };
  const [repoPickerState, setRepoPickerState] = useState<{
    readonly open: boolean;
    readonly initialTagFilter: TagId | null;
    readonly initialSelectedKeys: ReadonlyArray<string>;
    readonly initialEnvironmentScope?: EnvironmentId | "all" | null;
  }>({
    open: false,
    initialTagFilter: null,
    initialSelectedKeys: [],
    initialEnvironmentScope: null,
  });
  const [scratchTagDialogState, setScratchTagDialogState] = useState<{
    readonly open: boolean;
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly initialTagIds: ReadonlyArray<TagId>;
  } | null>(null);
  const [editingTagState, setEditingTagState] = useState<{
    readonly open: boolean;
    readonly tag: TagEntity | null;
  }>({ open: false, tag: null });
  const tagEditRepositoryUsage = useRepositoryUsage(
    editingTagState.open && editingTagState.tag !== null,
  );
  const [tagMutationPending, setTagMutationPending] = useState(false);
  const folderRowsMultiline = useClientSettings((settings) => settings.boringSidebarMultilineRows);
  const storedRowLayout = useClientSettings((settings) => settings.sidebarRowLayout);
  const [previousThreadHighlightEnabled] = usePreviousThreadHighlightEnabled();
  const [previousThreadHighlightStyle] = usePreviousThreadHighlightStyle();
  const newThreadContext = useHandleNewThread();
  // Row callbacks capture only the handler; the rest of the context changes with the route.
  const { handleNewThread } = newThreadContext;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const localEnvironmentIsClientHost = useIsClientHostEnvironment(localEnvironmentId);
  const { openScratchProject, scratchWorkspaceRootFor } = useScratchProject();
  const clearSelection = useThreadSelectionStore((s) => s.clearSelection);
  const toggleThreadSelection = useThreadSelectionStore((s) => s.toggleThread);
  const rangeSelectTo = useThreadSelectionStore((s) => s.rangeSelectTo);
  const acknowledgeWoke = useMarkThreadVisited();
  // A Settings or Usage modal keeps the thread behind it current.
  const routeTarget = useShownThreadRouteTarget().shownTarget;
  // Read matches, not location, so this agrees with the params routeTarget reads.
  const routeUtilityPathname = useMatches({
    select: (matches) =>
      matches.find((match) => isSidebarUtilityPage(match.pathname))?.pathname ?? null,
  });
  const routeDraftThread = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getDraftSession(routeTarget.draftId) : null,
  );
  const routeDraftRedirect = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getPromotedDraftRedirect(routeTarget.draftId) : null,
  );
  const environmentMachineById = useEnvironmentMachines();
  const projectGroupsRef = useRef(projectGroups);
  const persistedProjectScopeKeys = useUiStateStore((store) => store.sidebarProjectScopeKeys);
  const setPersistedProjectScopeKeys = useUiStateStore((store) => store.setSidebarProjectScopeKeys);
  const allProjectSnapshotsReady = useAllEnvironmentProjectSnapshotsReady();
  const allProjectConfigsReady = useAtomValue(environmentProjects.projectConfigsReadyAtom);
  // Hold dropped rows until server placement is confirmed; block another pickup from replacing the hold.
  const [optimisticDrop, setOptimisticDrop] = useState<SidebarOptimisticDrop | null>(null);
  const threadSearchInputRef = useRef<HTMLInputElement>(null);
  const [threadSearchQuery, setThreadSearchQuery] = useState("");
  const [searchHighlightKey, setSearchHighlightKey] = useState<string | null>(null);
  const [shelfVisibility, setShelfVisibility] = useSidebarShelfVisibility();
  const [archivedShelfExpanded, setArchivedShelfExpanded] = useLocalStorage(
    ARCHIVED_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const [scrollActiveSearchResult, setScrollActiveSearchResult] = useState(true);
  const [isKeyboardSearchHighlight, setIsKeyboardSearchHighlight] = useState(false);
  const allConnectedEnvironmentIds = useConnectedEnvironmentIds();
  const connectedEnvironmentIds =
    environmentFilterId === null && excludedEnvironmentIds.size === 0
      ? allConnectedEnvironmentIds
      : allConnectedEnvironmentIds.filter((id) => isVisibleEnvironment(id));
  const readableEnvironmentIds = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const queuePendingFileDrop = useSidebarPendingFileDropStore((s) => s.queuePendingFileDrop);
  const clearPendingFileDrop = useSidebarPendingFileDropStore((s) => s.clearPendingFileDrop);
  const [renamingThreadRef, setRenamingThreadRef] = useState<ScopedThreadRef | null>(null);
  const canOperateRenamingThread = useEnvironmentScope(
    renamingThreadRef?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  // Losing operate access cancels the rename without committing the title, so
  // the editor does not return and take focus when access comes back.
  if (renamingThreadRef !== null && !canOperateRenamingThread) setRenamingThreadRef(null);
  const renamingThreadKey =
    renamingThreadRef !== null && canOperateRenamingThread
      ? scopedThreadKey(renamingThreadRef)
      : null;
  const [renamingSection, setRenamingSection] = useState<SidebarSection>("active");
  const [renamingTitle, setRenamingTitle] = useState("");
  const renamingOriginalTitleRef = useRef("");
  const settlingThreadKeysRef = useRef(new Set<string>());
  const threadListRef = useRef<HTMLUListElement | null>(null);
  const archivedShelfRef = useRef<HTMLLIElement | null>(null);
  const searchResultsListRef = useRef<HTMLUListElement | null>(null);
  const sidebarContentRef = useRef<HTMLDivElement | null>(null);
  const dragLabelOffsetRef = useRef(0);
  const dragCarriedRef = useRef<{ height: number; contentHeight: number } | null>(null);
  const listMotionRef = useRef<ReturnType<typeof createSidebarListMotion> | null>(null);
  const shiftGuardRef = useRef<ReturnType<typeof createSidebarShiftGuard> | null>(null);
  const [dragState, setDragState] = useState<{
    readonly activeKey: string;
    readonly activeThreadKey: string;
    readonly activeSection: SidebarSection;
    readonly reorderMode: "flat" | "grouped" | "none";
    readonly occurredAt: string;
    readonly activationY: number | null;
    readonly targetSection: SidebarSection | null;
    readonly contextDrag: boolean;
    /** How far drop hints and a row turning into a card can reach past the list end. */
    readonly reach: number;
  } | null>(null);
  const dragSensorRef = useRef<SidebarPointerSensor | null>(null);
  const contextDragKeyRef = useRef<string | null>(null);
  const folderMoveRowRef = useRef<HTMLElement | null>(null);
  const dragScrollRef = useRef<{
    readonly viewport: Element;
    readonly top: number;
    readonly labelHeight: number;
    outside: boolean;
  } | null>(null);
  const [actionSweep, setActionSweep] = useState<{
    action: SidebarSweepAction;
    keys: ReadonlySet<string>;
  } | null>(null);
  const snoozingThreadKeysRef = useRef(new Set<string>());
  const removeFromSelection = useThreadSelectionStore((s) => s.removeFromSelection);
  const openAddProjectCommandPalette = () => {
    if (isMobile) setOpenMobile(false);
    openCommandPalette({ open: "add-project" });
  };
  const routeThreadRef = resolveActiveThreadRouteRef(
    routeTarget,
    routeDraftThread,
    routeDraftRedirect,
  );
  const routeThreadKey = routeThreadRef ? scopedThreadKey(routeThreadRef) : null;
  const pagePanelRef = usePagePanelRef();
  const shortcutPanelRef = routeThreadRef ?? pagePanelRef;

  // A selection made under one scope can hold threads the next scope hides.
  // The viewport outlives the scope and does not anchor, so a new list starts at the top.
  const setProjectScopeKeys = (keys: readonly string[]) => {
    suppressSidebarRouteScopeWiden(routeReveal);
    clearSelection();
    setPersistedProjectScopeKeys(keys);
    scrollSidebarToTop(sidebarContentRef.current);
  };
  // A scope whose project is gone reads as all projects once every snapshot has
  // loaded. The stored keys are left alone, so the scope returns with its project.
  // An archived project's scope reads as all projects, matching the menu.
  const scopeGroups = pickableProjectGroups(projectGroups);
  const isSearchingThreads = threadSearchQuery.trim().length > 0;
  const allThreads = useQuietThreadShells(isSearchingThreads);
  const promotingDraftThreadKeys = usePromotingDraftThreadKeys();
  const observedThreads =
    promotingDraftThreadKeys.length === 0
      ? allThreads
      : allThreads.map((thread) =>
          promotingDraftThreadKeys.includes(threadShellKey(thread))
            ? asLaunchingThread(thread)
            : thread,
        );
  const environmentThreads =
    environmentFilterId === null && excludedEnvironmentIds.size === 0
      ? observedThreads
      : observedThreads.filter((thread) => isVisibleEnvironment(thread.environmentId));
  const botProjectKeys = collectBotProjectKeys(environmentThreads, serverConfigs);
  const threads = environmentThreads.filter((thread) => !isBotThread(thread, serverConfigs));
  const resolveProjectScope = (keys: readonly string[]) =>
    resolveSidebarProjectScope({
      groups: projectGroups,
      allProjects,
      loadedThreads: threads,
      keys,
      settings: projectGroupingSettings,
      canClearMissingScope: allProjectSnapshotsReady && allProjectConfigsReady,
    });
  const chosenProjectScope = resolveProjectScope(persistedProjectScopeKeys);
  const sidebarObservedThreads = observedThreads.filter(
    (thread) => !isBotThread(thread, allServerConfigs),
  );
  const nonBotThreadProjectKeys = new Set(
    threads
      .filter((thread) => thread.archivedAt === null)
      .map((thread) =>
        scopedProjectKey({ environmentId: thread.environmentId, projectId: thread.projectId }),
      ),
  );
  const hiddenBotProjectGroupKeys = new Set(
    projectGroups
      .filter(
        (group) =>
          group.memberProjects.length > 0 &&
          group.memberProjects.every((member) =>
            isBotStandaloneProject(member, botProjectKeys, nonBotThreadProjectKeys),
          ) &&
          !group.memberProjectRefs.some((ref) =>
            nonBotThreadProjectKeys.has(scopedProjectKey(ref)),
          ),
      )
      .map((group) => group.projectKey),
  );
  const delegatedUnderParent = scopeSidebarDelegatedUnderParent(
    environmentFilterId,
    threads,
    allDelegatedUnderParent,
  );
  const routeRowThreadKey =
    routeThreadRef === null
      ? null
      : scopedThreadKey(resolveListedAncestorThreadRef(routeThreadRef, threads));
  const rawPreviousThreadKey = usePreviousVisitedThreadKey(
    previousThreadHighlightEnabled,
    routeRowThreadKey,
    (visitKey) => {
      const ref = parseScopedThreadKey(visitKey);
      return ref === null ? null : scopedThreadKey(resolveListedAncestorThreadRef(ref, threads));
    },
  );
  // The open draft's first send names its thread in place; a finalized draft reached by
  // navigation resolves through its redirect instead, and still reveals.
  const routeKeyInPlace = routeDraftThread?.promotedTo != null;
  // An unsent draft or a utility page such as Pull Requests lists no row but is
  // still a route, so returning to the previous thread counts as a new route;
  // null is left for Settings' gap.
  const routeRevealKey =
    routeRowThreadKey ??
    (routeTarget?.kind === "draft"
      ? `draft:${routeTarget.draftId}`
      : routeUtilityPathname === null
        ? null
        : `page:${routeUtilityPathname}`);

  const routeRevealSourceKey =
    routeThreadKey ??
    (routeTarget?.kind === "draft"
      ? `draft:${routeTarget.draftId}`
      : routeUtilityPathname === null
        ? null
        : `page:${routeUtilityPathname}`);

  // History, the palette and links can open a thread the scope hides or the list
  // scrolled away; a remount starts at the top, so each mount scrolls to the open
  // thread once. Render decides the widening, so the first frame of the new route
  // already lists the row; the active row's ref callback scrolls to it.
  const { hiddenThread: revealHiddenThread } = resolveSidebarRouteReveal({
    reveal: routeReveal,
    routeKey: routeRevealKey,
    routeSourceKey: routeRevealSourceKey,
    routeKeyInPlace,
    isSearching: isSearchingThreads,
    scopedProjectKeys: chosenProjectScope.scopedProjectKeys,
    matchesProjectScope: chosenProjectScope.matchesThread,
    delegatedUnderParent,
    // An unsent draft's key names no thread, so it never scans the list.
    findThread: (key) => {
      if (key !== routeRowThreadKey) return undefined;
      const candidate = threads.find((entry) => threadShellKey(entry) === key);
      if (!candidate) return undefined;
      // Wait for the thread's own project snapshot so multi-environment hydration cannot misread
      // a thread as outside a grouped project scope.
      return projectByKey.has(`${candidate.environmentId}:${candidate.projectId}`)
        ? candidate
        : undefined;
    },
  });
  const revealProjectGroup = (() => {
    if (revealHiddenThread === null) return undefined;
    const direct = scopeGroups.find((group) =>
      group.memberProjectRefs.some(
        (ref) =>
          ref.environmentId === revealHiddenThread.environmentId &&
          ref.projectId === revealHiddenThread.projectId,
      ),
    );
    if (direct !== undefined) return direct;
    const threadPaths = new Set(
      resolveThreadRepositoryPaths(
        revealHiddenThread,
        projectByKey.get(`${revealHiddenThread.environmentId}:${revealHiddenThread.projectId}`),
      ),
    );
    if (threadPaths.size === 0) return undefined;
    return scopeGroups.find((group) =>
      group.memberProjects.some(
        (member) =>
          member.environmentId === revealHiddenThread.environmentId &&
          !member.isScratch &&
          threadPaths.has(normalizeProjectPathForComparison(member.workspaceRoot)),
      ),
    );
  })();
  // A thread of an archived or missing project has no scope to add, so all projects show.
  const widenedProjectScopeKeys =
    revealHiddenThread === null
      ? null
      : revealProjectGroup === undefined
        ? []
        : [...persistedProjectScopeKeys, revealProjectGroup.projectKey];
  const {
    projectGroups: scopedProjectGroups,
    scopedProjectRefs,
    scopedProjectKeys,
    matchesThread: matchesProjectScope,
  } = widenedProjectScopeKeys === null
    ? chosenProjectScope
    : resolveProjectScope(widenedProjectScopeKeys);
  const projectScopeKeys = scopedProjectGroups.map((project) => project.projectKey);
  const projectScopeKey = JSON.stringify([
    environmentFilterId,
    projectScopeKeys,
    [...excludedEnvironmentIds],
  ]);
  const changeEnvironmentFilter = useStableCallback((next: ReadonlySet<EnvironmentId>) => {
    const keys = filterSidebarProjectScopeKeysByEnvironment({
      groups: projectGroups,
      environmentIds: environments.map((environment) => environment.environmentId),
      keys: useUiStateStore.getState().sidebarProjectScopeKeys,
      settings: projectGroupingSettings,
      excludedEnvironmentIds: next,
    });
    suppressSidebarRouteScopeWiden(routeReveal);
    clearSelection();
    setSearchHighlightKey(null);
    scrollSidebarToTop(sidebarContentRef.current);
    if (sidebarPreferences.environmentId !== undefined) {
      setSidebarPreferences(({ environmentId: _old, ...preferences }) => preferences);
    }
    useUiStateStore.setState({
      sidebarExcludedEnvironmentIds: [...next],
      sidebarProjectScopeKeys: [...keys],
    });
  });
  const showAllEnvironments = () => {
    changeEnvironmentFilter(new Set());
  };
  const toggleProjectScopeKey = (key: string) => {
    if (!projectScopeKeys.includes(key)) {
      setProjectScopeKeys([...persistedProjectScopeKeys, key]);
      return;
    }
    const resolveKey = createSidebarProjectScopeKeyResolver({
      groups: projectGroups,
      keys: persistedProjectScopeKeys,
      settings: projectGroupingSettings,
    });
    setProjectScopeKeys(
      persistedProjectScopeKeys.filter((candidate) => resolveKey(candidate) !== key),
    );
  };
  // The widened scope outlives the reveal, so it is written back to the persisted
  // scope. Route changes arrive from history, links and the palette, and only this
  // component holds the project groups that decide a widening, so no single
  // navigation handler can make the write.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes a route reveal's widened project scope back to the persisted sidebar scope and clears selection
  useEffect(() => {
    if (widenedProjectScopeKeys === null) return;
    suppressSidebarRouteScopeWiden(routeReveal);
    clearSelection();
    setPersistedProjectScopeKeys(widenedProjectScopeKeys);
  }, [clearSelection, routeReveal, setPersistedProjectScopeKeys, widenedProjectScopeKeys]);
  const revealActiveRow = useActiveRowReveal(routeReveal, routeRevealKey, routeKeyInPlace);
  const [departingThreadKey, setDepartingThreadKey] = useState<string | null>(null);
  if (departingThreadKey !== null && departingThreadKey !== routeThreadKey) {
    setDepartingThreadKey(null);
  }
  const departRouteThread = (threadKey: string) => setDepartingThreadKey(threadKey);
  const stayOnRouteThread = (threadKey: string) =>
    setDepartingThreadKey((current) => (current === threadKey ? null : current));
  const showProjectEnvironments = projectGroupsSpanEnvironments(projectGroups);
  const rowLayout = resolveSidebarRowLayout(storedRowLayout);
  const visibleScopeGroups = scopeGroups.filter(
    (group) =>
      !hiddenBotProjectGroupKeys.has(group.projectKey) ||
      projectScopeKeys.includes(group.projectKey),
  );
  const projectDisambiguators = buildProjectDisambiguatorMap(visibleScopeGroups);
  const scopedProjectNames = scopedProjectGroups
    .map((project) => formatDisambiguatedProjectName(project, projectDisambiguators))
    .join(", ");
  const menuExcludedEnvironmentIds =
    environmentFilterId === null
      ? excludedEnvironmentIds
      : new Set([
          ...excludedEnvironmentIds,
          ...environments
            .filter((environment) => environment.environmentId !== environmentFilterId)
            .map((environment) => environment.environmentId),
        ]);
  const {
    selected: selectedEnvironments,
    filtered: hasActiveEnvironmentFilter,
    label: activeEnvironmentLabel,
  } = useEnvironmentFilterLabel(environments, menuExcludedEnvironmentIds);
  const activeEnvironmentScopeLabel = hasActiveEnvironmentFilter ? activeEnvironmentLabel : null;
  const activeEnvironmentScopeIsPrivacySensitive =
    hasActiveEnvironmentFilter && selectedEnvironments.length === 1;
  // Archived snapshots load only when the Archived shelf filter is enabled.
  const archivedShelf = useSidebarArchivedShelf({
    enabled: shelfVisibility.archived,
    environmentIds: connectedEnvironmentIds.filter((id) => readableEnvironmentIds.has(id)),
    environmentLabelById,
    projectKeys: scopedProjectKeys,
    matchesProjectScope,
    hasEnvironmentFilter: hasActiveEnvironmentFilter,
    query: threadSearchQuery,
    onClearFilters: () => {
      setThreadSearchQuery("");
      if (hasActiveEnvironmentFilter) showAllEnvironments();
      setProjectScopeKeys([]);
    },
    onOpenThread: (target) => {
      if (isMobile) setOpenMobile(false);
      void router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(target),
      });
    },
    routeThreadKey,
  });
  const searchEnvironmentLabels =
    environmentLabelById.size > 1
      ? Object.fromEntries(
          connectedEnvironmentIds.flatMap((environmentId) => {
            const label = environmentLabelById.get(environmentId);
            return label === undefined ? [] : [[environmentId, label]];
          }),
        )
      : undefined;
  const threadSearch = useThreadSearch(connectedEnvironmentIds, threadSearchQuery, {
    ...(scopedProjectGroups.length === 0
      ? {}
      : { projectIdsByEnvironment: groupProjectIdsByEnvironment(scopedProjectRefs) }),
    ...(searchEnvironmentLabels === undefined
      ? {}
      : { environmentLabels: searchEnvironmentLabels }),
  });
  const routeDraftIdForRows = routeTarget?.kind === "draft" ? routeTarget.draftId : null;
  const draftTerminalLabels = useDraftTerminalLabels();

  const openProjectSettings = useStableCallback(
    (projectGroup: SidebarProjectSnapshot, projectRef?: ScopedProjectRef) => {
      if (isMobile) {
        setOpenMobile(false);
      }
      void router.navigate({
        to: "/projects/$projectKey",
        params: {
          projectKey: getSidebarProjectSettingsKey(
            projectGroup,
            projectGroupingSettings,
            projects,
            projectRef,
          ),
        },
      });
    },
  );
  const projectPin = useProjectPin();
  const completeProjectGroup = (group: SidebarProjectSnapshot) =>
    allGroupsByKey.get(group.projectKey) ?? group;
  const canPinProject = (group: SidebarProjectSnapshot) =>
    projectPin.canPinProjectGroup(completeProjectGroup(group));
  const toggleProjectGroupPin = (group: SidebarProjectSnapshot) =>
    projectPin.toggleProjectGroupPin(completeProjectGroup(group));
  const startThreadInProjectFolder = useStableCallback((group: SidebarProjectSnapshot) => {
    if (isMobile) setOpenMobile(false);
    const [entry] = buildSidebarProjectPickerEntries({
      groups: [group],
      preferredProjectRef: resolveThreadActionProjectRef({
        ...newThreadContext,
        activeThread: newThreadContext.activeThread ?? undefined,
      }),
    });
    const target = entry?.targetProject ?? group;
    void handleNewThread(readNewThreadProjectRef(scopeProjectRef(target.environmentId, target.id)));
  });
  const handleProjectFolderContextMenu = useStableCallback(
    (
      group: SidebarProjectSnapshot,
      position: { x: number; y: number },
      source: ContextMenuSource,
    ) => {
      const api = readLocalApi();
      if (!api) return;
      void (async () => {
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            [
              { id: "new-thread", label: gt`New thread` },
              { id: "copy-path", label: gt`Copy path` },
              ...(canPinProject(group)
                ? [
                    group.pinned
                      ? { id: "unpin", label: gt`Unpin project`, icon: "pin-off" }
                      : { id: "pin", label: gt`Pin project`, icon: "pin" },
                  ]
                : []),
              { id: "project-settings", label: gt`Project settings`, icon: "settings" },
            ],
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        switch (clicked.value) {
          case "new-thread":
            startThreadInProjectFolder(group);
            return;
          case "copy-path":
            copyPathToClipboard(group.workspaceRoot, { path: group.workspaceRoot });
            return;
          case "pin":
          case "unpin":
            projectPin.setProjectGroupPinned(completeProjectGroup(group), clicked.value === "pin");
            return;
          case "project-settings":
            openProjectSettings(group);
            return;
        }
      })();
    },
  );

  const {
    pinnedThreads,
    draggableThreadKeys,
    activeThreads,
    workingThreads,
    snoozedThreads,
    settledThreads,
    visibleThreads,
    snoozeNow,
    inboxReturnAt,
    searchableThreads,
    settledVisibleCount,
    settledCount,
    olderSettledShelf,
    olderSettledFailed,
    hiddenSettledCount,
    showMoreSettled,
    settledShelfExpanded,
    toggleSettledShelf,
    snoozedShelfExpanded,
    toggleSnoozedShelf,
    workingShelfEnabled,
    workingShelfExpanded,
    toggleWorkingShelf,
    renderedSettledThreads,
    visibleSnoozedThreads,
    visibleWorkingThreads,
    orderedThreadKeys,
    threadByKey,
    settledThreadKeys,
    snoozedThreadKeys,
    sectionByThreadKey,
    pinnedKeys,
    activeKeys,
    pinnedKeysById,
    activeKeysById,
  } = useSidebarThreads({
    projectScopeKey,
    scopedProjectKeys,
    matchesProjectScope,
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    renamingRow:
      renamingThreadKey === null ? null : { key: renamingThreadKey, section: renamingSection },
    threads,
    observedThreads: sidebarObservedThreads,
    delegatedUnderParent,
    routeRowThreadKey,
    departingThreadKey,
    folderGroups: null,
    disableWorkingShelf: isTagGrouped,
    showSnoozedShelf: shelfVisibility.snoozed,
    showSettledShelf: shelfVisibility.settled,
    keepEmptyFolders: (group) =>
      scopedProjectGroups.length > 0 || (group.pinned && !group.archived),
  });

  const actionableThreadKeys = (() => {
    if (!triageEnabled) return new Set<string>();
    const set = new Set<string>();
    for (const thread of [...pinnedThreads, ...activeThreads, ...workingThreads]) {
      const key = threadShellKey(thread);
      const lastVisitedAt = resolveThreadLastVisitedAt(
        thread.lastVisitedAt,
        localLastVisitedAtById[key],
      );
      if (
        isThreadActionable(thread, {
          now: snoozeNow,
          lastVisitedAt,
        })
      ) {
        set.add(key);
      }
    }
    return set;
  })();
  const actionableCount = actionableThreadKeys.size;
  const displayedPinnedThreads = actionableOnly
    ? pinnedThreads.filter((thread) => actionableThreadKeys.has(threadShellKey(thread)))
    : pinnedThreads;
  const promotedWorkingThreads = actionableOnly
    ? workingThreads.filter((thread) => actionableThreadKeys.has(threadShellKey(thread)))
    : EMPTY_THREADS;
  const displayedActiveThreads = (() => {
    if (!actionableOnly) return activeThreads;
    const filteredActive = activeThreads.filter((thread) =>
      actionableThreadKeys.has(threadShellKey(thread)),
    );
    if (!isTagGrouped && promotedWorkingThreads.length === 0) return filteredActive;
    const combined =
      promotedWorkingThreads.length === 0
        ? filteredActive
        : [...filteredActive, ...promotedWorkingThreads];
    const sorted =
      isTagGrouped || workingShelfEnabled
        ? sortInboxThreadsByReturn(
            combined,
            isTagGrouped ? undefined : inboxReturnAt,
            visibleThreads,
          )
        : sortActiveThreadsByOrderKey(combined, undefined, visibleThreads);
    return optimisticDrop?.section === "active" && optimisticDrop.order !== null
      ? orderItemsByPreferredIds({
          items: sorted,
          preferredIds: optimisticDrop.order,
          getId: threadShellKey,
        })
      : sorted;
  })();
  const displayedWorkingThreads = actionableOnly ? EMPTY_THREADS : workingThreads;
  const displayedVisibleWorkingThreads = actionableOnly ? EMPTY_THREADS : visibleWorkingThreads;
  const displayedPinnedKeys = actionableOnly
    ? displayedPinnedThreads.map(threadShellKey)
    : pinnedKeys;
  const displayedActiveKeys = actionableOnly
    ? displayedActiveThreads.map(threadShellKey)
    : activeKeys;
  const displayedSectionByThreadKey =
    promotedWorkingThreads.length === 0
      ? sectionByThreadKey
      : new Map([
          ...sectionByThreadKey,
          ...promotedWorkingThreads.map((thread) => [threadShellKey(thread), "active"] as const),
        ]);
  const displayedActiveKeysById =
    actionableOnly && isTagGrouped
      ? new Map([
          ...activeKeysById,
          ...[...activeSortKeys(displayedActiveThreads, inboxActiveOrder(), visibleThreads)].map(
            ([thread, key]) => [threadShellKey(thread), key] as const,
          ),
        ])
      : promotedWorkingThreads.length === 0
        ? activeKeysById
        : new Map([
            ...activeKeysById,
            ...[
              ...activeSortKeys(
                promotedWorkingThreads,
                workingShelfEnabled ? inboxActiveOrder(inboxReturnAt) : undefined,
                visibleThreads,
              ),
            ].map(([thread, key]) => [threadShellKey(thread), key] as const),
          ]);

  const groupedProjection = isTagGrouped
    ? buildSidebarGroupedSections({
        threads: displayedActiveThreads,
        projects: filterNonBotProjects(allProjects, observedThreads, allServerConfigs),
        tagRegistry,
        groupBy: sidebarGroupBy,
        membershipMode: sidebarTagMembershipMode,
        collapsedKeys: actionableOnly ? triageCollapsedTagGroupKeys : collapsedTagGroupKeys,
        showAllKeys: showAllTagGroupKeys,
        selectedThreadKey: routeRowThreadKey,
        previousThreadKey: rawPreviousThreadKey,
        hideEmptyPinnedTags: actionableOnly,
        preserveThreadOrder: actionableOnly,
        isUnread: (thread) => {
          const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
          return hasUnseenCompletion({
            ...thread,
            lastVisitedAt: resolveThreadLastVisitedAt(
              thread.lastVisitedAt,
              localLastVisitedAtById[key],
            ),
          });
        },
        scratchLabel: gt`No project`,
        resolveMessage: messages,
      })
    : null;
  const activeOccurrenceToThreadKey = groupedProjection?.occurrenceToThreadKey ?? null;

  // Ranked across environments as the palette ranks them, so one
  // environment's list does not sit above another's better matches; rows
  // lock in place once multi-environment responses settle or the user navigates.
  const searchCandidates = isSearchingThreads
    ? filterSearchableThreads(searchableThreads)
    : searchableThreads;
  const searchProjectTitleOf = (thread: EnvironmentThreadShell) => {
    const key = `${thread.environmentId}:${thread.projectId}` as const;
    const project = projectByKey.get(key);
    return project && !project.isScratch
      ? (projectDisplayNameByKey.get(key) ?? project.title)
      : null;
  };
  const searchEnvironmentLabelOf =
    environmentLabelById.size > 1
      ? (thread: EnvironmentThreadShell) => environmentLabelById.get(thread.environmentId) ?? null
      : undefined;
  const threadByMatchKey =
    threadSearch.matches.length === 0
      ? null
      : new Map(
          searchCandidates.map((thread) => [
            threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
            thread,
          ]),
        );
  const rankedServerMatches =
    threadByMatchKey === null
      ? []
      : rankMessageMatches(
          threadSearch.matches,
          (match) => {
            const thread = threadByMatchKey.get(threadSearchMatchKey(match));
            return thread
              ? threadSearchSubject(
                  thread,
                  searchProjectTitleOf(thread),
                  searchEnvironmentLabelOf?.(thread),
                )
              : undefined;
          },
          foldSearchQuery(threadSearchQuery),
          // oxlint-disable-next-line react/purity -- Recency ranking samples the clock when the search matches change; the compiler recomputes it only then.
          Date.now(),
          // A list filter, as on mobile: a pick would move rows unexplained.
          { picks: false },
        );
  const serverMatchByKey = new Map(
    rankedServerMatches.map((match) => [threadSearchMatchKey(match), match] as const),
  );
  const [shownMessageOrder, setShownMessageOrder] = useState<ShownOrder | null>(null);
  const messageOrder = nextShownOrder(
    shownMessageOrder,
    threadSearch.query,
    [...serverMatchByKey.keys()],
    Number.POSITIVE_INFINITY,
    { locked: searchHighlightKey !== null || threadSearch.isSettled },
  );
  if (messageOrder !== shownMessageOrder) setShownMessageOrder(messageOrder);
  const { titleMatches: threadTitleResults, contentMatches: threadContentResults } =
    searchThreadList(searchCandidates, threadSearchQuery, new Set(messageOrder.keys), undefined, {
      projectTitleOf: searchProjectTitleOf,
      ...(searchEnvironmentLabelOf === undefined
        ? {}
        : { environmentLabelOf: searchEnvironmentLabelOf }),
      // Keep the unvirtualized sidebar search list bounded when a query matches a large project name.
      titleLimit: 50,
    });
  const threadSearchResults = [...threadTitleResults, ...threadContentResults];
  // Only rows listed for their messages show one, and open find on it.
  const threadSearchMatchByKey = new Map(
    threadContentResults.flatMap((thread) => {
      const key = threadSearchMatchKey({
        environmentId: thread.environmentId,
        threadId: thread.id,
      });
      const match = serverMatchByKey.get(key);
      return match ? [[key, match] as const] : [];
    }),
  );
  const archivedSearchTargets =
    isSearchingThreads && shelfVisibility.archived ? archivedShelf.searchTargets : [];
  const totalSearchResultCount = threadSearchResults.length + archivedSearchTargets.length;
  const threadSearchResultKeys = [
    ...threadSearchResults.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    ),
    ...archivedSearchTargets.map(scopedThreadKey),
  ];

  // The highlight follows its thread, so rows that arrive late do not move
  // it under Enter; a new query starts at the top.
  const searchHighlightIndex =
    searchHighlightKey === null ? 0 : threadSearchResultKeys.indexOf(searchHighlightKey);
  const activeSearchResultIndex = Math.max(0, searchHighlightIndex);
  if (searchHighlightIndex < 0 && !scrollActiveSearchResult) {
    setScrollActiveSearchResult(true);
  }
  const setActiveSearchResultIndex = (index: number | ((index: number) => number)) =>
    setSearchHighlightKey(
      threadSearchResultKeys[
        typeof index === "function" ? index(activeSearchResultIndex) : index
      ] ?? null,
    );
  const moveSearchHighlight = (step: 1 | -1) => {
    const count = totalSearchResultCount;
    setScrollActiveSearchResult(true);
    setIsKeyboardSearchHighlight(true);
    setActiveSearchResultIndex((activeSearchResultIndex + step + count) % count);
  };

  const renderedOrderedThreadKeys = (() => {
    if (groupedProjection === null) {
      if (!actionableOnly) return orderedThreadKeys;
      return [
        ...displayedPinnedKeys,
        ...displayedActiveThreads.map(threadShellKey),
        ...displayedVisibleWorkingThreads.map(threadShellKey),
        ...visibleSnoozedThreads.map(threadShellKey),
        ...renderedSettledThreads.map(threadShellKey),
      ];
    }
    const seen = new Set<string>(displayedPinnedKeys);
    const activeUnique: string[] = [];
    for (const entry of groupedProjection.visibleOccurrences) {
      if (seen.has(entry.threadKey)) continue;
      seen.add(entry.threadKey);
      activeUnique.push(entry.threadKey);
    }
    return [
      ...displayedPinnedKeys,
      ...activeUnique,
      ...displayedVisibleWorkingThreads.map(threadShellKey),
      ...visibleSnoozedThreads.map(threadShellKey),
      ...renderedSettledThreads.map(threadShellKey),
    ];
  })();
  // An archived, deleted or filtered row takes its editor along without a blur. End the rename, or
  // the editor would take focus when the row returns.
  if (renamingThreadKey !== null && !renderedOrderedThreadKeys.includes(renamingThreadKey)) {
    setRenamingThreadRef(null);
  }
  const orderedThreadKeysRef = useRef(renderedOrderedThreadKeys);
  // Read changing maps/sets through refs so streamed events preserve row callbacks.
  const threadByKeyRef = useRef(threadByKey);
  const settledThreadKeysRef = useRef(settledThreadKeys);
  const snoozedThreadKeysRef = useRef(snoozedThreadKeys);

  const { draftIds, routeDraftComposer } = useSidebarDrafts(
    environmentFilterId,
    scopedProjectKeys,
    routeDraftIdForRows,
    draftTerminalLabels,
    excludedEnvironmentIds,
  );
  // Match the rendered order: pinned threads, drafts, then the remaining shelves.
  // Search hides drafts, so they drop out while it is open.
  const listedDraftIds = isSearchingThreads ? EMPTY_DRAFT_IDS : draftIds;
  const draftIdByRowKey = new Map<string, DraftId>(listedDraftIds.map((id) => [`draft:${id}`, id]));
  // Deduplicate multi-homed occurrences so next/previous traversal never cycles and Cmd+1..9 gives each thread one slot.
  const orderedRowKeys = [
    ...displayedPinnedKeys,
    ...draftIdByRowKey.keys(),
    ...(groupedProjection !== null
      ? (() => {
          const seen = new Set<string>(displayedPinnedKeys);
          const firstOccurrences: string[] = [];
          for (const entry of groupedProjection.visibleOccurrences) {
            if (seen.has(entry.threadKey)) continue;
            seen.add(entry.threadKey);
            firstOccurrences.push(entry.occurrenceKey);
          }
          return [
            ...firstOccurrences,
            ...displayedVisibleWorkingThreads.map(threadShellKey),
            ...visibleSnoozedThreads.map(threadShellKey),
            ...renderedSettledThreads.map(threadShellKey),
          ];
        })()
      : actionableOnly
        ? [
            ...displayedActiveThreads.map(threadShellKey),
            ...displayedVisibleWorkingThreads.map(threadShellKey),
            ...visibleSnoozedThreads.map(threadShellKey),
            ...renderedSettledThreads.map(threadShellKey),
          ]
        : orderedThreadKeys.slice(pinnedKeys.length)),
  ];
  const routeDraftRowKey = `draft:${routeDraftIdForRows}`;
  const routeRowKey = draftIdByRowKey.has(routeDraftRowKey) ? routeDraftRowKey : routeRowThreadKey;
  const activeOrderedRowKey = (() => {
    if (routeRowKey === null) return null;
    if (orderedRowKeys.includes(routeRowKey)) return routeRowKey;
    if (activeOccurrenceToThreadKey !== null) {
      return (
        orderedRowKeys.find((rowKey) => activeOccurrenceToThreadKey.get(rowKey) === routeRowKey) ??
        null
      );
    }
    return null;
  })();

  const jumpLabelByKey = (() => {
    const mapping = new Map<string, string>();
    for (const [index, rowKey] of orderedRowKeys.entries()) {
      const jumpCommand = threadJumpCommandForIndex(index);
      if (!jumpCommand) break;
      const label = shortcutLabelForCommand(keybindings, jumpCommand);
      if (label) mapping.set(rowKey, label);
    }
    return mapping;
  })();

  const navigateToThread = (threadRef: ScopedThreadRef, state?: HistoryState) => {
    if (useThreadSelectionStore.getState().selectedThreadKeys.size > 0) {
      clearSelection();
    }
    if (isMobile) {
      setOpenMobile(false);
    }
    return router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
      ...(state ? { state } : {}),
    });
  };

  const navigateToDraft = (draftId: DraftId, state?: HistoryState) => {
    clearSelection();
    if (isMobile) {
      setOpenMobile(false);
    }
    return router.navigate({
      to: "/draft/$draftId",
      params: { draftId },
      ...(state ? { state } : {}),
    });
  };

  const handleFileDrop = async (target: ScopedThreadRef | DraftId, files: File[]) => {
    const location =
      typeof target === "string"
        ? ({ to: "/draft/$draftId", params: { draftId: target } } as const)
        : ({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(target) } as const);
    const landedBefore = router.buildLocation(location).pathname === router.state.location.pathname;
    if (landedBefore) {
      queuePendingFileDrop({ target, files });
      return;
    }

    // Hand files to the composer only once this drop's own history entry commits. Wait on that
    // entry, not navigate: TanStack leaves navigate pending when a blocker declines the push,
    // and settles it early when a later navigation starts.
    const navigationId = `sidebar-file-drop-${(nextFileDropNavigationId += 1)}`;
    const settled = Promise.withResolvers<void>();
    let queuedId: string | null = null;
    const unsubscribeCommit = router.history.subscribe(({ location }) => {
      if (location.state.sidebarFileDropId !== navigationId) return;
      if (queuedId === null) queuedId = queuePendingFileDrop({ target, files });
      settled.resolve();
    });
    const unsubscribeBlocked = onNavigationBlocked(router.history, (state) => {
      if (state.sidebarFileDropId === navigationId) settled.resolve();
    });
    const state = { sidebarFileDropId: navigationId };
    const navigation =
      typeof target === "string" ? navigateToDraft(target, state) : navigateToThread(target, state);
    navigation.catch(() => {
      if (queuedId !== null) clearPendingFileDrop(queuedId);
      settled.resolve();
    });
    await settled.promise;
    unsubscribeCommit();
    unsubscribeBlocked();
  };

  const clearThreadSearch = () => {
    useSearchQueryHistoryStore.getState().remember(threadSearchQuery);
    setThreadSearchQuery("");
    setScrollActiveSearchResult(true);
    setIsKeyboardSearchHighlight(false);
    setSearchHighlightKey(null);
  };
  const selectThreadSearchResult = (thread: EnvironmentThreadShell) => {
    useSearchQueryHistoryStore.getState().remember(threadSearchQuery);
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    // A row listed for a message match opens find on it, as the palette does.
    const match = threadSearchMatchByKey.get(
      threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
    );
    const query = threadSearch.query;
    navigateToThread(ref);
    if (match) openThreadFindOnQuery(scopedThreadKey(ref), findForMessageMatch(match, query));
  };
  const selectArchivedSearchResult = (target: ScopedThreadRef) => {
    useSearchQueryHistoryStore.getState().remember(threadSearchQuery);
    navigateToThread(target);
  };
  const handleThreadSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && totalSearchResultCount === 0)
      useSearchQueryHistoryStore.getState().remember(threadSearchQuery);
    if (event.key === "Escape" && isSearchingThreads) {
      event.preventDefault();
      event.stopPropagation();
      clearThreadSearch();
      return;
    }
    if (totalSearchResultCount === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveSearchHighlight(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSearchHighlight(-1);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (activeSearchResultIndex < threadSearchResults.length) {
        const result = threadSearchResults[activeSearchResultIndex];
        if (result) selectThreadSearchResult(result);
        return;
      }
      const archivedTarget =
        archivedSearchTargets[activeSearchResultIndex - threadSearchResults.length];
      if (archivedTarget) selectArchivedSearchResult(archivedTarget);
    }
  };

  // The ref write stops the compiler memoizing this, and every row receives it.
  const startThreadRename = useStableCallback((threadRef: ScopedThreadRef, title: string) => {
    if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
    setRenamingThreadRef(threadRef);
    setRenamingSection(displayedSectionByThreadKey.get(scopedThreadKey(threadRef)) ?? "active");
    setRenamingTitle(title);
    renamingOriginalTitleRef.current = title;
  });
  const cancelThreadRename = () => setRenamingThreadRef(null);
  const commitThreadRename = (threadRef: ScopedThreadRef, title: string) => {
    const originalTitle = renamingOriginalTitleRef.current;
    void (async () => {
      if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
      const trimmed = title.trim();
      setRenamingThreadRef(null);
      if (trimmed.length === 0) {
        toastManager.add({ type: "warning", title: t("Thread title cannot be empty") });
        return;
      }
      if (trimmed === originalTitle) return;
      const result = await updateThreadMetadata({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, title: trimmed },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to rename thread`,
            description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
          }),
        );
      }
    })();
  };

  const readOpensPullRequestsInRightPanel = useStableCallback(() => routeThreadRef !== null);
  const handleThreadClick = (event: ReactMouseEvent, threadRef: ScopedThreadRef) => {
    if (isSidebarNestedLinkClick(event.target)) return;
    const isMac = isMacPlatform(navigator.platform);
    const isModClick = isMac ? event.metaKey : event.ctrlKey;
    const threadKey = scopedThreadKey(threadRef);
    const openThreadKey =
      routeRowThreadKey !== null && orderedThreadKeysRef.current.includes(routeRowThreadKey)
        ? routeRowThreadKey
        : null;
    if (isModClick) {
      event.preventDefault();
      toggleThreadSelection(threadKey, openThreadKey);
      return;
    }
    if (event.shiftKey) {
      event.preventDefault();
      rangeSelectTo(threadKey, orderedThreadKeysRef.current, openThreadKey);
      return;
    }
    if (
      event.altKey &&
      routeThreadRef !== null &&
      threadKey !== routeThreadKey &&
      !isThreadPoppedOut(routeThreadRef)
    ) {
      event.preventDefault();
      useRightPanelStore
        .getState()
        .openThread(routeThreadRef, threadRef.threadId, threadRef.environmentId);
      if (isMobile) setOpenMobile(false);
      return;
    }
    // macOS keeps counting quick clicks across rows, so only the open row's trailing click is a double-click.
    if (routeThreadKey === threadKey) {
      if (isTrailingDoubleClick(event.detail)) return;
      // Staying on the same route skips the usual thread-entry focus effect.
      if (event.detail === 1 && !isMobile && !window.matchMedia("(pointer: coarse)").matches) {
        const { terminalOpen } = selectThreadTerminalUiState(
          useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
          threadRef,
        );
        if (!terminalOpen) composerRef?.current?.focusAtEnd();
      }
    }
    navigateToThread(threadRef);
    if (routeThreadKey !== threadKey) return;
    const doc = event.currentTarget.ownerDocument;
    restoreFocusOnThreadReenter(threadRef, doc);
    if (renamingThreadKey === threadKey) return;
    // Focus left the row, so its own F2 rename cannot see the key; honour F2 as the next key.
    const disarm = () => {
      doc.removeEventListener("keydown", onNextKey, true);
      doc.removeEventListener("pointerdown", disarm, true);
    };
    const onNextKey = (keyEvent: KeyboardEvent) => {
      disarm();
      const thread = threadByKeyRef.current.get(threadKey);
      if (keyEvent.key !== "F2" || keyEvent.defaultPrevented || !thread) return;
      // Focus may be back in a terminal, which must not also send F2 to its program.
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      startThreadRename(threadRef, thread.title);
    };
    doc.addEventListener("keydown", onNextKey, true);
    doc.addEventListener("pointerdown", disarm, true);
  };
  const handleThreadClickStable = useStableCallback(handleThreadClick);

  // Snapshot navigation before partition mutation; background parks use a null plan.
  const planForwardNavigation = (
    threadKey: string,
    coParkingKeys?: ReadonlySet<string>,
    wrap = true,
  ): (() => void) | null => {
    if (readRouteThreadKey(router) !== threadKey) return null;
    const shell = threadByKeyRef.current.get(threadKey);
    const orderedKeys = orderedThreadKeysRef.current;
    const settledKeys = settledThreadKeysRef.current;
    const snoozedKeys = snoozedThreadKeysRef.current;
    const anchorKey = routeThreadKey === threadKey ? routeRowThreadKey : null;
    const currentIndex = orderedKeys.indexOf(anchorKey ?? threadKey);
    const nextCardRefs =
      currentIndex === -1
        ? []
        : [
            ...orderedKeys.slice(currentIndex + 1),
            ...(wrap ? orderedKeys.slice(0, currentIndex) : []),
          ].flatMap((key) => {
            const thread = threadByKeyRef.current.get(key);
            return thread &&
              !settledKeys.has(key) &&
              !snoozedKeys.has(key) &&
              !coParkingKeys?.has(key)
              ? [scopeThreadRef(thread.environmentId, thread.id)]
              : [];
          });
    return () => {
      // Another client can delete, settle or snooze a candidate while the park is pending.
      const now = new Date().toISOString();
      const nextRef = nextCardRefs.find((ref) => {
        const thread = readThreadShell(ref);
        return (
          thread !== null &&
          thread.settledOverride !== "settled" &&
          !effectiveSnoozed(thread, { now })
        );
      });
      if (nextRef) navigateToThread(nextRef);
      else if (shell) {
        void handleNewThread(
          readNewThreadProjectRef(scopeProjectRef(shell.environmentId, shell.projectId)),
        );
      } else void router.navigate({ to: "/" });
    };
  };

  const attemptSettle = (
    threadRef: ScopedThreadRef,
    opts: { coSettlingKeys?: ReadonlySet<string> } = {},
  ) => {
    void (async () => {
      const threadKey = scopedThreadKey(threadRef);
      if (settlingThreadKeysRef.current.has(threadKey)) return;
      settlingThreadKeysRef.current.add(threadKey);
      const navigateAfterSettle = planForwardNavigation(threadKey, opts.coSettlingKeys);
      if (navigateAfterSettle) departRouteThread(threadKey);
      const result = await settleThread(threadRef);
      settlingThreadKeysRef.current.delete(threadKey);
      if (result._tag === "Failure") {
        stayOnRouteThread(threadKey);
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Failed to settle thread`,
              description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
            }),
          );
        }
        return;
      }
      if (
        shouldNavigateAfterThreadPark({
          threadKey,
          currentThreadKey: readRouteThreadKey(router),
          action: "settle",
          now: new Date().toISOString(),
          thread: readThreadShell(threadRef),
        })
      ) {
        navigateAfterSettle?.();
      } else {
        stayOnRouteThread(threadKey);
      }
    })();
  };
  const attemptSettleStable = useStableCallback(attemptSettle);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this sidebar's settle handler in the module-level settleAndAdvance registry
  useEffect(() => registerSettleAndAdvance(attemptSettleStable), [attemptSettleStable]);
  // Send-and-next stops at the end of the list (new thread) instead of wrapping to the top.
  const planNextThreadStable = useStableCallback(
    (threadRef: ScopedThreadRef) =>
      planForwardNavigation(scopedThreadKey(threadRef), undefined, false) ?? (() => {}),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this sidebar's list order in the module-level advanceToNextThread registry
  useEffect(() => registerAdvanceToNextThread(planNextThreadStable), [planNextThreadStable]);
  const settleThreads = (threadKeys: readonly string[]) => {
    const coSettlingKeys = new Set(threadKeys);
    for (const threadKey of threadKeys) {
      const thread = threadByKeyRef.current.get(threadKey);
      if (!thread || thread.settledOverride === "settled") continue;
      attemptSettle(scopeThreadRef(thread.environmentId, thread.id), { coSettlingKeys });
    }
  };
  const attemptUnsettle = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await unsettleThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to un-settle thread`,
            description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
          }),
        );
      }
    })();
  };
  const attemptUnsnooze = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await unsnoozeThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to wake thread`,
            description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
          }),
        );
      }
    })();
  };
  const restrictBelowPins: Modifier = (args) =>
    restrictBelowSidebarLabel(args, dragLabelOffsetRef.current);
  const restrictCarriedRows: Modifier = (args) =>
    restrictCarriedRowsToScrollContent(args, dragCarriedRef.current);
  const dndModifiers = [
    restrictToVerticalAxis,
    restrictBelowPins,
    restrictToFirstScrollableAncestor,
    // Last: keeping the heading on screen must not push its members past the content end.
    restrictCarriedRows,
  ];
  const attachListMotionRef = (node: HTMLUListElement) => {
    threadListRef.current = node;
    const motion = createSidebarListMotion(node);
    listMotionRef.current = motion;
    motion.update(false);
    const shiftGuard = createSidebarShiftGuard(node);
    shiftGuardRef.current = shiftGuard;
    return () => {
      // Search replaces this list while the Sidebar stays mounted, and a drag
      // whose rows are gone can never drop. The compiler memoizes this callback
      // with no deps (it reads only refs), so the cleanup runs only on unmount.
      dragSensorRef.current?.cancel();
      motion.dispose();
      shiftGuard.dispose();
      if (listMotionRef.current === motion) listMotionRef.current = null;
      if (shiftGuardRef.current === shiftGuard) shiftGuardRef.current = null;
      if (threadListRef.current === node) threadListRef.current = null;
    };
  };

  const attachTreeRef = (node: HTMLUListElement) => {
    const detachMotion = attachListMotionRef(node);
    const detachTree = attachSidebarTree(node);
    return () => {
      detachTree?.();
      detachMotion();
    };
  };

  const flatReorderEnabled = !isTagGrouped;
  const groupedReorderEnabled = isTagGrouped && actionableOnly;
  const currentReorderMode = flatReorderEnabled
    ? "flat"
    : groupedReorderEnabled
      ? "grouped"
      : "none";
  // Working rows drag out as chat context rather than reordering in the list.
  const isContextDrag = dragState?.contextDrag === true || dragState?.activeSection === "working";
  const dragTargetSection =
    isContextDrag || !flatReorderEnabled ? null : (dragState?.targetSection ?? null);
  const finishThreadDrag = (started: boolean) => {
    dragSensorRef.current = null;
    contextDragKeyRef.current = null;
    const scroll = dragScrollRef.current;
    dragScrollRef.current = null;
    endThreadContextDrag();
    showFolderMoveTarget(null);
    if (started) {
      listMotionRef.current?.release(scroll && !scroll.outside ? scroll.labelHeight : 0);
      setDragState(null);
    }
  };
  const attachDragSensor = (sensor: SidebarPointerSensor) => {
    dragSensorRef.current = sensor;
  };
  const cancelThreadDrag = () => {
    dragSensorRef.current?.cancel();
  };
  const contextDragThreads = (): ReadonlyArray<ScopedThreadRef> => {
    const key = contextDragKeyRef.current;
    if (key === null) return [];
    const selected = useThreadSelectionStore.getState().selectedThreadKeys;
    const keys = selected.has(key) ? [...selected] : [key];
    return keys.flatMap((candidate) => {
      const ref = parseScopedThreadKey(candidate);
      return ref ? [ref] : [];
    });
  };
  // The folder a lone thread would move to, opened in the menu's "Move to project" dialog.
  const resolveFolderMove = (point: { x: number; y: number }) => {
    const key = contextDragKeyRef.current;
    const thread = key === null ? undefined : threadByKeyRef.current.get(key);
    if (
      !thread ||
      thread.workspace !== undefined ||
      contextDragThreads().length !== 1 ||
      !canMoveThreadWorkspace(thread) ||
      !threadRuntimeCanArchive(thread.runtime)
    ) {
      return null;
    }
    const row = document
      .elementFromPoint(point.x, point.y)
      ?.closest<HTMLElement>("[data-project-folder]");
    const group = row
      ? projectGroupsRef.current.find((group) => group.projectKey === row.dataset.projectFolder)
      : undefined;
    const members = group?.memberProjects.filter(
      (member) => member.environmentId === thread.environmentId,
    );
    if (!row || !members || members.some((member) => member.id === thread.projectId)) return null;
    const project = members.find((member) => !member.archivedAt && !member.isScratch);
    return project ? { row, thread, projectId: project.id } : null;
  };
  const showFolderMoveTarget = (row: HTMLElement | null) => {
    if (folderMoveRowRef.current === row) return;
    folderMoveRowRef.current?.removeAttribute("data-thread-move-over");
    row?.setAttribute("data-thread-move-over", "");
    folderMoveRowRef.current = row;
  };
  const pointerOutsideThreadList = (point: { x: number; y: number }) => {
    // Search results replace the thread list, so only one of them is mounted.
    const bounds = (threadListRef.current ?? searchResultsListRef.current)?.getBoundingClientRect();
    return bounds !== undefined && (point.x < bounds.left || point.x > bounds.right);
  };
  // The path out of the list often crosses dnd-kit's edge zone, which autoscrolls the sidebar.
  const restoreDragScroll = () => {
    const scroll = dragScrollRef.current;
    if (!scroll) return;
    scroll.outside = true;
    if (scroll.viewport.scrollTop !== scroll.top) scroll.viewport.scrollTop = scroll.top;
  };
  const moveThreadContextDrag = (point: { x: number; y: number }) => {
    // Search results cannot reorder, so their context preview starts inside the list.
    const contextDrag = searchResultsListRef.current !== null || pointerOutsideThreadList(point);
    const scroll = dragScrollRef.current;
    const updateDragState = () =>
      setDragState((current) =>
        current === null || current.contextDrag === contextDrag
          ? current
          : { ...current, contextDrag },
      );
    // The list regains the labels' room before the scroll back, or a short list clamps it.
    if (!contextDrag && scroll?.outside) flushSync(updateDragState);
    else updateDragState();
    const folderMove = contextDrag ? null : resolveFolderMove(point);
    showFolderMoveTarget(folderMove?.row ?? null);
    if (!contextDrag) {
      if (scroll?.outside) {
        scroll.outside = false;
        scroll.viewport.scrollTop = scroll.top + scroll.labelHeight;
      }
      if (folderMove === null) {
        endThreadContextDrag();
        return false;
      }
      moveThreadContextDragGhost(point, {
        title: folderMove.thread.title.trim() || gt`Thread`,
        count: 1,
      });
      return true;
    }
    restoreDragScroll();
    const threads = contextDragThreads();
    const dragKey = contextDragKeyRef.current ?? "";
    const threadRef = parseScopedThreadKey(dragKey);
    const title = (threadRef && readThreadShell(threadRef)?.title.trim()) || gt`Thread`;
    moveThreadContextDragGhost(point, { title, count: threads.length });
    return true;
  };
  const pointerInArchivedShelf = (point: { x: number; y: number }) => {
    const archivedTop = archivedShelfRef.current?.getBoundingClientRect().top;
    return archivedTop !== undefined && point.y >= archivedTop;
  };
  const dropThreadContextDrag = (point: { x: number; y: number }) => {
    const folderMove = resolveFolderMove(point);
    if (folderMove) {
      const { thread, projectId } = folderMove;
      openThreadWorkspaceDialog(
        scopeThreadRef(thread.environmentId, thread.id),
        "project",
        projectId,
      );
      return true;
    }
    if (pointerInArchivedShelf(point)) return true;
    if (!pointerOutsideThreadList(point)) return false;
    restoreDragScroll();
    dropThreadContext(point, contextDragThreads());
    return true;
  };
  // useSensor memoizes options identity; fresh options rebuild DndContext and every sortable row.
  const pointerSensorOptions = {
    distance: SIDEBAR_DRAG_DISTANCE,
    onAttach: attachDragSensor,
    onFinish: finishThreadDrag,
    onMove: moveThreadContextDrag,
    onDrop: dropThreadContextDrag,
    commitReleasePosition: true,
  };
  const dndSensors = useSensors(useSensor(SidebarPointerSensor, pointerSensorOptions));
  const sectionByThreadKeyRef = useRef(displayedSectionByThreadKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed list data to refs read by stable drag and sweep callbacks
  useLayoutEffect(() => {
    projectGroupsRef.current = projectGroups;
    orderedThreadKeysRef.current = renderedOrderedThreadKeys;
    threadByKeyRef.current = threadByKey;
    settledThreadKeysRef.current = settledThreadKeys;
    snoozedThreadKeysRef.current = snoozedThreadKeys;
    sectionByThreadKeyRef.current = displayedSectionByThreadKey;
  });
  const startActionSweep = useStableCallback(
    (threadRef: ScopedThreadRef, action: SidebarSweepAction, event: PointerEvent) => {
      const originKey = scopedThreadKey(threadRef);
      const originSection = sectionByThreadKeyRef.current.get(originKey);
      const canApply = (key: string) => {
        const thread = threadByKeyRef.current.get(key);
        return (
          thread !== undefined &&
          sectionByThreadKeyRef.current.get(key) === originSection &&
          serverConfigs.has(thread.environmentId)
        );
      };
      let targetKey: string | null = null;
      let sweptKeys: string[] = [];
      const sweepTo = (key: string | null) => {
        if (key === null || key === targetKey) return;
        targetKey = key;
        sweptKeys = resolveSidebarSweepKeys(orderedThreadKeysRef.current, originKey, key, canApply);
        setActionSweep({ action, keys: new Set(sweptKeys) });
      };
      dragSensorRef.current = new SidebarPointerSensor({
        active: originKey,
        event,
        options: {
          distance: SIDEBAR_DRAG_DISTANCE,
          onAttach: () => {},
          onFinish: () => {
            dragSensorRef.current = null;
            setActionSweep(null);
          },
          // Leaving the list backs out of the press: show no sweep, and a release there applies nothing.
          onMove: (point) => {
            if (!pointerOutsideThreadList(point)) return false;
            targetKey = null;
            sweptKeys = [];
            setActionSweep(null);
            return true;
          },
          onDrop: pointerOutsideThreadList,
        },
        onPending: () => {},
        onStart: () => sweepTo(originKey),
        onMove: ({ y }) =>
          sweepTo(threadListRef.current && sidebarThreadKeyAtY(threadListRef.current, y)),
        onEnd: () => {
          const keys = sweptKeys.filter(canApply);
          if (action === "settle") {
            settleThreads(keys);
            return;
          }
          for (const key of keys) {
            const ref = parseScopedThreadKey(key);
            if (ref === null) continue;
            if (action === "unsettle") attemptUnsettle(ref);
            else attemptUnsnooze(ref);
          }
        },
        onCancel: () => {},
        onAbort: () => {},
      });
    },
  );
  // Release during render when server state catches up so canonical order appears in the same frame.
  if (
    optimisticDrop !== null &&
    isOptimisticDropReleased({
      optimisticDrop,
      threads,
      pinnedKeys: displayedPinnedKeys,
      activeKeys: displayedActiveKeys,
      now: snoozeNow,
    })
  ) {
    setOptimisticDrop(null);
  }
  const attemptPin = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await pinThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to pin thread`,
            description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
          }),
        );
      }
    })();
  };
  const attemptUnpin = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await confirmAndUnpinThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to unpin thread`,
            description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
          }),
        );
      }
    })();
  };
  const handleThreadDragStart = (event: DragStartEvent) => {
    const activeKey = String(event.active.id);
    const activeData = event.active.data.current as
      | { readonly kind?: string; readonly threadKey?: string }
      | undefined;
    const activeThreadKey = activeData?.threadKey ?? activeKey;
    contextDragKeyRef.current = activeThreadKey;
    const activeSection = displayedSectionByThreadKey.get(activeThreadKey);
    if (activeSection === undefined) return;
    listMotionRef.current?.suspend();
    const list = threadListRef.current;
    const viewport = list?.closest('[data-slot="scroll-area-viewport"]');
    // The labels are sized in rem, and the interface font size setting changes the root size.
    const labelHeight =
      (SIDEBAR_DRAG_LABEL_HEIGHT *
        Number.parseFloat(getComputedStyle(document.documentElement).fontSize)) /
      16;
    // dnd-kit compensates for the headers above the lifted row once, on pickup.
    dragScrollRef.current =
      viewport && flatReorderEnabled && activeSection !== "working"
        ? {
            viewport,
            top: viewport.scrollTop,
            labelHeight: labelHeight * (activeSection === "pinned" ? 1 : 2),
            outside: false,
          }
        : null;
    // The lifted row stops under the label of the first section it can drop in.
    const header = flatReorderEnabled
      ? list?.querySelector<HTMLElement>('[data-testid="sidebar-pinned-header"]')
      : null;
    if (list && header) {
      const listRect = list.getBoundingClientRect();
      const scale = list.offsetWidth > 0 ? listRect.width / list.offsetWidth : 1;
      dragLabelOffsetRef.current =
        header.getBoundingClientRect().top - listRect.top + labelHeight * scale;
    } else {
      dragLabelOffsetRef.current = 0;
    }
    dragCarriedRef.current = null;
    const firstShelf = list?.querySelector(
      '[data-testid="sidebar-working-header"], [data-testid="sidebar-snoozed-header"], [data-testid="sidebar-settled-header"]',
    );
    const scale = labelHeight / SIDEBAR_DRAG_LABEL_HEIGHT;
    // Match the sorting strategy's measured card height and fallback when the list has only slim rows.
    const cardGrowth =
      activeSection === "settled" || activeSection === "snoozed"
        ? (list
            ?.querySelector('[data-testid="sidebar-row-card"]')
            ?.closest("li")
            ?.getBoundingClientRect().height ?? 82 * scale) -
          36 * scale
        : 0;
    const hints =
      Number(
        displayedActiveThreads.length === 0 ||
          (activeSection === "active" && displayedActiveThreads.length === 1),
      ) +
      Number(
        renderedSettledThreads.length === 0 ||
          (activeSection === "settled" && renderedSettledThreads.length === 1),
      );
    setDragState({
      activeKey,
      activeThreadKey,
      activeSection,
      reorderMode: currentReorderMode,
      targetSection: flatReorderEnabled ? activeSection : null,
      contextDrag: false,
      // Two labels, the hints, and a slim row turning into a card, less the space above the shelves
      // and the room the list gains for the labels.
      reach:
        2 * labelHeight +
        hints * (36 * scale + 1) +
        cardGrowth -
        (firstShelf ? Number.parseFloat(getComputedStyle(firstShelf).marginTop) : 0) -
        (viewport && dragScrollRef.current
          ? Math.max(
              0,
              viewport.clientHeight + dragScrollRef.current.labelHeight - viewport.scrollHeight,
            )
          : 0),
      occurredAt: new Date().toISOString(),
      activationY:
        event.activatorEvent instanceof PointerEvent ? event.activatorEvent.clientY : null,
    });
  };
  const showSnoozedShelfSection = shelfVisibility.snoozed && snoozedThreads.length > 0;
  const showSettledShelfSection = shelfVisibility.settled;
  const showArchivedShelfSection = shelfVisibility.archived;
  const hasVisibleArchivedContent =
    showArchivedShelfSection && (archivedShelf.isLoading || (archivedShelf.count ?? 0) > 0);
  const hasGroupedSections = groupedProjection !== null && groupedProjection.sections.length > 0;
  const showActionableEmptyState =
    actionableOnly &&
    !isSearchingThreads &&
    !hasGroupedSections &&
    displayedPinnedThreads.length === 0 &&
    displayedActiveThreads.length === 0;
  // Subscribe to draft content only when an otherwise empty sidebar could toggle its empty state.
  const canShowEmptyState =
    !actionableOnly &&
    !isSearchingThreads &&
    draftIds.length === 0 &&
    !hasGroupedSections &&
    !hasVisibleArchivedContent &&
    displayedPinnedThreads.length +
      displayedActiveThreads.length +
      displayedWorkingThreads.length +
      (showSnoozedShelfSection ? snoozedThreads.length : 0) ===
      0 &&
    (!showSettledShelfSection || settledCount === 0 || scopedProjectGroups.length > 0);
  const showEmptyState = useComposerDraftStore(
    (store) =>
      canShowEmptyState &&
      !Object.entries(store.draftThreadsByThreadKey).some(
        ([draftKey, session]) =>
          session.promotedTo == null &&
          !excludedEnvironmentIds.has(session.environmentId) &&
          (environmentFilterId === null || session.environmentId === environmentFilterId) &&
          (scopedProjectKeys === null ||
            scopedProjectKeys.has(`${session.environmentId}:${session.projectId}`) ||
            (session.selectedProjectIds ?? []).some((id) =>
              scopedProjectKeys.has(`${session.environmentId}:${id}`),
            )) &&
          (draftTerminalLabel(session, draftTerminalLabels) !== null ||
            composerDraftHasUserContent(store.draftsByThreadKey[draftKey])),
      ),
  );
  const sidebarListItemsFresh = ((): readonly SidebarListItem[] => {
    const rowsOf = (
      list: readonly EnvironmentThreadShell[],
      section: SidebarSection,
    ): SidebarListItem[] =>
      list.map((thread) => ({
        kind: "thread",
        key: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        section,
      }));
    const items: SidebarListItem[] = [{ kind: "marker", marker: "pinned-header" }];
    const pinnedRows = rowsOf(displayedPinnedThreads, "pinned");
    items.push(...pinnedRows);
    items.push({ kind: "marker", marker: "pinned-divider" });
    const activeRows = rowsOf(displayedActiveThreads, "active");
    items.push({ kind: "marker", marker: "active-placeholder" });
    items.push(...activeRows);
    if (displayedWorkingThreads.length > 0) {
      items.push({ kind: "marker", marker: "working-header" });
      items.push(...rowsOf(displayedVisibleWorkingThreads, "working"));
    }
    if (showSnoozedShelfSection) {
      items.push({ kind: "marker", marker: "snoozed-header" });
      items.push(...rowsOf(visibleSnoozedThreads, "snoozed"));
    }
    if (showSettledShelfSection) {
      items.push({ kind: "marker", marker: "settled-header" });
      const settledRows = rowsOf(renderedSettledThreads, "settled");
      items.push({ kind: "marker", marker: "settled-placeholder" });
      items.push(...settledRows);
    }
    return items;
  })();
  // Preserve the list while streamed updates leave order unchanged to retain row memoization.
  const sidebarListItemsKey = sidebarListItemsFresh
    .map((item) => (item.kind === "marker" ? item.marker : `${item.section}:${item.key}`))
    .join("\n");
  const [sidebarListItemsState, setSidebarListItems] = useState(sidebarListItemsFresh);
  const [sidebarListItemsKeyState, setSidebarListItemsKeyState] = useState(sidebarListItemsKey);
  let sidebarListItems = sidebarListItemsState;
  if (sidebarListItemsKeyState !== sidebarListItemsKey) {
    setSidebarListItemsKeyState(sidebarListItemsKey);
    setSidebarListItems(sidebarListItemsFresh);
    // Update the local list too; threadByKey already omits rows moved into collapsed shelves.
    sidebarListItems = sidebarListItemsFresh;
  }
  const displayedPinnedKeySet = new Set(displayedPinnedKeys);
  const groupedContainerByItemId = (() => {
    const map = new Map<
      string,
      {
        readonly groupKey: string;
        readonly occurrenceIdSet: ReadonlySet<string>;
        readonly threadKeys: readonly string[];
        readonly occurrenceToThreadKey: ReadonlyMap<string, string>;
      }
    >();
    if (!groupedReorderEnabled || groupedProjection === null) return map;
    for (const section of groupedProjection.sections) {
      const occurrenceIds = section.visibleEntries.map((entry) => entry.occurrenceKey);
      const occurrenceIdSet = new Set(occurrenceIds);
      const threadKeys = section.entries.map((entry) => entry.threadKey);
      const occurrenceToThreadKey = new Map(
        section.visibleEntries.map((entry) => [entry.occurrenceKey, entry.threadKey] as const),
      );
      const container = {
        groupKey: section.key,
        occurrenceIdSet,
        threadKeys,
        occurrenceToThreadKey,
      };
      for (const occurrenceKey of occurrenceIds) {
        map.set(occurrenceKey, container);
      }
    }
    return map;
  })();
  const tagGroupHeaderDropIds =
    groupedReorderEnabled && sidebarGroupBy === "tag" && groupedProjection !== null
      ? groupedProjection.sections
          .filter((section) => section.kind === "tag" || section.kind === "scratch")
          .map((section) => `${TAG_GROUP_DROP_PREFIX}${section.key}`)
      : [];
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the dnd-kit drag sensor when the dragged row leaves the list, relocates, or reorder mode changes mid-drag
  useEffect(() => {
    if (
      dragState !== null &&
      (dragState.reorderMode !== currentReorderMode ||
        (groupedReorderEnabled &&
          (dragState.activeSection === "active"
            ? !groupedContainerByItemId.has(dragState.activeKey)
            : dragState.activeSection === "pinned" &&
              !displayedPinnedKeySet.has(dragState.activeKey))) ||
        !sidebarListItems.some(
          (item) => item.kind !== "marker" && item.key === dragState.activeThreadKey,
        ))
    ) {
      cancelThreadDrag();
    }
  }, [
    cancelThreadDrag,
    currentReorderMode,
    displayedPinnedKeySet,
    dragState,
    groupedContainerByItemId,
    groupedReorderEnabled,
    sidebarListItems,
  ]);
  // Only order, section, or draft changes need layout reads and motion.
  const listMotionLayoutKey = [
    sidebarListItemsKey,
    groupedProjection?.sections
      .map(
        (section) =>
          `${section.key}:${section.canShowLess}:${section.visibleEntries.map((entry) => entry.occurrenceKey).join(",")}`,
      )
      .join("\n") ?? "",
    draftIds.join("\n"),
  ].join("\0");
  const listMotionAnimate = dragState === null && sidebarListItems.length + draftIds.length > 0;
  // Cache on both fields so layout-key changes trigger the effect even when animate is unchanged.
  const listMotionPass = { layoutKey: listMotionLayoutKey, animate: listMotionAnimate };
  const shelfLayoutKey = [
    workingShelfExpanded,
    showSnoozedShelfSection,
    snoozedShelfExpanded,
    showSettledShelfSection,
    settledShelfExpanded,
    showArchivedShelfSection,
    archivedShelfExpanded,
    showEmptyState,
    showActionableEmptyState,
  ].join(":");
  const previousShelfLayoutKeyRef = useRef(shelfLayoutKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records moved rows and updates list motion after each layout-affecting commit
  useLayoutEffect(() => {
    shiftGuardRef.current?.update();
    // Expanding a shelf or hiding the empty state shifts offsets even for stationary rows.
    const shelvesUnchanged = previousShelfLayoutKeyRef.current === shelfLayoutKey;
    previousShelfLayoutKeyRef.current = shelfLayoutKey;
    listMotionRef.current?.update(listMotionPass.animate && shelvesUnchanged);
  }, [listMotionPass, shelfLayoutKey]);
  const handleThreadDragOver = (event: DragOverEvent) => {
    if (!flatReorderEnabled) return;
    const target = event.over
      ? resolveSidebarDropTarget(sidebarListItems, String(event.active.id), String(event.over.id))
      : null;
    const targetSection = target?.section ?? null;
    setDragState((current) =>
      current === null ||
      current.activeKey !== String(event.active.id) ||
      current.targetSection === targetSection
        ? current
        : { ...current, targetSection },
    );
  };

  // Keep non-drag orders constant to preserve sorting strategy and row identity during streaming.
  const draggedSettledOrder =
    dragState === null || !flatReorderEnabled
      ? NO_DRAGGED_ORDER
      : resolveDraggedSettledOrder(
          { activeKey: dragState.activeThreadKey, occurredAt: dragState.occurredAt },
          threadByKey,
          settledThreads,
        );
  const operableEnvironments = useEnvironmentsWithScope(
    connectedEnvironmentIds.map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const reorderableKeys = new Set(
    [...draggableThreadKeys].filter((key) => {
      const thread = threadByKey.get(key);
      return thread && operableEnvironments.has(thread.environmentId);
    }),
  );
  const draggedKey = dragState?.activeKey;
  const dragActivationY = dragState?.activationY;
  // What dropping the dragged row on `overId` does. Null when the drop changes nothing.
  const planDrop = (activeKey: string, overId: string) => {
    const target = resolveSidebarDropTarget(sidebarListItems, activeKey, overId);
    if (target === null) return null;
    const thread = threadByKey.get(activeKey);
    const listed = displayedSectionByThreadKey.get(activeKey);
    if (thread === undefined || listed === undefined) return null;
    const source = listed === "pinned" && thread.pinnedAt == null ? "active" : listed;
    const plan = planSidebarThreadDrop({
      activeKey,
      activeSection: source,
      activePinned: thread.pinnedAt != null,
      activeSettled: thread.settledOverride === "settled",
      supportsSettlement: serverConfigs.has(thread.environmentId),
      target,
      pinnedOrder: displayedPinnedKeys,
      pinnedKeysById,
      reorderableKeys,
      activeOrder: displayedActiveKeys,
      activeKeysById: displayedActiveKeysById,
    });
    if (listed === "pinned" && plan.kind === "pin" && plan.orderKey === undefined) return null;
    if (plan.kind === "none") return null;
    return { target, thread, source, plan };
  };
  const baseDndCollisionDetection =
    draggedKey === undefined
      ? createSidebarCollisionDetection(() => true)
      : createSidebarCollisionDetection((id) => planDrop(draggedKey, id) !== null, {
          items: sidebarListItems,
          activationY: dragActivationY ?? null,
        });
  const dndCollisionDetection: CollisionDetection = (args) =>
    rejectCollisionsAtOrBelowY(
      args,
      archivedShelfRef.current?.getBoundingClientRect().top,
      (nextArgs) => {
        if (isTagGrouped) {
          if (groupedReorderEnabled) {
            const activeId = String(nextArgs.active.id);
            const activeData = nextArgs.active.data.current as
              | { readonly isScratch?: boolean }
              | undefined;
            const activeGroup = groupedContainerByItemId.get(activeId);
            // Keep scratch re-tagging on other tag group headers without letting pinned scratch rows,
            // repository mode headers, or a group's own header intercept within-section reorders.
            if (
              sidebarGroupBy === "tag" &&
              activeGroup !== undefined &&
              activeData?.isScratch === true
            ) {
              const ownHeaderId = `${TAG_GROUP_DROP_PREFIX}${activeGroup.groupKey}`;
              const pointerHits = pointerWithin(nextArgs).filter((hit) => {
                const hitId = String(hit.id);
                return hitId.startsWith(TAG_GROUP_DROP_PREFIX) && hitId !== ownHeaderId;
              });
              if (pointerHits.length > 0) return pointerHits;
            }
            const allowedIds =
              activeGroup !== undefined
                ? activeGroup.occurrenceIdSet
                : displayedPinnedKeySet.has(activeId)
                  ? displayedPinnedKeySet
                  : null;
            if (allowedIds !== null) {
              const scopedContainers = nextArgs.droppableContainers.filter((container) =>
                allowedIds.has(String(container.id)),
              );
              return closestCenter({ ...nextArgs, droppableContainers: scopedContainers });
            }
          }
          const pointerHits = pointerWithin(nextArgs).filter((hit) =>
            String(hit.id).startsWith(TAG_GROUP_DROP_PREFIX),
          );
          if (pointerHits.length > 0) return pointerHits;
          return [];
        }
        return baseDndCollisionDetection(nextArgs);
      },
    );
  const handleThreadDragEnd = (event: DragEndEvent) => {
    // dnd-kit publishes `over` one commit behind `collisions`; read both tag-drop and reorder from the same collision target.
    const topCollision = event.collisions?.[0];
    const resolvedOverId = event.collisions != null ? topCollision?.id : event.over?.id;
    const overData = (
      event.collisions != null
        ? (
            topCollision?.data as
              | { readonly droppableContainer?: { readonly data?: { readonly current?: unknown } } }
              | undefined
          )?.droppableContainer?.data?.current
        : event.over?.data.current
    ) as
      | {
          readonly kind?: string;
          readonly groupKey?: string;
          readonly tagId?: TagId | null;
          readonly groupKind?: string;
        }
      | undefined;
    if (overData?.kind === "tag-group-drop") {
      const activeData = event.active.data.current as
        | {
            readonly kind?: string;
            readonly threadKey?: string;
            readonly sourceTagId?: TagId | null;
            readonly isScratch?: boolean;
          }
        | undefined;
      const activeThreadKey = activeData?.threadKey ?? String(event.active.id);
      const draggedThread = threadByKey.get(activeThreadKey);
      if (!draggedThread) return;
      const draggedProject = projectByKey.get(
        `${draggedThread.environmentId}:${draggedThread.projectId}`,
      );
      const hasBoundRepo =
        activeData?.isScratch !== undefined
          ? !activeData.isScratch
          : !(
              draggedProject?.isScratch === true &&
              (draggedThread.workspace?.bindings.length ?? 0) === 0
            );
      if (hasBoundRepo) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: gt`This thread's tags are determined by its bound repositories. Adjust tags in repository settings.`,
          }),
        );
        return;
      }
      const currentTagIds = resolveActiveCanonicalTagIds(
        draggedThread.scratchTags?.tagIds ?? draggedThread.source?.scratchTags?.tagIds ?? [],
        tagRegistry,
      );
      const nextTagIds = computeScratchTagDropUpdate(
        currentTagIds,
        activeData?.sourceTagId ?? null,
        overData.tagId ?? null,
      );
      void setScratchThreadTags({
        environmentId: draggedThread.environmentId,
        threadId: draggedThread.id,
        tagIds: nextTagIds,
        source: "manual",
      }).then((result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Failed to update tags`,
              description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
            }),
          );
        }
      });
      return;
    }
    if (isTagGrouped) {
      if (!groupedReorderEnabled) return;
      const activeId = String(event.active.id);
      if (resolvedOverId === undefined || String(resolvedOverId) === activeId) return;
      const overIdStr = String(resolvedOverId);
      const isPinnedReorder =
        displayedPinnedKeySet.has(activeId) && displayedPinnedKeySet.has(overIdStr);
      const activeGroup = isPinnedReorder ? undefined : groupedContainerByItemId.get(activeId);
      if (
        !isPinnedReorder &&
        (activeGroup === undefined || !activeGroup.occurrenceIdSet.has(overIdStr))
      ) {
        return;
      }
      const activeThreadKey = isPinnedReorder
        ? activeId
        : activeGroup!.occurrenceToThreadKey.get(activeId);
      const overThreadKey = isPinnedReorder
        ? overIdStr
        : activeGroup!.occurrenceToThreadKey.get(overIdStr);
      if (activeThreadKey === undefined || overThreadKey === undefined) return;
      const section: "pinned" | "active" = isPinnedReorder ? "pinned" : "active";
      const planned = planGroupedSidebarReorder({
        sectionKeys: isPinnedReorder ? displayedPinnedKeys : activeGroup!.threadKeys,
        allSectionKeys: isPinnedReorder ? displayedPinnedKeys : displayedActiveKeys,
        activeKey: activeThreadKey,
        overKey: overThreadKey,
        keysById: isPinnedReorder ? pinnedKeysById : displayedActiveKeysById,
        reorderableKeys,
        section,
      });
      if (planned === null) return;
      if (
        !checkThreadOperations(
          [activeThreadKey, ...planned.assignments.map(({ id }) => id)].flatMap((key) => {
            const thread = threadByKey.get(key);
            return thread ? [thread] : [];
          }),
          false,
          m,
        )
      ) {
        return;
      }
      const drop: SidebarOptimisticDrop = {
        key: activeThreadKey,
        sourceSection: section,
        section,
        occurredAt: new Date().toISOString(),
        clearsSnooze: false,
        order: planned.order,
        keysAtDrop:
          section === "active"
            ? new Map([...threadByKey].map(([key, thread]) => [key, thread.activeOrderKey ?? null]))
            : pinnedKeysById,
        assignedKeys: new Map(planned.assignments.map(({ id, orderKey }) => [id, orderKey])),
      };
      setOptimisticDrop(drop);
      void (async () => {
        for (const assignment of planned.assignments) {
          const thread = threadByKey.get(assignment.id);
          if (thread === undefined) continue;
          const ref = scopeThreadRef(thread.environmentId, thread.id);
          const result = await (section === "active"
            ? reorderActiveThread(ref, assignment.orderKey)
            : reorderPinnedThread(ref, assignment.orderKey));
          if (result._tag === "Success") continue;
          setOptimisticDrop((current) => (current === drop ? null : current));
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title:
                  section === "active"
                    ? gt`Failed to reorder active threads`
                    : gt`Failed to reorder pinned threads`,
                description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
              }),
            );
          }
          return;
        }
      })();
      return;
    }
    // dnd-kit publishes `over` in an effect, one commit behind the measured collisions.
    if (resolvedOverId === undefined || String(resolvedOverId) === String(event.active.id)) return;
    const planned = planDrop(String(event.active.id), String(resolvedOverId));
    if (planned === null) return;
    const { plan, target, thread: activeThread } = planned;
    const activeKey = threadShellKey(activeThread);
    const threadRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
    if (plan.kind === "settle" && settlingThreadKeysRef.current.has(activeKey)) return;
    const assignments =
      plan.kind === "pin"
        ? [
            ...(plan.orderKey === undefined ? [] : [{ id: activeKey, orderKey: plan.orderKey }]),
            ...plan.extraAssignments,
          ]
        : plan.kind === "reorder-pinned" || plan.kind === "move-active"
          ? plan.assignments
          : [];
    if (
      !checkThreadOperations(
        [activeKey, ...assignments.map(({ id }) => id)].flatMap((key) => {
          const thread = threadByKey.get(key);
          return thread ? [thread] : [];
        }),
        false,
        m,
      )
    )
      return;
    const drop = {
      key: activeKey,
      sourceSection: planned.source,
      section: target.section,
      occurredAt: new Date().toISOString(),
      clearsSnooze:
        plan.kind === "pin" ||
        plan.kind === "settle" ||
        (plan.kind === "move-active" && plan.unsnooze),
      order: plan.kind === "settle" ? null : plan.order,
      // Stored keys, not sort keys: an unpinned row gaining its implied key is not a foreign write.
      keysAtDrop:
        target.section === "active"
          ? new Map([...threadByKey].map(([key, thread]) => [key, thread.activeOrderKey ?? null]))
          : pinnedKeysById,
      assignedKeys: new Map(assignments.map(({ id, orderKey }) => [id, orderKey])),
    };
    setOptimisticDrop(drop);
    void (async () => {
      const run = async (
        operation: Promise<AtomCommandResult<unknown, unknown>>,
        title: string,
      ) => {
        const result = await operation;
        if (result._tag === "Success") return true;
        setOptimisticDrop((current) => (current === drop ? null : current));
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title,
              description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
            }),
          );
        }
        return false;
      };
      switch (plan.kind) {
        case "settle": {
          settlingThreadKeysRef.current.add(activeKey);
          const navigateAfterSettle = planForwardNavigation(activeKey);
          if (navigateAfterSettle) departRouteThread(activeKey);
          const settled = await run(settleThread(threadRef), gt`Failed to settle thread`).finally(
            () => settlingThreadKeysRef.current.delete(activeKey),
          );
          if (
            settled &&
            shouldNavigateAfterThreadPark({
              threadKey: activeKey,
              currentThreadKey: readRouteThreadKey(router),
              action: "settle",
              now: new Date().toISOString(),
              thread: readThreadShell(threadRef),
            })
          )
            navigateAfterSettle?.();
          else stayOnRouteThread(activeKey);
          return;
        }
        case "move-active":
          if (plan.unpin && !(await run(unpinThread(threadRef), gt`Failed to unpin thread`)))
            return;
          if (
            plan.unsettle &&
            !(await run(unsettleThread(threadRef), gt`Failed to un-settle thread`))
          )
            return;
          if (plan.unsnooze && !(await run(unsnoozeThread(threadRef), gt`Failed to wake thread`)))
            return;
          break;
        case "pin":
          if (
            !(await run(
              pinThread(threadRef, plan.orderKey === undefined ? {} : { orderKey: plan.orderKey }),
              gt`Failed to pin thread`,
            ))
          )
            return;
          break;
        case "reorder-pinned":
          break;
      }
      const keyWrites = plan.kind === "pin" ? plan.extraAssignments : plan.assignments;
      for (const assignment of keyWrites) {
        const thread = threadByKey.get(assignment.id);
        if (thread === undefined) continue;
        const ref = scopeThreadRef(thread.environmentId, thread.id);
        if (
          !(await run(
            plan.kind === "move-active"
              ? reorderActiveThread(ref, assignment.orderKey)
              : // An unpinned member of a pinned group has no key to reorder. The key pins it.
                thread.pinnedAt == null
                ? pinThread(ref, { orderKey: assignment.orderKey })
                : reorderPinnedThread(ref, assignment.orderKey),
            plan.kind === "move-active"
              ? gt`Failed to reorder active threads`
              : gt`Failed to reorder pinned threads`,
          ))
        )
          return;
      }
    })();
  };
  const performSnooze = async (
    threadRef: ScopedThreadRef,
    preset: Pick<SnoozePreset, "snoozedUntil">,
    opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
  ) => {
    const threadKey = scopedThreadKey(threadRef);
    if (snoozingThreadKeysRef.current.has(threadKey)) {
      return { status: "skipped" } as const;
    }
    snoozingThreadKeysRef.current.add(threadKey);
    const navigateAfterSnooze = planForwardNavigation(threadKey, opts.coSnoozingKeys);
    if (navigateAfterSnooze) departRouteThread(threadKey);
    const result = await snoozeThread(threadRef, preset.snoozedUntil);
    snoozingThreadKeysRef.current.delete(threadKey);
    if (result._tag === "Failure") {
      stayOnRouteThread(threadKey);
      return isAtomCommandInterrupted(result)
        ? ({ status: "interrupted" } as const)
        : ({ status: "failure", error: squashAtomCommandFailure(result) } as const);
    }
    if (
      shouldNavigateAfterThreadPark({
        threadKey,
        currentThreadKey: readRouteThreadKey(router),
        action: "snooze",
        now: new Date().toISOString(),
        thread: readThreadShell(threadRef),
      })
    ) {
      navigateAfterSnooze?.();
    } else {
      stayOnRouteThread(threadKey);
    }
    return { status: "success" } as const;
  };
  const attemptSnooze = useStableCallback(
    (
      threadRef: ScopedThreadRef,
      preset: Pick<SnoozePreset, "snoozedUntil">,
      opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
    ) => {
      void (async () => {
        const outcome = await performSnooze(threadRef, preset, opts);
        if (outcome.status === "failure") {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Failed to snooze thread`,
              description: thrownErrorMessage(outcome.error, m) ?? gt`An error occurred.`,
            }),
          );
          return;
        }
      })();
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this sidebar's snooze handler in the module-level snoozeAndAdvance registry
  useEffect(() => registerSnoozeAndAdvance(attemptSnooze), [attemptSnooze]);

  const snoozeThreads = async (
    selectedThreads: readonly EnvironmentThreadShell[],
    preset: Pick<SnoozePreset, "snoozedUntil">,
  ) => {
    if (!checkThreadOperations(selectedThreads, true, m)) return;
    const coSnoozingKeys = new Set(selectedThreads.map(threadShellKey));
    clearSelection();
    const outcomes = await Promise.all(
      selectedThreads.map(async (thread) => {
        const threadRef = scopeThreadRef(thread.environmentId, thread.id);
        const outcome = await performSnooze(threadRef, preset, { coSnoozingKeys });
        return { outcome, threadRef };
      }),
    );
    const snoozedThreadRefs = outcomes.flatMap(({ outcome, threadRef }) =>
      outcome.status === "success" ? [threadRef] : [],
    );
    const failures = outcomes.flatMap(({ outcome }) =>
      outcome.status === "failure" ? [outcome.error] : [],
    );

    if (failures.length > 0) {
      const firstError = failures[0];
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title:
            snoozedThreadRefs.length > 0
              ? gt`${plural(
                  { count: failures.length },
                  {
                    one: part`Failed to snooze ${{ count: failures.length }} thread`,
                    other: part`Failed to snooze ${{ count: failures.length }} threads`,
                  },
                )}`
              : gt`Failed to snooze threads`,
          description: thrownErrorMessage(firstError, m) ?? gt`An error occurred.`,
        }),
      );
    }
  };

  const handleMultiSelectContextMenu = useStableCallback(
    async (position: { x: number; y: number }, source: ContextMenuSource) => {
      const api = readLocalApi();
      if (!api) return;
      const selectedThreadKeys = [...useThreadSelectionStore.getState().selectedThreadKeys];
      const threadKeys = selectedThreadKeys.filter((threadKey) =>
        threadByKeyRef.current.has(threadKey),
      );
      if (threadKeys.length === 0) return;
      const count = threadKeys.length;
      const selectionNow = new Date();
      const selectedThreads = threadKeys.flatMap((threadKey) => {
        const thread = threadByKeyRef.current.get(threadKey);
        return thread ? [thread] : [];
      });
      const settlingThreads = selectedThreads.filter(
        (thread) => thread.settledOverride !== "settled",
      );
      const canSnoozeSelection = selectedThreads.every(
        (thread) =>
          serverConfigs.has(thread.environmentId) &&
          canSnooze(thread, { now: selectionNow.toISOString() }),
      );
      const titleRegenerationThreads = selectedThreads.filter((thread) =>
        serverConfigs.has(thread.environmentId),
      );
      const regeneratableTitleThreads = titleRegenerationThreads.filter(
        (thread) => thread.titleRegeneration == null,
      );
      const titleRegenerationMenuItem = buildBulkTitleRegenerationContextMenuItem(
        {
          supportedCount: titleRegenerationThreads.length,
          actionableCount: regeneratableTitleThreads.length,
        },
        m,
      );
      const pinnedSelectedThreads = selectedThreads.filter(
        (thread) => serverConfigs.has(thread.environmentId) && thread.pinnedAt != null,
      );
      const unpinMenuItem = buildBulkUnpinContextMenuItem(
        {
          pinnedCount: pinnedSelectedThreads.length,
        },
        m,
      );
      // Same rule as the single-thread menu: only a settled, completed run can be marked unread.
      const markUnreadThreads = selectedThreads.filter(
        (thread) =>
          canMarkLatestRunUnread(thread.latestRun) && threadRuntimeCanArchive(thread.runtime),
      );
      // Presets sync across environments, so the first selected thread's stand for all.
      const menuOpenedAt = new Date();
      const snoozePresets = resolveSnoozePresets(
        menuOpenedAt,
        timestampFormat,
        selectedThreads[0]!.environmentId,
      );
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          // Same groups as the single-thread menu: status, edit and organize, remove.
          joinMenuGroups([
            [
              ...(unpinMenuItem
                ? [
                    {
                      ...unpinMenuItem,
                      label: t("Unpin ({count})", { count: pinnedSelectedThreads.length }),
                      disabled: !canOperateThreads(pinnedSelectedThreads),
                    },
                  ]
                : []),
              ...(canSnoozeSelection
                ? [
                    {
                      id: "snooze",
                      label: t("Snooze ({count})", { count }),
                      disabled: !canOperateThreads(selectedThreads, true),
                      children: [
                        ...snoozePresets.map((preset) => ({
                          id: `snooze:${preset.id}`,
                          label: preset.label,
                          detail: preset.whenLabel,
                          disabled: !canOperateThreads(selectedThreads, true),
                        })),
                        {
                          id: "snooze:custom",
                          label: t("Custom…"),
                          separatorBefore: snoozePresets.length > 0,
                          disabled: !canOperateThreads(selectedThreads, true),
                        },
                      ],
                    },
                  ]
                : []),
              {
                id: "settle",
                label: t("Settle ({count})", { count: settlingThreads.length }),
                disabled: settlingThreads.length === 0 || !canOperateThreads(settlingThreads, true),
              },
              ...(markUnreadThreads.length > 0
                ? [
                    {
                      id: "mark-unread" as const,
                      label: t("Mark unread ({count})", { count: markUnreadThreads.length }),
                    },
                  ]
                : []),
            ],
            titleRegenerationMenuItem
              ? [
                  {
                    ...titleRegenerationMenuItem,
                    label:
                      regeneratableTitleThreads.length === 0
                        ? t("Regenerating… ({count})", { count: titleRegenerationThreads.length })
                        : t("Regenerate titles ({count})", {
                            count: regeneratableTitleThreads.length,
                          }),
                    disabled:
                      titleRegenerationMenuItem.disabled ||
                      !canOperateThreads(regeneratableTitleThreads),
                  },
                ]
              : [],
            [
              {
                id: "delete",
                label: t("Delete ({count})", { count }),
                destructive: true,
                disabled: !canOperateThreads(selectedThreads),
              },
            ],
          ]),
          position,
          source,
        ),
      );
      if (clicked._tag === "Failure" || clicked.value === null) return;
      const actionTargets =
        clicked.value === "unpin"
          ? pinnedSelectedThreads
          : clicked.value === "regenerate-title"
            ? regeneratableTitleThreads
            : clicked.value === "settle"
              ? settlingThreads.flatMap((thread) => {
                  const current = threadByKeyRef.current.get(
                    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
                  );
                  return current && current.settledOverride !== "settled" ? [current] : [];
                })
              : selectedThreads;
      if (clicked.value === "settle" && actionTargets.length === 0) return;
      if (
        clicked.value !== "mark-unread" &&
        !checkThreadOperations(actionTargets, isThreadTriageAction(clicked.value), m)
      )
        return;
      if (clicked.value?.startsWith("snooze:")) {
        const preset =
          clicked.value === "snooze:custom"
            ? await requestCustomSnooze()
            : pickSnoozePreset(
                snoozePresets,
                clicked.value.slice("snooze:".length),
                timestampFormat,
                selectedThreads[0]!.environmentId,
                m,
              );
        if (preset) {
          await snoozeThreads(selectedThreads, preset);
        }
        return;
      }
      if (clicked.value === "unpin") {
        for (const thread of pinnedSelectedThreads) {
          attemptUnpin(scopeThreadRef(thread.environmentId, thread.id));
        }
        clearSelection();
        return;
      }
      if (clicked.value === "regenerate-title") {
        clearSelection();
        const toast = titleRegenerationToast(
          await Promise.all(
            regeneratableTitleThreads.map((thread) =>
              regenerateThreadTitle({
                environmentId: thread.environmentId,
                input: { threadId: thread.id },
              }),
            ),
          ),
          t,
          m,
        );
        if (toast) toastManager.add(toast);
        return;
      }
      if (clicked.value === "settle") {
        settleThreads(
          actionTargets.map((thread) =>
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          ),
        );
        clearSelection();
        return;
      }
      if (clicked.value === "mark-unread") {
        for (const thread of markUnreadThreads) {
          markThreadUnread(scopeThreadRef(thread.environmentId, thread.id));
        }
        clearSelection();
        return;
      }
      if (clicked.value !== "delete") return;
      if (confirmThreadDelete) {
        const confirmed = await settlePromise(() =>
          api.dialogs.confirm(
            [
              t(count === 1 ? "Delete {count} thread?" : "Delete {count} threads?", { count }),
              t("This permanently clears conversation history for these threads."),
              t(
                "When cleanup on deletion is enabled, unused managed worktrees, local branches, and cleanup metadata will also be removed.",
              ),
            ].join("\n"),
            { variant: "destructive" },
          ),
        );
        if (confirmed._tag === "Failure" || !confirmed.value) return;
      }
      if (
        !checkThreadOperations(
          threadKeys.flatMap((threadKey) => {
            const thread = threadByKeyRef.current.get(threadKey);
            return thread ? [thread] : [];
          }),
          false,
          m,
        )
      )
        return;
      const { deletedThreadKeys, firstFailure } = await deleteSelectedThreadEntries({
        entries: threadKeys.map((threadKey) => ({ threadKey })),
        delete: async ({ threadKey }, deletedThreadKeys) => {
          const thread = threadByKeyRef.current.get(threadKey);
          if (!thread) return null;
          return deleteThread(scopeThreadRef(thread.environmentId, thread.id), {
            deletedThreadKeys,
          });
        },
      });
      if (firstFailure !== null) {
        const firstError = squashAtomCommandFailure(firstFailure);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to delete threads`,
            description: thrownErrorMessage(firstError, m) ?? gt`An error occurred.`,
          }),
        );
      }
      removeFromSelection(
        getThreadKeysToDeselectAfterDelete(selectedThreadKeys, deletedThreadKeys, (threadKey) => {
          const threadRef = parseScopedThreadKey(threadKey);
          return threadRef !== null && readThreadShell(threadRef) !== null;
        }),
      );
    },
  );

  const handleDraftContextMenu = useStableCallback(
    (draftId: DraftId, position: { x: number; y: number }, source: ContextMenuSource) => {
      void (async () => {
        const api = readLocalApi();
        const session = useComposerDraftStore.getState().getDraftSession(draftId);
        if (!api || !session || session.promotedTo) return;
        const projectGroup =
          (session.selectedProjectIds?.length ?? 0) >= 2
            ? undefined
            : projectGroupsRef.current.find((group) =>
                group.memberProjectRefs.some(
                  (ref) =>
                    ref.environmentId === session.environmentId &&
                    ref.projectId === session.projectId,
                ),
              );
        const workspacePath =
          session.worktreePath ??
          projectByKey.get(`${session.environmentId}:${session.projectId}`)?.workspaceRoot;
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            buildDraftActionMenuItems(
              {
                hasPath: Boolean(workspacePath),
                hasBranch: Boolean(session.branch),
                hasProject: projectGroup != null,
              },
              m,
            ),
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        switch (clicked.value) {
          case "project-settings":
            if (projectGroup)
              openProjectSettings(projectGroup, {
                environmentId: session.environmentId,
                projectId: session.projectId,
              });
            return;
          case "copy-path":
            if (workspacePath) copyPathToClipboard(workspacePath, { path: workspacePath });
            return;
          case "copy-branch":
            if (session.branch) copyBranchToClipboard(session.branch, { branch: session.branch });
            return;
          case "discard": {
            // The menu may outlive draft promotion; discarding then would strand the send.
            const current = useComposerDraftStore.getState().getDraftSession(draftId);
            if (current && !current.promotedTo) discardComposerDraft(draftId);
            return;
          }
        }
      })();
    },
  );

  const findProjectGroupByRepositoryKey = useStableCallback((repositoryKey: string) =>
    projectGroupsRef.current.find((group) =>
      group.memberProjects.some((member) => resolveProjectRepositoryKey(member) === repositoryKey),
    ),
  );
  const handleThreadContextMenu = useStableCallback(
    (
      threadRef: ScopedThreadRef,
      position: { x: number; y: number },
      source: ContextMenuSource,
      fromSearch = false,
    ) => {
      void (async () => {
        const api = readLocalApi();
        if (!api) return;
        const threadKey = scopedThreadKey(threadRef);
        const selectionState = useThreadSelectionStore.getState();
        // Search results are not selectable rows, so they always act on their own thread.
        if (
          !fromSearch &&
          selectionState.hasSelection() &&
          selectionState.selectedThreadKeys.has(threadKey)
        ) {
          await handleMultiSelectContextMenu(position, source);
          return;
        }
        // Search results also reach threads in collapsed shelves, which are not rendered rows.
        const thread =
          threadByKeyRef.current.get(threadKey) ??
          searchableThreads.find((candidate) => threadShellKey(candidate) === threadKey);
        if (!thread) return;
        const threadWorkspacePath =
          thread.worktreePath ??
          projectByKey.get(`${thread.environmentId}:${thread.projectId}`)?.workspaceRoot ??
          null;
        const configLoaded = serverConfigs.has(thread.environmentId);
        const isRegeneratingTitle = thread.titleRegeneration != null;
        const isSettled = settledThreadKeysRef.current.has(threadKey);
        const isSnoozed = snoozedThreadKeysRef.current.has(threadKey);
        const isPinned = thread.pinnedAt != null;
        const snoozePresets = resolveSnoozePresets(
          new Date(),
          timestampFormat,
          thread.environmentId,
        );
        const envServerSettings = serverConfigs.get(thread.environmentId)?.settings ?? null;
        const autoMergeSettle = buildThreadAutoMergeMenuOption({
          environmentId: threadRef.environmentId,
          capabilities: serverConfigs.get(thread.environmentId)?.environment.capabilities ?? null,
          thread,
        });
        const botSupervision =
          envServerSettings !== null && isBotSupervisionEligible(thread, envServerSettings)
            ? {
                isSupervised: isThreadSupervisedByBot(thread.id, envServerSettings),
                botName: localizedBotName(envServerSettings.botName, m),
                canManage: readEnvironmentScope(threadRef.environmentId, AuthSettingsWriteScope),
              }
            : null;
        // The menu item the user reads decides the action, also when the pop-out closes meanwhile.
        const wasPoppedOut = isThreadPoppedOut(threadRef);
        const canOpenInRightPanel =
          routeThreadRef !== null &&
          threadKey !== routeThreadKey &&
          !isThreadPoppedOut(routeThreadRef);
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            buildSidebarThreadMenuItems(
              {
                canOperate: readEnvironmentScope(
                  threadRef.environmentId,
                  AuthOrchestrationOperateScope,
                ),
                canTriage: threadTriagePermitted(threadRef.environmentId),
                branch: thread.branch ?? null,
                canContinueElsewhere:
                  threadCanStartHandoff(thread.handoff) &&
                  readCanMoveThreads(threadRef.environmentId),
                isPinned,
                isSettled,
                isSnoozed,
                canSnoozeNow: canSnooze(thread, { now: new Date().toISOString() }),
                isRegeneratingTitle,
                isRunning: !threadRuntimeCanArchive(thread.runtime),
                hasCompletedRun: canMarkLatestRunUnread(thread.latestRun),
                canShareWithGuest: appAtomRegistry.get(
                  canShareWithGuestAtom(threadRef.environmentId),
                ),
                canMoveWorkspace: thread.workspace === undefined && canMoveThreadWorkspace(thread),
                canTurnIntoProject: canTurnThreadIntoProject(threadRef),
                canChangeScratchTags:
                  projectByKey.get(`${thread.environmentId}:${thread.projectId}`)?.isScratch ===
                    true && (thread.workspace?.bindings.length ?? 0) === 0,
                canRename: !fromSearch,
                canOpenInRightPanel,
                // With pop-out windows off, an open window still offers its way back.
                canPopout: threadPopoutsSupported && (threadPopoutWindowsEnabled || wasPoppedOut),
                isPoppedOut: wasPoppedOut,
                ...(threadKey === routeThreadKey
                  ? { shortcutLabel: (command) => shortcutLabelForCommand(keybindings, command) }
                  : {}),
                botSupervision,
                autoMergeSettle,
                snoozePresets,
                supports: {
                  settlement: configLoaded,
                  snooze: configLoaded,
                  pinning: configLoaded,
                  titleRegeneration: configLoaded,
                },
                confirmsDelete: confirmThreadDelete,
              },
              t,
              messages,
            ),
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure" || clicked.value === null) return;
        if (
          threadActionRequiresOperate(clicked.value) &&
          !checkThreadOperations([thread], isThreadTriageAction(clicked.value), m)
        )
          return;
        if (clicked.value?.startsWith("snooze:")) {
          const preset =
            clicked.value === "snooze:custom"
              ? await requestCustomSnooze()
              : pickSnoozePreset(
                  snoozePresets,
                  clicked.value.slice("snooze:".length),
                  timestampFormat,
                  thread.environmentId,
                  m,
                );
          if (preset) attemptSnooze(threadRef, preset);
          return;
        }
        if (clicked.value?.startsWith("auto-merge-settle:")) {
          const targetUrl = clicked.value.slice("auto-merge-settle:".length);
          const target =
            autoMergeSettle?.state.mode === "available"
              ? autoMergeSettle.state.targets.find((candidate) => candidate.url === targetUrl)
              : undefined;
          void armAutoMerge(threadRef, target ?? { url: targetUrl });
          return;
        }
        switch (clicked.value) {
          case "auto-merge-settle": {
            const target =
              autoMergeSettle?.state.mode === "available"
                ? autoMergeSettle.state.targets[0]
                : undefined;
            void armAutoMerge(threadRef, target);
            return;
          }
          case "cancel-auto-merge-settle": {
            const armed =
              autoMergeSettle?.state.mode === "armed" ? autoMergeSettle.state.link : undefined;
            void cancelAutoMerge(threadRef, armed);
            return;
          }
          case "open-in-right-panel":
            if (
              routeThreadRef !== null &&
              threadKey !== routeThreadKey &&
              !isThreadPoppedOut(routeThreadRef)
            ) {
              useRightPanelStore
                .getState()
                .openThread(routeThreadRef, threadRef.threadId, threadRef.environmentId);
              if (isMobile) setOpenMobile(false);
            }
            return;
          case "popout":
            if (wasPoppedOut) closeThreadPopout(threadRef);
            else popOutThread(threadRef, m);
            return;
          case "settle":
            attemptSettle(threadRef);
            return;
          case "unsettle":
            attemptUnsettle(threadRef);
            return;
          case "unsnooze":
            attemptUnsnooze(threadRef);
            return;
          case "pin":
            attemptPin(threadRef);
            return;
          case "unpin":
            attemptUnpin(threadRef);
            return;
          case "change-scratch-tags": {
            const rawIds = thread.scratchTags?.tagIds ?? thread.source?.scratchTags?.tagIds ?? [];
            setScratchTagDialogState({
              open: true,
              environmentId: threadRef.environmentId,
              threadId: threadRef.threadId,
              initialTagIds: resolveActiveCanonicalTagIds(rawIds, tagRegistry),
            });
            return;
          }
          case "turn-into-project": {
            const result = await turnThreadIntoProject(threadRef);
            if (result._tag === "Success") {
              toastManager.add({
                type: "success",
                title: gt`Project created`,
                description: thread.title,
              });
            } else if (!isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt`Could not turn thread into a project`,
                  description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
                }),
              );
            }
            return;
          }
          case "bot:pause":
          case "bot:resume": {
            if (
              envServerSettings === null ||
              !readEnvironmentScope(threadRef.environmentId, AuthSettingsWriteScope)
            ) {
              return;
            }
            const botName = localizedBotName(envServerSettings.botName, m);
            const result = await updateServerSettings({
              environmentId: threadRef.environmentId,
              input: {
                patch: buildBotSupervisionPatch(
                  envServerSettings,
                  thread.id,
                  clicked.value === "bot:pause" ? "pause" : "resume",
                ),
              },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt`Failed to update ${{ name: botName }} supervision`,
                  description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
                }),
              );
            }
            return;
          }
          case "rename":
            startThreadRename(threadRef, thread.title);
            return;
          case "share-guest":
            openGuestShareDialog(threadRef);
            return;
          case "move-workspace":
            openThreadWorkspaceDialog(threadRef, "project");
            return;
          case "continue-elsewhere":
            openThreadHandoffDialog(threadRef);
            return;
          case "regenerate-title": {
            if (isRegeneratingTitle) return;
            const toast = titleRegenerationToast(
              [
                await regenerateThreadTitle({
                  environmentId: threadRef.environmentId,
                  input: { threadId: threadRef.threadId },
                }),
              ],
              t,
              m,
            );
            if (toast) toastManager.add(toast);
            return;
          }
          case "mark-unread":
            markThreadUnread(threadRef);
            return;
          case "copy-path":
            if (!threadWorkspacePath) {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: t("Path unavailable"),
                  description: t("This thread does not have a workspace path to copy."),
                }),
              );
              return;
            }
            copyPathToClipboard(threadWorkspacePath, { path: threadWorkspacePath });
            return;
          case "copy-branch":
            if (thread.branch) {
              copyBranchToClipboard(thread.branch, { branch: thread.branch });
            }
            return;
          case "copy-thread":
            void copyThreadReference(
              threadChipCopyTarget(threadRef, thread.title, configuredHostedAppUrl(), m),
            );
            return;
          case "copy-thread-id":
            copyThreadIdToClipboard(thread.id, { threadId: thread.id });
            return;
          case "archive": {
            if (confirmThreadArchive) {
              const confirmed = await settlePromise(() =>
                api.dialogs.confirm(t('Archive thread "{title}"?', { title: thread.title })),
              );
              if (confirmed._tag === "Failure" || !confirmed.value) return;
            }
            let didArchive = false;
            const result = await archiveThread(threadRef, {
              onArchived: () => {
                didArchive = true;
              },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: t(
                    didArchive
                      ? "Thread archived, but navigation failed"
                      : "Failed to archive thread",
                  ),
                  description: thrownErrorMessage(error, m) ?? t("An error occurred."),
                }),
              );
              return;
            }
            return;
          }
          case "delete": {
            if (confirmThreadDelete) {
              const confirmed = await settlePromise(() =>
                api.dialogs.confirm(
                  [
                    t('Delete thread "{title}"?', { title: thread.title }),
                    t("This permanently clears conversation history for this thread."),
                    t(
                      "When cleanup on deletion is enabled, unused managed worktrees, local branches, and cleanup metadata will also be removed.",
                    ),
                  ].join("\n"),
                  { variant: "destructive" },
                ),
              );
              if (confirmed._tag === "Failure" || !confirmed.value) return;
            }
            const result = await deleteThread(threadRef);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt`Failed to delete thread`,
                  description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
                }),
              );
              return;
            }
            return;
          }
          default:
            return;
        }
      })();
    },
  );
  const handleSearchResultContextMenu = useStableCallback(
    (threadRef: ScopedThreadRef, position: { x: number; y: number }, source: ContextMenuSource) =>
      handleThreadContextMenu(threadRef, position, source, true),
  );

  const handleJumpToNextActionable = useStableCallback(() => {
    if (!triageEnabled || actionableThreadKeys.size === 0) return false;
    const orderedCandidates: string[] = [];
    const seen = new Set<string>();
    const pushUnique = (key: string) => {
      if (seen.has(key)) return;
      seen.add(key);
      orderedCandidates.push(key);
    };
    for (const key of displayedPinnedKeys) pushUnique(key);
    if (groupedProjection !== null) {
      // Include entries inside collapsed groups so the shortcut still reaches them.
      for (const section of groupedProjection.sections) {
        for (const entry of section.entries) pushUnique(entry.threadKey);
      }
    } else {
      for (const thread of displayedActiveThreads) pushUnique(threadShellKey(thread));
    }
    for (const thread of workingThreads) pushUnique(threadShellKey(thread));
    const nextKey = resolveNextActionableThreadKey({
      orderedKeys: orderedCandidates,
      actionableKeys: actionableThreadKeys,
      currentKey: routeRowThreadKey,
    });
    if (nextKey === null) return false;
    const target = threadByKey.get(nextKey);
    if (!target) return false;
    navigateToThread(scopeThreadRef(target.environmentId, target.id));
    return true;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the sidebar's next-actionable jump handler for the command palette
  useEffect(
    () => registerJumpToNextActionableThread(handleJumpToNextActionable),
    [handleJumpToNextActionable],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window keydown for thread navigation shortcuts using the current thread list
  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent, capture: boolean) => {
      if (event.defaultPrevented || event.repeat || isCommandPaletteOpen() || isModelPickerOpen()) {
        return;
      }
      if (isInsideKeybindingCapture(event.target)) return;
      const command = resolveShortcutCommand(event, keybindings, {
        platform: navigator.platform,
        matchCommand: (candidate) =>
          capture
            ? threadTraversalDirectionFromCommand(candidate) !== null ||
              (triageEnabled &&
                (candidate === "thread.nextActionable" ||
                  candidate === "sidebar.toggleActionableFilter"))
            : threadJumpIndexFromCommand(candidate) !== null,
        readContext: () => threadShortcutContext(shortcutPanelRef),
      });
      if (capture && triageEnabled && command === "sidebar.toggleActionableFilter") {
        if (blockConfirmationShortcut(event)) return;
        event.preventDefault();
        event.stopPropagation();
        toggleSidebarActionableFilter();
        return;
      }
      if (capture && triageEnabled && command === "thread.nextActionable") {
        if (blockConfirmationShortcut(event)) return;
        if (handleJumpToNextActionable()) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      const navigateToRowKey = (targetRowKey: string | null) => {
        if (!targetRowKey) return false;
        const targetDraftId = draftIdByRowKey.get(targetRowKey);
        const mappedThreadKey = activeOccurrenceToThreadKey?.get(targetRowKey) ?? targetRowKey;
        const targetThread = threadByKey.get(mappedThreadKey);
        if (targetDraftId === undefined && !targetThread) return false;
        event.preventDefault();
        event.stopPropagation();
        if (targetDraftId !== undefined) navigateToDraft(targetDraftId);
        else if (targetThread)
          navigateToThread(scopeThreadRef(targetThread.environmentId, targetThread.id));
        return true;
      };
      // Traversal runs before a focused editor can consume the key. Jumps wait for the
      // bubble phase, because focused widgets (the SSH host suggestions) claim them.
      const traversalDirection = capture ? threadTraversalDirectionFromCommand(command) : null;
      const jumpIndex = capture ? null : threadJumpIndexFromCommand(command ?? "");
      if (traversalDirection === null && jumpIndex === null) return;
      if (blockConfirmationShortcut(event)) return;
      if (traversalDirection !== null) {
        navigateToRowKey(
          resolveAdjacentThreadId({
            threadIds: orderedRowKeys,
            currentThreadId: activeOrderedRowKey,
            direction: traversalDirection,
          }),
        );
        return;
      }
      if (jumpIndex === null) return;
      navigateToRowKey(orderedRowKeys[jumpIndex] ?? null);
    };
    const onCaptureKeyDown = (event: KeyboardEvent) => onWindowKeyDown(event, true);
    const onBubbleKeyDown = (event: KeyboardEvent) => onWindowKeyDown(event, false);
    window.addEventListener("keydown", onCaptureKeyDown, true);
    window.addEventListener("keydown", onBubbleKeyDown);
    return () => {
      window.removeEventListener("keydown", onCaptureKeyDown, true);
      window.removeEventListener("keydown", onBubbleKeyDown);
    };
  }, [
    activeOccurrenceToThreadKey,
    activeOrderedRowKey,
    draftIdByRowKey,
    handleJumpToNextActionable,
    keybindings,
    navigateToDraft,
    navigateToThread,
    orderedRowKeys,
    shortcutPanelRef,
    threadByKey,
    triageEnabled,
  ]);

  const showJumpHints = useThreadJumpHintsVisible(keybindings, routeThreadRef);
  const draftJumpLabelById = showJumpHints
    ? new Map(
        listedDraftIds.flatMap((id) => {
          const label = jumpLabelByKey.get(`draft:${id}`);
          return label ? [[id, label] as const] : [];
        }),
      )
    : null;

  const visibleScopeGroupsCount = scopeGroups.filter(
    (group) => !hiddenBotProjectGroupKeys.has(group.projectKey),
  ).length;
  const visibleProjectGroupsCount = projectGroups.filter(
    (group) => !hiddenBotProjectGroupKeys.has(group.projectKey),
  ).length;
  const currentProjectRef = resolveThreadActionProjectRef({
    ...newThreadContext,
    activeThread: newThreadContext.activeThread ?? undefined,
  });
  const hasEnvironmentFilter = environmentFilterId !== null || excludedEnvironmentIds.size > 0;
  const canReuseCurrentProject = shouldCreateNewThreadInCurrentProject(
    hasEnvironmentFilter,
    visibleScopeGroupsCount,
    visibleProjectGroupsCount,
  );
  const remainingEnvironmentIds =
    environmentFilterId === null && excludedEnvironmentIds.size > 0
      ? environments
          .filter((environment) => !excludedEnvironmentIds.has(environment.environmentId))
          .map((environment) => environment.environmentId)
      : null;
  const effectiveEnvironmentId =
    environmentFilterId ??
    (remainingEnvironmentIds?.length === 1 ? remainingEnvironmentIds[0]! : null);
  const footerPreferredEnvironmentId =
    effectiveEnvironmentId ??
    (remainingEnvironmentIds !== null
      ? primaryEnvironmentId !== null && remainingEnvironmentIds.includes(primaryEnvironmentId)
        ? primaryEnvironmentId
        : (remainingEnvironmentIds[0] ?? null)
      : null);
  const openNewThreadPicker = () =>
    setRepoPickerState({
      open: true,
      initialTagFilter: null,
      initialSelectedKeys: [],
      initialEnvironmentScope: null,
    });

  const applyRepositoryScopeSelection = (selection: RepositoryScopePickerSelection) => {
    if (isMobile) setOpenMobile(false);
    if (selection.selectedProjectIds && selection.selectedProjectIds.length >= 2) {
      const envProjects = readProjects().filter(
        (candidate) => candidate.environmentId === selection.projectRef.environmentId,
      );
      const selectedProjects = selection.selectedProjectIds.flatMap((id) => {
        const found = envProjects.find((candidate) => candidate.id === id);
        return found ? [found] : [];
      });
      const resolved = resolveDraftProjectSelection(selectedProjects, envProjects);
      if (resolved?.kind === "existing-group") {
        void handleNewThread(resolved.projectRef, {
          envMode: "worktree",
          initialScratchTagIds: null,
        });
        return;
      }
      if (resolved?.kind === "adhoc-group") {
        void handleNewThread(resolved.primaryProjectRef, {
          logicalProjectKey: resolved.logicalProjectKey,
          envMode: "worktree",
          selectedProjectIds: resolved.selectedProjectIds,
          groupTitle: null,
          initialScratchTagIds: null,
        });
        return;
      }
      if (resolved?.kind === "single") {
        void handleNewThread(scopeProjectRef(resolved.project.environmentId, resolved.project.id), {
          initialScratchTagIds: null,
        });
        return;
      }
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: t("Choose up to 16 repositories from one environment."),
        }),
      );
      return;
    }
    void handleNewThread(selection.projectRef, {
      selectedProjectIds: selection.selectedProjectIds,
      initialScratchTagIds: selection.initialScratchTagIds,
    });
  };

  const handleNewThreadInTag = useStableCallback(
    (tagId: TagId, options?: { readonly forcePicker?: boolean }) => {
      const nonBotProjects = filterNonBotProjects(projects, observedThreads, allServerConfigs);
      const clientHostEnvId = resolvePickerClientHostEnvironmentId({
        localEnvironmentId,
        isClientHost: localEnvironmentIsClientHost,
      });
      const visibleEnvironments = environments.filter((env) =>
        isVisibleEnvironment(env.environmentId),
      );
      const preferredEnvId =
        effectiveEnvironmentId ??
        (clientHostEnvId !== null && isVisibleEnvironment(clientHostEnvId)
          ? clientHostEnvId
          : currentProjectRef !== null && isVisibleEnvironment(currentProjectRef.environmentId)
            ? currentProjectRef.environmentId
            : primaryEnvironmentId !== null && isVisibleEnvironment(primaryEnvironmentId)
              ? primaryEnvironmentId
              : null);
      const orderedEnvs = orderPickerEnvironments(visibleEnvironments, preferredEnvId);
      const action = resolveTagQuickStartAction({
        tagId,
        projects: nonBotProjects,
        tagRegistry,
        environmentLabelsById: environmentLabelById,
        environmentScope: effectiveEnvironmentId ?? "all",
        preferredEnvironmentId: preferredEnvId,
        availableEnvironmentIds: orderedEnvs.map((env) => env.environmentId),
        connectedEnvironmentIds: new Set(connectedEnvironmentIds),
        forcePicker: options?.forcePicker,
      });

      if (action.kind === "open-picker") {
        setRepoPickerState({
          open: true,
          initialTagFilter: action.initialTagFilter,
          initialSelectedKeys: action.initialSelectedKeys,
          initialEnvironmentScope: action.initialEnvironmentScope ?? null,
        });
        return;
      }

      if (action.kind === "start-scratch") {
        const targetSupportsTags =
          allServerConfigs.get(action.targetEnvironmentId)?.environment.capabilities
            .repositoryTags === true;
        const existingScratch =
          allProjects.find(
            (project) => project.isScratch && project.environmentId === action.targetEnvironmentId,
          ) ?? null;
        if (!targetSupportsTags) {
          setRepoPickerState({
            open: true,
            initialTagFilter: tagId,
            initialSelectedKeys: [],
          });
          return;
        }
        if (existingScratch !== null) {
          applyRepositoryScopeSelection({
            projectRef: scopeProjectRef(existingScratch.environmentId, existingScratch.id),
            selectedProjectIds: null,
            initialScratchTagIds: action.initialScratchTagIds,
          });
          return;
        }
        if (scratchWorkspaceRootFor(action.targetEnvironmentId) !== null) {
          void openScratchProject(action.targetEnvironmentId).then((opened) => {
            if (opened !== null) {
              applyRepositoryScopeSelection({
                projectRef: scopeProjectRef(opened.environmentId, opened.id),
                selectedProjectIds: null,
                initialScratchTagIds: action.initialScratchTagIds,
              });
            } else {
              setRepoPickerState({
                open: true,
                initialTagFilter: tagId,
                initialSelectedKeys: [],
              });
            }
          });
          return;
        }
        setRepoPickerState({
          open: true,
          initialTagFilter: tagId,
          initialSelectedKeys: [],
        });
        return;
      }

      if (action.projects.length === 1) {
        const target = action.projects[0]!;
        const ref = scopeProjectRef(target.environmentId, target.id);
        applyRepositoryScopeSelection({
          projectRef:
            effectiveEnvironmentId === null && !action.usedPreferredEnvironment
              ? readNewThreadProjectRef(ref)
              : ref,
          selectedProjectIds: null,
          initialScratchTagIds: null,
        });
        return;
      }

      const targetSupportsMultiRepo =
        allServerConfigs.get(action.targetEnvironmentId)?.environment.capabilities
          .multiRepositoryWorkspaces === true &&
        readEnvironmentScope(action.targetEnvironmentId, AuthOrchestrationOperateScope);
      if (!targetSupportsMultiRepo) {
        setRepoPickerState({
          open: true,
          initialTagFilter: tagId,
          initialSelectedKeys: [],
        });
        return;
      }

      const first = action.projects[0];
      if (!first) return;
      applyRepositoryScopeSelection({
        projectRef: scopeProjectRef(action.targetEnvironmentId, first.id),
        selectedProjectIds: action.projects.map((project) => project.id),
        initialScratchTagIds: null,
      });
    },
  );
  const handleTagGroupContextMenu = useStableCallback(
    (
      target: {
        readonly kind: string;
        readonly tag: TagEntity | null;
        readonly repositoryKey: string | null;
      },
      position: { x: number; y: number },
      source: ContextMenuSource,
    ) => {
      if (
        (target.kind === "repository" || target.kind === "untagged_repository") &&
        target.repositoryKey !== null
      ) {
        const group = findProjectGroupByRepositoryKey(target.repositoryKey);
        if (group) handleProjectFolderContextMenu(group, position, source);
        return;
      }
      const tag = target.tag;
      if (target.kind !== "tag" || tag === null) return;
      void (async () => {
        const api = readLocalApi();
        if (!api) return;
        const boundRepoCount = tagRegistry.repositoryKeysByTagId.get(tag.id)?.length ?? 0;
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            [
              {
                id: "choose-repositories",
                label: gt`Choose repositories…`,
              },
              {
                id: "toggle-pin",
                label: tag.pinnedAt ? gt`Unpin tag` : gt`Pin tag`,
                separatorBefore: true,
              },
              {
                id: "edit",
                label: gt`Edit tag…`,
              },
              {
                id: "delete",
                label: gt`Delete tag…`,
                destructive: true,
                separatorBefore: true,
              },
            ],
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure" || clicked.value === null) return;
        if (clicked.value === "choose-repositories") {
          handleNewThreadInTag(tag.id, { forcePicker: true });
          return;
        }
        if (clicked.value === "toggle-pin") {
          const result = await updateTag({
            id: tag.id,
            pinnedAt: tag.pinnedAt ? null : new Date().toISOString(),
          });
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: gt`Failed to update tag`,
                description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
              }),
            );
          }
          return;
        }
        if (clicked.value === "edit") {
          setEditingTagState({ open: true, tag });
          return;
        }
        if (clicked.value === "delete") {
          const message =
            boundRepoCount > 0
              ? gt`Delete #${{ name: tag.name }}? This will unbind ${{ count: boundRepoCount }} repositories. Threads and code will not be deleted.`
              : gt`Delete #${{ name: tag.name }}? Threads and code will not be deleted.`;
          const confirmed = await settlePromise(() =>
            api.dialogs.confirm(message, { variant: "destructive" }),
          );
          if (confirmed._tag === "Failure" || !confirmed.value) return;
          const result = await deleteTag({ id: tag.id });
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: gt`Failed to delete tag`,
                description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
              }),
            );
          }
        }
      })();
    },
  );
  const handleNewThreadClick = (event?: ReactMouseEvent) => {
    const scopedProjectRef = resolveScopedNewThreadProjectRef({
      shiftKey: event?.shiftKey ?? false,
      environmentId: effectiveEnvironmentId,
      scopedProjectGroups:
        excludedEnvironmentIds.size > 0 && visibleScopeGroupsCount === 1
          ? scopeGroups.filter((group) => !hiddenBotProjectGroupKeys.has(group.projectKey))
          : // Grouped sidebars always open the picker from the header button.
            isTagGrouped
            ? []
            : scopedProjectGroups,
      viewed:
        environmentFilterId === null
          ? (newThreadContext.activeThread ?? newThreadContext.activeDraftThread)
          : currentProjectRef,
    });
    if (scopedProjectRef) {
      if (isMobile) setOpenMobile(false);
      void handleNewThread(
        environmentFilterId === null ? readNewThreadProjectRef(scopedProjectRef) : scopedProjectRef,
      );
      return;
    }
    if (effectiveEnvironmentId !== null) {
      if (isMobile) setOpenMobile(false);
      openNewThreadPicker();
      return;
    }
    if (event?.shiftKey || canReuseCurrentProject) {
      if (isMobile) setOpenMobile(false);
      if (excludedEnvironmentIds.size > 0) {
        const viewedRef = newThreadContext.activeThread ?? newThreadContext.activeDraftThread;
        const candidateRef =
          viewedRef && !excludedEnvironmentIds.has(viewedRef.environmentId)
            ? viewedRef
            : newThreadContext.defaultProjectRef &&
                !excludedEnvironmentIds.has(newThreadContext.defaultProjectRef.environmentId)
              ? newThreadContext.defaultProjectRef
              : null;
        if (candidateRef) {
          void handleNewThread(scopeProjectRef(candidateRef.environmentId, candidateRef.projectId));
          return;
        }
        openNewThreadPicker();
        return;
      }
      // With no current or open project, such as when every project is archived, pick one.
      void startNewThreadFromContext({
        activeDraftThread: newThreadContext.activeDraftThread,
        activeThread: newThreadContext.activeThread ?? undefined,
        defaultProjectRef: newThreadContext.defaultProjectRef,
        handleNewThread: (ref) => handleNewThread(readNewThreadProjectRef(ref)),
      }).then((started) => {
        if (!started) openNewThreadPicker();
      });
      return;
    }
    if (isMobile) setOpenMobile(false);
    openNewThreadPicker();
  };

  const pendingAttentionThreads = [...pinnedThreads, ...activeThreads, ...workingThreads].filter(
    (thread) => isThreadPendingAttention(thread),
  );
  const hasPendingAttention = pendingAttentionThreads.length > 0;
  const actionableFilterShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "sidebar.toggleActionableFilter",
  );
  const actionableTooltipLabel = (() => {
    if (actionableCount > 0 && pendingAttentionThreads.length > 0) {
      return actionableFilterShortcutLabel
        ? gt`Needs my action (${{ count: actionableCount }}, ${{ attentionCount: pendingAttentionThreads.length }} requiring attention) (${{ shortcut: actionableFilterShortcutLabel }})`
        : gt`Needs my action (${{ count: actionableCount }}, ${{ attentionCount: pendingAttentionThreads.length }} requiring attention)`;
    }
    if (actionableCount > 0) {
      return actionableFilterShortcutLabel
        ? gt`Needs my action (${{ count: actionableCount }}) (${{ shortcut: actionableFilterShortcutLabel }})`
        : gt`Needs my action (${{ count: actionableCount }})`;
    }
    return actionableFilterShortcutLabel
      ? gt`Needs my action (${{ shortcut: actionableFilterShortcutLabel }})`
      : gt`Needs my action`;
  })();
  const actionableBadgeText = actionableCount > 99 ? "99+" : String(actionableCount);
  const handleCyclePendingAttention = useStableCallback(() => {
    if (pendingAttentionThreads.length === 0) return false;
    const currentIndex = pendingAttentionThreads.findIndex(
      (thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === routeThreadKey,
    );
    const next = pendingAttentionThreads[(currentIndex + 1) % pendingAttentionThreads.length]!;
    navigateToThread(scopeThreadRef(next.environmentId, next.id));
    return true;
  });

  const visibleEnvironmentIds = hasActiveEnvironmentFilter
    ? selectedEnvironments.map((environment) => environment.environmentId)
    : null;
  const newThreadShortcutLabel =
    shortcutLabelForCommand(keybindings, "chat.new") ??
    (canReuseCurrentProject ? shortcutLabelForCommand(keybindings, "chat.newLocal") : undefined);
  return (
    <SidebarFolderDrop>
      <SidebarChromeHeader isElectron={isElectron} />
      <div className="flex min-h-0 flex-1">
        <SidebarNavigationRail
          hasPendingAttention={hasPendingAttention}
          onCyclePendingAttention={handleCyclePendingAttention}
          isElectron={isElectron}
          preferredEnvironmentId={footerPreferredEnvironmentId}
          visibleEnvironmentIds={visibleEnvironmentIds}
          environments={environments}
          excludedEnvironmentIds={menuExcludedEnvironmentIds}
          environmentMachineById={environmentMachineById}
          onChangeEnvironmentFilter={changeEnvironmentFilter}
        />
        <div className="-ms-1 flex min-h-0 min-w-0 flex-1 flex-col [[data-slot=sidebar-wrapper]:not([data-sidebar-drag-state=expanded])_[data-collapsible=icon]_&]:hidden [[data-sidebar-drag-state=collapsed]_&]:hidden">
          <BookmarkEntry
            threadId={routeThreadRef?.threadId}
            environmentId={
              routeThreadRef?.environmentId ??
              routeDraftThread?.environmentId ??
              footerPreferredEnvironmentId ??
              primaryEnvironmentId
            }
          />
          <SidebarContent
            ref={sidebarContentRef}
            className={cn(
              "min-h-full",
              // dnd-kit scrolls by the labels that open above the lifted row; a short list must have that room.
              dragState !== null &&
                !isContextDrag &&
                flatReorderEnabled &&
                (dragState.activeSection === "pinned"
                  ? "min-h-[calc(100%+1.5rem)]"
                  : "min-h-[calc(100%+3rem)]"),
            )}
            fixedHeader={
              <SidebarGroup className="z-[1]">
                <SidebarThreadHeader
                  actionableFilter={
                    triageEnabled ? (
                      <SharedTooltipTrigger
                        label={actionableTooltipLabel}
                        side="bottom"
                        render={
                          <SidebarMenuButton
                            size="icon"
                            type="button"
                            isActive={actionableOnly}
                            aria-label={actionableTooltipLabel}
                            aria-pressed={actionableOnly}
                            data-testid="sidebar-actionable-filter-toggle"
                            className="relative size-7 shrink-0 overflow-visible"
                            onClick={() => toggleSidebarActionableFilter()}
                          />
                        }
                      >
                        <InboxIcon />
                        <span
                          aria-hidden
                          className="absolute left-1/2 top-1/2 -z-10 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden"
                        />
                        {actionableCount > 0 ? (
                          <span
                            data-testid="sidebar-actionable-filter-badge"
                            aria-hidden="true"
                            className={cn(
                              "pointer-events-none absolute -top-0.5 -right-0.5 inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full px-1 text-3xs leading-none font-medium tabular-nums ring-1 ring-sidebar",
                              actionableOnly
                                ? "bg-primary text-primary-foreground"
                                : hasPendingAttention
                                  ? "bg-warning text-background"
                                  : "bg-sidebar-foreground/85 text-sidebar",
                            )}
                          >
                            {actionableBadgeText}
                          </span>
                        ) : null}
                      </SharedTooltipTrigger>
                    ) : null
                  }
                  projectScope={
                    <SidebarProjectScopeMenu
                      scopeGroups={visibleScopeGroups}
                      scopedProjectGroups={scopedProjectGroups}
                      projectScopeKeys={projectScopeKeys}
                      showProjectEnvironments={showProjectEnvironments}
                      primaryEnvironmentId={primaryEnvironmentId}
                      environmentMachineById={environmentMachineById}
                      keybindings={keybindings}
                      canPinProjectGroup={canPinProject}
                      onToggleProjectGroupPin={toggleProjectGroupPin}
                      onSetProjectScopeKeys={setProjectScopeKeys}
                      onToggleProjectScopeKey={toggleProjectScopeKey}
                      onOpenProjectSettings={openProjectSettings}
                      shelfVisibility={shelfVisibility}
                      onShelfVisibilityChange={setShelfVisibility}
                      snoozedCount={snoozedThreads.length}
                      settledCount={settledCount}
                      archivedCount={archivedShelf.count}
                      onAddProject={openAddProjectCommandPalette}
                    />
                  }
                  activeProjectScopeLabel={
                    scopedProjectGroups.length > 0 ? scopedProjectNames : null
                  }
                  onClearProjectScope={
                    scopedProjectGroups.length > 0 ? () => setProjectScopeKeys([]) : undefined
                  }
                  activeEnvironmentScopeLabel={activeEnvironmentScopeLabel}
                  activeEnvironmentScopeIsPrivacySensitive={
                    activeEnvironmentScopeIsPrivacySensitive
                  }
                  onClearEnvironmentScope={
                    hasActiveEnvironmentFilter ? showAllEnvironments : undefined
                  }
                  onNewThread={handleNewThreadClick}
                  newThreadDisabled={projects.length === 0}
                  newThreadShortcutLabel={newThreadShortcutLabel}
                  onAddProject={openAddProjectCommandPalette}
                  searchInputRef={threadSearchInputRef}
                  searchQuery={threadSearchQuery}
                  onSearchQueryChange={(value) => {
                    setThreadSearchQuery(value);
                    setScrollActiveSearchResult(true);
                    setIsKeyboardSearchHighlight(false);
                    setSearchHighlightKey(null);
                  }}
                  onSearchKeyDown={handleThreadSearchKeyDown}
                  isSearching={isSearchingThreads}
                  searchResultCount={totalSearchResultCount}
                  activeSearchResultIndex={activeSearchResultIndex}
                  onClearSearch={clearThreadSearch}
                />
              </SidebarGroup>
            }
          >
            <SidebarGroup className="flex-1" role="presentation">
              {isSearchingThreads ? (
                totalSearchResultCount > 0 ? (
                  <DndContext
                    sensors={dndSensors}
                    autoScroll={false}
                    onDragStart={(event) => {
                      contextDragKeyRef.current = String(event.active.id);
                    }}
                  >
                    <ul
                      ref={searchResultsListRef}
                      id="sidebar-thread-search-results"
                      role="listbox"
                      aria-label={gt`Thread search results`}
                      className="flex flex-col gap-px"
                    >
                      {threadSearchResults.map((thread, index) => {
                        const threadKey = scopedThreadKey(
                          scopeThreadRef(thread.environmentId, thread.id),
                        );
                        const isHighlighted = activeSearchResultIndex === index;
                        return (
                          <SidebarSearchResultRow
                            isSettled={settledThreadKeys.has(threadKey)}
                            key={threadKey}
                            thread={thread}
                            project={
                              projectByKey.get(`${thread.environmentId}:${thread.projectId}`) ??
                              null
                            }
                            projectIconFallbacks={projectIconFallbacksByKey.get(
                              `${thread.environmentId}:${thread.projectId}`,
                            )}
                            projectDisplayName={
                              projectDisplayNameByKey.get(
                                `${thread.environmentId}:${thread.projectId}`,
                              ) ?? null
                            }
                            environmentLabel={
                              environmentLabelById.get(thread.environmentId) ?? null
                            }
                            environmentMachine={
                              environmentMachineById.get(thread.environmentId) ?? "server"
                            }
                            providerEntryByInstanceId={
                              providerEntriesByEnvironment.get(thread.environmentId) ??
                              EMPTY_PROVIDER_ENTRIES
                            }
                            isHighlighted={isHighlighted}
                            isKeyboardHighlighted={isHighlighted && isKeyboardSearchHighlight}
                            scrollIntoView={isHighlighted && scrollActiveSearchResult}
                            isRouteActive={routeRowThreadKey === threadKey}
                            resultId={threadSearchResultId(index)}
                            searchMatch={
                              threadSearchMatchByKey.get(
                                threadSearchMatchKey({
                                  environmentId: thread.environmentId,
                                  threadId: thread.id,
                                }),
                              ) ?? null
                            }
                            searchQuery={threadSearchQuery}
                            searchMatchQuery={threadSearch.query}
                            onHighlight={() => {
                              if (activeSearchResultIndex === index) return;
                              setScrollActiveSearchResult(false);
                              setIsKeyboardSearchHighlight(false);
                              setActiveSearchResultIndex(index);
                            }}
                            onSelect={() => selectThreadSearchResult(thread)}
                            onContextMenu={handleSearchResultContextMenu}
                            onFileDropThreads={handleFileDrop}
                          />
                        );
                      })}
                      {archivedSearchTargets.length > 0 ? (
                        <SidebarArchivedSearchItems
                          {...archivedShelf.searchItemsProps}
                          startIndex={threadSearchResults.length}
                          activeResultIndex={activeSearchResultIndex}
                          isKeyboardHighlighted={isKeyboardSearchHighlight}
                          scrollActiveResult={scrollActiveSearchResult}
                          resultIdOf={threadSearchResultId}
                          onHighlightIndex={(index) => {
                            if (activeSearchResultIndex === index) return;
                            setScrollActiveSearchResult(false);
                            setIsKeyboardSearchHighlight(false);
                            setActiveSearchResultIndex(index);
                          }}
                          onSelectTarget={selectArchivedSearchResult}
                        />
                      ) : null}
                    </ul>
                  </DndContext>
                ) : showArchivedShelfSection &&
                  (archivedShelf.isLoading || archivedShelf.hasError) ? null : (
                  <p
                    role="status"
                    className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground"
                  >
                    {threadSearch.isPending
                      ? gt`Searching thread messages…`
                      : threadSearch.failed
                        ? gt`Couldn't search thread messages`
                        : gt`No threads found`}
                  </p>
                )
              ) : null}
              {isSearchingThreads && showArchivedShelfSection && archivedShelf.searchStatus ? (
                <div data-testid="sidebar-archived-search-status" className="mt-2">
                  {archivedShelf.searchStatus}
                </div>
              ) : null}
              {showActionableEmptyState ? (
                <div
                  data-testid="sidebar-actionable-empty"
                  className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-muted-foreground/60"
                >
                  <span>
                    <T>No threads needing your action</T>
                  </span>
                  <button
                    type="button"
                    onClick={() => setSidebarActionableFilterActive(false)}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                  >
                    <T>Show all threads</T>
                  </button>
                </div>
              ) : null}
              {/* A scope can hide every active thread; say so even when its project still has settled ones. */}
              {showEmptyState ? (
                <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-muted-foreground/60">
                  {hasEnvironmentFilter && hasAnyProjects && projects.length === 0 ? (
                    <>
                      <span>
                        <T>No threads in the selected environments</T>
                      </span>
                      <button
                        type="button"
                        onClick={showAllEnvironments}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                      >
                        <T>Show all environments</T>
                      </button>
                    </>
                  ) : projects.length === 0 ? (
                    <>
                      <span>
                        <T>No projects yet</T>
                      </span>
                      <button
                        type="button"
                        onClick={openAddProjectCommandPalette}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                      >
                        <PlusIcon className="-mx-0.5 size-3" />
                        <T>Add project</T>
                      </button>
                    </>
                  ) : scopedProjectGroups.length > 0 ? (
                    <>
                      <span>
                        {settledCount > 0
                          ? scopedProjectGroups.length > 1
                            ? gt`No active threads in these projects`
                            : gt`No active threads in ${{ project: scopedProjectGroups[0]!.displayName }}`
                          : scopedProjectGroups.length > 1
                            ? gt`No threads in these projects yet`
                            : gt`No threads in ${{ project: scopedProjectGroups[0]!.displayName }} yet`}
                      </span>
                      <button
                        type="button"
                        onClick={() => setProjectScopeKeys([])}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                      >
                        <T>Show all projects</T>
                      </button>
                    </>
                  ) : hasEnvironmentFilter ? (
                    <>
                      <span>
                        <T>No threads in the selected environments</T>
                      </span>
                      <button
                        type="button"
                        onClick={showAllEnvironments}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                      >
                        <T>Show all environments</T>
                      </button>
                    </>
                  ) : (
                    <T>No threads yet</T>
                  )}
                </div>
              ) : null}
              {!isSearchingThreads ? (
                <DndContext
                  sensors={dndSensors}
                  autoScroll={isContextDrag ? false : SIDEBAR_AUTO_SCROLL}
                  collisionDetection={dndCollisionDetection}
                  modifiers={dndModifiers}
                  onDragStart={handleThreadDragStart}
                  onDragOver={handleThreadDragOver}
                  onDragEnd={handleThreadDragEnd}
                >
                  <SidebarSortableContext
                    items={sidebarListItems}
                    dragging={dragState !== null && flatReorderEnabled}
                    enabled={!isContextDrag && flatReorderEnabled}
                    settledOrder={draggedSettledOrder}
                    settledExpanded={settledShelfExpanded}
                    settledVisibleCount={settledVisibleCount}
                    routeThreadKey={routeRowThreadKey}
                    snoozedThreadCount={snoozedThreads.length}
                  >
                    <ul
                      ref={attachTreeRef}
                      // Presentation flattens VoiceOver's list interaction boundary while preserving descendant
                      // controls.
                      role="presentation"
                      data-deduped-unread-count={groupedProjection?.dedupedUnreadCount}
                      data-deduped-attention-count={groupedProjection?.dedupedAttentionCount}
                      className={cn(
                        "relative flex flex-col gap-px",
                        sidebarListItems.length > 0 && "flex-1",
                        actionSweep !== null && "**:pointer-events-none",
                        // Projected rows (two boundary labels, two hints) extend the scroll range; a range that
                        // shrinks as the target changes clamps scrollTop and flips the target under a still pointer.
                        // A group drag projects none.
                        dragState !== null &&
                          !isContextDrag &&
                          flatReorderEnabled &&
                          "after:pointer-events-none after:absolute after:inset-x-0 after:-bottom-(--sidebar-drag-reach) after:h-px after:content-['']",
                      )}
                      style={
                        dragState === null
                          ? undefined
                          : ({ "--sidebar-drag-reach": `${dragState.reach}px` } as CSSProperties)
                      }
                    >
                      {(() => {
                        const hasPreviousThreadInList =
                          rawPreviousThreadKey !== null &&
                          (sidebarListItems.some(
                            (item) =>
                              item.kind === "thread" &&
                              !item.hidden &&
                              !(groupedProjection !== null && item.section === "active") &&
                              item.key === rawPreviousThreadKey,
                          ) ||
                            (groupedProjection?.sections.some((section) =>
                              section.collapsed
                                ? section.entries.some(
                                    (entry) => entry.threadKey === rawPreviousThreadKey,
                                  )
                                : section.visibleEntries.some(
                                    (entry) => entry.threadKey === rawPreviousThreadKey,
                                  ),
                            ) ??
                              false));
                        const previousThreadKey = hasPreviousThreadInList
                          ? rawPreviousThreadKey
                          : null;
                        const showTrailAnchors =
                          previousThreadKey !== null && previousThreadHighlightStyle === "trail";
                        const renderThreadRow = (
                          thread: EnvironmentThreadShell,
                          section: SidebarSection,
                          // The tree row of the project folder or tag group this row sits in.
                          folderRow?: string,
                          occurrence?: {
                            readonly occurrenceKey: string;
                            readonly sourceTagId: TagId | null;
                            readonly isScratch: boolean;
                            readonly secondaryTagIds: ReadonlyArray<TagId>;
                          },
                          trailSegment?: PreviousTrailSegment | null,
                        ) => {
                          const threadKey = scopedThreadKey(
                            scopeThreadRef(thread.environmentId, thread.id),
                          );
                          const rowKey = occurrence?.occurrenceKey ?? threadKey;
                          const isCard =
                            section === "active" || section === "pinned" || section === "working";
                          const rowVariant = folderRow
                            ? folderRowsMultiline
                              ? "folder-multiline"
                              : "folder"
                            : isCard
                              ? "card"
                              : "slim";
                          const secondaryTags =
                            occurrence &&
                            sidebarTagMembershipMode === "single" &&
                            occurrence.secondaryTagIds.length > 0
                              ? occurrence.secondaryTagIds.flatMap((id) => {
                                  const tag = tagRegistry.activeTagsById.get(id);
                                  return tag
                                    ? [
                                        {
                                          id: tag.id,
                                          name: tag.name,
                                          color: tag.color,
                                          icon: tag.icon ?? null,
                                        },
                                      ]
                                    : [];
                                })
                              : undefined;
                          return (
                            <MemoSortableThreadRow
                              key={rowKey}
                              sortableId={rowKey}
                              rowKey={rowKey}
                              sourceTagId={occurrence?.sourceTagId ?? null}
                              isScratch={
                                occurrence?.isScratch ??
                                (projectByKey.get(`${thread.environmentId}:${thread.projectId}`)
                                  ?.isScratch === true &&
                                  (thread.workspace?.bindings.length ?? 0) === 0)
                              }
                              secondaryTags={secondaryTags}
                              contextDrag={isContextDrag}
                              sortableDisabled={
                                renamingThreadKey === threadKey ||
                                ((!isTagGrouped || groupedReorderEnabled) &&
                                  !draggableThreadKeys.has(threadKey)) ||
                                optimisticDrop !== null
                              }
                              thread={thread}
                              variant={rowVariant}
                              layout={rowLayout}
                              section={section}
                              navigationParent={
                                folderRow ??
                                (section === "working" ||
                                section === "snoozed" ||
                                section === "settled"
                                  ? `shelf:${section}`
                                  : undefined)
                              }
                              variantAction={
                                section === "snoozed"
                                  ? "unsnooze"
                                  : section === "settled"
                                    ? "unsettle"
                                    : "settle"
                              }
                              settlementSupported={serverConfigs.has(thread.environmentId)}
                              snoozeSupported={serverConfigs.has(thread.environmentId)}
                              pinningSupported={serverConfigs.has(thread.environmentId)}
                              multiplePullRequestsSupported={serverConfigs.has(
                                thread.environmentId,
                              )}
                              isPinned={thread.pinnedAt != null}
                              dropVerb={
                                flatReorderEnabled && dragState?.activeThreadKey === threadKey
                                  ? resolveSidebarDropVerb(
                                      dragState.activeSection,
                                      dragTargetSection,
                                    )
                                  : null
                              }
                              dragOverPinned={
                                flatReorderEnabled &&
                                dragState?.activeThreadKey === threadKey &&
                                dragTargetSection === "pinned"
                              }
                              sweepAction={
                                actionSweep?.keys.has(threadKey) ? actionSweep.action : null
                              }
                              snoozeWakeLabelText={
                                section === "snoozed" && thread.snoozedUntil != null
                                  ? snoozeWakeLabel(
                                      thread.snoozedUntil,
                                      { now: new Date().toISOString() },
                                      messages,
                                    )
                                  : null
                              }
                              wokeAt={threadWokeAt(thread, { now: snoozeNow })}
                              isActive={routeRowThreadKey === threadKey}
                              previousHighlight={
                                previousThreadKey === threadKey && routeRowThreadKey !== threadKey
                                  ? previousThreadHighlightStyle
                                  : null
                              }
                              previousTrailAnchor={
                                showTrailAnchors && routeRowThreadKey === threadKey
                              }
                              previousTrailSegment={trailSegment ?? null}
                              triageEnabled={triageEnabled}
                              revealRef={
                                routeRowThreadKey === threadKey ? revealActiveRow : undefined
                              }
                              isRouteThread={routeThreadKey === threadKey}
                              readOpensPullRequestsInRightPanel={readOpensPullRequestsInRightPanel}
                              jumpLabel={
                                showJumpHints ? (jumpLabelByKey.get(rowKey) ?? null) : null
                              }
                              environmentLabel={
                                environmentLabelById.get(thread.environmentId) ?? null
                              }
                              environmentMachine={
                                environmentMachineById.get(thread.environmentId) ?? "server"
                              }
                              project={
                                projectByKey.get(`${thread.environmentId}:${thread.projectId}`) ??
                                null
                              }
                              projectIconFallbacks={projectIconFallbacksByKey.get(
                                `${thread.environmentId}:${thread.projectId}`,
                              )}
                              projectDisplayName={
                                projectDisplayNameByKey.get(
                                  `${thread.environmentId}:${thread.projectId}`,
                                ) ?? null
                              }
                              providerEntryByInstanceId={
                                providerEntriesByEnvironment.get(thread.environmentId) ??
                                EMPTY_PROVIDER_ENTRIES
                              }
                              onThreadClick={handleThreadClickStable}
                              onThreadActivate={navigateToThread}
                              onStartRename={startThreadRename}
                              onRenameTitleChange={setRenamingTitle}
                              onCommitRename={commitThreadRename}
                              onCancelRename={cancelThreadRename}
                              isRenaming={renamingThreadKey === threadKey}
                              renamingTitle={renamingThreadKey === threadKey ? renamingTitle : ""}
                              onContextMenu={handleThreadContextMenu}
                              onSettle={attemptSettleStable}
                              onActionSweepStart={startActionSweep}
                              onUnsettle={attemptUnsettle}
                              onMarkUnread={markThreadUnread}
                              onMarkRead={acknowledgeWoke}
                              onUnsnooze={attemptUnsnooze}
                              onUnpin={attemptUnpin}
                              onAcknowledgeWoke={acknowledgeWoke}
                              onFileDropThreads={handleFileDrop}
                            />
                          );
                        };
                        const from =
                          isContextDrag || !flatReorderEnabled
                            ? null
                            : (dragState?.activeSection ?? null);
                        const items: ReactNode[] = [
                          <SidebarDraftBlock
                            key="draft-sessions"
                            draftIds={draftIds}
                            routeDraftComposer={routeDraftComposer}
                            terminalLabels={draftTerminalLabels}
                            jumpLabelByDraftId={draftJumpLabelById}
                            projectByKey={projectByKey}
                            projectIconFallbacksByKey={projectIconFallbacksByKey}
                            projectDisplayNameByKey={projectDisplayNameByKey}
                            routeDraftId={routeDraftIdForRows}
                            grouped={groupedProjection !== null}
                            layout={rowLayout}
                            onNavigateToDraft={navigateToDraft}
                            onDraftContextMenu={handleDraftContextMenu}
                            onFileDropDraft={handleFileDrop}
                          />,
                        ];
                        const groupedDragging =
                          groupedReorderEnabled && !isContextDrag && dragState !== null;
                        for (const item of sidebarListItems) {
                          if (item.kind === "thread") {
                            // Grouped views draw active rows in their own place below, and grouped inbox wraps pinned rows in their own sortable container.
                            if (groupedProjection !== null && item.section === "active") continue;
                            if (groupedReorderEnabled && item.section === "pinned") continue;
                            if (!item.hidden)
                              items.push(renderThreadRow(threadByKey.get(item.key)!, item.section));
                            continue;
                          }
                          if (groupedProjection !== null && item.marker === "active-placeholder") {
                            for (const [
                              sectionIndex,
                              section,
                            ] of groupedProjection.sections.entries()) {
                              const groupRow = tagGroupRowId(section.key);
                              const showMore = !section.collapsed && section.hiddenCount > 0;
                              const sectionHasCollapsedPrevious =
                                section.collapsed &&
                                previousThreadKey !== null &&
                                section.entries.some(
                                  (entry) => entry.threadKey === previousThreadKey,
                                );
                              const sectionTrailSegments =
                                showTrailAnchors && !section.collapsed && dragState === null
                                  ? resolvePreviousTrailSegments(
                                      section.visibleEntries.map((entry) => ({
                                        rowKey: entry.occurrenceKey,
                                        threadKey: entry.threadKey,
                                      })),
                                      routeRowThreadKey,
                                      previousThreadKey,
                                    )
                                  : null;
                              items.push(
                                <SidebarTagGroupHeader
                                  key={`tag-group:${section.key}`}
                                  groupKey={section.key}
                                  kind={section.kind}
                                  tagId={section.tagId}
                                  tag={section.tag}
                                  repositoryKey={section.repositoryKey}
                                  label={section.label}
                                  pinned={section.pinned}
                                  collapsed={section.collapsed}
                                  first={displayedPinnedThreads.length === 0 && sectionIndex === 0}
                                  totalCount={section.totalCount}
                                  dot={section.dot}
                                  previousThreadProxy={
                                    sectionHasCollapsedPrevious
                                      ? previousThreadHighlightStyle
                                      : null
                                  }
                                  onToggle={toggleTagGroup}
                                  onNewThread={(tagId, repositoryKey, options) => {
                                    if (tagId === null && repositoryKey !== null) {
                                      const group = findProjectGroupByRepositoryKey(repositoryKey);
                                      if (group) {
                                        startThreadInProjectFolder(group);
                                        return;
                                      }
                                    }
                                    if (tagId !== null) {
                                      handleNewThreadInTag(tagId, options);
                                      return;
                                    }
                                    setRepoPickerState({
                                      open: true,
                                      initialTagFilter: null,
                                      initialSelectedKeys: [],
                                    });
                                  }}
                                  onContextMenu={handleTagGroupContextMenu}
                                />,
                              );
                              if (groupedReorderEnabled) {
                                items.push(
                                  <SidebarGroupedSortableContext
                                    key={`tag-group-sortable:${section.key}`}
                                    ids={section.visibleEntries.map((entry) => entry.occurrenceKey)}
                                    extraDropIds={tagGroupHeaderDropIds}
                                    dragging={groupedDragging}
                                  >
                                    {section.visibleEntries.map((entry) =>
                                      renderThreadRow(
                                        entry.thread,
                                        "active",
                                        groupRow,
                                        {
                                          occurrenceKey: entry.occurrenceKey,
                                          sourceTagId: entry.sourceTagId,
                                          isScratch: entry.repositoryKeys.length === 0,
                                          secondaryTagIds: entry.secondaryTagIds,
                                        },
                                        sectionTrailSegments?.get(entry.occurrenceKey) ?? null,
                                      ),
                                    )}
                                  </SidebarGroupedSortableContext>,
                                );
                              } else {
                                for (const entry of section.visibleEntries) {
                                  items.push(
                                    renderThreadRow(
                                      entry.thread,
                                      "active",
                                      groupRow,
                                      {
                                        occurrenceKey: entry.occurrenceKey,
                                        sourceTagId: entry.sourceTagId,
                                        isScratch: entry.repositoryKeys.length === 0,
                                        secondaryTagIds: entry.secondaryTagIds,
                                      },
                                      sectionTrailSegments?.get(entry.occurrenceKey) ?? null,
                                    ),
                                  );
                                }
                              }
                              if (showMore || section.canShowLess) {
                                items.push(
                                  <li key={`tag-group-more:${section.key}`} className="list-none">
                                    <button
                                      type="button"
                                      data-sidebar-row={`${groupRow}:more`}
                                      data-sidebar-parent={groupRow}
                                      onClick={() => toggleTagGroupShowAll(section.key)}
                                      className={REVEAL_ROW_CLASS_NAME}
                                    >
                                      <ChevronDownIcon
                                        aria-hidden
                                        className={cn("size-4 shrink-0", !showMore && "rotate-180")}
                                      />
                                      {showMore
                                        ? gt`${plural(
                                            { count: section.hiddenCount },
                                            {
                                              one: part`Show remaining ${{ count: section.hiddenCount }}`,
                                              other: part`Show remaining ${{ count: section.hiddenCount }}`,
                                            },
                                          )}`
                                        : gt`Show less`}
                                    </button>
                                  </li>,
                                );
                              }
                            }
                            continue;
                          }
                          switch (item.marker) {
                            case "pinned-header":
                              items.push(
                                <SidebarDragBoundary
                                  key="pinned-header"
                                  marker="pinned-header"
                                  label={gt({ context: "sidebar section" })`Pinned`}
                                  visible={from !== null}
                                  isDropTarget={dragTargetSection === "pinned"}
                                />,
                              );
                              if (groupedReorderEnabled && displayedPinnedThreads.length > 0) {
                                items.push(
                                  <SidebarGroupedSortableContext
                                    key="grouped-pinned-sortable"
                                    ids={displayedPinnedKeys}
                                    dragging={groupedDragging}
                                  >
                                    {displayedPinnedThreads.map((thread) =>
                                      renderThreadRow(thread, "pinned"),
                                    )}
                                  </SidebarGroupedSortableContext>,
                                );
                              }
                              break;
                            case "pinned-divider":
                              items.push(
                                <SidebarDragBoundary
                                  key="pinned-divider"
                                  marker="pinned-divider"
                                  label={gt({ context: "sidebar section" })`Active`}
                                  visible={from !== null}
                                  isDropTarget={dragTargetSection === "active"}
                                />,
                              );
                              break;
                            case "active-placeholder":
                              items.push(
                                <SidebarSectionPlaceholder
                                  key="active-placeholder"
                                  marker="active-placeholder"
                                  label={gt({ context: "sidebar section" })`Active`}
                                  showHint={
                                    from !== null &&
                                    (displayedActiveThreads.length === 0 ||
                                      (from === "active" &&
                                        displayedActiveThreads.length === 1 &&
                                        dragTargetSection !== null &&
                                        dragTargetSection !== "active"))
                                  }
                                  isDropTarget={dragTargetSection === "active"}
                                />,
                              );
                              break;
                            case "working-header":
                              items.push(
                                <SidebarSectionHeader
                                  key="working-shelf-header"
                                  marker="working-header"
                                  className="mt-auto"
                                  label={gt({ context: "sidebar section" })`Working`}
                                  count={displayedWorkingThreads.length}
                                  toggle={{
                                    expanded: workingShelfExpanded,
                                    onToggle: toggleWorkingShelf,
                                  }}
                                />,
                              );
                              break;
                            case "snoozed-header":
                              items.push(
                                <SidebarSectionHeader
                                  key="snoozed-shelf-header"
                                  marker="snoozed-header"
                                  className={cn(displayedWorkingThreads.length === 0 && "mt-auto")}
                                  label={gt({ context: "sidebar section" })`Snoozed`}
                                  count={snoozedThreads.length}
                                  toggle={{
                                    expanded: snoozedShelfExpanded,
                                    onToggle: toggleSnoozedShelf,
                                  }}
                                />,
                              );
                              break;
                            case "settled-header":
                              items.push(
                                <SidebarSectionHeader
                                  key="settled-shelf-header"
                                  marker="settled-header"
                                  className={cn(
                                    displayedWorkingThreads.length === 0 &&
                                      !showSnoozedShelfSection &&
                                      "mt-auto",
                                  )}
                                  label={gt({ context: "sidebar section" })`Settled`}
                                  count={settledCount}
                                  dragging={from !== null}
                                  isDropTarget={dragTargetSection === "settled"}
                                  toggle={{
                                    expanded: settledShelfExpanded,
                                    onToggle: toggleSettledShelf,
                                  }}
                                />,
                              );
                              break;
                            case "settled-placeholder":
                              items.push(
                                <SidebarSectionPlaceholder
                                  key="settled-placeholder"
                                  marker="settled-placeholder"
                                  label={gt({ context: "sidebar section" })`Settled`}
                                  showHint={
                                    from !== null &&
                                    (renderedSettledThreads.length === 0 ||
                                      (from === "settled" &&
                                        renderedSettledThreads.length === 1 &&
                                        dragTargetSection !== null &&
                                        dragTargetSection !== "settled"))
                                  }
                                  isDropTarget={dragTargetSection === "settled"}
                                />,
                              );
                              break;
                          }
                        }
                        return items;
                      })()}
                      {showSettledShelfSection && settledShelfExpanded && hiddenSettledCount > 0 ? (
                        <li className="list-none">
                          <button
                            type="button"
                            data-sidebar-row="settled:more"
                            data-sidebar-parent="shelf:settled"
                            aria-disabled={olderSettledShelf.loading}
                            onClick={() => {
                              if (olderSettledShelf.loading) return;
                              olderSettledShelf.retry();
                              // A failed page was already counted when it was first asked for.
                              if (!olderSettledFailed) showMoreSettled();
                            }}
                            className={REVEAL_ROW_CLASS_NAME}
                          >
                            {/* Plus means "add", so revealing more uses a chevron. */}
                            <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
                            {olderSettledShelf.loading
                              ? gt`Loading`
                              : olderSettledFailed
                                ? gt`Could not load older threads. Retry`
                                : gt`${plural(
                                    {
                                      count: Math.min(
                                        hiddenSettledCount,
                                        THREAD_LIST_SETTLED_PAGE_COUNT,
                                      ),
                                    },
                                    {
                                      one: part`Show ${{ count: Math.min(hiddenSettledCount, THREAD_LIST_SETTLED_PAGE_COUNT) }} more`,
                                      other: part`Show ${{ count: Math.min(hiddenSettledCount, THREAD_LIST_SETTLED_PAGE_COUNT) }} more`,
                                    },
                                  )}`}
                          </button>
                        </li>
                      ) : null}
                      {showArchivedShelfSection ? (
                        <li
                          ref={archivedShelfRef}
                          data-testid="sidebar-archived-header"
                          className={cn(
                            "list-none mx-0.5",
                            displayedWorkingThreads.length === 0 &&
                              !showSnoozedShelfSection &&
                              !showSettledShelfSection &&
                              "mt-auto",
                          )}
                        >
                          <CollapsibleSectionHeader
                            data-sidebar-row={
                              archivedShelf.count !== 0 ? "shelf:archived" : undefined
                            }
                            data-testid={
                              archivedShelf.count !== 0
                                ? "sidebar-archived-shelf-toggle"
                                : undefined
                            }
                            expanded={archivedShelf.count !== 0 ? archivedShelfExpanded : undefined}
                            onClick={
                              archivedShelf.count !== 0
                                ? () => setArchivedShelfExpanded((value) => !value)
                                : undefined
                            }
                            accessory={
                              archivedShelf.count !== undefined ? (
                                <span className="font-normal tabular-nums">
                                  {archivedShelf.count}
                                </span>
                              ) : null
                            }
                          >
                            {gt({ context: "sidebar section" })`Archived`}
                          </CollapsibleSectionHeader>
                          {archivedShelfExpanded &&
                          (archivedShelf.count !== 0 ||
                            scopedProjectKeys !== null ||
                            hasActiveEnvironmentFilter ||
                            threadSearchQuery.trim().length > 0) ? (
                            <div data-testid="sidebar-archived-shelf" className="pt-0.5">
                              {archivedShelf.content}
                            </div>
                          ) : null}
                        </li>
                      ) : null}
                    </ul>
                  </SidebarSortableContext>
                </DndContext>
              ) : null}
            </SidebarGroup>
          </SidebarContent>
          <SidebarChromeNotices />
        </div>
      </div>
      <RepositoryScopePicker
        open={repoPickerState.open}
        initialTagFilter={repoPickerState.initialTagFilter}
        initialSelectedKeys={repoPickerState.initialSelectedKeys}
        initialEnvironmentScope={repoPickerState.initialEnvironmentScope ?? effectiveEnvironmentId}
        excludedEnvironmentIds={excludedEnvironmentIds}
        onOpenChange={(open) => setRepoPickerState((current) => ({ ...current, open }))}
        onConfirm={applyRepositoryScopeSelection}
      />
      <ScratchThreadTagDialog
        open={scratchTagDialogState?.open ?? false}
        initialTagIds={scratchTagDialogState?.initialTagIds ?? []}
        saving={tagMutationPending}
        onOpenChange={(open) => {
          if (!open) setScratchTagDialogState(null);
        }}
        onSave={(tagIds) => {
          if (!scratchTagDialogState) return;
          const target = scratchTagDialogState;
          setTagMutationPending(true);
          void setScratchThreadTags({
            environmentId: target.environmentId,
            threadId: target.threadId,
            tagIds,
            source: "manual",
          }).then((result) => {
            setTagMutationPending(false);
            if (result._tag === "Success") {
              setScratchTagDialogState(null);
            } else if (!isAtomCommandInterrupted(result)) {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt`Failed to update tags`,
                  description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
                }),
              );
            }
          });
        }}
      />
      <TagEditDialog
        open={editingTagState.open}
        tag={editingTagState.tag}
        boundRepositories={
          editingTagState.tag
            ? deriveTagBoundRepositories({
                tagId: editingTagState.tag.id,
                projects: filterNonBotProjects(allProjects, observedThreads, allServerConfigs),
                tagRegistry,
                environmentLabelsById: environmentLabelById,
                repositoryUsage: tagEditRepositoryUsage,
              })
            : []
        }
        environments={environments}
        environmentLabelsById={environmentLabelById}
        environmentMachinesById={environmentMachineById}
        saving={tagMutationPending}
        onOpenChange={(open) => setEditingTagState((current) => ({ ...current, open }))}
        onSave={(input) => {
          const targetTag = editingTagState.tag;
          if (!targetTag) return;
          setTagMutationPending(true);
          void updateTag({ id: targetTag.id, ...input }).then((result) => {
            setTagMutationPending(false);
            if (result._tag === "Success") {
              setEditingTagState({ open: false, tag: null });
            } else if (!isAtomCommandInterrupted(result)) {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt`Failed to update tag`,
                  description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
                }),
              );
            }
          });
        }}
      />
    </SidebarFolderDrop>
  );
}
