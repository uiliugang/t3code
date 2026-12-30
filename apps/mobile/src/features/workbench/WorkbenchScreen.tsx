import { useAtomValue } from "@effect/atom-react";
import { hasMeituanIntegrationForScope } from "@t3tools/client-runtime/meituanSettings";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { StackActions, useNavigation } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { useGT, useMessages } from "gt-react-native";
import { use, useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { GlobalEnvironmentPill } from "../../components/GlobalEnvironmentPickerSheet";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { Sheet } from "../../components/ui/Sheet";
import { cn } from "../../lib/cn";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import {
  filterVisibleEnvironments,
  useGlobalEnvironmentFilter,
} from "../../state/global-environment-filter";
import { useEnvironmentsWithScope } from "../../state/session";
import { skillSyncEnvironmentIdsAtom, useMergedSkillsRegistry } from "../../state/skills";
import {
  getWorkbenchPinnableSetting,
  useWorkbenchPinnedSettings,
  WORKBENCH_PINNABLE_SETTINGS,
  type WorkbenchPinnableSetting,
  type WorkbenchPinnableSettingTarget,
} from "../../state/workbench-shortcuts";
import { useWorkspaceState } from "../../state/workspace";
import { localizedBotName } from "../bot/bot.logic";
import { useOpenCommandPalette } from "../keyboard/HardwareKeyboardCommandProvider";
import { useSelectWorkspaceTab } from "../layout/workspace/useSelectWorkspaceTab";
import { useWorkspaceTabs } from "../layout/workspace/WorkspaceTabsContext";
import { useSettingsEnvironmentFilter } from "../settings/settings-environment-filter";
import { pushSettingsPage } from "../settings/settings-navigation";

interface WorkbenchRowProps {
  readonly icon?: AppSymbolName;
  readonly leading?: ReactNode;
  readonly label: string;
  readonly subtitle?: string | null;
  readonly trailing?: string | null;
  readonly badgeCount?: number | null;
  readonly badgeTone?: "warning" | "danger" | null;
  readonly disabled?: boolean;
  readonly showTopDivider?: boolean;
  readonly unpinAction?: {
    readonly accessibilityLabel: string;
    readonly onPress: () => void;
  };
  readonly onPress: () => void;
}

function WorkbenchRow(props: WorkbenchRowProps) {
  const mainRow = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.trailing ? `${props.label}, ${props.trailing}` : props.label}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={cn(
        "min-h-14 flex-row items-center gap-3 py-3 active:opacity-65",
        props.unpinAction ? "min-w-0 flex-1" : null,
        !props.unpinAction && props.showTopDivider && "border-t border-border-subtle",
        props.disabled && "opacity-45",
      )}
    >
      <View className="size-6 items-center justify-center">
        {props.leading ? (
          props.leading
        ) : props.icon ? (
          <SymbolView
            name={props.icon}
            size={19}
            tintColorClassName="accent-foreground"
            type="monochrome"
          />
        ) : null}
      </View>
      <View className="min-w-0 flex-1 gap-0.5">
        <Text numberOfLines={1} className="text-base font-t3-medium text-foreground">
          {props.label}
        </Text>
        {props.subtitle ? (
          <Text numberOfLines={1} className="text-xs text-foreground-muted">
            {props.subtitle}
          </Text>
        ) : null}
      </View>
      {props.badgeCount !== undefined && props.badgeCount !== null && props.badgeCount > 0 ? (
        <View
          className={cn(
            "shrink-0 rounded-full px-2 py-0.5",
            props.badgeTone === "danger" ? "bg-danger" : "bg-warning",
          )}
        >
          <Text
            className={cn(
              "text-xs font-t3-semibold tabular-nums",
              props.badgeTone === "danger" ? "text-danger-foreground" : "text-warning-foreground",
            )}
          >
            {props.badgeCount}
          </Text>
        </View>
      ) : null}
      {props.trailing ? (
        <Text className="shrink-0 text-xs font-t3-medium text-foreground-muted tabular-nums">
          {props.trailing}
        </Text>
      ) : null}
      {props.unpinAction ? null : (
        <SymbolView
          name="chevron.right"
          size={13}
          tintColorClassName="accent-chevron"
          type="monochrome"
        />
      )}
    </Pressable>
  );

  if (!props.unpinAction) return mainRow;

  return (
    <View
      className={cn(
        "flex-row items-center",
        props.showTopDivider && "border-t border-border-subtle",
      )}
    >
      {mainRow}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.unpinAction.accessibilityLabel}
        onPress={props.unpinAction.onPress}
        style={{ minWidth: 48, minHeight: 48 }}
        className="-mr-2 size-[48px] shrink-0 items-center justify-center rounded-xl active:bg-subtle"
      >
        <SymbolView
          name="pin.fill"
          size={16}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
      </Pressable>
    </View>
  );
}

