import {
  BOT_MEMORY_DETAIL_MAX_CHARS,
  BOT_MEMORY_HANDOFF_MAX_CHARS,
  BOT_MEMORY_HANDOFF_MAX_ITEMS,
  BOT_MEMORY_SEARCH_MAX_LIMIT,
  BOT_MEMORY_SUMMARY_MAX_CHARS,
  BotMemoryCompactItem,
  BotMemoryDreamResult,
  BotMemoryId,
  BotMemoryItem,
  BotMemoryKind,
  BotMemoryMutateResult,
  BotMemoryPackResult,
  BotMemoryScopeKind,
  BotMemorySearchResult,
  BotMemoryStatus,
  BotMemorySummarySnapshot,
  BotRouterInboxIssueCreatePayload,
  BotRouterOverviewSnapshot,
  BotWatchdogSnapshot,
  DeliverySummary,
  OrchestratorMcpEnvironmentTarget,
  ScheduledTaskId,
  ScheduledTask,
  OrchestrationSearchThreadsInput,
  OrchestrationThreadSearchMatch,
  OrchestrationV2ThreadForkSourcePoint,
  OrchestrationV2ContextTransfer,
  TrimmedNonEmptyString,
  ModelSelection,
  RuntimeMode,
  ProviderInteractionMode,
  RuntimeRequestId,
  ProviderUserInputAnswers,
  IsoDateTime,
  OrchestratorMcpFailure,
  OrchestratorMcpModelSelection,
  OrchestrationV2DispatchCommandResult,
  OrchestrationV2ShellThreadStatus,
  ThreadId,
  RunAttemptId,
  RunId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TagId,
  WorkItem,
  WorkItemId,
  WorkItemPriority,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  IssueTrackerKind,
  clampedPositiveInt,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../../../config.ts";

import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const ThreadOrganizeTool = Tool.make("t3_thread_organize", {
  description:
    "Pin, snooze, settle, archive, or mark unread (default: this thread; omit `snoozedUntil` to never wake). Self settle/archive runs at turn end (cancelled by failure/queue).",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    action: Schema.Literals([
      "pin",
      "unpin",
      "snooze",
      "unsnooze",
      "settle",
      "unsettle",
      "archive",
      "unarchive",
      "mark_unread",
    ]),
    snoozedUntil: Schema.optional(IsoDateTime),
  }),
  success: Schema.Union([
    OrchestrationV2DispatchCommandResult,
    Schema.Struct({ settlesWhenTurnEnds: Schema.Literal(true) }),
    Schema.Struct({ archivesWhenTurnEnds: Schema.Literal(true) }),
  ]),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Organize a thread")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true);

const commandTool = {
  success: OrchestrationV2DispatchCommandResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
};
const queueEntry = Schema.Struct({
  queuedRunId: RunId,
  messageVersion: NonNegativeInt,
  text: Schema.String,
  truncated: Schema.Boolean,
});
const QUEUE_READ_ACTIONS = ["list", "read"] as const;
const QueueTool = Tool.make("t3_queue", {
  ...commandTool,
  description:
    "Manage queued messages (default: this thread). `reorder` before `beforeRunId` (null=end); writes fail once unqueued.",
  parameters: Schema.Struct({
    action: Schema.Literals([
      ...QUEUE_READ_ACTIONS,
      "edit",
      "cancel",
      "reorder",
      "promote_to_steer",
    ]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    queuedRunId: Schema.optional(RunId),
    text: Schema.optional(Schema.String.check(Schema.isMaxLength(100000))),
    beforeRunId: Schema.optional(Schema.NullOr(RunId)).annotateKey({ advertiseNull: true }),
    targetRunId: Schema.optional(RunId),
    cursor: Schema.optional(NonNegativeInt),
    limit: Schema.optional(clampedPositiveInt(100)),
  }),
  success: Schema.Union([
    Schema.Struct({
      items: Schema.Array(queueEntry),
      nextCursor: Schema.NullOr(NonNegativeInt),
      targetRunId: Schema.optional(RunId),
      activeAttemptId: Schema.optional(RunAttemptId),
    }),
    queueEntry,
    OrchestrationV2DispatchCommandResult,
    Schema.Struct({ delivery: Schema.Literal("steered") }),
  ]),
}).annotate(Tool.Destructive, true);

const question = Schema.Struct({
  id: Schema.String,
  header: Schema.String,
  question: Schema.String,
  options: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      description: Schema.String,
      value: Schema.optional(Schema.String),
      preview: Schema.optional(Schema.String),
    }),
  ),
  multiSelect: Schema.optional(Schema.Boolean),
  minSelections: Schema.optional(PositiveInt),
  allowCustomAnswer: Schema.optional(Schema.Boolean),
  initialAnswer: Schema.optional(Schema.String),
  required: Schema.optional(Schema.Boolean),
});
const PendingRequestTool = Tool.make("t3_pending_request", {
  ...commandTool,
  description:
    "List/read/respond to pending user questions (default: this thread; cannot approve permissions).",
  parameters: Schema.Struct({
    action: Schema.Literals(["list", "read", "respond"]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    requestId: Schema.optional(RuntimeRequestId),
    answers: Schema.optional(ProviderUserInputAnswers),
  }),
  success: Schema.Union([
    Schema.Struct({ requestIds: Schema.Array(RuntimeRequestId) }),
    Schema.Struct({ requestId: RuntimeRequestId, questions: Schema.Array(question) }),
    OrchestrationV2DispatchCommandResult,
  ]),
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const threadConfiguration = Schema.Struct({
  threadId: ThreadId,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});
const ThreadConfigureTool = Tool.make("t3_thread_configure", {
  ...commandTool,
  description:
    "Read/set thread `modelSelection` (default: this thread; values from `orchestrator_capabilities`).",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    modelSelection: Schema.optional(OrchestratorMcpModelSelection),
  }),
  success: Schema.Union([threadConfiguration, OrchestrationV2DispatchCommandResult]),
  dependencies: [...commandTool.dependencies, ProviderRegistry.ProviderRegistry],
}).annotate(Tool.Destructive, true);

const ThreadTransferTool = Tool.make("t3_thread_transfer", {
  ...commandTool,
  description:
    "Fork thread context to a new thread, merge_back into related `targetThreadId`, or check status (default: this thread).",
  parameters: Schema.Struct({
    action: Schema.Literals(["fork", "merge_back", "status"]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    sourcePoint: Schema.optional(OrchestrationV2ThreadForkSourcePoint),
    targetThreadId: Schema.optional(ThreadId),
    title: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Union([
    Schema.Struct({ sequence: NonNegativeInt, targetThreadId: ThreadId }),
    Schema.Struct({
      transfers: Schema.Array(
        Schema.Struct({
          id: OrchestrationV2ContextTransfer.fields.id,
          sourceThreadId: OrchestrationV2ContextTransfer.fields.sourceThreadId,
          targetThreadId: OrchestrationV2ContextTransfer.fields.targetThreadId,
          status: OrchestrationV2ContextTransfer.fields.status,
        }),
      ),
    }),
  ]),
}).annotate(Tool.Destructive, true);

const ThreadSearchTool = Tool.make("t3_thread_search", {
  ...commandTool,
  description:
    "Search active non-subagent threads by title/branch/PR/messages (default: this project).",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...OrchestrationSearchThreadsInput.fields,
    projectId: Schema.optional(ProjectId),
  }),
  success: Schema.Struct({
    currentThreadId: Schema.optional(Schema.NullOr(ThreadId)),
    matches: Schema.Array(
      Schema.Struct({
        threadId: OrchestrationThreadSearchMatch.fields.threadId,
        projectId: OrchestrationThreadSearchMatch.fields.projectId,
        title: Schema.String,
        link: Schema.optional(Schema.String),
        source: Schema.Literals(["title", "user", "assistant"]),
        snippet: Schema.optional(OrchestrationThreadSearchMatch.fields.snippet),
        messageCreatedAt: Schema.optional(OrchestrationThreadSearchMatch.fields.messageCreatedAt),
      }),
    ),
  }),
  dependencies: [...commandTool.dependencies, ThreadSearch.ThreadSearch],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ScheduledTaskRunTool = Tool.make("run_scheduled_task_now", {
  ...commandTool,
  description: "Trigger scheduled task now (full-access/default caller; returns on start).",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    taskId: ScheduledTaskId,
  }),
  success: Schema.Struct({
    taskId: ScheduledTaskId,
    threadId: ScheduledTask.fields.threadId,
    link: Schema.optional(Schema.String),
    lastRunStatus: ScheduledTask.fields.lastRunStatus,
    lastRunQueued: ScheduledTask.fields.lastRunQueued,
    lastRunError: ScheduledTask.fields.lastRunError,
    runCount: NonNegativeInt,
    nextRunAt: ScheduledTask.fields.nextRunAt,
  }),
  dependencies: [...commandTool.dependencies, ScheduledTaskService.ScheduledTaskService],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const SubmitOutputTool = Tool.make("t3_submit_output", {
  ...commandTool,
  description:
    "Return this turn's result as data when the message asked for one. `json`: JSON matching the given schema; on rejection, fix and call again.",
  // Stored on the run, which every client of the thread holds.
  parameters: Schema.Struct({ json: Schema.String.check(Schema.isMaxLength(200000)) }),
  success: Schema.Struct({ runId: RunId }),
})
  // It writes only the caller's own run, so a read-only or plan-mode agent can still answer.
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ThreadWatchTool = Tool.make("t3_thread_watch", {
  ...commandTool,
  description:
    "Manage Bot thread supervision. list: show global supervision mode, watched threads, and excluded threads. watch: supervise `threadId` (default: this thread). unwatch: exclude `threadId` from Bot supervision.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals(["watch", "unwatch", "list"]),
    threadId: Schema.optional(ThreadId),
  }),
  success: Schema.Struct({
    globalSupervision: Schema.Boolean,
    watchedThreadIds: Schema.Array(ThreadId),
    excludedThreadIds: Schema.Array(ThreadId),
  }),
  dependencies: [...commandTool.dependencies, ServerSettings.ServerSettingsService],
})
  .annotate(Tool.Title, "Manage Bot thread watch list")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.botCallersOnly);

const ThreadBotStatusTool = Tool.make("t3_bot_status", {
  ...commandTool,
  description:
    "Return Bot settings, up to 50 prioritized supervised threads (attention, active, failed, watched PRs), MEMORY.md, live delivery blockers, and open zero-form Todos. Do not poll; call when you need the current state.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
  }),
  success: Schema.Struct({
    enabled: Schema.Boolean,
    botName: Schema.String,
    botThreadId: Schema.NullOr(ThreadId),
    globalSupervision: Schema.Boolean,
    autoRemediate: Schema.Boolean,
    watchedThreadIds: Schema.Array(ThreadId),
    excludedThreadIds: Schema.Array(ThreadId),
    supervisedThreads: Schema.Array(
      Schema.Struct({
        threadId: ThreadId,
        projectId: ProjectId,
        title: Schema.String,
        link: Schema.String,
        branch: Schema.NullOr(Schema.String),
        status: OrchestrationV2ShellThreadStatus,
        hasPendingApprovals: Schema.Boolean,
        hasPendingUserInput: Schema.Boolean,
        watchedPullRequests: Schema.Array(
          Schema.Struct({
            repository: Schema.String,
            number: Schema.Int,
            url: Schema.String,
          }),
        ),
        updatedAt: IsoDateTime,
      }),
    ),
    memory: Schema.Struct({
      path: Schema.String,
      exists: Schema.Boolean,
      content: Schema.NullOr(Schema.String),
    }),
    memorySummary: Schema.optional(Schema.NullOr(BotMemorySummarySnapshot)),
    watchdog: Schema.NullOr(BotWatchdogSnapshot),
    /** Absent on older servers that predate supervision lanes. */
    routerOverview: Schema.optional(Schema.NullOr(BotRouterOverviewSnapshot)),
    /** Absent on older servers that predate delivery blockers. */
    deliveryBlockers: Schema.optional(
      Schema.Array(
        Schema.Struct({
          workItemId: Schema.String,
          projectId: ProjectId,
          title: Schema.String,
          provider: Schema.Literals(["github", "meituan"]),
          issueId: Schema.String,
          issueUrl: Schema.String,
          reason: Schema.Literals([
            "needs_confirmation",
            "awaiting_plan",
            "missing_completion_state",
            "sync_error",
            "delivery_exception",
          ]),
          progress: DeliverySummary.fields.progress,
          summary: Schema.String,
          version: Schema.Int,
          scopeRevision: Schema.Int,
          requiredPullRequests: Schema.Int,
          mergedPullRequests: Schema.Int,
          changedServices: Schema.Int,
          releasedServices: Schema.Int,
          threadIds: Schema.Array(ThreadId),
          updatedAt: IsoDateTime,
        }),
      ),
    ),
    /** Absent on older servers that predate zero-form Todos. */
    todos: Schema.optional(
      Schema.Array(
        Schema.Struct({
          workItemId: Schema.String,
          projectId: ProjectId,
          title: Schema.String,
          status: Schema.Literals(["todo", "in_progress", "in_review", "done"]),
          priority: Schema.Literals(["P0", "P1", "P2", "P3"]),
          threadIds: Schema.Array(ThreadId),
          updatedAt: IsoDateTime,
        }),
      ),
    ),
  }),
  dependencies: [
    ...commandTool.dependencies,
    ServerSettings.ServerSettingsService,
    ServerConfig.ServerConfig,
    FileSystem.FileSystem,
    Path.Path,
  ],
})
  .annotate(Tool.Title, "Get Bot fleet status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.botCallersOnly);

const BotTodoTool = Tool.make("t3_bot_todo", {
  ...commandTool,
  description:
    "The Bot's zero-form Todo list. create: `{ title, projectId?, description?, priority? }`. list: open Todos without external delivery. start: launch a top-level development thread from `{ id, projectId?, prompt?, workspaceStrategy? }` and move it to in_progress. archive/unarchive: `{ id }`. Omit `projectId` to use the Bot thread's project.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals(["create", "list", "start", "archive", "unarchive"]),
    id: Schema.optional(WorkItemId),
    projectId: Schema.optional(ProjectId),
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(300))),
    description: Schema.optional(Schema.String.check(Schema.isMaxLength(16_000))),
    priority: Schema.optional(WorkItemPriority),
    prompt: Schema.optional(Schema.String.check(Schema.isMaxLength(100_000))),
    workspaceStrategy: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
    includeDone: Schema.optional(Schema.Boolean),
    limit: Schema.optional(clampedPositiveInt(100)),
  }),
  success: Schema.Union([
    // Most specific first: an encoded union keeps only the first matching shape's fields.
    Schema.Struct({ item: WorkItem, threadId: ThreadId, link: Schema.String }),
    Schema.Struct({ items: Schema.Array(WorkItem) }),
    Schema.Struct({ item: WorkItem }),
  ]),
})
  .annotate(Tool.Title, "Manage Bot Todos")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.botCallersOnly);

