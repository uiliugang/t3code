import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthSessionId,
  type ClientActivityLease,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type Project,
  ProjectId,
  ProviderInstanceId,
  RpcClientId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { routineSpan } from "@t3tools/shared/observability";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";

import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as HttpClientError from "effect/http/HttpClientError";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as EnvironmentKeys from "../cloud/environmentKeys.ts";
import {
  AGENT_ACTIVITY_PENDING_REMOVALS_SECRET,
  CLOUD_LINK_REVOKED,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import {
  beginRelaySwitch,
  commitRelaySwitch,
  installRelay,
  type StandbyRelay,
  writeStandbyRelays,
} from "../cloud/standbyRelays.ts";
import { readAgentActivityPublishingActive } from "./AgentAwarenessRelayConfig.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as AgentAwarenessRelay from "./AgentAwarenessRelay.ts";

const official: StandbyRelay = {
  status: "standby",
  publishAgentActivity: true,
  config: {
    relayUrl: "https://relay.t3.codes",
    cloudUserId: "user",
    environmentCredential: "official-credential",
    cloudMintPublicKey: "official-key",
    endpointRuntime: null,
  },
};

const THREAD_ID = ThreadId.make("relay-thread");
const SECOND_THREAD_ID = ThreadId.make("relay-thread-2");
const PROJECT_ID = ProjectId.make("relay-project");
const NOW = "2026-09-04T12:00:00.000Z";

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "running",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: DateTime.makeUnsafe(NOW),
    updatedAt: DateTime.makeUnsafe(NOW),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

const CHILD_THREAD_ID = ThreadId.make("relay-child-thread");

function waitingChild(
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return shell({
    id: CHILD_THREAD_ID,
    title: "Child",
    lineage: {
      rootThreadId: THREAD_ID,
      parentThreadId: THREAD_ID,
      relationshipToParent: "subagent",
    },
    createdBy: "agent",
    creationSource: "mcp",
    activityRunStatus: "running",
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("child-request"),
      kind: "command",
      createdAt: DateTime.makeUnsafe(NOW),
    },
    ...overrides,
  });
}

describe("startup agent activity", () => {
  it("publishes active work and only terminal runs completed after startup", () => {
    const startedAt = DateTime.toEpochMillis(DateTime.makeUnsafe(NOW));
    const oldCompleted = ThreadId.make("old-completed");
    const newCompleted = ThreadId.make("new-completed");
    const oldFailed = ThreadId.make("old-failed");
    const newFailed = ThreadId.make("new-failed");
    const ids = AgentAwarenessRelay.resolveAgentAwarenessRelayActiveThreadIds({
      environmentId: EnvironmentId.make("relay-env"),
      startedAt,
      projects: [{ id: PROJECT_ID, title: "Project" }],
      threads: [
        shell(),
        shell({
          id: oldCompleted,
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T11:59:00.000Z"),
        }),
        shell({
          id: newCompleted,
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:01.000Z"),
        }),
        shell({
          id: oldFailed,
          status: "failed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T11:59:00.000Z"),
        }),
        shell({
          id: newFailed,
          status: "failed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:01.000Z"),
        }),
        shell({ id: ThreadId.make("idle"), status: "idle" }),
        shell({ id: ThreadId.make("missing-project"), projectId: ProjectId.make("missing") }),
      ],
    });
    assert.deepStrictEqual(ids, [THREAD_ID, newCompleted, newFailed]);
  });
});

const tlsHandshakeReset = () =>
  Object.assign(
    new Error("Client network socket disconnected before secure TLS connection was established"),
    {
      code: "ECONNRESET",
    },
  );

const makeTestRelay = Effect.fnUntraced(function* (
  options: {
    readonly respond?: (attempt: number, url: string) => Response | Promise<Response>;
    readonly relayUrl?: string;
    readonly failSecretRead?: (name: string) => boolean;
    readonly linked?: boolean;
    readonly readShell?: (threadId: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell | null>;
    readonly domainEvents?: Stream.Stream<OrchestrationV2DomainEvent>;
    readonly catchUpThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly transportError?: (attempt: number) => Error | undefined;
    readonly onAttempt?: (attempt: number) => Effect.Effect<void>;
    readonly hangAttempt?: (attempt: number) => boolean;
    readonly sharedSecrets?: ServerSecretStore.ServerSecretStore["Service"];
    readonly leases?: Ref.Ref<ReadonlyArray<ClientActivityLease>>;
    readonly holdPhoneAlerts?: boolean;
  } = {},
) {
  const values = new Map<string, Uint8Array>(
    options.linked === false
      ? []
      : [
          [PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true")],
          [
            RELAY_URL_SECRET,
            new TextEncoder().encode(options.relayUrl ?? "https://relay.example.test"),
          ],
          [
            RELAY_ISSUER_SECRET,
            new TextEncoder().encode(options.relayUrl ?? "https://relay.example.test"),
          ],
          [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, new TextEncoder().encode("credential-1")],
        ],
  );
  const baseSecrets =
    options.sharedSecrets ??
    ServerSecretStore.ServerSecretStore.of({
      get: (name) => Effect.succeed(Option.fromUndefinedOr(values.get(name))),
      create: (name, value) => Effect.sync(() => void values.set(name, value)),
      set: (name, value) => Effect.sync(() => void values.set(name, value)),
      remove: (name) => Effect.sync(() => void values.delete(name)),
      getOrCreateRandom: () => Effect.die("Unexpected random secret"),
    });
  const secretReads: string[] = [];
  const secrets = ServerSecretStore.ServerSecretStore.of({
    ...baseSecrets,
    get: (name) =>
      Effect.suspend(() => {
        secretReads.push(name);
        if (options.failSecretRead?.(name)) {
          return Effect.fail(
            new ServerSecretStore.SecretStoreReadError({
              resource: name,
              cause: "temporary read failure",
            }),
          );
        }
        return baseSecrets.get(name);
      }),
  });
  const currentShell = yield* Ref.make<OrchestrationV2ThreadShell | null>(shell());
  const shellReads: ThreadId[] = [];
  const catchUp = { activitySnapshotReads: 0 };
  const threads: AgentAwarenessRelay.AgentAwarenessSource["threads"] = {
    getAgentAwarenessSnapshot: (threadId) =>
      threadId === undefined
        ? Effect.sync(() => {
            catchUp.activitySnapshotReads += 1;
            return { threads: options.catchUpThreads ?? [] };
          })
        : Effect.sync(() => shellReads.push(threadId)).pipe(
            Effect.andThen(options.readShell?.(threadId) ?? Ref.get(currentShell)),
            Effect.map((thread) => ({ threads: thread === null ? [] : [thread] })),
          ),
    listActiveShellIndex: () => Effect.succeed([]),
    streamDomainEvents: options.domainEvents ?? Stream.empty,
  };
  const publications: Array<{
    readonly url: string;
    readonly authorization: string | null;
    readonly audience: string;
    readonly state: RelayAgentActivityState | null;
    readonly protocol: "wake" | "legacy";
  }> = [];
  const httpAttempts = { count: 0 };
  let loadDetails: AgentAwarenessRelay.AgentAwarenessRelay["Service"]["readActivity"];
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      httpAttempts.count += 1;
      if (options.onAttempt !== undefined) {
        yield* options.onAttempt(httpAttempts.count);
      }
      if (options.hangAttempt?.(httpAttempts.count)) {
        return yield* Effect.never;
      }
      const cause = options.transportError?.(httpAttempts.count);
      if (cause !== undefined) {
        return yield* new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            cause,
          }),
        });
      }
      if (request.body._tag !== "Uint8Array")
        return yield* Effect.die("Expected a serialized wake");
      const payload = JSON.parse(new TextDecoder().decode(request.body.body));
      const legacy =
        new URL(request.url).pathname !== "/v1/environments/relay-environment/agent-activity/wake";
      assert.sameMembers(Object.keys(payload), legacy ? ["state", "proof"] : ["proof"]);
      const [header, claims] = payload.proof.split(".");
      assert.equal(
        JSON.parse(Buffer.from(header, "base64url").toString()).typ,
        legacy ? "t3-env-activity+jwt" : "t3-env-activity-wake+jwt",
      );
      const decodedClaims = JSON.parse(Buffer.from(claims, "base64url").toString());
      assert.sameMembers(Object.keys(decodedClaims), [
        "iss",
        "aud",
        "sub",
        "jti",
        "iat",
        "exp",
        "environmentId",
        ...(legacy ? ["threadId", "state"] : []),
      ]);
      if (legacy) {
        assert.equal(
          new URL(request.url).pathname,
          `/v1/environments/relay-environment/threads/${decodedClaims.threadId}/agent-activity`,
        );
        if (payload.state !== null) assert.equal(decodedClaims.threadId, payload.state.threadId);
        assert.deepEqual(decodedClaims.state, payload.state);
        if (payload.state !== null) {
          assert.sameMembers(Object.keys(payload.state), [
            "environmentId",
            "threadId",
            "projectTitle",
            "threadTitle",
            "modelTitle",
            "phase",
            "headline",
            "updatedAt",
            "deepLink",
          ]);
        }
      }
      const states = yield* loadDetails().pipe(Effect.orDie);
      publications.push({
        url: request.url,
        authorization: request.headers.authorization ?? null,
        audience: decodedClaims.aud,
        state: legacy
          ? payload.state
          : (states.find((state) => state.threadId === THREAD_ID) ?? null),
        protocol: legacy ? "legacy" : "wake",
      });
      const reply =
        options.respond?.(publications.length, request.url) ??
        Response.json({ ok: true, deliveries: [] });
      const response = reply instanceof Promise ? yield* Effect.promise(() => reply) : reply;
      return HttpClientResponse.fromWeb(request, response);
    }),
  );
  const currentProject = yield* Ref.make<Project>({
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace",
    defaultModelSelection: null,
    scripts: [],
    createdAt: NOW,
    updatedAt: NOW,
    deletedAt: null,
  });
  const projects: AgentAwarenessRelay.AgentAwarenessSource["projects"] = {
    snapshot: Ref.get(currentProject).pipe(
      Effect.map((project) => ({ projects: [project], updatedAt: NOW })),
    ),
    getById: () => Ref.get(currentProject).pipe(Effect.asSome),
  };
  const relay = yield* AgentAwarenessRelay.makeWithSource({
    threads,
    projects,
    clientLeases: options.leases === undefined ? Effect.succeed([]) : Ref.get(options.leases),
    holdPhoneAlerts: Effect.succeed(options.holdPhoneAlerts ?? true),
  }).pipe(
    Effect.provide(EnvironmentKeys.layer),
    Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("relay-environment")),
    }),
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.provide(NodeCrypto.layer),
  );
  loadDetails = relay.readActivity;
  return {
    relay,
    secrets,
    secretReads,
    currentShell,
    currentProject,
    shellReads,
    publications,
    httpAttempts,
    catchUp,
  };
});

