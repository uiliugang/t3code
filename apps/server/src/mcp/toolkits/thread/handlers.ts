import {
  CommandId,
  type ProviderUserInputAnswers,
  type RuntimeRequestId,
  MessageId,
  ThreadId,
  IssueTrackerKind,
  type ProjectId,
  type WorkItemId,
  type OrchestrationV2ThreadProjection,
  type RunId,
  OrchestratorMcpFailure,
  type OrchestrationV2Command,
  isBotLaneThreadId,
} from "@t3tools/contracts";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { modelSelectionCommandType } from "@t3tools/shared/model";
import { topOfPinnedRunOrderKey } from "@t3tools/shared/pinOrderKey";

import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  dispatchFailure,
  newCommandId,
  readCaller,
  readThread,
  unavailable,
} from "../../threadAccess.ts";
import { providerOptionDescriptors, refuseAgentModePick } from "../../delegatedTaskModes.ts";
import { firstLineTitle } from "../../firstLineTitle.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import type * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import { verificationBlock } from "../../../work-items/decide.ts";
import * as WorkItems from "../../../work-items/WorkItemService.ts";
import * as BotMemoryEvolutionService from "../../../assistant/BotMemoryEvolutionService.ts";
import * as BotMemoryService from "../../../assistant/BotMemoryService.ts";
import * as BotSupervisionLaneService from "../../../assistant/BotSupervisionLaneService.ts";
import * as BotWatchReactor from "../../../assistant/BotWatchReactor.ts";
import * as TrackerIssues from "../../../issue/IssueService.ts";
import * as RequirementIssues from "../../../sourceControl/IssueService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import { readBotStatus } from "../../../assistant/botStatus.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { queuedRunsInDeliveryOrder } from "../../../orchestration-v2/QueuedRunOrder.ts";
import { rejectionText } from "../../../orchestration-v2/runOutput.ts";
import { SKILL_REQUIRES_NEW_TURN } from "../../../orchestration-v2/UserFacingErrors.ts";
import {
  readOptionalUpdateBotSupervisionLists,
  watchBotLaunchedThreadInSettings,
} from "../../../assistant/botSupervisionLists.ts";
import { ThreadToolkit } from "./tools.ts";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const MARK = /^\p{M}/u;

// Keep whole grapheme clusters within the code point limit so a flag or joined emoji is never cut.
function cutQueuedText(text: string, limit: number) {
  const starts: number[] = [];
  let count = 0;
  for (const { index, segment } of graphemes.segment(text)) {
    count += Array.from(segment).length;
    if (count > limit) {
      // Segmenter splits some dependent vowel signs (Myanmar ါ) off their letter; drop the letter too.
      let end = index;
      while (end > 0 && MARK.test(text.slice(end, end + 2))) end = starts.pop() ?? 0;
      return { text: text.slice(0, end), truncated: true };
    }
    starts.push(index);
  }
  return { text, truncated: false };
}

export function queueEntry(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  runId: RunId,
  limit: number,
) {
  const run = projection.runs.find((run) => run.id === runId && run.status === "queued");
  const message = projection.messages.find((message) => message.id === run?.userMessageId);
  if (run === undefined || message === undefined) return undefined;
  return {
    queuedRunId: run.id,
    messageVersion: message.queuedEditVersion ?? 0,
    ...cutQueuedText(message.text, limit),
  };
}
const dispatch = Effect.fn("mcp.dispatchThreadCommand")(function* (
  threadId: ThreadId | undefined,
  command: (common: { commandId: CommandId; threadId: ThreadId }) => OrchestrationV2Command,
) {
  const { threads, projection } = yield* readThread(threadId);
  const result = yield* threads
    .dispatch(command({ commandId: yield* newCommandId(), threadId: projection.thread.id }))
    .pipe(Effect.mapError(dispatchFailure));
  return { sequence: result.sequence };
});

const encodeApproval = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const promoteQueuedMessage = Effect.fn("mcp.promoteQueuedMessage")(function* (
  threadId: ThreadId | undefined,
  queuedRunId: RunId,
  targetRunId: RunId,
) {
  const key = "restart-for-skill";
  const reply = yield* McpClientInput.answered(key);
  const { threads, projection } = yield* readThread(threadId, ["runs", "messages"], {
    runIds: [queuedRunId, targetRunId],
    messageRunIds: [queuedRunId],
    messageRoles: ["user"],
  });
  const target = projection.runs.find((run) => run.id === targetRunId);
  const queued = projection.runs.find((run) => run.id === queuedRunId);
  const message = projection.messages.find((entry) => entry.id === queued?.userMessageId);
  const attempt = target?.activeAttemptId;
  const ids = { threadId: projection.thread.id, queuedRunId, targetRunId };
  // A sessionless approval repeats the tool call. Never steer an edited message on that retry.
  if (!reply) {
    const result = yield* threads
      .dispatch({
        ...ids,
        commandId: yield* newCommandId(),
        type: "queued-message.promote-to-steer",
      })
      .pipe(Effect.mapError(dispatchFailure), Effect.result);
    if (result._tag === "Success") return { sequence: result.success.sequence };
    if (result.failure.message !== SKILL_REQUIRES_NEW_TURN) return yield* result.failure;
  }
  if (!attempt || !message || queued?.status !== "queued" || target.status !== "running")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The turn or queue changed. Check the queue and try again.",
    });
  const expectedMessageVersion = message.queuedEditVersion ?? 0;
  const state = yield* encodeApproval([
    key,
    ids.threadId,
    queuedRunId,
    targetRunId,
    attempt,
    expectedMessageVersion,
  ]).pipe(Effect.orDie);
  const approved = reply
    ? reply.answer === "accepted" && reply.state === state
    : (yield* McpClientInput.askApproval({
        key,
        state,
        message:
          "Stop the current turn and run the first queued skill now? Cancel to keep it queued.",
      })) === "accepted";
  if (!approved)
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "No current approval to stop this turn. Check the queue before trying again.",
    });
  return yield* dispatch(ids.threadId, (common) => ({
    ...common,
    type: "queued-message.restart-for-skill",
    queuedRunId,
    targetRunId,
    restartForSkillAttemptId: attempt,
    expectedMessageVersion,
  }));
});

