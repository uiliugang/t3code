import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { formatProjectDisplayName } from "@t3tools/shared/projectPresentation";
import { Atom } from "effect/reactivity";
import { useProjectPresentation } from "../../lib/useProjectPresentation";
import { uuidv4 } from "../../lib/uuid";
import { ThreadUndoNotice } from "./ThreadUndoNotice";
import { use } from "react";
import { NativePrimaryColumnContext } from "../../native/v5-workspace-context";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useMemo, useState } from "react";
import { Keyboard, Platform } from "react-native";
import { msg, useGT, useMessages } from "gt-react-native";

import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import * as Dialog from "../../components/ui/Dialog";
import { useThreadSearchHistory } from "./useThreadSearchHistory";

import { useUiTranslation } from "../../lib/useUiTranslation";
import { useProjects } from "../../state/entities";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { steadyNavigationThreadShellsAtom } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useLaunchingThreads, usePendingNewTasks } from "../../state/use-pending-new-tasks";
import { useWorkspaceState } from "../../state/workspace";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import { AndroidHomeFabLayout } from "./AndroidHomeFab";
import { HomeScreen } from "./HomeScreen";
import { useHomeListOptions } from "./home-list-options";
import {
  runWhenHomeCovered,
  useAtomValueWhileVisible,
  useHomeRouteVisible,
} from "./home-route-visibility";
import {
  buildHomeProjectScopes,
  resolveHomeProjectFilterSelection,
  sortHomeProjectScopes,
} from "./homeThreadList";
import { usePendingTaskListActions } from "./usePendingTaskListActions";
import { useThreadListActions } from "./useThreadListActions";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../layout/workspace/WorkspaceTabsContext";
import { openSettings } from "../settings/settings-navigation";
import { useSelectWorkspaceTab } from "../layout/workspace/useSelectWorkspaceTab";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { WorkspaceListEmptyDetail } from "../layout/workspace/WorkspaceListEmptyDetail";
import { WorkspaceListHeader } from "../layout/workspace/WorkspaceListHeader";
import { useRetryEnvironment } from "../connection/useRetryEnvironment";
import { useOpenCommandPalette } from "../keyboard/HardwareKeyboardCommandProvider";
import { homeAddProjectTarget, homeListFilterEnvironments } from "./home-list-filter-menu";
import {
  filterMobileNonFirstMateProjects,
  isMobileFirstMateThread,
  summarizeMobileFirstMateStatus,
  type HomeFirstMateEntry,
} from "./HomeFirstMateBanner";

const FIRST_MATE_UNAVAILABLE_PERMISSION_ATOM = Atom.make(false);

