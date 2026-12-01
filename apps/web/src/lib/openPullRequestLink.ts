import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { parsePullRequestAnchor } from "@t3tools/shared/pullRequestAnchor";
import type { EnvironmentId, ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { type MouseEvent } from "react";
import { msg } from "gt-react";

import {
  changeRequestWebTarget,
  resolveChangeRequestLinkTarget,
  resolvePullRequestPreviewTarget,
} from "@t3tools/client-runtime/change-request-links";

import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";

import { canOpenLinksInApp } from "../browser/browserLinkTarget";
import { useOpenLink } from "../browser/useOpenLink";
import { useClientSettings } from "../hooks/useSettings";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import {
  REQUIREMENTS_PANEL_REF,
  PULL_REQUESTS_PANEL_REF,
  selectActiveRightPanel,
  selectActiveRightPanelSurface,
  useRightPanelStore,
} from "../rightPanelStore";
import {
  patchRequirementsSearch,
  requirementSelection,
  type RequirementSearchPatch,
} from "../components/requirements/requirementPanelSearch";
import { m } from "../i18n/messages";
import {
  selectThreadBranchBaseRef,
  selectThreadDiffPanelSelection,
  useDiffPanelStore,
} from "../diffPanelStore";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProject, readProjects, readThreadShell, useProjects } from "../state/entities";
import { environmentServerConfigsAtom, serverEnvironment } from "../state/server";
import { usePrimaryEnvironmentId } from "../state/environments";
import { reviewEnvironment } from "../state/review";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";

export function usePullRequestPreviewTarget(environmentId: EnvironmentId | null, url: string) {
  const projects = useProjects();
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  return resolvePullRequestPreviewTarget({
    environmentId,
    projects,
    pullRequestsEnabled: serverConfig !== null,
    supportsWebTargets: serverConfig?.environment.capabilities.pullRequestWebTargets === true,
    url,
  });
}

/** Where a click on this link opens the in-app panel, read at call time as the click reads it. */
export function pullRequestLinkPanelTarget(input: {
  readonly url: string;
  readonly environmentId: EnvironmentId | undefined;
  readonly projectId: ProjectId | undefined;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly lendHostProject: boolean;
}) {
  // Read at click time: every provider status push replaces the config map, and
  // subscribing would hand every rendered link a new handler. Projects likewise, so a
  // link can resolve against a snapshot that arrived after this handler was built.
  const serverConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
  const resolved = resolveChangeRequestLinkTarget({
    url: input.url,
    projects: readProjects(),
    configLoaded: (environmentId) => serverConfigs.has(environmentId),
    supportsWebTargets: (environmentId) =>
      serverConfigs.get(environmentId)?.environment.capabilities.pullRequestWebTargets === true,
    environmentId: input.environmentId,
    projectId: input.projectId,
    primaryEnvironmentId: input.primaryEnvironmentId,
    lendHostProject: input.lendHostProject,
  });
  return resolved === null
    ? null
    : { ...resolved, target: changeRequestWebTarget(resolved, input.url) };
}

function shouldOpenPullRequestExternally(
  event: Pick<MouseEvent<HTMLElement>, "metaKey" | "ctrlKey"> &
    Partial<Pick<MouseEvent<HTMLElement>, "button">>,
): boolean {
  return event.metaKey || event.ctrlKey || event.button === 1;
}

