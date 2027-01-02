import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  CheckpointRef,
  CheckpointScopeId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
  type SelectiveUndoInput,
} from "@t3tools/contracts";
import { createPatch } from "diff";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import {
  makeCheckpoint,
  makeCheckpointScope,
  checkpointScopeCreatedEvent,
  checkpointCapturedEvent,
} from "../../testkit/CheckpointFixtures.ts";
import {
  makeDynamicToolItem,
  makeRun,
  makeThread,
  threadCreatedEvent,
  runEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as SelectiveUndo from "./SelectiveUndo.ts";
import { planBlocks, applyBlocks } from "./selectiveUndoPlan.ts";

const initial =
  Array.from(
    { length: 140 },
    (_, i) =>
      ({ 10: "guard=off", 40: "style=blue", 70: "note=base" } as Record<number, string>)[i + 1] ??
      "row" + (i + 1),
  ).join("\n") + "\n";
const edited = initial.replace("guard=off", "guard=on").replace("style=blue", "style=red");
const style = [{ start: 39, count: 1 }];
const file = "Card.tsx";
const now = DateTime.makeUnsafe("2026-03-01T12:00:00Z");
const threadId = ThreadId.make("thread:undo");
const runId = RunId.make("run:undo");
const scopeId = CheckpointScopeId.make("scope:undo");
const scope = { threadId, runId, turnCount: 1, repositoryPath: null };

const beforeRef = CheckpointRef.make("refs/t3/test/before");
const afterRef = CheckpointRef.make("refs/t3/test/after");

function fixture(options: { manual?: boolean; commitDuring?: boolean } = {}) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const cwd = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-selective-undo-" }),
    );
    const gitProcess = yield* VcsProcess.VcsProcess;
    const git = (...args: string[]) =>
      gitProcess
        .run({
          operation: "SelectiveUndo.test.git",
          command: "git",
          cwd,
          args,
        })
        .pipe(Effect.map((result) => result.stdout.trim()));
    const write = (value: string, name = file) => fs.writeFileString(paths.join(cwd, name), value);
    const read = (name = file) => fs.readFileString(paths.join(cwd, name));
    const capture = Effect.fn("test.capture")(function* (ref: string) {
      yield* git("add", ".");
      const tree = yield* git("write-tree");
      const commit = yield* git("commit-tree", tree, "-p", "HEAD", "-m", "checkpoint");
      yield* git("update-ref", ref, commit);
      yield* git("read-tree", "HEAD");
    });
    yield* git("init");
    yield* git("config", "user.email", "test@example.org");
    yield* git("config", "user.name", "Test");
    yield* git("config", "core.autocrlf", "false");
    yield* write(initial);
    yield* write("accent=blue\n", "theme.css");
    yield* write("old content\n", "old.css");
    yield* git("add", ".");
    yield* git("commit", "-m", "base");
    const green = initial.replace("style=blue", "style=green");
    if (options.manual) yield* write(green);
    yield* capture(beforeRef);
    if (options.commitDuring) {
      yield* write(green);
      yield* git("commit", "-am", "intermediate");
    }
    const turnText = options.manual ? edited.replace("note=base", "note=mine") : edited;
    yield* write(turnText);
    yield* write("accent=red\n", "theme.css");
    yield* fs.remove(paths.join(cwd, "old.css"));
    yield* write("new content\n", "new.css");
    yield* capture(afterRef);
    const items: OrchestrationV2TurnItem[] = [file, "theme.css"].map((name) => ({
      ...makeDynamicToolItem(threadId, TurnItemId.make(name), now, { runId }),
      type: "file_change",
      fileName: paths.join(cwd, name),
      diffStr:
        name === file
          ? createPatch(name, options.manual || options.commitDuring ? green : initial, edited)
          : createPatch(name, "accent=blue\n", "accent=red\n"),
    }));
    const state = { fail: "" };
    const known = Layer.succeed(KnownWorkspaces.KnownWorkspaces, {
      assertContains: (root) =>
        root === cwd
          ? Effect.void
          : Effect.fail(new KnownWorkspaces.UnknownWorkspaceError({ cwd: root })),
      contains: (root) => Effect.succeed(root === cwd),
    });
    const files = WorkspaceFileSystem.layer.pipe(
      Layer.provide(WorkspaceEntries.layer),
      Layer.provide(WorkspacePaths.layer),
      Layer.provide(known),
    );
    const writes = Layer.effect(
      WorkspaceFileSystem.WorkspaceFileSystem,
      Effect.gen(function* () {
        const actual = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        return WorkspaceFileSystem.WorkspaceFileSystem.of({
          ...actual,
          withWriteLock: (path, operation) =>
            actual.withWriteLock(
              path,
              Effect.gen(function* () {
                if (state.fail && path.endsWith(state.fail)) {
                  yield* fs.rename(path, path + ".moved").pipe(Effect.orDie);
                }
                return yield* operation;
              }),
            ),
        });
      }),
    ).pipe(Layer.provide(files));
    const services = Layer.mergeAll(
      ProjectionStore.layer,
      ProjectStore.layer,
      known,
      writes,
      SessionStore.layer.pipe(
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(EnvironmentId.make("test-environment")),
          }),
        ),
      ),
      ServerSettings.layerTest({ selectiveUndoEnabled: true }),
    ).pipe(
      Layer.provide(SqlitePersistence.layerMemory),
      Layer.provideMerge(ServerConfig.layerTest(cwd, { prefix: "t3-undo-settings-" })),
    );
    const context = yield* Layer.build(SelectiveUndo.layer.pipe(Layer.provideMerge(services)));
    const projection = yield* ProjectionStore.ProjectionStoreV2.pipe(Effect.provide(context));
    yield* projection.apply(
      threadCreatedEvent("thread", makeThread(threadId, now, { worktreePath: cwd })),
    );
    yield* projection.apply(
      runEvent(
        "run",
        "run.updated",
        makeRun(threadId, runId, now, { ordinal: 1, status: "completed" }),
      ),
    );
    yield* projection.apply(
      checkpointScopeCreatedEvent(
        "scope",
        makeCheckpointScope(threadId, scopeId, now, { runId, cwd }),
      ),
    );
    yield* projection.apply(
      checkpointCapturedEvent(
        "before",
        makeCheckpoint(threadId, scopeId, 0, now, { ref: beforeRef }),
      ),
    );
    yield* projection.apply(
      checkpointCapturedEvent(
        "after",
        makeCheckpoint(threadId, scopeId, 1, now, { runId, ref: afterRef, appRunOrdinal: 1 }),
      ),
    );
    yield* projection.apply(turnItemUpdatedEvent("card", items[0]!));
    const recordLater = Effect.gen(function* () {
      const next = RunId.make("next");
      const ref = CheckpointRef.make("refs/t3/test/later");
      yield* capture(ref);
      yield* projection.apply(
        runEvent(
          "next",
          "run.updated",
          makeRun(threadId, next, now, { ordinal: 2, status: "completed" }),
        ),
      );
      yield* projection.apply(
        checkpointCapturedEvent(
          "later",
          makeCheckpoint(threadId, scopeId, 2, now, { ref, runId: next, appRunOrdinal: 2 }),
        ),
      );
    });
    for (const [ordinal, name, operation, diffStr] of [
      [3, "new.css", "add", createPatch("new.css", "", "new content\n")],
      [4, "old.css", "delete", createPatch("old.css", "old content\n", "")],
    ] as const) {
      yield* projection.apply(
        turnItemUpdatedEvent(name, {
          ...makeDynamicToolItem(threadId, TurnItemId.make(name), now, { runId, ordinal }),
          type: "file_change",
          fileName: name,
          changes: [{ path: name, operation }],
          diffStr,
        }),
      );
    }
    const recordTheme = projection.apply(
      turnItemUpdatedEvent("theme", { ...items[1]!, ordinal: 2 }),
    );
    const recordPatch = (ordinal: number, diffStr: string) =>
      projection.apply(
        turnItemUpdatedEvent("patch-" + ordinal, {
          ...makeDynamicToolItem(threadId, TurnItemId.make("patch-" + ordinal), now, {
            runId,
            ordinal,
          }),
          type: "file_change",
          fileName: file,
          diffStr,
        }),
      );
    const sessions = yield* SessionStore.SessionStore.pipe(Effect.provide(context));
    const session = (yield* sessions.issue({ subject: "undo-test" })).sessionId;
    const revoke = sessions.revoke(session);
    const undo = yield* SelectiveUndo.SelectiveUndo.pipe(Effect.provide(context));
    const settings = yield* ServerSettings.ServerSettingsService.pipe(Effect.provide(context));
    const execute = (request: SelectiveUndoInput["request"]) =>
      undo.execute(session, { scope, request });
    const preview = execute({ type: "preview", files: [{ path: file, hunk: style }] });
    const confirm = (token: string) => execute({ type: "confirm", token });
    return {
      git,
      write,
      read,
      execute,
      confirm,
      preview,
      settings,
      state,
      revoke,
      recordTheme,
      recordPatch,
      recordLater,
      turnText,
      cwd,
    };
  });
}
const layer = VcsProcess.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

