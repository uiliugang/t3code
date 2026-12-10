import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type MilestoneEvent,
  type OrchestrationMessageContext,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Notification,
  type OrchestrationV2ThreadShell,
  type ServerSettings as ServerSettingsType,
  type ThreadId,
  TrimmedNonEmptyString,
  botLaneTargetThreadId,
  effectiveBotName,
  isBotLaneThreadId,
} from "@t3tools/contracts";
import {
  collectComposerContextReferences,
  isInsideMarkdownCode,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { formatThreadLink, hasThreadLinks, threadLinkRefs } from "@t3tools/shared/threadLinks";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";
import * as BotService from "./BotService.ts";
import * as BotSupervisionLaneService from "./BotSupervisionLaneService.ts";
import * as BotWatchdogService from "./BotWatchdogService.ts";

const COALESCE_WINDOW = "2 seconds";
const MAX_CONSECUTIVE_FAILURE_WAKES = 3;
const ESCALATION_FAILURE_WAKE = MAX_CONSECUTIVE_FAILURE_WAKES + 1;
const MAX_TRACKED_MENTION_IDS = 500;
const MENTION_EXCERPT_MAX_CHARS = 600;

interface PendingWakeItem {
  readonly event: MilestoneEvent;
  readonly thread: OrchestrationV2ThreadShell;
  readonly escalation: boolean;
}

interface PendingLaneItem {
  readonly event: MilestoneEvent;
  readonly thread: OrchestrationV2ThreadShell;
}

export class BotWatchReactor extends Context.Service<
  BotWatchReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/assistant/BotWatchReactor") {}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasTextAtMention(text: string, candidate: string): boolean {
  const trimmed = candidate.trim();
  if (trimmed.length === 0) return false;
  const trailingBoundary = /[A-Za-z0-9_]$/.test(trimmed) ? "(?![A-Za-z0-9_])" : "";
  const pattern = new RegExp(`(?<![A-Za-z0-9_])@${escapeRegex(trimmed)}${trailingBoundary}`, "giu");
  for (const match of text.matchAll(pattern)) {
    if (!isInsideMarkdownCode(text, match.index)) {
      return true;
    }
  }
  return false;
}

function messageMentionsBot(input: {
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly botName: string;
  readonly botThreadId: ThreadId | null;
  readonly environmentId: EnvironmentId;
}): boolean {
  const { text, context, botName, botThreadId, environmentId } = input;
  if (botThreadId !== null) {
    if (
      context?.records.some(
        (record) =>
          record.kind === "thread" &&
          "threadId" in record &&
          record.threadId === botThreadId &&
          (!("environmentId" in record) || record.environmentId === environmentId),
      )
    ) {
      return true;
    }

    const expectedContextId = toKindScopedComposerContextId("thread", botThreadId);
    const references = collectComposerContextReferences(text);
    if (
      references.some(
        (ref) =>
          ref.kind === "thread" &&
          (ref.contextId === expectedContextId || ref.contextId.includes(botThreadId)),
      )
    ) {
      return true;
    }

    if (
      hasThreadLinks(text) &&
      threadLinkRefs(text, environmentId).some(
        (ref) => ref.environmentId === environmentId && ref.threadId === botThreadId,
      )
    ) {
      return true;
    }
  }

  if (!text.includes("@")) return false;
  const displayName = effectiveBotName(botName);
  if (hasTextAtMention(text, displayName)) return true;
  if (displayName.toLowerCase() !== "bot" && hasTextAtMention(text, "bot")) return true;
  return false;
}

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
        (item.event.type === "thread.run_settled" && item.event.outcome === "failed") ||
        (item.event.type === "pr.watch_wake" && item.event.outcome === "failed"),
    )
  ) {
    return "failed";
  }
  if (items.some((item) => item.event.type === "thread.needs_input")) {
    return "updated";
  }
  return "completed";
}

