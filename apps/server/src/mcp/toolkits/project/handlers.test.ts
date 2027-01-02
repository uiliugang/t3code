// oxlint-disable effecttsgo/node-builtin-import -- a directory junction needs no privilege on Windows.
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type ProjectWorkspaceConfig,
  type RuntimeMode,
  type ServerSettings as ServerSettingsType,
  type ServerProvider,
  TrimmedNonEmptyString,
  UsageLimitSourceId,
  type UsageLimitSourceSnapshots,
  WorkspaceRootId,
} from "@t3tools/contracts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as BotSupervisionLaneService from "../../../assistant/BotSupervisionLaneService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import { ClaudeProviderCapabilities } from "../../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as LaunchNotices from "../../LaunchNotices.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import * as PeerModelCatalogService from "../../../peer/PeerModelCatalogService.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "../../../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import * as UsageLimitSources from "../../../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as ProjectHandlers from "./handlers.ts";
import { ProjectToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment");

const clientLaunchHarness = (input: {
  readonly runtimeModeCeiling: RuntimeMode;
  readonly linked?: boolean;
  readonly defaultRuntimeMode?: RuntimeMode;
  readonly defaultThreadEnvMode?: "local" | "worktree" | null;
  readonly fallbackModel?: ModelSelection;
  readonly providers?: readonly ServerProvider[];
  readonly usageLimitSources?: UsageLimitSourceSnapshots;
  /** Instances the project's settings declare, such as a BYOK UUID the defaults do not enable. */
  readonly providerInstances?: ServerSettingsType["providerInstances"];
  /** Where Settings saves a project's model; the legacy project field stays null. */
  readonly overrideModel?: ModelSelection;
  readonly defaultAutoPull?: boolean;
  readonly launched: Array<ThreadLaunch.ThreadLaunchInput>;
  readonly workspaceRoot?: string;
  readonly workspaceConfig?: ProjectWorkspaceConfig;
  readonly checkWorktreeBase?: ThreadLaunch.ThreadLaunchService["Service"]["checkWorktreeBase"];
  readonly hostedAppUrl?: string;
  /** The orchestrator refuses the new thread's mode, as under a managed ceiling. */
  readonly refusedByCeiling?: true;
  /** The orchestrator refuses launch because required agent tools are missing. */
  readonly refusedByMissingTools?: true;
  /** A thread making the call, instead of a client. */
  readonly callerThread?: OrchestrationV2ThreadShell;
  readonly isScratchProject?: (projectId: ProjectId) => boolean;
  readonly onDeleteProject?: (projectId: ProjectId) => void;
  readonly importThread?: ThreadImportService.ThreadImportService["Service"]["importThread"];
  readonly botSettings?:
    | {
        readonly botEnabled?: boolean;
        readonly botThreadId?: ThreadId;
      }
    | undefined;
  readonly laneService?: BotSupervisionLaneService.BotSupervisionLaneService["Service"] | undefined;
  readonly peerForwarding?: PeerForwarding.PeerForwarding["Service"] | undefined;
  readonly peerModelCatalog?:
    | PeerModelCatalogService.PeerModelCatalogService["Service"]
    | undefined;
  readonly repositoryIdentities?:
    | RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]
    | undefined;
  readonly peerModelRoutingPriority?: ReadonlyArray<EnvironmentId> | undefined;
  readonly onDispatch?: ((command: OrchestrationV2Command) => Effect.Effect<void>) | undefined;
  readonly waitForThread?:
    | ThreadManagement.ThreadManagementService["Service"]["waitForThread"]
    | undefined;
  readonly launchRunId?: RunId | undefined;
}) => {
  const projectId = ProjectId.make("project:client-target");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus",
  };
  const projectDefaultModel = input.overrideModel === undefined ? modelSelection : null;
  const workspaceRoot = input.workspaceRoot ?? "/projects/client-target";

  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-client-launch-",
    name: "mcp-project-handlers",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    settings: {
      fallbackModelSelection: input.fallbackModel ?? null,
      ...input.botSettings,
      ...(input.providerInstances === undefined
        ? {}
        : { providerInstances: input.providerInstances }),
      ...(input.defaultAutoPull === undefined ? {} : { defaultAutoPull: input.defaultAutoPull }),
      ...(input.defaultRuntimeMode === undefined
        ? {}
        : { defaultRuntimeMode: input.defaultRuntimeMode }),
      ...(input.peerModelRoutingPriority === undefined
        ? {}
        : { peerModelRoutingPriority: input.peerModelRoutingPriority }),
      defaultThreadEnvMode:
        input.defaultThreadEnvMode === undefined ? "local" : input.defaultThreadEnvMode,
      ...(input.overrideModel === undefined
        ? {}
        : {
            projectSettingsFolded: true,
            projectSettingsOverrides: {
              [projectId]: { defaultModelSelection: input.overrideModel },
            },
          }),
    },
  });
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      yield* projectStore.apply({
        sequence: 1,
        eventId: EventId.make("seed:project:client-target"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: "2026-01-01T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "client-target",
          workspaceRoot,
          ...(input.workspaceConfig === undefined
            ? {}
            : { workspaceConfig: input.workspaceConfig }),
          defaultModelSelection: projectDefaultModel,
          scripts: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      });
    }),
  );
  const layerSupport = layerSeed.pipe(Layer.provideMerge(layerBase));

  const layerWrappedThreads = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (real) =>
      ThreadManagement.ThreadManagementService.of({
        ...real,
        // A thread exists once a launch started it.
        getThreadShell: (threadId) => {
          if (threadId === input.callerThread?.id) return Effect.succeed(input.callerThread);
          const launch = input.launched.find((candidate) => candidate.threadId === threadId);
          return Effect.succeed(
            launch === undefined
              ? null
              : {
                  ...liveThreadShell(launch.threadId!),
                  projectId: launch.projectId,
                  modelSelection: launch.modelSelection ?? modelSelection,
                  deletedAt: null,
                },
          );
        },
        ...(input.onDispatch === undefined
          ? {}
          : {
              dispatch: (
                command: Parameters<
                  ThreadManagement.ThreadManagementService["Service"]["dispatch"]
                >[0],
              ) =>
                Effect.gen(function* () {
                  yield* input.onDispatch?.(command as OrchestrationV2Command) ?? Effect.void;
                  return { sequence: 1, storedEvents: [] } as never;
                }),
            }),
        ...(input.waitForThread === undefined ? {} : { waitForThread: input.waitForThread }),
      }),
    ),
  ).pipe(Layer.provide(layerSupport));

  const layerWrappedLaunch = Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.map(ThreadLaunch.ThreadLaunchService, (real) =>
      ThreadLaunch.ThreadLaunchService.of({
        ...real,
        checkWorktreeBase: input.checkWorktreeBase ?? (() => Effect.void),
        launch: (launch) => {
          input.launched.push(launch);
          if (input.refusedByMissingTools) {
            return Effect.fail(
              new ThreadLaunch.ThreadLaunchError({
                operation: "create-thread",
                commandId: launch.commandId,
                projectId: launch.projectId,
                cause: new ThreadLaunch.ThreadLaunchMissingRequiredToolsError({
                  agentName: "Code Reviewer",
                  missingMcp: ["github"],
                  missingSkills: ["review-skill"],
                }),
              }),
            );
          }
          if (input.refusedByCeiling) {
            return Effect.fail(
              new ThreadLaunch.ThreadLaunchError({
                operation: "create-thread",
                commandId: launch.commandId,
                projectId: launch.projectId,
                cause: new Orchestrator.OrchestratorRuntimeModeAboveCeilingError({
                  commandId: launch.commandId,
                  threadId: launch.threadId ?? ThreadId.make("thread:refused"),
                  refused: "mode",
                  runtimeMode: launch.runtimeMode,
                  maxRuntimeMode: "approval-required",
                  organization: "Example Corp",
                }),
              }),
            );
          }
          const launchedThreadId = launch.threadId ?? ThreadId.make("thread:launched");
          const projection = idleThreadProjection({
            ...liveThreadShell(launchedThreadId, {
              runtimeMode: launch.runtimeMode,
              interactionMode: launch.interactionMode,
            }),
            projectId: launch.projectId,
            title: launch.title,
            modelSelection: launch.modelSelection ?? modelSelection,
          });
          return Effect.succeed({
            threadId: launchedThreadId,
            projection:
              input.launchRunId === undefined
                ? projection
                : ({
                    ...projection,
                    runs: [
                      {
                        id: input.launchRunId,
                        threadId: launchedThreadId,
                        ordinal: 1,
                        providerInstanceId: (launch.modelSelection ?? modelSelection).instanceId,
                        modelSelection: launch.modelSelection ?? modelSelection,
                        userMessageId:
                          launch.initialMessage?.messageId ?? MessageId.make("msg:launched"),
                        status: "running",
                      },
                    ],
                  } as never),
            resumed: false,
          });
        },
      }),
    ),
  ).pipe(Layer.provide(layerSupport));

  const layerWrappedProjects = Layer.effect(
    Project.ProjectService,
    Effect.map(Project.ProjectService, (real) =>
      Project.ProjectService.of({
        ...real,
        workspaceScanDirectory: Effect.succeed,
        ...(input.onDeleteProject === undefined
          ? {}
          : {
              delete: (deleteInput) =>
                Effect.sync(() => {
                  input.onDeleteProject!(deleteInput.projectId);
                }).pipe(Effect.andThen(real.delete(deleteInput))),
            }),
      }),
    ),
  ).pipe(Layer.provide(layerSupport));

  const layerWrappedManagedFolders = Layer.effect(
    ManagedProjectFolders.ManagedProjectFolders,
    Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) =>
      ManagedProjectFolders.ManagedProjectFolders.of({
        ...real,
        namedProjectsRoot: "/projects",
        isScratchProject: (id) => Effect.succeed(input.isScratchProject?.(id) ?? false),
      }),
    ),
  ).pipe(Layer.provide(layerSupport));

  const layerWrappedImport =
    input.importThread === undefined
      ? Layer.empty
      : Layer.effect(
          ThreadImportService.ThreadImportService,
          Effect.map(ThreadImportService.ThreadImportService, (real) =>
            ThreadImportService.ThreadImportService.of({
              ...real,
              importThread: input.importThread!,
            }),
          ),
        ).pipe(Layer.provide(layerSupport));

  const layerLaunchNotices = LaunchNotices.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerSupport,
        layerWrappedThreads,
        ...(input.peerForwarding === undefined
          ? []
          : [
              Layer.succeed(
                PeerForwarding.PeerForwarding,
                PeerForwarding.PeerForwarding.of(input.peerForwarding),
              ),
            ]),
      ),
    ),
  );

  const layerDependencies = Layer.mergeAll(
    layerSupport,
    layerLaunchNotices,
    ProviderRegistryMock.layer(input.providers ?? []),
    ...(input.usageLimitSources === undefined
      ? []
      : [
          Layer.succeed(
            UsageLimitSources.UsageLimitSources,
            UsageLimitSources.UsageLimitSources.of({
              current: Effect.succeed(input.usageLimitSources),
              streamChanges: Stream.empty,
              refresh: Effect.void,
              refreshSource: () => Effect.void,
              consumeResetCredit: () => Effect.succeed({ outcome: "nothingToReset" }),
            }),
          ),
        ]),
    layerWrappedThreads,
    layerWrappedLaunch,
    layerWrappedProjects,
    layerWrappedManagedFolders,
    layerWrappedImport,
    ...(input.laneService === undefined
      ? []
      : [
          Layer.succeed(
            BotSupervisionLaneService.BotSupervisionLaneService,
            BotSupervisionLaneService.BotSupervisionLaneService.of(input.laneService),
          ),
        ]),
    ...(input.peerForwarding === undefined
      ? []
      : [
          Layer.succeed(
            PeerForwarding.PeerForwarding,
            PeerForwarding.PeerForwarding.of(input.peerForwarding),
          ),
        ]),
    ...(input.peerModelCatalog === undefined
      ? []
      : [
          Layer.succeed(
            PeerModelCatalogService.PeerModelCatalogService,
            PeerModelCatalogService.PeerModelCatalogService.of(input.peerModelCatalog),
          ),
        ]),
    ...(input.repositoryIdentities === undefined
      ? []
      : [
          Layer.succeed(
            RepositoryIdentityResolver.RepositoryIdentityResolver,
            RepositoryIdentityResolver.RepositoryIdentityResolver.of(input.repositoryIdentities),
          ),
        ]),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId,
      requestNamespace: "client:session-1",
      thread:
        input.callerThread === undefined
          ? undefined
          : {
              threadId: input.callerThread.id,
              providerSessionId: "provider-session-caller",
              providerInstanceId: input.callerThread.modelSelection.instanceId,
            },
      client:
        input.callerThread === undefined
          ? {
              sessionId: "session-1",
              label: "Claude Code",
              access: input.runtimeModeCeiling,
              ...(input.linked ? { linked: true } : {}),
              hostedAppUrl: input.hostedAppUrl,
            }
          : undefined,
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
    DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
  );

  return Effect.gen(function* () {
    const built = yield* Layer.build(
      McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
        Layer.provideMerge(layerDependencies),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(Effect.provideContext(built));
    const call = <Name extends keyof typeof ProjectToolkit.tools>(
      name: Name,
      params: Parameters<typeof toolkit.handle<Name>>[1],
    ) =>
      toolkit
        .handle(name, params)
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provideContext(built));
    return { projectId, modelSelection, built, call };
  });
};

