import {
  CommandId,
  type MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type PullRequestAutoMergeSettlementSkipReason,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  derivePendingBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import type * as SecureRandom from "effect/crypto/SecureRandom";

import type * as Orchestrator from "./Orchestrator.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";
import type * as ThreadManagementService from "./ThreadManagementService.ts";

export const THREAD_SETTLE_RECORD_FIELDS = [
  "runs",
  "runtimeRequests",
  "providerThreads",
  "turnItems",
] as const;

export const THREAD_SETTLE_RECORD_FILTER = {
  // Background work ignores rolled-back runs, so it has to see them.
  runStatuses: ["preparing", "starting", "running", "waiting", "queued", "rolled_back"] as const,
  latestRunLimit: 1,
  runtimeRequestStatuses: ["pending"] as const,
  turnItemTypes: ["command_execution", "dynamic_tool", "subagent"] as const,
  turnItemStatuses: ["pending", "running", "waiting"] as const,
} satisfies ProjectionStore.ProjectionRecordFilter;

const ACTIVE_SETTLE_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

interface ThreadSettleEvaluation {
  readonly pendingRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly automaticQueuedRuns: ReadonlyArray<OrchestrationV2Run>;
  readonly activeRun: OrchestrationV2Run | undefined;
  readonly blockingRequestExists: boolean;
  readonly runningRunExists: boolean;
  readonly queuedMessageExists: boolean;
  readonly awaitedSessionWorkExists: boolean;
}

export function evaluateThreadSettleState(input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly latestStartedRun: OrchestrationV2Run | undefined;
  readonly queuedMessages: ReadonlyMap<MessageId, OrchestrationV2ConversationMessage>;
  readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly activeProviderThreadId: OrchestrationV2ThreadShell["activeProviderThreadId"];
}): ThreadSettleEvaluation {
  const automaticMessageIds = new Set(
    [...input.queuedMessages.values()]
      .filter(
        (message) =>
          message.role === "user" &&
          (message.createdBy !== "user" ||
            message.scheduledTaskId !== undefined ||
            message.notification !== undefined ||
            message.delegatedCompletion !== undefined),
      )
      .map((message) => message.id),
  );
  const automaticQueuedRuns = input.runs.filter(
    (run) => run.status === "queued" && automaticMessageIds.has(run.userMessageId),
  );
  const activeRun = input.runs.reduce<OrchestrationV2Run | undefined>(
    (latest, run) =>
      ACTIVE_SETTLE_RUN_STATUSES.has(run.status) &&
      (latest === undefined || run.ordinal > latest.ordinal)
        ? run
        : latest,
    undefined,
  );
  const runningRunExists = activeRun !== undefined;
  const queuedMessageExists = input.runs.some(
    (run) => run.status === "queued" && !automaticQueuedRuns.includes(run),
  );
  const pendingRequests = input.runtimeRequests.filter((request) => request.status === "pending");
  const blockingRequestExists = pendingRequests.some(
    (request) => request.kind !== "user_input" || request.responseCapability.type !== "message",
  );
  // Settling detaches the provider session, which ends the work running inside it. Hold for
  // the work auto-settle waits on. Delegated tasks run in their own thread and survive.
  const awaitedSessionWorkExists =
    !runningRunExists &&
    backgroundWorkHoldsCompletion(
      derivePendingBackgroundWork({
        latestRun: input.latestStartedRun,
        providerThreads: input.providerThreads,
        turnItems: input.turnItems.filter(
          (item) => item.type !== "subagent" || item.origin !== "app_owned",
        ),
        activeProviderThreadId: input.activeProviderThreadId,
        runs: input.runs,
      }),
    );
  return {
    pendingRequests,
    automaticQueuedRuns,
    activeRun,
    blockingRequestExists,
    runningRunExists,
    queuedMessageExists,
    awaitedSessionWorkExists,
  };
}

type ThreadSettleBlocker =
  | { readonly kind: "already-closed" }
  | { readonly kind: "already-settled" }
  | { readonly kind: "ready" }
  | { readonly kind: "running"; readonly runId: RunId }
  | { readonly kind: "blocked"; readonly reason: PullRequestAutoMergeSettlementSkipReason };

