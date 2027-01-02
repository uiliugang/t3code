import { BookmarkHostView, useBookmarkJump } from "./chat/MessageBookmarks";
import { useRuntimeDebug } from "./chat/RuntimeDebug";
import { verificationTaskLink } from "@t3tools/client-runtime/work-item";
import { useModelComparison } from "../state/modelComparison";
import { PullRequestGlyph } from "./pullRequest/pullRequestIcons";
import { resolveWorkspaceCwd, resolveWorkspaceSummaryBinding } from "@t3tools/contracts";
import {
  Bot,
  TriangleAlert,
  Globe2,
  TerminalSquare,
  Files,
  FileDiff,
  Link,
  Smartphone,
  PictureInPicture2Icon,
  MessagesSquare,
} from "lucide-react";
import { useUiTranslation } from "../hooks/useUiTranslation";

import { deriveAdhocGroupTitle } from "@t3tools/client-runtime/operations/create-workspace";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { msg, plural, part as gtPart, useGT, useMessages } from "gt-react";
import { ChildThreadApprovals } from "./chat/ChildThreadApprovals";
import {
  draftRuntimeModeLimitsInstance,
  draftSupportedRuntimeModes,
} from "./chat/runtimeModeConfig";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import {
  detachedQueuedEditMessage,
  queuedRunEditBlockedReason,
} from "@t3tools/client-runtime/queued-run-edit";
import { ScrollToEndButton, WorkspaceFileDropOverlay } from "./chat/TimelineOverlays";
import { usePasteToFocusComposer } from "./chat/usePasteToFocusComposer";
import { useFocusComposerOnThreadOpen } from "./chat/useFocusComposerOnThreadOpen";
import {
  announcedRun,
  isDetailBehindShell,
} from "@t3tools/client-runtime/state/thread-activity-announcement";
import {
  deriveAvailableRevertTurnCounts,
  presentThreadShellFromProjection,
  shellPendingBackgroundTasks,
} from "./ChatView.logic";
import { usePullRequestDraftThread } from "./chat/usePullRequestDraftThread";
import { usePullRequestLinking } from "../hooks/usePullRequestLinking";
import { environmentFileUploadLimit } from "./chat/composerAttachmentFiles";
import { useComposerSelection } from "./chat/useComposerSelection";
import { useComposerFocus } from "./chat/useComposerFocus";
import { useProjectCloneBanner } from "./chat/useProjectCloneBanner";
import { useAttachmentPreviewHandoff } from "./chat/useAttachmentPreviewHandoff";
import {
  applyOptimisticUserMessagesAction,
  createOptimisticBlobPreviews,
  emptyOptimisticUserMessages,
  reconcileOptimisticUserMessages,
} from "./chat/optimisticUserMessages";
import { useTimelineRewind } from "./chat/useTimelineRewind";
import { useThreadLifecycle } from "./chat/useThreadLifecycle";
import { useRightPanelActions } from "./chat/useRightPanelActions";
import { type TerminalLaunchContext, useChatTerminalActions } from "./chat/useChatTerminalActions";
import { useComposerSend } from "./chat/useComposerSend";
import { useComposerResume } from "./chat/useComposerResume";
import { ThreadFind, ThreadFindCanvas } from "./chat/ThreadFindProvider";
import { closeThreadFindIn, openThreadFind, useThreadFindOpen } from "./chat/threadFindStore";
import { popOutThread } from "../threadPopoutActions";
import { threadPopoutsSupported, useThreadPopoutStore } from "../threadPopoutStore";
import { THREAD_FIND_BAR_RESERVED_HEIGHT } from "./chat/ThreadFindBar";
import { useUsageLimitRecoveryBannerItem } from "./chat/UsageLimitRecoveryBanner";
import {
  canRunEmbeddedShellCommandInHost,
  isThreadEnvironmentLocked,
  resolveDraftHeroState,
  resolveThreadErrorBanner,
} from "./ChatView.logic";
import { useQueuedRunEdit } from "./chat/useQueuedRunEdit";
import {
  canOfferWorktreeForkDestination,
  recallCheckoutIsRepo,
  rememberCheckoutIsRepo,
  resolveProactiveDiffIsGitRepo,
  resolveThreadDiffAvailability,
  resolveThreadGitStatusCwd,
} from "./ChatView.logic";
import { useLogicalProjectEnvironments } from "../hooks/useLogicalProjectEnvironments";
import { useStableCallback } from "../hooks/useStableCallback";
import { useProjectScriptEditing } from "./chat/useProjectScriptEditing";
import {
  ThreadDetailsPanelHost,
  ThreadFilePreviewDialogHost,
  ThreadRightPanelSurfaceContent,
  ThreadWorkspaceMutationIdProvider,
} from "./chat/ThreadWorkspaceReaders";
import {
  filterNonRolledBackSubagentShells,
  hasAnyThreadSubagents,
  hasFailedFamilySubagents,
  partitionProjectionSubagents,
} from "@t3tools/client-runtime/state/thread-subagents";
import {
  deriveProactiveSubagentsKey,
  hasActiveFamilySubagents,
} from "./chat/threadSubagentsPanel.logic";
import { subagentRequest, threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import { usePendingThreadRequests } from "./chat/usePendingThreadRequests";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { isMultiRootProject } from "@t3tools/client-runtime/state/repository-scope-picker";
import { resolveWorktreeRepositorySelection } from "@t3tools/client-runtime/state/thread-repositories";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts";
import { feedbackBannerItem } from "./chat/ComposerFeedback";
import { freshSessionBannerItem } from "./chat/ComposerFreshSession";
import { heldComposerSendBannerItem } from "./chat/ComposerHeldSendBanner";
import { armFreshSession, disarmFreshSession, useFreshSessionArmed } from "./chat/freshSessionArms";
import {
  cancelHeldComposerSend,
  countPreparingComposerImages,
  invalidatePendingSubmit,
  useComposerSendHeld,
} from "./chat/preparingComposerImages";
import { useUsageLimitsPanel } from "./chat/useUsageLimitsPanel";
import { useWorktreeSetup } from "./chat/useWorktreeSetup";
import {
  runStateSelector,
  selectBotMentionReceiptRows,
  selectChatViewTimelineRows,
  selectCompactionRows,
  selectConversationRows,
  selectHasDeferredTurnWork,
  selectPendingBackgroundTasks,
  selectPendingHandoffSource,
  selectPendingRequests,
  selectRowCounts,
  selectStopRequestedRunIds,
  selectThreadStartCheckpointInFullHistory,
  selectThreadStartCheckpointInPagedHistory,
} from "./chat/threadSelections";
import { useChatShortcuts } from "./chat/useChatShortcuts";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import { canMoveThreadWorkspaceAtom } from "../state/threadWorkspace";
import { MissingWorkspaceWarning } from "./chat/ThreadWorkspaceDialog";
import { ChatBannerLane } from "./chat/ChatBannerLane";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  AuthPreviewOperateScope,
  AuthTerminalOperateScope,
  botLaneTargetThreadId,
  missingWorkspacePath,
  sideChatContextThreadId,
  threadRequiresMultipleRoots,
  WORKSPACE_MISSING_ERROR_CODE,
  workspaceConfigRequiresMultipleRoots,
  type AssistantCitation,
  type ResponseContextRecord,
  type ChatFileAttachment,
  type EnvironmentId,
  type MessageId,
  type ModelSelection,
  type PreviewAnnotationPayload,
  ProviderInstanceId,
  type ServerProvider,
  type ScopedThreadRef,
  type TerminalSummary,
  type ThreadId,
  ProviderInteractionMode,
  resolveIdleCompaction,
  RuntimeMode,
} from "@t3tools/contracts";
import {
  canResumeThread,
  deriveProviderExtensionStatuses,
  deriveReportedModelSelection,
  formatModelSelectionEffort,
  makeBackgroundWorkTurnItemsSelector,
  presentProviderStarting,
  pendingProviderStartup,
  limitRecoveryOwnsSnooze,
} from "@t3tools/client-runtime/state/thread-execution";
import {
  resolveWorkflowOpening,
  workflowOpeningParentThreadId,
} from "@t3tools/client-runtime/state/subagentRuntime";
import {
  getUserQueuedThreadRuns,
  hasPendingMergeBack,
  threadCanSteer,
  threadSupportsProviderHandoff,
} from "@t3tools/client-runtime/state/thread-workflows";
import { canContinueConversation, resolvePendingHandoff } from "@t3tools/client-runtime/handoff";
import { HandoffRow, PendingMergeBackRow } from "./chat/V2LifecycleRow";
import {
  codexFeedbackMessage,
  isCompleteTurnItemRow,
  resolveLatestForkTarget,
  shouldShowLoadEarlierControl,
  type CodexFeedbackSubmission,
} from "@t3tools/client-runtime/state/threads";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { formatModelSlugName, resolveSelectableModel } from "@t3tools/shared/model";
import { projectScriptCwd, resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { orchestrationV2WorktreePending } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveTerminalSessionLabel } from "@t3tools/shared/terminalLabelsCopy";
import { useAtomValue } from "@effect/atom-react";
import {
  type CSSProperties,
  type ReactNode,
  type MouseEvent as ReactMouseEvent,
  type SetStateAction,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { BackgroundThreadContext } from "./chat/backgroundThread";
import { useLocation, useNavigate } from "@tanstack/react-router";
import {
  assistantCitationFromLocation,
  selectAssistantCitationHref,
  selectAssistantCitationKey,
  useSideChatCitationReveal,
} from "../lib/assistantCitationNavigation";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { useStore } from "zustand";
import { shallow } from "zustand/vanilla/shallow";
import { useShallow } from "zustand/react/shallow";
import {
  isAtomCommandInterrupted,
  mapAtomCommandResult,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AsyncResult, Atom } from "effect/reactivity";
import { isElectron } from "../env";
import { useActiveThreadRef } from "../hooks/useActiveThreadRef";
import { composerRequiresModifier, formatAssistantCitationForComposer } from "../composer-logic";
import {
  deriveTimelineEntriesFromVisibleTurnItems,
  derivePhase,
  deriveActiveWorkStartedAt,
  deriveCanInterruptRunningThread,
  findLatestTaskList,
  isLatestRunSettled,
  type TimelineEntry,
} from "../session-logic";
import { type LegendListRef } from "@legendapp/list/react";
import { useThreadChatGitStatus, useWorkspaceVisit } from "../hooks/useWorkspaceRevision";
import { DEFAULT_INTERACTION_MODE, type ChatMessage } from "../types";
import { buildThreadRouteParams } from "../threadRoutes";
import { isCommandPaletteOpen } from "../commandPaletteBus";
import { useTheme } from "../hooks/useTheme";
import { refreshArchivedThreadsForEnvironment } from "../lib/archivedThreadsState";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { copyActiveReference } from "../lib/copyThreadReference";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { FileMetadataThreadProvider } from "../hooks/FileMetadataThreadProvider";
import { useRightPanelSheetLayout } from "../hooks/useRightPanelSheetLayout";
import { Button } from "./ui/button";
import { PopoverCreateHandle } from "./ui/popover";
import {
  type RightPanelSurface,
  selectThreadPanelOpen,
  selectThreadRightPanelState,
  withoutConversationSurfaces,
  useRightPanelStore,
} from "../rightPanelStore";
import { isPreviewSupportedInRuntime, useThreadPreviewState } from "../previewStateStore";
import { previewRuntimeTabId } from "../browser/previewRuntimeTabId";
import { ThreadPreviewMiniPlayerHost } from "./preview/ThreadPreviewMiniPlayerHost";
import { useThreadPreviewCanvasSource } from "./preview/threadPreviewMiniPlayerState";
import {
  createChatCanvasStore,
  resolveChatCanvasModel,
  selectCanvasMeasurements,
} from "./chat/canvasStore";
import { usePreviewSession } from "./preview/usePreviewSession";

import {
  previewMiniPlayerSourceKey,
  selectThreadPreviewMiniPlayer,
  usePreviewMiniPlayerStore,
} from "../previewMiniPlayerStore";
import { threadPullRequestPanelTarget } from "./pullRequest/pullRequestDetail.logic";
import { LinkPullRequestDialogHost } from "./pullRequest/LinkPullRequestDialog";
import { GuestPendingMessages } from "./chat/GuestShareControls";
import {
  ThreadHandoffFollower,
  threadHandoffSendBlockReason,
  useThreadHandoffBannerItem,
} from "./chat/ThreadHandoffBanner";
import { BranchToolbar, type BranchToolbarHandle } from "./BranchToolbar";
import { ComposerContextPermissions } from "./ComposerContextPermissions";
import { makeWorkspaceFileDropHandlers } from "./chat/workspaceFileDrop";
import { isEditableFocused } from "../lib/editableFocus";
import { backgroundVoiceInput, hasPresentedActiveVoiceInput } from "../speech/voiceInputSession";
import { DEFAULT_RESOLVED_KEYBINDINGS, isMacPlatform } from "@t3tools/shared/keybindings";
import { effectiveShortcutsForCommand, shortcutLabelForCommand } from "../keybindings";
import { cn } from "~/lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "~/workspaceTitlebar";
import { toastManager } from "./ui/toast";
import { projectScriptIdFromCommand } from "~/projectScripts";
import { newMessageId } from "~/lib/utils";
import {
  isInSideChatPane,
  resolveThreadOpenRoute,
  type SideChatParentPanel,
} from "~/lib/sideChatPane";
import { useOwnerWindow } from "~/lib/ownerWindow";
import {
  NO_PROVIDER_MODEL_SELECTION,
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
  shouldShowInstanceBadge,
} from "../providerInstances";
import {
  useClientSettings,
  useClientSettingsHydrated,
  useEnvironmentSettings,
} from "../hooks/useSettings";
import { useNowMinute } from "../hooks/useNowMinute";
import { usePanelAnimationSettings, usePanelPresence } from "../panelAnimations";
import { filterNonBotProjects, localizedBotName } from "../lib/bot";
import { BotCornerPet, BotTopbarCapsule } from "./bot/BotAmbientAnchors";
import { BotPetIcon } from "./bot/BotPetIcon";
import { BotEmptyWelcome } from "./bot/BotEmptyWelcome";
import { DraftBotSupervisionToggle } from "./bot/DraftBotSupervisionToggle";
import { ComposerContextUsage } from "./chat/ProviderWeeklyUsage";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useWorktreeRepositoryChoices } from "../hooks/useWorktreeRepositoryChoices";
import { useRememberedWorktreeRepositories } from "../worktreeRepositoryChoiceStore";
import { useActiveCopyReferenceReader } from "../hooks/useActiveCopyReferenceTarget";
import { isPreviewFocused } from "../lib/previewFocus";
import { getTerminalFocusOwner } from "../lib/terminalFocus";
import { draftModelSelectionApplies, threadHasStarted } from "../lib/chatThreadActions";
import { readNewThreadProjectRef } from "../lib/newThreadProject";
import { virtualModelName } from "@t3tools/shared/virtualModels";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  isSameFileDropTarget,
  useSidebarPendingFileDropStore,
} from "../sidebarPendingFileDropStore";
import {
  composerDraftHasUserContent,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type DraftThreadEnvMode,
  composerTargetKey,
  useComposerDraftStore,
  DraftId,
} from "../composerDraftStore";
import { type TerminalContextDraft } from "../lib/terminalContext";
import { collectInlineContextIds } from "../lib/composerContextReferences";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { useKnownTerminalSessions, useThreadRunningTerminalIds } from "../state/terminalSessions";
import { useEnvironmentQuery, useEnvironmentQueryRefresh } from "../state/query";
import { filesystemEnvironment } from "../state/filesystem";
import { useEnvironmentScope } from "~/state/session";
import { environmentServerConfigsAtom, primaryServerKeybindingsAtom } from "../state/server";
import { holdBrowserTraceUploads } from "../state/browserTraceUpload";
import { hostEnvironmentIdAtom } from "../state/primaryEnvironment";
import { FORK_UNAVAILABLE } from "@t3tools/client-runtime/state/composer-dispatch";
import { environmentThreadDetails, threadEnvironment, threadFamilies } from "../state/threads";
import {
  findUserInvocableProviderSkill,
  resolveProvidersForCwd,
} from "@t3tools/client-runtime/providerSkills";
import type { ComposerEffectiveSkill } from "@t3tools/client-runtime/composerEffectiveSkills";
import { useComposerEffectiveSkills } from "../hooks/useComposerEffectiveSkills";
import { createWorktreeWhileTyping } from "@t3tools/client-runtime/state/vcs";
import { vcsEnvironment } from "../state/vcs";
import {
  type EnvironmentPresentation,
  useEnvironment,
  useEnvironmentProviders,
  useEnvironments,
  usePrimaryEnvironment,
} from "../state/environments";
import {
  readProjects,
  readThreadShell,
  readThreadShells,
  resolveThreadDetailRef,
  useEnvironmentSupportsServerBrowser,
  useProject,
  useThreadNodes,
  useThreadOutline,
  useThreadStructureValue,
  useThreadUpdatedAt,
  useThreadLastVisitedAt,
  useQuietThreadVisibleTurnItems,
  useQuietThreadVisibleTurnItemsValue,
  useThreadError,
  useThreadStatus,
  useThreadHistory,
  useDescendantSubagentShells,
  useQuietThreadShell,
  useQuietThreadShellSelector,
  useReopenedRemoteTasks,
  useThreadCheckpointSummaries,
} from "../state/entities";
import { useEnvironmentShellHasSnapshot } from "../state/shell";
import { useCoordinationBoard } from "../state/coordinationBoards";
import { ChatComposer, type ChatComposerHandle } from "./chat/ChatComposer";
import {
  buildComposerPromptHistoryEntries,
  type ComposerPromptHistory,
} from "./chat/composerPromptHistory";
import { DraftHeroHeadline } from "./chat/DraftHeroHeadline";
import { ExpandedImageDialogHost, openExpandedImagePreview } from "./chat/ExpandedImageDialog";
import { pendingDraftWork } from "./chat/pendingDraftWork";
import {
  BranchRestoreConfirmHost,
  DeviceSetupDialogHost,
  openBranchRestoreConfirm,
  PullRequestThreadDialogHost,
  RevertConfirmHost,
} from "./chat/ChatOverlayHosts";
import type { AssistantCitationRequest } from "./chat/AssistantCitationSource";
import { useCitedHistory } from "./chat/citationProcedure";
import type {
  MessagesTimelineHistoryControls,
  TimelineTurnNavigation,
} from "./chat/MessagesTimeline";
import { ReadOnlyComposerBar, ReadOnlyComposerLead } from "./chat/ReadOnlyComposerBar";
import { ThreadTimeline } from "./chat/ThreadTimeline";
import { NativeChildWorkDialog } from "./chat/NativeChildWorkDialog";
import { ProviderSubagentBar } from "./chat/ProviderSubagentBar";
import { getTriggerDisplayModelName } from "./chat/providerIconUtils";
import { resolveScrollToEndClearance } from "./composerFooterLayout";
import { ChatHeader } from "./chat/ChatHeader";
import { useSideChat } from "./chat/useSideChat";
import { sideThreadComposer, sideThreadKindOf } from "@t3tools/client-runtime/side-thread";
import {
  canSwapThreadSurfaceWithMainView,
  useOpenSurfaceInMainView,
  useSwapSurfaceWithMainView,
} from "../hooks/useOpenSurfaceInMainView";
import { useRemoteOpenState } from "~/remoteOpen";
import { shouldShowOpenInPicker } from "./chat/OpenInPicker.logic";
import { useOpenFavoriteEditorShortcut } from "./chat/OpenInPickerShortcut";
import {
  PanelLayoutControls,
  type PanelLayoutControlsProps,
  PanelShortcutsFloatingDock,
  RightPanelMaximizeControl,
  WorkspaceTitlebarControls,
} from "./chat/PanelLayoutControls";
import type { ExpandedImagePreview } from "./chat/ExpandedImagePreview";
import { BotDetailsPanel } from "./bot/BotDetailsPanel";
import { BotMissionDetailsCard, type BotMissionDetailsState } from "./bot/BotMissionDetailsCard";
import type { BotPetVisualState } from "./bot/botPetState";
import { resolveBotDetailsVisibility } from "./bot/botDetailsItems";
import { resolveThreadDetailsVisibility } from "./chat/threadDetailsItems";
import { NoActiveThreadState } from "./NoActiveThreadState";
import {
  offersWorkspaceModes,
  resolveEffectiveEnvMode,
  resolveLocalCheckoutBranchMismatch,
  shouldShowComposerContextStrip,
  shouldShowComposerContextTrailing,
  shouldShowEnvironmentIndicator,
} from "./BranchToolbar.logic";
import {
  getProviderStatusDismissalKey,
  shouldShowProviderStatusBanner,
  useProviderStatusBannerDismissed,
} from "./chat/ProviderStatusBanner";
import {
  getThreadErrorBannerKey,
  isThreadErrorBannerDismissedForSession,
  shouldShowThreadErrorBanner,
} from "./chat/ThreadErrorBanner";
import { QueuedRunsControl, type QueuedRunsControlHandle } from "./chat/QueuedRunsControl";
import { useThreadLinkedPullRequest } from "./pullRequest/useThreadLinkedPullRequest";
import { useProactivePanels } from "../hooks/useProactivePanels";
import { useIncrementalTimelineEntries } from "../hooks/useIncrementalTimelineEntries";
import { useRightPanelSurfaceClose } from "../hooks/useRightPanelSurfaceClose";
import { TaskBudgetControl } from "./chat/TaskBudgetControl";
import { ComposerBannerStack, type ComposerBannerStackItem } from "./chat/ComposerBannerStack";
import { modelFallbackBannerItem } from "./chat/ComposerUsageLimits";
import { ComposerSurface } from "./chat/ComposerSurface";
import { resolveThreadSyncPhase } from "../threadSync";
import { hasAvailableCompactionProvider } from "./chat/compaction.logic";
import {
  deriveLatestContextWindowSnapshot,
  hasDismissedResumeCompaction,
  keptProviderTurns,
  latestProviderTurnTokenUsage,
  shouldOfferResumeCompaction,
} from "@t3tools/client-runtime/state/context-window";
import { MOBILE_DRAFT_HEADLINE_VIEW_TRANSITION_NAME } from "./chat/draftHeroTransition";
import {
  buildLocalDraftThread,
  deriveBotMentionReceiptMessageIds,
  deriveCommittedServerUserMessageIds,
  deriveTimelineWorking,
  dismissBranchMismatchForSession,
  shouldRenderPreviewMiniPlayer,
  deriveLockedProvider,
  resolveFileAttachmentUrl,
  resolveComposerProviderSelection,
  resolveThreadMetadataUpdateForNextTurn,
  resolveSendEnvMode,
  startNewThreadForProject,
  shouldRefocusComposerOnWindowFocus,
  hasCompactableConversation,
} from "./ChatView.logic";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useComposerHandleContext } from "../composerHandleContext";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { assetEnvironment } from "../state/assets";
import {
  readEnvironmentScope,
  readPreparedConnection,
  usePreparedConnection,
} from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
import { observeResize } from "~/lib/observeResize";
import { ThreadVisitWatermark } from "./chat/ThreadVisitWatermark";
import { ChatTerminalDrawers } from "./chat/ChatTerminalDrawers";
import { RightPanelTerminalReconciler } from "./PersistentThreadTerminals";
import { ChatRightPanel } from "./chat/ChatRightPanel";
import { ClosedRightPanelThreadDropZone } from "./preview/PreviewPanelShell";
import type { ThreadContextDropRef } from "./chat/threadContextDrop.logic";
import type { RightPanelTabsHandle } from "./RightPanelTabs";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { useDraftEnvironmentRouting } from "./chat/useDraftEnvironmentRouting";
import { useDraftAgentRoute } from "./chat/useDraftAgentRoute";
import { branchMismatchBannerItem, extensionStatusBannerItem } from "./chat/ThreadActivityBanners";
import { ThreadNow, ThreadSyncStatus } from "./chat/ThreadNow";
import { threadRuntimeIsActive, type ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { resolveUnstartedThreadModelSelection } from "@t3tools/client-runtime/state/unstarted-thread-model";
import { useDelayedStatus } from "../hooks/useDelayedStatus";
import { useTimelineFollow } from "./chat/useTimelineFollow";
import {
  type EnvironmentUnavailableState,
  useSystemComposerBanners,
} from "./chat/useSystemComposerBanners";
import { useDraftHeroLayoutTransition } from "./chat/useDraftHeroLayoutTransition";
import { useLocalDispatchState } from "./chat/useLocalDispatchState";
import { draftFanoutSelectionsAtom, draftSendState } from "./chat/chatViewSend";
import {
  isCompactCommandMessage,
  type LocalThreadErrorEntry,
  makeThreadErrorSetter,
} from "./ChatView.logic";

const EMPTY_PROVIDERS: ServerProvider[] = [];
const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);
const EMPTY_PROVIDER_MODELS: ServerProvider["models"] = [];
const EMPTY_USAGE_LIMIT_SOURCES: UsageLimitSourceSnapshots = [];
import {
  codexArtifactTemplatePromptToAppend,
  type CodexArtifactTemplate,
} from "@t3tools/shared/codexArtifactTemplates";

const EMPTY_FEEDBACK_SUBMISSIONS: ReadonlyArray<CodexFeedbackSubmission> = [];
const EMPTY_RUNS: ThreadStructure["runs"] = [];
const EMPTY_AUTO_UPDATE_ENVIRONMENTS: ReadonlyArray<EnvironmentPresentation> = [];
const EMPTY_COMPOSER_BANNER_ITEMS: ReadonlyArray<ComposerBannerStackItem> = [];

const EMPTY_PENDING_FILE_SURFACE_IDS: ReadonlySet<string> = new Set();

// Kept outside ChatView so V8 never context-allocates serverProjection into ChatView's shared
// closure scope, where unrelated memoized handlers or effects would pin replaced thread snapshots.
function findActiveProviderThread(
  projection: Pick<ThreadStructure, "thread" | "providerThreads"> | null,
) {
  const activeId = projection?.thread.activeProviderThreadId;
  return projection?.providerThreads.find((thread) => thread.id === activeId);
}

function hasUncommittedQueuedTurn(
  optimisticUserMessages: ReadonlyArray<{
    readonly id: MessageId;
    readonly inputIntent?: string | undefined;
  }>,
  committedMessages: ThreadStructure["messages"] | undefined,
): boolean {
  return optimisticUserMessages.some(
    (message) =>
      message.inputIntent === "queued_turn" &&
      !committedMessages?.some((committed) => committed.id === message.id),
  );
}

function deriveServerAcknowledgedUserMessageIds(
  committedServerMessageIds: ReadonlySet<MessageId>,
  projection: Pick<ThreadStructure, "messages"> | null,
): Set<MessageId> {
  const ids = new Set(committedServerMessageIds);
  for (const message of projection?.messages ?? []) {
    if (message.role === "user") ids.add(message.id);
  }
  return ids;
}

function isAnchorRunSettled(
  projection: Pick<ThreadStructure, "runs"> | null,
  anchorMessageId: MessageId | null,
): boolean {
  if (anchorMessageId === null) return false;
  const anchorRun = projection?.runs.find((run) => run.userMessageId === anchorMessageId);
  if (anchorRun === undefined) return false;
  return (
    anchorRun.status !== "preparing" &&
    anchorRun.status !== "queued" &&
    anchorRun.status !== "starting" &&
    anchorRun.status !== "running" &&
    anchorRun.status !== "waiting"
  );
}

export interface BotDetailsPanelControls {
  readonly open: boolean;
  readonly presentation: "inline" | "popover";
  readonly setOpen: (open: boolean) => void;
}

type ChatViewProps =
  | {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      onDiffPanelOpen?: () => void;
      reserveTitleBarControlInset?: boolean;
      forceExpandedMobileComposer?: boolean;
      /** A side chat in its parent's right panel; the parent keeps the keyboard and workspace UI. */
      embedded?: SideChatParentPanel;
      /** Dedicated clean `/bot` page mode: hides right panels, branch controls, and renders Bot header utilities. */
      botPage?: boolean;
      /** Hides the legacy Bot details card and queue dock in favor of Mission details or lane layout. */
      hideLegacyBotDetails?: boolean;
      botHeaderAddon?: ReactNode | ((controls: BotDetailsPanelControls) => ReactNode);
      botHeaderTrailing?: ReactNode | ((controls: BotDetailsPanelControls) => ReactNode);
      botSubHeader?: ReactNode;
      botPetVisualState?: BotPetVisualState | undefined;
      botActiveTaskCount?: number | undefined;
      botMissionDetails?: BotMissionDetailsState;
      routeKind: "server";
      draftId?: never;
    }
  | {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      onDiffPanelOpen?: () => void;
      reserveTitleBarControlInset?: boolean;
      forceExpandedMobileComposer?: boolean;
      embedded?: never;
      botPage?: never;
      hideLegacyBotDetails?: never;
      botHeaderAddon?: never;
      botHeaderTrailing?: never;
      botSubHeader?: never;
      botPetVisualState?: never;
      botActiveTaskCount?: never;
      botMissionDetails?: never;
      routeKind: "draft";
      draftId: DraftId;
    };

const DismissedFallbackWindowSchema = Schema.NullOr(Schema.String);

const ignoreComposerFocus = () => {};

function createPromptHistoryReader(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly entries: ReadonlyArray<TimelineEntry>;
  readonly renderedRows: ReturnType<typeof useQuietThreadVisibleTurnItems>;
  readonly isLeadingSlashSkill?: (name: string) => boolean;
}) {
  const { threadRef, entries, renderedRows, isLeadingSlashSkill } = input;
  return (): ComposerPromptHistory => {
    const history =
      threadRef && appAtomRegistry.get(environmentThreadDetails.historyAtom(threadRef));
    const rows =
      threadRef &&
      appAtomRegistry.get(environmentThreadDetails.quietVisibleTurnItemsAtom(threadRef));
    // A completed page can reach the store before React commits its timeline entries.
    const currentEntries =
      rows === null || rows === renderedRows
        ? entries
        : deriveTimelineEntriesFromVisibleTurnItems({
            visibleTurnItems: rows.filter(isCompleteTurnItemRow),
            optimisticMessages: [],
            anchoredMessages: entries.flatMap((entry) =>
              entry.kind === "message" && entry.projectedItem === undefined ? [entry.message] : [],
            ),
          });
    // Recall stops at the newest gap until it has loaded the prompts inside it.
    const gap = history?.gaps?.at(-1);
    const cursor = gap?.cursor ?? (history?.hasMoreHistory ? history.historyCursor : null);
    return {
      entries: buildComposerPromptHistoryEntries(
        currentEntries.flatMap((entry) =>
          entry.kind === "message" &&
          (gap === undefined ||
            entry.projectedItem === undefined ||
            entry.projectedItem.item.ordinal >= gap.ordinal)
            ? [entry.message]
            : [],
        ),
        isLeadingSlashSkill,
      ),
      earlier:
        threadRef && cursor !== null
          ? {
              cursor,
              load: async () => {
                await runAtomCommand(
                  appAtomRegistry,
                  threadEnvironment.loadEarlierHistory,
                  {
                    environmentId: threadRef.environmentId,
                    input: {
                      threadId: threadRef.threadId,
                      ...(gap === undefined ? {} : { gapSeamItemId: gap.seamItemId }),
                    },
                  },
                  { reportFailure: false },
                );
              },
            }
          : null,
    };
  };
}

