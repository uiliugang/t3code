import {
  type BotDeliveryAttentionReason,
  type BotDiagnosticsInboxItem,
  type BotDiagnosticsLaneItem,
  type BotDiagnosticsSource,
  type BotDiagnosticsSummary,
  type BotDiagnosticsWatchdogTarget,
  type BotMemorySummarySnapshot,
  type BotRouterOverviewSnapshot,
  type BotWatchdogSnapshot,
  type BotWatchdogTargetSnapshot,
  type DeliverySummary,
  type IssueProvider,
  type WorkItem,
  type WorkItemPriority,
  type WorkItemStatus,
  IsoDateTime,
  OrchestrationV2ShellThreadStatus,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ThreadId,
  botLaneThreadIdFor,
  effectiveBotName,
  isBotLaneThreadId,
  isSafeBotDiagnosticsIdentifier,
  sanitizeIsoDateTime,
  sanitizeServerVersion,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { isManagedExecutionThread } from "../orchestration-v2/managedExecutionThread.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkItems from "../work-items/WorkItemService.ts";
import { deriveDeliveryAttention } from "./botDeliveryDerivation.ts";
import {
  threadPullRequestKeyOf,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";
import * as BotMemoryService from "./BotMemoryService.ts";
import { formatPinnedL0Text } from "./botMemoryScoring.ts";
import * as BotSupervisionLaneService from "./BotSupervisionLaneService.ts";
import * as BotWatchdogService from "./BotWatchdogService.ts";
import { isSettledThreadShell } from "./botSupervisionReconcile.ts";
import { BOT_FOLDER } from "./botCharter.ts";

const MAX_SUPERVISED_THREADS = 20;
const MEMORY_MAX_CHARS = 4_096;
const WATCHDOG_LOG_TAIL = 10;

const ACTIVE_SHELL_STATUSES: ReadonlySet<OrchestrationV2ShellThreadStatus> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);
const decodeShellThreadStatus = Schema.decodeUnknownOption(OrchestrationV2ShellThreadStatus);

function safeDiagnosticsIdentifier(value: string | null | undefined): string | null {
  return isSafeBotDiagnosticsIdentifier(value) ? value : null;
}

function safeDiagnosticsStatus(value: unknown): OrchestrationV2ShellThreadStatus | null {
  return typeof value === "string" ? Option.getOrNull(decodeShellThreadStatus(value)) : null;
}

export interface BotWatchedPullRequestSummary {
  readonly repository: string;
  readonly number: number;
  readonly url: string;
}

export interface BotSupervisedThreadSummary {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly link: string;
  readonly branch: string | null;
  readonly status: OrchestrationV2ShellThreadStatus;
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
  readonly watchedPullRequests: ReadonlyArray<BotWatchedPullRequestSummary>;
  readonly updatedAt: IsoDateTime;
}

export interface BotDeliveryBlockerSummary {
  readonly workItemId: string;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly provider: IssueProvider;
  readonly issueId: string;
  readonly issueUrl: string;
  readonly reason: BotDeliveryAttentionReason;
  readonly progress: DeliverySummary["progress"];
  readonly summary: string;
  readonly version: number;
  readonly scopeRevision: number;
  readonly requiredPullRequests: number;
  readonly mergedPullRequests: number;
  readonly changedServices: number;
  readonly releasedServices: number;
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly updatedAt: IsoDateTime;
}

export interface BotTodoSummary {
  readonly workItemId: string;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly status: WorkItemStatus;
  readonly priority: WorkItemPriority;
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly updatedAt: IsoDateTime;
}

export interface BotStatusSnapshot {
  readonly enabled: boolean;
  readonly botName: string;
  readonly botThreadId: ThreadId | null;
  readonly globalSupervision: boolean;
  readonly autoRemediate: boolean;
  readonly watchedThreadIds: ReadonlyArray<ThreadId>;
  readonly excludedThreadIds: ReadonlyArray<ThreadId>;
  readonly supervisedThreads: ReadonlyArray<BotSupervisedThreadSummary>;
  readonly memory: {
    readonly path: string;
    readonly exists: boolean;
    readonly content: string | null;
  };
  /** Compact L0 pinned memory core + scope counts from the structured SQLite store. */
  readonly memorySummary?: BotMemorySummarySnapshot | null | undefined;
  readonly watchdog: BotWatchdogSnapshot | null;
  /** Supervision-lane and router inbox snapshot, when the lane service is available. */
  readonly routerOverview: BotRouterOverviewSnapshot | null;
  /** Up to 20 live delivery blockers, read from persisted tasks. */
  readonly deliveryBlockers: ReadonlyArray<BotDeliveryBlockerSummary>;
  /** Up to 30 open zero-form Todos that track no external delivery. */
  readonly todos: ReadonlyArray<BotTodoSummary>;
}

const MAX_DELIVERY_BLOCKERS = 20;
const MAX_TODOS = 30;

interface BotSelectionSettings {
  readonly botThreadId: ThreadId | null;
  readonly botGlobalSupervision: boolean;
  readonly botWatchedThreadIds: ReadonlyArray<ThreadId>;
  readonly botExcludedThreadIds: ReadonlyArray<ThreadId>;
}

const collectShellThreads = Effect.fnUntraced(function* (
  threads: ThreadManagementService.ThreadManagementServiceShape,
  settings: BotSelectionSettings,
  excludedSet: ReadonlySet<ThreadId>,
  watchedSet: ReadonlySet<ThreadId>,
) {
  if (settings.botGlobalSupervision) {
    return (yield* threads.getShellSnapshot({ location: "active" })).threads;
  }
  const neededIds = new Set<ThreadId>();
  for (const id of watchedSet) {
    if (!excludedSet.has(id)) neededIds.add(id);
  }
  if (settings.botThreadId !== null) neededIds.add(settings.botThreadId);
  return neededIds.size === 0
    ? []
    : (yield* threads.getShellSnapshot({ location: "active", threadIds: [...neededIds] })).threads;
});

function filterSupervisedShells(
  shellThreads: ReadonlyArray<OrchestrationV2ThreadShell>,
  settings: BotSelectionSettings,
  excludedSet: ReadonlySet<ThreadId>,
  watchedSet: ReadonlySet<ThreadId>,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  return shellThreads.filter(
    (shell) =>
      shell.deletedAt === null &&
      shell.archivedAt === null &&
      shell.lineage.relationshipToParent !== "subagent" &&
      shell.lineage.sideChat !== true &&
      shell.id !== settings.botThreadId &&
      !isBotLaneThreadId(shell.id) &&
      !excludedSet.has(shell.id) &&
      (settings.botGlobalSupervision || watchedSet.has(shell.id)),
  );
}

function resolveBotWorkspaceDir(input: {
  readonly botShell: OrchestrationV2ThreadShell | undefined;
  readonly scratchRoot: Option.Option<string>;
  readonly baseDir: string;
  readonly path: {
    join(...parts: ReadonlyArray<string>): string;
    resolve(...parts: ReadonlyArray<string>): string;
  };
}): string {
  const worktreePath = input.botShell?.worktreePath ?? null;
  if (worktreePath !== null) return worktreePath;
  return Option.isSome(input.scratchRoot)
    ? input.path.join(input.scratchRoot.value, BOT_FOLDER)
    : input.path.resolve(input.baseDir, BOT_FOLDER);
}

function threadIdsOf(item: WorkItem): ReadonlyArray<ThreadId> {
  return [...new Set(item.sources.map((source) => source.threadId))];
}

function toTodoSummary(item: WorkItem): BotTodoSummary {
  return {
    workItemId: item.id,
    projectId: item.projectId,
    title: item.title,
    status: item.status,
    priority: item.priority,
    threadIds: threadIdsOf(item),
    updatedAt: item.updatedAt,
  };
}

function toDeliveryBlockerSummary(
  item: WorkItem,
  attention: NonNullable<ReturnType<typeof deriveDeliveryAttention>>,
): BotDeliveryBlockerSummary {
  return {
    workItemId: item.id,
    projectId: item.projectId,
    title: item.title,
    provider: item.delivery!.issue.provider,
    issueId: item.delivery!.issue.id,
    issueUrl: item.delivery!.issue.url,
    reason: attention.reason,
    progress: attention.progress,
    summary: attention.summary,
    version: item.version,
    scopeRevision: item.delivery!.scope.revision,
    requiredPullRequests: attention.requiredPullRequests,
    mergedPullRequests: attention.mergedPullRequests,
    changedServices: attention.changedServices,
    releasedServices: attention.releasedServices,
    threadIds: threadIdsOf(item),
    updatedAt: item.updatedAt,
  };
}

function collectWorkItemSummaries(
  persisted: ReadonlyArray<WorkItem>,
  limits?: {
    readonly maxDeliveryBlockers: number;
    readonly maxTodos: number;
  },
): {
  readonly deliveryBlockers: ReadonlyArray<BotDeliveryBlockerSummary>;
  readonly todos: ReadonlyArray<BotTodoSummary>;
} {
  const maxDeliveryBlockers = limits?.maxDeliveryBlockers ?? Infinity;
  const maxTodos = limits?.maxTodos ?? Infinity;
  const deliveryBlockers: Array<BotDeliveryBlockerSummary> = [];
  const todos: Array<BotTodoSummary> = [];
  for (const item of persisted) {
    if (item.archived) continue;
    if (item.delivery === undefined) {
      if (todos.length < maxTodos && item.status !== "done") todos.push(toTodoSummary(item));
      continue;
    }
    if (deliveryBlockers.length >= maxDeliveryBlockers) continue;
    const attention = deriveDeliveryAttention(item);
    if (attention === null) continue;
    deliveryBlockers.push(toDeliveryBlockerSummary(item, attention));
  }
  return { deliveryBlockers, todos };
}

function priorityTier(entry: {
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
  readonly status: OrchestrationV2ShellThreadStatus;
  readonly watchedPullRequests: ReadonlyArray<BotWatchedPullRequestSummary>;
}): number {
  if (entry.hasPendingApprovals || entry.hasPendingUserInput) return 0;
  if (ACTIVE_SHELL_STATUSES.has(entry.status)) return 1;
  if (entry.status === "failed") return 2;
  if (entry.watchedPullRequests.length > 0) return 3;
  return 4;
}

function mergeWatchedPullRequestLinks(
  shell: OrchestrationV2ThreadShell,
  laneShell: OrchestrationV2ThreadShell | undefined,
) {
  const byKey = new Map<string, ReturnType<typeof threadPullRequestsOf>[number]>();
  for (const current of [shell, laneShell]) {
    if (current === undefined || current.deletedAt !== null || current.archivedAt !== null) {
      continue;
    }
    for (const link of threadPullRequestsOf(current)) {
      if (link.source === "stack-dismissed" || link.watch == null) continue;
      const key = threadPullRequestKeyOf(link);
      if (!byKey.has(key)) byKey.set(key, link);
    }
  }
  return [...byKey.values()];
}

function indexLaneShellsByTarget(
  supervisedShells: ReadonlyArray<OrchestrationV2ThreadShell>,
  loadedShells: ReadonlyArray<OrchestrationV2ThreadShell>,
): ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> {
  const loadedById = new Map(loadedShells.map((shell) => [shell.id, shell]));
  const laneByTarget = new Map<ThreadId, OrchestrationV2ThreadShell>();
  for (const target of supervisedShells) {
    const laneShell = loadedById.get(botLaneThreadIdFor(target.id));
    if (laneShell !== undefined && laneShell.deletedAt === null && laneShell.archivedAt === null) {
      laneByTarget.set(target.id, laneShell);
    }
  }
  return laneByTarget;
}

function toSummary(
  shell: OrchestrationV2ThreadShell,
  laneShell: OrchestrationV2ThreadShell | undefined,
  scope: Pick<McpInvocationContext.McpInvocationScope, "environmentId" | "client">,
) {
  const hasPendingUserInput = shell.pendingRuntimeRequest?.kind === "user_input";
  const hasPendingApprovals =
    shell.pendingRuntimeRequest !== null &&
    shell.pendingRuntimeRequest.kind !== "user_input" &&
    shell.pendingRuntimeRequest.kind !== "auth_refresh" &&
    shell.pendingRuntimeRequest.kind !== "dynamic_tool_call";
  const watchedPullRequests = mergeWatchedPullRequestLinks(shell, laneShell).map((link) => ({
    repository: link.repository,
    number: link.number,
    url: link.url,
  }));
  const summary: BotSupervisedThreadSummary = {
    threadId: shell.id,
    projectId: shell.projectId,
    title: shell.title,
    link: McpInvocationContext.threadLinkFor(scope, shell.id, shell.title),
    branch: shell.branch,
    status: shell.status,
    hasPendingApprovals,
    hasPendingUserInput,
    watchedPullRequests,
    updatedAt: IsoDateTime.make(DateTime.formatIso(shell.updatedAt)),
  };
  return {
    summary,
    tier: priorityTier(summary),
    updatedAtMs: DateTime.toEpochMillis(shell.updatedAt),
  };
}

export const readBotStatus = Effect.fn("Bot.readStatus")(function* (
  scope: Pick<McpInvocationContext.McpInvocationScope, "environmentId" | "client">,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const managedFolders = yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders);
  const watchdogService = yield* Effect.serviceOption(BotWatchdogService.BotWatchdogService);
  const laneService = yield* Effect.serviceOption(
    BotSupervisionLaneService.BotSupervisionLaneService,
  );
  const memoryService = yield* Effect.serviceOption(BotMemoryService.BotMemoryService);
  const workItems = yield* Effect.serviceOption(WorkItems.WorkItemService);

  const settings = yield* serverSettings.getSettings;
  const excludedSet = new Set<ThreadId>(settings.botExcludedThreadIds);
  const watchedSet = new Set<ThreadId>(settings.botWatchedThreadIds);

  const shellThreads = yield* collectShellThreads(threads, settings, excludedSet, watchedSet);

  const supervisedShells = filterSupervisedShells(shellThreads, settings, excludedSet, watchedSet);
  const laneShellsByTarget = indexLaneShellsByTarget(supervisedShells, shellThreads);
  const supervisedThreads = supervisedShells
    .map((shell) => toSummary(shell, laneShellsByTarget.get(shell.id), scope))
    .toSorted((left, right) => left.tier - right.tier || right.updatedAtMs - left.updatedAtMs)
    .slice(0, MAX_SUPERVISED_THREADS)
    .map((entry) => entry.summary);

  const botShell =
    settings.botThreadId === null
      ? undefined
      : shellThreads.find((shell) => shell.id === settings.botThreadId);
  const scratchRoot = Option.isSome(managedFolders)
    ? yield* managedFolders.value.scratchRoot
    : Option.none<string>();
  const botWorkspaceDir = resolveBotWorkspaceDir({
    botShell,
    scratchRoot,
    baseDir: config.baseDir,
    path,
  });
  const memoryPath = path.join(botWorkspaceDir, "MEMORY.md");
  const memorySummary = Option.isSome(memoryService)
    ? yield* memoryService.value.getL0Summary().pipe(Effect.orElseSucceed(() => null))
    : null;
  let exists: boolean;
  let content: string | null = null;
  if (memorySummary !== null) {
    exists = memorySummary.totalActive > 0;
    content = formatPinnedL0Text(memorySummary);
  } else {
    exists = yield* fileSystem.exists(memoryPath).pipe(Effect.orElseSucceed(() => false));
    if (exists) {
      const raw = yield* fileSystem
        .readFileString(memoryPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (raw !== null) {
        const chars = Array.from(raw);
        content =
          chars.length > MEMORY_MAX_CHARS
            ? `${chars.slice(0, MEMORY_MAX_CHARS).join("")}\n...(truncated)`
            : raw;
      }
    }
  }

  const persisted = Option.isSome(workItems)
    ? yield* workItems.value.listActiveFull(100).pipe(Effect.orElseSucceed(() => []))
    : [];
  const { deliveryBlockers, todos } = collectWorkItemSummaries(persisted, {
    maxDeliveryBlockers: MAX_DELIVERY_BLOCKERS,
    maxTodos: MAX_TODOS,
  });

  const watchdogSnapshot = Option.isSome(watchdogService)
    ? yield* watchdogService.value.getSnapshot().pipe(Effect.orElseSucceed(() => null))
    : null;
  const watchdog =
    watchdogSnapshot === null
      ? null
      : ({
          ...watchdogSnapshot,
          targets: watchdogSnapshot.targets.filter(
            (target) =>
              target.healthStatus !== "healthy" ||
              target.mutedUntil !== null ||
              target.circuitState === "open",
          ),
          logs: watchdogSnapshot.logs.slice(-WATCHDOG_LOG_TAIL),
        } satisfies BotWatchdogSnapshot);
  const routerOverviewSnapshot = Option.isSome(laneService)
    ? yield* laneService.value.getRouterOverview().pipe(Effect.orElseSucceed(() => null))
    : null;
  const routerOverview =
    routerOverviewSnapshot === null
      ? null
      : ({
          ...routerOverviewSnapshot,
          inboxItems: routerOverviewSnapshot.inboxItems.filter(
            (item) => item.kind !== "delivery_attention",
          ),
          lanes: routerOverviewSnapshot.lanes.filter(
            (lane) =>
              lane.laneExists || lane.laneStatus === "failed" || lane.targetStatus === "failed",
          ),
        } satisfies BotRouterOverviewSnapshot);

  return {
    enabled: settings.botEnabled,
    botName: effectiveBotName(settings.botName),
    botThreadId: settings.botThreadId,
    globalSupervision: settings.botGlobalSupervision,
    autoRemediate: settings.botAutoRemediate,
    watchedThreadIds: settings.botWatchedThreadIds,
    excludedThreadIds: settings.botExcludedThreadIds,
    supervisedThreads,
    memory: {
      path: memoryPath,
      exists,
      content,
    },
    ...(memorySummary === null ? {} : { memorySummary }),
    watchdog,
    routerOverview,
    deliveryBlockers,
    todos,
  } satisfies BotStatusSnapshot;
});

const DIAGNOSTICS_MAX_UNHEALTHY_TARGETS = 20;
const DIAGNOSTICS_MAX_INBOX_ITEMS = 20;
const DIAGNOSTICS_MAX_LANE_ITEMS = 20;

function incrementCount(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

interface EffectiveWatchdogTargetState {
  readonly healthStatus: BotWatchdogTargetSnapshot["healthStatus"];
  readonly muted: boolean;
  readonly mutedUntil: IsoDateTime | null;
}

/** An expired mute is no longer muted; restore muted health to its underlying state. */
function resolveWatchdogTargetState(
  target: Pick<BotWatchdogTargetSnapshot, "healthStatus" | "circuitState" | "mutedUntil">,
  nowMs: number,
): EffectiveWatchdogTargetState {
  const sanitizedMutedUntil = sanitizeIsoDateTime(target.mutedUntil);
  const mutedUntilMs = sanitizedMutedUntil === null ? null : Date.parse(sanitizedMutedUntil);
  const muted = mutedUntilMs !== null && Number.isFinite(mutedUntilMs) && mutedUntilMs > nowMs;
  const healthStatus = muted
    ? "muted"
    : target.healthStatus === "muted"
      ? target.circuitState === "open"
        ? "circuit_open"
        : "healthy"
      : target.healthStatus;
  return { healthStatus, muted, mutedUntil: muted ? sanitizedMutedUntil : null };
}

function sanitizeBotDiagnosticsWatchdogTarget(
  target: BotWatchdogTargetSnapshot,
  nowMs: number,
): BotDiagnosticsWatchdogTarget {
  const effective = resolveWatchdogTargetState(target, nowMs);
  return {
    threadId: target.threadId,
    targetKind: target.targetKind,
    healthStatus: effective.healthStatus,
    circuitState: target.circuitState,
    faultKind: target.faultKind,
    recoveryCount: target.recoveryCount,
    maxRecoveryAttempts: target.maxRecoveryAttempts,
    tier2Status: target.tier2Status ?? null,
    muted: effective.muted,
    hasConfirmationReason:
      target.confirmationReason !== null && target.confirmationReason.trim().length > 0,
    nextRetryAt: sanitizeIsoDateTime(target.nextRetryAt),
    mutedUntil: effective.mutedUntil,
    lastCheckedAt: sanitizeIsoDateTime(target.lastCheckedAt),
    lastRecoveredAt: sanitizeIsoDateTime(target.lastRecoveredAt),
  };
}

export interface BotDiagnosticsSupervisedThreadInput {
  readonly status: OrchestrationV2ShellThreadStatus;
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
  readonly watchedPullRequests: ReadonlyArray<unknown>;
}

export interface BotDiagnosticsSanitizeInput {
  readonly source: BotDiagnosticsSource;
  readonly generatedAt: IsoDateTime;
  readonly server: BotDiagnosticsSummary["server"];
  readonly settings: {
    readonly botEnabled: boolean;
    readonly botThreadId: ThreadId | null;
    readonly botGlobalSupervision: boolean;
    readonly botAutoRemediate: boolean;
    readonly botWatchedThreadIds: ReadonlyArray<ThreadId>;
    readonly botExcludedThreadIds: ReadonlyArray<ThreadId>;
  };
  readonly supervisedThreads: ReadonlyArray<BotDiagnosticsSupervisedThreadInput>;
  readonly deliveryBlockers: ReadonlyArray<BotDeliveryBlockerSummary>;
  readonly todos: ReadonlyArray<BotTodoSummary>;
  /** Full work-item counts when available; overrides the truncated arrays above. */
  readonly workItemCounts?: {
    readonly openTodoCount: number;
    readonly openDeliveryBlockerCount: number;
    readonly deliveryBlockerReasonCounts: Readonly<Record<string, number>>;
  } | null;
  readonly memorySummary: BotMemorySummarySnapshot | null;
  /** Read-only memory counts when available; overrides `memorySummary`. */
  readonly memoryScopeCounts?: {
    readonly totalActive: number;
    readonly pinnedCount: number;
  } | null;
  readonly memoryExists: boolean;
  readonly watchdog: BotWatchdogSnapshot | null;
  readonly routerOverview: BotRouterOverviewSnapshot | null;
}

/** Builds the redacted diagnostics contract from full live Bot state. */
export function sanitizeBotDiagnostics(input: BotDiagnosticsSanitizeInput): BotDiagnosticsSummary {
  const generatedAt =
    sanitizeIsoDateTime(input.generatedAt) ??
    IsoDateTime.make(DateTime.formatIso(DateTime.nowUnsafe()));
  const nowMs = Date.parse(generatedAt);
  const server = {
    ...input.server,
    version: sanitizeServerVersion(input.server.version),
  };
  const botThreadId = safeDiagnosticsIdentifier(input.settings.botThreadId);
  const supervisedStatusCounts: Record<string, number> = {};
  let pendingApprovalCount = 0;
  let pendingUserInputCount = 0;
  let watchedPullRequestCount = 0;
  for (const thread of input.supervisedThreads) {
    incrementCount(supervisedStatusCounts, thread.status);
    if (thread.hasPendingApprovals) pendingApprovalCount += 1;
    if (thread.hasPendingUserInput) pendingUserInputCount += 1;
    watchedPullRequestCount += thread.watchedPullRequests.length;
  }
  let openDeliveryBlockerCount: number | null = input.deliveryBlockers.length;
  let openTodoCount: number | null = input.todos.length;
  const deliveryBlockerReasons: Record<string, number> = {};
  for (const blocker of input.deliveryBlockers) {
    incrementCount(deliveryBlockerReasons, blocker.reason);
  }
  let deliveryBlockerReasonCounts: Record<string, number> | null = deliveryBlockerReasons;
  if (input.workItemCounts !== undefined) {
    openDeliveryBlockerCount = input.workItemCounts?.openDeliveryBlockerCount ?? null;
    openTodoCount = input.workItemCounts?.openTodoCount ?? null;
    deliveryBlockerReasonCounts =
      input.workItemCounts === null
        ? null
        : { ...input.workItemCounts.deliveryBlockerReasonCounts };
  }
  const memoryTotalActive =
    input.memoryScopeCounts !== undefined
      ? (input.memoryScopeCounts?.totalActive ?? null)
      : (input.memorySummary?.totalActive ?? null);
  const memoryPinnedCount =
    input.memoryScopeCounts !== undefined
      ? (input.memoryScopeCounts?.pinnedCount ?? null)
      : (input.memorySummary?.pinnedCount ?? null);

  let watchdog: BotDiagnosticsSummary["watchdog"] = null;
  if (input.watchdog !== null) {
    const snapshot = input.watchdog;
    const countTargets = snapshot.targets.filter((target) => target.targetKind !== "bot_router");
    const targets = countTargets.map((target) => ({
      target,
      effective: resolveWatchdogTargetState(target, nowMs),
    }));
    const healthCounts: Record<string, number> = {};
    const recentLogActionCounts: Record<string, number> = {};
    for (const { effective } of targets) incrementCount(healthCounts, effective.healthStatus);
    for (const log of snapshot.logs) incrementCount(recentLogActionCounts, log.action);
    const unhealthyTargets = targets
      .filter(
        ({ target, effective }) =>
          isSafeBotDiagnosticsIdentifier(target.threadId) &&
          (effective.healthStatus !== "healthy" ||
            target.circuitState === "open" ||
            effective.muted),
      )
      .slice(0, DIAGNOSTICS_MAX_UNHEALTHY_TARGETS)
      .map(({ target }) => sanitizeBotDiagnosticsWatchdogTarget(target, nowMs));
    watchdog = {
      enabled: snapshot.enabled,
      tier1IntervalSeconds: snapshot.tier1IntervalSeconds,
      tier2Enabled: snapshot.tier2Enabled ?? null,
      updatedAt: sanitizeIsoDateTime(snapshot.updatedAt),
      botTarget:
        snapshot.botTarget === null || !isSafeBotDiagnosticsIdentifier(snapshot.botTarget.threadId)
          ? null
          : sanitizeBotDiagnosticsWatchdogTarget(snapshot.botTarget, nowMs),
      targetCount: countTargets.length,
      healthCounts,
      openCircuitCount: countTargets.filter((target) => target.circuitState === "open").length,
      mutedCount: targets.filter(({ effective }) => effective.muted).length,
      unhealthyTargets,
      recentLogCount: snapshot.logs.length,
      recentLogActionCounts,
    };
  }

  let inbox: BotDiagnosticsSummary["inbox"] = null;
  if (input.routerOverview !== null) {
    const byKind: Record<string, number> = {};
    const unresolved: Array<BotDiagnosticsInboxItem> = [];
    let unresolvedCount = 0;
    for (const item of input.routerOverview.inboxItems) {
      if (item.resolvedAt !== null) continue;
      unresolvedCount += 1;
      incrementCount(byKind, item.kind);
      if (!isSafeBotDiagnosticsIdentifier(item.id)) continue;
      if (unresolved.length >= DIAGNOSTICS_MAX_INBOX_ITEMS) continue;
      unresolved.push({
        id: item.id,
        kind: item.kind,
        targetThreadId: safeDiagnosticsIdentifier(item.targetThreadId),
        laneThreadId: safeDiagnosticsIdentifier(item.laneThreadId),
        createdAt: sanitizeIsoDateTime(item.createdAt),
        watchdogFaultKind: item.watchdog?.faultKind ?? null,
        laneAttentionReason: item.laneAttention?.reason ?? null,
      });
    }
    inbox = {
      unresolvedCount,
      resolvedCount: null,
      byKind,
      items: unresolved,
    };
  }

  let lanes: BotDiagnosticsSummary["lanes"] = null;
  if (input.routerOverview !== null) {
    const byLaneStatus: Record<string, number> = {};
    const items: Array<BotDiagnosticsLaneItem> = [];
    let activeLaneCount = 0;
    let failedLaneCount = 0;
    let failedTargetCount = 0;
    for (const lane of input.routerOverview.lanes) {
      const laneStatus = safeDiagnosticsStatus(lane.laneStatus);
      const targetStatus = safeDiagnosticsStatus(lane.targetStatus);
      incrementCount(byLaneStatus, laneStatus ?? "unknown");
      const active = laneStatus !== null && ACTIVE_SHELL_STATUSES.has(laneStatus);
      const laneFailed = laneStatus === "failed";
      const targetFailed = targetStatus === "failed";
      if (active) activeLaneCount += 1;
      if (laneFailed) failedLaneCount += 1;
      if (targetFailed) failedTargetCount += 1;
      if (items.length >= DIAGNOSTICS_MAX_LANE_ITEMS) continue;
      if (!lane.laneExists && !active && !laneFailed && !targetFailed) continue;
      if (!isSafeBotDiagnosticsIdentifier(lane.targetThreadId)) continue;
      items.push({
        targetThreadId: lane.targetThreadId,
        laneThreadId: safeDiagnosticsIdentifier(lane.laneThreadId),
        laneExists: lane.laneExists,
        laneStatus,
        targetStatus,
        bypassedEventCount: lane.bypassedEventCount,
        escalatedEventCount: lane.escalatedEventCount,
        lastEventAt: sanitizeIsoDateTime(lane.lastEventAt),
        fileUpdatedAt: null,
      });
    }
    lanes = {
      routerContextTokens: input.routerOverview.routerContextTokens,
      routerContextWindowTokens: input.routerOverview.routerContextWindowTokens,
      totalBypassedEventCount: input.routerOverview.totalBypassedEventCount,
      totalEscalatedEventCount: input.routerOverview.totalEscalatedEventCount,
      totalLaneCount: input.routerOverview.lanes.length,
      activeLaneCount,
      failedLaneCount,
      failedTargetCount,
      byLaneStatus,
      items,
    };
  }

  return {
    source: input.source,
    generatedAt,
    server,
    bot: {
      enabled: input.settings.botEnabled,
      configured: botThreadId !== null,
      botThreadId,
      globalSupervision: input.settings.botGlobalSupervision,
      autoRemediate: input.settings.botAutoRemediate,
      watchedThreadCount: input.settings.botWatchedThreadIds.length,
      excludedThreadCount: input.settings.botExcludedThreadIds.length,
      supervisedThreadCount: input.supervisedThreads.length,
      supervisedStatusCounts,
      pendingApprovalCount,
      pendingUserInputCount,
      watchedPullRequestCount,
      openDeliveryBlockerCount,
      deliveryBlockerReasonCounts,
      openTodoCount,
      memory: {
        exists: input.memoryExists,
        totalActive: memoryTotalActive,
        pinnedCount: memoryPinnedCount,
      },
    },
    watchdog,
    inbox,
    lanes,
  };
}

/** Read-only, redacted Bot diagnostics from the running server's in-memory state. */
export const readBotDiagnostics = Effect.fn("Bot.readDiagnostics")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const managedFolders = yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders);
  const watchdogService = yield* Effect.serviceOption(BotWatchdogService.BotWatchdogService);
  const laneService = yield* Effect.serviceOption(
    BotSupervisionLaneService.BotSupervisionLaneService,
  );
  const memoryService = yield* Effect.serviceOption(BotMemoryService.BotMemoryService);
  const workItems = yield* Effect.serviceOption(WorkItems.WorkItemService);

  const settings = yield* serverSettings.getSettings;
  const excludedSet = new Set<ThreadId>(settings.botExcludedThreadIds);
  const watchedSet = new Set<ThreadId>(settings.botWatchedThreadIds);

  const shellThreads =
    settings.botThreadId === null
      ? []
      : yield* collectShellThreads(threads, settings, excludedSet, watchedSet);

  const supervisedDiagnosticShells =
    settings.botThreadId === null
      ? []
      : filterSupervisedShells(shellThreads, settings, excludedSet, watchedSet).filter(
          (shell) => !isManagedExecutionThread(shell) && !isSettledThreadShell(shell),
        );
  const diagnosticLaneShellsByTarget =
    supervisedDiagnosticShells.length === 0
      ? new Map<ThreadId, OrchestrationV2ThreadShell>()
      : indexLaneShellsByTarget(supervisedDiagnosticShells, shellThreads);
  const supervisedThreads = supervisedDiagnosticShells.map((shell) =>
    toDiagnosticsSupervisedThread(shell, diagnosticLaneShellsByTarget.get(shell.id)),
  );

  const botShell =
    settings.botThreadId === null
      ? undefined
      : shellThreads.find((shell) => shell.id === settings.botThreadId);
  const scratchRoot = Option.isSome(managedFolders)
    ? yield* managedFolders.value.scratchRoot
    : Option.none<string>();
  const botWorkspaceDir = resolveBotWorkspaceDir({
    botShell,
    scratchRoot,
    baseDir: config.baseDir,
    path,
  });
  const memoryPath = path.join(botWorkspaceDir, "MEMORY.md");
  const memoryScopeCounts = Option.isSome(memoryService)
    ? yield* memoryService.value.getScopeCountsReadOnly().pipe(Effect.orElseSucceed(() => null))
    : null;
  const memoryExists =
    memoryScopeCounts !== null
      ? memoryScopeCounts.totalActive > 0
      : yield* fileSystem.exists(memoryPath).pipe(Effect.orElseSucceed(() => false));

  const workItemCounts = Option.isSome(workItems)
    ? yield* workItems.value.readBotDiagnosticsCounts().pipe(Effect.orElseSucceed(() => null))
    : null;

  const watchdogSnapshot = Option.isSome(watchdogService)
    ? yield* watchdogService.value.getSnapshot().pipe(Effect.orElseSucceed(() => null))
    : null;
  const routerOverviewSnapshot = Option.isSome(laneService)
    ? yield* laneService.value.getRouterOverviewReadOnly().pipe(Effect.orElseSucceed(() => null))
    : null;
  const generatedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));

  return sanitizeBotDiagnostics({
    source: "live-server",
    generatedAt,
    server: {
      running: true,
      pid: process.pid,
      version: sanitizeServerVersion(packageJson.version),
    },
    settings,
    supervisedThreads,
    deliveryBlockers: [],
    todos: [],
    workItemCounts,
    memorySummary: null,
    memoryScopeCounts,
    memoryExists,
    watchdog: watchdogSnapshot,
    routerOverview: routerOverviewSnapshot,
  });
});

/** Only structured fields are needed by diagnostics; the title/link never leave this function. */
function toDiagnosticsSupervisedThread(
  shell: OrchestrationV2ThreadShell,
  laneShell: OrchestrationV2ThreadShell | undefined,
): BotDiagnosticsSupervisedThreadInput {
  const hasPendingUserInput = shell.pendingRuntimeRequest?.kind === "user_input";
  const hasPendingApprovals =
    shell.pendingRuntimeRequest !== null &&
    shell.pendingRuntimeRequest.kind !== "user_input" &&
    shell.pendingRuntimeRequest.kind !== "auth_refresh" &&
    shell.pendingRuntimeRequest.kind !== "dynamic_tool_call";
  return {
    status: shell.status,
    hasPendingApprovals,
    hasPendingUserInput,
    watchedPullRequests: mergeWatchedPullRequestLinks(shell, laneShell),
  };
}