const BotProposeIssueTool = Tool.make("t3_bot_propose_issue", {
  ...commandTool,
  description:
    "Propose or create one external issue for a project. Without `confirmed: true` this only creates an `issue_create_confirm` card in the Router inbox and never files anything; after the user confirms, call again with `confirmed: true` (or let the inbox's Confirm create button run it). Supports Meituan ONES and GitHub/GitLab/Linear.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(300)),
    body: Schema.optional(Schema.String.check(Schema.isMaxLength(16_000))),
    tracker: Schema.optional(IssueTrackerKind),
    scope: Schema.optional(TrimmedNonEmptyString),
    host: Schema.optional(TrimmedNonEmptyString),
    labels: Schema.optional(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(50))),
    assignees: Schema.optional(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(25))),
    sourceThreadId: Schema.optional(ThreadId),
    workItemId: Schema.optional(WorkItemId),
    confirmed: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Union([
    Schema.Struct({
      status: Schema.Literal("pending_confirmation"),
      inboxItemId: Schema.String,
      proposal: BotRouterInboxIssueCreatePayload,
    }),
    Schema.Struct({
      status: Schema.Literal("created"),
      workItemId: Schema.NullOr(Schema.String),
      issueUrl: Schema.NullOr(Schema.String),
      threadId: Schema.NullOr(ThreadId),
      sideChatThreadId: Schema.NullOr(ThreadId),
      message: Schema.NullOr(Schema.String),
    }),
  ]),
})
  .annotate(Tool.Title, "Propose an external issue")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.botCallersOnly);

