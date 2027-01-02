import { useAtomValue } from "@effect/atom-react";
import { resolveBotEnvironmentSwitcherStatus } from "@t3tools/client-runtime/bot";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { Atom } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { msg, part, plural, useGT, useMessages } from "gt-react-native";
import {
  use,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { View } from "react-native";

import { LoadingScreen } from "../../components/LoadingScreen";
import { AppBar } from "../../components/ui/AppBar";
import type { AppBarMenu, AppBarMenuItem } from "../../components/ui/AppBar.types";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import {
  setPreferredBotEnvironmentId,
  useActiveBotName,
  useActiveBotPendingCount,
  useActiveBotTarget,
  useActiveBotTargets,
  useAllConnectedBotOverviews,
  useBotEnvironmentSnapshot,
  usePreferredBotEnvironmentId,
  useWorkspaceBotEnvironmentId,
} from "../../state/bot";
import { useEnvironmentQuery } from "../../state/query";
import {
  filterVisibleEnvironments,
  useGlobalEnvironmentFilter,
} from "../../state/global-environment-filter";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ThreadSelectionOverrideContext } from "../../state/use-thread-selection";
import { useQuietThreadShell, useQuietThreadShells } from "../../state/entities";
import { useRetryEnvironment } from "../connection/useRetryEnvironment";
import { Inspector, useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { useAndroidWorkspaceBack } from "../layout/workspace/useAndroidWorkspaceNavigation";
import { ThreadRouteScreen, type BotTabChromeProps } from "../threads/ThreadRouteScreen";
import type { BotEnvironmentHeaderOption } from "./botEnvironmentHeader.types";
import { useBotEnvironmentHeaderChrome } from "./useBotEnvironmentHeaderChrome";
import { BotBriefSheet } from "./BotBriefSheet";
import { BotMemorySheet } from "./BotMemorySheet";
import { BotMissionInspector, type BotMissionTab } from "./BotMissionInspector";
import { BotQueueBanner, useBotQueueSummary } from "./BotQueueBanner";
import {
  buildMobileCrossMachinePendingSummary,
  localizedBotName,
  reconcilePinnedBotTarget,
  type ActiveBotTarget,
} from "./bot.logic";

const FALSE_PERMISSION_ATOM = Atom.make(false);

export function BotRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId?: EnvironmentId } | undefined>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const goBack = useAndroidWorkspaceBack();
  const { showInspector } = useAdaptiveWorkspaceLayout();
  const tabActivity = use(NativeWorkspaceTabActivityContext);
  const headerOnly = tabActivity?.headerOnly === true;
  const tabActive = tabActivity?.active ?? true;
  const allBotTargets = useActiveBotTargets();
  const globalFilter = useGlobalEnvironmentFilter(
    allBotTargets.map((target) => target.environmentId),
  );
  const visibleBotTargets = filterVisibleEnvironments(
    allBotTargets,
    globalFilter.excludedEnvironmentIds,
  );
  const botTargets = visibleBotTargets.length > 0 ? visibleBotTargets : allBotTargets;
  const rawActiveTarget = useActiveBotTarget();
  const resolvedActiveTarget =
    rawActiveTarget !== null &&
    !globalFilter.excludedEnvironmentIds.has(rawActiveTarget.environmentId)
      ? rawActiveTarget
      : (visibleBotTargets[0] ?? rawActiveTarget);
  const preferredEnvironmentId = usePreferredBotEnvironmentId();
  const workspaceEnvironmentId = useWorkspaceBotEnvironmentId();
  // An explicit route param (deep link or thread push) names a host that may open while offline,
  // unless the reader switches hosts inside this screen.
  const routeEnvironmentId = route.params?.environmentId ?? null;
  const [manualOverride, setManualOverride] = useState<{
    readonly forRouteEnvironmentId: EnvironmentId | null;
    readonly environmentId: EnvironmentId;
  } | null>(null);
  const overriddenOffRoute =
    manualOverride !== null &&
    manualOverride.forRouteEnvironmentId === routeEnvironmentId &&
    manualOverride.environmentId !== routeEnvironmentId;
  const explicitEnvironment = useBotEnvironmentSnapshot(routeEnvironmentId);
  const explicitTarget =
    routeEnvironmentId !== null &&
    !overriddenOffRoute &&
    explicitEnvironment?.present === true &&
    explicitEnvironment.config?.settings.botEnabled === true
      ? {
          environmentId: routeEnvironmentId,
          label: explicitEnvironment.config.environment.label,
          settings: explicitEnvironment.config.settings,
        }
      : null;
  const [pinnedState, setPinnedState] = useState<{
    readonly target: ActiveBotTarget | null;
    readonly preferredEnvironmentId: EnvironmentId | null;
    readonly workspaceEnvironmentId: EnvironmentId | null | undefined;
    readonly routeEnvironmentId: EnvironmentId | null;
  }>(() => ({
    target: explicitTarget ?? resolvedActiveTarget,
    preferredEnvironmentId,
    workspaceEnvironmentId,
    routeEnvironmentId,
  }));
  const pinnedEnvironment = useBotEnvironmentSnapshot(pinnedState.target?.environmentId ?? null);
  const pinnedExcludedByFilter =
    routeEnvironmentId === null &&
    pinnedState.target !== null &&
    visibleBotTargets.length > 0 &&
    globalFilter.excludedEnvironmentIds.has(pinnedState.target.environmentId);
  const selectionChanged =
    preferredEnvironmentId !== pinnedState.preferredEnvironmentId ||
    workspaceEnvironmentId !== pinnedState.workspaceEnvironmentId ||
    routeEnvironmentId !== pinnedState.routeEnvironmentId ||
    pinnedExcludedByFilter;
  const activeTarget = reconcilePinnedBotTarget({
    pinned: pinnedState.target,
    pinnedEnvironment,
    activeTarget: resolvedActiveTarget,
    explicitTarget,
    selectionChanged,
  });
  if (
    activeTarget !== pinnedState.target ||
    preferredEnvironmentId !== pinnedState.preferredEnvironmentId ||
    workspaceEnvironmentId !== pinnedState.workspaceEnvironmentId ||
    routeEnvironmentId !== pinnedState.routeEnvironmentId
  ) {
    setPinnedState({
      target: activeTarget,
      preferredEnvironmentId,
      workspaceEnvironmentId,
      routeEnvironmentId,
    });
  }
  const fallbackBotName = useActiveBotName();
  const botName =
    activeTarget !== null ? localizedBotName(activeTarget.settings.botName, m) : fallbackBotName;

  const activeEnvironmentId = activeTarget?.environmentId ?? null;
  const allConnectedOverviews = useAllConnectedBotOverviews();
  const fallbackAllPendingCount = useActiveBotPendingCount();
  const fallbackActivePendingCount = useActiveBotPendingCount(activeEnvironmentId);
  const activeEnvironment = useBotEnvironmentSnapshot(activeEnvironmentId);
  const activeConnectionState = activeEnvironment?.connectionState ?? null;
  const retryEnvironment = useRetryEnvironment();
  const threadShells = useQuietThreadShells(!headerOnly);
  const overviewQuery = useEnvironmentQuery(
    !headerOnly && activeEnvironmentId !== null && activeConnectionState === "connected"
      ? serverEnvironment.botRouterOverview({ environmentId: activeEnvironmentId, input: {} })
      : null,
  );
  const crossMachineSummary = buildMobileCrossMachinePendingSummary({
    targets: botTargets,
    activeEnvironmentId,
    activeTargetLabel: activeTarget?.label ?? null,
    overviewsByEnv: allConnectedOverviews,
    activeOverviewOverride: overviewQuery.data,
    threadShells,
  });
  const totalPendingCount = crossMachineSummary.hasAnyOverview
    ? crossMachineSummary.totalPendingCount
    : Math.max(fallbackAllPendingCount, fallbackActivePendingCount);

  const canEnsureBot = useAtomValue(
    activeEnvironmentId === null
      ? FALSE_PERMISSION_ATOM
      : serverEnvironment.ensureBot.permissionAtom(activeEnvironmentId),
  );

  const ensureBot = useAtomCommand(serverEnvironment.ensureBot, { reportFailure: false });

  const [ensuredState, setEnsuredState] = useState<{
    readonly environmentId: EnvironmentId;
    readonly forConfiguredId: ThreadId | null;
    readonly threadId: ThreadId;
  } | null>(null);
  const [ensureFailure, setEnsureFailure] = useState<{
    readonly environmentId: EnvironmentId;
    readonly error: string | null;
  } | null>(null);
  const ensuringEnvRef = useRef<EnvironmentId | null>(null);
  const [memoryTargetEnvId, setMemoryTargetEnvId] = useState<EnvironmentId | null>(null);
  const [briefOpen, setBriefOpen] = useState(false);

  const configuredThreadId = activeTarget?.settings.botThreadId ?? null;
  const effectiveEnsuredId =
    ensuredState !== null &&
    ensuredState.environmentId === activeEnvironmentId &&
    ensuredState.forConfiguredId === configuredThreadId
      ? ensuredState.threadId
      : null;
  const candidateThreadId = effectiveEnsuredId ?? configuredThreadId;
  const candidateThreadRef =
    activeEnvironmentId !== null && candidateThreadId !== null
      ? scopeThreadRef(activeEnvironmentId, candidateThreadId)
      : null;
  const existingShell = useQuietThreadShell(candidateThreadRef);
  // An archived or settled thread shell cannot host the assistant; once ensureBot confirms a live
  // thread, ThreadRouteScreen can hydrate from projection even outside the bounded shell window.
  const shellBlocked =
    existingShell !== null &&
    (existingShell.archivedAt !== null || existingShell.settledOverride === "settled");
  const shellReady =
    candidateThreadId !== null &&
    !shellBlocked &&
    (existingShell !== null || effectiveEnsuredId !== null);
  const activeThreadId: ThreadId | null = candidateThreadId;

  const runEnsure = useEffectEvent((environmentId: EnvironmentId) => {
    if (ensuringEnvRef.current === environmentId) return;
    ensuringEnvRef.current = environmentId;
    void ensureBot({ environmentId, input: {} }).then((result) => {
      if (ensuringEnvRef.current === environmentId) {
        ensuringEnvRef.current = null;
      }
      if (result._tag === "Success") {
        setEnsuredState({
          environmentId,
          forConfiguredId: configuredThreadId,
          threadId: result.value.threadId,
        });
        setEnsureFailure(null);
        return;
      }
      if (isAtomCommandInterrupted(result)) {
        return;
      }
      setEnsureFailure({
        environmentId,
        error:
          errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      });
    });
  });

  const needsEnsure =
    !headerOnly &&
    tabActive &&
    activeEnvironmentId !== null &&
    activeConnectionState === "connected" &&
    !shellReady &&
    canEnsureBot &&
    ensureFailure?.environmentId !== activeEnvironmentId;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- creates or loads the active environment's persistent Bot thread when missing
  useEffect(() => {
    if (!needsEnsure || activeEnvironmentId === null) return;
    runEnsure(activeEnvironmentId);
  }, [activeEnvironmentId, needsEnsure]);

  const handleOpenSettings = (targetEnvironmentId?: EnvironmentId) => {
    navigation.dispatch(
      StackActions.push("SettingsBot", {
        environmentId: targetEnvironmentId ?? activeEnvironmentId ?? undefined,
      }),
    );
  };

  const menus: AppBarMenu[] = [];
  const menuTargets =
    activeTarget !== null &&
    !botTargets.some((target) => target.environmentId === activeTarget.environmentId)
      ? [activeTarget, ...botTargets]
      : botTargets;
  const handleSelectEnvironment = (targetEnvironmentId: EnvironmentId) => {
    const target = menuTargets.find((candidate) => candidate.environmentId === targetEnvironmentId);
    if (!target || target.environmentId === activeTarget?.environmentId) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setManualOverride({
      forRouteEnvironmentId: routeEnvironmentId,
      environmentId: target.environmentId,
    });
    setPinnedState({
      target,
      preferredEnvironmentId: target.environmentId,
      workspaceEnvironmentId,
      routeEnvironmentId,
    });
    setPreferredBotEnvironmentId(target.environmentId);
  };
  const selectEnvironmentRef = useRef(handleSelectEnvironment);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps retained iOS Toolbar.Custom pill callbacks bound to the latest selection handler
  useLayoutEffect(() => {
    selectEnvironmentRef.current = handleSelectEnvironment;
  });
  const selectEnvironmentFromHeader = useCallback((targetEnvironmentId: EnvironmentId) => {
    selectEnvironmentRef.current(targetEnvironmentId);
  }, []);
  const switcherItems: BotEnvironmentHeaderOption[] =
    menuTargets.length > 1 && activeTarget !== null
      ? menuTargets.map((target) => {
          const isCurrent = target.environmentId === activeTarget.environmentId;
          const connected =
            !isCurrent || activeConnectionState === null || activeConnectionState === "connected";
          const envSummary = crossMachineSummary.aggregation.byEnvironment.get(
            target.environmentId,
          );
          const targetHasOverview =
            (isCurrent && overviewQuery.data !== null) ||
            (allConnectedOverviews.get(target.environmentId) ?? null) !== null;
          return {
            environmentId: target.environmentId,
            label: target.label,
            botName: localizedBotName(target.settings.botName, m),
            status: resolveBotEnvironmentSwitcherStatus({
              environmentId: target.environmentId,
              settings: target.settings,
              threads: threadShells,
              connected,
              ...(targetHasOverview && envSummary !== undefined
                ? {
                    overviewPendingCount: envSummary.pendingCount,
                    overviewHasDanger: envSummary.hasDanger,
                  }
                : isCurrent
                  ? {
                      overviewPendingCount: fallbackActivePendingCount,
                      overviewHasDanger: false,
                    }
                  : {}),
            }),
          };
        })
      : [];
  const headerChrome = useBotEnvironmentHeaderChrome({
    title: botName,
    items: switcherItems,
    activeEnvironmentId: activeTarget?.environmentId ?? null,
    active: tabActive && !headerOnly,
    onSelectEnvironment: selectEnvironmentFromHeader,
  });
  const moreItems: AppBarMenuItem[] = [
    ...(activeEnvironmentId !== null && (headerOnly || (shellReady && activeThreadId !== null))
      ? [
          {
            id: "mission",
            title: gt`Mission panel`,
            icon: "checklist",
            onPress: showInspector,
          } satisfies AppBarMenuItem,
        ]
      : []),
    ...(activeEnvironmentId !== null
      ? [
          {
            id: "memory",
            title: gt`Memory & instructions`,
            icon: "doc.text",
            onPress: () => setMemoryTargetEnvId(activeEnvironmentId),
          } satisfies AppBarMenuItem,
        ]
      : []),
    {
      id: "settings",
      title: gt`Bot settings`,
      icon: "slider.horizontal.3",
      onPress: () => handleOpenSettings(),
    },
  ];
  menus.push({
    title: gt`More`,
    icon: "ellipsis",
    items: moreItems,
  });

  const pendingLabel =
    totalPendingCount > 0
      ? gt`${plural(
          { count: totalPendingCount },
          {
            one: part`${{ count: totalPendingCount }} needs your call`,
            other: part`${{ count: totalPendingCount }} need your call`,
          },
        )}`
      : null;
  const botChrome: BotTabChromeProps = {
    title: botName,
    subtitle: pendingLabel,
    renderTitleContent: headerChrome.renderTitleContent,
    pillMenu: headerChrome.pillMenu,
    actions: headerChrome.actionsOverride ?? [],
    menus: headerChrome.menusOverride ?? menus,
  };
  const memoryTarget =
    memoryTargetEnvId !== null
      ? (menuTargets.find((target) => target.environmentId === memoryTargetEnvId) ??
        (memoryTargetEnvId === activeEnvironmentId ? activeTarget : null))
      : null;
  const memorySheet =
    memoryTargetEnvId !== null ? (
      <BotMemorySheet
        environmentId={memoryTargetEnvId}
        botCustomInstructions={memoryTarget?.settings.botCustomInstructions ?? ""}
        onClose={() => setMemoryTargetEnvId(null)}
      />
    ) : null;
  const briefSheet = briefOpen ? (
    <BotBriefSheet
      activeEnvironmentId={activeEnvironmentId}
      currentThreadId={activeThreadId}
      onClose={() => setBriefOpen(false)}
      onOpenThread={(targetThreadId, targetEnvironmentId) => {
        navigation.dispatch(
          StackActions.push("Thread", {
            environmentId: targetEnvironmentId,
            threadId: targetThreadId,
          }),
        );
      }}
      onOpenMemory={(targetEnvironmentId) => setMemoryTargetEnvId(targetEnvironmentId)}
      onOpenSettings={(targetEnvironmentId) => handleOpenSettings(targetEnvironmentId)}
      onOpenSupervision={(targetEnvironmentId, targetBotName) => {
        navigation.dispatch(
          StackActions.push("BotSupervision", {
            environmentId: targetEnvironmentId,
            botName: targetBotName,
          }),
        );
      }}
      onOpenWechat={(targetEnvironmentId) => {
        navigation.dispatch(
          StackActions.push("SettingsSharingAccess", {
            environmentId: targetEnvironmentId,
          }),
        );
      }}
      onSelectEnvironment={handleSelectEnvironment}
    />
  ) : null;

  if (headerOnly) {
    return (
      <View className="flex-1 bg-screen">
        <AppBar
          title={botChrome.title}
          titleContent={botChrome.renderTitleContent?.(botChrome.subtitle ?? null)}
          pillMenu={botChrome.pillMenu}
          subtitle={botChrome.subtitle}
          actions={botChrome.actions}
          menus={botChrome.menus}
          onBackToList={goBack}
          hideBottomBorder
        />
        {memorySheet}
        {briefSheet}
      </View>
    );
  }

  if (activeTarget === null || activeEnvironmentId === null) {
    return (
      <View className="flex-1 bg-screen">
        <AppBar
          title={botChrome.title}
          actions={botChrome.actions}
          onBackToList={goBack}
          hideBottomBorder
        />
        <ScreenContent surface="screen">
          <View className="flex-1 items-center justify-center px-8">
            <EmptyState
              icon="cat"
              title={gt`Assistant unavailable`}
              detail={gt`Enable Bot on a connected environment in Bot settings.`}
              action={
                <Button
                  label={gt`Open settings`}
                  onPress={() => navigation.dispatch(StackActions.push("SettingsBot"))}
                />
              }
            />
          </View>
        </ScreenContent>
      </View>
    );
  }

  if (!shellReady || activeThreadId === null) {
    const failed = ensureFailure?.environmentId === activeEnvironmentId;
    const connecting =
      activeConnectionState === "connecting" || activeConnectionState === "reconnecting";
    const offline = activeConnectionState !== null && activeConnectionState !== "connected";
    return (
      <View className="flex-1 bg-screen android:bg-header">
        <AppBar
          title={botChrome.title}
          titleContent={botChrome.renderTitleContent?.(botChrome.subtitle ?? null)}
          pillMenu={botChrome.pillMenu}
          subtitle={botChrome.subtitle}
          actions={botChrome.actions}
          menus={botChrome.menus}
          onBackToList={goBack}
          hideBottomBorder
        />
        {crossMachineSummary.otherPendingCount > 0 &&
        crossMachineSummary.primaryOtherTarget !== null ? (
          <BotQueueBanner
            count={0}
            firstTitle={null}
            onPress={() => {}}
            otherPendingCount={crossMachineSummary.otherPendingCount}
            otherMachineCount={crossMachineSummary.otherMachineCount}
            otherHasDanger={crossMachineSummary.otherHasDanger}
            primaryOtherTarget={crossMachineSummary.primaryOtherTarget}
            onSwitchEnvironment={handleSelectEnvironment}
            onOpenBrief={() => setBriefOpen(true)}
          />
        ) : null}
        <ScreenContent surface="screen">
          {failed ? (
            <View className="flex-1 items-center justify-center px-8">
              <EmptyState
                icon="exclamationmark.triangle"
                title={gt`Could not open ${{ name: botName }}`}
                detail={ensureFailure.error ?? gt`Try again in a moment.`}
                action={
                  <Button
                    label={gt`Retry`}
                    disabled={!canEnsureBot}
                    onPress={() => {
                      setEnsureFailure(null);
                      runEnsure(activeEnvironmentId);
                    }}
                  />
                }
              />
            </View>
          ) : offline ? (
            <View className="flex-1 items-center justify-center px-8">
              <EmptyState
                icon={connecting ? "clock" : "wifi.slash"}
                title={
                  connecting
                    ? gt`Connecting to ${{ environment: activeTarget.label }}`
                    : gt`Can't reach ${{ environment: activeTarget.label }}`
                }
                detail={gt`Your assistant opens once the connection returns.`}
                action={
                  <Button
                    label={gt`Reconnect`}
                    onPress={() => retryEnvironment(activeEnvironmentId)}
                  />
                }
              />
            </View>
          ) : !canEnsureBot ? (
            <View className="flex-1 items-center justify-center px-8">
              <EmptyState
                icon="exclamationmark.triangle"
                title={gt`${{ name: botName }} is unavailable`}
                detail={gt`This connection does not have permission to start Bot on this environment.`}
              />
            </View>
          ) : (
            <LoadingScreen
              message={gt`Starting ${{ name: botName }}…`}
              messagePlacement="above-spinner"
              embedded
            />
          )}
        </ScreenContent>
        {memorySheet}
        {briefSheet}
      </View>
    );
  }

  const routeParams = {
    environmentId: String(activeEnvironmentId),
    threadId: String(activeThreadId),
  };

  return (
    <ThreadSelectionOverrideContext value={routeParams}>
      <BotTabThreadScreen
        key={String(activeEnvironmentId)}
        environmentId={activeEnvironmentId}
        threadId={activeThreadId}
        botName={botName}
        active={tabActive}
        botChrome={botChrome}
        routeParams={routeParams}
        onSelectEnvironment={handleSelectEnvironment}
        onOpenBrief={() => setBriefOpen(true)}
      />
      {memorySheet}
      {briefSheet}
    </ThreadSelectionOverrideContext>
  );
}

