import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  WorkspaceRevisionId,
  WorkspaceRootId,
  type ServerSettings as ServerSettingsValue,
  type TerminalSummary,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceRepositoryResolver from "./WorkspaceRepositoryResolver.ts";
import * as WorktreeReuseService from "./WorktreeReuseService.ts";

interface FixtureOptions {
  readonly botWorktreeReuse?: boolean;
  readonly activeTerminals?: ReadonlyArray<{
    readonly cwd: string;
    readonly status: "starting" | "running" | "exited";
    readonly worktreePath?: string | null;
  }>;
}

const makeReuseHarness = Effect.fn("test.makeReuseHarness")(function* (
  options: FixtureOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const temp = yield* fs.makeTempDirectoryScoped({ prefix: "worktree-reuse-test-" });
  const worktreesDir = path.join(temp, "worktrees");
  const repoDir = path.join(temp, "repo");
  yield* fs.makeDirectory(worktreesDir, { recursive: true });
  yield* fs.makeDirectory(repoDir, { recursive: true });

  const settingsRef = yield* Ref.make<ServerSettingsValue>({
    ...DEFAULT_SERVER_SETTINGS,
    worktreesDirectory: worktreesDir,
    botWorktreeReuse: options.botWorktreeReuse ?? true,
  });
  const terminalsRef = yield* Ref.make<ReadonlyArray<TerminalSummary>>(
    (options.activeTerminals ?? []).map((terminal, idx) => ({
      threadId: ThreadId.make(`term-thread-${idx}`),
      terminalId: `term-${idx}`,
      label: "Terminal",
      status: terminal.status,
      cwd: terminal.cwd,
      worktreePath: terminal.worktreePath ?? null,
      pid: null,
      exitCode: null,
      exitSignal: null,
      hasRunningSubprocess: terminal.status === "running",
      updatedAt: "2027-01-01T00:00:00.000Z",
    })),
  );

  const settingsStub: ServerSettings.ServerSettingsService["Service"] = {
    getSettings: Ref.get(settingsRef),
    getPersistedSettings: Ref.get(settingsRef),
    updateSettings: () => Effect.die("unused"),
    streamChanges: Stream.empty,
    readRawSettings: Effect.succeed("{}"),
    writeRawSettings: () => Effect.die("unused"),
    getRawSettingsPath: Effect.succeed(path.join(temp, "settings.json")),
    readSecret: () => Effect.succeed(null),
  } as unknown as ServerSettings.ServerSettingsService["Service"];

  const sessionManagerStub = {
    isLive: () => Effect.succeed(false),
  } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"];

  const terminalManagerStub = {
    listMetadata: Ref.get(terminalsRef),
  } as unknown as TerminalManager.TerminalManager["Service"];

  const projectionStoreStub = {
    getThreadShell: () => Effect.succeed(null),
  } as unknown as ProjectionStore.ProjectionStoreV2["Service"];

  const baseLayer = Layer.mergeAll(
    Sqlite.layerMemory,
    GitVcsDriver.layer,
    WorkspaceRepositoryResolver.layer.pipe(Layer.provide(GitVcsDriver.layer)),
    Layer.succeed(ServerSettings.ServerSettingsService, settingsStub),
    Layer.succeed(ProjectionStore.ProjectionStoreV2, projectionStoreStub),
    Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, sessionManagerStub),
    Layer.succeed(TerminalManager.TerminalManager, terminalManagerStub),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(temp, { prefix: "worktree-reuse-" })),
    Layer.provide(VcsProcess.layer),
  );

  const reuseLayer = WorktreeReuseService.layer.pipe(Layer.provideMerge(baseLayer));

  return { temp, worktreesDir, repoDir, settingsRef, terminalsRef, layer: reuseLayer };
});

const initGitRepo = Effect.fn("test.initGitRepo")(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  yield* git.execute({ operation: "test", cwd, args: ["init", "-b", "main"] });
  yield* fs.writeFileString(
    path.join(cwd, ".gitignore"),
    "node_modules/\n.env.local\n.env.link\n.t3/\n",
  );
  yield* fs.writeFileString(path.join(cwd, "README.md"), "v1\n");
  yield* git.execute({ operation: "test", cwd, args: ["add", "."] });
  yield* git.execute({
    operation: "test",
    cwd,
    args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "v1"],
  });
  return (yield* git.execute({
    operation: "test",
    cwd,
    args: ["rev-parse", "HEAD"],
  })).stdout.trim();
});

