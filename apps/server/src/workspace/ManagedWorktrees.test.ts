import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  EventId,
  GitCommandError,
  OrchestrationV2AppThread,
  ThreadId,
  type ThreadWorkspaceRevision,
  type TerminalSummary,
  WorkspaceRevisionId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import { planWorkspaceBinding } from "../orchestration-v2/WorkspaceBinding.ts";
import {
  workspaceFixture,
  workspaceThreadFixture,
} from "../orchestration-v2/testkit/workspaceFixtures.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ManagedWorktrees from "./ManagedWorktrees.ts";
import * as WorkspaceRepositoryResolver from "./WorkspaceRepositoryResolver.ts";
import { withWorkspaceLease } from "./workspaceLease.ts";

const infrastructure = Layer.mergeAll(
  GitVcsDriver.layer,
  WorkspaceRepositoryResolver.layer.pipe(
    Layer.provide(GitVcsDriver.layer),
    Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
  ),
  ProjectStore.layer,
).pipe(
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "managed-worktrees-" })),
  Layer.provide(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const encodeThread = Schema.encodeEffect(Schema.fromJsonString(OrchestrationV2AppThread));
const decodeIdentity = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String, Schema.String])),
);
const fixture = Effect.fn("test.fixture")(function* (remounted = false, container = "") {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const resolver = yield* WorkspaceRepositoryResolver.WorkspaceRepositoryResolver;
  const temp = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "manual-worktrees-" }),
  );
  const managed = path.join(temp, "worktrees");
  const base = workspaceFixture();
  const resources: ThreadWorkspaceRevision["resources"][number][] = [];
  const bindings: ThreadWorkspaceRevision["bindings"][number][] = [];
  for (const resource of base.resources) {
    const source = path.join(temp, resource.name);
    const checkout = path.join(managed, container, resource.name);
    yield* fs.makeDirectory(source, { recursive: true });
    yield* git.execute({ operation: "test", cwd: source, args: ["init", "-b", "main"] });
    yield* fs.writeFileString(path.join(source, "file.txt"), resource.name);
    yield* fs.writeFileString(path.join(source, ".gitignore"), ".env\nnode_modules/\n");
    yield* git.execute({ operation: "test", cwd: source, args: ["add", "."] });
    yield* git.execute({
      operation: "test",
      cwd: source,
      args: [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "initial",
      ],
    });
    yield* git.execute({
      operation: "test",
      cwd: source,
      args: ["worktree", "add", "-b", `feature/${resource.name}`, checkout],
    });
    let identity = yield* resolver.inspect(checkout);
    if (remounted) {
      const [dev, ino, birthtime] = decodeIdentity(identity.commonDirIdentity);
      identity = {
        ...identity,
        commonDirIdentity: JSON.stringify([String(Number(dev) + 1), ino, birthtime]),
      };
    }
    resources.push({ ...resource, checkoutRoot: checkout, identity });
    bindings.push({
      ...base.bindings.find((binding) => binding.resourceId === resource.id)!,
      sourcePathAtBind: source,
      executionPath: checkout,
    });
  }
  const workspace = { ...base, resources, bindings };
  const thread = {
    ...workspaceThreadFixture(workspace),
    worktreePath: resources[0]!.checkoutRoot,
    branch: "feature/frontend",
  };
  const projection = yield* Ref.make(
    ProjectionStore.emptyProjection({
      type: "thread.created",
      id: EventId.make("created"),
      threadId: thread.id,
      occurredAt: thread.createdAt,
      payload: thread,
    }),
  );
  const persist = Effect.fn("test.persist")(function* (value: OrchestrationV2AppThread) {
    const payload = yield* encodeThread(value);
    yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json) VALUES (${value.id}, ${value.projectId}, ${value.title}, 'codex', 'full-access', 'default', 'now', 'now', ${payload}) ON CONFLICT(thread_id) DO UPDATE SET payload_json = excluded.payload_json`;
  });
  yield* persist(thread);
  yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES (${thread.projectId}, 'Example project', ${bindings[0]!.sourcePathAtBind}, '[]', '2026-10-28T00:00:00Z', '2026-10-28T00:00:00Z')`;
  const rejectBinding = yield* Ref.make(false);
  const sessionLive = yield* Ref.make(false);
  const sessionBusy = yield* Ref.make(false);
  const openTerminals = yield* Ref.make<ReadonlyArray<TerminalSummary>>([]);
  const layer = ManagedWorktrees.layer.pipe(
    Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            worktreesDirectory: managed,
          }),
        }),
        Layer.mock(TerminalManager.TerminalManager)({
          subscribeMetadata: (listener) =>
            Ref.get(openTerminals).pipe(
              Effect.flatMap((terminals) => listener({ type: "snapshot", terminals })),
              Effect.as(() => {}),
            ),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          isLive: () => Ref.get(sessionLive),
          releaseIfIdle: () =>
            Ref.get(sessionBusy).pipe(
              Effect.flatMap((busy) =>
                busy ? Effect.succeed(false) : Ref.set(sessionLive, false).pipe(Effect.as(true)),
              ),
            ),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadRecords: () => Ref.get(projection),
          getThreadShell: () => Effect.succeed(null),
        }),
        Layer.mock(Orchestrator.OrchestratorV2)({
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type !== "thread.workspace.bind")
                return yield* Effect.die("Unexpected command");
              if (yield* Ref.getAndSet(rejectBinding, false))
                return yield* new Orchestrator.OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "interrupted binding",
                });
              const current = yield* Ref.get(projection);
              const bound = Result.getOrThrow(
                planWorkspaceBinding({
                  command,
                  projection: current,
                  now: current.thread.updatedAt,
                }),
              );
              yield* Ref.set(projection, { ...current, thread: bound });
              yield* persist(bound).pipe(Effect.orDie);
              return { sequence: 1, storedEvents: [] };
            }),
        }),
        ServerConfig.layerTest(temp, path.join(temp, "state")),
      ),
    ),
  );
  return {
    temp,
    fs,
    path,
    sql,
    git,
    resolver,
    resources,
    workspace,
    thread,
    projection,
    persist,
    rejectBinding,
    sessionLive,
    sessionBusy,
    openTerminals,
    layer,
  };
});

