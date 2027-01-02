import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  BOT_LANE_THREAD_PREFIX,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  WorkspaceRevisionId,
  WorkspaceRootId,
  type OrchestrationV2ThreadShell,
  type ServerSettings as ServerSettingsValue,
  type TerminalSummary,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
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
  readonly newWorktreesMainBranchOnly?: boolean;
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
    newWorktreesMainBranchOnly: options.newWorktreesMainBranchOnly ?? false,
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

  const projectionStoreLayer = Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return {
        getThreadShell: (threadId: ThreadId) =>
          sql<{ readonly payload_json: string }>`
            SELECT payload_json FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId} AND deleted_at IS NULL
            LIMIT 1
          `.pipe(
            Effect.map((rows) => {
              const row = rows[0];
              if (row === undefined) return null;
              return JSON.parse(row.payload_json) as OrchestrationV2ThreadShell;
            }),
            Effect.orElseSucceed(() => null),
          ),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"];
    }),
  );

  const dbAndCoreLayer = Layer.mergeAll(
    Sqlite.layerMemory,
    GitVcsDriver.layer,
    WorkspaceRepositoryResolver.layer.pipe(Layer.provide(GitVcsDriver.layer)),
    Layer.succeed(ServerSettings.ServerSettingsService, settingsStub),
    Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, sessionManagerStub),
    Layer.succeed(TerminalManager.TerminalManager, terminalManagerStub),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(temp, { prefix: "worktree-reuse-" })),
    Layer.provide(VcsProcess.layer),
  );

  const baseLayer = projectionStoreLayer.pipe(Layer.provideMerge(dbAndCoreLayer));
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
  yield* fs.makeDirectory(path.dirname(path.join(cwd, relativePath)), { recursive: true });
  yield* fs.writeFileString(path.join(cwd, relativePath), content);
  yield* git.execute({ operation: "test", cwd, args: ["add", "-f", relativePath] });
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
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly settledAt?: string | null;
  readonly pinnedAt?: string | null;
  readonly openPr?: boolean;
  readonly updatedAt?: string;
  readonly withWorkspace?: boolean;
  readonly createdBy?: "user" | "agent";
  readonly parentThreadId?: string | null;
}) {
  const sql = yield* SqlClient.SqlClient;
  const resolver = yield* WorkspaceRepositoryResolver.WorkspaceRepositoryResolver;
  const now = input.updatedAt ?? DateTime.formatIso(yield* DateTime.now);
  const workspace =
    input.withWorkspace === true && input.worktreePath !== null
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
    pendingBackgroundTasks: [],
    ...(input.createdBy === undefined ? {} : { createdBy: input.createdBy }),
    ...(input.parentThreadId === undefined
      ? {}
      : { lineage: { parentThreadId: input.parentThreadId } }),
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
    "reuses a settled workspace worktree even with a completed workspace_preparations row, advances base, writes metadata, and holds transfer until confirmed",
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

          // Add a real remote so refs/remotes/origin/main resolves identically to GitVcsDriverCore.
          const remoteDir = path.join(harness.temp, "origin.git");
          yield* fs.makeDirectory(remoteDir, { recursive: true });
          yield* git.execute({ operation: "test", cwd: remoteDir, args: ["init", "--bare"] });
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["remote", "add", "origin", remoteDir],
          });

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
          // Simulate WorkspaceProvisioner retaining a completed preparation row (`ready: true`).
          yield* sql`
            INSERT INTO workspace_preparations (thread_id, payload_json)
            VALUES (
              ${oldThreadId},
              ${JSON.stringify({ resources: [{ path: canonicalOldPath, ready: true }] })}
            )
          `;
          yield* reuse.recordOrigin({
            threadId: oldThreadId,
            origin: "scheduled-task",
            projectId,
            scheduledTaskId: taskId,
          });

          const secondCommit = yield* commitFile(harness.repoDir, "README.md", "v2\n", "v2");
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["push", "origin", "main"],
          });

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
          assert.isTrue(yield* fs.exists(path.join(targetPath, ".t3", "setup-done")));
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
          const mergeBaseRef = (yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["config", "--get", "branch.t3/new-patrol.t3-merge-base-ref"],
          })).stdout.trim();
          assert.equal(mergeBaseRef, "refs/remotes/origin/main");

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

          // Transfer row stays durable until caller confirms binding.
          const pendingTransfers = yield* sql<{ readonly transfer_id: string }>`
            SELECT transfer_id FROM worktree_reuse_transfers
          `;
          assert.equal(pendingTransfers.length, 1);
          yield* reuse.confirmTransfer(acquired!.transferId);
          assert.isFalse(yield* fs.exists(path.join(targetPath, ".t3", "setup-done")));
          const afterConfirm = yield* sql<{ readonly transfer_id: string }>`
            SELECT transfer_id FROM worktree_reuse_transfers
          `;
          assert.equal(afterConfirm.length, 0);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.scoped, Effect.provide(baseTestLayer)),
  );

  it.live(
    "rejects non-automation, disabled, ignored secrets/symlinks, clean index flags, pushed unmerged commits, outbox effects, scheduled existing_worktree, and main-branch policy violations",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeReuseHarness({ botWorktreeReuse: false });
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const sql = yield* SqlClient.SqlClient;
          const reuse = yield* WorktreeReuseService.WorktreeReuseService;

          const projectId = ProjectId.make("project-1");
          const firstCommit = yield* initGitRepo(harness.repoDir);
          const remoteDir = path.join(harness.temp, "origin.git");
          yield* fs.makeDirectory(remoteDir, { recursive: true });
          yield* git.execute({ operation: "test", cwd: remoteDir, args: ["init", "--bare"] });
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["remote", "add", "origin", remoteDir],
          });
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["push", "origin", "main"],
          });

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

          const tryReuse = (suffix: string, targetBaseRef = "main") =>
            reuse.tryAcquire({
              targetThreadId: ThreadId.make(`thread-target-${suffix}`),
              projectId,
              repositoryCwd: harness.repoDir,
              targetBaseRef,
              baseRefName: targetBaseRef,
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

          // 3. Main-branch-only policy rejects non-main base branch on reuse path.
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["branch", "feat/other", firstCommit],
          });
          yield* Ref.update(harness.settingsRef, (s) => ({
            ...s,
            newWorktreesMainBranchOnly: true,
          }));
          assert.isNull(yield* tryReuse("main-only", "feat/other"));
          yield* Ref.update(harness.settingsRef, (s) => ({
            ...s,
            newWorktreesMainBranchOnly: false,
          }));

          // 4. Active terminal inside candidate blocks reuse.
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

          // 5. Pending effect outbox entry blocks reuse.
          yield* sql`
            INSERT INTO orchestration_v2_effect_outbox (
              effect_id, command_id, thread_id, effect_type, payload_json, status,
              attempt_count, available_at, created_at, updated_at
            ) VALUES (
              'eff-1', 'cmd-1', ${oldThreadId}, 'settle', '{}', 'pending',
              0, '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z'
            )
          `;
          assert.isNull(yield* tryReuse("outbox"));
          yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE effect_id = 'eff-1'`;

          // 6. Scheduled task targeting `existing_worktree` blocks reuse.
          yield* sql`
            INSERT INTO scheduled_tasks (
              task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
              workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
              created_by, creation_source, created_at, updated_at, last_run_status, run_count
            ) VALUES (
              'sched-existing', 'Patrol', 'check', 1, '{}', ${projectId}, NULL,
              ${JSON.stringify({ type: "existing_worktree", worktreePath: canonicalWt })},
              '{}', 'full-access', 'default', 'user', 'ui',
              '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', 'idle', 0
            )
          `;
          assert.isNull(yield* tryReuse("sched-existing"));
          yield* sql`DELETE FROM scheduled_tasks WHERE task_id = 'sched-existing'`;

          // 6b. Legacy task_folders record overlapping sourcePath blocks reuse.
          yield* sql`
            INSERT INTO task_folders (
              root, real_root, project_id, project_root, anchor, project_path,
              project_is_worktree, repositories_json, created_at
            ) VALUES (
              ${canonicalWt}, ${canonicalWt}, ${projectId}, ${harness.repoDir},
              ${harness.repoDir}, ${canonicalWt}, 1, '[]', '2027-01-01T00:00:00.000Z'
            )
          `;
          assert.isNull(yield* tryReuse("task-folder"));
          yield* sql`DELETE FROM task_folders WHERE root = ${canonicalWt}`;

          // 7. Non-disposable ignored file (.env.local) and ignored symlink (.env.link) rejected.
          yield* fs.writeFileString(path.join(canonicalWt, ".env.local"), "SECRET=1\n");
          assert.isNull(yield* tryReuse("env"));
          yield* fs.remove(path.join(canonicalWt, ".env.local"));

          const secretOutside = path.join(harness.temp, "prod.env");
          yield* fs.writeFileString(secretOutside, "PROD=1\n");
          yield* fs.symlink(secretOutside, path.join(canonicalWt, ".env.link"));
          assert.isNull(yield* tryReuse("symlink"));
          yield* fs.remove(path.join(canonicalWt, ".env.link"));

          // 8. Clean file marked `assume-unchanged` must be rejected (prevents hiding new edits).
          yield* git.execute({
            operation: "test",
            cwd: canonicalWt,
            args: ["update-index", "--assume-unchanged", "README.md"],
          });
          assert.isNull(yield* tryReuse("assume-unchanged-clean"));
          yield* git.execute({
            operation: "test",
            cwd: canonicalWt,
            args: ["update-index", "--no-assume-unchanged", "README.md"],
          });

          // 9. Pushed to remote feature branch but NOT merged into main must be rejected.
          yield* commitFile(canonicalWt, "feature-only.txt", "wip\n", "feature wip");
          yield* git.execute({
            operation: "test",
            cwd: canonicalWt,
            args: ["push", "origin", "t3/cand-1"],
          });
          assert.isNull(yield* tryReuse("pushed-unmerged"));
          assert.isTrue(yield* fs.exists(canonicalWt));
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.scoped, Effect.provide(baseTestLayer)),
  );

  it.live(
    "refuses to traverse a tracked .t3 symlink or delete tracked setup markers introduced by target commit",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeReuseHarness({ botWorktreeReuse: true });
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const reuse = yield* WorktreeReuseService.WorktreeReuseService;

          const projectId = ProjectId.make("project-symlink");
          const firstCommit = yield* initGitRepo(harness.repoDir);

          // Outside directory with a file named `setup-done` that must NEVER be deleted.
          const outsideDir = path.join(harness.temp, "outside-secret-dir");
          yield* fs.makeDirectory(outsideDir, { recursive: true });
          const outsideTarget = path.join(outsideDir, "setup-done");
          yield* fs.writeFileString(outsideTarget, "DO_NOT_DELETE\n");

          const wtPath = path.join(harness.worktreesDir, "repo", "sym-cand");
          yield* fs.makeDirectory(path.dirname(wtPath), { recursive: true });
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["worktree", "add", "-b", "t3/sym-old", wtPath, firstCommit],
          });
          const canonicalWt = yield* fs.realPath(wtPath);
          yield* fs.makeDirectory(path.join(canonicalWt, ".t3"), { recursive: true });
          yield* fs.writeFileString(path.join(canonicalWt, ".t3", "setup-done"), "old-marker");

          const oldThreadId = ThreadId.make("thread-sym-old");
          yield* insertThreadProjection({
            threadId: oldThreadId,
            projectId,
            worktreePath: canonicalWt,
            branch: "t3/sym-old",
          });
          yield* reuse.recordOrigin({ threadId: oldThreadId, origin: "bot-launch", projectId });

          // Target commit replaces `.t3` with a tracked symlink pointing outside the worktree.
          yield* fs.symlink(outsideDir, path.join(harness.repoDir, ".t3"));
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["add", "-f", ".t3"],
          });
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: [
              "-c",
              "user.name=Test",
              "-c",
              "user.email=test@example.com",
              "commit",
              "-m",
              "add tracked .t3 symlink",
            ],
          });

          // Remove untracked `.t3/setup-done` only if git checkout succeeds (here checkout itself
          // refuses to overwrite `.t3` directory or succeeds if `.t3` is tracked; in both cases
          // `outsideTarget` MUST remain untouched!).
          const acquired = yield* reuse.tryAcquire({
            targetThreadId: ThreadId.make("thread-sym-new"),
            projectId,
            repositoryCwd: harness.repoDir,
            targetBaseRef: "main",
            newBranch: "t3/sym-new",
            targetPath: null,
            origin: "bot-launch",
          });
          assert.isTrue(yield* fs.exists(outsideTarget));
          assert.equal(yield* fs.readFileString(outsideTarget), "DO_NOT_DELETE\n");
          if (acquired !== null) {
            yield* reuse.confirmTransfer(acquired.transferId);
          }

          // Separately verify a tracked regular `.t3/setup-done` file introduced by target commit
          // is NOT deleted and leaves the new checkout completely clean.
          const repo2 = path.join(harness.temp, "repo-tracked-marker");
          yield* fs.makeDirectory(repo2, { recursive: true });
          const base2 = yield* initGitRepo(repo2);
          const wt2 = path.join(harness.worktreesDir, "repo-tracked-marker", "cand-tracked");
          yield* fs.makeDirectory(path.dirname(wt2), { recursive: true });
          yield* git.execute({
            operation: "test",
            cwd: repo2,
            args: ["worktree", "add", "-b", "t3/tracked-old", wt2, base2],
          });
          const canonicalWt2 = yield* fs.realPath(wt2);
          // Seed an untracked `.t3/setup-running` marker so post-checkout removal actually runs
          // while leaving the tracked `.t3/setup-done` introduced by the target commit intact.
          yield* fs.makeDirectory(path.join(canonicalWt2, ".t3"), { recursive: true });
          yield* fs.writeFileString(path.join(canonicalWt2, ".t3", "setup-running"), "1");
          const oldId2 = ThreadId.make("thread-tracked-marker-old");
          const projectId2 = ProjectId.make("project-tracked-marker");
          yield* insertThreadProjection({
            threadId: oldId2,
            projectId: projectId2,
            worktreePath: canonicalWt2,
            branch: "t3/tracked-old",
          });
          yield* reuse.recordOrigin({
            threadId: oldId2,
            origin: "bot-launch",
            projectId: projectId2,
          });
          // Target commit tracks `.t3/setup-done` directly.
          yield* commitFile(repo2, ".t3/setup-done", "tracked-content\n", "track setup-done");
          const acquiredTracked = yield* reuse.tryAcquire({
            targetThreadId: ThreadId.make("thread-tracked-marker-new"),
            projectId: projectId2,
            repositoryCwd: repo2,
            targetBaseRef: "main",
            newBranch: "t3/tracked-new",
            targetPath: null,
            origin: "bot-launch",
          });
          assert.isNotNull(acquiredTracked);
          // Setup markers stay intact until durable binding is confirmed so pre-bind aborts
          // restore the source checkout without losing its original `.t3/setup-*` markers.
          assert.isTrue(
            yield* fs.exists(path.join(acquiredTracked!.worktreePath, ".t3", "setup-running")),
          );
          yield* reuse.confirmTransfer(acquiredTracked!.transferId);
          assert.isFalse(
            yield* fs.exists(path.join(acquiredTracked!.worktreePath, ".t3", "setup-running")),
          );
          assert.equal(
            yield* fs.readFileString(path.join(acquiredTracked!.worktreePath, ".t3", "setup-done")),
            "tracked-content\n",
          );
          const statusAfter = (yield* git.execute({
            operation: "test",
            cwd: acquiredTracked!.worktreePath,
            args: ["status", "--porcelain"],
          })).stdout.trim();
          assert.equal(statusAfter, "");
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.scoped, Effect.provide(baseTestLayer)),
  );

  it.live(
    "restores original branch and removes newly created branch when post-checkout hook fails after HEAD switches, and saves legacy recovery head on success",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeReuseHarness({ botWorktreeReuse: true });
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const sql = yield* SqlClient.SqlClient;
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

          // Install a post-checkout hook that fails ONLY when switching to `t3/hook-fail`,
          // simulating a checkout failure AFTER git already created the branch and moved HEAD.
          const hooksDir = path.join(harness.temp, "hooks");
          yield* fs.makeDirectory(hooksDir, { recursive: true });
          const hookPath = path.join(hooksDir, "post-checkout");
          yield* fs.writeFileString(
            hookPath,
            '#!/bin/sh\nbranch=$(git symbolic-ref --short HEAD 2>/dev/null || true)\nif [ "$branch" = "t3/hook-fail" ]; then exit 1; fi\nexit 0\n',
          );
          yield* fs.chmod(hookPath, 0o755);
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["config", "core.hooksPath", hooksDir],
          });

          const failed = yield* reuse.tryAcquire({
            targetThreadId: ThreadId.make("thread-rollback-fail"),
            projectId,
            repositoryCwd: harness.repoDir,
            targetBaseRef: "main",
            newBranch: "t3/hook-fail",
            targetPath: null,
            origin: "bot-launch",
          });
          assert.isNull(failed);
          // Directory moved back, original branch restored, newly created branch deleted, setup marker preserved.
          assert.isTrue(yield* fs.exists(path.join(canonicalWt, ".t3", "setup-done")));
          const restoredBranch = (yield* git.execute({
            operation: "test",
            cwd: canonicalWt,
            args: ["symbolic-ref", "--short", "HEAD"],
          })).stdout.trim();
          assert.equal(restoredBranch, "t3/actual-head");
          const leakedBranch = yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["show-ref", "--verify", "--quiet", "refs/heads/t3/hook-fail"],
            allowNonZeroExit: true,
          });
          assert.notEqual(leakedBranch.exitCode, 0);
          const remainingTransfers = yield* sql<{ readonly transfer_id: string }>`
            SELECT transfer_id FROM worktree_reuse_transfers
          `;
          assert.equal(remainingTransfers.length, 0);

          // Clear hook and succeed; verify findSavedWorktreeHead finds `t3/actual-head`.
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["config", "--unset", "core.hooksPath"],
          });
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
          yield* reuse.confirmTransfer(succeeded!.transferId);
          const savedHead = yield* git.findSavedWorktreeHead({
            cwd: harness.repoDir,
            path: canonicalWt,
          });
          assert.isNotNull(savedHead);
          assert.equal(savedHead!.refName, "t3/actual-head");
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.scoped, Effect.provide(baseTestLayer)),
  );

  it.live(
    "recovers interrupted transfers across post-checkout unbound crash, abortTransfer, and refuses mismatched replacement checkouts",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeReuseHarness({ botWorktreeReuse: true });
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const sql = yield* SqlClient.SqlClient;
          const reuse = yield* WorktreeReuseService.WorktreeReuseService;

          const projectId = ProjectId.make("project-recovery");
          const firstCommit = yield* initGitRepo(harness.repoDir);
          const wtPath = path.join(harness.worktreesDir, "workspace-rec-1", "repo");
          yield* fs.makeDirectory(path.dirname(wtPath), { recursive: true });
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["worktree", "add", "-b", "t3/rec-old", wtPath, firstCommit],
          });
          const canonicalOld = yield* fs.realPath(wtPath);
          const oldThreadId = ThreadId.make("thread-rec-old");
          yield* insertThreadProjection({
            threadId: oldThreadId,
            projectId,
            worktreePath: canonicalOld,
            branch: "t3/rec-old",
            withWorkspace: true,
          });
          yield* reuse.recordOrigin({ threadId: oldThreadId, origin: "bot-launch", projectId });

          // Acquire WITHOUT confirming binding (simulating a crash right after checkout before bind).
          const targetPath = path.join(harness.worktreesDir, "workspace-rec-2", "repo");
          const acquired = yield* reuse.tryAcquire({
            targetThreadId: ThreadId.make("thread-rec-new"),
            projectId,
            repositoryCwd: harness.repoDir,
            targetBaseRef: "main",
            newBranch: "t3/rec-new",
            targetPath,
            origin: "bot-launch",
          });
          assert.isNotNull(acquired);
          assert.isFalse(yield* fs.exists(canonicalOld));
          assert.isTrue(yield* fs.exists(acquired!.worktreePath));

          // Run startup recovery: since `thread-rec-new` never bound, it must switch back to
          // `t3/rec-old`, delete `t3/rec-new`, move directory back, and clear snapshot + transfer row.
          yield* reuse.recoverInterruptedTransfers();

          assert.isTrue(yield* fs.exists(canonicalOld));
          assert.isFalse(yield* fs.exists(acquired!.worktreePath));
          const recoveredBranch = (yield* git.execute({
            operation: "test",
            cwd: canonicalOld,
            args: ["symbolic-ref", "--short", "HEAD"],
          })).stdout.trim();
          assert.equal(recoveredBranch, "t3/rec-old");
          const deletedNewBranch = yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["show-ref", "--verify", "--quiet", "refs/heads/t3/rec-new"],
            allowNonZeroExit: true,
          });
          assert.notEqual(deletedNewBranch.exitCode, 0);
          assert.equal((yield* sql`SELECT group_id FROM managed_worktree_snapshots`).length, 0);
          assert.equal((yield* sql`SELECT transfer_id FROM worktree_reuse_transfers`).length, 0);

          // Now exercise explicit `abortTransfer` + `onAcquired` handoff and verify branch metadata cleanup.
          let handedOffTransferId: string | null = null;
          const targetPath2 = path.join(harness.worktreesDir, "workspace-rec-3", "repo");
          const acquired2 = yield* reuse.tryAcquire({
            targetThreadId: ThreadId.make("thread-rec-abort"),
            projectId,
            repositoryCwd: harness.repoDir,
            targetBaseRef: "main",
            baseRefName: "main",
            newBranch: "t3/rec-abort",
            targetPath: targetPath2,
            origin: "bot-launch",
            onAcquired: (acq) => {
              handedOffTransferId = acq.transferId;
            },
          });
          assert.isNotNull(acquired2);
          assert.equal(handedOffTransferId, acquired2!.transferId);
          const startShaBeforeAbort = (yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["config", "--get", "branch.t3/rec-abort.t3-worktree-start-sha"],
          })).stdout.trim();
          assert.equal(startShaBeforeAbort, firstCommit);
          yield* reuse.abortTransfer(acquired2!.transferId);
          assert.isTrue(yield* fs.exists(canonicalOld));
          assert.isFalse(yield* fs.exists(acquired2!.worktreePath));
          const startShaAfterAbort = yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["config", "--get", "branch.t3/rec-abort.t3-worktree-start-sha"],
            allowNonZeroExit: true,
          });
          assert.notEqual(startShaAfterAbort.exitCode, 0);

          // Now simulate a same-path replacement checkout whose directory identity (inode/birthtime)
          // differs while paths match: recovery must NOT move it and must retain the transfer row.
          const unrelatedPath = path.join(harness.worktreesDir, "workspace-unrelated", "repo");
          yield* fs.makeDirectory(path.dirname(unrelatedPath), { recursive: true });
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["worktree", "add", "-b", "t3/unrelated", unrelatedPath, firstCommit],
          });
          const canonicalUnrelated = yield* fs.realPath(unrelatedPath);
          const resolver = yield* WorkspaceRepositoryResolver.WorkspaceRepositoryResolver;
          const liveIdentity = yield* resolver.inspect(canonicalUnrelated);
          const missingSource = path.join(harness.worktreesDir, "workspace-gone", "repo");
          const mismatchedIdentity = JSON.stringify("0:0:0");
          yield* sql`
            INSERT INTO worktree_reuse_transfers (
              transfer_id, source_thread_id, target_thread_id, source_path, target_path,
              source_branch, source_head_sha, target_branch, target_base_commit,
              expected_common_dir, expected_git_dir,
              expected_common_dir_identity_json, expected_git_dir_identity_json,
              recovery_group_id, recovery_ref, stage, created_at
            ) VALUES (
              'tx-mismatch', 'old', 'new', ${missingSource}, ${canonicalUnrelated},
              't3/unrelated', ${firstCommit}, 't3/target', ${firstCommit},
              ${liveIdentity.commonDir}, ${liveIdentity.gitDir},
              ${JSON.stringify(liveIdentity.commonDirIdentity)}, ${mismatchedIdentity},
              NULL, NULL, 'moved', '2027-01-01T00:00:00.000Z'
            )
          `;
          yield* reuse.recoverInterruptedTransfers();
          assert.isTrue(yield* fs.exists(canonicalUnrelated));
          assert.isFalse(yield* fs.exists(missingSource));
          // Ambiguous mismatched transfer stays retained instead of silently dropped.
          assert.equal(
            (yield* sql`SELECT transfer_id FROM worktree_reuse_transfers WHERE transfer_id = 'tx-mismatch'`)
              .length,
            1,
          );
          yield* sql`DELETE FROM worktree_reuse_transfers WHERE transfer_id = 'tx-mismatch'`;

          // Verify rollback refuses to overwrite a conflicting ignored file created after switching
          // branches (`--no-overwrite-ignore`) and retains the transfer row for manual inspection.
          const repoIgnore = path.join(harness.temp, "repo-no-overwrite-ignore");
          yield* fs.makeDirectory(repoIgnore, { recursive: true });
          yield* initGitRepo(repoIgnore);
          const srcCommit = yield* commitFile(
            repoIgnore,
            "user-cfg.txt",
            "tracked-v1\n",
            "track cfg",
          );
          const wtIgn = path.join(harness.worktreesDir, "repo-no-overwrite-ignore", "cand-ign");
          yield* fs.makeDirectory(path.dirname(wtIgn), { recursive: true });
          yield* git.execute({
            operation: "test",
            cwd: repoIgnore,
            args: ["worktree", "add", "-b", "t3/ign-old", wtIgn, srcCommit],
          });
          const canonicalWtIgn = yield* fs.realPath(wtIgn);
          const ignThreadId = ThreadId.make("thread-ign-old");
          const ignProjectId = ProjectId.make("project-ign");
          yield* insertThreadProjection({
            threadId: ignThreadId,
            projectId: ignProjectId,
            worktreePath: canonicalWtIgn,
            branch: "t3/ign-old",
          });
          yield* reuse.recordOrigin({
            threadId: ignThreadId,
            origin: "bot-launch",
            projectId: ignProjectId,
          });
          // Target commit removes `user-cfg.txt` and adds it to `.gitignore`.
          yield* git.execute({
            operation: "test",
            cwd: repoIgnore,
            args: ["rm", "user-cfg.txt"],
          });
          yield* fs.writeFileString(
            path.join(repoIgnore, ".gitignore"),
            "node_modules/\n.env.local\n.env.link\n.t3/\nuser-cfg.txt\n",
          );
          yield* git.execute({ operation: "test", cwd: repoIgnore, args: ["add", ".gitignore"] });
          yield* git.execute({
            operation: "test",
            cwd: repoIgnore,
            args: [
              "-c",
              "user.name=Test",
              "-c",
              "user.email=test@example.com",
              "commit",
              "-m",
              "remove and ignore user-cfg.txt",
            ],
          });
          // Install post-checkout hook that writes user data into the newly ignored `user-cfg.txt`
          // and fails checkout on `t3/ign-fail`.
          const ignHooksDir = path.join(harness.temp, "ign-hooks");
          yield* fs.makeDirectory(ignHooksDir, { recursive: true });
          const ignHook = path.join(ignHooksDir, "post-checkout");
          yield* fs.writeFileString(
            ignHook,
            '#!/bin/sh\nbranch=$(git symbolic-ref --short HEAD 2>/dev/null || true)\nif [ "$branch" = "t3/ign-fail" ]; then printf "USER_DATA\\n" > user-cfg.txt; exit 1; fi\nexit 0\n',
          );
          yield* fs.chmod(ignHook, 0o755);
          yield* git.execute({
            operation: "test",
            cwd: repoIgnore,
            args: ["config", "core.hooksPath", ignHooksDir],
          });
          const ignTarget = path.join(
            harness.worktreesDir,
            "repo-no-overwrite-ignore",
            "target-ign",
          );
          const ignFailed = yield* reuse.tryAcquire({
            targetThreadId: ThreadId.make("thread-ign-new"),
            projectId: ignProjectId,
            repositoryCwd: repoIgnore,
            targetBaseRef: "main",
            newBranch: "t3/ign-fail",
            targetPath: ignTarget,
            origin: "bot-launch",
          });
          assert.isNull(ignFailed);
          // Ignored file created after branch switch must NOT be overwritten by rollback checkout.
          assert.equal(
            yield* fs.readFileString(path.join(ignTarget, "user-cfg.txt")),
            "USER_DATA\n",
          );
          assert.equal((yield* sql`SELECT transfer_id FROM worktree_reuse_transfers`).length, 1);
          // Preparation retry must refuse to adopt `ignTarget` while the failed rollback remains unresolved.
          assert.isFalse(yield* reuse.ensurePathFreeOfTransfers(ignTarget));

          // Verify resumed rollback refuses to delete `target_branch` if another worktree checked it out.
          yield* sql`DELETE FROM worktree_reuse_transfers`;
          const checkedOutElsewherePath = path.join(
            harness.worktreesDir,
            "workspace-branch-in-use",
            "repo",
          );
          yield* fs.makeDirectory(path.dirname(checkedOutElsewherePath), { recursive: true });
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: [
              "worktree",
              "add",
              "-b",
              "t3/in-use-branch",
              checkedOutElsewherePath,
              firstCommit,
            ],
          });
          const canonicalOldIdentity = yield* resolver.inspect(canonicalOld);
          const missingTarget = path.join(harness.worktreesDir, "workspace-missing-target", "repo");
          yield* sql`
            INSERT INTO worktree_reuse_transfers (
              transfer_id, source_thread_id, target_thread_id, source_path, target_path,
              source_branch, source_head_sha, target_branch, target_base_commit,
              expected_common_dir, expected_git_dir,
              expected_common_dir_identity_json, expected_git_dir_identity_json,
              recovery_group_id, recovery_ref, stage, created_at
            ) VALUES (
              'tx-branch-in-use', ${oldThreadId}, 'new', ${canonicalOld}, ${missingTarget},
              't3/rec-old', ${firstCommit}, 't3/in-use-branch', ${firstCommit},
              ${canonicalOldIdentity.commonDir}, ${canonicalOldIdentity.gitDir},
              ${JSON.stringify(canonicalOldIdentity.commonDirIdentity)},
              ${JSON.stringify(canonicalOldIdentity.gitDirIdentity)},
              NULL, NULL, 'rolling_back', '2027-01-01T00:00:00.000Z'
            )
          `;
          yield* reuse.recoverInterruptedTransfers();
          // Checked-out branch must remain intact and transfer row must be retained.
          const branchStillExists = yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["show-ref", "--verify", "--quiet", "refs/heads/t3/in-use-branch"],
            allowNonZeroExit: true,
          });
          assert.equal(branchStillExists.exitCode, 0);
          assert.equal(
            (yield* sql`SELECT transfer_id FROM worktree_reuse_transfers WHERE transfer_id = 'tx-branch-in-use'`)
              .length,
            1,
          );

          // A detached worktree rebasing `target_branch` still reserves it (even if its checkout
          // path is unavailable/unmounted or the branch is only reserved in `update-refs`).
          yield* sql`DELETE FROM worktree_reuse_transfers`;
          const rebasingWt = path.join(harness.worktreesDir, "workspace-rebasing", "repo");
          yield* fs.makeDirectory(path.dirname(rebasingWt), { recursive: true });
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["branch", "t3/rebasing-branch", firstCommit],
          });
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["branch", "t3/update-refs-branch", firstCommit],
          });
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["worktree", "add", "--detach", rebasingWt, firstCommit],
          });
          const rebasingIdentity = yield* resolver.inspect(rebasingWt);
          yield* fs.makeDirectory(path.join(rebasingIdentity.gitDir, "rebase-merge"), {
            recursive: true,
          });
          yield* fs.writeFileString(
            path.join(rebasingIdentity.gitDir, "rebase-merge", "head-name"),
            "refs/heads/t3/rebasing-branch\n",
          );
          yield* fs.writeFileString(
            path.join(rebasingIdentity.gitDir, "rebase-merge", "update-refs"),
            `refs/heads/t3/update-refs-branch\n${firstCommit}\n${"0".repeat(40)}\n`,
          );
          // Simulate an unavailable/unmounted checkout drive while Git retains its admin dir.
          yield* fs.remove(rebasingWt, { recursive: true });
          yield* sql`
            INSERT INTO worktree_reuse_transfers (
              transfer_id, source_thread_id, target_thread_id, source_path, target_path,
              source_branch, source_head_sha, target_branch, target_base_commit,
              expected_common_dir, expected_git_dir,
              expected_common_dir_identity_json, expected_git_dir_identity_json,
              recovery_group_id, recovery_ref, stage, created_at
            ) VALUES (
              'tx-branch-rebasing', ${oldThreadId}, 'new', ${canonicalOld}, ${missingTarget},
              't3/rec-old', ${firstCommit}, 't3/rebasing-branch', ${firstCommit},
              ${canonicalOldIdentity.commonDir}, ${canonicalOldIdentity.gitDir},
              ${JSON.stringify(canonicalOldIdentity.commonDirIdentity)},
              ${JSON.stringify(canonicalOldIdentity.gitDirIdentity)},
              NULL, NULL, 'rolling_back', '2027-01-01T00:00:00.000Z'
            )
          `;
          // Active/retained transfers also block legacy restore paths overlapping either path.
          assert.isTrue(
            yield* WorktreeReuseService.hasOverlappingWorktreeReuseTransfer(sql, missingTarget),
          );
          yield* reuse.recoverInterruptedTransfers();
          const rebasingStillExists = yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["show-ref", "--verify", "--quiet", "refs/heads/t3/rebasing-branch"],
            allowNonZeroExit: true,
          });
          assert.equal(rebasingStillExists.exitCode, 0);
          assert.equal(
            (yield* sql`SELECT transfer_id FROM worktree_reuse_transfers WHERE transfer_id = 'tx-branch-rebasing'`)
              .length,
            1,
          );

          yield* sql`DELETE FROM worktree_reuse_transfers`;
          yield* sql`
            INSERT INTO worktree_reuse_transfers (
              transfer_id, source_thread_id, target_thread_id, source_path, target_path,
              source_branch, source_head_sha, target_branch, target_base_commit,
              expected_common_dir, expected_git_dir,
              expected_common_dir_identity_json, expected_git_dir_identity_json,
              recovery_group_id, recovery_ref, stage, created_at
            ) VALUES (
              'tx-branch-update-refs', ${oldThreadId}, 'new2', ${canonicalOld}, ${missingTarget},
              't3/rec-old', ${firstCommit}, 't3/update-refs-branch', ${firstCommit},
              ${canonicalOldIdentity.commonDir}, ${canonicalOldIdentity.gitDir},
              ${JSON.stringify(canonicalOldIdentity.commonDirIdentity)},
              ${JSON.stringify(canonicalOldIdentity.gitDirIdentity)},
              NULL, NULL, 'rolling_back', '2027-01-01T00:00:00.000Z'
            )
          `;
          yield* reuse.recoverInterruptedTransfers();
          const updateRefsStillExists = yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["show-ref", "--verify", "--quiet", "refs/heads/t3/update-refs-branch"],
            allowNonZeroExit: true,
          });
          assert.equal(updateRefsStillExists.exitCode, 0);
          assert.equal(
            (yield* sql`SELECT transfer_id FROM worktree_reuse_transfers WHERE transfer_id = 'tx-branch-update-refs'`)
              .length,
            1,
          );

          // Shorthand `u <ref>` in `git-rebase-todo`, empty/malformed `update-refs`, and
          // symbolic target refs must all fail closed without deleting branches.
          yield* sql`DELETE FROM worktree_reuse_transfers`;
          yield* fs.remove(path.join(rebasingIdentity.gitDir, "rebase-merge", "update-refs"));
          yield* fs.writeFileString(
            path.join(rebasingIdentity.gitDir, "rebase-merge", "git-rebase-todo"),
            "u refs/heads/t3/todo-u-branch\n",
          );
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["branch", "t3/todo-u-branch", firstCommit],
          });
          yield* sql`
            INSERT INTO worktree_reuse_transfers (
              transfer_id, source_thread_id, target_thread_id, source_path, target_path,
              source_branch, source_head_sha, target_branch, target_base_commit,
              expected_common_dir, expected_git_dir,
              expected_common_dir_identity_json, expected_git_dir_identity_json,
              recovery_group_id, recovery_ref, stage, created_at
            ) VALUES (
              'tx-branch-todo-u', ${oldThreadId}, 'new3', ${canonicalOld}, ${missingTarget},
              't3/rec-old', ${firstCommit}, 't3/todo-u-branch', ${firstCommit},
              ${canonicalOldIdentity.commonDir}, ${canonicalOldIdentity.gitDir},
              ${JSON.stringify(canonicalOldIdentity.commonDirIdentity)},
              ${JSON.stringify(canonicalOldIdentity.gitDirIdentity)},
              NULL, NULL, 'rolling_back', '2027-01-01T00:00:00.000Z'
            )
          `;
          yield* reuse.recoverInterruptedTransfers();
          assert.equal(
            (yield* git.execute({
              operation: "test",
              cwd: harness.repoDir,
              args: ["show-ref", "--verify", "--quiet", "refs/heads/t3/todo-u-branch"],
              allowNonZeroExit: true,
            })).exitCode,
            0,
          );
          assert.equal(
            (yield* sql`SELECT transfer_id FROM worktree_reuse_transfers WHERE transfer_id = 'tx-branch-todo-u'`)
              .length,
            1,
          );

          yield* sql`DELETE FROM worktree_reuse_transfers`;
          yield* fs.remove(path.join(rebasingIdentity.gitDir, "rebase-merge"), { recursive: true });
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["symbolic-ref", "refs/heads/t3/sym-target", "refs/heads/main"],
          });
          const mainHeadSha = (yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["rev-parse", "refs/heads/main"],
          })).stdout.trim();
          yield* sql`
            INSERT INTO worktree_reuse_transfers (
              transfer_id, source_thread_id, target_thread_id, source_path, target_path,
              source_branch, source_head_sha, target_branch, target_base_commit,
              expected_common_dir, expected_git_dir,
              expected_common_dir_identity_json, expected_git_dir_identity_json,
              recovery_group_id, recovery_ref, stage, created_at
            ) VALUES (
              'tx-branch-symbolic', ${oldThreadId}, 'new4', ${canonicalOld}, ${missingTarget},
              't3/rec-old', ${firstCommit}, 't3/sym-target', ${mainHeadSha},
              ${canonicalOldIdentity.commonDir}, ${canonicalOldIdentity.gitDir},
              ${JSON.stringify(canonicalOldIdentity.commonDirIdentity)},
              ${JSON.stringify(canonicalOldIdentity.gitDirIdentity)},
              NULL, NULL, 'rolling_back', '2027-01-01T00:00:00.000Z'
            )
          `;
          yield* reuse.recoverInterruptedTransfers();
          assert.equal(
            (yield* git.execute({
              operation: "test",
              cwd: harness.repoDir,
              args: ["show-ref", "--verify", "--quiet", "refs/heads/main"],
              allowNonZeroExit: true,
            })).exitCode,
            0,
          );
          assert.equal(
            (yield* sql`SELECT transfer_id FROM worktree_reuse_transfers WHERE transfer_id = 'tx-branch-symbolic'`)
              .length,
            1,
          );
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["update-ref", "--no-deref", "-d", "refs/heads/t3/sym-target"],
          });

          // A zero-exit post-checkout hook that detaches HEAD must be rejected before handoff.
          const detachRepo = path.join(harness.temp, "detach-hook-repo");
          yield* fs.makeDirectory(detachRepo, { recursive: true });
          yield* initGitRepo(detachRepo);
          const detachBase = (yield* git.execute({
            operation: "test",
            cwd: detachRepo,
            args: ["rev-parse", "HEAD"],
          })).stdout.trim();
          const detachWt = path.join(harness.worktreesDir, "detach-hook-repo", "cand-detach");
          yield* fs.makeDirectory(path.dirname(detachWt), { recursive: true });
          yield* git.execute({
            operation: "test",
            cwd: detachRepo,
            args: ["worktree", "add", "-b", "t3/detach-old", detachWt, detachBase],
          });
          const canonicalDetachWt = yield* fs.realPath(detachWt);
          yield* fs.makeDirectory(path.join(canonicalDetachWt, ".t3"), { recursive: true });
          yield* fs.writeFileString(path.join(canonicalDetachWt, ".t3/setup-done"), "1\n");
          const detachHook = path.join(detachRepo, ".git", "hooks", "post-checkout");
          yield* fs.writeFileString(
            detachHook,
            `#!/bin/sh\nif [ "$(git symbolic-ref --short HEAD 2>/dev/null)" = "t3/detach-new" ]; then\n  git checkout --quiet --detach HEAD\nfi\nexit 0\n`,
          );
          yield* fs.chmod(detachHook, 0o755);
          const detachProjectId = ProjectId.make("project-detach");
          const detachOldThreadId = ThreadId.make("thread-detach-old");
          yield* insertThreadProjection({
            threadId: detachOldThreadId,
            projectId: detachProjectId,
            worktreePath: canonicalDetachWt,
            branch: "t3/detach-old",
          });
          yield* reuse.recordOrigin({
            threadId: detachOldThreadId,
            origin: "bot-launch",
            projectId: detachProjectId,
          });
          yield* sql`DELETE FROM worktree_reuse_transfers`;
          assert.isNull(
            yield* reuse.tryAcquire({
              targetThreadId: ThreadId.make("thread-detach-new"),
              projectId: detachProjectId,
              repositoryCwd: detachRepo,
              targetBaseRef: "main",
              newBranch: "t3/detach-new",
              targetPath: null,
              origin: "bot-launch",
            }),
          );
          // Rollback must restore the source checkout, keep its setup marker, delete the
          // created target branch, and clear the transfer journal.
          assert.isTrue(yield* fs.exists(canonicalDetachWt));
          assert.isTrue(yield* fs.exists(path.join(canonicalDetachWt, ".t3/setup-done")));
          assert.equal(
            (yield* git.execute({
              operation: "test",
              cwd: canonicalDetachWt,
              args: ["symbolic-ref", "--short", "HEAD"],
            })).stdout.trim(),
            "t3/detach-old",
          );
          assert.notEqual(
            (yield* git.execute({
              operation: "test",
              cwd: detachRepo,
              args: ["show-ref", "--verify", "--quiet", "refs/heads/t3/detach-new"],
              allowNonZeroExit: true,
            })).exitCode,
            0,
          );
          assert.equal((yield* sql`SELECT transfer_id FROM worktree_reuse_transfers`).length, 0);

          // Pre-existing symbolic recovery ref on a legacy candidate must refuse reuse without
          // overwriting or deleting `main`.
          const symRecRepo = path.join(harness.temp, "sym-rec-repo");
          yield* fs.makeDirectory(symRecRepo, { recursive: true });
          yield* initGitRepo(symRecRepo);
          const symRecFirst = (yield* git.execute({
            operation: "test",
            cwd: symRecRepo,
            args: ["rev-parse", "HEAD"],
          })).stdout.trim();
          yield* fs.writeFileString(path.join(symRecRepo, "second.txt"), "second\n");
          yield* git.execute({ operation: "test", cwd: symRecRepo, args: ["add", "second.txt"] });
          yield* git.execute({
            operation: "test",
            cwd: symRecRepo,
            args: [
              "-c",
              "user.name=Test",
              "-c",
              "user.email=test@example.com",
              "commit",
              "-m",
              "second",
            ],
          });
          const symRecSecond = (yield* git.execute({
            operation: "test",
            cwd: symRecRepo,
            args: ["rev-parse", "HEAD"],
          })).stdout.trim();
          const symRecWt = path.join(harness.worktreesDir, "sym-rec-repo", "cand-sym-rec");
          yield* fs.makeDirectory(path.dirname(symRecWt), { recursive: true });
          yield* git.execute({
            operation: "test",
            cwd: symRecRepo,
            args: ["worktree", "add", "-b", "t3/sym-rec-old", symRecWt, symRecFirst],
          });
          const canonicalSymRecWt = yield* fs.realPath(symRecWt);
          const digester = yield* Digest.Digest;
          const symRecKey = Hex.encode(
            yield* digester.digest(Digest.sha256, new TextEncoder().encode(canonicalSymRecWt)),
          );
          const symRecRefName = `refs/t3/removed-worktrees/${symRecKey}/heads/t3/sym-rec-old`;
          yield* git.execute({
            operation: "test",
            cwd: symRecRepo,
            args: ["symbolic-ref", symRecRefName, "refs/heads/main"],
          });
          const symRecProjectId = ProjectId.make("project-sym-rec");
          const symRecOldThreadId = ThreadId.make("thread-sym-rec-old");
          yield* insertThreadProjection({
            threadId: symRecOldThreadId,
            projectId: symRecProjectId,
            worktreePath: canonicalSymRecWt,
            branch: "t3/sym-rec-recorded",
          });
          yield* reuse.recordOrigin({
            threadId: symRecOldThreadId,
            origin: "bot-launch",
            projectId: symRecProjectId,
          });
          assert.isNull(
            yield* reuse.tryAcquire({
              targetThreadId: ThreadId.make("thread-sym-rec-new"),
              projectId: symRecProjectId,
              repositoryCwd: symRecRepo,
              targetBaseRef: "main",
              newBranch: "t3/sym-rec-new",
              targetPath: null,
              origin: "bot-launch",
            }),
          );
          assert.equal(
            (yield* git.execute({
              operation: "test",
              cwd: symRecRepo,
              args: ["rev-parse", "refs/heads/main"],
            })).stdout.trim(),
            symRecSecond,
          );
          // Even when the legacy thread's recorded branch matches HEAD (`recoveryRef === null`),
          // a pre-existing symbolic saved head ref pointing to `main` must be rejected.
          yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${symRecOldThreadId}`;
          yield* insertThreadProjection({
            threadId: symRecOldThreadId,
            projectId: symRecProjectId,
            worktreePath: canonicalSymRecWt,
            branch: "t3/sym-rec-old",
          });
          assert.isNull(
            yield* reuse.tryAcquire({
              targetThreadId: ThreadId.make("thread-sym-rec-match"),
              projectId: symRecProjectId,
              repositoryCwd: symRecRepo,
              targetBaseRef: "main",
              newBranch: "t3/sym-rec-match",
              targetPath: null,
              origin: "bot-launch",
            }),
          );
          assert.equal(
            (yield* git.execute({
              operation: "test",
              cwd: symRecRepo,
              args: ["rev-parse", "refs/heads/main"],
            })).stdout.trim(),
            symRecSecond,
          );

          // A zero-exit post-checkout hook that marks a tracked file assume-unchanged and edits
          // it must be rejected by the post-checkout hidden-index-flag check.
          const hiddenHookRepo = path.join(harness.temp, "hidden-hook-repo");
          yield* fs.makeDirectory(hiddenHookRepo, { recursive: true });
          yield* initGitRepo(hiddenHookRepo);
          const hiddenBase = (yield* git.execute({
            operation: "test",
            cwd: hiddenHookRepo,
            args: ["rev-parse", "HEAD"],
          })).stdout.trim();
          const hiddenWt = path.join(harness.worktreesDir, "hidden-hook-repo", "cand-hidden");
          yield* fs.makeDirectory(path.dirname(hiddenWt), { recursive: true });
          yield* git.execute({
            operation: "test",
            cwd: hiddenHookRepo,
            args: ["worktree", "add", "-b", "t3/hidden-old", hiddenWt, hiddenBase],
          });
          const canonicalHiddenWt = yield* fs.realPath(hiddenWt);
          const hiddenHook = path.join(hiddenHookRepo, ".git", "hooks", "post-checkout");
          yield* fs.writeFileString(
            hiddenHook,
            `#!/bin/sh\nif [ "$(git symbolic-ref --short HEAD 2>/dev/null)" = "t3/hidden-new" ]; then\n  git update-index --assume-unchanged README.md\n  echo hidden >> README.md\nfi\nexit 0\n`,
          );
          yield* fs.chmod(hiddenHook, 0o755);
          const hiddenProjectId = ProjectId.make("project-hidden-hook");
          const hiddenOldThreadId = ThreadId.make("thread-hidden-hook-old");
          yield* insertThreadProjection({
            threadId: hiddenOldThreadId,
            projectId: hiddenProjectId,
            worktreePath: canonicalHiddenWt,
            branch: "t3/hidden-old",
          });
          yield* reuse.recordOrigin({
            threadId: hiddenOldThreadId,
            origin: "bot-launch",
            projectId: hiddenProjectId,
          });
          assert.isNull(
            yield* reuse.tryAcquire({
              targetThreadId: ThreadId.make("thread-hidden-hook-new"),
              projectId: hiddenProjectId,
              repositoryCwd: hiddenHookRepo,
              targetBaseRef: "main",
              newBranch: "t3/hidden-new",
              targetPath: null,
              origin: "bot-launch",
            }),
          );

          // Crash recovery must verify checkout identity BEFORE accepting a durable path binding
          // so a replaced checkout at `target_path` keeps its `.t3/setup-done` and retains the row.
          yield* sql`DELETE FROM worktree_reuse_transfers`;
          const replacedTarget = path.join(harness.worktreesDir, "repo", "replaced-bound-target");
          yield* fs.makeDirectory(path.dirname(replacedTarget), { recursive: true });
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["worktree", "add", "-b", "t3/replaced-bound", replacedTarget, firstCommit],
          });
          const canonicalReplacedTarget = yield* fs.realPath(replacedTarget);
          yield* fs.makeDirectory(path.join(canonicalReplacedTarget, ".t3"), { recursive: true });
          yield* fs.writeFileString(
            path.join(canonicalReplacedTarget, ".t3", "setup-done"),
            "keep\n",
          );
          const replacedTargetIdentity = yield* resolver.inspect(canonicalReplacedTarget);
          const replacedBoundThreadId = ThreadId.make("thread-replaced-bound");
          yield* insertThreadProjection({
            threadId: replacedBoundThreadId,
            projectId,
            worktreePath: canonicalReplacedTarget,
            branch: "t3/replaced-bound",
          });
          yield* sql`
            INSERT INTO worktree_reuse_transfers (
              transfer_id, source_thread_id, target_thread_id, source_path, target_path,
              source_branch, source_head_sha, target_branch, target_base_commit,
              expected_common_dir, expected_git_dir,
              expected_common_dir_identity_json, expected_git_dir_identity_json,
              recovery_group_id, recovery_ref, stage, created_at
            ) VALUES (
              'tx-replaced-bound', ${oldThreadId}, ${replacedBoundThreadId}, ${missingTarget}, ${canonicalReplacedTarget},
              't3/rec-old', ${firstCommit}, 't3/replaced-bound', ${firstCommit},
              ${replacedTargetIdentity.commonDir}, ${replacedTargetIdentity.gitDir},
              ${JSON.stringify(replacedTargetIdentity.commonDirIdentity)},
              ${JSON.stringify("0:0:0")},
              NULL, NULL, 'checked_out', '2027-01-01T00:00:00.000Z'
            )
          `;
          yield* reuse.recoverInterruptedTransfers();
          assert.isTrue(yield* fs.exists(path.join(canonicalReplacedTarget, ".t3", "setup-done")));
          assert.equal(
            (yield* sql`SELECT transfer_id FROM worktree_reuse_transfers WHERE transfer_id = 'tx-replaced-bound'`)
              .length,
            1,
          );

          // Untracked subfolders and tracked subfolders whose target commit adds root `.gitmodules`
          // must both refuse legacy worktree reuse.
          const subRepo = path.join(harness.temp, "subfolder-repo");
          yield* fs.makeDirectory(subRepo, { recursive: true });
          yield* initGitRepo(subRepo);
          yield* commitFile(subRepo, "packages/app/index.ts", "export {};\n", "add tracked sub");
          const subFirst = (yield* git.execute({
            operation: "test",
            cwd: subRepo,
            args: ["rev-parse", "HEAD"],
          })).stdout.trim();
          const subWt = path.join(harness.worktreesDir, "subfolder-repo", "cand-sub");
          yield* fs.makeDirectory(path.dirname(subWt), { recursive: true });
          yield* git.execute({
            operation: "test",
            cwd: subRepo,
            args: ["worktree", "add", "-b", "t3/sub-old", subWt, subFirst],
          });
          const canonicalSubWt = yield* fs.realPath(subWt);
          const subProjectId = ProjectId.make("project-sub");
          const subOldThreadId = ThreadId.make("thread-sub-old");
          yield* insertThreadProjection({
            threadId: subOldThreadId,
            projectId: subProjectId,
            worktreePath: canonicalSubWt,
            branch: "t3/sub-old",
          });
          yield* reuse.recordOrigin({
            threadId: subOldThreadId,
            origin: "bot-launch",
            projectId: subProjectId,
          });
          const untrackedSub = path.join(subRepo, "untracked-dir");
          yield* fs.makeDirectory(untrackedSub, { recursive: true });
          assert.isNull(
            yield* reuse.tryAcquire({
              targetThreadId: ThreadId.make("thread-untracked-sub"),
              projectId: subProjectId,
              repositoryCwd: untrackedSub,
              targetBaseRef: "main",
              newBranch: "t3/untracked-sub",
              targetPath: null,
              origin: "bot-launch",
            }),
          );
          yield* commitFile(
            subRepo,
            ".gitmodules",
            '[submodule "x"]\n\tpath = x\n\turl = https://example.com/x.git\n',
            "add root gitmodules",
          );
          assert.isNull(
            yield* reuse.tryAcquire({
              targetThreadId: ThreadId.make("thread-tracked-sub-gitmodules"),
              projectId: subProjectId,
              repositoryCwd: path.join(subRepo, "packages", "app"),
              targetBaseRef: "main",
              newBranch: "t3/tracked-sub-gm",
              targetPath: null,
              origin: "bot-launch",
            }),
          );

          // `confirmTransfer` must verify checkout identity before deleting setup markers or
          // clearing the transfer row, and legacy allocation must skip dangling symlinks.
          const confirmRepo = path.join(harness.temp, "confirm-guard-repo");
          yield* fs.makeDirectory(confirmRepo, { recursive: true });
          yield* initGitRepo(confirmRepo);
          const confirmBase = (yield* git.execute({
            operation: "test",
            cwd: confirmRepo,
            args: ["rev-parse", "HEAD"],
          })).stdout.trim();
          const confirmWt = path.join(harness.worktreesDir, "confirm-guard-repo", "cand-confirm");
          yield* fs.makeDirectory(path.dirname(confirmWt), { recursive: true });
          yield* git.execute({
            operation: "test",
            cwd: confirmRepo,
            args: ["worktree", "add", "-b", "t3/confirm-old", confirmWt, confirmBase],
          });
          const canonicalConfirmWt = yield* fs.realPath(confirmWt);
          yield* fs.makeDirectory(path.join(canonicalConfirmWt, ".t3"), { recursive: true });
          yield* fs.writeFileString(path.join(canonicalConfirmWt, ".t3", "setup-done"), "1\n");
          const confirmProjectId = ProjectId.make("project-confirm");
          const confirmOldThreadId = ThreadId.make("thread-confirm-old");
          yield* insertThreadProjection({
            threadId: confirmOldThreadId,
            projectId: confirmProjectId,
            worktreePath: canonicalConfirmWt,
            branch: "t3/confirm-old",
          });
          yield* reuse.recordOrigin({
            threadId: confirmOldThreadId,
            origin: "bot-launch",
            projectId: confirmProjectId,
          });
          // Place a dangling symlink at the primary deterministic legacy target pointing outside worktreesDir.
          const confirmIdentity = yield* resolver.inspect(confirmRepo);
          const targetBranchName = "t3/confirm-new";
          const targetHash = Hex.encode(
            yield* digester.digest(
              Digest.sha256,
              new TextEncoder().encode(`reuse\0${confirmIdentity.commonDir}\0${targetBranchName}`),
            ),
          );
          const canonicalWorktreesDir = yield* fs.realPath(harness.worktreesDir);
          const danglingTarget = path.join(
            canonicalWorktreesDir,
            "confirm-guard-repo",
            `t3-confirm-new-${targetHash.slice(0, 16)}`,
          );
          const escapedOutside = path.join(harness.temp, "escaped-outside-target");
          yield* fs.symlink(escapedOutside, danglingTarget);
          const acquiredConfirm = yield* reuse.tryAcquire({
            targetThreadId: ThreadId.make("thread-confirm-new"),
            projectId: confirmProjectId,
            repositoryCwd: confirmRepo,
            targetBaseRef: "main",
            newBranch: targetBranchName,
            targetPath: null,
            origin: "bot-launch",
          });
          assert.isNotNull(acquiredConfirm);
          assert.isFalse(yield* fs.exists(escapedOutside));
          assert.isTrue(acquiredConfirm!.worktreePath.startsWith(canonicalWorktreesDir));
          assert.notEqual(acquiredConfirm!.worktreePath, danglingTarget);
          // While a transfer is still live in-process (before confirmTransfer/abortTransfer),
          // concurrent `ensurePathFreeOfTransfers` must fail closed without rolling back or deleting it.
          assert.isFalse(yield* reuse.ensurePathFreeOfTransfers(acquiredConfirm!.worktreePath));
          assert.isTrue(yield* fs.exists(acquiredConfirm!.worktreePath));
          assert.equal(
            (yield* sql`SELECT transfer_id FROM worktree_reuse_transfers WHERE transfer_id = ${acquiredConfirm!.transferId}`)
              .length,
            1,
          );
          // Detaching HEAD before confirmation must be rejected without deleting markers or clearing journal,
          // including on crash recovery even when the target thread binding was already persisted.
          const replacedConfirmPath = acquiredConfirm!.worktreePath;
          yield* insertThreadProjection({
            threadId: ThreadId.make("thread-confirm-new"),
            projectId: confirmProjectId,
            worktreePath: replacedConfirmPath,
            branch: targetBranchName,
          });
          yield* git.execute({
            operation: "test",
            cwd: replacedConfirmPath,
            args: ["checkout", "--detach", "HEAD"],
          });
          assert.isFalse(yield* reuse.confirmTransfer(acquiredConfirm!.transferId));
          yield* reuse.recoverInterruptedTransfers();
          assert.isTrue(yield* fs.exists(path.join(replacedConfirmPath, ".t3", "setup-done")));
          assert.equal(
            (yield* sql`SELECT transfer_id FROM worktree_reuse_transfers WHERE transfer_id = ${acquiredConfirm!.transferId}`)
              .length,
            1,
          );
          // Replace the checkout at `acquiredConfirm.worktreePath` with a different repo before confirm.
          yield* git.execute({
            operation: "test",
            cwd: confirmRepo,
            args: ["worktree", "remove", "--force", replacedConfirmPath],
          });
          yield* fs.makeDirectory(replacedConfirmPath, { recursive: true });
          yield* initGitRepo(replacedConfirmPath);
          yield* fs.makeDirectory(path.join(replacedConfirmPath, ".t3"), { recursive: true });
          yield* fs.writeFileString(
            path.join(replacedConfirmPath, ".t3", "setup-done"),
            "replacement\n",
          );
          const confirmedReplacement = yield* reuse.confirmTransfer(acquiredConfirm!.transferId);
          assert.isFalse(confirmedReplacement);
          assert.equal(
            yield* fs.readFileString(path.join(replacedConfirmPath, ".t3", "setup-done")),
            "replacement\n",
          );
          assert.equal(
            (yield* sql`SELECT transfer_id FROM worktree_reuse_transfers WHERE transfer_id = ${acquiredConfirm!.transferId}`)
              .length,
            1,
          );

          // Rollback must refuse to follow a symlink replacing a removed empty source container.
          yield* sql`DELETE FROM worktree_reuse_transfers`;
          const rbRepo = path.join(harness.temp, "rollback-symlink-repo");
          yield* fs.makeDirectory(rbRepo, { recursive: true });
          yield* initGitRepo(rbRepo);
          const rbBase = (yield* git.execute({
            operation: "test",
            cwd: rbRepo,
            args: ["rev-parse", "HEAD"],
          })).stdout.trim();
          const rbSourceContainer = path.join(
            harness.worktreesDir,
            "workspace-00000000-0000-4000-8000-000000000099",
          );
          const rbSourceWt = path.join(rbSourceContainer, "cand-rb");
          yield* fs.makeDirectory(rbSourceContainer, { recursive: true });
          yield* git.execute({
            operation: "test",
            cwd: rbRepo,
            args: ["worktree", "add", "-b", "t3/rb-old", rbSourceWt, rbBase],
          });
          const canonicalRbSourceWt = yield* fs.realPath(rbSourceWt);
          const canonicalRbSourceContainer = path.dirname(canonicalRbSourceWt);
          const rbProjectId = ProjectId.make("project-rb-symlink");
          const rbOldThreadId = ThreadId.make("thread-rb-old");
          yield* insertThreadProjection({
            threadId: rbOldThreadId,
            projectId: rbProjectId,
            worktreePath: canonicalRbSourceWt,
            branch: "t3/rb-old",
          });
          yield* reuse.recordOrigin({
            threadId: rbOldThreadId,
            origin: "bot-launch",
            projectId: rbProjectId,
          });
          const acquiredRb = yield* reuse.tryAcquire({
            targetThreadId: ThreadId.make("thread-rb-new"),
            projectId: rbProjectId,
            repositoryCwd: rbRepo,
            targetBaseRef: "main",
            newBranch: "t3/rb-new",
            targetPath: null,
            origin: "bot-launch",
          });
          assert.isNotNull(acquiredRb);
          // Empty source container was cleaned up by tryAcquire; replace it with an external symlink.
          assert.isFalse(yield* fs.exists(canonicalRbSourceContainer));
          const rbExternalDir = path.join(harness.temp, "rollback-external-dir");
          yield* fs.makeDirectory(rbExternalDir, { recursive: true });
          yield* fs.symlink(rbExternalDir, canonicalRbSourceContainer);
          yield* reuse.abortTransfer(acquiredRb!.transferId);
          assert.isFalse(
            yield* fs.exists(path.join(rbExternalDir, path.basename(canonicalRbSourceWt))),
          );
          assert.equal(
            (yield* git.execute({
              operation: "test",
              cwd: acquiredRb!.worktreePath,
              args: ["symbolic-ref", "--short", "HEAD"],
            })).stdout.trim(),
            "t3/rb-new",
          );
          assert.equal(
            (yield* sql`SELECT transfer_id FROM worktree_reuse_transfers WHERE transfer_id = ${acquiredRb!.transferId}`)
              .length,
            1,
          );
          yield* fs.remove(canonicalRbSourceContainer);
          yield* reuse.abortTransfer(acquiredRb!.transferId);
          assert.isTrue(yield* fs.exists(canonicalRbSourceWt));
          assert.equal(
            (yield* sql`SELECT transfer_id FROM worktree_reuse_transfers WHERE transfer_id = ${acquiredRb!.transferId}`)
              .length,
            0,
          );

          // Reusing with an explicit remote base (`origin/main`) configures upstream tracking.
          yield* git.execute({
            operation: "test",
            cwd: confirmRepo,
            args: ["remote", "add", "origin", "https://example.invalid/confirm.git"],
          });
          yield* git.execute({
            operation: "test",
            cwd: confirmRepo,
            args: ["update-ref", "refs/remotes/origin/main", confirmBase],
          });
          const remoteWt = path.join(harness.worktreesDir, "confirm-guard-repo", "cand-remote");
          yield* git.execute({
            operation: "test",
            cwd: confirmRepo,
            args: ["worktree", "add", "-b", "t3/remote-old", remoteWt, confirmBase],
          });
          const canonicalRemoteWt = yield* fs.realPath(remoteWt);
          const remoteOldThreadId = ThreadId.make("thread-remote-old");
          yield* insertThreadProjection({
            threadId: remoteOldThreadId,
            projectId: confirmProjectId,
            worktreePath: canonicalRemoteWt,
            branch: "t3/remote-old",
          });
          yield* reuse.recordOrigin({
            threadId: remoteOldThreadId,
            origin: "bot-launch",
            projectId: confirmProjectId,
          });
          const acquiredRemote = yield* reuse.tryAcquire({
            targetThreadId: ThreadId.make("thread-remote-new"),
            projectId: confirmProjectId,
            repositoryCwd: confirmRepo,
            targetBaseRef: "origin/main",
            baseRefName: "origin/main",
            newBranch: "t3/remote-new",
            targetPath: null,
            origin: "bot-launch",
          });
          assert.isNotNull(acquiredRemote);
          const upstream = (yield* git.execute({
            operation: "test",
            cwd: acquiredRemote!.worktreePath,
            args: ["rev-parse", "--symbolic-full-name", "@{upstream}"],
          })).stdout.trim();
          assert.equal(upstream, "refs/remotes/origin/main");
          assert.isTrue(yield* reuse.confirmTransfer(acquiredRemote!.transferId));

          // Pre-existing upstream config on an absent target branch blocks reuse without clobbering config,
          // and Unicode branch names ending in U+00A0 survive ref verification and confirmation.
          const preconfigBranch = "t3/preconfigured-target";
          yield* git.execute({
            operation: "test",
            cwd: confirmRepo,
            args: ["config", `branch.${preconfigBranch}.remote`, "origin"],
          });
          yield* git.execute({
            operation: "test",
            cwd: confirmRepo,
            args: ["config", `branch.${preconfigBranch}.merge`, "refs/heads/main"],
          });
          const preconfigWt = path.join(harness.worktreesDir, "confirm-guard-repo", "cand-precfg");
          yield* git.execute({
            operation: "test",
            cwd: confirmRepo,
            args: ["worktree", "add", "-b", "t3/precfg-old", preconfigWt, confirmBase],
          });
          const canonicalPrecfgWt = yield* fs.realPath(preconfigWt);
          const precfgOldThreadId = ThreadId.make("thread-precfg-old");
          yield* insertThreadProjection({
            threadId: precfgOldThreadId,
            projectId: confirmProjectId,
            worktreePath: canonicalPrecfgWt,
            branch: "t3/precfg-old",
          });
          yield* reuse.recordOrigin({
            threadId: precfgOldThreadId,
            origin: "bot-launch",
            projectId: confirmProjectId,
          });
          assert.isNull(
            yield* reuse.tryAcquire({
              targetThreadId: ThreadId.make("thread-precfg-new"),
              projectId: confirmProjectId,
              repositoryCwd: confirmRepo,
              targetBaseRef: "main",
              newBranch: preconfigBranch,
              targetPath: null,
              origin: "bot-launch",
            }),
          );
          assert.equal(
            (yield* git.execute({
              operation: "test",
              cwd: confirmRepo,
              args: ["config", "--get", `branch.${preconfigBranch}.remote`],
            })).stdout.trim(),
            "origin",
          );
          const unicodeBranch = "t3/unicode-\u00A0";
          const acquiredUnicode = yield* reuse.tryAcquire({
            targetThreadId: ThreadId.make("thread-unicode-new"),
            projectId: confirmProjectId,
            repositoryCwd: confirmRepo,
            targetBaseRef: "main",
            newBranch: unicodeBranch,
            targetPath: null,
            origin: "bot-launch",
          });
          assert.isNotNull(acquiredUnicode);
          assert.equal(acquiredUnicode!.branch, unicodeBranch);
          assert.isTrue(yield* reuse.confirmTransfer(acquiredUnicode!.transferId));

          // A failing post-checkout hook that switches back to source_branch and exits 1 must still
          // clean up the newly created target branch and restore the source checkout.
          const switchBackHooksDir = path.join(harness.temp, "switch-back-hooks");
          yield* fs.makeDirectory(switchBackHooksDir, { recursive: true });
          const switchBackHook = path.join(switchBackHooksDir, "post-checkout");
          yield* fs.writeFileString(
            switchBackHook,
            `#!/bin/sh\ngit -c core.hooksPath=/dev/null checkout --quiet t3/hook-back-old\nexit 1\n`,
          );
          yield* fs.chmod(switchBackHook, 0o755);
          yield* git.execute({
            operation: "test",
            cwd: confirmRepo,
            args: ["config", "core.hooksPath", switchBackHooksDir],
          });
          const hookBackWt = path.join(harness.worktreesDir, "confirm-guard-repo", "cand-hback");
          yield* git.execute({
            operation: "test",
            cwd: confirmRepo,
            args: [
              "-c",
              "core.hooksPath=/dev/null",
              "worktree",
              "add",
              "-b",
              "t3/hook-back-old",
              hookBackWt,
              confirmBase,
            ],
          });
          const canonicalHookBackWt = yield* fs.realPath(hookBackWt);
          const hookBackOldThreadId = ThreadId.make("thread-hook-back-old");
          yield* insertThreadProjection({
            threadId: hookBackOldThreadId,
            projectId: confirmProjectId,
            worktreePath: canonicalHookBackWt,
            branch: "t3/hook-back-old",
          });
          yield* reuse.recordOrigin({
            threadId: hookBackOldThreadId,
            origin: "bot-launch",
            projectId: confirmProjectId,
          });
          assert.isNull(
            yield* reuse.tryAcquire({
              targetThreadId: ThreadId.make("thread-hook-back-new"),
              projectId: confirmProjectId,
              repositoryCwd: confirmRepo,
              targetBaseRef: "main",
              newBranch: "t3/hook-back-new",
              targetPath: null,
              origin: "bot-launch",
            }),
          );
          yield* git.execute({
            operation: "test",
            cwd: confirmRepo,
            args: ["config", "--unset", "core.hooksPath"],
          });
          assert.isTrue(yield* fs.exists(canonicalHookBackWt));
          const hookBackRef = yield* git.execute({
            operation: "test",
            cwd: confirmRepo,
            args: ["show-ref", "--verify", "--quiet", "refs/heads/t3/hook-back-new"],
            allowNonZeroExit: true,
          });
          assert.equal(hookBackRef.exitCode, 1);

          // Revision expressions like `@{-1}` must be rejected before journaling.
          assert.isNull(
            yield* reuse.tryAcquire({
              targetThreadId: ThreadId.make("thread-rev-expr"),
              projectId: confirmProjectId,
              repositoryCwd: confirmRepo,
              targetBaseRef: "main",
              newBranch: "@{-1}",
              targetPath: null,
              origin: "bot-launch",
            }),
          );

          // Legacy allocation must skip deterministic paths still referenced by another thread
          // even when missing on disk, so resuming the original thread cannot alias the new task.
          const aliasBranch = "t3/alias-target";
          const aliasHash = Hex.encode(
            yield* digester.digest(
              Digest.sha256,
              new TextEncoder().encode(`reuse\0${confirmIdentity.commonDir}\0${aliasBranch}`),
            ),
          );
          const reservedAliasPath = path.join(
            canonicalWorktreesDir,
            "confirm-guard-repo",
            `t3-alias-target-${aliasHash.slice(0, 16)}`,
          );
          yield* insertThreadProjection({
            threadId: ThreadId.make("thread-alias-owner"),
            projectId: confirmProjectId,
            worktreePath: reservedAliasPath,
            branch: aliasBranch,
          });
          const acquiredAlias = yield* reuse.tryAcquire({
            targetThreadId: ThreadId.make("thread-alias-new"),
            projectId: confirmProjectId,
            repositoryCwd: confirmRepo,
            targetBaseRef: "main",
            newBranch: aliasBranch,
            targetPath: null,
            origin: "bot-launch",
          });
          assert.isNotNull(acquiredAlias);
          assert.notEqual(acquiredAlias!.worktreePath, reservedAliasPath);
          assert.equal(acquiredAlias!.worktreePath, `${reservedAliasPath}-2`);
          assert.isTrue(yield* reuse.confirmTransfer(acquiredAlias!.transferId));

          // Crash recovery in `creating_branch` stage cleans up a branch created with the
          // transfer's reflog ownership marker and restores the source checkout.
          const cbTargetWt = path.join(harness.worktreesDir, "confirm-guard-repo", "moved-cb");
          yield* git.execute({
            operation: "test",
            cwd: confirmRepo,
            args: ["worktree", "add", "-b", "t3/cb-old", cbTargetWt, confirmBase],
          });
          const canonicalCbTarget = yield* fs.realPath(cbTargetWt);
          const canonicalCbSource = path.join(path.dirname(canonicalCbTarget), "cand-cb");
          const cbTargetIdentity = yield* resolver.inspect(canonicalCbTarget);
          const cbTxId = "tx-creating-branch-crash";
          yield* git.execute({
            operation: "test",
            cwd: cbTargetIdentity.commonDir,
            args: [
              "--git-dir",
              cbTargetIdentity.commonDir,
              "update-ref",
              "--no-deref",
              "--create-reflog",
              "-m",
              `t3-worktree-reuse:${cbTxId}`,
              "refs/heads/t3/cb-new",
              confirmBase,
              "",
            ],
          });
          yield* sql`
            INSERT INTO worktree_reuse_transfers (
              transfer_id, source_thread_id, target_thread_id, source_path, target_path,
              source_branch, source_head_sha, target_branch, target_base_commit,
              expected_common_dir, expected_git_dir,
              expected_common_dir_identity_json, expected_git_dir_identity_json,
              recovery_group_id, recovery_ref, stage, created_at
            ) VALUES (
              ${cbTxId}, 'thread-cb-old', 'thread-cb-new', ${canonicalCbSource}, ${canonicalCbTarget},
              't3/cb-old', ${confirmBase}, 't3/cb-new', ${confirmBase},
              ${cbTargetIdentity.commonDir}, ${cbTargetIdentity.gitDir},
              ${JSON.stringify(cbTargetIdentity.commonDirIdentity)},
              ${JSON.stringify(cbTargetIdentity.gitDirIdentity)},
              NULL, NULL, 'creating_branch', '2026-01-01T00:00:00.000Z'
            )
          `;
          yield* reuse.recoverInterruptedTransfers();
          assert.isTrue(yield* fs.exists(canonicalCbSource));
          assert.isFalse(yield* fs.exists(canonicalCbTarget));
          const cbRef = yield* git.execute({
            operation: "test",
            cwd: confirmRepo,
            args: ["show-ref", "--verify", "--quiet", "refs/heads/t3/cb-new"],
            allowNonZeroExit: true,
          });
          assert.equal(cbRef.exitCode, 1);
          assert.equal(
            (yield* sql`SELECT transfer_id FROM worktree_reuse_transfers WHERE transfer_id = ${cbTxId}`)
              .length,
            0,
          );

          // Verify retried `cleaning_metadata` stage refuses to delete a newly recreated branch.
          yield* sql`DELETE FROM worktree_reuse_transfers`;
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["branch", "t3/recreated-branch", firstCommit],
          });
          yield* sql`
            INSERT INTO worktree_reuse_transfers (
              transfer_id, source_thread_id, target_thread_id, source_path, target_path,
              source_branch, source_head_sha, target_branch, target_base_commit,
              expected_common_dir, expected_git_dir,
              expected_common_dir_identity_json, expected_git_dir_identity_json,
              recovery_group_id, recovery_ref, stage, created_at
            ) VALUES (
              'tx-recreated', ${oldThreadId}, 'new', ${canonicalOld}, ${missingTarget},
              't3/rec-old', ${firstCommit}, 't3/recreated-branch', ${firstCommit},
              ${canonicalOldIdentity.commonDir}, ${canonicalOldIdentity.gitDir},
              ${JSON.stringify(canonicalOldIdentity.commonDirIdentity)},
              ${JSON.stringify(canonicalOldIdentity.gitDirIdentity)},
              NULL, NULL, 'cleaning_metadata', '2027-01-01T00:00:00.000Z'
            )
          `;
          yield* reuse.recoverInterruptedTransfers();
          const recreatedStillExists = yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["show-ref", "--verify", "--quiet", "refs/heads/t3/recreated-branch"],
            allowNonZeroExit: true,
          });
          assert.equal(recreatedStillExists.exitCode, 0);
          assert.equal(
            (yield* sql`SELECT transfer_id FROM worktree_reuse_transfers WHERE transfer_id = 'tx-recreated'`)
              .length,
            1,
          );
          yield* sql`DELETE FROM worktree_reuse_transfers WHERE transfer_id = 'tx-recreated'`;

          // A `cleaning_metadata` row whose checkout unexpectedly exists at `target_path` on a
          // recreated `target_branch` (even with a persisted target binding) must never clear the
          // row, downgrade back to `rolling_back`, or delete the recreated branch/metadata.
          const movedBackToTarget = path.join(harness.worktreesDir, "repo", "cand-ambiguous-clean");
          yield* fs.makeDirectory(path.dirname(movedBackToTarget), { recursive: true });
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["worktree", "move", "--", canonicalOld, movedBackToTarget],
          });
          const canonicalAmbiguousTarget = yield* fs.realPath(movedBackToTarget);
          yield* git.execute({
            operation: "test",
            cwd: canonicalAmbiguousTarget,
            args: ["checkout", "t3/recreated-branch"],
          });
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["config", "branch.t3/recreated-branch.t3-merge-base", "main"],
          });
          const ambiguousTargetThreadId = ThreadId.make("new-ambiguous");
          yield* insertThreadProjection({
            threadId: ambiguousTargetThreadId,
            projectId,
            worktreePath: canonicalAmbiguousTarget,
            branch: "t3/recreated-branch",
          });
          const ambiguousIdentity = yield* resolver.inspect(canonicalAmbiguousTarget);
          yield* sql`
            INSERT INTO worktree_reuse_transfers (
              transfer_id, source_thread_id, target_thread_id, source_path, target_path,
              source_branch, source_head_sha, target_branch, target_base_commit,
              expected_common_dir, expected_git_dir,
              expected_common_dir_identity_json, expected_git_dir_identity_json,
              recovery_group_id, recovery_ref, stage, created_at
            ) VALUES (
              'tx-ambiguous-cleaning', ${oldThreadId}, ${ambiguousTargetThreadId}, ${canonicalOld}, ${canonicalAmbiguousTarget},
              't3/rec-old', ${firstCommit}, 't3/recreated-branch', ${firstCommit},
              ${ambiguousIdentity.commonDir}, ${ambiguousIdentity.gitDir},
              ${JSON.stringify(ambiguousIdentity.commonDirIdentity)},
              ${JSON.stringify(ambiguousIdentity.gitDirIdentity)},
              NULL, NULL, 'cleaning_metadata', '2027-01-01T00:00:00.000Z'
            )
          `;
          yield* reuse.recoverInterruptedTransfers();
          const ambiguousRow = yield* sql<{ readonly stage: string }>`
            SELECT stage FROM worktree_reuse_transfers WHERE transfer_id = 'tx-ambiguous-cleaning'
          `;
          assert.equal(ambiguousRow[0]?.stage, "cleaning_metadata");
          assert.isTrue(yield* fs.exists(canonicalAmbiguousTarget));
          assert.equal(
            (yield* git.execute({
              operation: "test",
              cwd: canonicalAmbiguousTarget,
              args: ["symbolic-ref", "--short", "HEAD"],
            })).stdout.trim(),
            "t3/recreated-branch",
          );
          assert.equal(
            (yield* git.execute({
              operation: "test",
              cwd: harness.repoDir,
              args: ["config", "--get", "branch.t3/recreated-branch.t3-merge-base"],
            })).stdout.trim(),
            "main",
          );

          // Reject reusing a worktree with ignored `node_modules/` when target commit removes
          // the ignore rule so those artifacts do not become visible untracked content.
          const unignoreRepo = path.join(harness.temp, "unignore-repo");
          yield* fs.makeDirectory(unignoreRepo, { recursive: true });
          yield* initGitRepo(unignoreRepo);
          const unignoreBase = (yield* git.execute({
            operation: "test",
            cwd: unignoreRepo,
            args: ["rev-parse", "HEAD"],
          })).stdout.trim();
          const unignoreWt = path.join(harness.worktreesDir, "unignore-repo", "cand-nm");
          yield* fs.makeDirectory(path.dirname(unignoreWt), { recursive: true });
          yield* git.execute({
            operation: "test",
            cwd: unignoreRepo,
            args: ["worktree", "add", "-b", "t3/nm-old", unignoreWt, unignoreBase],
          });
          const canonicalUnignoreWt = yield* fs.realPath(unignoreWt);
          yield* fs.makeDirectory(path.join(canonicalUnignoreWt, "node_modules/pkg"), {
            recursive: true,
          });
          yield* fs.writeFileString(
            path.join(canonicalUnignoreWt, "node_modules/pkg/index.js"),
            "module.exports = 1;\n",
          );
          // Target commit removes `node_modules/` from `.gitignore`.
          yield* fs.writeFileString(path.join(unignoreRepo, ".gitignore"), ".env\n");
          yield* git.execute({ operation: "test", cwd: unignoreRepo, args: ["add", ".gitignore"] });
          yield* git.execute({
            operation: "test",
            cwd: unignoreRepo,
            args: [
              "-c",
              "user.name=Test",
              "-c",
              "user.email=test@example.com",
              "commit",
              "-m",
              "drop node_modules ignore rule",
            ],
          });
          const unignoreProjectId = ProjectId.make("project-unignore");
          const unignoreOldThreadId = ThreadId.make("thread-nm-old");
          yield* insertThreadProjection({
            threadId: unignoreOldThreadId,
            projectId: unignoreProjectId,
            worktreePath: canonicalUnignoreWt,
            branch: "t3/nm-old",
          });
          yield* reuse.recordOrigin({
            threadId: unignoreOldThreadId,
            origin: "bot-launch",
            projectId: unignoreProjectId,
          });
          assert.isNull(
            yield* reuse.tryAcquire({
              targetThreadId: ThreadId.make("thread-nm-new"),
              projectId: unignoreProjectId,
              repositoryCwd: unignoreRepo,
              targetBaseRef: "main",
              newBranch: "t3/nm-new",
              targetPath: null,
              origin: "bot-launch",
            }),
          );
          assert.isTrue(yield* fs.exists(canonicalUnignoreWt));

          // Verify a clean repository whose `git ls-files -v` exceeds 64 KiB still reuses cleanly.
          const largeRepo = path.join(harness.temp, "large-index-repo");
          yield* fs.makeDirectory(largeRepo, { recursive: true });
          yield* initGitRepo(largeRepo);
          const bulkDir = path.join(
            largeRepo,
            "packages/very-long-directory-segment-for-index-size-check",
          );
          yield* fs.makeDirectory(bulkDir, { recursive: true });
          for (let i = 0; i < 1200; i++) {
            yield* fs.writeFileString(
              path.join(bulkDir, `module-entry-with-long-name-${String(i).padStart(4, "0")}.ts`),
              "export {};\n",
            );
          }
          yield* git.execute({ operation: "test", cwd: largeRepo, args: ["add", "packages"] });
          yield* git.execute({
            operation: "test",
            cwd: largeRepo,
            args: [
              "-c",
              "user.name=Test",
              "-c",
              "user.email=test@example.com",
              "commit",
              "-m",
              "large index",
            ],
          });
          const largeHead = (yield* git.execute({
            operation: "test",
            cwd: largeRepo,
            args: ["rev-parse", "HEAD"],
          })).stdout.trim();
          const largeWt = path.join(harness.worktreesDir, "large-index-repo", "cand-large");
          yield* fs.makeDirectory(path.dirname(largeWt), { recursive: true });
          yield* git.execute({
            operation: "test",
            cwd: largeRepo,
            args: ["worktree", "add", "-b", "t3/large-old", largeWt, largeHead],
          });
          const canonicalLargeWt = yield* fs.realPath(largeWt);
          const largeThreadId = ThreadId.make("thread-large-old");
          const largeProjectId = ProjectId.make("project-large");
          yield* insertThreadProjection({
            threadId: largeThreadId,
            projectId: largeProjectId,
            worktreePath: canonicalLargeWt,
            branch: "t3/large-old",
          });
          yield* reuse.recordOrigin({
            threadId: largeThreadId,
            origin: "bot-launch",
            projectId: largeProjectId,
          });
          // Flagging a file sorted past the 64 KiB output cap must still be caught post-truncation.
          const tailRelPath =
            "packages/very-long-directory-segment-for-index-size-check/module-entry-with-long-name-1199.ts";
          yield* git.execute({
            operation: "test",
            cwd: canonicalLargeWt,
            args: ["update-index", "--assume-unchanged", tailRelPath],
          });
          assert.isNull(
            yield* reuse.tryAcquire({
              targetThreadId: ThreadId.make("thread-large-flagged"),
              projectId: largeProjectId,
              repositoryCwd: largeRepo,
              targetBaseRef: "main",
              newBranch: "t3/large-flagged",
              targetPath: null,
              origin: "bot-launch",
            }),
          );
          yield* git.execute({
            operation: "test",
            cwd: canonicalLargeWt,
            args: ["update-index", "--no-assume-unchanged", tailRelPath],
          });
          const acquiredLarge = yield* reuse.tryAcquire({
            targetThreadId: ThreadId.make("thread-large-new"),
            projectId: largeProjectId,
            repositoryCwd: largeRepo,
            targetBaseRef: "main",
            newBranch: "t3/large-new",
            targetPath: null,
            origin: "bot-launch",
          });
          assert.isNotNull(acquiredLarge);
          yield* reuse.confirmTransfer(acquiredLarge!.transferId);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.scoped, Effect.provide(baseTestLayer)),
  );

  it.live(
    "matches historical bot:lane: children and is not starved by recent shared-checkout read-only patrols",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeReuseHarness({ botWorktreeReuse: true });
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const reuse = yield* WorktreeReuseService.WorktreeReuseService;

          const projectId = ProjectId.make("project-lane");
          const firstCommit = yield* initGitRepo(harness.repoDir);
          const wtPath = path.join(harness.worktreesDir, "repo", "lane-child");
          yield* fs.makeDirectory(path.dirname(wtPath), { recursive: true });
          yield* git.execute({
            operation: "test",
            cwd: harness.repoDir,
            args: ["worktree", "add", "-b", "t3/lane-old", wtPath, firstCommit],
          });
          const canonicalWt = yield* fs.realPath(wtPath);
          const oldLaneChildId = ThreadId.make("thread-lane-child-wt");
          // Insert older historical agent child of `bot:lane:` WITHOUT a worktree_reuse_origins row.
          yield* insertThreadProjection({
            threadId: oldLaneChildId,
            projectId,
            worktreePath: canonicalWt,
            branch: "t3/lane-old",
            createdBy: "agent",
            parentThreadId: `${BOT_LANE_THREAD_PREFIX}abc`,
            updatedAt: "2027-01-01T00:00:00.000Z",
          });

          // Insert 15 newer shared-checkout read-only patrols (`worktreePath: null`).
          for (let i = 0; i < 15; i++) {
            const sharedId = ThreadId.make(`thread-shared-patrol-${i}`);
            yield* insertThreadProjection({
              threadId: sharedId,
              projectId,
              worktreePath: null,
              branch: null,
              createdBy: "agent",
              parentThreadId: `${BOT_LANE_THREAD_PREFIX}abc`,
              updatedAt: `2027-01-02T00:${String(i).padStart(2, "0")}:00.000Z`,
            });
            yield* reuse.recordOrigin({ threadId: sharedId, origin: "bot-delegation", projectId });
          }

          const acquired = yield* reuse.tryAcquire({
            targetThreadId: ThreadId.make("thread-lane-target"),
            projectId,
            repositoryCwd: harness.repoDir,
            targetBaseRef: "main",
            newBranch: "t3/lane-new",
            targetPath: null,
            origin: "bot-delegation",
          });
          assert.isNotNull(acquired);
          assert.equal(acquired!.sourceThreadId, oldLaneChildId);
          yield* reuse.confirmTransfer(acquired!.transferId);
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
        yield* reuse.confirmTransfer(winners[0]!.transferId);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.scoped, Effect.provide(baseTestLayer)),
  );
});