/**
 * Places an agent pin at the top of the Pinned section, as a client pin is placed.
 * Without a key the sidebar sorts the pin below every keyed pin. Ordering is
 * best effort: if the index cannot be read, the pin still lands, keyless.
 */
const topOfPinnedRunKey = Effect.fn("mcp.topOfPinnedRunKey")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "listActiveShellIndex">,
) {
  const index = yield* threads.listActiveShellIndex().pipe(Effect.orElseSucceed(() => null));
  if (index === null) return undefined;
  const pinnedKeys = index.flatMap((entry) => (entry.pinnedAt == null ? [] : [entry.pinOrderKey]));
  return topOfPinnedRunOrderKey(pinnedKeys) ?? undefined;
});

const decodeQuotedQuestionId = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));

function unwrapQuotedQuestionId(key: string, questionIds: ReadonlySet<string>): string | undefined {
  if (key.length < 2 || !key.startsWith('"') || !key.endsWith('"')) return undefined;
  const parsed = decodeQuotedQuestionId(key);
  if (Option.isSome(parsed) && questionIds.has(parsed.value)) {
    return parsed.value;
  }
  const stripped = key.slice(1, -1);
  return questionIds.has(stripped) ? stripped : undefined;
}

/**
 * Some MCP tool-call harnesses (such as Antigravity/Gemini) wrap non-identifier object keys
 * like `"0"` or full-sentence question IDs in literal double quotes (`"\"0\""`).
 * When a key does not match a pending question ID directly, unwrap one pair of quotes if doing so
 * unambiguously matches a question ID not already answered directly.
 */
export function normalizeAnswerKeys(
  answers: ProviderUserInputAnswers,
  questionIds: ReadonlySet<string>,
): ProviderUserInputAnswers {
  const remapped = new Map<string, string>();
  const targetCounts = new Map<string, number>();

  for (const key of Object.keys(answers)) {
    if (questionIds.has(key)) continue;
    const unwrapped = unwrapQuotedQuestionId(key, questionIds);
    if (unwrapped === undefined || Object.hasOwn(answers, unwrapped)) continue;
    remapped.set(key, unwrapped);
    targetCounts.set(unwrapped, (targetCounts.get(unwrapped) ?? 0) + 1);
  }

  if (remapped.size === 0) return answers;

  let changed = false;
  const normalized = Object.fromEntries(
    Object.entries(answers).map(([key, value]) => {
      const target = remapped.get(key);
      if (target !== undefined && targetCounts.get(target) === 1) {
        changed = true;
        return [target, value] as const;
      }
      return [key, value] as const;
    }),
  );
  return changed ? normalized : answers;
}

const readQuestion = Effect.fn("mcp.readQuestion")(function* (input: {
  threadId?: ThreadId | undefined;
  requestId: RuntimeRequestId;
}) {
  const context = yield* readThread(input.threadId, ["runtimeRequests", "turnItems"], {
    turnItemRequestIds: [input.requestId],
  });
  const request = context.projection.runtimeRequests.find(
    (request) => request.id === input.requestId && request.kind === "user_input",
  );
  const item = context.projection.turnItems.find(
    (item) => item.type === "user_input_request" && item.requestId === input.requestId,
  );
  if (request === undefined || item?.type !== "user_input_request")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The pending user-input request was not found.",
    });
  if (request.status !== "pending")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        request.status === "resolved"
          ? "The user-input request was already answered."
          : `The user-input request is no longer pending (${request.status}).`,
    });
  return { ...context, request, item };
});
/** A field the chosen action needs. `null` counts as given, as in `beforeRunId: null`. */
const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `This action needs \`${name}\`.`,
        }),
      )
    : Effect.succeed(value);
const workItemFailure = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

const botEnabled = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.botThreadId === null)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Bot is turned off on this machine.",
    });
  if (scope.thread !== undefined && !McpInvocationContext.isBotCaller(scope))
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only the Bot or its supervision lanes can manage Bot work.",
    });
});

const requireWorkItems = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(WorkItems.WorkItemService);
  if (Option.isNone(service))
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Task storage is unavailable.",
    });
  return service.value;
});

