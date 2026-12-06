import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  GitRefName,
  IsoDateTime,
  MessageId,
  MilestoneId,
  NodeId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  SourceControlProviderKind,
  ThreadId,
  TrimmedNonEmptyString,
  type MilestoneEvent,
  type OrchestrationProjectShell,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2PendingRuntimeRequestSummary,
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type PullRequestListEntry,
  type ServerProvider,
  type ServerSettings as ServerSettingsType,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { McpSchema, McpServer } from "effect/ai";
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

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as PullRequestWatchService from "../pullRequest/PullRequestWatchService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as FirstMateService from "./FirstMateService.ts";
import * as FirstMateSweeper from "./FirstMateSweeper.ts";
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
  readonly status?: OrchestrationV2ShellThreadStatus;
  readonly activeRunId?: RunId | null;
  readonly latestRunId?: RunId | null;
  readonly pendingRuntimeRequest?: OrchestrationV2PendingRuntimeRequestSummary | null;
  readonly pendingBackgroundTasks?: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly blockedOnThreadWait?: boolean;
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink>;
  readonly updatedAt?: DateTime.Utc;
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
    status: input.status ?? "idle",
    activeRunId: input.activeRunId ?? null,
    latestRunId: input.latestRunId ?? input.activeRunId ?? null,
    pendingRuntimeRequest: input.pendingRuntimeRequest ?? null,
    pendingBackgroundTasks: input.pendingBackgroundTasks ?? [],
    ...(input.blockedOnThreadWait ? { blockedOnThreadWait: true } : {}),
    ...(input.pullRequests !== undefined ? { pullRequests: input.pullRequests } : {}),
    createdBy: "user",
    creationSource: "server",
    createdAt: input.updatedAt ?? NOW_UTC,
    updatedAt: input.updatedAt ?? NOW_UTC,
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
        let launchedInstanceId: ProviderInstanceId | null = null;
        const readyFallbackInstanceId = ProviderInstanceId.make("claudeAgent");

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
              readConfigValue: (_cwd, key) =>
                Effect.succeed(key === "init.defaultBranch" ? "main" : null),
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
                  launchedInstanceId = input.modelSelection.instanceId;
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
              getProviders: Effect.succeed([
                { ...makeProvider(CODEX_INSTANCE_ID), status: "error", installed: false },
                makeProvider(readyFallbackInstanceId),
              ]),
            }),
          ),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* FirstMateService.FirstMateService;
          const first = yield* service.ensure({});
          assert.isTrue(first.created);
          assert.equal(projectIconUpdates, 1);
          assert.equal(launchedInstanceId, readyFallbackInstanceId);
          assert.isTrue(gitCalls.some((args) => args[0] === "init"));
          assert.isTrue(
            gitCalls.some(
              (args) =>
                args.includes("commit") &&
                args.includes("commit.gpgsign=false") &&
                args.includes("user.name=First Mate"),
            ),
          );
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

