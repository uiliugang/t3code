import { isManagedExecutionThread } from "../orchestration-v2/managedExecutionThread.ts";
import {
  BOT_ROUTER_INBOX_KIND_PRIORITY,
  BotLaneEnsureError,
  type BotLaneEnsureInput,
  type BotLaneEnsureResult,
  type BotReplyLanguage,
  type BotRouterActOnTriageInput,
  type BotRouterActOnTriageResult,
  type BotRouterConfirmIssueCreateResult,
  type BotRouterDismissInboxItemResult,
  type BotRouterDismissInboxItemsResult,
  type BotRouterInboxApprovalPayload,
  type BotRouterInboxDecisionPayload,
  type BotRouterInboxDeliveryPayload,
  BotRouterInboxIssueCreatePayload,
  BotRouterInboxLaneAttentionPayload,
  type BotRouterInboxItem,
  BotRouterInboxItemKind,
  type BotRouterInboxRecentMessage,
  type BotRouterInboxUserInputPayload,
  BotRouterInboxWatchdogPayload,
  type BotRouterOverviewSnapshot,
  type BotSupervisionLaneSummary,
  type BranchIssueRef,
  type IssueSource,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2ThreadShell,
  type PlanId,
  type ProjectId,
  type ProviderInstanceId,
  RuntimeRequestId,
  type RunId,
  type ServerProvider,
  type ServerSettings,
  ThreadId,
  type ThreadPullRequestLink,
  CommandId,
  WorkItemError,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
  botLaneTargetThreadId,
  botLaneThreadIdFor,
  isBotLaneThreadId,
  isMeituanServiceEnabled,
  parseBranchIssueUrl,
} from "@t3tools/contracts";
import { modelSelectionCommandType, modelSelectionsEqual } from "@t3tools/shared/model";
import {
  backgroundWorkHoldsCompletion,
  backgroundWorkNeedsUserAction,
  monitorHoldsWakeCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";

import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PullRequestWatchService from "../pullRequest/PullRequestWatchService.ts";
import { isProjectPullRequest } from "../pullRequest/pullRequestTarget.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import {
  isRewatchableAutoMergeCancellation,
  threadPullRequestKeyOf,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as DeliveryAutomation from "../work-items/DeliveryAutomationService.ts";
import * as TrackerIssues from "../issue/IssueService.ts";
import * as RequirementIssues from "../sourceControl/IssueService.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as WorkItems from "../work-items/WorkItemService.ts";
import { BotIssueTriageService, canonicalizeIssueUrl } from "./BotIssueTriageService.ts";
import { BotLaneStateStore } from "./BotLaneStateStore.ts";
import { deriveDeliveryAttention } from "./botDeliveryDerivation.ts";
import {
  backgroundWorkHoldsMilestoneCompletion,
  isHandedBackOpenPullRequest,
  isPullRequestWatchAwaitingWork,
  isSettledThreadShell,
  openNonDraftPullRequests,
  prFaultCardDedupeKeyPrefixes,
} from "./botSupervisionReconcile.ts";
import { resolveBotModelSelection, resolveRuntimeModeForProvider } from "./BotService.ts";
import { formatBotReplyLanguageDirective, resolveBotWorkspaceDir } from "./botCharter.ts";
import {
  INBOX_STATE_VERSION,
  decodeInboxState,
  emptyInboxState,
  encodeInboxState,
  isValidPersistedMillis,
  type PersistedDeferredLocalHold,
  type PersistedInboxEntry,
} from "./botPersistedSchemas.ts";

const MAX_INBOX_ITEMS = 100;
const MAX_DELIVERY_BLOCKERS = 20;
const MAX_DELIVERY_PREVIEW_ITEMS = 6;
const MAX_LANE_ESCALATION_TOKENS = 500;
const MAX_PERSISTED_MILESTONE_TOKENS = 500;
const MAX_PERSISTED_BOT_LAUNCHED_THREAD_IDS = 500;
const MAX_PERSISTED_SUPPRESSED_COMPLETION_WAKE_THREAD_IDS = 500;
const MAX_PERSISTED_DEFERRED_LOCAL_THREAD_IDS = 500;
const MAX_PERSISTED_DISMISSED_DECISION_KEYS = 500;
const MILESTONE_READY_STALE_AFTER_MS = 72 * 60 * 60 * 1_000;
const APPROVAL_PROMPT_MAX_CHARS = 1_600;
const APPROVAL_REASON_MAX_CHARS = 600;
const INBOX_RECENT_MESSAGES_MAX = 2;
const INBOX_RECENT_MESSAGE_FETCH_LIMIT = 6;
const INBOX_RECENT_MESSAGE_MAX_CHARS = 280;
const LATEST_ROUTER_MESSAGE_MAX_CHARS = 560;

const isoFromMillisSafe = (ms: number): IsoDateTime | null =>
  Option.match(DateTime.make(ms), {
    onNone: () => null,
    onSome: (dt) => IsoDateTime.make(DateTime.formatIso(dt)),
  });

const boundedOptionalText = (value: string | undefined, maxChars: number): string | undefined => {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed.length === 0) return undefined;
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars - 1)}…`;
};

const extractRecentInboxMessages = (
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  maxChars: number = INBOX_RECENT_MESSAGE_MAX_CHARS,
): ReadonlyArray<BotRouterInboxRecentMessage> => {
  const collected: Array<BotRouterInboxRecentMessage> = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    if (message.streaming === true) continue;
    if (message.notification !== undefined || message.workflowScript === true) continue;
    const normalized = message.text.trim().replace(/\n{3,}/g, "\n\n");
    const bounded = boundedOptionalText(normalized, maxChars);
    if (bounded === undefined) continue;
    const createdAt = DateTime.isDateTime(message.createdAt)
      ? IsoDateTime.make(DateTime.formatIso(message.createdAt))
      : undefined;
    collected.push({
      role: message.role,
      text: TrimmedNonEmptyString.make(bounded),
      ...(createdAt === undefined ? {} : { createdAt }),
    });
  }
  return collected.slice(-INBOX_RECENT_MESSAGES_MAX);
};

const sameWatchdogPayload = (
  left: BotRouterInboxWatchdogPayload | undefined,
  right: BotRouterInboxWatchdogPayload | undefined,
): boolean =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    left.faultKind === right.faultKind &&
    left.recoveryCount === right.recoveryCount &&
    left.maxRecoveryAttempts === right.maxRecoveryAttempts &&
    left.tier2Stagnant === right.tier2Stagnant &&
    left.withheldReason === right.withheldReason &&
    left.fingerprint === right.fingerprint);

const sameLaneAttentionPayload = (
  left: BotRouterInboxLaneAttentionPayload | undefined,
  right: BotRouterInboxLaneAttentionPayload | undefined,
): boolean =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    left.reason === right.reason &&
    left.prRef === right.prRef &&
    left.prUrl === right.prUrl &&
    left.prNumber === right.prNumber &&
    left.detail === right.detail &&
    (left.prFaults?.join(",") ?? "") === (right.prFaults?.join(",") ?? ""));

const sameDecisionPayload = (
  left: BotRouterInboxDecisionPayload | undefined,
  right: BotRouterInboxDecisionPayload | undefined,
): boolean =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    left.source === right.source &&
    left.sourceRunId === right.sourceRunId &&
    left.sourceMessageId === right.sourceMessageId &&
    left.planId === right.planId &&
    left.hasRenderedArtifact === right.hasRenderedArtifact);

export const botLaneDispatchFailedDedupeKey = (targetThreadId: ThreadId): string =>
  `${String(targetThreadId)}\0lane_dispatch_failed`;

export const botDecisionRunDedupeKey = (targetThreadId: ThreadId, runId: RunId): string =>
  `${String(targetThreadId)}\0decision_needed\0run:${String(runId)}`;

export const botDecisionPlanDedupeKey = (targetThreadId: ThreadId, planId: PlanId): string =>
  `${String(targetThreadId)}\0decision_needed\0plan:${String(planId)}`;

const decisionSourcePriority = (
  source: BotRouterInboxDecisionPayload["source"] | undefined,
): number => {
  switch (source) {
    case "proposed_plan":
      return 3;
    case "lane":
      return 2;
    case "assistant_message":
      return 1;
    default:
      return 0;
  }
};

const decisionDismissKeysFor = (
  targetThreadId: ThreadId | null,
  dedupeKey: string,
  decision: BotRouterInboxDecisionPayload | undefined,
): ReadonlyArray<string> => {
  const keys = new Set<string>([dedupeKey]);
  if (targetThreadId !== null) {
    if (decision?.sourceRunId !== undefined) {
      keys.add(botDecisionRunDedupeKey(targetThreadId, decision.sourceRunId));
    }
    if (decision?.planId !== undefined) {
      keys.add(botDecisionPlanDedupeKey(targetThreadId, decision.planId));
    }
  }
  return [...keys];
};

interface LaneState {
  readonly targetThreadId: ThreadId;
  laneThreadId: ThreadId;
  targetTitle: string;
  bypassedEventCount: number;
  escalatedEventCount: number;
  lastEventAtMs: number | null;
  lastEventSummary: string | null;
  lanePath: string | null;
  updatedSeq: number;
}

interface InboxEntry {
  readonly id: string;
  readonly kind: BotRouterInboxItemKind;
  readonly dedupeKey: string;
  readonly targetThreadId: ThreadId | null;
  targetTitle: string;
  readonly laneThreadId: ThreadId | null;
  summary: string;
  detail: string | null;
  readonly requestId: RuntimeRequestId | null;
  createdAtMs: number;
  resolvedAtMs: number | null;
  updatedSeq: number;
  readonly delivery?: BotRouterInboxDeliveryPayload | undefined;
  decision?: BotRouterInboxDecisionPayload | undefined;
  issueCreate?: BotRouterInboxIssueCreatePayload | undefined;
  watchdog?: BotRouterInboxWatchdogPayload | undefined;
  laneAttention?: BotRouterInboxLaneAttentionPayload | undefined;
}

export interface BotSupervisionLaneDispatchInput {
  readonly targetThreadId: ThreadId;
  readonly text: string;
  readonly formatEventText?: ((autoRemediate: boolean, targetTitle?: string) => string) | undefined;
  readonly summary: string;
  readonly formatSummary?: ((targetTitle: string) => string) | undefined;
  readonly outcome: "failed" | "updated" | "completed";
  /** Effective auto-remediation requires `settings.botAutoRemediate` and this explicit allow. */
  readonly autoRemediate?: boolean | undefined;
  readonly requiresAutoRemediate?: boolean | undefined;
  readonly requiresGlobalSupervision?: boolean | undefined;
  readonly completedRun?: { readonly threadId: ThreadId; readonly runId: RunId } | undefined;
  readonly isStillValid?: ((freshTarget: OrchestrationV2ThreadShell) => boolean) | undefined;
  readonly verifyBeforeSend?: (() => Effect.Effect<boolean>) | undefined;
}

export interface BotSupervisionRecordEscalationInput {
  readonly kind: BotRouterInboxItemKind;
  readonly targetThreadId: ThreadId;
  readonly targetTitle: string;
  readonly summary: string;
  readonly detail?: string | null | undefined;
  readonly requestId?: RuntimeRequestId | null | undefined;
  readonly dedupeKey?: string | undefined;
  readonly decision?: BotRouterInboxDecisionPayload | undefined;
  readonly watchdog?: BotRouterInboxWatchdogPayload | undefined;
  readonly laneAttention?: BotRouterInboxLaneAttentionPayload | undefined;
}

export interface BotSupervisionResolveInboxInput {
  readonly targetThreadId: ThreadId;
  readonly kinds?: ReadonlyArray<BotRouterInboxItemKind> | undefined;
  readonly requestId?: RuntimeRequestId | undefined;
  readonly dedupeKey?: string | undefined;
  readonly detail?: string | undefined;
  readonly excludeDetail?: string | undefined;
  readonly excludeDedupeKeys?: ReadonlyArray<string> | undefined;
  readonly createdAtOrBeforeMs?: number | undefined;
  readonly terminalPullRequestRefs?: ReadonlyArray<string> | undefined;
  readonly excludeDedupeKeyPrefixes?: ReadonlyArray<string> | undefined;
  readonly dedupeKeyPrefixes?: ReadonlyArray<string> | undefined;
}

export interface BotLaneEscalateInput {
  readonly laneThreadId: ThreadId;
  readonly kind: "milestone_ready" | "blocker" | "defer_local" | "awaiting_decision";
  readonly summary: string;
  readonly detail?: string | undefined;
  readonly sourceRunId?: RunId | undefined;
}

export interface BotLaneEscalateResult {
  readonly escalated: boolean;
  readonly reason:
    | "escalated"
    | "duplicate"
    | "superseded"
    | "invalid_lane"
    | "disabled"
    | "not_supervised"
    | "unavailable"
    | "dispatch_failed";
  readonly targetThreadId: ThreadId | null;
  readonly message: string;
}

export interface BotPullRequestHandoffPullRequest {
  readonly url: string;
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly target?: ThreadPullRequestLink["target"];
  readonly projectId?: ProjectId | undefined;
}

export interface BotPullRequestHandoffInput {
  readonly sourceThreadId: ThreadId;
  readonly pullRequests?: ReadonlyArray<BotPullRequestHandoffPullRequest> | undefined;
  readonly reason: "milestone_ready" | "unwatch" | "run_completed";
}

export interface BotPullRequestHandoffResult {
  readonly handedOffCount: number;
  readonly handedOffUrls: ReadonlyArray<string>;
}

export interface BotRecordBotLaunchedThreadInput {
  readonly threadId: ThreadId;
  readonly suppressCompletionWake?: boolean | undefined;
  readonly notifiedRunId?: RunId | null | undefined;
}

export interface BotNotifyBotLaunchedMilestoneInput {
  readonly targetThreadId: ThreadId;
  readonly runId: RunId;
  readonly summary?: string | undefined;
}

export interface BotReportBriefingInput {
  readonly title: string;
  readonly summary: string;
  readonly detail?: string | null | undefined;
  readonly targetThreadId?: ThreadId | null | undefined;
  readonly dedupeKey?: string | undefined;
}

export class BotSupervisionLaneService extends Context.Service<
  BotSupervisionLaneService,
  {
    readonly ensureLane: (
      input: BotLaneEnsureInput & {
        readonly verifyBeforeSend?: (() => Effect.Effect<boolean>) | undefined;
      },
    ) => Effect.Effect<BotLaneEnsureResult, BotLaneEnsureError>;
    /** Returns whether the event was actually delivered to the lane (creation included). */
    readonly dispatchToLane: (input: BotSupervisionLaneDispatchInput) => Effect.Effect<boolean>;
    readonly escalateFromLane: (
      input: BotLaneEscalateInput,
    ) => Effect.Effect<BotLaneEscalateResult>;
    readonly recordBypassedEvent: (input: {
      readonly targetThreadId: ThreadId;
      readonly summary: string;
    }) => Effect.Effect<void>;
    readonly recordEscalation: (input: BotSupervisionRecordEscalationInput) => Effect.Effect<void>;
    /**
     * Records an escalation and synchronously persists the inbox, returning whether the disk
     * write succeeded. Callers that keep their own dedupe state must only persist it on `true`.
     */
    readonly recordEscalationDurable: (
      input: BotSupervisionRecordEscalationInput,
    ) => Effect.Effect<boolean>;
    readonly resolveInboxItems: (input: BotSupervisionResolveInboxInput) => Effect.Effect<void>;
    /** Lists dedupe keys of unresolved inbox entries matching the target thread, kinds, and prefixes. */
    readonly listUnresolvedInboxDedupeKeys: (input: {
      readonly targetThreadId: ThreadId;
      readonly kinds?: ReadonlyArray<BotRouterInboxItemKind> | undefined;
      readonly dedupeKeyPrefixes?: ReadonlyArray<string> | undefined;
    }) => Effect.Effect<ReadonlyArray<string>>;
    readonly dismissInboxItem: (itemId: string) => Effect.Effect<BotRouterDismissInboxItemResult>;
    readonly dismissInboxItems: (
      itemIds: ReadonlyArray<string>,
    ) => Effect.Effect<BotRouterDismissInboxItemsResult>;
    readonly getRouterOverview: () => Effect.Effect<BotRouterOverviewSnapshot>;
    /** Read-only overview for diagnostics: never mutates lanes, inbox entries or disk state. */
    readonly getRouterOverviewReadOnly: () => Effect.Effect<BotRouterOverviewSnapshot>;
    /** Put a proposed external issue in the Router inbox for explicit confirmation. */
    readonly proposeIssueCreate: (
      input: BotRouterInboxIssueCreatePayload,
    ) => Effect.Effect<BotRouterInboxItem>;
    /** Record a concise key-takeaway briefing card in the Router overview. */
    readonly reportBriefing: (input: BotReportBriefingInput) => Effect.Effect<BotRouterInboxItem>;
    /** Claim and execute one `issue_create_confirm` card, idempotently. */
    readonly confirmIssueCreate: (
      itemId: string,
    ) => Effect.Effect<BotRouterConfirmIssueCreateResult>;
    /** Execute an explicitly confirmed proposal, resolving any matching pending card. */
    readonly executeIssueCreateProposal: (
      payload: BotRouterInboxIssueCreatePayload,
    ) => Effect.Effect<BotRouterConfirmIssueCreateResult>;
    /** Act on one read-only pre-triage card; `start_lane` also binds that thread's lane. */
    readonly actOnTriageProposal: (
      input: BotRouterActOnTriageInput,
    ) => Effect.Effect<BotRouterActOnTriageResult>;
    /** Aligns existing supervision lanes to the Bot thread's current healthy model selection. */
    readonly syncLaneModels: (targetThreadId?: ThreadId) => Effect.Effect<void>;
    /** Hands open pull requests from a supervised thread to the Bot router's own watch. */
    readonly handoffOpenPullRequestsToBot: (
      input: BotPullRequestHandoffInput,
    ) => Effect.Effect<BotPullRequestHandoffResult>;
    /** Records that the Bot (or one of its lanes) launched a thread and how its completion is handled. */
    readonly recordBotLaunchedThread: (
      input: BotRecordBotLaunchedThreadInput,
    ) => Effect.Effect<void>;
    /** Wakes the Bot router once for a completed Bot-launched thread's milestone. */
    readonly notifyBotLaunchedMilestone: (
      input: BotNotifyBotLaunchedMilestoneInput,
    ) => Effect.Effect<boolean>;
    /** Returns whether the supervision lane recorded a local-only hold for this target thread. */
    readonly isLocalDeliveryDeferred: (targetThreadId: ThreadId) => Effect.Effect<boolean>;
    /** Clears any recorded local-only hold once new user input or thread lifecycle supersedes it. Returns whether a hold existed. */
    readonly clearLocalDeliveryDeferral: (targetThreadId: ThreadId) => Effect.Effect<boolean>;
    /** Returns whether a decision source (run or plan) was already manually dismissed by the user. */
    readonly isDecisionSourceDismissed?: (input: {
      readonly targetThreadId: ThreadId;
      readonly runId?: RunId | undefined;
      readonly planId?: PlanId | undefined;
      readonly dedupeKey?: string | undefined;
    }) => Effect.Effect<boolean>;
    readonly notifyOverviewChanged: () => Effect.Effect<void>;
    readonly pruneStaleInboxEntries: () => Effect.Effect<number>;
    readonly subscribeOverviewRefreshes: Stream.Stream<typeof NonNegativeInt.Type>;
  }
>()("t3/assistant/BotSupervisionLaneService") {}

function isSettledTarget(
  shell: Pick<OrchestrationV2ThreadShell, "settledOverride" | "settledAt">,
): boolean {
  return (
    shell.settledOverride === "settled" ||
    (shell.settledOverride !== "active" && shell.settledAt !== null)
  );
}

const epochMillisOf = (value: unknown): number | null => {
  if (value == null) return null;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  if (DateTime.isDateTime(value)) return DateTime.toEpochMillis(value);
  return null;
};

const latestShellActivityMs = (
  shell: Pick<
    OrchestrationV2ThreadShell,
    | "updatedAt"
    | "latestRunCompletedAt"
    | "latestRunStartedAt"
    | "activityRunStartedAt"
    | "latestUserMessageAt"
  >,
): number | null => {
  let latest: number | null = null;
  for (const candidate of [
    epochMillisOf(shell.updatedAt),
    epochMillisOf(shell.latestRunCompletedAt),
    epochMillisOf(shell.latestRunStartedAt),
    epochMillisOf(shell.activityRunStartedAt),
    epochMillisOf(shell.latestUserMessageAt),
  ]) {
    if (candidate !== null && (latest === null || candidate > latest)) latest = candidate;
  }
  return latest;
};

const isMilestoneReadyStale = (
  entry: { readonly kind: BotRouterInboxItemKind; readonly createdAtMs: number },
  shell:
    | Pick<
        OrchestrationV2ThreadShell,
        | "activeRunId"
        | "activityRunStatus"
        | "updatedAt"
        | "latestRunCompletedAt"
        | "latestRunStartedAt"
        | "activityRunStartedAt"
        | "latestUserMessageAt"
      >
    | undefined,
  nowEpochMs: number,
): boolean => {
  if (entry.kind !== "milestone_ready") return false;
  if (nowEpochMs - entry.createdAtMs < MILESTONE_READY_STALE_AFTER_MS) return false;
  if (shell === undefined) return true;
  if (shell.activeRunId !== null || (shell.activityRunStatus ?? null) !== null) return false;
  const activityMs = latestShellActivityMs(shell) ?? entry.createdAtMs;
  return nowEpochMs - activityMs >= MILESTONE_READY_STALE_AFTER_MS;
};

const isDecisionNeededStale = (
  entry: {
    readonly kind: BotRouterInboxItemKind;
    readonly decision?: BotRouterInboxDecisionPayload | undefined;
  },
  shell:
    | Pick<
        OrchestrationV2ThreadShell,
        | "deletedAt"
        | "archivedAt"
        | "settledOverride"
        | "settledAt"
        | "pendingRuntimeRequest"
        | "hasActionableProposedPlan"
        | "activeRunId"
        | "latestRunId"
      >
    | undefined,
): boolean => {
  if (entry.kind !== "decision_needed") return false;
  if (
    shell === undefined ||
    shell.deletedAt !== null ||
    shell.archivedAt !== null ||
    isSettledTarget(shell)
  ) {
    return true;
  }
  if (shell.pendingRuntimeRequest !== null) return true;
  const decision = entry.decision;
  if (decision?.source === "proposed_plan") {
    if (shell.hasActionableProposedPlan !== true) return true;
    if (shell.activeRunId !== null) return true;
  }
  if (decision?.sourceRunId !== undefined) {
    if (shell.activeRunId !== null && shell.activeRunId !== decision.sourceRunId) return true;
    if (shell.latestRunId !== null && shell.latestRunId !== decision.sourceRunId) return true;
  }
  return false;
};

const isDeferredLocalHoldExpired = (
  hold: { readonly createdAtMs: number } | undefined,
  shell:
    | Pick<
        OrchestrationV2ThreadShell,
        | "activeRunId"
        | "activityRunStatus"
        | "updatedAt"
        | "latestRunCompletedAt"
        | "latestRunStartedAt"
        | "activityRunStartedAt"
        | "latestUserMessageAt"
      >
    | undefined,
  nowEpochMs: number,
): boolean => {
  if (shell === undefined) return true;
  if (shell.activeRunId !== null || (shell.activityRunStatus ?? null) !== null) return false;
  const activityMs = latestShellActivityMs(shell);
  const holdCreatedAtMs = hold?.createdAtMs ?? null;
  const latest =
    activityMs === null
      ? holdCreatedAtMs
      : holdCreatedAtMs === null
        ? activityMs
        : Math.max(activityMs, holdCreatedAtMs);
  return latest !== null && nowEpochMs - latest >= MILESTONE_READY_STALE_AFTER_MS;
};

function sameLaneModelSelection(
  left: ModelSelection | null | undefined,
  right: ModelSelection | null | undefined,
): boolean {
  const normalizedLeft = left ?? null;
  const normalizedRight = right ?? null;
  if (normalizedLeft === null || normalizedRight === null) {
    return normalizedLeft === normalizedRight;
  }
  return modelSelectionsEqual(normalizedLeft, normalizedRight);
}

function detailMatchesTerminalPullRequestRefs(
  detail: string | null,
  terminalRefs: ReadonlyArray<string>,
): boolean {
  if (detail === null || terminalRefs.length === 0) return false;
  const terminalSet = new Set(terminalRefs.map((ref) => ref.trim().toLowerCase()));
  const parts = detail
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);
  return parts.length > 0 && parts.every((part) => terminalSet.has(part));
}

function usesLiveThreadTitle(kind: BotRouterInboxItemKind): boolean {
  return (
    kind !== "issue_create_confirm" &&
    kind !== "delivery_attention" &&
    kind !== "triage_proposal" &&
    kind !== "briefing"
  );
}

function isSupervisedTarget(
  shell: Pick<
    OrchestrationV2ThreadShell,
    | "id"
    | "deletedAt"
    | "archivedAt"
    | "lineage"
    | "delegatedFrom"
    | "workflowRun"
    | "verificationRun"
  >,
  settings: Pick<
    ServerSettings,
    "botThreadId" | "botGlobalSupervision" | "botWatchedThreadIds" | "botExcludedThreadIds"
  >,
): boolean {
  if (settings.botThreadId === null) return false;
  if (shell.id === settings.botThreadId) return false;
  if (isBotLaneThreadId(shell.id)) return false;
  if (shell.deletedAt !== null || shell.archivedAt !== null) return false;
  if (isManagedExecutionThread(shell) || shell.delegatedFrom != null) return false;
  if (shell.lineage.relationshipToParent === "subagent" || shell.lineage.sideChat === true) {
    return false;
  }
  if (settings.botExcludedThreadIds.includes(shell.id)) return false;
  return settings.botGlobalSupervision || settings.botWatchedThreadIds.includes(shell.id);
}

/** A lane thread's events belong to the thread it supervises. */
function targetThreadIdOf(threadId: ThreadId): ThreadId {
  return isBotLaneThreadId(threadId) ? (botLaneTargetThreadId(threadId) ?? threadId) : threadId;
}

function truncate(value: string, max: number): string {
  const normalized = value.trim().replace(/\s+/gu, " ");
  return normalized.length <= max ? normalized : `${normalized.slice(0, max)}…`;
}

function truncateMultiline(value: string, max: number): string {
  const normalized = value
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (normalized.length <= max) return normalized;
  const end =
    max > 0 && normalized.charCodeAt(max - 1) >= 0xd800 && normalized.charCodeAt(max - 1) <= 0xdbff
      ? max - 1
      : max;
  return `${normalized.slice(0, end)}…`;
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const laneStore = yield* BotLaneStateStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const workItems = yield* Effect.serviceOption(WorkItems.WorkItemService);
  const deliveryAutomation = yield* Effect.serviceOption(
    DeliveryAutomation.DeliveryAutomationService,
  );
  const trackerIssues = yield* Effect.serviceOption(TrackerIssues.IssueService);
  const requirementIssues = yield* Effect.serviceOption(RequirementIssues.IssueService);
  const threadIssues = yield* Effect.serviceOption(ThreadIssueService.ThreadIssueService);
  const triage = yield* Effect.serviceOption(BotIssueTriageService);
  const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const projectService = yield* Effect.serviceOption(ProjectService.ProjectService);
  const pullRequestWatches = yield* Effect.serviceOption(
    PullRequestWatchService.PullRequestWatchService,
  );

  // Serializes async lane launch/bind I/O only; pure in-memory inbox/lane mutations execute inside
  // synchronous steps so streamDomainEvents and overview reads never stall behind lane launches.
  const serviceScope = yield* Effect.scope;
  const laneEnsureMutex = yield* Semaphore.make(1);
  const pendingPreStartHoldResume = new Set<ThreadId>();
  const inboxLoadMutex = yield* Semaphore.make(1);
  const inboxPersistMutex = yield* Semaphore.make(1);
  const lanes = new Map<ThreadId, LaneState>();
  const lastEscalatedByKey = new Map<string, string>();
  const laneEscalationsInFlight = new Set<string>();
  const lastNotifiedMilestoneByKey = new Map<string, string>();
  const botLaunchedThreadIds = new Set<ThreadId>();
  const suppressedCompletionWakeThreadIds = new Set<ThreadId>();
  const deferredLocalThreadIds = new Set<ThreadId>();
  const deferredLocalHolds = new Map<ThreadId, PersistedDeferredLocalHold>();
  const dismissedDecisionKeys = new Set<string>();
  const deferralClearEpochByThread = new Map<ThreadId, number>();
  let deferralClearCounter = 0;
  let deferralClearEpochFloor = 0;
  const notifiedLaunchRunIds = new Map<ThreadId, RunId>();
  const milestoneWakeInFlight = new Set<string>();
  const prHandoffInFlight = new Set<string>();
  const inbox: Array<InboxEntry> = [];
  let inboxLoaded = false;
  let inboxPersistDirty = false;
  let inboxPersistRunning = false;
  let inboxMutationSeq = 0;
  let inboxPersistedSeq = 0;
  let totalBypassedEventCount = 0;
  let totalEscalatedEventCount = 0;
  const pendingLaneSyncs = new Map<ThreadId, ThreadId>();
  const laneSyncInFlight = new Set<ThreadId>();
  const overviewRefreshes = yield* PubSub.sliding<typeof NonNegativeInt.Type>(1);
  let overviewRefreshRevision = 0;

  const rememberBoundedSetValue = <A>(set: Set<A>, value: A, max: number) => {
    set.delete(value);
    set.add(value);
    if (set.size > max) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
  };
  const rememberBoundedMapValue = <K, V>(map: Map<K, V>, key: K, value: V, max: number) => {
    map.delete(key);
    map.set(key, value);
    if (map.size > max) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  };
  const deferralClearEpochOf = (threadId: ThreadId): number =>
    deferralClearEpochByThread.get(threadId) ?? deferralClearEpochFloor;
  const markDeferralCleared = (threadId: ThreadId) => {
    const next = ++deferralClearCounter;
    deferralClearEpochByThread.delete(threadId);
    deferralClearEpochByThread.set(threadId, next);
    while (deferralClearEpochByThread.size > MAX_PERSISTED_DEFERRED_LOCAL_THREAD_IDS) {
      const oldest = deferralClearEpochByThread.keys().next().value;
      if (oldest === undefined) break;
      const evicted = deferralClearEpochByThread.get(oldest) ?? 0;
      deferralClearEpochByThread.delete(oldest);
      deferralClearEpochFloor = Math.max(deferralClearEpochFloor, evicted);
    }
  };

  const notifyOverviewChanged = Effect.sync(() => {
    overviewRefreshRevision += 1;
    return NonNegativeInt.make(overviewRefreshRevision);
  }).pipe(
    Effect.flatMap((revision) => PubSub.publish(overviewRefreshes, revision)),
    Effect.asVoid,
  );

  const nowMs = Effect.fnUntraced(function* () {
    return DateTime.toEpochMillis(yield* DateTime.now);
  });

  const randomId = Effect.fnUntraced(function* () {
    return yield* random.uuidV4().pipe(Effect.orElseSucceed(() => "fallback"));
  });

  const nextInboxId = Effect.fnUntraced(function* () {
    return `bot-router-inbox:${yield* randomId()}`;
  });

  const inboxStatePath = Effect.fnUntraced(function* () {
    const scratchRoot = yield* managedFolders.scratchRoot;
    const botWorkspaceDir = resolveBotWorkspaceDir({
      path,
      scratchRoot: Option.getOrNull(scratchRoot),
      baseDir: config.baseDir,
    });
    return path.join(botWorkspaceDir, "router-inbox-state.json");
  });

  const loadInbox: (options?: { readonly skipMigrationPersist?: boolean }) => Effect.Effect<void> =
    Effect.fnUntraced(function* (options?: { readonly skipMigrationPersist?: boolean }) {
      if (inboxLoaded) return;
      let migrated = false;
      yield* inboxLoadMutex.withPermit(
        Effect.gen(function* () {
          if (inboxLoaded) return;
          const filePath = yield* inboxStatePath();
          const contents = yield* fileSystem
            .readFileString(filePath)
            .pipe(Effect.orElseSucceed(() => null));
          const decoded =
            contents === null
              ? emptyInboxState()
              : Option.getOrElse(decodeInboxState(contents), emptyInboxState);
          const seenEntryIds = new Set<string>();
          const entries: Array<InboxEntry> = [
            ...decoded.entries,
            ...(decoded.decisionEntries ?? []),
          ]
            .filter((entry) => {
              if (!isValidPersistedMillis(entry.createdAtMs)) return false;
              if (entry.kind === "approval" || entry.kind === "user_input") return false;
              if (seenEntryIds.has(entry.id)) return false;
              seenEntryIds.add(entry.id);
              return true;
            })
            .map((entry) => ({
              id: entry.id,
              kind: entry.kind,
              dedupeKey: entry.dedupeKey,
              targetThreadId: entry.targetThreadId,
              targetTitle: entry.targetTitle,
              laneThreadId: entry.laneThreadId,
              summary: entry.summary,
              detail: entry.detail,
              requestId: entry.requestId,
              createdAtMs: entry.createdAtMs,
              resolvedAtMs:
                entry.resolvedAtMs === null
                  ? null
                  : isValidPersistedMillis(entry.resolvedAtMs)
                    ? entry.resolvedAtMs
                    : 0,
              updatedSeq: Number.isFinite(entry.updatedSeq) ? entry.updatedSeq : 0,
              ...(entry.decision === undefined ? {} : { decision: entry.decision }),
              ...(entry.issueCreate === undefined ? {} : { issueCreate: entry.issueCreate }),
              ...(entry.watchdog === undefined ? {} : { watchdog: entry.watchdog }),
              ...(entry.laneAttention === undefined ? {} : { laneAttention: entry.laneAttention }),
            }));
          inbox.splice(0, inbox.length, ...entries);
          for (const entry of entries) {
            inboxMutationSeq = Math.max(inboxMutationSeq, entry.updatedSeq);
          }
          for (const milestoneToken of decoded.notifiedMilestoneTokens ?? []) {
            rememberBoundedMapValue(
              lastNotifiedMilestoneByKey,
              milestoneToken.key,
              milestoneToken.token,
              MAX_PERSISTED_MILESTONE_TOKENS,
            );
          }
          for (const threadId of decoded.botLaunchedThreadIds ?? []) {
            rememberBoundedSetValue(
              botLaunchedThreadIds,
              threadId,
              MAX_PERSISTED_BOT_LAUNCHED_THREAD_IDS,
            );
          }
          for (const threadId of decoded.suppressedCompletionWakeThreadIds ?? []) {
            rememberBoundedSetValue(
              suppressedCompletionWakeThreadIds,
              threadId,
              MAX_PERSISTED_SUPPRESSED_COMPLETION_WAKE_THREAD_IDS,
            );
          }
          for (const threadId of decoded.deferredLocalThreadIds ?? []) {
            rememberBoundedSetValue(
              deferredLocalThreadIds,
              threadId,
              MAX_PERSISTED_DEFERRED_LOCAL_THREAD_IDS,
            );
          }
          for (const key of decoded.dismissedDecisionKeys ?? []) {
            if (key.length > 0) {
              rememberBoundedSetValue(
                dismissedDecisionKeys,
                key,
                MAX_PERSISTED_DISMISSED_DECISION_KEYS,
              );
            }
          }
          for (const hold of decoded.deferredLocalHolds ?? []) {
            if (!isValidPersistedMillis(hold.createdAtMs) || !Number.isFinite(hold.updatedSeq))
              continue;
            inboxMutationSeq = Math.max(inboxMutationSeq, hold.updatedSeq);
            rememberBoundedMapValue(
              deferredLocalHolds,
              hold.targetThreadId,
              hold,
              MAX_PERSISTED_DEFERRED_LOCAL_THREAD_IDS,
            );
            rememberBoundedSetValue(
              deferredLocalThreadIds,
              hold.targetThreadId,
              MAX_PERSISTED_DEFERRED_LOCAL_THREAD_IDS,
            );
          }
          // Legacy state mixed defer_local holds into active milestone_ready inbox entries. Split them
          // into dedicated holds on load so deferred threads never pollute pending milestone cards.
          const migratedAtMs = yield* nowMs();
          for (const entry of entries) {
            if (
              entry.kind !== "milestone_ready" ||
              entry.resolvedAtMs !== null ||
              entry.targetThreadId === null ||
              !deferredLocalThreadIds.has(entry.targetThreadId)
            ) {
              continue;
            }
            if (!deferredLocalHolds.has(entry.targetThreadId)) {
              rememberBoundedMapValue(
                deferredLocalHolds,
                entry.targetThreadId,
                {
                  targetThreadId: entry.targetThreadId,
                  targetTitle: entry.targetTitle,
                  summary: entry.summary,
                  detail: entry.detail,
                  createdAtMs: entry.createdAtMs,
                  updatedSeq: entry.updatedSeq,
                },
                MAX_PERSISTED_DEFERRED_LOCAL_THREAD_IDS,
              );
            }
            entry.resolvedAtMs = migratedAtMs;
            migrated = true;
          }
          // Older state may carry only bare deferred thread ids without hold metadata. Backfill a
          // hold so every deferred thread has an accurate mutation sequence for concurrent pruning.
          for (const threadId of deferredLocalThreadIds) {
            if (deferredLocalHolds.has(threadId)) continue;
            const legacyEntry = entries.find((entry) => entry.targetThreadId === threadId);
            rememberBoundedMapValue(
              deferredLocalHolds,
              threadId,
              {
                targetThreadId: threadId,
                targetTitle: legacyEntry?.targetTitle ?? "",
                summary: legacyEntry?.summary ?? "",
                detail: legacyEntry?.detail ?? null,
                createdAtMs: legacyEntry?.createdAtMs ?? migratedAtMs,
                updatedSeq: legacyEntry?.updatedSeq ?? inboxMutationSeq,
              },
              MAX_PERSISTED_DEFERRED_LOCAL_THREAD_IDS,
            );
          }
          // Keep hold eviction order identical to deferredLocalThreadIds after legacy migration.
          const orderedHolds = [...deferredLocalThreadIds].flatMap((threadId) => {
            const hold = deferredLocalHolds.get(threadId);
            return hold === undefined ? [] : ([[threadId, hold]] as const);
          });
          deferredLocalHolds.clear();
          for (const [threadId, hold] of orderedHolds) {
            deferredLocalHolds.set(threadId, hold);
          }
          if (migrated) {
            inboxMutationSeq += 1;
            inboxPersistDirty = true;
          }
          inboxPersistedSeq = migrated ? Math.max(0, inboxMutationSeq - 1) : inboxMutationSeq;
          inboxLoaded = true;
        }),
      );
      if (migrated && options?.skipMigrationPersist !== true) {
        yield* persistInboxNow();
      }
    });

  const toPersistedInboxEntry = (entry: InboxEntry): PersistedInboxEntry => ({
    id: entry.id,
    kind: entry.kind,
    dedupeKey: entry.dedupeKey,
    targetThreadId: entry.targetThreadId,
    targetTitle: entry.targetTitle,
    laneThreadId: entry.laneThreadId,
    summary: entry.summary,
    detail: entry.detail,
    requestId: entry.requestId,
    createdAtMs: entry.createdAtMs,
    resolvedAtMs: entry.resolvedAtMs,
    updatedSeq: entry.updatedSeq,
    ...(entry.decision === undefined ? {} : { decision: entry.decision }),
    ...(entry.issueCreate === undefined ? {} : { issueCreate: entry.issueCreate }),
    ...(entry.watchdog === undefined ? {} : { watchdog: entry.watchdog }),
    ...(entry.laneAttention === undefined ? {} : { laneAttention: entry.laneAttention }),
  });

  const persistInboxLocked = Effect.fnUntraced(function* (overrides?: {
    readonly entries?: ReadonlyArray<PersistedInboxEntry>;
    readonly deferredLocalIds?: ReadonlyArray<ThreadId>;
    readonly deferredLocalHoldEntries?: ReadonlyArray<PersistedDeferredLocalHold>;
    readonly snapshotSeq?: number;
    readonly advancePersistedSeq?: boolean;
  }) {
    const filePath = yield* inboxStatePath();
    const snapshotSeq = overrides?.snapshotSeq ?? inboxMutationSeq;
    const allEntries: Array<PersistedInboxEntry> =
      overrides?.entries !== undefined
        ? [...overrides.entries]
        : inbox
            .filter(
              (entry) =>
                entry.resolvedAtMs === null &&
                entry.kind !== "approval" &&
                entry.kind !== "user_input",
            )
            .map(toPersistedInboxEntry);
    const entries = allEntries.filter((entry) => entry.kind !== "decision_needed");
    const decisionEntries = allEntries.filter((entry) => entry.kind === "decision_needed");
    const notifiedMilestoneTokens = [...lastNotifiedMilestoneByKey]
      .slice(-MAX_PERSISTED_MILESTONE_TOKENS)
      .map(([key, token]) => ({ key, token }));
    const botLaunchedIds = [...botLaunchedThreadIds].slice(-MAX_PERSISTED_BOT_LAUNCHED_THREAD_IDS);
    const suppressedIds = [...suppressedCompletionWakeThreadIds].slice(
      -MAX_PERSISTED_SUPPRESSED_COMPLETION_WAKE_THREAD_IDS,
    );
    const deferredLocalIds =
      overrides?.deferredLocalIds !== undefined
        ? [...overrides.deferredLocalIds]
        : [...deferredLocalThreadIds].slice(-MAX_PERSISTED_DEFERRED_LOCAL_THREAD_IDS);
    const deferredLocalHoldEntries =
      overrides?.deferredLocalHoldEntries !== undefined
        ? [...overrides.deferredLocalHoldEntries]
        : [...deferredLocalHolds.values()].slice(-MAX_PERSISTED_DEFERRED_LOCAL_THREAD_IDS);
    const persistedDismissedDecisionKeys = [...dismissedDecisionKeys].slice(
      -MAX_PERSISTED_DISMISSED_DECISION_KEYS,
    );
    const written = yield* writeFileStringAtomically({
      filePath,
      contents: `${encodeInboxState({
        version: INBOX_STATE_VERSION,
        entries,
        ...(decisionEntries.length === 0 ? {} : { decisionEntries }),
        ...(notifiedMilestoneTokens.length === 0 ? {} : { notifiedMilestoneTokens }),
        ...(botLaunchedIds.length === 0 ? {} : { botLaunchedThreadIds: botLaunchedIds }),
        ...(suppressedIds.length === 0 ? {} : { suppressedCompletionWakeThreadIds: suppressedIds }),
        ...(deferredLocalIds.length === 0 ? {} : { deferredLocalThreadIds: deferredLocalIds }),
        ...(deferredLocalHoldEntries.length === 0
          ? {}
          : { deferredLocalHolds: deferredLocalHoldEntries }),
        ...(persistedDismissedDecisionKeys.length === 0
          ? {}
          : { dismissedDecisionKeys: persistedDismissedDecisionKeys }),
      })}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.as(true),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Bot router inbox state write failed", { filePath, cause }).pipe(
              Effect.as(false),
            ),
      ),
    );
    if (written && overrides?.advancePersistedSeq !== false) {
      inboxPersistedSeq = Math.max(inboxPersistedSeq, snapshotSeq);
    }
    return written;
  });

  const persistInboxNow: () => Effect.Effect<boolean> = Effect.fnUntraced(function* () {
    yield* loadInbox({ skipMigrationPersist: true });
    return yield* inboxPersistMutex.withPermit(persistInboxLocked());
  });

  // Coalesces disk writes off the event path; every mutation marks the snapshot dirty.
  const schedulePersistInbox = Effect.fnUntraced(function* () {
    inboxPersistDirty = true;
    if (inboxPersistRunning) return;
    inboxPersistRunning = true;
    yield* Effect.gen(function* () {
      while (true) {
        if (!inboxPersistDirty) {
          inboxPersistRunning = false;
          if (!inboxPersistDirty) return;
          if (inboxPersistRunning) return;
          inboxPersistRunning = true;
        }
        inboxPersistDirty = false;
        yield* persistInboxNow();
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Bot router inbox background persist failed", { cause }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          inboxPersistRunning = false;
        }),
      ),
      Effect.forkIn(serviceScope, { startImmediately: true }),
    );
  });

  /** Proposal dedupe keys whose external creation is running, so both entry points share one claim. */
  const issueCreateInFlight = new Set<string>();

  const issueDedupeKey = (payload: BotRouterInboxIssueCreatePayload): string =>
    [
      "issue_create",
      payload.projectId,
      payload.tracker,
      payload.scope ?? "",
      payload.host ?? "",
      payload.sourceThreadId ?? "",
      payload.workItemId ?? "",
      payload.title,
    ].join("\0");

  const supervisedLaneThreadId = (
    threadId: ThreadId | null,
    settings: Pick<
      ServerSettings,
      "botThreadId" | "botGlobalSupervision" | "botWatchedThreadIds" | "botExcludedThreadIds"
    > | null,
    byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
  ): ThreadId | null => {
    if (threadId === null || settings === null) return null;
    const shell = byId.get(threadId);
    return shell !== undefined && isSupervisedTarget(shell, settings)
      ? botLaneThreadIdFor(threadId)
      : null;
  };

  const isSupervisedThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null) return false;
    const shell = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    return shell !== null && isSupervisedTarget(shell, settings);
  });

  const failedIssueCreate = (message: string): BotRouterConfirmIssueCreateResult => ({
    ok: false,
    workItemId: null,
    issueUrl: null,
    threadId: null,
    sideChatThreadId: null,
    message,
  });

  const failureMessage = (error: unknown): string =>
    typeof (error as { readonly message?: unknown } | null)?.message === "string"
      ? String((error as { readonly message: string }).message)
      : "Could not create the issue.";

  const attachGithubIssue = Effect.fnUntraced(function* (
    payload: BotRouterInboxIssueCreatePayload,
    issue: BranchIssueRef,
  ) {
    if (Option.isNone(workItems)) return null;
    const service = workItems.value;
    if (payload.workItemId !== undefined) {
      const item = yield* service.get(payload.workItemId);
      if (item.projectId !== payload.projectId)
        return yield* new WorkItemError({
          code: "invalid_request",
          message: "The chosen task belongs to another project.",
        });
      yield* service.mutate({
        type: "link_issue",
        commandId: CommandId.make(`bot-issue-link:${item.id}:${issue.id}:${yield* randomId()}`),
        id: item.id,
        expectedVersion: item.version,
        issue,
      });
      return item.id;
    }
    if (payload.sourceThreadId !== undefined) {
      const thread = yield* threadManagement.getThreadShell(payload.sourceThreadId);
      if (thread !== null && thread.projectId === payload.projectId) {
        const linked = yield* service.associateIssue({
          projectId: payload.projectId,
          threadId: payload.sourceThreadId,
          issue,
          title: payload.title,
        });
        return linked.id;
      }
    }
    const created = (yield* service.mutate({
      type: "create",
      commandId: CommandId.make(`bot-issue-work-item:${yield* randomId()}`),
      projectId: payload.projectId,
      title: payload.title,
      description: payload.body ?? "",
      constraints: [],
      acceptanceCriteria: [],
      priority: "P2",
      sources: [],
    })).item;
    yield* service.mutate({
      type: "link_issue",
      commandId: CommandId.make(`bot-issue-link:${created.id}:${issue.id}:${yield* randomId()}`),
      id: created.id,
      expectedVersion: created.version,
      issue,
    });
    return created.id;
  });

  const runIssueCreateProposal = (
    payload: BotRouterInboxIssueCreatePayload,
  ): Effect.Effect<BotRouterConfirmIssueCreateResult> =>
    Effect.result(
      Effect.gen(function* () {
        const commandId = CommandId.make(`bot-issue-create:${yield* randomId()}`);
        if (payload.tracker === "meituan") {
          if (Option.isNone(requirementIssues) || Option.isNone(deliveryAutomation))
            return failedIssueCreate("Issue creation is unavailable in this environment.");
          const resolved = yield* requirementIssues.value.sources({
            projectIds: [payload.projectId],
          });
          const source = (resolved[0]?.sources ?? []).find(
            (candidate: IssueSource) =>
              candidate.provider === "meituan" &&
              (payload.scope === undefined || candidate.scope === payload.scope) &&
              (payload.host === undefined || candidate.host === payload.host),
          );
          if (source === undefined)
            return failedIssueCreate("Choose a Meituan issue source configured for this project.");
          const created = yield* deliveryAutomation.value.createIssueFromProposal({
            commandId,
            projectId: payload.projectId,
            source,
            title: payload.title,
            body: payload.body,
            sourceThreadId: payload.sourceThreadId,
          });
          return {
            ok: true,
            workItemId: created.item.id,
            issueUrl: created.item.delivery?.issue.url ?? null,
            threadId: null,
            sideChatThreadId: created.threadId,
            message: "Creating the Meituan issue in its assigned side chat.",
          } satisfies BotRouterConfirmIssueCreateResult;
        }

        if (Option.isNone(trackerIssues))
          return failedIssueCreate("Issue creation is unavailable in this environment.");
        const resolved = yield* trackerIssues.value.projectScope(
          payload.projectId,
          payload.scope === undefined ? undefined : { scope: payload.scope },
        );
        if (payload.tracker !== resolved.tracker)
          return failedIssueCreate(`This project is not bound to the ${payload.tracker} tracker.`);
        const created = yield* trackerIssues.value.create({
          projectId: payload.projectId,
          tracker: resolved.tracker,
          host: resolved.host,
          scope: resolved.scope,
          title: payload.title,
          body: payload.body ?? "",
          labels: payload.labels ?? [],
          assignees: payload.assignees ?? [],
        });
        // The external issue already exists, so resolving its card and the best-effort local
        // association must finish even if this fiber is interrupted: otherwise a retry could
        // create a duplicate external issue.
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* resolveIssueCreateCards(payload);
            const parsed = parseBranchIssueUrl(created.url);
            if (parsed !== null) {
              const attached = yield* Effect.result(attachGithubIssue(payload, parsed));
              const warning = attached._tag === "Failure" ? failureMessage(attached.failure) : null;
              return {
                ok: true,
                workItemId: attached._tag === "Success" ? attached.success : null,
                issueUrl: created.url,
                threadId: payload.sourceThreadId ?? null,
                sideChatThreadId: null,
                message:
                  warning === null
                    ? `Created issue ${created.url}.`
                    : `Created issue ${created.url}, but linking it locally failed: ${warning}`,
              } satisfies BotRouterConfirmIssueCreateResult;
            }
            let warning: string | null = null;
            if (payload.sourceThreadId !== undefined && Option.isSome(threadIssues)) {
              const linked = yield* Effect.result(
                threadIssues.value.link({
                  threadId: payload.sourceThreadId,
                  ref: {
                    projectId: payload.projectId,
                    tracker: resolved.tracker,
                    host: resolved.host,
                    scope: resolved.scope,
                    key: created.key,
                  },
                  url: created.url,
                  displayKey: created.displayKey,
                  title: payload.title,
                  source: "agent",
                }),
              );
              if (linked._tag === "Failure") warning = failureMessage(linked.failure);
            }
            return {
              ok: true,
              workItemId: null,
              issueUrl: created.url,
              threadId: payload.sourceThreadId ?? null,
              sideChatThreadId: null,
              message:
                warning === null
                  ? `Created issue ${created.url}.`
                  : `Created issue ${created.url}, but linking it locally failed: ${warning}`,
            } satisfies BotRouterConfirmIssueCreateResult;
          }),
        );
      }),
    ).pipe(
      Effect.map((result) =>
        result._tag === "Success"
          ? result.success
          : failedIssueCreate(failureMessage(result.failure)),
      ),
    );

  const resolveIssueCreateCards = Effect.fnUntraced(function* (
    payload: BotRouterInboxIssueCreatePayload,
  ) {
    const dedupeKey = issueDedupeKey(payload);
    const atMs = yield* nowMs();
    yield* loadInbox();
    // Resolution must complete even when the creating fiber is being interrupted: otherwise a
    // created issue could leave its card pending and invite a duplicate retry.
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const resolved = yield* Effect.sync(() => {
          let changed = false;
          for (const entry of inbox) {
            if (entry.dedupeKey === dedupeKey && entry.resolvedAtMs === null) {
              entry.resolvedAtMs = atMs;
              changed = true;
            }
          }
          return changed;
        });
        if (!resolved) return;
        yield* notifyOverviewChanged;
        yield* persistInboxNow();
      }),
    );
  });

  const releaseIssueCreate = (dedupeKey: string) =>
    Effect.sync(() => {
      issueCreateInFlight.delete(dedupeKey);
    });

  const executeIssueCreateProposal: BotSupervisionLaneService["Service"]["executeIssueCreateProposal"] =
    Effect.fn("BotSupervisionLaneService.executeIssueCreateProposal")(function* (payload) {
      yield* loadInbox();
      const dedupeKey = issueDedupeKey(payload);
      const claimed = yield* Effect.sync(() => {
        if (issueCreateInFlight.has(dedupeKey)) return false;
        issueCreateInFlight.add(dedupeKey);
        return true;
      });
      if (!claimed) return failedIssueCreate("This issue proposal is already being created.");
      const result = yield* runIssueCreateProposal(payload).pipe(
        Effect.tap((value) => (value.ok ? resolveIssueCreateCards(payload) : Effect.void)),
        Effect.ensuring(releaseIssueCreate(dedupeKey)),
      );
      return result;
    });

  const proposeIssueCreate: BotSupervisionLaneService["Service"]["proposeIssueCreate"] = Effect.fn(
    "BotSupervisionLaneService.proposeIssueCreate",
  )(function* (input) {
    const dedupeKey = issueDedupeKey(input);
    let resolvedInput = input;
    if (input.projectTitle === undefined && Option.isSome(projectService)) {
      const project = yield* Effect.suspend(() =>
        projectService.value.getById(input.projectId),
      ).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeedNone,
        ),
        Effect.orElseSucceed(() => Option.none()),
      );
      if (Option.isSome(project)) {
        resolvedInput = { ...input, projectTitle: project.value.title };
      }
    }
    const laneThreadId =
      input.sourceThreadId !== undefined && (yield* isSupervisedThread(input.sourceThreadId))
        ? botLaneThreadIdFor(input.sourceThreadId)
        : null;
    yield* loadInbox();
    const atMs = yield* nowMs();
    const newId = yield* nextInboxId();
    const item = yield* Effect.sync(() => {
      const existing = inbox.find(
        (entry) => entry.dedupeKey === dedupeKey && entry.resolvedAtMs === null,
      );
      inboxMutationSeq += 1;
      if (existing !== undefined) {
        existing.targetTitle = resolvedInput.title;
        existing.summary = `Create ${resolvedInput.tracker} issue: ${resolvedInput.title}`;
        existing.detail =
          resolvedInput.body === undefined ? null : truncate(resolvedInput.body, 280);
        existing.issueCreate = resolvedInput;
        existing.updatedSeq = inboxMutationSeq;
        return toInboxItemOf(existing);
      }
      const entry: InboxEntry = {
        id: newId,
        kind: "issue_create_confirm",
        dedupeKey,
        targetThreadId: resolvedInput.sourceThreadId ?? null,
        targetTitle: resolvedInput.title,
        laneThreadId,
        summary: `Create ${resolvedInput.tracker} issue: ${resolvedInput.title}`,
        detail: resolvedInput.body === undefined ? null : truncate(resolvedInput.body, 280),
        requestId: null,
        createdAtMs: atMs,
        resolvedAtMs: null,
        updatedSeq: inboxMutationSeq,
        issueCreate: resolvedInput,
      };
      inbox.push(entry);
      trimInbox();
      return toInboxItemOf(entry);
    });
    yield* notifyOverviewChanged;
    yield* persistInboxNow();
    return item;
  });

  const reportBriefing: BotSupervisionLaneService["Service"]["reportBriefing"] = Effect.fn(
    "BotSupervisionLaneService.reportBriefing",
  )(function* (input) {
    const title = truncate(input.title, 120);
    const summary = truncateMultiline(input.summary, 600);
    const detail =
      input.detail === undefined || input.detail === null
        ? null
        : truncateMultiline(input.detail, 2000) || null;
    const targetThreadId =
      input.targetThreadId === undefined || input.targetThreadId === null
        ? null
        : targetThreadIdOf(input.targetThreadId);
    const dedupeKey = `briefing\0${targetThreadId === null ? "" : String(targetThreadId)}\0${(input.dedupeKey?.trim() || title).slice(0, 120)}`;
    yield* loadInbox();
    const atMs = yield* nowMs();
    const newId = yield* nextInboxId();
    const item = yield* Effect.sync(() => {
      const existing = inbox.find(
        (entry) => entry.dedupeKey === dedupeKey && entry.resolvedAtMs === null,
      );
      inboxMutationSeq += 1;
      if (existing !== undefined) {
        existing.targetTitle = title;
        existing.summary = summary;
        existing.detail = detail;
        existing.createdAtMs = atMs;
        existing.updatedSeq = inboxMutationSeq;
        return toInboxItemOf(existing);
      }
      const entry: InboxEntry = {
        id: newId,
        kind: "briefing",
        dedupeKey,
        targetThreadId,
        targetTitle: title,
        laneThreadId: null,
        summary,
        detail,
        requestId: null,
        createdAtMs: atMs,
        resolvedAtMs: null,
        updatedSeq: inboxMutationSeq,
      };
      inbox.push(entry);
      trimInbox();
      return toInboxItemOf(entry);
    });
    yield* notifyOverviewChanged;
    yield* persistInboxNow();
    return item;
  });

  const confirmIssueCreate: BotSupervisionLaneService["Service"]["confirmIssueCreate"] = Effect.fn(
    "BotSupervisionLaneService.confirmIssueCreate",
  )(function* (itemId) {
    yield* loadInbox();
    const claimed = yield* Effect.sync(() => {
      const entry = inbox.find((candidate) => candidate.id === itemId);
      if (
        entry === undefined ||
        entry.kind !== "issue_create_confirm" ||
        entry.resolvedAtMs !== null ||
        entry.issueCreate === undefined
      )
        return { tag: "missing" as const };
      if (issueCreateInFlight.has(entry.dedupeKey)) return { tag: "busy" as const };
      issueCreateInFlight.add(entry.dedupeKey);
      return { tag: "claimed" as const, dedupeKey: entry.dedupeKey, payload: entry.issueCreate };
    });
    if (claimed.tag !== "claimed")
      return failedIssueCreate(
        claimed.tag === "busy"
          ? "This issue proposal is already being created."
          : "This issue proposal is no longer pending.",
      );
    const result = yield* runIssueCreateProposal(claimed.payload).pipe(
      Effect.tap((value) => (value.ok ? resolveIssueCreateCards(claimed.payload) : Effect.void)),
      Effect.ensuring(releaseIssueCreate(claimed.dedupeKey)),
    );
    return result;
  });

  const stateFor = (targetThreadId: ThreadId, targetTitle: string): LaneState => {
    inboxMutationSeq += 1;
    const existing = lanes.get(targetThreadId);
    if (existing !== undefined) {
      existing.targetTitle = targetTitle;
      existing.updatedSeq = inboxMutationSeq;
      return existing;
    }
    const created: LaneState = {
      targetThreadId,
      laneThreadId: botLaneThreadIdFor(targetThreadId),
      targetTitle,
      bypassedEventCount: 0,
      escalatedEventCount: 0,
      lastEventAtMs: null,
      lastEventSummary: null,
      lanePath: null,
      updatedSeq: inboxMutationSeq,
    };
    lanes.set(targetThreadId, created);
    return created;
  };

  const laneWorkspace = Effect.fnUntraced(function* (botShell: OrchestrationV2ThreadShell) {
    if (botShell.worktreePath !== null) {
      return {
        projectId: botShell.projectId,
        workspaceDir: botShell.worktreePath,
        strategy: {
          type: "existing_worktree",
          worktreePath: botShell.worktreePath,
        } satisfies ThreadLaunchService.ThreadLaunchWorkspaceStrategy,
      };
    }
    const scratchRoot = yield* managedFolders.scratchRoot;
    const workspaceDir = resolveBotWorkspaceDir({
      path,
      scratchRoot: Option.getOrNull(scratchRoot),
      baseDir: config.baseDir,
    });
    return {
      projectId: botShell.projectId,
      workspaceDir,
      strategy: { type: "root" } satisfies ThreadLaunchService.ThreadLaunchWorkspaceStrategy,
    };
  });

  const dispatchThreadCommand = Effect.fnUntraced(function* (
    threadId: ThreadId,
    prefix: string,
    build: (commandId: CommandId) => OrchestrationV2ServerCommand,
    id?: string,
  ) {
    const suffix = id ?? (yield* randomId());
    return yield* threadManagement.dispatch(build(CommandId.make(`${prefix}:${suffix}`))).pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Bot supervision lane command failed", {
              threadId,
              prefix,
              cause,
            }).pipe(Effect.as(false)),
      ),
    );
  });

  const laneIntro = (input: {
    readonly targetThreadId: ThreadId;
    readonly targetTitle: string;
    readonly anchor: string | null;
    readonly autoRemediate: boolean;
    readonly replyLanguage: BotReplyLanguage;
  }): string =>
    [
      "You are the dedicated supervision lane for exactly one thread.",
      "",
      `- Supervised thread: ${String(input.targetThreadId)} ("${input.targetTitle}")`,
      "- Scope: only diagnose, repair, and report on this thread and its linked pull requests. Never supervise or message any other thread from this lane.",
      "- You own this single thread's completion gate checks, failure remediation, and watched-PR follow-up.",
      "- Stay silent during intermediate work: do not report progress or routine outcomes to the main Router.",
      '- Report to the main Router only through `t3_bot_lane_escalate` when the delivery gates are verified (`kind: "milestone_ready"`), when the coding thread is paused waiting for a user decision on a plan/design/scope choice (`kind: "awaiting_decision"`, which pauses delivery and surfaces a decision card without waking the Router), when the user explicitly asked to keep changes local without pushing (`kind: "defer_local"`, a silent local hold), or when a blocker needs human intervention (`kind: "blocker"`). Never message the main Router directly with `t3_thread_send`.',
      `- ${formatBotReplyLanguageDirective(input.replyLanguage)}`,
      input.autoRemediate
        ? '- Remediation is enabled: verify delivery gates with `t3_thread_read` and relevant repository conventions/memories (`t3_bot_memory`, `action: "search"`), checking review, UI/mobile acceptance when applicable, required checks/tests, commit, push, PR creation, and `watch_pull_request` coverage; diagnose PRs with `pull_request_read`, and drive the coding thread with `t3_thread_send` (or launch a worktree fix thread on its branch) to finish missing gates or fix issues. Never edit application code directly in this coordination workspace, never auto-merge pull requests, and never force-push without explicit user authorization.'
        : "- Remediation is disabled: verify and summarize outcomes only. Wait for the user's confirmation before changing code, pushing, or driving any remediation.",
      "- Read the lane state below before repeating any action with side effects.",
      "",
      input.anchor ?? "<lane_state_anchor>\n(no lane state was available)\n</lane_state_anchor>",
    ].join("\n");

  const laneEventText = (input: {
    readonly targetThreadId: ThreadId;
    readonly targetTitle: string;
    readonly summary: string;
    readonly outcome: "failed" | "updated" | "completed";
    readonly text: string;
    readonly autoRemediate: boolean;
    readonly replyLanguage: BotReplyLanguage;
  }): string =>
    [
      "[Supervision Lane] Event for your assigned thread only:",
      `- Thread: ${String(input.targetThreadId)} ("${input.targetTitle}")`,
      `- Outcome: ${input.outcome}`,
      `- Summary: ${input.summary}`,
      "",
      input.text,
      "",
      input.autoRemediate
        ? "Verify this one thread's delivery gates (consulting `t3_bot_memory` / repo rules as needed) and drive remediation or follow-up as the outcome requires. Stay silent on intermediate progress; use `t3_bot_lane_escalate` once only for a verified `milestone_ready`, `awaiting_decision` when the thread is paused waiting on user plan/design/scope confirmation, `defer_local` when the user explicitly asked to stay local without pushing, or a `blocker` needing human intervention. Do not supervise any other thread."
        : "Verify this one thread's outcome and summarize it only. Wait for the user's confirmation before any remediation; use `t3_bot_lane_escalate` once only for a verified `milestone_ready`, `awaiting_decision` when waiting on user plan/design/scope confirmation, `defer_local` when requested to stay local, or a `blocker` needing user confirmation. Do not supervise any other thread.",
      formatBotReplyLanguageDirective(input.replyLanguage),
    ].join("\n");

  const dispatchText = (input: {
    readonly targetThreadId: ThreadId;
    readonly targetTitle: string;
    readonly summary: string;
    readonly outcome: "failed" | "updated" | "completed";
    readonly text: string;
    readonly anchor: string | null;
    readonly autoRemediate: boolean;
    readonly replyLanguage: BotReplyLanguage;
  }): string =>
    input.anchor === null
      ? laneEventText(input)
      : [input.anchor, "", laneEventText(input)].join("\n");

  // Coalesces per-target lane file writes so router escalations never block MilestoneHub.
  const scheduleLaneSync = Effect.fnUntraced(function* (
    targetThreadId: ThreadId,
    laneThreadId: ThreadId,
  ) {
    pendingLaneSyncs.set(targetThreadId, laneThreadId);
    if (laneSyncInFlight.has(targetThreadId)) return;
    laneSyncInFlight.add(targetThreadId);
    yield* Effect.gen(function* () {
      while (true) {
        const nextLaneThreadId = pendingLaneSyncs.get(targetThreadId);
        if (nextLaneThreadId === undefined) {
          laneSyncInFlight.delete(targetThreadId);
          if (!pendingLaneSyncs.has(targetThreadId)) return;
          if (laneSyncInFlight.has(targetThreadId)) return;
          laneSyncInFlight.add(targetThreadId);
          continue;
        }
        pendingLaneSyncs.delete(targetThreadId);
        yield* laneStore
          .syncLane({
            threadId: targetThreadId,
            laneThreadId: nextLaneThreadId,
            flushReason: "router_escalation",
          })
          .pipe(Effect.ignore);
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Bot supervision lane background sync failed", {
              targetThreadId,
              cause,
            }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          laneSyncInFlight.delete(targetThreadId);
        }),
      ),
      Effect.forkIn(serviceScope, { startImmediately: true }),
    );
  });

  const readLaneShell = Effect.fnUntraced(function* (threadId: ThreadId) {
    return yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.mapError((cause) => new BotLaneEnsureError({ reason: "launch_failed", cause })));
  });

  const assertLaneEligible = Effect.fnUntraced(function* (input: {
    readonly targetThreadId: ThreadId;
    readonly requiresAutoRemediate?: boolean | undefined;
    readonly requiresGlobalSupervision?: boolean | undefined;
    readonly isStillValid?: ((freshTarget: OrchestrationV2ThreadShell) => boolean) | undefined;
    readonly verifyBeforeSend?: (() => Effect.Effect<boolean>) | undefined;
  }) {
    if (input.verifyBeforeSend !== undefined) {
      const stillValid = yield* input.verifyBeforeSend();
      if (!stillValid) {
        return yield* new BotLaneEnsureError({ reason: "unavailable" });
      }
    }
    const freshTarget = yield* readLaneShell(input.targetThreadId);
    if (freshTarget === null || freshTarget.deletedAt !== null) {
      return yield* new BotLaneEnsureError({ reason: "not_found" });
    }
    if (freshTarget.archivedAt !== null || isSettledThreadShell(freshTarget)) {
      return yield* new BotLaneEnsureError({ reason: "unavailable" });
    }
    const latestSettings = yield* serverSettings.getSettings.pipe(
      Effect.mapError((cause) => new BotLaneEnsureError({ reason: "launch_failed", cause })),
    );
    if (!latestSettings.botEnabled || latestSettings.botThreadId === null) {
      return yield* new BotLaneEnsureError({ reason: "disabled" });
    }
    if (!isSupervisedTarget(freshTarget, latestSettings)) {
      return yield* new BotLaneEnsureError({ reason: "not_supervised" });
    }
    if (input.requiresAutoRemediate === true && !latestSettings.botAutoRemediate) {
      return yield* new BotLaneEnsureError({ reason: "disabled" });
    }
    if (input.requiresGlobalSupervision === true && !latestSettings.botGlobalSupervision) {
      return yield* new BotLaneEnsureError({ reason: "disabled" });
    }
    if (input.isStillValid !== undefined && !input.isStillValid(freshTarget)) {
      return yield* new BotLaneEnsureError({ reason: "unavailable" });
    }
    return { freshTarget, latestSettings };
  });

  const resumeHeldLaneQueue = Effect.fnUntraced(function* (laneThreadId: ThreadId, id?: string) {
    return yield* dispatchThreadCommand(
      laneThreadId,
      "bot-lane-queue-resume",
      (commandId) => ({
        type: "queue.resume",
        commandId,
        threadId: laneThreadId,
      }),
      id,
    );
  });

  const alignExistingLaneModel = Effect.fnUntraced(function* (input: {
    readonly laneShell: OrchestrationV2ThreadShell;
    readonly botShell: OrchestrationV2ThreadShell;
    readonly settings: ServerSettings;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly projectId: ProjectId;
    readonly now: number;
    readonly assertBeforeWrite?:
      | (() => Effect.Effect<{ readonly latestSettings: ServerSettings }, BotLaneEnsureError>)
      | undefined;
  }) {
    const { laneShell, botShell, settings, providers, projectId, now } = input;
    const healthySelection: ModelSelection | null = resolveBotModelSelection({
      settings,
      providers,
      projectId,
      now,
      preferredSelection: settings.botLaneModelSelection ?? botShell.modelSelection,
    });
    if (healthySelection === null) return { ok: false, shouldResumeHeldQueue: false };
    if (laneShell.activeRunId !== null || (laneShell.activityRunStatus ?? null) !== null) {
      return { ok: true, shouldResumeHeldQueue: false };
    }
    const needsModelSwitch = !modelSelectionsEqual(laneShell.modelSelection, healthySelection);
    let modelSwitched = false;
    if (needsModelSwitch) {
      const modelCommandId = yield* randomId();
      if (input.assertBeforeWrite !== undefined) {
        yield* input.assertBeforeWrite();
      }
      modelSwitched = yield* dispatchThreadCommand(
        laneShell.id,
        "bot-lane-model",
        (commandId) => ({
          type: modelSelectionCommandType(
            laneShell.providerInstanceId as ProviderInstanceId,
            healthySelection,
          ),
          commandId,
          threadId: laneShell.id,
          modelSelection: healthySelection,
        }),
        modelCommandId,
      );
      if (!modelSwitched) return { ok: false, shouldResumeHeldQueue: false };
    }
    const runRecords =
      typeof projections.getThreadRecords === "function"
        ? yield* projections
            .getThreadRecords(laneShell.id, ["runs"], {
              runStatuses: ["queued"],
              includeLatestExecutedRun: true,
            })
            .pipe(Effect.orElseSucceed(() => null))
        : null;
    const hasHeldQueuedRun =
      runRecords !== null &&
      runRecords.runs.some((run) => run.status === "queued" && run.queueHeld === true);
    const latestExecuted = runRecords === null ? null : latestExecutedRun(runRecords.runs);
    const targetRuntimeMode = resolveRuntimeModeForProvider(
      laneShell.runtimeMode,
      providers,
      healthySelection,
    );
    if (
      modelSwitched &&
      runRecords === null &&
      laneShell.latestRunId === null &&
      laneShell.providerInstanceId !== healthySelection.instanceId
    ) {
      pendingPreStartHoldResume.add(laneShell.id);
    }
    if (targetRuntimeMode !== laneShell.runtimeMode) {
      const runtimeModeCommandId = yield* randomId();
      if (input.assertBeforeWrite !== undefined) {
        yield* input.assertBeforeWrite();
      }
      const runtimeModeSwitched = yield* dispatchThreadCommand(
        laneShell.id,
        "bot-lane-runtime-mode",
        (commandId) => ({
          type: "thread.runtime-mode.set",
          commandId,
          threadId: laneShell.id,
          runtimeMode: targetRuntimeMode,
        }),
        runtimeModeCommandId,
      );
      if (!runtimeModeSwitched) {
        if (
          modelSwitched &&
          hasHeldQueuedRun &&
          latestExecuted === null &&
          laneShell.providerInstanceId !== healthySelection.instanceId
        ) {
          pendingPreStartHoldResume.add(laneShell.id);
        }
        return { ok: false, shouldResumeHeldQueue: false };
      }
    }
    if (runRecords === null) {
      return { ok: true, shouldResumeHeldQueue: false };
    }
    if (!hasHeldQueuedRun || latestExecuted !== null) {
      pendingPreStartHoldResume.delete(laneShell.id);
    }
    if (!hasHeldQueuedRun) {
      return { ok: true, shouldResumeHeldQueue: false };
    }
    const canResumeFailureHold =
      latestExecuted?.status === "failed" &&
      (modelSwitched || latestExecuted.providerInstanceId !== healthySelection.instanceId);
    const canResumePreStartProviderHold =
      latestExecuted === null &&
      (pendingPreStartHoldResume.has(laneShell.id) ||
        (modelSwitched && laneShell.providerInstanceId !== healthySelection.instanceId));
    if (canResumePreStartProviderHold) {
      pendingPreStartHoldResume.add(laneShell.id);
    }
    return {
      ok: true,
      shouldResumeHeldQueue: canResumeFailureHold || canResumePreStartProviderHold,
    };
  });

  const ensureLaneInternal = Effect.fn("BotSupervisionLaneService.ensureLaneInternal")(function* (
    input: BotLaneEnsureInput & {
      readonly sendPromptIfExisting?: boolean | undefined;
      readonly autoRemediate?: boolean | undefined;
      readonly requiresAutoRemediate?: boolean | undefined;
      readonly requiresGlobalSupervision?: boolean | undefined;
      readonly isStillValid?: ((freshTarget: OrchestrationV2ThreadShell) => boolean) | undefined;
      readonly verifyBeforeSend?: (() => Effect.Effect<boolean>) | undefined;
      readonly buildPrompt?:
        | ((autoRemediate: boolean, targetTitle: string, replyLanguage: BotReplyLanguage) => string)
        | undefined;
    },
  ) {
    return yield* laneEnsureMutex.withPermit(
      Effect.gen(function* () {
        const initialEligible = yield* assertLaneEligible({
          targetThreadId: input.targetThreadId,
          requiresAutoRemediate: input.requiresAutoRemediate,
          requiresGlobalSupervision: input.requiresGlobalSupervision,
          isStillValid: input.isStillValid,
          ...(input.verifyBeforeSend === undefined
            ? {}
            : { verifyBeforeSend: input.verifyBeforeSend }),
        });
        const targetShell = initialEligible.freshTarget;
        const botThreadId = initialEligible.latestSettings.botThreadId;
        if (botThreadId === null) {
          return yield* new BotLaneEnsureError({ reason: "disabled" });
        }
        const botShell = yield* readLaneShell(botThreadId);
        if (botShell === null || botShell.deletedAt !== null || botShell.archivedAt !== null) {
          return yield* new BotLaneEnsureError({ reason: "unavailable" });
        }

        const state = stateFor(input.targetThreadId, targetShell.title);
        const laneThreadId = state.laneThreadId;
        const laneShell = yield* readLaneShell(laneThreadId);
        const exists = laneShell !== null && laneShell.deletedAt === null;
        const workspace = yield* laneWorkspace(botShell).pipe(
          Effect.mapError((cause) => new BotLaneEnsureError({ reason: "launch_failed", cause })),
        );
        yield* fileSystem
          .makeDirectory(workspace.workspaceDir, { recursive: true })
          .pipe(
            Effect.mapError((cause) => new BotLaneEnsureError({ reason: "launch_failed", cause })),
          );

        const lanePath = yield* laneStore
          .lanePathFor(input.targetThreadId)
          .pipe(
            Effect.mapError((cause) => new BotLaneEnsureError({ reason: "launch_failed", cause })),
          );
        inboxMutationSeq += 1;
        state.lanePath = lanePath;
        state.updatedSeq = inboxMutationSeq;
        lanes.set(input.targetThreadId, state);
        yield* laneStore.syncLane({
          threadId: input.targetThreadId,
          shell: targetShell,
          laneThreadId,
          flushReason: "lane_bind",
        });

        const providers = yield* providerRegistry.getProviders.pipe(
          Effect.mapError((cause) => new BotLaneEnsureError({ reason: "launch_failed", cause })),
        );

        if (!exists) {
          const now = yield* nowMs();
          const launchId = yield* randomId();
          const anchor = yield* laneStore
            .buildRecoveryAnchor(input.targetThreadId)
            .pipe(Effect.orElseSucceed(() => null));

          const finalEligible = yield* assertLaneEligible({
            targetThreadId: input.targetThreadId,
            requiresAutoRemediate: input.requiresAutoRemediate,
            requiresGlobalSupervision: input.requiresGlobalSupervision,
            isStillValid: input.isStillValid,
            ...(input.verifyBeforeSend === undefined
              ? {}
              : { verifyBeforeSend: input.verifyBeforeSend }),
          });
          const freshTarget = finalEligible.freshTarget;
          const finalSettings = finalEligible.latestSettings;
          const finalAutoRemediate =
            finalSettings.botAutoRemediate && (input.autoRemediate ?? true);
          const prompt =
            input.buildPrompt === undefined
              ? input.prompt
              : input.buildPrompt(
                  finalAutoRemediate,
                  freshTarget.title,
                  finalSettings.botReplyLanguage,
                );
          const modelSelection = resolveBotModelSelection({
            settings: finalSettings,
            providers,
            projectId: workspace.projectId,
            now,
            preferredSelection: finalSettings.botLaneModelSelection ?? botShell.modelSelection,
          });
          if (modelSelection === null) {
            return yield* new BotLaneEnsureError({ reason: "unavailable" });
          }
          const { settings: projectSettings } = resolveProjectSettings(
            finalSettings,
            workspace.projectId,
          );
          const runtimeMode = resolveRuntimeModeForProvider(
            projectSettings.defaultRuntimeMode,
            providers,
            modelSelection,
          );
          // A prompt never replaces the charter: the lane must keep its binding, scope, and
          // recovery anchor before the first instruction it receives.
          const intro = laneIntro({
            targetThreadId: input.targetThreadId,
            targetTitle: freshTarget.title,
            anchor,
            autoRemediate: finalAutoRemediate,
            replyLanguage: finalSettings.botReplyLanguage,
          });
          const text =
            prompt === undefined ? intro : [intro, "", "## Instruction", "", prompt].join("\n");
          yield* threadLaunch
            .launch({
              commandId: CommandId.make(`bot-lane-launch:${launchId}`),
              threadId: laneThreadId,
              projectId: workspace.projectId,
              title: `Lane: ${freshTarget.title}`.slice(0, 200),
              titleRenamed: true,
              modelSelection,
              runtimeMode,
              interactionMode: "default",
              workspaceStrategy: workspace.strategy,
              initialMessage: {
                messageId: MessageId.make(`bot-lane-init:${launchId}`),
                text,
                attachments: [],
              },
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(
              Effect.mapError(
                (cause) => new BotLaneEnsureError({ reason: "launch_failed", cause }),
              ),
            );
          pendingPreStartHoldResume.delete(laneThreadId);
          yield* dispatchThreadCommand(laneThreadId, "bot-lane-auto-settle", (commandId) => ({
            type: "thread.auto-settle.set",
            commandId,
            threadId: laneThreadId,
            enabled: false,
          }));
          return {
            projectId: workspace.projectId,
            targetThreadId: input.targetThreadId,
            laneThreadId,
            created: true,
            lanePath,
            alignedModelSelection: finalSettings.botLaneModelSelection,
          } satisfies BotLaneEnsureResult & {
            readonly alignedModelSelection: ModelSelection | null;
          };
        }

        const assertCurrentEligible = () =>
          assertLaneEligible({
            targetThreadId: input.targetThreadId,
            requiresAutoRemediate: input.requiresAutoRemediate,
            requiresGlobalSupervision: input.requiresGlobalSupervision,
            isStillValid: input.isStillValid,
            ...(input.verifyBeforeSend === undefined
              ? {}
              : { verifyBeforeSend: input.verifyBeforeSend }),
          });
        if (laneShell.archivedAt !== null) {
          const unarchiveId = yield* randomId();
          yield* assertCurrentEligible();
          yield* dispatchThreadCommand(
            laneThreadId,
            "bot-lane-unarchive",
            (commandId) => ({
              type: "thread.unarchive",
              commandId,
              threadId: laneThreadId,
            }),
            unarchiveId,
          );
        }
        if (laneShell.settledOverride === "settled") {
          const unsettleId = yield* randomId();
          yield* assertCurrentEligible();
          yield* dispatchThreadCommand(
            laneThreadId,
            "bot-lane-unsettle",
            (commandId) => ({
              type: "thread.unsettle",
              commandId,
              threadId: laneThreadId,
              reason: "user",
            }),
            unsettleId,
          );
        }
        const titleId = yield* randomId();
        const eligibleForTitle = yield* assertCurrentEligible();
        const expectedTitle = `Lane: ${eligibleForTitle.freshTarget.title}`.slice(0, 200);
        if (laneShell.title !== expectedTitle) {
          yield* dispatchThreadCommand(
            laneThreadId,
            "bot-lane-title",
            (commandId) => ({
              type: "thread.metadata.update",
              commandId,
              threadId: laneThreadId,
              title: expectedTitle,
            }),
            titleId,
          );
        }

        const now = yield* nowMs();
        const eligibleForFirstAlign = yield* assertCurrentEligible();
        const firstAlign = yield* alignExistingLaneModel({
          laneShell,
          botShell,
          settings: eligibleForFirstAlign.latestSettings,
          providers,
          projectId: workspace.projectId,
          now,
          assertBeforeWrite: assertCurrentEligible,
        });
        if (!firstAlign.ok) {
          return yield* new BotLaneEnsureError({ reason: "unavailable" });
        }
        let shouldResumeHeldQueue = firstAlign.shouldResumeHeldQueue;
        let alignedModelSelection = eligibleForFirstAlign.latestSettings.botLaneModelSelection;
        const afterAlignSettings = (yield* assertCurrentEligible()).latestSettings;
        if (
          !sameLaneModelSelection(afterAlignSettings.botLaneModelSelection, alignedModelSelection)
        ) {
          const refreshedLaneShell = (yield* readLaneShell(laneThreadId)) ?? laneShell;
          const eligibleForRealign = yield* assertCurrentEligible();
          const realign = yield* alignExistingLaneModel({
            laneShell: refreshedLaneShell,
            botShell,
            settings: eligibleForRealign.latestSettings,
            providers,
            projectId: workspace.projectId,
            now,
            assertBeforeWrite: assertCurrentEligible,
          });
          if (!realign.ok) {
            return yield* new BotLaneEnsureError({ reason: "unavailable" });
          }
          shouldResumeHeldQueue = shouldResumeHeldQueue || realign.shouldResumeHeldQueue;
          alignedModelSelection = eligibleForRealign.latestSettings.botLaneModelSelection;
        }

        const resumeId = yield* randomId();
        if (shouldResumeHeldQueue) {
          const eligibleForResume = yield* assertCurrentEligible();
          if (
            !sameLaneModelSelection(
              eligibleForResume.latestSettings.botLaneModelSelection,
              alignedModelSelection,
            )
          ) {
            return yield* new BotLaneEnsureError({ reason: "unavailable" });
          }
          const resumed = yield* resumeHeldLaneQueue(laneThreadId, resumeId);
          if (resumed) {
            pendingPreStartHoldResume.delete(laneThreadId);
          }
        }
        const sendId = yield* randomId();
        const finalEligible = yield* assertCurrentEligible();
        const finalSettings = finalEligible.latestSettings;
        if (!sameLaneModelSelection(finalSettings.botLaneModelSelection, alignedModelSelection)) {
          return yield* new BotLaneEnsureError({ reason: "unavailable" });
        }
        const freshTarget = finalEligible.freshTarget;
        const finalAutoRemediate = finalSettings.botAutoRemediate && (input.autoRemediate ?? true);
        const prompt =
          input.buildPrompt === undefined
            ? input.prompt
            : input.buildPrompt(
                finalAutoRemediate,
                freshTarget.title,
                finalSettings.botReplyLanguage,
              );

        if (prompt !== undefined && input.sendPromptIfExisting !== false) {
          yield* threadManagement
            .sendToThread({
              projectId: workspace.projectId,
              threadId: laneThreadId,
              commandId: CommandId.make(`bot-lane-send:${sendId}`),
              messageId: MessageId.make(`bot-lane-msg:${sendId}`),
              text: prompt,
              attachments: [],
              mode: "queue",
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(
              Effect.mapError(
                (cause) => new BotLaneEnsureError({ reason: "launch_failed", cause }),
              ),
            );
        }

        return {
          projectId: workspace.projectId,
          targetThreadId: input.targetThreadId,
          laneThreadId,
          created: false,
          lanePath,
          alignedModelSelection,
        } satisfies BotLaneEnsureResult & {
          readonly alignedModelSelection: ModelSelection | null;
        };
      }),
    );
  });

  const canResumeAlignedLaneQueue = Effect.fnUntraced(function* (
    targetThreadId: ThreadId,
    alignedSelection: ModelSelection | null,
  ) {
    const latestTargetShell = yield* projections
      .getThreadShell(targetThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (
      latestTargetShell === null ||
      latestTargetShell.deletedAt !== null ||
      latestTargetShell.archivedAt !== null ||
      isSettledTarget(latestTargetShell)
    ) {
      return false;
    }
    const latestSettings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (
      latestSettings === null ||
      !latestSettings.botEnabled ||
      latestSettings.botThreadId === null ||
      !sameLaneModelSelection(latestSettings.botLaneModelSelection, alignedSelection)
    ) {
      return false;
    }
    return isSupervisedTarget(latestTargetShell, latestSettings);
  });

  const ensureLane: BotSupervisionLaneService["Service"]["ensureLane"] = Effect.fn(
    "BotSupervisionLaneService.ensureLane",
  )(function* (input) {
    const { alignedModelSelection: _alignedModelSelection, ...result } = yield* ensureLaneInternal({
      ...input,
      sendPromptIfExisting: true,
    });
    return result;
  });

  const syncLaneModels: BotSupervisionLaneService["Service"]["syncLaneModels"] = Effect.fn(
    "BotSupervisionLaneService.syncLaneModels",
  )(function* (targetThreadId) {
    yield* laneEnsureMutex.withPermit(
      Effect.gen(function* () {
        const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
        if (!settings?.botEnabled || settings.botThreadId === null) return;
        const botShell = yield* projections
          .getThreadShell(settings.botThreadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (botShell === null || botShell.deletedAt !== null || botShell.archivedAt !== null) {
          return;
        }
        const providers = yield* providerRegistry.getProviders.pipe(
          Effect.orElseSucceed(() => null),
        );
        if (providers === null) return;
        const now = yield* nowMs();
        if (targetThreadId !== undefined) {
          const targetShell = yield* projections
            .getThreadShell(targetThreadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (
            targetShell === null ||
            !isSupervisedTarget(targetShell, settings) ||
            isSettledTarget(targetShell)
          ) {
            return;
          }
          const laneShell = yield* projections
            .getThreadShell(botLaneThreadIdFor(targetThreadId))
            .pipe(Effect.orElseSucceed(() => null));
          if (
            laneShell === null ||
            laneShell.deletedAt !== null ||
            laneShell.archivedAt !== null ||
            isSettledTarget(laneShell)
          ) {
            return;
          }
          const aligned = yield* alignExistingLaneModel({
            laneShell,
            botShell,
            settings,
            providers,
            projectId: botShell.projectId,
            now,
          }).pipe(Effect.orElseSucceed(() => ({ ok: false, shouldResumeHeldQueue: false })));
          if (aligned.ok && aligned.shouldResumeHeldQueue) {
            if (yield* canResumeAlignedLaneQueue(targetThreadId, settings.botLaneModelSelection)) {
              const resumed = yield* resumeHeldLaneQueue(laneShell.id);
              if (resumed) {
                pendingPreStartHoldResume.delete(laneShell.id);
              }
            }
          }
          return;
        }
        const snapshot = yield* projections
          .getShellSnapshot({ location: "active" })
          .pipe(Effect.orElseSucceed(() => null));
        if (snapshot === null) return;
        const byId = new Map(snapshot.threads.map((shell) => [shell.id, shell]));
        for (const shell of snapshot.threads) {
          if (
            !isBotLaneThreadId(shell.id) ||
            shell.deletedAt !== null ||
            shell.archivedAt !== null ||
            isSettledTarget(shell)
          ) {
            continue;
          }
          const targetId = botLaneTargetThreadId(shell.id);
          if (targetId === null) continue;
          const targetShell = byId.get(targetId);
          if (
            targetShell === undefined ||
            !isSupervisedTarget(targetShell, settings) ||
            isSettledTarget(targetShell)
          ) {
            continue;
          }
          const aligned = yield* alignExistingLaneModel({
            laneShell: shell,
            botShell,
            settings,
            providers,
            projectId: botShell.projectId,
            now,
          }).pipe(Effect.orElseSucceed(() => ({ ok: false, shouldResumeHeldQueue: false })));
          if (aligned.ok && aligned.shouldResumeHeldQueue) {
            if (yield* canResumeAlignedLaneQueue(targetId, settings.botLaneModelSelection)) {
              const resumed = yield* resumeHeldLaneQueue(shell.id);
              if (resumed) {
                pendingPreStartHoldResume.delete(shell.id);
              }
            }
          }
        }
      }),
    );
  });

  const bumpBypassed = Effect.fnUntraced(function* (input: {
    readonly targetThreadId: ThreadId;
    readonly targetTitle: string;
    readonly summary: string;
  }) {
    const atMs = yield* nowMs();
    yield* Effect.sync(() => {
      const state = stateFor(input.targetThreadId, input.targetTitle);
      state.bypassedEventCount += 1;
      state.lastEventAtMs = atMs;
      state.lastEventSummary = truncate(input.summary, 280);
      totalBypassedEventCount += 1;
    });
  });

  const dispatchToLane: BotSupervisionLaneService["Service"]["dispatchToLane"] = Effect.fn(
    "BotSupervisionLaneService.dispatchToLane",
  )(function* (input) {
    const targetThreadId = targetThreadIdOf(input.targetThreadId);
    const shell = yield* projections
      .getThreadShell(targetThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell === null || shell.deletedAt !== null) return false;

    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null) return false;

    const resolvedEventText = (autoRemediate: boolean, targetTitle?: string): string =>
      input.formatEventText === undefined
        ? input.text
        : input.formatEventText(autoRemediate, targetTitle);
    const resolvedSummary = (targetTitle: string): string =>
      input.formatSummary === undefined ? input.summary : input.formatSummary(targetTitle);

    // A launch delivers the event as its single initial message; an existing lane gets a queued
    // follow-up instead. This keeps lazy creation to exactly one LLM run.
    let promptedTargetTitle: string | undefined;
    const ensured = yield* ensureLaneInternal({
      targetThreadId,
      buildPrompt: (autoRemediate, targetTitle, replyLanguage) => {
        promptedTargetTitle = targetTitle;
        return laneEventText({
          targetThreadId,
          targetTitle,
          summary: resolvedSummary(targetTitle),
          outcome: input.outcome,
          text: resolvedEventText(autoRemediate, targetTitle),
          autoRemediate,
          replyLanguage,
        });
      },
      sendPromptIfExisting: false,
      autoRemediate: input.autoRemediate,
      requiresAutoRemediate: input.requiresAutoRemediate,
      requiresGlobalSupervision: input.requiresGlobalSupervision,
      isStillValid: input.isStillValid,
      ...(input.verifyBeforeSend === undefined ? {} : { verifyBeforeSend: input.verifyBeforeSend }),
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Bot supervision lane ensure failed", {
          targetThreadId,
          reason: error.reason,
        }).pipe(Effect.as(null)),
      ),
    );
    if (ensured === null) return false;

    if (ensured.created) {
      // The event rode along with lane creation.
      const createdTargetTitle = promptedTargetTitle ?? shell.title;
      yield* bumpBypassed({
        targetThreadId,
        targetTitle: createdTargetTitle,
        summary: resolvedSummary(createdTargetTitle),
      });
      yield* resolveInboxItems({
        targetThreadId,
        kinds: ["lane_attention"],
        dedupeKeyPrefixes: [botLaneDispatchFailedDedupeKey(targetThreadId)],
      });
      return true;
    }

    const sendId = yield* randomId();
    const finalEligible = yield* assertLaneEligible({
      targetThreadId,
      requiresAutoRemediate: input.requiresAutoRemediate,
      requiresGlobalSupervision: input.requiresGlobalSupervision,
      isStillValid: input.isStillValid,
      ...(input.verifyBeforeSend === undefined ? {} : { verifyBeforeSend: input.verifyBeforeSend }),
    }).pipe(Effect.orElseSucceed(() => null));
    if (finalEligible === null) return false;
    const freshTarget = finalEligible.freshTarget;
    const finalSettings = finalEligible.latestSettings;
    if (
      !sameLaneModelSelection(finalSettings.botLaneModelSelection, ensured.alignedModelSelection)
    ) {
      return false;
    }
    const finalAutoRemediate = finalSettings.botAutoRemediate && (input.autoRemediate ?? true);
    const finalSummary = resolvedSummary(freshTarget.title);
    // The lane is a persistent session; the recovery anchor is delivered on creation and after
    // compaction/watchdog recovery, never repeated on routine follow-ups.
    const text = dispatchText({
      targetThreadId,
      targetTitle: freshTarget.title,
      summary: finalSummary,
      outcome: input.outcome,
      text: resolvedEventText(finalAutoRemediate, freshTarget.title),
      anchor: null,
      autoRemediate: finalAutoRemediate,
      replyLanguage: finalSettings.botReplyLanguage,
    });
    return yield* threadManagement
      .sendToThread({
        projectId: ensured.projectId,
        threadId: ensured.laneThreadId,
        commandId: CommandId.make(`bot-lane-dispatch:${ensured.laneThreadId}:${sendId}`),
        messageId: MessageId.make(`bot-lane-dispatch-msg:${ensured.laneThreadId}:${sendId}`),
        text,
        attachments: [],
        notification: {
          source: {
            kind: "monitor",
            ...(input.completedRun === undefined ? {} : { completedRuns: [input.completedRun] }),
          },
          outcome: input.outcome,
          summary: TrimmedNonEmptyString.make(truncate(finalSummary, 280)),
        },
        mode: "queue",
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Bot supervision lane dispatch failed", {
                targetThreadId,
                laneThreadId: ensured.laneThreadId,
                cause,
              }).pipe(Effect.as(false)),
        ),
        Effect.tap((delivered) =>
          delivered
            ? bumpBypassed({
                targetThreadId,
                targetTitle: freshTarget.title,
                summary: finalSummary,
              }).pipe(
                Effect.andThen(
                  resolveInboxItems({
                    targetThreadId,
                    kinds: ["lane_attention"],
                    dedupeKeyPrefixes: [botLaneDispatchFailedDedupeKey(targetThreadId)],
                  }),
                ),
              )
            : Effect.void,
        ),
      );
  });

  const recordBypassedEvent: BotSupervisionLaneService["Service"]["recordBypassedEvent"] =
    Effect.fn("BotSupervisionLaneService.recordBypassedEvent")(function* (input) {
      const targetThreadId = targetThreadIdOf(input.targetThreadId);
      const shell = yield* projections
        .getThreadShell(targetThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      yield* bumpBypassed({
        targetThreadId,
        targetTitle: shell?.title ?? String(targetThreadId),
        summary: input.summary,
      });
    });

  const trimInbox = () => {
    if (inbox.length <= MAX_INBOX_ITEMS) return;
    let excess = inbox.length - MAX_INBOX_ITEMS;
    const remove = new Set<string>();
    for (const entry of inbox) {
      if (excess <= 0) break;
      if (entry.resolvedAtMs !== null) {
        remove.add(entry.id);
        excess -= 1;
      }
    }
    if (excess > 0) {
      const unresolvedByLowestPriority = inbox
        .filter((entry) => !remove.has(entry.id) && entry.resolvedAtMs === null)
        .toSorted(
          (left, right) =>
            BOT_ROUTER_INBOX_KIND_PRIORITY[right.kind] -
              BOT_ROUTER_INBOX_KIND_PRIORITY[left.kind] ||
            left.createdAtMs - right.createdAtMs ||
            left.updatedSeq - right.updatedSeq,
        );
      for (const entry of unresolvedByLowestPriority) {
        if (excess <= 0) break;
        remove.add(entry.id);
        excess -= 1;
      }
    }
    if (excess > 0) {
      for (const entry of inbox) {
        if (excess <= 0) break;
        if (remove.has(entry.id)) continue;
        remove.add(entry.id);
        excess -= 1;
      }
    }
    for (let index = inbox.length - 1; index >= 0; index -= 1) {
      const entry = inbox[index]!;
      if (remove.has(entry.id)) inbox.splice(index, 1);
    }
  };

  const recordEscalationInMemory = Effect.fnUntraced(function* (
    input: BotSupervisionRecordEscalationInput,
  ) {
    const targetThreadId = targetThreadIdOf(input.targetThreadId);
    // Approvals and questions are derived live from pending runtime requests; this call only
    // signals connected clients to refresh the Router overview.
    if (input.kind === "approval" || input.kind === "user_input") {
      yield* notifyOverviewChanged;
      return { kind: "notification_only" as const };
    }
    yield* loadInbox();
    const atMs = yield* nowMs();
    const newId = yield* nextInboxId();
    const syncLaneThreadId = yield* Effect.sync(() => {
      const dedupeKey =
        input.dedupeKey ??
        (input.kind === "decision_needed" && input.decision?.planId !== undefined
          ? botDecisionPlanDedupeKey(targetThreadId, input.decision.planId)
          : input.kind === "decision_needed" && input.decision?.sourceRunId !== undefined
            ? botDecisionRunDedupeKey(targetThreadId, input.decision.sourceRunId)
            : `${input.kind}\0${String(targetThreadId)}\0${String(input.requestId ?? input.summary)}`);
      if (input.kind === "decision_needed") {
        const dismissKeys = decisionDismissKeysFor(targetThreadId, dedupeKey, input.decision);
        if (dismissKeys.some((key) => dismissedDecisionKeys.has(key))) {
          return null;
        }
      }
      const existing =
        input.kind === "decision_needed"
          ? inbox.find(
              (entry) =>
                entry.resolvedAtMs === null &&
                entry.kind === "decision_needed" &&
                entry.targetThreadId === targetThreadId &&
                (entry.dedupeKey === dedupeKey ||
                  (input.decision?.planId !== undefined &&
                    entry.decision?.planId === input.decision.planId) ||
                  (input.decision?.sourceRunId !== undefined &&
                    entry.decision?.sourceRunId === input.decision.sourceRunId)),
            )
          : inbox.find((entry) => entry.dedupeKey === dedupeKey && entry.resolvedAtMs === null);
      if (
        input.kind === "decision_needed" &&
        existing !== undefined &&
        decisionSourcePriority(existing.decision?.source) >
          decisionSourcePriority(input.decision?.source)
      ) {
        return null;
      }
      const nextDetail = input.detail ?? null;
      if (
        existing !== undefined &&
        existing.dedupeKey === dedupeKey &&
        existing.targetTitle === input.targetTitle &&
        existing.summary === input.summary &&
        existing.detail === nextDetail &&
        sameDecisionPayload(existing.decision, input.decision) &&
        sameWatchdogPayload(existing.watchdog, input.watchdog) &&
        sameLaneAttentionPayload(existing.laneAttention, input.laneAttention)
      ) {
        return null;
      }
      const state = stateFor(targetThreadId, input.targetTitle);
      state.escalatedEventCount += 1;
      totalEscalatedEventCount += 1;
      state.lastEventAtMs = atMs;
      state.lastEventSummary = truncate(input.summary, 280);
      if (input.kind === "decision_needed") {
        const decisionRunId = input.decision?.sourceRunId;
        for (const candidate of inbox) {
          if (candidate.resolvedAtMs !== null || candidate.targetThreadId !== targetThreadId) {
            continue;
          }
          if (candidate.kind === "decision_needed" && candidate !== existing) {
            candidate.resolvedAtMs = atMs;
            candidate.updatedSeq = state.updatedSeq;
          } else if (
            candidate.kind === "milestone_ready" &&
            decisionRunId !== undefined &&
            candidate.detail === String(decisionRunId)
          ) {
            candidate.resolvedAtMs = atMs;
            candidate.updatedSeq = state.updatedSeq;
          }
        }
      }
      if (existing !== undefined) {
        existing.targetTitle = input.targetTitle;
        existing.summary = input.summary;
        existing.detail = nextDetail;
        existing.decision = input.decision;
        existing.watchdog = input.watchdog;
        existing.laneAttention = input.laneAttention;
        existing.createdAtMs = atMs;
        existing.updatedSeq = state.updatedSeq;
        return state.laneThreadId;
      }
      inbox.push({
        id: newId,
        kind: input.kind,
        dedupeKey,
        targetThreadId,
        targetTitle: input.targetTitle,
        laneThreadId: state.laneThreadId,
        summary: input.summary,
        detail: nextDetail,
        requestId: input.requestId ?? null,
        createdAtMs: atMs,
        resolvedAtMs: null,
        updatedSeq: state.updatedSeq,
        ...(input.decision === undefined ? {} : { decision: input.decision }),
        ...(input.watchdog === undefined ? {} : { watchdog: input.watchdog }),
        ...(input.laneAttention === undefined ? {} : { laneAttention: input.laneAttention }),
      });
      trimInbox();
      return state.laneThreadId;
    });
    if (syncLaneThreadId === null) return { kind: "unchanged" as const };
    yield* notifyOverviewChanged;
    return {
      kind: "changed" as const,
      targetThreadId,
      laneThreadId: syncLaneThreadId,
    };
  });

  const recordEscalation: BotSupervisionLaneService["Service"]["recordEscalation"] = Effect.fn(
    "BotSupervisionLaneService.recordEscalation",
  )(function* (input) {
    const result = yield* recordEscalationInMemory(input);
    if (result.kind !== "changed") return;
    yield* schedulePersistInbox();
    // A milestone or escalation is worth flushing so a later recovery anchor sees it.
    yield* scheduleLaneSync(result.targetThreadId, result.laneThreadId);
  });

  const recordEscalationDurable: BotSupervisionLaneService["Service"]["recordEscalationDurable"] =
    Effect.fn("BotSupervisionLaneService.recordEscalationDurable")(function* (input) {
      const result = yield* recordEscalationInMemory(input);
      if (result.kind === "notification_only") return true;
      if (result.kind === "unchanged") {
        if (inboxPersistedSeq >= inboxMutationSeq) return true;
        return yield* persistInboxNow().pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot router inbox durable persist failed", { cause }).pipe(
                  Effect.as(false),
                ),
          ),
        );
      }
      // A milestone or escalation is worth flushing so a later recovery anchor sees it.
      yield* scheduleLaneSync(result.targetThreadId, result.laneThreadId);
      return yield* persistInboxNow().pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Bot router inbox durable persist failed", { cause }).pipe(
                Effect.as(false),
              ),
        ),
      );
    });

  const rememberLaneEscalation = (key: string, token: string) => {
    lastEscalatedByKey.delete(key);
    lastEscalatedByKey.set(key, token);
    if (lastEscalatedByKey.size > MAX_LANE_ESCALATION_TOKENS) {
      const oldest = lastEscalatedByKey.keys().next().value;
      if (oldest !== undefined) lastEscalatedByKey.delete(oldest);
    }
  };

  const readShellSafe = (threadId: ThreadId) =>
    projections
      .getThreadShell(threadId)
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
        ),
      );

  const readActiveWatchedLinksSafe = Effect.fnUntraced(function* (
    extraShells: ReadonlyArray<OrchestrationV2ThreadShell | null>,
    options?: { readonly excludeThreadIds?: ReadonlySet<ThreadId> },
  ) {
    const links: Array<ThreadPullRequestLink> = [];
    const seenThreadIds = new Set<ThreadId>();
    const addShell = (shell: OrchestrationV2ThreadShell | null) => {
      if (
        shell === null ||
        options?.excludeThreadIds?.has(shell.id) === true ||
        seenThreadIds.has(shell.id) ||
        shell.deletedAt !== null ||
        shell.archivedAt !== null ||
        isSettledTarget(shell)
      ) {
        return;
      }
      seenThreadIds.add(shell.id);
      links.push(...threadPullRequestsOf(shell));
    };
    for (const shell of extraShells) addShell(shell);
    const watchedThreads =
      typeof projections.getThreadsWithPullRequests === "function"
        ? yield* projections
            .getThreadsWithPullRequests(undefined, { watchedOnly: true })
            .pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
              ),
            )
        : null;
    if (watchedThreads !== null) {
      for (const thread of watchedThreads) {
        if (
          options?.excludeThreadIds?.has(thread.id) === true ||
          seenThreadIds.has(thread.id) ||
          isSettledTarget(thread)
        ) {
          continue;
        }
        seenThreadIds.add(thread.id);
        links.push(...threadPullRequestsOf(thread));
      }
      return links;
    }
    const snapshot = yield* projections
      .getShellSnapshot({ location: "active" })
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
        ),
      );
    if (snapshot !== null) {
      for (const shell of snapshot.threads) addShell(shell);
    }
    return links;
  });

  const isPullRequestActivelyWatchedOn = (
    candidate: BotPullRequestHandoffPullRequest,
    links: ReadonlyArray<ThreadPullRequestLink>,
  ): boolean =>
    links.some(
      (link) =>
        link.source !== "stack-dismissed" &&
        link.watch !== undefined &&
        threadPullRequestKeysEqual(link, candidate),
    );

  const isPullRequestLongTermWatchedOn = (
    candidate: BotPullRequestHandoffPullRequest,
    links: ReadonlyArray<ThreadPullRequestLink>,
  ): boolean =>
    links.some(
      (link) =>
        link.source !== "stack-dismissed" &&
        link.watch?.until === "merged" &&
        threadPullRequestKeysEqual(link, candidate),
    );

  const isInitializedLaneForWatch = Effect.fnUntraced(function* (
    laneShell: OrchestrationV2ThreadShell | null,
    settings: Pick<ServerSettings, "botGlobalSupervision" | "botAutoRemediate">,
  ) {
    if (
      !settings.botGlobalSupervision ||
      !settings.botAutoRemediate ||
      laneShell === null ||
      laneShell.deletedAt !== null ||
      laneShell.archivedAt !== null ||
      isSettledTarget(laneShell) ||
      laneShell.latestRunId === null
    ) {
      return false;
    }
    const now = yield* DateTime.now;
    if (laneShell.snoozedUntil != null && DateTime.isGreaterThan(laneShell.snoozedUntil, now)) {
      return false;
    }
    if (typeof projections.getThreadRecords !== "function") {
      return false;
    }
    const records = yield* projections
      .getThreadRecords(laneShell.id, ["runs"], { runStatuses: ["completed"] })
      .pipe(Effect.orElseSucceed(() => null));
    if (records === null) return false;
    return records.runs.some(
      (run) =>
        run.status === "completed" &&
        (laneShell.activeProviderThreadId === null ||
          run.providerThreadId === laneShell.activeProviderThreadId),
    );
  });

  const isPullRequestAutoMergeWatchedOn = (
    candidate: BotPullRequestHandoffPullRequest,
    links: ReadonlyArray<ThreadPullRequestLink>,
  ): boolean =>
    links.some(
      (link) =>
        link.source !== "stack-dismissed" &&
        link.watch?.autoMerge !== undefined &&
        threadPullRequestKeysEqual(link, candidate),
    );

  const openPullRequestLinksFor = (
    shells: ReadonlyArray<OrchestrationV2ThreadShell | null>,
  ): ReadonlyArray<ThreadPullRequestLink> => {
    const merged = new Map<string, ThreadPullRequestLink>();
    for (const shell of shells) {
      if (shell === null) continue;
      for (const link of visibleThreadPullRequests(threadPullRequestsOf(shell))) {
        const key = threadPullRequestKeyOf(link);
        if (!merged.has(key)) merged.set(key, link);
      }
    }
    return openNonDraftPullRequests([...merged.values()]);
  };

  const isBotLaunchedThread = Effect.fnUntraced(function* (
    targetShell: Pick<OrchestrationV2ThreadShell, "id" | "createdBy">,
    botThreadId: ThreadId,
  ) {
    yield* loadInbox();
    if (suppressedCompletionWakeThreadIds.has(targetShell.id)) return false;
    if (botLaunchedThreadIds.has(targetShell.id)) return true;
    if (targetShell.createdBy !== "agent") return false;
    if (typeof projections.getThreadRecords !== "function") return false;
    const records = yield* projections
      .getThreadRecords(targetShell.id, ["messages"], { messageRoles: ["user"] })
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
        ),
      );
    if (records === null) return false;
    const firstUser = records.messages
      .filter((message) => message.role === "user")
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
      )[0];
    const senderThreadId = firstUser?.senderThreadId;
    if (
      senderThreadId === undefined ||
      (senderThreadId !== botThreadId && !isBotLaneThreadId(senderThreadId))
    ) {
      return false;
    }
    rememberBoundedSetValue(
      botLaunchedThreadIds,
      targetShell.id,
      MAX_PERSISTED_BOT_LAUNCHED_THREAD_IDS,
    );
    yield* schedulePersistInbox();
    return true;
  });

  const dispatchMilestoneRouterWake = Effect.fnUntraced(function* (input: {
    readonly botThreadId: ThreadId;
    readonly targetThreadId: ThreadId;
    readonly targetTitle: string;
    readonly summary: string;
    readonly detail?: string | undefined;
    readonly openPullRequests: ReadonlyArray<ThreadPullRequestLink>;
    readonly runId: RunId | null;
    readonly commandPrefix: string;
    readonly replyLanguage?: BotReplyLanguage | undefined;
  }) {
    const environmentId = Option.isSome(serverEnvironment)
      ? yield* serverEnvironment.value.getEnvironmentId
      : null;
    const threadLink = formatThreadLink(
      { environmentId, threadId: input.targetThreadId },
      input.targetTitle,
    );
    const lines = [
      "Milestone ready:",
      "",
      `- Thread: ${threadLink} (${String(input.targetThreadId)})`,
      `- Summary: ${input.summary}`,
      ...(input.openPullRequests.length > 0
        ? ["- Open pull requests:", ...input.openPullRequests.map((pr) => `  - ${pr.url}`)]
        : []),
      ...(input.detail === undefined ? [] : [`- Detail: ${truncate(input.detail, 600)}`]),
      "",
      "Report this milestone concisely to the user with the thread link and end your turn immediately. Do not wake the supervision lane again and do not auto-merge any pull request.",
      formatBotReplyLanguageDirective(input.replyLanguage),
    ];
    const suffix = yield* randomId();
    return yield* threadManagement
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(
          `server:${input.commandPrefix}:${input.targetThreadId}:${suffix}`,
        ),
        threadId: input.botThreadId,
        messageId: MessageId.make(
          `message:${input.commandPrefix}:${input.targetThreadId}:${suffix}`,
        ),
        text: lines.join("\n"),
        notification: {
          source: {
            kind: "monitor",
            ...(input.runId === null
              ? {}
              : { completedRuns: [{ threadId: input.targetThreadId, runId: input.runId }] }),
          },
          outcome: "completed",
          summary: TrimmedNonEmptyString.make(input.summary),
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Bot milestone wake dispatch failed", {
                targetThreadId: input.targetThreadId,
                cause,
              }).pipe(Effect.as(false)),
        ),
      );
  });

  const handoffOpenPullRequestsToBot: BotSupervisionLaneService["Service"]["handoffOpenPullRequestsToBot"] =
    Effect.fn("BotSupervisionLaneService.handoffOpenPullRequestsToBot")(function* (input) {
      const emptyResult: BotPullRequestHandoffResult = { handedOffCount: 0, handedOffUrls: [] };
      if (Option.isNone(pullRequestWatches)) return emptyResult;
      const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (settings === null || !settings.botEnabled || settings.botThreadId === null) {
        return emptyResult;
      }
      const botThreadId = settings.botThreadId;
      const targetThreadId = targetThreadIdOf(input.sourceThreadId);
      if (targetThreadId === botThreadId) return emptyResult;
      const botShell = yield* readShellSafe(botThreadId);
      if (botShell === null || botShell.deletedAt !== null || botShell.archivedAt !== null) {
        return emptyResult;
      }
      const sourceShell = yield* readShellSafe(targetThreadId);
      if (
        sourceShell === null ||
        !isSupervisedTarget(sourceShell, settings) ||
        isSettledTarget(sourceShell)
      ) {
        return emptyResult;
      }
      const laneShell = yield* readShellSafe(botLaneThreadIdFor(targetThreadId));
      const sourceShellLinks = [
        ...threadPullRequestsOf(sourceShell),
        ...(laneShell === null ? [] : threadPullRequestsOf(laneShell)),
      ];

      const candidates: Array<BotPullRequestHandoffPullRequest> = [];
      if (input.pullRequests !== undefined) {
        for (const pr of input.pullRequests) {
          const matching = sourceShellLinks.filter((link) => threadPullRequestKeysEqual(link, pr));
          const excluded = (link: ThreadPullRequestLink) =>
            link.source === "stack-dismissed" ||
            (link.snapshot !== null &&
              (link.snapshot.state !== "open" || link.snapshot.isDraft === true));
          if (matching.length > 0 && matching.every(excluded)) continue;
          candidates.push(pr);
        }
      } else {
        const merged = new Map<string, ThreadPullRequestLink>();
        for (const shell of [sourceShell, laneShell]) {
          if (shell === null) continue;
          for (const link of visibleThreadPullRequests(threadPullRequestsOf(shell))) {
            const key = threadPullRequestKeyOf(link);
            if (!merged.has(key)) merged.set(key, link);
          }
        }
        const links = [...merged.values()];
        const eligible =
          input.reason === "run_completed"
            ? links.filter(isHandedBackOpenPullRequest)
            : openNonDraftPullRequests(links);
        for (const link of eligible) {
          candidates.push({
            url: link.url,
            host: link.host,
            repository: link.repository,
            number: link.number,
            ...(link.target === undefined ? {} : { target: link.target }),
            projectId: sourceShell.projectId,
          });
        }
      }
      if (candidates.length === 0) return emptyResult;

      const laneThreadId = botLaneThreadIdFor(targetThreadId);
      const excludedThreadIds = new Set<ThreadId>([botThreadId, targetThreadId, laneThreadId]);
      const botActiveLinks = threadPullRequestsOf(botShell);
      const laneActiveLinks = laneShell === null ? [] : threadPullRequestsOf(laneShell);
      const otherActiveLinks = yield* readActiveWatchedLinksSafe([], {
        excludeThreadIds: excludedThreadIds,
      });
      const botLinks = botActiveLinks;
      const laneInitiallyEligible = yield* isInitializedLaneForWatch(laneShell, settings);
      const projectServiceForLists =
        Option.isSome(projectService) && typeof projectService.value.listShells === "function"
          ? projectService.value
          : null;
      const knownProjects =
        projectServiceForLists === null
          ? null
          : yield* projectServiceForLists.listShells().pipe(Effect.orElseSucceed(() => []));
      const resolveProjectId = (candidate: BotPullRequestHandoffPullRequest) => {
        const fallback = candidate.projectId ?? sourceShell.projectId;
        if (knownProjects === null || knownProjects.length === 0) return fallback;
        const matched = knownProjects.find((project) => isProjectPullRequest(project, candidate));
        if (matched !== undefined) return matched.id;
        const sourceProject = knownProjects.find((project) => project.id === sourceShell.projectId);
        if (
          sourceProject !== undefined &&
          sourceProject.repositoryIdentity != null &&
          !isProjectPullRequest(sourceProject, candidate)
        ) {
          return undefined;
        }
        return fallback;
      };
      const originalWatchStampFor = (
        shell: OrchestrationV2ThreadShell | null,
        candidate: BotPullRequestHandoffPullRequest,
      ) => {
        if (shell === null) return null;
        const matchingLink = threadPullRequestsOf(shell).find(
          (link) =>
            link.source !== "stack-dismissed" &&
            link.watch !== undefined &&
            threadPullRequestKeysEqual(link, candidate),
        );
        if (matchingLink?.watch === undefined || matchingLink.watch.autoMerge !== undefined) {
          return null;
        }
        return {
          startedAt: matchingLink.watch.startedAt,
          requestedAt: matchingLink.watch.requestedAt ?? matchingLink.watch.startedAt,
        };
      };
      const isOwnerStillWatchingCandidate = Effect.fnUntraced(function* (
        ownerThreadId: ThreadId,
        candidate: BotPullRequestHandoffPullRequest,
      ) {
        // The owner can lose or downgrade its watch while handoff awaits queries; the source watch
        // is only a duplicate if the owner still holds a long-term until-merged watch.
        const freshOwner = yield* readShellSafe(ownerThreadId);
        if (
          freshOwner === null ||
          freshOwner.deletedAt !== null ||
          freshOwner.archivedAt !== null
        ) {
          return false;
        }
        if (ownerThreadId === laneThreadId) {
          const latest = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
          if (
            latest === null ||
            !latest.botEnabled ||
            latest.botThreadId !== botThreadId ||
            !(yield* isInitializedLaneForWatch(freshOwner, latest))
          ) {
            return false;
          }
        }
        const now = yield* DateTime.now;
        const snoozed =
          freshOwner.snoozedUntil != null && DateTime.isGreaterThan(freshOwner.snoozedUntil, now);
        return threadPullRequestsOf(freshOwner).some(
          (link) =>
            link.source !== "stack-dismissed" &&
            link.watch?.until === "merged" &&
            (!snoozed || link.watch.autoMerge !== undefined) &&
            threadPullRequestKeysEqual(link, candidate),
        );
      });
      const stopDuplicateSourceWatches = Effect.fnUntraced(function* (
        candidate: BotPullRequestHandoffPullRequest,
        ownerThreadId: ThreadId,
      ) {
        if (!(yield* isOwnerStillWatchingCandidate(ownerThreadId, candidate))) return;
        for (const shell of [sourceShell, laneShell]) {
          if (shell === null || shell.id === ownerThreadId) continue;
          const original = originalWatchStampFor(shell, candidate);
          if (original === null) continue;
          // Re-read: the user can arm auto-merge or replace the watch while the owner watch starts.
          const freshShell = yield* readShellSafe(shell.id);
          if (freshShell === null) continue;
          const links = threadPullRequestsOf(freshShell);
          // Auto-merge armed on the source watch is a user decision; never clear it on handoff.
          if (isPullRequestAutoMergeWatchedOn(candidate, links)) continue;
          const matchingLink = links.find(
            (link) =>
              link.source !== "stack-dismissed" &&
              link.watch !== undefined &&
              threadPullRequestKeysEqual(link, candidate),
          );
          if (
            matchingLink?.watch === undefined ||
            matchingLink.watch.autoMerge !== undefined ||
            matchingLink.watch.startedAt !== original.startedAt ||
            (matchingLink.watch.requestedAt ?? matchingLink.watch.startedAt) !==
              original.requestedAt
          ) {
            continue;
          }
          // The owner watch can also be cancelled while the shell is re-read or between shells.
          if (!(yield* isOwnerStillWatchingCandidate(ownerThreadId, candidate))) return;
          yield* pullRequestWatches.value
            .setWatching({
              threadId: freshShell.id,
              projectId: freshShell.projectId,
              target: {
                url: candidate.url,
                host: candidate.host,
                repository: candidate.repository,
                number: candidate.number,
                ...(candidate.target === undefined ? {} : { target: candidate.target }),
              },
              watching: false,
              expectedWatchStartedAt: original.startedAt,
              expectedWatchRequestedAt: original.requestedAt,
              skipIfAutoMerge: true,
              requireActiveWatchOnThreadId: ownerThreadId,
              verifyStillEligible: () => isOwnerStillWatchingCandidate(ownerThreadId, candidate),
            })
            .pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Effect.logWarning("Bot pull request duplicate source watch stop failed", {
                      threadId: shell.id,
                      prUrl: candidate.url,
                      reason: input.reason,
                      cause,
                    }).pipe(Effect.asVoid),
              ),
            );
        }
      });
      const isWatchDismissedOrEndedOn = (
        candidate: BotPullRequestHandoffPullRequest,
        links: ReadonlyArray<ThreadPullRequestLink>,
      ) =>
        links.some(
          (link) =>
            threadPullRequestKeysEqual(link, candidate) &&
            (link.source === "stack-dismissed" ||
              (link.watch === undefined &&
                link.endedWatch !== undefined &&
                !isRewatchableAutoMergeCancellation(link))),
        );
      const handedOffUrls: Array<string> = [];
      for (const candidate of candidates) {
        const prKey = threadPullRequestKeyOf(candidate);
        if (prHandoffInFlight.has(prKey)) continue;
        if (isPullRequestAutoMergeWatchedOn(candidate, sourceShellLinks)) continue;
        if (isPullRequestActivelyWatchedOn(candidate, otherActiveLinks)) continue;
        if (isPullRequestLongTermWatchedOn(candidate, botActiveLinks)) {
          yield* stopDuplicateSourceWatches(candidate, botThreadId);
          continue;
        }
        if (laneInitiallyEligible && isPullRequestLongTermWatchedOn(candidate, laneActiveLinks)) {
          yield* stopDuplicateSourceWatches(candidate, laneThreadId);
          continue;
        }
        const ownerThreadId = laneInitiallyEligible ? laneThreadId : botThreadId;
        const ownerLinks = ownerThreadId === laneThreadId ? laneActiveLinks : botLinks;
        // If the target owner already holds a short-lived watch (e.g. user-started "checks"),
        // skip takeover rather than overwriting it or clearing the source watch.
        if (isPullRequestActivelyWatchedOn(candidate, ownerLinks)) {
          continue;
        }
        if (
          isWatchDismissedOrEndedOn(candidate, botLinks) ||
          (ownerThreadId === laneThreadId && isWatchDismissedOrEndedOn(candidate, ownerLinks))
        ) {
          continue;
        }
        const resolvedProjectId = resolveProjectId(candidate);
        prHandoffInFlight.add(prKey);
        const verifyStillEligible = Effect.fnUntraced(function* () {
          const latest = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
          if (latest === null || !latest.botEnabled || latest.botThreadId !== botThreadId) {
            return false;
          }
          const freshBot = yield* readShellSafe(botThreadId);
          if (freshBot === null || freshBot.deletedAt !== null || freshBot.archivedAt !== null) {
            return false;
          }
          const freshSource = yield* readShellSafe(targetThreadId);
          if (
            freshSource === null ||
            !isSupervisedTarget(freshSource, latest) ||
            isSettledTarget(freshSource)
          ) {
            return false;
          }
          const freshLane = yield* readShellSafe(laneThreadId);
          if (
            ownerThreadId === laneThreadId &&
            !(yield* isInitializedLaneForWatch(freshLane, latest))
          ) {
            return false;
          }
          if (
            isPullRequestAutoMergeWatchedOn(candidate, [
              ...threadPullRequestsOf(freshSource),
              ...(freshLane === null ? [] : threadPullRequestsOf(freshLane)),
            ])
          ) {
            return false;
          }
          const currentOtherWatchedLinks = yield* readActiveWatchedLinksSafe([], {
            excludeThreadIds: excludedThreadIds,
          });
          if (isPullRequestActivelyWatchedOn(candidate, currentOtherWatchedLinks)) {
            return false;
          }
          if (isPullRequestActivelyWatchedOn(candidate, threadPullRequestsOf(freshBot))) {
            return false;
          }
          if (
            ownerThreadId === laneThreadId &&
            freshLane !== null &&
            isPullRequestActivelyWatchedOn(candidate, threadPullRequestsOf(freshLane))
          ) {
            return false;
          }
          return true;
        });
        const registered = yield* pullRequestWatches.value
          .setWatching({
            threadId: ownerThreadId,
            projectId: resolvedProjectId,
            target: {
              url: candidate.url,
              host: candidate.host,
              repository: candidate.repository,
              number: candidate.number,
              ...(candidate.target === undefined ? {} : { target: candidate.target }),
            },
            watching: true,
            until: "merged",
            skipIfPreviouslyWatched: true,
            verifyStillEligible,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("Bot pull request handoff failed", {
                    sourceThreadId: targetThreadId,
                    ownerThreadId,
                    prUrl: candidate.url,
                    reason: input.reason,
                    cause,
                  }).pipe(Effect.as(null)),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                prHandoffInFlight.delete(prKey);
              }),
            ),
          );
        if (registered !== null && registered.watching === true) {
          yield* stopDuplicateSourceWatches(candidate, ownerThreadId);
        }
        if (
          registered !== null &&
          registered.watching === true &&
          !registered.wasWatching &&
          registered.state === undefined
        ) {
          handedOffUrls.push(registered.url);
        }
      }
      return { handedOffCount: handedOffUrls.length, handedOffUrls };
    });

  const recordBotLaunchedThread: BotSupervisionLaneService["Service"]["recordBotLaunchedThread"] =
    Effect.fn("BotSupervisionLaneService.recordBotLaunchedThread")(function* (input) {
      yield* loadInbox();
      yield* Effect.sync(() => {
        if (input.suppressCompletionWake === true) {
          rememberBoundedSetValue(
            suppressedCompletionWakeThreadIds,
            input.threadId,
            MAX_PERSISTED_SUPPRESSED_COMPLETION_WAKE_THREAD_IDS,
          );
          botLaunchedThreadIds.delete(input.threadId);
        } else {
          rememberBoundedSetValue(
            botLaunchedThreadIds,
            input.threadId,
            MAX_PERSISTED_BOT_LAUNCHED_THREAD_IDS,
          );
          suppressedCompletionWakeThreadIds.delete(input.threadId);
        }
        if (input.notifiedRunId !== undefined) {
          if (input.notifiedRunId === null) {
            notifiedLaunchRunIds.delete(input.threadId);
          } else {
            rememberBoundedMapValue(
              notifiedLaunchRunIds,
              input.threadId,
              input.notifiedRunId,
              MAX_PERSISTED_BOT_LAUNCHED_THREAD_IDS,
            );
          }
        }
      });
      yield* persistInboxNow();
    });

  const notifyBotLaunchedMilestone: BotSupervisionLaneService["Service"]["notifyBotLaunchedMilestone"] =
    Effect.fn("BotSupervisionLaneService.notifyBotLaunchedMilestone")(function* (input) {
      const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (settings === null || !settings.botEnabled || settings.botThreadId === null) {
        return false;
      }
      const botThreadId = settings.botThreadId;
      if (botThreadId === input.targetThreadId) return false;
      const botShell = yield* readShellSafe(botThreadId);
      if (botShell === null || botShell.deletedAt !== null || botShell.archivedAt !== null) {
        return false;
      }
      const targetShell = yield* readShellSafe(input.targetThreadId);
      if (
        targetShell === null ||
        !isSupervisedTarget(targetShell, settings) ||
        isSettledTarget(targetShell)
      ) {
        return false;
      }
      if (
        targetShell.activeRunId !== null ||
        targetShell.latestRunId !== input.runId ||
        backgroundWorkHoldsMilestoneCompletion(targetShell) ||
        monitorHoldsWakeCompletion(targetShell) ||
        (targetShell.runningSubagentCount ?? 0) > 0 ||
        targetShell.blockedOnThreadWait === true
      ) {
        return false;
      }
      if (!(yield* isBotLaunchedThread(targetShell, botThreadId))) return false;
      if (notifiedLaunchRunIds.get(input.targetThreadId) === input.runId) return false;

      const dedupeBase = `${String(input.targetThreadId)}\0milestone_ready`;
      const token = String(input.runId);
      const inFlightKey = `${dedupeBase}\0${token}`;
      const duplicate = yield* Effect.sync(() => {
        if (
          lastNotifiedMilestoneByKey.get(dedupeBase) === token ||
          milestoneWakeInFlight.has(inFlightKey)
        ) {
          return true;
        }
        milestoneWakeInFlight.add(inFlightKey);
        return false;
      });
      if (duplicate) return false;
      const summaryText =
        truncate(input.summary ?? "", 280) || `Run completed on "${targetShell.title}"`;
      return yield* Effect.gen(function* () {
        const laneShell = yield* readShellSafe(botLaneThreadIdFor(input.targetThreadId));
        const awaitsPullRequestWork =
          visibleThreadPullRequests(threadPullRequestsOf(targetShell)).some(
            isPullRequestWatchAwaitingWork,
          ) ||
          (laneShell !== null &&
            visibleThreadPullRequests(threadPullRequestsOf(laneShell)).some(
              isPullRequestWatchAwaitingWork,
            ));
        if (awaitsPullRequestWork) return false;
        const openPrs = openPullRequestLinksFor([targetShell, laneShell]);
        const dispatched = yield* dispatchMilestoneRouterWake({
          botThreadId,
          targetThreadId: input.targetThreadId,
          targetTitle: targetShell.title,
          summary: summaryText,
          openPullRequests: openPrs,
          runId: input.runId,
          commandPrefix: "bot-launched-milestone",
          replyLanguage: settings.botReplyLanguage,
        });
        if (!dispatched) return false;
        rememberBoundedMapValue(
          lastNotifiedMilestoneByKey,
          dedupeBase,
          token,
          MAX_PERSISTED_MILESTONE_TOKENS,
        );
        yield* persistInboxNow();
        return true;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            milestoneWakeInFlight.delete(inFlightKey);
          }),
        ),
      );
    });

  const isLocalDeliveryDeferred: BotSupervisionLaneService["Service"]["isLocalDeliveryDeferred"] =
    Effect.fn("BotSupervisionLaneService.isLocalDeliveryDeferred")(function* (targetThreadId) {
      yield* loadInbox();
      return deferredLocalThreadIds.has(targetThreadIdOf(targetThreadId));
    });

  const clearLocalDeliveryDeferral: BotSupervisionLaneService["Service"]["clearLocalDeliveryDeferral"] =
    Effect.fn("BotSupervisionLaneService.clearLocalDeliveryDeferral")(function* (targetThreadId) {
      yield* loadInbox();
      const normalized = targetThreadIdOf(targetThreadId);
      return yield* inboxPersistMutex.withPermit(
        Effect.gen(function* () {
          const removed = yield* Effect.sync(() => {
            markDeferralCleared(normalized);
            lastEscalatedByKey.delete(`${String(normalized)}\0defer_local`);
            lastEscalatedByKey.delete(`${String(normalized)}\0awaiting_decision`);
            const deletedThreadId = deferredLocalThreadIds.delete(normalized);
            const deletedHold = deferredLocalHolds.delete(normalized);
            if (!deletedThreadId && !deletedHold) return false;
            inboxMutationSeq += 1;
            return true;
          });
          if (removed) {
            yield* persistInboxLocked();
          }
          return removed;
        }),
      );
    });

  const isDecisionSourceDismissed: NonNullable<
    BotSupervisionLaneService["Service"]["isDecisionSourceDismissed"]
  > = Effect.fn("BotSupervisionLaneService.isDecisionSourceDismissed")(function* (input) {
    yield* loadInbox();
    const normalized = targetThreadIdOf(input.targetThreadId);
    const keys: Array<string> = [];
    if (input.dedupeKey !== undefined) keys.push(input.dedupeKey);
    if (input.runId !== undefined) keys.push(botDecisionRunDedupeKey(normalized, input.runId));
    if (input.planId !== undefined) keys.push(botDecisionPlanDedupeKey(normalized, input.planId));
    return keys.some((key) => dismissedDecisionKeys.has(key));
  });

  const escalateFromLane: BotSupervisionLaneService["Service"]["escalateFromLane"] = Effect.fn(
    "BotSupervisionLaneService.escalateFromLane",
  )(function* (input) {
    if (!isBotLaneThreadId(input.laneThreadId)) {
      return {
        escalated: false,
        reason: "invalid_lane",
        targetThreadId: null,
        message: "Only a supervision lane can escalate to the Bot router.",
      } satisfies BotLaneEscalateResult;
    }
    const targetThreadId = botLaneTargetThreadId(input.laneThreadId);
    if (targetThreadId === null) {
      return {
        escalated: false,
        reason: "invalid_lane",
        targetThreadId: null,
        message: "Only a supervision lane can escalate to the Bot router.",
      } satisfies BotLaneEscalateResult;
    }

    const clearEpochAtStart = deferralClearEpochOf(targetThreadId);

    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!settings?.botEnabled) {
      return {
        escalated: false,
        reason: "disabled",
        targetThreadId,
        message: "Bot is turned off on this machine.",
      } satisfies BotLaneEscalateResult;
    }
    if (settings.botThreadId === null) {
      return {
        escalated: false,
        reason: "unavailable",
        targetThreadId,
        message: "The Bot router is unavailable.",
      } satisfies BotLaneEscalateResult;
    }
    const botThreadId = settings.botThreadId;

    const targetShell = yield* projections
      .getThreadShell(targetThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (targetShell === null || !isSupervisedTarget(targetShell, settings)) {
      return {
        escalated: false,
        reason: "not_supervised",
        targetThreadId,
        message: `Thread "${String(targetThreadId)}" is not supervised by the Bot.`,
      } satisfies BotLaneEscalateResult;
    }
    if (isSettledTarget(targetShell)) {
      return {
        escalated: false,
        reason: "superseded",
        targetThreadId,
        message: `Thread "${targetShell.title}" is already settled; this escalation is outdated.`,
      } satisfies BotLaneEscalateResult;
    }
    const botShell = yield* projections
      .getThreadShell(botThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (botShell === null || botShell.deletedAt !== null || botShell.archivedAt !== null) {
      return {
        escalated: false,
        reason: "unavailable",
        targetThreadId,
        message: "The Bot router thread is unavailable.",
      } satisfies BotLaneEscalateResult;
    }

    const effectiveRunId = input.sourceRunId ?? targetShell.activeRunId ?? targetShell.latestRunId;
    if (
      input.kind === "milestone_ready" ||
      input.kind === "defer_local" ||
      input.kind === "awaiting_decision"
    ) {
      const superseded =
        targetShell.activeRunId !== null ||
        (effectiveRunId !== null &&
          targetShell.latestRunId !== null &&
          targetShell.latestRunId !== effectiveRunId) ||
        backgroundWorkHoldsMilestoneCompletion(targetShell) ||
        monitorHoldsWakeCompletion(targetShell) ||
        (targetShell.runningSubagentCount ?? 0) > 0 ||
        targetShell.blockedOnThreadWait === true;
      if (superseded) {
        return {
          escalated: false,
          reason: "superseded",
          targetThreadId,
          message: `Thread "${targetShell.title}" has newer or active work; this milestone is outdated.`,
        } satisfies BotLaneEscalateResult;
      }
    }

    const summaryText = truncate(input.summary, 280) || `Update on "${targetShell.title}"`;
    const dedupeBase = `${String(targetThreadId)}\0${input.kind}`;
    const token = effectiveRunId !== null ? String(effectiveRunId) : truncate(summaryText, 120);
    const inFlightKey = `${dedupeBase}\0${token}`;
    const duplicate = yield* Effect.sync(() => {
      if (
        lastEscalatedByKey.get(dedupeBase) === token ||
        laneEscalationsInFlight.has(inFlightKey)
      ) {
        return true;
      }
      laneEscalationsInFlight.add(inFlightKey);
      return false;
    });
    if (duplicate) {
      return {
        escalated: false,
        reason: "duplicate",
        targetThreadId,
        message: "This escalation was already sent for the current run.",
      } satisfies BotLaneEscalateResult;
    }

    if (input.kind === "defer_local" || input.kind === "awaiting_decision") {
      const isAwaitingDecision = input.kind === "awaiting_decision";
      return yield* Effect.gen(function* () {
        yield* loadInbox();
        const createdAtMs = yield* nowMs();
        const newDecisionId = isAwaitingDecision ? yield* nextInboxId() : null;
        const holdDetail =
          effectiveRunId !== null
            ? String(effectiveRunId)
            : input.detail
              ? truncate(input.detail, 600)
              : null;
        const decisionDetail = input.detail ? truncate(input.detail, 600) : null;
        const decisionPayload: BotRouterInboxDecisionPayload | undefined = isAwaitingDecision
          ? {
              source: "lane",
              ...(effectiveRunId === null ? {} : { sourceRunId: effectiveRunId }),
            }
          : undefined;
        const decisionDedupeKey = isAwaitingDecision
          ? effectiveRunId !== null
            ? botDecisionRunDedupeKey(targetThreadId, effectiveRunId)
            : `${String(targetThreadId)}\0decision_needed\0lane:${truncate(summaryText, 120)}`
          : null;
        const excludedPrefixes = prFaultCardDedupeKeyPrefixes(targetThreadId);
        const outcome = yield* inboxPersistMutex.withPermit(
          Effect.gen(function* () {
            if (deferralClearEpochOf(targetThreadId) !== clearEpochAtStart) {
              return { outcome: "superseded" as const };
            }
            const preWriteSeq = inboxMutationSeq;
            const candidateSeq = preWriteSeq + 1;
            // Snapshot the persisted view on local copies without touching the live maps: a
            // failed or superseded write must not mutate live state, and a concurrent clear
            // of another thread must not be revived by committing a pre-write copy.
            const candidateThreadIds = new Set(deferredLocalThreadIds);
            const candidateHolds = new Map(deferredLocalHolds);
            rememberBoundedSetValue(
              candidateThreadIds,
              targetThreadId,
              MAX_PERSISTED_DEFERRED_LOCAL_THREAD_IDS,
            );
            rememberBoundedMapValue(
              candidateHolds,
              targetThreadId,
              {
                targetThreadId,
                targetTitle: targetShell.title,
                summary: summaryText,
                detail: holdDetail,
                createdAtMs,
                updatedSeq: candidateSeq,
              },
              MAX_PERSISTED_DEFERRED_LOCAL_THREAD_IDS,
            );
            const decisionDismissed =
              isAwaitingDecision &&
              decisionDedupeKey !== null &&
              decisionDismissKeysFor(targetThreadId, decisionDedupeKey, decisionPayload).some(
                (key) => dismissedDecisionKeys.has(key),
              );
            const existingDecision =
              isAwaitingDecision && decisionDedupeKey !== null
                ? inbox.find(
                    (entry) =>
                      entry.resolvedAtMs === null &&
                      entry.kind === "decision_needed" &&
                      entry.targetThreadId === targetThreadId &&
                      (entry.dedupeKey === decisionDedupeKey ||
                        (effectiveRunId !== null &&
                          entry.decision?.sourceRunId === effectiveRunId)),
                  )
                : undefined;
            const shouldRecordDecision =
              isAwaitingDecision &&
              targetShell.pendingRuntimeRequest === null &&
              !decisionDismissed &&
              decisionDedupeKey !== null &&
              decisionPayload !== undefined &&
              newDecisionId !== null &&
              (existingDecision === undefined ||
                decisionSourcePriority(existingDecision.decision?.source) <=
                  decisionSourcePriority("lane"));
            const supersededEntries = inbox
              .filter(
                (entry) =>
                  entry.resolvedAtMs === null &&
                  entry.targetThreadId === targetThreadId &&
                  (((entry.kind === "lane_attention" || entry.kind === "milestone_ready") &&
                    !excludedPrefixes.some((prefix) => entry.dedupeKey.startsWith(prefix))) ||
                    (shouldRecordDecision &&
                      entry.kind === "decision_needed" &&
                      entry !== existingDecision)),
              )
              .map((entry) => ({
                entry,
                updatedSeq: entry.updatedSeq,
              }));
            const supersededEntriesSet = new Set(supersededEntries.map(({ entry }) => entry));
            const laneThreadId = botLaneThreadIdFor(targetThreadId);
            const candidateDecisionEntry: PersistedInboxEntry | null =
              shouldRecordDecision &&
              decisionDedupeKey !== null &&
              decisionPayload !== undefined &&
              newDecisionId !== null
                ? {
                    id: existingDecision?.id ?? newDecisionId,
                    kind: "decision_needed",
                    dedupeKey: existingDecision?.dedupeKey ?? decisionDedupeKey,
                    targetThreadId,
                    targetTitle: targetShell.title,
                    laneThreadId,
                    summary: summaryText,
                    detail: decisionDetail,
                    requestId: null,
                    createdAtMs,
                    resolvedAtMs: null,
                    updatedSeq: candidateSeq,
                    decision: decisionPayload,
                  }
                : null;
            const candidateEntries = inbox
              .filter(
                (entry) =>
                  entry.resolvedAtMs === null &&
                  !supersededEntriesSet.has(entry) &&
                  (candidateDecisionEntry === null || entry !== existingDecision) &&
                  entry.kind !== "approval" &&
                  entry.kind !== "user_input",
              )
              .map(toPersistedInboxEntry);
            if (candidateDecisionEntry !== null) {
              candidateEntries.push(candidateDecisionEntry);
            }
            const written = yield* persistInboxLocked({
              entries: candidateEntries,
              deferredLocalIds: [...candidateThreadIds].slice(
                -MAX_PERSISTED_DEFERRED_LOCAL_THREAD_IDS,
              ),
              deferredLocalHoldEntries: [...candidateHolds.values()].slice(
                -MAX_PERSISTED_DEFERRED_LOCAL_THREAD_IDS,
              ),
              snapshotSeq: candidateSeq,
              advancePersistedSeq: false,
            });
            if (!written) return { outcome: "failed" as const };
            if (deferralClearEpochOf(targetThreadId) !== clearEpochAtStart) {
              // A concurrent milestone_ready (or other clear) superseded this hold while the
              // write was in flight: leave memory untouched and resync disk to the cleared state.
              yield* persistInboxLocked();
              return { outcome: "superseded" as const };
            }
            const committed = yield* Effect.sync(() => {
              inboxMutationSeq += 1;
              const commitSeq = inboxMutationSeq;
              rememberBoundedSetValue(
                deferredLocalThreadIds,
                targetThreadId,
                MAX_PERSISTED_DEFERRED_LOCAL_THREAD_IDS,
              );
              rememberBoundedMapValue(
                deferredLocalHolds,
                targetThreadId,
                {
                  targetThreadId,
                  targetTitle: targetShell.title,
                  summary: summaryText,
                  detail: holdDetail,
                  createdAtMs,
                  updatedSeq: commitSeq,
                },
                MAX_PERSISTED_DEFERRED_LOCAL_THREAD_IDS,
              );
              for (const superseded of supersededEntries) {
                if (
                  superseded.entry.resolvedAtMs === null &&
                  superseded.entry.updatedSeq === superseded.updatedSeq
                ) {
                  superseded.entry.resolvedAtMs = createdAtMs;
                  superseded.entry.updatedSeq = commitSeq;
                }
              }
              if (candidateDecisionEntry !== null) {
                const state = stateFor(targetThreadId, targetShell.title);
                state.escalatedEventCount += 1;
                totalEscalatedEventCount += 1;
                state.lastEventAtMs = createdAtMs;
                state.lastEventSummary = truncate(summaryText, 280);
                if (existingDecision !== undefined && existingDecision.resolvedAtMs === null) {
                  existingDecision.targetTitle = targetShell.title;
                  existingDecision.summary = summaryText;
                  existingDecision.detail = decisionDetail;
                  existingDecision.decision = decisionPayload;
                  existingDecision.createdAtMs = createdAtMs;
                  existingDecision.updatedSeq = commitSeq;
                } else {
                  inbox.push({
                    id: candidateDecisionEntry.id,
                    kind: "decision_needed",
                    dedupeKey: candidateDecisionEntry.dedupeKey,
                    targetThreadId,
                    targetTitle: targetShell.title,
                    laneThreadId: state.laneThreadId,
                    summary: summaryText,
                    detail: decisionDetail,
                    requestId: null,
                    createdAtMs,
                    resolvedAtMs: null,
                    updatedSeq: commitSeq,
                    decision: decisionPayload,
                  });
                  trimInbox();
                }
              }
              rememberLaneEscalation(dedupeBase, token);
              if (commitSeq === candidateSeq) {
                inboxPersistedSeq = Math.max(inboxPersistedSeq, commitSeq);
                return { commitSeq, persistedInPlace: true };
              }
              return { commitSeq, persistedInPlace: false };
            });
            if (!committed.persistedInPlace) {
              yield* persistInboxLocked();
            }
            return {
              outcome: "persisted" as const,
              decisionRecorded: candidateDecisionEntry !== null,
            };
          }),
        );
        if (outcome.outcome === "failed") {
          return {
            escalated: false,
            reason: "dispatch_failed",
            targetThreadId,
            message: isAwaitingDecision
              ? "Could not persist pending decision in the Bot router inbox."
              : "Could not persist local-only hold in the Bot router inbox.",
          } satisfies BotLaneEscalateResult;
        }
        if (outcome.outcome === "superseded") {
          return {
            escalated: false,
            reason: "superseded",
            targetThreadId,
            message: `Thread "${targetShell.title}" cleared its local-only hold while this escalation was being recorded.`,
          } satisfies BotLaneEscalateResult;
        }
        yield* scheduleLaneSync(targetThreadId, botLaneThreadIdFor(targetThreadId));
        yield* notifyOverviewChanged;
        return {
          escalated: true,
          reason: "escalated",
          targetThreadId,
          message: isAwaitingDecision
            ? outcome.decisionRecorded
              ? "Paused delivery and surfaced a decision card in the Bot router inbox without waking the Router."
              : "Paused delivery in the Bot router inbox (decision already handled or superseded)."
            : "Recorded local-only hold silently in the Bot router inbox.",
        } satisfies BotLaneEscalateResult;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            laneEscalationsInFlight.delete(inFlightKey);
          }),
        ),
      );
    }

    if (input.kind === "milestone_ready") {
      return yield* Effect.gen(function* () {
        yield* loadInbox();
        rememberLaneEscalation(dedupeBase, token);
        const clearedDeferral = yield* Effect.sync(() => {
          markDeferralCleared(targetThreadId);
          lastEscalatedByKey.delete(`${String(targetThreadId)}\0defer_local`);
          lastEscalatedByKey.delete(`${String(targetThreadId)}\0awaiting_decision`);
          const deletedThreadId = deferredLocalThreadIds.delete(targetThreadId);
          const deletedHold = deferredLocalHolds.delete(targetThreadId);
          if (!deletedThreadId && !deletedHold) return false;
          inboxMutationSeq += 1;
          return true;
        });
        yield* handoffOpenPullRequestsToBot({
          sourceThreadId: targetThreadId,
          reason: "milestone_ready",
        }).pipe(Effect.ignore);
        // A verified milestone supersedes stale lane-attention cards for this target.
        yield* resolveInboxItems({
          targetThreadId,
          kinds: ["lane_attention"],
          excludeDedupeKeyPrefixes: prFaultCardDedupeKeyPrefixes(targetThreadId),
        });
        yield* recordEscalationDurable({
          kind: "milestone_ready",
          targetThreadId,
          targetTitle: targetShell.title,
          summary: summaryText,
          detail:
            effectiveRunId !== null
              ? String(effectiveRunId)
              : input.detail
                ? truncate(input.detail, 600)
                : null,
          dedupeKey: `${String(targetThreadId)}\0milestone_ready`,
        }).pipe(Effect.ignore);
        if (clearedDeferral && inboxPersistedSeq < inboxMutationSeq) {
          yield* persistInboxNow();
        }
        const freshSettings = yield* serverSettings.getSettings.pipe(
          Effect.orElseSucceed(() => null),
        );
        const freshBot = yield* readShellSafe(botThreadId);
        const freshTarget = yield* readShellSafe(targetThreadId);
        const laneShell = yield* readShellSafe(botLaneThreadIdFor(targetThreadId));
        const freshTargetValid =
          freshSettings !== null &&
          freshSettings.botEnabled &&
          freshSettings.botThreadId === botThreadId &&
          freshBot !== null &&
          freshBot.deletedAt === null &&
          freshBot.archivedAt === null &&
          freshTarget !== null &&
          freshTarget.deletedAt === null &&
          freshTarget.archivedAt === null &&
          isSupervisedTarget(freshTarget, freshSettings) &&
          !isSettledTarget(freshTarget) &&
          freshTarget.activeRunId === null &&
          (effectiveRunId === null ||
            freshTarget.latestRunId === null ||
            freshTarget.latestRunId === effectiveRunId) &&
          !backgroundWorkHoldsMilestoneCompletion(freshTarget) &&
          !monitorHoldsWakeCompletion(freshTarget) &&
          (freshTarget.runningSubagentCount ?? 0) === 0 &&
          freshTarget.blockedOnThreadWait !== true;
        if (freshTarget !== null && freshTargetValid) {
          const openPrs = openPullRequestLinksFor([freshTarget, laneShell]);
          const botLaunched = yield* isBotLaunchedThread(freshTarget, botThreadId);
          if (
            (botLaunched || openPrs.length > 0) &&
            lastNotifiedMilestoneByKey.get(dedupeBase) !== token &&
            (effectiveRunId === null ||
              notifiedLaunchRunIds.get(targetThreadId) !== effectiveRunId) &&
            !milestoneWakeInFlight.has(inFlightKey)
          ) {
            milestoneWakeInFlight.add(inFlightKey);
            const dispatched = yield* dispatchMilestoneRouterWake({
              botThreadId,
              targetThreadId,
              targetTitle: freshTarget.title,
              summary: summaryText,
              ...(input.detail === undefined ? {} : { detail: input.detail }),
              openPullRequests: openPrs,
              runId: effectiveRunId,
              commandPrefix: "bot-milestone",
              replyLanguage: freshSettings.botReplyLanguage,
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  milestoneWakeInFlight.delete(inFlightKey);
                }),
              ),
            );
            if (dispatched) {
              rememberBoundedMapValue(
                lastNotifiedMilestoneByKey,
                dedupeBase,
                token,
                MAX_PERSISTED_MILESTONE_TOKENS,
              );
              yield* persistInboxNow();
            }
          }
        }
        return {
          escalated: true,
          reason: "escalated",
          targetThreadId,
          message: "Recorded the verified milestone in the Bot router inbox.",
        } satisfies BotLaneEscalateResult;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            laneEscalationsInFlight.delete(inFlightKey);
          }),
        ),
      );
    }

    return yield* Effect.gen(function* () {
      const environmentId = Option.isSome(serverEnvironment)
        ? yield* serverEnvironment.value.getEnvironmentId
        : null;
      const threadLink = formatThreadLink(
        { environmentId, threadId: targetThreadId },
        targetShell.title,
      );
      const lines = [
        "Supervision lane blocker:",
        "",
        `- Thread: ${threadLink} (${String(targetThreadId)})`,
        `- Summary: ${summaryText}`,
        ...(input.detail ? [`- Detail: ${truncate(input.detail, 600)}`] : []),
        "",
        "Present this blocker to the user immediately with the thread link and ask for direction. Do not wake or message the supervision lane again.",
        formatBotReplyLanguageDirective(settings.botReplyLanguage),
      ];
      const suffix = yield* randomId();
      const dispatched = yield* threadManagement
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:bot-lane-escalate:${targetThreadId}:${suffix}`),
          threadId: botThreadId,
          messageId: MessageId.make(`message:bot-lane-escalate:${targetThreadId}:${suffix}`),
          text: lines.join("\n"),
          notification: {
            source: { kind: "monitor" },
            outcome: "failed",
            summary: TrimmedNonEmptyString.make(summaryText),
            escalation: true,
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.as(true),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot lane escalation dispatch failed", {
                  targetThreadId,
                  kind: input.kind,
                  cause,
                }).pipe(Effect.as(false)),
          ),
        );
      if (!dispatched) {
        return {
          escalated: false,
          reason: "dispatch_failed",
          targetThreadId,
          message: "Could not deliver the escalation to the Bot router.",
        } satisfies BotLaneEscalateResult;
      }
      rememberLaneEscalation(dedupeBase, token);
      yield* resolveInboxItems({
        targetThreadId,
        kinds: ["lane_attention"],
        dedupeKeyPrefixes: [botLaneDispatchFailedDedupeKey(targetThreadId)],
      });
      const detailText = input.detail ? truncate(input.detail, 600) : undefined;
      yield* recordEscalationDurable({
        kind: "lane_attention",
        targetThreadId,
        targetTitle: targetShell.title,
        summary: summaryText,
        detail:
          detailText !== undefined
            ? detailText
            : effectiveRunId !== null
              ? String(effectiveRunId)
              : null,
        dedupeKey: `${String(targetThreadId)}\0lane_blocker\0${token}`,
        laneAttention: {
          reason: "lane_blocker",
          ...(detailText === undefined ? {} : { detail: detailText }),
        },
      }).pipe(Effect.ignore);
      return {
        escalated: true,
        reason: "escalated",
        targetThreadId,
        message: "Reported the blocker to the Bot router.",
      } satisfies BotLaneEscalateResult;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          laneEscalationsInFlight.delete(inFlightKey);
        }),
      ),
    );
  });

  const resolveInboxItems: BotSupervisionLaneService["Service"]["resolveInboxItems"] = Effect.fn(
    "BotSupervisionLaneService.resolveInboxItems",
  )(function* (input) {
    const targetThreadId = targetThreadIdOf(input.targetThreadId);
    const matches = (entry: InboxEntry) =>
      entry.resolvedAtMs === null &&
      entry.targetThreadId === targetThreadId &&
      (input.kinds === undefined || input.kinds.includes(entry.kind)) &&
      (input.requestId === undefined || entry.requestId === input.requestId) &&
      (input.dedupeKey === undefined || entry.dedupeKey === input.dedupeKey) &&
      (input.detail === undefined || entry.detail === input.detail) &&
      (input.excludeDetail === undefined || entry.detail !== input.excludeDetail) &&
      (input.excludeDedupeKeys === undefined ||
        !input.excludeDedupeKeys.includes(entry.dedupeKey)) &&
      (input.createdAtOrBeforeMs === undefined || entry.createdAtMs <= input.createdAtOrBeforeMs) &&
      (input.terminalPullRequestRefs === undefined ||
        detailMatchesTerminalPullRequestRefs(entry.detail, input.terminalPullRequestRefs)) &&
      (input.excludeDedupeKeyPrefixes === undefined ||
        !input.excludeDedupeKeyPrefixes.some((prefix) => entry.dedupeKey.startsWith(prefix))) &&
      (input.dedupeKeyPrefixes === undefined ||
        input.dedupeKeyPrefixes.some((prefix) => entry.dedupeKey.startsWith(prefix)));
    yield* loadInbox();
    const liveDerivedKinds = input.kinds?.some(
      (kind) => kind === "approval" || kind === "user_input",
    );
    if (!inbox.some(matches)) {
      if (liveDerivedKinds === true) yield* notifyOverviewChanged;
      return;
    }
    const resolvedAtMs = yield* nowMs();
    for (const entry of inbox) {
      if (matches(entry)) entry.resolvedAtMs = resolvedAtMs;
    }
    yield* notifyOverviewChanged;
    yield* schedulePersistInbox();
  });

  const listUnresolvedInboxDedupeKeys: BotSupervisionLaneService["Service"]["listUnresolvedInboxDedupeKeys"] =
    Effect.fn("BotSupervisionLaneService.listUnresolvedInboxDedupeKeys")(function* (input) {
      const targetThreadId = targetThreadIdOf(input.targetThreadId);
      yield* loadInbox();
      return inbox
        .filter(
          (entry) =>
            entry.resolvedAtMs === null &&
            entry.targetThreadId === targetThreadId &&
            (input.kinds === undefined || input.kinds.includes(entry.kind)) &&
            (input.dedupeKeyPrefixes === undefined ||
              input.dedupeKeyPrefixes.some((prefix) => entry.dedupeKey.startsWith(prefix))),
        )
        .map((entry) => entry.dedupeKey);
    });

  const dismissInboxItem: BotSupervisionLaneService["Service"]["dismissInboxItem"] = Effect.fn(
    "BotSupervisionLaneService.dismissInboxItem",
  )(function* (itemId) {
    // A triage card lives in the persisted triage state, so dismissing it must be as permanent as
    // its Ignore button; otherwise the next sweep would put the same card back.
    if (itemId.startsWith("triage:")) {
      const result = Option.isSome(triage)
        ? yield* triage.value.ignoreProposal(itemId)
        : ({ ok: false } satisfies BotRouterDismissInboxItemResult);
      if (result.ok) yield* notifyOverviewChanged;
      return result;
    }
    yield* loadInbox();
    const atMs = yield* nowMs();
    const result = yield* Effect.sync(() => {
      const entry = inbox.find((candidate) => candidate.id === itemId);
      if (entry === undefined || entry.resolvedAtMs !== null) {
        return { ok: false } satisfies BotRouterDismissInboxItemResult;
      }
      entry.resolvedAtMs = atMs;
      inboxMutationSeq += 1;
      entry.updatedSeq = inboxMutationSeq;
      if (entry.kind === "decision_needed") {
        for (const key of decisionDismissKeysFor(
          entry.targetThreadId,
          entry.dedupeKey,
          entry.decision,
        )) {
          rememberBoundedSetValue(
            dismissedDecisionKeys,
            key,
            MAX_PERSISTED_DISMISSED_DECISION_KEYS,
          );
        }
      }
      return { ok: true } satisfies BotRouterDismissInboxItemResult;
    });
    if (result.ok) {
      yield* notifyOverviewChanged;
      yield* persistInboxNow();
    }
    return result;
  });

  const dismissInboxItems: BotSupervisionLaneService["Service"]["dismissInboxItems"] = Effect.fn(
    "BotSupervisionLaneService.dismissInboxItems",
  )(function* (itemIds) {
    yield* loadInbox();
    const uniqueIds = [...new Set(itemIds)];
    const dismissedIds: Array<typeof TrimmedNonEmptyString.Type> = [];
    const failedIds: Array<typeof TrimmedNonEmptyString.Type> = [];
    const atMs = yield* nowMs();
    let persistedInboxChanged = false;
    for (const itemId of uniqueIds) {
      if (itemId.startsWith("triage:")) {
        if (Option.isSome(triage)) {
          const outcome = yield* triage.value.ignoreProposal(itemId).pipe(
            Effect.map((result) => ({ ok: result.ok, failed: false })),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("Bot batch dismiss failed for triage proposal", {
                    itemId,
                    cause,
                  }).pipe(Effect.as({ ok: false, failed: true })),
            ),
          );
          if (outcome.ok) {
            dismissedIds.push(TrimmedNonEmptyString.make(itemId));
          } else if (outcome.failed) {
            failedIds.push(TrimmedNonEmptyString.make(itemId));
          }
        }
        continue;
      }
      const entry = inbox.find((candidate) => candidate.id === itemId);
      if (entry !== undefined && entry.resolvedAtMs === null) {
        entry.resolvedAtMs = atMs;
        inboxMutationSeq += 1;
        entry.updatedSeq = inboxMutationSeq;
        if (entry.kind === "decision_needed") {
          for (const key of decisionDismissKeysFor(
            entry.targetThreadId,
            entry.dedupeKey,
            entry.decision,
          )) {
            rememberBoundedSetValue(
              dismissedDecisionKeys,
              key,
              MAX_PERSISTED_DISMISSED_DECISION_KEYS,
            );
          }
        }
        dismissedIds.push(TrimmedNonEmptyString.make(itemId));
        persistedInboxChanged = true;
      }
    }
    if (dismissedIds.length > 0) yield* notifyOverviewChanged;
    if (persistedInboxChanged) yield* persistInboxNow();
    return {
      ok: dismissedIds.length > 0 && failedIds.length === 0,
      dismissedCount: NonNegativeInt.make(dismissedIds.length),
      dismissedIds,
      ...(failedIds.length > 0 ? { failedIds } : {}),
    } satisfies BotRouterDismissInboxItemsResult;
  });

  const actOnTriageProposal: BotSupervisionLaneService["Service"]["actOnTriageProposal"] =
    Effect.fn("BotSupervisionLaneService.actOnTriageProposal")(function* (input) {
      if (Option.isNone(triage)) {
        return {
          ok: false,
          action: input.action,
          threadId: null,
          laneThreadId: null,
          workItemId: null,
          clarificationPrompt: null,
          message: "Issue triage is unavailable in this environment.",
        } satisfies BotRouterActOnTriageResult;
      }
      const result = yield* triage.value.actOnProposal(input.itemId, input.action, {
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
      });
      if (!result.ok) return result;
      yield* notifyOverviewChanged;
      if (
        (result.action !== "start_lane" && result.action !== "continue_thread") ||
        result.threadId === null
      )
        return result;
      const ensured = yield* ensureLane({ targetThreadId: result.threadId }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Bot triage lane ensure failed", {
            threadId: result.threadId,
            reason: error.reason,
          }).pipe(Effect.as(null)),
        ),
      );
      return ensured === null ? result : { ...result, laneThreadId: ensured.laneThreadId };
    });

  const toInboxItemOf = (
    entry: InboxEntry,
    byId?: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
  ): BotRouterInboxItem => {
    const liveTitle =
      byId !== undefined && entry.targetThreadId !== null && usesLiveThreadTitle(entry.kind)
        ? byId.get(entry.targetThreadId)?.title.trim()
        : undefined;
    const targetTitle =
      liveTitle !== undefined && liveTitle.length > 0 ? liveTitle : entry.targetTitle;
    return {
      id: entry.id,
      kind: entry.kind,
      targetThreadId: entry.targetThreadId,
      targetTitle,
      laneThreadId: entry.laneThreadId,
      summary: entry.summary,
      detail: entry.detail,
      requestId: entry.requestId,
      createdAt:
        isoFromMillisSafe(entry.createdAtMs) ?? IsoDateTime.make("1970-01-01T00:00:00.000Z"),
      resolvedAt: entry.resolvedAtMs === null ? null : isoFromMillisSafe(entry.resolvedAtMs),
      ...(entry.delivery === undefined ? {} : { delivery: entry.delivery }),
      ...(entry.decision === undefined ? {} : { decision: entry.decision }),
      ...(entry.issueCreate === undefined ? {} : { issueCreate: entry.issueCreate }),
      ...(entry.watchdog === undefined ? {} : { watchdog: entry.watchdog }),
      ...(entry.laneAttention === undefined ? {} : { laneAttention: entry.laneAttention }),
    };
  };

  const laneSummaryFor = Effect.fnUntraced(function* (
    shell: OrchestrationV2ThreadShell,
    laneShellById: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
    laneSnapshots: ReadonlyMap<ThreadId, Readonly<LaneState>>,
    options?: {
      readonly skipMissingShellLookup?: boolean;
      readonly skipLanePathLookup?: boolean;
    },
  ) {
    const laneThreadId = botLaneThreadIdFor(shell.id);
    const laneShell =
      laneShellById.get(laneThreadId) ??
      (options?.skipMissingShellLookup
        ? null
        : yield* projections.getThreadShell(laneThreadId).pipe(Effect.orElseSucceed(() => null)));
    const state = laneSnapshots.get(shell.id);
    const lanePath =
      state?.lanePath ??
      (options?.skipLanePathLookup
        ? null
        : yield* laneStore.lanePathFor(shell.id).pipe(Effect.orElseSucceed(() => null)));
    const pendingBackgroundTasks = shell.pendingBackgroundTasks ?? [];
    const targetHasPendingApprovals =
      shell.pendingRuntimeRequest !== null &&
      shell.pendingRuntimeRequest.kind !== "user_input" &&
      shell.pendingRuntimeRequest.kind !== "auth_refresh";
    const targetHasPendingUserInput =
      shell.pendingRuntimeRequest?.kind === "user_input" ||
      backgroundWorkNeedsUserAction(pendingBackgroundTasks);
    const targetStatus =
      shell.activityRunStatus ??
      (backgroundWorkHoldsCompletion(pendingBackgroundTasks) && shell.status !== "failed"
        ? "waiting"
        : shell.status);
    const laneExists = laneShell !== null && laneShell.deletedAt === null;
    return {
      targetThreadId: shell.id,
      laneThreadId,
      targetTitle: shell.title,
      laneStatus: (laneExists
        ? (laneShell.activityRunStatus ?? laneShell.status)
        : null) as OrchestrationV2ShellThreadStatus | null,
      laneExists,
      bypassedEventCount: NonNegativeInt.make(state?.bypassedEventCount ?? 0),
      escalatedEventCount: NonNegativeInt.make(state?.escalatedEventCount ?? 0),
      lastEventAt:
        state?.lastEventAtMs === null || state?.lastEventAtMs === undefined
          ? null
          : isoFromMillisSafe(state.lastEventAtMs),
      lastEventSummary: state?.lastEventSummary ?? null,
      lanePath,
      targetStatus,
      targetHasPendingApprovals,
      targetHasPendingUserInput,
    } satisfies BotSupervisionLaneSummary;
  });

  const derivePendingRequestItem = Effect.fnUntraced(function* (input: {
    readonly supervisedShell: OrchestrationV2ThreadShell;
    readonly requestThreadId: ThreadId;
    readonly pending: NonNullable<OrchestrationV2ThreadShell["pendingRuntimeRequest"]>;
    readonly laneThreadId: ThreadId;
  }) {
    const { supervisedShell, requestThreadId, pending, laneThreadId } = input;
    if (pending.kind === "auth_refresh" || pending.kind === "dynamic_tool_call") return null;
    const records = yield* projections
      .getThreadRecords(requestThreadId, ["runtimeRequests", "turnItems"], {
        runtimeRequestStatuses: ["pending"],
        turnItemRequestIds: [pending.id],
        turnItemTypes: ["approval_request", "user_input_request"],
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (records === null) return null;
    const request = records.runtimeRequests.find((candidate) => candidate.id === pending.id);
    if (request === undefined || request.status !== "pending") return null;
    const requestId = request.id;
    const createdAt = IsoDateTime.make(DateTime.formatIso(request.createdAt));
    if (request.kind === "user_input") {
      const item = records.turnItems.findLast(
        (candidate) => candidate.type === "user_input_request" && candidate.requestId === requestId,
      );
      if (item === undefined || item.type !== "user_input_request") return null;
      const questions = item.questions.map((question) => ({
        id: question.id,
        header: question.header,
        question: question.question,
        options: question.options.map((option) => ({
          label: option.label,
          description: option.description,
          ...(option.value === undefined ? {} : { value: option.value }),
        })),
        ...(question.allowCustomAnswer === undefined
          ? {}
          : { allowCustomAnswer: question.allowCustomAnswer }),
        ...(question.initialAnswer === undefined ? {} : { initialAnswer: question.initialAnswer }),
        multiSelect: question.multiSelect ?? false,
      }));
      const userInput: BotRouterInboxUserInputPayload = {
        requestId,
        questions,
        responseCapability: request.responseCapability.type,
      };
      return {
        id: `pending:${String(requestThreadId)}:${String(requestId)}`,
        kind: "user_input",
        targetThreadId: supervisedShell.id,
        targetTitle: supervisedShell.title,
        laneThreadId,
        summary: `Asked a question on "${supervisedShell.title}"`,
        detail: null,
        requestId,
        createdAt,
        resolvedAt: null,
        requestThreadId,
        userInput,
      } satisfies BotRouterInboxItem;
    }
    if (request.kind === "auth_refresh" || request.kind === "dynamic_tool_call") return null;
    const item = records.turnItems.findLast(
      (candidate) => candidate.type === "approval_request" && candidate.requestId === requestId,
    );
    const approvalItem = item?.type === "approval_request" ? item : undefined;
    const rawPrompt = approvalItem?.prompt?.trim();
    const prompt = boundedOptionalText(approvalItem?.prompt, APPROVAL_PROMPT_MAX_CHARS);
    const promptTruncated = rawPrompt !== undefined && rawPrompt.length > APPROVAL_PROMPT_MAX_CHARS;
    const reason = boundedOptionalText(approvalItem?.reason, APPROVAL_REASON_MAX_CHARS);
    const appNameRaw = approvalItem?.appName?.trim();
    const appName =
      appNameRaw !== undefined && appNameRaw.length > 0
        ? TrimmedNonEmptyString.make(appNameRaw)
        : undefined;
    const approval: BotRouterInboxApprovalPayload = {
      requestId,
      requestKind: request.kind,
      ...(prompt === undefined ? {} : { prompt }),
      ...(promptTruncated ? { promptTruncated: true } : {}),
      ...(reason === undefined ? {} : { reason }),
      ...(appName === undefined ? {} : { appName }),
      responseCapability: request.responseCapability.type === "live" ? "live" : "not_resumable",
      ...(approvalItem?.options === undefined ? {} : { options: approvalItem.options }),
    };
    return {
      id: `pending:${String(requestThreadId)}:${String(requestId)}`,
      kind: "approval",
      targetThreadId: supervisedShell.id,
      targetTitle: supervisedShell.title,
      laneThreadId,
      summary: `Waiting for human approval on "${supervisedShell.title}"`,
      detail: prompt ?? reason ?? null,
      requestId,
      createdAt,
      resolvedAt: null,
      requestThreadId,
      approval,
    } satisfies BotRouterInboxItem;
  });

  const readThreadShellsForIds = Effect.fnUntraced(function* (ids: ReadonlyArray<ThreadId>) {
    if (ids.length === 0) return new Map<ThreadId, OrchestrationV2ThreadShell>();
    if (typeof projections.getShellSnapshot === "function") {
      const snapshot = yield* projections
        .getShellSnapshot({ location: "active", threadIds: [...ids] })
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
          ),
        );
      if (snapshot === null) return null;
      const byId = new Map<ThreadId, OrchestrationV2ThreadShell>();
      for (const shell of snapshot.threads) byId.set(shell.id, shell);
      for (const shell of snapshot.archivedThreads) byId.set(shell.id, shell);
      return byId;
    }
    const byId = new Map<ThreadId, OrchestrationV2ThreadShell>();
    for (const id of ids) {
      const read = yield* projections.getThreadShell(id).pipe(
        Effect.map((shell) => ({ ok: true as const, shell })),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.succeed({ ok: false as const, shell: null }),
        ),
      );
      if (!read.ok) return null;
      if (read.shell !== null) byId.set(id, read.shell);
    }
    return byId;
  });

  const pruneStaleInboxEntries: BotSupervisionLaneService["Service"]["pruneStaleInboxEntries"] =
    Effect.fn("BotSupervisionLaneService.pruneStaleInboxEntries")(function* () {
      yield* loadInbox();
      const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (settings === null || !settings.botEnabled || settings.botThreadId === null) return 0;
      const nowEpochMs = yield* nowMs();
      const targetIds = new Set<ThreadId>();
      for (const entry of inbox) {
        if (
          entry.resolvedAtMs === null &&
          (entry.kind === "milestone_ready" || entry.kind === "decision_needed") &&
          entry.targetThreadId !== null &&
          entry.targetThreadId !== settings.botThreadId
        ) {
          targetIds.add(entry.targetThreadId);
        }
      }
      for (const id of deferredLocalThreadIds) targetIds.add(id);
      for (const id of deferredLocalHolds.keys()) targetIds.add(id);
      if (targetIds.size === 0) return 0;
      const snapshotSeq = inboxMutationSeq;
      const shellsById = yield* readThreadShellsForIds([...targetIds]);
      if (shellsById === null) return 0;
      const isShellInactive = (id: ThreadId): boolean => {
        const shell = shellsById.get(id);
        if (shell === undefined) return true;
        return (
          shell.deletedAt !== null ||
          shell.archivedAt !== null ||
          isSettledTarget(shell) ||
          !isSupervisedTarget(shell, settings)
        );
      };
      const isDeferredHoldStale = (id: ThreadId): boolean => {
        if (isShellInactive(id)) return true;
        const shell = shellsById.get(id);
        const hold = deferredLocalHolds.get(id);
        if (shell === undefined) return true;
        return isDeferredLocalHoldExpired(hold, shell, nowEpochMs);
      };
      const pruned = yield* Effect.sync(() => {
        let count = 0;
        let changed = false;
        for (const entry of inbox) {
          if (
            entry.resolvedAtMs !== null ||
            (entry.kind !== "milestone_ready" && entry.kind !== "decision_needed")
          ) {
            continue;
          }
          if (entry.targetThreadId === null || entry.targetThreadId === settings.botThreadId) {
            continue;
          }
          if (!targetIds.has(entry.targetThreadId) || entry.updatedSeq > snapshotSeq) continue;
          const shell = shellsById.get(entry.targetThreadId);
          const inactive = isShellInactive(entry.targetThreadId);
          const stale =
            entry.kind === "decision_needed"
              ? isDecisionNeededStale(entry, shell)
              : isMilestoneReadyStale(entry, shell, nowEpochMs);
          if (inactive || stale) {
            entry.resolvedAtMs = nowEpochMs;
            count += 1;
            changed = true;
          }
        }
        for (const id of deferredLocalThreadIds) {
          if (!targetIds.has(id)) continue;
          const hold = deferredLocalHolds.get(id);
          if ((hold?.updatedSeq ?? 0) > snapshotSeq) continue;
          if (isDeferredHoldStale(id)) {
            markDeferralCleared(id);
            deferredLocalThreadIds.delete(id);
            deferredLocalHolds.delete(id);
            lastEscalatedByKey.delete(`${String(id)}\0defer_local`);
            lastEscalatedByKey.delete(`${String(id)}\0awaiting_decision`);
            count += 1;
            changed = true;
          }
        }
        for (const id of deferredLocalHolds.keys()) {
          if (!targetIds.has(id)) continue;
          const hold = deferredLocalHolds.get(id);
          if ((hold?.updatedSeq ?? 0) > snapshotSeq) continue;
          if (!deferredLocalThreadIds.has(id) && isDeferredHoldStale(id)) {
            markDeferralCleared(id);
            deferredLocalHolds.delete(id);
            lastEscalatedByKey.delete(`${String(id)}\0defer_local`);
            lastEscalatedByKey.delete(`${String(id)}\0awaiting_decision`);
            count += 1;
            changed = true;
          }
        }
        if (changed) inboxMutationSeq += 1;
        return { count, changed };
      });
      if (pruned.changed) {
        yield* notifyOverviewChanged;
        yield* persistInboxNow();
      }
      return pruned.count;
    });

  const buildRouterOverview = Effect.fnUntraced(function* (mutate: boolean) {
    yield* loadInbox();
    const snapshotSeq = inboxMutationSeq;
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    const now = yield* DateTime.now;
    const nowEpochMs = DateTime.toEpochMillis(now);
    const botThreadId = settings?.botThreadId ?? null;
    const persisted =
      Option.isSome(workItems) && settings !== null
        ? yield* workItems.value.listActiveFull(100).pipe(Effect.orElseSucceed(() => []))
        : [];
    const deliveryCandidates: Array<{
      readonly item: (typeof persisted)[number];
      readonly attention: NonNullable<ReturnType<typeof deriveDeliveryAttention>>;
      readonly targetThreadId: ThreadId | null;
    }> = [];
    for (const item of persisted) {
      if (deliveryCandidates.length >= MAX_DELIVERY_BLOCKERS) break;
      const attention = deriveDeliveryAttention(item);
      if (attention === null) continue;
      deliveryCandidates.push({
        item,
        attention,
        targetThreadId: item.sources.at(-1)?.threadId ?? null,
      });
    }

    let snapshotLoaded = false;
    let threads: ReadonlyArray<OrchestrationV2ThreadShell> = [];
    const byId = new Map<ThreadId, OrchestrationV2ThreadShell>();
    if (settings !== null) {
      if (!settings.botGlobalSupervision) {
        const excludedIds = new Set(settings.botExcludedThreadIds);
        const candidateIds = new Set<ThreadId>();
        for (const id of settings.botWatchedThreadIds) {
          if (id === botThreadId || isBotLaneThreadId(id) || excludedIds.has(id)) continue;
          candidateIds.add(id);
          candidateIds.add(botLaneThreadIdFor(id));
        }
        if (botThreadId !== null) {
          for (const entry of inbox) {
            if (
              entry.resolvedAtMs === null &&
              entry.targetThreadId === botThreadId &&
              usesLiveThreadTitle(entry.kind)
            ) {
              candidateIds.add(botThreadId);
              break;
            }
          }
        }
        if (candidateIds.size === 0) {
          snapshotLoaded = true;
        } else {
          const snapshot = yield* projections
            .getShellSnapshot({ location: "active", threadIds: [...candidateIds] })
            .pipe(Effect.orElseSucceed(() => null));
          if (snapshot !== null) {
            snapshotLoaded = true;
            threads = snapshot.threads;
            for (const shell of threads) {
              byId.set(shell.id, shell);
            }
          }
        }
      } else {
        const snapshot = yield* projections
          .getShellSnapshot({ location: "active", listedOnly: true, unsettledOnly: true })
          .pipe(Effect.orElseSucceed(() => null));
        if (snapshot !== null) {
          snapshotLoaded = true;
          threads = snapshot.threads;
          for (const shell of threads) {
            byId.set(shell.id, shell);
          }
          const missingLookupIds = new Set<ThreadId>();
          for (const candidate of deliveryCandidates) {
            if (candidate.targetThreadId !== null && !byId.has(candidate.targetThreadId)) {
              missingLookupIds.add(candidate.targetThreadId);
            }
          }
          if (
            botThreadId !== null &&
            !byId.has(botThreadId) &&
            inbox.some(
              (entry) =>
                entry.resolvedAtMs === null &&
                entry.targetThreadId === botThreadId &&
                usesLiveThreadTitle(entry.kind),
            )
          ) {
            missingLookupIds.add(botThreadId);
          }
          for (const entry of inbox) {
            if (
              entry.resolvedAtMs === null &&
              entry.targetThreadId !== null &&
              entry.targetThreadId !== botThreadId &&
              !byId.has(entry.targetThreadId)
            ) {
              missingLookupIds.add(entry.targetThreadId);
            }
          }
          if (missingLookupIds.size > 0) {
            const extraSnapshot = yield* projections
              .getShellSnapshot({ location: "active", threadIds: [...missingLookupIds] })
              .pipe(Effect.orElseSucceed(() => null));
            if (extraSnapshot !== null) {
              for (const shell of extraSnapshot.threads) {
                byId.set(shell.id, shell);
              }
            } else {
              snapshotLoaded = false;
            }
          }
        }
      }
    }

    // A snapshot is authoritative for active supervision: drop in-memory states recorded at or
    // before the snapshot for threads that were deleted, archived, unwatched, or excluded.
    const activeTargetIds =
      snapshotLoaded && settings !== null
        ? new Set(
            [...byId.values()]
              .filter((shell) => isSupervisedTarget(shell, settings) && !isSettledTarget(shell))
              .map((shell) => String(shell.id)),
          )
        : null;
    const { laneSnapshots, bypassedTotal, escalatedTotal } = yield* Effect.sync(() => {
      const copied = new Map<ThreadId, Readonly<LaneState>>();
      for (const [targetThreadId, state] of lanes) {
        const stale =
          activeTargetIds !== null &&
          state.updatedSeq <= snapshotSeq &&
          !activeTargetIds.has(String(targetThreadId));
        if (stale) {
          if (mutate) lanes.delete(targetThreadId);
          continue;
        }
        copied.set(targetThreadId, { ...state });
      }
      return {
        laneSnapshots: copied,
        bypassedTotal: totalBypassedEventCount,
        escalatedTotal: totalEscalatedEventCount,
      };
    });

    let routerContextTokens: number | null = null;
    let routerContextWindowTokens: number | null = null;
    if (botThreadId !== null) {
      const records = yield* projections
        .getThreadRecords(botThreadId, ["providerTurns"], {
          latestProviderTurnUsageOnly: true,
        })
        .pipe(Effect.orElseSucceed(() => null));
      const usage = records?.providerTurns[0]?.tokenUsage;
      if (usage !== undefined) {
        routerContextTokens = usage.usedTokens;
        const maxTokens = usage.maxTokens ?? null;
        routerContextWindowTokens = maxTokens !== null && maxTokens > 0 ? maxTokens : null;
      }
    }

    const targets =
      settings === null
        ? []
        : threads.filter((shell) => isSupervisedTarget(shell, settings) && !isSettledTarget(shell));
    const laneShellById = new Map<ThreadId, OrchestrationV2ThreadShell>();
    const missingLaneIds: Array<ThreadId> = [];
    for (const target of targets) {
      const laneId = botLaneThreadIdFor(target.id);
      const laneShell = byId.get(laneId);
      if (laneShell === undefined) missingLaneIds.push(laneId);
      else laneShellById.set(laneId, laneShell);
    }
    let skipMissingShellLookup = true;
    if (missingLaneIds.length > 0) {
      // Omitting location includes archived lanes, which still exist but cannot be active targets.
      const laneSnapshot = yield* projections
        .getShellSnapshot({ threadIds: missingLaneIds })
        .pipe(Effect.orElseSucceed(() => null));
      skipMissingShellLookup = laneSnapshot !== null;
      if (laneSnapshot !== null) {
        for (const shell of laneSnapshot.threads) laneShellById.set(shell.id, shell);
        for (const shell of laneSnapshot.archivedThreads) laneShellById.set(shell.id, shell);
      }
    }
    const lanesOut = yield* Effect.forEach(
      targets,
      (shell) =>
        laneSummaryFor(shell, laneShellById, laneSnapshots, {
          skipMissingShellLookup,
          skipLanePathLookup: !mutate,
        }),
      { concurrency: 1 },
    );

    // Delivery blockers are derived live from persisted tasks rather than held in memory, so a
    // restart, a confirmation, or a sync never leaves a stale card behind.
    const deliveryItems: Array<BotRouterInboxItem> = [];
    const trackedDeliveryUrls = new Set<string>();
    if (settings !== null) {
      for (const item of persisted) {
        const issueUrl = item.delivery?.issue.url;
        if (issueUrl !== undefined) trackedDeliveryUrls.add(canonicalizeIssueUrl(issueUrl));
      }
      for (const { item, attention, targetThreadId } of deliveryCandidates) {
        const meituanRequirementsEnabled =
          item.delivery!.issue.provider !== "meituan" ||
          isMeituanServiceEnabled(settings, "requirements");
        deliveryItems.push({
          id: `delivery:${item.id}:v${item.version}:${attention.reason}`,
          kind: "delivery_attention",
          targetThreadId,
          targetTitle: item.title,
          laneThreadId: supervisedLaneThreadId(targetThreadId, settings, byId),
          summary: attention.summary,
          detail: null,
          requestId: null,
          createdAt: item.updatedAt,
          resolvedAt: null,
          delivery: {
            workItemId: item.id,
            projectId: item.projectId,
            workItemVersion: item.version,
            scopeRevision: item.delivery!.scope.revision,
            provider: item.delivery!.issue.provider,
            issueId: item.delivery!.issue.id,
            issueUrl: item.delivery!.issue.url,
            repository: item.delivery!.issue.repository,
            reason: attention.reason,
            progress: attention.progress,
            requiredPullRequests: NonNegativeInt.make(attention.requiredPullRequests),
            mergedPullRequests: NonNegativeInt.make(attention.mergedPullRequests),
            changedServices: NonNegativeInt.make(attention.changedServices),
            releasedServices: NonNegativeInt.make(attention.releasedServices),
            canConfirmScope: attention.canConfirmScope,
            canRefreshDelivery: attention.canRefreshDelivery,
            canCreateMcm: meituanRequirementsEnabled && attention.canCreateMcm,
            canSkipRelease: meituanRequirementsEnabled && attention.canSkipRelease,
            ...(attention.activeMcmThreadId === undefined
              ? {}
              : { activeMcmThreadId: attention.activeMcmThreadId }),
            ...(attention.stalePlanIds === undefined || attention.stalePlanIds.length === 0
              ? {}
              : {
                  stalePlanIds: attention.stalePlanIds
                    .slice(0, MAX_DELIVERY_PREVIEW_ITEMS)
                    .map((planId) => TrimmedNonEmptyString.make(planId)),
                }),
            pullRequests: item
              .delivery!.scope.requiredPullRequests.slice(0, MAX_DELIVERY_PREVIEW_ITEMS)
              .map((url) => ({
                url,
                merged: item.delivery!.evidence.pullRequests.some(
                  (pr) => pr.url === url && pr.merged,
                ),
              })),
            ...(item.delivery!.issue.provider === "meituan"
              ? {
                  services: item
                    .delivery!.scope.changedServices.slice(0, MAX_DELIVERY_PREVIEW_ITEMS)
                    .map((service) => ({
                      appkey: service.appkey,
                      target: service.target,
                      released: item.delivery!.evidence.releases.some(
                        (release) =>
                          release.completed &&
                          release.appkey === service.appkey &&
                          release.target === service.target &&
                          release.revision === service.revision,
                      ),
                    })),
                }
              : {}),
            errorDetail: item.delivery!.evidence.anomaly ?? item.delivery!.syncError ?? null,
          } satisfies BotRouterInboxDeliveryPayload,
        } satisfies BotRouterInboxItem);
      }
    }

    // Pre-triage cards are persisted, so they survive a restart. A proposal whose issue has since
    // entered an active delivery is dropped rather than shown beside its delivery card.
    const triageItems =
      Option.isSome(triage) && settings !== null
        ? yield* triage.value
            .listPendingInboxItems(trackedDeliveryUrls)
            .pipe(Effect.orElseSucceed(() => []))
        : [];

    // Pending approvals and questions are derived live from active runtime requests so a restart
    // or a resolution never leaves stale or duplicate cards.
    const pendingRequestItems: Array<BotRouterInboxItem> = [];
    if (settings !== null) {
      for (const shell of targets) {
        const laneThreadId = botLaneThreadIdFor(shell.id);
        const laneShell = laneShellById.get(laneThreadId);
        const candidates: Array<{
          readonly requestThreadId: ThreadId;
          readonly pending: NonNullable<OrchestrationV2ThreadShell["pendingRuntimeRequest"]>;
        }> = [];
        if (shell.pendingRuntimeRequest !== null) {
          candidates.push({ requestThreadId: shell.id, pending: shell.pendingRuntimeRequest });
        }
        if (
          laneShell !== undefined &&
          laneShell.deletedAt === null &&
          laneShell.archivedAt === null &&
          !isSettledTarget(laneShell) &&
          laneShell.pendingRuntimeRequest !== null
        ) {
          candidates.push({
            requestThreadId: laneShell.id,
            pending: laneShell.pendingRuntimeRequest,
          });
        }
        for (const candidate of candidates) {
          const item = yield* derivePendingRequestItem({
            supervisedShell: shell,
            requestThreadId: candidate.requestThreadId,
            pending: candidate.pending,
            laneThreadId,
          });
          if (item !== null) pendingRequestItems.push(item);
        }
      }
    }

    const { activeInboxEntries, resolvedStale } = yield* Effect.sync(() => {
      let resolved = false;
      const isDeferredHoldStale = (
        id: ThreadId,
        hold: PersistedDeferredLocalHold | undefined,
      ): boolean => {
        if (activeTargetIds !== null && !activeTargetIds.has(String(id))) return true;
        const shell = byId.get(id);
        if (shell === undefined) return activeTargetIds !== null;
        if (shell.deletedAt !== null || shell.archivedAt !== null || isSettledTarget(shell)) {
          return true;
        }
        return isDeferredLocalHoldExpired(hold, shell, nowEpochMs);
      };
      const active: Array<InboxEntry> = [];
      for (const entry of inbox) {
        const stale =
          entry.resolvedAtMs === null &&
          entry.updatedSeq <= snapshotSeq &&
          entry.kind !== "issue_create_confirm" &&
          entry.kind !== "briefing" &&
          entry.targetThreadId !== null &&
          // BotWatchdogService records bot_router self-health cards against botThreadId, which
          // isSupervisedTarget intentionally excludes and may be missing/archived when unhealthy.
          (botThreadId === null || entry.targetThreadId !== botThreadId) &&
          ((activeTargetIds !== null && !activeTargetIds.has(String(entry.targetThreadId))) ||
            ((activeTargetIds !== null || byId.has(entry.targetThreadId)) &&
              (isMilestoneReadyStale(entry, byId.get(entry.targetThreadId), nowEpochMs) ||
                isDecisionNeededStale(entry, byId.get(entry.targetThreadId)))));
        if (stale) {
          if (mutate) {
            entry.resolvedAtMs = nowEpochMs;
            inboxMutationSeq += 1;
            resolved = true;
          }
          continue;
        }
        if (entry.resolvedAtMs === null) active.push(entry);
      }
      if (mutate) {
        for (const id of deferredLocalThreadIds) {
          if ((deferredLocalHolds.get(id)?.updatedSeq ?? 0) > snapshotSeq) continue;
          if (isDeferredHoldStale(id, deferredLocalHolds.get(id))) {
            markDeferralCleared(id);
            deferredLocalThreadIds.delete(id);
            deferredLocalHolds.delete(id);
            lastEscalatedByKey.delete(`${String(id)}\0defer_local`);
            lastEscalatedByKey.delete(`${String(id)}\0awaiting_decision`);
            inboxMutationSeq += 1;
            resolved = true;
          }
        }
        for (const id of deferredLocalHolds.keys()) {
          if ((deferredLocalHolds.get(id)?.updatedSeq ?? 0) > snapshotSeq) continue;
          if (
            !deferredLocalThreadIds.has(id) &&
            isDeferredHoldStale(id, deferredLocalHolds.get(id))
          ) {
            markDeferralCleared(id);
            deferredLocalHolds.delete(id);
            lastEscalatedByKey.delete(`${String(id)}\0defer_local`);
            lastEscalatedByKey.delete(`${String(id)}\0awaiting_decision`);
            inboxMutationSeq += 1;
            resolved = true;
          }
        }
      }
      return {
        activeInboxEntries: active.map((entry) => toInboxItemOf(entry, byId)),
        resolvedStale: resolved,
      };
    });
    if (mutate && resolvedStale) {
      yield* schedulePersistInbox();
    }

    const sortedInboxItems = [
      ...activeInboxEntries,
      ...pendingRequestItems,
      ...deliveryItems,
      ...triageItems,
    ].toSorted(
      (left, right) =>
        BOT_ROUTER_INBOX_KIND_PRIORITY[left.kind] - BOT_ROUTER_INBOX_KIND_PRIORITY[right.kind] ||
        right.createdAt.localeCompare(left.createdAt),
    );

    const recentMessagesByThreadId = new Map<
      ThreadId,
      ReadonlyArray<BotRouterInboxRecentMessage>
    >();
    if (mutate && typeof projections.getThreadRecords === "function") {
      const threadIdsToRead = new Set<ThreadId>();
      for (const item of sortedInboxItems) {
        if (item.kind === "briefing") continue;
        const previewThreadId =
          item.kind === "approval" || item.kind === "user_input"
            ? (item.requestThreadId ?? item.targetThreadId)
            : item.targetThreadId;
        if (previewThreadId !== null) {
          threadIdsToRead.add(previewThreadId);
        }
      }
      if (threadIdsToRead.size > 0) {
        const loaded = yield* Effect.forEach(
          [...threadIdsToRead],
          (threadId) =>
            projections
              .getThreadRecords(threadId, ["messages"], {
                messageRoles: ["user", "assistant"],
                recentMessageLimit: INBOX_RECENT_MESSAGE_FETCH_LIMIT,
              })
              .pipe(
                Effect.map((records) => ({
                  threadId,
                  messages: extractRecentInboxMessages(records?.messages ?? []),
                })),
                Effect.orElseSucceed(() => ({
                  threadId,
                  messages: [] as ReadonlyArray<BotRouterInboxRecentMessage>,
                })),
              ),
          { concurrency: 4 },
        );
        for (const entry of loaded) {
          if (entry.messages.length > 0) {
            recentMessagesByThreadId.set(entry.threadId, entry.messages);
          }
        }
      }
    }

    const inboxItems = sortedInboxItems.map((item) => {
      if (item.kind === "briefing") return item;
      const previewThreadId =
        item.kind === "approval" || item.kind === "user_input"
          ? (item.requestThreadId ?? item.targetThreadId)
          : item.targetThreadId;
      const recentMessages =
        previewThreadId !== null ? recentMessagesByThreadId.get(previewThreadId) : undefined;
      return recentMessages !== undefined ? { ...item, recentMessages } : item;
    });

    let latestRouterMessage: BotRouterInboxRecentMessage | undefined;
    if (
      mutate &&
      settings?.botEnabled === true &&
      botThreadId !== null &&
      typeof projections.getThreadRecords === "function"
    ) {
      latestRouterMessage = yield* projections
        .getThreadRecords(botThreadId, ["messages"], {
          messageRoles: ["assistant"],
          recentMessageLimit: INBOX_RECENT_MESSAGE_FETCH_LIMIT,
        })
        .pipe(
          Effect.map((records) => {
            const messages = extractRecentInboxMessages(
              records?.messages ?? [],
              LATEST_ROUTER_MESSAGE_MAX_CHARS,
            );
            return messages.findLast((message) => message.role === "assistant");
          }),
          Effect.orElseSucceed(() => undefined),
        );
    }

    return {
      enabled: settings?.botEnabled ?? false,
      botThreadId,
      routerContextTokens:
        routerContextTokens === null ? null : NonNegativeInt.make(routerContextTokens),
      routerContextWindowTokens:
        routerContextWindowTokens === null ? null : PositiveInt.make(routerContextWindowTokens),
      totalBypassedEventCount: NonNegativeInt.make(bypassedTotal),
      totalEscalatedEventCount: NonNegativeInt.make(escalatedTotal),
      inboxItems,
      lanes: lanesOut,
      ...(latestRouterMessage === undefined ? {} : { latestRouterMessage }),
      updatedAt: IsoDateTime.make(DateTime.formatIso(now)),
    } satisfies BotRouterOverviewSnapshot;
  });

  const getRouterOverview: BotSupervisionLaneService["Service"]["getRouterOverview"] = Effect.fn(
    "BotSupervisionLaneService.getRouterOverview",
  )(function* () {
    return yield* buildRouterOverview(true);
  });

  const getRouterOverviewReadOnly: BotSupervisionLaneService["Service"]["getRouterOverviewReadOnly"] =
    Effect.fn("BotSupervisionLaneService.getRouterOverviewReadOnly")(function* () {
      return yield* buildRouterOverview(false);
    });

  // Warm persisted inbox entries on startup so the first hot-path escalation never stalls on fs I/O.
  yield* loadInbox();

  return BotSupervisionLaneService.of({
    ensureLane,
    dispatchToLane,
    escalateFromLane,
    recordBypassedEvent,
    recordEscalation,
    recordEscalationDurable,
    resolveInboxItems,
    listUnresolvedInboxDedupeKeys,
    dismissInboxItem,
    dismissInboxItems,
    getRouterOverview,
    getRouterOverviewReadOnly,
    proposeIssueCreate,
    reportBriefing,
    confirmIssueCreate,
    executeIssueCreateProposal,
    actOnTriageProposal,
    syncLaneModels,
    handoffOpenPullRequestsToBot,
    recordBotLaunchedThread,
    notifyBotLaunchedMilestone,
    isLocalDeliveryDeferred,
    clearLocalDeliveryDeferral,
    isDecisionSourceDismissed,
    notifyOverviewChanged: Effect.fn("BotSupervisionLaneService.notifyOverviewChanged")(
      function* () {
        yield* notifyOverviewChanged;
      },
    ),
    pruneStaleInboxEntries,
    subscribeOverviewRefreshes: Stream.fromPubSub(overviewRefreshes),
  });
});

export const layer = Layer.effect(BotSupervisionLaneService, make);
