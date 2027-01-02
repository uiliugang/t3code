import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import {
  AgentId,
  CommandId,
  EnvironmentId,
  EventId,
  GitCommandError,
  IsoDateTime,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type Project,
  RunId,
  SkillId,
  TagId,
  TagName,
  ThreadId,
  TrimmedNonEmptyString,
  WorkspaceRootId,
  type ThreadWorkspaceRevision,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { SqlError, classifySqliteError } from "effect/sql/SqlError";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as Comparison from "../comparison/ModelComparisonService.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import { toPersistenceSqlError } from "../persistence/Errors.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SkillManager from "../skills/SkillManager.ts";
import * as TagService from "../tags/TagService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as WorkspaceProvisioner from "../workspace/WorkspaceProvisioner.ts";
import * as WorkspaceRepositoryResolver from "../workspace/WorkspaceRepositoryResolver.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { workspaceFixture } from "../../testkit/workspaceFixtures.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import {
  makeCapturingCodexAdapter,
  type CapturedTurn,
} from "../../testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const baseTestTextGeneration = TextGenerationOperations.fromRunner("Test", () =>
  Effect.die("unused"),
);

const projectId = ProjectId.make("project:launch-test");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
};

interface LaunchFixtureOptions {
  readonly workspaceRoot: string;
  readonly projectOverrides?: Partial<Project>;
  readonly providers?: ReadonlyArray<import("@t3tools/contracts").ServerProvider>;
  readonly extraLaunchLayer?: Layer.Layer<
    | ServerEnvironment.ServerEnvironment
    | RepositoryIdentityResolver.RepositoryIdentityResolver
    | TagService.TagService
    | SkillManager.SkillManager,
    never,
    never
  >;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly prepareWorkspace?: WorkspaceProvisioner.WorkspaceProvisioner["Service"]["prepare"];
  readonly realWorkspaceProvisioner?: boolean;
  readonly realRuntimePolicy?: boolean;
  readonly runEffectWorker?: boolean;
  readonly adapter?: ProviderAdapter.ProviderAdapter["Service"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly wrapThreadManagement?: (
    real: ThreadManagement.ThreadManagementService["Service"],
  ) => ThreadManagement.ThreadManagementService["Service"];
}

const makeLaunchFixture = (options: LaunchFixtureOptions) => {
  const project = {
    id: projectId,
    title: "Project",
    workspaceRoot: options.workspaceRoot,
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: modelSelection,
    defaultThreadEnvMode: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    deletedAt: null,
    ...options.projectOverrides,
  } as const;

  const setupCalls: Array<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput> = [];
  const closedTerminals: Array<Parameters<TerminalManager.TerminalManager["Service"]["close"]>[0]> =
    [];
  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerDb = SqlitePersistence.layerMemory;
  const layerConfig = ServerConfig.layerTest(options.workspaceRoot, {
    prefix: "t3-launch-test-",
  }).pipe(Layer.provide(layerNode));
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provideMerge(layerConfig),
    Layer.provide(layerNode),
  );
  const layerVcsDriverRegistry = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProcess.layer.pipe(Layer.provide(layerNode))),
    Layer.provide(layerConfig),
    Layer.provide(layerNode),
  );
  const layerGitWorkflow = GitWorkflow.layerGitOnly.pipe(
    Layer.provide(layerGit),
    Layer.provide(layerVcsDriverRegistry),
    Layer.provide(layerNode),
  );
  const layerCheckpointStore = CheckpointStore.layer.pipe(
    Layer.provide(layerGit),
    Layer.provide(layerVcsDriverRegistry),
    Layer.provide(layerNode),
  );
  const layerBaseTerminalManager = Layer.effect(
    TerminalManager.TerminalManager,
    Effect.flatMap(ServerConfig.ServerConfig, (config) =>
      TerminalManager.makeWithOptions({
        logsDir: config.terminalLogsDir,
        ptyAdapter: { spawn: () => Effect.die("unused pty") },
      }),
    ),
  ).pipe(Layer.provide(ProcessRunner.layer), Layer.provide(layerConfig), Layer.provide(layerNode));
  const layerTerminalManager = Layer.effect(
    TerminalManager.TerminalManager,
    Effect.map(TerminalManager.TerminalManager, (real) =>
      TerminalManager.TerminalManager.of({
        ...real,
        close: (input) =>
          Effect.sync(() => {
            closedTerminals.push(input);
          }).pipe(Effect.andThen(real.close(input))),
      }),
    ),
  ).pipe(Layer.provide(layerBaseTerminalManager));
  const layerServerSettings = ServerSettings.layerTest(options.serverSettings);
  const layerRuntimePolicy =
    options.realRuntimePolicy === true
      ? RuntimePolicy.layerFromProjectStore.pipe(
          Layer.provide(
            Layer.mergeAll(
              ProjectStore.layer.pipe(Layer.provide(layerDb)),
              WorkspaceFolders.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    ProjectStore.layer.pipe(Layer.provide(layerDb)),
                    TaskFolderStore.layer.pipe(Layer.provide(layerDb)),
                    layerGit,
                  ),
                ),
              ),
              WorkspaceRepositoryResolver.layer.pipe(Layer.provide(layerGit)),
              ProjectionStore.layer.pipe(Layer.provide(layerDb)),
            ),
          ),
          Layer.provide(ProviderInstanceRegistry.layerEmpty),
          Layer.provide(layerServerSettings),
          Layer.provide(layerNode),
          Layer.orDie,
        )
      : undefined;
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-launch" },
    ProviderAdapterRegistry.layerFromAdapters([options.adapter ?? codexAdapter]),
    {
      databaseLayer: layerDb,
      runEffectWorker: options.runEffectWorker ?? false,
      ...(options.serverSettings === undefined ? {} : { settings: options.serverSettings }),
      ...(layerRuntimePolicy === undefined ? {} : { runtimePolicyLayer: layerRuntimePolicy }),
    },
  );
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDb));
  const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDb));
  const layerProjections = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layer),
    Layer.provide(layerDb),
  );
  const layerBaseThreadManagement = Layer.fresh(ThreadManagement.layer).pipe(
    Layer.provide(Layer.mergeAll(layerOrchestrator, layerServerSettings, layerReceipts)),
  );
  const layerThreadManagement =
    options.wrapThreadManagement === undefined
      ? layerBaseThreadManagement
      : Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(ThreadManagement.ThreadManagementService, options.wrapThreadManagement),
        ).pipe(Layer.provide(layerBaseThreadManagement));
  const layerWorkspacePaths = WorkspacePaths.layer.pipe(
    Layer.provideMerge(T3ProjectFileLoader.layer),
    Layer.provideMerge(layerServerSettings),
    Layer.provideMerge(layerConfig),
    Layer.provideMerge(layerNode),
  );
  const layerProjectSupport = Layer.mergeAll(
    EventStore.layer,
    ProjectStore.layer,
    TurnItemPositionStore.layer,
    layerReceipts,
    layerOutbox,
    layerProjections,
    ThreadViewers.layer,
    RepositoryIdentityResolver.layer,
    ProjectFaviconResolver.layer,
    IdAllocator.layer,
  ).pipe(
    Layer.provideMerge(layerWorkspacePaths),
    Layer.provideMerge(layerDb),
    Layer.provideMerge(layerNode),
  );
  const layerProjectEventSink = EventSink.layerFromStores.pipe(
    Layer.provideMerge(layerProjectSupport),
  );
  const layerRealProjects = ProjectService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerProjectEventSink,
        ProjectEnrichmentService.layer.pipe(Layer.provide(layerProjectEventSink)),
        LegacyV1ThreadImporter.layer.pipe(Layer.provide(layerProjectEventSink)),
        layerConfig,
        layerServerSettings,
      ),
    ),
  );
  const layerProjects = Layer.effect(
    ProjectService.ProjectService,
    Effect.map(ProjectService.ProjectService, (real) =>
      ProjectService.ProjectService.of({
        ...real,
        getById: (id) => (id === projectId ? Effect.succeedSome(project) : real.getById(id)),
        getByWorkspaceRoot: () => Effect.succeedSome(project),
      }),
    ),
  ).pipe(Layer.provide(layerRealProjects));
  const layerSourceControlRepos = SourceControlRepositoryService.layer.pipe(
    Layer.provide(
      Layer.effect(
        SourceControlProviderRegistry.SourceControlProviderRegistry,
        SourceControlProviderRegistry.makeWithProviders([]),
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            layerVcsDriverRegistry,
            TestSourceControlHost.layer(),
            layerConfig,
            layerNode,
          ),
        ),
      ),
    ),
    Layer.provide(Layer.mergeAll(layerGit, layerConfig, layerNode)),
  );
  const layerWorktreeSetup = WorktreeSetupTracker.layer;
  const layerSetupScripts = Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
    runForThread: (input) => {
      setupCalls.push(input);
      return options.runSetup?.(input) ?? Effect.succeed({ status: "no-script" as const });
    },
  });
  const layerExternal = Layer.mergeAll(
    layerWorktreeSetup,
    layerGit,
    layerGitWorkflow,
    layerCheckpointStore,
    layerTerminalManager,
    ...(options.prepareWorkspace !== undefined
      ? [
          Layer.succeed(WorkspaceProvisioner.WorkspaceProvisioner, {
            prepare: options.prepareWorkspace,
          }),
        ]
      : options.realWorkspaceProvisioner === true
        ? [
            WorkspaceProvisioner.layer.pipe(
              Layer.provide(
                WorkspaceRepositoryResolver.layer.pipe(
                  Layer.provide(Layer.mergeAll(layerGit, layerNode)),
                ),
              ),
              Layer.provide(
                Layer.mergeAll(
                  layerGit,
                  layerDb,
                  layerConfig,
                  layerServerSettings,
                  layerWorktreeSetup,
                  layerSetupScripts,
                  layerCheckpointStore,
                  layerTerminalManager,
                  layerNode,
                  NodeCrypto.layer,
                ),
              ),
            ),
          ]
        : []),
    options.providers === undefined
      ? ProviderRegistry.layerEmpty
      : Layer.succeed(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.succeed(options.providers),
          streamChanges: Stream.empty,
        } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
    ProjectCloneTracker.layer.pipe(Layer.provide(layerSourceControlRepos)),
    layerProjects,
    layerSetupScripts,
    Layer.succeed(
      TextGeneration.TextGeneration,
      TextGeneration.TextGeneration.of({
        ...baseTestTextGeneration,
        generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
        generateBranchName:
          options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
      }),
    ),
    options.taskFolders ??
      layerTaskFoldersWithGit({
        workspaceRoot: options.workspaceRoot,
        trackedFolders: [],
        thread: null,
      }).pipe(Layer.provide(layerGit), Layer.orDie),
    ManagedProjectFolders.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerConfig,
          layerProjects,
          layerWorkspacePaths,
          layerGit,
          layerGitWorkflow,
          layerDb,
          layerNode,
        ),
      ),
    ),
  ).pipe(Layer.provideMerge(layerServerSettings));
  const layerLaunch = ThreadLaunch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDb,
        layerOrchestrator,
        layerExternal,
        layerThreadManagement,
        layerReceipts,
        layerProjections,
        IdAllocator.layer,
        ...(layerRuntimePolicy === undefined ? [] : [layerRuntimePolicy]),
        ...(options.extraLaunchLayer === undefined ? [] : [options.extraLaunchLayer]),
      ).pipe(Layer.provideMerge(layerNode)),
    ),
  );
  return {
    setupCalls,
    closedTerminals,
    layer: Layer.mergeAll(
      layerLaunch,
      layerDb,
      layerThreadManagement,
      layerOutbox,
      layerOrchestrator,
      layerExternal,
      ProjectStore.layer.pipe(Layer.provide(layerDb)),
    ).pipe(Layer.provideMerge(layerNode)),
  };
};

const makeGitRepo = Effect.fn("launchTest.makeGitRepo")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
  const repo = path.join(tmp, "repo");
  yield* fs.makeDirectory(repo);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "launch@example.test"],
    ["config", "user.name", "Launch"],
    ["commit", "--allow-empty", "-m", "initial"],
  ]) {
    yield* git.execute({ operation: "launch-test", cwd: repo, args });
  }
  return { tmp, repo, git };
});