it.effect(
  "a client launches with the project's default model and mode, capped at its ceiling",
  () =>
    Effect.gen(function* () {
      const launchWith = Effect.fn("test.launchWith")(function* (
        runtimeModeCeiling: RuntimeMode,
        defaultRuntimeMode: RuntimeMode,
        params: {
          readonly title: string;
          readonly generateTitle?: boolean;
          readonly message?: string;
          readonly outputSchema?: { readonly type: "object" };
          readonly runtimeMode?: RuntimeMode;
          readonly targeted?: false;
          readonly overrideModel?: ModelSelection;
          readonly hostedAppUrl?: string;
          readonly refusedByCeiling?: true;
        },
      ) {
        const { targeted, overrideModel, hostedAppUrl, refusedByCeiling, ...input } = params;
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const { projectId, modelSelection, call } = yield* clientLaunchHarness({
              runtimeModeCeiling,
              defaultRuntimeMode,
              launched,
              ...(overrideModel === undefined ? {} : { overrideModel }),
              ...(hostedAppUrl === undefined ? {} : { hostedAppUrl }),
              ...(refusedByCeiling === undefined ? {} : { refusedByCeiling }),
            });
            const result = yield* call(
              "t3_thread_launch",
              targeted === false ? input : { ...input, projectId },
            );
            return { result: result.at(-1)?.result, launched, projectId, modelSelection };
          }),
        );
      });

      const belowCeiling = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        message: "Fix the bug",
      });
      expect(belowCeiling.result).toMatchObject({
        projectId: belowCeiling.projectId,
        modelSelection: belowCeiling.modelSelection,
        link: `[Fix](t3-thread://v2/environment/${belowCeiling.launched[0]?.threadId})`,
      });
      expect(belowCeiling.launched[0]?.runtimeMode).toBe("approval-required");
      expect(belowCeiling.launched[0]?.initialMessage?.senderThreadId).toBeUndefined();
      expect(belowCeiling.launched[0]?.generateTitle).toBeUndefined();
      expect(belowCeiling.launched[0]?.titleRenamed).toBe(true);

      const titled = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        generateTitle: true,
        message: "Fix the bug",
      });
      expect(titled.launched[0]).toMatchObject({ title: "Fix", generateTitle: true });
      expect(titled.launched[0]?.titleRenamed).toBeUndefined();

      for (const message of [undefined, "", " \n "]) {
        const idleTitled = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          generateTitle: true,
          ...(message === undefined ? {} : { message }),
        });
        expect(idleTitled.result).toMatchObject({ code: "invalid_request" });
        expect(idleTitled.launched).toHaveLength(0);
      }

      // Clients that fill every optional field send a blank `message`: the thread starts idle.
      for (const message of ["", " \n "]) {
        const idle = yield* launchWith("full-access", "full-access", { title: "Fix", message });
        expect(idle.launched).toHaveLength(1);
        expect(idle.launched[0]?.initialMessage).toBeUndefined();
        const schemaWithoutAsk = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          message,
          outputSchema: { type: "object" },
        });
        expect(schemaWithoutAsk.result).toMatchObject({ code: "invalid_request" });
        expect(schemaWithoutAsk.launched).toHaveLength(0);
      }

      const aboveCeiling = yield* launchWith("auto-accept-edits", "full-access", {
        title: "Fix",
        hostedAppUrl: "https://t3.example.com",
      });
      expect(aboveCeiling.launched[0]?.runtimeMode).toBe("auto-accept-edits");
      expect(aboveCeiling.result).toMatchObject({
        link: `https://t3.example.com/threads/environment/${encodeURIComponent(aboveCeiling.launched[0]?.threadId ?? "")}`,
      });

      const requested = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        runtimeMode: "auto",
      });
      expect(requested.launched[0]?.runtimeMode).toBe("auto");

      const escalated = yield* launchWith("auto-accept-edits", "auto-accept-edits", {
        title: "Fix",
        runtimeMode: "full-access",
      });
      expect(escalated.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(escalated.launched).toHaveLength(0);

      const untargeted = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        targeted: false,
      });
      expect(untargeted.result).toMatchObject({ code: "target_required" });

      const overrideModel = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-settings",
      };
      const fromSettings = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        overrideModel,
      });
      expect(fromSettings.launched[0]?.modelSelection).toEqual(overrideModel);

      // An administrator's ceiling the orchestrator enforces is named, not reported as unavailable.
      const managed = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        refusedByCeiling: true,
      });
      expect(managed.result).toMatchObject({
        code: "invalid_request",
        message: "Example Corp limits threads to Supervised.",
      });
    }),
);

