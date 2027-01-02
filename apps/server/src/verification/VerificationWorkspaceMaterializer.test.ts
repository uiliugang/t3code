import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreThreadNotFoundError } from "../orchestration-v2/ProjectionStore.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  OrchestrationV2AppThread,
  ProjectId,
  VerificationError,
  VerificationRunId,
  WorkItemId,
} from "@t3tools/contracts";
import {
  ExecutionResourceId,
  ProviderSessionId,
  RepositoryStoreId,
  ThreadId,
  WorkspaceRevisionId,
  WorkspaceRootId,
  type OrchestrationV2ThreadProjection,
  type TerminalSummary,
  type ThreadWorkspaceRevision,
  type WorkspaceCheckoutIdentity,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../config.ts";
import * as CheckpointService from "../orchestration-v2/CheckpointService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as PendingSettleScripts from "../orchestration-v2/PendingSettleScripts.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import migration from "../persistence/Migrations/230_VerificationRuns.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ManagedWorktrees from "../workspace/ManagedWorktrees.ts";
import * as WorkspaceCleanup from "../workspace/WorkspaceCleanup.ts";
import * as WorkspaceRepositoryResolver from "../workspace/WorkspaceRepositoryResolver.ts";
import { workspaceThreadFixture } from "../../testkit/workspaceFixtures.ts";
import { hasVerificationGitlink, verificationGit } from "./git.ts";
import * as ManagedServices from "./VerificationManagedServices.ts";
import * as Materializer from "./VerificationWorkspaceMaterializer.ts";

import { verificationCheckpoints } from "../../testkit/VerificationFixtures.ts";

const TRACK_NOW = "2026-11-09T01:00:00.000Z";

type TrackTerminal = {
  readonly threadId: string;
  readonly terminalId: string;
  readonly cwd: string;
  readonly worktreePath: string | null;
  readonly status: "starting" | "running" | "exited" | "error";
};

type TrackCleanupState = {
  readonly projections: Map<ThreadId, OrchestrationV2ThreadProjection>;
  readonly refusedDeletes: Set<ThreadId>;
  readonly deleteCalls: Map<ThreadId, number>;
  readonly terminals: TrackTerminal[];
  readonly pendingSettleScripts: Set<ThreadId>;
  readonly liveSessions: Set<ProviderSessionId>;
  readonly busySessions: Set<ProviderSessionId>;
  readonly releaseCalls: Map<ProviderSessionId, number>;
};

const trackCleanupState = (): TrackCleanupState => ({
  projections: new Map(),
  refusedDeletes: new Set(),
  deleteCalls: new Map(),
  terminals: [],
  pendingSettleScripts: new Set(),
  liveSessions: new Set(),
  busySessions: new Set(),
  releaseCalls: new Map(),
});

const occupancyLayer = (state: TrackCleanupState) =>
  Layer.mergeAll(
    Layer.succeed(TerminalManager.TerminalManager, {
      listMetadata: Effect.sync(() => state.terminals),
      subscribeMetadata: (
        listener: (event: {
          readonly type: "snapshot";
          readonly terminals: ReadonlyArray<TerminalSummary>;
        }) => Effect.Effect<void>,
      ) =>
        Effect.gen(function* () {
          yield* listener({
            type: "snapshot",
            terminals: state.terminals as unknown as ReadonlyArray<TerminalSummary>,
          });
          return () => {};
        }),
    } as unknown as TerminalManager.TerminalManager["Service"]),
    Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, {
      isLive: (sessionId: ProviderSessionId) =>
        Effect.sync(() => state.liveSessions.has(sessionId)),
      releaseIfIdle: (sessionId: ProviderSessionId) =>
        Effect.sync(() => {
          state.releaseCalls.set(sessionId, (state.releaseCalls.get(sessionId) ?? 0) + 1);
          if (state.busySessions.has(sessionId)) return false;
          state.liveSessions.delete(sessionId);
          return true;
        }),
    } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]),
    Layer.succeed(PendingSettleScripts.PendingSettleScripts, {
      has: (threadId: ThreadId) => state.pendingSettleScripts.has(threadId),
      isQueued: () => false,
      track:
        () =>
        <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect,
      unstarted: [],
      enqueue: () => Effect.succeed(false),
      settle: () => Effect.void,
      dequeue: () => Effect.void,
      isPersisted: () => Effect.succeed(false),
    } as unknown as PendingSettleScripts.PendingSettleScripts["Service"]),
  );