const withGitRepo = <A, E>(
  prefix: string,
  run: (ctx: {
    readonly tmp: string;
    readonly repo: string;
    readonly git: GitVcsDriver.GitVcsDriver["Service"];
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const ctx = yield* makeGitRepo(prefix);
    return yield* run(ctx);
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  );

function launchInput(options: {
  readonly command: string;
  readonly thread?: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchInput["workspaceStrategy"];
}): ThreadLaunch.ThreadLaunchInput {
  return {
    commandId: CommandId.make(options.command),
    ...(options.thread === undefined ? {} : { threadId: ThreadId.make(options.thread) }),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: options.workspace ?? { type: "root" },
    ...(options.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${options.command}:message`),
            text: options.message,
            attachments: [],
          },
        }),
    createdBy: "user",
    creationSource: "web",
  };
}

const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const initial = yield* threads.getThreadProjection(threadId);
    const initialStatus = initial.runs[0]?.status;
    if (
      initialStatus === "starting" ||
      initialStatus === "failed" ||
      initialStatus === "cancelled"
    ) {
      return initial;
    }
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter((stored) => {
        if (stored.event.type !== "run.updated") return false;
        const status = stored.event.payload.status;
        return status === "starting" || status === "failed" || status === "cancelled";
      }),
      Stream.take(1),
      Stream.runDrain,
    );
    return yield* threads.getThreadProjection(threadId);
  });

it.live(
  "uses the registered comparison baseline after the branch advances even without client pins",
  () =>
    withGitRepo("launch-comparison-", ({ repo, git }) =>
      Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const store = yield* Comparison.makeComparisonStore;
        const head = (cwd: string) =>
          git
            .resolveCommit({ cwd, revision: "HEAD" })
            .pipe(Effect.map((result) => result.commitSha));
        const original = yield* head(repo);
        const candidates = ["one", "two"].map((id) => ({
          threadId: ThreadId.make(id),
          messageId: MessageId.make(id + ":message"),
          selection: modelSelection,
        }));
        const batch = yield* store.insert(
          { projectId, candidates, task: "compare", branch: "main", startFromOrigin: false },
          [{ path: repo, commit: original }],
        );
        yield* git.execute({
          operation: "launch-test",
          cwd: repo,
          args: ["commit", "--allow-empty", "-m", "advance"],
        });
        const advanced = yield* head(repo);
        assert.notEqual(advanced, original);
        for (const id of ["one", "two", "ordinary"]) {
          const request = launchInput({
            command: id,
            thread: id,
            message: "compare",
            workspace: {
              type: "worktree",
              baseRef: "main",
              ...(id === "two" ? { pinnedCommits: [{ path: repo, commit: advanced }] } : {}),
            },
          });
          const launched = yield* launches.launch(request);
          const settled = yield* preparationSettled(launched.threadId);
          assert.equal(
            yield* head(settled.thread.worktreePath!),
            id === "ordinary" ? advanced : original,
          );
          const strategy = settled.runs[0]?.workspacePreparation;
          assert.deepEqual(
            strategy?.type === "worktree" && strategy.pinnedCommits,
            id === "ordinary" ? undefined : batch.baselines,
          );
          assert.equal(settled.thread.fanoutBatchId, id === "ordinary" ? undefined : batch.id);
        }
      }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer)),
    ),
);

it.live("bounds concurrent first launches to one thread per command and replays idempotently", () =>
  withGitRepo("launch-concurrent-", ({ repo }) =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const request = launchInput({
          command: "command:launch:concurrent",
          message: "Race me",
          workspace: { type: "worktree", baseRef: "main" },
        });
        const results = yield* Effect.all(
          [launches.launch(request).pipe(Effect.exit), launches.launch(request).pipe(Effect.exit)],
          { concurrency: "unbounded" },
        );
        const winner = results.find(Exit.isSuccess);
        assert.isDefined(winner);
        const threadId = winner!.value.threadId;
        for (const result of results) {
          if (Exit.isSuccess(result)) {
            assert.equal(result.value.threadId, threadId);
            continue;
          }
          const error = Cause.findErrorOption(result.cause).pipe(Option.getOrThrow);
          assert.equal(error._tag, "ThreadLaunchError");
          const retried = yield* launches.launch(request);
          assert.equal(retried.threadId, threadId);
        }

        const replayed = yield* launches.launch(request);
        assert.equal(replayed.threadId, threadId);

        const listed = yield* threads.listProjectThreads({
          projectId,
          includeSubagents: false,
        });
        assert.equal(listed.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.messages.length, 1);
        assert.equal(projection.runs.length, 1);
        yield* Deferred.await(setupEntered);
        assert.equal(fixture.setupCalls.length, 1);
        yield* Deferred.succeed(allowSetup, undefined);
        const settled = yield* preparationSettled(threadId);
        assert.equal(settled.runs[0]?.status, "starting");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("an agent's launch never starts work above the modes it asks for", () =>
  withGitRepo("launch-mode-ceiling-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const created = yield* launches.launch(
        launchInput({ command: "command:launch:narrowed-retry", thread: "thread:narrowed" }),
      );
      const failed = yield* launches
        .launch({
          ...launchInput({
            command: "command:launch:narrowed-retry",
            thread: "thread:narrowed",
            message: "Run this",
          }),
          runtimeMode: "approval-required",
          interactionMode: "plan",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "ThreadLaunchError");
      if (failed._tag === "ThreadLaunchError") {
        assert.equal(failed.operation, "dispatch-message");
      }
      const projection = yield* threads.getThreadProjection(created.threadId);
      assert.equal(projection.runs.length, 0);
      assert.equal(projection.messages.length, 0);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("a run asked for a result stores what its agent submits once it fits the schema", () =>
  withGitRepo("launch-output-schema-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo, runSetup: () => Effect.never });
    const outputSchema = {
      type: "object",
      properties: { verdict: { enum: ["merge", "fix-first"] } },
      required: ["verdict"],
    };
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:output:launch",
        thread: "thread:output",
        message: "Review it",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch({
        ...input,
        initialMessage: { ...input.initialMessage!, outputSchema },
      });
      const submit = (command: string, json: string) =>
        threads.submitRunOutput({
          threadId: launched.threadId,
          commandId: CommandId.make(command),
          json,
        });

      const rejected = yield* submit("command:output:bad", '{"verdict":"maybe"}').pipe(Effect.flip);
      assert.equal(rejected._tag, "ThreadManagementRunOutputRejectedError");
      const unparsed = yield* submit("command:output:text", "merge").pipe(Effect.flip);
      assert.include(unparsed.message, "not valid JSON");

      const accepted = yield* submit("command:output:good", '{"verdict":"merge","note":"kept"}');
      const stored = (yield* threads.getThreadProjection(launched.threadId)).runs.find(
        (run) => run.id === accepted.runId,
      );
      assert.deepStrictEqual(stored?.outputSchema, outputSchema);
      assert.deepStrictEqual(stored?.output?.value, { verdict: "merge", note: "kept" });

      // Asking for a structured result queues instead of steering into an active run.
      const next = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:output:next"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:output:next"),
        text: "Review it again",
        attachments: [],
        mode: "steer",
        outputSchema,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(next.delivery, "queued");
      assert.deepStrictEqual(next.run.outputSchema, outputSchema);
      assert.isUndefined(next.run.output);

      const unusable = yield* threads
        .sendToThread({
          projectId,
          commandId: CommandId.make("command:output:unusable"),
          threadId: launched.threadId,
          messageId: MessageId.make("message:output:unusable"),
          text: "Review it again",
          attachments: [],
          mode: "queue",
          outputSchema: { $ref: "#/$defs/Missing" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(unusable));
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "a worktree launch runs setup scripts and layout commands only with full-access permission",
  () =>
    withGitRepo("launch-layout-auth-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const ran = path.join(tmp, "ran");
        yield* fs.writeFileString(
          path.join(repo, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
            },
          }),
        );
        const state: TaskFoldersTestState = {
          workspaceRoot: repo,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "t3-launch-layout-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );
        const readRan = fs.readFileString(ran).pipe(Effect.orElseSucceed(() => ""));

        yield* Effect.gen(function* () {
          yield* approveLayoutCommands;
          const fixture = makeLaunchFixture({
            workspaceRoot: repo,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const threads = yield* ThreadManagement.ThreadManagementService;

            // Link below full access is refused before running the layout command.
            const limitedLink = yield* launches.launch({
              ...launchInput({
                command: "launch:limited-link",
                thread: "thread:limited-link",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/limited-link" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "auto-accept-edits",
              },
            });
            const limitedResult = yield* preparationSettled(limitedLink.threadId);
            assert.equal(limitedResult.runs[0]?.status, "failed");
            assert.isNull(limitedResult.thread.worktreePath);
            assert.equal(yield* readRan, "");

            // Agent asker below full access is also refused even when requesting full-access child.
            const askerId = ThreadId.make("thread:asker-auto");
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make("asker:auto"),
              threadId: askerId,
              projectId,
              title: "Asker",
              modelSelection,
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const belowInput = launchInput({
              command: "launch:below-asker",
              thread: "thread:below-asker",
              message: "Start",
              workspace: { type: "worktree", baseRef: "main", branch: "feature/below-asker" },
            });
            const below = yield* launches.launch({
              ...belowInput,
              initialMessage: { ...belowInput.initialMessage!, senderThreadId: askerId },
              createdBy: "agent",
              creationSource: "mcp",
            });
            assert.equal((yield* preparationSettled(below.threadId)).runs[0]?.status, "failed");
            assert.equal(yield* readRan, "");

            // Full-access link runs both the approved layout command and setup script.
            const full = yield* launches.launch({
              ...launchInput({
                command: "launch:full",
                thread: "thread:full",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/full" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "full-access",
              },
            });
            const fullSettled = yield* preparationSettled(full.threadId);
            assert.equal(fullSettled.runs[0]?.status, "starting");
            assert.equal(yield* readRan, "create\n");
            assert.equal(fixture.setupCalls.length, 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("a plain worktree checkout skips project setup scripts for links below full access", () =>
  withGitRepo("launch-plain-setup-auth-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const limited = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-limited",
          thread: "thread:plain-limited",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-limited" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      });
      assert.equal((yield* preparationSettled(limited.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 0);

      const full = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-full",
          thread: "thread:plain-full",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-full" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "full-access",
        },
      });
      assert.equal((yield* preparationSettled(full.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 1);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "cancels tracked worktree setup before provider work is released and cleans up the worktree",
  () =>
    withGitRepo("launch-cancel-setup-", ({ repo, git }) =>
      Effect.gen(function* () {
        const setupEntered = yield* Deferred.make<void>();
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          runSetup: () =>
            Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const input = launchInput({
            command: "command:launch:cancel-setup",
            thread: "thread:cancel-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          });
          const launched = yield* launches.launch(input);
          yield* Deferred.await(setupEntered);
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
          assert.isTrue(yield* tracker.cancel(launched.threadId));
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
          const projection = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(projection.runs[0]?.status, "failed");
          assert.isNull(projection.thread.worktreePath);
          assert.isEmpty(
            yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)),
          );
          assert.notInclude(yield* git.listLocalBranchNames(repo), "generated-branch");
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live.each([
  // The agent already works in the worktree, so its packages must still finish installing.
  {
    name: "leaves a background setup script running",
    holdsAgent: false,
    expected: { phase: "done", script: "done", keepsWorktree: true },
  },
  {
    name: "cancels a setup script the agent waits for",
    holdsAgent: true,
    expected: { phase: "cancelled", script: "skipped", keepsWorktree: false },
  },
])("Stop $name", ({ holdsAgent, expected }) =>
  withGitRepo("launch-stop-setup-", ({ repo }) =>
    Effect.gen(function* () {
      const scriptStarted = yield* Deferred.make<void>();
      const scriptExited = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: ({ worktreePath }) =>
          Effect.succeed({
            status: "started" as const,
            scriptId: "install",
            scriptName: "Install",
            scriptCommand: "npm install",
            terminalId: "setup-install",
            cwd: worktreePath,
            async: !holdsAgent,
            completion: Deferred.succeed(scriptStarted, undefined).pipe(
              Effect.andThen(Deferred.await(scriptExited)),
              Effect.as({ exitCode: 0, durationMs: 0 }),
            ),
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { threadId, projection } = yield* launches.launch(
          launchInput({
            command: "command:launch:stop-setup",
            thread: "thread:stop-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* Deferred.await(scriptStarted);
        if (!holdsAgent) {
          assert.equal((yield* preparationSettled(threadId)).runs[0]?.status, "starting");
        }
        yield* threads.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:stop-setup"),
          threadId,
          runId: projection.runs[0]!.id,
        });
        yield* threads.streamStoredEventsFrom({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              (event.payload.status === "interrupted" || event.payload.status === "cancelled"),
          ),
          Stream.runHead,
        );
        if (!holdsAgent) yield* Deferred.succeed(scriptExited, undefined);
        const setup = yield* tracker.stream({ threadId }).pipe(
          Stream.filter((snapshot) => snapshot !== null && snapshot.phase !== "running"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        yield* tracker.awaitWorkspaceRelease(threadId);
        const { thread } = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(
          {
            phase: setup!.phase,
            script: setup!.stages.find((stage) => stage.id === "setup-script")!.status,
            keepsWorktree: thread.worktreePath !== null,
          },
          expected,
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("refuses a new worktree whose explicit branch already exists", () =>
  withGitRepo("launch-branch-exists-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const temporaryBranch = "t3code/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
      const command = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "launch-test", cwd: repo, args });
      yield* command(["branch", "feature/idle"]);
      yield* command(["branch", temporaryBranch]);
      yield* command(["tag", "refs/heads/feature/tagged"]);
      yield* command(["worktree", "add", "-b", "feature/taken", `${tmp}/taken`]);

      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const check = (branch: string, baseRef = "main") =>
          launches
            .checkWorktreeBase({
              projectId,
              workspaceStrategy: { type: "worktree", baseRef, branch },
            })
            .pipe(
              Effect.match({
                onSuccess: () => [branch, "accepted"],
                onFailure: (error) => [branch, error._tag],
              }),
            );
        assert.deepEqual(
          yield* Effect.forEach(
            ["feature/idle", "feature/taken", temporaryBranch, "feature/fresh", "feature/tagged"],
            (branch) => check(branch),
          ),
          [
            ["feature/idle", "ThreadLaunchBranchExistsError"],
            ["feature/taken", "ThreadLaunchBranchExistsError"],
            [temporaryBranch, "ThreadLaunchBranchExistsError"],
            ["feature/fresh", "accepted"],
            ["feature/tagged", "accepted"],
          ],
        );
        assert.deepEqual(yield* check("feature/taken", ":/initial"), [
          "feature/taken",
          "ThreadLaunchBranchExistsError",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("leaves delegated tasks out of the top-level project list", () =>
  withGitRepo("launch-list-filter-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const parent = yield* launches.launch(
        launchInput({
          command: "command:list:parent",
          thread: "thread:list-parent",
          message: "Hi",
        }),
      );
      const firstRun = (yield* threads.getThreadProjection(parent.threadId)).runs[0]!;
      yield* threads.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("command:list:delegate"),
        parentThreadId: parent.threadId,
        parentRunId: firstRun.id,
        parentNodeId: firstRun.rootNodeId!,
        task: "Subtask",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const listed = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
      assert.deepEqual(
        listed.map((row) => row.id),
        [parent.threadId],
      );
    }).pipe(Effect.provide(fixture.layer));
  }),
);

function seedWorkspaceGroupProject(
  workspaceRoot: string,
  workspace: ThreadWorkspaceRevision,
  eventId: string,
) {
  return Effect.gen(function* () {
    const store = yield* ProjectStore.ProjectStoreV2;
    const now = "2026-06-20T00:00:00.000Z";
    yield* store.apply({
      sequence: 1,
      eventId: EventId.make(eventId),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: now,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Project",
        workspaceRoot,
        defaultModelSelection: modelSelection,
        scripts: [],
        createdAt: now,
        updatedAt: now,
        workspaceConfig: {
          version: 1,
          primaryRootId: workspace.primaryRootId,
          roots: workspace.bindings.map((binding) => ({
            id: binding.rootId,
            alias: binding.alias,
            description: binding.description,
            sourcePath: binding.sourcePathAtBind,
            accessIntent: binding.accessIntent,
            defaultSelected: true,
          })),
        },
      },
    });
  });
}

it.live("queues the first message during blocking worktree setup and starts it on release", () =>
  withGitRepo("launch-empty-queue-", ({ repo }) =>
    Effect.gen(function* () {
      const setupStarted = yield* Deferred.make<void>();
      const finishSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: ({ worktreePath }) =>
          Effect.succeed({
            status: "started",
            scriptId: "prepare",
            scriptName: "Prepare",
            scriptCommand: "node setup.cjs",
            terminalId: "prepare-terminal",
            cwd: worktreePath,
            async: false,
            completion: Deferred.succeed(setupStarted, undefined).pipe(
              Effect.andThen(Deferred.await(finishSetup)),
              Effect.as({ exitCode: 0, durationMs: 0 }),
            ),
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { threadId } = yield* launches.launch({
          ...launchInput({
            command: "command:launch:empty-worktree",
            thread: "thread:launch:empty-worktree",
            workspace: { type: "worktree", baseRef: "main" },
          }),
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* Deferred.await(setupStarted);
        const sent = yield* threads.sendToThread({
          commandId: CommandId.make("command:launch:empty-worktree:during-setup"),
          projectId,
          threadId,
          messageId: MessageId.make("message:launch:empty-worktree:during-setup"),
          text: "Use the files prepared by setup",
          attachments: [],
          mode: "queue",
          createdBy: "agent",
          creationSource: "mcp",
        });
        assert.equal(sent.delivery, "queued");
        const queuedRun = (yield* threads.getThreadProjection(threadId)).runs[0];
        assert.equal(queuedRun?.status, "queued");

        const started = yield* threads
          .streamStoredEventsFrom({
            threadId,
            afterSequence: 0,
            eventType: "run.updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.id === queuedRun?.id &&
                stored.event.payload.status === "starting",
            ),
            Stream.runHead,
            Effect.forkChild,
          );
        yield* Deferred.succeed(finishSetup, undefined);
        assert.isTrue(Option.isSome(yield* Fiber.join(started)));
        assert.equal((yield* threads.getThreadProjection(threadId)).runs[0]?.status, "starting");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("holds a message queued during empty worktree launch when blocking setup fails", () =>
  withGitRepo("launch-empty-queue-fail-", ({ repo }) =>
    Effect.gen(function* () {
      const setupStarted = yield* Deferred.make<void>();
      const failSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: ({ worktreePath }) =>
          Effect.succeed({
            status: "started",
            scriptId: "prepare",
            scriptName: "Prepare",
            scriptCommand: "node setup.cjs",
            terminalId: "prepare-terminal",
            cwd: worktreePath,
            async: false,
            completion: Deferred.succeed(setupStarted, undefined).pipe(
              Effect.andThen(Deferred.await(failSetup)),
              Effect.as({ exitCode: 1, durationMs: 0 }),
            ),
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { threadId } = yield* launches.launch({
          ...launchInput({
            command: "command:launch:empty-worktree-blocking-fail",
            thread: "thread:launch:empty-worktree-blocking-fail",
            workspace: { type: "worktree", baseRef: "main" },
          }),
          createdBy: "user",
          creationSource: "web",
        });
        yield* Deferred.await(setupStarted);
        const sent = yield* threads.sendToThread({
          commandId: CommandId.make("command:launch:empty-worktree-blocking-fail:send"),
          projectId,
          threadId,
          messageId: MessageId.make("message:launch:empty-worktree-blocking-fail:send"),
          text: "Wait for setup",
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "web",
        });
        assert.equal(sent.delivery, "queued");
        const queuedRunId = (yield* threads.getThreadProjection(threadId)).runs[0]!.id;
        const held = yield* threads
          .streamStoredEventsFrom({
            threadId,
            afterSequence: 0,
            eventType: "run.updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.id === queuedRunId &&
                stored.event.payload.queueHeld === true,
            ),
            Stream.runHead,
            Effect.forkChild,
          );
        yield* Deferred.succeed(failSetup, undefined);
        assert.isTrue(Option.isSome(yield* Fiber.join(held)));
        const after = yield* threads.getThreadProjection(threadId);
        assert.equal(after.runs[0]?.status, "queued");
        assert.isTrue(after.runs[0]?.queueHeld);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "keeps a message queued during blocking worktree setup out of the project checkout after cancellation",
  () =>
    withGitRepo("launch-empty-queue-cancel-", ({ repo, git }) =>
      Effect.gen(function* () {
        const setupStarted = yield* Deferred.make<void>();
        const finishSetup = yield* Deferred.make<void>();
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          runSetup: ({ worktreePath }) =>
            Effect.succeed({
              status: "started",
              scriptId: "prepare",
              scriptName: "Prepare",
              scriptCommand: "node setup.cjs",
              terminalId: "prepare-terminal",
              cwd: worktreePath,
              async: false,
              completion: Deferred.succeed(setupStarted, undefined).pipe(
                Effect.andThen(Deferred.await(finishSetup)),
                Effect.as({ exitCode: 0, durationMs: 0 }),
              ),
            }),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const { threadId } = yield* launches.launch({
            ...launchInput({
              command: "command:launch:empty-worktree-blocking-cancel",
              thread: "thread:launch:empty-worktree-blocking-cancel",
              workspace: { type: "worktree", baseRef: "main" },
            }),
            createdBy: "user",
            creationSource: "web",
          });
          yield* Deferred.await(setupStarted);
          const duringSetup = yield* threads.getThreadProjection(threadId);
          assert.isString(duringSetup.thread.worktreePath);

          const sent = yield* threads.sendToThread({
            commandId: CommandId.make("command:launch:empty-worktree-blocking-cancel:send"),
            projectId,
            threadId,
            messageId: MessageId.make("message:launch:empty-worktree-blocking-cancel:send"),
            text: "Do not start in the project checkout",
            attachments: [],
            mode: "queue",
            createdBy: "user",
            creationSource: "web",
          });
          assert.equal(sent.delivery, "queued");
          const queuedRunId = (yield* threads.getThreadProjection(threadId)).runs[0]!.id;

          const drainedOrStarted = yield* threads
            .streamStoredEventsFrom({ threadId, afterSequence: 0, eventType: "run.updated" })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "run.updated" &&
                  stored.event.payload.id === queuedRunId &&
                  (stored.event.payload.queueHeld === true ||
                    stored.event.payload.status !== "queued"),
              ),
              Stream.runHead,
              Effect.forkChild,
            );
          assert.isTrue(yield* tracker.cancel(threadId));
          yield* tracker.awaitWorkspaceRelease(threadId);
          const event = Option.getOrThrow(yield* Fiber.join(drainedOrStarted));
          assert.equal(event.event.type, "run.updated");
          if (event.event.type !== "run.updated") return assert.fail("Expected run.updated.");
          assert.equal(event.event.payload.status, "queued");
          assert.isTrue(event.event.payload.queueHeld);

          const after = yield* threads.getThreadProjection(threadId);
          assert.isNull(after.thread.worktreePath);
          assert.equal(after.runs[0]?.status, "queued");
          assert.isTrue(after.runs[0]?.queueHeld);
          assert.isNull(after.runs[0]?.startedAt);
          assert.notInclude(yield* git.listLocalBranchNames(repo), "generated-branch");
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live(
  "releases the workspace hold for a workspace-group thread before async setup completes",
  () =>
    withGitRepo("launch-group-async-release-", ({ repo }) =>
      Effect.gen(function* () {
        const finishAsyncSetup = yield* Deferred.make<void>();
        const workspace = workspaceFixture({ projectId });
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          prepareWorkspace: () =>
            Effect.succeed({
              workspace,
              completion: Deferred.await(finishAsyncSetup),
              cancel: Effect.void,
            }),
        });
        yield* Effect.gen(function* () {
          yield* seedWorkspaceGroupProject(repo, workspace, "project:group-async-release");
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const launched = yield* launches.launch(
            launchInput({
              command: "launch:group-async-release",
              thread: "thread:group-async-release",
              message: "First turn",
              workspace: { type: "worktree", baseRef: "main" },
            }),
          );
          yield* threads
            .streamStoredEventsFrom({
              threadId: launched.threadId,
              afterSequence: 0,
              eventType: "run.updated",
            })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "run.updated" && stored.event.payload.status === "starting",
              ),
              Stream.runHead,
            );
          yield* tracker.awaitWorkspaceRelease(launched.threadId);
          assert.isFalse(yield* tracker.workspaceIsHeld(launched.threadId));
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");

          // Complete turn 1 while async setup is still pending, then send a follow-up turn.
          const sink = yield* EventSink.EventSinkV2;
          const turn1 = (yield* threads.getThreadProjection(launched.threadId)).runs[0]!;
          const now = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                id: EventId.make("event:group-async-release:complete-1"),
                threadId: launched.threadId,
                runId: turn1.id,
                ...(turn1.rootNodeId === null ? {} : { nodeId: turn1.rootNodeId }),
                providerInstanceId: turn1.providerInstanceId,
                type: "run.updated",
                occurredAt: now,
                payload: { ...turn1, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });
          const followUp = yield* threads.sendToThread({
            commandId: CommandId.make("command:group-async-release:follow-up"),
            projectId,
            threadId: launched.threadId,
            messageId: MessageId.make("message:group-async-release:follow-up"),
            text: "Follow up while async setup is still running",
            attachments: [],
            mode: "auto",
            createdBy: "user",
            creationSource: "web",
          });
          assert.equal(followUp.delivery, "started");
          const afterFollowUp = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(afterFollowUp.runs[1]?.status, "starting");

          yield* Deferred.succeed(finishAsyncSetup, undefined);
          yield* tracker.stream({ threadId: launched.threadId }).pipe(
            Stream.filter((snapshot) => snapshot?.phase === "done"),
            Stream.runHead,
          );
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live(
  "queues a message sent during empty workspace-group provisioning and drains it after binding",
  () =>
    withGitRepo("launch-group-empty-queue-", ({ repo }) =>
      Effect.gen(function* () {
        const prepareStarted = yield* Deferred.make<void>();
        const finishPrepare = yield* Deferred.make<void>();
        const workspace = workspaceFixture({ projectId });
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          prepareWorkspace: () =>
            Deferred.succeed(prepareStarted, undefined).pipe(
              Effect.andThen(Deferred.await(finishPrepare)),
              Effect.as({
                workspace,
                completion: Effect.void,
                cancel: Effect.void,
              }),
            ),
        });
        yield* Effect.gen(function* () {
          yield* seedWorkspaceGroupProject(repo, workspace, "project:group-empty-queue");
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const { threadId } = yield* launches.launch(
            launchInput({
              command: "launch:group-empty-queue",
              thread: "thread:group-empty-queue",
              workspace: { type: "worktree", baseRef: "main" },
            }),
          );
          yield* Deferred.await(prepareStarted);
          const sent = yield* threads.sendToThread({
            commandId: CommandId.make("command:group-empty-queue:send"),
            projectId,
            threadId,
            messageId: MessageId.make("message:group-empty-queue:send"),
            text: "Start once group workspace is bound",
            attachments: [],
            mode: "auto",
            createdBy: "user",
            creationSource: "web",
          });
          assert.equal(sent.delivery, "queued");
          const queuedRunId = (yield* threads.getThreadProjection(threadId)).runs[0]!.id;

          const started = yield* threads
            .streamStoredEventsFrom({
              threadId,
              afterSequence: 0,
              eventType: "run.updated",
            })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "run.updated" &&
                  stored.event.payload.id === queuedRunId &&
                  stored.event.payload.status === "starting",
              ),
              Stream.runHead,
              Effect.forkChild,
            );
          yield* Deferred.succeed(finishPrepare, undefined);
          assert.isTrue(Option.isSome(yield* Fiber.join(started)));

          const after = yield* threads.getThreadProjection(threadId);
          assert.equal(after.thread.workspace?.id, workspace.id);
          assert.equal(after.runs[0]?.status, "starting");
          assert.equal(after.runs[0]?.workspaceRevisionId, workspace.id);
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live("releases the workspace hold before workspace-group async setup completion finishes", () =>
  withGitRepo("launch-group-async-completion-", ({ repo }) =>
    Effect.gen(function* () {
      const completionGate = yield* Deferred.make<void>();
      const workspace = workspaceFixture({ projectId });
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        prepareWorkspace: () =>
          Effect.succeed({
            workspace,
            completion: Deferred.await(completionGate),
            cancel: Effect.void,
          }),
      });
      yield* Effect.gen(function* () {
        yield* seedWorkspaceGroupProject(repo, workspace, "project:group-async-completion");
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const launched = yield* launches.launch(
          launchInput({
            command: "launch:group-async-completion",
            thread: "thread:group-async-completion",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* tracker.stream({ threadId: launched.threadId }).pipe(
          Stream.filter(
            (snapshot) =>
              snapshot?.stages.some((stage) => stage.id === "agent" && stage.status === "done") ===
              true,
          ),
          Stream.runHead,
        );
        assert.equal(yield* tracker.workspaceIsHeld(launched.threadId), false);
        assert.equal(
          (yield* threads.getThreadProjection(launched.threadId)).runs[0]?.status,
          "starting",
        );
        yield* Deferred.succeed(completionGate, undefined);
        const settled = yield* tracker.stream({ threadId: launched.threadId }).pipe(
          Stream.filter((snapshot) => snapshot?.phase === "done"),
          Stream.runHead,
        );
        assert.equal(Option.isSome(settled), true);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "rejects dispatches after an empty workspace-group launch fails with no run, then recovers on workspace move",
  () =>
    withGitRepo("launch-group-empty-fail-", ({ repo }) =>
      Effect.gen(function* () {
        const workspace = workspaceFixture({ projectId });
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          prepareWorkspace: () =>
            Effect.fail(
              new GitCommandError({
                operation: "worktreeAdd",
                command: "git worktree add",
                cwd: repo,
                detail: "worktree setup failed",
              }),
            ),
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const movedWorktreePath = yield* fs.makeTempDirectoryScoped();
            yield* seedWorkspaceGroupProject(repo, workspace, "project:group-empty-fail");
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const threads = yield* ThreadManagement.ThreadManagementService;
            const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
            const launched = yield* launches.launch(
              launchInput({
                command: "launch:group-empty-fail",
                thread: "thread:group-empty-fail",
                workspace: { type: "worktree", baseRef: "main" },
              }),
            );
            yield* tracker.awaitWorkspaceRelease(launched.threadId);
            yield* tracker.stream({ threadId: launched.threadId }).pipe(
              Stream.filter((snapshot) => snapshot?.phase === "failed"),
              Stream.runHead,
            );
            assert.isNotNull(yield* tracker.workspaceFailure(launched.threadId));

            const sendFailure = yield* threads
              .sendToThread({
                commandId: CommandId.make("command:group-empty-fail:send-1"),
                projectId,
                threadId: launched.threadId,
                messageId: MessageId.make("message:group-empty-fail:send-1"),
                text: "Must be rejected",
                attachments: [],
                mode: "auto",
                createdBy: "user",
                creationSource: "web",
              })
              .pipe(Effect.result);
            assert.isTrue(Result.isFailure(sendFailure));
            if (Result.isFailure(sendFailure)) {
              assert.equal(sendFailure.failure._tag, "OrchestratorCommandRejectedError");
              if (sendFailure.failure._tag === "OrchestratorCommandRejectedError") {
                assert.match(String(sendFailure.failure.cause), /worktree could not be created/i);
              }
            }
            assert.isEmpty((yield* threads.getThreadProjection(launched.threadId)).runs);

            const resumeFailure = yield* threads
              .dispatch({
                type: "queue.resume",
                commandId: CommandId.make("command:group-empty-fail:resume"),
                threadId: launched.threadId,
              })
              .pipe(Effect.result);
            assert.isTrue(Result.isFailure(resumeFailure));
            if (Result.isFailure(resumeFailure)) {
              assert.equal(resumeFailure.failure._tag, "OrchestratorDispatchError");
              if (resumeFailure.failure._tag === "OrchestratorDispatchError") {
                assert.match(
                  String(resumeFailure.failure.cause),
                  /Retry worktree setup or choose a workspace/,
                );
              }
            }

            yield* threads.dispatch({
              type: "thread.workspace.move",
              commandId: CommandId.make("command:group-empty-fail:move"),
              threadId: launched.threadId,
              projectId,
              expectedProjectId: projectId,
              expectedWorktreePath: null,
              worktreePath: movedWorktreePath,
            });
            assert.isNull(yield* tracker.workspaceFailure(launched.threadId));

            const recovered = yield* threads.sendToThread({
              commandId: CommandId.make("command:group-empty-fail:send-2"),
              projectId,
              threadId: launched.threadId,
              messageId: MessageId.make("message:group-empty-fail:send-2"),
              text: "Start after move",
              attachments: [],
              mode: "auto",
              createdBy: "user",
              creationSource: "web",
            });
            assert.equal(recovered.delivery, "started");
            const after = yield* threads.getThreadProjection(launched.threadId);
            assert.lengthOf(after.runs, 1);
            assert.equal(after.runs[0]?.status, "starting");
          }).pipe(Effect.provide(fixture.layer)),
        );
      }),
    ),
);

it.live("keeps async worktree setup running when the released run is stopped", () =>
  withGitRepo("launch-stop-after-release-", ({ repo }) =>
    Effect.gen(function* () {
      const finishGroupAsyncSetup = yield* Deferred.make<void>();
      let cancelGroupCount = 0;
      const workspace = workspaceFixture({ projectId });
      const groupFixture = makeLaunchFixture({
        workspaceRoot: repo,
        prepareWorkspace: () =>
          Effect.succeed({
            workspace,
            completion: Deferred.await(finishGroupAsyncSetup),
            cancel: Effect.sync(() => {
              cancelGroupCount += 1;
            }),
          }),
      });
      yield* Effect.gen(function* () {
        yield* seedWorkspaceGroupProject(repo, workspace, "project:group-stop-after-release");
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const launched = yield* launches.launch(
          launchInput({
            command: "launch:group-stop-after-release",
            thread: "thread:group-stop-after-release",
            message: "First turn",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* threads
          .streamStoredEventsFrom({
            threadId: launched.threadId,
            afterSequence: 0,
            eventType: "run.updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" && stored.event.payload.status === "starting",
            ),
            Stream.runHead,
          );
        yield* tracker.awaitWorkspaceRelease(launched.threadId);
        yield* threads.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop:group-stop-after-release"),
          threadId: launched.threadId,
        });
        yield* threads
          .streamStoredEventsFrom({
            threadId: launched.threadId,
            afterSequence: 0,
            eventType: "run.updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                (stored.event.payload.status === "interrupted" ||
                  stored.event.payload.status === "cancelled"),
            ),
            Stream.runHead,
          );
        assert.equal(cancelGroupCount, 0);
        assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");

        yield* Deferred.succeed(finishGroupAsyncSetup, undefined);
        const settled = yield* tracker.stream({ threadId: launched.threadId }).pipe(
          Stream.filter((snapshot) => snapshot?.phase === "done"),
          Stream.runHead,
        );
        assert.equal(Option.getOrNull(settled)?.phase, "done");
        assert.equal(cancelGroupCount, 0);
      }).pipe(Effect.provide(groupFixture.layer));

      const finishSingleAsyncSetup = yield* Deferred.make<{
        exitCode: number | null;
        durationMs: number;
      }>();
      const singleFixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: ({ worktreePath }) =>
          Effect.succeed({
            status: "started" as const,
            async: true,
            scriptId: "setup",
            scriptName: "Setup",
            scriptCommand: "vp install",
            terminalId: "setup-async-stop",
            cwd: worktreePath,
            completion: Deferred.await(finishSingleAsyncSetup),
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const launched = yield* launches.launch(
          launchInput({
            command: "launch:single-stop-after-release",
            thread: "thread:single-stop-after-release",
            message: "Start during async setup",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* tracker.stream({ threadId: launched.threadId }).pipe(
          Stream.filter(
            (snapshot) =>
              snapshot?.stages.some((stage) => stage.id === "agent" && stage.status === "done") ===
              true,
          ),
          Stream.runHead,
        );
        yield* tracker.awaitWorkspaceRelease(launched.threadId);
        yield* threads.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop:single-stop-after-release"),
          threadId: launched.threadId,
        });
        yield* threads
          .streamStoredEventsFrom({
            threadId: launched.threadId,
            afterSequence: 0,
            eventType: "run.updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                (stored.event.payload.status === "interrupted" ||
                  stored.event.payload.status === "cancelled"),
            ),
            Stream.runHead,
          );
        assert.equal(singleFixture.closedTerminals.length, 0);
        assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");

        yield* Deferred.succeed(finishSingleAsyncSetup, { exitCode: 0, durationMs: 1 });
        const settled = yield* tracker.stream({ threadId: launched.threadId }).pipe(
          Stream.filter((snapshot) => snapshot?.phase === "done"),
          Stream.runHead,
        );
        assert.equal(Option.getOrNull(settled)?.phase, "done");
        assert.equal(
          Option.getOrNull(settled)?.stages.find((stage) => stage.id === "setup-script")?.status,
          "done",
        );
        assert.equal(singleFixture.closedTerminals.length, 0);
      }).pipe(Effect.provide(singleFixture.layer));
    }),
  ),
);

it.live(
  "a worktree child of a root thread with more than 8 discovered repositories skips a broken one",
  () =>
    withGitRepo("launch-child-broken-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const count = 9;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: count }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        // Make one auto-discovered nested repository unable to create a worktree.
        yield* fs.writeFileString(path.join(repositories.at(-1)!, ".git", "worktrees"), "");
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-broken-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const taskFolders = yield* TaskFolders.TaskFolders;
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, taskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const childRepositories = yield* launches.childWorktreeRepositories({
              projectId,
              parentWorktreePath: null,
            });
            const launched = yield* launches.launch({
              ...launchInput({
                command: "launch:child-broken",
                thread: "thread:child-broken",
                message: "Start",
                workspace: {
                  type: "worktree",
                  baseRef: "HEAD",
                  // As delegate_task passes them for a parent at the project root.
                  ...(childRepositories === undefined
                    ? {}
                    : { repositories: childRepositories, discoveredOptional: true }),
                },
              }),
              createdBy: "agent",
              creationSource: "mcp",
            });
            const settled = yield* preparationSettled(launched.threadId);
            assert.equal(settled.runs[0]?.status, "starting");
            const worktreePath = settled.thread.worktreePath;
            assert(worktreePath !== null);
            const createdFolder = yield* taskFolders.find(worktreePath);
            assert.lengthOf(createdFolder?.repositories ?? [], count - 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("a chosen thread or task title names the branch without asking a model", () =>
  withGitRepo("launch-title-branch-", ({ repo }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const workspace = { type: "worktree", baseRef: "main" } as const;
      const launch = Effect.fnUntraced(function* (name: string, title: string) {
        const launched = yield* launches.launch({
          ...launchInput({
            command: `command:launch:${name}`,
            thread: `thread:${name}`,
            message: "Fix the login redirect",
            workspace,
          }),
          title,
          titleRenamed: true,
        });
        return yield* preparationSettled(launched.threadId);
      });
      const parent = yield* launch("first", "Expired sessions");
      assert.equal(parent.thread.branch, "lg/expired-sessions");
      assert.equal(
        (yield* launch("second", "Expired sessions")).thread.branch,
        "lg/expired-sessions-1",
      );
      // The start of the prompt was not chosen, so the model still names it.
      assert.equal((yield* launch("prompt", "Fix the login")).thread.branch, "generated-branch");

      const delegate = Effect.fnUntraced(function* (name: string, title?: string) {
        const run = parent.runs[0]!;
        const commandId = CommandId.make(`command:delegate:${name}`);
        const { storedEvents } = yield* threads.dispatch({
          type: "delegated_task.request",
          commandId,
          parentThreadId: parent.thread.id,
          parentRunId: run.id,
          parentNodeId: run.rootNodeId!,
          task: "Check how long a session lasts",
          ...(title === undefined ? {} : { title }),
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: workspace,
          createdBy: "agent",
          creationSource: "mcp",
        });
        const child = storedEvents.flatMap(({ event }) =>
          event.type === "run.created" ? [event.payload] : [],
        )[0]!;
        yield* launches.prepareRun({ commandId, threadId: child.threadId, runId: child.id });
        return (yield* preparationSettled(child.threadId)).thread.branch;
      });
      assert.equal(yield* delegate("titled", "Session length"), "lg/session-length");
      assert.equal(yield* delegate("untitled"), "generated-branch-1");
    }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer)),
  ),
);

it.live(
  "keeps worktree isolation for neutral-root multi-repo projects launched via resolveClientWorkspaceStrategy",
  () =>
    withGitRepo("launch-multirepo-a-", ({ repo: repoA }) =>
      withGitRepo("launch-multirepo-b-", ({ repo: repoB }) =>
        Effect.gen(function* () {
          const projects = yield* ProjectService.ProjectService;
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const fs = yield* FileSystem.FileSystem;

          const multiProject = yield* projects.create({
            commandId: CommandId.make("command:create-multi-worktree"),
            projectId: ProjectId.make("project:multi-worktree"),
            title: TrimmedNonEmptyString.make("repo-a + repo-b"),
            workspaceRoot: repoA,
            workspaceConfig: {
              roots: [
                {
                  id: WorkspaceRootId.make("root-a"),
                  alias: TrimmedNonEmptyString.make("repo-a"),
                  sourcePath: TrimmedNonEmptyString.make(repoA),
                  description: "",
                  defaultSelected: true,
                  accessIntent: "write",
                },
                {
                  id: WorkspaceRootId.make("root-b"),
                  alias: TrimmedNonEmptyString.make("repo-b"),
                  sourcePath: TrimmedNonEmptyString.make(repoB),
                  description: "",
                  defaultSelected: true,
                  accessIntent: "write",
                },
              ],
            },
          });
          // Neutral directory is empty and not a Git repo.
          assert.deepEqual(yield* fs.readDirectory(multiProject.workspaceRoot), []);
          assert.isFalse(yield* launches.isNonGitProject(multiProject.id));

          // WebSocket client launch requests a worktree without a single baseRef.
          const resolvedStrategy = yield* launches.resolveClientWorkspaceStrategy({
            projectId: multiProject.id,
            workspaceStrategy: { type: "worktree" },
          });
          assert.equal(resolvedStrategy.type, "worktree");

          const git = yield* GitVcsDriver.GitVcsDriver;
          const store = yield* Comparison.makeComparisonStore;
          yield* git.execute({
            cwd: repoB,
            operation: "launch-test",
            args: ["commit", "--allow-empty", "-m", "distinct baseline"],
          });
          const pins: Array<{ path: string; commit: string }> = [];
          for (const cwd of [repoA, repoB]) {
            const commit = (yield* git.resolveCommit({ cwd, revision: "HEAD" })).commitSha;
            pins.push({ path: cwd, commit });
          }
          yield* store.insert(
            {
              projectId: multiProject.id,
              candidates: ["multi-worktree", "other"].map((id) => ({
                threadId: ThreadId.make(`thread:launch-${id}`),
                messageId: MessageId.make(`command:launch-${id}:message`),
                selection: modelSelection,
              })),
              task: "Update both repositories in isolated worktrees",
              branch: "main",
              startFromOrigin: false,
            },
            pins,
          );
          for (const cwd of [repoA, repoB]) {
            yield* git.execute({
              cwd,
              operation: "launch-test",
              args: ["commit", "--allow-empty", "-m", "advance"],
            });
          }
          const launched = yield* launches.launch({
            ...launchInput({
              command: "command:launch-multi-worktree",
              thread: "thread:launch-multi-worktree",
              message: "Update both repositories in isolated worktrees",
              workspace: resolvedStrategy,
            }),
            projectId: multiProject.id,
          });
          const settled = yield* preparationSettled(launched.threadId);
          const bindings = settled.thread.workspace?.bindings ?? [];
          assert.equal(bindings.length, 2);
          const realRepoA = yield* fs.realPath(repoA);
          const realRepoB = yield* fs.realPath(repoB);
          for (const binding of bindings) {
            const realExec = yield* fs.realPath(binding.executionPath);
            assert.notEqual(realExec, realRepoA);
            assert.notEqual(realExec, realRepoB);
            const expected = pins.find((pin) => pin.path === binding.sourcePathAtBind)?.commit;
            assert.equal(binding.launchBaseCommit, expected);
            assert.equal(
              (yield* git.resolveCommit({ cwd: realExec, revision: "HEAD" })).commitSha,
              expected,
            );
          }
          const unregistered = yield* launches.launch({
            ...launchInput({
              command: "command:unregistered",
              thread: "thread:unregistered",
              message: "Same pins without a comparison",
              workspace: { type: "worktree", baseRef: "main", pinnedCommits: pins },
            }),
            projectId: multiProject.id,
          });
          const refused = yield* preparationSettled(unregistered.threadId);
          assert.equal(refused.runs[0]?.status, "failed");
          assert.isTrue(
            refused.turnItems.some(
              (item) => item.type === "error" && item.failure.message.includes("main or master"),
            ),
          );
        }).pipe(
          Effect.provide(
            makeLaunchFixture({ workspaceRoot: repoA, realWorkspaceProvisioner: true }).layer,
          ),
        ),
      ),
    ),
);

it("failureDetail unwraps orchestration dispatch wrappers to expose the underlying cause", () => {
  const commandId = CommandId.make("mcp:launch:test:release");
  const threadId = ThreadId.make("mcp:launch:test");
  const busyMessage =
    "A repository is currently used by another task. Create an isolated worktree group or wait for that task to stop.";

  const withStringCause = new ThreadLaunch.ThreadLaunchError({
    operation: "release-run",
    commandId,
    projectId,
    threadId,
    cause: new Orchestrator.OrchestratorDispatchError({
      commandId,
      commandType: "prepared-run.release",
      cause: new RuntimePolicy.RuntimePolicyResolveError({
        projectId,
        providerInstanceId: modelSelection.instanceId,
        cause: busyMessage,
      }),
    }),
  });
  assert.equal(ThreadLaunch.failureDetail(withStringCause), `Failed to start run: ${busyMessage}`);
  assert.notInclude(ThreadLaunch.failureDetail(withStringCause), "release run");

  const withErrorCause = new ThreadLaunch.ThreadLaunchError({
    operation: "release-run",
    commandId,
    projectId,
    threadId,
    cause: new Orchestrator.OrchestratorDispatchError({
      commandId,
      commandType: "prepared-run.release",
      cause: new RuntimePolicy.RuntimePolicyResolveError({
        projectId,
        providerInstanceId: modelSelection.instanceId,
        cause: new Error(busyMessage),
      }),
    }),
  });
  assert.equal(ThreadLaunch.failureDetail(withErrorCause), `Failed to start run: ${busyMessage}`);
  assert.notInclude(ThreadLaunch.failureDetail(withErrorCause), "release run");

  const withoutCause = new ThreadLaunch.ThreadLaunchError({
    operation: "release-run",
    commandId,
    projectId,
    threadId,
    cause: new Orchestrator.OrchestratorDispatchError({
      commandId,
      commandType: "prepared-run.release",
    }),
  });
  const withoutCauseDetail = ThreadLaunch.failureDetail(withoutCause);
  assert.equal(
    withoutCauseDetail,
    `Failed to start run: Failed to dispatch orchestration command prepared-run.release (${commandId}).`,
  );
  assert.notInclude(withoutCauseDetail, "release run");

  const sqlCause = Object.assign(new Error("private-sql-param"), { errcode: 5 });
  const withSqlError = new ThreadLaunch.ThreadLaunchError({
    operation: "release-run",
    commandId,
    projectId,
    threadId,
    cause: new Orchestrator.OrchestratorDispatchError({
      commandId,
      commandType: "prepared-run.release",
      cause: toPersistenceSqlError("OrchestrationEventStore.append:query")(
        new SqlError({ reason: classifySqliteError(sqlCause) }),
      ),
    }),
  });
  const sqlDetail = ThreadLaunch.failureDetail(withSqlError);
  assert.include(sqlDetail, "SQLITE_BUSY");
  assert.notInclude(sqlDetail, "private-sql-param");

  const withWorkspaceError = new ThreadLaunch.ThreadLaunchError({
    operation: "provision-worktree",
    commandId,
    projectId,
    threadId,
    cause: new WorkspaceProvisioner.WorkspacePreparationError({
      threadId,
      detail: "repo-a: Base branch must be main.",
      cause: new Error("low-level git stderr"),
    }),
  });
  assert.equal(
    ThreadLaunch.failureDetail(withWorkspaceError),
    "Workspace preparation failed during provision worktree: repo-a: Base branch must be main.",
  );

  const directDispatchError = new Orchestrator.OrchestratorDispatchError({
    commandId,
    commandType: "prepared-run.release",
    cause: new RuntimePolicy.RuntimePolicyResolveError({
      projectId,
      providerInstanceId: modelSelection.instanceId,
      cause: busyMessage,
    }),
  });
  assert.equal(
    ThreadLaunch.failureDetail(directDispatchError),
    `Workspace preparation failed: ${busyMessage}`,
  );
});

it.live(
  "persists the unwrapped RuntimePolicyResolveError message when prepared-run.release fails",
  () =>
    withGitRepo("launch-release-cause-", ({ repo }) =>
      Effect.gen(function* () {
        const busyMessage =
          "A repository is currently used by another task. Create an isolated worktree group or wait for that task to stop.";
        const workspace = workspaceFixture({ projectId });
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          prepareWorkspace: () =>
            Effect.succeed({
              workspace,
              completion: Effect.void,
              cancel: Effect.void,
            }),
          wrapThreadManagement: (real) =>
            ThreadManagement.ThreadManagementService.of({
              ...real,
              dispatch: (command) =>
                command.type === "prepared-run.release"
                  ? Effect.fail(
                      new Orchestrator.OrchestratorDispatchError({
                        commandId: command.commandId,
                        commandType: command.type,
                        cause: new RuntimePolicy.RuntimePolicyResolveError({
                          projectId,
                          providerInstanceId: modelSelection.instanceId,
                          cause: new Error(busyMessage),
                        }),
                      }),
                    )
                  : real.dispatch(command),
            }),
        });

        yield* Effect.gen(function* () {
          yield* seedWorkspaceGroupProject(repo, workspace, "project:release-cause");
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const launched = yield* launches.launch(
            launchInput({
              command: "launch:release-cause",
              thread: "thread:release-cause",
              message: "Start",
              workspace: { type: "root" },
            }),
          );
          const settled = yield* preparationSettled(launched.threadId);
          assert.equal(settled.runs[0]?.status, "failed");
          const errorItem = settled.turnItems.find((item) => item.type === "error");
          assert.isDefined(errorItem);
          if (errorItem?.type === "error") {
            assert.equal(errorItem.failure.message, `Failed to start run: ${busyMessage}`);
            assert.notInclude(errorItem.failure.message, "release run");
            assert.notInclude(
              errorItem.failure.message,
              "Failed to dispatch orchestration command",
            );
          }
          const prepItem = settled.turnItems.find(
            (item) => item.type === "command_execution" && item.input === "Preparing workspace",
          );
          assert.isDefined(prepItem);
          if (prepItem?.type === "command_execution") {
            assert.equal(prepItem.output, `Failed to start run: ${busyMessage}`);
            assert.notInclude(prepItem.output, "release run");
          }
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live(
  "forks into a new worktree even when the source thread's worktree directory and branch were already cleaned up",
  () =>
    withGitRepo("launch-fork-missing-source-", ({ repo, git }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const mainSha = (yield* git.execute({
          operation: "launch-test",
          cwd: repo,
          args: ["rev-parse", "HEAD"],
        })).stdout.trim();
        const fixture = makeLaunchFixture({ workspaceRoot: repo });

        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const sink = yield* EventSink.EventSinkV2;

          // Launch a source thread in a managed worktree, commit work on its branch, and mark turn 1 completed.
          const source = yield* launches.launch(
            launchInput({
              command: "command:launch:fork-source",
              thread: "thread:fork-source",
              message: "Work on feature branch",
              workspace: { type: "worktree", baseRef: "main", branch: "feature/source-cleaned" },
            }),
          );
          const sourceSettled = yield* preparationSettled(source.threadId);
          const sourceWorktree = sourceSettled.thread.worktreePath!;
          assert.isNotNull(sourceWorktree);
          yield* fs.writeFileString(path.join(sourceWorktree, "work.txt"), "source branch commit");
          yield* git.execute({ operation: "launch-test", cwd: sourceWorktree, args: ["add", "."] });
          yield* git.execute({
            operation: "launch-test",
            cwd: sourceWorktree,
            args: ["commit", "-m", "source work"],
          });
          const sourceSha = (yield* git.execute({
            operation: "launch-test",
            cwd: sourceWorktree,
            args: ["rev-parse", "HEAD"],
          })).stdout.trim();
          const turn1 = sourceSettled.runs[0]!;
          const now = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                id: EventId.make("event:fork-source:complete-1"),
                threadId: source.threadId,
                runId: turn1.id,
                ...(turn1.rootNodeId === null ? {} : { nodeId: turn1.rootNodeId }),
                providerInstanceId: turn1.providerInstanceId,
                type: "run.updated",
                occurredAt: now,
                payload: { ...turn1, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });

          // Simulate cleanup removing the source worktree while the local branch still exists.
          yield* git.removeWorktree({ cwd: repo, path: sourceWorktree, force: true });
          assert.isFalse(yield* fs.exists(sourceWorktree));

          const forkFromBranch = yield* launches.launch({
            commandId: CommandId.make("command:launch:fork-from-branch"),
            projectId,
            threadId: ThreadId.make("thread:fork-from-branch"),
            title: "Fork from surviving branch",
            forkFrom: { threadId: source.threadId, runId: turn1.id, carryChanges: true },
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: {
              type: "worktree",
              baseRef: "feature/source-cleaned",
              startFromOrigin: false,
            },
            createdBy: "user",
            creationSource: "web",
          });
          const forkBranchPath = forkFromBranch.projection.thread.worktreePath;
          assert.isNotNull(forkBranchPath);
          assert.equal(
            (yield* git.execute({
              operation: "launch-test",
              cwd: forkBranchPath!,
              args: ["rev-parse", "HEAD"],
            })).stdout.trim(),
            sourceSha,
          );

          // Now also delete the local source branch and switch the main repo to an unrelated branch.
          yield* git.deleteLocalBranch({
            cwd: repo,
            refName: "feature/source-cleaned",
            force: true,
          });
          yield* git.execute({
            operation: "launch-test",
            cwd: repo,
            args: ["checkout", "-b", "unrelated/checked-out"],
          });
          yield* fs.writeFileString(path.join(repo, "unrelated.txt"), "noise");
          yield* git.execute({ operation: "launch-test", cwd: repo, args: ["add", "."] });
          yield* git.execute({
            operation: "launch-test",
            cwd: repo,
            args: ["commit", "-m", "unrelated"],
          });

          const forkFromDefault = yield* launches.launch({
            commandId: CommandId.make("command:launch:fork-from-default"),
            projectId,
            threadId: ThreadId.make("thread:fork-from-default"),
            title: "Fork from default branch",
            forkFrom: { threadId: source.threadId, runId: turn1.id, carryChanges: true },
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: {
              type: "worktree",
              // Client passing an unrelated branch or startFromOrigin=true must not hijack fallback.
              baseRef: "unrelated/checked-out",
              startFromOrigin: true,
            },
            createdBy: "user",
            creationSource: "web",
          });
          const forkDefaultPath = forkFromDefault.projection.thread.worktreePath;
          assert.isNotNull(forkDefaultPath);
          assert.equal(
            (yield* git.execute({
              operation: "launch-test",
              cwd: forkDefaultPath!,
              args: ["rev-parse", "HEAD"],
            })).stdout.trim(),
            mainSha,
          );
          const reloaded = yield* threads.getThreadShell(forkFromDefault.threadId);
          assert.equal(reloaded?.worktreePath, forkDefaultPath);

          // When storage cleanup removed a detached worktree via removeKeepingHead, forking
          // inherits that saved commit ahead of the stale thread branch and keeps the ref intact.
          const detachedSource = yield* launches.launch(
            launchInput({
              command: "command:launch:fork-detached-source",
              thread: "thread:fork-detached-source",
              message: "Work on detached checkout",
              workspace: { type: "worktree", baseRef: "main", branch: "feature/source-detached" },
            }),
          );
          const detachedSettled = yield* preparationSettled(detachedSource.threadId);
          const detachedWorktree = detachedSettled.thread.worktreePath!;
          yield* git.execute({
            operation: "launch-test",
            cwd: detachedWorktree,
            args: ["checkout", "--detach", "HEAD"],
          });
          yield* fs.writeFileString(path.join(detachedWorktree, "detached.txt"), "saved-head");
          yield* git.execute({
            operation: "launch-test",
            cwd: detachedWorktree,
            args: ["add", "."],
          });
          yield* git.execute({
            operation: "launch-test",
            cwd: detachedWorktree,
            args: ["commit", "-m", "detached work"],
          });
          const detachedSha = (yield* git.execute({
            operation: "launch-test",
            cwd: detachedWorktree,
            args: ["rev-parse", "HEAD"],
          })).stdout.trim();
          const detachedTurn = detachedSettled.runs[0]!;
          yield* sink.write({
            events: [
              {
                id: EventId.make("event:fork-detached-source:complete-1"),
                threadId: detachedSource.threadId,
                runId: detachedTurn.id,
                ...(detachedTurn.rootNodeId === null ? {} : { nodeId: detachedTurn.rootNodeId }),
                providerInstanceId: detachedTurn.providerInstanceId,
                type: "run.updated",
                occurredAt: now,
                payload: { ...detachedTurn, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });
          yield* git.removeKeepingHead(
            { path: detachedWorktree, branch: "feature/source-detached" },
            git.removeWorktree({ cwd: repo, path: detachedWorktree, force: true }),
          );
          assert.isFalse(yield* fs.exists(detachedWorktree));

          const forkFromSavedHead = yield* launches.launch({
            commandId: CommandId.make("command:launch:fork-from-saved-head"),
            projectId,
            threadId: ThreadId.make("thread:fork-from-saved-head"),
            title: "Fork from saved detached head",
            forkFrom: {
              threadId: detachedSource.threadId,
              runId: detachedTurn.id,
              carryChanges: true,
            },
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: {
              type: "worktree",
              baseRef: "feature/source-detached",
              startFromOrigin: false,
            },
            createdBy: "user",
            creationSource: "web",
          });
          const forkSavedHeadPath = forkFromSavedHead.projection.thread.worktreePath!;
          assert.equal(
            (yield* git.execute({
              operation: "launch-test",
              cwd: forkSavedHeadPath,
              args: ["rev-parse", "HEAD"],
            })).stdout.trim(),
            detachedSha,
          );
          assert.isNotNull(yield* git.findSavedWorktreeHead({ cwd: repo, path: detachedWorktree }));
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live(
  "lets parallel shared-read children start on a shared checkout while write children block",
  () =>
    withGitRepo("launch-shared-read-", ({ repo, git }) =>
      Effect.gen(function* () {
        const busyMessage =
          "A repository is currently used by another task. Create an isolated worktree group or wait for that task to stop.";
        interface TurnGate {
          readonly entered: Deferred.Deferred<void>;
          readonly release: Deferred.Deferred<void>;
        }
        const gates = yield* Ref.make(new Map<ThreadId, TurnGate>());
        const enteredTurns = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const registerGate = (threadId: ThreadId) =>
          Effect.gen(function* () {
            const gate: TurnGate = {
              entered: yield* Deferred.make<void>(),
              release: yield* Deferred.make<void>(),
            };
            yield* Ref.update(gates, (map) => new Map(map).set(threadId, gate));
            return gate;
          });
        const baseAdapter = makeCapturingCodexAdapter(capturedTurns, {
          response: "done",
          modelSelection,
        });
        const gatedAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
          ...baseAdapter,
          openSession: (input) =>
            baseAdapter.openSession(input).pipe(
              Effect.map((session) => ({
                ...session,
                startTurn: (turn) =>
                  Effect.gen(function* () {
                    yield* Ref.update(enteredTurns, (ids) => [...ids, turn.threadId]);
                    const gate = (yield* Ref.get(gates)).get(turn.threadId);
                    if (gate !== undefined) {
                      yield* Deferred.succeed(gate.entered, undefined);
                      yield* Deferred.await(gate.release);
                    }
                    yield* session.startTurn(turn);
                  }),
              })),
            ),
        };
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          realWorkspaceProvisioner: true,
          realRuntimePolicy: true,
          runEffectWorker: true,
          adapter: gatedAdapter,
        });
        yield* Effect.gen(function* () {
          const projects = yield* ProjectService.ProjectService;
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const crossProject = yield* projects.create({
            commandId: CommandId.make("command:create-shared-read-project"),
            projectId: ProjectId.make("project:shared-read-cross"),
            title: TrimmedNonEmptyString.make("Shared read cross"),
            workspaceRoot: repo,
            workspaceConfig: {
              roots: [
                {
                  id: WorkspaceRootId.make("root-a"),
                  alias: TrimmedNonEmptyString.make("repo"),
                  sourcePath: TrimmedNonEmptyString.make(repo),
                  description: "",
                  defaultSelected: true,
                  accessIntent: "write",
                },
              ],
            },
          });
          const waitForRunStatus = (
            threadId: ThreadId,
            runId: RunId,
            statuses: ReadonlyArray<OrchestrationV2Run["status"]>,
          ) =>
            Effect.gen(function* () {
              const current = yield* threads.getThreadProjection(threadId);
              if (current.runs.some((run) => run.id === runId && statuses.includes(run.status))) {
                return current;
              }
              yield* threads.streamStoredEventsFrom({ threadId }).pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.payload.id === runId &&
                    statuses.includes(event.payload.status),
                ),
                Stream.take(1),
                Stream.runDrain,
              );
              return yield* threads.getThreadProjection(threadId);
            });
          const parentGate = yield* registerGate(ThreadId.make("thread:shared-read-parent"));
          const parent = yield* launches.launch(
            launchInput({
              command: "command:launch:shared-read-parent",
              thread: "thread:shared-read-parent",
              message: "Coordinate research",
              workspace: { type: "worktree", baseRef: "main" },
            }),
          );
          yield* Deferred.await(parentGate.entered);
          const parentProjection = yield* threads.getThreadProjection(parent.threadId);
          const parentRun = parentProjection.runs[0]!;
          const delegate = (name: string, sharedReadOnly = false) =>
            Effect.gen(function* () {
              const commandId = CommandId.make(`command:delegate:shared-read:${name}`);
              const { storedEvents } = yield* threads.dispatch({
                type: "delegated_task.request",
                commandId,
                parentThreadId: parent.threadId,
                parentRunId: parentRun.id,
                parentNodeId: parentRun.rootNodeId!,
                projectId: crossProject.id,
                task: `Child ${name}`,
                ...(sharedReadOnly ? { sharedReadOnly: true } : {}),
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                workspaceStrategy: { type: "root" },
                createdBy: "agent",
                creationSource: "mcp",
              });
              const child = storedEvents.flatMap(({ event }) =>
                event.type === "run.created" ? [event.payload] : [],
              )[0]!;
              return { commandId, threadId: child.threadId, runId: child.id };
            });
          const prepare = (child: {
            readonly commandId: CommandId;
            readonly threadId: ThreadId;
            readonly runId: RunId;
          }) =>
            launches.prepareRun({
              commandId: child.commandId,
              threadId: child.threadId,
              runId: child.runId,
            });
          const currentBranch = () =>
            git
              .execute({
                operation: "launch-test",
                cwd: repo,
                args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
              })
              .pipe(Effect.map((result) => result.stdout.trim()));
          const localBranches = () =>
            git
              .execute({
                operation: "launch-test",
                cwd: repo,
                args: ["for-each-ref", "--format=%(refname:short)", "refs/heads"],
              })
              .pipe(
                Effect.map((result) =>
                  result.stdout
                    .trim()
                    .split("\n")
                    .filter((branch) => branch.length > 0),
                ),
              );
          const rejectionText = (error: unknown): string => {
            if (typeof error === "string") return error;
            if (error === null || typeof error !== "object") return String(error);
            const record = error as { readonly message?: unknown; readonly cause?: unknown };
            return [
              typeof record.message === "string" ? record.message : "",
              rejectionText(record.cause),
            ]
              .filter((part) => part.length > 0)
              .join(" ");
          };
          const expectFailedStart = (projection: OrchestrationV2ThreadProjection) => {
            assert.equal(projection.runs[0]?.status, "failed");
            const expected = `Failed to start run: ${busyMessage}`;
            const errorItem = projection.turnItems.find((item) => item.type === "error");
            assert.isDefined(errorItem);
            if (errorItem?.type === "error") {
              assert.equal(errorItem.failure.message, expected);
              assert.notInclude(errorItem.failure.message, "release run");
            }
            const prepItem = projection.turnItems.find(
              (item) => item.type === "command_execution" && item.input === "Preparing workspace",
            );
            assert.equal(
              prepItem?.type === "command_execution" ? prepItem.output : undefined,
              expected,
            );
          };

          // Two readers reach provider.startTurn together while the repository stays on main.
          const sharedA = yield* delegate("shared-a", true);
          const sharedB = yield* delegate("shared-b", true);
          const sharedGateA = yield* registerGate(sharedA.threadId);
          const sharedGateB = yield* registerGate(sharedB.threadId);
          // An exclusive workspace lease (as a cleanup holds) blocks both shared-read starts.
          const leaseEntered = yield* Deferred.make<void>();
          const releaseLease = yield* Deferred.make<void>();
          const leaseFiber = yield* withWorkspaceLease(
            repo,
            Effect.gen(function* () {
              yield* Deferred.succeed(leaseEntered, undefined);
              yield* Deferred.await(releaseLease);
            }),
          ).pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(leaseEntered);
          const prepared = yield* Effect.all([prepare(sharedA), prepare(sharedB)], {
            concurrency: "unbounded",
          }).pipe(Effect.forkChild({ startImmediately: true }));
          // Both readers reach the turn-start barrier while the exclusive lease is held.
          yield* Effect.all(
            [
              waitForRunStatus(sharedA.threadId, sharedA.runId, ["starting"]),
              waitForRunStatus(sharedB.threadId, sharedB.runId, ["starting"]),
            ],
            { concurrency: "unbounded" },
          ).pipe(Effect.timeout("5 seconds"));
          const enteredDuringLease = yield* Ref.get(enteredTurns);
          assert.isFalse(enteredDuringLease.includes(sharedA.threadId));
          assert.isFalse(enteredDuringLease.includes(sharedB.threadId));
          assert.isFalse(yield* Deferred.isDone(sharedGateA.entered));
          assert.isFalse(yield* Deferred.isDone(sharedGateB.entered));

          // Promoting a queued follow-up while the shared-read run is still starting is refused.
          const queuedWhileStarting = yield* threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:follow-up:shared-a-starting"),
            threadId: sharedA.threadId,
            messageId: MessageId.make("message:follow-up:shared-a-starting"),
            text: "Edit while starting",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
          const startingQueuedRun = queuedWhileStarting.storedEvents.flatMap(({ event }) =>
            event.type === "run.created" ? [event.payload] : [],
          )[0]!;
          assert.equal(startingQueuedRun.status, "queued");
          const startingPromote = yield* threads
            .dispatch({
              type: "queued-message.promote-to-steer",
              commandId: CommandId.make("command:promote:shared-a-starting"),
              threadId: sharedA.threadId,
              queuedRunId: startingQueuedRun.id,
              targetRunId: sharedA.runId,
            })
            .pipe(Effect.flip);
          assert.include(
            rejectionText(startingPromote),
            "Follow-up messages can't steer a running shared-read task",
          );
          const startedAfterPromote = yield* threads.getThreadProjection(sharedA.threadId);
          assert.equal(
            startedAfterPromote.runs.find((run) => run.id === startingQueuedRun.id)?.status,
            "queued",
          );
          assert.equal(startedAfterPromote.thread.lineage.sharedReadOnly, true);
          yield* threads.dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make("command:cancel:shared-a-starting"),
            threadId: sharedA.threadId,
            runId: startingQueuedRun.id,
          });

          yield* Deferred.succeed(releaseLease, undefined);
          yield* Fiber.join(leaseFiber);
          yield* Fiber.join(prepared);
          yield* Effect.all(
            [Deferred.await(sharedGateA.entered), Deferred.await(sharedGateB.entered)],
            { concurrency: "unbounded" },
          ).pipe(Effect.timeout("5 seconds"));
          assert.equal(yield* currentBranch(), "main");

          // A writer is refused by the real runtime policy while the readers hold the repository,
          // without creating or switching to a task branch first.
          const branchesBeforeWriter = yield* localBranches();
          const blockedWriter = yield* delegate("writer-blocked");
          yield* prepare(blockedWriter);
          expectFailedStart(
            yield* waitForRunStatus(blockedWriter.threadId, blockedWriter.runId, ["failed"]),
          );
          assert.equal(yield* currentBranch(), "main");
          assert.deepEqual(yield* localBranches(), branchesBeforeWriter);

          // A follow-up on an active shared reader queues instead of steering or clearing lineage.
          const queuedFollowUp = yield* threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:follow-up:shared-a-active"),
            threadId: sharedA.threadId,
            messageId: MessageId.make("message:follow-up:shared-a-active"),
            text: "Edit after research",
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId: sharedA.runId },
            deliveryIntent: "auto",
            createdBy: "user",
            creationSource: "web",
          });
          const queuedFollowUpRun = queuedFollowUp.storedEvents.flatMap(({ event }) =>
            event.type === "run.created" ? [event.payload] : [],
          )[0]!;
          assert.equal(queuedFollowUpRun.status, "queued");
          const activeA = yield* threads.getThreadProjection(sharedA.threadId);
          assert.equal(activeA.thread.lineage.sharedReadOnly, true);
          assert.equal(activeA.runs.find((run) => run.id === sharedA.runId)?.status, "running");

          // Promoting a queued follow-up while the shared-read run is running is refused too.
          const runningPromote = yield* threads
            .dispatch({
              type: "queued-message.promote-to-steer",
              commandId: CommandId.make("command:promote:shared-a-running"),
              threadId: sharedA.threadId,
              queuedRunId: queuedFollowUpRun.id,
              targetRunId: sharedA.runId,
            })
            .pipe(Effect.flip);
          assert.include(
            rejectionText(runningPromote),
            "Follow-up messages can't steer a running shared-read task",
          );
          const activeAAfterPromote = yield* threads.getThreadProjection(sharedA.threadId);
          assert.equal(
            activeAAfterPromote.runs.find((run) => run.id === queuedFollowUpRun.id)?.status,
            "queued",
          );
          assert.equal(activeAAfterPromote.thread.lineage.sharedReadOnly, true);

          // Once the first reader ends, its queued write start is refused by the live sibling reader
          // without committing the lineage clear.
          yield* Deferred.succeed(sharedGateA.release, undefined);
          yield* waitForRunStatus(sharedA.threadId, sharedA.runId, ["completed"]);
          yield* waitForRunStatus(sharedA.threadId, queuedFollowUpRun.id, ["failed"]);
          assert.equal(
            (yield* threads.getThreadProjection(sharedA.threadId)).thread.lineage.sharedReadOnly,
            true,
          );

          // Automatic wakes keep a shared-read thread read-only, including when queued work starts.
          const notification = yield* threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:notification:shared-b"),
            threadId: sharedB.threadId,
            messageId: MessageId.make("message:notification:shared-b"),
            text: "Check update",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
            notification: {
              source: { kind: "monitor" },
              outcome: "updated",
              summary: "Monitor update",
            },
          });
          const notificationRun = notification.storedEvents.flatMap(({ event }) =>
            event.type === "run.created" ? [event.payload] : [],
          )[0]!;
          assert.equal(notificationRun.status, "queued");
          assert.equal(
            (yield* threads.getThreadProjection(sharedB.threadId)).thread.lineage.sharedReadOnly,
            true,
          );
          yield* Deferred.succeed(sharedGateB.release, undefined);
          yield* waitForRunStatus(sharedB.threadId, sharedB.runId, ["completed"]);
          yield* waitForRunStatus(sharedB.threadId, notificationRun.id, ["completed"]);
          assert.equal(
            (yield* threads.getThreadProjection(sharedB.threadId)).thread.lineage.sharedReadOnly,
            true,
          );
          const followUp = yield* threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:follow-up:shared-a"),
            threadId: sharedA.threadId,
            messageId: MessageId.make("message:follow-up:shared-a"),
            text: "Now edit it",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const followUpRun = followUp.storedEvents.flatMap(({ event }) =>
            event.type === "run.created" ? [event.payload] : [],
          )[0]!;
          const followedUp = yield* threads.getThreadProjection(sharedA.threadId);
          assert.isUndefined(followedUp.thread.lineage.sharedReadOnly);
          yield* waitForRunStatus(sharedA.threadId, followUpRun.id, ["completed"]);

          // A second writer is refused while the first writer runs.
          const writerA = yield* delegate("writer-a");
          const writerGateA = yield* registerGate(writerA.threadId);
          yield* prepare(writerA);
          yield* Deferred.await(writerGateA.entered);
          const writerB = yield* delegate("writer-b");
          yield* prepare(writerB);
          expectFailedStart(yield* waitForRunStatus(writerB.threadId, writerB.runId, ["failed"]));
          yield* Deferred.succeed(writerGateA.release, undefined);
          yield* Deferred.succeed(parentGate.release, undefined);
          yield* waitForRunStatus(parent.threadId, parentRun.id, ["completed"]);
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live(
  "blocks a shared-read sibling's write follow-up while its sibling still reads the same workspace revision",
  () =>
    withGitRepo("launch-shared-read-siblings-", ({ repo }) =>
      Effect.gen(function* () {
        const busyMessage =
          "A repository is currently used by another task. Create an isolated worktree group or wait for that task to stop.";
        interface TurnGate {
          readonly entered: Deferred.Deferred<void>;
          readonly release: Deferred.Deferred<void>;
        }
        const gates = yield* Ref.make(new Map<string, TurnGate>());
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const registerGate = (key: string) =>
          Effect.gen(function* () {
            const gate: TurnGate = {
              entered: yield* Deferred.make<void>(),
              release: yield* Deferred.make<void>(),
            };
            yield* Ref.update(gates, (map) => new Map(map).set(key, gate));
            return gate;
          });
        const baseAdapter = makeCapturingCodexAdapter(capturedTurns, {
          response: "done",
          modelSelection,
        });
        const gatedAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
          ...baseAdapter,
          openSession: (input) =>
            baseAdapter.openSession(input).pipe(
              Effect.map((session) => ({
                ...session,
                startTurn: (turn) =>
                  Effect.gen(function* () {
                    const name = /shared-sibling-[ab]/.exec(turn.message.text)?.[0];
                    const gate = (yield* Ref.get(gates)).get(name ?? turn.threadId);
                    if (gate !== undefined) {
                      yield* Deferred.succeed(gate.entered, undefined);
                      yield* Deferred.await(gate.release);
                    }
                    if (name === "shared-sibling-b") return;
                    yield* session.startTurn(turn);
                  }),
              })),
            ),
        };
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          realWorkspaceProvisioner: true,
          realRuntimePolicy: true,
          runEffectWorker: true,
          adapter: gatedAdapter,
        });
        yield* Effect.gen(function* () {
          const projects = yield* ProjectService.ProjectService;
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const siblingsProject = yield* projects.create({
            commandId: CommandId.make("command:create-shared-siblings-project"),
            projectId: ProjectId.make("project:shared-siblings"),
            title: TrimmedNonEmptyString.make("Shared siblings"),
            workspaceRoot: repo,
            workspaceConfig: {
              roots: [
                {
                  id: WorkspaceRootId.make("root-a"),
                  alias: TrimmedNonEmptyString.make("repo"),
                  sourcePath: TrimmedNonEmptyString.make(repo),
                  description: "",
                  defaultSelected: true,
                  accessIntent: "write",
                },
              ],
            },
          });
          const waitForRunStatus = (
            threadId: ThreadId,
            runId: RunId,
            statuses: ReadonlyArray<OrchestrationV2Run["status"]>,
          ) =>
            Effect.gen(function* () {
              const current = yield* threads.getThreadProjection(threadId);
              if (current.runs.some((run) => run.id === runId && statuses.includes(run.status))) {
                return current;
              }
              yield* threads.streamStoredEventsFrom({ threadId }).pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.payload.id === runId &&
                    statuses.includes(event.payload.status),
                ),
                Stream.take(1),
                Stream.runDrain,
              );
              return yield* threads.getThreadProjection(threadId);
            });
          const rejectionText = (error: unknown): string => {
            if (typeof error === "string") return error;
            if (error === null || typeof error !== "object") return String(error);
            const record = error as { readonly message?: unknown; readonly cause?: unknown };
            return [
              typeof record.message === "string" ? record.message : "",
              rejectionText(record.cause),
            ]
              .filter((part) => part.length > 0)
              .join(" ");
          };
          const parentId = ThreadId.make("thread:shared-siblings-parent");
          const parentGate = yield* registerGate(parentId);
          const parent = yield* launches.launch({
            ...launchInput({
              command: "command:launch:shared-siblings-parent",
              thread: "thread:shared-siblings-parent",
              message: "Coordinate research",
              workspace: { type: "worktree", baseRef: "main" },
            }),
            projectId: siblingsProject.id,
          });
          yield* Deferred.await(parentGate.entered);
          const parentProjection = yield* threads.getThreadProjection(parent.threadId);
          const parentRun = parentProjection.runs[0]!;
          const gateA = yield* registerGate("shared-sibling-a");
          const gateB = yield* registerGate("shared-sibling-b");
          const delegate = (name: "a" | "b") =>
            Effect.gen(function* () {
              const commandId = CommandId.make(`command:delegate:shared-siblings:${name}`);
              const { storedEvents } = yield* threads.dispatch({
                type: "delegated_task.request",
                commandId,
                parentThreadId: parent.threadId,
                parentRunId: parentRun.id,
                parentNodeId: parentRun.rootNodeId!,
                task: `shared-sibling-${name}`,
                sharedReadOnly: true,
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                createdBy: "agent",
                creationSource: "mcp",
              });
              const thread = storedEvents.flatMap(({ event }) =>
                event.type === "thread.created" ? [event.payload] : [],
              )[0]!;
              const run = storedEvents.flatMap(({ event }) =>
                event.type === "run.created" ? [event.payload] : [],
              )[0]!;
              return { threadId: thread.id, runId: run.id };
            });
          const childA = yield* delegate("a");
          const childB = yield* delegate("b");
          yield* Effect.all([Deferred.await(gateA.entered), Deferred.await(gateB.entered)], {
            concurrency: "unbounded",
          }).pipe(Effect.timeout("5 seconds"));
          const projectionA = yield* threads.getThreadProjection(childA.threadId);
          const projectionB = yield* threads.getThreadProjection(childB.threadId);
          assert.isDefined(parentProjection.thread.workspace);
          assert.equal(projectionA.thread.workspace?.id, parentProjection.thread.workspace?.id);
          assert.equal(projectionB.thread.workspace?.id, projectionA.thread.workspace?.id);
          assert.equal(
            projectionA.thread.lineage.rootThreadId,
            projectionB.thread.lineage.rootThreadId,
          );

          yield* Deferred.succeed(gateB.release, undefined);
          yield* waitForRunStatus(childB.threadId, childB.runId, ["running"]);
          yield* Deferred.succeed(parentGate.release, undefined);
          yield* Deferred.succeed(gateA.release, undefined);
          yield* waitForRunStatus(childA.threadId, childA.runId, ["completed"]);
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.awaitRunFinalization(childA.runId);
          const beforeFollowUp = yield* threads.getThreadProjection(childA.threadId);
          assert.deepEqual(
            beforeFollowUp.runs.map((run) => run.status),
            ["completed"],
          );
          const writeRejected = yield* threads
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("command:follow-up:shared-siblings-a"),
              threadId: childA.threadId,
              messageId: MessageId.make("message:follow-up:shared-siblings-a"),
              text: "Now edit it",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            })
            .pipe(Effect.flip);
          assert.include(rejectionText(writeRejected), busyMessage);
          const afterRejection = yield* threads.getThreadProjection(childA.threadId);
          assert.equal(afterRejection.thread.lineage.sharedReadOnly, true);
          assert.lengthOf(afterRejection.runs, 1);
          assert.equal(
            (yield* threads.getThreadProjection(childB.threadId)).runs.find(
              (run) => run.id === childB.runId,
            )?.status,
            "running",
          );

          yield* threads
            .dispatch({
              type: "run.interrupt",
              commandId: CommandId.make("command:interrupt:shared-siblings-b"),
              threadId: childB.threadId,
              runId: childB.runId,
            })
            .pipe(Effect.ignore);
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live(
  "authorizes multi-repository agent required tag skills using RepositoryIdentityResolver canonical keys",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-launch-multirepo-agent-" }),
        );
        const repoA = path.join(tmp, "repo-a");
        const repoB = path.join(tmp, "repo-b");
        yield* fs.makeDirectory(repoA, { recursive: true });
        yield* fs.makeDirectory(repoB, { recursive: true });

        const localEnvId = EnvironmentId.make("env-launch-multirepo");
        const backendTagId = TagId.make("tag-canonical-backend");
        const nowIso = IsoDateTime.make("2027-01-02T00:00:00.000Z");
        const clock = { physicalMs: 1_700_000_000_000, logical: 0, environmentId: localEnvId };

        const makeExtraLayer = (bindCanonicalRepo: boolean) =>
          Layer.mergeAll(
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(localEnvId),
              getDescriptor: Effect.succeed({
                environmentId: localEnvId,
                label: "Local",
                platform: { os: "darwin", arch: "arm64" },
                serverVersion: "0.0.0",
                capabilities: {},
              }),
            } as unknown as ServerEnvironment.ServerEnvironment["Service"]),
            Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
              resolve: (workspaceRoot: string) =>
                Effect.succeed(
                  workspaceRoot === repoB
                    ? {
                        canonicalKey: "github.com/acme/repo-b",
                        locator: {
                          source: "git-remote" as const,
                          remoteName: "origin",
                          remoteUrl: "https://github.com/acme/repo-b.git",
                        },
                      }
                    : null,
                ),
            }),
            Layer.succeed(TagService.TagService, {
              snapshot: Effect.succeed({
                tags: [
                  {
                    id: backendTagId,
                    name: TagName.make("backend"),
                    normalizedName: "backend",
                    color: "blue" as const,
                    sortOrder: 0,
                    pinnedAt: null,
                    createdAt: nowIso,
                    updatedAt: nowIso,
                    updatedByEnvironmentId: localEnvId,
                    deletedAt: null,
                    mergedIntoTagId: null,
                  },
                ],
                repositoryTags: bindCanonicalRepo
                  ? [
                      {
                        repositoryKey: TrimmedNonEmptyString.make("github.com/acme/repo-b"),
                        tagId: backendTagId,
                        updatedAt: nowIso,
                        updatedByEnvironmentId: localEnvId,
                        deletedAt: null,
                      },
                    ]
                  : [],
              }),
            } as unknown as TagService.TagService["Service"]),
            Layer.succeed(SkillManager.SkillManager, {
              listSyncedState: Effect.succeed({
                environmentId: localEnvId,
                definitions: [
                  {
                    id: SkillId.make("skill-multirepo-tag"),
                    createdAt: nowIso,
                    createdByEnvironmentId: localEnvId,
                    meta: {
                      value: {
                        name: "multirepo-tag-skill",
                        description: "Canonical repo tag skill",
                        source: {
                          kind: "local" as const,
                          sourceId: "local",
                          locator: "/tmp/multirepo-tag-skill",
                          requestedSkill: "multirepo-tag-skill",
                        },
                        policy: "manual" as const,
                      },
                      clock,
                    },
                    desiredRelease: {
                      value: {
                        digest: "d1",
                        changeKind: "manual" as const,
                        updatedByEnvironmentId: localEnvId,
                      },
                      clock,
                    },
                    propagation: {
                      value: { mode: "local-only" as const, originEnvironmentId: localEnvId },
                      clock,
                    },
                    scope: {
                      value: {
                        environments: { mode: "all" as const },
                        tags: { mode: "selected" as const, ids: [backendTagId] },
                      },
                      clock,
                    },
                    deleted: { value: null, clock },
                  },
                ],
                installations: [
                  {
                    skillId: SkillId.make("skill-multirepo-tag"),
                    environmentId: localEnvId,
                    installedDigest: "d1",
                    actualDigest: "d1",
                    availableUpstreamDigest: null,
                    status: "installed" as const,
                    failureReason: null,
                    failureDetail: null,
                    localVersions: ["d1"],
                    cliExports: [],
                    lastSyncedAt: nowIso,
                  },
                ],
                releases: [
                  {
                    skillId: SkillId.make("skill-multirepo-tag"),
                    digest: "d1",
                    createdAt: nowIso,
                    declaredName: "multirepo-tag-skill",
                    description: "Canonical repo tag skill",
                    capabilities: {
                      hasScripts: false,
                      hasReferences: false,
                      hasHooks: false,
                      disableModelInvocation: false,
                      userInvocable: true,
                      nativeFeaturesRequired: [],
                    },
                    fileCount: 1,
                    totalBytes: 10,
                  },
                ],
              }),
            } as unknown as SkillManager.SkillManager["Service"]),
          );

        const multiRepoProjectOverrides: Partial<Project> = {
          workspaceConfig: {
            version: 1,
            primaryRootId: WorkspaceRootId.make("root-a"),
            roots: [
              {
                id: WorkspaceRootId.make("root-a"),
                alias: TrimmedNonEmptyString.make("repo-a"),
                sourcePath: TrimmedNonEmptyString.make(repoA),
                description: "",
                defaultSelected: true,
                accessIntent: "write",
              },
              {
                id: WorkspaceRootId.make("root-b"),
                alias: TrimmedNonEmptyString.make("repo-b"),
                sourcePath: TrimmedNonEmptyString.make(repoB),
                description: "",
                defaultSelected: true,
                accessIntent: "write",
              },
            ],
          },
        };

        const agentSnapshot = {
          ref: { ownerEnvironmentId: localEnvId, agentId: AgentId.make("agent-multirepo") },
          revision: "rev-multirepo",
          name: "Multi-Repo Agent",
          skills: {
            mode: "allowlist" as const,
            include: ["multirepo-tag-skill"],
            required: ["multirepo-tag-skill"],
          },
        };

        const providerStub = {
          instanceId: modelSelection.instanceId,
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          status: "ready",
          auth: { status: "authenticated" },
          models: [{ slug: modelSelection.model }],
          skills: [],
        } as unknown as import("@t3tools/contracts").ServerProvider;

        // With canonical repo key binding: ThreadLaunchService resolves repo-b's canonical key -> skill authorized.
        const boundFixture = makeLaunchFixture({
          workspaceRoot: tmp,
          projectOverrides: multiRepoProjectOverrides,
          providers: [providerStub],
          extraLaunchLayer: makeExtraLayer(true),
        });
        yield* Effect.gen(function* () {
          const launch = yield* ThreadLaunch.ThreadLaunchService;
          const result = yield* launch.launch({
            commandId: CommandId.make("command:launch:multirepo-agent-ok"),
            projectId,
            title: "Multi-repo agent launch",
            modelSelection,
            agent: agentSnapshot,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            initialMessage: {
              messageId: MessageId.make("message:launch:multirepo-agent-ok"),
              text: "Check multi-repo tag skill",
              attachments: [],
            },
            createdBy: "user",
            creationSource: "web",
          });
          assert.isString(result.threadId);
        }).pipe(Effect.provide(boundFixture.layer));

        // Without canonical repo key binding: launch fails with ThreadLaunchMissingRequiredToolsError.
        const unboundFixture = makeLaunchFixture({
          workspaceRoot: tmp,
          projectOverrides: multiRepoProjectOverrides,
          providers: [providerStub],
          extraLaunchLayer: makeExtraLayer(false),
        });
        yield* Effect.gen(function* () {
          const launch = yield* ThreadLaunch.ThreadLaunchService;
          const exit = yield* Effect.exit(
            launch.launch({
              commandId: CommandId.make("command:launch:multirepo-agent-missing"),
              projectId,
              title: "Multi-repo agent launch missing tag",
              modelSelection,
              agent: agentSnapshot,
              runtimeMode: "full-access",
              interactionMode: "default",
              workspaceStrategy: { type: "root" },
              initialMessage: {
                messageId: MessageId.make("message:launch:multirepo-agent-missing"),
                text: "Should fail without canonical repo tag",
                attachments: [],
              },
              createdBy: "user",
              creationSource: "web",
            }),
          );
          assert.isTrue(Exit.isFailure(exit));
          if (Exit.isFailure(exit)) {
            const detail = ThreadLaunch.failureDetail(
              exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error,
            );
            assert.include(detail, "multirepo-tag-skill");
          }
        }).pipe(Effect.provide(unboundFixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);
