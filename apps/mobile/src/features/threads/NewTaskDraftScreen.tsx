import { checkMobilePresetSend } from "./mobilePresetSend";
import { createWorktreeWhileTyping } from "@t3tools/client-runtime/state/vcs";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { DraftEnvironmentControl } from "./DraftEnvironmentControl";
import { NativeScrollEdgeEffectsContext } from "../../native/NativeScrollViewMarker";
import { DraftThreadHeader } from "./DraftThreadHeader";
import { useComposerAttachmentActions } from "../../state/use-composer-attachment-actions";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";
import { submittedThreadParams } from "./thread-route-state";
import { ThreadScreenBinding, ThreadScreenFallback } from "./ThreadScreenHost";
import { draftThreadShell } from "./draft-thread-shell";
import { useRememberThreadProject } from "./useRememberThreadProject";
import { scopedProjectKey } from "../../lib/scopedEntities";
import { connectionTone } from "../connection/connectionTone";
import { runtimeConnectionErrorText } from "../connection/environmentStatusText";
import { AppBar } from "../../components/ui/AppBar";
import { ThreadId } from "@t3tools/contracts";

import * as Dialog from "../../components/ui/Dialog";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  CommonActions,
  StackActions,
  useIsFocused,
  useNavigation,
  usePreventRemove,
  useRoute,
} from "@react-navigation/native";
import { type ComponentProps, type ReactNode, useEffect, useRef, useState } from "react";
import { Platform, Pressable, View } from "react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { KeyboardController, KeyboardStickyView } from "react-native-keyboard-controller";

import * as Haptics from "expo-haptics";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  resolveEnvironmentMachineKind,
  workspaceConfigRequiresMultipleRoots,
} from "@t3tools/contracts";

import { ComposerEditor, type ComposerEditorHandle } from "../../components/ComposerEditor";
import { composerContextImportsAtom } from "../../state/use-composer-drafts";
import { abortComposerDraftOperations } from "../../state/composerDraftOperations";
import { composerContextSendBlockReason } from "../../lib/composerContext";
import { localizedBotName } from "../bot/bot.logic";

import {
  composerAttachmentUploadBlockReason,
  composerAttachmentsStillUploading,
  composerAttachmentUploadsAtom,
} from "../../state/composer-attachment-uploads";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { threadContextsOutsideEnvironment } from "@t3tools/shared/composerContextReferences";

import { makeTurnCommandMetadata } from "../../lib/commandMetadata";

import {
  clearComposerDraftContent,
  flushComposerDrafts,
  getComposerDraftSnapshot,
  setComposerDraftInitialScratchTagIds,
  updateComposerDraftSettings,
  scheduleUnusedComposerAttachmentCleanup,
  useComposerDraft,
} from "../../state/use-composer-drafts";
import { useMergedTagRegistry } from "../../state/tags";
import {
  isMultiRootProject,
  resolveProjectRepositoryKeys,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  compareTags,
  getTagsForRepositoryKeys,
  resolveActiveCanonicalTagIds,
} from "@t3tools/client-runtime/state/tags";
import type { TagEntity, TagId } from "@t3tools/contracts";
import { DraftScratchTagSheet } from "../tags/ScratchThreadTagSheet";
import { TagGlyph } from "../tags/TagGlyph";
import { useEnvironmentServerConfig, useProjects } from "../../state/entities";
import { shownConnectionPhaseAtom } from "../../state/threads";
import { readNewThreadProject } from "../../state/new-thread-project";
import { useProjectClone } from "../../state/projectClones";
import { projectEnvironment } from "../../state/projects";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProjectCloneBanner } from "./ProjectCloneBanner";
import {
  describeUnavailableModelSelection,
  isModelSelectionUnavailable,
  resolveSelectableModelSelection,
} from "../../lib/modelOptions";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import {
  useRemoteConnections,
  useRemoteEnvironmentRuntime,
} from "../../state/use-remote-environment-registry";
import { useNewTaskFlow } from "./new-task-flow-provider";
import {
  nextEnvironmentId,
  useHardwareKeyboardCommand,
} from "../keyboard/hardwareKeyboardCommands";
import { resolveProjectThreadCreationBranch } from "./projectThreadCreationValidation";
import { resolveDraftProjectSelection } from "./new-task-project-selection";
import {
  resolveNewTaskBranchLabel,
  resolveNewTaskWorkspaceLabel,
} from "./new-task-context-presentation";
import {
  handedShareIdAtom,
  incomingShareImports,
  noHandedShareIdAtom,
  useIncomingShare,
} from "../sharing/IncomingShareProvider";
import { idleShareFlagAtom, idleShareImportPhaseAtom } from "./incomingShareImport";
import { newTaskFlowKey } from "./new-task-flow-state";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { ConnectionStatusDot } from "../connection/ConnectionStatusDot";
import { appAtomRegistry } from "../../state/atom-registry";
import { vcsEnvironment } from "../../state/vcs";
import { mobilePreferencesAtom } from "../../state/preferences";

import { cn } from "../../lib/cn";
import { BotPetIcon } from "../bot/BotPetIcon";
import { useEffectiveBotPetStyle } from "../../state/bot";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { environmentSession, readEnvironmentScope, useEnvironmentScope } from "../../state/session";

// Below this (keyboard up on iPad, phone landscape) the hero cannot fit above the composer,
// so the project and environment pickers move into the composer controls instead.
const SHORT_DRAFT_VIEWPORT_HEIGHT = 380;
const NO_CONNECTION_PHASE_ATOM = Atom.make(undefined);

function NewTaskWorkspaceIcon(props: {
  readonly workspaceMode: "local" | "worktree";
  readonly worktreePath: string | null;
  readonly size: number;
}) {
  if (props.workspaceMode === "local" && props.worktreePath === null) {
    return (
      <SymbolView
        name="folder"
        size={props.size}
        tintColorClassName="accent-icon"
        type="monochrome"
      />
    );
  }

  const boxSize = (14 * props.size) / 16;
  return (
    <View
      className="size-4"
      style={Platform.OS === "android" ? { width: boxSize, height: boxSize } : undefined}
    >
      <SymbolView
        name="folder"
        size={props.size}
        tintColorClassName="accent-icon"
        type="monochrome"
      />
      <View
        className="absolute -right-1 -bottom-1"
        style={
          Platform.OS === "android" ? { right: -boxSize / 4, bottom: -boxSize / 4 } : undefined
        }
      >
        <SymbolView
          name="arrow.triangle.branch"
          size={Math.round((9 * props.size) / 16)}
          tintColorClassName="accent-icon"
          type="monochrome"
        />
      </View>
    </View>
  );
}

