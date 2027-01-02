import { TestClock } from "effect/testing";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import { browserCollector, browserSteps, readSelection } from "./browserReplay.ts";
import * as NodeVM from "node:vm";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  ChatImageAttachment,
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  RuntimeDebugError,
  ThreadId,
  type RuntimeDebugAction,
} from "@t3tools/contracts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import {
  makeThread,
  TEST_MODEL_SELECTION,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import {
  createAttachmentId,
  createPendingAttachmentId,
  resolveAttachmentPath,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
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
import {
  sanitize,
  buildPlan,
  buildMultiPlan,
  applyPlan,
  applyPlanToFile,
  planMarker,
  removeProbes,
  removeProbesFromFile,
  removeProbesFromPlans,
} from "./debugPlan.ts";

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
const makeFixture = (options: { readonly start?: boolean } = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-debug-" }));
    const path = paths.join(root, file);
    const vcs = yield* VcsProcess.VcsProcess;
    yield* vcs.run({ operation: "Debug.fixture", command: "git", args: ["init"], cwd: root });
    yield* fs.writeFileString(path, source);
    const known = Layer.succeed(KnownWorkspaces.KnownWorkspaces, {
      assertContains: (cwd) =>
        cwd === root
          ? Effect.void
          : Effect.fail(new KnownWorkspaces.UnknownWorkspaceError({ cwd })),
      contains: (cwd) => Effect.succeed(cwd === root),
    });
    const prompts: string[] = [];
    const seenAttachments: Array<
      ReadonlyArray<{ readonly id: string; readonly type: string }> | undefined
    > = [];
    const runner: TextGenerationOperations.Runner = (req) => {
      prompts.push(req.prompt);
      seenAttachments.push(req.attachments);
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
    const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(context));
    const sql = yield* SqlClient.SqlClient.pipe(Effect.provide(context));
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
    let confirm: Effect.Effect<void, RuntimeDebugError> = Effect.void;
    let approve: Effect.Effect<void, RuntimeDebugError> = Effect.void;
    if (options.start !== false) {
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
      confirm = service.act(owner, {
        threadId,
        id: proposed.id,
        revision: proposed.revision,
        request: { type: "confirm", planId: proposed.plan!.id },
      });
      approve = act({ type: "write", planId: proposed.plan!.id });
    }
    return {
      act,
      state,
      confirm,
      approve,
      settings,
      service,
      owner,
      config,
      sql,
      seenAttachments,
      prompts,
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
    };
  });
const fixture = makeFixture();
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

it("refuses probes that would detach a statement from its control flow or split an expression", () => {
  const input = {
    kind: "probe" as const,
    file,
    browser: false,
    id: "debug-control",
    deadline: 1234,
    appliedAt: null,
    command,
    fingerprint: "test",
  };
  const request = { ...answer, edits: [{ ...answer.edits[0]!, line: 4, fields: ["seq"] }] };
  const render = (body: string) =>
    `function render(seq) {\n let count=0;\n ${body}\n return count;\n}`;
  const braced = render("if (seq>0) {\n   count++;\n }");
  const plan = buildPlan(request, braced, input)!;
  const applied = applyPlan(braced, plan)!;
  assert.equal(NodeVM.runInNewContext(applied + "\nrender(0)"), 0);
  assert.equal(NodeVM.runInNewContext(applied + "\nrender(1)"), 1);
  assert.equal(removeProbes(applied, plan).text, braced);
  for (const extension of ["jsx", "tsx"]) {
    const componentInput = { ...input, file: `Counter.${extension}`, browser: true };
    const props = extension === "tsx" ? "{ seq }: { seq: number }" : "{ seq }";
    const component = (body: string) =>
      `export function Counter(${props}) {\n let count = 0;\n ${body}\n return <span>{count}</span>;\n}`;
    const original = component("if (seq) {\n   count++;\n }");
    const componentPlan = buildPlan(request, original, componentInput);
    assert.isNotNull(componentPlan);
    const instrumented = applyPlan(original, componentPlan!);
    assert.include(instrumented, "T3_DEBUG_");
    assert.equal(removeProbes(instrumented!, componentPlan!).text, original);
    for (const unsafe of [
      component("if (seq) // condition;\n   count++;"),
      component("const label = <span>text;\n   count++;\n </span>;"),
    ]) {
      assert.isNull(buildPlan(request, unsafe, componentInput));
      assert.isNull(applyPlan(unsafe, componentPlan!));
    }
  }
  for (const body of [
    "if (seq>0)\n   count++;",
    "if (seq>0) {} else\n   count++;",
    "while (seq-- > 0) // loop;\n   count++;",
    "for (; seq>0; seq--)\n   count++;",
    "label:\n   count++;",
    "const inc = () =>\n   count++;",
    "const value = `text;\n   count++;\n`;",
    "/* comment;\n   count++;\n */",
  ]) {
    const unsafe = render(body);
    assert.isNull(buildPlan(request, unsafe, input), body);
    assert.isNull(applyPlan(unsafe, plan), body);
  }
});

it("marks incomplete browser evidence only when a collection limit is exceeded", () => {
  const href = "https://example.test/";
  const collect = (rows: string[]) => {
    const page = NodeVM.createContext({ location: { href }, setTimeout: () => {} });
    assert.isTrue(
      NodeVM.runInContext(browserCollector("probe", href, Number.MAX_SAFE_INTEGER), page),
    );
    for (const row of rows) page.probe.push(row);
    const text: string = page.probe.take();
    assert.isUndefined(page.probe);
    return text;
  };
  const rows = Array.from({ length: 32 }, (_, i) => `row-${i}`);
  assert.equal(collect(rows), rows.join("\n"));
  assert.equal(collect([...rows, "discarded"]), "[truncated]\n" + rows.join("\n"));
  const full = "x".repeat(512);
  assert.equal(collect([full]), full);
  assert.equal(collect([full + "discarded"]), "[truncated]\n" + full);
  const read = (innerText: string) =>
    NodeVM.runInNewContext(readSelection(href, "#result"), {
      location: { href },
      document: { querySelector: () => ({ innerText }) },
    });
  const selection = "y".repeat(2000);
  assert.equal(read(selection), selection);
  assert.equal(read(selection + "discarded"), "[truncated]\n" + selection);
});

it("restricts preview steps to explicit element actions ending in a targeted observation", () => {
  assert.equal(browserSteps("type #query A\ntype #query AB\nwait #done\nread #result")?.length, 4);
  assert.isNull(browserSteps("type #password abc\nread #result"));
  assert.isNull(browserSteps("click #submit"));
  assert.isNull(browserSteps("evaluate arbitrary\nread #result"));
});

