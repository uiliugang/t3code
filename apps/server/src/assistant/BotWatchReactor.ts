import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type MilestoneEvent,
  type OrchestrationMessageContext,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Notification,
  type OrchestrationV2ThreadShell,
  type ThreadId,
  TrimmedNonEmptyString,
  effectiveBotName,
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
import * as BotService from "./BotService.ts";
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

const make = Effect.gen(function* () {
  const hub = yield* MilestoneHub.MilestoneHub;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const botService = yield* BotService.BotService;
  const watchdog = yield* Effect.serviceOption(BotWatchdogService.BotWatchdogService);
  const random = yield* SecureRandom.SecureRandom;

  const failureWakeCounts = new Map<ThreadId, number>();
  const notifiedMentionMessageIds = new Set<MessageId>();
  let pendingWakes: Array<PendingWakeItem> = [];
  let flushScheduled = false;

  const rememberMentionMessageId = (id: MessageId) => {
    notifiedMentionMessageIds.add(id);
    if (notifiedMentionMessageIds.size > MAX_TRACKED_MENTION_IDS) {
      const oldest = notifiedMentionMessageIds.values().next().value;
      if (oldest !== undefined) notifiedMentionMessageIds.delete(oldest);
    }
  };

  const flushWakes = Effect.fn("BotWatchReactor.flushWakes")(function* () {
    yield* Effect.sleep(COALESCE_WINDOW);
    const batch = pendingWakes;
    pendingWakes = [];
    flushScheduled = false;
    if (batch.length === 0) return;

    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!settings?.botEnabled || settings.botThreadId === null) return;
    const botThreadId = settings.botThreadId;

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

    const actionable =
      (event.type === "thread.run_settled" &&
        (event.outcome === "completed" || event.outcome === "failed")) ||
      (event.type === "thread.needs_input" &&
        (event.kind === "user_input" || event.kind === "approval")) ||
      (event.type === "pr.watch_wake" && (event.watchEnded || event.outcome === "completed"));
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

    pendingWakes.push({ event, thread, escalation });
    if (!flushScheduled) {
      flushScheduled = true;
      yield* flushWakes().pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Bot wake flush failed", { cause }),
        ),
        Effect.forkIn(scope),
      );
    }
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