export function useOpenChangeRequestLink(
  threadRef?: ScopedThreadRef,
  panelRef?: ScopedThreadRef,
): (
  event: Pick<
    MouseEvent<HTMLElement>,
    "preventDefault" | "stopPropagation" | "metaKey" | "ctrlKey"
  > &
    Partial<Pick<MouseEvent<HTMLElement>, "button" | "shiftKey" | "altKey">>,
  targetUrl: string,
  targetThreadRef?: ScopedThreadRef,
  targetEnvironmentId?: EnvironmentId,
  onCommitUnavailable?: () => void,
) => boolean {
  const navigate = useNavigate();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const openInApp = useClientSettings((settings) => settings.pullRequestLinksOpenInApp);
  const ignoreWhitespace = useClientSettings((settings) => settings.diffIgnoreWhitespace);
  const browserLinkTarget = useClientSettings((settings) => settings.browserLinkTarget);
  const readDiffPreview = useAtomQueryRunner(reviewEnvironment.diffPreview, {
    reportFailure: false,
    refresh: true,
  });
  const openLink = useOpenLink(threadRef);
  return (event, targetUrl, targetThreadRef, targetEnvironmentId, onCommitUnavailable) => {
    if (!openInApp || shouldOpenPullRequestExternally(event)) return false;
    const resolvedThreadRef = targetThreadRef ?? threadRef;
    const resolvedPanelRef = panelRef ?? resolvedThreadRef;
    const openPullRequest = () => {
      const target = pullRequestLinkPanelTarget({
        url: targetUrl,
        environmentId: resolvedThreadRef?.environmentId ?? targetEnvironmentId,
        projectId: commitThread?.projectId,
        primaryEnvironmentId,
        lendHostProject: resolvedPanelRef !== undefined,
      });
      if (target === null) return false;
      const { project, repository, number, host, target: webTarget } = target;
      const revealUrl = parsePullRequestAnchor(targetUrl) === null ? undefined : targetUrl;
      const pullRequestsSearch = {
        repository,
        number,
        ...(host === undefined ? {} : { selectedHost: host }),
        selectedProjectId: project.id,
        selectedEnvironmentId: project.environmentId,
        selectedUrl: targetUrl,
        ...(webTarget === undefined ? {} : { selectedTarget: webTarget }),
      };
      if (resolvedPanelRef) {
        useRightPanelStore.getState().openPullRequest(resolvedPanelRef, {
          // The standalone PR panel has a synthetic ref; each tab keeps its real environment.
          ...(resolvedPanelRef.environmentId === project.environmentId
            ? {}
            : { environmentId: project.environmentId }),
          projectId: project.id,
          ...(host === undefined ? {} : { host }),
          ...(webTarget === undefined ? {} : { target: webTarget }),
          repository,
          url: targetUrl,
          ...(revealUrl === undefined ? {} : { revealUrl }),
          number,
        });
        if (scopedThreadKey(resolvedPanelRef) === scopedThreadKey(REQUIREMENTS_PANEL_REF)) {
          const selected = selectActiveRightPanelSurface(
            useRightPanelStore.getState().byThreadKey,
            resolvedPanelRef,
          );
          void navigate({
            from: "/requirements",
            to: "/requirements",
            search: (previous) =>
              patchRequirementsSearch(
                previous as RequirementSearchPatch,
                requirementSelection(selected),
              ),
          });
        } else if (scopedThreadKey(resolvedPanelRef) === scopedThreadKey(PULL_REQUESTS_PANEL_REF)) {
          void navigate({
            from: "/pull-requests",
            to: "/pull-requests",
            search: (previous) => ({
              ...previous,
              involvement: previous.involvement ?? "all",
              state: previous.state ?? "all",
              selectedReveal: undefined,
              selectedTarget: undefined,
              ...pullRequestsSearch,
            }),
            replace: true,
          });
        }
        return true;
      }
      void navigate({
        to: "/pull-requests",
        search: {
          involvement: "all",
          state: "all",
          ...pullRequestsSearch,
        },
      });
      return true;
    };
    const commitThread = resolvedThreadRef ? readThreadShell(resolvedThreadRef) : null;
    const commitProject =
      commitThread && resolvedThreadRef
        ? readProject({
            environmentId: resolvedThreadRef.environmentId,
            projectId: commitThread.projectId,
          })
        : null;
    const identity = commitProject?.repositoryIdentity;
    const parsedCommit = sourceControlClients.parseCommitUrl(targetUrl, identity?.provider);
    // Shift and Alt keep their browser meaning (new window, download) on commit links.
    if (parsedCommit !== null && (event.shiftKey || event.altKey)) return false;
    // A plain commit link stays a workspace commit; one naming a file or line opens the PR's diff.
    const anchor = parsePullRequestAnchor(targetUrl);
    if (anchor !== null && anchor.kind !== "code" && openPullRequest()) {
      event.preventDefault();
      event.stopPropagation();
      return true;
    }

    if (
      parsedCommit !== null &&
      commitThread &&
      resolvedThreadRef &&
      commitProject?.environmentId === resolvedThreadRef.environmentId &&
      identity &&
      identity.provider === parsedCommit.definition.kind &&
      parsedCommit.definition.isChangeRequestInRepository(identity, parsedCommit.link)
    ) {
      const commit = parsedCommit.link;
      event.preventDefault();
      event.stopPropagation();
      const userActionRevision = useRightPanelStore.getState().markUserAction(resolvedThreadRef);
      const workspace = commitThread.workspace;
      const primaryResourceId = workspace?.bindings.find(
        (binding) => binding.rootId === workspace.primaryRootId,
      )?.resourceId;
      const repository = workspace?.resources.find((resource) => resource.id === primaryResourceId);
      const resourceId = repository?.id;
      const selectedRepository =
        useDiffPanelStore.getState().selectedRepositoryByThreadKey[
          scopedThreadKey(resolvedThreadRef)
        ];
      const baseRef = selectThreadBranchBaseRef(
        useDiffPanelStore.getState(),
        resolvedThreadRef,
        resourceId,
      );
      const selection = selectThreadDiffPanelSelection(
        useDiffPanelStore.getState().byThreadKey,
        resolvedThreadRef,
        resourceId,
      );
      void readDiffPreview({
        environmentId: resolvedThreadRef.environmentId,
        input: {
          cwd: repository?.checkoutRoot ?? commitThread.worktreePath ?? commitProject.workspaceRoot,
          ...(workspace && repository
            ? {
                repositoryTarget: {
                  threadId: resolvedThreadRef.threadId,
                  workspaceRevisionId: workspace.id,
                  resourceId: repository.id,
                },
              }
            : {}),
          ...(baseRef ? { baseRef } : {}),
          commitSha: commit.sha,
          ignoreWhitespace,
        },
      })
        .then((result) => {
          if (
            useRightPanelStore.getState().getUserActionRevision(resolvedThreadRef) !==
              userActionRevision ||
            useDiffPanelStore.getState().selectedRepositoryByThreadKey[
              scopedThreadKey(resolvedThreadRef)
            ] !== selectedRepository ||
            selectThreadDiffPanelSelection(
              useDiffPanelStore.getState().byThreadKey,
              resolvedThreadRef,
              resourceId,
            ) !== selection
          )
            return;
          if (
            result._tag === "Success" &&
            result.value.sources.some(
              (source) => source.kind === "commit" && source.headRef === commit.sha,
            )
          ) {
            const diffOpen =
              selectActiveRightPanel(
                useRightPanelStore.getState().byThreadKey,
                resolvedThreadRef,
              ) === "diff";
            if (resourceId !== undefined) {
              useDiffPanelStore.getState().selectRepository(resolvedThreadRef, resourceId);
            }
            useDiffPanelStore.getState().selectCommit(resolvedThreadRef, commit.sha, !diffOpen);
            useRightPanelStore.getState().open(resolvedThreadRef, "diff");
            return;
          }
          if (openPullRequest()) return;
          if (onCommitUnavailable) return onCommitUnavailable();
          // A popup opened after the lookup has lost the click's activation, so browsers block it.
          if (
            window.desktopBridge === undefined &&
            (browserLinkTarget !== "app" || !canOpenLinksInApp(resolvedThreadRef))
          ) {
            const toastId = toastManager.add(
              stackedThreadToast({
                type: "info",
                title: m(msg("This commit is not in the thread's workspace")),
                actionProps: {
                  children: m(msg("Open link")),
                  onClick: () => {
                    toastManager.close(toastId);
                    window.open(targetUrl, "_blank", "noopener,noreferrer");
                  },
                },
              }),
            );
            return;
          }
          return openLink(targetUrl, {
            event: { metaKey: event.metaKey, ctrlKey: event.ctrlKey, button: event.button },
            threadRef: resolvedThreadRef,
          });
        })
        .catch((error: unknown) => console.error(error));
      return true;
    }
    if (!openPullRequest()) return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  };
}

export function useOpenPrLink(threadRef?: ScopedThreadRef) {
  const openChangeRequest = useOpenChangeRequestLink(threadRef);
  const openLink = useOpenLink(threadRef);
  return (event: MouseEvent<HTMLElement>, prUrl: string, targetThreadRef?: ScopedThreadRef) => {
    if (event.button > 1) return false;
    event.stopPropagation();
    const openInBrowser = shouldOpenPullRequestExternally(event);
    const isAnchor =
      event.currentTarget instanceof HTMLAnchorElement && event.currentTarget.href.length > 0;
    // Native links handle modified clicks; buttons still need openExternal.
    if (openInBrowser && isAnchor) return false;

    event.preventDefault();
    if (!openInBrowser && openChangeRequest(event, prUrl, targetThreadRef)) return true;

    void openLink(prUrl, { event, threadRef: targetThreadRef }).catch((error: unknown) => {
      console.error(error);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Unable to open pull request link")),
          description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
        }),
      );
    });
    return false;
  };
}
