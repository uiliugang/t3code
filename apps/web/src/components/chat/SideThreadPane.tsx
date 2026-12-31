import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { sidePaneRoleOf } from "@t3tools/client-runtime/side-thread";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import {
  selectLatestSubagentForRemoteChild,
  selectLatestSubagentsByChildThread,
} from "@t3tools/client-runtime/state/thread-relationships";
import {
  normalizeSubagentStatus,
  reconcileProjectedSubagentWithShell,
} from "@t3tools/client-runtime/state/thread-subagents";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  isOrchestrationV2WorkActive,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowLeftIcon,
  ArrowLeftRightIcon,
  ArrowUpRightIcon,
  FileDiffIcon,
  GitBranchIcon,
  GitForkIcon,
  LockKeyholeIcon,
  MessageSquareIcon,
  SquareIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import { resolveLatestMergeBackRun } from "@t3tools/client-runtime/state/thread-workflows";
import { newThreadId } from "../../lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { useEffect, useState, type ReactNode } from "react";

import { useClosedViewStore } from "../../closedViewStore";
import { useComposerDraftStore } from "../../composerDraftStore";
import { ComposerHandleContext } from "../../composerHandleContext";
import { useCanSwapThreadSurfaceWithMainView } from "../../hooks/useOpenSurfaceInMainView";
import { useClientSettings } from "../../hooks/useSettings";
import { releaseComposerDraftUploads } from "../../lib/composerDraftUploads";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { readLocalApi } from "../../localApi";
import {
  hostRightPanel,
  rightPanelHostRef,
  type ThreadSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import {
  useProjects,
  useQuietThreadProjection,
  useQuietThreadShell,
  waitForThreadShell,
} from "../../state/entities";
import { useEnvironment, useEnvironmentProviders } from "../../state/environments";
import { isSensitiveBranchName } from "../../privacy/privacyMode";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentShellStatus } from "../../state/shell";
import { threadEnvironment, useEnvironmentThread } from "../../state/threads";
import {
  isThreadRouteSnapshotAuthoritative,
  resolveThreadRouteRenderState,
} from "../../threadRoutes";
import { useOpenThreadFamily, useThreadLoadFailure } from "../ThreadRouteView";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadPopout } from "../../threadPopoutStore";
import { textDirection } from "../../textDirection";
import ChatView from "../ChatView";
import { PoppedOutThreadState } from "../ThreadPopoutHost";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { AgentElapsed } from "./AgentElapsed";
import { BackgroundThreadContext } from "./backgroundThread";
import { ThreadRelationshipIcon, threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { closeThreadFindIn } from "./threadFindStore";
import {
  projectionToTimingSource,
  resolvePanelSubagentStopTarget,
  toSubagentElapsedInput,
} from "./threadSubagentsPanel.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function SubagentPaneHeader(props: {
  readonly title: string;
  readonly meta?: ReactNode;
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
  readonly onBackToSubagents?: (() => void) | undefined;
  readonly onOpenDiff?: (() => void) | undefined;
  readonly onSwapWithMainView?: (() => void) | undefined;
  readonly onOpenInMainView?: (() => void) | undefined;
  readonly onClose?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border/60 pr-1.5 pl-2">
      {props.onBackToSubagents ? (
        <SharedTooltipTrigger
          render={
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Back to subagents`}
              onClick={props.onBackToSubagents}
            >
              <ArrowLeftIcon />
            </Button>
          }
          label={gt`Back to subagents`}
          side="bottom"
        />
      ) : null}
      {props.leading}
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <h2
          data-privacy="title"
          className="min-w-0 shrink truncate text-xs font-medium text-foreground"
          dir={textDirection(props.title)}
        >
          {props.title}
        </h2>
        {props.meta}
      </div>
      {props.trailing}
      {props.onOpenDiff ? (
        <SharedTooltipTrigger
          render={
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Open diff`}
              onClick={props.onOpenDiff}
            >
              <FileDiffIcon />
            </Button>
          }
          label={gt`Open diff`}
          side="bottom"
        />
      ) : null}
      {props.onSwapWithMainView ? (
        <SharedTooltipTrigger
          render={
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Swap with main view`}
              onClick={props.onSwapWithMainView}
            >
              <ArrowLeftRightIcon />
            </Button>
          }
          label={gt`Swap with main view`}
          side="bottom"
        />
      ) : null}
      {props.onOpenInMainView ? (
        <SharedTooltipTrigger
          render={
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Open in main view`}
              onClick={props.onOpenInMainView}
            >
              <ArrowUpRightIcon />
            </Button>
          }
          label={gt`Open in main view`}
          side="bottom"
        />
      ) : null}
      {props.onClose ? (
        <Button variant="ghost-muted" size="icon-xs" aria-label={gt`Close`} onClick={props.onClose}>
          <XIcon />
        </Button>
      ) : null}
    </div>
  );
}