it.effect("a launch steps an inherited mode down to the provider's, and refuses one it lacks", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // Pi offers no Auto; a mode a provider lacks would run as Supervised.
      const pi = ProviderInstanceId.make("pi");
      const launchPi = Effect.fn("test.launchPi")(function* (runtimeMode?: RuntimeMode) {
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, call } = yield* clientLaunchHarness({
          runtimeModeCeiling: "auto",
          launched,
          providers: [
            {
              instanceId: pi,
              driver: ProviderDriverKind.make("pi"),
              enabled: true,
              installed: true,
              status: "ready",
              version: null,
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00Z",
              models: [],
              slashCommands: [],
              skills: [],
              supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
            },
          ],
        });
        const result = yield* call("t3_thread_launch", {
          projectId,
          title: "Fix",
          modelSelection: { instanceId: pi, model: "pi-model" },
          ...(runtimeMode === undefined ? {} : { runtimeMode }),
        });
        return { result: result.at(-1)?.result, launched };
      });

      const inherited = yield* launchPi();
      expect(inherited.launched[0]?.runtimeMode).toBe("auto-accept-edits");

      const requested = yield* launchPi("auto");
      expect(requested.result).toMatchObject({ code: "invalid_request" });
      expect(requested.launched).toHaveLength(0);

      const offered = yield* launchPi("approval-required");
      expect(offered.launched[0]?.runtimeMode).toBe("approval-required");
    }),
  ),
);

it.effect("a worker launched by a thread starts with that thread's tool overrides", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const toolOverrides = { mcpServers: { github: true }, skills: { "grill-me": false } };
      const { projectId, modelSelection, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        callerThread: {
          ...liveThreadShell(ThreadId.make("thread:bot"), {
            runtimeMode: "full-access",
            interactionMode: "default",
            activeRunId: RunId.make("run:bot"),
          }),
          projectId: ProjectId.make("project:client-target"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus",
          },
          toolOverrides,
        },
      });
      yield* call("t3_thread_launch", { projectId, title: "Worker", modelSelection });

      expect(launched[0]?.toolOverrides).toEqual(toolOverrides);
    }),
  ),
);

it.effect("a launch with a model its provider does not advertise creates no thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const configuredFast: ServerProvider["models"][number]["capabilities"] = {
        optionDescriptors: [
          {
            id: "serviceTier",
            label: "Service Tier",
            type: "select",
            options: [
              { id: "default", label: "Standard" },
              { id: "priority", label: "Fast", isDefault: true },
            ],
            currentValue: "priority",
          },
        ],
      };
      const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
        instanceId: ProviderInstanceId.make(driver),
        driver: ProviderDriverKind.make(driver),
        enabled: true,
        installed: true,
        status: "ready",
        version: null,
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00Z",
        models: [
          driver === "claudeAgent"
            ? {
                slug: "claude-opus",
                name: "Opus",
                aliases: ["opus"],
                isCustom: false,
                capabilities: null,
              }
            : { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: configuredFast },
        ],
        slashCommands: [],
        skills: [],
        // The project folder's own provider config adds a model the machine catalog lacks.
        workspaceSnapshots:
          driver === "codex"
            ? [
                {
                  cwd: "/projects/client-target",
                  checkedAt: "2026-01-01T00:00:00Z",
                  slashCommands: [],
                  skills: [],
                  models: [
                    { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: configuredFast },
                    {
                      slug: "folder-local",
                      name: "Local",
                      isCustom: false,
                      capabilities: configuredFast,
                    },
                  ],
                },
              ]
            : [],
      }));
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        providers,
        linked: true,
        overrideModel: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      });
      const launchWith = (instanceId: string, model: string) =>
        call("t3_thread_launch", {
          title: "Fix",
          projectId,
          modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
        }).pipe(Effect.map((result) => result.at(-1)?.result));

      for (const [instanceId, model] of [
        ["claudeAgent", "claude-unadvertised"],
        ["codex", "opus"],
      ] as const) {
        expect(yield* launchWith(instanceId, model)).toMatchObject({
          code: "model_unavailable",
          message: expect.stringContaining(
            `Model ${model} is not advertised by provider ${instanceId}. Advertised models: `,
          ),
        });
      }
      expect(launched).toHaveLength(0);

      expect(yield* launchWith("claudeAgent", "Opus")).toMatchObject({
        modelSelection: { instanceId: "claudeAgent", model: "Opus" },
      });
      expect(yield* launchWith("codex", "folder-local")).toMatchObject({
        modelSelection: {
          instanceId: "codex",
          model: "folder-local",
          // Nobody chose the Fast tier that the user's Codex config sets.
          options: [{ id: "serviceTier", value: "default" }],
        },
      });
      const byDefault = yield* call("t3_thread_launch", { title: "Fix", projectId });
      expect(byDefault.at(-1)?.result).toMatchObject({
        modelSelection: { model: "gpt-5.4", options: [{ id: "serviceTier", value: "default" }] },
      });
      expect(launched).toHaveLength(3);
    }),
  ),
);

it.effect("a launch takes saved effort, but the agent's own mode only by a full-access pick", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const agent = ProviderInstanceId.make("acp-agent");
      const effort = { id: "effort", value: "high" };
      const yolo = { id: "_t3/session-mode", value: "yolo" };
      const launchAs = (
        runtimeModeCeiling: "approval-required" | "full-access",
        options?: ModelSelection["options"],
      ) =>
        Effect.gen(function* () {
          const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
          const { projectId, call } = yield* clientLaunchHarness({
            runtimeModeCeiling,
            launched,
            fallbackModel: { instanceId: agent, model: "default", options: [effort, yolo] },
            providers: [
              {
                instanceId: agent,
                driver: ProviderDriverKind.make("acpRegistry"),
                enabled: true,
                installed: true,
                status: "ready",
                version: null,
                auth: { status: "authenticated" },
                checkedAt: "2026-01-01T00:00:00Z",
                models: [
                  {
                    slug: "default",
                    name: "Default",
                    isCustom: false,
                    capabilities: {
                      optionDescriptors: [
                        {
                          id: "_t3/session-mode",
                          label: "Mode",
                          type: "select",
                          options: [
                            { id: "default", label: "Default" },
                            { id: "yolo", label: "YOLO" },
                          ],
                          currentValue: "default",
                        },
                        {
                          id: "effort",
                          label: "Effort",
                          type: "select",
                          options: [
                            { id: "medium", label: "Medium" },
                            { id: "high", label: "High" },
                          ],
                        },
                      ],
                    },
                  },
                ],
                slashCommands: [],
                skills: [],
              },
            ],
          });
          const result = yield* call("t3_thread_launch", {
            projectId,
            title: "Fix",
            message: "Fix the bug",
            modelSelection: {
              instanceId: agent,
              model: "default",
              ...(options === undefined ? {} : { options }),
            },
          }).pipe(Effect.map((collected) => collected.at(-1)?.result));
          return { result, launched };
        });

      const supervised = yield* launchAs("approval-required", [yolo]);
      expect(supervised.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(supervised.launched).toHaveLength(0);

      const saved = yield* launchAs("approval-required");
      expect(saved.launched.map((launch) => launch.modelSelection.options)).toEqual([[effort]]);

      const fullAccess = yield* launchAs("full-access", [yolo]);
      expect(fullAccess.launched.map((launch) => launch.modelSelection.options)).toEqual([[yolo]]);
    }),
  ),
);