const reviewAnswer = {
  steps: "",
  result: "Review complete",
  verification: "unverified" as const,
  causes: [],
  edits: [],
};
const singleExpandedSource =
  "const seq = 1, latest = 2, elapsed = 3;\nconsole.log('A');\nconsole.log('done');\n";
const multiFiles = {
  "app.js":
    "const seq = 1, latest = 2, elapsed = 3;\nconst helper = require('./helper.js');\nconsole.log(helper.run());\n",
  "helper.js":
    "const seq = 2, latest = 1, elapsed = 4;\nexports.run = () => {\n  const ready = true;\n  return seq + latest;\n};\n",
};
const multiProbeAnswer = {
  ...reviewAnswer,
  edits: [
    {
      file: "app.js",
      line: 2,
      fields: ["seq", "latest"],
      action: "write" as const,
      purpose: "app output",
      replacement: "",
    },
    {
      file: "helper.js",
      line: 4,
      fields: ["seq", "latest"],
      action: "write" as const,
      purpose: "helper output",
      replacement: "",
    },
  ],
};
const singleProbeAnswer = {
  ...reviewAnswer,
  edits: [
    {
      file: "app.js",
      line: 2,
      fields: ["seq", "latest"],
      action: "write" as const,
      purpose: "first output",
      replacement: "",
    },
    {
      file: "app.js",
      line: 3,
      fields: ["seq", "latest"],
      action: "write" as const,
      purpose: "second output",
      replacement: "",
    },
  ],
};
const singleExpansionAnswer = {
  ...reviewAnswer,
  edits: [
    {
      file: "app.js",
      line: 2,
      fields: ["seq", "latest", "elapsed"],
      action: "write" as const,
      purpose: "first output",
      replacement: "",
    },
    {
      file: "app.js",
      line: 3,
      fields: ["seq", "latest", "elapsed"],
      action: "write" as const,
      purpose: "second output",
      replacement: "",
    },
  ],
};
const multiExpansionAnswer = {
  ...reviewAnswer,
  edits: [
    {
      file: "app.js",
      line: 2,
      fields: ["seq", "latest", "elapsed"],
      action: "write" as const,
      purpose: "app output",
      replacement: "",
    },
    {
      file: "helper.js",
      line: 4,
      fields: ["seq", "latest", "elapsed"],
      action: "write" as const,
      purpose: "helper output",
      replacement: "",
    },
  ],
};

function makeDebugFixture(options: {
  readonly files: Record<string, string>;
  readonly answers: ReadonlyArray<unknown>;
}) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-debug-" }));
    const vcs = yield* VcsProcess.VcsProcess;
    yield* vcs.run({ operation: "Debug.fixture", command: "git", args: ["init"], cwd: root });
    for (const [relative, text] of Object.entries(options.files)) {
      const target = paths.join(root, relative);
      yield* fs.makeDirectory(paths.dirname(target), { recursive: true });
      yield* fs.writeFileString(target, text);
    }
    const known = Layer.succeed(KnownWorkspaces.KnownWorkspaces, {
      assertContains: (cwd) =>
        cwd === root
          ? Effect.void
          : Effect.fail(new KnownWorkspaces.UnknownWorkspaceError({ cwd })),
      contains: (cwd) => Effect.succeed(cwd === root),
    });
    const prompts: string[] = [];
    let answerIndex = 0;
    const answers = [reviewAnswer, ...options.answers];
    const runner: TextGenerationOperations.Runner = (req) => {
      prompts.push(req.prompt);
      const answer = answers[Math.min(answerIndex++, answers.length - 1)]!;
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
      const session = yield* service.get(threadId);
      assert.isNotNull(session);
      return session!;
    });
    const act = Effect.fn("test.act")(function* (request: RuntimeDebugAction["request"]) {
      const { id, revision } = yield* state;
      return yield* service.act(owner, { threadId, id, revision, request });
    });
    const primary = Object.keys(options.files)[0]!;
    yield* service.act(owner, {
      threadId,
      id: "",
      revision: 0,
      request: {
        type: "start",
        model: TEST_MODEL_SELECTION,
        target: "test",
        repository: "",
        file: primary,
        problem: "Search results revert",
      },
    });
    assert.equal((yield* state).phase, "ready");
    return {
      act,
      state,
      settings,
      root,
      prompts,
      read: (file: string) => fs.readFileString(paths.join(root, file)),
      write: (file: string, text: string) => fs.writeFileString(paths.join(root, file), text),
      chmod: (file: string, mode: number) => fs.chmod(paths.join(root, file), mode),
      remove: (file: string) => fs.remove(paths.join(root, file)),
    };
  });
}

