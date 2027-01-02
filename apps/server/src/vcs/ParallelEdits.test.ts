import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthSessionId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as ParallelEdits from "./ParallelEdits.ts";
import * as VcsProcess from "./VcsProcess.ts";

interface RecordedGitCall {
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
}

const session: AuthenticatedSession = {
  sessionId: AuthSessionId.make("session-1"),
  subject: "local-user",
  method: "browser-session-cookie",
  scopes: ["orchestration:read"],
};

const makeHarness = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const recorded: RecordedGitCall[] = [];

  const spySpawnerLayer = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      if (ChildProcess.isStandardCommand(command)) {
        recorded.push({
          cwd: command.options.cwd ?? "",
          args: command.args.map((arg) => (typeof arg === "string" ? arg : Redacted.value(arg))),
        });
      }
      return realSpawner.spawn(command);
    }),
  );

  const settingsLayer = ServerSettingsService.layerTest({
    parallelEditWarnings: true,
  });

  const parallelEditsLayer = ParallelEdits.layer.pipe(
    Layer.provide(spySpawnerLayer),
    Layer.provide(settingsLayer),
    Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
  );

  const gitLayer = GitVcsDriver.layer;

  const temp = yield* fs.makeTempDirectoryScoped({ prefix: "parallel-edits-" });
  const repo = path.join(temp, "repo");
  const wtA = path.join(temp, "wt-a");
  const wtB = path.join(temp, "wt-b");
  yield* fs.makeDirectory(repo, { recursive: true });

  const runGit = (cwd: string, args: ReadonlyArray<string>) =>
    Effect.flatMap(GitVcsDriver.GitVcsDriver, (git) =>
      git.execute({ operation: "ParallelEdits.test.setup", cwd, args }),
    ).pipe(Effect.provide(gitLayer));

  yield* runGit(repo, ["init", "-b", "main"]);
  yield* runGit(repo, ["config", "user.name", "Test"]);
  yield* runGit(repo, ["config", "user.email", "test@example.com"]);
  yield* fs.writeFileString(path.join(repo, "a.txt"), "line1\nline2\nline3\nline4\n");
  yield* fs.writeFileString(path.join(repo, "other.txt"), "unchanged\n");
  yield* runGit(repo, ["add", "."]);
  yield* runGit(repo, ["commit", "-m", "base"]);
  yield* runGit(repo, ["worktree", "add", "-b", "branch-a", wtA, "HEAD"]);
  yield* runGit(repo, ["worktree", "add", "-b", "branch-b", wtB, "HEAD"]);

  const insertThread = (id: string, title: string, branch: string, worktreePath: string) => {
    const payload = JSON.stringify({
      title,
      fanoutBatchId: null,
      branch,
      worktreePath,
      workspace: null,
      settledOverride: null,
      settledAt: null,
    });
    return sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
      ) VALUES (
        ${id}, 'project-1', ${title}, 'codex', 'full-access', 'default',
        NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', NULL, NULL, ${payload}
      )
    `;
  };

  const scanOnce = (threadId: ThreadId) =>
    Effect.flatMap(ParallelEdits.ParallelEdits, (service) =>
      service.watch({ threadId }, session).pipe(Stream.runHead),
    ).pipe(Effect.provide(parallelEditsLayer), Effect.map(Option.getOrThrow));

  const realWtA = yield* fs.realPath(wtA);
  const realWtB = yield* fs.realPath(wtB);

  return {
    fs,
    path,
    repo,
    wtA: realWtA,
    wtB: realWtB,
    recorded,
    runGit,
    insertThread,
    scanOnce,
    parallelEditsLayer,
  };
});

const serverConfigLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "parallel-edits-cfg-",
}).pipe(Layer.provide(NodeServices.layer));

const baseTestLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  SqlitePersistence.layerMemory,
  serverConfigLayer,
  VcsProcess.layer.pipe(Layer.provide(serverConfigLayer), Layer.provide(NodeServices.layer)),
);

it.live(
  "skips peer diff and ls-files when the watched worktree has no changes against the baseline",
  () =>
    Effect.gen(function* () {
      const { fs, path, wtA, wtB, recorded, insertThread, scanOnce } = yield* makeHarness;
      yield* fs.writeFileString(path.join(wtB, "a.txt"), "line1\npeer-edit\nline3\nline4\n");
      yield* insertThread("thread-a", "Thread A", "branch-a", wtA);
      yield* insertThread("thread-b1", "Thread B1", "branch-b", wtB);
      yield* insertThread("thread-b2", "Thread B2", "branch-b", wtB);

      recorded.length = 0;
      const snap = yield* scanOnce(ThreadId.make("thread-a"));

      assert.deepEqual(snap.edits, []);
      assert.isFalse(snap.limited);
      const peerReads = recorded.filter(
        (call) => call.cwd === wtB && call.args.includes("--literal-pathspecs"),
      );
      const localReads = recorded.filter(
        (call) => call.cwd === wtA && call.args.includes("--literal-pathspecs"),
      );
      assert.lengthOf(
        [...localReads, ...peerReads].filter((call) => call.args.includes("rev-parse")),
        0,
      );
      assert.lengthOf(
        peerReads.filter((call) => call.args.includes("config")),
        0,
      );
      assert.lengthOf(
        peerReads.filter((call) => call.args.includes("diff") || call.args.includes("ls-files")),
        0,
      );
    }).pipe(Effect.scoped, Effect.provide(baseTestLayer)),
);

it.live(
  "skips inspecting peer worktrees when the watched thread directory is not a repository",
  () =>
    Effect.gen(function* () {
      const { fs, path, wtB, recorded, insertThread, scanOnce } = yield* makeHarness;
      const nonRepo = yield* fs.makeTempDirectoryScoped({ prefix: "parallel-edits-nonrepo-" });
      const realNonRepo = yield* fs.realPath(nonRepo);
      yield* fs.writeFileString(path.join(realNonRepo, "note.txt"), "hello\n");
      yield* insertThread("thread-nonrepo", "Non-repo", "main", realNonRepo);
      yield* insertThread("thread-b1", "Thread B1", "branch-b", wtB);

      recorded.length = 0;
      const snap = yield* scanOnce(ThreadId.make("thread-nonrepo"));

      assert.deepEqual(snap.edits, []);
      assert.isFalse(snap.limited);
      assert.lengthOf(
        recorded.filter((call) => call.cwd === wtB),
        0,
      );
    }).pipe(Effect.scoped, Effect.provide(baseTestLayer)),
);

it.live(
  "scopes peer tracked diffs and ls-files, skips full peer scans for untouched or modified-only paths, and detects rename-chain and untracked overlaps",
  () =>
    Effect.gen(function* () {
      const { fs, path, wtA, wtB, recorded, runGit, insertThread, scanOnce } = yield* makeHarness;

      // Worktree A commits rename a.txt -> b.txt, then renames b.txt -> c.txt with an edit in wt.
      yield* runGit(wtA, ["mv", "a.txt", "b.txt"]);
      yield* runGit(wtA, ["commit", "-m", "rename a to b"]);
      yield* runGit(wtA, ["mv", "b.txt", "c.txt"]);
      yield* fs.writeFileString(path.join(wtA, "c.txt"), "line1\nlocal-edit\nline3\nline4\n");
      yield* fs.writeFileString(path.join(wtA, "shared.txt"), "local-untracked\n");

      // Worktree B commits an overlapping edit to a.txt, has an unrelated dirty change to
      // other.txt, and adds untracked shared.txt.
      yield* fs.writeFileString(path.join(wtB, "a.txt"), "line1\npeer-edit\nline3\nline4\n");
      yield* runGit(wtB, ["add", "a.txt"]);
      yield* runGit(wtB, ["commit", "-m", "peer edit a"]);
      yield* fs.writeFileString(path.join(wtB, "other.txt"), "unrelated-dirty-edit\n");
      yield* fs.writeFileString(path.join(wtB, "shared.txt"), "peer-untracked\n");

      yield* insertThread("thread-a", "Thread A", "branch-a", wtA);
      yield* insertThread("thread-b1", "Thread B1", "branch-b", wtB);
      yield* insertThread("thread-b2", "Thread B2", "branch-b", wtB);

      recorded.length = 0;
      const snap = yield* scanOnce(ThreadId.make("thread-a"));

      assert.isFalse(snap.limited);
      const b1Edits = snap.edits.filter((edit) => edit.peer === ThreadId.make("thread-b1"));
      const renamedOverlap = b1Edits.find((edit) => edit.original === "a.txt");
      assert.isDefined(renamedOverlap);
      assert.equal(renamedOverlap?.path, "c.txt");
      assert.equal(renamedOverlap?.peerPath, "a.txt");
      assert.isNotNull(renamedOverlap?.overlap);

      const untrackedOverlap = b1Edits.find((edit) => edit.original === "shared.txt");
      assert.isDefined(untrackedOverlap);
      assert.isNotNull(untrackedOverlap?.overlap);

      const peerReads = recorded.filter(
        (call) => call.cwd === wtB && call.args.includes("--literal-pathspecs"),
      );
      const peerLsFiles = peerReads.filter((call) => call.args.includes("ls-files"));
      assert.lengthOf(peerLsFiles, 1);
      assert.include(peerLsFiles[0]!.args, "--");
      assert.include(peerLsFiles[0]!.args, "a.txt");
      assert.include(peerLsFiles[0]!.args, "shared.txt");

      // Peer tracked diff only touches modified-only a.txt so the scoped --no-renames probe
      // resolves it in one call without running an unscoped working-tree or tree-to-tree diff.
      const peerNameStatusDiffs = peerReads.filter(
        (call) => call.args.includes("diff") && call.args.includes("--name-status"),
      );
      assert.lengthOf(peerNameStatusDiffs, 1);
      assert.include(peerNameStatusDiffs[0]!.args, "--no-renames");
      assert.include(peerNameStatusDiffs[0]!.args, "a.txt");
      assert.include(peerNameStatusDiffs[0]!.args, "shared.txt");

      const localNameStatusDiffs = recorded.filter(
        (call) =>
          call.cwd === wtA &&
          call.args.includes("--literal-pathspecs") &&
          call.args.includes("diff") &&
          call.args.includes("--name-status"),
      );
      const localHeadSha = (yield* runGit(wtA, ["rev-parse", "HEAD"])).stdout.trim();
      // Every diff against a non-HEAD base on dirty worktree A must be pathspec-scoped.
      for (const call of localNameStatusDiffs) {
        const dashDash = call.args.indexOf("--");
        const baseArg = call.args[dashDash - 1];
        if (baseArg !== localHeadSha) {
          assert.isAbove(call.args.length, dashDash + 1);
        }
      }
    }).pipe(Effect.scoped, Effect.provide(baseTestLayer)),
);

it.live(
  "falls back to full rename detection when a peer renames a locally edited file or renames into a locally added path",
  () =>
    Effect.gen(function* () {
      const { fs, path, wtA, wtB, recorded, runGit, insertThread, scanOnce } = yield* makeHarness;

      // Worktree A edits a.txt and adds new.txt.
      yield* fs.writeFileString(path.join(wtA, "a.txt"), "line1\nlocal-edit\nline3\nline4\n");
      yield* fs.writeFileString(path.join(wtA, "new.txt"), "brand new local file\n");

      // Worktree B commits a rename a.txt -> peer-a.txt with an overlapping edit, and renames
      // other.txt -> new.txt (clean tracked wt so fallback reuses tree-to-tree diff).
      yield* runGit(wtB, ["mv", "a.txt", "peer-a.txt"]);
      yield* fs.writeFileString(path.join(wtB, "peer-a.txt"), "line1\npeer-edit\nline3\nline4\n");
      yield* runGit(wtB, ["mv", "other.txt", "new.txt"]);
      yield* runGit(wtB, ["add", "-A"]);
      yield* runGit(wtB, ["commit", "-m", "peer renames"]);

      yield* insertThread("thread-a", "Thread A", "branch-a", wtA);
      yield* insertThread("thread-b", "Thread B", "branch-b", wtB);

      recorded.length = 0;
      const snap = yield* scanOnce(ThreadId.make("thread-a"));

      assert.isFalse(snap.limited);
      const renamedOverlap = snap.edits.find((edit) => edit.original === "a.txt");
      assert.isDefined(renamedOverlap);
      assert.equal(renamedOverlap?.peerPath, "peer-a.txt");
      assert.isNotNull(renamedOverlap?.overlap);
      // Peer renamed other.txt -> new.txt, so new.txt is not a shared addition at original "new.txt".
      assert.isUndefined(snap.edits.find((edit) => edit.original === "new.txt"));

      const peerNameStatusDiffs = recorded.filter(
        (call) =>
          call.cwd === wtB &&
          call.args.includes("--literal-pathspecs") &&
          call.args.includes("diff") &&
          call.args.includes("--name-status"),
      );
      const peerHeadSha = (yield* runGit(wtB, ["rev-parse", "HEAD"])).stdout.trim();
      assert.isTrue(
        peerNameStatusDiffs.some((call) => {
          const dashDash = call.args.indexOf("--");
          return (
            dashDash >= 2 &&
            call.args[dashDash - 1] === peerHeadSha &&
            call.args[dashDash - 2] !== "-z"
          );
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(baseTestLayer)),
);

it.live(
  "skips ancestor probes when worktree start commits differ and uses shared start commits when they match",
  () =>
    Effect.gen(function* () {
      const { fs, path, wtA, wtB, recorded, runGit, insertThread, scanOnce } = yield* makeHarness;
      const baseSha = (yield* runGit(wtA, ["rev-parse", "HEAD"])).stdout.trim();

      yield* fs.writeFileString(path.join(wtA, "a.txt"), "line1\nlocal-a\nline3\nline4\n");
      yield* runGit(wtA, ["add", "a.txt"]);
      yield* runGit(wtA, ["commit", "-m", "commit a"]);
      const headA = (yield* runGit(wtA, ["rev-parse", "HEAD"])).stdout.trim();

      yield* fs.writeFileString(path.join(wtB, "a.txt"), "line1\npeer-b\nline3\nline4\n");
      yield* runGit(wtB, ["add", "a.txt"]);
      yield* runGit(wtB, ["commit", "-m", "commit b"]);

      yield* runGit(wtA, ["config", "--local", "branch.branch-a.t3-worktree-start-sha", headA]);
      yield* runGit(wtB, ["config", "--local", "branch.branch-b.t3-worktree-start-sha", baseSha]);
      yield* insertThread("thread-a", "Thread A", "branch-a", wtA);
      yield* insertThread("thread-b", "Thread B", "branch-b", wtB);

      recorded.length = 0;
      const mismatched = yield* scanOnce(ThreadId.make("thread-a"));
      assert.isFalse(mismatched.limited);
      assert.equal(mismatched.edits[0]?.base, baseSha);
      assert.lengthOf(
        recorded.filter((call) => call.args.includes("--is-ancestor")),
        0,
      );

      yield* runGit(wtA, ["config", "--local", "branch.branch-a.t3-worktree-start-sha", baseSha]);
      recorded.length = 0;
      const matched = yield* scanOnce(ThreadId.make("thread-a"));
      assert.isFalse(matched.limited);
      assert.equal(matched.edits[0]?.base, baseSha);
      assert.lengthOf(
        recorded.filter((call) => call.args.includes("--is-ancestor")),
        2,
      );
      assert.lengthOf(
        recorded.filter((call) => call.args.includes("--all")),
        0,
      );
    }).pipe(Effect.scoped, Effect.provide(baseTestLayer)),
);

it.live(
  "caches non-repository peer directories across scans and invalidates immediately once .git appears",
  () =>
    Effect.gen(function* () {
      const { fs, path, repo, wtA, recorded, runGit, insertThread, parallelEditsLayer } =
        yield* makeHarness;
      const scratchDir = yield* fs.makeTempDirectoryScoped({ prefix: "parallel-edits-scratch-" });
      const realScratchDir = yield* fs.realPath(scratchDir);
      yield* insertThread("thread-a", "Thread A", "branch-a", wtA);
      yield* insertThread("thread-scratch", "Scratch", "main", realScratchDir);

      yield* Effect.gen(function* () {
        const service = yield* ParallelEdits.ParallelEdits;
        const watchOnce = () =>
          service
            .watch({ threadId: ThreadId.make("thread-a") }, session)
            .pipe(Stream.runHead, Effect.map(Option.getOrThrow));

        recorded.length = 0;
        const first = yield* watchOnce();
        assert.deepEqual(first.edits, []);
        assert.isAbove(recorded.filter((call) => call.cwd === realScratchDir).length, 0);

        recorded.length = 0;
        const second = yield* watchOnce();
        assert.deepEqual(second.edits, []);
        assert.lengthOf(
          recorded.filter((call) => call.cwd === realScratchDir),
          0,
        );

        // Replacing the scratch directory with a real linked worktree creates `.git`, which must
        // invalidate the negative cache on the next scan without waiting for TTL expiry.
        yield* fs.remove(realScratchDir, { recursive: true });
        yield* runGit(repo, ["worktree", "add", "-b", "branch-c", realScratchDir, "HEAD"]);
        yield* fs.writeFileString(path.join(wtA, "a.txt"), "line1\nlocal-edit\nline3\nline4\n");
        yield* fs.writeFileString(
          path.join(realScratchDir, "a.txt"),
          "line1\nscratch-edit\nline3\nline4\n",
        );

        const third = yield* watchOnce();
        assert.isFalse(third.limited);
        const overlap = third.edits.find((edit) => edit.peer === ThreadId.make("thread-scratch"));
        assert.isDefined(overlap);
        assert.equal(overlap?.original, "a.txt");
        assert.isNotNull(overlap?.overlap);
      }).pipe(Effect.provide(parallelEditsLayer));
    }).pipe(Effect.scoped, Effect.provide(baseTestLayer)),
);