const proposalFromInput = Effect.fn("mcp.botProposalFromInput")(function* (input: {
  projectId: ProjectId;
  title: string;
  body?: string | undefined;
  tracker?: IssueTrackerKind | undefined;
  scope?: string | undefined;
  host?: string | undefined;
  labels?: ReadonlyArray<string> | undefined;
  assignees?: ReadonlyArray<string> | undefined;
  sourceThreadId?: ThreadId | undefined;
  workItemId?: WorkItemId | undefined;
}) {
  const trackerIssues = yield* Effect.serviceOption(TrackerIssues.IssueService);
  const requirementIssues = yield* Effect.serviceOption(RequirementIssues.IssueService);
  const projectId = input.projectId;
  let tracker = input.tracker;
  if (tracker === undefined) {
    // A git-host tracker resolves through its binding; a Meituan-only project falls back to its
    // requirement source.
    if (Option.isSome(trackerIssues)) {
      const resolved = yield* Effect.result(trackerIssues.value.projectScope(projectId));
      if (resolved._tag === "Success") tracker = resolved.success.tracker;
    }
    if (tracker === undefined && Option.isSome(requirementIssues)) {
      const resolved = yield* requirementIssues.value
        .sources({ projectIds: [projectId] })
        .pipe(Effect.mapError(unavailable));
      const first = resolved[0]?.sources[0];
      if (first !== undefined) tracker = IssueTrackerKind.make(first.provider);
    }
  }
  if (tracker === undefined)
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "This project has no issue tracker configured. Pass `tracker` and its scope.",
    });

  const common = {
    projectId,
    title: input.title,
    ...(input.body === undefined ? {} : { body: input.body }),
    ...(input.labels === undefined ? {} : { labels: [...input.labels] }),
    ...(input.assignees === undefined ? {} : { assignees: [...input.assignees] }),
    ...(input.sourceThreadId === undefined ? {} : { sourceThreadId: input.sourceThreadId }),
    ...(input.workItemId === undefined ? {} : { workItemId: input.workItemId }),
  } as const;

  if (tracker === "meituan") {
    if (Option.isNone(requirementIssues))
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Meituan issue sources are unavailable in this environment.",
      });
    const resolved = yield* requirementIssues.value
      .sources({ projectIds: [projectId] })
      .pipe(Effect.mapError(unavailable));
    const source = (resolved[0]?.sources ?? []).find(
      (candidate) =>
        candidate.provider === "meituan" &&
        (input.scope === undefined || candidate.scope === input.scope) &&
        (input.host === undefined || candidate.host === input.host),
    );
    if (source === undefined)
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Choose a Meituan issue source configured for this project.",
      });
    return {
      ...common,
      tracker: IssueTrackerKind.make("meituan"),
      scope: source.scope,
      host: source.host,
    };
  }

  if (Option.isNone(trackerIssues))
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Issue trackers are unavailable in this environment.",
    });
  const resolved = yield* trackerIssues.value
    .projectScope(projectId, input.scope === undefined ? undefined : { scope: input.scope })
    .pipe(Effect.mapError(unavailable));
  if (resolved.tracker !== tracker)
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `This project is not bound to the ${tracker} tracker.`,
    });
  return {
    ...common,
    tracker: IssueTrackerKind.make(tracker),
    scope: resolved.scope,
    host: resolved.host,
  };
});

const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle);

