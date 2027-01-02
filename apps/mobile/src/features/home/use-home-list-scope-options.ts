import { useAtomValue } from "@effect/atom-react";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import { formatProjectDisplayName } from "@t3tools/shared/projectPresentation";
import { useGT, useMessages } from "gt-react-native";
import { useMemo } from "react";

import { useProjectPresentation } from "../../lib/useProjectPresentation";
import { useProjects } from "../../state/entities";
import { filterVisibleEnvironments } from "../../state/global-environment-filter";
import { threadListEnvironmentsAtom } from "../../state/presentation";
import { environmentServerConfigsAtom } from "../../state/server";
import { steadyNavigationThreadShellsAtom } from "../../state/threads";
import { useLaunchingThreads } from "../../state/use-pending-new-tasks";
import { useQueuedThreadKeys } from "../../state/use-thread-outbox";
import {
  toggleMobileActionableFilter,
  useMobileActionableFilterActive,
  useMobileSidebarTriageEnabled,
} from "../../state/sidebarTriage";
import { isMobileBotThread } from "../bot/bot.logic";
import { useThreadListNow } from "../threads/use-thread-list-now";
import { useWorkspaceState } from "../../state/workspace";
import { useHomeListOptions } from "./home-list-options";
import { useAtomValueWhileVisible, useHomeRouteVisible } from "./home-route-visibility";
import { homeListFilterEnvironments, type HomeListSelection } from "./home-list-filter-menu";
import {
  buildHomeProjectScopes,
  countActionableThreads,
  createHomeProjectFilterMatcher,
  resolveHomeProjectFilterSelection,
  sortHomeProjectScopes,
} from "./homeThreadList";

/**
 * The home thread list's scope for a header that sits outside the list, such as the iOS workspace
 * root title. It reads the same options and derivations the list itself uses.
 */
export function useHomeListScopeOptions(): HomeListSelection {
  const gt = useGT();
  const m = useMessages();
  const { capitalizeProjectNames } = useProjectPresentation();
  const projects = useProjects();
  const visible = useHomeRouteVisible();
  const threads = useLaunchingThreads(
    useAtomValueWhileVisible(steadyNavigationThreadShellsAtom, visible),
  );
  const { environments: workspaceEnvironments } = useWorkspaceState();
  const machines = useAtomValue(
    threadListEnvironmentsAtom,
    (state) => state.machineByEnvironmentId,
  );
  const environments = homeListFilterEnvironments(workspaceEnvironments, machines);
  const availableEnvironmentIds = useMemo(
    () => new Set(environments.map((environment) => environment.environmentId)),
    [environments],
  );
  const { options, excludedEnvironmentIds, setSelectedEnvironmentId, setSelectedProjectKeys } =
    useHomeListOptions(availableEnvironmentIds);
  const visibleProjects = useMemo(
    () => filterVisibleEnvironments(projects, excludedEnvironmentIds),
    [excludedEnvironmentIds, projects],
  );
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const nonBotThreads = useMemo(
    () => threads.filter((thread) => !isMobileBotThread(thread, serverConfigs)),
    [serverConfigs, threads],
  );
  const visibleThreads = useMemo(
    () => filterVisibleEnvironments(nonBotThreads, excludedEnvironmentIds),
    [excludedEnvironmentIds, nonBotThreads],
  );
  const projectScopes = useMemo(
    () =>
      buildHomeProjectScopes(
        {
          projects: visibleProjects,
          environmentId: options.selectedEnvironmentId,
          projectGroupingMode: options.projectGroupingMode,
        },
        m,
      ),
    [m, options.projectGroupingMode, options.selectedEnvironmentId, visibleProjects],
  );
  const projectFilterOptions = useMemo(
    () =>
      pickableProjectGroups(
        sortHomeProjectScopes({
          scopes: projectScopes,
          threads: visibleThreads,
          pendingTasks: [],
          projectSortOrder: "updated_at",
          allProjects: visibleProjects,
        }),
      ).map((scope) => ({
        key: scope.key,
        label: scope.representative.isScratch
          ? gt`No project`
          : formatProjectDisplayName(scope.title, capitalizeProjectNames),
      })),
    [capitalizeProjectNames, gt, projectScopes, visibleProjects, visibleThreads],
  );
  const resolvedSelection = resolveHomeProjectFilterSelection(
    projectScopes,
    visibleProjects,
    options,
  );
  const triageEnabled = useMobileSidebarTriageEnabled();
  const actionableFilterActive = useMobileActionableFilterActive();
  const actionableOnly = triageEnabled && actionableFilterActive;
  const now = useThreadListNow(visibleThreads);
  const matchesProjectScope = useMemo(
    () => createHomeProjectFilterMatcher(resolvedSelection.selectedProjectScopes, visibleProjects),
    [resolvedSelection.selectedProjectScopes, visibleProjects],
  );
  const queuedThreadKeys = useQueuedThreadKeys();
  const actionableCounts = useMemo(
    () =>
      triageEnabled
        ? countActionableThreads({
            threads: visibleThreads,
            environmentId: options.selectedEnvironmentId,
            matchesProjectScope,
            now,
            queuedThreadKeys,
          })
        : { count: 0, hasPendingAttention: false },
    [
      matchesProjectScope,
      now,
      options.selectedEnvironmentId,
      queuedThreadKeys,
      triageEnabled,
      visibleThreads,
    ],
  );

  return {
    environments,
    projects: projectFilterOptions,
    selectedEnvironmentId: options.selectedEnvironmentId,
    selectedProjectKeys: resolvedSelection.selectedProjectScopes.map((scope) => scope.key),
    onEnvironmentChange: setSelectedEnvironmentId,
    onProjectsChange: setSelectedProjectKeys,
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
  };
}