it.live(
  "cleans selected residual directories after rechecking ownership and directory identity",
  () =>
    Effect.gen(function* () {
      const context = yield* fixture();
      const { fs, path, temp, resources, thread, persist, git } = context;
      const stale = resources[0]!.checkoutRoot;
      const linked = resources[1]!.checkoutRoot;
      yield* persist({ ...thread, deletedAt: thread.createdAt });
      yield* fs.remove(path.join(stale, ".git"));
      for (const root of [stale, linked]) {
        yield* fs.writeFileString(path.join(root, "file.txt"), "local changes");
        yield* fs.writeFileString(path.join(root, "notes.txt"), "untracked");
        yield* fs.writeFileString(path.join(root, ".env"), "ignored");
      }
      const independent = path.join(temp, "worktrees", "legacy", "independent");
      const scratch = path.join(temp, "state", "scratch", "legacy");
      const direct = path.join(temp, "worktrees", "direct-leftover");
      for (const root of [independent, scratch, direct]) {
        yield* fs.makeDirectory(root, { recursive: true });
        yield* fs.writeFileString(path.join(root, "notes.txt"), "local files");
      }
      yield* fs.makeDirectory(path.join(direct, "cache"));
      yield* git.execute({ operation: "test", cwd: independent, args: ["init"] });
      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const { directories: rows } = yield* service.listResiduals;
        const target = (root: string) => {
          const row = rows.find((row) => row.path === root);
          assert.isDefined(row);
          assert.isNull(row!.reason);
          return { id: row!.id, fingerprint: row!.fingerprint };
        };
        assert.strictEqual(rows.find((row) => row.path === independent)?.kind, "repository");
        const targets = [stale, linked, independent, scratch, direct].map(target);
        // A newly attached live thread must invalidate the earlier inspection.
        yield* persist({ ...thread, id: ThreadId.make("shared") });
        const blocked = yield* service.removeResiduals({ targets: targets.slice(0, 2) });
        assert.isTrue(blocked.every((result) => result.outcome !== "removed"));
        assert.isTrue(yield* fs.exists(stale));
        yield* persist({ ...thread, id: ThreadId.make("shared"), deletedAt: thread.createdAt });
        const { directories: refreshed } = yield* service.listResiduals;
        const result = yield* service.removeResiduals({
          targets: refreshed
            .filter((row) => [stale, linked, independent, scratch, direct].includes(row.path))
            .map(({ id, fingerprint }) => ({ id, fingerprint })),
        });
        assert.strictEqual(result.length, 5);
        assert.isTrue(result.every((entry) => entry.outcome === "removed"));
        for (const root of [stale, linked, independent, scratch, direct])
          assert.isFalse(yield* fs.exists(root));
        assert.isTrue(yield* fs.exists(context.workspace.bindings[0]!.sourcePathAtBind));
        const branch = yield* git.execute({
          operation: "test",
          cwd: context.workspace.bindings[1]!.sourcePathAtBind,
          args: [
            "show-ref",
            "--verify",
            `refs/heads/${context.workspace.bindings[1]!.launchBranch}`,
          ],
        });
        assert.isTrue(branch.stdout.length > 0);
        assert.isTrue(
          (yield* service.removeResiduals({ targets })).every(
            (entry) => entry.outcome === "skipped",
          ),
        );
      }).pipe(Effect.provide(context.layer));
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live.each([
  "locked",
  "missing-metadata-lock",
  "project",
  "preparation",
  "replaced",
  "symlink",
  "repository-dependency",
  "terminal-cwd",
  "terminal-worktree",
  "running-task",
  "provider-session",
  "history",
  "pinned-project-path",
] as const)("retains residual directories when inspection becomes unsafe: %s", (scenario) =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { fs, path, temp, resources, thread, persist, git, sql } = context;
    yield* persist({ ...thread, deletedAt: thread.createdAt });
    let root = resources[0]!.checkoutRoot;
    if (scenario === "repository-dependency") {
      root = path.join(temp, "worktrees", "legacy", "standalone");
      yield* fs.makeDirectory(path.dirname(root), { recursive: true });
      yield* git.execute({
        operation: "test",
        cwd: temp,
        args: ["clone", context.workspace.bindings[0]!.sourcePathAtBind, root],
      });
    }
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const target = (yield* service.listResiduals).directories.find((row) => row.path === root)!;
      assert.isNull(target.reason);
      if (scenario === "locked" || scenario === "missing-metadata-lock") {
        yield* git.execute({
          operation: "test",
          cwd: context.workspace.bindings[0]!.sourcePathAtBind,
          args: ["worktree", "lock", root],
        });
        if (scenario === "missing-metadata-lock") yield* fs.remove(path.join(root, ".git"));
      } else if (scenario === "project") {
        yield* sql`UPDATE projection_projects SET workspace_root = ${root}`;
      } else if (scenario === "preparation") {
        yield* sql`INSERT INTO workspace_preparations (thread_id, payload_json) VALUES ('preparing', ${JSON.stringify({ resources: [{ path: root }] })})`;
      } else if (scenario === "terminal-cwd" || scenario === "terminal-worktree") {
        yield* Ref.set(context.openTerminals, [
          {
            threadId: thread.id,
            terminalId: "occupied",
            status: "running",
            pid: 1,
            exitCode: null,
            exitSignal: null,
            hasRunningSubprocess: false,
            label: "Terminal",
            updatedAt: "2026-11-15T00:00:00Z",
            cwd: scenario === "terminal-cwd" ? root : temp,
            worktreePath: scenario === "terminal-worktree" ? root : null,
          },
        ]);
      } else if (scenario === "running-task") {
        yield* Ref.update(context.projection, (current) => ({
          ...current,
          runs: [{ status: "running" } as (typeof current.runs)[number]],
        }));
      } else if (scenario === "provider-session") {
        const payload = JSON.stringify({
          id: "session-1",
          driver: "codex",
          providerInstanceId: "codex",
          status: "ready",
          cwd: root,
          model: null,
          createdAt: "2026-10-28T00:00:00Z",
          updatedAt: "2026-10-28T00:00:00Z",
          lastError: null,
        });
        yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions (provider_session_id, provider, status, updated_at, payload_json) VALUES ('session-1', 'codex', 'ready', 'now', ${payload})`;
        yield* Ref.set(context.sessionLive, true);
      } else if (scenario === "history" || scenario === "pinned-project-path") {
        yield* persist({
          ...thread,
          id: ThreadId.make("history-thread"),
          workspace: undefined,
          worktreePath: null,
          ...(scenario === "pinned-project-path" ? { projectWorkspaceRoot: root } : {}),
        });
        if (scenario === "history") {
          const payload = JSON.stringify({ cwd: root });
          yield* sql`INSERT INTO orchestration_v2_projection_checkpoint_scopes (scope_id, thread_id, node_id, kind, ordinal_within_parent, advances_app_run_count, created_at, payload_json) VALUES ('history', 'history-thread', 'node', 'root', 0, 0, 'now', ${payload})`;
        }
      } else if (scenario === "repository-dependency") {
        yield* git.execute({
          operation: "test",
          cwd: root,
          args: ["worktree", "add", "--detach", path.join(temp, "dependent")],
        });
      } else {
        yield* fs.rename(root, `${root}-previous`);
        if (scenario === "symlink") yield* fs.symlink(`${root}-previous`, root);
        else {
          yield* fs.makeDirectory(root);
          yield* fs.writeFileString(path.join(root, "file.txt"), "replacement files");
        }
      }
      const [result] = yield* service.removeResiduals({ targets: [target] });
      assert.strictEqual(result!.outcome, scenario === "symlink" ? "skipped" : "failed");
      assert.isTrue(yield* fs.exists(root));
      assert.isTrue(result!.detail.length > 0);
      if (scenario === "locked") {
        yield* git.execute({
          operation: "test",
          cwd: context.workspace.bindings[0]!.sourcePathAtBind,
          args: ["worktree", "unlock", root],
        });
        const refreshed = (yield* service.listResiduals).directories.find(
          (row) => row.path === root,
        )!;
        assert.strictEqual(
          (yield* service.removeResiduals({ targets: [refreshed] }))[0]!.outcome,
          "removed",
        );
      }
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("lists nested repositories separately and protects their dependent worktrees", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { fs, path, temp, git, workspace } = context;
    const container = path.join(temp, "state", "scratch", "container");
    const repository = path.join(container, "repo");
    const dependent = path.join(temp, "dependent");
    yield* fs.makeDirectory(container, { recursive: true });
    yield* fs.writeFileString(path.join(container, "notes.txt"), "keep until selected");
    yield* git.execute({
      operation: "test",
      cwd: temp,
      args: ["clone", workspace.bindings[0]!.sourcePathAtBind, repository],
    });
    yield* git.execute({
      operation: "test",
      cwd: repository,
      args: ["worktree", "add", "--detach", dependent],
    });
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const { directories } = yield* service.listResiduals;
      const parent = directories.find((row) => row.path === container)!;
      const child = directories.find((row) => row.path === repository)!;
      assert.isNotNull(parent.reason);
      assert.isDefined(child);
      assert.strictEqual(child.kind, "repository");
      assert.include(child.reason!, "depend");
      assert.isTrue(
        (yield* service.removeResiduals({ targets: [parent, child] })).every(
          (row) => row.outcome === "failed",
        ),
      );
      assert.isTrue(yield* fs.exists(path.join(repository, ".git")));
      yield* git.execute({
        operation: "test",
        cwd: repository,
        args: ["worktree", "remove", dependent],
      });
      const refreshed = (yield* service.listResiduals).directories.find(
        (row) => row.path === repository,
      )!;
      assert.isNull(refreshed.reason);
      assert.strictEqual(
        (yield* service.removeResiduals({ targets: [refreshed] }))[0]!.outcome,
        "removed",
      );
      assert.isTrue(yield* fs.exists(path.join(container, "notes.txt")));
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("isolates broken source registrations from unrelated scratch cleanup", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { fs, path, temp, workspace, resources, persist, thread } = context;
    yield* persist({ ...thread, deletedAt: thread.createdAt });
    const scratch = path.join(temp, "state", "scratch", "unrelated");
    yield* fs.makeDirectory(scratch, { recursive: true });
    const source = workspace.bindings[0]!.sourcePathAtBind;
    yield* fs.rename(path.join(source, ".git"), path.join(source, ".git-saved"));
    yield* fs.writeFileString(path.join(source, ".git"), `gitdir: ${path.join(temp, "missing")}\n`);
    yield* fs.remove(path.join(resources[0]!.checkoutRoot, ".git"));
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const rows = (yield* service.listResiduals).directories;
      assert.isNotNull(rows.find((row) => row.path === resources[0]!.checkoutRoot)!.reason);
      const target = rows.find((row) => row.path === scratch)!;
      assert.isNull(target.reason);
      assert.strictEqual(
        (yield* service.removeResiduals({ targets: [target] }))[0]!.outcome,
        "removed",
      );
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("does not hold the directory lease while waiting for checkout cleanup", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const root = context.resources[0]!.checkoutRoot;
    yield* context.persist({ ...context.thread, deletedAt: context.thread.createdAt });
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const target = (yield* service.listResiduals).directories.find((row) => row.path === root)!;
      yield* withWorkspaceLease(
        `checkout:${root}`,
        Effect.gen(function* () {
          const cleanup = yield* Effect.forkChild(service.removeResiduals({ targets: [target] }), {
            startImmediately: true,
          });
          const available = yield* Effect.forkChild(
            withWorkspaceLease(root, Effect.succeed("available")),
            { startImmediately: true },
          );
          assert.strictEqual(available.pollUnsafe()?._tag, "Success");
          yield* Fiber.interrupt(cleanup);
        }),
      );
    }).pipe(
      Effect.provide(context.layer),
      Effect.provideService(
        FileSystem.FileSystem,
        FileSystem.make({
          ...context.fs,
          realPath: (target) =>
            target === root ? Effect.succeed(root) : context.fs.realPath(target),
        }),
      ),
    );
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("releases idle providers only for eligible automatic cleanup and retains busy groups", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { sql, resources, sessionLive, sessionBusy, fs } = context;
    const payload = JSON.stringify({
      id: "session-1",
      driver: "codex",
      providerInstanceId: "codex",
      status: "ready",
      cwd: resources[0]!.checkoutRoot,
      model: null,
      capabilities: CodexProviderCapabilitiesV2,
      createdAt: "2026-10-28T00:00:00Z",
      updatedAt: "2026-10-28T00:00:00Z",
      lastError: null,
    });
    yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions (provider_session_id, provider, status, updated_at, payload_json) VALUES ('session-1', 'codex', 'ready', 'now', ${payload})`;
    yield* Ref.set(sessionLive, true);
    yield* Ref.set(sessionBusy, true);
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const [group] = yield* service.list({});
      assert.equal(group!.status, "blocked");
      assert.equal(
        (yield* service.remove({ targets: [group!], deleteIgnoredFiles: false }))[0]!.outcome,
        "failed",
      );
      assert.isTrue(yield* Ref.get(sessionLive));
      const options = {
        beforeRemove: Effect.void,
        releaseIdleSessions: true,
        keepWhen: "uncommitted-changes" as const,
      };
      assert.equal(
        (yield* service.remove({ targets: [group!], deleteIgnoredFiles: false }, options))[0]!
          .outcome,
        "failed",
      );
      assert.isTrue(yield* Ref.get(sessionLive));
      yield* Ref.set(sessionBusy, false);
      const [removed] = yield* service.remove(
        { targets: [group!], deleteIgnoredFiles: false },
        options,
      );
      assert.equal(removed!.outcome, "removed", removed!.detail);
      assert.isFalse(yield* Ref.get(sessionLive));
      for (const resource of resources) assert.isFalse(yield* fs.exists(resource.checkoutRoot));
      assert.isTrue((yield* service.list({}))[0]!.actions!.restore);
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("reports inspection failures instead of masking them with occupied task reasons", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { thread, workspace, persist, projection } = context;
    yield* persist({
      ...thread,
      workspace: {
        ...workspace,
        resources: workspace.resources.map((resource) => ({
          ...resource,
          identity: { ...resource.identity, gitDirIdentity: "replaced" },
        })),
      },
    });
    yield* Ref.update(projection, (current) => ({
      ...current,
      runs: [{ status: "waiting" } as (typeof current.runs)[number]],
    }));
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const [group] = yield* service.list({});
      assert.equal(group!.status, "failed");
      assert.equal(
        group!.reason,
        "Could not inspect this checkout. Check the server logs and retry.",
      );
      assert.isFalse(group!.actions!.remove);
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("stops the background index refresh before removing each managed checkout", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { fs, git, resources } = context;
    const stopped: Array<string> = [];
    const layer = context.layer.pipe(
      Layer.provide(
        Layer.succeed(
          GitVcsDriver.GitVcsDriver,
          GitVcsDriver.GitVcsDriver.of({
            ...git,
            stopWorktreeIndexRefresh: (checkout) =>
              Effect.gen(function* () {
                assert.isTrue(yield* fs.exists(checkout).pipe(Effect.orDie));
                stopped.push(checkout);
                yield* git.stopWorktreeIndexRefresh(checkout);
              }),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const [group] = yield* service.list({});
      const canonical = yield* Effect.forEach(resources, (entry) =>
        fs.realPath(entry.checkoutRoot),
      );
      const [removed] = yield* service.remove({ targets: [group!], deleteIgnoredFiles: true });
      assert.equal(removed!.outcome, "removed", removed!.detail);
      assert.deepEqual(stopped.toSorted(), canonical.toSorted());
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live.each([
  { keepWhen: "tracked-changes", files: "untracked", removed: true },
  { keepWhen: "uncommitted-changes", files: "untracked", removed: false },
  { keepWhen: "any-local-files", files: "dependencies", removed: true },
  { keepWhen: "any-local-files", files: "ignored", removed: false },
  { keepWhen: "uncommitted-changes", files: "ignored", removed: true },
  { keepWhen: "tracked-changes", files: "tracked", removed: false },
  { keepWhen: "tracked-changes", files: "tracked-during-clean", removed: false },
] as const)(
  "honors automatic local-file retention: $keepWhen / $files",
  ({ keepWhen, files, removed }) =>
    Effect.gen(function* () {
      const context = yield* fixture();
      const { fs, path, resources, git } = context;
      const firstCheckout = resources.map((resource) => resource.checkoutRoot).sort()[0]!;
      const layer =
        files === "tracked-during-clean"
          ? context.layer.pipe(
              Layer.provide(
                Layer.succeed(
                  GitVcsDriver.GitVcsDriver,
                  GitVcsDriver.GitVcsDriver.of({
                    ...git,
                    execute: (input) =>
                      Effect.gen(function* () {
                        if (
                          input.operation === "ManagedWorktrees.cleanUntracked" &&
                          input.cwd === firstCheckout
                        )
                          yield* fs
                            .writeFileString(
                              path.join(firstCheckout, "file.txt"),
                              "new tracked edit",
                            )
                            .pipe(Effect.orDie);
                        return yield* git.execute(input);
                      }),
                  }),
                ),
              ),
            )
          : context.layer;
      const checkout = resources[1]!.checkoutRoot;
      const target = path.join(
        checkout,
        files === "dependencies"
          ? "node_modules/package/index.js"
          : files === "ignored"
            ? ".env"
            : files === "tracked"
              ? "file.txt"
              : "notes.txt",
      );
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFileString(target, "preserve according to policy");
      if (files === "dependencies")
        yield* Effect.forEach(
          Array.from({ length: 5_000 }, (_, index) =>
            path.join(path.dirname(target), `${index}-${"dependency".repeat(23)}.js`),
          ),
          (file) => fs.writeFileString(file, ""),
          { concurrency: 32, discard: true },
        );
      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const [group] = yield* service.list({});
        if (files === "dependencies") {
          assert.equal(group!.status, "ready", group!.reason ?? undefined);
          assert.isTrue(group!.resources.some((resource) => resource.ignoredFiles));
          assert.isTrue(group!.resources.every((resource) => resource.branchSource === "git"));
        }
        if (files === "untracked") {
          assert.equal(
            (yield* service.remove({ targets: [group!], deleteIgnoredFiles: true }))[0]!.outcome,
            "failed",
          );
          assert.isTrue(yield* fs.exists(target));
        }
        const [result] = yield* service.remove(
          { targets: [group!], deleteIgnoredFiles: keepWhen !== "any-local-files" },
          {
            beforeRemove: Effect.void,
            releaseIdleSessions: true,
            keepWhen,
          },
        );
        assert.equal(result!.outcome, removed ? "removed" : "failed", result!.detail);
        for (const resource of resources)
          assert.equal(yield* fs.exists(resource.checkoutRoot), !removed);
        if (!removed && files !== "tracked-during-clean")
          assert.equal(yield* fs.readFileString(target), "preserve according to policy");
        if (files === "tracked-during-clean")
          assert.equal(
            yield* fs.readFileString(path.join(firstCheckout, "file.txt")),
            "new tracked edit",
          );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live(
  "cleans empty gitlinks on older Git but retains files hidden inside uninitialized submodules",
  () =>
    Effect.gen(function* () {
      const context = yield* fixture();
      const { fs, path, git, resources } = context;
      const checkout = resources[0]!.checkoutRoot;
      const head = yield* git.resolveCommit({ cwd: checkout, revision: "HEAD" });
      const replacementCharacter = "empty \uFFFD module";
      const gitlinks = ["empty\nmodule", "empty module", replacementCharacter];
      for (const name of gitlinks)
        yield* git.execute({
          operation: "test",
          cwd: checkout,
          args: ["update-index", "--add", "--cacheinfo", `160000,${head.commitSha},${name}`],
        });
      yield* git.execute({
        operation: "test",
        cwd: checkout,
        args: [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "--quiet",
          "-m",
          "gitlinks",
        ],
      });
      for (const name of gitlinks) yield* fs.makeDirectory(path.join(checkout, name));
      const empty = path.join(checkout, replacementCharacter);
      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const [initial] = yield* service.list({});
        assert.equal(initial!.status, "ready", initial!.reason ?? undefined);
        const local = path.join(empty, "local.txt");
        yield* fs.writeFileString(local, "keep");
        const [blocked] = yield* service.list({});
        assert.isFalse(blocked!.actions!.remove);
        yield* fs.remove(local);
        const rechecks = yield* Ref.make(0);
        const [raced] = yield* service.remove(
          { targets: [initial!], deleteIgnoredFiles: true },
          {
            beforeRemove: Ref.updateAndGet(rechecks, (count) => count + 1).pipe(
              Effect.flatMap((count) =>
                count === 2 ? fs.writeFileString(local, "keep").pipe(Effect.orDie) : Effect.void,
              ),
            ),
            releaseIdleSessions: true,
            keepWhen: "uncommitted-changes",
          },
        );
        assert.equal(raced!.outcome, "failed");
        assert.equal(yield* fs.readFileString(local), "keep");
        yield* fs.remove(local);
        const [refreshed] = yield* service.list({});
        const [removed] = yield* service.remove(
          { targets: [refreshed!], deleteIgnoredFiles: true },
          { beforeRemove: Effect.void, releaseIdleSessions: true, keepWhen: "uncommitted-changes" },
        );
        assert.equal(removed!.outcome, "removed", removed!.detail);
        assert.isFalse(yield* fs.exists(checkout));
      }).pipe(
        Effect.provide(
          context.layer.pipe(
            Layer.provide(
              Layer.succeed(GitVcsDriver.GitVcsDriver, {
                ...git,
                execute: (input) =>
                  input.args.includes("ls-files") &&
                  input.args.some((arg) => arg.startsWith("--format"))
                    ? Effect.fail(
                        new GitCommandError({
                          operation: input.operation,
                          command: "git",
                          cwd: input.cwd,
                          exitCode: 129,
                          detail: "unknown option `format'",
                        }),
                      )
                    : git.execute(input),
              }),
            ),
          ),
        ),
      );
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("inspects large indexes and retains submodules beyond the output buffer", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { fs, path, git, resources, workspace } = context;
    const checkout = resources[0]!.checkoutRoot;
    yield* Effect.forEach(
      Array.from({ length: 10_000 }, (_, index) =>
        path.join(checkout, `${index}-${"tracked-file".repeat(6)}.txt`),
      ),
      (file) => fs.writeFileString(file, ""),
      { concurrency: 32, discard: true },
    );
    const command = (args: ReadonlyArray<string>) =>
      git.execute({ operation: "test", cwd: checkout, args });
    const commit = command([
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--quiet",
      "-m",
      "fixture",
    ]);
    yield* command(["add", "."]);
    yield* commit;
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const [group] = yield* service.list({});
      assert.equal(group!.status, "ready", group!.reason ?? undefined);
      yield* command([
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        workspace.bindings[1]!.sourcePathAtBind,
        "z-submodule",
      ]);
      yield* commit;
      const [blocked] = yield* service.list({});
      assert.equal(blocked!.status, "blocked");
      assert.equal(blocked!.reason, "Worktrees containing submodules must be cleaned manually.");
      assert.equal(
        (yield* service.remove({ targets: [blocked!], deleteIgnoredFiles: true }))[0]!.outcome,
        "failed",
      );
      assert.isTrue(yield* fs.exists(path.join(checkout, "z-submodule", "file.txt")));
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live(
  "preflights the whole group, rejects stale selections, retains branches and rebuilds every repository after an interrupted binding",
  () =>
    Effect.gen(function* () {
      const context = yield* fixture(true);
      const { fs, path, git, resources, thread, projection, rejectBinding, resolver, sql } =
        context;
      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const [initial] = yield* service.list({});
        assert.equal(initial?.status, "ready");
        assert.lengthOf(initial!.resources, 2);
        yield* fs.writeFileString(path.join(resources[1]!.checkoutRoot, "untracked.txt"), "keep");
        const [blocked] = yield* service.list({});
        assert.equal(blocked!.status, "blocked");
        assert.equal(
          (yield* service.remove({ targets: [initial!], deleteIgnoredFiles: false }))[0]!.outcome,
          "failed",
        );
        for (const resource of resources) assert.isTrue(yield* fs.exists(resource.checkoutRoot));
        yield* fs.remove(path.join(resources[1]!.checkoutRoot, "untracked.txt"));
        yield* git.execute({
          operation: "test",
          cwd: resources[1]!.checkoutRoot,
          args: ["worktree", "lock", resources[1]!.checkoutRoot],
        });
        assert.equal((yield* service.list({}))[0]!.status, "blocked");
        yield* git.execute({
          operation: "test",
          cwd: resources[1]!.checkoutRoot,
          args: ["worktree", "unlock", resources[1]!.checkoutRoot],
        });
        yield* fs.writeFileString(
          path.join(resources[0]!.checkoutRoot, ".env"),
          "LOCAL_VALUE=fixture",
        );
        const [withIgnored] = yield* service.list({});
        assert.isTrue(withIgnored!.resources.some((resource) => resource.ignoredFiles));
        assert.equal(
          (yield* service.remove({ targets: [withIgnored!], deleteIgnoredFiles: false }))[0]!
            .outcome,
          "failed",
        );
        const result = yield* service.remove({ targets: [withIgnored!], deleteIgnoredFiles: true });
        assert.equal(result[0]!.outcome, "removed", result[0]!.detail);
        assert.equal((yield* service.list({}))[0]!.status, "removed");
        for (const resource of resources) {
          assert.isFalse(yield* fs.exists(resource.checkoutRoot));
          yield* git.execute({
            operation: "test",
            cwd: resource.identity.commonDir,
            args: [
              "--git-dir",
              resource.identity.commonDir,
              "rev-parse",
              `refs/heads/feature/${resource.name}`,
            ],
          });
        }
        yield* Ref.set(rejectBinding, true);
        yield* service.restore({ threadId: thread.id }).pipe(Effect.flip);
        assert.lengthOf(yield* sql`SELECT * FROM managed_worktree_snapshots`, 1);
        yield* fs.writeFileString(path.join(resources[0]!.checkoutRoot, "recovery.txt"), "keep");
        const [pending] = yield* service.list({});
        assert.equal(pending!.status, "blocked");
        assert.isTrue(pending!.recoveryPending);
        yield* service.restore({ threadId: thread.id });
        assert.equal(
          yield* fs.readFileString(path.join(resources[0]!.checkoutRoot, "recovery.txt")),
          "keep",
        );
        yield* fs.remove(path.join(resources[0]!.checkoutRoot, "recovery.txt"));
        const restored = (yield* Ref.get(projection)).thread.workspace!;
        assert.notEqual(restored.id, context.workspace.id);
        for (const resource of restored.resources) {
          yield* resolver.verify(resource.identity);
          assert.equal(
            resource.identity.commonDirIdentity,
            resources.find((entry) => entry.id === resource.id)!.identity.commonDirIdentity,
          );
          assert.equal(
            yield* fs.readFileString(path.join(resource.checkoutRoot, "file.txt")),
            resource.name,
          );
          assert.equal(resource.generation, 2);
        }
        assert.lengthOf(yield* sql`SELECT * FROM managed_worktree_snapshots`, 0);
        assert.equal((yield* service.list({}))[0]!.status, "ready");
      }).pipe(Effect.provide(context.layer));
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("deduplicates shared checkouts, protects nested project roots and filters by project", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { thread, persist, sql, resources, fs, path, git } = context;
    yield* persist({
      ...thread,
      id: ThreadId.make("shared"),
      workspace: undefined,
      title: "Shared",
      worktreePath: resources[0]!.checkoutRoot,
    });
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const scratch = path.join(context.temp, "scratch");
      yield* fs.makeDirectory(scratch);
      yield* persist({
        ...thread,
        id: ThreadId.make("scratch"),
        workspace: undefined,
        branch: null,
        worktreePath: scratch,
      });
      const groups = yield* service.list({});
      assert.lengthOf(groups, 1);
      assert.lengthOf(groups[0]!.threads, 2);
      assert.lengthOf(groups[0]!.resources, 2);
      assert.lengthOf(yield* service.list({ projectIds: [] }), 0);
      const nested = path.join(resources[1]!.checkoutRoot, "nested");
      yield* fs.makeDirectory(nested);
      yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES ('nested', 'Nested', ${nested}, '[]', '2026-10-28T00:00:00Z', '2026-10-28T00:00:00Z')`;
      const [blocked] = yield* service.list({});
      assert.equal(blocked!.status, "blocked");
      assert.include(blocked!.reason!, "project checkout");
      for (const resource of resources) assert.isTrue(yield* fs.exists(resource.checkoutRoot));
      yield* sql`DELETE FROM projection_projects WHERE project_id = 'nested'`;
      const nestedCheckout = path.join(resources[0]!.checkoutRoot, "node_modules", "nested");
      yield* git.execute({
        operation: "test",
        cwd: resources[1]!.checkoutRoot,
        args: ["worktree", "add", "--detach", nestedCheckout, "HEAD"],
      });
      yield* persist({
        ...thread,
        id: ThreadId.make("nested-thread"),
        workspace: undefined,
        worktreePath: nestedCheckout,
      });
      const nestedGroups = yield* service.list({});
      assert.lengthOf(nestedGroups, 1);
      assert.equal(nestedGroups[0]!.status, "blocked");
      assert.include(nestedGroups[0]!.reason!, "Nested worktrees");
      assert.equal(
        (yield* service.remove({ targets: [nestedGroups[0]!], deleteIgnoredFiles: true }))[0]!
          .outcome,
        "failed",
      );
      assert.isTrue(yield* fs.exists(nestedCheckout));
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("screens workspace groups before inspecting them", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { fs, path, git, resolver, resources, thread, persist, workspace } = context;
    const extraCheckouts: string[] = [];
    for (let index = 0; index < 3; index++) {
      const extraResources: Array<ThreadWorkspaceRevision["resources"][number]> = [];
      const extraBindings: Array<ThreadWorkspaceRevision["bindings"][number]> = [];
      for (const resource of workspace.resources) {
        const source = workspace.bindings.find(
          (binding) => binding.resourceId === resource.id,
        )!.sourcePathAtBind;
        const branch = `feature/extra-${index}/${resource.name}`;
        const checkout = path.join(context.temp, "worktrees", `extra-${index}`, resource.name);
        yield* fs.makeDirectory(path.dirname(checkout), { recursive: true });
        yield* git.execute({
          operation: "test",
          cwd: source,
          args: ["worktree", "add", "-b", branch, checkout],
        });
        extraResources.push({
          ...resource,
          checkoutRoot: checkout,
          identity: yield* resolver.inspect(checkout),
        });
        extraBindings.push({
          ...workspace.bindings.find((binding) => binding.resourceId === resource.id)!,
          executionPath: checkout,
          launchBranch: branch,
        });
        extraCheckouts.push(checkout);
      }
      yield* persist({
        ...thread,
        id: ThreadId.make(`extra:${index}`),
        title: `Extra ${index}`,
        branch: extraBindings[0]!.launchBranch!,
        worktreePath: extraResources[0]!.checkoutRoot,
        workspace: workspaceFixture({
          id: WorkspaceRevisionId.make(`workspace:extra:${index}`),
          resources: extraResources,
          bindings: extraBindings,
        }),
      });
    }

    const calls: Array<{ operation: string; cwd: string }> = [];
    const countingLayer = context.layer.pipe(
      Layer.provide(
        Layer.succeed(GitVcsDriver.GitVcsDriver, {
          ...git,
          execute: (input: Parameters<typeof git.execute>[0]) =>
            Effect.sync(() => {
              calls.push({ operation: input.operation, cwd: input.cwd });
            }).pipe(Effect.andThen(git.execute(input))),
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const eligibleCheckouts = resources.map((resource) => resource.checkoutRoot);
      const excluded = new Set(extraCheckouts);
      const inspected = (list: typeof calls) =>
        new Set(
          list
            .filter((call) => call.operation === "ManagedWorktrees.inspect")
            .map((call) => call.cwd),
        );

      calls.length = 0;
      assert.lengthOf(yield* service.list({}, { select: () => false }), 0);
      assert.deepEqual(calls, []);

      calls.length = 0;
      const selected = yield* service.list(
        {},
        { select: (group) => group.threads.some((member) => member.id === thread.id) },
      );
      assert.lengthOf(selected, 1);
      assert.equal(selected[0]!.status, "ready", selected[0]!.reason ?? undefined);
      assert.deepEqual([...inspected(calls)].sort(), eligibleCheckouts.toSorted());
      assert.isFalse(calls.some((call) => excluded.has(call.cwd)));

      calls.length = 0;
      assert.lengthOf(yield* service.list({}), 4);
      assert.deepEqual(
        [...inspected(calls)].sort(),
        [...eligibleCheckouts, ...extraCheckouts].toSorted(),
      );

      const [removed] = yield* service.remove(
        { targets: [selected[0]!], deleteIgnoredFiles: true },
        {
          beforeRemove: Effect.void,
          releaseIdleSessions: true,
          keepWhen: "uncommitted-changes",
        },
      );
      assert.equal(removed!.outcome, "removed", removed!.detail);
      for (const checkout of extraCheckouts) assert.isTrue(yield* fs.exists(checkout));
      for (const checkout of eligibleCheckouts) assert.isFalse(yield* fs.exists(checkout));
    }).pipe(Effect.provide(countingLayer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("screens shared groups by their live members only", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { thread, persist } = context;
    // A deleted thread kept for history shares this checkout but must not decide the screen.
    yield* persist({
      ...thread,
      id: ThreadId.make("deleted-history"),
      deletedAt: thread.createdAt,
    });
    const workspace = context.workspace;
    yield* persist({
      ...thread,
      workspace: {
        ...workspace,
        resources: workspace.resources.slice(0, 1),
        bindings: workspace.bindings.slice(0, 1),
      },
    });
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const screened: Array<ReadonlyArray<ThreadId>> = [];
      const reports = yield* service.list(
        {},
        {
          select: (group) => {
            screened.push(group.threads.map((member) => member.id));
            assert.deepEqual(
              group.paths,
              context.resources.map((resource) => resource.checkoutRoot).sort(),
            );
            return group.threads.every((member) => member.id === thread.id);
          },
        },
      );
      assert.deepEqual(screened, [[thread.id]]);
      assert.lengthOf(reports, 1);
      assert.equal(reports[0]!.status, "ready", reports[0]!.reason ?? undefined);
      assert.deepEqual(
        reports[0]!.threads.map((member) => member.id),
        [thread.id],
      );
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("classifies missing and leftover worktrees without losing historical branches", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { resources, git, fs, path, workspace } = context;
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      for (const resource of resources) {
        yield* git.execute({
          operation: "test",
          cwd: resource.identity.commonDir,
          args: [
            "--git-dir",
            resource.identity.commonDir,
            "worktree",
            "remove",
            resource.checkoutRoot,
          ],
        });
        const [group] = yield* service.list({});
        assert.equal(group!.status, resource === resources[0] ? "blocked" : "removed");
        assert.propertyVal(
          group!.resources.find((entry) => entry.path === resource.checkoutRoot)!,
          "inspection",
          "missing",
        );
        assert.equal(
          group!.resources.find((entry) => entry.path === resource.checkoutRoot)!.branch,
          workspace.bindings.find((binding) => binding.resourceId === resource.id)!.launchBranch,
        );
      }
      const [missing] = yield* service.list({});
      assert.isFalse(missing!.recoveryPending);
      assert.deepEqual(missing!.actions, { remove: false, restore: false });
      const leftover = resources[0]!.checkoutRoot;
      yield* fs.makeDirectory(leftover);
      yield* fs.writeFileString(path.join(leftover, "notes.txt"), "keep");
      const [retained] = yield* service.list({});
      assert.equal(retained!.status, "blocked");
      assert.propertyVal(
        retained!.resources.find((entry) => entry.path === leftover)!,
        "inspection",
        "non-git",
      );
      assert.equal(
        (yield* service.remove({ targets: [retained!], deleteIgnoredFiles: true }))[0]!.outcome,
        "failed",
      );
      assert.equal(yield* fs.readFileString(path.join(leftover, "notes.txt")), "keep");
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live.each([
  { truncated: false, parentUse: "none" },
  { truncated: true, parentUse: "project" },
  { truncated: false, parentUse: "unknown" },
])(
  "verifies retained refs and prunes only an unused container (truncated=$truncated, parentUse=$parentUse)",
  ({ truncated, parentUse }) =>
    Effect.gen(function* () {
      const context = yield* fixture(false, "workspace-00000000-0000-4000-8000-000000000001");
      const parent = context.path.dirname(context.resources[0]!.checkoutRoot);
      if (parentUse === "project") {
        yield* context.sql`UPDATE projection_projects SET workspace_root = ${parent}`;
      } else if (parentUse === "unknown") {
        const broken = context.path.join(context.temp, "unreadable-repo");
        yield* context.fs.makeDirectory(context.path.join(broken, ".git"), { recursive: true });
        yield* context.sql`UPDATE projection_projects SET workspace_root = ${broken}`;
      }
      const { resources, git } = context;
      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const [initial] = yield* service.list({});
        const [removed] = yield* service.remove({
          targets: [initial!],
          deleteIgnoredFiles: true,
        });
        assert.equal(removed!.outcome, "removed", removed!.detail);
        assert.equal(yield* context.fs.exists(parent), parentUse !== "none");
        const [restorable] = yield* service.list({});
        assert.equal(restorable!.status, "removed");
        assert.isTrue(restorable!.actions!.restore);

        yield* git.execute({
          operation: "test",
          cwd: resources[0]!.identity.commonDir,
          args: [
            "--git-dir",
            resources[0]!.identity.commonDir,
            "branch",
            "-D",
            `feature/${resources[0]!.name}`,
          ],
        });

        const [unrecoverable] = yield* service.list({});
        assert.equal(unrecoverable!.status, "removed");
        assert.isFalse(unrecoverable!.actions!.restore);
        assert.include(unrecoverable!.reason!, "cannot be rebuilt");
      }).pipe(
        Effect.provide(context.layer),
        Effect.provideService(GitVcsDriver.GitVcsDriver, {
          ...git,
          execute: (input) =>
            git
              .execute(input)
              .pipe(
                Effect.map((result) =>
                  truncated && input.operation === "ManagedWorktrees.inspectRecoveryRefs"
                    ? { ...result, stdout: "", stdoutTruncated: true }
                    : result,
                ),
              ),
        }),
      );
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live(
  "deduplicates repository verification and combines HEAD branch and commit resolution during list",
  () =>
    Effect.gen(function* () {
      const context = yield* fixture();
      const { git, resolver } = context;
      let verifyRepoCalls = 0;
      let resolveHeadCalls = 0;
      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const [initial] = yield* service.list({});
        assert.equal(initial?.status, "ready");
        const removed = yield* service.remove({ targets: [initial!], deleteIgnoredFiles: true });
        assert.equal(removed[0]!.outcome, "removed");
        verifyRepoCalls = 0;
        resolveHeadCalls = 0;
        const listed = yield* service.list({});
        assert.equal(listed[0]!.status, "removed");
        // Both resources in the fixture come from distinct repositories, so verifyRepository runs
        // once per distinct repository (2 total) and never re-runs resolveCommit for HEAD.
        assert.equal(verifyRepoCalls, listed[0]!.resources.length);
        assert.equal(resolveHeadCalls, 0);
      }).pipe(
        Effect.provide(context.layer),
        Effect.provideService(WorkspaceRepositoryResolver.WorkspaceRepositoryResolver, {
          ...resolver,
          verifyRepository: (identity) =>
            Effect.sync(() => {
              verifyRepoCalls += 1;
            }).pipe(Effect.andThen(resolver.verifyRepository(identity))),
        }),
        Effect.provideService(GitVcsDriver.GitVcsDriver, {
          ...git,
          resolveCommit: (input) =>
            Effect.sync(() => {
              if (input.revision === "HEAD") resolveHeadCalls += 1;
            }).pipe(Effect.andThen(git.resolveCommit(input))),
        }),
      );
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);
