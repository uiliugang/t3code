import * as Option from "effect/Option";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { VerificationDispatchRun } from "../orchestration-v2/managedExecutionThread.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Recovery must verify the recorded process group before signalling it.
import * as NodeChildProcess from "node:child_process";
import * as Schema from "effect/Schema";
import {
  CommandId,
  type ResidualWorktree,
  ProviderSessionId,
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  type OrchestrationV2ThreadProjection,
  ThreadId,
  VerificationRunId,
  type ProjectId,
  type VerificationCandidateManifest,
  type VerificationCheckSpec,
  VerificationError,
  type VerificationRepoKey,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { subagentHoldsCompletion } from "@t3tools/provider-core/server/subagentProjection";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointService from "../orchestration-v2/CheckpointService.ts";
import * as PendingSettleScripts from "../orchestration-v2/PendingSettleScripts.ts";
import { ProjectionStoreThreadNotFoundError } from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ManagedWorktrees from "../workspace/ManagedWorktrees.ts";
import * as WorkspaceCleanup from "../workspace/WorkspaceCleanup.ts";
import { managedWorktreesDirectories } from "../worktreesDirectory.ts";
import { worktreeDependencyEnvironment } from "../workspace/worktreeDependencyEnvironment.ts";
import { computeRepoKeyHash } from "./hash.ts";
import { verificationGit } from "./git.ts";

const CleanupWorktrees = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      commonDir: Schema.NonEmptyString,
      name: Schema.NonEmptyString,
    }),
  ).check(Schema.isMaxLength(32)),
);
const decodeProviderSessionCwd = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ cwd: Schema.NonEmptyString })),
);
const decodeWorktrees = Schema.decodeUnknownEffect(CleanupWorktrees);
const encodeWorktrees = Schema.encodeSync(CleanupWorktrees);
const safeName = (key: string) =>
  key === "."
    ? "_root"
    : /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,127}$/.test(key)
      ? key
      : "repo-" + computeRepoKeyHash(key);
type RepoDirs = ReadonlyMap<VerificationRepoKey, string>;
type Cleanup = {
  id: string;
  run_id: string;
  kind: string;
  target_path: string | null;
  ref_name: string | null;
};
const activeStatuses = new Set<string>(ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES);
const hasActiveProjectionWork = (
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "subagents" | "providerThreads"
  >,
) =>
  projection.runs.some((run) => activeStatuses.has(run.status)) ||
  projection.subagents.some(subagentHoldsCompletion) ||
  (projection.thread.deletedAt === null &&
    projection.providerThreads.some((thread) =>
      backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []),
    ));
export type VerificationResourceCleanupEntry =
  | { readonly kind: "git_ref"; readonly targetPath: string; readonly refName: string }
  | { readonly kind: "log_dir"; readonly targetPath?: string };
export class VerificationWorkspaceMaterializer extends Context.Service<
  VerificationWorkspaceMaterializer,
  {
    readonly prepareCheckWorkspace: (
      manifest: VerificationCandidateManifest,
      options: { runId: VerificationRunId; projectId: ProjectId } & (
        | { cwd: string }
        | {
            repositories: ReadonlyArray<{
              repoKey: string;
              cwd: string;
              identity: { commonDir: string };
            }>;
          }
      ),
    ) => Effect.Effect<
      { rootDir: string; repoDirsByKey: RepoDirs },
      VerificationError,
      Scope.Scope
    >;
    readonly resolveCheckCwd: (
      rootDir: string,
      repoDirsByKey: RepoDirs,
      check: Pick<VerificationCheckSpec, "repoKey" | "cwd">,
    ) => Effect.Effect<string, VerificationError>;
    readonly registerServiceGroup: (
      runId: VerificationRunId,
      id: string,
      pid: number,
    ) => Effect.Effect<void, VerificationError, Scope.Scope>;
    readonly registerRunCleanups: (
      runId: VerificationRunId,
      entries: ReadonlyArray<VerificationResourceCleanupEntry>,
    ) => Effect.Effect<void, VerificationError>;
    readonly reclaimPendingCleanups: (
      runId?: VerificationRunId,
    ) => Effect.Effect<void, VerificationError>;
  }
>()("t3/verification/VerificationWorkspaceMaterializer") {}

