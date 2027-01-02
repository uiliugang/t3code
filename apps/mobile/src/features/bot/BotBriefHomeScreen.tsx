import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { StackActions, useNavigation } from "@react-navigation/native";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { use, useState } from "react";
import { Platform, Pressable, View } from "react-native";
import { KeyboardAvoidingView, useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { GlobalEnvironmentPill } from "../../components/GlobalEnvironmentPickerSheet";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { Menu } from "../../components/ui/Menu";
import { TaskBudgetNotice } from "../threads/TaskBudgetNotice";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import {
  setPreferredBotEnvironmentId,
  useActiveBotName,
  useActiveBotTarget,
  useActiveBotTargets,
  useAllConnectedBotOverviews,
  useConfiguredBotTargets,
  useEffectiveBotPetStyle,
} from "../../state/bot";
import { useProjects, useQuietThreadShells } from "../../state/entities";
import {
  filterVisibleEnvironments,
  useGlobalEnvironmentFilter,
} from "../../state/global-environment-filter";
import { appReturningAtom } from "../../state/threads";
import { useWorkspaceState } from "../../state/workspace";
import { useWorkspaceTabs } from "../layout/workspace/WorkspaceTabsContext";
import {
  BRIEF_PET_DOT,
  BotBriefSegmentedControl,
  BotBriefTabBody,
  BotQuickHandoffBar,
  resolveBotBriefPetVisualState,
  type BotBriefTab,
} from "./BotBriefShared";
import { BotMemorySheet } from "./BotMemorySheet";
import { BotPetIcon } from "./BotPetIcon";
import { buildMobileBriefActiveThreads, localizedBotName, type ActiveBotTarget } from "./bot.logic";
import { useMobileMultiEnvBotInboxActions } from "./useMobileMultiEnvBotInboxActions";

function formatEditorialDate(locale: string): string {
  const now = new Date();
  try {
    return new Intl.DateTimeFormat(locale, {
      weekday: "long",
      month: "short",
      day: "numeric",
    }).format(now);
  } catch {
    return now.toDateString();
  }
}

/**
 * Primary Bot workspace tab home: flat Daily Brief keeping the bottom navigation bar visible,
 * with explicit navigation to full Bot Router Chat and docked multiline/image Quick Handoff.
 */
export function BotBriefHomeScreen() {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { colors } = useControlTheme();
  const workspaceTabs = useWorkspaceTabs();
  const keyboardOpen = useKeyboardState((state) => state.height > 0);
  const tabActivity = use(NativeWorkspaceTabActivityContext);
  const headerOnly = tabActivity?.headerOnly === true;

  const appReturning = useAtomValue(appReturningAtom);
  const { environments: workspaceEnvironments } = useWorkspaceState();
  const allTargets = useActiveBotTargets(!headerOnly);
  const configuredTargets = useConfiguredBotTargets(!headerOnly);
  const defaultBotName = useActiveBotName();
  const activeTarget = useActiveBotTarget();
  const overviewsByEnv = useAllConnectedBotOverviews(!headerOnly);
  const threadShells = useQuietThreadShells(!headerOnly);
  const projects = useProjects();

  const [activeTab, setActiveTab] = useState<BotBriefTab>("decisions");
  const [handoffEnvironmentId, setHandoffEnvironmentId] = useState<EnvironmentId | null>(null);
  const [memoryTargetEnvId, setMemoryTargetEnvId] = useState<EnvironmentId | null>(null);

  const knownEnvironmentIds: EnvironmentId[] = [];
  const seenEnvironmentIds = new Set<EnvironmentId>();
  for (const environment of workspaceEnvironments) {
    if (environment.isEnabled && !seenEnvironmentIds.has(environment.environmentId)) {
      seenEnvironmentIds.add(environment.environmentId);
      knownEnvironmentIds.push(environment.environmentId);
    }
  }
  for (const target of configuredTargets) {
    if (!seenEnvironmentIds.has(target.environmentId)) {
      seenEnvironmentIds.add(target.environmentId);
      knownEnvironmentIds.push(target.environmentId);
    }
  }
  for (const target of allTargets) {
    if (!seenEnvironmentIds.has(target.environmentId)) {
      seenEnvironmentIds.add(target.environmentId);
      knownEnvironmentIds.push(target.environmentId);
    }
  }

  const globalFilter = useGlobalEnvironmentFilter(knownEnvironmentIds);
  const visibleTargets = filterVisibleEnvironments(allTargets, globalFilter.excludedEnvironmentIds);
  const visibleConfiguredTargets = filterVisibleEnvironments(
    configuredTargets,
    globalFilter.excludedEnvironmentIds,
  );
  const reconnecting =
    appReturning && visibleTargets.length === 0 && visibleConfiguredTargets.length > 0;
  const showEnvironmentMeta = visibleTargets.length > 1;

  const dispatchTarget: ActiveBotTarget | null =
    (handoffEnvironmentId !== null
      ? visibleTargets.find((target) => target.environmentId === handoffEnvironmentId)
      : undefined) ??
    (activeTarget !== null
      ? visibleTargets.find((target) => target.environmentId === activeTarget.environmentId)
      : undefined) ??
    visibleTargets[0] ??
    null;

  const activeEnvironmentId = dispatchTarget?.environmentId ?? null;
  const botName =
    dispatchTarget !== null ? localizedBotName(dispatchTarget.settings.botName, m) : defaultBotName;
  const petStyle = useEffectiveBotPetStyle(
    dispatchTarget?.settings.botPetStyle,
    dispatchTarget?.environmentId,
  );

  const handleOpenThread = (threadId: ThreadId, environmentId: EnvironmentId) => {
    navigation.dispatch(
      StackActions.push("Thread", {
        environmentId,
        threadId,
      }),
    );
  };

  const handleOpenChat = (targetEnvironmentId?: EnvironmentId | null) => {
    const resolvedEnvId = targetEnvironmentId ?? activeEnvironmentId;
    if (resolvedEnvId !== null) {
      setPreferredBotEnvironmentId(resolvedEnvId);
    }
    navigation.dispatch(
      StackActions.push("Bot", resolvedEnvId ? { environmentId: resolvedEnvId } : undefined),
    );
  };

  const handleOpenSettings = (targetEnvironmentId?: EnvironmentId) => {
    navigation.dispatch(
      StackActions.push("SettingsBot", {
        environmentId: targetEnvironmentId ?? activeEnvironmentId ?? undefined,
      }),
    );
  };

  const handleOpenSupervision = (environmentId: EnvironmentId, targetBotName: string) => {
    navigation.dispatch(
      StackActions.push("BotSupervision", {
        environmentId,
        botName: targetBotName,
      }),
    );
  };

  const handleOpenWechat = (environmentId: EnvironmentId) => {
    navigation.dispatch(
      StackActions.push("SettingsSharingAccess", {
        environmentId,
      }),
    );
  };

  const inbox = useMobileMultiEnvBotInboxActions({
    filterEnvironmentId: visibleTargets.length === 1 ? visibleTargets[0]!.environmentId : null,
    onOpenThread: (threadId, environmentId) => {
      const resolvedEnv = environmentId ?? activeEnvironmentId;
      if (resolvedEnv !== null) handleOpenThread(threadId, resolvedEnv);
    },
    currentEnvironmentId: activeEnvironmentId,
  });

  const visibleNeedsYou = filterVisibleEnvironments(
    inbox.needsYou,
    globalFilter.excludedEnvironmentIds,
  );
  const visibleSettledReceipts = filterVisibleEnvironments(
    inbox.settledReceipts,
    globalFilter.excludedEnvironmentIds,
  );
  const visibleUpdates = filterVisibleEnvironments(
    inbox.updates,
    globalFilter.excludedEnvironmentIds,
  );

  const activeThreads = buildMobileBriefActiveThreads({
    targets: visibleTargets,
    overviewsByEnv,
    threads: threadShells,
    projects,
  });

  const visibleHasDanger = visibleTargets.some(
    (target) => inbox.aggregation.byEnvironment.get(target.environmentId)?.hasDanger === true,
  );
  const visualState = resolveBotBriefPetVisualState({
    hasVisibleTargets: visibleTargets.length > 0,
    hasDanger: visibleHasDanger,
    pendingCount: visibleNeedsYou.length,
    activeThreads,
  });

  const pendingCount = visibleNeedsYou.length;
  const activeCount = activeThreads.length;
  const summaryLine =
    pendingCount > 0 && activeCount > 0
      ? gt`${plural(
          { pending: pendingCount },
          {
            one: part`${{ pending: pendingCount }} decision waiting`,
            other: part`${{ pending: pendingCount }} decisions waiting`,
          },
        )} · ${plural(
          { active: activeCount },
          {
            one: part`${{ active: activeCount }} active`,
            other: part`${{ active: activeCount }} active`,
          },
        )}`
      : pendingCount > 0
        ? gt`${plural(
            { count: pendingCount },
            {
              one: part`${{ count: pendingCount }} decision waiting`,
              other: part`${{ count: pendingCount }} decisions waiting`,
            },
          )}`
        : activeCount > 0
          ? gt`${plural(
              { count: activeCount },
              {
                one: part`${{ count: activeCount }} active thread`,
                other: part`${{ count: activeCount }} active threads`,
              },
            )}`
          : gt`All caught up`;

  const dateLabel = formatEditorialDate(locale);
  const bottomClearance = Math.max(workspaceTabs?.bottomClearance ?? 0, insets.bottom, 12);
  const dockBottomPadding = keyboardOpen ? 10 : bottomClearance;

  const overflowActions: MenuAction[] =
    activeEnvironmentId !== null
      ? [
          {
            id: "bot-workspace",
            title: "",
            displayInline: true,
            subactions: [
              { id: "memory", title: gt`Memory & instructions`, image: "book" },
              {
                id: "supervision",
                title: gt({ context: "bot supervision dashboard" })`Supervision`,
                image: "eye",
              },
            ],
          },
          { id: "settings", title: gt`Bot settings`, image: "gearshape" },
        ]
      : [{ id: "settings", title: gt`Bot settings`, image: "gearshape" }];

  const headerLeading = (
    <View className="min-w-0 flex-1 flex-row items-center gap-2">
      <Text
        numberOfLines={1}
        className="shrink text-lg font-t3-semibold tracking-tight text-foreground"
      >
        {botName}
      </Text>
      <GlobalEnvironmentPill
        compact
        onManageEnvironments={() => navigation.dispatch(StackActions.push("SettingsEnvironments"))}
      />
    </View>
  );

  const headerTrailing = (
    <View className="shrink-0 flex-row items-center gap-0.5">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt({ context: "button to open Bot chat thread" })`Chat`}
        onPress={() => handleOpenChat(activeEnvironmentId)}
        className="min-h-[44px] min-w-[44px] justify-center active:opacity-70 android:min-h-[48px] android:min-w-[48px]"
      >
        <View className="h-8 flex-row items-center gap-1.5 rounded-lg border border-border bg-subtle px-2.5">
          <SymbolView
            name="bubble.left"
            size={14}
            tintColorClassName="accent-foreground"
            type="monochrome"
          />
          <Text className="text-xs font-t3-semibold text-foreground">
            {gt({ context: "button to open Bot chat thread" })`Chat`}
          </Text>
        </View>
      </Pressable>

      {activeEnvironmentId !== null ? (
        <Menu
          actions={overflowActions}
          onPressAction={({ nativeEvent }) => {
            if (nativeEvent.event === "memory") setMemoryTargetEnvId(activeEnvironmentId);
            else if (nativeEvent.event === "supervision") {
              handleOpenSupervision(activeEnvironmentId, botName);
            } else if (nativeEvent.event === "settings") {
              handleOpenSettings(activeEnvironmentId);
            }
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`More ${{ name: botName }} options`}
            className="min-h-[44px] min-w-[44px] items-center justify-center active:opacity-70 android:min-h-[48px] android:min-w-[48px]"
          >
            <View className="size-8 items-center justify-center rounded-lg border border-border bg-screen">
              <SymbolView
                name="gearshape"
                size={16}
                tintColorClassName="accent-foreground"
                type="monochrome"
              />
            </View>
          </Pressable>
        </Menu>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Bot settings`}
          onPress={() => handleOpenSettings()}
          className="min-h-[44px] min-w-[44px] items-center justify-center active:opacity-70 android:min-h-[48px] android:min-w-[48px]"
        >
          <View className="size-8 items-center justify-center rounded-lg border border-border bg-screen">
            <SymbolView
              name="gearshape"
              size={16}
              tintColorClassName="accent-foreground"
              type="monochrome"
            />
          </View>
        </Pressable>
      )}
    </View>
  );

  const memoryTarget =
    memoryTargetEnvId !== null
      ? (allTargets.find((target) => target.environmentId === memoryTargetEnvId) ?? null)
      : null;

  if (headerOnly) {
    return (
      <View className="flex-1 bg-screen">
        {Platform.OS === "android" ? (
          <AppBar
            title={botName}
            titleContent={headerLeading}
            trailing={headerTrailing}
            hideBottomBorder
          />
        ) : (
          <NativeStackScreenOptions options={{ headerShown: false }} />
        )}
      </View>
    );
  }

  const filteredOutAllBots =
    globalFilter.isFiltered &&
    visibleTargets.length === 0 &&
    (allTargets.length > 0 ||
      (configuredTargets.length > 0 && visibleConfiguredTargets.length === 0));

  return (
    <View className="flex-1 bg-screen">
      {Platform.OS === "android" ? (
        <AppBar
          title={botName}
          titleContent={headerLeading}
          trailing={headerTrailing}
          hideBottomBorder
        />
      ) : (
        <>
          <NativeStackScreenOptions options={{ headerShown: false }} />
          <View
            className="flex-row items-center justify-between gap-2 border-b border-border-subtle bg-screen px-4 pb-2.5"
            style={{ paddingTop: Math.max(insets.top, 8) + 4 }}
          >
            {headerLeading}
            {headerTrailing}
          </View>
        </>
      )}

      {reconnecting ? (
        <View
          className="flex-1 items-center justify-center px-6"
          style={{ paddingBottom: bottomClearance }}
        >
          <AppActivityIndicator colorClassName="accent-icon" />
        </View>
      ) : filteredOutAllBots ? (
        <View
          className="flex-1 items-center justify-center px-6"
          style={{ paddingBottom: bottomClearance }}
        >
          <EmptyState
            variant="plain"
            icon="line.3.horizontal.decrease.circle"
            title={gt`No Bot environments shown`}
            detail={gt`Your current environment filter hides all environments with Bot enabled.`}
            action={
              <Button
                label={gt`Show all environments`}
                tone="primary"
                onPress={() => globalFilter.clearEnvironmentFilter()}
              />
            }
          />
        </View>
      ) : allTargets.length === 0 ? (
        <View
          className="flex-1 items-center justify-center px-6"
          style={{ paddingBottom: bottomClearance }}
        >
          <EmptyState
            variant="plain"
            icon="cat"
            title={gt`Assistant unavailable`}
            detail={gt`Enable Bot on a connected environment in Bot settings.`}
            action={
              <Button
                label={gt`Bot settings`}
                tone="primary"
                onPress={() => handleOpenSettings()}
              />
            }
          />
        </View>
      ) : (
        <KeyboardAvoidingView automaticOffset behavior="padding" style={{ flex: 1 }}>
          <ScreenScrollView
            className="flex-1 bg-screen"
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 14, paddingBottom: 24 }}
          >
            <View className="flex-row items-center gap-3 pb-3">
              <View className="relative size-10 shrink-0 items-center justify-center rounded-xl border border-border bg-subtle">
                <BotPetIcon
                  petStyle={petStyle}
                  visualState={visualState}
                  animated
                  size={23}
                  color={colors["--color-foreground"]}
                />
                <View
                  className={cn(
                    "absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-screen",
                    BRIEF_PET_DOT[visualState],
                  )}
                />
              </View>
              <View className="min-w-0 flex-1 gap-0.5">
                <Text className="text-xs font-t3-medium text-foreground-muted">{dateLabel}</Text>
                <Text
                  numberOfLines={2}
                  className="text-base font-t3-semibold tracking-tight text-foreground"
                >
                  {summaryLine}
                </Text>
              </View>
            </View>

            {visibleTargets.map(({ environmentId }) => (
              <TaskBudgetNotice key={environmentId} environmentId={environmentId} />
            ))}
            <View className="pb-2">
              <BotBriefSegmentedControl
                activeTab={activeTab}
                onChangeTab={setActiveTab}
                decisionsCount={visibleNeedsYou.length}
                decisionsHasDanger={visibleHasDanger}
                activeCount={activeThreads.length}
              />
            </View>

            <View className="pt-2">
              <BotBriefTabBody
                activeTab={activeTab}
                visibleTargets={visibleTargets}
                showEnvironmentMeta={showEnvironmentMeta}
                needsYou={visibleNeedsYou}
                settledReceipts={visibleSettledReceipts}
                updates={visibleUpdates}
                inbox={inbox}
                activeThreads={activeThreads}
                dispatchTarget={dispatchTarget}
                onOpenThread={handleOpenThread}
                onOpenMemory={(envId) => setMemoryTargetEnvId(envId)}
                onOpenSettings={(envId) => handleOpenSettings(envId)}
                onOpenSupervision={handleOpenSupervision}
                onOpenWechat={handleOpenWechat}
                onOpenChat={(envId) => handleOpenChat(envId)}
              />
            </View>
          </ScreenScrollView>

          <BotQuickHandoffBar
            targets={visibleTargets}
            dispatchTarget={dispatchTarget}
            onSelectTargetEnvironment={(envId) => setHandoffEnvironmentId(envId)}
            overviewsByEnv={overviewsByEnv}
            onDispatched={(targetEnvId) => handleOpenChat(targetEnvId)}
            bottomPadding={dockBottomPadding}
            surface="screen"
          />
        </KeyboardAvoidingView>
      )}

      {memoryTargetEnvId !== null ? (
        <BotMemorySheet
          environmentId={memoryTargetEnvId}
          botCustomInstructions={memoryTarget?.settings.botCustomInstructions ?? ""}
          onClose={() => setMemoryTargetEnvId(null)}
        />
      ) : null}
    </View>
  );
}
