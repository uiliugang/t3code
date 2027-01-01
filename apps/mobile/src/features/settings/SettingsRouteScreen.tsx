import { localizedBotName } from "../bot/bot.logic";
import { hasMeituanIntegrationForScope } from "@t3tools/client-runtime/meituanSettings";
import type { SettingsPageTarget } from "./components/settings-page-targets";
import { overflowNavigationTabs } from "../layout/workspace/navigation-tab-order";
import {
  NAVIGATION_TAB_ICONS,
  WORKSPACE_TAB_LABELS,
  useNavigationTabOrder,
  useHiddenNavigationTabs,
} from "../layout/workspace/navigation-tabs";
import { BotPetIcon } from "../bot/BotPetIcon";
import {
  resolveEffectiveBotPetStyle,
  useActiveBotName,
  useActiveBotPetStyle,
  useBotPetStyleOverride,
  useBotPetStyleOverridesByEnv,
} from "../../state/bot";
import { currentWorkspaceSelections } from "../layout/workspace/workspace-selection-store";
import { rememberedSettingsPage } from "../layout/workspace/workspace-tab-navigation";
import { useSelectWorkspaceTab } from "../layout/workspace/useSelectWorkspaceTab";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../layout/workspace/WorkspaceTabsContext";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { EmptyState } from "../../components/ui/EmptyState";
import { useAuth, useUser } from "@clerk/expo";
import * as Haptics from "expo-haptics";
import { useNavigationState } from "@react-navigation/native";
import { use, type ComponentProps } from "react";
import { Platform, View } from "react-native";
import { useNativeColumnLayoutMetrics } from "../../native/native-layout-metrics";
import { deriveProjectGroupLabel } from "@t3tools/client-runtime/state/project-grouping";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { personalRelaySession } from "../cloud/mobileRelay";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { useAdaptiveWorkspaceLayout } from "../layout/adaptive-workspace-context";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import {
  isWorkbenchPinnableSetting,
  useWorkbenchPinnedSettings,
} from "../../state/workbench-shortcuts";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection, SettingsSidebarContext } from "./components/SettingsSection";
import { SettingsScreen } from "./components/SettingsScreen";

import { useSettingsListScope } from "./components/useSettingsListScope";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { filterSettingsSections } from "./settings-search";
import { usePaneRole } from "../../components/ui/Pane";
import { useGT, useMessages } from "gt-react-native";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { useAppearancePreferences } from "./appearance/AppearancePreferencesProvider";
import { openAccount } from "../layout/account-presentation";

export function SettingsRouteScreen() {
  const list = useSettingsListPlacement();
  return <SettingsListScreen sidebar={list.sidebar} selected={list.selected} />;
}

/** The Settings list inside a workspace shell that draws its bar, title and search itself. */
export function WorkspaceSettingsList() {
  const list = useSettingsListPlacement();
  return (
    <SettingsSidebarContext value={list.sidebar ? { selected: list.selected } : null}>
      <View className="flex-1 bg-screen">
        <SettingsListContent />
      </View>
    </SettingsSidebarContext>
  );
}

function useSettingsListPlacement() {
  const sidebar = usePaneRole() === "sidebar";
  // The page open beside the list: the route right above the Settings tab's route. While
  // another tab is open this list stays mounted, hidden, and must keep showing the page Settings
  // reopens on; otherwise returning shows it unselected for a frame before the page arrives.
  const selected = useNavigationState((state) => {
    const list = state.routes.findIndex((route) => route.name === "Settings");
    return list < 0
      ? rememberedSettingsPage(currentWorkspaceSelections())
      : (state.routes[list + 1]?.name ?? null);
  });
  return { sidebar, selected };
}

function SettingsListContent() {
  return !personalRelaySession() && hasCloudPublicConfig() ? (
    <ConfiguredSettingsRouteScreen />
  ) : (
    <LocalSettingsRouteScreen />
  );
}