describe("AgentAwarenessRelay", () => {
  it.effect(
    "reads private details from projections before the first wake and expires old completions",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.makeUnsafe(NOW).epochMilliseconds);
        const recent = shell({ id: SECOND_THREAD_ID, status: "completed" });
        const parent = shell({ title: "confidential ".repeat(32) });
        const archived = shell({
          id: ThreadId.make("archived"),
          archivedAt: DateTime.makeUnsafe(NOW),
        });
        const child = waitingChild();
        const { relay, publications, secrets } = yield* makeTestRelay({
          catchUpThreads: [parent, recent, child, archived],
          readShell: (id) => Effect.succeed(id === CHILD_THREAD_ID ? child : parent),
        });
        const initial = yield* relay.readActivity();
        assert.deepEqual(
          initial.map(({ threadId, phase }) => [threadId, phase]),
          [
            [THREAD_ID, "waiting_for_approval"],
            [SECOND_THREAD_ID, "completed"],
          ],
        );
        assert.isAtMost(initial[0]!.threadTitle.length, 120);
        yield* TestClock.adjust("16 minutes");
        assert.deepEqual(
          (yield* relay.readActivity()).map((row) => row.threadId),
          [THREAD_ID],
        );
        yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("false"));
        assert.deepEqual(yield* relay.readActivity(), []);
        assert.deepEqual(publications, []);

        const busy = yield* makeTestRelay({
          catchUpThreads: [
            ...Array.from({ length: 40 }, (_, index) =>
              shell({ id: ThreadId.make("active-" + index) }),
            ),
            parent,
            child,
          ],
          readShell: (id) => Effect.succeed(id === CHILD_THREAD_ID ? child : parent),
        });
        const limited = yield* busy.relay.readActivity();
        assert.lengthOf(limited, 32);
        assert.equal(limited[0]!.threadId, THREAD_ID);
        assert.deepEqual(busy.publications, []);
      }),
  );

  it.effect("publishes the parent as needing approval while its subagent waits", () =>
    Effect.gen(function* () {
      const shells = yield* Ref.make(
        new Map<ThreadId, OrchestrationV2ThreadShell>([
          [THREAD_ID, shell({ status: "running" })],
          [CHILD_THREAD_ID, waitingChild({ pendingRuntimeRequest: null })],
        ]),
      );
      const setShell = (next: OrchestrationV2ThreadShell) =>
        Ref.update(shells, (current) => new Map(current).set(next.id, next));
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) =>
          Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* setShell(shell({ status: "completed" }));
      yield* setShell(waitingChild());
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 2);
      assert.equal(publications[1]?.state?.phase, "waiting_for_approval");

      // A rename keeps the same request's alert time, so the phone doesn't re-alert.
      yield* setShell(
        shell({
          status: "completed",
          title: "Renamed thread",
          updatedAt: DateTime.makeUnsafe("2026-09-04T12:01:00.000Z"),
        }),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 3);
      assert.equal(publications[2]?.state?.threadTitle, "Renamed thread");
      assert.equal(publications[2]?.state?.updatedAt, publications[1]?.state?.updatedAt);

      yield* setShell(waitingChild({ pendingRuntimeRequest: null }));
      yield* relay.publishThread(CHILD_THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 4);
      assert.equal(publications[3]?.state?.phase, "completed");
    }),
  );

  it.effect("alerts once while a finished subagent waits on the user to act", () =>
    Effect.gen(function* () {
      const login = { taskId: "login", kind: "command" as const, awaited: true as const };
      const shells = yield* Ref.make(
        new Map<ThreadId, OrchestrationV2ThreadShell>([
          [
            THREAD_ID,
            shell({
              status: "completed",
              pendingBackgroundTasks: [
                { taskId: "child", kind: "subagent", childThreadId: CHILD_THREAD_ID },
              ],
            }),
          ],
          [CHILD_THREAD_ID, waitingChild({ activityRunStatus: null, pendingRuntimeRequest: null })],
        ]),
      );
      const setChild = (overrides: Partial<OrchestrationV2ThreadShell>) =>
        Ref.update(shells, (current) =>
          new Map(current).set(
            CHILD_THREAD_ID,
            waitingChild({ activityRunStatus: null, pendingRuntimeRequest: null, ...overrides }),
          ),
        );
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) =>
          Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* setChild({ pendingBackgroundTasks: [{ ...login, needsUserAction: true }] });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running", "waiting_for_input"],
      );

      // Roster churn on the same wait does not alert again.
      yield* setChild({
        pendingBackgroundTasks: [
          { ...login, needsUserAction: true },
          { taskId: "dev", kind: "command" },
        ],
        updatedAt: DateTime.makeUnsafe("2026-09-04T12:01:00.000Z"),
      });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 2);

      // A newer mark behind the first one in the roster is a new wait and alerts again.
      yield* setChild({
        pendingBackgroundTasks: [
          { ...login, needsUserAction: true, needsUserActionAt: "2026-09-04T12:00:10.000Z" },
          {
            taskId: "dev",
            kind: "command",
            awaited: true,
            needsUserAction: true,
            needsUserActionAt: "2026-09-04T12:00:20.000Z",
          },
        ],
        updatedAt: DateTime.makeUnsafe("2026-09-04T12:02:00.000Z"),
      });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 3);
      assert.equal(publications[2]?.state?.phase, "waiting_for_input");
      assert.equal(publications[2]?.state?.updatedAt, "2026-09-04T12:02:00.000Z");

      yield* setChild({ pendingBackgroundTasks: [] });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 4);
      assert.equal(publications[3]?.state?.phase, "running");
    }),
  );

  it.effect("publishes the parent as needing input when its subagent raises a secret card", () =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe(NOW);
      const child = waitingChild({
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("child-secret-card"),
          kind: "user_input",
          createdAt: now,
          blocking: true,
          userOnly: true,
        },
      });
      const parent = shell({ status: "completed" });
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const pulls = yield* Queue.unbounded<void>();
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) => Effect.succeed(threadId === child.id ? child : parent),
        domainEvents: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
        ),
      });
      yield* relay.start();
      yield* Queue.take(pulls);
      const runId = RunId.make("run:child-secret-card");
      // Recording a secret card emits only this event for the child.
      yield* Queue.offer(events, {
        id: EventId.make("event:child-secret-card"),
        type: "turn-item.updated",
        threadId: CHILD_THREAD_ID,
        runId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("child-secret-card"),
          threadId: CHILD_THREAD_ID,
          runId,
          nodeId: NodeId.make("node:child-secret-card"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: "SMS code",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "secret_request",
          label: "SMS code",
          reason: "The agent needs the code.",
          secretStatus: "pending",
        },
      });
      yield* Queue.take(pulls);
      yield* relay.drain;
      assert.equal(publications.length, 1);
      assert.equal(publications[0]?.state?.phase, "waiting_for_input");
    }),
  );

  it.effect("reads a tool completion only when it can end background work", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const pulls = yield* Queue.unbounded<void>();
      const { relay, shellReads, currentShell, publications } = yield* makeTestRelay({
        domainEvents: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
        ),
      });
      yield* relay.start();
      yield* Queue.take(pulls);
      const send = (event: OrchestrationV2DomainEvent) =>
        Queue.offer(events, event).pipe(
          Effect.andThen(Queue.take(pulls)),
          Effect.andThen(relay.drain),
        );
      const now = yield* DateTime.now;
      const runId = RunId.make("run:foreground");
      const base = { threadId: THREAD_ID, occurredAt: now };
      const tool = {
        ...base,
        id: EventId.make("event:command"),
        type: "turn-item.updated",
        payload: {
          id: TurnItemId.make("command"),
          type: "command_execution",
          threadId: THREAD_ID,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          title: null,
          input: "pwd",
          status: "completed",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      } satisfies OrchestrationV2DomainEvent;
      const run = {
        ...base,
        id: EventId.make("event:running"),
        type: "run.updated",
        payload: {
          id: runId,
          threadId: THREAD_ID,
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: shell().modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:run"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      } satisfies OrchestrationV2DomainEvent;
      yield* send(tool);
      assert.lengthOf(shellReads, 1);
      yield* send(run);
      yield* send(tool);
      assert.lengthOf(shellReads, 2);
      yield* send({ ...run, payload: { ...run.payload, status: "completed", completedAt: now } });
      yield* Ref.set(currentShell, shell({ status: "completed" }));
      yield* send(tool);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.at(-1)?.state?.phase, "completed");
    }),
  );

  it.effect("coalesces queued updates and reruns a thread dirtied during publishing", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const rerunStarted = yield* Deferred.make<void>();
      const releaseRerun = yield* Deferred.make<void>();
      const processed: Array<{ threadId: ThreadId; revision: number }> = [];
      let revision = 1;
      const worker = yield* AgentAwarenessRelay.makeAgentAwarenessPublishWorker((threadId) =>
        Effect.gen(function* () {
          const currentRevision = revision;
          const index = processed.length;
          processed.push({ threadId, revision: currentRevision });
          if (index === 0) {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
          } else if (threadId === THREAD_ID) {
            yield* Deferred.succeed(rerunStarted, undefined);
            yield* Deferred.await(releaseRerun);
          }
        }),
      );
      yield* worker.enqueue(THREAD_ID);
      yield* Deferred.await(started);
      revision = 2;
      for (let i = 0; i < 100; i++) {
        yield* worker.enqueue(SECOND_THREAD_ID);
        yield* worker.enqueue(THREAD_ID);
      }
      const drained = yield* Deferred.make<void>();
      const draining = yield* worker.drain.pipe(
        Effect.andThen(Deferred.succeed(drained, undefined)),
        Effect.forkChild,
      );
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(rerunStarted);
      assert.isFalse(yield* Deferred.isDone(drained));
      yield* Deferred.succeed(releaseRerun, undefined);
      yield* Fiber.join(draining);
      assert.deepEqual(processed, [
        { threadId: THREAD_ID, revision: 1 },
        { threadId: SECOND_THREAD_ID, revision: 2 },
        { threadId: THREAD_ID, revision: 2 },
      ]);
    }),
  );

  it.effect(
    "wakes again when an uncertain delivery is followed by a return to the last confirmed state",
    () =>
      Effect.gen(function* () {
        const { relay, currentShell, publications } = yield* makeTestRelay({
          respond: (attempt) =>
            attempt === 2
              ? new Response(null, { status: 503 })
              : Response.json({ ok: true, deliveries: [] }),
        });
        yield* relay.publishThread(THREAD_ID);
        yield* Ref.set(currentShell, shell({ title: "Intermediate" }));
        yield* relay.publishThread(THREAD_ID);
        yield* Ref.set(currentShell, shell());
        yield* relay.publishThread(THREAD_ID);
        assert.deepEqual(
          publications.map(({ state }) => state?.threadTitle),
          ["Thread", "Intermediate", "Thread"],
        );
      }),
  );

  it.effect("keeps a failed publish's backoff while stream events keep arriving", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const pulls = yield* Queue.unbounded<void>();
      const { relay, currentShell, publications } = yield* makeTestRelay({
        domainEvents: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
        ),
        respond: (attempt) =>
          attempt === 1
            ? new Response("unavailable", { status: 503 })
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.start();
      yield* Queue.take(pulls);
      let emitted = 0;
      const emit = (title: string) =>
        Effect.gen(function* () {
          emitted += 1;
          yield* Ref.set(currentShell, shell({ title }));
          yield* Queue.offer(events, {
            id: EventId.make(`event:publish-backoff:${emitted}`),
            type: "thread.created",
            threadId: THREAD_ID,
            occurredAt: DateTime.makeUnsafe(NOW),
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: THREAD_ID,
              projectId: PROJECT_ID,
              title,
              providerInstanceId: ProviderInstanceId.make("codex"),
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "test-model",
              },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: {
                rootThreadId: THREAD_ID,
                parentThreadId: null,
                relationshipToParent: null,
              },
              forkedFrom: null,
              createdAt: DateTime.makeUnsafe(NOW),
              updatedAt: DateTime.makeUnsafe(NOW),
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          });
          yield* Queue.take(pulls);
          yield* relay.drain;
        });

      yield* emit("First");
      assert.equal(publications.length, 1);
      // The first attempt failed, so a one-second backoff now waits to republish.
      yield* TestClock.adjust("100 millis");
      yield* emit("Second");
      yield* emit("Third");
      assert.equal(publications.length, 1);

      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.equal(publications.length, 2);
      assert.equal(publications[1]?.state?.threadTitle, "Third");
    }),
  );

  it.effect(
    "keeps retry backoff and activates transport cooldown when a stalled publish times out while events arrive",
    () =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const pulls = yield* Queue.unbounded<void>();
        const primaryShell = yield* Ref.make<OrchestrationV2ThreadShell>(shell());
        const firstAttemptStarted = yield* Deferred.make<void>();
        const { relay, publications, httpAttempts } = yield* makeTestRelay({
          domainEvents: Stream.fromEffectRepeat(
            Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
          ),
          readShell: (threadId) =>
            threadId === THREAD_ID
              ? Ref.get(primaryShell)
              : Effect.succeed(shell({ id: threadId })),
          onAttempt: (attempt) =>
            attempt === 1
              ? Deferred.succeed(firstAttemptStarted, undefined).pipe(Effect.asVoid)
              : Effect.void,
          hangAttempt: (attempt) => attempt === 1,
        });
        yield* relay.start();
        yield* Queue.take(pulls);
        let emitted = 0;
        const emit = (title: string) =>
          Effect.gen(function* () {
            emitted += 1;
            yield* Ref.set(primaryShell, shell({ title }));
            yield* Queue.offer(events, {
              id: EventId.make(`event:timeout-backoff:${emitted}`),
              type: "thread.created",
              threadId: THREAD_ID,
              occurredAt: DateTime.makeUnsafe(NOW),
              payload: {
                createdBy: "user",
                creationSource: "web",
                id: THREAD_ID,
                projectId: PROJECT_ID,
                title,
                providerInstanceId: ProviderInstanceId.make("codex"),
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "test-model",
                },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: null,
                lineage: {
                  rootThreadId: THREAD_ID,
                  parentThreadId: null,
                  relationshipToParent: null,
                },
                forkedFrom: null,
                createdAt: DateTime.makeUnsafe(NOW),
                updatedAt: DateTime.makeUnsafe(NOW),
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: null,
              },
            });
            yield* Queue.take(pulls);
          });

        // Start attempt 1 (hangs until 10s timeout), then emit another event while it is in flight.
        yield* emit("InFlight1");
        yield* Deferred.await(firstAttemptStarted);
        assert.equal(httpAttempts.count, 1);
        yield* emit("InFlight2");

        // Trigger the 10s timeout: neither the queued event nor another thread should hit the relay immediately.
        yield* TestClock.adjust("10 seconds");
        yield* relay.drain;
        assert.equal(httpAttempts.count, 1);

        yield* relay.publishThread(SECOND_THREAD_ID);
        assert.equal(httpAttempts.count, 1);

        // Before the 3s transport cooldown expires, no retry fires.
        yield* TestClock.adjust("2 seconds");
        yield* relay.drain;
        assert.equal(httpAttempts.count, 1);

        // Once the cooldown elapses, both threads publish with the latest state.
        yield* TestClock.adjust("2 seconds");
        yield* relay.drain;
        assert.equal(httpAttempts.count, 3);
        assert.equal(publications.length, 2);
        assert.equal(
          publications.find((pub) => pub.state?.threadId === THREAD_ID)?.state?.threadTitle,
          "InFlight2",
        );
      }),
  );

  it.effect("recovers a pre-TLS disconnect without scheduling a duplicate wake", () =>
    Effect.gen(function* () {
      const { relay, publications, httpAttempts } = yield* makeTestRelay({
        transportError: (attempt) => (attempt === 1 ? tlsHandshakeReset() : undefined),
      });
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);
      yield* TestClock.adjust("1 minute");
      yield* relay.drain;
      assert.equal(httpAttempts.count, 2);
    }),
  );

  it.effect("retries a pre-TLS disconnect only once across consecutive cooldown probes", () =>
    Effect.gen(function* () {
      const { relay, httpAttempts } = yield* makeTestRelay({ transportError: tlsHandshakeReset });
      yield* relay.publishThread(THREAD_ID);
      assert.equal(httpAttempts.count, 2);
      yield* TestClock.adjust("3 seconds");
      yield* relay.drain;
      assert.equal(httpAttempts.count, 3);
    }),
  );

  it.effect("does not retry a TLS handshake after the relay credential is removed", () =>
    Effect.gen(function* () {
      const { relay, secrets, httpAttempts } = yield* makeTestRelay({
        onAttempt: (): Effect.Effect<void> =>
          secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET).pipe(Effect.orDie),
        transportError: tlsHandshakeReset,
      });
      yield* relay.publishThread(THREAD_ID);
      assert.equal(httpAttempts.count, 1);
    }),
  );

  it.effect("does not immediately replay a wake after an ambiguous socket reset", () =>
    Effect.gen(function* () {
      const { relay, httpAttempts } = yield* makeTestRelay({
        transportError: () => Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
      });
      yield* relay.publishThread(THREAD_ID);
      assert.equal(httpAttempts.count, 1);
    }),
  );

  it.effect(
    "cools the endpoint down after a transport failure instead of retrying every thread",
    () =>
      Effect.gen(function* () {
        let offline = true;
        const { relay, publications, httpAttempts } = yield* makeTestRelay({
          readShell: (threadId) => Effect.succeed(shell({ id: threadId })),
          transportError: () => (offline ? new Error("getaddrinfo EAI_AGAIN") : undefined),
        });
        yield* relay.publishThread(THREAD_ID);
        assert.equal(httpAttempts.count, 1);

        // Cooldown skips the second thread's attempt, but its retry still lands once it expires.
        yield* relay.publishThread(SECOND_THREAD_ID);
        assert.equal(httpAttempts.count, 1);
        assert.equal(publications.length, 0);

        offline = false;
        yield* TestClock.adjust("1 second");
        yield* relay.drain;
        assert.equal(httpAttempts.count, 1);

        yield* TestClock.adjust("4 seconds");
        yield* relay.drain;
        assert.isAtLeast(httpAttempts.count, 2);
        assert.equal(publications.length, 2);
      }),
  );

  it.effect(
    "backs off the shared endpoint cooldown across consecutive gateway timeouts and resets after recovery",
    () =>
      Effect.gen(function* () {
        let mode: "504" | "ok" = "504";
        const { relay, publications, httpAttempts } = yield* makeTestRelay({
          readShell: (threadId) => Effect.succeed(shell({ id: threadId })),
          respond: () =>
            mode === "504"
              ? new Response("Gateway Timeout", { status: 504 })
              : Response.json({ ok: true, deliveries: [] }),
        });

        // First 504 arms a 3s shared endpoint cooldown; another thread must not hammer immediately.
        yield* relay.publishThread(THREAD_ID);
        assert.equal(httpAttempts.count, 1);
        yield* relay.publishThread(SECOND_THREAD_ID);
        assert.equal(httpAttempts.count, 1);

        // After 3s, the retry probes once and hits a second 504, escalating cooldown to 6s.
        yield* TestClock.adjust("3 seconds");
        yield* relay.drain;
        assert.equal(httpAttempts.count, 2);

        // At +4s (past 3s, before 6s), cooldown still suppresses attempts across threads.
        yield* TestClock.adjust("4 seconds");
        yield* relay.drain;
        assert.equal(httpAttempts.count, 2);

        // Once the 6s cooldown expires with the relay healthy, both threads deliver and cooldown resets.
        mode = "ok";
        yield* TestClock.adjust("3 seconds");
        yield* relay.drain;
        assert.equal(httpAttempts.count, 4);
        assert.equal(publications.length, 4);

        // A later 504 starts from the initial 3s cooldown again instead of the escalated 12s window.
        mode = "504";
        const THIRD_THREAD_ID = ThreadId.make("thread-3");
        yield* relay.publishThread(THIRD_THREAD_ID);
        assert.equal(httpAttempts.count, 5);
        mode = "ok";
        yield* TestClock.adjust("3 seconds");
        yield* relay.drain;
        assert.equal(httpAttempts.count, 6);
      }),
  );

  it.effect("does not send a tombstone for a deleted subagent", () =>
    Effect.gen(function* () {
      const childShell = yield* Ref.make<OrchestrationV2ThreadShell | null>(
        waitingChild({ pendingRuntimeRequest: null }),
      );
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) =>
          threadId === CHILD_THREAD_ID ? Ref.get(childShell) : Effect.succeed(shell()),
      });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 0);

      yield* Ref.set(childShell, null);
      yield* relay.publishThread(CHILD_THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 0);
    }),
  );

  it.effect("deduplicates state and republishes title changes", () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const { relay, currentShell, publications } = yield* makeTestRelay().pipe(
        Effect.withTracer(tracer),
      );
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(
        currentShell,
        shell({ updatedAt: DateTime.makeUnsafe("2026-09-04T13:00:00Z") }),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);
      yield* Ref.set(currentShell, shell({ title: "Renamed thread" }));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);
      assert.equal(publications[1]?.state?.threadTitle, "Renamed thread");
      const publishSpans = spans.filter(
        (span) => span.name === "AgentAwarenessRelay.publishThread",
      );
      assert.equal(publishSpans.length, 3);
      assert.isTrue(
        publishSpans.every((span) =>
          Object.entries(routineSpan).every(([key, value]) => span.attributes.get(key) === value),
        ),
      );
      assert.isEmpty(spans.filter((span) => span.name === "publishThreadUnsafe"));
    }),
  );

  it.effect(
    "marks wake and publish proof signing spans routine without marking direct EnvironmentSigningKey.sign calls",
    () =>
      Effect.gen(function* () {
        const spans: Array<Tracer.NativeSpan> = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const { relay, secrets } = yield* makeTestRelay({
          relayUrl: "https://relay.t3.codes",
          respond: (_attempt, url) =>
            url.endsWith("/wake")
              ? new Response(null, { status: 404 })
              : Response.json({ ok: true, deliveries: [] }),
        }).pipe(Effect.withTracer(tracer));

        spans.length = 0;
        yield* relay.publishThread(THREAD_ID);

        for (const name of [
          "AgentAwarenessRelay.makeWakeProof",
          "AgentAwarenessRelay.makePublishProof",
          "EnvironmentSigningKey.sign",
          "relayJwt.sign",
        ] as const) {
          const matching = spans.filter((span) => span.name === name);
          assert.isNotEmpty(matching, `expected ${name} spans`);
          assert.isTrue(
            matching.every((span) => span.attributes.get("t3.trace.routine") === true),
            `expected ${name} spans to have t3.trace.routine === true`,
          );
        }

        spans.length = 0;
        yield* Effect.gen(function* () {
          const signingKey = yield* EnvironmentKeys.EnvironmentSigningKey;
          return yield* signingKey.sign({
            typ: "t3-env-link+jwt",
            payload: { sub: "direct" },
          });
        }).pipe(
          Effect.provide(EnvironmentKeys.layer),
          Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
          Effect.provide(NodeCrypto.layer),
          Effect.withTracer(tracer),
        );

        const directSignSpans = spans.filter(
          (span) => span.name === "EnvironmentSigningKey.sign" || span.name === "relayJwt.sign",
        );
        assert.sameMembers(
          directSignSpans.map((span) => span.name),
          ["EnvironmentSigningKey.sign", "relayJwt.sign"],
        );
        assert.isTrue(
          directSignSpans.every((span) => !span.attributes.has("t3.trace.routine")),
          "expected direct signing spans to omit t3.trace.routine",
        );
      }),
  );

  it.effect(
    "re-publishes a long running thread every few minutes so its card never goes stale",
    () =>
      Effect.gen(function* () {
        const { relay, publications } = yield* makeTestRelay({
          respond: (attempt) =>
            attempt === 3
              ? new Response("unavailable", { status: 503 })
              : Response.json({ ok: true, deliveries: [] }),
        });
        yield* relay.start();
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 1);

        yield* TestClock.adjust("3 minutes");
        yield* relay.drain;
        assert.equal(publications.length, 1);

        yield* TestClock.adjust("1 minute");
        yield* relay.drain;
        assert.equal(publications.length, 2);
        assert.equal(publications[1]?.state?.phase, "running");
        assert.notEqual(publications[1]?.state?.updatedAt, publications[0]?.state?.updatedAt);

        // A heartbeat the relay rejects is retried, not left for the next sweep.
        yield* TestClock.adjust("4 minutes");
        yield* relay.drain;
        assert.equal(publications.length, 3);
        yield* TestClock.adjust("1 second");
        yield* relay.drain;
        assert.equal(publications.length, 4);
        assert.equal(publications[3]?.state?.phase, "running");
      }),
  );

  it.effect(
    "skips heartbeat sweeps for threads published within the minimum age window and renews them on the next sweep",
    () =>
      Effect.gen(function* () {
        const { relay, publications } = yield* makeTestRelay();
        yield* relay.start();

        yield* TestClock.adjust("2 minutes");
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 1);

        // At 4m, only 2 minutes have elapsed since publish, so the sweep skips it.
        yield* TestClock.adjust("2 minutes");
        yield* relay.drain;
        assert.equal(publications.length, 1);

        // At 8m (6 minutes since publish), the next sweep renews well inside the 10-minute stale window.
        yield* TestClock.adjust("4 minutes");
        yield* relay.drain;
        assert.equal(publications.length, 2);
        assert.equal(publications[1]?.state?.phase, "running");
        assert.notEqual(publications[1]?.state?.updatedAt, publications[0]?.state?.updatedAt);
      }),
  );

  it.effect(
    "re-reads a waiting thread without repeating its alert, so renames still reach it",
    () =>
      Effect.gen(function* () {
        const { relay, currentShell, currentProject, publications } = yield* makeTestRelay();
        yield* relay.start();
        yield* Ref.set(
          currentShell,
          shell({
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("parent-request"),
              kind: "command",
              createdAt: DateTime.makeUnsafe(NOW),
            },
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications[0]?.state?.phase, "waiting_for_approval");
        const before = publications.length;
        // A model pick moves the thread's time without changing the wait.
        yield* Ref.update(currentShell, (thread) =>
          thread === null
            ? null
            : {
                ...thread,
                modelSelection: { ...thread.modelSelection, model: "new-model" },
                updatedAt: DateTime.makeUnsafe("2026-09-04T12:00:00.013Z"),
              },
        );
        yield* TestClock.adjust("12 minutes");
        yield* relay.drain;
        assert.equal(publications.length, before);

        // A project rename emits no thread event; the sweep picks it up with the wait's own time.
        yield* Ref.update(currentProject, (project) => ({ ...project, title: "Renamed project" }));
        yield* TestClock.adjust("4 minutes");
        yield* relay.drain;
        assert.equal(publications.length, before + 1);
        assert.equal(publications[before]?.state?.projectTitle, "Renamed project");
        assert.equal(publications[before]?.state?.updatedAt, publications[0]?.state?.updatedAt);
      }),
  );

  it.effect("publishes a tombstone when a completed thread is settled through a domain event", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const pulls = yield* Queue.unbounded<void>();
      const { relay, currentShell, publications } = yield* makeTestRelay({
        domainEvents: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
        ),
      });
      yield* relay.start();
      yield* Queue.take(pulls);
      yield* relay.publishThread(THREAD_ID);
      const terminal = shell({ status: "completed" });
      yield* Ref.set(currentShell, terminal);
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications[1]?.state?.phase, "completed");

      const now = yield* DateTime.now;
      const settled = {
        ...terminal,
        settledOverride: "settled" as const,
        settledAt: now,
        lastVisitedAt: null,
      };
      yield* Ref.set(currentShell, settled);
      yield* Queue.offer(events, {
        id: EventId.make("event:settled"),
        type: "thread.settled",
        threadId: THREAD_ID,
        occurredAt: now,
        payload: settled,
      });
      yield* Queue.take(pulls);
      yield* relay.drain;
      assert.equal(publications.length, 2);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 3);
      assert.equal(publications[2]?.state, null);
    }),
  );

  it.effect("holds a completion through a continuation gap, then publishes it once", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, shell({ status: "completed" }));
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, shell());
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running"],
      );

      yield* Ref.set(currentShell, shell({ status: "completed" }));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running", "completed"],
      );
    }),
  );

  it.effect("still publishes a completion when the thread settles during the hold", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      const completed = shell({ status: "completed" });
      yield* Ref.set(currentShell, completed);
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, {
        ...completed,
        settledOverride: "settled",
        settledAt: yield* DateTime.now,
        lastVisitedAt: null,
      });
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase ?? null),
        ["running", "completed"],
      );

      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase ?? null),
        ["running", "completed", null],
      );
    }),
  );

  it.effect("retries a failed completion even after the thread settles", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay({
        respond: (attempt) =>
          attempt === 2
            ? new Response("unavailable", { status: 503 })
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      const completed = shell({ status: "completed" });
      yield* Ref.set(currentShell, completed);
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      yield* Ref.set(currentShell, {
        ...completed,
        settledOverride: "settled",
        settledAt: yield* DateTime.now,
        lastVisitedAt: null,
      });
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase ?? null),
        ["running", "completed", "completed"],
      );

      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.at(-1)?.state ?? null, null);
    }),
  );

  it.effect("delivers a completion once the network returns after the retry budget runs out", () =>
    Effect.gen(function* () {
      let networkUp = true;
      const delivered: Array<string | null> = [];
      const { relay, currentShell, publications } = yield* makeTestRelay({
        respond: (attempt) => {
          if (!networkUp) throw new TypeError("fetch failed: getaddrinfo EAI_AGAIN");
          delivered.push(publications[attempt - 1]?.state?.phase ?? null);
          return Response.json({ ok: true, deliveries: [] });
        },
      });
      yield* relay.publishThread(THREAD_ID);
      networkUp = false;
      yield* Ref.set(currentShell, shell({ status: "completed" }));
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      for (const delay of [
        "1 second",
        "2 seconds",
        "4 seconds",
        "8 seconds",
        "16 seconds",
      ] as const) {
        yield* TestClock.adjust(delay);
        yield* relay.drain;
      }
      assert.equal(publications.length, 7);
      assert.deepEqual(delivered, ["running"]);

      networkUp = true;
      yield* TestClock.adjust("10 minutes");
      yield* relay.drain;
      assert.deepEqual(delivered, ["running", "completed"]);
    }),
  );

  it.effect(
    "falls back to signed metadata only for the official relay and clears finished rows",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.makeUnsafe(NOW).epochMilliseconds);
        const { relay, currentShell, publications } = yield* makeTestRelay({
          relayUrl: "https://relay.t3.codes/",
          respond: (_attempt, url) =>
            url.endsWith("/wake")
              ? new Response(null, { status: 404 })
              : Response.json({ ok: true, deliveries: [] }),
        });
        yield* relay.publishThread(THREAD_ID);
        assert.deepEqual(
          publications.map((p) => p.protocol),
          ["wake", "legacy"],
        );
        assert.include(publications[1]?.state, {
          projectTitle: "Project",
          threadTitle: "Thread",
          modelTitle: "test-model",
          phase: "running",
        });
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 2);

        yield* Ref.set(currentShell, shell({ title: "Updated title" }));
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications[2]?.protocol, "legacy");
        assert.equal(publications[2]?.state?.threadTitle, "Updated title");

        yield* Ref.set(
          currentShell,
          shell({ status: "completed", latestRunCompletedAt: DateTime.makeUnsafe(NOW) }),
        );
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(publications[3]?.state?.phase, "completed");
        assert.notProperty(publications[3]?.state, "detail");
        assert.equal((yield* relay.readActivity())[0]?.detail, "Review the completed task.");

        yield* Ref.set(currentShell, null);
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(publications[4]?.protocol, "legacy");
        assert.equal(publications[4]?.state, null);
      }),
  );

  it.effect("retries a failed compatibility publication without probing wake again", () =>
    Effect.gen(function* () {
      const { relay, publications } = yield* makeTestRelay({
        relayUrl: "https://relay.t3.codes",
        respond: (attempt, url) =>
          url.endsWith("/wake")
            ? new Response(null, { status: 404 })
            : attempt === 2
              ? new Response(null, { status: 503 })
              : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      assert.deepEqual(
        publications.map((p) => p.protocol),
        ["wake", "legacy"],
      );
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((p) => p.protocol),
        ["wake", "legacy", "legacy"],
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 3);
    }),
  );

  it.effect("preserves other threads' compatibility retries across hourly wake probes", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.makeUnsafe(NOW).epochMilliseconds);
      let recovered = false;
      const { relay, publications } = yield* makeTestRelay({
        relayUrl: "https://relay.t3.codes",
        readShell: (threadId) => Effect.succeed(shell({ id: threadId })),
        respond: (_attempt, url) =>
          url.endsWith("/wake")
            ? new Response(null, { status: 404 })
            : url.includes(`/threads/${SECOND_THREAD_ID}/`) && !recovered
              ? new Response(null, { status: 503 })
              : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* relay.publishThread(SECOND_THREAD_ID);
      yield* TestClock.adjust("60 minutes");
      yield* relay.drain;
      assert.equal(publications.filter((p) => p.protocol === "wake").length, 2);
      const failedAttempts = publications.filter(
        (p) => p.state?.threadId === SECOND_THREAD_ID,
      ).length;
      assert.isAbove(failedAttempts, 0);

      recovered = true;
      yield* TestClock.adjust("2 minutes");
      yield* relay.drain;
      assert.equal(
        publications.filter((p) => p.state?.threadId === SECOND_THREAD_ID).length,
        failedAttempts + 1,
      );
      yield* TestClock.adjust("2 minutes");
      yield* relay.drain;
      assert.equal(
        publications.filter((p) => p.state?.threadId === SECOND_THREAD_ID).length,
        failedAttempts + 1,
      );
    }),
  );

  it.effect(
    "keeps a single official publisher across a tunnel switch, including the credential gap",
    () =>
      Effect.gen(function* () {
        const { relay, secrets, publications, currentShell } = yield* makeTestRelay({
          catchUpThreads: [shell()],
        });
        const custom: StandbyRelay = {
          ...official,
          config: {
            ...official.config,
            relayUrl: "https://relay.example.test",
            environmentCredential: "credential-1",
          },
        };
        yield* installRelay(secrets, official, null);
        yield* writeStandbyRelays(secrets, [custom]);
        yield* relay.start();
        yield* TestClock.adjust("1 second");
        yield* relay.drain;
        yield* beginRelaySwitch(secrets, official, [custom]);
        yield* secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET);
        yield* Ref.set(currentShell, shell({ title: "During switch" }));
        yield* relay.publishThread(THREAD_ID);
        yield* installRelay(secrets, custom, null);
        yield* writeStandbyRelays(secrets, [{ ...official, status: "retrying" }]);
        yield* commitRelaySwitch(secrets);
        yield* relay.requestCatchUp();
        yield* TestClock.adjust("1 second");
        yield* relay.drain;
        yield* Ref.set(currentShell, shell({ title: "After switch" }));
        yield* relay.publishThread(THREAD_ID);
        assert.deepEqual(
          publications.map((p) => p.state?.threadTitle),
          ["Thread", "During switch", "After switch"],
        );
        for (const publication of publications) {
          assert.equal(new URL(publication.url).origin, official.config.relayUrl);
          assert.equal(publication.audience, official.config.relayUrl);
          assert.equal(publication.authorization, "Bearer official-credential");
        }
      }),
  );

  it.effect(
    "honors each relay's publishing preference and excludes paused, revoked and removed bindings",
    () =>
      Effect.gen(function* () {
        const { relay, secrets, publications, currentShell } = yield* makeTestRelay();
        yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("false"));
        yield* writeStandbyRelays(secrets, [official]);
        assert.isTrue(yield* readAgentActivityPublishingActive(secrets));
        yield* relay.publishThread(THREAD_ID);
        assert.lengthOf(yield* relay.readActivity(), 1);
        yield* Ref.set(currentShell, shell({ title: "Changed" }));
        for (const bindings of [
          [{ ...official, publishAgentActivity: false }],
          [{ ...official, status: "paused" }],
          [{ ...official, status: "revoked" }],
          [
            {
              ...official,
              config: {
                ...official.config,
                relayUrl: "https://custom.example.test",
                relayIssuer: official.config.relayUrl,
              },
            },
          ],
          [
            {
              ...official,
              config: { ...official.config, relayIssuer: "https://custom.example.test" },
            },
          ],
          [],
        ] as const) {
          yield* writeStandbyRelays(secrets, bindings);
          assert.isFalse(yield* readAgentActivityPublishingActive(secrets));
          yield* relay.publishThread(THREAD_ID);
          assert.deepEqual(yield* relay.readActivity(), []);
        }
        yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
        yield* relay.publishThread(THREAD_ID);
        yield* secrets.set(CLOUD_LINK_REVOKED, new TextEncoder().encode("true"));
        assert.isFalse(yield* readAgentActivityPublishingActive(secrets));
        yield* Ref.set(currentShell, shell());
        yield* relay.publishThread(THREAD_ID);
        assert.deepEqual(
          publications.map((p) => [new URL(p.url).origin, p.authorization]),
          [
            [official.config.relayUrl, "Bearer official-credential"],
            ["https://relay.example.test", "Bearer credential-1"],
          ],
        );
      }),
  );

  it.effect(
    "does not downgrade a late official wake to plaintext after the binding is removed",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const { relay, secrets, publications } = yield* makeTestRelay({
          onAttempt: (attempt) =>
            attempt === 1
              ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void,
          respond: (attempt) =>
            attempt === 1
              ? new Response(null, { status: 404 })
              : Response.json({ ok: true, deliveries: [] }),
        });
        yield* writeStandbyRelays(secrets, [official]);
        const publish = yield* relay.publishThread(THREAD_ID).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* writeStandbyRelays(secrets, []);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(publish);
        yield* relay.publishThread(THREAD_ID);
        assert.deepEqual(
          publications.map((p) => [p.protocol, new URL(p.url).origin, p.authorization]),
          [
            ["wake", official.config.relayUrl, "Bearer official-credential"],
            ["wake", "https://relay.example.test", "Bearer credential-1"],
          ],
        );
      }),
  );

  it.effect("keeps custom relays wake-only after using official relay compatibility", () =>
    Effect.gen(function* () {
      const { relay, secrets, currentShell, publications } = yield* makeTestRelay({
        relayUrl: "https://relay.t3.codes",
        respond: (_attempt, url) =>
          url.startsWith("https://relay.t3.codes/")
            ? new Response(null, { status: 404 })
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* secrets.set(
        RELAY_URL_SECRET,
        new TextEncoder().encode("https://private.example.test"),
      );
      yield* secrets.set(
        RELAY_ISSUER_SECRET,
        new TextEncoder().encode("https://private.example.test"),
      );
      yield* Ref.set(currentShell, shell({ title: "Private project activity" }));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.at(-1)?.protocol, "wake");
      assert.isTrue(publications.at(-1)?.url.startsWith("https://private.example.test/") ?? false);
    }),
  );

  it.effect("returns to encrypted wake delivery when the official relay gains support", () =>
    Effect.gen(function* () {
      let supported = false;
      const { relay, currentShell, publications } = yield* makeTestRelay({
        relayUrl: "https://relay.t3.codes",
        respond: (_attempt, url) =>
          url.endsWith("/wake") && !supported
            ? new Response(null, { status: 404 })
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      assert.deepEqual(
        publications.map((p) => p.protocol),
        ["wake", "legacy"],
      );
      supported = true;
      yield* TestClock.adjust("60 minutes");
      yield* relay.drain;
      yield* Ref.set(currentShell, shell({ title: "Encrypted again" }));
      yield* relay.publishThread(THREAD_ID);
      assert.deepEqual(
        publications.map((p) => p.protocol),
        ["wake", "legacy", "wake", "wake"],
      );
    }),
  );

  it.effect(
    "backs off repeated official relay wake 404 probes and suppresses duplicate failed HTTP spans",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.makeUnsafe(NOW).epochMilliseconds);
        const endedWakeSpans: Array<string> = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              end(endTime, exit);
              if (span.name.includes("agent-activity/wake") && exit._tag === "Failure") {
                endedWakeSpans.push(span.name);
              }
            };
            return span;
          },
        });
        yield* Effect.gen(function* () {
          const { relay, publications } = yield* makeTestRelay({
            relayUrl: "https://relay.t3.codes",
            respond: (_attempt, url) =>
              url.endsWith("/wake")
                ? new Response(null, { status: 404 })
                : Response.json({ ok: true, deliveries: [] }),
          });
          yield* relay.publishThread(THREAD_ID);
          assert.equal(publications.filter((p) => p.protocol === "wake").length, 1);
          assert.equal(endedWakeSpans.length, 1);

          // First re-probe happens after 60 minutes, without emitting another failed HTTP span.
          yield* TestClock.adjust("60 minutes");
          yield* relay.drain;
          assert.equal(publications.filter((p) => p.protocol === "wake").length, 2);
          assert.equal(endedWakeSpans.length, 1);

          // Second cooldown doubles to 120 minutes, so 60 minutes later does not probe again.
          yield* TestClock.adjust("60 minutes");
          yield* relay.drain;
          assert.equal(publications.filter((p) => p.protocol === "wake").length, 2);

          yield* TestClock.adjust("60 minutes");
          yield* relay.drain;
          assert.equal(publications.filter((p) => p.protocol === "wake").length, 3);
          assert.equal(endedWakeSpans.length, 1);
        }).pipe(Effect.withTracer(tracer));
      }),
  );

  it.effect.each([
    { relayUrl: "https://relay.t3.codes", status: 401 },
    { relayUrl: "https://relay.t3.codes", status: 403 },
    { relayUrl: "https://relay.t3.codes", status: 410 },
    { relayUrl: "https://relay.t3.codes", status: 500 },
    { relayUrl: "https://relay.t3.codes.example.test", status: 404 },
    { relayUrl: "https://private.example.test", status: 404 },
  ])("never sends metadata to $relayUrl after wake status $status", ({ relayUrl, status }) =>
    Effect.gen(function* () {
      const { relay, publications } = yield* makeTestRelay({
        relayUrl,
        respond: () => new Response(null, { status }),
      });
      yield* relay.publishThread(THREAD_ID);
      assert.deepEqual(
        publications.map((p) => p.protocol),
        ["wake"],
      );
    }),
  );

  it.effect(
    "pauses relay wake retries on 404 while keeping readActivity fresh and probes again after cooldown",
    () =>
      Effect.gen(function* () {
        let supported = false;
        const { relay, currentShell, publications } = yield* makeTestRelay({
          respond: () =>
            supported
              ? Response.json({ ok: true, deliveries: [] })
              : new Response("Not Found", { status: 404 }),
        });

        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 1);

        // Should NOT retry every second/minute on permanent 404.
        yield* TestClock.adjust("10 minutes");
        yield* relay.drain;
        assert.equal(publications.length, 1);

        // Subsequent state changes still update readActivity locally without hitting the relay during cooldown.
        const completedAt = yield* DateTime.now;
        yield* Ref.set(
          currentShell,
          shell({ status: "completed", latestRunCompletedAt: completedAt }),
        );
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(publications.length, 1);
        const activity = yield* relay.readActivity();
        assert.equal(activity[0]?.phase, "completed");

        // Once the 1-hour cooldown elapses and the endpoint becomes available, publishing resumes.
        supported = true;
        yield* TestClock.adjust("60 minutes");
        yield* relay.drain;
        assert.equal(publications.length, 2);
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 2);
      }),
  );

  it.effect(
    "reprobes after unsupported wake cooldown even if wall clock rolls back or timer wakes early",
    () =>
      Effect.gen(function* () {
        const baseClock = yield* Clock.Clock;
        let wallOffsetMs = 0;
        let wakeEarlyByMs = 0;
        const wrappedClock: Clock.Clock = {
          currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe() + wallOffsetMs,
          currentTimeMillis: Effect.sync(() => baseClock.currentTimeMillisUnsafe() + wallOffsetMs),
          currentTimeNanosUnsafe: () =>
            baseClock.currentTimeNanosUnsafe() + BigInt(wallOffsetMs) * 1_000_000n,
          currentTimeNanos: Effect.sync(
            () => baseClock.currentTimeNanosUnsafe() + BigInt(wallOffsetMs) * 1_000_000n,
          ),
          monotonicTimeNanosUnsafe: () => baseClock.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: baseClock.monotonicTimeNanos,
          sleep: (duration) => {
            const ms = Duration.toMillis(duration);
            const adjusted =
              wakeEarlyByMs > 0 && ms >= 60 * 60_000
                ? Duration.millis(Math.max(1, ms - wakeEarlyByMs))
                : duration;
            return baseClock.sleep(adjusted);
          },
        };

        let status = 404;
        const { relay, publications } = yield* makeTestRelay({
          respond: () =>
            status === 200
              ? Response.json({ ok: true, deliveries: [] })
              : new Response("Not Found", { status }),
        }).pipe(Effect.provideService(Clock.Clock, wrappedClock));

        // 1. Wall clock jumps backward by 2 hours during cooldown; monotonic clock + timer still probe.
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 1);
        wallOffsetMs = -2 * 60 * 60_000;
        wakeEarlyByMs = 1;
        yield* TestClock.adjust("60 minutes");
        yield* relay.drain;
        assert.equal(publications.length, 2);

        // 2. Second 404 scheduled a backed-off cooldown timer that wakes 1ms early; probe must not be swallowed.
        wallOffsetMs = 0;
        status = 200;
        yield* TestClock.adjust(Duration.millis(2 * 60 * 60_000 - 1));
        yield* relay.drain;
        assert.equal(publications.length, 3);
      }),
  );

  it.effect("keeps settled live work until its awaited monitor finishes", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      const held = shell({
        status: "completed",
        settledOverride: "settled",
        pendingBackgroundTasks: [{ taskId: "watch", kind: "monitor", awaited: true }],
      });
      yield* Ref.set(currentShell, held);
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 1);
      assert.equal(publications[0]?.state?.phase, "running");

      yield* Ref.set(currentShell, { ...held, pendingBackgroundTasks: [] });
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 2);
      assert.equal(publications[1]?.state, null);
    }),
  );
  it.effect("publishes a held completion when its background item ends, not on tool output", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const pulls = yield* Queue.unbounded<void>();
      const { relay, shellReads, publications } = yield* makeTestRelay({
        readShell: (threadId) => store.getThreadShell(threadId).pipe(Effect.orDie),
        domainEvents: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
        ),
      });
      yield* relay.start();
      yield* Queue.take(pulls);
      const deliver = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
        yield* store.apply(event);
        yield* Queue.offer(events, event);
        yield* Queue.take(pulls);
        yield* relay.drain;
      });

      const now = yield* DateTime.now;
      const runId = RunId.make("run:held-item");
      const run = {
        id: runId,
        threadId: THREAD_ID,
        ordinal: 1,
        providerInstanceId: ProviderInstanceId.make("codex"),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
        providerThreadId: null,
        userMessageId: MessageId.make("message:held-item"),
        rootNodeId: null,
        activeAttemptId: null,
        status: "running" as const,
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      const item = (
        id: string,
        fields: Pick<OrchestrationV2TurnItem, "status"> &
          (
            | { readonly type: "dynamic_tool"; readonly toolName: string; readonly input: unknown }
            | {
                readonly type: "assistant_message";
                readonly messageId: MessageId;
                readonly text: string;
                readonly streaming: boolean;
              }
          ),
      ): OrchestrationV2TurnItem => ({
        id: TurnItemId.make(id),
        threadId: THREAD_ID,
        runId,
        nodeId: NodeId.make("node:held-item"),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        ...fields,
      });
      const itemEvent = (id: string, payload: OrchestrationV2TurnItem) =>
        ({
          id: EventId.make(id),
          type: "turn-item.updated",
          threadId: THREAD_ID,
          runId,
          occurredAt: now,
          payload,
        }) satisfies OrchestrationV2DomainEvent;
      const background = { type: "dynamic_tool" as const, toolName: "watch", input: {} };

      yield* deliver({
        id: EventId.make("event:held-item:thread"),
        type: "thread.created",
        threadId: THREAD_ID,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: THREAD_ID,
          projectId: PROJECT_ID,
          title: "Thread",
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* deliver({
        id: EventId.make("event:held-item:run"),
        type: "run.created",
        threadId: THREAD_ID,
        runId,
        occurredAt: now,
        payload: run,
      });
      yield* deliver(
        itemEvent("event:held-item:tool", item("item:tool", { ...background, status: "running" })),
      );
      yield* deliver({
        id: EventId.make("event:held-item:run-completed"),
        type: "run.updated",
        threadId: THREAD_ID,
        runId,
        occurredAt: now,
        payload: { ...run, status: "completed", completedAt: now },
      });
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running"],
      );

      const readsBeforeOutput = shellReads.length;
      yield* deliver(
        itemEvent(
          "event:held-item:reply",
          item("item:reply", {
            type: "assistant_message",
            messageId: MessageId.make("message:held-item:reply"),
            text: "Still watching",
            streaming: true,
            status: "running",
          }),
        ),
      );
      yield* deliver(
        itemEvent("event:held-item:tick", item("item:tool", { ...background, status: "running" })),
      );
      assert.equal(shellReads.length, readsBeforeOutput);

      yield* deliver(
        itemEvent("event:held-item:end", item("item:tool", { ...background, status: "completed" })),
      );
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running", "completed"],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layer),
          Layer.provide(SqlitePersistence.layerMemory),
        ),
      ),
    ),
  );

  it.effect("stops publishing after the relay rejects the link until it is relinked", () =>
    Effect.gen(function* () {
      let rejectLink = true;
      const { relay, secrets, publications } = yield* makeTestRelay({
        respond: () =>
          rejectLink
            ? Response.json(
                {
                  _tag: "RelayAuthInvalidError",
                  code: "auth_invalid",
                  reason: "not_authorized",
                  traceId: "trace",
                },
                { status: 401 },
              )
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("10 minutes");
      yield* relay.publishThread(THREAD_ID);
      yield* relay.drain;
      assert.equal(publications.length, 1);

      rejectLink = false;
      yield* secrets.set(
        RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
        new TextEncoder().encode("credential-2"),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);
    }),
  );

  it.effect.each(["completed", "failed"] as const)(
    "alerts once per %s run when the thread's model changes",
    (status) =>
      Effect.gen(function* () {
        const { relay, currentShell, publications } = yield* makeTestRelay();
        const publish = Effect.fnUntraced(function* (thread: OrchestrationV2ThreadShell) {
          yield* Ref.set(currentShell, thread);
          yield* relay.publishThread(THREAD_ID);
          yield* TestClock.adjust("5 seconds");
          yield* relay.drain;
        });
        yield* relay.publishThread(THREAD_ID);
        const finished = shell({ status, latestRunId: RunId.make("first") });
        yield* publish(finished);
        const switched = {
          ...finished,
          modelSelection: { ...finished.modelSelection, model: "new-model" },
        };
        yield* publish(switched);
        const results = () => publications.filter((p) => p.state?.phase === status);
        assert.equal(results().length, 1);

        // The next run can finish before the relay observes its running phase.
        yield* publish({ ...switched, latestRunId: RunId.make("second") });
        assert.equal(results().length, 2);
        assert.equal(results()[1]?.state?.modelTitle, "new-model");
      }),
  );

  it.effect("pauses all publishing for the relay's retry-after, then publishes once", () =>
    Effect.gen(function* () {
      let rateLimited = true;
      const { relay, publications } = yield* makeTestRelay({
        respond: () =>
          rateLimited
            ? Response.json(
                {
                  _tag: "RelayAgentActivityPublishRateLimitedError",
                  code: "agent_activity_publish_rate_limited",
                  retryAfterSeconds: 60,
                  traceId: "trace",
                },
                { status: 429 },
              )
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);

      // Neither the usual 1 s retry nor a fresh update reaches the relay during the pause.
      rateLimited = false;
      yield* TestClock.adjust("30 seconds");
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);

      yield* TestClock.adjust("30 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 2);
    }),
  );

  it.effect("keeps the rate-limit pause when its timer wakes early, then publishes once", () =>
    Effect.gen(function* () {
      const baseClock = yield* Clock.Clock;
      const sleepCalls: number[] = [];
      const wrappedClock: Clock.Clock = {
        currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe(),
        currentTimeMillis: baseClock.currentTimeMillis,
        currentTimeNanosUnsafe: () => baseClock.currentTimeNanosUnsafe(),
        currentTimeNanos: baseClock.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => baseClock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: baseClock.monotonicTimeNanos,
        // The 60 s pause sleep wakes 1 ms before the retry-after deadline, like Node timers can.
        // This applies to every long sleep, so the first pause timer scheduled by the initial
        // publishThread already wakes early and exercises the guard's continuation sleep.
        sleep: (duration) => {
          const ms = Duration.toMillis(duration);
          sleepCalls.push(ms);
          const adjusted = ms >= 60_000 ? Duration.millis(Math.max(1, ms - 1)) : duration;
          return baseClock.sleep(adjusted);
        },
      };

      let rateLimited = true;
      const { relay, publications } = yield* makeTestRelay({
        respond: () =>
          rateLimited
            ? Response.json(
                {
                  _tag: "RelayAgentActivityPublishRateLimitedError",
                  code: "agent_activity_publish_rate_limited",
                  retryAfterSeconds: 60,
                  traceId: "trace",
                },
                { status: 429 },
              )
            : Response.json({ ok: true, deliveries: [] }),
      }).pipe(Effect.provideService(Clock.Clock, wrappedClock));

      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);

      // The timer wakes 1 ms before the deadline: the pause must hold and publish nothing yet,
      // and the guard must already have slept again for the remaining millisecond.
      rateLimited = false;
      yield* TestClock.adjust(Duration.millis(60_000 - 1));
      yield* relay.drain;
      assert.equal(publications.length, 1);
      assert.include(sleepCalls, 60_000);
      assert.include(sleepCalls, 1);

      // The last millisecond passes: the guard publishes exactly once.
      yield* TestClock.adjust(Duration.millis(1));
      yield* relay.drain;
      assert.equal(publications.length, 2);
    }),
  );
});

