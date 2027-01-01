import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, VerificationError, VerificationRunId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../config.ts";
import * as CheckpointService from "../orchestration-v2/CheckpointService.ts";
import migration from "../persistence/Migrations/230_VerificationRuns.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspaceRepositoryResolver from "../workspace/WorkspaceRepositoryResolver.ts";
import { hasVerificationGitlink, verificationGit } from "./git.ts";
import * as ManagedServices from "./VerificationManagedServices.ts";
import * as Materializer from "./VerificationWorkspaceMaterializer.ts";

import { verificationCheckpoints } from "../../testkit/VerificationFixtures.ts";
const layer = Materializer.layer.pipe(
  Layer.provideMerge(verificationCheckpoints),
  Layer.provideMerge(
    Layer.mergeAll(ServerSettings.layerTest(), NodeSqliteClient.layer({ filename: ":memory:" })),
  ),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "verification-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)),
);

it.live(
  "retires TCP service groups on interruption, failed readiness and recovery with a new materializer",
  () =>
    Effect.gen(function* () {
      yield* migration;
      const fs = yield* FileSystem.FileSystem;
      const sql = yield* SqlClient.SqlClient;
      const rootDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const runId = VerificationRunId.make("service-recovery");
      const managed = yield* ManagedServices.make;
      const service = {
        id: "api",
        name: "API",
        repoKey: "api",
        readiness: { type: "tcp" as const, portOffset: 1 },
        startupTimeoutSeconds: 5,
        command: `node -e 'require("net").createServer().listen(+process.env.T3_VERIFY_PORT_API,"127.0.0.1")'`,
      };
      const options = {
        runId,
        rootDir,
        repoDirsByKey: new Map([["api", rootDir]]),
        authorize: Effect.void,
      };
      const start = Effect.fn("test.startService")(function* (command: string) {
        const env = {
          ...(yield* managed.ports([service])),
          PATH: (yield* HostProcess.Environment).PATH,
        };
        return yield* managed.start({
          ...options,
          services: [{ ...service, command }],
          env,
          deadline: (yield* Clock.currentTimeMillis) + 10_000,
        });
      });
      const revoked = yield* Effect.flip(
        Effect.scoped(
          managed
            .start({
              ...options,
              services: [service],
              env: {
                ...(yield* managed.ports([service])),
                PATH: (yield* HostProcess.Environment).PATH,
              },
              deadline: (yield* Clock.currentTimeMillis) + 10_000,
              authorize: Effect.gen(function* () {
                const groups =
                  yield* sql`SELECT id FROM verification_resource_cleanups WHERE cleaned_at IS NULL AND kind='service_group'`.pipe(
                    Effect.orDie,
                  );
                if (groups.length)
                  return yield* new VerificationError({
                    code: "approval_required",
                    reasonCode: "approval_revoked",
                    message: "Approval revoked during registration.",
                  });
              }),
            })
            .pipe(Effect.asVoid),
        ),
      );
      expect(revoked.reasonCode).toBe("approval_revoked");
      for (const recover of [false, true]) {
        const ready = yield* Deferred.make<void>();
        const worker = yield* Effect.gen(function* () {
          const watch = yield* start(service.command);
          yield* Deferred.succeed(ready, undefined);
          return yield* watch;
        }).pipe(Effect.scoped, Effect.forkChild);
        yield* Effect.raceFirst(Deferred.await(ready), Fiber.join(worker));
        const [row] = yield* sql<{
          target_path: string;
        }>`SELECT target_path FROM verification_resource_cleanups WHERE cleaned_at IS NULL AND kind='service_group'`;
        expect(row).toBeDefined();
        const probeGroup = () => process.kill(-Number(row!.target_path), 0);
        expect(probeGroup()).toBe(true);
        if (recover) {
          yield* Effect.gen(function* () {
            yield* (yield* Materializer.VerificationWorkspaceMaterializer).reclaimPendingCleanups();
          }).pipe(Effect.provide(Layer.fresh(Materializer.layer)));
        } else {
          yield* Fiber.interrupt(worker);
        }
        expect(probeGroup).toThrow(expect.objectContaining({ code: "ESRCH" }));
        expect(
          yield* sql`SELECT * FROM verification_resource_cleanups WHERE cleaned_at IS NULL`,
        ).toEqual([]);
        if (recover)
          expect((yield* Effect.flip(Fiber.join(worker))).reasonCode).toBe("environment_blocked");
      }
      for (const command of ["exit 2", "exec sleep 30"]) {
        expect(
          (yield* Effect.flip(Effect.scoped(start(command).pipe(Effect.asVoid)))).reasonCode,
        ).toBe("environment_blocked");
      }
      expect(
        yield* sql`SELECT * FROM verification_resource_cleanups WHERE cleaned_at IS NULL`,
      ).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

const verificationWorktrees = Effect.fn("test.verificationWorktrees")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const resolver = yield* WorkspaceRepositoryResolver.WorkspaceRepositoryResolver;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  return yield* Effect.forEach(["api", "web"], (repoKey) =>
    Effect.gen(function* () {
      const source = root + "/" + repoKey;
      yield* verificationGit(root, ["init", repoKey]);
      yield* verificationGit(source, [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "base",
      ]);
      const cwd = source + "-worktree";
      yield* verificationGit(source, ["worktree", "add", "--detach", cwd, "HEAD"]);
      const identity = yield* resolver.inspect(cwd);
      return {
        repoKey,
        cwd,
        identity,
        repoIdentity: { kind: "local" as const, canonicalId: identity.commonDir },
      };
    }),
  );
});

it.live("preserves every checkout when the second repository drifts before rollback", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const repositories = yield* verificationWorktrees();
    const runId = VerificationRunId.make("rollback");
    const baseline = yield* checkpoints.captureVerificationManifest({
      repositories,
      runId,
      sequence: 0,
    });
    for (const repo of repositories) yield* fs.writeFileString(repo.cwd + "/score", "candidate");
    const candidate = yield* checkpoints.captureVerificationManifest({
      repositories,
      runId,
      sequence: 1,
      baseline,
    });
    const restore = checkpoints.restoreVerificationManifest({
      repositories,
      runId,
      sequence: 1,
      candidate,
      manifest: baseline,
    });
    const userFile = repositories[1]!.cwd + "/notes";
    yield* fs.writeFileString(userFile, "draft");
    expect((yield* Effect.flip(restore)).reasonCode).toBe("workspace_changed");
    expect(yield* fs.readFileString(userFile)).toBe("draft");
    for (const repo of repositories)
      expect(yield* fs.readFileString(repo.cwd + "/score")).toBe("candidate");
    yield* fs.remove(userFile);
    yield* restore;
    for (const repo of repositories) expect(yield* fs.exists(repo.cwd + "/score")).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("rolls back the first verification ref when the second checkout contains a gitlink", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const repositories = yield* verificationWorktrees();
    const web = repositories[1]!.cwd;
    const commit = (yield* verificationGit(web, ["rev-parse", "HEAD"])).trim();
    yield* verificationGit(web, [
      "update-index",
      "--add",
      "--cacheinfo",
      "160000," + commit + ",embedded",
    ]);
    yield* fs.makeDirectory(web + "/embedded");
    const error = yield* Effect.flip(
      checkpoints.captureVerificationManifest({
        runId: VerificationRunId.make("combined"),
        sequence: 1,
        repositories,
      }),
    );
    expect(error.reasonCode).toBe("candidate_incomplete");
    for (const repo of repositories)
      expect(
        (yield* verificationGit(repo.cwd, ["for-each-ref", "refs/t3/verification"])).trim(),
      ).toBe("");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "captures immutable trees, detects drift and checks the published commit in a scoped checkout",
  () =>
    Effect.gen(function* () {
      yield* migration;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sql = yield* SqlClient.SqlClient;
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const service = yield* Materializer.VerificationWorkspaceMaterializer;
      const resolver = yield* WorkspaceRepositoryResolver.WorkspaceRepositoryResolver;
      const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const runId = VerificationRunId.make("verification-test");
      yield* verificationGit(cwd, ["init"]);
      yield* verificationGit(cwd, ["config", "core.filemode", "true"]);
      for (const name of ["old.test.ts", "data", "remove", "script"])
        yield* fs.writeFileString(path.join(cwd, name), name);
      yield* fs.chmod(path.join(cwd, "script"), 0o644);
      yield* verificationGit(cwd, ["add", "."]);
      yield* verificationGit(cwd, [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "base",
      ]);
      const identity = yield* resolver.inspect(cwd);
      const repo = {
        cwd,
        identity,
        repoKey: "repo",
        repoIdentity: { kind: "local", canonicalId: identity.commonDir },
      } as const;
      const repositories = [repo];
      const baseline = yield* checkpoints.captureVerificationManifest({
        repositories,
        runId,
        sequence: 0,
      });
      yield* fs.rename(path.join(cwd, "old.test.ts"), path.join(cwd, "new.ts"));
      yield* fs.remove(path.join(cwd, "remove"));
      yield* fs.writeFileString(path.join(cwd, "data"), "candidate");
      yield* verificationGit(cwd, ["update-index", "--chmod=+x", "script"]);
      const modeTree = (yield* verificationGit(cwd, ["write-tree"])).trim();
      expect(
        yield* checkpoints.diffTreesRaw({
          cwd,
          fromTreeSha: baseline.repoSnapshots[0]!.candidateTreeSha,
          toTreeSha: modeTree,
        }),
      ).toContainEqual({ path: "script", status: "mode_changed", isSymlink: false });
      yield* verificationGit(cwd, ["update-index", "--chmod=-x", "script"]);
      yield* fs.symlink("data", path.join(cwd, "link"));
      const capture = { repositories, runId, sequence: 1, baseline };
      const manifest = yield* checkpoints.captureVerificationManifest(capture);
      const snapshot = manifest.repoSnapshots[0]!;
      expect(manifest.baselineBundleSha).toBe(baseline.candidateBundleSha);
      expect(
        yield* checkpoints.diffTreesRaw({
          cwd,
          fromTreeSha: snapshot.baselineTreeSha,
          toTreeSha: snapshot.candidateTreeSha,
        }),
      ).toEqual([
        { path: "data", status: "modified", isSymlink: false },
        { path: "link", status: "added", isSymlink: true },
        { path: "new.ts", status: "added", isSymlink: false },
        { path: "old.test.ts", status: "deleted", isSymlink: false },
        { path: "remove", status: "deleted", isSymlink: false },
      ]);
      expect(yield* checkpoints.verifyVerificationManifest({ repositories, manifest })).toEqual({
        unchanged: true,
      });
      yield* fs.writeFileString(path.join(cwd, "data"), "later");
      expect(yield* checkpoints.verifyVerificationManifest({ repositories, manifest })).toEqual({
        unchanged: false,
        driftedRepoKeys: ["repo"],
      });
      expect(yield* Effect.isFailure(checkpoints.captureVerificationManifest(capture))).toBe(true);
      expect((yield* verificationGit(cwd, ["rev-parse", snapshot.checkpointRef])).trim()).toBe(
        snapshot.candidateCommitSha,
      );
      expect(
        (yield* Effect.flip(
          checkpoints.captureVerificationManifest({
            runId,
            sequence: 2,
            repositories: [repo, { ...repo, repoKey: "other", conversationOnly: true }],
          }),
        )).reasonCode,
      ).toBe("candidate_incomplete");
      expect(
        (yield* verificationGit(cwd, ["for-each-ref", "--format=%(refname)", "refs/t3"]))
          .trim()
          .split("\n"),
      ).toEqual([baseline.repoSnapshots[0]!.checkpointRef, snapshot.checkpointRef]);
      yield* verificationGit(cwd, ["init", "embedded"]);
      const embeddedDir = path.join(cwd, "embedded");
      yield* fs.writeFileString(path.join(embeddedDir, "inner.txt"), "nested");
      yield* verificationGit(embeddedDir, ["add", "."]);
      yield* verificationGit(embeddedDir, [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "nested",
      ]);
      const rejected = yield* Effect.flip(
        checkpoints.captureVerificationManifest({ ...capture, sequence: 3 }),
      );
      expect(rejected.reasonCode).toBe("candidate_incomplete");
      expect(yield* hasVerificationGitlink(cwd, ["ls-files", "--stage", "-z"])).toBe(false);
      yield* verificationGit(cwd, ["add", "embedded"]);
      expect(yield* hasVerificationGitlink(cwd, ["ls-files", "--stage", "-z"])).toBe(true);
      yield* verificationGit(cwd, ["rm", "--cached", "-f", "embedded"]);
      yield* fs.remove(embeddedDir, { recursive: true, force: true });
      expect(yield* checkpoints.verifyVerificationManifest({ repositories: [], manifest })).toEqual(
        { unchanged: false, driftedRepoKeys: ["repo"] },
      );
      const root = yield* Effect.scoped(
        Effect.gen(function* () {
          const { rootDir, repoDirsByKey } = yield* service.prepareCheckWorkspace(manifest, {
            runId,
            projectId: ProjectId.make("project"),
            cwd,
          });
          expect(yield* fs.readFileString(path.join(rootDir, "data"))).toBe("candidate");
          yield* fs.symlink(cwd, path.join(rootDir, "escape"));
          for (const checkCwd of ["escape", "..", cwd])
            expect(
              yield* Effect.isFailure(
                service.resolveCheckCwd(rootDir, repoDirsByKey, { repoKey: "repo", cwd: checkCwd }),
              ),
            ).toBe(true);
          expect(yield* service.resolveCheckCwd(rootDir, repoDirsByKey, { repoKey: null })).toBe(
            yield* fs.realPath(rootDir),
          );
          return rootDir;
        }),
      );
      expect(yield* fs.exists(root)).toBe(false);
      expect(
        yield* sql`SELECT id FROM verification_resource_cleanups WHERE cleaned_at IS NULL`,
      ).toEqual([]);
      const log = path.join(
        (yield* ServerConfig.ServerConfig).baseDir,
        "verification-logs",
        "abandoned",
      );
      yield* fs.makeDirectory(log, { recursive: true });
      yield* verificationGit(cwd, [
        "worktree",
        "add",
        "--detach",
        root,
        snapshot.candidateCommitSha,
      ]);
      yield* sql`UPDATE verification_resource_cleanups SET cleaned_at=NULL`;
      yield* sql`INSERT INTO verification_resource_cleanups VALUES ('ref',${runId},'git_ref',${cwd},${snapshot.checkpointRef},'start',NULL),('log',${runId},'log_dir',${log},NULL,'start',NULL)`;
      yield* service.reclaimPendingCleanups();
      expect(yield* fs.exists(root)).toBe(false);
      expect(yield* fs.exists(log)).toBe(false);
      expect(yield* verificationGit(cwd, ["worktree", "list", "--porcelain"])).not.toContain(
        path.basename(root),
      );
      expect(
        yield* sql`SELECT id FROM verification_resource_cleanups WHERE cleaned_at IS NULL`,
      ).toEqual([]);
      expect(
        (yield* verificationGit(cwd, ["for-each-ref", "--format=%(refname)", "refs/t3"])).trim(),
      ).toBe(baseline.repoSnapshots[0]!.checkpointRef);

      // Re-registering a previously cleaned ref name after recreating it must reclaim the recreated ref.
      yield* verificationGit(cwd, [
        "update-ref",
        snapshot.checkpointRef,
        snapshot.candidateCommitSha,
      ]);
      yield* service.registerRunCleanups(runId, [
        { kind: "git_ref", targetPath: cwd, refName: snapshot.checkpointRef },
      ]);
      yield* service.reclaimPendingCleanups(runId);
      expect(
        (yield* verificationGit(cwd, ["for-each-ref", "--format=%(refname)", "refs/t3"])).trim(),
      ).toBe(baseline.repoSnapshots[0]!.checkpointRef);

      // Reclaiming log_dir succeeds even when <baseDir>/verification-logs does not exist yet.
      const baseDir = (yield* ServerConfig.ServerConfig).baseDir;
      const managedLogsDir = path.join(baseDir, "verification-logs");
      yield* fs.remove(managedLogsDir, { recursive: true, force: true });
      const missingLog = path.join(managedLogsDir, "never-written");
      yield* sql`INSERT INTO verification_resource_cleanups VALUES ('log-missing',${runId},'log_dir',${missingLog},NULL,'start',NULL)`;
      yield* service.reclaimPendingCleanups(runId);
      expect(
        yield* sql`SELECT id FROM verification_resource_cleanups WHERE cleaned_at IS NULL`,
      ).toEqual([]);

      // Reclaiming log_dir must refuse a symlink-redirected managed parent directory.
      const externalTarget = path.join(cwd, "external-victim");
      const victimSubdir = path.join(externalTarget, "keep-me");
      yield* fs.makeDirectory(victimSubdir, { recursive: true });
      yield* fs.symlink(externalTarget, managedLogsDir);
      const redirectedLog = path.join(managedLogsDir, "keep-me");
      yield* sql`INSERT INTO verification_resource_cleanups VALUES ('log-redirect',${runId},'log_dir',${redirectedLog},NULL,'start',NULL)`;
      yield* Effect.ignore(service.reclaimPendingCleanups(runId));
      expect(yield* fs.exists(victimSubdir)).toBe(true);
      expect(
        yield* sql`SELECT id FROM verification_resource_cleanups WHERE id = 'log-redirect' AND cleaned_at IS NULL`,
      ).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);