it.live("undo and restore only recorded edits around pre-turn and same-turn manual changes", () =>
  Effect.gen(function* () {
    const { git, write, read, execute, confirm, turnText } = yield* fixture({ manual: true });
    const head = yield* git("rev-parse", "HEAD");
    const current = "prefix\n".repeat(12) + turnText;
    yield* write(current);
    const preview = yield* execute({ type: "preview", files: [{ path: file }] });
    assert.deepEqual(
      preview.files[0]?.blocks.map((block) => [block.line, block.status]),
      [
        [22, "ready"],
        [52, "ready"],
        [82, "retained"],
      ],
    );
    assert.equal(yield* read(), current);
    const result = yield* confirm(preview.token!);
    assert.deepEqual(result.restorePaths, [file]);
    assert.equal(
      yield* read(),
      current.replace("guard=on", "guard=off").replace("style=red", "style=green"),
    );
    assert.equal((yield* confirm(preview.token!).pipe(Effect.flip)).reason, "expired");
    yield* write((yield* read()).replace("note=mine", "note=later"));
    const restore = yield* execute({ type: "restore", receipt: result.receipt! });
    const restored = yield* confirm(restore.token!);
    assert.equal(restored.receipt, undefined);
    assert.equal(yield* read(), current.replace("note=mine", "note=later"));
    assert.equal(yield* git("rev-parse", "HEAD"), head);
    assert.equal(yield* git("diff", "--cached"), "");
  }).pipe(Effect.provide(layer)),
);