const isMissingThread = Schema.is(ProjectionStoreThreadNotFoundError);
const isVerificationError = Schema.is(VerificationError);
const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const threads = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const settings = yield* ServerSettings.ServerSettingsService;
  const sql = yield* SqlClient.SqlClient;
  const vcs = yield* VcsProcess.VcsProcess;
  const checkpoints = yield* CheckpointService.CheckpointServiceV2;
  const managedWorktrees = yield* Effect.serviceOption(ManagedWorktrees.ManagedWorktrees);
  const workspaceCleanup = yield* Effect.serviceOption(WorkspaceCleanup.WorkspaceCleanup);
  const terminals = yield* TerminalManager.TerminalManager;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const pendingSettleScripts = yield* PendingSettleScripts.PendingSettleScripts;
  const home = yield* HostProcess.HomeDirectory;
  const parent = path.join(config.stateDir, "verification", "checks");
  const live = new Set<string>();
  const retries = yield* FiberMap.make<string, void, never>();
  const failure = (cause: unknown) =>
    isVerificationError(cause)
      ? cause
      : new VerificationError({
          code: "execution",
          reasonCode: "environment_blocked",
          message: "Verification workspace operation failed.",
          cause,
        });
  const persistence = (cause: unknown) =>
    new VerificationError({
      code: "persistence",
      message: "Verification resource bookkeeping failed.",
      cause,
    });
  const git = Effect.fn("VerificationWorkspaceMaterializer.git")(
    (cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
      verificationGit(cwd, args, env).pipe(Effect.provideService(VcsProcess.VcsProcess, vcs)),
  );
  const invalid = new VerificationError({
    code: "invalid_request",
    message: "Invalid verification workspace path.",
  });
  const contains = (root: string, dir: string) => {
    const relative = path.relative(root, dir);
    return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
  };
  const resolveCheckCwd = Effect.fn("VerificationWorkspaceMaterializer.resolveCheckCwd")(function* (
    rootDir: string,
    repoDirsByKey: RepoDirs,
    check: Pick<VerificationCheckSpec, "repoKey" | "cwd">,
  ) {
    const cwd = check.cwd ?? "";
    const base = check.repoKey === null ? rootDir : repoDirsByKey.get(check.repoKey);
    if (
      !base ||
      path.isAbsolute(cwd) ||
      cwd.includes("\\") ||
      cwd.includes("\0") ||
      /^[a-z]:/i.test(cwd) ||
      cwd.split("/").includes("..")
    )
      return yield* invalid;
    const root = yield* fs.realPath(rootDir);
    const target = yield* fs.realPath(base);
    const resolved = yield* fs.realPath(path.join(target, cwd));
    if (
      !contains(root, target) ||
      (check.repoKey !== null && target !== base) ||
      !contains(target, resolved) ||
      (yield* fs.stat(resolved)).type !== "Directory"
    )
      return yield* invalid;
    return resolved;
  }, Effect.mapError(failure));

  const resolveCanonicalManaged = Effect.fn(
    "VerificationWorkspaceMaterializer.resolveCanonicalManaged",
  )(function* (baseRoot: string, segments: ReadonlyArray<string>) {
    const rootReal = yield* fs.realPath(baseRoot);
    let current = rootReal;
    let exists = true;
    for (const segment of segments) {
      current = path.join(current, segment);
      if (!exists) continue;
      if (!(yield* fs.exists(current))) {
        exists = false;
        continue;
      }
      const stat = yield* fs.lstat(current);
      if (stat.type !== "Directory" || (yield* fs.realPath(current)) !== current) {
        return yield* invalid;
      }
    }
    return { canonicalDir: current, exists };
  });

  const markCleaned = Effect.fnUntraced(function* (row: Cleanup) {
    yield* sql`UPDATE verification_resource_cleanups SET cleaned_at=${DateTime.formatIso(yield* DateTime.now)} WHERE id=${row.id} AND cleaned_at IS NULL`.pipe(
      Effect.mapError(persistence),
    );
  });
  const cleanup = Effect.fn("VerificationWorkspaceMaterializer.cleanup")(function* (row: Cleanup) {
    const target = row.target_path;
    if (!target) return yield* invalid;
    if (row.kind === "track_thread") {
      if (Option.isNone(threads) || Option.isNone(workspaceCleanup)) return yield* invalid;
      const threadId = ThreadId.make(target);
      const readTrack = threads.value.getThreadRecords(threadId, [
        "runs",
        "subagents",
        "providerThreads",
      ]);
      const readIdleTrack = Effect.gen(function* () {
        const records = yield* readTrack;
        if (
          records.thread.verificationRun?.runId !== row.run_id ||
          hasActiveProjectionWork(records)
        )
          return yield* invalid;
        return records.thread;
      });
      // A cancelled track may have reserved its thread id without ever launching it.
      let thread = yield* readIdleTrack.pipe(
        Effect.catchIf(
          (error) =>
            error._tag === "OrchestratorProjectionError" &&
            isMissingThread(error.cause) &&
            error.cause.threadId === threadId,
          () => Effect.succeed(null),
        ),
      );
      if (!thread) return yield* markCleaned(row);
      if (thread.deletedAt === null) {
        yield* threads.value
          .dispatch({
            type: "thread.delete",
            threadId,
            commandId: CommandId.make("verification:retire:" + row.id),
          })
          .pipe(Effect.provideService(VerificationDispatchRun, VerificationRunId.make(row.run_id)));
        thread = yield* readIdleTrack;
        if (thread.deletedAt === null) return yield* invalid;
      }
      const workspace = thread.workspace;
      const isOccupied = Effect.fn("VerificationWorkspaceMaterializer.isOccupied")(function* (
        checkoutRoot: string,
      ) {
        const current = yield* readIdleTrack;
        if (
          current.deletedAt === null ||
          current.workspace?.id !== workspace?.id ||
          current.worktreePath !== thread.worktreePath ||
          current.branch !== thread.branch
        )
          return true;
        // A settle script that is still queued or running can keep using the checkout.
        if (pendingSettleScripts.has(threadId)) return true;
        const checkoutPaths = [
          ...(workspace?.containerPath ? [path.resolve(workspace.containerPath)] : []),
          path.resolve(checkoutRoot),
          yield* fs
            .realPath(checkoutRoot)
            .pipe(Effect.orElseSucceed(() => path.resolve(checkoutRoot))),
        ];
        const occupies = (candidate: string) => {
          const resolved = path.resolve(candidate);
          return checkoutPaths.some((root) => contains(root, resolved));
        };
        const occupiesCanonical = (candidate: string) =>
          occupies(candidate)
            ? Effect.succeed(true)
            : fs.realPath(candidate).pipe(
                Effect.orElseSucceed(() => path.resolve(candidate)),
                Effect.map(occupies),
              );
        for (const terminal of yield* terminals.listMetadata) {
          if (terminal.status !== "starting" && terminal.status !== "running") continue;
          if (yield* occupiesCanonical(terminal.cwd)) return true;
          if (terminal.worktreePath !== null && (yield* occupiesCanonical(terminal.worktreePath)))
            return true;
        }
        const sessions = yield* sql<{ provider_session_id: string; payload_json: string }>`
          SELECT provider_session_id, payload_json FROM orchestration_v2_projection_provider_sessions WHERE status != 'stopped'
        `;
        for (const row of sessions) {
          const sessionId = ProviderSessionId.make(row.provider_session_id);
          if (!(yield* providerSessions.isLive(sessionId))) continue;
          const parsed = decodeProviderSessionCwd(row.payload_json);
          if (Option.isNone(parsed)) return true;
          if (!(yield* occupiesCanonical(parsed.value.cwd))) continue;
          if (!(yield* providerSessions.releaseIfIdle(sessionId))) return true;
        }
        return false;
      });
      if (workspace === undefined) {
        const legacyFailure = (detail: string, cause?: unknown) =>
          new VerificationError({
            code: "execution",
            reasonCode: "environment_blocked",
            message: "Verification worktree cleanup failed: " + detail,
            ...(cause === undefined ? {} : { cause }),
          });
        const readLegacyTrack = Effect.fnUntraced(function* () {
          const current = yield* readIdleTrack;
          if (current.deletedAt === null || current.workspace !== undefined)
            return yield* legacyFailure("Verification track changed before cleanup.");
          return current;
        });
        const assertDeletionSettled = Effect.gen(function* () {
          const pendingEffects = yield* sql`
            SELECT 1 FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId} AND status NOT IN ('succeeded', 'cancelled')
            LIMIT 1`;
          if (pendingEffects.length > 0)
            return yield* legacyFailure("Thread deletion is still pending.");
          const restores = yield* sql`
            SELECT 1 FROM workspace_restores
            WHERE thread_id = ${threadId} AND stage != 'complete'
            LIMIT 1`;
          if (restores.length > 0)
            return yield* legacyFailure("The workspace has an unfinished restore.");
        });
        const initial = yield* readLegacyTrack();
        if (initial.worktreePath === null || initial.worktreePath.trim() === "") {
          yield* assertDeletionSettled;
        } else {
          if (initial.branch === null || initial.branch.trim() === "")
            return yield* legacyFailure("Verification track branch is missing.");
          const resolvedPath = path.resolve(initial.worktreePath);
          if (!path.isAbsolute(initial.worktreePath) || resolvedPath !== initial.worktreePath)
            return yield* legacyFailure("Verification track worktree path is not normalized.");
          if (!(yield* fs.exists(resolvedPath))) {
            yield* assertDeletionSettled;
          } else {
            const stat = yield* fs.lstat(resolvedPath);
            if (stat.type !== "Directory" || (yield* fs.realPath(resolvedPath)) !== resolvedPath)
              return yield* legacyFailure(
                "Verification track worktree is not a canonical directory.",
              );
            const managed = Option.getOrNull(managedWorktrees);
            if (managed === null)
              return yield* legacyFailure("Managed worktree evidence is unavailable.");
            let removed = false;
            for (let iteration = 0; iteration < 8; iteration++) {
              const current = yield* readLegacyTrack();
              if (
                current.worktreePath === null ||
                path.resolve(current.worktreePath) !== resolvedPath ||
                current.branch !== initial.branch
              )
                return yield* legacyFailure("Verification track changed before cleanup.");
              if (!(yield* fs.exists(resolvedPath))) {
                removed = true;
                break;
              }
              yield* assertDeletionSettled;
              if (yield* isOccupied(resolvedPath))
                return yield* legacyFailure("Verification track worktree is still occupied.");
              const listed = yield* managed.listResiduals.pipe(
                Effect.mapError((cause) =>
                  legacyFailure("Managed worktree evidence could not be read.", cause),
                ),
              );
              const related = listed.directories.filter(
                (entry) => entry.path === resolvedPath || contains(resolvedPath, entry.path),
              );
              const rootRow = related.find((entry) => entry.path === resolvedPath);
              if (!rootRow)
                return yield* legacyFailure(
                  "Verification track worktree is not a managed worktree residual.",
                );
              for (const entry of related) {
                if (
                  entry.threads.length === 0 ||
                  entry.threads.some((thread) => thread.id !== threadId || !thread.deleted)
                )
                  return yield* legacyFailure(
                    "Verification track worktree is referenced by another thread.",
                  );
              }
              const descendants = related.filter((entry) => entry.path !== resolvedPath);
              const taskFolderRows = yield* sql<{ readonly project_id: string }>`
                SELECT project_id FROM task_folders
                WHERE root = ${resolvedPath} OR real_root = ${resolvedPath}
                LIMIT 1`;
              const taskFolder = taskFolderRows[0];
              if (taskFolder !== undefined && taskFolder.project_id !== current.projectId)
                return yield* legacyFailure(
                  "The verification task folder belongs to another project.",
                );
              if (rootRow.kind === "repository")
                return yield* legacyFailure(
                  "Verification track target is a standalone repository.",
                );
              if (descendants.length > 0) {
                if (taskFolder === undefined)
                  return yield* legacyFailure(
                    "Verification track worktree contains nested repositories.",
                  );
                if (
                  rootRow.reason !==
                  "This folder contains repositories. Select them separately before cleaning the parent folder."
                )
                  return yield* legacyFailure(
                    rootRow.reason ?? "Verification track task folder cannot be cleaned safely.",
                  );
              } else {
                if (rootRow.kind === "folder" && taskFolder === undefined)
                  return yield* legacyFailure(
                    "Verification track worktree is not a linked worktree.",
                  );
                if (rootRow.reason !== null) return yield* legacyFailure(rootRow.reason);
              }
              const worktreeRows =
                rootRow.kind === "worktree" ? [rootRow, ...descendants] : descendants;
              for (const entry of worktreeRows) {
                if (entry.kind !== "worktree")
                  return yield* legacyFailure(
                    "Verification track task folder contains a non-worktree repository.",
                  );
                if (entry.reason !== null) return yield* legacyFailure(entry.reason);
                const headBranch = (yield* git(entry.path, [
                  "symbolic-ref",
                  "--quiet",
                  "--short",
                  "HEAD",
                ]).pipe(Effect.orElseSucceed(() => ""))).trim();
                if (headBranch !== initial.branch)
                  return yield* legacyFailure("Verification track worktree branch changed.");
              }
              const targets: ReadonlyArray<ResidualWorktree> =
                descendants.length > 0 ? descendants : [rootRow];
              if (yield* isOccupied(resolvedPath))
                return yield* legacyFailure("Verification track worktree is still occupied.");
              const results = yield* managed
                .removeResiduals(
                  {
                    targets: targets.map(({ id, fingerprint }) => ({ id, fingerprint })),
                  },
                  { emptyFoldersOnly: true },
                )
                .pipe(
                  Effect.mapError((cause) =>
                    legacyFailure("Managed worktree cleanup failed.", cause),
                  ),
                );
              if (results.length !== targets.length)
                return yield* legacyFailure(
                  "Managed worktree cleanup returned incomplete results.",
                );
              for (const result of results) {
                if (result.outcome !== "removed") return yield* legacyFailure(result.detail);
              }
              if (descendants.length > 0) continue;
              if (!(yield* fs.exists(resolvedPath))) {
                removed = true;
                break;
              }
              return yield* legacyFailure(
                "Managed worktree cleanup did not remove the verification worktree.",
              );
            }
            if (!removed)
              return yield* legacyFailure("Verification track worktree cleanup did not converge.");
          }
        }
      } else {
        if (
          workspace.resources.length === 0 ||
          workspace.mode !== "isolated" ||
          workspace.resources.some((resource) => resource.ownership !== "managed")
        )
          return yield* invalid;
        const managedRoots = yield* Effect.forEach(
          managedWorktreesDirectories(yield* settings.getSettings, config.worktreesDir, path, home),
          (root) => fs.realPath(root).pipe(Effect.orElseSucceed(() => path.resolve(root))),
        );
        yield* workspaceCleanup.value
          .remove({
            threadId,
            workspace,
            managedRoots,
            isOccupied: (checkoutRoot) =>
              isOccupied(checkoutRoot).pipe(
                Effect.mapError(
                  (cause) =>
                    new WorkspaceCleanup.WorkspaceCleanupError({
                      revisionId: workspace.id,
                      detail: "Verification workspace occupancy could not be checked.",
                      cause,
                    }),
                ),
              ),
            beforeRemove: Effect.void,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new VerificationError({
                  code: "execution",
                  reasonCode: "environment_blocked",
                  message: "Verification worktree cleanup failed.",
                  cause,
                }),
            ),
          );
      }
    } else if (row.kind === "service_group") {
      const pid = Number(target);
      if (!Number.isSafeInteger(pid) || pid <= 1 || !/^[0-9a-f-]{36}$/.test(row.id))
        return yield* invalid;
      // A stale PID alone cannot identify a service after a reboot or process reuse.
      const reused = yield* Effect.callback<boolean, VerificationError>((resume) => {
        NodeChildProcess.execFile(
          "/bin/ps",
          ["-ww", "-p", target, "-o", "pgid=,stat=,command="],
          { timeout: 3000 },
          (error, stdout) => {
            if (error && error.code !== 1) return resume(Effect.fail(failure(error)));
            const command = stdout.trim();
            const [group, state] = command.split(/\s+/, 2);
            // Zombies lose their command line before the group has been reaped.
            if (group === target && state && !state.startsWith("Z")) {
              if (!command.includes(" t3-verify-" + row.id + " "))
                return resume(Effect.succeed(true));
              try {
                process.kill(-pid, "SIGKILL");
              } catch (cause) {
                if ((cause as NodeJS.ErrnoException).code !== "ESRCH")
                  return resume(Effect.fail(failure(cause)));
              }
            }
            resume(Effect.succeed(false));
          },
        );
      });
      // The supervisor can exit before the OS reaps its group. Only ESRCH confirms
      // disappearance; even EPERM can be transient while macOS tears down the group.
      const present =
        !reused &&
        (yield* Effect.suspend(() => {
          try {
            process.kill(-pid, 0);
            return Effect.succeed(true);
          } catch (cause) {
            const code = (cause as NodeJS.ErrnoException).code;
            if (code === "ESRCH") return Effect.succeed(false);
            if (code === "EPERM") return Effect.succeed(true);
            return Effect.fail(failure(cause));
          }
        }).pipe(
          Effect.repeat({
            while: (exists) => exists,
            schedule: Schedule.spaced("25 millis"),
            times: 120,
          }),
        ));
      if (present) return yield* failure(new Error("Verification service group still exists."));
    } else if (row.kind === "git_ref") {
      if (!row.ref_name?.startsWith("refs/t3/verification/" + row.run_id + "/"))
        return yield* invalid;
      if (yield* fs.exists(target))
        yield* checkpoints
          .deleteVerificationRefs({ cwd: target, refs: [row.ref_name] })
          .pipe(Effect.provideService(VcsProcess.VcsProcess, vcs));
    } else {
      const managedSpec =
        row.kind === "temp_check_dir"
          ? ([config.stateDir, ["verification", "checks"]] as const)
          : row.kind === "log_dir"
            ? ([config.baseDir, ["verification-logs"]] as const)
            : null;
      if (!managedSpec) return yield* invalid;
      const { canonicalDir, exists: managedExists } = yield* resolveCanonicalManaged(
        managedSpec[0],
        managedSpec[1],
      );
      const resolvedTarget = path.resolve(target);
      const baseResolved = path.join(path.resolve(managedSpec[0]), ...managedSpec[1]);
      // Legacy rows may record a pre-realpath ancestor alias (e.g. macOS /var -> /private/var); rewrite only that exact prefix.
      const canonicalTarget =
        resolvedTarget === target && path.dirname(resolvedTarget) === canonicalDir
          ? resolvedTarget
          : resolvedTarget === target && path.dirname(resolvedTarget) === baseResolved
            ? path.join(canonicalDir, path.basename(resolvedTarget))
            : null;
      if (!canonicalTarget) return yield* invalid;
      if (row.kind === "temp_check_dir" && row.ref_name) {
        // Old rows store the single worktree's common directory directly.
        const worktrees = path.isAbsolute(row.ref_name)
          ? [{ commonDir: row.ref_name, name: null }]
          : yield* decodeWorktrees(row.ref_name);
        if (
          managedExists &&
          (yield* fs.exists(canonicalTarget)) &&
          (yield* fs.realPath(canonicalTarget)) !== canonicalTarget
        )
          return yield* invalid;
        for (const { commonDir, name } of worktrees) {
          if (!path.isAbsolute(commonDir) || (name !== null && safeName(name) !== name))
            return yield* invalid;
          if (!(yield* fs.exists(commonDir))) continue;
          const registered = (yield* git(commonDir, [
            "worktree",
            "list",
            "--porcelain",
            "-z",
          ])).split("\0");
          const matched = [canonicalTarget, resolvedTarget]
            .map((root) => (name ? path.join(root, name) : root))
            .find((dir) => registered.includes("worktree " + dir));
          if (matched) yield* git(commonDir, ["worktree", "remove", "--force", matched]);
        }
      }
      if (managedExists && (yield* fs.exists(canonicalTarget))) {
        const stat = yield* fs.lstat(canonicalTarget);
        if (stat.type !== "Directory") return yield* invalid;
        yield* fs.remove(canonicalTarget, { recursive: true, force: true });
      }
    }
    yield* markCleaned(row);
  }, Effect.mapError(failure));

  const registerServiceGroup: VerificationWorkspaceMaterializer["Service"]["registerServiceGroup"] =
    Effect.fn("VerificationWorkspaceMaterializer.registerServiceGroup")(function* (runId, id, pid) {
      yield* Effect.acquireRelease(
        Effect.gen(function* () {
          live.add(id);
          yield* sql`INSERT INTO verification_resource_cleanups (id,run_id,kind,target_path,created_at)
            VALUES (${id},${runId},'service_group',${String(pid)},${DateTime.formatIso(yield* DateTime.now)})`.pipe(
            Effect.mapError(persistence),
            Effect.onError(() => Effect.sync(() => live.delete(id))),
          );
        }),
        () =>
          cleanup({
            id,
            run_id: runId,
            kind: "service_group",
            target_path: String(pid),
            ref_name: null,
          }).pipe(
            Effect.catch(() => Effect.logWarning("Verification service cleanup deferred", { id })),
            Effect.ensuring(Effect.sync(() => live.delete(id))),
          ),
      );
    });

  const registerRunCleanups: VerificationWorkspaceMaterializer["Service"]["registerRunCleanups"] =
    Effect.fn("VerificationWorkspaceMaterializer.registerRunCleanups")(function* (runId, entries) {
      if (!entries.length) return;
      const baseReal = entries.some((entry) => entry.kind === "log_dir")
        ? yield* fs
            .realPath(config.baseDir)
            .pipe(Effect.orElseSucceed(() => path.resolve(config.baseDir)))
        : path.resolve(config.baseDir);
      const now = DateTime.formatIso(yield* DateTime.now);
      for (const entry of entries) {
        const targetPath =
          entry.kind === "log_dir"
            ? (entry.targetPath ?? path.join(baseReal, "verification-logs", runId))
            : entry.targetPath;
        const refName = entry.kind === "git_ref" ? entry.refName : null;
        if (
          entry.kind === "git_ref" &&
          !entry.refName.startsWith("refs/t3/verification/" + runId + "/")
        )
          continue;
        const existing = yield* (
          refName !== null
            ? sql`SELECT 1 FROM verification_resource_cleanups WHERE cleaned_at IS NULL AND run_id = ${runId} AND kind = ${entry.kind} AND target_path = ${targetPath} AND ref_name = ${refName} LIMIT 1`
            : sql`SELECT 1 FROM verification_resource_cleanups WHERE cleaned_at IS NULL AND run_id = ${runId} AND kind = ${entry.kind} AND target_path = ${targetPath} AND ref_name IS NULL LIMIT 1`
        ).pipe(Effect.mapError(persistence));
        if (existing.length > 0) continue;
        const id = yield* random.uuidV4();
        yield* sql`INSERT INTO verification_resource_cleanups (id,run_id,kind,target_path,ref_name,created_at) VALUES (${id},${runId},${entry.kind},${targetPath},${refName},${now})`.pipe(
          Effect.mapError(persistence),
        );
      }
    });

  const reclaimPendingCleanups = Effect.fn(
    "VerificationWorkspaceMaterializer.reclaimPendingCleanups",
  )(function* (runId?: VerificationRunId) {
    const rows = yield* (
      runId
        ? sql<Cleanup>`SELECT id,run_id,kind,target_path,ref_name FROM verification_resource_cleanups WHERE cleaned_at IS NULL AND run_id = ${runId}`
        : sql<Cleanup>`SELECT id,run_id,kind,target_path,ref_name FROM verification_resource_cleanups WHERE cleaned_at IS NULL`
    ).pipe(Effect.mapError(persistence));
    let failed: VerificationError | undefined;
    for (const row of rows.toSorted(
      (a, b) => Number(b.kind === "service_group") - Number(a.kind === "service_group"),
    )) {
      if (live.has(row.id)) continue;
      const outcome = yield* Effect.result(cleanup(row));
      if (outcome._tag === "Failure") {
        failed = outcome.failure;
        if (row.kind !== "track_thread") continue;
        // Deleting a thread queues effects that must finish before the worktree can be removed.
        const retry = Effect.gen(function* () {
          for (const delay of [1, 3, 10, 30, 60]) {
            yield* Effect.sleep(delay * 1000);
            const pending =
              yield* sql`SELECT 1 FROM verification_resource_cleanups WHERE id = ${row.id} AND cleaned_at IS NULL`;
            if (!pending.length || (yield* Effect.result(cleanup(row)))._tag === "Success") return;
          }
        }).pipe(
          Effect.catch(() =>
            Effect.logWarning("Verification cleanup retry deferred", { id: row.id }),
          ),
        );
        yield* FiberMap.run(retries, row.id, retry, { onlyIfMissing: true });
      }
    }
    if (failed) return yield* failed;
  });

  const prepareCheckWorkspace: VerificationWorkspaceMaterializer["Service"]["prepareCheckWorkspace"] =
    Effect.fn("VerificationWorkspaceMaterializer.prepareCheckWorkspace")(function* (
      manifest,
      options,
    ) {
      const snapshots = manifest.repoSnapshots;
      const single = snapshots.length === 1;
      const sources =
        "repositories" in options
          ? options.repositories
          : [{ repoKey: snapshots[0]?.repoKey, cwd: options.cwd, identity: null }];
      if (
        !snapshots.length ||
        sources.length !== snapshots.length ||
        new Set(snapshots.map((s) => s.repoKey)).size !== snapshots.length
      )
        return yield* invalid;
      const worktrees = yield* Effect.forEach(snapshots, (snapshot) =>
        Effect.gen(function* () {
          const source = sources.find((binding) => binding.repoKey === snapshot.repoKey);
          if (!source) return yield* invalid;
          const commonDir = yield* fs.realPath(
            path.resolve(
              source.cwd,
              (yield* git(source.cwd, ["rev-parse", "--git-common-dir"])).trim(),
            ),
          );
          if (source.identity && commonDir !== source.identity.commonDir) return yield* invalid;
          return { snapshot, cwd: source.cwd, commonDir, name: safeName(snapshot.repoKey) };
        }),
      );
      if (
        new Set(worktrees.map((row) => row.commonDir)).size !== worktrees.length ||
        new Set(worktrees.map((row) => row.name.toLowerCase())).size !== worktrees.length
      )
        return yield* invalid;
      const env = worktreeDependencyEnvironment(yield* settings.getSettings, options.projectId);
      const id = yield* random.uuidV4();
      yield* fs.makeDirectory(parent, { recursive: true });
      const canonicalParent = (yield* resolveCanonicalManaged(config.stateDir, [
        "verification",
        "checks",
      ])).canonicalDir;
      const rootDir = path.join(canonicalParent, id);
      // A registered worktree can outlive the executor checkout. Keep its common Git directory for removal.
      const cleanupSpec = single
        ? worktrees[0]!.commonDir
        : encodeWorktrees(worktrees.map(({ commonDir, name }) => ({ commonDir, name })));
      const row = {
        id,
        run_id: options.runId,
        kind: "temp_check_dir",
        target_path: rootDir,
        ref_name: cleanupSpec,
      };
      yield* Effect.acquireRelease(
        Effect.gen(function* () {
          live.add(id);
          yield* sql`INSERT INTO verification_resource_cleanups (id,run_id,kind,target_path,ref_name,created_at) VALUES (${id},${options.runId},'temp_check_dir',${rootDir},${cleanupSpec},${DateTime.formatIso(yield* DateTime.now)})`.pipe(
            Effect.mapError(persistence),
            Effect.onError(() => Effect.sync(() => live.delete(id))),
          );
          return row;
        }),
        (resource) =>
          cleanup(resource).pipe(
            Effect.catch(() =>
              Effect.logWarning("Verification directory cleanup deferred", { id }),
            ),
            Effect.ensuring(Effect.sync(() => live.delete(id))),
          ),
      );
      const repoDirsByKey = new Map<string, string>();
      if (!single) yield* fs.makeDirectory(rootDir, { mode: 0o700 });
      for (const { snapshot, cwd, name } of worktrees) {
        const dir = single ? rootDir : path.join(rootDir, name);
        yield* git(
          cwd,
          [
            "-c",
            "core.sparseCheckout=false",
            "worktree",
            "add",
            "--detach",
            dir,
            snapshot.candidateCommitSha,
          ],
          env,
        );
        const tree = (yield* git(dir, ["write-tree"])).trim();
        const dirty = yield* git(dir, ["status", "--porcelain", "-z", "--untracked-files=all"]);
        if (tree !== snapshot.candidateTreeSha || dirty)
          return yield* new VerificationError({
            code: "execution",
            reasonCode: "candidate_incomplete",
            message: "Verification checkout differs from the candidate.",
          });
        repoDirsByKey.set(snapshot.repoKey, dir);
      }
      return { rootDir, repoDirsByKey };
    }, Effect.mapError(failure));
  return VerificationWorkspaceMaterializer.of({
    prepareCheckWorkspace,
    resolveCheckCwd,
    registerRunCleanups,
    registerServiceGroup,
    reclaimPendingCleanups,
  });
});
export const layer = Layer.effect(VerificationWorkspaceMaterializer, make);