export const layer = McpToolAccess.toLayer(ThreadToolkit, {
  t3_bot_lane_escalate: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      yield* botEnabled;
      const scope = yield* McpInvocationContext.McpInvocationContext;
      if (scope.thread === undefined || !isBotLaneThreadId(scope.thread.threadId)) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Only a supervision lane can escalate to the Bot router.",
        });
      }
      const lane = yield* Effect.serviceOption(BotSupervisionLaneService.BotSupervisionLaneService);
      if (Option.isNone(lane)) return yield* unavailable();
      const result = yield* lane.value.escalateFromLane({
        laneThreadId: scope.thread.threadId,
        kind: input.kind,
        summary: input.summary,
        ...(input.detail === undefined ? {} : { detail: input.detail }),
        ...(input.sourceRunId === undefined ? {} : { sourceRunId: input.sourceRunId }),
      });
      switch (result.reason) {
        case "escalated":
        case "duplicate":
        case "superseded":
          return result;
        case "invalid_lane":
        case "disabled":
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: result.message,
          });
        case "not_supervised":
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: result.message,
          });
        case "unavailable":
        case "dispatch_failed":
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: result.message,
          });
      }
    }),
  ),
  run_scheduled_task_now: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scheduler = yield* ScheduledTasks.ScheduledTaskService;
      const { tasks } = yield* scheduler.list().pipe(Effect.mapError(unavailable));
      if (!tasks.some((task) => task.id === input.taskId))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The scheduled task was not found.",
        });
      const { task, threadId } = yield* scheduler
        .runNow({ id: input.taskId })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      const scope = yield* McpInvocationContext.McpInvocationContext;
      return {
        taskId: task.id,
        threadId,
        ...(threadId === null
          ? {}
          : {
              link: McpInvocationContext.threadLinkFor(scope, threadId),
            }),
        lastRunStatus:
          task.lastRunStatus === "succeeded" && (task.lastRunQueued || task.lastRunInProgress)
            ? "running"
            : task.lastRunStatus,
        ...(task.lastRunQueued ? { lastRunQueued: true } : {}),
        lastRunError: task.lastRunError,
        runCount: task.runCount,
        nextRunAt: task.nextRunAt,
      };
    }),
  ),
  t3_thread_search: McpToolAccess.readsHistory((input) =>
    Effect.gen(function* () {
      const { caller } = yield* readCaller();
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadSearch = yield* ThreadSearch.ThreadSearch;
      const { matches } = yield* threadSearch
        .searchThreads({ ...input, projectId: input.projectId ?? caller?.projectId })
        .pipe(Effect.mapError(unavailable));
      return {
        currentThreadId: scope.thread?.threadId ?? null,
        matches: matches.map((match) => ({
          ...match,
          link: McpInvocationContext.threadLinkFor(scope, match.threadId, match.title),
        })),
      };
    }),
  ),
  t3_thread_transfer: McpToolAccess.either(
    (input) => input.action === "status",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projection } = yield* readThread(input.threadId, ["contextTransfers"]);
        return {
          transfers: projection.contextTransfers.map(
            ({ id, sourceThreadId, targetThreadId, status }) => ({
              id,
              sourceThreadId,
              targetThreadId,
              status,
            }),
          ),
        };
      }),
    ),
    McpToolAccess.writesThreads(
      (input) => [input.threadId, input.targetThreadId],
      (input) =>
        Effect.gen(function* () {
          const sourcePoint = input.sourcePoint ?? { type: "latest_stable" as const };
          const { threads, projection } = yield* readThread(input.threadId);
          const commandId = yield* newCommandId();
          if (input.action === "merge_back") {
            const targetThreadId = yield* required(input.targetThreadId, "targetThreadId");
            yield* readThread(targetThreadId);
            const result = yield* threads
              .dispatch({
                type: "thread.merge_back",
                commandId,
                sourceThreadId: projection.thread.id,
                targetThreadId,
                sourcePoint,
                createdBy: "agent",
                creationSource: "mcp",
              })
              .pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence, targetThreadId };
          }
          const targetThreadId = ThreadId.make(`${commandId}:fork`);
          const title = firstLineTitle(input.title);
          const result = yield* threads
            .dispatch({
              type: "thread.fork",
              commandId,
              sourceThreadId: projection.thread.id,
              targetThreadId,
              sourcePoint,
              ...(title === undefined ? {} : { title }),
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.mapError(dispatchFailure));
          return { sequence: result.sequence, targetThreadId };
        }),
    ),
  ),
  t3_thread_configure: McpToolAccess.either(
    (input) => input.modelSelection === undefined,
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const {
          projection: { thread },
        } = yield* readThread(input.threadId);
        return {
          threadId: thread.id,
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
        };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const modelSelection = yield* required(input.modelSelection, "modelSelection");
        const {
          threads,
          projection: { thread },
        } = yield* readThread(input.threadId);
        const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
        yield* refuseAgentModePick({
          callerRuntimeMode: (yield* readCaller()).limits.runtimeMode,
          picked: modelSelection.options,
          descriptors: providerOptionDescriptors(
            providers.find((provider) => provider.instanceId === modelSelection.instanceId),
          ),
          held:
            thread.modelSelection.instanceId === modelSelection.instanceId
              ? thread.modelSelection.options
              : undefined,
        });
        const type = modelSelectionCommandType(thread.providerInstanceId, modelSelection);
        const result = yield* threads
          .dispatch({ type, threadId: thread.id, commandId: yield* newCommandId(), modelSelection })
          .pipe(Effect.mapError(dispatchFailure));
        return { sequence: result.sequence };
      }),
    ),
  ),
  t3_pending_request: McpToolAccess.either(
    (input) => input.action !== "respond",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        if (input.action === "list") {
          const { projection } = yield* readThread(input.threadId, ["runtimeRequests"], {
            runtimeRequestStatuses: ["pending"],
          });
          return {
            requestIds: projection.runtimeRequests
              .filter((request) => request.kind === "user_input" && request.status === "pending")
              .map((request) => request.id),
          };
        }
        const requestId = yield* required(input.requestId, "requestId");
        const { item } = yield* readQuestion({ threadId: input.threadId, requestId });
        return { requestId, questions: item.questions };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const requestId = yield* required(input.requestId, "requestId");
        const answers = yield* required(input.answers, "answers");
        const { threads, projection, item } = yield* readQuestion({
          threadId: input.threadId,
          requestId,
        });
        const questionIds = new Set(item.questions.map((question) => question.id));
        const result = yield* threads
          .dispatch({
            type: "runtime-request.respond",
            threadId: projection.thread.id,
            commandId: yield* newCommandId(),
            requestId,
            answers: normalizeAnswerKeys(answers, questionIds),
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(Effect.mapError(dispatchFailure));
        return { sequence: result.sequence };
      }),
    ),
  ),
  t3_submit_output: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, threads } = yield* readCaller();
      if (scope.thread === undefined) return yield* unavailable();
      return yield* threads
        .submitRunOutput({
          threadId: scope.thread.threadId,
          commandId: yield* newCommandId(),
          json: input.json,
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "ThreadManagementRunOutputRejectedError"
              ? new OrchestratorMcpFailure({
                  code: "invalid_request",
                  // The agent wrote the value, so it is told what in it did not fit.
                  message: rejectionText(error),
                })
              : unavailable(),
          ),
        );
    }),
  ),
  t3_queue: McpToolAccess.either(
    (input) => input.action === "list" || input.action === "read",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { threads, projection: queued } = yield* readThread(input.threadId, ["runs"], {
          runStatuses: input.action === "list" ? ["queued", "running"] : ["queued"],
        });
        const messages = yield* threads
          .getMessagesById(
            queued.thread.id,
            queued.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
          )
          .pipe(Effect.mapError(unavailable));
        const projection = { runs: queued.runs, messages: [...messages.values()] };
        if (input.action === "list") {
          const active = queued.runs.findLast((run) => run.status === "running");
          const runs = queuedRunsInDeliveryOrder(projection);
          const cursor = input.cursor ?? 0;
          const end = cursor + (input.limit ?? 20);
          return {
            ...(active?.activeAttemptId
              ? { targetRunId: active.id, activeAttemptId: active.activeAttemptId }
              : {}),
            items: runs.slice(cursor, end).flatMap((run) => {
              const entry = queueEntry(projection, run.id, 1000);
              return entry === undefined ? [] : [entry];
            }),
            nextCursor: end < runs.length ? end : null,
          };
        }
        const queuedRunId = yield* required(input.queuedRunId, "queuedRunId");
        return (
          queueEntry(projection, queuedRunId, 16000) ??
          (yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The queued message was not found.",
          }))
        );
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const runId = yield* required(input.queuedRunId, "queuedRunId");
        switch (input.action) {
          case "edit": {
            const text = yield* required(input.text, "text");
            const { threads, projection } = yield* readThread(input.threadId);
            // An agent must not turn a person's queued message into a provider sign-out.
            const command = yield* ThreadMessageIntake.withQueuedAttachmentsOnSignOutText({
              type: "queued-run.edit",
              commandId: yield* newCommandId(),
              threadId: projection.thread.id,
              runId,
              text,
            }).pipe(
              Effect.mapError((error) =>
                error._tag === "EnvironmentAuthorizationError"
                  ? new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: "A queued message cannot be edited into a provider sign-out.",
                    })
                  : dispatchFailure(error),
              ),
            );
            const result = yield* threads
              .dispatch({ ...command, keepContextLinks: true })
              .pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence };
          }
          case "reorder": {
            const beforeRunId = yield* required(input.beforeRunId, "beforeRunId");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.reorder",
              runId,
              beforeRunId,
            }));
          }
          case "promote_to_steer": {
            const { targetRunId } = input;
            if (targetRunId === undefined) {
              const { threads, projection } = yield* readThread(input.threadId);
              const steered = yield* threads
                .steerQueuedRun({
                  threadId: projection.thread.id,
                  commandId: yield* newCommandId(),
                  queuedRunId: runId,
                })
                .pipe(Effect.mapError(dispatchFailure));
              if (steered) return { delivery: "steered" as const };
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  "The thread has no running turn that can take this message now, so it stays queued.",
              });
            }
            return yield* promoteQueuedMessage(input.threadId, runId, targetRunId);
          }
          default:
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.cancel",
              runId,
            }));
        }
      }),
    ),
  ),
  t3_thread_organize: writesThread((input) =>
    Effect.gen(function* () {
      const { threads, projection, caller } = yield* readThread(input.threadId);
      const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
      const byOwnAgent = caller?.id === projection.thread.id;
      if (input.action === "settle" || (input.action === "archive" && byOwnAgent)) {
        return yield* threads
          .closeThread({ ...common, action: input.action, byOwnAgent })
          .pipe(Effect.mapError(dispatchFailure));
      }
      let command: OrchestrationV2Command;
      switch (input.action) {
        case "snooze":
          command = {
            ...common,
            type: "thread.snooze",
            snoozedUntil: input.snoozedUntil ?? INDEFINITE_SNOOZE_UNTIL,
          };
          break;
        case "unsnooze":
        case "unsettle":
          command = { ...common, type: `thread.${input.action}`, reason: "user" };
          break;
        case "mark_unread":
          command = { ...common, type: "thread.mark-unread" };
          break;
        case "pin": {
          // Always send a key, as the client does: the reducer ignores it for a
          // thread that is already pinned, and a projection read before this
          // command can be stale if an unpin commits in between.
          const orderKey = yield* topOfPinnedRunKey(threads);
          command = { ...common, type: "thread.pin", ...(orderKey ? { orderKey } : {}) };
          break;
        }
        default:
          command = { ...common, type: `thread.${input.action}` };
      }
      const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
  t3_bot_status: McpToolAccess.readsHistory(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      return yield* readBotStatus(scope).pipe(Effect.mapError(unavailable));
    }),
  ),
  t3_bot_memory: McpToolAccess.either(
    (input) => input.action === "search" || input.action === "read" || input.action === "pack",
    McpToolAccess.readsHistory((input) =>
      Effect.gen(function* () {
        yield* botEnabled;
        const memoryOpt = yield* Effect.serviceOption(BotMemoryService.BotMemoryService);
        if (Option.isNone(memoryOpt)) return yield* unavailable();
        const memory = memoryOpt.value;
        const scope = yield* McpInvocationContext.McpInvocationContext;
        if (input.action === "read") {
          const id = yield* required(input.id, "id");
          const item = yield* memory.get(id).pipe(Effect.mapError(unavailable));
          return { item };
        }
        if (input.action === "pack") {
          return yield* memory
            .packForHandoff({
              ids: input.ids,
              query: input.query,
              projectId: input.projectId,
              repositoryKey: input.repositoryKey,
              tagIds: input.tagIds ?? (input.tagId === undefined ? undefined : [input.tagId]),
              maxItems: input.maxItems,
              maxChars: input.maxChars,
              mode: "router_selected",
            })
            .pipe(Effect.mapError(unavailable));
        }
        const query = yield* required(input.query, "query");
        return yield* memory
          .search({
            query,
            projectId: input.projectId,
            repositoryKey: input.repositoryKey,
            tagIds: input.tagIds ?? (input.tagId === undefined ? undefined : [input.tagId]),
            limit: input.limit,
            includeDetail: input.includeDetail,
            callerThreadId: scope.thread?.threadId,
          })
          .pipe(Effect.mapError(unavailable));
      }),
    ),
    McpToolAccess.writesEnvironment((input) =>
      Effect.gen(function* () {
        yield* botEnabled;
        const memoryOpt = yield* Effect.serviceOption(BotMemoryService.BotMemoryService);
        if (Option.isNone(memoryOpt)) return yield* unavailable();
        const memory = memoryOpt.value;
        const scope = yield* McpInvocationContext.McpInvocationContext;

        if (input.action === "dream") {
          const evolutionOpt = yield* Effect.serviceOption(
            BotMemoryEvolutionService.BotMemoryEvolutionService,
          );
          if (Option.isNone(evolutionOpt)) return yield* unavailable();
          return yield* evolutionOpt.value
            .runDream({ force: input.force ?? true })
            .pipe(Effect.mapError(unavailable));
        }
        if (input.action === "reindex") {
          return yield* memory
            .mutate({ action: "reindex", force: input.force })
            .pipe(Effect.mapError(unavailable));
        }
        if (input.action === "forget") {
          const id = yield* required(input.id, "id");
          const res = yield* memory
            .mutate({ action: "delete", id })
            .pipe(Effect.mapError(unavailable));
          return { deleted: res.affectedCount > 0, id };
        }
        const resolveWriteOrUpdateScope = Effect.fnUntraced(function* (requireOnExplicit: boolean) {
          let scopeKind = input.scopeKind;
          const explicitScopeKey = input.scopeKey?.trim() || undefined;
          const explicitRepoKey = input.repositoryKey?.trim() || undefined;
          const explicitTagId =
            input.tagId !== undefined
              ? String(input.tagId)
              : input.tagIds !== undefined && input.tagIds.length > 0
                ? String(input.tagIds[0]!)
                : undefined;
          const hasRepoSelector = input.projectId !== undefined || explicitRepoKey !== undefined;

          if (hasRepoSelector && explicitTagId !== undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Cannot combine project/repository scope selectors with tagId/tagIds.",
            });
          }
          if (hasRepoSelector && scopeKind !== undefined && scopeKind !== "repo") {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `scopeKind='${scopeKind}' conflicts with projectId/repositoryKey.`,
            });
          }
          if (explicitTagId !== undefined && scopeKind !== undefined && scopeKind !== "tag") {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `scopeKind='${scopeKind}' conflicts with tagId/tagIds.`,
            });
          }

          // Always resolve and validate an explicit projectId before any early return.
          let resolvedProjectRepoKey: string | undefined;
          if (input.projectId !== undefined) {
            const resolved = yield* memory.resolveProjectScope(input.projectId);
            if (resolved.repositoryKey === null) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Could not resolve repositoryKey for the given projectId.",
              });
            }
            resolvedProjectRepoKey = resolved.repositoryKey;
            if (explicitRepoKey !== undefined && explicitRepoKey !== resolvedProjectRepoKey) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "repositoryKey does not match the given projectId.",
              });
            }
            if (explicitScopeKey !== undefined && explicitScopeKey !== resolvedProjectRepoKey) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "scopeKey does not match the given projectId.",
              });
            }
          }

          if (explicitScopeKey !== undefined) {
            if (explicitRepoKey !== undefined && explicitScopeKey !== explicitRepoKey) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "scopeKey conflicts with repositoryKey.",
              });
            }
            if (explicitTagId !== undefined && explicitScopeKey !== explicitTagId) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "scopeKey conflicts with tagId/tagIds.",
              });
            }
            if (scopeKind === undefined) {
              if (hasRepoSelector) {
                scopeKind = "repo";
              } else if (explicitTagId !== undefined) {
                scopeKind = "tag";
              }
            }
            return { scopeKind, scopeKey: explicitScopeKey };
          }

          if (scopeKind === "repo" || (scopeKind === undefined && hasRepoSelector)) {
            const repoKey = resolvedProjectRepoKey ?? explicitRepoKey;
            if (repoKey !== undefined) {
              return { scopeKind: "repo" as const, scopeKey: repoKey };
            }
            if (requireOnExplicit || scopeKind === "repo") {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "scopeKind='repo' requires scopeKey, repositoryKey, or projectId.",
              });
            }
          }

          if (scopeKind === "tag" || (scopeKind === undefined && explicitTagId !== undefined)) {
            if (explicitTagId !== undefined) {
              return { scopeKind: "tag" as const, scopeKey: explicitTagId };
            }
            if (requireOnExplicit || scopeKind === "tag") {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "scopeKind='tag' requires scopeKey, tagId, or tagIds.",
              });
            }
          }

          if (scopeKind === "env") {
            return { scopeKind: "env" as const, scopeKey: "local" };
          }
          if (scopeKind === "global") {
            return { scopeKind: "global" as const, scopeKey: "global" };
          }
          return { scopeKind, scopeKey: explicitScopeKey };
        });

        if (input.action === "update") {
          const id = yield* required(input.id, "id");
          const hasScopeUpdate =
            input.scopeKind !== undefined ||
            input.scopeKey !== undefined ||
            input.projectId !== undefined ||
            input.repositoryKey !== undefined ||
            input.tagId !== undefined ||
            (input.tagIds !== undefined && input.tagIds.length > 0);
          const resolvedScope = hasScopeUpdate
            ? yield* resolveWriteOrUpdateScope(false)
            : { scopeKind: undefined, scopeKey: undefined };
          const res = yield* memory
            .mutate({
              action: "update",
              id,
              scopeKind: resolvedScope.scopeKind,
              scopeKey: resolvedScope.scopeKey,
              kind: input.kind,
              summary: input.summary,
              detail: input.detail,
              pinned: input.pinned,
              status: input.status,
            })
            .pipe(Effect.mapError(unavailable));
          return { item: res.item };
        }
        const summary = yield* required(input.summary, "summary");
        const resolvedScope = yield* resolveWriteOrUpdateScope(true);
        const res = yield* memory
          .mutate({
            action: "create",
            scopeKind: resolvedScope.scopeKind,
            scopeKey: resolvedScope.scopeKey,
            kind: input.kind,
            summary,
            detail: input.detail,
            pinned: input.pinned,
            trust: "user_explicit",
            sourceThreadId: scope.thread?.threadId ?? null,
          })
          .pipe(Effect.mapError(unavailable));
        return { item: res.item };
      }),
    ),
  ),
  t3_bot_todo: McpToolAccess.either(
    (input) => input.action === "list",
    McpToolAccess.readsHistory((input) =>
      Effect.gen(function* () {
        yield* botEnabled;
        const service = yield* requireWorkItems;
        const items = yield* service
          .listTodos({
            projectId: input.projectId,
            includeDone: input.includeDone,
            limit: input.limit ?? 50,
          })
          .pipe(Effect.mapError(unavailable));
        return { items };
      }),
    ),
    McpToolAccess.either(
      (input) => input.action === "start",
      McpToolAccess.startsThreads(
        () => ({ runtimeMode: undefined, interactionMode: undefined }),
        (input, modes) =>
          Effect.gen(function* () {
            yield* botEnabled;
            const service = yield* requireWorkItems;
            const launches = yield* Effect.serviceOption(ThreadLaunchService.ThreadLaunchService);
            if (Option.isNone(launches)) return yield* unavailable();
            const context = yield* readCaller();
            const id = yield* required(input.id, "id");
            const item = yield* service.get(id).pipe(Effect.mapError(unavailable));
            if (item.delivery !== undefined)
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "This task tracks an external delivery and is not a simple Todo.",
              });
            if (item.archived || item.status === "done")
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Start a conversation from an open Todo.",
              });
            const blocked = verificationBlock(item, "bot_todo");
            if (blocked) return yield* workItemFailure(blocked);
            const projectId = input.projectId ?? item.projectId;
            const botThreadId = context.scope.botThreadId ?? null;
            const botShell =
              botThreadId === null
                ? null
                : yield* context.threads
                    .getThreadShell(botThreadId)
                    .pipe(Effect.orElseSucceed(() => null));
            if (botShell !== null && botShell.projectId === projectId)
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  "The Bot coordination project is not a development target. Pass the code project's projectId.",
              });
            if (context.caller === undefined) return yield* unavailable();
            const commandId = yield* newCommandId();
            const text =
              input.prompt ??
              [`Work on this Todo: ${item.title}`, item.description].filter(Boolean).join("\n\n");
            const rollbackLaunch = (launchedThreadId: ThreadId) =>
              Effect.uninterruptible(
                Effect.gen(function* () {
                  const stopCommandId = CommandId.make(`mcp:todo:rollback:${commandId}`);
                  yield* context.threads
                    .interruptThread({
                      projectId,
                      threadId: launchedThreadId,
                      commandId: stopCommandId,
                    })
                    .pipe(Effect.ignoreCause);
                  yield* context.threads
                    .stopDelegatedTasks({
                      threadId: launchedThreadId,
                      commandId: stopCommandId,
                    })
                    .pipe(Effect.ignoreCause);
                  yield* context.threads
                    .forceStopThread({ threadId: launchedThreadId })
                    .pipe(Effect.ignoreCause);
                  yield* context.threads
                    .closeThread({
                      action: "archive",
                      threadId: launchedThreadId,
                      commandId: CommandId.make(`mcp:todo:rollback:archive:${commandId}`),
                      byOwnAgent: false,
                    })
                    .pipe(Effect.ignoreCause);
                }),
              );
            const { launched, updated } = yield* Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                const launched = yield* launches.value
                  .launch({
                    commandId,
                    projectId,
                    title: item.title,
                    modelSelection: context.caller!.modelSelection,
                    runtimeMode: modes.runtimeMode,
                    interactionMode: modes.interactionMode,
                    workspaceStrategy: input.workspaceStrategy ?? { type: "root" },
                    worktreeReuseOrigin: "bot-todo",
                    initialMessage: {
                      messageId: MessageId.make(`mcp:todo:${commandId}`),
                      senderThreadId: context.caller!.id,
                      text,
                      attachments: [],
                    },
                    createdBy: "agent",
                    creationSource: "mcp",
                  })
                  .pipe(Effect.mapError(unavailable));
                const updated = yield* restore(
                  service
                    .attachTodoThread({
                      id: item.id,
                      projectId,
                      threadId: launched.threadId,
                      title: item.title,
                    })
                    .pipe(Effect.mapError(workItemFailure)),
                ).pipe(Effect.onError(() => rollbackLaunch(launched.threadId)));
                return { launched, updated };
              }),
            );
            const settingsServiceOption = yield* Effect.serviceOption(
              ServerSettings.ServerSettingsService,
            );
            if (Option.isSome(settingsServiceOption)) {
              yield* watchBotLaunchedThreadInSettings({
                settingsService: settingsServiceOption.value,
                threadId: launched.threadId,
              });
            }
            const lane = yield* Effect.serviceOption(
              BotSupervisionLaneService.BotSupervisionLaneService,
            );
            if (Option.isSome(lane) && typeof lane.value.recordBotLaunchedThread === "function") {
              yield* lane.value
                .recordBotLaunchedThread({ threadId: launched.threadId })
                .pipe(Effect.ignore);
            }
            return {
              item: updated,
              threadId: launched.threadId,
              link: McpInvocationContext.threadLinkFor(
                context.scope,
                launched.threadId,
                item.title,
              ),
            };
          }),
        { refused: "start a development thread" },
      ),
      McpToolAccess.writes((input) =>
        Effect.gen(function* () {
          yield* botEnabled;
          const service = yield* requireWorkItems;
          if (input.action === "create") {
            const title = yield* required(input.title, "title");
            const context = yield* readCaller();
            const projectId = input.projectId ?? context.caller?.projectId;
            if (projectId === undefined)
              return yield* new OrchestratorMcpFailure({
                code: "target_required",
                message: "Pass projectId: this MCP client is not running inside a Bot thread.",
              });
            const result = yield* service
              .mutate({
                type: "create",
                commandId: yield* newCommandId(),
                projectId,
                title,
                description: input.description ?? "",
                constraints: [],
                acceptanceCriteria: [],
                priority: input.priority ?? "P3",
                sources: [],
              })
              .pipe(Effect.mapError(workItemFailure));
            return { item: result.item };
          }
          const id = yield* required(input.id, "id");
          if (input.action === "archive" || input.action === "unarchive") {
            const item = yield* service
              .archiveTodo({ id, archived: input.action === "archive" })
              .pipe(Effect.mapError(workItemFailure));
            return { item };
          }
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Use `start` to launch a Todo's conversation.",
          });
        }),
      ),
    ),
  ),
  t3_bot_report: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        yield* botEnabled;
        const lane = yield* Effect.serviceOption(
          BotSupervisionLaneService.BotSupervisionLaneService,
        );
        if (Option.isNone(lane)) return yield* unavailable();
        const item = yield* lane.value.reportBriefing({
          title: input.title,
          summary: input.summary,
          ...(input.detail === undefined ? {} : { detail: input.detail }),
          ...(input.targetThreadId === undefined ? {} : { targetThreadId: input.targetThreadId }),
          ...(input.dedupeKey === undefined ? {} : { dedupeKey: input.dedupeKey }),
        });
        return { inboxItemId: item.id, recorded: true };
      }),
    { linkedCallers: { refused: "post a Bot overview briefing" } },
  ),
  t3_bot_propose_issue: McpToolAccess.either(
    (input) => input.confirmed !== true,
    McpToolAccess.writes((input) =>
      Effect.gen(function* () {
        yield* botEnabled;
        const lane = yield* Effect.serviceOption(
          BotSupervisionLaneService.BotSupervisionLaneService,
        );
        if (Option.isNone(lane)) return yield* unavailable();
        const proposal = yield* proposalFromInput(input);
        const item = yield* lane.value.proposeIssueCreate(proposal);
        return { status: "pending_confirmation" as const, inboxItemId: item.id, proposal };
      }),
    ),
    McpToolAccess.writes((input) =>
      Effect.gen(function* () {
        yield* botEnabled;
        const lane = yield* Effect.serviceOption(
          BotSupervisionLaneService.BotSupervisionLaneService,
        );
        if (Option.isNone(lane)) return yield* unavailable();
        const proposal = yield* proposalFromInput(input);
        const result = yield* lane.value.executeIssueCreateProposal(proposal);
        if (!result.ok)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: result.message ?? "Could not create the issue.",
          });
        return {
          status: "created" as const,
          workItemId: result.workItemId,
          issueUrl: result.issueUrl,
          threadId: result.threadId,
          sideChatThreadId: result.sideChatThreadId,
          message: result.message,
        };
      }),
    ),
  ),
  t3_thread_watch: McpToolAccess.either(
    (input) => input.action === "list",
    McpToolAccess.reads(() =>
      Effect.gen(function* () {
        const settingsService = yield* ServerSettings.ServerSettingsService;
        const settings = yield* settingsService.getSettings.pipe(Effect.mapError(unavailable));
        return {
          globalSupervision: settings.botGlobalSupervision,
          watchedThreadIds: settings.botWatchedThreadIds,
          excludedThreadIds: settings.botExcludedThreadIds,
        };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const settingsService = yield* ServerSettings.ServerSettingsService;
        const readResult = yield* readThread(input.threadId).pipe(Effect.result);
        if (readResult._tag === "Failure") {
          const error = readResult.failure;
          if (
            input.action !== "unwatch" ||
            input.threadId === undefined ||
            error.code !== "thread_not_found"
          ) {
            return yield* error;
          }
          const current = yield* settingsService.getSettings.pipe(Effect.mapError(unavailable));
          if (!current.botWatchedThreadIds.includes(input.threadId)) {
            return yield* error;
          }
          const missingThreadId = input.threadId;
          const updateBotSupervisionLists = readOptionalUpdateBotSupervisionLists(settingsService);
          const updated =
            updateBotSupervisionLists !== null
              ? yield* updateBotSupervisionLists((latest) => {
                  if (!latest.botWatchedThreadIds.includes(missingThreadId)) return null;
                  return {
                    botWatchedThreadIds: latest.botWatchedThreadIds.filter(
                      (id) => id !== missingThreadId,
                    ),
                  };
                }).pipe(Effect.mapError(unavailable))
              : yield* settingsService
                  .updateSettings({
                    botWatchedThreadIds: current.botWatchedThreadIds.filter(
                      (id) => id !== missingThreadId,
                    ),
                  })
                  .pipe(Effect.mapError(unavailable));
          return {
            globalSupervision: updated.botGlobalSupervision,
            watchedThreadIds: updated.botWatchedThreadIds,
            excludedThreadIds: updated.botExcludedThreadIds,
          };
        }
        const { projection } = readResult.success;
        const targetThreadId = projection.thread.id;
        const current = yield* settingsService.getSettings.pipe(Effect.mapError(unavailable));
        if (targetThreadId === current.botThreadId) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Bot cannot supervise its own coordinator thread.",
          });
        }
        if (isBotLaneThreadId(targetThreadId)) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Bot cannot supervise a supervision lane thread.",
          });
        }
        if (
          projection.thread.lineage.relationshipToParent === "subagent" ||
          projection.thread.lineage.sideChat === true
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Bot only supervises top-level threads, not subagent or side-chat threads.",
          });
        }
        const mutateLists = (latest: {
          readonly botWatchedThreadIds: ReadonlyArray<ThreadId>;
          readonly botExcludedThreadIds: ReadonlyArray<ThreadId>;
        }) => {
          const nextWatched =
            input.action === "watch"
              ? latest.botWatchedThreadIds.includes(targetThreadId)
                ? latest.botWatchedThreadIds
                : [...latest.botWatchedThreadIds, targetThreadId]
              : latest.botWatchedThreadIds.filter((id) => id !== targetThreadId);
          const nextExcluded =
            input.action === "watch"
              ? latest.botExcludedThreadIds.filter((id) => id !== targetThreadId)
              : latest.botExcludedThreadIds.includes(targetThreadId)
                ? latest.botExcludedThreadIds
                : [...latest.botExcludedThreadIds, targetThreadId];
          const unchanged =
            nextWatched.length === latest.botWatchedThreadIds.length &&
            nextExcluded.length === latest.botExcludedThreadIds.length &&
            nextWatched.every((id, index) => id === latest.botWatchedThreadIds[index]) &&
            nextExcluded.every((id, index) => id === latest.botExcludedThreadIds[index]);
          return unchanged
            ? null
            : { botWatchedThreadIds: nextWatched, botExcludedThreadIds: nextExcluded };
        };
        const updateBotSupervisionLists = readOptionalUpdateBotSupervisionLists(settingsService);
        const updated =
          updateBotSupervisionLists !== null
            ? yield* updateBotSupervisionLists(mutateLists).pipe(Effect.mapError(unavailable))
            : yield* settingsService
                .updateSettings(mutateLists(current) ?? {})
                .pipe(Effect.mapError(unavailable));
        if (input.action === "watch" && updated.botEnabled) {
          const reactor = yield* Effect.serviceOption(BotWatchReactor.BotWatchReactor);
          if (Option.isSome(reactor)) {
            yield* reactor.value
              .reconcileWatchedThread(targetThreadId, "mcp_watch")
              .pipe(Effect.ignore);
          }
        }
        return {
          globalSupervision: updated.botGlobalSupervision,
          watchedThreadIds: updated.botWatchedThreadIds,
          excludedThreadIds: updated.botExcludedThreadIds,
        };
      }),
    ),
  ),
});