export function SettingsListScreen(props: {
  readonly sidebar: boolean;
  readonly selected: string | null;
}) {
  const gt = useGT();
  const workspace = useWorkspaceTabControls();
  const settingsQuery = useWorkspaceTabsSelector((state) => state.tabs.settings.query);
  const { searchTrailing, ...scope } = useSettingsListScope();
  return (
    <SettingsSidebarContext value={props.sidebar ? { selected: props.selected } : null}>
      <View className="flex-1 bg-screen">
        <SettingsScreen
          title={gt`Settings`}
          workspaceRoot={props.sidebar}
          {...scope}
          search={
            workspace
              ? {
                  value: settingsQuery ?? "",
                  onChangeText: (query) =>
                    workspace.dispatch({ type: "query", tab: "settings", query }),
                  placeholder: gt`Search settings`,
                  trailing: searchTrailing,
                }
              : undefined
          }
        >
          <SettingsListContent />
        </SettingsScreen>
      </View>
    </SettingsSidebarContext>
  );
}

type SettingsListRow = ComponentProps<typeof SettingsRow> & { readonly id: string };

interface SettingsListSection {
  readonly title?: string;
  readonly rows: readonly SettingsListRow[];
}

function ConfiguredSettingsRouteScreen() {
  const gt = useGT();
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const { user } = useUser();
  const { savedConnectionsById } = useSavedRemoteConnections();
  const accountLabel = !isLoaded
    ? gt`Checking`
    : !isSignedIn
      ? gt`Sign in`
      : (user?.primaryEmailAddress?.emailAddress ?? gt`Signed in`);

  return (
    <SettingsList
      connections={[
        {
          id: "account",
          icon: "person.crop.circle",
          label: gt`T3 Account`,
          value: accountLabel,
          onPress: openAccount,
        },
        environmentsRow(gt`Environments`, Object.keys(savedConnectionsById).length),
      ]}
    />
  );
}

function LocalSettingsRouteScreen() {
  const gt = useGT();
  const { savedConnectionsById } = useSavedRemoteConnections();
  return (
    <SettingsList
      connections={[
        {
          id: "account",
          icon: "person.crop.circle",
          label: gt`Personal relay`,
          value: personalRelaySession()?.relayUrl ?? gt`Sign in`,
          onPress: openAccount,
        },
        environmentsRow(gt`Environments`, Object.keys(savedConnectionsById).length),
      ]}
    />
  );
}

function environmentsRow(label: string, count: number): SettingsListRow {
  return {
    id: "SettingsEnvironments",
    icon: "desktopcomputer",
    label,
    value: `${count}`,
    valuePosition: "trailing",
    target: "SettingsEnvironments",
  };
}