const commitFile = Effect.fn("test.commitFile")(function* (
  cwd: string,
  relativePath: string,
  content: string,
  message: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  yield* fs.writeFileString(path.join(cwd, relativePath), content);
  yield* git.execute({ operation: "test", cwd, args: ["add", relativePath] });
  yield* git.execute({
    operation: "test",
    cwd,
    args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", message],
  });
  return (yield* git.execute({
    operation: "test",
    cwd,
    args: ["rev-parse", "HEAD"],
  })).stdout.trim();
});

const insertThreadProjection = Effect.fn("test.insertThreadProjection")(function* (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath: string;
  readonly branch: string;
  readonly settledAt?: string | null;
  readonly pinnedAt?: string | null;
  readonly openPr?: boolean;
  readonly updatedAt?: string;
  readonly withWorkspace?: boolean;
}) {
  const sql = yield* SqlClient.SqlClient;
  const resolver = yield* WorkspaceRepositoryResolver.WorkspaceRepositoryResolver;
  const now = input.updatedAt ?? DateTime.formatIso(yield* DateTime.now);
  const workspace =
    input.withWorkspace === true
      ? {
          id: WorkspaceRevisionId.make(`rev-${input.threadId}`),
          projectId: input.projectId,
          sourceProjectVersion: 1,
          previousRevisionId: null,
          mode: "isolated" as const,
          bindings: [
            {
              rootId: WorkspaceRootId.make("root-1"),
              alias: "repo",
              description: "",
              accessIntent: "write" as const,
              resourceId: "res-1",
              sourcePathAtBind: input.worktreePath,
              executionPath: input.worktreePath,
              relativeSubpath: ".",
              launchBranch: input.branch,
              launchBaseRef: "main",
              launchBaseCommit: "0".repeat(40),
            },
          ],
          resources: [
            {
              id: "res-1",
              name: "repo",
              storeId: "store-1",
              ownership: "managed" as const,
              generation: 1,
              checkoutRoot: input.worktreePath,
              identity: yield* resolver.inspect(input.worktreePath),
            },
          ],
          createdAt: now,
        }
      : undefined;
  const payload = {
    id: input.threadId,
    projectId: input.projectId,
    title: "Automation task",
    branch: input.branch,
    worktreePath: input.worktreePath,
    deletedAt: null,
    archivedAt: null,
    settledAt: input.settledAt === undefined ? now : input.settledAt,
    pinnedAt: input.pinnedAt ?? null,
    settledOverride: null,
    ...(workspace === undefined ? {} : { workspace }),
    ...(input.openPr === true
      ? {
          pullRequests: [
            {
              snapshot: { state: "open" },
            },
          ],
        }
      : {}),
  };
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
    ) VALUES (
      ${input.threadId}, ${input.projectId}, 'Automation task', 'codex', 'full-access', 'default',
      NULL, ${now}, ${now}, NULL, NULL, ${JSON.stringify(payload)}
    )
  `;
});

const baseTestLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

describe("WorktreeReuseService", () => {
  it.live(
    "reuses a settled automation worktree, keeps disposable caches, advances base commit, writes branch metadata, and preserves source recovery",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeReuseHarness({ botWorktreeReuse: true });
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const sql = yield* SqlClient.SqlClient;
          const reuse = yield* WorktreeReuseService.WorktreeReuseService;

          const projectId = ProjectId.make("project-1");
          const taskId = ScheduledTaskId.make("task-log-patrol");
          const firstCommit = yield* initGitRepo(harness.repoDir);

          const oldPath = path.join(harness.worktreesDir, "workspace-old-1", "repo");
          yield* fs.makeDirectory(path.dirname(oldPath), { recursive: true });
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["worktree", "add", "-b", "t3/old-patrol", oldPath, firstCommit],
          });
          yield* fs.makeDirectory(path.join(oldPath, "node_modules", "pkg"), { recursive: true });
          yield* fs.writeFileString(path.join(oldPath, "node_modules", "pkg", "index.js"), "ok");
          yield* fs.makeDirectory(path.join(oldPath, ".t3"), { recursive: true });
          yield* fs.writeFileString(path.join(oldPath, ".t3", "setup-done"), "1");

          const oldThreadId = ThreadId.make("thread-old");
          const canonicalOldPath = yield* fs.realPath(oldPath);
          yield* insertThreadProjection({
            threadId: oldThreadId,
            projectId,
            worktreePath: canonicalOldPath,
            branch: "t3/old-patrol",
            withWorkspace: true,
          });
          yield* reuse.recordOrigin({
            threadId: oldThreadId,
            origin: "scheduled-task",
            projectId,
            scheduledTaskId: taskId,
          });

          const secondCommit = yield* commitFile(harness.repoDir, "README.md", "v2\n", "v2");

          const targetPath = path.join(harness.worktreesDir, "workspace-new-1", "repo");
          const acquired = yield* reuse.tryAcquire({
            targetThreadId: ThreadId.make("thread-new"),
            projectId,
            repositoryCwd: harness.repoDir,
            targetBaseRef: "main",
            baseRefName: "refs/remotes/origin/main",
            newBranch: "t3/new-patrol",
            targetPath,
            origin: "scheduled-task",
            scheduledTaskId: taskId,
          });

          assert.isNotNull(acquired);
          assert.equal(acquired!.sourceThreadId, oldThreadId);
          assert.equal(acquired!.branch, "t3/new-patrol");
          assert.equal(acquired!.baseCommit, secondCommit);
          assert.equal(acquired!.sameCommit, false);
          assert.equal(acquired!.worktreePath, yield* fs.realPath(targetPath));

          assert.isFalse(yield* fs.exists(canonicalOldPath));
          assert.isTrue(yield* fs.exists(path.join(targetPath, "node_modules", "pkg", "index.js")));
          assert.isFalse(yield* fs.exists(path.join(targetPath, ".t3", "setup-done")));
          assert.equal(yield* fs.readFileString(path.join(targetPath, "README.md")), "v2\n");

          const startSha = (yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["config", "--get", "branch.t3/new-patrol.t3-worktree-start-sha"],
          })).stdout.trim();
          assert.equal(startSha, secondCommit);
          const mergeBase = (yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["config", "--get", "branch.t3/new-patrol.t3-merge-base"],
          })).stdout.trim();
          assert.equal(mergeBase, "main");

          const oldBranchCommit = (yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["rev-parse", "refs/heads/t3/old-patrol"],
          })).stdout.trim();
          assert.equal(oldBranchCommit, firstCommit);
          const snapshots = yield* sql<{ readonly group_id: string }>`
            SELECT group_id FROM managed_worktree_snapshots
          `;
          assert.equal(snapshots.length, 1);
          const transfers = yield* sql<{ readonly transfer_id: string }>`
            SELECT transfer_id FROM worktree_reuse_transfers
          `;
          assert.equal(transfers.length, 0);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.scoped, Effect.provide(baseTestLayer)),
  );

  it.live(
    "rejects non-automation, disabled, ignored secrets/symlinks, dirty/hidden edits, unmerged commits, and active terminals",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeReuseHarness({ botWorktreeReuse: false });
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const reuse = yield* WorktreeReuseService.WorktreeReuseService;

          const projectId = ProjectId.make("project-1");
          const firstCommit = yield* initGitRepo(harness.repoDir);

          const wtPath = path.join(harness.worktreesDir, "repo", "candidate-1");
          yield* fs.makeDirectory(path.dirname(wtPath), { recursive: true });
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["worktree", "add", "-b", "t3/cand-1", wtPath, firstCommit],
          });
          const canonicalWt = yield* fs.realPath(wtPath);
          const oldThreadId = ThreadId.make("thread-cand-1");
          yield* insertThreadProjection({
            threadId: oldThreadId,
            projectId,
            worktreePath: canonicalWt,
            branch: "t3/cand-1",
          });

          const tryReuse = (suffix: string) =>
            reuse.tryAcquire({
              targetThreadId: ThreadId.make(`thread-target-${suffix}`),
              projectId,
              repositoryCwd: harness.repoDir,
              targetBaseRef: "main",
              newBranch: `t3/new-${suffix}`,
              targetPath: null,
              origin: "bot-launch",
            });

          // 1. Non-automation user thread is never touched even when enabled.
          yield* Ref.update(harness.settingsRef, (s) => ({ ...s, botWorktreeReuse: true }));
          assert.isNull(yield* tryReuse("user"));

          // 2. Disabled feature returns null even after recording automation origin.
          yield* Ref.update(harness.settingsRef, (s) => ({ ...s, botWorktreeReuse: false }));
          yield* reuse.recordOrigin({ threadId: oldThreadId, origin: "bot-launch", projectId });
          assert.isNull(yield* tryReuse("off"));
          yield* Ref.update(harness.settingsRef, (s) => ({ ...s, botWorktreeReuse: true }));

          // 3. Active terminal inside candidate blocks reuse.
          yield* Ref.set(harness.terminalsRef, [
            {
              threadId: oldThreadId,
              terminalId: "term-busy",
              label: "Shell",
              status: "running",
              cwd: canonicalWt,
              worktreePath: canonicalWt,
              pid: 1234,
              exitCode: null,
              exitSignal: null,
              hasRunningSubprocess: true,
              updatedAt: "2027-01-01T00:00:00.000Z",
            },
          ]);
          assert.isNull(yield* tryReuse("terminal"));
          yield* Ref.set(harness.terminalsRef, []);

          // 4. Non-disposable ignored file (.env.local) must be rejected.
          yield* fs.writeFileString(path.join(canonicalWt, ".env.local"), "SECRET=1\n");
          assert.isNull(yield* tryReuse("env"));
          yield* fs.remove(path.join(canonicalWt, ".env.local"));

          // 5. Arbitrary ignored symlink (.env.link) must be rejected.
          const secretOutside = path.join(harness.temp, "prod.env");
          yield* fs.writeFileString(secretOutside, "PROD=1\n");
          yield* fs.symlink(secretOutside, path.join(canonicalWt, ".env.link"));
          assert.isNull(yield* tryReuse("symlink"));
          yield* fs.remove(path.join(canonicalWt, ".env.link"));

          // 6. Untracked non-ignored file must be rejected.
          yield* fs.writeFileString(path.join(canonicalWt, "scratch.txt"), "wip\n");
          assert.isNull(yield* tryReuse("dirty"));
          yield* fs.remove(path.join(canonicalWt, "scratch.txt"));

          // 7. Hidden assume-unchanged tracked edit must be rejected.
          yield* git.execute({
            operation: "test",
            cwd: canonicalWt,
            args: ["update-index", "--assume-unchanged", "README.md"],
          });
          yield* fs.writeFileString(path.join(canonicalWt, "README.md"), "hidden-edit\n");
          assert.isNull(yield* tryReuse("hidden"));
          yield* git.execute({
            operation: "test",
            cwd: canonicalWt,
            args: ["update-index", "--no-assume-unchanged", "README.md"],
          });
          yield* fs.writeFileString(path.join(canonicalWt, "README.md"), "v1\n");

          // 8. Unmerged unique commit must be rejected.
          yield* commitFile(canonicalWt, "local-only.txt", "unpushed\n", "unpushed");
          assert.isNull(yield* tryReuse("unmerged"));
          assert.isTrue(yield* fs.exists(canonicalWt));
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.scoped, Effect.provide(baseTestLayer)),
  );

  it.live(
    "rolls back cleanly and preserves setup markers when checkout fails, and saves legacy recovery head compatible with findSavedWorktreeHead",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeReuseHarness({ botWorktreeReuse: true });
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const reuse = yield* WorktreeReuseService.WorktreeReuseService;

          const projectId = ProjectId.make("project-rollback");
          const firstCommit = yield* initGitRepo(harness.repoDir);
          const wtPath = path.join(harness.worktreesDir, "repo", "rollback-cand");
          yield* fs.makeDirectory(path.dirname(wtPath), { recursive: true });
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["worktree", "add", "-b", "t3/actual-head", wtPath, firstCommit],
          });
          const canonicalWt = yield* fs.realPath(wtPath);
          yield* fs.makeDirectory(path.join(canonicalWt, ".t3"), { recursive: true });
          yield* fs.writeFileString(path.join(canonicalWt, ".t3", "setup-done"), "1");

          const oldThreadId = ThreadId.make("thread-rollback-old");
          yield* insertThreadProjection({
            threadId: oldThreadId,
            projectId,
            worktreePath: canonicalWt,
            branch: "t3/recorded-branch",
          });
          yield* reuse.recordOrigin({ threadId: oldThreadId, origin: "bot-launch", projectId });

          // Force `git checkout -b` failure by requesting an already-existing branch name ("main").
          const failed = yield* reuse.tryAcquire({
            targetThreadId: ThreadId.make("thread-rollback-fail"),
            projectId,
            repositoryCwd: harness.repoDir,
            targetBaseRef: "main",
            newBranch: "main",
            targetPath: null,
            origin: "bot-launch",
          });
          assert.isNull(failed);
          // Directory moved back and setup marker remained intact.
          assert.isTrue(yield* fs.exists(path.join(canonicalWt, ".t3", "setup-done")));

          // Now succeed with a fresh branch and verify GitVcsDriver.findSavedWorktreeHead finds the saved head!
          const succeeded = yield* reuse.tryAcquire({
            targetThreadId: ThreadId.make("thread-rollback-ok"),
            projectId,
            repositoryCwd: harness.repoDir,
            targetBaseRef: "main",
            newBranch: "t3/fresh-branch",
            targetPath: null,
            origin: "bot-launch",
          });
          assert.isNotNull(succeeded);
          const savedHead = yield* git.findSavedWorktreeHead({
            cwd: harness.repoDir,
            path: canonicalWt,
          });
          assert.isNotNull(savedHead);
          assert.equal(savedHead!.refName, "t3/actual-head");
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.scoped, Effect.provide(baseTestLayer)),
  );

  it.live("allows only one winner when two Bot tasks race for the same idle worktree", () =>
    Effect.gen(function* () {
      const harness = yield* makeReuseHarness({ botWorktreeReuse: true });
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const reuse = yield* WorktreeReuseService.WorktreeReuseService;

        const projectId = ProjectId.make("project-race");
        const firstCommit = yield* initGitRepo(harness.repoDir);
        const wtPath = path.join(harness.worktreesDir, "repo", "race-cand");
        yield* fs.makeDirectory(path.dirname(wtPath), { recursive: true });
        yield* git.execute({
          operation: "test",
          cwd: harness.repoDir,
          args: ["worktree", "add", "-b", "t3/race-old", wtPath, firstCommit],
        });
        const canonicalWt = yield* fs.realPath(wtPath);
        const oldThreadId = ThreadId.make("thread-race-old");
        yield* insertThreadProjection({
          threadId: oldThreadId,
          projectId,
          worktreePath: canonicalWt,
          branch: "t3/race-old",
        });
        yield* reuse.recordOrigin({ threadId: oldThreadId, origin: "bot-launch", projectId });

        const [first, second] = yield* Effect.all(
          [
            reuse.tryAcquire({
              targetThreadId: ThreadId.make("thread-race-1"),
              projectId,
              repositoryCwd: harness.repoDir,
              targetBaseRef: "main",
              newBranch: "t3/race-1",
              targetPath: null,
              origin: "bot-launch",
            }),
            reuse.tryAcquire({
              targetThreadId: ThreadId.make("thread-race-2"),
              projectId,
              repositoryCwd: harness.repoDir,
              targetBaseRef: "main",
              newBranch: "t3/race-2",
              targetPath: null,
              origin: "bot-launch",
            }),
          ],
          { concurrency: 2 },
        );

        const winners = [first, second].filter((item) => item !== null);
        assert.equal(winners.length, 1);
        assert.isTrue(yield* fs.exists(winners[0]!.worktreePath));
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.scoped, Effect.provide(baseTestLayer)),
  );
});