const BotLaneEscalateTool = Tool.make("t3_bot_lane_escalate", {
  ...commandTool,
  description:
    "Supervision lanes only: report a verified milestone (`milestone_ready`), a paused thread waiting for user plan/design/scope confirmation (`awaiting_decision`, surfaces a decision card without waking Router), a silent local hold when the user explicitly asked not to push (`defer_local`), or a blocker needing human intervention (`blocker`). Stay silent during intermediate work; never message the Router with `t3_thread_send`.",
  parameters: Schema.Struct({
    kind: Schema.Literals(["milestone_ready", "blocker", "defer_local", "awaiting_decision"]),
    summary: TrimmedNonEmptyString.check(Schema.isMaxLength(280)),
    detail: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
    sourceRunId: Schema.optional(RunId),
  }),
  success: Schema.Struct({
    escalated: Schema.Boolean,
    reason: Schema.Literals([
      "escalated",
      "duplicate",
      "superseded",
      "invalid_lane",
      "disabled",
      "not_supervised",
      "unavailable",
      "dispatch_failed",
    ]),
    targetThreadId: Schema.NullOr(ThreadId),
    message: Schema.String,
  }),
})
  .annotate(Tool.Title, "Escalate from supervision lane")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.botLaneCallersOnly);

const BotMemoryTool = Tool.make("t3_bot_memory", {
  ...commandTool,
  description:
    "Scoped Bot memory (`global`, `repo`, `tag`, `env`). search: `{ query, projectId?, tagIds?, limit? }` (concise summaries). read: `{ id }` (full detail + sourceThreadId). write: `{ summary, detail?, scopeKind?, scopeKey?, projectId?, tagId?, kind?, pinned? }`. update: `{ id, summary?, detail?, pinned?, status? }`. forget: `{ id }`. pack: `{ ids? | query?, projectId?, tagIds?, maxItems?, maxChars? }` returns a bounded `<bot_memory_handoff>` block for a launched thread only when relevant. dream: `{ force? }` consolidates episodes. reindex: `{ force? }` refreshes semantic embeddings.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals([
      "search",
      "read",
      "write",
      "update",
      "forget",
      "pack",
      "dream",
      "reindex",
    ]),
    id: Schema.optional(BotMemoryId),
    ids: Schema.optional(
      Schema.Array(BotMemoryId).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(BOT_MEMORY_HANDOFF_MAX_ITEMS),
      ),
    ),
    query: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1_000))),
    projectId: Schema.optional(ProjectId),
    repositoryKey: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
    tagId: Schema.optional(TagId),
    tagIds: Schema.optional(Schema.Array(TagId).check(Schema.isMaxLength(16))),
    scopeKind: Schema.optional(BotMemoryScopeKind),
    scopeKey: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
    kind: Schema.optional(BotMemoryKind),
    summary: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(BOT_MEMORY_SUMMARY_MAX_CHARS)),
    ),
    detail: Schema.optional(Schema.String.check(Schema.isMaxLength(BOT_MEMORY_DETAIL_MAX_CHARS))),
    pinned: Schema.optional(Schema.Boolean),
    status: Schema.optional(BotMemoryStatus),
    limit: Schema.optional(clampedPositiveInt(BOT_MEMORY_SEARCH_MAX_LIMIT)),
    maxItems: Schema.optional(clampedPositiveInt(BOT_MEMORY_HANDOFF_MAX_ITEMS)),
    maxChars: Schema.optional(
      PositiveInt.check(Schema.isBetween({ minimum: 120, maximum: BOT_MEMORY_HANDOFF_MAX_CHARS })),
    ),
    includeDetail: Schema.optional(Schema.Boolean),
    force: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Union([
    BotMemorySearchResult,
    BotMemoryPackResult,
    BotMemoryDreamResult,
    BotMemoryMutateResult,
    Schema.Struct({ item: Schema.NullOr(BotMemoryItem) }),
    Schema.Struct({ deleted: Schema.Boolean, id: BotMemoryId }),
    Schema.Struct({ items: Schema.Array(BotMemoryCompactItem) }),
  ]),
  dependencies: [...commandTool.dependencies, ServerSettings.ServerSettingsService],
})
  .annotate(Tool.Title, "Manage scoped Bot memory")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.botCallersOnly);

const BotReportTool = Tool.make("t3_bot_report", {
  ...commandTool,
  description:
    "Pin a concise key takeaway (1-3 lines) into the user's Bot overview so conclusions, status summaries, risks, and finished task outcomes do not get buried in chat history. Reusing `dedupeKey` updates the existing unresolved card.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
    summary: TrimmedNonEmptyString.check(Schema.isMaxLength(600)),
    detail: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
    targetThreadId: Schema.optional(ThreadId),
    dedupeKey: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  }),
  success: Schema.Struct({
    inboxItemId: Schema.String,
    recorded: Schema.Boolean,
  }),
})
  .annotate(Tool.Title, "Post key takeaway to Bot overview")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.botCallersOnly);

export const ThreadToolkit = Toolkit.make(
  ScheduledTaskRunTool,
  ThreadSearchTool,
  ThreadConfigureTool,
  ThreadTransferTool,
  ThreadOrganizeTool,
  ThreadWatchTool,
  ThreadBotStatusTool,
  BotMemoryTool,
  BotTodoTool,
  BotProposeIssueTool,
  BotReportTool,
  BotLaneEscalateTool,

  PendingRequestTool,
  QueueTool,
  SubmitOutputTool,
);
