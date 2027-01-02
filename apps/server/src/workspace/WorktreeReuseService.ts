// oxlint-disable effecttsgo/node-builtin-import -- NodeFSP.rmdir removes empty generated workspace containers safely without deleting non-empty dirs
import * as NodeFSP from "node:fs/promises";
import {
  ProjectId,
  ProviderSessionId,
  ScheduledTaskId,
  type ServerSettings as ServerSettingsValue,
  ThreadId,
  ThreadWorkspaceRevision,
  WorkspaceCheckoutIdentity,
  isBotLaneThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  DISPOSABLE_IGNORED_DIRECTORY_PATTERN,
  makeWorktreeFileInspection,
} from "../vcs/worktreeFileInspection.ts";
import {
  isFilesystemRoot,
  isGeneratedWorkspaceContainer,
  managedWorktreesDirectories,
  resolveWorktreesDirectory,
} from "../worktreesDirectory.ts";
import { sameDirectoryIdentity } from "./directoryIdentity.ts";
import * as WorkspaceRepositoryResolver from "./WorkspaceRepositoryResolver.ts";
import {
  withCheckpointRestoreReservation,
  withWorkspaceLease,
  withWorkspaceLeases,
  workspaceKey,
} from "./workspaceLease.ts";

export type WorktreeReuseOrigin =
  | "bot-launch"
  | "bot-delegation"
  | "bot-triage"
  | "bot-todo"
  | "scheduled-task";

export type WorktreeReuseSkipReason =
  | "disabled"
  | "no_candidate"
  | "busy"
  | "dirty"
  | "ignored_files"
  | "unmerged_changes"
  | "shared_reference"
  | "lease_conflict"
  | "unsupported_workspace"
  | "checkout_failed";

export interface ReusedWorktreeAcquisition {
  readonly worktreePath: string;
  readonly branch: string;
  readonly baseCommit: string;
  readonly sourceThreadId: ThreadId;
  readonly sourcePath: string;
  readonly sameCommit: boolean;
}

export interface AcquireReusableWorktreeInput {
  readonly targetThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly repositoryCwd: string;
  readonly targetBaseRef: string;
  readonly baseRefName?: string | undefined;
  readonly newBranch: string;
  /** Explicit target path (used by WorkspaceProvisioner); null allocates a standard managed path. */
  readonly targetPath: string | null;
  readonly origin: WorktreeReuseOrigin;
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
}

export const WORKTREE_REUSED_CHECKOUT_DETAIL = "Reused idle worktree";

const MAX_CANDIDATE_ROWS = 12;
const MAX_CANDIDATE_INSPECTIONS = 3;
const SETUP_MARKER_FILES = ["setup-done", "setup-failed", "setup-running"] as const;
const IN_PROGRESS_GIT_STATE_FILES = [
  "MERGE_HEAD",
  "REBASE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
  "rebase-merge",
  "rebase-apply",
] as const;

const CandidateThreadPayload = Schema.Struct({
  id: ThreadId,
  projectId: ProjectId,
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  deletedAt: Schema.NullOr(Schema.String),
  archivedAt: Schema.optional(Schema.NullOr(Schema.String)),
  settledAt: Schema.optional(Schema.NullOr(Schema.String)),
  pinnedAt: Schema.optional(Schema.NullOr(Schema.String)),
  settledOverride: Schema.optional(Schema.NullOr(Schema.String)),
  workspace: Schema.optional(ThreadWorkspaceRevision),
  pullRequests: Schema.optional(
    Schema.Array(
      Schema.Struct({
        watch: Schema.optional(Schema.Unknown),
        source: Schema.optional(Schema.String),
        snapshot: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              state: Schema.optional(Schema.String),
            }),
          ),
        ),
      }),
    ),
  ),
});
const decodeCandidateThread = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CandidateThreadPayload),
);

const SessionCwdPayload = Schema.Struct({
  cwd: Schema.String,
});
const decodeSessionCwd = Schema.decodeUnknownEffect(Schema.fromJsonString(SessionCwdPayload));

const SavedResource = Schema.Struct({
  identity: WorkspaceCheckoutIdentity,
  branch: Schema.NullOr(Schema.String),
  commit: Schema.String,
  ref: Schema.String,
  removed: Schema.Boolean,
  restoredIdentity: Schema.optional(WorkspaceCheckoutIdentity),
});
const ManagedWorktreeSnapshot = Schema.Struct({
  id: Schema.String,
  threads: Schema.Array(
    Schema.Struct({
      id: ThreadId,
      workspace: Schema.optional(ThreadWorkspaceRevision),
      restoredWorkspace: Schema.optional(ThreadWorkspaceRevision),
    }),
  ),
  resources: Schema.Array(SavedResource),
});
const encodeManagedWorktreeSnapshot = Schema.encodeEffect(
  Schema.fromJsonString(ManagedWorktreeSnapshot),
);

export class WorktreeReuseService extends Context.Service<
  WorktreeReuseService,
  {
    readonly recordOrigin: (input: {
      readonly threadId: ThreadId;
      readonly origin: WorktreeReuseOrigin;
      readonly projectId: ProjectId;
      readonly scheduledTaskId?: ScheduledTaskId | undefined;
    }) => Effect.Effect<void>;
    readonly getOrigin: (threadId: ThreadId) => Effect.Effect<{
      readonly origin: WorktreeReuseOrigin;
      readonly scheduledTaskId: ScheduledTaskId | null;
    } | null>;
    readonly tryAcquire: (
      input: AcquireReusableWorktreeInput,
    ) => Effect.Effect<ReusedWorktreeAcquisition | null>;
  }
