import { useUiTranslation } from "../../lib/useUiTranslation";
import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { appAtomRegistry } from "../../state/atom-registry";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import {
  inboxActiveOrder,
  sortWorkingThreadsBySend,
} from "@t3tools/client-runtime/state/thread-inbox";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import { buildSidebarGroupedSections } from "@t3tools/client-runtime/state/sidebar-tag-projection";
import { msg, useGT, useMessages, plural, part } from "gt-react-native";
import { type ReactNode, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Animated, Modal, Pressable, useWindowDimensions, View } from "react-native";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import Reanimated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";
import { threadDragGapOffset } from "./threadDragGap";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { deriveThreadArrangementSizing } from "../../lib/layout";
import { environmentServerConfigsAtom } from "../../state/server";
import { useProjects } from "../../state/entities";
import { useMergedTagRegistry } from "../../state/tags";
import { threadListEnvironmentsAtom } from "../../state/presentation";
import {
  steadyNavigationThreadShellsAtom,
  steadyShellsHoldingAtom,
  useLiveThreadRows,
} from "../../state/threads";
import { sortSettledThreads } from "@t3tools/client-runtime/state/thread-sort";
import {
  showMoreOlderSettled,
  useOlderSettledShelf,
  useOlderSettledShelfGrowth,
} from "../../state/olderSettledShelf";
import {
  pendingThreadOrderAtom,
  threadDropBusyAtom,
  threadArrangementOpenAtom,
} from "../../state/thread-order";
import { queuedThreadKeysAtom } from "../../state/use-thread-outbox";
import { useThreadListActions } from "../home/useThreadListActions";
import {
  createThreadMovePlanner,
  threadDragAction,
  type ThreadMoveDestination,
} from "./threadOrder";
import {
  getThreadListOrderedSection,
  THREAD_LIST_SETTLED_INITIAL_COUNT,
  THREAD_LIST_SETTLED_PAGE_COUNT,
  threadListInboxReturns,
} from "./threadList";
import { useThreadListNow } from "./use-thread-list-now";
import { useThreadListShelfPreferences } from "./use-thread-list-shelf-preferences";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import {
  useMobileActionableFilterActive,
  useMobileSidebarTriageEnabled,
} from "../../state/sidebarTriage";

const keyOf = (thread: EnvironmentThreadShell) => scopedThreadKey(thread.environmentId, thread.id);
const EMPTY_KEY_SET: ReadonlySet<string> = new Set();
type Section = "pinned" | "active" | "snoozed" | "settled";
type Destination = Exclude<ThreadMoveDestination, string> & {
  readonly targetRowKey?: string;
};
type Row = {
  key: string;
  section: Section;
  groupKey?: string;
  groupLabel?: string;
  groupCount?: number;
  thread?: EnvironmentThreadShell;
  /** The Settled section's "Show more" row. */
  more?: true;
  offset: number;
  height: number;
};
type Drag = {
  orderVersion: string;
  sourceSection: Section;
  sourceRowKey: string;
  sourceGroupKey?: string;
  thread: EnvironmentThreadShell;
  startY: number;
  translation: number;
  destination: Destination | null;
};

const SECTION_LABELS = {
  pinned: msg({ context: "thread list section" })`Pinned`,
  active: msg({ context: "thread list section" })`Active`,
  snoozed: msg({ context: "thread list section" })`Snoozed`,
  settled: msg({ context: "thread list section" })`Settled`,
} as const;

function ArrangementRow(props: {
  height: number;
  offset: number;
  lifted: boolean;
  dragging: boolean;
  children: ReactNode;
}) {
  const { dragging, offset, lifted } = props;
  const style = useAnimatedStyle(() => ({
    transform: [
      {
        translateY: dragging
          ? withTiming(offset, { duration: 160, reduceMotion: ReduceMotion.System })
          : offset,
      },
    ],
    opacity: lifted ? 0 : 1,
  }));
  return (
    <Reanimated.View
      style={[{ height: props.height }, style]}
      className="flex-row items-center border-b border-border-subtle px-5"
    >
      {props.children}
    </Reanimated.View>
  );
}

