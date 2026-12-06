import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  IsoDateTime,
  MessageId,
  MilestoneId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type MilestoneEvent,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { formatThreadLink } from "@t3tools/shared/threadLinks";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as FirstMateService from "./FirstMateService.ts";
import * as FirstMateWatchReactor from "./FirstMateWatchReactor.ts";

const CODEX_INSTANCE_ID = ProviderInstanceId.make("codex");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const ENV_ID = EnvironmentId.make("env:first-mate-test");
const NOW_UTC = DateTime.makeUnsafe("2026-08-20T00:00:00.000Z");
const NOW_ISO = IsoDateTime.make("2026-08-20T00:00:00.000Z");

function makeProvider(instanceId: ProviderInstanceId = CODEX_INSTANCE_ID): ServerProvider {
  return {
    instanceId,
    driver: CODEX_DRIVER,
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: NOW_ISO,
    models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    supportedRuntimeModes: ["auto", "full-access", "approval-required"],
  };
}

function makeThreadShell(input: {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly archivedAt?: DateTime.Utc | null;
  readonly deletedAt?: DateTime.Utc | null;
  readonly settledOverride?: "active" | "settled" | null;
  readonly autoSettleDisabledAt?: DateTime.Utc | null;
  readonly relationshipToParent?: "root" | "subagent" | "fork";
  readonly sideChat?: boolean;
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
}): OrchestrationV2ThreadShell {
  return {
    id: input.id,
    projectId: input.projectId,
    title: input.title,
    providerInstanceId: CODEX_INSTANCE_ID,
    modelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: input.branch ?? null,
    worktreePath: input.worktreePath ?? null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: input.id,
      parentThreadId: null,
      parentNodeId: null,
      relationshipToParent: input.relationshipToParent ?? "root",
      ...(input.sideChat ? { sideChat: true } : {}),
    },
    createdBy: "user",
    creationSource: "server",
    createdAt: NOW_UTC,
    updatedAt: NOW_UTC,
    archivedAt: input.archivedAt ?? null,
    deletedAt: input.deletedAt ?? null,
    settledOverride: input.settledOverride ?? null,
    autoSettleDisabledAt: input.autoSettleDisabledAt ?? null,
  } as unknown as OrchestrationV2ThreadShell;
}

