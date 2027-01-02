import { isManagedExecutionThread } from "../orchestration-v2/managedExecutionThread.ts";
import {
  type BotRouterInboxItemKind,
  type ChatAttachment,
  CommandId,
  IsoDateTime,
  MessageId,
  MilestoneId,
  type MilestoneEvent,
  type OrchestrationMessageContext,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Notification,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type PlanId,
  type ProjectId,
  type RunId,
  type ServerSettings as ServerSettingsType,
  ThreadId,
  type ThreadPullRequestKey,
  type ThreadPullRequestLink,
  TrimmedNonEmptyString,
  TurnItemId,
  type WorkItem,
  type WorkItemId,
  botLaneTargetThreadId,
  botLaneThreadIdFor,
  effectiveBotName,
  isBotLaneThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  botMentionReceiptTurnItemId,
  messageMentionsBot,
  parseLeadingBotMention,
} from "@t3tools/shared/botMention";
import {
  backgroundWorkHoldsCompletion,
  monitorHoldsWakeCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  latestExecutedRun,
  latestRootProviderFailure,
  latestUnheldRun,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { IDLE_COMPACTION_MESSAGE_ID_PREFIX } from "../orchestration-v2/IdleCompaction.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestWatchService from "../pullRequest/PullRequestWatchService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  threadPullRequestKeyOf,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as WorkItems from "../work-items/WorkItemService.ts";
import { isDeliveryCompleteAndSynced } from "../work-items/deliveryDecision.ts";
import * as BotMemoryEvolutionService from "./BotMemoryEvolutionService.ts";
import * as BotSemanticInspector from "./BotSemanticInspector.ts";
import * as BotService from "./BotService.ts";
import * as BotSupervisionLaneService from "./BotSupervisionLaneService.ts";
import { botDecisionPlanDedupeKey, botDecisionRunDedupeKey } from "./BotSupervisionLaneService.ts";
import * as BotWatchdogService from "./BotWatchdogService.ts";
import { formatBotReplyLanguageDirective, resolveBotWorkspaceDir } from "./botCharter.ts";
import { extractReferencedLocalThreadIds, truncateChars } from "./botMemoryScoring.ts";
import { deriveDeliveryAttention, type BotDeliveryAttention } from "./botDeliveryDerivation.ts";
import {
  MAX_PERSISTED_COMPLETED_DELIVERY_WAKES,
  MAX_PERSISTED_FAILED_RUN_WAKE_KEYS,
  MAX_PERSISTED_PR_FAULT_ENTRIES,
  PR_FAULT_MAX_ESCALATIONS,
  decodeSupervisionReconcileState,
  encodeSupervisionReconcileState,
  evaluateLocalGitDeliveryState,
  evaluatePrFaultAction,
  extractOpenPullRequestFaults,
  backgroundWorkHoldsMilestoneCompletion,
  hasOpenLinkedPullRequest,
  isAutoWatchableOpenPullRequest,
  isCompletedThreadDecisionEligible,
  isCompletedThreadShellDeliveryEligible,
  isExplicitlyUnwatchedPullRequest,
  isHandedBackOpenPullRequest,
  isPullRequestFaultDimensionResolved,
  isPullRequestFaultKind,
  isPullRequestFaultResolved,
  isPullRequestWatchAwaitingWork,
  isSettledThreadShell,
  isThreadActivelyRunning,
  mergeUnresolvedFaultDimensions,
  prFaultCardDedupeKeyPrefixes,
  pullRequestFaultFingerprint,
  shouldSkipCompletedDeliveryWake,
  type LocalDeliveryCheckoutStatus,
  type PersistedCompletedDeliveryWake,
  type PersistedPrFaultEntry,
  type PullRequestFaultKind,
} from "./botSupervisionReconcile.ts";

const COALESCE_WINDOW = "2 seconds";
const MAX_CONSECUTIVE_FAILURE_WAKES = 3;
const ESCALATION_FAILURE_WAKE = MAX_CONSECUTIVE_FAILURE_WAKES + 1;
const MAX_CONSECUTIVE_LANE_COMPLETION_WAKES = 4;
const MAX_TRACKED_MENTION_IDS = 500;
const MAX_TRACKED_COMPLETED_WAKE_RECEIVERS = 500;
const MAX_HELD_COMPLETED_RUN_MILESTONES = 500;
const MENTION_EXCERPT_MAX_CHARS = 600;
const PR_FAULT_GRACE_PERIOD = "2 minutes";
const MAX_PR_FAULT_LANE_READ_RETRIES = 2;
const COMPLETED_RUN_WAKE_LANE_RETRY_DELAY = "5 seconds";
const WATCH_RECONCILE_DEDUPE_WINDOW_MS = 2_000;
const STARTUP_RECONCILE_DELAY = "15 seconds";
const MAX_TRACKED_RECONCILE_KEYS = 500;
const MAX_CONCURRENT_DECISION_INSPECTIONS = 3;
const MAX_INSPECTED_DECISION_RUN_KEYS = 500;
const SUPERVISION_RECONCILE_STATE_FILE = "supervision-reconcile-state.json";

const PR_FAULT_DESCRIPTIONS: Record<PullRequestFaultKind, string> = {
  failing: "CI checks failing",
  conflicting: "merge conflicts",
  "changes-requested": "changes requested",
};

function describePullRequestFaults(faults: ReadonlyArray<PullRequestFaultKind>): string {
  return faults.map((fault) => PR_FAULT_DESCRIPTIONS[fault]).join(", ");
}

const ACTIVE_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

const SUPERVISION_THREAD_INBOX_KINDS: ReadonlyArray<BotRouterInboxItemKind> = [
  "milestone_ready",
  "approval",
  "user_input",
  "decision_needed",
  "watchdog_circuit_open",
  "watchdog_confirmation",
  "lane_attention",
  "mention",
];

function isHtmlRenderTurnItem(item: OrchestrationV2TurnItem): boolean {
  if (item.type !== "dynamic_tool") return false;
  const toolName = item.toolName?.toLowerCase() ?? "";
  if (toolName.endsWith("html_render")) return true;
  if (
    toolName.endsWith("tool_call") &&
    item.input !== null &&
    typeof item.input === "object" &&
    "name" in item.input &&
    (item.input as { readonly name?: unknown }).name === "html_render"
  ) {
    return true;
  }
  return false;
}

function extractProposedPlanSummary(markdown: string): string {
  for (const rawLine of markdown.replaceAll("\r\n", "\n").split("\n")) {
    const cleaned = rawLine
      .trim()
      .replace(/^#{1,6}\s+/u, "")
      .replace(/^[-*+]\s+/u, "")
      .trim();
    if (cleaned.length > 0) {
      return truncateChars(cleaned, 200);
    }
  }
  return "";
}

type CompletedRunSettledMilestoneEvent = Extract<MilestoneEvent, { type: "thread.run_settled" }>;
type MonitorCompletedRunStamp = NonNullable<
  Extract<OrchestrationV2Notification["source"], { readonly kind: "monitor" }>["completedRuns"]
>[number];

interface PendingDeliveryHooks {
  readonly onDelivered?: (() => Effect.Effect<void>) | undefined;
  readonly onDropped?: (() => void) | undefined;
  readonly onLaneReadUnavailable?: (() => Effect.Effect<void>) | undefined;
}

type MergedVisiblePullRequestRead =
  | {
      readonly ok: true;
      readonly visibleLinks: ReadonlyArray<ThreadPullRequestLink>;
      readonly watchOwnerThreadIdByPrKey: ReadonlyMap<string, ThreadId>;
    }
  | { readonly ok: false };

interface DeliveryExceptionCheck {
  readonly workItemId: WorkItemId;
  readonly version: number;
  readonly threadId: ThreadId;
}

interface PendingWakeItem extends PendingDeliveryHooks {
  readonly event: MilestoneEvent;
  readonly thread: OrchestrationV2ThreadShell;
  readonly escalation: boolean;
  readonly laneCycleLimit?: boolean | undefined;
  readonly customSummary?: string | undefined;
  readonly customText?: string | undefined;
  readonly requiresAutoRemediate?: boolean | undefined;
  readonly onAutoRemediateDisabled?: (() => Effect.Effect<void>) | undefined;
  readonly validateBeforeDispatch?:
    | ((
        latestShell: OrchestrationV2ThreadShell | null,
        latestVisibleLinks: ReadonlyArray<ThreadPullRequestLink> | null,
      ) => boolean)
    | undefined;
  readonly prFaultEpoch?: { readonly entryKey: string; readonly expectedEpoch: number } | undefined;
  readonly validateFinalTargetShell?: ((shell: OrchestrationV2ThreadShell) => boolean) | undefined;
  readonly completedRunRetryEpoch?: number | undefined;
  readonly failedRunId?: RunId | undefined;
  readonly deliveryExceptionCheck?: DeliveryExceptionCheck | undefined;
}

interface PendingLaneCustomInstruction {
  readonly summary: string;
  readonly text?: string | undefined;
  readonly outcome: "failed" | "updated" | "completed";
  readonly formatSummary?: ((targetTitle: string) => string) | undefined;
}

interface PendingLaneItem extends PendingDeliveryHooks {
  readonly event: MilestoneEvent;
  readonly thread: OrchestrationV2ThreadShell;
  readonly custom?: PendingLaneCustomInstruction | undefined;
  readonly requiresAutoRemediate?: boolean | undefined;
  readonly requiresGlobalSupervision?: boolean | undefined;
  readonly suppressRouterFallback?: boolean | undefined;
  readonly localDeliveryCheck?: boolean | undefined;
  readonly localDeliverySummary?: string | undefined;
  readonly onAutoRemediateDisabled?: (() => Effect.Effect<void>) | undefined;
  readonly onDegradedFallback?: (() => Effect.Effect<void>) | undefined;
  readonly validateBeforeDispatch?:
    | ((
        latestShell: OrchestrationV2ThreadShell | null,
        latestVisibleLinks: ReadonlyArray<ThreadPullRequestLink> | null,
      ) => boolean)
    | undefined;
  readonly completedRunRetryCount?: number | undefined;
  readonly completedRunRetryEpoch?: number | undefined;
  readonly prFaultEpoch?: { readonly entryKey: string; readonly expectedEpoch: number } | undefined;
  readonly validateFinalTargetShell?: ((shell: OrchestrationV2ThreadShell) => boolean) | undefined;
  readonly failedRunId?: RunId | undefined;
  readonly deliveryExceptionCheck?: DeliveryExceptionCheck | undefined;
}

export interface RouteLeadingBotMentionInput<E = never> {
  readonly commandId: CommandId;
  readonly messageId: MessageId;
  readonly threadId: ThreadId;
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly hasExistingReceipt?: () => Effect.Effect<boolean>;
  readonly prepareAttachments?: (botThreadId: ThreadId) => Effect.Effect<
    {
      readonly attachments: ReadonlyArray<ChatAttachment>;
      readonly context?: OrchestrationMessageContext | undefined;
      readonly releaseOnFailure?: (error: Orchestrator.OrchestratorV2Error) => Effect.Effect<void>;
    },
    E
  >;
}

export interface RouteLeadingBotMentionResult {
  readonly sequence: number;
  readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
}

export class BotWatchReactor extends Context.Service<
  BotWatchReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Lightweight check for whether a user message starts with a leading `@<bot>` mention. */
    readonly isLeadingMention: (input: {
      readonly threadId?: ThreadId | undefined;
      readonly text: string;
      readonly context?: OrchestrationMessageContext | undefined;
    }) => Effect.Effect<boolean>;
    /**
     * Routes a user message that begins with `@<bot>` directly to Bot, enabling supervision and
     * persisting a non-context `system_notice` receipt on the source thread. Returns `null` when
     * the message should continue through normal thread dispatch.
     */
    readonly routeLeadingMention: <E = never>(
      input: RouteLeadingBotMentionInput<E>,
    ) => Effect.Effect<RouteLeadingBotMentionResult | null, E | Orchestrator.OrchestratorV2Error>;
    readonly reconcileWatchedThread: (
      threadId: ThreadId,
      reason?: "watch_added" | "mcp_watch" | "startup",
    ) => Effect.Effect<void>;
  }
>()("t3/assistant/BotWatchReactor") {}

function formatMentionExcerpt(text: string): string {
  const normalized = text.trim().replace(/\r\n/g, "\n");
  const chars = Array.from(normalized);
  if (chars.length <= MENTION_EXCERPT_MAX_CHARS) return normalized;
  return `${chars.slice(0, MENTION_EXCERPT_MAX_CHARS).join("")}…`;
}

function outcomeForItems(
  items: ReadonlyArray<PendingWakeItem>,
): OrchestrationV2Notification["outcome"] {
  if (
    items.some(
      (item) =>
        item.escalation ||
        item.laneCycleLimit === true ||
        (item.event.type === "thread.run_settled" && item.event.outcome === "failed") ||
        (item.event.type === "pr.watch_wake" && item.event.outcome === "failed"),
    )
  ) {
    return "failed";
  }
  return "completed";
}

function summaryForItems(items: ReadonlyArray<PendingWakeItem>): typeof TrimmedNonEmptyString.Type {
  if (items.length === 1) {
    const item = items[0]!;
    if (item.customSummary !== undefined) {
      return TrimmedNonEmptyString.make(item.customSummary);
    }
    if (item.laneCycleLimit === true) {
      return TrimmedNonEmptyString.make(
        `Supervision lane cycle limit reached on "${item.thread.title}"`,
      );
    }
    if (item.escalation) {
      return TrimmedNonEmptyString.make(`Auto-remediation limit reached on "${item.thread.title}"`);
    }
    switch (item.event.type) {
      case "thread.run_settled":
        return TrimmedNonEmptyString.make(`Thread "${item.thread.title}" ${item.event.outcome}`);
      case "pr.watch_wake":
        return TrimmedNonEmptyString.make(
          item.event.summary.trim() || `Watched PR update on "${item.thread.title}"`,
        );
      default:
        return TrimmedNonEmptyString.make(`Update on "${item.thread.title}"`);
    }
  }
  return TrimmedNonEmptyString.make(`${items.length} supervised thread updates`);
}

function formatWakeItem(item: PendingWakeItem, threadLink: string, autoRemediate: boolean): string {
  const { event, thread } = item;
  if (item.customText !== undefined) {
    return `- ${threadLink} (${thread.id}): ${item.customText}`;
  }
  if (item.laneCycleLimit === true) {
    return `- ${threadLink} (${thread.id}): Supervision lane cycle limit reached${event.type === "thread.run_settled" ? ` (runId: ${event.runId})` : ""}: the lane kept waking without human intervention. Stop automatic lane retries, summarize the pending work, and ask the user for direction.`;
  }
  if (item.escalation) {
    return `- ${threadLink} (${thread.id}): Run failed repeatedly: auto-remediation retry limit reached; stop automatic retries, summarize the failure, and ask the user for direction.`;
  }
  switch (event.type) {
    case "thread.run_settled":
      if (event.outcome === "failed") {
        const guidance = autoRemediate
          ? "Read its latest run with `t3_thread_read`; if the failure is actionable and unambiguous, instruct it via `t3_thread_send` (or launch a worktree fix thread) to remediate, otherwise report to the user."
          : "Read its latest run with `t3_thread_read`, summarize what failed, and ask the user how to proceed.";
        return `- ${threadLink} (${thread.id}): Run failed (runId: ${event.runId}). ${guidance}`;
      }
      return `- ${threadLink} (${thread.id}): Run completed (runId: ${event.runId}). Read the outcome with \`t3_thread_read\` and report concise results or follow up as needed.`;
    case "pr.watch_wake": {
      const prs = event.pullRequests.map((pr) => `${pr.repository}#${pr.number}`).join(", ");
      const guidance = autoRemediate
        ? "Inspect the PR (`pull_request_read`) and remediate actionable CI/review issues before reporting to the user."
        : "Inspect the PR (`pull_request_read`) and report the update to the user.";
      return `- ${threadLink} (${thread.id}): PR watch update (${prs || "PR"}, outcome: ${event.outcome}${event.watchEnded ? ", watch ended" : ""}): ${event.summary}. ${guidance}`;
    }
    default:
      return `- ${threadLink} (${thread.id}): Supervised update received.`;
  }
}

/** A watched pull request whose watch has not ended still needs CI/review follow-up. */
function hasUnresolvedPullRequestFollowUp(shell: OrchestrationV2ThreadShell): boolean {
  return threadPullRequestsOf(shell).some(isPullRequestWatchAwaitingWork);
}

function hasUnresolvedPullRequestFollowUpLinks(
  links: ReadonlyArray<ThreadPullRequestLink>,
  autoWatchEnabled: boolean,
): boolean {
  return links.some(
    (link) =>
      isPullRequestWatchAwaitingWork(link) ||
      (autoWatchEnabled && isAutoWatchableOpenPullRequest(link)),
  );
}

/** Check whether a newer or active run has already superseded this completion milestone. */
function isRunCompletionSuperseded(thread: OrchestrationV2ThreadShell, runId: RunId): boolean {
  return (
    thread.activeRunId !== null || (thread.latestRunId !== null && thread.latestRunId !== runId)
  );
}

/** Suppress run-completion wakes/cards when background work, subagents, or a newer run still hold the thread. */
function isRunCompletionSupersededOrHeld(
  thread: OrchestrationV2ThreadShell,
  runId: RunId,
): boolean {
  return (
    backgroundWorkHoldsMilestoneCompletion(thread) ||
    monitorHoldsWakeCompletion(thread) ||
    (thread.runningSubagentCount ?? 0) > 0 ||
    thread.blockedOnThreadWait === true ||
    isRunCompletionSuperseded(thread, runId)
  );
}

function isRunCompletionHeldOnlyByPullRequestWatch(
  thread: OrchestrationV2ThreadShell,
  runId: RunId,
): boolean {
  return (
    thread.latestRunId === runId &&
    !isThreadActivelyRunning(thread) &&
    !monitorHoldsWakeCompletion(thread) &&
    backgroundWorkHoldsMilestoneCompletion(thread)
  );
}

function isCompletedRunTargetEligible(
  thread: OrchestrationV2ThreadShell | null,
  settings: ServerSettingsType | null,
): thread is OrchestrationV2ThreadShell {
  return (
    settings !== null &&
    settings.botEnabled &&
    settings.botThreadId !== null &&
    thread !== null &&
    thread.id !== settings.botThreadId &&
    !isBotLaneThreadId(thread.id) &&
    !isManagedExecutionThread(thread) &&
    thread.delegatedFrom == null &&
    thread.deletedAt === null &&
    thread.archivedAt === null &&
    !isSettledThreadShell(thread) &&
    thread.lineage.relationshipToParent !== "subagent" &&
    thread.lineage.sideChat !== true &&
    !settings.botExcludedThreadIds.includes(thread.id) &&
    (settings.botGlobalSupervision || settings.botWatchedThreadIds.includes(thread.id))
  );
}

function isCompletedRunSettledItem<T extends { readonly event: MilestoneEvent }>(
  item: T,
): item is T & { readonly event: CompletedRunSettledMilestoneEvent } {
  return item.event.type === "thread.run_settled" && item.event.outcome === "completed";
}

function isThreadEligibleForWake(
  shell: OrchestrationV2ThreadShell | null,
  settings: ServerSettingsType,
): shell is OrchestrationV2ThreadShell {
  return (
    shell !== null &&
    !isBotLaneThreadId(shell.id) &&
    !isManagedExecutionThread(shell) &&
    shell.delegatedFrom == null &&
    shell.deletedAt === null &&
    shell.archivedAt === null &&
    !isSettledThreadShell(shell) &&
    !settings.botExcludedThreadIds.includes(shell.id) &&
    (settings.botGlobalSupervision || settings.botWatchedThreadIds.includes(shell.id))
  );
}

function applyLinkUpdateToList(
  existing: ReadonlyArray<ThreadPullRequestLink>,
  updatedLink: ThreadPullRequestLink,
): Array<ThreadPullRequestLink> {
  const merged: Array<ThreadPullRequestLink> = [];
  let replaced = false;
  for (const link of existing) {
    if (!threadPullRequestKeysEqual(link, updatedLink)) {
      merged.push(link);
      continue;
    }
    if (replaced) continue;
    replaced = true;
    merged.push(updatedLink);
  }
  if (!replaced) merged.push(updatedLink);
  return merged;
}

function isFresherPullRequestLink(
  candidate: ThreadPullRequestLink,
  current: ThreadPullRequestLink,
): boolean {
  if (candidate.snapshot === null) return false;
  if (current.snapshot === null) return true;
  const candidateTime = Date.parse(candidate.snapshot.syncedAt);
  const currentTime = Date.parse(current.snapshot.syncedAt);
  if (Number.isNaN(candidateTime) || Number.isNaN(currentTime)) {
    return candidate.snapshot.syncedAt.localeCompare(current.snapshot.syncedAt) > 0;
  }
  return candidateTime > currentTime;
}

function mergeVisiblePullRequests(
  primaryVisible: ReadonlyArray<ThreadPullRequestLink>,
  secondaryVisible: ReadonlyArray<ThreadPullRequestLink>,
): Array<ThreadPullRequestLink> {
  const merged: Array<ThreadPullRequestLink> = [...primaryVisible];
  for (const link of secondaryVisible) {
    const existingIndex = merged.findIndex((existing) =>
      threadPullRequestKeysEqual(existing, link),
    );
    if (existingIndex === -1) {
      merged.push(link);
      continue;
    }
    const existing = merged[existingIndex]!;
    if (isFresherPullRequestLink(link, existing)) {
      merged[existingIndex] = link;
    }
  }
  return merged;
}

function readOptionalServiceMember<A>(read: () => A | null | undefined): A | null {
  try {
    return read() ?? null;
  } catch {
    return null;
  }
}

function recordMilestoneEscalationDurable(
  lane: Pick<
    BotSupervisionLaneService.BotSupervisionLaneService["Service"],
    "recordEscalation" | "recordEscalationDurable"
  >,
  input: BotSupervisionLaneService.BotSupervisionRecordEscalationInput,
) {
  const recordEscalationDurable = readOptionalServiceMember(() => lane.recordEscalationDurable);
  return (
    recordEscalationDurable !== null
      ? recordEscalationDurable(input)
      : lane.recordEscalation(input).pipe(Effect.as(true))
  ).pipe(Effect.ignore);
}

function overlaySyncedPullRequestShell(
  shell: OrchestrationV2ThreadShell,
  payload: OrchestrationV2AppThread,
): OrchestrationV2ThreadShell {
  return {
    ...shell,
    title: payload.title,
    archivedAt: payload.archivedAt,
    settledAt: payload.settledAt,
    settledOverride: payload.settledOverride,
    deletedAt: payload.deletedAt,
    ...(payload.pullRequests !== undefined ? { pullRequests: payload.pullRequests } : {}),
    ...(payload.linkedPullRequest !== undefined
      ? { linkedPullRequest: payload.linkedPullRequest }
      : {}),
    ...(payload.branchPullRequest !== undefined
      ? { branchPullRequest: payload.branchPullRequest }
      : {}),
  };
}

const RUN_ORDINAL_SUFFIX = /:ordinal:(\d+)$/;

function parseRunOrdinal(runId: string | null | undefined): number | undefined {
  if (runId == null) return undefined;
  const match = RUN_ORDINAL_SUFFIX.exec(runId);
  if (match === null) return undefined;
  const ordinal = Number(match[1]);
  return Number.isSafeInteger(ordinal) && ordinal > 0 ? ordinal : undefined;
}

function eventRunOrdinal(event: {
  readonly payload: { readonly ordinal: number; readonly id: RunId };
}): number | undefined {
  const ordinal = event.payload.ordinal;
  if (Number.isSafeInteger(ordinal) && ordinal > 0) return ordinal;
  return parseRunOrdinal(event.payload.id);
}

function isRunOlderThan(
  candidateRunId: RunId,
  referenceRunId: RunId,
  candidateOrdinal?: number,
): boolean {
  const candidate = candidateOrdinal ?? parseRunOrdinal(candidateRunId);
  const reference = parseRunOrdinal(referenceRunId);
  return candidate !== undefined && reference !== undefined && candidate < reference;
}

function isRunNewerThan(
  candidateRunId: RunId,
  referenceRunId: RunId,
  candidateOrdinal?: number,
): boolean {
  const candidate = candidateOrdinal ?? parseRunOrdinal(candidateRunId);
  const reference = parseRunOrdinal(referenceRunId);
  return candidate !== undefined && reference !== undefined && candidate > reference;
}

function hasOtherRunChanged(
  runChangedTargets: ReadonlyMap<ThreadId, ReadonlyMap<RunId, number | undefined>>,
  threadId: ThreadId,
  ownRunId: RunId | undefined,
): boolean {
  const changedRuns = runChangedTargets.get(threadId);
  if (changedRuns === undefined || changedRuns.size === 0) return false;
  if (ownRunId === undefined) return true;
  const ownOrdinal = parseRunOrdinal(ownRunId);
  for (const [runId, changedOrdinal] of changedRuns) {
    if (runId === ownRunId) continue;
    const effectiveChangedOrdinal = changedOrdinal ?? parseRunOrdinal(runId);
    if (
      ownOrdinal !== undefined &&
      effectiveChangedOrdinal !== undefined &&
      effectiveChangedOrdinal < ownOrdinal
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function runSettledMilestoneDedupeKey(threadId: ThreadId): string {
  return `${String(threadId)}\0milestone_ready`;
}

function isSilentIdleCompactionRun(run: Pick<OrchestrationV2Run, "userMessageId">): boolean {
  return (
    typeof run.userMessageId === "string" &&
    run.userMessageId.startsWith(IDLE_COMPACTION_MESSAGE_ID_PREFIX)
  );
}

function isCompletedRunWakeStale(
  latest: OrchestrationV2ThreadShell | null,
  settings: ServerSettingsType,
  runId: RunId,
): boolean {
  return (
    latest === null ||
    !settings.botEnabled ||
    settings.botThreadId === null ||
    latest.deletedAt !== null ||
    latest.archivedAt !== null ||
    isSettledThreadShell(latest) ||
    settings.botExcludedThreadIds.includes(latest.id) ||
    (!settings.botGlobalSupervision && !settings.botWatchedThreadIds.includes(latest.id)) ||
    isRunCompletionSupersededOrHeld(latest, runId)
  );
}

function laneSummaryForItem(
  item: PendingLaneItem,
  targetTitle: string = item.thread.title,
): string {
  if (item.custom !== undefined) {
    return item.custom.formatSummary?.(targetTitle) ?? item.custom.summary;
  }
  switch (item.event.type) {
    case "thread.run_settled":
      if (item.event.outcome === "failed") {
        return `Run failed on "${targetTitle}" (runId: ${item.event.runId})`;
      }
      return hasUnresolvedPullRequestFollowUp(item.thread)
        ? `Run completed on "${targetTitle}" with a watched pull request still open`
        : `Run completed on "${targetTitle}"`;
    case "pr.watch_wake":
      return item.event.summary.trim() || `Watched pull request update on "${targetTitle}"`;
    default:
      return `Update on "${targetTitle}"`;
  }
}

function laneOutcomeForItems(
  items: ReadonlyArray<PendingLaneItem>,
): "failed" | "updated" | "completed" {
  if (
    items.some((item) =>
      item.custom !== undefined
        ? item.custom.outcome === "failed"
        : (item.event.type === "thread.run_settled" && item.event.outcome === "failed") ||
          (item.event.type === "pr.watch_wake" && item.event.outcome === "failed"),
    )
  ) {
    return "failed";
  }
  // A watched PR merely changing state (review comments, new commits) is not a completion.
  if (
    items.some((item) =>
      item.custom !== undefined
        ? item.custom.outcome === "updated"
        : item.event.type === "pr.watch_wake" && item.event.outcome === "updated",
    )
  ) {
    return "updated";
  }
  return "completed";
}

function formatLaneItem(
  item: PendingLaneItem,
  threadLink: string,
  autoRemediate: boolean,
  targetTitle: string = item.thread.title,
): string {
  const { event, thread } = item;
  if (item.custom?.text !== undefined) {
    return `- ${threadLink} (${thread.id}): ${item.custom.text}`;
  }
  switch (event.type) {
    case "thread.run_settled":
      if (event.outcome === "failed") {
        return `- ${threadLink} (${thread.id}): Run failed (runId: ${event.runId}). Read the latest run with \`t3_thread_read\`. ${
          autoRemediate
            ? "If the failure is actionable and unambiguous, drive the coding thread with `t3_thread_send` (or launch a worktree fix thread on its branch) to fix and push. Never edit application code directly in this coordination workspace."
            : "Summarize the root cause and wait for the user's confirmation before any remediation; do not edit code or push."
        }`;
      }
      if (hasUnresolvedPullRequestFollowUp(thread)) {
        return `- ${threadLink} (${thread.id}): Run completed (runId: ${event.runId}) while a watched pull request is still open. Inspect the pull request and finish its CI/review follow-up. Stay silent while checks or reviews are still in progress; call \`t3_bot_lane_escalate\` (sourceRunId: "${event.runId}") only when it is ready (\`kind: "milestone_ready"\`) or blocked (\`kind: "blocker"\`) to report to the main Router.`;
      }
      if (item.localDeliverySummary !== undefined && autoRemediate) {
        return `- ${threadLink} (${thread.id}): Run completed (runId: ${event.runId}) with unpushed/local changes and no open pull request (${item.localDeliverySummary}). Inspect the thread with \`t3_thread_read\` and recall relevant repo conventions via \`t3_bot_memory\` (\`action: "search"\`, \`projectId: "${String(thread.projectId)}"\`) when helpful. First check if the thread is explicitly paused waiting for user confirmation of a plan/design/scope choice; if so, call \`t3_bot_lane_escalate\` with \`kind: "awaiting_decision"\` (putting a concise 1-sentence question in \`summary\`, \`sourceRunId: "${event.runId}"\`) and end silently without waking the main Router. Otherwise, if the user explicitly asked to keep changes local / not push yet (with no pending decision), call \`t3_bot_lane_escalate\` with \`kind: "defer_local"\` (sourceRunId: "${event.runId}") and end silently. Otherwise, verify delivery gates (independent code review, UI/mobile acceptance when applicable, required checks/tests, commit, push, PR creation, and \`watch_pull_request\` coverage); if required steps are missing, drive the coding thread directly with \`t3_thread_send\` to finish them and open the PR, then end silently without waking the main Router. Never auto-merge PRs or force-push without explicit user authorization. Call \`t3_bot_lane_escalate\` once with \`kind: "milestone_ready"\` (sourceRunId: "${event.runId}") only after confirming the gates pass, or with \`kind: "blocker"\` when a human intervention is needed.`;
      }
      return autoRemediate
        ? `- ${threadLink} (${thread.id}): Run completed (runId: ${event.runId}). Verify delivery gates with \`t3_thread_read\` (consulting \`t3_bot_memory\` / repo conventions as needed: tests/checks, code review, PR creation, and \`watch_pull_request\` coverage). If the thread is paused waiting on user plan/design/scope confirmation, call \`t3_bot_lane_escalate\` with \`kind: "awaiting_decision"\` (concise 1-sentence question in \`summary\`, \`sourceRunId: "${event.runId}"\`) and end silently. If the user explicitly asked to stay local without pushing (and no decision is pending), call \`t3_bot_lane_escalate\` with \`kind: "defer_local"\` (sourceRunId: "${event.runId}") and end silently. If required steps are missing or need fixes, drive the coding thread directly with \`t3_thread_send\` (or enable a PR watch) and end your turn silently without waking the main Router. Call \`t3_bot_lane_escalate\` once with \`kind: "milestone_ready"\` (sourceRunId: "${event.runId}") only after confirming the gates pass, or with \`kind: "blocker"\` when a human intervention is needed; otherwise end silently.`
        : `- ${threadLink} (${thread.id}): Run completed (runId: ${event.runId}). Verify the outcome with \`t3_thread_read\` only; do not edit code, push, or drive remediation automatically. Call \`t3_bot_lane_escalate\` once with \`kind: "milestone_ready"\` (sourceRunId: "${event.runId}") for a verified ready milestone, \`kind: "awaiting_decision"\` when waiting on user plan/design/scope confirmation, \`kind: "defer_local"\` when requested to stay local, or \`kind: "blocker"\` for an issue that needs the user's confirmation; otherwise end silently.`;
    case "pr.watch_wake": {
      const prs = event.pullRequests.map((pr) => `${pr.repository}#${pr.number}`).join(", ");
      const summary = item.custom?.formatSummary?.(targetTitle) ?? event.summary;
      return `- ${threadLink} (${thread.id}): Watched pull request update (${prs || "PR"}, outcome: ${event.outcome}${event.watchEnded ? ", watch ended" : ""}): ${summary}. ${
        autoRemediate
          ? "Inspect it (`pull_request_read`) and drive the coding thread with `t3_thread_send` (or launch a worktree fix thread on the PR branch) to remediate actionable CI or review issues. Never edit application code directly in this coordination workspace."
          : "Inspect it (`pull_request_read`), summarize the CI or review issue, and wait for the user's confirmation before any remediation; do not edit code or push."
      }`;
    }
    default:
      return `- ${threadLink} (${thread.id}): Supervised update received.`;
  }
}

const make = Effect.gen(function* () {
  const hub = yield* MilestoneHub.MilestoneHub;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const botService = yield* BotService.BotService;
  const watchdog = yield* Effect.serviceOption(BotWatchdogService.BotWatchdogService);
  const laneService = yield* Effect.serviceOption(
    BotSupervisionLaneService.BotSupervisionLaneService,
  );
  const memoryEvolution = yield* Effect.serviceOption(
    BotMemoryEvolutionService.BotMemoryEvolutionService,
  );
  const semanticInspector = yield* Effect.serviceOption(BotSemanticInspector.BotSemanticInspector);
  const eventSink = yield* Effect.serviceOption(EventSink.EventSinkV2);
  const ids = yield* Effect.serviceOption(IdAllocator.IdAllocatorV2);
  const pullRequestWatches = yield* Effect.serviceOption(
    PullRequestWatchService.PullRequestWatchService,
  );
  const workItems = yield* Effect.serviceOption(WorkItems.WorkItemService);
  const backgroundPolicy = yield* Effect.serviceOption(BackgroundPolicy.BackgroundPolicy);
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const path = yield* Effect.serviceOption(Path.Path);
  const managedFolders = yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders);
  const projectService = yield* Effect.serviceOption(ProjectService.ProjectService);
  const gitVcsDriver = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);
  const serviceScope = yield* Effect.scope;
  const random = yield* SecureRandom.SecureRandom;
  const readServerSettingsSafe = () =>
    serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));

  const failureWakeCounts = new Map<ThreadId, number>();
  const failureCircuitEscalated = new Set<ThreadId>();
  const lastFaultSummaryByThread = new Map<ThreadId, string>();
  const recordThreadFaultSummary = (threadId: ThreadId, summary?: string) => {
    const trimmed = summary?.trim() ?? "";
    lastFaultSummaryByThread.delete(threadId);
    lastFaultSummaryByThread.set(threadId, trimmed.length > 0 ? truncateChars(trimmed, 400) : "");
    if (lastFaultSummaryByThread.size > 200) {
      const oldest = lastFaultSummaryByThread.keys().next().value;
      if (oldest !== undefined) lastFaultSummaryByThread.delete(oldest);
    }
  };
  const inferConversationProjectId = Effect.fnUntraced(function* (input: {
    readonly botThreadId: ThreadId;
    readonly mentionTargetThreadId?: ThreadId | undefined;
    readonly userText: string;
    readonly assistantText: string;
  }): Effect.fn.Return<ProjectId | undefined> {
    const [botShell, snapshot] = yield* Effect.all([
      projections.getThreadShell(input.botThreadId).pipe(Effect.orElseSucceed(() => null)),
      Option.isSome(projectService)
        ? projectService.value.snapshot.pipe(Effect.orElseSucceed(() => null))
        : Effect.succeed(null),
    ]);
    const botProjectId = botShell?.projectId;
    const projectById =
      snapshot === null
        ? null
        : new Map(snapshot.projects.map((project) => [project.id, project] as const));
    const isEligibleRealProject = (projectId: ProjectId): boolean => {
      if (botProjectId !== undefined && projectId === botProjectId) return false;
      if (projectById !== null) {
        const project = projectById.get(projectId);
        if (project === undefined || project.deletedAt !== null) return false;
        if (project.repositoryIdentity === null) return false;
      }
      return true;
    };

    if (
      input.mentionTargetThreadId !== undefined &&
      input.mentionTargetThreadId !== input.botThreadId
    ) {
      const targetShell = yield* projections
        .getThreadShell(input.mentionTargetThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (targetShell !== null && isEligibleRealProject(targetShell.projectId)) {
        return targetShell.projectId;
      }
    }

    const combined = `${input.userText}\n${input.assistantText}`;
    const selfEnvId = yield* environment.getEnvironmentId.pipe(Effect.orElseSucceed(() => null));
    const uniqueRefIds = extractReferencedLocalThreadIds(combined, selfEnvId, input.botThreadId, 5);
    const refProjectIds = new Set<ProjectId>();
    for (const refId of uniqueRefIds) {
      const refShell = yield* projections
        .getThreadShell(refId)
        .pipe(Effect.orElseSucceed(() => null));
      if (refShell !== null && isEligibleRealProject(refShell.projectId)) {
        refProjectIds.add(refShell.projectId);
      }
    }
    if (refProjectIds.size === 1) {
      return [...refProjectIds][0];
    }
    if (refProjectIds.size > 1) {
      return undefined;
    }

    if (snapshot === null || snapshot.projects.length === 0) return undefined;

    const lowerCombined = combined.normalize("NFC").toLowerCase();
    const matchedProjectIds: Array<ProjectId> = [];
    for (const project of snapshot.projects) {
      if (!isEligibleRealProject(project.id)) continue;
      const candidates = new Set<string>();
      const title = project.title.trim().toLowerCase();
      if (title.length >= 3) candidates.add(title);
      const repoKey = project.repositoryIdentity?.canonicalKey?.trim().toLowerCase();
      if (repoKey !== undefined && repoKey.length >= 3) {
        candidates.add(repoKey);
        const tail = repoKey.split("/").slice(-2).join("/");
        if (tail.length >= 3) candidates.add(tail);
        const leaf = repoKey.split("/").at(-1) ?? "";
        if (leaf.length >= 3) candidates.add(leaf);
      }
      const rootLeaf = project.workspaceRoot.replace(/\/+$/, "").split("/").at(-1)?.toLowerCase();
      if (rootLeaf !== undefined && rootLeaf.length >= 3) candidates.add(rootLeaf);

      let matched = false;
      for (const alias of candidates) {
        if (/^[a-z0-9_./-]+$/.test(alias)) {
          const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          if (
            new RegExp(`(?<![a-z0-9_.-])${escaped}(?![a-z0-9_-]|\\.[a-z0-9])`).test(lowerCombined)
          ) {
            matched = true;
            break;
          }
        } else if (lowerCombined.includes(alias)) {
          matched = true;
          break;
        }
      }
      if (matched) matchedProjectIds.push(project.id);
    }
    return matchedProjectIds.length === 1 ? matchedProjectIds[0] : undefined;
  });
  const laneCompletionWakeCounts = new Map<ThreadId, number>();
  const laneCycleLimitEscalated = new Set<ThreadId>();
  const activeLaneCompletionTokens = new Map<ThreadId, Set<object>>();
  const activeDispatchInvalidationSinks = new Set<Set<ThreadId>>();
  const activeDispatchRunChangedSinks = new Set<Map<ThreadId, Map<RunId, number | undefined>>>();
  const recordDispatchRunChanged = (threadId: ThreadId, runId: RunId, ordinal?: number) => {
    for (const sink of activeDispatchRunChangedSinks) {
      let runIds = sink.get(threadId);
      if (runIds === undefined) {
        runIds = new Map<RunId, number | undefined>();
        sink.set(threadId, runIds);
      }
      if (!runIds.has(runId) || ordinal !== undefined) runIds.set(runId, ordinal);
    }
  };
  const resetLaneCompletionWakeCount = (threadId: ThreadId) => {
    laneCompletionWakeCounts.delete(threadId);
    laneCycleLimitEscalated.delete(threadId);
    activeLaneCompletionTokens.delete(threadId);
  };
  const completedRunRetryFibers = new Map<
    ThreadId,
    { readonly token: object; readonly fiber: Fiber.Fiber<void, never> }
  >();
  let nextCompletedRunRetryEpoch = 1;
  const completedRunRetryEpochs = new Map<
    ThreadId,
    { readonly epoch: number; readonly runId: RunId }
  >();
  const completedRunPendingBatchEpochs = new Map<ThreadId, number>();
  const interruptCompletedRunRetryFiber = Effect.fnUntraced(function* (threadId: ThreadId) {
    const existing = completedRunRetryFibers.get(threadId);
    if (existing === undefined) return;
    completedRunRetryFibers.delete(threadId);
    yield* Fiber.interrupt(existing.fiber).pipe(Effect.ignore);
  });
  const releaseCompletedRunRetryEpochIfIdle = (threadId: ThreadId, epoch: number) => {
    if (
      completedRunRetryEpochs.get(threadId)?.epoch === epoch &&
      !completedRunRetryFibers.has(threadId) &&
      completedRunPendingBatchEpochs.get(threadId) !== epoch
    ) {
      completedRunRetryEpochs.delete(threadId);
    }
  };
  const cancelCompletedRunRetry = Effect.fnUntraced(function* (threadId: ThreadId) {
    completedRunRetryEpochs.delete(threadId);
    completedRunPendingBatchEpochs.delete(threadId);
    yield* interruptCompletedRunRetryFiber(threadId);
  });
  const decisionInspectionSemaphore = yield* Semaphore.make(MAX_CONCURRENT_DECISION_INSPECTIONS);
  const decisionInspectionFibers = new Map<
    ThreadId,
    { readonly token: object; readonly fiber: Fiber.Fiber<void, never> }
  >();
  let nextDecisionInspectionEpoch = 1;
  const decisionInspectionEpochs = new Map<
    ThreadId,
    { readonly epoch: number; readonly runId: RunId }
  >();
  const inspectedDecisionRunKeys = new Set<string>();
  const rememberInspectedDecisionRunKey = (key: string) => {
    inspectedDecisionRunKeys.delete(key);
    inspectedDecisionRunKeys.add(key);
    if (inspectedDecisionRunKeys.size > MAX_INSPECTED_DECISION_RUN_KEYS) {
      const oldest = inspectedDecisionRunKeys.values().next().value;
      if (oldest !== undefined) inspectedDecisionRunKeys.delete(oldest);
    }
  };
  const cancelDecisionInspection = Effect.fnUntraced(function* (threadId: ThreadId) {
    decisionInspectionEpochs.delete(threadId);
    const existing = decisionInspectionFibers.get(threadId);
    if (existing === undefined) return;
    decisionInspectionFibers.delete(threadId);
    yield* Fiber.interrupt(existing.fiber).pipe(Effect.ignore);
  });
  const isDecisionSourceDismissedSafe = Effect.fnUntraced(function* (input: {
    readonly targetThreadId: ThreadId;
    readonly runId?: RunId | undefined;
    readonly planId?: PlanId | undefined;
    readonly dedupeKey?: string | undefined;
  }) {
    if (Option.isNone(laneService)) return false;
    const checker = readOptionalServiceMember(() => laneService.value.isDecisionSourceDismissed);
    if (checker === null) return false;
    return yield* checker(input).pipe(Effect.orElseSucceed(() => false));
  });
  const trackedCompletedWakeReceivers = new Map<ThreadId, Set<ThreadId>>();
  const notifiedMentionMessageIds = new Set<MessageId>();
  const pendingMentionWakes = new Map<
    MessageId,
    {
      readonly targetThreadId: ThreadId;
      readonly dedupeKey: string;
      readonly botThreadId: ThreadId;
      recordedAtMs: number;
      activeOrQueued: boolean;
    }
  >();
  const completedMentionWakeMessageIds = new Set<MessageId>();
  const capturedTurnRunKeys = new Set<string>();
  let activeBotRun: {
    readonly botThreadId: ThreadId;
    readonly runId: RunId;
    readonly userMessageId: MessageId;
    readonly startedAtMs: number;
  } | null = null;
  // Tracks leading mentions whose post-commit follow-up (attachment claiming and Bot wake) has
  // fully completed, so a retry after a committed receipt can still deliver a wake that failed.
  const completedLeadingMentionCommandIds = new Set<CommandId>();
  let pendingWakes: Array<PendingWakeItem> = [];
  let flushScheduled = false;
  // Lane dispatches coalesce per supervised thread, so two threads never share a message.
  const pendingLaneWakes = new Map<ThreadId, Array<PendingLaneItem>>();
  const laneFlushTokens = new Map<ThreadId, object>();
  const heldCompletedRunMilestones = new Map<ThreadId, CompletedRunSettledMilestoneEvent>();
  const lastAllTerminalPullRequestsByThread = new Map<ThreadId, string>();
  const prFaultEntries = new Map<string, PersistedPrFaultEntry>();
  const prFaultLoadMutex = yield* Semaphore.make(1);
  const prFaultPersistMutex = yield* Semaphore.make(1);
  let prFaultStateLoaded = false;
  let prFaultStateReadOnly = false;
  const prWatchInFlight = new Set<string>();
  const prFaultPendingDispatches = new Map<
    string,
    {
      readonly threadId: ThreadId;
      readonly epoch: number;
      readonly faultSignature: string;
      readonly rawFaultSignature: string;
      readonly recordingAttentionCard: boolean;
      readonly token: object;
    }
  >();
  const prFaultDispatchEpochs = new Map<string, number>();
  const prFaultBatchSignatures = new Map<
    string,
    Set<{ readonly threadId: ThreadId; readonly faultSignature: string }>
  >();
  interface PrFaultGraceTimer {
    readonly threadId: ThreadId;
    faultSignature: string;
    headSha: string | null;
    laneReadRetries: number;
    allowRetryAfterRun?: boolean | undefined;
    triggerRunId?: RunId | null | undefined;
    fiber: Fiber.Fiber<void> | null;
  }
  const prFaultGraceTimers = new Map<string, PrFaultGraceTimer>();
  const reconcileInFlight = new Set<ThreadId>();
  const recentWatchReconcileAtMs = new Map<ThreadId, number>();
  const watchedPruneMutex = yield* Semaphore.make(1);
  const reconciledFailedRunPending = new Set<string>();
  const reconciledFailedRunWakeDedupe = new Set<string>();
  const deliveryExceptionWakeKeys = new Set<string>();
  const deliveryExceptionPendingKeys = new Set<string>();
  const completedDeliveryWakeByThread = new Map<ThreadId, PersistedCompletedDeliveryWake>();
  const completedDeliveryWakePending = new Map<
    ThreadId,
    { readonly runId: RunId; readonly branchFingerprint: string }
  >();
  const trimCompletedDeliveryWakes = () => {
    while (completedDeliveryWakeByThread.size > MAX_PERSISTED_COMPLETED_DELIVERY_WAKES) {
      const oldest = completedDeliveryWakeByThread.keys().next().value;
      if (oldest === undefined) break;
      completedDeliveryWakeByThread.delete(oldest);
    }
  };
  const isLocalDeliveryDeferredSafe = Effect.fnUntraced(function* (targetThreadId: ThreadId) {
    if (Option.isNone(laneService)) return false;
    const reader = readOptionalServiceMember(() => laneService.value.isLocalDeliveryDeferred);
    if (reader === null) return false;
    return yield* reader(targetThreadId).pipe(Effect.orElseSucceed(() => false));
  });
  const clearLocalDeliveryDeferralSafe = Effect.fnUntraced(function* (targetThreadId: ThreadId) {
    if (Option.isNone(laneService)) return false;
    const clearer = readOptionalServiceMember(() => laneService.value.clearLocalDeliveryDeferral);
    if (clearer === null) return false;
    return yield* clearer(targetThreadId).pipe(Effect.orElseSucceed(() => false));
  });
  const prFaultEntryKey = (threadId: ThreadId, prKey: string): string =>
    `${String(threadId)}\0${prKey}`;
  // Global monotonic epochs: deleting a key on thread.deleted can never let a later capture
  // reuse an earlier epoch and accidentally validate a stale async completion.
  let nextPrFaultEpoch = 1;
  const allocatePrFaultEpoch = () => nextPrFaultEpoch++;
  const trimPrFaultDispatchEpochs = (excludeKey?: string) => {
    while (prFaultDispatchEpochs.size > MAX_PERSISTED_PR_FAULT_ENTRIES * 2) {
      let victimKey: string | undefined;
      for (const key of prFaultDispatchEpochs.keys()) {
        if (
          key !== excludeKey &&
          !prFaultPendingDispatches.has(key) &&
          !prFaultGraceTimers.has(key) &&
          !prFaultBatchSignatures.has(key)
        ) {
          victimKey = key;
          break;
        }
      }
      if (victimKey === undefined) break;
      prFaultDispatchEpochs.delete(victimKey);
    }
  };
  const capturePrFaultEpoch = (entryKey: string): number => {
    const existing = prFaultDispatchEpochs.get(entryKey);
    if (existing !== undefined) return existing;
    const epoch = allocatePrFaultEpoch();
    // Materialize the key so a later thread-wide bump also invalidates this pending wake.
    prFaultDispatchEpochs.set(entryKey, epoch);
    trimPrFaultDispatchEpochs(entryKey);
    return epoch;
  };
  const bumpPrFaultEpoch = (threadId: ThreadId, prKey: string) => {
    const key = prFaultEntryKey(threadId, prKey);
    if (!prFaultDispatchEpochs.has(key)) return;
    prFaultDispatchEpochs.set(key, allocatePrFaultEpoch());
  };
  const bumpThreadPrFaultEpochs = (threadId: ThreadId) => {
    const prefix = `${String(threadId)}\0`;
    for (const key of prFaultDispatchEpochs.keys()) {
      if (key.startsWith(prefix)) {
        prFaultDispatchEpochs.set(key, allocatePrFaultEpoch());
      }
    }
  };
  const threadHasPrFaultTracking = (threadId: ThreadId): boolean => {
    const prefix = `${String(threadId)}\0`;
    const hasPrefix = (keys: Iterable<string>) => {
      for (const key of keys) {
        if (key.startsWith(prefix)) return true;
      }
      return false;
    };
    return (
      hasPrefix(prFaultGraceTimers.keys()) ||
      hasPrefix(prFaultPendingDispatches.keys()) ||
      hasPrefix(prFaultDispatchEpochs.keys())
    );
  };
  const deleteThreadPrFaultEpochs = (threadId: ThreadId) => {
    const prefix = `${String(threadId)}\0`;
    for (const key of prFaultDispatchEpochs.keys()) {
      if (key.startsWith(prefix)) prFaultDispatchEpochs.delete(key);
    }
  };

  const rememberHeldCompletedRunMilestone = (
    threadId: ThreadId,
    event: CompletedRunSettledMilestoneEvent,
  ) => {
    heldCompletedRunMilestones.delete(threadId);
    heldCompletedRunMilestones.set(threadId, event);
    if (heldCompletedRunMilestones.size > MAX_HELD_COMPLETED_RUN_MILESTONES) {
      const oldest = heldCompletedRunMilestones.keys().next().value;
      if (oldest !== undefined) heldCompletedRunMilestones.delete(oldest);
    }
  };

  const rememberMentionMessageId = (id: MessageId) => {
    notifiedMentionMessageIds.add(id);
    if (notifiedMentionMessageIds.size > MAX_TRACKED_MENTION_IDS) {
      const oldest = notifiedMentionMessageIds.values().next().value;
      if (oldest !== undefined) notifiedMentionMessageIds.delete(oldest);
    }
  };

  const rememberPendingMentionWake = (
    id: MessageId,
    entry: {
      readonly targetThreadId: ThreadId;
      readonly dedupeKey: string;
      readonly botThreadId: ThreadId;
      readonly recordedAtMs: number;
      readonly activeOrQueued: boolean;
    },
  ) => {
    pendingMentionWakes.delete(id);
    pendingMentionWakes.set(id, entry);
    if (pendingMentionWakes.size > MAX_TRACKED_MENTION_IDS) {
      const oldest = pendingMentionWakes.keys().next().value;
      if (oldest !== undefined) pendingMentionWakes.delete(oldest);
    }
  };

  const rememberCompletedMentionWakeMessageId = (id: MessageId) => {
    completedMentionWakeMessageIds.add(id);
    if (completedMentionWakeMessageIds.size > MAX_TRACKED_MENTION_IDS) {
      const oldest = completedMentionWakeMessageIds.values().next().value;
      if (oldest !== undefined) completedMentionWakeMessageIds.delete(oldest);
    }
  };

  const rememberCapturedTurnRunKey = (key: string) => {
    capturedTurnRunKeys.add(key);
    if (capturedTurnRunKeys.size > MAX_TRACKED_MENTION_IDS) {
      const oldest = capturedTurnRunKeys.values().next().value;
      if (oldest !== undefined) capturedTurnRunKeys.delete(oldest);
    }
  };

  const rememberCompletedWakeReceiver = (targetThreadId: ThreadId, receiverThreadId: ThreadId) => {
    const existing = trackedCompletedWakeReceivers.get(targetThreadId);
    if (existing !== undefined) {
      trackedCompletedWakeReceivers.delete(targetThreadId);
      existing.add(receiverThreadId);
      trackedCompletedWakeReceivers.set(targetThreadId, existing);
      return;
    }
    trackedCompletedWakeReceivers.set(targetThreadId, new Set([receiverThreadId]));
    if (trackedCompletedWakeReceivers.size > MAX_TRACKED_COMPLETED_WAKE_RECEIVERS) {
      const oldest = trackedCompletedWakeReceivers.keys().next().value;
      if (oldest !== undefined) trackedCompletedWakeReceivers.delete(oldest);
    }
  };

  const rememberCompletedLeadingMentionCommandId = (id: CommandId) => {
    completedLeadingMentionCommandIds.add(id);
    if (completedLeadingMentionCommandIds.size > MAX_TRACKED_MENTION_IDS) {
      const oldest = completedLeadingMentionCommandIds.values().next().value;
      if (oldest !== undefined) completedLeadingMentionCommandIds.delete(oldest);
    }
  };

  const rememberLastAllTerminalPullRequests = (threadId: ThreadId, signature: string) => {
    lastAllTerminalPullRequestsByThread.delete(threadId);
    lastAllTerminalPullRequestsByThread.set(threadId, signature);
    if (lastAllTerminalPullRequestsByThread.size > MAX_TRACKED_MENTION_IDS) {
      const oldest = lastAllTerminalPullRequestsByThread.keys().next().value;
      if (oldest !== undefined) lastAllTerminalPullRequestsByThread.delete(oldest);
    }
  };

  const commitDeliveredPendingItems = <T extends PendingDeliveryHooks>(
    items: ReadonlyArray<T>,
    deliveredOriginals: Set<T>,
    originalByFiltered: ReadonlyMap<T, T>,
  ) =>
    Effect.forEach(
      items,
      (item) =>
        Effect.gen(function* () {
          yield* item.onDelivered?.() ?? Effect.void;
          deliveredOriginals.add(originalByFiltered.get(item) ?? item);
        }),
      { discard: true },
    );
  const dropPendingItems = (items: ReadonlyArray<PendingDeliveryHooks>) =>
    Effect.sync(() => {
      for (const item of items) item.onDropped?.();
    });
  const failedRunDedupeKey = (threadId: ThreadId, runId: RunId | null) =>
    `${String(threadId)}\0failed_run\0${runId === null ? "unknown" : String(runId)}`;
  const isPrFaultEpochStale = (item: {
    readonly prFaultEpoch?:
      | { readonly entryKey: string; readonly expectedEpoch: number }
      | undefined;
  }) =>
    item.prFaultEpoch !== undefined &&
    prFaultDispatchEpochs.get(item.prFaultEpoch.entryKey) !== item.prFaultEpoch.expectedEpoch;
  const isAutoRemediateDisabledCallbackStale = (
    item: Pick<
      PendingWakeItem,
      "event" | "thread" | "prFaultEpoch" | "validateFinalTargetShell" | "failedRunId"
    >,
    invalidatedTargets: ReadonlySet<ThreadId>,
    runChangedTargets: ReadonlyMap<ThreadId, ReadonlyMap<RunId, number | undefined>>,
  ): boolean =>
    invalidatedTargets.has(item.thread.id) ||
    isPrFaultEpochStale(item) ||
    (item.validateFinalTargetShell !== undefined &&
      hasOtherRunChanged(runChangedTargets, item.thread.id, item.failedRunId)) ||
    (isCompletedRunSettledItem(item) &&
      hasOtherRunChanged(runChangedTargets, item.thread.id, item.event.runId));
  const trimReconciledFailedRunWakeDedupe = () => {
    while (reconciledFailedRunWakeDedupe.size > MAX_PERSISTED_FAILED_RUN_WAKE_KEYS) {
      const oldest = reconciledFailedRunWakeDedupe.values().next().value;
      if (oldest === undefined) break;
      reconciledFailedRunWakeDedupe.delete(oldest);
    }
  };
  const tryReserveFailedRunWake = (dedupeKey: string): boolean => {
    if (reconciledFailedRunPending.has(dedupeKey) || reconciledFailedRunWakeDedupe.has(dedupeKey)) {
      return false;
    }
    reconciledFailedRunPending.add(dedupeKey);
    return true;
  };
  const failedRunWakeHooks = (
    dedupeKey: string,
  ): Pick<PendingDeliveryHooks, "onDelivered" | "onDropped"> => ({
    onDelivered: () => markFailedRunWakeHandled(dedupeKey),
    onDropped: () => {
      reconciledFailedRunPending.delete(dedupeKey);
    },
  });
  const ensureFailedRunStateLoaded = (
    items: ReadonlyArray<{
      readonly validateFinalTargetShell?:
        | ((shell: OrchestrationV2ThreadShell) => boolean)
        | undefined;
    }>,
  ) =>
    prFaultStateLoaded || !items.some((item) => item.validateFinalTargetShell !== undefined)
      ? Effect.void
      : loadPrFaultState();
  const makeFailedRunFinalTargetValidator =
    (failedRunId: RunId | null, dedupeKey: string) =>
    (latestShell: OrchestrationV2ThreadShell): boolean =>
      !reconciledFailedRunWakeDedupe.has(dedupeKey) &&
      !isThreadActivelyRunning(latestShell) &&
      latestShell.status === "failed" &&
      latestShell.latestRunId === failedRunId;
  const releasePrFaultPendingDispatchesForThread = (threadId: ThreadId) => {
    const prefix = `${String(threadId)}\0`;
    for (const key of prFaultPendingDispatches.keys()) {
      if (key.startsWith(prefix)) prFaultPendingDispatches.delete(key);
    }
  };
  const rememberRecentWatchReconcile = (threadId: ThreadId, atMs: number) => {
    recentWatchReconcileAtMs.delete(threadId);
    recentWatchReconcileAtMs.set(threadId, atMs);
    if (recentWatchReconcileAtMs.size > MAX_TRACKED_RECONCILE_KEYS) {
      const oldest = recentWatchReconcileAtMs.keys().next().value;
      if (oldest !== undefined) recentWatchReconcileAtMs.delete(oldest);
    }
  };

  const dispatchRouterWake = Effect.fnUntraced(function* (
    batch: ReadonlyArray<PendingWakeItem>,
    botThreadId: ThreadId,
    sharedInvalidatedTargets?: Set<ThreadId>,
    sharedRunChangedTargets?: Map<ThreadId, Map<RunId, number | undefined>>,
  ): Effect.fn.Return<ReadonlyArray<PendingWakeItem>, never, never> {
    const invalidatedTargets = sharedInvalidatedTargets ?? new Set<ThreadId>();
    const ownsInvalidationSink = sharedInvalidatedTargets === undefined;
    if (ownsInvalidationSink) activeDispatchInvalidationSinks.add(invalidatedTargets);
    const runChangedTargets =
      sharedRunChangedTargets ?? new Map<ThreadId, Map<RunId, number | undefined>>();
    const ownsRunChangedSink = sharedRunChangedTargets === undefined;
    if (ownsRunChangedSink) activeDispatchRunChangedSinks.add(runChangedTargets);
    return yield* Effect.gen(function* () {
      const botShellRead = yield* readShellChecked(botThreadId);
      if (
        !botShellRead.ok ||
        botShellRead.shell === null ||
        botShellRead.shell.deletedAt !== null ||
        botShellRead.shell.archivedAt !== null
      ) {
        return [];
      }

      const readRouterSettings = () =>
        readServerSettingsSafe().pipe(
          Effect.map((settings) =>
            settings !== null && settings.botEnabled && settings.botThreadId === botThreadId
              ? settings
              : null,
          ),
        );
      const isSupervisedRouterItem = (settings: ServerSettingsType, item: PendingWakeItem) =>
        item.thread.id === botThreadId ||
        (!settings.botExcludedThreadIds.includes(item.thread.id) &&
          (settings.botGlobalSupervision || settings.botWatchedThreadIds.includes(item.thread.id)));

      const environmentId = yield* environment.getEnvironmentId;
      const uuid = yield* random.uuidV4().pipe(Effect.orDie);

      const initialSettings = yield* readRouterSettings();
      if (initialSettings === null) return [];
      let latestSettings: ServerSettingsType = initialSettings;
      let candidates = batch.filter((item) => isSupervisedRouterItem(latestSettings, item));
      let ranAutoRemediateDisabledCallback = false;
      for (let round = 0; round < 2 && candidates.length > 0; round += 1) {
        const eligible: Array<PendingWakeItem> = [];
        const autoRemediateDisabled: Array<PendingWakeItem> = [];
        for (const item of candidates) {
          if (item.requiresAutoRemediate === true && !latestSettings.botAutoRemediate) {
            if (isAutoRemediateDisabledCallbackStale(item, invalidatedTargets, runChangedTargets)) {
              continue;
            }
            autoRemediateDisabled.push(item);
          } else {
            eligible.push(item);
          }
        }
        candidates = eligible;
        if (autoRemediateDisabled.length === 0) break;
        for (const item of autoRemediateDisabled) {
          if (isAutoRemediateDisabledCallbackStale(item, invalidatedTargets, runChangedTargets)) {
            continue;
          }
          if (item.onAutoRemediateDisabled !== undefined) {
            ranAutoRemediateDisabledCallback = true;
            yield* item.onAutoRemediateDisabled();
          }
        }
        const refreshedSettings = yield* readRouterSettings();
        if (refreshedSettings === null) return [];
        latestSettings = refreshedSettings;
        candidates = eligible.filter((item) => isSupervisedRouterItem(latestSettings, item));
      }
      let provisionalBatch = candidates.filter(
        (item) =>
          isSupervisedRouterItem(latestSettings, item) &&
          !(item.requiresAutoRemediate === true && !latestSettings.botAutoRemediate),
      );
      if (provisionalBatch.length === 0) return [];
      yield* ensureFailedRunStateLoaded(provisionalBatch);
      const finalTargetShells = new Map<
        ThreadId,
        OrchestrationV2ThreadShell | null | "read_failed"
      >();
      const shellCheckThreadIds = new Set<ThreadId>();
      if (ranAutoRemediateDisabledCallback) {
        for (const item of provisionalBatch) shellCheckThreadIds.add(item.thread.id);
      }
      for (const item of provisionalBatch) {
        if (
          item.validateFinalTargetShell !== undefined ||
          isCompletedRunSettledItem(item) ||
          item.deliveryExceptionCheck !== undefined
        ) {
          shellCheckThreadIds.add(item.thread.id);
        }
      }
      for (const threadId of shellCheckThreadIds) {
        const shellRead = yield* readShellChecked(threadId);
        finalTargetShells.set(threadId, shellRead.ok ? shellRead.shell : "read_failed");
      }
      if (ranAutoRemediateDisabledCallback) {
        for (const item of provisionalBatch) {
          const shell = finalTargetShells.get(item.thread.id);
          if (
            shell === undefined ||
            shell === null ||
            shell === "read_failed" ||
            shell.deletedAt !== null ||
            shell.archivedAt !== null ||
            isSettledThreadShell(shell)
          ) {
            invalidatedTargets.add(item.thread.id);
          }
        }
      }

      const settingsAfterShellRead = yield* readRouterSettings();
      if (settingsAfterShellRead === null) return [];
      let finalSettings = settingsAfterShellRead;

      const isFinalBatchItem = (
        item: PendingWakeItem,
        settings: ServerSettingsType,
        options?: { readonly ignoreAutoRemediate?: boolean },
      ): boolean => {
        if (invalidatedTargets.has(item.thread.id)) return false;
        if (!isSupervisedRouterItem(settings, item)) return false;
        if (
          options?.ignoreAutoRemediate !== true &&
          item.requiresAutoRemediate === true &&
          !settings.botAutoRemediate
        ) {
          return false;
        }
        if (isPrFaultEpochStale(item)) return false;
        if (item.validateFinalTargetShell !== undefined) {
          if (hasOtherRunChanged(runChangedTargets, item.thread.id, item.failedRunId)) return false;
          const shell = finalTargetShells.get(item.thread.id);
          if (
            shell === undefined ||
            shell === null ||
            shell === "read_failed" ||
            shell.deletedAt !== null ||
            shell.archivedAt !== null ||
            isSettledThreadShell(shell)
          ) {
            return false;
          }
          if (!item.validateFinalTargetShell(shell)) return false;
        }
        if (isCompletedRunSettledItem(item)) {
          if (hasOtherRunChanged(runChangedTargets, item.thread.id, item.event.runId)) return false;
          if (
            item.completedRunRetryEpoch !== undefined &&
            completedRunRetryEpochs.get(item.thread.id)?.epoch !== item.completedRunRetryEpoch
          ) {
            return false;
          }
          const shell = finalTargetShells.get(item.thread.id);
          if (
            shell === undefined ||
            shell === null ||
            shell === "read_failed" ||
            isCompletedRunWakeStale(shell, settings, item.event.runId)
          ) {
            return false;
          }
        }
        if (item.deliveryExceptionCheck !== undefined) {
          const shell = finalTargetShells.get(item.thread.id);
          if (
            shell === undefined ||
            shell === null ||
            shell === "read_failed" ||
            !isCompletedRunTargetEligible(shell, settings)
          ) {
            return false;
          }
        }
        return true;
      };

      if (provisionalBatch.some((item) => item.deliveryExceptionCheck !== undefined)) {
        const deliveryValidBatch: Array<PendingWakeItem> = [];
        for (const item of provisionalBatch) {
          if (
            item.deliveryExceptionCheck !== undefined &&
            !(yield* isDeliveryExceptionStillValid(item.deliveryExceptionCheck))
          ) {
            continue;
          }
          deliveryValidBatch.push(item);
        }
        provisionalBatch = deliveryValidBatch;
        if (provisionalBatch.length === 0) return [];
        const postDeliverySettings = yield* readRouterSettings();
        if (postDeliverySettings === null) return [];
        finalSettings = postDeliverySettings;
      }

      if (!finalSettings.botAutoRemediate) {
        const autoRemediateDisabled = provisionalBatch.filter(
          (item) =>
            item.requiresAutoRemediate === true &&
            isFinalBatchItem(item, finalSettings, { ignoreAutoRemediate: true }),
        );
        if (autoRemediateDisabled.length > 0) {
          for (const item of autoRemediateDisabled) {
            if (isAutoRemediateDisabledCallbackStale(item, invalidatedTargets, runChangedTargets)) {
              continue;
            }
            if (item.onAutoRemediateDisabled !== undefined) {
              yield* item.onAutoRemediateDisabled();
            }
          }
          const downgraded = new Set(autoRemediateDisabled);
          provisionalBatch = provisionalBatch.filter((item) => !downgraded.has(item));
          const refreshedSettings = yield* readRouterSettings();
          if (refreshedSettings === null) return [];
          finalSettings = refreshedSettings;
        }
      }

      const finalBatch = provisionalBatch.filter((item) => isFinalBatchItem(item, finalSettings));
      if (finalBatch.length === 0) return [];

      const botDisplayName = effectiveBotName(finalSettings.botName);
      const lines = finalBatch.map((item) =>
        formatWakeItem(
          item,
          formatThreadLink({ environmentId, threadId: item.thread.id }, item.thread.title),
          finalSettings.botAutoRemediate,
        ),
      );
      const text = [
        `${botDisplayName} fleet supervision update:`,
        "",
        ...lines,
        "",
        formatBotReplyLanguageDirective(finalSettings.botReplyLanguage),
      ].join("\n");
      const completedRuns = finalBatch.flatMap<MonitorCompletedRunStamp>((item) =>
        !item.escalation &&
        item.laneCycleLimit !== true &&
        item.event.type === "thread.run_settled" &&
        item.event.outcome === "completed"
          ? [{ threadId: item.thread.id, runId: item.event.runId }]
          : [],
      );
      const marksCompletedRuns =
        finalBatch.length > 0 && completedRuns.length === finalBatch.length;
      const isEscalation = finalBatch.some(
        (item) => item.escalation || item.laneCycleLimit === true,
      );
      const dispatched = yield* engine
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:bot-wake:${botThreadId}:${uuid}`),
          threadId: botThreadId,
          messageId: MessageId.make(`message:bot-wake:${botThreadId}:${uuid}`),
          text,
          notification: {
            source: {
              kind: "monitor",
              ...(marksCompletedRuns ? { completedRuns } : {}),
            },
            outcome: outcomeForItems(finalBatch),
            summary: summaryForItems(finalBatch),
            ...(isEscalation ? { escalation: true } : {}),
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
              : Effect.logWarning("dispatching Bot wake failed", {
                  botThreadId,
                  cause,
                }).pipe(Effect.as(false)),
          ),
        );
      if (!dispatched) return [];
      if (marksCompletedRuns) {
        for (const stamp of completedRuns) {
          rememberCompletedWakeReceiver(stamp.threadId, botThreadId);
        }
      }
      return finalBatch;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (ownsInvalidationSink) activeDispatchInvalidationSinks.delete(invalidatedTargets);
          if (ownsRunChangedSink) activeDispatchRunChangedSinks.delete(runChangedTargets);
        }),
      ),
    );
  });

  const completedRunStampsOf = (
    message: OrchestrationV2ConversationMessage | undefined,
  ): ReadonlyArray<MonitorCompletedRunStamp> => {
    const source = message?.notification?.source;
    return source?.kind === "monitor" ? (source.completedRuns ?? []) : [];
  };

  const cancelStaleQueuedCompletedWakes = Effect.fnUntraced(function* (input: {
    readonly targetThreadId: ThreadId;
    readonly keepRunId?: RunId | undefined;
    readonly receiverThreadId?: ThreadId | undefined;
  }): Effect.fn.Return<boolean, never, never> {
    const tracked = trackedCompletedWakeReceivers.get(input.targetThreadId);
    const receivers = new Set<ThreadId>(tracked ?? []);
    if (input.receiverThreadId !== undefined) receivers.add(input.receiverThreadId);
    if (receivers.size === 0) return false;
    if (typeof projections.getThreadRecords !== "function") return false;
    for (const receiverId of receivers) {
      // Skip receivers whose thread does not exist yet (e.g. a first-time supervision lane) so
      // `getThreadRecords` does not trip `ProjectionStoreThreadNotFoundError` failure spans.
      const receiverShellRead = yield* readShellChecked(receiverId);
      if (receiverShellRead.ok && receiverShellRead.shell === null) {
        tracked?.delete(receiverId);
        continue;
      }
      const runRecords = yield* projections
        .getThreadRecords(receiverId, ["runs"], { runStatuses: ["queued"] })
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
          ),
        );
      if (runRecords === null) continue;
      if (runRecords.runs.length === 0) {
        tracked?.delete(receiverId);
        continue;
      }
      const messageRecords = yield* projections
        .getThreadRecords(receiverId, ["messages"], {
          messageIds: runRecords.runs.map((run) => run.userMessageId),
          monitorNotificationsOnly: true,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
          ),
        );
      if (messageRecords === null) continue;
      const messagesById = new Map(
        messageRecords.messages.map((message) => [message.id, message] as const),
      );
      let keepReceiverTracked = false;
      for (const run of runRecords.runs) {
        if (run.status !== "queued") continue;
        const stamps = completedRunStampsOf(messagesById.get(run.userMessageId));
        if (stamps.length === 0) continue;
        if (!stamps.some((stamp) => stamp.threadId === input.targetThreadId)) continue;
        let allStale = true;
        for (const stamp of stamps) {
          if (stamp.threadId === input.targetThreadId) {
            if (
              input.keepRunId !== undefined &&
              (stamp.runId === input.keepRunId || isRunNewerThan(stamp.runId, input.keepRunId))
            ) {
              allStale = false;
              break;
            }
            continue;
          }
          const shellRead = yield* projections.getThreadShell(stamp.threadId).pipe(
            Effect.map((shell) => ({ ok: true as const, shell })),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.succeed({ ok: false as const }),
            ),
          );
          if (!shellRead.ok) {
            allStale = false;
            break;
          }
          const shell = shellRead.shell;
          const stale =
            shell === null ||
            shell.deletedAt !== null ||
            shell.archivedAt !== null ||
            isSettledThreadShell(shell) ||
            shell.activeRunId !== null ||
            (shell.latestRunId !== null && shell.latestRunId !== stamp.runId) ||
            backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? []) ||
            monitorHoldsWakeCompletion(shell) ||
            (shell.runningSubagentCount ?? 0) > 0 ||
            shell.blockedOnThreadWait === true;
          if (!stale) {
            allStale = false;
            break;
          }
        }
        if (!allStale) {
          keepReceiverTracked = true;
          continue;
        }
        const uuid = yield* random.uuidV4().pipe(Effect.orDie);
        yield* engine
          .dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make(
              `server:bot-stale-completed-wake:${receiverId}:${run.id}:${uuid}`,
            ),
            threadId: receiverId,
            runId: run.id,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("cancelling stale queued completed-run wake failed", {
                    receiverId,
                    runId: run.id,
                    cause,
                  }),
            ),
          );
      }
      if (!keepReceiverTracked) tracked?.delete(receiverId);
    }
    if (tracked !== undefined && tracked.size === 0) {
      trackedCompletedWakeReceivers.delete(input.targetThreadId);
    }
    return true;
  });

  // Untraced outer loop: avoid billing the 2s COALESCE_WINDOW sleep to the flushWakes span.
  const flushWakes = Effect.fnUntraced(function* () {
    yield* Effect.sleep(COALESCE_WINDOW);
    const batch = pendingWakes;
    pendingWakes = [];
    flushScheduled = false;
    if (batch.length === 0) return;
    const deliveredOriginals = new Set<PendingWakeItem>();
    const invalidatedTargets = new Set<ThreadId>();
    activeDispatchInvalidationSinks.add(invalidatedTargets);
    const runChangedTargets = new Map<ThreadId, Map<RunId, number | undefined>>();
    activeDispatchRunChangedSinks.add(runChangedTargets);
    yield* Effect.gen(function* () {
      const settings = yield* readServerSettingsSafe();
      if (!settings?.botEnabled || settings.botThreadId === null) return;

      const lastCompletedIndexByThread = new Map<ThreadId, number>();
      for (const [index, item] of batch.entries()) {
        if (
          item.event.type === "thread.run_settled" &&
          item.event.outcome === "completed" &&
          !item.escalation &&
          item.laneCycleLimit !== true
        ) {
          lastCompletedIndexByThread.set(item.thread.id, index);
        }
      }
      const isCompletedRunWakeItem = (
        item: PendingWakeItem,
      ): item is PendingWakeItem & { readonly event: CompletedRunSettledMilestoneEvent } =>
        item.event.type === "thread.run_settled" &&
        item.event.outcome === "completed" &&
        !item.escalation &&
        item.laneCycleLimit !== true;
      const needsMergedByThread = new Set<ThreadId>();
      const threadOrder: Array<ThreadId> = [];
      const fallbackThreadByThread = new Map<ThreadId, OrchestrationV2ThreadShell>();
      for (const [index, item] of batch.entries()) {
        if (
          isCompletedRunWakeItem(item) &&
          lastCompletedIndexByThread.get(item.thread.id) !== index
        ) {
          continue;
        }
        if (!fallbackThreadByThread.has(item.thread.id)) {
          fallbackThreadByThread.set(item.thread.id, item.thread);
          threadOrder.push(item.thread.id);
        }
        if (!isCompletedRunWakeItem(item) && item.validateBeforeDispatch !== undefined) {
          needsMergedByThread.add(item.thread.id);
        }
      }
      const latestShells = new Map<ThreadId, OrchestrationV2ThreadShell | null>();
      const latestVisibleLinksByThread = new Map<ThreadId, MergedVisiblePullRequestRead>();
      for (const threadId of threadOrder) {
        const needsMerged = needsMergedByThread.has(threadId);
        const laneRead = needsMerged ? yield* readShellChecked(botLaneThreadIdFor(threadId)) : null;
        const targetRead = yield* readShellChecked(threadId);
        const latest = targetRead.ok
          ? targetRead.shell
          : (fallbackThreadByThread.get(threadId) ?? null);
        latestShells.set(threadId, latest);
        if (!needsMerged) continue;
        latestVisibleLinksByThread.set(
          threadId,
          targetRead.ok && laneRead !== null && laneRead.ok
            ? latest === null
              ? { ok: true, visibleLinks: [], watchOwnerThreadIdByPrKey: new Map() }
              : {
                  ok: true,
                  ...mergedVisiblePullRequestsForShell(
                    threadId,
                    latest,
                    laneRead.shell ?? undefined,
                  ),
                }
            : { ok: false },
        );
      }
      const currentSettings = yield* readServerSettingsSafe();
      if (!currentSettings || !currentSettings.botEnabled || currentSettings.botThreadId === null) {
        return;
      }
      const filteredBatch: Array<PendingWakeItem> = [];
      const originalByFiltered = new Map<PendingWakeItem, PendingWakeItem>();
      for (const [index, item] of batch.entries()) {
        const isCompletedRunWake = isCompletedRunWakeItem(item);
        if (isCompletedRunWake && lastCompletedIndexByThread.get(item.thread.id) !== index)
          continue;
        const latest = latestShells.get(item.thread.id) ?? null;
        if (isCompletedRunWake) {
          if (isCompletedRunWakeStale(latest, currentSettings, item.event.runId)) {
            if (Option.isSome(laneService)) {
              const latestValid =
                latest !== null &&
                latest.deletedAt === null &&
                latest.archivedAt === null &&
                !isSettledThreadShell(latest) &&
                !currentSettings.botExcludedThreadIds.includes(latest.id) &&
                (currentSettings.botGlobalSupervision ||
                  currentSettings.botWatchedThreadIds.includes(latest.id)) &&
                latest.activeRunId === null &&
                !backgroundWorkHoldsCompletion(latest.pendingBackgroundTasks ?? []) &&
                !monitorHoldsWakeCompletion(latest) &&
                (latest.runningSubagentCount ?? 0) === 0 &&
                latest.blockedOnThreadWait !== true;
              const excludeDetail =
                latest !== null &&
                latestValid &&
                latest.latestRunId !== null &&
                latest.latestRunId !== item.event.runId
                  ? String(latest.latestRunId)
                  : undefined;
              yield* laneService.value
                .resolveInboxItems({
                  targetThreadId: item.thread.id,
                  kinds: ["milestone_ready"],
                  ...(excludeDetail === undefined ? {} : { excludeDetail }),
                })
                .pipe(Effect.ignore);
            }
            continue;
          }
          const filtered = { ...item, thread: latest! };
          originalByFiltered.set(filtered, item);
          filteredBatch.push(filtered);
          continue;
        }
        if (!isThreadEligibleForWake(latest, currentSettings)) continue;
        if (item.validateBeforeDispatch !== undefined) {
          const mergedVisible =
            latest === null
              ? { ok: true, visibleLinks: [], watchOwnerThreadIdByPrKey: new Map() }
              : (latestVisibleLinksByThread.get(item.thread.id) ?? { ok: false });
          if (!mergedVisible.ok) {
            if (item.onLaneReadUnavailable !== undefined) {
              yield* item.onLaneReadUnavailable();
              continue;
            }
            if (!item.validateBeforeDispatch(latest, null)) continue;
          } else if (!item.validateBeforeDispatch(latest, mergedVisible.visibleLinks)) {
            continue;
          }
        }
        if (item.requiresAutoRemediate === true && !currentSettings.botAutoRemediate) {
          if (
            !isAutoRemediateDisabledCallbackStale(item, invalidatedTargets, runChangedTargets) &&
            item.onAutoRemediateDisabled !== undefined
          ) {
            yield* item.onAutoRemediateDisabled();
          }
          continue;
        }
        filteredBatch.push(item);
      }

      if (filteredBatch.length === 0) return;
      for (const item of filteredBatch) {
        if (item.event.type === "thread.run_settled" && item.event.outcome === "completed") {
          yield* cancelStaleQueuedCompletedWakes({
            targetThreadId: item.thread.id,
            keepRunId: item.event.runId,
            receiverThreadId: currentSettings.botThreadId,
          });
        }
      }
      const deliveredItems = yield* dispatchRouterWake(
        filteredBatch,
        currentSettings.botThreadId,
        invalidatedTargets,
        runChangedTargets,
      );
      if (deliveredItems.length === 0) return;
      yield* commitDeliveredPendingItems(deliveredItems, deliveredOriginals, originalByFiltered);
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() =>
          Effect.sync(() => {
            activeDispatchInvalidationSinks.delete(invalidatedTargets);
            activeDispatchRunChangedSinks.delete(runChangedTargets);
          }).pipe(
            Effect.andThen(dropPendingItems(batch.filter((item) => !deliveredOriginals.has(item)))),
          ),
        ),
      ),
    );
  });

  const processLaneWakeBatch = Effect.fnUntraced(function* (
    targetThreadId: ThreadId,
    batch: ReadonlyArray<PendingLaneItem>,
  ) {
    if (batch.length === 0) return;
    if (Option.isNone(laneService)) return;
    const deliveredOriginals = new Set<PendingLaneItem>();
    const invalidatedTargets = new Set<ThreadId>();
    activeDispatchInvalidationSinks.add(invalidatedTargets);
    const runChangedTargets = new Map<ThreadId, Map<RunId, number | undefined>>();
    activeDispatchRunChangedSinks.add(runChangedTargets);
    const batchCompletedRetryEpochs = batch.flatMap((item) =>
      item.completedRunRetryEpoch === undefined ? [] : [item.completedRunRetryEpoch],
    );
    let handedOffRetryEpoch: number | undefined;
    yield* Effect.gen(function* () {
      yield* ensureFailedRunStateLoaded(batch);
      const settings = yield* readServerSettingsSafe();
      if (!settings?.botEnabled || settings.botThreadId === null) return;

      const needsTargetMergedVisible = batch.some(
        (item) => item.validateBeforeDispatch !== undefined,
      );
      const laneShellRead = needsTargetMergedVisible
        ? yield* readShellChecked(botLaneThreadIdFor(targetThreadId))
        : null;
      const targetShellRead = yield* readShellChecked(targetThreadId);
      const latestTargetShell = targetShellRead.ok
        ? targetShellRead.shell
        : (batch[0]?.thread ?? null);
      if (!isThreadEligibleForWake(latestTargetShell, settings)) return;

      const latestTargetMergedVisible: MergedVisiblePullRequestRead | undefined =
        !needsTargetMergedVisible
          ? undefined
          : targetShellRead.ok && laneShellRead !== null && laneShellRead.ok
            ? latestTargetShell === null
              ? { ok: true, visibleLinks: [], watchOwnerThreadIdByPrKey: new Map() }
              : {
                  ok: true,
                  ...mergedVisiblePullRequestsForShell(
                    targetThreadId,
                    latestTargetShell,
                    laneShellRead.shell ?? undefined,
                  ),
                }
            : { ok: false };
      const currentSettings = yield* readServerSettingsSafe();
      if (
        currentSettings === null ||
        !currentSettings.botEnabled ||
        currentSettings.botThreadId === null ||
        !isThreadEligibleForWake(latestTargetShell, currentSettings)
      ) {
        return;
      }

      let lastCompletedIndex = -1;
      for (const [index, item] of batch.entries()) {
        if (item.event.type === "thread.run_settled" && item.event.outcome === "completed") {
          lastCompletedIndex = index;
        }
      }
      let validCompletedIndex: number | null = null;
      let validCompletedItem: PendingLaneItem | null = null;
      if (lastCompletedIndex !== -1) {
        const latestCompleted = batch[lastCompletedIndex]!;
        if (
          latestTargetShell !== null &&
          latestCompleted.event.type === "thread.run_settled" &&
          !isCompletedRunWakeStale(latestTargetShell, currentSettings, latestCompleted.event.runId)
        ) {
          validCompletedIndex = lastCompletedIndex;
          validCompletedItem = { ...latestCompleted, thread: latestTargetShell };
        }
      }
      const filteredBatch: Array<PendingLaneItem> = [];
      const originalByFiltered = new Map<PendingLaneItem, PendingLaneItem>();
      for (const [index, item] of batch.entries()) {
        if (item.event.type === "thread.run_settled" && item.event.outcome === "completed") {
          if (validCompletedItem !== null && index === validCompletedIndex) {
            originalByFiltered.set(validCompletedItem, item);
            filteredBatch.push(validCompletedItem);
          }
          continue;
        }
        if (
          validCompletedIndex !== null &&
          index < validCompletedIndex &&
          item.event.type === "thread.run_settled" &&
          item.event.outcome === "failed"
        ) {
          continue;
        }
        filteredBatch.push(item);
      }
      // Drop pending items invalidated during the coalesce window (e.g. PR faults cleared or a run
      // started); the outer ensuring drops them through onDropped to release their pending locks.
      const dispatchableTargetShell = targetShellRead.ok ? latestTargetShell : null;
      for (let index = filteredBatch.length - 1; index >= 0; index -= 1) {
        const item = filteredBatch[index]!;
        if (
          item.validateFinalTargetShell !== undefined &&
          (hasOtherRunChanged(runChangedTargets, item.thread.id, item.failedRunId) ||
            (targetShellRead.ok &&
              (latestTargetShell === null || !item.validateFinalTargetShell(latestTargetShell))))
        ) {
          filteredBatch.splice(index, 1);
          continue;
        }
        if (item.validateBeforeDispatch !== undefined) {
          const mergedVisible = latestTargetMergedVisible ?? { ok: false };
          if (!mergedVisible.ok) {
            if (item.onLaneReadUnavailable !== undefined) {
              yield* item.onLaneReadUnavailable();
              filteredBatch.splice(index, 1);
              continue;
            }
            if (!item.validateBeforeDispatch(dispatchableTargetShell, null)) {
              filteredBatch.splice(index, 1);
              continue;
            }
          } else if (
            !item.validateBeforeDispatch(dispatchableTargetShell, mergedVisible.visibleLinks)
          ) {
            filteredBatch.splice(index, 1);
            continue;
          }
        }
        if (
          item.deliveryExceptionCheck !== undefined &&
          !(yield* isDeliveryExceptionStillValid(item.deliveryExceptionCheck))
        ) {
          filteredBatch.splice(index, 1);
          continue;
        }
        if (
          (item.localDeliveryCheck === true ||
            (isCompletedRunSettledItem(item) &&
              latestTargetMergedVisible?.ok === true &&
              !hasOpenLinkedPullRequest(latestTargetMergedVisible.visibleLinks))) &&
          (yield* isLocalDeliveryDeferredSafe(targetThreadId))
        ) {
          filteredBatch.splice(index, 1);
          continue;
        }
        const disabledByPolicy =
          (item.requiresAutoRemediate === true && !currentSettings.botAutoRemediate) ||
          (item.requiresGlobalSupervision === true && !currentSettings.botGlobalSupervision);
        if (disabledByPolicy) {
          if (
            !isAutoRemediateDisabledCallbackStale(item, invalidatedTargets, runChangedTargets) &&
            item.onAutoRemediateDisabled !== undefined
          ) {
            let canWriteCard = true;
            if (item.validateFinalTargetShell !== undefined && !targetShellRead.ok) {
              const freshTargetRead = yield* readShellChecked(targetThreadId);
              const latestSettings = yield* readServerSettingsSafe();
              canWriteCard =
                freshTargetRead.ok &&
                freshTargetRead.shell !== null &&
                latestSettings !== null &&
                ((item.requiresAutoRemediate === true && !latestSettings.botAutoRemediate) ||
                  (item.requiresGlobalSupervision === true &&
                    !latestSettings.botGlobalSupervision)) &&
                isCompletedRunTargetEligible(freshTargetRead.shell, latestSettings) &&
                item.validateFinalTargetShell(freshTargetRead.shell) &&
                !isAutoRemediateDisabledCallbackStale(item, invalidatedTargets, runChangedTargets);
            }
            if (canWriteCard) {
              yield* item.onAutoRemediateDisabled();
            }
          }
          filteredBatch.splice(index, 1);
        }
      }
      if (filteredBatch.length === 0) return;

      const completedIndex = filteredBatch.findIndex(
        (item) => item.event.type === "thread.run_settled" && item.event.outcome === "completed",
      );
      let completionWakeCount: number | null = null;
      if (completedIndex !== -1) {
        const completedItem = filteredBatch[completedIndex]!;
        const completedEvent = completedItem.event as CompletedRunSettledMilestoneEvent;
        const currentCount = laneCompletionWakeCounts.get(targetThreadId) ?? 0;
        if (laneCycleLimitEscalated.has(targetThreadId)) {
          filteredBatch.splice(completedIndex, 1);
          if (filteredBatch.length === 0) return;
        } else if (currentCount >= MAX_CONSECUTIVE_LANE_COMPLETION_WAKES) {
          laneCycleLimitEscalated.add(targetThreadId);
          filteredBatch.splice(completedIndex, 1);
          yield* laneService.value
            .recordEscalation({
              kind: "lane_attention",
              targetThreadId,
              targetTitle: completedItem.thread.title,
              summary: `Supervision lane cycle limit reached on "${completedItem.thread.title}"`,
              detail: String(completedEvent.runId),
              dedupeKey: `${String(targetThreadId)}\0lane_cycle_limit\0${String(completedEvent.runId)}`,
              laneAttention: { reason: "lane_cycle_limit" },
            })
            .pipe(Effect.ignore);
          yield* dispatchRouterWake(
            [{ ...completedItem, escalation: false, laneCycleLimit: true }],
            currentSettings.botThreadId,
            invalidatedTargets,
            runChangedTargets,
          );
          if (filteredBatch.length === 0) return;
        } else {
          completionWakeCount = currentCount;
        }
      }

      const completedLaneItem = filteredBatch.find(
        (item) => item.event.type === "thread.run_settled" && item.event.outcome === "completed",
      );
      const completedLaneEvent =
        completedLaneItem?.event.type === "thread.run_settled" &&
        completedLaneItem.event.outcome === "completed"
          ? completedLaneItem.event
          : undefined;
      const allCompleted =
        filteredBatch.length > 0 &&
        filteredBatch.every(
          (item) => item.event.type === "thread.run_settled" && item.event.outcome === "completed",
        );
      const completedRun =
        allCompleted && completedLaneEvent !== undefined
          ? { threadId: targetThreadId, runId: completedLaneEvent.runId }
          : undefined;
      if (completedLaneEvent !== undefined) {
        yield* cancelStaleQueuedCompletedWakes({
          targetThreadId,
          keepRunId: completedLaneEvent.runId,
          receiverThreadId: botLaneThreadIdFor(targetThreadId),
        });
      }

      const environmentId = yield* environment.getEnvironmentId;
      const latest = filteredBatch[filteredBatch.length - 1]!;
      const formatEventItems = (autoRemediate: boolean, targetTitle?: string) => {
        const title = targetTitle ?? latest.thread.title;
        return filteredBatch.map((item) =>
          formatLaneItem(
            item,
            formatThreadLink({ environmentId, threadId: item.thread.id }, title),
            autoRemediate,
            title,
          ),
        );
      };
      const lines = formatEventItems(currentSettings.botAutoRemediate);
      const formatSummary = (targetTitle: string) =>
        filteredBatch.length === 1
          ? laneSummaryForItem(latest, targetTitle)
          : `${filteredBatch.length} updates for "${targetTitle}"`;
      const summary = formatSummary(latest.thread.title);
      const completionToken =
        completedLaneEvent !== undefined && completionWakeCount !== null ? {} : null;
      const releaseCompletionToken = () => {
        if (completionToken === null) return;
        const tokens = activeLaneCompletionTokens.get(targetThreadId);
        if (tokens === undefined) return;
        tokens.delete(completionToken);
        if (tokens.size === 0) activeLaneCompletionTokens.delete(targetThreadId);
      };
      if (completionToken !== null) {
        let tokens = activeLaneCompletionTokens.get(targetThreadId);
        if (tokens === undefined) {
          tokens = new Set<object>();
          activeLaneCompletionTokens.set(targetThreadId, tokens);
        }
        tokens.add(completionToken);
      }
      const deliveryExceptionChecks = filteredBatch.flatMap((item) =>
        item.deliveryExceptionCheck === undefined ? [] : [item.deliveryExceptionCheck],
      );
      const hasLocalDeliveryCheck = filteredBatch.some((item) => item.localDeliveryCheck === true);
      const verifyBeforeLaneSend = Effect.fn("BotWatchReactor.verifyBeforeLaneSend")(function* () {
        for (const check of deliveryExceptionChecks) {
          if (!(yield* isDeliveryExceptionStillValid(check))) return false;
        }
        if (hasLocalDeliveryCheck && (yield* isLocalDeliveryDeferredSafe(targetThreadId))) {
          return false;
        }
        return true;
      });
      const delivered = yield* Effect.gen(function* () {
        const isStillValid = (freshTarget: OrchestrationV2ThreadShell): boolean =>
          !invalidatedTargets.has(targetThreadId) &&
          filteredBatch.every((item) => {
            if (
              item.prFaultEpoch !== undefined &&
              prFaultDispatchEpochs.get(item.prFaultEpoch.entryKey) !==
                item.prFaultEpoch.expectedEpoch
            ) {
              return false;
            }
            if (item.validateFinalTargetShell !== undefined) {
              if (hasOtherRunChanged(runChangedTargets, item.thread.id, item.failedRunId)) {
                return false;
              }
              if (!item.validateFinalTargetShell(freshTarget)) return false;
            }
            if (isCompletedRunSettledItem(item)) {
              if (hasOtherRunChanged(runChangedTargets, item.thread.id, item.event.runId)) {
                return false;
              }
              if (isRunCompletionSupersededOrHeld(freshTarget, item.event.runId)) return false;
            }
            if (item.localDeliveryCheck === true) {
              if (!isCompletedThreadShellDeliveryEligible(freshTarget)) return false;
              if (hasOpenLinkedPullRequest(freshTarget)) return false;
            }
            return (
              item.completedRunRetryEpoch === undefined ||
              completedRunRetryEpochs.get(item.thread.id)?.epoch === item.completedRunRetryEpoch
            );
          });
        const delivered = yield* laneService.value.dispatchToLane({
          targetThreadId,
          text: lines.join("\n"),
          formatEventText: (autoRemediate, targetTitle) =>
            formatEventItems(autoRemediate, targetTitle).join("\n"),
          summary,
          formatSummary,
          outcome: laneOutcomeForItems(filteredBatch),
          autoRemediate: currentSettings.botAutoRemediate,
          requiresAutoRemediate: filteredBatch.some((item) => item.requiresAutoRemediate === true),
          requiresGlobalSupervision: filteredBatch.some(
            (item) => item.requiresGlobalSupervision === true,
          ),
          isStillValid,
          ...(deliveryExceptionChecks.length === 0 && !hasLocalDeliveryCheck
            ? {}
            : { verifyBeforeSend: verifyBeforeLaneSend }),
          ...(completedRun === undefined ? {} : { completedRun }),
        });
        if (
          delivered &&
          completionToken !== null &&
          activeLaneCompletionTokens.get(targetThreadId)?.has(completionToken) === true
        ) {
          laneCompletionWakeCounts.set(
            targetThreadId,
            (laneCompletionWakeCounts.get(targetThreadId) ?? 0) + 1,
          );
        }
        return delivered;
      }).pipe(Effect.ensuring(Effect.sync(releaseCompletionToken)));
      if (delivered) {
        yield* laneService.value
          .resolveInboxItems({
            targetThreadId,
            kinds: ["lane_attention"],
            dedupeKeyPrefixes: [
              BotSupervisionLaneService.botLaneDispatchFailedDedupeKey(targetThreadId),
            ],
          })
          .pipe(Effect.ignore);
        if (completedRun !== undefined) {
          rememberCompletedWakeReceiver(completedRun.threadId, botLaneThreadIdFor(targetThreadId));
        }
        yield* commitDeliveredPendingItems(filteredBatch, deliveredOriginals, originalByFiltered);
        return;
      }

      // The lane could not take the event: never drop a supervised failure or PR update. Record the
      // degraded delivery and forward the same events to the global router.
      if (invalidatedTargets.has(targetThreadId)) return;
      const freshSettings = yield* serverSettings.getSettings.pipe(
        Effect.orElseSucceed(() => null),
      );
      if (
        !freshSettings ||
        !freshSettings.botEnabled ||
        freshSettings.botThreadId === null ||
        freshSettings.botThreadId === targetThreadId ||
        freshSettings.botExcludedThreadIds.includes(targetThreadId) ||
        (!freshSettings.botGlobalSupervision &&
          !freshSettings.botWatchedThreadIds.includes(targetThreadId))
      ) {
        return;
      }
      const needsMergedVisible =
        completedLaneItem !== undefined ||
        filteredBatch.some((item) => item.validateBeforeDispatch !== undefined);
      const laneRead = needsMergedVisible
        ? yield* readShellChecked(botLaneThreadIdFor(targetThreadId))
        : null;
      const freshTarget = yield* readShellChecked(targetThreadId);
      if (
        freshTarget.ok &&
        (freshTarget.shell === null ||
          !isCompletedRunTargetEligible(freshTarget.shell, freshSettings))
      ) {
        return;
      }
      const freshShell = freshTarget.ok ? freshTarget.shell : null;
      const freshMergedVisible: MergedVisiblePullRequestRead | undefined =
        freshShell === null || !needsMergedVisible
          ? undefined
          : laneRead === null || !laneRead.ok
            ? { ok: false }
            : {
                ok: true,
                ...mergeVisiblePullRequestsWithOwners(
                  targetThreadId,
                  visibleThreadPullRequests(threadPullRequestsOf(freshShell)),
                  laneRead.shell === null
                    ? []
                    : visibleThreadPullRequests(threadPullRequestsOf(laneRead.shell)),
                ),
              };
      let deliveryValidBatch = filteredBatch;
      if (filteredBatch.some((item) => item.deliveryExceptionCheck !== undefined)) {
        const valid: Array<PendingLaneItem> = [];
        for (const item of filteredBatch) {
          if (
            item.deliveryExceptionCheck !== undefined &&
            !(yield* isDeliveryExceptionStillValid(item.deliveryExceptionCheck))
          ) {
            continue;
          }
          valid.push(item);
        }
        deliveryValidBatch = valid;
        if (deliveryValidBatch.length === 0) return;
      }
      const finalSettings = yield* serverSettings.getSettings.pipe(
        Effect.orElseSucceed(() => null),
      );
      if (invalidatedTargets.has(targetThreadId)) return;
      if (
        finalSettings === null ||
        !finalSettings.botEnabled ||
        finalSettings.botThreadId === null ||
        finalSettings.botThreadId === targetThreadId ||
        finalSettings.botExcludedThreadIds.includes(targetThreadId) ||
        (!finalSettings.botGlobalSupervision &&
          !finalSettings.botWatchedThreadIds.includes(targetThreadId))
      ) {
        return;
      }
      if (freshShell !== null && !isCompletedRunTargetEligible(freshShell, finalSettings)) {
        return;
      }
      let shouldRetryCompletedRun = false;
      const forwardBatch: Array<PendingLaneItem> = [];
      for (const item of deliveryValidBatch) {
        if (item.deliveryExceptionCheck !== undefined && freshShell === null) {
          continue;
        }
        if (
          item.validateFinalTargetShell !== undefined &&
          (hasOtherRunChanged(runChangedTargets, item.thread.id, item.failedRunId) ||
            freshShell === null ||
            !item.validateFinalTargetShell(freshShell))
        ) {
          continue;
        }
        if (item === completedLaneItem && completedLaneEvent !== undefined) {
          if (
            hasOtherRunChanged(runChangedTargets, item.thread.id, completedLaneEvent.runId) ||
            (item.completedRunRetryEpoch !== undefined &&
              completedRunRetryEpochs.get(item.thread.id)?.epoch !== item.completedRunRetryEpoch)
          ) {
            continue;
          }
          if (freshShell === null) {
            shouldRetryCompletedRun = true;
            continue;
          }
          if (isCompletedRunWakeStale(freshShell, finalSettings, completedLaneEvent.runId)) {
            continue;
          }
        }
        if (item.validateBeforeDispatch !== undefined) {
          const validationMerged: MergedVisiblePullRequestRead =
            freshShell === null ? { ok: false } : (freshMergedVisible ?? { ok: false });
          if (!validationMerged.ok) {
            if (item.onLaneReadUnavailable !== undefined) {
              yield* item.onLaneReadUnavailable();
              continue;
            }
            if (!item.validateBeforeDispatch(freshShell, null)) continue;
          } else if (!item.validateBeforeDispatch(freshShell, validationMerged.visibleLinks)) {
            continue;
          }
        }
        if (
          (item.requiresAutoRemediate === true && !finalSettings.botAutoRemediate) ||
          (item.requiresGlobalSupervision === true && !finalSettings.botGlobalSupervision)
        ) {
          if (
            !isAutoRemediateDisabledCallbackStale(item, invalidatedTargets, runChangedTargets) &&
            item.onAutoRemediateDisabled !== undefined
          ) {
            yield* item.onAutoRemediateDisabled();
          }
          continue;
        }
        if (item.suppressRouterFallback === true) {
          if (
            item.localDeliveryCheck === true &&
            (yield* isLocalDeliveryDeferredSafe(targetThreadId))
          ) {
            continue;
          }
          const degradedHandler = item.onDegradedFallback ?? item.onAutoRemediateDisabled;
          if (
            !isAutoRemediateDisabledCallbackStale(item, invalidatedTargets, runChangedTargets) &&
            degradedHandler !== undefined
          ) {
            yield* degradedHandler();
          }
          continue;
        }
        forwardBatch.push(item);
      }
      if (shouldRetryCompletedRun && completedLaneEvent !== undefined) {
        const retryThreadId = completedLaneEvent.threadId;
        const retryEpoch = completedLaneItem?.completedRunRetryEpoch;
        const nextAttempt = (completedLaneItem?.completedRunRetryCount ?? 0) + 1;
        if (
          retryThreadId !== null &&
          nextAttempt <= MAX_PR_FAULT_LANE_READ_RETRIES &&
          retryEpoch !== undefined &&
          completedRunRetryEpochs.get(retryThreadId)?.epoch === retryEpoch
        ) {
          if (completedRunPendingBatchEpochs.get(retryThreadId) === retryEpoch) {
            completedRunPendingBatchEpochs.delete(retryThreadId);
          }
          yield* scheduleCompletedRunWakeRetry({
            event: completedLaneEvent,
            attempt: nextAttempt,
            scope: serviceScope,
            retryEpoch,
          });
          handedOffRetryEpoch = retryEpoch;
        }
      }
      if (forwardBatch.length === 0) return;
      const forwardedCompletedLaneItem =
        completedLaneItem !== undefined && forwardBatch.includes(completedLaneItem)
          ? completedLaneItem
          : undefined;
      const forwardedCompletedEvent =
        forwardedCompletedLaneItem !== undefined ? completedLaneEvent : undefined;
      const forwardedCompletedStillValid =
        forwardedCompletedLaneItem !== undefined &&
        forwardedCompletedEvent !== undefined &&
        !invalidatedTargets.has(targetThreadId) &&
        !hasOtherRunChanged(runChangedTargets, targetThreadId, forwardedCompletedEvent.runId) &&
        (forwardedCompletedLaneItem.completedRunRetryEpoch === undefined ||
          completedRunRetryEpochs.get(targetThreadId)?.epoch ===
            forwardedCompletedLaneItem.completedRunRetryEpoch);
      if (
        forwardedCompletedStillValid &&
        forwardedCompletedLaneItem !== undefined &&
        forwardedCompletedEvent !== undefined &&
        freshShell !== null
      ) {
        const mergedLinks = freshMergedVisible ?? { ok: false };
        if (
          mergedLinks.ok &&
          !hasUnresolvedPullRequestFollowUpLinks(
            mergedLinks.visibleLinks,
            Option.isSome(pullRequestWatches),
          )
        ) {
          yield* recordMilestoneEscalationDurable(laneService.value, {
            kind: "milestone_ready",
            targetThreadId,
            targetTitle: freshShell.title,
            summary: `Run completed on "${freshShell.title}"`,
            detail: String(forwardedCompletedEvent.runId),
            dedupeKey: runSettledMilestoneDedupeKey(targetThreadId),
          });
        }
      }
      if (forwardedCompletedStillValid && forwardedCompletedEvent !== undefined) {
        yield* cancelStaleQueuedCompletedWakes({
          targetThreadId,
          keepRunId: forwardedCompletedEvent.runId,
          receiverThreadId: finalSettings.botThreadId,
        });
      }
      const dispatchSettings = yield* readServerSettingsSafe();
      if (
        dispatchSettings === null ||
        !dispatchSettings.botEnabled ||
        dispatchSettings.botThreadId === null ||
        dispatchSettings.botThreadId === targetThreadId ||
        dispatchSettings.botExcludedThreadIds.includes(targetThreadId) ||
        (!dispatchSettings.botGlobalSupervision &&
          !dispatchSettings.botWatchedThreadIds.includes(targetThreadId))
      ) {
        return;
      }
      if (!dispatchSettings.botAutoRemediate || !dispatchSettings.botGlobalSupervision) {
        for (let index = forwardBatch.length - 1; index >= 0; index -= 1) {
          const item = forwardBatch[index]!;
          const disabledByDispatchSettings =
            (item.requiresAutoRemediate === true && !dispatchSettings.botAutoRemediate) ||
            (item.requiresGlobalSupervision === true && !dispatchSettings.botGlobalSupervision);
          if (!disabledByDispatchSettings) continue;
          forwardBatch.splice(index, 1);
          if (isAutoRemediateDisabledCallbackStale(item, invalidatedTargets, runChangedTargets)) {
            continue;
          }
          if (item.onAutoRemediateDisabled !== undefined) {
            yield* item.onAutoRemediateDisabled();
          }
        }
        if (forwardBatch.length === 0) return;
      }
      const wiredForwardBatch = forwardBatch.map((item) => {
        const thread = freshShell ?? item.thread;
        return {
          ...item,
          thread,
          escalation: false,
          ...(item.custom === undefined
            ? {}
            : {
                customSummary: item.custom.formatSummary?.(thread.title) ?? item.custom.summary,
                customText: item.custom.text,
              }),
        };
      });
      const originalByWired = new Map<PendingWakeItem, PendingLaneItem>(
        wiredForwardBatch.map((item, index) => [item, forwardBatch[index]!] as const),
      );
      const deliveredItems = yield* dispatchRouterWake(
        wiredForwardBatch,
        dispatchSettings.botThreadId,
        invalidatedTargets,
        runChangedTargets,
      );
      if (deliveredItems.length === 0) return;
      const laneAttentionTitle = freshShell?.title ?? batch[0]?.thread.title ?? latest.thread.title;
      yield* laneService.value
        .recordEscalation({
          kind: "lane_attention",
          targetThreadId,
          targetTitle: laneAttentionTitle,
          summary: `Supervision lane unavailable for "${laneAttentionTitle}"`,
          detail: "The lane dispatch failed; events were forwarded to the global Bot router.",
          dedupeKey: BotSupervisionLaneService.botLaneDispatchFailedDedupeKey(targetThreadId),
          laneAttention: { reason: "lane_unavailable" },
        })
        .pipe(Effect.ignore);
      yield* commitDeliveredPendingItems(
        deliveredItems.map((item) => originalByWired.get(item) ?? item),
        deliveredOriginals,
        originalByFiltered,
      );
    }).pipe(
      Effect.withSpan("BotWatchReactor.flushWakes"),
      Effect.ensuring(
        Effect.suspend(() => {
          activeDispatchInvalidationSinks.delete(invalidatedTargets);
          activeDispatchRunChangedSinks.delete(runChangedTargets);
          for (const epoch of batchCompletedRetryEpochs) {
            if (epoch === handedOffRetryEpoch) continue;
            if (completedRunPendingBatchEpochs.get(targetThreadId) === epoch) {
              completedRunPendingBatchEpochs.delete(targetThreadId);
            }
            if (
              completedRunRetryEpochs.get(targetThreadId)?.epoch === epoch &&
              !completedRunRetryFibers.has(targetThreadId)
            ) {
              completedRunRetryEpochs.delete(targetThreadId);
            }
          }
          return dropPendingItems(batch.filter((item) => !deliveredOriginals.has(item)));
        }),
      ),
    );
  });

  // Serialize lane flushes per targetThreadId so concurrent completion wakes cannot race on wake counts.
  // Untraced outer loop: avoid billing the 2s COALESCE_WINDOW sleep to the flushLaneWakes span.
  const flushLaneWakes = Effect.fnUntraced(function* (
    targetThreadId: ThreadId,
    flushToken: object,
  ) {
    yield* Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(COALESCE_WINDOW);
        const batch = yield* Effect.sync(() => {
          const queued = pendingLaneWakes.get(targetThreadId) ?? [];
          pendingLaneWakes.delete(targetThreadId);
          return queued;
        });
        if (batch.length > 0) {
          yield* processLaneWakeBatch(targetThreadId, batch).pipe(
            Effect.withSpan("BotWatchReactor.flushLaneWakes"),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("Bot supervision lane flush failed", {
                    targetThreadId,
                    cause,
                  }),
            ),
          );
        }
        const hasMore = yield* Effect.sync(() => {
          const queued = pendingLaneWakes.get(targetThreadId);
          if (queued !== undefined && queued.length > 0) {
            return true;
          }
          if (laneFlushTokens.get(targetThreadId) === flushToken) {
            laneFlushTokens.delete(targetThreadId);
          }
          return false;
        });
        if (!hasMore) break;
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (laneFlushTokens.get(targetThreadId) === flushToken) {
            laneFlushTokens.delete(targetThreadId);
          }
        }),
      ),
    );
  });

  const scheduleLaneWake = Effect.fnUntraced(function* (item: PendingLaneItem, scope: Scope.Scope) {
    const targetThreadId = item.thread.id;
    const queued = pendingLaneWakes.get(targetThreadId) ?? [];
    queued.push(item);
    pendingLaneWakes.set(targetThreadId, queued);
    if (item.completedRunRetryEpoch !== undefined) {
      completedRunPendingBatchEpochs.set(targetThreadId, item.completedRunRetryEpoch);
    }
    if (laneFlushTokens.has(targetThreadId)) return;
    const flushToken = {};
    laneFlushTokens.set(targetThreadId, flushToken);
    yield* flushLaneWakes(targetThreadId, flushToken).pipe(Effect.forkIn(scope));
  });

  const queueRouterWake = Effect.fnUntraced(function* (item: PendingWakeItem, scope: Scope.Scope) {
    pendingWakes.push(item);
    if (flushScheduled) return;
    flushScheduled = true;
    yield* flushWakes().pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Bot wake flush failed", { cause }),
      ),
      Effect.forkIn(scope),
    );
  });

  const reconcileStateFilePath = Effect.fnUntraced(function* () {
    if (Option.isNone(serverConfig) || Option.isNone(fileSystem) || Option.isNone(path)) {
      return null;
    }
    const scratchRoot = Option.isSome(managedFolders)
      ? yield* managedFolders.value.scratchRoot.pipe(
          Effect.orElseSucceed(() => Option.none<string>()),
        )
      : Option.none<string>();
    const workspaceDir = resolveBotWorkspaceDir({
      path: path.value,
      scratchRoot: Option.getOrNull(scratchRoot),
      baseDir: serverConfig.value.baseDir,
    });
    return path.value.join(workspaceDir, SUPERVISION_RECONCILE_STATE_FILE);
  });

  const trimPrFaultEntries = () => {
    while (prFaultEntries.size > MAX_PERSISTED_PR_FAULT_ENTRIES) {
      let victimKey: string | undefined;
      for (const [key, entry] of prFaultEntries) {
        if (!entry.blockerEscalated) {
          victimKey = key;
          break;
        }
      }
      if (victimKey === undefined) victimKey = prFaultEntries.keys().next().value;
      if (victimKey === undefined) break;
      prFaultEntries.delete(victimKey);
    }
  };

  const loadPrFaultState = Effect.fn("BotWatchReactor.loadPrFaultState")(function* () {
    if (prFaultStateLoaded) return;
    yield* prFaultLoadMutex.withPermit(
      Effect.gen(function* () {
        if (prFaultStateLoaded) return;
        const filePath = yield* reconcileStateFilePath();
        if (filePath !== null && Option.isSome(fileSystem)) {
          const read = yield* fileSystem.value.readFileString(filePath).pipe(
            Effect.map((contents) => ({ status: "ok" as const, contents })),
            Effect.catchReason("PlatformError", "NotFound", () =>
              Effect.succeed({ status: "missing" as const }),
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("Bot supervision reconcile state read failed", {
                    filePath,
                    cause,
                  }).pipe(Effect.as({ status: "error" as const })),
            ),
          );
          if (read.status === "error") return;
          if (read.status === "ok") {
            const decoded = decodeSupervisionReconcileState(read.contents);
            if (Option.isNone(decoded)) {
              prFaultStateReadOnly = true;
              yield* Effect.logWarning(
                "Bot supervision reconcile state is corrupt; leaving the file untouched",
                { filePath },
              );
              prFaultStateLoaded = true;
              return;
            }
            const state = decoded.value;
            for (const entry of state.prFaults) {
              const key = prFaultEntryKey(entry.threadId, entry.prKey);
              // Never overwrite newer in-memory state with a retry read of a stale snapshot.
              if (!prFaultEntries.has(key)) prFaultEntries.set(key, entry);
            }
            for (const key of state.deliveryExceptions ?? []) {
              deliveryExceptionWakeKeys.add(key);
            }
            const inMemoryFailedRunWakeKeys = [...reconciledFailedRunWakeDedupe];
            reconciledFailedRunWakeDedupe.clear();
            for (const key of state.failedRunWakeKeys) {
              reconciledFailedRunWakeDedupe.add(key);
            }
            for (const key of inMemoryFailedRunWakeKeys) {
              reconciledFailedRunWakeDedupe.delete(key);
              reconciledFailedRunWakeDedupe.add(key);
            }
            const inMemoryCompletedDeliveryWakes = [...completedDeliveryWakeByThread.values()];
            completedDeliveryWakeByThread.clear();
            for (const entry of state.completedDeliveryWakes ?? []) {
              completedDeliveryWakeByThread.delete(entry.threadId);
              completedDeliveryWakeByThread.set(entry.threadId, entry);
            }
            for (const entry of inMemoryCompletedDeliveryWakes) {
              completedDeliveryWakeByThread.delete(entry.threadId);
              completedDeliveryWakeByThread.set(entry.threadId, entry);
            }
            trimReconciledFailedRunWakeDedupe();
            trimCompletedDeliveryWakes();
            trimPrFaultEntries();
          }
        }
        prFaultStateLoaded = true;
      }),
    );
  });

  const persistPrFaultState = Effect.fn("BotWatchReactor.persistPrFaultState")(function* () {
    if (Option.isNone(fileSystem) || Option.isNone(path)) return;
    if (prFaultStateReadOnly) return;
    if (!prFaultStateLoaded) {
      yield* loadPrFaultState();
      if (!prFaultStateLoaded || prFaultStateReadOnly) return;
    }
    const filePath = yield* reconcileStateFilePath();
    if (filePath === null) return;
    const fs = fileSystem.value;
    const pathService = path.value;
    yield* prFaultPersistMutex.withPermit(
      Effect.gen(function* () {
        const entries = [...prFaultEntries.values()];
        const completedDeliveryWakes = [...completedDeliveryWakeByThread.values()];
        yield* writeFileStringAtomically({
          filePath,
          contents: `${encodeSupervisionReconcileState({
            version: 1,
            prFaults: entries,
            deliveryExceptions: [...deliveryExceptionWakeKeys],
            failedRunWakeKeys: [...reconciledFailedRunWakeDedupe],
            ...(completedDeliveryWakes.length === 0 ? {} : { completedDeliveryWakes }),
          })}\n`,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, pathService),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot supervision reconcile state write failed", {
                  filePath,
                  cause,
                }),
          ),
        );
      }),
    );
  });

  const savePrFaultEntry = Effect.fnUntraced(function* (entry: PersistedPrFaultEntry) {
    const key = prFaultEntryKey(entry.threadId, entry.prKey);
    if (prFaultEntries.has(key)) prFaultEntries.delete(key);
    prFaultEntries.set(key, entry);
    trimPrFaultEntries();
    yield* persistPrFaultState();
  });

  const deliverPrFaultEntry = Effect.fnUntraced(function* (input: {
    readonly entry: PersistedPrFaultEntry;
    readonly entryKey: string;
    readonly expectedEpoch: number;
  }) {
    if (prFaultDispatchEpochs.get(input.entryKey) !== input.expectedEpoch) return;
    yield* cancelCoveredPrFaultGraceTimer({
      threadId: input.entry.threadId,
      prKey: input.entry.prKey,
      coveredFaultSignature: input.entry.faultSignature,
      coveredHeadSha: input.entry.headSha,
    });
    if (prFaultDispatchEpochs.get(input.entryKey) !== input.expectedEpoch) return;
    yield* savePrFaultEntry(input.entry);
  });

  const persistDeliveryExceptionWake = Effect.fnUntraced(function* (dedupeKey: string) {
    deliveryExceptionWakeKeys.add(dedupeKey);
    if (deliveryExceptionWakeKeys.size > MAX_TRACKED_RECONCILE_KEYS) {
      const oldest = deliveryExceptionWakeKeys.values().next().value;
      if (oldest !== undefined) deliveryExceptionWakeKeys.delete(oldest);
    }
    yield* persistPrFaultState();
  });

  const releasePendingCompletedDeliveryWake = (
    threadId: ThreadId,
    runId: RunId,
    branchFingerprint: string,
  ) => {
    const pending = completedDeliveryWakePending.get(threadId);
    if (
      pending !== undefined &&
      pending.runId === runId &&
      pending.branchFingerprint === branchFingerprint
    ) {
      completedDeliveryWakePending.delete(threadId);
    }
  };

  const persistCompletedDeliveryWake = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId,
    branchFingerprint: string,
  ) {
    yield* Effect.gen(function* () {
      yield* loadPrFaultState();
      completedDeliveryWakeByThread.delete(threadId);
      completedDeliveryWakeByThread.set(threadId, {
        threadId,
        lastRunId: String(runId),
        branchFingerprint,
      });
      trimCompletedDeliveryWakes();
      yield* persistPrFaultState();
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          releasePendingCompletedDeliveryWake(threadId, runId, branchFingerprint);
        }),
      ),
    );
  });

  const clearCompletedDeliveryWake = Effect.fnUntraced(function* (threadId: ThreadId) {
    completedDeliveryWakePending.delete(threadId);
    yield* loadPrFaultState();
    if (completedDeliveryWakeByThread.delete(threadId)) {
      yield* persistPrFaultState();
    }
  });

  const markFailedRunWakeHandled = Effect.fnUntraced(function* (dedupeKey: string) {
    yield* Effect.gen(function* () {
      yield* loadPrFaultState();
      reconciledFailedRunWakeDedupe.delete(dedupeKey);
      reconciledFailedRunWakeDedupe.add(dedupeKey);
      trimReconciledFailedRunWakeDedupe();
      yield* persistPrFaultState();
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          reconciledFailedRunPending.delete(dedupeKey);
        }),
      ),
    );
  });

  const cancelPrFaultGraceTimerByKey = Effect.fnUntraced(function* (
    threadId: ThreadId,
    prKey: string,
  ) {
    const key = prFaultEntryKey(threadId, prKey);
    const timer = prFaultGraceTimers.get(key);
    if (timer === undefined) return false;
    prFaultGraceTimers.delete(key);
    if (timer.fiber !== null) {
      yield* Fiber.interrupt(timer.fiber).pipe(Effect.ignore);
    }
    return true;
  });

  const cancelCoveredPrFaultGraceTimer = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly prKey: string;
    readonly coveredFaultSignature: string;
    readonly coveredHeadSha: string | null;
  }) {
    const key = prFaultEntryKey(input.threadId, input.prKey);
    const timer = prFaultGraceTimers.get(key);
    if (timer === undefined) return false;
    const covered = new Set(
      input.coveredFaultSignature.split(",").filter((dimension) => dimension.length > 0),
    );
    const timerDimensions = timer.faultSignature
      .split(",")
      .filter((dimension) => dimension.length > 0);
    if (timerDimensions.some((dimension) => !covered.has(dimension))) {
      return false;
    }
    if (
      timer.headSha !== null &&
      input.coveredHeadSha !== null &&
      timer.headSha !== input.coveredHeadSha
    ) {
      return false;
    }
    prFaultGraceTimers.delete(key);
    if (timer.fiber !== null) {
      yield* Fiber.interrupt(timer.fiber).pipe(Effect.ignore);
    }
    return true;
  });

  const cancelThreadPrFaultGraceTimers = Effect.fnUntraced(function* (threadId: ThreadId) {
    const prefix = `${String(threadId)}\0`;
    const keys = [...prFaultGraceTimers.keys()].filter((key) => key.startsWith(prefix));
    for (const key of keys) {
      const timer = prFaultGraceTimers.get(key);
      if (timer === undefined) continue;
      prFaultGraceTimers.delete(key);
      if (timer.fiber !== null) {
        yield* Fiber.interrupt(timer.fiber).pipe(Effect.ignore);
      }
    }
  });

  const cancelPrFaultGraceTimersForWake = Effect.fnUntraced(function* (
    targetThreadId: ThreadId,
    pullRequests: ReadonlyArray<ThreadPullRequestKey>,
    shellHint?: OrchestrationV2ThreadShell | null,
  ) {
    const keys = new Set<string>();
    for (const pr of pullRequests) {
      keys.add(threadPullRequestKeyOf(pr));
    }
    let shell = shellHint;
    if (shell === undefined) {
      const read = yield* readShellChecked(targetThreadId);
      shell = read.ok ? read.shell : null;
    }
    if (shell !== null) {
      for (const link of visibleThreadPullRequests(threadPullRequestsOf(shell))) {
        if (pullRequests.some((pr) => threadPullRequestKeysEqual(link, pr))) {
          keys.add(threadPullRequestKeyOf(link));
        }
      }
    }
    for (const key of keys) {
      yield* cancelPrFaultGraceTimerByKey(targetThreadId, key);
    }
  });

  const resolvePullRequestFaultCards = Effect.fnUntraced(function* (
    threadId: ThreadId,
    prKey: string,
  ) {
    if (Option.isNone(laneService)) return;
    yield* laneService.value
      .resolveInboxItems({
        targetThreadId: threadId,
        kinds: ["lane_attention"],
        dedupeKeyPrefixes: [
          `${String(threadId)}\0pr_fault_attention\0${prKey}\0`,
          `${String(threadId)}\0pr_fault_blocker\0${prKey}\0`,
        ],
      })
      .pipe(Effect.ignore);
  });

  const unionFaultSignatures = (signatures: ReadonlyArray<string | undefined>): string => {
    const parts = new Set<string>();
    for (const signature of signatures) {
      if (signature === undefined) continue;
      for (const part of signature.split(",")) {
        if (part.length > 0) parts.add(part);
      }
    }
    return [...parts].toSorted().join(",");
  };

  const resolveHealthyPullRequestFaultCards = Effect.fnUntraced(function* (
    threadId: ThreadId,
    prKey: string,
    link: ThreadPullRequestLink,
    trackedSignature: string,
  ) {
    if (Option.isNone(laneService)) return;
    const service = laneService.value;
    const listUnresolved = readOptionalServiceMember(() => service.listUnresolvedInboxDedupeKeys);
    if (listUnresolved === null) return;
    const dedupeKeys = yield* listUnresolved({
      targetThreadId: threadId,
      kinds: ["lane_attention"],
      dedupeKeyPrefixes: [
        `${String(threadId)}\0pr_fault_attention\0${prKey}\0`,
        `${String(threadId)}\0pr_fault_blocker\0${prKey}\0`,
      ],
    }).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    for (const dedupeKey of dedupeKeys) {
      const separator = dedupeKey.lastIndexOf("\0");
      const cardSignature = separator === -1 ? "" : dedupeKey.slice(separator + 1);
      if (cardSignature.length === 0) continue;
      const effectiveSignature = unionFaultSignatures([trackedSignature, cardSignature]);
      if (!isPullRequestFaultResolved(link, effectiveSignature)) continue;
      yield* service
        .resolveInboxItems({
          targetThreadId: threadId,
          kinds: ["lane_attention"],
          dedupeKey,
        })
        .pipe(Effect.ignore);
    }
  });

  const clearHealthyPullRequestFaults = Effect.fnUntraced(function* (
    threadId: ThreadId,
    links: ReadonlyArray<ThreadPullRequestLink>,
  ) {
    yield* loadPrFaultState();
    let changed = false;
    for (const link of links) {
      const prKey = threadPullRequestKeyOf(link);
      const key = prFaultEntryKey(threadId, prKey);
      const existing = prFaultEntries.get(key);
      const timer = prFaultGraceTimers.get(key);
      const pending = prFaultPendingDispatches.get(key);
      const batchSignatures = prFaultBatchSignatures.get(key);
      const trackedSignature = unionFaultSignatures([
        existing?.faultSignature,
        timer?.faultSignature,
        pending?.faultSignature,
        ...(batchSignatures === undefined
          ? []
          : [...batchSignatures].map((token) => token.faultSignature)),
      ]);
      if (trackedSignature.length > 0 && isPullRequestFaultResolved(link, trackedSignature)) {
        bumpPrFaultEpoch(threadId, prKey);
        yield* cancelPrFaultGraceTimerByKey(threadId, prKey);
        if (existing !== undefined) {
          prFaultEntries.delete(key);
          changed = true;
        }
        const listUnresolved = Option.isSome(laneService)
          ? readOptionalServiceMember(() => laneService.value.listUnresolvedInboxDedupeKeys)
          : null;
        if (listUnresolved === null) {
          yield* resolvePullRequestFaultCards(threadId, prKey);
        }
      } else if (
        existing !== undefined &&
        !existing.blockerEscalated &&
        existing.faultSignature.split(",").includes("failing") &&
        !isExplicitlyUnwatchedPullRequest(link) &&
        link.source !== "stack-dismissed" &&
        link.snapshot !== null &&
        link.snapshot.state === "open" &&
        link.snapshot.isDraft !== true
      ) {
        const linkHeadSha = link.watch?.headSha ?? link.endedWatch?.headSha ?? null;
        const sameOrUnknownHead =
          existing.headSha === null || linkHeadSha === null || existing.headSha === linkHeadSha;
        if (
          link.snapshot.checksState === "pending" &&
          sameOrUnknownHead &&
          existing.checksRearmed !== true
        ) {
          prFaultEntries.set(key, { ...existing, checksRearmed: true });
          changed = true;
        } else if (link.snapshot.checksState === "passing" && existing.checksRearmed === true) {
          const { checksRearmed: _cleared, ...withoutRearmed } = existing;
          prFaultEntries.set(key, withoutRearmed);
          changed = true;
        }
      }
      if (extractOpenPullRequestFaults(link).length === 0) {
        yield* resolveHealthyPullRequestFaultCards(threadId, prKey, link, trackedSignature);
      }
    }
    if (changed) yield* persistPrFaultState();
  });

  const clearTerminalPullRequestFaults = Effect.fnUntraced(function* (
    threadId: ThreadId,
    link: ThreadPullRequestLink,
  ) {
    yield* loadPrFaultState();
    const prKey = threadPullRequestKeyOf(link);
    bumpPrFaultEpoch(threadId, prKey);
    yield* cancelPrFaultGraceTimerByKey(threadId, prKey);
    const key = prFaultEntryKey(threadId, prKey);
    if (prFaultEntries.has(key)) {
      prFaultEntries.delete(key);
      yield* persistPrFaultState();
    }
    yield* resolvePullRequestFaultCards(threadId, prKey);
  });

  const clearThreadPrFaultStates = Effect.fnUntraced(function* (
    threadIds: ReadonlyArray<ThreadId>,
  ) {
    if (threadIds.length === 0) return;
    for (const threadId of threadIds) {
      bumpThreadPrFaultEpochs(threadId);
      yield* cancelThreadPrFaultGraceTimers(threadId);
      releasePrFaultPendingDispatchesForThread(threadId);
    }
    yield* loadPrFaultState();
    const ids = new Set(threadIds);
    let changed = false;
    for (const [key, entry] of prFaultEntries) {
      if (!ids.has(entry.threadId)) continue;
      prFaultEntries.delete(key);
      changed = true;
    }
    if (changed) yield* persistPrFaultState();
  });

  const clearThreadPrFaultState = Effect.fnUntraced(function* (threadId: ThreadId) {
    yield* clearThreadPrFaultStates([threadId]);
  });

  const clearVanishedPullRequestFaults = Effect.fnUntraced(function* (
    threadId: ThreadId,
    visibleLinks: ReadonlyArray<ThreadPullRequestLink>,
  ) {
    yield* loadPrFaultState();
    const prefix = `${String(threadId)}\0`;
    const visiblePrKeys = new Set(visibleLinks.map((link) => threadPullRequestKeyOf(link)));
    const vanishedEntryKeys = new Set<string>();
    for (const [key, entry] of prFaultEntries) {
      if (entry.threadId === threadId && !visiblePrKeys.has(entry.prKey)) {
        vanishedEntryKeys.add(key);
      }
    }
    for (const [key, timer] of prFaultGraceTimers) {
      if (timer.threadId !== threadId || !key.startsWith(prefix)) continue;
      if (!visiblePrKeys.has(key.slice(prefix.length))) vanishedEntryKeys.add(key);
    }
    for (const [key, pending] of prFaultPendingDispatches) {
      if (pending.threadId !== threadId || !key.startsWith(prefix)) continue;
      if (!visiblePrKeys.has(key.slice(prefix.length))) vanishedEntryKeys.add(key);
    }
    for (const key of prFaultDispatchEpochs.keys()) {
      if (!key.startsWith(prefix)) continue;
      if (!visiblePrKeys.has(key.slice(prefix.length))) vanishedEntryKeys.add(key);
    }
    const listUnresolved = Option.isSome(laneService)
      ? readOptionalServiceMember(() => laneService.value.listUnresolvedInboxDedupeKeys)
      : null;
    if (listUnresolved !== null) {
      const cardPrefixes = prFaultCardDedupeKeyPrefixes(threadId);
      const dedupeKeys = yield* listUnresolved({
        targetThreadId: threadId,
        kinds: ["lane_attention"],
        dedupeKeyPrefixes: cardPrefixes,
      }).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      for (const dedupeKey of dedupeKeys) {
        const matchedPrefix = cardPrefixes.find((candidate) => dedupeKey.startsWith(candidate));
        if (matchedPrefix === undefined) continue;
        const remainder = dedupeKey.slice(matchedPrefix.length);
        const separator = remainder.lastIndexOf("\0");
        if (separator === -1) continue;
        const prKey = remainder.slice(0, separator);
        if (prKey.length > 0 && !visiblePrKeys.has(prKey)) {
          vanishedEntryKeys.add(prFaultEntryKey(threadId, prKey));
        }
      }
    }
    if (vanishedEntryKeys.size === 0) return;
    let changed = false;
    const vanishedPrKeys: Array<string> = [];
    for (const entryKey of vanishedEntryKeys) {
      prFaultDispatchEpochs.delete(entryKey);
      prFaultPendingDispatches.delete(entryKey);
      if (prFaultEntries.delete(entryKey)) changed = true;
      vanishedPrKeys.push(entryKey.slice(prefix.length));
    }
    for (const prKey of vanishedPrKeys) {
      yield* cancelPrFaultGraceTimerByKey(threadId, prKey);
      yield* resolvePullRequestFaultCards(threadId, prKey);
    }
    if (changed) yield* persistPrFaultState();
  });

  const clearTerminalAndVanishedPullRequestFaults = Effect.fnUntraced(function* (
    threadId: ThreadId,
    visibleLinks: ReadonlyArray<ThreadPullRequestLink>,
  ) {
    for (const link of visibleLinks) {
      if (
        link.snapshot?.state === "merged" ||
        link.snapshot?.state === "closed" ||
        isExplicitlyUnwatchedPullRequest(link)
      ) {
        yield* clearTerminalPullRequestFaults(threadId, link);
      }
    }
    yield* clearVanishedPullRequestFaults(threadId, visibleLinks);
  });

  const resetThreadPrFaultEscalations = Effect.fnUntraced(function* (threadId: ThreadId) {
    yield* clearThreadPrFaultStates([threadId]);
  });

  const isTargetThreadStopped = Effect.fnUntraced(function* (
    targetThreadId: ThreadId,
    shell?: OrchestrationV2ThreadShell | null,
  ): Effect.fn.Return<boolean, never, never> {
    // A rolled-back stopped run keeps its shell status/latestRunStopRequested until a new run starts,
    // so only non-rolled-back shells can short-circuit without inspecting earlier non-rolled-back runs.
    if (shell?.latestRunStopRequested === true && shell.status !== "rolled_back") {
      return true;
    }
    const getThreadRecords = readOptionalServiceMember(() => projections.getThreadRecords);
    const hasRunInterruptRequest = readOptionalServiceMember(
      () => projections.hasRunInterruptRequest,
    );
    if (
      typeof getThreadRecords !== "function" ||
      Effect.isEffect(getThreadRecords) ||
      typeof hasRunInterruptRequest !== "function" ||
      Effect.isEffect(hasRunInterruptRequest)
    ) {
      return false;
    }
    const records = yield* getThreadRecords(targetThreadId, ["runs"]).pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed({ ok: false as const }),
      ),
    );
    if (!records.ok) return true;
    const latest = latestExecutedRun(
      records.value.runs.filter((run) => run.status !== "rolled_back"),
    );
    if (latest === null) return false;
    return yield* hasRunInterruptRequest(targetThreadId, latest.id).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(true),
      ),
    );
  });

  const isSupervisedThreadStillEligible = Effect.fn(
    "BotWatchReactor.isSupervisedThreadStillEligible",
  )(function* (targetThreadId: ThreadId) {
    const shellRead = yield* readShellChecked(targetThreadId);
    if (!shellRead.ok) return false;
    const shell = shellRead.shell;
    if (shell === null) return false;
    if (shell.deletedAt !== null || shell.archivedAt !== null || isSettledThreadShell(shell)) {
      return false;
    }
    if (yield* isTargetThreadStopped(targetThreadId, shell)) {
      return false;
    }
    const latest = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    return (
      latest !== null &&
      latest.botEnabled &&
      latest.botThreadId !== null &&
      latest.botThreadId !== targetThreadId &&
      !latest.botExcludedThreadIds.includes(targetThreadId) &&
      (latest.botGlobalSupervision || latest.botWatchedThreadIds.includes(targetThreadId))
    );
  });

  const ensurePullRequestWatched = Effect.fn("BotWatchReactor.ensurePullRequestWatched")(function* (
    thread: OrchestrationV2ThreadShell,
    link: ThreadPullRequestLink,
    watchOwnerThreadId: ThreadId,
  ): Effect.fn.Return<boolean, never, never> {
    if (Option.isNone(pullRequestWatches)) return false;
    if (!isAutoWatchableOpenPullRequest(link)) return false;
    if (yield* isTargetThreadStopped(thread.id, thread)) return false;
    const latestSettings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (
      latestSettings === null ||
      !latestSettings.botEnabled ||
      latestSettings.botThreadId === null ||
      latestSettings.botThreadId === thread.id ||
      latestSettings.botExcludedThreadIds.includes(thread.id) ||
      (!latestSettings.botGlobalSupervision &&
        !latestSettings.botWatchedThreadIds.includes(thread.id))
    ) {
      return false;
    }
    const prKey = threadPullRequestKeyOf(link);
    const key = `${String(watchOwnerThreadId)}\0${prKey}`;
    if (prWatchInFlight.has(key)) return false;
    prWatchInFlight.add(key);
    return yield* pullRequestWatches.value
      .setWatching({
        threadId: watchOwnerThreadId,
        projectId: thread.projectId,
        target: {
          url: link.url,
          host: link.host,
          repository: link.repository,
          number: link.number,
          ...(link.target === undefined ? {} : { target: link.target }),
        },
        watching: true,
        until: "merged",
        skipIfPreviouslyWatched: true,
        requireExistingLink: true,
        verifyStillEligible: () => isSupervisedThreadStillEligible(thread.id),
      })
      .pipe(
        Effect.map((result) => result.watching === true),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Bot auto PR watch failed", {
                threadId: watchOwnerThreadId,
                prUrl: link.url,
                cause,
              }).pipe(Effect.as(false)),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            prWatchInFlight.delete(key);
          }),
        ),
      );
  });

  const schedulePullRequestWatch = Effect.fnUntraced(function* (
    thread: OrchestrationV2ThreadShell,
    link: ThreadPullRequestLink,
    scope: Scope.Scope,
    watchOwnerThreadId: ThreadId = thread.id,
  ) {
    if (Option.isNone(pullRequestWatches)) return;
    if (!isAutoWatchableOpenPullRequest(link)) return;
    yield* ensurePullRequestWatched(thread, link, watchOwnerThreadId).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Bot background PR watch failed", {
              threadId: watchOwnerThreadId,
              prUrl: link.url,
              cause,
            }),
      ),
      Effect.forkIn(scope),
      Effect.asVoid,
    );
  });

  const makeSyntheticObservationEvent = Effect.fnUntraced(function* (
    thread: OrchestrationV2ThreadShell,
    links: ReadonlyArray<ThreadPullRequestLink>,
    summary: string,
  ): Effect.fn.Return<Extract<MilestoneEvent, { readonly type: "pr.watch_wake" }>, never, never> {
    const now = yield* DateTime.now;
    const prKeyPart = links.map((link) => threadPullRequestKeyOf(link)).join(",") || "none";
    return {
      id: MilestoneId.make(`bot-synthetic:${String(thread.id)}:${prKeyPart}`),
      type: "pr.watch_wake",
      occurredAt: IsoDateTime.make(DateTime.formatIso(now)),
      projectId: thread.projectId,
      threadId: thread.id,
      parentThreadId: null,
      actor: { type: "system" },
      isSubagentChild: false,
      pullRequests: links.map((link) => ({
        host: link.host,
        repository: link.repository,
        number: link.number,
        ...(link.target === undefined ? {} : { target: link.target }),
      })),
      outcome: "failed",
      summary,
      watchEnded: false,
    };
  });

  const workItemLinkedToThread = (item: WorkItem, threadId: ThreadId): boolean =>
    item.sources.some((source) => source.threadId === threadId) ||
    item.executions.some((execution) => execution.threadId === threadId);

  const isDeliveryExceptionStillValid = Effect.fnUntraced(function* (
    check: DeliveryExceptionCheck,
  ): Effect.fn.Return<boolean, never, never> {
    if (Option.isNone(workItems)) return false;
    const item = yield* workItems.value.get(check.workItemId).pipe(
      Effect.map((read) => read as WorkItem | null),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
      ),
    );
    if (item === null || item.archived) return false;
    if (item.version !== check.version) return false;
    if (!workItemLinkedToThread(item, check.threadId)) return false;
    return deriveDeliveryAttention(item)?.reason === "delivery_exception";
  });

  interface ActiveDeliveryWorkItemsRead {
    readonly ok: boolean;
    readonly truncated: boolean;
    readonly items: ReadonlyArray<WorkItem>;
  }

  const readActiveDeliveryWorkItemsSafe = Effect.fnUntraced(function* (): Effect.fn.Return<
    ActiveDeliveryWorkItemsRead,
    never,
    never
  > {
    if (Option.isNone(workItems)) return { ok: true, truncated: false, items: [] };
    const listDeliveries =
      typeof workItems.value.listActiveDeliveries === "function"
        ? workItems.value.listActiveDeliveries(501)
        : workItems.value.listActiveFull(501);
    return yield* listDeliveries.pipe(
      Effect.map((items) => ({
        ok: true as const,
        truncated: items.length > 500,
        items,
      })),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.succeed({ ok: false, truncated: false, items: [] }),
      ),
    );
  });

  const hasIncompleteWorkItemDelivery = Effect.fnUntraced(function* (
    threadId: ThreadId,
    preloadedRead?: ActiveDeliveryWorkItemsRead | null,
  ): Effect.fn.Return<{ readonly ok: boolean; readonly blocked: boolean }, never, never> {
    if (Option.isNone(workItems)) return { ok: true, blocked: false };
    const read =
      preloadedRead === undefined ? yield* readActiveDeliveryWorkItemsSafe() : preloadedRead;
    if (read === null || !read.ok || read.truncated) return { ok: false, blocked: true };
    const blocked = read.items.some(
      (item) =>
        workItemLinkedToThread(item, threadId) &&
        item.delivery !== undefined &&
        !isDeliveryCompleteAndSynced(item.delivery),
    );
    return { ok: true, blocked };
  });

  const isEligibleForWatchPrune = Effect.fnUntraced(function* (
    threadId: ThreadId,
    shell: OrchestrationV2ThreadShell | null,
    preloadedRead?: ActiveDeliveryWorkItemsRead | null,
    reconcile?: {
      readonly lifecycleHint?: "deleted" | "archived" | "settled";
      readonly visibleLinks?: ReadonlyArray<ThreadPullRequestLink>;
    },
  ) {
    if (reconcile?.lifecycleHint === "deleted") return true;
    if (shell === null || shell.deletedAt !== null) return true;
    if (shell.archivedAt !== null || isSettledThreadShell(shell)) {
      const hasOpenPr =
        reconcile?.visibleLinks !== undefined
          ? hasOpenLinkedPullRequest(reconcile.visibleLinks)
          : hasOpenLinkedPullRequest(shell);
      if (hasOpenPr) return false;
      const delivery = yield* hasIncompleteWorkItemDelivery(threadId, preloadedRead);
      return delivery.ok && !delivery.blocked;
    }
    return false;
  });

  const readShellSnapshotSafe = Effect.fnUntraced(function* (
    options: ProjectionStore.ShellSnapshotOptions,
  ) {
    if (typeof projections.getShellSnapshot !== "function") return null;
    return yield* projections
      .getShellSnapshot(options)
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
        ),
      );
  });

  const readLaneShellsById = Effect.fnUntraced(function* (
    laneIds: ReadonlyArray<ThreadId>,
  ): Effect.fn.Return<ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> | null, never, never> {
    const byId = new Map<ThreadId, OrchestrationV2ThreadShell>();
    if (laneIds.length === 0) return byId;
    const snapshot = yield* readShellSnapshotSafe({ threadIds: laneIds });
    if (snapshot === null) return null;
    for (const shell of [...snapshot.threads, ...snapshot.archivedThreads]) {
      byId.set(shell.id, shell);
    }
    return byId;
  });

  const watchOwnerThreadIdByPrKeyFor = (
    targetThreadId: ThreadId,
    targetVisible: ReadonlyArray<ThreadPullRequestLink>,
    visibleLinks: ReadonlyArray<ThreadPullRequestLink>,
  ): ReadonlyMap<string, ThreadId> => {
    const targetPrKeys = new Set(targetVisible.map((link) => threadPullRequestKeyOf(link)));
    const laneThreadId = botLaneThreadIdFor(targetThreadId);
    const owners = new Map<string, ThreadId>();
    for (const link of visibleLinks) {
      const prKey = threadPullRequestKeyOf(link);
      owners.set(prKey, targetPrKeys.has(prKey) ? targetThreadId : laneThreadId);
    }
    return owners;
  };

  const mergeVisiblePullRequestsWithOwners = (
    targetThreadId: ThreadId,
    targetVisible: ReadonlyArray<ThreadPullRequestLink>,
    laneVisible: ReadonlyArray<ThreadPullRequestLink>,
  ) => {
    const visibleLinks = mergeVisiblePullRequests(targetVisible, laneVisible);
    return {
      visibleLinks,
      watchOwnerThreadIdByPrKey: watchOwnerThreadIdByPrKeyFor(
        targetThreadId,
        targetVisible,
        visibleLinks,
      ),
    };
  };

  const mergedVisiblePullRequestsForShell = (
    targetThreadId: ThreadId,
    shell: OrchestrationV2ThreadShell | null,
    laneShell: OrchestrationV2ThreadShell | undefined,
  ) =>
    mergeVisiblePullRequestsWithOwners(
      targetThreadId,
      shell === null ? [] : visibleThreadPullRequests(threadPullRequestsOf(shell)),
      laneShell === undefined ? [] : visibleThreadPullRequests(threadPullRequestsOf(laneShell)),
    );

  const pruneWatchedThreadIds = Effect.fn("BotWatchReactor.pruneWatchedThreadIds")(function* (
    threadIds: ReadonlyArray<ThreadId>,
  ) {
    if (threadIds.length === 0) return;
    yield* watchedPruneMutex.withPermit(
      Effect.gen(function* () {
        const pruneSet = new Set(threadIds);
        const applyPrune = (current: { readonly botWatchedThreadIds: ReadonlyArray<ThreadId> }) => {
          const next = current.botWatchedThreadIds.filter((id) => !pruneSet.has(id));
          return next.length === current.botWatchedThreadIds.length
            ? null
            : { botWatchedThreadIds: [...next] };
        };
        const updateBotSupervisionLists = readOptionalServiceMember(
          () => serverSettings.updateBotSupervisionLists,
        );
        if (
          updateBotSupervisionLists !== null &&
          typeof updateBotSupervisionLists === "function" &&
          !Effect.isEffect(updateBotSupervisionLists)
        ) {
          yield* updateBotSupervisionLists(applyPrune).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("Bot watched thread prune update failed", {
                    threadIds,
                    cause,
                  }),
            ),
          );
          return;
        }
        const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
        if (settings === null) return;
        const patch = applyPrune({ botWatchedThreadIds: settings.botWatchedThreadIds });
        if (patch === null) return;
        yield* serverSettings.updateSettings(patch).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot watched thread prune update failed", {
                  threadIds,
                  cause,
                }),
          ),
        );
      }),
    );
  });

  const maybePruneWatchedThread = Effect.fnUntraced(function* (
    threadId: ThreadId,
    lifecycleHint?: "deleted" | "archived" | "settled",
    visibleLinksOverride?: ReadonlyArray<ThreadPullRequestLink>,
  ) {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null || !settings.botWatchedThreadIds.includes(threadId)) return;
    if (lifecycleHint === "deleted") {
      yield* pruneWatchedThreadIds([threadId]);
      yield* clearThreadPrFaultState(threadId);
      yield* cancelCompletedRunRetry(threadId);
      return;
    }
    if (visibleLinksOverride !== undefined && hasOpenLinkedPullRequest(visibleLinksOverride)) {
      return;
    }
    const preloadedRead = yield* readActiveDeliveryWorkItemsSafe();
    const delivery = yield* hasIncompleteWorkItemDelivery(threadId, preloadedRead);
    if (!delivery.ok || delivery.blocked) return;
    const laneRead = yield* readShellChecked(botLaneThreadIdFor(threadId));
    if (!laneRead.ok) return;
    const targetRead = yield* readShellChecked(threadId);
    if (!targetRead.ok) return;
    const shell = targetRead.shell;
    const mergedVisible = mergedVisiblePullRequestsForShell(
      threadId,
      shell,
      laneRead.shell ?? undefined,
    ).visibleLinks;
    if (
      !(yield* isEligibleForWatchPrune(threadId, shell, preloadedRead, {
        ...(lifecycleHint === undefined ? {} : { lifecycleHint }),
        visibleLinks: mergedVisible,
      }))
    ) {
      return;
    }
    yield* pruneWatchedThreadIds([threadId]);
  });

  const readMergedVisiblePullRequestsForThread = Effect.fnUntraced(function* (
    targetThreadId: ThreadId,
    targetShell: OrchestrationV2ThreadShell,
  ): Effect.fn.Return<MergedVisiblePullRequestRead, never, never> {
    const targetVisible = visibleThreadPullRequests(threadPullRequestsOf(targetShell));
    const laneRead = yield* readShellChecked(botLaneThreadIdFor(targetThreadId));
    if (!laneRead.ok) return { ok: false };
    return {
      ok: true,
      ...mergeVisiblePullRequestsWithOwners(
        targetThreadId,
        targetVisible,
        laneRead.shell === null
          ? []
          : visibleThreadPullRequests(threadPullRequestsOf(laneRead.shell)),
      ),
    };
  });

  const schedulePrFaultGraceTimer = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly prKey: string;
    readonly faultSignature: string;
    readonly headSha?: string | null | undefined;
    readonly observedRunId: RunId | null | undefined;
    readonly laneReadRetries?: number | undefined;
    readonly allowRetryAfterRun?: boolean | undefined;
    readonly triggerRunId?: RunId | null | undefined;
  }): Effect.fn.Return<void, never, never> {
    const key = prFaultEntryKey(input.threadId, input.prKey);
    const existingTimer = prFaultGraceTimers.get(key);
    if (existingTimer !== undefined) {
      existingTimer.faultSignature = unionFaultSignatures([
        existingTimer.faultSignature,
        input.faultSignature,
      ]);
      existingTimer.laneReadRetries = Math.max(
        existingTimer.laneReadRetries,
        input.laneReadRetries ?? 0,
      );
      if (input.allowRetryAfterRun === true) existingTimer.allowRetryAfterRun = true;
      if (input.triggerRunId !== undefined) existingTimer.triggerRunId = input.triggerRunId;
      return;
    }
    const timer: PrFaultGraceTimer = {
      threadId: input.threadId,
      fiber: null,
      faultSignature: input.faultSignature,
      headSha: input.headSha ?? null,
      laneReadRetries: input.laneReadRetries ?? 0,
      allowRetryAfterRun: input.allowRetryAfterRun,
      triggerRunId: input.triggerRunId,
    };
    prFaultGraceTimers.set(key, timer);
    let batchSignatureToken: {
      readonly threadId: ThreadId;
      readonly faultSignature: string;
    } | null = null;
    const effect = Effect.gen(function* () {
      yield* Effect.sleep(PR_FAULT_GRACE_PERIOD);
      if (prFaultGraceTimers.get(key) !== timer) return;
      prFaultGraceTimers.delete(key);
      const expectedEpoch = capturePrFaultEpoch(key);
      const signatureToken = {
        threadId: input.threadId,
        faultSignature: timer.faultSignature,
      };
      batchSignatureToken = signatureToken;
      let batchTokens = prFaultBatchSignatures.get(key);
      if (batchTokens === undefined) {
        batchTokens = new Set();
        prFaultBatchSignatures.set(key, batchTokens);
      }
      batchTokens.add(signatureToken);
      const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (settings === null || !settings.botEnabled || settings.botThreadId === null) return;
      if (prFaultDispatchEpochs.get(key) !== expectedEpoch) return;
      const shellRead = yield* readShellChecked(input.threadId);
      if (!shellRead.ok || shellRead.shell === null) return;
      if (prFaultDispatchEpochs.get(key) !== expectedEpoch) return;
      const latestShell = shellRead.shell;
      if (!isCompletedRunTargetEligible(latestShell, settings)) return;
      if (isThreadActivelyRunning(latestShell)) return;
      if (input.observedRunId !== undefined && latestShell.latestRunId !== input.observedRunId) {
        return;
      }
      const merged = yield* readMergedVisiblePullRequestsForThread(input.threadId, latestShell);
      if (prFaultDispatchEpochs.get(key) !== expectedEpoch) return;
      const latestSettings = yield* serverSettings.getSettings.pipe(
        Effect.orElseSucceed(() => null),
      );
      if (prFaultDispatchEpochs.get(key) !== expectedEpoch) return;
      if (!isCompletedRunTargetEligible(latestShell, latestSettings)) return;
      if (!merged.ok) {
        if (timer.laneReadRetries < MAX_PR_FAULT_LANE_READ_RETRIES) {
          yield* schedulePrFaultGraceTimer({
            threadId: input.threadId,
            prKey: input.prKey,
            faultSignature: timer.faultSignature,
            headSha: timer.headSha,
            observedRunId: input.observedRunId,
            laneReadRetries: timer.laneReadRetries + 1,
            allowRetryAfterRun: timer.allowRetryAfterRun,
            triggerRunId: timer.triggerRunId,
          });
        }
        return;
      }
      const visibleLinks = merged.visibleLinks;
      const matchingLink = visibleLinks.find(
        (link) => threadPullRequestKeyOf(link) === input.prKey,
      );
      if (matchingLink === undefined) return;
      if (extractOpenPullRequestFaults(matchingLink).length === 0) {
        yield* loadPrFaultState();
        if (prFaultDispatchEpochs.get(key) !== expectedEpoch) return;
        const existing = prFaultEntries.get(key);
        if (existing !== undefined) {
          const tracked = unionFaultSignatures([existing.faultSignature, timer.faultSignature]);
          const retained = tracked
            .split(",")
            .filter(
              (dimension): dimension is PullRequestFaultKind =>
                isPullRequestFaultKind(dimension) &&
                !isPullRequestFaultDimensionResolved(matchingLink, dimension),
            );
          const existingDimensions = new Set(
            existing.faultSignature.split(",").filter((dimension) => dimension.length > 0),
          );
          const needsSignatureUpdate = retained.some(
            (dimension) => !existingDimensions.has(dimension),
          );
          const linkHeadSha =
            matchingLink.watch?.headSha ?? matchingLink.endedWatch?.headSha ?? null;
          const sameOrUnknownHead =
            existing.headSha === null || linkHeadSha === null || existing.headSha === linkHeadSha;
          const openNonDraft =
            matchingLink.snapshot?.state === "open" &&
            matchingLink.snapshot.isDraft !== true &&
            !isExplicitlyUnwatchedPullRequest(matchingLink);
          const shouldRearmPendingChecks =
            !existing.blockerEscalated &&
            existing.checksRearmed !== true &&
            sameOrUnknownHead &&
            openNonDraft &&
            matchingLink.snapshot?.checksState === "pending" &&
            retained.includes("failing");
          const shouldClearRearmOnPassing =
            existing.checksRearmed === true &&
            openNonDraft &&
            matchingLink.snapshot?.checksState === "passing";
          if (needsSignatureUpdate || shouldRearmPendingChecks || shouldClearRearmOnPassing) {
            if (prFaultDispatchEpochs.get(key) !== expectedEpoch) return;
            const faultSignature = needsSignatureUpdate
              ? retained.toSorted().join(",")
              : existing.faultSignature;
            const { checksRearmed: _existingRearmed, ...entryBase } = existing;
            const nextChecksRearmed = shouldRearmPendingChecks
              ? true
              : shouldClearRearmOnPassing
                ? undefined
                : existing.checksRearmed;
            yield* savePrFaultEntry({
              ...entryBase,
              faultSignature,
              fingerprint: `${existing.prUrl}\0${existing.headSha ?? "no-head"}\0${faultSignature}`,
              ...(nextChecksRearmed === true ? { checksRearmed: true } : {}),
            });
          }
        }
        return;
      }
      if (prFaultDispatchEpochs.get(key) !== expectedEpoch) return;
      const allowRetryAfterRun =
        timer.allowRetryAfterRun === true &&
        (timer.triggerRunId === undefined || timer.triggerRunId === latestShell.latestRunId);
      yield* handlePullRequestFaults({
        thread: latestShell,
        links: [matchingLink],
        settings: latestSettings,
        scope: serviceScope,
        allowRetryAfterRun,
        ...(allowRetryAfterRun
          ? { triggerRunId: timer.triggerRunId ?? latestShell.latestRunId }
          : {}),
        inheritedFaultSignatureByPrKey: new Map([[input.prKey, timer.faultSignature]]),
        laneReadRetries: timer.laneReadRetries,
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Bot PR fault grace timer failed", {
              threadId: input.threadId,
              prKey: input.prKey,
              cause,
            }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (batchSignatureToken !== null) {
            const batchTokens = prFaultBatchSignatures.get(key);
            if (batchTokens !== undefined) {
              batchTokens.delete(batchSignatureToken);
              if (batchTokens.size === 0) prFaultBatchSignatures.delete(key);
            }
          }
          if (prFaultGraceTimers.get(key) === timer) {
            prFaultGraceTimers.delete(key);
          }
        }),
      ),
    );
    timer.fiber = yield* effect.pipe(Effect.forkIn(serviceScope));
  });

  const wakeLaneForDeliveryExceptionOnce = Effect.fnUntraced(function* (input: {
    readonly thread: OrchestrationV2ThreadShell;
    readonly item: WorkItem;
    readonly attention: BotDeliveryAttention;
    readonly scope: Scope.Scope;
  }) {
    if (Option.isNone(laneService)) return;
    yield* loadPrFaultState();
    const dedupeKey = `${String(input.thread.id)}\0${String(input.item.id)}:${input.item.version}`;
    if (deliveryExceptionWakeKeys.has(dedupeKey) || deliveryExceptionPendingKeys.has(dedupeKey)) {
      return;
    }
    deliveryExceptionPendingKeys.add(dedupeKey);
    const event = yield* makeSyntheticObservationEvent(input.thread, [], input.attention.summary);
    yield* scheduleLaneWake(
      {
        event,
        thread: input.thread,
        custom: {
          summary: `Delivery exception for "${input.item.title}"`,
          text: `${input.attention.summary} Inspect work item ${String(input.item.id)} ("${input.item.title}") and its delivery state, then drive resolution or report a blocker with \`t3_bot_lane_escalate\`.`,
          outcome: "failed",
        },
        requiresAutoRemediate: true,
        deliveryExceptionCheck: {
          workItemId: input.item.id,
          version: input.item.version,
          threadId: input.thread.id,
        },
        onDelivered: () =>
          persistDeliveryExceptionWake(dedupeKey).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                deliveryExceptionPendingKeys.delete(dedupeKey);
              }),
            ),
          ),
        onDropped: () => {
          deliveryExceptionPendingKeys.delete(dedupeKey);
        },
      },
      input.scope,
    );
  });

  const handlePullRequestFaultsBody = Effect.fnUntraced(function* (
    input: {
      readonly thread: OrchestrationV2ThreadShell;
      readonly links: ReadonlyArray<ThreadPullRequestLink>;
      readonly settings: ServerSettingsType | null;
      readonly scope: Scope.Scope;
      readonly allowRetryAfterRun: boolean;
      readonly triggerRunId?: RunId | null | undefined;
      readonly inheritedFaultSignatureByPrKey?: ReadonlyMap<string, string> | undefined;
      readonly laneReadRetries?: number | undefined;
    },
    initialEpochByPrKey: ReadonlyMap<string, number>,
  ) {
    const { thread, links, settings: currentSettings, scope } = input;
    if (
      currentSettings === null ||
      !currentSettings.botEnabled ||
      currentSettings.botThreadId === null
    ) {
      return;
    }
    yield* loadPrFaultState();
    yield* clearHealthyPullRequestFaults(thread.id, links);
    const faulty = links
      .map((link) => {
        const currentFaults = extractOpenPullRequestFaults(link);
        const prKey = threadPullRequestKeyOf(link);
        const existingEntry = prFaultEntries.get(prFaultEntryKey(thread.id, prKey));
        const historicalSignature = unionFaultSignatures([
          existingEntry?.faultSignature,
          input.inheritedFaultSignatureByPrKey?.get(prKey),
        ]);
        return {
          link,
          currentChecksFailing: currentFaults.includes("failing"),
          faults: mergeUnresolvedFaultDimensions(link, historicalSignature, currentFaults),
        };
      })
      .filter((entry) => entry.faults.length > 0);
    if (faulty.length === 0) return;

    if (Option.isSome(watchdog)) {
      const muted = yield* watchdog.value
        .isMuted(thread.id)
        .pipe(Effect.orElseSucceed(() => false));
      if (muted) return;
    }
    const threadCircuitOpen = Option.isSome(watchdog)
      ? yield* watchdog.value.isCircuitOpen(thread.id).pipe(Effect.orElseSucceed(() => false))
      : false;
    const laneCircuitOpen = Option.isSome(watchdog)
      ? yield* watchdog.value
          .isCircuitOpen(botLaneThreadIdFor(thread.id))
          .pipe(Effect.orElseSucceed(() => false))
      : false;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const triggerRun = input.triggerRunId ?? thread.latestRunId ?? null;
    const currentRunId = triggerRun === null ? null : String(triggerRun);
    const autoRemediate = currentSettings.botAutoRemediate && !threadCircuitOpen;

    for (const { link, faults, currentChecksFailing } of faulty) {
      const fingerprintInfo = pullRequestFaultFingerprint(link, faults);
      const prKey = fingerprintInfo.prKey;
      const entryKey = prFaultEntryKey(thread.id, prKey);
      const expectedEpoch = initialEpochByPrKey.get(prKey);
      if (expectedEpoch === undefined || prFaultDispatchEpochs.get(entryKey) !== expectedEpoch) {
        continue;
      }
      const existing = prFaultEntries.get(entryKey);
      const action = evaluatePrFaultAction({
        existing,
        current: {
          headSha: fingerprintInfo.headSha,
          faultSignature: fingerprintInfo.faultSignature,
          currentChecksFailing,
        },
        currentRunId,
        nowMs,
        autoRemediate,
        allowRetryAfterRun: input.allowRetryAfterRun,
      });
      if (action === "skip") {
        // Preserve newly merged unresolved dimensions (e.g. a blocker gained a conflicting fault)
        // without waking, so recovery of the original dimension cannot erase them.
        if (existing !== undefined && existing.faultSignature !== fingerprintInfo.faultSignature) {
          yield* savePrFaultEntry({
            ...existing,
            faultSignature: fingerprintInfo.faultSignature,
            fingerprint: `${existing.prUrl}\0${existing.headSha ?? "no-head"}\0${fingerprintInfo.faultSignature}`,
          });
        }
        continue;
      }
      if (action === "adopt_head_only") {
        if (existing !== undefined) {
          yield* savePrFaultEntry({
            ...existing,
            headSha: fingerprintInfo.headSha,
            faultSignature: fingerprintInfo.faultSignature,
            fingerprint: `${existing.prUrl}\0${fingerprintInfo.headSha ?? "no-head"}\0${fingerprintInfo.faultSignature}`,
          });
        }
        continue;
      }

      const prLabelText = `${link.repository}#${link.number}`;
      const faultsText = describePullRequestFaults(faults);
      const baseEntry = {
        threadId: thread.id,
        prKey,
        prUrl: link.url,
        headSha: fingerprintInfo.headSha,
        faultSignature: fingerprintInfo.faultSignature,
        fingerprint: fingerprintInfo.fingerprint,
      } as const;
      const attentionDedupeKey = `${String(thread.id)}\0pr_fault_attention\0${prKey}\0${fingerprintInfo.faultSignature}`;
      const resolveSupersededPullRequestFaultCards = Effect.fnUntraced(function* (
        dedupeKeyPrefixes: ReadonlyArray<string>,
        excludeDedupeKeys: ReadonlyArray<string>,
      ) {
        if (Option.isNone(laneService)) return;
        yield* laneService.value
          .resolveInboxItems({
            targetThreadId: thread.id,
            kinds: ["lane_attention"],
            dedupeKeyPrefixes,
            excludeDedupeKeys,
          })
          .pipe(Effect.ignore);
      });
      const currentRawFaultSignature = extractOpenPullRequestFaults(link).join(",");
      let pendingDispatchToken: object | null = null;
      const reservePendingDispatch = (recordingAttentionCard = false): boolean => {
        const pending = prFaultPendingDispatches.get(entryKey);
        if (pending?.epoch === expectedEpoch) return false;
        const dispatchToken = {};
        pendingDispatchToken = dispatchToken;
        prFaultPendingDispatches.set(entryKey, {
          threadId: thread.id,
          epoch: expectedEpoch,
          faultSignature: fingerprintInfo.faultSignature,
          rawFaultSignature: currentRawFaultSignature,
          recordingAttentionCard,
          token: dispatchToken,
        });
        return true;
      };
      const releasePendingDispatch = () => {
        if (
          pendingDispatchToken !== null &&
          prFaultPendingDispatches.get(entryKey)?.token === pendingDispatchToken
        ) {
          prFaultPendingDispatches.delete(entryKey);
        }
      };
      const validateBeforeDispatch = (
        latestShell: OrchestrationV2ThreadShell | null,
        latestVisibleLinks: ReadonlyArray<ThreadPullRequestLink> | null,
      ): boolean => {
        if (prFaultDispatchEpochs.get(entryKey) !== expectedEpoch) return false;
        if (latestVisibleLinks === null) return false;
        if (latestShell === null || isThreadActivelyRunning(latestShell)) return false;
        const matchingLink = latestVisibleLinks.find(
          (candidate) => threadPullRequestKeyOf(candidate) === prKey,
        );
        if (matchingLink === undefined) return false;
        const latestRawFaultSignature = extractOpenPullRequestFaults(matchingLink).join(",");
        return (
          latestRawFaultSignature.length > 0 && latestRawFaultSignature === currentRawFaultSignature
        );
      };
      const rescheduleLaneReadRetry = Effect.fnUntraced(function* () {
        const laneReadRetries = input.laneReadRetries ?? 0;
        const context = {
          expectedEpoch,
          laneReadRetries,
          faultSignature: fingerprintInfo.faultSignature,
          headSha: fingerprintInfo.headSha,
        };
        if (prFaultDispatchEpochs.get(entryKey) !== context.expectedEpoch) return;
        if (context.laneReadRetries >= MAX_PR_FAULT_LANE_READ_RETRIES) return;
        yield* schedulePrFaultGraceTimer({
          threadId: thread.id,
          prKey,
          faultSignature: context.faultSignature,
          headSha: context.headSha,
          observedRunId: thread.latestRunId,
          laneReadRetries: context.laneReadRetries + 1,
          allowRetryAfterRun: input.allowRetryAfterRun,
          triggerRunId: input.triggerRunId,
        });
      });
      const recordAttentionCard = Effect.fnUntraced(function* () {
        if (Option.isNone(laneService)) return true;
        const service = laneService.value;
        const escalationInput = {
          kind: "lane_attention" as const,
          targetThreadId: thread.id,
          targetTitle: thread.title,
          summary: `Pull request ${prLabelText} needs attention on "${thread.title}": ${faultsText}`,
          detail: prLabelText,
          dedupeKey: attentionDedupeKey,
          laneAttention: {
            reason: "pr_attention" as const,
            prRef: TrimmedNonEmptyString.make(prLabelText),
            prUrl: TrimmedNonEmptyString.make(link.url),
            prNumber: link.number,
            prFaults: [...faults],
          },
        };
        const recordEscalationDurable = readOptionalServiceMember(
          () => service.recordEscalationDurable,
        );
        return yield* (
          recordEscalationDurable !== null
            ? recordEscalationDurable(escalationInput)
            : service.recordEscalation(escalationInput).pipe(Effect.as(true))
        ).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot PR attention card failed", {
                  threadId: thread.id,
                  prKey,
                  cause,
                }).pipe(Effect.as(false)),
          ),
        );
      });
      const saveAttentionCardEntry = Effect.fnUntraced(function* () {
        if (prFaultDispatchEpochs.get(entryKey) !== expectedEpoch) return false;
        yield* cancelCoveredPrFaultGraceTimer({
          threadId: thread.id,
          prKey,
          coveredFaultSignature: fingerprintInfo.faultSignature,
          coveredHeadSha: fingerprintInfo.headSha,
        });
        if (prFaultDispatchEpochs.get(entryKey) !== expectedEpoch) return false;
        yield* savePrFaultEntry({
          ...baseEntry,
          lastRunId: currentRunId ?? existing?.lastRunId ?? null,
          lastAction: "attention_card",
          escalatedCount: existing?.escalatedCount ?? 0,
          lastEscalatedAtMs: existing?.lastEscalatedAtMs ?? nowMs,
          blockerEscalated: existing?.blockerEscalated ?? false,
        });
        return true;
      });
      const discardStaleAttentionCard = Effect.fnUntraced(function* () {
        if (Option.isNone(laneService)) return;
        const latestEntry = prFaultEntries.get(entryKey);
        if (
          latestEntry !== undefined &&
          latestEntry.faultSignature === fingerprintInfo.faultSignature &&
          latestEntry.lastAction === "attention_card"
        ) {
          // A newer epoch recorded the same attention card; keep it.
          return;
        }
        const activePending = prFaultPendingDispatches.get(entryKey);
        if (
          activePending !== undefined &&
          activePending.epoch !== expectedEpoch &&
          activePending.recordingAttentionCard &&
          activePending.faultSignature === fingerprintInfo.faultSignature
        ) {
          // A newer epoch is still recording the same attention card; keep it.
          return;
        }
        yield* laneService.value
          .resolveInboxItems({
            targetThreadId: thread.id,
            kinds: ["lane_attention"],
            dedupeKey: attentionDedupeKey,
          })
          .pipe(Effect.ignore);
      });
      const onAutoRemediateDisabled = Effect.fnUntraced(function* () {
        yield* Effect.gen(function* () {
          const pending = prFaultPendingDispatches.get(entryKey);
          if (pending !== undefined && pending.token === pendingDispatchToken) {
            prFaultPendingDispatches.set(entryKey, { ...pending, recordingAttentionCard: true });
          }
          const recorded = yield* recordAttentionCard();
          if (prFaultDispatchEpochs.get(entryKey) !== expectedEpoch) {
            yield* discardStaleAttentionCard();
            return;
          }
          if (!recorded) return;
          if (!(yield* saveAttentionCardEntry())) {
            yield* discardStaleAttentionCard();
            return;
          }
          if (prFaultDispatchEpochs.get(entryKey) === expectedEpoch) {
            yield* resolveSupersededPullRequestFaultCards(
              [`${String(thread.id)}\0pr_fault_attention\0${prKey}\0`],
              [attentionDedupeKey],
            );
          }
        }).pipe(Effect.ensuring(Effect.sync(releasePendingDispatch)));
      });
      const pendingHooksFor = (
        entry: PersistedPrFaultEntry,
        requiresAutoRemediate = false,
      ): PendingDeliveryHooks & {
        readonly requiresAutoRemediate?: boolean | undefined;
        readonly onAutoRemediateDisabled?: (() => Effect.Effect<void>) | undefined;
        readonly prFaultEpoch: {
          readonly entryKey: string;
          readonly expectedEpoch: number;
        };
        readonly validateBeforeDispatch: (
          latestShell: OrchestrationV2ThreadShell | null,
          latestVisibleLinks: ReadonlyArray<ThreadPullRequestLink> | null,
        ) => boolean;
      } => ({
        onDelivered: () =>
          deliverPrFaultEntry({ entry, entryKey, expectedEpoch }).pipe(
            Effect.ensuring(Effect.sync(releasePendingDispatch)),
          ),
        onDropped: () => {
          releasePendingDispatch();
        },
        onLaneReadUnavailable: rescheduleLaneReadRetry,
        prFaultEpoch: { entryKey, expectedEpoch },
        validateBeforeDispatch,
        ...(requiresAutoRemediate ? { requiresAutoRemediate: true, onAutoRemediateDisabled } : {}),
      });

      if (action === "record_attention_card") {
        if (!reservePendingDispatch(true)) continue;
        yield* Effect.gen(function* () {
          const recorded = yield* recordAttentionCard();
          if (prFaultDispatchEpochs.get(entryKey) !== expectedEpoch) {
            yield* discardStaleAttentionCard();
            return;
          }
          if (!recorded) return;
          if (!(yield* saveAttentionCardEntry())) {
            yield* discardStaleAttentionCard();
            return;
          }
          if (prFaultDispatchEpochs.get(entryKey) === expectedEpoch) {
            yield* resolveSupersededPullRequestFaultCards(
              [`${String(thread.id)}\0pr_fault_attention\0${prKey}\0`],
              [attentionDedupeKey],
            );
          }
        }).pipe(Effect.ensuring(Effect.sync(releasePendingDispatch)));
        continue;
      }

      if (action === "wake_lane") {
        const summary = `Pull request ${prLabelText} on "${thread.title}" is unhealthy: ${faultsText}`;
        if (laneCircuitOpen) {
          if (!reservePendingDispatch(true)) continue;
          const laneWakeEntry: PersistedPrFaultEntry = {
            ...baseEntry,
            lastRunId: currentRunId,
            lastAction: "lane_wake",
            escalatedCount: (existing?.escalatedCount ?? 0) + 1,
            lastEscalatedAtMs: nowMs,
            blockerEscalated: existing?.blockerEscalated ?? false,
          };
          if (Option.isSome(laneService)) {
            yield* laneService.value
              .recordEscalation({
                kind: "lane_attention",
                targetThreadId: thread.id,
                targetTitle: thread.title,
                summary: `Auto-remediation paused for ${prLabelText} on "${thread.title}": ${faultsText}`,
                detail: prLabelText,
                dedupeKey: attentionDedupeKey,
                laneAttention: {
                  reason: "pr_remediation_paused",
                  prRef: TrimmedNonEmptyString.make(prLabelText),
                  prUrl: TrimmedNonEmptyString.make(link.url),
                  prNumber: link.number,
                  prFaults: [...faults],
                },
              })
              .pipe(Effect.ignore);
          }
          if (prFaultDispatchEpochs.get(entryKey) !== expectedEpoch) {
            releasePendingDispatch();
            yield* discardStaleAttentionCard();
            continue;
          }
          yield* resolveSupersededPullRequestFaultCards(
            [`${String(thread.id)}\0pr_fault_attention\0${prKey}\0`],
            [attentionDedupeKey],
          );
          const event = yield* makeSyntheticObservationEvent(thread, [link], summary);
          yield* queueRouterWake(
            {
              event,
              thread,
              escalation: true,
              customSummary: `Pull request fault on "${thread.title}"`,
              customText: `Supervision lane circuit is open for this thread; pull request ${prLabelText} (${link.url}) has ${faultsText}. Ask the user how to proceed.`,
              ...pendingHooksFor(laneWakeEntry, true),
            },
            scope,
          );
          continue;
        }
        if (!reservePendingDispatch()) continue;
        const laneWakeEntry: PersistedPrFaultEntry = {
          ...baseEntry,
          lastRunId: currentRunId,
          lastAction: "lane_wake",
          escalatedCount: (existing?.escalatedCount ?? 0) + 1,
          lastEscalatedAtMs: nowMs,
          blockerEscalated: existing?.blockerEscalated ?? false,
        };
        const event = yield* makeSyntheticObservationEvent(thread, [link], summary);
        if (Option.isSome(laneService)) {
          yield* scheduleLaneWake(
            {
              event,
              thread,
              custom: {
                summary,
                outcome: "failed",
                formatSummary: (targetTitle) =>
                  `Pull request ${prLabelText} on "${targetTitle}" is unhealthy: ${faultsText}`,
              },
              ...pendingHooksFor(laneWakeEntry, true),
            },
            scope,
          );
        } else {
          yield* queueRouterWake(
            { event, thread, escalation: false, ...pendingHooksFor(laneWakeEntry, true) },
            scope,
          );
        }
        continue;
      }

      const blockerSummary = `Pull request ${prLabelText} on "${thread.title}" still needs human intervention after auto-remediation: ${faultsText}`;
      if (!reservePendingDispatch()) continue;
      const blockerEntry: PersistedPrFaultEntry = {
        ...baseEntry,
        lastRunId: currentRunId,
        lastAction: "blocker",
        escalatedCount: existing?.escalatedCount ?? PR_FAULT_MAX_ESCALATIONS,
        lastEscalatedAtMs: nowMs,
        blockerEscalated: true,
      };
      const blockerDedupeKey = `${String(thread.id)}\0pr_fault_blocker\0${prKey}\0${fingerprintInfo.faultSignature}`;
      if (Option.isSome(laneService)) {
        yield* laneService.value
          .recordEscalation({
            kind: "lane_attention",
            targetThreadId: thread.id,
            targetTitle: thread.title,
            summary: blockerSummary,
            detail: prLabelText,
            dedupeKey: blockerDedupeKey,
            laneAttention: {
              reason: "pr_blocker",
              prRef: TrimmedNonEmptyString.make(prLabelText),
              prUrl: TrimmedNonEmptyString.make(link.url),
              prNumber: link.number,
              prFaults: [...faults],
            },
          })
          .pipe(Effect.ignore);
        if (prFaultDispatchEpochs.get(entryKey) !== expectedEpoch) {
          releasePendingDispatch();
          const latestEntry = prFaultEntries.get(entryKey);
          const activePending = prFaultPendingDispatches.get(entryKey);
          const newerSameSignatureBlocker =
            (latestEntry !== undefined &&
              latestEntry.faultSignature === fingerprintInfo.faultSignature &&
              latestEntry.lastAction === "blocker") ||
            (activePending !== undefined &&
              activePending.epoch !== expectedEpoch &&
              activePending.faultSignature === fingerprintInfo.faultSignature);
          if (!newerSameSignatureBlocker) {
            yield* laneService.value
              .resolveInboxItems({
                targetThreadId: thread.id,
                kinds: ["lane_attention"],
                dedupeKey: blockerDedupeKey,
              })
              .pipe(Effect.ignore);
          }
          continue;
        }
        yield* resolveSupersededPullRequestFaultCards(
          [
            `${String(thread.id)}\0pr_fault_attention\0${prKey}\0`,
            `${String(thread.id)}\0pr_fault_blocker\0${prKey}\0`,
          ],
          [blockerDedupeKey],
        );
      }
      const blockerEvent = yield* makeSyntheticObservationEvent(thread, [link], blockerSummary);
      yield* queueRouterWake(
        {
          event: blockerEvent,
          thread,
          escalation: true,
          customSummary: `Pull request blocker on "${thread.title}"`,
          customText: `Pull request ${prLabelText} (${link.url}) on "${thread.title}" is still unhealthy after auto-remediation retries (${faultsText}). Stop automatic retries, summarize the blocker, and ask the user for direction.`,
          ...pendingHooksFor(blockerEntry),
        },
        scope,
      );
    }
  });

  const handlePullRequestFaults = Effect.fnUntraced(function* (input: {
    readonly thread: OrchestrationV2ThreadShell;
    readonly links: ReadonlyArray<ThreadPullRequestLink>;
    readonly settings: ServerSettingsType | null;
    readonly scope: Scope.Scope;
    readonly allowRetryAfterRun: boolean;
    readonly triggerRunId?: RunId | null | undefined;
    readonly inheritedFaultSignatureByPrKey?: ReadonlyMap<string, string> | undefined;
    readonly laneReadRetries?: number | undefined;
  }) {
    const { thread, links, settings: currentSettings } = input;
    if (
      currentSettings === null ||
      !currentSettings.botEnabled ||
      currentSettings.botThreadId === null
    ) {
      return;
    }
    // Capture epochs and register in-flight batch signatures synchronously before the first
    // yield, so a recovery/unlink during an earlier PR's async work invalidates later PRs.
    const initialEpochByPrKey = new Map<string, number>();
    const batchSignatureTokens: Array<{
      readonly entryKey: string;
      readonly token: { readonly threadId: ThreadId; readonly faultSignature: string };
    }> = [];
    for (const link of links) {
      const currentFaults = extractOpenPullRequestFaults(link);
      if (currentFaults.length === 0) continue;
      const currentRawSignature = currentFaults.join(",");
      const prKey = threadPullRequestKeyOf(link);
      const entryKey = prFaultEntryKey(thread.id, prKey);
      const currentSignature = pullRequestFaultFingerprint(link, currentFaults).faultSignature;
      const existingTokens = prFaultBatchSignatures.get(entryKey);
      const pendingDispatch = prFaultPendingDispatches.get(entryKey);
      if (
        (existingTokens !== undefined &&
          [...existingTokens].some((token) => token.faultSignature !== currentSignature)) ||
        (pendingDispatch !== undefined && pendingDispatch.rawFaultSignature !== currentRawSignature)
      ) {
        bumpPrFaultEpoch(thread.id, prKey);
      }
      if (!initialEpochByPrKey.has(prKey)) {
        initialEpochByPrKey.set(prKey, capturePrFaultEpoch(entryKey));
      }
      const token = {
        threadId: thread.id,
        faultSignature: currentSignature,
      };
      batchSignatureTokens.push({ entryKey, token });
      let tokens = prFaultBatchSignatures.get(entryKey);
      if (tokens === undefined) {
        tokens = new Set();
        prFaultBatchSignatures.set(entryKey, tokens);
      }
      tokens.add(token);
    }
    return yield* handlePullRequestFaultsBody(input, initialEpochByPrKey).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          for (const { entryKey, token } of batchSignatureTokens) {
            const tokens = prFaultBatchSignatures.get(entryKey);
            if (tokens === undefined) continue;
            tokens.delete(token);
            if (tokens.size === 0) prFaultBatchSignatures.delete(entryKey);
          }
        }),
      ),
    );
  });

  const hasActiveLane = Effect.fnUntraced(function* (targetThreadId: ThreadId) {
    const laneShell = yield* projections
      .getThreadShell(botLaneThreadIdFor(targetThreadId))
      .pipe(Effect.orElseSucceed(() => null));
    return (
      laneShell !== null &&
      laneShell.deletedAt === null &&
      laneShell.archivedAt === null &&
      !isSettledThreadShell(laneShell)
    );
  });

  const isPathInsideDirectory = (candidate: string, directory: string): boolean => {
    if (Option.isNone(path)) return false;
    const rel = path.value.relative(path.value.resolve(directory), path.value.resolve(candidate));
    return rel === "" || (!rel.startsWith("..") && !path.value.isAbsolute(rel));
  };

  const resolveTargetCheckouts = Effect.fnUntraced(function* (
    target: OrchestrationV2ThreadShell,
  ): Effect.fn.Return<
    ReadonlyArray<{ readonly cwd: string; readonly isIsolatedWorktree: boolean }>
  > {
    const byCwd = new Map<string, boolean>();
    const addCheckout = (cwd: string, isIsolatedWorktree: boolean) => {
      const trimmed = cwd.trim();
      if (trimmed.length === 0) return;
      byCwd.set(trimmed, (byCwd.get(trimmed) ?? false) || isIsolatedWorktree);
    };
    if (target.workspace !== undefined && target.workspace.resources.length > 0) {
      const writableResourceIds = new Set(
        target.workspace.bindings
          .filter((binding) => binding.accessIntent === "write")
          .map((binding) => binding.resourceId),
      );
      for (const resource of target.workspace.resources) {
        if (!writableResourceIds.has(resource.id)) continue;
        addCheckout(resource.checkoutRoot, resource.ownership === "managed");
      }
    } else if (target.worktreePath !== null && target.worktreePath.trim().length > 0) {
      addCheckout(target.worktreePath, true);
    } else if (
      target.projectWorkspaceRoot !== undefined &&
      target.projectWorkspaceRoot.trim().length > 0
    ) {
      addCheckout(target.projectWorkspaceRoot, false);
    } else if (Option.isSome(projectService)) {
      const projects =
        typeof projectService.value.listShells === "function"
          ? yield* projectService.value.listShells().pipe(Effect.orElseSucceed(() => []))
          : ((yield* projectService.value.snapshot.pipe(Effect.orElseSucceed(() => null)))
              ?.projects ?? []);
      const project = projects.find(
        (entry) =>
          entry.id === target.projectId && (!("deletedAt" in entry) || entry.deletedAt === null),
      );
      if (project !== undefined && project.workspaceRoot.trim().length > 0) {
        addCheckout(project.workspaceRoot, false);
      }
    }
    return [...byCwd.entries()].map(([cwd, isIsolatedWorktree]) => ({ cwd, isIsolatedWorktree }));
  });

  const inspectCompletedRunLocalDelivery = Effect.fnUntraced(function* (
    target: OrchestrationV2ThreadShell,
    visibleLinks: ReadonlyArray<ThreadPullRequestLink>,
    settings: ServerSettingsType,
    options?: { readonly hasPriorDeliveryWake?: boolean | undefined },
  ) {
    if (Option.isNone(gitVcsDriver)) return null;
    if (!settings.botGlobalSupervision || !settings.botAutoRemediate) return null;
    if (hasOpenLinkedPullRequest(visibleLinks)) return null;
    if (!isCompletedThreadShellDeliveryEligible(target)) return null;
    if (Option.isSome(managedFolders)) {
      const isScratch = yield* managedFolders.value
        .isScratchProject(target.projectId)
        .pipe(Effect.orElseSucceed(() => false));
      if (isScratch) return null;
    }

    const targets = yield* resolveTargetCheckouts(target);
    if (targets.length === 0) return null;

    const scratchRoot = Option.isSome(managedFolders)
      ? Option.getOrNull(
          yield* managedFolders.value.scratchRoot.pipe(Effect.orElseSucceed(() => Option.none())),
        )
      : null;
    const botWorkspaceDir =
      Option.isSome(serverConfig) && Option.isSome(path)
        ? resolveBotWorkspaceDir({
            path: path.value,
            scratchRoot,
            baseDir: serverConfig.value.baseDir,
          })
        : null;
    const candidateTargets = targets.filter(
      ({ cwd }) =>
        (scratchRoot === null || !isPathInsideDirectory(cwd, scratchRoot)) &&
        (botWorkspaceDir === null || !isPathInsideDirectory(cwd, botWorkspaceDir)),
    );
    if (candidateTargets.length === 0) return null;

    const checkouts: Array<LocalDeliveryCheckoutStatus> = [];
    for (const { cwd, isIsolatedWorktree } of candidateTargets) {
      const details = yield* gitVcsDriver.value
        .statusDetailsLocal(cwd, { includeNumstat: true, includeBranchChanges: false })
        .pipe(Effect.orElseSucceed(() => null));
      if (details === null || !details.isRepo) continue;
      checkouts.push({
        cwd,
        isIsolatedWorktree,
        isRepo: details.isRepo,
        hasOriginRemote: details.hasOriginRemote,
        isDefaultBranch: details.isDefaultBranch,
        branch: details.branch,
        headSha: details.headSha,
        hasWorkingTreeChanges: details.hasWorkingTreeChanges,
        workingTreeFiles: details.workingTree.files,
        hasUpstream: details.hasUpstream,
        aheadCount: details.aheadCount,
        aheadOfDefaultCount: details.aheadOfDefaultCount,
      });
    }
    return evaluateLocalGitDeliveryState({
      checkouts,
      hasAnyLinkedPr: visibleLinks.length > 0,
      hasPriorDeliveryWake: options?.hasPriorDeliveryWake,
    });
  });

  const handleOpenPullRequestSync = Effect.fnUntraced(function* (input: {
    readonly targetThreadId: ThreadId;
    readonly targetShell: OrchestrationV2ThreadShell;
    readonly visibleLinks: ReadonlyArray<ThreadPullRequestLink>;
    readonly settings: ServerSettingsType;
    readonly scope: Scope.Scope;
    readonly watchOwnerThreadIdByPrKey?: ReadonlyMap<string, ThreadId> | undefined;
  }) {
    if (!isCompletedRunTargetEligible(input.targetShell, input.settings)) return;
    const openLinks = visibleThreadPullRequests(input.visibleLinks).filter(
      (link) =>
        link.source !== "stack-dismissed" &&
        link.snapshot !== null &&
        link.snapshot.state === "open" &&
        !isExplicitlyUnwatchedPullRequest(link),
    );
    if (openLinks.length === 0) return;
    const healthyOpen: Array<ThreadPullRequestLink> = [];
    const immediateFaulty: Array<ThreadPullRequestLink> = [];
    const otherOpen: Array<ThreadPullRequestLink> = [];
    const running = isThreadActivelyRunning(input.targetShell);
    for (const link of openLinks) {
      const faults = extractOpenPullRequestFaults(link);
      if (faults.length === 0) {
        healthyOpen.push(link);
        continue;
      }
      if (running) {
        otherOpen.push(link);
        continue;
      }
      const hadWatch = link.watch !== undefined;
      if (hadWatch) {
        otherOpen.push(link);
        const fingerprint = pullRequestFaultFingerprint(link, faults);
        yield* schedulePrFaultGraceTimer({
          threadId: input.targetThreadId,
          prKey: threadPullRequestKeyOf(link),
          faultSignature: fingerprint.faultSignature,
          headSha: fingerprint.headSha,
          observedRunId: input.targetShell.latestRunId,
        });
        continue;
      }
      immediateFaulty.push(link);
    }
    if (!running) {
      for (const link of openLinks) {
        if (isAutoWatchableOpenPullRequest(link)) {
          const prKey = threadPullRequestKeyOf(link);
          yield* schedulePullRequestWatch(
            input.targetShell,
            link,
            input.scope,
            input.watchOwnerThreadIdByPrKey?.get(prKey) ?? input.targetThreadId,
          );
        }
      }
    }
    if (otherOpen.length > 0) {
      yield* clearHealthyPullRequestFaults(input.targetThreadId, otherOpen);
    }
    if (immediateFaulty.length > 0) {
      yield* handlePullRequestFaults({
        thread: input.targetShell,
        links: [...healthyOpen, ...immediateFaulty],
        settings: input.settings,
        scope: input.scope,
        allowRetryAfterRun: false,
      });
    } else if (healthyOpen.length > 0) {
      yield* clearHealthyPullRequestFaults(input.targetThreadId, healthyOpen);
    }
  });

  const inspectActiveProposedPlanDecision = Effect.fnUntraced(function* (
    target: OrchestrationV2ThreadShell,
    runId: RunId,
  ) {
    if (
      Option.isNone(laneService) ||
      target.hasActionableProposedPlan !== true ||
      !isCompletedThreadDecisionEligible(target)
    ) {
      return "none" as const;
    }
    if (typeof projections.getThreadRecords !== "function") return "none" as const;
    const records = yield* projections
      .getThreadRecords(target.id, ["plans"])
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
        ),
      );
    if (records === null) return "none" as const;
    const activePlan = records.plans.findLast(
      (plan) => plan.kind === "proposed_plan" && plan.status === "active",
    );
    if (activePlan === undefined || activePlan.kind !== "proposed_plan") {
      return "none" as const;
    }
    const dismissed = yield* isDecisionSourceDismissedSafe({
      targetThreadId: target.id,
      planId: activePlan.id,
      runId,
    });
    if (dismissed) return "dismissed" as const;
    const summary = extractProposedPlanSummary(activePlan.markdown);
    yield* recordMilestoneEscalationDurable(laneService.value, {
      kind: "decision_needed",
      targetThreadId: target.id,
      targetTitle: target.title,
      summary,
      detail: null,
      dedupeKey: botDecisionPlanDedupeKey(target.id, activePlan.id),
      decision: {
        source: "proposed_plan",
        planId: activePlan.id,
        sourceRunId: runId,
      },
    });
    return "recorded" as const;
  });

  const scheduleSemanticDecisionInspection = Effect.fnUntraced(function* (input: {
    readonly event: CompletedRunSettledMilestoneEvent;
    readonly thread: OrchestrationV2ThreadShell;
    readonly scope: Scope.Scope;
    readonly hasLocalChanges?: boolean | undefined;
  }) {
    if (
      Option.isNone(laneService) ||
      Option.isNone(semanticInspector) ||
      !isCompletedThreadDecisionEligible(input.thread)
    ) {
      return false;
    }
    const runKey = `${String(input.thread.id)}\0${String(input.event.runId)}`;
    if (inspectedDecisionRunKeys.has(runKey)) return false;
    const alreadyDismissed = yield* isDecisionSourceDismissedSafe({
      targetThreadId: input.thread.id,
      runId: input.event.runId,
    });
    if (alreadyDismissed) return false;

    yield* cancelDecisionInspection(input.thread.id);
    const epoch = nextDecisionInspectionEpoch++;
    const token = {};
    decisionInspectionEpochs.set(input.thread.id, { epoch, runId: input.event.runId });

    const isDecisionEpochActive = () =>
      decisionInspectionEpochs.get(input.thread.id)?.epoch === epoch;

    const readFreshTargetForDecision = Effect.fnUntraced(function* () {
      if (!isDecisionEpochActive()) return null;
      const [latestSettings, shellRead] = yield* Effect.all([
        serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null)),
        readShellChecked(input.thread.id),
      ]);
      if (!isDecisionEpochActive()) return null;
      if (latestSettings === null || !shellRead.ok || shellRead.shell === null) return null;
      const shell = shellRead.shell;
      if (!isCompletedRunTargetEligible(shell, latestSettings)) return null;
      if (isCompletedRunWakeStale(shell, latestSettings, input.event.runId)) return null;
      if (!isCompletedThreadDecisionEligible(shell)) return null;
      if (shell.activeRunId !== null) return null;
      if (shell.latestRunId !== null && shell.latestRunId !== input.event.runId) return null;
      return { shell, settings: latestSettings };
    });

    const recordFallbackMilestone = Effect.fnUntraced(function* (
      shell: OrchestrationV2ThreadShell,
    ) {
      const laneRead = yield* readShellChecked(botLaneThreadIdFor(shell.id));
      if (!isDecisionEpochActive() || !laneRead.ok) return;
      const latestVisible = mergeVisiblePullRequestsWithOwners(
        shell.id,
        visibleThreadPullRequests(threadPullRequestsOf(shell)),
        laneRead.shell === null
          ? []
          : visibleThreadPullRequests(threadPullRequestsOf(laneRead.shell)),
      ).visibleLinks;
      if (hasUnresolvedPullRequestFollowUpLinks(latestVisible, Option.isSome(pullRequestWatches))) {
        return;
      }
      if (yield* isLocalDeliveryDeferredSafe(shell.id)) return;
      yield* laneService.value
        .resolveInboxItems({
          targetThreadId: shell.id,
          kinds: ["lane_attention"],
          dedupeKeyPrefixes: [
            `${String(shell.id)}\0failed_run\0`,
            `${String(shell.id)}\0pr_attention\0`,
          ],
        })
        .pipe(Effect.ignore);
      if ((yield* readFreshTargetForDecision()) === null) return;
      yield* recordMilestoneEscalationDurable(laneService.value, {
        kind: "milestone_ready",
        targetThreadId: shell.id,
        targetTitle: shell.title,
        summary: `Run completed on "${shell.title}"`,
        detail: String(input.event.runId),
        dedupeKey: runSettledMilestoneDedupeKey(shell.id),
      });
      const notifyBotLaunchedMilestone = readOptionalServiceMember(
        () => laneService.value.notifyBotLaunchedMilestone,
      );
      if (notifyBotLaunchedMilestone !== null) {
        if ((yield* readFreshTargetForDecision()) === null) return;
        yield* notifyBotLaunchedMilestone({
          targetThreadId: shell.id,
          runId: input.event.runId,
          summary: `Run completed on "${shell.title}"`,
        }).pipe(Effect.ignore);
      }
    });

    const fiber = yield* Effect.gen(function* () {
      const freshBeforeRead = yield* readFreshTargetForDecision();
      if (freshBeforeRead === null) return;
      if (
        yield* isDecisionSourceDismissedSafe({
          targetThreadId: input.thread.id,
          runId: input.event.runId,
        })
      ) {
        yield* recordFallbackMilestone(freshBeforeRead.shell);
        return;
      }
      if (typeof projections.getThreadRecords !== "function") {
        yield* recordFallbackMilestone(freshBeforeRead.shell);
        return;
      }
      const records = yield* projections
        .getThreadRecords(input.thread.id, ["messages", "turnItems"], { recentMessageLimit: 12 })
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
          ),
        );
      if (!isDecisionEpochActive()) return;
      if (records === null) {
        yield* recordFallbackMilestone(freshBeforeRead.shell);
        return;
      }
      const visibleAssistantMessages = records.messages
        .filter(
          (message) =>
            message.role === "assistant" &&
            !message.streaming &&
            message.notification === undefined &&
            message.workflowScript !== true &&
            message.text.trim().length > 0,
        )
        .toSorted(
          (left, right) =>
            DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
        );
      const finalAssistant = visibleAssistantMessages.at(-1);
      if (finalAssistant === undefined) {
        yield* recordFallbackMilestone(freshBeforeRead.shell);
        return;
      }
      const realUserMessages = records.messages
        .filter(
          (message) =>
            message.role === "user" &&
            message.createdBy === "user" &&
            !message.streaming &&
            message.notification === undefined &&
            message.workflowScript !== true &&
            message.text.trim().length > 0,
        )
        .toSorted(
          (left, right) =>
            DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
        );
      const latestRealUser = realUserMessages.at(-1);
      if (
        latestRealUser !== undefined &&
        DateTime.toEpochMillis(latestRealUser.createdAt) >
          DateTime.toEpochMillis(finalAssistant.createdAt)
      ) {
        return;
      }
      const assistantFinal = finalAssistant.text.trim();
      const userRequest = latestRealUser?.text.trim() ?? "";
      const hasRenderedArtifact = records.turnItems.some(
        (item) =>
          (item.runId === input.event.runId || item.runId === null) && isHtmlRenderTurnItem(item),
      );

      const inspectionResult = yield* decisionInspectionSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const freshBeforeModel = yield* readFreshTargetForDecision();
          if (freshBeforeModel === null) return null;
          if (inspectedDecisionRunKeys.has(runKey)) return null;
          rememberInspectedDecisionRunKey(runKey);
          return yield* semanticInspector.value.inspectDecisionHandoff({
            threadId: input.thread.id,
            runId: input.event.runId,
            title: freshBeforeModel.shell.title,
            userRequest,
            assistantFinal,
            interactionMode: freshBeforeModel.shell.interactionMode,
            hasRenderedArtifact,
            ...(input.hasLocalChanges === undefined
              ? {}
              : { hasLocalChanges: input.hasLocalChanges }),
            replyLanguage: freshBeforeModel.settings.botReplyLanguage,
          });
        }),
      );
      if (inspectionResult === null || !isDecisionEpochActive()) return;

      const freshAfterModel = yield* readFreshTargetForDecision();
      if (freshAfterModel === null) return;
      if (
        yield* isDecisionSourceDismissedSafe({
          targetThreadId: input.thread.id,
          runId: input.event.runId,
        })
      ) {
        return;
      }
      // Verify no new user message arrived while the classifier was running.
      const latestUserMessageAt = freshAfterModel.shell.latestUserMessageAt;
      if (
        latestUserMessageAt != null &&
        DateTime.isDateTime(latestUserMessageAt) &&
        DateTime.toEpochMillis(latestUserMessageAt) >
          DateTime.toEpochMillis(finalAssistant.createdAt)
      ) {
        return;
      }

      if (
        BotSemanticInspector.shouldAcceptDecisionInspectionResult(inspectionResult, assistantFinal)
      ) {
        yield* recordMilestoneEscalationDurable(laneService.value, {
          kind: "decision_needed",
          targetThreadId: input.thread.id,
          targetTitle: freshAfterModel.shell.title,
          summary: inspectionResult.question!,
          detail: inspectionResult.evidence,
          dedupeKey: botDecisionRunDedupeKey(input.thread.id, input.event.runId),
          decision: {
            source: "assistant_message",
            sourceRunId: input.event.runId,
            sourceMessageId: finalAssistant.id,
            ...(hasRenderedArtifact ? { hasRenderedArtifact: true } : {}),
          },
        });
        return;
      }

      yield* recordFallbackMilestone(freshAfterModel.shell);
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Bot decision handoff inspection fiber failed", {
              threadId: input.thread.id,
              runId: input.event.runId,
              cause,
            }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (decisionInspectionFibers.get(input.thread.id)?.token === token) {
            decisionInspectionFibers.delete(input.thread.id);
          }
          if (decisionInspectionEpochs.get(input.thread.id)?.epoch === epoch) {
            decisionInspectionEpochs.delete(input.thread.id);
          }
        }),
      ),
      Effect.forkIn(input.scope),
    );
    decisionInspectionFibers.set(input.thread.id, { token, fiber });
    return true;
  });

  const deliverCompletedRunWake = Effect.fnUntraced(function* (
    event: CompletedRunSettledMilestoneEvent,
    thread: OrchestrationV2ThreadShell,
    scope: Scope.Scope,
    _settings: ServerSettingsType | null,
    retryCount = 0,
    retryEpoch?: number,
  ) {
    let activeEpoch: number;
    if (retryCount === 0) {
      activeEpoch = nextCompletedRunRetryEpoch++;
      completedRunRetryEpochs.set(thread.id, { epoch: activeEpoch, runId: event.runId });
      yield* interruptCompletedRunRetryFiber(thread.id);
      if (completedRunRetryEpochs.get(thread.id)?.epoch !== activeEpoch) return;
    } else {
      if (retryEpoch === undefined) return;
      activeEpoch = retryEpoch;
      if (completedRunRetryEpochs.get(thread.id)?.epoch !== activeEpoch) return;
    }
    const isActiveEpoch = () => completedRunRetryEpochs.get(thread.id)?.epoch === activeEpoch;
    const readActiveTargetSettings = Effect.fnUntraced(function* (
      shell: OrchestrationV2ThreadShell,
    ) {
      if (!isActiveEpoch()) return null;
      const latestSettings = yield* serverSettings.getSettings.pipe(
        Effect.orElseSucceed(() => null),
      );
      if (latestSettings === null || !isActiveEpoch()) return null;
      if (!isCompletedRunTargetEligible(shell, latestSettings)) return null;
      if (isCompletedRunWakeStale(shell, latestSettings, event.runId)) return null;
      return latestSettings;
    });
    return yield* Effect.gen(function* () {
      if (Option.isSome(laneService)) {
        const laneRead = yield* readShellChecked(botLaneThreadIdFor(thread.id));
        if (!isActiveEpoch()) return;
        if (!laneRead.ok) {
          if (retryCount < MAX_PR_FAULT_LANE_READ_RETRIES && isActiveEpoch()) {
            yield* scheduleCompletedRunWakeRetry({
              event,
              attempt: retryCount + 1,
              scope,
              retryEpoch: activeEpoch,
            });
          }
          return;
        }
        const freshTargetRead = yield* readShellChecked(thread.id);
        if (!isActiveEpoch()) return;
        if (!freshTargetRead.ok) {
          if (retryCount < MAX_PR_FAULT_LANE_READ_RETRIES && isActiveEpoch()) {
            yield* scheduleCompletedRunWakeRetry({
              event,
              attempt: retryCount + 1,
              scope,
              retryEpoch: activeEpoch,
            });
          }
          return;
        }
        if (freshTargetRead.shell === null) return;
        const freshTarget = freshTargetRead.shell;
        if ((yield* readActiveTargetSettings(freshTarget)) === null) return;
        const merged = mergeVisiblePullRequestsWithOwners(
          thread.id,
          visibleThreadPullRequests(threadPullRequestsOf(freshTarget)),
          laneRead.shell === null
            ? []
            : visibleThreadPullRequests(threadPullRequestsOf(laneRead.shell)),
        );
        const visibleLinks = merged.visibleLinks;
        yield* clearTerminalAndVanishedPullRequestFaults(thread.id, visibleLinks);
        if (!isActiveEpoch()) return;
        if (visibleLinks.some(isHandedBackOpenPullRequest)) {
          const handoffOpenPullRequestsToBot = readOptionalServiceMember(
            () => laneService.value.handoffOpenPullRequestsToBot,
          );
          if (handoffOpenPullRequestsToBot !== null) {
            yield* handoffOpenPullRequestsToBot({
              sourceThreadId: thread.id,
              reason: "run_completed",
            }).pipe(Effect.ignore);
          }
        }
        if (!isActiveEpoch()) return;
        let hasAutoWatchableOpenPr = false;
        for (const link of visibleLinks) {
          if (!isAutoWatchableOpenPullRequest(link)) continue;
          if (Option.isSome(pullRequestWatches)) hasAutoWatchableOpenPr = true;
          yield* schedulePullRequestWatch(
            freshTarget,
            link,
            scope,
            merged.watchOwnerThreadIdByPrKey.get(threadPullRequestKeyOf(link)) ?? thread.id,
          );
        }
        const faultyLinks = visibleLinks.filter(
          (link) => extractOpenPullRequestFaults(link).length > 0,
        );
        if (faultyLinks.length > 0) {
          const latestSettings = yield* readActiveTargetSettings(freshTarget);
          if (latestSettings === null) return;
          yield* handlePullRequestFaults({
            thread: freshTarget,
            links: visibleLinks,
            settings: latestSettings,
            scope,
            allowRetryAfterRun: true,
            triggerRunId: event.runId,
          });
          return;
        }
        yield* clearHealthyPullRequestFaults(thread.id, visibleLinks);
        if (!isActiveEpoch()) return;
        const hasUnresolvedPr =
          visibleLinks.some(isPullRequestWatchAwaitingWork) || hasAutoWatchableOpenPr;
        if (
          !hasUnresolvedPr &&
          freshTarget.hasActionableProposedPlan === true &&
          isCompletedThreadDecisionEligible(freshTarget)
        ) {
          const planDecision = yield* inspectActiveProposedPlanDecision(freshTarget, event.runId);
          if (!isActiveEpoch()) return;
          if (planDecision === "recorded") return;
        }
        const recordMilestoneCard = () =>
          hasUnresolvedPr
            ? Effect.void
            : Effect.gen(function* () {
                if ((yield* readActiveTargetSettings(freshTarget)) === null) return;
                yield* laneService.value
                  .resolveInboxItems({
                    targetThreadId: thread.id,
                    kinds: ["lane_attention"],
                    dedupeKeyPrefixes: [
                      `${String(thread.id)}\0failed_run\0`,
                      `${String(thread.id)}\0pr_attention\0`,
                    ],
                  })
                  .pipe(Effect.ignore);
                if ((yield* readActiveTargetSettings(freshTarget)) === null) return;
                const escalationInput = {
                  kind: "milestone_ready" as const,
                  targetThreadId: thread.id,
                  targetTitle: freshTarget.title,
                  summary: `Run completed on "${freshTarget.title}"`,
                  detail: String(event.runId),
                  dedupeKey: runSettledMilestoneDedupeKey(thread.id),
                };
                yield* recordMilestoneEscalationDurable(laneService.value, escalationInput);
              });
        const recordCompletedMilestoneAndNotify = Effect.fnUntraced(function* () {
          yield* recordMilestoneCard();
          const notifyBotLaunchedMilestone = readOptionalServiceMember(
            () => laneService.value.notifyBotLaunchedMilestone,
          );
          if (notifyBotLaunchedMilestone !== null && !hasUnresolvedPr) {
            if ((yield* readActiveTargetSettings(freshTarget)) === null) return;
            yield* notifyBotLaunchedMilestone({
              targetThreadId: thread.id,
              runId: event.runId,
              summary: `Run completed on "${freshTarget.title}"`,
            }).pipe(Effect.ignore);
          }
        });
        const recordDeferredFallbackMilestoneAndNotify = Effect.fnUntraced(function* (options: {
          readonly notifyBotLaunched: boolean;
        }) {
          if (yield* isLocalDeliveryDeferredSafe(thread.id)) return;
          const latestTargetRead = yield* readShellChecked(thread.id);
          if (!latestTargetRead.ok || latestTargetRead.shell === null) return;
          const latestTarget = latestTargetRead.shell;
          if ((yield* readActiveTargetSettings(latestTarget)) === null) return;
          const latestLaneRead = yield* readShellChecked(botLaneThreadIdFor(thread.id));
          if (!latestLaneRead.ok) return;
          const latestVisible = mergeVisiblePullRequestsWithOwners(
            thread.id,
            visibleThreadPullRequests(threadPullRequestsOf(latestTarget)),
            latestLaneRead.shell === null
              ? []
              : visibleThreadPullRequests(threadPullRequestsOf(latestLaneRead.shell)),
          ).visibleLinks;
          if (
            hasUnresolvedPullRequestFollowUpLinks(latestVisible, Option.isSome(pullRequestWatches))
          ) {
            return;
          }
          if (yield* isLocalDeliveryDeferredSafe(thread.id)) return;
          yield* laneService.value
            .resolveInboxItems({
              targetThreadId: thread.id,
              kinds: ["lane_attention"],
              dedupeKeyPrefixes: [
                `${String(thread.id)}\0failed_run\0`,
                `${String(thread.id)}\0pr_attention\0`,
              ],
            })
            .pipe(Effect.ignore);
          if ((yield* readActiveTargetSettings(latestTarget)) === null) return;
          if (yield* isLocalDeliveryDeferredSafe(thread.id)) return;
          yield* recordMilestoneEscalationDurable(laneService.value, {
            kind: "milestone_ready" as const,
            targetThreadId: thread.id,
            targetTitle: latestTarget.title,
            summary: `Run completed on "${latestTarget.title}"`,
            detail: String(event.runId),
            dedupeKey: runSettledMilestoneDedupeKey(thread.id),
          });
          if (!options.notifyBotLaunched) return;
          const notifyBotLaunchedMilestone = readOptionalServiceMember(
            () => laneService.value.notifyBotLaunchedMilestone,
          );
          if (notifyBotLaunchedMilestone !== null) {
            if ((yield* readActiveTargetSettings(latestTarget)) === null) return;
            yield* notifyBotLaunchedMilestone({
              targetThreadId: thread.id,
              runId: event.runId,
              summary: `Run completed on "${latestTarget.title}"`,
            }).pipe(Effect.ignore);
          }
        });
        const scheduleLocalDeliveryGateLaneWake = (localDelivery: {
          readonly branchFingerprint: string;
          readonly summary: string;
        }) => {
          completedDeliveryWakePending.set(thread.id, {
            runId: event.runId,
            branchFingerprint: localDelivery.branchFingerprint,
          });
          return scheduleLaneWake(
            {
              event,
              thread: freshTarget,
              completedRunRetryCount: retryCount,
              completedRunRetryEpoch: activeEpoch,
              requiresAutoRemediate: true,
              requiresGlobalSupervision: true,
              suppressRouterFallback: true,
              localDeliveryCheck: true,
              localDeliverySummary: localDelivery.summary,
              validateBeforeDispatch: (latestShell, latestVisibleLinks) =>
                latestShell !== null &&
                latestVisibleLinks !== null &&
                !hasOpenLinkedPullRequest(latestVisibleLinks) &&
                isCompletedThreadShellDeliveryEligible(latestShell),
              onAutoRemediateDisabled: () =>
                recordDeferredFallbackMilestoneAndNotify({ notifyBotLaunched: true }),
              onDegradedFallback: () =>
                recordDeferredFallbackMilestoneAndNotify({ notifyBotLaunched: false }),
              onDelivered: () =>
                persistCompletedDeliveryWake(
                  thread.id,
                  event.runId,
                  localDelivery.branchFingerprint,
                ),
              onDropped: () => {
                releasePendingCompletedDeliveryWake(
                  thread.id,
                  event.runId,
                  localDelivery.branchFingerprint,
                );
              },
            },
            scope,
          );
        };
        const activeLaneExists = yield* hasActiveLane(thread.id);
        if (!isActiveEpoch()) return;
        const postLaneSettings = yield* readActiveTargetSettings(freshTarget);
        if (postLaneSettings === null) return;
        const openPrLinked = hasOpenLinkedPullRequest(visibleLinks);
        const deferredLocal =
          !openPrLinked && !hasUnresolvedPr ? yield* isLocalDeliveryDeferredSafe(thread.id) : false;
        if (!isActiveEpoch()) return;
        if (!activeLaneExists || !postLaneSettings.botAutoRemediate) {
          if (postLaneSettings.botAutoRemediate) {
            const itemsRead = yield* readActiveDeliveryWorkItemsSafe();
            if ((yield* readActiveTargetSettings(freshTarget)) === null) return;
            const exceptionItem = !itemsRead.ok
              ? null
              : itemsRead.items
                  .map((item) => ({ item, attention: deriveDeliveryAttention(item) }))
                  .find(
                    ({ item, attention }) =>
                      workItemLinkedToThread(item, thread.id) &&
                      attention?.reason === "delivery_exception",
                  );
            if (exceptionItem?.attention != null) {
              if ((yield* readActiveTargetSettings(freshTarget)) === null) return;
              yield* wakeLaneForDeliveryExceptionOnce({
                thread: freshTarget,
                item: exceptionItem.item,
                attention: exceptionItem.attention,
                scope,
              });
              yield* recordCompletedMilestoneAndNotify();
              return;
            }
            if (
              postLaneSettings.botGlobalSupervision &&
              !openPrLinked &&
              !hasUnresolvedPr &&
              !deferredLocal &&
              !laneCycleLimitEscalated.has(thread.id)
            ) {
              const suppressedByWatchdog =
                Option.isSome(watchdog) &&
                ((yield* watchdog.value
                  .isMuted(thread.id)
                  .pipe(Effect.orElseSucceed(() => false))) ||
                  (yield* watchdog.value
                    .isCircuitOpen(thread.id)
                    .pipe(Effect.orElseSucceed(() => false))) ||
                  (yield* watchdog.value
                    .isCircuitOpen(botLaneThreadIdFor(thread.id))
                    .pipe(Effect.orElseSucceed(() => false))));
              if (!isActiveEpoch()) return;
              if (!suppressedByWatchdog) {
                yield* loadPrFaultState();
                if (!isActiveEpoch()) return;
                const existingWake = completedDeliveryWakeByThread.get(thread.id);
                const localDelivery = yield* inspectCompletedRunLocalDelivery(
                  freshTarget,
                  visibleLinks,
                  postLaneSettings,
                  { hasPriorDeliveryWake: existingWake !== undefined },
                );
                if (!isActiveEpoch()) return;
                if ((yield* readActiveTargetSettings(freshTarget)) === null) return;
                if (localDelivery !== null) {
                  const latestDeferred = yield* isLocalDeliveryDeferredSafe(thread.id);
                  if (!isActiveEpoch()) return;
                  if (latestDeferred) return;
                  const latestExistingWake = completedDeliveryWakeByThread.get(thread.id);
                  const pendingWake = completedDeliveryWakePending.get(thread.id);
                  const matchesPending =
                    pendingWake !== undefined &&
                    (pendingWake.runId === event.runId ||
                      pendingWake.branchFingerprint === localDelivery.branchFingerprint);
                  if (
                    !matchesPending &&
                    !shouldSkipCompletedDeliveryWake(latestExistingWake, {
                      runId: event.runId,
                      branchFingerprint: localDelivery.branchFingerprint,
                      deferredLocal: latestDeferred,
                    })
                  ) {
                    yield* scheduleLocalDeliveryGateLaneWake(localDelivery);
                    return;
                  }
                }
              }
            }
          }
          if (deferredLocal) return;
          if (
            !hasUnresolvedPr &&
            (yield* scheduleSemanticDecisionInspection({
              event,
              thread: freshTarget,
              scope,
              hasLocalChanges: false,
            }))
          ) {
            return;
          }
          yield* recordCompletedMilestoneAndNotify();
          return;
        }
        if (!openPrLinked && !hasUnresolvedPr) {
          if (deferredLocal) return;
          yield* loadPrFaultState();
          if (!isActiveEpoch()) return;
          const existingDeliveryWake = completedDeliveryWakeByThread.get(thread.id);
          const hasPriorDeliveryWake =
            existingDeliveryWake !== undefined || completedDeliveryWakePending.has(thread.id);
          const shouldInspectLocalDelivery =
            hasPriorDeliveryWake ||
            (Option.isSome(gitVcsDriver) && postLaneSettings.botGlobalSupervision);
          if (shouldInspectLocalDelivery) {
            const localDelivery = yield* inspectCompletedRunLocalDelivery(
              freshTarget,
              visibleLinks,
              postLaneSettings,
              { hasPriorDeliveryWake },
            );
            if (!isActiveEpoch()) return;
            if ((yield* readActiveTargetSettings(freshTarget)) === null) return;
            const latestDeferred = yield* isLocalDeliveryDeferredSafe(thread.id);
            if (!isActiveEpoch()) return;
            if (latestDeferred) return;
            if (localDelivery !== null || hasPriorDeliveryWake) {
              const latestExistingDeliveryWake = completedDeliveryWakeByThread.get(thread.id);
              const pendingWake = completedDeliveryWakePending.get(thread.id);
              const matchesPending =
                localDelivery !== null &&
                pendingWake !== undefined &&
                (pendingWake.runId === event.runId ||
                  pendingWake.branchFingerprint === localDelivery.branchFingerprint);
              if (
                laneCycleLimitEscalated.has(thread.id) ||
                localDelivery === null ||
                matchesPending ||
                shouldSkipCompletedDeliveryWake(latestExistingDeliveryWake, {
                  runId: event.runId,
                  branchFingerprint: localDelivery.branchFingerprint,
                  deferredLocal: latestDeferred,
                })
              ) {
                if (
                  !hasUnresolvedPr &&
                  (yield* scheduleSemanticDecisionInspection({
                    event,
                    thread: freshTarget,
                    scope,
                    hasLocalChanges: localDelivery !== null,
                  }))
                ) {
                  return;
                }
                yield* recordCompletedMilestoneAndNotify();
                return;
              }
              const suppressedByWatchdog =
                Option.isSome(watchdog) &&
                ((yield* watchdog.value
                  .isMuted(thread.id)
                  .pipe(Effect.orElseSucceed(() => false))) ||
                  (yield* watchdog.value
                    .isCircuitOpen(thread.id)
                    .pipe(Effect.orElseSucceed(() => false))) ||
                  (yield* watchdog.value
                    .isCircuitOpen(botLaneThreadIdFor(thread.id))
                    .pipe(Effect.orElseSucceed(() => false))));
              if (!isActiveEpoch()) return;
              if (suppressedByWatchdog) {
                if (
                  !hasUnresolvedPr &&
                  (yield* scheduleSemanticDecisionInspection({
                    event,
                    thread: freshTarget,
                    scope,
                    hasLocalChanges: localDelivery !== null,
                  }))
                ) {
                  return;
                }
                yield* recordCompletedMilestoneAndNotify();
                return;
              }
              yield* scheduleLocalDeliveryGateLaneWake(localDelivery);
              return;
            }
          }
        }
        const laneCircuitOpen =
          Option.isSome(watchdog) &&
          (yield* watchdog.value.isCircuitOpen(botLaneThreadIdFor(thread.id)));
        if (!isActiveEpoch()) return;
        if ((yield* readActiveTargetSettings(freshTarget)) === null) return;
        if (laneCircuitOpen) {
          yield* recordMilestoneCard();
          if ((yield* readActiveTargetSettings(freshTarget)) === null) return;
          yield* queueRouterWake({ event, thread: freshTarget, escalation: false }, scope);
          return;
        }
        yield* scheduleLaneWake(
          {
            event,
            thread: freshTarget,
            completedRunRetryCount: retryCount,
            completedRunRetryEpoch: activeEpoch,
          },
          scope,
        );
        return;
      }
      if ((yield* readActiveTargetSettings(thread)) === null) return;
      yield* queueRouterWake({ event, thread, escalation: false }, scope);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (
            completedRunRetryEpochs.get(thread.id)?.epoch === activeEpoch &&
            !completedRunRetryFibers.has(thread.id) &&
            completedRunPendingBatchEpochs.get(thread.id) !== activeEpoch
          ) {
            completedRunRetryEpochs.delete(thread.id);
          }
        }),
      ),
    );
  });

  const recheckHeldCompletionPullRequestFaults = Effect.fnUntraced(function* (
    event: CompletedRunSettledMilestoneEvent,
    scope: Scope.Scope,
    retryCount = 0,
    retryEpoch?: number,
  ) {
    const threadId = event.threadId;
    if (threadId === null) return;
    let activeEpoch: number;
    if (retryCount === 0) {
      activeEpoch = nextCompletedRunRetryEpoch++;
      completedRunRetryEpochs.set(threadId, { epoch: activeEpoch, runId: event.runId });
      yield* interruptCompletedRunRetryFiber(threadId);
      if (completedRunRetryEpochs.get(threadId)?.epoch !== activeEpoch) return;
    } else {
      if (retryEpoch === undefined) return;
      activeEpoch = retryEpoch;
      if (completedRunRetryEpochs.get(threadId)?.epoch !== activeEpoch) return;
    }
    const isActiveEpoch = () => completedRunRetryEpochs.get(threadId)?.epoch === activeEpoch;
    const readActiveTargetSettings = Effect.fnUntraced(function* (
      shell: OrchestrationV2ThreadShell,
    ) {
      if (!isActiveEpoch()) return null;
      const latestSettings = yield* serverSettings.getSettings.pipe(
        Effect.orElseSucceed(() => null),
      );
      if (latestSettings === null || !isActiveEpoch()) return null;
      if (!isCompletedRunTargetEligible(shell, latestSettings)) return null;
      return latestSettings;
    });
    return yield* Effect.gen(function* () {
      const laneRead = yield* readShellChecked(botLaneThreadIdFor(threadId));
      if (!isActiveEpoch()) return;
      if (!laneRead.ok) {
        if (retryCount < MAX_PR_FAULT_LANE_READ_RETRIES) {
          yield* scheduleCompletedRunWakeRetry({
            event,
            attempt: retryCount + 1,
            scope,
            retryEpoch: activeEpoch,
            prFaultRecheckOnly: true,
          });
        }
        return;
      }
      const freshTargetRead = yield* readShellChecked(threadId);
      if (!isActiveEpoch()) return;
      if (!freshTargetRead.ok) {
        if (retryCount < MAX_PR_FAULT_LANE_READ_RETRIES) {
          yield* scheduleCompletedRunWakeRetry({
            event,
            attempt: retryCount + 1,
            scope,
            retryEpoch: activeEpoch,
            prFaultRecheckOnly: true,
          });
        }
        return;
      }
      const latestSettings = yield* serverSettings.getSettings.pipe(
        Effect.orElseSucceed(() => null),
      );
      if (!isActiveEpoch()) return;
      const freshTarget = freshTargetRead.shell;
      if (
        freshTarget === null ||
        isThreadActivelyRunning(freshTarget) ||
        freshTarget.latestRunId !== event.runId ||
        !isCompletedRunTargetEligible(freshTarget, latestSettings)
      ) {
        return;
      }
      const merged = mergeVisiblePullRequestsWithOwners(
        threadId,
        visibleThreadPullRequests(threadPullRequestsOf(freshTarget)),
        laneRead.shell === null
          ? []
          : visibleThreadPullRequests(threadPullRequestsOf(laneRead.shell)),
      );
      const visibleLinks = merged.visibleLinks;
      yield* clearTerminalAndVanishedPullRequestFaults(threadId, visibleLinks);
      if (!isActiveEpoch()) return;
      for (const link of visibleLinks) {
        if (!isAutoWatchableOpenPullRequest(link)) continue;
        yield* schedulePullRequestWatch(
          freshTarget,
          link,
          scope,
          merged.watchOwnerThreadIdByPrKey.get(threadPullRequestKeyOf(link)) ?? threadId,
        );
      }
      const faultyLinks = visibleLinks.filter(
        (link) => extractOpenPullRequestFaults(link).length > 0,
      );
      if (faultyLinks.length === 0) {
        yield* clearHealthyPullRequestFaults(threadId, visibleLinks);
        return;
      }
      const activeSettings = yield* readActiveTargetSettings(freshTarget);
      if (activeSettings === null) return;
      yield* handlePullRequestFaults({
        thread: freshTarget,
        links: visibleLinks,
        settings: activeSettings,
        scope,
        allowRetryAfterRun: true,
        triggerRunId: event.runId,
        laneReadRetries: retryCount,
      });
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (
            completedRunRetryEpochs.get(threadId)?.epoch === activeEpoch &&
            !completedRunRetryFibers.has(threadId) &&
            completedRunPendingBatchEpochs.get(threadId) !== activeEpoch
          ) {
            completedRunRetryEpochs.delete(threadId);
          }
        }),
      ),
    );
  });

  const scheduleCompletedRunWakeRetry = Effect.fnUntraced(function* (input: {
    readonly event: CompletedRunSettledMilestoneEvent;
    readonly attempt: number;
    readonly scope: Scope.Scope;
    readonly retryEpoch: number;
    readonly prFaultRecheckOnly?: boolean | undefined;
  }): Effect.fn.Return<void, never, never> {
    const threadId = input.event.threadId;
    if (threadId === null) return;
    if (completedRunRetryEpochs.get(threadId)?.epoch !== input.retryEpoch) return;
    const existing = completedRunRetryFibers.get(threadId);
    if (existing !== undefined) {
      completedRunRetryFibers.delete(threadId);
      yield* Fiber.interrupt(existing.fiber).pipe(Effect.ignore);
    }
    const token = {};
    const fiber = yield* Effect.forkIn(
      Effect.gen(function* () {
        yield* Effect.sleep(COMPLETED_RUN_WAKE_LANE_RETRY_DELAY);
        if (
          completedRunRetryEpochs.get(threadId)?.epoch !== input.retryEpoch ||
          completedRunRetryFibers.get(threadId)?.token !== token
        ) {
          return;
        }
        completedRunRetryFibers.delete(threadId);
        const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
        if (
          settings === null ||
          !settings.botEnabled ||
          completedRunRetryEpochs.get(threadId)?.epoch !== input.retryEpoch
        ) {
          return;
        }
        const shellRead = yield* readShellChecked(threadId);
        if (completedRunRetryEpochs.get(threadId)?.epoch !== input.retryEpoch) {
          return;
        }
        if (!shellRead.ok) {
          if (input.attempt < MAX_PR_FAULT_LANE_READ_RETRIES) {
            yield* scheduleCompletedRunWakeRetry({
              event: input.event,
              attempt: input.attempt + 1,
              scope: input.scope,
              retryEpoch: input.retryEpoch,
              prFaultRecheckOnly: input.prFaultRecheckOnly,
            });
          }
          return;
        }
        const shell = shellRead.shell;
        if (
          !isCompletedRunTargetEligible(shell, settings) ||
          isThreadActivelyRunning(shell) ||
          shell.latestRunId !== input.event.runId
        ) {
          return;
        }
        if (input.prFaultRecheckOnly === true) {
          if (
            !isRunCompletionSupersededOrHeld(shell, input.event.runId) ||
            isRunCompletionHeldOnlyByPullRequestWatch(shell, input.event.runId)
          ) {
            yield* recheckHeldCompletionPullRequestFaults(
              input.event,
              input.scope,
              input.attempt,
              input.retryEpoch,
            );
          }
          return;
        }
        if (isRunCompletionSupersededOrHeld(shell, input.event.runId)) {
          if (isRunCompletionHeldOnlyByPullRequestWatch(shell, input.event.runId)) {
            yield* recheckHeldCompletionPullRequestFaults(
              input.event,
              input.scope,
              input.attempt,
              input.retryEpoch,
            );
          }
          return;
        }
        yield* deliverCompletedRunWake(
          input.event,
          shell,
          input.scope,
          settings,
          input.attempt,
          input.retryEpoch,
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (completedRunRetryFibers.get(threadId)?.token === token) {
              completedRunRetryFibers.delete(threadId);
            }
            if (!completedRunRetryFibers.has(threadId)) {
              releaseCompletedRunRetryEpochIfIdle(threadId, input.retryEpoch);
            }
          }),
        ),
      ),
      input.scope,
    );
    completedRunRetryFibers.set(threadId, { token, fiber });
  });

  // Untraced: runs for every published milestone; most return before any work.
  const handleMilestone = Effect.fnUntraced(function* (event: MilestoneEvent, scope: Scope.Scope) {
    if (
      event.type.startsWith("workflow.") ||
      event.workflowRunId !== undefined ||
      event.verificationRunId !== undefined ||
      event.threadId === null
    ) {
      return;
    }
    if (event.isSubagentChild) {
      // Reward delegated auto-handoff memories when a Bot-spawned subagent finishes green.
      if (
        event.type === "thread.run_settled" &&
        event.outcome === "completed" &&
        event.parentThreadId !== null &&
        Option.isSome(memoryEvolution)
      ) {
        const targetThreadId = event.threadId;
        const parentThreadId = event.parentThreadId;
        const completedRunId = event.runId;
        yield* Effect.gen(function* () {
          const current = yield* readServerSettingsSafe();
          if (current === null || !current.botEnabled || !current.botAutoMemoryCapture) return;
          const fromBot =
            (current.botThreadId !== null && parentThreadId === current.botThreadId) ||
            isBotLaneThreadId(parentThreadId);
          if (!fromBot) return;
          yield* memoryEvolution.value.recordHandoffOutcome({
            targetThreadId,
            runId: completedRunId,
          });
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot memory subagent handoff reward failed", {
                  threadId: targetThreadId,
                  cause,
                }),
          ),
          Effect.forkIn(scope),
          Effect.asVoid,
        );
      }
      return;
    }
    if (event.type === "thread.run_settled") {
      recordDispatchRunChanged(event.threadId, event.runId, parseRunOrdinal(event.runId));
    }
    if (event.type === "thread.input_resolved") {
      const targetThreadId = isBotLaneThreadId(event.threadId)
        ? (botLaneTargetThreadId(event.threadId) ?? event.threadId)
        : event.threadId;
      failureWakeCounts.delete(targetThreadId);
      resetLaneCompletionWakeCount(targetThreadId);
      if (yield* clearLocalDeliveryDeferralSafe(targetThreadId)) {
        yield* clearCompletedDeliveryWake(targetThreadId);
      }
      if (Option.isSome(laneService)) {
        yield* laneService.value
          .resolveInboxItems({
            targetThreadId,
            requestId: event.requestId,
            kinds: ["approval", "user_input"],
          })
          .pipe(Effect.ignore);
      }
      return;
    }
    if (event.type === "thread.run_settled" && event.outcome === "completed") {
      const hadFailureWakes = failureWakeCounts.delete(event.threadId);
      const hadFailureCircuit = failureCircuitEscalated.delete(event.threadId);
      const recordedFaultSummary = lastFaultSummaryByThread.get(event.threadId);
      lastFaultSummaryByThread.delete(event.threadId);
      if (
        (hadFailureWakes || hadFailureCircuit) &&
        !isBotLaneThreadId(event.threadId) &&
        Option.isSome(laneService)
      ) {
        yield* laneService.value
          .resolveInboxItems({
            targetThreadId: event.threadId,
            kinds: ["watchdog_circuit_open"],
            dedupeKeyPrefixes: [`${String(event.threadId)}\0watchdog_circuit_open\0`],
          })
          .pipe(Effect.ignore);
      }
      // Distill a durable repo/tag lesson when a supervised thread recovers from failure to green completion.
      if (
        (hadFailureWakes || hadFailureCircuit || recordedFaultSummary !== undefined) &&
        !isBotLaneThreadId(event.threadId) &&
        Option.isSome(memoryEvolution)
      ) {
        const targetThreadId = event.threadId;
        const recoveryRunId = event.runId;
        yield* Effect.gen(function* () {
          const [current, shell] = yield* Effect.all([
            readServerSettingsSafe(),
            projections.getThreadShell(targetThreadId).pipe(Effect.orElseSucceed(() => null)),
          ]);
          if (shell === null || !isCompletedRunTargetEligible(shell, current)) return;
          const records = yield* projections
            .getThreadRecords(targetThreadId, ["messages", "runs", "turnItems"], {
              recentMessageLimit: 6,
              runStatuses: ["failed"],
              turnItemTypes: ["error"],
            })
            .pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : projections
                      .getThreadRecords(targetThreadId, ["messages"], { recentMessageLimit: 4 })
                      .pipe(
                        Effect.map((r) => ({ ...r, runs: [], turnItems: [] })),
                        Effect.orElseSucceed(() => null),
                      ),
              ),
            );
          const latestAssistant = records?.messages
            .filter((m) => m.role === "assistant")
            .toSorted(
              (a, b) => DateTime.toEpochMillis(b.createdAt) - DateTime.toEpochMillis(a.createdAt),
            )[0];
          const resolution = latestAssistant?.text.trim() ?? "";
          if (resolution.length < 12) return;

          const faultParts: Array<string> = [];
          if (recordedFaultSummary !== undefined && recordedFaultSummary.length > 0) {
            faultParts.push(recordedFaultSummary);
          }
          const runs = records?.runs ?? [];
          const turnItems = records?.turnItems ?? [];
          const priorFailedRun = [...runs]
            .filter((run) => run.status === "failed" && run.id !== recoveryRunId)
            .toSorted((a, b) => b.ordinal - a.ordinal)[0];
          if (priorFailedRun !== undefined) {
            const rootFailure = latestRootProviderFailure(priorFailedRun, turnItems);
            const failureMsg = rootFailure?.message?.trim() ?? "";
            if (failureMsg.length > 0 && !faultParts.some((part) => part.includes(failureMsg))) {
              faultParts.push(failureMsg);
            }
          }
          if (faultParts.length === 0) {
            const latestErrorItem = [...turnItems]
              .filter(
                (item): item is Extract<typeof item, { readonly type: "error" }> =>
                  item.type === "error" && item.failure.message.trim().length > 0,
              )
              .toSorted(
                (a, b) => DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt),
              )[0];
            if (latestErrorItem !== undefined) {
              faultParts.push(latestErrorItem.failure.message.trim());
            }
          }
          if (faultParts.length === 0) {
            const recentFaultUserPrompt = [...(records?.messages ?? [])]
              .filter(
                (m) =>
                  m.role === "user" &&
                  m.text.trim().length >= 10 &&
                  /(?:fail|error|ci|review|fix|broken|crash|报错|失败|审查|修复|故障)/i.test(
                    m.text,
                  ),
              )
              .toSorted(
                (a, b) => DateTime.toEpochMillis(b.createdAt) - DateTime.toEpochMillis(a.createdAt),
              )[0];
            if (recentFaultUserPrompt !== undefined) {
              faultParts.push(truncateChars(recentFaultUserPrompt.text.trim(), 240));
            }
          }
          const resolvedFaultSummary =
            faultParts.length > 0
              ? truncateChars(faultParts.join(" | "), 400)
              : hadFailureCircuit
                ? "Thread hit watchdog/failure circuit and required recovery."
                : "Thread encountered a prior run failure or actionable review/CI fault.";

          yield* memoryEvolution.value.captureFromLaneRecovery({
            targetThreadId,
            runId: recoveryRunId,
            projectId: shell.projectId,
            threadTitle: shell.title,
            faultSummary: resolvedFaultSummary,
            resolutionSummary: resolution,
          });
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot memory recovery lesson capture failed", {
                  threadId: targetThreadId,
                  cause,
                }),
          ),
          Effect.forkIn(scope),
          Effect.asVoid,
        );
      }
      if (!isBotLaneThreadId(event.threadId) && Option.isSome(memoryEvolution)) {
        const targetThreadId = event.threadId;
        const completedRunId = event.runId;
        yield* Effect.gen(function* () {
          const [current, shell] = yield* Effect.all([
            readServerSettingsSafe(),
            projections.getThreadShell(targetThreadId).pipe(Effect.orElseSucceed(() => null)),
          ]);
          if (!isCompletedRunTargetEligible(shell, current)) {
            return;
          }
          yield* memoryEvolution.value.recordHandoffOutcome({
            targetThreadId,
            runId: completedRunId,
          });
        }).pipe(Effect.forkIn(scope), Effect.asVoid);
      }
    }

    // The watchdog observes every terminal run, including the Bot's own, so it can recover
    // restart orphans even when the run settled before this reactor subscribed.
    if (event.type === "thread.run_settled" && Option.isSome(watchdog)) {
      yield* watchdog.value.handleThreadMilestone(event).pipe(Effect.ignore);
    }

    // A supervision lane is observed by the watchdog above and never re-enters a lane. Its
    // questions/approvals surface live in the Router inbox, and a finished watched PR records a
    // silent milestone card; neither wakes the Router LLM.
    if (isBotLaneThreadId(event.threadId)) {
      if (event.type === "pr.watch_wake" && event.outcome === "completed") {
        const laneTargetThreadId = botLaneTargetThreadId(event.threadId);
        if (laneTargetThreadId !== null) {
          yield* cancelPrFaultGraceTimersForWake(laneTargetThreadId, event.pullRequests);
        }
      }
      if (event.type === "thread.run_settled" && Option.isSome(laneService)) {
        const targetThreadId = botLaneTargetThreadId(event.threadId);
        if (targetThreadId !== null) {
          yield* laneService.value.syncLaneModels(targetThreadId).pipe(Effect.ignore);
          if (event.outcome === "completed") {
            yield* laneService.value
              .resolveInboxItems({
                targetThreadId,
                kinds: ["lane_attention"],
                dedupeKeyPrefixes: [
                  BotSupervisionLaneService.botLaneDispatchFailedDedupeKey(targetThreadId),
                ],
              })
              .pipe(Effect.ignore);
          }
        }
      }
      const laneMilestoneReady =
        event.type === "pr.watch_wake" && event.watchEnded && event.outcome === "completed";
      const laneNeedsInput =
        event.type === "thread.needs_input" &&
        (event.kind === "user_input" || event.kind === "approval");
      if (Option.isSome(laneService) && (laneMilestoneReady || laneNeedsInput)) {
        const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
        if (settings?.botEnabled && settings.botThreadId !== null) {
          const targetThreadId = botLaneTargetThreadId(event.threadId) ?? event.threadId;
          const laneShell = yield* projections
            .getThreadShell(event.threadId)
            .pipe(Effect.orElseSucceed(() => null));
          const targetShell = yield* projections
            .getThreadShell(targetThreadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (
            laneShell !== null &&
            targetShell !== null &&
            targetShell.deletedAt === null &&
            targetShell.archivedAt === null &&
            !isSettledThreadShell(targetShell)
          ) {
            const summary =
              event.type === "thread.needs_input"
                ? event.kind === "approval"
                  ? `Waiting for human approval on "${targetShell.title}"`
                  : `Asked a question on "${targetShell.title}"`
                : event.summary.trim() || `Watched pull request ready on "${targetShell.title}"`;
            const prRefs =
              event.type === "pr.watch_wake"
                ? event.pullRequests.map((pr) => `${pr.repository}#${pr.number}`).join(", ")
                : "";
            const escalationInput = {
              kind: event.type === "thread.needs_input" ? event.kind : ("milestone_ready" as const),
              targetThreadId,
              targetTitle: targetShell.title,
              summary,
              requestId: event.type === "thread.needs_input" ? event.requestId : null,
              detail: prRefs.length === 0 ? null : prRefs,
              dedupeKey:
                event.type === "thread.needs_input"
                  ? `${String(targetThreadId)}\0${event.kind}\0${String(event.requestId)}`
                  : `${String(targetThreadId)}\0milestone_ready\0${event.id}`,
            };
            if (event.type === "thread.needs_input") {
              yield* laneService.value.recordEscalation(escalationInput).pipe(Effect.ignore);
            } else {
              yield* recordMilestoneEscalationDurable(laneService.value, escalationInput);
            }
          }
        }
      }
      return;
    }

    if (!isBotLaneThreadId(event.threadId) && event.type === "thread.run_settled") {
      heldCompletedRunMilestones.delete(event.threadId);
    }
    if (event.type === "pr.watch_wake" && event.outcome === "completed") {
      yield* cancelPrFaultGraceTimersForWake(event.threadId, event.pullRequests);
    }

    const laneEnabled = Option.isSome(laneService);
    const actionable =
      (event.type === "thread.run_settled" &&
        (event.outcome === "completed" || event.outcome === "failed")) ||
      (event.type === "thread.needs_input" &&
        (event.kind === "user_input" || event.kind === "approval")) ||
      (event.type === "pr.watch_wake" &&
        (event.watchEnded || event.outcome === "failed" || event.outcome === "updated"));
    if (!actionable) return;

    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!settings?.botEnabled || settings.botThreadId === null) return;
    if (event.threadId === settings.botThreadId) return;

    const thread = yield* projections
      .getThreadShell(event.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (
      thread === null ||
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      isManagedExecutionThread(thread) ||
      thread.delegatedFrom != null ||
      isSettledThreadShell(thread) ||
      thread.lineage.relationshipToParent === "subagent" ||
      thread.lineage.sideChat === true
    ) {
      return;
    }

    if (settings.botExcludedThreadIds.includes(thread.id)) return;
    const supervised =
      settings.botGlobalSupervision || settings.botWatchedThreadIds.includes(thread.id);
    if (!supervised) return;

    // Approvals and questions are surfaced live in the Router inbox for the human; the Router LLM
    // cannot approve permission requests, so needs_input never wakes it.
    if (event.type === "thread.needs_input") {
      yield* cancelDecisionInspection(thread.id);
      if (laneEnabled && (event.kind === "user_input" || event.kind === "approval")) {
        yield* laneService.value
          .resolveInboxItems({
            targetThreadId: thread.id,
            kinds: ["decision_needed"],
          })
          .pipe(Effect.ignore);
        yield* laneService.value
          .recordEscalation({
            kind: event.kind,
            targetThreadId: thread.id,
            targetTitle: thread.title,
            summary:
              event.kind === "approval"
                ? `Waiting for human approval on "${thread.title}"`
                : `Asked a question on "${thread.title}"`,
            requestId: event.requestId,
            dedupeKey: `${String(thread.id)}\0${event.kind}\0${String(event.requestId)}`,
          })
          .pipe(Effect.ignore);
      }
      return;
    }

    if (event.type === "thread.run_settled" && event.outcome === "completed") {
      if (isRunCompletionSupersededOrHeld(thread, event.runId)) {
        if (!isRunCompletionSuperseded(thread, event.runId)) {
          rememberHeldCompletedRunMilestone(thread.id, event);
          // Re-read after storing so a delegated delivery settlement that raced ahead of this check still wakes.
          const [latestSettings, latestThread] = yield* Effect.all([
            serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null)),
            projections.getThreadShell(thread.id).pipe(Effect.orElseSucceed(() => null)),
          ]);
          if (
            !isCompletedRunTargetEligible(latestThread, latestSettings) ||
            isRunCompletionSuperseded(latestThread, event.runId)
          ) {
            if (heldCompletedRunMilestones.get(thread.id)?.runId === event.runId) {
              heldCompletedRunMilestones.delete(thread.id);
            }
            return;
          }
          if (
            !isRunCompletionSupersededOrHeld(latestThread, event.runId) &&
            heldCompletedRunMilestones.get(thread.id)?.runId === event.runId
          ) {
            heldCompletedRunMilestones.delete(thread.id);
            yield* deliverCompletedRunWake(event, latestThread, scope, latestSettings);
            return;
          }
          if (
            isRunCompletionHeldOnlyByPullRequestWatch(latestThread, event.runId) &&
            heldCompletedRunMilestones.get(thread.id)?.runId === event.runId
          ) {
            heldCompletedRunMilestones.delete(thread.id);
            yield* recheckHeldCompletionPullRequestFaults(event, scope);
          }
        }
        return;
      }
      yield* deliverCompletedRunWake(event, thread, scope, settings);
      return;
    }

    if (laneEnabled) {
      const lane = laneService.value;
      // Ordinary failures, CI/review churn, and mid-run completions stay inside the thread's
      // own lane; only decisions and finished milestones reach the global router.
      if (event.type === "pr.watch_wake") {
        // Mid-watch PR updates wake the coding thread itself; only a finished watch surfaces here.
        if (!event.watchEnded) {
          const shellLinks = visibleThreadPullRequests(threadPullRequestsOf(thread));
          const faultyLinks = shellLinks.filter(
            (link) => extractOpenPullRequestFaults(link).length > 0,
          );
          if (event.outcome === "failed" || faultyLinks.length > 0) {
            const faultSummaryText =
              event.summary.trim() ||
              faultyLinks
                .map((link) => {
                  const faults = extractOpenPullRequestFaults(link);
                  return `${link.repository}#${link.number}: ${describePullRequestFaults(faults)}`;
                })
                .join("; ");
            if (faultSummaryText.length > 0) {
              recordThreadFaultSummary(thread.id, `PR fault: ${faultSummaryText}`);
            }
            const timerSignatures = new Map<
              string,
              { readonly faultSignature: string; readonly headSha: string | null }
            >();
            if (event.outcome === "failed") {
              for (const key of event.pullRequests) {
                const matched = shellLinks.find((link) => threadPullRequestKeysEqual(link, key));
                const resolvedKey = threadPullRequestKeyOf(matched ?? key);
                const matchedFaults =
                  matched === undefined ? [] : extractOpenPullRequestFaults(matched);
                const faultSignature =
                  matchedFaults.length > 0 ? matchedFaults.toSorted().join(",") : "failing";
                if (!timerSignatures.has(resolvedKey)) {
                  timerSignatures.set(resolvedKey, {
                    faultSignature,
                    headSha: matched?.watch?.headSha ?? matched?.endedWatch?.headSha ?? null,
                  });
                }
              }
            }
            for (const link of faultyLinks) {
              timerSignatures.set(threadPullRequestKeyOf(link), {
                faultSignature: extractOpenPullRequestFaults(link).toSorted().join(","),
                headSha: link.watch?.headSha ?? link.endedWatch?.headSha ?? null,
              });
            }
            for (const [prKey, timer] of timerSignatures) {
              yield* schedulePrFaultGraceTimer({
                threadId: thread.id,
                prKey,
                faultSignature: timer.faultSignature,
                headSha: timer.headSha,
                observedRunId: thread.latestRunId,
              });
            }
          }
          return;
        }
        const prs = event.pullRequests.map((pr) => `${pr.repository}#${pr.number}`).join(", ");
        if (event.outcome === "completed") {
          const escalationInput = {
            kind: "milestone_ready" as const,
            targetThreadId: thread.id,
            targetTitle: thread.title,
            summary: event.summary.trim() || `Watched pull request ready on "${thread.title}"`,
            detail: prs.length === 0 ? null : prs,
            dedupeKey: `${String(thread.id)}\0milestone_ready\0${event.id}`,
          };
          yield* recordMilestoneEscalationDurable(lane, escalationInput);
          return;
        }
        if (event.outcome === "failed") {
          recordThreadFaultSummary(
            thread.id,
            `PR ${prs || "watch"}: ${event.summary.trim() || "CI or review checks failed"}`,
          );
        }
        if (!settings.botAutoRemediate) {
          const matchedLink =
            event.pullRequests.length > 0
              ? visibleThreadPullRequests(threadPullRequestsOf(thread)).find((candidate) =>
                  threadPullRequestKeysEqual(candidate, event.pullRequests[0]!),
                )
              : undefined;
          const firstPrKey = event.pullRequests[0];
          const prRefText =
            matchedLink !== undefined
              ? `${matchedLink.repository}#${matchedLink.number}`
              : firstPrKey !== undefined
                ? `${firstPrKey.repository}#${firstPrKey.number}`
                : undefined;
          const matchedFaults =
            matchedLink === undefined ? [] : extractOpenPullRequestFaults(matchedLink);
          const eventDetail = event.summary.trim();
          yield* lane
            .recordEscalation({
              kind: "lane_attention",
              targetThreadId: thread.id,
              targetTitle: thread.title,
              summary: eventDetail || `Watched pull request update on "${thread.title}"`,
              detail: prs.length === 0 ? null : prs,
              dedupeKey: `${String(thread.id)}\0pr_attention\0${event.id}`,
              laneAttention: {
                reason: "pr_attention",
                ...(prRefText ? { prRef: TrimmedNonEmptyString.make(prRefText) } : {}),
                ...(matchedLink?.url ? { prUrl: TrimmedNonEmptyString.make(matchedLink.url) } : {}),
                ...(matchedLink !== undefined
                  ? { prNumber: matchedLink.number }
                  : firstPrKey !== undefined
                    ? { prNumber: firstPrKey.number }
                    : {}),
                ...(matchedFaults.length > 0 ? { prFaults: [...matchedFaults] } : {}),
                ...(eventDetail.length > 0 ? { detail: eventDetail } : {}),
              },
            })
            .pipe(Effect.ignore);
          return;
        }
        yield* scheduleLaneWake({ event, thread }, scope);
        return;
      }

      if (event.type === "thread.run_settled" && event.outcome === "failed") {
        const failedDetail = [
          thread.lastError?.trim(),
          thread.lastErrorClass ? `[${thread.lastErrorClass}]` : undefined,
        ]
          .filter((part): part is string => part !== undefined && part.length > 0)
          .join(" ");
        recordThreadFaultSummary(thread.id, failedDetail);
        if (Option.isSome(watchdog)) {
          if (yield* watchdog.value.isCircuitOpen(thread.id)) return;
          if (yield* watchdog.value.isMuted(thread.id)) return;
        }
        if (!settings.botAutoRemediate) {
          const errorDetail = thread.lastError?.trim() || undefined;
          yield* lane
            .recordEscalation({
              kind: "lane_attention",
              targetThreadId: thread.id,
              targetTitle: thread.title,
              summary: `Run failed on "${thread.title}"`,
              detail: String(event.runId),
              dedupeKey: `${String(thread.id)}\0failed_run\0${String(event.runId)}`,
              laneAttention: {
                reason: "run_failed",
                ...(errorDetail === undefined ? {} : { detail: errorDetail }),
              },
            })
            .pipe(Effect.ignore);
          return;
        }
        yield* loadPrFaultState();
        const dedupeKey = failedRunDedupeKey(thread.id, event.runId);
        if (!tryReserveFailedRunWake(dedupeKey)) return;
        const failedRunFields = () => ({
          ...failedRunWakeHooks(dedupeKey),
          validateFinalTargetShell: makeFailedRunFinalTargetValidator(event.runId, dedupeKey),
          failedRunId: event.runId,
        });
        if (Option.isSome(watchdog)) {
          yield* scheduleLaneWake({ event, thread, ...failedRunFields() }, scope);
          return;
        }
        const nextCount = (failureWakeCounts.get(thread.id) ?? 0) + 1;
        failureWakeCounts.set(thread.id, nextCount);
        if (nextCount > ESCALATION_FAILURE_WAKE) {
          yield* markFailedRunWakeHandled(dedupeKey);
          return;
        }
        if (nextCount === ESCALATION_FAILURE_WAKE) {
          failureCircuitEscalated.add(thread.id);
          yield* lane
            .recordEscalation({
              kind: "watchdog_circuit_open",
              targetThreadId: thread.id,
              targetTitle: thread.title,
              summary: `Auto-remediation retry limit reached on "${thread.title}"`,
              detail: String(event.runId),
              dedupeKey: `${String(thread.id)}\0watchdog_circuit_open\0${String(event.runId)}`,
            })
            .pipe(Effect.ignore);
          yield* queueRouterWake({ event, thread, escalation: true, ...failedRunFields() }, scope);
          return;
        }
        yield* scheduleLaneWake({ event, thread, ...failedRunFields() }, scope);
        return;
      }
      return;
    }

    if (event.type === "pr.watch_wake") {
      if (event.outcome === "failed") {
        const prs = event.pullRequests.map((pr) => `${pr.repository}#${pr.number}`).join(", ");
        recordThreadFaultSummary(
          thread.id,
          `PR ${prs || "watch"}: ${event.summary.trim() || "CI or review checks failed"}`,
        );
      }
      if (!event.watchEnded || event.outcome === "completed") return;
    }
    let escalation = false;
    let failedRunFields: Pick<
      PendingWakeItem,
      "onDelivered" | "onDropped" | "validateFinalTargetShell" | "failedRunId"
    > = {};
    if (event.type === "thread.run_settled" && event.outcome === "failed") {
      const failedDetail = [
        thread.lastError?.trim(),
        thread.lastErrorClass ? `[${thread.lastErrorClass}]` : undefined,
      ]
        .filter((part): part is string => part !== undefined && part.length > 0)
        .join(" ");
      recordThreadFaultSummary(thread.id, failedDetail);
      if (Option.isSome(watchdog)) {
        if (yield* watchdog.value.isCircuitOpen(thread.id)) return;
        if (yield* watchdog.value.isMuted(thread.id)) return;
      }
      yield* loadPrFaultState();
      const dedupeKey = failedRunDedupeKey(thread.id, event.runId);
      if (!tryReserveFailedRunWake(dedupeKey)) return;
      failedRunFields = {
        ...failedRunWakeHooks(dedupeKey),
        validateFinalTargetShell: makeFailedRunFinalTargetValidator(event.runId, dedupeKey),
        failedRunId: event.runId,
      };
      if (Option.isNone(watchdog)) {
        const nextCount = (failureWakeCounts.get(thread.id) ?? 0) + 1;
        failureWakeCounts.set(thread.id, nextCount);
        if (nextCount > ESCALATION_FAILURE_WAKE) {
          yield* markFailedRunWakeHandled(dedupeKey);
          return;
        }
        if (nextCount === ESCALATION_FAILURE_WAKE) {
          escalation = true;
        }
      }
    }

    yield* queueRouterWake(
      {
        event,
        thread,
        escalation,
        ...failedRunFields,
      },
      scope,
    );
  });

  const ensureBotThreadId = Effect.fnUntraced(function* (settings: ServerSettingsType) {
    let botThreadId = settings.botThreadId;
    if (botThreadId !== null) {
      const botShell = yield* projections
        .getThreadShell(botThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (botShell === null || botShell.deletedAt !== null || botShell.archivedAt !== null) {
        const ensured = yield* botService.ensure({}).pipe(Effect.orElseSucceed(() => null));
        botThreadId = ensured?.threadId ?? null;
      }
    } else {
      const ensured = yield* botService.ensure({}).pipe(Effect.orElseSucceed(() => null));
      botThreadId = ensured?.threadId ?? null;
    }
    return botThreadId;
  });

  const autoWatchThread = Effect.fnUntraced(function* (
    sourceThreadId: ThreadId,
    fallbackSettings: ServerSettingsType,
  ) {
    const latestSettings = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => fallbackSettings),
    );
    const alreadyWatched = latestSettings.botWatchedThreadIds.includes(sourceThreadId);
    const wasExcluded = latestSettings.botExcludedThreadIds.includes(sourceThreadId);
    if (alreadyWatched && !wasExcluded) return latestSettings;
    rememberRecentWatchReconcile(sourceThreadId, DateTime.toEpochMillis(yield* DateTime.now));
    const mutate = (current: {
      readonly botWatchedThreadIds: ReadonlyArray<ThreadId>;
      readonly botExcludedThreadIds: ReadonlyArray<ThreadId>;
    }) => {
      const watched = current.botWatchedThreadIds.includes(sourceThreadId);
      const excluded = current.botExcludedThreadIds.includes(sourceThreadId);
      if (watched && !excluded) return null;
      return {
        botWatchedThreadIds: watched
          ? [...current.botWatchedThreadIds]
          : [...current.botWatchedThreadIds, sourceThreadId],
        botExcludedThreadIds: current.botExcludedThreadIds.filter((id) => id !== sourceThreadId),
      };
    };
    const logFailure = (cause: Cause.Cause<unknown>) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("Bot mention auto-watch update failed", {
            sourceThreadId,
            cause,
          });
    const updateBotSupervisionLists = readOptionalServiceMember(
      () => serverSettings.updateBotSupervisionLists,
    );
    if (
      updateBotSupervisionLists !== null &&
      typeof updateBotSupervisionLists === "function" &&
      !Effect.isEffect(updateBotSupervisionLists)
    ) {
      return yield* updateBotSupervisionLists(mutate).pipe(
        Effect.catchCause((cause) => logFailure(cause).pipe(Effect.as(latestSettings))),
      );
    }
    const patch = mutate({
      botWatchedThreadIds: latestSettings.botWatchedThreadIds,
      botExcludedThreadIds: latestSettings.botExcludedThreadIds,
    });
    if (patch === null) return latestSettings;
    return yield* serverSettings
      .updateSettings(patch)
      .pipe(Effect.catchCause((cause) => logFailure(cause).pipe(Effect.as(latestSettings))));
  });

  const isMentionSourceEligible = (
    thread: OrchestrationV2ThreadShell | null,
  ): thread is OrchestrationV2ThreadShell =>
    thread !== null &&
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    thread.handoff?.state !== "departing" &&
    thread.handoff?.state !== "departed" &&
    thread.lineage.relationshipToParent !== "subagent" &&
    thread.lineage.sideChat !== true;

  const readShellChecked = (threadId: ThreadId) =>
    projections.getThreadShell(threadId).pipe(
      Effect.map((shell) => ({ ok: true as const, shell })),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed({ ok: false as const }),
      ),
    );

  const recordCreatedRunForDispatch = Effect.fnUntraced(function* (
    event: Extract<OrchestrationV2DomainEvent, { readonly type: "run.created" }>,
  ) {
    if (isSilentIdleCompactionRun(event.payload)) return;
    if (activeDispatchRunChangedSinks.size === 0) return;
    const runId = event.payload.id;
    const ordinal = eventRunOrdinal(event);
    const shellRead = yield* readShellChecked(event.threadId);
    if (
      shellRead.ok &&
      shellRead.shell !== null &&
      shellRead.shell.activeRunId !== runId &&
      shellRead.shell.latestRunId !== null &&
      shellRead.shell.latestRunId !== runId &&
      !isRunNewerThan(runId, shellRead.shell.latestRunId, ordinal)
    ) {
      return;
    }
    recordDispatchRunChanged(event.threadId, runId, ordinal);
  });

  // Untraced: runs for every domain event; returns immediately for streaming/irrelevant events.
  const handleDomainEvent = Effect.fnUntraced(function* (
    event: OrchestrationV2DomainEvent,
    scope: Scope.Scope,
  ) {
    if (event.type === "run.created") {
      yield* recordCreatedRunForDispatch(event);
    }
    if (event.type === "message.updated" && event.payload.role === "user") {
      const source = event.payload.notification?.source;
      if (
        source?.kind === "monitor" &&
        source.completedRuns !== undefined &&
        source.completedRuns.length > 0
      ) {
        for (const stamp of source.completedRuns) {
          rememberCompletedWakeReceiver(stamp.threadId, event.threadId);
        }
        return;
      }
    }
    if (event.type === "run.created" || event.type === "run.updated") {
      const routerSettings = yield* serverSettings.getSettings.pipe(
        Effect.orElseSucceed(() => null),
      );
      const trackedMention = pendingMentionWakes.get(event.payload.userMessageId);
      const isBotRouterThread =
        (routerSettings?.botThreadId != null && event.threadId === routerSettings.botThreadId) ||
        (trackedMention !== undefined && trackedMention.botThreadId === event.threadId);
      if (isBotRouterThread) {
        if (
          ACTIVE_RUN_STATUSES.has(event.payload.status) &&
          !isSilentIdleCompactionRun(event.payload)
        ) {
          activeBotRun = {
            botThreadId: event.threadId,
            runId: event.payload.id,
            userMessageId: event.payload.userMessageId,
            startedAtMs:
              activeBotRun !== null && activeBotRun.runId === event.payload.id
                ? activeBotRun.startedAtMs
                : event.payload.startedAt !== null
                  ? DateTime.toEpochMillis(event.payload.startedAt)
                  : DateTime.toEpochMillis(event.occurredAt),
          };
          if (trackedMention?.botThreadId === event.threadId) {
            trackedMention.activeOrQueued = true;
          }
        }
        if (
          event.type === "run.updated" &&
          !ACTIVE_RUN_STATUSES.has(event.payload.status) &&
          event.payload.status !== "queued"
        ) {
          if (activeBotRun?.runId === event.payload.id) {
            activeBotRun = null;
          }
          // Non-blocking background Perception Gate capture on completed Router Bot turns.
          // A completed run emits follow-up `run.updated` events (e.g. post-turn checkpoint
          // capture), so claim each `(threadId, runId)` once before forking.
          if (
            event.payload.status === "completed" &&
            !isSilentIdleCompactionRun(event.payload) &&
            Option.isSome(memoryEvolution)
          ) {
            const botThreadId = event.threadId;
            const completedRunId = event.payload.id;
            const captureKey = `${String(botThreadId)}\0${String(completedRunId)}`;
            if (!capturedTurnRunKeys.has(captureKey)) {
              rememberCapturedTurnRunKey(captureKey);
              const userMessageId = event.payload.userMessageId;
              const mentionTargetThreadId = trackedMention?.targetThreadId;
              yield* Effect.gen(function* () {
                const records = yield* projections
                  .getThreadRecords(botThreadId, ["messages"], { recentMessageLimit: 8 })
                  .pipe(Effect.orElseSucceed(() => null));
                if (records === null) {
                  capturedTurnRunKeys.delete(captureKey);
                  return;
                }
                const userMessage = records.messages.find((m) => m.id === userMessageId);
                const assistantMessages = records.messages
                  .filter((m) => m.role === "assistant")
                  .toSorted(
                    (a, b) =>
                      DateTime.toEpochMillis(b.createdAt) - DateTime.toEpochMillis(a.createdAt),
                  );
                const userText = userMessage?.text.trim() ?? "";
                const assistantText = assistantMessages[0]?.text.trim() ?? "";
                if (userText.length === 0 && assistantText.length === 0) return;
                const inferredProjectId = yield* inferConversationProjectId({
                  botThreadId,
                  mentionTargetThreadId,
                  userText,
                  assistantText,
                });
                yield* memoryEvolution.value.captureFromConversation({
                  threadId: botThreadId,
                  runId: completedRunId,
                  userText,
                  assistantText,
                  ...(inferredProjectId !== undefined ? { projectId: inferredProjectId } : {}),
                  reason: "turn_end",
                });
              }).pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.interrupt
                    : Effect.sync(() => {
                        capturedTurnRunKeys.delete(captureKey);
                      }).pipe(
                        Effect.andThen(
                          Effect.logWarning("Bot memory turn capture failed", {
                            threadId: botThreadId,
                            runId: completedRunId,
                            cause,
                          }),
                        ),
                      ),
                ),
                Effect.forkIn(scope),
                Effect.asVoid,
              );
            }
          }
          if (
            Option.isSome(laneService) &&
            routerSettings?.botEnabled === true &&
            routerSettings.botThreadId != null &&
            event.threadId === routerSettings.botThreadId &&
            !isSilentIdleCompactionRun(event.payload)
          ) {
            yield* laneService.value.notifyOverviewChanged().pipe(Effect.ignore);
          }
          if (trackedMention?.botThreadId === event.threadId) {
            if (event.payload.status === "completed") {
              pendingMentionWakes.delete(event.payload.userMessageId);
              rememberCompletedMentionWakeMessageId(event.payload.userMessageId);
              if (Option.isSome(laneService)) {
                yield* laneService.value
                  .resolveInboxItems({
                    targetThreadId: trackedMention.targetThreadId,
                    kinds: ["mention"],
                    dedupeKey: trackedMention.dedupeKey,
                  })
                  .pipe(Effect.ignore);
              }
            } else {
              trackedMention.activeOrQueued = false;
            }
          }
        }
        return;
      }
      if (!isBotLaneThreadId(event.threadId)) {
        const isActiveRunEvent =
          (event.type === "run.created" || ACTIVE_RUN_STATUSES.has(event.payload.status)) &&
          !isSilentIdleCompactionRun(event.payload);
        const activeRunId = event.runId ?? event.payload.id;
        const activeRunOrdinal = eventRunOrdinal(event);
        const retryEntry = isActiveRunEvent
          ? completedRunRetryEpochs.get(event.threadId)
          : undefined;
        const heldEntry = isActiveRunEvent
          ? heldCompletedRunMilestones.get(event.threadId)
          : undefined;
        const isRunEventStaleAgainstShell = (
          shellRead:
            | { readonly ok: true; readonly shell: OrchestrationV2ThreadShell | null }
            | { readonly ok: false },
        ): boolean =>
          !shellRead.ok
            ? true
            : shellRead.shell === null
              ? false
              : shellRead.shell.activeRunId === activeRunId ||
                  shellRead.shell.latestRunId === null ||
                  shellRead.shell.latestRunId === activeRunId
                ? false
                : isRunOlderThan(activeRunId, shellRead.shell.latestRunId, activeRunOrdinal) ||
                  (event.type === "run.updated" &&
                    shellRead.shell.activeRunId === null &&
                    parseRunOrdinal(shellRead.shell.latestRunId) !== undefined &&
                    !isRunNewerThan(activeRunId, shellRead.shell.latestRunId, activeRunOrdinal));
        const activeRunShellRead = isActiveRunEvent
          ? yield* readShellChecked(event.threadId)
          : null;
        const isStaleDelayedActiveRunEvent =
          activeRunShellRead === null ? false : isRunEventStaleAgainstShell(activeRunShellRead);
        let staleForInboxClear = isStaleDelayedActiveRunEvent;
        if (isActiveRunEvent) {
          const runId = activeRunId;
          const hasPrFaultTracking = threadHasPrFaultTracking(event.threadId);
          if (
            hasPrFaultTracking ||
            (retryEntry !== undefined && retryEntry.runId !== runId) ||
            (heldEntry !== undefined && heldEntry.runId !== runId)
          ) {
            const shellRead = activeRunShellRead!;
            const currentHeld = heldCompletedRunMilestones.get(event.threadId);
            if (
              currentHeld !== undefined &&
              heldEntry !== undefined &&
              currentHeld === heldEntry &&
              currentHeld.runId !== runId &&
              !isRunOlderThan(runId, currentHeld.runId, activeRunOrdinal) &&
              shellRead.ok &&
              (shellRead.shell === null ||
                isRunCompletionSuperseded(shellRead.shell, currentHeld.runId) ||
                shellRead.shell.latestRunId !== currentHeld.runId)
            ) {
              heldCompletedRunMilestones.delete(event.threadId);
            }
            if (
              hasPrFaultTracking &&
              shellRead.ok &&
              (shellRead.shell === null || isThreadActivelyRunning(shellRead.shell))
            ) {
              bumpThreadPrFaultEpochs(event.threadId);
              yield* cancelThreadPrFaultGraceTimers(event.threadId);
            }
            const currentRetry = completedRunRetryEpochs.get(event.threadId);
            if (
              currentRetry !== undefined &&
              retryEntry !== undefined &&
              currentRetry.epoch === retryEntry.epoch &&
              currentRetry.runId !== runId &&
              !isRunOlderThan(runId, currentRetry.runId, activeRunOrdinal) &&
              shellRead.ok &&
              (shellRead.shell === null ||
                isThreadActivelyRunning(shellRead.shell) ||
                shellRead.shell.latestRunId !== currentRetry.runId)
            ) {
              yield* cancelCompletedRunRetry(event.threadId);
            }
          }
          if (!isStaleDelayedActiveRunEvent) {
            if (decisionInspectionEpochs.get(event.threadId)?.runId !== runId) {
              yield* cancelDecisionInspection(event.threadId);
            }
            const didCheckReceivers = yield* cancelStaleQueuedCompletedWakes({
              targetThreadId: event.threadId,
              keepRunId: runId,
            });
            if (
              didCheckReceivers &&
              ACTIVE_RUN_STATUSES.has(event.payload.status) &&
              Option.isSome(laneService)
            ) {
              const postCancelShellRead = yield* readShellChecked(event.threadId);
              staleForInboxClear = isRunEventStaleAgainstShell(postCancelShellRead);
            }
          }
        }
        if (
          ACTIVE_RUN_STATUSES.has(event.payload.status) &&
          !isSilentIdleCompactionRun(event.payload)
        ) {
          if (Option.isSome(laneService) && !staleForInboxClear) {
            const runId = typeof event.payload.id === "string" ? event.payload.id : undefined;
            yield* laneService.value
              .resolveInboxItems({
                targetThreadId: event.threadId,
                kinds: ["milestone_ready"],
                ...(runId === undefined ? {} : { excludeDetail: runId }),
              })
              .pipe(Effect.ignore);
            yield* laneService.value
              .resolveInboxItems({
                targetThreadId: event.threadId,
                kinds: ["decision_needed"],
                ...(runId === undefined
                  ? {}
                  : { excludeDedupeKeys: [botDecisionRunDedupeKey(event.threadId, runId)] }),
              })
              .pipe(Effect.ignore);
            yield* laneService.value
              .resolveInboxItems({
                targetThreadId: event.threadId,
                kinds: ["lane_attention"],
                excludeDedupeKeyPrefixes: prFaultCardDedupeKeyPrefixes(event.threadId),
                ...(runId === undefined
                  ? {}
                  : {
                      excludeDetail: runId,
                      excludeDedupeKeys: [
                        `${String(event.threadId)}\0lane_blocker\0${runId}`,
                        `${String(event.threadId)}\0lane_cycle_limit\0${runId}`,
                      ],
                    }),
              })
              .pipe(Effect.ignore);
          }
        } else if (
          event.type === "run.updated" &&
          !ACTIVE_RUN_STATUSES.has(event.payload.status) &&
          !isSilentIdleCompactionRun(event.payload)
        ) {
          const held =
            event.payload.delegatedCompletion?.delivery === null
              ? heldCompletedRunMilestones.get(event.threadId)
              : undefined;
          const shouldReconcileStoppedWatches =
            Option.isSome(pullRequestWatches) &&
            (event.payload.status === "rolled_back" ||
              (event.payload.status === "cancelled" && event.payload.startedAt !== null));
          if (held !== undefined || shouldReconcileStoppedWatches) {
            const [settings, thread] = yield* Effect.all([
              serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null)),
              projections.getThreadShell(event.threadId).pipe(Effect.orElseSucceed(() => null)),
            ]);
            if (held !== undefined) {
              if (
                !isCompletedRunTargetEligible(thread, settings) ||
                isRunCompletionSuperseded(thread, held.runId)
              ) {
                if (heldCompletedRunMilestones.get(event.threadId)?.runId === held.runId) {
                  heldCompletedRunMilestones.delete(event.threadId);
                }
              } else if (
                !isRunCompletionSupersededOrHeld(thread, held.runId) &&
                heldCompletedRunMilestones.get(event.threadId)?.runId === held.runId
              ) {
                heldCompletedRunMilestones.delete(event.threadId);
                yield* deliverCompletedRunWake(held, thread, scope, settings);
              } else if (
                isRunCompletionHeldOnlyByPullRequestWatch(thread, held.runId) &&
                heldCompletedRunMilestones.get(event.threadId)?.runId === held.runId
              ) {
                heldCompletedRunMilestones.delete(event.threadId);
                yield* recheckHeldCompletionPullRequestFaults(held, scope);
              }
            }
            if (
              shouldReconcileStoppedWatches &&
              isCompletedRunTargetEligible(thread, settings) &&
              !isThreadActivelyRunning(thread) &&
              thread.status !== "interrupted" &&
              !(yield* isTargetThreadStopped(event.threadId, thread))
            ) {
              const merged = yield* readMergedVisiblePullRequestsForThread(event.threadId, thread);
              if (merged.ok) {
                for (const link of merged.visibleLinks) {
                  if (isAutoWatchableOpenPullRequest(link)) {
                    const prKey = threadPullRequestKeyOf(link);
                    yield* schedulePullRequestWatch(
                      thread,
                      link,
                      scope,
                      merged.watchOwnerThreadIdByPrKey.get(prKey) ?? thread.id,
                    );
                  }
                }
              }
            }
          }
        }
      }
      return;
    }

    if (
      event.type === "thread.pull-request-synced" ||
      event.type === "thread.pull-request-link-updated"
    ) {
      const updatedLink: ThreadPullRequestLink | null =
        event.type === "thread.pull-request-link-updated" ? event.payload : null;
      const targetThreadId = isBotLaneThreadId(event.threadId)
        ? (botLaneTargetThreadId(event.threadId) ?? event.threadId)
        : event.threadId;
      const isTerminalPullRequest = (link: ThreadPullRequestLink) =>
        link.snapshot?.state === "merged" || link.snapshot?.state === "closed";
      const laneThreadId = botLaneThreadIdFor(targetThreadId);
      let visibleLinks: ReadonlyArray<ThreadPullRequestLink>;
      let canTrustAllTerminal = false;
      let otherSideReadFailed = false;
      let targetShellForOpen: OrchestrationV2ThreadShell | null = null;
      let watchOwnerThreadIdByPrKey: ReadonlyMap<string, ThreadId> = new Map();

      if (event.type === "thread.pull-request-synced") {
        const eventSideVisible = visibleThreadPullRequests(threadPullRequestsOf(event.payload));
        const readingLaneSide = event.threadId === laneThreadId;
        const targetRead = yield* readShellChecked(targetThreadId);
        const otherRead = readingLaneSide ? targetRead : yield* readShellChecked(laneThreadId);
        otherSideReadFailed = !otherRead.ok;
        if (readingLaneSide) {
          targetShellForOpen = targetRead.ok ? targetRead.shell : null;
        } else if (targetRead.ok && targetRead.shell !== null) {
          targetShellForOpen = overlaySyncedPullRequestShell(targetRead.shell, event.payload);
        }
        let targetVisible: ReadonlyArray<ThreadPullRequestLink>;
        if (!otherRead.ok || (readingLaneSide && otherRead.shell === null)) {
          visibleLinks = eventSideVisible;
          targetVisible = readingLaneSide ? [] : eventSideVisible;
        } else {
          const otherVisible =
            otherRead.shell === null
              ? []
              : visibleThreadPullRequests(threadPullRequestsOf(otherRead.shell));
          visibleLinks = mergeVisiblePullRequests(eventSideVisible, otherVisible);
          targetVisible = readingLaneSide ? otherVisible : eventSideVisible;
          canTrustAllTerminal = true;
        }
        watchOwnerThreadIdByPrKey = watchOwnerThreadIdByPrKeyFor(
          targetThreadId,
          targetVisible,
          visibleLinks,
        );
      } else {
        const link = updatedLink;
        if (link === null) return;
        const targetRead = yield* readShellChecked(targetThreadId);
        const laneRead = yield* readShellChecked(laneThreadId);
        if (!targetRead.ok || !laneRead.ok || targetRead.shell === null) {
          visibleLinks = [];
          if (isTerminalPullRequest(link)) {
            if (Option.isSome(laneService)) {
              yield* laneService.value
                .resolveInboxItems({
                  targetThreadId,
                  kinds: ["milestone_ready"],
                  dedupeKeyPrefixes: [`${String(targetThreadId)}\0milestone_ready\0`],
                  terminalPullRequestRefs: [`${link.repository}#${link.number}`],
                })
                .pipe(Effect.ignore);
            }
            yield* clearTerminalPullRequestFaults(targetThreadId, link);
          } else if (isExplicitlyUnwatchedPullRequest(link)) {
            yield* clearTerminalPullRequestFaults(targetThreadId, link);
          }
          return;
        }
        targetShellForOpen = targetRead.shell;
        const targetExisting = threadPullRequestsOf(targetRead.shell);
        const laneExisting = laneRead.shell === null ? [] : threadPullRequestsOf(laneRead.shell);
        const targetIsEventSide = event.threadId === targetThreadId;
        const eventSideList = applyLinkUpdateToList(
          targetIsEventSide ? targetExisting : laneExisting,
          link,
        );
        const otherSideList = targetIsEventSide ? laneExisting : targetExisting;
        const eventSideVisible = visibleThreadPullRequests(eventSideList);
        const otherSideVisible = visibleThreadPullRequests(otherSideList);
        visibleLinks = mergeVisiblePullRequests(eventSideVisible, otherSideVisible);
        const targetVisible = targetIsEventSide ? eventSideVisible : otherSideVisible;
        watchOwnerThreadIdByPrKey = watchOwnerThreadIdByPrKeyFor(
          targetThreadId,
          targetVisible,
          visibleLinks,
        );
        canTrustAllTerminal = true;
      }

      const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (settings?.botThreadId === targetThreadId) return;
      if (canTrustAllTerminal) {
        yield* clearVanishedPullRequestFaults(targetThreadId, visibleLinks);
      }
      for (const link of visibleLinks) {
        if (isExplicitlyUnwatchedPullRequest(link)) {
          yield* clearTerminalPullRequestFaults(targetThreadId, link);
        }
      }
      if (!otherSideReadFailed && targetShellForOpen !== null && settings !== null) {
        yield* handleOpenPullRequestSync({
          targetThreadId,
          targetShell: targetShellForOpen,
          visibleLinks,
          settings,
          scope,
          watchOwnerThreadIdByPrKey,
        });
        if (
          canTrustAllTerminal &&
          !visibleLinks.some(
            (link) => link.watch !== undefined || link.snapshot?.state === "open",
          ) &&
          (targetShellForOpen.archivedAt !== null || isSettledThreadShell(targetShellForOpen))
        ) {
          const lifecycleHint = targetShellForOpen.archivedAt !== null ? "archived" : "settled";
          yield* maybePruneWatchedThread(targetThreadId, lifecycleHint, visibleLinks);
        }
      }

      const terminalLinks = visibleLinks.filter(isTerminalPullRequest);
      if (
        canTrustAllTerminal &&
        (visibleLinks.length === 0 || terminalLinks.length < visibleLinks.length)
      ) {
        lastAllTerminalPullRequestsByThread.delete(targetThreadId);
      }
      if (terminalLinks.length === 0) return;
      for (const link of terminalLinks) {
        yield* clearTerminalPullRequestFaults(targetThreadId, link);
      }
      if (Option.isNone(laneService)) return;
      if (
        canTrustAllTerminal &&
        visibleLinks.length > 0 &&
        terminalLinks.length === visibleLinks.length
      ) {
        const terminalSignature = visibleLinks
          .map(
            (link) =>
              `${link.host.toLowerCase()}/${link.repository.toLowerCase()}#${link.number}:${link.snapshot?.state ?? ""}`,
          )
          .toSorted()
          .join("|");
        const previousSignature = lastAllTerminalPullRequestsByThread.get(targetThreadId);
        rememberLastAllTerminalPullRequests(targetThreadId, terminalSignature);
        if (previousSignature === terminalSignature) {
          // A repeat sync of an already-terminal PR set is not a new transition: keep lane
          // blockers reported after the PR closed and only sweep stale PR-watch milestone cards.
          yield* laneService.value
            .resolveInboxItems({
              targetThreadId,
              kinds: ["milestone_ready"],
              dedupeKeyPrefixes: [`${String(targetThreadId)}\0milestone_ready\0`],
              terminalPullRequestRefs: terminalLinks.map(
                (link) => `${link.repository}#${link.number}`,
              ),
            })
            .pipe(Effect.ignore);
        } else {
          yield* laneService.value
            .resolveInboxItems({
              targetThreadId,
              kinds: ["milestone_ready"],
            })
            .pipe(Effect.ignore);
          yield* laneService.value
            .resolveInboxItems({
              targetThreadId,
              kinds: ["lane_attention"],
              createdAtOrBeforeMs: DateTime.toEpochMillis(event.occurredAt),
            })
            .pipe(Effect.ignore);
        }
      } else {
        yield* laneService.value
          .resolveInboxItems({
            targetThreadId,
            kinds: ["milestone_ready"],
            dedupeKeyPrefixes: [`${String(targetThreadId)}\0milestone_ready\0`],
            terminalPullRequestRefs: terminalLinks.map(
              (link) => `${link.repository}#${link.number}`,
            ),
          })
          .pipe(Effect.ignore);
      }
      return;
    }

    if (
      event.type === "plan.updated" &&
      !isBotLaneThreadId(event.threadId) &&
      event.payload.kind === "proposed_plan" &&
      event.payload.status !== "active" &&
      Option.isSome(laneService)
    ) {
      yield* laneService.value
        .resolveInboxItems({
          targetThreadId: event.threadId,
          kinds: ["decision_needed"],
          dedupeKey: botDecisionPlanDedupeKey(event.threadId, event.payload.id),
        })
        .pipe(Effect.ignore);
      return;
    }

    if (
      event.type === "thread.archived" ||
      event.type === "thread.deleted" ||
      event.type === "thread.settled"
    ) {
      if (event.type === "thread.archived" || event.type === "thread.settled") {
        const latestShellRead = yield* readShellChecked(event.threadId);
        if (!latestShellRead.ok) return;
        const latestShell = latestShellRead.shell;
        if (
          latestShell !== null &&
          latestShell.deletedAt === null &&
          latestShell.archivedAt === null &&
          !isSettledThreadShell(latestShell)
        ) {
          return;
        }
      }
      if (event.type === "thread.deleted") {
        lastAllTerminalPullRequestsByThread.delete(event.threadId);
        deleteThreadPrFaultEpochs(event.threadId);
      }
      for (const sink of activeDispatchInvalidationSinks) sink.add(event.threadId);
      if (!isBotLaneThreadId(event.threadId)) {
        const droppedLaneItems = pendingLaneWakes.get(event.threadId) ?? [];
        for (const item of droppedLaneItems) item.onDropped?.();
        pendingLaneWakes.delete(event.threadId);
        const droppedWakeItems = pendingWakes.filter((item) => item.thread.id === event.threadId);
        for (const item of droppedWakeItems) item.onDropped?.();
        pendingWakes = pendingWakes.filter((item) => item.thread.id !== event.threadId);
        releasePrFaultPendingDispatchesForThread(event.threadId);
        failureWakeCounts.delete(event.threadId);
        failureCircuitEscalated.delete(event.threadId);
        lastFaultSummaryByThread.delete(event.threadId);
        resetLaneCompletionWakeCount(event.threadId);
        heldCompletedRunMilestones.delete(event.threadId);
        yield* cancelCompletedRunRetry(event.threadId);
        yield* cancelDecisionInspection(event.threadId);
        for (const [wakeMessageId, wake] of pendingMentionWakes) {
          if (wake.targetThreadId === event.threadId) pendingMentionWakes.delete(wakeMessageId);
        }
        yield* cancelStaleQueuedCompletedWakes({ targetThreadId: event.threadId });
        yield* clearThreadPrFaultState(event.threadId);
        yield* clearCompletedDeliveryWake(event.threadId);
        yield* clearLocalDeliveryDeferralSafe(event.threadId);
        const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
        if (Option.isSome(laneService) && settings?.botThreadId !== event.threadId) {
          yield* laneService.value
            .resolveInboxItems({
              targetThreadId: event.threadId,
              kinds: SUPERVISION_THREAD_INBOX_KINDS,
            })
            .pipe(Effect.ignore);
        }
        if (
          settings !== null &&
          event.threadId !== settings.botThreadId &&
          settings.botWatchedThreadIds.includes(event.threadId)
        ) {
          const lifecycleHint =
            event.type === "thread.deleted"
              ? "deleted"
              : event.type === "thread.archived"
                ? "archived"
                : "settled";
          yield* maybePruneWatchedThread(event.threadId, lifecycleHint);
        }
        if (event.type === "thread.deleted") {
          completedRunRetryEpochs.delete(event.threadId);
        }
      }
      return;
    }

    if (
      event.type === "message.updated" &&
      event.payload.role === "assistant" &&
      !event.payload.streaming &&
      event.payload.notification === undefined &&
      event.payload.workflowScript !== true &&
      event.payload.text.trim().length > 0 &&
      Option.isSome(laneService)
    ) {
      const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (
        settings?.botEnabled === true &&
        settings.botThreadId !== null &&
        event.threadId === settings.botThreadId
      ) {
        yield* laneService.value.notifyOverviewChanged().pipe(Effect.ignore);
      }
      return;
    }

    if (
      event.type === "message.updated" &&
      event.payload.role === "user" &&
      event.payload.createdBy === "agent" &&
      !event.payload.streaming &&
      event.payload.notification === undefined &&
      event.payload.senderThreadId !== undefined &&
      !isBotLaneThreadId(event.payload.senderThreadId)
    ) {
      const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (
        settings?.botThreadId != null &&
        event.payload.senderThreadId === settings.botThreadId &&
        event.threadId !== settings.botThreadId
      ) {
        const targetThreadId = isBotLaneThreadId(event.threadId)
          ? (botLaneTargetThreadId(event.threadId) ?? event.threadId)
          : event.threadId;
        failureWakeCounts.delete(targetThreadId);
        resetLaneCompletionWakeCount(targetThreadId);
        if (yield* clearLocalDeliveryDeferralSafe(targetThreadId)) {
          yield* clearCompletedDeliveryWake(targetThreadId);
        }
        if (Option.isSome(laneService)) {
          yield* laneService.value
            .resolveInboxItems({
              targetThreadId,
              kinds: ["lane_attention"],
              excludeDedupeKeyPrefixes: prFaultCardDedupeKeyPrefixes(targetThreadId),
            })
            .pipe(Effect.ignore);
          const activeTracked =
            activeBotRun !== null && activeBotRun.botThreadId === settings.botThreadId
              ? pendingMentionWakes.get(activeBotRun.userMessageId)
              : undefined;
          const queuedOtherDedupeKeys: Array<string> = [];
          for (const entry of pendingMentionWakes.values()) {
            if (
              entry.targetThreadId === targetThreadId &&
              entry.activeOrQueued &&
              (activeTracked === undefined || entry.dedupeKey !== activeTracked.dedupeKey)
            ) {
              queuedOtherDedupeKeys.push(entry.dedupeKey);
            }
          }
          if (activeBotRun !== null && activeBotRun.botThreadId === settings.botThreadId) {
            if (activeTracked !== undefined && activeTracked.targetThreadId === targetThreadId) {
              yield* laneService.value
                .resolveInboxItems({
                  targetThreadId,
                  kinds: ["mention"],
                  dedupeKey: activeTracked.dedupeKey,
                })
                .pipe(Effect.ignore);
              yield* laneService.value
                .resolveInboxItems({
                  targetThreadId,
                  kinds: ["mention"],
                  createdAtOrBeforeMs: activeTracked.recordedAtMs,
                  ...(queuedOtherDedupeKeys.length > 0
                    ? { excludeDedupeKeys: queuedOtherDedupeKeys }
                    : {}),
                })
                .pipe(Effect.ignore);
            } else {
              yield* laneService.value
                .resolveInboxItems({
                  targetThreadId,
                  kinds: ["mention"],
                  createdAtOrBeforeMs: activeBotRun.startedAtMs,
                  ...(queuedOtherDedupeKeys.length > 0
                    ? { excludeDedupeKeys: queuedOtherDedupeKeys }
                    : {}),
                })
                .pipe(Effect.ignore);
            }
          } else {
            yield* laneService.value
              .resolveInboxItems({
                targetThreadId,
                kinds: ["mention"],
                createdAtOrBeforeMs: DateTime.toEpochMillis(event.payload.createdAt),
                ...(queuedOtherDedupeKeys.length > 0
                  ? { excludeDedupeKeys: queuedOtherDedupeKeys }
                  : {}),
              })
              .pipe(Effect.ignore);
          }
        }
      }
      return;
    }

    if (
      event.type !== "message.updated" ||
      event.payload.role !== "user" ||
      event.payload.createdBy !== "user"
    ) {
      return;
    }

    const targetThreadId = isBotLaneThreadId(event.threadId)
      ? (botLaneTargetThreadId(event.threadId) ?? event.threadId)
      : event.threadId;
    failureWakeCounts.delete(targetThreadId);
    if (!event.payload.streaming && event.payload.notification === undefined) {
      resetLaneCompletionWakeCount(targetThreadId);
      yield* cancelDecisionInspection(targetThreadId);
      yield* resetThreadPrFaultEscalations(targetThreadId);
      if (yield* clearLocalDeliveryDeferralSafe(targetThreadId)) {
        yield* clearCompletedDeliveryWake(targetThreadId);
      }
      if (Option.isSome(laneService)) {
        yield* laneService.value
          .resolveInboxItems({
            targetThreadId,
            kinds: ["lane_attention", "decision_needed"],
          })
          .pipe(Effect.ignore);
      }
    }

    // A human message in a supervision lane stays in that lane; the router is not woken.
    if (isBotLaneThreadId(event.threadId)) return;

    if (event.payload.streaming || event.payload.notification !== undefined) {
      return;
    }
    if (notifiedMentionMessageIds.has(event.payload.id)) {
      return;
    }

    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!settings?.botEnabled) return;
    if (settings.botThreadId !== null && event.threadId === settings.botThreadId) return;

    const environmentId = yield* environment.getEnvironmentId;
    if (
      !messageMentionsBot({
        text: event.payload.text,
        context: event.payload.context,
        botName: settings.botName,
        botThreadId: settings.botThreadId,
        environmentId,
      })
    ) {
      return;
    }

    const sourceThread = yield* projections
      .getThreadShell(event.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (!isMentionSourceEligible(sourceThread)) {
      return;
    }

    const botThreadId = yield* ensureBotThreadId(settings);
    if (botThreadId === null || botThreadId === sourceThread.id) {
      return;
    }

    rememberMentionMessageId(event.payload.id);

    const latestSettings = yield* autoWatchThread(sourceThread.id, settings);

    const botDisplayName = effectiveBotName(latestSettings.botName);
    const threadLink = formatThreadLink(
      { environmentId, threadId: sourceThread.id },
      sourceThread.title,
    );
    const excerpt = formatMentionExcerpt(event.payload.text);
    const uuid = yield* random.uuidV4().pipe(Effect.orDie);
    const wakeMessageId = MessageId.make(`message:bot-mention:${botThreadId}:${uuid}`);
    const mentionDedupeKey = `${String(sourceThread.id)}\0mention\0${String(event.payload.id)}`;
    rememberPendingMentionWake(wakeMessageId, {
      targetThreadId: sourceThread.id,
      dedupeKey: mentionDedupeKey,
      botThreadId,
      recordedAtMs: DateTime.toEpochMillis(yield* DateTime.now),
      activeOrQueued: true,
    });
    if (Option.isSome(laneService)) {
      yield* laneService.value
        .recordEscalation({
          kind: "mention",
          targetThreadId: sourceThread.id,
          targetTitle: sourceThread.title,
          summary: `[${botDisplayName} Mentioned] in "${sourceThread.title}"`,
          detail: excerpt.slice(0, 600),
          requestId: null,
          dedupeKey: mentionDedupeKey,
        })
        .pipe(Effect.ignore);
    }
    const text = [
      `[${botDisplayName} Mentioned]`,
      "",
      `The user mentioned you in ${threadLink} (${sourceThread.id}). This thread is now watched.`,
      "",
      "User message excerpt:",
      ...excerpt.split("\n").map((line) => `> ${line}`),
      "",
      "Inspect the thread with `t3_thread_read` and respond or take action as requested.",
    ].join("\n");
    yield* engine
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:bot-mention:${botThreadId}:${uuid}`),
        threadId: botThreadId,
        messageId: wakeMessageId,
        text,
        notification: {
          source: { kind: "monitor" },
          outcome: "updated",
          summary: TrimmedNonEmptyString.make(
            `[${botDisplayName} Mentioned] in "${sourceThread.title}"`,
          ),
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.sync(() => {
                pendingMentionWakes.delete(wakeMessageId);
              }).pipe(
                Effect.andThen(
                  Effect.logWarning("dispatching Bot mention wake failed", {
                    botThreadId,
                    sourceThreadId: sourceThread.id,
                    cause,
                  }),
                ),
              ),
        ),
      );
  });

  const isLeadingMention: BotWatchReactor["Service"]["isLeadingMention"] = Effect.fnUntraced(
    function* (input) {
      if (input.threadId !== undefined && isBotLaneThreadId(input.threadId)) return false;
      const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (!settings?.botEnabled) return false;
      if (
        input.threadId !== undefined &&
        settings.botThreadId !== null &&
        input.threadId === settings.botThreadId
      ) {
        return false;
      }
      const environmentId = yield* environment.getEnvironmentId;
      return (
        parseLeadingBotMention({
          text: input.text,
          context: input.context,
          botName: settings.botName,
          botThreadId: settings.botThreadId,
          environmentId,
        }) !== null
      );
    },
  );

  const routeLeadingMention: BotWatchReactor["Service"]["routeLeadingMention"] = Effect.fn(
    "BotWatchReactor.routeLeadingMention",
  )(function* <E = never>(input: RouteLeadingBotMentionInput<E>) {
    if (Option.isNone(eventSink) || Option.isNone(ids)) {
      yield* Effect.logWarning(
        "BotWatchReactor.routeLeadingMention skipped: EventSinkV2 or IdAllocatorV2 missing",
      );
      return null;
    }
    if (isBotLaneThreadId(input.threadId)) return null;

    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!settings?.botEnabled) return null;
    if (settings.botThreadId !== null && input.threadId === settings.botThreadId) return null;

    const environmentId = yield* environment.getEnvironmentId;
    const leading = parseLeadingBotMention({
      text: input.text,
      context: input.context,
      botName: settings.botName,
      botThreadId: settings.botThreadId,
      environmentId,
    });
    if (leading === null) return null;

    const sourceThread = yield* projections
      .getThreadShell(input.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (!isMentionSourceEligible(sourceThread)) return null;

    const botThreadId = yield* ensureBotThreadId(settings);
    if (botThreadId === null || botThreadId === sourceThread.id) return null;

    const latestSettings = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => settings),
    );
    const botDisplayName = effectiveBotName(latestSettings.botName);
    const excerpt = formatMentionExcerpt(leading.remainder);

    const alreadyCommitted =
      completedLeadingMentionCommandIds.has(input.commandId) ||
      (input.hasExistingReceipt !== undefined ? yield* input.hasExistingReceipt() : false);

    // Claim attachments and dispatch the Bot wake BEFORE committing the source-thread receipt
    // so attachment/dispatch errors surface cleanly instead of leaving a false "Sent to Bot".
    if (!alreadyCommitted) {
      const prepared: {
        readonly attachments: ReadonlyArray<ChatAttachment>;
        readonly context?: OrchestrationMessageContext | undefined;
        readonly releaseOnFailure?: (
          error: Orchestrator.OrchestratorV2Error,
        ) => Effect.Effect<void>;
      } =
        input.prepareAttachments !== undefined
          ? yield* input.prepareAttachments(botThreadId)
          : { attachments: [], context: input.context };

      const threadLink = formatThreadLink(
        { environmentId, threadId: sourceThread.id },
        sourceThread.title,
      );
      const wakeLines = [
        `[${botDisplayName} Mentioned]`,
        "",
        `The user addressed you directly from ${threadLink} (${sourceThread.id}). This message was not added to that thread's context, and that thread is now watched.`,
        ...(excerpt.length > 0
          ? ["", "User message:", ...excerpt.split("\n").map((line) => `> ${line}`)]
          : []),
        "",
        "Inspect the thread with `t3_thread_read` and respond or take action as requested.",
      ];
      const wakeMessageId = MessageId.make(`message:bot-mention:${botThreadId}:${input.commandId}`);
      const mentionDedupeKey = `${String(sourceThread.id)}\0mention\0${String(input.messageId)}`;
      rememberPendingMentionWake(wakeMessageId, {
        targetThreadId: sourceThread.id,
        dedupeKey: mentionDedupeKey,
        botThreadId,
        recordedAtMs: DateTime.toEpochMillis(yield* DateTime.now),
        activeOrQueued: true,
      });
      yield* engine
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:bot-mention:${botThreadId}:${input.commandId}`),
          threadId: botThreadId,
          messageId: wakeMessageId,
          text: wakeLines.join("\n"),
          ...(prepared.context !== undefined ? { context: prepared.context } : {}),
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: TrimmedNonEmptyString.make(
              `[${botDisplayName} Mentioned] in "${sourceThread.title}"`,
            ),
          },
          attachments: [...prepared.attachments],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.tapError((error) =>
            prepared.releaseOnFailure !== undefined
              ? prepared.releaseOnFailure(error)
              : Effect.void,
          ),
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              pendingMentionWakes.delete(wakeMessageId);
            }).pipe(Effect.andThen(Effect.failCause(cause))),
          ),
        );

      rememberCompletedLeadingMentionCommandId(input.commandId);
      yield* autoWatchThread(sourceThread.id, latestSettings);
      if (Option.isSome(laneService) && !completedMentionWakeMessageIds.has(wakeMessageId)) {
        yield* laneService.value
          .recordEscalation({
            kind: "mention",
            targetThreadId: sourceThread.id,
            targetTitle: sourceThread.title,
            summary: `[${botDisplayName} Mentioned] in "${sourceThread.title}"`,
            detail: (excerpt || input.text).slice(0, 600),
            requestId: null,
            dedupeKey: mentionDedupeKey,
          })
          .pipe(Effect.ignore);
        const trackedWake = pendingMentionWakes.get(wakeMessageId);
        if (trackedWake !== undefined) {
          trackedWake.recordedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
        }
      }
    }

    // Anchor the receipt to the latest visible run (excluding rolled_back and queued runs) so
    // it renders after that turn and is never dropped by rolled-back visibility filtering.
    const latestRunId = yield* projections.getThreadRecords(sourceThread.id, ["runs"]).pipe(
      Effect.map((records) => {
        const visibleRuns = records.runs.filter(
          (run) => run.status !== "rolled_back" && run.status !== "queued",
        );
        return latestUnheldRun(visibleRuns)?.id ?? null;
      }),
      Effect.orElseSucceed(() => null),
    );

    const now = yield* DateTime.now;
    const eventId = yield* ids.value.allocate
      .event({
        threadId: sourceThread.id,
        commandId: input.commandId,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Bot leading mention event id allocation failed", {
                sourceThreadId: sourceThread.id,
                cause,
              }).pipe(Effect.as(null)),
        ),
      );
    if (eventId === null) return null;
    const noticeMessage =
      excerpt.length > 0
        ? `${botDisplayName} is now supervising this thread. Sent to ${botDisplayName} without adding to this thread's context: "${excerpt}"`
        : `${botDisplayName} is now supervising this thread and has been notified without adding to this thread's context.`;

    const commit = yield* eventSink.value
      .commitCommand({
        commandId: input.commandId,
        threadId: sourceThread.id,
        commandType: "message.dispatch",
        acceptedAt: now,
        events: [
          {
            id: eventId,
            type: "turn-item.updated",
            threadId: sourceThread.id,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(botMentionReceiptTurnItemId(input.messageId)),
              threadId: sourceThread.id,
              runId: latestRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              // EventSink allocates the real position after the latest run's items.
              ordinal: 0,
              status: "completed",
              title: `Sent to ${botDisplayName}`,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              level: "info",
              message: noticeMessage,
              botMentionReceipt: {
                botName: TrimmedNonEmptyString.make(botDisplayName),
                botThreadId,
                excerpt,
              },
            },
          },
        ],
        effects: [],
      })
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Bot leading mention receipt commit failed", {
                sourceThreadId: sourceThread.id,
                cause,
              }).pipe(Effect.as(null)),
        ),
      );

    if (commit === null) return null;

    return {
      sequence: commit.receipt.resultSequence,
      storedEvents: commit.storedEvents,
    };
  });

  const reconcileActiveThreadShell = Effect.fnUntraced(function* (input: {
    readonly shell: OrchestrationV2ThreadShell;
    readonly scope: Scope.Scope;
    readonly preloadedWorkItems?: ActiveDeliveryWorkItemsRead | undefined;
    readonly skipGraceTimerPrKeys?: boolean | undefined;
    readonly visibleLinksOverride?: ReadonlyArray<ThreadPullRequestLink> | undefined;
    readonly watchOwnerThreadIdByPrKey?: ReadonlyMap<string, ThreadId> | undefined;
  }) {
    const { shell, scope } = input;
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null || !isCompletedRunTargetEligible(shell, settings)) return;
    if (isThreadActivelyRunning(shell)) return;
    const allVisibleLinks =
      input.visibleLinksOverride ?? visibleThreadPullRequests(threadPullRequestsOf(shell));
    for (const link of allVisibleLinks) {
      if (isAutoWatchableOpenPullRequest(link)) {
        const ownerThreadId =
          input.watchOwnerThreadIdByPrKey?.get(threadPullRequestKeyOf(link)) ?? shell.id;
        yield* schedulePullRequestWatch(shell, link, scope, ownerThreadId);
      }
    }
    const visibleLinks =
      input.skipGraceTimerPrKeys === true
        ? allVisibleLinks.filter(
            (link) =>
              !prFaultGraceTimers.has(prFaultEntryKey(shell.id, threadPullRequestKeyOf(link))),
          )
        : allVisibleLinks;
    if (visibleLinks.some((link) => extractOpenPullRequestFaults(link).length > 0)) {
      yield* handlePullRequestFaults({
        thread: shell,
        links: visibleLinks,
        settings,
        scope,
        allowRetryAfterRun: false,
      });
      return;
    }
    yield* clearHealthyPullRequestFaults(shell.id, visibleLinks);
    if (shell.status === "failed") {
      if (Option.isSome(watchdog)) {
        const muted = yield* watchdog.value
          .isMuted(shell.id)
          .pipe(Effect.orElseSucceed(() => false));
        if (muted) return;
        const threadCircuitOpen = yield* watchdog.value
          .isCircuitOpen(shell.id)
          .pipe(Effect.orElseSucceed(() => false));
        const laneCircuitOpen = yield* watchdog.value
          .isCircuitOpen(botLaneThreadIdFor(shell.id))
          .pipe(Effect.orElseSucceed(() => false));
        if (threadCircuitOpen || laneCircuitOpen) return;
      }
      const latestSettings = yield* serverSettings.getSettings.pipe(
        Effect.orElseSucceed(() => null),
      );
      if (latestSettings === null || !isCompletedRunTargetEligible(shell, latestSettings)) return;
      yield* loadPrFaultState();
      const dedupeKey = failedRunDedupeKey(shell.id, shell.latestRunId);
      if (latestSettings.botAutoRemediate) {
        if (Option.isNone(laneService)) return;
        if (tryReserveFailedRunWake(dedupeKey)) {
          const failedRunId = shell.latestRunId;
          const validateFinalTargetShell = makeFailedRunFinalTargetValidator(
            failedRunId,
            dedupeKey,
          );
          const event = yield* makeSyntheticObservationEvent(
            shell,
            [],
            `Run failed on "${shell.title}"`,
          );
          yield* scheduleLaneWake(
            {
              event,
              thread: shell,
              custom: {
                summary: `Run failed on "${shell.title}"${shell.latestRunId === null ? "" : ` (runId: ${String(shell.latestRunId)})`}`,
                formatSummary: (targetTitle) =>
                  `Run failed on "${targetTitle}"${shell.latestRunId === null ? "" : ` (runId: ${String(shell.latestRunId)})`}`,
                text: `Run failed${shell.latestRunId === null ? "" : ` (runId: ${String(shell.latestRunId)})`}. Read the latest run with \`t3_thread_read\`. If the failure is actionable and unambiguous, drive the coding thread with \`t3_thread_send\` (or launch a worktree fix thread on its branch) to fix and push. Never edit application code directly in this coordination workspace.`,
                outcome: "failed",
              },
              requiresAutoRemediate: true,
              validateFinalTargetShell,
              failedRunId: shell.latestRunId ?? undefined,
              onAutoRemediateDisabled: () => {
                if (Option.isNone(laneService)) return Effect.void;
                const lane = laneService.value;
                return Effect.gen(function* () {
                  const freshRead = yield* readShellChecked(shell.id);
                  const fresh = freshRead.ok ? freshRead.shell : null;
                  if (
                    freshRead.ok &&
                    (fresh === null ||
                      fresh.deletedAt !== null ||
                      fresh.archivedAt !== null ||
                      isSettledThreadShell(fresh) ||
                      fresh.status !== "failed" ||
                      fresh.latestRunId !== shell.latestRunId)
                  ) {
                    return;
                  }
                  const title = freshRead.ok && fresh !== null ? fresh.title : shell.title;
                  const errorDetail = (fresh ?? shell).lastError?.trim() || undefined;
                  yield* lane
                    .recordEscalation({
                      kind: "lane_attention",
                      targetThreadId: shell.id,
                      targetTitle: title,
                      summary: `Run failed on "${title}"`,
                      detail: shell.latestRunId === null ? null : String(shell.latestRunId),
                      dedupeKey,
                      laneAttention: {
                        reason: "run_failed",
                        ...(errorDetail === undefined ? {} : { detail: errorDetail }),
                      },
                    })
                    .pipe(Effect.ignore);
                });
              },
              ...failedRunWakeHooks(dedupeKey),
            },
            scope,
          );
        }
      } else if (Option.isSome(laneService)) {
        const freshRead = yield* readShellChecked(shell.id);
        const freshSettings = yield* readServerSettingsSafe();
        if (
          freshRead.ok &&
          freshRead.shell !== null &&
          freshSettings !== null &&
          !freshSettings.botAutoRemediate &&
          isCompletedRunTargetEligible(freshRead.shell, freshSettings) &&
          !isThreadActivelyRunning(freshRead.shell) &&
          freshRead.shell.status === "failed" &&
          freshRead.shell.latestRunId === shell.latestRunId
        ) {
          const errorDetail = freshRead.shell.lastError?.trim() || undefined;
          yield* laneService.value
            .recordEscalation({
              kind: "lane_attention",
              targetThreadId: shell.id,
              targetTitle: freshRead.shell.title,
              summary: `Run failed on "${freshRead.shell.title}"`,
              detail: shell.latestRunId === null ? null : String(shell.latestRunId),
              dedupeKey,
              laneAttention: {
                reason: "run_failed",
                ...(errorDetail === undefined ? {} : { detail: errorDetail }),
              },
            })
            .pipe(Effect.ignore);
        }
      }
      return;
    }
    const deliveryRead = input.preloadedWorkItems ?? (yield* readActiveDeliveryWorkItemsSafe());
    if (!deliveryRead.ok || deliveryRead.items.length === 0) return;
    const linked = deliveryRead.items
      .filter((item) => workItemLinkedToThread(item, shell.id))
      .map((item) => ({ item, attention: deriveDeliveryAttention(item) }))
      .filter(
        (entry): entry is { readonly item: WorkItem; readonly attention: BotDeliveryAttention } =>
          entry.attention !== null,
      );
    const gap =
      linked.find((entry) => entry.attention.reason === "delivery_exception") ?? linked[0];
    if (gap === undefined) return;
    if (gap.attention.reason === "delivery_exception" && settings.botAutoRemediate) {
      if (Option.isSome(laneService)) {
        yield* wakeLaneForDeliveryExceptionOnce({
          thread: shell,
          item: gap.item,
          attention: gap.attention,
          scope,
        });
      }
    } else if (Option.isSome(laneService)) {
      yield* laneService.value.notifyOverviewChanged().pipe(Effect.ignore);
    }
  });

  const reconcileWatchedThreadBody = Effect.fnUntraced(function* (threadId: ThreadId) {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null || !settings.botEnabled || settings.botThreadId === null) return;
    const laneRead = yield* readShellChecked(botLaneThreadIdFor(threadId));
    if (!laneRead.ok) return;
    const freshTargetRead = yield* readShellChecked(threadId);
    if (!freshTargetRead.ok || freshTargetRead.shell === null) return;
    const freshTarget = freshTargetRead.shell;
    const latestSettings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!isCompletedRunTargetEligible(freshTarget, latestSettings)) return;
    const mergedVisible = mergedVisiblePullRequestsForShell(
      threadId,
      freshTarget,
      laneRead.shell ?? undefined,
    );
    yield* clearTerminalAndVanishedPullRequestFaults(threadId, mergedVisible.visibleLinks);
    yield* reconcileActiveThreadShell({
      shell: freshTarget,
      scope: serviceScope,
      visibleLinksOverride: mergedVisible.visibleLinks,
      watchOwnerThreadIdByPrKey: mergedVisible.watchOwnerThreadIdByPrKey,
    });
  });

  const reconcileWatchedThread: BotWatchReactor["Service"]["reconcileWatchedThread"] = Effect.fn(
    "BotWatchReactor.reconcileWatchedThread",
  )(function* (threadId, reason = "watch_added") {
    if (reconcileInFlight.has(threadId)) return;
    if (reason === "watch_added" || reason === "mcp_watch") {
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const last = recentWatchReconcileAtMs.get(threadId);
      if (last !== undefined && now - last < WATCH_RECONCILE_DEDUPE_WINDOW_MS) return;
      rememberRecentWatchReconcile(threadId, now);
    }
    reconcileInFlight.add(threadId);
    const run = reconcileWatchedThreadBody(threadId).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Bot watch reconcile failed", { threadId, cause }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          reconcileInFlight.delete(threadId);
        }),
      ),
    );
    if (reason === "mcp_watch") {
      yield* run.pipe(Effect.forkIn(serviceScope), Effect.asVoid);
    } else {
      yield* run;
    }
  });

  const reconcileActiveSupervisedThreads = Effect.fn(
    "BotWatchReactor.reconcileActiveSupervisedThreads",
  )(function* (settings: ServerSettingsType, scope: Scope.Scope) {
    if (!settings.botEnabled || settings.botThreadId === null) return;
    let candidates: ReadonlyArray<OrchestrationV2ThreadShell> = [];
    if (settings.botGlobalSupervision) {
      const snapshot = yield* readShellSnapshotSafe({
        location: "active",
        listedOnly: true,
        unsettledOnly: true,
      });
      candidates = snapshot?.threads ?? [];
    } else {
      const watchedIds = [...new Set(settings.botWatchedThreadIds)];
      if (watchedIds.length === 0) return;
      const snapshot = yield* readShellSnapshotSafe({ location: "active", threadIds: watchedIds });
      candidates = snapshot?.threads ?? [];
    }
    const eligibleCandidates = candidates.filter((shell) =>
      isCompletedRunTargetEligible(shell, settings),
    );
    if (eligibleCandidates.length === 0) return;
    const laneById = yield* readLaneShellsById(
      eligibleCandidates.map((shell) => botLaneThreadIdFor(shell.id)),
    );
    if (laneById === null) return;
    const freshTargetsSnapshot = yield* readShellSnapshotSafe({
      threadIds: eligibleCandidates.map((candidate) => candidate.id),
    });
    if (freshTargetsSnapshot === null) return;
    const freshTargetsById = new Map<ThreadId, OrchestrationV2ThreadShell>();
    for (const shell of [
      ...freshTargetsSnapshot.threads,
      ...freshTargetsSnapshot.archivedThreads,
    ]) {
      freshTargetsById.set(shell.id, shell);
    }
    const preloadedWorkItems = yield* readActiveDeliveryWorkItemsSafe();
    const latestSettings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (
      latestSettings === null ||
      !latestSettings.botEnabled ||
      latestSettings.botThreadId === null
    ) {
      return;
    }
    for (const candidate of eligibleCandidates) {
      const freshShell = freshTargetsById.get(candidate.id);
      if (freshShell === undefined || !isCompletedRunTargetEligible(freshShell, latestSettings)) {
        continue;
      }
      const mergedVisible = mergedVisiblePullRequestsForShell(
        freshShell.id,
        freshShell,
        laneById.get(botLaneThreadIdFor(freshShell.id)),
      );
      yield* clearTerminalAndVanishedPullRequestFaults(freshShell.id, mergedVisible.visibleLinks);
      yield* reconcileActiveThreadShell({
        shell: freshShell,
        scope,
        preloadedWorkItems,
        skipGraceTimerPrKeys: true,
        visibleLinksOverride: mergedVisible.visibleLinks,
        watchOwnerThreadIdByPrKey: mergedVisible.watchOwnerThreadIdByPrKey,
      });
    }
  });

  const runStartupReconcile = Effect.fn("BotWatchReactor.runStartupReconcile")(function* (
    scope: Scope.Scope,
  ) {
    if (Option.isSome(backgroundPolicy)) {
      const shouldRun = yield* backgroundPolicy.value.shouldRunHostWork.pipe(
        Effect.orElseSucceed(() => false),
      );
      if (!shouldRun) return;
    }
    yield* loadPrFaultState();
    const initial = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (initial === null || !initial.botEnabled || initial.botThreadId === null) return;

    const preloadedWorkItems = yield* readActiveDeliveryWorkItemsSafe();
    const workItemsReadable = preloadedWorkItems.ok && !preloadedWorkItems.truncated;
    const activeWorkItemThreadIds = new Set<ThreadId>();
    if (workItemsReadable) {
      for (const item of preloadedWorkItems.items) {
        if (item.delivery === undefined || isDeliveryCompleteAndSynced(item.delivery)) continue;
        for (const source of item.sources) activeWorkItemThreadIds.add(source.threadId);
        for (const execution of item.executions) activeWorkItemThreadIds.add(execution.threadId);
      }
    }

    const phaseOneShells = new Map<ThreadId, OrchestrationV2ThreadShell>();
    const watchedIds = [...initial.botWatchedThreadIds];
    if (watchedIds.length > 0) {
      const snapshot = yield* readShellSnapshotSafe({ threadIds: watchedIds });
      if (snapshot !== null) {
        for (const shell of [...snapshot.threads, ...snapshot.archivedThreads]) {
          phaseOneShells.set(shell.id, shell);
        }
        const deletedStale: Array<ThreadId> = [];
        const liveCandidates: Array<ThreadId> = [];
        for (const id of watchedIds) {
          const shell = phaseOneShells.get(id) ?? null;
          if (shell === null || shell.deletedAt !== null) {
            deletedStale.push(id);
            continue;
          }
          if (
            workItemsReadable &&
            (shell.archivedAt !== null || isSettledThreadShell(shell)) &&
            !activeWorkItemThreadIds.has(id)
          ) {
            liveCandidates.push(id);
          }
        }
        const pruned = [...deletedStale];
        if (liveCandidates.length > 0) {
          const laneById = yield* readLaneShellsById(
            liveCandidates.map((id) => botLaneThreadIdFor(id)),
          );
          if (laneById !== null) {
            const freshPhaseOneTargets = yield* readShellSnapshotSafe({
              threadIds: liveCandidates,
            });
            if (freshPhaseOneTargets !== null) {
              const freshPhaseOneById = new Map<ThreadId, OrchestrationV2ThreadShell>();
              for (const shell of [
                ...freshPhaseOneTargets.threads,
                ...freshPhaseOneTargets.archivedThreads,
              ]) {
                freshPhaseOneById.set(shell.id, shell);
              }
              for (const id of liveCandidates) {
                const freshShell = freshPhaseOneById.get(id);
                if (freshShell === undefined || freshShell.deletedAt !== null) {
                  pruned.push(id);
                  continue;
                }
                phaseOneShells.set(id, freshShell);
                if (!workItemsReadable || activeWorkItemThreadIds.has(id)) continue;
                if (freshShell.archivedAt === null && !isSettledThreadShell(freshShell)) {
                  continue;
                }
                const laneShell = laneById.get(botLaneThreadIdFor(id));
                const mergedVisible = mergedVisiblePullRequestsForShell(id, freshShell, laneShell);
                if (!hasOpenLinkedPullRequest(mergedVisible.visibleLinks)) {
                  pruned.push(id);
                }
              }
            }
          }
        }
        if (pruned.length > 0) {
          yield* pruneWatchedThreadIds(pruned);
          yield* clearThreadPrFaultStates(pruned);
        }
      }
    }

    const latest = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (latest === null || !latest.botEnabled || latest.botThreadId === null) return;
    let candidates: ReadonlyArray<OrchestrationV2ThreadShell> = [];
    if (latest.botGlobalSupervision) {
      const snapshot = yield* readShellSnapshotSafe({
        location: "active",
        listedOnly: true,
        unsettledOnly: true,
      });
      candidates = snapshot?.threads ?? [];
    } else {
      candidates = latest.botWatchedThreadIds.flatMap((id) => {
        const shell = phaseOneShells.get(id);
        return shell === undefined ? [] : [shell];
      });
    }
    const eligibleCandidates = candidates.filter((shell) =>
      isCompletedRunTargetEligible(shell, latest),
    );
    if (eligibleCandidates.length === 0) return;
    const laneById = yield* readLaneShellsById(
      eligibleCandidates.map((shell) => botLaneThreadIdFor(shell.id)),
    );
    if (laneById === null) return;
    const freshTargetsSnapshot = yield* readShellSnapshotSafe({
      threadIds: eligibleCandidates.map((candidate) => candidate.id),
    });
    if (freshTargetsSnapshot === null) return;
    const freshTargetsById = new Map<ThreadId, OrchestrationV2ThreadShell>();
    for (const shell of [
      ...freshTargetsSnapshot.threads,
      ...freshTargetsSnapshot.archivedThreads,
    ]) {
      freshTargetsById.set(shell.id, shell);
    }
    const postLaneSettings = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => null),
    );
    if (
      postLaneSettings === null ||
      !postLaneSettings.botEnabled ||
      postLaneSettings.botThreadId === null
    ) {
      return;
    }
    for (const candidate of eligibleCandidates) {
      const freshShell = freshTargetsById.get(candidate.id);
      if (freshShell === undefined || !isCompletedRunTargetEligible(freshShell, postLaneSettings)) {
        continue;
      }
      const mergedVisible = mergedVisiblePullRequestsForShell(
        freshShell.id,
        freshShell,
        laneById.get(botLaneThreadIdFor(freshShell.id)),
      );
      yield* clearTerminalAndVanishedPullRequestFaults(freshShell.id, mergedVisible.visibleLinks);
      yield* reconcileActiveThreadShell({
        shell: freshShell,
        scope,
        preloadedWorkItems,
        skipGraceTimerPrKeys: true,
        visibleLinksOverride: mergedVisible.visibleLinks,
        watchOwnerThreadIdByPrKey: mergedVisible.watchOwnerThreadIdByPrKey,
      });
    }
  });

  const start: BotWatchReactor["Service"]["start"] = Effect.fn("BotWatchReactor.start")(
    function* () {
      const scope = yield* Effect.scope;
      const subscribeChanges = readOptionalServiceMember(() => serverSettings.subscribeChanges);
      const settingsStreamEffect =
        subscribeChanges === null
          ? Effect.succeed(serverSettings.streamChanges)
          : subscribeChanges.pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Effect.succeed(serverSettings.streamChanges),
              ),
            );
      const settingsStream = yield* settingsStreamEffect;
      const initialSettings = yield* serverSettings.getSettings.pipe(
        Effect.orElseSucceed(() => null),
      );
      let lastWatchedThreadIds = new Set<ThreadId>(initialSettings?.botWatchedThreadIds ?? []);
      let lastExcludedThreadIds = new Set<ThreadId>(initialSettings?.botExcludedThreadIds ?? []);
      let lastBotEnabled = initialSettings?.botEnabled ?? false;
      let lastGlobalSupervision = initialSettings?.botGlobalSupervision ?? false;
      let lastSupervisionReady = Boolean(
        initialSettings?.botEnabled && initialSettings.botThreadId !== null,
      );
      const milestones = yield* hub.subscribe({ includeSubagentChildren: true });
      yield* forkParked(
        Stream.runForEach(settingsStream, (nextSettings) =>
          Effect.gen(function* () {
            const previousWatched = lastWatchedThreadIds;
            const previousExcluded = lastExcludedThreadIds;
            const previousBotEnabled = lastBotEnabled;
            const previousGlobalSupervision = lastGlobalSupervision;
            const previousSupervisionReady = lastSupervisionReady;
            lastWatchedThreadIds = new Set(nextSettings.botWatchedThreadIds);
            lastExcludedThreadIds = new Set(nextSettings.botExcludedThreadIds);
            lastBotEnabled = nextSettings.botEnabled;
            lastGlobalSupervision = nextSettings.botGlobalSupervision;
            const nextSupervisionReady =
              nextSettings.botEnabled && nextSettings.botThreadId !== null;
            lastSupervisionReady = nextSupervisionReady;
            const nextWatched = lastWatchedThreadIds;
            const lostSupervisionIds = new Set<ThreadId>();
            for (const id of nextSettings.botExcludedThreadIds) {
              if (!previousExcluded.has(id)) lostSupervisionIds.add(id);
            }
            if (!nextSettings.botGlobalSupervision) {
              for (const id of previousWatched) {
                if (!nextWatched.has(id)) lostSupervisionIds.add(id);
              }
              const watchedStrings = new Set([...nextWatched].map(String));
              for (const id of new Set([
                ...completedRunRetryFibers.keys(),
                ...completedRunRetryEpochs.keys(),
              ])) {
                if (!watchedStrings.has(String(id))) lostSupervisionIds.add(id);
              }
            }
            if (previousGlobalSupervision && !nextSettings.botGlobalSupervision) {
              // Cold start may not have run startup reconcile yet; load persisted faults so they
              // are cleared along with in-memory timers and pending dispatches.
              yield* loadPrFaultState();
              const watched = new Set([...nextWatched].map(String));
              for (const id of recentWatchReconcileAtMs.keys()) {
                if (!watched.has(String(id))) recentWatchReconcileAtMs.delete(id);
              }
              for (const entry of prFaultEntries.values()) {
                if (!watched.has(String(entry.threadId))) lostSupervisionIds.add(entry.threadId);
              }
              for (const timer of prFaultGraceTimers.values()) {
                if (!watched.has(String(timer.threadId))) lostSupervisionIds.add(timer.threadId);
              }
              for (const pending of prFaultPendingDispatches.values()) {
                if (!watched.has(String(pending.threadId)))
                  lostSupervisionIds.add(pending.threadId);
              }
              for (const id of new Set([
                ...completedRunRetryFibers.keys(),
                ...completedRunRetryEpochs.keys(),
              ])) {
                if (!watched.has(String(id))) lostSupervisionIds.add(id);
              }
              for (const tokens of prFaultBatchSignatures.values()) {
                for (const token of tokens) {
                  if (!watched.has(String(token.threadId))) {
                    lostSupervisionIds.add(token.threadId);
                  }
                }
              }
            }
            // Drop the recent-reconcile dedupe window so re-supervising the thread reconciles
            // immediately instead of being swallowed by the dedupe window.
            for (const id of lostSupervisionIds) {
              recentWatchReconcileAtMs.delete(id);
              yield* cancelCompletedRunRetry(id);
            }
            const clearLostSupervision =
              lostSupervisionIds.size === 0
                ? Effect.void
                : clearThreadPrFaultStates([...lostSupervisionIds]).pipe(
                    Effect.catchCause((cause) =>
                      Cause.hasInterruptsOnly(cause)
                        ? Effect.interrupt
                        : Effect.logWarning("Bot lost supervision fault cleanup failed", {
                            threadIds: [...lostSupervisionIds],
                            cause,
                          }),
                    ),
                  );
            if (!nextSupervisionReady) {
              for (const id of new Set([
                ...completedRunRetryFibers.keys(),
                ...completedRunRetryEpochs.keys(),
              ])) {
                yield* cancelCompletedRunRetry(id);
              }
              const graceTimers = [...prFaultGraceTimers.values()];
              prFaultGraceTimers.clear();
              prFaultDispatchEpochs.clear();
              for (const timer of graceTimers) {
                if (timer.fiber !== null) {
                  yield* Fiber.interrupt(timer.fiber).pipe(Effect.ignore);
                }
              }
              yield* clearLostSupervision;
              return;
            }
            yield* clearLostSupervision;
            const becameReady = !previousSupervisionReady;
            const excludedNow = new Set(nextSettings.botExcludedThreadIds);
            const toReconcile = new Set<ThreadId>();
            for (const id of nextSettings.botWatchedThreadIds) {
              if (!previousWatched.has(id) && !excludedNow.has(id)) toReconcile.add(id);
            }
            if (nextSettings.botGlobalSupervision) {
              for (const id of previousExcluded) {
                if (!nextSettings.botExcludedThreadIds.includes(id)) toReconcile.add(id);
              }
            }
            const enabledTransition =
              becameReady ||
              (!previousBotEnabled && nextSettings.botEnabled) ||
              (!previousGlobalSupervision && nextSettings.botGlobalSupervision);
            const reconcileAdded =
              toReconcile.size === 0
                ? Effect.void
                : Effect.forEach(
                    [...toReconcile],
                    (threadId) =>
                      reconcileWatchedThread(threadId, "watch_added").pipe(
                        Effect.catchCause((cause) =>
                          Cause.hasInterruptsOnly(cause)
                            ? Effect.interrupt
                            : Effect.logWarning("Bot watch reconcile failed", { threadId, cause }),
                        ),
                        Effect.forkIn(scope),
                        Effect.asVoid,
                      ),
                    { discard: true },
                  );
            const reconcileActive = enabledTransition
              ? reconcileActiveSupervisedThreads(nextSettings, scope).pipe(
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause)
                      ? Effect.interrupt
                      : Effect.logWarning("Bot active supervision reconcile failed", { cause }),
                  ),
                  Effect.forkIn(scope),
                  Effect.asVoid,
                )
              : Effect.void;
            yield* reconcileAdded;
            yield* reconcileActive;
          }),
        ).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot settings stream for watch reconcile failed", { cause }),
          ),
        ),
      );
      yield* forkParked(
        Effect.sleep(STARTUP_RECONCILE_DELAY).pipe(
          Effect.andThen(runStartupReconcile(scope)),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot startup reconcile failed", { cause }),
          ),
        ),
      );
      yield* forkParked(
        Stream.runForEach(milestones, (event) =>
          handleMilestone(event, scope).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("Bot milestone handling failed", { cause }),
            ),
          ),
        ).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot milestone watch stream failed", { cause }),
          ),
        ),
      );
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) =>
          handleDomainEvent(event, scope).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("Bot mention event handling failed", { cause }),
            ),
          ),
        ).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot domain event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return BotWatchReactor.of({
    start,
    isLeadingMention,
    routeLeadingMention,
    reconcileWatchedThread,
  });
});

export const layer = Layer.effect(BotWatchReactor, make);