function DraftContextChip(props: {
  readonly accessibilityLabel?: string;
  readonly accessibilityHint?: string;
  readonly disabled?: boolean;
  readonly active?: boolean;
  readonly tone?: "warning";
  readonly icon?: ComponentProps<typeof SymbolView>["name"];
  readonly renderIcon?: (size: number) => ReactNode;
  readonly label: string;
  readonly suffix?: ReactNode;
  readonly chevronDirection?: "down" | "right";
  readonly showChevron?: boolean;
  readonly onPress: () => void;
}) {
  const iconSize = 14;
  const iconTintClassName = props.active
    ? "accent-screen"
    : props.tone === "warning"
      ? "accent-warning-foreground"
      : "accent-icon";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      accessibilityHint={props.accessibilityHint}
      accessibilityState={{ disabled: props.disabled, selected: props.active }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={cn(
        "min-h-[44px] min-w-[44px] max-w-full justify-center active:opacity-70 android:min-h-[48px] android:min-w-[48px]",
        props.disabled && "opacity-45",
      )}
    >
      <View
        className={cn(
          "min-h-[34px] max-w-full flex-row items-center gap-1.5 rounded-lg border px-2.5 py-1.5",
          props.active
            ? "border-foreground bg-foreground"
            : props.tone === "warning"
              ? "border-warning-border bg-warning"
              : "border-border-subtle bg-subtle",
        )}
      >
        {props.renderIcon ? (
          <View className="shrink-0 items-center justify-center">{props.renderIcon(iconSize)}</View>
        ) : props.icon ? (
          <SymbolView
            name={props.icon}
            size={iconSize}
            tintColorClassName={iconTintClassName}
            type="monochrome"
          />
        ) : null}
        <Text
          className={cn(
            "min-w-0 shrink text-xs font-t3-medium",
            props.active
              ? "text-screen"
              : props.tone === "warning"
                ? "text-warning-foreground"
                : "text-foreground",
          )}
          numberOfLines={1}
        >
          {props.label}
        </Text>
        {props.suffix}
        {props.showChevron === false ? null : (
          <SymbolView
            name={props.chevronDirection === "down" ? "chevron.down" : "chevron.right"}
            size={10}
            tintColorClassName={props.active ? "accent-screen" : "accent-icon-muted"}
            type="monochrome"
          />
        )}
      </View>
    </Pressable>
  );
}

