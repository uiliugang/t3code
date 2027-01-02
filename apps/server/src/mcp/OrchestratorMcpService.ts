import {
  type AgentSnapshot,
  type BotMemoryId,
  type BranchNamingOptions,
  createDefaultProviderDelegationProfile,
  delegationProfileSlug,
  type DelegationProfile,
} from "@t3tools/contracts";
import { composeDelegatedTaskPrompt } from "@t3tools/provider-core/server/subagentProjection";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  BoardId,
  CommandId,
  type DelegatedTaskContextForkRequest,
  type DelegatedTaskContextSource,
  type DelegatedTaskFallbackAttribution,
  EnvironmentId,
  linkOriginIsFenced,
  ProviderDriverKind,
  ProviderInstanceId,
  type RunId,
  idleCompactionOf,
  isProviderAvailable,
  MessageId,
  type ModelSelection,
  NodeId,
  ORCHESTRATOR_MCP_CAPABILITIES_NEXT,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  SECRET_REQUEST_FILE_NOTE,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ForceStopThreadResult,
  type OrchestrationV2Run,
  type OrchestrationV2RunStatus,
  type OrchestrationV2Subagent,
  type ProjectWorkspaceConfig,
  type ProjectWorkspaceRoot,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type OrchestrationV2TurnItem,
  OrchestratorMcpFailure,
  type OrchestratorMcpCapabilitiesInput,
  type OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpModelOption,
  type OrchestratorMcpCreateThreadsInput,
  type OrchestratorMcpCreateThreadsResult,
  type OrchestratorMcpCreatedThread,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpDeleteScheduledTaskInput,
  type OrchestratorMcpRequestSecretInput,
  type OrchestratorMcpRequestSecretResult,
  type OrchestratorMcpDeleteScheduledTaskResult,
  type OrchestratorMcpListScheduledTasksResult,
  type OrchestratorMcpScheduledTask,
  type OrchestratorMcpScheduleTaskInput,
  type OrchestratorMcpScheduleTaskResult,
  type OrchestratorMcpTarget,
  type OrchestratorMcpTaskCancelInput,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpUpdateScheduledTaskInput,
  type OrchestratorMcpListScheduledTasksInput,
  type ProjectId,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadForceStopInput,
  type OrchestratorMcpThreadInterruptInput,
  type OrchestratorMcpThreadInterruptResult,
  type OrchestratorMcpThreadListInput,
  type OrchestratorMcpThreadListItem,
  type OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadListRow,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadReadItem,
  type OrchestratorMcpThreadReadPage,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadTimelineItem,
  type OrchestratorMcpThreadWaitInput,
  type OrchestratorMcpThreadWaitResult,
  orchestratorMcpQueueSendNext,
  type ProviderInteractionMode,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  ProviderRequestKind,
  type RuntimeMode,
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
  scheduledTaskEffectiveSendMode,
  scheduledTaskThreadMode,
  threadRequiresMultipleRoots,
  type WorkspaceRootId,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings as ServerSettingsValues,
  type UsageLimitSourceSnapshots,
  ThreadId,
  isBotLaneThreadId,
  isMovedThreadId,
  isOrchestrationV2WorkActive,
  latestProviderTurnForAttempt,
  orchestratorMcpThreadReadOnly,
  resolveProjectProviderInstanceEnabled,
  liveQuestionRequestIds,
  SECRET_REQUEST_UNSAVED_NOTE,
} from "@t3tools/contracts";
import { isTemporaryWorktreeBranch } from "@t3tools/shared/git";
import {
  getProviderOptionCurrentValue,
  selectableProviderOptionChoices,
  serviceTierSpeed,
  withLegacyUltracodeEffort,
} from "@t3tools/shared/model";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { replaceHiddenModel } from "@t3tools/shared/listedModels";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveModelFavoriteSlug } from "@t3tools/shared/serverSettings";
import {
  type ExhaustedProviderQuota,
  exhaustedHttpProviderQuota,
  exhaustedProviderQuota,
  exhaustedQuotaReason,
} from "@t3tools/shared/usageLimits";
import { resolveVirtualModel } from "@t3tools/shared/virtualModels";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { threadPullRequestUpdatedAtMs } from "@t3tools/shared/threadPullRequests";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { fileChangeOperation } from "@t3tools/shared/toolActivity";
import {
  normalizeThreadPullRequestKey,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as BotMemoryService from "../assistant/BotMemoryService.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { resolveThreadEffectiveTags } from "../skills/EffectiveSkillResolver.ts";
import * as TagService from "../tags/TagService.ts";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
  subagentStopNotice,
  delegatedTaskProgress,
  delegatedTaskReportRuns,
  monitorUpdateRunIds,
} from "@t3tools/provider-core/server/subagentProjection";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import type {
  ActiveThreadListEntry,
  ProjectionRecordField,
  ProjectionRecordFilter,
} from "../orchestration-v2/ProjectionStore.ts";
import {
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  isQuietFollowup,
  parentJoinedFollowup,
  runOutcome,
} from "../orchestration-v2/RestartBackgroundNote.ts";
import * as TaskBudgets from "../orchestration-v2/TaskBudgets.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as CoordinationBoardService from "../orchestration-v2/board/CoordinationBoardService.ts";
import { placeholderThreadTitle } from "../orchestration-v2/placeholderThreadTitle.ts";
import { firstLineTitle } from "./firstLineTitle.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import { graphemePrefix } from "../utils/graphemePrefix.ts";
import {
  callerThread,
  clientModeCeiling,
  isBotCaller,
  type McpInvocationScope,
  type McpThreadInvocationScope,
  requireThreadScope,
  threadLinkFor,
} from "./McpInvocationContext.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as HistoryReads from "../diagnostics/HistoryReads.ts";
import {
  interactionModeRank,
  refuseAgentModePick,
  resolveInteractionMode,
  resolveRuntimeMode,
  runtimeModeRank,
  taskPrompt,
  withoutAgentModePicks,
} from "./delegatedTaskModes.ts";
import {
  authorizeDelegatedContextSource,
  composeRemoteDelegatedPrompt,
  validateDelegatedContextInput,
} from "./delegatedTaskContext.ts";
import {
  DELEGATED_CONTEXT_BUDGET_REFUSAL,
  formatRemoteDelegatedContextBlock,
  type DelegatedContextSnapshot,
} from "../orchestration-v2/ContextHandoffService.ts";
import {
  assertSendableThread,
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  assertTargetWithinLimits,
  isLiveCallerShell,
  launchCommandId,
  linkedTaskUsageVisible,
  readableDelegatedTaskId,
  targetRequired,
  threadNotFound,
  unavailable,
  validateThreadWaitTimeoutMs,
} from "./threadAccess.ts";
import { WITHHELD, withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as PeerModelCatalogService from "../peer/PeerModelCatalogService.ts";
import {
  buildAgentRouteEnvironments,
  collectLocalAgentCapabilities,
  resolveAgentDefinition,
  routeResolvedAgent,
} from "../agent/resolveAgentExecution.ts";
import { evaluateAgentToolScope } from "./resolveAgentTools.ts";
import { resolveOptionalSelfInvocation } from "../meituan/meituanSsoMcpRegistration.ts";
import * as SkillManager from "../skills/SkillManager.ts";
import * as PeerRouteDecisionStore from "../peer/PeerRouteDecisionStore.ts";
import { resolveMatchingRepoEnvironments } from "../peer/PeerRepoMatching.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import {
  prepareRemoteWorkspaceContext,
  REMOTE_LAUNCH_MESSAGE_MAX_CHARS,
} from "../peer/RemoteWorkspaceContextGuard.ts";
import {
  type LocalModelCandidate,
  VirtualModelFallbackCooldownStore,
  executableRemoteCandidateEnvironmentIds,
  matchCatalogModel,
  resolveProviderQuotaStatus,
  resolveProviderUnavailableFallback,
  sanitizeFallbackFailureReason,
  sanitizeProviderUnavailableReasons,
  selectCrossEnvironmentModelCandidate,
  serverProviderModelToCatalogModel,
} from "../peer/CrossEnvironmentModelSelection.ts";

const DEFAULT_SECRET_REQUEST_TIMEOUT_MS = 10 * 60 * 1_000;
const MAX_SECRET_REQUEST_TIMEOUT_MS = 60 * 60 * 1_000;
const TASK_WAKE_EVENTS = [
  { thread: "parent", eventType: "subagent.updated" },
  { thread: "child", eventType: "run.updated" },
  { thread: "child", eventType: "run.created" },
  { thread: "child", eventType: "thread.metadata-updated" },
  { thread: "child", eventType: "thread.provider-switched" },
  { thread: "child", eventType: "thread.settled" },
  { thread: "child", eventType: "thread.archived" },
  { thread: "child", eventType: "subagent.updated" },
  { thread: "child", eventType: "provider-thread.updated" },
  { thread: "child", eventType: "runtime-request.updated" },
] as const;
const SECRET_REQUEST_POLL_INTERVAL_MS = 500;
const SECRET_REQUEST_STEER_DELIVERY_WAIT_MS = 500;
const MAX_LISTED_TASKS = 10;
const DEFAULT_THREAD_LIST_LIMIT = 10;
const DEFAULT_THREAD_READ_LIMIT = 10;
const DEFAULT_THREAD_RUN_LIMIT = 1;
const DEFAULT_THREAD_ITEM_MAX_CHARS = 500;
const THREAD_READ_TRUNCATED_NOTE =
  "Some items are cut off (`textTruncated`). For the rest, raise `maxCharsPerItem`, or read again with that `itemId` and `textOffset=nextTextOffset`.";
const THREAD_PULL_REQUEST_PREVIEW_LIMIT = 5;
// Claude Code saves MCP results over ~25k tokens to a file instead of showing them. Bytes, not
// chars: CJK text runs near one token per char, which a char budget lets through at 30k tokens.
const THREAD_READ_RESULT_MAX_BYTES = 30_000;

const titleGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function promptTitle(prompt: string): string {
  const line = prompt.split(/[\r\n\u2028\u2029]/, 1)[0]?.trim() ?? "";
  if (line.length <= 80) return line;
  // Cut between grapheme clusters so a flag or joined emoji is never left half drawn.
  let title = "";
  for (const { segment } of titleGraphemes.segment(line)) {
    if (title.length + segment.length > 80) break;
    title += segment;
  }
  return title;
}

interface ResolvedTarget {
  readonly modelSelection: ModelSelection;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
}

type TerminalTaskStatus = Extract<
  OrchestratorMcpDelegateTaskResult["status"],
  "completed" | "failed" | "cancelled" | "interrupted"
>;

export interface OrchestratorMcpServiceShape {
  readonly capabilities: (
    scope: McpInvocationScope,
    input?: OrchestratorMcpCapabilitiesInput,
  ) => Effect.Effect<OrchestratorMcpCapabilitiesResult, OrchestratorMcpFailure>;
  readonly delegateTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDelegateTaskInput,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  readonly taskStatus: (
    scope: McpInvocationScope,
    taskId: NodeId,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  readonly cancelTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpTaskCancelInput,
  ) => Effect.Effect<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure>;
  readonly createThreads: (
    scope: McpInvocationScope,
    input: OrchestratorMcpCreateThreadsInput,
  ) => Effect.Effect<OrchestratorMcpCreateThreadsResult, OrchestratorMcpFailure>;
  readonly scheduleTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpScheduleTaskInput,
  ) => Effect.Effect<OrchestratorMcpScheduleTaskResult, OrchestratorMcpFailure>;
  readonly listScheduledTasks: (
    scope: McpInvocationScope,
    input: OrchestratorMcpListScheduledTasksInput,
  ) => Effect.Effect<OrchestratorMcpListScheduledTasksResult, OrchestratorMcpFailure>;
  readonly updateScheduledTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpUpdateScheduledTaskInput,
  ) => Effect.Effect<OrchestratorMcpScheduleTaskResult, OrchestratorMcpFailure>;
  readonly deleteScheduledTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDeleteScheduledTaskInput,
  ) => Effect.Effect<OrchestratorMcpDeleteScheduledTaskResult, OrchestratorMcpFailure>;
  /** Only status reaches the agent, never this value. */
  readonly requestSecret: (
    scope: McpInvocationScope,
    input: OrchestratorMcpRequestSecretInput,
  ) => Effect.Effect<OrchestratorMcpRequestSecretResult, OrchestratorMcpFailure>;
  readonly listThreads: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadListInput,
  ) => Effect.Effect<OrchestratorMcpThreadListResult, OrchestratorMcpFailure>;
  readonly readThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadReadInput,
  ) => Effect.Effect<OrchestratorMcpThreadReadPage, OrchestratorMcpFailure>;
  readonly sendToThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadSendInput,
  ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
  readonly waitForThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadWaitInput,
  ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
  readonly interruptThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadInterruptInput,
  ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
  readonly forceStopThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadForceStopInput,
  ) => Effect.Effect<OrchestrationV2ForceStopThreadResult, OrchestratorMcpFailure>;
}

export class OrchestratorMcpService extends Context.Service<
  OrchestratorMcpService,
  OrchestratorMcpServiceShape
>()("t3/mcp/OrchestratorMcpService") {}

export const isThreadManagementError = Schema.is(ThreadManagementService.ThreadManagementError);

const requiresMultiRepoWorktreeIsolation = (
  thread: Pick<OrchestrationV2AppThread, "workspace" | "workspaceConfiguration">,
  projectWorkspaceConfig: ProjectWorkspaceConfig | null | undefined,
): boolean =>
  (thread.workspace?.resources.length ?? 0) >= 2 ||
  threadRequiresMultipleRoots(thread, projectWorkspaceConfig);

const isMultiRootWorkspace = (
  thread: Pick<OrchestrationV2AppThread, "workspace" | "workspaceConfiguration">,
  projectWorkspaceConfig: ProjectWorkspaceConfig | null | undefined,
): boolean =>
  ((thread.workspaceConfiguration ?? projectWorkspaceConfig)?.roots.length ?? 0) >= 2 ||
  (thread.workspace?.resources.length ?? 0) >= 2 ||
  (thread.workspace?.bindings.length ?? 0) >= 2;

function failure(code: OrchestratorMcpFailure["code"], message: string): OrchestratorMcpFailure {
  return new OrchestratorMcpFailure({ code, message });
}

const boardFailure = (error: { readonly code: string; readonly message: string }) =>
  failure(
    error.code === "forbidden"
      ? "capability_denied"
      : error.code === "persistence" || error.code === "wake_failed"
        ? "orchestration_error"
        : "invalid_request",
    error.message,
  );

const coordinationBoardPrompt = (input: {
  readonly boardId: string;
  readonly hostEnvironmentId: string;
  readonly handle: string;
}) =>
  `Coordination Board: boardId="${input.boardId}", hostEnvironmentId="${input.hostEnvironmentId}", your handle=@${input.handle}.\nLoad the board tools with tool_search("board") (board_read, board_post). Read with board_read and post short #seq handoffs with board_post using explicit @handle mentions (never @all), passing boardId (and hostEnvironmentId when the board host is not your environment). End your turn after posting to sleep at 0 tokens.`;

export function threadManagementFailure(error: unknown): OrchestratorMcpFailure {
  if (!isThreadManagementError(error)) return failure("orchestration_error", errorMessage(error));
  switch (error._tag) {
    case "ThreadManagementThreadNotFoundError":
      return failure("thread_not_found", error.message);
    case "ThreadManagementRunNotFoundError":
      return failure("run_not_found", error.message);
    case "ThreadManagementThreadArchivedError":
    case "ThreadManagementWorktreeRestoreError":
      return failure("thread_not_sendable", error.message);
    case "ThreadManagementNoSteerableRunError":
      return failure(
        "thread_not_sendable",
        `${error.message} Send with mode: "auto" or "queue" to start a new turn there.`,
      );
    case "ThreadManagementRunOutputRejectedError":
      return failure("invalid_request", error.message);
    case "ThreadManagementThreadNotInterruptibleError":
      return failure("thread_not_interruptible", error.message);
    case "ThreadManagementProjectionLoadError":
    case "ThreadManagementProjectThreadsListError":
    case "ThreadManagementDurableRunProjectionError":
      return failure("orchestration_error", error.message);
    case "ThreadManagementProviderInstanceDisabledError":
      return failure("invalid_request", error.message);
  }
}

// Without a reason, a Stop reads as the user's (see RUN_STOPPED_BY_USER_REASON).
function agentStopReason(reason: string | undefined): string {
  return reason === undefined ? "Stopped by an agent" : `Stopped by an agent: ${reason}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function scheduledTaskSummary(task: ScheduledTask, mayRun: boolean): OrchestratorMcpScheduledTask {
  return {
    scheduledTaskId: task.id,
    title: task.title,
    prompt: task.prompt,
    enabled: task.enabled,
    projectId: task.projectId,
    boundThreadId: task.threadId,
    freshSession: scheduledTaskThreadMode(task) === "fresh_session",
    // A fresh-session or new-thread task always queues; the stored mode returns with `continue`.
    sendMode: scheduledTaskEffectiveSendMode(task),
    ...(task.silentWhenNoOp === true ? { silentWhenNoOp: true } : {}),
    schedule: task.schedule,
    nextRunAt: task.nextRunAt,
    lastRunStatus:
      task.lastRunStatus === "succeeded" && (task.lastRunQueued || task.lastRunInProgress)
        ? "running"
        : task.lastRunStatus,
    ...(task.lastRunQueued ? { lastRunQueued: true } : {}),
    ...(task.webhook?.url == null || !mayRun || task.blockedByPolicy !== undefined
      ? {}
      : { webhookUrl: task.webhook.url }),
    ...(task.webhook === undefined
      ? {}
      : { webhookSignature: task.webhook.hasSecret ? "set" : "none" }),
    ...(task.blockedByPolicy === undefined ? {} : { blockedByPolicy: task.blockedByPolicy }),
  };
}

/**
 * Large catalogs (OpenCode, Cursor, Pi) can list hundreds of models, so agents
 * get a short list by default and search for the rest. These providers have
 * small official catalogs, so all their current models are listed.
 */
const FULL_CATALOG_DRIVERS: ReadonlySet<string> = new Set(["codex", "claudeAgent"]);
const LISTED_MODEL_LIMIT = 8;

type ModelPreferences =
  | { readonly hiddenModels: ReadonlyArray<string>; readonly modelOrder: ReadonlyArray<string> }
  | undefined;

/** The models the user has not hidden, in their chosen order. */
function visibleModels(provider: ServerProvider, preferences: ModelPreferences) {
  const order = preferences?.modelOrder ?? [];
  const rank = new Map(order.map((slug, index) => [slug, index]));
  const rankOf = (model: ServerProviderModel) => rank.get(model.slug) ?? order.length;
  return provider.models
    .filter((model) => model.isCustom || !preferences?.hiddenModels?.includes(model.slug))
    .toSorted((a, b) => rankOf(a) - rankOf(b));
}

/**
 * Lists visible models, keeping pinned models and limiting large catalogs by default.
 * Whole provider words select the provider; partial words filter models when any match.
 */
function listCapabilityModels(input: {
  readonly provider: ServerProvider;
  readonly visible: ReadonlyArray<ServerProviderModel>;
  readonly isPinned: (model: ServerProviderModel) => boolean;
  readonly searchTerms: ReadonlyArray<string>;
}) {
  const { visible } = input;
  const { instanceId, driver, displayName } = input.provider;
  const providerText = `${instanceId} ${driver} ${displayName ?? ""}`
    .normalize("NFD")
    .toLowerCase();
  // Whole ids like "codex-work" and their parts both name the provider.
  const providerWords = new Set([
    ...providerText.split(/\s+/),
    ...providerText.split(/[^\p{L}\p{N}\p{M}]+/u),
  ]);
  const modelText = (model: ServerProviderModel) =>
    `${model.slug} ${model.name} ${model.subProvider ?? ""}`.normalize("NFD").toLowerCase();
  // Part of a provider word ("agent" in "claudeAgent") names the provider unless a model matches it.
  const modelTerms = input.searchTerms.filter(
    (term) =>
      !providerWords.has(term) &&
      (!providerText.includes(term) || visible.some((model) => modelText(model).includes(term))),
  );
  if (modelTerms.length > 0) {
    const matches = visible.filter((model) => {
      const text = modelText(model);
      return modelTerms.every((term) => text.includes(term));
    });
    const listed = matches.slice(0, LISTED_MODEL_LIMIT);
    return { listed, omitted: matches.length - listed.length };
  }
  const current = visible.filter((model) => !model.isLegacy);
  const shown = new Set(
    FULL_CATALOG_DRIVERS.has(input.provider.driver)
      ? current
      : current.slice(0, LISTED_MODEL_LIMIT),
  );
  const listed = visible.filter((model) => input.isPinned(model) || shown.has(model));
  return { listed, omitted: visible.length - listed.length };
}

/** Names advertised slugs to retry with: same last `/` segment first, else a short list. */
function advertisedModelsHint(models: ReadonlyArray<ServerProviderModel>, requested: string) {
  const lastSegment = (slug: string) => slug.slice(slug.lastIndexOf("/") + 1).toLowerCase();
  const wanted = lastSegment(requested);
  const close = models.filter((model) => lastSegment(model.slug) === wanted);
  if (close.length > 0) {
    return `Did you mean ${close
      .slice(0, LISTED_MODEL_LIMIT)
      .map((model) => model.slug)
      .join(", ")}?`;
  }
  const listed = models
    .toSorted((a, b) => Number(a.isLegacy ?? false) - Number(b.isLegacy ?? false))
    .slice(0, LISTED_MODEL_LIMIT);
  const omitted = models.length - listed.length;
  return `Advertised models: ${listed.map((model) => model.slug).join(", ")}${
    omitted > 0 ? ` and ${omitted} more; orchestrator_capabilities with search finds them` : ""
  }.`;
}

const STANDARD_SERVICE_TIER = { id: "serviceTier", value: "default" } as const;

function defaultsToFastTier(descriptor: ProviderOptionDescriptor): boolean {
  if (descriptor.id !== STANDARD_SERVICE_TIER.id || descriptor.type !== "select") return false;
  const current = getProviderOptionCurrentValue(descriptor);
  return (
    serviceTierSpeed(descriptor.options.find(({ id }) => id === current)) !== null &&
    descriptor.options.some(({ id }) => id === STANDARD_SERVICE_TIER.value)
  );
}

/** The CLI and outside apps act for the user directly, so the user's configured tier applies there. */
export const isAgentCaller = (scope: McpInvocationScope) =>
  scope.thread !== undefined || scope.client?.linked === true;

/** The id this catalog lists for a tier. Codex takes `fast` and `priority` for the same one. */
function listedServiceTier(
  descriptor: ProviderOptionDescriptor | undefined,
  tier: ProviderOptionSelection["value"] | undefined,
): string | undefined {
  if (descriptor?.id !== STANDARD_SERVICE_TIER.id || descriptor.type !== "select") return undefined;
  const listed =
    descriptor.options.find(({ id }) => id === tier) ??
    (tier === "fast" || tier === "priority"
      ? descriptor.options.find((choice) => serviceTierSpeed(choice) === "fast")
      : undefined);
  return listed?.id;
}

/** Fast was a `fastMode` toggle before Codex listed service tiers; older saved selections still hold it. */
function withLegacyFastMode(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (options === undefined) return options;
  const tierDescriptor = descriptors?.find(({ id }) => id === STANDARD_SERVICE_TIER.id);
  if (
    options.some(({ id, value }) => id === "fastMode" && value === true) &&
    !options.some(({ id }) => id === STANDARD_SERVICE_TIER.id)
  ) {
    const fast = listedServiceTier(tierDescriptor, "fast");
    if (fast !== undefined) {
      return options.map((option) =>
        option.id === "fastMode" ? { id: STANDARD_SERVICE_TIER.id, value: fast } : option,
      );
    }
  }
  return options.map((option) => {
    if (option.id !== STANDARD_SERVICE_TIER.id) return option;
    const listed = listedServiceTier(tierDescriptor, option.value);
    return listed !== undefined && listed !== option.value ? { ...option, value: listed } : option;
  });
}

/**
 * Codex fills an unset tier from the user's `config.toml`, so delegated work that nobody asked to
 * run Fast must name Standard. Slower configured tiers, such as Flex, still apply.
 */
function withoutUnrequestedFastTier(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (options?.some(({ id }) => id === STANDARD_SERVICE_TIER.id)) return options;
  return descriptors?.some(defaultsToFastTier)
    ? [...(options ?? []), STANDARD_SERVICE_TIER]
    : options;
}

/** Option ids and allowed values are all a delegating agent needs; labels are UI copy. */
function capabilityModelOption(
  descriptor: ProviderOptionDescriptor,
  serviceTier: ProviderOptionSelection["value"] | undefined,
): OrchestratorMcpModelOption {
  const defaultValue =
    listedServiceTier(descriptor, serviceTier) ?? getProviderOptionCurrentValue(descriptor);
  return {
    id: descriptor.id,
    values:
      descriptor.type === "boolean"
        ? [false, true]
        : selectableProviderOptionChoices(descriptor).map((choice) => choice.id),
    ...(defaultValue === undefined ? {} : { default: defaultValue }),
  };
}

const ACP_DRIVER_KIND = ProviderDriverKind.make("acpRegistry");

const advertisedModel = (provider: ServerProvider, model: string) =>
  provider.models.find((candidate) => candidate.slug === model) ??
  provider.models.find((candidate) =>
    candidate.aliases?.some((alias) => alias.toLowerCase() === model.toLowerCase()),
  );

/** Antigravity 1.3 IDs append the thinking level (`gemini-3.8-flash-high`); the agent still accepts them. */
function antigravitySuffixedModel(provider: ServerProvider, model: string) {
  if (provider.driver !== "antigravity" || advertisedModel(provider, model)) return;
  const separator = model.lastIndexOf("-");
  if (separator === -1) return;
  const family = model.slice(0, separator);
  const value = model.slice(separator + 1);
  const thinking = provider.models
    .find((candidate) => candidate.slug === family)
    ?.capabilities?.optionDescriptors?.find(
      (descriptor) => descriptor.type === "select" && descriptor.role === "reasoning",
    );
  if (thinking?.type === "select" && thinking.options.some((choice) => choice.id === value)) {
    return { model: family, thinking: { id: thinking.id, value } };
  }
}

/** A folder's own provider config can add models that only its workspace snapshot lists. */
export const withWorkspaceModels = (
  providers: ReadonlyArray<ServerProvider>,
  cwd: string | undefined,
): ReadonlyArray<ServerProvider> =>
  cwd === undefined
    ? providers
    : providers.map((provider) => {
        const models = provider.workspaceSnapshots?.find(
          (snapshot) => snapshot.cwd === cwd,
        )?.models;
        return models === undefined ? provider : { ...provider, models };
      });

/** The selection for work an agent starts on a model it named or took from the project's default. */
export function agentStartedSelection(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  cwd: string | undefined,
): ModelSelection {
  const provider = withWorkspaceModels(providers, cwd).find(
    ({ instanceId }) => instanceId === selection.instanceId,
  );
  const descriptors =
    provider && advertisedModel(provider, selection.model)?.capabilities?.optionDescriptors;
  const options = withoutUnrequestedFastTier(
    withLegacyFastMode(selection.options, descriptors),
    descriptors,
  );
  return options === undefined ? selection : { ...selection, options };
}

const withV = (version: string) => (version.startsWith("v") ? version : `v${version}`);

/**
 * On the generic ACP driver an unlisted model can belong to the catalog another picked option
 * switches to (an agent's provider choice). Returns the listed model whose descriptors offer that
 * switch; the ACP session checks the model against the catalog the agent advertises after applying
 * it. Other drivers hand an unknown slug straight to their CLI, so they keep the up-front refusal.
 */
export const modelCatalogSwitchedByOptions = (
  provider: ServerProvider,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
) => {
  if (
    provider.driver !== ACP_DRIVER_KIND ||
    options === undefined ||
    advertisedModel(provider, model) !== undefined
  ) {
    return undefined;
  }
  return provider.models.find((candidate) =>
    options.some((selection) => {
      const descriptor = candidate.capabilities?.optionDescriptors?.find(
        (entry) => entry.id === selection.id,
      );
      return (
        descriptor?.type === "select" &&
        descriptor.role === undefined &&
        descriptor.currentValue !== selection.value &&
        descriptor.options.some((choice) => choice.id === selection.value)
      );
    }),
  );
};

/** A provider that lists no models accepts any slug. */
export const requireAdvertisedModel = (provider: ServerProvider, model: string) => {
  if (provider.models.length === 0 || advertisedModel(provider, model) !== undefined) {
    return Effect.void;
  }
  const updateRequired = provider.updateRequiredModels?.find(
    (candidate) => candidate.slug === model,
  );
  const detectedVersion = provider.installedVersion ?? provider.version;
  return Effect.fail(
    failure(
      "model_unavailable",
      updateRequired === undefined
        ? `Model ${model} is not advertised by provider ${provider.instanceId}. ${advertisedModelsHint(provider.models, model)}`
        : `Model ${model} needs provider ${provider.instanceId} at ${withV(updateRequired.minVersion)} or newer, but the detected CLI is ${detectedVersion === null ? "an unknown version" : withV(detectedVersion)}. Ask the user to update it or point the provider's binary path at a newer install.`,
    ),
  );
};

function providerConstraints(
  provider: ServerProvider | undefined,
  supportsOrchestrationV2: boolean,
): ReadonlyArray<string> {
  const constraints: Array<string> = [];
  if (!supportsOrchestrationV2) {
    constraints.push("No V2 provider adapter is registered.");
  }
  if (provider === undefined) return constraints;
  if (!isProviderAvailable(provider)) {
    constraints.push(provider.unavailableReason ?? "Provider driver is unavailable.");
  }
  if (!provider.enabled) {
    constraints.push("Provider instance is disabled.");
    // Disabled snapshots contain placeholders for installation, health, and auth.
    return constraints;
  }
  if (!provider.installed) constraints.push("Provider executable is not installed.");
  if (provider.status === "error" || provider.status === "disabled") {
    constraints.push(provider.message ?? `Provider status is ${provider.status}.`);
  }
  if (provider.auth.status === "unauthenticated") {
    constraints.push("Provider is not authenticated.");
  }
  return constraints;
}

interface ResolvedMcpDelegationProfile {
  readonly id: string;
  readonly slug?: string;
  readonly name: string;
  readonly description?: string;
  readonly prompt?: string;
  readonly environmentId?: EnvironmentId;
  readonly modelSelection?: ModelSelection;
  readonly inheritsParentModel: boolean;
}

function matchDelegationProfile(
  settings: ServerSettingsValues,
  parentInstanceId: ProviderInstanceId,
  profile: string,
): ResolvedMcpDelegationProfile | undefined {
  const mcpProfiles = collectMcpDelegationProfiles(settings, parentInstanceId);
  const requested = profile.toLowerCase();
  return (
    mcpProfiles.find((entry) => entry.id === profile) ??
    mcpProfiles.find((entry) => entry.slug?.toLowerCase() === requested) ??
    mcpProfiles.find((entry) => delegationProfileSlug(entry).toLowerCase() === requested) ??
    mcpProfiles.find((entry) => entry.name.toLowerCase() === requested)
  );
}

/**
 * Expands the parent provider's configured subagent tiers (or its implicit single default tier)
 * together with global MCP-enabled profiles so callers see only relevant choices.
 */
function collectMcpDelegationProfiles(
  settings: {
    readonly subagentDelegationMode?: "mcp" | "native";
    readonly delegationProfiles: ReadonlyArray<DelegationProfile>;
  },
  parentInstanceId: ServerProvider["instanceId"] | undefined,
): ReadonlyArray<ResolvedMcpDelegationProfile> {
  const result: ResolvedMcpDelegationProfile[] = [];
  if (parentInstanceId !== undefined && settings.subagentDelegationMode !== "native") {
    const savedProviderProfile = settings.delegationProfiles.find(
      (entry) => entry.providerInstanceId === parentInstanceId,
    );
    const providerProfile =
      savedProviderProfile ??
      createDefaultProviderDelegationProfile({ instanceId: parentInstanceId });
    if (providerProfile.capabilities?.mcpDelegate !== false) {
      for (const tier of providerProfile.tiers ?? []) {
        result.push({
          id: `${providerProfile.id}:${tier.id}`,
          slug: tier.slug,
          name: tier.name,
          ...(tier.description === undefined ? {} : { description: tier.description }),
          ...(tier.prompt === undefined ? {} : { prompt: tier.prompt }),
          ...(tier.environmentId === undefined ? {} : { environmentId: tier.environmentId }),
          ...(tier.modelSelection === undefined
            ? { inheritsParentModel: true }
            : { modelSelection: tier.modelSelection, inheritsParentModel: false }),
        });
      }
    }
  }
  for (const entry of settings.delegationProfiles) {
    if (entry.providerInstanceId !== undefined) continue;
    if (entry.capabilities?.mcpDelegate === false) continue;
    result.push({
      id: entry.id,
      ...(entry.slug === undefined ? {} : { slug: entry.slug }),
      name: entry.name,
      ...(entry.description === undefined ? {} : { description: entry.description }),
      ...(entry.prompt === undefined ? {} : { prompt: entry.prompt }),
      ...(entry.environmentId === undefined ? {} : { environmentId: entry.environmentId }),
      ...(entry.modelSelection === undefined
        ? { inheritsParentModel: true }
        : { modelSelection: entry.modelSelection, inheritsParentModel: false }),
    });
  }
  return result;
}

/**
 * The provider and selection an MCP delegation profile resolves to in a project, or `undefined`
 * when it cannot run. Capability listings and unknown-profile errors share this so neither
 * advertises a profile that `delegate_task` would then reject.
 */
function availableDelegationProfileTarget(
  profile: ResolvedMcpDelegationProfile,
  providers: ReadonlyArray<ServerProvider>,
  settings: Parameters<typeof resolveProjectProviderInstanceEnabled>[0],
  orchestrationCapableInstanceIds: ReadonlySet<ServerProvider["instanceId"]>,
  projectId: ProjectId | undefined,
  inherited: ModelSelection | undefined,
  quota: {
    readonly usageLimitSources: UsageLimitSourceSnapshots;
    readonly now: number;
  },
): { readonly provider: ServerProvider; readonly selection: ModelSelection } | undefined {
  const selection = profile.modelSelection ?? inherited;
  if (selection === undefined) return undefined;
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  if (provider === undefined) return undefined;
  if (
    projectId !== undefined &&
    !resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId)
  )
    return undefined;
  if (
    providerConstraints(provider, orchestrationCapableInstanceIds.has(provider.instanceId)).length >
    0
  )
    return undefined;
  if (
    !profile.inheritsParentModel &&
    !provider.models.some((model) => model.slug === selection.model)
  ) {
    return undefined;
  }
  if (
    exhaustedProviderQuota({
      provider,
      model: selection.model,
      usageLimitSources: quota.usageLimitSources,
      now: quota.now,
    }) !== undefined
  ) {
    return undefined;
  }
  return { provider, selection };
}

/**
 * Older persisted selections, or a profile inherited onto another model, can still hold an option
 * the model no longer declares or a value it no longer accepts. Inherited values are advisory and
 * dropped; explicit values stay strict in `validateModelOptions`.
 */
function knownOptions(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (options === undefined || descriptors === undefined) return options;
  return options.filter((option) => invalidOptionSelections([option], descriptors).length === 0);
}

const selectsModel = (selection: ModelSelection, provider: ServerProvider, model: string) =>
  selection.instanceId === provider.instanceId &&
  (advertisedModel(provider, selection.model)?.slug ?? selection.model) ===
    (advertisedModel(provider, model)?.slug ?? model);

/**
 * The options the user saved with their default or fallback model, when an agent starts work on that
 * model. An agent's own mode is left out: a saved one must not widen what that work may do.
 */
export function savedModelOptions(
  settings: ServerSettingsValues,
  provider: ServerProvider,
  model: string,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  const saved = [
    resolveVirtualModel(settings, settings.defaultModelSelection),
    resolveVirtualModel(settings, settings.fallbackModelSelection),
  ].find((selection) => selection !== null && selectsModel(selection, provider, model));
  const descriptors = advertisedModel(provider, model)?.capabilities?.optionDescriptors;
  return withoutAgentModePicks(
    knownOptions(
      withLegacyFastMode(withLegacyUltracodeEffort(descriptors, saved?.options), descriptors),
      descriptors,
    ),
    descriptors ?? [],
  );
}

/** Skip checks without descriptors; reject duplicate IDs because consumers disagree on precedence. */
function invalidOptionSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const seen = new Set<string>();
  for (const selection of selections) {
    if (seen.has(selection.id)) {
      problems.push(`Option ${selection.id} was specified more than once.`);
      continue;
    }
    seen.add(selection.id);
    if (descriptors === undefined) continue;
    const descriptor = descriptors.find((candidate) => candidate.id === selection.id);
    if (descriptor === undefined) {
      const known = descriptors.map((candidate) => candidate.id).join(", ");
      problems.push(`Unknown option ${selection.id}; supported options: ${known || "none"}.`);
      continue;
    }
    if (descriptor.type === "boolean" && typeof selection.value !== "boolean") {
      problems.push(`Option ${selection.id} expects a boolean value.`);
      continue;
    }
    if (
      descriptor.type === "select" &&
      !descriptor.options.some((choice) => choice.id === selection.value)
    ) {
      const choices = selectableProviderOptionChoices(descriptor)
        .map((choice) => choice.id)
        .join(", ");
      problems.push(`Option ${selection.id} must be one of: ${choices}.`);
    }
  }
  return problems;
}