function SettingsList(props: { readonly connections: readonly SettingsListRow[] }) {
  const gt = useGT();
  const t = useUiTranslation();
  const m = useMessages();
  // UIKit's scroll-edge material takes the scroll view's own color; like the chat list, match
  // the sidebar's surface so the bar doesn't darken over content at rest.
  // Grouped cards only lift off the screen surface; the drawer is as dark as they are.
  const listSurface = use(SettingsSidebarContext) ? "bg-drawer" : "bg-screen";
  const insets = useSafeAreaInsets();
  // UIKit insets the scroll view by its column's safe area, which this context can report as 0.
  const bottomSafeArea = useNativeColumnLayoutMetrics()?.safeArea.bottom ?? insets.bottom;
  const workspace = useWorkspaceTabControls();
  const query = useWorkspaceTabsSelector((state) => state.tabs.settings.query) ?? "";
  const pinnedShortcuts = useWorkbenchPinnedSettings();
  const overflowRows = useOverflowRows();
  const indexSections = useSettingsIndexSections();
  const sections = filterSettingsSections(
    [
      { rows: overflowRows },
      {
        title: gt`Environments & security`,
        rows: [
          ...props.connections,
          {
            id: "SettingsAccess",
            icon: "checkmark.shield",
            label: gt`Remote & access`,
            target: "SettingsAccess",
          },
        ] satisfies readonly SettingsListRow[],
      },
      ...indexSections,
    ],
    query,
    t,
    m,
  );

  return (
    <View collapsable={false} className="flex-1">
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className={`flex-1 ${listSurface}`}
        contentContainerClassName={
          Platform.OS === "android" ? "gap-6 px-3 pt-4" : "gap-4 px-5 pt-4"
        }
        contentContainerStyle={{
          // The workspace's clearance keeps the last row above its search field and keyboard.
          paddingBottom:
            Platform.OS === "ios"
              ? Math.max(Math.max(bottomSafeArea, 18) + 18, workspace?.bottomClearance ?? 0) -
                bottomSafeArea
              : Math.max(Math.max(insets.bottom, 18) + 18, workspace?.bottomClearance ?? 0),
        }}
      >
        {sections.length ? (
          sections.map((section, index) => (
            <SettingsSection
              key={section.title ?? `untitled-${index}`}
              title={section.title}
              plain={Platform.OS === "android"}
            >
              {section.rows.map(({ id, ...row }) => {
                const pinnableTarget = isWorkbenchPinnableSetting(row.target) ? row.target : null;
                const pinned = pinnableTarget !== null && pinnedShortcuts.isPinned(pinnableTarget);
                return (
                  <SettingsRow
                    key={id}
                    {...row}
                    plain={Platform.OS === "android"}
                    workbenchPin={
                      pinnableTarget !== null
                        ? {
                            pinned,
                            accessibilityLabel: pinned
                              ? gt`Remove ${{ label: t(row.label) }} from Workbench quick actions`
                              : gt`Add ${{ label: t(row.label) }} to Workbench quick actions`,
                            onToggle: () => {
                              void Haptics.selectionAsync();
                              pinnedShortcuts.togglePin(pinnableTarget);
                            },
                          }
                        : undefined
                    }
                  />
                );
              })}
            </SettingsSection>
          ))
        ) : (
          <EmptyState
            variant="plain"
            icon="magnifyingglass"
            title={gt`No results`}
            detail={gt`No settings match “${{ query: query.trim() }}”.`}
          />
        )}
      </ScrollView>
    </View>
  );
}