function DragHandle(props: {
  title: string;
  disabled: boolean;
  onStart: () => void;
  onMove: (translation: number) => void;
  onEnd: (cancelled: boolean) => void;
  onStep: (direction: "up" | "down") => void;
  sectionActions: readonly { name: "pinned" | "active" | "settled"; label: string }[];
  onSectionMove: (section: "pinned" | "active" | "settled") => void;
  canMoveUp: boolean;
  canMoveDown: boolean;
}) {
  const t = useUiTranslation();

  const gt = useGT();
  const latest = useRef(props);
  /* oxlint-disable react/refs -- The pan gesture captures its callbacks once per `disabled` change; they read the latest handlers when native gesture events fire. */
  latest.current = props;
  const gesture = useMemo(
    () =>
      // oxlint-disable-next-line react/capitalized-calls -- Gesture.Pan is a gesture factory, not a React component.
      Gesture.Pan()
        .enabled(!props.disabled)
        .minDistance(0)
        .shouldCancelWhenOutside(false)
        .runOnJS(true)
        .onStart(() => latest.current.onStart())
        .onUpdate((event) => latest.current.onMove(event.translationY))
        .onEnd((event) => latest.current.onMove(event.translationY))
        .onFinalize((_, success) => latest.current.onEnd(!success)),
    [props.disabled, latest],
  );
  /* oxlint-enable react/refs */
  return (
    <GestureDetector gesture={gesture}>
      <View
        collapsable={false}
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={gt`Reorder ${{ title: props.title }}`}
        accessibilityHint={gt`Move up and Move down reorder within this section. Other actions move between sections.`}
        accessibilityState={{ disabled: props.disabled }}
        accessibilityActions={[
          ...props.sectionActions,
          ...(props.canMoveUp ? [{ name: "decrement", label: t("Move up") }] : []),
          ...(props.canMoveDown ? [{ name: "increment", label: t("Move down") }] : []),
        ]}
        onAccessibilityAction={({ nativeEvent }) => {
          if (props.disabled) return;
          const sectionAction = props.sectionActions.find(
            (action) => action.name === nativeEvent.actionName,
          );
          if (sectionAction) props.onSectionMove(sectionAction.name);
          if (nativeEvent.actionName === "decrement" && props.canMoveUp) props.onStep("up");
          if (nativeEvent.actionName === "increment" && props.canMoveDown) props.onStep("down");
        }}
        style={{
          width: 48,
          height: 48,
          alignItems: "center",
          justifyContent: "center",
          opacity: props.disabled ? 0.3 : 1,
        }}
      >
        <SymbolView
          name="line.3.horizontal"
          size={22}
          tintColorClassName="accent-foreground-muted"
        />
      </View>
    </GestureDetector>
  );
}