/** Validate and normalize requested options against the model's advertised option descriptors. */
export const validateModelOptions = (
  provider: ServerProvider,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptorModel: ServerProviderModel | undefined = advertisedModel(provider, model),
): Effect.Effect<ReadonlyArray<ProviderOptionSelection> | undefined, OrchestratorMcpFailure> => {
  const descriptors = descriptorModel?.capabilities?.optionDescriptors;
  const normalized = withLegacyUltracodeEffort(descriptors, options);
  if (normalized === undefined) return Effect.undefined;
  const invalid = invalidOptionSelections(normalized, descriptors);
  return invalid.length > 0
    ? Effect.fail(
        failure(
          "invalid_request",
          `Model ${model} on provider ${provider.instanceId} rejected options: ${invalid.join(" ")}`,
        ),
      )
    : Effect.succeed(normalized);
};

function taskStatusForRun(
  run: Pick<OrchestrationV2Run, "status" | "restartCancelledBackgroundWork"> | undefined,
): OrchestratorMcpDelegateTaskResult["status"] {
  switch (run === undefined ? undefined : runOutcome(run)) {
    case "queued":
      return "queued";
    case "starting":
      return "starting";
    case "waiting":
      return "waiting";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "rolled_back":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    case "preparing":
    case "running":
    case undefined:
      return "running";
  }
}

function delegatedTaskRun(
  childProjection: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
  task: OrchestrationV2Subagent,
): OrchestrationV2Run | undefined {
  const taskRun = childProjection.runs.find((run) => run.delegatedTaskId === task.id);
  if (taskRun !== undefined) return taskRun;
  const spawnTransfer = childProjection.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_spawn" &&
      transfer.sourceThreadId === task.threadId &&
      transfer.targetThreadId === task.childThreadId,
  );
  if (spawnTransfer === undefined) {
    return childProjection.runs[0];
  }
  return spawnTransfer.targetRunId === null
    ? undefined
    : childProjection.runs.find((run) => run.id === spawnTransfer.targetRunId);
}

function delegatedTaskWork(
  child: Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "messages" | "contextTransfers" | "subagents" | "providerThreads"
  >,
  task: OrchestrationV2Subagent,
  limitedRunIds: ReadonlySet<RunId>,
) {
  const childRun = delegatedTaskRun(child, task);
  const progress = delegatedTaskProgress(child, {
    unsettled: task.result === null && task.cancelledRunId === undefined,
    limitedRunIds,
  });
  const followupRuns =
    childRun?.delegatedTaskId === task.id ? delegatedTaskRuns(child, task.id) : undefined;
  const taskResultRun =
    followupRuns === undefined
      ? progress.resultRun
      : delegatedTaskResultRun(
          followupRuns,
          task.cancelledRunId === undefined ? child.messages : [],
          limitedRunIds,
        );
  return { childRun, progress, followupRuns, taskResultRun };
}

/** A peer's follow-up wakes the parent only once the parent or the user wrote into its runs. */
function followupWakesParent(
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  task: OrchestrationV2Subagent,
): boolean {
  const runIds = new Set(delegatedTaskRuns(child, task.id).map((run) => run.id));
  return parentJoinedFollowup(
    child.messages.filter((message) => message.runId !== null && runIds.has(message.runId)),
    task.threadId,
  );
}

function hasPendingChildRuns(
  childProjection: Pick<OrchestrationV2ThreadProjection, "runs">,
  delegatedRun: OrchestrationV2Run | undefined,
  limitedRunIds: ReadonlySet<RunId>,
): boolean {
  return childProjection.runs.some(
    (run) =>
      !ThreadManagementService.isTerminalRunStatus(run.status) &&
      !(run.status === "queued" && (run.queueHeld === true || limitedRunIds.has(run.id))) &&
      (delegatedRun === undefined || run.ordinal > delegatedRun.ordinal),
  );
}

function isTerminalTaskStatus(
  status: OrchestratorMcpDelegateTaskResult["status"],
): status is TerminalTaskStatus {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

function endsTaskWait(result: OrchestratorMcpDelegateTaskResult): boolean {
  return (
    result.hasPendingQuestion ||
    result.pendingApproval !== null ||
    isTerminalTaskStatus(result.status)
  );
}

const isApprovalRequestKind = Schema.is(ProviderRequestKind);

function pendingTaskApproval(
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "nodes" | "runtimeRequests">,
  taskId: NodeId,
  originalRun: OrchestrationV2Run | undefined,
) {
  const taskRunIds = new Set(
    child.runs
      .filter(
        (run) =>
          !ThreadManagementService.isTerminalRunStatus(run.status) &&
          (run.delegatedTaskId === taskId ||
            // Legacy tasks own only their original run, not later turns in the child thread.
            (run.delegatedTaskId === undefined && run.id === originalRun?.id)),
      )
      .map((run) => run.id),
  );
  let approval: OrchestratorMcpDelegateTaskResult["pendingApproval"] = null;
  let oldestCreatedAt = Infinity;
  for (const request of child.runtimeRequests) {
    if (
      request.status !== "pending" ||
      request.responseCapability.type !== "live" ||
      !isApprovalRequestKind(request.kind)
    ) {
      continue;
    }
    const runId = child.nodes.find((node) => node.id === request.nodeId)?.runId;
    if (runId === undefined || runId === null || !taskRunIds.has(runId)) continue;
    const createdAt = DateTime.toEpochMillis(request.createdAt);
    if (createdAt < oldestCreatedAt) {
      oldestCreatedAt = createdAt;
      approval = { requestId: request.id, kind: request.kind, runId };
    }
  }
  return approval;
}

/** Every task `directAppOwnedChildTasks` can return, so callers load only those. */
function directChildTaskIds(
  target: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  returnedRunIds: ReadonlySet<RunId | null>,
): ReadonlyArray<NodeId> {
  const ids = new Set<NodeId>();
  if (target.thread.forkedFrom?.type === "node") ids.add(target.thread.forkedFrom.nodeId);
  for (const run of target.runs) {
    if (returnedRunIds.has(run.id) && run.delegatedTaskId !== undefined) {
      ids.add(run.delegatedTaskId);
    }
  }
  return [...ids];
}

function directAppOwnedChildTasks(
  parent: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">,
  target: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  returnedRunIds: ReadonlySet<RunId | null>,
): ReadonlyArray<OrchestrationV2Subagent> {
  const original = parent.subagents.find(
    (task) =>
      task.origin === "app_owned" &&
      task.threadId === parent.thread.id &&
      task.id ===
        (target.thread.forkedFrom?.type === "node" ? target.thread.forkedFrom.nodeId : undefined) &&
      task.childThreadId === target.thread.id,
  );
  const taskIds = new Set(
    target.runs
      .filter((run) => returnedRunIds.has(run.id))
      .map((run) => run.delegatedTaskId ?? original?.id),
  );
  return parent.subagents.filter(
    (task) =>
      taskIds.has(task.id) &&
      task.origin === "app_owned" &&
      task.childThreadId === target.thread.id,
  );
}

// The child's transfers include the results it sent, so the parent's transfers are never read.
function taskResultTransfer(
  parentThreadId: ThreadId,
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
  task: OrchestrationV2Subagent,
) {
  const originalRun = delegatedTaskRun(child, task);
  const resultRunIds = new Set(
    child.runs
      .filter(
        (run) =>
          run.delegatedTaskId === task.id ||
          (originalRun?.delegatedTaskId === undefined && run.delegatedTaskId === undefined),
      )
      .map((run) => run.id),
  );
  if (originalRun !== undefined) resultRunIds.add(originalRun.id);
  return child.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_result" &&
      transfer.sourceThreadId === task.childThreadId &&
      transfer.targetThreadId === parentThreadId &&
      ((transfer.sourcePoint.runId !== undefined && resultRunIds.has(transfer.sourcePoint.runId)) ||
        (transfer.sourcePoint.runId === undefined && originalRun?.delegatedTaskId === undefined)),
  );
}

function pageIncludesTerminalTaskResult(input: {
  readonly items: ReadonlyArray<OrchestratorMcpThreadTimelineItem>;
  readonly run: OrchestrationV2Run;
  readonly target: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "messages" | "turnItems" | "providerTurns"
  >;
}): boolean {
  const result = subagentResultForRun(input.target, input.run);
  if (result.messageId === null && result.turnItemId === null) return false;

  const onPage = (matches: (item: OrchestratorMcpThreadTimelineItem) => boolean) =>
    input.items.some(
      (item) =>
        item.sourceThreadId === input.target.thread.id &&
        matches(item) &&
        item.text !== null &&
        !item.textTruncated,
    );
  // The result ends with the stop reason, so the page shows it only when it has both.
  const notice = subagentStopNotice(input.target, input.run);
  return (
    onPage(
      (item) =>
        (result.turnItemId !== null && item.itemId === result.turnItemId) ||
        (result.messageId !== null &&
          item.type === "assistant_message" &&
          item.messageId === result.messageId),
    ) &&
    (notice === undefined || onPage((item) => item.itemId === notice.id))
  );
}

function latestTerminalResultRun(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
  delegatedRun: OrchestrationV2Run | undefined,
  awaitingContinuationRun: OrchestrationV2Run | undefined,
): OrchestrationV2Run | undefined {
  const monitorRunIds = monitorUpdateRunIds(projection.messages, projection.runs);
  // A restart-cut run, and each cut run before it in the chain, has no outcome while a
  // continuation is pending, live, or ran to a result.
  const runsById = new Map(projection.runs.map((run) => [run.id, run]));
  const supersededRunIds = new Set<RunId>();
  const supersede = (runId: RunId | undefined) => {
    let id = runId;
    while (id !== undefined && !supersededRunIds.has(id)) {
      supersededRunIds.add(id);
      id = runsById.get(id)?.restartContinuationOfRunId;
    }
  };
  supersede(awaitingContinuationRun?.id);
  for (const run of projection.runs) {
    if (
      !ThreadManagementService.isTerminalRunStatus(run.status) ||
      (run.status !== "rolled_back" && run.startedAt !== null)
    )
      supersede(run.restartContinuationOfRunId);
  }
  return projection.runs
    .filter(
      (run) =>
        ThreadManagementService.isTerminalRunStatus(run.status) &&
        !monitorRunIds.has(run.id) &&
        !supersededRunIds.has(run.id) &&
        run.status !== "rolled_back" &&
        (run.id === delegatedRun?.id || run.startedAt !== null),
    )
    .reduce<OrchestrationV2Run | undefined>(
      (latest, run) => (latest === undefined || runRanAfter(run, latest) ? run : latest),
      undefined,
    );
}

function canExposeTaskRunResult(run: OrchestrationV2Run | undefined): run is OrchestrationV2Run {
  return (
    run !== undefined && run.status !== "rolled_back" && isTerminalTaskStatus(taskStatusForRun(run))
  );
}

function stablePart(value: string): string {
  return encodeURIComponent(value);
}

function stableCommandId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly operation: string;
  readonly index?: number;
}): CommandId {
  return CommandId.make(
    [
      "command",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.operation),
      stablePart(input.requestKey),
      ...(input.index === undefined ? [] : [String(input.index)]),
    ].join(":"),
  );
}

function stableThreadId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly index: number;
}): ThreadId {
  return ThreadId.make(
    [
      "thread",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.requestKey),
      String(input.index),
    ].join(":"),
  );
}

function stableMessageId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly index: number;
}): MessageId {
  return MessageId.make(
    [
      "message",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.requestKey),
      String(input.index),
    ].join(":"),
  );
}

function stableOperationMessageId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly operation: string;
}): MessageId {
  return MessageId.make(
    [
      "message",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.operation),
      stablePart(input.requestKey),
    ].join(":"),
  );
}

function threadTitle(input: {
  readonly parentTitle: string;
  readonly prompt: string | undefined;
  readonly title: string | undefined;
  readonly index: number;
}): string {
  const detail =
    firstLineTitle(input.title) ||
    input.prompt
      ?.trim()
      .split(/[\r\n\u2028\u2029]/, 1)[0]
      ?.trim();
  if (!detail) return placeholderThreadTitle(input.parentTitle, input.index);
  if (detail.length <= 80) return detail;
  const kept: string[] = [];
  let length = 0;
  let next = "";
  for (const { segment } of titleGraphemes.segment(detail)) {
    if (length + segment.length > 77) {
      next = segment;
      break;
    }
    kept.push(segment);
    length += segment.length;
  }
  // Segmenter splits some dependent vowel signs (Myanmar ါ) off their letter; drop the letter too.
  while (kept.length > 0 && /^\p{M}/u.test(next)) next = kept.pop() ?? "";
  return `${kept.join("")}...`;
}

function threadSettlement(
  thread: Pick<OrchestrationV2ThreadShell, "settledOverride" | "settledAt">,
): Pick<OrchestratorMcpThreadListItem, "settled" | "settledAt"> {
  const settled = thread.settledOverride === "settled";
  return {
    settled,
    settledAt: settled && thread.settledAt !== null ? DateTime.formatIso(thread.settledAt) : null,
  };
}

function threadSnooze(
  thread: Parameters<typeof isSnoozed>[0],
  nowMs: number,
): Pick<OrchestratorMcpThreadListItem, "snoozed" | "snoozedUntil"> {
  const snoozed = isSnoozed(thread, nowMs);
  return {
    snoozed,
    snoozedUntil:
      snoozed && thread.snoozedUntil != null ? DateTime.formatIso(thread.snoozedUntil) : null,
  };
}

// Providers report whole shell commands here; uncut, one row can outgrow THREAD_RESULT_MAX_BYTES.
function backgroundTaskDescription(description: string): string {
  if (description.length <= DEFAULT_THREAD_ITEM_MAX_CHARS) return description;
  return `${graphemePrefix(description, DEFAULT_THREAD_ITEM_MAX_CHARS - 3).trimEnd()}...`;
}

// Provider-internal links (parentTaskId, providerInstanceId) stay out of agent results.
function threadBackgroundWork(
  thread: Pick<OrchestrationV2ThreadShell, "blockedOnThreadWait" | "pendingBackgroundTasks">,
): Required<Pick<OrchestratorMcpThreadListItem, "blockedOnThreadWait" | "pendingBackgroundTasks">> {
  return {
    blockedOnThreadWait: thread.blockedOnThreadWait === true,
    pendingBackgroundTasks: (thread.pendingBackgroundTasks ?? []).map((task) => ({
      taskId: task.taskId,
      kind: task.kind,
      ...(task.description === undefined
        ? {}
        : { description: backgroundTaskDescription(task.description) }),
      ...(task.awaited === undefined ? {} : { awaited: task.awaited }),
      ...(task.kind === "subagent" && task.childThreadId !== undefined
        ? { childThreadId: task.childThreadId }
        : {}),
    })),
  };
}

function threadPullRequests(
  links: OrchestrationV2ThreadShell["pullRequests"],
  includeLinks = true,
): Pick<
  OrchestratorMcpThreadListItem,
  "pullRequests" | "pullRequestCount" | "openPullRequestCount"
> {
  const visible = visibleThreadPullRequests(links ?? []);
  if (!includeLinks) return { pullRequestCount: visible.length };
  const open = visible.filter(
    (link) => link.snapshot?.state !== "merged" && link.snapshot?.state !== "closed",
  );
  return {
    pullRequests: open
      .toSorted(
        (left, right) =>
          Number(right.watch !== undefined) - Number(left.watch !== undefined) ||
          threadPullRequestUpdatedAtMs(right) - threadPullRequestUpdatedAtMs(left),
      )
      .slice(0, THREAD_PULL_REQUEST_PREVIEW_LIMIT)
      .map((link) => ({
        host: normalizeThreadPullRequestKey(link).host,
        repository: link.repository,
        number: link.number,
        url: link.url,
        source: link.source,
        state: link.snapshot?.state ?? null,
        watching: link.watch !== undefined,
        watchStartedAt: link.watch?.startedAt ?? null,
      })),
    pullRequestCount: visible.length,
    openPullRequestCount: open.length,
  };
}

// Awaited background work keeps a thread live after its turn ends, as auto-settle and the sidebar treat it.
function threadStatus(shell: OrchestrationV2ThreadShell): OrchestratorMcpThreadListItem["status"] {
  if (shell.activityRunStatus != null) return shell.activityRunStatus;
  if (shell.status === "failed") return shell.status;
  return backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? [])
    ? "waiting"
    : shell.status;
}

const LIVE_LISTED_THREAD_STATUSES: ReadonlySet<OrchestratorMcpThreadListItem["status"]> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

function listItemFromShell(
  scope: McpInvocationScope,
  shell: OrchestrationV2ThreadShell,
  nowMs: number,
): OrchestratorMcpThreadListItem {
  return {
    threadId: shell.id,
    projectId: shell.projectId,
    title: shell.title,
    link: threadLinkFor(scope, shell.id, shell.title),
    createdBy: shell.createdBy,
    creationSource: shell.creationSource,
    status: threadStatus(shell),
    latestRunId: shell.latestRunId,
    providerInstanceId: shell.modelSelection.instanceId,
    model: shell.modelSelection.model,
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
    linkedPullRequest: shell.linkedPullRequest ?? null,
    ...threadPullRequests(shell.pullRequests),
    ...threadSettlement(shell),
    ...threadSnooze(shell, nowMs),
    pinned: shell.pinnedAt != null,
    ...threadBackgroundWork(shell),
    waitingForInput: shell.pendingRuntimeRequest !== null,
    parentThreadId: shell.lineage.parentThreadId,
    relationshipToParent: shell.lineage.relationshipToParent,
    ...orchestratorMcpThreadReadOnly(shell),
    ...(shell.delegatedFrom == null ? {} : { delegatedFrom: shell.delegatedFrom }),
    ...(shell.archivedAt == null ? {} : { archivedAt: DateTime.formatIso(shell.archivedAt) }),
    itemCount: shell.visibleItemCount,
    createdAt: DateTime.formatIso(shell.createdAt),
    updatedAt: DateTime.formatIso(shell.updatedAt),
  };
}

const withoutUnset = <T extends object>(fields: T) =>
  Object.fromEntries(
    Object.entries(fields).filter(
      ([, value]) => Boolean(value) && !(Array.isArray(value) && value.length === 0),
    ),
  ) as Partial<T>;

/**
 * A listed thread for the caller. Only a thread's agent gets the short row: the CLI and linked
 * environments can run an older version, whose schema needs every field.
 */
export function threadListRowFor(
  scope: Pick<McpInvocationScope, "thread">,
  listedProjectId: ProjectId | null,
  item: OrchestratorMcpThreadListRow,
): OrchestratorMcpThreadListRow {
  if (scope.thread === undefined) return item;
  const {
    projectId,
    latestRunId: _latestRunId,
    interactionMode,
    linkedPullRequest,
    pullRequests,
    pullRequestCount,
    openPullRequestCount,
    settled: _settled,
    snoozed: _snoozed,
    pinned,
    blockedOnThreadWait,
    pendingBackgroundTasks,
    waitingForInput,
    parentThreadId,
    relationshipToParent,
    ...row
  } = item;
  return {
    ...row,
    ...(projectId === listedProjectId ? {} : { projectId }),
    ...(interactionMode === "default" ? {} : { interactionMode }),
    ...withoutUnset({
      linkedPullRequest,
      pullRequests,
      pullRequestCount,
      openPullRequestCount,
      pinned,
      blockedOnThreadWait,
      pendingBackgroundTasks,
      waitingForInput,
      parentThreadId,
      relationshipToParent,
    }),
  };
}

function agentReadItem(
  threadId: ThreadId,
  {
    visibility,
    sourceThreadId,
    messageId,
    createdBy,
    creationSource,
    status,
    title,
    text,
    textTruncated,
    ...item
  }: OrchestratorMcpThreadReadItem,
): OrchestratorMcpThreadReadItem {
  return {
    ...item,
    ...(visibility === "local" ? {} : { visibility }),
    ...(sourceThreadId === threadId ? {} : { sourceThreadId }),
    ...(status === "completed" ? {} : { status }),
    ...(text === undefined ? {} : { text }),
    ...withoutUnset({ messageId, createdBy, creationSource, title, textTruncated }),
  };
}

/**
 * A thread read for the caller. As for {@link threadListRowFor}, only a thread's agent gets the
 * short one. A forward read that reaches the end keeps the thread's details: agents catch up on a
 * running thread that way.
 */
export function threadReadPageFor(
  scope: Pick<McpInvocationScope, "thread">,
  input: Pick<OrchestratorMcpThreadReadInput, "itemId" | "afterPosition" | "beforePosition">,
  read: OrchestratorMcpThreadReadPage,
): OrchestratorMcpThreadReadPage {
  if (scope.thread === undefined) return read;
  const { threadId, title, link, itemCount = 0 } = read.thread;
  const laterPage =
    input.itemId !== undefined ||
    (input.beforePosition === undefined
      ? (input.afterPosition ?? -1) >= 0 && read.hasMore
      : input.beforePosition < itemCount);
  return {
    ...read,
    thread: laterPage ? { threadId, title, ...(link === undefined ? {} : { link }) } : read.thread,
    items: read.items.map((item) => agentReadItem(threadId, item)),
  };
}

function detailActiveRunId(
  shell: OrchestrationV2ThreadShell,
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
): RunId | null {
  if (shell.activeRunId !== null) return shell.activeRunId;
  if (shell.activityRunStatus !== "waiting") return null;
  if (shell.status === "waiting") return shell.latestRunId;
  return (
    projection.runs
      .filter((run) => run.status === "waiting")
      .toSorted((left, right) => right.ordinal - left.ordinal)[0]?.id ?? null
  );
}

function threadDetailPullRequests(
  links: OrchestrationV2ThreadShell["pullRequests"],
  firstPage: boolean,
): Pick<OrchestratorMcpThreadDetail, "pullRequests" | "pullRequestCount" | "openPullRequestCount"> {
  const summary = threadPullRequests(links, firstPage);
  if ((summary.pullRequestCount ?? 0) === 0) return {};
  if (!firstPage || (summary.openPullRequestCount ?? 0) === 0) {
    return { pullRequestCount: summary.pullRequestCount };
  }
  return summary;
}

function threadDetail(
  scope: McpInvocationScope,
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "runtimeRequests" | "providerTurns"
  >,
  runCount: number,
  itemCount: number,
  shell: OrchestrationV2ThreadShell,
  nowMs: number,
  firstPage: boolean,
): OrchestratorMcpThreadDetail {
  const pendingQuestionRequestIds = liveQuestionRequestIds(projection);
  const backgroundWork = threadBackgroundWork(shell);
  const pendingBackgroundTasks = backgroundWork.pendingBackgroundTasks ?? [];
  return {
    threadId: projection.thread.id,
    projectId: projection.thread.projectId,
    title: projection.thread.title,
    link: threadLinkFor(scope, projection.thread.id, projection.thread.title),
    createdBy: projection.thread.createdBy,
    creationSource: projection.thread.creationSource,
    status: threadStatus(shell),
    latestRunId: shell.latestRunId,
    ...(shell.lastErrorClass == null ? {} : { lastErrorClass: shell.lastErrorClass }),
    ...(shell.usageLimitResetAt == null ? {} : { usageLimitResetAt: shell.usageLimitResetAt }),
    activeRunId: detailActiveRunId(shell, projection),
    providerInstanceId: projection.thread.modelSelection.instanceId,
    model: projection.thread.modelSelection.model,
    runtimeMode: projection.thread.runtimeMode,
    interactionMode: projection.thread.interactionMode,
    linkedPullRequest: projection.thread.linkedPullRequest ?? null,
    ...threadDetailPullRequests(projection.thread.pullRequests, firstPage),
    titleRegeneration:
      projection.thread.titleRegeneration === undefined ||
      projection.thread.titleRegeneration === null
        ? null
        : {
            requestId: projection.thread.titleRegeneration.requestId,
            startedAt: DateTime.formatIso(projection.thread.titleRegeneration.startedAt),
          },
    ...(projection.thread.lastTitleRegeneration == null
      ? {}
      : {
          lastTitleRegeneration: {
            ...projection.thread.lastTitleRegeneration,
            completedAt: DateTime.formatIso(projection.thread.lastTitleRegeneration.completedAt),
          },
        }),
    branch: projection.thread.branch,
    worktreePath: projection.thread.worktreePath,
    parentThreadId: projection.thread.lineage.parentThreadId,
    relationshipToParent: projection.thread.lineage.relationshipToParent,
    ...orchestratorMcpThreadReadOnly(projection.thread),
    ...(projection.thread.delegatedFrom == null
      ? {}
      : { delegatedFrom: projection.thread.delegatedFrom }),
    runCount,
    itemCount,
    pendingRequestCount: projection.runtimeRequests.filter(
      (request) => request.status === "pending",
    ).length,
    ...(pendingQuestionRequestIds.length === 0 ? {} : { pendingQuestionRequestIds }),
    archived: projection.thread.archivedAt !== null,
    ...threadSettlement(projection.thread),
    ...threadSnooze(shell, nowMs),
    ...(shell.pinnedAt != null ? { pinned: true } : {}),
    ...(backgroundWork.blockedOnThreadWait ? { blockedOnThreadWait: true } : {}),
    ...(pendingBackgroundTasks.length === 0 ? {} : { pendingBackgroundTasks }),
    createdAt: DateTime.formatIso(projection.thread.createdAt),
    updatedAt: DateTime.formatIso(projection.thread.updatedAt),
  };
}

function runExecutedModel(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns">,
  run: Pick<OrchestrationV2Run, "activeAttemptId"> | undefined,
): string | null {
  return run === undefined
    ? null
    : (latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId)?.model ?? null);
}

function threadRun(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns">,
  run: OrchestrationV2Run,
): OrchestratorMcpThreadRun {
  const executedModel = runExecutedModel(projection, run);
  return {
    runId: run.id,
    ordinal: run.ordinal,
    status: run.status,
    providerInstanceId: run.modelSelection.instanceId,
    model: run.modelSelection.model,
    ...(executedModel === null ? {} : { executedModel }),
    requestedAt: DateTime.formatIso(run.requestedAt),
    startedAt: run.startedAt === null ? null : DateTime.formatIso(run.startedAt),
    completedAt: run.completedAt === null ? null : DateTime.formatIso(run.completedAt),
  };
}

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

// Thread reads show a webhook's signing secret as withheld.

const asRecord = (value: unknown) =>
  typeof value === "object" && value !== null ? (value as Readonly<Record<string, unknown>>) : null;

function withoutWebhookSigningSecret(toolInput: unknown): unknown {
  const input = asRecord(toolInput);
  const schedule = asRecord(input?.schedule);
  const signature = asRecord(schedule?.signature);
  if (typeof signature?.secret !== "string") return toolInput;
  return { ...input, schedule: { ...schedule, signature: { ...signature, secret: WITHHELD } } };
}

function turnItemText(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "notification":
      return [item.summary, item.detail].filter((part) => part !== undefined).join("\n");
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return item.text;
    case "proposed_plan":
      return item.markdown;
    case "todo_list":
      return [item.explanation, ...item.steps.map((step) => `[${step.status}] ${step.text}`)]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "user_input_request": {
      if (item.questionAnswer === undefined) return jsonText(item.questions);
      const attachmentsByQuestionId = Object.fromEntries(
        Object.entries(item.questionAnswer.attachmentsByQuestionId).flatMap(
          ([questionId, attachments]) =>
            attachments === undefined || attachments.length === 0
              ? []
              : [
                  [
                    questionId,
                    attachments.map(({ type, id, name, mimeType, sizeBytes }) => ({
                      type,
                      id,
                      name,
                      mimeType,
                      sizeBytes,
                    })),
                  ],
                ],
        ),
      );
      return jsonText({
        answers: item.questionAnswer.answers,
        ...(Object.keys(attachmentsByQuestionId).length === 0 ? {} : { attachmentsByQuestionId }),
        questions: item.questions,
      });
    }
    case "file_change":
      return [
        item.fileName,
        item.additions === undefined && item.deletions === undefined
          ? undefined
          : `+${item.additions ?? 0} -${item.deletions ?? 0}`,
        item.diffStr ?? item.newStr,
      ]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "command_execution":
      return [`$ ${item.input}`, item.output]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "file_search":
      return jsonText({ pattern: item.pattern, results: item.results });
    case "web_search":
      return jsonText({ patterns: item.patterns, results: item.results });
    case "approval_request":
      return [item.prompt ?? item.requestKind, item.reason]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "checkpoint":
      return jsonText(item.files);
    case "run_interrupt_request":
    case "run_interrupt_result":
    case "system_notice":
      return item.message;
    case "error":
      return item.failure.message;
    case "compaction":
      return item.summary ?? null;
    case "handoff":
      return item.summary ?? `${item.strategy} handoff to ${item.toProviderInstanceId}`;
    case "fork":
      return `Forked to thread ${item.targetThreadId}.`;
    case "thread_created":
      return `Created thread ${item.targetThreadId} with ${item.targetProviderInstanceId} (${item.targetModel}).`;
    case "secret_request":
      return `Asked the user for ${item.label}: ${item.secretStatus}.`;
    case "handoff_request":
      return `Asked the user to move this thread${item.label === undefined ? "" : ` to ${item.label}`}: ${
        item.failure === undefined
          ? `${item.handoffStatus}.`
          : `${item.handoffStatus}, but the move failed: ${item.failure}`
      }`;
    case "link_request":
      return item.linkStatus === "linked"
        ? `Linked ${item.linkedLabel ?? item.url ?? "an environment"} (${item.linkedAccess}).`
        : `Asked the user to link ${item.url ?? "an environment"}: ${item.linkStatus}.`;
    case "subagent":
      return item.result ?? item.progress ?? item.prompt;
    case "dynamic_tool":
      return jsonText({
        toolName: item.toolName,
        input: withoutWebhookSigningSecret(item.input),
        output: item.output,
      });
  }
}

/** A cut inside a surrogate pair would leave half an emoji on each page. */
function textPageEnd(text: string | null, offset: number, maxChars: number): number {
  const end = offset + maxChars;
  if (text === null || end >= text.length) return end;
  const last = text.charCodeAt(end - 1);
  if (last < 0xd800 || last > 0xdbff) return end;
  return end - 1 > offset ? end - 1 : end + 1;
}

function textPageStart(text: string | null, offset: number): number {
  if (text === null || offset <= 0 || offset >= text.length) return offset;
  const code = text.charCodeAt(offset);
  const prev = text.charCodeAt(offset - 1);
  return code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff ? offset - 1 : offset;
}

// A single large item can take many budget probes. Format and redact the full source once.
function prepareTimelineItem(input: {
  readonly row: OrchestrationV2ThreadProjection["visibleTurnItems"][number];
  readonly maxChars: number;
  readonly textOffset?: number;
  readonly messagesByThreadId: ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection["messages"]>;
}) {
  const itemText = turnItemText(input.row.item);
  const text = itemText === null ? null : withoutWebhookUrlToken(itemText);
  const offset = textPageStart(text, input.textOffset ?? 0);
  return { input, text, offset };
}