function summaryForItems(items: ReadonlyArray<PendingWakeItem>): typeof TrimmedNonEmptyString.Type {
  if (items.length === 1) {
    const item = items[0]!;
    if (item.escalation) {
      return TrimmedNonEmptyString.make(`Auto-remediation limit reached on "${item.thread.title}"`);
    }
    switch (item.event.type) {
      case "thread.run_settled":
        return TrimmedNonEmptyString.make(`Thread "${item.thread.title}" ${item.event.outcome}`);
      case "thread.needs_input":
        return TrimmedNonEmptyString.make(
          item.event.kind === "approval"
            ? `Thread "${item.thread.title}" awaits approval`
            : `Thread "${item.thread.title}" asked a question`,
        );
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
    case "thread.needs_input":
      if (event.kind === "approval") {
        return `- ${threadLink} (${thread.id}): Waiting for human approval (requestId: ${event.requestId}). Surface this approval request immediately to the user with the thread link.`;
      }
      return `- ${threadLink} (${thread.id}): Asked a question (requestId: ${event.requestId}). Read it with \`t3_pending_request\` (action \`read\`). Answer via \`respond\` if unambiguous from instructions/context; otherwise ask the user.`;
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
  return threadPullRequestsOf(shell).some((link) => link.watch != null && link.endedWatch == null);
}

function laneSummaryForItem(item: PendingLaneItem): string {
  switch (item.event.type) {
    case "thread.run_settled":
      return item.event.outcome === "failed"
        ? `Run failed on "${item.thread.title}" (runId: ${item.event.runId})`
        : `Run completed on "${item.thread.title}" with a watched pull request still open`;
    case "pr.watch_wake":
      return item.event.summary.trim() || `Watched pull request update on "${item.thread.title}"`;
    default:
      return `Update on "${item.thread.title}"`;
  }
}

function laneOutcomeForItems(
  items: ReadonlyArray<PendingLaneItem>,
): "failed" | "updated" | "completed" {
  if (
    items.some(
      (item) =>
        (item.event.type === "thread.run_settled" && item.event.outcome === "failed") ||
        (item.event.type === "pr.watch_wake" && item.event.outcome === "failed"),
    )
  ) {
    return "failed";
  }
  // A watched PR merely changing state (review comments, new commits) is not a completion.
  if (
    items.some((item) => item.event.type === "pr.watch_wake" && item.event.outcome === "updated")
  ) {
    return "updated";
  }
  return "completed";
}

function formatLaneItem(item: PendingLaneItem, threadLink: string, autoRemediate: boolean): string {
  const { event, thread } = item;
  switch (event.type) {
    case "thread.run_settled":
      return event.outcome === "failed"
        ? `- ${threadLink} (${thread.id}): Run failed (runId: ${event.runId}). Read the latest run with \`t3_thread_read\`. ${
            autoRemediate
              ? "If the failure is actionable and unambiguous, drive the coding thread with `t3_thread_send` (or launch a worktree fix thread on its branch) to fix and push. Never edit application code directly in this coordination workspace."
              : "Summarize the root cause and wait for the user's confirmation before any remediation; do not edit code or push."
          }`
        : `- ${threadLink} (${thread.id}): Run completed (runId: ${event.runId}) while a watched pull request is still open. Inspect the pull request and finish its CI/review follow-up.`;
    case "pr.watch_wake": {
      const prs = event.pullRequests.map((pr) => `${pr.repository}#${pr.number}`).join(", ");
      return `- ${threadLink} (${thread.id}): Watched pull request update (${prs || "PR"}, outcome: ${event.outcome}${event.watchEnded ? ", watch ended" : ""}): ${event.summary}. ${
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
  const random = yield* SecureRandom.SecureRandom;

  const failureWakeCounts = new Map<ThreadId, number>();
  const notifiedMentionMessageIds = new Set<MessageId>();
  let pendingWakes: Array<PendingWakeItem> = [];
  let flushScheduled = false;
  // Lane dispatches coalesce per supervised thread, so two threads never share a message.
  const pendingLaneWakes = new Map<ThreadId, Array<PendingLaneItem>>();
  const laneFlushScheduled = new Set<ThreadId>();

  const rememberMentionMessageId = (id: MessageId) => {
    notifiedMentionMessageIds.add(id);
    if (notifiedMentionMessageIds.size > MAX_TRACKED_MENTION_IDS) {
      const oldest = notifiedMentionMessageIds.values().next().value;
      if (oldest !== undefined) notifiedMentionMessageIds.delete(oldest);
    }
  };

  const dispatchRouterWake = Effect.fnUntraced(function* (
    batch: ReadonlyArray<PendingWakeItem>,
    settings: ServerSettingsType,
    botThreadId: ThreadId,
  ) {
    const botShell = yield* projections
      .getThreadShell(botThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (botShell === null || botShell.deletedAt !== null || botShell.archivedAt !== null) {
      return;
    }

    const environmentId = yield* environment.getEnvironmentId;
    const botDisplayName = effectiveBotName(settings.botName);
    const lines = batch.map((item) =>
      formatWakeItem(
        item,
        formatThreadLink({ environmentId, threadId: item.thread.id }, item.thread.title),
        settings.botAutoRemediate,
      ),
    );
    const text = [`${botDisplayName} fleet supervision update:`, "", ...lines].join("\n");
    const uuid = yield* random.uuidV4().pipe(Effect.orDie);
    yield* engine
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:bot-wake:${botThreadId}:${uuid}`),
        threadId: botThreadId,
        messageId: MessageId.make(`message:bot-wake:${botThreadId}:${uuid}`),
        text,
        notification: {
          source: { kind: "monitor" },
          outcome: outcomeForItems(batch),
          summary: summaryForItems(batch),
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
            : Effect.logWarning("dispatching Bot wake failed", {
                botThreadId,
                cause,
              }),
        ),
      );
  });

  const flushWakes = Effect.fn("BotWatchReactor.flushWakes")(function* () {
    yield* Effect.sleep(COALESCE_WINDOW);
    const batch = pendingWakes;
    pendingWakes = [];
    flushScheduled = false;
    if (batch.length === 0) return;

    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!settings?.botEnabled || settings.botThreadId === null) return;
    yield* dispatchRouterWake(batch, settings, settings.botThreadId);
  });

  const flushLaneWakes = Effect.fn("BotWatchReactor.flushLaneWakes")(function* (
    targetThreadId: ThreadId,
  ) {
    yield* Effect.sleep(COALESCE_WINDOW);
    const batch = pendingLaneWakes.get(targetThreadId) ?? [];
    pendingLaneWakes.delete(targetThreadId);
    laneFlushScheduled.delete(targetThreadId);
    if (batch.length === 0) return;
    if (Option.isNone(laneService)) return;

    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!settings?.botEnabled || settings.botThreadId === null) return;
    const environmentId = yield* environment.getEnvironmentId;
    const latest = batch[batch.length - 1]!;
    const lines = batch.map((item) =>
      formatLaneItem(
        item,
        formatThreadLink({ environmentId, threadId: item.thread.id }, item.thread.title),
        settings.botAutoRemediate,
      ),
    );
    const summary =
      batch.length === 1
        ? laneSummaryForItem(latest)
        : `${batch.length} updates for "${latest.thread.title}"`;
    const delivered = yield* laneService.value.dispatchToLane({
      targetThreadId,
      text: lines.join("\n"),
      summary,
      outcome: laneOutcomeForItems(batch),
      autoRemediate: settings.botAutoRemediate,
    });
    if (delivered) return;

    // The lane could not take the event: never drop a supervised failure or PR update. Record the
    // degraded delivery and forward the same events to the global router.
    yield* laneService.value
      .recordEscalation({
        kind: "watchdog_confirmation",
        targetThreadId,
        targetTitle: latest.thread.title,
        summary: `Supervision lane unavailable for "${latest.thread.title}"`,
        detail: "The lane dispatch failed; events were forwarded to the global Bot router.",
        dedupeKey: `${String(targetThreadId)}\0lane_dispatch_failed\0${latest.event.id}`,
      })
      .pipe(Effect.ignore);
    yield* dispatchRouterWake(
      batch.map((item) => ({ ...item, escalation: false })),
      settings,
      settings.botThreadId,
    );
  });

  const scheduleLaneWake = Effect.fnUntraced(function* (item: PendingLaneItem, scope: Scope.Scope) {
    const targetThreadId = item.thread.id;
    const queued = pendingLaneWakes.get(targetThreadId) ?? [];
    queued.push(item);
    pendingLaneWakes.set(targetThreadId, queued);
    if (laneFlushScheduled.has(targetThreadId)) return;
    laneFlushScheduled.add(targetThreadId);
    yield* flushLaneWakes(targetThreadId).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Bot supervision lane flush failed", {
              targetThreadId,
              cause,
            }),
      ),
      Effect.forkIn(scope),
    );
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

  // Untraced: runs for every published milestone; most return before any work.
  const handleMilestone = Effect.fnUntraced(function* (event: MilestoneEvent, scope: Scope.Scope) {
    if (
      event.type.startsWith("workflow.") ||
      event.workflowRunId !== undefined ||
      event.threadId === null ||
      event.isSubagentChild
    ) {
      return;
    }
    if (event.type === "thread.input_resolved") {
      failureWakeCounts.delete(event.threadId);
      if (Option.isSome(laneService)) {
        yield* laneService.value
          .resolveInboxItems({
            targetThreadId: event.threadId,
            requestId: event.requestId,
            kinds: ["approval", "user_input"],
          })
          .pipe(Effect.ignore);
      }
      return;
    }
    if (event.type === "thread.run_settled" && event.outcome === "completed") {
      failureWakeCounts.delete(event.threadId);
    }

    // The watchdog observes every terminal run, including the Bot's own, so it can recover
    // restart orphans even when the run settled before this reactor subscribed.
    if (event.type === "thread.run_settled" && Option.isSome(watchdog)) {
      yield* watchdog.value.handleThreadMilestone(event).pipe(Effect.ignore);
    }

    // A supervision lane is observed by the watchdog above and never re-enters a lane. Only a
    // decision it cannot make itself (a question/approval) or a finished watched PR reaches
    // the router, and it is reported against the thread the lane supervises.
    if (isBotLaneThreadId(event.threadId)) {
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
          if (laneShell !== null && targetShell !== null) {
            const summary =
              event.type === "thread.needs_input"
                ? event.kind === "approval"
                  ? `Waiting for human approval on "${targetShell.title}"`
                  : `Asked a question on "${targetShell.title}"`
                : event.summary.trim() || `Watched pull request ready on "${targetShell.title}"`;
            yield* laneService.value
              .recordEscalation({
                kind: event.type === "thread.needs_input" ? event.kind : "milestone_ready",
                targetThreadId,
                targetTitle: targetShell.title,
                summary,
                requestId: event.type === "thread.needs_input" ? event.requestId : null,
                dedupeKey:
                  event.type === "thread.needs_input"
                    ? `${String(targetThreadId)}\0${event.kind}\0${String(event.requestId)}`
                    : `${String(targetThreadId)}\0milestone_ready\0${event.id}`,
              })
              .pipe(Effect.ignore);
            yield* queueRouterWake(
              {
                event,
                thread: { ...laneShell, id: targetThreadId, title: targetShell.title },
                escalation: false,
              },
              scope,
            );
          }
        }
      }
      return;
    }

    const laneEnabled = Option.isSome(laneService);
    const actionable =
      (event.type === "thread.run_settled" &&
        (event.outcome === "completed" || event.outcome === "failed")) ||
      (event.type === "thread.needs_input" &&
        (event.kind === "user_input" || event.kind === "approval")) ||
      (event.type === "pr.watch_wake" &&
        (laneEnabled || event.watchEnded || event.outcome === "completed"));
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
      thread.lineage.relationshipToParent === "subagent" ||
      thread.lineage.sideChat === true
    ) {
      return;
    }

    if (settings.botExcludedThreadIds.includes(thread.id)) return;
    const supervised =
      settings.botGlobalSupervision || settings.botWatchedThreadIds.includes(thread.id);
    if (!supervised) return;

    if (laneEnabled) {
      const lane = laneService.value;
      // Ordinary failures, CI/review churn, and mid-run completions stay inside the thread's
      // own lane; only decisions and finished milestones reach the global router.
      if (event.type === "pr.watch_wake") {
        const prs = event.pullRequests.map((pr) => `${pr.repository}#${pr.number}`).join(", ");
        if (event.watchEnded && event.outcome === "completed") {
          yield* lane
            .recordEscalation({
              kind: "milestone_ready",
              targetThreadId: thread.id,
              targetTitle: thread.title,
              summary: event.summary.trim() || `Watched pull request ready on "${thread.title}"`,
              detail: prs.length === 0 ? null : prs,
              dedupeKey: `${String(thread.id)}\0milestone_ready\0${event.id}`,
            })
            .pipe(Effect.ignore);
          yield* queueRouterWake({ event, thread, escalation: false }, scope);
          return;
        }
        yield* scheduleLaneWake({ event, thread }, scope);
        return;
      }

      if (event.type === "thread.needs_input") {
        yield* lane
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
        yield* queueRouterWake({ event, thread, escalation: false }, scope);
        return;
      }

      if (event.type === "thread.run_settled" && event.outcome === "failed") {
        if (Option.isSome(watchdog)) {
          if (yield* watchdog.value.isCircuitOpen(thread.id)) return;
          if (yield* watchdog.value.isMuted(thread.id)) return;
        }
        const nextCount = (failureWakeCounts.get(thread.id) ?? 0) + 1;
        failureWakeCounts.set(thread.id, nextCount);
        if (nextCount > ESCALATION_FAILURE_WAKE) {
          return;
        }
        if (nextCount === ESCALATION_FAILURE_WAKE) {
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
          yield* queueRouterWake({ event, thread, escalation: true }, scope);
          return;
        }
        yield* scheduleLaneWake({ event, thread }, scope);
        return;
      }

      if (event.type === "thread.run_settled" && event.outcome === "completed") {
        if (hasUnresolvedPullRequestFollowUp(thread)) {
          yield* scheduleLaneWake({ event, thread }, scope);
          return;
        }
        yield* lane
          .recordEscalation({
            kind: "milestone_ready",
            targetThreadId: thread.id,
            targetTitle: thread.title,
            summary: `Run completed on "${thread.title}"`,
            detail: String(event.runId),
            dedupeKey: `${String(thread.id)}\0milestone_ready\0${String(event.runId)}`,
          })
          .pipe(Effect.ignore);
        yield* queueRouterWake({ event, thread, escalation: false }, scope);
        return;
      }
      return;
    }

    let escalation = false;
    if (event.type === "thread.run_settled" && event.outcome === "failed") {
      if (Option.isSome(watchdog)) {
        if (yield* watchdog.value.isCircuitOpen(thread.id)) return;
        if (yield* watchdog.value.isMuted(thread.id)) return;
      }
      const nextCount = (failureWakeCounts.get(thread.id) ?? 0) + 1;
      failureWakeCounts.set(thread.id, nextCount);
      if (nextCount > ESCALATION_FAILURE_WAKE) {
        return;
      }
      if (nextCount === ESCALATION_FAILURE_WAKE) {
        escalation = true;
      }
    }

    yield* queueRouterWake({ event, thread, escalation }, scope);
  });

  // Untraced: runs for every domain event; returns immediately for non-user messages.
  const handleDomainEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    if (
      event.type !== "message.updated" ||
      event.payload.role !== "user" ||
      event.payload.createdBy !== "user"
    ) {
      return;
    }

    failureWakeCounts.delete(event.threadId);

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
    if (
      sourceThread === null ||
      sourceThread.archivedAt !== null ||
      sourceThread.deletedAt !== null ||
      sourceThread.lineage.relationshipToParent === "subagent" ||
      sourceThread.lineage.sideChat === true
    ) {
      return;
    }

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
    if (botThreadId === null || botThreadId === sourceThread.id) {
      return;
    }

    rememberMentionMessageId(event.payload.id);

    const latestSettings = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => settings),
    );
    const alreadyWatched = latestSettings.botWatchedThreadIds.includes(sourceThread.id);
    const wasExcluded = latestSettings.botExcludedThreadIds.includes(sourceThread.id);
    if (!alreadyWatched || wasExcluded) {
      yield* serverSettings
        .updateSettings({
          botWatchedThreadIds: alreadyWatched
            ? latestSettings.botWatchedThreadIds
            : [...latestSettings.botWatchedThreadIds, sourceThread.id],
          botExcludedThreadIds: latestSettings.botExcludedThreadIds.filter(
            (id) => id !== sourceThread.id,
          ),
        })
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot mention auto-watch update failed", {
                  sourceThreadId: sourceThread.id,
                  cause,
                }),
          ),
        );
    }

    const botDisplayName = effectiveBotName(latestSettings.botName);
    const threadLink = formatThreadLink(
      { environmentId, threadId: sourceThread.id },
      sourceThread.title,
    );
    const excerpt = formatMentionExcerpt(event.payload.text);
    if (Option.isSome(laneService)) {
      yield* laneService.value
        .recordEscalation({
          kind: "mention",
          targetThreadId: sourceThread.id,
          targetTitle: sourceThread.title,
          summary: `[${botDisplayName} Mentioned] in "${sourceThread.title}"`,
          detail: excerpt.slice(0, 600),
          requestId: null,
          dedupeKey: `${String(sourceThread.id)}\0mention\0${String(event.payload.id)}`,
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
    const uuid = yield* random.uuidV4().pipe(Effect.orDie);
    yield* engine
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:bot-mention:${botThreadId}:${uuid}`),
        threadId: botThreadId,
        messageId: MessageId.make(`message:bot-mention:${botThreadId}:${uuid}`),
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
            : Effect.logWarning("dispatching Bot mention wake failed", {
                botThreadId,
                sourceThreadId: sourceThread.id,
                cause,
              }),
        ),
      );
  });

  const start: BotWatchReactor["Service"]["start"] = Effect.fn("BotWatchReactor.start")(
    function* () {
      const scope = yield* Effect.scope;
      const milestones = yield* hub.subscribe();
      yield* forkParked(
        Stream.runForEach(milestones, (event) => handleMilestone(event, scope)).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot milestone watch stream failed", { cause }),
          ),
        ),
      );
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) =>
          handleDomainEvent(event).pipe(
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

  return BotWatchReactor.of({ start });
});

export const layer = Layer.effect(BotWatchReactor, make);