function ThreadArrangementSheet(props: { onClose: () => void }) {
  const t = useUiTranslation();

  const gt = useGT();
  const m = useMessages();
  const { appearance } = useAppearancePreferences();
  const { fontScale } = useWindowDimensions();
  const { rowHeight, headerHeight } = deriveThreadArrangementSizing({
    baseFontSize: appearance.baseFontSize,
    fontScale,
  });
  const threads = useAtomValue(steadyNavigationThreadShellsAtom);
  const configs = useAtomValue(environmentServerConfigsAtom);
  const listEnvironments = useAtomValue(threadListEnvironmentsAtom);
  const queuedThreadKeys = useAtomValue(queuedThreadKeysAtom);
  const pendingOrder = useAtomValue(pendingThreadOrderAtom);
  const dropBusy = useAtomValue(threadDropBusyAtom);
  // Moves plan from the server's rows, so the sheet lists them as they come.
  useLiveThreadRows();
  const holdingRows = useAtomValue(steadyShellsHoldingAtom);
  const { moveThread } = useThreadListActions();
  const projects = useProjects();
  const tagRegistry = useMergedTagRegistry();
  const { workingShelfEnabled, sidebarGroupBy, sidebarTagMembershipMode, tagGroupSortOrder } =
    useThreadListShelfPreferences();
  const triageEnabled = useMobileSidebarTriageEnabled();
  const actionableFilterActive = useMobileActionableFilterActive();
  const actionableOnly = triageEnabled && actionableFilterActive;
  const isGrouped = sidebarGroupBy !== "none";
  const groupedActive = isGrouped && actionableOnly;
  const effectiveWorkingShelf = actionableOnly
    ? isGrouped || workingShelfEnabled
    : workingShelfEnabled && !isGrouped;
  const inboxVersion = useSyncExternalStore(
    threadListInboxReturns.subscribe,
    threadListInboxReturns.getSnapshot,
  );
  const now = useThreadListNow(threads);
  const [expanded, setExpanded] = useState({ snoozed: false, settled: false });
  const [settledVisibleCount, setSettledVisibleCount] = useState(THREAD_LIST_SETTLED_INITIAL_COUNT);
  // Older settled threads load in pages, as in the thread list.
  const olderSettledShelf = useOlderSettledShelf({
    scopes: [...configs.keys()].map((environmentId) => ({ environmentId, projectIds: null })),
    expanded: expanded.settled,
    visibleCount: settledVisibleCount,
  });
  const sections = useMemo(() => {
    void inboxVersion;
    const shared = {
      threads,
      now,
      queuedThreadKeys,
      pendingOrder,
      actionableOnly,
    };
    const pinned = getThreadListOrderedSection({ ...shared, section: "pinned" });
    const active = getThreadListOrderedSection({
      ...shared,
      section: "active",
      workingShelfEnabled: effectiveWorkingShelf,
      inboxReturnAt: isGrouped ? undefined : threadListInboxReturns.returnedAt,
    });
    const parked = filterVisibleThreadListThreads(threads).filter(
      (thread) =>
        effectiveSnoozed(thread, { now }) ||
        (thread.settledOverride === "settled" && !queuedThreadKeys.has(keyOf(thread))),
    );
    return {
      pinned,
      active: isGrouped && !actionableOnly ? sortWorkingThreadsBySend(active) : active,
      snoozed: parked.filter((thread) => effectiveSnoozed(thread, { now })),
      settled: sortSettledThreads(parked.filter((thread) => !effectiveSnoozed(thread, { now }))),
    };
  }, [
    threads,
    now,
    queuedThreadKeys,
    pendingOrder,
    actionableOnly,
    effectiveWorkingShelf,
    isGrouped,
    inboxVersion,
  ]);
  const listedSettled = sections.settled.filter(olderSettledShelf.isListed);
  const olderSettledFailed = useOlderSettledShelfGrowth(olderSettledShelf, listedSettled);
  const visibleSettled = listedSettled.slice(0, settledVisibleCount);
  const settledCount = sections.settled.length + olderSettledShelf.unloadedCount(threads);
  const activeAutoSorted = !actionableOnly && (effectiveWorkingShelf || isGrouped);
  const planners = useMemo(() => {
    void inboxVersion;
    const activeOrder = effectiveWorkingShelf
      ? inboxActiveOrder(isGrouped ? undefined : threadListInboxReturns.returnedAt)
      : undefined;
    const planner = (section: "pinned" | "active") =>
      createThreadMovePlanner({
        ordered: sections[section],
        allThreads: threads,
        section,
        reorderableEnvironmentIds:
          section === "pinned"
            ? listEnvironments.pinReorderEnvironmentIds
            : activeAutoSorted
              ? new Set()
              : listEnvironments.activeReorderEnvironmentIds,
        ...(section === "active" && activeOrder !== undefined ? { activeOrder } : {}),
      });
    return { pinned: planner("pinned"), active: planner("active") };
  }, [
    sections,
    threads,
    listEnvironments,
    activeAutoSorted,
    effectiveWorkingShelf,
    isGrouped,
    inboxVersion,
  ]);
  const groupedActiveSections = useMemo(() => {
    if (!groupedActive) return null;
    return buildSidebarGroupedSections({
      threads: sections.active,
      projects,
      tagRegistry,
      groupBy: sidebarGroupBy,
      membershipMode: sidebarTagMembershipMode,
      tagGroupSortOrder,
      collapsedKeys: EMPTY_KEY_SET,
      showAllKeys: EMPTY_KEY_SET,
      selectedThreadKey: null,
      hideEmptyPinnedTags: true,
      preserveThreadOrder: true,
      resolveMessage: m,
    }).sections;
  }, [
    groupedActive,
    sidebarGroupBy,
    sections.active,
    projects,
    tagRegistry,
    sidebarTagMembershipMode,
    tagGroupSortOrder,
    m,
  ]);
  const groupedStepTargets = useMemo(() => {
    const map = new Map<
      string,
      {
        readonly up: ThreadMoveDestination | null;
        readonly down: ThreadMoveDestination | null;
      }
    >();
    if (!groupedActiveSections) return map;
    for (const groupSection of groupedActiveSections) {
      const entries = groupSection.entries;
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        if (!entry) continue;
        const prev = index > 0 ? entries[index - 1] : undefined;
        const next = index + 1 < entries.length ? entries[index + 1] : undefined;
        map.set(entry.occurrenceKey, {
          up:
            prev && prev.threadKey !== entry.threadKey
              ? { section: "active", targetId: prev.threadKey, placement: "before" }
              : null,
          down:
            next && next.threadKey !== entry.threadKey
              ? { section: "active", targetId: next.threadKey, placement: "after" }
              : null,
        });
      }
    }
    return map;
  }, [groupedActiveSections]);
  const rows = useMemo(() => {
    const result: Row[] = [];
    let offset = 0;
    for (const section of ["pinned", "active", "snoozed", "settled"] as const) {
      if (section === "snoozed" && sections[section].length === 0) continue;
      if (section === "active" && groupedActiveSections && groupedActiveSections.length > 0) {
        for (const groupSection of groupedActiveSections) {
          result.push({
            key: `active-group:${groupSection.key}`,
            section: "active",
            groupKey: groupSection.key,
            groupLabel: groupSection.label,
            groupCount: groupSection.totalCount,
            offset,
            height: headerHeight,
          });
          offset += headerHeight;
          for (const entry of groupSection.entries) {
            result.push({
              key: entry.occurrenceKey,
              section: "active",
              groupKey: groupSection.key,
              thread: entry.thread,
              offset,
              height: rowHeight,
            });
            offset += rowHeight;
          }
        }
        continue;
      }
      result.push({ key: section, section, offset, height: headerHeight });
      offset += headerHeight;
      if ((section === "snoozed" || section === "settled") && !expanded[section]) continue;
      for (const thread of section === "settled" ? visibleSettled : sections[section]) {
        result.push({ key: keyOf(thread), section, thread, offset, height: rowHeight });
        offset += rowHeight;
      }
      if (section === "settled" && settledCount > visibleSettled.length) {
        result.push({ key: "settled-more", section, more: true, offset, height: rowHeight });
        offset += rowHeight;
      }
    }
    return result;
  }, [
    sections,
    groupedActiveSections,
    expanded,
    visibleSettled,
    settledCount,
    rowHeight,
    headerHeight,
  ]);
  const list = useRef<LegendListRef>(null);
  const geometry = useRef({ height: 0, offset: 0 });
  const drag = useRef<Drag | null>(null);
  const frame = useRef<number | null>(null);
  const lastFrameTime = useRef(0);
  const [preview, setPreview] = useState<Drag | null>(null);
  const [translateY] = useState(() => new Animated.Value(0));
  const latest = useRef({
    rows,
    planners,
    configs,
    moveThread,
    activeAutoSorted,
    actionableOnly,
    effectiveWorkingShelf,
    isGrouped,
    groupedActive,
  });
  latest.current = {
    rows,
    planners,
    configs,
    moveThread,
    activeAutoSorted,
    actionableOnly,
    effectiveWorkingShelf,
    isGrouped,
    groupedActive,
  };

  function stop() {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    drag.current = null;
    setPreview(null);
  }
  const orderVersion = rows
    .map(
      (row) => `${row.key}:${row.height}:${row.thread?.pinOrderKey}:${row.thread?.activeOrderKey}`,
    )
    .join("|");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the in-progress drag gesture when the thread order changes underneath it
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- A changed thread order cancels the in-progress drag and clears its preview; stop only touches refs and state setters.
    stop();
  }, [orderVersion]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the pending drag animation frame on unmount
  useEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
    },
    [],
  );

  function update(translation: number, rearm = true) {
    const current = drag.current;
    if (current === null) return;
    current.translation = translation;
    const { height, offset } = geometry.current;
    const y = current.startY + translation;
    translateY.setValue(Math.max(0, Math.min(height - rowHeight, y - rowHeight / 2)));
    const contentY = Math.max(0, y + offset);
    const target =
      latest.current.rows.find((row) => contentY < row.offset + row.height) ??
      latest.current.rows.at(-1);
    let destination: Destination | null = null;
    if (
      target &&
      y >= 0 &&
      y <= height &&
      (target.section === "pinned" || target.section === "active" || target.section === "settled")
    ) {
      if (
        target.section === "settled" ||
        (target.section === "active" && latest.current.activeAutoSorted)
      ) {
        if (
          current.sourceSection !== target.section &&
          latest.current.configs.has(current.thread.environmentId)
        )
          destination = {
            section: target.section,
            targetId: null,
            placement: "before",
          };
      } else if (
        target.section === "active" &&
        latest.current.groupedActive &&
        target.groupKey !== undefined
      ) {
        if (current.sourceSection === "active") {
          if (target.groupKey === current.sourceGroupKey) {
            const firstGroupRow = !target.thread
              ? latest.current.rows.find(
                  (row) =>
                    row.section === "active" &&
                    row.groupKey === target.groupKey &&
                    row.thread !== undefined,
                )
              : undefined;
            const targetThread = target.thread ?? firstGroupRow?.thread;
            const sourceRow = latest.current.rows.find((row) => row.key === current.sourceRowKey);
            if (targetThread && sourceRow) {
              const placement: "before" | "after" =
                !target.thread || contentY < target.offset + target.height / 2 ? "before" : "after";
              const candidateInsertionOffset =
                target.offset + (!target.thread || placement === "after" ? target.height : 0);
              const movesWithinGroup =
                candidateInsertionOffset !== sourceRow.offset &&
                candidateInsertionOffset !== sourceRow.offset + sourceRow.height;
              if (movesWithinGroup) {
                const candidate: Destination = {
                  section: "active",
                  targetId: keyOf(targetThread),
                  placement,
                  targetRowKey: target.key,
                };
                if (latest.current.planners.active(keyOf(current.thread), candidate) !== null) {
                  destination = candidate;
                }
              }
            }
          }
        } else {
          const firstActiveHeader = latest.current.rows.find(
            (row) => row.section === "active" && !row.thread,
          );
          const candidate: Destination = {
            section: "active",
            targetId: null,
            placement: "before",
            ...(firstActiveHeader ? { targetRowKey: firstActiveHeader.key } : {}),
          };
          if (latest.current.planners.active(keyOf(current.thread), candidate) !== null) {
            destination = candidate;
          }
        }
      } else {
        const candidate: Destination = {
          section: target.section,
          targetId: target.thread ? keyOf(target.thread) : null,
          placement:
            !target.thread || contentY < target.offset + target.height / 2 ? "before" : "after",
          targetRowKey: target.key,
        };
        if (latest.current.planners[target.section](keyOf(current.thread), candidate) !== null)
          destination = candidate;
      }
    }
    if (
      current.destination?.targetId !== destination?.targetId ||
      current.destination?.targetRowKey !== destination?.targetRowKey ||
      current.destination?.section !== destination?.section ||
      current.destination?.placement !== destination?.placement
    ) {
      current.destination = destination;
      setPreview({ ...current });
    }
    if (rearm) armAutoscroll();
  }
  function nextScrollOffset(dt: number) {
    const bounds = geometry.current;
    const current = drag.current;
    if (!current) return bounds.offset;
    const y = current.startY + current.translation;
    const speed =
      y < 48
        ? -Math.min(1, (48 - y) / 48)
        : y > bounds.height - 48
          ? Math.min(1, (y - bounds.height + 48) / 48)
          : 0;
    const tail = latest.current.rows.at(-1);
    const maximum = Math.max(0, (tail ? tail.offset + tail.height : 0) - bounds.height);
    return Math.max(0, Math.min(maximum, bounds.offset + speed * dt * 0.5));
  }
  function armAutoscroll() {
    // Geometry can also leave an offset out of range with a neutral finger.
    if (frame.current !== null || nextScrollOffset(1) === geometry.current.offset) return;
    lastFrameTime.current = performance.now();
    frame.current = requestAnimationFrame(tick);
  }
  function tick() {
    frame.current = null;
    const current = drag.current;
    if (!current) return;
    const timestamp = performance.now();
    const dt = Math.min(timestamp - lastFrameTime.current, 32);
    lastFrameTime.current = timestamp;
    const bounds = geometry.current;
    const offset = nextScrollOffset(dt);
    if (offset !== bounds.offset) {
      bounds.offset = offset;
      list.current?.scrollToOffset({ offset, animated: false });
      update(current.translation, false);
    }
    if (frame.current === null && nextScrollOffset(1) !== bounds.offset)
      frame.current = requestAnimationFrame(tick);
  }
  function start(row: Row) {
    if (!row.thread || preview !== null) return;
    drag.current = {
      orderVersion,
      sourceSection: row.section,
      sourceRowKey: row.key,
      ...(row.groupKey !== undefined ? { sourceGroupKey: row.groupKey } : {}),
      thread: row.thread,
      startY: row.offset + row.height / 2 - geometry.current.offset,
      translation: 0,
      destination: null,
    };
    setPreview({ ...drag.current });
    update(0);
  }
  const visiblePreview = preview?.orderVersion === orderVersion ? preview : null;
  const sourceRow = visiblePreview
    ? rows.find((row) => row.key === visiblePreview.sourceRowKey)
    : undefined;
  const destination = visiblePreview?.destination;
  const targetRow = destination
    ? destination.targetRowKey !== undefined
      ? rows.find((row) => row.key === destination.targetRowKey)
      : rows.find(
          (row) =>
            row.section === destination.section &&
            row.key === (destination.targetId ?? destination.section),
        )
    : undefined;
  const insertionOffset = targetRow
    ? targetRow.offset +
      (!targetRow.thread || destination?.placement === "after" ? targetRow.height : 0)
    : sourceRow?.offset;
  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle="fullScreen"
      onRequestClose={props.onClose}
    >
      <GestureHandlerRootView style={{ flex: 1 }}>
        {/* A Modal is its own native hierarchy, so measure its own safe area, including side
            insets for the camera, instead of the presenting screen's. */}
        <SafeAreaProvider style={{ flex: 1 }}>
          <View className="flex-1 bg-screen">
            <SafeAreaView style={{ flex: 1 }}>
              <SheetHeader
                presentation="inline"
                title={t("Arrange threads")}
                onClose={props.onClose}
                accessibilityLabel={t("Close arrange threads")}
              />
              <Text className="px-5 pb-3 text-sm text-foreground-muted">
                {t("Drag to reorder, pin, or settle. Changes save when you drop.")}
              </Text>
              <View
                onLayout={(event) => {
                  geometry.current.height = event.nativeEvent.layout.height;
                  armAutoscroll();
                }}
                className="flex-1"
                style={{ overflow: "hidden" }}
              >
                {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- A full-screen Modal with an inline header; there is no navigation header to register with. */}
                <LegendList
                  ref={list}
                  data={rows}
                  keyExtractor={(row) => row.key}
                  extraData={{
                    visiblePreview,
                    insertionOffset,
                    dropBusy,
                    pendingOrder,
                    listEnvironments,
                    planners,
                    configs,
                    activeAutoSorted,
                    groupedActive,
                    groupedStepTargets,
                  }}
                  // Rows hold their drag gesture, so each keeps its own view.
                  recycleItems={false}
                  scrollEnabled={visiblePreview === null}
                  onScroll={(event) => {
                    geometry.current.offset = event.nativeEvent.contentOffset.y;
                    armAutoscroll();
                  }}
                  scrollEventThrottle={16}
                  getFixedItemSize={(row) => row.height}
                  renderItem={({ item }) => {
                    const thread = item.thread;
                    const planner =
                      item.section === "pinned" || item.section === "active"
                        ? planners[item.section]
                        : null;
                    const threadKey = thread ? keyOf(thread) : null;
                    const groupedStep =
                      item.section === "active" && groupedActive
                        ? groupedStepTargets.get(item.key)
                        : undefined;
                    const stepUpDestination =
                      groupedStep !== undefined ? groupedStep.up : ("up" as const);
                    const stepDownDestination =
                      groupedStep !== undefined ? groupedStep.down : ("down" as const);
                    const configLoaded = thread ? configs.has(thread.environmentId) : false;
                    const sectionActions = thread
                      ? (["pinned", "active", "settled"] as const).flatMap<{
                          name: "pinned" | "active" | "settled";
                          label: string;
                        }>((section) => {
                          if (section === item.section) return [];
                          const label = threadDragAction(item.section, section, m);
                          if (!label) return [];
                          if (section === "settled" || (section === "active" && activeAutoSorted))
                            return configLoaded ? [{ name: section, label }] : [];
                          if (
                            ((section === "pinned" || thread.pinnedAt != null) && !configLoaded) ||
                            (section === "active" && item.section === "settled" && !configLoaded) ||
                            (section === "active" && item.section === "snoozed" && !configLoaded)
                          )
                            return [];
                          return planners[section](threadKey!, {
                            section,
                            targetId: null,
                            placement: "before",
                          })
                            ? [{ name: section, label }]
                            : [];
                        })
                      : [];
                    return (
                      <ArrangementRow
                        height={item.height}
                        dragging={visiblePreview !== null}
                        lifted={item.key === sourceRow?.key}
                        offset={
                          sourceRow && insertionOffset !== undefined
                            ? threadDragGapOffset(
                                item.offset,
                                sourceRow.offset,
                                sourceRow.height,
                                insertionOffset,
                              )
                            : 0
                        }
                      >
                        {thread ? (
                          <>
                            <Text numberOfLines={2} className="flex-1 text-base">
                              {thread.title}
                            </Text>
                            <DragHandle
                              title={thread.title}
                              disabled={
                                dropBusy ||
                                pendingOrder !== null ||
                                holdingRows ||
                                (!listEnvironments.pinReorderEnvironmentIds.has(
                                  thread.environmentId,
                                ) &&
                                  !listEnvironments.activeReorderEnvironmentIds.has(
                                    thread.environmentId,
                                  ))
                              }
                              sectionActions={sectionActions}
                              onSectionMove={(section) => {
                                void moveThread(
                                  thread,
                                  {
                                    section,
                                    targetId: null,
                                    placement: "before",
                                  },
                                  {
                                    ...(section === "active" && activeAutoSorted
                                      ? { skipActiveReorder: true }
                                      : {}),
                                    actionableOnly,
                                    workingShelfEnabled: effectiveWorkingShelf,
                                    ignoreInboxReturns: isGrouped,
                                  },
                                );
                              }}
                              canMoveUp={
                                threadKey !== null &&
                                stepUpDestination !== null &&
                                planner?.(threadKey, stepUpDestination) != null
                              }
                              canMoveDown={
                                threadKey !== null &&
                                stepDownDestination !== null &&
                                planner?.(threadKey, stepDownDestination) != null
                              }
                              onStep={(direction) => {
                                const target =
                                  direction === "up" ? stepUpDestination : stepDownDestination;
                                if (target === null) return;
                                void moveThread(thread, target, {
                                  actionableOnly,
                                  workingShelfEnabled: effectiveWorkingShelf,
                                  ignoreInboxReturns: isGrouped,
                                });
                              }}
                              onStart={() => start(item)}
                              onMove={update}
                              onEnd={(cancelled) => {
                                const current = drag.current;
                                if (cancelled || !current?.destination) {
                                  stop();
                                  return;
                                }
                                if (frame.current !== null) cancelAnimationFrame(frame.current);
                                frame.current = null;
                                drag.current = null;
                                const moveDestination: ThreadMoveDestination = {
                                  section: current.destination.section,
                                  targetId: current.destination.targetId,
                                  placement: current.destination.placement,
                                };
                                void moveThread(current.thread, moveDestination, {
                                  ...(current.destination.section === "active" &&
                                  latest.current.activeAutoSorted
                                    ? { skipActiveReorder: true }
                                    : {}),
                                  actionableOnly: latest.current.actionableOnly,
                                  workingShelfEnabled: latest.current.effectiveWorkingShelf,
                                  ignoreInboxReturns: latest.current.isGrouped,
                                }).finally(stop);
                              }}
                            />
                          </>
                        ) : item.more ? (
                          <Pressable
                            disabled={olderSettledShelf.loading}
                            className="flex-1 justify-center self-stretch"
                            onPress={() =>
                              showMoreOlderSettled(olderSettledShelf, olderSettledFailed, () =>
                                setSettledVisibleCount(
                                  (count) => count + THREAD_LIST_SETTLED_PAGE_COUNT,
                                ),
                              )
                            }
                          >
                            <Text className="text-sm text-foreground-muted">
                              {olderSettledShelf.loading
                                ? gt({ context: "older threads are loading" })`Loading`
                                : olderSettledFailed
                                  ? gt`Could not load older threads. Retry`
                                  : gt`${plural(
                                      { count: settledCount - visibleSettled.length },
                                      {
                                        one: part`Show more (${{ count: settledCount - visibleSettled.length }} settled hidden)`,
                                        other: part`Show more (${{ count: settledCount - visibleSettled.length }} settled hidden)`,
                                      },
                                    )}`}
                            </Text>
                          </Pressable>
                        ) : (
                          <Pressable
                            disabled={item.section === "pinned" || item.section === "active"}
                            className="flex-1 justify-center self-stretch"
                            onPress={() => {
                              const section = item.section;
                              if (section === "snoozed" || section === "settled")
                                setExpanded((value) => ({ ...value, [section]: !value[section] }));
                            }}
                          >
                            <Text className="text-sm font-t3-semibold text-foreground-muted">
                              {item.groupLabel !== undefined
                                ? `${item.groupLabel} (${item.groupCount ?? 0})`
                                : gt`${{ section: m(SECTION_LABELS[item.section]) }} (${{
                                    count:
                                      item.section === "settled"
                                        ? settledCount
                                        : sections[item.section].length,
                                  }})`}
                            </Text>
                          </Pressable>
                        )}
                      </ArrangementRow>
                    );
                  }}
                />
                {visiblePreview ? (
                  <Animated.View
                    pointerEvents="none"
                    className="absolute left-5 right-5 justify-center rounded-xl border border-border bg-screen px-4"
                    style={{ top: 0, height: rowHeight, transform: [{ translateY }] }}
                  >
                    <Text
                      numberOfLines={visiblePreview.destination?.section ? 1 : 2}
                      className="text-base font-t3-medium"
                    >
                      {visiblePreview.thread.title}
                    </Text>
                    {visiblePreview.destination?.section ? (
                      <Text className="text-xs text-foreground-muted">
                        {threadDragAction(
                          visiblePreview.sourceSection,
                          visiblePreview.destination.section,
                          m,
                        )}
                      </Text>
                    ) : null}
                  </Animated.View>
                ) : null}
              </View>
            </SafeAreaView>
          </View>
        </SafeAreaProvider>
      </GestureHandlerRootView>
    </Modal>
  );
}

export function ThreadArrangementHost() {
  const open = useAtomValue(threadArrangementOpenAtom);
  return open ? (
    <ThreadArrangementSheet onClose={() => appAtomRegistry.set(threadArrangementOpenAtom, false)} />
  ) : null;
}