function timelineItem(
  source: ReturnType<typeof prepareTimelineItem>,
  maxChars = source.input.maxChars,
): OrchestratorMcpThreadTimelineItem {
  const { input, text, offset } = source;
  const end = textPageEnd(text, offset, maxChars);
  const textTruncated = text !== null && text.length > end;
  const operation =
    input.row.item.type === "file_change" ? fileChangeOperation(input.row.item) : undefined;
  const messageId =
    input.row.item.type === "user_message" || input.row.item.type === "assistant_message"
      ? input.row.item.messageId
      : null;
  const message =
    messageId === null
      ? undefined
      : input.messagesByThreadId
          .get(input.row.sourceThreadId)
          ?.find((candidate) => candidate.id === messageId);
  return {
    position: input.row.position,
    visibility: input.row.visibility,
    sourceThreadId: input.row.sourceThreadId,
    itemId: input.row.sourceItemId,
    ...(input.row.item.type === "subagent" ? { subagentId: input.row.item.subagentId } : {}),
    runId: input.row.item.runId,
    messageId,
    createdBy:
      message === undefined ? null : idleCompactionOf(message) ? "system" : message.createdBy,
    creationSource: message?.creationSource ?? null,
    ...(message?.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
    type: input.row.item.type,
    ...(operation === undefined ? {} : { fileOperation: operation }),
    status: input.row.item.status,
    title: input.row.item.title,
    text: text === null ? null : text.slice(offset, end),
    textTruncated,
    ...(textTruncated ? { nextTextOffset: end } : {}),
    updatedAt: DateTime.formatIso(input.row.item.updatedAt),
  };
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

/** The longest prefix length in [low, high] that `fits`, or `low - 1`. */
function longestFitting(low: number, high: number, fits: (length: number) => boolean): number {
  let best = low - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (fits(mid)) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

/** The item with its text cut, and an oversized title too, until its JSON fits `maxBytes`. */
function timelineItemWithin(
  source: ReturnType<typeof prepareTimelineItem>,
  maxBytes: number,
  itemBytes: (item: OrchestratorMcpThreadTimelineItem) => number,
): OrchestratorMcpThreadTimelineItem {
  const { input } = source;
  const longestText = (title: string | null) => {
    const withText = (maxChars: number) => ({ ...timelineItem(source, maxChars), title });
    const chars = longestFitting(2, input.maxChars - 1, (n) => itemBytes(withText(n)) <= maxBytes);
    return withText(Math.max(chars, 1));
  };
  const item = longestText(input.row.item.title);
  const title = item.title;
  if (title === null || itemBytes(item) <= maxBytes) return item;
  // Half the budget for the title keeps `textOffset` pages of the text useful.
  const cutTitle = (chars: number) =>
    title.slice(0, chars === 0 ? 0 : textPageEnd(title, 0, chars));
  const titleChars = longestFitting(
    1,
    title.length - 1,
    (n) => itemBytes({ ...item, title: cutTitle(n) }) <= maxBytes / 2,
  );
  return longestText(cutTitle(Math.max(titleChars, 0)));
}

/**
 * The items, read from the end the caller pages toward, whose result fits
 * THREAD_READ_RESULT_MAX_BYTES as `pageFor` returns it; `start` is the first kept index. Never empty
 * for a non-empty page.
 */
function timelineItemsWithinBudget(
  envelope: Omit<OrchestratorMcpThreadReadResult, "items">,
  inputs: ReadonlyArray<Parameters<typeof prepareTimelineItem>[0]>,
  newestFirst: boolean,
  pageFor: (read: OrchestratorMcpThreadReadResult) => OrchestratorMcpThreadReadPage,
): { readonly items: Array<OrchestratorMcpThreadTimelineItem>; readonly start: number } {
  // An oversized envelope (say, a huge thread title) must not starve items to one char per read.
  const emptyBytes = jsonBytes(pageFor({ ...envelope, items: [] }));
  const budget = Math.max(
    THREAD_READ_RESULT_MAX_BYTES - emptyBytes,
    THREAD_READ_RESULT_MAX_BYTES / 2,
  );
  const itemBytes = (item: OrchestratorMcpThreadTimelineItem) =>
    jsonBytes(pageFor({ ...envelope, items: [item] }).items[0]);
  const items: Array<OrchestratorMcpThreadTimelineItem> = [];
  let bytes = 0;
  for (const input of newestFirst ? inputs.toReversed() : inputs) {
    const source = prepareTimelineItem(input);
    const item = timelineItem(source);
    bytes += itemBytes(item) + (items.length === 0 ? 0 : 1);
    if (bytes <= budget) {
      items.push(item);
      continue;
    }
    if (items.length === 0) items.push(timelineItemWithin(source, budget, itemBytes));
    break;
  }
  return newestFirst
    ? { items: items.toReversed(), start: inputs.length - items.length }
    : { items, start: 0 };
}

/**
 * How many leading rows of a thread list page fit THREAD_READ_RESULT_MAX_BYTES. Never zero for a
 * non-empty page, so paging always moves on.
 */
function threadListRowsWithinBudget(
  envelope: Omit<OrchestratorMcpThreadListResult, "threads" | "nextCursor">,
  rows: ReadonlyArray<OrchestratorMcpThreadListRow>,
): number {
  // The page ends with `null` or a cursor below `total`: count the wider of the two.
  let bytes = Math.max(
    jsonBytes({ ...envelope, threads: [], nextCursor: null }),
    jsonBytes({ ...envelope, threads: [], nextCursor: envelope.total }),
  );
  let count = 0;
  for (const row of rows) {
    bytes += jsonBytes(row) + (count === 0 ? 0 : 1);
    if (count > 0 && bytes > THREAD_READ_RESULT_MAX_BYTES) break;
    count += 1;
  }
  return count;
}

const make = Effect.gen(function* () {
  const observe = yield* HistoryReads.HistoryReads;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const taskBudgets = yield* Effect.serviceOption(TaskBudgets.TaskBudgets);
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const providerAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const projects = yield* ProjectService.ProjectService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const remoteDelegation = yield* RemoteDelegation.RemoteDelegation;
  const coordinationBoard = yield* Effect.serviceOption(
    CoordinationBoardService.CoordinationBoardService,
  );
  const boardDelegateLocks = yield* KeyedLock.make<string>();
  const tagService = yield* Effect.serviceOption(TagService.TagService);
  const botMemory = yield* Effect.serviceOption(BotMemoryService.BotMemoryService);
  const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const serverIdentity = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity);
  const repositoryIdentityResolver = yield* Effect.serviceOption(
    RepositoryIdentityResolver.RepositoryIdentityResolver,
  );
  const managedFolders = yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders);
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathService = yield* Effect.serviceOption(Path.Path);
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const resolveParentInheritedTagIds = Effect.fn(
    "OrchestratorMcpService.resolveParentInheritedTagIds",
  )(function* (parentThread: OrchestrationV2AppThread) {
    const manualScratch =
      parentThread.scratchTags?.source === "manual" ? parentThread.scratchTags.tagIds : [];
    const parentInherited = parentThread.inheritedTagIds ?? [];
    if (Option.isNone(tagService)) {
      return Array.from(new Set([...manualScratch, ...parentInherited]));
    }
    const tagSnapshot = yield* tagService.value.snapshot.pipe(
      Effect.orElseSucceed(() => ({ tags: [], repositoryTags: [] })),
    );
    const environmentId = Option.isSome(serverEnvironment)
      ? yield* serverEnvironment.value.getEnvironmentId.pipe(
          Effect.orElseSucceed(() => EnvironmentId.make("local")),
        )
      : Option.isSome(serverIdentity)
        ? yield* serverIdentity.value.getEnvironmentId.pipe(
            Effect.orElseSucceed(() => EnvironmentId.make("local")),
          )
        : EnvironmentId.make("local");
    const parentProject = Option.getOrUndefined(
      yield* projects
        .getById(parentThread.projectId)
        .pipe(Effect.orElseSucceed(() => Option.none())),
    );
    const isScratch = Option.isSome(managedFolders)
      ? yield* managedFolders.value
          .isScratchProject(parentThread.projectId)
          .pipe(Effect.orElseSucceed(() => false))
      : parentProject !== undefined &&
          (parentProject.workspaceConfig === undefined ||
            parentProject.workspaceConfig.roots.length === 0) &&
          Option.isSome(serverConfig) &&
          Option.isSome(pathService) &&
          Option.isSome(fileSystem)
        ? yield* ManagedProjectFolders.isScratchWorkspaceRoot(
            parentProject.workspaceRoot,
            serverConfig.value.baseDir,
            pathService.value,
            fileSystem.value,
          ).pipe(Effect.orElseSucceed(() => false))
        : false;
    const resolved = yield* resolveThreadEffectiveTags({
      thread: parentThread,
      environmentId,
      tagSnapshot,
      project: parentProject,
      isScratch,
      resolveRepositoryIdentity: Option.isSome(repositoryIdentityResolver)
        ? (workspaceRoot) => repositoryIdentityResolver.value.resolve(workspaceRoot)
        : undefined,
    });
    return resolved.sortedActiveTagIds;
  });
  const usageLimitSources = Option.getOrUndefined(
    yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources),
  );
  const loadUsageLimitSources: Effect.Effect<UsageLimitSourceSnapshots> = usageLimitSources
    ? usageLimitSources.current
    : Effect.succeed([]);

  const requireProject = (projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      Effect.mapError((error) =>
        failure("orchestration_error", `Unable to read project ${projectId}: ${error.message}`),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(failure("invalid_request", `Project ${projectId} was not found.`)),
          onSome: Effect.succeed,
        }),
      ),
    );

  const projectDefaultModelSelection = Effect.fn(
    "OrchestratorMcpService.projectDefaultModelSelection",
  )(function* (project: Effect.Success<ReturnType<typeof requireProject>>) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
    );
    const scoped = resolveProjectSettings(settings, project.id, project).settings;
    const resolved = resolveVirtualModel(scoped, scoped.defaultModelSelection);
    if (resolved?.virtualModelId)
      return yield* failure(
        "invalid_request",
        `Virtual model '${scoped.virtualModels?.[resolved.virtualModelId]?.name ?? resolved.virtualModelId}' is not bound. Configure it in Settings → Providers.`,
      );
    const selection = replaceHiddenModel(
      { settings, providers: yield* providerRegistry.getProviders },
      project.id,
      resolved,
    );
    if (selection === null)
      return yield* failure(
        "invalid_request",
        `Project ${project.id} has no default model, so this caller cannot pick one for it.`,
      );
    return selection;
  });
  const secretRequests = yield* SecretRequests.SecretRequests;
  const peerLinks = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const peerModelCatalog = yield* Effect.serviceOption(
    PeerModelCatalogService.PeerModelCatalogService,
  );
  const skillManager = yield* Effect.serviceOption(SkillManager.SkillManager);
  const peerForwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const peerRouteDecisionsOption = yield* Effect.serviceOption(
    PeerRouteDecisionStore.PeerRouteDecisionStore,
  );
  const peerRouteDecisions = Option.isSome(peerRouteDecisionsOption)
    ? peerRouteDecisionsOption.value
    : yield* PeerRouteDecisionStore.makeStore(sql);
  const fallbackCooldownStore = new VirtualModelFallbackCooldownStore();
  const isDeterministicPreDispatchUnavailable = (error: OrchestratorMcpFailure): boolean => {
    if (PeerMcpClient.isPeerLinkExpiredFailure(error)) {
      return true;
    }
    if (PeerMcpClient.isPeerTransportFailure(error)) {
      return (
        error.loss.kind === "unreachable" ||
        error.loss.kind === "sessionNotStarted" ||
        (error.loss.kind === "gateway" && !error.loss.toolRequestSent)
      );
    }
    return error.code === "provider_unavailable" || error.code === "model_unavailable";
  };
  const isDefinitelyNotDispatched = (error: OrchestratorMcpFailure): boolean =>
    isDeterministicPreDispatchUnavailable(error) ||
    error.code === "invalid_request" ||
    error.code === "target_required" ||
    error.code === "capability_denied" ||
    error.code === "runtime_mode_escalation_denied" ||
    error.code === "interaction_mode_escalation_denied";
  const buildFallbackFailureReason = (
    error: OrchestratorMcpFailure,
    environmentLabel?: string,
  ): string =>
    sanitizeFallbackFailureReason({
      code: error.code,
      expired: PeerMcpClient.isPeerLinkExpiredFailure(error),
      transportLossKind: PeerMcpClient.isPeerTransportFailure(error) ? error.loss.kind : undefined,
      environmentLabel,
    });
  const buildLocalModelCandidates = Effect.fn("OrchestratorMcpService.buildLocalModelCandidates")(
    function* (input: {
      readonly providers: ReadonlyArray<ServerProvider>;
      readonly settings: ServerSettingsValues;
      readonly orchestrationCapableInstanceIds: ReadonlySet<ServerProvider["instanceId"]>;
      readonly projectId: ProjectId;
      readonly usageLimitSources: UsageLimitSourceSnapshots;
      readonly nowMs: number;
      readonly requestedModel?: string | undefined;
      readonly requestedOptions?: ReadonlyArray<ProviderOptionSelection> | undefined;
    }): Effect.fn.Return<ReadonlyArray<LocalModelCandidate>> {
      return yield* Effect.forEach(input.providers, (provider) =>
        Effect.gen(function* () {
          const enabledForProject = yield* threadManagement.isProviderInstanceEnabledForProject({
            projectId: input.projectId,
            instanceId: provider.instanceId,
          });
          const preferences = input.settings.providerModelPreferences?.[provider.instanceId];
          const allVisible = visibleModels(provider, preferences);
          const isFavorite = (model: ServerProviderModel) =>
            (input.settings.favorites ?? []).some(
              (favorite) =>
                favorite.provider === provider.instanceId &&
                resolveModelFavoriteSlug([provider], favorite) === model.slug,
            );
          const models = allVisible.map((model) =>
            serverProviderModelToCatalogModel({
              provider,
              model,
              isFavorite: isFavorite(model),
              usageLimitSources: input.usageLimitSources,
              now: input.nowMs,
            }),
          );
          const requestedModel = input.requestedModel;
          if (
            requestedModel !== undefined &&
            !models.some((entry) => entry.slug === requestedModel)
          ) {
            // Hidden models and aliases still resolve locally in resolveTarget; keep them in the
            // local candidates so placement does not fall through to remote catalogs.
            const advertised =
              advertisedModel(provider, requestedModel) ??
              provider.models.find(
                (candidate) => candidate.slug.toLowerCase() === requestedModel.toLowerCase(),
              );
            if (advertised !== undefined) {
              const catalogModel = serverProviderModelToCatalogModel({
                provider,
                model: advertised,
                isFavorite: isFavorite(advertised),
                usageLimitSources: input.usageLimitSources,
                now: input.nowMs,
              });
              if (advertised.slug.toLowerCase() === requestedModel.toLowerCase()) {
                if (!models.some((entry) => entry.slug === advertised.slug)) {
                  models.push(catalogModel);
                }
              } else {
                models.push({ ...catalogModel, slug: requestedModel });
              }
            } else {
              const antigravityTarget = antigravitySuffixedModel(provider, requestedModel);
              const optionSwitched =
                antigravityTarget === undefined
                  ? modelCatalogSwitchedByOptions(provider, requestedModel, input.requestedOptions)
                  : undefined;
              if (antigravityTarget !== undefined || optionSwitched !== undefined) {
                const quotaModel = antigravityTarget?.model ?? requestedModel;
                models.push({
                  slug: requestedModel,
                  name: requestedModel,
                  quotaStatus: resolveProviderQuotaStatus({
                    provider,
                    model: quotaModel,
                    usageLimitSources: input.usageLimitSources,
                    now: input.nowMs,
                  }),
                });
              }
            }
          }
          const quotaStatus =
            models.length > 0 && models.every((model) => model.quotaStatus === "exhausted")
              ? ("exhausted" as const)
              : resolveProviderQuotaStatus({
                  provider,
                  model: null,
                  usageLimitSources: input.usageLimitSources,
                  now: input.nowMs,
                });
          const orchestrationCapable = input.orchestrationCapableInstanceIds.has(
            provider.instanceId,
          );
          const constraints = providerConstraints(
            enabledForProject ? provider : { ...provider, enabled: false },
            orchestrationCapable,
          );
          const unavailableReasons = sanitizeProviderUnavailableReasons({
            provider: enabledForProject ? provider : { ...provider, enabled: false },
            orchestrationCapable,
            quotaExhausted: quotaStatus === "exhausted",
          });
          return {
            provider,
            models,
            enabledForProject,
            orchestrationCapable,
            executable: constraints.length === 0,
            quotaStatus,
            unavailableReasons,
          };
        }),
      );
    },
  );

  const requireCapability = (scope: McpInvocationScope) =>
    scope.capabilities.has("orchestration")
      ? Effect.void
      : Effect.fail(
          failure(
            "capability_denied",
            "This MCP credential does not grant orchestration capabilities.",
          ),
        );

  const loadThreadRecords = <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) =>
    threadManagement
      .getThreadRecords(threadId, fields, filter)
      .pipe(
        Effect.mapError((error) =>
          failure(
            "orchestration_error",
            `Unable to read thread ${threadId}: ${errorMessage(error)}`,
          ),
        ),
      );

  // Runs on every MCP call, and long threads hold thousands of records; callers need only active runs.
  const loadCallerRecords = <K extends "runs">(threadId: ThreadId, fields: ReadonlyArray<K>) =>
    loadThreadRecords(threadId, fields, {
      runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
    });

  // A dispatcher thread holds thousands of tasks, each with its full prompt; read only the ones named.
  const loadTasks = (threadId: ThreadId, taskIds: ReadonlyArray<NodeId>) =>
    threadManagement.getThreadRecords(threadId, ["subagents"], { subagentIds: taskIds }).pipe(
      Effect.map(({ subagents }) => subagents),
      Effect.mapError((error) =>
        failure("orchestration_error", `Unable to read thread ${threadId}: ${errorMessage(error)}`),
      ),
    );

  const loadCaller = Effect.fn("OrchestratorMcpService.loadCaller")(function* <K extends "runs">(
    scope: McpInvocationScope,
    fields: ReadonlyArray<K>,
  ) {
    yield* requireCapability(scope);
    if (scope.thread === undefined) {
      return {
        parent: undefined,
        limits: clientModeCeiling(scope.client),
      } as const;
    }
    const parent = yield* loadCallerRecords(scope.thread.threadId, fields);
    return {
      parent,
      limits: {
        runtimeMode: parent.thread.runtimeMode,
        interactionMode: parent.thread.interactionMode,
      },
    } as const;
  });

  const loadThreadCaller = Effect.fn("OrchestratorMcpService.loadThreadCaller")(function* (
    scope: McpInvocationScope,
    operation: string,
  ) {
    yield* requireCapability(scope);
    const threadScope = yield* requireThreadScope(scope, operation);
    const parent = yield* loadCallerRecords(threadScope.thread.threadId, ["runs"]);
    return { scope: threadScope, parent } as const;
  });

  const resolveProjectTarget = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread"> | undefined,
    projectId: ProjectId | undefined,
    missing = targetRequired(scope, "projectId"),
  ) =>
    projectId !== undefined
      ? Effect.succeed(projectId)
      : parent !== undefined
        ? Effect.succeed(parent.thread.projectId)
        : Effect.fail(missing);

  const loadTargetThread = Effect.fn("OrchestratorMcpService.loadTargetThread")(function* (
    scope: McpInvocationScope,
    threadId: ThreadId,
  ) {
    const shell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.mapError(threadManagementFailure));
    if (shell === null || shell.deletedAt !== null) {
      return yield* threadNotFound(
        threadManagement,
        scope,
        threadId,
        `Thread ${threadId} was not found.`,
      );
    }
    // Keeps legacy import and project validation; callers read only the thread row.
    return yield* threadManagement
      .getProjectThreadRecords({ projectId: shell.projectId, threadId }, [])
      .pipe(Effect.mapError(threadManagementFailure));
  });

  const loadScopedThread = Effect.fn("OrchestratorMcpService.loadScopedThread")(function* <
    K extends "runs",
  >(scope: McpInvocationScope, threadId: ThreadId, callerFields: ReadonlyArray<K>) {
    const caller = yield* loadCaller(scope, callerFields);
    // Only the thread row: the caller's own record holds just its active runs.
    const target: Pick<OrchestrationV2ThreadProjection, "thread"> =
      caller.parent !== undefined && threadId === caller.parent.thread.id
        ? caller.parent
        : yield* loadTargetThread(scope, threadId);
    return { ...caller, target } as const;
  });

  /** Cross-thread writes require a live caller run; stale session credentials cannot authorize them. */
  const assertLiveCallerForOtherThread = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined,
    target: Pick<OrchestrationV2ThreadProjection, "thread">,
  ) =>
    parent === undefined || target.thread.id === parent.thread.id
      ? Effect.void
      : assertLiveCaller(scope, parent);

  const assertLiveCallerForOtherProject = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined,
    projectId: ProjectId,
  ) =>
    parent === undefined || projectId === parent.thread.projectId
      ? Effect.void
      : assertLiveCaller(scope, parent);

  const assertLiveCaller = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  ) => {
    const notActive = failure(
      "parent_not_active",
      "The calling provider no longer owns an active thread run.",
    );
    const activeRun = ThreadManagementService.latestActiveRun(parent);
    if (parent.thread.archivedAt === null && activeRun === undefined) {
      // Decide from this one fresh snapshot: a run may have started since `parent` was read.
      return threadManagement.getThreadShell(parent.thread.id).pipe(
        Effect.mapError(threadManagementFailure),
        Effect.flatMap((shell) =>
          isLiveCallerShell(shell, scope.thread?.providerInstanceId)
            ? Effect.void
            : Effect.fail(notActive),
        ),
      );
    }
    return parent.thread.archivedAt !== null ||
      activeRun === undefined ||
      activeRun.providerInstanceId !== scope.thread?.providerInstanceId
      ? Effect.fail(notActive)
      : Effect.void;
  };

  // A background subagent keeps calling tools after the run that started it settles. Its
  // delegations join that latest run, whose completion cohort wakes the thread once they finish.
  const backgroundSubagentRun = Effect.fn("OrchestratorMcpService.backgroundSubagentRun")(
    function* (scope: McpInvocationScope, threadId: ThreadId) {
      const shell = yield* threadManagement
        .getThreadShell(threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      if (
        shell?.activeRunId !== null ||
        shell.latestRunId === null ||
        !isLiveCallerShell(shell, scope.thread?.providerInstanceId)
      ) {
        return undefined;
      }
      const { runs } = yield* loadThreadRecords(threadId, ["runs"], {
        runIds: [shell.latestRunId],
      });
      return runs[0];
    },
  );

  const loadReadableThread = Effect.fn("OrchestratorMcpService.loadReadableThread")(function* (
    scope: McpInvocationScope,
    threadId: ThreadId,
    runLimit: number,
  ) {
    const { parent } = yield* loadCaller(scope, []);
    const exactShell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.mapError(threadManagementFailure));
    const candidate = exactShell === null ? readableDelegatedTaskId(threadId) : null;
    const shell =
      candidate === null
        ? exactShell
        : yield* threadManagement
            .getThreadShell(candidate)
            .pipe(Effect.mapError(threadManagementFailure));
    if (shell === null || shell.deletedAt !== null) {
      return yield* threadNotFound(
        threadManagement,
        scope,
        threadId,
        // Handoff sources of every version match this exact text when an import never landed.
        scope.client?.linked === true && isMovedThreadId(threadId)
          ? `Thread ${threadId} is no longer available.`
          : `Thread ${threadId} was not found.`,
      );
    }
    const input = { projectId: shell.projectId, threadId: shell.id };
    // Acknowledging a caller's child-task result matches it against every run and transfer.
    if (
      parent !== undefined &&
      shell.lineage.parentThreadId === parent.thread.id &&
      shell.lineage.relationshipToParent === "subagent"
    ) {
      const target = yield* threadManagement
        .getProjectThreadRecords(
          input,
          ["runs", "providerTurns", "runtimeRequests", "contextTransfers"],
          { runtimeRequestStatuses: ["pending"] },
        )
        .pipe(Effect.mapError(threadManagementFailure));
      return { parent, target, shell, runCount: target.runs.length } as const;
    }
    // Long threads hold thousands of runs; the read shows only the recent and active ones.
    const [records, runCount] = yield* Effect.all([
      threadManagement.getProjectThreadRecords(input, ["runs", "runtimeRequests"], {
        latestRunLimit: runLimit,
        runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
        runtimeRequestStatuses: ["pending"],
      }),
      threadManagement.getRunCount(shell.id),
    ]).pipe(Effect.mapError(threadManagementFailure));
    const { providerTurns } =
      records.runs.length === 0
        ? { providerTurns: [] }
        : yield* threadManagement
            .getProjectThreadRecords(input, ["providerTurns"], {
              providerTurnAttemptIds: records.runs.flatMap((run) => run.activeAttemptId ?? []),
            })
            .pipe(Effect.mapError(threadManagementFailure));
    const target = { ...records, providerTurns, contextTransfers: [] };
    return { parent, target, shell, runCount } as const;
  });

  const loadProviders = providerRegistry.getProviders;

  /** The folder the composer's model picker scans for this thread. */
  const parentWorkspaceCwd = (parent: Pick<OrchestrationV2ThreadProjection, "thread">) =>
    parent.thread.worktreePath
      ? Effect.succeed(parent.thread.worktreePath)
      : projects.getById(parent.thread.projectId).pipe(
          Effect.map((project) =>
            Option.getOrUndefined(Option.map(project, ({ workspaceRoot }) => workspaceRoot)),
          ),
          Effect.orElseSucceed(() => undefined),
        );

  const resolveRepoCheckoutBaseRef = Effect.fn(
    "OrchestratorMcpService.delegateTask.resolveRepoCheckoutBaseRef",
  )(function* (input: {
    readonly cwd: string;
    readonly sourceCwd: string;
    readonly repositoryLabel: string;
    readonly notFoundMessage: string;
    readonly branchNaming?: BranchNamingOptions;
    readonly allowSharedFallback: boolean;
  }) {
    const base = yield* gitDriver
      .resolveCommit({
        cwd: input.cwd,
        revision: "HEAD",
      })
      .pipe(Effect.mapError(() => failure("invalid_request", input.notFoundMessage)));
    if (input.cwd !== input.sourceCwd) {
      yield* gitDriver
        .resolveCommit({
          cwd: input.sourceCwd,
          revision: base.commitSha,
        })
        .pipe(
          Effect.mapError(() =>
            failure(
              "invalid_request",
              input.allowSharedFallback
                ? `Isolation "worktree" creates the child checkout for repository "${input.repositoryLabel}", which does not contain the parent checkout's commit. Use isolation "shared" to work in the parent's checkout.`
                : `Isolation "worktree" creates the child checkout for repository "${input.repositoryLabel}", which does not contain the parent checkout's commit. Align the repository's source checkout with the parent commit and retry with isolation "worktree".`,
            ),
          ),
        );
    }
    const currentBranch = yield* gitDriver
      .execute({
        operation: "OrchestratorMcpService.delegateTask.currentBranch",
        cwd: input.cwd,
        args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
        allowNonZeroExit: true,
        timeoutMs: 10_000,
      })
      .pipe(
        Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() || null : null)),
        Effect.orElseSucceed(() => null),
      );
    const branchAtBase =
      currentBranch !== null &&
      !isTemporaryWorktreeBranch(currentBranch, input.branchNaming) &&
      (yield* gitDriver
        .resolveCommit({
          cwd: input.sourceCwd,
          revision: `refs/heads/${currentBranch}`,
        })
        .pipe(
          Effect.map((resolved) => resolved.commitSha === base.commitSha),
          Effect.orElseSucceed(() => false),
        ));
    return branchAtBase && currentBranch !== null ? currentBranch : base.commitSha;
  });

  const resolveRootBaseRef = Effect.fn("OrchestratorMcpService.delegateTask.resolveRootBaseRef")(
    function* (input: {
      readonly root: ProjectWorkspaceRoot;
      readonly branchNaming: BranchNamingOptions;
      readonly notFoundMessage: string;
    }) {
      const configuredBaseRef = input.root.defaultBaseRef?.trim();
      if (
        configuredBaseRef !== undefined &&
        configuredBaseRef.length > 0 &&
        configuredBaseRef !== "HEAD"
      ) {
        yield* gitDriver
          .resolveCommit({
            cwd: input.root.sourcePath,
            revision: configuredBaseRef,
          })
          .pipe(
            Effect.mapError(() =>
              failure(
                "invalid_request",
                `Unable to resolve default base ref "${configuredBaseRef}" for repository "${input.root.alias}".`,
              ),
            ),
          );
        return configuredBaseRef;
      }
      return yield* resolveRepoCheckoutBaseRef({
        cwd: input.root.sourcePath,
        sourceCwd: input.root.sourcePath,
        repositoryLabel: input.root.alias,
        notFoundMessage: input.notFoundMessage,
        branchNaming: input.branchNaming,
        allowSharedFallback: false,
      });
    },
  );

  const scanWorkspace = (instanceId: ServerProvider["instanceId"], cwd: string, fresh = false) =>
    projects
      .workspaceScanDirectory(cwd)
      .pipe(
        Effect.flatMap((scanCwd) =>
          providerRegistry.refreshWorkspaceSnapshot({ instanceId, cwd, scanCwd, fresh }),
        ),
      );

  const loadOrchestrationCapableInstanceIds = () =>
    providerAdapters.list().pipe(Effect.map((instanceIds) => new Set(instanceIds)));

  /** Background agents miss foreground-only health probes; re-probe once before refusing. */
  const assertTargetEnabledForProject = (
    parent: Pick<OrchestrationV2ThreadProjection, "thread">,
    commandId: CommandId,
    target: ResolvedTarget,
  ) =>
    threadManagement
      .assertProviderInstanceEnabled({
        projectId: parent.thread.projectId,
        commandId,
        instanceId: target.modelSelection.instanceId,
      })
      .pipe(Effect.mapError(threadManagementFailure));

  const resolveTargetRechecking = Effect.fn("OrchestratorMcpService.resolveTargetRechecking")(
    function* (input: Parameters<typeof resolveTarget>[0] & { readonly cwd: string | undefined }) {
      const instanceId =
        input.target?.providerInstanceId ??
        (input.target?.driverKind === undefined
          ? input.parent.thread.modelSelection.instanceId
          : undefined);
      const scopedProviders = withWorkspaceModels(input.providers, input.cwd);
      const resolved = resolveTarget({
        ...input,
        providers: scopedProviders,
      });
      if (instanceId === undefined) return yield* resolved;
      const cwd = input.cwd;
      return yield* resolved.pipe(
        // The folder can offer options, such as its own agents, that the machine's models lack.
        Effect.catchIf(
          (error) => error.code === "invalid_request" && input.target?.options !== undefined,
          (error) =>
            cwd === undefined
              ? Effect.fail(error)
              : scanWorkspace(instanceId, cwd).pipe(
                  Effect.flatMap((providers) =>
                    resolveTarget({ ...input, providers: withWorkspaceModels(providers, cwd) }),
                  ),
                ),
        ),
        Effect.catchIf(
          (error) => {
            if (error.code !== "provider_unavailable" && error.code !== "model_unavailable") {
              return false;
            }
            // An external HTTP/hub quota cannot be refreshed by re-probing the local provider CLI.
            if (error.code === "provider_unavailable" && input.skipQuotaCheck !== true) {
              const candidate = scopedProviders.find((entry) => entry.instanceId === instanceId);
              const exhausted = exhaustedProviderQuota({
                provider: candidate,
                model:
                  input.target?.model ??
                  (instanceId === input.parent.thread.modelSelection.instanceId
                    ? input.parent.thread.modelSelection.model
                    : null),
                usageLimitSources: input.usageLimitSources,
                now: input.now,
              });
              if (exhausted !== undefined && exhausted.source !== "native") return false;
            }
            return true;
          },
          () =>
            (input.cwd === undefined
              ? providerRegistry.refreshInstance(instanceId)
              : providerRegistry
                  .refreshInstance(instanceId)
                  .pipe(Effect.andThen(scanWorkspace(instanceId, input.cwd)))
            ).pipe(
              Effect.flatMap((providers) =>
                Effect.all([loadUsageLimitSources, DateTime.now]).pipe(
                  Effect.flatMap(([usageLimitSources, now]) =>
                    resolveTarget({
                      ...input,
                      usageLimitSources,
                      now: DateTime.toEpochMillis(now),
                      providers: withWorkspaceModels(providers, input.cwd),
                    }),
                  ),
                ),
              ),
            ),
        ),
      );
    },
  );

  /**
   * The user's top starred model on this instance, else their top visible model. With every model
   * hidden it falls back to the provider's first model, as before, rather than refusing the call.
   */
  const instanceDefaultModel = Effect.fn("OrchestratorMcpService.instanceDefaultModel")(function* (
    provider: ServerProvider,
    quota?: {
      readonly usageLimitSources: UsageLimitSourceSnapshots;
      readonly now: number;
    },
  ) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
    );
    const starred = new Set(
      (settings.favorites ?? [])
        .filter((favorite) => favorite.provider === provider.instanceId)
        .map((favorite) => resolveModelFavoriteSlug([provider], favorite)),
    );
    const models = visibleModels(
      provider,
      settings.providerModelPreferences?.[provider.instanceId],
    );
    const availableModels =
      quota === undefined
        ? models
        : models.filter(
            (model) =>
              exhaustedProviderQuota({
                provider,
                model: model.slug,
                usageLimitSources: quota.usageLimitSources,
                now: quota.now,
              }) === undefined,
          );
    const pool = availableModels.length > 0 ? availableModels : models;
    return (pool.find((model) => starred.has(model.slug)) ?? pool[0] ?? provider.models[0])?.slug;
  });

  const resolveTarget = Effect.fn("OrchestratorMcpService.resolveTarget")(function* (input: {
    readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
    readonly projectId?: ProjectId | undefined;
    readonly target: OrchestratorMcpTarget | undefined;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly usageLimitSources: UsageLimitSourceSnapshots;
    readonly now: number;
    /** Receipt replays bypass current settings because they start no work. Dispatch must reuse the checked command ID. */
    readonly skipProjectEnablementFilter?: boolean;
    /** A retry replays its accepted command; refusing it here would lose that replay. */
    readonly skipAgentModeRefusal?: boolean;
    /** Receipt replays and non-delegated thread creation bypass delegation quota gating. */
    readonly skipQuotaCheck?: boolean;
    /** The model can leave the catalog after its command was accepted. Only for a retry that starts no run. */
    readonly skipAdvertisedModelCheck?: boolean;
  }): Effect.fn.Return<ResolvedTarget, OrchestratorMcpFailure> {
    const requestedInstanceId = input.target?.providerInstanceId;
    const requestedDriver = input.target?.driverKind;
    const inheritedSelection = input.parent.thread.modelSelection;
    const requestedModel = input.target?.model;
    const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
    const resolveModelForCandidate = Effect.fn("resolveModelForCandidate")(function* (
      candidate: ServerProvider,
    ) {
      const antigravityTarget =
        requestedModel === undefined
          ? undefined
          : antigravitySuffixedModel(candidate, requestedModel);
      if (antigravityTarget !== undefined) {
        return { model: antigravityTarget.model, antigravityTarget };
      }
      if (requestedModel !== undefined) {
        return { model: requestedModel, antigravityTarget: undefined };
      }
      if (candidate.instanceId === inheritedSelection.instanceId) {
        return { model: inheritedSelection.model, antigravityTarget: undefined };
      }
      if (input.skipProjectEnablementFilter === true) {
        // A retry only replays its accepted command, so it resolves as before preferences.
        return { model: candidate.models[0]?.slug, antigravityTarget: undefined };
      }
      const model = yield* instanceDefaultModel(
        candidate,
        input.skipQuotaCheck === true
          ? undefined
          : { usageLimitSources: input.usageLimitSources, now: input.now },
      );
      return { model, antigravityTarget: undefined };
    });
    let instanceId = requestedInstanceId;
    let preResolvedModel:
      | {
          readonly model: string | undefined;
          readonly antigravityTarget: ReturnType<typeof antigravitySuffixedModel>;
        }
      | undefined;

    if (instanceId === undefined && requestedDriver !== undefined) {
      const candidates = input.providers.filter(
        (provider) =>
          provider.driver === requestedDriver &&
          orchestrationCapableInstanceIds.has(provider.instanceId),
      );
      if (candidates.length === 0) {
        return yield* failure(
          "provider_unavailable",
          `No V2 provider adapter is registered for driver ${requestedDriver}.`,
        );
      }
      const healthyCandidates = candidates.filter(
        (candidate) => providerConstraints(candidate, true).length === 0,
      );
      const inheritedCandidate = healthyCandidates.find(
        (candidate) => candidate.instanceId === inheritedSelection.instanceId,
      );
      const orderedCandidates = [
        ...(inheritedCandidate === undefined ? [] : [inheritedCandidate]),
        ...healthyCandidates.filter((candidate) => candidate !== inheritedCandidate),
      ];
      let anyEnabled = false;
      let anyQuotaAvailable = false;
      let bestDriverCandidate:
        | {
            readonly instanceId: ServerProvider["instanceId"];
            readonly resolved: {
              readonly model: string | undefined;
              readonly antigravityTarget: ReturnType<typeof antigravitySuffixedModel>;
            };
            readonly rank: number;
          }
        | undefined;
      for (const candidate of orderedCandidates) {
        const enabledForProject =
          input.skipProjectEnablementFilter === true ||
          (yield* threadManagement.isProviderInstanceEnabledForProject({
            projectId: input.projectId ?? input.parent.thread.projectId,
            instanceId: candidate.instanceId,
          }));
        if (!enabledForProject) continue;
        anyEnabled = true;
        const candidateResolved = yield* resolveModelForCandidate(candidate);
        const hasQuota =
          input.skipQuotaCheck === true ||
          exhaustedProviderQuota({
            provider: candidate,
            model: candidateResolved.model ?? null,
            usageLimitSources: input.usageLimitSources,
            now: input.now,
          }) === undefined;
        if (!hasQuota) continue;
        anyQuotaAvailable = true;
        if (requestedModel === undefined) {
          instanceId = candidate.instanceId;
          preResolvedModel = candidateResolved;
          break;
        }
        // When multiple instances share a driver, prefer one that actually advertises `requestedModel`.
        let matchRank = 100;
        let matchedResolved = candidateResolved;
        if (candidateResolved.antigravityTarget !== undefined) {
          matchRank = 0;
        } else {
          const exactAdvertised = advertisedModel(candidate, requestedModel);
          if (exactAdvertised !== undefined) {
            matchRank = exactAdvertised.slug === requestedModel ? 0 : 1;
          } else if (
            modelCatalogSwitchedByOptions(candidate, requestedModel, input.target?.options) !==
            undefined
          ) {
            matchRank = 0;
          } else if (candidate.models.length === 0) {
            matchRank = 2;
          } else {
            const catalogMatch = matchCatalogModel(
              candidate.models.map((entry) => ({
                slug: entry.slug,
                name: entry.name,
                ...(entry.shortName ? { shortName: entry.shortName } : {}),
              })),
              requestedModel,
            );
            if (catalogMatch !== undefined) {
              matchRank = catalogMatch.rank + 3;
              matchedResolved = {
                model: catalogMatch.model.slug,
                antigravityTarget: undefined,
              };
            }
          }
        }
        if (bestDriverCandidate === undefined || matchRank < bestDriverCandidate.rank) {
          bestDriverCandidate = {
            instanceId: candidate.instanceId,
            resolved: matchedResolved,
            rank: matchRank,
          };
          if (matchRank === 0) break;
        }
      }
      if (bestDriverCandidate !== undefined) {
        instanceId = bestDriverCandidate.instanceId;
        preResolvedModel = bestDriverCandidate.resolved;
      }
      if (instanceId === undefined) {
        return yield* failure(
          "provider_unavailable",
          healthyCandidates.length === 0
            ? `No available V2 provider instance for driver ${requestedDriver}.`
            : !anyEnabled
              ? `No instance of driver ${requestedDriver} is enabled for this project.`
              : !anyQuotaAvailable
                ? `No available V2 provider instance for driver ${requestedDriver}: remaining quota is 0%.`
                : `No available V2 provider instance for driver ${requestedDriver}.`,
        );
      }
    }
    if (instanceId === undefined && requestedDriver === undefined && requestedModel !== undefined) {
      // Match a bare model name across all local enabled instances before falling back to the parent's instance.
      const inheritedProvider = input.providers.find(
        (candidate) => candidate.instanceId === inheritedSelection.instanceId,
      );
      const orderedLocal = [
        ...(inheritedProvider === undefined ? [] : [inheritedProvider]),
        ...input.providers.filter((candidate) => candidate !== inheritedProvider),
      ];
      let matchedCandidate:
        | {
            readonly instanceId: ServerProvider["instanceId"];
            readonly model: string;
            readonly antigravityTarget: ReturnType<typeof antigravitySuffixedModel>;
            readonly rank: number;
          }
        | undefined;
      for (const candidate of orderedLocal) {
        if (!orchestrationCapableInstanceIds.has(candidate.instanceId)) continue;
        if (providerConstraints(candidate, true).length > 0) continue;
        const enabledForProject =
          input.skipProjectEnablementFilter === true ||
          (yield* threadManagement.isProviderInstanceEnabledForProject({
            projectId: input.projectId ?? input.parent.thread.projectId,
            instanceId: candidate.instanceId,
          }));
        if (!enabledForProject) continue;
        const exactAntigravity = antigravitySuffixedModel(candidate, requestedModel);
        const exactAdvertised = advertisedModel(candidate, requestedModel);
        const optionSwitched = modelCatalogSwitchedByOptions(
          candidate,
          requestedModel,
          input.target?.options,
        );
        let candidateModel: string | undefined;
        let rank = 0;
        if (exactAntigravity !== undefined) {
          candidateModel = exactAntigravity.model;
          rank = 0;
        } else if (exactAdvertised !== undefined) {
          candidateModel = requestedModel;
          rank = exactAdvertised.slug === requestedModel ? 0 : 1;
        } else if (optionSwitched !== undefined) {
          candidateModel = requestedModel;
          rank = 0;
        } else {
          const catalogMatch = matchCatalogModel(
            candidate.models.map((entry) => ({
              slug: entry.slug,
              name: entry.name,
              ...(entry.shortName ? { shortName: entry.shortName } : {}),
            })),
            requestedModel,
          );
          if (catalogMatch !== undefined) {
            candidateModel = catalogMatch.model.slug;
            rank = catalogMatch.rank + 1;
          }
        }
        if (candidateModel === undefined) continue;
        const hasQuota =
          input.skipQuotaCheck === true ||
          exhaustedProviderQuota({
            provider: candidate,
            model: candidateModel,
            usageLimitSources: input.usageLimitSources,
            now: input.now,
          }) === undefined;
        if (!hasQuota) continue;
        if (matchedCandidate === undefined || rank < matchedCandidate.rank) {
          matchedCandidate = {
            instanceId: candidate.instanceId,
            model: candidateModel,
            antigravityTarget: exactAntigravity,
            rank,
          };
        }
      }
      if (matchedCandidate !== undefined) {
        instanceId = matchedCandidate.instanceId;
        preResolvedModel = {
          model: matchedCandidate.model,
          antigravityTarget: matchedCandidate.antigravityTarget,
        };
      }
    }
    instanceId ??= inheritedSelection.instanceId;

    const provider = input.providers.find((candidate) => candidate.instanceId === instanceId);
    if (provider === undefined) {
      return yield* failure(
        "provider_unavailable",
        `Provider instance ${instanceId} is not registered.`,
      );
    }
    if (requestedDriver !== undefined && provider.driver !== requestedDriver) {
      return yield* failure(
        "invalid_request",
        `Provider instance ${instanceId} uses driver ${provider.driver}, not ${requestedDriver}.`,
      );
    }
    const constraints = providerConstraints(
      provider,
      orchestrationCapableInstanceIds.has(provider.instanceId),
    );
    if (constraints.length > 0) {
      return yield* failure(
        "provider_unavailable",
        `Provider ${instanceId} cannot run a child task: ${constraints.join(" ")}`,
      );
    }

    const { model, antigravityTarget } =
      preResolvedModel ?? (yield* resolveModelForCandidate(provider));
    if (model === undefined) {
      return yield* failure(
        "model_unavailable",
        `Provider ${instanceId} has no model available for inheritance.`,
      );
    }
    if (input.skipQuotaCheck !== true) {
      const exhausted = exhaustedProviderQuota({
        provider,
        model,
        usageLimitSources: input.usageLimitSources,
        now: input.now,
      });
      if (exhausted !== undefined) {
        return yield* failure(
          "provider_unavailable",
          `Provider ${instanceId} (model ${model}) cannot run a child task: ${exhaustedQuotaReason(exhausted)}`,
        );
      }
    }
    const optionCatalogModel =
      requestedModel === undefined
        ? undefined
        : modelCatalogSwitchedByOptions(provider, model, input.target?.options);
    if (
      requestedModel !== undefined &&
      optionCatalogModel === undefined &&
      input.skipAdvertisedModelCheck !== true
    ) {
      yield* requireAdvertisedModel(provider, model);
    }
    const advertised = advertisedModel(provider, model);
    const descriptors = (advertised ?? optionCatalogModel)?.capabilities?.optionDescriptors;
    const validatedOptions = validateModelOptions(
      provider,
      model,
      input.target?.options,
      optionCatalogModel,
    );
    // A retry only replays its accepted command; options it can no longer validate must not refuse it.
    const requestedOptions = yield* input.skipAgentModeRefusal === true
      ? validatedOptions.pipe(Effect.orElseSucceed(() => undefined))
      : validatedOptions;
    if (input.skipAgentModeRefusal !== true) {
      yield* refuseAgentModePick({
        callerRuntimeMode: input.parent.thread.runtimeMode,
        picked: requestedOptions,
        descriptors: descriptors ?? [],
        held:
          instanceId === input.parent.thread.modelSelection.instanceId
            ? input.parent.thread.modelSelection.options
            : undefined,
      });
    }

    let options: ReadonlyArray<ProviderOptionSelection> | undefined;
    if (selectsModel(inheritedSelection, provider, model)) {
      options = knownOptions(
        withLegacyUltracodeEffort(descriptors, inheritedSelection.options),
        descriptors,
      );
    } else if (input.skipProjectEnablementFilter !== true) {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
      );
      options = savedModelOptions(
        resolveProjectSettings(settings, input.projectId ?? input.parent.thread.projectId).settings,
        provider,
        model,
      );
    }
    if (requestedOptions !== undefined || antigravityTarget !== undefined) {
      const selections = new Map(
        (requestedOptions?.length === 0 ? [] : (options ?? [])).map((selection) => [
          selection.id,
          selection,
        ]),
      );
      if (antigravityTarget !== undefined && requestedOptions?.length !== 0) {
        selections.set(antigravityTarget.thinking.id, antigravityTarget.thinking);
      }
      for (const selection of requestedOptions ?? []) {
        selections.set(selection.id, selection);
      }
      options = [...selections.values()];
    }
    // A parent on this model without a saved tier runs on the configured one, and its child matches it.
    if (!selectsModel(inheritedSelection, provider, model) || requestedOptions?.length === 0) {
      options = withoutUnrequestedFastTier(options, descriptors);
    }
    return {
      modelSelection: { instanceId, model, ...(options === undefined ? {} : { options }) },
      supportedRuntimeModes: provider.supportedRuntimeModes,
    };
  });

  const requestKey = (clientRequestId: string | undefined): Effect.Effect<string> =>
    clientRequestId === undefined ? random.uuidV4() : Effect.succeed(clientRequestId);

  const taskNotFound = Effect.fn("OrchestratorMcpService.taskNotFound")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
  ): Effect.fn.Return<never, OrchestratorMcpFailure> {
    const owner = yield* threadManagement
      .findAppOwnedTaskThreadId(taskId)
      .pipe(Effect.mapError(threadManagementFailure));
    if (owner !== null && owner !== scope.thread.threadId) {
      return yield* failure(
        "task_not_found",
        `Delegated task ${taskId} belongs to thread ${owner}, not thread ${scope.thread.threadId}. ` +
          "Only the thread that delegated a task can check or cancel it.",
      );
    }
    const { subagents } = yield* loadThreadRecords(scope.thread.threadId, ["subagents"], {
      omitSettledSubagents: true,
    });
    const open = subagents.filter(
      (task) =>
        task.origin === "app_owned" &&
        (task.childThreadId !== null || task.remoteChild !== undefined),
    );
    const listed = open
      .slice(0, MAX_LISTED_TASKS)
      .map((task) => (task.title ? `${task.id} (${task.title})` : task.id))
      .join(", ");
    const more =
      open.length > MAX_LISTED_TASKS ? `, and ${open.length - MAX_LISTED_TASKS} more` : "";
    return yield* failure(
      "task_not_found",
      `No delegated task with id ${taskId} exists on thread ${scope.thread.threadId}. ` +
        (open.length === 0
          ? "This thread has no open delegated tasks."
          : `Open delegated tasks on this thread: ${listed}${more}.`),
    );
  });

  const readTask = Effect.fn("OrchestratorMcpService.readTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    waitTimedOut = false,
    acknowledgeTerminal = false,
    acknowledgementOperation = "task-status-acknowledge",
    remoteOptions?: {
      readonly remoteRunStatus?: OrchestrationV2RunStatus | null;
      readonly skipRemoteRunStatusProbe?: boolean;
    },
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    yield* requireCapability(scope);
    const task = (yield* loadTasks(scope.thread.threadId, [taskId])).find(
      (candidate) =>
        candidate.id === taskId &&
        candidate.origin === "app_owned" &&
        candidate.threadId === scope.thread.threadId,
    );
    if (task === undefined || (task.childThreadId === null && task.remoteChild === undefined)) {
      return yield* taskNotFound(scope, taskId);
    }
    if (task.childThreadId === null) {
      return yield* readRemoteTask(scope, task, waitTimedOut, acknowledgeTerminal, remoteOptions);
    }
    const records = yield* threadManagement
      .getThreadRecords(
        task.childThreadId,
        [
          "runs",
          "messages",
          "contextTransfers",
          "subagents",
          "providerThreads",
          "providerTurns",
          "runtimeRequests",
          "nodes",
        ],
        // Progress reads only active or undelivered tasks under the child.
        {
          messageRoles: ["user"],
          omitSettledLeafNodes: true,
          omitSettledSubagents: true,
          providerThreadsWithPendingBackgroundTasksOnly: true,
        },
      )
      .pipe(Effect.mapError(threadManagementFailure));
    const { limitedRunIds, subagents } = yield* threadManagement
      .delegatedWaitState(task.childThreadId, records)
      .pipe(Effect.mapError(threadManagementFailure));
    const childControls = { ...records, subagents };
    const { childRun, progress, followupRuns, taskResultRun } = delegatedTaskWork(
      childControls,
      task,
      limitedRunIds,
    );
    const taskWorkState =
      followupRuns === undefined
        ? progress.state
        : !isTerminalTaskStatus(taskStatusForRun(taskResultRun))
          ? "working"
          : delegatedTaskAwaitsWork(followupRuns, childControls)
            ? "waiting_for_children"
            : "result_available";
    const heldForRestart =
      task.result === null &&
      taskWorkState === "result_available" &&
      (yield* threadManagement
        .delegatedTaskResultPending(task.childThreadId, childRun?.delegatedTaskId)
        .pipe(Effect.mapError(threadManagementFailure)));
    const recoveredQuestion =
      taskResultRun !== undefined &&
      (yield* threadManagement
        .recoveredQuestionPending(task.childThreadId, taskResultRun, childControls.runtimeRequests)
        .pipe(Effect.mapError(threadManagementFailure)));
    const terminalRun = latestTerminalResultRun(
      childControls,
      childRun,
      heldForRestart ? taskResultRun : undefined,
    );
    const workState =
      task.result !== null ? "result_available" : heldForRestart ? "working" : taskWorkState;
    const runStatus = taskStatusForRun(taskResultRun ?? childRun);
    const status =
      task.result !== null
        ? taskStatusForRun(
            task.status === "completed" ||
              task.status === "failed" ||
              task.status === "cancelled" ||
              task.status === "interrupted"
              ? { status: task.status }
              : childRun,
          )
        : workState === "result_available"
          ? // A cancelled task's finished turn settles it as interrupted.
            task.cancelledRunId !== undefined && runStatus === "completed"
            ? "interrupted"
            : runStatus
          : runStatus === "queued" || runStatus === "starting"
            ? runStatus
            : "running";
    // Fetch assistant transcript records only when deriving an unstored result or a distinct follow-up summary.
    const summaryRun =
      task.result === null && isTerminalTaskStatus(status) ? taskResultRun : undefined;
    const latestSummaryRun =
      canExposeTaskRunResult(terminalRun) &&
      terminalRun.id !== childRun?.id &&
      terminalRun.id !== summaryRun?.id
        ? terminalRun
        : undefined;
    const runsNeedingText = [summaryRun, latestSummaryRun].filter(
      (run): run is OrchestrationV2Run => run !== undefined,
    );
    // Only the task's own result looks back for its report, and only among its own runs.
    const reportRuns =
      task.result === null &&
      taskResultRun !== undefined &&
      runsNeedingText.some((run) => run.id === taskResultRun.id)
        ? delegatedTaskReportRuns(childControls, taskResultRun)
        : [];
    const resultRunIds = [...new Set([...runsNeedingText, ...reportRuns].map((run) => run.id))];
    const resultRecords =
      resultRunIds.length === 0
        ? { messages: [], turnItems: [] }
        : yield* threadManagement
            .getThreadRecords(task.childThreadId, ["messages", "turnItems"], {
              messageRoles: ["assistant"],
              messageRunIds: resultRunIds,
              turnItemRunIds: resultRunIds,
              turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
            })
            .pipe(Effect.mapError(threadManagementFailure));
    const resultText = (run: OrchestrationV2Run) =>
      subagentResultForRun(
        {
          providerTurns: childControls.providerTurns,
          messages: [...childControls.messages, ...resultRecords.messages],
          turnItems: resultRecords.turnItems,
          runs: run.id === taskResultRun?.id ? reportRuns : [],
        },
        run,
      ).text;
    const derivedResult = summaryRun === undefined ? task.result : resultText(summaryRun);
    const latestTerminalSummary =
      latestSummaryRun === undefined ? null : resultText(latestSummaryRun);
    const resultTransfers = childControls.contextTransfers.filter(
      (transfer) =>
        transfer.type === "subagent_result" &&
        transfer.sourceThreadId === task.childThreadId &&
        transfer.targetThreadId === scope.thread.threadId,
    );
    const resultTransferForRun = (run: OrchestrationV2Run | undefined) =>
      !canExposeTaskRunResult(run)
        ? null
        : (resultTransfers.find((transfer) => transfer.sourcePoint.runId === run.id) ??
          (run.id === childRun?.id
            ? resultTransfers.find((transfer) => transfer.sourcePoint.runId === undefined)
            : undefined) ??
          null);
    const resultTransfer = taskResultTransfer(scope.thread.threadId, childControls, task) ?? null;
    const terminalStatus = terminalRun === undefined ? null : taskStatusForRun(terminalRun);
    const resultContextTransferId = resultTransfer?.id ?? null;
    const latestTerminalResultContextTransferId = resultTransferForRun(terminalRun)?.id ?? null;
    const executionRun =
      task.result === null
        ? (taskResultRun ?? childRun)
        : (childControls.runs.find((run) => run.id === resultTransfer?.sourcePoint.runId) ??
          childRun);
    const modelSelection = executionRun?.modelSelection ??
      childControls.thread.modelSelection ?? {
        instanceId: task.providerInstanceId,
        model: task.model,
      };
    const result = {
      taskId: task.id,
      childThreadId: task.childThreadId,
      link: formatThreadLink(
        { environmentId: scope.environmentId, threadId: task.childThreadId },
        childControls.thread.title,
      ),
      childRunId: childRun?.id ?? null,
      childNodeId: task.id,
      status,
      workState,
      hasPendingChildRuns: hasPendingChildRuns(childControls, childRun, limitedRunIds),
      providerInstanceId: modelSelection.instanceId,
      model: modelSelection.model,
      executedModel: runExecutedModel(childControls, executionRun),
      options: modelSelection.options ?? [],
      summary: derivedResult,
      resultContextTransferId,
      latestTerminalRunId: terminalRun?.id ?? null,
      latestTerminalStatus:
        terminalStatus !== null && isTerminalTaskStatus(terminalStatus) ? terminalStatus : null,
      latestTerminalSummary: latestTerminalSummary === derivedResult ? null : latestTerminalSummary,
      latestTerminalResultContextTransferId:
        latestTerminalResultContextTransferId === resultContextTransferId
          ? null
          : latestTerminalResultContextTransferId,
      hasPendingQuestion:
        !isTerminalTaskStatus(status) &&
        (recoveredQuestion ||
          childControls.runtimeRequests.some(
            (request) =>
              request.kind === "user_input" &&
              request.status === "pending" &&
              request.responseCapability.type === "live",
          )),
      pendingApproval:
        isTerminalTaskStatus(status) || task.completionDelivery?.state === "disposed"
          ? null
          : pendingTaskApproval(childControls, task.id, childRun),
      waitTimedOut,
      ...(task.fallbackAttribution === undefined
        ? {}
        : { fallbackAttribution: task.fallbackAttribution }),
      ...(task.attachedLocalDiff === undefined
        ? {}
        : { attachedLocalDiff: task.attachedLocalDiff }),
      ...(task.contextSource === undefined ? {} : { contextSource: task.contextSource }),
    } satisfies OrchestratorMcpDelegateTaskResult;
    const response: OrchestratorMcpDelegateTaskResult =
      endsTaskWait(result) ||
      task.completionDelivery?.state === "disposed" ||
      (isQuietFollowup(task, childControls.thread) && !followupWakesParent(childControls, task))
        ? result
        : { ...result, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT };
    if (
      acknowledgeTerminal &&
      isTerminalTaskStatus(status) &&
      task.completionDelivery?.state !== "acknowledged" &&
      task.completionDelivery?.state !== "disposed"
    ) {
      const parentProjection = yield* loadCallerRecords(scope.thread.threadId, ["runs"]);
      const observingRun = ThreadManagementService.latestActiveRun({
        runs: parentProjection.runs.filter(
          (run) => run.providerInstanceId === scope.thread.providerInstanceId,
        ),
      });
      const acknowledgementRequestKey = yield* requestKey(undefined);
      yield* threadManagement
        .dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: stableCommandId({
            scope,
            requestKey: acknowledgementRequestKey,
            operation: acknowledgementOperation,
          }),
          parentThreadId: scope.thread.threadId,
          taskId,
          observedByRunId: observingRun?.id ?? null,
        })
        .pipe(
          Effect.mapError((error) =>
            failure(
              "orchestration_error",
              `Unable to acknowledge delegated task ${taskId}: ${errorMessage(error)}`,
            ),
          ),
        );
    }
    if (resultRunIds.length > 0) observe?.("taskResultLookup", resultRecords.turnItems);
    return response;
  });

  /**
   * Blocks for `mode=wait`. A wait that ends without a terminal result, including an
   * interrupted tools/call, upgrades the wake so a later result still reaches the parent.
   */
  const awaitTask = Effect.fn("OrchestratorMcpService.awaitTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    wakePolicyRequestKey: string,
    requestedTimeoutMs: number | undefined,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = (effect) =>
      effect,
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    const timeoutMs = Math.min(
      MAX_WAIT_TIMEOUT_MS,
      Math.max(1, requestedTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
    );
    const upgradeWake = threadManagement
      .dispatch({
        type: "delegated_task.wake-policy",
        commandId: stableCommandId({
          scope,
          requestKey: wakePolicyRequestKey,
          operation: "delegate-task-wake-policy",
        }),
        parentThreadId: scope.thread.threadId,
        taskId,
        completionWake: "always",
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("orchestrator-mcp.delegate-task.wake-policy-failed", {
            taskId,
            outcome:
              error._tag === "OrchestratorCommandPreviouslyRejectedError"
                ? "previously_rejected"
                : "dispatch_failed",
            error,
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestrator-mcp.delegate-task.wake-policy-failed", {
            taskId,
            outcome: "defect",
            cause,
          }),
        ),
      );
    const delivered = (waited: Option.Option<OrchestratorMcpDelegateTaskResult>) =>
      Option.isSome(waited) && isTerminalTaskStatus(waited.value.status);
    // The finalizer runs uninterruptibly, and only the wait and the fallback read are
    // restored, so a cancel just before or after the wait still upgrades without the read
    // acknowledging a result the caller never receives.
    const waited = yield* restore(waitForTask(scope, taskId, timeoutMs)).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && delivered(exit.value) ? Effect.void : upgradeWake,
      ),
    );
    if (Option.isSome(waited) && delivered(waited)) return waited.value;
    return yield* restore(readTask(scope, taskId, Option.isNone(waited), true));
  });

  /**
   * A task that runs in a linked environment, answered from its row here:
   * the follower records its result once its thread there ends.
   */
  const readRemoteTask = Effect.fn("OrchestratorMcpService.readRemoteTask")(function* (
    scope: McpThreadInvocationScope,
    task: OrchestrationV2Subagent,
    waitTimedOut: boolean,
    acknowledgeTerminal: boolean,
    options?: {
      readonly remoteRunStatus?: OrchestrationV2RunStatus | null;
      readonly skipRemoteRunStatusProbe?: boolean;
    },
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    const status: OrchestratorMcpDelegateTaskResult["status"] =
      task.result === null
        ? (options?.remoteRunStatus !== undefined
            ? options.remoteRunStatus
            : options?.skipRemoteRunStatusProbe === true
              ? null
              : yield* remoteDelegation.runStatus(scope, task)) === "starting"
          ? "starting"
          : "running"
        : task.status === "completed" ||
            task.status === "failed" ||
            task.status === "cancelled" ||
            task.status === "interrupted"
          ? task.status
          : "completed";
    const terminal = isTerminalTaskStatus(status);
    if (
      acknowledgeTerminal &&
      terminal &&
      task.completionDelivery?.state !== "acknowledged" &&
      (task.completionDelivery?.state !== "disposed" || task.completionDelivery.sharedRemoteResult)
    ) {
      const parentProjection = yield* loadCallerRecords(scope.thread.threadId, ["runs"]);
      const observingRun = ThreadManagementService.latestActiveRun({
        runs: parentProjection.runs.filter(
          (run) => run.providerInstanceId === scope.thread.providerInstanceId,
        ),
      });
      yield* threadManagement
        .dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: stableCommandId({
            scope,
            requestKey: yield* requestKey(undefined),
            operation: "task-status-acknowledge",
          }),
          parentThreadId: scope.thread.threadId,
          taskId: task.id,
          observedByRunId: observingRun?.id ?? null,
        })
        .pipe(
          Effect.mapError((error) =>
            failure(
              "orchestration_error",
              `Unable to acknowledge delegated task ${task.id}: ${errorMessage(error)}`,
            ),
          ),
        );
    }
    return {
      taskId: task.id,
      childThreadId: null,
      ...(task.remoteChild === undefined
        ? {}
        : {
            remoteChild: task.remoteChild,
            link: formatThreadLink(task.remoteChild, task.remoteChild.title),
          }),
      childRunId: null,
      childNodeId: task.id,
      status,
      workState: terminal ? "result_available" : "working",
      hasPendingChildRuns: false,
      providerInstanceId: task.providerInstanceId,
      model: task.model,
      executedModel: task.executedModel ?? null,
      options: task.modelSelection?.options ?? [],
      summary: task.result,
      resultContextTransferId: null,
      latestTerminalRunId: null,
      latestTerminalStatus: terminal
        ? (status as OrchestratorMcpDelegateTaskResult["latestTerminalStatus"])
        : null,
      latestTerminalSummary: null,
      latestTerminalResultContextTransferId: null,
      // Its questions and approvals are answered in the environment it runs in.
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut,
      ...(task.fallbackAttribution === undefined
        ? {}
        : { fallbackAttribution: task.fallbackAttribution }),
      ...(task.attachedLocalDiff === undefined
        ? {}
        : { attachedLocalDiff: task.attachedLocalDiff }),
      ...(task.contextSource === undefined ? {} : { contextSource: task.contextSource }),
    } satisfies OrchestratorMcpDelegateTaskResult;
  });

  const waitForTask = Effect.fn("OrchestratorMcpService.waitForTask")(
    function* (scope: McpThreadInvocationScope, taskId: NodeId, _timeoutMs: number) {
      const streamError = (error: unknown) =>
        failure(
          "orchestration_error",
          `Unable to watch delegated task ${taskId}: ${errorMessage(error)}`,
        );
      // One global cursor before both reads captures later events from either thread.
      const afterSequence = yield* threadManagement
        .getThreadEventSequence(scope.thread.threadId)
        .pipe(Effect.mapError(streamError));
      const initial = yield* readTask(scope, taskId, false, true, "task-status-acknowledge", {
        skipRemoteRunStatusProbe: true,
      });
      if (endsTaskWait(initial)) {
        return Option.some(initial);
      }
      // One stream per event type, so transcript events never fill a buffer.
      // A remote task has no child here; its completion lands on the parent.
      const childThreadId = initial.childThreadId;
      const wakeEvents =
        childThreadId === null
          ? TASK_WAKE_EVENTS.filter(({ thread }) => thread === "parent")
          : TASK_WAKE_EVENTS;
      return yield* Stream.mergeAll(
        wakeEvents.map(({ thread, eventType }) =>
          threadManagement
            .streamStoredEventsFrom({
              threadId:
                thread === "parent" || childThreadId === null
                  ? scope.thread.threadId
                  : childThreadId,
              afterSequence,
              eventType,
            })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  thread === "child" ||
                  event.type !== "subagent.updated" ||
                  event.payload.id === taskId,
              ),
            ),
        ),
        { concurrency: "unbounded" },
      ).pipe(
        Stream.mapError(streamError),
        Stream.mapEffect(() =>
          readTask(scope, taskId, false, true, "task-status-acknowledge", {
            skipRemoteRunStatusProbe: true,
          }),
        ),
        Stream.filter(endsTaskWait),
        Stream.runHead,
      );
    },
    (effect, _scope, _taskId, timeoutMs) =>
      effect.pipe(Effect.timeoutOption(Duration.millis(timeoutMs)), Effect.map(Option.flatten)),
  );

  const refExists = (cwd: string, revision: string) =>
    gitDriver.resolveCommit({ cwd, revision }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  const resolveScheduledTaskBaseRef = Effect.fn(
    "OrchestratorMcpService.resolveScheduledTaskBaseRef",
  )(function* (cwd: string) {
    const remoteName = yield* gitDriver
      .resolvePrimaryRemoteName(cwd)
      .pipe(Effect.orElseSucceed(() => null));
    const conventional = ["main", "master"];
    if (remoteName !== null) {
      const remoteDefault = yield* gitDriver
        .resolveDefaultBranchName(cwd, remoteName)
        .pipe(Effect.orElseSucceed(() => null));
      // Fetch does not update a recorded HEAD, so it can outlive the branch it names.
      for (const branch of remoteDefault === null
        ? conventional
        : [remoteDefault, ...conventional]) {
        // Launch resolves a bare name through a local branch's upstream, or else assumes `origin`.
        if (yield* refExists(cwd, `refs/remotes/${remoteName}/${branch}`)) {
          return `${remoteName}/${branch}`;
        }
      }
    }
    // Local-only repositories, or a remote with neither a usable HEAD nor a conventional branch.
    for (const branch of conventional) {
      if (yield* refExists(cwd, `refs/heads/${branch}`)) return branch;
    }
    return "main";
  });

  const scheduledTaskWorkspaceStrategy = Effect.fn(
    "OrchestratorMcpService.scheduledTaskWorkspaceStrategy",
  )(function* (boundToThread: boolean, projectId: ProjectId) {
    if (boundToThread) return { type: "root" as const };
    const { workspaceRoot } = yield* requireProject(projectId);
    return {
      type: "worktree" as const,
      baseRef: yield* resolveScheduledTaskBaseRef(workspaceRoot),
      startFromOrigin: true,
    };
  });

  const scheduledTaskRunModes = Effect.fn("OrchestratorMcpService.scheduledTaskRunModes")(
    function* (task: ScheduledTask) {
      const modes = [{ runtimeMode: task.runtimeMode, interactionMode: task.interactionMode }];
      if (task.threadId === null) return modes;
      const bound = yield* threadManagement
        .getThreadShell(task.threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      return bound === null || bound.deletedAt !== null ? modes : [...modes, bound];
    },
  );

  const withinLimits = (
    limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
    modes: { readonly runtimeMode: RuntimeMode; readonly interactionMode: ProviderInteractionMode },
  ) =>
    runtimeModeRank(modes.runtimeMode) <= runtimeModeRank(limits.runtimeMode) &&
    interactionModeRank(modes.interactionMode) <= interactionModeRank(limits.interactionMode);

  /**
   * Creation returns a webhook URL only to callers allowed to start its runs: never a read-only
   * client, and a thread caller only with a live turn at modes covering every mode the task runs at.
   */
  const summarizeScheduledTask = Effect.fn("OrchestratorMcpService.summarizeScheduledTask")(
    function* (
      scope: McpInvocationScope,
      caller: {
        readonly parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined;
        readonly limits: {
          readonly runtimeMode: RuntimeMode;
          readonly interactionMode: ProviderInteractionMode;
        };
      },
      task: ScheduledTask,
    ) {
      const live =
        caller.parent === undefined
          ? scope.client?.access !== "read-only"
          : Exit.isSuccess(yield* Effect.exit(assertLiveCaller(scope, caller.parent)));
      const modes = yield* scheduledTaskRunModes(task).pipe(Effect.option);
      return scheduledTaskSummary(
        task,
        live &&
          Option.isSome(modes) &&
          modes.value.every((mode) => withinLimits(caller.limits, mode)),
      );
    },
  );

  const requireScheduledTaskWithinLimits = Effect.fn(
    "OrchestratorMcpService.requireScheduledTaskWithinLimits",
  )(function* (
    task: ScheduledTask,
    limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
  ) {
    for (const modes of yield* scheduledTaskRunModes(task)) {
      yield* resolveRuntimeMode(limits.runtimeMode, modes.runtimeMode);
      yield* resolveInteractionMode(limits.interactionMode, modes.interactionMode);
    }
  });

  /**
   * A scheduled task the caller may change: one whose runs execute at modes no
   * broader than the caller's own, so editing its prompt cannot run work above
   * the caller's limits.
   */
  const loadScheduledTask = Effect.fn("OrchestratorMcpService.loadScheduledTask")(function* (
    scheduledTaskId: ScheduledTask["id"],
    limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
  ): Effect.fn.Return<ScheduledTask, OrchestratorMcpFailure> {
    const { tasks } = yield* scheduledTasks
      .list()
      .pipe(
        Effect.mapError((error) =>
          failure("orchestration_error", `Could not load scheduled task: ${error.message}`),
        ),
      );
    const task = tasks.find((candidate) => candidate.id === scheduledTaskId);
    if (task === undefined) {
      return yield* failure("task_not_found", `Scheduled task ${scheduledTaskId} was not found.`);
    }
    yield* requireScheduledTaskWithinLimits(task, limits);
    return task;
  });

  return OrchestratorMcpService.of({
    scheduleTask: Effect.fn("OrchestratorMcpService.scheduleTask")(function* (scope, input) {
      const { parent, limits } = yield* loadCaller(scope, ["runs"]);
      const projectId = yield* resolveProjectTarget(scope, parent, input.projectId);
      yield* assertLiveCallerForOtherProject(scope, parent, projectId);
      const project = yield* requireProject(projectId);
      const bindToCurrentThread =
        input.bindToCurrentThread ??
        (parent !== undefined && parent.thread.projectId === projectId);
      if (bindToCurrentThread && (parent === undefined || parent.thread.projectId !== projectId)) {
        return yield* failure(
          "invalid_request",
          parent === undefined
            ? "bindToCurrentThread needs an agent running inside a T3 thread."
            : "bindToCurrentThread binds to this thread, which belongs to a different project.",
        );
      }
      let modelSelection = parent?.thread.modelSelection;
      if (modelSelection === undefined) {
        modelSelection = yield* projectDefaultModelSelection(project);
        if (isAgentCaller(scope)) {
          modelSelection = agentStartedSelection(
            modelSelection,
            yield* providerRegistry.getProviders,
            project.workspaceRoot,
          );
        }
      }
      const derivedTitle = promptTitle(input.prompt);
      const title =
        firstLineTitle(input.title) ?? (derivedTitle.length > 0 ? derivedTitle : "Scheduled task");
      // Scope the idempotency key by provider session so two callers
      // reusing the same clientRequestId cannot collide on one task row.
      const commandId =
        input.clientRequestId === undefined
          ? undefined
          : stableCommandId({
              scope,
              requestKey: input.clientRequestId,
              operation: "schedule-task",
            });
      const createdFrom = callerThread(scope);
      const upsertInput: ScheduledTaskUpsertInput = {
        title,
        prompt: input.prompt,
        enabled: input.enabled ?? true,
        schedule: input.schedule,
        projectId,
        threadId: bindToCurrentThread && parent !== undefined ? parent.thread.id : null,
        threadMode: input.freshSession
          ? "fresh_session"
          : bindToCurrentThread
            ? "continue"
            : "new_thread",
        workspaceStrategy: yield* scheduledTaskWorkspaceStrategy(bindToCurrentThread, projectId),
        modelSelection,
        runtimeMode: limits.runtimeMode,
        interactionMode: limits.interactionMode,
        ...(input.sendMode === undefined ? {} : { sendMode: input.sendMode }),
        ...(input.silentWhenNoOp === undefined ? {} : { silentWhenNoOp: input.silentWhenNoOp }),
        createdBy: "agent",
        creationSource: "mcp",
        ...(createdFrom === undefined ? {} : { createdFrom }),
        ...(commandId === undefined ? {} : { commandId }),
      };
      // A replayed key rewrites the task it created, which its user may since have raised or
      // rebound: that is an edit of the task as it now stands.
      if (commandId !== undefined) {
        const replayedId = ScheduledTaskService.scheduledTaskIdForCommand(commandId);
        const { tasks } = yield* scheduledTasks
          .list()
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not load scheduled task: ${error.message}`),
            ),
          );
        const replayed = tasks.find((candidate) => candidate.id === replayedId);
        if (replayed !== undefined) yield* requireScheduledTaskWithinLimits(replayed, limits);
      }
      const { task } = yield* scheduledTasks
        .upsert(upsertInput)
        .pipe(
          Effect.mapError((error) =>
            failure("orchestration_error", `Could not schedule task: ${error.message}`),
          ),
        );
      return yield* summarizeScheduledTask(scope, { parent, limits }, task);
    }),
    listScheduledTasks: Effect.fn("OrchestratorMcpService.listScheduledTasks")(
      function* (scope, input) {
        const { parent } = yield* loadCaller(scope, []);
        const projectId = input.projectId ?? parent?.thread.projectId;
        const { tasks } = yield* scheduledTasks
          .list()
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not list scheduled tasks: ${error.message}`),
            ),
          );
        return {
          tasks: tasks
            .filter(
              (task) =>
                (projectId === undefined || task.projectId === projectId) &&
                (input.scheduledTaskId === undefined || task.id === input.scheduledTaskId),
            )
            .map((task) => {
              const summary = scheduledTaskSummary(task, false);
              if (input.scheduledTaskId !== undefined) return summary;
              const { prompt: _prompt, ...row } = summary;
              return row;
            }),
        };
      },
    ),
    updateScheduledTask: Effect.fn("OrchestratorMcpService.updateScheduledTask")(
      function* (scope, input) {
        const { parent, limits } = yield* loadCaller(scope, ["runs"]);
        const existing = yield* loadScheduledTask(input.scheduledTaskId, limits);
        yield* assertLiveCallerForOtherProject(scope, parent, existing.projectId);
        if (
          input.bindToCurrentThread === true &&
          (parent === undefined || parent.thread.projectId !== existing.projectId)
        ) {
          return yield* failure(
            "invalid_request",
            parent === undefined
              ? "bindToCurrentThread needs an agent running inside a T3 thread."
              : "bindToCurrentThread binds to this thread, which belongs to a different project.",
          );
        }
        // A save keeps a bound thread unless the task goes back to new threads, so this pair
        // would leave runs in the old thread.
        if (
          input.bindToCurrentThread === false &&
          input.freshSession === true &&
          existing.threadId !== null
        ) {
          return yield* failure(
            "invalid_request",
            "To move this task to a new thread with fresh sessions, first unbind it with bindToCurrentThread: false, then set freshSession: true in a second call.",
          );
        }
        const threadId =
          input.bindToCurrentThread === undefined
            ? existing.threadId
            : input.bindToCurrentThread && parent !== undefined
              ? parent.thread.id
              : null;
        // Reset the workspace only when the binding flips, so unbinding cannot leave runs in the shared checkout.
        const workspaceStrategy =
          (threadId === null) === (existing.threadId === null)
            ? existing.workspaceStrategy
            : yield* scheduledTaskWorkspaceStrategy(threadId !== null, existing.projectId);
        const upsertInput: ScheduledTaskUpsertInput = {
          id: existing.id,
          requireExisting: true,
          title: firstLineTitle(input.title) ?? existing.title,
          prompt: input.prompt ?? existing.prompt,
          enabled: input.enabled ?? existing.enabled,
          schedule: input.schedule ?? existing.schedule,
          projectId: existing.projectId,
          threadId,
          threadMode:
            input.freshSession === undefined && input.bindToCurrentThread === undefined
              ? scheduledTaskThreadMode(existing)
              : (input.freshSession ??
                  (input.bindToCurrentThread !== false &&
                    scheduledTaskThreadMode(existing) === "fresh_session"))
                ? "fresh_session"
                : threadId === null &&
                    (input.bindToCurrentThread === false ||
                      scheduledTaskThreadMode(existing) === "new_thread")
                  ? "new_thread"
                  : "continue",
          workspaceStrategy,
          // Omitted keeps the stored mode, which may be one only Settings offers.
          ...(input.sendMode === undefined ? {} : { sendMode: input.sendMode }),
          ...(input.silentWhenNoOp === undefined ? {} : { silentWhenNoOp: input.silentWhenNoOp }),
          modelSelection: existing.modelSelection,
          runtimeMode: existing.runtimeMode,
          interactionMode: existing.interactionMode,
          createdBy: existing.createdBy,
          creationSource: existing.creationSource,
        };
        const { task } = yield* scheduledTasks
          .upsert(upsertInput)
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not update scheduled task: ${error.message}`),
            ),
          );
        return scheduledTaskSummary(task, false);
      },
    ),
    deleteScheduledTask: Effect.fn("OrchestratorMcpService.deleteScheduledTask")(
      function* (scope, input) {
        const { parent, limits } = yield* loadCaller(scope, ["runs"]);
        const existing = yield* loadScheduledTask(input.scheduledTaskId, limits);
        yield* assertLiveCallerForOtherProject(scope, parent, existing.projectId);
        yield* scheduledTasks
          .delete({ id: existing.id })
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not delete scheduled task: ${error.message}`),
            ),
          );
        return { scheduledTaskId: existing.id, deleted: true };
      },
    ),
    requestSecret: Effect.fn("OrchestratorMcpService.requestSecret")(function* (scope, input) {
      const { scope: threadScope, parent } = yield* loadThreadCaller(scope, "request_secret");
      const threadId = threadScope.thread.threadId;
      const run = ThreadManagementService.latestActiveRun(parent);
      if (
        run === undefined ||
        run.rootNodeId === null ||
        run.providerInstanceId !== threadScope.thread.providerInstanceId
      ) {
        return yield* failure(
          "parent_not_active",
          "Asking for a secret requires an active run owned by this MCP provider session.",
        );
      }
      if (
        input.fields !== undefined &&
        (input.value !== undefined || input.delivery === "secretRef")
      ) {
        return yield* failure(
          "invalid_request",
          '`fields` values are saved as files. Leave out `value` and `delivery: "secretRef"`.',
        );
      }
      const delivery = input.fields === undefined ? input.delivery : "file";
      // A secret the user already pasted needs no card: it goes straight to a file.
      if (input.value !== undefined) {
        if (input.delivery === "secretRef") {
          return yield* failure(
            "invalid_request",
            'A pasted `value` is saved as a file. Leave out `delivery: "secretRef"`.',
          );
        }
        const file = yield* secretRequests
          .savePasted({
            threadId,
            requestNamespace: scope.requestNamespace,
            requestKey: yield* requestKey(input.clientRequestId),
            value: input.value,
          })
          .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
        yield* Effect.annotateCurrentSpan({ "secret_request.status": "saved_pasted" });
        yield* Metrics.increment(Metrics.secretRequestsTotal, { status: "saved_pasted" });
        return { status: "saved" as const, file, note: SECRET_REQUEST_FILE_NOTE };
      }
      const runId = run.id;
      const nodeId = run.rootNodeId;
      const key = `${runId}:${yield* requestKey(input.clientRequestId)}`;
      const turnItemId = TurnItemId.make(
        `turn-item:secret-request:${stablePart(threadId)}:${stablePart(key)}`,
      );
      const record = (secretStatus: "pending" | "cancelled") =>
        threadManagement
          .dispatch({
            type: "secret_request.record",
            commandId: stableCommandId({
              scope,
              requestKey: key,
              operation: `secret-${secretStatus}`,
            }),
            threadId: threadId,
            runId,
            nodeId,
            turnItemId,
            label: input.label,
            reason: input.reason,
            ...(input.url === undefined ? {} : { url: input.url }),
            ...(input.placeholder === undefined ? {} : { placeholder: input.placeholder }),
            ...(delivery === "file" ? { delivery: "file" as const } : {}),
            ...(input.fields === undefined ? {} : { fields: input.fields }),
            secretStatus,
          })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "orchestration_error",
                `Could not record the secret request: ${errorMessage(error)}`,
              ),
            ),
          );
      // Only this call can hand the agent its ref, so the card must not
      // outlive it: a timeout, a failed wait or an aborted call closes it as
      // cancelled.
      const closeCard = record("cancelled").pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not close a secret request card", { error: error.message }),
        ),
      );

      const answered = yield* Effect.acquireUseRelease(
        record("pending"),
        () =>
          Effect.gen(function* () {
            while (true) {
              const projection = yield* threadManagement
                .getThreadRecords(threadId, ["runs", "turnItems"], {
                  turnItemTypes: ["secret_request"],
                  messageRoles: [],
                })
                .pipe(
                  Effect.mapError((error) =>
                    failure(
                      "orchestration_error",
                      `Unable to read the secret request: ${errorMessage(error)}`,
                    ),
                  ),
                );
              const item = projection.turnItems.find((candidate) => candidate.id === turnItemId);
              const current = projection.runs.find((candidate) => candidate.id === runId);
              if (item?.type === "secret_request" && item.secretStatus !== "pending") {
                if (item.secretStatus !== "cancelled") {
                  return { kind: "answered" as const, status: item.secretStatus };
                }
                return current !== undefined &&
                  !ThreadManagementService.isTerminalRunStatus(current.status) &&
                  current.rootNodeId === nodeId
                  ? { kind: "cancelled_in_run" as const }
                  : { kind: "cancelled" as const };
              }
              if (
                current === undefined ||
                ThreadManagementService.isTerminalRunStatus(current.status)
              ) {
                yield* record("cancelled");
                return { kind: "cancelled" as const };
              }
              // A steering restart replaced the run's root, so this request belonged to
              // the superseded attempt: its card can never be answered into that attempt,
              // and the call must stop blocking the agent's turn.
              if (current.rootNodeId !== nodeId) {
                yield* record("cancelled");
                return { kind: "cancelled" as const };
              }
              yield* Effect.sleep(Duration.millis(SECRET_REQUEST_POLL_INTERVAL_MS));
            }
          }).pipe(
            Effect.timeoutOption(
              Duration.millis(
                Math.min(
                  input.timeoutMs ?? DEFAULT_SECRET_REQUEST_TIMEOUT_MS,
                  MAX_SECRET_REQUEST_TIMEOUT_MS,
                ),
              ),
            ),
          ),
        (_, exit) => (Exit.isSuccess(exit) && Option.isSome(exit.value) ? Effect.void : closeCard),
      );
      if (Option.isSome(answered) && answered.value.kind === "cancelled_in_run") {
        // Let fast steers reach the provider before returning cancelled; bounded so adapters
        // whose steer waits on tool return (ACP, Cursor) never stall.
        yield* threadManagement
          .awaitActiveSteerDelivery(threadId)
          .pipe(Effect.timeoutOption(Duration.millis(SECRET_REQUEST_STEER_DELIVERY_WAIT_MS)));
      }
      const status = Option.isSome(answered)
        ? answered.value.kind === "answered"
          ? answered.value.status
          : ("cancelled" as const)
        : yield* threadManagement
            .getThreadRecords(threadId, ["turnItems"], {
              turnItemTypes: ["secret_request"],
              messageRoles: [],
            })
            .pipe(
              Effect.map((records) => {
                const item = records.turnItems.find((candidate) => candidate.id === turnItemId);
                return item?.type === "secret_request" &&
                  (item.secretStatus === "saved" || item.secretStatus === "declined")
                  ? item.secretStatus
                  : ("timed_out" as const);
              }),
              Effect.orElseSucceed(() => "timed_out" as const),
            );
      yield* Effect.annotateCurrentSpan({ "secret_request.status": status });
      yield* Metrics.increment(Metrics.secretRequestsTotal, { status });
      if (status !== "saved") return { status, note: SECRET_REQUEST_UNSAVED_NOTE[status] };
      if (delivery === "file") {
        const saved = yield* secretRequests
          .saveToFile({ threadId, turnItemId })
          .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
        return { status, ...saved, note: SECRET_REQUEST_FILE_NOTE };
      }
      const secretRef = yield* secretRequests.savedRef({ threadId: threadId, turnItemId });
      if (Option.isNone(secretRef)) {
        return yield* failure(
          "orchestration_error",
          "The user saved the secret, but it could not be read. Ask again with a new clientRequestId.",
        );
      }
      return { status, secretRef: secretRef.value };
    }),

    capabilities: Effect.fn("OrchestratorMcpService.capabilities")(function* (scope, input = {}) {
      const { parent, limits } = yield* loadCaller(scope, []);
      const cwd = parent === undefined ? undefined : yield* parentWorkspaceCwd(parent);
      const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
      );
      const enabledForCaller = (provider: ServerProvider) =>
        parent === undefined ||
        resolveProjectProviderInstanceEnabled(
          settings,
          parent.thread.projectId,
          provider.instanceId,
        );
      const providerInstances = yield* Effect.serviceOption(
        ProviderInstanceRegistry.ProviderInstanceRegistry,
      );
      if (input.refresh === true) {
        yield* providerRegistry.invalidateModelCaches({ cwd, fresh: true });
        yield* providerRegistry.refresh();
        if (Option.isSome(providerInstances)) {
          const refreshedProviders = yield* loadProviders;
          const instances = yield* providerInstances.value.listInstances;
          yield* Effect.forEach(
            instances.filter(
              (instance) =>
                instance.refreshModels !== undefined &&
                refreshedProviders.some(
                  (provider) =>
                    provider.instanceId === instance.instanceId &&
                    provider.enabled &&
                    provider.installed,
                ),
            ),
            (instance) =>
              (instance.refreshModels?.() ?? Effect.void).pipe(
                Effect.ignore({ log: true }),
                Effect.andThen(providerRegistry.refreshInstance(instance.instanceId)),
              ),
            { concurrency: "unbounded", discard: true },
          );
        }
      }
      const cachedProviders = yield* loadProviders;
      // Periodic health checks need a client lease, so a headless or peer-driven host re-probes here.
      const unhealthy =
        input.refresh === true
          ? []
          : cachedProviders.filter(
              (provider) =>
                provider.enabled &&
                provider.installed &&
                (provider.status === "error" || provider.auth.status === "unauthenticated") &&
                enabledForCaller(provider) &&
                orchestrationCapableInstanceIds.has(provider.instanceId),
            );
      yield* Effect.forEach(
        unhealthy,
        (provider) => providerRegistry.refreshInstance(provider.instanceId),
        { concurrency: "unbounded", discard: true },
      );
      const machineProviders = unhealthy.length > 0 ? yield* loadProviders : cachedProviders;
      const toScan =
        cwd === undefined
          ? []
          : machineProviders.filter(
              (provider) =>
                provider.enabled &&
                (input.refresh === true ||
                  !provider.workspaceSnapshots?.some((snapshot) => snapshot.cwd === cwd)),
            );
      if (cwd !== undefined && toScan.length > 0) {
        if (input.refresh === true) {
          // `fresh: true` drops sibling snapshots for `cwd`; run it once first so concurrent scans don't drop each other.
          const [first, ...rest] = toScan;
          if (first !== undefined) {
            yield* scanWorkspace(first.instanceId, cwd, true);
          }
          if (rest.length > 0) {
            yield* Effect.forEach(
              rest,
              (provider) => scanWorkspace(provider.instanceId, cwd, false),
              {
                concurrency: "unbounded",
                discard: true,
              },
            );
          }
        } else {
          yield* Effect.forEach(
            toScan,
            (provider) => scanWorkspace(provider.instanceId, cwd, false),
            {
              concurrency: "unbounded",
              discard: true,
            },
          );
        }
      }
      const providers = withWorkspaceModels(
        toScan.length > 0 ? yield* loadProviders : machineProviders,
        cwd,
      );
      const quotaSources = yield* loadUsageLimitSources;
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const inherited = parent?.thread.modelSelection;
      const inheritedDescriptors = providers
        .find((provider) => provider.instanceId === inherited?.instanceId)
        ?.models.find((model) => model.slug === inherited?.model)?.capabilities?.optionDescriptors;
      const callerSettings = resolveProjectSettings(
        settings,
        parent?.thread.projectId ?? null,
      ).settings;
      const searchTerms =
        input.search?.normalize("NFD").toLowerCase().split(/\s+/).filter(Boolean) ?? [];
      // Peer-originated calls and fenced threads must stay strictly local to prevent A -> B -> A recursion.
      const callerIsLinked =
        scope.client?.linked === true ||
        (parent?.thread.linkOrigin !== undefined && linkOriginIsFenced(parent.thread.linkOrigin));
      const linksAllowed =
        !callerIsLinked && scope.linkedEnvironments !== false && Option.isSome(peerModelCatalog);
      const rawProfiles = collectMcpDelegationProfiles(settings, inherited?.instanceId);
      const includePeers =
        linksAllowed &&
        (input.includeLinkedEnvironments === true ||
          (input.includeLinkedEnvironments !== false && searchTerms.length > 0));
      const remoteProfileEnvIds =
        input.includeLinkedEnvironments === false
          ? []
          : Array.from(
              new Set(
                rawProfiles.flatMap((entry) =>
                  entry.environmentId === undefined ? [] : [entry.environmentId],
                ),
              ),
            );
      const peerCatalogResult = includePeers
        ? yield* peerModelCatalog.value
            .listPeerCatalogs({
              ...(input.refresh === true ? { refresh: true } : {}),
              ...(input.search === undefined ? {} : { search: input.search }),
            })
            .pipe(Effect.orElseSucceed(() => ({ environments: [] as const })))
        : linksAllowed && remoteProfileEnvIds.length > 0
          ? yield* peerModelCatalog.value
              .listPeerCatalogs({
                environmentIds: remoteProfileEnvIds,
                ...(input.refresh === true ? { refresh: true } : {}),
                ...(input.search === undefined ? {} : { search: input.search }),
              })
              .pipe(Effect.orElseSucceed(() => ({ environments: [] as const })))
          : { environments: [] as const };
      const peerCatalogById = new Map(
        peerCatalogResult.environments.map((entry) => [entry.environmentId, entry]),
      );

      const localProfiles: Array<
        NonNullable<OrchestratorMcpCapabilitiesResult["profiles"]>[number]
      > = [];
      for (const profile of rawProfiles) {
        if (profile.environmentId !== undefined) {
          const peer = peerCatalogById.get(profile.environmentId);
          if (
            peer === undefined ||
            peer.status !== "reachable" ||
            peer.access === "read-only" ||
            profile.modelSelection === undefined
          ) {
            continue;
          }
          const remoteProvider = peer.providers.find(
            (candidate) => candidate.providerInstanceId === profile.modelSelection?.instanceId,
          );
          if (
            remoteProvider === undefined ||
            !remoteProvider.canRunChildTask ||
            remoteProvider.quotaStatus === "exhausted"
          ) {
            continue;
          }
          const remoteModel = remoteProvider.models.find(
            (candidate) => candidate.slug === profile.modelSelection?.model,
          );
          if (remoteModel === undefined && peer.partial !== true) continue;
          if (remoteModel?.quotaStatus === "exhausted") continue;
          const slug = delegationProfileSlug(profile);
          const searchable = [
            profile.name,
            slug,
            profile.description ?? "",
            profile.modelSelection.model,
            peer.label,
          ]
            .join(" ")
            .toLowerCase();
          if (!searchTerms.every((term) => searchable.includes(term))) continue;
          localProfiles.push({
            id: profile.id,
            ...(slug ? { slug } : {}),
            name: profile.name,
            ...(profile.description === undefined ? {} : { description: profile.description }),
            providerInstanceId: remoteProvider.providerInstanceId,
            driverKind: remoteProvider.driverKind,
            model: profile.modelSelection.model,
            environmentId: peer.environmentId,
            environmentLabel: peer.label,
            ...(profile.modelSelection.options === undefined ||
            profile.modelSelection.options.length === 0
              ? {}
              : { options: profile.modelSelection.options }),
          });
          continue;
        }
        const resolved = availableDelegationProfileTarget(
          profile,
          providers,
          settings,
          orchestrationCapableInstanceIds,
          parent?.thread.projectId,
          inherited,
          { usageLimitSources: quotaSources, now },
        );
        if (resolved === undefined) continue;
        const slug = delegationProfileSlug(profile);
        const searchable = [profile.name, slug, profile.description ?? "", resolved.selection.model]
          .join(" ")
          .toLowerCase();
        if (!searchTerms.every((term) => searchable.includes(term))) continue;
        // A persisted profile can hold options its model no longer declares; never advertise them.
        const descriptors = advertisedModel(resolved.provider, resolved.selection.model)
          ?.capabilities?.optionDescriptors;
        const options = knownOptions(
          withLegacyUltracodeEffort(descriptors, resolved.selection.options),
          descriptors,
        );
        localProfiles.push({
          id: profile.id,
          ...(slug ? { slug } : {}),
          name: profile.name,
          ...(profile.description === undefined ? {} : { description: profile.description }),
          providerInstanceId: resolved.provider.instanceId,
          driverKind: resolved.provider.driver,
          model: resolved.selection.model,
          ...(options === undefined || options.length === 0 ? {} : { options }),
          ...(profile.inheritsParentModel ? { inheritsParentModel: true } : {}),
        });
      }

      const localProviderCapabilities = providers.map((provider) => {
        // Snapshots list instances any project enables; delegate_task checks the caller's project.
        const baseConstraints = providerConstraints(
          enabledForCaller(provider) ? provider : { ...provider, enabled: false },
          orchestrationCapableInstanceIds.has(provider.instanceId),
        );
        const preferences = settings.providerModelPreferences?.[provider.instanceId];
        const allVisible = visibleModels(provider, preferences);
        let effectiveQuota: ExhaustedProviderQuota | undefined = exhaustedHttpProviderQuota({
          provider,
          now,
          usageLimitSources: quotaSources,
        });
        let visibleForListing: ReadonlyArray<ServerProviderModel> = allVisible;
        if (effectiveQuota === undefined) {
          if (allVisible.length === 0) {
            effectiveQuota = exhaustedProviderQuota({
              provider,
              model: null,
              usageLimitSources: quotaSources,
              now,
            });
          } else {
            const available: ServerProviderModel[] = [];
            let firstExhausted: ExhaustedProviderQuota | undefined;
            for (const model of allVisible) {
              const exhausted = exhaustedProviderQuota({
                provider,
                model: model.slug,
                usageLimitSources: quotaSources,
                now,
              });
              if (exhausted === undefined) {
                available.push(model);
              } else {
                firstExhausted ??= exhausted;
              }
            }
            if (available.length === 0) {
              effectiveQuota = firstExhausted;
            } else {
              visibleForListing = available;
            }
          }
        }
        const constraints =
          effectiveQuota === undefined
            ? baseConstraints
            : [...baseConstraints, exhaustedQuotaReason(effectiveQuota)];
        const isFavorite = (model: ServerProviderModel) =>
          (settings.favorites ?? []).some(
            (favorite) =>
              favorite.provider === provider.instanceId &&
              resolveModelFavoriteSlug([provider], favorite) === model.slug,
          );
        const { listed, omitted } = listCapabilityModels({
          provider,
          visible: visibleForListing,
          searchTerms,
          isPinned: (model) =>
            model.isCustom ||
            (inherited?.instanceId === provider.instanceId && inherited.model === model.slug) ||
            isFavorite(model),
        });
        const quotaStatus = resolveProviderQuotaStatus({
          provider,
          model: null,
          usageLimitSources: quotaSources,
          now,
        });
        return {
          providerInstanceId: provider.instanceId,
          driverKind: provider.driver,
          displayName: provider.displayName ?? null,
          quotaStatus,
          models: listed.map((model) => {
            const options = model.capabilities?.optionDescriptors ?? [];
            // The tier a child gets when its target names none, as resolveTarget picks it.
            const childOptions =
              inherited !== undefined && selectsModel(inherited, provider, model.slug)
                ? inherited.options
                : isAgentCaller(scope)
                  ? withoutUnrequestedFastTier(
                      savedModelOptions(callerSettings, provider, model.slug),
                      options,
                    )
                  : undefined;
            const serviceTier = childOptions?.find(
              ({ id }) => id === STANDARD_SERVICE_TIER.id,
            )?.value;
            return {
              id: model.slug,
              ...(model.name.toLowerCase() === model.slug.toLowerCase()
                ? {}
                : { label: model.name }),
              ...(options.length === 0
                ? {}
                : {
                    options: options.map((option) => capabilityModelOption(option, serviceTier)),
                  }),
              ...(isFavorite(model) ? { favorite: true as const } : {}),
            };
          }),
          ...(omitted === 0 ? {} : { omittedModels: omitted }),
          ...(provider.supportedRuntimeModes === undefined ||
          provider.supportedRuntimeModes.length === 0
            ? {}
            : { runtimeModes: [...provider.supportedRuntimeModes] }),
          canRunChildTask: constraints.length === 0,
          canRunCrossProviderChildTask: constraints.length === 0,
          constraints: [...constraints],
        };
      });

      const remoteProviderCapabilities = includePeers
        ? peerCatalogResult.environments.flatMap((peer) => {
            const linkRunnable = peer.status === "reachable" && peer.access !== "read-only";
            return peer.providers.flatMap((provider) => {
              const matchingModels = provider.models.filter((model) => {
                if (model.quotaStatus === "exhausted") return false;
                if (searchTerms.length === 0) return true;
                const haystack = [
                  model.slug,
                  model.name,
                  model.shortName ?? "",
                  provider.providerInstanceId,
                  provider.driverKind,
                  provider.displayName ?? "",
                  peer.label,
                ]
                  .join(" ")
                  .normalize("NFD")
                  .toLowerCase();
                return searchTerms.every((term) => haystack.includes(term));
              });
              if (searchTerms.length > 0 && matchingModels.length === 0) return [];
              const listed = matchingModels.slice(0, LISTED_MODEL_LIMIT);
              const omitted = Math.max(
                0,
                matchingModels.length - listed.length + (provider.omittedModels ?? 0),
              );
              const constraints: Array<string> = [];
              if (peer.status === "expired")
                constraints.push(`Linked environment ${peer.label} expired.`);
              else if (peer.status === "unreachable") {
                constraints.push(`Linked environment ${peer.label} is unreachable.`);
              }
              if (peer.access === "read-only") {
                constraints.push(`Linked environment ${peer.label} is read-only.`);
              }
              for (const reason of provider.unavailableReasons) {
                constraints.push(`Remote provider unavailable (${reason}).`);
              }
              const canRun =
                linkRunnable &&
                provider.canRunChildTask &&
                provider.quotaStatus !== "exhausted" &&
                constraints.length === 0;
              return [
                {
                  providerInstanceId: provider.providerInstanceId,
                  driverKind: provider.driverKind,
                  displayName: provider.displayName,
                  environmentId: peer.environmentId,
                  environmentLabel: peer.label,
                  peerStatus: peer.status,
                  quotaStatus: provider.quotaStatus,
                  models: listed.map((model) => ({
                    id: model.slug,
                    ...(model.name.toLowerCase() === model.slug.toLowerCase()
                      ? {}
                      : { label: model.name }),
                    ...(model.options === undefined || model.options.length === 0
                      ? {}
                      : { options: model.options }),
                    ...(model.favorite ? { favorite: true as const } : {}),
                  })),
                  ...(omitted === 0 ? {} : { omittedModels: omitted }),
                  ...(provider.runtimeModes === undefined || provider.runtimeModes.length === 0
                    ? {}
                    : { runtimeModes: [...provider.runtimeModes] }),
                  canRunChildTask: canRun,
                  canRunCrossProviderChildTask: canRun,
                  constraints,
                },
              ];
            });
          })
        : [];

      const linkedEnvironments =
        includePeers && peerCatalogResult.environments.length > 0
          ? peerCatalogResult.environments.map((peer) => ({
              environmentId: peer.environmentId,
              label: peer.label,
              status: peer.status,
              ...(peer.partial === true ? { partial: true } : {}),
            }))
          : undefined;

      return {
        parentThreadId: parent?.thread.id ?? null,
        inheritedProviderInstanceId: inherited?.instanceId ?? null,
        inheritedModel: inherited?.model ?? null,
        inheritedOptions:
          knownOptions(
            withLegacyUltracodeEffort(inheritedDescriptors, inherited?.options),
            inheritedDescriptors,
          ) ?? [],
        runtimeMode: limits.runtimeMode,
        interactionMode: limits.interactionMode,
        profiles: localProfiles,
        providers: [...localProviderCapabilities, ...remoteProviderCapabilities],
        ...(linkedEnvironments === undefined ? {} : { linkedEnvironments }),
        features: {
          appOwnedSubagents: true,
          asyncPolling: true,
          cancellation: true,
          batchThreadCreation: true,
          threadManagement: true,
          incrementalThreadRead: true,
          scheduledTasks: true,
          maxBatchThreads: 20,
        },
        next: ORCHESTRATOR_MCP_CAPABILITIES_NEXT,
      };
    }),
    delegateTask: Effect.fn("OrchestratorMcpService.delegateTask")(function* (callerScope, input) {
      const { scope, parent } = yield* loadThreadCaller(callerScope, "delegate_task");
      let title = firstLineTitle(input.title);
      const key = yield* requestKey(input.clientRequestId);
      const commandId = stableCommandId({
        scope,
        requestKey: key,
        operation: "delegate-task",
      });
      const remoteCommandId = CommandId.make(
        `command:mcp:${encodeURIComponent(scope.requestNamespace)}:remote-delegate:${encodeURIComponent(key)}`,
      );
      const decisionKey = `delegate:${scope.requestNamespace}\0${key}`;
      const boardRequest = input.board;
      if (boardRequest !== undefined && Option.isNone(coordinationBoard)) {
        return yield* failure(
          "orchestration_error",
          "Coordination boards are unavailable on this server, so delegate_task cannot register a board member.",
        );
      }
      let preparedBoardId: BoardId | undefined;
      let boardRegistered = false;
      let createdLocalTaskId: NodeId | undefined;
      let remoteRoutePinned = false;
      let remoteDispatchMayHaveSent = false;

      type DispatchedDelegation =
        | {
            readonly kind: "remote";
            readonly taskId: NodeId;
            readonly initialRunStatus?: OrchestrationV2RunStatus | null | undefined;
            readonly remoteChild?:
              | {
                  readonly environmentId: EnvironmentId;
                  readonly threadId: ThreadId;
                  readonly label: string;
                }
              | undefined;
          }
        | {
            readonly kind: "local";
            readonly taskId: NodeId;
            readonly childThreadId: ThreadId | null;
          };

      const resolveDelegatedContext = Effect.fn("OrchestratorMcpService.resolveDelegatedContext")(
        function* (
          contextInput: OrchestratorMcpDelegateTaskInput,
          targetProjectId: ProjectId,
          protectedBotThreadId: ThreadId | null | undefined,
        ): Effect.fn.Return<DelegatedTaskContextForkRequest | undefined, OrchestratorMcpFailure> {
          const validated = yield* validateDelegatedContextInput(contextInput);
          if (validated.mode === "fresh") return undefined;
          const sourceThreadId =
            validated.mode === "fork_parent" ? parent.thread.id : validated.sourceThreadId;
          const sourceShell = yield* threadManagement
            .getThreadShell(sourceThreadId)
            .pipe(Effect.mapError(threadManagementFailure));
          if (sourceShell === null || sourceShell.deletedAt !== null) {
            return yield* threadNotFound(
              threadManagement,
              scope,
              sourceThreadId,
              `Context source thread ${sourceThreadId} was not found.`,
            );
          }
          yield* authorizeDelegatedContextSource({
            scope,
            parentThread: parent.thread,
            targetProjectId,
            sourceShell,
            protectedBotThreadId,
          });
          return {
            mode: validated.mode,
            sourceThreadId,
            maxTokens: validated.maxTokens,
          } satisfies DelegatedTaskContextForkRequest;
        },
      );

      const dispatchPhase: Effect.Effect<DispatchedDelegation, OrchestratorMcpFailure> = Effect.gen(
        function* () {
          const isRetryOfLocalDelegation =
            input.clientRequestId !== undefined && (yield* threadManagement.hasReceipt(commandId));
          const isRetryOfRemoteDelegation =
            input.clientRequestId !== undefined &&
            !isRetryOfLocalDelegation &&
            (yield* threadManagement.hasReceipt(remoteCommandId));

          if (!isRetryOfLocalDelegation) {
            // Reject invalid context combinations before routing, probes, or any target work.
            yield* validateDelegatedContextInput(input);
          }

          if (isRetryOfRemoteDelegation) {
            const expectedRemoteTaskId = IdAllocator.derive.delegatedTaskNode({
              commandId: remoteCommandId,
            });
            const { subagents } = yield* loadThreadRecords(scope.thread.threadId, ["subagents"], {
              subagentIds: [expectedRemoteTaskId],
            });
            const existingRemoteTask = subagents.find(
              (task) => task.id === expectedRemoteTaskId && task.remoteChild !== undefined,
            );
            if (existingRemoteTask === undefined) {
              return yield* failure(
                "orchestration_error",
                `Remote delegated task receipt exists for clientRequestId "${input.clientRequestId}", but task ${expectedRemoteTaskId} could not be loaded. Refusing to re-route or launch a duplicate task.`,
              );
            }
            return {
              kind: "remote" as const,
              taskId: existingRemoteTask.id,
              initialRunStatus: undefined,
              ...(existingRemoteTask.remoteChild === undefined
                ? {}
                : { remoteChild: existingRemoteTask.remoteChild }),
            };
          }

          const parentRun =
            ThreadManagementService.latestActiveRun(parent) ??
            (yield* backgroundSubagentRun(scope, parent.thread.id));
          if (
            parentRun === undefined ||
            parentRun.rootNodeId === null ||
            parentRun.providerInstanceId !== scope.thread.providerInstanceId
          ) {
            return yield* failure(
              "parent_not_active",
              "Delegated tasks require an active run owned by this MCP provider session.",
            );
          }

          let agentSnapshot: AgentSnapshot | undefined;
          let agentRouteFallbacks: ReadonlyArray<
            import("@t3tools/shared/agentRouting").ExecutionCandidate
          > = [];
          let agentRemoteProjectIdByEnv: ReadonlyMap<EnvironmentId, ProjectId> | undefined;
          let agentRoutedRemote = false;
          let agentRoutedEnvironmentId: EnvironmentId | undefined;
          let agentRouteSourceProjectId: ProjectId | undefined;
          let verifyResolvedLocalAgentTools:
            | ((
                resolvedInstanceId: ProviderInstanceId,
                resolvedCwd: string | undefined,
              ) => Effect.Effect<void, OrchestratorMcpFailure>)
            | undefined;
          const fnv1aHashUint32 = (value: string): number => {
            let hash = 0x811c9dc5;
            for (let i = 0; i < value.length; i += 1) {
              hash ^= value.charCodeAt(i);
              hash = Math.imul(hash, 0x01000193);
            }
            return hash >>> 0;
          };
          const ensureBoardPrepared = Effect.fnUntraced(function* () {
            if (boardRequest === undefined || preparedBoardId !== undefined) return;
            if (Option.isNone(coordinationBoard)) {
              return yield* failure(
                "orchestration_error",
                "Coordination boards are unavailable on this server.",
              );
            }
            const isIdempotentRetry =
              input.clientRequestId !== undefined &&
              ((yield* threadManagement.hasReceipt(commandId)) ||
                (yield* threadManagement.hasReceipt(remoteCommandId)));
            const prepared = yield* coordinationBoard.value
              .setupBoardForDelegation({
                ownerThreadId: scope.thread.threadId,
                handle: boardRequest.handle,
                allowExistingHandle: isIdempotentRetry,
              })
              .pipe(Effect.mapError(boardFailure));
            preparedBoardId = prepared.board.boardId;
            input = {
              ...input,
              task: `${input.task.trimEnd()}\n\n${coordinationBoardPrompt({
                boardId: prepared.board.boardId,
                hostEnvironmentId: prepared.board.hostEnvironmentId,
                handle: boardRequest.handle,
              })}`,
            };
          });

          const dispatchRemoteDelegation = Effect.fn(
            "OrchestratorMcpService.dispatchRemoteDelegation",
          )(function* (params: {
            readonly environmentId: EnvironmentId;
            readonly environmentLabel: string;
            readonly effectiveInput: OrchestratorMcpDelegateTaskInput;
            readonly effectiveTarget: NonNullable<OrchestratorMcpDelegateTaskInput["target"]> & {
              readonly environmentId: EnvironmentId;
            };
            readonly sourceProjectId: ProjectId;
            readonly remoteProjectId?: ProjectId | undefined;
            readonly fallbackAttribution?: DelegatedTaskFallbackAttribution | undefined;
            readonly replayPayload?:
              | {
                  readonly remotePrompt?: string | undefined;
                  readonly attachedLocalDiff?:
                    | import("@t3tools/contracts").DelegatedTaskAttachedLocalDiff
                    | undefined;
                  readonly contextSource?: DelegatedTaskContextSource | undefined;
                }
              | undefined;
          }) {
            const baseTaskPrompt = taskPrompt(params.effectiveInput);
            if (baseTaskPrompt.length > REMOTE_LAUNCH_MESSAGE_MAX_CHARS) {
              return yield* failure(
                "invalid_request",
                'Prompt leaves no room within the 120,000-character remote message limit. Shorten the prompt or retry with workspaceContextMode: "remote-repo-only".',
              );
            }
            let workspacePrep: {
              readonly remotePrompt: string;
              readonly attachedLocalDiff?:
                | import("@t3tools/contracts").DelegatedTaskAttachedLocalDiff
                | undefined;
            };
            let remoteContextSource: DelegatedTaskContextSource | undefined;
            if (params.replayPayload !== undefined) {
              remoteContextSource = params.replayPayload.contextSource;
              workspacePrep = {
                remotePrompt: params.replayPayload.remotePrompt ?? baseTaskPrompt,
                attachedLocalDiff: params.replayPayload.attachedLocalDiff,
              };
            } else {
              // Resolve and authorize the context source before dirty-checkout checks.
              const contextFork = yield* resolveDelegatedContext(
                params.effectiveInput,
                params.sourceProjectId,
                scope.botThreadId ?? settings.botThreadId,
              );
              let snapshot: DelegatedContextSnapshot | undefined;
              let reserveChars = 0;
              if (contextFork !== undefined) {
                snapshot = yield* threadManagement
                  .prepareDelegatedContextSnapshot({
                    mode: contextFork.mode,
                    sourceThreadId: contextFork.sourceThreadId,
                    projectId: params.sourceProjectId,
                    requestedMaxTokens: contextFork.maxTokens,
                    remoteEnvironmentId: scope.environmentId,
                  })
                  .pipe(
                    Effect.mapError((error) =>
                      error._tag === "ThreadManagementThreadNotFoundError"
                        ? failure(
                            "thread_not_found",
                            `Context source thread ${contextFork.sourceThreadId} was not found.`,
                          )
                        : threadManagementFailure(error),
                    ),
                  );
                if (snapshot.hasEligibleSourceItems && !snapshot.hasContent) {
                  return yield* failure("invalid_request", DELEGATED_CONTEXT_BUDGET_REFUSAL);
                }
                const actualSnapshotChars = snapshot.hasContent
                  ? formatRemoteDelegatedContextBlock(snapshot, REMOTE_LAUNCH_MESSAGE_MAX_CHARS)
                      .block.length
                  : 0;
                if (snapshot.hasEligibleSourceItems && actualSnapshotChars === 0) {
                  return yield* failure(
                    "invalid_request",
                    'Prompt leaves no room within the 120,000-character remote message limit to attach the requested forked context snapshot. Shorten the prompt, lower contextMaxTokens, or retry with contextMode: "fresh".',
                  );
                }
                const availableForAdditions = Math.max(
                  0,
                  REMOTE_LAUNCH_MESSAGE_MAX_CHARS - baseTaskPrompt.length - 2,
                );
                reserveChars =
                  actualSnapshotChars === 0
                    ? 0
                    : Math.min(actualSnapshotChars + 2, Math.floor(availableForAdditions / 2));
              }
              workspacePrep = yield* prepareRemoteWorkspaceContext({
                parentThreadId: scope.thread.threadId,
                parentThread: parent.thread,
                sourceProjectId: params.sourceProjectId,
                targetEnvironmentLabel: params.environmentLabel,
                basePrompt: baseTaskPrompt,
                ...(reserveChars > 0 ? { reserveChars } : {}),
                workspaceContextMode: params.effectiveInput.workspaceContextMode,
                toolName: "delegate_task",
              }).pipe(
                Effect.provideService(ProjectService.ProjectService, projects),
                Effect.provideService(GitVcsDriver.GitVcsDriver, gitDriver),
              );
              if (contextFork !== undefined && snapshot !== undefined) {
                const composed = composeRemoteDelegatedPrompt({
                  basePrompt: workspacePrep.remotePrompt,
                  snapshot,
                });
                if (
                  (snapshot.hasEligibleSourceItems || snapshot.hasContent) &&
                  composed.contextSource === undefined
                ) {
                  return yield* failure(
                    "invalid_request",
                    'Prompt leaves no room within the 120,000-character remote message limit to attach the requested forked context snapshot. Shorten the prompt, lower contextMaxTokens, or retry with contextMode: "fresh".',
                  );
                }
                workspacePrep = { ...workspacePrep, remotePrompt: composed.prompt };
                remoteContextSource = composed.contextSource;
              }
            }
            if (workspacePrep.remotePrompt.length > REMOTE_LAUNCH_MESSAGE_MAX_CHARS) {
              return yield* failure(
                "invalid_request",
                'Prompt leaves no room within the 120,000-character remote message limit. Shorten the prompt or retry with workspaceContextMode: "remote-repo-only".',
              );
            }

            // Pin durably ONLY after workspace checks pass and immediately before sending to the peer.
            if (params.replayPayload === undefined && input.clientRequestId !== undefined) {
              yield* peerRouteDecisions.pin(decisionKey, {
                kind: "remote",
                environmentId: params.environmentId,
                environmentLabel: params.environmentLabel,
                ...(params.effectiveTarget.providerInstanceId === undefined
                  ? {}
                  : { providerInstanceId: params.effectiveTarget.providerInstanceId }),
                ...(params.effectiveTarget.driverKind === undefined
                  ? {}
                  : { driverKind: params.effectiveTarget.driverKind }),
                ...(params.effectiveTarget.model === undefined
                  ? {}
                  : { model: params.effectiveTarget.model }),
                ...(params.effectiveTarget.options === undefined
                  ? {}
                  : { options: params.effectiveTarget.options }),
                sourceProjectId: params.sourceProjectId,
                ...(params.remoteProjectId === undefined
                  ? {}
                  : { remoteProjectId: params.remoteProjectId }),
                ...(params.fallbackAttribution === undefined
                  ? {}
                  : { fallbackAttribution: params.fallbackAttribution }),
                ...(remoteContextSource === undefined
                  ? {}
                  : { contextSource: remoteContextSource }),
                ...(workspacePrep.attachedLocalDiff === undefined &&
                remoteContextSource === undefined
                  ? {}
                  : {
                      ...(workspacePrep.attachedLocalDiff === undefined
                        ? {}
                        : { attachedLocalDiff: workspacePrep.attachedLocalDiff }),
                      remotePrompt: workspacePrep.remotePrompt,
                    }),
                ...(agentSnapshot === undefined ? {} : { agent: agentSnapshot }),
              });
              remoteRoutePinned = true;
            }

            const effectiveTitle = firstLineTitle(params.effectiveInput.title);
            remoteDispatchMayHaveSent = true;
            const { taskId, initialRunStatus, remoteChild } = yield* remoteDelegation.delegate(
              scope,
              {
                ...params.effectiveInput,
                ...(effectiveTitle === undefined ? {} : { title: effectiveTitle }),
                target: params.effectiveTarget,
              },
              {
                sourceProjectId: params.sourceProjectId,
                ...(params.remoteProjectId === undefined
                  ? {}
                  : { remoteProjectId: params.remoteProjectId }),
                remotePrompt: workspacePrep.remotePrompt,
                ...(params.fallbackAttribution === undefined
                  ? {}
                  : { fallbackAttribution: params.fallbackAttribution }),
                ...(workspacePrep.attachedLocalDiff === undefined
                  ? {}
                  : { attachedLocalDiff: workspacePrep.attachedLocalDiff }),
                ...(remoteContextSource === undefined
                  ? {}
                  : { contextSource: remoteContextSource }),
                ...(agentSnapshot === undefined ? {} : { agent: agentSnapshot }),
              },
            );
            return {
              kind: "remote" as const,
              taskId,
              initialRunStatus,
              ...(remoteChild === undefined ? {} : { remoteChild }),
            };
          });

          const settings = yield* serverSettings.getSettings.pipe(
            Effect.mapError(() =>
              failure("orchestration_error", "Unable to read server settings."),
            ),
          );
          const branchNamingForProject = (projectId: ProjectId): BranchNamingOptions => {
            const projectSettings = resolveProjectSettings(settings, projectId).settings;
            return {
              mode: projectSettings.branchNamingMode,
              prefix: projectSettings.branchNamePrefix,
              instructions: projectSettings.branchNameInstructions,
            };
          };
          const requestedEnvId = input.target?.environmentId;
          const explicitTargetEnvId =
            input.target === undefined
              ? undefined
              : PeerForwarding.remoteTarget(callerScope, input.target.environmentId);
          const pinnedDecision =
            input.clientRequestId !== undefined
              ? yield* peerRouteDecisions.get(decisionKey)
              : undefined;
          const guardProfileMatch =
            input.profile === undefined
              ? undefined
              : matchDelegationProfile(
                  settings,
                  parent.thread.modelSelection.instanceId,
                  input.profile,
                );
          const rawGuardProfileRemoteEnvId =
            guardProfileMatch === undefined
              ? undefined
              : PeerForwarding.remoteTarget(callerScope, guardProfileMatch.environmentId);
          const guardProfileRemoteEnvironmentId =
            requestedEnvId === undefined ||
            (rawGuardProfileRemoteEnvId !== undefined &&
              explicitTargetEnvId === rawGuardProfileRemoteEnvId)
              ? rawGuardProfileRemoteEnvId
              : undefined;
          const parentProject = yield* projects.getById(parent.thread.projectId).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.orElseSucceed(() => undefined),
          );
          const isSameProjectRequest =
            (input.target?.projectId ?? parent.thread.projectId) === parent.thread.projectId;
          const callerIsLinked =
            scope.client?.linked === true ||
            (parent.thread.linkOrigin !== undefined &&
              linkOriginIsFenced(parent.thread.linkOrigin));
          const requestedModelForGuard =
            input.target?.model ?? guardProfileMatch?.modelSelection?.model;
          const hasCandidatePeers =
            !callerIsLinked &&
            scope.linkedEnvironments !== false &&
            Option.isSome(peerModelCatalog) &&
            (Option.isNone(peerLinks)
              ? true
              : yield* peerLinks.value.names.pipe(
                  Effect.map((entries) => entries.length > 0),
                  Effect.orElseSucceed(() => true),
                ));
          const mayAutoRouteRemote =
            pinnedDecision === undefined &&
            requestedEnvId === undefined &&
            requestedModelForGuard !== undefined &&
            hasCandidatePeers;
          if (
            !isRetryOfLocalDelegation &&
            pinnedDecision?.kind !== "remote" &&
            explicitTargetEnvId === undefined &&
            guardProfileRemoteEnvironmentId === undefined &&
            isSameProjectRequest &&
            input.isolation !== "worktree" &&
            !mayAutoRouteRemote &&
            (input.profile === undefined || guardProfileMatch !== undefined) &&
            requiresMultiRepoWorktreeIsolation(parent.thread, parentProject?.workspaceConfig)
          ) {
            return yield* failure(
              "invalid_request",
              "Delegate multi-repository work with worktree isolation so the child receives a complete independent repository group.",
            );
          }
          const providers = yield* loadProviders;
          const quotaSources = yield* loadUsageLimitSources;
          const now = DateTime.toEpochMillis(yield* DateTime.now);
          const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();

          let profile: ResolvedMcpDelegationProfile | undefined;
          let profileRemoteEnvironmentId: EnvironmentId | undefined;

          if (input.agentRef !== undefined && !isRetryOfLocalDelegation) {
            const pinnedAgent =
              pinnedDecision?.kind === "remote" ? pinnedDecision.agent : undefined;
            if (pinnedAgent !== undefined) {
              agentSnapshot = pinnedAgent;
            } else {
              const agentRef = input.agentRef;
              const agentPeerCatalogs =
                !callerIsLinked &&
                scope.linkedEnvironments !== false &&
                Option.isSome(peerModelCatalog)
                  ? (yield* peerModelCatalog.value
                      .listPeerCatalogs()
                      .pipe(Effect.orElseSucceed(() => ({ environments: [] as const }))))
                      .environments
                  : [];
              const resolvedAgent = resolveAgentDefinition({
                ref: agentRef,
                localEnvironmentId: scope.environmentId,
                localSettings: settings,
                peerCatalogs: agentPeerCatalogs,
              });
              if (resolvedAgent === null) {
                return yield* failure(
                  "invalid_request",
                  `Unknown agent "${agentRef.agentId}" on environment "${agentRef.ownerEnvironmentId}".`,
                );
              }
              agentSnapshot = resolvedAgent.snapshot;
              if (pinnedDecision === undefined) {
                const targetProjectIdForAgent = input.target?.projectId ?? parent.thread.projectId;
                const targetProjectRecord =
                  targetProjectIdForAgent === parent.thread.projectId
                    ? undefined
                    : Option.getOrUndefined(
                        yield* projects
                          .getById(targetProjectIdForAgent)
                          .pipe(Effect.orElseSucceed(() => Option.none())),
                      );
                const targetCwdForAgent =
                  targetProjectRecord !== undefined
                    ? targetProjectRecord.workspaceRoot
                    : yield* parentWorkspaceCwd(parent);
                const syncedState = Option.isSome(skillManager)
                  ? yield* skillManager.value.listSyncedState.pipe(
                      Effect.orElseSucceed(() => undefined),
                    )
                  : undefined;
                const tagSnapshot = Option.isSome(tagService)
                  ? yield* tagService.value.snapshot.pipe(Effect.orElseSucceed(() => undefined))
                  : undefined;
                const agentProjectRecord =
                  targetProjectRecord ??
                  (targetProjectIdForAgent === parent.thread.projectId ? parentProject : undefined);
                const isAgentScratch =
                  targetProjectIdForAgent === parent.thread.projectId &&
                  Option.isSome(managedFolders)
                    ? yield* managedFolders.value
                        .isScratchProject(targetProjectIdForAgent)
                        .pipe(Effect.orElseSucceed(() => false))
                    : false;
                const activeTagIds =
                  tagSnapshot !== undefined
                    ? (yield* resolveThreadEffectiveTags({
                        thread:
                          targetProjectIdForAgent === parent.thread.projectId
                            ? parent.thread
                            : {
                                projectId: targetProjectIdForAgent,
                                workspace: undefined,
                                workspaceConfiguration: undefined,
                                scratchTags: undefined,
                                inheritedTagIds: undefined,
                              },
                        environmentId: scope.environmentId,
                        tagSnapshot,
                        project: agentProjectRecord,
                        isScratch: isAgentScratch,
                        resolveRepositoryIdentity: Option.isSome(repositoryIdentityResolver)
                          ? (workspaceRoot) =>
                              repositoryIdentityResolver.value.resolve(workspaceRoot)
                          : undefined,
                      })).activeTagIds
                    : undefined;
                const selfInvocation = yield* resolveOptionalSelfInvocation;
                const hasExplicitTarget =
                  input.target?.model !== undefined ||
                  input.target?.providerInstanceId !== undefined;
                if (!hasExplicitTarget) {
                  const localCapabilities = collectLocalAgentCapabilities({
                    localEnvironmentId: scope.environmentId,
                    settings,
                    projectId: targetProjectIdForAgent,
                    providers,
                    ...(targetCwdForAgent === undefined ? {} : { cwd: targetCwdForAgent }),
                    ...(syncedState === undefined ? {} : { syncedState }),
                    ...(tagSnapshot === undefined ? {} : { tagSnapshot }),
                    ...(activeTagIds === undefined ? {} : { activeTagIds }),
                    ...(parent.thread.toolOverrides === undefined
                      ? {}
                      : { toolOverrides: parent.thread.toolOverrides }),
                    ...(selfInvocation === undefined ? {} : { selfInvocation }),
                  });
                  const matchingRepoResult =
                    input.isolation === "worktree" &&
                    Option.isSome(peerForwarding) &&
                    agentPeerCatalogs.length > 0
                      ? yield* resolveMatchingRepoEnvironments({
                          scope,
                          sourceProjectId: targetProjectIdForAgent,
                          candidateEnvironmentIds: agentPeerCatalogs.map(
                            (entry) => entry.environmentId,
                          ),
                          forwarding: peerForwarding.value,
                          projects,
                          repositoryIdentities: Option.getOrUndefined(repositoryIdentityResolver),
                        })
                      : undefined;
                  const matchingRepoIds = matchingRepoResult?.matchingRepoEnvironmentIds;
                  agentRemoteProjectIdByEnv = matchingRepoResult?.remoteProjectIdByEnvironment;
                  agentRouteSourceProjectId = targetProjectIdForAgent;
                  const environments = buildAgentRouteEnvironments({
                    localEnvironmentId: scope.environmentId,
                    localProviders: providers,
                    localSettings: settings,
                    localProjectId: targetProjectIdForAgent,
                    localUsageLimitSources: quotaSources,
                    nowMs: now,
                    localAvailableSkills: localCapabilities.availableSkills,
                    localAvailableMcpServers: localCapabilities.availableMcpServers,
                    localProjectDisabledSkills: localCapabilities.projectDisabledSkills,
                    localProjectDisabledMcpServers: localCapabilities.projectDisabledMcpServers,
                    ...(syncedState === undefined ? {} : { localSyncedState: syncedState }),
                    ...(targetCwdForAgent === undefined ? {} : { localCwd: targetCwdForAgent }),
                    ...(tagSnapshot === undefined ? {} : { localTagSnapshot: tagSnapshot }),
                    ...(activeTagIds === undefined ? {} : { localActiveTagIds: activeTagIds }),
                    ...(parent.thread.toolOverrides === undefined
                      ? {}
                      : { localToolOverrides: parent.thread.toolOverrides }),
                    peerCatalogs: agentPeerCatalogs,
                    matchingRepoEnvironmentIds: matchingRepoIds,
                    orchestrationCapableInstanceIds,
                  });
                  const route = routeResolvedAgent({
                    resolved: resolvedAgent,
                    localEnvironmentId: scope.environmentId,
                    workspaceMode:
                      input.isolation === "worktree" ? "worktree_from_origin" : "local",
                    environments,
                    environmentSelection: requestedEnvId !== undefined ? "manual" : "auto",
                    ...(requestedEnvId === undefined
                      ? {}
                      : { lockedEnvironmentId: requestedEnvId }),
                    selectionCursor: fnv1aHashUint32(commandId),
                    nowMs: now,
                  });
                  if (route.selected === null) {
                    const reasons = route.excludedReasons
                      .map((entry) =>
                        entry.missing?.length
                          ? `${entry.candidate.environmentId}/${entry.candidate.model}: ${entry.reason} (${entry.missing.join(", ")})`
                          : `${entry.candidate.environmentId}/${entry.candidate.model}: ${entry.reason}`,
                      )
                      .join("; ");
                    return yield* failure(
                      "provider_unavailable",
                      `No eligible target for agent "${resolvedAgent.agent.name}"${reasons ? ` (${reasons})` : ""}.`,
                    );
                  }
                  agentRouteFallbacks = route.fallbacks;
                  const chosen = route.selected;
                  agentRoutedEnvironmentId = chosen.environmentId;
                  if (
                    chosen.environmentId !== scope.environmentId &&
                    explicitTargetEnvId === undefined
                  ) {
                    agentRoutedRemote = true;
                  }
                  input = {
                    ...input,
                    target: {
                      ...input.target,
                      ...(chosen.environmentId !== scope.environmentId
                        ? { environmentId: chosen.environmentId }
                        : {}),
                      providerInstanceId: chosen.instanceId,
                      model: chosen.model,
                      ...(chosen.options === undefined ? {} : { options: chosen.options }),
                    },
                  };
                } else if (
                  explicitTargetEnvId === undefined &&
                  ((agentSnapshot.mcp?.required?.length ?? 0) > 0 ||
                    (agentSnapshot.skills?.required?.length ?? 0) > 0)
                ) {
                  // Validate against the final provider instance resolved by resolveLocalTarget.
                  const snapshotForCheck = agentSnapshot;
                  const agentNameForCheck = resolvedAgent.agent.name;
                  verifyResolvedLocalAgentTools = Effect.fn(
                    "OrchestratorMcpService.verifyResolvedLocalAgentTools",
                  )(function* (resolvedInstanceId, resolvedCwd) {
                    const resolvedCapabilities = collectLocalAgentCapabilities({
                      localEnvironmentId: scope.environmentId,
                      settings,
                      projectId: targetProjectIdForAgent,
                      providers,
                      targetProviderInstanceId: resolvedInstanceId,
                      ...(resolvedCwd === undefined ? {} : { cwd: resolvedCwd }),
                      ...(syncedState === undefined ? {} : { syncedState }),
                      ...(tagSnapshot === undefined ? {} : { tagSnapshot }),
                      ...(activeTagIds === undefined ? {} : { activeTagIds }),
                      ...(parent.thread.toolOverrides === undefined
                        ? {}
                        : { toolOverrides: parent.thread.toolOverrides }),
                      ...(selfInvocation === undefined ? {} : { selfInvocation }),
                    });
                    const evaluation = evaluateAgentToolScope(
                      settings,
                      targetProjectIdForAgent,
                      parent.thread.toolOverrides,
                      {
                        agentSnapshot: snapshotForCheck,
                        availableSkillNames: resolvedCapabilities.availableSkills,
                        ...(selfInvocation === undefined ? {} : { selfInvocation }),
                      },
                    );
                    if (
                      evaluation.missingRequired.mcp.length > 0 ||
                      evaluation.missingRequired.skills.length > 0
                    ) {
                      const missing = [
                        ...evaluation.missingRequired.mcp.map((name) => `mcp:${name}`),
                        ...evaluation.missingRequired.skills.map((name) => `skill:${name}`),
                      ];
                      return yield* failure(
                        "provider_unavailable",
                        `Local environment is missing required tools for agent "${agentNameForCheck}" (${missing.join(", ")}).`,
                      );
                    }
                  });
                }
              }
            }
          }

          if (input.profile !== undefined) {
            const matched = guardProfileMatch;
            if (matched === undefined) {
              if (!isRetryOfLocalDelegation) {
                const mcpProfiles = collectMcpDelegationProfiles(
                  settings,
                  parent.thread.modelSelection.instanceId,
                );
                const available = mcpProfiles.filter(
                  (entry) =>
                    entry.environmentId !== undefined ||
                    availableDelegationProfileTarget(
                      entry,
                      providers,
                      settings,
                      orchestrationCapableInstanceIds,
                      input.target?.projectId ?? parent.thread.projectId,
                      parent.thread.modelSelection,
                      { usageLimitSources: quotaSources, now },
                    ) !== undefined,
                );
                return yield* failure(
                  "invalid_request",
                  `Unknown agent profile "${input.profile}". Available: ${available.map((entry) => `${entry.name} (${delegationProfileSlug(entry) || entry.id})`).join(", ") || "none"}.`,
                );
              }
            } else {
              profile = matched;
              const rawProfileRemoteEnvironmentId = PeerForwarding.remoteTarget(
                callerScope,
                matched.environmentId,
              );
              const matchesProfileRemoteEnvironment =
                rawProfileRemoteEnvironmentId !== undefined &&
                explicitTargetEnvId === rawProfileRemoteEnvironmentId;
              // Never let a profile override a different explicit caller environmentId or a chosen Agent route.
              const allowProfileRemoteEnvironment =
                agentRoutedEnvironmentId === undefined &&
                (requestedEnvId === undefined || matchesProfileRemoteEnvironment);
              profileRemoteEnvironmentId = allowProfileRemoteEnvironment
                ? rawProfileRemoteEnvironmentId
                : undefined;
              const profileRemoteBlocked =
                rawProfileRemoteEnvironmentId !== undefined && !allowProfileRemoteEnvironment;
              if (
                explicitTargetEnvId !== undefined &&
                profileRemoteEnvironmentId === undefined &&
                matched.modelSelection !== undefined &&
                input.target?.model === undefined
              ) {
                return yield* failure(
                  "invalid_request",
                  "Agent profiles use local provider instances. Omit profile for remote delegation and select a target from that environment's capabilities.",
                );
              }
              if (matched.modelSelection === undefined) {
                input = {
                  ...input,
                  task: composeDelegatedTaskPrompt(profile.prompt, input.task),
                  title: input.title ?? firstLineTitle(input.task),
                };
                title = firstLineTitle(input.title);
              } else {
                const profileSelection = matched.modelSelection;
                const currentRemoteTargetEnvId =
                  input.target === undefined
                    ? undefined
                    : PeerForwarding.remoteTarget(callerScope, input.target.environmentId);
                const targetGoesRemote =
                  (currentRemoteTargetEnvId ?? profileRemoteEnvironmentId) !== undefined;
                const switchesProvider =
                  profileRemoteBlocked ||
                  (input.target?.providerInstanceId !== undefined
                    ? input.target.providerInstanceId !== profileSelection.instanceId
                    : input.target?.driverKind !== undefined);
                const explicitOptions = input.target?.options;
                const resolvedModel =
                  input.target?.model ?? (switchesProvider ? undefined : profileSelection.model);
                const rawBaseOptions = switchesProvider ? undefined : profileSelection.options;
                const resolvedProvider =
                  targetGoesRemote || resolvedModel === undefined
                    ? undefined
                    : providers.find(
                        (entry) =>
                          entry.instanceId ===
                          (input.target?.providerInstanceId ?? profileSelection.instanceId),
                      );
                const baseOptions = (() => {
                  if (
                    rawBaseOptions === undefined ||
                    resolvedModel === undefined ||
                    resolvedProvider === undefined
                  ) {
                    return rawBaseOptions;
                  }
                  const descriptors = advertisedModel(resolvedProvider, resolvedModel)?.capabilities
                    ?.optionDescriptors;
                  if (descriptors === undefined) return rawBaseOptions;
                  return knownOptions(
                    withLegacyUltracodeEffort(descriptors, rawBaseOptions),
                    descriptors,
                  );
                })();
                const options: ReadonlyArray<ProviderOptionSelection> | undefined =
                  explicitOptions?.length === 0
                    ? []
                    : explicitOptions !== undefined
                      ? [
                          ...explicitOptions,
                          ...(baseOptions ?? []).filter(
                            (option) =>
                              !explicitOptions.some((explicit) => explicit.id === option.id),
                          ),
                        ]
                      : baseOptions === undefined || baseOptions.length === 0
                        ? undefined
                        : baseOptions;
                const keepProfileInstance =
                  !profileRemoteBlocked &&
                  (!targetGoesRemote ||
                    (profileRemoteEnvironmentId !== undefined &&
                      (currentRemoteTargetEnvId === undefined ||
                        currentRemoteTargetEnvId === profileRemoteEnvironmentId)));
                input = {
                  ...input,
                  task: composeDelegatedTaskPrompt(profile.prompt, input.task),
                  title: input.title ?? firstLineTitle(input.task),
                  target: {
                    ...input.target,
                    ...(profileRemoteEnvironmentId !== undefined &&
                    requestedEnvId === undefined &&
                    agentRoutedEnvironmentId === undefined
                      ? { environmentId: profileRemoteEnvironmentId }
                      : {}),
                    ...(input.target?.providerInstanceId !== undefined
                      ? { providerInstanceId: input.target.providerInstanceId }
                      : input.target?.driverKind === undefined && keepProfileInstance
                        ? { providerInstanceId: profileSelection.instanceId }
                        : {}),
                    ...(resolvedModel === undefined ? {} : { model: resolvedModel }),
                    ...(options === undefined ? {} : { options }),
                  },
                };
                title = firstLineTitle(input.title);
              }
            }
          }

          const effectiveExplicitEnvId =
            input.target === undefined
              ? undefined
              : PeerForwarding.remoteTarget(callerScope, input.target.environmentId);

          let fallbackAttribution: DelegatedTaskFallbackAttribution | undefined =
            pinnedDecision?.kind === "local" ? pinnedDecision.fallbackAttribution : undefined;

          if (isRetryOfLocalDelegation) {
            const expectedLocalTaskId = IdAllocator.derive.delegatedTaskNode({ commandId });
            const existingLocalTask = yield* loadThreadRecords(
              scope.thread.threadId,
              ["subagents"],
              { subagentIds: [expectedLocalTaskId] },
            ).pipe(
              Effect.map(({ subagents }) =>
                subagents.find((task) => task.id === expectedLocalTaskId),
              ),
              Effect.orElseSucceed(() => undefined),
            );
            if (
              pinnedDecision?.kind === "local" ||
              effectiveExplicitEnvId !== undefined ||
              existingLocalTask?.fallbackAttribution !== undefined
            ) {
              const acceptedSelection =
                existingLocalTask?.modelSelection ??
                (pinnedDecision?.kind === "local" ? pinnedDecision.modelSelection : undefined);
              if (acceptedSelection !== undefined) {
                input = {
                  ...input,
                  target: {
                    ...(effectiveExplicitEnvId === undefined &&
                    input.target?.projectId !== undefined
                      ? { projectId: input.target.projectId }
                      : {}),
                    providerInstanceId: acceptedSelection.instanceId,
                    model: acceptedSelection.model,
                    ...(acceptedSelection.options === undefined
                      ? {}
                      : { options: acceptedSelection.options }),
                  },
                };
              }
              if (fallbackAttribution === undefined) {
                fallbackAttribution = existingLocalTask?.fallbackAttribution;
              }
            }
          } else if (pinnedDecision?.kind === "remote") {
            // Replay a durably pinned post-guard remote request directly to the same peer so a
            // lost reply or restart never re-routes to a different machine or falls back locally.
            remoteRoutePinned = true;
            if (input.board !== undefined && pinnedDecision.remotePrompt === undefined) {
              yield* ensureBoardPrepared();
            }
            return yield* dispatchRemoteDelegation({
              environmentId: pinnedDecision.environmentId,
              environmentLabel: pinnedDecision.environmentLabel,
              effectiveInput: input,
              effectiveTarget: {
                environmentId: pinnedDecision.environmentId,
                ...(pinnedDecision.providerInstanceId === undefined
                  ? {}
                  : { providerInstanceId: pinnedDecision.providerInstanceId }),
                ...(pinnedDecision.driverKind === undefined
                  ? {}
                  : { driverKind: pinnedDecision.driverKind }),
                ...(pinnedDecision.model === undefined ? {} : { model: pinnedDecision.model }),
                ...(pinnedDecision.options === undefined
                  ? input.target?.options === undefined
                    ? {}
                    : { options: input.target.options }
                  : { options: pinnedDecision.options }),
                ...(pinnedDecision.remoteProjectId === undefined
                  ? {}
                  : { projectId: pinnedDecision.remoteProjectId }),
              },
              sourceProjectId: pinnedDecision.sourceProjectId ?? parent.thread.projectId,
              ...(pinnedDecision.remoteProjectId === undefined
                ? {}
                : { remoteProjectId: pinnedDecision.remoteProjectId }),
              fallbackAttribution: pinnedDecision.fallbackAttribution,
              replayPayload: {
                remotePrompt: pinnedDecision.remotePrompt,
                attachedLocalDiff: pinnedDecision.attachedLocalDiff,
                contextSource: pinnedDecision.contextSource,
              },
            });
          } else if (pinnedDecision?.kind === "local") {
            input = {
              ...input,
              target: {
                ...(effectiveExplicitEnvId === undefined && input.target?.projectId !== undefined
                  ? { projectId: input.target.projectId }
                  : {}),
                providerInstanceId: pinnedDecision.modelSelection.instanceId,
                model: pinnedDecision.modelSelection.model,
                ...(pinnedDecision.modelSelection.options === undefined
                  ? {}
                  : { options: pinnedDecision.modelSelection.options }),
              },
            };
          }
          // Resolve explicit remote target OR cross-environment auto-routing before local target resolution.
          const sourceProjectIdForLocal =
            effectiveExplicitEnvId === undefined
              ? (input.target?.projectId ?? parent.thread.projectId)
              : parent.thread.projectId;
          const resolveLocalScopedProviders = Effect.fn(
            "OrchestratorMcpService.resolveLocalScopedProviders",
          )(function* (projectId: ProjectId) {
            const projectRecord =
              projectId === parent.thread.projectId
                ? undefined
                : Option.getOrUndefined(
                    yield* projects
                      .getById(projectId)
                      .pipe(Effect.orElseSucceed(() => Option.none())),
                  );
            const cwd =
              projectRecord !== undefined
                ? projectRecord.workspaceRoot
                : yield* parentWorkspaceCwd(parent);
            return withWorkspaceModels(providers, cwd);
          });
          const tryLocalFallbackForFailure = Effect.fn(
            "OrchestratorMcpService.tryLocalFallbackForFailure",
          )(function* (failed: {
            readonly environmentId?: EnvironmentId | undefined;
            readonly environmentLabel?: string | undefined;
            readonly providerInstanceId: ServerProvider["instanceId"];
            readonly model: string | null;
            readonly reason: string;
            readonly localCandidates: ReadonlyArray<LocalModelCandidate>;
            readonly fallbackProjectId: ProjectId;
          }) {
            if (
              input.agentRef !== undefined ||
              (failed.fallbackProjectId === parent.thread.projectId &&
                input.isolation !== "worktree" &&
                requiresMultiRepoWorktreeIsolation(parent.thread, parentProject?.workspaceConfig))
            ) {
              return false;
            }
            const resolvedFallback = resolveProviderUnavailableFallback({
              settings,
              projectId: failed.fallbackProjectId,
              failed: {
                environmentId: failed.environmentId,
                environmentLabel: failed.environmentLabel,
                providerInstanceId: failed.providerInstanceId,
                model: failed.model,
                reason: failed.reason,
              },
              localCandidates: failed.localCandidates,
              cooldownStore: fallbackCooldownStore,
              nowMs: now,
            });
            if (resolvedFallback.kind === "fallback") {
              fallbackAttribution = resolvedFallback.attribution;
              input = {
                ...input,
                target: {
                  ...(failed.fallbackProjectId === parent.thread.projectId
                    ? {}
                    : { projectId: failed.fallbackProjectId }),
                  providerInstanceId: resolvedFallback.selection.instanceId,
                  model: resolvedFallback.selection.model,
                  ...(resolvedFallback.selection.options === undefined
                    ? {}
                    : { options: resolvedFallback.selection.options }),
                },
              };
              if (input.clientRequestId !== undefined) {
                yield* peerRouteDecisions.pin(decisionKey, {
                  kind: "local",
                  modelSelection: resolvedFallback.selection,
                  fallbackAttribution: resolvedFallback.attribution,
                });
              }
              return true;
            }
            return false;
          });

          if (
            !isRetryOfLocalDelegation &&
            effectiveExplicitEnvId !== undefined &&
            pinnedDecision?.kind !== "local"
          ) {
            // Read the display label from local peer storage to avoid a redundant live catalog fetch.
            const peerLabel =
              !callerIsLinked && scope.linkedEnvironments !== false && Option.isSome(peerLinks)
                ? ((yield* peerLinks.value.get(effectiveExplicitEnvId).pipe(
                    Effect.map((link) => Option.getOrUndefined(link)?.label),
                    Effect.orElseSucceed(() => undefined),
                  )) ?? effectiveExplicitEnvId)
                : effectiveExplicitEnvId;
            const remoteSourceProjectId = agentRoutedRemote
              ? (agentRouteSourceProjectId ?? input.target?.projectId ?? parent.thread.projectId)
              : profileRemoteEnvironmentId !== undefined && explicitTargetEnvId === undefined
                ? (input.target?.projectId ?? parent.thread.projectId)
                : parent.thread.projectId;
            const explicitRemoteProjectId = agentRoutedRemote
              ? agentRemoteProjectIdByEnv?.get(effectiveExplicitEnvId)
              : profileRemoteEnvironmentId !== undefined && explicitTargetEnvId === undefined
                ? undefined
                : input.target?.projectId;
            yield* ensureBoardPrepared();
            const remoteExit = yield* Effect.exit(
              dispatchRemoteDelegation({
                environmentId: effectiveExplicitEnvId,
                environmentLabel: peerLabel,
                effectiveInput: input,
                effectiveTarget: {
                  ...input.target!,
                  environmentId: effectiveExplicitEnvId,
                  ...(explicitRemoteProjectId === undefined
                    ? { projectId: undefined }
                    : { projectId: explicitRemoteProjectId }),
                },
                sourceProjectId: remoteSourceProjectId,
                ...(explicitRemoteProjectId === undefined
                  ? {}
                  : { remoteProjectId: explicitRemoteProjectId }),
              }),
            );
            if (Exit.isSuccess(remoteExit)) {
              return remoteExit.value;
            }
            const remoteCandidatesToTry = agentRouteFallbacks.length > 0 ? agentRouteFallbacks : [];
            let lastRemoteExit = remoteExit;
            let succeededRemote = false;
            const firstError = lastRemoteExit.cause.reasons.find((reason) => reason._tag === "Fail")
              ?.error as OrchestratorMcpFailure | undefined;
            if (firstError !== undefined && isDefinitelyNotDispatched(firstError)) {
              remoteDispatchMayHaveSent = false;
              if (input.clientRequestId !== undefined) {
                yield* peerRouteDecisions.clear(decisionKey);
                remoteRoutePinned = false;
              }
            }
            if (
              Exit.isFailure(lastRemoteExit) &&
              remoteCandidatesToTry.length > 0 &&
              firstError !== undefined &&
              isDeterministicPreDispatchUnavailable(firstError)
            ) {
              for (let idx = 0; idx < remoteCandidatesToTry.length; idx += 1) {
                const fallbackCandidate = remoteCandidatesToTry[idx]!;
                if (fallbackCandidate.environmentId === scope.environmentId) {
                  if (input.clientRequestId !== undefined) {
                    yield* peerRouteDecisions.clear(decisionKey);
                    remoteRoutePinned = false;
                  }
                  agentRouteFallbacks = remoteCandidatesToTry.slice(idx + 1);
                  input = {
                    ...input,
                    target: {
                      ...(remoteSourceProjectId === parent.thread.projectId
                        ? {}
                        : { projectId: remoteSourceProjectId }),
                      providerInstanceId: fallbackCandidate.instanceId,
                      model: fallbackCandidate.model,
                      ...(fallbackCandidate.options === undefined
                        ? {}
                        : { options: fallbackCandidate.options }),
                    },
                  };
                  succeededRemote = true;
                  break;
                }
                const candidateLabel =
                  !callerIsLinked && scope.linkedEnvironments !== false && Option.isSome(peerLinks)
                    ? ((yield* peerLinks.value.get(fallbackCandidate.environmentId).pipe(
                        Effect.map((link) => Option.getOrUndefined(link)?.label),
                        Effect.orElseSucceed(() => undefined),
                      )) ?? fallbackCandidate.environmentId)
                    : fallbackCandidate.environmentId;
                const fallbackRemoteProjectId = agentRemoteProjectIdByEnv?.get(
                  fallbackCandidate.environmentId,
                );
                const retryExit = yield* Effect.exit(
                  dispatchRemoteDelegation({
                    environmentId: fallbackCandidate.environmentId,
                    environmentLabel: candidateLabel,
                    effectiveInput: input,
                    effectiveTarget: {
                      environmentId: fallbackCandidate.environmentId,
                      providerInstanceId: fallbackCandidate.instanceId,
                      model: fallbackCandidate.model,
                      ...(fallbackCandidate.options === undefined
                        ? {}
                        : { options: fallbackCandidate.options }),
                      ...(fallbackRemoteProjectId === undefined
                        ? {}
                        : { projectId: fallbackRemoteProjectId }),
                    },
                    sourceProjectId: remoteSourceProjectId,
                    ...(fallbackRemoteProjectId === undefined
                      ? {}
                      : { remoteProjectId: fallbackRemoteProjectId }),
                  }),
                );
                if (Exit.isSuccess(retryExit)) {
                  return retryExit.value;
                }
                lastRemoteExit = retryExit;
                const retryError = retryExit.cause.reasons.find((reason) => reason._tag === "Fail")
                  ?.error as OrchestratorMcpFailure | undefined;
                if (retryError !== undefined && isDefinitelyNotDispatched(retryError)) {
                  remoteDispatchMayHaveSent = false;
                  if (input.clientRequestId !== undefined) {
                    yield* peerRouteDecisions.clear(decisionKey);
                    remoteRoutePinned = false;
                  }
                }
                if (
                  retryError === undefined ||
                  !isDeterministicPreDispatchUnavailable(retryError)
                ) {
                  return yield* Effect.failCause(retryExit.cause);
                }
              }
            }
            if (!succeededRemote) {
              const causeError = lastRemoteExit.cause.reasons.find(
                (reason) => reason._tag === "Fail",
              )?.error as OrchestratorMcpFailure | undefined;
              if (causeError !== undefined && isDefinitelyNotDispatched(causeError)) {
                remoteDispatchMayHaveSent = false;
                if (input.clientRequestId !== undefined) {
                  yield* peerRouteDecisions.clear(decisionKey);
                  remoteRoutePinned = false;
                }
              }
              if (
                input.agentRef === undefined &&
                causeError !== undefined &&
                isDeterministicPreDispatchUnavailable(causeError)
              ) {
                const failedInstanceId =
                  input.target?.providerInstanceId ?? parent.thread.modelSelection.instanceId;
                const scopedLocalProviders =
                  yield* resolveLocalScopedProviders(remoteSourceProjectId);
                const localCandidates = yield* buildLocalModelCandidates({
                  providers: scopedLocalProviders,
                  settings,
                  orchestrationCapableInstanceIds,
                  projectId: remoteSourceProjectId,
                  usageLimitSources: quotaSources,
                  nowMs: now,
                });
                const fellBack = yield* tryLocalFallbackForFailure({
                  environmentId: effectiveExplicitEnvId,
                  environmentLabel: peerLabel,
                  providerInstanceId: failedInstanceId,
                  model: input.target?.model ?? null,
                  reason: buildFallbackFailureReason(causeError, peerLabel),
                  localCandidates,
                  fallbackProjectId: remoteSourceProjectId,
                });
                if (!fellBack) {
                  return yield* Effect.failCause(lastRemoteExit.cause);
                }
              } else {
                return yield* Effect.failCause(lastRemoteExit.cause);
              }
            }
          } else if (
            !isRetryOfLocalDelegation &&
            pinnedDecision === undefined &&
            requestedEnvId === undefined &&
            input.agentRef === undefined &&
            input.target?.model !== undefined
          ) {
            const scopedLocalProviders =
              yield* resolveLocalScopedProviders(sourceProjectIdForLocal);
            const localCandidates = yield* buildLocalModelCandidates({
              providers: scopedLocalProviders,
              settings,
              orchestrationCapableInstanceIds,
              projectId: sourceProjectIdForLocal,
              usageLimitSources: quotaSources,
              nowMs: now,
              requestedModel: input.target.model,
              requestedOptions: input.target.options,
            });
            const localCheck = selectCrossEnvironmentModelCandidate({
              requestedModel: input.target.model,
              explicitProviderInstanceId: input.target.providerInstanceId,
              explicitDriverKind: input.target.driverKind,
              inheritedInstanceId: parent.thread.modelSelection.instanceId,
              localCandidates,
              peerCatalogs: [],
              peerModelRoutingPriority: settings.peerModelRoutingPriority,
            });
            if (localCheck.kind !== "local") {
              const peerCatalogs =
                !callerIsLinked &&
                scope.linkedEnvironments !== false &&
                Option.isSome(peerModelCatalog)
                  ? (yield* peerModelCatalog.value
                      .listPeerCatalogs({ search: input.target.model })
                      .pipe(Effect.orElseSucceed(() => ({ environments: [] as const }))))
                      .environments
                  : [];
              const candidateEnvIds = executableRemoteCandidateEnvironmentIds({
                requestedModel: input.target.model,
                explicitProviderInstanceId: input.target.providerInstanceId,
                explicitDriverKind: input.target.driverKind,
                peerCatalogs,
              });
              const repoMatch =
                candidateEnvIds.length > 1 && Option.isSome(peerForwarding)
                  ? yield* resolveMatchingRepoEnvironments({
                      scope,
                      sourceProjectId: sourceProjectIdForLocal,
                      candidateEnvironmentIds: candidateEnvIds,
                      forwarding: peerForwarding.value,
                      projects,
                      repositoryIdentities: Option.getOrUndefined(repositoryIdentityResolver),
                    })
                  : undefined;
              const selection = selectCrossEnvironmentModelCandidate({
                requestedModel: input.target.model,
                explicitProviderInstanceId: input.target.providerInstanceId,
                explicitDriverKind: input.target.driverKind,
                inheritedInstanceId: parent.thread.modelSelection.instanceId,
                localCandidates,
                peerCatalogs,
                peerModelRoutingPriority: settings.peerModelRoutingPriority,
                matchingRepoEnvironmentIds: repoMatch?.matchingRepoEnvironmentIds,
              });
              if (selection.kind === "remote") {
                const preResolvedRemoteProjectId = repoMatch?.remoteProjectIdByEnvironment.get(
                  selection.environmentId,
                );
                yield* ensureBoardPrepared();
                const remoteExit = yield* Effect.exit(
                  dispatchRemoteDelegation({
                    environmentId: selection.environmentId,
                    environmentLabel: selection.environmentLabel,
                    effectiveInput: input,
                    effectiveTarget: {
                      ...input.target,
                      environmentId: selection.environmentId,
                      providerInstanceId: selection.providerInstanceId,
                      driverKind: undefined,
                      model: selection.model,
                      // Source projectId belongs to this environment; RemoteDelegation maps it by repository canonicalKey.
                      projectId: undefined,
                    },
                    sourceProjectId: sourceProjectIdForLocal,
                    ...(preResolvedRemoteProjectId === undefined
                      ? {}
                      : { remoteProjectId: preResolvedRemoteProjectId }),
                  }),
                );
                if (Exit.isSuccess(remoteExit)) {
                  return remoteExit.value;
                }
                const causeError = remoteExit.cause.reasons.find((reason) => reason._tag === "Fail")
                  ?.error as OrchestratorMcpFailure | undefined;
                if (causeError !== undefined && isDefinitelyNotDispatched(causeError)) {
                  remoteDispatchMayHaveSent = false;
                  if (input.clientRequestId !== undefined) {
                    yield* peerRouteDecisions.clear(decisionKey);
                    remoteRoutePinned = false;
                  }
                }
                if (
                  input.agentRef === undefined &&
                  causeError !== undefined &&
                  isDeterministicPreDispatchUnavailable(causeError)
                ) {
                  const fellBack = yield* tryLocalFallbackForFailure({
                    environmentId: selection.environmentId,
                    environmentLabel: selection.environmentLabel,
                    providerInstanceId: selection.providerInstanceId,
                    model: selection.model,
                    reason: buildFallbackFailureReason(causeError, selection.environmentLabel),
                    localCandidates,
                    fallbackProjectId: sourceProjectIdForLocal,
                  });
                  if (!fellBack) {
                    return yield* Effect.failCause(remoteExit.cause);
                  }
                } else {
                  return yield* Effect.failCause(remoteExit.cause);
                }
              } else if (
                selection.kind === "unavailable" &&
                selection.canonical.scope === "remote"
              ) {
                const fellBack = yield* tryLocalFallbackForFailure({
                  environmentId: selection.canonical.environmentId,
                  environmentLabel: selection.canonical.environmentLabel,
                  providerInstanceId: selection.canonical.providerInstanceId,
                  model: selection.canonical.model,
                  reason: sanitizeFallbackFailureReason({
                    unavailableReasons: selection.canonical.reasons,
                    environmentLabel: selection.canonical.environmentLabel,
                  }),
                  localCandidates,
                  fallbackProjectId: sourceProjectIdForLocal,
                });
                if (!fellBack) {
                  return yield* failure(
                    "provider_unavailable",
                    `Model "${input.target.model}" cannot run right now (${selection.canonical.reason}). Retry, reconnect the environment, or configure a VirtualModel fallback policy in Settings → Providers.`,
                  );
                }
              }
            }
          }

          const targetProjectId = input.target?.projectId ?? parent.thread.projectId;
          const isCrossProject = targetProjectId !== parent.thread.projectId;
          const targetProject = isCrossProject ? yield* requireProject(targetProjectId) : undefined;
          const isRetryOfAcceptedDelegation = isRetryOfLocalDelegation;
          if (!isRetryOfAcceptedDelegation && Option.isSome(taskBudgets)) {
            const blocked = yield* taskBudgets.value
              .check(parent.thread.id, "agents")
              .pipe(Effect.mapError(unavailable));
            if (blocked) return yield* failure("invalid_request", blocked);
          }
          if (
            !isRetryOfAcceptedDelegation &&
            !isCrossProject &&
            input.isolation !== "worktree" &&
            requiresMultiRepoWorktreeIsolation(parent.thread, parentProject?.workspaceConfig)
          ) {
            return yield* failure(
              "invalid_request",
              "Delegate multi-repository work with worktree isolation so the child receives a complete independent repository group.",
            );
          }
          // Resolve and authorize the context source before worktree, quota, or bot-memory prep,
          // and outside the uninterruptible dispatch region so bad requests fail fast.
          const delegatedContext = isRetryOfAcceptedDelegation
            ? undefined
            : yield* resolveDelegatedContext(
                input,
                targetProjectId,
                scope.botThreadId ?? settings.botThreadId,
              );
          const targetCwd =
            targetProject !== undefined
              ? targetProject.workspaceRoot
              : yield* parentWorkspaceCwd(parent);
          const resolveLocalTarget = () =>
            resolveTargetRechecking({
              parent,
              projectId: targetProjectId,
              target: input.target,
              providers,
              usageLimitSources: quotaSources,
              now,
              cwd: targetCwd,
              skipProjectEnablementFilter: isRetryOfAcceptedDelegation,
              skipAgentModeRefusal: isRetryOfAcceptedDelegation,
              skipQuotaCheck: isRetryOfAcceptedDelegation,
              skipAdvertisedModelCheck: isRetryOfAcceptedDelegation,
            });
          const checkFreshLocalQuota = Effect.fn("OrchestratorMcpService.checkFreshLocalQuota")(
            function* (resolvedSelection: {
              readonly instanceId: ProviderInstanceId;
              readonly model: string;
            }) {
              const [latestProviders, latestSources, latestNow] = yield* Effect.all([
                loadProviders,
                loadUsageLimitSources,
                DateTime.now,
              ]);
              const latestProvider = withWorkspaceModels(latestProviders, targetCwd).find(
                (entry) => entry.instanceId === resolvedSelection.instanceId,
              );
              const exhausted = exhaustedProviderQuota({
                provider: latestProvider,
                model: resolvedSelection.model,
                usageLimitSources: latestSources,
                now: DateTime.toEpochMillis(latestNow),
              });
              if (exhausted !== undefined) {
                return yield* failure(
                  "provider_unavailable",
                  `Provider ${resolvedSelection.instanceId} (model ${resolvedSelection.model}) cannot run a child task: ${exhaustedQuotaReason(exhausted)}`,
                );
              }
            },
          );
          // Consume remaining pool candidates from the front so no candidate is retried twice.
          const tryRemainingAgentFallbacks = Effect.fn(
            "OrchestratorMcpService.tryRemainingAgentFallbacks",
          )(function* (initialError: OrchestratorMcpFailure, checkFreshQuota: boolean) {
            let lastError = initialError;
            const fallbackSourceProjectId = agentRouteSourceProjectId ?? targetProjectId;
            while (agentRouteFallbacks.length > 0) {
              const fallbackCandidate = agentRouteFallbacks[0]!;
              agentRouteFallbacks = agentRouteFallbacks.slice(1);
              if (fallbackCandidate.environmentId === scope.environmentId) {
                input = {
                  ...input,
                  target: {
                    ...(targetProjectId === parent.thread.projectId
                      ? {}
                      : { projectId: targetProjectId }),
                    providerInstanceId: fallbackCandidate.instanceId,
                    model: fallbackCandidate.model,
                    ...(fallbackCandidate.options === undefined
                      ? {}
                      : { options: fallbackCandidate.options }),
                  },
                };
                const localExit = yield* Effect.exit(
                  Effect.gen(function* () {
                    const resolved = yield* resolveLocalTarget();
                    if (checkFreshQuota) {
                      yield* checkFreshLocalQuota(resolved.modelSelection);
                    }
                    return resolved;
                  }),
                );
                if (Exit.isSuccess(localExit)) {
                  return { kind: "local" as const, target: localExit.value };
                }
                const localError = localExit.cause.reasons.find((reason) => reason._tag === "Fail")
                  ?.error as OrchestratorMcpFailure | undefined;
                if (
                  localError === undefined ||
                  !isDeterministicPreDispatchUnavailable(localError)
                ) {
                  return yield* Effect.failCause(localExit.cause);
                }
                lastError = localError;
                continue;
              }
              const candidateLabel =
                !callerIsLinked && scope.linkedEnvironments !== false && Option.isSome(peerLinks)
                  ? ((yield* peerLinks.value.get(fallbackCandidate.environmentId).pipe(
                      Effect.map((link) => Option.getOrUndefined(link)?.label),
                      Effect.orElseSucceed(() => undefined),
                    )) ?? fallbackCandidate.environmentId)
                  : fallbackCandidate.environmentId;
              const fallbackRemoteProjectId = agentRemoteProjectIdByEnv?.get(
                fallbackCandidate.environmentId,
              );
              yield* ensureBoardPrepared();
              const retryExit = yield* Effect.exit(
                dispatchRemoteDelegation({
                  environmentId: fallbackCandidate.environmentId,
                  environmentLabel: candidateLabel,
                  effectiveInput: input,
                  effectiveTarget: {
                    environmentId: fallbackCandidate.environmentId,
                    providerInstanceId: fallbackCandidate.instanceId,
                    model: fallbackCandidate.model,
                    ...(fallbackCandidate.options === undefined
                      ? {}
                      : { options: fallbackCandidate.options }),
                    ...(fallbackRemoteProjectId === undefined
                      ? {}
                      : { projectId: fallbackRemoteProjectId }),
                  },
                  sourceProjectId: fallbackSourceProjectId,
                  ...(fallbackRemoteProjectId === undefined
                    ? {}
                    : { remoteProjectId: fallbackRemoteProjectId }),
                }),
              );
              if (Exit.isSuccess(retryExit)) {
                return { kind: "remote" as const, result: retryExit.value };
              }
              const retryError = retryExit.cause.reasons.find((reason) => reason._tag === "Fail")
                ?.error as OrchestratorMcpFailure | undefined;
              if (retryError !== undefined && isDefinitelyNotDispatched(retryError)) {
                remoteDispatchMayHaveSent = false;
                if (input.clientRequestId !== undefined) {
                  yield* peerRouteDecisions.clear(decisionKey);
                  remoteRoutePinned = false;
                }
              }
              if (retryError === undefined || !isDeterministicPreDispatchUnavailable(retryError)) {
                return yield* Effect.failCause(retryExit.cause);
              }
              lastError = retryError;
            }
            return yield* lastError;
          });
          const targetResolution = yield* resolveLocalTarget().pipe(
            Effect.map((resolved) => ({ kind: "local" as const, target: resolved })),
            Effect.catchIf(
              (error) =>
                !isRetryOfAcceptedDelegation &&
                fallbackAttribution === undefined &&
                isDeterministicPreDispatchUnavailable(error),
              (error) =>
                Effect.gen(function* () {
                  if (input.agentRef !== undefined) {
                    return yield* tryRemainingAgentFallbacks(error, false);
                  }
                  const localCandidates = yield* buildLocalModelCandidates({
                    providers: withWorkspaceModels(providers, targetCwd),
                    settings,
                    orchestrationCapableInstanceIds,
                    projectId: targetProjectId,
                    usageLimitSources: quotaSources,
                    nowMs: now,
                    requestedModel: input.target?.model,
                    requestedOptions: input.target?.options,
                  });
                  let failedInstanceId = input.target?.providerInstanceId;
                  if (failedInstanceId === undefined && input.target?.model !== undefined) {
                    const localFailureMatch = selectCrossEnvironmentModelCandidate({
                      requestedModel: input.target.model,
                      explicitDriverKind: input.target.driverKind,
                      inheritedInstanceId: parent.thread.modelSelection.instanceId,
                      localCandidates,
                      peerCatalogs: [],
                      peerModelRoutingPriority: [],
                    });
                    if (localFailureMatch.kind === "unavailable") {
                      failedInstanceId = localFailureMatch.canonical.providerInstanceId;
                    }
                  }
                  if (failedInstanceId === undefined && input.target?.driverKind !== undefined) {
                    const matchingDriver =
                      localCandidates.find(
                        (candidate) =>
                          candidate.provider.driver === input.target?.driverKind &&
                          candidate.provider.instanceId === parent.thread.modelSelection.instanceId,
                      ) ??
                      localCandidates.find(
                        (candidate) => candidate.provider.driver === input.target?.driverKind,
                      );
                    failedInstanceId = matchingDriver?.provider.instanceId;
                  }
                  failedInstanceId ??= parent.thread.modelSelection.instanceId;
                  const fellBack = yield* tryLocalFallbackForFailure({
                    providerInstanceId: failedInstanceId,
                    model: input.target?.model ?? null,
                    reason: buildFallbackFailureReason(error),
                    localCandidates,
                    fallbackProjectId: targetProjectId,
                  });
                  if (!fellBack) {
                    return yield* error;
                  }
                  return { kind: "local" as const, target: yield* resolveLocalTarget() };
                }),
            ),
          );
          if (targetResolution.kind === "remote") {
            return targetResolution.result;
          }
          let target = targetResolution.target;
          if (verifyResolvedLocalAgentTools !== undefined && !isRetryOfAcceptedDelegation) {
            yield* verifyResolvedLocalAgentTools(target.modelSelection.instanceId, targetCwd);
          }
          let runtimeMode = yield* resolveRuntimeMode(
            parent.thread.runtimeMode,
            input.runtimeMode,
            target,
          );
          const interactionMode = yield* resolveInteractionMode(
            parent.thread.interactionMode,
            input.interactionMode,
          );
          let workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined;
          if (isCrossProject) {
            const targetRoots = targetProject?.workspaceConfig?.roots ?? [];
            if (
              input.isolation === "worktree" &&
              !isRetryOfAcceptedDelegation &&
              targetRoots.length >= 2
            ) {
              const branchNaming = branchNamingForProject(targetProjectId);
              const baseRefByRootId: Record<WorkspaceRootId, string> = {} as Record<
                WorkspaceRootId,
                string
              >;
              for (const root of targetRoots) {
                if (!root.defaultSelected) continue;
                baseRefByRootId[root.id] = yield* resolveRootBaseRef({
                  root,
                  branchNaming,
                  notFoundMessage: "Unable to resolve the target project checkout commit.",
                });
              }
              const baseRefs = Object.values(baseRefByRootId);
              workspaceStrategy = {
                type: "worktree",
                baseRef: baseRefs[0] ?? "HEAD",
                ...(baseRefs.length > 0 ? { baseRefByRootId } : {}),
                startFromOrigin: false,
              };
            } else if (
              input.isolation === "worktree" &&
              !isRetryOfAcceptedDelegation &&
              (yield* threadLaunch.isNonGitProject(targetProjectId))
            ) {
              const repositories = yield* threadLaunch
                .childWorktreeRepositories({
                  projectId: targetProjectId,
                  parentWorktreePath: null,
                })
                .pipe(
                  Effect.mapError((error) =>
                    failure(
                      "invalid_request",
                      `${error.detail} Use isolation "shared" to work in the project's folder.`,
                    ),
                  ),
                );
              workspaceStrategy = {
                type: "worktree",
                baseRef: "HEAD",
                ...(repositories === undefined ? {} : { repositories, discoveredOptional: true }),
              };
            } else if (input.isolation === "worktree" && !isRetryOfAcceptedDelegation) {
              const project = targetProject!;
              const base = yield* gitDriver
                .resolveCommit({
                  cwd: project.workspaceRoot,
                  revision: "HEAD",
                })
                .pipe(
                  Effect.mapError(() =>
                    failure(
                      "invalid_request",
                      "Unable to resolve the target project checkout commit.",
                    ),
                  ),
                );
              const currentBranch = yield* gitDriver
                .execute({
                  operation: "OrchestratorMcpService.delegateTask.currentBranch",
                  cwd: project.workspaceRoot,
                  args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
                  allowNonZeroExit: true,
                  timeoutMs: 10_000,
                })
                .pipe(
                  Effect.map((result) =>
                    result.exitCode === 0 ? result.stdout.trim() || null : null,
                  ),
                  Effect.orElseSucceed(() => null),
                );
              const branchAtBase =
                currentBranch !== null &&
                (yield* gitDriver
                  .resolveCommit({
                    cwd: project.workspaceRoot,
                    revision: `refs/heads/${currentBranch}`,
                  })
                  .pipe(
                    Effect.map((resolved) => resolved.commitSha === base.commitSha),
                    Effect.orElseSucceed(() => false),
                  ));
              workspaceStrategy = {
                type: "worktree",
                baseRef: branchAtBase ? currentBranch : base.commitSha,
                startFromOrigin: false,
              };
            } else if (input.isolation !== "worktree") {
              workspaceStrategy = { type: "root" };
            }
          } else if (
            input.isolation === "worktree" &&
            !isRetryOfAcceptedDelegation &&
            isMultiRootWorkspace(parent.thread, parentProject?.workspaceConfig)
          ) {
            const effectiveWorkspaceConfig =
              parent.thread.workspaceConfiguration ?? parentProject?.workspaceConfig;
            if (effectiveWorkspaceConfig === undefined) {
              return yield* failure(
                "invalid_request",
                "Unable to prepare a multi-repository worktree because the project workspace configuration is unavailable.",
              );
            }
            const branchNaming = branchNamingForProject(parent.thread.projectId);
            const allowSharedFallback = !requiresMultiRepoWorktreeIsolation(
              parent.thread,
              parentProject?.workspaceConfig,
            );
            const baseRefByRootId: Record<WorkspaceRootId, string> = {} as Record<
              WorkspaceRootId,
              string
            >;
            if (parent.thread.workspace !== undefined) {
              for (const binding of parent.thread.workspace.bindings) {
                const resource = parent.thread.workspace.resources.find(
                  (entry) => entry.id === binding.resourceId,
                );
                const checkoutCwd = resource?.checkoutRoot ?? binding.executionPath;
                const configRoot = effectiveWorkspaceConfig.roots.find(
                  (root) => root.id === binding.rootId,
                );
                const sourceCwd = configRoot?.sourcePath ?? binding.sourcePathAtBind;
                baseRefByRootId[binding.rootId] = yield* resolveRepoCheckoutBaseRef({
                  cwd: checkoutCwd,
                  sourceCwd,
                  repositoryLabel: configRoot?.alias ?? binding.alias,
                  notFoundMessage: "Unable to resolve the parent checkout commit.",
                  branchNaming,
                  allowSharedFallback,
                });
              }
            }
            for (const root of effectiveWorkspaceConfig.roots.filter(
              (root) => root.defaultSelected,
            )) {
              if (baseRefByRootId[root.id] !== undefined) continue;
              baseRefByRootId[root.id] = yield* resolveRootBaseRef({
                root,
                branchNaming,
                notFoundMessage: "Unable to resolve the parent checkout commit.",
              });
            }
            const baseRefs = Object.values(baseRefByRootId);
            workspaceStrategy = {
              type: "worktree",
              baseRef: baseRefs[0] ?? "HEAD",
              ...(baseRefs.length > 0 ? { baseRefByRootId } : {}),
              startFromOrigin: false,
            };
          } else if (
            input.isolation === "worktree" &&
            !isRetryOfAcceptedDelegation &&
            (yield* threadLaunch.isNonGitProject(parent.thread.projectId))
          ) {
            const repositories = yield* threadLaunch
              .childWorktreeRepositories({
                projectId: parent.thread.projectId,
                parentWorktreePath: parent.thread.worktreePath,
              })
              .pipe(
                Effect.mapError((error) =>
                  failure(
                    "invalid_request",
                    `${error.detail} Use isolation "shared" to work in the parent's folder.`,
                  ),
                ),
              );
            // A plain project folder has no commit of its own: each repository starts from the
            // parent's branch where it has it, and `HEAD` leaves it on its default branch.
            // At the project root these are every repository, picked because the agent cannot name
            // them; a parent's task folder holds ones someone chose.
            workspaceStrategy = {
              type: "worktree",
              baseRef: parent.thread.branch ?? "HEAD",
              ...(repositories === undefined
                ? {}
                : parent.thread.worktreePath === null
                  ? { repositories, discoveredOptional: true }
                  : { repositories }),
            };
          } else if (input.isolation === "worktree" && !isRetryOfAcceptedDelegation) {
            const project = parentProject ?? (yield* requireProject(parent.thread.projectId));
            const base = yield* gitDriver
              .resolveCommit({
                cwd: parent.thread.worktreePath ?? project.workspaceRoot,
                revision: "HEAD",
              })
              .pipe(
                Effect.mapError(() =>
                  failure("invalid_request", "Unable to resolve the parent checkout commit."),
                ),
              );
            // Launch preparation creates the worktree from the project root, so a
            // parent checkout in another repository (such as a Git folder inside
            // Scratch) would hand it a commit it cannot find.
            if (parent.thread.worktreePath !== null) {
              yield* gitDriver
                .resolveCommit({ cwd: project.workspaceRoot, revision: base.commitSha })
                .pipe(
                  Effect.mapError(() =>
                    failure(
                      "invalid_request",
                      `Isolation "worktree" creates the child checkout in project "${project.title}" (${project.workspaceRoot}), which does not contain the parent checkout's commit. Use isolation "shared" to work in the parent's checkout.`,
                    ),
                  ),
                );
            }
            // Other repositories in the project can only match a branch name, so name the
            // parent's branch when it still points at the parent's commit.
            const branch = parent.thread.branch;
            const branchAtBase =
              branch !== null &&
              (yield* gitDriver
                .resolveCommit({ cwd: project.workspaceRoot, revision: `refs/heads/${branch}` })
                .pipe(
                  Effect.map((resolved) => resolved.commitSha === base.commitSha),
                  Effect.orElseSucceed(() => false),
                ));
            workspaceStrategy = {
              type: "worktree",
              baseRef: branchAtBase ? branch : base.commitSha,
              startFromOrigin: false,
            };
          }
          if (!isRetryOfAcceptedDelegation) {
            const quotaExit = yield* Effect.exit(checkFreshLocalQuota(target.modelSelection));
            if (Exit.isFailure(quotaExit)) {
              const quotaError = quotaExit.cause.reasons.find((reason) => reason._tag === "Fail")
                ?.error as OrchestratorMcpFailure | undefined;
              if (
                input.agentRef !== undefined &&
                fallbackAttribution === undefined &&
                quotaError !== undefined &&
                isDeterministicPreDispatchUnavailable(quotaError) &&
                agentRouteFallbacks.length > 0
              ) {
                const fallbackResolution = yield* tryRemainingAgentFallbacks(quotaError, true);
                if (fallbackResolution.kind === "remote") {
                  return fallbackResolution.result;
                }
                target = fallbackResolution.target;
                runtimeMode = yield* resolveRuntimeMode(
                  parent.thread.runtimeMode,
                  input.runtimeMode,
                  target,
                );
              } else {
                return yield* Effect.failCause(quotaExit.cause);
              }
            }
          }
          const parentNodeId = parentRun.rootNodeId;
          // Same-project, same-environment subagents inherit the parent's canonical tags; cross-project
          // and remote delegations never inherit parent tags.
          const inheritedTagIds = isCrossProject
            ? []
            : yield* resolveParentInheritedTagIds(parent.thread);
          // Optional automatic memory handoff when Router Bot delegates a child task in auto mode.
          yield* ensureBoardPrepared();
          let delegatedTaskText = taskPrompt(input);
          let packedAutoHandoff: {
            readonly memoryIds: ReadonlyArray<BotMemoryId>;
            readonly handoffId?: string | undefined;
          } | null = null;
          if (
            delegatedTaskText.trim().length > 0 &&
            isBotCaller(scope) &&
            !delegatedTaskText.includes("<bot_memory_handoff") &&
            Option.isSome(botMemory)
          ) {
            const packed = yield* botMemory.value
              .packForHandoff({
                query: delegatedTaskText,
                ...(title === undefined ? {} : { title }),
                projectId: targetProjectId,
                tagIds: inheritedTagIds.length === 0 ? undefined : inheritedTagIds,
                mode: "auto",
              })
              .pipe(Effect.orElseSucceed(() => null));
            if (packed !== null && packed.block.length > 0) {
              delegatedTaskText = `${packed.block}\n\n${delegatedTaskText}`;
              const handoffId = /\bid="([A-Za-z0-9_-]{1,80})"/.exec(packed.block)?.[1];
              packedAutoHandoff = { memoryIds: packed.memoryIds, handoffId };
            }
          }
          const sharedReadOnly =
            (input.role === "research" || input.role === "review") &&
            input.isolation !== "worktree";
          // The command commits the child's preparing run, which only this call prepares, so a
          // caller that goes away must not stop it between dispatch and prepareRun.
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const result = yield* threadManagement
                .dispatch({
                  type: "delegated_task.request",
                  createdBy: "agent",
                  creationSource: "mcp",
                  commandId,
                  parentThreadId: scope.thread.threadId,
                  parentRunId: parentRun.id,
                  parentNodeId,
                  ...(isCrossProject ? { projectId: targetProjectId } : {}),
                  ...(inheritedTagIds.length === 0 ? {} : { inheritedTagIds }),
                  task: delegatedTaskText,
                  ...(profile === undefined ? {} : { delegationProfileName: profile.name }),
                  ...(title === undefined ? {} : { title }),
                  modelSelection: target.modelSelection,
                  runtimeMode,
                  interactionMode,
                  ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
                  ...(sharedReadOnly ? { sharedReadOnly: true } : {}),
                  ...(fallbackAttribution === undefined ? {} : { fallbackAttribution }),
                  ...(delegatedContext === undefined ? {} : { contextFork: delegatedContext }),
                  ...(agentSnapshot === undefined ? {} : { agent: agentSnapshot }),
                  completionWake: input.mode === "wait" ? "settled_only" : "always",
                })
                .pipe(
                  Effect.mapError((error) => {
                    if (error._tag === "ThreadManagementProviderInstanceDisabledError") {
                      return threadManagementFailure(error);
                    }
                    const detail = userFacingDispatchErrorMessage(error) ?? errorMessage(error);
                    if (detail.includes(DELEGATED_CONTEXT_BUDGET_REFUSAL)) {
                      return failure("invalid_request", detail);
                    }
                    return failure(
                      "orchestration_error",
                      `Unable to create delegated task: ${detail}`,
                    );
                  }),
                );
              const taskEvent = result.storedEvents.find(
                (stored) =>
                  stored.event.type === "subagent.updated" &&
                  stored.event.payload.origin === "app_owned",
              );
              if (taskEvent?.event.type !== "subagent.updated") {
                return yield* failure(
                  "orchestration_error",
                  "Delegated task command did not produce a task projection.",
                );
              }
              const taskId = taskEvent.event.payload.id;
              createdLocalTaskId = taskId;
              const childThreadId = taskEvent.event.payload.childThreadId;
              if (
                !isRetryOfAcceptedDelegation &&
                childThreadId !== null &&
                packedAutoHandoff !== null &&
                packedAutoHandoff.memoryIds.length > 0 &&
                Option.isSome(botMemory)
              ) {
                yield* botMemory.value
                  .recordHandoffRecall({
                    threadId: childThreadId,
                    memoryIds: packedAutoHandoff.memoryIds,
                    mode: "auto",
                    handoffId: packedAutoHandoff.handoffId,
                  })
                  .pipe(Effect.ignore);
              }
              const childRunEvent = result.storedEvents.find(
                (stored) =>
                  stored.event.type === "run.created" && stored.event.threadId === childThreadId,
              );
              if (
                childThreadId !== null &&
                childRunEvent?.event.type === "run.created" &&
                childRunEvent.event.payload.workspacePreparation !== undefined
              ) {
                yield* threadLaunch.prepareRun({
                  commandId,
                  threadId: childThreadId,
                  runId: childRunEvent.event.payload.id,
                });
              }
              return { kind: "local" as const, taskId, childThreadId };
            }),
          );
        },
      );

      const serializedDispatch =
        input.clientRequestId === undefined
          ? dispatchPhase
          : peerRouteDecisions.withKeyLock(decisionKey, dispatchPhase);

      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const dispatchAndRegister = Effect.gen(function* () {
            const dispatched = yield* restore(serializedDispatch).pipe(
              Effect.onInterrupt(() =>
                createdLocalTaskId !== undefined && input.mode === "wait"
                  ? threadManagement
                      .dispatch({
                        type: "delegated_task.wake-policy",
                        commandId: stableCommandId({
                          scope,
                          requestKey: key,
                          operation: "delegate-task-wake-policy",
                        }),
                        parentThreadId: scope.thread.threadId,
                        taskId: createdLocalTaskId,
                        completionWake: "always",
                      })
                      .pipe(Effect.ignore)
                  : Effect.void,
              ),
            );
            if (boardRequest !== undefined) {
              if (Option.isNone(coordinationBoard)) {
                return yield* failure(
                  "orchestration_error",
                  "Coordination boards are unavailable on this server.",
                );
              }
              const records = yield* loadTasks(scope.thread.threadId, [dispatched.taskId]).pipe(
                Effect.orElseSucceed(() => [] as ReadonlyArray<OrchestrationV2Subagent>),
              );
              const task = records.find(
                (candidate) =>
                  candidate.id === dispatched.taskId && candidate.origin === "app_owned",
              );
              const child:
                | {
                    readonly environmentId: EnvironmentId;
                    readonly threadId: ThreadId;
                    readonly environmentLabel?: string;
                  }
                | undefined =
                dispatched.kind === "remote"
                  ? (() => {
                      const remote = dispatched.remoteChild ?? task?.remoteChild;
                      return remote === undefined
                        ? undefined
                        : {
                            environmentId: remote.environmentId,
                            threadId: remote.threadId,
                            environmentLabel: remote.label,
                          };
                    })()
                  : dispatched.childThreadId !== null
                    ? {
                        environmentId: scope.environmentId,
                        threadId: dispatched.childThreadId,
                      }
                    : task?.childThreadId !== null && task?.childThreadId !== undefined
                      ? { environmentId: scope.environmentId, threadId: task.childThreadId }
                      : undefined;
              if (child === undefined) {
                return yield* failure(
                  "orchestration_error",
                  "The delegated task has no child thread to register on the coordination board.",
                );
              }
              const model = task?.model ?? task?.modelSelection?.model;
              yield* coordinationBoard.value
                .registerDelegatedMember({
                  ownerThreadId: scope.thread.threadId,
                  handle: boardRequest.handle,
                  ...(boardRequest.role === undefined ? {} : { role: boardRequest.role }),
                  environmentId: child.environmentId,
                  threadId: child.threadId,
                  ...(task === undefined
                    ? {}
                    : {
                        providerInstanceId:
                          task.modelSelection?.instanceId ?? task.providerInstanceId,
                        driver: task.driver,
                        ...(model === undefined ? {} : { model }),
                      }),
                  ...(child.environmentLabel === undefined
                    ? {}
                    : { environmentLabel: child.environmentLabel }),
                })
                .pipe(Effect.mapError(boardFailure));
              boardRegistered = true;
            }
            return dispatched;
          });
          const dispatched = yield* boardRequest === undefined
            ? dispatchAndRegister
            : boardDelegateLocks.withLock(
                `board-delegate:${scope.thread.threadId}:${boardRequest.handle}`,
                dispatchAndRegister,
              );
          if (dispatched.kind === "remote") {
            if (input.mode === "wait") {
              yield* Effect.annotateCurrentSpan("t3.trace.long_poll", true);
              return yield* awaitTask(
                scope,
                dispatched.taskId,
                dispatched.taskId,
                input.timeoutMs,
                restore,
              );
            }
            return yield* restore(
              readTask(
                scope,
                dispatched.taskId,
                false,
                true,
                "task-status-acknowledge",
                dispatched.initialRunStatus === undefined
                  ? undefined
                  : { remoteRunStatus: dispatched.initialRunStatus },
              ),
            );
          }
          if (input.mode === "wait") {
            yield* Effect.annotateCurrentSpan("t3.trace.long_poll", true);
            return yield* awaitTask(scope, dispatched.taskId, key, input.timeoutMs, restore);
          }
          return yield* restore(readTask(scope, dispatched.taskId, false, true));
        }),
      ).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            const boardId = preparedBoardId;
            if (boardId === undefined || Option.isNone(coordinationBoard)) return;
            // Release this call's preparation hold exactly once. Only delete an empty board this
            // call created when no child or pinned remote route depends on it.
            yield* coordinationBoard.value
              .releaseDelegationPreparation(boardId, {
                discardIfEmpty:
                  !boardRegistered &&
                  createdLocalTaskId === undefined &&
                  !remoteRoutePinned &&
                  !remoteDispatchMayHaveSent,
              })
              .pipe(Effect.ignore);
          }),
        ),
      );
    }),
    taskStatus: Effect.fn("OrchestratorMcpService.taskStatus")(function* (callerScope, taskId) {
      const scope = yield* requireThreadScope(callerScope, "task_status");
      return yield* readTask(scope, taskId, false, true);
    }),
    cancelTask: Effect.fn("OrchestratorMcpService.cancelTask")(function* (callerScope, input) {
      const scope = yield* requireThreadScope(callerScope, "task_cancel");
      const current = yield* readTask(scope, input.taskId);
      const childThreadId = current.childThreadId;
      if (childThreadId === null) {
        // The task runs in a linked environment: its thread there is stopped through the link.
        const subagents = yield* loadTasks(scope.thread.threadId, [input.taskId]);
        const remoteTask = subagents.find(
          (task) =>
            task.id === input.taskId &&
            task.origin === "app_owned" &&
            task.remoteChild !== undefined,
        );
        if (remoteTask === undefined) {
          return yield* taskNotFound(scope, input.taskId);
        }
        return yield* remoteDelegation.cancel(scope, remoteTask, input);
      }
      const key = yield* requestKey(input.clientRequestId);
      const parentProjection = yield* loadThreadRecords(scope.thread.threadId, []);
      // Cancelling stops the child and every task under it, each a write to a
      // thread its user may have raised above the parent's modes since it was
      // delegated. All of them are checked before anything is stopped.
      const assertStoppable = Effect.fn("OrchestratorMcpService.assertStoppable")(function* (
        threadId: ThreadId,
      ): Effect.fn.Return<void, OrchestratorMcpFailure> {
        const shell = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(Effect.mapError(threadManagementFailure));
        if (shell !== null && shell.deletedAt === null) {
          yield* resolveRuntimeMode(parentProjection.thread.runtimeMode, shell.runtimeMode);
          yield* resolveInteractionMode(
            parentProjection.thread.interactionMode,
            shell.interactionMode,
          );
        }
        const childThreadIds = yield* threadManagement
          .listAppOwnedChildThreadIds(threadId)
          .pipe(Effect.mapError(threadManagementFailure));
        for (const childThreadId of childThreadIds) {
          yield* assertStoppable(childThreadId);
        }
      });
      yield* assertStoppable(childThreadId);
      const parentTask = (yield* loadTasks(scope.thread.threadId, [input.taskId])).find(
        (task) => task.id === input.taskId && task.origin === "app_owned",
      );
      const disposeCompletionDelivery =
        parentTask?.completionDelivery?.state === "disposed"
          ? Effect.void
          : threadManagement
              .dispatch({
                type: "delegated_task.completion-delivery.dispose",
                commandId: stableCommandId({
                  scope,
                  requestKey: key,
                  operation: "cancel-task-completion-delivery",
                }),
                parentThreadId: scope.thread.threadId,
                taskId: input.taskId,
              })
              .pipe(
                Effect.asVoid,
                Effect.mapError((error) =>
                  failure(
                    "orchestration_error",
                    `Unable to dispose delegated task ${input.taskId} completion delivery: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                  ),
                ),
              );
      // An answer to the open original task's question starts a run without a task id.
      const isTaskRun = (
        child: Pick<OrchestrationV2ThreadProjection, "thread">,
        run: OrchestrationV2Run,
      ) =>
        run.delegatedTaskId === input.taskId ||
        run.id === current.childRunId ||
        (!isTerminalTaskStatus(current.status) &&
          run.delegatedTaskId === undefined &&
          run.userMessageId.startsWith("async-answer:") &&
          child.thread.forkedFrom?.type === "node" &&
          child.thread.forkedFrom.nodeId === input.taskId);
      const stopChild = Effect.gen(function* () {
        const commandId = stableCommandId({ scope, requestKey: key, operation: "cancel-task" });
        const reason = agentStopReason(input.reason);
        const command = {
          type: "thread.stop" as const,
          commandId,
          threadId: childThreadId,
          stopDelegatedTasks: false,
          reason,
          stoppedBy: { threadId: scope.thread.threadId },
        };
        yield* threadManagement
          .cancelDelegatedTask({
            parentThreadId: scope.thread.threadId,
            taskId: input.taskId,
            command,
            stopDescendants: (remoteDispatch) =>
              threadManagement.stopDelegatedTasks({
                threadId: childThreadId,
                commandId,
                reason,
                stoppedBy: command.stoppedBy,
                remoteDispatch,
              }),
          })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "task_not_cancellable",
                `Unable to stop delegated task ${input.taskId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
              ),
            ),
          );
        const stopped = yield* threadManagement
          .getThreadRecords(childThreadId, ["runs"], { runStatuses: ["queued"] })
          .pipe(Effect.mapError(threadManagementFailure));
        if (stopped.runs.length === 0) return;
        const { messages } = yield* threadManagement
          .getThreadRecords(childThreadId, ["messages"], {
            messageIds: stopped.runs.map((run) => run.userMessageId),
            messageRoles: ["user"],
          })
          .pipe(Effect.mapError(threadManagementFailure));
        const parentMessageIds = new Set(
          messages
            .filter((message) => message.senderThreadId === scope.thread.threadId)
            .map((message) => message.id),
        );
        for (const run of stopped.runs) {
          if (
            run.status !== "queued" ||
            (!isTaskRun(stopped, run) && !parentMessageIds.has(run.userMessageId))
          )
            continue;
          // Stop preserves the queue for Resume. Cancelling a task must also
          // remove its queued turns, including the parent's follow-ups and held ones.
          yield* threadManagement
            .dispatch({
              type: "queued-run.cancel",
              commandId: stableCommandId({
                scope,
                requestKey: key,
                operation: `cancel-task-queued-run:${run.id}`,
              }),
              threadId: childThreadId,
              runId: run.id,
            })
            .pipe(Effect.mapError(threadManagementFailure));
        }
      });
      // Checked above; a user raising one of these threads meanwhile is
      // caught again under that thread's lock, which leaves it running.
      const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
      const stopWithinLimit = stopChild.pipe(
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: parentProjection.thread.runtimeMode,
          interactionMode: parentProjection.thread.interactionMode,
          refused,
        }),
        Effect.catch((error) =>
          Effect.flatMap(Ref.get(refused), (refusal) =>
            Effect.fail(
              refusal === undefined
                ? error
                : failure(
                    refusal.mode === "runtime"
                      ? "runtime_mode_escalation_denied"
                      : "interaction_mode_escalation_denied",
                    `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this thread's; its user changed it while the task was being cancelled.`,
                  ),
            ),
          ),
        ),
      );
      // A follow-up that lost its child run stays running on the parent, while its
      // status here comes from the child's last run. Stop on the parent cancels that task.
      const cancelOrphan = Effect.gen(function* () {
        if (parentTask?.runId == null || !isOrchestrationV2WorkActive(parentTask.status))
          return false;
        yield* threadManagement.dispatch({
          type: "subagent.stop",
          commandId: stableCommandId({
            scope,
            requestKey: key,
            operation: "cancel-task-orphan",
          }),
          threadId: scope.thread.threadId,
          runId: parentTask.runId,
          subagentId: parentTask.id,
        });
        const { subagents } = yield* threadManagement.getThreadRecords(
          scope.thread.threadId,
          ["subagents"],
          { subagentIds: [input.taskId] },
        );
        return subagents.some((task) => task.id === input.taskId && task.status === "cancelled");
      }).pipe(Effect.mapError(threadManagementFailure));
      if (isTerminalTaskStatus(current.status)) {
        // The child can still run work for another turn, so it is stopped either way.
        yield* stopWithinLimit;
        const cancelled = yield* cancelOrphan;
        yield* disposeCompletionDelivery;
        return {
          taskId: input.taskId,
          status: cancelled ? "cancelled" : current.status,
        } satisfies OrchestratorMcpTaskCancelResult;
      }
      const child = yield* loadThreadRecords(childThreadId, ["runs"], {
        runStatuses: [...ThreadManagementService.ACTIVE_RUN_STATUSES, "queued"],
      });
      if (
        !current.hasPendingQuestion &&
        current.workState !== "waiting_for_children" &&
        ThreadManagementService.latestActiveRun(child) === undefined &&
        !child.runs.some((run) => run.status === "queued" && isTaskRun(child, run))
      ) {
        if (yield* cancelOrphan) return { taskId: input.taskId, status: "cancelled" };
        return yield* failure(
          "task_not_cancellable",
          `Delegated task ${input.taskId} has no interruptible child run.`,
        );
      }
      yield* stopWithinLimit;
      yield* disposeCompletionDelivery.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestrator-mcp.cancel-task.delivery-dispose-failed", {
            taskId: input.taskId,
            cause,
          }),
        ),
      );
      return {
        taskId: input.taskId,
        status: "cancel_requested",
      };
    }),
    createThreads: Effect.fn("OrchestratorMcpService.createThreads")(
      function* (callerScope, input) {
        const { scope, parent } = yield* loadThreadCaller(callerScope, "create_threads");
        const parentRun = ThreadManagementService.latestActiveRun(parent);
        if (
          parentRun === undefined ||
          parentRun.rootNodeId === null ||
          parentRun.providerInstanceId !== scope.thread.providerInstanceId
        ) {
          return yield* failure(
            "parent_not_active",
            "Thread creation requires an active run owned by this MCP provider session.",
          );
        }
        const parentNodeId = parentRun.rootNodeId;
        const providers = yield* loadProviders;
        const cwd = yield* parentWorkspaceCwd(parent);
        const key = yield* requestKey(input.clientRequestId);
        const created = yield* Effect.forEach(
          input.threads,
          (request, index) =>
            Effect.gen(function* () {
              const commandId = stableCommandId({
                scope,
                requestKey: key,
                operation: "create-thread",
                index,
              });
              const threadId = stableThreadId({
                scope,
                requestKey: key,
                index,
              });
              const isRetryOfAcceptedCreation =
                yield* threadManagement.hasAcceptedReceipt(commandId);
              const target = isRetryOfAcceptedCreation
                ? undefined
                : yield* resolveTargetRechecking({
                    parent,
                    target: request.target,
                    providers,
                    usageLimitSources: [],
                    now: 0,
                    cwd,
                    skipQuotaCheck: true,
                  });
              const runtimeMode = yield* resolveRuntimeMode(
                parent.thread.runtimeMode,
                request.runtimeMode,
                target,
              );
              const interactionMode = yield* resolveInteractionMode(
                parent.thread.interactionMode,
                request.interactionMode,
              );
              if (target !== undefined) {
                yield* assertTargetEnabledForProject(parent, commandId, target);
              }
              const modelSelection =
                target?.modelSelection ??
                (yield* loadThreadRecords(threadId, [])).thread.modelSelection;
              const title = threadTitle({
                parentTitle: parent.thread.title,
                prompt: request.prompt,
                title: request.title,
                index,
              });
              const initialMessage =
                request.prompt === undefined
                  ? undefined
                  : {
                      senderThreadId: scope.thread.threadId,
                      messageId: stableMessageId({
                        scope,
                        requestKey: key,
                        index,
                      }),
                      text: request.prompt,
                      attachments: [],
                    };
              const created = yield* threadManagement
                .dispatch({
                  type: "thread.create",
                  createdBy: "agent",
                  creationSource: "mcp",
                  commandId,
                  threadId,
                  projectId: parent.thread.projectId,
                  title,
                  ...(request.title?.trim() ? { titleRenamed: true } : {}),
                  modelSelection,
                  runtimeMode,
                  interactionMode,
                  branch: parent.thread.branch,
                  worktreePath: parent.thread.worktreePath,
                  ...(parent.thread.toolOverrides === undefined
                    ? {}
                    : { toolOverrides: parent.thread.toolOverrides }),
                  ...(parent.thread.linkOrigin === undefined
                    ? {}
                    : { linkOrigin: parent.thread.linkOrigin }),
                  launchedFrom: { threadId: scope.thread.threadId },
                  ...(initialMessage === undefined ? {} : { initialMessage }),
                })
                .pipe(
                  Effect.mapError((error) =>
                    failure(
                      "orchestration_error",
                      `Unable to create thread ${index + 1}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                    ),
                  ),
                );
              // A replayed creation that carried no prompt has no run yet.
              if (
                initialMessage !== undefined &&
                !created.storedEvents.some(({ event }) => event.type === "run.created")
              ) {
                const dispatchCommandId = stableCommandId({
                  scope,
                  requestKey: key,
                  operation: "dispatch-thread",
                  index,
                });
                // A receipt can appear after target resolution. Start only the committed selection.
                const resolvedModelSelection = (yield* loadThreadRecords(threadId, [])).thread
                  .modelSelection;
                if (!(yield* threadManagement.hasAcceptedReceipt(dispatchCommandId))) {
                  const dispatchTarget = yield* resolveTargetRechecking({
                    parent,
                    // Naming the saved model would refuse an inherited one the catalog no longer lists.
                    target: {
                      ...request.target,
                      providerInstanceId: resolvedModelSelection.instanceId,
                    },
                    providers,
                    usageLimitSources: [],
                    now: 0,
                    cwd,
                    skipProjectEnablementFilter: true,
                    skipAgentModeRefusal: true,
                    skipQuotaCheck: true,
                  });
                  yield* resolveRuntimeMode(
                    parent.thread.runtimeMode,
                    request.runtimeMode,
                    dispatchTarget,
                  );
                }
                const currentParent = (yield* loadThreadRecords(scope.thread.threadId, [])).thread;
                const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
                yield* threadManagement
                  .dispatch({
                    ...initialMessage,
                    type: "message.dispatch",
                    createdBy: "agent",
                    creationSource: "mcp",
                    commandId: dispatchCommandId,
                    threadId,
                    modelSelection: resolvedModelSelection,
                    dispatchMode: { type: "start_immediately" },
                  })
                  .pipe(
                    Effect.provideService(DispatchModeLimit, {
                      runtimeMode: currentParent.runtimeMode,
                      interactionMode: currentParent.interactionMode,
                      refused,
                    }),
                    Effect.mapError((error) =>
                      error._tag === "ThreadManagementProviderInstanceDisabledError"
                        ? threadManagementFailure(error)
                        : failure(
                            "orchestration_error",
                            `Unable to start thread ${index + 1}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                          ),
                    ),
                    Effect.catch((error) =>
                      Effect.flatMap(Ref.get(refused), (refusal) =>
                        Effect.fail(
                          refusal === undefined
                            ? error
                            : failure(
                                refusal.mode === "runtime"
                                  ? "runtime_mode_escalation_denied"
                                  : "interaction_mode_escalation_denied",
                                `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this thread's.`,
                              ),
                        ),
                      ),
                    ),
                  );
              }
              const projection = yield* loadThreadRecords(threadId, ["runs"]);
              const run = projection.runs.at(-1);
              yield* threadManagement
                .dispatch({
                  type: "thread.created.record",
                  commandId: stableCommandId({
                    scope,
                    requestKey: key,
                    operation: "record-created-thread",
                    index,
                  }),
                  parentThreadId: scope.thread.threadId,
                  parentRunId: parentRun.id,
                  parentNodeId,
                  targetThreadId: threadId,
                  targetRunId: run?.id ?? null,
                })
                .pipe(
                  Effect.mapError((error) =>
                    failure(
                      "orchestration_error",
                      `Unable to record thread ${index + 1} in the parent timeline: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                    ),
                  ),
                );
              return {
                threadId,
                link: formatThreadLink(
                  { environmentId: scope.environmentId, threadId },
                  projection.thread.title,
                ),
                runId: run?.id ?? null,
                status: run?.status ?? "idle",
                title: projection.thread.title,
                createdBy: projection.thread.createdBy,
                creationSource: projection.thread.creationSource,
                providerInstanceId: projection.thread.modelSelection.instanceId,
                model: projection.thread.modelSelection.model,
              } satisfies OrchestratorMcpCreatedThread;
            }),
          { concurrency: 1 },
        );
        if (created.length > 0) {
          yield* serverSettings.getSettings.pipe(
            Effect.flatMap((settings) => {
              if (
                !settings.botEnabled ||
                (settings.botThreadId !== scope.thread.threadId &&
                  !isBotLaneThreadId(scope.thread.threadId))
              ) {
                return Effect.void;
              }
              const createdIds = created.map((entry) => entry.threadId);
              const createdSet = new Set(createdIds);
              const nextWatched = [
                ...settings.botWatchedThreadIds,
                ...createdIds.filter((id) => !settings.botWatchedThreadIds.includes(id)),
              ];
              const nextExcluded = settings.botExcludedThreadIds.filter(
                (id) => !createdSet.has(id),
              );
              return serverSettings
                .updateSettings({
                  botWatchedThreadIds: nextWatched,
                  botExcludedThreadIds: nextExcluded,
                })
                .pipe(Effect.asVoid);
            }),
            Effect.ignore,
          );
        }
        return { threads: created };
      },
    ),
    listThreads: Effect.fn("OrchestratorMcpService.listThreads")(function* (scope, input) {
      const { parent } = yield* loadCaller(scope, []);
      const projectId = input.allProjects
        ? null
        : yield* resolveProjectTarget(
            scope,
            parent,
            input.projectId,
            failure(
              "target_required",
              scope.client?.linked === true
                ? "Pass projectId, or allProjects: true for every project, explicitly for calls to a linked environment."
                : "Pass projectId, or allProjects: true for every project. This MCP client is not running inside a T3 thread.",
            ),
          );
      if (!input.allProjects && input.projectId !== undefined) {
        yield* requireProject(input.projectId);
      }
      const listFailure = (error: unknown) =>
        failure("orchestration_error", `Unable to list threads: ${errorMessage(error)}`);
      const archived = input.archived === true;
      // An empty list is no filter: clients that fill every optional field send `[]`.
      const statuses =
        input.statuses === undefined || input.statuses.length === 0
          ? null
          : new Set(input.statuses);
      const threadId =
        input.clientRequestId === undefined
          ? undefined
          : ThreadId.make(
              yield* launchCommandId(scope.requestNamespace, input.clientRequestId).pipe(
                Effect.provideService(Digest.Digest, digest),
              ),
            );
      const liveCandidatesOnly =
        !archived &&
        statuses !== null &&
        [...statuses].every((status) => LIVE_LISTED_THREAD_STATUSES.has(status));
      const cursor = input.cursor ?? 0;
      const limit = input.limit ?? DEFAULT_THREAD_LIST_LIMIT;
      const excludeLocalSubagents = input.excludeLocalSubagents === true;
      const canPageFromIndex =
        threadId === undefined &&
        input.includeSubagents !== false &&
        input.titleContains === undefined &&
        input.settled === undefined &&
        statuses === null &&
        input.snoozed === undefined;
      const nowMs = yield* Clock.currentTimeMillis;
      const titleContains = input.titleContains?.normalize("NFC").toLocaleLowerCase();
      // Only a snooze that ends later can hold.
      const maySnooze = ({ snoozedUntil }: ActiveThreadListEntry) =>
        snoozedUntil != null && DateTime.toEpochMillis(snoozedUntil) > nowMs;
      const matchesShellFilters = (shell: OrchestrationV2ThreadShell) =>
        (statuses === null || statuses.has(threadStatus(shell))) &&
        (input.snoozed === undefined || isSnoozed(shell, nowMs) === input.snoozed);
      // Shells are the costly part, so build them only for the threads the page needs.
      const readShells = (threads: ReadonlyArray<{ readonly id: ThreadId }>) =>
        threads.length === 0
          ? Effect.succeed(Effect.succeed([]))
          : threadManagement
              .readShellSnapshot({
                location: archived ? "archive" : "active",
                threadIds: threads.map(({ id }) => id),
              })
              .pipe(
                Effect.map(
                  Effect.map((snapshot) =>
                    archived ? snapshot.archivedThreads : snapshot.threads,
                  ),
                ),
              );
      const needsShellFilter = statuses !== null || input.snoozed !== undefined;
      const transactional = Option.isSome(sql);
      const readPage = Effect.gen(function* () {
        if (canPageFromIndex) {
          const listing = yield* threadManagement.listActiveThreadPage({
            projectId,
            archived,
            cursor,
            limit,
            excludeLocalSubagents,
          });
          return {
            total: listing.total,
            counted: listing.threads,
            decided: [],
            decodeShells: yield* readShells(listing.threads),
          };
        }
        const listing = yield* threadManagement.listProjectThreads({
          threadId,
          projectId: projectId ?? undefined,
          includeSubagents: input.includeSubagents !== false,
          excludeLocalSubagents,
          archived,
          // The index can rule out inactive threads. Shells still determine the exact status.
          liveCandidatesOnly,
          statuses: statuses === null || liveCandidatesOnly ? undefined : [...statuses],
        });
        const candidates = listing
          .filter(
            (thread) =>
              input.settled === undefined || threadSettlement(thread).settled === input.settled,
          )
          .filter(
            (thread) =>
              titleContains === undefined ||
              thread.title.normalize("NFC").toLocaleLowerCase().includes(titleContains),
          )
          .filter((thread) => input.snoozed !== true || maySnooze(thread))
          .filter(
            ({ knownStatus }) =>
              statuses === null || knownStatus === undefined || statuses.has(knownStatus),
          );
        // Without a SQLite snapshot, filter every candidate by its loaded shell before counting so
        // `total` and `nextCursor` stay consistent across pages.
        const undecided =
          !transactional && needsShellFilter
            ? candidates
            : candidates.filter(
                (thread) =>
                  (statuses !== null && thread.knownStatus === undefined) ||
                  (input.snoozed !== undefined && maySnooze(thread)),
              );
        const undecidedIds = new Set(undecided.map(({ id }) => id));
        const decided = (yield* Effect.flatten(readShells(undecided))).filter(matchesShellFilters);
        const decidedIds = new Set(decided.map(({ id }) => id));
        const matches = candidates.filter(({ id }) => !undecidedIds.has(id) || decidedIds.has(id));
        const counted = matches.slice(cursor, cursor + limit);
        return {
          total: matches.length,
          counted,
          decided,
          decodeShells: yield* readShells(counted.filter(({ id }) => !decidedIds.has(id))),
        };
      });
      // One snapshot for every read, so a run that starts meanwhile cannot make a row contradict
      // the filter or the total. `cursor` counts `counted`, which includes threads with no shell.
      const { total, counted, decided, decodeShells } = yield* Option.match(sql, {
        onNone: () => readPage.pipe(Effect.mapError(listFailure)),
        onSome: (client) =>
          client
            .withTransaction(readPage)
            .pipe(NodeSqliteClient.readOnly, Effect.mapError(listFailure)),
      });
      const shells = new Map(
        [...decided, ...(yield* decodeShells.pipe(Effect.mapError(listFailure)))].map((shell) => [
          shell.id,
          shell,
        ]),
      );
      const page = counted
        .flatMap(({ id }) => shells.get(id) ?? [])
        .filter((shell) => input.settled !== false || shell.handoff?.state !== "departed");
      const currentThreadId = parent?.thread.id ?? null;
      const rows = page.map((shell) =>
        threadListRowFor(scope, projectId, listItemFromShell(scope, shell, nowMs)),
      );
      const kept = threadListRowsWithinBudget({ projectId, currentThreadId, total }, rows);
      // A page cut short for size resumes at the first thread left out.
      const leftOut = page.at(kept);
      const resumeAt =
        leftOut === undefined
          ? cursor + limit
          : cursor + counted.findIndex(({ id }) => id === leftOut.id);
      return {
        projectId,
        currentThreadId,
        threads: rows.slice(0, kept),
        nextCursor: resumeAt < total ? resumeAt : null,
        total,
      } satisfies OrchestratorMcpThreadListResult;
    }),
    readThread: Effect.fn("OrchestratorMcpService.readThread")(function* (scope, input) {
      const requestedRunLimit =
        input.runLimit ??
        (input.itemId !== undefined || input.afterPosition !== undefined
          ? 0
          : DEFAULT_THREAD_RUN_LIMIT);
      const { parent, target, shell, runCount } = yield* loadReadableThread(
        scope,
        input.threadId,
        requestedRunLimit,
      );
      const view = input.view ?? "messages";
      const limit = input.limit ?? DEFAULT_THREAD_READ_LIMIT;
      const maxChars = input.maxCharsPerItem ?? DEFAULT_THREAD_ITEM_MAX_CHARS;
      const newestFirst = input.beforePosition !== undefined || input.afterPosition === undefined;
      const timeline = yield* threadManagement
        .getTimelinePage(shell.id, {
          ...(input.afterPosition === undefined ? {} : { afterPosition: input.afterPosition }),
          ...(newestFirst
            ? { beforePosition: input.beforePosition ?? Number.POSITIVE_INFINITY }
            : {}),
          limit,
          view,
          ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
        })
        .pipe(Effect.mapError(threadManagementFailure));
      const messageIdsByThread = new Map<ThreadId, Array<MessageId>>();
      for (const row of timeline.items) {
        if (row.item.type !== "user_message" && row.item.type !== "assistant_message") continue;
        const ids = messageIdsByThread.get(row.sourceThreadId) ?? [];
        ids.push(row.item.messageId);
        messageIdsByThread.set(row.sourceThreadId, ids);
      }
      const sourceMessages = yield* Effect.forEach(
        [...messageIdsByThread],
        ([threadId, messageIds]) =>
          threadManagement.getThreadRecords(threadId, ["messages"], { messageIds }).pipe(
            Effect.map((records) => [threadId, records.messages] as const),
            Effect.mapError(threadManagementFailure),
          ),
        { concurrency: 1 },
      );
      const messagesByThreadId = new Map(sourceMessages);
      const firstPage =
        input.afterPosition === undefined &&
        input.itemId === undefined &&
        (input.beforePosition === undefined || input.beforePosition >= timeline.totalItems);
      const thread = threadDetail(
        scope,
        target,
        runCount,
        timeline.totalItems,
        shell,
        yield* Clock.currentTimeMillis,
        firstPage,
      );
      const effectiveRunLimit = input.runLimit ?? (firstPage ? DEFAULT_THREAD_RUN_LIMIT : 0);
      const recentRuns =
        effectiveRunLimit === 0
          ? []
          : target.runs
              .toSorted((left, right) => right.ordinal - left.ordinal)
              .slice(0, effectiveRunLimit)
              .map((run) => threadRun(target, run));
      const pageFor = (read: OrchestratorMcpThreadReadResult) =>
        threadReadPageFor(scope, input, read);
      const { items, start } = timelineItemsWithinBudget(
        {
          thread,
          recentRuns,
          nextPosition: null,
          hasMore: timeline.hasMore,
          ...(timeline.hasEarlier ? { earlierPosition: 0 } : {}),
          note: THREAD_READ_TRUNCATED_NOTE,
        },
        timeline.items.map((row) => ({
          row,
          maxChars,
          messagesByThreadId,
          ...(input.itemId === undefined ? {} : { textOffset: input.textOffset ?? 0 }),
        })),
        newestFirst,
        pageFor,
      );
      const page = timeline.items.slice(start, start + items.length);
      const returnedRunIds = new Set(
        page.filter((row) => row.sourceThreadId === target.thread.id).map((row) => row.item.runId),
      );
      const tasks =
        parent === undefined ||
        target.thread.lineage.parentThreadId !== parent.thread.id ||
        target.thread.lineage.relationshipToParent !== "subagent"
          ? []
          : directAppOwnedChildTasks(
              {
                thread: parent.thread,
                subagents: yield* loadTasks(
                  parent.thread.id,
                  directChildTaskIds(target, returnedRunIds),
                ),
              },
              target,
              returnedRunIds,
            );
      // A read past the end of an item's text shows the agent nothing to acknowledge.
      const readPastEnd = (input.textOffset ?? 0) > 0 && items.every((item) => !item.text);
      if (parent !== undefined && scope.thread !== undefined && tasks.length > 0 && !readPastEnd) {
        for (const task of tasks) {
          const transfer = taskResultTransfer(parent.thread.id, target, task);
          if (transfer === undefined) continue;
          const run =
            transfer.sourcePoint.runId === undefined
              ? delegatedTaskRun(target, task)
              : target.runs.find((run) => run.id === transfer.sourcePoint.runId);
          if (run === undefined || !isTerminalTaskStatus(taskStatusForRun(run))) continue;
          const resultRecords = yield* threadManagement
            .getThreadRecords(target.thread.id, ["messages", "turnItems"], {
              messageRoles: ["assistant"],
              messageRunIds: [run.id],
              turnItemRunIds: [run.id],
              turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
            })
            .pipe(Effect.mapError(threadManagementFailure));
          if (
            pageIncludesTerminalTaskResult({
              items,
              run,
              target: { ...target, ...resultRecords },
            })
          ) {
            yield* readTask(
              scope as McpThreadInvocationScope,
              task.id,
              false,
              true,
              "thread-read-acknowledge",
            );
          }
        }
      }
      const earlierPosition =
        timeline.hasEarlier || start > 0 ? (items[0]?.position ?? null) : null;
      if (!readPastEnd) observe?.(view === "messages" ? "agentMessages" : "agentActivity", page);
      return pageFor({
        thread,
        recentRuns,
        items,
        nextPosition: items.at(-1)?.position ?? null,
        hasMore: timeline.hasMore || (!newestFirst && items.length < timeline.items.length),
        ...(earlierPosition === null ? {} : { earlierPosition }),
        ...(items.some((item) => item.textTruncated) ? { note: THREAD_READ_TRUNCATED_NOTE } : {}),
      });
    }),
    sendToThread: Effect.fn("OrchestratorMcpService.sendToThread")(function* (scope, input) {
      const { parent, limits, target } = yield* loadScopedThread(scope, input.threadId, ["runs"]);
      if (parent !== undefined && isBotLaneThreadId(parent.thread.id)) {
        if (scope.botThreadId != null && target.thread.id === scope.botThreadId) {
          return yield* failure(
            "invalid_request",
            "A supervision lane must report to the main Router with `t3_bot_lane_escalate`, not by messaging it directly with `t3_thread_send`.",
          );
        }
        if (isBotLaneThreadId(target.thread.id)) {
          return yield* failure(
            "invalid_request",
            "A supervision lane cannot message another supervision lane or itself.",
          );
        }
      }
      yield* assertLiveCallerForOtherThread(scope, parent, target);
      yield* assertTargetWithinLimits(limits, target.thread, scope.client);
      yield* assertSendableThread(target.thread, parent?.thread.id);

      const mode = input.mode ?? "auto";
      const key = yield* requestKey(input.clientRequestId);
      const commandId = stableCommandId({
        scope,
        requestKey: key,
        operation: "thread-send",
      });
      const isWorkflowContinuation =
        target.thread.workflowRun != null ||
        (scope.client?.linked === true && input.clientRequestId?.startsWith("workflow:") === true);
      const isSubagentThread =
        target.thread.lineage.relationshipToParent === "subagent" ||
        target.thread.delegatedFrom != null;
      if (isSubagentThread || isWorkflowContinuation) {
        const startsNewTurn = input.freshContext === true || input.outputSchema !== undefined;
        const effectiveMode =
          startsNewTurn && (mode === "steer" || mode === "restart") ? "queue" : mode;
        const isReplay = yield* threadManagement.hasReceipt(commandId);
        if (!isReplay) {
          const isPureSteer =
            !startsNewTurn &&
            (effectiveMode === "steer" ||
              (effectiveMode === "auto" &&
                ThreadManagementService.latestSteerableRun(
                  yield* loadThreadRecords(target.thread.id, ["runs", "providerTurns"], {
                    runStatuses: ["running"],
                    runningProviderTurnsOnly: true,
                  }),
                ) !== undefined));
          if (!isPureSteer) {
            const [providers, quotaSources, now] = yield* Effect.all([
              loadProviders,
              loadUsageLimitSources,
              DateTime.now,
            ]);
            const selection = target.thread.modelSelection;
            const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
            const exhausted = exhaustedProviderQuota({
              provider,
              model: selection.model,
              usageLimitSources: quotaSources,
              now: DateTime.toEpochMillis(now),
            });
            if (exhausted !== undefined) {
              return yield* failure(
                "provider_unavailable",
                `Provider ${selection.instanceId} (model ${selection.model}) cannot continue this ${
                  isWorkflowContinuation ? "workflow thread" : "delegated thread"
                }: ${exhaustedQuotaReason(exhausted)}`,
              );
            }
          }
        }
      }
      const messageId = stableOperationMessageId({
        scope,
        requestKey: key,
        operation: "thread-send",
      });
      const result = yield* threadManagement
        .sendToThread({
          projectId: target.thread.projectId,
          commandId,
          threadId: input.threadId,
          ...(parent === undefined ? {} : { senderThreadId: parent.thread.id }),
          // A linked environment's agent has no thread here; the link names it.
          ...(parent === undefined && scope.client?.senderThread !== undefined
            ? { linkedSender: scope.client.senderThread }
            : {}),
          messageId,
          text: input.message,
          attachments: [],
          mode,
          ...(input.freshContext ? { freshContext: true } : {}),
          ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(
          Effect.mapError((error) =>
            isThreadManagementError(error)
              ? threadManagementFailure(error)
              : error._tag === "OrchestratorSteerBlockedByQuestionError" ||
                  error._tag === "OrchestratorSubagentThreadReadOnlyError"
                ? failure("thread_not_sendable", error.message)
                : failure(
                    "orchestration_error",
                    `Unable to send to thread ${input.threadId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                  ),
          ),
        );
      // The key alone names the send, so a replay under it would drop a different message unseen.
      // Compare with what the first send stored, not the message a user may since have edited;
      // with its events pruned, the replay stands.
      const sent = result.dispatch.storedEvents.find(
        ({ event }) => event.type === "message.updated" && event.payload.id === messageId,
      )?.event;
      if (
        result.dispatch.replayed === true &&
        sent?.type === "message.updated" &&
        sent.payload.text !== input.message
      ) {
        return yield* failure(
          "invalid_request",
          `clientRequestId ${input.clientRequestId} was already used for a different message, so this message was not sent. Use a new clientRequestId.`,
        );
      }
      return {
        threadId: input.threadId,
        link: threadLinkFor(scope, input.threadId, target.thread.title),
        messageId,
        runId: result.run.id,
        ...(result.run.delegatedTaskId === undefined ? {} : { taskId: result.run.delegatedTaskId }),
        status: result.run.status,
        delivery: result.delivery,
        ...(result.read === undefined ? {} : { read: result.read }),
        // Fresh and result-asking sends always wait for their own turn, so nothing can deliver them sooner.
        ...(input.mode === "queue" &&
        !input.freshContext &&
        input.outputSchema === undefined &&
        input.threadId !== parent?.thread.id
          ? {
              next: orchestratorMcpQueueSendNext(result.delivery, {
                ...(scope.client?.linked === true ? { environmentId: scope.environmentId } : {}),
                threadId: input.threadId,
                queuedRunId: result.run.id,
              }),
            }
          : {}),
      } satisfies OrchestratorMcpThreadSendResult;
    }),
    waitForThread: Effect.fn("OrchestratorMcpService.waitForThread")(function* (scope, input) {
      const { parent, target } = yield* loadScopedThread(scope, input.threadId, []);
      // Older linked peers send 50 s wait slices and treat invalid_request as terminal.
      const timeoutMs =
        scope.client?.linked === true
          ? Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS))
          : yield* validateThreadWaitTimeoutMs(input.timeoutMs);
      yield* Effect.annotateCurrentSpan("t3.trace.long_poll", true);
      const owner =
        linkedTaskUsageVisible(scope, target.thread) && Option.isSome(taskBudgets)
          ? taskBudgets.value
          : undefined;
      const wait = threadManagement
        .waitForThread({
          projectId: target.thread.projectId,
          threadId: input.threadId,
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          ...(scope.questionCursor !== undefined ? { questionCursor: scope.questionCursor } : {}),
          timeoutMs,
          ...(input.untilDelegatedWorkSettled === true ? { untilDelegatedWorkSettled: true } : {}),
          ...(input.untilOutput === true ? { untilOutput: true } : {}),
        })
        .pipe(Effect.mapError(threadManagementFailure));
      const result = yield* owner && scope.budgetAdmission !== undefined
        ? Effect.raceFirst(
            wait,
            owner
              .waitForAdmission(input.threadId, scope.budgetAdmission)
              .pipe(Effect.map((budgetRequest) => ({ budgetRequest }))),
          )
        : wait;
      const linkedTaskUsage = owner
        ? yield* owner.linkedUsage(input.threadId).pipe(Effect.mapError(unavailable))
        : undefined;
      if ("budgetRequest" in result) {
        return {
          threadId: input.threadId,
          runId: input.runId ?? null,
          status: "starting" as const,
          timedOut: true,
          budgetRequest: result.budgetRequest,
          ...(linkedTaskUsage ? { linkedTaskUsage } : {}),
        };
      }
      const status = result.run === null ? "idle" : runOutcome(result.run);
      // A task's first run carries no task id; the child's untagged runs continue that task
      // until it has a result.
      const taskId =
        result.run?.delegatedTaskId ??
        (target.thread.forkedFrom?.type === "node" ? target.thread.forkedFrom.nodeId : undefined);
      const timedOutTask =
        result.timedOut && status !== "waiting" && parent !== undefined && taskId !== undefined
          ? (yield* loadTasks(parent.thread.id, [taskId])).find(
              (task) =>
                task.id === taskId &&
                task.origin === "app_owned" &&
                task.threadId === parent.thread.id &&
                task.childThreadId === input.threadId &&
                task.completionDelivery?.state !== "disposed" &&
                (result.run?.delegatedTaskId !== undefined || task.result === null),
            )
          : undefined;
      const ownedTask =
        timedOutTask !== undefined &&
        isQuietFollowup(timedOutTask, target.thread) &&
        !followupWakesParent(
          yield* threadManagement
            .getThreadRecords(input.threadId, ["runs", "messages"], { messageRoles: ["user"] })
            .pipe(Effect.mapError(threadManagementFailure)),
          timedOutTask,
        )
          ? undefined
          : timedOutTask;
      // A child waiting on a question or approval needs an answer, not a wake.
      const childRequests = ownedTask
        ? (yield* threadManagement
            .getThreadRecords(input.threadId, ["runtimeRequests"])
            .pipe(Effect.mapError(threadManagementFailure))).runtimeRequests
        : [];
      let wakesCaller =
        ownedTask !== undefined &&
        !childRequests.some(
          (request) => request.status === "pending" && request.responseCapability.type === "live",
        );
      // A question answered by message blocks the task only once a restart cancelled the run that
      // asked it, which can be a later run than the one this wait names.
      if (
        wakesCaller &&
        ownedTask !== undefined &&
        childRequests.some(
          (request) => request.status === "pending" && request.kind === "user_input",
        )
      ) {
        const child = yield* threadManagement
          .getThreadRecords(
            input.threadId,
            ["runs", "messages", "contextTransfers", "subagents", "providerThreads"],
            {
              messageRoles: ["user"],
              omitSettledSubagents: true,
              providerThreadsWithPendingBackgroundTasksOnly: true,
            },
          )
          .pipe(Effect.mapError(threadManagementFailure));
        const { limitedRunIds } = yield* threadManagement
          .delegatedWaitState(input.threadId, child)
          .pipe(Effect.mapError(threadManagementFailure));
        const { taskResultRun } = delegatedTaskWork(child, ownedTask, limitedRunIds);
        wakesCaller =
          taskResultRun === undefined ||
          !(yield* threadManagement
            .recoveredQuestionPending(input.threadId, taskResultRun, childRequests)
            .pipe(Effect.mapError(threadManagementFailure)));
      }
      return {
        ...(linkedTaskUsage ? { linkedTaskUsage } : {}),
        threadId: input.threadId,
        runId: result.run?.id ?? null,
        status,
        ...(result.pendingQuestionRequestIds === undefined
          ? {}
          : { pendingQuestionRequestIds: result.pendingQuestionRequestIds }),
        timedOut: result.timedOut,
        ...(wakesCaller ? { next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT } : {}),
        ...(result.resultRun === undefined
          ? {}
          : {
              resultRun: { runId: result.resultRun.id, status: runOutcome(result.resultRun) },
            }),
        ...(result.run?.output === undefined ? {} : { output: result.run.output.value }),
      } satisfies OrchestratorMcpThreadWaitResult;
    }),
    interruptThread: Effect.fn("OrchestratorMcpService.interruptThread")(function* (scope, input) {
      const { parent, limits, target } = yield* loadScopedThread(scope, input.threadId, ["runs"]);
      yield* assertLiveCallerForOtherThread(scope, parent, target);
      yield* assertTargetWithinLimits(limits, target.thread, scope.client);
      const key = yield* requestKey(input.clientRequestId);
      const stoppedBy = callerThread(scope);
      // A peer from before `stop` drops it when decoding, so it interrupts
      // the run instead, as this call did then.
      if (input.stop === true) {
        const commandId = stableCommandId({ scope, requestKey: key, operation: "thread-stop" });
        const reason = agentStopReason(input.reason);
        // The cause goes to the log; the caller learns only that the stop failed.
        const stopFailed = (error: unknown) =>
          Effect.logWarning("orchestrator-mcp.thread-stop-failed", {
            threadId: input.threadId,
            error,
          }).pipe(
            Effect.andThen(
              Effect.fail(
                failure("orchestration_error", `Unable to stop thread ${input.threadId}.`),
              ),
            ),
          );
        const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
        const stopped = yield* Effect.gen(function* () {
          const stopped = yield* threadManagement.dispatch({
            type: "thread.stop",
            commandId,
            threadId: input.threadId,
            // Descendants are stopped below, under the same mode limit, not by the orchestrator.
            stopDelegatedTasks: false,
            reason,
            ...(stoppedBy === undefined ? {} : { stoppedBy }),
          });
          // A retry with the same clientRequestId repeats only the stops that failed.
          yield* threadManagement.stopDelegatedTasks({
            threadId: input.threadId,
            commandId,
            reason,
            stoppedBy,
          });
          return stopped;
        }).pipe(
          Effect.provideService(DispatchModeLimit, { ...limits, refused }),
          Effect.catch((error) =>
            Effect.flatMap(Ref.get(refused), (refusal) =>
              refusal === undefined
                ? stopFailed(error)
                : Effect.fail(
                    failure(
                      refusal.mode === "runtime"
                        ? "runtime_mode_escalation_denied"
                        : "interaction_mode_escalation_denied",
                      `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this caller's.`,
                    ),
                  ),
            ),
          ),
        );
        // The run this stop interrupted, from its own events, so a retry
        // reports the same run even if another has started since. Stop also
        // holds queued runs and marks runs it could not interrupt, with no
        // provider turn; neither is the run it interrupted.
        const interrupted = stopped.storedEvents.find(
          ({ event }) =>
            (event.type === "run.updated" && event.payload.status === "interrupted") ||
            (event.type === "turn-item.updated" &&
              event.payload.type === "run_interrupt_request" &&
              event.payload.providerTurnId !== null),
        )?.event.runId;
        return {
          threadId: input.threadId,
          runId: interrupted ?? null,
          status: interrupted === undefined ? "no_active_run" : "interrupt_requested",
        } satisfies OrchestratorMcpThreadInterruptResult;
      }
      const interrupt = (followRestart: boolean) =>
        threadManagement.interruptThread({
          projectId: target.thread.projectId,
          commandId: stableCommandId({
            scope,
            requestKey: key,
            // A refused first stop leaves its command id rejected.
            operation: followRestart ? "thread-interrupt-restarted" : "thread-interrupt",
          }),
          threadId: input.threadId,
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          followRestart,
          reason: agentStopReason(input.reason),
          ...(stoppedBy === undefined ? {} : { stoppedBy }),
        });
      const result = yield* interrupt(false).pipe(
        // A run that a restart cut off is stopped where it continues, as its wait follows it.
        Effect.filterOrElse(
          (stopped) => input.runId === undefined || stopped.type !== "already_terminal",
          () => interrupt(true),
        ),
        Effect.mapError((error) =>
          isThreadManagementError(error)
            ? threadManagementFailure(error)
            : failure(
                "orchestration_error",
                `Unable to interrupt thread ${input.threadId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
              ),
        ),
      );
      if (result.type === "no_active_run") {
        return {
          threadId: input.threadId,
          runId: null,
          status: "no_active_run",
        } satisfies OrchestratorMcpThreadInterruptResult;
      }
      return {
        threadId: input.threadId,
        runId: result.run.id,
        status: result.type === "already_terminal" ? result.run.status : "interrupt_requested",
      } satisfies OrchestratorMcpThreadInterruptResult;
    }),
    forceStopThread: Effect.fn("OrchestratorMcpService.forceStopThread")(function* (scope, input) {
      if (scope.thread !== undefined) {
        return yield* failure("capability_denied", "Force stop requires an external MCP client.");
      }
      const { limits, target } = yield* loadScopedThread(scope, input.threadId, []);
      yield* assertTargetWithinLimits(limits, target.thread, scope.client);
      const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
      return yield* threadManagement
        .forceStopThread({ threadId: input.threadId, runId: input.runId })
        .pipe(
          Effect.provideService(DispatchModeLimit, { ...limits, refused }),
          Effect.catch((error) =>
            Effect.gen(function* () {
              const refusal = yield* Ref.get(refused);
              if (refusal !== undefined) {
                yield* assertTargetWithinLimits(
                  limits,
                  { ...refusal, id: refusal.threadId },
                  scope.client,
                );
              }
              return yield* failure(
                error.reason === "superseded" ? "thread_not_interruptible" : "orchestration_error",
                error.message,
              );
            }),
          ),
        );
    }),
  });
});

export const layer: Layer.Layer<
  OrchestratorMcpService,
  never,
  | SecureRandom.SecureRandom
  | Digest.Digest
  | ThreadManagementService.ThreadManagementService
  | ThreadLaunchService.ThreadLaunchService
  | GitVcsDriver.GitVcsDriver
  | ProviderRegistry.ProviderRegistry
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ScheduledTaskService.ScheduledTaskService
  | ProjectService.ProjectService
  | SecretRequests.SecretRequests
  | ServerSettings.ServerSettingsService
  | RemoteDelegation.RemoteDelegation
> = Layer.effect(OrchestratorMcpService, make);