describe("FirstMateService", () => {
  it.effect("returns disabled error when firstMateEnabled is false", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "first-mate-disabled-" });

      const layer = FirstMateService.layer.pipe(
        Layer.provide(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
        Layer.provide(ServerSettings.layerTest({ firstMateEnabled: false })),
        Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
        Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
        Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
        Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
        Layer.provide(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([makeProvider()]),
          }),
        ),
        Layer.provide(NodeCrypto.layer),
      );

      const exit = yield* FirstMateService.FirstMateService.pipe(
        Effect.flatMap((service) => service.ensure({})),
        Effect.result,
        Effect.provide(layer),
      );
      assert.isTrue(Result.isFailure(exit));
      if (Result.isFailure(exit)) {
        assert.equal(exit.failure._tag, "FirstMateEnsureError");
        assert.equal(exit.failure.reason, "disabled");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "provisions workspace, creates thread once, disables auto-settle, and reuses while preserving MEMORY.md",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "first-mate-ensure-" });
        const settingsRef = yield* Ref.make({
          ...DEFAULT_SERVER_SETTINGS,
          firstMateEnabled: true,
          firstMateGlobalSupervision: true,
          firstMateAutoRemediate: true,
        });
        const threads = new Map<ThreadId, OrchestrationV2ThreadShell>();
        const dispatched: Array<OrchestrationV2Command> = [];
        const sentPrompts: Array<{ readonly threadId: ThreadId; readonly text: string }> = [];
        const gitCalls: Array<ReadonlyArray<string>> = [];
        let createdProjectId: ProjectId | null = null;
        let projectIconUpdates = 0;

        const settingsLayer = Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Ref.get(settingsRef),
          updateSettings: (patch) =>
            Ref.updateAndGet(settingsRef, (current) => ({
              ...current,
              ...(patch.firstMateEnabled !== undefined
                ? { firstMateEnabled: patch.firstMateEnabled }
                : {}),
              ...(patch.firstMateThreadId !== undefined
                ? { firstMateThreadId: patch.firstMateThreadId }
                : {}),
              ...(patch.firstMateGlobalSupervision !== undefined
                ? { firstMateGlobalSupervision: patch.firstMateGlobalSupervision }
                : {}),
              ...(patch.firstMateAutoRemediate !== undefined
                ? { firstMateAutoRemediate: patch.firstMateAutoRemediate }
                : {}),
            })),
        });

        const layer = FirstMateService.layer.pipe(
          Layer.provide(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
          Layer.provide(settingsLayer),
          Layer.provide(
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              readConfigValue: () => Effect.succeed("main"),
              execute: ({ cwd, args }) =>
                Effect.gen(function* () {
                  gitCalls.push(args);
                  if (args[0] === "init") {
                    yield* fileSystem
                      .makeDirectory(path.join(cwd, ".git"), { recursive: true })
                      .pipe(Effect.orDie);
                  }
                  return { exitCode: 0, stdout: "", stderr: "" } as never;
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              bootstrap: (input) =>
                Effect.sync(() => {
                  if (createdProjectId === null) {
                    createdProjectId = input.projectId;
                    return { project: { id: input.projectId } as never, created: true };
                  }
                  return { project: { id: createdProjectId } as never, created: false };
                }),
              update: () =>
                Effect.sync(() => {
                  projectIconUpdates += 1;
                  return {} as never;
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (threadId) => Effect.succeed(threads.get(threadId) ?? null),
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command as OrchestrationV2Command);
                  if (command.type === "thread.auto-settle.set") {
                    const existing = threads.get(command.threadId);
                    if (existing !== undefined) {
                      threads.set(command.threadId, {
                        ...existing,
                        autoSettleDisabledAt: command.enabled ? null : NOW_UTC,
                      });
                    }
                  }
                  return { sequence: dispatched.length, storedEvents: [] } as never;
                }),
              sendToThread: (input) =>
                Effect.sync(() => {
                  sentPrompts.push({ threadId: input.threadId, text: input.text });
                  return {} as never;
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: (input) =>
                Effect.sync(() => {
                  const threadId = input.threadId!;
                  const shell = makeThreadShell({
                    id: threadId,
                    projectId: input.projectId,
                    title: input.title,
                  });
                  threads.set(threadId, shell);
                  return {
                    threadId,
                    resumed: false,
                    projection: { thread: shell, runs: [] } as never,
                  };
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([makeProvider()]),
            }),
          ),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* FirstMateService.FirstMateService;
          const first = yield* service.ensure({});
          assert.isTrue(first.created);
          assert.equal(projectIconUpdates, 1);
          assert.isTrue(gitCalls.some((args) => args[0] === "init"));
          assert.isTrue(
            dispatched.some(
              (cmd) =>
                cmd.type === "thread.auto-settle.set" &&
                cmd.threadId === first.threadId &&
                cmd.enabled === false,
            ),
          );
          assert.equal((yield* Ref.get(settingsRef)).firstMateThreadId, first.threadId);

          const workspaceRoot = path.resolve(baseDir, "first-mate");
          const agentsMd = yield* fileSystem.readFileString(path.join(workspaceRoot, "AGENTS.md"));
          const memoryPath = path.join(workspaceRoot, "MEMORY.md");
          const starterMemory = yield* fileSystem.readFileString(memoryPath);
          assert.include(agentsMd, "First Mate Charter");
          assert.include(agentsMd, "Auto-remediation is **enabled**");
          assert.include(starterMemory, "First Mate Memory");

          // User edits MEMORY.md and toggles auto-remediate off.
          yield* fileSystem.writeFileString(memoryPath, "# Custom Captain Notes\nKeep this!\n");
          yield* Ref.update(settingsRef, (current) => ({
            ...current,
            firstMateAutoRemediate: false,
          }));

          const second = yield* service.ensure({ prompt: "Check fleet status" });
          assert.isFalse(second.created);
          assert.equal(second.threadId, first.threadId);
          assert.equal(second.projectId, first.projectId);
          assert.deepEqual(sentPrompts, [{ threadId: first.threadId, text: "Check fleet status" }]);

          // AGENTS.md refreshes from settings while MEMORY.md is preserved untouched.
          const refreshedAgentsMd = yield* fileSystem.readFileString(
            path.join(workspaceRoot, "AGENTS.md"),
          );
          const preservedMemory = yield* fileSystem.readFileString(memoryPath);
          assert.include(refreshedAgentsMd, "Auto-remediation is **disabled**");
          assert.equal(preservedMemory, "# Custom Captain Notes\nKeep this!\n");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("FirstMateWatchReactor", () => {
  it.effect(
    "coalesces supervised wakes via TestClock, ignores self/subagents/excluded threads, and enforces 3-wake anti-loop cap",
    () =>
      Effect.gen(function* () {
        const firstMateThreadId = ThreadId.make("thread:first-mate");
        const workerThreadId = ThreadId.make("thread:worker-1");
        const excludedThreadId = ThreadId.make("thread:excluded-1");
        const subagentThreadId = ThreadId.make("thread:subagent-1");
        const projectId = ProjectId.make("project:app");

        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [
            firstMateThreadId,
            makeThreadShell({ id: firstMateThreadId, projectId, title: "First Mate" }),
          ],
          [workerThreadId, makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI" })],
          [excludedThreadId, makeThreadShell({ id: excludedThreadId, projectId, title: "Muted" })],
          [
            subagentThreadId,
            makeThreadShell({
              id: subagentThreadId,
              projectId,
              title: "Scout",
              relationshipToParent: "subagent",
            }),
          ],
        ]);

        const wakes =
          yield* Queue.unbounded<
            Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>
          >();
        const domainEventQueue = yield* Queue.unbounded<OrchestrationV2DomainEvent>();

        const layer = FirstMateWatchReactor.layer.pipe(
          Layer.provideMerge(MilestoneHub.layer),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(domainEventQueue),
              dispatch: (command) =>
                command.type === "message.dispatch"
                  ? Queue.offer(wakes, command).pipe(
                      Effect.as({ sequence: 1, storedEvents: [] } as never),
                    )
                  : Effect.succeed({ sequence: 1, storedEvents: [] } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
            }),
          ),
          Layer.provide(
            ServerSettings.layerTest({
              firstMateEnabled: true,
              firstMateThreadId,
              firstMateGlobalSupervision: true,
              firstMateAutoRemediate: true,
              firstMateExcludedThreadIds: [excludedThreadId],
              firstMateWatchedThreadIds: [],
            }),
          ),
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(ENV_ID),
            }),
          ),
          Layer.provide(NodeCrypto.layer),
        );

        let milestoneSeq = 0;
        const nextId = () => MilestoneId.make(`milestone:${++milestoneSeq}`);

        const runSettled = (
          threadId: ThreadId,
          outcome: "completed" | "failed",
          isSubagentChild = false,
        ): MilestoneEvent => ({
          id: nextId(),
          type: "thread.run_settled",
          occurredAt: NOW_ISO,
          projectId,
          threadId,
          parentThreadId: null,
          actor: { type: "agent" },
          isSubagentChild,
          runId: RunId.make(`run:${milestoneSeq}`),
          outcome,
        });

        const needsInput = (
          threadId: ThreadId,
          kind: "user_input" | "approval",
        ): MilestoneEvent => ({
          id: nextId(),
          type: "thread.needs_input",
          occurredAt: NOW_ISO,
          projectId,
          threadId,
          parentThreadId: null,
          actor: { type: "agent" },
          isSubagentChild: false,
          requestId: RuntimeRequestId.make(`req:${milestoneSeq}`),
          kind,
        });

        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* FirstMateWatchReactor.FirstMateWatchReactor;
          yield* reactor.start();

          const advanceCoalesce = Effect.gen(function* () {
            yield* TestClock.adjust(0);
            yield* TestClock.adjust("2 seconds");
          });

          // Ignored events: self, subagent child flag, subagent thread shell, excluded thread.
          yield* hub.publish(runSettled(firstMateThreadId, "completed"));
          yield* hub.publish(runSettled(workerThreadId, "completed", true));
          yield* hub.publish(runSettled(subagentThreadId, "completed"));
          yield* hub.publish(runSettled(excludedThreadId, "completed"));

          // Two supervised events within the 2-second coalesce window.
          yield* hub.publish(runSettled(workerThreadId, "completed"));
          yield* hub.publish(needsInput(workerThreadId, "approval"));

          yield* advanceCoalesce;
          const firstWake = yield* Queue.take(wakes);
          assert.equal(firstWake.threadId, firstMateThreadId);
          assert.equal(firstWake.dispatchMode.type, "queue_after_active");
          assert.equal(firstWake.notification?.source.kind, "monitor");
          assert.include(
            firstWake.text,
            formatThreadLink({ environmentId: ENV_ID, threadId: workerThreadId }, "Fix CI"),
          );
          assert.include(firstWake.text, "Run completed");
          assert.include(firstWake.text, "Waiting for human approval");
          assert.notInclude(firstWake.text, excludedThreadId);
          assert.notInclude(firstWake.text, subagentThreadId);
          assert.equal(yield* Queue.size(wakes), 0);

          // Anti-loop cap: 3 normal failure wakes, 4th escalates, 5th is suppressed.
          for (let attempt = 1; attempt <= 3; attempt += 1) {
            yield* hub.publish(runSettled(workerThreadId, "failed"));
            yield* advanceCoalesce;
            const wake = yield* Queue.take(wakes);
            assert.equal(wake.notification?.outcome, "failed");
            assert.notInclude(wake.text, "retry limit reached");
          }

          yield* hub.publish(runSettled(workerThreadId, "failed"));
          yield* advanceCoalesce;
          const escalation = yield* Queue.take(wakes);
          assert.include(escalation.text, "auto-remediation retry limit reached");

          // 5th consecutive failure is suppressed.
          yield* hub.publish(runSettled(workerThreadId, "failed"));
          yield* advanceCoalesce;
          assert.equal(yield* Queue.size(wakes), 0);

          // User message resets the failure counter.
          yield* Queue.offer(domainEventQueue, {
            id: EventId.make("evt:user-msg"),
            type: "message.updated",
            threadId: workerThreadId,
            occurredAt: NOW_UTC,
            payload: {
              id: MessageId.make("msg:user-reset"),
              threadId: workerThreadId,
              runId: null,
              nodeId: null,
              role: "user",
              text: "Try a different approach",
              attachments: [],
              streaming: false,
              createdBy: "user",
              creationSource: "web",
              createdAt: NOW_UTC,
              updatedAt: NOW_UTC,
            },
          } satisfies OrchestrationV2DomainEvent);
          yield* TestClock.adjust(0);

          yield* hub.publish(runSettled(workerThreadId, "failed"));
          yield* advanceCoalesce;
          const postReset = yield* Queue.take(wakes);
          assert.notInclude(postReset.text, "retry limit reached");
        }).pipe(Effect.provide(layer));
      }),
  );
});