export function NewTaskDraftScreen(props: {
  readonly initialProjectRef?: {
    readonly environmentId?: string;
    readonly projectId?: string;
    readonly branch?: string | null;
    readonly worktreePath?: string | null;
    readonly cloning?: boolean;
  };
  readonly draftId?: string;
  readonly incomingShareId?: string;
}) {
  const t = useUiTranslation();

  const gt = useGT();
  const m = useMessages();
  const [creationMetadata] = useState(makeTurnCommandMetadata);
  const [scratchTagSheetOpen, setScratchTagSheetOpen] = useState(false);
  const rawProjects = useProjects();
  const tagRegistry = useMergedTagRegistry();
  const flow = useNewTaskFlow();
  const projects = flow.projects;
  const routeDraftProjects = flow.routeDraftProjects;
  const draft = useComposerDraft(flow.draftKey);
  const navigation = useNavigation();
  const isFocused = useIsFocused();
  const goBack = useWorkspaceBackNavigation();
  const currentRoute = useRoute();
  const flowKey = newTaskFlowKey(currentRoute);
  const { getShare, isLoading: isIncomingShareInboxLoading } = useIncomingShare();
  const { projectScopes, selectedProject, selectedProjectKey, setProject } = flow;
  // selectedProject falls back to the environment's first project; remember only a chosen one.
  useRememberThreadProject(
    selectedProject &&
      selectedProjectKey === scopedProjectKey(selectedProject.environmentId, selectedProject.id)
      ? selectedProject
      : null,
  );
  const selectedProjectLabel = (() => {
    if (!selectedProject) return null;
    const scope = projectScopes.find((candidate) =>
      candidate.projectRefs.some(
        (ref) =>
          ref.environmentId === selectedProject.environmentId &&
          ref.projectId === selectedProject.id,
      ),
    );
    return scope?.title ?? selectedProject.title;
  })();
  const { onReconnectEnvironment } = useRemoteConnections();
  const environmentRuntime = useRemoteEnvironmentRuntime(selectedProject?.environmentId ?? null);
  const connectionState = environmentRuntime?.connectionState ?? "offline";
  const selectedEnvironmentServerConfig = useEnvironmentServerConfig(
    selectedProject?.environmentId ?? null,
  );
  const botPetStyle = useEffectiveBotPetStyle(
    selectedEnvironmentServerConfig?.settings.botPetStyle,
    selectedProject?.environmentId ?? null,
  );
  const environmentConnected = connectionState === "connected";
  const showsOffline =
    useAtomValue(
      selectedProject === null
        ? NO_CONNECTION_PHASE_ATOM
        : shownConnectionPhaseAtom(selectedProject.environmentId),
    ) !== "connected";
  const canOperate = useEnvironmentScope(
    selectedProject?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const canUpdateBotSettings = useEnvironmentScope(
    selectedProject?.environmentId ?? null,
    AuthSettingsWriteScope,
  );
  const { themeVariables } = useAppearancePreferences();
  const projectCloneState = useProjectClone(
    selectedProject
      ? { environmentId: selectedProject.environmentId, projectId: selectedProject.id }
      : null,
  );
  const projectClone = projectCloneState === "pending" ? null : projectCloneState;
  const awaitingKnownClone =
    projectCloneState === "pending" &&
    props.initialProjectRef?.cloning === true &&
    selectedProject !== null &&
    selectedProject.id === props.initialProjectRef.projectId &&
    selectedProject.environmentId === props.initialProjectRef.environmentId;
  const cloneBlocksStart =
    awaitingKnownClone || (projectClone !== null && projectClone.phase !== "done");
  const cancelProjectClone = useAtomCommand(sourceControlEnvironment.cancelProjectClone, {
    reportFailure: false,
  });
  const retryProjectClone = useAtomCommand(sourceControlEnvironment.retryProjectClone, {
    reportFailure: false,
  });
  const runCloneAction = async (
    title: string,
    action: () => Promise<AsyncResult.AsyncResult<unknown, unknown>>,
  ) => {
    const result = await action();
    if (AsyncResult.isFailure(result)) {
      const error = Cause.squash(result.cause);
      Dialog.alert(title, errorDisplayMessage(error, m) ?? gt`An error occurred.`);
    }
  };
  const deleteProject = useAtomCommand(projectEnvironment.delete, { reportFailure: false });
  const removeClonedProject = async () => {
    if (!selectedProject) return;
    const removed = selectedProject;
    const result = await deleteProject({
      environmentId: removed.environmentId,
      input: { projectId: removed.id },
    });
    if (AsyncResult.isFailure(result)) {
      const error = Cause.squash(result.cause);
      Dialog.alert(
        gt`Failed to remove project`,
        errorDisplayMessage(error, m) ?? gt`An error occurred.`,
      );
      return;
    }
    if (flow.getSelectedProjectKey() === scopedProjectKey(removed.environmentId, removed.id)) {
      navigation.dispatch(StackActions.replace("Home"));
    }
  };
  const uploadStates = useAtomValue(composerAttachmentUploadsAtom);
  const attachmentBlockReason = selectedProject
    ? composerAttachmentUploadBlockReason(
        {
          environmentId: selectedProject.environmentId,
          attachments: flow.attachments,
          connected: environmentConnected,
          serverConfig: selectedEnvironmentServerConfig,
          states: uploadStates,
        },
        m,
      )
    : null;
  const attachmentsUploading =
    environmentConnected &&
    selectedProject !== null &&
    composerAttachmentsStillUploading({
      environmentId: selectedProject.environmentId,
      attachments: flow.attachments,
      serverConfig: selectedEnvironmentServerConfig,
      states: uploadStates,
    });
  const queuesInsteadOfStarting = !environmentConnected || attachmentsUploading;
  const promptInputRef = useRef<ComposerEditorHandle>(null);
  const loadedBranchesProjectKeyRef = useRef<string | null>(null);
  const [isReturningToProjectPicker, setIsReturningToProjectPicker] = useState(false);
  const incomingShare = props.incomingShareId ? getShare(props.incomingShareId) : null;
  const requestedInitialProjectAvailable = Boolean(
    props.initialProjectRef?.environmentId &&
    props.initialProjectRef.projectId &&
    routeDraftProjects.some(
      (project) =>
        project.environmentId === props.initialProjectRef?.environmentId &&
        project.id === props.initialProjectRef?.projectId,
    ),
  );
  // A route naming a draft that is gone, or whose project is gone, also
  // returns to the picker; a draft that survives goes along with it.
  const unopenableRouteDraftKind =
    props.draftId !== undefined && flow.unopenableRouteDraft?.draftId === props.draftId
      ? flow.unopenableRouteDraft.kind
      : null;
  const lockedProjectMissing =
    !props.draftId &&
    !selectedProject &&
    flow.draftKey !== null &&
    (flow.hasSecuredKeys || flow.isImportingContext);
  const pickerDraftId = lockedProjectMissing
    ? flow.draftKey
    : unopenableRouteDraftKind === "pickProject"
      ? props.draftId
      : undefined;
  const isProjectPickerReturnActive =
    lockedProjectMissing ||
    (isReturningToProjectPicker && !requestedInitialProjectAvailable) ||
    unopenableRouteDraftKind !== null;
  const isIncomingShareAwaitingServerConfig = Boolean(
    incomingShare?.attachments.some((attachment) => attachment.type === "file") &&
    selectedEnvironmentServerConfig === null,
  );
  const routeImportedShare = useAtomValue(
    flowKey !== undefined && props.incomingShareId
      ? incomingShareImports.importedAtom(flowKey, props.incomingShareId)
      : idleShareFlagAtom,
  );
  const hasImportedIncomingShare = Boolean(
    props.incomingShareId &&
    (routeImportedShare ||
      (flow.draftKey &&
        getComposerDraftSnapshot(flow.draftKey).importedShareIds?.includes(props.incomingShareId))),
  );
  const isIncomingShareUnavailable = Boolean(
    props.incomingShareId &&
    !isIncomingShareInboxLoading &&
    !incomingShare &&
    !hasImportedIncomingShare,
  );
  // The route's share was prepared for the draft's initial project; a handed share joins whichever project is selected.
  const importTargetFor = (share: typeof incomingShare, requireInitialProject: boolean) => {
    if (flowKey === undefined || !flow.draftKey || !selectedProject || !share) return null;
    if (
      share.attachments.some((attachment) => attachment.type === "file") &&
      selectedEnvironmentServerConfig === null
    ) {
      return null;
    }
    const initialEnvironmentId = props.initialProjectRef?.environmentId;
    const initialProjectId = props.initialProjectRef?.projectId;
    if (
      requireInitialProject &&
      initialEnvironmentId &&
      initialProjectId &&
      (selectedProject.environmentId !== initialEnvironmentId ||
        selectedProject.id !== initialProjectId)
    ) {
      return null;
    }
    // A handed share that another project reserved stays in the inbox and resumes there.
    if (
      !requireInitialProject &&
      share.destination &&
      (selectedProject.environmentId !== share.destination.environmentId ||
        selectedProject.id !== share.destination.projectId)
    ) {
      return null;
    }
    return {
      flowKey,
      routeKey: currentRoute.key,
      draftKey: flow.draftKey,
      destination: {
        environmentId: String(selectedProject.environmentId),
        projectId: String(selectedProject.id),
      },
      shareId: share.id,
    };
  };
  const shareImportTarget = props.incomingShareId ? importTargetFor(incomingShare, true) : null;
  const handedShareId = useAtomValue(
    flowKey === undefined ? noHandedShareIdAtom : handedShareIdAtom(flowKey),
  );
  // A share handed to this open draft merges in once the route's own share has finished. Not while
  // submitting: the post-submit clear would drop content the queued message doesn't contain.
  const handedShareImportTarget =
    handedShareId && handedShareId !== props.incomingShareId && !incomingShare && !flow.submitting
      ? importTargetFor(getShare(handedShareId), false)
      : null;
  useAtomValue(
    handedShareImportTarget === null
      ? idleShareImportPhaseAtom
      : incomingShareImports.phaseAtom(handedShareImportTarget),
  );
  const shareImportPhase = useAtomValue(
    shareImportTarget === null
      ? idleShareImportPhaseAtom
      : incomingShareImports.phaseAtom(shareImportTarget),
  );
  // Locks on the route, not the target: the target turns null when server config
  // drops or the project stops matching, while the import keeps writing the draft.
  const isImportingShare = useAtomValue(
    flowKey === undefined ? idleShareFlagAtom : incomingShareImports.inFlightAtom(flowKey),
  );
  const isIncomingShareTransferPending = Boolean(
    incomingShare && shareImportPhase !== "cancelled" && !isIncomingShareAwaitingServerConfig,
  );
  // A failed import waits in a modal alert, and a cancel finishes its undo even
  // after the route leaves, so neither holds the route: the cancel can leave as
  // soon as it is done.
  const isIncomingShareHoldingRoute =
    isIncomingShareTransferPending &&
    shareImportPhase !== "failed" &&
    shareImportPhase !== "cancelling";
  const isComposerInteractionLocked =
    isIncomingShareTransferPending || flow.submitting || flow.isImportingContext;
  const { environments, selectedEnvironmentId, switchEnvironment, switchingToEnvironmentId } = flow;
  const isEnvironmentLocked = isComposerInteractionLocked || flow.hasSecuredKeys;
  const cycleEnvironment = () => {
    if (isEnvironmentLocked) return true;
    const next = nextEnvironmentId(environments, switchingToEnvironmentId ?? selectedEnvironmentId);
    if (next !== null) void switchEnvironment(next);
    return true;
  };
  const cycleEnvironmentCommands =
    isFocused && environments.length > 1 && !isEnvironmentLocked ? (["cycleHost"] as const) : [];
  useHardwareKeyboardCommand(cycleEnvironmentCommands, cycleEnvironment);
  const preventRemove =
    (isIncomingShareHoldingRoute && !isProjectPickerReturnActive) || flow.submitting;
  usePreventRemove(preventRemove, () => undefined);
  const isIncomingShareReady =
    !props.incomingShareId ||
    (hasImportedIncomingShare && !incomingShare) ||
    isIncomingShareUnavailable;
  const appliedInitialProjectKeyRef = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends the picker return once the project arrives, else replaces the route with the picker next frame
  useEffect(() => {
    if (isReturningToProjectPicker && requestedInitialProjectAvailable) {
      // oxlint-disable-next-line react/set-state-in-effect -- Ends the return-to-picker flow once the requested project arrives from the catalog.
      setIsReturningToProjectPicker(false);
    }
    if (!isProjectPickerReturnActive) {
      return;
    }
    // Wait for usePreventRemove to disable before replacing, or the transfer guard swallows the fallback.
    const frame = requestAnimationFrame(() => {
      navigation.dispatch(
        StackActions.replace("NewTaskProject", {
          incomingShareId: props.incomingShareId,
          draftId: pickerDraftId,
        }),
      );
    });
    return () => cancelAnimationFrame(frame);
  }, [
    isProjectPickerReturnActive,
    isReturningToProjectPicker,
    navigation,
    pickerDraftId,
    props.incomingShareId,
    requestedInitialProjectAvailable,
  ]);

  const lastInitialProjectRefRef = useRef(props.initialProjectRef);
  const initialPickerRef = useRef<"open" | "dismissed" | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies the route or catalog project to the draft once projects load, or opens the picker in the navigator
  useEffect(() => {
    if (props.draftId || lockedProjectMissing) {
      return;
    }
    if (lastInitialProjectRefRef.current !== props.initialProjectRef) {
      lastInitialProjectRefRef.current = props.initialProjectRef;
      appliedInitialProjectKeyRef.current = null;
    }
    const initialEnvironmentId = props.initialProjectRef?.environmentId;
    const initialProjectId = props.initialProjectRef?.projectId;
    const preferences = appAtomRegistry.get(mobilePreferencesAtom);
    const saved = AsyncResult.isSuccess(preferences) ? preferences.value : undefined;
    if (initialEnvironmentId && initialProjectId) {
      const directProject =
        routeDraftProjects.find(
          (project) =>
            project.environmentId === initialEnvironmentId && project.id === initialProjectId,
        ) ?? null;

      if (directProject) {
        // Apply the route project once or picker changes would immediately revert.
        const directProjectKey = `${directProject.environmentId}:${directProject.id}`;
        if (appliedInitialProjectKeyRef.current === directProjectKey) {
          return;
        }
        // setProject creates the draft, so it also runs when the fallback already shows this project.
        const showsDirectProject =
          flow.draftKey !== null &&
          selectedProject?.environmentId === directProject.environmentId &&
          selectedProject.id === directProject.id;
        if (props.initialProjectRef?.branch) {
          if (!showsDirectProject || !flow.draftKey) {
            setProject(directProject);
            return;
          }
          // Checkout completed before mount; local mode reuses it while worktree mode would create another.
          updateComposerDraftSettings(flow.draftKey, {
            workspaceSelection: {
              mode: "local",
              branch: props.initialProjectRef.branch,
              worktreePath: props.initialProjectRef.worktreePath ?? null,
              startFromOrigin: false,
            },
          });
        }
        appliedInitialProjectKeyRef.current = directProjectKey;
        if (showsDirectProject) return;
        setProject(directProject);
        return;
      }

      // If the route targeted a filtered-out internal Bot project (e.g. from a stale
      // lastThreadProject or opening New Task from Bot), recover onto an ordinary project.
      const targetedFilteredBotProject = rawProjects.some(
        (project) =>
          project.environmentId === initialEnvironmentId && project.id === initialProjectId,
      );
      if (targetedFilteredBotProject && !props.incomingShareId) {
        const directProjectKey = `${initialEnvironmentId}:${initialProjectId}`;
        if (appliedInitialProjectKeyRef.current === directProjectKey) {
          return;
        }
        const rememberedFallback =
          saved?.useLastProjectForNewThreads === false
            ? undefined
            : projects.find(
                (project) =>
                  project.environmentId === saved?.lastThreadProject?.environmentId &&
                  project.id === saved?.lastThreadProject?.projectId &&
                  project.archivedAt == null,
              );
        const fallbackProject =
          rememberedFallback ??
          projects.find(
            (project) =>
              project.environmentId === initialEnvironmentId && project.archivedAt == null,
          ) ??
          projects.find((project) => project.archivedAt == null) ??
          null;
        if (fallbackProject) {
          appliedInitialProjectKeyRef.current = directProjectKey;
          setProject(flow.hasSecuredKeys ? fallbackProject : readNewThreadProject(fallbackProject));
          return;
        }
      }

      // The route screen already waited for a share's environment, so its project is gone.
      if (projects.length > 0 || rawProjects.length > 0 || props.incomingShareId) {
        // oxlint-disable-next-line react/set-state-in-effect -- Route-driven project resolution starts the return-to-picker flow when no project matches.
        setIsReturningToProjectPicker(true);
      }
      return;
    }

    const selection = resolveDraftProjectSelection(
      selectedProjectKey,
      projects,
      pickableProjectGroups(projectScopes),
      {
        incomingShareId: props.incomingShareId,
        pickerClosed: initialPickerRef.current === "open" && isFocused,
        useLastProject: saved?.useLastProjectForNewThreads,
        lastProject: saved?.lastThreadProject,
      },
    );
    if (selection.kind === "preserve") {
      initialPickerRef.current = null;
      return;
    }
    if (selection.kind === "select") {
      setProject(flow.hasSecuredKeys ? selection.project : readNewThreadProject(selection.project));
      return;
    }
    if (selection.kind === "dismiss") {
      initialPickerRef.current = "dismissed";
      goBack();
      return;
    }
    // Open the first picker once; catalog updates must not push it again over a cancelled draft.
    if (initialPickerRef.current !== null) {
      return;
    }
    initialPickerRef.current = "open";
    navigation.dispatch(CommonActions.navigate("NewTaskProject"));
  }, [
    goBack,
    isFocused,
    projectScopes,
    projects,
    rawProjects,
    routeDraftProjects,
    flow.draftKey,
    flow.hasSecuredKeys,
    lockedProjectMissing,
    props.initialProjectRef,
    props.incomingShareId,
    props.draftId,
    navigation,
    selectedProject,
    selectedProjectKey,
    setProject,
  ]);

  const { loadBranches } = flow;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- requests the selected project's branch list from the server once per project
  useEffect(() => {
    if (!selectedProject) {
      loadedBranchesProjectKeyRef.current = null;
      return;
    }
    const projectKey = `${selectedProject.environmentId}:${selectedProject.id}`;
    if (loadedBranchesProjectKeyRef.current === projectKey) {
      return;
    }
    loadedBranchesProjectKeyRef.current = projectKey;
    loadBranches();
  }, [loadBranches, selectedProject]);

  const selectedEnvironmentLabel =
    flow.environments.find(
      (environment) => environment.environmentId === flow.selectedEnvironmentId,
    )?.environmentLabel ??
    flow.otherConnectedEnvironments.find(
      (environment) => environment.environmentId === flow.selectedEnvironmentId,
    )?.environmentLabel ??
    t("Environment");
  const availableCurrentBranchName =
    flow.availableBranches.find((branch) => branch.current)?.name ??
    flow.availableBranches.find((branch) => branch.isDefault)?.name ??
    null;
  const selectedBranchName = resolveProjectThreadCreationBranch({
    workspaceMode: flow.workspaceMode,
    selectedBranch:
      flow.selectedBranchName ??
      (flow.workspaceMode === "worktree" ? availableCurrentBranchName : null),
    currentCheckoutBranch: flow.currentCheckoutBranchName,
  });
  const selectedBranchLabel = resolveNewTaskBranchLabel(
    {
      branchName: selectedBranchName,
      startFromOrigin: flow.startFromOrigin,
      workspaceMode: flow.workspaceMode,
      pullRequestReference: flow.pullRequestReference,
    },
    m,
  );
  const workspaceLabel = resolveNewTaskWorkspaceLabel(
    {
      workspaceMode: flow.workspaceMode,
      worktreePath: flow.selectedWorktreePath,
    },
    m,
  );
  const showBranchLoading =
    environmentConnected && flow.branchesLoading && flow.availableBranches.length === 0;
  const changeDraft = (text: string) => {
    flow.setPrompt(text);
    if (
      draft.preset ||
      flow.workspaceMode !== "worktree" ||
      flow.pullRequestReference ||
      flow.tracksGitRepositories ||
      (flow.selectedProject != null && isMultiRootProject(flow.selectedProject))
    )
      return;
    createWorktreeWhileTyping(
      appAtomRegistry,
      vcsEnvironment,
      selectedEnvironmentServerConfig,
      flow.selectedProject,
      selectedBranchName,
      flow.startFromOrigin,
    );
  };

  const {
    onPickDraftMedia: handlePickMedia,
    onPickDraftFiles: handlePickFiles,
    onNativePasteImages: handleNativePasteImages,
    onNativePasteText: handleNativePasteText,
  } = useComposerAttachmentActions({
    draftKey: flow.draftKey,
    serverConfig: selectedEnvironmentServerConfig,
    locked: isComposerInteractionLocked,
  });

  const presetCheck = useRef<object | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel a pending preflight when the new-task route changes
  useEffect(() => {
    const key = flow.draftKey;
    return () => {
      if (key) presetCheck.current = null;
    };
  }, [flow.draftKey]);
  async function handleStart(): Promise<import("@t3tools/contracts").MessageId | null> {
    const selectedProject = flow.selectedProject;
    const draftKey = flow.draftKey;
    if (
      !selectedProject ||
      !draftKey ||
      flow.defaultModelUnavailable ||
      cloneBlocksStart ||
      !isIncomingShareReady ||
      isImportingShare ||
      isComposerInteractionLocked
    ) {
      return null;
    }
    if (
      environmentConnected &&
      !readEnvironmentScope(selectedProject.environmentId, AuthOrchestrationOperateScope)
    ) {
      return null;
    }
    const draft = getComposerDraftSnapshot(draftKey);
    if (appAtomRegistry.get(composerContextImportsAtom)[draftKey]) return null;
    const composerSessionId = appAtomRegistry.get(
      environmentSession.sessionStateValueAtom(selectedProject.environmentId),
    )?.sessionId;
    const modelSelection =
      resolveSelectableModelSelection(
        selectedEnvironmentServerConfig,
        draft.modelSelection ?? null,
        selectedProject.id,
      ) ?? flow.selectedModel;
    const workspaceSelection = flow.resolveWorkspaceSelection(draft.workspaceSelection);
    const workspaceMode = workspaceSelection.mode;
    const selectedBranchName = workspaceSelection.branch;
    const initialMessageText = draft.text.trim();

    if (
      attachmentBlockReason !== null ||
      !modelSelection ||
      (initialMessageText.length === 0 && draft.attachments.length === 0) ||
      flow.submitting ||
      (workspaceMode === "worktree" && flow.isGitRepo && !selectedBranchName)
    ) {
      return null;
    }
    const requireMultipleRoots = workspaceConfigRequiresMultipleRoots(
      selectedProject.workspaceConfig,
    );
    if (
      environmentConnected &&
      isModelSelectionUnavailable(
        selectedEnvironmentServerConfig,
        modelSelection,
        selectedProject.id,
        requireMultipleRoots,
      )
    ) {
      const { title, detail } = describeUnavailableModelSelection(
        selectedEnvironmentServerConfig,
        modelSelection,
        selectedProject.id,
        requireMultipleRoots,
        m,
      );
      Dialog.alert(t(title), t(detail));
      return null;
    }
    // Recovery may retain over-cap attachments; block send before uploading a turn the server would reject.
    if (draft.attachments.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
      Dialog.alert(
        t("Too many attachments"),
        t("Remove attachments until there are at most {count}.", {
          count: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
        }),
      );
      return null;
    }

    const contextBlockReason = composerContextSendBlockReason(draft.context, m);
    if (contextBlockReason) {
      Dialog.alert(t("Too much context"), t(contextBlockReason));
      return null;
    }
    const strandedThread = threadContextsOutsideEnvironment({
      text: draft.text,
      records: draft.context?.records ?? [],
      environmentId: selectedProject.environmentId,
      linkedEnvironments: flow.linkedEnvironments,
    })[0];
    if (strandedThread) {
      const owner =
        flow.environments.find(
          (environment) => environment.environmentId === strandedThread.environmentId,
        )?.environmentLabel ??
        flow.otherConnectedEnvironments.find(
          (environment) => environment.environmentId === strandedThread.environmentId,
        )?.environmentLabel;
      Dialog.alert(
        gt`Attached thread unavailable`,
        owner === undefined
          ? gt`"${{ title: strandedThread.title }}" is on another machine. Switch back to its machine or remove it from the draft.`
          : gt`"${{ title: strandedThread.title }}" is on another machine. Switch back to ${{ owner }} or remove it from the draft.`,
      );
      return null;
    }

    if (draft.preset) {
      if (presetCheck.current) return null;
      const request = {};
      presetCheck.current = request;
      const issues = await checkMobilePresetSend(
        draftKey,
        selectedProject,
        selectedEnvironmentServerConfig,
        environmentConnected,
        modelSelection,
        flow.runtimeMode,
        workspaceSelection,
        m,
      );
      if (presetCheck.current !== request) return null;
      presetCheck.current = null;
      if (issues.length) {
        Dialog.alert(gt`Review preset settings`, issues.join("\n"));
        return null;
      }
    }
    const message = flow.buildPendingTaskMessage(creationMetadata, {
      currentCheckoutBranch: queuesInsteadOfStarting ? null : flow.currentCheckoutBranchName,
    });
    if (!message) {
      return null;
    }
    // Persist locally before clearing or leaving the draft; server setup runs on the thread.
    flow.setSubmitting(true);
    const queued = await settlePromise(() =>
      enqueueThreadOutboxMessage({ ...message, composerSessionId }),
    );
    flow.setSubmitting(false);
    if (AsyncResult.isFailure(queued)) {
      const error = squashAtomCommandFailure(queued);
      Dialog.alert(
        gt`Could not queue task`,
        errorDisplayMessage(error, m) ?? gt`The task could not be saved to the outbox.`,
      );
      return null;
    }
    promptInputRef.current?.blur();
    navigation.dispatch(
      CommonActions.setParams(
        submittedThreadParams(String(message.environmentId), String(message.threadId)),
      ),
    );
    // The composer has moved to the submitted thread; a pick still converting
    // would otherwise resurrect this draft.
    abortComposerDraftOperations(draftKey);
    const draftSnapshot = getComposerDraftSnapshot(draftKey);
    // The queued message owns the attachments now, so the sweep is deferred
    // until the write confirms it.
    clearComposerDraftContent(draftKey, {
      clearModelSelection: true,
      clearWorkspaceSelection: true,
      deferAttachmentCleanup: true,
    });
    // The outbox already holds the task; a kill before the debounced save would bring the draft back.
    void flushComposerDrafts().catch((error) => {
      console.warn("[composer-drafts] failed to persist a sent draft", error);
    });
    scheduleUnusedComposerAttachmentCleanup(draftSnapshot.attachments);
    return message.messageId;
  }

  // Keep the current surface until the local draft selection is ready. Publishing
  // an empty loading surface here flashes between two already-cached threads.
  if (!selectedProject) return null;

  const setupBlockReason =
    isIncomingShareReady && !isImportingShare
      ? cloneBlocksStart
        ? t("Wait for the project clone to finish.")
        : flow.submitting
          ? t("Starting the thread…")
          : flow.workspaceMode === "worktree" &&
              (!flow.isGitRepoKnown || (flow.isGitRepo && !flow.selectedBranchName))
            ? t("Choose a base branch before creating a worktree.")
            : null
      : t("Wait for shared content to finish importing.");
  const chooseProject = (initialTagFilter?: TagId, expandTags?: boolean) => {
    if (isComposerInteractionLocked) {
      return;
    }
    promptInputRef.current?.blur();
    void KeyboardController.dismiss({ animated: true });
    navigation.navigate("NewTaskProject", {
      incomingShareId: props.incomingShareId,
      ...(initialTagFilter !== undefined ? { initialTagFilter } : {}),
      ...(expandTags ? { expandTags: true } : {}),
    });
  };
  const selectedEnvironmentSupportsTags =
    selectedEnvironmentServerConfig?.environment.capabilities.repositoryTags === true;
  const scratchTagIds = flow.isScratchDraft
    ? resolveActiveCanonicalTagIds(draft.initialScratchTagIds ?? [], tagRegistry)
    : [];
  const scratchTags: TagEntity[] = [];
  for (const id of scratchTagIds) {
    const tag = tagRegistry.activeTagsById.get(id);
    if (tag) scratchTags.push(tag);
  }
  scratchTags.sort(compareTags);
  const derivedTags: TagEntity[] =
    flow.isScratchDraft || tagRegistry.tags.length === 0
      ? []
      : getTagsForRepositoryKeys(
          tagRegistry,
          resolveProjectRepositoryKeys(selectedProject, routeDraftProjects),
        );
  const scratchOverflowCount = Math.max(0, scratchTags.length - 2);
  const scratchOverflowText = scratchOverflowCount > 0 ? `+${scratchOverflowCount}` : null;
  const scratchTagControl =
    flow.isScratchDraft &&
    selectedEnvironmentSupportsTags &&
    tagRegistry.tags.length > 0 &&
    flow.draftKey ? (
      <DraftContextChip
        accessibilityHint={gt`Opens the tag picker for this thread`}
        accessibilityLabel={
          scratchTags.length > 0 ? scratchTags.map((tag) => tag.name).join(", ") : gt`Add tag`
        }
        chevronDirection="right"
        disabled={isComposerInteractionLocked}
        renderIcon={
          scratchTags.length > 0
            ? () => (
                <TagGlyph
                  icon={scratchTags[0]!.icon}
                  color={scratchTags[0]!.color}
                  size={13}
                  tintColorClassName="accent-icon"
                />
              )
            : undefined
        }
        icon={scratchTags.length === 0 ? "tag" : undefined}
        label={
          scratchTags.length > 0
            ? scratchTags
                .slice(0, 2)
                .map((tag) => tag.name)
                .join(" · ")
            : gt`Add tag`
        }
        suffix={
          scratchOverflowText ? (
            <Text className="text-xs font-t3-medium text-foreground-muted" numberOfLines={1}>
              {scratchOverflowText}
            </Text>
          ) : undefined
        }
        onPress={() => {
          promptInputRef.current?.blur();
          void KeyboardController.dismiss({ animated: true });
          setScratchTagSheetOpen(true);
        }}
      />
    ) : null;
  const openContextPicker = (
    routeName: "NewTaskBranch" | "NewTaskEnvironment" | "NewTaskRepositories",
  ) => {
    if (
      isComposerInteractionLocked ||
      (routeName === "NewTaskEnvironment" && flow.hasSecuredKeys)
    ) {
      return;
    }
    promptInputRef.current?.blur();
    void KeyboardController.dismiss({ animated: true });
    navigation.navigate(routeName);
  };

  const environmentControl = (
    <DraftEnvironmentControl
      connected={environmentConnected}
      showsOffline={showsOffline}
      label={selectedEnvironmentLabel}
      machineKind={resolveEnvironmentMachineKind(selectedEnvironmentServerConfig)}
      disabled={isEnvironmentLocked}
      onChooseEnvironment={() => openContextPicker("NewTaskEnvironment")}
    />
  );
  const environmentLockedNotice = flow.hasSecuredKeys ? (
    <Text textRole="footnote" className="text-center text-foreground-muted">
      {gt`Machine is locked while this draft contains saved secrets.`}
    </Text>
  ) : null;
  const shareUnavailableNotice = isIncomingShareUnavailable ? (
    <Text textRole="footnote" className="text-center text-foreground-muted">
      {t("The shared content is no longer in the inbox. You can continue editing this task draft.")}
    </Text>
  ) : null;
  const heroProjectName = flow.isScratchDraft
    ? gt`No project`
    : (selectedProjectLabel ?? selectedProject.title);
  const hero = (
    <View className="w-full items-center gap-3 px-6" testID="new-task-hero">
      <Pressable
        accessibilityHint={gt`Opens the project picker`}
        accessibilityLabel={heroProjectName}
        accessibilityRole="button"
        disabled={isComposerInteractionLocked}
        onPress={() => chooseProject()}
        className={cn(
          "min-h-[44px] max-w-[280px] justify-center active:opacity-70 android:min-h-[48px]",
          isComposerInteractionLocked && "opacity-50",
        )}
      >
        <View className="flex-row items-center gap-2 rounded-xl border border-input-border bg-subtle px-3.5 py-2">
          {!flow.isScratchDraft && derivedTags[0] ? (
            <TagGlyph
              icon={derivedTags[0].icon}
              color={derivedTags[0].color}
              size={16}
              tintColorClassName="accent-icon"
            />
          ) : (
            <SymbolView
              name="folder"
              size={16}
              tintColorClassName="accent-icon"
              type="monochrome"
            />
          )}
          <Text
            className="min-w-0 shrink text-sm font-t3-semibold text-foreground"
            numberOfLines={1}
          >
            {heroProjectName}
          </Text>
          <SymbolView
            name="chevron.down"
            size={12}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
        </View>
      </Pressable>

      <Text className="text-center text-xl font-t3-semibold tracking-tight text-foreground">
        {flow.isScratchDraft ? gt`What should we work on?` : gt`What would you like to build?`}
      </Text>

      {scratchTagControl ? (
        <View className="flex-row flex-wrap items-center justify-center gap-2">
          {scratchTagControl}
        </View>
      ) : null}
      {environmentLockedNotice}
      {shareUnavailableNotice}
    </View>
  );
  // The nested hero scroll view does not receive UIKit's automatic navigation inset in split columns.
  const heroViewport = (headerInset: number, bottomInset: number, viewportHeight: number) =>
    viewportHeight < SHORT_DRAFT_VIEWPORT_HEIGHT ? null : (
      <NativeScrollEdgeEffectsContext
        value={{ top: "hidden", bottom: "hidden", left: "hidden", right: "hidden" }}
      >
        <View
          collapsable={false}
          style={{
            position: "absolute",
            top: headerInset,
            bottom: bottomInset,
            left: 0,
            right: 0,
            overflow: "hidden",
          }}
        >
          <ScrollView
            alwaysBounceVertical={false}
            className="flex-1"
            contentInsetAdjustmentBehavior="never"
            contentContainerClassName="grow items-center"
            contentContainerStyle={{ paddingVertical: 24 }}
            keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
            style={{ flex: 1 }}
            testID="new-task-hero-scroll"
          >
            <View style={{ flexGrow: 1 }} />
            {hero}
            <View style={{ flexGrow: 2 }} />
          </ScrollView>
        </View>
      </NativeScrollEdgeEffectsContext>
    );

  const contextProjectLabel = flow.isScratchDraft
    ? gt`No project`
    : (selectedProjectLabel ?? selectedProject.title);
  const contextControls = (
    <View className="flex-row flex-wrap items-center gap-x-2 gap-y-0 px-1 pb-1">
      <View className="min-w-0 shrink">
        <DraftContextChip
          accessibilityHint={gt`Opens the project picker`}
          accessibilityLabel={gt`Project: ${{ project: contextProjectLabel }}`}
          chevronDirection="right"
          disabled={isComposerInteractionLocked}
          icon="folder"
          label={contextProjectLabel}
          onPress={() => chooseProject()}
        />
      </View>
      {scratchTagControl ? <View className="min-w-0 shrink">{scratchTagControl}</View> : null}
      <View className="min-w-0 shrink">
        <DraftContextChip
          accessibilityLabel={
            showsOffline
              ? gt`Choose environment, ${{ label: selectedEnvironmentLabel }}, Offline`
              : environmentConnected
                ? gt`Choose environment, ${{ label: selectedEnvironmentLabel }}, Connected`
                : undefined
          }
          chevronDirection="right"
          disabled={isEnvironmentLocked}
          renderIcon={(size) => (
            <EnvironmentMachineSymbol
              kind={resolveEnvironmentMachineKind(selectedEnvironmentServerConfig)}
              size={size}
              tintColorClassName="accent-icon"
            />
          )}
          label={selectedEnvironmentLabel}
          onPress={() => openContextPicker("NewTaskEnvironment")}
          suffix={
            showsOffline ? <ConnectionStatusDot state="error" pulse={false} size={6} /> : null
          }
        />
      </View>
    </View>
  );

  const botSettings = selectedEnvironmentServerConfig?.settings ?? null;
  const draftBotSupervisionControl =
    botSettings?.botEnabled === true
      ? (() => {
          const supervised = flow.botSupervision ?? botSettings.botGlobalSupervision;
          const botName = localizedBotName(botSettings.botName, m);
          const accessibilityLabel = gt`${{ name: botName }} supervision`;
          return (
            <View className="min-w-0 shrink">
              <DraftContextChip
                accessibilityHint={
                  supervised
                    ? gt`Pauses ${{ name: botName }} supervision for this new thread`
                    : gt`Enables ${{ name: botName }} supervision for this new thread`
                }
                accessibilityLabel={accessibilityLabel}
                active={supervised}
                disabled={isComposerInteractionLocked || !canUpdateBotSettings}
                renderIcon={(size) => (
                  <BotPetIcon
                    petStyle={botPetStyle}
                    size={size}
                    color={
                      supervised ? themeVariables["--color-screen"] : themeVariables["--color-icon"]
                    }
                  />
                )}
                label={gt({ context: "draft thread bot supervision toggle" })`Supervise`}
                showChevron={false}
                suffix={
                  <View
                    className={cn(
                      "size-1.5 rounded-full",
                      supervised ? "bg-adaptive-emerald-600-400" : "bg-foreground/25",
                    )}
                  />
                }
                onPress={() => {
                  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                  flow.setBotSupervision(!supervised);
                }}
              />
            </View>
          );
        })()
      : null;

  const startsNewWorktree = flow.workspaceMode === "worktree";
  const offersRepositoryChoice =
    startsNewWorktree && (flow.worktreeRepositoryChoices?.length ?? 0) > 0;
  const workspaceControls = (
    <View className="flex-row flex-wrap items-center gap-x-2 gap-y-0 px-1">
      <DraftContextChip
        accessibilityHint={
          flow.workspaceMode === "local"
            ? t("Switches to a new worktree")
            : t("Switches to the current checkout")
        }
        accessibilityLabel={workspaceLabel}
        disabled={isComposerInteractionLocked || !(flow.isGitRepo || flow.tracksGitRepositories)}
        renderIcon={(size) => (
          <NewTaskWorkspaceIcon
            workspaceMode={flow.workspaceMode}
            worktreePath={flow.selectedWorktreePath}
            size={size}
          />
        )}
        label={workspaceLabel}
        onPress={() => flow.setWorkspaceMode(flow.workspaceMode === "local" ? "worktree" : "local")}
        showChevron={false}
      />

      {offersRepositoryChoice ? (
        <View className="min-w-0 shrink">
          <DraftContextChip
            accessibilityHint={gt`Chooses the repositories the new worktree holds`}
            accessibilityLabel={gt`Repositories in the new worktree: ${{ selection: flow.worktreeRepositorySelection.label }}`}
            chevronDirection="right"
            disabled={isComposerInteractionLocked}
            icon="folder.badge.plus"
            label={flow.worktreeRepositorySelection.label}
            onPress={() => {
              flow.refreshWorktreeRepositoryChoices();
              openContextPicker("NewTaskRepositories");
            }}
            {...(flow.worktreeRepositorySelection.needsChoice ? { tone: "warning" as const } : {})}
          />
        </View>
      ) : null}
      {startsNewWorktree && !flow.isGitRepo ? (
        <View className="min-h-[34px] min-w-0 shrink justify-center px-1">
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {flow.baseRefByRootId ? (
              Object.values(flow.baseRefByRootId).join(" · ")
            ) : (
              <T>Each repository starts from its own default branch</T>
            )}
          </Text>
        </View>
      ) : (
        <View className="min-w-0 shrink">
          <DraftContextChip
            accessibilityLabel={
              startsNewWorktree
                ? gt`Base branch: ${{ branch: selectedBranchLabel }}`
                : gt`Branch: ${{ branch: selectedBranchLabel }}`
            }
            chevronDirection="right"
            disabled={isComposerInteractionLocked || !flow.isGitRepo}
            icon="arrow.triangle.branch"
            label={showBranchLoading ? gt`Loading branches…` : selectedBranchLabel}
            onPress={() => openContextPicker("NewTaskBranch")}
          />
        </View>
      )}
      {draftBotSupervisionControl}
    </View>
  );

  const modelProblem = flow.defaultModelUnavailable
    ? gt`The default model is unavailable. Choose another model or change the thread defaults.`
    : null;
  const draftControls = (viewportHeight: number) => (
    <View className="pb-1">
      {modelProblem ? (
        <Text accessibilityRole="alert" className="px-3 pb-2 text-sm text-danger-foreground">
          {modelProblem}
        </Text>
      ) : null}
      {projectClone && projectClone.phase !== "done" && selectedProject ? (
        <View className="px-1 pb-2">
          <ProjectCloneBanner
            clone={projectClone}
            onCancel={() =>
              void runCloneAction(gt`Failed to cancel clone`, () =>
                cancelProjectClone({
                  environmentId: selectedProject.environmentId,
                  input: { projectId: selectedProject.id },
                }),
              )
            }
            onRetry={() =>
              void runCloneAction(gt`Failed to retry clone`, () =>
                retryProjectClone({
                  environmentId: selectedProject.environmentId,
                  input: { projectId: selectedProject.id },
                }),
              )
            }
            onRemove={() => void removeClonedProject()}
          />
        </View>
      ) : null}
      {viewportHeight < SHORT_DRAFT_VIEWPORT_HEIGHT ? (
        <>
          {contextControls}
          {flow.hasSecuredKeys ? (
            <Text textRole="footnote" className="px-3 pt-1 text-foreground-muted">
              {gt`Machine is locked while this draft contains saved secrets.`}
            </Text>
          ) : null}
        </>
      ) : null}
      {flow.canChooseWorkspace ? (
        workspaceControls
      ) : draftBotSupervisionControl !== null ? (
        <View className="flex-row flex-wrap items-center gap-x-2 gap-y-0 px-1">
          {draftBotSupervisionControl}
        </View>
      ) : null}
    </View>
  );

  if (!flow.selectedModel) {
    return (
      <ThreadScreenFallback header={<AppBar title={t("New thread")} onBack={goBack} />}>
        <KeyboardStickyView pointerEvents="box-none" style={{ flex: 1 }}>
          <View pointerEvents="box-none" className="flex-1 justify-end gap-3 p-4">
            {environmentControl}
            {environmentLockedNotice}
            <Text className="text-foreground-muted">
              {environmentConnected && selectedEnvironmentServerConfig ? (
                <T>
                  Your draft is saved on this device. <Var>{selectedEnvironmentLabel}</Var> has no
                  model available. Install or sign in to a provider there to choose one.
                </T>
              ) : (
                t(
                  "Your draft is saved on this device. Connect to an environment to choose its first model.",
                )
              )}
            </Text>
            <ComposerEditor
              draftKey={flow.draftKey}
              value={flow.prompt}
              onChangeText={flow.setPrompt}
              placeholder={t("Ask anything")}
              multiline
              style={{ minHeight: 64 }}
            />
          </View>
        </KeyboardStickyView>
      </ThreadScreenFallback>
    );
  }
  const thread = draftThreadShell(
    {
      environmentId: selectedProject.environmentId,
      projectId: selectedProject.id,
      threadId: ThreadId.make(creationMetadata.threadId),
      modelSelection: flow.selectedModel,
      runtimeMode: flow.runtimeMode,
      interactionMode: draft.preset
        ? (draft.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE)
        : DEFAULT_PROVIDER_INTERACTION_MODE,
      branch: flow.selectedBranchName,
      worktreePath: flow.selectedWorktreePath,
      createdAt: creationMetadata.createdAt,
    },
    m,
  );
  return (
    <>
      <ThreadScreenBinding
        environmentId={selectedProject.environmentId}
        header={
          <DraftThreadHeader
            environmentLabel={selectedEnvironmentLabel}
            connectionState={connectionState}
            showsOffline={showsOffline}
            environmentLocked={isEnvironmentLocked}
            onChooseEnvironment={() => openContextPicker("NewTaskEnvironment")}
          />
        }
        draftMode={{
          content: heroViewport,
          controls: draftControls,
          editorRef: promptInputRef,
          sendBlockedReason: modelProblem ?? setupBlockReason,
          interactionLocked: isComposerInteractionLocked,
        }}
        canOperateThread={canOperate}
        selectedThread={thread}
        selectedThreadDetailRef={null}
        contentPresentation={{ kind: "ready" }}
        screenTone={connectionTone(
          connectionState,
          environmentRuntime?.connectionAwaitingApproval === true,
          m,
        )}
        connectionError={
          environmentRuntime ? runtimeConnectionErrorText(environmentRuntime, m) : null
        }
        environmentLabel={selectedEnvironmentLabel}
        feedbackSubmissions={[]}
        onDismissFeedback={() => {}}
        selectedThreadFeed={[]}
        activityRun={null}
        activeWorkStartedAt={null}
        isCompacting={false}
        creationState={null}
        activePendingApproval={null}
        activePendingApprovals={[]}
        respondingApprovalId={null}
        activePendingUserInput={null}
        activePendingUserInputDrafts={{}}
        activePendingUserInputAnswers={null}
        respondingUserInputId={null}
        connectionStateLabel={connectionState}
        activeThreadBusy={false}
        canStopThread={false}
        queuedRunEdit={null}
        composerDraftKey={flow.draftKey}
        followUpBehavior="queue"
        canSteerActiveTurn={false}
        isSavingQueuedEdit={false}
        onCancelQueuedRunEdit={() => {}}
        onRemoveQueuedEditAttachment={() => {}}
        projectWorkspaceRoot={selectedProject.workspaceRoot}
        threadCwd={flow.workspaceCwd}
        selectedThreadQueueCount={0}
        queuedMessages={[]}
        dispatchingMessageId={null}
        serverConfig={selectedEnvironmentServerConfig}
        usesAutomaticContentInsets
        onOpenConnectionEditor={() => navigation.navigate("Connections")}
        onChangeDraftMessage={changeDraft}
        onPickDraftMedia={handlePickMedia}
        onPickDraftFiles={handlePickFiles}
        onNativePasteImages={handleNativePasteImages}
        onNativePasteText={handleNativePasteText}
        onRemoveDraftImage={flow.removeAttachment}
        onStopThread={() => {}}
        onResumeQueue={null}
        onSendMessage={handleStart}
        offersSideChat={false}
        onSendCommand={async () => null}
        onReconnectEnvironment={() => onReconnectEnvironment(selectedProject.environmentId)}
        canSwitchThreadProvider
        onRespondToApproval={async () => {}}
        onSelectUserInputOption={() => {}}
        onChangeUserInputCustomAnswer={() => {}}
        onSubmitUserInput={async () => {}}
        onDismissUserInput={async () => {}}
      />
      {scratchTagSheetOpen &&
      flow.isScratchDraft &&
      selectedEnvironmentSupportsTags &&
      flow.draftKey ? (
        <DraftScratchTagSheet
          initialTagIds={draft.initialScratchTagIds ?? []}
          onSave={(nextTagIds) => {
            if (flow.draftKey) {
              setComposerDraftInitialScratchTagIds(
                flow.draftKey,
                nextTagIds.length > 0 ? nextTagIds : null,
              );
            }
          }}
          onClose={() => setScratchTagSheetOpen(false)}
        />
      ) : null}
    </>
  );
}
