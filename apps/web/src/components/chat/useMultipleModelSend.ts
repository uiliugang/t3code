import { msg, useMessages } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import {
  type AgentSnapshot,
  type EnvironmentId,
  CommandId,
  type ModelComparison,
  type ModelSelection,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useNavigate } from "@tanstack/react-router";
import { newMessageId, newThreadId, randomUUID } from "~/lib/utils";
import { collapseExpandedComposerCursor } from "../../composer-logic";
import {
  type ComposerThreadTarget,
  composerDraftHasUserContent,
  type DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { releaseDraftAttachments } from "../../lib/attachmentUploadQueue";
import { localizedBotName } from "../../lib/bot";
import { applyDraftBotSupervision } from "../../lib/botSupervisionUpdates";
import { applyDraftScratchTags } from "../../lib/draftScratchTags";
import type { buildMessageContext } from "../../lib/composerContextRecords";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useRightPanelStore } from "../../rightPanelStore";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { DEFAULT_INTERACTION_MODE } from "../../types";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  boundAttachmentIds,
  type ComposerSendSnapshot,
  deriveComposerSendTitle,
  type makeThreadErrorSetter,
  withMessageContext,
} from "../ChatView.logic";
import {
  draftFanoutSelectionsAtom,
  draftSendState,
  type MultipleModelTarget,
  type prepareTurnAttachments,
  restoreComposerDraft,
  startFanoutThread,
} from "./chatViewSend";
import type { useLocalDispatchState } from "./useLocalDispatchState";

interface RetryBatch {
  readonly key: string;
  readonly batch: ModelComparison;
  // A lost claim response must replay with the same id for that candidate and attempt.
  readonly requestId: string;
  // Retrying one candidate stays in the original multi-model send batch.
  readonly fanoutBatchId: string;
}

// Only a restored set of failed selections can resume a batch. Picking models again starts a fresh one.
const retryBatches = new WeakMap<ReadonlyArray<ModelSelection>, RetryBatch>();

interface MultipleModelSendInput {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly draftId: DraftId | null;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly composerRef: ComposerHandleRef;
  readonly promptRef: { current: string };
  readonly runtimeMode: RuntimeMode;
  readonly startFromOrigin: boolean;
  readonly worktreeRepositories: ReadonlyArray<{ readonly path: string }> | undefined;
  readonly resetLocalDispatch: ReturnType<typeof useLocalDispatchState>["resetLocalDispatch"];
  readonly setThreadError: ReturnType<typeof makeThreadErrorSetter>;
}

/**
 * Starts one background thread per selected model, each in its own worktree. Failed models
 * stay selected and the prompt comes back, either straight into this composer or, when the
 * user has moved on, through a "Restore prompt" toast.
 */