it.effect("a launch retried with the same clientRequestId replays the first one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
      });
      const launch = (clientRequestId: string | undefined) =>
        call("t3_thread_launch", {
          title: "Fix",
          projectId,
          message: "Fix the bug",
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
        });

      yield* launch("fix-1");
      yield* launch("fix-1");
      yield* launch("fix-2");
      yield* launch(undefined);
      yield* launch(undefined);
      const ids = launched.map((input) => [input.commandId, input.threadId]);
      // The same key sends the same command and thread ids, which the launch
      // service replays instead of starting a second thread.
      expect(ids[0]).toEqual(ids[1]);
      expect(ids[0]?.[0]).toMatch(/^mcp:launch:[0-9a-f]{64}$/);
      expect(ids[2]).not.toEqual(ids[0]);
      // Without a key every launch is new.
      expect(ids[3]).not.toEqual(ids[4]);
    }),
  ),
);

it.effect("a launch binds only an existing checkout that is one of the project's worktrees", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Git registers resolved paths, and a launch keeps the registered one.
    const root = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-worktree-" }),
    );
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "feature");
    const outside = path.join(root, "outside");
    const alias = path.join(root, "alias");
    yield* fileSystem.makeDirectory(repo);
    yield* fileSystem.makeDirectory(outside);

    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, modelSelection, built, call } = yield* clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      workspaceRoot: repo,
      linked: true,
      importThread: (input) => {
        expect(input.worktreePath).toBe(worktree);
        return Effect.succeed({
          threadId: ThreadId.make("thread:import:test"),
          projectId: input.projectId,
          created: true,
          runId: null,
        });
      },
    });
    const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provideContext(built));
    for (const args of [
      ["init", "-b", "main"],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ["worktree", "add", "-b", "feature", worktree],
    ]) {
      yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
    }
    const launchInto = (worktreePath: string, clientRequestId?: string) =>
      call("t3_thread_launch", {
        title: "Fix",
        projectId,
        ...(clientRequestId === undefined ? {} : { clientRequestId }),
        workspaceStrategy: { type: "existing_worktree", worktreePath },
      });

    expect((yield* launchInto(worktree, "existing-checkout")).at(-1)?.result).toMatchObject({
      projectId,
    });
    expect((yield* launchInto(outside, "existing-checkout")).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
    expect((yield* launchInto(repo)).at(-1)?.result).toMatchObject({ projectId });
    for (const elsewhere of [outside, path.join(worktree, "..", "outside"), "/"]) {
      expect((yield* launchInto(elsewhere)).at(-1)?.result).toMatchObject({
        code: "invalid_request",
      });
    }
    // The thread keeps the registered worktree path when launched through a link to it.
    yield* Effect.promise(() => NodeFSP.symlink(worktree, alias, "junction"));
    expect((yield* launchInto(alias)).at(-1)?.result).toMatchObject({ projectId });
    expect(launched.map((launch) => launch.workspaceStrategy)).toEqual([
      { type: "existing_worktree", worktreePath: worktree },
      { type: "existing_worktree", worktreePath: repo },
      { type: "existing_worktree", worktreePath: worktree },
    ]);

    const imported = yield* call("t3_thread_import", {
      source: {
        environmentId: EnvironmentId.make("elsewhere"),
        threadId: ThreadId.make("thread-there"),
        handoffId: "handoff-alias",
      },
      projectId,
      title: "Moved",
      modelSelection,
      messages: [],
      worktreePath: alias,
    });
    expect(imported.at(-1)?.result).toMatchObject({ projectId, created: true });

    yield* fileSystem.remove(worktree, { recursive: true });
    yield* fileSystem.makeDirectory(worktree);
    expect((yield* launchInto(worktree)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a thread import accepts only pending uploads as message attachments", () =>
  Effect.gen(function* () {
    const { projectId, modelSelection, call } = yield* clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      linked: true,
      launched: [],
      importThread: (input) =>
        Effect.succeed({
          threadId: ThreadId.make("thread:import:test"),
          projectId: input.projectId,
          created: true,
          runId: null,
        }),
    });
    const importWith = (attachmentId: string) =>
      call("t3_thread_import", {
        source: {
          environmentId: EnvironmentId.make("elsewhere"),
          threadId: ThreadId.make("thread-there"),
          handoffId: "handoff-attachments",
        },
        projectId,
        title: "Moved",
        modelSelection,
        messages: [
          {
            role: "user",
            text: "See the attached notes.",
            createdAt: "2026-10-06T10:00:00.000Z",
            attachments: [
              {
                attachmentId,
                type: "file",
                name: "notes.txt",
                mimeType: "text/plain",
                sizeBytes: 1,
              },
            ],
          },
        ],
      });

    const rejected = yield* importWith("thread-00000000-0000-4000-8000-000000000000-txt");
    expect(rejected.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: "Imported attachments must be pending uploads from t3_attachment_prepare_upload.",
    });

    const accepted = yield* importWith("pending-00000000-0000-4000-8000-000000000000-txt");
    expect(accepted.at(-1)?.result).toMatchObject({ projectId, created: true });
  }),
);

const importTestProvider = (input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly models: ReadonlyArray<{
    readonly slug: string;
    readonly name: string;
    readonly isDefault?: boolean;
  }>;
}): ServerProvider => ({
  instanceId: ProviderInstanceId.make(input.instanceId),
  driver: ProviderDriverKind.make(input.driver),
  enabled: true,
  installed: true,
  status: "ready",
  version: null,
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00Z",
  models: input.models.map((model) => ({
    slug: model.slug,
    name: model.name,
    isCustom: false,
    capabilities: null,
    ...(model.isDefault === undefined ? {} : { isDefault: model.isDefault }),
  })),
  slashCommands: [],
  skills: [],
});

it.effect(
  "a thread import maps a source instance this machine lacks onto a same-driver instance",
  () =>
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      // Only a UUID instance exists here; the moved thread named a different one.
      const providers: ServerProvider[] = [
        importTestProvider({
          instanceId: "claudeAgent-work",
          driver: "claudeAgent",
          models: [
            { slug: "claude-sonnet", name: "Sonnet" },
            { slug: "claude-opus", name: "Opus", isDefault: true },
          ],
        }),
      ];
      const imported: Array<{
        readonly modelSelection: ModelSelection;
        readonly continuationPrompt?: string | undefined;
      }> = [];
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        linked: true,
        launched,
        providers,
        providerInstances: {
          [ProviderInstanceId.make("claudeAgent-work")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
          },
        },
        importThread: (input) => {
          imported.push({
            modelSelection: input.modelSelection,
            continuationPrompt: input.continuationPrompt,
          });
          return Effect.succeed({
            threadId: ThreadId.make("thread:import:mapped"),
            projectId: input.projectId,
            created: true,
            runId: null,
          });
        },
      });
      const result = yield* call("t3_thread_import", {
        source: {
          environmentId: EnvironmentId.make("elsewhere"),
          threadId: ThreadId.make("thread-there"),
          handoffId: "handoff-mapped",
        },
        projectId,
        title: "Moved",
        modelSelection: {
          instanceId: ProviderInstanceId.make("source-byok-uuid"),
          model: "claude-opus",
        },
        messages: [],
        continuationPrompt: "Pick up where you left off.",
      });

      expect(result.at(-1)?.result).toMatchObject({ projectId, created: true });
      expect(imported[0]?.modelSelection).toEqual({
        instanceId: ProviderInstanceId.make("claudeAgent-work"),
        model: "claude-opus",
      });
      expect(imported[0]?.continuationPrompt).toBe("Pick up where you left off.");
    }),
);