it.live("rejects cross-file permanent fixes while still applying a single-file permanent fix", () =>
  Effect.gen(function* () {
    const { act, state, read } = yield* makeDebugFixture({
      files: multiFiles,
      answers: [
        {
          ...reviewAnswer,
          causes: [{ name: "confirmed cause", status: "confirmed", evidence: "seen", next: "" }],
        },
        {
          ...reviewAnswer,
          causes: [{ name: "confirmed cause", status: "confirmed", evidence: "seen", next: "" }],
          edits: [
            {
              file: "app.js",
              line: 1,
              fields: [],
              action: "write" as const,
              purpose: "permanent change",
              replacement: "const seq = 2, latest = 2, elapsed = 3;",
            },
          ],
        },
      ],
    });
    yield* act({
      type: "analyze",
      intent: "review",
      command: "",
      file: "app.js",
      instructions: "",
    });
    assert.equal((yield* state).rounds.at(-1)?.assessment?.causes[0]?.status, "confirmed");
    const failure = yield* act({
      type: "analyze",
      intent: "fix",
      command: "node app.js",
      file: "app.js",
      files: ["app.js", "helper.js"],
      instructions: "fix both files",
    }).pipe(Effect.flip);
    assert.include(failure.message, "limited to one file");
    assert.equal(yield* read("app.js"), multiFiles["app.js"]);
    assert.equal(yield* read("helper.js"), multiFiles["helper.js"]);
    yield* act({
      type: "analyze",
      intent: "fix",
      command: "node app.js",
      file: "app.js",
      instructions: "fix app file",
    });
    const proposed = yield* state;
    assert.equal(proposed.phase, "proposed", proposed.notice);
    assert.equal(proposed.plan?.kind, "fix");
    const planId = proposed.plan!.id;
    yield* act({ type: "confirm", planId });
    yield* act({ type: "write", planId });
    const fixed = yield* state;
    assert.equal(fixed.phase, "ready");
    assert.isNull(fixed.plan);
    assert.equal(fixed.fix?.kind, "fix");
    assert.include(yield* read("app.js"), "const seq = 2, latest = 2, elapsed = 3;");
    assert.equal(yield* read("helper.js"), multiFiles["helper.js"]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "ignores an unconfirmed expansion's new file during cleanup when that file is deleted",
  () =>
    Effect.gen(function* () {
      const { act, state, read, remove } = yield* makeDebugFixture({
        files: multiFiles,
        answers: [
          {
            ...reviewAnswer,
            edits: [
              {
                file: "app.js",
                line: 2,
                fields: ["seq", "latest"],
                action: "write" as const,
                purpose: "app output",
                replacement: "",
              },
            ],
          },
          multiExpansionAnswer,
        ],
      });
      yield* act({
        type: "analyze",
        intent: "probe",
        command: "node app.js",
        file: "app.js",
        instructions: "",
      });
      const proposed = yield* state;
      const planId = proposed.plan!.id;
      yield* act({ type: "confirm", planId });
      yield* act({ type: "write", planId });
      yield* act({
        type: "expand",
        intent: "probe",
        command: "node app.js",
        file: "app.js",
        files: ["app.js", "helper.js"],
        instructions: "add helper output",
      });
      const pending = yield* state;
      assert.isNotNull(pending.expansion);
      assert.include(pending.expansion!.files?.map((entry) => entry.path) ?? [], "helper.js");
      yield* remove("helper.js");
      yield* act({ type: "stop" });
      const stopped = yield* state;
      assert.equal(stopped.cleanup, "clean", stopped.notice);
      assert.isNull(stopped.plan);
      assert.isNull(stopped.expansion);
      assert.equal(yield* read("app.js"), multiFiles["app.js"]);
      yield* Effect.ignore(remove("helper.js"));
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "cleans up both previous and expanded probes when confirming an expansion fails mid-write",
  () =>
    Effect.gen(function* () {
      const files = {
        "app.js":
          "const seq = 1, latest = 2, elapsed = 3;\nconst helper = require('./sub/helper.js');\nconsole.log(helper());\n",
        "sub/helper.js":
          "const seq = 2, latest = 1, elapsed = 4;\nmodule.exports = () => {\n  return seq + latest;\n};\n",
      };
      const { act, state, read, chmod } = yield* makeDebugFixture({
        files,
        answers: [
          {
            ...reviewAnswer,
            edits: [
              {
                file: "app.js",
                line: 2,
                fields: ["seq", "latest"],
                action: "write" as const,
                purpose: "app output",
                replacement: "",
              },
            ],
          },
          {
            ...reviewAnswer,
            edits: [
              {
                file: "app.js",
                line: 2,
                fields: ["seq", "latest", "elapsed"],
                action: "write" as const,
                purpose: "app output",
                replacement: "",
              },
              {
                file: "sub/helper.js",
                line: 3,
                fields: ["seq", "latest", "elapsed"],
                action: "write" as const,
                purpose: "helper output",
                replacement: "",
              },
            ],
          },
        ],
      });
      yield* Effect.gen(function* () {
        yield* act({
          type: "analyze",
          intent: "probe",
          command: "node app.js",
          file: "app.js",
          instructions: "",
        });
        const planId = (yield* state).plan!.id;
        yield* act({ type: "confirm", planId });
        yield* act({ type: "write", planId });
        yield* act({
          type: "expand",
          intent: "probe",
          command: "node app.js",
          file: "app.js",
          files: ["app.js", "sub/helper.js"],
          instructions: "add helper output",
        });
        const pending = yield* state;
        assert.isNotNull(pending.expansion);
        yield* chmod("sub", 0o555);
        assert.isTrue(
          yield* Effect.isFailure(act({ type: "confirmExpansion", planId: pending.expansion!.id })),
        );
        const result = yield* state;
        assert.equal(result.cleanup, "clean", result.notice);
        assert.isNull(result.plan);
        assert.isNull(result.expansion);
        assert.notInclude(yield* read("app.js"), "T3_DEBUG_");
        assert.notInclude(yield* read("sub/helper.js"), "T3_DEBUG_");
        assert.equal(yield* read("app.js"), files["app.js"]);
        assert.equal(yield* read("sub/helper.js"), files["sub/helper.js"]);
      }).pipe(Effect.ensuring(chmod("sub", 0o755).pipe(Effect.ignore)));
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "writes and independently removes probes across multiple JS files while preserving user edits",
  () =>
    Effect.gen(function* () {
      const { act, state, read } = yield* makeDebugFixture({
        files: multiFiles,
        answers: [multiProbeAnswer],
      });
      yield* act({
        type: "analyze",
        intent: "probe",
        command: "node app.js",
        file: "app.js",
        files: ["app.js", "helper.js"],
        instructions: "",
      });
      const proposed = yield* state;
      assert.equal(proposed.phase, "proposed", proposed.notice);
      const plan = proposed.plan!;
      assert.equal(plan.files?.length, 2);
      assert.equal(plan.edits.length, 2);
      assert.deepEqual(
        plan.edits.map((edit) => edit.file),
        ["app.js", "helper.js"],
      );
      assert.equal(plan.runs, 1);
      assert.include(proposed.files ?? [], "helper.js");
      const planId = plan.id;
      yield* act({ type: "confirm", planId });
      yield* act({ type: "write", planId });
      const armed = yield* state;
      assert.equal(armed.phase, "armed", armed.notice);
      const compact = planId.replaceAll("-", "");
      const appText = yield* read("app.js");
      const helperText = yield* read("helper.js");
      assert.include(appText, `T3_DEBUG_${compact}_0_2`);
      assert.include(helperText, `T3_DEBUG_${compact}_1_4`);
      yield* act({ type: "run", command: "node app.js" });
      const finished = yield* state;
      assert.equal(finished.cleanup, "clean", finished.notice);
      assert.equal(yield* read("app.js"), multiFiles["app.js"]);
      assert.equal(yield* read("helper.js"), multiFiles["helper.js"]);
      const evidence = finished.rounds.at(-1)?.evidence ?? "";
      assert.include(evidence, `T3_DEBUG_${compact}_0_2`);
      assert.include(evidence, `T3_DEBUG_${compact}_1_4`);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("cleans independent files and keeps only the overlapping probe for manual cleanup", () =>
  Effect.gen(function* () {
    const { act, state, read, write } = yield* makeDebugFixture({
      files: multiFiles,
      answers: [multiProbeAnswer],
    });
    yield* act({
      type: "analyze",
      intent: "probe",
      command: "node app.js",
      file: "app.js",
      files: ["app.js", "helper.js"],
      instructions: "",
    });
    const proposed = yield* state;
    const planId = proposed.plan!.id;
    yield* act({ type: "confirm", planId });
    yield* act({ type: "write", planId });
    const appText = yield* read("app.js");
    const modifiedApp = appText
      .split("\n")
      .map((line) => (line.includes("T3_DEBUG_") ? line + " /* keep */" : line))
      .join("\n");
    yield* write("app.js", modifiedApp);
    yield* write("helper.js", (yield* read("helper.js")) + "// user edit\n");
    yield* act({ type: "stop" });
    const pending = yield* state;
    assert.equal(pending.cleanup, "manual");
    assert.include(pending.details, "app.js:");
    assert.include(yield* read("app.js"), "/* keep */");
    assert.include(yield* read("app.js"), "T3_DEBUG_");
    assert.notInclude(yield* read("helper.js"), "T3_DEBUG_");
    assert.equal(yield* read("helper.js"), multiFiles["helper.js"] + "// user edit\n");
    yield* write("app.js", multiFiles["app.js"]! + "// manual fix\n");
    yield* act({ type: "cleanup" });
    const cleaned = yield* state;
    assert.equal(cleaned.cleanup, "clean");
    assert.isNull(cleaned.plan);
    assert.equal(yield* read("app.js"), multiFiles["app.js"]! + "// manual fix\n");
    assert.equal(yield* read("helper.js"), multiFiles["helper.js"] + "// user edit\n");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("invalidates a multi-file plan when any listed file changes before confirmation", () =>
  Effect.gen(function* () {
    const { act, state, read, write } = yield* makeDebugFixture({
      files: multiFiles,
      answers: [multiProbeAnswer],
    });
    yield* act({
      type: "analyze",
      intent: "probe",
      command: "node app.js",
      file: "app.js",
      files: ["app.js", "helper.js"],
      instructions: "",
    });
    const proposed = yield* state;
    const planId = proposed.plan!.id;
    yield* write("helper.js", multiFiles["helper.js"]! + "// mine\n");
    assert.isTrue(yield* Effect.isFailure(act({ type: "confirm", planId })));
    assert.equal(yield* read("app.js"), multiFiles["app.js"]);
    assert.equal(yield* read("helper.js"), multiFiles["helper.js"] + "// mine\n");
    assert.notInclude(yield* read("app.js"), "T3_DEBUG_");
    assert.notInclude(yield* read("helper.js"), "T3_DEBUG_");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "requires separate confirmation for scope changes and applies only the confirmed expansion",
  () =>
    Effect.gen(function* () {
      const { act, state, read } = yield* makeDebugFixture({
        files: { "app.js": singleExpandedSource },
        answers: [singleProbeAnswer, singleExpansionAnswer],
      });
      const request = {
        type: "analyze" as const,
        intent: "probe" as const,
        command: "node app.js",
        file: "app.js",
        instructions: "",
      };
      yield* act(request);
      const proposed = yield* state;
      const planId = proposed.plan!.id;
      yield* act({ type: "confirm", planId });
      yield* act({ type: "write", planId });
      const armed = yield* state;
      const armedText = yield* read("app.js");
      const armedProbeLines = armedText.split("\n").filter((line) => line.includes("T3_DEBUG_"));
      assert.equal(armedProbeLines.length, 2);
      assert.isTrue(armedProbeLines.every((line) => !line.includes("elapsed")));
      const expandRequest = {
        type: "expand" as const,
        intent: "probe" as const,
        command: "node app.js",
        file: "app.js",
        instructions: "add elapsed field",
      };
      yield* act(expandRequest);
      const pending = yield* state;
      assert.equal(pending.phase, "armed");
      assert.isNotNull(pending.expansion);
      assert.equal(pending.expansion!.deadline, armed.plan!.deadline);
      assert.equal(pending.expansion!.runs, 1);
      assert.deepEqual(pending.expansion!.fields, ["seq", "latest", "elapsed"]);
      assert.equal(yield* read("app.js"), armedText);
      yield* act({ type: "rejectExpansion", planId: pending.expansion!.id });
      const declined = yield* state;
      assert.isNull(declined.expansion);
      assert.equal(declined.phase, "armed");
      assert.equal(yield* read("app.js"), armedText);
      yield* act(expandRequest);
      const again = yield* state;
      assert.isNotNull(again.expansion);
      assert.equal(yield* read("app.js"), armedText);
      yield* act({ type: "confirmExpansion", planId: again.expansion!.id });
      const expanded = yield* state;
      assert.isNull(expanded.expansion);
      assert.equal(expanded.phase, "armed");
      assert.equal(expanded.plan!.deadline, armed.plan!.deadline);
      assert.equal(expanded.plan!.runs, 1);
      assert.include(expanded.plan!.fields ?? [], "elapsed");
      const expandedText = yield* read("app.js");
      const expandedProbeLines = expandedText
        .split("\n")
        .filter((line) => line.includes("T3_DEBUG_"));
      assert.equal(expandedProbeLines.length, 2);
      assert.isTrue(expandedProbeLines.every((line) => line.includes("elapsed")));
      yield* act({ type: "stop" });
      assert.equal(yield* read("app.js"), singleExpandedSource);
      assert.equal((yield* state).cleanup, "clean");
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "extends the deadline and round budget only after expansion confirmation, then stops after the last round",
  () =>
    Effect.gen(function* () {
      const { act, state, read } = yield* makeDebugFixture({
        files: { "app.js": singleExpandedSource },
        answers: [singleProbeAnswer, singleExpansionAnswer],
      });
      const request = {
        type: "analyze" as const,
        intent: "probe" as const,
        command: "node app.js",
        file: "app.js",
        instructions: "",
      };
      yield* act(request);
      const proposed = yield* state;
      const planId = proposed.plan!.id;
      yield* act({ type: "confirm", planId });
      yield* act({ type: "write", planId });
      const armed = yield* state;
      yield* act({
        type: "expand",
        intent: "probe",
        command: "node app.js",
        file: "app.js",
        instructions: "延长时限并增加一轮",
      });
      const pending = yield* state;
      assert.isTrue(pending.expansion!.deadline > armed.plan!.deadline);
      assert.equal(pending.expansion!.runs, 2);
      yield* act({ type: "confirmExpansion", planId: pending.expansion!.id });
      const expanded = yield* state;
      assert.equal(expanded.plan!.runs, 2);
      assert.isTrue(expanded.plan!.deadline > armed.plan!.deadline);
      assert.include(yield* read("app.js"), `Date.now() < ${expanded.plan!.deadline}`);
      yield* act({ type: "run", command: "node app.js" });
      const firstRound = yield* state;
      assert.equal(firstRound.phase, "armed");
      assert.equal(firstRound.plan!.runs, 1);
      assert.equal(firstRound.cleanup, "pending");
      assert.include(yield* read("app.js"), "T3_DEBUG_");
      yield* act({ type: "run", command: "node app.js" });
      const secondRound = yield* state;
      assert.equal(secondRound.cleanup, "clean", secondRound.notice);
      assert.isNull(secondRound.plan);
      assert.equal(yield* read("app.js"), singleExpandedSource);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "confirms an expansion before file approval and writes only the approved expanded scope",
  () =>
    Effect.gen(function* () {
      const { act, state, read } = yield* makeDebugFixture({
        files: { "app.js": singleExpandedSource },
        answers: [singleProbeAnswer, singleExpansionAnswer],
      });
      const request = {
        type: "analyze" as const,
        intent: "probe" as const,
        command: "node app.js",
        file: "app.js",
        instructions: "",
      };
      yield* act(request);
      const proposed = yield* state;
      const planId = proposed.plan!.id;
      yield* act({ type: "confirm", planId });
      assert.equal((yield* state).phase, "approved");
      assert.equal(yield* read("app.js"), singleExpandedSource);
      yield* act({
        type: "expand",
        intent: "probe",
        command: "node app.js",
        file: "app.js",
        instructions: "add elapsed field",
      });
      const pending = yield* state;
      assert.equal(pending.phase, "approved");
      assert.isNotNull(pending.expansion);
      assert.equal(yield* read("app.js"), singleExpandedSource);
      yield* act({ type: "confirmExpansion", planId: pending.expansion!.id });
      const scoped = yield* state;
      assert.equal(scoped.phase, "approved");
      assert.isNull(scoped.expansion);
      assert.include(scoped.plan!.fields ?? [], "elapsed");
      assert.equal(yield* read("app.js"), singleExpandedSource);
      yield* act({ type: "write", planId });
      const armed = yield* state;
      assert.equal(armed.phase, "armed");
      const probeLines = (yield* read("app.js"))
        .split("\n")
        .filter((line) => line.includes("T3_DEBUG_"));
      assert.equal(probeLines.length, 2);
      assert.isTrue(probeLines.every((line) => line.includes("elapsed")));
      yield* act({ type: "stop" });
      assert.equal(yield* read("app.js"), singleExpandedSource);
      assert.equal((yield* state).cleanup, "clean");
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("cleans the original probes when stopping with an unconfirmed expansion pending", () =>
  Effect.gen(function* () {
    const { act, state, read } = yield* makeDebugFixture({
      files: { "app.js": singleExpandedSource },
      answers: [singleProbeAnswer, singleExpansionAnswer],
    });
    yield* act({
      type: "analyze",
      intent: "probe",
      command: "node app.js",
      file: "app.js",
      instructions: "",
    });
    const proposed = yield* state;
    const planId = proposed.plan!.id;
    yield* act({ type: "confirm", planId });
    yield* act({ type: "write", planId });
    yield* act({
      type: "expand",
      intent: "probe",
      command: "node app.js",
      file: "app.js",
      instructions: "add elapsed field",
    });
    const pending = yield* state;
    assert.isNotNull(pending.expansion);
    yield* act({ type: "stop" });
    const stopped = yield* state;
    assert.equal(stopped.cleanup, "clean", stopped.notice);
    assert.isNull(stopped.plan);
    assert.isNull(stopped.expansion);
    assert.equal(yield* read("app.js"), singleExpandedSource);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("rejects an expansion when the file changed after the expanded scope was shown", () =>
  Effect.gen(function* () {
    const { act, state, read, write } = yield* makeDebugFixture({
      files: { "app.js": singleExpandedSource },
      answers: [singleProbeAnswer, singleExpansionAnswer],
    });
    const request = {
      type: "analyze" as const,
      intent: "probe" as const,
      command: "node app.js",
      file: "app.js",
      instructions: "",
    };
    yield* act(request);
    const proposed = yield* state;
    const planId = proposed.plan!.id;
    yield* act({ type: "confirm", planId });
    yield* act({ type: "write", planId });
    const armed = yield* state;
    yield* act({
      type: "expand",
      intent: "probe",
      command: "node app.js",
      file: "app.js",
      instructions: "add elapsed field",
    });
    const pending = yield* state;
    assert.isNotNull(pending.expansion);
    yield* write("app.js", (yield* read("app.js")) + "// mine\n");
    assert.isTrue(
      yield* Effect.isFailure(act({ type: "confirmExpansion", planId: pending.expansion!.id })),
    );
    const result = yield* state;
    assert.equal(result.cleanup, "clean");
    assert.isNull(result.expansion);
    const text = yield* read("app.js");
    assert.notInclude(text, "T3_DEBUG_");
    assert.equal(text, singleExpandedSource + "// mine\n");
    assert.isTrue(armed.phase === "armed");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("reindexes markers when a confirmed single-file scope expands to another file", () =>
  Effect.gen(function* () {
    const { act, state, read } = yield* makeDebugFixture({
      files: multiFiles,
      answers: [
        {
          ...reviewAnswer,
          edits: [
            {
              file: "app.js",
              line: 2,
              fields: ["seq", "latest"],
              action: "write" as const,
              purpose: "app output",
              replacement: "",
            },
          ],
        },
        multiExpansionAnswer,
      ],
    });
    yield* act({
      type: "analyze",
      intent: "probe",
      command: "node app.js",
      file: "app.js",
      instructions: "",
    });
    const proposed = yield* state;
    const planId = proposed.plan!.id;
    const compact = planId.replaceAll("-", "");
    yield* act({ type: "confirm", planId });
    yield* act({ type: "write", planId });
    const armed = yield* state;
    assert.include(yield* read("app.js"), `T3_DEBUG_${compact}_2`);
    assert.notInclude(yield* read("app.js"), `T3_DEBUG_${compact}_0_2`);
    yield* act({
      type: "expand",
      intent: "probe",
      command: "node app.js",
      file: "app.js",
      files: ["app.js", "helper.js"],
      instructions: "add helper output",
    });
    const pending = yield* state;
    assert.isNotNull(pending.expansion);
    yield* act({ type: "confirmExpansion", planId: pending.expansion!.id });
    const expanded = yield* state;
    assert.equal(expanded.phase, "armed");
    assert.equal(expanded.plan!.files?.length, 2);
    assert.include(yield* read("app.js"), `T3_DEBUG_${compact}_0_2`);
    assert.include(yield* read("helper.js"), `T3_DEBUG_${compact}_1_4`);
    yield* act({ type: "stop" });
    assert.equal(yield* read("app.js"), multiFiles["app.js"]);
    assert.equal(yield* read("helper.js"), multiFiles["helper.js"]);
    assert.equal((yield* state).cleanup, "clean");
    assert.isTrue(armed.phase === "armed");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("rolls back a partial multi-file probe write and never arms an incomplete collection", () =>
  Effect.gen(function* () {
    const files = {
      "app.js":
        "const seq = 1, latest = 2;\nconst helper = require('./sub/helper.js');\nconsole.log(helper());\n",
      "sub/helper.js":
        "const seq = 2, latest = 1;\nmodule.exports = () => {\n  return seq + latest;\n};\n",
    };
    const answer = {
      ...reviewAnswer,
      edits: [
        {
          file: "app.js",
          line: 2,
          fields: ["seq", "latest"],
          action: "write" as const,
          purpose: "app output",
          replacement: "",
        },
        {
          file: "sub/helper.js",
          line: 3,
          fields: ["seq", "latest"],
          action: "write" as const,
          purpose: "helper output",
          replacement: "",
        },
      ],
    };
    const { act, state, read, chmod } = yield* makeDebugFixture({
      files,
      answers: [answer],
    });
    yield* Effect.gen(function* () {
      yield* act({
        type: "analyze",
        intent: "probe",
        command: "node app.js",
        file: "app.js",
        files: ["app.js", "sub/helper.js"],
        instructions: "",
      });
      const proposed = yield* state;
      const planId = proposed.plan!.id;
      yield* act({ type: "confirm", planId });
      yield* chmod("sub", 0o555);
      assert.isTrue(yield* Effect.isFailure(act({ type: "write", planId })));
      const result = yield* state;
      assert.equal(result.cleanup, "clean", result.notice);
      assert.isNull(result.plan);
      assert.equal(result.phase, "ready");
      assert.equal(yield* read("app.js"), files["app.js"]);
      assert.equal(yield* read("sub/helper.js"), files["sub/helper.js"]);
      assert.notInclude(yield* read("app.js"), "T3_DEBUG_");
      assert.notInclude(yield* read("sub/helper.js"), "T3_DEBUG_");
    }).pipe(Effect.ensuring(chmod("sub", 0o755).pipe(Effect.ignore)));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it("validates multi-file plans, markers and per-file removal", () => {
  const files = [
    { path: "a.js", text: "const seq = 1, latest = 2;\nwork();\n" },
    { path: "b.js", text: "const done = true;\nfinish();\n" },
  ];
  const input = {
    kind: "probe" as const,
    file: "a.js",
    files: files.map((file) => ({ path: file.path, hash: `hash:${file.path}` })),
    browser: false,
    id: "debug-multi",
    deadline: 1234,
    appliedAt: null,
    command: "node a.js",
    fingerprint: "test",
    runs: 1,
  };
  const answerMulti = {
    ...reviewAnswer,
    edits: [
      {
        file: "a.js",
        line: 2,
        fields: ["seq", "latest"],
        action: "write" as const,
        purpose: "a probe",
        replacement: "",
      },
      {
        file: "b.js",
        line: 2,
        fields: ["done"],
        action: "write" as const,
        purpose: "b probe",
        replacement: "",
      },
    ],
  };
  const plan = buildMultiPlan(answerMulti, files, input)!;
  assert.isNotNull(plan);
  assert.equal(plan.files?.length, 2);
  assert.equal(planMarker(plan, plan.edits[0]!), "T3_DEBUG_debugmulti_0_2");
  assert.equal(planMarker(plan, plan.edits[1]!), "T3_DEBUG_debugmulti_1_2");
  const appliedA = applyPlanToFile(files[0]!.text, plan, "a.js")!;
  const appliedB = applyPlanToFile(files[1]!.text, plan, "b.js")!;
  assert.notEqual(appliedA, files[0]!.text);
  assert.notEqual(appliedB, files[1]!.text);
  assert.equal(removeProbesFromFile(appliedA, plan, "a.js").text, files[0]!.text);
  assert.equal(removeProbesFromFile(appliedB, plan, "b.js").text, files[1]!.text);
  const conflictingA = appliedA
    .split("\n")
    .map((line) => (line.includes("T3_DEBUG_debugmulti_0_2") ? line + " /*mine*/" : line))
    .join("\n");
  const conflict = removeProbesFromFile(conflictingA, plan, "a.js");
  assert.include(conflict.conflicts.join("\n"), "2:");
  assert.notEqual(conflict.text, files[0]!.text);
  const cleanB = removeProbesFromPlans(appliedB, [plan], "b.js", true);
  assert.equal(cleanB.text, files[1]!.text);
  assert.deepEqual(cleanB.conflicts, []);
  const expandedPlan = buildMultiPlan(
    {
      ...reviewAnswer,
      edits: [
        {
          file: "a.js",
          line: 2,
          fields: ["seq", "latest", "done"],
          action: "write" as const,
          purpose: "a probe",
          replacement: "",
        },
        {
          file: "b.js",
          line: 2,
          fields: ["done"],
          action: "write" as const,
          purpose: "b probe",
          replacement: "",
        },
      ],
    },
    [{ path: "a.js", text: "const seq = 1, latest = 2, done = true;\nwork();\n" }, files[1]!],
    input,
  )!;
  assert.equal(planMarker(plan, plan.edits[0]!), planMarker(expandedPlan, expandedPlan.edits[0]!));
  const mixed = removeProbesFromPlans(appliedA, [plan, expandedPlan], "a.js", true);
  assert.equal(mixed.text, files[0]!.text);
  assert.deepEqual(mixed.conflicts, []);
  assert.isNull(
    buildMultiPlan(answerMulti, [{ path: "../outside.js", text: "x();" }], {
      ...input,
      files: [{ path: "../outside.js", hash: "x" }],
    }),
  );
  assert.isNull(
    buildMultiPlan(answerMulti, files, {
      ...input,
      files: [
        { path: "a.js", hash: "a" },
        { path: "b.js", hash: "" },
      ],
    }),
  );
  assert.isNull(
    buildMultiPlan(
      {
        ...reviewAnswer,
        edits: [
          {
            file: "a.js",
            line: 2,
            fields: ["done"],
            action: "write",
            purpose: "cross-file field",
            replacement: "",
          },
        ],
      },
      files,
      input,
    ),
  );
  assert.isNull(
    buildMultiPlan(
      {
        ...reviewAnswer,
        edits: [
          {
            file: "a.js",
            line: 2,
            fields: ["seq", "seq"],
            action: "write",
            purpose: "duplicate",
            replacement: "",
          },
        ],
      },
      files,
      input,
    ),
  );
  const many = Array.from({ length: 7 }, (_, index) => ({
    path: `f${index}.js`,
    text: "const seq = 1;\nwork();\n",
  }));
  assert.isNull(
    buildMultiPlan(
      {
        ...reviewAnswer,
        edits: [
          {
            file: "f0.js",
            line: 2,
            fields: ["seq"],
            action: "write",
            purpose: "probe",
            replacement: "",
          },
        ],
      },
      many,
      { ...input, files: many.map((file) => ({ path: file.path, hash: file.path })) },
    ),
  );
  const { files: _files, ...withoutFiles } = input;
  const withoutHashes = buildMultiPlan(
    {
      ...reviewAnswer,
      edits: [
        {
          file: "a.js",
          line: 2,
          fields: ["seq"],
          action: "write",
          purpose: "probe",
          replacement: "",
        },
      ],
    },
    files,
    withoutFiles,
  );
  assert.isNotNull(withoutHashes);
  assert.deepEqual(withoutHashes!.files, [
    { path: "a.js", hash: "" },
    { path: "b.js", hash: "" },
  ]);
  const fixAnswer = {
    ...reviewAnswer,
    edits: [
      {
        file: "a.js",
        line: 2,
        fields: [],
        action: "write" as const,
        purpose: "permanent change",
        replacement: "work(2);",
      },
    ],
  };
  assert.isNull(buildMultiPlan(fixAnswer, files, { ...input, kind: "fix" }));
  assert.isNotNull(
    buildMultiPlan(fixAnswer, [files[0]!], {
      ...withoutFiles,
      kind: "fix",
      file: "a.js",
    }),
  );
});
const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

it.live(
  "passes only readable images attached to this thread to an image-capable channel and blocks others",
  () =>
    Effect.gen(function* () {
      const { service, owner, state, config, seenAttachments } = yield* makeFixture({
        start: false,
      });
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
      const stageImage = (thread: string, pending: boolean, name: string, writeFile = true) => {
        const id = pending ? createPendingAttachmentId() : createAttachmentId(thread, "png");
        assert.isNotNull(id);
        const attachment = ChatImageAttachment.make({
          type: "image",
          id: ChatAttachmentId.make(id!),
          name,
          mimeType: "image/png",
          sizeBytes: pngBytes.byteLength,
        });
        const path = resolveAttachmentPath({
          attachmentsDir: config.attachmentsDir,
          attachment,
        });
        assert.isNotNull(path);
        return { attachment, path: path!, write: writeFile };
      };
      const writeImage = (path: string) =>
        fs.writeFile(path, pngBytes).pipe(Effect.orElseSucceed(() => undefined));

      const local = stageImage(String(threadId), true, "shot.png");
      yield* writeImage(local.path);
      const unsupported = yield* service
        .act(owner, {
          threadId,
          id: "",
          revision: 0,
          request: {
            type: "start",
            model: { instanceId: ProviderInstanceId.make("cursor"), model: "auto" },
            target: "test",
            repository: "",
            file,
            problem: "Reordered",
            attachments: [local.attachment],
          },
        })
        .pipe(Effect.flip);
      assert.include(unsupported.message, "does not accept images");
      assert.isNull(yield* service.get(threadId));
      assert.isTrue(yield* fs.exists(local.path));

      const foreign = stageImage("other-thread", false, "foreign.png");
      yield* writeImage(foreign.path);
      const rejected = yield* service
        .act(owner, {
          threadId,
          id: "",
          revision: 0,
          request: {
            type: "start",
            model: TEST_MODEL_SELECTION,
            target: "test",
            repository: "",
            file,
            problem: "Reordered",
            attachments: [foreign.attachment],
          },
        })
        .pipe(Effect.flip);
      assert.include(rejected.message, "attached to this thread");
      assert.isNull(yield* service.get(threadId));

      const missing = stageImage(String(threadId), true, "missing.png");
      const missingFailure = yield* service
        .act(owner, {
          threadId,
          id: "",
          revision: 0,
          request: {
            type: "start",
            model: TEST_MODEL_SELECTION,
            target: "test",
            repository: "",
            file,
            problem: "Reordered",
            attachments: [missing.attachment],
          },
        })
        .pipe(Effect.flip);
      assert.include(missingFailure.message, "attachment not found");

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
          problem: "Reordered",
          attachments: [local.attachment],
        },
      });
      const started = yield* state;
      assert.equal(started.phase, "ready");
      const sent = seenAttachments.at(-1);
      assert.equal(sent?.length, 1);
      assert.equal(sent?.[0]?.type, "image");
      const segment = toSafeThreadAttachmentSegment(String(threadId));
      assert.isTrue(sent?.[0]?.id.startsWith(`${segment}-`));
      assert.notEqual(sent?.[0]?.id, local.attachment.id);
      assert.isTrue(yield* fs.exists(local.path));

      const second = stageImage(String(threadId), true, "second.png");
      yield* writeImage(second.path);
      const current = yield* state;
      yield* service.act(owner, {
        threadId,
        id: current.id,
        revision: current.revision,
        request: {
          type: "report",
          source: "manual",
          evidence: "Observed after the first analysis",
          attachments: [second.attachment],
        },
      });
      const reported = yield* state;
      yield* service.act(owner, {
        threadId,
        id: reported.id,
        revision: reported.revision,
        request: { type: "analyze", intent: "review", file, command: "", instructions: "" },
      });
      const analyzed = yield* state;
      assert.equal(analyzed.phase, "ready");
      assert.equal(seenAttachments.at(-1)?.length, 2);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

const stageThreadPng = (
  attachmentsDir: string,
  pending: boolean,
  name: string,
  thread = String(threadId),
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const id = pending ? createPendingAttachmentId() : createAttachmentId(thread, "png");
    assert.isNotNull(id);
    const attachment = ChatImageAttachment.make({
      type: "image",
      id: ChatAttachmentId.make(id!),
      name,
      mimeType: "image/png",
      sizeBytes: pngBytes.byteLength,
    });
    const path = resolveAttachmentPath({ attachmentsDir, attachment });
    assert.isNotNull(path);
    return {
      attachment,
      path: path!,
      write: fs.writeFile(path!, pngBytes).pipe(Effect.orElseSucceed(() => undefined)),
    };
  });

it.live("rejects pending attachment symlinks that point outside the attachments directory", () =>
  Effect.gen(function* () {
    const { service, owner, config } = yield* makeFixture({ start: false });
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
    const outsideDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-debug-outside-" });
    const outside = paths.join(outsideDir, "shot.png");
    yield* fs.writeFile(outside, pngBytes);
    const staged = yield* stageThreadPng(config.attachmentsDir, true, "shot.png");
    yield* fs.symlink(outside, staged.path);
    const failed = yield* service
      .act(owner, {
        threadId,
        id: "",
        revision: 0,
        request: {
          type: "start",
          model: TEST_MODEL_SELECTION,
          target: "test",
          repository: "",
          file,
          problem: "Reordered",
          attachments: [staged.attachment],
        },
      })
      .pipe(Effect.flip);
    assert.include(failed.message, "attached to this thread");
    assert.isTrue(yield* fs.exists(outside));
    assert.deepEqual(yield* fs.readDirectory(config.attachmentsDir), [paths.basename(staged.path)]);
    assert.isNull(yield* service.get(threadId));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("cleans newly copied images when the start save fails after normalization", () =>
  Effect.gen(function* () {
    const { service, owner, config, sql } = yield* makeFixture({ start: false });
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
    const staged = yield* stageThreadPng(config.attachmentsDir, true, "shot.png");
    yield* staged.write;
    const before = (yield* fs.readDirectory(config.attachmentsDir)).sort();
    yield* sql`CREATE TRIGGER fail_runtime_debug_insert BEFORE INSERT ON runtime_debug BEGIN SELECT RAISE(ABORT, 'forced save failure'); END`;
    yield* sql`CREATE TRIGGER fail_runtime_debug_update BEFORE UPDATE ON runtime_debug BEGIN SELECT RAISE(ABORT, 'forced save failure'); END`;
    assert.isTrue(
      yield* Effect.isFailure(
        service.act(owner, {
          threadId,
          id: "",
          revision: 0,
          request: {
            type: "start",
            model: TEST_MODEL_SELECTION,
            target: "test",
            repository: "",
            file,
            problem: "Reordered",
            attachments: [staged.attachment],
          },
        }),
      ),
    );
    assert.deepEqual((yield* fs.readDirectory(config.attachmentsDir)).sort(), before);
    assert.isTrue(yield* fs.exists(staged.path));
    assert.isNull(yield* service.get(threadId));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("removes only new copies and keeps persisted attachments when report save fails", () =>
  Effect.gen(function* () {
    const { service, owner, config, state, sql } = yield* makeFixture({ start: false });
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
    const first = yield* stageThreadPng(config.attachmentsDir, true, "first.png");
    yield* first.write;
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
        problem: "Reordered",
        attachments: [first.attachment],
      },
    });
    assert.equal((yield* state).phase, "ready");
    const persisted = (yield* fs.readDirectory(config.attachmentsDir))
      .filter((name) => name !== paths.basename(first.path))
      .map((name) => paths.join(config.attachmentsDir, name));
    assert.equal(persisted.length, 1);
    const second = yield* stageThreadPng(config.attachmentsDir, true, "second.png");
    yield* second.write;
    const before = (yield* fs.readDirectory(config.attachmentsDir)).sort();
    const current = yield* state;
    yield* sql`CREATE TRIGGER fail_runtime_debug_insert BEFORE INSERT ON runtime_debug BEGIN SELECT RAISE(ABORT, 'forced save failure'); END`;
    yield* sql`CREATE TRIGGER fail_runtime_debug_update BEFORE UPDATE ON runtime_debug BEGIN SELECT RAISE(ABORT, 'forced save failure'); END`;
    assert.isTrue(
      yield* Effect.isFailure(
        service.act(owner, {
          threadId,
          id: current.id,
          revision: current.revision,
          request: {
            type: "report",
            source: "manual",
            evidence: "Observed after the first analysis",
            attachments: [second.attachment],
          },
        }),
      ),
    );
    assert.deepEqual((yield* fs.readDirectory(config.attachmentsDir)).sort(), before);
    assert.isTrue(yield* fs.exists(persisted[0]!));
    assert.isTrue(yield* fs.exists(first.path));
    assert.isTrue(yield* fs.exists(second.path));
    const after = yield* state;
    assert.equal(after.revision, current.revision);
    assert.equal(after.phase, "ready");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("rejects appended attachments that exceed the repository count limit", () =>
  Effect.gen(function* () {
    const { service, owner, config, state, sql } = yield* makeFixture({ start: false });
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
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
        problem: "Reordered",
      },
    });
    assert.equal((yield* state).phase, "ready");
    const [row] = yield* sql<{
      data: string;
    }>`SELECT data FROM runtime_debug WHERE thread_id = ${String(threadId)}`;
    const stored = JSON.parse(row!.data);
    stored.attachments = Array.from({ length: 100 }, (_, index) => {
      const id = createAttachmentId(String(threadId), "png");
      assert.isNotNull(id);
      return {
        type: "image",
        id: id!,
        name: `seed-${index}.png`,
        mimeType: "image/png",
        sizeBytes: pngBytes.byteLength,
      };
    });
    yield* sql`UPDATE runtime_debug SET data = ${JSON.stringify(stored)} WHERE thread_id = ${String(threadId)}`;
    const staged = yield* stageThreadPng(config.attachmentsDir, true, "extra.png");
    yield* staged.write;
    const current = yield* state;
    const failed = yield* service
      .act(owner, {
        threadId,
        id: current.id,
        revision: current.revision,
        request: {
          type: "report",
          source: "manual",
          evidence: "Observed",
          attachments: [staged.attachment],
        },
      })
      .pipe(Effect.flip);
    assert.include(failed.message, "up to 100");
    assert.deepEqual(yield* fs.readDirectory(config.attachmentsDir), [paths.basename(staged.path)]);
    assert.isTrue(yield* fs.exists(staged.path));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("rejects appended attachments that exceed the repository total image bytes limit", () =>
  Effect.gen(function* () {
    const { service, owner, config, state, sql } = yield* makeFixture({ start: false });
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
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
        problem: "Reordered",
      },
    });
    assert.equal((yield* state).phase, "ready");
    const [row] = yield* sql<{
      data: string;
    }>`SELECT data FROM runtime_debug WHERE thread_id = ${String(threadId)}`;
    const stored = JSON.parse(row!.data);
    stored.attachments = Array.from({ length: 8 }, (_, index) => {
      const id = createAttachmentId(String(threadId), "png");
      assert.isNotNull(id);
      return {
        type: "image",
        id: id!,
        name: `seed-${index}.png`,
        mimeType: "image/png",
        sizeBytes: 10 * 1024 * 1024,
      };
    });
    yield* sql`UPDATE runtime_debug SET data = ${JSON.stringify(stored)} WHERE thread_id = ${String(threadId)}`;
    const staged = yield* stageThreadPng(config.attachmentsDir, true, "extra.png");
    yield* staged.write;
    const current = yield* state;
    const failed = yield* service
      .act(owner, {
        threadId,
        id: current.id,
        revision: current.revision,
        request: {
          type: "report",
          source: "manual",
          evidence: "Observed",
          attachments: [staged.attachment],
        },
      })
      .pipe(Effect.flip);
    assert.include(failed.message, "80 MiB");
    assert.deepEqual(yield* fs.readDirectory(config.attachmentsDir), [paths.basename(staged.path)]);
    assert.isTrue(yield* fs.exists(staged.path));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