it.effect("sends a deleted thread's failed removal after a restart", () =>
  Effect.gen(function* () {
    let relayReachable = true;
    const respond = () =>
      relayReachable
        ? Response.json({ ok: true, deliveries: [] })
        : new Response("unavailable", { status: 503 });
    const sharedConfigContext = yield* Layer.build(
      ServerConfig.layerTest(process.cwd(), {
        prefix: "t3code-agent-awareness-restart-test-",
      }).pipe(Layer.provide(NodeServices.layer)),
    );
    const sharedSecrets = yield* ServerSecretStore.ServerSecretStore.pipe(
      Effect.provide(
        ServerSecretStore.layer.pipe(
          Layer.provide(Layer.succeedContext(sharedConfigContext)),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
    yield* sharedSecrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
    yield* sharedSecrets.set(
      RELAY_URL_SECRET,
      new TextEncoder().encode("https://relay.example.test"),
    );
    yield* sharedSecrets.set(
      RELAY_ISSUER_SECRET,
      new TextEncoder().encode("https://relay.example.test"),
    );
    yield* sharedSecrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("credential-1"),
    );
    // The first server's scope closes like a process exit, dropping its timers.
    yield* Effect.scoped(
      Effect.gen(function* () {
        const before = yield* makeTestRelay({ respond, sharedSecrets });
        yield* before.relay.publishThread(THREAD_ID);
        relayReachable = false;
        yield* Ref.set(before.currentShell, null);
        yield* before.relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* before.relay.drain;
        assert.deepEqual(
          before.publications.map((publication) => publication.state?.phase ?? null),
          ["running", null],
        );
      }),
    );

    relayReachable = true;
    const after = yield* makeTestRelay({ respond, sharedSecrets });
    yield* Ref.set(after.currentShell, null);
    yield* after.relay.start();
    yield* TestClock.adjust("1 second");
    yield* after.relay.drain;
    yield* TestClock.adjust("5 seconds");
    yield* after.relay.drain;
    assert.deepEqual(
      after.publications.map((publication) => publication.state),
      [null],
    );

    const again = yield* makeTestRelay({ respond, sharedSecrets });
    yield* Ref.set(again.currentShell, null);
    yield* again.relay.start();
    yield* TestClock.adjust("6 seconds");
    yield* again.relay.drain;
    assert.equal(again.publications.length, 0);
  }),
);

it.effect("does not replay the former publisher's pending removal on a timer or restart", () =>
  Effect.gen(function* () {
    const { secrets, relay, currentShell, publications } = yield* makeTestRelay();
    yield* writeStandbyRelays(secrets, [official]);
    yield* relay.publishThread(THREAD_ID);
    yield* Ref.set(currentShell, null);
    yield* relay.publishThread(THREAD_ID);
    assert.isTrue(Option.isSome(yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET)));
    yield* writeStandbyRelays(secrets, []);
    const next = yield* makeTestRelay({
      sharedSecrets: secrets,
      readShell: () => Effect.succeed(null),
    });
    yield* next.relay.start();
    yield* TestClock.adjust("1 second");
    yield* next.relay.drain;
    yield* TestClock.adjust("6 seconds");
    yield* next.relay.drain;
    assert.deepEqual(next.publications, []);
    yield* relay.drain;
    yield* TestClock.adjust("5 seconds");
    yield* relay.drain;
    assert.equal(publications.length, 1);
  }),
);

it.effect.each([
  { removal: "rate limited", status: 429 },
  { removal: "failed", status: 503 },
  { removal: "unconfirmed", status: null },
] as const)("does not send an unlinked link's $removal removal to the next link", ({ status }) =>
  Effect.gen(function* () {
    let relayAccepts = true;
    const { relay, secrets, currentShell, publications } = yield* makeTestRelay({
      respond: () =>
        relayAccepts
          ? Response.json({ ok: true, deliveries: [] })
          : status === 429
            ? Response.json(
                {
                  _tag: "RelayAgentActivityPublishRateLimitedError",
                  code: "agent_activity_publish_rate_limited",
                  retryAfterSeconds: 60,
                  traceId: "trace",
                },
                { status },
              )
            : new Response("unavailable", { status: 503 }),
    });
    yield* relay.publishThread(THREAD_ID);
    relayAccepts = false;
    yield* Ref.set(currentShell, null);
    yield* relay.publishThread(THREAD_ID);
    if (status !== null) {
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
    }
    assert.deepEqual(
      publications.map((publication) => publication.state?.phase ?? null),
      status === null ? ["running"] : ["running", null],
    );

    yield* secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET);
    yield* relay.forgetLink;
    assert.isTrue(Option.isNone(yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET)));
    yield* secrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("credential-2"),
    );
    relayAccepts = true;
    yield* relay.start();
    // Past the catch-up, the rate limit, every retry delay and the confirmation that follows.
    for (const step of ["1 second", "60 seconds", "5 seconds"] as const) {
      yield* TestClock.adjust(step);
      yield* relay.drain;
    }
    assert.equal(publications.length, status === null ? 1 : 2);
    assert.isTrue(Option.isNone(yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET)));
  }),
);

it.effect.each([429, 503] as const)(
  "forgets the link without waiting for a publish the relay answers later with %i",
  (status) =>
    Effect.gen(function* () {
      let answer = (_response: Response) => {};
      let reached = () => {};
      const held = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const { relay, secrets, currentShell, publications } = yield* makeTestRelay({
        respond: (attempt) => {
          if (attempt !== 2) return Response.json({ ok: true, deliveries: [] });
          reached();
          return new Promise<Response>((resolve) => {
            answer = resolve;
          });
        },
      });
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, null);
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* Effect.promise(() => held);

      yield* secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET);
      yield* relay.forgetLink;
      yield* secrets.set(
        RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
        new TextEncoder().encode("credential-2"),
      );
      answer(
        status === 429
          ? Response.json(
              {
                _tag: "RelayAgentActivityPublishRateLimitedError",
                code: "agent_activity_publish_rate_limited",
                retryAfterSeconds: 60,
                traceId: "trace",
              },
              { status },
            )
          : new Response("unavailable", { status }),
      );
      yield* relay.drain;
      yield* relay.start();
      for (const step of ["1 second", "60 seconds", "5 seconds"] as const) {
        yield* TestClock.adjust(step);
        yield* relay.drain;
      }
      assert.equal(publications.length, 2);
      assert.isTrue(Option.isNone(yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET)));
    }),
);

it.effect("catches up after startup without polling after success", () =>
  Effect.gen(function* () {
    const { relay, secrets, secretReads, catchUp, publications } = yield* makeTestRelay({
      catchUpThreads: [shell()],
    });
    yield* relay.start();
    yield* TestClock.adjust("1 second");
    yield* relay.drain;
    assert.equal(catchUp.activitySnapshotReads, 1);
    assert.equal(publications.length, 1);
    assert.include(publications[0]?.state, {
      threadId: THREAD_ID,
      projectTitle: "Project",
      threadTitle: "Thread",
      phase: "running",
    });

    yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("false"));
    yield* relay.requestCatchUp();
    yield* TestClock.adjust("1 second");
    yield* relay.drain;
    assert.equal(catchUp.activitySnapshotReads, 1);

    yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
    yield* relay.requestCatchUp();
    yield* TestClock.adjust("1 second");
    yield* relay.drain;
    assert.equal(catchUp.activitySnapshotReads, 2);

    const readsBeforeIdle = secretReads.length;
    // Stay under the heartbeat interval: a running thread is re-published every few minutes.
    yield* TestClock.adjust("3 minutes");
    assert.equal(catchUp.activitySnapshotReads, 2);
    assert.equal(secretReads.length, readsBeforeIdle);

    yield* secrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("credential-2"),
    );
    yield* relay.requestCatchUp();
    yield* TestClock.adjust("1 second");
    yield* relay.drain;
    assert.equal(catchUp.activitySnapshotReads, 3);
    assert.equal(publications.length, 2);
    assert.equal(publications[1]?.state?.threadId, THREAD_ID);
  }),
);