it.live("does not attribute a manually retyped value to a tool that already reverted it", () =>
  Effect.gen(function* () {
    const { read, execute, confirm, recordPatch, write } = yield* fixture();
    yield* recordPatch(5, createPatch(file, edited, edited.replace("guard=on", "guard=off")));
    const preview = yield* execute({
      type: "preview",
      files: [{ path: file, hunk: [{ start: 9, count: 1 }] }],
    });
    assert.equal(preview.files[0]?.blocks[0]?.status, "unattributed");
    assert.equal(preview.token, undefined);
    assert.equal(yield* read(), edited);
    const whole = yield* execute({ type: "preview", files: [{ path: file }] });
    assert.deepEqual(
      whole.files[0]?.blocks.map((block) => block.status),
      ["retained", "ready"],
    );
    yield* confirm(whole.token!);
    assert.equal(yield* read(), edited.replace("style=red", "style=blue"));
    yield* write(edited);
    yield* recordPatch(6, "[truncated]");
    const uncertain = yield* execute({ type: "preview", files: [{ path: file }] });
    assert.equal(uncertain.token, undefined);
  }).pipe(Effect.provide(layer)),
);

it.live("keeps only the staged block in the receipt after a partial restore", () =>
  Effect.gen(function* () {
    const { git, write, read, execute, confirm } = yield* fixture();
    const undo = yield* execute({ type: "preview", files: [{ path: file }] });
    const done = yield* confirm(undo.token!);
    assert.equal(yield* read(), initial);
    yield* write(initial.replace("style=blue", "style=mine"));
    yield* git("add", file);
    const staged = yield* git("diff", "--cached");
    yield* write("prefix\n" + initial);
    const restore = yield* execute({ type: "restore", receipt: done.receipt! });
    const partial = yield* confirm(restore.token!);
    assert.deepEqual(
      partial.files[0]?.blocks.map((block) => block.status),
      ["applied", "staged"],
    );
    assert.equal(yield* read(), "prefix\n" + initial.replace("guard=off", "guard=on"));
    assert.equal(yield* git("diff", "--cached"), staged);
    assert.deepEqual(partial.restorePaths, [file]);
    assert.notEqual(partial.receipt, done.receipt);
    yield* git("reset", "HEAD", "--", file);
    yield* write(initial);
    const retry = yield* execute({ type: "restore", receipt: partial.receipt! });
    assert.deepEqual(
      retry.files[0]?.blocks.map((block) => block.line),
      [40],
    );
    const complete = yield* confirm(retry.token!);
    assert.equal(complete.receipt, undefined);
    assert.equal(yield* read(), initial.replace("style=blue", "style=red"));
  }).pipe(Effect.provide(layer)),
);

