import { verificationTaskFolderPaths } from "./verificationTaskFolder.ts";
import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";
import { residualNestedRepositories } from "../workspace/residualDirectories.ts";
import {
  CommandId,
  MessageId,
  type OrchestrationV2ProviderFailure,
  type ProjectId,
  type OrchestrationV2ThreadShell,
  type VerificationInspectedRepository,
  type WorkspaceCheckoutIdentity,
  type VerificationAttempt,
  type VerificationCandidateManifest,
  VerificationError,
  type VerificationReasonCode,
  type VerificationSpec,
  type WorkItem,
  type RunId,
} from "@t3tools/contracts";
import { sanitizeFailureText } from "@t3tools/provider-core/server/failure";
import { subagentHoldsCompletion } from "@t3tools/provider-core/server/subagentProjection";
import { canonicalRepositoryCloneKey } from "@t3tools/shared/git";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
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
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import { projectFolders } from "../workspace/WorkspaceFolders.ts";
import * as WorkspaceResolver from "../workspace/WorkspaceRepositoryResolver.ts";
import { isVerificationError } from "./VerificationCommandApprovals.ts";
import type { StoredRun } from "./VerificationStore.ts";
import { executionRuns } from "./repoTrack.ts";
import { formatReworkFeedback } from "./decide.ts";
import { computeRepoKeyHash } from "./hash.ts";
import { hasVerificationGitlink, verificationGit } from "./git.ts";
import { evaluateVerificationScope } from "./scopeGuard.ts";