function WorkbenchShortcutPickerSheet(props: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly entries: readonly WorkbenchPinnableSetting[];
  readonly resolveLabel: (entry: WorkbenchPinnableSetting) => string;
  readonly resolveLeading: (entry: WorkbenchPinnableSetting) => ReactNode;
  readonly isPinned: (target: WorkbenchPinnableSettingTarget) => boolean;
  readonly onToggle: (target: WorkbenchPinnableSettingTarget) => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  return (
    <Sheet open={props.open} onClose={props.onClose} title={gt`Quick actions`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        contentContainerClassName="gap-2 px-5 pt-3"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) + 12 }}
      >
        <Text className="pb-1 text-xs text-foreground-muted">
          {gt`Pin frequently used settings into Workbench quick actions.`}
        </Text>
        <View className="gap-0.5">
          {props.entries.map((entry, index) => {
            const pinned = props.isPinned(entry.target);
            const label = props.resolveLabel(entry);
            return (
              <Pressable
                key={entry.target}
                accessibilityRole="checkbox"
                accessibilityLabel={label}
                accessibilityState={{ checked: pinned }}
                onPress={() => {
                  void Haptics.selectionAsync();
                  props.onToggle(entry.target);
                }}
                className={cn(
                  "min-h-13 flex-row items-center gap-3 py-2.5 active:opacity-70",
                  index > 0 && "border-t border-border-subtle",
                )}
              >
                <View className="size-6 items-center justify-center">
                  {props.resolveLeading(entry)}
                </View>
                <Text numberOfLines={1} className="min-w-0 flex-1 text-base text-foreground">
                  {label}
                </Text>
                <View className={pinned ? undefined : "opacity-35"}>
                  <SymbolView
                    name={pinned ? "pin.fill" : "pin"}
                    size={17}
                    tintColorClassName={pinned ? "accent-foreground" : "accent-foreground-muted"}
                    type="monochrome"
                  />
                </View>
              </Pressable>
            );
          })}
        </View>
      </ScreenScrollView>
    </Sheet>
  );
}

/**
 * Daily operational hub: owns recurring cross-project surfaces (Usage, Skills, Scheduled tasks,
 * Archive) and quick workspace actions (including user-pinned Settings shortcuts), leaving Settings
 * strictly for system & connection configuration.
 */