describe("FirstMateSweeper", () => {
  it.effect(
    "syncs AGENTS.md live when supervision or auto-remediate settings change and skips when absent",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "first-mate-charter-sync-",
        });
        const firstMateDir = path.join(baseDir, "first-mate");
        const agentsPath = path.join(firstMateDir, "AGENTS.md");

        const initialSettings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          firstMateEnabled: true,
          firstMateGlobalSupervision: true,
          firstMateAutoRemediate: true,
        };
        const settingsChanges = yield* Queue.unbounded<ServerSettingsType>();
        const charterWrites = yield* Queue.unbounded<string>();
        let trackCharterWrites = false;
        const notifyingFsLayer = Layer.succeed(FileSystem.FileSystem, {
          ...fileSystem,
          writeFileString: (targetPath, content, options) =>
            fileSystem
              .writeFileString(targetPath, content, options)
              .pipe(
                Effect.tap(() =>
                  trackCharterWrites && targetPath === agentsPath
                    ? Queue.offer(charterWrites, content)
                    : Effect.void,
                ),
              ),
        });

        const layer = FirstMateSweeper.layer.pipe(
          Layer.provide(notifyingFsLayer),
          Layer.provide(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
          Layer.provide(
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed(initialSettings),
              streamChanges: Stream.fromQueue(settingsChanges),
            }),
          ),
          Layer.provide(
            Layer.mock(BackgroundPolicy.BackgroundPolicy)({
              shouldRunHostWork: Effect.succeed(false),
            }),
          ),
          Layer.provide(Layer.mock(ProjectionStore.ProjectionStoreV2)({})),
          Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
          Layer.provide(Layer.mock(PullRequestService.PullRequestService)({})),
          Layer.provide(Layer.mock(PullRequestWatchService.PullRequestWatchService)({})),
          Layer.provide(Layer.mock(Orchestrator.OrchestratorV2)({})),
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(ENV_ID),
            }),
          ),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const sweeper = yield* FirstMateSweeper.FirstMateSweeper;
          yield* sweeper.start();

          // Before AGENTS.md exists, settings changes must not create it.
          yield* Queue.offer(settingsChanges, {
            ...initialSettings,
            firstMateAutoRemediate: false,
          });
          yield* TestClock.adjust(0);
          assert.isFalse(yield* fileSystem.exists(agentsPath));

          // Once AGENTS.md exists, toggling supervision / auto-remediate rewrites it immediately.
          yield* fileSystem.makeDirectory(firstMateDir, { recursive: true });
          yield* fileSystem.writeFileString(agentsPath, "initial");
          trackCharterWrites = true;

          yield* Queue.offer(settingsChanges, {
            ...initialSettings,
            firstMateGlobalSupervision: false,
            firstMateAutoRemediate: false,
          });
          const updated = yield* Queue.take(charterWrites);
          assert.include(updated, "Global supervision is **off**");
          assert.include(updated, "Auto-remediation is **disabled**");

          yield* Queue.offer(settingsChanges, {
            ...initialSettings,
            firstMateGlobalSupervision: true,
            firstMateAutoRemediate: true,
          });
          const restored = yield* Queue.take(charterWrites);
          assert.include(restored, "Global supervision is **enabled**");
          assert.include(restored, "Auto-remediation is **enabled**");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "discovers authored open PRs, attaches watches to matching branch or First Mate once, and wakes on failing orphan PR",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "first-mate-pr-sweep-",
        });
        const firstMateThreadId = ThreadId.make("thread:first-mate");
        const branchThreadId = ThreadId.make("thread:branch-worker");
        const alreadyWatchedThreadId = ThreadId.make("thread:already-watching");
        const projectId = ProjectId.make("project:app");

        const firstMateShell = makeThreadShell({
          id: firstMateThreadId,
          projectId: ProjectId.make("project:first-mate"),
          title: "First Mate",
        });
        const branchShell = makeThreadShell({
          id: branchThreadId,
          projectId,
          title: "Feature branch work",
          branch: "feat/matching-branch",
        });
        const alreadyWatchedShell = makeThreadShell({
          id: alreadyWatchedThreadId,
          projectId,
          title: "Already watched PR",
          pullRequests: [
            {
              host: TrimmedNonEmptyString.make("github.com"),
              repository: TrimmedNonEmptyString.make("acme/app"),
              number: PositiveInt.make(103),
              url: TrimmedNonEmptyString.make("https://github.com/acme/app/pull/103"),
              source: "agent",
              linkedAt: NOW_ISO,
              snapshot: null,
              stack: null,
              watch: {
                startedAt: NOW_ISO,
                headSha: null,
                failedChecks: [],
                passed: false,
                passedChecks: [],
                remarksThrough: NOW_ISO,
                remarkIds: [],
                conflicting: false,
                wakes: NonNegativeInt.make(0),
              },
            },
          ],
        });

        const makePr = (overrides: {
          readonly number: number;
          readonly title: string;
          readonly headBranch: string;
          readonly isDraft?: boolean;
          readonly checksState?: "passing" | "failing" | "pending";
        }): PullRequestListEntry => ({
          provider: SourceControlProviderKind.make("github"),
          host: TrimmedNonEmptyString.make("github.com"),
          projectId,
          projectTitle: TrimmedNonEmptyString.make("App"),
          repository: TrimmedNonEmptyString.make("acme/app"),
          number: PositiveInt.make(overrides.number),
          title: TrimmedNonEmptyString.make(overrides.title),
          url: TrimmedNonEmptyString.make(`https://github.com/acme/app/pull/${overrides.number}`),
          author: null,
          headBranch: GitRefName.make(overrides.headBranch),
          baseBranch: GitRefName.make("main"),
          state: "open",
          isDraft: overrides.isDraft ?? false,
          mergeability: "mergeable",
          additions: NonNegativeInt.make(10),
          deletions: NonNegativeInt.make(2),
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
          viewerReviewRequested: false,
          labels: [],
          ...(overrides.checksState !== undefined ? { checksState: overrides.checksState } : {}),
        });

        const watchCalls: Array<{ readonly threadId: ThreadId; readonly url: string }> = [];
        const wakes =
          yield* Queue.unbounded<
            Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>
          >();

        const appProject = {
          id: projectId,
          title: "App",
          workspaceRoot: "/tmp/acme-app",
          repositoryIdentity: {
            provider: "github",
            host: "github.com",
            owner: "acme",
            name: "app",
          },
        } as unknown as OrchestrationProjectShell;

        const layer = FirstMateSweeper.layer.pipe(
          Layer.provide(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
          Layer.provide(
            ServerSettings.layerTest({
              firstMateEnabled: true,
              firstMateThreadId,
              firstMateGlobalSupervision: true,
              firstMateAutoRemediate: true,
            }),
          ),
          Layer.provide(
            Layer.mock(BackgroundPolicy.BackgroundPolicy)({
              shouldRunHostWork: Effect.succeed(true),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (id) =>
                Effect.succeed(id === firstMateThreadId ? firstMateShell : null),
              getShellSnapshot: () =>
                Effect.succeed({
                  schemaVersion: 1,
                  snapshotSequence: 1,
                  threads: [firstMateShell, branchShell, alreadyWatchedShell],
                  archivedThreads: [],
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              listShells: () => Effect.succeed([appProject]),
            }),
          ),
          Layer.provide(
            Layer.mock(PullRequestService.PullRequestService)({
              withSharedProjectReads: (effect) => effect,
              list: () =>
                Effect.succeed({
                  viewers: {},
                  providers: [],
                  entries: [
                    makePr({
                      number: 101,
                      title: "Matching branch PR",
                      headBranch: "feat/matching-branch",
                      checksState: "pending",
                    }),
                    makePr({
                      number: 102,
                      title: "Orphan failing PR",
                      headBranch: "fix/orphan-ci",
                      checksState: "failing",
                    }),
                    makePr({
                      number: 103,
                      title: "Already watched PR",
                      headBranch: "feat/watched",
                      checksState: "failing",
                    }),
                    makePr({
                      number: 104,
                      title: "Draft PR",
                      headBranch: "wip/draft",
                      isDraft: true,
                      checksState: "failing",
                    }),
                  ],
                  errors: [],
                  truncated: false,
                  nextCursors: {},
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(PullRequestWatchService.PullRequestWatchService)({
              setWatching: (input) =>
                Effect.sync(() => {
                  watchCalls.push({
                    threadId: input.threadId,
                    url: input.target.url ?? "",
                  });
                  return { watching: true, wasWatching: false } as never;
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              dispatch: (command) =>
                command.type === "message.dispatch"
                  ? Queue.offer(wakes, command).pipe(
                      Effect.as({ sequence: 1, storedEvents: [] } as never),
                    )
                  : Effect.succeed({ sequence: 1, storedEvents: [] } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(ENV_ID),
            }),
          ),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const sweeper = yield* FirstMateSweeper.FirstMateSweeper;
          yield* sweeper.start();

          yield* TestClock.adjust("10 minutes");

          assert.deepEqual(watchCalls, [
            { threadId: branchThreadId, url: "https://github.com/acme/app/pull/101" },
            { threadId: firstMateThreadId, url: "https://github.com/acme/app/pull/102" },
          ]);

          const wake = yield* Queue.take(wakes);
          assert.equal(wake.threadId, firstMateThreadId);
          assert.equal(wake.dispatchMode.type, "queue_after_active");
          assert.equal(wake.notification?.source.kind, "monitor");
          assert.equal(wake.notification?.outcome, "failed");
          assert.include(wake.text, "acme/app#102");
          assert.include(wake.text, "CI checks failing");
          assert.notInclude(wake.text, "acme/app#101");
          assert.notInclude(wake.text, "acme/app#103");
          assert.notInclude(wake.text, "acme/app#104");

          // Subsequent sweeps must not re-attach or re-wake already processed PRs.
          yield* TestClock.adjust("10 minutes");
          assert.equal(watchCalls.length, 2);
          assert.equal(yield* Queue.size(wakes), 0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "alerts First Mate once after 20 minutes for stuck running supervised threads and ignores waiting threads",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "first-mate-stale-watchdog-",
        });
        const firstMateThreadId = ThreadId.make("thread:first-mate");
        const stuckThreadId = ThreadId.make("thread:stuck-run");
        const approvalThreadId = ThreadId.make("thread:waiting-approval");
        const subagentParentThreadId = ThreadId.make("thread:waiting-subagent");
        const projectId = ProjectId.make("project:app");
        const startUtc = yield* DateTime.now;

        const firstMateShell = makeThreadShell({
          id: firstMateThreadId,
          projectId,
          title: "First Mate",
          updatedAt: startUtc,
        });
        const stuckShell = makeThreadShell({
          id: stuckThreadId,
          projectId,
          title: "Stuck migration",
          status: "running",
          activeRunId: RunId.make("run:stuck-1"),
          updatedAt: startUtc,
        });
        const waitingApprovalShell = makeThreadShell({
          id: approvalThreadId,
          projectId,
          title: "Needs approval",
          status: "running",
          activeRunId: RunId.make("run:approval-1"),
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("req:approval-1"),
            kind: "command",
            createdAt: startUtc,
          },
          updatedAt: startUtc,
        });
        const waitingSubagentShell = makeThreadShell({
          id: subagentParentThreadId,
          projectId,
          title: "Waiting on scout",
          status: "running",
          activeRunId: RunId.make("run:parent-1"),
          pendingBackgroundTasks: [
            {
              kind: "subagent",
              taskId: "task:scout-1",
              description: "Scout child",
            },
          ],
          updatedAt: startUtc,
        });

        const wakes =
          yield* Queue.unbounded<
            Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>
          >();

        const layer = FirstMateSweeper.layer.pipe(
          Layer.provide(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
          Layer.provide(
            ServerSettings.layerTest({
              firstMateEnabled: true,
              firstMateThreadId,
              firstMateGlobalSupervision: true,
              firstMateAutoRemediate: true,
            }),
          ),
          Layer.provide(
            Layer.mock(BackgroundPolicy.BackgroundPolicy)({
              shouldRunHostWork: Effect.succeed(true),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (id) =>
                Effect.succeed(id === firstMateThreadId ? firstMateShell : null),
              getShellSnapshot: () =>
                Effect.succeed({
                  schemaVersion: 1,
                  snapshotSequence: 1,
                  threads: [firstMateShell, stuckShell, waitingApprovalShell, waitingSubagentShell],
                  archivedThreads: [],
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              listShells: () => Effect.succeed([]),
            }),
          ),
          Layer.provide(Layer.mock(PullRequestService.PullRequestService)({})),
          Layer.provide(Layer.mock(PullRequestWatchService.PullRequestWatchService)({})),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              dispatch: (command) =>
                command.type === "message.dispatch"
                  ? Queue.offer(wakes, command).pipe(
                      Effect.as({ sequence: 1, storedEvents: [] } as never),
                    )
                  : Effect.succeed({ sequence: 1, storedEvents: [] } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(ENV_ID),
            }),
          ),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const sweeper = yield* FirstMateSweeper.FirstMateSweeper;
          yield* sweeper.start();

          // At 15 minutes, nothing is stale yet.
          yield* TestClock.adjust("5 minutes");
          yield* TestClock.adjust("5 minutes");
          yield* TestClock.adjust("5 minutes");
          assert.equal(yield* Queue.size(wakes), 0);

          // At 20 minutes, only the genuinely stuck thread wakes First Mate.
          yield* TestClock.adjust("5 minutes");
          const wake = yield* Queue.take(wakes);
          assert.equal(wake.threadId, firstMateThreadId);
          assert.equal(wake.dispatchMode.type, "queue_after_active");
          assert.equal(wake.notification?.source.kind, "monitor");
          assert.equal(wake.notification?.outcome, "updated");
          assert.include(
            wake.text,
            formatThreadLink({ environmentId: ENV_ID, threadId: stuckThreadId }, "Stuck migration"),
          );
          assert.notInclude(wake.text, approvalThreadId);
          assert.notInclude(wake.text, subagentParentThreadId);

          // Subsequent 5-minute tick must not alert again for the same stalled run.
          yield* TestClock.adjust("5 minutes");
          assert.equal(yield* Queue.size(wakes), 0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("t3_first_mate_status MCP tool", () => {
  it.effect("returns prioritized supervised threads and truncated MEMORY.md snapshot", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "first-mate-status-" });
      const firstMateDir = path.join(baseDir, "first-mate");
      const memoryPath = path.join(firstMateDir, "MEMORY.md");
      yield* fileSystem.makeDirectory(firstMateDir, { recursive: true });
      const longMemory = `# Memory\n${"a".repeat(9_000)}`;
      yield* fileSystem.writeFileString(memoryPath, longMemory);

      const firstMateThreadId = ThreadId.make("thread:first-mate");
      const projectId = ProjectId.make("project:app");
      const approvalThreadId = ThreadId.make("thread:approval");
      const runningThreadId = ThreadId.make("thread:running");
      const failedThreadId = ThreadId.make("thread:failed");
      const prThreadId = ThreadId.make("thread:pr-watch");
      const excludedThreadId = ThreadId.make("thread:excluded");
      const subagentThreadId = ThreadId.make("thread:subagent");

      const shells: ReadonlyArray<OrchestrationV2ThreadShell> = [
        makeThreadShell({ id: firstMateThreadId, projectId, title: "First Mate" }),
        makeThreadShell({
          id: prThreadId,
          projectId,
          title: "Watching PR",
          status: "completed",
          branch: "feat/pr-watch",
          pullRequests: [
            {
              host: TrimmedNonEmptyString.make("github.com"),
              repository: TrimmedNonEmptyString.make("acme/app"),
              number: PositiveInt.make(42),
              url: TrimmedNonEmptyString.make("https://github.com/acme/app/pull/42"),
              source: "agent",
              linkedAt: NOW_ISO,
              snapshot: null,
              stack: null,
              watch: {
                startedAt: NOW_ISO,
                headSha: null,
                failedChecks: [],
                passed: false,
                passedChecks: [],
                remarksThrough: NOW_ISO,
                remarkIds: [],
                conflicting: false,
                wakes: NonNegativeInt.make(0),
              },
            },
          ],
        }),
        makeThreadShell({
          id: failedThreadId,
          projectId,
          title: "Failed build",
          status: "failed",
        }),
        makeThreadShell({
          id: runningThreadId,
          projectId,
          title: "Active refactor",
          status: "running",
        }),
        makeThreadShell({
          id: approvalThreadId,
          projectId,
          title: "Awaiting command approval",
          status: "running",
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("req:1"),
            kind: "command",
            createdAt: NOW_UTC,
          },
        }),
        makeThreadShell({ id: excludedThreadId, projectId, title: "Muted thread" }),
        makeThreadShell({
          id: subagentThreadId,
          projectId,
          title: "Hidden scout",
          relationshipToParent: "subagent",
        }),
      ];

      const scope: McpInvocationScope = {
        environmentId: ENV_ID,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
        requestNamespace: "first-mate-status-test",
        thread: {
          threadId: firstMateThreadId,
          providerSessionId: "sess:fm",
          providerInstanceId: CODEX_INSTANCE_ID,
        },
        client: undefined,
      };
      const mcpClient = McpSchema.McpServerClient.of({
        clientId: 1,
        protocolVersion: "2025-06-18",
        clientCapabilities: {},
        clientInfo: { name: "first-mate-test", version: "1" },
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "first-mate-test", version: "1" },
        },
        getClient: Effect.die("unused"),
      });

      const layer = McpHttpServer.layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
        Layer.provide(
          ServerSettings.layerTest({
            firstMateEnabled: true,
            firstMateThreadId,
            firstMateGlobalSupervision: true,
            firstMateAutoRemediate: true,
            firstMateExcludedThreadIds: [excludedThreadId],
          }),
        ),
        Layer.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getShellSnapshot: () =>
              Effect.succeed({
                schemaVersion: 1,
                snapshotSequence: 1,
                threads: shells,
                archivedThreads: [],
              }),
          }),
        ),
        Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
        Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        ),
        Layer.provide(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const result = yield* server
          .callTool({ name: "t3_first_mate_status", arguments: {} })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );

        assert.notEqual(result.isError, true);
        const content = result.content[0];
        assert.equal(content?.type, "text");
        const parsed = JSON.parse(content?.type === "text" ? content.text : "{}") as {
          readonly enabled: boolean;
          readonly firstMateThreadId: string | null;
          readonly globalSupervision: boolean;
          readonly autoRemediate: boolean;
          readonly excludedThreadIds: ReadonlyArray<string>;
          readonly supervisedThreads: ReadonlyArray<{
            readonly threadId: string;
            readonly hasPendingApprovals: boolean;
            readonly hasPendingUserInput: boolean;
            readonly watchedPullRequests: ReadonlyArray<{
              readonly repository: string;
              readonly number: number;
              readonly url: string;
            }>;
          }>;
          readonly memory: {
            readonly path: string;
            readonly exists: boolean;
            readonly content: string | null;
          };
        };

        assert.isTrue(parsed.enabled);
        assert.equal(parsed.firstMateThreadId, firstMateThreadId);
        assert.isTrue(parsed.globalSupervision);
        assert.isTrue(parsed.autoRemediate);
        assert.deepEqual(parsed.excludedThreadIds, [excludedThreadId]);
        assert.deepEqual(
          parsed.supervisedThreads.map((entry) => entry.threadId),
          [approvalThreadId, runningThreadId, failedThreadId, prThreadId],
        );
        assert.isTrue(parsed.supervisedThreads[0]?.hasPendingApprovals);
        assert.isFalse(parsed.supervisedThreads[0]?.hasPendingUserInput);
        assert.deepEqual(parsed.supervisedThreads[3]?.watchedPullRequests, [
          {
            repository: "acme/app",
            number: 42,
            url: "https://github.com/acme/app/pull/42",
          },
        ]);
        assert.equal(parsed.memory.path, memoryPath);
        assert.isTrue(parsed.memory.exists);
        assert.equal(parsed.memory.content?.length, 8_192);
        assert.isTrue(parsed.memory.content?.startsWith("# Memory\n"));
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