describe("Cross-project delegate_task", () => {
  it.effect(
    "dispatches delegated_task.request targeting another project with root workspace strategy",
    () =>
      Effect.gen(function* () {
        const firstMateProjectId = ProjectId.make("project:first-mate");
        const targetProjectId = ProjectId.make("project:target-app");
        const parentThreadId = ThreadId.make("thread:first-mate");
        const parentRunId = RunId.make("run:parent");
        const parentNodeId = NodeId.make("node:parent");
        const childThreadId = ThreadId.make("thread:child-target");
        const childRunId = RunId.make("run:child-target");

        const dispatched: Array<OrchestrationV2Command> = [];
        const preparedRuns: Array<{ readonly threadId: ThreadId; readonly runId: RunId }> = [];

        const parentProjection = {
          thread: makeThreadShell({
            id: parentThreadId,
            projectId: firstMateProjectId,
            title: "First Mate",
            branch: "main",
            worktreePath: "/tmp/first-mate",
          }),
          runs: [
            {
              id: parentRunId,
              threadId: parentThreadId,
              status: "running",
              rootNodeId: parentNodeId,
              providerInstanceId: CODEX_INSTANCE_ID,
              ordinal: 1,
            },
          ],
          subagents: [],
          contextTransfers: [],
          messages: [],
          runtimeRequests: [],
          providerThreads: [],
          providerTurns: [],
          turnItems: [],
          nodes: [],
        } as unknown as OrchestrationV2ThreadProjection;

        const childProjection = {
          thread: makeThreadShell({
            id: childThreadId,
            projectId: targetProjectId,
            title: "Inspect build status",
            relationshipToParent: "subagent",
          }),
          runs: [
            {
              id: childRunId,
              threadId: childThreadId,
              status: "preparing",
              delegatedTaskId: NodeId.make("node:task-1"),
              providerInstanceId: CODEX_INSTANCE_ID,
              ordinal: 1,
            },
          ],
          subagents: [],
          contextTransfers: [],
          messages: [],
          runtimeRequests: [],
          providerThreads: [],
          providerTurns: [],
          turnItems: [],
          nodes: [],
        } as unknown as OrchestrationV2ThreadProjection;

        const scope: McpInvocationScope = {
          environmentId: ENV_ID,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
          requestNamespace: "first-mate-mcp",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "sess:1",
            providerInstanceId: CODEX_INSTANCE_ID,
          },
          client: undefined,
        };

        const layer = OrchestratorMcpService.layer.pipe(
          Layer.provide(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: (threadId) =>
                Effect.succeed(threadId === childThreadId ? childProjection : parentProjection),
              hasReceipt: () => Effect.succeed(false),
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command as OrchestrationV2Command);
                  const task: OrchestrationV2Subagent = {
                    id: NodeId.make("node:task-1"),
                    threadId: parentThreadId,
                    runId: parentRunId,
                    parentNodeId,
                    origin: "app_owned",
                    createdBy: "agent",
                    driver: CODEX_DRIVER,
                    providerInstanceId: CODEX_INSTANCE_ID,
                    providerThreadId: null,
                    childThreadId,
                    nativeTaskRef: null,
                    prompt: "Inspect build status",
                    title: "Inspect build status",
                    model: "gpt-5.4",
                    modelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" },
                    status: "running",
                    result: null,
                    startedAt: NOW_UTC,
                    completedAt: null,
                    updatedAt: NOW_UTC,
                  };
                  (parentProjection.subagents as Array<OrchestrationV2Subagent>).push(task);
                  return {
                    sequence: 1,
                    storedEvents: [
                      { event: { type: "subagent.updated", payload: task } },
                      {
                        event: {
                          type: "run.created",
                          threadId: childThreadId,
                          payload: {
                            id: childRunId,
                            workspacePreparation: { type: "root" },
                          },
                        },
                      },
                    ],
                  } as never;
                }),
            }),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([makeProvider()]),
              refreshInstance: () => Effect.succeed([makeProvider()]),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              list: () => Effect.succeed([CODEX_INSTANCE_ID]),
              get: () => Effect.succeed({ instanceId: CODEX_INSTANCE_ID } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              getById: (id) =>
                Effect.succeed(
                  id === targetProjectId
                    ? Option.some({
                        id: targetProjectId,
                        title: "Target App",
                        workspaceRoot: "/tmp/target-app",
                      } as never)
                    : Option.none(),
                ),
              workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              prepareRun: (input) =>
                Effect.sync(() => {
                  preparedRuns.push({ threadId: input.threadId, runId: input.runId });
                }),
            }),
          ),
          Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
          Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
          Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
          Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* mcp.delegateTask(scope, {
            task: "Inspect build status",
            target: { projectId: targetProjectId },
            mode: "async",
            clientRequestId: "cross-project-scout",
          });
          assert.equal(result.childThreadId, childThreadId);
          const req = dispatched[0];
          assert.isDefined(req);
          assert.equal(req?.type, "delegated_task.request");
          if (req?.type === "delegated_task.request") {
            assert.equal(req.projectId, targetProjectId);
            assert.deepEqual(req.workspaceStrategy, { type: "root" });
          }
          assert.deepEqual(preparedRuns, [{ threadId: childThreadId, runId: childRunId }]);
        }).pipe(Effect.provide(layer));
      }),
  );
});
