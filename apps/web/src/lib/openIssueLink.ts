import type {
  EnvironmentId,
  IssueTrackerConnectionList,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { resolveIssueLinkTarget } from "@t3tools/client-runtime/issue-links";
import { useNavigate, useRouter } from "@tanstack/react-router";
import type { MouseEvent } from "react";

import { readIssueListPreferences } from "../components/issue/issueListPreferences";
import {
  patchRequirementsSearch,
  requirementSelection,
  requirementsSearchFromIssuesSearch,
  type RequirementSearchPatch,
} from "../components/requirements/requirementPanelSearch";
import {
  ISSUES_PANEL_REF,
  PULL_REQUESTS_PANEL_REF,
  REQUIREMENTS_PANEL_REF,
  selectActiveRightPanelSurface,
  useRightPanelStore,
} from "../rightPanelStore";
import { useProjects, useServerConfigs } from "../state/entities";
import { resolveRequirementsDestinationNow } from "./requirementsRoute";

/**
 * Opens an issue link beside the thread, and says whether it did. Anything else — a host no
 * project here is on, a link that merely looks like one — is left alone for the caller to handle
 * as the ordinary link it is. Mirrors `useOpenChangeRequestLink`: a reader following a link the
 * agent wrote is reading the thread, and should still be reading it afterwards.
 */
export function useOpenIssueLink(
  threadRef?: ScopedThreadRef,
  panelRef?: ScopedThreadRef,
): (
  event: Pick<
    MouseEvent<HTMLElement>,
    "preventDefault" | "stopPropagation" | "metaKey" | "ctrlKey"
  > &
    Partial<Pick<MouseEvent<HTMLElement>, "shiftKey" | "altKey">>,
  targetUrl: string,
  targetEnvironmentId?: EnvironmentId,
  trackers?: IssueTrackerConnectionList,
) => boolean {
  const allProjects = useProjects();
  const serverConfigs = useServerConfigs();
  const navigate = useNavigate();
  const router = useRouter();
  // Preserve the list's current filters when the link opens another tab on the same board.
  const currentRequirementsPatch = () => {
    const { pathname, search } = router.state.location;
    return (
      pathname === "/requirements" || pathname === "/bot" ? search : {}
    ) as RequirementSearchPatch;
  };
  return (event, targetUrl, targetEnvironmentId, trackers) => {
    // Shift and Alt keep their browser meaning (new window, download), as on commit links.
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
    const resolvedPanelRef = panelRef ?? threadRef;
    // A list page's panel ref is a placeholder, not an environment; the link names its own.
    const environmentId = threadRef?.environmentId ?? targetEnvironmentId;
    if (resolvedPanelRef === undefined || environmentId === undefined) return false;
    const config = serverConfigs.get(environmentId);
    if (config?.environment.capabilities.issues !== true) return false;
    const target = resolveIssueLinkTarget({
      url: targetUrl,
      projects: allProjects.filter((project) => project.environmentId === environmentId),
      trackers,
      issueProjectSources: config.settings?.issueProjectSources,
      githubIssueSourcePorts: config.environment.capabilities.githubIssueSourcePorts,
    });
    if (target === null) return false;
    event.preventDefault();
    event.stopPropagation();
    const surface = {
      projectId: target.ref.projectId,
      tracker: target.ref.tracker,
      ...(target.ref.host === undefined ? {} : { host: target.ref.host }),
      scope: target.ref.scope,
      key: target.ref.key,
      url: targetUrl,
    };
    // List panels share the unified requirements panel, so an issue link becomes a peer tab
    // without leaving the workflow or tracker list the reader is currently using.
    if (resolvedPanelRef === REQUIREMENTS_PANEL_REF) {
      useRightPanelStore
        .getState()
        .openIssue(REQUIREMENTS_PANEL_REF, { ...surface, environmentId });
      const selected = selectActiveRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        REQUIREMENTS_PANEL_REF,
      );
      const destination = resolveRequirementsDestinationNow(
        patchRequirementsSearch(currentRequirementsPatch(), requirementSelection(selected)),
        environmentId,
      );
      void (destination.to === "/bot"
        ? navigate({ to: "/bot", search: destination.search })
        : navigate({ to: "/requirements", search: destination.search }));
      return true;
    }
    if (resolvedPanelRef === PULL_REQUESTS_PANEL_REF || resolvedPanelRef === ISSUES_PANEL_REF) {
      useRightPanelStore
        .getState()
        .openIssue(REQUIREMENTS_PANEL_REF, { ...surface, environmentId });
      const destination = resolveRequirementsDestinationNow(
        requirementsSearchFromIssuesSearch({
          ...readIssueListPreferences(),
          selectedEnvironmentId: environmentId,
          selectedProjectId: target.ref.projectId,
          ...(target.ref.host === undefined ? {} : { selectedHost: target.ref.host }),
          tracker: target.ref.tracker,
          scope: target.ref.scope,
          key: target.ref.key,
          url: targetUrl,
        }),
        environmentId,
      );
      void (destination.to === "/bot"
        ? navigate({ to: "/bot", search: destination.search })
        : navigate({ to: "/requirements", search: destination.search }));
      return true;
    }
    useRightPanelStore.getState().openIssue(resolvedPanelRef, {
      ...(resolvedPanelRef.environmentId === environmentId ? {} : { environmentId }),
      ...surface,
    });
    return true;
  };
}
