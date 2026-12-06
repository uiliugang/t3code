import {
  CommandId,
  MessageId,
  type MilestoneEvent,
  type OrchestrationV2Notification,
  type OrchestrationV2ThreadShell,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";

const COALESCE_WINDOW = "2 seconds";
const MAX_CONSECUTIVE_FAILURE_WAKES = 3;
const ESCALATION_FAILURE_WAKE = MAX_CONSECUTIVE_FAILURE_WAKES + 1;

interface PendingWakeItem {
  readonly event: MilestoneEvent;
  readonly thread: OrchestrationV2ThreadShell;
  readonly escalation: boolean;
}

export class FirstMateWatchReactor extends Context.Service<
  FirstMateWatchReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/assistant/FirstMateWatchReactor") {}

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
  const random = yield* SecureRandom.SecureRandom;

  const failureWakeCounts = new Map<ThreadId, number>();
  let pendingWakes: Array<PendingWakeItem> = [];
  let flushScheduled = false;

  const flushWakes = Effect.fn("FirstMateWatchReactor.flushWakes")(function* () {
    yield* Effect.sleep(COALESCE_WINDOW);
    const batch = pendingWakes;
    pendingWakes = [];
    flushScheduled = false;
    if (batch.length === 0) return;

    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!settings?.firstMateEnabled || settings.firstMateThreadId === null) return;
    const firstMateThreadId = settings.firstMateThreadId;

    const firstMateShell = yield* projections
      .getThreadShell(firstMateThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (
      firstMateShell === null ||
      firstMateShell.deletedAt !== null ||
      firstMateShell.archivedAt !== null
    ) {
      return;
    }

    const environmentId = yield* environment.getEnvironmentId;
    const lines = batch.map((item) =>
      formatWakeItem(
        item,
        formatThreadLink({ environmentId, threadId: item.thread.id }, item.thread.title),
        settings.firstMateAutoRemediate,
      ),
    );
    const text = ["First Mate fleet supervision update:", "", ...lines].join("\n");
    const uuid = yield* random.uuidV4().pipe(Effect.orDie);
    yield* engine
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:first-mate-wake:${firstMateThreadId}:${uuid}`),
        threadId: firstMateThreadId,
        messageId: MessageId.make(`message:first-mate-wake:${firstMateThreadId}:${uuid}`),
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
            : Effect.logWarning("dispatching First Mate wake failed", {
                firstMateThreadId,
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

    const actionable =
      (event.type === "thread.run_settled" &&
        (event.outcome === "completed" || event.outcome === "failed")) ||
      (event.type === "thread.needs_input" &&
        (event.kind === "user_input" || event.kind === "approval")) ||
      (event.type === "pr.watch_wake" && (event.watchEnded || event.outcome === "completed"));
    if (!actionable) return;

    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!settings?.firstMateEnabled || settings.firstMateThreadId === null) return;
    if (event.threadId === settings.firstMateThreadId) return;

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

    if (settings.firstMateExcludedThreadIds.includes(thread.id)) return;
    const supervised =
      settings.firstMateGlobalSupervision || settings.firstMateWatchedThreadIds.includes(thread.id);
    if (!supervised) return;

    let escalation = false;
    if (event.type === "thread.run_settled" && event.outcome === "failed") {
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
            : Effect.logWarning("First Mate wake flush failed", { cause }),
        ),
        Effect.forkIn(scope),
      );
    }
  });

  const start: FirstMateWatchReactor["Service"]["start"] = Effect.fn("FirstMateWatchReactor.start")(
    function* () {
      const scope = yield* Effect.scope;
      const milestones = yield* hub.subscribe();
      yield* forkParked(
        Stream.runForEach(milestones, (event) => handleMilestone(event, scope)).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("First Mate milestone watch stream failed", { cause }),
          ),
        ),
      );
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) =>
          Effect.sync(() => {
            if (
              event.type === "message.updated" &&
              event.payload.role === "user" &&
              event.payload.createdBy === "user"
            ) {
              failureWakeCounts.delete(event.threadId);
            }
          }),
        ).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("First Mate domain event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return FirstMateWatchReactor.of({ start });
});

export const layer = Layer.effect(FirstMateWatchReactor, make);