export function WorkbenchScreen() {
  const gt = useGT();
  const t = useUiTranslation();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const workspace = useWorkspaceTabs();
  const openCommandPalette = useOpenCommandPalette();
  const selectTab = useSelectWorkspaceTab();
  const headerOnly = use(NativeWorkspaceTabActivityContext)?.headerOnly === true;
  const [shortcutPickerOpen, setShortcutPickerOpen] = useState(false);
  const [lastUnpinned, setLastUnpinned] = useState<{
    readonly target: WorkbenchPinnableSettingTarget;
    readonly label: string;
  } | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the pending unpin-undo timer on unmount
  useEffect(
    () => () => {
      if (undoTimerRef.current !== null) clearTimeout(undoTimerRef.current);
    },
    [],
  );

  const handleUnpinShortcut = (target: WorkbenchPinnableSettingTarget, label: string) => {
    void Haptics.selectionAsync();
    pinnedShortcuts.unpin(target);
    setLastUnpinned({ target, label });
    if (undoTimerRef.current !== null) clearTimeout(undoTimerRef.current);
    undoTimerRef.current = setTimeout(() => {
      undoTimerRef.current = null;
      setLastUnpinned(null);
    }, 4500);
  };

  const clearUndoUnpin = () => {
    if (undoTimerRef.current !== null) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    setLastUnpinned(null);
  };

  const handleUndoUnpin = () => {
    if (lastUnpinned === null) return;
    const target = lastUnpinned.target;
    clearUndoUnpin();
    void Haptics.selectionAsync();
    if (!pinnedShortcuts.isPinned(target)) {
      pinnedShortcuts.togglePin(target);
    }
  };

  const skillsRegistry = useMergedSkillsRegistry();
  const skillSyncEnvironmentIds = useAtomValue(skillSyncEnvironmentIdsAtom);
  const hasSkillSync = skillSyncEnvironmentIds.length > 0;
  const { environments } = useWorkspaceState();
  const enabledEnvironments = environments.filter((env) => env.isEnabled);
  const envFilter = useGlobalEnvironmentFilter(enabledEnvironments.map((env) => env.environmentId));
  const visibleEnvironments = filterVisibleEnvironments(
    enabledEnvironments,
    envFilter.excludedEnvironmentIds,
  );
  const permittedEnvironments = useEnvironmentsWithScope(
    visibleEnvironments,
    AuthOrchestrationOperateScope,
  );
  const addProjectEnvironmentId =
    visibleEnvironments.find(
      (env) => env.connectionState === "connected" && permittedEnvironments.has(env.environmentId),
    )?.environmentId ??
    visibleEnvironments.find((env) => permittedEnvironments.has(env.environmentId))
      ?.environmentId ??
    null;

  const { availableTargets, selectedTargets } = useSettingsEnvironmentFilter();
  const hasServerTargets = selectedTargets.length > 0;
  const hasMeituanIntegration = hasMeituanIntegrationForScope(selectedTargets);
  const botTarget =
    selectedTargets.find((target) => target.serverConfig.settings.botEnabled === true) ??
    selectedTargets[0] ??
    availableTargets[0];

  const pinnedShortcuts = useWorkbenchPinnedSettings();
  const availableShortcutEntries = WORKBENCH_PINNABLE_SETTINGS.filter((entry) => {
    if ("meituanOnly" in entry && entry.meituanOnly && !hasMeituanIntegration) return false;
    if ("botOnly" in entry && entry.botOnly && !botTarget) return false;
    return true;
  });
  const pinnedEntries = pinnedShortcuts.pinnedTargets
    .map((target) => getWorkbenchPinnableSetting(target))
    .filter((entry): entry is WorkbenchPinnableSetting => {
      if (!entry) return false;
      if ("meituanOnly" in entry && entry.meituanOnly && !hasMeituanIntegration) return false;
      if ("botOnly" in entry && entry.botOnly && !botTarget) return false;
      return true;
    });

  const resolveShortcutLabel = (entry: WorkbenchPinnableSetting): string => {
    if (entry.target === "SettingsBot" && botTarget) {
      return localizedBotName(botTarget.serverConfig.settings.botName, m);
    }
    return t(m(entry.label));
  };

  const resolveShortcutLeading = (entry: WorkbenchPinnableSetting): ReactNode => {
    return (
      <SymbolView
        name={entry.target === "SettingsBot" ? "cat" : entry.icon}
        size={19}
        tintColorClassName="accent-foreground"
        type="monochrome"
      />
    );
  };

  const installedSkillCount =
    skillsRegistry.definitions.length + skillsRegistry.localOnlySkills.length;
  const skillAttentionCount = skillsRegistry.conflictCount + skillsRegistry.failedCount;
  const skillBadgeTone: "warning" | "danger" | null =
    skillsRegistry.failedCount > 0 ? "danger" : skillsRegistry.conflictCount > 0 ? "warning" : null;

  const openSkills = () => {
    if (hasSkillSync) {
      navigation.navigate("Skills");
      return;
    }
    navigation.navigate("SettingsSkills", {
      mode: "legacy",
      ...(envFilter.selectedSingleEnvironmentId
        ? { environmentId: envFilter.selectedSingleEnvironmentId }
        : {}),
    });
  };

  const bottomPadding = Math.max(insets.bottom, workspace?.bottomClearance ?? 0, 16) + 16;

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt`Workbench`}
        titleContent={
          <View className="min-w-0 flex-1 flex-row items-center gap-2">
            <Text
              textRole="title"
              numberOfLines={1}
              className="shrink font-t3-semibold text-foreground"
            >
              {gt`Workbench`}
            </Text>
            <GlobalEnvironmentPill
              compact
              onManageEnvironments={() => navigation.navigate("SettingsEnvironments")}
            />
          </View>
        }
        hideBottomBorder
      />
      {headerOnly ? null : (
        <>
          <ScreenContent surface="screen">
            <ScreenScrollView
              className="flex-1 bg-screen"
              contentInsetAdjustmentBehavior="automatic"
              showsVerticalScrollIndicator={false}
              contentContainerClassName="gap-7 px-5 pt-4"
              contentContainerStyle={{ paddingBottom: bottomPadding }}
            >
              <View className="gap-1">
                <Text className="pb-1 text-xs font-t3-medium text-foreground-muted">
                  {gt`Daily tools`}
                </Text>
                <WorkbenchRow
                  icon="chart.bar.xaxis"
                  label={gt`Usage`}
                  subtitle={gt`Quotas · Tokens · Trends`}
                  onPress={() => navigation.navigate("SettingsUsage")}
                />
                <WorkbenchRow
                  icon="tag.layers"
                  label={gt`Skills`}
                  subtitle={gt`Cross-environment sync & discovery`}
                  trailing={
                    installedSkillCount > 0 ? gt`${{ count: installedSkillCount }} installed` : null
                  }
                  badgeCount={skillAttentionCount}
                  badgeTone={skillBadgeTone}
                  showTopDivider
                  onPress={openSkills}
                />
                <WorkbenchRow
                  icon="clock"
                  label={gt`Scheduled tasks`}
                  subtitle={gt`Recurring runs & history`}
                  showTopDivider
                  onPress={() => navigation.navigate("SettingsScheduledTasks")}
                />
                <WorkbenchRow
                  icon="archivebox"
                  label={gt`Archive`}
                  subtitle={gt`Archived threads`}
                  showTopDivider
                  onPress={() =>
                    navigation.navigate(
                      "SettingsArchive",
                      envFilter.selectedSingleEnvironmentId
                        ? { environmentId: envFilter.selectedSingleEnvironmentId }
                        : undefined,
                    )
                  }
                />
              </View>

              <View className="gap-1">
                <View className="flex-row items-center justify-between pb-1">
                  <Text className="text-xs font-t3-medium text-foreground-muted">
                    {gt`Quick actions`}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Customize quick actions`}
                    onPress={() => setShortcutPickerOpen(true)}
                    style={{ minWidth: 48, minHeight: 48 }}
                    className="-my-3 -mr-2 min-h-[48px] min-w-[48px] items-end justify-center rounded-lg px-2 active:bg-subtle"
                  >
                    <Text className="text-xs font-t3-medium text-foreground-muted">
                      {gt`Customize`}
                    </Text>
                  </Pressable>
                </View>
                <WorkbenchRow
                  icon="folder.badge.plus"
                  label={gt`Add project`}
                  disabled={addProjectEnvironmentId === null}
                  onPress={() => {
                    if (addProjectEnvironmentId === null) return;
                    navigation.dispatch(
                      StackActions.push("AddProject", { environmentId: addProjectEnvironmentId }),
                    );
                  }}
                />
                <WorkbenchRow
                  icon="keyboard"
                  label={gt`Command palette`}
                  showTopDivider
                  onPress={openCommandPalette}
                />
                {pinnedEntries.map((entry) => {
                  const label = resolveShortcutLabel(entry);
                  return (
                    <WorkbenchRow
                      key={entry.target}
                      leading={resolveShortcutLeading(entry)}
                      label={label}
                      disabled={entry.requiresServer && !hasServerTargets}
                      showTopDivider
                      unpinAction={{
                        accessibilityLabel: gt`Remove ${{ label }} from Quick actions`,
                        onPress: () => handleUnpinShortcut(entry.target, label),
                      }}
                      onPress={() => pushSettingsPage(navigation, entry.target)}
                    />
                  );
                })}
                {lastUnpinned !== null ? (
                  <View
                    accessibilityRole="alert"
                    className="mt-2 flex-row items-center justify-between gap-3 rounded-xl border border-border bg-subtle px-3.5 py-2.5"
                  >
                    <Text className="min-w-0 flex-1 text-xs text-foreground">
                      {gt`Removed “${{ label: lastUnpinned.label }}” from Quick actions`}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt`Undo`}
                      hitSlop={8}
                      onPress={handleUndoUnpin}
                      className="min-h-[36px] shrink-0 items-center justify-center rounded-lg px-2.5 active:opacity-70"
                    >
                      <Text className="text-xs font-t3-semibold text-primary-text">{gt`Undo`}</Text>
                    </Pressable>
                  </View>
                ) : null}
              </View>

              <View className="gap-1">
                <Text className="pb-1 text-xs font-t3-medium text-foreground-muted">
                  {gt({ context: "workbench section heading" })`System`}
                </Text>
                <WorkbenchRow
                  icon="gearshape"
                  label={gt`Settings`}
                  subtitle={gt`Environments · Appearance · Providers · Integrations`}
                  onPress={() => selectTab("settings")}
                />
              </View>
            </ScreenScrollView>
          </ScreenContent>

          <WorkbenchShortcutPickerSheet
            open={shortcutPickerOpen}
            onClose={() => setShortcutPickerOpen(false)}
            entries={availableShortcutEntries}
            resolveLabel={resolveShortcutLabel}
            resolveLeading={resolveShortcutLeading}
            isPinned={pinnedShortcuts.isPinned}
            onToggle={(target) => {
              clearUndoUnpin();
              pinnedShortcuts.togglePin(target);
            }}
          />
        </>
      )}
    </View>
  );
}