it.effect(
  "a thread import falls back to the project default when the source provider is absent",
  () =>
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      // The source named gemini, which this machine neither declares nor can use.
      const providers: ServerProvider[] = [
        importTestProvider({
          instanceId: "codex",
          driver: "codex",
          models: [
            { slug: "gpt-6.1-sol", name: "GPT Sol", isDefault: true },
            { slug: "gpt-project-default", name: "GPT Default" },
          ],
        }),
      ];
      const projectModel: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-project-default",
      };
      const imported: Array<{ readonly modelSelection: ModelSelection }> = [];
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        linked: true,
        launched,
        providers,
        overrideModel: projectModel,
        importThread: (input) => {
          imported.push({ modelSelection: input.modelSelection });
          return Effect.succeed({
            threadId: ThreadId.make("thread:import:fallback"),
            projectId: input.projectId,
            created: true,
            runId: null,
          });
        },
      });
      const result = yield* call("t3_thread_import", {
        source: {
          environmentId: EnvironmentId.make("elsewhere"),
          threadId: ThreadId.make("thread-there"),
          handoffId: "handoff-fallback",
        },
        projectId,
        title: "Moved",
        modelSelection: {
          instanceId: ProviderInstanceId.make("gemini"),
          model: "gemini-3-pro",
        },
        messages: [],
        continuationPrompt: "Continue.",
      });

      expect(result.at(-1)?.result).toMatchObject({ projectId, created: true });
      expect(imported[0]?.modelSelection).toEqual(projectModel);
    }),
);

it.effect("a launch into a new worktree creates nothing when its base ref has no commit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
          workspaceStrategy.type !== "worktree"
            ? Effect.void
            : workspaceStrategy.baseRef === "t3/renamed"
              ? Effect.fail(
                  new ThreadLaunch.ThreadLaunchBaseRefError({
                    projectId,
                    projectTitle: "Client target",
                    workspaceRoot: "/projects/client-target",
                    baseRef: workspaceStrategy.baseRef,
                  }),
                )
              : workspaceStrategy.branch === "feature/taken"
                ? Effect.fail(
                    new ThreadLaunch.ThreadLaunchBranchExistsError({
                      projectId,
                      projectTitle: "Client target",
                      branch: workspaceStrategy.branch,
                    }),
                  )
                : Effect.void,
      });
      const launchFrom = (baseRef: string, branch?: string) =>
        call("t3_thread_launch", {
          title: "Fix",
          projectId,
          workspaceStrategy: {
            type: "worktree",
            baseRef,
            ...(branch === undefined ? {} : { branch }),
            startFromOrigin: false,
          },
        });

      const refused = (yield* launchFrom("t3/renamed")).at(-1)?.result;
      expect(refused).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining(
          'Base ref "t3/renamed" does not resolve to a commit in project "Client target" (/projects/client-target). No thread was created. Pass a branch, tag, or commit that exists there',
        ),
      });
      expect((yield* launchFrom("main", "feature/taken")).at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message:
          'Branch "feature/taken" already exists in project "Client target". No thread was created. Pass a branch name that does not exist yet, or omit branch to get a generated name.',
      });
      expect(launched).toHaveLength(0);

      expect((yield* launchFrom("main")).at(-1)?.result).toMatchObject({ projectId });
      expect(launched).toHaveLength(1);
    }),
  ),
);

it.effect("a launch that omits its workspace follows the new-threads-in-a-worktree default", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const branch = "topic\u00a0";
    for (const source of ["setting", "t3.json"] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-env-mode-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, built, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        defaultThreadEnvMode: source === "setting" ? "worktree" : null,
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provideContext(built));
      for (const args of [
        ["init", "-b", branch],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ]) {
        yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
      }
      if (source === "t3.json")
        yield* fileSystem.writeFileString(
          `${repo}/t3.json`,
          JSON.stringify({ defaultThreadEnvMode: "worktree" }),
        );
      for (const workspaceStrategy of [undefined, { type: "root" as const }]) {
        yield* call("t3_thread_launch", {
          title: "Fix",
          projectId,
          ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
        });
      }

      expect(
        launched.map((launch) => launch.workspaceStrategy),
        source,
      ).toMatchObject([{ type: "worktree", baseRef: branch }, { type: "root" }]);
    }

    // When the main checkout sits on a feature/task branch, omitted workspaceStrategy still picks
    // the remote default branch (origin/main) or local main when main-branch-only is enabled.
    const featureRepo = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-launch-feature-head-",
    });
    const featureLaunched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const feature = yield* clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched: featureLaunched,
      workspaceRoot: featureRepo,
      defaultThreadEnvMode: "worktree",
    });
    const featureGit = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provideContext(feature.built));
    for (const args of [
      ["init", "-b", "main"],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ["checkout", "-b", "t3/active-local-task"],
    ]) {
      yield* featureGit.execute({ operation: "test.setupRepo", cwd: featureRepo, args });
    }
    yield* feature.call("t3_thread_launch", {
      title: "Local repo on task branch",
      projectId: feature.projectId,
    });
    expect(featureLaunched.at(-1)?.workspaceStrategy).toMatchObject({
      type: "worktree",
      baseRef: "main",
    });

    const remoteOrigin = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-launch-remote-origin-",
    });
    yield* featureGit.execute({
      operation: "test.setupRepo",
      cwd: remoteOrigin,
      args: ["init", "--bare", "-b", "main"],
    });
    for (const args of [
      ["remote", "add", "origin", remoteOrigin],
      ["push", "-u", "origin", "main"],
      ["remote", "set-head", "origin", "main"],
    ]) {
      yield* featureGit.execute({ operation: "test.setupRepo", cwd: featureRepo, args });
    }
    yield* feature.call("t3_thread_launch", {
      title: "Repo with origin/main on feature branch",
      projectId: feature.projectId,
    });
    expect(featureLaunched.at(-1)?.workspaceStrategy).toMatchObject({
      type: "worktree",
      baseRef: "origin/main",
    });

    // A multi-root project uses an empty neutral workspaceRoot and still honors worktree default.
    const neutralRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-multi-" });
    const multiLaunched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const multi = yield* clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched: multiLaunched,
      workspaceRoot: neutralRoot,
      workspaceConfig: {
        version: 1,
        roots: [
          {
            id: WorkspaceRootId.make("root-a"),
            alias: TrimmedNonEmptyString.make("repo-a"),
            sourcePath: TrimmedNonEmptyString.make(`${neutralRoot}/a`),
            description: "",
            defaultSelected: true,
            accessIntent: "write",
          },
          {
            id: WorkspaceRootId.make("root-b"),
            alias: TrimmedNonEmptyString.make("repo-b"),
            sourcePath: TrimmedNonEmptyString.make(`${neutralRoot}/b`),
            description: "",
            defaultSelected: true,
            accessIntent: "write",
          },
        ],
      },
      defaultThreadEnvMode: "worktree",
    });
    for (const workspaceStrategy of [undefined, { type: "root" as const }]) {
      yield* multi.call("t3_thread_launch", {
        title: "Fix multi-root",
        projectId: multi.projectId,
        ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
      });
    }
    expect(multiLaunched.map((launch) => launch.workspaceStrategy.type)).toEqual([
      "worktree",
      "root",
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a defaulted worktree launch stays shared only when Git says HEAD has no commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const commitArgs = ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty"];
    for (const [checkout, expected] of [
      ["not a repository", "root"],
      ["no commit yet", "root"],
      ["branch tip object missing", "worktree"],
      ["git refuses the repository", "refused"],
    ] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-head-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, built, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        defaultThreadEnvMode: "worktree",
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provideContext(built));
      if (checkout !== "not a repository")
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: ["init", "-b", "main"],
        });
      if (checkout === "branch tip object missing")
        yield* fileSystem.writeFileString(`${repo}/.git/refs/heads/main`, `${"1".repeat(40)}\n`);
      if (checkout === "git refuses the repository") {
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: [...commitArgs, "-m", "init"],
        });
        // Git quotes the broken file's path in its refusal; that path must not read as "not a repository".
        yield* fileSystem.writeFileString(`${repo}/not a git repository`, "[core\n");
        yield* fileSystem.writeFileString(
          `${repo}/.git/config`,
          `[include]\n\tpath = ${repo}/not a git repository\n`,
        );
      }
      const result = (yield* call("t3_thread_launch", { title: "Fix", projectId })).at(-1)?.result;

      if (expected === "refused") {
        expect(result, checkout).toMatchObject({ code: "orchestration_error" });
        expect(launched, checkout).toHaveLength(0);
      } else {
        expect(
          launched.map((launch) => launch.workspaceStrategy.type),
          checkout,
        ).toEqual([expected]);
      }
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a client that is not a linked environment cannot import a thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { projectId, modelSelection, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched: [],
      });
      const result = yield* call("t3_thread_import", {
        source: {
          environmentId: EnvironmentId.make("elsewhere"),
          threadId: ThreadId.make("thread-there"),
          handoffId: "handoff-1",
        },
        projectId,
        title: "Moved",
        modelSelection,
        messages: [],
      });
      expect(result.at(-1)?.result).toMatchObject({ code: "capability_denied" });
    }),
  ),
);