const selectShellTitle = (shell: EnvironmentThreadShell | null) => shell?.title ?? null;
const selectShellProjectId = (shell: EnvironmentThreadShell | null) => shell?.projectId ?? null;
const selectShellWorktreePath = (shell: EnvironmentThreadShell | null) =>
  shell?.worktreePath ?? null;
const selectShellWorkspaceRoot = (shell: EnvironmentThreadShell | null) =>
  (shell?.workspace ? resolveWorkspaceCwd(shell.workspace) : undefined) ??
  shell?.worktreePath ??
  shell?.projectWorkspaceRoot ??
  null;
const UNMOUNTED_THREAD_FAMILY_ATOM = Atom.make(false);
const NO_THREAD_FAMILY_ATOM = Atom.make(AsyncResult.initial());
const selectThreadFamilySettled = (result: Parameters<typeof threadFamilyRead>[0]) =>
  threadFamilyRead(result) === "settled";

export default function ChatView(props: ChatViewProps) {
  const m = useMessages();
  const t = useUiTranslation();
  const gt = useGT();
  const messages = useMessages();
  const {
    environmentId,
    threadId,
    routeKind,
    onDiffPanelOpen,
    reserveTitleBarControlInset = true,
    forceExpandedMobileComposer = false,
    embedded: parentPanel,
    botPage = false,
    hideLegacyBotDetails,
    botHeaderAddon,
    botHeaderTrailing,
    botSubHeader,
    botPetVisualState,
    botActiveTaskCount,
    botMissionDetails,
  } = props;
  const embedded = parentPanel !== undefined;
  const hideLegacyBotChrome = botPage && hideLegacyBotDetails !== false;
  const view = useOwnerWindow();
  // A thread pop-out draws the whole workspace in its own window. It is pinned to its thread:
  // only the main window's chat follows the app's route and takes app-wide actions.
  const poppedOut = !embedded && view !== window;
  const panelHostRef = parentPanel?.hostRef ?? null;
  const panelHostProjectId = useQuietThreadShellSelector(panelHostRef, selectShellProjectId);
  const panelHostWorktreePath = useQuietThreadShellSelector(panelHostRef, selectShellWorktreePath);
  const panelHostWorkspaceRoot = useQuietThreadShellSelector(
    panelHostRef,
    selectShellWorkspaceRoot,
  );
  const canOperateThread = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const unarchiveThreadMutation = useOrchestrationCommand(threadEnvironment.unarchive, {
    reportFailure: false,
  });
  const [unarchivePendingThreadKey, setUnarchivePendingThreadKey] = useState<string | null>(null);
  const draftId = routeKind === "draft" ? props.draftId : null;
  const handleNewThread = useNewThreadHandler();
  const routeThreadRef = scopeThreadRef(environmentId, threadId);
  const routeThreadKey = scopedThreadKey(routeThreadRef);
  const currentRouteThreadKeyRef = useRef<string | null>(routeThreadKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the committed route thread key to a ref that async handlers check before applying results
  useLayoutEffect(() => {
    currentRouteThreadKeyRef.current = routeThreadKey;
    return () => {
      currentRouteThreadKeyRef.current = null;
    };
  }, [routeThreadKey]);
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const canWriteSourceControl = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const setThreadRuntimeMode = useOrchestrationCommand(threadEnvironment.setRuntimeMode, {
    reportFailure: false,
  });
  const setThreadInteractionMode = useOrchestrationCommand(threadEnvironment.setInteractionMode, {
    reportFailure: false,
  });
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const createAttachmentAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const interruptThreadTurn = useOrchestrationCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const loadEarlierThreadHistory = useAtomCommand(threadEnvironment.loadEarlierHistory, {
    label: t("load earlier thread history"),
    reportFailure: false,
  });
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();
  const primaryEnvironment = usePrimaryEnvironment();
  const environmentById = new Map(
    environments.map((environment) => [environment.environmentId, environment]),
  );
  const baseComposerDraftTarget: ScopedThreadRef | DraftId =
    routeKind === "server" ? routeThreadRef : props.draftId;
  const draftThread = useComposerDraftStore((store) =>
    routeKind === "server"
      ? store.getDraftSessionByRef(routeThreadRef)
      : draftId
        ? store.getDraftSession(draftId)
        : null,
  );
  const serverThreadShell = useQuietThreadShell(routeThreadRef);
  const routeThreadDetailRef = resolveThreadDetailRef(routeThreadRef, {
    shellExists: serverThreadShell !== null,
    waitForShell: draftThread !== null,
  });
  const serverThreadProjection = useThreadOutline(routeThreadDetailRef);
  const serverProjection = serverThreadProjection?.projection ?? null;
  const serverRunState = useThreadStructureValue(
    routeThreadDetailRef,
    runStateSelector(providersByEnvironment.get(environmentId)),
  );
  const serverPendingRequests = useThreadStructureValue(
    routeThreadDetailRef,
    selectPendingRequests,
  );
  // Only the shell-less fallback needs these; with a shell, the shell carries them.
  const fallbackDetailRef = serverThreadShell === null ? routeThreadDetailRef : null;
  const fallbackUpdatedAt = useThreadUpdatedAt(fallbackDetailRef);
  const fallbackLastVisitedAt = useThreadLastVisitedAt(fallbackDetailRef);
  const fallbackRowCounts = useThreadStructureValue(fallbackDetailRef, selectRowCounts);
  const serverThread =
    serverThreadShell !== null ||
    serverProjection === null ||
    fallbackUpdatedAt === null ||
    serverRunState === null ||
    fallbackRowCounts === null
      ? serverThreadShell
      : presentThreadShellFromProjection(environmentId, threadId, serverProjection, {
          updatedAt: fallbackUpdatedAt,
          lastVisitedAt: fallbackLastVisitedAt,
          latestRun: serverRunState.latestRun,
          runtime: serverRunState.runtime,
          ...fallbackRowCounts,
        });
  const promptRef = useRef("");
  const localComposerRef = useRef<ChatComposerHandle | null>(null);
  const composerRef = useComposerHandleContext() ?? localComposerRef;
  const queuedRunEditSkillsRef = useRef<ReadonlyArray<ComposerEffectiveSkill>>([]);
  const queuedRunEdit = useQueuedRunEdit({
    environmentId,
    routeThreadRef,
    currentRouteThreadKeyRef,
    threadDraftTarget: baseComposerDraftTarget,
    activeThreadId: serverThread !== null || draftThread !== null ? threadId : null,
    serverProjection,
    promptRef,
    composerRef,
    isLeadingSlashSkill: (name) =>
      findUserInvocableProviderSkill(queuedRunEditSkillsRef.current, name, {
        caseInsensitive: true,
      }) !== undefined,
  });
  const composerDraftTarget = queuedRunEdit.draftTarget;
  const reportedModelSelection = serverProjection
    ? deriveReportedModelSelection(serverProjection)
    : null;
  const threadStatus = useThreadStatus(routeThreadDetailRef);
  const threadSyncError = useThreadError(routeThreadDetailRef);
  const threadSyncPhase = resolveThreadSyncPhase({
    detailExists: serverProjection !== null,
    shellExists: serverThread !== null,
    status: threadStatus,
    hasError: threadSyncError !== null,
  });
  const syncingPrimaryThread =
    environmentId === primaryEnvironment?.environmentId &&
    threadSyncError === null &&
    (threadSyncPhase === "loading" || threadSyncPhase === "syncing");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep telemetry off the link while this view catches up.
  useEffect(
    () => (syncingPrimaryThread ? holdBrowserTraceUploads() : undefined),
    [syncingPrimaryThread],
  );
  const threadLoadError =
    threadSyncPhase === "failed" && serverProjection === null ? threadSyncError : null;
  // After a failed load the detail is still missing, and a send would treat the thread as empty.
  const threadDetailLoading = threadSyncPhase === "loading" || threadLoadError !== null;
  // Held back briefly, so a quick sync does not flash a status line at the end of the timeline.
  const delayedThreadSyncPhase = useDelayedStatus(routeThreadKey, threadSyncPhase);
  const activeProviderThread = findActiveProviderThread(serverProjection);
  const activeThreadLiveTokenUsage = latestProviderTurnTokenUsage(
    serverProjection ? keptProviderTurns(serverProjection) : [],
    serverProjection,
    activeProviderThread,
  );
  const serverConversationRows = useQuietThreadVisibleTurnItemsValue(
    routeThreadDetailRef,
    selectConversationRows,
  );
  const serverChatViewTimelineRows = useQuietThreadVisibleTurnItemsValue(
    routeThreadDetailRef,
    selectChatViewTimelineRows,
  );
  const serverCompactionRows = useQuietThreadVisibleTurnItemsValue(
    routeThreadDetailRef,
    selectCompactionRows,
  );
  const botMentionReceiptRows = useQuietThreadVisibleTurnItemsValue(
    routeThreadDetailRef,
    selectBotMentionReceiptRows,
  );
  const serverThreadHistory = useThreadHistory(routeThreadDetailRef);
  const loadOldestTimelineHistory = (signal: AbortSignal) => {
    if (routeThreadDetailRef === null) return;
    return loadEarlierThreadHistory(
      {
        environmentId: routeThreadDetailRef.environmentId,
        input: { threadId: routeThreadDetailRef.threadId, throughStart: true },
      },
      { signal },
    );
  };
  const hasDeferredTurnWork = useQuietThreadVisibleTurnItemsValue(
    routeThreadDetailRef,
    selectHasDeferredTurnWork,
  );
  const threadHistoryControls = (() => {
    const historyGaps = serverThreadHistory.gaps ?? [];
    if (
      routeThreadDetailRef === null ||
      (!shouldShowLoadEarlierControl(serverThreadHistory) &&
        historyGaps.length === 0 &&
        !hasDeferredTurnWork)
    ) {
      return undefined;
    }
    return {
      hasMoreHistory: serverThreadHistory.hasMoreHistory,
      loading: serverThreadHistory.loading,
      error: serverThreadHistory.error,
      gaps: historyGaps,
      onLoadEarlier: (throughEntryId, runId) => {
        void loadEarlierThreadHistory({
          environmentId: routeThreadDetailRef.environmentId,
          input: {
            threadId: routeThreadDetailRef.threadId,
            // This timeline draws gaps, so a target far back loads as the page around it.
            ...(throughEntryId === undefined ? {} : { throughEntryId, detach: true }),
            ...(runId === undefined ? {} : { runId }),
          },
        });
      },
      onLoadGap: (gapSeamItemId) =>
        loadEarlierThreadHistory({
          environmentId: routeThreadDetailRef.environmentId,
          input: { threadId: routeThreadDetailRef.threadId, gapSeamItemId },
        }),
    };
  })() as MessagesTimelineHistoryControls | undefined;
  const botMentionReceiptMessageIds = deriveBotMentionReceiptMessageIds(botMentionReceiptRows);
  const committedServerMessageIds = deriveCommittedServerUserMessageIds(serverConversationRows);
  // Queued messages have no turn item until starting, so cancellation must retire their optimistic rows
  // separately.
  const serverAcknowledgedUserMessageIds = deriveServerAcknowledgedUserMessageIds(
    committedServerMessageIds,
    serverProjection,
  );
  const settings = useEnvironmentSettings(environmentId);
  const botDisplayName = localizedBotName(settings.botName, m);
  const clientSettingsHydrated = useClientSettingsHydrated();
  const timestampFormat = settings.timestampFormat;
  const navigate = useNavigate();
  // Selects a quote link's location only: any other navigation would render the outgoing
  // thread once more before the route's params change.
  const routeCitationHref = useLocation({ select: selectAssistantCitationHref });
  const routeCitationKey = useLocation({ select: selectAssistantCitationKey });
  // A pop-out's quote is its own: the URL belongs to the main window.
  const popoutCitation = useThreadPopoutStore((state) =>
    poppedOut ? state.citations[routeThreadKey] : undefined,
  );
  const routeCitation =
    routeCitationHref === null ? null : assistantCitationFromLocation(routeCitationHref);
  const locationCitation = poppedOut ? (popoutCitation?.citation ?? null) : routeCitation;
  const citationActivation = poppedOut
    ? (popoutCitation?.activation ?? "")
    : (routeCitationKey ?? routeCitationHref ?? "");
  const citationRequest =
    useBookmarkJump(environmentId, threadId) ??
    ((locationCitation &&
    locationCitation.environmentId === environmentId &&
    locationCitation.threadId === threadId
      ? { citation: locationCitation, key: citationActivation }
      : null) as AssistantCitationRequest | null);
  useSideChatCitationReveal(
    embedded || poppedOut ? null : routeThreadRef,
    locationCitation,
    citationActivation,
  );
  const citationHistory = useCitedHistory(citationRequest);
  const { resolvedTheme } = useTheme();
  const composerRuntimeMode = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.runtimeMode ?? null,
  );
  const composerActiveProvider = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.activeProvider ?? null,
  );
  const composerModelSelectionExplicit = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.modelSelectionExplicit === true,
  );
  const composerSelectedModelSelection = useComposerDraftStore((store) => {
    const draft = store.getComposerDraft(composerDraftTarget);
    return draft?.activeProvider
      ? (draft.modelSelectionByProvider[draft.activeProvider] ?? null)
      : null;
  });
  const composerHasAttachments = useComposerDraftStore((store) => {
    const draft = store.getComposerDraft(composerDraftTarget);
    return (draft?.images.length ?? 0) > 0 || (draft?.files.length ?? 0) > 0;
  });
  const referencedThreadContexts = useComposerDraftStore(
    useShallow((store) => {
      const draft = store.getComposerDraft(composerDraftTarget);
      if (!draft?.threadContexts.length) return [];
      // Linked prompts can replace text without pruning stored context records.
      const referenced = new Set(collectInlineContextIds(draft.prompt));
      return draft.threadContexts.filter((record) => referenced.has(record.contextId));
    }),
  );
  const composerHasNonPromptContent = useComposerDraftStore((store) => {
    const draft = store.getComposerDraft(composerDraftTarget);
    return draft ? composerDraftHasUserContent({ ...draft, prompt: "" }) : false;
  });
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const composerImagesRef = useRef<ComposerImageAttachment[]>([]);
  const composerFilesRef = useRef<ComposerFileAttachment[]>([]);
  const composerTerminalContextsRef = useRef<TerminalContextDraft[]>([]);
  const branchToolbarRef = useRef<BranchToolbarHandle>(null);
  const citeAssistantText = (
    citation: AssistantCitation,
    sourceAnchor?: AssistantCitationSourceAnchor,
  ) => {
    const inserted = composerRef.current?.citeAssistantText(citation, sourceAnchor) ?? false;
    if (!inserted) {
      toastManager.add({
        type: "warning",
        title: t("The composer is not ready"),
        description: t(
          "Try citing the selection after the connection or pending input is resolved.",
        ),
      });
    }
    return inserted;
  };
  const citeAssistantTextStable = useStableCallback(citeAssistantText);
  const replyToResponseStable = useStableCallback((response: ResponseContextRecord) => {
    const accepted = composerRef.current?.replyToResponse(response) ?? false;
    if (!accepted) {
      toastManager.add({
        type: "warning",
        title: t("The composer is not ready"),
        description: t("Try replying after the connection or pending input is resolved."),
      });
    }
    return accepted;
  });
  const [isWorkspaceFileDragActive, setIsWorkspaceFileDragActive] = useState(false);
  const [optimisticBlobPreviews] = useState(createOptimisticBlobPreviews);
  const [heldOptimisticUserMessages, setHeldOptimisticUserMessages] = useState(() =>
    emptyOptimisticUserMessages(threadId),
  );
  // Acknowledged messages leave the timeline in the same render the server's copy enters it.
  const optimisticState = reconcileOptimisticUserMessages(
    heldOptimisticUserMessages,
    threadId,
    serverAcknowledgedUserMessageIds,
  );
  if (optimisticState !== heldOptimisticUserMessages) {
    // Idempotent, and a discarded render only delays revocation to the thread's end.
    optimisticBlobPreviews.handOff(optimisticState);
    setHeldOptimisticUserMessages(optimisticState);
  }
  const optimisticUserMessages = optimisticState.messages;
  const setOptimisticUserMessages = (action: SetStateAction<ChatMessage[]>) =>
    setHeldOptimisticUserMessages((state) =>
      applyOptimisticUserMessagesAction(state, threadId, action),
    );
  // Draft ids survive promotion and expire on navigation, keeping the pending resend scoped correctly.
  const [workLocallyResendDraftId, setWorkLocallyResendDraftId] = useState<DraftId | null>(null);
  const [feedbackSubmissionsByThreadKey, setFeedbackSubmissionsByThreadKey] = useState<
    Record<string, ReadonlyArray<CodexFeedbackSubmission>>
  >({});
  const feedbackSubmissions =
    feedbackSubmissionsByThreadKey[routeThreadKey] ?? EMPTY_FEEDBACK_SUBMISSIONS;
  const feedbackUploading = feedbackSubmissions.some(
    (submission) => submission.status === "uploading",
  );
  const [localDraftErrorsByDraftId, setLocalDraftErrorsByDraftId] = useState<
    Record<string, LocalThreadErrorEntry>
  >({});
  const [localServerErrorsByThreadKey, setLocalServerErrorsByThreadKey] = useState<
    Record<string, LocalThreadErrorEntry>
  >({});
  const isRevertingCheckpoint = useComposerDraftStore((store) =>
    store.rewindingThreadKeys.has(routeThreadKey),
  );
  const rewindingTarget = useComposerDraftStore((store) =>
    store.rewindingTargetByThreadKey.get(routeThreadKey),
  );

  const workspaceFileDragRouteKey = `${routeThreadKey}:${draftId ?? ""}`;
  const [workspaceFileDragRoute, setWorkspaceFileDragRoute] = useState(workspaceFileDragRouteKey);
  if (workspaceFileDragRoute !== workspaceFileDragRouteKey) {
    setWorkspaceFileDragRoute(workspaceFileDragRouteKey);
    setIsWorkspaceFileDragActive(false);
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window dragend listener that clears the workspace file drag state
  useEffect(() => {
    if (!isWorkspaceFileDragActive) return;
    const clearWorkspaceFileDrag = () => setIsWorkspaceFileDragActive(false);
    view.addEventListener("dragend", clearWorkspaceFileDrag);
    return () => view.removeEventListener("dragend", clearWorkspaceFileDrag);
  }, [isWorkspaceFileDragActive, view]);
  const prefersPlanSidebarSheet = useRightPanelSheetLayout();
  const isMobileViewport = useMediaQuery("max-sm");
  // Focusing the composer without a tap raises the on-screen keyboard on touch devices.
  const isCoarsePointer = useMediaQuery({ pointer: "coarse" });
  const [workspaceLayoutElement, setWorkspaceLayoutElement] = useState<HTMLDivElement | null>(null);
  const threadPanelPopoverAnchorRef = useRef<HTMLDivElement | null>(null);
  const [terminalUiLaunchContext, setTerminalUiLaunchContext] =
    useState<TerminalLaunchContext | null>(null);
  // Overrides chosen before a server thread's first turn; they belong to that thread only.
  const [pendingServerThreadEnvModeEntry, setPendingServerThreadEnvModeEntry] = useState<{
    readonly threadId: ThreadId;
    readonly mode: DraftThreadEnvMode;
  } | null>(null);
  const [pendingServerThreadBranchEntry, setPendingServerThreadBranchEntry] = useState<{
    readonly threadId: ThreadId;
    readonly branch: string | null;
  } | null>(null);
  const [
    pendingServerThreadStartFromOriginByThreadId,
    setPendingServerThreadStartFromOriginByThreadId,
  ] = useState<Record<string, boolean>>({});
  const legendListRef = useRef<LegendListRef | null>(null);
  const conversationArea = workspaceAreaProps("conversation", 1, gt`Conversation`);
  const [composerOverlayElement, setComposerOverlayElement] = useState<HTMLDivElement | null>(null);
  const [composerTimelineInset, setComposerTimelineInset] = useState(0);
  const composerTimelineInsetRef = useRef(0);
  const [composerReservedHeight, setComposerReservedHeight] = useState(0);
  const composerReservedHeightRef = useRef(0);
  const composerExpandedHeightRef = useRef(0);
  const [scrollToEndClearance, setScrollToEndClearance] = useState(0);
  const fanoutSelectionsAtom = draftFanoutSelectionsAtom(routeThreadKey);
  const { sendInFlight: sendInFlightRef } = draftSendState(routeThreadKey);
  const multipleModelSelections = useAtomValue(fanoutSelectionsAtom);
  const setMultipleModelSelections = (
    selections: SetStateAction<ReadonlyArray<ModelSelection> | null>,
  ) => {
    appAtomRegistry.update(fanoutSelectionsAtom, (current) =>
      typeof selections === "function" ? selections(current) : selections,
    );
  };
  const setMultipleModelSelectionsStable = useStableCallback(setMultipleModelSelections);
  const feedbackUploadsInFlightRef = useRef(new Set<string>());

  const terminalUiState = useTerminalUiStateStore((state) =>
    selectThreadTerminalUiState(state.terminalUiStateByThreadKey, routeThreadRef),
  );

  const fallbackDraftProjectRef = draftThread
    ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
    : null;
  const fallbackDraftProject = useProject(fallbackDraftProjectRef);
  const localDraftError = serverThread
    ? null
    : ((draftId ? localDraftErrorsByDraftId[draftId]?.message : null) ?? null);
  const localServerError = localServerErrorsByThreadKey[routeThreadKey]?.message ?? null;
  const promotedDraftError =
    serverThread && draftId ? localDraftErrorsByDraftId[draftId] : undefined;
  if (promotedDraftError !== undefined && draftId) {
    const remainingDraftErrors = { ...localDraftErrorsByDraftId };
    delete remainingDraftErrors[draftId];
    setLocalDraftErrorsByDraftId(remainingDraftErrors);
    const currentEntry = localServerErrorsByThreadKey[routeThreadKey];
    if (
      currentEntry === undefined ||
      (currentEntry.at <= promotedDraftError.at &&
        currentEntry.message !== promotedDraftError.message)
    ) {
      setLocalServerErrorsByThreadKey({
        ...localServerErrorsByThreadKey,
        [routeThreadKey]: promotedDraftError,
      });
    }
  }
  const nowMinute = useNowMinute();
  const draftSettings = draftThread
    ? resolveProjectSettings(settings, draftThread.projectId, fallbackDraftProject ?? undefined)
        .settings
    : settings;
  const draftDefaultModelSelection = draftThread ? draftSettings.defaultModelSelection : null;
  const draftRequiresMultipleRoots =
    draftThread !== null &&
    ((draftThread.selectedProjectIds?.length ?? 0) >= 2 ||
      workspaceConfigRequiresMultipleRoots(fallbackDraftProject?.workspaceConfig));
  const draftProviderStatuses = draftThread
    ? (providersByEnvironment.get(draftThread.environmentId) ?? [])
    : EMPTY_PROVIDERS;
  // A multi-root draft must not resolve to a provider that cannot bind multiple repositories.
  const eligibleDraftProviders = draftRequiresMultipleRoots
    ? draftProviderStatuses.filter((provider) => provider.supportsMultipleRoots !== false)
    : draftProviderStatuses;
  const draftDefaultProviderSupportsMultipleRoots =
    !draftRequiresMultipleRoots ||
    draftDefaultModelSelection === null ||
    draftProviderStatuses.find(
      (provider) => provider.instanceId === draftDefaultModelSelection.instanceId,
    )?.supportsMultipleRoots !== false;
  const draftModelResolution = draftThread
    ? resolveNewThreadModelSelection({
        defaultSelection:
          (draftDefaultProviderSupportsMultipleRoots ? draftDefaultModelSelection : null) ??
          resolveProjectDefaultProviderModelSelection(
            eligibleDraftProviders,
            settings,
            draftThread.projectId,
          ),
        fallbackSelection: settings.fallbackModelSelection,
        providers: eligibleDraftProviders,
        settings: draftSettings,
        projectId: draftThread.projectId,
        now: Date.parse(`${nowMinute}:00Z`),
      })
    : null;
  const draftFallback = draftModelResolution?.fallback ? draftModelResolution : null;
  const localDraftThread = draftThread
    ? buildLocalDraftThread(
        threadId,
        draftThread,
        (draftFallback || draftDefaultModelSelection ? draftModelResolution?.selection : null) ??
          NO_PROVIDER_MODEL_SELECTION,
        messages,
      )
    : undefined;
  const isServerThread = serverThread !== null;
  const followsVirtualModel =
    !isServerThread &&
    !!(draftFallback ? draftSettings.fallbackModelSelection : draftDefaultModelSelection)
      ?.virtualModelId;
  const serverThreadProviders = serverThread
    ? (providersByEnvironment.get(serverThread.environmentId) ?? [])
    : [];
  const serverThreadModelSelection = serverThread
    ? resolveUnstartedThreadModelSelection(serverThread, serverThreadProviders, () =>
        resolveProjectDefaultProviderModelSelection(
          serverThreadProviders.filter((provider) => provider.installed),
          settings,
          serverThread.projectId,
        ),
      )
    : null;
  const activeThread =
    serverThread && serverThreadModelSelection
      ? serverThreadModelSelection === serverThread.modelSelection
        ? serverThread
        : { ...serverThread, modelSelection: serverThreadModelSelection }
      : localDraftThread;
  const serverLatestRun = serverRunState?.latestRun ?? null;
  const serverActivityRun = serverRunState?.activityRun ?? null;
  const serverRuntime = serverRunState?.runtime ?? null;
  const runlessWorkStartedAt = serverRunState?.runlessWorkStartedAt ?? null;
  const providerSubagentStatus = serverRunState?.providerSubagentStatus ?? null;
  const sideThreadKind = serverThread === null ? null : sideThreadKindOf(serverThread.source);
  const isProviderSubagent =
    sideThreadKind !== null && sideThreadComposer(sideThreadKind) === "read-only";
  const supportsProviderSwitchingViaHandoff = threadSupportsProviderHandoff(serverProjection);
  const activeLatestRun = isServerThread ? serverLatestRun : (activeThread?.latestRun ?? null);
  const activeActivityRun = isServerThread ? serverActivityRun : (activeThread?.latestRun ?? null);
  const activeRuntime = isServerThread ? serverRuntime : (activeThread?.runtime ?? null);
  const hasHeldQueuedRuns =
    isServerThread &&
    serverProjection?.runs.some((run) => run.status === "queued" && run.queueHeld === true) ===
      true;
  const resumableRunId = isServerThread ? (serverRunState?.resumableRunId ?? null) : null;
  const canResume =
    serverProjection !== null &&
    canResumeThread(serverProjection, resumableRunId, hasHeldQueuedRuns);
  const parentSubagentThreadId =
    activeThread?.lineage.relationshipToParent === "subagent"
      ? activeThread.lineage.parentThreadId
      : null;
  const parentSubagentEnvironmentId = activeThread?.environmentId ?? null;
  const parentSubagentThreadRef = (() => {
    if (parentSubagentEnvironmentId === null || parentSubagentThreadId === null) {
      return null;
    }
    return scopeThreadRef(parentSubagentEnvironmentId, parentSubagentThreadId);
  })();
  const parentSubagentTitle = useQuietThreadShellSelector(
    parentSubagentThreadRef,
    selectShellTitle,
  );
  // Workflow threads open with a script; their replacement plan lives on the parent's coordinator row.
  const workflowOpeningParentId =
    serverProjection === null
      ? null
      : workflowOpeningParentThreadId({
          thread: serverProjection.thread,
          messages: serverProjection.messages,
        });
  const workflowOpeningParentProjection = useThreadOutline(
    workflowOpeningParentId === null || parentSubagentEnvironmentId === null
      ? null
      : scopeThreadRef(parentSubagentEnvironmentId, workflowOpeningParentId),
  );
  const workflowOpening =
    serverProjection === null || workflowOpeningParentId === null
      ? null
      : resolveWorkflowOpening(
          {
            thread: serverProjection.thread,
            messages: serverProjection.messages,
            parentSubagents: workflowOpeningParentProjection?.projection.subagents ?? null,
          },
          messages,
        );
  // A linked environment's agent may have delegated this thread from there.
  const delegatedFrom = activeThread?.delegatedFrom ?? null;
  const delegatedFromEnvironment = useEnvironment(delegatedFrom?.environmentId ?? null);
  const delegatedFromRef =
    delegatedFrom === null
      ? null
      : scopeThreadRef(delegatedFrom.environmentId, delegatedFrom.threadId);
  // The title it had at delegation, until this client sees the parent itself.
  const delegatedFromTitle = useQuietThreadShellSelector(delegatedFromRef, selectShellTitle);
  const contextThreadId = activeThread ? sideChatContextThreadId(activeThread.lineage) : null;
  const sideChatParentRef =
    contextThreadId === null || !activeThread
      ? null
      : scopeThreadRef(activeThread.environmentId, contextThreadId);
  const sideChatParentTitle = useQuietThreadShellSelector(sideChatParentRef, selectShellTitle);
  const parentThreadLink = (() => {
    if (sideChatParentRef !== null) {
      const title = sideChatParentTitle ?? gt`Parent thread`;
      // Embedded in its parent's panel, the parent is the view around it.
      if (
        parentPanel !== undefined &&
        scopedThreadKey(parentPanel.hostRef) === scopedThreadKey(sideChatParentRef)
      ) {
        return { title, sideChat: true };
      }
      return {
        title,
        sideChat: true,
        open: (): void => {
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(sideChatParentRef),
          });
        },
      };
    }
    if (parentSubagentThreadRef !== null) {
      const title = parentSubagentTitle ?? gt`Parent thread`;
      // Embedded in its parent's panel, the parent is the view around it.
      if (
        parentPanel !== undefined &&
        scopedThreadKey(parentPanel.hostRef) === scopedThreadKey(parentSubagentThreadRef)
      ) {
        return { title };
      }
      return {
        title,
        open: (): void => {
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(
              resolveThreadOpenRoute(
                parentSubagentThreadRef,
                readThreadShell(parentSubagentThreadRef),
                view !== window,
              ),
            ),
          });
        },
      };
    }
    const task = verificationTaskLink(
      activeThread,
      activeThread
        ? environmentById.get(activeThread.environmentId)?.serverConfig?.environment.capabilities
        : undefined,
    );
    if (task) {
      return {
        title: activeThread?.title || task.workItemId,
        relation: { label: gt`Verified run for task`, actionLabel: gt`Open task` },
        open: () => {
          void navigate({
            to: "/requirements",
            search: { environmentId: task.detailEnvironmentId, ...task },
          });
        },
      };
    }
    // An agent step of a workflow run leads back to the run, which is where its work is read.
    const workflowRun = activeThread?.workflowRun ?? null;
    if (workflowRun !== null) {
      return {
        title: `${workflowRun.workflow} · ${workflowRun.step}`,
        relation: { label: gt`Step of the workflow run`, actionLabel: gt`Open run` },
        open: (): void => {
          void navigate({
            to: "/workflows",
            search: { env: workflowRun.environmentId, run: workflowRun.runId },
          });
        },
      };
    }
    if (delegatedFrom === null || delegatedFromRef === null) return null;
    const parentRef = delegatedFromRef;
    const title = delegatedFromTitle ?? delegatedFrom.title;
    const environmentLabel =
      delegatedFromEnvironment?.label ?? activeThread?.linkOrigin?.label ?? "";
    // Embedded in its parent's panel, the parent is the view around it.
    if (
      parentPanel !== undefined &&
      scopedThreadKey(parentPanel.hostRef) === scopedThreadKey(parentRef)
    ) {
      return { title, environmentLabel };
    }
    return {
      title,
      environmentLabel,
      // Only an environment this client is connected to can open the parent.
      ...(delegatedFromEnvironment === null
        ? {}
        : {
            open: (): void => {
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(parentRef),
              });
            },
          }),
    };
  })();
  // The header's breadcrumb opens a parent in this environment only.
  const headerParentThreadLink =
    parentSubagentThreadRef === null
      ? null
      : {
          threadId: parentSubagentThreadRef.threadId,
          title: parentSubagentTitle ?? gt`Parent thread`,
        };
  // The read-only snapshot a delegated child was warm-started with, when it forked context.
  const delegatedContextSource = serverProjection?.thread.delegatedContextSource ?? null;
  // Embedded in the source's own panel, the source is the view around this child.
  const delegatedContextSourceIsHost =
    delegatedContextSource !== null &&
    parentPanel !== undefined &&
    parentPanel.hostRef.environmentId === environmentId &&
    parentPanel.hostRef.threadId === delegatedContextSource.sourceThreadId;
  const { threadError, sessionDismissal: threadErrorSessionDismissal } = resolveThreadErrorBanner({
    isServerThread,
    localServerError,
    localDraftError,
    runtimeError: serverRuntime?.lastError ?? null,
    runtimeErrorSource: serverRuntime?.lastErrorSource ?? null,
  });
  const threadErrorBannerKey =
    threadErrorSessionDismissal === null
      ? null
      : getThreadErrorBannerKey(
          routeThreadKey,
          threadErrorSessionDismissal.error,
          threadErrorSessionDismissal.source,
        );
  const visibleThreadError = shouldShowThreadErrorBanner(
    routeThreadKey,
    threadError,
    isThreadErrorBannerDismissedForSession(threadErrorBannerKey),
  )
    ? threadError
    : null;
  const [, setThreadErrorBannerDismissTick] = useState(0);
  const threadErrorIsServerRuntimeError =
    localServerError === null && visibleThreadError === serverRuntime?.lastError;
  const defaultRuntimeMode = resolveProjectSettings(settings, activeThread?.projectId ?? null)
    .settings.defaultRuntimeMode;
  const runtimeMode =
    composerRuntimeMode ??
    (isServerThread ? activeThread?.runtimeMode : undefined) ??
    defaultRuntimeMode;
  const isLocalDraftThread = !isServerThread && localDraftThread !== undefined;
  const canCheckoutPullRequestIntoThread = canWriteSourceControl && isLocalDraftThread;
  const activeThreadId = activeThread?.id ?? null;
  // Turn items can lag projection hydration; keep the environment locked through that gap.
  const activeMessageCount = isServerThread
    ? Math.max(committedServerMessageIds.size, serverProjection?.messages.length ?? 0)
    : 0;
  const runningTerminalIds = useThreadRunningTerminalIds({
    environmentId: activeThread?.environmentId ?? null,
    threadId: activeThreadId,
  });
  const activeThreadKnownSessionsRaw = useKnownTerminalSessions({
    environmentId: activeThread?.environmentId ?? null,
    threadId: activeThreadId,
  });
  const activeThreadKnownSessions = (() => {
    if (activeThreadId === null || activeThreadKnownSessionsRaw === null) {
      return [];
    }
    return activeThreadKnownSessionsRaw.filter(
      (session) => session.target.threadId === activeThreadId,
    );
  })();
  const activeServerOrderedTerminalIds = activeThreadKnownSessions.map(
    (session) => session.target.terminalId,
  );
  const activeTerminalLabelsById = (() => {
    const labels = new Map<string, string>();
    for (const session of activeThreadKnownSessions) {
      labels.set(
        session.target.terminalId,
        resolveTerminalSessionLabel(session.target.terminalId, session.state.summary, messages),
      );
    }
    return labels;
  })();
  const activeTerminalSessionsById = (() => {
    const sessions = new Map<string, TerminalSummary>();
    for (const session of activeThreadKnownSessions) {
      if (session.state.summary !== null) {
        sessions.set(session.target.terminalId, session.state.summary);
      }
    }
    return sessions;
  })();
  const activeThreadRef = useActiveThreadRef(activeThread);
  const activeThreadKey = activeThreadRef ? scopedThreadKey(activeThreadRef) : null;
  const activeEnvironmentServerBrowser = useEnvironmentSupportsServerBrowser(
    activeThreadRef?.environmentId ?? null,
  );
  const browserAvailable = isPreviewSupportedInRuntime() || activeEnvironmentServerBrowser;
  const activeThreadShell = serverThread;
  const limitRecoveryRun =
    serverRuntime?.status === "failed" && serverRuntime.lastErrorClass === "usage_limit"
      ? (activeThreadShell?.latestRun ?? null)
      : null;
  // The recovery banner offers Wake now for a snooze it set.
  const limitRecoveryHoldsSnooze = limitRecoveryOwnsSnooze({
    runId: limitRecoveryRun?.runId,
    resetAt: serverRuntime?.usageLimitResetAt,
    recovery: activeThreadShell?.limitRecovery,
    snoozedUntil: activeThreadShell?.snoozedUntil,
  });
  const timelineThreadError =
    limitRecoveryRun !== null && visibleThreadError === serverRuntime?.lastError
      ? null
      : visibleThreadError;

  const [timelineAnchor, setTimelineAnchor] = useState<{
    readonly threadKey: string | null;
    readonly messageId: MessageId | null;
  }>({ threadKey: activeThreadKey, messageId: null });
  if (timelineAnchor.threadKey !== activeThreadKey) {
    setTimelineAnchor({ threadKey: activeThreadKey, messageId: null });
  }
  const timelineAnchorMessageId = timelineAnchor.messageId;
  // LegendList never recomputes anchored end-space geometry, leaving phantom scroll range after content fits.
  const anchorRunSettled = isAnchorRunSettled(serverProjection, timelineAnchorMessageId);
  if (anchorRunSettled) {
    setTimelineAnchor({ threadKey: activeThreadKey, messageId: null });
  }
  const storedRightPanelState = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, activeThreadRef),
  );
  const rightPanelState = poppedOut
    ? withoutConversationSurfaces(storedRightPanelState)
    : storedRightPanelState;
  const shouldUsePlanSidebarSheet = prefersPlanSidebarSheet && rightPanelState.maximized !== true;
  const activeRightPanelSurface = rightPanelState.isOpen
    ? (rightPanelState.surfaces.find((surface) => surface.id === rightPanelState.activeSurfaceId) ??
      null)
    : null;
  const diffOpen =
    activeRightPanelSurface?.kind === "diff" &&
    activeRightPanelSurface.sourceThreadRef === undefined;
  const activePreviewState = useThreadPreviewState(activeThreadRef);
  const activePreviewServerEpoch = activePreviewState.serverEpoch;
  const resolvePreviewRuntimeTabId = activeThreadRef
    ? (tabId: string) => previewRuntimeTabId(activeThreadRef, activePreviewServerEpoch, tabId)
    : undefined;
  const activePreviewMiniPlayer = usePreviewMiniPlayerStore((state) =>
    selectThreadPreviewMiniPlayer(state.byThreadKey, activeThreadRef),
  );
  const panelTerminalIds = new Set(
    rightPanelState.surfaces.flatMap((surface) =>
      surface.kind === "terminal" ? surface.terminalIds : [],
    ),
  );
  const canReuseTerminal = activeThreadKnownSessionsRaw !== null;
  const previewPanelOpen = activeRightPanelSurface?.kind === "preview" && browserAvailable;
  const rightPanelOpen = rightPanelState.isOpen;
  const { active: panelAnimationsActive, durationMs: panelAnimationDurationMs } =
    usePanelAnimationSettings();
  // `usePanelPresence` keeps the last open value and compares it by identity, so it takes the
  // store's own object. An object built in this render is new each time, and renders forever.
  const rightPanelPresence = usePanelPresence(
    rightPanelOpen && activeThreadRef !== null,
    storedRightPanelState,
    panelAnimationsActive,
    activeThreadKey,
    panelAnimationDurationMs,
  );
  const rightPanelPresent = rightPanelPresence.present;
  // Bot pages own their top strip, so the split controls move into the panel tab bar there too.
  const rightPanelControlsInPanel =
    (shouldUsePlanSidebarSheet || botPage) && rightPanelPresent && rightPanelOpen;
  // What the panel draws, which outlives `rightPanelState` while the panel animates closed.
  const renderedRightPanelState =
    rightPanelPresence.value !== null && poppedOut
      ? withoutConversationSurfaces(rightPanelPresence.value)
      : rightPanelPresence.value;
  const renderedRightPanelSurfaces = renderedRightPanelState?.surfaces ?? [];
  const renderedRightPanelSurface =
    renderedRightPanelSurfaces.find(
      (surface) => surface.id === renderedRightPanelState?.activeSurfaceId,
    ) ?? null;
  const previewMiniPlayerVisible = shouldRenderPreviewMiniPlayer(
    activePreviewMiniPlayer?.source ?? null,
    renderedRightPanelSurface,
  );
  const canMaximizeRightPanel = rightPanelOpen;
  // An embedded side chat has no panel; a stale maximized flag would hide its own column.
  const rightPanelMaximized =
    !embedded && canMaximizeRightPanel && rightPanelState.maximized === true;
  const inlineRightPanelOwnsTitleBar = rightPanelOpen && !shouldUsePlanSidebarSheet;
  // The fixed window overlay holds the split toggle whenever the sheet does not own it.
  const headerReservesTitlebarControls =
    !inlineRightPanelOwnsTitleBar && !rightPanelControlsInPanel;
  const [threadPanelPopoverHandle] = useState(PopoverCreateHandle);
  const [chatCanvasStore] = useState(createChatCanvasStore);

  const latestRunSettled = isLatestRunSettled(activeLatestRun, activeRuntime);
  const activeThreadEnvironmentId = activeThread?.environmentId;
  const activeThreadProjectId = activeThread?.projectId;
  const activeProjectRef =
    activeThreadEnvironmentId !== undefined && activeThreadProjectId !== undefined
      ? scopeProjectRef(activeThreadEnvironmentId, activeThreadProjectId)
      : null;
  const activeProject = useProject(activeProjectRef);
  const canMoveWorkspace = useAtomValue(canMoveThreadWorkspaceAtom(environmentId));
  const workspacePath =
    activeThread?.worktreePath ??
    activeThreadShell?.projectWorkspaceRoot ??
    activeProject?.workspaceRoot;
  const missingPath = missingWorkspacePath(serverRuntime?.lastError);
  const workspaceError =
    missingPath !== undefined || serverRuntime?.lastErrorCode === WORKSPACE_MISSING_ERROR_CODE;
  const workspaceRecovery = useEnvironmentQuery(
    isServerThread && workspacePath !== undefined && missingPath === workspacePath
      ? filesystemEnvironment.workspaceRecovery({
          environmentId,
          input: {
            path: workspacePath,
            failureKey: serverRuntime?.lastErrorSource ?? activeLatestRun?.runId ?? routeThreadKey,
          },
        })
      : null,
  );
  const missingWorkspace =
    isServerThread &&
    workspacePath !== undefined &&
    missingPath === workspacePath &&
    // A failed check, such as on a connection without filesystem read, must not block sending.
    workspaceRecovery.error === null &&
    workspaceRecovery.data?.entries[0]?.kind !== "directory"
      ? {
          path: workspacePath,
          canLeaveProject: activeThreadShell?.lineage.sideChat !== true,
          changeProject:
            !activeThread?.worktreePath &&
            workspacePath === activeProject?.workspaceRoot &&
            activeProject?.isScratch !== true,
          canMove:
            canMoveWorkspace &&
            canOperateThread &&
            activeThreadShell?.archivedAt === null &&
            activeThreadShell.workspace === undefined &&
            activeThreadShell.lineage.relationshipToParent !== "subagent" &&
            threadCanStartHandoff(activeThreadShell.handoff),
        }
      : null;
  const activeProjectSettings = resolveProjectSettings(
    settings,
    activeProject?.id ?? null,
    activeProject ?? undefined,
  );
  const activeProjectScripts = activeProject ? resolveProjectScripts(settings, activeProject) : [];
  const { projectCloneBannerItem, projectCloneSendBlockReason } =
    useProjectCloneBanner(activeProjectRef);
  const activeProjectDefaultModelSelection =
    !isServerThread && (draftFallback || draftDefaultModelSelection)
      ? (draftModelResolution?.selection ?? null)
      : activeProjectSettings.settings.defaultModelSelection;
  const isActiveBot =
    isServerThread &&
    activeThreadShell?.archivedAt === null &&
    settings.botEnabled === true &&
    settings.botThreadId === activeThread?.id;
  const handleNewThreadInActiveProject = () => {
    if (isActiveBot) {
      const candidates = filterNonBotProjects(
        readProjects(),
        readThreadShells(),
        appAtomRegistry.get(environmentServerConfigsAtom),
      );
      const fallbackProject = candidates.find((project) => !project.isScratch) ?? candidates[0];
      startNewThreadForProject(
        fallbackProject ? scopeProjectRef(fallbackProject.environmentId, fallbackProject.id) : null,
        handleNewThread,
      );
      return;
    }
    startNewThreadForProject(
      activeProjectRef && readNewThreadProjectRef(activeProjectRef),
      handleNewThread,
    );
  };
  const handleNewThreadInActiveProjectStable = useStableCallback(handleNewThreadInActiveProject);
  const projectGroupingSettings = selectProjectGroupingSettings(settings);
  const activeDraftLogicalProjectKey =
    !isServerThread &&
    activeProject &&
    (draftThread?.selectedProjectIds?.length ?? 0) < 2 &&
    !isMultiRootProject(activeProject)
      ? deriveLogicalProjectKeyFromSettings(activeProject, projectGroupingSettings)
      : undefined;
  const handleOpenDraftProjectSettings = () => {
    if (!activeDraftLogicalProjectKey) return;
    void navigate({
      to: "/projects/$projectKey",
      params: { projectKey: activeDraftLogicalProjectKey },
    });
  };
  const handleOpenDraftProjectSettingsStable = useStableCallback(handleOpenDraftProjectSettings);
  const activeEnvironmentBootstrapComplete = useEnvironmentShellHasSnapshot(
    activeThread?.environmentId ?? null,
  );
  const activeProjectKey = activeProject
    ? `${activeProject.environmentId}:${activeProject.workspaceRoot}`
    : null;
  const [pendingFileSurfaceIdsByProject, setPendingFileSurfaceIdsByProject] = useState<
    ReadonlyMap<string, ReadonlySet<string>>
  >(() => new Map());
  const pendingFileSurfaceIds = activeProjectKey
    ? (pendingFileSurfaceIdsByProject.get(activeProjectKey) ?? EMPTY_PENDING_FILE_SURFACE_IDS)
    : EMPTY_PENDING_FILE_SURFACE_IDS;
  const handleFilePendingChange = (relativePath: string, pending: boolean) => {
    if (!activeProjectKey) return;
    setPendingFileSurfaceIdsByProject((currentByProject) => {
      const current = currentByProject.get(activeProjectKey) ?? EMPTY_PENDING_FILE_SURFACE_IDS;
      const surfaceId = `file:${relativePath}`;
      if (current.has(surfaceId) === pending) return currentByProject;
      const next = new Set(current);
      if (pending) next.add(surfaceId);
      else next.delete(surfaceId);
      const nextByProject = new Map(currentByProject);
      if (next.size === 0) nextByProject.delete(activeProjectKey);
      else nextByProject.set(activeProjectKey, next);
      return nextByProject;
    });
  };
  const handleFilePendingChangeStable = useStableCallback(handleFilePendingChange);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops file surfaces from the right panel store once bootstrap shows the thread has no workspace
  useEffect(() => {
    if (!activeThreadRef || !activeEnvironmentBootstrapComplete) return;
    useRightPanelStore.getState().reconcileFileSurfaces(activeThreadRef, activeProject !== null);
  }, [activeEnvironmentBootstrapComplete, activeProject, activeThreadRef]);

  const activeEnvironment =
    activeThread == null ? null : (environmentById.get(activeThread.environmentId) ?? null);
  const activeEnvironmentUnavailable =
    activeEnvironment !== null && activeEnvironment.connection.phase !== "connected";
  const activeEnvironmentUnavailableLabel = activeEnvironment?.label ?? null;
  const activeEnvironmentUnavailableState = (() => {
    if (!activeEnvironmentUnavailable || !activeEnvironmentUnavailableLabel || !activeEnvironment) {
      return null;
    }

    return {
      environmentId: activeEnvironment.environmentId,
      label: activeEnvironmentUnavailableLabel,
      connection: activeEnvironment.connection,
    };
  })() as EnvironmentUnavailableState | null;
  const activeProjectIsScratch =
    activeProject !== null &&
    isScratchProject(
      activeProject,
      environmentById.get(activeProject.environmentId)?.serverConfig?.scratchWorkspaceRoot ?? null,
    );
  const isAdhocGroupDraft = !isServerThread && (draftThread?.selectedProjectIds?.length ?? 0) >= 2;
  const logicalProjectEnvironments = useLogicalProjectEnvironments(
    activeProject,
    activeProjectIsScratch && draftId !== null,
    draftId !== null,
    isAdhocGroupDraft ? draftThread?.selectedProjectIds : undefined,
  );
  const hasMultipleEnvironments = logicalProjectEnvironments.length > 1;
  const canAutoBalanceEnvironments = hasMultipleEnvironments && !activeProjectIsScratch;
  const activeEnvironmentOption =
    logicalProjectEnvironments.find(
      (environment) => environment.environmentId === activeThread?.environmentId,
    ) ?? null;
  const showComposerEnvironmentIndicator = shouldShowEnvironmentIndicator({
    activeEnvironment: activeEnvironmentOption,
    canPickEnvironment: hasMultipleEnvironments,
  });

  const pullRequestLinking = usePullRequestLinking(environmentId);
  // Best effort: the thread already exists, so a failed link is only logged.
  const linkCheckoutPullRequest = useStableCallback((threadRef: ScopedThreadRef, url: string) => {
    pullRequestLinking.changeLink(threadRef, url, true).catch((error: unknown) => {
      console.warn("Failed to link the checked-out pull request to its thread.", error);
    });
  });
  const { handlePreparedPullRequestThreadStable, openPullRequestDialogStable } =
    usePullRequestDraftThread({
      routeKind,
      draftId,
      settings,
      projectGroupingSettings,
      activeProject,
      activeThreadKey,
      isServerThread,
      canCheckoutPullRequestIntoThread,
    });
  const serverConfig = activeThread
    ? (activeEnvironment?.serverConfig ?? null)
    : (primaryEnvironment?.serverConfig ?? null);
  const providerEnvironmentId = (activeThread ? activeEnvironment : primaryEnvironment)
    ?.environmentId;
  const providerCwd = activeProject
    ? projectScriptCwd({
        project: { cwd: activeProject.workspaceRoot },
        worktreePath: activeThread?.worktreePath ?? null,
      })
    : null;
  const providerStatuses = resolveProvidersForCwd(
    (providerEnvironmentId === undefined
      ? undefined
      : providersByEnvironment.get(providerEnvironmentId)) ?? EMPTY_PROVIDERS,
    providerCwd,
  );
  const composerModelSelectionApplies = draftModelSelectionApplies(
    { modelSelectionExplicit: composerModelSelectionExplicit },
    threadHasStarted(activeThread) || followsVirtualModel,
  );
  const selectedProviderByThreadId = composerModelSelectionApplies ? composerActiveProvider : null;
  const unboundDraftModel =
    !isServerThread && !composerModelSelectionExplicit
      ? draftModelResolution?.selection?.virtualModelId
      : null;
  const unboundModelMessage = unboundDraftModel
    ? t('Virtual model "{model}" is not bound. Configure it in Settings → Providers.', {
        model:
          settings.virtualModels?.[unboundDraftModel]?.name ??
          virtualModelName(unboundDraftModel, t),
      })
    : null;
  // A handoff can start in the detail projection before the shell catches up.
  const composerThreadModelSelection =
    serverProjection &&
    serverProjection.thread.modelSelection.instanceId !== activeThread?.modelSelection.instanceId &&
    serverLatestRun?.requestedAt &&
    serverLatestRun.requestedAt > (activeThread?.latestRun?.requestedAt ?? "")
      ? serverProjection.thread.modelSelection
      : activeThread?.modelSelection;
  const threadProvider =
    composerThreadModelSelection?.instanceId ??
    activeProjectDefaultModelSelection?.instanceId ??
    null;
  const lockedProvider = deriveLockedProvider({
    thread: activeThread,
    selectedProvider: selectedProviderByThreadId,
    threadProvider,
    providers: providerStatuses,
  });
  const modelPickerLockedProvider = supportsProviderSwitchingViaHandoff ? null : lockedProvider;
  const pullRequestsCapabilityKnown = serverConfig !== null;
  const supportsPullRequests = serverConfig !== null;
  const attachmentEnvironmentConfig = environmentById.get(environmentId)?.serverConfig ?? null;
  const attachmentUploadsCapabilityKnown = attachmentEnvironmentConfig !== null;
  const supportsQuestionAttachments = attachmentEnvironmentConfig !== null;
  const supportsAttachmentUploads = attachmentEnvironmentConfig !== null;
  const { maxFileAttachmentBytes, indirectRoute } = environmentFileUploadLimit(
    attachmentEnvironmentConfig,
    Option.getOrNull(usePreparedConnection(environmentId)),
  );
  const hasSecuredKeys = useComposerDraftStore(
    (store) =>
      draftId !== null &&
      pastedSecretReferenceFiles(store.getComposerDraft(draftId)?.prompt ?? "").length > 0,
  );
  const workspaceLocked =
    Boolean(activeThread) &&
    isThreadEnvironmentLocked({
      messageCount: activeMessageCount,
      hasRuntime: activeRuntime !== null,
      activeProviderThreadId: serverThread?.activeProviderThreadId ?? null,
    });
  const machineLocked = workspaceLocked || hasSecuredKeys;
  // onEnvironmentChange only retargets an unsent draft. machineLocked alone does not
  // rule out a started thread: one whose machine is offline never loads its
  // messages, so it would otherwise be offered a machine picker that does nothing.
  const canChangeEnvironment =
    hasMultipleEnvironments && !machineLocked && draftId !== null && !draftThread?.promotedTo;

  const loadBalancingSettings = useClientSettings((settings) => ({
    loadBalancingEnabled: settings.loadBalancingEnabled,
    loadBalancingWeights: settings.loadBalancingWeights,
  }));
  const automaticEnvironment = Boolean(
    clientSettingsHydrated &&
    draftId &&
    !machineLocked &&
    canAutoBalanceEnvironments &&
    loadBalancingSettings.loadBalancingEnabled &&
    draftThread?.environmentSelection !== "manual" &&
    (!composerHasAttachments || Boolean(draftThread?.loadBalancedEnvironmentId)) &&
    (!draftThread?.branch || draftThread.environmentSelection === "auto") &&
    !draftThread?.worktreePath,
  );
  const agentRoutingAllowed = Boolean(
    clientSettingsHydrated &&
    draftId &&
    !machineLocked &&
    !draftThread?.promotedTo &&
    draftThread?.environmentSelection !== "manual" &&
    !composerHasAttachments &&
    (!draftThread?.branch || draftThread.environmentSelection === "auto") &&
    !draftThread?.worktreePath,
  );
  const autoUpdateEnvironments = automaticEnvironment
    ? logicalProjectEnvironments.flatMap(({ environmentId }) => {
        const environment = environmentById.get(environmentId);
        return environment ? [environment] : [];
      })
    : EMPTY_AUTO_UPDATE_ENVIRONMENTS;
  const systemComposerBannerItems = useSystemComposerBanners({
    activeEnvironment,
    activeEnvironmentUnavailable,
    activeEnvironmentUnavailableState,
    activeThreadEnvironmentId: activeThread?.environmentId ?? null,
    serverConfig,
    hasMultipleRegisteredEnvironments: environments.length > 1,
    automaticEnvironment,
    autoUpdateEnvironments,
  });
  const providerInstanceEntries = providerInstanceEntriesFor(
    providerStatuses,
    settings,
    activeProject?.id ?? null,
  );
  const activeThreadModelInstanceId = activeThread?.modelSelection.instanceId;
  const { selectedProviderEntry, requestedDriverKind } = resolveComposerProviderSelection({
    entries: providerInstanceEntries,
    candidateInstanceIds: [
      selectedProviderByThreadId,
      activeRuntime?.providerInstanceId,
      activeThreadModelInstanceId,
      activeProjectDefaultModelSelection?.instanceId,
    ],
    lockedProvider,
    lockedInstanceId: activeRuntime?.providerInstanceId ?? activeThreadModelInstanceId,
  });
  const selectedProvider = selectedProviderEntry?.driverKind ?? requestedDriverKind;
  const activeProviderInstanceId = selectedProviderEntry?.instanceId ?? null;
  const activeProviderStatus = selectedProviderEntry?.snapshot ?? null;
  const activeUsageModel =
    [
      composerModelSelectionApplies ? composerSelectedModelSelection : null,
      activeThread?.modelSelection,
    ].find((selection) => selection?.instanceId === activeProviderInstanceId)?.model ?? null;
  const conversationProviderStatus =
    providerStatuses.find((status) => status.instanceId === activeRuntime?.providerInstanceId) ??
    activeProviderStatus;
  const supportsConversationRollback =
    canOperateThread &&
    conversationProviderStatus !== null &&
    conversationProviderStatus.supportsConversationRollback !== false;
  const phase = derivePhase(activeRuntime);
  const serverThreadId = serverThread?.id;
  const serverThreadEnvironmentId = serverThread?.environmentId;
  const setThreadError = makeThreadErrorSetter({
    routeThreadRef,
    routeThreadKey,
    draftId,
    serverThreadRef:
      serverThreadId !== undefined && serverThreadEnvironmentId !== undefined
        ? { threadId: serverThreadId, environmentId: serverThreadEnvironmentId }
        : null,
    setLocalServerErrorsByThreadKey,
    setLocalDraftErrorsByDraftId,
  });
  const {
    pendingApprovals,
    pendingUserInputs,
    activePendingApproval,
    activePendingUserInput,
    activePendingIsResponding,
    respondingRequestIds,
    onRespondToApproval: onRespondToApprovalStable,
    onDismissUserInput: onDismissUserInputStable,
    onSelectActivePendingUserInputOption: onSelectActivePendingUserInputOptionStable,
    onChangeActivePendingUserInputCustomAnswer,
    onAdvanceActivePendingUserInput,
    onAdvanceActivePendingUserInputStable,
    onPreviousActivePendingUserInputQuestion: onPreviousActivePendingUserInputQuestionStable,
  } = usePendingThreadRequests({
    environmentId,
    activeThreadId,
    serverProjection,
    pendingRequests: serverPendingRequests,
    supportsQuestionAttachments,
    composerDraftTarget,
    setComposerDraftPrompt,
    promptRef,
    composerRef,
    setThreadError,
  });
  const [heldApprovalRequestIds, setHeldApprovalRequestIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const onHeldRequestIdsChange = useStableCallback((requestIds: ReadonlySet<string>) => {
    setHeldApprovalRequestIds((current) => (shallow(current, requestIds) ? current : requestIds));
  });
  // Answering an approval or question on any client resumes quota spending, so include it in the key.
  const usageLimitsKey =
    activeProviderInstanceId === null || (isServerThread && activeThread === undefined)
      ? null
      : [
          routeThreadKey,
          activeProviderInstanceId,
          activeThread?.latestRun?.runId ?? "",
          activePendingApproval?.requestId ?? activePendingUserInput?.requestId ?? "",
        ].join(":");
  const {
    banner: usageLimitsBanner,
    offered: providerOffersUsageLimits,
    isOpen: usageLimitsOpen,
    open: openUsageLimits,
    toggle: toggleUsageLimits,
    clearFor: clearUsageLimitsFor,
  } = useUsageLimitsPanel({
    environmentId,
    threadKey: routeThreadKey,
    panelKey: usageLimitsKey,
    providerInstanceId: activeProviderInstanceId,
    model: activeUsageModel,
    providerDriver: activeProviderStatus?.driver ?? null,
    providers: providerStatuses,
    sources: serverConfig?.usageLimitSources ?? EMPTY_USAGE_LIMIT_SOURCES,
  });
  // Updating a queued message saves `/usage-limits` as its text.
  const usageLimitsOffered = providerOffersUsageLimits && !queuedRunEdit.isEditing;
  const {
    beginLocalDispatch,
    resetLocalDispatch,
    localDispatchStartedAt,
    isPreparingWorktree: isLocallyPreparingWorktree,
    isSendBusy,
    localDispatchProviderInstanceId,
    backgroundSubmissionPending,
  } = useLocalDispatchState({
    environmentId,
    threadKey: routeThreadKey,
    activeThread,
    activeLatestRun,
    latestUserMessageId:
      serverProjection?.messages.findLast((message) => message.role === "user")?.id ?? null,
    botMentionReceiptMessageIds,
    phase,
    activePendingApproval: activePendingApproval?.requestId ?? null,
    activePendingUserInput: activePendingUserInput?.requestId ?? null,
    threadError,
  });
  const optimisticCompactionMessage = optimisticUserMessages.at(-1);
  const latestServerUserItem = serverConversationRows.findLast(
    (row) => row.item.type === "user_message",
  )?.item;
  const compactRequestIsActive =
    (isSendBusy &&
      optimisticCompactionMessage !== undefined &&
      isCompactCommandMessage(optimisticCompactionMessage)) ||
    (latestServerUserItem?.type === "user_message" &&
      latestServerUserItem.text.trim().toLowerCase() === "/compact" &&
      latestServerUserItem.attachments.length === 0 &&
      latestServerUserItem.runId === activeActivityRun?.runId &&
      !isLatestRunSettled(activeActivityRun, activeRuntime));
  const compactionSettled = serverCompactionRows.some(
    ({ item }) =>
      item.type === "compaction" &&
      item.runId === activeActivityRun?.runId &&
      (item.status === "completed" ||
        item.status === "failed" ||
        item.status === "interrupted" ||
        item.status === "cancelled"),
  );
  const compactionRunning = serverCompactionRows.some(
    ({ item }) =>
      item.type === "compaction" &&
      item.runId !== null &&
      item.runId === activeRuntime?.activeRunId &&
      item.status === "running",
  );
  const compactCommandIsActive = compactRequestIsActive && !compactionSettled;
  const isCompacting =
    (isSendBusy || phase === "connecting" || phase === "running") &&
    (compactionRunning || compactCommandIsActive);
  const steerInput = {
    compactCommandIsActive,
    compactionRunning,
    activeRunId: activeRuntime?.activeRunId,
  };
  // Stop is read from the rows only for a run that could otherwise be steered.
  const steerableUnlessStopped =
    steerInput.activeRunId != null &&
    threadCanSteer(serverProjection, { ...steerInput, stopRequested: false });
  const stopRequestedRunIds = useThreadStructureValue(
    steerableUnlessStopped ? routeThreadDetailRef : null,
    selectStopRequestedRunIds,
  );
  const canSteer = threadCanSteer(serverProjection, {
    ...steerInput,
    stopRequested:
      steerInput.activeRunId != null && stopRequestedRunIds.includes(steerInput.activeRunId),
  });
  const isWorking = deriveTimelineWorking({
    phase,
    isSendBusy,
    isCompacting,
    runlessWorkStartedAt,
  });
  // Of the rows, the snapshot reads only the latest completed compaction.
  const activeContextWindow = deriveLatestContextWindowSnapshot(
    serverCompactionRows,
    activeThreadLiveTokenUsage,
    activeProviderThread,
  );
  const shellBackgroundTasks = shellPendingBackgroundTasks(serverThreadShell);
  const projectedBackgroundTasks = useThreadStructureValue(
    shellBackgroundTasks === null ? routeThreadDetailRef : null,
    selectPendingBackgroundTasks,
  );
  const pendingBackgroundTasks = shellBackgroundTasks ?? projectedBackgroundTasks;
  const backgroundWorkTurnItems = useThreadStructureValue(
    pendingBackgroundTasks.length > 0 ? routeThreadDetailRef : null,
    makeBackgroundWorkTurnItemsSelector(pendingBackgroundTasks),
  );
  const activeWorkStartedAt =
    deriveActiveWorkStartedAt(activeActivityRun, activeRuntime, localDispatchStartedAt) ??
    runlessWorkStartedAt;
  // Until the server has the run, a send shows the provider it is starting, not the thinking brain.
  const dispatchedProviderEntry =
    providerInstanceEntries.find((entry) => entry.instanceId === localDispatchProviderInstanceId) ??
    selectedProviderEntry;
  const dispatchedProviderStartup =
    dispatchedProviderEntry === undefined
      ? null
      : pendingProviderStartup(serverProjection, dispatchedProviderEntry.instanceId);
  const providerStartingRun =
    activeActivityRun?.providerStartingLabelMsg !== undefined
      ? activeActivityRun
      : isSendBusy &&
          dispatchedProviderEntry !== undefined &&
          dispatchedProviderStartup !== null &&
          (activeActivityRun === null || !ACTIVE_RUN_STATUSES.has(activeActivityRun.status))
        ? presentProviderStarting({
            instanceId: dispatchedProviderEntry.instanceId,
            driver: dispatchedProviderEntry.driverKind,
            displayName: dispatchedProviderEntry.snapshot.displayName,
            phase: dispatchedProviderStartup.phase,
          })
        : null;
  const activeRunPreparing = activeActivityRun?.status === "preparing";
  const activeRunQueuesBehindSetup =
    isServerThread && (activeRunPreparing || activeActivityRun?.status === "starting");
  const [setupQueueSendThreadKey, setSetupQueueSendThreadKey] = useState<string | null>(null);
  const downloadFileAttachment = async (attachment: ChatFileAttachment) => {
    const connection = readPreparedConnection(environmentId);
    if (!connection) {
      toastManager.add({ type: "error", title: t("The environment is not connected.") });
      return;
    }

    try {
      const url = await resolveFileAttachmentUrl({
        attachment,
        environmentId,
        httpBaseUrl: connection.bridgeAuth?.assetBaseUrl ?? connection.httpBaseUrl,
        createAssetUrl: createAttachmentAssetUrl,
      });
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = attachment.name;
      anchor.click();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: t("Could not download {name}", { name: attachment.name }),
        description: thrownErrorMessage(error, m) ?? gt`The attachment is unavailable.`,
      });
    }
  };
  const downloadFileAttachmentStable = useStableCallback(downloadFileAttachment);
  const openFileAttachment = (attachment: ChatFileAttachment) => {
    if (activeThreadRef) {
      useRightPanelStore.getState().openAttachment(activeThreadRef, attachment);
      return;
    }
  };
  const openFileAttachmentStable = useStableCallback(openFileAttachment);
  const { timelineAttachmentUrlById } = useAttachmentPreviewHandoff({
    environmentId,
    threadId,
    serverVisibleTurnItems: serverConversationRows,
    handoff: optimisticState.handoff,
    blobPreviews: optimisticBlobPreviews,
    setOptimisticUserMessages: setHeldOptimisticUserMessages,
  });
  const anchoredTimelineMessages = feedbackSubmissions.flatMap((submission) =>
    submission.status === "interrupted"
      ? []
      : [
          { ...codexFeedbackMessage(submission, "user", messages), runId: null },
          { ...codexFeedbackMessage(submission, "assistant", messages), runId: null },
        ],
  );
  const needsChatViewWorkEntries =
    timelineAnchorMessageId !== null || anchoredTimelineMessages.length > 0;
  // ThreadTimeline derives the full work log. ChatView reads work rows, which every tool call
  // replaces, only for scroll anchoring and feedback placement; otherwise it keeps user messages
  // and question cards (for answer folding).
  const workRowsRef = needsChatViewWorkEntries ? routeThreadDetailRef : null;
  const serverWorkRows = useQuietThreadVisibleTurnItems(workRowsRef);
  const serverWorkNodes = useThreadNodes(workRowsRef);
  const timelineEntriesInput = {
    optimisticMessages: optimisticUserMessages,
    anchoredMessages: anchoredTimelineMessages,
    attachmentUrlById: timelineAttachmentUrlById,
    ...(serverProjection === null
      ? {}
      : { attempts: serverProjection.attempts, plans: serverProjection.plans }),
  };
  const serverTimelineRows = needsChatViewWorkEntries
    ? serverWorkRows.filter(isCompleteTurnItemRow)
    : serverChatViewTimelineRows;
  const serverTimelineEntries = useIncrementalTimelineEntries(activeThreadKey, {
    ...timelineEntriesInput,
    ...(serverProjection === null ? {} : { nodes: serverWorkNodes }),
    visibleTurnItems: serverTimelineRows,
  });
  const draftTimelineEntries = optimisticUserMessages.map(
    (message) =>
      ({
        id: message.id,
        kind: "message",
        createdAt: message.createdAt,
        message,
      }) as const,
  );
  const timelineEntries = isServerThread ? serverTimelineEntries : draftTimelineEntries;
  const boundWorkspace = isServerThread ? serverThread?.workspace : undefined;
  const pullRequestSourceRepository = boundWorkspace?.resources.find(
    (resource) => resource.checkoutRoot === activeProject?.workspaceRoot,
  );
  const pinnedProjectCwd =
    (isServerThread ? serverThread?.projectWorkspaceRoot : undefined) ??
    activeProject?.workspaceRoot ??
    null;
  const gitCwd =
    (boundWorkspace ? resolveWorkspaceCwd(boundWorkspace) : undefined) ??
    activeThread?.worktreePath ??
    pinnedProjectCwd;
  const timelineSkills = useComposerEffectiveSkills({
    environmentId,
    providerStatus: activeProviderStatus,
    cwd: gitCwd,
    activeProjectId: activeProject?.id ?? null,
    activeThreadShell,
    inheritedParentTagIds: serverProjection?.thread.inheritedTagIds,
    draftId,
    serverSettings: settings,
  });
  const isLeadingSlashSkill = (name: string) =>
    findUserInvocableProviderSkill(timelineSkills, name, { caseInsensitive: true }) !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- queued edits read the active provider's skills after this render
  useEffect(() => {
    queuedRunEditSkillsRef.current = timelineSkills;
  }, [timelineSkills, queuedRunEditSkillsRef]);
  const readPromptHistory = createPromptHistoryReader({
    threadRef: isServerThread ? routeThreadDetailRef : null,
    entries: timelineEntries,
    renderedRows: serverConversationRows,
    isLeadingSlashSkill,
  });
  const timelineMessages = timelineEntries.flatMap((entry) =>
    entry.kind === "message" ? [entry.message] : [],
  );
  const displayedTimelineKey = activeThreadKey ?? routeThreadKey;
  const displayedThreadRef = parseScopedThreadKey(displayedTimelineKey);
  const {
    worktreeSetup,
    isPreparingWorktree,
    queuesBehindSetup: sendQueuesBehindSetup,
    blocksSend: worktreeSetupBlocksSend,
    retryableRunIds: retryableWorkspacePreparationRunIds,
    begin: beginWorktreeSetup,
    cancel: cancelWorktreeSetup,
    retryPreparation: onRetryWorkspacePreparationStable,
    openSetupTerminal: onOpenWorktreeSetupTerminal,
  } = useWorktreeSetup({
    routeThreadRef,
    ownerKey: draftId ?? routeThreadKey,
    activeThread,
    threadRef: activeThreadRef,
    threadDetailRef: routeThreadDetailRef,
    runs: serverProjection?.runs ?? EMPTY_RUNS,
    activityRun: activeActivityRun,
    localPreparing: isLocallyPreparingWorktree,
    sendQueuesBehindSetup: activeRunQueuesBehindSetup,
    // Include optimistic sends to retire the row before the server echo.
    userMessages: timelineMessages.filter((message) => message.role === "user"),
  });
  const onCancelWorktreeSetupStable = useStableCallback(() => void cancelWorktreeSetup());
  const [dockedDraftHeroThreadKey, setDockedDraftHeroThreadKey] = useState<string | null>(null);
  const draftHeroDockRequested =
    activeThreadKey !== null && dockedDraftHeroThreadKey === activeThreadKey;
  const isDraftHeroState = resolveDraftHeroState({
    isLocalDraftThread,
    hasTimelineEntries: draftTimelineEntries.length > 0,
    isWorking,
    draftHeroDockRequested,
    backgroundSubmissionPending,
    hasWorktreeSetupCard: worktreeSetup !== null,
  });
  const {
    transitionGroupRef: draftHeroTransitionGroupRef,
    composerAnchorRef: draftHeroComposerAnchorRef,
    captureComposerRect: captureDraftHeroComposerRect,
  } = useDraftHeroLayoutTransition(
    isDraftHeroState,
    panelAnimationsActive,
    panelAnimationDurationMs,
  );
  const turnDiffSummaries = useThreadCheckpointSummaries(routeThreadDetailRef);
  // The revert dialog reads only checkpoints, which keep their identity through tool updates.
  const checkpoints = serverProjection?.checkpoints;
  const checkpointScopes = serverProjection?.checkpointScopes;
  const availableRevertTurnCounts = deriveAvailableRevertTurnCounts(serverProjection);
  const threadStartCheckpointAvailable = useThreadStructureValue(
    routeThreadDetailRef,
    serverThreadHistory.hasMoreHistory
      ? selectThreadStartCheckpointInPagedHistory
      : selectThreadStartCheckpointInFullHistory,
  );

  const summaryBinding = boundWorkspace
    ? resolveWorkspaceSummaryBinding(boundWorkspace)
    : undefined;
  const hasBoundWorkspaceRepositories = (boundWorkspace?.resources.length ?? 0) > 0;
  const gitStatusCwd = resolveThreadGitStatusCwd({ boundWorkspace, gitCwd });
  const gitStatusAtom =
    gitStatusCwd === null
      ? null
      : vcsEnvironment.status({
          environmentId,
          input: { cwd: gitStatusCwd },
        });
  // The mutation id changes with each finished tool; its readers subscribe to it themselves.
  const workspaceVisit = useWorkspaceVisit({
    threadKey: activeThreadKey,
    detailRef: routeThreadDetailRef,
    // A running thread can change the workspace after this visit's reads began.
    unloaded:
      routeThreadDetailRef !== null &&
      threadStatus !== "live" &&
      threadStatus !== "deleted" &&
      !threadRuntimeIsActive(serverThreadShell?.runtime),
  });
  const threadWorkspace = { detailRef: routeThreadDetailRef, visit: workspaceVisit };
  const gitStatusQuery = {
    data: useThreadChatGitStatus(environmentId, gitStatusCwd, threadWorkspace),
    refresh: useEnvironmentQueryRefresh(gitStatusAtom).refresh,
  };
  // A checkout, reset or pull changes files without a workspace mutation, so Files also keys on
  // Git's HEAD commit, or on its branch from a server that does not send the commit.
  const filesHead = gitStatusQuery.data?.headSha ?? gitStatusQuery.data?.refName ?? null;
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const backgroundThread = use(BackgroundThreadContext);
  const ownerDocument = view.document;
  const scriptKeybindings =
    environmentById.get(environmentId)?.serverConfig?.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS;
  const openInEnvironmentId = activeThread?.environmentId ?? environmentId;
  const availableEditors =
    environmentById.get(openInEnvironmentId)?.serverConfig?.availableEditors ?? [];
  const hostEnvironmentId = useAtomValue(hostEnvironmentIdAtom);
  const remoteOpenState = useRemoteOpenState(openInEnvironmentId);
  const showOpenInPicker = shouldShowOpenInPicker({
    activeProjectName: activeProject?.title,
    activeThreadEnvironmentId: openInEnvironmentId,
    primaryEnvironmentId: primaryEnvironment?.environmentId ?? null,
    hostEnvironmentId,
    remoteOpenMode: remoteOpenState.mode,
  });
  useOpenFavoriteEditorShortcut({
    enabled: showOpenInPicker && !backgroundThread,
    environmentId: openInEnvironmentId,
    keybindings,
    availableEditors,
    openInCwd: gitCwd,
  });
  const manualCompactionProviderAvailable = hasAvailableCompactionProvider({
    providers: providerInstanceEntries,
    driverKind: selectedProvider,
    instanceId: activeProviderInstanceId,
    lockedInstanceId: lockedProvider
      ? (activeRuntime?.providerInstanceId ?? activeThread?.modelSelection.instanceId ?? null)
      : null,
  });
  const [resumeCompactionPermanentlyDismissed, setResumeCompactionPermanentlyDismissed] =
    useLocalStorage(
      `t3code:resume-compaction-dismissed:${environmentId}:${activeProviderInstanceId ?? "claudeAgent"}`,
      false,
      Schema.Boolean,
    );
  const nativeResumeCompactionDismissed = hasDismissedResumeCompaction(
    (serverProjection?.runtimeRequests ?? [])
      .filter((request) => request.kind === "user_input" && request.status === "resolved")
      .map((request) => ({
        kind: "user-input.resolved",
        payload: { answers: request.answers },
      })),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists the server-reported resume compaction dismissal to localStorage
  useEffect(() => {
    if (nativeResumeCompactionDismissed && !resumeCompactionPermanentlyDismissed) {
      setResumeCompactionPermanentlyDismissed(true);
    }
  }, [
    nativeResumeCompactionDismissed,
    resumeCompactionPermanentlyDismissed,
    setResumeCompactionPermanentlyDismissed,
  ]);
  const [dismissedFallbackWindow, setDismissedFallbackWindow] = useLocalStorage(
    `t3code:fallback-notice-dismissed:${environmentId}`,
    null,
    DismissedFallbackWindowSchema,
  );
  const providerStatusDismissalKey = getProviderStatusDismissalKey(
    providerEnvironmentId,
    activeProviderStatus,
  );
  const providerStatusDismissed = useProviderStatusBannerDismissed(providerStatusDismissalKey);
  const visibleProviderStatus = shouldShowProviderStatusBanner(
    activeProviderStatus,
    providerStatusDismissed,
  )
    ? activeProviderStatus
    : null;
  const hasTimelineTopBanner = Boolean(timelineThreadError) || visibleProviderStatus !== null;
  const activeProjectCwd = pinnedProjectCwd;
  const activeThreadWorktreePath = activeThread?.worktreePath ?? null;
  const activeWorkspaceRoot =
    (boundWorkspace ? resolveWorkspaceCwd(boundWorkspace) : undefined) ??
    activeThreadWorktreePath ??
    activeProjectCwd ??
    undefined;
  const activeTerminalLaunchContext =
    terminalUiLaunchContext?.threadId === activeThreadId ? terminalUiLaunchContext : null;
  const liveIsGitRepo =
    boundWorkspace !== undefined && summaryBinding === undefined
      ? false
      : gitStatusQuery.data?.isRepo;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records live git repo status in the session cache read while the status query is unavailable
  useEffect(() => {
    if (gitStatusCwd !== null && liveIsGitRepo !== undefined) {
      rememberCheckoutIsRepo(environmentId, gitStatusCwd, liveIsGitRepo);
    }
  }, [environmentId, gitStatusCwd, liveIsGitRepo]);
  const knownIsGitRepo = liveIsGitRepo ?? recallCheckoutIsRepo(environmentId, gitStatusCwd);
  const isGitRepo = knownIsGitRepo ?? true;
  // Bound multi-repo workspaces and tracked-folder projects have diffs even when the container folder is not a Git repository.
  const diffAvailable = resolveThreadDiffAvailability({
    isGitRepo,
    hasBoundWorkspaceRepositories,
    trackedFolderCount: activeProject?.trackedFolders?.length ?? 0,
    turnDiffSummaries,
  });
  const isArchived = activeThread?.archivedAt != null;
  const unarchivePending = unarchivePendingThreadKey === routeThreadKey;
  const handleUnarchiveThread = async () => {
    if (unarchivePending) return;
    const targetKey = routeThreadKey;
    setUnarchivePendingThreadKey(targetKey);
    ThreadUndo.invalidate("archive", targetKey);
    const result = await unarchiveThreadMutation({
      environmentId: routeThreadRef.environmentId,
      input: { threadId: routeThreadRef.threadId },
    });
    setUnarchivePendingThreadKey((current) => (current === targetKey ? null : current));
    if (result._tag === "Success") {
      refreshArchivedThreadsForEnvironment(routeThreadRef.environmentId);
    } else if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({ type: "error", title: t("Failed to unarchive thread") });
    }
  };
  // Provider-native subagents cannot take messages; approvals and questions go to the top-level parent.
  const composerMounted = !isProviderSubagent && !isArchived;
  const providerSubagentModels = selectedProviderEntry?.models ?? EMPTY_PROVIDER_MODELS;
  // Providers can report dated model ids or aliases.
  const providerSubagentModelSlug = selectedProviderEntry
    ? resolveSelectableModel(
        selectedProviderEntry.driverKind,
        activeThread?.modelSelection.model,
        providerSubagentModels,
      )
    : null;
  const providerSubagentCatalogModel = providerSubagentModels.find(
    (model) => model.slug === providerSubagentModelSlug,
  );
  const providerSubagentModelLabel = providerSubagentCatalogModel
    ? getTriggerDisplayModelName(providerSubagentCatalogModel, selectedProviderEntry?.driverKind)
    : formatModelSlugName(activeThread?.modelSelection.model ?? "");
  const providerSubagentEffortLabel =
    activeThread === undefined
      ? null
      : formatModelSelectionEffort(
          activeThread.modelSelection,
          providerSubagentModels,
          reportedModelSelection,
        );
  const terminalShortcutLabelOptions = {
    context: {
      terminalFocus: true,
      terminalOpen: Boolean(terminalUiState.terminalOpen),
    },
  };
  const toggleTerminalShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "terminal.toggle",
    terminalShortcutLabelOptions,
  );
  const splitTerminalShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "terminal.split",
    terminalShortcutLabelOptions,
  );
  const splitTerminalVerticalShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "terminal.splitVertical",
    terminalShortcutLabelOptions,
  );
  const newTerminalShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "terminal.new",
    terminalShortcutLabelOptions,
  );
  const closeTerminalShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "terminal.close",
    terminalShortcutLabelOptions,
  );

  const activeManagedSkillNames = timelineSkills.flatMap((skill) =>
    skill.enabled !== false && skill.managedOrigin === "managed"
      ? [skill.name, ...(skill.aliases ?? [])]
      : [],
  );
  const draftAgentRoute = useDraftAgentRoute({
    environmentId,
    draftId: isLocalDraftThread ? draftId : null,
    draftThread: isLocalDraftThread ? draftThread : null,
    activeProject: activeProject ?? null,
    activeProjectIsScratch,
    composerHasAttachments,
    crossMachineRoutingAllowed: agentRoutingAllowed,
    activeManagedSkillNames,
  });

  const {
    needsLoadBalancing,
    loadBalancing,
    refreshBeforeSend,
    onAutoEnvironmentStable,
    autoEnvironmentLabel,
    pendingEnvironmentId,
    isEnvironmentChanging,
    readPendingEnvironmentChange,
    onEnvironmentChangeStable,
  } = useDraftEnvironmentRouting({
    draftId,
    draftThread,
    envLocked: machineLocked,
    automaticEnvironment,
    agentRoutingAllowed,
    logicalProjectEnvironments,
    environmentById,
    providersByEnvironment,
    loadBalancingSettings,
    referencedThreadContexts,
    activeProviderInstanceId,
    selectedProvider,
    composerHasAttachments,
    activeProjectKey,
    activeProjectIsScratch,
    projectGroupingSettings,
    sendInFlightRef,
    agentTargetEnvironmentId:
      isLocalDraftThread && !draftAgentRoute.isOverridden
        ? draftAgentRoute.resolvedEnvironmentId
        : null,
  });

  const { focusComposer: focusComposerStable, scheduleComposerFocus: scheduleComposerFocusStable } =
    useComposerFocus(composerRef);
  const selectBotEmptyPrompt = (prompt: string) => {
    setComposerDraftPrompt(routeThreadRef, prompt);
    focusComposerStable();
  };
  const selectBotEmptyPromptStable = useStableCallback(selectBotEmptyPrompt);
  const canInterruptRunningThread =
    canOperateThread && deriveCanInterruptRunningThread(activeThread !== undefined, activeRuntime);
  const onInterrupt = async () => {
    if (
      !activeThread ||
      !readEnvironmentScope(activeThread.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    const result = await interruptThreadTurn({
      environmentId,
      input: { threadId: activeThread.id },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setThreadError(
        activeThread.id,
        thrownErrorMessage(error, messages) ?? gt`Failed to interrupt the current turn.`,
      );
    }
  };
  const onInterruptStable = useStableCallback(onInterrupt);
  const insertArtifactTemplate = (template: CodexArtifactTemplate) => {
    const composer = composerRef.current;
    if (!composer) return;

    const currentDraft = composer.getSendContext().prompt;
    const prompt = codexArtifactTemplatePromptToAppend(currentDraft, template);
    if (prompt !== null && !composer.insertTextAtEnd(prompt, { ensureLeadingBoundary: true })) {
      toastManager.add({
        type: "error",
        title: t("Unable to add to chat"),
        description: t("The composer is busy; try again once it is ready."),
      });
      return;
    }
    scheduleComposerFocusStable();
  };
  const insertArtifactTemplateStable = useStableCallback(insertArtifactTemplate);
  const sendAppMessage = async (text: string) => {
    if (!isServerThread || activeThreadId === null) {
      throw new Error(gt`Messages from apps need a started thread.`);
    }
    const result = await startThreadTurn({
      environmentId,
      input: {
        threadId: activeThreadId,
        message: { messageId: newMessageId(), role: "user", text, attachments: [] },
        runtimeMode,
        interactionMode: DEFAULT_INTERACTION_MODE,
        dispatchMode: "queue",
      },
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      throw error instanceof Error ? error : new Error(gt`Could not send the app's message.`);
    }
  };
  const sendAppMessageStable = useStableCallback(sendAppMessage);
  const queuedRunsControlRef = useRef<QueuedRunsControlHandle>(null);
  const steerNextQueuedMessage = (repeat = false) =>
    routeKind !== "draft" && queuedRunsControlRef.current?.steerNext(repeat) === true;
  const steerNextQueuedMessageStable = useStableCallback(steerNextQueuedMessage);

  const {
    activatePanelTerminalStable,
    addTerminalContextToDraftStable,
    addTerminalSurfaceStable,
    closePanelTerminalStable,
    lastInvokedScriptByProjectId,
    moveDrawerTerminalToRightPanelStable,
    movePanelTerminalToDrawerStable,
    runProjectScriptStable,
    runShellCommandStable,
    setTerminalOpenStable,
    splitPanelTerminalStable,
    splitPanelTerminalVerticalStable,
    toggleTerminalVisibilityStable,
    shortcuts: terminalShortcuts,
  } = useChatTerminalActions({
    environmentId,
    composerRef,
    terminalUiState,
    activeThread,
    activeThreadId,
    activeThreadRef,
    activeProject,
    activeRightPanelSurface,
    runningTerminalIds,
    activeServerOrderedTerminalIds,
    activeTerminalLabelsById,
    panelTerminalIds,
    canReuseTerminal,
    prefersRightPanelSheet: prefersPlanSidebarSheet,
    gitCwd,
    setTerminalUiLaunchContext,
    setThreadError,
  });
  const canDockTerminal = !embedded && !botPage && activeProject !== null && canOperateTerminal;
  const movePanelTerminalSurfaceToDrawer = (
    surface: Extract<RightPanelSurface, { kind: "terminal" }>,
  ) => {
    movePanelTerminalToDrawerStable(surface.id);
  };
  const movePanelTerminalSurfaceToDrawerStable = useStableCallback(
    movePanelTerminalSurfaceToDrawer,
  );
  const {
    saveProjectScript: saveProjectScriptStable,
    updateProjectScript: updateProjectScriptStable,
    deleteProjectScript: deleteProjectScriptStable,
  } = useProjectScriptEditing({
    environmentId,
    project: activeProject,
    settings,
  });
  const canOperatePreview = useEnvironmentScope(
    activeThreadRef?.environmentId ?? null,
    AuthPreviewOperateScope,
  );
  const shownPreviewMiniPlayer =
    activeThreadRef &&
    activePreviewMiniPlayer &&
    previewMiniPlayerVisible &&
    (activePreviewMiniPlayer.source.kind === "device" || canOperatePreview)
      ? activePreviewMiniPlayer
      : null;
  const canvasPreview = useThreadPreviewCanvasSource(activeThreadRef, shownPreviewMiniPlayer);
  const detailsCardThread =
    embedded || (hideLegacyBotChrome && botMissionDetails === undefined) ? null : activeThreadRef;
  const threadPanelInlineOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, detailsCardThread, "inline"),
  );
  // Selects only the mode, so canvas resizes rerender the chat view only when the
  // card switches presentation.
  const threadPanelPresentation = useStore(
    chatCanvasStore,
    (state) =>
      resolveChatCanvasModel({
        measurements: selectCanvasMeasurements(state, rightPanelOpen),
        detailsCardMeasurement: state.detailsCardMeasurement,
        threadRef: detailsCardThread,
        preview: canvasPreview,
        detailsCardInlineOpen: threadPanelInlineOpen,
      }).detailsCardMode,
  );
  const threadPanelOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(
      state.threadPanelVisibilityByThreadKey,
      activeThreadRef,
      threadPanelPresentation,
    ),
  );
  const threadDetailsVisibility = resolveThreadDetailsVisibility(settings);
  const botDetailsVisibility = resolveBotDetailsVisibility(settings);
  const inlineDetailsPanelOpen = threadPanelPresentation === "inline" && threadPanelOpen;
  const detailsPanelCoversControls =
    inlineDetailsPanelOpen &&
    (!isGitRepo || threadDetailsVisibility.branch) &&
    (!showComposerEnvironmentIndicator || threadDetailsVisibility.environment);
  const isReadOnlySideChat =
    activeThread?.lineage.sideChat === true || activeThread?.lineage.readOnlyWorkspace === true;
  const supportsThreadPullRequests = serverConfig !== null;
  const visiblePullRequests = visibleThreadPullRequests(
    (activeThreadShell ?? activeThread)?.pullRequests ?? [],
  );
  const visiblePullRequestCount = visiblePullRequests.length;
  const pullRequestsSurfaceAvailable =
    isServerThread && supportsThreadPullRequests && visiblePullRequestCount > 0;
  const comparison = useModelComparison(isServerThread ? activeThreadRef : null);
  const linkedItemsSurfaceAvailable =
    comparison.data !== null ||
    pullRequestsSurfaceAvailable ||
    (isServerThread && (activeThreadShell?.issues?.length ?? 0) > 0);
  const { eligible: projectedSubagents, rolledBackOnlyChildThreadIds } =
    partitionProjectionSubagents(serverProjection);
  const pendingSubagentTasks = (activeThreadShell?.pendingBackgroundTasks ?? []).flatMap((task) =>
    task.kind === "subagent" ? [task] : [],
  );
  const subagentsOwnerRef = isServerThread && !embedded ? activeThreadRef : null;
  const rawChildSubagentShells = useDescendantSubagentShells(subagentsOwnerRef);
  const childSubagentShells = filterNonRolledBackSubagentShells(
    rawChildSubagentShells,
    rolledBackOnlyChildThreadIds,
  );
  const reopenedRemoteTasks = useReopenedRemoteTasks(subagentsOwnerRef);
  const coordinationBoard = useCoordinationBoard(subagentsOwnerRef);
  const hasActiveSubagents = hasActiveFamilySubagents({
    projectedSubagents,
    pendingSubagentTasks,
    runningSubagentCount: activeThreadShell?.runningSubagentCount ?? 0,
    childSubagentShells,
    reopenedRemoteTaskIds: reopenedRemoteTasks,
  });
  const subagentsSurfaceAvailable =
    isServerThread &&
    activeThreadId !== null &&
    (coordinationBoard !== null ||
      pendingSubagentTasks.length > 0 ||
      (activeThreadShell?.runningSubagentCount ?? 0) > 0 ||
      hasAnyThreadSubagents({
        currentThreadId: activeThreadId,
        projection: serverProjection,
        shells: childSubagentShells,
      }));
  // Built only from hook outputs that keep their identity, so the compiler reuses the map and
  // timeline rows skip a render each time this view does.
  let subagentRequests: ReadonlyMap<ThreadId, "approval" | "user_input"> | undefined;
  if (rawChildSubagentShells.length > 0) {
    const runs = serverProjection?.runs;
    const subagents = serverProjection?.subagents;
    const rolledBack = partitionProjectionSubagents(
      runs && subagents ? { runs, subagents } : null,
    ).rolledBackOnlyChildThreadIds;
    const next = new Map<ThreadId, "approval" | "user_input">();
    for (const shell of filterNonRolledBackSubagentShells(rawChildSubagentShells, rolledBack)) {
      const request = subagentRequest(shell);
      if (request) next.set(shell.id, request);
    }
    if (next.size > 0) subagentRequests = next;
  }
  const subagentsFamilyMounted = useAtomValue(
    subagentsOwnerRef === null
      ? UNMOUNTED_THREAD_FAMILY_ATOM
      : threadFamilies.isMountedAtom(subagentsOwnerRef.environmentId, subagentsOwnerRef.threadId),
  );
  const subagentsFamilySettled = useAtomValue(
    subagentsOwnerRef === null || !subagentsFamilyMounted
      ? NO_THREAD_FAMILY_ATOM
      : threadFamilies.familyAtom(subagentsOwnerRef.environmentId, subagentsOwnerRef.threadId),
    selectThreadFamilySettled,
  );
  const hasFailedSubagents = hasFailedFamilySubagents({
    projectedSubagents,
    childSubagentShells,
    childShellsComplete: subagentsFamilyMounted && subagentsFamilySettled,
    reopenedRemoteTaskIds: reopenedRemoteTasks,
  });
  const subagentsTabStatus = [...(subagentRequests?.values() ?? [])].includes("approval")
    ? ("approval" as const)
    : subagentRequests !== undefined
      ? ("user_input" as const)
      : hasFailedSubagents
        ? ("error" as const)
        : hasActiveSubagents
          ? ("running" as const)
          : null;
  const proactiveSubagents =
    isServerThread && !embedded
      ? deriveProactiveSubagentsKey({
          subagents: projectedSubagents,
          childSubagentShells,
          reopenedRemoteTaskIds: reopenedRemoteTasks,
        })
      : { key: null, activeKey: null };
  // The thread's own change request, placed against the project it belongs to. Without a
  // project there is nothing to resolve it against, so the caller falls back to the browser.
  const activeProjectRepository = sourceControlClients.repositorySelector(
    activeProject?.repositoryIdentity,
  );
  const {
    linked: linkedThreadPullRequest,
    linkedKey: linkedThreadPullRequestKey,
    hasDetail: hasLinkedPullRequestDetail,
  } = useThreadLinkedPullRequest({
    serverThreadRef: isServerThread ? activeThreadRef : null,
    environmentId: activeThreadRef?.environmentId ?? null,
    persisted: isServerThread
      ? (activeThreadShell?.linkedPullRequest ?? activeThread?.linkedPullRequest ?? null)
      : (activeThread?.linkedPullRequest ?? null),
    projectId: activeProject?.id ?? null,
    projectRepository: activeProjectRepository,
    threadBranch: activeThread?.branch ?? null,
    gitStatus: gitStatusQuery.data ?? null,
  });
  const proactivePullRequestsKey = pullRequestsSurfaceAvailable
    ? JSON.stringify(
        visiblePullRequests.map((link) => [link.host, link.repository, link.number]).sort(),
      )
    : linkedThreadPullRequestKey;
  const activeRunningTurnId = activeRuntime?.activeRunId ?? null;
  useProactivePanels({
    threadRef: isServerThread && !embedded && !botPage ? activeThreadRef : null,
    enabled: settings.proactivePanelsEnabled && !shouldUsePlanSidebarSheet && !embedded && !botPage,
    poppedOut,
    settingsHydrated: clientSettingsHydrated,
    threadDetailLoading,
    runningTurnId: activeRunningTurnId,
    latestRun: activeLatestRun,
    latestRunSettled,
    turnDiffSummaries,
    isGitRepo: resolveProactiveDiffIsGitRepo({
      hasBoundWorkspaceRepositories,
      liveIsGitRepo: gitStatusQuery.data?.isRepo,
    }),
    linkedPullRequest: linkedThreadPullRequest,
    hasLinkedPullRequestDetail,
    pullRequestsKey: proactivePullRequestsKey,
    pullRequestsCapabilityKnown,
    supportsPullRequests,
    pullRequestsSurfaceAvailable,
    visiblePullRequestCount,
    subagentsKey: proactiveSubagents.key,
    activeSubagentsKey: proactiveSubagents.activeKey,
    hasActiveSubagents,
    onDiffPanelOpen,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- consumes a pending maximize request from the right panel store once the panel can maximize
  useEffect(() => {
    if (!canMaximizeRightPanel) return;
    if (useRightPanelStore.getState().consumeMaximizeRequest(routeThreadRef)) {
      useRightPanelStore.getState().setMaximized(routeThreadRef, true);
    }
  }, [canMaximizeRightPanel, routeThreadRef]);
  const {
    closeSurface: closeRightPanelSurface,
    closeSelectedSurfaces: closeSelectedRightPanelSurfaces,
    closeOtherSurfaces: closeOtherRightPanelSurfacesStable,
    closeSurfacesToRight: closeRightPanelSurfacesToRightStable,
    closeAllSurfaces: closeAllRightPanelSurfacesStable,
  } = useRightPanelSurfaceClose({
    threadRef: activeThreadRef,
    terminalLabelsById: activeTerminalLabelsById,
  });
  const closeRightPanelSurfaceStable = closeRightPanelSurface;
  const persistThreadSettingsForNextTurn = async (input: {
    threadId: ThreadId;
    createdAt: string;
    branch?: string;
    runtimeMode: RuntimeMode;
    interactionMode: ProviderInteractionMode;
  }): Promise<AtomCommandResult<void, unknown>> => {
    if (!serverThread) {
      return AsyncResult.success(undefined);
    }

    let result: AtomCommandResult<void, unknown> = AsyncResult.success(undefined);
    const metadataUpdate = resolveThreadMetadataUpdateForNextTurn({
      currentModelSelection: serverThread.modelSelection,
      currentBranch: serverThread.branch,
      ...(input.branch ? { nextBranch: input.branch } : {}),
    });
    if (metadataUpdate) {
      result = mapAtomCommandResult(
        await updateThreadMetadata({
          environmentId,
          input: {
            threadId: input.threadId,
            ...metadataUpdate,
          },
        }),
        () => undefined,
      );
      if (result._tag === "Failure") {
        return result;
      }
    }

    if (input.runtimeMode !== serverThread.runtimeMode) {
      result = mapAtomCommandResult(
        await setThreadRuntimeMode({
          environmentId,
          input: {
            threadId: input.threadId,
            runtimeMode: input.runtimeMode,
            createdAt: input.createdAt,
          },
        }),
        () => undefined,
      );
      if (result._tag === "Failure") {
        return result;
      }
    }

    if (input.interactionMode !== serverThread.interactionMode) {
      result = mapAtomCommandResult(
        await setThreadInteractionMode({
          environmentId,
          input: {
            threadId: input.threadId,
            interactionMode: input.interactionMode,
            createdAt: input.createdAt,
          },
        }),
        () => undefined,
      );
    }
    return result;
  };

  const {
    showScrollToBottom,
    timelineLiveFollowEnabled,
    onComposerPageScrollKeyDownStable,
    onComposerPageScrollKeyUpStable,
    onComposerPageScrollReleaseStable,
    scrollToEnd,
    onTimelineAnchorReadyStable,
    onTimelineAnchorSizeChangedStable,
    onTimelineFooterGrowStable,
    onIsAtEndChangeStable,
    anchorNewTurn,
    attachTimelineViewport,
    attachComposerOverlay: attachFollowComposerOverlay,
  } = useTimelineFollow({
    legendListRef,
    loadOldestHistory: serverThreadHistory.hasMoreHistory ? loadOldestTimelineHistory : undefined,
    composerTimelineInset,
    routeThreadKey,
    activeThreadKey,
    isServerThread,
    detailLoaded: serverProjection !== null,
    conversationRows: serverConversationRows,
    workRows: serverWorkRows,
    threadStatus,
    activeActivityRun,
    activeRunningTurnId,
    timelineEntries,
    timelineAnchorMessageId,
    setTimelineAnchor,
  });

  useFocusComposerOnThreadOpen(
    activeThreadRef,
    workspaceLayoutElement,
    !embedded,
    terminalUiState.terminalOpen,
    isCoarsePointer ? ignoreComposerFocus : focusComposerStable,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window focus listener that refocuses the composer after the window regains focus on a fine pointer
  useEffect(() => {
    if (
      embedded ||
      !activeThread?.id ||
      terminalUiState.terminalOpen ||
      isMobileViewport ||
      isCoarsePointer
    ) {
      return;
    }
    let frame: number | null = null;
    const doc = view.document;
    const onWindowFocus = () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      // Wait an extra frame after window focus so the composer treats focus as an expansion request.
      frame = window.requestAnimationFrame(() => {
        frame = window.requestAnimationFrame(() => {
          frame = null;
          if (doc.fullscreenElement) return;
          if (doc.querySelector("[data-mcp-app-fullscreen]") !== null) return;
          if (
            !isInSideChatPane(doc.activeElement) &&
            shouldRefocusComposerOnWindowFocus(doc.activeElement, doc.getSelection())
          ) {
            focusComposerStable();
          }
        });
      });
    };
    view.addEventListener("focus", onWindowFocus);
    return () => {
      view.removeEventListener("focus", onWindowFocus);
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [
    activeThread?.id,
    embedded,
    focusComposerStable,
    isCoarsePointer,
    isMobileViewport,
    terminalUiState.terminalOpen,
    view,
  ]);

  const activeWorktreePath = activeThread?.worktreePath ?? null;
  const derivedEnvMode: DraftThreadEnvMode = resolveEffectiveEnvMode({
    activeWorktreePath,
    hasServerThread: isServerThread,
    draftThreadEnvMode: isLocalDraftThread ? draftThread?.envMode : undefined,
    preparingWorktree: isPreparingWorktree,
  });
  const canOverrideServerThreadEnvMode = Boolean(
    isServerThread &&
    activeThread &&
    activeMessageCount === 0 &&
    activeThread.worktreePath === null &&
    !workspaceLocked,
  );
  if (
    !canOverrideServerThreadEnvMode &&
    (pendingServerThreadEnvModeEntry !== null || pendingServerThreadBranchEntry !== null)
  ) {
    setPendingServerThreadEnvModeEntry(null);
    setPendingServerThreadBranchEntry(null);
  }
  const pendingServerThreadEnvMode =
    pendingServerThreadEnvModeEntry !== null &&
    pendingServerThreadEnvModeEntry.threadId === activeThread?.id
      ? pendingServerThreadEnvModeEntry.mode
      : null;
  const pendingServerThreadBranchEntryForThread =
    pendingServerThreadBranchEntry?.threadId === activeThread?.id
      ? pendingServerThreadBranchEntry
      : null;
  // Read here so the compiler caches the setter on the id alone: activeThreadId sits behind hook calls and the
  // thread object changes with every update, either of which rebuilds the details panel and overlay hosts.
  // The closure, not a stable wrapper: a checkout resolving after a thread switch must write its own thread.
  const pendingBranchThreadId = activeThread?.id ?? null;
  const setPendingServerThreadBranch = (branch: string | null) => {
    if (pendingBranchThreadId !== null) {
      cancelHeldComposerSend(composerTargetKey(composerDraftTarget));
      setPendingServerThreadBranchEntry({ threadId: pendingBranchThreadId, branch });
    }
  };
  const envMode: DraftThreadEnvMode = canOverrideServerThreadEnvMode
    ? (pendingServerThreadEnvMode ?? draftThread?.envMode ?? derivedEnvMode)
    : derivedEnvMode;
  const activeThreadBranch =
    canOverrideServerThreadEnvMode && pendingServerThreadBranchEntryForThread !== null
      ? pendingServerThreadBranchEntryForThread.branch
      : (activeThread?.branch ?? null);
  const startFromOrigin = isLocalDraftThread
    ? (draftThread?.startFromOrigin ?? false)
    : canOverrideServerThreadEnvMode
      ? (pendingServerThreadStartFromOriginByThreadId[activeThread?.id ?? ""] ??
        activeProjectSettings.settings.newWorktreesStartFromOrigin)
      : false;
  const worktreeRepositoryChoices = useWorktreeRepositoryChoices(activeProject, {
    revalidateOnReturn: isLocalDraftThread || canOverrideServerThreadEnvMode,
  });
  const workspaceModesOffered = offersWorkspaceModes({
    isScratchProject: activeProjectIsScratch,
    isGitRepo,
    tracksGitRepositories: worktreeRepositoryChoices.tracksGitRepositories,
  });
  const showComposerContextStrip =
    !embedded &&
    !botPage &&
    shouldShowComposerContextStrip({
      isDraftHeroState,
      persistInActiveThreads: settings.persistComposerContextStrip,
      hasActiveProject: activeProject !== null && !isProviderSubagent,
      workspaceModesOffered,
      showEnvironmentIndicator: showComposerEnvironmentIndicator,
      inlineDetailsPanelCoversControls: detailsPanelCoversControls,
    });
  const showComposerContextTrailing = shouldShowComposerContextTrailing({
    showContextStrip: showComposerContextStrip,
    composerMounted,
    isReadOnlySideChat,
  });
  const rememberedWorktreeRepositories = useRememberedWorktreeRepositories(activeProject ?? null);
  const sendEnvMode = resolveSendEnvMode({
    requestedEnvMode: envMode,
    isGitRepo,
    tracksGitRepositories: worktreeRepositoryChoices.tracksGitRepositories,
  });
  const prepareWorktreeOnEdit = useStableCallback(() => {
    if (
      !isLocalDraftThread ||
      draftThread?.preset ||
      sendEnvMode !== "worktree" ||
      activeWorktreePath ||
      worktreeRepositoryChoices.tracksGitRepositories ||
      draftRequiresMultipleRoots ||
      (activeProject !== null && isMultiRootProject(activeProject))
    )
      return;
    createWorktreeWhileTyping(
      appAtomRegistry,
      vcsEnvironment,
      serverConfig,
      activeProject,
      activeThreadBranch,
      startFromOrigin,
    );
  });
  // Only a new thread's draft holds a choice; anything else leaves it to the server's default.
  const worktreeRepositories = resolveWorktreeRepositorySelection({
    choices: worktreeRepositoryChoices.choices,
    chosen: isLocalDraftThread
      ? (draftThread?.worktreeRepositories ?? rememberedWorktreeRepositories)
      : undefined,
  }).strategyRepositories;
  const localCheckoutBranchMismatch = isServerThread
    ? resolveLocalCheckoutBranchMismatch({
        effectiveEnvMode: envMode,
        activeWorktreePath,
        activeThreadBranch,
        currentGitBranch: gitStatusQuery.data?.refName ?? null,
      })
    : null;
  const publishComposerOverlayHeight = (height: number) => {
    const nextHeight = Math.ceil(height);
    if (nextHeight <= 0) return;
    if (composerTimelineInsetRef.current !== nextHeight) {
      composerTimelineInsetRef.current = nextHeight;
      setComposerTimelineInset(nextHeight);
    }
    // Reserve the expanded composer height for the terminal drawer and empty placeholder.
    // Keep it while the mobile strip collapses, but allow growth from approvals or tasks.
    // A hero overlay fills the pane, so reserve only its stack.
    const stack = composerOverlayElement?.querySelector<HTMLElement>(
      '[data-chat-composer-stack="true"]',
    );
    const expandedComposerHeight =
      isDraftHeroState && stack ? Math.ceil(stack.getBoundingClientRect().height) : nextHeight;
    const mobileCollapsed = Boolean(
      stack?.querySelector('[data-chat-composer-mobile-collapsed="true"]'),
    );
    if (!mobileCollapsed) composerExpandedHeightRef.current = expandedComposerHeight;
    const reservedHeight = Math.max(composerExpandedHeightRef.current, expandedComposerHeight);
    if (composerReservedHeightRef.current !== reservedHeight) {
      composerReservedHeightRef.current = reservedHeight;
      setComposerReservedHeight(reservedHeight);
    }
    const mainSurface = composerOverlayElement?.querySelector<HTMLElement>(
      '[data-chat-composer-main-surface="true"]',
    );
    const button =
      composerOverlayElement?.parentElement?.querySelector<HTMLElement>("[data-scroll-to-end]");
    const clearance =
      composerOverlayElement && mainSurface && button
        ? resolveScrollToEndClearance({
            overlayHeight: nextHeight,
            mainSurfaceTop: mainSurface.getBoundingClientRect().top,
            button: button.getBoundingClientRect(),
            attachments: Array.from(
              composerOverlayElement.querySelectorAll<HTMLElement>(
                '[data-composer-banner-surface="attached"]',
              ),
              (element) => element.getBoundingClientRect(),
            ),
          })
        : nextHeight;
    setScrollToEndClearance(clearance);
  };
  const publishComposerOverlayHeightStable = useStableCallback(publishComposerOverlayHeight);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the composer overlay element before paint for a new thread or composer mount
  useLayoutEffect(() => {
    if (!composerOverlayElement) return;
    composerTimelineInsetRef.current = 0;
    composerReservedHeightRef.current = 0;
    composerExpandedHeightRef.current = 0;
    publishComposerOverlayHeightStable(composerOverlayElement.getBoundingClientRect().height);
  }, [
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A thread switch or a composer mount/unmount must re-measure the overlay for the new timeline.
    activeThreadKey,
    composerMounted,
    composerOverlayElement,
    publishComposerOverlayHeightStable,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the composer overlay element's size before paint and publishes its height
  useLayoutEffect(() => {
    if (!composerOverlayElement) return;

    const updateHeight = () => {
      publishComposerOverlayHeightStable(composerOverlayElement.getBoundingClientRect().height);
    };

    updateHeight();
    // The hero overlay fills the pane, so the composer's own growth only shows on its stack.
    const stack = isDraftHeroState
      ? composerOverlayElement.querySelector<HTMLElement>('[data-chat-composer-stack="true"]')
      : null;
    return observeResize(
      stack ? [composerOverlayElement, stack] : composerOverlayElement,
      updateHeight,
    );
  }, [
    composerOverlayElement,
    isDraftHeroState,
    publishComposerOverlayHeightStable,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The scroll-to-bottom button changes the overlay's height without resizing the observed node first.
    showScrollToBottom,
  ]);
  const readActiveThreadReferenceCopyTarget = useActiveCopyReferenceReader({
    panelRef: embedded ? null : activeThreadRef,
    workspaceRoot: gitCwd ?? activeProjectCwd ?? null,
    thread:
      activeThreadRef === null || !isServerThread
        ? null
        : {
            threadRef: activeThreadRef,
            title: activeThread?.title ?? "",
            pullRequests: activeThread?.pullRequests,
            linkedPullRequestUrl: linkedThreadPullRequest?.url ?? null,
          },
  });
  const copyActiveThreadReference = () => {
    const target = readActiveThreadReferenceCopyTarget();
    if (target === null) return;
    void copyActiveReference(target, { notifySuccess: true });
  };
  const copyActiveThreadReferenceStable = useStableCallback(copyActiveThreadReference);
  const pullRequestPanelTarget = activeThread
    ? threadPullRequestPanelTarget({
        projectId: activeThread.projectId,
        pullRequests: visiblePullRequests,
        linkedPullRequest: linkedThreadPullRequest,
        branchPullRequest: activeThreadShell?.branchPullRequest ?? activeThread.branchPullRequest,
      })
    : null;
  const {
    activateRightPanelSurfaceStable,
    addDeviceSurfaceStable,
    addDiffSurfaceStable,
    addFilesSurfaceStable,
    addPullRequestSurfaceStable,
    addPullRequestsSurfaceStable,
    addSubagentsSurfaceStable,
    closePreviewPanelStable,
    copyRightPanelFilePathStable,
    createBrowserSurface,
    createBrowserSurfaceStable,
    duplicateBrowserSurfaceStable,
    keepFileSurfaceStable,
    moveRightPanelSurfacesStable,
    onOpenToolDiffStable,
    openChangesFromThreadPanelStable,
    openFileSurfaceStable,
    toggleRightPanelMaximizedStable,
    toggleRightPanelStable,
    toggleThreadPanelStable,
    shortcuts: rightPanelShortcuts,
  } = useRightPanelActions({
    activeThreadRef,
    activeProject,
    activeRightPanelSurface,
    activePreviewState,
    serverSettings: serverConfig?.settings ?? null,
    pullRequestPanelTarget,
    threadPanelPresentation,
    isServerThread,
    embedded,
    diffAvailable,
    browserAvailable,
    canOperatePreview,
    diffOpen,
    previewPanelOpen,
    rightPanelOpen,
    canMaximizeRightPanel,
    rightPanelMaximized,
    supportsPullRequests,
    pullRequestsSurfaceAvailable: linkedItemsSurfaceAvailable,
    subagentsSurfaceAvailable,
    gitCwd,
    activeProjectCwd,
    onDiffPanelOpen,
  });
  const pullRequestSurfaceAvailable = supportsPullRequests && pullRequestPanelTarget !== null;
  const {
    acknowledgeActiveThreadWoke,
    activeBranchMismatchKey,
    attentionNow,
    workNow,
    backgroundWork,
    runStopping,
    childInputNow,
    goalNow,
    handleSwitchCheckoutToThread,
    handleSwitchCheckoutToThreadStable,
    isRestoringThreadBranch,
    onOpenRelatedThreadStable,
    sendStandaloneCommand,
    setBranchMismatchDismissTick,
    showBranchMismatchBanner,
    threadStatusLine,
    shortcuts: threadLifecycleShortcuts,
  } = useThreadLifecycle({
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    canOperateThread,
    clientSettingsHydrated,
    activeThread,
    activeThreadId,
    activeThreadRef,
    threadDetailRef: routeThreadDetailRef,
    activeThreadKey,
    activeThreadShell,
    threadDriver: lockedProvider,
    activeLatestRun,
    limitRecoveryHoldsSnooze,
    activeProjectCwd,
    serverConfig,
    runtimeMode,
    isWorking,
    // A waiting run is checkpoint drain; Stop there reaches its background work.
    runIsLive: (isWorking && activeRuntime?.status !== "waiting") || phase === "connecting",
    pendingBackgroundTasks,
    turnItems: backgroundWorkTurnItems,
    activePendingApproval,
    activePendingUserInput,
    localCheckoutBranchMismatch,
    gitStatusQuery,
    nowMinute,
    composerRef,
    composerDraftTarget,
    sendInFlightRef,
    setOptimisticUserMessages,
    setThreadError,
    clearUsageLimitsFor,
    beginLocalDispatch,
    resetLocalDispatch,
    scrollToEnd,
    persistThreadSettingsForNextTurn,
  });
  const delegatedContextLink =
    delegatedContextSource === null
      ? null
      : {
          contextSource: delegatedContextSource,
          ...(delegatedContextSourceIsHost ||
          (parentThreadLink?.open !== undefined &&
            delegatedContextSource.sourceThreadId === parentSubagentThreadRef?.threadId)
            ? {}
            : {
                open: (): void => {
                  onOpenRelatedThreadStable(delegatedContextSource.sourceThreadId);
                },
              }),
        };
  const activeThreadHasCompactableConversation = hasCompactableConversation({
    visibleTurnItems: serverConversationRows,
    hasMoreHistory: serverThreadHistory.hasMoreHistory,
    latestUserMessageAt: serverThread?.latestUserMessageAt ?? null,
  });
  const freshSessionAvailable =
    activeMessageCount > 0 && serverConfig?.environment.capabilities.freshContext === true;
  const freshSessionArmed = useFreshSessionArmed(routeThreadKey);
  const freshSessionPending = freshSessionAvailable && freshSessionArmed;
  const pendingHandoffSelection =
    (composerModelSelectionApplies ? composerSelectedModelSelection : null) ??
    composerThreadModelSelection;
  const pendingHandoffSelectionUsable = providerInstanceEntries.some(
    (entry) =>
      entry.instanceId === pendingHandoffSelection?.instanceId &&
      entry.enabled &&
      entry.isAvailable,
  );
  // The active provider thread stays the previous provider's until the new one's run starts, which
  // is after the pending handoff is committed.
  const contextWindowIsSelectedProviders =
    activeProviderThread === undefined ||
    !pendingHandoffSelectionUsable ||
    pendingHandoffSelection == null ||
    canContinueConversation(
      activeProviderThread.providerInstanceId,
      pendingHandoffSelection.instanceId,
      providerStatuses,
    );
  const pendingHandoff = resolvePendingHandoff(
    useThreadStructureValue(routeThreadDetailRef, selectPendingHandoffSource),
    pendingHandoffSelectionUsable ? pendingHandoffSelection : null,
    providerStatuses,
    freshSessionPending,
  );
  // A send in flight is already taking the merged context along.
  const mergeBackPending =
    !isSendBusy &&
    hasPendingMergeBack(serverProjection?.thread.id, serverProjection?.contextTransfers);
  const compactThreadUnavailable =
    !canOperateThread ||
    !activeThread ||
    !activeThreadHasCompactableConversation ||
    !activeProject ||
    !isServerThread ||
    !manualCompactionProviderAvailable ||
    isRevertingCheckpoint ||
    threadDetailLoading ||
    isPreparingWorktree ||
    activeEnvironmentUnavailable ||
    feedbackUploading ||
    pendingApprovals.length > 0 ||
    pendingUserInputs.length > 0;
  // A typed /compact queues behind a running turn, so only the immediate compaction waits for idle.
  const compactDisabled = compactThreadUnavailable || isWorking || missingWorkspace !== null;
  const compactDisabledReason = compactDisabled
    ? !canOperateThread
      ? "This connection cannot change threads."
      : missingWorkspace !== null
        ? "This thread workspace is unavailable."
        : !activeProject
          ? "Choose a project before compacting"
          : isWorking
            ? "Wait for the current turn to finish"
            : !manualCompactionProviderAvailable
              ? "Compaction is unavailable for this provider"
              : "Compacting is unavailable right now"
    : null;
  // The context window is the current conversation's, so neither a handoff destination nor
  // the fresh session armed by /clear inherits it.
  const resumeCompactionTokens =
    activeContextWindow &&
    pendingHandoff === null &&
    !freshSessionPending &&
    resolveIdleCompaction(
      settings,
      activeProviderInstanceId ?? ProviderInstanceId.make("claudeAgent"),
    ) !== "off" &&
    !resumeCompactionPermanentlyDismissed &&
    !nativeResumeCompactionDismissed &&
    !compactDisabled &&
    !hasHeldQueuedRuns &&
    multipleModelSelections === null &&
    shouldOfferResumeCompaction({
      provider: selectedProvider,
      usedTokens: activeContextWindow.usedTokens,
      updatedAt: activeContextWindow.updatedAt,
      promptCacheTtlMs: activeThreadLiveTokenUsage?.promptCacheTtlMs,
      now: `${nowMinute}:00.000Z`,
    })
      ? activeContextWindow.usedTokens
      : null;
  const [fullHistoryThreadKeys, setFullHistoryThreadKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const keepFullHistory = fullHistoryThreadKeys.has(routeThreadKey);
  const setKeepFullHistory = (threadKey: string, keep: boolean) => {
    setFullHistoryThreadKeys((current) => {
      if (current.has(threadKey) === keep) return current;
      const next = new Set(current);
      if (keep) next.add(threadKey);
      else next.delete(threadKey);
      return next;
    });
  };
  // While a question, approval or queued edit owns the composer, its text belongs to that, not the next send.
  const canRunThreadCommand =
    activePendingApproval === null && pendingUserInputs.length === 0 && !queuedRunEdit.isEditing;
  const freshSessionCommandAvailable = freshSessionAvailable && canRunThreadCommand;
  const composerDraftTargetKey = composerTargetKey(composerDraftTarget);
  const composerSendHeld = useComposerSendHeld(composerDraftTargetKey);
  const cancelHeldSendStable = useStableCallback(() => {
    cancelHeldComposerSend(composerDraftTargetKey);
    focusComposerStable();
  });
  const toggleKeepFullHistoryStable = useStableCallback(() => {
    cancelHeldComposerSend(composerDraftTargetKey);
    setKeepFullHistory(routeThreadKey, !keepFullHistory);
  });
  const armFreshSessionStable = useStableCallback(() => armFreshSession(routeThreadKey));
  const handleRestoreThreadBranch = () => {
    if (!canWriteSourceControl) return;
    if (gitStatusQuery.data?.hasWorkingTreeChanges) {
      if (activeThreadKey !== null) openBranchRestoreConfirm(activeThreadKey);
      return;
    }
    void handleSwitchCheckoutToThread();
  };
  const handleRestoreThreadBranchStable = useStableCallback(handleRestoreThreadBranch);
  const feedbackBannerItems = feedbackSubmissions.flatMap((submission) => {
    const item = feedbackBannerItem(
      submission,
      () => {
        setFeedbackSubmissionsByThreadKey((current) => ({
          ...current,
          [routeThreadKey]: (current[routeThreadKey] ?? []).filter(
            (entry) => entry.id !== submission.id,
          ),
        }));
      },
      messages,
    );
    return item ? [item] : [];
  });
  const limitRecoveryBanner = useUsageLimitRecoveryBannerItem(
    limitRecoveryRun !== null && activeThreadShell !== null
      ? {
          runId: limitRecoveryRun.runId,
          errorCode: serverRuntime?.lastErrorCode ?? null,
          resetAt: serverRuntime?.usageLimitResetAt ?? null,
          stoppedAt: limitRecoveryRun.completedAt ?? activeThreadShell.updatedAt,
          settled: activeThreadShell.settledOverride === "settled",
          requestPending: pendingApprovals.length > 0 || pendingUserInputs.length > 0,
          recovery: activeThreadShell.limitRecovery ?? null,
          snoozedUntil: activeThreadShell.snoozedUntil,
          timestampFormat,
          uiLanguage: settings.uiLanguage,
          t,
          onChange: async (limitRecovery) => {
            const result = await updateThreadMetadata({
              environmentId,
              input: { threadId: activeThreadShell.id, limitRecovery },
            });
            if (result._tag === "Failure") throw squashAtomCommandFailure(result);
          },
        }
      : null,
  );
  const threadHandoffBannerItem = useThreadHandoffBannerItem(activeThreadShell);
  const extensionStatusBanner = extensionStatusBannerItem(
    deriveProviderExtensionStatuses(serverProjection),
  );
  const composerBannerItems = (() => {
    const editItems: ComposerBannerStackItem[] = queuedRunEdit.detached
      ? [
          {
            id: "detached-queued-edit",
            variant: "warning",
            icon: <TriangleAlert aria-hidden />,
            title: messages(detachedQueuedEditMessage),
            actions: (
              <Button size="xs" variant="ghost" onClick={queuedRunEdit.cancelEdit}>
                {gt`Discard`}
              </Button>
            ),
          },
        ]
      : [];
    const handoffItems = threadHandoffBannerItem === null ? [] : [threadHandoffBannerItem];
    const fallbackSelection = draftFallback?.selection;
    const defaultSelection =
      draftDefaultModelSelection ??
      resolveProjectDefaultProviderModelSelection(
        providerStatuses,
        settings,
        draftThread?.projectId ?? null,
      );
    const fallback =
      !isServerThread &&
      multipleModelSelections === null &&
      !composerModelSelectionExplicit &&
      draftFallback?.fallback &&
      (!composerSelectedModelSelection ||
        (composerSelectedModelSelection.instanceId === fallbackSelection?.instanceId &&
          composerSelectedModelSelection.model === fallbackSelection?.model))
        ? draftFallback.fallback
        : null;
    const fallbackWindow = fallback
      ? `${fallback.provider.instanceId}:${fallback.resetsAt ?? ""}`
      : null;
    const fallbackItems: ComposerBannerStackItem[] =
      fallback &&
      fallbackSelection &&
      defaultSelection &&
      fallbackWindow !== dismissedFallbackWindow
        ? [
            modelFallbackBannerItem(
              {
                fallbackModelName:
                  providerStatuses
                    .find((provider) => provider.instanceId === fallbackSelection.instanceId)
                    ?.models.find((model) => model.slug === fallbackSelection.model)?.name ??
                  fallbackSelection.model,
                defaultProviderName: fallback.provider.displayName ?? fallback.provider.driver,
                defaultModelName:
                  fallback.provider.models.find((model) => model.slug === defaultSelection.model)
                    ?.name ?? defaultSelection.model,
                resetsAt: fallback.resetsAt,
                timestampFormat,
                onUseDefault: () =>
                  onProviderModelSelectStable(defaultSelection.instanceId, defaultSelection.model),
                onDismiss: () => setDismissedFallbackWindow(fallbackWindow),
              },
              messages,
            ),
          ]
        : [];
    const limitRecoveryItems = limitRecoveryBanner === null ? [] : [limitRecoveryBanner];
    const extensionStatusItems = extensionStatusBanner === null ? [] : [extensionStatusBanner];
    const usageLimitsItems = usageLimitsBanner === null ? [] : [usageLimitsBanner];
    const projectCloneItems = projectCloneBannerItem === null ? [] : [projectCloneBannerItem];
    const agentRouteItems: ComposerBannerStackItem[] =
      !isServerThread && draftAgentRoute.blockedText
        ? [
            {
              id: "agent-route-blocked",
              variant: "error",
              icon: <TriangleAlert aria-hidden />,
              title: draftAgentRoute.blockedText,
            },
          ]
        : !isServerThread && draftAgentRoute.warningText
          ? [
              {
                id: "agent-route-warning",
                variant: "warning",
                icon: <TriangleAlert aria-hidden />,
                title: draftAgentRoute.warningText,
              },
            ]
          : [];
    // An approval's feedback goes to that approval; the armed session waits for the next message.
    const freshSessionItems =
      freshSessionPending && activePendingApproval === null
        ? [freshSessionBannerItem(() => disarmFreshSession(routeThreadKey), messages)]
        : [];
    const heldSendItems = composerSendHeld
      ? [
          heldComposerSendBannerItem(
            { draftTarget: composerDraftTarget, onCancel: cancelHeldSendStable },
            messages,
          ),
        ]
      : [];
    if (!localCheckoutBranchMismatch || !showBranchMismatchBanner || !activeBranchMismatchKey) {
      return [
        ...editItems,
        ...feedbackBannerItems,
        ...fallbackItems,
        ...limitRecoveryItems,
        ...extensionStatusItems,
        ...usageLimitsItems,
        ...projectCloneItems,
        ...agentRouteItems,
        ...freshSessionItems,
        ...heldSendItems,
        ...systemComposerBannerItems,
        ...handoffItems,
      ];
    }
    return [
      ...editItems,
      ...feedbackBannerItems,
      ...fallbackItems,
      ...limitRecoveryItems,
      ...extensionStatusItems,
      ...usageLimitsItems,
      ...projectCloneItems,
      ...agentRouteItems,
      ...freshSessionItems,
      ...heldSendItems,
      ...systemComposerBannerItems,
      ...handoffItems,
      branchMismatchBannerItem(
        {
          mismatchKey: activeBranchMismatchKey,
          mismatch: localCheckoutBranchMismatch,
          restoreDisabled: !canWriteSourceControl || isRestoringThreadBranch,
          restoring: isRestoringThreadBranch,
          onRestore: handleRestoreThreadBranchStable,
          onDismiss: () => {
            dismissBranchMismatchForSession(activeBranchMismatchKey);
            setBranchMismatchDismissTick((tick) => tick + 1);
          },
        },
        messages,
      ),
    ];
  })() as ComposerBannerStackItem[];

  if (
    terminalUiLaunchContext !== null &&
    (terminalUiLaunchContext.threadId !== activeThreadId ||
      !terminalUiState.terminalOpen ||
      (activeProjectCwd !== null &&
        projectScriptCwd({
          project: { cwd: activeProjectCwd },
          worktreePath: activeThreadWorktreePath,
        }) === terminalUiLaunchContext.cwd &&
        (activeThreadWorktreePath ?? null) === terminalUiLaunchContext.worktreePath))
  ) {
    setTerminalUiLaunchContext(null);
  }

  const getShortcutContext = (target?: EventTarget | null) => {
    // Each window has its own focus: a thread pop-out's terminal and panel are in its window.
    const activeElement = ownerDocument.activeElement;
    const eventTarget = target === undefined ? activeElement : target;
    return {
      terminalFocus: getTerminalFocusOwner(ownerDocument) !== null,
      terminalOpen: Boolean(terminalUiState.terminalOpen),
      previewFocus: isPreviewFocused(ownerDocument),
      previewOpen: previewPanelOpen,
      rightPanelOpen,
      editableFocus: isEditableFocused(eventTarget),
      modelPickerOpen: composerRef.current?.isModelPickerOpen() ?? false,
      composerFocus:
        activeElement?.getAttribute("data-testid") === "composer-editor" &&
        isInSideChatPane(activeElement) === embedded,
      draftThreadRoute: routeKind === "draft",
      turnRunning: phase === "running" || phase === "connecting",
      // A queued-message edit, question answer, active dictation, or resolving attachment owns the composer.
      composerEmpty:
        !queuedRunEdit.isEditing &&
        pendingUserInputs.length === 0 &&
        !composerHasNonPromptContent &&
        countPreparingComposerImages(composerDraftTargetKey) === 0 &&
        !pendingDraftWork.has(composerDraftTargetKey) &&
        !(composerRef.current?.isVoiceInputActive() ?? false) &&
        promptRef.current.trim().length === 0,
      composerRequiresModifier: composerRequiresModifier(settings.sendShortcut, promptRef.current),
      isWeb: !isElectron,
      isDesktop: isElectron,
    };
  };
  const getShortcutContextStable = useStableCallback(getShortcutContext);
  const threadFindEnabled = isServerThread && serverConfig?.threadFind === true;
  const isThreadFindActive = useThreadFindOpen(activeThreadRef, threadFindEnabled);
  const openThreadFindStable = useStableCallback((threadRef: ScopedThreadRef) => {
    if (threadFindEnabled && scopedThreadKey(threadRef) === activeThreadKey) {
      openThreadFind(activeThreadKey);
    }
  });

  const rightPanelTabsRef = useRef<RightPanelTabsHandle>(null);
  const turnNavigationRef = useRef<TimelineTurnNavigation>(null);
  const closeActiveRightPanelSurfaceStable = useStableCallback(() => {
    if (rightPanelTabsRef.current?.closeSelectedTabs()) return;
    if (activeRightPanelSurface) closeRightPanelSurface(activeRightPanelSurface);
  });
  const focusNextAttentionTabStable = useStableCallback(
    () => rightPanelTabsRef.current?.focusNextAttentionTab() === true,
  );

  useChatShortcuts({
    enabled: activeThreadId !== null && !backgroundThread,
    embedded,
    composerElement: composerOverlayElement,
    keybindings,
    scriptKeybindings,
    getShortcutContext,
    threadFindActive: isThreadFindActive,
    composerRef,
    branchToolbarRef,
    closeThreadFind: () => {
      if (activeThreadKey !== null) closeThreadFindIn(activeThreadKey);
      focusComposerStable();
    },
    commands: {
      ...terminalShortcuts,
      ...rightPanelShortcuts,
      ...threadLifecycleShortcuts,
      "rightPanel.close": ({ event }) => {
        if (!activeRightPanelSurface) return false;
        if (!event.repeat) closeActiveRightPanelSurfaceStable();
      },
      "rightPanel.nextAttention": ({ event }) => {
        if (!rightPanelOpen) return false;
        if (event.repeat) return true;
        return focusNextAttentionTabStable();
      },
      "thread.copyReference": ({ event }) => {
        if (!event.repeat) copyActiveThreadReference();
      },
      "thread.previousTurn": ({ event }) =>
        !event.isComposing &&
        event.keyCode !== 229 &&
        turnNavigationRef.current?.step("previous") === true,
      "thread.nextTurn": ({ event }) =>
        !event.isComposing &&
        event.keyCode !== 229 &&
        turnNavigationRef.current?.step("next") === true,
      "chat.find": () => {
        if (!isServerThread || serverConfig?.threadFind !== true || activeThreadKey === null)
          return false;
        openThreadFind(activeThreadKey);
      },
      "composer.cycleHost": ({ event }) => {
        if (!canChangeEnvironment) return false;
        if (event.repeat) return;
        const currentId = readPendingEnvironmentChange()?.environmentId ?? environmentId;
        const index = logicalProjectEnvironments.findIndex(
          (env) => env.environmentId === currentId,
        );
        const next = logicalProjectEnvironments[(index + 1) % logicalProjectEnvironments.length];
        if (next) onEnvironmentChangeStable(next.environmentId);
      },
      "thread.steerQueuedMessage": ({ event }) => {
        if (event.isComposing || event.keyCode === 229) return false;
        // Leave Ctrl+Enter to dictation submission on non-Mac platforms.
        if (
          (composerRef.current?.isVoiceInputActive() || hasPresentedActiveVoiceInput()) &&
          event.key === "Enter" &&
          event.ctrlKey &&
          !event.metaKey &&
          !event.shiftKey &&
          !event.altKey &&
          !isMacPlatform(navigator.platform)
        ) {
          return false;
        }
        return steerNextQueuedMessage(event.repeat);
      },
      "thread.editQueuedMessage": ({ event }) =>
        routeKind !== "draft" &&
        composerRef.current?.isCaretAtStart() === true &&
        queuedRunsControlRef.current?.editLatest(event.repeat) === true,
      "thread.stop": ({ event }) => {
        if (!canInterruptRunningThread) return false;
        // Leave Escape to dictation while it runs.
        if (
          event.key === "Escape" &&
          (composerRef.current?.isVoiceInputActive() ||
            hasPresentedActiveVoiceInput() ||
            backgroundVoiceInput())
        ) {
          return false;
        }
        if (!event.repeat && composerRef.current?.requestStop() !== true) void onInterruptStable();
      },
    },
    fallback: (command) => {
      const scriptId = projectScriptIdFromCommand(command);
      if (!scriptId || !activeProject || !canOperateTerminal) return undefined;
      const script = activeProjectScripts.find((entry) => entry.id === scriptId);
      return script ? () => void runProjectScriptStable(script) : undefined;
    },
  });

  // A focused desktop browser page forwards these chords as menu actions. The page is in the
  // main window, so they are the main chat's.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to desktop bridge menu actions that toggle or close the right panel
  useEffect(() => {
    if (embedded || backgroundThread || poppedOut) return;
    return window.desktopBridge?.onMenuAction((action) => {
      if (action === "rightPanel.toggle") toggleRightPanelStable();
      else if (action === "rightPanel.toggleMaximized") toggleRightPanelMaximizedStable();
      else if (action === "rightPanel.close") closeActiveRightPanelSurfaceStable();
      else if (action === "rightPanel.nextAttention") focusNextAttentionTabStable();
      else if (action === "thread.copyReference" && !isCommandPaletteOpen()) {
        copyActiveThreadReferenceStable();
      }
    });
  }, [
    embedded,
    backgroundThread,
    poppedOut,
    toggleRightPanelStable,
    toggleRightPanelMaximizedStable,
    closeActiveRightPanelSurfaceStable,
    focusNextAttentionTabStable,
    copyActiveThreadReferenceStable,
  ]);

  usePasteToFocusComposer(embedded ? null : activeThreadId, composerRef);
  // A delegated task is a remote thread's subagent.
  const isSubagentThread =
    activeThread?.lineage.relationshipToParent === "subagent" || delegatedFrom !== null;
  // Side chats do not nest or start from subagents, and older servers would fork a listed thread.
  const sideChatsOffered =
    !embedded &&
    // A pop-out shows one conversation.
    !poppedOut &&
    canOperateThread &&
    activeThread?.lineage.sideChat !== true &&
    !isSubagentThread &&
    serverConfig?.environment.capabilities.sideChats === true;
  const sideChat = useSideChat({
    threadRef: sideChatsOffered && isServerThread ? activeThreadRef : null,
    readSettings: () => ({
      runtimeMode,
      modelSelection: composerRef.current?.getSendContext().selectedModelSelection,
    }),
    onError: (message) => {
      if (activeThread) setThreadError(activeThread.id, message);
    },
  });
  const resolvedPanelHostWorkspaceRoot =
    panelHostWorkspaceRoot ??
    (panelHostProjectId === activeThread?.projectId
      ? (activeProject?.workspaceRoot ?? null)
      : null);
  // An embedded thread's commands run in its host's terminal, so environment, project, checkout, and write access must all match.
  const canRunShellCommandInHost =
    !embedded ||
    canRunEmbeddedShellCommandInHost({
      hostEnvironmentId: parentPanel?.hostRef.environmentId,
      hostProjectId: panelHostProjectId,
      hostWorktreePath: panelHostWorktreePath,
      hostWorkspaceRoot: resolvedPanelHostWorkspaceRoot,
      threadEnvironmentId: environmentId,
      threadProjectId: activeThread?.projectId,
      threadWorktreePath: activeThread?.worktreePath,
      threadWorkspaceRoot: activeWorkspaceRoot,
      canOperateThreadTerminal: canOperateTerminal,
    });
  // Main-thread surfaces show this reason; `/side` sent anyway gets it as a toast.
  const sideChatDisabledReason =
    activeThread?.lineage.sideChat === true
      ? gt`Side chats cannot start side chats.`
      : isSubagentThread
        ? gt`Subagent threads cannot start side chats.`
        : serverConfig === null
          ? gt`Side chats are not ready yet. Try again in a moment.`
          : serverConfig.environment.capabilities.sideChats !== true
            ? gt`Update this environment's T3 Code server to use side chats.`
            : poppedOut
              ? gt`Return to the main window to start a side chat.`
              : sideChatsOffered && !isServerThread
                ? gt`Side chats start after the first message.`
                : sideChat.available &&
                    orchestrationV2WorktreePending(
                      activeThread?.worktreePath ?? null,
                      serverProjection?.runs ?? [],
                    )
                  ? gt`Available once the thread's worktree is set up.`
                  : null;
  const openSideChatStable = useStableCallback(() => void sideChat.open());
  // The citation goes to the side chat's own draft, unsent; this thread's draft stays as it is.
  const askInSideChatStable = useStableCallback((citation: AssistantCitation) =>
    sideChat.openDraft(formatAssistantCitationForComposer(citation)),
  );
  const openSurfaceInMainView = useOpenSurfaceInMainView(activeThreadRef);
  const swapSurfaceWithMainView = useSwapSurfaceWithMainView(
    isServerThread ? activeThreadRef : null,
  );
  const canSwapSurfaceWithMainViewStable = useStableCallback(
    (surface: Extract<RightPanelSurface, { kind: "thread" }>) =>
      canSwapThreadSurfaceWithMainView(activeThreadRef, surface),
  );
  const openDroppedThreadsInRightPanelStable = useStableCallback(
    (refs: ReadonlyArray<ThreadContextDropRef>) => {
      if (!activeThreadRef || poppedOut) return;
      const hostKey = scopedThreadKey(activeThreadRef);
      const store = useRightPanelStore.getState();
      for (const ref of refs) {
        if (scopedThreadKey(ref) === hostKey) continue;
        store.openThread(activeThreadRef, ref.threadId, ref.environmentId);
      }
    },
  );
  const sendSideChatStable = useStableCallback(sideChat.open);
  const { onConfirmRevertStable, onForkFromRunStable, onRevertTimelineTurnStable } =
    useTimelineRewind({
      environmentId,
      routeThreadRef,
      routeThreadKey,
      currentRouteThreadKeyRef,
      serverProjection,
      activeThread,
      timelineMessages,
      phase,
      isSendBusy,
      isRevertingCheckpoint,
      supportsConversationRollback,
      supportsWorktreeForkCarryChanges:
        serverConfig?.environment.capabilities.worktreeForkCarryChanges === true,
      activeEnvironmentUnavailable,
      activeEnvironmentUnavailableLabel,
      promptRef,
      composerRef,
      composerDraftTarget,
      isLeadingSlashSkill,
      setThreadError,
    });
  const forkEnabled = Boolean(
    activeThread &&
    canRunThreadCommand &&
    canOperateThread &&
    !embedded &&
    !activeEnvironmentUnavailable,
  );
  const forkTargetAtom = environmentThreadDetails.latestForkTargetAtom(
    forkEnabled ? routeThreadDetailRef : null,
  );
  const canStillFork = useStableCallback(
    (draftKey: string) => forkEnabled && composerDraftTargetKey === draftKey,
  );
  const forkTarget = useAtomValue(forkTargetAtom);
  const forkLatest = useStableCallback(async (consumeCommand: () => boolean) => {
    const target = await resolveLatestForkTarget(
      appAtomRegistry,
      forkTargetAtom,
      threadEnvironment.loadEarlierHistory,
    );
    if (currentRouteThreadKeyRef.current !== routeThreadKey) return;
    if (!target || !canStillFork(composerDraftTargetKey))
      toastManager.add({ type: "info", title: messages(FORK_UNAVAILABLE) });
    else if (consumeCommand()) await onForkFromRunStable(target);
  });
  const onForkLatest = forkTarget ? forkLatest : undefined;
  const onCompactContext = () => {
    if (compactDisabled) return;
    void sendStandaloneCommand("/compact", gt`Failed to compact context.`);
  };

  const requiresMultipleRoots =
    isAdhocGroupDraft || threadRequiresMultipleRoots(activeThread, activeProject?.workspaceConfig);
  const {
    getModelDisabledReason,
    handleRuntimeModeChangeStable,
    onEnvModeChangeStable,
    onProviderModelSelectStable,
    onStartFromOriginChange,
    openProviderSetupStable,
  } = useComposerSelection({
    environmentId,
    composerDraftTarget,
    draftThread,
    activeThread,
    activeRuntime,
    activeProjectSettings,
    settings,
    providerStatuses,
    lockedProvider,
    supportsProviderSwitchingViaHandoff,
    multipleModelSelections,
    runtimeMode,
    requiresMultipleRoots,
    isLocalDraftThread,
    canOverrideServerThreadEnvMode,
    setPendingServerThreadEnvModeEntry: (entry) => {
      cancelHeldComposerSend(composerDraftTargetKey);
      setPendingServerThreadEnvModeEntry(entry);
    },
    setPendingServerThreadStartFromOriginByThreadId: (entry) => {
      cancelHeldComposerSend(composerDraftTargetKey);
      setPendingServerThreadStartFromOriginByThreadId(entry);
    },
    scheduleComposerFocus: scheduleComposerFocusStable,
  });
  const { onResume, isResuming } = useComposerResume({
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    activeThread,
    resumableRunId,
    hasHeldQueuedRuns,
    canResume: canResume && missingWorkspace === null,
    isSendBusy,
    isRevertingCheckpoint,
    threadDetailLoading,
    activeEnvironmentUnavailable,
    runtimeMode,
    localCheckoutBranchMismatch,
    composerRef,
    persistThreadSettingsForNextTurn,
    clearUsageLimitsFor,
    scrollToEnd,
    setThreadError,
  });
  const runtimeDebug = useRuntimeDebug(
    routeThreadRef,
    settings.runtimeDebugEnabled,
    serverConfig?.environment.capabilities.runtimeDebug === true &&
      !embedded &&
      !botPage &&
      !isProviderSubagent,
    routeThreadKey,
    isLocalDraftThread,
  );
  const { onSend, captureDetachedSend } = useComposerSend({
    runtimeDebug,
    presetSkills: timelineSkills,
    draftAgentSnapshot: isLocalDraftThread ? draftAgentRoute.agentSnapshot : null,
    draftAgentModelSelection:
      isLocalDraftThread && draftAgentRoute.agentEntry
        ? draftAgentRoute.resolvedModelSelection
        : null,
    draftAgentResolvedEnvironmentId:
      isLocalDraftThread && draftAgentRoute.agentEntry
        ? draftAgentRoute.resolvedEnvironmentId
        : null,
    draftAgentIsOverridden: isLocalDraftThread && draftAgentRoute.isOverridden,
    draftAgentBlockedText: isLocalDraftThread ? draftAgentRoute.blockedText : null,
    environmentId,
    workspaceMissing: missingWorkspace !== null,
    routeThreadKey,
    currentRouteThreadKeyRef,
    draftId,
    draftThread,
    activeThread,
    activeThreadKey,
    activeThreadBranch,
    activeProject,
    activeProjectIsScratch,
    activeProjectDefaultModelSelection,
    activeMessageCount,
    isServerThread,
    isLocalDraftThread,
    isGitRepo,
    knownIsGitRepo,
    phase,
    runtimeMode,
    sendEnvMode,
    worktreeRepositories,
    startFromOrigin,
    localCheckoutBranchMismatch,
    logicalProjectEnvironments,
    providerInstanceEntries,
    composerRef,
    composerDraftTarget,
    promptRef,
    composerImagesRef,
    composerFilesRef,
    composerTerminalContextsRef,
    feedbackUploadsInFlightRef,
    queuedRunEdit,
    isRevertingCheckpoint,
    threadDetailLoading,
    activeEnvironmentUnavailable,
    isSendBusy,
    sendQueuesBehindSetup,
    isDraftHeroState,
    panelAnimationsActive,
    panelAnimationDurationMs,
    keepFullHistory,
    freshSessionAvailable: freshSessionCommandAvailable,
    onForkLatest,
    resumeCompactionTokens,
    usageLimitsKey,
    usageLimitsOffered,
    openUsageLimits,
    clearUsageLimitsFor,
    needsLoadBalancing,
    loadBalancing,
    refreshBeforeSend,
    readPendingEnvironmentChange,
    pendingApprovals,
    respondingRequestIds,
    activePendingUserInput,
    onAdvanceActivePendingUserInput,
    onRespondToApproval: onRespondToApprovalStable,
    beginLocalDispatch,
    resetLocalDispatch,
    beginWorktreeSetup,
    captureDraftHeroComposerRect,
    setDockedDraftHeroThreadKey,
    setSetupQueueSendThreadKey,
    setOptimisticUserMessages,
    optimisticBlobPreviews: {
      track: (message) => optimisticBlobPreviews.track(threadId, message),
      release: (message) => optimisticBlobPreviews.release(threadId, message),
    },
    setFeedbackSubmissionsByThreadKey,
    setThreadError,
    setKeepFullHistory,
    anchorNewTurn,
    acknowledgeActiveThreadWoke,
    onSideChat: sideChat.available ? sendSideChatStable : undefined,
    sideChatDisabledReason,
    handleNewThreadInActiveProject,
    persistThreadSettingsForNextTurn,
    linkCheckoutPullRequest,
  });

  const onWorktreeSetupWorkLocally = () => {
    if (!worktreeSetup || worktreeSetup.phase !== "running" || !draftId) {
      return;
    }
    void cancelWorktreeSetup().then((cancelled) => {
      if (cancelled) setWorkLocallyResendDraftId(draftId);
    });
  };
  const onWorktreeSetupWorkLocallyStable = useStableCallback(onWorktreeSetupWorkLocally);
  const onComposerSendStable = useStableCallback(onSend);
  const sendPreviewAnnotation = (
    annotation: PreviewAnnotationPayload,
    image: ComposerImageAttachment | null,
  ) => {
    void onSend(undefined, "auto", "foreground", { annotation, image });
  };
  const sendPreviewAnnotationStable = useStableCallback(sendPreviewAnnotation);
  const onComposerResumeStable = useStableCallback(onResume);
  const onComposerCompactContextStable = useStableCallback(onCompactContext);
  // Rebuilt on every item update but only read from key handlers, so the composer can skip those.
  const readPromptHistoryStable = useStableCallback(readPromptHistory);
  // Read from the projection the footer renders, so the scroll below sees the new message.
  const pendingGuestMessageIds =
    serverProjection?.thread.guestShare?.messages.flatMap((message) =>
      message.status === "pending" ? [message.id] : [],
    ) ?? [];
  const pendingGuestMessageCount = pendingGuestMessageIds.length;
  const pendingGuestMessageKey = pendingGuestMessageIds.join(",");
  const previousPendingGuestMessagesRef = useRef({
    threadKey: routeThreadKey,
    key: pendingGuestMessageKey,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the timeline list to the end when a new pending guest message joins its footer
  useEffect(() => {
    const previous = previousPendingGuestMessagesRef.current;
    previousPendingGuestMessagesRef.current = {
      threadKey: routeThreadKey,
      key: pendingGuestMessageKey,
    };
    // Opening another thread is not a new message; its own scroll position wins.
    if (previous.threadKey !== routeThreadKey) return;
    // Pending guest messages sit in the list footer, which the list does not follow on its own.
    // The follow flag reflects the owner's position before the footer grew; a live measure may not.
    // Any new id counts, even when another one was resolved in the same update.
    const previousIds = new Set(previous.key.split(","));
    const hasNewMessage = pendingGuestMessageKey
      .split(",")
      .some((id) => id !== "" && !previousIds.has(id));
    if (hasNewMessage && timelineLiveFollowEnabled) scrollToEnd(true);
  }, [routeThreadKey, pendingGuestMessageKey, timelineLiveFollowEnabled, scrollToEnd]);
  const onExpandTimelineImage = (preview: ExpandedImagePreview) => {
    openExpandedImagePreview(routeThreadKey, preview, true);
  };
  const onExpandTimelineImageStable = useStableCallback(onExpandTimelineImage);
  const onExpandDraftImage = useStableCallback((preview: ExpandedImagePreview) => {
    openExpandedImagePreview(routeThreadKey, preview);
  });
  const canAttachPreviewFile =
    canOperateThread &&
    supportsAttachmentUploads &&
    !isProviderSubagent &&
    activeThreadRef !== null;
  const onAttachPreviewFile = useStableCallback(async (readFile: () => Promise<File>) => {
    const composer = composerRef.current;
    if (!canAttachPreviewFile || !composer?.acceptsNewAttachments) return;
    const draftKey = composer.getAttachmentTargetKey();
    // Claims the clicked draft so it cannot be sent or stashed while the file is read.
    pendingDraftWork.begin(draftKey);
    let staged = false;
    const attach = async () => {
      const file = await readFile();
      if (
        currentRouteThreadKeyRef.current !== routeThreadKey ||
        composerRef.current?.getAttachmentTargetKey() !== draftKey ||
        !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
      )
        return;
      const staging = composerRef.current?.attachFilesToThread(routeThreadRef, [file], {
        focus: false,
        reservedDraftKey: draftKey,
      });
      if (staging) {
        staged = await staging;
        return;
      }
      toastManager.add({
        type: "error",
        title: gt`Unable to add to chat`,
        description: gt`The chat isn't ready to accept input right now.`,
      });
    };
    // A .finally() call, since the React Compiler cannot compile try/finally.
    await attach()
      .catch((error: unknown) => {
        if (
          currentRouteThreadKeyRef.current !== routeThreadKey ||
          composerRef.current?.getAttachmentTargetKey() !== draftKey
        )
          return;
        toastManager.add({
          type: "error",
          title: gt`Unable to add to chat`,
          description: thrownErrorMessage(error, messages) ?? gt`The attachment is unavailable.`,
        });
      })
      .finally(() => {
        if (!staged) invalidatePendingSubmit(draftKey);
        pendingDraftWork.end(draftKey);
      });
  });
  const steerShortcuts = effectiveShortcutsForCommand(keybindings, "thread.steerQueuedMessage", {
    context: { terminalFocus: false },
  });
  const steerShortcut =
    (steerShortcuts[0]?.key === "enter" &&
    steerShortcuts[0].modKey &&
    steerShortcuts[0].shiftKey &&
    !steerShortcuts[0].altKey &&
    !steerShortcuts[0].ctrlKey &&
    !steerShortcuts[0].metaKey
      ? steerShortcuts.find(
          (shortcut) =>
            shortcut.key === "enter" &&
            shortcut.ctrlKey &&
            !shortcut.metaKey &&
            !shortcut.shiftKey &&
            !shortcut.altKey,
        )
      : undefined) ??
    steerShortcuts[0] ??
    null;
  const queuedRunsControl =
    isServerThread && activeThread ? (
      <>
        <QueuedRunsControl
          ref={queuedRunsControlRef}
          canOperateThread={canOperateThread}
          steerShortcut={steerShortcut}
          editShortcutLabel={shortcutLabelForCommand(keybindings, "thread.editQueuedMessage", {
            context: { composerFocus: true },
          })}
          environmentId={activeThread.environmentId}
          threadId={activeThread.id}
          optimisticMessages={optimisticUserMessages}
          editingRunId={queuedRunEdit.editingRunId}
          workspaceMissing={missingWorkspace !== null}
          editBlockedReason={queuedRunEditBlockedReason(
            {
              openQuestionCount: pendingUserInputs.length,
              otherEditChanged: queuedRunEdit.hasChanges || queuedRunEdit.isSaving,
              detached: queuedRunEdit.detached,
            },
            messages,
          )}
          onEditQueuedRun={queuedRunEdit.beginEdit}
          onCancelEdit={queuedRunEdit.cancelEdit}
          timestampFormat={timestampFormat}
          onOpenThread={onOpenRelatedThreadStable}
          onImageExpand={onExpandDraftImage}
        />
      </>
    ) : null;
  const resendAfterWorkLocally = () => {
    setWorkLocallyResendDraftId(null);
    void onComposerSendStable();
  };
  const resendAfterWorkLocallyStable = useStableCallback(resendAfterWorkLocally);
  const workLocallyResendReady =
    workLocallyResendDraftId !== null &&
    workLocallyResendDraftId === draftId &&
    isLocalDraftThread &&
    !isSendBusy &&
    !isRevertingCheckpoint &&
    !threadDetailLoading &&
    clientSettingsHydrated &&
    !needsLoadBalancing &&
    !activeEnvironmentUnavailable &&
    !activePendingUserInput &&
    !feedbackUploading;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- switches the draft to local mode, then resends the waiting message once sending is idle
  useEffect(() => {
    if (
      !workLocallyResendReady ||
      sendInFlightRef.current ||
      feedbackUploadsInFlightRef.current.has(routeThreadKey)
    ) {
      return;
    }
    if (sendEnvMode !== "local") {
      setDraftThreadContext(composerDraftTarget, {
        envMode: "local",
        startFromOrigin: false,
        workspaceExplicit: true,
      });
      return;
    }
    resendAfterWorkLocallyStable();
  }, [
    composerDraftTarget,
    feedbackUploadsInFlightRef,
    resendAfterWorkLocallyStable,
    sendInFlightRef,
    routeThreadKey,
    sendEnvMode,
    setDraftThreadContext,
    workLocallyResendReady,
  ]);

  const setBotDetailsPanelOpenStable = useStableCallback((open: boolean) => {
    if (!activeThreadRef) return;
    useRightPanelStore
      .getState()
      .setThreadPanelOpen(activeThreadRef, threadPanelPresentation, open);
  });
  const closePopoverAfterBotHandoffStable = useStableCallback(() => {
    if (threadPanelPresentation !== "popover" || !activeThreadRef) return;
    useRightPanelStore.getState().setThreadPanelOpen(activeThreadRef, "popover", false);
  });
  const botPanelHostsBackgroundWork =
    detailsCardThread !== null &&
    (botPage || isActiveBot) &&
    inlineDetailsPanelOpen &&
    botDetailsVisibility.lineage &&
    backgroundWork !== null;
  const visibleWorkNow = botPanelHostsBackgroundWork && !runStopping ? null : workNow;
  const shownThreadSyncPhase = activeEnvironmentUnavailable ? null : delayedThreadSyncPhase;
  const hasThreadNow = attentionNow !== null || visibleWorkNow !== null || goalNow !== null;
  const queuedRunCount = serverProjection ? getUserQueuedThreadRuns(serverProjection).length : 0;
  // The queue control is mounted for every server thread but joins the footer only while it shows
  // something, by its own rule: an optimistic message stops counting once the server has it.
  const hasQueuedTurns =
    queuedRunCount > 0 ||
    hasUncommittedQueuedTurn(optimisticUserMessages, serverProjection?.messages);
  const threadOwesWorkStable = useStableCallback(
    () => hasQueuedTurns || backgroundWorkHoldsCompletion(pendingBackgroundTasks),
  );
  const scrollToEndSummary =
    [
      childInputNow?.waitingLabel ?? null,
      queuedRunCount === 0
        ? null
        : gt`${plural(
            { count: queuedRunCount },
            {
              one: gtPart`${{ count: queuedRunCount }} queued`,
              other: gtPart`${{ count: queuedRunCount }} queued`,
            },
          )}`,
    ]
      .filter((part) => part !== null)
      .join(" · ") || null;
  // The end of the timeline holds the thread's present and next turns: what it is doing now,
  // its lifecycle status, guest messages awaiting you, then your queued messages.
  const timelineFooter =
    !mergeBackPending &&
    pendingHandoff === null &&
    !hasThreadNow &&
    threadStatusLine === null &&
    pendingGuestMessageCount === 0 &&
    !hasQueuedTurns &&
    missingWorkspace === null ? null : (
      <>
        {pendingHandoff === null ? null : (
          <div className="chat-content-lane">
            <HandoffRow
              environmentId={environmentId}
              endpoints={pendingHandoff}
              providers={providerStatuses}
              pending
            />
          </div>
        )}
        {mergeBackPending ? (
          <div className="chat-content-lane">
            <PendingMergeBackRow />
          </div>
        ) : null}
        <ThreadNow
          key={routeThreadKey}
          attention={attentionNow}
          work={visibleWorkNow}
          goal={goalNow}
        />
        {threadStatusLine}
        {pendingGuestMessageCount > 0 && isServerThread && activeThread ? (
          <GuestPendingMessages
            threadRef={scopeThreadRef(activeThread.environmentId, activeThread.id)}
            onImageExpand={onExpandTimelineImageStable}
            onFileOpen={openFileAttachmentStable}
          />
        ) : null}
        {hasQueuedTurns ? queuedRunsControl : null}
        {missingWorkspace !== null && activeThreadRef !== null ? (
          <MissingWorkspaceWarning
            thread={activeThreadRef}
            {...missingWorkspace}
            checking={workspaceRecovery.isPending}
            onCheck={workspaceRecovery.refresh}
          />
        ) : null}
      </>
    );

  const pendingSidebarFileDrops = useSidebarPendingFileDropStore((state) => state.pending);
  const consumePendingFileDrop = useSidebarPendingFileDropStore(
    (state) => state.consumePendingFileDrop,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands pending sidebar file drops to the composer's imperative API once it mounts
  useEffect(() => {
    if (pendingSidebarFileDrops.length === 0) return;
    if (
      !pendingSidebarFileDrops.some((drop) =>
        isSameFileDropTarget(composerDraftTarget, drop.target),
      )
    ) {
      return;
    }
    if (!activeThread) return;
    if (!composerRef.current) {
      const raf = window.requestAnimationFrame(() => {
        if (!composerRef.current) return;
        const files = consumePendingFileDrop(composerDraftTarget);
        if (files !== null) composerRef.current?.addDroppedFiles(files);
      });
      return () => window.cancelAnimationFrame(raf);
    }
    const files = consumePendingFileDrop(composerDraftTarget);
    if (files !== null) composerRef.current.addDroppedFiles(files);
  }, [
    activeThread,
    composerDraftTarget,
    composerRef,
    consumePendingFileDrop,
    pendingSidebarFileDrops,
  ]);

  const addDroppedFilesToComposer = useStableCallback(
    (files: Parameters<ChatComposerHandle["addDroppedFiles"]>[0]) =>
      composerRef.current?.addDroppedFiles(files),
  );
  const addDroppedFoldersToComposer = useStableCallback(
    (folders: Parameters<ChatComposerHandle["addDroppedFolders"]>[0]) =>
      composerRef.current?.addDroppedFolders(folders),
  );
  // Above the early return, where React Compiler can cache it for the side chat pane.
  const sideChatParentPanel = {
    hostRef: scopeThreadRef(environmentId, threadId),
    openToolDiff: onOpenToolDiffStable,
    runShellCommand: runShellCommandStable,
  };

  if (!activeThread) {
    return embedded ? null : <NoActiveThreadState />;
  }

  const rightPanelContent = activeThreadRef ? (
    <ThreadRightPanelSurfaceContent
      surface={renderedRightPanelSurface}
      activeSurfaceId={activeRightPanelSurface?.id ?? null}
      threadRef={activeThreadRef}
      serverThreadRef={routeKind === "server" ? routeThreadRef : null}
      environmentId={activeThread.environmentId}
      visible={rightPanelOpen}
      composerDraftTarget={composerDraftTarget}
      keybindings={keybindings}
      previewScripts={activeProject ? activeProjectScripts : undefined}
      workspace={threadWorkspace}
      filesHead={filesHead}
      getShortcutContext={getShortcutContextStable}
      onSendAnnotation={sendPreviewAnnotationStable}
      onCloseSurface={closeRightPanelSurface}
      sideChatParentPanel={sideChatParentPanel}
      onBackToSubagents={subagentsSurfaceAvailable ? addSubagentsSurfaceStable : undefined}
      onSwapWithMainView={isServerThread ? swapSurfaceWithMainView : undefined}
      onOpenInMainView={openSurfaceInMainView}
      terminal={{
        launchContext: activeTerminalLaunchContext ?? null,
        keybindings,
        onAddTerminalContext: addTerminalContextToDraftStable,
        onSplitTerminal: splitPanelTerminalStable,
        onSplitTerminalVertical: splitPanelTerminalVerticalStable,
        onNewTerminal: addTerminalSurfaceStable,
        onActiveTerminalChange: activatePanelTerminalStable,
        onCloseTerminal: closePanelTerminalStable,
        onMoveToDrawer: canDockTerminal ? movePanelTerminalToDrawerStable : undefined,
        splitShortcutLabel: splitTerminalShortcutLabel ?? undefined,
        splitVerticalShortcutLabel: splitTerminalVerticalShortcutLabel ?? undefined,
        newShortcutLabel: newTerminalShortcutLabel ?? undefined,
        closeShortcutLabel: closeTerminalShortcutLabel ?? undefined,
      }}
      pullRequest={{
        capabilityKnown: pullRequestsCapabilityKnown,
        supported: supportsPullRequests,
        projectId: activeThread.projectId,
        pullRequests: visiblePullRequests,
        linkedPullRequest: linkedThreadPullRequest,
        branchPullRequest: activeThreadShell?.branchPullRequest ?? activeThread.branchPullRequest,
        onBack:
          pullRequestsSurfaceAvailable && visiblePullRequestCount > 1
            ? addPullRequestsSurfaceStable
            : undefined,
      }}
      issuesSupported={serverConfig?.environment.capabilities.issues === true}
      files={{
        projectId: activeProject?.id,
        projectName: activeProject?.title ?? null,
        workspaceRoot: activeWorkspaceRoot,
        availableEditors,
        pendingSurfaceIds: pendingFileSurfaceIds,
        onOpenFile: openFileSurfaceStable,
        onAttachFile: canAttachPreviewFile ? onAttachPreviewFile : undefined,
        onPendingChange: handleFilePendingChangeStable,
      }}
    />
  ) : null;
  const panelToggleControlProps = {
    shortcuts: [
      {
        id: "browser",
        label: gt`Browser`,
        icon: <Globe2 className="size-4" />,
        shortcut: "B",
        available: canOperatePreview && browserAvailable,
        active: activeRightPanelSurface?.kind === "preview",
        onClick: () => {
          void createBrowserSurface();
        },
      },
      {
        id: "terminal",
        label: gt`Terminal`,
        icon: <TerminalSquare className="size-4" />,
        shortcut: "T",
        available: activeProject !== null && canOperateTerminal,
        active: activeRightPanelSurface?.kind === "terminal" || terminalUiState.terminalOpen,
        onClick: addTerminalSurfaceStable,
      },
      {
        id: "files",
        label: gt`Files`,
        icon: <Files className="size-4" />,
        shortcut: "F",
        available: activeProject !== null,
        active:
          activeRightPanelSurface?.kind === "files" || activeRightPanelSurface?.kind === "file",
        onClick: addFilesSurfaceStable,
      },
      {
        id: "diff",
        label: gt`Diff`,
        icon: <FileDiff className="size-4" />,
        shortcut: "D",
        available: diffAvailable,
        active: activeRightPanelSurface?.kind === "diff",
        onClick: addDiffSurfaceStable,
      },
      {
        id: "pull-request",
        label: gt`Pull request`,
        icon: <PullRequestGlyph.pullRequest className="size-4" />,
        shortcut: "P",
        available: pullRequestSurfaceAvailable,
        active: activeRightPanelSurface?.kind === "pull-request",
        onClick: addPullRequestSurfaceStable,
      },
      {
        id: "linked-items",
        label: gt`Linked items`,
        icon: <Link className="size-4" />,
        shortcut: "L",
        available: linkedItemsSurfaceAvailable,
        active: activeRightPanelSurface?.kind === "pull-requests",
        onClick: addPullRequestsSurfaceStable,
      },
      {
        id: "device",
        label: gt`Device`,
        icon: <Smartphone className="size-4" />,
        shortcut: "M",
        available: activeProject !== null && activeThreadRef !== null,
        active: activeRightPanelSurface?.kind === "device",
        onClick: addDeviceSurfaceStable,
      },
      ...(isServerThread
        ? [
            {
              id: "subagents" as const,
              label: gt`Subagents`,
              icon: <Bot className="size-4" />,
              shortcut: "A",
              available: subagentsSurfaceAvailable,
              active: activeRightPanelSurface?.kind === "subagents",
              onClick: addSubagentsSurfaceStable,
            },
          ]
        : []),
      ...(sideChatsOffered
        ? [
            {
              id: "side-chat" as const,
              label: gt`Side chat`,
              icon: <MessagesSquare className="size-4" />,
              shortcut: "S",
              available: sideChat.available && !sideChatDisabledReason,
              active: activeRightPanelSurface?.kind === "thread",
              onClick: openSideChatStable,
            },
          ]
        : []),
    ],
    showTerminalControl: false,
    terminalAvailable: activeProject !== null,
    terminalOpen: terminalUiState.terminalOpen,
    terminalShortcutLabel: shortcutLabelForCommand(keybindings, "terminal.toggle"),
    threadPanelOpen,
    threadPanelPresentation,
    threadPanelPopoverHandle,
    threadPanelShortcutLabel: shortcutLabelForCommand(keybindings, "threadPanel.toggle"),
    rightPanelAvailable: activeProject !== null || botPage,
    rightPanelOpen,
    rightPanelShortcutLabel: shortcutLabelForCommand(keybindings, "rightPanel.toggle"),
    onToggleTerminal: toggleTerminalVisibilityStable,
    onToggleThreadPanel: toggleThreadPanelStable,
    onToggleRightPanel: toggleRightPanelStable,
  } satisfies PanelLayoutControlsProps;
  // Pinned panel shortcuts float in the right-edge capsule on wide chat columns; the header keeps
  // thread details, split toggle, and a narrow-width overflow menu fallback.
  const chatHeaderPanelControls = (
    <PanelLayoutControls {...panelToggleControlProps} showTerminalControl={false} />
  );
  const panelToggleControls = (
    <PanelLayoutControls
      {...panelToggleControlProps}
      shortcuts={undefined}
      showThreadPanelControl={false}
      showTerminalControl={false}
    />
  );
  const panelLayoutControls = rightPanelOpen ? (
    <WorkspaceTitlebarControls
      showMaximizeControl={!shouldUsePlanSidebarSheet}
      rightPanelOpen={rightPanelOpen}
      animationsActive={panelAnimationsActive}
      maximized={rightPanelMaximized}
      onToggleMaximized={toggleRightPanelMaximizedStable}
    >
      {rightPanelMaximized ? panelToggleControls : null}
    </WorkspaceTitlebarControls>
  ) : null;
  const showBotHeaderPanelControls = botMissionDetails !== undefined || !hideLegacyBotChrome;
  // The Bot page keeps only the thread-details and split-panel toggles in the header.
  const botHeaderPanelControls = (
    <PanelLayoutControls
      {...panelToggleControlProps}
      shortcuts={undefined}
      showThreadPanelControl={showBotHeaderPanelControls}
      showTerminalControl={false}
      showRightPanelControl
      rightPanelAvailable
    />
  );
  const botDetailsPanelControls: BotDetailsPanelControls = {
    open: threadPanelOpen,
    presentation: threadPanelPresentation,
    setOpen: setBotDetailsPanelOpenStable,
  };
  const workspaceFileDropHandlers = makeWorkspaceFileDropHandlers({
    setDragActive: setIsWorkspaceFileDragActive,
    addFiles: addDroppedFilesToComposer,
    addFolders: addDroppedFoldersToComposer,
  });

  // The details fragment's compiler cache depends on these values instead of the whole thread.
  const {
    environmentId: detailsEnvironmentId,
    id: detailsThreadId,
    projectId: detailsProjectId,
    worktreePath: detailsWorktreePath,
  } = activeThread;
  const detailsTaskList = embedded ? null : findLatestTaskList(serverProjection);

  const content = (
    <div
      ref={setWorkspaceLayoutElement}
      className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background"
    >
      {embedded ? null : (
        <DeviceSetupDialogHost threadKey={activeThreadKey} threadRef={activeThreadRef} />
      )}
      {!rightPanelControlsInPanel && !embedded ? panelLayoutControls : null}
      <div
        className={cn(
          "@container/chat-column flex min-h-0 min-w-0 flex-col overflow-x-hidden",
          rightPanelMaximized ? "w-0 flex-none" : "flex-1",
        )}
        data-chat-column-maximized-away={rightPanelMaximized ? "true" : "false"}
        data-chat-column
        style={
          {
            "--chat-header-height": embedded ? "0px" : "var(--workspace-topbar-height)",
          } as CSSProperties
        }
        inert={rightPanelMaximized}
        onMouseUp={preventMiddleClickPasteOutsideEditable}
      >
        <div ref={threadPanelPopoverAnchorRef} className="shrink-0">
          {embedded ? null : (
            <header
              data-chat-header
              className={cn(
                "@container/chat-header relative bg-background [[data-panel-animations=true]_&]:motion-safe:transition-[padding-left] [[data-panel-animations=true]_&]:motion-safe:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:motion-safe:ease-out",
                isElectron
                  ? cn(
                      "drag-region flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center gap-2 pl-3 pr-3 sm:pl-5",
                      reserveTitleBarControlInset &&
                        headerReservesTitlebarControls &&
                        "wco:pr-(--workspace-native-controls-inset)",
                    )
                  : "flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center gap-2 pl-(--workspace-gutter-start) pr-3",
                COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
              )}
            >
              {botPage ? (
                <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-2 overflow-hidden">
                    <BotPetIcon
                      environmentId={environmentId}
                      visualState={botPetVisualState}
                      status={
                        activePendingApproval !== null ||
                        activePendingUserInput !== null ||
                        activeThreadShell?.hasPendingUserInput === true
                          ? "attention"
                          : isWorking
                            ? "working"
                            : "idle"
                      }
                    />
                    <h2 className="sr-only min-w-0 truncate text-sm font-semibold text-foreground @[480px]/chat-header:not-sr-only">
                      {botDisplayName}
                    </h2>
                    {typeof botHeaderAddon === "function"
                      ? botHeaderAddon(botDetailsPanelControls)
                      : botHeaderAddon}
                  </div>
                  <div className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
                    {typeof botHeaderTrailing === "function"
                      ? botHeaderTrailing(botDetailsPanelControls)
                      : botHeaderTrailing}
                    {settings.threadPopoutWindowsEnabled && threadPopoutsSupported ? (
                      <SharedTooltipTrigger
                        render={<span className="flex shrink-0" />}
                        label={t("Pop out into window")}
                        side="bottom"
                      >
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="shrink-0 [-webkit-app-region:no-drag]"
                          aria-label={t("Pop out into window")}
                          onClick={() => {
                            popOutThread(routeThreadRef, m);
                          }}
                        >
                          <PictureInPicture2Icon className="size-4" aria-hidden strokeWidth={1.5} />
                        </Button>
                      </SharedTooltipTrigger>
                    ) : null}
                    {showBotHeaderPanelControls ? botHeaderPanelControls : null}
                  </div>
                </div>
              ) : (
                <>
                  <ChatHeader
                    activeThreadEnvironmentId={activeThread.environmentId}
                    activeThreadId={activeThread.id}
                    isServerThread={isServerThread}
                    activeThreadTitle={activeThread.title}
                    activeThreadAgentName={activeThreadShell?.agent?.name ?? null}
                    activeThreadLinkOrigin={
                      activeThreadShell?.linkOrigin == null
                        ? null
                        : (delegatedFromEnvironment?.label ?? activeThreadShell.linkOrigin.label)
                    }
                    activeProject={isActiveBot ? null : (activeProject ?? null)}
                    activeProjectNameOverride={
                      isAdhocGroupDraft
                        ? (draftThread?.groupTitle ??
                          deriveAdhocGroupTitle(
                            draftThread?.selectedProjectIds,
                            (id) =>
                              readProjects().find(
                                (project) =>
                                  project.environmentId === activeThread.environmentId &&
                                  project.id === id,
                              )?.title,
                          ) ??
                          undefined)
                        : undefined
                    }
                    parentThreadLink={headerParentThreadLink}
                    onOpenThread={onOpenRelatedThreadStable}
                    originThreadEnvironmentId={activeThread.environmentId}
                    originThreadId={headerParentThreadLink?.threadId}
                    // A pop-out is pinned to its thread, so its project is a label there.
                    {...(poppedOut
                      ? {}
                      : { onNewThreadInProject: handleNewThreadInActiveProjectStable })}
                    {...(activeDraftLogicalProjectKey
                      ? { onOpenProjectSettings: handleOpenDraftProjectSettingsStable }
                      : {})}
                    {...(threadFindEnabled ? { onFindInThread: openThreadFindStable } : {})}
                  />
                  {!poppedOut ? <BotTopbarCapsule environmentId={environmentId} /> : null}
                  {chatHeaderPanelControls}
                </>
              )}
            </header>
          )}
          {botSubHeader === null || botSubHeader === undefined ? null : botSubHeader}
        </div>

        <div className="relative flex min-h-0 min-w-0 flex-1">
          <ThreadFindCanvas
            findOptions={{
              skills: timelineSkills,
              progressive: serverConfig?.threadFindProgressive === true,
              serverSkills: serverConfig?.threadFindServerSkills === true,
              providerInstanceId: activeProviderInstanceId,
              thread: activeThreadRef,
              enabled: threadFindEnabled,
            }}
            store={chatCanvasStore}
            rightPanelOpen={rightPanelOpen}
            threadRef={detailsCardThread}
            preview={canvasPreview}
            detailsCardTopInset={isThreadFindActive ? THREAD_FIND_BAR_RESERVED_HEIGHT : 0}
            composerOverlayElement={isDraftHeroState ? null : composerOverlayElement}
            data-chat-workspace-drop-target="true"
            onDragEnter={workspaceFileDropHandlers.onDragEnter}
            onDragOver={workspaceFileDropHandlers.onDragOver}
            onDragLeave={workspaceFileDropHandlers.onDragLeave}
            onDrop={workspaceFileDropHandlers.onDrop}
          >
            <ThreadFind onClose={focusComposerStable} />
            {!embedded && !botPage ? (
              <PanelShortcutsFloatingDock
                shortcuts={panelToggleControlProps.shortcuts}
                inlineDetailsPanelOpen={inlineDetailsPanelOpen}
                detailsPopoverOpen={threadPanelPresentation === "popover" && threadPanelOpen}
              />
            ) : null}
            {!embedded && !botPage && !poppedOut ? (
              <BotCornerPet
                environmentId={environmentId}
                narrowBottomOffset={composerReservedHeight + 12}
              />
            ) : null}
            {isWorkspaceFileDragActive ? <WorkspaceFileDropOverlay /> : null}
            <ChatBannerLane
              environmentId={activeThread.environmentId}
              providerStatus={visibleProviderStatus}
              providerStatusDismissalKey={providerStatusDismissalKey}
              onOpenProviderSetup={openProviderSetupStable}
              threadId={activeThread.id}
              threadError={
                workspaceError && threadErrorIsServerRuntimeError ? null : timelineThreadError
              }
              threadErrorClass={
                threadErrorIsServerRuntimeError ? (serverRuntime?.lastErrorClass ?? null) : null
              }
              threadErrorCode={
                threadErrorIsServerRuntimeError ? (serverRuntime?.lastErrorCode ?? null) : null
              }
              threadErrorBannerKey={threadErrorBannerKey}
              setThreadError={setThreadError}
              setThreadErrorBannerDismissTick={setThreadErrorBannerDismissTick}
            />
            <div
              {...conversationArea}
              className="relative flex min-h-0 flex-1 flex-col bg-background"
            >
              <ThreadWorkspaceMutationIdProvider workspace={threadWorkspace}>
                <BookmarkHostView
                  environmentId={environmentId}
                  threadId={threadId}
                  quote={async (citation, signal) =>
                    !signal.aborted &&
                    canOperateThread &&
                    composerRef.current?.insertBookmarkedPassage?.(citation) === true
                  }
                >
                  <ThreadTimeline
                    turnNavigationRef={turnNavigationRef}
                    pendingApprovals={pendingApprovals}
                    heldApprovalRequestIds={heldApprovalRequestIds}
                    respondingRequestIds={respondingRequestIds}
                    onRespondToApproval={onRespondToApprovalStable}
                    canOperateThread={canOperateThread}
                    runRetry={
                      canResume && resumableRunId !== null
                        ? {
                            runId: resumableRunId,
                            pending:
                              isResuming ||
                              isSendBusy ||
                              isRevertingCheckpoint ||
                              threadDetailLoading ||
                              activeEnvironmentUnavailable,
                            onRetry: onComposerResumeStable,
                          }
                        : null
                    }
                    threadDetailRef={routeThreadDetailRef}
                    entriesInput={timelineEntriesInput}
                    draftEntries={isServerThread ? null : draftTimelineEntries}
                    activeThreadKey={activeThreadKey}
                    syncing={threadSyncPhase !== null}
                    detailLoading={threadDetailLoading}
                    citationRequest={citationRequest}
                    citationHistory={citationHistory}
                    onCiteAssistantText={citeAssistantTextStable}
                    getShortcutContext={getShortcutContextStable}
                    {...(sideChat.available && sideChatDisabledReason === null
                      ? { onAskAssistantTextInSideChat: askInSideChatStable }
                      : {})}
                    onReplyToResponse={replyToResponseStable}
                    {...(activeProject && canRunShellCommandInHost
                      ? { onRunShellCommand: parentPanel?.runShellCommand ?? runShellCommandStable }
                      : {})}
                    isWorking={isWorking}
                    runlessWorkActive={runlessWorkStartedAt !== null}
                    runlessOutputTokensPerSecond={
                      providerSubagentStatus?.runningOutputTokensPerSecond
                    }
                    runlessGenerationTokensPerSecond={
                      providerSubagentStatus?.runningGenerationTokensPerSecond
                    }
                    runlessUpstreamQuietSince={providerSubagentStatus?.upstreamQuietSince}
                    isCompacting={isCompacting}
                    awaitingUser={
                      activePendingApproval !== null
                        ? "approval"
                        : activePendingUserInput !== null ||
                            // A secret request has no runtime request; the shell carries it.
                            activeThreadShell?.hasPendingUserInput === true
                          ? "input"
                          : null
                    }
                    awaitingRequestId={
                      activePendingApproval?.requestId ?? activePendingUserInput?.requestId ?? null
                    }
                    activeTurnStartedAt={activeWorkStartedAt}
                    providerStartingLabel={
                      providerStartingRun?.providerStartingLabelMsg
                        ? messages(providerStartingRun.providerStartingLabelMsg)
                        : null
                    }
                    providerStarting={
                      providerStartingRun?.providerStartingLabelMsg
                        ? (providerStartingRun.providerStarting ?? null)
                        : null
                    }
                    worktreeSetup={worktreeSetup}
                    onCancelWorktreeSetup={onCancelWorktreeSetupStable}
                    retryableWorkspacePreparationRunIds={retryableWorkspacePreparationRunIds}
                    {...(canOperateThread
                      ? { onRetryWorkspacePreparation: onRetryWorkspacePreparationStable }
                      : {})}
                    {...(draftId
                      ? { onWorktreeSetupWorkLocally: onWorktreeSetupWorkLocallyStable }
                      : {})}
                    {...(onOpenWorktreeSetupTerminal ? { onOpenWorktreeSetupTerminal } : {})}
                    isPreparingWorktree={isPreparingWorktree}
                    footer={timelineFooter}
                    footerStatus={
                      shownThreadSyncPhase === null ? null : (
                        <ThreadSyncStatus
                          phase={shownThreadSyncPhase}
                          loadError={threadLoadError}
                        />
                      )
                    }
                    listRef={legendListRef}
                    runs={serverProjection?.runs ?? []}
                    latestRun={activeActivityRun}
                    announcedRun={announcedRun(activeActivityRun, serverProjection?.runs ?? [])}
                    detailBehindShell={isDetailBehindShell(
                      activeLatestRun,
                      activeThreadShell?.latestRun ?? null,
                    )}
                    runningRunId={activeRunningTurnId}
                    turnDiffSummaries={turnDiffSummaries}
                    activeThreadEnvironmentId={
                      displayedThreadRef?.environmentId ?? activeThread.environmentId
                    }
                    routeThreadKey={displayedTimelineKey}
                    displayThreadKey={displayedTimelineKey}
                    announceTurnStatus={!isProviderSubagent}
                    onOpenToolDiff={parentPanel?.openToolDiff ?? onOpenToolDiffStable}
                    // Side chat runs keep no checkpoints to diff; only regular forks of side chats stay allowed.
                    {...(embedded && sideThreadKind !== "side-chat"
                      ? {}
                      : {
                          ...(canOperateThread ? { onForkFromRun: onForkFromRunStable } : {}),
                          forkDestinationMenu:
                            !embedded &&
                            canOperateThread &&
                            serverConfig?.environment.capabilities.worktreeForkCarryChanges ===
                              true &&
                            activeThread.projectId !== null &&
                            !activeProjectIsScratch &&
                            canOfferWorktreeForkDestination({
                              isGitRepo,
                              hasBoundWorkspaceRepositories,
                              hasWorktreePath: activeThread.worktreePath !== null,
                              tracksGitRepositories:
                                worktreeRepositoryChoices.tracksGitRepositories,
                            })
                              ? {
                                  inWorktree:
                                    activeThread.worktreePath !== null ||
                                    activeThread.workspace?.mode === "isolated",
                                }
                              : null,
                        })}
                    onOpenThread={onOpenRelatedThreadStable}
                    subagentRequests={subagentRequests}
                    parentThreadLink={parentThreadLink}
                    delegatedContextLink={delegatedContextLink}
                    workflowOpening={workflowOpening}
                    supportsConversationRollback={supportsConversationRollback}
                    threadStartCheckpointAvailable={threadStartCheckpointAvailable}
                    availableRevertTurnCounts={availableRevertTurnCounts}
                    onRevertToTurnCount={onRevertTimelineTurnStable}
                    onUseArtifactTemplate={insertArtifactTemplateStable}
                    onSendAppMessage={sendAppMessageStable}
                    isRevertingCheckpoint={isRevertingCheckpoint}
                    rewindingFromMessageId={rewindingTarget?.messageId ?? null}
                    onImageExpand={onExpandTimelineImageStable}
                    onFileOpen={openFileAttachmentStable}
                    onFileDownload={downloadFileAttachmentStable}
                    markdownCwd={gitCwd ?? undefined}
                    resolvedTheme={resolvedTheme}
                    timestampFormat={timestampFormat}
                    workspaceRoot={activeWorkspaceRoot}
                    workspaceDisplayLabel={
                      activeProject && isMultiRootProject(activeProject)
                        ? activeProject.title
                        : null
                    }
                    skills={timelineSkills}
                    anchorMessageId={timelineAnchorMessageId}
                    onAnchorReady={onTimelineAnchorReadyStable}
                    onAnchorSizeChanged={onTimelineAnchorSizeChangedStable}
                    contentInsetEndAdjustment={composerTimelineInset}
                    liveFollowEnabled={timelineLiveFollowEnabled}
                    onIsAtEndChange={onIsAtEndChangeStable}
                    onViewportAttach={attachTimelineViewport}
                    onFooterGrow={onTimelineFooterGrowStable}
                    hideEmptyPlaceholder={isDraftHeroState || threadDetailLoading}
                    emptyState={
                      botPage ? (
                        <BotEmptyWelcome
                          environmentId={environmentId}
                          botName={botDisplayName}
                          visualState={botPetVisualState}
                          activeTaskCount={botActiveTaskCount}
                          onSelectPrompt={selectBotEmptyPromptStable}
                        />
                      ) : null
                    }
                    emptyPlaceholderInset={composerReservedHeight}
                    topFadeEnabled={!hasTimelineTopBanner}
                    {...(threadHistoryControls === undefined
                      ? {}
                      : { historyControls: threadHistoryControls })}
                  />
                </BookmarkHostView>
              </ThreadWorkspaceMutationIdProvider>

              {showScrollToBottom && !isThreadFindActive && (
                <ScrollToEndButton
                  bottom={scrollToEndClearance + 4}
                  summary={scrollToEndSummary}
                  onScrollToEnd={() => scrollToEnd(true)}
                />
              )}
            </div>

            <div
              {...workspaceAreaProps("composer", 2, isProviderSubagent ? "Subagent" : undefined)}
              ref={(overlay: HTMLDivElement | null) => {
                setComposerOverlayElement(overlay);
                attachFollowComposerOverlay(overlay);
              }}
              data-chat-composer-overlay="true"
              className={
                isDraftHeroState
                  ? "pointer-events-none absolute inset-0 z-20 flex flex-col before:basis-[max(0px,calc(50%-5rem))] *:shrink-0 [@media(max-height:34rem)]:before:basis-[max(0px,calc(100%-12rem))]"
                  : "pointer-events-none absolute inset-x-0 bottom-0 z-20 pt-1.5 sm:pt-2"
              }
            >
              <div ref={draftHeroTransitionGroupRef} className="chat-composer-lane w-full">
                <div
                  data-chat-composer-stack="true"
                  className="group/composer-stack pointer-events-auto relative z-10 mx-auto w-full max-w-(--chat-content-max-width)"
                >
                  {isDraftHeroState ? (
                    <div className="absolute inset-x-0 bottom-full">
                      <div
                        // The dictation level pill and perched Bot pet float in the same spot, so the headline steps up for them.
                        className={cn(
                          "[--draft-hero-pb:1rem] [--draft-hero-pet-pb:0px]",
                          "group-has-data-[composer-shoulder-tab]/composer-stack:[--draft-hero-pb:0px]",
                          "group-has-data-[bot-composer-pet]/composer-stack:[--draft-hero-pet-pb:2rem]",
                          "group-has-data-[chat-composer-dictation-pill]/composer-stack:[--draft-hero-dictation-pb:3.5rem]",
                          "[--draft-hero-effective-pb:var(--draft-hero-dictation-pb,calc(var(--draft-hero-pb)+var(--draft-hero-pet-pb)))]",
                          "pb-(--draft-hero-effective-pb)",
                        )}
                        style={
                          forceExpandedMobileComposer
                            ? { viewTransitionName: MOBILE_DRAFT_HEADLINE_VIEW_TRANSITION_NAME }
                            : undefined
                        }
                      >
                        <DraftHeroHeadline
                          draftId={draftId}
                          activeProjectRef={activeProjectRef}
                          activeProjectTitle={activeProject?.title ?? null}
                        />
                      </div>
                    </div>
                  ) : null}
                  <div
                    ref={draftHeroComposerAnchorRef}
                    className={cn(
                      "relative z-10",
                      // Only while the transition runs: the name stops the glass inside from blurring.
                      forceExpandedMobileComposer &&
                        "in-data-[mobile-composer-route-transition=true]:[view-transition-name:t3-mobile-composer]",
                    )}
                  >
                    <ChildThreadApprovals
                      threadRef={activeThreadRef}
                      onOpenThread={onOpenRelatedThreadStable}
                    />
                    <div className="relative">
                      <ComposerSurface.Shell contextRow={showComposerContextStrip}>
                        <ComposerSurface.Host
                          inert={queuedRunEdit.isSaving}
                          aria-busy={queuedRunEdit.isSaving}
                        >
                          <div className="relative z-10">
                            {isProviderSubagent ? (
                              <ProviderSubagentBar
                                provider={selectedProviderEntry ?? null}
                                showInstanceBadge={
                                  selectedProviderEntry !== undefined &&
                                  shouldShowInstanceBadge(
                                    selectedProviderEntry,
                                    providerInstanceEntries,
                                  )
                                }
                                modelLabel={providerSubagentModelLabel}
                                effortLabel={providerSubagentEffortLabel}
                                environmentId={environmentId}
                                status={providerSubagentStatus}
                                onOpenParent={parentThreadLink?.open ?? null}
                                actions={
                                  selectedProviderEntry?.driverKind === "antigravity" ? (
                                    <NativeChildWorkDialog
                                      environmentId={environmentId}
                                      threadId={threadId}
                                    />
                                  ) : null
                                }
                              />
                            ) : null}
                            {isArchived && !isProviderSubagent ? (
                              <ReadOnlyComposerBar
                                actions={
                                  canOperateThread ? (
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      disabled={unarchivePending}
                                      onClick={() => void handleUnarchiveThread()}
                                    >
                                      {gt`Unarchive`}
                                    </Button>
                                  ) : null
                                }
                              >
                                <ReadOnlyComposerLead>
                                  <span className="text-muted-foreground">{t("Archived")}</span>
                                </ReadOnlyComposerLead>
                              </ReadOnlyComposerBar>
                            ) : null}
                            {composerMounted && unboundModelMessage ? (
                              <p role="alert" className="px-3 py-2 text-sm text-destructive">
                                {unboundModelMessage}
                              </p>
                            ) : null}
                            {composerMounted && isServerThread ? (
                              <TaskBudgetControl
                                environmentId={detailsEnvironmentId}
                                threadId={detailsThreadId}
                                notice
                              />
                            ) : null}
                            {composerMounted ? runtimeDebug.controls : null}
                            {!composerMounted ? null : (
                              <ChatComposer
                                onPromptEdit={prepareWorktreeOnEdit}
                                canOperateThread={canOperateThread}
                                reportedModelSelection={reportedModelSelection}
                                multipleModelSelections={multipleModelSelections}
                                supportsMultipleModels={
                                  serverConfig?.environment.capabilities
                                    .requiredWorktreeBootstrap === true
                                }
                                onMultipleModelSelectionsChange={setMultipleModelSelectionsStable}
                                composerRef={composerRef}
                                composerDraftTarget={composerDraftTarget}
                                environmentId={environmentId}
                                attachmentUploadsCapabilityKnown={attachmentUploadsCapabilityKnown}
                                supportsAttachmentUploads={supportsAttachmentUploads}
                                supportsQuestionAttachments={supportsQuestionAttachments}
                                maxFileAttachmentBytes={maxFileAttachmentBytes}
                                indirectUploadRoute={indirectRoute}
                                routeKind={routeKind}
                                routeThreadRef={routeThreadRef}
                                draftId={draftId}
                                hideBotBadge={
                                  embedded ||
                                  botPage ||
                                  poppedOut ||
                                  isActiveBot ||
                                  (activeThread !== undefined &&
                                    botLaneTargetThreadId(activeThread.id) !== null)
                                }
                                activeThreadId={activeThreadId}
                                activeThread={activeThread}
                                activeThreadShell={activeThreadShell}
                                inheritedParentTagIds={serverProjection?.thread.inheritedTagIds}
                                threadSyncPhase={
                                  activeEnvironmentUnavailable ? null : threadSyncPhase
                                }
                                activeThreadRuns={serverProjection?.runs ?? EMPTY_RUNS}
                                readPromptHistory={readPromptHistoryStable}
                                forceExpandedOnMobile={
                                  forceExpandedMobileComposer && isDraftHeroState
                                }
                                projectSelectionRequired={
                                  isLocalDraftThread && activeProject === null
                                }
                                phase={phase}
                                canSteer={canSteer}
                                canInterrupt={canInterruptRunningThread}
                                isSendBusy={
                                  (isSendBusy && !sendQueuesBehindSetup) ||
                                  (setupQueueSendThreadKey !== null &&
                                    setupQueueSendThreadKey === activeThreadKey) ||
                                  queuedRunEdit.isSaving ||
                                  isResuming
                                }
                                canResume={canResume && missingWorkspace === null}
                                isRevertingCheckpoint={isRevertingCheckpoint}
                                sendDisabledReason={
                                  !canOperateThread
                                    ? gt`This connection cannot change threads.`
                                    : ((queuedRunEdit.detached && pendingUserInputs.length === 0
                                        ? messages(detachedQueuedEditMessage)
                                        : null) ??
                                      (missingWorkspace && !queuedRunEdit.isEditing
                                        ? gt`Workspace folder missing`
                                        : null) ??
                                      threadHandoffSendBlockReason(activeThreadShell, messages) ??
                                      (isEnvironmentChanging
                                        ? gt`Preparing machine`
                                        : isRevertingCheckpoint
                                          ? gt`Rewinding conversation`
                                          : feedbackUploading
                                            ? gt`Sending feedback`
                                            : threadLoadError !== null
                                              ? gt`Could not load conversation`
                                              : threadDetailLoading
                                                ? gt`Messages loading`
                                                : worktreeSetupBlocksSend
                                                  ? gt`Preparing worktree`
                                                  : (unboundModelMessage ??
                                                    projectCloneSendBlockReason)))
                                }
                                isPreparingWorktree={isPreparingWorktree && !sendQueuesBehindSetup}
                                scrollToEndShown={showScrollToBottom && !isThreadFindActive}
                                bannerItems={
                                  isDraftHeroState || composerBannerItems.length === 0
                                    ? EMPTY_COMPOSER_BANNER_ITEMS
                                    : composerBannerItems
                                }
                                resumeCompactionTokens={resumeCompactionTokens}
                                keepFullHistory={keepFullHistory}
                                onToggleKeepFullHistory={toggleKeepFullHistoryStable}
                                sideChatAvailable={sideChat.available}
                                sideChatDisabledReason={sideChatDisabledReason}
                                onForkLatest={onForkLatest}
                                onFreshSession={
                                  freshSessionCommandAvailable ? armFreshSessionStable : undefined
                                }
                                onUsageLimitsCommand={
                                  usageLimitsOffered &&
                                  usageLimitsKey !== null &&
                                  !composerHasNonPromptContent
                                    ? openUsageLimits
                                    : undefined
                                }
                                environmentUnavailable={activeEnvironmentUnavailableState}
                                activePendingApproval={activePendingApproval}
                                pendingApprovals={pendingApprovals}
                                onHeldRequestIdsChange={onHeldRequestIdsChange}
                                pendingUserInputs={pendingUserInputs}
                                activePendingIsResponding={activePendingIsResponding}
                                respondingRequestIds={respondingRequestIds}
                                runtimeMode={runtimeMode}
                                readOnlySideChat={isReadOnlySideChat}
                                defaultRuntimeMode={defaultRuntimeMode}
                                lockedProvider={modelPickerLockedProvider}
                                providerStatuses={providerStatuses as ServerProvider[]}
                                providerCatalogKnown={serverConfig !== null}
                                activeProjectDefaultModelSelection={
                                  activeProjectDefaultModelSelection
                                }
                                activeThreadModelSelection={composerThreadModelSelection}
                                followsVirtualModel={followsVirtualModel}
                                activeProjectId={activeProject?.id ?? null}
                                projectName={activeProject?.title}
                                contextWindowEntries={serverCompactionRows}
                                contextWindowLiveUsage={activeThreadLiveTokenUsage}
                                contextWindowProviderThread={activeProviderThread}
                                compactThreadUnavailable={compactThreadUnavailable}
                                compactDisabled={compactDisabled}
                                compactDisabledReason={compactDisabledReason}
                                resolvedTheme={resolvedTheme}
                                settings={settings}
                                keybindings={keybindings}
                                getShortcutContext={getShortcutContextStable}
                                terminalOpen={Boolean(terminalUiState.terminalOpen)}
                                gitCwd={gitCwd}
                                pullRequestProjectId={
                                  supportsPullRequests ? (activeProject?.id ?? null) : null
                                }
                                pullRequestRepository={
                                  supportsPullRequests ? activeProjectRepository : null
                                }
                                threadPullRequests={
                                  (activeThreadShell ?? activeThread)?.pullRequests
                                }
                                onComposerOverlayHeightChange={publishComposerOverlayHeightStable}
                                permissionsShownInStrip={showComposerContextTrailing}
                                promptRef={promptRef}
                                composerImagesRef={composerImagesRef}
                                composerFilesRef={composerFilesRef}
                                composerTerminalContextsRef={composerTerminalContextsRef}
                                onPageScrollKeyDown={onComposerPageScrollKeyDownStable}
                                onPageScrollKeyUp={onComposerPageScrollKeyUpStable}
                                onPageScrollRelease={onComposerPageScrollReleaseStable}
                                onCompactContext={onComposerCompactContextStable}
                                onSend={onComposerSendStable}
                                onSteerNextQueuedMessage={steerNextQueuedMessageStable}
                                threadOwesWork={threadOwesWorkStable}
                                captureDetachedSend={captureDetachedSend}
                                onResume={onComposerResumeStable}
                                onInterrupt={onInterruptStable}
                                onSelectActivePendingUserInputOption={
                                  onSelectActivePendingUserInputOptionStable
                                }
                                onAdvanceActivePendingUserInput={
                                  onAdvanceActivePendingUserInputStable
                                }
                                onDismissActivePendingUserInput={onDismissUserInputStable}
                                onPreviousActivePendingUserInputQuestion={
                                  onPreviousActivePendingUserInputQuestionStable
                                }
                                onChangeActivePendingUserInputCustomAnswer={
                                  onChangeActivePendingUserInputCustomAnswer
                                }
                                onProviderModelSelect={onProviderModelSelectStable}
                                onOpenProviderSetup={openProviderSetupStable}
                                getModelDisabledReason={getModelDisabledReason}
                                handleRuntimeModeChange={handleRuntimeModeChangeStable}
                                focusComposer={focusComposerStable}
                                scheduleComposerFocus={scheduleComposerFocusStable}
                                setThreadError={setThreadError}
                                onExpandImage={onExpandDraftImage}
                                onFileOpen={openFileAttachmentStable}
                                draftAgentRoute={isLocalDraftThread ? draftAgentRoute : null}
                                editingQueuedAttachments={queuedRunEdit.editingAttachments}
                                removedEditingQueuedAttachments={
                                  queuedRunEdit.removedEditingAttachments
                                }
                                onRemoveEditingQueuedAttachment={
                                  queuedRunEdit.removeEditingAttachment
                                }
                                onRestoreEditingQueuedAttachment={
                                  queuedRunEdit.restoreEditingAttachment
                                }
                                canMoveEditingQueuedMessageToStash={
                                  queuedRunEdit.canMoveEditToStash
                                }
                                onMoveEditingQueuedMessageToStash={queuedRunEdit.removeEditedRun}
                              />
                            )}
                          </div>
                        </ComposerSurface.Host>
                        <div className="min-h-0">
                          <div
                            data-terminal-open={terminalUiState.terminalOpen ? "true" : undefined}
                            className="relative z-0"
                          >
                            {showComposerContextStrip && (
                              <div className="pointer-events-auto">
                                <BranchToolbar
                                  forceNewWorktree={
                                    multipleModelSelections !== null || isAdhocGroupDraft
                                  }
                                  ref={branchToolbarRef}
                                  environmentId={activeThread.environmentId}
                                  threadId={activeThread.id}
                                  projectId={activeThread.projectId}
                                  worktreePath={activeThread.worktreePath}
                                  isServerThread={isServerThread}
                                  showGitControls={workspaceModesOffered}
                                  showBranchControls={isGitRepo}
                                  {...(routeKind === "draft" && draftId ? { draftId } : {})}
                                  onEnvModeChange={onEnvModeChangeStable}
                                  startFromOrigin={startFromOrigin}
                                  onStartFromOriginChange={onStartFromOriginChange}
                                  envMode={envMode}
                                  {...(canOverrideServerThreadEnvMode
                                    ? {
                                        activeThreadBranchOverride: activeThreadBranch,
                                        onActiveThreadBranchOverrideChange:
                                          setPendingServerThreadBranch,
                                      }
                                    : {})}
                                  envLocked={workspaceLocked}
                                  machineLocked={machineLocked}
                                  onComposerFocusRequest={scheduleComposerFocusStable}
                                  {...(canCheckoutPullRequestIntoThread
                                    ? { onCheckoutPullRequestRequest: openPullRequestDialogStable }
                                    : {})}
                                  {...(canChangeEnvironment
                                    ? { onEnvironmentChange: onEnvironmentChangeStable }
                                    : {})}
                                  pendingEnvironmentId={pendingEnvironmentId}
                                  autoEnvironmentLabel={autoEnvironmentLabel}
                                  onAutoEnvironment={
                                    draftId &&
                                    !machineLocked &&
                                    canAutoBalanceEnvironments &&
                                    loadBalancingSettings.loadBalancingEnabled
                                      ? onAutoEnvironmentStable
                                      : undefined
                                  }
                                  availableEnvironments={logicalProjectEnvironments}
                                  {...(showComposerContextTrailing
                                    ? {
                                        trailing: (
                                          <>
                                            {!isServerThread &&
                                            routeKind === "draft" &&
                                            draftId !== null &&
                                            !embedded ? (
                                              <DraftBotSupervisionToggle
                                                draftId={draftId}
                                                environmentId={environmentId}
                                                disabled={
                                                  (isSendBusy && !sendQueuesBehindSetup) ||
                                                  (setupQueueSendThreadKey !== null &&
                                                    setupQueueSendThreadKey === activeThreadKey) ||
                                                  queuedRunEdit.isSaving ||
                                                  isResuming
                                                }
                                              />
                                            ) : null}
                                            <ComposerContextUsage
                                              environmentId={environmentId}
                                              provider={
                                                multipleModelSelections === null
                                                  ? (selectedProviderEntry ?? null)
                                                  : null
                                              }
                                              active={usageLimitsOpen}
                                              onToggle={
                                                providerOffersUsageLimits && usageLimitsKey !== null
                                                  ? toggleUsageLimits
                                                  : undefined
                                              }
                                            />
                                            <ComposerContextPermissions
                                              environmentId={environmentId}
                                              runtimeMode={runtimeMode}
                                              supportedRuntimeModes={draftSupportedRuntimeModes(
                                                activeProviderStatus?.supportedRuntimeModes,
                                                multipleModelSelections,
                                                providerStatuses,
                                              )}
                                              instanceId={draftRuntimeModeLimitsInstance(
                                                activeProviderStatus?.instanceId,
                                                multipleModelSelections,
                                              )}
                                              cwd={gitCwd}
                                              onRuntimeModeChange={handleRuntimeModeChangeStable}
                                            />
                                          </>
                                        ),
                                      }
                                    : {})}
                                />
                              </div>
                            )}
                          </div>
                        </div>
                      </ComposerSurface.Shell>
                      {isDraftHeroState && composerBannerItems.length > 0 ? (
                        // Out of flow, like the headline, so a notice never moves the centered composer.
                        // Short windows keep the notice in flow so it can use the space above.
                        <div className="absolute inset-x-0 top-full flex flex-col gap-1 pt-4 [@media(max-height:34rem)]:static">
                          <ComposerBannerStack items={composerBannerItems} detached />
                        </div>
                      ) : null}
                    </div>
                    <div
                      aria-hidden
                      className="h-[calc(env(safe-area-inset-bottom)+1rem)] sm:h-[calc(env(safe-area-inset-bottom)+1.25rem)]"
                    />
                  </div>
                </div>
              </div>
            </div>

            {canOperatePreview && activeThreadRef && activeEnvironmentServerBrowser ? (
              <PreviewSessionSync threadRef={activeThreadRef} />
            ) : null}
            {activeThreadRef && shownPreviewMiniPlayer && !embedded ? (
              <ThreadPreviewMiniPlayerHost
                key={`${activeThreadKey}:${previewMiniPlayerSourceKey(shownPreviewMiniPlayer.source)}`}
                threadRef={activeThreadRef}
                miniPlayer={shownPreviewMiniPlayer}
              />
            ) : null}

            {embedded ? null : (
              <>
                {botPage ? null : (
                  <BranchRestoreConfirmHost
                    threadKey={activeThreadKey}
                    threadBranch={localCheckoutBranchMismatch?.threadBranch ?? ""}
                    canWriteSourceControl={canWriteSourceControl}
                    onConfirm={handleSwitchCheckoutToThreadStable}
                  />
                )}

                {botMissionDetails !== undefined ? (
                  <BotMissionDetailsCard
                    anchor={threadPanelPopoverAnchorRef}
                    handle={threadPanelPopoverHandle}
                    environmentId={detailsEnvironmentId}
                    threadId={detailsThreadId}
                    details={botMissionDetails}
                    taskList={detailsTaskList}
                    backgroundWork={backgroundWork}
                    contextWindow={contextWindowIsSelectedProviders ? activeContextWindow : null}
                    onHandoffStarted={
                      threadPanelPresentation === "popover"
                        ? closePopoverAfterBotHandoffStable
                        : undefined
                    }
                  />
                ) : hideLegacyBotChrome ? null : botPage || isActiveBot ? (
                  <BotDetailsPanel
                    anchor={threadPanelPopoverAnchorRef}
                    handle={threadPanelPopoverHandle}
                    environmentId={detailsEnvironmentId}
                    threadId={detailsThreadId}
                    taskList={detailsTaskList}
                    backgroundWork={backgroundWork}
                    contextWindow={contextWindowIsSelectedProviders ? activeContextWindow : null}
                    onHandoffStarted={
                      threadPanelPresentation === "popover"
                        ? closePopoverAfterBotHandoffStable
                        : undefined
                    }
                  />
                ) : (
                  <ThreadDetailsPanelHost
                    {...(!showComposerContextStrip && threadPanelOpen ? { branchToolbarRef } : {})}
                    anchor={threadPanelPopoverAnchorRef}
                    handle={threadPanelPopoverHandle}
                    forceNewWorktree={multipleModelSelections !== null || isAdhocGroupDraft}
                    environmentId={detailsEnvironmentId}
                    threadId={detailsThreadId}
                    projectId={detailsProjectId}
                    worktreePath={detailsWorktreePath}
                    isServerThread={isServerThread}
                    {...(draftId ? { draftId } : {})}
                    composerDraftTarget={composerDraftTarget}
                    activeProjectName={activeProject?.title}
                    activeProjectScripts={activeProject ? activeProjectScripts : undefined}
                    preferredScriptId={
                      activeProject
                        ? (lastInvokedScriptByProjectId[activeProject.id] ?? null)
                        : null
                    }
                    keybindings={keybindings}
                    availableEditors={availableEditors}
                    showOpenInPicker={showOpenInPicker}
                    openInShortcutEnabled={
                      !(
                        rightPanelOpen &&
                        renderedRightPanelSurface?.kind === "file" &&
                        renderedRightPanelSurface.attachment === undefined
                      )
                    }
                    gitCwd={gitCwd}
                    workspace={threadWorkspace}
                    isGitRepo={isGitRepo}
                    offersWorkspaceModes={workspaceModesOffered}
                    envLocked={workspaceLocked}
                    machineLocked={machineLocked}
                    availableEnvironments={logicalProjectEnvironments}
                    pendingEnvironmentId={pendingEnvironmentId}
                    autoEnvironmentLabel={autoEnvironmentLabel}
                    onAutoEnvironment={
                      draftId &&
                      !machineLocked &&
                      canAutoBalanceEnvironments &&
                      loadBalancingSettings.loadBalancingEnabled
                        ? onAutoEnvironmentStable
                        : undefined
                    }
                    {...(canChangeEnvironment
                      ? { onEnvironmentChange: onEnvironmentChangeStable }
                      : {})}
                    onEnvModeChange={onEnvModeChangeStable}
                    envMode={envMode}
                    {...(canOverrideServerThreadEnvMode
                      ? {
                          activeThreadBranchOverride: activeThreadBranch,
                          onActiveThreadBranchOverrideChange: setPendingServerThreadBranch,
                        }
                      : {})}
                    startFromOrigin={startFromOrigin}
                    onStartFromOriginChange={onStartFromOriginChange}
                    {...(canCheckoutPullRequestIntoThread
                      ? { onCheckoutPullRequestRequest: openPullRequestDialogStable }
                      : {})}
                    onComposerFocusRequest={scheduleComposerFocusStable}
                    {...(diffAvailable ? { onOpenChanges: openChangesFromThreadPanelStable } : {})}
                    onRunProjectScript={runProjectScriptStable}
                    onAddProjectScript={saveProjectScriptStable}
                    onUpdateProjectScript={updateProjectScriptStable}
                    onDeleteProjectScript={deleteProjectScriptStable}
                    usage={{
                      providerInstanceId: activeProviderInstanceId,
                      model: activeUsageModel,
                      providers: providerStatuses,
                      sources: serverConfig?.usageLimitSources ?? EMPTY_USAGE_LIMIT_SOURCES,
                      contextWindow: contextWindowIsSelectedProviders ? activeContextWindow : null,
                    }}
                    taskList={threadDetailsVisibility.tasks ? detailsTaskList : null}
                  />
                )}

                {botPage ? null : (
                  <PullRequestThreadDialogHost
                    threadKey={activeThreadKey}
                    environmentId={detailsEnvironmentId}
                    threadId={detailsThreadId}
                    cwd={activeProject?.workspaceRoot ?? null}
                    {...(boundWorkspace && pullRequestSourceRepository
                      ? {
                          repositoryTarget: {
                            threadId: activeThread.id,
                            workspaceRevisionId: boundWorkspace.id,
                            resourceId: pullRequestSourceRepository.id,
                          },
                        }
                      : {})}
                    onPrepared={handlePreparedPullRequestThreadStable}
                  />
                )}
              </>
            )}
          </ThreadFindCanvas>
        </div>

        {embedded || botPage ? null : (
          <ChatTerminalDrawers
            activeThreadKey={activeThreadKey}
            activeTerminalOpen={Boolean(terminalUiState.terminalOpen)}
            composerHeight={composerReservedHeight}
            launchContext={activeTerminalLaunchContext ?? null}
            onTerminalOpenChange={setTerminalOpenStable}
            onMoveToRightPanel={canDockTerminal ? moveDrawerTerminalToRightPanelStable : undefined}
            toggleShortcutLabel={toggleTerminalShortcutLabel ?? undefined}
            splitShortcutLabel={splitTerminalShortcutLabel ?? undefined}
            splitVerticalShortcutLabel={splitTerminalVerticalShortcutLabel ?? undefined}
            newShortcutLabel={newTerminalShortcutLabel ?? undefined}
            closeShortcutLabel={closeTerminalShortcutLabel ?? undefined}
            keybindings={keybindings}
            onAddTerminalContext={addTerminalContextToDraftStable}
          />
        )}
        {activeThreadRef && !embedded && !botPage ? (
          <RightPanelTerminalReconciler threadRef={activeThreadRef} />
        ) : null}
      </div>

      {!embedded && !botPage && !poppedOut && activeThreadRef && !shouldUsePlanSidebarSheet ? (
        <ClosedRightPanelThreadDropZone
          enabled={!rightPanelOpen}
          environmentId={activeThreadRef.environmentId}
          targetKey={`closed-right-panel:${activeThreadKey}`}
          onDrop={openDroppedThreadsInRightPanelStable}
        />
      ) : null}

      {rightPanelPresent && activeThreadRef && !embedded ? (
        <ChatRightPanel
          ref={rightPanelTabsRef}
          sheet={shouldUsePlanSidebarSheet}
          workspaceLayoutElement={workspaceLayoutElement}
          widthStorageKey={`t3code:split-panel-ratio:${activeThreadKey}`}
          sheetAnimationDurationMs={panelAnimationsActive ? panelAnimationDurationMs : 0}
          onCloseSheet={closePreviewPanelStable}
          open={rightPanelOpen}
          keybindings={keybindings}
          getShortcutContext={getShortcutContextStable}
          maximized={rightPanelMaximized}
          layoutControls={
            rightPanelControlsInPanel ? (
              <div className="mr-px flex items-center gap-1">
                <RightPanelMaximizeControl
                  maximized={rightPanelMaximized}
                  onToggle={toggleRightPanelMaximizedStable}
                />
                {shouldUsePlanSidebarSheet || rightPanelMaximized || !showBotHeaderPanelControls
                  ? panelToggleControls
                  : null}
              </div>
            ) : undefined
          }
          surfaces={renderedRightPanelSurfaces}
          selectionScope={activeThreadKey}
          environmentId={activeThreadRef.environmentId}
          activeSurfaceId={renderedRightPanelSurface?.id ?? null}
          pendingSurfaceIds={pendingFileSurfaceIds}
          previewSessions={activePreviewState.sessions}
          desktopByTabId={activePreviewState.desktopByTabId}
          previewRuntimeTabId={resolvePreviewRuntimeTabId}
          terminalLabelsById={activeTerminalLabelsById}
          terminalSessionsById={activeTerminalSessionsById}
          onActivate={activateRightPanelSurfaceStable}
          onKeepFile={keepFileSurfaceStable}
          onCloseSurface={closeRightPanelSurfaceStable}
          onCloseSelectedSurfaces={closeSelectedRightPanelSurfaces}
          onSwapWithMainView={isServerThread ? swapSurfaceWithMainView : undefined}
          canSwapWithMainView={isServerThread ? canSwapSurfaceWithMainViewStable : undefined}
          onOpenInMainView={openSurfaceInMainView}
          onMoveTerminalToDrawer={
            canDockTerminal ? movePanelTerminalSurfaceToDrawerStable : undefined
          }
          onRenameDevice={(surfaceId, title) => {
            if (activeThreadRef)
              useRightPanelStore
                .getState()
                .renameDevice(
                  activeThreadRef,
                  surfaceId,
                  title,
                  messages(msg({ context: "a simulator or emulator" })`Device`),
                );
          }}
          onCloseOtherSurfaces={closeOtherRightPanelSurfacesStable}
          onCloseSurfacesToRight={closeRightPanelSurfacesToRightStable}
          onCloseAllSurfaces={closeAllRightPanelSurfacesStable}
          onMoveSurfaces={moveRightPanelSurfacesStable}
          onDropThreads={
            !poppedOut && activeThreadRef ? openDroppedThreadsInRightPanelStable : undefined
          }
          onCopyFilePath={copyRightPanelFilePathStable}
          onAddBrowser={() => createBrowserSurface()}
          onAddBrowserInProfile={createBrowserSurfaceStable}
          onDuplicateBrowser={duplicateBrowserSurfaceStable}
          onAddTerminal={addTerminalSurfaceStable}
          onAddDiff={addDiffSurfaceStable}
          onAddFiles={addFilesSurfaceStable}
          onAddPullRequest={addPullRequestSurfaceStable}
          onAddPullRequests={addPullRequestsSurfaceStable}
          onAddDevice={addDeviceSurfaceStable}
          onAddSubagents={isServerThread ? addSubagentsSurfaceStable : undefined}
          onAddSideChat={sideChatsOffered ? openSideChatStable : undefined}
          browserAvailable={canOperatePreview && browserAvailable}
          terminalAvailable={!botPage && activeProject !== null && canOperateTerminal}
          diffAvailable={!botPage && diffAvailable}
          filesAvailable={!botPage && activeProject !== null}
          pullRequestAvailable={!botPage && pullRequestSurfaceAvailable}
          pullRequestsAvailable={!botPage && linkedItemsSurfaceAvailable}
          deviceAvailable={activeThreadRef !== null}
          subagentsAvailable={subagentsSurfaceAvailable}
          subagentsStatus={subagentsTabStatus}
          sideChatAvailable={sideChat.available}
          sideChatDisabledReason={sideChatDisabledReason}
        >
          {rightPanelContent}
        </ChatRightPanel>
      ) : null}

      <RevertConfirmHost
        threadKey={routeThreadKey}
        environmentId={environmentId}
        taskFolderPath={activeThreadWorktreePath}
        projection={checkpoints && checkpointScopes ? { checkpoints, checkpointScopes } : null}
        worktreePath={activeThread?.worktreePath ?? null}
        onConfirm={onConfirmRevertStable}
      />
      {embedded ? null : <LinkPullRequestDialogHost />}
      {/* A side chat's files open over its parent. A workflow step's thread has no parent chat. */}
      {!activeThreadRef ||
      (parentPanel && scopedThreadKey(parentPanel.hostRef) !== activeThreadKey) ? null : (
        <ThreadFilePreviewDialogHost
          threadRef={activeThreadRef}
          workspaceRoot={activeWorkspaceRoot}
          projectName={activeProject?.title ?? null}
          projectId={activeProject?.id}
          composerDraftTarget={composerDraftTarget}
          keybindings={keybindings}
          availableEditors={availableEditors}
          pendingSurfaceIds={pendingFileSurfaceIds}
          onPendingChange={handleFilePendingChangeStable}
          workspace={threadWorkspace}
          filesHead={filesHead}
        />
      )}
      {embedded || backgroundThread || poppedOut ? null : (
        <ThreadHandoffFollower shell={activeThreadShell} />
      )}
      <ThreadVisitWatermark threadRef={routeThreadRef} />
      <ExpandedImageDialogHost
        threadKey={routeThreadKey}
        onAttachFile={canAttachPreviewFile ? onAttachPreviewFile : undefined}
      />
    </div>
  );
  return (
    <FileMetadataThreadProvider
      threadRef={activeThreadRef}
      cwd={activeWorkspaceRoot}
      checkpoints={serverProjection?.checkpoints}
      checkpointScopes={serverProjection?.checkpointScopes}
    >
      {content}
    </FileMetadataThreadProvider>
  );
}

// Chromium on Linux pastes PRIMARY into the focused editable unless the middle mouseup is cancelled.
function preventMiddleClickPasteOutsideEditable(event: ReactMouseEvent) {
  if (event.button !== 1 || isEditableFocused(event.target)) return;
  event.preventDefault();
}

function PreviewSessionSync(props: { readonly threadRef: ScopedThreadRef }) {
  usePreviewSession(props.threadRef);
  return null;
}