it.live("protects the staged hunk and the intermediate commit while undoing an unstaged hunk", () =>
  Effect.gen(function* () {
    const { git, write, read, execute, confirm } = yield* fixture({ commitDuring: true });
    const head = yield* git("rev-parse", "HEAD");
    yield* write(edited.replace("style=red", "style=green"));
    yield* git("add", file);
    const index = yield* git("diff", "--cached");
    yield* write(edited);
    const plan = yield* execute({ type: "preview", files: [{ path: file }] });
    assert.deepEqual(
      plan.files[0]?.blocks.map((block) => block.status),
      ["staged", "ready"],
    );
    yield* confirm(plan.token!);
    assert.equal(yield* read(), edited.replace("style=red", "style=green"));
    assert.equal(yield* git("diff", "--cached"), index);
    assert.equal(yield* git("rev-parse", "HEAD"), head);
  }).pipe(Effect.provide(layer)),
);

it.live(
  "rejects disabled, stale and revoked confirmations, and a commit reverted then typed again",
  () =>
    Effect.gen(function* () {
      const { git, write, read, preview, confirm, settings } = yield* fixture();
      const first = yield* preview;
      assert.equal(first.files[0]?.blocks[0]?.line, 40);
      yield* settings.updateSettings({ selectiveUndoEnabled: false });
      assert.equal((yield* confirm(first.token!).pipe(Effect.flip)).reason, "disabled");
      yield* settings.updateSettings({ selectiveUndoEnabled: true });
      assert.equal((yield* confirm(first.token!).pipe(Effect.flip)).reason, "expired");
      const old = yield* preview;
      yield* write(edited.replace("style=red", "style=purple"));
      assert.isTrue((yield* confirm(old.token!)).stale);
      assert.equal((yield* preview).files[0]?.blocks[0]?.status, "conflict");
      yield* write(edited);
      const staged = yield* preview;
      yield* git("add", file);
      assert.isTrue((yield* confirm(staged.token!)).stale);
      yield* git("commit", "-m", "agent changes");
      yield* write(initial);
      yield* git("commit", "-am", "revert");
      yield* write(edited);
      const plan = yield* preview;
      assert.equal(plan.token, undefined);
      assert.equal(plan.files[0]?.blocks[0]?.status, "committed");
      assert.equal(yield* read(), edited);
    }).pipe(Effect.provide(layer)),
);

it.live("restores only the chosen hunk and rejects an edit made during restore preview", () =>
  Effect.gen(function* () {
    const { write, read, execute, preview, confirm } = yield* fixture();
    const ready = yield* preview;
    const done = yield* confirm(ready.token!);
    assert.equal(yield* read(), edited.replace("style=red", "style=blue"));
    const status = yield* execute({ type: "status" });
    assert.equal(status.receipt, done.receipt);
    const another = yield* execute({ type: "preview", files: [{ path: "new.css" }] });
    assert.isTrue(another.replacesReceipt);
    assert.equal((yield* execute({ type: "status" })).receipt, done.receipt);
    assert.equal((yield* preview).token, undefined);
    const restore = execute({ type: "restore", receipt: done.receipt! });
    const old = yield* restore;
    const purple = edited.replace("style=red", "style=purple");
    yield* write(purple);
    assert.isTrue((yield* confirm(old.token!)).stale);
    assert.equal(yield* read(), purple);
    const conflict = yield* restore;
    assert.equal(conflict.files[0]?.blocks[0]?.proposed, "style=red\n");
    assert.equal(conflict.token, undefined);
    yield* write(edited);
    assert.equal((yield* restore).files[0]?.blocks[0]?.status, "unchanged");
  }).pipe(Effect.provide(layer)),
);