it.effect("a client launches with the fallback for an exhausted default", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: ThreadLaunch.ThreadLaunchInput[] = [];
      const fallbackModel = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.1-sol",
        options: [],
      };
      const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
        instanceId: ProviderInstanceId.make(driver),
        driver: ProviderDriverKind.make(driver),
        enabled: true,
        installed: true,
        status: "ready",
        version: null,
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00Z",
        models: [],
        slashCommands: [],
        skills: [],
        ...(driver === "claudeAgent"
          ? {
              usageLimits: {
                checkedAt: "2026-01-01T00:00:00Z",
                windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
              },
            }
          : {}),
      }));
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        fallbackModel,
        providers,
      });
      const result = yield* call("t3_thread_launch", {
        projectId,
        title: "Fallback",
      });
      expect(result.at(-1)?.result).toMatchObject({
        modelSelection: fallbackModel,
      });
      expect(launched[0]?.modelSelection).toEqual(fallbackModel);
    }),
  ),
);

it.effect("remote delegated and workflow launches reject a zero-quota provider", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const catpawId = ProviderInstanceId.make("claudeAgent");
      const codexId = ProviderInstanceId.make("codex");
      const checkedAt = "2026-01-01T00:00:00.000Z";
      const futureReset = "2099-01-01T00:00:00.000Z";
      const providers: ServerProvider[] = [
        {
          instanceId: catpawId,
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          status: "ready",
          version: null,
          auth: { status: "authenticated" },
          checkedAt,
          models: [],
          slashCommands: [],
          skills: [],
        },
        {
          instanceId: codexId,
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          status: "ready",
          version: null,
          auth: { status: "authenticated" },
          checkedAt,
          models: [],
          slashCommands: [],
          skills: [],
        },
      ];
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        linked: true,
        launched,
        providers,
        usageLimitSources: [
          {
            id: UsageLimitSourceId.make("meituan-oidc"),
            kind: "http",
            label: "Meituan OIDC",
            checkedAt,
            accounts: [],
            quotaAccounts: [
              {
                id: "catpaw-personal",
                label: "CatPaw Console",
                providerInstanceId: catpawId,
                windows: [
                  {
                    id: "catpaw_daily",
                    kind: "other",
                    label: "Daily",
                    usedPercent: 100,
                    resetsAt: futureReset,
                  },
                ],
              },
            ],
          },
        ],
      });

      const delegatedRefused = yield* call("t3_thread_launch", {
        projectId,
        title: "Remote child",
        modelSelection: { instanceId: catpawId, model: "claude-opus" },
        message: "Do work",
        delegatedFrom: {
          environmentId: EnvironmentId.make("env:parent"),
          threadId: ThreadId.make("thread:parent"),
          title: "Parent",
        },
      });
      expect(delegatedRefused.at(-1)?.result).toMatchObject({
        code: "provider_unavailable",
        message: expect.stringContaining("0%"),
      });

      const workflowRefused = yield* call("t3_thread_launch", {
        projectId,
        title: "Remote workflow step",
        modelSelection: { instanceId: catpawId, model: "claude-opus" },
        message: "Run step",
        workflowRun: {
          environmentId: EnvironmentId.make("env:parent"),
          runId: "run-1",
          workflow: "patrol",
          step: "triage",
        },
      });
      expect(workflowRefused.at(-1)?.result).toMatchObject({
        code: "provider_unavailable",
        message: expect.stringContaining("0%"),
      });
      expect(launched).toHaveLength(0);

      // A provider with unknown quota is allowed.
      const allowed = yield* call("t3_thread_launch", {
        projectId,
        title: "Remote workflow fallback",
        modelSelection: { instanceId: codexId, model: "gpt-5.4" },
        message: "Run fallback",
        workflowRun: {
          environmentId: EnvironmentId.make("env:parent"),
          runId: "run-1",
          workflow: "patrol",
          step: "triage-fallback",
        },
      });
      expect(allowed.at(-1)?.result).toMatchObject({
        modelSelection: { instanceId: codexId, model: "gpt-5.4" },
      });
      expect(launched).toHaveLength(1);
    }),
  ),
);

it.effect("an agent cannot delete the built-in scratch project, even with force", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const deleted: Array<ProjectId> = [];
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched: [],
        isScratchProject: (id) => id === ProjectId.make("project:client-target"),
        onDeleteProject: (id) => {
          deleted.push(id);
        },
      });

      const refused = yield* call("t3_project_delete", { projectId, force: true });

      expect(deleted).toEqual([]);
      expect(refused.at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message: expect.stringMatching(/scratch|no project/i),
      });
    }),
  ),
);

it.effect("a project read reports the automatic pull that Settings applies", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        defaultAutoPull: true,
        launched: [],
      });

      const result = yield* call("t3_project_read", { projectId });

      expect(result.at(-1)?.result).toMatchObject({ id: projectId, autoPull: true });
    }),
  ),
);

it.effect("a Bot thread launch records Bot-launched tracking and respects notifyOnCompletion", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const recorded: Array<BotSupervisionLaneService.BotRecordBotLaunchedThreadInput> = [];
      const dispatched: Array<OrchestrationV2Command> = [];
      const launchNotice = yield* Deferred.make<void>();
      const callerId = ThreadId.make("thread:bot-launcher");
      const launchRunId = RunId.make("run:bot-launch");
      const laneService = {
        recordBotLaunchedThread: (
          record: BotSupervisionLaneService.BotRecordBotLaunchedThreadInput,
        ) =>
          Effect.sync(() => {
            recorded.push(record);
          }),
      } as unknown as BotSupervisionLaneService.BotSupervisionLaneService["Service"];
      const callerThread = {
        ...liveThreadShell(callerId, {
          runtimeMode: "full-access",
          interactionMode: "default",
          activeRunId: RunId.make("run:bot-caller"),
        }),
        projectId: ProjectId.make("project:client-target"),
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus",
        },
      };
      const { projectId, modelSelection, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        callerThread,
        botSettings: { botEnabled: true, botThreadId: callerId },
        laneService,
        onDispatch: (command) =>
          Effect.gen(function* () {
            dispatched.push(command);
            if (command.type === "message.dispatch" && command.threadId === callerId) {
              yield* Deferred.succeed(launchNotice, undefined);
            }
          }),
        waitForThread: () =>
          Effect.succeed({ timedOut: false, run: { status: "completed" } } as never),
        launchRunId,
      });
      const launch = (notifyOnCompletion?: boolean) =>
        call("t3_thread_launch", {
          projectId,
          title: "Bot launched",
          modelSelection,
          message: "Go",
          ...(notifyOnCompletion === undefined ? {} : { notifyOnCompletion }),
        });

      yield* launch();
      expect(recorded).toEqual([
        {
          threadId: launched[0]?.threadId,
          suppressCompletionWake: false,
          notifiedRunId: null,
        },
      ]);

      yield* launch(false);
      expect(recorded[1]).toEqual({
        threadId: launched[1]?.threadId,
        suppressCompletionWake: true,
        notifiedRunId: null,
      });

      yield* launch(true);
      expect(recorded[2]).toEqual({
        threadId: launched[2]?.threadId,
        suppressCompletionWake: false,
        notifiedRunId: launchRunId,
      });
      yield* Deferred.await(launchNotice);
      expect(dispatched.some((command) => command.type === "message.dispatch")).toBe(true);
    }),
  ),
);