export function HomeRouteScreen() {
  const { capitalizeProjectNames } = useProjectPresentation();
  const gt = useGT();
  const m = useMessages();
  const t = useUiTranslation();
  const nativePrimaryColumn = use(NativePrimaryColumnContext);
  const { layout, setPrimarySidebarSearchQuery, startNewTask } = useAdaptiveWorkspaceLayout();
  const { primarySidebarSearchQuery } = useWorkspacePaneState();
  const selectDetail = useSelectWorkspaceDetail();
  const projects = useProjects();
  // Stop rebuilding the streaming thread list while Thread covers Home.
  const visible = useHomeRouteVisible();
  const threads = useLaunchingThreads(
    useAtomValueWhileVisible(steadyNavigationThreadShellsAtom, visible),
  );
  const { environments: workspaceEnvironments, state: catalogState } = useWorkspaceState();
  const { savedConnectionsById } = useSavedRemoteConnections();
  const navigation = useNavigation();
  const openCommandPalette = useOpenCommandPalette();
  const selectTab = useSelectWorkspaceTab();
  const workspace = useWorkspaceTabControls();
  const threadsTab = useWorkspaceTabsSelector((state) => state.tabs.threads);
  const [localSearchQuery, setLocalSearchQuery] = useState("");
  const [noticeClearance, setNoticeClearance] = useState(0);
  const searchQuery =
    Platform.OS === "android" ? primarySidebarSearchQuery : (threadsTab?.query ?? localSearchQuery);
  const setSearchQuery = (query: string) => {
    if (Platform.OS === "android") setPrimarySidebarSearchQuery(query);
    else if (workspace) workspace.dispatch({ type: "query", query, tab: "threads" });
    else setLocalSearchQuery(query);
  };
  const { remember: rememberQuery } = useThreadSearchHistory(setSearchQuery);
  // Split layouts keep the query; only the stacked layout opens the thread over the list.
  // Android's search field keeps its own open state, which a cleared query would leave open.
  const clearsSearchOnOpen = Platform.OS !== "android" && !layout.usesSplitView;
  const selectThreadRoute = (params: ReactNavigation.RootParamList["Thread"]) => {
    rememberQuery(searchQuery);
    if (searchQuery !== "" && clearsSearchOnOpen && workspace)
      runWhenHomeCovered(() => workspace.cancelSearch("threads"));
    selectDetail({ name: "Thread", params });
  };
  const handleSelectThread = (thread: EnvironmentThreadShell) =>
    selectThreadRoute({ environmentId: String(thread.environmentId), threadId: String(thread.id) });
  const handleNewThreadOnBranch = (thread: EnvironmentThreadShell) => {
    selectThreadRoute({
      draft: {
        requestId: uuidv4(),
        environmentId: String(thread.environmentId),
        projectId: String(thread.projectId),
        branch: thread.branch,
        worktreePath: thread.worktreePath,
      },
    });
  };

  const {
    archiveThread,
    confirmDeleteThread,
    settleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    unpinThread,
    setThreadAutoSettle,
    moveThread,
    renameThread,
    regenerateThreadTitle,
    unsettleThread,
  } = useThreadListActions();
  const pendingTasks = usePendingNewTasks();
  const { openPendingTask, confirmDeletePendingTask } =
    usePendingTaskListActions(selectThreadRoute);
  const environments = useMemo(
    () => homeListFilterEnvironments(workspaceEnvironments),
    [workspaceEnvironments],
  );
  const retryEnvironment = useRetryEnvironment();
  // The list streams from connected environments, so pulling refreshes the connections that
  // dropped instead of fetching rows again.
  const refreshThreads = async () => {
    await Promise.all(
      environments
        .filter((environment) => environment.connectionState !== "connected")
        .map((environment) => retryEnvironment(environment.environmentId)),
    );
  };
  const availableEnvironmentIds = useMemo(
    () => new Set(environments.map((environment) => environment.environmentId)),
    [environments],
  );
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const ensureFirstMate = useAtomCommand(serverEnvironment.ensureFirstMate, {
    reportFailure: false,
  });
  const [openingFirstMate, setOpeningFirstMate] = useState(false);
  const {
    options: listOptions,
    setSelectedEnvironmentId,
    setSelectedProjectKeys,
  } = useHomeListOptions(availableEnvironmentIds);
  const selectedEnvironmentId = listOptions.selectedEnvironmentId;
  const firstMateTarget = (() => {
    const candidates =
      selectedEnvironmentId === null
        ? environments
        : environments.filter((environment) => environment.environmentId === selectedEnvironmentId);
    for (const environment of candidates) {
      if (environment.connectionState !== "connected") continue;
      const settings = serverConfigs.get(environment.environmentId)?.settings;
      if (settings?.firstMateEnabled === true) {
        return { environmentId: environment.environmentId, settings };
      }
    }
    return null;
  })();
  const canEnsureFirstMate = useAtomValue(
    firstMateTarget === null
      ? FIRST_MATE_UNAVAILABLE_PERMISSION_ATOM
      : serverEnvironment.ensureFirstMate.permissionAtom(firstMateTarget.environmentId),
  );
  const visibleThreads = threads.filter(
    (thread) => !isMobileFirstMateThread(thread, serverConfigs),
  );
  const visibleProjects = useMemo(
    () => filterMobileNonFirstMateProjects(projects, threads, serverConfigs),
    [projects, serverConfigs, threads],
  );
  const firstMateStatus =
    firstMateTarget === null
      ? null
      : summarizeMobileFirstMateStatus({
          environmentId: firstMateTarget.environmentId,
          settings: firstMateTarget.settings,
          threads,
        });
  const handleOpenFirstMate = () => {
    if (firstMateTarget === null || !canEnsureFirstMate || openingFirstMate) return;
    const loadedThread = firstMateStatus?.firstMateThread ?? null;
    if (
      loadedThread !== null &&
      loadedThread.archivedAt === null &&
      loadedThread.settledOverride !== "settled"
    ) {
      selectThreadRoute({
        environmentId: String(firstMateTarget.environmentId),
        threadId: String(loadedThread.id),
      });
      return;
    }
    setOpeningFirstMate(true);
    void ensureFirstMate({
      environmentId: firstMateTarget.environmentId,
      input: {},
    }).then((result) => {
      setOpeningFirstMate(false);
      if (result._tag === "Success") {
        selectThreadRoute({
          environmentId: String(firstMateTarget.environmentId),
          threadId: String(result.value.threadId),
        });
        return;
      }
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        Dialog.alert(
          m(msg("Could not open First Mate")),
          errorDisplayMessage(error, m) ?? m(msg("An error occurred.")),
        );
      }
    });
  };
  const firstMateEntry: HomeFirstMateEntry | null =
    firstMateTarget !== null && firstMateStatus !== null
      ? {
          environmentId: firstMateTarget.environmentId,
          threadId: firstMateTarget.settings.firstMateThreadId,
          status: firstMateStatus,
          disabled: !canEnsureFirstMate || openingFirstMate,
          opening: openingFirstMate,
          onPress: handleOpenFirstMate,
        }
      : null;
  const projectScopes = useMemo(
    () =>
      buildHomeProjectScopes(
        {
          projects: visibleProjects,
          environmentId: selectedEnvironmentId,
          projectGroupingMode: listOptions.projectGroupingMode,
        },
        m,
      ),
    [listOptions.projectGroupingMode, visibleProjects, selectedEnvironmentId, m],
  );
  const projectFilterOptions = useMemo(
    () =>
      pickableProjectGroups(
        sortHomeProjectScopes({
          scopes: projectScopes,
          threads: visibleThreads,
          pendingTasks: [],
          projectSortOrder: "updated_at",
        }),
      ).map((scope) => ({
        key: scope.key,
        label: scope.representative.isScratch
          ? gt`No project`
          : formatProjectDisplayName(scope.title, capitalizeProjectNames),
      })),
    [capitalizeProjectNames, gt, projectScopes, visibleThreads],
  );
  const { selectedProjectKeys, projectGroupingMode } = listOptions;
  const { selectedProjectScopes, hiddenProjectKeys } = useMemo(
    () =>
      resolveHomeProjectFilterSelection(projectScopes, visibleProjects, {
        selectedProjectKeys,
        projectGroupingMode,
      }),
    [projectScopes, visibleProjects, selectedProjectKeys, projectGroupingMode],
  );
  const permittedProjectEnvironments = useEnvironmentsWithScope(
    environments,
    AuthOrchestrationOperateScope,
  );
  const addProjectEnvironmentId = homeAddProjectTarget(
    environments,
    permittedProjectEnvironments,
    selectedEnvironmentId,
  );

  if (layout.usesSplitView && !nativePrimaryColumn) {
    return (
      <WorkspaceListEmptyDetail
        hasConnections={catalogState.hasConnections}
        onAddConnection={() => openSettings(navigation, "SettingsEnvironmentNew")}
        onStartNewTask={startNewTask}
      />
    );
  }

  return (
    <AndroidHomeFabLayout onStartNewTask={startNewTask}>
      <>
        <WorkspaceListHeader
          accessibilityLabel={gt`${{ appName: "T3 Code" }}, Threads`}
          onOpenEnvironments={() => {
            if (Platform.OS === "android") Keyboard.dismiss();
            openSettings(navigation, "SettingsEnvironments");
          }}
          onOpenSettings={Platform.OS === "android" ? () => selectTab("settings") : undefined}
          homeActions={
            Platform.OS === "android"
              ? [
                  {
                    id: "command-palette",
                    title: t("Command palette"),
                    icon: "keyboard",
                    onPress: openCommandPalette,
                  },
                  {
                    id: "add-project",
                    title: t("Add project"),
                    icon: "folder.badge.plus",
                    disabled: addProjectEnvironmentId === null,
                    onPress: () => {
                      if (addProjectEnvironmentId === null) return;
                      Keyboard.dismiss();
                      navigation.dispatch(
                        StackActions.push("AddProject", { environmentId: addProjectEnvironmentId }),
                      );
                    },
                  },
                  {
                    id: "archive",
                    title: t("Archive"),
                    icon: "archivebox",
                    onPress: () => {
                      Keyboard.dismiss();
                      navigation.dispatch(
                        StackActions.push(
                          "SettingsArchive",
                          selectedEnvironmentId
                            ? { environmentId: selectedEnvironmentId }
                            : undefined,
                        ),
                      );
                    },
                  },
                ]
              : undefined
          }
          search={{
            value: searchQuery,
            onChangeText: setSearchQuery,
            placeholder: gt({ context: "search field placeholder" })`Search`,
            accessibilityLabel: gt`Search threads`,
          }}
          selection={{
            environments,
            projects: projectFilterOptions,
            selectedEnvironmentId,
            selectedProjectKeys: selectedProjectScopes.map((scope) => scope.key),
            hiddenProjectKeys,
            onEnvironmentChange: setSelectedEnvironmentId,
            onProjectsChange: setSelectedProjectKeys,
          }}
        />

        <HomeScreen
          catalogState={catalogState}
          environments={environments}
          onAddConnection={() => openSettings(navigation, "SettingsEnvironmentNew")}
          onArchiveThread={archiveThread}
          onDeleteThread={confirmDeleteThread}
          onSettleThread={settleThread}
          onSnoozeThread={snoozeThread}
          onUnsnoozeThread={unsnoozeThread}
          onUnsettleThread={unsettleThread}
          onPinThread={pinThread}
          onUnpinThread={unpinThread}
          onSetThreadAutoSettle={setThreadAutoSettle}
          onMoveThread={moveThread}
          onRenameThread={renameThread}
          onRegenerateThreadTitle={regenerateThreadTitle}
          onOpenSettings={() => selectTab("settings")}
          onSearchQueryChange={setSearchQuery}
          onSelectThread={handleSelectThread}
          onSelectPendingTask={openPendingTask}
          onDeletePendingTask={confirmDeletePendingTask}
          onNewThreadOnBranch={handleNewThreadOnBranch}
          onRefresh={refreshThreads}
          onNewThreadInProject={(project) => {
            selectThreadRoute({
              draft: {
                requestId: uuidv4(),
                environmentId: String(project.environmentId),
                projectId: String(project.id),
                title: project.title,
              },
            });
          }}
          onStartNewTask={startNewTask}
          pendingTasks={pendingTasks}
          projectGroupingMode={listOptions.projectGroupingMode}
          projects={visibleProjects}
          projectSortOrder={listOptions.projectSortOrder}
          savedConnectionsById={savedConnectionsById}
          searchQuery={searchQuery}
          selectedEnvironmentId={selectedEnvironmentId}
          selectedProjectScopes={selectedProjectScopes}
          threads={visibleThreads}
          firstMate={firstMateEntry}
          visible={visible}
          noticeClearance={noticeClearance}
        />
        <ThreadUndoNotice
          visible={visible}
          onOpenThread={selectThreadRoute}
          onClearanceChange={setNoticeClearance}
        />
      </>
    </AndroidHomeFabLayout>
  );
}