/**
 * The live Bot thread plus the Mission Panel inspector. Split out so the inbox hooks only
 * subscribe while an environment is actually open.
 */
export function BotTabThreadScreen({
  environmentId,
  threadId,
  botName,
  active,
  botChrome,
  routeParams,
  onSelectEnvironment,
  onOpenBrief,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly botName: string;
  readonly active: boolean;
  readonly botChrome: BotTabChromeProps;
  readonly routeParams: { readonly environmentId: string; readonly threadId: string };
  readonly onSelectEnvironment?: ((environmentId: EnvironmentId) => void) | undefined;
  readonly onOpenBrief?: (() => void) | undefined;
}) {
  const navigation = useNavigation();
  const { showInspector } = useAdaptiveWorkspaceLayout();
  const [activeTab, setActiveTab] = useState<BotMissionTab>("queue");
  const queueSummary = useBotQueueSummary(environmentId, active);
  const switchEnvironment = onSelectEnvironment ?? setPreferredBotEnvironmentId;
  const openThread = useCallback(
    (targetThreadId: ThreadId, targetEnvironmentId?: EnvironmentId) => {
      navigation.dispatch(
        StackActions.push("Thread", {
          environmentId: targetEnvironmentId ?? environmentId,
          threadId: targetThreadId,
        }),
      );
    },
    [environmentId, navigation],
  );
  const inspectorContent = useMemo(
    () => ({
      active: "mission",
      panes: [
        {
          key: "mission",
          render: () => (
            <BotMissionInspector
              environmentId={environmentId}
              botName={botName}
              activeTab={activeTab}
              onTabChange={setActiveTab}
              onOpenThread={openThread}
              currentThreadId={threadId}
            />
          ),
        },
      ],
    }),
    [activeTab, botName, environmentId, openThread, threadId],
  );
  const hasTopBanner =
    queueSummary.count > 0 ||
    (queueSummary.otherPendingCount > 0 && queueSummary.primaryOtherTarget !== null);
  const topBanner = hasTopBanner ? (
    <BotQueueBanner
      count={queueSummary.count}
      firstTitle={queueSummary.firstTitle}
      danger={queueSummary.danger}
      onPress={() => {
        setActiveTab("queue");
        showInspector();
      }}
      otherPendingCount={queueSummary.otherPendingCount}
      otherMachineCount={queueSummary.otherMachineCount}
      otherHasDanger={queueSummary.otherHasDanger}
      primaryOtherTarget={queueSummary.primaryOtherTarget}
      onSwitchEnvironment={switchEnvironment}
      onOpenBrief={onOpenBrief}
    />
  ) : undefined;
  return (
    <>
      <Inspector content={inspectorContent} />
      <ThreadRouteScreen
        botTab={{ ...botChrome, feedFooter: null, topBanner }}
        route={{ params: routeParams }}
      />
    </>
  );
}