export function useMultipleModelSend(input: MultipleModelSendInput) {
  const m = useMessages();
  const t = useUiTranslation();
  const {
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    draftId,
    composerDraftTarget,
    composerRef,
    promptRef,
    runtimeMode,
    startFromOrigin,
    worktreeRepositories,
    resetLocalDispatch,
    setThreadError,
  } = input;
  const navigate = useNavigate();
  const createComparison = useAtomCommand(threadEnvironment.createModelComparison, {
    reportFailure: false,
  });
  const comparisonAction = useAtomCommand(threadEnvironment.actOnModelComparison, {
    reportFailure: false,
  });
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const clearComposerDraftContent = useComposerDraftStore((store) => store.clearComposerContent);
  const fanoutSelectionsAtom = draftFanoutSelectionsAtom(routeThreadKey);
  const { sendInFlight: sendInFlightRef, uncertainSubmissions: uncertainSubmissionsRef } =
    draftSendState(routeThreadKey);

  return async ({
    composerSessionId,
    threadId,
    project,
    branch,
    selections,
    targets,
    sendSnapshot,
    createdAt,
    attachmentsPromise,
    usesAttachmentUploads,
    readFileBlockReason,
    buildOutgoingMessageContext,
    isCurrentSend,
    draftChangedDuringPreparation,
    draftAgentSnapshot,
  }: {
    readonly composerSessionId: import("@t3tools/contracts").AuthSessionId | undefined;
    readonly threadId: ThreadId;
    readonly project: EnvironmentProject;
    readonly branch: string;
    readonly selections: ReadonlyArray<ModelSelection>;
    readonly targets: ReadonlyArray<MultipleModelTarget>;
    readonly sendSnapshot: ComposerSendSnapshot;
    readonly createdAt: string;
    readonly attachmentsPromise: ReturnType<typeof prepareTurnAttachments>;
    readonly usesAttachmentUploads: boolean;
    readonly readFileBlockReason: () => string | null;
    readonly buildOutgoingMessageContext: (
      attachmentIds: ReadonlyArray<string>,
    ) => ReturnType<typeof buildMessageContext>;
    /** False once a newer send from this composer started. */
    readonly isCurrentSend: () => boolean;
    readonly draftChangedDuringPreparation: () => boolean;
    readonly draftAgentSnapshot?: AgentSnapshot | null | undefined;
  }) => {
    const { attachments: attachmentsSnapshot } = sendSnapshot;
    const failedSelections: ModelSelection[] = [];
    let recovery: RetryBatch | null = null;
    let clearedDraft = false;
    let releasedComposer = false;
    let canRestoreDraft = () => false;
    let startedCount = 0;
    // Anything thrown here (an attachment the server can no longer take)
    // fails every selection; the draft restore below still runs.
    const sendResult = await settlePromise(async () => {
      const attachments = await attachmentsPromise;
      if (draftChangedDuringPreparation())
        throw new Error(t("Draft changed while preparing this message. Review it and send again."));
      const fileBlockReason = readFileBlockReason();
      if (fileBlockReason !== null) throw new Error(fileBlockReason);
      const context = buildOutgoingMessageContext(
        boundAttachmentIds(attachments, attachmentsSnapshot),
      );
      const title = deriveComposerSendTitle(sendSnapshot, m);
      const draftSession = draftId
        ? useComposerDraftStore.getState().getDraftSession(draftId)
        : undefined;
      const draftBotSupervision = draftSession?.botSupervision;
      const draftInitialScratchTagIds = draftSession?.initialScratchTagIds;
      const key = JSON.stringify([
        environmentId,
        project.id,
        branch,
        startFromOrigin,
        worktreeRepositories,
        sendSnapshot.messageText,
        context?.records.map((record) => record.contextId),
        attachmentsSnapshot.map((attachment) => attachment.id),
      ]);
      const submitted = appAtomRegistry.get(fanoutSelectionsAtom);
      const restored = submitted ? retryBatches.get(submitted) : undefined;
      const isEnabled = () =>
        appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId))
          ?.modelComparisonEnabled === true;
      const retrying = isEnabled() && restored?.key === key;
      const fanoutBatchId = retrying && restored ? restored.fanoutBatchId : randomUUID();
      let comparison: ModelComparison | null = retrying ? restored.batch : null;
      const owner = scopeThreadRef(environmentId, threadId);
      const retryKeyFor = (target: MultipleModelTarget) =>
        JSON.stringify([
          routeThreadKey,
          target.selection.instanceId,
          target.selection.model,
          sendSnapshot.messageText,
          context?.records.map((record) => record.contextId) ?? [],
        ]);
      if (
        isEnabled() &&
        !retrying &&
        targets.length >= 2 &&
        !targets.some((target) => uncertainSubmissionsRef.current.has(retryKeyFor(target)))
      ) {
        const created = await createComparison({
          environmentId,
          input: {
            projectId: project.id,
            task: sendSnapshot.messageText || title,
            branch,
            startFromOrigin,
            ...(worktreeRepositories ? { repositories: worktreeRepositories } : {}),
            candidates: targets.map((target) => ({
              threadId: newThreadId(),
              messageId: newMessageId(),
              selection: target.selection,
            })),
          },
        });
        if (created._tag === "Failure") throw squashAtomCommandFailure(created);
        comparison = created.value;
        if (
          draftChangedDuringPreparation() ||
          submitted !== appAtomRegistry.get(fanoutSelectionsAtom) ||
          !isEnabled()
        ) {
          await Promise.all(
            comparison.candidates.map((candidate) =>
              comparisonAction({
                environmentId,
                input: {
                  type: "receipt",
                  threadId: candidate.threadId,
                  attempt: candidate.attempt,
                  outcome: "failed",
                },
              }),
            ),
          );
          throw new Error(
            t("Draft changed while preparing this message. Review it and send again."),
          );
        }
        if (currentRouteThreadKeyRef.current === routeThreadKey)
          useRightPanelStore.getState().openComparison(owner, comparison.id);
      }
      const batch = comparison;
      const failedIds = new Set<ThreadId>();
      clearComposerDraftContent(composerDraftTarget);
      if (currentRouteThreadKeyRef.current === routeThreadKey) {
        promptRef.current = "";
        composerRef.current?.resetCursorState();
      }
      clearedDraft = true;
      const clearedDraftSnapshot = useComposerDraftStore
        .getState()
        .getComposerDraft(composerDraftTarget);
      const submittedSelections = appAtomRegistry.get(fanoutSelectionsAtom);
      canRestoreDraft = () =>
        currentRouteThreadKeyRef.current === routeThreadKey &&
        isCurrentSend() &&
        useComposerDraftStore.getState().getComposerDraft(composerDraftTarget) ===
          clearedDraftSnapshot &&
        appAtomRegistry.get(fanoutSelectionsAtom) === submittedSelections;
      setThreadError(threadId, null);
      const starts = Promise.all(
        targets.map(async (target) => {
          const retryKey = retryKeyFor(target);
          const candidate = batch?.candidates.find(
            (item) =>
              item.selection.instanceId === target.selection.instanceId &&
              item.selection.model === target.selection.model,
          );
          const attempt = (candidate?.attempt ?? 0) + (retrying ? 1 : 0);
          const uncertain = uncertainSubmissionsRef.current.has(retryKey);
          if (candidate && retrying && !uncertain) {
            const claim = await comparisonAction({
              environmentId,
              input: {
                type: "retry",
                threadId: candidate.threadId,
                attempt: candidate.attempt,
                requestId: restored.requestId,
              },
            });
            if (claim._tag === "Failure") {
              setThreadError(
                threadId,
                thrownErrorMessage(squashAtomCommandFailure(claim), m) ??
                  m(msg("Check the existing thread before retrying.")),
              );
              return false;
            }
          }
          let reason = "";
          const started = await startFanoutThread({
            retryKey,
            ...(candidate ? { threadId: candidate.threadId } : {}),
            onFailure: (_, message) => {
              reason = message;
            },
            model: target.selection.model,
            uncertainSubmissions: uncertainSubmissionsRef.current,
            start: async (targetThreadId) => {
              const applied = await applyDraftBotSupervision(
                environmentId,
                targetThreadId,
                draftBotSupervision,
              );
              // Never block or lose a fanout thread because the supervision write failed.
              if (
                applied !== null &&
                applied.result._tag === "Failure" &&
                !isAtomCommandInterrupted(applied.result)
              ) {
                toastManager.add(
                  stackedThreadToast({
                    type: "warning",
                    title: m(
                      msg`Failed to update ${{ name: localizedBotName(applied.botName, m) }} supervision`,
                    ),
                    description:
                      thrownErrorMessage(squashAtomCommandFailure(applied.result), m) ?? undefined,
                  }),
                );
              }
              const result = await startThreadTurn({
                environmentId,
                input: {
                  composerSessionId,
                  threadId: targetThreadId,
                  ...(candidate
                    ? { commandId: CommandId.make(`comparison:${candidate.threadId}:${attempt}`) }
                    : {}),
                  message: {
                    messageId: candidate?.messageId ?? newMessageId(),
                    role: "user",
                    attachments,
                    ...withMessageContext({
                      text: target.text,
                      context,
                    }),
                  },
                  modelSelection: target.selection,
                  titleSeed: title,
                  runtimeMode,
                  interactionMode: DEFAULT_INTERACTION_MODE,
                  bootstrap: {
                    createThread: {
                      fanoutBatchId,
                      projectId: project.id,
                      title,
                      modelSelection: target.selection,
                      runtimeMode,
                      interactionMode: DEFAULT_INTERACTION_MODE,
                      branch,
                      worktreePath: null,
                      createdAt: createdAt,
                      ...(draftAgentSnapshot ? { agent: draftAgentSnapshot } : {}),
                    },
                    prepareWorktree: {
                      projectCwd: project.workspaceRoot,
                      baseBranch: branch,
                      requireWorktree: true,
                      startFromOrigin: batch ? false : startFromOrigin,
                      ...(batch ? { pinnedCommits: batch.baselines } : {}),
                      ...(worktreeRepositories ? { repositories: worktreeRepositories } : {}),
                    },
                    runSetupScript: true,
                  },
                  createdAt: createdAt,
                },
              });
              if (
                result._tag === "Success" &&
                project.isScratch &&
                draftInitialScratchTagIds !== undefined &&
                draftInitialScratchTagIds.length > 0
              ) {
                void applyDraftScratchTags(
                  environmentId,
                  targetThreadId,
                  draftInitialScratchTagIds,
                );
              }
              return result;
            },
            openThread: (threadId) =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
              }),
          });
          if (candidate && !uncertain) {
            if (!started) failedIds.add(candidate.threadId);
            await comparisonAction({
              environmentId,
              input: {
                type: "receipt",
                threadId: candidate.threadId,
                attempt,
                outcome: started
                  ? "started"
                  : uncertainSubmissionsRef.current.has(retryKey)
                    ? "uncertain"
                    : "failed",
                ...(reason ? { reason: reason.slice(0, 1024) } : {}),
              },
            });
          }
          return started;
        }),
      );
      sendInFlightRef.current = false;
      resetLocalDispatch();
      releasedComposer = true;
      const results = await starts;
      results.forEach((started, index) => {
        if (started) startedCount += 1;
        else failedSelections.push(targets[index]!.selection);
      });
      if (retrying && failedSelections.length === 0 && submitted) retryBatches.delete(submitted);
      if (batch && failedSelections.length) {
        if (
          !retrying &&
          failedIds.size === targets.length &&
          targets.every((target) => !uncertainSubmissionsRef.current.has(retryKeyFor(target)))
        ) {
          useRightPanelStore.getState().closeSurface(owner, `model-comparison:${batch.id}`);
        } else {
          recovery = {
            key,
            requestId: retrying ? restored.requestId : randomUUID(),
            fanoutBatchId,
            batch: {
              ...batch,
              candidates: batch.candidates.map((candidate) =>
                retrying && failedIds.has(candidate.threadId)
                  ? { ...candidate, attempt: candidate.attempt + 1 }
                  : candidate,
              ),
            },
          };
        }
      }

      if (startedCount > 0) {
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: t("Started {count} threads in background", { count: startedCount }),
          }),
        );
      }
      if (failedSelections.length === 0 && usesAttachmentUploads) {
        releaseDraftAttachments(attachmentsSnapshot);
      }
    });
    if (sendResult._tag === "Failure") {
      const error = squashAtomCommandFailure(sendResult);
      failedSelections.push(...selections);
      setThreadError(threadId, thrownErrorMessage(error, m) ?? m(msg("Failed to send messages.")));
    }
    const restoreFailedDraft = () => {
      if (recovery) retryBatches.set(failedSelections, recovery);
      appAtomRegistry.set(fanoutSelectionsAtom, failedSelections);
      if (clearedDraft) {
        restoreComposerDraft(composerDraftTarget, sendSnapshot);
        if (composerRef.current && currentRouteThreadKeyRef.current === routeThreadKey) {
          promptRef.current = sendSnapshot.draftText;
          composerRef.current.resetCursorState({
            cursor: collapseExpandedComposerCursor(
              sendSnapshot.draftText,
              sendSnapshot.draftText.length,
            ),
            prompt: sendSnapshot.draftText,
            detectTrigger: true,
          });
        }
      }
    };
    if (failedSelections.length > 0) {
      if (canRestoreDraft() && composerRef.current) {
        restoreFailedDraft();
      } else if (clearedDraft) {
        const recoveryToastId = toastManager.add(
          stackedThreadToast({
            type: "error",
            title: t("A background prompt could not be sent"),
            description: t(
              "Your newer draft is unchanged. Restore the failed prompt when this composer is empty.",
            ),
            timeout: 0,
            actionProps: {
              children: t("Restore prompt"),
              onClick: () => {
                if (
                  !draftId ||
                  !useComposerDraftStore.getState().getDraftSession(draftId) ||
                  sendInFlightRef.current ||
                  composerDraftHasUserContent(
                    useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
                  )
                ) {
                  toastManager.update(recoveryToastId, {
                    description: t(
                      "Return to the original draft and send or clear its current prompt before restoring.",
                    ),
                  });
                  return;
                }
                restoreFailedDraft();
                void navigate({ to: "/draft/$draftId", params: { draftId } });
                toastManager.close(recoveryToastId);
              },
            },
          }),
        );
      }
    }
    if (!releasedComposer) {
      sendInFlightRef.current = false;
      resetLocalDispatch();
    }
  };
}
