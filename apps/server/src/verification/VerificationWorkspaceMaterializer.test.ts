import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, VerificationRunId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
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
      ).toBe("checkpoint_unavailable");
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