const unsupported = new VerificationError({
  code: "unsupported",
  message: "Verification requires isolated Git checkouts matching the approved repositories.",
});
const MAX_SAFE_FAILURE_MESSAGE_LENGTH = 240;
export const VERIFICATION_FAILURE_SUMMARIES = {
  maxOutputTokens:
    "Model output reached the token limit (max_output_tokens). Check the model or gateway output limit.",
  connectionMismatch:
    "This execution session belongs to a different Codex connection. Switch back to the original connection or start a new verified run.",
  usageLimit: "The provider reached its usage limit. Check your quota and resume when available.",
  transportError:
    "Could not reach the model provider. Check your network or provider service and try again.",
  providerDisabled:
    "The selected provider instance is disabled. Enable it in Settings or start a new verified run.",
  permissionError:
    "The provider refused this request due to authentication or permissions. Check provider settings and try again.",
  validationError:
    "The provider rejected the request parameters. Open the execution chat for details.",
  infrastructureFallback:
    "Verification executor encountered an infrastructure error. Open the execution chat for details.",
  parallelValidationError: "The provider rejected the request parameters.",
  parallelInfrastructureFallback: "Verification executor encountered an infrastructure error.",
} as const;
const THREAD_LAUNCH_STAGE_MESSAGES: Partial<Record<string, string>> = {
  "resolve-project": "Verification project could not be resolved.",
  "provision-worktree": "Verification worktree could not be prepared.",
  "run-setup-script": "Project setup script failed while preparing the verification worktree.",
  "create-thread": "Verification execution session could not be created.",
  "dispatch-message": "Verification task could not be sent to the execution session.",
};
const REASON_MESSAGES: Partial<Record<VerificationReasonCode, string>> = {
  environment_blocked: "Verification environment could not be prepared.",
  executor_interfered: "Verification execution thread changed unexpectedly.",
  checkpoint_unavailable: "Verification checkpoint could not be captured.",
  candidate_incomplete: "Verification candidate snapshot was incomplete.",
  infrastructure_error: VERIFICATION_FAILURE_SUMMARIES.infrastructureFallback,
  check_timed_out: "Verification attempt timed out.",
};
export function sanitizeVerificationDiagnostic(
  message: string | null | undefined,
  maxLength = MAX_SAFE_FAILURE_MESSAGE_LENGTH,
): string | null {
  if (!message) return null;
  const collapsed = message.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  const sanitized = sanitizeFailureText(collapsed, maxLength);
  return sanitized || null;
}
export function sanitizeParallelTrackDiagnostic(
  message: string | null | undefined,
  maxLength = MAX_SAFE_FAILURE_MESSAGE_LENGTH,
): string | null {
  const sanitized = sanitizeVerificationDiagnostic(message, maxLength);
  if (!sanitized) return null;
  // Failed parallel tracks are retired and deleted, so omit the "open execution chat" CTA.
  if (sanitized === VERIFICATION_FAILURE_SUMMARIES.validationError) {
    return VERIFICATION_FAILURE_SUMMARIES.parallelValidationError;
  }
  if (sanitized === VERIFICATION_FAILURE_SUMMARIES.infrastructureFallback) {
    return VERIFICATION_FAILURE_SUMMARIES.parallelInfrastructureFallback;
  }
  return sanitized;
}
export function summarizeExecutorProviderFailure(
  providerFailure: OrchestrationV2ProviderFailure | null,
): string {
  if (!providerFailure) return VERIFICATION_FAILURE_SUMMARIES.infrastructureFallback;
  const code = providerFailure.code ?? "";
  const message = providerFailure.message;
  if (providerFailure.class === "validation_error") {
    return VERIFICATION_FAILURE_SUMMARIES.validationError;
  }
  if (providerFailure.class === "usage_limit") return VERIFICATION_FAILURE_SUMMARIES.usageLimit;
  if (providerFailure.class === "transport_error") {
    return VERIFICATION_FAILURE_SUMMARIES.transportError;
  }
  if (providerFailure.class === "permission_error") {
    return VERIFICATION_FAILURE_SUMMARIES.permissionError;
  }
  if (/^max_output_tokens$/i.test(code.trim())) {
    return VERIFICATION_FAILURE_SUMMARIES.maxOutputTokens;
  }
  if (/connection[_-]?mismatch/i.test(code) || /different\s+codex\s+connection/i.test(message)) {
    return VERIFICATION_FAILURE_SUMMARIES.connectionMismatch;
  }
  if (
    /\bmax_output_tokens\b/i.test(message) &&
    /\b(?:incomplete\s+response|reason\s*[:=]\s*max_output_tokens|truncated\s+(?:at|by|due\s+to)\s+max_output_tokens|reached\s+(?:the\s+)?max_output_tokens(?:\s+limit)?)\b/i.test(
      message,
    )
  ) {
    return VERIFICATION_FAILURE_SUMMARIES.maxOutputTokens;
  }
  if (/provider\s+instance(?:\s+["']?[\w.-]+["']?)?\s+is\s+disabled/i.test(message)) {
    return VERIFICATION_FAILURE_SUMMARIES.providerDisabled;
  }
  return VERIFICATION_FAILURE_SUMMARIES.infrastructureFallback;
}
export function safeFailureMessage(reasonCode: VerificationReasonCode, cause?: unknown): string {
  if (isVerificationError(cause)) {
    const normalized = sanitizeVerificationDiagnostic(cause.message);
    if (normalized) return normalized;
  }
  if (cause && typeof cause === "object") {
    const record = cause as { _tag?: unknown; operation?: unknown };
    if (record._tag === "ThreadManagementProviderInstanceDisabledError") {
      return VERIFICATION_FAILURE_SUMMARIES.providerDisabled;
    }
    if (record._tag === "ThreadLaunchError" && typeof record.operation === "string") {
      const stageMessage = THREAD_LAUNCH_STAGE_MESSAGES[record.operation];
      if (stageMessage) return stageMessage;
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
  isVerificationError(cause)
    ? new VerificationError({
        code: cause.code,
        ...(cause.reasonCode ? { reasonCode: cause.reasonCode } : {}),
        message:
          sanitizeVerificationDiagnostic(cause.message) ??
          safeFailureMessage(cause.reasonCode ?? "environment_blocked"),
        cause: cause.cause ?? cause,
      })
    : failure("environment_blocked", cause);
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
  const folders = yield* TaskFolderStore.TaskFolderStore;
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
      if (Option.getOrNull(yield* files.load(cwd))?.worktreeLayout)
        return yield* unavailable("Custom worktree layouts are not supported.");
      const root = yield* workspace.inspectIfRepository(cwd);
      const configured = project.workspaceConfig?.roots;
      const candidates = configured
        ? configured.map((r) => ({
            path: r.sourcePath,
            name: r.alias,
            restricted: r.accessIntent === "read_only",
          }))
        : [
            ...(root?.checkoutRoot === cwd
              ? [{ path: project.workspaceRoot, name: ".", restricted: false }]
              : []),
            ...(yield* projectFolders(project).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
            )).map((f) => ({ path: f.path, name: f.name, restricted: false })),
          ];
      if (!candidates.length)
        return yield* unavailable("Open the root of a Git repository or a folder of repositories.");
      const sources = new Map<string, { path: string; identity: WorkspaceCheckoutIdentity }>();
      const repositories: VerificationInspectedRepository[] = [];
      const ineligibleRepositories: VerificationInspectedRepository[] = [];
      const seen = new Set<string>();
      for (const candidate of candidates) {
        const source = path.resolve(candidate.path);
        const repoKey =
          source === path.resolve(project.workspaceRoot) ? "." : candidate.name.trim();
        if (!repoKey || repoKey.length > 256 || seen.has(repoKey))
          return yield* unavailable("Verification repository keys must be unique.");
        seen.add(repoKey);
        const checkoutRootLabel = path.basename(source) || repoKey;
        const identity = yield* workspace
          .inspectIfRepository(source)
          .pipe(Effect.orElseSucceed(() => null));
        const resolved = identity ? yield* resolver.resolve(source, { refresh: true }) : null;
        const remote = resolved?.origin?.remoteUrl;
        const key =
          remote && !resolved?.hasLocalOrigin ? canonicalRepositoryCloneKey(remote) : null;
        const repoIdentity = {
          kind: key ? "remote" : "local",
          canonicalId: key ?? identity?.commonDir ?? source,
        } as const;
        const validation = yield* Effect.result(
          Effect.gen(function* () {
            if (
              !identity ||
              identity.checkoutRoot !== (yield* fs.realPath(source)) ||
              candidate.restricted
            )
              return yield* unavailable("An isolated Git repository root is required.");
            if (
              !(yield* verificationGit(source, ["rev-parse", "--verify", "HEAD^{commit}"]).pipe(
                Effect.orElseSucceed(() => ""),
              )).trim()
            )
              return yield* unavailable(
                "Create an initial Git commit before running verification.",
              );
            if (
              (yield* hasVerificationGitlink(source, ["ls-files", "--stage", "-z"])) ||
              (yield* hasVerificationGitlink(source, ["ls-tree", "-r", "-z", "HEAD"])) ||
              (yield* residualNestedRepositories(identity.checkoutRoot, {
                restrictSymlinks: true,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
              )).length
            )
              return yield* unavailable("Nested repositories and submodules are not supported.");
            const branch = yield* verificationGit(source, [
              "symbolic-ref",
              "--short",
              "refs/remotes/origin/HEAD",
            ]).pipe(
              Effect.map((b) => b.trim().replace(/^origin\//, "")),
              Effect.catch(() =>
                verificationGit(source, ["branch", "--show-current"]).pipe(
                  Effect.map((b) => b.trim()),
                ),
              ),
              Effect.orElseSucceed(() => null),
            );
            return { identity, defaultBranch: branch || null };
          }),
        );
        const details = { repoKey, repoIdentity, checkoutRootLabel };
        if (validation._tag === "Failure") {
          ineligibleRepositories.push({
            ...details,
            defaultBranch: null,
            eligible: false,
            reason: isVerificationError(validation.failure)
              ? validation.failure.message
              : unsupported.message,
          });
          continue;
        }
        sources.set(repoKey, { path: source, identity: validation.success.identity });
        repositories.push({
          ...details,
          defaultBranch: validation.success.defaultBranch,
          eligible: true,
          reason: null,
        });
      }
      return { repositories, ineligibleRepositories, sources };
    },
    withGit,
    Effect.mapError((error) => (isVerificationError(error) ? error : unsupported)),
  );

  const admit = Effect.fn("VerificationExecutor.admit")(function* (
    projectId: ProjectId,
    spec: VerificationSpec,
  ) {
    if (
      !spec.repositories.some((r) => !r.readOnly) ||
      spec.repositories.length > 32 ||
      spec.checks.some((c) => !/^[-\w.]+$/.test(c.id))
    )
      return yield* unsupported;
    const { repositories, sources, ineligibleRepositories } = yield* inspectProject(projectId);
    const selected = [];
    const commonDirs = new Set<string>();
    for (const target of spec.repositories) {
      // P0 also accepted custom aliases for a project's only checkout.
      const source =
        repositories.length === 1 &&
        !ineligibleRepositories.length &&
        repositories[0]!.repoKey === "."
          ? repositories[0]
          : repositories.find((r) => r.repoKey === target.repoKey);
      if (
        !source ||
        target.repoIdentity.kind !== source.repoIdentity.kind ||
        target.repoIdentity.canonicalId !== source.repoIdentity.canonicalId
      )
        return yield* unsupported;
      const binding = sources.get(source.repoKey)!;
      if (commonDirs.has(binding.identity.commonDir))
        return yield* unavailable("Selected repositories share a Git common directory.");
      commonDirs.add(binding.identity.commonDir);
      selected.push({ ...binding, target });
    }
    return selected;
  });

  const checkoutPaths = Effect.fn("VerificationExecutor.checkoutPaths")(function* (
    thread: Pick<OrchestrationV2ThreadShell, "projectId" | "worktreePath" | "workspace">,
  ) {
    if (thread.workspace) {
      if (
        thread.workspace.mode !== "isolated" ||
        thread.workspace.resources.some((r) => r.ownership !== "managed")
      )
        return yield* failure("executor_interfered");
      return thread.workspace.bindings.map((b) => b.executionPath);
    }
    if (!thread.worktreePath) return yield* failure("executor_interfered");
    const folder = yield* folders.findContaining(thread.worktreePath);
    if (!folder) return [thread.worktreePath];
    if (
      folder.projectId !== thread.projectId ||
      (yield* fs.realPath(folder.projectPath)) !== (yield* fs.realPath(thread.worktreePath))
    )
      return yield* failure("executor_interfered");
    const paths = yield* verificationTaskFolderPaths(folder).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    if (!paths) return yield* failure("candidate_incomplete");
    return paths;
  }, Effect.mapError(blocked));

  const assertCheckouts = Effect.fn("VerificationExecutor.assertCheckouts")(
    function* (
      thread: Pick<OrchestrationV2ThreadShell, "projectId" | "worktreePath" | "workspace">,
      hostBindings: NonNullable<StoredRun["hostBindings"]>,
    ) {
      const paths = yield* Effect.forEach(yield* checkoutPaths(thread), (dir) => fs.realPath(dir));
      if (
        paths.length !== hostBindings.length ||
        hostBindings.some((binding) => !paths.includes(binding.cwd))
      )
        return yield* failure("candidate_incomplete");
      for (const binding of hostBindings) yield* workspace.verify(binding.identity);
    },
    Effect.mapError((cause) =>
      isVerificationError(cause) ? cause : failure("executor_interfered", cause),
    ),
  );

  // A crash between publishing the ref and committing the manifest leaves an unrecorded ref.
  const clearUnrecordedRef = Effect.fn("VerificationExecutor.clearUnrecordedRef")(function* (
    run: StoredRun,
    sequence: number,
  ) {
    for (const binding of run.hostBindings ?? []) {
      const hash = computeRepoKeyHash(binding.repoKey);
      yield* checkpoints.deleteVerificationRefs({
        cwd: binding.identity.commonDir,
        refs: [`refs/t3/verification/${run.id}/${hash}/attempt-${sequence}`],
      });
    }
  });
  const prepareWorkspace = Effect.fn("VerificationExecutor.prepareWorkspace")(
    function* (
      run: StoredRun,
      item: WorkItem,
      admitted?: Effect.Success<ReturnType<typeof admit>>,
    ) {
      const { threadId, launchCommandId, participant } = run;
      if (!threadId || !launchCommandId || !participant)
        return yield* failure("environment_blocked");
      const sources = admitted
        ? admitted.filter((source) =>
            run.frozenSpec.repositories.some((r) => r.repoKey === source.target.repoKey),
          )
        : yield* admit(item.projectId, run.frozenSpec);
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
        workspaceStrategy: {
          type: "worktree",
          baseRef,
          repositories: sources.map(({ path }) => ({ path })),
        },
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
      if (!thread) return yield* failure("environment_blocked");
      const paths = yield* checkoutPaths(thread);
      if (paths.length !== sources.length) return yield* failure("environment_blocked");
      const identities = yield* Effect.forEach(paths, (cwd) => workspace.inspect(cwd));
      const hostBindings = [];
      for (const { identity: source, target } of sources) {
        const identity = identities.find((checkout) => checkout.commonDir === source.commonDir);
        if (
          !identity ||
          identity.commonDirIdentity !== source.commonDirIdentity ||
          identity.checkoutRoot === source.checkoutRoot
        )
          return yield* failure("executor_interfered");
        hostBindings.push({ ...target, cwd: identity.checkoutRoot, identity });
      }
      return { hostBindings };
    },
    withGit,
    Effect.mapError(blocked),
  );

  const captureBaseline = Effect.fn("VerificationExecutor.captureBaseline")(
    function* (run: StoredRun) {
      const hostBindings = run.hostBindings;
      if (!hostBindings?.length) return yield* failure("environment_blocked");
      yield* clearUnrecordedRef(run, 0);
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

  const verifyBaseline = Effect.fn("VerificationExecutor.verifyBaseline")(
    function* (run: StoredRun) {
      if (!run.hostBindings || !run.baselineManifest) return yield* failure("candidate_incomplete");
      for (const repo of run.hostBindings) {
        const snap = run.baselineManifest.repoSnapshots.find((s) => s.repoKey === repo.repoKey);
        const head = (yield* verificationGit(repo.cwd, ["rev-parse", "--verify", "HEAD"])).trim();
        if (snap?.baseCommitSha !== head) return yield* failure("environment_blocked");
      }
      const result = yield* checkpoints.verifyVerificationManifest({
        repositories: run.hostBindings,
        manifest: run.baselineManifest,
      });
      if (!result.unchanged) return yield* failure("environment_blocked");
    },
    withGit,
    Effect.mapError(blocked),
  );

  const dispatch = Effect.fn("VerificationExecutor.dispatch")(
    function* (run: StoredRun, item: WorkItem, prev: VerificationAttempt | string | undefined) {
      const { threadId, projectId, baselineManifest, hostBindings } = run;
      const sequence = run.attemptCount + 1;
      const baseMessageId = messageFor(run, sequence);
      if (
        !threadId ||
        !baseMessageId ||
        !run.participant ||
        !baselineManifest ||
        !hostBindings?.length ||
        (!run.parallelStrategy && sequence > 1 && !prev)
      )
        return yield* failure("executor_interfered");
      const projection = yield* threads.getThreadProjection(threadId);
      yield* assertCheckouts(projection.thread, hostBindings);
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
      const task = prev
        ? typeof prev === "string"
          ? prev
          : formatReworkFeedback(prev)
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
      const optimization = run.frozenSpec.optimization;
      const baseText = optimization
        ? `${task}\nOptimize ${optimization.metricCheckId} (${optimization.direction}). Baseline: ${run.baselineMetricValue}. Best: ${run.bestMetricValue}. Target: ${optimization.targetValue ?? "none"}. Minimum improvement: ${optimization.minImprovementDelta ?? 0} (strictly better). All checks must pass.`
        : task;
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
    if (!run.threadId || run.mode === "verify_only" || run.baselineManifest) return;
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
    if (!threadId || run.mode === "verify_only") return;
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
    if (shell?.verificationRun?.runId !== run.id || shell.deletedAt) return;
    const projection = yield* threads.getThreadProjection(threadId);
    const activeRun =
      (run.executorRunId
        ? projection.runs.find(
            (r) => r.id === run.executorRunId && ACTIVE_THREAD_RUN_STATUSES.has(r.status),
          )
        : undefined) ?? projection.runs.findLast((r) => ACTIVE_THREAD_RUN_STATUSES.has(r.status));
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
    if (!targetRunId && !hasActiveProjectionWork(projection)) return;
    const commandId = CommandId.make("verification:stop:" + (targetRunId ?? threadId));
    if (targetRunId) {
      yield* threads
        .interruptThread({
          projectId,
          threadId,
          runId: targetRunId,
          followRestart: true,
          commandId,
        })
        .pipe(
          Effect.provideService(VerificationDispatchRun, run.id),
          Effect.catchTags({ ThreadManagementRunNotFoundError: () => Effect.void }),
        );
    }
    yield* threads.stopDelegatedTasks({ threadId, commandId });
    // A parent can finish and leave delegated work between the first read and the interrupt.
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
          commandId: CommandId.make("verification:force-stop:" + (targetRunId ?? threadId)),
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
    if (settled?.status === "failed") {
      const providerFailure = yield* threads
        .getProjectThreadRecords({ projectId, threadId }, ["turnItems"], {
          turnItemRunIds: [settled.id],
          turnItemTypes: ["error"],
          turnItemStatuses: ["failed"],
        })
        .pipe(
          Effect.map(({ turnItems }) => latestRootProviderFailure(settled, turnItems)),
          Effect.orElseSucceed(() => null),
        );
      return yield* new VerificationError({
        code: "execution",
        reasonCode: "infrastructure_error",
        message: summarizeExecutorProviderFailure(providerFailure),
      });
    }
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
      if (
        !checkpoint ||
        checkpoint.conversationOnly ||
        checkpoint.resources?.some((repo) => repo.status !== "ready")
      )
        return yield* failure("checkpoint_unavailable");
      if (checkpoint.status === "ready") return;
      // A plain Task Folder has no Git root to capture. Only its container can be missing;
      // assertCheckouts and the locked manifest below still require every recorded Git checkout.
      const root = projection.thread.worktreePath;
      if (checkpoint.status !== "missing" || !root || projection.thread.workspace)
        return yield* failure("checkpoint_unavailable");
      const folder = yield* folders.findContaining(root);
      if (
        !folder ||
        folder.projectIsWorktree ||
        !folder.repositories.length ||
        folder.projectId !== projection.thread.projectId ||
        (yield* fs.realPath(root)) !== (yield* fs.realPath(folder.projectPath)) ||
        (yield* workspace.inspectIfRepository(root)) !== null
      )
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

  const changedCheckouts = Effect.fn("VerificationExecutor.changedCheckouts")(function* (
    run: StoredRun,
  ) {
    const changed: string[] = [];
    for (const owner of executionRuns(run)) {
      if (!owner.threadId || !owner.hostBindings?.length)
        return yield* failure("executor_interfered");
      const shell = yield* threads.getThreadShell(owner.threadId).pipe(Effect.mapError(blocked));
      if (!shell || !(yield* assertCheckouts(shell, owner.hostBindings).pipe(Effect.isSuccess)))
        changed.push(...owner.hostBindings.map((repo) => repo.repoKey));
    }
    return changed;
  });
  const capture = Effect.fn("VerificationExecutor.capture")(function* (
    run: StoredRun,
    attempt: VerificationAttempt,
  ) {
    const { hostBindings, baselineManifest, threadId, executorRunId } = run;
    if (!hostBindings?.length || !baselineManifest) return yield* failure("candidate_incomplete");
    if (run.mode !== "verify_only" && !run.repoTracks) {
      if (!threadId || !executorRunId) return yield* failure("checkpoint_unavailable");
      yield* waitCheckpoint(threadId, executorRunId);
    } else {
      for (const owner of executionRuns(run)) {
        if (!owner.threadId) return yield* failure("executor_interfered");
        yield* assertThreadIdle(owner.threadId).pipe(
          Effect.mapError(() => failure("executor_interfered")),
        );
      }
    }
    if ((yield* changedCheckouts(run)).length) return yield* failure("executor_interfered");
    if (!attempt.manifest) yield* clearUnrecordedRef(run, attempt.sequence);
    const captured =
      attempt.manifest ??
      (yield* checkpoints.captureVerificationManifest({
        repositories: hostBindings,
        runId: run.id,
        sequence: attempt.sequence,
        baseline: baselineManifest,
      }));
    const manifest = run.repoTracks
      ? {
          ...captured,
          repoSnapshots: yield* Effect.forEach(captured.repoSnapshots, (snapshot) =>
            Effect.gen(function* () {
              const binding = hostBindings.find((r) => r.repoKey === snapshot.repoKey);
              if (!binding) return yield* failure("candidate_incomplete");
              const branch = (yield* verificationGit(binding.cwd, [
                "branch",
                "--show-current",
              ])).trim();
              return { ...snapshot, branch: branch || null };
            }),
          ),
        }
      : captured;
    const diffs = yield* Effect.forEach(hostBindings, (binding) =>
      Effect.gen(function* () {
        const snapshot = manifest.repoSnapshots.find((row) => row.repoKey === binding.repoKey);
        if (!snapshot || manifest.repoSnapshots.length !== hostBindings.length)
          return yield* failure("candidate_incomplete");
        const diff = yield* checkpoints.diffTreesRaw({
          cwd: binding.cwd,
          fromTreeSha: snapshot.baselineTreeSha,
          toTreeSha: snapshot.candidateTreeSha,
        });
        return diff.map((d) => ({ ...d, repoKey: binding.repoKey }));
      }),
    );
    const { changedPaths, violatedPaths, hasWritableRepoChanges } = evaluateVerificationScope({
      spec: run.frozenSpec,
      diffs: diffs.flat(),
    });
    const reasonCode: VerificationReasonCode | null = violatedPaths.length
      ? "protected_path_changed"
      : run.frozenSpec.requireChanges && !hasWritableRepoChanges
        ? "no_changes"
        : null;
    return { ...attempt, manifest, changedPaths, violatedPaths, reasonCode };
  }, withGit);
  const restoreBest = Effect.fn("VerificationExecutor.restoreBest")(function* (
    run: StoredRun,
    manifest: VerificationCandidateManifest,
    candidate: VerificationCandidateManifest,
  ) {
    const { hostBindings, threadId } = run;
    if (
      run.mode !== "optimize" ||
      !threadId ||
      !hostBindings?.length ||
      manifest.baselineBundleSha !== run.baselineBundleSha ||
      manifest.candidateBundleSha !== (run.bestBundleSha ?? run.baselineBundleSha)
    )
      return yield* failure("candidate_incomplete");
    const projection = yield* threads.getThreadProjection(threadId).pipe(Effect.mapError(blocked));
    if (
      projection.thread.verificationRun?.runId !== run.id ||
      projection.thread.projectId !== run.projectId ||
      hasActiveProjectionWork(projection)
    )
      return yield* failure("executor_interfered");
    yield* assertCheckouts(projection.thread, hostBindings);
    const sources = yield* admit(run.projectId, run.frozenSpec);
    if (
      sources.some(
        ({ identity, target }) =>
          !hostBindings.some(
            (binding) =>
              binding.repoKey === target.repoKey &&
              binding.identity.commonDirIdentity === identity.commonDirIdentity &&
              binding.identity.gitDirIdentity !== identity.gitDirIdentity &&
              binding.cwd !== identity.checkoutRoot,
          ),
      )
    )
      return yield* failure("executor_interfered");
    yield* checkpoints.restoreVerificationManifest({
      repositories: hostBindings,
      runId: run.id,
      sequence: run.attemptCount + 1,
      manifest,
      candidate,
    });
  }, withGit);
  const driftedRepositories = Effect.fn("VerificationExecutor.driftedRepositories")(function* (
    run: StoredRun,
    attempt: VerificationAttempt,
  ) {
    if (!run.hostBindings || !attempt.manifest) return yield* failure("candidate_incomplete");
    const changed = yield* changedCheckouts(run);
    if (changed.length) return changed;
    const result = yield* checkpoints.verifyVerificationManifest({
      repositories: run.hostBindings,
      manifest: attempt.manifest,
    });
    return result.unchanged ? [] : result.driftedRepoKeys;
  }, withGit);
  const checkAcceptedTrees = Effect.fn("VerificationExecutor.checkAcceptedTrees")(function* (
    run: StoredRun,
    attempt: VerificationAttempt,
  ) {
    const drifted = new Set(yield* driftedRepositories(run, attempt));
    for (const snapshot of attempt.manifest!.repoSnapshots) {
      const binding = run.hostBindings!.find((repo) => repo.repoKey === snapshot.repoKey);
      if (!binding || drifted.has(snapshot.repoKey)) continue;
      const matches = yield* Effect.gen(function* () {
        const ref = (yield* verificationGit(binding.cwd, [
          "rev-parse",
          "--verify",
          snapshot.checkpointRef,
        ])).trim();
        const tree = (yield* verificationGit(binding.cwd, [
          "rev-parse",
          "--verify",
          snapshot.candidateCommitSha + "^{tree}",
        ])).trim();
        if (ref !== snapshot.candidateCommitSha || tree !== snapshot.candidateTreeSha) return false;
        if (binding.readOnly) return true;
        const branch = (yield* verificationGit(binding.cwd, ["branch", "--show-current"])).trim();
        const head = (yield* verificationGit(binding.cwd, [
          "rev-parse",
          "--verify",
          "HEAD^{tree}",
        ])).trim();
        return !!branch && branch === snapshot.branch && head === tree;
      }).pipe(Effect.orElseSucceed(() => false));
      if (!matches) drifted.add(snapshot.repoKey);
    }
    return [...drifted];
  }, withGit);
  return {
    checkAcceptedTrees,
    inspectProject,
    admit,
    prepareWorkspace,
    captureBaseline,
    verifyBaseline,
    assertThreadIdle,
    dispatch,
    wait,
    interrupt,
    cleanupUnusedThread,
    capture,
    restoreBest,
    driftedRepositories,
  };
});