/**
 * Leaves focus in the pane when its chat goes away under the user. Focus dropped to the page would
 * move to the main composer, along with the rest of the sentence.
 */
function keepFocusInPane(chat: HTMLDivElement) {
  const pane = chat.closest<HTMLElement>("[data-side-chat-pane]");
  return () => {
    if (!chat.contains(chat.ownerDocument.activeElement)) return;
    // After the commit, when the pane can take focus. A closed pane is detached and takes none.
    queueMicrotask(() => pane?.focus({ preventScroll: true }));
  };
}

/**
 * A side chat, subagent, or peer thread as a tab: the thread's own chat, which decides its bottom,
 * the composer or the read-only bar, as it does on the main screen.
 */
export default function SideThreadPane(props: {
  /** The thread whose panel shows the tab. */
  readonly parentRef: ScopedThreadRef;
  /** The environment hosting `surface.threadId` when it lives on a different machine than `parentRef`. */
  readonly threadEnvironmentId?: EnvironmentId;
  readonly surface: ThreadSurface;
  readonly parentPanel: SideChatParentPanel;
  readonly onClose: () => void;
  readonly onBackToSubagents?: (() => void) | undefined;
  readonly onSwapWithMainView?: (() => void) | undefined;
  readonly onOpenInMainView?: (() => void) | undefined;
}) {
  const { parentRef, surface } = props;
  const { threadId } = surface;
  const threadEnvironmentId = props.threadEnvironmentId ?? parentRef.environmentId;
  const gt = useGT();
  const t = useUiTranslation();
  const m = useMessages();
  const threadRef = scopeThreadRef(threadEnvironmentId, threadId);
  const poppedOut = useThreadPopout(threadRef) !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the parent panel as host in the panel store, and closes this side chat's find with its pane
  useEffect(() => {
    // A popped-out thread is not shown here, so its panel actions stay its own.
    if (poppedOut) return;
    const ref = scopeThreadRef(threadEnvironmentId, threadId);
    const unhost = hostRightPanel(ref, parentRef);
    return () => {
      unhost();
      // Crossing the sheet breakpoint remounts the pane in the same commit, which re-hosts it.
      queueMicrotask(() => {
        if (rightPanelHostRef(ref) === ref) closeThreadFindIn(scopedThreadKey(ref));
      });
    };
  }, [parentRef, poppedOut, threadEnvironmentId, threadId]);
  const [deleting, setDeleting] = useState(false);
  const shell = useQuietThreadShell(threadRef);
  const bootstrapComplete = isThreadRouteSnapshotAuthoritative(
    useEnvironmentShellStatus(threadEnvironmentId),
  );
  // The shell can leave an idle subagent out, so its own detail says whether it still exists.
  const unlistedDetail = useEnvironmentThread(
    !deleting && shell === null ? threadEnvironmentId : null,
    !deleting && shell === null ? threadId : null,
  );
  useOpenThreadFamily(threadRef, bootstrapComplete && !deleting && shell === null);
  const renderState = resolveThreadRouteRenderState({
    bootstrapComplete,
    serverThreadExists: shell !== null,
    serverThreadDeleted: shell?.deletedAt != null,
    unlistedThreadDetail: unlistedDetail,
    draftThreadExists: false,
  });
  const loadFailure = useThreadLoadFailure(
    shell === null ? threadRef : null,
    renderState,
    unlistedDetail.error,
  );
  const projection = useQuietThreadProjection(threadRef)?.projection;
  const projects = useProjects();
  const providers = useEnvironmentProviders().get(threadEnvironmentId);
  const thread = shell ?? projection?.thread ?? null;
  // `EnvironmentThreadShell` omits `creationSource`; read the underlying wire shell or projection thread.
  const threadMeta = shell?.source ?? projection?.thread ?? null;
  const ownerParentId = thread?.lineage.parentThreadId ?? null;
  const delegatedFrom = thread?.delegatedFrom ?? null;
  const sameEnvironmentAsParent = threadEnvironmentId === parentRef.environmentId;
  const peerEnvironment = useEnvironment(sameEnvironmentAsParent ? null : threadEnvironmentId);
  const peerProject =
    thread === null
      ? null
      : (projects.find(
          (entry) => entry.environmentId === threadEnvironmentId && entry.id === thread.projectId,
        ) ?? null);
  const peerBranch = thread?.branch?.trim() ? thread.branch.trim() : null;
  const peerCanOpenDiff =
    thread !== null &&
    thread.deletedAt == null &&
    !poppedOut &&
    (peerProject !== null ||
      thread.worktreePath != null ||
      (thread.workspace?.resources.length ?? 0) > 0);
  const ownerParentRef =
    ownerParentId !== null && ownerParentId !== threadId
      ? scopeThreadRef(threadEnvironmentId, ownerParentId)
      : delegatedFrom != null
        ? scopeThreadRef(delegatedFrom.environmentId, delegatedFrom.threadId)
        : parentRef;
  const ownerParent = useQuietThreadShell(ownerParentRef);
  const ownerParentProjection = useQuietThreadProjection(ownerParentRef)?.projection;
  const livePaneRole = sidePaneRoleOf(threadMeta);
  // A deleted thread takes its data with it, so the tab remembers what it showed.
  const [shownPaneRole, setShownPaneRole] = useState(livePaneRole);
  if (livePaneRole !== null && livePaneRole !== shownPaneRole) setShownPaneRole(livePaneRole);
  const paneRole = livePaneRole ?? shownPaneRole;
  const isSideChat = paneRole === "side-chat";
  const isPeerThread = paneRole === "peer-thread";
  // A focused pane stays focusable when its chat comes back, or focus would drop to the page then.
  const [paneFocused, setPaneFocused] = useState(false);
  const canOperate = useEnvironmentScope(threadEnvironmentId, AuthOrchestrationOperateScope);
  const canOperateWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(threadEnvironmentId),
  );
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const stopWorkflowCommand = useAtomCommand(orchestrationEnvironment.stopWorkflow, {
    reportFailure: false,
  });
  const confirmThreadDelete = useClientSettings((settings) => settings.confirmThreadDelete);
  const canSwapWithMainView = useCanSwapThreadSurfaceWithMainView(parentRef, surface);
  const mergeBack = useAtomCommand(threadEnvironment.mergeBack, { reportFailure: false });
  const continueSideChat = useAtomCommand(threadEnvironment.continueSideChat, {
    reportFailure: false,
  });
  const navigate = useNavigate();
  const [continuing, setContinuing] = useState(false);
  const [bringingBack, setBringingBack] = useState(false);
  const mergeRun = projection ? resolveLatestMergeBackRun(projection) : null;
  // A pending merge-back would fail the main thread's queued message, so the server refuses it.
  const bringBackBlockedReason = !canOperate
    ? gt`This connection cannot change threads.`
    : ownerParentId === null
      ? gt`The original parent thread is unavailable.`
      : threadRuntimeIsActive(ownerParent?.runtime)
        ? gt`Available when the main thread is idle.`
        : mergeRun === null
          ? gt`Available after a finished reply.`
          : null;

  const bringBack = async () => {
    if (
      bringBackBlockedReason !== null ||
      mergeRun === null ||
      ownerParentId === null ||
      bringingBack
    ) {
      return;
    }
    setBringingBack(true);
    const result = await mergeBack({
      environmentId: ownerParentRef.environmentId,
      input: { sourceThreadId: threadId, targetThreadId: ownerParentId, runId: mergeRun.id },
    });
    setBringingBack(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: t("Brought back"),
        description: t("The main thread gets this side chat with your next message there."),
      });
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: t("Could not bring back the side chat"),
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
  };

  const continueTask = async () => {
    if (!canOperate || !thread || !mergeRun || continuing) return;
    setContinuing(true);
    const targetThreadId = newThreadId();
    const targetRef = scopeThreadRef(threadEnvironmentId, targetThreadId);
    const result = await continueSideChat({
      environmentId: threadEnvironmentId,
      input: {
        sourceThreadId: threadId,
        targetThreadId,
        runId: mergeRun.id,
        projectId: thread.projectId,
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        baseRef: thread.branch ?? "HEAD",
        title: thread.title,
      },
    });
    setContinuing(false);
    if (result._tag === "Success") {
      if (await waitForThreadShell(targetRef)) {
        await navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(targetRef),
        });
      }
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: t("Could not start an isolated task"),
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
  };
  const [stopping, setStopping] = useState(false);
  // Closing an unused side chat deletes it, which would leave the link unreadable; cross-env hosts cannot read local thread refs.
  const canAddToChat =
    sameEnvironmentAsParent && shell !== null && shell.latestUserMessageAt !== null;
  const addToChat = () => {
    if (!canAddToChat) return;
    useComposerDraftStore
      .getState()
      .addThreadContexts(parentRef, [threadContextRecord(threadRef, shell.title)], {
        insertAtCaret: false,
      });
  };

  const deleteSideChat = async () => {
    if (!canOperate || shell === null || deleting) return;
    if (confirmThreadDelete) {
      const api = readLocalApi();
      if (!api) return;
      const confirmed = await settlePromise(() =>
        api.dialogs.confirm(
          [
            gt`Delete side chat "${{ title: shell.title }}"?`,
            gt`This permanently clears its conversation history.`,
          ].join("\n"),
          { variant: "destructive" },
        ),
      );
      if (confirmed._tag === "Failure" || !confirmed.value) return;
    }
    setDeleting(true);
    const result = await deleteThread({
      environmentId: threadEnvironmentId,
      input: { threadId },
    });
    if (result._tag === "Success") {
      releaseComposerDraftUploads(threadRef);
      useComposerDraftStore.getState().clearDraftThread(threadRef);
      useRightPanelStore.getState().removeSurface(parentRef, surface.id);
      useClosedViewStore.getState().forget({ kind: "panel-tab", threadRef: parentRef, surface });
    } else {
      setDeleting(false);
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        const description = thrownErrorMessage(error, m);
        toastManager.add({
          type: "error",
          title: gt`Could not delete the side chat`,
          ...(description ? { description } : {}),
        });
      }
    }
  };

  const matchedSubagent =
    isSideChat || isPeerThread
      ? undefined
      : ownerParentRef.environmentId === threadEnvironmentId
        ? selectLatestSubagentsByChildThread(ownerParentProjection?.subagents ?? []).get(threadId)
        : selectLatestSubagentForRemoteChild(ownerParentProjection?.subagents ?? [], threadRef);
  const isSubagent =
    paneRole === "subagent" ||
    paneRole === "provider-subagent" ||
    (paneRole === null && matchedSubagent !== undefined);
  const timingSource = shell?.source ?? projectionToTimingSource(projection);
  const clockOffsetDeltaMs =
    ownerParentRef.environmentId === threadEnvironmentId
      ? 0
      : toServerClock(threadEnvironmentId, 0) - toServerClock(ownerParentRef.environmentId, 0);
  const reconciledSubagent =
    matchedSubagent === undefined
      ? null
      : reconcileProjectedSubagentWithShell(matchedSubagent, timingSource, clockOffsetDeltaMs);
  const subagentStatus = !isSubagent
    ? null
    : reconciledSubagent !== null
      ? normalizeSubagentStatus(reconciledSubagent.status)
      : timingSource !== null
        ? normalizeSubagentStatus(
            timingSource.activityRunStatus ??
              (timingSource.status === "queued" ? "pending" : timingSource.status),
          )
        : null;
  const subagentRunning = subagentStatus !== null && isOrchestrationV2WorkActive(subagentStatus);
  const peerNeedsAttention =
    isPeerThread &&
    shell !== null &&
    (shell.hasPendingApprovals ||
      shell.pendingSubagentRequest === "approval" ||
      shell.hasPendingUserInput ||
      shell.pendingSubagentRequest === "user_input");
  const peerStatus = !isPeerThread
    ? null
    : peerNeedsAttention
      ? "attention"
      : shell?.blockedOnThreadWait === true
        ? "waiting"
        : timingSource !== null
          ? normalizeSubagentStatus(
              timingSource.activityRunStatus ??
                (timingSource.status === "queued" ? "pending" : timingSource.status),
            )
          : null;
  const peerShowStatusLabel =
    peerStatus === "attention" ||
    peerStatus === "waiting" ||
    (peerStatus !== null && isOrchestrationV2WorkActive(peerStatus));
  const subagentProviderInstanceId =
    thread?.modelSelection.instanceId ?? matchedSubagent?.providerInstanceId;
  const subagentProvider = providers?.find(
    (entry) => entry.instanceId === subagentProviderInstanceId,
  );
  const subagentDriver =
    subagentProvider?.driver ??
    (matchedSubagent?.remoteChild === undefined ? matchedSubagent?.driver : undefined);
  const stopTarget = !isSubagent
    ? null
    : resolvePanelSubagentStopTarget({
        subagent: ownerParentRef.environmentId === threadEnvironmentId ? matchedSubagent : null,
        childThreadId: threadId,
        childThread: threadMeta,
        active: subagentRunning,
        canOperate,
        canOperateWorkflow,
      });

  const stopSubagent = async () => {
    if (stopTarget === null || stopping) return;
    setStopping(true);
    const result =
      stopTarget.kind === "workflow"
        ? await stopWorkflowCommand({
            environmentId: threadEnvironmentId,
            input: stopTarget.input,
          })
        : await interruptTurn({ environmentId: threadEnvironmentId, input: stopTarget.input });
    setStopping(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title:
          stopTarget.kind === "workflow"
            ? gt`Could not stop workflow`
            : gt`Could not stop subagent`,
      });
    }
  };

  const subagentTiming =
    subagentStatus === null
      ? null
      : toSubagentElapsedInput({
          status: subagentStatus,
          startedAt:
            reconciledSubagent !== null
              ? reconciledSubagent.startedAt
              : (timingSource?.activityRunStartedAt ?? timingSource?.latestRunStartedAt ?? null),
          completedAt: subagentRunning
            ? null
            : reconciledSubagent !== null
              ? reconciledSubagent.completedAt
              : (timingSource?.latestRunCompletedAt ?? null),
        });
  const showSubagentElapsed =
    subagentTiming !== null && deriveSubagentElapsedMs(subagentTiming, 0) !== null;

  const subagentTitle =
    thread === null
      ? matchedSubagent?.title
        ? formatSubagentDisplayTitle(matchedSubagent.title)
        : gt`Subagent`
      : formatSubagentDisplayTitle(thread.title);
  const remoteSubagentEnvironmentLabel = !sameEnvironmentAsParent
    ? (peerEnvironment?.label ?? matchedSubagent?.remoteChild?.label ?? null)
    : null;
  const remoteLabel = remoteSubagentEnvironmentLabel ? (
    <span data-privacy="project">{remoteSubagentEnvironmentLabel}</span>
  ) : null;
  const subagentElapsedEnvironmentId =
    reconciledSubagent !== null && reconciledSubagent === matchedSubagent
      ? ownerParentRef.environmentId
      : threadEnvironmentId;
  const peerTitle = thread?.title ?? gt`Thread`;

  return (
    <div
      data-side-chat-pane={threadId}
      data-testid="side-thread-pane"
      tabIndex={paneFocused || thread === null || renderState === "missing" ? -1 : undefined}
      onFocus={(event) => {
        if (event.target === event.currentTarget) setPaneFocused(true);
      }}
      onBlur={(event) => {
        // Switching windows blurs the pane too, but it stays the active element.
        if (event.currentTarget.ownerDocument.activeElement !== event.currentTarget)
          setPaneFocused(false);
      }}
      className="flex h-full min-h-0 flex-col outline-none"
    >
      {isSideChat ? (
        <div
          data-surface-subheader
          className="flex h-8 shrink-0 items-center justify-between gap-1.5 border-b border-border/60 px-2"
        >
          <SharedTooltipTrigger
            render={
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted/70 px-2 py-0.5 text-2xs text-muted-foreground">
                <LockKeyholeIcon className="size-3 shrink-0" aria-hidden />
                {t("Read only")}
              </span>
            }
            label={t("Files may change while the main thread works.")}
            side="bottom"
          />
          <div className="ms-auto flex shrink-0 items-center gap-1">
            <SharedTooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("Continue in isolated worktree")}
                  disabled={!canOperate || !thread || !mergeRun || continuing}
                  onClick={() => void continueTask()}
                >
                  <GitForkIcon />
                </Button>
              }
              label={t(
                mergeRun ? "Continue in isolated worktree" : "Available after a finished reply.",
              )}
              side="bottom"
            />
            <SharedTooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="xs"
                  aria-disabled={bringBackBlockedReason !== null || bringingBack || undefined}
                  onClick={() => void bringBack()}
                >
                  <T>Bring back</T>
                </Button>
              }
              label={
                bringBackBlockedReason ?? gt`Adds this side chat to the main thread's next message.`
              }
              side="bottom"
            />
            <SharedTooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="xs"
                  aria-disabled={!canAddToChat || undefined}
                  onClick={addToChat}
                >
                  {t("Add to chat")}
                </Button>
              }
              label={
                !sameEnvironmentAsParent
                  ? gt`Only available when opened beside a thread on the same machine.`
                  : canAddToChat
                    ? t("Adds a link to this side chat to the main thread's draft.")
                    : t("Available after the first message.")
              }
              side="bottom"
            />
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Delete side chat`}
              disabled={!canOperate || shell === null || deleting}
              onClick={() => void deleteSideChat()}
            >
              <Trash2Icon />
            </Button>
          </div>
        </div>
      ) : isPeerThread ? (
        <SubagentPaneHeader
          title={peerTitle}
          meta={
            peerEnvironment?.label || peerProject?.title || peerBranch ? (
              <SharedTooltipTrigger
                side="bottom"
                label={
                  <span className="inline-flex items-center gap-1">
                    {peerEnvironment?.label ? (
                      <span data-privacy="project">{peerEnvironment.label}</span>
                    ) : null}
                    {peerEnvironment?.label && peerProject?.title ? (
                      <span aria-hidden className="opacity-60">
                        ·
                      </span>
                    ) : null}
                    {peerProject?.title ? (
                      <span data-privacy="project">{peerProject.title}</span>
                    ) : null}
                    {(peerEnvironment?.label || peerProject?.title) && peerBranch ? (
                      <span aria-hidden className="opacity-60">
                        ·
                      </span>
                    ) : null}
                    {peerBranch ? (
                      <span
                        data-privacy={isSensitiveBranchName(peerBranch) ? "title" : undefined}
                        className="font-mono"
                      >
                        {peerBranch}
                      </span>
                    ) : null}
                  </span>
                }
                render={
                  <span className="inline-flex min-w-0 shrink-[2] items-center gap-1 text-2xs text-muted-foreground">
                    {peerEnvironment?.label ? (
                      <span data-privacy="project" className="min-w-0 truncate">
                        {peerEnvironment.label}
                      </span>
                    ) : null}
                    {peerEnvironment?.label && peerProject?.title ? (
                      <span aria-hidden className="shrink-0 opacity-50">
                        ·
                      </span>
                    ) : null}
                    {peerProject?.title ? (
                      <span data-privacy="project" className="min-w-0 truncate">
                        {peerProject.title}
                      </span>
                    ) : null}
                    {peerBranch ? (
                      <span className="inline-flex min-w-0 items-center gap-0.5 rounded bg-muted/60 px-1 py-0.5 font-mono text-2xs/none text-muted-foreground">
                        <GitBranchIcon className="size-2.5 shrink-0 opacity-75" aria-hidden />
                        <span
                          data-privacy={isSensitiveBranchName(peerBranch) ? "title" : undefined}
                          className="min-w-0 truncate"
                        >
                          {peerBranch}
                        </span>
                      </span>
                    ) : null}
                  </span>
                }
              />
            ) : null
          }
          onOpenDiff={
            peerCanOpenDiff
              ? () => useRightPanelStore.getState().openThreadDiff(parentRef, threadRef)
              : undefined
          }
          onSwapWithMainView={
            thread !== null && thread.deletedAt == null && !poppedOut && canSwapWithMainView
              ? props.onSwapWithMainView
              : undefined
          }
          onOpenInMainView={thread !== null && !poppedOut ? props.onOpenInMainView : undefined}
          onClose={props.onClose}
          leading={
            <ThreadRelationshipIcon
              driver={subagentDriver}
              provider={subagentProvider}
              status={peerStatus}
              fallbackIcon={MessageSquareIcon}
            />
          }
          trailing={
            peerShowStatusLabel && peerStatus !== null ? (
              <span className="flex shrink-0 items-center gap-1 text-2xs tabular-nums text-muted-foreground">
                <span className={peerStatus === "attention" ? "text-warning" : "text-info"}>
                  {threadRelationshipStatusLabel(peerStatus, m)}
                </span>
              </span>
            ) : null
          }
        />
      ) : isSubagent ? (
        <SubagentPaneHeader
          title={subagentTitle}
          meta={
            remoteLabel ? (
              <span className="min-w-0 max-w-28 shrink truncate text-2xs text-muted-foreground">
                <T>
                  on <Var>{remoteLabel}</Var>
                </T>
              </span>
            ) : undefined
          }
          onBackToSubagents={props.onBackToSubagents}
          onOpenInMainView={thread !== null && !poppedOut ? props.onOpenInMainView : undefined}
          onClose={props.onClose}
          leading={
            <ThreadRelationshipIcon
              driver={subagentDriver}
              provider={subagentProvider}
              status={subagentStatus}
            />
          }
          trailing={
            <>
              {subagentStatus !== null ? (
                <span className="flex shrink-0 items-center gap-1 text-2xs tabular-nums text-muted-foreground">
                  <span
                    className={
                      subagentRunning
                        ? "text-info"
                        : subagentStatus === "failed"
                          ? "text-destructive"
                          : undefined
                    }
                  >
                    {threadRelationshipStatusLabel(subagentStatus, m)}
                  </span>
                  {showSubagentElapsed && subagentTiming !== null ? (
                    <>
                      <span aria-hidden>·</span>
                      <AgentElapsed
                        environmentId={subagentElapsedEnvironmentId}
                        agent={subagentTiming}
                        compact
                      />
                    </>
                  ) : null}
                </span>
              ) : null}
              {stopTarget !== null ? (
                <SharedTooltipTrigger
                  render={
                    <Button
                      variant="ghost-muted"
                      size="icon-xs"
                      aria-label={
                        stopTarget.kind === "workflow"
                          ? gt`Stop entire workflow`
                          : gt`Stop subagent`
                      }
                      disabled={stopping}
                      onClick={() => void stopSubagent()}
                    >
                      {stopping ? (
                        <Spinner size="xs" />
                      ) : (
                        <SquareIcon className="size-3 fill-current text-destructive" />
                      )}
                    </Button>
                  }
                  label={
                    stopTarget.kind === "workflow" ? (
                      <T>Stop entire workflow</T>
                    ) : (
                      <T>Stop subagent</T>
                    )
                  }
                  side="bottom"
                />
              ) : null}
            </>
          }
        />
      ) : (
        <SubagentPaneHeader
          title={gt`Thread`}
          onClose={props.onClose}
          leading={<MessageSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />}
        />
      )}
      {renderState === "missing" ? (
        <p className="p-3 text-xs text-muted-foreground">
          {isSideChat ? (
            <T>This side chat was deleted.</T>
          ) : (
            <T>This thread is no longer available.</T>
          )}
        </p>
      ) : loadFailure !== null && thread === null ? (
        <p className="p-3 text-xs text-muted-foreground">
          <T>Could not load this thread</T>
        </p>
      ) : (renderState === "loading" || renderState === "failed") &&
        thread === null ? null : poppedOut ? (
        <PoppedOutThreadState threadRef={threadRef} />
      ) : (
        <BackgroundThreadContext value>
          <ComposerHandleContext value={null}>
            <div ref={keepFocusInPane} className="contents">
              <ChatView
                environmentId={threadEnvironmentId}
                threadId={threadId}
                routeKind="server"
                embedded={props.parentPanel}
              />
            </div>
          </ComposerHandleContext>
        </BackgroundThreadContext>
      )}
    </div>
  );
}
