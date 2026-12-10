import {
  type BotRouterOverviewSnapshot,
  type BotWatchdogSnapshot,
  IsoDateTime,
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ThreadId,
  effectiveBotName,
  isBotLaneThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";
import * as BotSupervisionLaneService from "./BotSupervisionLaneService.ts";
import * as BotWatchdogService from "./BotWatchdogService.ts";
import { BOT_FOLDER } from "./botCharter.ts";

const MAX_SUPERVISED_THREADS = 50;
const MEMORY_MAX_CHARS = 8_192;

const ACTIVE_SHELL_STATUSES: ReadonlySet<OrchestrationV2ShellThreadStatus> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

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
  readonly watchdog: BotWatchdogSnapshot | null;
  /** Supervision-lane and router inbox snapshot, when the lane service is available. */
  readonly routerOverview: BotRouterOverviewSnapshot | null;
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

function toSummary(
  shell: OrchestrationV2ThreadShell,
  scope: Pick<McpInvocationContext.McpInvocationScope, "environmentId" | "client">,
) {
  const hasPendingUserInput = shell.pendingRuntimeRequest?.kind === "user_input";
  const hasPendingApprovals =
    shell.pendingRuntimeRequest !== null &&
    shell.pendingRuntimeRequest.kind !== "user_input" &&
    shell.pendingRuntimeRequest.kind !== "auth_refresh";
  const watchedPullRequests = threadPullRequestsOf(shell)
    .filter((link) => link.watch != null)
    .map((link) => ({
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

  const settings = yield* serverSettings.getSettings;
  const snapshot = yield* threads.getShellSnapshot({ location: "active" });

  const excludedSet = new Set<ThreadId>(settings.botExcludedThreadIds);
  const watchedSet = new Set<ThreadId>(settings.botWatchedThreadIds);

  const supervisedThreads = snapshot.threads
    .filter(
      (shell) =>
        shell.deletedAt === null &&
        shell.archivedAt === null &&
        shell.lineage.relationshipToParent !== "subagent" &&
        shell.lineage.sideChat !== true &&
        shell.id !== settings.botThreadId &&
        !isBotLaneThreadId(shell.id) &&
        !excludedSet.has(shell.id) &&
        (settings.botGlobalSupervision || watchedSet.has(shell.id)),
    )
    .map((shell) => toSummary(shell, scope))
    .toSorted((left, right) => left.tier - right.tier || right.updatedAtMs - left.updatedAtMs)
    .slice(0, MAX_SUPERVISED_THREADS)
    .map((entry) => entry.summary);

  const botShell =
    settings.botThreadId === null
      ? undefined
      : snapshot.threads.find((shell) => shell.id === settings.botThreadId);
  let botWorkspaceDir = botShell?.worktreePath ?? null;
  if (botWorkspaceDir === null) {
    const scratchRoot = Option.isSome(managedFolders)
      ? yield* managedFolders.value.scratchRoot
      : Option.none<string>();
    botWorkspaceDir = Option.isSome(scratchRoot)
      ? path.join(scratchRoot.value, BOT_FOLDER)
      : path.resolve(config.baseDir, BOT_FOLDER);
  }
  const memoryPath = path.join(botWorkspaceDir, "MEMORY.md");
  const exists = yield* fileSystem.exists(memoryPath).pipe(Effect.orElseSucceed(() => false));
  let content: string | null = null;
  if (exists) {
    const raw = yield* fileSystem.readFileString(memoryPath).pipe(Effect.orElseSucceed(() => null));
    if (raw !== null) {
      const chars = Array.from(raw);
      content = chars.length > MEMORY_MAX_CHARS ? chars.slice(0, MEMORY_MAX_CHARS).join("") : raw;
    }
  }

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
    watchdog: Option.isSome(watchdogService)
      ? yield* watchdogService.value.getSnapshot().pipe(Effect.orElseSucceed(() => null))
      : null,
    routerOverview: Option.isSome(laneService)
      ? yield* laneService.value.getRouterOverview().pipe(Effect.orElseSucceed(() => null))
      : null,
  } satisfies BotStatusSnapshot;
});
