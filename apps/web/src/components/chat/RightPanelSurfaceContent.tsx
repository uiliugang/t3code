import { useProjects, useQuietThreadShell, useServerConfigs } from "../../state/entities";
import {
  qualifyWorkspaceFilePath,
  resolveWorkspaceFileTarget,
  workspaceRepositoryLabel,
} from "../files/filePath";
import { FileLinkOpenerContext } from "../files/fileLinkOpener";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { useGT } from "gt-react";
import {
  resolveWorkspaceCwd,
  type EditorId,
  type EnvironmentId,
  IssueTrackerKind,
  PreviewAnnotationPayload,
  ProjectId,
  ProjectScript,
  ResolvedKeybindingsConfig,
  ScopedThreadRef,
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
  WorkItemId,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { lazy, Suspense } from "react";
import { LinkedThreadPane } from "./LinkedThreadPane";
import SideThreadPane from "./SideThreadPane";
import { ThreadSubagentsPanel } from "./ThreadSubagentsPanel";
import type { ComposerImageAttachment, DraftId } from "../../composerDraftStore";
import type { ShortcutMatchContext } from "../../keybindings";
import { trackRequiredChunkLoad } from "../../lib/chunkReloadGuard";
import { lazyPanel } from "../../lib/lazyPanel";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import {
  type FileTabMode,
  type RightPanelSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import {
  PersistentThreadTerminalPanel,
  type PersistentThreadTerminalPanelProps,
} from "../PersistentThreadTerminals";
import { IssueLinkUnavailable } from "../issue/IssueDetailPanel";
import { getConfiguredPreviewUrls } from "../preview/previewEmptyStateLogic";
import { pullRequestPanelContext } from "../pullRequest/pullRequestDetail.logic";
import { PullRequestDetailGhost } from "../pullRequest/PullRequestGhosts";
import { PullRequestsUnavailableState } from "../pullRequest/PullRequestsUnavailableState";
import {
  IssueDetailPanel,
  loadPullRequestDetailPanel,
  ThreadPullRequestsPanel,
} from "./rightPanelSurfacePreload";

const WorkItemDetailPanel = lazy(() =>
  import("../work-items/WorkItemsPage").then((module) => ({
    default: module.WorkItemDetailPanel,
  })),
);
const RequirementIssueDetailPanel = lazy(() =>
  import("../requirements/IssueDetailPanel").then((module) => ({
    default: module.IssueDetailPanel,
  })),
);

const PreviewPanel = lazyPanel(async () => ({
  default: (await import("../preview/PreviewPanel")).PreviewPanel,
}));
const DiffPanel = lazyPanel(() => import("../DiffPanel"));
const DevicePanel = lazyPanel(async () => ({
  default: (await import("../device/DevicePanel")).DevicePanel,
}));
const FilePreviewPanel = lazyPanel(() => import("../files/FilePreviewPanel"));
const ModelComparisonPanel = lazy(() =>
  trackRequiredChunkLoad(() => import("./ModelComparisonPanel")),
);
const PullRequestDetailPanel = lazy(() => trackRequiredChunkLoad(loadPullRequestDetailPanel));

type RightPanelTerminalProps = Omit<
  PersistentThreadTerminalPanelProps,
  "visible" | "threadRef" | "surface"
>;

interface RightPanelPullRequestProps {
  readonly capabilityKnown: boolean;
  readonly supported: boolean;
  readonly projectId: ProjectId | null;
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink>;
  readonly linkedPullRequest: ThreadLinkedPullRequest | null;
  readonly branchPullRequest: ThreadLinkedPullRequest | null | undefined;
  readonly onBack: (() => void) | undefined;
}

interface RightPanelFileProps {
  readonly onAttachFile?: ((readFile: () => Promise<File>) => Promise<void>) | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly projectName: string | null;
  readonly workspaceRoot: string | undefined;
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly pendingSurfaceIds: ReadonlySet<string>;
  readonly onOpenFile: (relativePath: string, tabMode?: FileTabMode) => void;
  readonly onPendingChange: (relativePath: string, pending: boolean) => void;
}

export function RightPanelSurfaceContent(props: {
  readonly surface: RightPanelSurface | null;
  readonly activeSurfaceId: string | null;
  readonly threadRef: ScopedThreadRef;
  /** Null for a new thread that has no server thread yet. */
  readonly serverThreadRef: ScopedThreadRef | null;
  readonly environmentId: EnvironmentId;
  readonly visible: boolean;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly previewScripts: ReadonlyArray<ProjectScript> | undefined;
  readonly workspaceMutationId: string | null;
  /** What the diff is read under, as the Changes totals are; see `useWorkspaceRevision`. */
  readonly workspaceRevision: string | null;
  readonly getShortcutContext: () => ShortcutMatchContext;
  readonly onSendAnnotation: (
    annotation: PreviewAnnotationPayload,
    image: ComposerImageAttachment | null,
  ) => void;
  readonly onCloseSurface: (surface: RightPanelSurface) => void;
  readonly terminal: RightPanelTerminalProps;
  readonly pullRequest: RightPanelPullRequestProps;
  readonly issuesSupported: boolean;
  readonly files: RightPanelFileProps;
  readonly sideChatParentPanel: SideChatParentPanel;
  readonly onBackToSubagents?: (() => void) | undefined;
  readonly onSwapWithMainView?:
    | ((surface: Extract<RightPanelSurface, { kind: "thread" }>) => void)
    | undefined;
  readonly onOpenInMainView?:
    | ((surface: Extract<RightPanelSurface, { kind: "thread" | "linked-thread" }>) => void)
    | undefined;
}) {
  const { surface, threadRef, visible, onCloseSurface } = props;
  const workspace = useQuietThreadShell(threadRef)?.workspace;
  const externalFileSourceRef =
    surface?.kind === "file" &&
    surface.sourceThreadRef !== undefined &&
    scopedThreadKey(surface.sourceThreadRef) !== scopedThreadKey(threadRef)
      ? surface.sourceThreadRef
      : null;
  const externalDiffSourceRef =
    surface?.kind === "diff" &&
    surface.sourceThreadRef !== undefined &&
    scopedThreadKey(surface.sourceThreadRef) !== scopedThreadKey(threadRef)
      ? surface.sourceThreadRef
      : null;
  const externalSourceShell = useQuietThreadShell(externalFileSourceRef ?? externalDiffSourceRef);
  const externalFileSourceShell = externalFileSourceRef ? externalSourceShell : null;
  const externalDiffSourceShell = externalDiffSourceRef ? externalSourceShell : null;
  const projects = useProjects();
  const serverConfigs = useServerConfigs();
  const t = useUiTranslation();
  const gt = useGT();
  if (surface === null) return null;
  switch (surface.kind) {
    case "preview":
      return (
        <PreviewPanel
          mode="embedded"
          threadRef={threadRef}
          tabId={surface.resourceId}
          configuredUrls={getConfiguredPreviewUrls(props.previewScripts)}
          visible={visible}
          onSendAnnotation={props.onSendAnnotation}
        />
      );
    case "terminal":
      return (
        <PersistentThreadTerminalPanel
          {...props.terminal}
          visible={visible}
          threadRef={threadRef}
          surface={surface}
        />
      );
    case "diff": {
      const diffThreadRef = externalDiffSourceRef ?? props.serverThreadRef;
      const diffComposerDraftTarget = externalDiffSourceRef ?? props.composerDraftTarget;
      const diffWorkspaceRevision = externalDiffSourceRef
        ? (externalDiffSourceShell?.updatedAt ?? externalDiffSourceShell?.workspace?.id ?? null)
        : props.workspaceRevision;
      return (
        <DiffPanel
          key={scopedThreadKey(externalDiffSourceRef ?? threadRef)}
          mode="embedded"
          threadRef={diffThreadRef}
          panelOwner={threadRef}
          composerDraftTarget={diffComposerDraftTarget}
          workspaceMutationId={diffWorkspaceRevision}
          onOpenFile={
            externalDiffSourceRef
              ? (workspaceFilePath) =>
                  useRightPanelStore
                    .getState()
                    .openFile(
                      threadRef,
                      workspaceFilePath,
                      undefined,
                      "kept",
                      externalDiffSourceRef,
                    )
              : undefined
          }
          visible={visible}
        />
      );
    }
    case "pull-request": {
      const pullRequest = props.pullRequest;
      if (!pullRequest.capabilityKnown) return <PullRequestDetailGhost />;
      if (!pullRequest.supported) {
        return (
          <PullRequestsUnavailableState
            title={gt`Pull requests unavailable`}
            error={gt`Update this environment's T3 Code server to browse pull requests.`}
          />
        );
      }
      return (
        <Suspense fallback={null}>
          <PullRequestDetailPanel
            getShortcutContext={props.getShortcutContext}
            shortcutsEnabled={visible && props.activeSurfaceId === surface.id}
            key={`${scopedThreadKey(threadRef)}:${surface.id}`}
            environmentId={
              (surface.environmentId as EnvironmentId | undefined) ?? props.environmentId
            }
            onSelectPullRequest={(reference) => {
              useRightPanelStore.getState().openPullRequest(threadRef, {
                ...(surface.environmentId === undefined
                  ? {}
                  : { environmentId: surface.environmentId }),
                projectId: reference.projectId,
                repository: reference.repository,
                number: reference.number,
                ...(reference.host ? { host: reference.host } : {}),
                ...(reference.target ? { target: reference.target } : {}),
              });
            }}
            threadRef={threadRef}
            reference={{
              projectId: surface.projectId as ProjectId,
              ...(surface.host ? { host: surface.host } : {}),
              ...(surface.target ? { target: surface.target } : {}),
              repository: surface.repository,
              number: surface.number,
            }}
            sourceUrl={surface.url}
            initialTab={surface.detailTab ?? "summary"}
            revealUrl={surface.revealUrl}
            onRevealSettled={(revealUrl) => {
              useRightPanelStore
                .getState()
                .settlePullRequestReveal(threadRef, surface.id, revealUrl);
            }}
            onTabChange={(tab) => {
              useRightPanelStore.getState().setPullRequestDetailTab(threadRef, surface.id, tab);
            }}
            context={pullRequestPanelContext(
              {
                projectId: pullRequest.projectId,
                pullRequests: pullRequest.pullRequests,
                linkedPullRequest: pullRequest.linkedPullRequest,
                branchPullRequest: pullRequest.branchPullRequest,
              },
              surface,
            )}
            composerDraftTarget={props.composerDraftTarget}
            onBack={pullRequest.onBack}
          />
        </Suspense>
      );
    }
    case "issue": {
      if (!props.pullRequest.capabilityKnown) return <PullRequestDetailGhost />;
      if (!props.issuesSupported) {
        return <IssueLinkUnavailable url={surface.url} />;
      }
      const environmentId =
        (surface.environmentId as EnvironmentId | undefined) ?? props.environmentId;
      const tracker = surface.tracker as IssueTrackerKind;
      return (
        <IssueDetailPanel
          key={`${environmentId}:${surface.id}`}
          environmentId={environmentId}
          reference={{
            projectId: surface.projectId as ProjectId,
            tracker,
            ...(surface.host ? { host: surface.host } : {}),
            scope: surface.scope,
            key: surface.key,
            ...(surface.url ? { url: surface.url } : {}),
          }}
          threadRef={threadRef}
          onSelectPullRequest={(reference) => {
            useRightPanelStore.getState().openPullRequest(threadRef, {
              ...reference,
              ...(surface.environmentId === undefined
                ? {}
                : { environmentId: surface.environmentId }),
            });
          }}
          onSelectIssue={({ host, ...reference }) => {
            useRightPanelStore.getState().openIssue(threadRef, {
              ...(surface.environmentId === undefined
                ? {}
                : { environmentId: surface.environmentId }),
              ...reference,
              ...(host ? { host } : {}),
            });
          }}
        />
      );
    }
    case "model-comparison":
      return visible ? (
        <Suspense fallback={null}>
          <ModelComparisonPanel
            key={surface.id}
            threadRef={threadRef}
            comparisonId={surface.comparisonId}
          />
        </Suspense>
      ) : null;
    case "pull-requests":
      return <ThreadPullRequestsPanel threadRef={threadRef} />;
    case "subagents":
      return <ThreadSubagentsPanel key={scopedThreadKey(threadRef)} threadRef={threadRef} />;
    case "work-item": {
      const targetEnvironmentId =
        (surface.environmentId as EnvironmentId | undefined) ?? props.environmentId;
      return (
        <Suspense fallback={null}>
          <WorkItemDetailPanel
            key={surface.id}
            embedded
            panelRef={threadRef}
            environmentId={targetEnvironmentId}
            id={surface.workItemId as WorkItemId}
          />
        </Suspense>
      );
    }
    case "requirement-issue": {
      const targetEnvironmentId =
        (surface.environmentId as EnvironmentId | undefined) ?? props.environmentId;
      const project = projects.find(
        (entry) => entry.environmentId === targetEnvironmentId && entry.id === surface.projectId,
      );
      return (
        <Suspense fallback={null}>
          <RequirementIssueDetailPanel
            key={surface.id}
            embedded
            panelRef={threadRef}
            environmentId={targetEnvironmentId}
            target={{
              projectId: surface.projectId as ProjectId,
              provider: surface.provider,
              ...(surface.host ? { host: surface.host } : {}),
              ...(surface.scope ? { scope: surface.scope } : {}),
              ...(surface.url ? { url: surface.url } : {}),
            }}
            id={surface.issueId}
            cwd={project?.workspaceRoot ?? ""}
            projectTitle={project?.title ?? surface.projectId}
          />
        </Suspense>
      );
    }
    case "thread":
      // Not lazy: revealing a suspended tiptap editor tears down its view and crashes the composer.
      return (
        <SideThreadPane
          key={surface.id}
          parentRef={threadRef}
          {...(surface.environmentId === undefined
            ? {}
            : { threadEnvironmentId: surface.environmentId })}
          surface={surface}
          parentPanel={props.sideChatParentPanel}
          onClose={() => onCloseSurface(surface)}
          onBackToSubagents={props.onBackToSubagents}
          onSwapWithMainView={
            props.onSwapWithMainView ? () => props.onSwapWithMainView?.(surface) : undefined
          }
          onOpenInMainView={
            props.onOpenInMainView ? () => props.onOpenInMainView?.(surface) : undefined
          }
        />
      );
    case "linked-thread":
      return (
        <LinkedThreadPane
          key={surface.id}
          panelRef={threadRef}
          surface={surface}
          visible={visible && props.activeSurfaceId === surface.id}
          onBackToSubagents={props.onBackToSubagents}
          onOpenInMainView={
            props.onOpenInMainView ? () => props.onOpenInMainView?.(surface) : undefined
          }
          onClose={() => onCloseSurface(surface)}
        />
      );
    case "device":
      return (
        <DevicePanel
          mode="embedded"
          threadRef={threadRef}
          key={surface.id}
          surface={surface}
          visible={visible}
          onDismissSetup={() => {
            props.onCloseSurface(surface);
            useRightPanelStore.getState().show(threadRef);
          }}
        />
      );
    case "files":
    case "file": {
      const files = props.files;
      const attachment = surface.kind === "file" ? surface.attachment : undefined;
      const requestedPath = surface.kind === "file" ? surface.relativePath : null;
      const fileThreadRef = externalFileSourceRef ?? threadRef;
      const fileEnvironmentId = externalFileSourceRef?.environmentId ?? props.environmentId;
      const fileWorkspace = externalFileSourceRef ? externalFileSourceShell?.workspace : workspace;
      const externalProject = externalFileSourceRef
        ? projects.find(
            (entry) =>
              entry.environmentId === externalFileSourceRef.environmentId &&
              entry.id === externalFileSourceShell?.projectId,
          )
        : undefined;
      const fileProjectName = externalFileSourceRef
        ? (externalProject?.title ?? null)
        : files.projectName;
      const fileWorkspaceRoot = externalFileSourceRef
        ? ((externalFileSourceShell?.workspace
            ? resolveWorkspaceCwd(externalFileSourceShell.workspace)
            : undefined) ??
          externalFileSourceShell?.worktreePath ??
          externalFileSourceShell?.projectWorkspaceRoot ??
          externalProject?.workspaceRoot)
        : files.workspaceRoot;
      const fileAvailableEditors = externalFileSourceRef
        ? (serverConfigs.get(fileEnvironmentId)?.availableEditors ?? [])
        : files.availableEditors;
      const { repository, cwd, relativePath } = resolveWorkspaceFileTarget({
        workspace: fileWorkspace,
        workspaceRoot: fileWorkspaceRoot,
        requestedPath,
      });
      const pathBase = fileWorkspace ? cwd : undefined;
      const openPath = (filePath: string) => {
        const targetPath = qualifyWorkspaceFilePath(pathBase, filePath);
        if (externalFileSourceRef) {
          useRightPanelStore
            .getState()
            .openFile(threadRef, targetPath, undefined, "kept", externalFileSourceRef);
          return;
        }
        files.onOpenFile(targetPath);
      };
      const openPanelFileLink = (
        targetRef: ScopedThreadRef,
        linkPath: string,
        line: number | undefined,
        sourceThreadRef?: ScopedThreadRef,
      ) => {
        const resolvedSourceRef = sourceThreadRef ?? externalFileSourceRef ?? undefined;
        const resolvedTargetRef = externalFileSourceRef ? threadRef : targetRef;
        if (resolvedSourceRef) {
          useRightPanelStore
            .getState()
            .openFile(resolvedTargetRef, linkPath, line, "kept", resolvedSourceRef);
          return;
        }
        useRightPanelStore.getState().openFile(resolvedTargetRef, linkPath, line);
      };
      const filePanelProjectName =
        fileWorkspace && fileWorkspace.resources.length > 1 && repository
          ? workspaceRepositoryLabel(fileWorkspace, repository)
          : (fileProjectName ?? "");
      if (!attachment && (fileProjectName === null || !fileWorkspaceRoot)) return null;
      return (
        <div className="flex h-full min-h-0 flex-col">
          {!attachment && fileWorkspace && fileWorkspace.resources.length > 1 ? (
            <div className="border-b border-border px-3 py-2">
              <select
                aria-label={t("Repository")}
                className="w-full bg-transparent p-0.5 text-sm"
                value={repository?.id}
                onChange={(event) => {
                  const selected = fileWorkspace.resources.find(
                    (resource) => resource.id === event.target.value,
                  );
                  if (selected) openPath(selected.checkoutRoot);
                }}
              >
                {fileWorkspace.resources.map((resource) => (
                  <option key={resource.id} value={resource.id}>
                    {workspaceRepositoryLabel(fileWorkspace, resource)}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          <div className="flex min-h-0 flex-1 flex-col">
            <FileLinkOpenerContext value={openPanelFileLink}>
              <FilePreviewPanel
                key={`${fileEnvironmentId}:${attachment ? `attachment:${attachment.id}` : cwd}`}
                environmentId={fileEnvironmentId}
                cwd={cwd ?? ""}
                projectName={filePanelProjectName}
                threadRef={fileThreadRef}
                panelOwner={threadRef}
                composerDraftTarget={externalFileSourceRef ?? props.composerDraftTarget}
                keybindings={props.keybindings}
                availableEditors={fileAvailableEditors}
                openInShortcutEnabled={visible}
                relativePath={relativePath}
                {...(attachment ? { attachment } : {})}
                revealLine={surface.kind === "file" ? (surface.revealLine ?? null) : null}
                revealRequestId={surface.kind === "file" ? surface.revealRequestId : 0}
                onOpenFile={openPath}
                onNavigateFolder={(nextPath, folderTrail, keepSource) =>
                  useRightPanelStore
                    .getState()
                    .navigateFolder(
                      threadRef,
                      surface.id,
                      qualifyWorkspaceFilePath(pathBase, nextPath),
                      folderTrail,
                      keepSource,
                    )
                }
                folderTrail={surface.folderTrail}
                onPendingChange={(filePath, pending) =>
                  files.onPendingChange(
                    surface.kind === "file" && requestedPath !== null && filePath === relativePath
                      ? requestedPath
                      : qualifyWorkspaceFilePath(pathBase, filePath),
                    pending,
                  )
                }
                selectedFilePending={
                  surface.kind === "file" && files.pendingSurfaceIds.has(surface.id)
                }
                workspaceMutationId={externalFileSourceRef ? null : props.workspaceMutationId}
              />
            </FileLinkOpenerContext>
          </div>
        </div>
      );
    }
  }
}
