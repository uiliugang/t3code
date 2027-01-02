// oxlint-disable effecttsgo/node-builtin-import -- NodeFSP.rmdir removes empty generated workspace containers safely without deleting non-empty dirs
import * as NodeFSP from "node:fs/promises";
import {
  BOT_LANE_THREAD_PREFIX,
  ProjectId,
  ProviderSessionId,
  ScheduledTaskId,
  type ServerSettings as ServerSettingsValue,
  T3_PROJECT_FILE_NAME,
  ThreadId,
  ThreadWorkspaceRevision,
  WorkspaceCheckoutIdentity,
  isBotLaneThreadId,
  trimAsciiWhitespace,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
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
import { parseRemoteNames, parseRemoteRefWithRemoteNames } from "../git/remoteRefs.ts";
import { assertWorktreeMainBranchPolicy } from "../git/worktreeBranchPolicy.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { worktreeStartShaConfigKey } from "../vcs/worktreeBranchConfig.ts";
import {
  DISPOSABLE_IGNORED_DIRECTORY_PATTERN,
  makeWorktreeFileInspection,
} from "../vcs/worktreeFileInspection.ts";
import {
  isFilesystemRoot,
  isGeneratedWorkspaceContainer,
  makeIsManagedWorktreePath,
  managedWorktreesDirectories,
  resolveWorktreesDirectory,
} from "../worktreesDirectory.ts";
import { sameDirectoryIdentity } from "./directoryIdentity.ts";
import * as WorkspaceRepositoryResolver from "./WorkspaceRepositoryResolver.ts";
import {
  withCheckpointRestoreReservation,
  withExclusiveRepositoryBranchLease,
  withGitWorktreeRegistrationLeases,
  withSharedRepositoryBranchLease,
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
  readonly transferId: string;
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
  readonly generatedBranchName?: GitVcsDriver.CreateWorktreeOptions["generatedBranchName"];
  readonly childWorktree?: boolean | undefined;
  readonly inheritedSourceBase?: boolean | undefined;
  /** Explicit target path (used by WorkspaceProvisioner); null allocates a standard managed path. */
  readonly targetPath: string | null;
  readonly origin: WorktreeReuseOrigin;
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
  /** Invoked synchronously inside the uninterruptible transfer boundary right before acquisition succeeds. */
  readonly onAcquired?: (acquisition: ReusedWorktreeAcquisition) => void;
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
const BOT_LANE_SQL_PATTERN = `${BOT_LANE_THREAD_PREFIX}%`;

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

const DirectoryIdentityJson = Schema.fromJsonString(
  WorkspaceCheckoutIdentity.fields.gitDirIdentity,
);
const encodeDirectoryIdentity = Schema.encodeEffect(DirectoryIdentityJson);
const decodeDirectoryIdentity = Schema.decodeUnknownEffect(DirectoryIdentityJson);

interface TransferRow {
  readonly transfer_id: string;
  readonly source_thread_id: string;
  readonly target_thread_id: string;
  readonly source_path: string;
  readonly target_path: string;
  readonly source_branch: string;
  readonly source_head_sha: string;
  readonly target_branch: string;
  readonly target_base_commit: string;
  readonly expected_common_dir: string;
  readonly expected_git_dir: string;
  readonly expected_common_dir_identity_json: string;
  readonly expected_git_dir_identity_json: string;
  readonly recovery_group_id: string | null;
  readonly recovery_ref: string | null;
  readonly stage: string;
}

/**
 * Read-only, fail-closed check for legacy worktree restore paths (which already hold a path lease
 * and therefore cannot invoke `reconcileTransferRow` without inverting lock order).
 */
export const hasOverlappingWorktreeReuseTransfer = Effect.fn(
  "WorktreeReuseService.hasOverlappingWorktreeReuseTransfer",
)(function* (sql: SqlClient.SqlClient, worktreePath: string) {
  const path = yield* Path.Path;
  const rows = yield* NodeSqliteClient.readOnly(
    sql<{ readonly source_path: string; readonly target_path: string }>`
      SELECT source_path, target_path FROM worktree_reuse_transfers
    `,
  );
  if (rows.length === 0) return false;
  const targetKey = yield* workspaceKey(worktreePath);
  const overlaps = (a: string, b: string) => {
    const relAB = path.relative(a, b);
    if (
      relAB === "" ||
      (!path.isAbsolute(relAB) && relAB !== ".." && !relAB.startsWith(`..${path.sep}`))
    ) {
      return true;
    }
    const relBA = path.relative(b, a);
    return (
      relBA === "" ||
      (!path.isAbsolute(relBA) && relBA !== ".." && !relBA.startsWith(`..${path.sep}`))
    );
  };
  for (const row of rows) {
    const sourceKey = yield* workspaceKey(row.source_path);
    if (overlaps(targetKey, sourceKey)) return true;
    const rowTargetKey = yield* workspaceKey(row.target_path);
    if (overlaps(targetKey, rowTargetKey)) return true;
  }
  return false;
});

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
    /** Marks a transfer durably bound by its caller and clears the active transfer reservation; returns false if identity verification or journal deletion failed. */
    readonly confirmTransfer: (transferId: string) => Effect.Effect<boolean>;
    /** Reverses an unbound transfer if the caller failed or was cancelled before durable binding. */
    readonly abortTransfer: (transferId: string) => Effect.Effect<void>;
    /** Reconciles any incomplete transfer rows persisted before a crash or interruption. */
    readonly recoverInterruptedTransfers: () => Effect.Effect<void>;
    /** Reconciles transfers referencing `targetPath`; returns true only when none remain unresolved. */
    readonly ensurePathFreeOfTransfers: (targetPath: string) => Effect.Effect<boolean>;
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
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const { hiddenTrackedChange, hasHiddenIndexFlags, hasSubmoduleFiles, isDisposableIgnoredEntry } =
    yield* makeWorktreeFileInspection;

  // Prevents concurrent launches from queuing on the same candidate path.
  const inFlightSourcePaths = new Set<string>();
  // Tracks live in-process transfers between `tryAcquire` and `confirmTransfer`/`abortTransfer`
  // so concurrent `ensurePathFreeOfTransfers` calls fail closed instead of rolling back or
  // clearing an active launch's transfer out from under it.
  const activeTransferIds = new Set<string>();
  // Defers untracked `.t3/setup-*` marker cleanup until durable binding is confirmed so
  // cancellations/rollbacks preserve the source checkout's original setup markers.
  const pendingSetupMarkerCleanups = new Map<
    string,
    { readonly targetPath: string; readonly markers: ReadonlyArray<string> }
  >();

  const contains = (root: string, target: string) => {
    const relative = path.relative(root, target);
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  };

  const canonical = (target: string): Effect.Effect<string> => workspaceKey(target);

  const makeCanonicalizer = () => {
    const cache = new Map<string, string>();
    return (target: string): Effect.Effect<string> => {
      const cached = cache.get(target);
      if (cached !== undefined) return Effect.succeed(cached);
      return canonical(target).pipe(
        Effect.tap((resolved) =>
          Effect.sync(() => {
            cache.set(target, resolved);
          }),
        ),
      );
    };
  };

  const sha256Hex = (value: string) =>
    digester
      .digest(Digest.sha256, new TextEncoder().encode(value))
      .pipe(Effect.map(Hex.encode), Effect.orDie);

  const fingerprint = (value: unknown) => sha256Hex(JSON.stringify(value));

  // Small internal helper called inside traced service operations.
  const managedRootsFor = Effect.fnUntraced(function* (
    settings: Pick<ServerSettingsValue, "worktreesDirectory" | "previousWorktreesDirectories">,
  ) {
    return (yield* Effect.forEach(
      managedWorktreesDirectories(settings, config.worktreesDir, path, home),
      canonical,
    )).filter((root) => !isFilesystemRoot(root, path));
  });

  const statPathPresence = (target: string): Effect.Effect<"exists" | "missing" | "unknown"> =>
    fs.lstat(target).pipe(
      Effect.as("exists" as const),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed("missing" as const),
      ),
      Effect.orElseSucceed(() => "unknown" as const),
    );

  const pathMissing = (target: string) =>
    statPathPresence(target).pipe(Effect.map((state) => state === "missing"));

  const validateSafeDestinationPath = Effect.fnUntraced(function* (
    destPath: string,
    managedRoots: ReadonlyArray<string>,
  ) {
    const containingRoot = managedRoots.find(
      (root) => contains(root, destPath) && root !== destPath,
    );
    if (containingRoot === undefined) return false;
    if ((yield* statPathPresence(destPath)) !== "missing") return false;
    if ((yield* canonical(destPath)) !== destPath) return false;
    let current = path.dirname(destPath);
    while (true) {
      const statResult = yield* fs.lstat(current).pipe(
        Effect.map((info) => ({ kind: "found" as const, info })),
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed({ kind: "missing" as const }),
        ),
        Effect.orElseSucceed(() => ({ kind: "error" as const })),
      );
      if (statResult.kind === "error") return false;
      if (statResult.kind === "found") {
        if (statResult.info.type !== "Directory") return false;
        const realCurrent = yield* fs.realPath(current).pipe(Effect.orElseSucceed(() => null));
        return realCurrent === current;
      }
      const parent = path.dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  });

  const verifyMoveDestinationReady = Effect.fnUntraced(function* (
    destPath: string,
    managedRoots: ReadonlyArray<string>,
  ) {
    const parentDir = path.dirname(destPath);
    const parentStat = yield* fs.lstat(parentDir).pipe(Effect.orElseSucceed(() => null));
    if (parentStat === null || parentStat.type !== "Directory") return false;
    const realParent = yield* fs.realPath(parentDir).pipe(Effect.orElseSucceed(() => null));
    if (
      realParent !== parentDir ||
      !managedRoots.some((root) => contains(root, realParent) && root !== destPath)
    ) {
      return false;
    }
    return (yield* statPathPresence(destPath)) === "missing";
  });

  const overlapsAnyPath = (target: string, paths: ReadonlySet<string>) => {
    for (const entry of paths) {
      if (contains(target, entry) || contains(entry, target)) return true;
    }
    return false;
  };

  const loadReservedDestinationPaths = Effect.fnUntraced(function* (
    canonicalCached: (target: string) => Effect.Effect<string>,
    excludeTargetThreadId?: ThreadId,
  ): Effect.fn.Return<ReadonlySet<string> | null> {
    const rawPathsOpt = yield* sql<{ readonly ref_path: string }>`
      SELECT DISTINCT ref_path FROM (
        SELECT json_extract(payload_json, '$.worktreePath') AS ref_path
        FROM orchestration_v2_projection_threads
        WHERE (${excludeTargetThreadId ?? null} IS NULL OR thread_id != ${excludeTargetThreadId ?? ""})
          AND json_valid(payload_json) = 1
          AND json_type(payload_json, '$.worktreePath') = 'text'
        UNION
        SELECT json_extract(payload_json, '$.projectWorkspaceRoot') AS ref_path
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          AND json_valid(payload_json) = 1
          AND json_type(payload_json, '$.projectWorkspaceRoot') = 'text'
        UNION
        SELECT json_extract(r.value, '$.checkoutRoot') AS ref_path
        FROM orchestration_v2_projection_threads t,
          json_each(t.payload_json, '$.workspace.resources') r
        WHERE (${excludeTargetThreadId ?? null} IS NULL OR t.thread_id != ${excludeTargetThreadId ?? ""})
          AND json_valid(t.payload_json) = 1
          AND json_type(t.payload_json, '$.workspace.resources') = 'array'
          AND json_type(r.value, '$.checkoutRoot') = 'text'
        UNION
        SELECT json_extract(s.payload_json, '$.cwd') AS ref_path
        FROM orchestration_v2_projection_checkpoint_scopes s
        JOIN orchestration_v2_projection_threads t ON t.thread_id = s.thread_id
        WHERE t.deleted_at IS NULL
          AND (${excludeTargetThreadId ?? null} IS NULL OR t.thread_id != ${excludeTargetThreadId ?? ""})
          AND json_valid(s.payload_json) = 1
          AND json_type(s.payload_json, '$.cwd') = 'text'
        UNION
        SELECT json_extract(r.value, '$.checkoutRoot') AS ref_path
        FROM orchestration_v2_projection_checkpoint_scopes s
        JOIN orchestration_v2_projection_threads t ON t.thread_id = s.thread_id,
          json_each(s.payload_json, '$.workspace.resources') r
        WHERE t.deleted_at IS NULL
          AND (${excludeTargetThreadId ?? null} IS NULL OR t.thread_id != ${excludeTargetThreadId ?? ""})
          AND json_valid(s.payload_json) = 1
          AND json_type(s.payload_json, '$.workspace.resources') = 'array'
          AND json_type(r.value, '$.checkoutRoot') = 'text'
        UNION
        SELECT json_extract(r.value, '$.checkoutRoot') AS ref_path
        FROM managed_worktree_snapshots m,
          json_each(m.payload_json, '$.resources') r
        WHERE json_valid(m.payload_json) = 1
          AND json_type(m.payload_json, '$.resources') = 'array'
          AND json_type(r.value, '$.checkoutRoot') = 'text'
        UNION
        SELECT json_extract(workspace_strategy_json, '$.worktreePath') AS ref_path
        FROM scheduled_tasks
        WHERE workspace_strategy_json IS NOT NULL
          AND json_valid(workspace_strategy_json) = 1
          AND json_extract(workspace_strategy_json, '$.type') = 'existing_worktree'
          AND json_type(workspace_strategy_json, '$.worktreePath') = 'text'
        UNION
        SELECT root AS ref_path FROM task_folders
        UNION
        SELECT real_root AS ref_path FROM task_folders
        UNION
        SELECT project_path AS ref_path FROM task_folders
        UNION
        SELECT json_extract(r.value, '$.path') AS ref_path
        FROM workspace_preparations p, json_each(p.payload_json, '$.resources') r
        WHERE (${excludeTargetThreadId ?? null} IS NULL OR p.thread_id != ${excludeTargetThreadId ?? ""})
          AND json_valid(p.payload_json) = 1
          AND json_type(r.value, '$.path') = 'text'
        UNION
        SELECT json_extract(r.value, '$.carryCheckoutRoot') AS ref_path
        FROM workspace_preparations p, json_each(p.payload_json, '$.resources') r
        WHERE (${excludeTargetThreadId ?? null} IS NULL OR p.thread_id != ${excludeTargetThreadId ?? ""})
          AND json_valid(p.payload_json) = 1
          AND json_type(r.value, '$.carryCheckoutRoot') = 'text'
        UNION
        SELECT source_path AS ref_path FROM worktree_reuse_transfers
        UNION
        SELECT target_path AS ref_path FROM worktree_reuse_transfers
        UNION
        SELECT workspace_root AS ref_path FROM projection_projects WHERE deleted_at IS NULL
        UNION
        SELECT json_extract(r.value, '$.sourcePath') AS ref_path
        FROM projection_projects p, json_each(p.workspace_config_json, '$.roots') r
        WHERE p.deleted_at IS NULL AND p.workspace_config_json IS NOT NULL
      )
      WHERE ref_path IS NOT NULL AND ref_path != ''
    `.pipe(NodeSqliteClient.readOnly, Effect.option);
    if (Option.isNone(rawPathsOpt)) return null;
    const resolved = yield* Effect.forEach(
      rawPathsOpt.value,
      (row) => canonicalCached(row.ref_path),
      { concurrency: 16 },
    );
    return new Set(resolved);
  });

  const allocateLegacyTargetPath = Effect.fn("WorktreeReuseService.allocateLegacyTargetPath")(
    function* (
      repositoryCwd: string,
      commonDir: string,
      branch: string,
      worktreesSetting: string,
      reservedPaths: ReadonlySet<string>,
    ) {
      const rawParentDir = resolveWorktreesDirectory(
        worktreesSetting,
        config.worktreesDir,
        path,
        home,
      );
      if (rawParentDir === null) return null;
      const parentDir = yield* canonical(rawParentDir);
      const repoName = path.basename(path.resolve(repositoryCwd));
      const repoContainer = path.join(parentDir, repoName);
      const canonicalRepoContainer = yield* canonical(repoContainer);
      if (!contains(parentDir, canonicalRepoContainer) || canonicalRepoContainer === parentDir) {
        return null;
      }
      const hash = yield* sha256Hex(`reuse\0${commonDir}\0${branch}`);
      let prefix = "";
      for (const character of branch.replace(/\//g, "-")) {
        if (Buffer.byteLength(prefix + character) > 23) break;
        prefix += character;
      }
      const basePath = path.join(canonicalRepoContainer, `${prefix}-${hash.slice(0, 16)}`);
      let candidate = basePath;
      let canonicalCandidate = yield* canonical(candidate);
      for (let suffix = 2; suffix < 10_000; suffix++) {
        const presence = yield* statPathPresence(candidate);
        if (presence === "unknown") return null;
        if (presence === "missing" && !overlapsAnyPath(canonicalCandidate, reservedPaths)) break;
        candidate = `${basePath}-${suffix}`;
        canonicalCandidate = yield* canonical(candidate);
      }
      if (
        (yield* statPathPresence(candidate)) !== "missing" ||
        overlapsAnyPath(canonicalCandidate, reservedPaths)
      ) {
        return null;
      }
      if (!contains(parentDir, canonicalCandidate) || canonicalCandidate === parentDir) {
        return null;
      }
      return { rawPath: candidate, canonicalPath: canonicalCandidate };
    },
  );

  // Small internal helper called inside traced service operations.
  const readHeadState = Effect.fnUntraced(function* (cwd: string) {
    const commitRes = yield* git
      .execute({
        operation: "WorktreeReuseService.readHeadCommit",
        cwd,
        args: ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
        allowNonZeroExit: true,
        routine: true,
      })
      .pipe(Effect.option);
    if (Option.isNone(commitRes) || commitRes.value.exitCode !== 0) return null;
    const headSha = trimAsciiWhitespace(commitRes.value.stdout);
    if (headSha === "") return null;
    const symRes = yield* git
      .execute({
        operation: "WorktreeReuseService.readHeadSymbolic",
        cwd,
        args: ["symbolic-ref", "--quiet", "HEAD"],
        allowNonZeroExit: true,
        routine: true,
      })
      .pipe(Effect.option);
    if (Option.isNone(symRes)) return null;
    if (symRes.value.exitCode === 1) {
      return { headSha, branch: null as string | null };
    }
    if (symRes.value.exitCode !== 0) return null;
    const fullRef = trimAsciiWhitespace(symRes.value.stdout);
    if (!fullRef.startsWith("refs/heads/")) return null;
    return {
      headSha,
      branch: fullRef.slice("refs/heads/".length),
    };
  });

  // Small internal helper called inside traced service operations.
  const readHeadBranchAndSha = Effect.fnUntraced(function* (cwd: string) {
    const state = yield* readHeadState(cwd);
    if (state === null || state.branch === null) return null;
    return {
      headSha: state.headSha,
      branch: state.branch,
    };
  });

  // Small internal helper called inside traced service operations.
  const isWorkingTreeClean = Effect.fnUntraced(function* (cwd: string) {
    const status = yield* git
      .execute({
        operation: "WorktreeReuseService.checkClean",
        cwd,
        args: [
          "--no-optional-locks",
          "status",
          "--porcelain",
          "-z",
          "--no-renames",
          "--untracked-files=normal",
          "--ignore-submodules=none",
        ],
        appendTruncationMarker: true,
        allowNonZeroExit: true,
        routine: true,
      })
      .pipe(Effect.option);
    if (
      Option.isNone(status) ||
      status.value.exitCode !== 0 ||
      status.value.stdoutTruncated ||
      status.value.stdout.length > 0
    ) {
      return false;
    }
    const hiddenChange = yield* hiddenTrackedChange(cwd).pipe(
      Effect.orElseSucceed(() => "hidden tracked check failed"),
    );
    if (hiddenChange !== null) return false;
    const indexFlagged = yield* hasHiddenIndexFlags(cwd).pipe(Effect.orElseSucceed(() => true));
    return !indexFlagged;
  });

  // Small internal helper called inside traced service operations.
  const isTrackedInCheckout = Effect.fnUntraced(function* (cwd: string, repoRelativePath: string) {
    const result = yield* git
      .execute({
        operation: "WorktreeReuseService.checkTrackedFile",
        cwd,
        args: ["ls-files", "--error-unmatch", "--", `:(icase)${repoRelativePath}`],
        allowNonZeroExit: true,
        routine: true,
      })
      .pipe(Effect.option);
    // Fail-closed: only exit 1 proves unmatched; exit 0 (tracked) or 128/errors count as tracked.
    return !(Option.isSome(result) && result.value.exitCode === 1);
  });

  // Small internal helper called inside traced service operations.
  const listUntrackedSetupMarkers = Effect.fnUntraced(function* (checkoutRoot: string) {
    const dotT3 = path.join(checkoutRoot, ".t3");
    const dirStat = yield* fs.lstat(dotT3).pipe(Effect.orElseSucceed(() => null));
    if (dirStat === null || dirStat.type !== "Directory") return [] as ReadonlyArray<string>;
    const realDotT3 = yield* fs.realPath(dotT3).pipe(Effect.orElseSucceed(() => null));
    if (realDotT3 === null || !contains(checkoutRoot, realDotT3)) {
      return [] as ReadonlyArray<string>;
    }
    const markers: string[] = [];
    for (const marker of SETUP_MARKER_FILES) {
      const markerPath = path.join(dotT3, marker);
      const stat = yield* fs.lstat(markerPath).pipe(Effect.orElseSucceed(() => null));
      if (stat?.type !== "File") continue;
      if (!(yield* isTrackedInCheckout(checkoutRoot, `.t3/${marker}`))) {
        markers.push(marker);
      }
    }
    return markers;
  });

  // Small internal helper called inside traced service operations.
  const removeUntrackedSetupMarkers = Effect.fnUntraced(function* (
    checkoutRoot: string,
    markers: ReadonlyArray<string>,
  ) {
    if (markers.length === 0) return;
    const dotT3 = path.join(checkoutRoot, ".t3");
    const dirStat = yield* fs.lstat(dotT3).pipe(Effect.orElseSucceed(() => null));
    if (dirStat === null || dirStat.type !== "Directory") return;
    const realDotT3 = yield* fs.realPath(dotT3).pipe(Effect.orElseSucceed(() => null));
    if (realDotT3 === null || !contains(checkoutRoot, realDotT3)) return;
    for (const marker of markers) {
      const markerPath = path.join(dotT3, marker);
      const stat = yield* fs.lstat(markerPath).pipe(Effect.orElseSucceed(() => null));
      if (stat?.type !== "File") continue;
      if (yield* isTrackedInCheckout(checkoutRoot, `.t3/${marker}`)) continue;
      yield* fs.remove(markerPath).pipe(Effect.ignore);
    }
  });

  // Internal untraced helper: must run while holding `withWorkspaceLease(commonDir, ...)`.
  // Returns true only when every transfer-owned key was unset (exit 0) or confirmed absent (exit 5).
  const transferBranchMetadataKeys = (branch: string) =>
    [
      worktreeStartShaConfigKey(branch),
      `branch.${branch}.t3-merge-base`,
      `branch.${branch}.t3-merge-base-ref`,
      `branch.${branch}.remote`,
      `branch.${branch}.merge`,
    ] as const;

  const hasExistingTransferBranchMetadata = Effect.fnUntraced(function* (
    commonDir: string,
    branch: string,
  ): Effect.fn.Return<boolean> {
    for (const key of transferBranchMetadataKeys(branch)) {
      const absent = yield* git
        .execute({
          operation: "WorktreeReuseService.checkBranchMetadataAbsent",
          cwd: commonDir,
          args: ["--git-dir", commonDir, "config", "--get-all", key],
          allowNonZeroExit: true,
          routine: true,
        })
        .pipe(
          Effect.map((res) => res.exitCode === 1),
          Effect.orElseSucceed(() => false),
        );
      if (!absent) return true;
    }
    return false;
  });

  const unsetTransferBranchMetadataLocked = Effect.fnUntraced(function* (
    commonDir: string,
    branch: string,
  ): Effect.fn.Return<boolean> {
    const keys = transferBranchMetadataKeys(branch);
    for (const key of keys) {
      const ok = yield* git
        .execute({
          operation: "WorktreeReuseService.unsetBranchMetadata",
          cwd: commonDir,
          args: ["--git-dir", commonDir, "config", "--unset-all", key],
          allowNonZeroExit: true,
          writesSharedConfig: true,
        })
        .pipe(
          Effect.map((res) => res.exitCode === 0 || res.exitCode === 5),
          Effect.orElseSucceed(() => false),
        );
      if (!ok) return false;
    }
    return true;
  });

  const isNonSymbolicRef = (commonDir: string, refName: string) =>
    git
      .execute({
        operation: "WorktreeReuseService.checkSymbolicRef",
        cwd: commonDir,
        args: ["--git-dir", commonDir, "symbolic-ref", "--quiet", refName],
        allowNonZeroExit: true,
        routine: true,
      })
      .pipe(
        Effect.map((res) => res.exitCode === 1),
        Effect.orElseSucceed(() => false),
      );

  // Internal untraced helper: holds `commonDir` lease across deletion-intent journaling,
  // checked-out-worktree verification, CAS branch deletion, absence recheck, and metadata cleanup.
  const deleteBranchIfAtCommit = Effect.fnUntraced(function* (input: {
    readonly transferId: string;
    readonly stage: string;
    readonly commonDir: string;
    readonly branch: string;
    readonly expectedCommit: string;
  }): Effect.fn.Return<boolean> {
    const { transferId, stage, commonDir, branch, expectedCommit } = input;
    const fullRef = `refs/heads/${branch}`;
    const checkRefState = () =>
      git
        .execute({
          operation: "WorktreeReuseService.checkBranchBeforeDelete",
          cwd: commonDir,
          args: ["--git-dir", commonDir, "show-ref", "--verify", "--quiet", fullRef],
          allowNonZeroExit: true,
          routine: true,
        })
        .pipe(
          Effect.map((res) =>
            res.exitCode === 0
              ? ("present" as const)
              : res.exitCode === 1
                ? ("absent" as const)
                : ("error" as const),
          ),
          Effect.orElseSucceed(() => "error" as const),
        );
    const markCleaningMetadata = () =>
      stage === "cleaning_metadata"
        ? Effect.succeed(true)
        : sql<{ readonly transfer_id: string }>`
            UPDATE worktree_reuse_transfers
            SET stage = 'cleaning_metadata'
            WHERE transfer_id = ${transferId}
            RETURNING transfer_id
          `.pipe(
            Effect.map((rows) => rows.length === 1),
            Effect.orElseSucceed(() => false),
          );

    return yield* withWorkspaceLease(
      commonDir,
      withExclusiveRepositoryBranchLease(
        commonDir,
        withGitWorktreeRegistrationLeases(
          [commonDir],
          Effect.gen(function* () {
            const refState = yield* checkRefState();
            if (refState === "error") return false;

            if (refState === "present") {
              // Once deletion intent was already journaled, a present ref is ambiguous; never delete it.
              if (stage === "cleaning_metadata") {
                return false;
              }
              // Inspect `commonDir` and every registered `<commonDir>/worktrees/*` admin directory
              // directly so detached rebase (`head-name`, `update-refs`, `git-rebase-todo`),
              // bisect (`BISECT_START`), and `HEAD` reservations are detected even when a worktree
              // checkout lives on an unavailable or unmounted drive.
              const readOptionalFile = (filePath: string) =>
                fs.readFileString(filePath).pipe(
                  Effect.map((text) => ({ ok: true as const, value: text })),
                  Effect.catchIf(
                    (error) => error.reason._tag === "NotFound",
                    () => Effect.succeed({ ok: true as const, value: null }),
                  ),
                  Effect.orElseSucceed(() => ({ ok: false as const, value: null })),
                );

              const isBranchReservedInAdminDir = Effect.fnUntraced(function* (
                adminDir: string,
              ): Effect.fn.Return<boolean> {
                const names = yield* fs
                  .readDirectory(adminDir)
                  .pipe(Effect.orElseSucceed(() => null));
                if (names === null) return true;
                if (names.includes("HEAD")) {
                  const headFile = yield* readOptionalFile(path.join(adminDir, "HEAD"));
                  if (!headFile.ok) return true;
                  if (
                    headFile.value !== null &&
                    trimAsciiWhitespace(headFile.value) === `ref: ${fullRef}`
                  ) {
                    return true;
                  }
                }
                for (const state of ["rebase-merge", "rebase-apply"] as const) {
                  if (!names.includes(state)) continue;
                  const headName = yield* readOptionalFile(path.join(adminDir, state, "head-name"));
                  if (
                    !headName.ok ||
                    (headName.value !== null && trimAsciiWhitespace(headName.value) === fullRef)
                  ) {
                    return true;
                  }
                  if (state === "rebase-merge") {
                    const updateRefs = yield* readOptionalFile(
                      path.join(adminDir, state, "update-refs"),
                    );
                    if (!updateRefs.ok) return true;
                    if (updateRefs.value !== null) {
                      const expectedOidLength = expectedCommit.length;
                      if (
                        updateRefs.value.length === 0 ||
                        (expectedOidLength !== 40 && expectedOidLength !== 64)
                      ) {
                        return true;
                      }
                      const raw = updateRefs.value.replace(/\r?\n$/, "");
                      const lines = raw.split(/\r?\n/);
                      if (lines.length === 0 || lines.length % 3 !== 0) return true;
                      for (let i = 0; i < lines.length; i += 3) {
                        const refLine = lines[i]!;
                        const beforeOid = lines[i + 1]!;
                        const afterOid = lines[i + 2]!;
                        if (
                          !refLine.startsWith("refs/") ||
                          beforeOid.length !== expectedOidLength ||
                          afterOid.length !== expectedOidLength ||
                          !/^[0-9a-f]+$/i.test(beforeOid) ||
                          !/^[0-9a-f]+$/i.test(afterOid)
                        ) {
                          return true;
                        }
                        const validRef = yield* git
                          .execute({
                            operation: "WorktreeReuseService.checkUpdateRefFormat",
                            cwd: commonDir,
                            args: ["check-ref-format", refLine],
                            allowNonZeroExit: true,
                            routine: true,
                          })
                          .pipe(
                            Effect.map((res) => res.exitCode === 0),
                            Effect.orElseSucceed(() => false),
                          );
                        if (!validRef || refLine === fullRef) return true;
                      }
                    }
                    const todo = yield* readOptionalFile(
                      path.join(adminDir, state, "git-rebase-todo"),
                    );
                    if (!todo.ok) return true;
                    if (todo.value !== null) {
                      for (const line of todo.value.split(/\r?\n/)) {
                        const match = /^[ \t]*(?:update-ref|u)[ \t]+([^ \t\r\n]+)/.exec(line);
                        if (match && (match[1] === fullRef || match[1] === branch)) {
                          return true;
                        }
                      }
                    }
                  }
                }
                if (names.includes("BISECT_START")) {
                  const bisectStart = yield* readOptionalFile(path.join(adminDir, "BISECT_START"));
                  if (
                    !bisectStart.ok ||
                    (bisectStart.value !== null &&
                      trimAsciiWhitespace(bisectStart.value) === branch)
                  ) {
                    return true;
                  }
                }
                return false;
              });

              const adminDirs: Array<string> = [commonDir];
              const worktreesAdminRoot = path.join(commonDir, "worktrees");
              const worktreeAdminPresence = yield* statPathPresence(worktreesAdminRoot);
              if (worktreeAdminPresence === "unknown") return false;
              if (worktreeAdminPresence === "exists") {
                const adminEntries = yield* fs
                  .readDirectory(worktreesAdminRoot)
                  .pipe(Effect.orElseSucceed(() => null));
                if (adminEntries === null) return false;
                for (const entry of adminEntries) {
                  const entryPath = path.join(worktreesAdminRoot, entry);
                  const entryStat = yield* fs
                    .stat(entryPath)
                    .pipe(Effect.orElseSucceed(() => null));
                  if (entryStat === null) return false;
                  if (entryStat.type === "Directory") {
                    adminDirs.push(entryPath);
                  }
                }
              }

              const worktreesZ = yield* git
                .execute({
                  operation: "WorktreeReuseService.checkBranchWorktreeUse",
                  cwd: commonDir,
                  args: ["--git-dir", commonDir, "worktree", "list", "--porcelain", "-z"],
                  allowNonZeroExit: true,
                  routine: true,
                })
                .pipe(Effect.option);
              const worktreeTokens = Option.isNone(worktreesZ)
                ? null
                : worktreesZ.value.stdoutTruncated
                  ? null
                  : worktreesZ.value.exitCode === 0
                    ? worktreesZ.value.stdout.split("\0")
                    : yield* git
                        .execute({
                          operation: "WorktreeReuseService.checkBranchWorktreeUse",
                          cwd: commonDir,
                          args: ["--git-dir", commonDir, "worktree", "list", "--porcelain"],
                          allowNonZeroExit: true,
                          routine: true,
                        })
                        .pipe(
                          Effect.map((res) =>
                            res.exitCode === 0 && !res.stdoutTruncated
                              ? res.stdout.split(/\r?\n/)
                              : null,
                          ),
                          Effect.orElseSucceed(() => null),
                        );
              if (worktreeTokens === null) {
                return false;
              }
              if (worktreeTokens.some((token) => token === `branch ${fullRef}`)) {
                return false;
              }
              for (const adminDir of adminDirs) {
                if (yield* isBranchReservedInAdminDir(adminDir)) {
                  return false;
                }
              }
              // Refuse symbolic refs so deletion can never dereference onto another branch.
              if (!(yield* isNonSymbolicRef(commonDir, fullRef))) {
                return false;
              }
              // Persist deletion intent BEFORE mutating Git refs so an interrupted delete never
              // deletes a subsequently recreated branch on restart.
              if (!(yield* markCleaningMetadata())) {
                return false;
              }
              const deleted = yield* git
                .execute({
                  operation: "WorktreeReuseService.deleteCreatedBranch",
                  cwd: commonDir,
                  args: [
                    "--git-dir",
                    commonDir,
                    "update-ref",
                    "--no-deref",
                    "-d",
                    fullRef,
                    expectedCommit,
                  ],
                  allowNonZeroExit: true,
                })
                .pipe(
                  Effect.map((res) => res.exitCode === 0),
                  Effect.orElseSucceed(() => false),
                );
              if (!deleted) return false;
              if ((yield* checkRefState()) !== "absent") return false;
            } else {
              if (!(yield* markCleaningMetadata())) {
                return false;
              }
            }

            return yield* unsetTransferBranchMetadataLocked(commonDir, branch);
          }),
        ),
      ),
    );
  });

  // Small internal helper called inside traced service operations.
  const rollbackPreservedRecovery = Effect.fnUntraced(function* (input: {
    readonly commonDir: string;
    readonly recoveryGroupId: string | null;
    readonly recoveryRef: string | null;
    readonly sourceHeadSha: string;
  }) {
    if (input.recoveryGroupId !== null) {
      yield* sql`DELETE FROM managed_worktree_snapshots WHERE group_id = ${input.recoveryGroupId}`.pipe(
        Effect.ignore,
      );
    }
    if (input.recoveryRef !== null) {
      const recoveryRef = input.recoveryRef;
      yield* withWorkspaceLease(
        input.commonDir,
        Effect.gen(function* () {
          if (!(yield* isNonSymbolicRef(input.commonDir, recoveryRef))) return;
          yield* git
            .execute({
              operation: "WorktreeReuseService.rollbackRecoveryRef",
              cwd: input.commonDir,
              args: [
                "--git-dir",
                input.commonDir,
                "update-ref",
                "--no-deref",
                "-d",
                recoveryRef,
                input.sourceHeadSha,
              ],
              allowNonZeroExit: true,
            })
            .pipe(Effect.ignore);
        }),
      );
    }
  });

  // Small internal helper called inside traced service operations.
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

  // Small internal helper called inside traced recovery/abort operations.
  const isTargetDurablyBound = Effect.fnUntraced(function* (
    targetThreadId: string,
    expectedTargetPath: string,
  ): Effect.fn.Return<"bound" | "unbound" | "unknown"> {
    const targetThreadOpt = yield* projections
      .getThreadShell(ThreadId.make(targetThreadId))
      .pipe(Effect.option);
    if (Option.isNone(targetThreadOpt)) {
      return "unknown";
    }
    const targetThread = targetThreadOpt.value;
    if (targetThread !== null) {
      if (
        targetThread.worktreePath !== null &&
        (yield* canonical(targetThread.worktreePath)) === expectedTargetPath
      ) {
        return "bound";
      }
      if (targetThread.workspace !== undefined) {
        for (const resource of targetThread.workspace.resources) {
          if ((yield* canonical(resource.checkoutRoot)) === expectedTargetPath) {
            return "bound";
          }
        }
      }
    }
    // WorkspaceProvisioner retains prepared resources with persisted `$.resource` for retry.
    const prepRowsOpt = yield* sql<{ readonly resource_path: string | null }>`
      SELECT json_extract(r.value, '$.path') AS resource_path
      FROM workspace_preparations p, json_each(p.payload_json, '$.resources') r
      WHERE p.thread_id = ${targetThreadId}
        AND json_valid(p.payload_json) = 1
        AND json_extract(r.value, '$.resource') IS NOT NULL
    `.pipe(NodeSqliteClient.readOnly, Effect.option);
    if (Option.isNone(prepRowsOpt)) {
      return "unknown";
    }
    for (const row of prepRowsOpt.value) {
      if (row.resource_path && (yield* canonical(row.resource_path)) === expectedTargetPath) {
        return "bound";
      }
    }
    return "unbound";
  });

  // Small internal helper verifying live checkout identity matches persisted transfer identities.
  const matchesTransferIdentity = Effect.fnUntraced(function* (
    checkoutPath: string,
    row: TransferRow,
  ) {
    const expectedCommonIdentityOpt = yield* decodeDirectoryIdentity(
      row.expected_common_dir_identity_json,
    ).pipe(Effect.option);
    const expectedGitIdentityOpt = yield* decodeDirectoryIdentity(
      row.expected_git_dir_identity_json,
    ).pipe(Effect.option);
    if (Option.isNone(expectedCommonIdentityOpt) || Option.isNone(expectedGitIdentityOpt)) {
      return false;
    }
    const liveOpt = yield* resolver.inspect(checkoutPath).pipe(Effect.option);
    if (Option.isNone(liveOpt)) return false;
    const live = liveOpt.value;
    return (
      live.checkoutRoot === checkoutPath &&
      live.commonDir === row.expected_common_dir &&
      live.gitDir === row.expected_git_dir &&
      sameDirectoryIdentity(live.commonDirIdentity, expectedCommonIdentityOpt.value, platform) &&
      sameDirectoryIdentity(live.gitDirIdentity, expectedGitIdentityOpt.value, platform)
    );
  });

  const transferBranchReflogMarker = (transferId: string) => `t3-worktree-reuse:${transferId}`;

  // Verifies whether a `creating_branch` transfer actually created `row.target_branch` via its
  // atomic `--create-reflog` ownership marker, failing closed on unreadable ref/reflog state.
  const resolveCreatingBranchCleanup = Effect.fnUntraced(function* (
    row: TransferRow,
  ): Effect.fn.Return<
    { readonly ok: true; readonly needsCleanup: boolean } | { readonly ok: false }
  > {
    const fullRef = `refs/heads/${row.target_branch}`;
    const refState = yield* git
      .execute({
        operation: "WorktreeReuseService.checkCreatingBranchRef",
        cwd: row.expected_common_dir,
        args: ["--git-dir", row.expected_common_dir, "show-ref", "--verify", "--quiet", fullRef],
        allowNonZeroExit: true,
        routine: true,
      })
      .pipe(Effect.option);
    if (Option.isNone(refState)) return { ok: false };
    if (refState.value.exitCode === 1) return { ok: true, needsCleanup: false };
    if (refState.value.exitCode !== 0) return { ok: false };

    const reflogState = yield* git
      .execute({
        operation: "WorktreeReuseService.checkCreatingBranchReflog",
        cwd: row.expected_common_dir,
        args: [
          "--git-dir",
          row.expected_common_dir,
          "reflog",
          "show",
          "-n",
          "1",
          "--format=%gs",
          fullRef,
        ],
        allowNonZeroExit: true,
        routine: true,
      })
      .pipe(Effect.option);
    if (Option.isNone(reflogState) || reflogState.value.exitCode !== 0) return { ok: false };
    return {
      ok: true,
      needsCleanup:
        trimAsciiWhitespace(reflogState.value.stdout) ===
        transferBranchReflogMarker(row.transfer_id),
    };
  });

  const reconcileTransferUnderLocks = Effect.fn("WorktreeReuseService.reconcileTransferUnderLocks")(
    function* (
      initialRow: TransferRow,
      options: { readonly allowBoundCheck: boolean; readonly skipIfActive?: boolean },
    ) {
      if (options.skipIfActive && activeTransferIds.has(initialRow.transfer_id)) {
        return;
      }
      const liveRows = yield* sql<TransferRow>`
        SELECT
          transfer_id, source_thread_id, target_thread_id, source_path, target_path,
          source_branch, source_head_sha, target_branch, target_base_commit,
          expected_common_dir, expected_git_dir,
          expected_common_dir_identity_json, expected_git_dir_identity_json,
          recovery_group_id, recovery_ref, stage
        FROM worktree_reuse_transfers
        WHERE transfer_id = ${initialRow.transfer_id}
        LIMIT 1
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed((): ReadonlyArray<TransferRow> => []),
      );
      const row = liveRows[0];
      if (row === undefined) return;
      const sourcePath = row.source_path;
      const targetPath = row.target_path;

      const deleteRow = sql`
        DELETE FROM worktree_reuse_transfers WHERE transfer_id = ${row.transfer_id}
      `.pipe(Effect.ignore);

      const sourcePresence = yield* statPathPresence(sourcePath);
      const targetPresence = yield* statPathPresence(targetPath);
      if (sourcePresence === "unknown" || targetPresence === "unknown") {
        yield* Effect.logWarning("worktree_reuse_recovered", {
          transferId: row.transfer_id,
          action: "retained_unreadable_transfer_paths",
          sourcePath,
          targetPath,
        });
        return;
      }

      if (sourcePresence === "missing" && targetPresence === "missing") {
        yield* deleteRow;
        yield* Effect.logInfo("worktree_reuse_recovered", {
          transferId: row.transfer_id,
          action: "cleared_missing_transfer",
          sourcePath,
          targetPath,
        });
        return;
      }

      if (sourcePresence === "exists" && targetPresence === "exists") {
        yield* Effect.logWarning("worktree_reuse_recovered", {
          transferId: row.transfer_id,
          action: "retained_ambiguous_both_present_transfer",
          sourcePath,
          targetPath,
        });
        return;
      }

      if (sourcePresence === "exists" && targetPresence === "missing") {
        const identityMatches = yield* matchesTransferIdentity(sourcePath, row);
        const sourceHead = yield* readHeadBranchAndSha(sourcePath);
        if (
          !identityMatches ||
          sourceHead === null ||
          sourceHead.branch !== row.source_branch ||
          sourceHead.headSha !== row.source_head_sha
        ) {
          yield* Effect.logWarning("worktree_reuse_recovered", {
            transferId: row.transfer_id,
            action: "retained_ambiguous_pre_move_transfer",
            sourcePath,
          });
          return;
        }
        // If rollback was interrupted after moving back (or switching branches), ensure the
        // transfer-owned target branch and metadata are cleaned before clearing the journal.
        let preMoveNeedsBranchCleanup =
          row.target_branch !== row.source_branch &&
          (row.stage === "rolling_back" ||
            row.stage === "checked_out" ||
            row.stage === "cleaning_metadata");
        if (row.target_branch !== row.source_branch && row.stage === "creating_branch") {
          const creatingCheck = yield* resolveCreatingBranchCleanup(row);
          if (!creatingCheck.ok) {
            yield* Effect.logWarning("worktree_reuse_recovered", {
              transferId: row.transfer_id,
              action: "retained_ambiguous_creating_branch_transfer",
              sourcePath,
            });
            return;
          }
          preMoveNeedsBranchCleanup = creatingCheck.needsCleanup;
        }
        if (preMoveNeedsBranchCleanup) {
          const branchCleaned = yield* deleteBranchIfAtCommit({
            transferId: row.transfer_id,
            stage: row.stage,
            commonDir: row.expected_common_dir,
            branch: row.target_branch,
            expectedCommit: row.target_base_commit,
          });
          if (!branchCleaned) {
            yield* Effect.logWarning("worktree_reuse_recovered", {
              transferId: row.transfer_id,
              action: "retained_uncleaned_target_branch",
              sourcePath,
              targetBranch: row.target_branch,
            });
            return;
          }
        }
        yield* rollbackPreservedRecovery({
          commonDir: row.expected_common_dir,
          recoveryGroupId: row.recovery_group_id,
          recoveryRef: row.recovery_ref,
          sourceHeadSha: row.source_head_sha,
        });
        yield* deleteRow;
        yield* Effect.logInfo("worktree_reuse_recovered", {
          transferId: row.transfer_id,
          action: "rolled_back_pre_move_transfer",
          sourcePath,
        });
        return;
      }

      // sourcePresence === "missing" && targetPresence === "exists"
      // `cleaning_metadata` is only journaled after the checkout moved back to `sourcePath`,
      // so finding `targetPath` present (even with a matching path binding) is always ambiguous.
      if (row.stage === "cleaning_metadata") {
        yield* Effect.logWarning("worktree_reuse_recovered", {
          transferId: row.transfer_id,
          action: "retained_ambiguous_cleaning_metadata_transfer",
          sourcePath,
          targetPath,
        });
        return;
      }

      if (!(yield* matchesTransferIdentity(targetPath, row))) {
        yield* Effect.logWarning("worktree_reuse_recovered", {
          transferId: row.transfer_id,
          action: "retained_mismatched_target_identity",
          sourcePath,
          targetPath,
        });
        return;
      }

      if (options.allowBoundCheck) {
        const boundState = yield* isTargetDurablyBound(row.target_thread_id, targetPath);
        if (boundState === "bound") {
          const confirmed = yield* confirmTransferUnderLocks(row, {
            fallbackDiscoverMarkers: true,
          });
          if (confirmed) {
            yield* Effect.logInfo("worktree_reuse_recovered", {
              transferId: row.transfer_id,
              action: "cleared_completed_transfer",
              targetPath,
            });
          }
          return;
        }
        if (boundState === "unknown") {
          yield* Effect.logWarning("worktree_reuse_recovered", {
            transferId: row.transfer_id,
            action: "retained_unknown_binding_state",
            sourcePath,
            targetPath,
          });
          return;
        }
      }

      const settingsOpt = yield* settingsService.getSettings.pipe(Effect.option);
      if (Option.isNone(settingsOpt)) {
        yield* Effect.logWarning("worktree_reuse_recovered", {
          transferId: row.transfer_id,
          action: "retained_unreadable_settings",
          sourcePath,
          targetPath,
        });
        return;
      }
      const managedRoots = yield* managedRootsFor(settingsOpt.value);
      if (!(yield* validateSafeDestinationPath(sourcePath, managedRoots))) {
        yield* Effect.logWarning("worktree_reuse_recovered", {
          transferId: row.transfer_id,
          action: "retained_invalid_rollback_source_path",
          sourcePath,
          targetPath,
        });
        return;
      }

      const head = yield* readHeadState(targetPath);
      if (head === null) {
        yield* Effect.logWarning("worktree_reuse_recovered", {
          transferId: row.transfer_id,
          action: "retained_unreadable_target_head",
          sourcePath,
          targetPath,
        });
        return;
      }

      let currentStage = row.stage;
      let needsTargetBranchCleanup =
        row.target_branch !== row.source_branch &&
        (currentStage === "rolling_back" ||
          currentStage === "checked_out" ||
          currentStage === "cleaning_metadata");
      if (row.target_branch !== row.source_branch && currentStage === "creating_branch") {
        const creatingCheck = yield* resolveCreatingBranchCleanup(row);
        if (!creatingCheck.ok) {
          yield* Effect.logWarning("worktree_reuse_recovered", {
            transferId: row.transfer_id,
            action: "retained_ambiguous_creating_branch_transfer",
            sourcePath,
            targetPath,
          });
          return;
        }
        needsTargetBranchCleanup = creatingCheck.needsCleanup;
      }
      const isDetachedAtTargetCommit =
        head.branch === null &&
        head.headSha === row.target_base_commit &&
        (currentStage === "moved" ||
          currentStage === "creating_branch" ||
          currentStage === "checked_out" ||
          currentStage === "rolling_back");
      if (head.branch === row.source_branch && head.headSha === row.source_head_sha) {
        if (!(yield* isWorkingTreeClean(targetPath))) {
          yield* Effect.logWarning("worktree_reuse_recovered", {
            transferId: row.transfer_id,
            action: "retained_dirty_moved_transfer",
            sourcePath,
            targetPath,
          });
          return;
        }
      } else if (
        (head.branch === row.target_branch && head.headSha === row.target_base_commit) ||
        isDetachedAtTargetCommit
      ) {
        if (!(yield* isWorkingTreeClean(targetPath))) {
          yield* Effect.logWarning("worktree_reuse_recovered", {
            transferId: row.transfer_id,
            action: "retained_dirty_post_checkout_transfer",
            sourcePath,
            targetPath,
          });
          return;
        }
        // Persist rollback progress before switching branches so a crash after checkout still
        // knows to clean up `target_branch` and its metadata on restart.
        const markedRollingBack = yield* sql<{ readonly transfer_id: string }>`
          UPDATE worktree_reuse_transfers
          SET stage = 'rolling_back'
          WHERE transfer_id = ${row.transfer_id} AND stage != 'cleaning_metadata'
          RETURNING transfer_id
        `.pipe(
          Effect.map((rows) => rows.length === 1),
          Effect.orElseSucceed(() => false),
        );
        if (!markedRollingBack) {
          yield* Effect.logWarning("worktree_reuse_recovered", {
            transferId: row.transfer_id,
            action: "retained_failed_rollback_journal",
            sourcePath,
            targetPath,
          });
          return;
        }
        currentStage = "rolling_back";
        const restoredBranch = yield* withWorkspaceLease(
          row.expected_common_dir,
          Effect.gen(function* () {
            if (!(yield* matchesTransferIdentity(targetPath, row))) return false;
            const currentHead = yield* readHeadState(targetPath);
            const expectedPreRestore =
              currentHead !== null &&
              ((currentHead.branch === row.target_branch &&
                currentHead.headSha === row.target_base_commit) ||
                (currentHead.branch === null && currentHead.headSha === row.target_base_commit));
            if (!expectedPreRestore || !(yield* isWorkingTreeClean(targetPath))) return false;
            return yield* git
              .execute({
                operation: "WorktreeReuseService.recoverRestoreSourceBranch",
                cwd: targetPath,
                args: [
                  "-c",
                  "core.hooksPath=/dev/null",
                  "checkout",
                  "--no-overwrite-ignore",
                  "--quiet",
                  row.source_branch,
                  "--",
                ],
              })
              .pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              );
          }),
        );
        const verifiedAfterCheckout = yield* readHeadBranchAndSha(targetPath);
        if (
          !restoredBranch ||
          verifiedAfterCheckout === null ||
          verifiedAfterCheckout.branch !== row.source_branch ||
          verifiedAfterCheckout.headSha !== row.source_head_sha
        ) {
          yield* Effect.logWarning("worktree_reuse_recovered", {
            transferId: row.transfer_id,
            action: "retained_failed_branch_restore",
            sourcePath,
            targetPath,
          });
          return;
        }
        // Recheck cleanliness after restoring source branch in case a post-checkout hook dirtied it.
        if (!(yield* isWorkingTreeClean(targetPath))) {
          yield* Effect.logWarning("worktree_reuse_recovered", {
            transferId: row.transfer_id,
            action: "retained_dirty_after_branch_restore",
            sourcePath,
            targetPath,
          });
          return;
        }
        if (row.target_branch !== row.source_branch) {
          needsTargetBranchCleanup = true;
        }
      } else {
        yield* Effect.logWarning("worktree_reuse_recovered", {
          transferId: row.transfer_id,
          action: "retained_unexpected_branch_state",
          sourcePath,
          targetPath,
          branch: head.branch,
          headSha: head.headSha,
        });
        return;
      }

      if (!(yield* validateSafeDestinationPath(sourcePath, managedRoots))) {
        yield* Effect.logWarning("worktree_reuse_recovered", {
          transferId: row.transfer_id,
          action: "retained_invalid_rollback_source_path",
          sourcePath,
          targetPath,
        });
        return;
      }

      yield* fs.makeDirectory(path.dirname(sourcePath), { recursive: true }).pipe(Effect.ignore);
      if (!(yield* verifyMoveDestinationReady(sourcePath, managedRoots))) {
        yield* Effect.logWarning("worktree_reuse_recovered", {
          transferId: row.transfer_id,
          action: "retained_invalid_rollback_source_path",
          sourcePath,
          targetPath,
        });
        return;
      }
      yield* git.stopWorktreeIndexRefresh(targetPath).pipe(Effect.ignore);
      const movedBack = yield* withWorkspaceLease(
        row.expected_common_dir,
        Effect.gen(function* () {
          if (!(yield* verifyMoveDestinationReady(sourcePath, managedRoots))) {
            return false;
          }
          if (!(yield* matchesTransferIdentity(targetPath, row))) {
            return false;
          }
          const preMoveHead = yield* readHeadBranchAndSha(targetPath);
          if (
            preMoveHead === null ||
            preMoveHead.branch !== row.source_branch ||
            preMoveHead.headSha !== row.source_head_sha ||
            !(yield* isWorkingTreeClean(targetPath))
          ) {
            return false;
          }
          return yield* git
            .execute({
              operation: "WorktreeReuseService.recoverMoveBack",
              cwd: row.expected_common_dir,
              args: [
                "--git-dir",
                row.expected_common_dir,
                "worktree",
                "move",
                "--",
                targetPath,
                sourcePath,
              ],
            })
            .pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
        }),
      );
      const verifiedRestored = movedBack ? yield* readHeadBranchAndSha(sourcePath) : null;
      const verifiedIdentity = movedBack ? yield* matchesTransferIdentity(sourcePath, row) : false;
      if (
        !movedBack ||
        !verifiedIdentity ||
        verifiedRestored === null ||
        verifiedRestored.branch !== row.source_branch ||
        verifiedRestored.headSha !== row.source_head_sha
      ) {
        yield* Effect.logWarning("worktree_reuse_recovered", {
          transferId: row.transfer_id,
          action: "retained_failed_move_back",
          sourcePath,
          targetPath,
        });
        return;
      }

      if (needsTargetBranchCleanup) {
        const branchCleaned = yield* deleteBranchIfAtCommit({
          transferId: row.transfer_id,
          stage: currentStage,
          commonDir: row.expected_common_dir,
          branch: row.target_branch,
          expectedCommit: row.target_base_commit,
        });
        if (!branchCleaned) {
          yield* Effect.logWarning("worktree_reuse_recovered", {
            transferId: row.transfer_id,
            action: "retained_uncleaned_target_branch",
            sourcePath,
            targetBranch: row.target_branch,
          });
          return;
        }
      }
      yield* rollbackPreservedRecovery({
        commonDir: row.expected_common_dir,
        recoveryGroupId: row.recovery_group_id,
        recoveryRef: row.recovery_ref,
        sourceHeadSha: row.source_head_sha,
      });
      yield* deleteRow;
      yield* Effect.logInfo("worktree_reuse_recovered", {
        transferId: row.transfer_id,
        action: "rolled_back_interrupted_move",
        sourcePath,
        targetPath,
      });
    },
  );

  const reconcileTransferRow = Effect.fn("WorktreeReuseService.reconcileTransferRow")(function* (
    row: TransferRow,
    options?: { readonly allowBoundCheck?: boolean; readonly skipIfActive?: boolean },
  ) {
    const sourcePath = row.source_path;
    const targetPath = row.target_path;
    const leasePaths = [...new Set([sourcePath, targetPath])];
    const checkoutLeaseKeys = leasePaths.map((entry) => `checkout:${entry}`);

    yield* withCheckpointRestoreReservation(
      fs,
      path,
      sourcePath,
      withWorkspaceLeases(
        checkoutLeaseKeys,
        withWorkspaceLeases(
          leasePaths,
          reconcileTransferUnderLocks(row, {
            allowBoundCheck: options?.allowBoundCheck !== false,
            ...(options?.skipIfActive ? { skipIfActive: true } : {}),
          }),
        ),
      ),
    );
  });

  const confirmTransferUnderLocks = Effect.fnUntraced(function* (
    row: TransferRow,
    options?: { readonly fallbackDiscoverMarkers?: boolean },
  ) {
    const stillPresent = yield* sql<{ readonly transfer_id: string }>`
      SELECT transfer_id FROM worktree_reuse_transfers WHERE transfer_id = ${row.transfer_id} LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((found) => found.length === 1),
      Effect.orElseSucceed(() => false),
    );
    if (!stillPresent) {
      pendingSetupMarkerCleanups.delete(row.transfer_id);
      return false;
    }
    const verifiedHead = yield* readHeadBranchAndSha(row.target_path);
    if (
      !(yield* matchesTransferIdentity(row.target_path, row)) ||
      verifiedHead === null ||
      verifiedHead.branch !== row.target_branch ||
      verifiedHead.headSha !== row.target_base_commit
    ) {
      pendingSetupMarkerCleanups.delete(row.transfer_id);
      yield* Effect.logWarning("worktree_reuse_recovered", {
        transferId: row.transfer_id,
        action: "retained_mismatched_confirm_identity",
        sourcePath: row.source_path,
        targetPath: row.target_path,
      });
      return false;
    }
    const deleted = yield* sql<{ readonly transfer_id: string }>`
      DELETE FROM worktree_reuse_transfers
      WHERE transfer_id = ${row.transfer_id}
      RETURNING transfer_id
    `.pipe(
      Effect.map((rows) => rows.length === 1),
      Effect.orElseSucceed(() => false),
    );
    if (!deleted) return false;
    const pendingCleanup = pendingSetupMarkerCleanups.get(row.transfer_id);
    if (pendingCleanup !== undefined) {
      pendingSetupMarkerCleanups.delete(row.transfer_id);
      yield* removeUntrackedSetupMarkers(pendingCleanup.targetPath, pendingCleanup.markers);
    } else if (options?.fallbackDiscoverMarkers) {
      const untrackedMarkers = yield* listUntrackedSetupMarkers(row.target_path);
      yield* removeUntrackedSetupMarkers(row.target_path, untrackedMarkers);
    }
    return true;
  });

  const confirmTransfer: WorktreeReuseService["Service"]["confirmTransfer"] = Effect.fn(
    "WorktreeReuseService.confirmTransfer",
  )(function* (transferId) {
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const rows = yield* sql<TransferRow>`
          SELECT
            transfer_id, source_thread_id, target_thread_id, source_path, target_path,
            source_branch, source_head_sha, target_branch, target_base_commit,
            expected_common_dir, expected_git_dir,
            expected_common_dir_identity_json, expected_git_dir_identity_json,
            recovery_group_id, recovery_ref, stage
          FROM worktree_reuse_transfers
          WHERE transfer_id = ${transferId}
          LIMIT 1
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.orElseSucceed((): ReadonlyArray<TransferRow> => []),
        );
        const row = rows[0];
        if (row === undefined) {
          pendingSetupMarkerCleanups.delete(transferId);
          return false;
        }
        const leasePaths = [...new Set([row.source_path, row.target_path])];
        const checkoutLeaseKeys = leasePaths.map((entry) => `checkout:${entry}`);
        return yield* withCheckpointRestoreReservation(
          fs,
          path,
          row.source_path,
          withWorkspaceLeases(
            checkoutLeaseKeys,
            withWorkspaceLeases(leasePaths, confirmTransferUnderLocks(row)),
          ),
        );
      }).pipe(
        Effect.orElseSucceed(() => false),
        Effect.ensuring(
          Effect.sync(() => {
            activeTransferIds.delete(transferId);
          }),
        ),
      ),
    );
  });

  const abortTransfer: WorktreeReuseService["Service"]["abortTransfer"] = Effect.fn(
    "WorktreeReuseService.abortTransfer",
  )(function* (transferId) {
    yield* Effect.ensuring(
      Effect.gen(function* () {
        pendingSetupMarkerCleanups.delete(transferId);
        const rows = yield* sql<TransferRow>`
          SELECT
            transfer_id, source_thread_id, target_thread_id, source_path, target_path,
            source_branch, source_head_sha, target_branch, target_base_commit,
            expected_common_dir, expected_git_dir,
            expected_common_dir_identity_json, expected_git_dir_identity_json,
            recovery_group_id, recovery_ref, stage
          FROM worktree_reuse_transfers
          WHERE transfer_id = ${transferId}
          LIMIT 1
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.orElseSucceed((): ReadonlyArray<TransferRow> => []),
        );
        const row = rows[0];
        if (row === undefined) return;
        yield* Effect.uninterruptible(
          reconcileTransferRow(row, { allowBoundCheck: true }).pipe(Effect.ignore({ log: true })),
        );
      }),
      Effect.sync(() => {
        activeTransferIds.delete(transferId);
      }),
    );
  });

  const recoverInterruptedTransfers: WorktreeReuseService["Service"]["recoverInterruptedTransfers"] =
    Effect.fn("WorktreeReuseService.recoverInterruptedTransfers")(function* () {
      const rows = yield* sql<TransferRow>`
        SELECT
          transfer_id, source_thread_id, target_thread_id, source_path, target_path,
          source_branch, source_head_sha, target_branch, target_base_commit,
          expected_common_dir, expected_git_dir,
          expected_common_dir_identity_json, expected_git_dir_identity_json,
          recovery_group_id, recovery_ref, stage
        FROM worktree_reuse_transfers
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed((): ReadonlyArray<TransferRow> => []),
      );
      for (const row of rows) {
        activeTransferIds.delete(row.transfer_id);
        yield* reconcileTransferRow(row, { allowBoundCheck: true }).pipe(
          Effect.ignore({ log: true }),
        );
      }
    });

  const ensurePathFreeOfTransfers: WorktreeReuseService["Service"]["ensurePathFreeOfTransfers"] =
    Effect.fn("WorktreeReuseService.ensurePathFreeOfTransfers")(function* (targetPath) {
      const canonicalTarget = yield* canonical(targetPath);
      const loadMatching = () =>
        sql<TransferRow>`
          SELECT
            transfer_id, source_thread_id, target_thread_id, source_path, target_path,
            source_branch, source_head_sha, target_branch, target_base_commit,
            expected_common_dir, expected_git_dir,
            expected_common_dir_identity_json, expected_git_dir_identity_json,
            recovery_group_id, recovery_ref, stage
          FROM worktree_reuse_transfers
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) =>
            Effect.filter(rows, (row) =>
              Effect.gen(function* () {
                const src = yield* canonical(row.source_path);
                const dst = yield* canonical(row.target_path);
                return (
                  contains(canonicalTarget, src) ||
                  contains(src, canonicalTarget) ||
                  contains(canonicalTarget, dst) ||
                  contains(dst, canonicalTarget)
                );
              }),
            ),
          ),
          Effect.option,
        );

      const initialOpt = yield* loadMatching();
      if (Option.isNone(initialOpt)) return false;
      if (initialOpt.value.length === 0) return true;

      for (const row of initialOpt.value) {
        if (activeTransferIds.has(row.transfer_id)) {
          return false;
        }
        yield* reconcileTransferRow(row, { allowBoundCheck: true, skipIfActive: true }).pipe(
          Effect.ignore({ log: true }),
        );
      }
      const remainingOpt = yield* loadMatching();
      return Option.isSome(remainingOpt) && remainingOpt.value.length === 0;
    });

  yield* recoverInterruptedTransfers().pipe(Effect.ignore({ log: true }));

  // Small internal helper called inside traced service operations.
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

  const inspectWorkingTreeEligibility = Effect.fnUntraced(function* (
    cwd: string,
    options?: { readonly sourceHead?: string; readonly targetBaseCommit?: string },
  ): Effect.fn.Return<
    { readonly ok: true } | { readonly ok: false; readonly reason: "dirty" | "ignored_files" }
  > {
    // Check working tree cleanliness: allow only disposable tool-owned ignored entries,
    // rejecting arbitrary ignored symlinks (e.g. `.env -> ../../prod.env`) and hidden tracked edits.
    const statusResult = yield* git
      .execute({
        operation: "WorktreeReuseService.status",
        cwd,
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
    let hasIgnoredEntries = false;
    for (const entry of entries) {
      if (entry.startsWith("!! ")) {
        hasIgnoredEntries = true;
        const relEntry = entry.slice(3);
        const normalized = relEntry.replace(/\/+$/, "");
        if (normalized === "") return { ok: false, reason: "ignored_files" };
        const entryStat = yield* fs
          .lstat(path.join(cwd, normalized))
          .pipe(Effect.orElseSucceed(() => null));
        if (entryStat === null) return { ok: false, reason: "ignored_files" };
        if (
          entryStat.type === "SymbolicLink" &&
          !DISPOSABLE_IGNORED_DIRECTORY_PATTERN.test(relEntry)
        ) {
          return { ok: false, reason: "ignored_files" };
        }
        const disposable = yield* isDisposableIgnoredEntry(cwd, relEntry).pipe(
          Effect.orElseSucceed(() => false),
        );
        if (!disposable) {
          return { ok: false, reason: "ignored_files" };
        }
        continue;
      }
      return { ok: false, reason: "dirty" };
    }

    // If retained ignored artifacts exist and `.gitignore` changed between commits, those files
    // could become visible untracked content after checkout; reject reuse before touching disk.
    if (
      hasIgnoredEntries &&
      options?.sourceHead !== undefined &&
      options.targetBaseCommit !== undefined &&
      options.sourceHead !== options.targetBaseCommit
    ) {
      const gitignoreDiff = yield* git
        .execute({
          operation: "WorktreeReuseService.checkGitignoreDiff",
          cwd,
          args: [
            "diff",
            "--name-only",
            "-z",
            options.sourceHead,
            options.targetBaseCommit,
            "--",
            ".gitignore",
            ":(glob)**/.gitignore",
          ],
          allowNonZeroExit: true,
          appendTruncationMarker: true,
          routine: true,
        })
        .pipe(Effect.option);
      if (
        Option.isNone(gitignoreDiff) ||
        gitignoreDiff.value.exitCode !== 0 ||
        gitignoreDiff.value.stdoutTruncated ||
        gitignoreDiff.value.stdout.length > 0
      ) {
        return { ok: false, reason: "ignored_files" };
      }
    }

    const hiddenChange = yield* hiddenTrackedChange(cwd).pipe(
      Effect.orElseSucceed(() => "hidden tracked check failed"),
    );
    if (hiddenChange !== null) {
      return { ok: false, reason: "dirty" };
    }
    // Reject even clean files carrying assume-unchanged / skip-worktree index flags because a
    // same-commit branch switch preserves them and can hide subsequent edits by the new task.
    const indexFlagged = yield* hasHiddenIndexFlags(cwd).pipe(Effect.orElseSucceed(() => true));
    if (indexFlagged) {
      return { ok: false, reason: "dirty" };
    }
    return { ok: true };
  });

  // Require source HEAD to be an ancestor of `targetBaseCommit` so commits pushed to an unmerged
  // feature branch can never bypass unmerged-change protection.
  const isSourceCommitMergedIntoBase = Effect.fn(
    "WorktreeReuseService.isSourceCommitMergedIntoBase",
  )(function* (sourcePath: string, sourceHead: string, targetBaseCommit: string) {
    if (sourceHead === targetBaseCommit) return true;
    const check = yield* git
      .execute({
        operation: "WorktreeReuseService.checkAncestor",
        cwd: sourcePath,
        args: ["merge-base", "--is-ancestor", sourceHead, targetBaseCommit],
        env: { LC_ALL: "C" },
        allowNonZeroExit: true,
        routine: true,
      })
      .pipe(Effect.option);
    return Option.isSome(check) && check.value.exitCode === 0;
  });

  // Matches GitVcsDriverCore.readWorktreeSparsePatterns: fall back to normal creation when target
  // commit configures `worktreeSparsePatternsPath` in `t3.json`.
  const targetHasSparseCheckoutConfig = Effect.fn(
    "WorktreeReuseService.targetHasSparseCheckoutConfig",
  )(function* (repositoryCwd: string, targetBaseCommit: string) {
    const projectFile = yield* git
      .execute({
        operation: "WorktreeReuseService.readTargetProjectFile",
        cwd: repositoryCwd,
        args: ["show", `${targetBaseCommit}:${T3_PROJECT_FILE_NAME}`],
        allowNonZeroExit: true,
        routine: true,
      })
      .pipe(Effect.option);
    if (Option.isNone(projectFile)) return true;
    if (projectFile.value.exitCode !== 0) return false;
    const parsed = parseT3ProjectFile(projectFile.value.stdout);
    return parsed?.worktreeSparsePatternsPath !== undefined;
  });

  const inspectCandidate = Effect.fn("WorktreeReuseService.inspectCandidate")(function* (input: {
    readonly sourceThreadId: ThreadId;
    readonly sourcePath: string;
    readonly targetThreadId: ThreadId;
    readonly targetPath: string;
    readonly targetCommonDirIdentity: WorkspaceCheckoutIdentity["commonDirIdentity"];
    readonly targetBaseCommit: string;
    readonly managedRoots: ReadonlyArray<string>;
    readonly serverDirectory: string;
    readonly canonicalCached: (target: string) => Effect.Effect<string>;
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
      targetThreadId,
      targetPath,
      targetCommonDirIdentity,
      targetBaseCommit,
      managedRoots,
      serverDirectory,
      canonicalCached,
    } = input;

    if (contains(sourcePath, serverDirectory)) {
      return { ok: false, reason: "busy" };
    }
    if (contains(sourcePath, targetPath) || contains(targetPath, sourcePath)) {
      return { ok: false, reason: "lease_conflict" };
    }
    if (!managedRoots.some((root) => root !== sourcePath && contains(root, sourcePath))) {
      return { ok: false, reason: "unsupported_workspace" };
    }

    // Verify under locks that `targetPath` does not alias any persisted thread, checkpoint,
    // snapshot, scheduled task, task folder, other preparation, transfer, or project path.
    const reservedDestinations = yield* loadReservedDestinationPaths(
      canonicalCached,
      targetThreadId,
    );
    if (reservedDestinations === null || overlapsAnyPath(targetPath, reservedDestinations)) {
      return { ok: false, reason: "shared_reference" };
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
      const transferSource = yield* canonicalCached(transfer.source_path);
      const transferTarget = yield* canonicalCached(transfer.target_path);
      if (
        contains(sourcePath, transferSource) ||
        contains(transferSource, sourcePath) ||
        contains(sourcePath, transferTarget) ||
        contains(transferTarget, sourcePath) ||
        contains(targetPath, transferSource) ||
        contains(transferSource, targetPath) ||
        contains(targetPath, transferTarget) ||
        contains(transferTarget, targetPath)
      ) {
        return { ok: false, reason: "lease_conflict" };
      }
    }

    // Never touch legacy task_folders checkouts (custom worktreeLayout or nested sub-repos).
    const taskFolderRowsOpt = yield* sql<{
      readonly root: string;
      readonly real_root: string;
      readonly project_path: string;
    }>`SELECT root, real_root, project_path FROM task_folders`.pipe(
      NodeSqliteClient.readOnly,
      Effect.option,
    );
    if (Option.isNone(taskFolderRowsOpt)) {
      return { ok: false, reason: "unsupported_workspace" };
    }
    const taskFolderRawPaths = new Set<string>();
    for (const tf of taskFolderRowsOpt.value) {
      if (tf.root) taskFolderRawPaths.add(tf.root);
      if (tf.real_root) taskFolderRawPaths.add(tf.real_root);
      if (tf.project_path) taskFolderRawPaths.add(tf.project_path);
    }
    const resolvedTaskFolderPaths = yield* Effect.forEach(
      [...taskFolderRawPaths],
      canonicalCached,
      { concurrency: 16 },
    );
    for (const resolvedTaskPath of resolvedTaskFolderPaths) {
      if (contains(sourcePath, resolvedTaskPath) || contains(resolvedTaskPath, sourcePath)) {
        return { ok: false, reason: "unsupported_workspace" };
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
      const resourceCanonical = yield* canonicalCached(thread.workspace.resources[0]!.checkoutRoot);
      if (resourceCanonical !== sourcePath) {
        return { ok: false, reason: "unsupported_workspace" };
      }
    } else if (thread.worktreePath === null || thread.branch === null) {
      // Legacy null-branch threads are recreated as scratch folders, not Git checkouts.
      return { ok: false, reason: "unsupported_workspace" };
    } else {
      if ((yield* canonicalCached(thread.worktreePath)) !== sourcePath) {
        return { ok: false, reason: "unsupported_workspace" };
      }
      // Require the exact two-segment managed layout enforced by restoreMissingWorktree.
      if (!(yield* isManagedWorktreePath(path.resolve(thread.worktreePath)))) {
        return { ok: false, reason: "unsupported_workspace" };
      }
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

    const groupId = thread.workspace !== undefined ? yield* fingerprint([sourcePath]) : null;

    // Fail-closed check for active runs, requests, restores, pending outbox effects,
    // existing recovery snapshots, bound scheduled tasks, and verification owners.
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
      SELECT 'outbox' AS kind FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${sourceThreadId} AND status NOT IN ('succeeded', 'cancelled')
      UNION ALL
      SELECT 'restore' AS kind FROM workspace_restores
        WHERE thread_id = ${sourceThreadId} AND stage != 'complete'
      UNION ALL
      SELECT 'snapshot_thread' AS kind FROM managed_worktree_snapshot_threads
        WHERE thread_id = ${sourceThreadId}
      UNION ALL
      SELECT 'snapshot_group' AS kind FROM managed_worktree_snapshots
        WHERE ${groupId} IS NOT NULL AND group_id = ${groupId}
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

    // Active workspace_preparations predicate matching ManagedWorktrees.ts: ignore already-completed
    // rows retained for storage cleanup, while still protecting genuinely in-flight preparations.
    const prepPathsOpt = yield* sql<{
      readonly target_path: string | null;
      readonly carry_path: string | null;
    }>`
      SELECT
        json_extract(r.value, '$.path') AS target_path,
        json_extract(r.value, '$.carryCheckoutRoot') AS carry_path
      FROM workspace_preparations p, json_each(p.payload_json, '$.resources') r
      WHERE json_valid(p.payload_json) = 1
        AND (
          json_extract(r.value, '$.ready') IS NOT 1
          OR EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs run
            WHERE run.thread_id = p.thread_id
              AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          )
          OR EXISTS (
            SELECT 1 FROM workspace_restores wr
            WHERE wr.thread_id = p.thread_id AND wr.stage != 'complete'
          )
          OR NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads t
            WHERE t.thread_id = p.thread_id
              AND (
                t.deleted_at IS NOT NULL
                OR (json_valid(t.payload_json) AND json_extract(t.payload_json, '$.workspace') IS NOT NULL)
              )
          )
        )
    `.pipe(NodeSqliteClient.readOnly, Effect.option);
    if (Option.isNone(prepPathsOpt)) return { ok: false, reason: "busy" };
    const prepPaths = new Set<string>();
    for (const row of prepPathsOpt.value) {
      if (row.target_path) prepPaths.add(row.target_path);
      if (row.carry_path) prepPaths.add(row.carry_path);
    }
    const resolvedPrepPaths = yield* Effect.forEach([...prepPaths], canonicalCached, {
      concurrency: 16,
    });
    for (const resolved of resolvedPrepPaths) {
      if (contains(sourcePath, resolved) || contains(resolved, sourcePath)) {
        return { ok: false, reason: "busy" };
      }
    }

    const shellOpt = yield* projections.getThreadShell(sourceThreadId).pipe(Effect.option);
    if (Option.isNone(shellOpt) || shellOpt.value === null) {
      return { ok: false, reason: "busy" };
    }
    if ((shellOpt.value.pendingBackgroundTasks?.length ?? 0) > 0) {
      return { ok: false, reason: "busy" };
    }

    // Deduplicated canonical shared-reference checks across all other threads (including deleted
    // multi-path groups), checkpoint scopes of non-deleted threads, and scheduled tasks targeting
    // explicit `existing_worktree` paths.
    const otherRefPathsOpt = yield* sql<{ readonly ref_path: string }>`
      SELECT DISTINCT ref_path FROM (
        SELECT json_extract(payload_json, '$.worktreePath') AS ref_path
        FROM orchestration_v2_projection_threads
        WHERE thread_id != ${sourceThreadId}
          AND json_valid(payload_json) = 1
          AND json_type(payload_json, '$.worktreePath') = 'text'
        UNION
        SELECT json_extract(payload_json, '$.projectWorkspaceRoot') AS ref_path
        FROM orchestration_v2_projection_threads
        WHERE thread_id != ${sourceThreadId}
          AND deleted_at IS NULL
          AND json_valid(payload_json) = 1
          AND json_type(payload_json, '$.projectWorkspaceRoot') = 'text'
        UNION
        SELECT json_extract(r.value, '$.checkoutRoot') AS ref_path
        FROM orchestration_v2_projection_threads t,
          json_each(t.payload_json, '$.workspace.resources') r
        WHERE t.thread_id != ${sourceThreadId}
          AND json_valid(t.payload_json) = 1
          AND json_type(t.payload_json, '$.workspace.resources') = 'array'
          AND json_type(r.value, '$.checkoutRoot') = 'text'
        UNION
        SELECT json_extract(s.payload_json, '$.cwd') AS ref_path
        FROM orchestration_v2_projection_checkpoint_scopes s
        JOIN orchestration_v2_projection_threads t ON t.thread_id = s.thread_id
        WHERE t.thread_id != ${sourceThreadId}
          AND t.deleted_at IS NULL
          AND json_valid(s.payload_json) = 1
          AND json_type(s.payload_json, '$.cwd') = 'text'
        UNION
        SELECT json_extract(r.value, '$.checkoutRoot') AS ref_path
        FROM orchestration_v2_projection_checkpoint_scopes s
        JOIN orchestration_v2_projection_threads t ON t.thread_id = s.thread_id,
          json_each(s.payload_json, '$.workspace.resources') r
        WHERE t.thread_id != ${sourceThreadId}
          AND t.deleted_at IS NULL
          AND json_valid(s.payload_json) = 1
          AND json_type(s.payload_json, '$.workspace.resources') = 'array'
          AND json_type(r.value, '$.checkoutRoot') = 'text'
        UNION
        SELECT json_extract(workspace_strategy_json, '$.worktreePath') AS ref_path
        FROM scheduled_tasks
        WHERE workspace_strategy_json IS NOT NULL
          AND json_valid(workspace_strategy_json) = 1
          AND json_extract(workspace_strategy_json, '$.type') = 'existing_worktree'
          AND json_type(workspace_strategy_json, '$.worktreePath') = 'text'
      )
      WHERE ref_path IS NOT NULL AND ref_path != ''
    `.pipe(NodeSqliteClient.readOnly, Effect.option);
    if (Option.isNone(otherRefPathsOpt)) {
      return { ok: false, reason: "shared_reference" };
    }
    const resolvedOtherPaths = yield* Effect.forEach(
      otherRefPathsOpt.value,
      (row) => canonicalCached(row.ref_path),
      { concurrency: 16 },
    );
    for (const resolved of resolvedOtherPaths) {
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
    const resolvedProjectPaths = yield* Effect.forEach(
      projectRowsOpt.value.filter((row) => Boolean(row.source_path)),
      (row) => canonicalCached(row.source_path),
      { concurrency: 16 },
    );
    for (const resolvedProjectPath of resolvedProjectPaths) {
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
    // Verify persisted workspace resource identity (including directory inode/birthtime)
    // so independently recreated checkouts at the same path/gitdir name are rejected.
    if (thread.workspace !== undefined) {
      const expected = thread.workspace.resources[0]!.identity;
      const verified = yield* resolver.verify(expected).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (
        !verified ||
        identity.checkoutRoot !== (yield* canonicalCached(expected.checkoutRoot)) ||
        (yield* canonicalCached(identity.gitDir)) !== (yield* canonicalCached(expected.gitDir)) ||
        (yield* canonicalCached(identity.commonDir)) !==
          (yield* canonicalCached(expected.commonDir)) ||
        !sameDirectoryIdentity(identity.gitDirIdentity, expected.gitDirIdentity, platform) ||
        !sameDirectoryIdentity(identity.commonDirIdentity, expected.commonDirIdentity, platform)
      ) {
        return { ok: false, reason: "unsupported_workspace" };
      }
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
    const head = yield* readHeadBranchAndSha(sourcePath);
    if (head === null) {
      return { ok: false, reason: "dirty" };
    }
    const sourceHead = head.headSha;
    const sourceBranch = head.branch;

    const treeEligibility = yield* inspectWorkingTreeEligibility(sourcePath, {
      sourceHead,
      targetBaseCommit,
    });
    if (!treeEligibility.ok) {
      return treeEligibility;
    }

    const mergedIntoBase = yield* isSourceCommitMergedIntoBase(
      sourcePath,
      sourceHead,
      targetBaseCommit,
    );
    if (!mergedIntoBase) {
      return { ok: false, reason: "unmerged_changes" };
    }

    return { ok: true, thread, identity, sourceHead, sourceBranch };
  });

  // Small internal helper computing deterministic recovery identifiers before journaling.
  const planSourceRecovery = Effect.fnUntraced(function* (input: {
    readonly thread: typeof CandidateThreadPayload.Type;
    readonly identity: WorkspaceCheckoutIdentity;
    readonly sourceBranch: string;
  }) {
    if (input.thread.workspace !== undefined) {
      const groupId = yield* fingerprint([input.identity.checkoutRoot]);
      return {
        recoveryGroupId: groupId,
        recoveryRef: `refs/t3/worktree-cleanup/${groupId}/0`,
      };
    }
    if (input.thread.branch === null || input.thread.branch === input.sourceBranch) {
      return { recoveryGroupId: null, recoveryRef: null };
    }
    const key = yield* sha256Hex(yield* workspaceKey(input.identity.checkoutRoot));
    return {
      recoveryGroupId: null,
      recoveryRef: `refs/t3/removed-worktrees/${key}/heads/${input.sourceBranch}`,
    };
  });

  const preserveSourceRecovery = Effect.fn("WorktreeReuseService.preserveSourceRecovery")(
    function* (input: {
      readonly thread: typeof CandidateThreadPayload.Type;
      readonly identity: WorkspaceCheckoutIdentity;
      readonly sourceHead: string;
      readonly sourceBranch: string;
      readonly commonDir: string;
      readonly recoveryGroupId: string | null;
      readonly recoveryRef: string | null;
    }) {
      const {
        thread,
        identity,
        sourceHead,
        sourceBranch,
        commonDir,
        recoveryGroupId,
        recoveryRef,
      } = input;
      if (thread.workspace !== undefined && recoveryGroupId !== null && recoveryRef !== null) {
        const retained = yield* withWorkspaceLease(
          commonDir,
          Effect.gen(function* () {
            if (!(yield* isNonSymbolicRef(commonDir, recoveryRef))) {
              return false;
            }
            return yield* git
              .execute({
                operation: "WorktreeReuseService.retainCleanupRef",
                cwd: identity.checkoutRoot,
                args: ["update-ref", "--no-deref", recoveryRef, sourceHead],
              })
              .pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              );
          }),
        );
        if (!retained) return false;
        const snapshotPayload = yield* encodeManagedWorktreeSnapshot({
          id: recoveryGroupId,
          threads: [{ id: thread.id, workspace: thread.workspace }],
          resources: [
            {
              identity,
              branch: sourceBranch,
              commit: sourceHead,
              ref: recoveryRef,
              removed: true,
            },
          ],
        });
        yield* sql`
          INSERT INTO managed_worktree_snapshots (group_id, payload_json)
          VALUES (${recoveryGroupId}, ${snapshotPayload})
          ON CONFLICT(group_id) DO UPDATE SET payload_json = excluded.payload_json
        `;
        return true;
      }

      const existingSaved = yield* git.findSavedWorktreeHead({
        cwd: identity.checkoutRoot,
        path: identity.checkoutRoot,
      });
      if (existingSaved === null && recoveryRef === null) return true;
      return yield* withWorkspaceLease(
        commonDir,
        Effect.gen(function* () {
          // Validate both target and pre-existing saved refs BEFORE mutating anything.
          if (recoveryRef !== null && !(yield* isNonSymbolicRef(commonDir, recoveryRef))) {
            return false;
          }
          if (
            existingSaved !== null &&
            !(yield* isNonSymbolicRef(commonDir, existingSaved.savedRef))
          ) {
            return false;
          }
          if (existingSaved !== null) {
            const deletedExisting = yield* git
              .execute({
                operation: "WorktreeReuseService.deleteLegacySavedHead",
                cwd: identity.checkoutRoot,
                args: [
                  "-c",
                  "core.hooksPath=/dev/null",
                  "update-ref",
                  "--no-deref",
                  "-d",
                  existingSaved.savedRef,
                ],
                allowNonZeroExit: true,
              })
              .pipe(
                Effect.map((res) => res.exitCode === 0),
                Effect.orElseSucceed(() => false),
              );
            if (!deletedExisting) return false;
          }
          if (recoveryRef === null) return true;
          return yield* git
            .execute({
              operation: "WorktreeReuseService.retainLegacyHead",
              cwd: identity.checkoutRoot,
              args: [
                "-c",
                "core.hooksPath=/dev/null",
                "update-ref",
                "--no-deref",
                recoveryRef,
                sourceHead,
              ],
            })
            .pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
        }),
      );
    },
  );

  // Small internal helper resolving a non-colliding target branch before journaling the transfer.
  const resolveAbsentTargetBranch = Effect.fnUntraced(function* (
    repositoryCwd: string,
    commonDir: string,
    newBranch: string,
    generatedBranchName?: GitVcsDriver.CreateWorktreeOptions["generatedBranchName"],
  ) {
    const isAbsent = Effect.fnUntraced(function* (candidate: string) {
      if (
        trimAsciiWhitespace(candidate).length === 0 ||
        candidate.startsWith("-") ||
        candidate.includes("@{")
      ) {
        return false;
      }
      const validFormat = yield* git
        .execute({
          operation: "WorktreeReuseService.checkNewBranchFormat",
          cwd: repositoryCwd,
          args: ["check-ref-format", `refs/heads/${candidate}`],
          allowNonZeroExit: true,
          routine: true,
        })
        .pipe(
          Effect.map((res) => res.exitCode === 0),
          Effect.orElseSucceed(() => false),
        );
      if (!validFormat) return false;
      const refAbsent = yield* git
        .execute({
          operation: "WorktreeReuseService.checkNewBranchAbsent",
          cwd: repositoryCwd,
          args: ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`],
          allowNonZeroExit: true,
          routine: true,
        })
        .pipe(
          Effect.map((res) => res.exitCode === 1),
          Effect.orElseSucceed(() => false),
        );
      if (!refAbsent) return false;
      return !(yield* hasExistingTransferBranchMetadata(commonDir, candidate));
    });

    if (generatedBranchName === undefined) {
      return (yield* isAbsent(newBranch)) ? newBranch : null;
    }
    const baseName = trimAsciiWhitespace(generatedBranchName.branch);
    if (baseName.length === 0 || baseName.startsWith("-") || baseName.includes("@{")) return null;
    if (generatedBranchName.exactName) {
      return (yield* isAbsent(baseName)) ? baseName : null;
    }
    if (yield* isAbsent(baseName)) return baseName;
    for (let suffix = 2; suffix <= 20; suffix++) {
      const candidate = `${baseName}-${suffix}`;
      if (yield* isAbsent(candidate)) return candidate;
    }
    return null;
  });

  // Mirrors GitVcsDriverCore.resolveBranchBase so branch metadata matches normal creation.
  const resolveBranchBase = Effect.fnUntraced(function* (cwd: string, refName: string) {
    const resolved = yield* git
      .execute({
        operation: "WorktreeReuseService.resolveBranchBase",
        cwd,
        args: ["rev-parse", "--symbolic-full-name", "--verify", "--end-of-options", refName],
        allowNonZeroExit: true,
        routine: true,
      })
      .pipe(Effect.option);
    if (Option.isNone(resolved)) return null;
    if (resolved.value.exitCode !== 0) {
      if (refName === "HEAD" || refName === "@" || refName.startsWith("refs/")) {
        return null;
      }
      const remoteName = yield* git
        .resolvePrimaryRemoteName(cwd)
        .pipe(Effect.orElseSucceed(() => null));
      if (
        remoteName !== null &&
        (yield* git
          .remoteBranchExists({ cwd, remoteName, refName })
          .pipe(Effect.orElseSucceed(() => false)))
      ) {
        return { baseRef: `refs/remotes/${remoteName}/${refName}`, branchName: refName };
      }
      return null;
    }
    const ref = trimAsciiWhitespace(resolved.value.stdout);
    if (ref.startsWith("refs/heads/")) {
      return { baseRef: ref, branchName: ref.slice("refs/heads/".length) };
    }
    if (!ref.startsWith("refs/remotes/")) return null;
    const remotesResult = yield* git
      .execute({
        operation: "WorktreeReuseService.listRemotesForBase",
        cwd,
        args: ["remote"],
        allowNonZeroExit: true,
        routine: true,
      })
      .pipe(Effect.option);
    if (Option.isNone(remotesResult) || remotesResult.value.exitCode !== 0) return null;
    const remoteNames = parseRemoteNames(remotesResult.value.stdout);
    const parsed = parseRemoteRefWithRemoteNames(ref.slice("refs/remotes/".length), remoteNames);
    return parsed ? { baseRef: ref, branchName: parsed.branchName } : null;
  });

  // Small internal helper using GitVcsDriver.writeConfigValue for config.lock retry parity.
  const writeNewBranchMetadata = Effect.fnUntraced(function* (input: {
    readonly repositoryCwd: string;
    readonly branch: string;
    readonly startSha: string;
    readonly startPoint?: string | undefined;
    readonly baseRefName?: string | undefined;
  }) {
    const rawStartPoint = input.startPoint ? trimAsciiWhitespace(input.startPoint) : "";
    if (rawStartPoint) {
      const startPoint = rawStartPoint === "-" ? "@{-1}" : rawStartPoint;
      const startRef = yield* git
        .execute({
          operation: "WorktreeReuseService.resolveStartPoint",
          cwd: input.repositoryCwd,
          args: ["rev-parse", "--symbolic-full-name", startPoint],
          allowNonZeroExit: true,
          routine: true,
        })
        .pipe(
          Effect.map((result) => (result.exitCode === 0 ? trimAsciiWhitespace(result.stdout) : "")),
          Effect.orElseSucceed(() => ""),
        );
      if (startRef.startsWith("refs/remotes/")) {
        yield* git
          .execute({
            operation: "WorktreeReuseService.trackStartPoint",
            cwd: input.repositoryCwd,
            args: ["branch", `--set-upstream-to=${startRef}`, "--", input.branch],
            writesSharedConfig: true,
          })
          .pipe(Effect.ignore({ log: true }));
      }
    }
    yield* git
      .writeConfigValue({
        cwd: input.repositoryCwd,
        key: worktreeStartShaConfigKey(input.branch),
        value: input.startSha,
      })
      .pipe(Effect.ignore);
    const refInput = input.baseRefName ? trimAsciiWhitespace(input.baseRefName) : "";
    if (!refInput) return;
    const base = yield* resolveBranchBase(input.repositoryCwd, refInput);
    if (base === null) return;
    yield* git
      .writeConfigValue({
        cwd: input.repositoryCwd,
        key: `branch.${input.branch}.t3-merge-base`,
        value: base.branchName,
      })
      .pipe(Effect.ignore);
    if (base.baseRef.startsWith("refs/remotes/")) {
      yield* git
        .writeConfigValue({
          cwd: input.repositoryCwd,
          key: `branch.${input.branch}.t3-merge-base-ref`,
          value: base.baseRef,
        })
        .pipe(Effect.ignore);
    }
  });

  const tryAcquire: WorktreeReuseService["Service"]["tryAcquire"] = Effect.fn(
    "WorktreeReuseService.tryAcquire",
  )(function* (input) {
    const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null || settings.botWorktreeReuse !== true) {
      return null;
    }
    if (
      trimAsciiWhitespace(input.newBranch).length === 0 ||
      input.newBranch.startsWith("-") ||
      input.newBranch.includes("@{")
    ) {
      return null;
    }

    if (input.inheritedSourceBase !== true) {
      const projectSettings = resolveProjectSettings(settings, input.projectId).settings;
      const policyAllowed = yield* assertWorktreeMainBranchPolicy({
        git,
        settings: projectSettings,
        cwd: input.repositoryCwd,
        refName: input.targetBaseRef,
        baseRefName: input.baseRefName,
        childWorktree: input.childWorktree,
        operation: "WorktreeReuseService.tryAcquire",
      }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!policyAllowed) {
        return null;
      }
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

    // Match `GitVcsDriverCore.createWorktree`: refuse reusing an enclosing repository when the
    // project directory is an untracked subfolder.
    const prefixResult = yield* git
      .execute({
        operation: "WorktreeReuseService.checkRepositoryPrefix",
        cwd: input.repositoryCwd,
        args: ["rev-parse", "--show-prefix"],
        allowNonZeroExit: true,
        routine: true,
      })
      .pipe(Effect.option);
    if (Option.isNone(prefixResult) || prefixResult.value.exitCode !== 0) {
      return null;
    }
    if (prefixResult.value.stdout.trim() !== "") {
      const trackedSubfolder = yield* git
        .execute({
          operation: "WorktreeReuseService.checkTrackedSubfolder",
          cwd: input.repositoryCwd,
          args: ["rev-parse", "--verify", "--quiet", "HEAD:./"],
          allowNonZeroExit: true,
          routine: true,
        })
        .pipe(
          Effect.map((res) => res.exitCode === 0),
          Effect.orElseSucceed(() => false),
        );
      if (!trackedSubfolder) {
        return null;
      }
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

    // Fall back to normal provisioning if target commit configures sparse checkout in t3.json.
    if (yield* targetHasSparseCheckoutConfig(input.repositoryCwd, targetBaseCommit)) {
      return null;
    }

    // Legacy path skips `git.createWorktree`'s submodule init; fall back to normal creation when target has `.gitmodules`.
    if (input.targetPath === null) {
      const hasGitmodules = yield* git
        .execute({
          operation: "WorktreeReuseService.checkTargetGitmodules",
          cwd: input.repositoryCwd,
          args: ["ls-tree", "--full-tree", "--name-only", targetBaseCommit, "--", ".gitmodules"],
          allowNonZeroExit: true,
          routine: true,
        })
        .pipe(
          Effect.map((res) => res.exitCode !== 0 || res.stdout.trim().length > 0),
          Effect.orElseSucceed(() => true),
        );
      if (hasGitmodules) {
        return null;
      }
    }

    const canonicalCached = makeCanonicalizer();
    const targetCommonDir = yield* canonicalCached(targetRepoIdentity.commonDir);
    const managedRoots = yield* managedRootsFor(settings);
    const serverDirectory = yield* canonicalCached(workingDirectory);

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
            AND json_type(t.payload_json, '$.branch') = 'text'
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
        AND t.thread_id NOT LIKE ${BOT_LANE_SQL_PATTERN}
        AND NOT EXISTS (SELECT 1 FROM scheduled_tasks st WHERE st.thread_id = t.thread_id)
        AND NOT EXISTS (SELECT 1 FROM managed_worktree_snapshot_threads mst WHERE mst.thread_id = t.thread_id)
        AND json_valid(t.payload_json) = 1
        AND (
          (
            json_type(t.payload_json, '$.workspace.resources') = 'array'
            AND json_array_length(t.payload_json, '$.workspace.resources') = 1
            AND json_extract(t.payload_json, '$.workspace.resources[0].ownership') = 'managed'
            AND json_type(t.payload_json, '$.workspace.resources[0].checkoutRoot') = 'text'
          )
          OR (
            json_type(t.payload_json, '$.workspace') IS NULL
            AND json_type(t.payload_json, '$.worktreePath') = 'text'
            AND json_type(t.payload_json, '$.branch') = 'text'
          )
        )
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
            AND COALESCE(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') != 'fork'
            AND (
              (${botThreadId} IS NOT NULL AND json_extract(t.payload_json, '$.lineage.parentThreadId') = ${botThreadId})
              OR json_extract(t.payload_json, '$.lineage.parentThreadId') LIKE ${BOT_LANE_SQL_PATTERN}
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

    const rawExplicitTargetPath = input.targetPath !== null ? path.resolve(input.targetPath) : null;
    let explicitTargetPath: string | null = null;
    if (rawExplicitTargetPath !== null) {
      if (!(yield* pathMissing(rawExplicitTargetPath))) {
        return null;
      }
      explicitTargetPath = yield* canonicalCached(rawExplicitTargetPath);
      if (
        !managedRoots.some(
          (root) => contains(root, explicitTargetPath!) && explicitTargetPath !== root,
        )
      ) {
        return null;
      }
    }

    let inspectedCount = 0;
    let lastSkipReason: WorktreeReuseSkipReason = "no_candidate";
    const seenPaths = new Set<string>();

    const initialReservedDestinations =
      explicitTargetPath === null
        ? yield* loadReservedDestinationPaths(canonicalCached, input.targetThreadId)
        : null;
    if (explicitTargetPath === null && initialReservedDestinations === null) {
      return null;
    }

    for (const row of eligibleRows) {
      if (inspectedCount >= MAX_CANDIDATE_INSPECTIONS) break;
      const sourceThreadId = ThreadId.make(row.thread_id);
      if (isBotLaneThreadId(sourceThreadId)) continue;
      const exists = yield* fs.exists(row.worktree_path).pipe(Effect.orElseSucceed(() => false));
      if (!exists) continue;
      const rawResolvedSourcePath = path.resolve(row.worktree_path);
      const sourcePath = yield* canonicalCached(rawResolvedSourcePath);
      if (seenPaths.has(sourcePath)) continue;
      seenPaths.add(sourcePath);

      if (inFlightSourcePaths.has(sourcePath)) {
        lastSkipReason = "lease_conflict";
        continue;
      }

      const allocatedTarget =
        explicitTargetPath !== null && rawExplicitTargetPath !== null
          ? { rawPath: rawExplicitTargetPath, canonicalPath: explicitTargetPath }
          : yield* allocateLegacyTargetPath(
              input.repositoryCwd,
              targetCommonDir,
              input.newBranch,
              settings.worktreesDirectory,
              initialReservedDestinations!,
            );
      if (allocatedTarget === null) {
        return null;
      }
      const rawTargetPath = allocatedTarget.rawPath;
      const allocatedTargetPath = allocatedTarget.canonicalPath;

      inspectedCount += 1;
      inFlightSourcePaths.add(sourcePath);

      // Lock both canonical and path.resolve keys so storageCleanup/restoreMissingWorktree
      // (which lock path.resolve on symlinked worktrees directories) mutually exclude reuse.
      const pathLeaseKeys = [
        ...new Set([sourcePath, rawResolvedSourcePath, allocatedTargetPath, rawTargetPath]),
      ];
      const checkoutLeaseKeys = pathLeaseKeys.map((entry) => `checkout:${entry}`);

      const attemptResult = yield* Effect.ensuring(
        // Match ManagedWorktrees/WorkspaceCleanup/CheckpointRollback lock order:
        // checkpoint restore reservation -> checkout:* leases -> path leases.
        withCheckpointRestoreReservation(
          fs,
          path,
          sourcePath,
          withWorkspaceLeases(
            checkoutLeaseKeys,
            withWorkspaceLeases(
              pathLeaseKeys,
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
                  canonicalCached,
                });
                if (!inspected.ok) {
                  return { ok: false as const, reason: inspected.reason };
                }
                if (
                  !(yield* pathMissing(rawTargetPath)) ||
                  (yield* canonical(rawTargetPath)) !== allocatedTargetPath ||
                  !(yield* validateSafeDestinationPath(allocatedTargetPath, managedRoots))
                ) {
                  return { ok: false as const, reason: "lease_conflict" as const };
                }

                // Resolve the final target branch name and prove it and its metadata are absent
                // before journaling so creation has no intermediate rename or config clobber window.
                const targetBranch = yield* resolveAbsentTargetBranch(
                  input.repositoryCwd,
                  targetCommonDir,
                  input.newBranch,
                  input.generatedBranchName,
                );
                if (targetBranch === null) {
                  return { ok: false as const, reason: "checkout_failed" as const };
                }

                const untrackedSetupMarkers = yield* listUntrackedSetupMarkers(sourcePath);
                const recoveryPlan = yield* planSourceRecovery({
                  thread: inspected.thread,
                  identity: inspected.identity,
                  sourceBranch: inspected.sourceBranch,
                });
                const commonDirIdentityJsonOpt = yield* encodeDirectoryIdentity(
                  inspected.identity.commonDirIdentity,
                ).pipe(Effect.option);
                const gitDirIdentityJsonOpt = yield* encodeDirectoryIdentity(
                  inspected.identity.gitDirIdentity,
                ).pipe(Effect.option);
                if (
                  Option.isNone(commonDirIdentityJsonOpt) ||
                  Option.isNone(gitDirIdentityJsonOpt)
                ) {
                  return { ok: false as const, reason: "unsupported_workspace" as const };
                }

                return yield* Effect.uninterruptibleMask((restore) =>
                  Effect.gen(function* () {
                    const transferId = yield* random.uuidV4().pipe(Effect.orDie);
                    const now = DateTime.formatIso(yield* DateTime.now);
                    const transferRow: TransferRow = {
                      transfer_id: transferId,
                      source_thread_id: sourceThreadId,
                      target_thread_id: input.targetThreadId,
                      source_path: sourcePath,
                      target_path: allocatedTargetPath,
                      source_branch: inspected.sourceBranch,
                      source_head_sha: inspected.sourceHead,
                      target_branch: targetBranch,
                      target_base_commit: targetBaseCommit,
                      expected_common_dir: inspected.identity.commonDir,
                      expected_git_dir: inspected.identity.gitDir,
                      expected_common_dir_identity_json: commonDirIdentityJsonOpt.value,
                      expected_git_dir_identity_json: gitDirIdentityJsonOpt.value,
                      recovery_group_id: recoveryPlan.recoveryGroupId,
                      recovery_ref: recoveryPlan.recoveryRef,
                      stage: "moving",
                    };
                    // Register before SQL insert so concurrent `ensurePathFreeOfTransfers` reads
                    // on separate SQLite worker threads always observe the transfer as active.
                    activeTransferIds.add(transferId);
                    let completed = false;
                    return yield* Effect.gen(function* () {
                      const inserted = yield* sql`
                        INSERT INTO worktree_reuse_transfers (
                          transfer_id, source_thread_id, target_thread_id, source_path, target_path,
                          source_branch, source_head_sha, target_branch, target_base_commit,
                          expected_common_dir, expected_git_dir,
                          expected_common_dir_identity_json, expected_git_dir_identity_json,
                          recovery_group_id, recovery_ref, stage, created_at
                        ) VALUES (
                          ${transferRow.transfer_id}, ${transferRow.source_thread_id},
                          ${transferRow.target_thread_id}, ${transferRow.source_path},
                          ${transferRow.target_path}, ${transferRow.source_branch},
                          ${transferRow.source_head_sha}, ${transferRow.target_branch},
                          ${transferRow.target_base_commit}, ${transferRow.expected_common_dir},
                          ${transferRow.expected_git_dir},
                          ${transferRow.expected_common_dir_identity_json},
                          ${transferRow.expected_git_dir_identity_json},
                          ${transferRow.recovery_group_id}, ${transferRow.recovery_ref},
                          'moving', ${now}
                        )
                      `.pipe(
                        Effect.as(true),
                        Effect.orElseSucceed(() => false),
                      );
                      if (!inserted) {
                        return { ok: false as const, reason: "lease_conflict" as const };
                      }

                      const rollbackCurrentTransfer = reconcileTransferUnderLocks(transferRow, {
                        allowBoundCheck: false,
                      }).pipe(Effect.ignore({ log: true }));

                      return yield* Effect.gen(function* () {
                        const preserved = yield* preserveSourceRecovery({
                          thread: inspected.thread,
                          identity: inspected.identity,
                          sourceHead: inspected.sourceHead,
                          sourceBranch: inspected.sourceBranch,
                          commonDir: targetCommonDir,
                          recoveryGroupId: recoveryPlan.recoveryGroupId,
                          recoveryRef: recoveryPlan.recoveryRef,
                        }).pipe(Effect.orElseSucceed(() => false));
                        if (!preserved) {
                          yield* rollbackCurrentTransfer;
                          return { ok: false as const, reason: "checkout_failed" as const };
                        }

                        const parentReady = yield* fs
                          .makeDirectory(path.dirname(allocatedTargetPath), { recursive: true })
                          .pipe(
                            Effect.as(true),
                            Effect.orElseSucceed(() => false),
                          );
                        if (
                          !parentReady ||
                          !(yield* verifyMoveDestinationReady(allocatedTargetPath, managedRoots))
                        ) {
                          yield* rollbackCurrentTransfer;
                          return { ok: false as const, reason: "checkout_failed" as const };
                        }

                        yield* git.stopWorktreeIndexRefresh(sourcePath).pipe(Effect.ignore);
                        const moved = yield* restore(
                          withWorkspaceLease(
                            targetCommonDir,
                            Effect.gen(function* () {
                              if (
                                !(yield* verifyMoveDestinationReady(
                                  allocatedTargetPath,
                                  managedRoots,
                                ))
                              ) {
                                return false;
                              }
                              if (!(yield* matchesTransferIdentity(sourcePath, transferRow))) {
                                return false;
                              }
                              const preMoveHead = yield* readHeadBranchAndSha(sourcePath);
                              if (
                                preMoveHead === null ||
                                preMoveHead.branch !== transferRow.source_branch ||
                                preMoveHead.headSha !== transferRow.source_head_sha
                              ) {
                                return false;
                              }
                              const preMoveTree = yield* inspectWorkingTreeEligibility(sourcePath, {
                                sourceHead: transferRow.source_head_sha,
                                targetBaseCommit,
                              });
                              if (!preMoveTree.ok) {
                                return false;
                              }
                              return yield* git
                                .execute({
                                  operation: "WorktreeReuseService.moveWorktree",
                                  cwd: input.repositoryCwd,
                                  args: ["worktree", "move", "--", sourcePath, allocatedTargetPath],
                                })
                                .pipe(
                                  Effect.as(true),
                                  Effect.orElseSucceed(() => false),
                                );
                            }),
                          ),
                        );
                        if (!moved) {
                          yield* rollbackCurrentTransfer;
                          return { ok: false as const, reason: "checkout_failed" as const };
                        }

                        const markedMoved = yield* sql<{ readonly transfer_id: string }>`
                        UPDATE worktree_reuse_transfers
                        SET stage = 'moved'
                        WHERE transfer_id = ${transferId} AND stage = 'moving'
                        RETURNING transfer_id
                      `.pipe(
                          Effect.map((rows) => rows.length === 1),
                          Effect.orElseSucceed(() => false),
                        );
                        if (!markedMoved) {
                          yield* rollbackCurrentTransfer;
                          return { ok: false as const, reason: "checkout_failed" as const };
                        }

                        // Never use `-f` or `reset --hard`, and refuse overwriting ignored files.
                        // Hold repository branch lease across checkout + metadata writes so concurrent
                        // rollback cleanup cannot race on branch refs or transfer-owned config keys.
                        const checkedOutAndRecorded = yield* withWorkspaceLease(
                          targetCommonDir,
                          withSharedRepositoryBranchLease(
                            targetCommonDir,
                            Effect.gen(function* () {
                              if (
                                !(yield* matchesTransferIdentity(allocatedTargetPath, transferRow))
                              ) {
                                return false;
                              }
                              const preCheckoutHead =
                                yield* readHeadBranchAndSha(allocatedTargetPath);
                              if (
                                preCheckoutHead === null ||
                                preCheckoutHead.branch !== transferRow.source_branch ||
                                preCheckoutHead.headSha !== transferRow.source_head_sha
                              ) {
                                return false;
                              }
                              const preCheckoutTree = yield* inspectWorkingTreeEligibility(
                                allocatedTargetPath,
                                {
                                  sourceHead: transferRow.source_head_sha,
                                  targetBaseCommit,
                                },
                              );
                              if (!preCheckoutTree.ok) {
                                return false;
                              }
                              if (
                                yield* hasExistingTransferBranchMetadata(
                                  targetCommonDir,
                                  targetBranch,
                                )
                              ) {
                                return false;
                              }
                              // Journal `creating_branch` intent BEFORE creating the ref, then create
                              // the branch atomically with `--create-reflog` ownership evidence so a
                              // crash between ref creation and `checked_out` still cleans it up.
                              const markedCreatingBranch = yield* sql<{
                                readonly transfer_id: string;
                              }>`
                                UPDATE worktree_reuse_transfers
                                SET stage = 'creating_branch'
                                WHERE transfer_id = ${transferId} AND stage = 'moved'
                                RETURNING transfer_id
                              `.pipe(
                                Effect.map((rows) => rows.length === 1),
                                Effect.orElseSucceed(() => false),
                              );
                              if (!markedCreatingBranch) return false;

                              const createdBranch = yield* git
                                .execute({
                                  operation: "WorktreeReuseService.createTargetBranch",
                                  cwd: targetCommonDir,
                                  args: [
                                    "--git-dir",
                                    targetCommonDir,
                                    "update-ref",
                                    "--no-deref",
                                    "--create-reflog",
                                    "-m",
                                    transferBranchReflogMarker(transferId),
                                    `refs/heads/${targetBranch}`,
                                    targetBaseCommit,
                                    "",
                                  ],
                                  env: { LANGUAGE: "C" },
                                })
                                .pipe(
                                  Effect.as(true),
                                  Effect.orElseSucceed(() => false),
                                );
                              if (!createdBranch) return false;

                              const markedCheckedOut = yield* sql<{ readonly transfer_id: string }>`
                                UPDATE worktree_reuse_transfers
                                SET stage = 'checked_out'
                                WHERE transfer_id = ${transferId} AND stage = 'creating_branch'
                                RETURNING transfer_id
                              `.pipe(
                                Effect.map((rows) => rows.length === 1),
                                Effect.orElseSucceed(() => false),
                              );
                              if (!markedCheckedOut) return false;

                              yield* writeNewBranchMetadata({
                                repositoryCwd: input.repositoryCwd,
                                branch: targetBranch,
                                startSha: targetBaseCommit,
                                startPoint: input.targetBaseRef,
                                baseRefName: input.baseRefName,
                              });

                              const checkedOut = yield* restore(
                                git
                                  .execute({
                                    operation: "WorktreeReuseService.checkoutNewBranch",
                                    cwd: allocatedTargetPath,
                                    args: [
                                      "checkout",
                                      "--no-overwrite-ignore",
                                      "--quiet",
                                      targetBranch,
                                      "--",
                                    ],
                                    env: { LANGUAGE: "C" },
                                  })
                                  .pipe(
                                    Effect.as(true),
                                    Effect.orElseSucceed(() => false),
                                  ),
                              );
                              return checkedOut;
                            }),
                          ),
                        );
                        if (!checkedOutAndRecorded) {
                          yield* rollbackCurrentTransfer;
                          return { ok: false as const, reason: "checkout_failed" as const };
                        }

                        // Reverify branch, commit, cleanliness, ignored-file eligibility, and hidden
                        // index flags BEFORE handing off so a post-checkout hook or concurrent write
                        // cannot detach/switch HEAD or introduce private ignored files / hidden edits.
                        const verifiedCheckout = yield* readHeadBranchAndSha(allocatedTargetPath);
                        const postCheckoutTree =
                          yield* inspectWorkingTreeEligibility(allocatedTargetPath);
                        if (
                          verifiedCheckout === null ||
                          verifiedCheckout.branch !== targetBranch ||
                          verifiedCheckout.headSha !== targetBaseCommit ||
                          !postCheckoutTree.ok
                        ) {
                          yield* rollbackCurrentTransfer;
                          return { ok: false as const, reason: "checkout_failed" as const };
                        }

                        // Defer removing untracked `.t3/setup-*` markers until `confirmTransfer`
                        // so aborting or crashing before durable binding preserves source markers.
                        if (untrackedSetupMarkers.length > 0) {
                          pendingSetupMarkerCleanups.set(transferId, {
                            targetPath: allocatedTargetPath,
                            markers: untrackedSetupMarkers,
                          });
                        }

                        yield* removeEmptyWorkspaceContainer(sourcePath, managedRoots);

                        const acquisition: ReusedWorktreeAcquisition = {
                          transferId,
                          worktreePath: allocatedTargetPath,
                          branch: targetBranch,
                          baseCommit: targetBaseCommit,
                          sourceThreadId,
                          sourcePath,
                          sameCommit: inspected.sourceHead === targetBaseCommit,
                        };
                        // Hand off ownership synchronously inside the uninterruptible region before
                        // suppressing inner rollback so a pending interrupt on mask exit always reaches
                        // the caller's `abortTransfer`.
                        input.onAcquired?.(acquisition);
                        completed = true;

                        yield* Effect.logInfo("worktree_reuse_succeeded", {
                          transferId,
                          targetThreadId: input.targetThreadId,
                          sourceThreadId,
                          projectId: input.projectId,
                          origin: input.origin,
                          sameCommit: acquisition.sameCommit,
                          sourcePath,
                          targetPath: allocatedTargetPath,
                          branch: targetBranch,
                        });
                        return { ok: true as const, acquisition };
                      }).pipe(
                        Effect.onInterrupt(() =>
                          completed ? Effect.void : rollbackCurrentTransfer,
                        ),
                      );
                    }).pipe(
                      Effect.ensuring(
                        Effect.sync(() => {
                          if (!completed) {
                            activeTransferIds.delete(transferId);
                          }
                        }),
                      ),
                    );
                  }),
                );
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
      // Stop immediately when an explicit WorkspaceProvisioner target path is no longer empty.
      if (
        explicitTargetPath !== null &&
        (attemptResult.reason === "lease_conflict" || attemptResult.reason === "checkout_failed")
      ) {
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
    confirmTransfer,
    abortTransfer,
    recoverInterruptedTransfers,
    ensurePathFreeOfTransfers,
  });
});

export const layer = Layer.effect(WorktreeReuseService, make);
