import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  BoardMemberHandle,
  CommandId,
  EnvironmentId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { CodexProviderCapabilities } from "../Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../CommandReceiptStore.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import { DispatchModeLimit } from "../DispatchModeLimit.ts";
import * as PeerNameLookup from "../../peer/PeerNameLookup.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ThreadManagementService from "../ThreadManagementService.ts";
import * as RuntimeLayer from "../runtimeLayer.ts";
import * as CoordinationBoardService from "./CoordinationBoardService.ts";

const envId = EnvironmentId.make("env-local");

type ModeLimits = { readonly runtimeMode: string; readonly interactionMode: string };

interface RemoteCall {
  readonly environmentId: EnvironmentId;
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  readonly limits: ModeLimits;
  readonly sender?: OrchestrationV2LinkedSender;
}

interface ShellOverrides {
  readonly status?: OrchestrationV2ThreadShell["status"];
  readonly runtimeMode?: OrchestrationV2ThreadShell["runtimeMode"];
  readonly interactionMode?: OrchestrationV2ThreadShell["interactionMode"];
  readonly pendingRuntimeRequest?: OrchestrationV2ThreadShell["pendingRuntimeRequest"];
  readonly deletedAt?: OrchestrationV2ThreadShell["deletedAt"];
  readonly archivedAt?: OrchestrationV2ThreadShell["archivedAt"];
  readonly settledAt?: OrchestrationV2ThreadShell["settledAt"];
  readonly activeRunId?: OrchestrationV2ThreadShell["activeRunId"];
  readonly latestRunId?: OrchestrationV2ThreadShell["latestRunId"];
  readonly latestRunCompletedAt?: OrchestrationV2ThreadShell["latestRunCompletedAt"];
  readonly title?: string;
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
    status: overrides.status ?? "idle",
    activeRunId: overrides.activeRunId ?? null,
    deletedAt: overrides.deletedAt ?? null,
    archivedAt: overrides.archivedAt ?? null,
    settledAt: overrides.settledAt ?? null,
    pendingRuntimeRequest: overrides.pendingRuntimeRequest ?? null,
    latestRunId: overrides.latestRunId ?? null,
    latestRunCompletedAt: overrides.latestRunCompletedAt ?? null,
  }) as unknown as OrchestrationV2ThreadShell;

