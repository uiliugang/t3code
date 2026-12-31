import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";
import { residualNestedRepositories } from "../workspace/residualDirectories.ts";
import {
  CommandId,
  MessageId,
  type ProjectId,
  type VerificationAttempt,
  VerificationError,
  type VerificationReasonCode,
  type VerificationSpec,
  type WorkItem,
  type RunId,
} from "@t3tools/contracts";
import { subagentHoldsCompletion } from "@t3tools/provider-core/server/subagentProjection";
import { canonicalRepositoryCloneKey } from "@t3tools/shared/git";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Checkpoints from "../orchestration-v2/CheckpointService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { VerificationDispatchRun } from "../orchestration-v2/managedExecutionThread.ts";
import * as ManagedFolders from "../project/ManagedProjectFolders.ts";
import * as RepositoryIdentity from "../project/RepositoryIdentityResolver.ts";
import * as ProjectFile from "../project/T3ProjectFileLoader.ts";
import * as Setup from "../project/WorktreeSetupTracker.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceResolver from "../workspace/WorkspaceRepositoryResolver.ts";
import { isVerificationError } from "./VerificationCommandApprovals.ts";
import type { StoredRun } from "./VerificationStore.ts";
import { formatReworkFeedback } from "./decide.ts";
import { computeRepoKeyHash } from "./hash.ts";
import { hasVerificationGitlink, verificationGit } from "./git.ts";
import { evaluateVerificationScope } from "./scopeGuard.ts";

const unsupported = new VerificationError({
  code: "unsupported",
  message:
    "Verification requires one initialized Git repository matching the approved spec, without nested repositories or custom layout.",
});
const REASON_MESSAGES: Partial<Record<VerificationReasonCode, string>> = {
  environment_blocked: "Verification environment could not be prepared.",
  executor_interfered: "Verification execution thread changed unexpectedly.",
  checkpoint_unavailable: "Verification checkpoint could not be captured.",
  candidate_incomplete: "Verification candidate snapshot was incomplete.",
  infrastructure_error: "Verification executor encountered an infrastructure error.",
  check_timed_out: "Verification attempt timed out.",
};
function safeFailureMessage(reasonCode: VerificationReasonCode, cause?: unknown): string {
  if (isVerificationError(cause) && cause.message.trim()) {
    return cause.message.trim().slice(0, 500);
  }
  if (cause && typeof cause === "object") {
    const record = cause as { _tag?: unknown; detail?: unknown };
    if (
      record._tag === "ThreadLaunchError" &&
      typeof record.detail === "string" &&
      record.detail.trim()
    ) {
      return record.detail.trim().slice(0, 500);
    }
  }
  return REASON_MESSAGES[reasonCode] ?? "Verification executor could not complete this attempt.";
}

const failure = (reasonCode: VerificationReasonCode, cause?: unknown) =>
  new VerificationError({
    code: "execution",
    reasonCode,
    message: safeFailureMessage(reasonCode, cause),
    cause,
  });
const blocked = (cause: unknown) =>
  isVerificationError(cause) ? cause : failure("environment_blocked", cause);
const messageFor = (run: StoredRun, sequence: number) =>
  sequence === 1 ? run.initialMessageId : MessageId.make("verification:" + run.id + ":" + sequence);
const ACTIVE_THREAD_RUN_STATUSES = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);
const RETRYABLE_THREAD_RUN_STATUSES = new Set([
  "interrupted",
  "cancelled",
  "failed",
  "rolled_back",
]);