const layer = Materializer.layer.pipe(
  Layer.provideMerge(occupancyLayer(trackCleanupState())),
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

const trackThreadManagementLayer = (state: TrackCleanupState) =>
  Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = {
        getThreadRecords: (threadId: ThreadId) =>
          Effect.suspend(() => {
            const projection = state.projections.get(threadId);
            return projection
              ? Effect.succeed(projection)
              : Effect.fail(
                  new OrchestratorProjectionError({
                    threadId,
                    cause: new ProjectionStoreThreadNotFoundError({ threadId }),
                  }),
                );
          }),
        dispatch: (command: { readonly type: string; readonly threadId?: ThreadId }) =>
          command.type === "thread.delete" && command.threadId
            ? Effect.gen(function* () {
                const threadId = command.threadId!;
                state.deleteCalls.set(threadId, (state.deleteCalls.get(threadId) ?? 0) + 1);
                if (state.refusedDeletes.has(threadId)) return { sequence: 1, storedEvents: [] };
                const projection = state.projections.get(threadId);
                if (projection) {
                  state.projections.set(threadId, {
                    ...projection,
                    thread: {
                      ...projection.thread,
                      deletedAt: DateTime.makeUnsafe(TRACK_NOW),
                    },
                  });
                  yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at=${TRACK_NOW}, payload_json=json_set(payload_json, '$.deletedAt', ${TRACK_NOW}) WHERE thread_id=${threadId}`;
                }
                return { sequence: 1, storedEvents: [] };
              })
            : Effect.die(new Error("Unexpected thread command.")),
      } as unknown as ThreadManagement.ThreadManagementService["Service"];
      return ThreadManagement.ThreadManagementService.of(service);
    }),
  );

const trackLayer = (state: TrackCleanupState) =>
  Materializer.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        occupancyLayer(state),
        WorkspaceCleanup.layer.pipe(Layer.provideMerge(verificationCheckpoints)),
        trackThreadManagementLayer(state),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(ServerSettings.layerTest(), Sqlite.layerMemory)),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "verification-track-" })),
    Layer.provideMerge(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)),
  );

const trackWorkspace = (input: {
  readonly projectId: ProjectId;
  readonly sourcePath: string;
  readonly identity: WorkspaceCheckoutIdentity;
  readonly ownership?: "managed" | "borrowed";
}): ThreadWorkspaceRevision => {
  const resourceId = ExecutionResourceId.make("resource:track");
  const rootId = WorkspaceRootId.make("track-root");
  return {
    id: WorkspaceRevisionId.make("workspace:track-" + input.identity.checkoutRoot),
    projectId: input.projectId,
    sourceProjectVersion: 1,
    previousRevisionId: null,
    primaryRootId: rootId,
    mode: "isolated",
    createdAt: TRACK_NOW,
    resources: [
      {
        id: resourceId,
        storeId: RepositoryStoreId.make("store:track"),
        name: "track",
        checkoutRoot: input.identity.checkoutRoot,
        identity: input.identity,
        ownership: input.ownership ?? "managed",
        generation: 1,
      },
    ],
    bindings: [
      {
        rootId,
        alias: "track",
        description: "track",
        accessIntent: "write",
        resourceId,
        relativeSubpath: "",
        sourcePathAtBind: input.sourcePath,
        executionPath: input.identity.checkoutRoot,
        launchBaseRef: null,
        launchBaseCommit: null,
        launchBranch: null,
      },
    ],
  };
};

const trackProjection = (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: VerificationRunId;
  readonly ownerRunId?: VerificationRunId | null;
  readonly workspace?: ThreadWorkspaceRevision;
  readonly worktreePath?: string | null;
  readonly branch?: string | null;
  readonly runStatuses?: ReadonlyArray<string>;
}) =>
  ({
    thread: {
      id: input.threadId,
      projectId: input.projectId,
      workspace: input.workspace,
      verificationRun:
        input.ownerRunId === null
          ? undefined
          : { runId: input.ownerRunId ?? input.runId, workItemId: "work-item" },
      deletedAt: null,
      branch: input.branch ?? null,
      worktreePath: input.worktreePath ?? input.workspace?.resources[0]?.checkoutRoot ?? null,
    },
    runs: (input.runStatuses ?? []).map((status, index) => ({ id: `run-${index}`, status })),
    subagents: [],
    providerThreads: [],
  }) as unknown as OrchestrationV2ThreadProjection;

const insertTrackThread = (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly payload: Record<string, unknown>;
  },
) =>
  sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
    thread_id: input.threadId,
    project_id: input.projectId,
    title: input.threadId,
    default_provider: "codex",
    runtime_mode: "full-access",
    interaction_mode: "default",
    created_at: TRACK_NOW,
    updated_at: TRACK_NOW,
    archived_at: null,
    deleted_at: null,
    payload_json: JSON.stringify(input.payload),
  })}`;

const registerTrackCleanup = (
  sql: SqlClient.SqlClient,
  input: {
    readonly id: string;
    readonly runId: VerificationRunId;
    readonly threadId: ThreadId;
  },
) =>
  sql`INSERT INTO verification_resource_cleanups (id,run_id,kind,target_path,ref_name,created_at)
    VALUES (${input.id},${input.runId},'track_thread',${input.threadId},NULL,${TRACK_NOW})`;

it.live(
  "reclaims isolated managed track worktrees and keeps a failed cleanup pending for retry",
  () => {
    const state = trackCleanupState();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sql = yield* SqlClient.SqlClient;
      const config = yield* ServerConfig.ServerConfig;
      const resolver = yield* WorkspaceRepositoryResolver.WorkspaceRepositoryResolver;
      const service = yield* Materializer.VerificationWorkspaceMaterializer;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const source = path.join(root, "source");
      yield* verificationGit(root, ["init", "source"]);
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
      const checkoutRoot = path.join(config.worktreesDir, "repo", "track");
      yield* fs.makeDirectory(path.dirname(checkoutRoot), { recursive: true });
      yield* verificationGit(source, ["worktree", "add", "--detach", checkoutRoot, "HEAD"]);
      const identity = yield* resolver.inspect(checkoutRoot);
      const projectId = ProjectId.make("project:track");
      const threadId = ThreadId.make("thread:track");
      const runId = VerificationRunId.make("run:track");
      const workspace = trackWorkspace({ projectId, sourcePath: source, identity });
      state.projections.set(threadId, trackProjection({ threadId, projectId, runId, workspace }));
      yield* insertTrackThread(sql, {
        threadId,
        projectId,
        payload: {
          worktreePath: checkoutRoot,
          workspace: { resources: [{ id: "resource:track" }] },
        },
      });
      yield* registerTrackCleanup(sql, { id: "track-cleanup", runId, threadId });
      yield* registerTrackCleanup(sql, {
        id: "never-launched",
        runId,
        threadId: ThreadId.make("track:never-launched"),
      });
      const marker = path.join(checkoutRoot, "candidate.txt");
      yield* fs.writeFileString(marker, "candidate");
      yield* verificationGit(source, ["worktree", "lock", checkoutRoot]);

      const locked = yield* Effect.result(service.reclaimPendingCleanups(runId));
      expect(
        yield* sql`SELECT id FROM verification_resource_cleanups WHERE id = 'never-launched' AND cleaned_at IS NULL`,
      ).toEqual([]);
      expect(locked._tag).toBe("Failure");
      if (locked._tag === "Failure") expect(locked.failure.reasonCode).toBe("environment_blocked");
      expect(yield* fs.exists(checkoutRoot)).toBe(true);
      expect(yield* fs.readFileString(marker)).toBe("candidate");
      expect(yield* fs.exists(source)).toBe(true);
      expect(state.deleteCalls.get(threadId)).toBe(1);
      expect(
        yield* sql`SELECT id FROM verification_resource_cleanups WHERE id = 'track-cleanup' AND cleaned_at IS NULL`,
      ).toHaveLength(1);

      yield* verificationGit(source, ["worktree", "unlock", checkoutRoot]);
      yield* service.reclaimPendingCleanups(runId);
      expect(yield* fs.exists(checkoutRoot)).toBe(false);
      expect(yield* fs.exists(source)).toBe(true);
      expect(state.deleteCalls.get(threadId)).toBe(1);
      expect(
        yield* sql`SELECT id FROM verification_resource_cleanups WHERE cleaned_at IS NULL`,
      ).toEqual([]);
      expect(
        (yield* verificationGit(source, ["worktree", "list", "--porcelain"])).trim().split("\n"),
      ).not.toContain("worktree " + checkoutRoot);
    }).pipe(Effect.scoped, Effect.provide(trackLayer(state)));
  },
);

it.live(
  "refuses track cleanup when the thread refuses to exit or its workspace preparation failed",
  () => {
    const state = trackCleanupState();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sql = yield* SqlClient.SqlClient;
      const config = yield* ServerConfig.ServerConfig;
      const resolver = yield* WorkspaceRepositoryResolver.WorkspaceRepositoryResolver;
      const service = yield* Materializer.VerificationWorkspaceMaterializer;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const source = path.join(root, "source");
      yield* verificationGit(root, ["init", "source"]);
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
      yield* fs.makeDirectory(config.worktreesDir, { recursive: true });
      const projectId = ProjectId.make("project:guards");
      const addWorktree = Effect.fn("test.addWorktree")(function* (name: string, managed: boolean) {
        const checkoutRoot = managed
          ? path.join(config.worktreesDir, "repo", name)
          : path.join(root, name);
        yield* fs.makeDirectory(path.dirname(checkoutRoot), { recursive: true });
        yield* verificationGit(source, ["worktree", "add", "--detach", checkoutRoot, "HEAD"]);
        yield* fs.writeFileString(path.join(checkoutRoot, "keep.txt"), `${name}-user-work`);
        const identity = yield* resolver.inspect(checkoutRoot);
        return { checkoutRoot, identity };
      });
      const refused = yield* addWorktree("refused", true);
      const active = yield* addWorktree("active", true);
      const unprepared = yield* addWorktree("unprepared", false);
      const borrowed = yield* addWorktree("borrowed", false);
      const foreign = yield* addWorktree("foreign", true);
      const occupied = yield* addWorktree("occupied", true);
      const terminal = yield* addWorktree("terminal", true);
      const settle = yield* addWorktree("settle", true);

      const scenarios = [
        {
          name: "refused",
          threadId: ThreadId.make("thread:refused"),
          runId: VerificationRunId.make("run:refused"),
          checkoutRoot: refused.checkoutRoot,
          projection: trackProjection({
            threadId: ThreadId.make("thread:refused"),
            projectId,
            runId: VerificationRunId.make("run:refused"),
            workspace: trackWorkspace({
              projectId,
              sourcePath: source,
              identity: refused.identity,
            }),
          }),
          refuse: true,
          expectDelete: 1,
        },
        {
          name: "active",
          threadId: ThreadId.make("thread:active"),
          runId: VerificationRunId.make("run:active"),
          checkoutRoot: active.checkoutRoot,
          projection: trackProjection({
            threadId: ThreadId.make("thread:active"),
            projectId,
            runId: VerificationRunId.make("run:active"),
            workspace: trackWorkspace({
              projectId,
              sourcePath: source,
              identity: active.identity,
            }),
            runStatuses: ["running"],
          }),
          refuse: false,
          expectDelete: 0,
        },
        {
          name: "unprepared",
          threadId: ThreadId.make("thread:unprepared"),
          runId: VerificationRunId.make("run:unprepared"),
          checkoutRoot: unprepared.checkoutRoot,
          projection: trackProjection({
            threadId: ThreadId.make("thread:unprepared"),
            projectId,
            runId: VerificationRunId.make("run:unprepared"),
            worktreePath: unprepared.checkoutRoot,
          }),
          refuse: false,
          expectDelete: 1,
        },
        {
          name: "borrowed",
          threadId: ThreadId.make("thread:borrowed"),
          runId: VerificationRunId.make("run:borrowed"),
          checkoutRoot: borrowed.checkoutRoot,
          projection: trackProjection({
            threadId: ThreadId.make("thread:borrowed"),
            projectId,
            runId: VerificationRunId.make("run:borrowed"),
            workspace: trackWorkspace({
              projectId,
              sourcePath: source,
              identity: borrowed.identity,
              ownership: "borrowed",
            }),
          }),
          refuse: false,
          expectDelete: 1,
        },
        {
          name: "foreign",
          threadId: ThreadId.make("thread:foreign"),
          runId: VerificationRunId.make("run:foreign"),
          checkoutRoot: foreign.checkoutRoot,
          projection: trackProjection({
            threadId: ThreadId.make("thread:foreign"),
            projectId,
            runId: VerificationRunId.make("run:foreign"),
            ownerRunId: VerificationRunId.make("run:other"),
            workspace: trackWorkspace({
              projectId,
              sourcePath: source,
              identity: foreign.identity,
            }),
          }),
          refuse: false,
          expectDelete: 0,
        },
        {
          name: "occupied",
          threadId: ThreadId.make("thread:occupied"),
          runId: VerificationRunId.make("run:occupied"),
          checkoutRoot: occupied.checkoutRoot,
          projection: trackProjection({
            threadId: ThreadId.make("thread:occupied"),
            projectId,
            runId: VerificationRunId.make("run:occupied"),
            workspace: trackWorkspace({
              projectId,
              sourcePath: source,
              identity: occupied.identity,
            }),
          }),
          refuse: false,
          expectDelete: 1,
        },
        {
          name: "terminal",
          threadId: ThreadId.make("thread:terminal"),
          runId: VerificationRunId.make("run:terminal"),
          checkoutRoot: terminal.checkoutRoot,
          projection: trackProjection({
            threadId: ThreadId.make("thread:terminal"),
            projectId,
            runId: VerificationRunId.make("run:terminal"),
            workspace: trackWorkspace({
              projectId,
              sourcePath: source,
              identity: terminal.identity,
            }),
          }),
          refuse: false,
          expectDelete: 1,
        },
        {
          name: "settle",
          threadId: ThreadId.make("thread:settle"),
          runId: VerificationRunId.make("run:settle"),
          checkoutRoot: settle.checkoutRoot,
          projection: trackProjection({
            threadId: ThreadId.make("thread:settle"),
            projectId,
            runId: VerificationRunId.make("run:settle"),
            workspace: trackWorkspace({
              projectId,
              sourcePath: source,
              identity: settle.identity,
            }),
          }),
          refuse: false,
          expectDelete: 1,
        },
      ];
      state.terminals.push({
        threadId: "thread:terminal",
        terminalId: "terminal:1",
        cwd: path.join(terminal.checkoutRoot, "src"),
        worktreePath: null,
        status: "running",
      });
      state.pendingSettleScripts.add(ThreadId.make("thread:settle"));
      const occupiedSession = ProviderSessionId.make("session:occupied");
      state.liveSessions.add(occupiedSession);
      state.busySessions.add(occupiedSession);
      for (const scenario of scenarios) {
        state.projections.set(scenario.threadId, scenario.projection);
        if (scenario.refuse) state.refusedDeletes.add(scenario.threadId);
        yield* insertTrackThread(sql, {
          threadId: scenario.threadId,
          projectId,
          payload: { worktreePath: scenario.checkoutRoot },
        });
        yield* registerTrackCleanup(sql, {
          id: "cleanup:" + scenario.name,
          runId: scenario.runId,
          threadId: scenario.threadId,
        });
      }
      yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions ${sql.insert({
        provider_session_id: "session:occupied",
        provider: "codex",
        status: "ready",
        updated_at: TRACK_NOW,
        payload_json: JSON.stringify({
          id: "session:occupied",
          cwd: path.join(occupied.checkoutRoot, "src"),
        }),
      })}`;
      const result = yield* Effect.result(service.reclaimPendingCleanups());
      expect(result._tag).toBe("Failure");
      for (const scenario of scenarios) {
        expect(yield* fs.exists(scenario.checkoutRoot)).toBe(true);
        expect(yield* fs.readFileString(path.join(scenario.checkoutRoot, "keep.txt"))).toBe(
          `${scenario.name}-user-work`,
        );
        expect(state.deleteCalls.get(scenario.threadId) ?? 0).toBe(scenario.expectDelete);
      }
      expect(yield* fs.exists(source)).toBe(true);
      expect(
        yield* sql`SELECT id FROM verification_resource_cleanups WHERE cleaned_at IS NULL ORDER BY id`,
      ).toHaveLength(scenarios.length);
      expect(state.releaseCalls.get(occupiedSession) ?? 0).toBeGreaterThan(0);
    }).pipe(Effect.scoped, Effect.provide(trackLayer(state)));
  },
);

const prepareTrackCleanup = Effect.fn("test.prepareTrackCleanup")(function* (
  state: TrackCleanupState,
  input: {
    readonly name: string;
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly runId: VerificationRunId;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig.ServerConfig;
  const resolver = yield* WorkspaceRepositoryResolver.WorkspaceRepositoryResolver;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const source = path.join(root, "source");
  yield* verificationGit(root, ["init", "source"]);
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
  const checkoutRoot = path.join(config.worktreesDir, "repo", input.name);
  yield* fs.makeDirectory(path.dirname(checkoutRoot), { recursive: true });
  yield* verificationGit(source, ["worktree", "add", "--detach", checkoutRoot, "HEAD"]);
  const identity = yield* resolver.inspect(checkoutRoot);
  const workspace = trackWorkspace({
    projectId: input.projectId,
    sourcePath: source,
    identity,
  });
  state.projections.set(
    input.threadId,
    trackProjection({
      threadId: input.threadId,
      projectId: input.projectId,
      runId: input.runId,
      workspace,
    }),
  );
  yield* insertTrackThread(sql, {
    threadId: input.threadId,
    projectId: input.projectId,
    payload: {
      worktreePath: checkoutRoot,
      workspace: { resources: [{ id: "resource:track" }] },
    },
  });
  yield* registerTrackCleanup(sql, {
    id: "cleanup:" + input.name,
    runId: input.runId,
    threadId: input.threadId,
  });
  yield* fs.writeFileString(path.join(checkoutRoot, "keep.txt"), input.name + "-user-work");
  return { fs, path, sql, source, checkoutRoot };
});

it.live(
  "keeps a track worktree for terminals, settle scripts and unreadable provider sessions until they clear",
  () => {
    const state = trackCleanupState();
    return Effect.gen(function* () {
      const projectId = ProjectId.make("project:occupancy");
      const threadId = ThreadId.make("thread:occupancy");
      const runId = VerificationRunId.make("run:occupancy");
      const { fs, path, sql, checkoutRoot } = yield* prepareTrackCleanup(state, {
        name: "occupancy",
        projectId,
        threadId,
        runId,
      });
      const service = yield* Materializer.VerificationWorkspaceMaterializer;
      const pending = () =>
        sql`SELECT id FROM verification_resource_cleanups WHERE id = 'cleanup:occupancy' AND cleaned_at IS NULL`;

      state.terminals.push({
        threadId,
        terminalId: "terminal:1",
        cwd: path.join(checkoutRoot, "src"),
        worktreePath: null,
        status: "running",
      });
      const blockedByTerminal = yield* Effect.result(service.reclaimPendingCleanups(runId));
      expect(blockedByTerminal._tag).toBe("Failure");
      if (blockedByTerminal._tag === "Failure")
        expect(blockedByTerminal.failure.reasonCode).toBe("environment_blocked");
      expect(yield* fs.exists(checkoutRoot)).toBe(true);
      expect(yield* fs.readFileString(path.join(checkoutRoot, "keep.txt"))).toBe(
        "occupancy-user-work",
      );
      expect(state.deleteCalls.get(threadId)).toBe(1);
      expect(yield* pending()).toHaveLength(1);

      state.terminals.length = 0;
      state.terminals.push({
        threadId,
        terminalId: "terminal:2",
        cwd: path.dirname(checkoutRoot),
        worktreePath: checkoutRoot,
        status: "starting",
      });
      const blockedByWorktreeTerminal = yield* Effect.result(service.reclaimPendingCleanups(runId));
      expect(blockedByWorktreeTerminal._tag).toBe("Failure");
      expect(yield* fs.exists(checkoutRoot)).toBe(true);
      expect(yield* pending()).toHaveLength(1);

      state.terminals.length = 0;
      state.pendingSettleScripts.add(threadId);
      const blockedBySettle = yield* Effect.result(service.reclaimPendingCleanups(runId));
      expect(blockedBySettle._tag).toBe("Failure");
      expect(yield* fs.exists(checkoutRoot)).toBe(true);
      expect(state.deleteCalls.get(threadId)).toBe(1);
      expect(yield* pending()).toHaveLength(1);

      state.pendingSettleScripts.delete(threadId);
      const projection = state.projections.get(threadId)!;
      state.projections.set(threadId, {
        ...projection,
        thread: {
          ...projection.thread,
          workspace: { ...projection.thread.workspace!, containerPath: path.dirname(checkoutRoot) },
        },
      });
      state.terminals.push({
        threadId,
        terminalId: "terminal:container",
        cwd: path.dirname(checkoutRoot),
        worktreePath: null,
        status: "running",
      });
      expect((yield* Effect.result(service.reclaimPendingCleanups(runId)))._tag).toBe("Failure");
      expect(yield* fs.exists(checkoutRoot)).toBe(true);
      state.terminals.length = 0;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions ${sql.insert({
        provider_session_id: "session:unreadable",
        provider: "codex",
        status: "ready",
        updated_at: TRACK_NOW,
        payload_json: '{"cwd":',
      })}`;
      state.liveSessions.add(ProviderSessionId.make("session:unreadable"));
      const blockedByUnreadable = yield* Effect.result(service.reclaimPendingCleanups(runId));
      expect(blockedByUnreadable._tag).toBe("Failure");
      expect(yield* fs.exists(checkoutRoot)).toBe(true);
      expect(yield* fs.readFileString(path.join(checkoutRoot, "keep.txt"))).toBe(
        "occupancy-user-work",
      );
      expect(state.deleteCalls.get(threadId)).toBe(1);
      expect(yield* pending()).toHaveLength(1);

      state.liveSessions.delete(ProviderSessionId.make("session:unreadable"));
      yield* service.reclaimPendingCleanups(runId);
      expect(yield* fs.exists(checkoutRoot)).toBe(false);
      expect(yield* pending()).toEqual([]);
      expect(state.deleteCalls.get(threadId)).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(trackLayer(state)));
  },
);

it.live(
  "releases an idle provider session before reclaiming a track worktree and keeps a busy one pending",
  () => {
    const state = trackCleanupState();
    return Effect.gen(function* () {
      const projectId = ProjectId.make("project:session");
      const threadId = ThreadId.make("thread:session");
      const runId = VerificationRunId.make("run:session");
      const { fs, path, sql, checkoutRoot } = yield* prepareTrackCleanup(state, {
        name: "session",
        projectId,
        threadId,
        runId,
      });
      const service = yield* Materializer.VerificationWorkspaceMaterializer;
      const sessionId = ProviderSessionId.make("session:track");
      yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions ${sql.insert({
        provider_session_id: "session:track",
        provider: "codex",
        status: "ready",
        updated_at: TRACK_NOW,
        payload_json: JSON.stringify({
          id: "session:track",
          cwd: path.join(checkoutRoot, "src"),
        }),
      })}`;
      state.liveSessions.add(sessionId);
      state.busySessions.add(sessionId);

      const busy = yield* Effect.result(service.reclaimPendingCleanups(runId));
      expect(busy._tag).toBe("Failure");
      expect(yield* fs.exists(checkoutRoot)).toBe(true);
      expect(state.releaseCalls.get(sessionId)).toBe(1);
      expect(
        yield* sql`SELECT id FROM verification_resource_cleanups WHERE cleaned_at IS NULL`,
      ).toHaveLength(1);

      state.busySessions.delete(sessionId);
      yield* service.reclaimPendingCleanups(runId);
      expect(yield* fs.exists(checkoutRoot)).toBe(false);
      expect(state.liveSessions.has(sessionId)).toBe(false);
      expect(state.releaseCalls.get(sessionId)).toBe(2);
      expect(
        yield* sql`SELECT id FROM verification_resource_cleanups WHERE cleaned_at IS NULL`,
      ).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(trackLayer(state)));
  },
);

it.live(
  "keeps a track worktree until the thread deletion effects finish and retries after they settle",
  () => {
    const state = trackCleanupState();
    return Effect.gen(function* () {
      const projectId = ProjectId.make("project:deletion");
      const threadId = ThreadId.make("thread:deletion");
      const runId = VerificationRunId.make("run:deletion");
      const { fs, sql, checkoutRoot } = yield* prepareTrackCleanup(state, {
        name: "deletion",
        projectId,
        threadId,
        runId,
      });
      const service = yield* Materializer.VerificationWorkspaceMaterializer;
      yield* sql`INSERT INTO orchestration_v2_effect_outbox
        (effect_id, command_id, thread_id, effect_type, payload_json, status, available_at, created_at, updated_at)
        VALUES ('effect:deletion', 'command:deletion', ${threadId}, 'thread-content.purge', '{}', 'pending', ${TRACK_NOW}, ${TRACK_NOW}, ${TRACK_NOW})`;

      const pendingDeletion = yield* Effect.result(service.reclaimPendingCleanups(runId));
      expect(pendingDeletion._tag).toBe("Failure");
      if (pendingDeletion._tag === "Failure")
        expect(pendingDeletion.failure.reasonCode).toBe("environment_blocked");
      expect(yield* fs.exists(checkoutRoot)).toBe(true);
      expect(state.deleteCalls.get(threadId)).toBe(1);
      expect(
        yield* sql`SELECT id FROM verification_resource_cleanups WHERE cleaned_at IS NULL`,
      ).toHaveLength(1);

      yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded' WHERE thread_id = ${threadId}`;
      yield* service.reclaimPendingCleanups(runId);
      expect(yield* fs.exists(checkoutRoot)).toBe(false);
      expect(
        yield* sql`SELECT id FROM verification_resource_cleanups WHERE cleaned_at IS NULL`,
      ).toEqual([]);
      expect(state.deleteCalls.get(threadId)).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(trackLayer(state)));
  },
);

const legacyManagedWorktreesLayer = (state: TrackCleanupState) =>
  ManagedWorktrees.layer.pipe(
    Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
    Layer.provide(
      Layer.mergeAll(
        occupancyLayer(state),
        Layer.succeed(ProjectionStore.ProjectionStoreV2, {
          getThreadRecords: (threadId: ThreadId) =>
            Effect.gen(function* () {
              const projection = state.projections.get(threadId);
              if (!projection) return yield* Effect.die(new Error("Missing track projection."));
              return {
                ...projection,
                runtimeRequests: [],
                subagents: [],
                providerThreads: [],
              } as unknown as OrchestrationV2ThreadProjection;
            }),
          getThreadShell: () => Effect.succeed(null),
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
        Layer.succeed(Orchestrator.OrchestratorV2, {
          dispatch: () => Effect.die(new Error("Unexpected orchestrator command.")),
        } as unknown as Orchestrator.OrchestratorV2["Service"]),
        ProjectStore.layer,
        GitVcsDriver.layer,
        WorkspaceRepositoryResolver.layer.pipe(
          Layer.provide(GitVcsDriver.layer),
          Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
        ),
      ).pipe(Layer.provide(VcsProcess.layer)),
    ),
  );

const legacyTrackLayer = (state: TrackCleanupState) =>
  Materializer.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        occupancyLayer(state),
        WorkspaceCleanup.layer.pipe(Layer.provideMerge(verificationCheckpoints)),
        trackThreadManagementLayer(state),
        legacyManagedWorktreesLayer(state),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(ServerSettings.layerTest(), Sqlite.layerMemory)),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "verification-legacy-track-" }),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)),
  );

