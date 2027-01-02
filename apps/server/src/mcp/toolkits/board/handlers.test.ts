import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  BoardId,
  BoardMemberHandle,
  COORDINATION_BOARD_DEFAULT_GUARDRAILS,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type AuthMcpClientAccess,
  type CoordinationBoardPostMessageResult,
  type CoordinationBoardReadResult,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ServerProvider,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { McpSchema, McpServer } from "effect/ai";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CoordinationBoardService from "../../../orchestration-v2/board/CoordinationBoardService.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as Invocation from "../../McpInvocationContext.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import { BoardToolkit } from "./tools.ts";

const envId = EnvironmentId.make("env-local");
const remoteEnvId = EnvironmentId.make("env-remote");

type ModeLimits = { readonly runtimeMode: string; readonly interactionMode: string };

interface RemoteCall {
  readonly environmentId: EnvironmentId;
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  readonly limits: ModeLimits;
}

interface ShellOverrides {
  readonly status?: OrchestrationV2ThreadShell["status"];
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly activeRunId?: RunId | null;
  readonly title?: string;
  readonly linkOrigin?: OrchestrationV2LinkOrigin;
}

const makeShell = (id: string, overrides: ShellOverrides = {}): OrchestrationV2ThreadShell =>
  ({
    id: ThreadId.make(id),
    projectId: ProjectId.make("project-test"),
    title: overrides.title ?? `Thread ${id}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-test" },
    runtimeMode: overrides.runtimeMode ?? "full-access",
    interactionMode: overrides.interactionMode ?? "default",
    status: overrides.status ?? "running",
    activeRunId:
      overrides.activeRunId === undefined ? RunId.make(`run:${id}`) : overrides.activeRunId,
    deletedAt: null,
    archivedAt: null,
    settledAt: null,
    pendingRuntimeRequest: null,
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
    latestRunId: null,
    latestRunCompletedAt: null,
    ...(overrides.linkOrigin === undefined ? {} : { linkOrigin: overrides.linkOrigin }),
  }) as unknown as OrchestrationV2ThreadShell;

type ForwardResponder = (
  toolName: string,
  environmentId: EnvironmentId,
  params: unknown,
) => Effect.Effect<unknown, OrchestratorMcpFailure>;

const makeKit = () => {
  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>();
  const links = new Map<
    EnvironmentId,
    { readonly label: string; readonly expiresAt: DateTime.Utc; readonly lastError: string | null }
  >();
  const remoteCalls: Array<RemoteCall> = [];
  const forwardedCalls: Array<{
    readonly environmentId: EnvironmentId;
    readonly tool: string;
    readonly params: unknown;
  }> = [];
  let forwardResponder: ForwardResponder = () =>
    Effect.die("PeerForwarding must not be called by this test");

  const setShell = (id: string, overrides: ShellOverrides = {}): ThreadId => {
    const threadId = ThreadId.make(id);
    shells.set(threadId, makeShell(id, overrides));
    return threadId;
  };
  const setLink = (environmentId: EnvironmentId, label: string) => {
    links.set(environmentId, {
      label,
      expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
      lastError: null,
    });
  };
  const clearLinks = () => links.clear();

  const projectionLayer = Layer.succeed(
    ProjectionStore.ProjectionStoreV2,
    ProjectionStore.ProjectionStoreV2.of({
      getThreadShell: (threadId: ThreadId) => Effect.succeed(shells.get(threadId) ?? null),
      getThreadRecords: () =>
        Effect.succeed({ subagents: [], runtimeRequests: [], providerTurns: [] } as never),
    } as never),
  );

  const threadLayer = Layer.succeed(
    ThreadManagementService.ThreadManagementService,
    ThreadManagementService.ThreadManagementService.of({
      getThreadShell: (threadId: ThreadId) => Effect.succeed(shells.get(threadId) ?? null),
      getThreadRecords: () => Effect.succeed({ runtimeRequests: [], providerTurns: [] } as never),
      sendToThread: () => Effect.succeed({} as never),
    } as never),
  );

  const peerMcpLayer = Layer.succeed(
    PeerMcpClient.PeerMcpClient,
    PeerMcpClient.PeerMcpClient.of({
      call: (input: RemoteCall) =>
        Effect.gen(function* () {
          remoteCalls.push({
            environmentId: input.environmentId,
            tool: input.tool,
            arguments: input.arguments,
            limits: {
              runtimeMode: input.limits.runtimeMode,
              interactionMode: input.limits.interactionMode,
            },
          });
          return yield* Effect.succeed({} as unknown);
        }),
    } as never),
  );

  const peerLinksLayer = Layer.succeed(
    PeerLinks.PeerLinks,
    PeerLinks.PeerLinks.of({
      get: (environmentId: EnvironmentId) =>
        Effect.succeed(Option.fromNullishOr(links.get(environmentId))),
      list: Effect.succeed([]),
      disabled: undefined,
    } as never),
  );

  const envLayer = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(envId),
    getDescriptor: Effect.succeed({
      environmentId: envId,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0-test",
      capabilities: { repositoryIdentity: true },
    }),
  } as unknown as ServerEnvironment.ServerEnvironment["Service"]);

  const realForwardingLayer = PeerForwarding.layer.pipe(
    Layer.provideMerge(peerMcpLayer),
    Layer.provideMerge(peerLinksLayer),
    Layer.provideMerge(threadLayer),
    Layer.provideMerge(envLayer),
    Layer.provideMerge(NodeCrypto.layer),
  );
  const peerForwardingLayer = Layer.effect(
    PeerForwarding.PeerForwarding,
    Effect.map(PeerForwarding.PeerForwarding, (real) =>
      PeerForwarding.PeerForwarding.of({
        ...real,
        call: (_scope, tool, environmentId, params) => {
          forwardedCalls.push({ environmentId, tool: tool.name, params });
          return forwardResponder(tool.name, environmentId, params) as Effect.Effect<
            never,
            OrchestratorMcpFailure
          >;
        },
      }),
    ),
  ).pipe(Layer.provide(realForwardingLayer));

  const serviceLayer = CoordinationBoardService.layer.pipe(
    Layer.provideMerge(projectionLayer),
    Layer.provideMerge(threadLayer),
    Layer.provideMerge(peerMcpLayer),
    Layer.provideMerge(peerLinksLayer),
    Layer.provideMerge(envLayer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(NodeServices.layer),
  );

  const layer = McpHttpServer.layerBoardToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(serviceLayer),
    Layer.provideMerge(peerForwardingLayer),
  );

  return {
    layer,
    setShell,
    setLink,
    clearLinks,
    remoteCalls,
    forwardedCalls,
    setForwardResponder: (responder: ForwardResponder) => {
      forwardResponder = responder;
    },
  };
};

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const threadScope = (
  threadId: ThreadId,
  overrides: Partial<Invocation.McpInvocationScope> = {},
): Invocation.McpInvocationScope => ({
  environmentId: envId,
  requestNamespace: "test-session",
  issuedAt: 0,
  thread: {
    threadId,
    providerSessionId: "session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"] as const),
  ...overrides,
});

const linkedScope = (input: {
  readonly environmentId?: EnvironmentId;
  readonly threadId: ThreadId;
  readonly label?: string;
  readonly access?: AuthMcpClientAccess;
  readonly narrowedTo?: {
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
  };
  readonly senderThread?: boolean;
  readonly peerEnvironmentId?: EnvironmentId | null;
}): Invocation.McpInvocationScope => ({
  environmentId: envId,
  requestNamespace: "linked-session",
  issuedAt: 0,
  thread: undefined,
  client: {
    sessionId: "link-session",
    label: input.label ?? "Remote machine",
    access: input.access ?? "full-access",
    linked: true,
    ...(input.peerEnvironmentId === null
      ? {}
      : { peerEnvironmentId: input.peerEnvironmentId ?? input.environmentId ?? remoteEnvId }),
    ...(input.senderThread === false
      ? {}
      : {
          senderThread: {
            environmentId: input.environmentId ?? remoteEnvId,
            threadId: input.threadId,
            title: "Remote thread",
          },
        }),
    ...(input.narrowedTo === undefined ? {} : { narrowedTo: input.narrowedTo }),
  },
  capabilities: new Set(["orchestration"] as const),
});

const outsideScope = (access: AuthMcpClientAccess): Invocation.McpInvocationScope => ({
  environmentId: envId,
  requestNamespace: "outside-session",
  issuedAt: 0,
  thread: undefined,
  client: {
    sessionId: "outside-session",
    label: "Outside client",
    access,
  },
  capabilities: new Set(["orchestration"] as const),
});

const failureOf = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text"
    ? (JSON.parse(text.text) as { readonly code?: string; readonly message?: string })
    : undefined;
};

const successOf = <T>(result: McpSchema.CallToolResult): T => {
  if (result.isError === true) {
    throw new Error(`Expected success, got ${JSON.stringify(result.content)}`);
  }
  if (result.structuredContent !== undefined) return result.structuredContent as T;
  const text = result.content[0];
  return JSON.parse(text?.type === "text" ? text.text : "null") as T;
};

const callTool = (
  server: McpServer.McpServer["Service"],
  name: "board_setup" | "board_post" | "board_read",
  args: Record<string, unknown>,
  scope: Invocation.McpInvocationScope,
) =>
  server
    .callTool({ name, arguments: args })
    .pipe(
      Effect.provideService(Invocation.McpInvocationContext, scope),
      Effect.provideService(McpSchema.McpServerClient, client),
    );

const closedCircuit = {
  status: "closed" as const,
  autoWakesInWindow: 0,
  autoWakesLimit: 12,
  pairStreakMax: 0,
  pairStreakLimit: 4,
  trippedAt: null,
  trippedReason: null,
  trippedPair: null,
};

describe("BoardToolkit", () => {
  it.effect(
    "board_setup creates a board with local and remote members and enforces coordinator, mode, and link fences",
    () =>
      Effect.gen(function* () {
        const kit = makeKit();
        const owner = kit.setShell("owner");
        const worker = kit.setShell("worker", { runtimeMode: "approval-required" });
        const limitedOwner = kit.setShell("limited-owner", { runtimeMode: "auto" });
        const wider = kit.setShell("wider", { runtimeMode: "full-access" });
        const fencedOwner = kit.setShell("fenced-owner", {
          linkOrigin: { sessionId: "link-a", label: "Peer A", access: "auto-accept-edits" },
        });
        const foreign = kit.setShell("foreign", {
          linkOrigin: { sessionId: "link-b", label: "Peer B", access: "auto-accept-edits" },
        });
        kit.setLink(remoteEnvId, "Remote");

        yield* Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const created = yield* callTool(
            server,
            "board_setup",
            {
              title: "Ship it",
              members: [
                { handle: "worker", role: "builder", threadId: worker, environmentId: envId },
                {
                  handle: "remote-helper",
                  threadId: ThreadId.make("remote-thread"),
                  environmentId: remoteEnvId,
                },
              ],
            },
            threadScope(owner),
          );
          const board = successOf<{
            readonly boardId: string;
            readonly hostEnvironmentId: string;
            readonly ownerThreadId: string;
            readonly status: string;
            readonly members: ReadonlyArray<Record<string, unknown>>;
          }>(created);
          expect(board.hostEnvironmentId).toBe(envId);
          expect(board.ownerThreadId).toBe(owner);
          expect(board.status).toBe("active");
          expect(board.members.map((member) => member.handle)).toEqual(
            expect.arrayContaining(["coordinator", "worker", "remote-helper"]),
          );
          expect(board.members).toHaveLength(3);
          expect(board.members.find((member) => member.handle === "worker")).toMatchObject({
            role: "builder",
            environmentId: envId,
            threadId: worker,
          });
          expect(board.members.find((member) => member.handle === "remote-helper")).toMatchObject({
            environmentId: remoteEnvId,
            environmentLabel: "Remote",
          });

          const nonOwner = yield* callTool(
            server,
            "board_setup",
            { title: "Hijack" },
            threadScope(worker),
          );
          expect(nonOwner.isError).toBe(true);
          expect(failureOf(nonOwner)).toMatchObject({ code: "capability_denied" });

          const escalated = yield* callTool(
            server,
            "board_setup",
            { members: [{ handle: "wider", threadId: wider }] },
            threadScope(limitedOwner),
          );
          expect(escalated.isError).toBe(true);
          expect(failureOf(escalated)).toMatchObject({ code: "runtime_mode_escalation_denied" });

          const fenced = yield* callTool(
            server,
            "board_setup",
            { members: [{ handle: "foreign", threadId: foreign }] },
            threadScope(fencedOwner),
          );
          expect(fenced.isError).toBe(true);
          expect(failureOf(fenced)).toMatchObject({ code: "capability_denied" });
        }).pipe(Effect.provide(kit.layer));
      }),
  );

  it.effect(
    "board_post and board_read work for members, auto-resolve a single board, and reject non-members",
    () =>
      Effect.gen(function* () {
        const kit = makeKit();
        const owner = kit.setShell("owner");
        const worker = kit.setShell("worker");
        const outsider = kit.setShell("outsider");

        yield* Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          yield* callTool(
            server,
            "board_setup",
            { members: [{ handle: "worker", threadId: worker }] },
            threadScope(owner),
          );

          const posted = yield* callTool(
            server,
            "board_post",
            { body: "handoff #1", mentions: ["@worker"] },
            threadScope(owner),
          );
          expect(successOf<CoordinationBoardPostMessageResult>(posted)).toMatchObject({
            seq: 1,
          });

          const ack = yield* callTool(
            server,
            "board_post",
            { body: "ack @coordinator", mentions: ["coordinator"] },
            threadScope(worker),
          );
          expect(successOf<CoordinationBoardPostMessageResult>(ack)).toMatchObject({
            seq: 2,
          });

          const read = yield* callTool(server, "board_read", { sinceSeq: 0 }, threadScope(worker));
          const result = successOf<CoordinationBoardReadResult>(read);
          expect(result.messages.map((message) => message.seq)).toEqual([1, 2]);
          expect(result.members.map((member) => member.handle)).toEqual(
            expect.arrayContaining(["coordinator", "worker"]),
          );

          const nonMemberRead = yield* callTool(
            server,
            "board_read",
            { boardId: result.boardId },
            threadScope(outsider),
          );
          expect(nonMemberRead.isError).toBe(true);
          expect(failureOf(nonMemberRead)).toMatchObject({ code: "capability_denied" });

          const nonMemberPost = yield* callTool(
            server,
            "board_post",
            { boardId: result.boardId, body: "nope" },
            threadScope(outsider),
          );
          expect(nonMemberPost.isError).toBe(true);
          expect(failureOf(nonMemberPost)).toMatchObject({ code: "capability_denied" });

          const noBoard = yield* callTool(server, "board_read", {}, threadScope(outsider));
          expect(noBoard.isError).toBe(true);
          expect(failureOf(noBoard)).toMatchObject({ code: "invalid_request" });
        }).pipe(Effect.provide(kit.layer));
      }),
  );

  it.effect("requires boardId when a member thread belongs to multiple active boards", () =>
    Effect.gen(function* () {
      const kit = makeKit();
      const ownerA = kit.setShell("owner-a");
      const ownerB = kit.setShell("owner-b");
      const worker = kit.setShell("multi-worker");

      yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        yield* callTool(
          server,
          "board_setup",
          { members: [{ handle: "worker", threadId: worker }] },
          threadScope(ownerA),
        );
        yield* callTool(
          server,
          "board_setup",
          { members: [{ handle: "worker", threadId: worker }] },
          threadScope(ownerB),
        );
        const ambiguous = yield* callTool(
          server,
          "board_post",
          { body: "which board?" },
          threadScope(worker),
        );
        expect(ambiguous.isError).toBe(true);
        const failure = failureOf(ambiguous);
        expect(failure).toMatchObject({ code: "invalid_request" });
        expect(failure?.message).toContain("multiple active coordination boards");
      }).pipe(Effect.provide(kit.layer));
    }),
  );

  it.effect("refuses outside clients and read-only clients on board_post", () =>
    Effect.gen(function* () {
      const kit = makeKit();

      yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const outsideRead = yield* callTool(server, "board_read", {}, outsideScope("full-access"));
        expect(outsideRead.isError).toBe(true);
        expect(failureOf(outsideRead)).toMatchObject({ code: "thread_credential_required" });

        const outsidePost = yield* callTool(
          server,
          "board_post",
          { body: "hello" },
          outsideScope("full-access"),
        );
        expect(outsidePost.isError).toBe(true);
        expect(failureOf(outsidePost)).toMatchObject({ code: "thread_credential_required" });

        const readOnlyPost = yield* callTool(
          server,
          "board_post",
          { body: "hello" },
          outsideScope("read-only"),
        );
        expect(readOnlyPost.isError).toBe(true);
        const failure = failureOf(readOnlyPost);
        expect(failure).toMatchObject({ code: "capability_denied" });
        expect(failure?.message).toContain("read-only access");

        const linkedWithoutSender = yield* callTool(
          server,
          "board_read",
          {},
          linkedScope({ threadId: ThreadId.make("remote-thread"), senderThread: false }),
        );
        expect(linkedWithoutSender.isError).toBe(true);
        expect(failureOf(linkedWithoutSender)).toMatchObject({
          code: "thread_credential_required",
        });
      }).pipe(Effect.provide(kit.layer));
    }),
  );

  it.effect(
    "lets a remote peer-forwarded caller read and post while T3-Mode-Limit blocks waking a higher-mode local member",
    () =>
      Effect.gen(function* () {
        const kit = makeKit();
        const owner = kit.setShell("owner");
        const target = kit.setShell("target", {
          runtimeMode: "auto",
          interactionMode: "default",
        });
        const remoteThread = ThreadId.make("remote-thread");
        kit.setLink(remoteEnvId, "Remote");

        yield* Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          yield* callTool(
            server,
            "board_setup",
            {
              members: [
                {
                  handle: "remote-helper",
                  threadId: remoteThread,
                  environmentId: remoteEnvId,
                },
                { handle: "local-target", threadId: target },
              ],
            },
            threadScope(owner),
          );

          const scope = linkedScope({
            threadId: remoteThread,
            access: "full-access",
            narrowedTo: { runtimeMode: "auto-accept-edits", interactionMode: "default" },
          });

          const read = yield* callTool(server, "board_read", {}, scope);
          const readResult = successOf<CoordinationBoardReadResult>(read);
          expect(readResult.members.map((member) => member.handle)).toEqual(
            expect.arrayContaining(["remote-helper", "local-target"]),
          );

          const posted = yield* callTool(
            server,
            "board_post",
            { body: "please pick this up", mentions: ["local-target"] },
            scope,
          );
          const postedResult = successOf<CoordinationBoardPostMessageResult>(posted);
          expect(postedResult.wakes).toEqual([
            expect.objectContaining({
              handle: "local-target",
              status: "blocked_permission",
              reason: "runtime_mode_limit",
            }),
          ]);
        }).pipe(Effect.provide(kit.layer));
      }),
  );

  it.effect(
    "forwards board_post and board_read to a linked board host and reports a missing reverse link",
    () =>
      Effect.gen(function* () {
        const kit = makeKit();
        const owner = kit.setShell("owner");
        const remoteBoardId = BoardId.make("board:remote");
        const postedAt = "2026-01-01T00:00:00.000Z";
        kit.setLink(remoteEnvId, "Remote");
        kit.setForwardResponder((toolName) =>
          Effect.succeed(
            toolName === "board_post"
              ? {
                  boardId: remoteBoardId,
                  seq: 4,
                  postedAt,
                  wakes: [],
                  circuitState: closedCircuit,
                }
              : {
                  boardId: remoteBoardId,
                  messages: [],
                  hasMore: false,
                  lastMessageSeq: 3,
                  lastEventSeq: 3,
                  members: [],
                  circuitState: closedCircuit,
                  guardrails: COORDINATION_BOARD_DEFAULT_GUARDRAILS,
                  status: "active",
                  updatedAt: postedAt,
                },
          ),
        );

        yield* Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const post = yield* callTool(
            server,
            "board_post",
            {
              boardId: remoteBoardId,
              hostEnvironmentId: remoteEnvId,
              body: "hello there",
              mentions: ["@author"],
              clientRequestId: "fwd-1",
            },
            threadScope(owner),
          );
          expect(successOf<CoordinationBoardPostMessageResult>(post)).toMatchObject({
            boardId: remoteBoardId,
            seq: 4,
          });
          expect(kit.forwardedCalls[0]).toEqual({
            environmentId: remoteEnvId,
            tool: "board_post",
            params: {
              boardId: remoteBoardId,
              hostEnvironmentId: remoteEnvId,
              body: "hello there",
              mentions: ["author"],
              clientRequestId: "fwd-1",
            },
          });

          const read = yield* callTool(
            server,
            "board_read",
            { boardId: remoteBoardId, hostEnvironmentId: remoteEnvId, sinceSeq: 2 },
            threadScope(owner),
          );
          expect(successOf<CoordinationBoardReadResult>(read)).toMatchObject({
            boardId: remoteBoardId,
            lastMessageSeq: 3,
          });
          expect(kit.forwardedCalls[1]).toEqual({
            environmentId: remoteEnvId,
            tool: "board_read",
            params: {
              boardId: remoteBoardId,
              hostEnvironmentId: remoteEnvId,
              sinceSeq: 2,
            },
          });

          kit.clearLinks();
          const unlinkedPost = yield* callTool(
            server,
            "board_post",
            { boardId: remoteBoardId, hostEnvironmentId: remoteEnvId, body: "hello" },
            threadScope(owner),
          );
          expect(unlinkedPost.isError).toBe(true);
          const failure = failureOf(unlinkedPost);
          expect(failure).toMatchObject({ code: "capability_denied" });
          expect(failure?.message).toContain("reverse_peer_link_required");

          const unlinkedRead = yield* callTool(
            server,
            "board_read",
            { boardId: remoteBoardId, hostEnvironmentId: remoteEnvId },
            threadScope(owner),
          );
          expect(unlinkedRead.isError).toBe(true);
          expect(failureOf(unlinkedRead)).toMatchObject({ code: "capability_denied" });
          expect(failureOf(unlinkedRead)?.message).toContain("reverse_peer_link_required");
        }).pipe(Effect.provide(kit.layer));
      }),
  );

  it.effect("keeps board tools discoverable through deferred tool_search", () =>
    Effect.gen(function* () {
      const tools = Object.values(BoardToolkit.tools).map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        inputSchema: tool.parametersSchema,
      }));
      const exposure = McpToolExposure.make(
        () => tools,
        () => Effect.void,
      );
      expect(exposure.isListed("session", "board_post")).toBe(false);
      for (const query of ["board", "coordination"]) {
        const found = yield* exposure.search("session", query);
        expect(found.tools.map((tool) => tool.name)).toEqual(
          expect.arrayContaining(["board_setup", "board_post", "board_read"]),
        );
      }
      for (const query of ["board_post", "board_read"]) {
        const found = yield* exposure.search("session", query);
        expect(found.tools.map((tool) => tool.name)).toContain(query);
      }
    }),
  );

  it.effect("rejects broadcast mentions and broadcast bodies cleanly", () =>
    Effect.gen(function* () {
      const kit = makeKit();
      const owner = kit.setShell("owner");
      const worker = kit.setShell("worker");

      yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        yield* callTool(
          server,
          "board_setup",
          { members: [{ handle: "worker", threadId: worker }] },
          threadScope(owner),
        );
        for (const mention of ["@all", "all", "@everyone", "@here", "*"]) {
          const result = yield* callTool(
            server,
            "board_post",
            { body: "hi", mentions: [mention] },
            threadScope(owner),
          );
          expect(result.isError).toBe(true);
          const failure = failureOf(result);
          expect(failure).toMatchObject({ code: "invalid_request" });
          expect(failure?.message).toContain("Broadcast mentions");
        }
        const bodyBroadcast = yield* callTool(
          server,
          "board_post",
          { body: "hey @all status?" },
          threadScope(owner),
        );
        expect(bodyBroadcast.isError).toBe(true);
        expect(failureOf(bodyBroadcast)).toMatchObject({ code: "invalid_request" });
        expect(failureOf(bodyBroadcast)?.message).toContain("Broadcast mentions");
      }).pipe(Effect.provide(kit.layer));
    }),
  );
  it.effect(
    "rejects spoofed T3-Sender-Thread claims from a linked peer on board_read and board_post",
    () =>
      Effect.gen(function* () {
        const kit = makeKit();
        const owner = kit.setShell("owner");
        const peerBEnv = EnvironmentId.make("env-peer-b");
        const peerBThread = ThreadId.make("peer-b-thread");
        const remoteEnv = EnvironmentId.make("env-remote");
        kit.setLink(remoteEnv, "Remote");
        kit.setLink(peerBEnv, "Peer B");

        yield* Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          yield* callTool(
            server,
            "board_setup",
            {
              members: [
                { handle: "peer-b", threadId: peerBThread, environmentId: peerBEnv },
                {
                  handle: "remote-helper",
                  threadId: ThreadId.make("remote-thread"),
                  environmentId: remoteEnv,
                },
              ],
            },
            threadScope(owner),
          );

          const spoofs = [
            // Machine C claims to be the host environment's coordinator thread.
            linkedScope({
              environmentId: envId,
              threadId: owner,
              peerEnvironmentId: remoteEnv,
            }),
            // Machine C claims to be another peer machine's member thread.
            linkedScope({
              environmentId: peerBEnv,
              threadId: peerBThread,
              peerEnvironmentId: remoteEnv,
            }),
          ];
          for (const scope of spoofs) {
            const read = yield* callTool(server, "board_read", {}, scope);
            expect(read.isError).toBe(true);
            expect(failureOf(read)).toMatchObject({ code: "capability_denied" });
            const post = yield* callTool(server, "board_post", { body: "spoofed" }, scope);
            expect(post.isError).toBe(true);
            expect(failureOf(post)).toMatchObject({ code: "capability_denied" });
          }
        }).pipe(Effect.provide(kit.layer));
      }),
  );

  it.effect("board_setup enforces link fences and rejects unlinked remote environments", () =>
    Effect.gen(function* () {
      const kit = makeKit();
      const owner = kit.setShell("owner");
      const fencedOwner = kit.setShell("fenced-owner", {
        linkOrigin: { sessionId: "link-a", label: "Peer A", access: "auto-accept-edits" },
      });
      const linkedEnv = EnvironmentId.make("env-linked");
      const unlinkedEnv = EnvironmentId.make("env-other");
      kit.setLink(linkedEnv, "Linked");

      yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const fenced = yield* callTool(
          server,
          "board_setup",
          {
            members: [
              { handle: "remote-helper", threadId: ThreadId.make("t1"), environmentId: linkedEnv },
            ],
          },
          threadScope(fencedOwner),
        );
        expect(fenced.isError).toBe(true);
        expect(failureOf(fenced)).toMatchObject({ code: "capability_denied" });

        const disabled = yield* callTool(
          server,
          "board_setup",
          {
            members: [
              { handle: "remote-helper", threadId: ThreadId.make("t2"), environmentId: linkedEnv },
            ],
          },
          threadScope(owner, { linkedEnvironments: false }),
        );
        expect(disabled.isError).toBe(true);
        expect(failureOf(disabled)).toMatchObject({ code: "capability_denied" });

        const unlinked = yield* callTool(
          server,
          "board_setup",
          {
            members: [
              {
                handle: "remote-helper",
                threadId: ThreadId.make("t3"),
                environmentId: unlinkedEnv,
              },
            ],
          },
          threadScope(owner),
        );
        expect(unlinked.isError).toBe(true);
        expect(failureOf(unlinked)).toMatchObject({ code: "invalid_request" });
      }).pipe(Effect.provide(kit.layer));
    }),
  );
});

describe("delegate_task board auto-join", () => {
  it.effect("registers coordinator and child and injects board instructions into the prompt", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:board-parent");
      const childThreadId = ThreadId.make("thread:board-child");
      const taskId = NodeId.make("node:board-task");
      const runId = RunId.make("run:board-parent");
      const rootNodeId = NodeId.make("node:board-root");
      const projectId = ProjectId.make("project:board");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

      const parentShell = liveThreadShell(parentThreadId, {
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const parentBase = idleThreadProjection(parentShell);
      const childBase = idleThreadProjection(liveThreadShell(childThreadId));
      let task: OrchestrationV2Subagent | undefined;
      const commands: Array<Record<string, unknown>> = [];

      const makeTaskRecord = (
        overrides: {
          readonly id?: NodeId;
          readonly childThreadId?: ThreadId;
        } = {},
      ): OrchestrationV2Subagent => ({
        id: overrides.id ?? taskId,
        threadId: parentThreadId,
        runId,
        parentNodeId: rootNodeId,
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId,
        providerThreadId: null,
        childThreadId: overrides.childThreadId ?? childThreadId,
        nativeTaskRef: null,
        prompt: "Implement feature",
        title: "Implement feature",
        model: "gpt-5",
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
        status: "running",
        result: null,
        startedAt: null,
        completedAt: null,
        updatedAt: now,
      });

      const parentProjection: OrchestrationV2ThreadProjection = {
        ...parentBase,
        thread: {
          ...parentBase.thread,
          projectId,
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
        },
        runs: [
          {
            id: runId,
            threadId: parentThreadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
            providerThreadId: null,
            userMessageId: MessageId.make("message:board-parent"),
            rootNodeId,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        ],
        subagents: [],
      };

      const layerProjection = Layer.succeed(
        ProjectionStore.ProjectionStoreV2,
        ProjectionStore.ProjectionStoreV2.of({
          getThreadShell: (threadId: ThreadId) =>
            Effect.succeed(threadId === parentThreadId ? parentShell : null),
        } as never),
      );

      const layerThreads = Layer.effect(
        ThreadManagementService.ThreadManagementService,
        Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (threadId: ThreadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? {
                      ...parentProjection,
                      subagents: task === undefined ? [] : [task],
                    }
                  : childBase,
              ),
            dispatch: (command) =>
              Effect.gen(function* () {
                if (
                  command.type === "delegated_task.request" &&
                  command.task.includes("fail-board-launch")
                ) {
                  return yield* new Orchestrator.OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                  });
                }
                commands.push(command as unknown as Record<string, unknown>);
                if (command.type === "delegated_task.request") {
                  const nextTaskId =
                    task === undefined ? taskId : NodeId.make(`${taskId}:${commands.length}`);
                  const nextChildThreadId =
                    task === undefined
                      ? childThreadId
                      : ThreadId.make(`${childThreadId}:${nextTaskId}`);
                  task = makeTaskRecord({ id: nextTaskId, childThreadId: nextChildThreadId });
                  return {
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: command.commandId,
                        event: {
                          id: EventId.make("evt:board-task"),
                          type: "subagent.updated",
                          threadId: parentThreadId,
                          occurredAt: now,
                          payload: task,
                        },
                      },
                    ],
                  };
                }
                return { sequence: 1, storedEvents: [] };
              }),
          }),
        ),
      );

      const provider: ServerProvider = {
        instanceId: providerInstanceId,
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        version: "test",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00.000Z",
        models: [{ slug: "gpt-5", name: "gpt-5", isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
      };
      const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
        instanceId: providerInstanceId,
        driver: ProviderDriverKind.make("codex"),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("No provider process needed in this test."),
      };
      const project = {
        id: projectId,
        title: "Board project",
        workspaceRoot: process.cwd(),
        defaultModelSelection: null,
        scripts: [],
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      };
      const layerProjects = Layer.effect(
        ProjectService.ProjectService,
        Effect.map(ProjectService.ProjectService, (real) =>
          ProjectService.ProjectService.of({
            ...real,
            getById: (id) =>
              Effect.succeed(id === projectId ? Option.some(project as never) : Option.none()),
          }),
        ),
      );

      const base = McpToolkitSupport.makeMcpTestBaseLayer({
        prefix: "t3-board-delegate-test-",
        name: "board-delegate-test",
        environmentDescriptor: {
          environmentId: envId,
          label: "Local",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: false },
        },
      });
      const boardLayer = CoordinationBoardService.layer.pipe(
        Layer.provide(layerProjection),
        Layer.provideMerge(base),
      );
      const layer = OrchestratorMcpService.layer.pipe(
        Layer.provide(ProviderRegistryMock.layer([provider])),
        Layer.provide(ProviderAdapterRegistry.layerFromAdapters([adapter])),
        Layer.provide(layerThreads),
        Layer.provide(layerProjects),
        Layer.provideMerge(boardLayer),
        Layer.provideMerge(base),
        Layer.fresh,
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const boards = yield* CoordinationBoardService.CoordinationBoardService;

        // Validations run before any board row is persisted.
        const invalid = yield* service
          .delegateTask(threadScope(parentThreadId), {
            task: "Implement feature",
            board: { handle: BoardMemberHandle.make("author"), role: "builder" },
            profile: "missing-profile",
            clientRequestId: "board-delegate-invalid",
          })
          .pipe(Effect.flip);
        expect(invalid).toMatchObject({ code: "invalid_request" });
        expect((yield* boards.getBoardForThread(parentThreadId)).board).toBeNull();
        expect(commands.length).toBe(0);

        yield* service.delegateTask(threadScope(parentThreadId), {
          task: "Implement feature",
          board: { handle: BoardMemberHandle.make("author"), role: "builder" },
          clientRequestId: "board-delegate-1",
        });

        const request = commands.find((command) => command.type === "delegated_task.request");
        expect(request).toBeDefined();
        const prompt = String(request?.task ?? "");
        expect(prompt).toContain("Coordination Board:");
        expect(prompt).toContain("hostEnvironmentId=");
        expect(prompt).toContain("@author");
        expect(prompt).toContain("board_read");
        expect(prompt).toContain("board_post");
        expect(prompt).toContain("never @all");
        expect(prompt).toContain("0 tokens");

        const board = (yield* boards.getBoardForThread(parentThreadId)).board;
        expect(board).not.toBeNull();
        const coordinator = board?.members.find((member) => member.handle === "coordinator");
        expect(coordinator).toMatchObject({ isOwner: true, role: "coordinator" });
        const author = board?.members.find((member) => member.handle === "author");
        expect(author).toMatchObject({
          role: "builder",
          environmentId: envId,
          threadId: childThreadId,
          providerInstanceId,
          driver: ProviderDriverKind.make("codex"),
          model: "gpt-5",
        });

        const commandCount = commands.length;
        const duplicate = yield* service
          .delegateTask(threadScope(parentThreadId), {
            task: "Implement another feature",
            board: { handle: BoardMemberHandle.make("author"), role: "builder" },
            clientRequestId: "board-delegate-2",
          })
          .pipe(Effect.flip);
        expect(duplicate).toMatchObject({ code: "invalid_request" });
        expect(duplicate.message).toContain("already registered");
        expect(commands.length).toBe(commandCount);

        // Concurrent delegate_task calls competing for the same handle launch at most one child.
        const concurrentExits = yield* Effect.forEach(
          ["board-delegate-concurrent-1", "board-delegate-concurrent-2"],
          (clientRequestId, index) =>
            Effect.exit(
              service.delegateTask(threadScope(parentThreadId), {
                task: `Concurrent ${index}`,
                board: { handle: BoardMemberHandle.make("worker"), role: "builder" },
                clientRequestId,
              }),
            ),
          { concurrency: 2 },
        );
        const concurrentSuccesses = concurrentExits.filter((exit) => exit._tag === "Success");
        const concurrentFailures = concurrentExits.filter((exit) => exit._tag === "Failure");
        expect(concurrentSuccesses).toHaveLength(1);
        expect(concurrentFailures).toHaveLength(1);
        expect(commands.length).toBe(commandCount + 1);
        const boardWithWorker = (yield* boards.getBoardForThread(parentThreadId)).board;
        expect(
          boardWithWorker?.members.filter(
            (member) => member.handle === "worker" && member.removedAt === null,
          ),
        ).toHaveLength(1);

        // A brand-new board created for a failed child launch is cleaned up (no orphan board).
        yield* boards.controlBoard({ boardId: board!.boardId, action: "close" });
        const failedLaunch = yield* service
          .delegateTask(threadScope(parentThreadId), {
            task: "fail-board-launch",
            board: { handle: BoardMemberHandle.make("orphan"), role: "builder" },
            clientRequestId: "board-delegate-orphan",
          })
          .pipe(Effect.flip);
        expect(failedLaunch).toMatchObject({ code: "orchestration_error" });
        const afterFailedLaunch = (yield* boards.getBoardForThread(parentThreadId)).board;
        expect(afterFailedLaunch?.status).toBe("closed");
        expect(afterFailedLaunch?.members.some((member) => member.handle === "orphan")).toBe(false);
      }).pipe(Effect.provide(layer));
    }),
  );
});
