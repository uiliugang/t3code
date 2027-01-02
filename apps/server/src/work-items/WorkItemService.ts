import * as Materializer from "../verification/VerificationWorkspaceMaterializer.ts";
import { registerTrackCleanups } from "../verification/parallelTrackResources.ts";
import {
  type ChatAttachment,
  ChatImageAttachment,
  CommandId,
  RuntimeMode,
  ProviderInteractionMode,
  NonNegativeInt,
  isProviderSendTurnSupportedImageMimeType,
  isRuntimeModeAbove,
  MessageId,
  type ModelSelection,
  type DeliveryReleaseVerificationSource,
  type NodeId,
  type OrchestrationV2ThreadProjection,
  type RunId,
  ProjectId,
  ThreadId,
  WorkItem,
  WorkItemError,
  WorkItemExecutionId,
  WorkItemId,
  isBotLaneThreadId,
  isMeituanServiceEnabled,
  parseBranchIssueUrl,
  IssueTrackerKind,
  type BranchIssueRef,
  type WorkItemDelivery,
  type WorkItemCommandInput,
  WorkItemExecution,
  type WorkItemListInput,
  type WorkItemListResult,
  type WorkItemMutationResult,
  type WorkItemDraft,
  type WorkItemDraftInput,
  VerificationAttempt,
  type VerificationError,
  type VerificationRunId,
} from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { delegatedTaskProgress } from "@t3tools/provider-core/server/subagentProjection";
import {
  latestRootProviderFailure,
  orchestrationV2WorktreePending,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { routineSpan } from "@t3tools/shared/observability";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import { verificationTaskFolderPaths } from "../verification/verificationTaskFolder.ts";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { parseAttachmentFileExtension, resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as AttachmentClaims from "../orchestration-v2/AttachmentClaims.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadIssueService } from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  DispatchModeLimit,
  exceededDispatchModeLimit,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as Checkpoints from "../orchestration-v2/CheckpointService.ts";
import * as VerificationStore from "../verification/VerificationStore.ts";
import { executionRuns } from "../verification/repoTrack.ts";
import { improvesMetric } from "../verification/optimization.ts";
import { computeCandidateBundleSha, computeRepoIdentitiesHash } from "../verification/hash.ts";
import { isVerificationError } from "../verification/VerificationCommandApprovals.ts";
import {
  verificationBlock,
  buildWorkItemPrompt,
  decideWorkItem,
  executionIsActive,
} from "./decide.ts";
import { workItemExecutionScope, WORK_ITEM_UNRELATED_WORK } from "./executionScope.ts";
import { workItemCodeEvidence } from "./codeEvidence.ts";
import {
  canManageAcceptedRelease,
  decideDelivery,
  isDeliverySynced,
  isReleaseSkipped,
  resolveDeliveryWorkItemStatus,
} from "./deliveryDecision.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  unwatchBotLaunchedThreadInSettings,
  watchBotLaunchedThreadInSettings,
} from "../assistant/botSupervisionLists.ts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { deriveDeliveryAttention } from "../assistant/botDeliveryDerivation.ts";

export class WorkItemService extends Context.Service<
  WorkItemService,
  {
    readonly withDeliveryCompletionLock: KeyedLock.KeyedLock<WorkItemId>["withLock"];
    readonly startMcmPlan: (
      input: Extract<WorkItemCommandInput, { type: "start" }>,
    ) => Effect.Effect<WorkItemMutationResult, WorkItemError>;
    readonly beginVerification: (
      input: VerificationStore.NewRun,
    ) => Effect.Effect<VerificationStore.StoredRun, WorkItemError>;
    readonly finishVerification: (input: {
      workItemId: WorkItemId;
      runId: VerificationRunId;
      expectedRunVersion: number;
      attempt: VerificationAttempt;
      lastAttempt?: VerificationAttempt;
      authorizeParallel?: Effect.Effect<void, VerificationError>;
      status: "passed" | "failed";
    }) => Effect.Effect<VerificationStore.StoredRun, WorkItemError>;
    readonly requestVerificationStop: (input: {
      runId: VerificationRunId;
      expectedVersion: number;
    }) => Effect.Effect<VerificationStore.StoredRun, WorkItemError>;
    readonly markVerificationWorkspaceDrifted: (input: {
      workItemId: WorkItemId;
      runId: VerificationRunId;
    }) => Effect.Effect<void, WorkItemError>;
    readonly notifyVerificationChanged: () => Effect.Effect<void>;
    readonly verificationStops: Stream.Stream<VerificationRunId>;
    readonly get: (id: WorkItemId) => Effect.Effect<WorkItem, WorkItemError>;
    readonly generateDraft: (
      input: WorkItemDraftInput,
    ) => Effect.Effect<WorkItemDraft, WorkItemError>;
    readonly list: (input: WorkItemListInput) => Effect.Effect<WorkItemListResult, WorkItemError>;
    readonly subscribeList: (
      input: WorkItemListInput,
    ) => Stream.Stream<WorkItemListResult, WorkItemError>;
    readonly mutate: (
      input: WorkItemCommandInput,
      callerThreadId?: ThreadId,
      callerLimits?: typeof SavedCallerLimits.Type,
    ) => Effect.Effect<WorkItemMutationResult, WorkItemError>;
    readonly drain: () => Effect.Effect<void, WorkItemError>;
    readonly associateIssue: (input: {
      projectId: ProjectId;
      threadId: ThreadId;
      issue: BranchIssueRef;
      title: string;
      automatic?: boolean;
    }) => Effect.Effect<WorkItem, WorkItemError>;
    readonly recordDelivery: (
      id: WorkItemId,
      expectedVersion: number,
      delivery: WorkItemDelivery,
    ) => Effect.Effect<WorkItem, WorkItemError>;
    /** Every unarchived item, newest first, read straight from SQL for live derivation. */
    readonly listActiveFull: (
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<WorkItem>, WorkItemError>;
    /** Unarchived delivery items only, so plain Todos never crowd the supervision window. */
    readonly listActiveDeliveries: (
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<WorkItem>, WorkItemError>;
    /** Unarchived zero-form Todos, filtered in SQL so delivery items never crowd them out. */
    readonly listTodos: (input: {
      readonly projectId?: ProjectId | undefined;
      readonly includeDone?: boolean | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<WorkItem>, WorkItemError>;
    /** Full open Todo and delivery-blocker counts for diagnostics, without a silent row cap. */
    readonly readBotDiagnosticsCounts: () => Effect.Effect<
      {
        readonly openTodoCount: number;
        readonly openDeliveryBlockerCount: number;
        readonly deliveryBlockerReasonCounts: Readonly<Record<string, number>>;
      },
      WorkItemError
    >;
    /** Bind a zero-form Todo to a launched thread and move it into progress. */
    readonly attachTodoThread: (input: {
      readonly id: WorkItemId;
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
      readonly title: string;
    }) => Effect.Effect<WorkItem, WorkItemError>;
    /** Archive or unarchive a zero-form Todo that has no external delivery. */
    readonly archiveTodo: (input: {
      readonly id: WorkItemId;
      readonly archived: boolean;
    }) => Effect.Effect<WorkItem, WorkItemError>;
  }
>()("t3/work-items/WorkItemService") {}

const SavedCallerLimits = Schema.Struct({
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});
const decodeCallerLimits = Schema.decodeUnknownEffect(Schema.fromJsonString(SavedCallerLimits));
const effectiveCallerLimits = (
  saved: typeof SavedCallerLimits.Type | undefined,
  current: {
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
  } | null,
) =>
  saved === undefined
    ? (current ?? undefined)
    : current === null
      ? saved
      : {
          runtimeMode: isRuntimeModeAbove(saved.runtimeMode, current.runtimeMode)
            ? current.runtimeMode
            : saved.runtimeMode,
          interactionMode:
            saved.interactionMode === "plan" || current.interactionMode === "plan"
              ? ("plan" as const)
              : ("default" as const),
        };

const normalizeIssue = (issue: BranchIssueRef) => {
  const normalized = parseBranchIssueUrl(issue.url);
  return normalized &&
    normalized.provider === issue.provider &&
    normalized.repository === issue.repository &&
    normalized.id === issue.id
    ? normalized
    : null;
};

const isWorkItemError = Schema.is(WorkItemError);
const isImage = Schema.is(ChatImageAttachment);
const verificationConflict = () =>
  new WorkItemError({
    code: "conflict",
    message: "Verification changed. Reload this task before continuing.",
  });
const persistenceError = (cause: unknown) =>
  isWorkItemError(cause)
    ? cause
    : isVerificationError(cause)
      ? new WorkItemError({
          code:
            cause.code === "approval_required" || cause.code === "unsupported"
              ? "invalid_state"
              : cause.code,
          message: cause.message,
          cause,
        })
      : new WorkItemError({ code: "persistence", message: "Could not access task data.", cause });
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeItem = Schema.encodeEffect(Schema.fromJsonString(WorkItem));
const decodeItem = Schema.decodeUnknownEffect(Schema.fromJsonString(WorkItem));
const sameAttempt = Schema.toEquivalence(VerificationAttempt);
const sameExecution = Schema.toEquivalence(WorkItemExecution);
const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const summarizeDelivery = (item: Pick<WorkItem, "executions">, delivery: WorkItemDelivery) => {
  const releaseSkipped = isReleaseSkipped(delivery);
  const decision = decideDelivery(
    delivery.issue.provider,
    delivery.scope,
    delivery.evidence,
    delivery.externalStateCategory,
    { releaseSkipped },
  );
  const activeMcmExecution = item.executions.findLast(
    (execution) =>
      execution.deliveryRevision === delivery.scope.revision && executionIsActive(execution),
  );
  const coveringReleases = delivery.evidence.releases.filter(
    (release) =>
      release.completed &&
      delivery.scope.changedServices.some(
        (service) =>
          service.appkey === release.appkey &&
          service.target === release.target &&
          service.revision === release.revision,
      ),
  );
  const releaseVerificationSource = ["superseded_mcm", "plus_live_commit", "direct_mcm"].find(
    (source) => coveringReleases.some((release) => release.verificationSource === source),
  ) as DeliveryReleaseVerificationSource | undefined;
  const verifiedCommitSha =
    coveringReleases.find(
      (release) =>
        Boolean(release.verifiedCommitSha) &&
        (release.verificationSource === "superseded_mcm" ||
          release.verificationSource === "plus_live_commit"),
    )?.verifiedCommitSha ??
    coveringReleases.find((release) => Boolean(release.verifiedCommitSha))?.verifiedCommitSha;
  const stalePlans = delivery.evidence.stalePlans ?? [];
  const supersededByPlanIds = [
    ...new Set(
      coveringReleases
        .filter((release) => release.verificationSource === "superseded_mcm")
        .map((release) => release.planId),
    ),
  ];
  return {
    revision: delivery.scope.revision,
    progress: decision.progress,
    mergedPullRequests: delivery.scope.requiredPullRequests.filter((url) =>
      delivery.evidence.pullRequests.some((pr) => pr.url === url && pr.merged),
    ).length,
    requiredPullRequests: delivery.scope.requiredPullRequests.length,
    releasedServices: delivery.scope.changedServices.filter((service) =>
      delivery.evidence.releases.some(
        (release) =>
          release.completed &&
          release.appkey === service.appkey &&
          release.target === service.target &&
          release.revision === service.revision,
      ),
    ).length,
    changedServices: delivery.scope.changedServices.length,
    synced: isDeliverySynced(delivery, decision.progress),
    error: delivery.syncError ?? delivery.evidence.anomaly ?? null,
    ...(releaseSkipped ? { releaseSkipped: true } : {}),
    ...(activeMcmExecution !== undefined ? { activeMcmThreadId: activeMcmExecution.threadId } : {}),
    ...(releaseVerificationSource === undefined ? {} : { releaseVerificationSource }),
    ...(supersededByPlanIds.length === 0 ? {} : { supersededByPlanIds }),
    ...(verifiedCommitSha ? { verifiedCommitSha } : {}),
    ...(stalePlans.length === 0 ? {} : { stalePlanCount: NonNegativeInt.make(stalePlans.length) }),
  };
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const verificationStore = yield* VerificationStore.VerificationStore;
  const taskFolders = yield* TaskFolderStore.TaskFolderStore;
  const verificationPath = yield* Path.Path;
  const verificationCleanup = yield* Effect.serviceOption(
    Materializer.VerificationWorkspaceMaterializer,
  );
  const checkpoints = yield* Checkpoints.CheckpointServiceV2;
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const verificationStops = yield* PubSub.unbounded<VerificationRunId>();
  const digest = yield* Digest.Digest;
  const launches = yield* ThreadLaunchService.ThreadLaunchService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const threadIssues = yield* ThreadIssueService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const settings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const documents = yield* DocumentText.DocumentText;
  const scope = yield* Effect.scope;
  const deliveryCompletionLocks = yield* KeyedLock.make<WorkItemId>();
  const writes = yield* Semaphore.make(1);
  const effects = yield* Semaphore.make(1);
  const changed = yield* PubSub.sliding<void>(1);
  const pending = yield* Queue.sliding<void>(1);
  const changedThreads = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
  const evidenceThreads = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
  const notify = PubSub.publish(changed, undefined).pipe(Effect.asVoid);

  const requireProject = Effect.fn("WorkItemService.requireProject")(function* (id: ProjectId) {
    const project = yield* projects.get(id).pipe(Effect.mapError(persistenceError));
    if (Option.isNone(project) || project.value.deletedAt !== null) {
      return yield* new WorkItemError({
        code: "not_found",
        message: "The task project no longer exists.",
      });
    }
    return project.value;
  });
  const readItem = Effect.fn("WorkItemService.readItem", { attributes: routineSpan })(function* (
    id: WorkItemId,
  ) {
    const rows = yield* sql<{
      item_json: string;
    }>`SELECT item_json FROM work_items WHERE id = ${id}`;
    if (!rows[0])
      return yield* new WorkItemError({ code: "not_found", message: "Task not found." });
    return yield* decodeItem(rows[0].item_json);
  }, Effect.mapError(persistenceError));
  const projectVerification = Effect.fn("WorkItemService.projectVerification")(function* (
    items: ReadonlyArray<WorkItem>,
  ) {
    const summaries = yield* verificationStore.getLatestSummariesByWorkItemIds(
      items.map((item) => item.id),
    );
    return items.map((item) => {
      const verification = summaries.get(item.id);
      return verification ? { ...item, verification } : item;
    });
  }, Effect.mapError(persistenceError));
  const get = Effect.fn("WorkItemService.get", { attributes: routineSpan })(function* (
    id: WorkItemId,
  ) {
    return (yield* projectVerification([yield* readItem(id)]))[0]!;
  });
  const save = Effect.fn("WorkItemService.save")(function* (item: WorkItem, eventType: string) {
    const { verification: _verification, ...stored } = item;
    const json = yield* encodeItem(stored);
    const activeCount = item.executions.filter(executionIsActive).length;
    yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, ${activeCount}, ${json})
      ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, updated_at = excluded.updated_at, active_count = excluded.active_count, item_json = excluded.item_json`;
    if (eventType === "link_issue" || eventType === "start")
      yield* sql`INSERT INTO work_item_events (work_item_id, event_type, occurred_at, payload_json)
        VALUES (${item.id}, ${eventType}, ${item.updatedAt}, '{}')`;
  });
  const readItems = Effect.fn("WorkItemService.readItems")(function* (input: WorkItemListInput) {
    const limit = (input.limit ?? 50) + 1;
    const projectFilter =
      input.projectId === undefined
        ? sql`1 = 1`
        : sql`(project_id = ${input.projectId} OR id IN (SELECT work_item_id FROM work_item_issue_projects WHERE project_id = ${input.projectId}))`;
    const issueFilter =
      input.issueUrls !== undefined
        ? sql`json_extract(item_json, '$.delivery.issue.url') IN ${sql.in(input.issueUrls)}`
        : input.issueUrl === undefined
          ? sql`1 = 1`
          : sql`json_extract(item_json, '$.delivery.issue.url') = ${input.issueUrl}`;
    const attentionFilter = input.attentionOnly
      ? sql`(json_extract(item_json, '$.delivery.evidence.anomaly') IS NOT NULL OR json_extract(item_json, '$.delivery.syncError') IS NOT NULL)`
      : sql`1 = 1`;
    const cursorFilter =
      input.cursor === undefined
        ? sql`1 = 1`
        : sql`(updated_at < ${input.cursor.updatedAt} OR (updated_at = ${input.cursor.updatedAt} AND id < ${input.cursor.id}))`;
    const rows = yield* sql<{
      item_json: string;
    }>`SELECT item_json FROM work_items WHERE ${projectFilter} AND ${issueFilter} AND ${attentionFilter} AND ${cursorFilter} AND ${input.id === undefined ? sql`1 = 1` : sql`id = ${input.id}`} AND ${input.threadId === undefined ? sql`1 = 1` : sql`id IN (SELECT work_item_id FROM work_item_threads WHERE role = 'source' AND thread_id = ${input.threadId})`} ORDER BY updated_at DESC, id DESC LIMIT ${limit}`;
    return yield* Effect.forEach(rows, (row) => decodeItem(row.item_json));
  }, Effect.mapError(persistenceError));
  const list = Effect.fn("WorkItemService.list")(function* (input: WorkItemListInput) {
    const items = yield* readItems(input);
    const limit = input.limit ?? 50;
    const page = yield* projectVerification(items.slice(0, limit));
    const last = page.at(-1);
    return {
      items: page.map((item) => ({
        id: item.id,
        projectId: item.projectId,
        title: item.title,
        description: item.description.slice(0, 500),
        specRevision: item.specRevision,
        version: item.version,
        status: item.status,
        priority: item.priority,
        archived: item.archived,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        ...(item.verification ? { verification: item.verification } : {}),
        ...(item.submission?.verificationEvidence ? { hasVerificationEvidence: true } : {}),
        ...(item.deliveryAcceptanceRequired ? { deliveryAcceptanceRequired: true } : {}),
        executionCount: item.executions.length,
        activeExecutionCount: item.executions.filter(executionIsActive).length,
        ...(item.images?.length ? { imageCount: item.images.length } : {}),
        ...(item.delivery === undefined
          ? {}
          : {
              issue: item.delivery.issue,
              ...(item.status === "done" && item.delivery.issue.provider === "meituan"
                ? { canManageAcceptedRelease: canManageAcceptedRelease(item) }
                : {}),
              ...(item.sources.length === 0 &&
              item.executions.length === 0 &&
              item.delivery.scope.requiredPullRequests.length === 0 &&
              item.delivery.scope.changedServices.length === 0 &&
              item.delivery.scope.confirmedRevision === null &&
              (item.status === "in_progress" || item.status === "todo")
                ? { canDeferDelivery: true }
                : {}),
              deliverySummary: summarizeDelivery(item, item.delivery),
            }),
      })),
      ...((input.id === undefined && input.issueUrl === undefined) || page[0] === undefined
        ? {}
        : { item: page[0] }),
      candidates: [],
      nextCursor: items.length > limit && last ? { updatedAt: last.updatedAt, id: last.id } : null,
    };
  }, Effect.mapError(persistenceError));
  const listActiveFull = Effect.fn("WorkItemService.listActiveFull")(function* (limit?: number) {
    const rows = yield* sql<{
      item_json: string;
    }>`SELECT item_json FROM work_items WHERE json_extract(item_json, '$.archived') = 0 ORDER BY updated_at DESC, id DESC LIMIT ${limit ?? 100}`;
    return yield* Effect.forEach(rows, (row) => decodeItem(row.item_json));
  }, Effect.mapError(persistenceError));
  const listActiveDeliveries = Effect.fn("WorkItemService.listActiveDeliveries")(function* (
    limit?: number,
  ) {
    const rows = yield* sql<{
      item_json: string;
    }>`SELECT item_json FROM work_items WHERE json_extract(item_json, '$.archived') = 0 AND json_extract(item_json, '$.delivery') IS NOT NULL ORDER BY updated_at DESC, id DESC LIMIT ${limit ?? 501}`;
    return yield* Effect.forEach(rows, (row) => decodeItem(row.item_json));
  }, Effect.mapError(persistenceError));
  const listTodos = Effect.fn("WorkItemService.listTodos")(function* (input: {
    projectId?: ProjectId | undefined;
    includeDone?: boolean | undefined;
    limit?: number | undefined;
  }) {
    const projectFilter =
      input.projectId === undefined ? sql`1 = 1` : sql`project_id = ${input.projectId}`;
    const doneFilter =
      input.includeDone === true ? sql`1 = 1` : sql`json_extract(item_json, '$.status') <> 'done'`;
    const rows = yield* sql<{
      item_json: string;
    }>`SELECT item_json FROM work_items
      WHERE json_extract(item_json, '$.archived') = 0
        AND json_extract(item_json, '$.delivery') IS NULL
        AND ${projectFilter}
        AND ${doneFilter}
      ORDER BY updated_at DESC, id DESC
      LIMIT ${input.limit ?? 100}`;
    return yield* Effect.forEach(rows, (row) => decodeItem(row.item_json));
  }, Effect.mapError(persistenceError));

  const readBotDiagnosticsCounts: WorkItemService["Service"]["readBotDiagnosticsCounts"] =
    Effect.fn("WorkItemService.readBotDiagnosticsCounts")(function* () {
      return yield* NodeSqliteClient.readOnly(
        sql.withTransaction(
          Effect.gen(function* () {
            const countRows = yield* sql<{
              readonly count: number;
            }>`SELECT COUNT(*) AS count FROM work_items
              WHERE json_extract(item_json, '$.archived') = 0
                AND json_extract(item_json, '$.delivery') IS NULL
                AND json_extract(item_json, '$.status') <> 'done'`;
            const openTodoCount = Number(countRows[0]?.count ?? 0);
            let openDeliveryBlockerCount = 0;
            const deliveryBlockerReasonCounts: Record<string, number> = {};
            const pageSize = 200;
            // Keyset pagination on the immutable primary key keeps the scan stable even if rows
            // are updated concurrently between pages.
            let lastId: string | null = null;
            while (true) {
              const cursor = lastId;
              const rows: ReadonlyArray<{ readonly id: string; readonly item_json: string }> =
                cursor === null
                  ? yield* sql<{
                      readonly id: string;
                      readonly item_json: string;
                    }>`SELECT id, item_json FROM work_items
                    WHERE json_extract(item_json, '$.archived') = 0
                      AND json_extract(item_json, '$.delivery') IS NOT NULL
                    ORDER BY id ASC
                    LIMIT ${pageSize}`
                  : yield* sql<{
                      readonly id: string;
                      readonly item_json: string;
                    }>`SELECT id, item_json FROM work_items
                    WHERE json_extract(item_json, '$.archived') = 0
                      AND json_extract(item_json, '$.delivery') IS NOT NULL
                      AND id > ${cursor}
                    ORDER BY id ASC
                    LIMIT ${pageSize}`;
              if (rows.length === 0) break;
              for (const row of rows) {
                const item = yield* decodeItem(row.item_json);
                const attention = deriveDeliveryAttention(item);
                if (attention === null) continue;
                openDeliveryBlockerCount += 1;
                deliveryBlockerReasonCounts[attention.reason] =
                  (deliveryBlockerReasonCounts[attention.reason] ?? 0) + 1;
              }
              const lastRow = rows.at(-1);
              if (lastRow === undefined) break;
              lastId = lastRow.id;
              if (rows.length < pageSize) break;
            }
            return { openTodoCount, openDeliveryBlockerCount, deliveryBlockerReasonCounts };
          }),
        ),
      );
    }, Effect.mapError(persistenceError));

  const updateExecution = Effect.fn("WorkItemService.updateExecution")(function* (
    itemId: WorkItemId,
    executionId: WorkItemExecutionId,
    patch: Partial<
      Pick<
        WorkItemExecution,
        | "runId"
        | "status"
        | "error"
        | "summary"
        | "stopRequested"
        | "submitted"
        | "artifacts"
        | "resolvedWorkspacePath"
        | "branch"
        | "checkpointId"
        | "checkpointRef"
        | "codeEvidenceCapturedAt"
      >
    >,
    expected?: { version: number; execution: WorkItemExecution },
  ) {
    const updatedExecution = yield* writes.withPermits(1)(
      sql.withTransaction(
        Effect.gen(function* () {
          const item = yield* readItem(itemId);
          const current = item.executions.find((entry) => entry.id === executionId);
          if (!current) return false;
          if (
            expected !== undefined &&
            (item.version !== expected.version || !sameExecution(current, expected.execution))
          ) {
            yield* Queue.offer(pending, undefined);
            return false;
          }
          const next = { ...current, ...patch };
          if (
            next.runId === current.runId &&
            next.status === current.status &&
            next.error === current.error &&
            next.summary === current.summary &&
            next.stopRequested === current.stopRequested &&
            next.submitted === current.submitted &&
            next.artifacts === current.artifacts &&
            next.resolvedWorkspacePath === current.resolvedWorkspacePath &&
            next.branch === current.branch &&
            next.checkpointId === current.checkpointId &&
            next.checkpointRef === current.checkpointRef &&
            next.codeEvidenceCapturedAt === current.codeEvidenceCapturedAt
          )
            return false;
          const now = yield* nowIso;
          const updated = {
            ...item,
            updatedAt: now,
            executions: item.executions.map((entry) =>
              entry.id === executionId ? { ...next, updatedAt: now } : entry,
            ),
          };
          if (
            (next.runId !== current.runId && patch.stopRequested === false) ||
            !executionIsActive(next)
          )
            yield* sql`DELETE FROM work_item_outbox WHERE execution_id = ${executionId} AND effect_type = 'stop'`;
          yield* save(updated, "execution.updated");
          return true;
        }),
      ),
    );
    if (updatedExecution) yield* notify;
  }, Effect.mapError(persistenceError));

  const resumeIssueExecution = Effect.fn("WorkItemService.resumeIssueExecution")(function* (
    item: WorkItem,
    execution: WorkItemExecution,
    records: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
  ) {
    const root = records.runs.find((run) => run.id === execution.runId);
    if (
      item.archived ||
      item.status === "done" ||
      root === undefined ||
      !["completed", "failed", "interrupted", "cancelled"].includes(root.status) ||
      execution.sideChatOf === undefined ||
      execution.specRevision !== item.specRevision ||
      records.thread.lineage.sideChat !== true ||
      records.thread.lineage.parentThreadId !== execution.sideChatOf ||
      records.thread.archivedAt !== null ||
      records.thread.deletedAt !== null
    )
      return execution;
    const rows = yield* sql<{
      linked_at: string | null;
    }>`SELECT (SELECT MIN(occurred_at) FROM work_item_events WHERE work_item_id = ${item.id} AND event_type = 'link_issue') AS linked_at
      FROM work_item_delivery_actions WHERE work_item_id = ${item.id} AND kind = 'create_issue' LIMIT 1`;
    if (rows[0] === undefined || (item.delivery !== undefined && rows[0].linked_at === null))
      return execution;
    const linkedAt = rows[0].linked_at;
    const userMessages = new Set(
      records.messages
        .filter(
          (message) =>
            message.role === "user" &&
            message.createdBy === "user" &&
            (message.creationSource === "web" || message.creationSource === "mobile"),
        )
        .map((message) => message.id),
    );
    // Linking can commit before this worker sees the user's continuation.
    const continued = records.runs
      .filter(
        (run) =>
          run.ordinal > root.ordinal &&
          run.status !== "rolled_back" &&
          run.status !== "queued" &&
          (linkedAt === null || DateTime.formatIso(run.requestedAt) <= linkedAt) &&
          userMessages.has(run.userMessageId),
      )
      .toSorted((a, b) => b.ordinal - a.ordinal)[0];
    return continued === undefined
      ? execution
      : {
          ...execution,
          runId: continued.id,
          status: "recovering" as const,
          stopRequested: false,
          summary: "",
          submitted: false,
          artifacts: [],
          error: null,
        };
  });

  const refreshExecutions = Effect.fn("WorkItemService.refreshExecutions", {
    attributes: routineSpan,
  })(function* (threadIds: ReadonlySet<ThreadId>, checkpointThreadIds: ReadonlySet<ThreadId>) {
    const evidenceFilter =
      checkpointThreadIds.size === 0
        ? sql`0 = 1`
        : sql`id IN (SELECT work_item_id FROM work_item_threads WHERE role = 'execution' AND thread_id IN ${sql.in([...checkpointThreadIds])})`;
    const issueFilter = sql`json_extract(item_json, '$.archived') = 0 AND json_extract(item_json, '$.status') <> 'done' AND id IN (SELECT work_item_id FROM work_item_delivery_actions WHERE kind = 'create_issue')`;
    const changedIssueFilter =
      threadIds.size === 0
        ? issueFilter
        : sql`${issueFilter} AND id IN (SELECT work_item_id FROM work_item_threads WHERE role = 'execution' AND thread_id IN ${sql.in([...threadIds])})`;
    const rows = yield* sql<{
      item_json: string;
      issue_creation: number;
    }>`SELECT item_json, (${issueFilter}) AS issue_creation
      FROM work_items WHERE active_count > 0 OR ${evidenceFilter} OR (${changedIssueFilter})`;
    const items = yield* Effect.forEach(rows, (row) =>
      decodeItem(row.item_json).pipe(
        Effect.map((item) => ({
          item,
          canResumeIssue: row.issue_creation === 1,
        })),
      ),
    );
    yield* Effect.forEach(
      items,
      ({ item, canResumeIssue }) =>
        Effect.forEach(
          item.executions.filter(
            (entry) =>
              ((executionIsActive(entry) || (canResumeIssue && entry.sideChatOf !== undefined)) &&
                (threadIds.size === 0 || threadIds.has(entry.threadId))) ||
              checkpointThreadIds.has(entry.threadId),
          ),
          (execution) =>
            Effect.gen(function* () {
              if (execution.runId === null) return;
              const result = yield* Effect.result(
                threads.getThreadRecords(
                  execution.threadId,
                  [
                    "runs",
                    "nodes",
                    "runtimeRequests",
                    "messages",
                    "subagents",
                    "providerThreads",
                    "checkpointScopes",
                    "checkpoints",
                  ],
                  { runtimeRequestStatuses: ["pending"] },
                ),
              );
              if (result._tag === "Failure") {
                if (executionIsActive(execution) && execution.status !== "recovering")
                  yield* updateExecution(item.id, execution.id, { status: "recovering" });
                return;
              }
              const records = result.success;
              const resumed =
                canResumeIssue && execution.sideChatOf !== undefined
                  ? yield* resumeIssueExecution(item, execution, records)
                  : execution;
              const root = records.runs.find((run) => run.id === resumed.runId);
              if (!root) {
                if (executionIsActive(execution))
                  yield* updateExecution(item.id, execution.id, { status: "recovering" });
                return;
              }
              const resuming = root.id !== execution.runId;
              const stopRequested = execution.stopRequested && !resuming;
              const owned = workItemExecutionScope(records, root.id);
              if (!executionIsActive(execution) && !resuming) {
                yield* updateExecution(
                  item.id,
                  execution.id,
                  workItemCodeEvidence(execution, records, owned.runIds, yield* nowIso),
                );
                return;
              }
              if (stopRequested && owned.unrelatedActive) {
                yield* updateExecution(item.id, execution.id, {
                  status: "recovering",
                  error: WORK_ITEM_UNRELATED_WORK,
                });
                return;
              }
              const progress = delegatedTaskProgress(owned);
              const ownedRootNodeIds = new Set(
                owned.runs.flatMap((run) => (run.rootNodeId === null ? [] : [run.rootNodeId])),
              );
              const ownedNodeIds = new Set([
                ...ownedRootNodeIds,
                ...records.nodes
                  .filter((node) =>
                    node.runId !== null
                      ? owned.runIds.has(node.runId)
                      : ownedRootNodeIds.has(node.rootNodeId),
                  )
                  .map((node) => node.id),
              ]);
              const awaitingInput = records.runtimeRequests.some(
                (request) =>
                  request.status === "pending" &&
                  request.kind !== "dynamic_tool_call" &&
                  ownedNodeIds.has(request.nodeId),
              );
              let status: WorkItemExecution["status"];
              if (
                progress.state !== "result_available" ||
                owned.runs.some((run) => run.status === "queued")
              ) {
                const activeRun = owned.runs.find((run) =>
                  ["preparing", "queued", "starting", "running", "waiting"].includes(run.status),
                );
                status = stopRequested
                  ? "stopping"
                  : activeRun?.status === "waiting" ||
                      awaitingInput ||
                      activeRun?.queueHeld === true ||
                      progress.state === "waiting_for_children"
                    ? "waiting"
                    : activeRun?.status === "preparing"
                      ? "preparing"
                      : "running";
              } else {
                const terminal = progress.resultRun ?? root;
                status =
                  stopRequested ||
                  ["cancelled", "interrupted", "rolled_back"].includes(terminal.status)
                    ? "cancelled"
                    : terminal.status === "failed"
                      ? "failed"
                      : "completed";
              }
              const summary =
                (!resuming && execution.summary) ||
                (status === "completed"
                  ? (owned.messages
                      .filter(
                        (message) =>
                          message.role === "assistant" &&
                          message.runId === (progress.resultRun?.id ?? root.id),
                      )
                      .at(-1)
                      ?.text.slice(0, 16000) ?? "")
                  : "");
              const evidence = workItemCodeEvidence(
                execution,
                records,
                owned.runIds,
                yield* nowIso,
              );
              const failedRun =
                status === "failed" && (progress.resultRun ?? root).status === "failed"
                  ? (progress.resultRun ?? root)
                  : null;
              const failedTurnItems =
                failedRun === null
                  ? []
                  : yield* threads
                      .getThreadRecords(execution.threadId, ["turnItems"], {
                        turnItemRunId: failedRun.id,
                        turnItemTypes: ["error"],
                        turnItemStatuses: ["failed"],
                      })
                      .pipe(
                        Effect.map((failed) => failed.turnItems),
                        Effect.orElseSucceed(() => []),
                      );
              yield* updateExecution(
                item.id,
                execution.id,
                {
                  ...(resuming
                    ? { runId: root.id, stopRequested: false, submitted: false, artifacts: [] }
                    : {}),
                  status,
                  summary,
                  error:
                    status === "failed"
                      ? (latestRootProviderFailure(failedRun, failedTurnItems)?.message ??
                        "Agent execution failed. Open its conversation for details.")
                      : null,
                  ...evidence,
                },
                { version: item.version, execution },
              );
            }),
        ).pipe(Effect.asVoid),
      { concurrency: 4 },
    );
  }, Effect.mapError(persistenceError));

  const launchSideChat = Effect.fn("WorkItemService.launchSideChat")(function* (
    execution: WorkItemExecution & { readonly sideChatOf: ThreadId },
    commandId: CommandId,
    title: string,
    createdBy: "user" | "agent",
  ) {
    yield* threads.dispatch({
      type: "thread.fork",
      commandId: CommandId.make(`${commandId}:fork`),
      sourceThreadId: execution.sideChatOf,
      targetThreadId: execution.threadId,
      sourcePoint: { type: "latest_stable" },
      sideChat: true,
      interactionMode: execution.interactionMode,
      title,
      createdBy,
      creationSource: "server",
    });
    yield* threads.dispatch({
      type: "thread.runtime-mode.set",
      commandId: CommandId.make(`${commandId}:runtime-mode`),
      threadId: execution.threadId,
      runtimeMode: execution.runtimeMode,
    });
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId,
      threadId: execution.threadId,
      messageId: MessageId.make(`work-item:${execution.id}`),
      text: execution.prompt,
      attachments: [],
      modelSelection: execution.modelSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy,
      creationSource: "server",
    });
    return {
      projection: yield* threads.getThreadRecords(execution.threadId, [
        "runs",
        "checkpointScopes",
        "checkpoints",
      ]),
    };
  });

  // Covered by the enclosing WorkItemService.drain span.
  const watchBotLaunchedWorkItemThread = Effect.fnUntraced(function* (
    callerThreadId: ThreadId,
    threadId: ThreadId,
  ) {
    const currentSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (
      currentSettings !== null &&
      currentSettings.botEnabled &&
      (currentSettings.botThreadId === callerThreadId || isBotLaneThreadId(callerThreadId))
    ) {
      yield* watchBotLaunchedThreadInSettings({
        settingsService: settings,
        threadId,
        // A fresh execution has a new thread ID. An exclusion can only predate an outbox replay.
        respectExcluded: true,
      });
    }
  });

  // Covered by the enclosing WorkItemService.drain span.
  const unwatchBotLaunchedWorkItemThread = Effect.fnUntraced(function* (
    callerThreadId: ThreadId,
    threadId: ThreadId,
  ) {
    const currentSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (
      currentSettings !== null &&
      (currentSettings.botThreadId === callerThreadId || isBotLaneThreadId(callerThreadId))
    ) {
      yield* unwatchBotLaunchedThreadInSettings({
        settingsService: settings,
        threadId,
      });
    }
  });

  const runPending = Effect.fn("WorkItemService.drain", { attributes: routineSpan })(function* () {
    yield* effects.withPermits(1)(
      Effect.gen(function* () {
        const rows = yield* sql<{
          execution_id: string;
          work_item_id: string;
          effect_type: string;
          command_id: string;
          caller_thread_id: string | null;
          caller_limits_json: string | null;
        }>`SELECT * FROM work_item_outbox ORDER BY rowid`;
        yield* Effect.forEach(
          rows,
          (row) =>
            Effect.gen(function* () {
              const item = yield* readItem(WorkItemId.make(row.work_item_id));
              const execution = item.executions.find((entry) => entry.id === row.execution_id);
              if (!execution) {
                yield* sql`DELETE FROM work_item_outbox WHERE execution_id = ${row.execution_id} AND effect_type = ${row.effect_type} AND command_id = ${row.command_id}`;
                return;
              }
              const savedLimits =
                row.caller_limits_json === null
                  ? undefined
                  : yield* decodeCallerLimits(row.caller_limits_json);
              if (row.effect_type === "launch") {
                if (
                  execution.deliveryRevision !== undefined &&
                  (item.delivery?.externalStateCategory === "done" ||
                    item.delivery?.releaseSkippedRevision === execution.deliveryRevision ||
                    item.delivery?.scope.revision !== execution.deliveryRevision ||
                    item.delivery.scope.confirmedRevision !== execution.deliveryRevision)
                ) {
                  yield* updateExecution(item.id, execution.id, {
                    status: "cancelled",
                    error:
                      item.delivery?.externalStateCategory === "done"
                        ? "The external issue is already completed."
                        : item.delivery?.releaseSkippedRevision === execution.deliveryRevision
                          ? "Release was skipped for this delivery."
                          : "The delivery scope changed before this automatic action started.",
                  });
                  yield* sql`DELETE FROM work_item_outbox WHERE execution_id = ${execution.id} AND effect_type = 'launch'`;
                  return;
                }
                if (!execution.stopRequested) {
                  if (execution.sideChatOf !== undefined) {
                    const source = yield* Effect.result(
                      threads.getThreadRecords(execution.sideChatOf, ["runs"]),
                    );
                    if (
                      source._tag === "Success" &&
                      orchestrationV2WorktreePending(
                        source.success.thread.worktreePath,
                        source.success.runs,
                      )
                    )
                      return;
                  }
                  const caller =
                    row.caller_thread_id === null
                      ? null
                      : yield* threads.getThreadShell(ThreadId.make(row.caller_thread_id));
                  if (caller !== null && execution.sideChatOf === undefined) {
                    yield* watchBotLaunchedWorkItemThread(caller.id, execution.threadId);
                  }
                  const result = yield* Effect.result(
                    row.caller_thread_id !== null && caller === null
                      ? Effect.fail(
                          new WorkItemError({
                            code: "invalid_request",
                            message: "The calling agent thread is unavailable.",
                          }),
                        )
                      : (execution.sideChatOf === undefined
                          ? launches.launch({
                              commandId: CommandId.make(row.command_id),
                              threadId: execution.threadId,
                              projectId: item.projectId,
                              title: item.title,
                              modelSelection: execution.modelSelection,
                              runtimeMode: execution.runtimeMode,
                              interactionMode: execution.interactionMode,
                              workspaceStrategy: execution.workspaceStrategy,
                              ...(execution.readOnlyWorkspace === true
                                ? { readOnlyWorkspace: true }
                                : {}),
                              createdBy: caller === null ? "user" : "agent",
                              creationSource: "server",
                              ...(caller === null ? {} : { launchedFrom: { threadId: caller.id } }),
                              initialMessage: {
                                messageId: MessageId.make(`work-item:${execution.id}`),
                                text: execution.prompt,
                                attachments: [],
                                ...(caller === null ? {} : { senderThreadId: caller.id }),
                              },
                            })
                          : launchSideChat(
                              { ...execution, sideChatOf: execution.sideChatOf },
                              CommandId.make(row.command_id),
                              item.title,
                              caller === null ? "user" : "agent",
                            )
                        ).pipe(
                          Effect.mapError(persistenceError),
                          Effect.provideService(
                            DispatchModeLimit,
                            effectiveCallerLimits(savedLimits, caller),
                          ),
                        ),
                  );
                  if (result._tag === "Success") {
                    const run = result.success.projection.runs.toSorted(
                      (a, b) => a.ordinal - b.ordinal,
                    )[0];
                    yield* updateExecution(item.id, execution.id, {
                      runId: run?.id ?? null,
                      status: "preparing",
                      error: null,
                      ...(run === undefined
                        ? {}
                        : workItemCodeEvidence(
                            execution,
                            result.success.projection,
                            new Set([run.id]),
                            yield* nowIso,
                          )),
                    });
                  } else {
                    const shell = yield* Effect.result(threads.getThreadShell(execution.threadId));
                    if (shell._tag === "Failure") {
                      yield* updateExecution(item.id, execution.id, {
                        status: "recovering",
                        error:
                          "Could not confirm whether this agent started. Its dispatch will be recovered.",
                      });
                      return;
                    }
                    if (shell.success === null) {
                      if (caller !== null && execution.sideChatOf === undefined) {
                        yield* unwatchBotLaunchedWorkItemThread(caller.id, execution.threadId);
                      }
                      yield* updateExecution(item.id, execution.id, {
                        status: "failed",
                        error:
                          "Could not start this agent. Check its provider and workspace configuration.",
                      });
                    } else {
                      const recovery = yield* Effect.result(
                        threads.getThreadRecords(execution.threadId, ["runs"]),
                      );
                      const run =
                        recovery._tag === "Success"
                          ? recovery.success.runs.toSorted((a, b) => a.ordinal - b.ordinal)[0]
                          : undefined;
                      yield* updateExecution(item.id, execution.id, {
                        ...(run === undefined ? {} : { runId: run.id }),
                        status: "recovering",
                      });
                      if (run === undefined) return;
                    }
                  }
                }
              } else if (executionIsActive(execution)) {
                const shell = yield* Effect.result(threads.getThreadShell(execution.threadId));
                if (shell._tag === "Failure") {
                  yield* updateExecution(item.id, execution.id, {
                    status: "recovering",
                    error:
                      "Could not confirm whether this agent stopped. Its stop request is retained.",
                  });
                  return;
                }
                if (shell.success === null) {
                  yield* updateExecution(item.id, execution.id, { status: "cancelled" });
                } else {
                  const caller =
                    row.caller_thread_id === null
                      ? null
                      : yield* threads.getThreadShell(ThreadId.make(row.caller_thread_id));
                  if (row.caller_thread_id !== null && caller === null) {
                    yield* updateExecution(item.id, execution.id, {
                      status: "recovering",
                      error:
                        "The calling agent thread is unavailable. Stop this execution from the task board.",
                    });
                    return;
                  }
                  const limit = effectiveCallerLimits(savedLimits, caller);
                  let ownershipConflict = false;
                  const stopRuns = new Map<ThreadId, ReadonlyArray<RunId>>();
                  const inspect = Effect.fn("WorkItemService.inspectStopModes")(function* (
                    threadId: ThreadId,
                    ownerTaskId?: NodeId,
                  ): Effect.fn.Return<boolean, WorkItemError> {
                    const target = yield* threads
                      .getThreadShell(threadId)
                      .pipe(Effect.mapError(persistenceError));
                    if (
                      target !== null &&
                      limit !== undefined &&
                      exceededDispatchModeLimit(limit, target) !== undefined
                    )
                      return false;
                    const records = yield* threads
                      .getThreadRecords(threadId, [
                        "runs",
                        "messages",
                        "subagents",
                        "providerThreads",
                      ])
                      .pipe(Effect.mapError(persistenceError));
                    const rootRun =
                      threadId === execution.threadId
                        ? records.runs.find(
                            (run) =>
                              run.id === execution.runId ||
                              (execution.runId === null &&
                                run.userMessageId === `work-item:${execution.id}`),
                          )
                        : (records.runs.find((run) => run.delegatedTaskId === ownerTaskId) ??
                          (records.thread.forkedFrom?.type === "node" &&
                          records.thread.forkedFrom.nodeId === ownerTaskId
                            ? records.runs.toSorted((a, b) => a.ordinal - b.ordinal)[0]
                            : undefined));
                    if (rootRun === undefined && records.runs.length > 0) {
                      ownershipConflict = true;
                      return false;
                    }
                    const owned =
                      rootRun === undefined ? null : workItemExecutionScope(records, rootRun.id);
                    const continuedSideChat =
                      threadId === execution.threadId &&
                      execution.sideChatOf !== undefined &&
                      records.thread.lineage.sideChat === true &&
                      records.thread.lineage.parentThreadId === execution.sideChatOf &&
                      rootRun !== undefined &&
                      records.runs.every(
                        (run) => run.ordinal <= rootRun.ordinal || owned?.runIds.has(run.id),
                      );
                    if (
                      owned !== null &&
                      (owned.unrelatedActive ||
                        (!continuedSideChat &&
                          (owned.runs.length !== records.runs.length ||
                            owned.subagents.length !== records.subagents.length)))
                    ) {
                      ownershipConflict = true;
                      return false;
                    }
                    stopRuns.set(
                      threadId,
                      (continuedSideChat ? records.runs : (owned?.runs ?? [])).map((run) => run.id),
                    );
                    const childIds = yield* threads
                      .listAppOwnedChildThreadIds(threadId)
                      .pipe(Effect.mapError(persistenceError));
                    for (const childId of childIds) {
                      const task = owned?.subagents.find(
                        (entry) => entry.childThreadId === childId,
                      );
                      if (!task || !(yield* inspect(childId, task.id))) return false;
                    }
                    return true;
                  });
                  if (!(yield* inspect(execution.threadId))) {
                    yield* updateExecution(item.id, execution.id, {
                      status: "recovering",
                      error: ownershipConflict
                        ? WORK_ITEM_UNRELATED_WORK
                        : "This caller cannot stop agents with broader permissions. Stop this execution from the task board.",
                    });
                    return;
                  }
                  yield* Effect.gen(function* () {
                    const scopeKey = (yield* digest.digestHex(
                      Digest.sha256,
                      new TextEncoder().encode([...stopRuns.values()].flat().toSorted().join(",")),
                    )).slice(0, 16);
                    yield* threads.dispatch({
                      type: "thread.stop",
                      commandId: CommandId.make(`${row.command_id}:thread:${scopeKey}`),
                      threadId: execution.threadId,
                      expectedRunIds: stopRuns.get(execution.threadId) ?? [],
                      stopDelegatedTasks: false,
                      reason: "Stopped from the task board.",
                    });
                    yield* threads.stopDelegatedTasks({
                      threadId: execution.threadId,
                      commandId: CommandId.make(`${row.command_id}:children:${scopeKey}`),
                      expectedRunIdsByThread: stopRuns,
                      reason: "Stopped from the task board.",
                    });
                  }).pipe(Effect.provideService(DispatchModeLimit, limit));
                }
              }
              yield* sql`DELETE FROM work_item_outbox WHERE execution_id = ${row.execution_id} AND effect_type = ${row.effect_type} AND command_id = ${row.command_id}`;
            }).pipe(
              Effect.catch((cause) =>
                updateExecution(
                  WorkItemId.make(row.work_item_id),
                  WorkItemExecutionId.make(row.execution_id),
                  {
                    status: "recovering",
                    error:
                      "The operation could not be confirmed. Its request is retained for recovery.",
                  },
                ).pipe(
                  Effect.andThen(
                    Effect.logWarning("work-item.effect-failed", {
                      executionId: row.execution_id,
                      cause,
                    }),
                  ),
                ),
              ),
            ),
          { concurrency: 4 },
        );
        const threadIds = yield* Ref.getAndSet(changedThreads, new Set());
        const checkpointThreadIds = yield* Ref.getAndSet(evidenceThreads, new Set());
        yield* refreshExecutions(threadIds, checkpointThreadIds);
      }),
    );
  }, Effect.mapError(persistenceError));

  const syncThreadIssues = Effect.fnUntraced(function* (
    previousItem: WorkItem | undefined,
    next: WorkItem,
    callerThreadId: ThreadId | undefined,
  ) {
    const issue = next.delivery?.issue;
    if (issue) {
      const ref = parseBranchIssueUrl(issue.url);
      if (ref) {
        const linkedPreviously =
          previousItem?.delivery?.issue?.url === issue.url
            ? new Set(previousItem.sources.map((source) => source.threadId))
            : new Set<ThreadId>();
        for (const source of next.sources) {
          if (linkedPreviously.has(source.threadId)) continue;
          const shell = yield* threads.getThreadShell(source.threadId);
          if (shell === null || shell.deletedAt !== null) continue;
          yield* threadIssues
            .link({
              threadId: source.threadId,
              ref: {
                projectId: shell.projectId,
                tracker: IssueTrackerKind.make(ref.provider),
                host: new URL(ref.url).host,
                scope: ref.repository,
                key: ref.id,
              },
              url: ref.url,
              displayKey: `#${ref.id}`,
              title: source.title || next.title,
              source: callerThreadId === undefined ? "manual" : "agent",
            })
            .pipe(Effect.mapError(persistenceError));
        }
      }
    }
    const previousIssue = previousItem?.delivery?.issue;
    if (previousItem && previousIssue) {
      const ref = parseBranchIssueUrl(previousIssue.url);
      if (ref) {
        const remaining = new Set(next.sources.map((source) => source.threadId));
        for (const source of previousItem.sources) {
          if (remaining.has(source.threadId)) continue;
          const shell = yield* threads.getThreadShell(source.threadId);
          if (shell === null || shell.deletedAt !== null) continue;
          yield* threadIssues
            .unlink({
              threadId: source.threadId,
              key: {
                tracker: IssueTrackerKind.make(ref.provider),
                host: new URL(ref.url).host,
                scope: ref.repository,
                key: ref.id,
                url: ref.url,
              },
            })
            .pipe(Effect.mapError(persistenceError));
        }
      }
    }
  });

  const findDeliveryItem = Effect.fn("WorkItemService.findDeliveryItem")(function* (
    issue: BranchIssueRef,
  ) {
    const [existing] = yield* readItems({ issueUrl: issue.url, limit: 1 });
    if (existing || issue.provider !== "github") return existing;
    // GitHub repository names ignore case. Keep exact matches on the unique URL index.
    const [row] = yield* sql<{
      item_json: string;
    }>`SELECT item_json FROM work_items WHERE json_extract(item_json, '$.delivery.issue.url') = ${issue.url} COLLATE NOCASE LIMIT 1`;
    return row ? yield* decodeItem(row.item_json) : undefined;
  });

  const newDeliveryItem = Effect.fn("WorkItemService.newDeliveryItem")(function* (
    projectId: ProjectId,
    issue: BranchIssueRef,
    title: string,
    now: string,
    threadId?: ThreadId,
  ) {
    return {
      id: WorkItemId.make(yield* randomUuidV4),
      projectId,
      title: title.slice(0, 300) || `#${issue.id}`,
      description: "",
      constraints: [],
      acceptanceCriteria: [],
      priority: "P2",
      specRevision: 1,
      version: 1,
      status: threadId === undefined ? "in_progress" : "todo",
      archived: false,
      sources: threadId === undefined ? [] : [{ threadId, title: title.slice(0, 300) }],
      executions: [],
      submission: null,
      acceptedAt: null,
      createdAt: now,
      updatedAt: now,
      delivery: {
        issue,
        scope: {
          revision: 1,
          confirmedRevision: null,
          requiredPullRequests: [],
          changedServices: [],
        },
        evidence: { pullRequests: [], releases: [], planIds: [], anomaly: null },
      },
    } satisfies WorkItem;
  });

  const verifyImage = Effect.fn("WorkItemService.verifyImage")(function* (
    attachment: ChatAttachment,
  ) {
    const path = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
    const invalid = new WorkItemError({
      code: "invalid_request",
      message: "The uploaded image does not match its type.",
    });
    if (!isImage(attachment) || path === null) return yield* invalid;
    const header = yield* fileSystem.open(path).pipe(
      Effect.flatMap((file) => file.readAlloc(12)),
      Effect.scoped,
      Effect.mapError(persistenceError),
    );
    if (Option.isNone(header) || imageMimeTypeFromBytes(header.value) !== attachment.mimeType)
      return yield* invalid;
    return attachment;
  });

  const verificationTransaction = <A, E>(operation: Effect.Effect<A, E>) =>
    sql.withTransaction(operation).pipe(
      writes.withPermits(1),
      Effect.mapError(persistenceError),
      Effect.tap(() => notify),
    );

  const beginVerification: WorkItemService["Service"]["beginVerification"] = Effect.fn(
    "WorkItemService.beginVerification",
  )(
    function* (input) {
      const item = yield* readItem(input.workItemId);
      if (yield* verificationStore.getRunByRequestKey(input.requestKey))
        return yield* verificationStore.createRun(input);
      if (item.projectId !== input.projectId || item.specRevision !== input.specRevision)
        return yield* verificationConflict();
      if (item.archived || item.status === "done")
        return yield* new WorkItemError({
          code: "invalid_state",
          message: "Verification requires an open task.",
        });
      if (
        item.executions.some(executionIsActive) ||
        (yield* verificationStore.getActiveRunForWorkItem(item.id))
      )
        return yield* new WorkItemError({
          code: "invalid_state",
          message: "Another execution or verification is active.",
        });
      const evidence = item.submission?.verificationEvidence;
      if (input.mode === "verify_only") {
        if (
          item.status !== "in_review" ||
          item.submission?.specRevision !== item.specRevision ||
          !evidence ||
          evidence.runId !== input.parentRunId
        )
          return yield* new WorkItemError({
            code: "invalid_state",
            message: "Reverify the current verified submission.",
          });
      } else {
        if (item.status === "in_review" && evidence)
          return yield* new WorkItemError({
            code: "invalid_state",
            message: "Request changes on the verified submission first.",
          });
        yield* save(
          {
            ...item,
            status: "in_progress",
            submission: null,
            version: item.version + 1,
            updatedAt: yield* nowIso,
          },
          "verification.started",
        );
      }
      const run = yield* verificationStore.createRun(input);
      if (input.mode === "verify_only" && run.specHash !== evidence?.specHash)
        return yield* verificationConflict();
      return run;
    },
    verificationTransaction,
    (operation, input) => deliveryCompletionLocks.withLock(input.workItemId, operation),
  );

  const finishVerification: WorkItemService["Service"]["finishVerification"] = Effect.fn(
    "WorkItemService.finishVerification",
  )(function* ({
    workItemId,
    runId,
    expectedRunVersion,
    attempt,
    lastAttempt,
    status,
    authorizeParallel,
  }) {
    const item = yield* readItem(workItemId);
    const run = yield* verificationStore.getRun(runId);
    if (
      !run ||
      run.workItemId !== item.id ||
      run.projectId !== item.projectId ||
      run.specRevision !== item.specRevision ||
      run.stopRequestedAt !== null ||
      attempt.runId !== run.id ||
      attempt.phase !== "decided" ||
      attempt.passed !== (status === "passed")
    )
      return yield* verificationConflict();
    if (run.status === status) {
      const recorded = yield* verificationStore.getAttempt(attempt.id);
      if (
        recorded &&
        run.version === expectedRunVersion + 1 &&
        sameAttempt(recorded, { ...attempt, blindReview: attempt.blindReview ?? null })
      )
        return run;
      return yield* verificationConflict();
    }
    if (
      run.version !== expectedRunVersion ||
      run.staleReason ||
      run.status === "stopping" ||
      run.status === "paused" ||
      ["passed", "failed", "cancelled"].includes(run.status) ||
      item.archived ||
      item.status === "done" ||
      (run.mode === "verify_only" &&
        item.submission?.verificationEvidence?.runId !== run.parentRunId)
    )
      return yield* verificationConflict();
    const now = yield* nowIso;
    const manifest = attempt.manifest;
    const passed = status === "passed";
    const failedRecheck = !passed && run.mode === "verify_only";
    if (
      lastAttempt &&
      (run.mode !== "optimize" ||
        !passed ||
        lastAttempt.runId !== run.id ||
        lastAttempt.sequence !== run.attemptCount + 1 ||
        lastAttempt.kept !== false ||
        lastAttempt.phase !== "decided" ||
        run.bestAttemptId !== attempt.id ||
        run.bestBundleSha !== manifest?.candidateBundleSha ||
        run.bestMetricValue !== attempt.metricValue)
    )
      return yield* verificationConflict();
    const candidate = run.parallelStrategy
      ? (yield* verificationStore.listTracks(runId)).find(
          (track) =>
            track.status === "passed" &&
            track.latestAttemptId === attempt.id &&
            track.threadId === attempt.threadId,
        )
      : undefined;
    const recordedCandidate = candidate
      ? yield* verificationStore.getAttempt(attempt.id)
      : undefined;
    if (
      run.parallelStrategy &&
      (!candidate?.hostBindings ||
        !recordedCandidate ||
        run.status !== "finalizing" ||
        !sameAttempt(recordedCandidate, attempt))
    )
      return yield* verificationConflict();
    if (run.parallelStrategy && passed) {
      if (!authorizeParallel) return yield* verificationConflict();
      const authorization = yield* Effect.result(authorizeParallel);
      if (
        authorization._tag === "Failure" &&
        authorization.failure.reasonCode !== "approval_revoked"
      )
        return yield* authorization.failure;
      if (run.latestReasonCode === "approval_revoked" || authorization._tag === "Failure") {
        yield* registerTrackCleanups(
          run,
          yield* verificationStore.listTracks(runId),
          new Set(),
        ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
        return yield* verificationStore.transitionRun({
          runId,
          expectedVersion: expectedRunVersion,
          expectedStatus: "finalizing",
          patch: { status: "failed", endedAt: now, latestReasonCode: "approval_revoked" },
        });
      }
    }
    let reverifiedTrackId: string | undefined;
    if (passed && run.mode === "verify_only" && run.parentRunId) {
      const parent = yield* verificationStore.getRun(run.parentRunId);
      if (parent?.parallelStrategy === "all_complete") {
        const tracks = yield* verificationStore.listTracks(parent.id);
        const selected = tracks.find(
          (track) => track.threadId === run.threadId && track.status === "passed",
        );
        if (!selected?.latestAttemptId) return yield* verificationConflict();
        reverifiedTrackId = selected.trackId;
        yield* registerTrackCleanups(parent, tracks, new Set([selected.latestAttemptId])).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
      } else {
        reverifiedTrackId = item.submission?.verificationEvidence?.trackId;
      }
    }
    if (passed) {
      if (run.frozenSpec.blindReview?.enabled) {
        const reviewed = yield* verificationStore.getAttempt(attempt.id);
        if (
          run.status !== "finalizing" ||
          reviewed?.phase !== "reviewing" ||
          !reviewed.reviewThreadId ||
          reviewed.blindReview?.reviewThreadId !== reviewed.reviewThreadId ||
          reviewed.blindReview.verdict !== "pass" ||
          reviewed.blindReview.findings.some((f) => f.severity === "blocking") ||
          !sameAttempt(reviewed, {
            ...attempt,
            phase: "reviewing",
            decision: null,
            passed: null,
            finishedAt: null,
          })
        )
          return yield* verificationConflict();
      } else if (attempt.blindReview) return yield* verificationConflict();
      if (
        !manifest ||
        (run.frozenSpec.optimization &&
          (!improvesMetric(
            run.frozenSpec.optimization,
            attempt.metricValue,
            run.baselineMetricValue,
          ) ||
            manifest.baselineBundleSha !== run.baselineBundleSha ||
            (run.mode === "optimize" && !attempt.kept))) ||
        !run.hostBindings ||
        attempt.decision !== "accept_for_review" ||
        attempt.reasonCode !== null ||
        attempt.violatedPaths.length > 0 ||
        attempt.checks.length !== run.frozenSpec.checks.length ||
        !run.frozenSpec.checks.every((spec) =>
          attempt.checks.some((check) => check.checkId === spec.id && check.passed),
        ) ||
        computeCandidateBundleSha(manifest.repoSnapshots) !== manifest.candidateBundleSha ||
        computeRepoIdentitiesHash(manifest.repoSnapshots) !== run.repoIdentitiesHash ||
        computeRepoIdentitiesHash(run.hostBindings) !== run.repoIdentitiesHash
      )
        return yield* verificationConflict();
      yield* save(
        {
          ...item,
          status: "in_review",
          version: item.version + 1,
          updatedAt: now,
          submission: {
            specRevision: run.specRevision,
            executionIds: [],
            summary: "Verification passed.",
            artifacts: [],
            createdAt: now,
            verificationEvidence: {
              runId,
              attemptId: attempt.id,
              ...(reverifiedTrackId ? { trackId: reverifiedTrackId } : {}),
              ...(candidate
                ? run.parallelStrategy === "all_complete"
                  ? { requiresTrackSelection: true }
                  : { trackId: candidate.trackId }
                : {}),
              specHash: run.specHash,
              manifest,
              verifiedAt: now,
              ...(attempt.blindReview ? { blindReview: attempt.blindReview } : {}),
            },
          },
        },
        "verification.passed",
      );
    } else if (failedRecheck && run.parentRunId) {
      const parent = yield* verificationStore.getRun(run.parentRunId);
      if (!parent || parent.workItemId !== item.id || parent.status !== "passed")
        return yield* verificationConflict();
      yield* verificationStore.transitionRun({
        runId: parent.id,
        expectedStatus: parent.status,
        expectedVersion: parent.version,
        patch: { staleReason: "workspace_changed" },
      });
    }
    if (lastAttempt) yield* verificationStore.upsertAttempt(lastAttempt);
    yield* verificationStore.upsertAttempt(attempt);
    return yield* verificationStore.transitionRun({
      runId,
      expectedVersion: expectedRunVersion,
      expectedStatus: run.status,
      patch: {
        status,
        endedAt: now,
        attemptCount: run.parallelStrategy
          ? run.attemptCount
          : (lastAttempt?.sequence ?? attempt.sequence),
        ...(passed && run.frozenSpec.optimization && attempt.metricValue != null && manifest
          ? {
              bestAttemptId: attempt.id,
              bestMetricValue: attempt.metricValue,
              bestBundleSha: manifest.candidateBundleSha,
            }
          : {}),
        ...(candidate
          ? {
              threadId: candidate.threadId,
              hostBindings: candidate.hostBindings,
              executorRunId: attempt.executorRunId,
            }
          : {}),
        latestReasonCode: attempt.reasonCode,
        staleReason: failedRecheck ? "workspace_changed" : null,
        verifiedAttemptId: passed ? attempt.id : null,
        verifiedBundleSha: passed && manifest ? manifest.candidateBundleSha : null,
      },
    });
  }, verificationTransaction);

  const requestVerificationStop: WorkItemService["Service"]["requestVerificationStop"] = Effect.fn(
    "WorkItemService.requestVerificationStop",
  )(
    function* ({ runId, expectedVersion }) {
      const run = yield* verificationStore.getRun(runId);
      if (!run || ["passed", "failed", "cancelled"].includes(run.status))
        return yield* verificationConflict();
      if (run.status === "stopping") return run;
      return yield* verificationStore.transitionRun({
        runId,
        expectedStatus: run.status,
        expectedVersion,
        patch: {
          status: "stopping",
          stopRequestedAt: yield* nowIso,
          latestReasonCode: run.staleReason === "spec_changed" ? "spec_changed" : "cancelled",
        },
      });
    },
    verificationTransaction,
    Effect.tap((run) => PubSub.publish(verificationStops, run.id)),
  );

  const markVerificationWorkspaceDrifted: WorkItemService["Service"]["markVerificationWorkspaceDrifted"] =
    Effect.fn("WorkItemService.markVerificationWorkspaceDrifted")(function* ({
      workItemId,
      runId,
    }) {
      const item = yield* readItem(workItemId);
      const run = yield* verificationStore.getRun(runId);
      if (
        item.status !== "in_review" ||
        item.submission?.verificationEvidence?.runId !== runId ||
        !run ||
        run.workItemId !== item.id ||
        run.status !== "passed" ||
        (yield* verificationStore.getActiveRunForWorkItem(workItemId))
      )
        return yield* verificationConflict();
      if (!run.staleReason)
        yield* verificationStore.transitionRun({
          runId,
          expectedStatus: "passed",
          expectedVersion: run.version,
          patch: { staleReason: "workspace_changed" },
        });
    }, verificationTransaction);

  const taskFolderUnchanged = Effect.fn("WorkItemService.taskFolderUnchanged")(
    function* (projectId: ProjectId, bindings: VerificationStore.StoredRun["hostBindings"]) {
      const first = bindings?.[0];
      if (!first || !bindings) return false;
      const folder = yield* taskFolders.findContaining(first.cwd);
      if (!folder) return true;
      if (folder.projectId !== projectId) return false;
      const paths = yield* verificationTaskFolderPaths(folder).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, verificationPath),
      );
      return (
        paths !== null &&
        paths.length === bindings.length &&
        bindings.every((binding) => paths.includes(binding.cwd))
      );
    },
    Effect.orElseSucceed(() => false),
  );

  const verifyForAcceptance = Effect.fn("WorkItemService.verifyForAcceptance")(function* (
    input: Extract<WorkItemCommandInput, { type: "review" }>,
  ) {
    const item = yield* get(input.id);
    const evidence = item.submission?.verificationEvidence;
    if (
      !evidence ||
      item.version !== input.expectedVersion ||
      item.status !== "in_review" ||
      item.archived
    )
      return;
    const blocked = verificationBlock(item, "review");
    if (blocked) return yield* blocked;
    const run = yield* verificationStore.getRun(evidence.runId);
    const latest = yield* verificationStore.getLatestRunForWorkItem(item.id);
    if (
      !run ||
      run.status !== "passed" ||
      run.workItemId !== item.id ||
      run.specRevision !== item.specRevision ||
      run.verifiedAttemptId !== evidence.attemptId ||
      run.specHash !== evidence.specHash ||
      run.verifiedBundleSha !== evidence.manifest.candidateBundleSha
    )
      return yield* verificationConflict();
    if (latest && latest.id !== evidence.runId) {
      if (!run.staleReason)
        yield* markVerificationWorkspaceDrifted({ workItemId: item.id, runId: run.id });
      return yield* new WorkItemError({
        code: "invalid_state",
        message: "Verification is outdated. Run verification only before accepting.",
      });
    }
    const select = run.parallelStrategy === "all_complete";
    if (select !== !!input.trackId) return yield* verificationConflict();
    const selected = select
      ? (yield* verificationStore.listTracks(run.id)).find(
          (track) => track.trackId === input.trackId && track.status === "passed",
        )
      : undefined;
    const candidate = selected?.latestAttemptId
      ? yield* verificationStore.getAttempt(selected.latestAttemptId)
      : undefined;
    if (
      select &&
      (!selected?.hostBindings ||
        !candidate?.manifest ||
        !candidate.passed ||
        candidate.reasonCode !== null ||
        candidate.violatedPaths.length > 0 ||
        candidate.checks.length !== run.frozenSpec.checks.length ||
        !run.frozenSpec.checks.every((spec) =>
          candidate.checks.some(
            (check) => check.checkId === spec.id && check.passed && !check.skipped,
          ),
        ) ||
        computeRepoIdentitiesHash(candidate.manifest.repoSnapshots) !== run.repoIdentitiesHash ||
        candidate.runId !== run.id ||
        candidate.threadId !== selected.threadId ||
        candidate.decision !== "accept_for_review" ||
        candidate.manifest.baselineBundleSha !== run.baselineBundleSha ||
        computeRepoIdentitiesHash(selected.hostBindings) !== run.repoIdentitiesHash)
    )
      return yield* verificationConflict();
    const manifest = candidate?.manifest ?? evidence.manifest;
    const bindings = selected?.hostBindings ?? run.hostBindings;
    const checked =
      !run.staleReason &&
      bindings &&
      computeCandidateBundleSha(manifest.repoSnapshots) === manifest.candidateBundleSha &&
      (yield* Effect.forEach(executionRuns({ ...run, hostBindings: bindings }), (part) =>
        taskFolderUnchanged(part.projectId, part.hostBindings),
      )).every(Boolean) &&
      (yield* checkpoints
        .verifyVerificationManifest({
          repositories: bindings,
          manifest,
        })
        .pipe(Effect.provideService(VcsProcess.VcsProcess, vcsProcess)));
    if (!checked || !checked.unchanged) {
      if (!run.staleReason)
        yield* markVerificationWorkspaceDrifted({ workItemId: item.id, runId: run.id });
      return yield* new WorkItemError({
        code: "invalid_state",
        message:
          checked && checked.driftedRepoKeys.length
            ? `Workspace changed (${checked.driftedRepoKeys.join(", ").slice(0, 500)}). Run verification only before accepting.`
            : "Workspace changed. Run verification only before accepting.",
      });
    }
    return {
      runId: run.id,
      version: run.version,
      specRevision: run.specRevision,
      originalBundleSha: run.verifiedBundleSha,
      bundleSha: manifest.candidateBundleSha,
      selected,
      candidate,
      manifest,
    };
  }, Effect.mapError(persistenceError));

  const mutate = Effect.fn("WorkItemService.mutate")(function* (
    input: WorkItemCommandInput,
    callerThreadId?: ThreadId,
    callerLimits?: typeof SavedCallerLimits.Type,
    source?: "mcm",
  ) {
    const proof =
      input.type === "review" && input.decision === "accept" && callerThreadId === undefined
        ? yield* verifyForAcceptance(input)
        : undefined;
    let interruptedRunId: VerificationRunId | undefined;
    const operation = Effect.gen(function* () {
      // Check the receipt under the write lock before touching uploads, which can expire after commit.
      const inputJson = yield* encodeJson({ input, callerThreadId, callerLimits });
      const [prior] = yield* sql<{
        input_json: string;
        result_json: string;
      }>`SELECT input_json, result_json FROM work_item_commands WHERE command_id = ${input.commandId}`;
      if (prior) {
        if (prior.input_json !== inputJson)
          return yield* new WorkItemError({
            code: "conflict",
            message: "This command identifier was already used for another request.",
          });
        const item = yield* decodeItem(prior.result_json);
        const pendingOutbox = yield* sql<{
          found: number;
        }>`SELECT 1 AS found FROM work_item_outbox WHERE work_item_id = ${item.id} LIMIT 1`;
        return {
          result: { item },
          mutated: false,
          hasPendingOutbox: pendingOutbox.length > 0,
          previousItem: undefined,
        };
      }
      const commit = (created?: Pick<WorkItem, "id" | "images">) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const savedLimitsJson =
              callerLimits === undefined ? null : yield* encodeJson(callerLimits);
            if (
              callerThreadId !== undefined &&
              [
                "submit",
                "review",
                "complete_todo",
                "start_delivery",
                "reopen",
                "archive",
                "move",
                "completion_state",
                "reopen_delivery",
                "unlink_issue_thread",
                "skip_release",
              ].includes(input.type)
            ) {
              return yield* new WorkItemError({
                code: "invalid_request",
                message: "This action requires the task owner's client.",
              });
            }
            if (
              input.type === "skip_release" &&
              !isMeituanServiceEnabled(yield* settings.getSettings, "requirements")
            )
              return yield* new WorkItemError({
                code: "invalid_state",
                message: "Enable the Meituan requirements integration first.",
              });
            const now = yield* nowIso;
            let previousItem: WorkItem | undefined;
            let next: WorkItem;
            let mutated = true;
            if (input.type === "start_delivery") {
              yield* requireProject(input.projectId);
              const issue = normalizeIssue(input.issue);
              if (!issue)
                return yield* new WorkItemError({
                  code: "invalid_request",
                  message: "Use a canonical issue identity.",
                });
              const existing = yield* findDeliveryItem(issue);
              if (existing) {
                const blocked = verificationBlock(
                  existing,
                  "start_delivery",
                  !!(yield* verificationStore.getActiveRunForWorkItem(existing.id)),
                );
                if (blocked) return yield* blocked;
              }
              mutated = existing === undefined;
              next = existing ?? (yield* newDeliveryItem(input.projectId, issue, input.title, now));
            } else if (input.type === "create") {
              yield* requireProject(input.projectId);
              next = {
                ...(created ?? { id: WorkItemId.make(yield* randomUuidV4) }),
                projectId: input.projectId,
                title: input.title,
                description: input.description,
                constraints: input.constraints,
                acceptanceCriteria: input.acceptanceCriteria,
                priority: input.priority,
                specRevision: 1,
                version: 1,
                status: "todo",
                archived: false,
                sources: input.sources,
                executions: [],
                submission: null,
                acceptedAt: null,
                createdAt: now,
                updatedAt: now,
              };
            } else {
              let item = yield* readItem(input.id);
              previousItem = item;
              const activeRun = yield* verificationStore.getActiveRunForWorkItem(item.id);
              if (proof) {
                const current = yield* verificationStore.getRun(proof.runId);
                if (
                  !current ||
                  current.version !== proof.version ||
                  current.status !== "passed" ||
                  current.staleReason ||
                  current.verifiedBundleSha !== proof.originalBundleSha ||
                  item.specRevision !== proof.specRevision ||
                  item.submission?.verificationEvidence?.runId !== proof.runId
                )
                  return yield* verificationConflict();
                const { selected, candidate, manifest } = proof;
                if (selected && candidate && item.submission?.verificationEvidence) {
                  const tracks = yield* verificationStore.listTracks(current.id);
                  if (
                    !tracks.some(
                      (track) =>
                        track.trackId === selected.trackId &&
                        track.status === "passed" &&
                        track.latestAttemptId === candidate.id,
                    )
                  )
                    return yield* verificationConflict();
                  yield* verificationStore.transitionRun({
                    runId: current.id,
                    expectedStatus: "passed",
                    expectedVersion: current.version,
                    patch: {
                      verifiedAttemptId: candidate.id,
                      verifiedBundleSha: proof.bundleSha,
                      threadId: selected.threadId,
                      executorRunId: candidate.executorRunId,
                      hostBindings: selected.hostBindings,
                    },
                  });
                  yield* registerTrackCleanups(current, tracks, new Set([candidate.id])).pipe(
                    Effect.provideService(SqlClient.SqlClient, sql),
                  );
                  item = {
                    ...item,
                    submission: {
                      ...item.submission,
                      verificationEvidence: {
                        ...item.submission.verificationEvidence,
                        requiresTrackSelection: false,
                        trackId: selected.trackId,
                        attemptId: candidate.id,
                        manifest,
                      },
                    },
                  };
                }
              }
              yield* requireProject(item.projectId);
              if (
                input.type === "report" &&
                callerThreadId !== undefined &&
                !item.executions.some(
                  (execution) =>
                    execution.id === input.executionId && execution.threadId === callerThreadId,
                )
              ) {
                return yield* new WorkItemError({
                  code: "invalid_request",
                  message: "An agent can only report its own task execution.",
                });
              }
              if (input.type === "report" || input.type === "stop") {
                const resumedExecutions = new Map<WorkItemExecutionId, WorkItemExecution>();
                for (const execution of item.executions.filter(
                  (entry) =>
                    entry.sideChatOf !== undefined &&
                    entry.runId !== null &&
                    (input.executionId === undefined || entry.id === input.executionId),
                )) {
                  const records = yield* threads.getThreadRecords(execution.threadId, [
                    "runs",
                    "messages",
                  ]);
                  const resumed = yield* resumeIssueExecution(item, execution, records);
                  if (resumed !== execution) {
                    yield* sql`DELETE FROM work_item_outbox WHERE execution_id = ${execution.id} AND effect_type = 'stop'`;
                    resumedExecutions.set(resumed.id, resumed);
                  }
                }
                if (resumedExecutions.size > 0)
                  item = {
                    ...item,
                    executions: item.executions.map(
                      (entry) => resumedExecutions.get(entry.id) ?? entry,
                    ),
                  };
              }
              const executions: WorkItemExecution[] = [];
              if (input.type === "start") {
                if (item.executions.length + input.participants.length > 100)
                  return yield* new WorkItemError({
                    code: "invalid_request",
                    message:
                      "This task already has the maximum of 100 executions. Create a follow-up task.",
                  });
                for (const participant of input.participants) {
                  if (participant.sideChatOf !== undefined) {
                    const source = yield* threads.getThreadShell(participant.sideChatOf);
                    if (source === null || source.projectId !== item.projectId)
                      return yield* new WorkItemError({
                        code: "invalid_request",
                        message: "Choose a side chat source in the task project.",
                      });
                  }
                  executions.push({
                    id: WorkItemExecutionId.make(yield* randomUuidV4),
                    workItemId: item.id,
                    threadId: ThreadId.make(yield* randomUuidV4),
                    runId: null,
                    ...participant,
                    prompt: "",
                    specRevision: item.specRevision,
                    ...(input.deliveryRevision === undefined
                      ? {}
                      : { deliveryRevision: input.deliveryRevision }),
                    specSnapshot: {
                      description: item.description,
                      constraints: item.constraints,
                      acceptanceCriteria: item.acceptanceCriteria,
                    },
                    status: "queued",
                    summary: "",
                    artifacts: [],
                    submitted: false,
                    stopRequested: false,
                    error: null,
                    createdAt: now,
                    updatedAt: now,
                  });
                }
              }
              const frozenExecutions = executions.map((execution) => ({
                ...execution,
                prompt: buildWorkItemPrompt(item, execution),
              }));
              next = yield* Effect.try({
                try: () =>
                  decideWorkItem({
                    item,
                    command: input,
                    now,
                    executions: frozenExecutions,
                    verificationActive: !!activeRun,
                    authorizedAcceptedRelease:
                      (input.type === "skip_release" ||
                        (source === "mcm" &&
                          input.type === "start" &&
                          input.deliveryRevision !== undefined)) &&
                      canManageAcceptedRelease(item),
                    verifiedBundleSha: proof?.bundleSha,
                  }),
                catch: persistenceError,
              });
              if (input.type === "update" && next.specRevision !== item.specRevision) {
                yield* verificationStore.markRunsStaleForWorkItem({
                  workItemId: item.id,
                  reason: "spec_changed",
                  now,
                });
                interruptedRunId = activeRun?.id;
              }
              if (input.type === "start")
                for (const execution of executions) {
                  yield* sql`INSERT INTO work_item_outbox (execution_id, work_item_id, effect_type, command_id, caller_thread_id, caller_limits_json) VALUES (${execution.id}, ${item.id}, 'launch', ${`work-item:${execution.id}:launch`}, ${callerThreadId ?? null}, ${savedLimitsJson})`;
                }
              if (
                input.type === "stop" ||
                input.type === "delivery_scope" ||
                input.type === "skip_release"
              )
                for (const execution of next.executions.filter(
                  (entry) =>
                    entry.stopRequested &&
                    executionIsActive(entry) &&
                    (input.type === "stop" || entry.deliveryRevision !== undefined) &&
                    (input.type !== "stop" ||
                      input.executionId === undefined ||
                      input.executionId === entry.id),
                )) {
                  yield* sql`INSERT INTO work_item_outbox (execution_id, work_item_id, effect_type, command_id, caller_thread_id, caller_limits_json) VALUES (${execution.id}, ${item.id}, 'stop', ${`work-item:${input.commandId}:${execution.id}:stop`}, ${callerThreadId ?? null}, ${savedLimitsJson}) ON CONFLICT(execution_id, effect_type) DO UPDATE SET command_id = excluded.command_id, caller_thread_id = excluded.caller_thread_id, caller_limits_json = excluded.caller_limits_json`;
                }
            }
            if (input.type === "link_issue") {
              if (normalizeIssue(input.issue)?.url !== input.issue.url)
                return yield* new WorkItemError({
                  code: "invalid_request",
                  message: "Use a canonical issue identity.",
                });
              const existing = yield* findDeliveryItem(input.issue);
              if (existing && existing.id !== next.id)
                return yield* new WorkItemError({
                  code: "conflict",
                  message: "This issue already has a work item. Use its existing record.",
                });
            }
            if (input.type === "create" || input.type === "update")
              for (const source of input.sources) {
                const sourceThread = yield* threads.getThreadShell(source.threadId);
                const linked =
                  sourceThread && next.delivery
                    ? yield* sql<{
                        project_id: string;
                      }>`SELECT project_id FROM work_item_issue_projects WHERE work_item_id = ${next.id} AND project_id = ${sourceThread.projectId}`
                    : [];
                if (
                  sourceThread === null ||
                  (sourceThread.projectId !== next.projectId && linked.length === 0)
                )
                  return yield* new WorkItemError({
                    code: "invalid_request",
                    message: "Task sources must belong to the same project.",
                  });
              }
            if (mutated) yield* save(next, input.type);
            if (
              mutated &&
              (input.type === "start_delivery" ||
                input.type === "update" ||
                input.type === "unlink_issue_thread" ||
                input.type === "link_issue") &&
              next.delivery
            ) {
              const sourceThreads = yield* Effect.forEach(next.sources, (source) =>
                threads.getThreadShell(source.threadId),
              );
              const projectIds = [
                ...new Set([
                  next.projectId,
                  ...sourceThreads.flatMap((thread) => (thread ? [thread.projectId] : [])),
                ]),
              ];
              yield* sql`DELETE FROM work_item_issue_projects WHERE work_item_id = ${next.id}`;
              for (const projectId of projectIds)
                yield* sql`INSERT INTO work_item_issue_projects (work_item_id, project_id) VALUES (${next.id}, ${projectId})`;
            }
            yield* sql`INSERT INTO work_item_commands (command_id, input_json, result_json) VALUES (${input.commandId}, ${inputJson}, ${yield* encodeItem(next)})`;
            yield* sql`DELETE FROM work_item_commands WHERE command_id NOT LIKE 'delivery:issue:%' AND rowid NOT IN (SELECT rowid FROM work_item_commands WHERE command_id NOT LIKE 'delivery:issue:%' ORDER BY rowid DESC LIMIT 500)`;
            return { result: { item: next }, mutated, hasPendingOutbox: false, previousItem };
          }),
        );
      if (input.type !== "create" || !input.images?.length) return yield* commit();
      const images = input.images;
      // File uploads carry an extension in their id, even when named like an image.
      if (
        images.some(
          (image) =>
            !AttachmentClaims.attachmentIsPendingUpload(image) ||
            parseAttachmentFileExtension(image.id) !== null ||
            !isProviderSendTurnSupportedImageMimeType(image.mimeType),
        )
      )
        return yield* new WorkItemError({
          code: "invalid_request",
          message: "Only pending image uploads can be attached to a task.",
        });
      const id = WorkItemId.make(yield* randomUuidV4);
      // Keep file I/O outside SQLite. Once commit starts, cancellation must not roll back its files.
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const claimed = yield* restore(
            AttachmentClaims.claimPendingAttachments({
              threadId: `work-item-${id}`,
              attachments: images,
            }).pipe(
              Effect.provideService(ServerConfig.ServerConfig, config),
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(DocumentText.DocumentText, documents),
              Effect.mapError(
                (cause) =>
                  new WorkItemError({
                    code: "invalid_request",
                    message: "Could not attach the uploaded images to the task.",
                    cause,
                  }),
              ),
            ),
          );
          return yield* restore(Effect.forEach(claimed.attachments, verifyImage)).pipe(
            Effect.flatMap((verified) => commit({ id, images: verified })),
            Effect.onError(() =>
              AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
              ),
            ),
          );
        }),
      );
    }).pipe(writes.withPermits(1), Effect.mapError(persistenceError));
    // Resuming a command must not reassign a stop already claimed by the worker.
    const { result, mutated, hasPendingOutbox, previousItem } = yield* input.type === "report" ||
    input.type === "stop" ||
    input.type === "delivery_scope" ||
    input.type === "skip_release"
      ? effects.withPermits(1)(operation)
      : operation;
    if (interruptedRunId) yield* PubSub.publish(verificationStops, interruptedRunId);
    if (mutated && proof?.selected && Option.isSome(verificationCleanup))
      yield* verificationCleanup.value.reclaimPendingCleanups(proof.runId).pipe(Effect.ignore);
    if (mutated) {
      yield* syncThreadIssues(previousItem, result.item, callerThreadId).pipe(
        Effect.mapError(persistenceError),
      );
      yield* notify;
    }
    if (mutated || hasPendingOutbox) yield* Queue.offer(pending, undefined);
    return result;
  });

  const associateIssue = Effect.fn("WorkItemService.associateIssue")(function* (input: {
    projectId: ProjectId;
    threadId: ThreadId;
    issue: BranchIssueRef;
    title: string;
    automatic?: boolean;
  }) {
    const { item: result, changed: associatedChanged } = yield* writes
      .withPermits(1)(
        sql.withTransaction(
          Effect.gen(function* () {
            const thread = yield* threads.getThreadShell(input.threadId);
            if (
              thread === null ||
              thread.deletedAt !== null ||
              thread.projectId !== input.projectId
            )
              return yield* new WorkItemError({
                code: "invalid_request",
                message: "The issue source must match its conversation project.",
              });
            const normalized = parseBranchIssueUrl(input.issue.url);
            if (normalized === null)
              return yield* new WorkItemError({
                code: "invalid_request",
                message: "Unsupported issue link.",
              });
            const existing = yield* findDeliveryItem(normalized);
            if (input.automatic && existing?.delivery?.dismissedThreadIds?.includes(input.threadId))
              return { item: existing, changed: false };
            if (existing?.sources.some((source) => source.threadId === input.threadId))
              return { item: existing, changed: false };
            if (existing !== undefined && existing.sources.length >= 32)
              return yield* new WorkItemError({
                code: "invalid_request",
                message: "This issue already has 32 linked conversations.",
              });
            const now = yield* nowIso;
            const next: WorkItem = existing
              ? {
                  ...existing,
                  ...(existing.delivery
                    ? {
                        delivery: {
                          ...existing.delivery,
                          dismissedThreadIds: existing.delivery.dismissedThreadIds?.filter(
                            (id) => id !== input.threadId,
                          ),
                        },
                      }
                    : {}),
                  sources: [...existing.sources, { threadId: input.threadId, title: input.title }],
                  version: existing.version + 1,
                  updatedAt: now,
                }
              : yield* newDeliveryItem(
                  input.projectId,
                  normalized,
                  input.title,
                  now,
                  input.threadId,
                );
            yield* save(next, "issue.associated");
            yield* sql`INSERT OR IGNORE INTO work_item_issue_projects (work_item_id, project_id) VALUES (${next.id}, ${input.projectId})`;
            return { item: next, changed: true };
          }),
        ),
      )
      .pipe(Effect.mapError(persistenceError));
    if (associatedChanged) yield* notify;
    const linked = result.delivery?.issue;
    if (linked && result.sources.some((source) => source.threadId === input.threadId)) {
      const ref = parseBranchIssueUrl(linked.url);
      if (ref)
        yield* threadIssues
          .link({
            threadId: input.threadId,
            ref: {
              projectId: input.projectId,
              tracker: IssueTrackerKind.make(ref.provider),
              host: new URL(ref.url).host,
              scope: ref.repository,
              key: ref.id,
            },
            url: ref.url,
            displayKey: `#${ref.id}`,
            title: input.title || result.title,
            source: input.automatic === false ? "manual" : "agent",
          })
          .pipe(Effect.mapError(persistenceError));
    }
    return result;
  });

  const recordDelivery = Effect.fn("WorkItemService.recordDelivery")(function* (
    id: WorkItemId,
    expectedVersion: number,
    delivery: WorkItemDelivery,
  ) {
    const result = yield* writes
      .withPermits(1)(
        sql.withTransaction(
          Effect.gen(function* () {
            const current = yield* get(id);
            if (
              current.version !== expectedVersion ||
              current.delivery?.scope.revision !== delivery.scope.revision
            )
              return yield* new WorkItemError({
                code: "conflict",
                message: "The delivery scope changed during synchronization.",
              });
            const status = resolveDeliveryWorkItemStatus(current, delivery);
            const next = {
              ...current,
              status,
              delivery,
              version: current.version + 1,
              updatedAt: yield* nowIso,
            };
            yield* save(next, "delivery.updated");
            return next;
          }),
        ),
      )
      .pipe(Effect.mapError(persistenceError));
    yield* notify;
    return result;
  });

  const attachTodoThread = Effect.fn("WorkItemService.attachTodoThread")(function* (input: {
    id: WorkItemId;
    projectId: ProjectId;
    threadId: ThreadId;
    title: string;
  }) {
    const result = yield* writes
      .withPermits(1)(
        sql.withTransaction(
          Effect.gen(function* () {
            const item = yield* readItem(input.id);
            const blocked = verificationBlock(
              item,
              "bot_todo",
              !!(yield* verificationStore.getActiveRunForWorkItem(item.id)),
            );
            if (blocked) return yield* blocked;
            if (item.delivery !== undefined)
              return yield* new WorkItemError({
                code: "invalid_request",
                message: "This task tracks an external delivery, not a simple Todo.",
              });
            if (item.archived || item.status === "done")
              return yield* new WorkItemError({
                code: "invalid_request",
                message: "Start the conversation from an open Todo.",
              });
            yield* requireProject(input.projectId);
            const thread = yield* threads.getThreadShell(input.threadId);
            if (thread === null || thread.projectId !== input.projectId)
              return yield* new WorkItemError({
                code: "invalid_request",
                message: "The launched conversation must belong to the target project.",
              });
            const now = yield* nowIso;
            const sourceTitle = input.title.slice(0, 300);
            const alreadyLinked = item.sources.some((source) => source.threadId === input.threadId);
            const next: WorkItem = {
              ...item,
              projectId: input.projectId,
              status: item.status === "todo" ? "in_progress" : item.status,
              sources: alreadyLinked
                ? item.sources
                : [...item.sources, { threadId: input.threadId, title: sourceTitle }],
              version: item.version + 1,
              updatedAt: now,
            };
            yield* save(next, "todo.thread_attached");
            return next;
          }),
        ),
      )
      .pipe(Effect.mapError(persistenceError));
    yield* notify;
    return result;
  });

  const archiveTodo = Effect.fn("WorkItemService.archiveTodo")(function* (input: {
    id: WorkItemId;
    archived: boolean;
  }) {
    const { item, changed: archivedChanged } = yield* writes
      .withPermits(1)(
        sql.withTransaction(
          Effect.gen(function* () {
            const item = yield* readItem(input.id);
            const blocked = verificationBlock(
              item,
              "bot_todo",
              !!(yield* verificationStore.getActiveRunForWorkItem(item.id)),
            );
            if (blocked) return yield* blocked;
            if (item.delivery !== undefined)
              return yield* new WorkItemError({
                code: "invalid_request",
                message: "This task tracks an external delivery, not a simple Todo.",
              });
            if (item.executions.some(executionIsActive))
              return yield* new WorkItemError({
                code: "invalid_request",
                message: "Stop the running conversation before archiving this Todo.",
              });
            if (item.archived === input.archived) return { item, changed: false };
            const next: WorkItem = {
              ...item,
              archived: input.archived,
              version: item.version + 1,
              updatedAt: yield* nowIso,
            };
            yield* save(next, input.archived ? "todo.archived" : "todo.unarchived");
            return { item: next, changed: true };
          }),
        ),
      )
      .pipe(Effect.mapError(persistenceError));
    if (archivedChanged) yield* notify;
    return item;
  });

  const subscribeList = (input: WorkItemListInput) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changed);
        return Stream.concat(
          Stream.fromEffect(list(input)),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list(input))),
        );
      }),
    );
  yield* Stream.fromQueue(pending).pipe(
    Stream.runForEach(() => runPending().pipe(Effect.ignoreCause({ log: true }))),
    Effect.forkIn(scope),
  );
  yield* threads.streamDomainEvents.pipe(
    Stream.filter((event) =>
      [
        "run.created",
        "run.updated",
        "subagent.updated",
        "runtime-request.updated",
        "provider-thread.updated",
        "checkpoint.captured",
        "thread.deleted",
      ].includes(event.type),
    ),
    Stream.runForEach((event) =>
      Ref.update(changedThreads, (ids) => new Set([...ids, event.threadId])).pipe(
        Effect.andThen(
          event.type === "checkpoint.captured"
            ? Ref.update(evidenceThreads, (ids) => new Set([...ids, event.threadId]))
            : Effect.void,
        ),
        Effect.andThen(Queue.offer(pending, undefined)),
      ),
    ),
    Effect.ignoreCause({ log: true }),
    Effect.forkIn(scope),
  );
  yield* Queue.offer(pending, undefined);
  return WorkItemService.of({
    generateDraft: Effect.fn("WorkItemService.generateDraft")(
      function* (input) {
        const project = yield* requireProject(input.projectId);
        let context = input.context?.trim() ?? "";
        let sessionModelSelection: ModelSelection | undefined;
        if (input.threadId !== undefined) {
          const thread = yield* threads.getThreadShell(input.threadId);
          if (thread === null || thread.deletedAt !== null)
            return yield* new WorkItemError({
              code: "not_found",
              message: "Conversation unavailable.",
            });
          if (thread.projectId !== input.projectId)
            return yield* new WorkItemError({
              code: "invalid_request",
              message: "The conversation does not belong to this project.",
            });
          if (thread.modelSelection) {
            sessionModelSelection = {
              instanceId: thread.modelSelection.instanceId,
              model: thread.modelSelection.model,
            };
          }
          const records = yield* threads.getThreadRecords(input.threadId, ["messages"]);
          const transcript = records.messages
            .filter((message) => !message.streaming && message.text.trim().length > 0)
            .map((message) => `${message.role}: ${message.text}`)
            .join("\n\n");
          const maxContextLength = 16_000;
          const maxTranscriptLength = 6_000;
          const titleHeader = thread.title.trim()
            ? `Conversation title: ${thread.title.trim()}`.slice(0, maxContextLength)
            : "";
          const userContextBudget = Math.max(
            0,
            maxContextLength - titleHeader.length - (titleHeader ? 2 : 0),
          );
          const userContext =
            context && userContextBudget > 0
              ? `Additional context:\n${context}`.slice(0, userContextBudget)
              : "";
          const reservedLength =
            titleHeader.length + userContext.length + (titleHeader ? 2 : 0) + (userContext ? 2 : 0);
          const transcriptBudget = Math.min(
            maxTranscriptLength,
            Math.max(0, maxContextLength - reservedLength),
          );
          const truncationMarker = "\n\n[...]\n\n";
          const transcriptSlice =
            transcriptBudget <= 0
              ? ""
              : transcript.length <= transcriptBudget
                ? transcript
                : transcriptBudget > truncationMarker.length + 400
                  ? `${transcript.slice(0, Math.floor((transcriptBudget - truncationMarker.length) * 0.35))}${truncationMarker}${transcript.slice(-(transcriptBudget - truncationMarker.length - Math.floor((transcriptBudget - truncationMarker.length) * 0.35)))}`
                  : transcript.slice(-transcriptBudget);
          context = [titleHeader, transcriptSlice, userContext].filter(Boolean).join("\n\n").trim();
        }
        if (!context)
          return yield* new WorkItemError({
            code: "invalid_request",
            message: "Add a title, description, or conversation message before generating a draft.",
          });
        const resolved = resolveProjectSettings(
          yield* settings.getSettings,
          input.projectId,
        ).settings;
        return yield* textGeneration.generateWorkItemDraft({
          projectId: input.projectId,
          context,
          cwd: project.workspaceRoot,
          projectTitle: project.title,
          modelSelection: resolved.textGenerationModelSelection,
          ...(sessionModelSelection ? { sessionModelSelection } : {}),
        });
      },
      Effect.mapError((cause) =>
        isWorkItemError(cause)
          ? cause
          : new WorkItemError({
              code: "execution",
              message: "Could not generate a draft. Try again or fill in the fields manually.",
              cause,
            }),
      ),
    ),
    withDeliveryCompletionLock: deliveryCompletionLocks.withLock,
    startMcmPlan: Effect.fn("WorkItemService.startMcmPlan")((input) =>
      mutate(input, undefined, undefined, "mcm"),
    ),
    beginVerification,
    finishVerification,
    requestVerificationStop,
    markVerificationWorkspaceDrifted,
    notifyVerificationChanged: Effect.fn("WorkItemService.notifyVerificationChanged")(() => notify),
    verificationStops: Stream.fromPubSub(verificationStops),
    get,
    list,
    subscribeList,
    mutate,
    drain: runPending,
    associateIssue,
    recordDelivery,
    listActiveFull,
    listActiveDeliveries,
    listTodos,
    readBotDiagnosticsCounts,
    attachTodoThread,
    archiveTodo,
  });
});

export const layer = Layer.effect(WorkItemService, make).pipe(
  Layer.provide(Layer.merge(VerificationStore.layer, TaskFolderStore.layer)),
);