const encodeLegacyThread = Schema.encodeEffect(Schema.fromJsonString(OrchestrationV2AppThread));

const insertLegacyTrackThread = Effect.fn("test.insertLegacyTrackThread")(function* (
  state: TrackCleanupState,
  input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly runId: VerificationRunId;
    readonly worktreePath: string;
    readonly branch: string;
  },
) {
  const sql = yield* SqlClient.SqlClient;
  const thread = {
    ...workspaceThreadFixture(),
    id: input.threadId,
    projectId: input.projectId,
    title: input.threadId,
    branch: input.branch,
    worktreePath: input.worktreePath,
    verificationRun: { workItemId: WorkItemId.make("work-item"), runId: input.runId },
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
  };
  const payload = yield* encodeLegacyThread(thread);
  yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
    thread_id: input.threadId,
    project_id: input.projectId,
    title: input.threadId,
    default_provider: "codex",
    runtime_mode: "full-access",
    interaction_mode: "default",
    created_at: TRACK_NOW,
    updated_at: TRACK_NOW,
    archived_at: null,
    deleted_at: null,
    payload_json: payload,
  })}`;
  state.projections.set(
    input.threadId,
    trackProjection({
      threadId: input.threadId,
      projectId: input.projectId,
      runId: input.runId,
      worktreePath: input.worktreePath,
      branch: input.branch,
    }),
  );
});

const prepareLegacyTrack = Effect.fn("test.prepareLegacyTrack")(function* (
  state: TrackCleanupState,
  name: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig.ServerConfig;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const source = path.join(root, "source");
  yield* verificationGit(root, ["init", "source"]);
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
  const projectId = ProjectId.make("project:legacy-" + name);
  const threadId = ThreadId.make("thread:legacy-" + name);
  const runId = VerificationRunId.make("run:legacy-" + name);
  const branch = "verification/" + name;
  const checkoutRoot = path.join(config.worktreesDir, "source", name);
  yield* fs.makeDirectory(path.dirname(checkoutRoot), { recursive: true });
  yield* verificationGit(source, ["worktree", "add", "-b", branch, checkoutRoot, "HEAD"]);
  yield* fs.writeFileString(path.join(checkoutRoot, "keep.txt"), name + "-candidate");
  yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${projectId}, 'Legacy track project', ${source}, '[]', ${TRACK_NOW}, ${TRACK_NOW})`;
  yield* insertLegacyTrackThread(state, {
    projectId,
    threadId,
    runId,
    worktreePath: checkoutRoot,
    branch,
  });
  yield* registerTrackCleanup(sql, { id: "cleanup:" + name, runId, threadId });
  return { fs, path, sql, config, source, projectId, threadId, runId, branch, checkoutRoot };
});