function useSettingsIndexSections(): SettingsListSection[] {
  const gt = useGT();
  const m = useMessages();
  const t = useUiTranslation();
  const { themeVariables } = useAppearancePreferences();
  const { availableTargets, selectedTargets, projectGroups, selectedProjectKey } =
    useSettingsEnvironmentFilter();
  const petStyleOverride = useBotPetStyleOverride();
  const petStyleOverridesByEnv = useBotPetStyleOverridesByEnv();
  const noServerTargets = selectedTargets.length === 0;
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const scopedProjectMembers =
    selectedProject?.members
      .map((member) => member.project)
      .filter((project) =>
        selectedTargets.some((target) => target.environmentId === project.environmentId),
      ) ?? [];
  const projectLabel =
    selectedProject && scopedProjectMembers.length > 0
      ? deriveProjectGroupLabel({
          groupKey: selectedProject.key,
          representative: scopedProjectMembers[0]!,
          members: scopedProjectMembers,
        })
      : (selectedProject?.label ?? gt`Unavailable project`);
  const page = (
    target: SettingsPageTarget,
    icon: SettingsListRow["icon"],
    label: string,
    extra?: Pick<SettingsListRow, "disabled" | "value">,
  ): SettingsListRow => ({ id: target, icon, label, target, ...extra });
  const serverPage = (target: SettingsPageTarget, icon: SettingsListRow["icon"], label: string) =>
    page(target, icon, label, { disabled: noServerTargets });
  const hasMeituanIntegration = hasMeituanIntegrationForScope(selectedTargets);
  const botTarget =
    selectedTargets.find((target) => target.serverConfig.settings.botEnabled === true) ??
    selectedTargets[0] ??
    availableTargets[0];
  // Mirrors Desktop Settings groups, with Environments & security pinned at top for mobile.
  return [
    {
      title: gt`Preferences`,
      rows: [
        page("SettingsOrganization", "gearshape", gt`General`),
        page("SettingsAppearance", "paintbrush", gt`Appearance & layout`),
        page("SettingsKeyboard", "keyboard", gt`Keyboard`),
        page("SettingsVoice", "mic", gt`Voice`),
      ],
    },
    {
      title: gt`Agents & chat`,
      rows: [
        page("SettingsThreads", "bubble.left.and.bubble.right", gt`Conversations`),
        ...(botTarget
          ? [
              {
                id: "SettingsBot",
                leading: (
                  <BotPetIcon
                    petStyle={resolveEffectiveBotPetStyle(
                      petStyleOverride,
                      botTarget.serverConfig.settings.botPetStyle,
                      petStyleOverridesByEnv,
                      botTarget.environmentId,
                    )}
                    size={20}
                    color={themeVariables["--color-icon"]}
                  />
                ),
                label: localizedBotName(botTarget.serverConfig.settings.botName, m),
                target: "SettingsBot",
                disabled: noServerTargets,
                ...(botTarget.serverConfig.settings.botEnabled === true ? {} : { value: gt`Off` }),
              } satisfies SettingsListRow,
            ]
          : []),
        serverPage("SettingsProviderAccounts", "person.crop.circle", gt`Providers`),
      ],
    },
    {
      title: gt`Code`,
      rows: [
        page(
          "SettingsProjectOverview",
          "folder",
          gt`Projects & repositories`,
          selectedProjectKey !== null ? { value: projectLabel } : undefined,
        ),
        serverPage("SettingsWorktrees", "square.on.square", gt`Worktrees`),
        page("SettingsDiffs", "file.diff", gt`Diffs`),
      ],
    },
    {
      title: gt`Integrations & tools`,
      rows: [
        serverPage("SettingsTools", "wrench.and.screwdriver", gt`MCP servers`),
        serverPage(
          "SettingsEnvironmentSourceControl",
          "arrow.triangle.branch",
          gt`Platforms & issues`,
        ),
        ...(hasMeituanIntegration
          ? [page("SettingsMeituan", "cube", t("Meituan integration"))]
          : []),
      ],
    },
    {
      title: gt({ context: "settings section heading" })`System`,
      rows: [
        page("SettingsEnvironmentMaintenance", "arrow.clockwise", gt`Storage & maintenance`),
        page("SettingsAbout", "info.circle", gt`About`),
      ],
    },
  ];
}

function useOverflowRows(): SettingsListRow[] {
  const m = useMessages();
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  const botName = useActiveBotName();
  const botPetStyle = useActiveBotPetStyle();
  const { layout } = useAdaptiveWorkspaceLayout();
  const { themeVariables } = useAppearancePreferences();
  // Both Material and One UI Android navigation bars (and the split-view rail) hold all five primary tabs.
  const capacity = Platform.OS === "android" ? 5 : 4;
  const tabs =
    Platform.OS === "android" && layout.usesSplitView
      ? []
      : overflowNavigationTabs(order, hidden, capacity);
  const selectTab = useSelectWorkspaceTab();
  return tabs.map((tab) => ({
    id: tab,
    ...(tab === "bot"
      ? {
          leading: (
            <BotPetIcon petStyle={botPetStyle} size={20} color={themeVariables["--color-icon"]} />
          ),
        }
      : { icon: NAVIGATION_TAB_ICONS[tab] }),
    label: tab === "bot" ? botName : m(WORKSPACE_TAB_LABELS[tab]),
    onPress: () => selectTab(tab),
  }));
}