export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const path = yield* Path.Path;
  const configRoot = (yield* ServerConfig.ServerConfig).baseDir;
  const files = yield* ProjectFile.T3ProjectFileLoader;
  const resolver = yield* RepositoryIdentity.RepositoryIdentityResolver;
  const workspace = yield* WorkspaceResolver.WorkspaceRepositoryResolver;
  const launch = yield* ThreadLaunch.ThreadLaunchService;
  const setup = yield* Setup.WorktreeSetupTracker;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
  const checkpoints = yield* Checkpoints.CheckpointServiceV2;
  const vcs = yield* VcsProcess.VcsProcess;
  const withGit = Effect.provideService(VcsProcess.VcsProcess, vcs);

  const unavailable = (message: string) => new VerificationError({ code: "unsupported", message });
  const inspectProject = Effect.fn("VerificationExecutor.inspectProject")(
    function* (projectId: ProjectId) {
      const project = Option.getOrNull(yield* projects.get(projectId));
      if (!project || project.deletedAt !== null) return yield* unavailable("Project not found.");
      const cwd = yield* fs.realPath(project.workspaceRoot);
      if (yield* ManagedFolders.isScratchWorkspaceRoot(cwd, configRoot, path, fs))
        return yield* unavailable("Scratch projects cannot run verification.");
      const config = Option.getOrNull(yield* files.load(cwd));
      if (config?.worktreeLayout)
        return yield* unavailable("Custom worktree layouts are not supported.");
      const identity = yield* workspace.inspectIfRepository(cwd);
      if (!identity || identity.checkoutRoot !== cwd)
        return yield* unavailable("Open the root of a Git repository to run verification.");
      for (const folder of [
        ...project.trackedFolders.map((f) => f.path),
        ...(project.workspaceConfig?.roots.map((r) => r.sourcePath) ?? []),
      ]) {
        const other = yield* workspace.inspectIfRepository(folder);
        if (other && other.checkoutRoot !== cwd)
          return yield* unavailable("Verification requires a single repository.");
      }
      const resolved = yield* resolver.resolve(cwd, { refresh: true });
      const remote = resolved?.origin?.remoteUrl;
      const key = remote && !resolved?.hasLocalOrigin ? canonicalRepositoryCloneKey(remote) : null;
      const repository = {
        repoKey: ".",
        repoIdentity: { kind: key ? "remote" : "local", canonicalId: key ?? identity.commonDir },
      } as const;
      const head = (yield* verificationGit(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]).pipe(
        Effect.mapError(() =>
          unavailable("Create an initial Git commit before running verification."),
        ),
      )).trim();
      const hasGitlink = yield* hasVerificationGitlink(cwd, ["ls-files", "--stage", "-z"]);
      const nested = yield* residualNestedRepositories(cwd).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      if (!head) return yield* unsupported;
      if (hasGitlink || nested.length > 0)
        return yield* unavailable("Nested repositories and submodules are not supported.");
      return { head, identity, repository };
    },
    withGit,
    Effect.mapError((error) => (isVerificationError(error) ? error : unsupported)),
  );

  const admit = Effect.fn("VerificationExecutor.admit")(function* (
    projectId: ProjectId,
    spec: VerificationSpec,
  ) {
    const target = spec.repositories[0];
    if (
      !target ||
      spec.repositories.length !== 1 ||
      spec.checks.some((c) => !/^[-\w.]+$/.test(c.id))
    )
      return yield* unsupported;
    const result = yield* inspectProject(projectId);
    const { repoIdentity } = result.repository;
    if (
      target.repoIdentity.kind !== repoIdentity.kind ||
      target.repoIdentity.canonicalId !== repoIdentity.canonicalId
    )
      return yield* unsupported;
    return result;
  });

  // A crash between publishing the ref and committing the manifest leaves an unrecorded ref.
  const clearUnrecordedRef = Effect.fn("VerificationExecutor.clearUnrecordedRef")(function* (
    run: StoredRun,
    cwd: string,
    sequence: number,
  ) {
    const hash = computeRepoKeyHash(run.frozenSpec.repositories[0]!.repoKey);
    yield* checkpoints.deleteVerificationRefs({
      cwd,
      refs: [`refs/t3/verification/${run.id}/${hash}/attempt-${sequence}`],
    });
  });
  const prepareWorkspace = Effect.fn("VerificationExecutor.prepareWorkspace")(
    function* (run: StoredRun, item: WorkItem) {
      const { threadId, launchCommandId, participant } = run;
      if (!threadId || !launchCommandId || !participant)
        return yield* failure("environment_blocked");
      const { identity: source } = yield* admit(item.projectId, run.frozenSpec);
      const baseRef =
        participant.workspaceStrategy.type === "worktree" &&
        participant.workspaceStrategy.baseRef.trim().length > 0
          ? participant.workspaceStrategy.baseRef.trim()
          : "HEAD";
      // Launch empty so even async setup is complete before the agent can edit the baseline.
      const launched = yield* launch.launch({
        commandId: launchCommandId,
        threadId,
        projectId: item.projectId,
        title: item.title,
        modelSelection: participant.modelSelection,
        runtimeMode: participant.runtimeMode,
        interactionMode: participant.interactionMode,
        createdBy: "user",
        creationSource: "server",
        workspaceStrategy: { type: "worktree", baseRef },
        verificationRun: { workItemId: item.id, runId: run.id },
      });
      if (
        launched.threadId !== threadId ||
        launched.projection.thread.verificationRun?.runId !== run.id
      )
        return yield* failure("executor_interfered");
      if (
        launched.resumed &&
        launched.projection.thread.worktreePath &&
        !(yield* setup.get(threadId))
      )
        return yield* failure("environment_blocked");
      const snapshot = yield* setup.stream({ threadId }).pipe(
        Stream.filter((s) => s !== null && s.phase !== "running"),
        Stream.runHead,
        Effect.map(Option.getOrNull),
      );
      if (snapshot?.phase !== "done" || snapshot.stages.some((s) => s.status === "failed"))
        return yield* failure("environment_blocked");
      const thread = yield* threads.getThreadShell(threadId);
      if (!thread?.worktreePath) return yield* failure("environment_blocked");
      const identity = yield* workspace.inspect(thread.worktreePath);
      if (identity.commonDir !== source.commonDir || identity.checkoutRoot === source.checkoutRoot)
        return yield* failure("executor_interfered");
      const hostBindings = [
        { ...run.frozenSpec.repositories[0]!, cwd: identity.checkoutRoot, identity },
      ];
      return { hostBindings };
    },
    withGit,
    Effect.mapError(blocked),
  );

  const captureBaseline = Effect.fn("VerificationExecutor.captureBaseline")(
    function* (run: StoredRun) {
      const hostBindings = run.hostBindings;
      const binding = hostBindings?.[0];
      if (!hostBindings || !binding) return yield* failure("environment_blocked");
      yield* clearUnrecordedRef(run, binding.identity.commonDir, 0);
      const baselineManifest = yield* checkpoints.captureVerificationManifest({
        repositories: hostBindings,
        runId: run.id,
        sequence: 0,
      });
      return {
        baselineManifest,
        baselineBundleSha: baselineManifest.baselineBundleSha,
      };
    },
    withGit,
    Effect.mapError(blocked),
  );

  const dispatch = Effect.fn("VerificationExecutor.dispatch")(
    function* (run: StoredRun, item: WorkItem, prev: VerificationAttempt | undefined) {
      const { threadId, projectId, baselineManifest, hostBindings } = run;
      const binding = hostBindings?.[0];
      const sequence = run.attemptCount + 1;
      const baseMessageId = messageFor(run, sequence);
      if (
        !threadId ||
        !baseMessageId ||
        !run.participant ||
        !baselineManifest ||
        !binding ||
        (sequence > 1 && !prev)
      )
        return yield* failure("executor_interfered");
      const projection = yield* threads.getThreadProjection(threadId);
      if (!projection.thread.worktreePath) return yield* failure("executor_interfered");
      const actualWorktree = yield* fs
        .realPath(projection.thread.worktreePath)
        .pipe(Effect.mapError(() => failure("executor_interfered")));
      if (actualWorktree !== binding.cwd) return yield* failure("executor_interfered");
      yield* workspace
        .verify(binding.identity)
        .pipe(Effect.mapError(() => failure("executor_interfered")));
      const ownedPrefix = `verification:${run.id}:`;
      const ownedRunIds = new Set(
        projection.runs
          .filter(
            (r) =>
              r.userMessageId === run.initialMessageId || r.userMessageId.startsWith(ownedPrefix),
          )
          .map((r) => r.id),
      );
      const isOwnedRuntimeReply = (m: (typeof projection.messages)[number]) =>
        (m.id.startsWith("async-answer:") || m.id.startsWith("approval-feedback:")) &&
        m.runId !== null &&
        ownedRunIds.has(m.runId);
      const isAttemptMessage = (id: string) =>
        id === baseMessageId || id.startsWith(baseMessageId + ":r");
      if (
        projection.thread.verificationRun?.runId !== run.id ||
        projection.thread.projectId !== projectId ||
        projection.messages.some(
          (m) =>
            m.role === "user" &&
            !m.notification &&
            !m.delegatedCompletion &&
            m.id !== run.initialMessageId &&
            !m.id.startsWith(ownedPrefix) &&
            !isOwnedRuntimeReply(m),
        ) ||
        projection.runs.some(
          (r) => !isAttemptMessage(r.userMessageId) && ACTIVE_THREAD_RUN_STATUSES.has(r.status),
        )
      )
        return yield* failure("executor_interfered");
      const attemptRuns = projection.runs.filter((r) => isAttemptMessage(r.userMessageId));
      const latestRun = attemptRuns.at(-1);
      const hasFailedCheckpoint =
        latestRun?.status === "completed" &&
        projection.checkpoints.some(
          (c) =>
            c.runId === latestRun.id &&
            (c.id === latestRun.checkpointId || c.nodeId === latestRun.rootNodeId) &&
            (c.status !== "ready" || c.conversationOnly),
        );
      if (latestRun && !RETRYABLE_THREAD_RUN_STATUSES.has(latestRun.status) && !hasFailedCheckpoint)
        return latestRun.id;
      const messageId = latestRun
        ? MessageId.make(`${baseMessageId}:r${attemptRuns.length}`)
        : baseMessageId;
      const baseText = prev
        ? formatReworkFeedback(prev)
        : [
            item.title,
            item.description,
            ...item.constraints,
            ...item.acceptanceCriteria,
            item.reviewFeedback,
            run.participant.assignment,
          ]
            .filter(Boolean)
            .join("\n");
      const text = latestRun
        ? `Continue the interrupted verification attempt.\n\n${baseText}`
        : baseText;
      const sent = yield* threads
        .sendToThread({
          projectId,
          threadId,
          messageId,
          commandId: CommandId.make(messageId + ":dispatch"),
          text,
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "server",
        })
        .pipe(Effect.provideService(VerificationDispatchRun, run.id));
      if (sent.run.userMessageId !== messageId) return yield* failure("executor_interfered");
      return sent.run.id;
    },
    withGit,
    Effect.mapError(blocked),
  );

  const cleanupUnusedThread = Effect.fn("VerificationExecutor.cleanupUnusedThread")(function* (
    run: StoredRun,
  ) {
    if (!run.threadId || run.mode !== "agent_loop" || run.baselineManifest) return;
    yield* setup.cancel(run.threadId).pipe(Effect.ignore);
    yield* setup
      .awaitWorkspaceRelease(run.threadId)
      .pipe(Effect.timeoutOption("5 seconds"), Effect.ignore);
    if (Option.isSome(orchestrator)) {
      yield* orchestrator.value
        .dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`verification:${run.id}:cleanup:${run.threadId}`),
          threadId: run.threadId,
          onlyIfUnused: true,
        })
        .pipe(Effect.provideService(VerificationDispatchRun, run.id), Effect.ignore);
    }
  });

  const hasActiveProjectionWork = (projection: {
    readonly runs: ReadonlyArray<{ readonly status: string }>;
    readonly subagents?: ReadonlyArray<Parameters<typeof subagentHoldsCompletion>[0]> | undefined;
    readonly providerThreads?:
      | ReadonlyArray<{
          readonly pendingBackgroundTasks?:
            | Parameters<typeof backgroundWorkHoldsCompletion>[0]
            | undefined;
        }>
      | undefined;
  }) =>
    projection.runs.some((r) => ACTIVE_THREAD_RUN_STATUSES.has(r.status)) ||
    (projection.subagents ?? []).some(subagentHoldsCompletion) ||
    (projection.providerThreads ?? []).some((thread) =>
      backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []),
    );

  const interrupt = Effect.fn("VerificationExecutor.interrupt")(function* (run: StoredRun) {
    const { threadId, projectId } = run;
    if (!threadId || run.mode !== "agent_loop") return;
    if (!run.baselineManifest) {
      yield* setup.cancel(threadId);
      yield* setup.awaitWorkspaceRelease(threadId).pipe(Effect.timeoutOption("5 seconds"));
      const currentSetup = yield* setup.get(threadId);
      if (currentSetup?.phase === "running") {
        const ended = yield* setup.stream({ threadId }).pipe(
          Stream.filter((s) => s === null || s.phase !== "running"),
          Stream.runHead,
          Effect.timeoutOption("2 seconds"),
        );
        if (Option.isNone(ended) && (yield* setup.get(threadId))?.phase === "running") {
          return yield* new VerificationError({
            code: "execution",
            reasonCode: "infrastructure_error",
            message: "Verification setup is still stopping.",
          });
        }
      }
    }
    const shell = yield* threads.getThreadShell(threadId);
    if (shell?.verificationRun?.runId !== run.id) return;
    const projection = yield* threads.getThreadProjection(threadId);
    const activeRun =
      (run.executorRunId
        ? projection.runs.find(
            (r) => r.id === run.executorRunId && ACTIVE_THREAD_RUN_STATUSES.has(r.status),
          )
        : undefined) ?? projection.runs.findLast((r) => ACTIVE_THREAD_RUN_STATUSES.has(r.status));
    const hasDelegated =
      (projection.subagents ?? []).some(subagentHoldsCompletion) ||
      (projection.providerThreads ?? []).some((thread) =>
        backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []),
      );
    const baseMessageId = messageFor(run, run.attemptCount + 1);
    const targetRunId =
      activeRun?.id ??
      run.executorRunId ??
      (baseMessageId
        ? projection.runs.findLast(
            (r) =>
              r.userMessageId === baseMessageId || r.userMessageId.startsWith(baseMessageId + ":r"),
          )?.id
        : undefined);
    if (!targetRunId && !hasDelegated) return;
    const commandId = CommandId.make("verification:stop:" + (targetRunId ?? run.id));
    const outcome = targetRunId
      ? yield* threads
          .interruptThread({
            projectId,
            threadId,
            runId: targetRunId,
            followRestart: true,
            commandId,
          })
          .pipe(Effect.provideService(VerificationDispatchRun, run.id))
      : ({ type: "no_active_run" } as const);
    yield* threads.stopDelegatedTasks({ threadId, commandId });
    if (outcome.type !== "interrupt_requested" && !hasDelegated) return;
    const waited = targetRunId
      ? yield* threads
          .waitForThread({
            threadId,
            projectId,
            runId: targetRunId,
            untilDelegatedWorkSettled: true,
            timeoutMs: 5_000,
          })
          .pipe(
            Effect.catchTags({
              ThreadManagementRunNotFoundError: () =>
                Effect.succeed({ threadId, run: null, timedOut: false }),
            }),
          )
      : { threadId, run: null, timedOut: true };
    if (waited.timedOut) {
      yield* threads
        .forceStopThread({ threadId, ...(targetRunId ? { runId: targetRunId } : {}) })
        .pipe(Effect.ignoreCause);
      yield* threads
        .stopDelegatedTasks({
          threadId,
          commandId: CommandId.make("verification:force-stop:" + (targetRunId ?? run.id)),
        })
        .pipe(Effect.ignoreCause);
      if (targetRunId) {
        yield* threads
          .waitForThread({
            threadId,
            projectId,
            runId: targetRunId,
            untilDelegatedWorkSettled: true,
            timeoutMs: 2_000,
          })
          .pipe(Effect.ignoreCause);
      }
    }
    const after = yield* threads.getThreadProjection(threadId);
    if (hasActiveProjectionWork(after)) {
      return yield* new VerificationError({
        code: "execution",
        reasonCode: "infrastructure_error",
        message: "Verification executor is still stopping.",
      });
    }
  }, Effect.mapError(blocked));
  const wait = Effect.fn("VerificationExecutor.wait")(function* (run: StoredRun, deadline: number) {
    const { threadId, executorRunId: runId, projectId } = run;
    if (!threadId || !runId) return yield* failure("executor_interfered");
    const timeoutMs = deadline - (yield* Clock.currentTimeMillis);
    const result =
      timeoutMs > 0
        ? yield* threads
            .waitForThread({
              threadId,
              projectId,
              runId,
              untilDelegatedWorkSettled: true,
              timeoutMs,
            })
            .pipe(
              Effect.catchTags({
                ThreadManagementRunNotFoundError: () => Effect.fail(failure("executor_interfered")),
              }),
            )
        : null;
    if (!result || result.timedOut) return "timed_out" as const;
    const settled = result.resultRun ?? result.run;
    if (settled?.status === "completed") return settled.id;
    if (
      settled?.status === "interrupted" ||
      settled?.status === "cancelled" ||
      settled?.status === "rolled_back"
    )
      return yield* failure("executor_interfered");
    return yield* failure("infrastructure_error");
  }, Effect.mapError(blocked));

  const waitCheckpoint = Effect.fn("VerificationExecutor.waitCheckpoint")(
    function* (threadId: NonNullable<StoredRun["threadId"]>, runId: RunId) {
      const afterSequence = yield* threads.getThreadEventSequence(threadId);
      const projection = yield* threads.getThreadProjection(threadId);
      const run = projection.runs.find((r) => r.id === runId);
      if (!run || run.status !== "completed") return yield* failure("checkpoint_unavailable");
      const checkpoint =
        projection.checkpoints.find((c) => c.id === run.checkpointId && c.runId === runId) ??
        (yield* threads
          .streamStoredEventsFrom({ threadId, afterSequence, eventType: "checkpoint.captured" })
          .pipe(
            Stream.filter(
              (e) =>
                e.event.type === "checkpoint.captured" &&
                e.event.payload.runId === runId &&
                e.event.payload.nodeId === run.rootNodeId,
            ),
            Stream.map((e) => (e.event.type === "checkpoint.captured" ? e.event.payload : null)),
            Stream.runHead,
            Effect.map(Option.getOrNull),
          ));
      if (checkpoint?.status !== "ready" || checkpoint.conversationOnly)
        return yield* failure("checkpoint_unavailable");
    },
    Effect.mapError((cause) => failure("checkpoint_unavailable", cause)),
  );

  const assertThreadIdle = Effect.fn("VerificationExecutor.assertThreadIdle")(function* (
    threadId: NonNullable<StoredRun["threadId"]>,
  ) {
    const projection = yield* threads.getThreadProjection(threadId).pipe(Effect.mapError(blocked));
    if (hasActiveProjectionWork(projection)) {
      return yield* new VerificationError({
        code: "conflict",
        message: "Execution session is currently active. Wait for it to finish before reverifying.",
      });
    }
  });

  const capture = Effect.fn("VerificationExecutor.capture")(function* (
    run: StoredRun,
    attempt: VerificationAttempt,
  ) {
    const { hostBindings, baselineManifest, threadId, executorRunId } = run;
    if (!hostBindings?.[0] || !baselineManifest) return yield* failure("candidate_incomplete");
    if (run.mode === "agent_loop") {
      if (!threadId || !executorRunId) return yield* failure("checkpoint_unavailable");
      yield* waitCheckpoint(threadId, executorRunId);
    } else {
      if (!threadId) return yield* failure("executor_interfered");
      const projection = yield* threads
        .getThreadProjection(threadId)
        .pipe(Effect.mapError(() => failure("executor_interfered")));
      if (hasActiveProjectionWork(projection)) return yield* failure("executor_interfered");
    }
    const commonDir = hostBindings[0].identity.commonDir;
    if (!attempt.manifest) yield* clearUnrecordedRef(run, commonDir, attempt.sequence);
    const publishedNow = !attempt.manifest;
    const manifest =
      attempt.manifest ??
      (yield* checkpoints.captureVerificationManifest({
        repositories: hostBindings,
        runId: run.id,
        sequence: attempt.sequence,
        baseline: baselineManifest,
      }));
    const snapshot = manifest.repoSnapshots[0]!;
    const diff = yield* checkpoints
      .diffTreesRaw({
        cwd: hostBindings[0].cwd,
        fromTreeSha: snapshot.baselineTreeSha,
        toTreeSha: snapshot.candidateTreeSha,
      })
      .pipe(
        Effect.onError(() =>
          publishedNow
            ? clearUnrecordedRef(run, commonDir, attempt.sequence).pipe(Effect.ignore)
            : Effect.void,
        ),
      );
    const { changedPaths, violatedPaths, hasWritableRepoChanges } = evaluateVerificationScope({
      spec: run.frozenSpec,
      diffs: diff.map((d) => ({ ...d, repoKey: snapshot.repoKey })),
    });
    const reasonCode: VerificationReasonCode | null = violatedPaths.length
      ? "protected_path_changed"
      : run.frozenSpec.requireChanges && !hasWritableRepoChanges
        ? "no_changes"
        : null;
    return { ...attempt, manifest, changedPaths, violatedPaths, reasonCode };
  }, withGit);
  const verify = Effect.fn("VerificationExecutor.verify")(function* (
    run: StoredRun,
    attempt: VerificationAttempt,
  ) {
    if (!run.hostBindings || !attempt.manifest) return yield* failure("candidate_incomplete");
    const result = yield* checkpoints.verifyVerificationManifest({
      repositories: run.hostBindings,
      manifest: attempt.manifest,
    });
    return result.unchanged;
  }, withGit);
  return {
    inspectProject,
    admit,
    prepareWorkspace,
    captureBaseline,
    assertThreadIdle,
    dispatch,
    wait,
    interrupt,
    cleanupUnusedThread,
    capture,
    verify,
  };
});