const makeSharedSecrets = Effect.fnUntraced(function* () {
  const config = yield* Layer.build(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3code-phone-alert-hold-test-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
  );
  const secrets = yield* ServerSecretStore.ServerSecretStore.pipe(
    Effect.provide(
      ServerSecretStore.layer.pipe(
        Layer.provide(Layer.succeedContext(config)),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );
  for (const [name, value] of [
    [PUBLISH_AGENT_ACTIVITY_SECRET, "true"],
    [RELAY_URL_SECRET, "https://relay.example.test"],
    [RELAY_ISSUER_SECRET, "https://relay.example.test"],
    [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "credential-1"],
  ] as const) {
    yield* secrets.set(name, new TextEncoder().encode(value));
  }
  return secrets;
});

describe("phone alert hold", () => {
  const computer = (at: DateTime.Utc): ClientActivityLease => ({
    sessionId: AuthSessionId.make("session"),
    rpcClientId: RpcClientId.make(1),
    clientId: "client",
    clientKind: "web",
    visible: true,
    focused: false,
    recentlyInteracted: true,
    scopes: [],
    updatedAt: at,
    expiresAt: DateTime.add(at, { minutes: 2 }),
  });

  const finished = (
    runId: string,
    at: DateTime.Utc,
    overrides: Partial<OrchestrationV2ThreadShell> = {},
  ) =>
    shell({
      status: "completed",
      latestRunId: RunId.make(runId),
      latestRunCompletedAt: at,
      updatedAt: at,
      ...overrides,
    });

  const inBackground: Partial<OrchestrationV2ThreadShell> = {
    pendingBackgroundTasks: [{ taskId: "build", kind: "background_task" }],
  };

  /** A relay with someone at a computer, and a thread whose card shows Working. */
  const atDesk = Effect.fnUntraced(function* (
    options: {
      readonly lease?: Partial<ClientActivityLease>;
      readonly holdPhoneAlerts?: boolean;
      readonly sharedSecrets?: ServerSecretStore.ServerSecretStore["Service"];
    } = {},
  ) {
    yield* TestClock.adjust("1 hour");
    const leases = yield* Ref.make<ReadonlyArray<ClientActivityLease>>([
      { ...computer(yield* DateTime.now), ...options.lease },
    ]);
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const pulls = yield* Queue.unbounded<void>();
    const fixture = yield* makeTestRelay({
      ...(options.sharedSecrets ? { sharedSecrets: options.sharedSecrets } : {}),
      holdPhoneAlerts: options.holdPhoneAlerts ?? true,
      leases,
      domainEvents: Stream.fromEffectRepeat(
        Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
      ),
    });
    const { relay, currentShell, publications } = fixture;
    yield* relay.start();
    yield* Queue.take(pulls);
    yield* Ref.set(currentShell, shell({ latestRunId: RunId.make("run-1") }));
    yield* relay.publishThread(THREAD_ID);
    yield* TestClock.adjust("1 second");
    return {
      ...fixture,
      leases,
      send: (event: OrchestrationV2DomainEvent) =>
        Queue.offer(events, event).pipe(
          Effect.andThen(Queue.take(pulls)),
          Effect.andThen(relay.drain),
        ),
      show: (next: OrchestrationV2ThreadShell) =>
        Ref.set(currentShell, next).pipe(Effect.andThen(relay.publishThread(THREAD_ID))),
      pass: (duration: Parameters<typeof TestClock.adjust>[0]) =>
        TestClock.adjust(duration).pipe(Effect.andThen(relay.drain)),
      phases: () => publications.map((publication) => publication.state?.phase ?? null),
    };
  });

  const visit = (at: DateTime.Utc) =>
    ({
      id: EventId.make("event:visit"),
      type: "thread.visit-recorded",
      threadId: THREAD_ID,
      occurredAt: at,
      payload: { lastVisitedAt: at },
    }) satisfies OrchestrationV2DomainEvent;

  const userMessage = (creationSource: "mobile" | "web", at: DateTime.Utc) =>
    ({
      id: EventId.make(`event:${creationSource}-message`),
      type: "turn-item.updated",
      threadId: THREAD_ID,
      runId: RunId.make("run-1"),
      occurredAt: at,
      payload: {
        id: TurnItemId.make(`${creationSource}-message`),
        threadId: THREAD_ID,
        runId: RunId.make("run-1"),
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        type: "user_message",
        messageId: MessageId.make(`${creationSource}-message`),
        inputIntent: "turn_start",
        text: "Go",
        attachments: [],
        createdBy: "user",
        creationSource,
      },
    }) satisfies OrchestrationV2DomainEvent;

  it.effect("alerts two minutes after an unread result, stamped when it goes out", () =>
    Effect.gen(function* () {
      const { show, pass, phases, publications } = yield* atDesk();
      const completedAt = yield* DateTime.now;
      yield* show(finished("run-1", completedAt));
      yield* pass("119 seconds");
      assert.deepEqual(phases(), ["running"]);
      yield* pass("1 second");
      assert.deepEqual(phases(), ["running", "completed"]);
      assert.equal(
        publications[1]?.state?.updatedAt,
        DateTime.formatIso(DateTime.add(completedAt, { minutes: 2 })),
      );
      yield* pass("10 minutes");
      assert.deepEqual(phases(), ["running", "completed"]);
    }),
  );

  it.effect("drops the alert once the thread is read, and for every later update to it", () =>
    Effect.gen(function* () {
      const { show, pass, phases, send, currentShell } = yield* atDesk();
      const completedAt = yield* DateTime.now;
      yield* show(finished("run-1", completedAt));
      yield* pass("30 seconds");
      yield* Ref.set(currentShell, finished("run-1", completedAt, { lastVisitedAt: completedAt }));
      yield* send(visit(completedAt));
      assert.deepEqual(phases(), ["running", null]);

      // A rename after marking it unread is not a new result.
      yield* show(finished("run-1", completedAt, { title: "Renamed" }));
      yield* pass("10 minutes");
      assert.deepEqual(phases(), ["running", null]);
    }),
  );

  it.effect("drops the alert for a thread already read when the turn is confirmed", () =>
    Effect.gen(function* () {
      const { show, pass, phases } = yield* atDesk();
      const completedAt = yield* DateTime.now;
      // Clients hold back the visit for an update right after the turn.
      yield* pass("6 seconds");
      yield* show(
        finished("run-1", completedAt, {
          lastVisitedAt: completedAt,
          updatedAt: yield* DateTime.now,
        }),
      );
      yield* pass("5 seconds");
      assert.deepEqual(phases(), ["running", null]);
    }),
  );

  it.effect("ignores a glance from before background work delivered the result", () =>
    Effect.gen(function* () {
      const { show, pass, phases } = yield* atDesk();
      const runEndedAt = yield* DateTime.now;
      const glanced = { lastVisitedAt: DateTime.add(runEndedAt, { seconds: 1 }) };
      yield* show(finished("run-1", runEndedAt, { ...glanced, ...inBackground }));
      yield* pass("2 seconds");
      yield* show(finished("run-1", runEndedAt, { ...glanced, updatedAt: yield* DateTime.now }));
      yield* pass("119 seconds");
      assert.deepEqual(phases(), ["running"]);
      yield* pass("1 second");
      assert.deepEqual(phases(), ["running", "completed"]);
    }),
  );

  it.effect.each([
    { case: "the switch is off", options: { holdPhoneAlerts: false } },
    { case: "only a phone is in use", options: { lease: { clientKind: "mobile" } } },
    { case: "the computer has had no input", options: { lease: { recentlyInteracted: false } } },
  ] as const)("alerts at once when $case", ({ options }) =>
    Effect.gen(function* () {
      const { show, pass, phases } = yield* atDesk(options);
      const completedAt = yield* DateTime.now;
      yield* show(finished("run-1", completedAt, { lastVisitedAt: completedAt }));
      yield* pass("5 seconds");
      assert.deepEqual(phases(), ["running", "completed"]);
    }),
  );

  it.effect("alerts at once for failures and waits", () =>
    Effect.gen(function* () {
      const { show, phases } = yield* atDesk();
      const at = yield* DateTime.now;
      yield* show(
        shell({
          latestRunId: RunId.make("run-1"),
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("approval"),
            kind: "command",
            createdAt: at,
          },
        }),
      );
      yield* show(finished("run-1", at, { status: "failed" }));
      assert.deepEqual(phases(), ["running", "waiting_for_approval", "failed"]);
    }),
  );

  it.effect("treats a message from a phone as leaving the computer until it is used again", () =>
    Effect.gen(function* () {
      const { show, pass, phases, send, leases } = yield* atDesk();
      const messageAt = yield* DateTime.now;
      yield* send(userMessage("mobile", messageAt));
      // The report's two-minute window still covers input from before the message.
      yield* pass("75 seconds");
      yield* Ref.set(leases, [computer(yield* DateTime.now)]);
      yield* show(finished("run-1", yield* DateTime.now));
      yield* pass("5 seconds");
      assert.deepEqual(phases(), ["running", "completed"]);

      yield* pass("75 seconds");
      yield* Ref.set(leases, [computer(yield* DateTime.now)]);
      yield* show(finished("run-2", yield* DateTime.now));
      yield* pass("5 seconds");
      assert.deepEqual(phases(), ["running", "completed"]);
      yield* pass("115 seconds");
      assert.deepEqual(phases(), ["running", "completed", "completed"]);
    }),
  );

  it.effect("still alerts for a held result when the next turn says nothing", () =>
    Effect.gen(function* () {
      const { show, pass, phases, publications } = yield* atDesk();
      const completedAt = yield* DateTime.now;
      yield* show(finished("run-1", completedAt));
      yield* pass("30 seconds");
      yield* show(shell({ latestRunId: RunId.make("run-2"), title: "Checking" }));
      yield* pass("10 seconds");
      const quietAt = yield* DateTime.now;
      const quiet = finished("run-2", quietAt, { latestRunQuiet: true });
      yield* show(quiet);
      // The server settles the thread as soon as a quiet check ends.
      yield* show({ ...quiet, settledOverride: "settled" });
      yield* pass("79 seconds");
      assert.deepEqual(phases(), ["running", "running"]);
      yield* pass("1 second");
      assert.deepEqual(phases(), ["running", "running", "completed"]);
      assert.equal(
        publications[2]?.state?.updatedAt,
        DateTime.formatIso(DateTime.add(completedAt, { minutes: 2 })),
      );
      yield* pass("5 seconds");
      assert.deepEqual(phases(), ["running", "running", "completed", null]);
    }),
  );

  it.effect("does not wait again for back-to-back turns nobody reads", () =>
    Effect.gen(function* () {
      const { show, pass, phases } = yield* atDesk();
      yield* show(finished("run-1", yield* DateTime.now));
      yield* pass("90 seconds");
      yield* show(shell({ latestRunId: RunId.make("run-2"), title: "Next" }));
      yield* pass("10 seconds");
      yield* show(finished("run-2", yield* DateTime.now));
      yield* pass("19 seconds");
      assert.deepEqual(phases(), ["running", "running"]);
      yield* pass("1 second");
      assert.deepEqual(phases(), ["running", "running", "completed"]);
    }),
  );

  it.effect("still alerts when an unread thread settles during the hold", () =>
    Effect.gen(function* () {
      const { show, pass, phases } = yield* atDesk();
      const completedAt = yield* DateTime.now;
      yield* show(finished("run-1", completedAt));
      yield* pass("30 seconds");
      yield* show(finished("run-1", completedAt, { settledOverride: "settled" }));
      yield* pass("90 seconds");
      assert.deepEqual(phases(), ["running", "completed"]);
      yield* pass("5 seconds");
      assert.deepEqual(phases(), ["running", "completed", null]);
    }),
  );

  it.effect("alerts for a background result of a run that ended before a restart", () =>
    Effect.gen(function* () {
      const runEndedAt = yield* DateTime.now;
      yield* TestClock.adjust("1 minute");
      const { relay, currentShell, publications } = yield* makeTestRelay();
      // The user read the run's own answer, then its background work outlived the restart.
      const ended = finished("run-1", runEndedAt, {
        lastVisitedAt: DateTime.add(runEndedAt, { seconds: 10 }),
      });
      yield* Ref.set(currentShell, { ...ended, ...inBackground });
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("1 minute");
      yield* Ref.set(currentShell, { ...ended, updatedAt: yield* DateTime.now });
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase ?? null),
        ["running", "completed"],
      );
    }),
  );

  it.effect.each([
    { outcome: "sends an unread", read: false, backgroundMinutes: 0 },
    { outcome: "drops a read", read: true, backgroundMinutes: 0 },
    { outcome: "sends an unread background", read: false, backgroundMinutes: 10 },
  ])("$outcome held result after a restart", ({ read, backgroundMinutes }) =>
    Effect.gen(function* () {
      const sharedSecrets = yield* makeSharedSecrets();
      let resultAt = yield* DateTime.now;
      // A background result lands long after its run ended and was glanced at.
      const result = (lastVisitedAt: DateTime.Utc | null) => {
        const runEndedAt = DateTime.subtract(resultAt, { minutes: backgroundMinutes });
        return finished("run-1", runEndedAt, {
          updatedAt: resultAt,
          lastVisitedAt: lastVisitedAt ?? (backgroundMinutes > 0 ? runEndedAt : null),
        });
      };
      yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* atDesk({ sharedSecrets });
          resultAt = yield* DateTime.now;
          if (backgroundMinutes > 0) yield* before.show({ ...result(null), ...inBackground });
          yield* before.show(result(null));
          yield* before.pass("60 seconds");
          assert.deepEqual(before.phases(), ["running"]);
        }),
      );

      yield* TestClock.adjust("90 seconds");
      const after = yield* makeTestRelay({ sharedSecrets });
      yield* Ref.set(after.currentShell, result(read ? resultAt : null));
      yield* after.relay.start();
      for (const step of ["1 second", "5 seconds", "5 minutes"] as const) {
        yield* TestClock.adjust(step);
        yield* after.relay.drain;
      }
      assert.deepEqual(
        after.publications.map((publication) => publication.state?.updatedAt ?? null),
        [read ? null : DateTime.formatIso(DateTime.add(resultAt, { seconds: 156 }))],
      );
      const savedPending = yield* sharedSecrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET);
      if (Option.isNone(savedPending)) assert.fail("Expected saved pending removals secret");
      assert.deepStrictEqual(JSON.parse(new TextDecoder().decode(savedPending.value)).threads, []);
    }),
  );

  it.effect.each([
    {
      outcome: "sends an unread",
      read: false,
      backgroundMinutes: 0,
      holdPhoneAlertsAfterRestart: true,
    },
    {
      outcome: "sends an unread with hold disabled",
      read: false,
      backgroundMinutes: 0,
      holdPhoneAlertsAfterRestart: false,
    },
    {
      outcome: "drops a read",
      read: true,
      backgroundMinutes: 0,
      holdPhoneAlertsAfterRestart: true,
    },
    {
      outcome: "drops a read with hold disabled",
      read: true,
      backgroundMinutes: 0,
      holdPhoneAlertsAfterRestart: false,
    },
    {
      outcome: "sends an unread background",
      read: false,
      backgroundMinutes: 10,
      holdPhoneAlertsAfterRestart: true,
    },
  ])(
    "$outcome settled held result after a restart",
    ({ read, backgroundMinutes, holdPhoneAlertsAfterRestart }) =>
      Effect.gen(function* () {
        const sharedSecrets = yield* makeSharedSecrets();
        let resultAt = yield* DateTime.now;
        const result = (
          lastVisitedAt: DateTime.Utc | null,
          overrides: Partial<OrchestrationV2ThreadShell> = {},
        ) => {
          const runEndedAt = DateTime.subtract(resultAt, { minutes: backgroundMinutes });
          return finished("run-1", runEndedAt, {
            updatedAt: resultAt,
            lastVisitedAt: lastVisitedAt ?? (backgroundMinutes > 0 ? runEndedAt : null),
            ...overrides,
          });
        };
        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* atDesk({ sharedSecrets });
            resultAt = yield* DateTime.now;
            if (backgroundMinutes > 0) yield* before.show({ ...result(null), ...inBackground });
            yield* before.show(result(null));
            yield* before.pass("30 seconds");
            yield* before.show(result(null, { settledOverride: "settled" }));
            yield* before.pass("30 seconds");
            assert.deepEqual(before.phases(), ["running"]);
          }),
        );

        yield* TestClock.adjust("90 seconds");
        const after = yield* makeTestRelay({
          sharedSecrets,
          holdPhoneAlerts: holdPhoneAlertsAfterRestart,
        });
        yield* Ref.set(
          after.currentShell,
          result(read ? resultAt : null, { settledOverride: "settled" }),
        );
        yield* after.relay.start();
        for (const step of ["1 second", "5 seconds", "5 seconds", "5 minutes"] as const) {
          yield* TestClock.adjust(step);
          yield* after.relay.drain;
        }
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.updatedAt ?? null),
          read ? [null] : [DateTime.formatIso(DateTime.add(resultAt, { seconds: 156 })), null],
        );
        const savedPending = yield* sharedSecrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET);
        if (Option.isNone(savedPending)) assert.fail("Expected saved pending removals secret");
        const decoded = JSON.parse(new TextDecoder().decode(savedPending.value)) as {
          threads: string[];
          heldCompletions?: unknown[];
        };
        assert.deepStrictEqual(decoded.threads, []);
        assert.isUndefined(decoded.heldCompletions);
      }),
  );

  it.effect(
    "sends an unread completion settled during the initial 5s confirmation after a restart",
    () =>
      Effect.gen(function* () {
        const sharedSecrets = yield* makeSharedSecrets();
        let resultAt = yield* DateTime.now;
        const result = (overrides: Partial<OrchestrationV2ThreadShell> = {}) =>
          finished("run-1", resultAt, { updatedAt: resultAt, ...overrides });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* atDesk({ sharedSecrets });
            resultAt = yield* DateTime.now;
            yield* before.show(result());
            yield* before.pass("2 seconds");
            yield* before.show(result({ settledOverride: "settled" }));
            yield* before.pass("1 second");
            assert.deepEqual(before.phases(), ["running"]);
          }),
        );

        yield* TestClock.adjust("30 seconds");
        const after = yield* makeTestRelay({ sharedSecrets });
        yield* Ref.set(after.currentShell, result({ settledOverride: "settled" }));
        yield* after.relay.start();
        for (const step of ["1 second", "5 seconds", "5 seconds", "5 minutes"] as const) {
          yield* TestClock.adjust(step);
          yield* after.relay.drain;
        }
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          ["completed", null],
        );
        const savedPending = yield* sharedSecrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET);
        if (Option.isNone(savedPending)) assert.fail("Expected saved pending removals secret");
        const decoded = JSON.parse(new TextDecoder().decode(savedPending.value)) as {
          threads: string[];
          heldCompletions?: unknown[];
        };
        assert.deepStrictEqual(decoded.threads, []);
        assert.isUndefined(decoded.heldCompletions);
      }),
  );

  it.effect(
    "does not revive an unconfirmed completion when a continuation run finishes quietly",
    () =>
      Effect.gen(function* () {
        const sharedSecrets = yield* makeSharedSecrets();
        let resultAt = yield* DateTime.now;
        let quiet: OrchestrationV2ThreadShell = finished("run-2", resultAt);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* atDesk({ sharedSecrets });
            resultAt = yield* DateTime.now;
            yield* before.show(
              finished("run-1", resultAt, { title: "First result", updatedAt: resultAt }),
            );
            yield* before.pass("2 seconds");
            yield* before.show(shell({ latestRunId: RunId.make("run-2"), title: "Checking" }));
            yield* before.pass("8 seconds");
            quiet = finished("run-2", yield* DateTime.now, {
              title: "Checking",
              latestRunQuiet: true,
              settledOverride: "settled",
            });
            yield* before.show(quiet);
            for (const step of ["5 seconds", "5 minutes"] as const) {
              yield* before.pass(step);
            }
            assert.deepEqual(before.phases(), ["running", "running", null]);
          }),
        );

        yield* TestClock.adjust("30 seconds");
        const after = yield* makeTestRelay({ sharedSecrets });
        yield* Ref.set(after.currentShell, quiet);
        yield* after.relay.start();
        for (const step of ["1 second", "5 seconds", "5 seconds", "5 minutes"] as const) {
          yield* TestClock.adjust(step);
          yield* after.relay.drain;
        }
        assert.equal(
          after.publications.filter((publication) => publication.state?.phase === "completed")
            .length,
          0,
        );
        const savedPending = yield* sharedSecrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET);
        if (Option.isNone(savedPending)) assert.fail("Expected saved pending removals secret");
        const decoded = JSON.parse(new TextDecoder().decode(savedPending.value)) as {
          threads: string[];
          heldCompletions?: unknown[];
        };
        assert.deepStrictEqual(decoded.threads, []);
        assert.isUndefined(decoded.heldCompletions);
      }),
  );

  it.effect.each([
    {
      name: "confirmed before restart, run-2 running observed",
      waitBeforeRestart: "30 seconds" as const,
      sawRunning: true,
      expectedPhases: ["running", "completed", null] as ReadonlyArray<
        RelayAgentActivityState["phase"] | null
      >,
    },
    {
      name: "confirmed before restart, run-2 coalesced to quiet settled",
      waitBeforeRestart: "30 seconds" as const,
      sawRunning: false,
      expectedPhases: ["completed", null] as ReadonlyArray<RelayAgentActivityState["phase"] | null>,
    },
    {
      name: "unconfirmed before restart, run-2 running observed",
      waitBeforeRestart: "2 seconds" as const,
      sawRunning: true,
      expectedPhases: ["running", null] as ReadonlyArray<RelayAgentActivityState["phase"] | null>,
    },
    {
      name: "unconfirmed before restart, run-2 coalesced to quiet settled",
      waitBeforeRestart: "2 seconds" as const,
      sawRunning: false,
      expectedPhases: [null] as ReadonlyArray<RelayAgentActivityState["phase"] | null>,
    },
  ])(
    "preserves only confirmed completions across restart confirmation ($name)",
    ({ waitBeforeRestart, sawRunning, expectedPhases }) =>
      Effect.gen(function* () {
        const sharedSecrets = yield* makeSharedSecrets();
        let resultAt = yield* DateTime.now;
        const firstResult = () =>
          finished("run-1", resultAt, { title: "First result", updatedAt: resultAt });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* atDesk({ sharedSecrets });
            resultAt = yield* DateTime.now;
            yield* before.show(firstResult());
            yield* before.pass(waitBeforeRestart);
            assert.deepEqual(before.phases(), ["running"]);
          }),
        );

        yield* TestClock.adjust("30 seconds");
        const after = yield* makeTestRelay({ sharedSecrets });
        yield* Ref.set(after.currentShell, firstResult());
        yield* after.relay.start();
        yield* TestClock.adjust("1 second");
        yield* after.relay.drain;

        yield* TestClock.adjust("1 second");
        if (sawRunning) {
          yield* Ref.set(
            after.currentShell,
            shell({ latestRunId: RunId.make("run-2"), title: "Checking" }),
          );
          yield* after.relay.publishThread(THREAD_ID);
          yield* TestClock.adjust("1 second");
        }
        yield* Ref.set(
          after.currentShell,
          finished("run-2", yield* DateTime.now, {
            title: "Checking",
            latestRunQuiet: true,
            settledOverride: "settled",
          }),
        );
        yield* after.relay.publishThread(THREAD_ID);
        for (const step of ["5 seconds", "5 seconds", "5 minutes"] as const) {
          yield* TestClock.adjust(step);
          yield* after.relay.drain;
        }
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          expectedPhases,
        );
        const savedPending = yield* sharedSecrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET);
        if (Option.isNone(savedPending)) assert.fail("Expected saved pending removals secret");
        const decoded = JSON.parse(new TextDecoder().decode(savedPending.value)) as {
          threads: string[];
          heldCompletions?: unknown[];
        };
        assert.deepStrictEqual(decoded.threads, []);
        assert.isUndefined(decoded.heldCompletions);
      }),
  );

  it.effect.each([
    { name: "with visit during run-2", visitedDuringRun2: true },
    { name: "without visit during run-2", visitedDuringRun2: false },
  ])(
    "rebuilds held completion when a non-quiet follow-up settles immediately ($name)",
    ({ visitedDuringRun2 }) =>
      Effect.gen(function* () {
        const { show, pass, phases, publications, send, currentShell } = yield* atDesk();
        const run1At = yield* DateTime.now;
        yield* show(finished("run-1", run1At));
        yield* pass("30 seconds");
        yield* show(shell({ latestRunId: RunId.make("run-2"), title: "Next" }));
        yield* pass("5 seconds");
        const visitedAt = visitedDuringRun2 ? yield* DateTime.now : null;
        if (visitedAt !== null) {
          yield* Ref.set(
            currentShell,
            shell({ latestRunId: RunId.make("run-2"), title: "Next", lastVisitedAt: visitedAt }),
          );
          yield* send(visit(visitedAt));
        }
        yield* pass("3 seconds");
        const run2At = yield* DateTime.now;
        yield* show(
          finished("run-2", run2At, {
            title: "Next",
            lastVisitedAt: visitedAt,
            settledOverride: "settled",
          }),
        );
        if (visitedDuringRun2) {
          yield* pass("119 seconds");
          assert.deepEqual(phases(), ["running", "running"]);
          yield* pass("1 second");
          assert.deepEqual(phases(), ["running", "running", "completed"]);
          assert.equal(
            publications[2]?.state?.updatedAt,
            DateTime.formatIso(DateTime.add(run2At, { minutes: 2 })),
          );
        } else {
          yield* pass("81 seconds");
          assert.deepEqual(phases(), ["running", "running"]);
          yield* pass("1 second");
          assert.deepEqual(phases(), ["running", "running", "completed"]);
          assert.equal(
            publications[2]?.state?.updatedAt,
            DateTime.formatIso(DateTime.add(run1At, { minutes: 2 })),
          );
        }
        yield* pass("5 seconds");
        assert.deepEqual(phases(), ["running", "running", "completed", null]);
      }),
  );

  it.effect(
    "resets the 5s confirmation deadline when a normal completed run replaces another without running",
    () =>
      Effect.gen(function* () {
        const { show, pass, phases } = yield* atDesk();
        yield* show(finished("run-1", yield* DateTime.now));
        yield* pass("4 seconds");
        yield* show(finished("run-2", yield* DateTime.now, { title: "Second" }));
        // run-2 has only been completed for 1 second, so it must not confirm yet.
        yield* pass("1 second");
        yield* show(shell({ latestRunId: RunId.make("run-3"), title: "Third" }));
        yield* pass("5 seconds");
        yield* show(
          finished("run-3", yield* DateTime.now, {
            title: "Third",
            latestRunQuiet: true,
            settledOverride: "settled",
          }),
        );
        for (const step of ["5 seconds", "5 minutes"] as const) {
          yield* pass(step);
        }
        assert.deepEqual(phases(), ["running", "running", null]);
      }),
  );

  it.effect.each([
    { name: "without visit during run-2", visitedDuringRun2: false },
    { name: "with visit during run-2", visitedDuringRun2: true },
  ])(
    "preserves held recovery context across restart while run-2 is running and then settles non-quiet ($name)",
    ({ visitedDuringRun2 }) =>
      Effect.gen(function* () {
        const sharedSecrets = yield* makeSharedSecrets();
        let run1At = yield* DateTime.now;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* atDesk({ sharedSecrets });
            run1At = yield* DateTime.now;
            yield* before.show(finished("run-1", run1At));
            yield* before.pass("30 seconds");
            assert.deepEqual(before.phases(), ["running"]);
          }),
        );

        const leases = yield* Ref.make<ReadonlyArray<ClientActivityLease>>([
          computer(yield* DateTime.now),
        ]);
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const pulls = yield* Queue.unbounded<void>();
        const after = yield* makeTestRelay({
          sharedSecrets,
          holdPhoneAlerts: true,
          leases,
          domainEvents: Stream.fromEffectRepeat(
            Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
          ),
        });
        yield* Ref.set(
          after.currentShell,
          shell({ latestRunId: RunId.make("run-2"), title: "Next" }),
        );
        yield* after.relay.start();
        yield* Queue.take(pulls);
        yield* TestClock.adjust("1 second");
        yield* after.relay.drain;

        let visitedAt: DateTime.Utc | null = null;
        if (visitedDuringRun2) {
          yield* TestClock.adjust("4 seconds");
          visitedAt = yield* DateTime.now;
          yield* Ref.set(
            after.currentShell,
            shell({ latestRunId: RunId.make("run-2"), title: "Next", lastVisitedAt: visitedAt }),
          );
          yield* Queue.offer(events, visit(visitedAt));
          yield* Queue.take(pulls);
          yield* after.relay.drain;
          yield* TestClock.adjust("3 seconds");
        } else {
          yield* TestClock.adjust("7 seconds");
        }
        const run2At = yield* DateTime.now;
        yield* Ref.set(
          after.currentShell,
          finished("run-2", run2At, {
            title: "Next",
            lastVisitedAt: visitedAt,
            settledOverride: "settled",
          }),
        );
        yield* after.relay.publishThread(THREAD_ID);
        if (visitedDuringRun2) {
          yield* TestClock.adjust("119 seconds");
          yield* after.relay.drain;
          assert.deepEqual(
            after.publications.map((publication) => publication.state?.phase ?? null),
            ["running"],
          );
          yield* TestClock.adjust("1 second");
          yield* after.relay.drain;
          assert.deepEqual(
            after.publications.map((publication) => publication.state?.phase ?? null),
            ["running", "completed"],
          );
          assert.equal(after.publications[1]?.state?.threadTitle, "Next");
          assert.equal(
            after.publications[1]?.state?.updatedAt,
            DateTime.formatIso(DateTime.add(run2At, { minutes: 2 })),
          );
        } else {
          yield* TestClock.adjust("81 seconds");
          yield* after.relay.drain;
          assert.deepEqual(
            after.publications.map((publication) => publication.state?.phase ?? null),
            ["running"],
          );
          yield* TestClock.adjust("1 second");
          yield* after.relay.drain;
          assert.deepEqual(
            after.publications.map((publication) => publication.state?.phase ?? null),
            ["running", "completed"],
          );
          assert.equal(after.publications[1]?.state?.threadTitle, "Next");
          assert.equal(
            after.publications[1]?.state?.updatedAt,
            DateTime.formatIso(DateTime.add(run1At, { minutes: 2 })),
          );
        }
        yield* TestClock.adjust("5 seconds");
        yield* after.relay.drain;
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          ["running", "completed", null],
        );
        const savedPending = yield* sharedSecrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET);
        if (Option.isNone(savedPending)) assert.fail("Expected saved pending removals secret");
        const decoded = JSON.parse(new TextDecoder().decode(savedPending.value)) as {
          threads: string[];
          heldCompletions?: unknown[];
        };
        assert.deepStrictEqual(decoded.threads, []);
        assert.isUndefined(decoded.heldCompletions);
      }),
  );

  it.effect.each([
    { name: "unread", read: false },
    { name: "read", read: true },
  ])("recovers a non-quiet settled successor seen first after restart ($name)", ({ read }) =>
    Effect.gen(function* () {
      const sharedSecrets = yield* makeSharedSecrets();
      let run1At = yield* DateTime.now;

      yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* atDesk({ sharedSecrets });
          run1At = yield* DateTime.now;
          yield* before.show(finished("run-1", run1At));
          yield* before.pass("30 seconds");
          assert.deepEqual(before.phases(), ["running"]);
        }),
      );

      yield* TestClock.adjust("8 seconds");
      const run2At = yield* DateTime.now;
      yield* TestClock.adjust("22 seconds");
      const after = yield* makeTestRelay({ sharedSecrets });
      yield* Ref.set(
        after.currentShell,
        finished("run-2", run2At, {
          title: "Next",
          updatedAt: run2At,
          lastVisitedAt: read ? run2At : null,
          settledOverride: "settled",
        }),
      );
      yield* after.relay.start();
      for (const step of ["1 second", "5 seconds", "5 seconds", "5 minutes"] as const) {
        yield* TestClock.adjust(step);
        yield* after.relay.drain;
      }
      assert.deepEqual(
        after.publications.map((publication) => publication.state?.phase ?? null),
        read ? [null] : ["completed", null],
      );
      if (!read) {
        assert.equal(after.publications[0]?.state?.threadTitle, "Next");
      }
      const savedPending = yield* sharedSecrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET);
      if (Option.isNone(savedPending)) assert.fail("Expected saved pending removals secret");
      const decoded = JSON.parse(new TextDecoder().decode(savedPending.value)) as {
        threads: string[];
        heldCompletions?: unknown[];
      };
      assert.deepStrictEqual(decoded.threads, []);
      assert.isUndefined(decoded.heldCompletions);
    }),
  );

  it.effect.each([
    { name: "quiet settled clear deadline", source: "quiet" as const },
    { name: "hidden completion published clear deadline", source: "hidden" as const },
  ])("does not reuse a stale $name for a new normal completion", ({ source }) =>
    Effect.gen(function* () {
      const { show, pass, phases } = yield* atDesk();
      const t0 = yield* DateTime.now;
      if (source === "quiet") {
        yield* show(finished("run-1", t0, { latestRunQuiet: true, settledOverride: "settled" }));
      } else {
        yield* show(finished("run-1", t0, { title: "First" }));
        yield* pass("5 seconds");
        yield* show(finished("run-1", t0, { title: "First", settledOverride: "settled" }));
        yield* pass("115 seconds");
        assert.deepEqual(phases(), ["running", "completed"]);
      }
      // Enter the 5s clear-card deadline without an active heldCompletion, then observe run-2 4s later.
      yield* pass("4 seconds");
      yield* show(finished("run-2", yield* DateTime.now, { title: "Second" }));
      // run-2 has only been completed for 1 second, so it must not confirm yet.
      yield* pass("1 second");
      yield* show(shell({ latestRunId: RunId.make("run-3"), title: "Third" }));
      yield* pass("5 seconds");
      yield* show(
        finished("run-3", yield* DateTime.now, {
          title: "Third",
          latestRunQuiet: true,
          settledOverride: "settled",
        }),
      );
      for (const step of ["5 seconds", "5 minutes"] as const) {
        yield* pass(step);
      }
      assert.deepEqual(
        phases(),
        source === "quiet"
          ? ["running", "running", null]
          : ["running", "completed", "running", null],
      );
    }),
  );

  it.effect.each([
    {
      name: "visited 2s after completion and settled 4s after completion",
      visitOffsetMs: 2_000,
      settleOffsetMs: 4_000,
      startDelayMs: 22_000,
      expectedPhases: [null] as ReadonlyArray<RelayAgentActivityState["phase"] | null>,
    },
    {
      name: "settled 305s after completion without visit",
      visitOffsetMs: null,
      settleOffsetMs: 305_000,
      startDelayMs: 312_000,
      expectedPhases: [null] as ReadonlyArray<RelayAgentActivityState["phase"] | null>,
    },
    {
      name: "confirmed at exactly 300,000ms after latestRunCompletedAt despite newer updatedAt",
      visitOffsetMs: null,
      settleOffsetMs: 290_000,
      startDelayMs: 294_000,
      expectedPhases: [null] as ReadonlyArray<RelayAgentActivityState["phase"] | null>,
    },
    {
      name: "confirmed at 299,999ms after latestRunCompletedAt despite newer updatedAt",
      visitOffsetMs: null,
      settleOffsetMs: 290_000,
      startDelayMs: 293_999,
      expectedPhases: ["completed", null] as ReadonlyArray<RelayAgentActivityState["phase"] | null>,
    },
  ])(
    "uses latestRunCompletedAt for nonQuietSettledSuccessor after restart ($name)",
    ({ visitOffsetMs, settleOffsetMs, startDelayMs, expectedPhases }) =>
      Effect.gen(function* () {
        const sharedSecrets = yield* makeSharedSecrets();
        let run1At = yield* DateTime.now;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* atDesk({ sharedSecrets });
            run1At = yield* DateTime.now;
            yield* before.show(finished("run-1", run1At));
            yield* before.pass("30 seconds");
            assert.deepEqual(before.phases(), ["running"]);
          }),
        );

        yield* TestClock.adjust("8 seconds");
        const run2At = yield* DateTime.now;
        yield* TestClock.adjust(Duration.millis(startDelayMs));
        const after = yield* makeTestRelay({ sharedSecrets });
        yield* Ref.set(
          after.currentShell,
          finished("run-2", run2At, {
            title: "Next",
            updatedAt: DateTime.add(run2At, { milliseconds: settleOffsetMs }),
            lastVisitedAt:
              visitOffsetMs === null ? null : DateTime.add(run2At, { milliseconds: visitOffsetMs }),
            settledOverride: "settled",
          }),
        );
        yield* after.relay.start();
        for (const step of ["1 second", "5 seconds", "5 seconds", "5 minutes"] as const) {
          yield* TestClock.adjust(step);
          yield* after.relay.drain;
        }
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          expectedPhases,
        );
      }),
  );

  it.effect.each([
    {
      name: "unread run-2 alerts at run-1's T+120s deadline",
      visitedAtOffsetSeconds: null,
      expectedAlertOffsetSeconds: 120,
    },
    {
      name: "visited before restart resets hold to run-2's T+150.5s deadline",
      visitedAtOffsetSeconds: 25,
      expectedAlertOffsetSeconds: 150.5,
    },
  ])(
    "preserves or resets hold deadline when restart first observes unsettled ordinary run-2 ($name)",
    ({ visitedAtOffsetSeconds, expectedAlertOffsetSeconds }) =>
      Effect.gen(function* () {
        const sharedSecrets = yield* makeSharedSecrets();
        let run1At = yield* DateTime.now;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* atDesk({ sharedSecrets });
            run1At = yield* DateTime.now;
            yield* before.show(finished("run-1", run1At));
            yield* before.pass("30 seconds");
            assert.deepEqual(before.phases(), ["running"]);
          }),
        );

        const restartAt = yield* DateTime.now;
        const leases = yield* Ref.make<ReadonlyArray<ClientActivityLease>>([computer(restartAt)]);
        const after = yield* makeTestRelay({
          sharedSecrets,
          holdPhoneAlerts: true,
          leases,
        });
        yield* TestClock.adjust("500 millis");
        const run2At = yield* DateTime.now;
        yield* Ref.set(
          after.currentShell,
          finished("run-2", run2At, {
            title: "Second",
            updatedAt: run2At,
            lastVisitedAt:
              visitedAtOffsetSeconds === null
                ? null
                : DateTime.add(run1At, { seconds: visitedAtOffsetSeconds }),
          }),
        );
        yield* after.relay.start();
        yield* TestClock.adjust("1 second");
        yield* after.relay.drain;
        yield* TestClock.adjust("5 seconds");
        yield* after.relay.drain;
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          [],
        );

        const expectedAlertAt = DateTime.add(run1At, {
          milliseconds: expectedAlertOffsetSeconds * 1_000,
        });
        const remainingMs =
          DateTime.toEpochMillis(expectedAlertAt) - (yield* DateTime.now).epochMilliseconds;
        yield* TestClock.adjust(Duration.millis(remainingMs - 1_000));
        yield* after.relay.drain;
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          [],
        );
        yield* TestClock.adjust("1 second");
        yield* after.relay.drain;
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          ["completed"],
        );
        assert.equal(after.publications[0]?.state?.threadTitle, "Second");
        assert.equal(after.publications[0]?.state?.updatedAt, DateTime.formatIso(expectedAlertAt));
        const savedPending = yield* sharedSecrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET);
        if (Option.isNone(savedPending)) assert.fail("Expected saved pending removals secret");
        const decoded = JSON.parse(new TextDecoder().decode(savedPending.value)) as {
          threads: string[];
          heldCompletions?: unknown[];
        };
        assert.deepStrictEqual(decoded.threads, []);
        assert.isUndefined(decoded.heldCompletions);
      }),
  );

  it.effect.each([
    {
      name: "direct run-3 completion inside unconfirmed run-2 window",
      viaRunning: false,
      visitAtRun2OffsetMs: null,
      expectedAlertOffsetSeconds: 120,
    },
    {
      name: "run-3 running then completed inside unconfirmed run-2 window",
      viaRunning: true,
      visitAtRun2OffsetMs: null,
      expectedAlertOffsetSeconds: 120,
    },
    {
      name: "visit during unconfirmed run-2 window resets hold to run-3 + 120s",
      viaRunning: false,
      visitAtRun2OffsetMs: 1_500,
      expectedAlertOffsetSeconds: 182,
    },
  ])(
    "tracks unread hold deadline across unconfirmed intermediate run-2 ($name)",
    ({ viaRunning, visitAtRun2OffsetMs, expectedAlertOffsetSeconds }) =>
      Effect.gen(function* () {
        const desk = yield* atDesk();
        const run1At = yield* DateTime.now;
        yield* desk.show(finished("run-1", run1At));
        yield* desk.pass("60 seconds");

        // run-2 completes at T+60s and stays unconfirmed inside its 5s window.
        const run2At = yield* DateTime.now;
        yield* desk.show(finished("run-2", run2At, { title: "Second" }));
        yield* desk.pass("1 second");
        if (viaRunning) {
          yield* desk.show(shell({ latestRunId: RunId.make("run-3"), title: "Third" }));
        }
        yield* desk.pass("1 second");

        const run3At = yield* DateTime.now;
        const lastVisitedAt =
          visitAtRun2OffsetMs === null
            ? null
            : DateTime.add(run2At, { milliseconds: visitAtRun2OffsetMs });
        yield* desk.show(
          finished("run-3", run3At, {
            title: "Third",
            updatedAt: run3At,
            lastVisitedAt,
          }),
        );
        yield* desk.pass("5 seconds");

        const expectedAlertAt = DateTime.add(run1At, { seconds: expectedAlertOffsetSeconds });
        const remainingMs =
          DateTime.toEpochMillis(expectedAlertAt) - (yield* DateTime.now).epochMilliseconds;
        yield* desk.pass(Duration.millis(remainingMs - 1_000));
        assert.deepEqual(
          desk.publications.filter((publication) => publication.state?.phase === "completed"),
          [],
        );
        yield* desk.pass("1 second");
        const completed = desk.publications.filter(
          (publication) => publication.state?.phase === "completed",
        );
        assert.lengthOf(completed, 1);
        assert.equal(completed[0]?.state?.threadTitle, "Third");
        assert.equal(completed[0]?.state?.updatedAt, DateTime.formatIso(expectedAlertAt));
      }),
  );

  it.effect(
    "preserves inherited hold deadline when run-3 completes during settled run-2 confirm window after restart",
    () =>
      Effect.gen(function* () {
        const sharedSecrets = yield* makeSharedSecrets();
        let run1At = yield* DateTime.now;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* atDesk({ sharedSecrets });
            run1At = yield* DateTime.now;
            yield* before.show(finished("run-1", run1At));
            yield* before.pass("30 seconds");
            assert.deepEqual(before.phases(), ["running"]);
          }),
        );

        const run2At = yield* DateTime.now;
        const leases = yield* Ref.make<ReadonlyArray<ClientActivityLease>>([computer(run2At)]);
        const after = yield* makeTestRelay({
          sharedSecrets,
          holdPhoneAlerts: true,
          leases,
        });
        yield* Ref.set(
          after.currentShell,
          finished("run-2", run2At, {
            title: "Second",
            updatedAt: run2At,
            settledOverride: "settled",
          }),
        );
        yield* after.relay.start();
        yield* TestClock.adjust("1 second");
        yield* after.relay.drain;

        // run-3 completes at T+33s, inside run-2's 5s confirmation window (T+31s..T+36s).
        yield* TestClock.adjust("2 seconds");
        const run3At = yield* DateTime.now;
        yield* Ref.set(
          after.currentShell,
          finished("run-3", run3At, {
            title: "Third",
            updatedAt: run3At,
          }),
        );
        yield* after.relay.publishThread(THREAD_ID);

        // Must alert at T+120s (inherited from run-1), not T+153s (from run-3).
        const expectedAlertAt = DateTime.add(run1At, { minutes: 2 });
        const remainingMs =
          DateTime.toEpochMillis(expectedAlertAt) - (yield* DateTime.now).epochMilliseconds;
        yield* TestClock.adjust(Duration.millis(remainingMs - 1_000));
        yield* after.relay.drain;
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          [],
        );
        yield* TestClock.adjust("1 second");
        yield* after.relay.drain;
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          ["completed"],
        );
        assert.equal(after.publications[0]?.state?.threadTitle, "Third");
        assert.equal(after.publications[0]?.state?.updatedAt, DateTime.formatIso(expectedAlertAt));
      }),
  );

  it.effect(
    "recovers non-quiet settled run-3 at inherited deadline when restart persisted only dueMs for run-2",
    () =>
      Effect.gen(function* () {
        const sharedSecrets = yield* makeSharedSecrets();
        let run1At = yield* DateTime.now;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* atDesk({ sharedSecrets });
            run1At = yield* DateTime.now;
            yield* before.show(finished("run-1", run1At));
            yield* before.pass("60 seconds");
            const run2At = yield* DateTime.now;
            yield* before.show(finished("run-2", run2At, { title: "Second" }));
            // Still inside run-2's 5s confirmation window: persisted entry carries dueMs without state.
            yield* before.pass("1 second");
            assert.deepEqual(before.phases(), ["running"]);
          }),
        );

        const savedBeforeRestart = yield* sharedSecrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET);
        if (Option.isNone(savedBeforeRestart)) assert.fail("Expected saved pending removals");
        const beforeDecoded = JSON.parse(new TextDecoder().decode(savedBeforeRestart.value)) as {
          heldCompletions?: Array<{
            runId: string | null;
            state?: unknown;
            dueMs?: number;
            unreadSinceMs?: number;
          }>;
        };
        assert.lengthOf(beforeDecoded.heldCompletions ?? [], 1);
        const persistedRun2 = beforeDecoded.heldCompletions![0]!;
        assert.equal(persistedRun2.runId, "run-2");
        assert.isUndefined(persistedRun2.state);
        assert.equal(
          persistedRun2.dueMs,
          DateTime.toEpochMillis(DateTime.add(run1At, { minutes: 2 })),
        );
        assert.equal(persistedRun2.unreadSinceMs, DateTime.toEpochMillis(run1At));

        const restartAt = yield* DateTime.now;
        const leases = yield* Ref.make<ReadonlyArray<ClientActivityLease>>([computer(restartAt)]);
        const after = yield* makeTestRelay({
          sharedSecrets,
          holdPhoneAlerts: true,
          leases,
        });
        const run3At = DateTime.add(restartAt, { seconds: 1 });
        yield* Ref.set(
          after.currentShell,
          finished("run-3", run3At, {
            title: "Third",
            updatedAt: run3At,
            settledOverride: "settled",
          }),
        );
        yield* after.relay.start();
        yield* TestClock.adjust("1 second");
        yield* after.relay.drain;
        yield* TestClock.adjust("5 seconds");
        yield* after.relay.drain;
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          [],
        );

        const expectedAlertAt = DateTime.add(run1At, { minutes: 2 });
        const remainingMs =
          DateTime.toEpochMillis(expectedAlertAt) - (yield* DateTime.now).epochMilliseconds;
        yield* TestClock.adjust(Duration.millis(remainingMs - 1_000));
        yield* after.relay.drain;
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          [],
        );

        yield* TestClock.adjust("1 second");
        yield* after.relay.drain;
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          ["completed"],
        );
        assert.equal(after.publications[0]?.state?.threadTitle, "Third");
        assert.equal(after.publications[0]?.state?.updatedAt, DateTime.formatIso(expectedAlertAt));

        yield* TestClock.adjust("5 seconds");
        yield* after.relay.drain;
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          ["completed", null],
        );
      }),
  );

  it.effect(
    "never resurrects an unconfirmed run-2 for a quiet run-3 while keeping run-1 deadline",
    () =>
      Effect.gen(function* () {
        const sharedSecrets = yield* makeSharedSecrets();
        let run1At = yield* DateTime.now;
        let run3Quiet: OrchestrationV2ThreadShell = finished("run-3", run1At);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* atDesk({ sharedSecrets });
            run1At = yield* DateTime.now;
            yield* before.show(finished("run-1", run1At));
            yield* before.pass("60 seconds");
            const run2At = yield* DateTime.now;
            yield* before.show(finished("run-2", run2At, { title: "Unconfirmed" }));
            yield* before.pass("1 second");
            yield* before.show(shell({ latestRunId: RunId.make("run-3"), title: "Checking" }));
            yield* before.pass("1 second");
            run3Quiet = finished("run-3", yield* DateTime.now, {
              title: "Checking",
              latestRunQuiet: true,
              settledOverride: "settled",
            });
            yield* before.show(run3Quiet);
            yield* before.pass("5 minutes");
            assert.equal(
              before.publications.filter((publication) => publication.state?.phase === "completed")
                .length,
              0,
            );
          }),
        );

        const after = yield* makeTestRelay({ sharedSecrets });
        yield* Ref.set(after.currentShell, run3Quiet);
        yield* after.relay.start();
        for (const step of ["1 second", "5 seconds", "5 seconds", "5 minutes"] as const) {
          yield* TestClock.adjust(step);
          yield* after.relay.drain;
        }
        assert.equal(
          after.publications.filter((publication) => publication.state?.phase === "completed")
            .length,
          0,
        );
      }),
  );

  it.effect.each([
    {
      name: "visited 2s after completion and renamed 4s after completion",
      visitOffsetMs: 2_000,
      renameOffsetMs: 4_000,
      startDelayMs: 22_000,
    },
    {
      name: "renamed 305s after completion without visit",
      visitOffsetMs: null,
      renameOffsetMs: 305_000,
      startDelayMs: 312_000,
    },
  ])(
    "uses latestRunCompletedAt for ordinary unsettled run-2 after restart ($name)",
    ({ visitOffsetMs, renameOffsetMs, startDelayMs }) =>
      Effect.gen(function* () {
        const sharedSecrets = yield* makeSharedSecrets();
        let run1At = yield* DateTime.now;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* atDesk({ sharedSecrets });
            run1At = yield* DateTime.now;
            yield* before.show(finished("run-1", run1At));
            yield* before.pass("30 seconds");
            assert.deepEqual(before.phases(), ["running"]);
          }),
        );

        yield* TestClock.adjust("8 seconds");
        const run2At = yield* DateTime.now;
        yield* TestClock.adjust(Duration.millis(startDelayMs));
        const after = yield* makeTestRelay({ sharedSecrets });
        yield* Ref.set(
          after.currentShell,
          finished("run-2", run2At, {
            title: "Renamed",
            updatedAt: DateTime.add(run2At, { milliseconds: renameOffsetMs }),
            lastVisitedAt:
              visitOffsetMs === null ? null : DateTime.add(run2At, { milliseconds: visitOffsetMs }),
          }),
        );
        yield* after.relay.start();
        for (const step of ["1 second", "5 seconds", "5 seconds", "5 minutes"] as const) {
          yield* TestClock.adjust(step);
          yield* after.relay.drain;
        }
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          [null],
        );
      }),
  );

  it.effect.each([
    { name: "restart first sees run-1 completed (unsettled)", settled: false },
    { name: "restart first sees run-1 completed and settled", settled: true },
  ])("preserves effective dueMs across $name before run-2 starts", ({ settled }) =>
    Effect.gen(function* () {
      const sharedSecrets = yield* makeSharedSecrets();
      let run1At = yield* DateTime.now;

      yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* atDesk({ sharedSecrets });
          run1At = yield* DateTime.now;
          yield* before.show(finished("run-1", run1At));
          yield* before.pass("30 seconds");
          assert.deepEqual(before.phases(), ["running"]);
        }),
      );

      const leases = yield* Ref.make<ReadonlyArray<ClientActivityLease>>([
        computer(yield* DateTime.now),
      ]);
      const after = yield* makeTestRelay({
        sharedSecrets,
        holdPhoneAlerts: true,
        leases,
      });
      yield* Ref.set(
        after.currentShell,
        finished("run-1", run1At, {
          updatedAt: run1At,
          ...(settled ? { settledOverride: "settled" as const } : {}),
        }),
      );
      yield* after.relay.start();
      yield* TestClock.adjust("1 second");
      yield* after.relay.drain;

      // Start run-2 inside the 5s confirmation window at T+32s.
      yield* TestClock.adjust("1 second");
      yield* Ref.set(
        after.currentShell,
        shell({ latestRunId: RunId.make("run-2"), title: "Next" }),
      );
      yield* after.relay.publishThread(THREAD_ID);

      // Complete and settle run-2 without a visit at T+38s.
      yield* TestClock.adjust("6 seconds");
      const run2At = yield* DateTime.now;
      yield* Ref.set(
        after.currentShell,
        finished("run-2", run2At, {
          title: "Next",
          updatedAt: run2At,
          settledOverride: "settled",
        }),
      );
      yield* after.relay.publishThread(THREAD_ID);

      // Must alert at T+120s (from run-1), not T+158s (from run-2).
      yield* TestClock.adjust("81 seconds");
      yield* after.relay.drain;
      assert.deepEqual(
        after.publications.map((publication) => publication.state?.phase ?? null),
        ["running"],
      );
      yield* TestClock.adjust("1 second");
      yield* after.relay.drain;
      assert.deepEqual(
        after.publications.map((publication) => publication.state?.phase ?? null),
        ["running", "completed"],
      );
      assert.equal(after.publications[1]?.state?.threadTitle, "Next");
      assert.equal(
        after.publications[1]?.state?.updatedAt,
        DateTime.formatIso(DateTime.add(run1At, { minutes: 2 })),
      );
    }),
  );

  it.effect.each([
    { name: "without visit", visitedDuringRun3: false },
    { name: "with visit during run-3", visitedDuringRun3: true },
  ])(
    "preserves inherited dueMs across three runs and restart while run-3 is running ($name)",
    ({ visitedDuringRun3 }) =>
      Effect.gen(function* () {
        const sharedSecrets = yield* makeSharedSecrets();
        let run1At = yield* DateTime.now;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* atDesk({ sharedSecrets });
            run1At = yield* DateTime.now;
            yield* before.show(finished("run-1", run1At));
            // run-2 completes unread at T+60s and inherits run-1's T+120s dueMs.
            yield* before.pass("60 seconds");
            const run2At = yield* DateTime.now;
            yield* before.show(finished("run-2", run2At, { title: "Second" }));
            // run-3 starts at T+70s; restart occurs at T+75s.
            yield* before.pass("10 seconds");
            yield* before.show(shell({ latestRunId: RunId.make("run-3"), title: "Third" }));
            yield* before.pass("5 seconds");
            assert.deepEqual(before.phases(), ["running", "running"]);
          }),
        );

        const leases = yield* Ref.make<ReadonlyArray<ClientActivityLease>>([
          computer(yield* DateTime.now),
        ]);
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const pulls = yield* Queue.unbounded<void>();
        const after = yield* makeTestRelay({
          sharedSecrets,
          holdPhoneAlerts: true,
          leases,
          domainEvents: Stream.fromEffectRepeat(
            Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
          ),
        });
        yield* Ref.set(
          after.currentShell,
          shell({ latestRunId: RunId.make("run-3"), title: "Third" }),
        );
        yield* after.relay.start();
        yield* Queue.take(pulls);
        yield* TestClock.adjust("1 second");
        yield* after.relay.drain;

        let visitedAt: DateTime.Utc | null = null;
        if (visitedDuringRun3) {
          yield* TestClock.adjust("2 seconds");
          visitedAt = yield* DateTime.now;
          yield* Ref.set(
            after.currentShell,
            shell({ latestRunId: RunId.make("run-3"), title: "Third", lastVisitedAt: visitedAt }),
          );
          yield* Queue.offer(events, visit(visitedAt));
          yield* Queue.take(pulls);
          yield* after.relay.drain;
          yield* TestClock.adjust("2 seconds");
        } else {
          yield* TestClock.adjust("4 seconds");
        }

        // Complete and settle run-3 at T+80s.
        const run3At = yield* DateTime.now;
        yield* Ref.set(
          after.currentShell,
          finished("run-3", run3At, {
            title: "Third",
            updatedAt: run3At,
            lastVisitedAt: visitedAt,
            settledOverride: "settled",
          }),
        );
        yield* after.relay.publishThread(THREAD_ID);

        if (visitedDuringRun3) {
          yield* TestClock.adjust("119 seconds");
          yield* after.relay.drain;
          assert.deepEqual(
            after.publications.map((publication) => publication.state?.phase ?? null),
            ["running"],
          );
          yield* TestClock.adjust("1 second");
          yield* after.relay.drain;
          assert.deepEqual(
            after.publications.map((publication) => publication.state?.phase ?? null),
            ["running", "completed"],
          );
          assert.equal(after.publications[1]?.state?.threadTitle, "Third");
          assert.equal(
            after.publications[1]?.state?.updatedAt,
            DateTime.formatIso(DateTime.add(run3At, { minutes: 2 })),
          );
        } else {
          // Must alert at T+120s (inherited from run-1), not T+180s (from run-2).
          yield* TestClock.adjust("39 seconds");
          yield* after.relay.drain;
          assert.deepEqual(
            after.publications.map((publication) => publication.state?.phase ?? null),
            ["running"],
          );
          yield* TestClock.adjust("1 second");
          yield* after.relay.drain;
          assert.deepEqual(
            after.publications.map((publication) => publication.state?.phase ?? null),
            ["running", "completed"],
          );
          assert.equal(after.publications[1]?.state?.threadTitle, "Third");
          assert.equal(
            after.publications[1]?.state?.updatedAt,
            DateTime.formatIso(DateTime.add(run1At, { minutes: 2 })),
          );
        }
      }),
  );

  it.effect.each([
    { case: "unread", mode: "unread" as const, waitBeforeStart: "30 seconds" as const },
    { case: "read", mode: "read" as const, waitBeforeStart: "30 seconds" as const },
    { case: "expired", mode: "expired" as const, waitBeforeStart: "245 seconds" as const },
    { case: "archived", mode: "archived" as const, waitBeforeStart: "30 seconds" as const },
    { case: "deleted", mode: "deleted" as const, waitBeforeStart: "30 seconds" as const },
    { case: "switched", mode: "switched" as const, waitBeforeStart: "30 seconds" as const },
  ])(
    "handles a held completion superseded by a quiet follow-up run after a restart ($case)",
    ({ mode, waitBeforeStart }) =>
      Effect.gen(function* () {
        const sharedSecrets = yield* makeSharedSecrets();
        let resultAt = yield* DateTime.now;
        let quiet: OrchestrationV2ThreadShell = finished("run-2", resultAt);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* atDesk({ sharedSecrets });
            resultAt = yield* DateTime.now;
            yield* before.show(
              finished("run-1", resultAt, { title: "First result", updatedAt: resultAt }),
            );
            yield* before.pass("30 seconds");
            yield* before.show(shell({ latestRunId: RunId.make("run-2"), title: "Checking" }));
            yield* before.pass("10 seconds");
            quiet = finished("run-2", yield* DateTime.now, {
              title: "Checking",
              latestRunQuiet: true,
            });
            yield* before.show(quiet);
            yield* before.pass("1 second");
            yield* before.show({ ...quiet, settledOverride: "settled" });
            yield* before.pass("19 seconds");
            assert.deepEqual(before.phases(), ["running", "running"]);
          }),
        );

        yield* TestClock.adjust(waitBeforeStart);
        if (mode === "switched") {
          yield* sharedSecrets.set(
            RELAY_URL_SECRET,
            new TextEncoder().encode("https://other.relay.test"),
          );
          yield* sharedSecrets.set(
            RELAY_ISSUER_SECRET,
            new TextEncoder().encode("https://other.relay.test"),
          );
        }
        const after = yield* makeTestRelay({ sharedSecrets });
        yield* Ref.set(
          after.currentShell,
          mode === "deleted"
            ? null
            : mode === "archived"
              ? {
                  ...quiet,
                  settledOverride: "settled",
                  archivedAt: DateTime.add(resultAt, { seconds: 65 }),
                }
              : mode === "read"
                ? { ...quiet, settledOverride: "settled", lastVisitedAt: resultAt }
                : { ...quiet, settledOverride: "settled" },
        );
        yield* after.relay.start();
        for (const step of ["1 second", "5 seconds", "5 seconds", "5 minutes"] as const) {
          yield* TestClock.adjust(step);
          yield* after.relay.drain;
        }
        if (mode === "unread") {
          assert.deepEqual(
            after.publications.map((publication) => publication.state?.phase ?? null),
            ["completed", null],
          );
          assert.equal(after.publications[0]?.state?.threadTitle, "First result");
          assert.equal(
            after.publications[0]?.state?.updatedAt,
            DateTime.formatIso(DateTime.add(resultAt, { seconds: 96 })),
          );
        } else {
          assert.equal(
            after.publications.filter((publication) => publication.state?.phase === "completed")
              .length,
            0,
          );
          if (mode !== "switched") {
            assert.deepEqual(
              after.publications.map((publication) => publication.state?.phase ?? null),
              [null],
            );
          }
        }
        if (mode !== "switched") {
          const savedPending = yield* sharedSecrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET);
          if (Option.isNone(savedPending)) assert.fail("Expected saved pending removals secret");
          const decoded = JSON.parse(new TextDecoder().decode(savedPending.value)) as {
            threads: string[];
            heldCompletions?: unknown[];
          };
          assert.deepStrictEqual(decoded.threads, []);
          assert.isUndefined(decoded.heldCompletions);
        }
      }),
  );

  it.effect(
    "does not re-alert a read completion when clearing fails, rename bumps updatedAt, and server restarts",
    () =>
      Effect.gen(function* () {
        const sharedSecrets = yield* makeSharedSecrets();
        let resultAt = yield* DateTime.now;
        let failRelay = false;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const leases = yield* Ref.make<ReadonlyArray<ClientActivityLease>>([
              computer(yield* DateTime.now),
            ]);
            const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
            const pulls = yield* Queue.unbounded<void>();
            const before = yield* makeTestRelay({
              sharedSecrets,
              holdPhoneAlerts: true,
              leases,
              respond: () =>
                failRelay
                  ? new Response("unavailable", { status: 503 })
                  : Response.json({ ok: true, deliveries: [] }),
              domainEvents: Stream.fromEffectRepeat(
                Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
              ),
            });
            yield* before.relay.start();
            yield* Queue.take(pulls);
            yield* Ref.set(before.currentShell, shell({ latestRunId: RunId.make("run-1") }));
            yield* before.relay.publishThread(THREAD_ID);
            yield* TestClock.adjust("1 second");
            resultAt = yield* DateTime.now;
            yield* Ref.set(
              before.currentShell,
              finished("run-1", resultAt, { updatedAt: resultAt }),
            );
            yield* before.relay.publishThread(THREAD_ID);
            yield* TestClock.adjust("30 seconds");
            yield* before.relay.drain;

            failRelay = true;
            yield* Ref.set(
              before.currentShell,
              finished("run-1", resultAt, { updatedAt: resultAt, lastVisitedAt: resultAt }),
            );
            yield* Queue.offer(events, visit(resultAt));
            yield* Queue.take(pulls);
            yield* before.relay.drain;
            assert.deepEqual(
              before.publications.map((publication) => publication.state?.phase ?? null),
              ["running", null],
            );

            yield* TestClock.adjust("10 seconds");
            yield* Ref.set(
              before.currentShell,
              finished("run-1", resultAt, {
                title: "Renamed",
                updatedAt: DateTime.add(resultAt, { seconds: 40 }),
                lastVisitedAt: resultAt,
              }),
            );
            yield* before.relay.publishThread(THREAD_ID);
          }),
        );

        yield* TestClock.adjust("30 seconds");
        const after = yield* makeTestRelay({ sharedSecrets });
        yield* Ref.set(
          after.currentShell,
          finished("run-1", resultAt, {
            title: "Renamed",
            updatedAt: DateTime.add(resultAt, { seconds: 40 }),
            lastVisitedAt: resultAt,
          }),
        );
        yield* after.relay.start();
        for (const step of ["1 second", "5 seconds", "5 seconds", "5 minutes"] as const) {
          yield* TestClock.adjust(step);
          yield* after.relay.drain;
        }
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          [null],
        );
        const savedPending = yield* sharedSecrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET);
        if (Option.isNone(savedPending)) assert.fail("Expected saved pending removals secret");
        const decoded = JSON.parse(new TextDecoder().decode(savedPending.value)) as {
          threads: string[];
          heldCompletions?: unknown[];
        };
        assert.deepStrictEqual(decoded.threads, []);
        assert.isUndefined(decoded.heldCompletions);
      }),
  );

  it.effect.each([
    { reason: "archived before restart", mode: "archived" as const },
    { reason: "deleted before restart", mode: "deleted" as const },
    { reason: "relay binding switched after restart", mode: "switched" as const },
  ])("drops a settled held result when $reason", ({ mode }) =>
    Effect.gen(function* () {
      const sharedSecrets = yield* makeSharedSecrets();
      let resultAt = yield* DateTime.now;
      const result = (overrides: Partial<OrchestrationV2ThreadShell> = {}) =>
        finished("run-1", resultAt, { updatedAt: resultAt, ...overrides });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* atDesk({ sharedSecrets });
          resultAt = yield* DateTime.now;
          yield* before.show(result());
          yield* before.pass("30 seconds");
          yield* before.show(result({ settledOverride: "settled" }));
          yield* before.pass("30 seconds");
          assert.deepEqual(before.phases(), ["running"]);
        }),
      );

      yield* TestClock.adjust("90 seconds");
      if (mode === "switched") {
        yield* sharedSecrets.set(
          RELAY_URL_SECRET,
          new TextEncoder().encode("https://other.relay.test"),
        );
        yield* sharedSecrets.set(
          RELAY_ISSUER_SECRET,
          new TextEncoder().encode("https://other.relay.test"),
        );
      }
      const after = yield* makeTestRelay({ sharedSecrets });
      yield* Ref.set(
        after.currentShell,
        mode === "deleted"
          ? null
          : mode === "archived"
            ? result({
                settledOverride: "settled",
                archivedAt: DateTime.add(resultAt, { seconds: 45 }),
              })
            : result({ settledOverride: "settled" }),
      );
      yield* after.relay.start();
      for (const step of ["1 second", "5 seconds", "5 seconds", "5 minutes"] as const) {
        yield* TestClock.adjust(step);
        yield* after.relay.drain;
      }
      assert.equal(
        after.publications.filter((publication) => publication.state?.phase === "completed").length,
        0,
      );
    }),
  );

  it.effect.each([
    {
      name: "unsettled read result at 366s after restart",
      settled: false,
      read: true,
      waitBeforeStart: "300 seconds" as const,
    },
    {
      name: "unsettled unread result at 366s after restart",
      settled: false,
      read: false,
      waitBeforeStart: "300 seconds" as const,
    },
    {
      name: "settled unread result reconstructed at 296s and confirmed at 301s after restart",
      settled: true,
      read: false,
      waitBeforeStart: "235 seconds" as const,
    },
    {
      name: "settled unread result at 366s after restart",
      settled: true,
      read: false,
      waitBeforeStart: "300 seconds" as const,
    },
  ])("drops $name", ({ settled, read, waitBeforeStart }) =>
    Effect.gen(function* () {
      const sharedSecrets = yield* makeSharedSecrets();
      let resultAt = yield* DateTime.now;
      const result = (
        lastVisitedAt: DateTime.Utc | null,
        overrides: Partial<OrchestrationV2ThreadShell> = {},
      ) =>
        finished("run-1", resultAt, {
          updatedAt: resultAt,
          lastVisitedAt,
          ...overrides,
        });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* atDesk({ sharedSecrets });
          resultAt = yield* DateTime.now;
          yield* before.show(result(null));
          if (settled) {
            yield* before.pass("30 seconds");
            yield* before.show(result(null, { settledOverride: "settled" }));
            yield* before.pass("30 seconds");
          } else {
            yield* before.pass("60 seconds");
          }
          assert.deepEqual(before.phases(), ["running"]);
        }),
      );

      yield* TestClock.adjust(waitBeforeStart);
      const after = yield* makeTestRelay({ sharedSecrets });
      yield* Ref.set(
        after.currentShell,
        result(read ? resultAt : null, settled ? { settledOverride: "settled" } : {}),
      );
      yield* after.relay.start();
      for (const step of ["1 second", "5 seconds", "5 seconds", "5 minutes"] as const) {
        yield* TestClock.adjust(step);
        yield* after.relay.drain;
      }
      assert.deepEqual(
        after.publications.map((publication) => publication.state?.updatedAt ?? null),
        [null],
      );
      const savedPending = yield* sharedSecrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET);
      if (Option.isNone(savedPending)) assert.fail("Expected saved pending removals secret");
      const decoded = JSON.parse(new TextDecoder().decode(savedPending.value)) as {
        threads: string[];
        heldCompletions?: unknown[];
      };
      assert.deepStrictEqual(decoded.threads, []);
      assert.isUndefined(decoded.heldCompletions);
    }),
  );

  it.effect.each([
    { outcome: "alerts once when hold ends", readDuringHold: false },
    { outcome: "drops when read during hold", readDuringHold: true },
  ])(
    "does not expose a newly completed thread through seedActivity before hold ends ($outcome)",
    ({ readDuringHold }) =>
      Effect.gen(function* () {
        yield* TestClock.adjust("1 hour");
        const startedAt = yield* DateTime.now;
        const completedAt = DateTime.add(startedAt, { milliseconds: 500 });
        const leases = yield* Ref.make<ReadonlyArray<ClientActivityLease>>([computer(startedAt)]);
        const threadAShell = yield* Ref.make(
          finished("run-a", completedAt, { id: THREAD_ID, updatedAt: completedAt }),
        );
        const threadBShell = shell({ id: SECOND_THREAD_ID, latestRunId: RunId.make("run-b") });
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const pulls = yield* Queue.unbounded<void>();
        const { relay, publications } = yield* makeTestRelay({
          holdPhoneAlerts: true,
          leases,
          catchUpThreads: [yield* Ref.get(threadAShell), threadBShell],
          readShell: (id) =>
            id === THREAD_ID ? Ref.get(threadAShell) : Effect.succeed(threadBShell),
          domainEvents: Stream.fromEffectRepeat(
            Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
          ),
        });
        yield* relay.start();
        yield* Queue.take(pulls);
        // Move past thread A's completion and startup 1s catch-up.
        yield* TestClock.adjust("1 second");
        yield* relay.drain;

        // During thread B's wake at t=1s, readActivity() must not have exposed thread A.
        assert.equal(
          publications.filter((p) => p.state?.phase === "completed").length,
          0,
          "thread A completed state leaked into readActivity during thread B wake",
        );
        const atStartup = yield* relay.readActivity();
        assert.deepEqual(
          atStartup.map((row) => row.threadId),
          [SECOND_THREAD_ID],
        );

        // At t=7s, thread A is confirmed and held; readActivity() must still hide it.
        yield* TestClock.adjust("6 seconds");
        yield* relay.drain;
        const duringHold = yield* relay.readActivity();
        assert.deepEqual(
          duringHold.map((row) => row.threadId),
          [SECOND_THREAD_ID],
        );
        assert.equal(publications.filter((p) => p.state?.phase === "completed").length, 0);

        if (readDuringHold) {
          yield* TestClock.adjust("23 seconds");
          yield* relay.drain;
          yield* Ref.set(
            threadAShell,
            finished("run-a", completedAt, {
              id: THREAD_ID,
              updatedAt: completedAt,
              lastVisitedAt: completedAt,
            }),
          );
          yield* Queue.offer(events, visit(completedAt));
          yield* Queue.take(pulls);
          yield* relay.drain;
          yield* TestClock.adjust("2 minutes");
          yield* relay.drain;
          assert.equal(publications.filter((p) => p.state?.phase === "completed").length, 0);
        } else {
          // Hold expires at completedAt + 120s = t0 + 120.5s.
          yield* TestClock.adjust("113500 millis");
          yield* relay.drain;
          const expectedReleaseAt = DateTime.formatIso(DateTime.add(completedAt, { minutes: 2 }));
          const completed = publications.filter((p) => p.state?.phase === "completed");
          assert.lengthOf(completed, 1);
          assert.equal(completed[0]!.state?.updatedAt, expectedReleaseAt);
          yield* TestClock.adjust("1 minute");
          yield* relay.drain;
          assert.lengthOf(
            publications.filter((p) => p.state?.phase === "completed"),
            1,
          );
          // Thread B's 4-minute heartbeat can re-wake the environment, so check thread A's
          // published alert timestamp stays unchanged rather than counting unrelated wakes.
          yield* TestClock.adjust("4 minutes");
          yield* relay.drain;
          const afterHeartbeat = publications.filter((p) => p.state?.phase === "completed");
          assert.deepEqual(
            [...new Set(afterHeartbeat.map((p) => p.state?.updatedAt))],
            [expectedReleaseAt],
          );
        }
      }),
  );

  it.effect(
    "does not republish a background completion after switching the published connection",
    () =>
      Effect.gen(function* () {
        const { relay, secrets, currentShell, publications } = yield* makeTestRelay();
        const startedAt = yield* DateTime.now;
        const backgroundRunId = RunId.make("run:bg-switch");
        const heldShell = finished(backgroundRunId, startedAt, inBackground);
        const doneShell = finished(backgroundRunId, startedAt);

        yield* Ref.set(currentShell, heldShell);
        yield* relay.publishThread(THREAD_ID);
        yield* Ref.set(currentShell, doneShell);
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.deepEqual(
          publications.map((p) => p.state?.phase ?? null),
          ["running", "completed"],
        );

        // Switch publisher credential; the old background run must not bypass terminalWorkSinceStart.
        yield* secrets.set(
          RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
          new TextEncoder().encode("credential-2"),
        );
        yield* TestClock.adjust("1 second");
        yield* Ref.set(currentShell, { ...doneShell, title: "Renamed" });
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(publications.length, 2);
      }),
  );

  it.effect(
    "clears tracked background runs when a thread is archived, deleted, or superseded by a new run",
    () =>
      Effect.gen(function* () {
        const { relay, currentShell, publications } = yield* makeTestRelay();
        const startedAt = yield* DateTime.now;
        const bgRunId = RunId.make("run:bg-stale");
        const newRunId = RunId.make("run:bg-next");
        const completedBefore = () =>
          publications.filter((p) => p.state?.phase === "completed").length;

        // Record background run, then archive the thread.
        yield* Ref.set(currentShell, finished(bgRunId, startedAt, inBackground));
        yield* relay.publishThread(THREAD_ID);
        yield* Ref.set(
          currentShell,
          finished(bgRunId, startedAt, { archivedAt: DateTime.add(startedAt, { seconds: 1 }) }),
        );
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;

        // Unarchiving must not reuse the stale backgroundRuns entry to bypass terminalWorkSinceStart.
        yield* Ref.set(currentShell, finished(bgRunId, startedAt));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(completedBefore(), 0);

        // Record background run again, then delete the thread.
        yield* Ref.set(currentShell, finished(bgRunId, startedAt, inBackground));
        yield* relay.publishThread(THREAD_ID);
        yield* Ref.set(currentShell, null);
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;

        // Recreated/visible with same old run must not bypass terminalWorkSinceStart.
        yield* Ref.set(currentShell, finished(bgRunId, startedAt));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(completedBefore(), 0);

        // Record background run again, then supersede with a settled new run, then revert to old runId.
        yield* Ref.set(currentShell, finished(bgRunId, startedAt, inBackground));
        yield* relay.publishThread(THREAD_ID);
        yield* Ref.set(currentShell, finished(newRunId, startedAt, { settledOverride: "settled" }));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        yield* Ref.set(currentShell, finished(bgRunId, startedAt));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(completedBefore(), 0);
      }),
  );

  it.effect(
    "uses thread.updatedAt for a cross-run background completion so a visit before delivery does not suppress it",
    () =>
      Effect.gen(function* () {
        const desk = yield* atDesk();
        const run1At = yield* DateTime.now;
        yield* desk.show(finished("run-1", run1At));
        yield* desk.pass("30 seconds");

        const run2CompletedAt = yield* DateTime.now;
        yield* desk.show(finished("run-2", run2CompletedAt, inBackground));
        yield* desk.pass("2 seconds");

        const visitedAt = yield* DateTime.now;
        yield* desk.show(
          finished("run-2", run2CompletedAt, {
            ...inBackground,
            updatedAt: visitedAt,
            lastVisitedAt: visitedAt,
          }),
        );
        yield* desk.pass("2 seconds");

        const deliveredAt = yield* DateTime.now;
        yield* desk.show(
          finished("run-2", run2CompletedAt, {
            updatedAt: deliveredAt,
            lastVisitedAt: visitedAt,
          }),
        );
        yield* desk.pass("5 seconds");
        yield* desk.pass("2 minutes");

        assert.deepEqual(desk.phases(), ["running", "completed"]);
      }),
  );

  it.effect.each([
    { phase: "waiting_for_approval" as const },
    { phase: "waiting_for_input" as const },
  ])("preserves earliest unread dueMs across restart while $phase", ({ phase }) =>
    Effect.gen(function* () {
      const sharedSecrets = yield* makeSharedSecrets();
      let run1At = yield* DateTime.now;
      const waitingShell = () =>
        shell({
          latestRunId: RunId.make("run-2"),
          title: "Needs user",
          pendingRuntimeRequest:
            phase === "waiting_for_approval"
              ? {
                  id: RuntimeRequestId.make("req-approval"),
                  kind: "command",
                  createdAt: run1At,
                }
              : {
                  id: RuntimeRequestId.make("req-input"),
                  kind: "user_input",
                  createdAt: run1At,
                },
        });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* atDesk({ sharedSecrets });
          run1At = yield* DateTime.now;
          yield* before.show(finished("run-1", run1At));
          yield* before.pass("30 seconds");
          yield* before.show(waitingShell());
          assert.deepEqual(before.phases(), ["running", phase]);
        }),
      );

      const leases = yield* Ref.make<ReadonlyArray<ClientActivityLease>>([
        computer(yield* DateTime.now),
      ]);
      const after = yield* makeTestRelay({
        sharedSecrets,
        holdPhoneAlerts: true,
        leases,
        catchUpThreads: [waitingShell()],
      });
      yield* Ref.set(after.currentShell, waitingShell());
      yield* after.relay.start();
      yield* TestClock.adjust("10 seconds");
      yield* after.relay.drain;

      // T+40s: run-2 completes unread; must alert at T+120s (run-1's deadline), not T+160s.
      const run2At = yield* DateTime.now;
      yield* Ref.set(after.currentShell, finished("run-2", run2At, { title: "Needs user" }));
      yield* after.relay.publishThread(THREAD_ID);

      yield* TestClock.adjust("79 seconds");
      yield* after.relay.drain;
      assert.deepEqual(
        after.publications.map((publication) => publication.state?.phase ?? null),
        [phase],
      );
      yield* TestClock.adjust("1 second");
      yield* after.relay.drain;
      assert.deepEqual(
        after.publications.map((publication) => publication.state?.phase ?? null),
        [phase, "completed"],
      );
      assert.equal(
        after.publications[1]?.state?.updatedAt,
        DateTime.formatIso(DateTime.add(run1At, { minutes: 2 })),
      );
    }),
  );

  it.effect.each([
    {
      name: "ordinary run-2 visited and renamed",
      settled: false,
      visitOffsetMs: 2_000,
      renameOffsetMs: 4_000,
      startDelayMs: 22_000,
      expected: [null] as ReadonlyArray<string | null>,
    },
    {
      name: "ordinary run-2 older than 5 minutes and renamed",
      settled: false,
      visitOffsetMs: null,
      renameOffsetMs: 305_000,
      startDelayMs: 312_000,
      expected: [null] as ReadonlyArray<string | null>,
    },
    {
      name: "unread non-quiet settled run-2",
      settled: true,
      visitOffsetMs: null,
      renameOffsetMs: 0,
      startDelayMs: 12_000,
      expected: ["completed", null] as ReadonlyArray<string | null>,
    },
  ])(
    "retains unconfirmed run-1 marker across restart for $name",
    ({ settled, visitOffsetMs, renameOffsetMs, startDelayMs, expected }) =>
      Effect.gen(function* () {
        const sharedSecrets = yield* makeSharedSecrets();
        let run1At = yield* DateTime.now;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* atDesk({ sharedSecrets });
            run1At = yield* DateTime.now;
            yield* before.show(finished("run-1", run1At));
            yield* before.pass("2 seconds");
            assert.deepEqual(before.phases(), ["running"]);
          }),
        );

        yield* TestClock.adjust("8 seconds");
        const run2At = yield* DateTime.now;
        yield* TestClock.adjust(Duration.millis(startDelayMs));
        const after = yield* makeTestRelay({ sharedSecrets });
        yield* Ref.set(
          after.currentShell,
          finished("run-2", run2At, {
            title: renameOffsetMs > 0 ? "Renamed" : "Second",
            updatedAt: DateTime.add(run2At, { milliseconds: renameOffsetMs }),
            lastVisitedAt:
              visitOffsetMs === null ? null : DateTime.add(run2At, { milliseconds: visitOffsetMs }),
            ...(settled ? { settledOverride: "settled" as const } : {}),
          }),
        );
        yield* after.relay.start();
        for (const step of ["1 second", "5 seconds", "5 seconds", "5 minutes"] as const) {
          yield* TestClock.adjust(step);
          yield* after.relay.drain;
        }
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          expected,
        );
      }),
  );

  it.effect.each([
    { name: "during confirmation window at T+61s", arriveAfter: "1 second" as const },
    { name: "during hold window at T+66s", arriveAfter: "6 seconds" as const },
  ])(
    "invalidates inherited dueMs when a delayed read receipt for run-1 arrives $name",
    ({ arriveAfter }) =>
      Effect.gen(function* () {
        const desk = yield* atDesk();
        const run1At = yield* DateTime.now;
        yield* desk.show(finished("run-1", run1At));
        yield* desk.pass("59900 millis");
        const visitedAt = yield* DateTime.now;
        yield* desk.pass("100 millis");

        const run2At = yield* DateTime.now;
        yield* desk.show(finished("run-2", run2At, { title: "Second" }));
        yield* desk.pass(arriveAfter);

        yield* Ref.set(
          desk.currentShell,
          finished("run-2", run2At, { title: "Second", lastVisitedAt: visitedAt }),
        );
        yield* desk.send(visit(visitedAt));

        // Must NOT alert at T+120s (run-1's invalidated deadline); must alert at T+180s (run-2's deadline).
        const remainingTo179s =
          arriveAfter === "1 second" ? ("118 seconds" as const) : ("113 seconds" as const);
        yield* desk.pass(remainingTo179s);
        assert.deepEqual(desk.phases(), ["running"]);

        yield* desk.pass("1 second");
        assert.deepEqual(desk.phases(), ["running", "completed"]);
        assert.equal(
          desk.publications[1]?.state?.updatedAt,
          DateTime.formatIso(DateTime.add(run2At, { minutes: 2 })),
        );
      }),
  );

  it.effect(
    "alerts a non-quiet run-3 that transitions directly from running to settled after reading run-1",
    () =>
      Effect.gen(function* () {
        const desk = yield* atDesk();
        const run1At = yield* DateTime.now;
        yield* desk.show(finished("run-1", run1At));
        yield* desk.pass("60 seconds");

        const run2At = yield* DateTime.now;
        yield* desk.show(finished("run-2", run2At, { title: "Second" }));
        yield* desk.pass("1 second");

        const visitedAt = yield* DateTime.now;
        yield* desk.show(
          shell({ latestRunId: RunId.make("run-3"), title: "Third", lastVisitedAt: visitedAt }),
        );
        yield* desk.pass("2 seconds");

        const run3At = yield* DateTime.now;
        yield* desk.show(
          finished("run-3", run3At, {
            title: "Third",
            updatedAt: run3At,
            lastVisitedAt: visitedAt,
            settledOverride: "settled",
          }),
        );

        yield* desk.pass("119 seconds");
        assert.deepEqual(desk.phases(), ["running", "running"]);
        yield* desk.pass("1 second");
        assert.deepEqual(desk.phases(), ["running", "running", "completed"]);
        yield* desk.pass("5 seconds");
        assert.deepEqual(desk.phases(), ["running", "running", "completed", null]);
      }),
  );

  it.effect(
    "releases a restarted held completion immediately instead of extending hold when only an earlier run was read",
    () =>
      Effect.gen(function* () {
        const sharedSecrets = yield* makeSharedSecrets();
        let run1At = yield* DateTime.now;
        let run2At = run1At;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* atDesk({ sharedSecrets });
            run1At = yield* DateTime.now;
            yield* before.show(finished("run-1", run1At));
            yield* before.pass("60 seconds");

            run2At = yield* DateTime.now;
            yield* before.show(finished("run-2", run2At, { title: "Second" }));
            yield* before.pass("10 seconds");
            assert.deepEqual(before.phases(), ["running"]);
          }),
        );

        const visitedAt = DateTime.add(run1At, { seconds: 30 });
        const leases = yield* Ref.make<ReadonlyArray<ClientActivityLease>>([]);
        const after = yield* makeTestRelay({
          sharedSecrets,
          holdPhoneAlerts: true,
          leases,
        });
        yield* Ref.set(
          after.currentShell,
          finished("run-2", run2At, {
            title: "Second",
            lastVisitedAt: visitedAt,
          }),
        );
        yield* after.relay.start();
        yield* TestClock.adjust("1 second");
        yield* after.relay.drain;
        yield* TestClock.adjust("5 seconds");
        yield* after.relay.drain;

        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          ["completed"],
        );
      }),
  );

  it.effect.each([{ holdPhoneAlerts: true }, { holdPhoneAlerts: false }])(
    "does not republish completed when renamed during settle-clear window (holdPhoneAlerts=$holdPhoneAlerts)",
    ({ holdPhoneAlerts }) =>
      Effect.gen(function* () {
        const desk = yield* atDesk({ holdPhoneAlerts });
        const run1At = yield* DateTime.now;
        yield* desk.show(finished("run-1", run1At));
        yield* desk.pass(holdPhoneAlerts ? "2 minutes" : "5 seconds");
        assert.deepEqual(desk.phases(), ["running", "completed"]);

        const settledAt = yield* DateTime.now;
        yield* desk.show(
          finished("run-1", run1At, {
            settledOverride: "settled",
            settledAt,
            lastVisitedAt: null,
          }),
        );
        yield* desk.pass("2 seconds");
        yield* desk.show(
          finished("run-1", run1At, {
            title: "Renamed while settling",
            settledOverride: "settled",
            settledAt,
            lastVisitedAt: null,
          }),
        );
        yield* desk.pass("5 seconds");
        assert.deepEqual(desk.phases(), ["running", "completed", null]);
      }),
  );

  it.effect.each([
    { name: "early at T+40s", arriveAt: "T+40" as const },
    { name: "delayed at T+70s", arriveAt: "T+70" as const },
  ])(
    "preserves run-2 hold deadline when a partial read receipt for run-1 arrives $name across three runs",
    ({ arriveAt }) =>
      Effect.gen(function* () {
        const desk = yield* atDesk();
        const run1At = yield* DateTime.now;
        yield* desk.show(finished("run-1", run1At));
        yield* desk.pass("10 seconds");
        const visitedAt = yield* DateTime.now;
        yield* desk.pass("20 seconds");

        const run2At = yield* DateTime.now;
        yield* desk.show(finished("run-2", run2At, { title: "Second" }));
        if (arriveAt === "T+40") {
          yield* desk.pass("10 seconds");
          yield* Ref.set(
            desk.currentShell,
            finished("run-2", run2At, { title: "Second", lastVisitedAt: visitedAt }),
          );
          yield* desk.send(visit(visitedAt));
          yield* desk.pass("20 seconds");
        } else {
          yield* desk.pass("30 seconds");
        }

        const run3At = yield* DateTime.now;
        yield* desk.show(
          finished("run-3", run3At, {
            title: "Third",
            lastVisitedAt: arriveAt === "T+40" ? visitedAt : null,
          }),
        );
        yield* desk.pass("10 seconds");

        if (arriveAt === "T+70") {
          yield* Ref.set(
            desk.currentShell,
            finished("run-3", run3At, { title: "Third", lastVisitedAt: visitedAt }),
          );
          yield* desk.send(visit(visitedAt));
        }

        // Must alert at T+150s (run-2 + 120s), not T+180s (run-3 + 120s).
        yield* desk.pass("79 seconds");
        assert.deepEqual(desk.phases(), ["running"]);
        yield* desk.pass("1 second");
        assert.deepEqual(desk.phases(), ["running", "completed"]);
        assert.equal(
          desk.publications[1]?.state?.updatedAt,
          DateTime.formatIso(DateTime.add(run2At, { minutes: 2 })),
        );
      }),
  );

  it.effect(
    "clears persisted dueMs when a delayed read receipt and rename arrive during confirmation before restart",
    () =>
      Effect.gen(function* () {
        const sharedSecrets = yield* makeSharedSecrets();
        let run1At = yield* DateTime.now;
        let run2At = run1At;
        let visitedAt = run1At;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* atDesk({ sharedSecrets });
            run1At = yield* DateTime.now;
            yield* before.show(finished("run-1", run1At));
            yield* before.pass("45 seconds");
            visitedAt = yield* DateTime.now;
            yield* before.pass("15 seconds");

            run2At = yield* DateTime.now;
            yield* before.show(finished("run-2", run2At, { title: "Second" }));
            yield* before.pass("1 second");
            yield* before.show(
              finished("run-2", run2At, { title: "Renamed", lastVisitedAt: visitedAt }),
            );
            assert.deepEqual(before.phases(), ["running"]);
          }),
        );

        const savedBeforeRestart = yield* sharedSecrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET);
        if (Option.isNone(savedBeforeRestart)) assert.fail("Expected saved pending removals");
        const beforeDecoded = JSON.parse(new TextDecoder().decode(savedBeforeRestart.value)) as {
          heldCompletions?: Array<{
            runId: string | null;
            dueMs?: number;
            unreadSinceMs?: number;
            unreadResultTimes?: ReadonlyArray<number>;
          }>;
        };
        assert.lengthOf(beforeDecoded.heldCompletions ?? [], 1);
        assert.equal(beforeDecoded.heldCompletions![0]!.runId, "run-2");
        assert.isUndefined(beforeDecoded.heldCompletions![0]!.dueMs);
        assert.isUndefined(beforeDecoded.heldCompletions![0]!.unreadSinceMs);
        assert.isUndefined(beforeDecoded.heldCompletions![0]!.unreadResultTimes);

        yield* TestClock.adjust("8 seconds");
        const restartAt = yield* DateTime.now;
        const leases = yield* Ref.make<ReadonlyArray<ClientActivityLease>>([computer(restartAt)]);
        const after = yield* makeTestRelay({
          sharedSecrets,
          holdPhoneAlerts: true,
          leases,
        });
        yield* Ref.set(
          after.currentShell,
          finished("run-2", run2At, { title: "Renamed", lastVisitedAt: visitedAt }),
        );
        yield* after.relay.start();
        yield* TestClock.adjust("1 second");
        yield* after.relay.drain;
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          [],
        );
        const run3At = yield* DateTime.now;
        yield* Ref.set(
          after.currentShell,
          finished("run-3", run3At, { title: "Third", lastVisitedAt: visitedAt }),
        );
        yield* after.relay.publishThread(THREAD_ID);

        // Must NOT alert at T+120s (invalidated run-1 deadline); must alert at T+190s (run-3 + 120s).
        yield* TestClock.adjust("50 seconds");
        yield* after.relay.drain;
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          [],
        );
        yield* TestClock.adjust("69 seconds");
        yield* after.relay.drain;
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          [],
        );
        yield* TestClock.adjust("1 second");
        yield* after.relay.drain;
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          ["completed"],
        );
        assert.equal(
          after.publications[0]?.state?.updatedAt,
          DateTime.formatIso(DateTime.add(run3At, { minutes: 2 })),
        );
      }),
  );

  it.effect.each([{ holdPhoneAlerts: true }, { holdPhoneAlerts: false }])(
    "does not republish completed when renamed while unsettled then settled (holdPhoneAlerts=$holdPhoneAlerts)",
    ({ holdPhoneAlerts }) =>
      Effect.gen(function* () {
        const desk = yield* atDesk({ holdPhoneAlerts });
        const run1At = yield* DateTime.now;
        yield* desk.show(finished("run-1", run1At));
        yield* desk.pass(holdPhoneAlerts ? "2 minutes" : "5 seconds");
        assert.deepEqual(desk.phases(), ["running", "completed"]);

        yield* desk.pass("1 second");
        yield* desk.show(finished("run-1", run1At, { title: "Renamed while unsettled" }));
        yield* desk.pass("1 second");
        const settledAt = yield* DateTime.now;
        yield* desk.show(
          finished("run-1", run1At, {
            title: "Renamed while unsettled",
            settledOverride: "settled",
            settledAt,
            lastVisitedAt: null,
          }),
        );
        yield* desk.pass("10 seconds");
        assert.deepEqual(desk.phases(), ["running", "completed", null]);
      }),
  );

  it.effect.each([{ holdPhoneAlerts: true }, { holdPhoneAlerts: false }])(
    "does not persist held completion or republish after restart when renamed while unsettled (holdPhoneAlerts=$holdPhoneAlerts)",
    ({ holdPhoneAlerts }) =>
      Effect.gen(function* () {
        const sharedSecrets = yield* makeSharedSecrets();
        let run1At = yield* DateTime.now;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* atDesk({ sharedSecrets, holdPhoneAlerts });
            run1At = yield* DateTime.now;
            yield* before.show(finished("run-1", run1At));
            yield* before.pass(holdPhoneAlerts ? "2 minutes" : "5 seconds");
            assert.deepEqual(before.phases(), ["running", "completed"]);

            yield* before.pass("1 second");
            yield* before.show(finished("run-1", run1At, { title: "Renamed while unsettled" }));
            const saved = yield* sharedSecrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET);
            if (Option.isSome(saved)) {
              const decoded = JSON.parse(new TextDecoder().decode(saved.value)) as {
                heldCompletions?: ReadonlyArray<unknown>;
              };
              assert.lengthOf(decoded.heldCompletions ?? [], 0);
            }
          }),
        );

        yield* TestClock.adjust("1 second");
        const restartAt = yield* DateTime.now;
        const leases = yield* Ref.make<ReadonlyArray<ClientActivityLease>>([computer(restartAt)]);
        const after = yield* makeTestRelay({
          sharedSecrets,
          holdPhoneAlerts,
          leases,
        });
        yield* Ref.set(
          after.currentShell,
          finished("run-1", run1At, { title: "Renamed while unsettled" }),
        );
        yield* after.relay.start();
        for (const step of ["1 second", "5 seconds", "10 minutes"] as const) {
          yield* TestClock.adjust(step);
          yield* after.relay.drain;
        }
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          [],
        );
      }),
  );

  it.effect.each([{ holdPhoneAlerts: true }, { holdPhoneAlerts: false }])(
    "does not republish completed after waiting when renamed while unsettled (holdPhoneAlerts=$holdPhoneAlerts)",
    ({ holdPhoneAlerts }) =>
      Effect.gen(function* () {
        const desk = yield* atDesk({ holdPhoneAlerts });
        const run1At = yield* DateTime.now;
        yield* desk.show(finished("run-1", run1At));
        yield* desk.pass(holdPhoneAlerts ? "2 minutes" : "5 seconds");
        assert.deepEqual(desk.phases(), ["running", "completed"]);

        yield* desk.pass("1 second");
        yield* desk.show(finished("run-1", run1At, { title: "Renamed while unsettled" }));
        yield* desk.pass("10 seconds");
        assert.deepEqual(desk.phases(), ["running", "completed"]);
      }),
  );

  it.effect(
    "republishes completed for latestRunId null when transitioning back through running",
    () =>
      Effect.gen(function* () {
        const desk = yield* atDesk({ holdPhoneAlerts: false });
        const firstAt = yield* DateTime.now;
        yield* desk.show(
          shell({
            status: "completed",
            latestRunId: null,
            latestRunCompletedAt: firstAt,
            updatedAt: firstAt,
          }),
        );
        yield* desk.pass("5 seconds");
        assert.deepEqual(desk.phases(), ["running", "completed"]);

        const runningAt = yield* DateTime.now;
        yield* desk.show(
          shell({
            status: "running",
            latestRunId: null,
            latestRunCompletedAt: firstAt,
            updatedAt: runningAt,
          }),
        );
        yield* desk.pass("1 second");
        assert.deepEqual(desk.phases(), ["running", "completed", "running"]);

        const secondAt = yield* DateTime.now;
        yield* desk.show(
          shell({
            status: "completed",
            latestRunId: null,
            latestRunCompletedAt: secondAt,
            updatedAt: secondAt,
          }),
        );
        yield* desk.pass("5 seconds");
        assert.deepEqual(desk.phases(), ["running", "completed", "running", "completed"]);
      }),
  );

  it.effect(
    "retains entry.resultAtMs alongside legacy unreadSinceMs when restoring pre-unreadResultTimes records",
    () =>
      Effect.gen(function* () {
        const sharedSecrets = yield* makeSharedSecrets();
        let run1At = yield* DateTime.now;
        let run2At = run1At;
        let visitedAt = run1At;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* atDesk({ sharedSecrets });
            run1At = yield* DateTime.now;
            yield* before.show(finished("run-1", run1At));
            yield* before.pass("10 seconds");
            visitedAt = yield* DateTime.now;
            yield* before.pass("20 seconds");

            run2At = yield* DateTime.now;
            yield* before.show(finished("run-2", run2At, { title: "Second" }));
            yield* before.pass("10 seconds");
            assert.deepEqual(before.phases(), ["running"]);
          }),
        );

        const saved = yield* sharedSecrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET);
        if (Option.isNone(saved)) assert.fail("Expected saved pending removals");
        const parsed = JSON.parse(new TextDecoder().decode(saved.value)) as {
          source: string;
          threads: ReadonlyArray<string>;
          heldCompletions?: Array<{
            unreadSinceMs?: number;
            dueMs?: number;
            resultAtMs?: number;
            state?: unknown;
            unreadResultTimes?: ReadonlyArray<number>;
          }>;
        };
        assert.lengthOf(parsed.heldCompletions ?? [], 1);
        const legacyEntry = parsed.heldCompletions![0]!;
        assert.isDefined(legacyEntry.unreadSinceMs);
        assert.isDefined(legacyEntry.dueMs);
        assert.isDefined(legacyEntry.resultAtMs);
        assert.isDefined(legacyEntry.state);
        delete legacyEntry.unreadResultTimes;
        yield* sharedSecrets.set(
          AGENT_ACTIVITY_PENDING_REMOVALS_SECRET,
          new TextEncoder().encode(JSON.stringify(parsed)),
        );

        const restartAt = yield* DateTime.now;
        const leases = yield* Ref.make<ReadonlyArray<ClientActivityLease>>([computer(restartAt)]);
        const after = yield* makeTestRelay({
          sharedSecrets,
          holdPhoneAlerts: true,
          leases,
        });
        yield* Ref.set(
          after.currentShell,
          shell({ latestRunId: RunId.make("run-3"), title: "Third", lastVisitedAt: visitedAt }),
        );
        yield* after.relay.start();
        yield* TestClock.adjust("1 second");
        yield* after.relay.drain;

        yield* TestClock.adjust("29 seconds");
        const run3At = yield* DateTime.now;
        yield* Ref.set(
          after.currentShell,
          finished("run-3", run3At, { title: "Third", lastVisitedAt: visitedAt }),
        );
        yield* after.relay.publishThread(THREAD_ID);

        // Must alert at T+150s (run-2 + 120s), not T+190s (run-3 + 120s).
        yield* TestClock.adjust("79 seconds");
        yield* after.relay.drain;
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          ["running"],
        );
        yield* TestClock.adjust("1 second");
        yield* after.relay.drain;
        assert.deepEqual(
          after.publications.map((publication) => publication.state?.phase ?? null),
          ["running", "completed"],
        );
        assert.equal(
          after.publications[1]?.state?.updatedAt,
          DateTime.formatIso(DateTime.add(run2At, { minutes: 2 })),
        );
      }),
  );

  it.effect(
    "refreshes persisted held deadline immediately when a standalone visit receipt arrives during confirmation",
    () =>
      Effect.gen(function* () {
        const desk = yield* atDesk();
        const run1At = yield* DateTime.now;
        yield* desk.show(finished("run-1", run1At));
        yield* desk.pass("45 seconds");
        const visitedAt = yield* DateTime.now;
        yield* desk.pass("15 seconds");

        const run2At = yield* DateTime.now;
        yield* desk.show(finished("run-2", run2At, { title: "Second" }));
        yield* desk.pass("1 second");

        yield* Ref.set(
          desk.currentShell,
          finished("run-2", run2At, { title: "Second", lastVisitedAt: visitedAt }),
        );
        yield* desk.send(visit(visitedAt));

        const saved = yield* desk.secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET);
        if (Option.isNone(saved)) assert.fail("Expected saved pending removals");
        const decoded = JSON.parse(new TextDecoder().decode(saved.value)) as {
          heldCompletions?: Array<{
            runId: string | null;
            dueMs?: number;
            unreadSinceMs?: number;
            unreadResultTimes?: ReadonlyArray<number>;
          }>;
        };
        assert.lengthOf(decoded.heldCompletions ?? [], 1);
        assert.equal(decoded.heldCompletions![0]!.runId, "run-2");
        assert.isUndefined(decoded.heldCompletions![0]!.dueMs);
        assert.isUndefined(decoded.heldCompletions![0]!.unreadSinceMs);
        assert.isUndefined(decoded.heldCompletions![0]!.unreadResultTimes);
      }),
  );

  it.effect(
    "recovers completed card when a subagent approval wake fails with 503 and clears before retry",
    () =>
      Effect.gen(function* () {
        const shells = yield* Ref.make(
          new Map<ThreadId, OrchestrationV2ThreadShell>([
            [THREAD_ID, shell({ latestRunId: RunId.make("run-1") })],
            [CHILD_THREAD_ID, waitingChild({ pendingRuntimeRequest: null })],
          ]),
        );
        const setShell = (next: OrchestrationV2ThreadShell) =>
          Ref.update(shells, (current) => new Map(current).set(next.id, next));
        const { relay, publications, httpAttempts } = yield* makeTestRelay({
          holdPhoneAlerts: false,
          readShell: (threadId) =>
            Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
          respond: (attempt) =>
            attempt === 3
              ? new Response("unavailable", { status: 503 })
              : Response.json({ ok: true, deliveries: [] }),
        });

        yield* relay.publishThread(THREAD_ID);
        const run1At = yield* DateTime.now;
        yield* setShell(finished("run-1", run1At));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.deepEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          ["running", "completed"],
        );

        // Attempt 3 fails with 503 while publishing waiting_for_approval for the parent.
        yield* setShell(waitingChild());
        yield* relay.publishThread(CHILD_THREAD_ID);
        assert.equal(httpAttempts.count, 3);
        assert.equal((yield* relay.readActivity())[0]?.phase, "waiting_for_approval");

        // Subagent approval clears before retry fires; parent returns to the same completed run-1.
        yield* setShell(waitingChild({ pendingRuntimeRequest: null }));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("10 seconds");
        yield* relay.drain;

        assert.isAtLeast(httpAttempts.count, 4);
        assert.equal((yield* relay.readActivity())[0]?.phase, "completed");
      }),
  );

  it.effect(
    "recovers completed card when a same-run background running wake fails with 503 and clears before retry",
    () =>
      Effect.gen(function* () {
        const { relay, currentShell, publications, httpAttempts } = yield* makeTestRelay({
          holdPhoneAlerts: false,
          respond: (attempt) =>
            attempt === 3
              ? new Response("unavailable", { status: 503 })
              : Response.json({ ok: true, deliveries: [] }),
        });

        yield* Ref.set(currentShell, shell({ latestRunId: RunId.make("run-1") }));
        yield* relay.publishThread(THREAD_ID);
        const run1At = yield* DateTime.now;
        yield* Ref.set(currentShell, finished("run-1", run1At));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.deepEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          ["running", "completed"],
        );

        // Same run enters background running state and attempt 3 returns 503.
        yield* Ref.set(currentShell, finished("run-1", run1At, inBackground));
        yield* relay.publishThread(THREAD_ID);
        assert.equal(httpAttempts.count, 3);
        assert.equal((yield* relay.readActivity())[0]?.phase, "running");

        // Background task finishes before retry; parent returns to the same completed run-1.
        yield* Ref.set(currentShell, finished("run-1", run1At));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("10 seconds");
        yield* relay.drain;

        assert.isAtLeast(httpAttempts.count, 4);
        assert.equal((yield* relay.readActivity())[0]?.phase, "completed");
      }),
  );

  it.effect(
    "recovers completed card when waiting_for_approval is deferred by shared transport cooldown and clears before it ends",
    () =>
      Effect.gen(function* () {
        const shells = yield* Ref.make(
          new Map<ThreadId, OrchestrationV2ThreadShell>([
            [THREAD_ID, shell({ latestRunId: RunId.make("run-1") })],
            [SECOND_THREAD_ID, shell({ id: SECOND_THREAD_ID, latestRunId: RunId.make("run-2") })],
            [CHILD_THREAD_ID, waitingChild({ pendingRuntimeRequest: null })],
          ]),
        );
        const setShell = (next: OrchestrationV2ThreadShell) =>
          Ref.update(shells, (current) => new Map(current).set(next.id, next));
        let failSecondThread = true;
        const { relay, publications, httpAttempts } = yield* makeTestRelay({
          holdPhoneAlerts: false,
          readShell: (threadId) =>
            Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
          respond: () => {
            if (failSecondThread && httpAttempts.count === 3) {
              return new Response("Gateway Timeout", { status: 504 });
            }
            return Response.json({ ok: true, deliveries: [] });
          },
        });

        yield* relay.publishThread(THREAD_ID);
        const run1At = yield* DateTime.now;
        yield* setShell(finished("run-1", run1At));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.deepEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          ["running", "completed"],
        );

        // Another thread triggers the shared transport cooldown (3s).
        yield* relay.publishThread(SECOND_THREAD_ID);
        assert.equal(httpAttempts.count, 3);
        failSecondThread = false;

        // During cooldown, parent enters waiting_for_approval (deferred by transport cooldown).
        yield* setShell(waitingChild());
        yield* relay.publishThread(CHILD_THREAD_ID);
        assert.equal(httpAttempts.count, 3);
        assert.equal(
          (yield* relay.readActivity()).find((row) => row.threadId === THREAD_ID)?.phase,
          "waiting_for_approval",
        );

        // Approval clears before cooldown expires; parent returns to the same completed run-1.
        yield* setShell(waitingChild({ pendingRuntimeRequest: null }));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("10 seconds");
        yield* relay.drain;

        assert.equal(
          (yield* relay.readActivity()).find((row) => row.threadId === THREAD_ID)?.phase,
          "completed",
        );
      }),
  );

  it.effect(
    "refreshes local completed card title on rename without waking and does not resurrect a cleared card",
    () =>
      Effect.gen(function* () {
        const desk = yield* atDesk({ holdPhoneAlerts: false });
        const run1At = yield* DateTime.now;
        yield* desk.show(finished("run-1", run1At));
        yield* desk.pass("5 seconds");
        assert.deepEqual(desk.phases(), ["running", "completed"]);

        const publishedCard = (yield* desk.relay.readActivity())[0];
        assert.equal(publishedCard?.phase, "completed");
        const originalUpdatedAt = publishedCard!.updatedAt;
        const wakeCountAfterComplete = desk.publications.length;

        // Unsettled rename refreshes local display metadata without waking or bumping updatedAt.
        yield* desk.pass("2 seconds");
        yield* desk.show(
          finished("run-1", run1At, { title: "Renamed", updatedAt: yield* DateTime.now }),
        );
        assert.equal(desk.publications.length, wakeCountAfterComplete);
        const renamedCard = (yield* desk.relay.readActivity())[0];
        assert.equal(renamedCard?.phase, "completed");
        assert.equal(renamedCard?.threadTitle, "Renamed");
        assert.equal(renamedCard?.updatedAt, originalUpdatedAt);

        // Settle and clear the card, then unsettle and rename: must not wake or resurrect it.
        const settledAt = yield* DateTime.now;
        yield* desk.show(
          finished("run-1", run1At, {
            title: "Renamed",
            settledOverride: "settled",
            settledAt,
            lastVisitedAt: null,
          }),
        );
        yield* desk.pass("5 seconds");
        assert.deepEqual(desk.phases(), ["running", "completed", null]);
        const wakeCountAfterClear = desk.publications.length;

        yield* desk.show(
          finished("run-1", run1At, {
            title: "Renamed after clear",
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
          }),
        );
        yield* desk.pass("10 seconds");
        assert.equal(desk.publications.length, wakeCountAfterClear);
        assert.deepEqual(yield* desk.relay.readActivity(), []);
      }),
  );

  it.effect(
    "recovers already-published completed card without re-holding or rewriting updatedAt when holdPhoneAlerts is enabled",
    () =>
      Effect.gen(function* () {
        const leases = yield* Ref.make<ReadonlyArray<ClientActivityLease>>([]);
        const shells = yield* Ref.make(
          new Map<ThreadId, OrchestrationV2ThreadShell>([
            [THREAD_ID, shell({ latestRunId: RunId.make("run-1") })],
            [CHILD_THREAD_ID, waitingChild({ pendingRuntimeRequest: null })],
          ]),
        );
        const setShell = (next: OrchestrationV2ThreadShell) =>
          Ref.update(shells, (current) => new Map(current).set(next.id, next));
        const { relay, publications, httpAttempts, secrets } = yield* makeTestRelay({
          holdPhoneAlerts: true,
          leases,
          readShell: (threadId) =>
            Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
          respond: (attempt) =>
            attempt === 3
              ? new Response("unavailable", { status: 503 })
              : Response.json({ ok: true, deliveries: [] }),
        });

        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("1 second");
        const run1At = yield* DateTime.now;
        yield* setShell(finished("run-1", run1At));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.deepEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          ["running", "completed"],
        );
        const originalUpdatedAt = (yield* relay.readActivity())[0]!.updatedAt;

        // User starts using computer, then same run enters subagent approval which fails with 503.
        yield* TestClock.adjust("2 seconds");
        yield* Ref.set(leases, [computer(yield* DateTime.now)]);
        yield* setShell(waitingChild());
        yield* relay.publishThread(CHILD_THREAD_ID);
        assert.equal(httpAttempts.count, 3);
        assert.equal((yield* relay.readActivity())[0]?.phase, "waiting_for_approval");

        // Approval clears before retry fires; parent returns to same completed run-1 with newer updatedAt.
        const recoveredAt = yield* DateTime.now;
        yield* setShell(waitingChild({ pendingRuntimeRequest: null }));
        yield* setShell(finished("run-1", run1At, { updatedAt: recoveredAt }));
        assert.notEqual(DateTime.formatIso(recoveredAt), originalUpdatedAt);
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("10 seconds");
        yield* relay.drain;

        assert.isAtLeast(httpAttempts.count, 4);
        const recoveredCard = (yield* relay.readActivity())[0];
        assert.equal(recoveredCard?.phase, "completed");
        assert.equal(recoveredCard?.updatedAt, originalUpdatedAt);
        assert.equal(publications.at(-1)?.state?.updatedAt, originalUpdatedAt);

        const saved = yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET);
        if (Option.isSome(saved)) {
          const decoded = JSON.parse(new TextDecoder().decode(saved.value)) as {
            heldCompletions?: ReadonlyArray<unknown>;
          };
          assert.isEmpty(decoded.heldCompletions ?? []);
        }
      }),
  );

  it.effect(
    "recovers official compatibility completed card after subagent approval 503 and rename",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.makeUnsafe(NOW).epochMilliseconds);
        const shells = yield* Ref.make(
          new Map<ThreadId, OrchestrationV2ThreadShell>([
            [THREAD_ID, shell({ latestRunId: RunId.make("run-1") })],
            [CHILD_THREAD_ID, waitingChild({ pendingRuntimeRequest: null })],
          ]),
        );
        const setShell = (next: OrchestrationV2ThreadShell) =>
          Ref.update(shells, (current) => new Map(current).set(next.id, next));
        const { relay, publications, httpAttempts } = yield* makeTestRelay({
          relayUrl: "https://relay.t3.codes/",
          holdPhoneAlerts: false,
          readShell: (threadId) =>
            Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
          respond: (attempt, url) =>
            url.endsWith("/wake")
              ? new Response(null, { status: 404 })
              : attempt === 4
                ? new Response("unavailable", { status: 503 })
                : Response.json({ ok: true, deliveries: [] }),
        });

        yield* relay.publishThread(THREAD_ID);
        assert.deepEqual(
          publications.map((p) => p.protocol),
          ["wake", "legacy"],
        );
        const run1At = yield* DateTime.now;
        yield* setShell(finished("run-1", run1At));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.deepEqual(
          publications.map((p) => ({ protocol: p.protocol, phase: p.state?.phase ?? null })),
          [
            { protocol: "wake", phase: "running" },
            { protocol: "legacy", phase: "running" },
            { protocol: "legacy", phase: "completed" },
          ],
        );
        const originalUpdatedAt = (yield* relay.readActivity())[0]!.updatedAt;

        // Legacy publish for subagent approval fails with 503.
        yield* TestClock.adjust("2 seconds");
        yield* setShell(waitingChild());
        yield* relay.publishThread(CHILD_THREAD_ID);
        assert.equal(httpAttempts.count, 4);
        assert.equal((yield* relay.readActivity())[0]?.phase, "waiting_for_approval");

        // Approval clears and parent renames with a newer updatedAt before retry fires.
        const recoveredAt = yield* DateTime.now;
        yield* setShell(waitingChild({ pendingRuntimeRequest: null }));
        yield* setShell(finished("run-1", run1At, { title: "Renamed", updatedAt: recoveredAt }));
        assert.notEqual(DateTime.formatIso(recoveredAt), originalUpdatedAt);
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("10 seconds");
        yield* relay.drain;

        assert.isAtLeast(httpAttempts.count, 5);
        assert.equal(publications.at(-1)?.protocol, "legacy");
        assert.equal(publications.at(-1)?.state?.phase, "completed");
        assert.equal(publications.at(-1)?.state?.threadTitle, "Renamed");
        assert.equal(publications.at(-1)?.state?.updatedAt, originalUpdatedAt);
        const recoveredCard = (yield* relay.readActivity())[0];
        assert.equal(recoveredCard?.phase, "completed");
        assert.equal(recoveredCard?.threadTitle, "Renamed");
        assert.equal(recoveredCard?.updatedAt, originalUpdatedAt);
      }),
  );

  it.effect(
    "recovers official compatibility completed card after same-run background running 503 and rename",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.makeUnsafe(NOW).epochMilliseconds);
        const { relay, currentShell, publications, httpAttempts } = yield* makeTestRelay({
          relayUrl: "https://relay.t3.codes/",
          holdPhoneAlerts: false,
          respond: (attempt, url) =>
            url.endsWith("/wake")
              ? new Response(null, { status: 404 })
              : attempt === 4
                ? new Response("unavailable", { status: 503 })
                : Response.json({ ok: true, deliveries: [] }),
        });

        yield* Ref.set(currentShell, shell({ latestRunId: RunId.make("run-1") }));
        yield* relay.publishThread(THREAD_ID);
        assert.deepEqual(
          publications.map((p) => p.protocol),
          ["wake", "legacy"],
        );
        const run1At = yield* DateTime.now;
        yield* Ref.set(currentShell, finished("run-1", run1At));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.deepEqual(
          publications.map((p) => ({ protocol: p.protocol, phase: p.state?.phase ?? null })),
          [
            { protocol: "wake", phase: "running" },
            { protocol: "legacy", phase: "running" },
            { protocol: "legacy", phase: "completed" },
          ],
        );
        const originalUpdatedAt = (yield* relay.readActivity())[0]!.updatedAt;

        // Legacy publish for same-run background running fails with 503.
        yield* TestClock.adjust("2 seconds");
        yield* Ref.set(currentShell, finished("run-1", run1At, inBackground));
        yield* relay.publishThread(THREAD_ID);
        assert.equal(httpAttempts.count, 4);
        assert.equal((yield* relay.readActivity())[0]?.phase, "running");

        // Background task finishes and parent renames with a newer updatedAt before retry fires.
        const recoveredAt = yield* DateTime.now;
        yield* Ref.set(
          currentShell,
          finished("run-1", run1At, { title: "Renamed", updatedAt: recoveredAt }),
        );
        assert.notEqual(DateTime.formatIso(recoveredAt), originalUpdatedAt);
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("10 seconds");
        yield* relay.drain;

        assert.isAtLeast(httpAttempts.count, 5);
        assert.equal(publications.at(-1)?.protocol, "legacy");
        assert.equal(publications.at(-1)?.state?.phase, "completed");
        assert.equal(publications.at(-1)?.state?.threadTitle, "Renamed");
        assert.equal(publications.at(-1)?.state?.updatedAt, originalUpdatedAt);
        const recoveredCard = (yield* relay.readActivity())[0];
        assert.equal(recoveredCard?.phase, "completed");
        assert.equal(recoveredCard?.threadTitle, "Renamed");
        assert.equal(recoveredCard?.updatedAt, originalUpdatedAt);
      }),
  );

  it.effect(
    "does not resurrect a cleared completed card after hourly official compatibility probe legacy null returns 503",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.makeUnsafe(NOW).epochMilliseconds);
        let probeNullFailed = false;
        const { relay, currentShell, publications } = yield* makeTestRelay({
          relayUrl: "https://relay.t3.codes/",
          holdPhoneAlerts: false,
          respond: (_attempt, url) => {
            if (url.endsWith("/wake")) {
              return new Response(null, { status: 404 });
            }
            const wakeCount = publications.filter((p) => p.protocol === "wake").length;
            if (wakeCount >= 2 && !probeNullFailed) {
              probeNullFailed = true;
              return new Response("unavailable", { status: 503 });
            }
            return Response.json({ ok: true, deliveries: [] });
          },
        });

        // Initial wake 404 enters the 1-hour official compatibility cooldown.
        yield* Ref.set(currentShell, shell({ latestRunId: RunId.make("run-1") }));
        yield* relay.publishThread(THREAD_ID);
        assert.deepEqual(
          publications.map((p) => ({ protocol: p.protocol, phase: p.state?.phase ?? null })),
          [
            { protocol: "wake", phase: "running" },
            { protocol: "legacy", phase: "running" },
          ],
        );

        // At minute 59, complete run-1 and publish completed via legacy.
        yield* TestClock.adjust("59 minutes");
        const run1At = yield* DateTime.now;
        yield* Ref.set(currentShell, finished("run-1", run1At));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(publications.at(-1)?.protocol, "legacy");
        assert.equal(publications.at(-1)?.state?.phase, "completed");

        // Settle the thread and clear the card via legacy null.
        const settledAt = yield* DateTime.now;
        yield* Ref.set(
          currentShell,
          finished("run-1", run1At, {
            settledOverride: "settled",
            settledAt,
            lastVisitedAt: null,
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(publications.at(-1)?.protocol, "legacy");
        assert.equal(publications.at(-1)?.state, null);

        // Unsettle and rename: must keep local activity empty without resurrecting the card.
        yield* Ref.set(
          currentShell,
          finished("run-1", run1At, {
            title: "Renamed after clear",
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        assert.deepEqual(yield* relay.readActivity(), []);

        const countBeforeProbe = publications.length;
        // Advance to minute 60 to trigger the hourly probe: wake 404 -> legacy null 503 -> retry 200.
        yield* TestClock.adjust("50 seconds");
        yield* relay.drain;
        assert.isTrue(probeNullFailed);
        yield* TestClock.adjust("10 seconds");
        yield* relay.drain;

        const afterProbe = publications.slice(countBeforeProbe);
        assert.deepEqual(
          afterProbe.filter((p) => p.state?.phase === "completed"),
          [],
        );
        assert.isAtLeast(
          afterProbe.filter((p) => p.protocol === "legacy" && p.state === null).length,
          2,
        );
        assert.deepEqual(yield* relay.readActivity(), []);
      }),
  );

  it.effect.each([
    { label: "first attempt succeeds", failApprovalOnce: false },
    { label: "approval fails with 503 then succeeds on retry", failApprovalOnce: true },
  ])(
    "recovers completed card immediately without rewriting updatedAt after same-run subagent approval ($label) with holdPhoneAlerts enabled",
    ({ failApprovalOnce }) =>
      Effect.gen(function* () {
        const leases = yield* Ref.make<ReadonlyArray<ClientActivityLease>>([]);
        const shells = yield* Ref.make(
          new Map<ThreadId, OrchestrationV2ThreadShell>([
            [THREAD_ID, shell({ latestRunId: RunId.make("run-1") })],
            [CHILD_THREAD_ID, waitingChild({ pendingRuntimeRequest: null })],
          ]),
        );
        const setShell = (next: OrchestrationV2ThreadShell) =>
          Ref.update(shells, (current) => new Map(current).set(next.id, next));
        const { relay, publications, secrets } = yield* makeTestRelay({
          holdPhoneAlerts: true,
          leases,
          readShell: (threadId) =>
            Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
          respond: (attempt) =>
            failApprovalOnce && attempt === 3
              ? new Response("unavailable", { status: 503 })
              : Response.json({ ok: true, deliveries: [] }),
        });

        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("1 second");
        const run1At = yield* DateTime.now;
        yield* setShell(finished("run-1", run1At));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.deepEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          ["running", "completed"],
        );
        const originalUpdatedAt = (yield* relay.readActivity())[0]!.updatedAt;

        // Computer becomes active, then same run enters subagent approval which succeeds (directly or on retry).
        yield* TestClock.adjust("2 seconds");
        yield* Ref.set(leases, [computer(yield* DateTime.now)]);
        yield* setShell(waitingChild());
        yield* relay.publishThread(CHILD_THREAD_ID);
        if (failApprovalOnce) {
          yield* TestClock.adjust("5 seconds");
          yield* relay.drain;
        }
        assert.equal((yield* relay.readActivity())[0]?.phase, "waiting_for_approval");
        const approvalPublications = publications.length;

        // Approval clears; parent returns to the same completed run-1 with a newer updatedAt.
        const recoveredAt = yield* DateTime.now;
        yield* setShell(waitingChild({ pendingRuntimeRequest: null }));
        yield* setShell(finished("run-1", run1At, { updatedAt: recoveredAt }));
        assert.notEqual(DateTime.formatIso(recoveredAt), originalUpdatedAt);
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("10 seconds");
        yield* relay.drain;

        assert.isAbove(publications.length, approvalPublications);
        assert.equal(publications.at(-1)?.state?.phase, "completed");
        assert.equal(publications.at(-1)?.state?.updatedAt, originalUpdatedAt);
        const recoveredCard = (yield* relay.readActivity())[0];
        assert.equal(recoveredCard?.phase, "completed");
        assert.equal(recoveredCard?.updatedAt, originalUpdatedAt);

        const saved = yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET);
        if (Option.isSome(saved)) {
          const decoded = JSON.parse(new TextDecoder().decode(saved.value)) as {
            heldCompletions?: ReadonlyArray<unknown>;
          };
          assert.isEmpty(decoded.heldCompletions ?? []);
        }
      }),
  );

  it.effect(
    "recovers official compatibility completed card immediately after same-run background running 503 then retry success with holdPhoneAlerts enabled",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.makeUnsafe(NOW).epochMilliseconds);
        const leases = yield* Ref.make<ReadonlyArray<ClientActivityLease>>([]);
        const { relay, currentShell, publications, secrets } = yield* makeTestRelay({
          relayUrl: "https://relay.t3.codes/",
          holdPhoneAlerts: true,
          leases,
          respond: (attempt, url) =>
            url.endsWith("/wake")
              ? new Response(null, { status: 404 })
              : attempt === 4
                ? new Response("unavailable", { status: 503 })
                : Response.json({ ok: true, deliveries: [] }),
        });

        yield* Ref.set(currentShell, shell({ latestRunId: RunId.make("run-1") }));
        yield* relay.publishThread(THREAD_ID);
        assert.deepEqual(
          publications.map((p) => p.protocol),
          ["wake", "legacy"],
        );
        yield* TestClock.adjust("1 second");
        const run1At = yield* DateTime.now;
        yield* Ref.set(currentShell, finished("run-1", run1At));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.deepEqual(
          publications.map((p) => ({ protocol: p.protocol, phase: p.state?.phase ?? null })),
          [
            { protocol: "wake", phase: "running" },
            { protocol: "legacy", phase: "running" },
            { protocol: "legacy", phase: "completed" },
          ],
        );
        const originalUpdatedAt = (yield* relay.readActivity())[0]!.updatedAt;

        // Computer becomes active, then same-run background running hits 503 and succeeds on retry.
        yield* TestClock.adjust("2 seconds");
        yield* Ref.set(leases, [computer(yield* DateTime.now)]);
        yield* Ref.set(currentShell, finished("run-1", run1At, inBackground));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal((yield* relay.readActivity())[0]?.phase, "running");
        const runningPublications = publications.length;

        // Background task finishes; parent returns to completed run-1 with a newer updatedAt.
        const recoveredAt = yield* DateTime.now;
        yield* Ref.set(currentShell, finished("run-1", run1At, { updatedAt: recoveredAt }));
        assert.notEqual(DateTime.formatIso(recoveredAt), originalUpdatedAt);
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("10 seconds");
        yield* relay.drain;

        assert.isAbove(publications.length, runningPublications);
        assert.equal(publications.at(-1)?.protocol, "legacy");
        assert.equal(publications.at(-1)?.state?.phase, "completed");
        assert.equal(publications.at(-1)?.state?.updatedAt, originalUpdatedAt);
        const recoveredCard = (yield* relay.readActivity())[0];
        assert.equal(recoveredCard?.phase, "completed");
        assert.equal(recoveredCard?.updatedAt, originalUpdatedAt);

        const saved = yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET);
        if (Option.isSome(saved)) {
          const decoded = JSON.parse(new TextDecoder().decode(saved.value)) as {
            heldCompletions?: ReadonlyArray<unknown>;
          };
          assert.isEmpty(decoded.heldCompletions ?? []);
        }
      }),
  );
});

it.effect(
  "backs off startup catch-up polling while linked publishing is disabled and wakes on requestCatchUp",
  () =>
    Effect.gen(function* () {
      const { relay, secrets, secretReads, catchUp, publications } = yield* makeTestRelay({
        catchUpThreads: [shell()],
      });
      yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("false"));
      yield* relay.start();
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.equal(publications.length, 0);

      // Advance past the ramp (5 s + 10 s + 20 s + 40 s) so the disabled loop settles at 60 s.
      for (const step of ["5 seconds", "10 seconds", "20 seconds", "40 seconds"] as const) {
        yield* TestClock.adjust(step);
        yield* relay.drain;
      }
      const readsAtBackoff = secretReads.length;
      yield* TestClock.adjust("50 seconds");
      yield* relay.drain;
      assert.equal(secretReads.length, readsAtBackoff);

      // Enabling publishing locally wakes the backed-off loop immediately via requestCatchUp.
      yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
      yield* relay.requestCatchUp();
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.equal(catchUp.activitySnapshotReads, 1);
      assert.equal(publications.length, 1);
    }),
);