const inspectThreadSettleBlocker = Effect.fn("orchestrationV2.inspectThreadSettleBlocker")(
  function* (
    projectionStore: ProjectionStore.ProjectionStoreV2["Service"],
    threadId: ThreadId,
  ): Effect.fn.Return<ThreadSettleBlocker> {
    const recordsExit = yield* Effect.exit(
      projectionStore.getThreadRecords(
        threadId,
        THREAD_SETTLE_RECORD_FIELDS,
        THREAD_SETTLE_RECORD_FILTER,
      ),
    );
    if (Exit.isFailure(recordsExit)) {
      if (Cause.hasInterruptsOnly(recordsExit.cause)) {
        return yield* Effect.interrupt;
      }
      const error = Option.getOrUndefined(Cause.findErrorOption(recordsExit.cause));
      if (error?._tag === "ProjectionStoreThreadNotFoundError") {
        return { kind: "already-closed" };
      }
      yield* Effect.logWarning("could not inspect thread settlement state", {
        threadId,
        cause: recordsExit.cause,
      });
      return { kind: "blocked", reason: "unknown" };
    }
    const records = recordsExit.value;
    if (records.thread.deletedAt !== null || records.thread.archivedAt !== null) {
      return { kind: "already-closed" };
    }
    if (records.thread.settledOverride === "settled" || records.thread.settledAt !== null) {
      return { kind: "already-settled" };
    }
    const queuedRuns = records.runs.filter((run) => run.status === "queued");
    let latestStartedRun: OrchestrationV2Run | undefined = records.runs.at(-1);
    if (latestStartedRun?.status === "queued") {
      const latestRunExit = yield* Effect.exit(
        projectionStore.getThreadRecords(threadId, ["runs"], {
          latestRunLimit: queuedRuns.length + 1,
        }),
      );
      if (Exit.isFailure(latestRunExit)) {
        if (Cause.hasInterruptsOnly(latestRunExit.cause)) {
          return yield* Effect.interrupt;
        }
        const error = Option.getOrUndefined(Cause.findErrorOption(latestRunExit.cause));
        if (error?._tag === "ProjectionStoreThreadNotFoundError") {
          return { kind: "already-closed" };
        }
        yield* Effect.logWarning("could not inspect latest started run for thread settlement", {
          threadId,
          cause: latestRunExit.cause,
        });
        return { kind: "blocked", reason: "unknown" };
      }
      latestStartedRun = latestRunExit.value.runs.findLast((run) => run.status !== "queued");
    }
    let queuedMessages: ReadonlyMap<MessageId, OrchestrationV2ConversationMessage> = new Map();
    if (queuedRuns.length > 0) {
      const messagesExit = yield* Effect.exit(
        projectionStore.getMessagesById(
          threadId,
          queuedRuns.map((run) => run.userMessageId),
        ),
      );
      if (Exit.isFailure(messagesExit)) {
        if (Cause.hasInterruptsOnly(messagesExit.cause)) {
          return yield* Effect.interrupt;
        }
        const error = Option.getOrUndefined(Cause.findErrorOption(messagesExit.cause));
        if (error?._tag === "ProjectionStoreThreadNotFoundError") {
          return { kind: "already-closed" };
        }
        yield* Effect.logWarning("could not inspect queued messages for thread settlement", {
          threadId,
          cause: messagesExit.cause,
        });
        return { kind: "blocked", reason: "unknown" };
      }
      queuedMessages = messagesExit.value;
    }
    const state = evaluateThreadSettleState({
      runs: records.runs,
      latestStartedRun,
      queuedMessages,
      runtimeRequests: records.runtimeRequests,
      providerThreads: records.providerThreads,
      turnItems: records.turnItems,
      activeProviderThreadId: records.thread.activeProviderThreadId,
    });
    if (state.blockingRequestExists) {
      return { kind: "blocked", reason: "waiting-on-user" };
    }
    // Check user-queued messages before deferring on an active run, since closeAfterRun
    // intentionally keeps the thread open when a user message is queued behind the run.
    if (state.queuedMessageExists) {
      return { kind: "blocked", reason: "queued-message" };
    }
    if (state.activeRun !== undefined) {
      // closeAfterRun only waits on notification / delegatedCompletion wakes; any other queued
      // run (such as a scheduled task or non-notification message) cancels deferred settlement.
      const supersedingQueuedBehindRun = queuedRuns.some((candidate) => {
        if (candidate.ordinal <= state.activeRun!.ordinal) return false;
        const message = queuedMessages.get(candidate.userMessageId);
        return (
          message === undefined ||
          (message.notification === undefined && message.delegatedCompletion === undefined)
        );
      });
      if (supersedingQueuedBehindRun) {
        return { kind: "blocked", reason: "queued-message" };
      }
      return {
        kind: "running",
        runId: state.activeRun.id,
      };
    }
    if (state.awaitedSessionWorkExists) {
      return { kind: "blocked", reason: "background-work" };
    }
    return { kind: "ready" };
  },
);

function inspectThreadSettleBlockerFromShell(
  shell: OrchestrationV2ThreadShell | null,
): ThreadSettleBlocker {
  if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) {
    return { kind: "already-closed" };
  }
  if (shell.settledOverride === "settled" || shell.settledAt !== null) {
    return { kind: "already-settled" };
  }
  if (shell.pendingRuntimeRequest !== null && shell.pendingRuntimeRequest.blocking !== false) {
    return { kind: "blocked", reason: "waiting-on-user" };
  }
  if (shell.activeRunId !== null) {
    return { kind: "running", runId: shell.activeRunId };
  }
  if (shell.activityRunStatus != null) {
    return { kind: "blocked", reason: "running" };
  }
  if (backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? [])) {
    return { kind: "blocked", reason: "background-work" };
  }
  return { kind: "blocked", reason: "unknown" };
}