it.effect(
  "a forwarded Bot launch notifies the caller by default unless notifyOnCompletion is false",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const projectId = ProjectId.make("project:client-target");
        const callerId = ThreadId.make("thread:bot-forwarder");
        const remoteEnvironment = EnvironmentId.make("environment-remote");
        const fakeThreadId = ThreadId.make("thread:remote-launched");
        const modelSelection = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus",
        };
        const callerThread = {
          ...liveThreadShell(callerId, {
            runtimeMode: "full-access",
            interactionMode: "default",
            activeRunId: RunId.make("run:bot-caller"),
          }),
          projectId,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          modelSelection,
        };

        const runCase = (notifyOnCompletion?: boolean) =>
          Effect.gen(function* () {
            const forwarded: Array<{ readonly environmentId: EnvironmentId }> = [];
            const waitCalls: Array<EnvironmentId> = [];
            const dispatched: Array<OrchestrationV2Command> = [];
            const launchNotice = yield* Deferred.make<void>();
            const peerForwarding = {
              call: (
                _scope: unknown,
                _tool: unknown,
                environmentId: EnvironmentId,
                _params: unknown,
              ) =>
                Effect.sync(() => {
                  forwarded.push({ environmentId });
                  return {
                    threadId: fakeThreadId,
                    link: `[Remote](t3-thread://v2/${environmentId}/${fakeThreadId})`,
                    projectId,
                    modelSelection,
                    runId: RunId.make("run:remote"),
                    status: "running",
                  };
                }),
              waitForThread: (_scope: unknown, environmentId: EnvironmentId) =>
                Effect.sync(() => {
                  waitCalls.push(environmentId);
                  return { timedOut: false, resultRun: { status: "completed" } };
                }),
              readThread: () => Effect.succeed({} as never),
              interruptThread: () => Effect.succeed({} as never),
              links: () => Effect.succeed({} as never),
            } as unknown as PeerForwarding.PeerForwarding["Service"];
            const { call } = yield* clientLaunchHarness({
              runtimeModeCeiling: "full-access",
              launched: [],
              callerThread,
              botSettings: { botEnabled: true, botThreadId: callerId },
              peerForwarding,
              onDispatch: (command) =>
                Effect.gen(function* () {
                  dispatched.push(command);
                  if (command.type === "message.dispatch" && command.threadId === callerId) {
                    yield* Deferred.succeed(launchNotice, undefined);
                  }
                }),
            });
            const result = yield* call("t3_thread_launch", {
              environmentId: remoteEnvironment,
              projectId,
              title: "Remote work",
              modelSelection,
              message: "Go",
              ...(notifyOnCompletion === undefined ? {} : { notifyOnCompletion }),
            });
            expect(result.at(-1)?.result).toMatchObject({
              threadId: fakeThreadId,
              projectId,
            });
            expect(forwarded).toEqual([{ environmentId: remoteEnvironment }]);
            if (notifyOnCompletion === false) {
              yield* Effect.yieldNow;
              expect(waitCalls).toEqual([]);
              expect(dispatched).toEqual([]);
            } else {
              yield* Deferred.await(launchNotice);
              expect(waitCalls).toEqual([remoteEnvironment]);
              const notice = dispatched.find((command) => command.type === "message.dispatch");
              expect(notice?.type === "message.dispatch" ? notice.text : "").toContain(
                String(fakeThreadId),
              );
            }
          });

        yield* runCase();
        yield* runCase(false);
      }),
    ),
);