it.live(
  "reclaims a legacy verification track worktree without a workspace through ManagedWorktrees evidence",
  () => {
    const state = trackCleanupState();
    return Effect.gen(function* () {
      const setup = yield* prepareLegacyTrack(state, "legacy");
      const service = yield* Materializer.VerificationWorkspaceMaterializer;
      yield* service.reclaimPendingCleanups(setup.runId);
      expect(yield* setup.fs.exists(setup.checkoutRoot)).toBe(false);
      expect(yield* setup.fs.exists(setup.source)).toBe(true);
      expect(
        yield* setup.sql`SELECT id FROM verification_resource_cleanups WHERE cleaned_at IS NULL`,
      ).toEqual([]);
      expect(state.deleteCalls.get(setup.threadId)).toBe(1);
      expect(
        (yield* verificationGit(setup.source, ["worktree", "list", "--porcelain"])).split("\n"),
      ).not.toContain("worktree " + setup.checkoutRoot);
    }).pipe(Effect.scoped, Effect.provide(legacyTrackLayer(state)));
  },
);

it.live(
  "keeps a legacy verification track worktree pending while occupied or on a different branch",
  () => {
    const state = trackCleanupState();
    return Effect.gen(function* () {
      const setup = yield* prepareLegacyTrack(state, "occupied");
      const service = yield* Materializer.VerificationWorkspaceMaterializer;
      const pending = () =>
        setup.sql`SELECT id FROM verification_resource_cleanups WHERE id = 'cleanup:occupied' AND cleaned_at IS NULL`;

      state.terminals.push({
        threadId: setup.threadId,
        terminalId: "terminal:legacy",
        cwd: setup.checkoutRoot,
        worktreePath: null,
        status: "running",
      });
      const byTerminal = yield* Effect.result(service.reclaimPendingCleanups(setup.runId));
      expect(byTerminal._tag).toBe("Failure");
      if (byTerminal._tag === "Failure")
        expect(byTerminal.failure.reasonCode).toBe("environment_blocked");
      expect(yield* setup.fs.exists(setup.checkoutRoot)).toBe(true);
      expect(yield* pending()).toHaveLength(1);

      state.terminals.length = 0;
      state.pendingSettleScripts.add(setup.threadId);
      const bySettle = yield* Effect.result(service.reclaimPendingCleanups(setup.runId));
      expect(bySettle._tag).toBe("Failure");
      expect(yield* setup.fs.exists(setup.checkoutRoot)).toBe(true);
      expect(yield* pending()).toHaveLength(1);

      state.pendingSettleScripts.delete(setup.threadId);
      yield* verificationGit(setup.checkoutRoot, ["checkout", "-b", "user/other-branch"]);
      const byBranch = yield* Effect.result(service.reclaimPendingCleanups(setup.runId));
      expect(byBranch._tag).toBe("Failure");
      expect(yield* setup.fs.exists(setup.checkoutRoot)).toBe(true);
      expect(yield* setup.fs.exists(setup.source)).toBe(true);
      expect(yield* pending()).toHaveLength(1);

      yield* verificationGit(setup.checkoutRoot, ["checkout", setup.branch]);
      yield* service.reclaimPendingCleanups(setup.runId);
      expect(yield* setup.fs.exists(setup.checkoutRoot)).toBe(false);
      expect(yield* pending()).toEqual([]);
      expect(state.deleteCalls.get(setup.threadId)).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(legacyTrackLayer(state)));
  },
);

it.live("does not reclaim a legacy verification track pointing at the project checkout", () => {
  const state = trackCleanupState();
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sql = yield* SqlClient.SqlClient;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const source = path.join(root, "source");
    yield* verificationGit(root, ["init", "source"]);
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
    const branch = (yield* verificationGit(source, ["symbolic-ref", "--short", "HEAD"])).trim();
    const projectId = ProjectId.make("project:legacy-project");
    const threadId = ThreadId.make("thread:legacy-project");
    const runId = VerificationRunId.make("run:legacy-project");
    yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
        VALUES (${projectId}, 'Legacy project checkout', ${source}, '[]', ${TRACK_NOW}, ${TRACK_NOW})`;
    yield* insertLegacyTrackThread(state, {
      projectId,
      threadId,
      runId,
      worktreePath: source,
      branch,
    });
    yield* registerTrackCleanup(sql, { id: "cleanup:project", runId, threadId });
    const service = yield* Materializer.VerificationWorkspaceMaterializer;
    const result = yield* Effect.result(service.reclaimPendingCleanups(runId));
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(result.failure.reasonCode).toBe("environment_blocked");
    expect(yield* fs.exists(path.join(source, ".git"))).toBe(true);
    expect(
      yield* sql`SELECT id FROM verification_resource_cleanups WHERE id = 'cleanup:project' AND cleaned_at IS NULL`,
    ).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(legacyTrackLayer(state)));
});

it.live(
  "reclaims a legacy task-folder verification track only after its nested worktrees are removed",
  () => {
    const state = trackCleanupState();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sql = yield* SqlClient.SqlClient;
      const config = yield* ServerConfig.ServerConfig;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const projectRoot = path.join(root, "project");
      yield* fs.makeDirectory(projectRoot, { recursive: true });
      const sources = ["api", "web"].map((name) => path.join(projectRoot, name));
      for (const source of sources) {
        yield* verificationGit(projectRoot, ["init", path.basename(source)]);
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
      }
      const projectId = ProjectId.make("project:legacy-task-folder");
      const threadId = ThreadId.make("thread:legacy-task-folder");
      const runId = VerificationRunId.make("run:legacy-task-folder");
      const branch = "verification/task-folder";
      const taskFolder = path.join(config.worktreesDir, "project", "task-folder");
      yield* fs.makeDirectory(taskFolder, { recursive: true });
      const checkouts = sources.map((source) => path.join(taskFolder, path.basename(source)));
      for (const [index, source] of sources.entries()) {
        yield* verificationGit(source, [
          "worktree",
          "add",
          "-b",
          branch,
          checkouts[index]!,
          "HEAD",
        ]);
      }
      yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
        VALUES (${projectId}, 'Legacy task folder project', ${projectRoot}, '[]', ${TRACK_NOW}, ${TRACK_NOW})`;
      yield* sql`INSERT INTO task_folders (root, real_root, project_id, project_root, anchor, project_path, project_is_worktree, repositories_json, base_branch, created_at)
        VALUES (${taskFolder}, ${taskFolder}, ${projectId}, ${projectRoot}, ${projectRoot}, ${taskFolder}, 0, '[]', ${branch}, ${TRACK_NOW})`;
      yield* insertLegacyTrackThread(state, {
        projectId,
        threadId,
        runId,
        worktreePath: taskFolder,
        branch,
      });
      yield* registerTrackCleanup(sql, { id: "cleanup:task-folder", runId, threadId });
      const service = yield* Materializer.VerificationWorkspaceMaterializer;
      const note = path.join(taskFolder, "notes.txt");
      yield* fs.writeFileString(note, "user note");
      expect((yield* Effect.result(service.reclaimPendingCleanups(runId)))._tag).toBe("Failure");
      expect(yield* fs.readFileString(note)).toBe("user note");
      expect(
        yield* sql`SELECT id FROM verification_resource_cleanups WHERE cleaned_at IS NULL`,
      ).toHaveLength(1);
      yield* fs.remove(note);
      yield* service.reclaimPendingCleanups(runId);
      expect(yield* fs.exists(taskFolder)).toBe(false);
      for (const checkout of checkouts) expect(yield* fs.exists(checkout)).toBe(false);
      for (const source of sources) expect(yield* fs.exists(source)).toBe(true);
      expect(
        yield* sql`SELECT id FROM verification_resource_cleanups WHERE cleaned_at IS NULL`,
      ).toEqual([]);
      expect(state.deleteCalls.get(threadId)).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(legacyTrackLayer(state)));
  },
);

it.live("keeps a legacy verification track pending when its worktree metadata is damaged", () => {
  const state = trackCleanupState();
  return Effect.gen(function* () {
    const setup = yield* prepareLegacyTrack(state, "damaged");
    const userFile = setup.path.join(setup.checkoutRoot, "user-notes.txt");
    yield* setup.fs.writeFileString(userFile, "keep");
    yield* setup.fs.remove(setup.path.join(setup.checkoutRoot, ".git"));
    const service = yield* Materializer.VerificationWorkspaceMaterializer;
    const result = yield* Effect.result(service.reclaimPendingCleanups(setup.runId));
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(result.failure.reasonCode).toBe("environment_blocked");
    expect(yield* setup.fs.exists(setup.checkoutRoot)).toBe(true);
    expect(yield* setup.fs.readFileString(userFile)).toBe("keep");
    expect(
      yield* setup.sql`SELECT id FROM verification_resource_cleanups WHERE id = 'cleanup:damaged' AND cleaned_at IS NULL`,
    ).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(legacyTrackLayer(state)));
});
