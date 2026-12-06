import {
  CommandId,
  MessageId,
  type OrchestrationProjectShell,
  type OrchestrationV2ThreadShell,
  type PullRequestListEntry,
  type ServerSettings,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as PullRequestWatchService from "../pullRequest/PullRequestWatchService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";
import { buildFirstMateAgentsMd } from "./firstMateCharter.ts";

const FIRST_MATE_FOLDER = "first-mate";
const PR_SWEEP_INTERVAL: Duration.Input = "10 minutes";
const STALE_RUN_SWEEP_INTERVAL: Duration.Input = "5 minutes";
const STALE_RUN_THRESHOLD_MS = 20 * 60_000;
const PR_DISCOVERY_LIMIT = 20;

interface CharterFlags {
  readonly globalSupervision: boolean;
  readonly autoRemediate: boolean;
}

interface ActionableOrphanPullRequest {
  readonly project: OrchestrationProjectShell;
  readonly pr: PullRequestListEntry;
  readonly issues: ReadonlyArray<string>;
}

interface StaleThreadCandidate {
  readonly thread: OrchestrationV2ThreadShell;
  readonly staleKey: string;
  readonly elapsedMinutes: number;
}

export class FirstMateSweeper extends Context.Service<
  FirstMateSweeper,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/assistant/FirstMateSweeper") {}

function toEpochMillis(value: DateTime.Utc | string | null | undefined): number | null {
  if (value == null) return null;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return DateTime.toEpochMillis(value);
}

function isTopLevelActiveThread(
  shell: OrchestrationV2ThreadShell,
  firstMateThreadId: ThreadId,
): boolean {
  return (
    shell.id !== firstMateThreadId &&
    shell.deletedAt === null &&
    shell.archivedAt === null &&
    shell.lineage.relationshipToParent !== "subagent" &&
    shell.lineage.sideChat !== true
  );
}

function isSupervisedTopLevelThread(
  shell: OrchestrationV2ThreadShell,
  settings: Pick<
    ServerSettings,
    | "firstMateThreadId"
    | "firstMateGlobalSupervision"
    | "firstMateWatchedThreadIds"
    | "firstMateExcludedThreadIds"
  >,
): boolean {
  if (settings.firstMateThreadId === null) return false;
  if (!isTopLevelActiveThread(shell, settings.firstMateThreadId)) return false;
  if (settings.firstMateExcludedThreadIds.includes(shell.id)) return false;
  return (
    settings.firstMateGlobalSupervision || settings.firstMateWatchedThreadIds.includes(shell.id)
  );
}

function actionableIssuesForPullRequest(pr: PullRequestListEntry): ReadonlyArray<string> {
  const issues: Array<string> = [];
  if (pr.checksState === "failing") issues.push("CI checks failing");
  if (pr.mergeability === "conflicting") issues.push("merge conflicts");
  if (pr.reviewDecision === "changes-requested") issues.push("changes requested");
  return issues;
}

function formatOrphanPrWake(
  items: ReadonlyArray<ActionableOrphanPullRequest>,
  autoRemediate: boolean,
): string {
  const guidance = autoRemediate
    ? "Launch or reuse a worktree thread on the PR branch (`t3_thread_launch` / `t3_thread_send`) to inspect and remediate these issues, then report back to the user."
    : "Inspect the PR with `pull_request_read` and report the issues to the user for direction.";
  const lines = items.map(
    ({ project, pr, issues }) =>
      `- ${pr.repository}#${pr.number} "${pr.title}" (${pr.url}, projectId: ${project.id}, branch: \`${pr.headBranch}\`): ${issues.join(", ")}.`,
  );
  return [
    "First Mate PR auto-discovery found authored pull request(s) needing attention (now watched):",
    "",
    ...lines,
    "",
    guidance,
  ].join("\n");
}

function formatStaleRunWake(
  items: ReadonlyArray<StaleThreadCandidate>,
  environmentId: Parameters<typeof formatThreadLink>[0]["environmentId"],
): string {
  const lines = items.map(({ thread, elapsedMinutes }) => {
    const link = formatThreadLink({ environmentId, threadId: thread.id }, thread.title);
    return `- ${link} (${thread.id}): Running with no activity for ${elapsedMinutes} minutes. Inspect with \`t3_thread_read\` to see if it is stalled, then recover or alert the user.`;
  });
  return [
    "First Mate stale run watchdog detected potentially stalled thread(s):",
    "",
    ...lines,
  ].join("\n");
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const pullRequestWatches = yield* PullRequestWatchService.PullRequestWatchService;
  const engine = yield* Orchestrator.OrchestratorV2;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const random = yield* SecureRandom.SecureRandom;

  const firstMateWorkspaceRoot = path.resolve(config.baseDir, FIRST_MATE_FOLDER);
  const agentsPath = path.join(firstMateWorkspaceRoot, "AGENTS.md");

  const autoAttachedWatches = new Set<string>();
  const alertedStaleRuns = new Set<string>();
  let lastCharterFlags: CharterFlags | null = null;

  const dispatchMonitorWake = Effect.fn("FirstMateSweeper.dispatchMonitorWake")(function* (input: {
    readonly firstMateThreadId: ThreadId;
    readonly kind: "pr-discovery" | "stale-runs";
    readonly outcome: "updated" | "failed";
    readonly summary: string;
    readonly text: string;
  }) {
    const uuid = yield* random.uuidV4().pipe(Effect.orDie);
    yield* engine
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(
          `server:first-mate-${input.kind}:${input.firstMateThreadId}:${uuid}`,
        ),
        threadId: input.firstMateThreadId,
        messageId: MessageId.make(
          `message:first-mate-${input.kind}:${input.firstMateThreadId}:${uuid}`,
        ),
        text: input.text,
        notification: {
          source: { kind: "monitor" },
          outcome: input.outcome,
          summary: TrimmedNonEmptyString.make(input.summary),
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
            : Effect.logWarning("dispatching First Mate sweeper wake failed", {
                firstMateThreadId: input.firstMateThreadId,
                kind: input.kind,
                cause,
              }),
        ),
      );
  });

  // Untraced: runs on every settings update; skips immediately when charter flags are unchanged.
  const syncCharter = Effect.fnUntraced(function* (settings: ServerSettings) {
    const nextFlags: CharterFlags = {
      globalSupervision: settings.firstMateGlobalSupervision,
      autoRemediate: settings.firstMateAutoRemediate,
    };
    if (
      lastCharterFlags !== null &&
      lastCharterFlags.globalSupervision === nextFlags.globalSupervision &&
      lastCharterFlags.autoRemediate === nextFlags.autoRemediate
    ) {
      return;
    }
    const exists = yield* fileSystem.exists(agentsPath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return;
    yield* fileSystem.writeFileString(agentsPath, buildFirstMateAgentsMd(nextFlags)).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          lastCharterFlags = nextFlags;
        }),
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("First Mate live charter sync failed", { agentsPath, cause }),
      ),
    );
  });

  const sweepAuthoredPullRequests = Effect.fn("FirstMateSweeper.sweepAuthoredPullRequests")(
    function* () {
      const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (
        settings === null ||
        !settings.firstMateEnabled ||
        !settings.firstMateGlobalSupervision ||
        settings.firstMateThreadId === null
      ) {
        return;
      }
      if (!(yield* backgroundPolicy.shouldRunHostWork)) return;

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

      const projectShells = yield* projects.listShells().pipe(Effect.orElseSucceed(() => []));
      const candidateProjects = projectShells.filter(
        (project) =>
          project.repositoryIdentity != null &&
          path.resolve(project.workspaceRoot) !== firstMateWorkspaceRoot,
      );
      if (candidateProjects.length === 0) return;

      const snapshot = yield* projections
        .getShellSnapshot({ location: "active" })
        .pipe(Effect.orElseSucceed(() => null));
      const activeThreads =
        snapshot === null
          ? []
          : snapshot.threads.filter(
              (thread) => thread.deletedAt === null && thread.archivedAt === null,
            );

      const actionableOrphanPrs: Array<ActionableOrphanPullRequest> = [];

      yield* pullRequests.withSharedProjectReads(
        Effect.forEach(
          candidateProjects,
          (project) =>
            Effect.gen(function* () {
              const listed = yield* pullRequests
                .list(
                  {
                    projectId: project.id,
                    state: "open",
                    involvement: "authored",
                    limit: PR_DISCOVERY_LIMIT,
                  },
                  project.workspaceRoot,
                )
                .pipe(Effect.orElseSucceed(() => null));
              if (listed === null) return;

              for (const pr of listed.entries) {
                if (pr.state !== "open" || pr.isDraft === true) continue;
                const repoLower = pr.repository.toLowerCase();
                const prKey = `${project.id}:${repoLower}#${pr.number}`;

                const alreadyWatched = activeThreads.some((thread) =>
                  threadPullRequestsOf(thread).some(
                    (link) =>
                      link.watch != null &&
                      link.repository.toLowerCase() === repoLower &&
                      link.number === pr.number,
                  ),
                );
                if (alreadyWatched) {
                  continue;
                }

                const matchingBranchThread = activeThreads
                  .filter(
                    (thread) =>
                      thread.projectId === project.id &&
                      thread.branch === pr.headBranch &&
                      isSupervisedTopLevelThread(thread, settings),
                  )
                  .toSorted(
                    (left, right) =>
                      (toEpochMillis(right.updatedAt) ?? 0) - (toEpochMillis(left.updatedAt) ?? 0),
                  )[0];

                if (matchingBranchThread !== undefined) {
                  const attachKey = `${matchingBranchThread.id}:${prKey}`;
                  if (autoAttachedWatches.has(attachKey)) continue;
                  yield* pullRequestWatches
                    .setWatching({
                      threadId: matchingBranchThread.id,
                      projectId: project.id,
                      target: { url: pr.url },
                      watching: true,
                    })
                    .pipe(
                      Effect.tap(() =>
                        Effect.sync(() => {
                          autoAttachedWatches.add(attachKey);
                        }),
                      ),
                      Effect.ignore,
                    );
                  continue;
                }

                const orphanAttachKey = `${firstMateThreadId}:${prKey}`;
                if (autoAttachedWatches.has(orphanAttachKey)) continue;
                const attached = yield* pullRequestWatches
                  .setWatching({
                    threadId: firstMateThreadId,
                    projectId: project.id,
                    target: { url: pr.url },
                    watching: true,
                  })
                  .pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        autoAttachedWatches.add(orphanAttachKey);
                      }),
                    ),
                    Effect.as(true),
                    Effect.orElseSucceed(() => false),
                  );
                if (!attached) continue;

                const issues = actionableIssuesForPullRequest(pr);
                if (issues.length > 0) {
                  actionableOrphanPrs.push({ project, pr, issues });
                }
              }
            }),
          { discard: true },
        ),
      );

      if (actionableOrphanPrs.length > 0) {
        const summary =
          actionableOrphanPrs.length === 1
            ? `Discovered PR ${actionableOrphanPrs[0]!.pr.repository}#${actionableOrphanPrs[0]!.pr.number} needing attention`
            : `Discovered ${actionableOrphanPrs.length} authored PRs needing attention`;
        yield* dispatchMonitorWake({
          firstMateThreadId,
          kind: "pr-discovery",
          outcome: "failed",
          summary,
          text: formatOrphanPrWake(actionableOrphanPrs, settings.firstMateAutoRemediate),
        });
      }
    },
  );

  const sweepStaleRuns = Effect.fn("FirstMateSweeper.sweepStaleRuns")(function* () {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null || !settings.firstMateEnabled || settings.firstMateThreadId === null) {
      return;
    }
    if (!(yield* backgroundPolicy.shouldRunHostWork)) return;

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

    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const snapshot = yield* projections
      .getShellSnapshot({ location: "active" })
      .pipe(Effect.orElseSucceed(() => null));
    if (snapshot === null) return;

    const activeRunningKeys = new Set<string>();
    const newlyStale: Array<StaleThreadCandidate> = [];

    for (const shell of snapshot.threads) {
      if (!isSupervisedTopLevelThread(shell, settings)) continue;
      const isRunning = shell.status === "running" || shell.activityRunStatus === "running";
      if (!isRunning) continue;

      const activeRunKey = shell.activeRunId ?? shell.latestRunId ?? "active";
      const staleKey = `${shell.id}:${activeRunKey}`;
      activeRunningKeys.add(staleKey);

      if (shell.pendingRuntimeRequest !== null) continue;
      if (shell.blockedOnThreadWait === true) continue;
      if ((shell.pendingBackgroundTasks?.length ?? 0) > 0) continue;

      const lastActivityAt =
        toEpochMillis(shell.updatedAt) ?? toEpochMillis(shell.activityRunStartedAt);
      if (lastActivityAt === null) continue;
      const elapsedMs = now - lastActivityAt;
      if (elapsedMs < STALE_RUN_THRESHOLD_MS) continue;
      if (alertedStaleRuns.has(staleKey)) continue;

      newlyStale.push({
        thread: shell,
        staleKey,
        elapsedMinutes: Math.floor(elapsedMs / 60_000),
      });
    }

    for (const key of alertedStaleRuns) {
      if (!activeRunningKeys.has(key)) {
        alertedStaleRuns.delete(key);
      }
    }

    if (newlyStale.length === 0) return;
    for (const item of newlyStale) {
      alertedStaleRuns.add(item.staleKey);
    }

    const environmentId = yield* environment.getEnvironmentId;
    const summary =
      newlyStale.length === 1
        ? `Supervised thread "${newlyStale[0]!.thread.title}" may be stalled`
        : `${newlyStale.length} supervised threads may be stalled`;
    yield* dispatchMonitorWake({
      firstMateThreadId,
      kind: "stale-runs",
      outcome: "updated",
      summary,
      text: formatStaleRunWake(newlyStale, environmentId),
    });
  });

  const runPeriodicLoop = (
    name: string,
    interval: Duration.Input,
    tick: () => Effect.Effect<void>,
  ) =>
    Effect.forever(
      Effect.sleep(interval).pipe(
        Effect.andThen(tick()),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning(`${name} tick failed`, { cause }),
        ),
      ),
    );

  const start: FirstMateSweeper["Service"]["start"] = Effect.fn("FirstMateSweeper.start")(
    function* () {
      const initial = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (initial !== null) {
        lastCharterFlags = {
          globalSupervision: initial.firstMateGlobalSupervision,
          autoRemediate: initial.firstMateAutoRemediate,
        };
      }

      yield* forkParked(
        Stream.runForEach(serverSettings.streamChanges, (settings) => syncCharter(settings)).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("First Mate live charter sync stream failed", { cause }),
          ),
        ),
      );
      yield* forkParked(
        runPeriodicLoop(
          "First Mate authored PR auto-discovery",
          PR_SWEEP_INTERVAL,
          sweepAuthoredPullRequests,
        ),
      );
      yield* forkParked(
        runPeriodicLoop("First Mate stale run watchdog", STALE_RUN_SWEEP_INTERVAL, sweepStaleRuns),
      );
    },
  );

  return FirstMateSweeper.of({ start });
});

export const layer = Layer.effect(FirstMateSweeper, make);
