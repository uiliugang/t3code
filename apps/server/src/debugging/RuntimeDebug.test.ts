import { TestClock } from "effect/testing";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import { browserSteps } from "./browserReplay.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  ProjectId,
  ThreadId,
  type RuntimeDebugAction,
} from "@t3tools/contracts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import {
  makeThread,
  TEST_MODEL_SELECTION,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as RuntimeDebug from "./RuntimeDebug.ts";
import { sanitize, buildPlan, removeProbes, applyPlan } from "./debugPlan.ts";

const source = "const seq = 1, latest = 2;\nconsole.log('A');\nconsole.log('done');\n";
const answer = {
  steps: "release 2 then 1",
  result: "need write evidence",
  verification: "passed" as const,
  causes: [],
  edits: [2, 3].map((line) => ({
    line,
    fields: ["seq", "latest"],
    action: "write" as const,
    purpose: "observe sequence",
    replacement: "",
  })),
};
const command = "node app.js";
const file = "app.js";
const threadId = ThreadId.make("thread:runtime-debug");
const proposal = { type: "analyze", intent: "probe", command, file, instructions: "" } as const;
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-debug-" }));
  const path = paths.join(root, file);
  const vcs = yield* VcsProcess.VcsProcess;
  yield* vcs.run({ operation: "Debug.fixture", command: "git", args: ["init"], cwd: root });
  yield* fs.writeFileString(path, source);
  const known = Layer.succeed(KnownWorkspaces.KnownWorkspaces, {
    assertContains: (cwd) =>
      cwd === root ? Effect.void : Effect.fail(new KnownWorkspaces.UnknownWorkspaceError({ cwd })),
    contains: (cwd) => Effect.succeed(cwd === root),
  });
  const prompts: string[] = [];
  const runner: TextGenerationOperations.Runner = (req) => {
    prompts.push(req.prompt);
    return TextGenerationOperations.decodeJsonReply(req, "fixture", JSON.stringify(answer));
  };
  const services = Layer.mergeAll(
    ProjectionStore.layer,
    ProjectStore.layer,
    known,
    ProcessRunner.layer,
    PreviewAutomationBroker.layer,
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("debug")),
    }),
    ProviderInstanceRegistry.layerEmpty,
    Layer.succeed(TextGenerators.TextGenerators, {
      runner: () => Effect.succeed(runner),
      listModels: () => Effect.succeed({ models: [] }),
    }),
    WorkspaceFileSystem.layer.pipe(
      Layer.provide(WorkspaceEntries.layer),
      Layer.provide(WorkspacePaths.layer),
      Layer.provide(known),
    ),
    SessionStore.layer.pipe(
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("debug")),
        }),
      ),
    ),
    ServerSettings.layerTest({ runtimeDebugEnabled: true }),
  ).pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerConfig.layerTest(root, { prefix: "debug-settings-" })),
  );
  const context = yield* Layer.build(RuntimeDebug.layer.pipe(Layer.provideMerge(services)));
  const projection = yield* ProjectionStore.ProjectionStoreV2.pipe(Effect.provide(context));
  const now = DateTime.makeUnsafe("2026-03-01T12:00:00Z");
  const thread = makeThread(threadId, now, { worktreePath: root });
  yield* projection.apply(threadCreatedEvent("thread", thread));
  const sessions = yield* SessionStore.SessionStore.pipe(Effect.provide(context));
  const owner = (yield* sessions.issue({ subject: "debug-test" })).sessionId;
  const settings = yield* ServerSettings.ServerSettingsService.pipe(Effect.provide(context));
  const service = yield* RuntimeDebug.RuntimeDebug.pipe(Effect.provide(context));
  const state = Effect.gen(function* () {
    yield* service.awaitCurrent(threadId);
    const s = yield* service.get(threadId);
    assert.isNotNull(s);
    return s!;
  });
  const act = Effect.fn("test.act")(function* (request: RuntimeDebugAction["request"]) {
    const { id, revision } = yield* state;
    return yield* service.act(owner, { threadId, id, revision, request });
  });
  yield* service.act(owner, {
    threadId,
    id: "",
    revision: 0,
    request: {
      type: "start",
      model: TEST_MODEL_SELECTION,
      target: "test",
      repository: "",
      file,
      problem: "Reordered\nCookie: sid=DO_NOT_SHARE\npassword=DO_NOT_SHARE",
    },
  });
  assert.equal((yield* state).phase, "ready");
  assert.isFalse(prompts.join("").includes("DO_NOT_SHARE"));
  yield* act(proposal);
  const proposed = yield* state;
  assert.equal(proposed.phase, "proposed", proposed.notice);
  const confirm = service.act(owner, {
    threadId,
    id: proposed.id,
    revision: proposed.revision,
    request: { type: "confirm", planId: proposed.plan!.id },
  });
  return {
    act,
    state,
    confirm,
    settings,
    get: service.awaitCurrent(threadId).pipe(Effect.andThen(service.get(threadId))),
    deleteThread: projection.apply({
      id: EventId.make("delete"),
      type: "thread.deleted",
      threadId,
      occurredAt: now,
      payload: { ...thread, deletedAt: now },
    }),
    moveThread: projection.apply({
      id: EventId.make("move"),
      type: "thread.metadata-updated",
      threadId,
      occurredAt: now,
      payload: {
        ...thread,
        projectId: ProjectId.make("other"),
        worktreePath: paths.join(root, "other"),
      },
    }),
    root,
    read: fs.readFileString(path),
    write: (text: string) => fs.writeFileString(path, text),
    approve: act({ type: "write", planId: proposed.plan!.id }),
  };
});
const layer = VcsProcess.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