const makeKit = () => {
  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>();
  const subagentsByThread = new Map<ThreadId, ReadonlyArray<OrchestrationV2Subagent>>();
  const links = new Map<
    EnvironmentId,
    { readonly label: string; readonly expiresAt: DateTime.Utc; readonly lastError: string | null }
  >();
  const sends: Array<ThreadManagementService.ThreadManagementSendInput> = [];
  const limits: Array<ModeLimits | undefined> = [];
  const remoteCalls: Array<RemoteCall> = [];
  let remoteResponder: (input: RemoteCall) => Effect.Effect<unknown, OrchestratorMcpFailure> = () =>
    Effect.succeed({});

  const setShell = (id: string, overrides: ShellOverrides = {}): ThreadId => {
    const threadId = ThreadId.make(id);
    shells.set(threadId, makeShell(id, overrides));
    return threadId;
  };

  const projectionLayer = Layer.succeed(
    ProjectionStore.ProjectionStoreV2,
    ProjectionStore.ProjectionStoreV2.of({
      getThreadShell: (threadId: ThreadId) => Effect.succeed(shells.get(threadId) ?? null),
      getThreadRecords: (threadId: ThreadId) =>
        Effect.succeed({
          subagents: subagentsByThread.get(threadId) ?? [],
          runtimeRequests: [],
          providerTurns: [],
        } as never),
    } as never),
  );

  const threadLayer = Layer.succeed(
    ThreadManagementService.ThreadManagementService,
    ThreadManagementService.ThreadManagementService.of({
      getThreadRecords: (threadId: ThreadId) =>
        Effect.succeed({
          subagents: subagentsByThread.get(threadId) ?? [],
          runtimeRequests: [],
          providerTurns: [],
        } as never),
      sendToThread: (input: ThreadManagementService.ThreadManagementSendInput) =>
        Effect.gen(function* () {
          const limit = yield* DispatchModeLimit;
          limits.push(
            limit === undefined
              ? undefined
              : {
                  runtimeMode: limit.runtimeMode,
                  interactionMode: limit.interactionMode,
                },
          );
          sends.push(input);
          return {} as never;
        }),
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
            ...(input.sender === undefined ? {} : { sender: input.sender }),
          });
          return yield* remoteResponder(input);
        }),
    } as never),
  );

  const peerLinksLayer = Layer.succeed(
    PeerLinks.PeerLinks,
    PeerLinks.PeerLinks.of({
      get: (environmentId: EnvironmentId) => {
        const link = links.get(environmentId);
        return Effect.succeed(
          link === undefined
            ? Option.none()
            : Option.some({
                environmentId,
                label: link.label,
                urls: [],
                access: "full-access",
                linkedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
                expiresAt: link.expiresAt,
                lastReachedAt: null,
                lastError: link.lastError,
              }),
        );
      },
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

  const layer = CoordinationBoardService.layer.pipe(
    Layer.provideMerge(projectionLayer),
    Layer.provideMerge(threadLayer),
    Layer.provideMerge(peerMcpLayer),
    Layer.provideMerge(peerLinksLayer),
    Layer.provideMerge(envLayer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(NodeServices.layer),
  );

  // Runs the production board layer's peer wiring against real PeerLinks/PeerMcpClient layers.
  const wiringNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const wiringConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-coordination-board-peer-",
  });
  const wiringSecrets = ServerSecretStore.layer.pipe(
    Layer.provide(wiringConfig),
    Layer.provide(wiringNode),
  );
  const productionPeerWiringLayer = RuntimeLayer.layerCoordinationBoardServiceBase.pipe(
    Layer.provideMerge(projectionLayer),
    Layer.provideMerge(threadLayer),
    Layer.provideMerge(envLayer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(wiringConfig),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(wiringSecrets),
    Layer.provideMerge(FetchHttpClient.layer),
    Layer.provideMerge(wiringNode),
    Layer.provideMerge(
      Layer.succeed(PeerNameLookup.Resolver, {
        lookup: () => Promise.resolve([]),
        concurrent: 1,
      }),
    ),
  );

  return {
    layer,
    productionPeerWiringLayer,
    shells,
    subagentsByThread,
    links,
    sends,
    limits,
    remoteCalls,
    setShell,
    setSubagents: (threadId: ThreadId, subagents: ReadonlyArray<OrchestrationV2Subagent>) => {
      subagentsByThread.set(threadId, subagents);
    },
    setLink: (
      environmentId: EnvironmentId,
      labelOrOverrides:
        | string
        | Partial<{
            readonly label: string;
            readonly expiresAt: DateTime.Utc;
            readonly lastError: string | null;
          }> = {},
    ) => {
      const overrides =
        typeof labelOrOverrides === "string" ? { label: labelOrOverrides } : labelOrOverrides;
      links.set(environmentId, {
        label: overrides.label ?? String(environmentId),
        expiresAt: overrides.expiresAt ?? DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
        lastError: overrides.lastError ?? null,
      });
    },
    setRemoteResponder: (
      responder: (input: RemoteCall) => Effect.Effect<unknown, OrchestratorMcpFailure>,
    ) => {
      remoteResponder = responder;
    },
  };
};

const tid = (value: string) => ThreadId.make(value);
const handle = (value: string) => BoardMemberHandle.make(value);
const userCaller: CoordinationBoardService.CoordinationBoardActorContext = { type: "user" };
const agentCaller = (threadId: string): CoordinationBoardService.CoordinationBoardActorContext => ({
  type: "agent",
  environmentId: envId,
  threadId: tid(threadId),
});

const member = (value: string, threadId: string) => ({
  handle: value,
  environmentId: envId,
  threadId: tid(threadId),
});

const remoteSubagent = (
  environmentId: EnvironmentId,
  threadId: ThreadId,
  status: OrchestrationV2Subagent["status"],
  updatedAt = "2026-01-01T00:00:00.000Z",
) =>
  ({
    remoteChild: { environmentId, threadId, label: "Remote" },
    status,
    updatedAt: DateTime.makeUnsafe(updatedAt),
  }) as unknown as OrchestrationV2Subagent;

describe("CoordinationBoardService", () => {
  it.effect(
    "creates a board, registers members, keeps #seq gap-free, and deduplicates clientRequestId",
    () =>
      Effect.gen(function* () {
        const kit = makeKit();
        const ownerId = kit.setShell("owner");
        kit.setShell("worker-a");

        yield* Effect.gen(function* () {
          const boards = yield* CoordinationBoardService.CoordinationBoardService;
          const board = yield* boards.setupBoard({
            ownerThreadId: ownerId,
            title: "Ship it",
            guardrails: { targetCooldownSeconds: 0 },
            members: [{ ...member("worker-a", "worker-a"), role: "builder" }],
          });
          assert.equal(board.status, "active");
          assert.deepStrictEqual(
            board.members.map((entry) => entry.handle),
            ["coordinator", "worker-a"],
          );
          assert.isTrue(board.members[0]?.isOwner);

          const first = yield* boards.postMessage(
            {
              boardId: board.boardId,
              body: "hello",
              mentions: [handle("worker-a")],
              clientRequestId: "req-1",
            },
            userCaller,
          );
          assert.equal(first.seq, 1);
          assert.equal(first.wakes.length, 1);
          assert.equal(first.wakes[0]?.handle, "worker-a");
          assert.equal(first.wakes[0]?.status, "queued");

          const replay = yield* boards.postMessage(
            {
              boardId: board.boardId,
              body: "hello",
              mentions: [handle("worker-a")],
              clientRequestId: "req-1",
            },
            userCaller,
          );
          assert.deepStrictEqual(replay, first);

          const mismatch = yield* Effect.flip(
            boards.postMessage(
              {
                boardId: board.boardId,
                body: "different",
                mentions: [handle("worker-a")],
                clientRequestId: "req-1",
              },
              userCaller,
            ),
          );
          assert.equal(mismatch.code, "invalid_request");

          const second = yield* boards.postMessage(
            { boardId: board.boardId, body: "second" },
            userCaller,
          );
          assert.equal(second.seq, 2);

          const boardAfter = (yield* boards.getBoardForThread(ownerId)).board;
          assert.isNotNull(boardAfter);
          assert.deepStrictEqual(
            boardAfter!.messages.map((message) => message.seq),
            [1, 2],
          );
          assert.equal(boardAfter!.lastMessageSeq, 2);
          assert.equal(boardAfter!.lastEventSeq, 3);

          const snapshot = yield* Stream.runHead(boards.subscribeThread(ownerId));
          assert.isTrue(Option.isSome(snapshot));
          if (Option.isSome(snapshot)) {
            assert.equal(snapshot.value.kind, "snapshot");
            assert.equal(snapshot.value.board?.boardId, board.boardId);
          }

          const forbidden = yield* Effect.flip(
            boards.setupBoard({
              ownerThreadId: ownerId,
              callerThreadId: tid("worker-a"),
              title: "hijack",
            }),
          );
          assert.equal(forbidden.code, "forbidden");

          const registered = yield* boards.registerDelegatedMember({
            ownerThreadId: ownerId,
            handle: "worker-b",
            role: "reviewer",
            environmentId: envId,
            threadId: tid("worker-b"),
          });
          const again = yield* boards.registerDelegatedMember({
            ownerThreadId: ownerId,
            handle: "worker-b",
            role: "reviewer",
            environmentId: envId,
            threadId: tid("worker-b"),
          });
          assert.deepStrictEqual(
            registered.members.map((entry) => entry.handle).toSorted(),
            again.members.map((entry) => entry.handle).toSorted(),
          );
          assert.equal(registered.members.filter((entry) => entry.handle === "worker-b").length, 1);

          const foreign = (yield* boards.getBoardForThread(tid("outsider"))).board;
          assert.isNull(foreign);
        }).pipe(Effect.provide(kit.layer));
      }),
  );

  it.effect(
    "reads messages with sinceSeq, enforces the 24 KB page budget, and derives live member statuses",
    () =>
      Effect.gen(function* () {
        const kit = makeKit();
        const ownerId = kit.setShell("owner");
        kit.setShell("worker-working", { status: "running", activeRunId: RunId.make("run-1") });
        kit.setShell("worker-blocked", { pendingRuntimeRequest: {} as never });
        kit.setShell("worker-offline", {
          deletedAt: "2026-01-01T00:00:00.000Z" as never,
        });
        kit.setShell("worker-waiting");
        kit.setShell("worker-completed", {
          latestRunId: RunId.make("run-2"),
          latestRunCompletedAt: "2026-01-01T00:00:00.000Z" as never,
        });

        yield* Effect.gen(function* () {
          const boards = yield* CoordinationBoardService.CoordinationBoardService;
          const board = yield* boards.setupBoard({
            ownerThreadId: ownerId,
            guardrails: { targetCooldownSeconds: 0, maxMessages: 100 },
            members: [
              member("working", "worker-working"),
              member("blocked", "worker-blocked"),
              member("offline", "worker-offline"),
              member("waiting", "worker-waiting"),
              member("completed", "worker-completed"),
            ],
          });

          for (let index = 0; index < 20; index += 1) {
            yield* boards.postMessage(
              { boardId: board.boardId, body: `m${index}-${"x".repeat(1900)}` },
              userCaller,
            );
          }

          const firstPage = yield* boards.readBoard({ boardId: board.boardId }, userCaller);
          assert.equal(firstPage.lastMessageSeq, 20);
          assert.isTrue(firstPage.hasMore);
          assert.isTrue(firstPage.messages.length > 0);
          assert.isTrue(firstPage.messages.length < 20);

          const tail = yield* boards.readBoard(
            { boardId: board.boardId, sinceSeq: 18 },
            userCaller,
          );
          assert.deepStrictEqual(
            tail.messages.map((message) => message.seq),
            [19, 20],
          );
          assert.isFalse(tail.hasMore);

          const agentRead = yield* boards.readBoard(
            { boardId: board.boardId, sinceSeq: 18 },
            agentCaller("worker-working"),
          );
          const statuses = new Map(
            agentRead.members.map((entry) => [String(entry.handle), entry.status] as const),
          );
          assert.equal(statuses.get("coordinator"), "waiting");
          assert.equal(statuses.get("working"), "working");
          assert.equal(statuses.get("blocked"), "blocked_approval");
          assert.equal(statuses.get("offline"), "offline");
          assert.equal(statuses.get("waiting"), "waiting");
          assert.equal(statuses.get("completed"), "completed");
          assert.equal(
            agentRead.members.find((entry) => entry.handle === "working")?.lastReadSeq,
            20,
          );

          const outsiderRead = yield* Effect.flip(
            boards.readBoard({ boardId: board.boardId }, agentCaller("outsider")),
          );
          assert.equal(outsiderRead.code, "forbidden");

          const outsiderPost = yield* Effect.flip(
            boards.postMessage({ boardId: board.boardId, body: "hi" }, agentCaller("outsider")),
          );
          assert.equal(outsiderPost.code, "forbidden");
        }).pipe(Effect.provide(kit.layer));
      }),
  );

  it.effect(
    "wakes idle local members, skips busy targets, and respects pending human approval",
    () =>
      Effect.gen(function* () {
        const kit = makeKit();
        const ownerId = kit.setShell("owner");
        kit.setShell("idle-worker");
        kit.setShell("busy-worker", { status: "running", activeRunId: RunId.make("run-busy") });
        kit.setShell("approval-worker", { pendingRuntimeRequest: {} as never });

        yield* Effect.gen(function* () {
          const boards = yield* CoordinationBoardService.CoordinationBoardService;
          const board = yield* boards.setupBoard({
            ownerThreadId: ownerId,
            guardrails: { targetCooldownSeconds: 0 },
            members: [
              member("idle-worker", "idle-worker"),
              member("busy-worker", "busy-worker"),
              member("approval-worker", "approval-worker"),
            ],
          });

          const posted = yield* boards.postMessage(
            {
              boardId: board.boardId,
              body: "please review",
              mentions: [handle("idle-worker"), handle("busy-worker"), handle("approval-worker")],
            },
            userCaller,
          );
          assert.equal(posted.wakes.length, 3);
          assert.isTrue(posted.wakes.every((wake) => wake.status === "queued"));

          yield* boards.drainWakes();

          assert.equal(kit.sends.length, 1);
          const send = kit.sends[0]!;
          assert.equal(send.threadId, tid("idle-worker"));
          assert.equal(send.mode, "queue");
          assert.equal(send.createdBy, "agent");
          assert.equal(send.creationSource, "server");
          assert.equal(send.senderThreadId, ownerId);
          assert.equal(send.notification?.source.kind, "coordination_board");
          if (send.notification?.source.kind === "coordination_board") {
            assert.equal(send.notification.source.boardId, board.boardId);
            assert.equal(send.notification.source.fromHandle, "user");
            assert.equal(send.notification.source.seq, 1);
          }
          // Human-authorized wakes are not capped by the board's mode ceiling.
          assert.isUndefined(kit.limits[0]);

          const after = (yield* boards.getBoardForThread(ownerId)).board;
          assert.isNotNull(after);
          const wakes = new Map(
            (after!.messages[0]?.wakes ?? []).map((wake) => [String(wake.handle), wake] as const),
          );
          assert.equal(wakes.get("idle-worker")?.status, "dispatched");
          assert.equal(wakes.get("busy-worker")?.status, "skipped_already_working");
          assert.equal(wakes.get("busy-worker")?.reason, "target_working");
          assert.equal(wakes.get("approval-worker")?.status, "blocked_waiting_for_human");
        }).pipe(Effect.provide(kit.layer));
      }),
  );

  it.effect(
    "trips the ping-pong breaker after four autonomous wakes, escalates to @coordinator, and resumes after human reset",
    () =>
      Effect.gen(function* () {
        const kit = makeKit();
        const ownerId = kit.setShell("owner");
        kit.setShell("alice");
        kit.setShell("bob");

        yield* Effect.gen(function* () {
          const boards = yield* CoordinationBoardService.CoordinationBoardService;
          const board = yield* boards.setupBoard({
            ownerThreadId: ownerId,
            guardrails: {
              maxPairConsecutiveWakes: 4,
              targetCooldownSeconds: 0,
              maxBoardAutoWakes: 12,
            },
            members: [member("alice", "alice"), member("bob", "bob")],
          });

          const post = (from: string, to: string) =>
            boards.postMessage(
              { boardId: board.boardId, body: `ping from ${from}`, mentions: [handle(to)] },
              agentCaller(from),
            );

          for (const [from, to] of [
            ["alice", "bob"],
            ["bob", "alice"],
            ["alice", "bob"],
            ["bob", "alice"],
          ] as const) {
            const result = yield* post(from, to);
            assert.equal(result.wakes[0]?.status, "queued");
          }

          const tripped = yield* post("alice", "bob");
          assert.equal(tripped.wakes[0]?.status, "blocked_ping_pong");
          assert.equal(tripped.wakes[0]?.reason, "pair_ping_pong_limit");
          const escalation = tripped.wakes.find((wake) => wake.handle === "coordinator");
          assert.isNotNull(escalation);
          assert.equal(escalation?.status, "queued");
          assert.equal(tripped.circuitState.status, "open");
          assert.equal(tripped.circuitState.trippedReason, "pair_ping_pong");
          assert.deepStrictEqual(tripped.circuitState.trippedPair, ["alice", "bob"]);
          assert.equal(tripped.circuitState.autoWakesInWindow, 4);
          assert.equal(tripped.circuitState.pairStreakMax, 4);

          const whileOpen = yield* post("bob", "alice");
          assert.equal(whileOpen.wakes[0]?.status, "blocked_ping_pong");
          assert.equal(whileOpen.wakes[0]?.reason, "circuit_open");

          yield* boards.drainWakes();
          assert.equal(kit.sends.length, 5);
          const escalationSend = kit.sends.find(
            (send) =>
              send.notification?.source.kind === "coordination_board" &&
              send.notification.source.fromHandle === "system",
          );
          assert.isDefined(escalationSend);
          assert.equal(escalationSend?.threadId, ownerId);
          assert.include(escalationSend?.notification?.summary ?? "", "breaker tripped");

          const reset = yield* boards.controlBoard({
            boardId: board.boardId,
            action: "reset_breaker",
            reason: "reviewed",
          });
          assert.equal(reset.circuitState.status, "closed");
          assert.isNull(reset.circuitState.trippedAt);
          assert.isNull(reset.circuitState.trippedPair);
          assert.equal(reset.circuitState.autoWakesInWindow, 0);
          assert.equal(reset.circuitState.pairStreakMax, 0);

          const resumed = yield* post("alice", "bob");
          assert.equal(resumed.wakes[0]?.status, "queued");
          assert.equal(resumed.circuitState.status, "closed");
          assert.equal(resumed.circuitState.autoWakesInWindow, 1);
        }).pipe(Effect.provide(kit.layer));
      }),
  );

  it.effect("trips the board auto-wake window budget", () =>
    Effect.gen(function* () {
      const kit = makeKit();
      const ownerId = kit.setShell("owner");
      kit.setShell("sender");
      kit.setShell("target-a");
      kit.setShell("target-b");
      kit.setShell("target-c");

      yield* Effect.gen(function* () {
        const boards = yield* CoordinationBoardService.CoordinationBoardService;
        const board = yield* boards.setupBoard({
          ownerThreadId: ownerId,
          guardrails: { maxBoardAutoWakes: 2, targetCooldownSeconds: 0 },
          members: [
            member("sender", "sender"),
            member("target-a", "target-a"),
            member("target-b", "target-b"),
            member("target-c", "target-c"),
          ],
        });
        const post = (to: string) =>
          boards.postMessage(
            { boardId: board.boardId, body: `wake ${to}`, mentions: [handle(to)] },
            agentCaller("sender"),
          );
        assert.equal((yield* post("target-a")).wakes[0]?.status, "queued");
        assert.equal((yield* post("target-b")).wakes[0]?.status, "queued");
        const tripped = yield* post("target-c");
        assert.equal(tripped.wakes[0]?.status, "blocked_rate_limit");
        assert.equal(tripped.wakes[0]?.reason, "board_auto_wake_limit");
        assert.equal(tripped.wakes.find((wake) => wake.handle === "coordinator")?.status, "queued");
        assert.equal(tripped.circuitState.status, "open");
        assert.equal(tripped.circuitState.trippedReason, "board_rate_limit");
        assert.isNull(tripped.circuitState.trippedPair);
        assert.equal(tripped.circuitState.autoWakesInWindow, 2);
        assert.equal(tripped.circuitState.autoWakesLimit, 2);
      }).pipe(Effect.provide(kit.layer));
    }),
  );

  it.effect(
    "enforces per-target cooldown, rejects broadcast handles, and supports pause/resume/close",
    () =>
      Effect.gen(function* () {
        const kit = makeKit();
        const ownerId = kit.setShell("owner");
        kit.setShell("sender");
        kit.setShell("target");

        yield* Effect.gen(function* () {
          const boards = yield* CoordinationBoardService.CoordinationBoardService;
          const board = yield* boards.setupBoard({
            ownerThreadId: ownerId,
            guardrails: { targetCooldownSeconds: 10 },
            members: [member("sender", "sender"), member("target", "target")],
          });

          for (const body of ["hey @all", "hey @everyone", "hey @here"]) {
            const error = yield* Effect.flip(
              boards.postMessage({ boardId: board.boardId, body }, userCaller),
            );
            assert.equal(error.code, "broadcast_not_allowed");
          }
          for (const mention of ["all", "everyone", "here", "*"]) {
            const error = yield* Effect.flip(
              boards.postMessage(
                { boardId: board.boardId, body: "hi", mentions: [mention] as never },
                userCaller,
              ),
            );
            assert.equal(error.code, "broadcast_not_allowed");
          }
          const allowedBody = yield* boards.postMessage(
            { boardId: board.boardId, body: "hello @alliance" },
            userCaller,
          );
          assert.equal(allowedBody.seq, 1);

          const firstWake = yield* boards.postMessage(
            { boardId: board.boardId, body: "first", mentions: [handle("target")] },
            agentCaller("sender"),
          );
          assert.equal(firstWake.wakes[0]?.status, "queued");
          const secondWake = yield* boards.postMessage(
            { boardId: board.boardId, body: "second", mentions: [handle("target")] },
            agentCaller("sender"),
          );
          assert.equal(secondWake.wakes[0]?.status, "blocked_cooldown");
          assert.equal(secondWake.wakes[0]?.reason, "target_cooldown");

          const paused = yield* boards.controlBoard({
            boardId: board.boardId,
            action: "pause",
            reason: "maintenance",
          });
          assert.equal(paused.status, "paused");
          const pausedPost = yield* boards.postMessage(
            { boardId: board.boardId, body: "paused", mentions: [handle("target")] },
            userCaller,
          );
          assert.equal(pausedPost.wakes[0]?.status, "skipped_not_requested");
          assert.equal(pausedPost.wakes[0]?.reason, "board_paused");

          const resumed = yield* boards.controlBoard({
            boardId: board.boardId,
            action: "resume",
          });
          assert.equal(resumed.status, "active");

          const closed = yield* boards.controlBoard({
            boardId: board.boardId,
            action: "close",
            reason: "done",
          });
          assert.equal(closed.status, "closed");
          const closedError = yield* Effect.flip(
            boards.postMessage({ boardId: board.boardId, body: "after close" }, userCaller),
          );
          assert.equal(closedError.code, "board_closed");
        }).pipe(Effect.provide(kit.layer));
      }),
  );

  it.effect(
    "dispatches remote wakes through the peer link and records mode and offline blocks",
    () =>
      Effect.gen(function* () {
        const kit = makeKit();
        const ownerId = kit.setShell("owner");
        const remoteEnv = EnvironmentId.make("env-remote");
        const remoteThread = ThreadId.make("remote-thread");

        yield* Effect.gen(function* () {
          const boards = yield* CoordinationBoardService.CoordinationBoardService;
          const board = yield* boards.setupBoard({
            ownerThreadId: ownerId,
            guardrails: { targetCooldownSeconds: 0 },
            members: [
              {
                handle: "remoter",
                environmentId: remoteEnv,
                threadId: remoteThread,
              },
            ],
          });

          const post = (body: string) =>
            boards.postMessage(
              { boardId: board.boardId, body, mentions: [handle("remoter")] },
              userCaller,
            );

          const first = yield* post("remote one");
          assert.equal(first.wakes[0]?.status, "queued");
          yield* boards.drainWakes();
          assert.equal(kit.remoteCalls.length, 1);
          const call = kit.remoteCalls[0]!;
          assert.equal(call.environmentId, remoteEnv);
          assert.equal(call.tool, "t3_thread_send");
          assert.equal(call.arguments.threadId, remoteThread);
          assert.equal(call.arguments.mode, "auto");
          assert.isString(call.arguments.clientRequestId);
          assert.deepStrictEqual(call.limits, {
            runtimeMode: "full-access",
            interactionMode: "default",
          });
          assert.deepStrictEqual(call.sender, {
            environmentId: envId,
            threadId: ownerId,
            title: "Coordination board",
          });
          const afterFirst = (yield* boards.getBoardForThread(ownerId)).board;
          assert.equal(afterFirst?.messages[0]?.wakes[0]?.status, "dispatched");

          kit.setRemoteResponder(() =>
            Effect.fail(
              new OrchestratorMcpFailure({
                code: "interaction_mode_escalation_denied",
                message: "blocked",
              }),
            ),
          );
          const second = yield* post("remote two");
          yield* boards.drainWakes();
          const afterSecond = (yield* boards.getBoardForThread(ownerId)).board;
          assert.equal(
            afterSecond?.messages.find((message) => message.seq === second.seq)?.wakes[0]?.status,
            "blocked_permission",
          );
          assert.equal(
            afterSecond?.messages.find((message) => message.seq === second.seq)?.wakes[0]?.reason,
            "interaction_mode_escalation_denied",
          );

          kit.setRemoteResponder(() =>
            Effect.fail(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "unreachable",
              }),
            ),
          );
          const third = yield* post("remote three");
          yield* boards.drainWakes();
          const afterThird = (yield* boards.getBoardForThread(ownerId)).board;
          assert.equal(
            afterThird?.messages.find((message) => message.seq === third.seq)?.wakes[0]?.status,
            "blocked_offline",
          );
          assert.equal(
            afterThird?.messages.find((message) => message.seq === third.seq)?.wakes[0]?.reason,
            "peer_unreachable",
          );
        }).pipe(Effect.provide(kit.layer));
      }),
  );

  it.effect(
    "blocks a narrower sender from waking a broader target and lets a human relay the wake",
    () =>
      Effect.gen(function* () {
        const kit = makeKit();
        const ownerId = kit.setShell("owner");
        kit.setShell("planner", { runtimeMode: "full-access", interactionMode: "plan" });
        kit.setShell("target", { runtimeMode: "full-access", interactionMode: "default" });

        yield* Effect.gen(function* () {
          const boards = yield* CoordinationBoardService.CoordinationBoardService;
          const board = yield* boards.setupBoard({
            ownerThreadId: ownerId,
            guardrails: { targetCooldownSeconds: 0 },
            members: [member("planner", "planner"), member("target", "target")],
          });

          const blocked = yield* boards.postMessage(
            { boardId: board.boardId, body: "please run", mentions: [handle("target")] },
            agentCaller("planner"),
          );
          assert.equal(blocked.wakes[0]?.status, "blocked_permission");
          assert.equal(blocked.wakes[0]?.reason, "interaction_mode_limit");
          assert.equal(blocked.circuitState.status, "closed");

          yield* boards.drainWakes();
          assert.equal(kit.sends.length, 0);

          const relayed = yield* boards.relayBlockedWake({
            boardId: board.boardId,
            seq: blocked.seq,
            targetHandle: handle("target"),
          });
          assert.equal(relayed.wake.handle, "target");
          assert.equal(relayed.wake.status, "queued");
          assert.equal(relayed.circuitState.status, "closed");

          yield* boards.drainWakes();
          assert.equal(kit.sends.length, 1);
          const send = kit.sends[0]!;
          assert.equal(send.threadId, tid("target"));
          assert.equal(send.mode, "queue");
          assert.equal(send.senderThreadId, ownerId);
          assert.equal(send.notification?.source.kind, "coordination_board");
          if (send.notification?.source.kind === "coordination_board") {
            // Relay preserves the original author handle instead of rewriting it to "user".
            assert.equal(send.notification.source.fromHandle, "planner");
          }
          assert.include(send.text, "Relayed by user.");
          assert.isUndefined(kit.limits[0]);

          const after = (yield* boards.getBoardForThread(ownerId)).board;
          assert.equal(after?.messages[0]?.wakes[0]?.status, "dispatched");

          const outsiderPost = yield* Effect.flip(
            boards.postMessage({ boardId: board.boardId, body: "nope" }, agentCaller("outsider")),
          );
          assert.equal(outsiderPost.code, "forbidden");
        }).pipe(Effect.provide(kit.layer));
      }),
  );

  it.effect(
    "relayBlockedWake fails on paused and closed boards and preserves human authority on a plan-ceiling board",
    () =>
      Effect.gen(function* () {
        const kit = makeKit();
        const ownerId = kit.setShell("owner");
        kit.setShell("planner", { runtimeMode: "full-access", interactionMode: "plan" });
        kit.setShell("target", { runtimeMode: "full-access", interactionMode: "default" });

        yield* Effect.gen(function* () {
          const boards = yield* CoordinationBoardService.CoordinationBoardService;
          const board = yield* boards.setupBoard({
            ownerThreadId: ownerId,
            modeCeiling: { runtimeMode: "full-access", interactionMode: "plan" },
            guardrails: { targetCooldownSeconds: 0 },
            members: [member("planner", "planner"), member("target", "target")],
          });

          // Human post on a plan-ceiling board still wakes a full-access/default target.
          const humanPost = yield* boards.postMessage(
            { boardId: board.boardId, body: "run it", mentions: [handle("target")] },
            userCaller,
          );
          assert.equal(humanPost.wakes[0]?.status, "queued");
          yield* boards.drainWakes();
          assert.equal(kit.sends.length, 1);
          assert.equal(kit.sends[0]?.mode, "queue");
          assert.isUndefined(kit.limits[0]);

          const blocked = yield* boards.postMessage(
            { boardId: board.boardId, body: "please run", mentions: [handle("target")] },
            agentCaller("planner"),
          );
          assert.equal(blocked.wakes[0]?.status, "blocked_permission");

          // A human relay on the same plan-ceiling board reaches the full-access target and
          // preserves the original author handle.
          const relayed = yield* boards.relayBlockedWake({
            boardId: board.boardId,
            seq: blocked.seq,
            targetHandle: handle("target"),
          });
          assert.equal(relayed.wake.status, "queued");
          yield* boards.drainWakes();
          assert.equal(kit.sends.length, 2);
          assert.equal(kit.sends[1]?.mode, "queue");
          assert.isUndefined(kit.limits[1]);
          assert.include(kit.sends[1]?.text ?? "", "Relayed by user.");
          if (kit.sends[1]?.notification?.source.kind === "coordination_board") {
            assert.equal(kit.sends[1].notification.source.fromHandle, "planner");
          }

          const blockedAgain = yield* boards.postMessage(
            { boardId: board.boardId, body: "please run again", mentions: [handle("target")] },
            agentCaller("planner"),
          );
          assert.equal(blockedAgain.wakes[0]?.status, "blocked_permission");

          yield* boards.controlBoard({ boardId: board.boardId, action: "pause" });
          const pausedRelay = yield* Effect.flip(
            boards.relayBlockedWake({
              boardId: board.boardId,
              seq: blockedAgain.seq,
              targetHandle: handle("target"),
            }),
          );
          assert.equal(pausedRelay.code, "invalid_request");

          yield* boards.controlBoard({ boardId: board.boardId, action: "resume" });
          yield* boards.controlBoard({ boardId: board.boardId, action: "close" });
          const closedRelay = yield* Effect.flip(
            boards.relayBlockedWake({
              boardId: board.boardId,
              seq: blockedAgain.seq,
              targetHandle: handle("target"),
            }),
          );
          assert.equal(closedRelay.code, "board_closed");
        }).pipe(Effect.provide(kit.layer));
      }),
  );

  it.effect("scopes clientRequestId deduplication to the calling member", () =>
    Effect.gen(function* () {
      const kit = makeKit();
      const ownerId = kit.setShell("owner");
      kit.setShell("alice");
      kit.setShell("bob");

      yield* Effect.gen(function* () {
        const boards = yield* CoordinationBoardService.CoordinationBoardService;
        const board = yield* boards.setupBoard({
          ownerThreadId: ownerId,
          members: [member("alice", "alice"), member("bob", "bob")],
        });
        const alice = yield* boards.postMessage(
          { boardId: board.boardId, body: "alice ack", clientRequestId: "ack-1" },
          agentCaller("alice"),
        );
        const bob = yield* boards.postMessage(
          { boardId: board.boardId, body: "bob ack", clientRequestId: "ack-1" },
          agentCaller("bob"),
        );
        assert.equal(alice.seq, 1);
        assert.equal(bob.seq, 2);
        const replay = yield* boards.postMessage(
          { boardId: board.boardId, body: "alice ack", clientRequestId: "ack-1" },
          agentCaller("alice"),
        );
        assert.equal(replay.seq, 1);
      }).pipe(Effect.provide(kit.layer));
    }),
  );

  it.effect("derives remote member status from remote subagents and peer links", () =>
    Effect.gen(function* () {
      const kit = makeKit();
      const ownerId = kit.setShell("owner");
      const remoteEnv = EnvironmentId.make("env-remote");
      const linkedOnlyEnv = EnvironmentId.make("env-linked-only");
      const expiredEnv = EnvironmentId.make("env-expired");
      const missingEnv = EnvironmentId.make("env-missing");
      kit.setLink(remoteEnv, "Remote");
      kit.setLink(linkedOnlyEnv, "Linked");
      kit.setLink(expiredEnv, {
        label: "Expired",
        expiresAt: DateTime.makeUnsafe(0),
      });
      kit.setSubagents(ownerId, [
        remoteSubagent(remoteEnv, tid("remote-working"), "running"),
        remoteSubagent(remoteEnv, tid("remote-waiting"), "waiting"),
        remoteSubagent(remoteEnv, tid("remote-done"), "completed"),
      ]);

      yield* Effect.gen(function* () {
        const boards = yield* CoordinationBoardService.CoordinationBoardService;
        const board = yield* boards.setupBoard({
          ownerThreadId: ownerId,
          members: [
            { handle: "working", environmentId: remoteEnv, threadId: tid("remote-working") },
            { handle: "waiting", environmentId: remoteEnv, threadId: tid("remote-waiting") },
            { handle: "done", environmentId: remoteEnv, threadId: tid("remote-done") },
            { handle: "linked", environmentId: linkedOnlyEnv, threadId: tid("linked-thread") },
            { handle: "expired", environmentId: expiredEnv, threadId: tid("expired-thread") },
            { handle: "missing", environmentId: missingEnv, threadId: tid("missing-thread") },
          ],
        });
        const read = yield* boards.readBoard({ boardId: board.boardId }, userCaller);
        const statuses = new Map(
          read.members.map((entry) => [String(entry.handle), entry.status] as const),
        );
        assert.equal(statuses.get("working"), "working");
        assert.equal(statuses.get("waiting"), "waiting");
        assert.equal(statuses.get("done"), "completed");
        assert.equal(statuses.get("linked"), "waiting");
        assert.equal(statuses.get("expired"), "offline");
        assert.equal(statuses.get("missing"), "offline");
      }).pipe(Effect.provide(kit.layer));
    }),
  );

  it.effect("does not wake a remote member removed after the wake was queued", () =>
    Effect.gen(function* () {
      const kit = makeKit();
      const ownerId = kit.setShell("owner");
      const remoteEnv = EnvironmentId.make("env-remote");
      const remoteThread = ThreadId.make("remote-thread");

      yield* Effect.gen(function* () {
        const boards = yield* CoordinationBoardService.CoordinationBoardService;
        const board = yield* boards.setupBoard({
          ownerThreadId: ownerId,
          members: [{ handle: "remoter", environmentId: remoteEnv, threadId: remoteThread }],
        });
        const posted = yield* boards.postMessage(
          { boardId: board.boardId, body: "wake", mentions: [handle("remoter")] },
          userCaller,
        );
        assert.equal(posted.wakes[0]?.status, "queued");
        yield* boards.setupBoard({ ownerThreadId: ownerId, removeHandles: ["remoter"] });
        yield* boards.drainWakes();
        assert.equal(kit.remoteCalls.length, 0);
        const after = (yield* boards.getBoardForThread(ownerId)).board;
        const wake = after?.messages.find((message) => message.seq === posted.seq)?.wakes[0];
        assert.equal(wake?.status, "blocked_offline");
        assert.equal(wake?.reason, "member_removed");
      }).pipe(Effect.provide(kit.layer));
    }),
  );

  it.effect(
    "clears stale board snapshots when a member is removed and resets re-registered handles",
    () =>
      Effect.gen(function* () {
        const kit = makeKit();
        const ownerId = kit.setShell("owner");
        const worker = kit.setShell("worker");

        yield* Effect.gen(function* () {
          const boards = yield* CoordinationBoardService.CoordinationBoardService;
          const board = yield* boards.setupBoard({
            ownerThreadId: ownerId,
            members: [
              {
                handle: "worker",
                role: "builder",
                environmentId: envId,
                threadId: worker,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-old",
              },
            ],
          });
          yield* boards.postMessage(
            { boardId: board.boardId, body: "hello" },
            agentCaller("worker"),
          );

          const ready = yield* Deferred.make<void>();
          const collection = boards.subscribeThread(worker).pipe(
            Stream.tap((item) =>
              item.kind === "snapshot"
                ? Deferred.succeed(ready, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ),
            Stream.take(2),
            Stream.runCollect,
          );
          const fiber = yield* Effect.forkChild(collection);
          yield* Deferred.await(ready);
          yield* boards.setupBoard({ ownerThreadId: ownerId, removeHandles: ["worker"] });
          const items = Array.from(yield* Fiber.join(fiber));
          assert.equal(items[1]?.kind, "snapshot");
          assert.isNull(items[1]?.board);

          const reRegistered = yield* boards.setupBoard({
            ownerThreadId: ownerId,
            members: [
              {
                handle: "worker",
                role: "reviewer",
                environmentId: envId,
                threadId: tid("worker-new"),
                providerInstanceId: ProviderInstanceId.make("claude"),
                driver: ProviderDriverKind.make("claude-code"),
                model: "claude-new",
              },
            ],
          });
          const workerMember = reRegistered.members.find((entry) => entry.handle === "worker");
          assert.equal(workerMember?.lastReadSeq, 0);
          assert.equal(workerMember?.role, "reviewer");
          assert.equal(workerMember?.threadId, tid("worker-new"));
          assert.equal(workerMember?.providerInstanceId, "claude");
          assert.equal(workerMember?.driver, "claude-code");
          assert.equal(workerMember?.model, "claude-new");
        }).pipe(Effect.provide(kit.layer));
      }),
  );

  it.effect("discards a delegation-prepared empty board but keeps a board with messages", () =>
    Effect.gen(function* () {
      const kit = makeKit();
      const ownerId = kit.setShell("owner");
      yield* Effect.gen(function* () {
        const boards = yield* CoordinationBoardService.CoordinationBoardService;
        const empty = yield* boards.setupBoardForDelegation({
          ownerThreadId: ownerId,
          handle: "empty-child",
          allowExistingHandle: false,
        });
        assert.isTrue(empty.created);
        yield* boards.releaseDelegationPreparation(empty.board.boardId, {
          discardIfEmpty: true,
        });
        assert.isNull((yield* boards.getBoardForThread(ownerId)).board);

        const withMessage = yield* boards.setupBoardForDelegation({
          ownerThreadId: ownerId,
          handle: "message-child",
          allowExistingHandle: false,
        });
        yield* boards.postMessage(
          { boardId: withMessage.board.boardId, body: "keep me" },
          userCaller,
        );
        yield* boards.releaseDelegationPreparation(withMessage.board.boardId, {
          discardIfEmpty: true,
        });
        assert.isNotNull((yield* boards.getBoardForThread(ownerId)).board);
      }).pipe(Effect.provide(kit.layer));
    }),
  );

  it.effect(
    "keeps a delegation-prepared board alive while a parallel preparation is in flight",
    () =>
      Effect.gen(function* () {
        const kit = makeKit();
        const ownerId = kit.setShell("owner");
        yield* Effect.gen(function* () {
          const boards = yield* CoordinationBoardService.CoordinationBoardService;
          const first = yield* boards.setupBoardForDelegation({
            ownerThreadId: ownerId,
            handle: "first-child",
            allowExistingHandle: false,
          });
          const second = yield* boards.setupBoardForDelegation({
            ownerThreadId: ownerId,
            handle: "second-child",
            allowExistingHandle: false,
          });
          assert.isTrue(first.created);
          assert.isFalse(second.created);
          assert.equal(first.board.boardId, second.board.boardId);

          // Call A fails while Call B is still in flight: the board must stay alive.
          yield* boards.releaseDelegationPreparation(first.board.boardId, {
            discardIfEmpty: true,
          });
          assert.equal(
            (yield* boards.getBoardForThread(ownerId)).board?.boardId,
            first.board.boardId,
          );

          // Call B registers its child; the board now has a member and stays alive.
          yield* boards.registerDelegatedMember({
            ownerThreadId: ownerId,
            handle: "second-child",
            environmentId: envId,
            threadId: tid("second-child-thread"),
          });
          yield* boards.releaseDelegationPreparation(first.board.boardId, {
            discardIfEmpty: true,
          });
          assert.isNotNull((yield* boards.getBoardForThread(ownerId)).board);
        }).pipe(Effect.provide(kit.layer));
      }),
  );

  it.effect(
    "discards a delegation-prepared board after every parallel preparation fails and releases",
    () =>
      Effect.gen(function* () {
        const kit = makeKit();
        const ownerId = kit.setShell("owner");
        yield* Effect.gen(function* () {
          const boards = yield* CoordinationBoardService.CoordinationBoardService;
          const first = yield* boards.setupBoardForDelegation({
            ownerThreadId: ownerId,
            handle: "first-child",
            allowExistingHandle: false,
          });
          const second = yield* boards.setupBoardForDelegation({
            ownerThreadId: ownerId,
            handle: "second-child",
            allowExistingHandle: false,
          });
          assert.isTrue(first.created);
          assert.isFalse(second.created);
          assert.equal(first.board.boardId, second.board.boardId);

          // Call A fails first: B still holds a preparation, so the board stays.
          yield* boards.releaseDelegationPreparation(first.board.boardId, {
            discardIfEmpty: true,
          });
          assert.isNotNull((yield* boards.getBoardForThread(ownerId)).board);

          // Call B fails last: the empty auto-created board is discarded.
          yield* boards.releaseDelegationPreparation(second.board.boardId, {
            discardIfEmpty: true,
          });
          assert.isNull((yield* boards.getBoardForThread(ownerId)).board);
        }).pipe(Effect.provide(kit.layer));
      }),
  );

  it.effect(
    "keeps a delegation-prepared board when an earlier release opts out of discarding",
    () =>
      Effect.gen(function* () {
        const kit = makeKit();
        const ownerId = kit.setShell("owner");
        yield* Effect.gen(function* () {
          const boards = yield* CoordinationBoardService.CoordinationBoardService;
          const first = yield* boards.setupBoardForDelegation({
            ownerThreadId: ownerId,
            handle: "first-child",
            allowExistingHandle: false,
          });
          const second = yield* boards.setupBoardForDelegation({
            ownerThreadId: ownerId,
            handle: "second-child",
            allowExistingHandle: false,
          });
          assert.isTrue(first.created);
          assert.isFalse(second.created);
          assert.equal(first.board.boardId, second.board.boardId);

          // Call A preserves the board: the auto-created discard flag is revoked for good.
          yield* boards.releaseDelegationPreparation(first.board.boardId, {
            discardIfEmpty: false,
          });
          assert.isNotNull((yield* boards.getBoardForThread(ownerId)).board);

          // A later failing call must never delete the preserved empty board.
          yield* boards.releaseDelegationPreparation(second.board.boardId, {
            discardIfEmpty: true,
          });
          assert.equal(
            (yield* boards.getBoardForThread(ownerId)).board?.boardId,
            first.board.boardId,
          );
        }).pipe(Effect.provide(kit.layer));
      }),
  );

  it.effect("rejects the reserved coordinator handle for delegation before creating a board", () =>
    Effect.gen(function* () {
      const kit = makeKit();
      const ownerId = kit.setShell("owner");
      yield* Effect.gen(function* () {
        const boards = yield* CoordinationBoardService.CoordinationBoardService;
        const reserved = yield* Effect.flip(
          boards.setupBoardForDelegation({
            ownerThreadId: ownerId,
            handle: "coordinator",
            allowExistingHandle: false,
          }),
        );
        assert.equal(reserved.code, "invalid_request");
        assert.isNull((yield* boards.getBoardForThread(ownerId)).board);
      }).pipe(Effect.provide(kit.layer));
    }),
  );

  it.effect("rejects reserved user and system handles for board members", () =>
    Effect.gen(function* () {
      const kit = makeKit();
      const ownerId = kit.setShell("owner");
      yield* Effect.gen(function* () {
        const boards = yield* CoordinationBoardService.CoordinationBoardService;
        for (const handle of ["user", "system"] as const) {
          const setupError = yield* Effect.flip(
            boards.setupBoard({
              ownerThreadId: ownerId,
              members: [{ handle, environmentId: envId, threadId: tid(`member-${handle}`) }],
            }),
          );
          assert.equal(setupError.code, "invalid_request");
          assert.isNull((yield* boards.getBoardForThread(ownerId)).board);

          const delegationError = yield* Effect.flip(
            boards.setupBoardForDelegation({
              ownerThreadId: ownerId,
              handle,
              allowExistingHandle: false,
            }),
          );
          assert.equal(delegationError.code, "invalid_request");
          assert.isNull((yield* boards.getBoardForThread(ownerId)).board);
        }
      }).pipe(Effect.provide(kit.layer));
    }),
  );

  it.effect(
    "wires the coordination board service to peer links and peer MCP client from the production layer",
    () =>
      Effect.gen(function* () {
        const kit = makeKit();
        const ownerId = kit.setShell("owner");
        const linkedEnvironmentId = EnvironmentId.make("env-linked-peer");
        const linkedThreadId = ThreadId.make("thread-linked-peer");
        const unlinkedEnvironmentId = EnvironmentId.make("env-unlinked-peer");
        yield* Effect.gen(function* () {
          const boards = yield* CoordinationBoardService.CoordinationBoardService;
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT OR REPLACE INTO peer_environment_links (
              environment_id, secret_name, label, urls_json, access, linked_at, expires_at,
              last_reached_at, last_error, fenced
            )
            VALUES (
              ${linkedEnvironmentId}, 'secret-linked-peer', 'Linked Peer', '[]', 'full-access',
              '2026-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', NULL, NULL, 1
            )
          `;
          const board = yield* boards.setupBoard({
            ownerThreadId: ownerId,
            guardrails: { targetCooldownSeconds: 0 },
            members: [
              {
                handle: "linked-worker",
                environmentId: linkedEnvironmentId,
                threadId: linkedThreadId,
              },
              {
                handle: "unlinked-worker",
                environmentId: unlinkedEnvironmentId,
                threadId: ThreadId.make("thread-unlinked-peer"),
              },
            ],
          });
          const posted = yield* boards.postMessage(
            {
              boardId: board.boardId,
              body: "hello",
              mentions: [BoardMemberHandle.make("unlinked-worker")],
            },
            { type: "agent", environmentId: linkedEnvironmentId, threadId: linkedThreadId },
          );
          const afterPost = (yield* boards.getBoardForThread(ownerId)).board;
          const message = afterPost?.messages.find((candidate) => candidate.seq === posted.seq);
          assert.equal(message?.authorEnvironmentLabel, "Linked Peer");

          yield* boards.drainWakes();
          const afterDrain = (yield* boards.getBoardForThread(ownerId)).board;
          const wake = afterDrain?.messages
            .find((candidate) => candidate.seq === posted.seq)
            ?.wakes.find((candidate) => candidate.handle === "unlinked-worker");
          assert.notEqual(wake?.reason, "peer_links_unavailable");
        }).pipe(Effect.provide(kit.productionPeerWiringLayer));
      }),
  );

  it.effect(
    "dispatches sibling wakes and releases in-flight claims after a transient wake failure",
    () =>
      Effect.gen(function* () {
        const kit = makeKit();
        const ownerId = kit.setShell("owner");
        const remoteEnv = EnvironmentId.make("env-remote");
        const handles = ["r1", "r2", "r3", "r4", "r5"] as const;
        yield* Effect.gen(function* () {
          const boards = yield* CoordinationBoardService.CoordinationBoardService;
          const board = yield* boards.setupBoard({
            ownerThreadId: ownerId,
            guardrails: { targetCooldownSeconds: 0, maxMentionsPerPost: 3 },
            members: handles.map((entry) => ({
              handle: entry,
              environmentId: remoteEnv,
              threadId: ThreadId.make(`thread-${entry}`),
            })),
          });
          yield* boards.postMessage(
            {
              boardId: board.boardId,
              body: "first",
              mentions: handles.slice(0, 3).map(handle),
            },
            userCaller,
          );
          yield* boards.postMessage(
            { boardId: board.boardId, body: "second", mentions: handles.slice(3).map(handle) },
            userCaller,
          );
          let failNext = true;
          kit.setRemoteResponder(() => {
            if (failNext) {
              failNext = false;
              return Effect.die("transient remote failure");
            }
            return Effect.succeed({});
          });

          yield* boards.drainWakes();
          const afterFirstDrain = (yield* boards.getBoardForThread(ownerId)).board;
          const wakes = afterFirstDrain?.messages.flatMap((message) => message.wakes) ?? [];
          assert.equal(wakes.filter((wake) => wake.status === "dispatched").length, 4);
          assert.equal(wakes.filter((wake) => wake.status === "queued").length, 1);

          yield* boards.drainWakes();
          const afterSecondDrain = (yield* boards.getBoardForThread(ownerId)).board;
          const allWakes = afterSecondDrain?.messages.flatMap((message) => message.wakes) ?? [];
          assert.equal(allWakes.filter((wake) => wake.status === "dispatched").length, 5);
        }).pipe(Effect.provide(kit.layer));
      }),
  );

  it.effect(
    "delivers a breaker escalation to the coordinator without the stale board mode ceiling",
    () =>
      Effect.gen(function* () {
        const kit = makeKit();
        const ownerId = kit.setShell("owner", {
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        kit.setShell("sender");
        kit.setShell("target-a", {
          runtimeMode: "approval-required",
          interactionMode: "plan",
        });
        kit.setShell("target-b", {
          runtimeMode: "approval-required",
          interactionMode: "plan",
        });
        yield* Effect.gen(function* () {
          const boards = yield* CoordinationBoardService.CoordinationBoardService;
          const board = yield* boards.setupBoard({
            ownerThreadId: ownerId,
            modeCeiling: { runtimeMode: "approval-required", interactionMode: "plan" },
            guardrails: { maxBoardAutoWakes: 1, targetCooldownSeconds: 0 },
            members: [
              member("sender", "sender"),
              member("target-a", "target-a"),
              member("target-b", "target-b"),
            ],
          });
          const post = (to: string) =>
            boards.postMessage(
              { boardId: board.boardId, body: `wake ${to}`, mentions: [handle(to)] },
              agentCaller("sender"),
            );
          const first = yield* post("target-a");
          assert.equal(first.wakes[0]?.status, "queued");
          const tripped = yield* post("target-b");
          assert.equal(tripped.circuitState.status, "open");
          const escalation = tripped.wakes.find((wake) => wake.handle === "coordinator");
          assert.equal(escalation?.status, "queued");

          yield* boards.drainWakes();
          const after = (yield* boards.getBoardForThread(ownerId)).board;
          const coordinatorWake = after?.messages
            .flatMap((message) => message.wakes)
            .find((wake) => wake.handle === "coordinator");
          assert.equal(coordinatorWake?.status, "dispatched");
          const ownerSendIndex = kit.sends.findIndex((send) => send.threadId === ownerId);
          assert.isTrue(ownerSendIndex >= 0);
          assert.isUndefined(kit.limits[ownerSendIndex]);
        }).pipe(Effect.provide(kit.layer));
      }),
  );

  it.effect("bounds inline board snapshots to the latest 50 messages", () =>
    Effect.gen(function* () {
      const kit = makeKit();
      const ownerId = kit.setShell("owner");
      yield* Effect.gen(function* () {
        const boards = yield* CoordinationBoardService.CoordinationBoardService;
        const board = yield* boards.setupBoard({
          ownerThreadId: ownerId,
          guardrails: { maxMessages: 100 },
        });
        for (let index = 0; index < 55; index += 1) {
          yield* boards.postMessage(
            { boardId: board.boardId, body: `message-${index}` },
            userCaller,
          );
        }
        const snapshot = (yield* boards.getBoardForThread(ownerId)).board;
        assert.equal(snapshot?.messages.length, 50);
        assert.equal(snapshot?.messages[0]?.seq, 6);
        assert.equal(snapshot?.messages[49]?.seq, 55);
      }).pipe(Effect.provide(kit.layer));
    }),
  );

  it.effect(
    "dispatches a local wake through the real Orchestrator validation and starts a queued turn",
    () => {
      const projectId = ProjectId.make("project:board-real-wake");
      const ownerId = ThreadId.make("thread:board-real-owner");
      const targetId = ThreadId.make("thread:board-real-target");
      const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
      let failCapabilitiesOnce = false;
      const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
        instanceId: modelSelection.instanceId,
        driver: ProviderDriverKind.make("codex"),
        getCapabilities: () => {
          if (failCapabilitiesOnce) {
            failCapabilitiesOnce = false;
            return Effect.fail(
              new ProviderAdapter.ProviderAdapterCapabilitiesError({
                driver: ProviderDriverKind.make("codex"),
              }),
            );
          }
          return Effect.succeed(CodexProviderCapabilities);
        },
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("No provider process needed in this test."),
      };
      const layerDb = SqlitePersistence.layerMemory;
      const layerSettings = ServerSettings.layerTest();
      const layerCore = ProviderReplayHarness.layerWithRegistry(
        { name: "board-local-wake-test" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDb, runEffectWorker: false },
      );
      const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDb));
      const layerMgmt = Layer.fresh(ThreadManagementService.layer).pipe(
        Layer.provide(Layer.mergeAll(layerCore, layerReceipts, layerSettings)),
      );
      const envService = {
        getEnvironmentId: Effect.succeed(envId),
        getDescriptor: Effect.succeed({
          environmentId: envId,
          label: "Local",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: true },
        }),
      } as unknown as ServerEnvironment.ServerEnvironment["Service"];
      const layer = CoordinationBoardService.layer.pipe(
        Layer.provideMerge(Layer.succeed(ServerEnvironment.ServerEnvironment, envService)),
        Layer.provideMerge(
          Layer.mergeAll(layerDb, layerCore, layerReceipts, layerSettings, layerMgmt).pipe(
            Layer.provideMerge(NodeCrypto.layer),
          ),
        ),
        Layer.fresh,
      );

      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const boards = yield* CoordinationBoardService.CoordinationBoardService;
        for (const [threadId, title] of [
          [ownerId, "Owner"],
          [targetId, "Target"],
        ] as const) {
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId,
            title,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
        }

        const board = yield* boards.setupBoard({
          ownerThreadId: ownerId,
          guardrails: { targetCooldownSeconds: 0 },
          members: [{ handle: "worker", environmentId: envId, threadId: targetId }],
        });
        const posted = yield* boards.postMessage(
          {
            boardId: board.boardId,
            body: "please review the change",
            mentions: [handle("worker")],
          },
          userCaller,
        );
        assert.equal(posted.wakes[0]?.status, "queued");

        yield* boards.drainWakes();

        const after = (yield* boards.getBoardForThread(ownerId)).board;
        const wake = after?.messages[0]?.wakes[0];
        assert.equal(wake?.status, "dispatched");
        const targetProjection = yield* orchestrator.getThreadProjection(targetId);
        assert.isTrue(
          targetProjection.messages.some((message) =>
            message.text.includes("please review the change"),
          ),
        );
        assert.isTrue(targetProjection.runs.length > 0);

        const relayTargetId = ThreadId.make("thread:board-real-relay-target");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`${relayTargetId}:create`),
          threadId: relayTargetId,
          projectId,
          title: "Relay Target",
          modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "plan",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* boards.setupBoard({
          ownerThreadId: ownerId,
          modeCeiling: { runtimeMode: "approval-required", interactionMode: "plan" },
          guardrails: { targetCooldownSeconds: 0 },
          members: [{ handle: "relay-worker", environmentId: envId, threadId: relayTargetId }],
        });
        const ownerCaller: CoordinationBoardService.CoordinationBoardActorContext = {
          type: "agent",
          environmentId: envId,
          threadId: ownerId,
        };
        const relayPost = yield* boards.postMessage(
          {
            boardId: board.boardId,
            body: "relay me",
            mentions: [handle("relay-worker")],
          },
          ownerCaller,
        );
        assert.equal(relayPost.wakes[0]?.status, "queued");

        failCapabilitiesOnce = true;
        yield* boards.drainWakes();

        const sql = yield* SqlClient.SqlClient;
        const wakeRows = yield* sql<{ readonly wake_id: string }>`
          SELECT wake_id FROM coordination_board_wake_outbox
          WHERE board_id = ${board.boardId}
            AND source_seq = ${relayPost.seq}
            AND target_handle = 'relay-worker'
        `;
        const wakeId = wakeRows[0]?.wake_id;
        assert.isDefined(wakeId);
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const rejected = yield* receipts.getByCommandId(
          CommandId.make(`coordination-board-wake:${wakeId}`),
        );
        assert.isTrue(Option.isSome(rejected));
        if (Option.isSome(rejected)) assert.equal(rejected.value.status, "rejected");

        const failedBoard = (yield* boards.getBoardForThread(ownerId)).board;
        const failedWake = failedBoard?.messages
          .find((message) => message.seq === relayPost.seq)
          ?.wakes.find((candidate) => candidate.handle === "relay-worker");
        assert.equal(failedWake?.status, "failed");

        const relayed = yield* boards.relayBlockedWake({
          boardId: board.boardId,
          seq: relayPost.seq,
          targetHandle: handle("relay-worker"),
        });
        assert.equal(relayed.wake.status, "queued");

        yield* boards.drainWakes();
        const relayedBoard = (yield* boards.getBoardForThread(ownerId)).board;
        const relayedWake = relayedBoard?.messages
          .find((message) => message.seq === relayPost.seq)
          ?.wakes.find((candidate) => candidate.handle === "relay-worker");
        assert.equal(relayedWake?.status, "dispatched");
        const relayTargetProjection = yield* orchestrator.getThreadProjection(relayTargetId);
        assert.isTrue(
          relayTargetProjection.messages.some((message) => message.text.includes("relay me")),
        );
      }).pipe(Effect.provide(layer));
    },
  );
});