>()("t3/workspace/WorktreeReuseService") {}

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const workingDirectory = yield* HostProcess.WorkingDirectory;
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digester = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const resolver = yield* WorkspaceRepositoryResolver.WorkspaceRepositoryResolver;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const terminals = yield* TerminalManager.TerminalManager;
  const { hiddenTrackedChange, hasSubmoduleFiles, isDisposableIgnoredEntry } =
    yield* makeWorktreeFileInspection;

  // Prevents concurrent launches from queuing on the same candidate path.
  const inFlightSourcePaths = new Set<string>();

  const contains = (root: string, target: string) => {
    const relative = path.relative(root, target);
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  };

  const canonical = (target: string): Effect.Effect<string> => workspaceKey(target);

  const sha256Hex = (value: string) =>
    digester
      .digest(Digest.sha256, new TextEncoder().encode(value))
      .pipe(Effect.map(Hex.encode), Effect.orDie);

  const fingerprint = (value: unknown) => sha256Hex(JSON.stringify(value));

  const managedRootsFor = Effect.fnUntraced(function* (
    settings: Pick<ServerSettingsValue, "worktreesDirectory" | "previousWorktreesDirectories">,
  ) {
    return (yield* Effect.forEach(
      managedWorktreesDirectories(settings, config.worktreesDir, path, home),
      canonical,
    )).filter((root) => !isFilesystemRoot(root, path));
  });

  const allocateLegacyTargetPath = Effect.fn("WorktreeReuseService.allocateLegacyTargetPath")(
    function* (repositoryCwd: string, commonDir: string, branch: string, worktreesSetting: string) {
      const rawParentDir = resolveWorktreesDirectory(
        worktreesSetting,
        config.worktreesDir,
        path,
        home,
      );
      if (rawParentDir === null) return null;
      const parentDir = yield* canonical(rawParentDir);
      const repoName = path.basename(path.resolve(repositoryCwd));
      const hash = yield* sha256Hex(`${commonDir}\0${branch}`);
      let prefix = "";
      for (const character of branch.replace(/\//g, "-")) {
        if (Buffer.byteLength(prefix + character) > 23) break;
        prefix += character;
      }
      const basePath = path.join(parentDir, repoName, `${prefix}-${hash.slice(0, 16)}`);
      let candidate = basePath;
      for (
        let suffix = 2;
        yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false));
        suffix++
      ) {
        candidate = `${basePath}-${suffix}`;
      }
      return yield* canonical(path.resolve(repositoryCwd, candidate));
    },
  );

  const pathMissing = (target: string) =>
    fs.lstat(target).pipe(
      Effect.as(false),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(true),
      ),
      Effect.orElseSucceed(() => false),
    );

  const isDirectoryOccupied = Effect.fnUntraced(function* (directory: string) {
    const targetDir = yield* canonical(directory);
    const openTerminalsOpt = yield* terminals.listMetadata.pipe(Effect.option);
    if (Option.isNone(openTerminalsOpt)) return true;
    for (const terminal of openTerminalsOpt.value) {
      if (terminal.status !== "starting" && terminal.status !== "running") continue;
      const cwds = yield* Effect.forEach(
        [terminal.cwd, ...(terminal.worktreePath ? [terminal.worktreePath] : [])],
        canonical,
      );
      if (cwds.some((cwd) => contains(targetDir, cwd))) return true;
    }
    const sessionRowsOpt = yield* sql<{
      readonly provider_session_id: string;
      readonly payload_json: string;
    }>`
      SELECT provider_session_id, payload_json
      FROM orchestration_v2_projection_provider_sessions
      WHERE status != 'stopped'
    `.pipe(NodeSqliteClient.readOnly, Effect.option);
    if (Option.isNone(sessionRowsOpt)) return true;
    for (const row of sessionRowsOpt.value) {
      const live = yield* sessions
        .isLive(ProviderSessionId.make(row.provider_session_id))
        .pipe(Effect.orElseSucceed(() => true));
      if (!live) continue;
      const parsed = yield* decodeSessionCwd(row.payload_json).pipe(Effect.option);
      if (Option.isNone(parsed)) return true;
      const sessionCwd = yield* canonical(parsed.value.cwd);
      if (contains(targetDir, sessionCwd)) return true;
    }
    return false;
  });

  const recordOrigin: WorktreeReuseService["Service"]["recordOrigin"] = Effect.fn(
    "WorktreeReuseService.recordOrigin",
  )(function* (input) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO worktree_reuse_origins (thread_id, origin, project_id, scheduled_task_id, created_at)
      VALUES (${input.threadId}, ${input.origin}, ${input.projectId}, ${input.scheduledTaskId ?? null}, ${now})
      ON CONFLICT(thread_id) DO NOTHING
    `.pipe(Effect.ignore({ log: true }));
  });

  const getOrigin: WorktreeReuseService["Service"]["getOrigin"] = Effect.fn(
    "WorktreeReuseService.getOrigin",
  )(function* (threadId) {
    const rows = yield* sql<{
      readonly origin: string;
      readonly scheduled_task_id: string | null;
    }>`
      SELECT origin, scheduled_task_id
      FROM worktree_reuse_origins
      WHERE thread_id = ${threadId}
      LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.orElseSucceed(
        (): ReadonlyArray<{
          readonly origin: string;
          readonly scheduled_task_id: string | null;
        }> => [],
      ),
    );
    const row = rows[0];
    if (row === undefined) return null;
    if (
      row.origin !== "bot-launch" &&
      row.origin !== "bot-delegation" &&
      row.origin !== "bot-triage" &&
      row.origin !== "bot-todo" &&
      row.origin !== "scheduled-task"
    ) {
      return null;
    }
    return {
      origin: row.origin,
      scheduledTaskId: row.scheduled_task_id ? ScheduledTaskId.make(row.scheduled_task_id) : null,
    };
  });

  const recoverInterruptedTransfers = Effect.fn("WorktreeReuseService.recoverInterruptedTransfers")(
    function* () {
      const rows = yield* sql<{
        readonly transfer_id: string;
        readonly source_thread_id: string;
        readonly target_thread_id: string;
        readonly source_path: string;
        readonly target_path: string;
        readonly stage: string;
      }>`
        SELECT transfer_id, source_thread_id, target_thread_id, source_path, target_path, stage
        FROM worktree_reuse_transfers
      `.pipe(
        Effect.orElseSucceed(
          (): ReadonlyArray<{
            readonly transfer_id: string;
            readonly source_thread_id: string;
            readonly target_thread_id: string;
            readonly source_path: string;
            readonly target_path: string;
            readonly stage: string;
          }> => [],
        ),
      );
      for (const row of rows) {
        const sourcePath = yield* canonical(row.source_path);
        const targetPath = yield* canonical(row.target_path);
        const sourceExists = yield* fs.exists(sourcePath).pipe(Effect.orElseSucceed(() => false));
        const targetExists = yield* fs.exists(targetPath).pipe(Effect.orElseSucceed(() => false));
        const deleteRow = sql`
          DELETE FROM worktree_reuse_transfers WHERE transfer_id = ${row.transfer_id}
        `.pipe(Effect.ignore);

        if (!sourceExists && !targetExists) {
          yield* deleteRow;
          yield* Effect.logInfo("worktree_reuse_recovered", {
            transferId: row.transfer_id,
            action: "cleared_missing_transfer",
            sourcePath,
            targetPath,
          });
          continue;
        }
        if (sourceExists && !targetExists) {
          yield* deleteRow;
          yield* Effect.logInfo("worktree_reuse_recovered", {
            transferId: row.transfer_id,
            action: "cleared_pre_move_transfer",
            sourcePath,
          });
          continue;
        }
        if (sourceExists && targetExists) {
          yield* deleteRow;
          yield* Effect.logInfo("worktree_reuse_recovered", {
            transferId: row.transfer_id,
            action: "cleared_stale_both_present_transfer",
            sourcePath,
            targetPath,
          });
          continue;
        }

        // !sourceExists && targetExists: crashed after `git worktree move`.
        const targetThread = yield* projections
          .getThreadShell(ThreadId.make(row.target_thread_id))
          .pipe(Effect.orElseSucceed(() => null));
        let targetBound = false;
        if (targetThread !== null) {
          if (
            targetThread.worktreePath !== null &&
            (yield* canonical(targetThread.worktreePath)) === targetPath
          ) {
            targetBound = true;
          } else if (targetThread.workspace !== undefined) {
            for (const resource of targetThread.workspace.resources) {
              if ((yield* canonical(resource.checkoutRoot)) === targetPath) {
                targetBound = true;
                break;
              }
            }
          }
        }
        if (targetBound) {
          yield* deleteRow;
          yield* Effect.logInfo("worktree_reuse_recovered", {
            transferId: row.transfer_id,
            action: "cleared_completed_transfer",
            targetPath,
          });
          continue;
        }

        // Target thread never bound: if still on source thread's branch, move back to sourcePath.
        const sourceThread = yield* projections
          .getThreadShell(ThreadId.make(row.source_thread_id))
          .pipe(Effect.orElseSucceed(() => null));
        const targetIdentity = yield* resolver.inspect(targetPath).pipe(Effect.option);
        const currentBranch = yield* git
          .execute({
            operation: "WorktreeReuseService.recoverReadBranch",
            cwd: targetPath,
            args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
            allowNonZeroExit: true,
          })
          .pipe(
            Effect.map((res) => (res.exitCode === 0 ? res.stdout.trim() : null)),
            Effect.orElseSucceed(() => null),
          );
        const sourceBranch = sourceThread?.branch ?? null;
        if (
          Option.isSome(targetIdentity) &&
          sourceBranch !== null &&
          currentBranch === sourceBranch
        ) {
          const commonDir = yield* canonical(targetIdentity.value.commonDir);
          yield* fs
            .makeDirectory(path.dirname(sourcePath), { recursive: true })
            .pipe(Effect.ignore);
          yield* git.stopWorktreeIndexRefresh(targetPath).pipe(Effect.ignore);
          const movedBack = yield* withWorkspaceLease(
            commonDir,
            git
              .execute({
                operation: "WorktreeReuseService.recoverMoveBack",
                cwd: commonDir,
                args: ["--git-dir", commonDir, "worktree", "move", "--", targetPath, sourcePath],
              })
              .pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              ),
          );
          if (movedBack) {
            const groupId = yield* fingerprint([sourcePath]);
            yield* sql`DELETE FROM managed_worktree_snapshots WHERE group_id = ${groupId}`.pipe(
              Effect.ignore,
            );
            yield* deleteRow;
            yield* Effect.logInfo("worktree_reuse_recovered", {
              transferId: row.transfer_id,
              action: "rolled_back_interrupted_move",
              sourcePath,
              targetPath,
            });
            continue;
          }
        }

        // Clear the stale marker so normal cleanup/restore is never permanently wedged.
        yield* deleteRow;
        yield* Effect.logWarning("worktree_reuse_recovered", {
          transferId: row.transfer_id,
          action: "cleared_abandoned_transfer",
          sourcePath,
          targetPath,
        });
      }
    },
  );

  yield* recoverInterruptedTransfers().pipe(Effect.ignore({ log: true }));

  const removeEmptyWorkspaceContainer = Effect.fnUntraced(function* (
    sourcePath: string,
    managedRoots: ReadonlyArray<string>,
  ) {
    const parent = path.dirname(sourcePath);
    if (
      !isGeneratedWorkspaceContainer(path.basename(parent)) ||
      !managedRoots.includes(path.dirname(parent))
    ) {
      return;
    }
    const entries = yield* fs.readDirectory(parent).pipe(Effect.orElseSucceed(() => null));
    if (entries === null || !entries.every((name) => name === ".DS_Store")) return;
    if (yield* isDirectoryOccupied(parent)) return;
    if (entries.includes(".DS_Store")) {
      const dsStore = path.join(parent, ".DS_Store");
      const stat = yield* fs.lstat(dsStore).pipe(Effect.orElseSucceed(() => null));
      if (stat?.type === "File") {
        yield* fs.remove(dsStore).pipe(Effect.ignore);
      }
    }
    yield* Effect.tryPromise({
      try: () => NodeFSP.rmdir(parent),
      catch: () => undefined,
    }).pipe(Effect.ignore);
  });

  const isSourceCommitReachable = Effect.fn("WorktreeReuseService.isSourceCommitReachable")(
    function* (sourcePath: string, sourceHead: string, targetBaseCommit: string) {
      const remotesResult = yield* git
        .execute({
          operation: "WorktreeReuseService.listRemotes",
          cwd: sourcePath,
          args: ["remote"],
          allowNonZeroExit: true,
          routine: true,
        })
        .pipe(Effect.option);
      if (Option.isNone(remotesResult) || remotesResult.value.exitCode !== 0) return false;
      const remotes = remotesResult.value.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const revListArgs =
        remotes.length > 0
          ? ["rev-list", "--max-count=1", sourceHead, "--not", "--remotes"]
          : ["rev-list", "--max-count=1", sourceHead, "--not", targetBaseCommit];
      if (remotes.length === 0) {
        for (const fallbackRef of ["refs/heads/main", "refs/heads/master"]) {
          const exists = yield* git
            .execute({
              operation: "WorktreeReuseService.checkFallbackRef",
              cwd: sourcePath,
              args: ["rev-parse", "--verify", "--quiet", `${fallbackRef}^{commit}`],
              allowNonZeroExit: true,
              routine: true,
            })
            .pipe(
              Effect.map((res) => res.exitCode === 0),
              Effect.orElseSucceed(() => false),
            );
          if (exists) revListArgs.push(fallbackRef);
        }
      }
      const check = yield* git
        .execute({
          operation: "WorktreeReuseService.checkReachable",
          cwd: sourcePath,
          args: revListArgs,
          env: { LC_ALL: "C" },
          allowNonZeroExit: true,
          routine: true,
        })
        .pipe(Effect.option);
      if (Option.isNone(check) || check.value.exitCode !== 0) return false;
      return check.value.stdout.trim() === "";
    },
  );

  const inspectCandidate = Effect.fn("WorktreeReuseService.inspectCandidate")(function* (input: {
    readonly sourceThreadId: ThreadId;
    readonly sourcePath: string;
    readonly targetThreadId: ThreadId;
    readonly targetPath: string;
    readonly targetCommonDirIdentity: WorkspaceCheckoutIdentity["commonDirIdentity"];
    readonly targetBaseCommit: string;
    readonly managedRoots: ReadonlyArray<string>;
    readonly serverDirectory: string;
  }): Effect.fn.Return<
    | { readonly ok: false; readonly reason: WorktreeReuseSkipReason }
    | {
        readonly ok: true;
        readonly thread: typeof CandidateThreadPayload.Type;
        readonly identity: WorkspaceCheckoutIdentity;
        readonly sourceHead: string;
        readonly sourceBranch: string;
      }
  > {
    const {
      sourceThreadId,
      sourcePath,
      targetPath,
      targetCommonDirIdentity,
      targetBaseCommit,
      managedRoots,
      serverDirectory,
    } = input;

    if (contains(sourcePath, serverDirectory)) {
      return { ok: false, reason: "busy" };
    }
    if (!managedRoots.some((root) => root !== sourcePath && contains(root, sourcePath))) {
      return { ok: false, reason: "unsupported_workspace" };
    }

    const activeTransfersOpt = yield* sql<{
      readonly source_path: string;
      readonly target_path: string;
    }>`SELECT source_path, target_path FROM worktree_reuse_transfers`.pipe(
      NodeSqliteClient.readOnly,
      Effect.option,
    );
    if (Option.isNone(activeTransfersOpt)) {
      return { ok: false, reason: "lease_conflict" };
    }
    for (const transfer of activeTransfersOpt.value) {
      const transferSource = yield* canonical(transfer.source_path);
      const transferTarget = yield* canonical(transfer.target_path);
      if (
        contains(sourcePath, transferSource) ||
        contains(transferSource, sourcePath) ||
        contains(sourcePath, transferTarget) ||
        contains(transferTarget, sourcePath) ||
        contains(targetPath, transferTarget) ||
        contains(transferTarget, targetPath)
      ) {
        return { ok: false, reason: "lease_conflict" };
      }
    }

    const threadRowsOpt = yield* sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_threads
      WHERE thread_id = ${sourceThreadId} AND deleted_at IS NULL
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly, Effect.option);
    if (Option.isNone(threadRowsOpt)) return { ok: false, reason: "busy" };
    const threadRow = threadRowsOpt.value[0];
    if (threadRow === undefined) return { ok: false, reason: "busy" };
    const decoded = yield* decodeCandidateThread(threadRow.payload_json).pipe(Effect.option);
    if (Option.isNone(decoded)) return { ok: false, reason: "unsupported_workspace" };
    const thread = decoded.value;
    if (
      thread.deletedAt !== null ||
      (thread.settledAt == null && thread.archivedAt == null) ||
      thread.pinnedAt != null ||
      thread.settledOverride === "active"
    ) {
      return { ok: false, reason: "busy" };
    }
    if (thread.workspace !== undefined) {
      if (
        thread.workspace.resources.length !== 1 ||
        thread.workspace.resources[0]!.ownership !== "managed"
      ) {
        return { ok: false, reason: "unsupported_workspace" };
      }
      const resourceCanonical = yield* canonical(thread.workspace.resources[0]!.checkoutRoot);
      if (resourceCanonical !== sourcePath) {
        return { ok: false, reason: "unsupported_workspace" };
      }
    } else if (thread.worktreePath === null) {
      return { ok: false, reason: "unsupported_workspace" };
    } else if ((yield* canonical(thread.worktreePath)) !== sourcePath) {
      return { ok: false, reason: "unsupported_workspace" };
    }

    if (
      thread.pullRequests?.some(
        (link) =>
          (link.watch !== undefined && link.source !== "stack-dismissed") ||
          link.snapshot?.state === "open",
      )
    ) {
      return { ok: false, reason: "unmerged_changes" };
    }

    // Fail-closed check for active runs, requests, restores, bound scheduled tasks, and verification owners.
    const busyChecksOpt = yield* sql<{ readonly kind: string }>`
      WITH protected_runs AS (
        SELECT id FROM verification_runs WHERE (
          status IN ('queued','preparing','agent_running','checkpoint_wait','checking','reviewing','finalizing','paused','stopping')
          OR (
            status = 'passed'
            AND EXISTS (
              SELECT 1 FROM work_items w
              WHERE w.id = verification_runs.work_item_id
                AND CASE WHEN json_valid(w.item_json)
                  THEN json_extract(w.item_json, '$.status') = 'in_review'
                    AND COALESCE(json_extract(w.item_json, '$.archived'), 0) = 0
                    AND json_extract(w.item_json, '$.submission.verificationEvidence.runId') = verification_runs.id
                  ELSE 0 END
            )
          )
        )
      )
      SELECT 'run' AS kind FROM orchestration_v2_projection_runs
        WHERE thread_id = ${sourceThreadId}
          AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
      UNION ALL
      SELECT 'request' AS kind FROM orchestration_v2_projection_runtime_requests
        WHERE thread_id = ${sourceThreadId} AND status = 'pending'
      UNION ALL
      SELECT 'restore' AS kind FROM workspace_restores
        WHERE thread_id = ${sourceThreadId} AND stage != 'complete'
      UNION ALL
      SELECT 'scheduled_bound' AS kind FROM scheduled_tasks
        WHERE thread_id = ${sourceThreadId}
      UNION ALL
      SELECT 'verification' AS kind FROM verification_runs
        WHERE executor_thread_id = ${sourceThreadId} AND id IN (SELECT id FROM protected_runs)
      UNION ALL
      SELECT 'verification_track' AS kind FROM verification_parallel_tracks
        WHERE thread_id = ${sourceThreadId} AND run_id IN (SELECT id FROM protected_runs)
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly, Effect.option);
    if (Option.isNone(busyChecksOpt) || busyChecksOpt.value.length > 0) {
      return { ok: false, reason: "busy" };
    }

    // Fail-closed check for in-flight workspace preparations referencing sourcePath or carryCheckoutRoot.
    const prepPathsOpt = yield* sql<{
      readonly target_path: string | null;
      readonly carry_path: string | null;
    }>`
      SELECT
        json_extract(r.value, '$.path') AS target_path,
        json_extract(r.value, '$.carryCheckoutRoot') AS carry_path
      FROM workspace_preparations p, json_each(p.payload_json, '$.resources') r
      WHERE json_valid(p.payload_json) = 1
    `.pipe(NodeSqliteClient.readOnly, Effect.option);
    if (Option.isNone(prepPathsOpt)) return { ok: false, reason: "busy" };
    for (const row of prepPathsOpt.value) {
      for (const candidatePath of [row.target_path, row.carry_path]) {
        if (!candidatePath) continue;
        const resolved = yield* canonical(candidatePath);
        if (contains(sourcePath, resolved) || contains(resolved, sourcePath)) {
          return { ok: false, reason: "busy" };
        }
      }
    }

    const shellOpt = yield* projections.getThreadShell(sourceThreadId).pipe(Effect.option);
    if (Option.isNone(shellOpt)) {
      return { ok: false, reason: "busy" };
    }
    if ((shellOpt.value?.pendingBackgroundTasks?.length ?? 0) > 0) {
      return { ok: false, reason: "busy" };
    }

    // Canonical shared-reference checks across all other threads (including deleted multi-path groups)
    // and checkpoint scopes of non-deleted threads.
    const otherThreadPathsOpt = yield* sql<{
      readonly thread_id: string;
      readonly is_deleted: number;
      readonly ref_path: string | null;
    }>`
      SELECT thread_id, CASE WHEN deleted_at IS NULL THEN 0 ELSE 1 END AS is_deleted,
        json_extract(payload_json, '$.worktreePath') AS ref_path
      FROM orchestration_v2_projection_threads
      WHERE thread_id != ${sourceThreadId}
        AND json_valid(payload_json) = 1
        AND json_type(payload_json, '$.worktreePath') = 'text'
      UNION ALL
      SELECT thread_id, CASE WHEN deleted_at IS NULL THEN 0 ELSE 1 END AS is_deleted,
        json_extract(payload_json, '$.projectWorkspaceRoot') AS ref_path
      FROM orchestration_v2_projection_threads
      WHERE thread_id != ${sourceThreadId}
        AND deleted_at IS NULL
        AND json_valid(payload_json) = 1
        AND json_type(payload_json, '$.projectWorkspaceRoot') = 'text'
      UNION ALL
      SELECT t.thread_id, CASE WHEN t.deleted_at IS NULL THEN 0 ELSE 1 END AS is_deleted,
        json_extract(r.value, '$.checkoutRoot') AS ref_path
      FROM orchestration_v2_projection_threads t,
        json_each(t.payload_json, '$.workspace.resources') r
      WHERE t.thread_id != ${sourceThreadId}
        AND json_valid(t.payload_json) = 1
        AND json_type(t.payload_json, '$.workspace.resources') = 'array'
        AND json_type(r.value, '$.checkoutRoot') = 'text'
      UNION ALL
      SELECT s.thread_id, 0 AS is_deleted,
        json_extract(s.payload_json, '$.cwd') AS ref_path
      FROM orchestration_v2_projection_checkpoint_scopes s
      JOIN orchestration_v2_projection_threads t ON t.thread_id = s.thread_id
      WHERE t.thread_id != ${sourceThreadId}
        AND t.deleted_at IS NULL
        AND json_valid(s.payload_json) = 1
        AND json_type(s.payload_json, '$.cwd') = 'text'
      UNION ALL
      SELECT s.thread_id, 0 AS is_deleted,
        json_extract(r.value, '$.checkoutRoot') AS ref_path
      FROM orchestration_v2_projection_checkpoint_scopes s
      JOIN orchestration_v2_projection_threads t ON t.thread_id = s.thread_id,
        json_each(s.payload_json, '$.workspace.resources') r
      WHERE t.thread_id != ${sourceThreadId}
        AND t.deleted_at IS NULL
        AND json_valid(s.payload_json) = 1
        AND json_type(s.payload_json, '$.workspace.resources') = 'array'
        AND json_type(r.value, '$.checkoutRoot') = 'text'
    `.pipe(NodeSqliteClient.readOnly, Effect.option);
    if (Option.isNone(otherThreadPathsOpt)) {
      return { ok: false, reason: "shared_reference" };
    }
    for (const row of otherThreadPathsOpt.value) {
      if (!row.ref_path) continue;
      const resolved = yield* canonical(row.ref_path);
      if (contains(sourcePath, resolved) || contains(resolved, sourcePath)) {
        return { ok: false, reason: "shared_reference" };
      }
    }

    const projectRowsOpt = yield* sql<{ readonly source_path: string }>`
      SELECT workspace_root AS source_path FROM projection_projects WHERE deleted_at IS NULL
      UNION
      SELECT json_extract(r.value, '$.sourcePath') AS source_path
      FROM projection_projects p, json_each(p.workspace_config_json, '$.roots') r
      WHERE p.deleted_at IS NULL AND p.workspace_config_json IS NOT NULL
    `.pipe(NodeSqliteClient.readOnly, Effect.option);
    if (Option.isNone(projectRowsOpt)) {
      return { ok: false, reason: "shared_reference" };
    }
    for (const row of projectRowsOpt.value) {
      if (!row.source_path) continue;
      const resolvedProjectPath = yield* canonical(row.source_path);
      if (contains(sourcePath, resolvedProjectPath) || contains(resolvedProjectPath, sourcePath)) {
        return { ok: false, reason: "shared_reference" };
      }
    }

    if (yield* isDirectoryOccupied(sourcePath)) {
      return { ok: false, reason: "busy" };
    }

    // Verify filesystem & Git linked worktree identity.
    const realSource = yield* fs.realPath(sourcePath).pipe(Effect.orElseSucceed(() => null));
    if (realSource === null || realSource !== sourcePath) {
      return { ok: false, reason: "unsupported_workspace" };
    }
    const dotGitStat = yield* fs
      .lstat(path.join(sourcePath, ".git"))
      .pipe(Effect.orElseSucceed(() => null));
    if (dotGitStat === null || dotGitStat.type !== "File") {
      return { ok: false, reason: "unsupported_workspace" };
    }
    const identityOpt = yield* resolver.inspect(sourcePath).pipe(Effect.option);
    if (Option.isNone(identityOpt)) {
      return { ok: false, reason: "unsupported_workspace" };
    }
    const identity = identityOpt.value;
    if (
      identity.checkoutRoot !== sourcePath ||
      identity.gitDir === identity.commonDir ||
      !sameDirectoryIdentity(identity.commonDirIdentity, targetCommonDirIdentity, platform)
    ) {
      return { ok: false, reason: "unsupported_workspace" };
    }
    if (
      yield* fs.exists(path.join(identity.gitDir, "locked")).pipe(Effect.orElseSucceed(() => true))
    ) {
      return { ok: false, reason: "busy" };
    }
    for (const stateFile of IN_PROGRESS_GIT_STATE_FILES) {
      if (
        yield* fs
          .exists(path.join(identity.gitDir, stateFile))
          .pipe(Effect.orElseSucceed(() => true))
      ) {
        return { ok: false, reason: "dirty" };
      }
    }
    const sparse = yield* git
      .execute({
        operation: "WorktreeReuseService.checkSparse",
        cwd: sourcePath,
        args: ["config", "--bool", "--get", "core.sparseCheckout"],
        allowNonZeroExit: true,
        routine: true,
      })
      .pipe(
        Effect.map((res) => res.exitCode === 0 && res.stdout.trim() === "true"),
        Effect.orElseSucceed(() => true),
      );
    if (sparse) {
      return { ok: false, reason: "unsupported_workspace" };
    }
    const submodules = yield* hasSubmoduleFiles(identity).pipe(Effect.orElseSucceed(() => true));
    if (submodules) {
      return { ok: false, reason: "unsupported_workspace" };
    }

    // Require an attached branch (not detached HEAD) and read exact HEAD commit.
    const headRefResult = yield* git
      .execute({
        operation: "WorktreeReuseService.readHead",
        cwd: sourcePath,
        args: ["rev-parse", "HEAD^{commit}", "--symbolic-full-name", "HEAD"],
        allowNonZeroExit: true,
        routine: true,
      })
      .pipe(Effect.option);
    if (Option.isNone(headRefResult) || headRefResult.value.exitCode !== 0) {
      return { ok: false, reason: "dirty" };
    }
    const headLines = headRefResult.value.stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (headLines.length !== 2 || !headLines[1]!.startsWith("refs/heads/")) {
      return { ok: false, reason: "dirty" };
    }
    const sourceHead = headLines[0]!;
    const sourceBranch = headLines[1]!.slice("refs/heads/".length);

    // Check working tree cleanliness: allow only disposable tool-owned ignored entries,
    // rejecting arbitrary ignored symlinks (e.g. `.env -> ../../prod.env`) and hidden tracked edits.
    const statusResult = yield* git
      .execute({
        operation: "WorktreeReuseService.status",
        cwd: sourcePath,
        args: [
          "--no-optional-locks",
          "status",
          "--porcelain",
          "-z",
          "--no-renames",
          "--untracked-files=normal",
          "--ignored",
          "--ignore-submodules=none",
        ],
        appendTruncationMarker: true,
        routine: true,
      })
      .pipe(Effect.option);
    if (Option.isNone(statusResult) || statusResult.value.stdoutTruncated) {
      return { ok: false, reason: "dirty" };
    }
    const entries = statusResult.value.stdout.split("\0").filter(Boolean);
    for (const entry of entries) {
      if (entry.startsWith("!! ")) {
        const relEntry = entry.slice(3);
        const normalized = relEntry.replace(/\/+$/, "");
        if (normalized === "") return { ok: false, reason: "ignored_files" };
        const entryStat = yield* fs
          .lstat(path.join(sourcePath, normalized))
          .pipe(Effect.orElseSucceed(() => null));
        if (entryStat === null) return { ok: false, reason: "ignored_files" };
        if (
          entryStat.type === "SymbolicLink" &&
          !DISPOSABLE_IGNORED_DIRECTORY_PATTERN.test(relEntry)
        ) {
          return { ok: false, reason: "ignored_files" };
        }
        const disposable = yield* isDisposableIgnoredEntry(sourcePath, relEntry).pipe(
          Effect.orElseSucceed(() => false),
        );
        if (!disposable) {
          return { ok: false, reason: "ignored_files" };
        }
        continue;
      }
      return { ok: false, reason: "dirty" };
    }

    const hiddenChange = yield* hiddenTrackedChange(sourcePath).pipe(
      Effect.orElseSucceed(() => "hidden tracked check failed"),
    );
    if (hiddenChange !== null) {
      return { ok: false, reason: "dirty" };
    }

    const reachable = yield* isSourceCommitReachable(sourcePath, sourceHead, targetBaseCommit);
    if (!reachable) {
      return { ok: false, reason: "unmerged_changes" };
    }

    return { ok: true, thread, identity, sourceHead, sourceBranch };
  });

  const preserveSourceRecovery = Effect.fn("WorktreeReuseService.preserveSourceRecovery")(
    function* (input: {
      readonly thread: typeof CandidateThreadPayload.Type;
      readonly identity: WorkspaceCheckoutIdentity;
      readonly sourceHead: string;
      readonly sourceBranch: string;
      readonly commonDir: string;
    }) {
      const { thread, identity, sourceHead, sourceBranch, commonDir } = input;
      if (thread.workspace !== undefined) {
        const groupId = yield* fingerprint([identity.checkoutRoot]);
        const cleanupRef = `refs/t3/worktree-cleanup/${groupId}/0`;
        const previousSnapshotRows = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM managed_worktree_snapshots WHERE group_id = ${groupId} LIMIT 1
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.orElseSucceed(() => []),
        );
        yield* withWorkspaceLease(
          commonDir,
          git.execute({
            operation: "WorktreeReuseService.retainCleanupRef",
            cwd: identity.checkoutRoot,
            args: ["update-ref", cleanupRef, sourceHead],
          }),
        );
        const snapshotPayload = yield* encodeManagedWorktreeSnapshot({
          id: groupId,
          threads: [{ id: thread.id, workspace: thread.workspace }],
          resources: [
            {
              identity,
              branch: sourceBranch,
              commit: sourceHead,
              ref: cleanupRef,
              removed: true,
            },
          ],
        });
        yield* sql`
          INSERT INTO managed_worktree_snapshots (group_id, payload_json)
          VALUES (${groupId}, ${snapshotPayload})
          ON CONFLICT(group_id) DO UPDATE SET payload_json = excluded.payload_json
        `;
        return {
          rollback: Effect.gen(function* () {
            if (previousSnapshotRows[0] !== undefined) {
              yield* sql`
                INSERT INTO managed_worktree_snapshots (group_id, payload_json)
                VALUES (${groupId}, ${previousSnapshotRows[0].payload_json})
                ON CONFLICT(group_id) DO UPDATE SET payload_json = excluded.payload_json
              `.pipe(Effect.ignore);
            } else {
              yield* sql`DELETE FROM managed_worktree_snapshots WHERE group_id = ${groupId}`.pipe(
                Effect.ignore,
              );
              yield* withWorkspaceLease(
                commonDir,
                git
                  .execute({
                    operation: "WorktreeReuseService.rollbackCleanupRef",
                    cwd: commonDir,
                    args: ["--git-dir", commonDir, "update-ref", "-d", cleanupRef],
                    allowNonZeroExit: true,
                  })
                  .pipe(Effect.ignore),
              );
            }
          }),
        };
      }

      // Legacy single-repo thread: keep refs/heads/<sourceBranch> intact; if HEAD's branch
      // differs from thread.branch, save a recovery ref using GitVcsDriverCore's exact 64-char prefix.
      if (thread.branch === null || thread.branch === sourceBranch) {
        return { rollback: Effect.void };
      }
      const key = yield* sha256Hex(yield* workspaceKey(identity.checkoutRoot));
      const prefix = `refs/t3/removed-worktrees/${key}/`;
      const savedRef = `${prefix}heads/${sourceBranch}`;
      const existingSaved = yield* git
        .findSavedWorktreeHead({ cwd: identity.checkoutRoot, path: identity.checkoutRoot })
        .pipe(Effect.orElseSucceed(() => null));
      if (existingSaved !== null) {
        yield* git
          .forgetWorktreeHead({ cwd: identity.checkoutRoot, saved: existingSaved })
          .pipe(Effect.ignore);
      }
      yield* withWorkspaceLease(
        commonDir,
        git.execute({
          operation: "WorktreeReuseService.retainLegacyHead",
          cwd: identity.checkoutRoot,
          args: ["-c", "core.hooksPath=/dev/null", "update-ref", savedRef, sourceHead],
        }),
      );
      return {
        rollback: withWorkspaceLease(
          commonDir,
          git
            .execute({
              operation: "WorktreeReuseService.rollbackLegacyHead",
              cwd: commonDir,
              args: ["--git-dir", commonDir, "update-ref", "-d", savedRef],
              allowNonZeroExit: true,
            })
            .pipe(Effect.ignore),
        ),
      };
    },
  );

  const writeNewBranchMetadata = Effect.fnUntraced(function* (input: {
    readonly repositoryCwd: string;
    readonly commonDir: string;
    readonly branch: string;
    readonly startSha: string;
    readonly baseRefName?: string | undefined;
  }) {
    yield* withWorkspaceLease(
      input.commonDir,
      Effect.gen(function* () {
        yield* git
          .execute({
            operation: "WorktreeReuseService.writeStartSha",
            cwd: input.repositoryCwd,
            args: ["config", `branch.${input.branch}.t3-worktree-start-sha`, input.startSha],
            allowNonZeroExit: true,
          })
          .pipe(Effect.ignore);
        const baseRef = input.baseRefName?.trim();
        if (!baseRef || baseRef === "HEAD" || baseRef === input.startSha) return;
        const mergeBaseBranch = baseRef.startsWith("refs/remotes/")
          ? baseRef.replace(/^refs\/remotes\/[^/]+\//, "")
          : baseRef.startsWith("refs/heads/")
            ? baseRef.slice("refs/heads/".length)
            : baseRef;
        if (mergeBaseBranch.length > 0 && !mergeBaseBranch.startsWith("-")) {
          yield* git
            .execute({
              operation: "WorktreeReuseService.writeMergeBase",
              cwd: input.repositoryCwd,
              args: ["config", `branch.${input.branch}.t3-merge-base`, mergeBaseBranch],
              allowNonZeroExit: true,
            })
            .pipe(Effect.ignore);
        }
        if (baseRef.startsWith("refs/remotes/")) {
          yield* git
            .execute({
              operation: "WorktreeReuseService.writeMergeBaseRef",
              cwd: input.repositoryCwd,
              args: ["config", `branch.${input.branch}.t3-merge-base-ref`, baseRef],
              allowNonZeroExit: true,
            })
            .pipe(Effect.ignore);
        }
      }),
    );
  });

  const tryAcquire: WorktreeReuseService["Service"]["tryAcquire"] = Effect.fn(
    "WorktreeReuseService.tryAcquire",
  )(function* (input) {
    const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null || settings.botWorktreeReuse !== true) {
      return null;
    }
    if (input.newBranch.trim().length === 0 || input.newBranch.startsWith("-")) {
      return null;
    }

    yield* Effect.logDebug("worktree_reuse_attempted", {
      targetThreadId: input.targetThreadId,
      projectId: input.projectId,
      origin: input.origin,
      scheduledTaskId: input.scheduledTaskId ?? null,
    });

    const targetRepoIdentity = yield* resolver
      .inspect(input.repositoryCwd)
      .pipe(Effect.orElseSucceed(() => null));
    if (targetRepoIdentity === null) {
      yield* Effect.logDebug("worktree_reuse_skipped", {
        targetThreadId: input.targetThreadId,
        reason: "unsupported_workspace",
      });
      return null;
    }

    const baseCommitResult = yield* git
      .execute({
        operation: "WorktreeReuseService.resolveTargetBase",
        cwd: input.repositoryCwd,
        args: [
          "rev-parse",
          "--verify",
          "--quiet",
          "--end-of-options",
          `${input.targetBaseRef}^{commit}`,
        ],
        allowNonZeroExit: true,
        routine: true,
      })
      .pipe(Effect.option);
    if (
      Option.isNone(baseCommitResult) ||
      baseCommitResult.value.exitCode !== 0 ||
      baseCommitResult.value.stdout.trim().length === 0
    ) {
      return null;
    }
    const targetBaseCommit = baseCommitResult.value.stdout.trim();

    // Legacy path skips `git.createWorktree`'s submodule init; fall back to normal creation when target has `.gitmodules`.
    if (input.targetPath === null) {
      const hasGitmodules = yield* git
        .execute({
          operation: "WorktreeReuseService.checkTargetGitmodules",
          cwd: input.repositoryCwd,
          args: ["ls-tree", "--name-only", targetBaseCommit, "--", ".gitmodules"],
          allowNonZeroExit: true,
          routine: true,
        })
        .pipe(
          Effect.map((res) => res.exitCode === 0 && res.stdout.trim().length > 0),
          Effect.orElseSucceed(() => true),
        );
      if (hasGitmodules) {
        return null;
      }
    }

    const targetCommonDir = yield* canonical(targetRepoIdentity.commonDir);
    const managedRoots = yield* managedRootsFor(settings);
    const serverDirectory = yield* canonical(workingDirectory);

    const botThreadId = settings.botThreadId;
    const candidateRows = yield* sql<{
      readonly thread_id: string;
      readonly worktree_path: string;
      readonly same_task: number;
    }>`
      SELECT
        t.thread_id,
        CASE
          WHEN json_type(t.payload_json, '$.workspace.resources') = 'array'
            AND json_array_length(t.payload_json, '$.workspace.resources') = 1
            AND json_extract(t.payload_json, '$.workspace.resources[0].ownership') = 'managed'
          THEN json_extract(t.payload_json, '$.workspace.resources[0].checkoutRoot')
          WHEN json_type(t.payload_json, '$.workspace') IS NULL
            AND json_type(t.payload_json, '$.worktreePath') = 'text'
          THEN json_extract(t.payload_json, '$.worktreePath')
          ELSE NULL
        END AS worktree_path,
        CASE
          WHEN ${input.scheduledTaskId ?? null} IS NOT NULL
            AND o.scheduled_task_id = ${input.scheduledTaskId ?? null}
          THEN 1
          ELSE 0
        END AS same_task
      FROM orchestration_v2_projection_threads t
      LEFT JOIN worktree_reuse_origins o ON o.thread_id = t.thread_id
      WHERE t.project_id = ${input.projectId}
        AND t.deleted_at IS NULL
        AND t.thread_id != ${input.targetThreadId}
        AND (${botThreadId} IS NULL OR t.thread_id != ${botThreadId})
        AND t.thread_id NOT LIKE 'bot-lane:%'
        AND NOT EXISTS (SELECT 1 FROM scheduled_tasks st WHERE st.thread_id = t.thread_id)
        AND json_valid(t.payload_json) = 1
        AND (
          json_extract(t.payload_json, '$.settledAt') IS NOT NULL
          OR json_extract(t.payload_json, '$.archivedAt') IS NOT NULL
        )
        AND json_extract(t.payload_json, '$.pinnedAt') IS NULL
        AND COALESCE(json_extract(t.payload_json, '$.settledOverride'), '') != 'active'
        AND (
          o.thread_id IS NOT NULL
          OR (
            json_extract(t.payload_json, '$.createdBy') = 'agent'
            AND (
              (${botThreadId} IS NOT NULL AND json_extract(t.payload_json, '$.lineage.parentThreadId') = ${botThreadId})
              OR json_extract(t.payload_json, '$.lineage.parentThreadId') LIKE 'bot-lane:%'
            )
          )
        )
      ORDER BY same_task DESC, t.updated_at DESC
      LIMIT ${MAX_CANDIDATE_ROWS}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.orElseSucceed(
        (): ReadonlyArray<{
          readonly thread_id: string;
          readonly worktree_path: string;
          readonly same_task: number;
        }> => [],
      ),
    );

    const eligibleRows = candidateRows.filter(
      (row) => typeof row.worktree_path === "string" && row.worktree_path.trim().length > 0,
    );
    if (eligibleRows.length === 0) {
      yield* Effect.logDebug("worktree_reuse_skipped", {
        targetThreadId: input.targetThreadId,
        projectId: input.projectId,
        reason: "no_candidate",
      });
      return null;
    }

    const explicitTargetPath =
      input.targetPath !== null ? yield* canonical(path.resolve(input.targetPath)) : null;

    let inspectedCount = 0;
    let lastSkipReason: WorktreeReuseSkipReason = "no_candidate";
    const seenPaths = new Set<string>();

    for (const row of eligibleRows) {
      if (inspectedCount >= MAX_CANDIDATE_INSPECTIONS) break;
      const sourceThreadId = ThreadId.make(row.thread_id);
      if (isBotLaneThreadId(sourceThreadId)) continue;
      const exists = yield* fs.exists(row.worktree_path).pipe(Effect.orElseSucceed(() => false));
      if (!exists) continue;
      const sourcePath = yield* canonical(row.worktree_path);
      if (seenPaths.has(sourcePath)) continue;
      seenPaths.add(sourcePath);

      if (inFlightSourcePaths.has(sourcePath)) {
        lastSkipReason = "lease_conflict";
        continue;
      }

      const allocatedTargetPath =
        explicitTargetPath ??
        (yield* allocateLegacyTargetPath(
          input.repositoryCwd,
          targetCommonDir,
          input.newBranch,
          settings.worktreesDirectory,
        ));
      if (allocatedTargetPath === null) {
        return null;
      }

      inspectedCount += 1;
      inFlightSourcePaths.add(sourcePath);
      const attemptResult = yield* Effect.ensuring(
        // Match ManagedWorktrees/WorkspaceCleanup/CheckpointRollback lock order:
        // checkpoint restore reservation -> checkout:* leases -> path leases.
        withCheckpointRestoreReservation(
          fs,
          path,
          sourcePath,
          withWorkspaceLeases(
            [`checkout:${sourcePath}`, `checkout:${allocatedTargetPath}`],
            withWorkspaceLeases(
              [sourcePath, allocatedTargetPath],
              Effect.gen(function* () {
                const inspected = yield* inspectCandidate({
                  sourceThreadId,
                  sourcePath,
                  targetThreadId: input.targetThreadId,
                  targetPath: allocatedTargetPath,
                  targetCommonDirIdentity: targetRepoIdentity.commonDirIdentity,
                  targetBaseCommit,
                  managedRoots,
                  serverDirectory,
                });
                if (!inspected.ok) {
                  return { ok: false as const, reason: inspected.reason };
                }
                if (!(yield* pathMissing(allocatedTargetPath))) {
                  return { ok: false as const, reason: "lease_conflict" as const };
                }

                const transferId = yield* random.uuidV4().pipe(Effect.orDie);
                const now = DateTime.formatIso(yield* DateTime.now);
                const inserted = yield* sql`
                  INSERT INTO worktree_reuse_transfers (
                    transfer_id, source_thread_id, target_thread_id, source_path, target_path, stage, created_at
                  ) VALUES (
                    ${transferId}, ${sourceThreadId}, ${input.targetThreadId}, ${sourcePath}, ${allocatedTargetPath}, 'moving', ${now}
                  )
                `.pipe(
                  Effect.as(true),
                  Effect.orElseSucceed(() => false),
                );
                if (!inserted) {
                  return { ok: false as const, reason: "lease_conflict" as const };
                }

                const cleanupTransferRow = sql`
                  DELETE FROM worktree_reuse_transfers WHERE transfer_id = ${transferId}
                `.pipe(Effect.ignore);

                const recovery = yield* preserveSourceRecovery({
                  thread: inspected.thread,
                  identity: inspected.identity,
                  sourceHead: inspected.sourceHead,
                  sourceBranch: inspected.sourceBranch,
                  commonDir: targetCommonDir,
                }).pipe(Effect.option);
                if (Option.isNone(recovery)) {
                  yield* cleanupTransferRow;
                  return { ok: false as const, reason: "checkout_failed" as const };
                }

                const parentReady = yield* fs
                  .makeDirectory(path.dirname(allocatedTargetPath), { recursive: true })
                  .pipe(
                    Effect.as(true),
                    Effect.orElseSucceed(() => false),
                  );
                if (!parentReady) {
                  yield* recovery.value.rollback;
                  yield* cleanupTransferRow;
                  return { ok: false as const, reason: "checkout_failed" as const };
                }

                yield* git.stopWorktreeIndexRefresh(sourcePath).pipe(Effect.ignore);
                const moved = yield* withWorkspaceLease(
                  targetCommonDir,
                  git
                    .execute({
                      operation: "WorktreeReuseService.moveWorktree",
                      cwd: input.repositoryCwd,
                      args: ["worktree", "move", "--", sourcePath, allocatedTargetPath],
                    })
                    .pipe(
                      Effect.as(true),
                      Effect.orElseSucceed(() => false),
                    ),
                );
                if (!moved) {
                  yield* recovery.value.rollback;
                  yield* cleanupTransferRow;
                  return { ok: false as const, reason: "checkout_failed" as const };
                }

                yield* sql`
                  UPDATE worktree_reuse_transfers SET stage = 'moved' WHERE transfer_id = ${transferId}
                `.pipe(Effect.ignore);

                const rollbackMove = Effect.gen(function* () {
                  yield* git.stopWorktreeIndexRefresh(allocatedTargetPath).pipe(Effect.ignore);
                  const movedBack = yield* withWorkspaceLease(
                    targetCommonDir,
                    git
                      .execute({
                        operation: "WorktreeReuseService.rollbackMove",
                        cwd: input.repositoryCwd,
                        args: ["worktree", "move", "--", allocatedTargetPath, sourcePath],
                      })
                      .pipe(
                        Effect.as(true),
                        Effect.orElseSucceed(() => false),
                      ),
                  );
                  if (movedBack) {
                    yield* recovery.value.rollback;
                    yield* cleanupTransferRow;
                  } else {
                    yield* Effect.logWarning("worktree_reuse_failed", {
                      transferId,
                      sourceThreadId,
                      targetThreadId: input.targetThreadId,
                      sourcePath,
                      targetPath: allocatedTargetPath,
                      detail: "Failed to roll back moved worktree after checkout failure",
                    });
                  }
                });

                // Never use `-f` or `reset --hard` so unexpected files cannot be overwritten.
                const checkedOut = yield* withWorkspaceLease(
                  targetCommonDir,
                  git
                    .execute({
                      operation: "WorktreeReuseService.checkoutNewBranch",
                      cwd: allocatedTargetPath,
                      args: ["checkout", "-b", input.newBranch, targetBaseCommit],
                      env: { LANGUAGE: "C" },
                    })
                    .pipe(
                      Effect.as(true),
                      Effect.orElseSucceed(() => false),
                    ),
                );
                if (!checkedOut) {
                  yield* rollbackMove;
                  return { ok: false as const, reason: "checkout_failed" as const };
                }

                // Clear stale setup markers only after checkout succeeds so rollback preserves source state.
                for (const marker of SETUP_MARKER_FILES) {
                  const markerPath = path.join(allocatedTargetPath, ".t3", marker);
                  const stat = yield* fs.lstat(markerPath).pipe(Effect.orElseSucceed(() => null));
                  if (stat?.type === "File") {
                    yield* fs.remove(markerPath).pipe(Effect.ignore);
                  }
                }

                yield* writeNewBranchMetadata({
                  repositoryCwd: input.repositoryCwd,
                  commonDir: targetCommonDir,
                  branch: input.newBranch,
                  startSha: targetBaseCommit,
                  baseRefName: input.baseRefName,
                });

                yield* removeEmptyWorkspaceContainer(sourcePath, managedRoots);
                yield* cleanupTransferRow;

                const acquisition: ReusedWorktreeAcquisition = {
                  worktreePath: allocatedTargetPath,
                  branch: input.newBranch,
                  baseCommit: targetBaseCommit,
                  sourceThreadId,
                  sourcePath,
                  sameCommit: inspected.sourceHead === targetBaseCommit,
                };
                yield* Effect.logInfo("worktree_reuse_succeeded", {
                  targetThreadId: input.targetThreadId,
                  sourceThreadId,
                  projectId: input.projectId,
                  origin: input.origin,
                  sameCommit: acquisition.sameCommit,
                  sourcePath,
                  targetPath: allocatedTargetPath,
                  branch: input.newBranch,
                });
                return { ok: true as const, acquisition };
              }),
            ),
          ),
        ),
        Effect.sync(() => {
          inFlightSourcePaths.delete(sourcePath);
        }),
      );

      if (attemptResult.ok) {
        return attemptResult.acquisition;
      }
      lastSkipReason = attemptResult.reason;
      // Stop immediately when an explicit WorkspaceProvisioner target path already exists.
      if (explicitTargetPath !== null && attemptResult.reason === "lease_conflict") {
        const missing = yield* pathMissing(explicitTargetPath);
        if (!missing) break;
      }
    }

    yield* Effect.logDebug("worktree_reuse_skipped", {
      targetThreadId: input.targetThreadId,
      projectId: input.projectId,
      origin: input.origin,
      reason: lastSkipReason,
      inspectedCount,
    });
    return null;
  });

  return WorktreeReuseService.of({
    recordOrigin,
    getOrigin,
    tryAcquire,
  });
});

export const layer = Layer.effect(WorktreeReuseService, make);