it.live(
  "binds two distinct approvals to one exact revision and cleans only its probes after one command",
  () =>
    Effect.gen(function* () {
      const { act, state, confirm, read, approve } = yield* fixture;
      assert.equal(yield* read, source);
      assert.isTrue(yield* Effect.isFailure(approve));
      yield* confirm;
      assert.isTrue(yield* Effect.isFailure(confirm));
      assert.equal(yield* read, source);
      yield* approve;
      assert.include(yield* read, "T3_DEBUG_RUN");
      assert.isTrue(yield* Effect.isFailure(act({ type: "run", command: "node other.js" })));
      yield* act({ type: "run", command });
      const result = yield* state;
      assert.equal(result.cleanup, "clean", result.notice);
      assert.include(result.rounds.at(-1)?.evidence ?? "", '"seq":1,"latest":2');
      assert.equal(yield* read, source);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "invalidates stale plans and leaves overlapping edits for manual cleanup even after disabling",
  () =>
    Effect.gen(function* () {
      const { act, state, confirm, read, write, settings } = yield* fixture;
      const edited = source + "// mine\n";
      yield* write(edited);
      assert.isTrue(yield* Effect.isFailure(confirm));
      assert.equal(yield* read, edited);
      yield* act(proposal);
      const planId = (yield* state).plan!.id;
      yield* act({ type: "confirm", planId });
      yield* act({ type: "write", planId });
      const changed = (yield* read).replace("try {", "try { /* keep */");
      yield* write(changed);
      yield* settings.updateSettings({ runtimeDebugEnabled: false });
      assert.isTrue(yield* Effect.isFailure(act({ type: "run", command })));
      const remaining = yield* state;
      assert.equal(remaining.phase, "ended");
      assert.equal(remaining.cleanup, "manual");
      assert.deepEqual(remaining.rounds, []);
      assert.equal((yield* read).split("T3_DEBUG_RUN").length, 2);
      assert.include(yield* read, "/* keep */");
      yield* write(edited);
      yield* act({ type: "cleanup" });
      assert.equal((yield* state).cleanup, "clean");
      assert.equal(yield* read, edited);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("expires an armed plan without waiting for a client to reconnect", () =>
  Effect.gen(function* () {
    const { confirm, approve, read, state } = yield* fixture;
    yield* confirm;
    yield* approve;
    assert.include(yield* read, "T3_DEBUG_RUN");
    yield* TestClock.adjust("10 minutes");
    assert.equal((yield* state).cleanup, "clean");
    assert.equal(yield* read, source);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("expires probes in the original checkout even after the thread is deleted", () =>
  Effect.gen(function* () {
    const { confirm, approve, read, get, deleteThread, act } = yield* fixture;
    yield* confirm;
    yield* approve;
    yield* deleteThread;
    assert.isTrue(yield* Effect.isFailure(act({ type: "run", command })));
    assert.include(yield* read, "T3_DEBUG_RUN");
    yield* TestClock.adjust("10 minutes");
    assert.isNull(yield* get);
    assert.equal(yield* read, source);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("keeps a cleanup receipt after migration until the original checkout is restored", () =>
  Effect.gen(function* () {
    const { confirm, approve, read, get, act, state, moveThread, root } = yield* fixture;
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const git = paths.join(root, ".git");
    const backup = paths.join(root, "original-git");
    yield* confirm;
    yield* approve;
    yield* moveThread;
    yield* fs.rename(git, backup);
    yield* fs.makeDirectory(git);
    yield* act({ type: "end" });
    const recovery = yield* state;
    assert.equal(recovery.cleanup, "unknown");
    assert.deepEqual(recovery.rounds, []);
    assert.equal(recovery.problem, "");
    assert.include(yield* read, "T3_DEBUG_RUN");
    yield* fs.remove(git);
    yield* fs.rename(backup, git);
    yield* act({ type: "cleanup" });
    assert.equal(yield* read, source);
    assert.isNull(yield* get);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it("rejects expressions or private fields and preserves independent edits and mixed line endings", () => {
  const input = {
    kind: "probe" as const,
    file,
    browser: false,
    id: "debug-1",
    deadline: 1234,
    appliedAt: null,
    command,
    fingerprint: "test",
  };
  for (const field of ["seq++", "userId", "token", "latest.value"]) {
    const unsafe = { ...answer, edits: [{ ...answer.edits[0]!, fields: [field] }] };
    assert.isNull(buildPlan(unsafe, source + field, input));
  }
  const original = source.replaceAll("\n", "\r\n");
  const plan = buildPlan(answer, original, input)!;
  const applied = applyPlan(original, plan)!;
  assert.equal(removeProbes(applied + "// mine\n", plan).text, original + "// mine\n");
  assert.notInclude(
    sanitize('Authorization: Bearer SECRET_X\n{"api_key":"SECRET_X"}\nCookie: sid=SECRET_X'),
    "SECRET_X",
  );
});

it("restricts preview steps to explicit element actions ending in a targeted observation", () => {
  assert.equal(browserSteps("type #query A\ntype #query AB\nwait #done\nread #result")?.length, 4);
  assert.isNull(browserSteps("type #password abc\nread #result"));
  assert.isNull(browserSteps("click #submit"));
  assert.isNull(browserSteps("evaluate arbitrary\nread #result"));
});