it.live("removes and recreates verified text files without replacing occupied paths", () =>
  Effect.gen(function* () {
    const { read, write, execute, confirm, git, cwd } = yield* fixture();
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const preview = execute({ type: "preview", files: [{ path: "new.css" }, { path: "old.css" }] });
    const ready = yield* preview;
    assert.deepEqual(
      ready.files.map((entry) => entry.action),
      ["remove", "create"],
    );
    const done = yield* confirm(ready.token!);
    assert.isFalse(yield* fs.exists(paths.join(cwd, "new.css")));
    assert.equal(yield* read("old.css"), "old content\n");
    const restore = execute({ type: "restore", receipt: done.receipt! });
    yield* write("occupied\n", "new.css");
    assert.equal((yield* restore).token, undefined);
    assert.equal(yield* read("new.css"), "occupied\n");
    yield* fs.remove(paths.join(cwd, "new.css"));
    yield* confirm((yield* restore).token!);
    assert.isFalse(yield* fs.exists(paths.join(cwd, "old.css")));
    assert.equal(yield* read("new.css"), "new content\n");
    assert.equal(yield* git("diff", "--cached"), "");
  }).pipe(Effect.provide(layer)),
);

it.live("refuses a retyped later edit and a link swapped in after preview", () =>
  Effect.gen(function* () {
    const { read, write, preview, confirm, recordLater, cwd } = yield* fixture();
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const ready = yield* preview;
    const saved = paths.join(cwd, "moved");
    const target = paths.join(cwd, file);
    yield* fs.rename(target, saved);
    yield* fs.symlink(saved, target);
    assert.isTrue((yield* confirm(ready.token!)).stale);
    assert.equal(yield* read("moved"), edited);
    yield* fs.remove(target);
    yield* fs.rename(saved, target);
    yield* write(edited.replace("style=red", "style=purple"));
    yield* recordLater;
    yield* write(edited);
    const blocked = yield* preview;
    assert.equal(blocked.token, undefined);
    assert.equal(blocked.files[0]?.blocks[0]?.status, "conflict");
    assert.equal(yield* read(), edited);
  }).pipe(Effect.provide(layer)),
);

it.live("does not publish after the session is revoked", () =>
  Effect.gen(function* () {
    const { read, preview, confirm, revoke } = yield* fixture();
    const ready = yield* preview;
    yield* revoke;
    assert.equal((yield* confirm(ready.token!).pipe(Effect.flip)).reason, "expired");
    assert.equal(yield* read(), edited);
  }).pipe(Effect.provide(layer)),
);

it.live("fails closed on absent proof and stale batches, then restores only published files", () =>
  Effect.gen(function* () {
    const { execute, confirm, write, read, recordTheme, state } = yield* fixture();
    const preview = execute({ type: "preview", files: [{ path: file }, { path: "theme.css" }] });

    const noProof = yield* preview;
    assert.equal(noProof.token, undefined);
    assert.equal(noProof.files[1]?.blocks[0]?.status, "unattributed");
    yield* recordTheme;
    const stale = yield* preview;
    yield* write("mine\n", "theme.css");
    assert.isTrue((yield* confirm(stale.token!)).stale);
    assert.equal(yield* read(), edited);
    yield* write("accent=red\n", "theme.css");
    const ready = yield* preview;
    state.fail = "theme.css";
    const partial = yield* confirm(ready.token!);
    assert.deepEqual(
      partial.files.map((entry) => entry.blocks[0]?.status),
      ["applied", "failed"],
    );
    assert.deepEqual(partial.restorePaths, [file]);

    assert.equal(yield* read("theme.css.moved"), "accent=red\n");
    const restore = yield* execute({ type: "restore", receipt: partial.receipt! });
    yield* confirm(restore.token!);
    assert.equal(yield* read(), edited);
  }).pipe(Effect.provide(layer)),
);