export type PostMergeSettlementOutcome =
  | { readonly status: "settled" }
  | { readonly status: "deferred" }
  | {
      readonly status: "skipped";
      readonly reason: PullRequestAutoMergeSettlementSkipReason;
    };

export const settleThreadAfterMerge = Effect.fn("orchestrationV2.settleThreadAfterMerge")(
  function* (input: {
    readonly engine: Orchestrator.OrchestratorV2["Service"];
    readonly projectionStore: Option.Option<ProjectionStore.ProjectionStoreV2["Service"]>;
    readonly threadManagement: Option.Option<
      ThreadManagementService.ThreadManagementService["Service"]
    >;
    readonly random: SecureRandom.SecureRandom["Service"];
    readonly threadId: ThreadId;
  }): Effect.fn.Return<PostMergeSettlementOutcome> {
    // Covered by settleThreadAfterMerge's span.
    const dispatchSettle = Effect.fnUntraced(function* () {
      const uuid = yield* input.random.uuidV4().pipe(Effect.orDie);
      return yield* input.engine.dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`server:pr-auto-merge-settle:${input.threadId}:${uuid}`),
        threadId: input.threadId,
      });
    });

    const firstExit = yield* Effect.exit(dispatchSettle());
    if (Exit.isSuccess(firstExit)) {
      return { status: "settled" };
    }
    if (Cause.hasInterruptsOnly(firstExit.cause)) {
      return yield* Effect.interrupt;
    }
    const firstError = Option.getOrUndefined(Cause.findErrorOption(firstExit.cause));
    if (firstError?._tag !== "OrchestratorDispatchError") {
      yield* Effect.logWarning("post-merge thread settlement failed", {
        threadId: input.threadId,
        cause: firstExit.cause,
      });
      return { status: "skipped", reason: "unknown" };
    }

    const blocker: ThreadSettleBlocker = Option.isSome(input.projectionStore)
      ? yield* inspectThreadSettleBlocker(input.projectionStore.value, input.threadId)
      : yield* input.engine.getThreadShell(input.threadId).pipe(
          Effect.map(inspectThreadSettleBlockerFromShell),
          Effect.orElseSucceed(() => ({ kind: "blocked", reason: "unknown" }) as const),
        );

    if (blocker.kind === "already-closed" || blocker.kind === "already-settled") {
      return { status: "settled" };
    }
    if (blocker.kind === "ready") {
      const retryExit = yield* Effect.exit(dispatchSettle());
      if (Exit.isSuccess(retryExit)) {
        return { status: "settled" };
      }
      if (Cause.hasInterruptsOnly(retryExit.cause)) {
        return yield* Effect.interrupt;
      }
      yield* Effect.logWarning("post-merge thread settlement retry failed", {
        threadId: input.threadId,
        cause: retryExit.cause,
      });
      return { status: "skipped", reason: "unknown" };
    }
    if (blocker.kind === "running") {
      if (Option.isSome(input.threadManagement)) {
        const uuid = yield* input.random.uuidV4().pipe(Effect.orDie);
        const deferExit = yield* Effect.exit(
          input.threadManagement.value.closeThread({
            action: "settle",
            threadId: input.threadId,
            commandId: CommandId.make(
              `server:pr-auto-merge-settle-defer:${input.threadId}:${uuid}`,
            ),
            byOwnAgent: false,
            deferRunId: blocker.runId,
          }),
        );
        if (Exit.isSuccess(deferExit)) {
          return "settlesWhenTurnEnds" in deferExit.value
            ? { status: "deferred" }
            : { status: "settled" };
        }
        if (Cause.hasInterruptsOnly(deferExit.cause)) {
          return yield* Effect.interrupt;
        }
        const shellAfterExit = yield* Effect.exit(input.engine.getThreadShell(input.threadId));
        if (Exit.isFailure(shellAfterExit)) {
          if (Cause.hasInterruptsOnly(shellAfterExit.cause)) {
            return yield* Effect.interrupt;
          }
        } else {
          const blockerAfter = inspectThreadSettleBlockerFromShell(shellAfterExit.value);
          if (blockerAfter.kind === "already-closed" || blockerAfter.kind === "already-settled") {
            return { status: "settled" };
          }
        }
        yield* Effect.logWarning("could not schedule deferred post-merge thread settlement", {
          threadId: input.threadId,
          runId: blocker.runId,
          cause: deferExit.cause,
        });
      }
      return { status: "skipped", reason: "running" };
    }
    return { status: "skipped", reason: blocker.reason };
  },
);
