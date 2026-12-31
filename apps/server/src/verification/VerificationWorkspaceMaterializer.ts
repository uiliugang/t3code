import * as Schema from "effect/Schema";
import {
  type ProjectId,
  type VerificationCandidateManifest,
  type VerificationCheckSpec,
  VerificationError,
  type VerificationRepoKey,
  type VerificationRunId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointService from "../orchestration-v2/CheckpointService.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { worktreeDependencyEnvironment } from "../workspace/worktreeDependencyEnvironment.ts";
import { verificationGit } from "./git.ts";

type RepoDirs = ReadonlyMap<VerificationRepoKey, string>;
type Cleanup = {
  id: string;
  run_id: string;
  kind: string;
  target_path: string | null;
  ref_name: string | null;
};
export type VerificationResourceCleanupEntry =
  | { readonly kind: "git_ref"; readonly targetPath: string; readonly refName: string }
  | { readonly kind: "log_dir"; readonly targetPath?: string };
export class VerificationWorkspaceMaterializer extends Context.Service<
  VerificationWorkspaceMaterializer,
  {
    readonly prepareCheckWorkspace: (
      manifest: VerificationCandidateManifest,
      options: { runId: VerificationRunId; projectId: ProjectId; cwd: string },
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
    readonly registerRunCleanups: (
      runId: VerificationRunId,
      entries: ReadonlyArray<VerificationResourceCleanupEntry>,
    ) => Effect.Effect<void, VerificationError>;
    readonly reclaimPendingCleanups: (
      runId?: VerificationRunId,
    ) => Effect.Effect<void, VerificationError>;
  }
>()("t3/verification/VerificationWorkspaceMaterializer") {}

const isVerificationError = Schema.is(VerificationError);
const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const settings = yield* ServerSettings.ServerSettingsService;
  const sql = yield* SqlClient.SqlClient;
  const vcs = yield* VcsProcess.VcsProcess;
  const checkpoints = yield* CheckpointService.CheckpointServiceV2;
  const parent = path.join(config.stateDir, "verification", "checks");
  const live = new Set<string>();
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

  const cleanup = Effect.fn("VerificationWorkspaceMaterializer.cleanup")(function* (row: Cleanup) {
    const target = row.target_path;
    if (!target) return yield* invalid;
    if (row.kind === "git_ref") {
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
      if (row.kind === "temp_check_dir" && row.ref_name && (yield* fs.exists(row.ref_name))) {
        const registered = yield* git(row.ref_name, ["worktree", "list", "--porcelain", "-z"]);
        const lines = registered.split("\0");
        const matched = lines.includes("worktree " + canonicalTarget)
          ? canonicalTarget
          : lines.includes("worktree " + resolvedTarget)
            ? resolvedTarget
            : null;
        if (matched) yield* git(row.ref_name, ["worktree", "remove", "--force", matched]);
      }
      if (managedExists && (yield* fs.exists(canonicalTarget))) {
        const stat = yield* fs.lstat(canonicalTarget);
        if (stat.type !== "Directory") return yield* invalid;
        yield* fs.remove(canonicalTarget, { recursive: true, force: true });
      }
    }
    yield* sql`UPDATE verification_resource_cleanups SET cleaned_at=${DateTime.formatIso(yield* DateTime.now)} WHERE id=${row.id} AND cleaned_at IS NULL`.pipe(
      Effect.mapError(persistence),
    );
  }, Effect.mapError(failure));

  const registerRunCleanups: VerificationWorkspaceMaterializer["Service"]["registerRunCleanups"] =
    Effect.fn("VerificationWorkspaceMaterializer.registerRunCleanups")(function* (runId, entries) {
      if (!entries.length) return;
      const baseReal = yield* fs
        .realPath(config.baseDir)
        .pipe(Effect.orElseSucceed(() => path.resolve(config.baseDir)));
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
    for (const row of rows) {
      if (live.has(row.id)) continue;
      const outcome = yield* Effect.result(cleanup(row));
      if (outcome._tag === "Failure") failed = outcome.failure;
    }
    if (failed) return yield* failed;
  });

  const prepareCheckWorkspace: VerificationWorkspaceMaterializer["Service"]["prepareCheckWorkspace"] =
    Effect.fn("VerificationWorkspaceMaterializer.prepareCheckWorkspace")(function* (
      manifest,
      options,
    ) {
      const [snapshot] = manifest.repoSnapshots;
      if (!snapshot || manifest.repoSnapshots.length !== 1)
        return yield* new VerificationError({
          code: "unsupported",
          message: "Verification requires exactly one repository.",
        });
      const env = worktreeDependencyEnvironment(yield* settings.getSettings, options.projectId);
      const id = yield* random.uuidV4();
      yield* fs.makeDirectory(parent, { recursive: true });
      const canonicalParent = (yield* resolveCanonicalManaged(config.stateDir, [
        "verification",
        "checks",
      ])).canonicalDir;
      const rootDir = path.join(canonicalParent, id);
      // A registered worktree can outlive the executor checkout. Keep its common Git directory for removal.
      const commonDir = yield* fs.realPath(
        path.resolve(
          options.cwd,
          (yield* git(options.cwd, ["rev-parse", "--git-common-dir"])).trim(),
        ),
      );
      const row = {
        id,
        run_id: options.runId,
        kind: "temp_check_dir",
        target_path: rootDir,
        ref_name: commonDir,
      };
      yield* Effect.acquireRelease(
        Effect.gen(function* () {
          live.add(id);
          yield* sql`INSERT INTO verification_resource_cleanups (id,run_id,kind,target_path,ref_name,created_at) VALUES (${id},${options.runId},'temp_check_dir',${rootDir},${commonDir},${DateTime.formatIso(yield* DateTime.now)})`.pipe(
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
      yield* fs.makeDirectory(parent, { recursive: true });
      yield* git(
        options.cwd,
        [
          "-c",
          "core.sparseCheckout=false",
          "worktree",
          "add",
          "--detach",
          rootDir,
          snapshot.candidateCommitSha,
        ],
        env,
      );
      const tree = (yield* git(rootDir, ["write-tree"])).trim();
      const dirty = yield* git(rootDir, ["status", "--porcelain", "-z", "--untracked-files=all"]);
      if (tree !== snapshot.candidateTreeSha || dirty)
        return yield* new VerificationError({
          code: "execution",
          reasonCode: "candidate_incomplete",
          message: "Verification checkout differs from the candidate.",
        });
      return { rootDir, repoDirsByKey: new Map([[snapshot.repoKey, rootDir]]) };
    }, Effect.mapError(failure));
  return VerificationWorkspaceMaterializer.of({
    prepareCheckWorkspace,
    resolveCheckCwd,
    registerRunCleanups,
    reclaimPendingCleanups,
  });
});
export const layer = Layer.effect(VerificationWorkspaceMaterializer, make);