it("applies undo and restore in relocated order when the user swaps two blocks", () => {
  const first = "a1\na2\na3\nold\na4\na5\na6\n";
  const second = "b1\nb2\nb3\nb4\nb5\nb6\nb7\nb8\nb9\nb10\n";
  const changed = first.replace("old", "new");
  const expanded = second.replace("b4", "added\nb4");
  const before = first + second;
  const after = changed + expanded;
  const writes = [
    { start: 3, before: "old\n", after: "new\n" },
    { start: 10, before: "", after: "added\n" },
  ];
  const head = { initialHead: before, index: second + first, during: [], later: [second + first] };
  const current = expanded + changed;
  const { blocks: undo } = planBlocks(
    { before, after, writes },
    { ...head, current },
    undefined,
    false,
  );
  assert.deepEqual(
    undo.map((block) => block.line),
    [15, 4],
  );
  assert.equal(applyBlocks(current, undo, false), second + first);
  const { blocks: restore } = planBlocks(
    { before: after, after: before, writes: [] },
    { ...head, current: second + first },
    undefined,
    true,
  );
  assert.equal(applyBlocks(second + first, restore, false), current);
});

it("refuses overlapping relocated edits and duplicate insertion points", () => {
  const block = { line: 2, current: "b\nc\n", proposed: "other\n", status: "ready" } as const;
  const insertion = { ...block, line: 3, current: "" };
  assert.equal(applyBlocks("a\nb\nc\n", [insertion, block], false), undefined);
  assert.equal(applyBlocks("a\nb\nc\n", [insertion, insertion], false), undefined);
});

it("relocates insertion and deletion anchors, preserving CRLF and refusing duplicates and occupied gaps", () => {
  const before = initial.replaceAll("\n", "\r\n");
  const after = before.replace("row90\r\n", "").replace("row120\r\n", "row120\r\nadded  \r\n");
  const source = {
    before,
    after,
    writes: [
      { start: 89, before: "row90\r\n", after: "" },
      { start: 119, before: "", after: "added  \r\n" },
    ],
  };
  const plan = (current: string) =>
    planBlocks(
      source,
      { initialHead: before, index: before, current, during: [], later: [] },
      undefined,
      false,
    ).blocks;
  assert.equal(applyBlocks(after, plan(after), false), before);
  assert.equal(plan(after.replace("row91", "mine\r\nrow91"))[0]?.status, "conflict");
  assert.equal(plan(after + after)[0]?.status, "ambiguous");
  assert.equal(plan(before)[1]?.status, "unchanged");
});

it("undoes adjacent edits in one hunk using the original snapshot's line positions", () => {
  const before = "a\nmiddle\nb\n";
  const after = "A\nextra\nmiddle\nB\n";
  const writes = [
    { start: 0, before: "a\n", after: "A\nextra\n" },
    { start: 3, before: "b\n", after: "B\n" },
  ];
  const head = { initialHead: before, index: before, during: [], later: [] };
  const ranges = [
    { start: 0, count: 2 },
    { start: 3, count: 1 },
  ];
  for (const hunk of [undefined, ranges]) {
    const { blocks } = planBlocks(
      { before, after, writes },
      { ...head, current: after },
      hunk,
      false,
    );
    assert.deepEqual(
      blocks.map((block) => block.status),
      ["ready", "ready"],
    );
    assert.equal(applyBlocks(after, blocks, false), before);
  }
  const { blocks } = planBlocks(
    { before: after, after: before, writes: [] },
    { ...head, current: before },
    undefined,
    true,
  );
  assert.equal(applyBlocks(before, blocks, false), after);
  const staged = planBlocks(
    { before, after, writes },
    { ...head, current: after, index: "a\nmiddle\nB\n" },
    ranges,
    false,
  );
  assert.equal(staged.blocks[1]?.status, "staged");
});