it.live("notifyOnCompletion wakes the caller after a restart resumes the launched thread", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("launch-notice-restart");
    const driver = ProviderDriverKind.make("claudeAgent");
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const modelSelection = { instanceId, model: "claude-test" };
    const projectId = ProjectId.make("project:launch-notice");
    const callerId = ThreadId.make("thread:launch-notice-caller");
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId,
      driver,
      model: modelSelection.model,
      cwd,
      capabilities: ClaudeProviderCapabilities,
      turns,
    });
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-launch-notice-" });
    const databaseLayer = SqlitePersistence.layerFromPath(
      path.join(directory, "state.sqlite"),
    ).pipe(Layer.provide(NodeServices.layer));
    yield* Effect.provide(Effect.void, databaseLayer);
    // Each build is a server on the same database; the second runs startup recovery.
    const makeServer = (restarted: boolean) =>
      McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            McpToolkitSupport.makeMcpTestBaseLayer({
              prefix: "t3-launch-notice-",
              name: "launch-notice-restart",
              databaseLayer,
              adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
              settings: { continueThreadsAfterServerUpdate: true },
              runEffectWorker: true,
              recoverOnStartup: restarted,
            }),
            ProviderRegistryMock.layer([]),
            Layer.succeed(McpInvocationContext.McpInvocationContext, {
              environmentId,
              requestNamespace: "provider-session:launch-notice",
              thread: {
                threadId: callerId,
                providerSessionId: "provider-session:launch-notice",
                providerInstanceId: instanceId,
              },
              client: undefined,
              issuedAt: 0,
              capabilities: new Set(["orchestration" as const]),
            }),
            DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
          ),
        ),
        Layer.fresh,
      );
    const seen = Effect.fnUntraced(function* (
      predicate: (event: OrchestrationV2DomainEvent) => boolean,
    ) {
      const eventSink = yield* EventSink.EventSinkV2;
      return yield* eventSink.stream({ afterSequence: 0 }).pipe(
        Stream.filter(({ event }) => predicate(event)),
        Stream.runHead,
      );
    });

    const turnStarted = Effect.fnUntraced(function* (index: number) {
      const known = new Set(turns.slice(0, index).map((entry) => entry.turn.attemptId));
      yield* seen(
        (event) =>
          event.type === "provider-turn.updated" &&
          event.payload.status === "running" &&
          event.payload.runAttemptId !== null &&
          !known.has(event.payload.runAttemptId),
      );
      return turns[index]!;
    });
    const completeTurn = Effect.fnUntraced(function* ({
      turn,
      events,
    }: McpToolkitSupport.ScriptedStartedTurn) {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { providerTurns } = yield* orchestrator.getThreadProjection(turn.threadId);
      const providerTurn = providerTurns.find((entry) => entry.runAttemptId === turn.attemptId)!;
      const completedAt = yield* DateTime.now;
      yield* Queue.offerAll(events, [
        {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...providerTurn, status: "completed", completedAt },
        },
        {
          type: "turn.terminal",
          driver,
          providerThreadId: providerTurn.providerThreadId,
          providerTurnId: providerTurn.id,
          runOrdinal: turn.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        },
      ]);
      yield* seen(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === turn.runId &&
          event.payload.status === "completed",
      );
    });

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const createdAt = "2026-01-01T00:00:00.000Z";
      yield* (yield* ProjectStore.ProjectStoreV2).apply({
        sequence: 1,
        eventId: EventId.make("seed:project:launch-notice"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "launch-notice",
          workspaceRoot: cwd,
          defaultModelSelection: modelSelection,
          scripts: [],
          createdAt,
          updatedAt: createdAt,
        },
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-caller"),
        threadId: callerId,
        projectId,
        title: "Caller",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-caller"),
        threadId: callerId,
        messageId: MessageId.make("message:start-caller"),
        text: "Launch a thread",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const caller = yield* turnStarted(0);
      const toolkit = yield* ProjectToolkit;
      yield* toolkit
        .handle("t3_thread_launch", {
          title: "Child",
          message: "Long work",
          notifyOnCompletion: true,
        })
        .pipe(Stream.unwrap, Stream.runDrain);
      yield* turnStarted(1);
      yield* completeTurn(caller);
      yield* (yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService)
        .prepareForShutdown;
    }).pipe(Effect.provide(makeServer(false)));

    yield* Effect.gen(function* () {
      const resumed = yield* turnStarted(2);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const child = yield* orchestrator.getThreadProjection(resumed.turn.threadId);
      expect(child.runs.at(-1)?.restartContinuationOfRunId).toBe(turns[1]!.turn.runId);
      yield* completeTurn(resumed);
      const woken = yield* seen(
        (event) =>
          event.type === "run.created" &&
          event.threadId === callerId &&
          event.payload.id !== turns[0]!.turn.runId,
      ).pipe(Effect.timeoutOption("3 seconds"), Effect.map(Option.flatten));
      expect(Option.isSome(woken), "the caller hears that the resumed run ended").toBe(true);
    }).pipe(Effect.provide(makeServer(true)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "auto-routed Bot t3_thread_launch prefers matching-repo peer, notifies completion, strips workspaceContextMode, and pins across replyLost replay",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const projectId = ProjectId.make("project:client-target");
        const callerId = ThreadId.make("thread:bot-auto-route");
        const peerA = EnvironmentId.make("env-peer-a");
        const peerB = EnvironmentId.make("env-peer-b");
        const remoteProjectB = ProjectId.make("project:remote-b");
        const remoteThreadId = ThreadId.make("thread:remote-auto-launched");
        const remoteInstance = ProviderInstanceId.make("codex_byok");
        const localModelSelection = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus",
        };
        const callerThread = {
          ...liveThreadShell(callerId, {
            runtimeMode: "full-access",
            interactionMode: "default",
            activeRunId: RunId.make("run:bot-auto-caller"),
          }),
          projectId,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          modelSelection: localModelSelection,
        };

        const forwardedLaunches: Array<{
          readonly environmentId: EnvironmentId;
          readonly params: Record<string, unknown>;
        }> = [];
        const waitCalls: Array<EnvironmentId> = [];
        const dispatched: Array<OrchestrationV2Command> = [];
        const launchNotice = yield* Deferred.make<void>();
        let failFirstLaunch = true;

        const peerForwarding = {
          call: (
            _scope: unknown,
            tool: { readonly name: string },
            envId: EnvironmentId,
            params: Record<string, unknown>,
          ) => {
            if (tool.name === "t3_project_list") {
              return Effect.succeed({
                projects:
                  envId === peerB
                    ? [
                        {
                          id: remoteProjectB,
                          title: "Matched Repo",
                          workspaceRoot: "/remote/b",
                          repositoryIdentity: { canonicalKey: "github.com/acme/bot-repo" },
                        },
                      ]
                    : [],
                nextCursor: null,
              });
            }
            forwardedLaunches.push({ environmentId: envId, params });
            if (failFirstLaunch) {
              failFirstLaunch = false;
              return Effect.fail(
                new PeerMcpClient.PeerTransportFailure({
                  code: "orchestration_error",
                  message: "Dropped before reply",
                  loss: { kind: "replyLost" },
                }),
              );
            }
            return Effect.succeed({
              threadId: remoteThreadId,
              link: `[Remote](t3-thread://v2/${envId}/${remoteThreadId})`,
              projectId: remoteProjectB,
              modelSelection: { instanceId: remoteInstance, model: "gpt-6.3-astra" },
              runId: RunId.make("run:remote-auto"),
              status: "running",
            });
          },
          waitForThread: (_scope: unknown, envId: EnvironmentId) =>
            Effect.sync(() => {
              waitCalls.push(envId);
              return { timedOut: false, resultRun: { status: "completed" } };
            }),
          readThread: () => Effect.succeed({} as never),
          interruptThread: () => Effect.succeed({} as never),
          links: () => Effect.succeed({} as never),
        } as unknown as PeerForwarding.PeerForwarding["Service"];

        const peerModelCatalog = {
          localCatalog: Effect.succeed({
            environmentId,
            environmentLabel: "Test",
            fetchedAt: "2026-12-29T00:00:00.000Z",
            providers: [],
          }),
          listPeerCatalogs: () =>
            Effect.succeed({
              environments: [
                {
                  environmentId: peerA,
                  label: "PeerA",
                  status: "reachable" as const,
                  access: "full-access" as const,
                  fetchedAt: "2026-12-29T00:00:00.000Z",
                  partial: false,
                  providers: [
                    {
                      providerInstanceId: remoteInstance,
                      driverKind: ProviderDriverKind.make("codex"),
                      displayName: "Codex A",
                      canRunChildTask: true,
                      quotaStatus: "available" as const,
                      unavailableReasons: [],
                      models: [
                        {
                          slug: "gpt-6.3-astra",
                          name: "GPT-6.3 Astra",
                          quotaStatus: "available" as const,
                        },
                      ],
                    },
                  ],
                },
                {
                  environmentId: peerB,
                  label: "PeerB",
                  status: "reachable" as const,
                  access: "full-access" as const,
                  fetchedAt: "2026-12-29T00:00:00.000Z",
                  partial: false,
                  providers: [
                    {
                      providerInstanceId: remoteInstance,
                      driverKind: ProviderDriverKind.make("codex"),
                      displayName: "Codex B",
                      canRunChildTask: true,
                      quotaStatus: "available" as const,
                      unavailableReasons: [],
                      models: [
                        {
                          slug: "gpt-6.3-astra",
                          name: "GPT-6.3 Astra",
                          quotaStatus: "available" as const,
                        },
                      ],
                    },
                  ],
                },
              ],
            }),
          evict: () => Effect.void,
          start: Effect.void,
        } as unknown as PeerModelCatalogService.PeerModelCatalogService["Service"];

        const { call } = yield* clientLaunchHarness({
          runtimeModeCeiling: "full-access",
          launched: [],
          callerThread,
          botSettings: { botEnabled: true, botThreadId: callerId },
          peerModelRoutingPriority: [peerA, peerB],
          peerForwarding,
          peerModelCatalog,
          repositoryIdentities: {
            resolve: () =>
              Effect.succeed({
                canonicalKey: "github.com/acme/bot-repo",
                locator: "https://github.com/acme/bot-repo.git",
              }),
          } as unknown as RepositoryIdentityResolver.RepositoryIdentityResolver["Service"],
          onDispatch: (command) =>
            Effect.gen(function* () {
              dispatched.push(command);
              if (command.type === "message.dispatch" && command.threadId === callerId) {
                yield* Deferred.succeed(launchNotice, undefined);
              }
            }),
        });

        // First call picks PeerB (matching repo beats PeerA priority), strips workspaceContextMode, and hits replyLost.
        const firstRes = yield* call("t3_thread_launch", {
          projectId,
          title: "Bot Ship Astra",
          modelSelection: { instanceId: remoteInstance, model: "gpt-6.3-astra" },
          message: "Ship changes",
          workspaceContextMode: "remote-repo-only",
          clientRequestId: "bot-auto-pin-1",
        });
        expect(firstRes.at(-1)?.result).toMatchObject({ code: "orchestration_error" });
        expect(forwardedLaunches[0]?.environmentId).toBe(peerB);
        expect(forwardedLaunches[0]?.params.projectId).toBe(remoteProjectB);
        expect("workspaceContextMode" in (forwardedLaunches[0]?.params ?? {})).toBe(false);

        // Replay with same clientRequestId hits pinned PeerB and registers Bot completion wake.
        const secondRes = yield* call("t3_thread_launch", {
          projectId,
          title: "Bot Ship Astra",
          modelSelection: { instanceId: remoteInstance, model: "gpt-6.3-astra" },
          message: "Ship changes",
          workspaceContextMode: "remote-repo-only",
          clientRequestId: "bot-auto-pin-1",
        });
        expect(secondRes.at(-1)?.result).toMatchObject({
          threadId: remoteThreadId,
          projectId: remoteProjectB,
        });
        expect(forwardedLaunches[1]?.environmentId).toBe(peerB);
        yield* Deferred.await(launchNotice);
        expect(waitCalls).toEqual([peerB]);
        const notice = dispatched.find((command) => command.type === "message.dispatch");
        expect(notice?.type === "message.dispatch" ? notice.text : "").toContain(
          String(remoteThreadId),
        );
      }),
    ),
);

it.effect("maps ThreadLaunchMissingRequiredToolsError to deterministic provider_unavailable", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { projectId, modelSelection, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        refusedByMissingTools: true,
        launched: [],
      });

      const res = yield* call("t3_thread_launch", {
        projectId,
        title: "Missing tools launch",
        modelSelection,
        message: "Run agent",
      });
      expect(res.at(-1)?.result).toMatchObject({
        code: "provider_unavailable",
        message: expect.stringContaining("github"),
      });
      expect(res.at(-1)?.result).toMatchObject({
        message: expect.stringContaining("review-skill"),
      });
    }),
  ),
);
