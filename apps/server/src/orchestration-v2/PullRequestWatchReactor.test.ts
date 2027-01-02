import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  IssueTrackerKind,
  MessageId,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type PullRequestComment,
  type PullRequestDetail,
  PullRequestOperationError,
  RunId,
  SourceControlProviderKind,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as AgentPullRequestEnds from "./AgentPullRequestEnds.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as PullRequestWatchReactor from "./PullRequestWatchReactor.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProjectionReplay from "../../testkit/ProjectionReplay.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by pull request watch tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerProjectionReplayTest = ProjectionReplay.layer.pipe(
  Layer.provide(
    Layer.merge(
      EventStore.layerFromOrchestrationEventStore.pipe(
        Layer.provide(RuntimeLayer.layerEventInfrastructure),
      ),
      ProjectionStore.layer,
    ),
  ),
  Layer.provide(layerDatabase),
);

const layerTest = Layer.mergeAll(
  ProviderReplayHarness.layerWithRegistry(
    { name: "pr-watch-reactor" },
    ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings: {
        providerInstances: {
          [modelSelection.instanceId]: { driver, enabled: true },
        },
      },
    },
  ),
  ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  layerProjectionReplayTest,
  AgentPullRequestEnds.layer,
).pipe(Layer.provide(NodeCrypto.layer));

const layerWatchSource = (
  overrides: Partial<PullRequestWatchReactor.PullRequestWatchSource["Service"]> = {},
) =>
  Layer.succeed(PullRequestWatchReactor.PullRequestWatchSource, {
    detail: () => Effect.die("unused PullRequestWatchSource.detail"),
    activity: () =>
      Effect.succeed({
        comments: [],
        commentCount: 0,
        commentsTruncated: false,
        reviewThreads: [],
        commits: [],
      }),
    threadComments: () => Effect.succeed({ comments: [], nextCursor: null, hasMore: false }),
    watchFingerprint: () => Effect.succeed(null),
    invalidate: () => Effect.void,
    changes: () => Stream.never,
    ...overrides,
  });

const watchedPullRequestDetail = (input: {
  readonly projectId: ProjectId;
  readonly number: number;
  readonly at: string;
}): PullRequestDetail => ({
  provider: SourceControlProviderKind.make("github"),
  capabilities: {
    diff: true,
    comment: true,
    actions: [],
    mergeMethods: [],
    search: false,
    checksAlwaysReport: true,
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
  },
  viewerPermissions: {
    actions: [],
    comment: true,
    resolve: true,
    verdicts: [],
    requestReviewers: false,
  },
  projectId: input.projectId,
  projectTitle: "Watch wake",
  workspaceRoot: "/workspace/watch",
  repository: "pingdotgg/t3code",
  number: input.number,
  title: "Watched pull request",
  body: "",
  url: `https://github.com/pingdotgg/t3code/pull/${input.number}`,
  author: { login: "agent-user", name: null, avatarUrl: null },
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  headBranch: "feature",
  headSha: "abc1234def",
  baseBranch: "main",
  createdAt: input.at,
  updatedAt: input.at,
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [{ name: "lint", status: "failure", description: null, url: null }],
  mergeCapabilities: { merge: true, squash: true, rebase: true },
  viewer: "agent-user",
});

const seedProject = (input: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly defaultModelSelection: ModelSelection | null;
  readonly createdAt: string;
}) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`seed:${input.projectId}`),
      aggregateKind: "project",
      aggregateId: input.projectId,
      occurredAt: input.createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: input.projectId,
        title: input.title,
        workspaceRoot: input.workspaceRoot,
        defaultModelSelection: input.defaultModelSelection,
        scripts: [],
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      },
    }),
  );

it.layer(layerTest)("PullRequestWatchReactor", (it) => {
  it.effect("links an issue, syncs its snapshot, and unlinks it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("runtime-issue-links");
      const projectId = ProjectId.make("issue-link-project");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("issue-link-create"),
        threadId,
        projectId,
        title: "Issue links",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = {
        tracker: IssueTrackerKind.make("github"),
        host: "GitHub.com",
        scope: "Pingdotgg/T3code",
        key: "42",
      };
      yield* orchestrator.dispatch({
        type: "thread.issue.link",
        commandId: CommandId.make("issue-link-1"),
        threadId,
        ...key,
        projectId,
        url: "https://github.com/pingdotgg/t3code/issues/42",
        displayKey: "#42",
        title: "Issue links",
        source: "manual",
      });
      // A second link of the same issue, spelled differently, is a no-op.
      yield* orchestrator.dispatch({
        type: "thread.issue.link",
        commandId: CommandId.make("issue-link-2"),
        threadId,
        ...key,
        host: "github.com",
        scope: "pingdotgg/t3code",
        projectId,
        url: "https://github.com/pingdotgg/t3code/issues/42",
        displayKey: "#42",
        title: "Issue links, renamed",
        source: "agent",
      });
      yield* worker.drain();
      const linked = yield* orchestrator.getThreadShell(threadId);
      assert.deepEqual(
        linked?.issues?.map(({ host, scope, key, source, title }) => ({
          host,
          scope,
          key,
          source,
          title,
        })),
        [
          {
            host: "github.com",
            scope: "Pingdotgg/T3code",
            key: "42",
            source: "manual",
            title: "Issue links",
          },
        ],
      );
      yield* orchestrator.dispatch({
        type: "thread.issue.unlink",
        commandId: CommandId.make("issue-unlink"),
        threadId,
        ...key,
      });
      yield* worker.drain();
      assert.deepEqual((yield* orchestrator.getThreadShell(threadId))?.issues, []);
      assert.deepEqual((yield* orchestrator.getThreadProjection(threadId)).thread.issues, []);
    }),
  );

  it.effect("starts, records, and stops a pull request watch", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const threadId = ThreadId.make("runtime-pull-request-watch");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-create"),
        threadId,
        projectId: ProjectId.make("pr-watch-project"),
        title: "Watch",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
      const url = "https://github.com/pingdotgg/t3code/pull/7";
      const watchOf = Effect.map(
        orchestrator.getThreadShell(threadId),
        (thread) => thread?.pullRequests?.[0]?.watch,
      );

      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-start"),
        threadId,
        ...key,
        watching: true,
        link: { url, source: "agent" },
      });
      assert.equal(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.source,
        "agent",
      );
      const started = yield* watchOf;
      assert.isDefined(started);
      if (started === undefined) return;

      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("pr-watch-legacy-relink"),
        threadId,
        linkedPullRequest: { projectId: ProjectId.make("pr-watch-project"), ...key, url },
      });
      assert.deepEqual(yield* watchOf, started);

      yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-again"),
        threadId,
        ...key,
        watching: true,
      });
      const requestedAt = DateTime.formatIso(yield* DateTime.now);
      assert.deepEqual(yield* watchOf, { ...started, requestedAt });

      // A read from before the repeated request does not drop it.
      const recorded = {
        ...started,
        headSha: "abc123",
        failedChecks: ["lint"],
        failedAttemptIds: ["7"],
        wakes: 1,
      };
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make("pr-watch-record"),
        threadId,
        ...key,
        startedAt: started.startedAt,
        watch: recorded,
      });
      assert.deepEqual(yield* watchOf, { ...recorded, requestedAt });
      assert.isTrue((yield* maintenance.rebuild).valid);
      assert.deepEqual(yield* watchOf, { ...recorded, requestedAt });

      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-stop"),
        threadId,
        ...key,
        watching: false,
      });
      const late = yield* orchestrator
        .dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make("pr-watch-late-record"),
          threadId,
          ...key,
          startedAt: started.startedAt,
          watch: { ...recorded, wakes: 2 },
          wake: {
            messageId: MessageId.make("pr-watch-late-wake"),
            text: "Update",
            notification: { source: { kind: "monitor" }, outcome: "updated", summary: "#7" },
          },
        })
        .pipe(Effect.flip);
      assert.equal(late._tag, "OrchestratorDispatchError");
      assert.isUndefined(yield* watchOf);
      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      assert.deepEqual(messages, []);

      // A client start sends no CI state, so the link's last sync seeds it.
      yield* orchestrator.dispatch({
        type: "thread.pull-request-link.sync",
        commandId: CommandId.make("pr-watch-ci-running"),
        threadId,
        ...key,
        snapshot: {
          state: "open",
          title: "Watched pull request",
          headBranch: "feature",
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: "2026-10-02T12:30:00.000Z",
          checksState: "pending",
        },
        stack: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-client-start"),
        threadId,
        ...key,
        watching: true,
      });
      assert.isTrue((yield* watchOf)?.checksPending);
      assert.deepEqual((yield* watchOf)?.failedAttemptIds, ["7"]);
    }),
  );

  it.effect("archiving ends watches, and an archived thread cannot start one", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-archive");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-archive-create"),
        threadId,
        projectId: ProjectId.make("pr-watch-archive-project"),
        title: "Archive watched PR",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const watch = {
        type: "thread.pull-request.watch" as const,
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 7,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/7", source: "agent" as const },
      };
      const watched = Effect.map(
        orchestrator.getThreadShell(threadId),
        (thread) => thread?.pullRequests?.[0]?.watch !== undefined,
      );
      yield* orchestrator.dispatch({
        ...watch,
        commandId: CommandId.make("pr-watch-archive-start"),
      });
      assert.isTrue(yield* watched);

      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("pr-watch-archive"),
        threadId,
      });
      assert.isFalse(yield* watched);
      const refused = yield* orchestrator
        .dispatch({ ...watch, commandId: CommandId.make("pr-watch-archive-restart") })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "OrchestratorDispatchError");

      yield* orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("pr-watch-unarchive"),
        threadId,
      });
      assert.isFalse(yield* watched);
    }),
  );

  it.effect("wakes once when a watched pull request merges, naming the merge commit", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-merged");
      const projectId = ProjectId.make("pr-watch-merged-project");
      yield* seedProject({
        projectId,
        title: "Watch merged",
        workspaceRoot: "/workspace/watch-merged",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-merged-create"),
        threadId,
        projectId,
        title: "Watch merged",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-merged-start"),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 15,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/15", source: "agent" },
      });
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: () =>
                Effect.succeed({
                  ...watchedPullRequestDetail({
                    projectId,
                    number: 15,
                    at: "2026-10-02T12:00:00.000Z",
                  }),
                  state: "merged" as const,
                  mergedAt: "2026-10-02T12:00:00.000Z",
                  mergeCommitSha: "3b2f958603a51d8c42c4ede02eee7b8cb310b2d9",
                  mergedBy: { login: "juliusmarminge", name: null, avatarUrl: null },
                }),
              activity: () =>
                Effect.succeed({
                  comments: [],
                  commentCount: 0,
                  commentsTruncated: false,
                  reviewThreads: [],
                  commits: [],
                }),
            }),
          ),
        ),
      );
      yield* reactor.sweep;
      yield* TestClock.adjust("10 minutes");
      yield* reactor.sweep;

      assert.isUndefined((yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch);
      const wakes = (yield* orchestrator.getThreadRecords(threadId, ["messages"])).messages.filter(
        (message) => message.notification != null,
      );
      assert.deepEqual(
        wakes.map((message) => message.notification?.summary),
        ["#15: merged, stopped watching"],
      );
      assert.include(wakes[0]!.text, "merged into main by juliusmarminge as 3b2f958");
    }),
  );

  it.effect.each([
    { name: "completed", status: "completed", wakes: ["#20: closed, stopped watching"] },
    {
      name: "tool",
      status: "completed",
      tool: true,
      wakes: ["#20: closed, stopped watching"],
    },
    {
      name: "failed-tool",
      status: "completed",
      tool: true,
      output: { isError: true, content: [{ type: "text", text: "PR #19 is already merged." }] },
      wakes: ["#19: merged, stopped watching", "#20: closed, stopped watching"],
    },
    {
      name: "failed",
      status: "failed",
      wakes: ["#19: merged, stopped watching", "#20: closed, stopped watching"],
    },
  ] as const)(
    "ends a watch without a wake when the thread's own agent merged it ($name)",
    ({ name: key, status: ended, wakes: expected, ...row }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make(`runtime-pull-request-watch-own-merge-${key}`);
        const projectId = ProjectId.make(`pr-watch-own-merge-${key}-project`);
        yield* seedProject({
          projectId,
          title: "Watch own merge",
          workspaceRoot: `/workspace/watch-own-merge-${key}`,
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`pr-watch-own-merge-${key}-create`),
          threadId,
          projectId,
          title: "Watch own merge",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        for (const number of [19, 20]) {
          yield* orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`pr-watch-own-merge-${key}-start-${number}`),
            threadId,
            host: "github.com",
            repository: "pingdotgg/t3code",
            number,
            watching: true,
            link: { url: `https://github.com/pingdotgg/t3code/pull/${number}`, source: "agent" },
          });
        }

        const states = new Map<number, PullRequestDetail["state"]>([
          [19, "open"],
          [20, "open"],
        ]);
        const detailReads = yield* Queue.unbounded<number>();
        const agentRead = yield* Deferred.make<void>();
        const agentEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>({ replay: 16 });
        const host = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          layerWatchSource({
            detail: (input) =>
              Effect.sync(() => states.get(input.number)!).pipe(
                Effect.tap(() => Queue.offer(detailReads, input.number)),
                Effect.tap((state) => (state === "open" ? Effect.sleep("1 second") : Effect.void)),
                Effect.map((state) => ({
                  ...watchedPullRequestDetail({
                    projectId,
                    number: input.number,
                    at: "2026-10-02T12:00:00.000Z",
                  }),
                  state,
                })),
              ),
            watchFingerprint: () => Effect.succeed({ status: "steady", remarks: "" }),
          }),
          Layer.succeed(Orchestrator.OrchestratorV2, {
            ...orchestrator,
            streamDomainEvents: Stream.fromPubSub(agentEvents),
          }),
          Layer.effect(
            ProjectionStore.ProjectionStoreV2,
            Effect.map(ProjectionStore.ProjectionStoreV2, (store) => ({
              ...store,
              getThreadsWithPullRequests: (
                thread?: ThreadId,
                options?: { readonly includeArchived?: boolean; readonly watchedOnly?: boolean },
              ) =>
                store
                  .getThreadsWithPullRequests(thread, options)
                  .pipe(
                    Effect.tap(() =>
                      thread === undefined ? Effect.void : Deferred.succeed(agentRead, undefined),
                    ),
                  ),
            })),
          ),
        );
        const runId = RunId.make(`run:${threadId}:1`);
        const command = (status: "running" | typeof ended) =>
          Effect.map(DateTime.now, (at): OrchestrationV2DomainEvent => ({
            type: "turn-item.updated",
            id: EventId.make(`event:${threadId}:merge-${status}`),
            threadId,
            runId,
            occurredAt: at,
            payload: {
              id: TurnItemId.make(`item:${threadId}:merge`),
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status,
              title: null,
              startedAt: at,
              completedAt: status === "completed" ? at : null,
              updatedAt: at,
              ...("tool" in row
                ? {
                    type: "dynamic_tool" as const,
                    toolName: "mcp__t3-code__pull_request_merge",
                    input: { number: 19, expectedHeadSha: "abc1234" },
                    ...("output" in row && status !== "running" ? { output: row.output } : {}),
                  }
                : { type: "command_execution" as const, input: "gh pr merge 19 --squash" }),
            },
          }));
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* reactor.start();
        yield* Queue.take(detailReads);
        yield* Queue.take(detailReads);

        yield* PubSub.publish(agentEvents, yield* command("running"));
        states.set(19, "merged");
        states.set(20, "closed");
        yield* PubSub.publish(agentEvents, yield* command(ended));
        yield* Deferred.await(agentRead);
        yield* TestClock.adjust("1 second");
        yield* Queue.take(detailReads);
        yield* Queue.take(detailReads);
        yield* reactor.sweep;
        yield* worker.drain();
        const thread = yield* orchestrator.getThreadShell(threadId);
        assert.isTrue(thread?.pullRequests?.every((link) => link.watch === undefined));
        const wakes = (yield* orchestrator.getThreadRecords(threadId, [
          "messages",
        ])).messages.flatMap((message) => message.notification?.summary ?? []);
        assert.sameMembers(wakes, [...expected]);
      }),
  );

  it.effect("baselines a new watch across restarts and reports later changes", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-told");
      const projectId = ProjectId.make("pr-watch-told-project");
      yield* seedProject({
        projectId,
        title: "Watch told",
        workspaceRoot: "/workspace/watch-told",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-told-create"),
        threadId,
        projectId,
        title: "Watch told",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const watch = (on: boolean, id: string) =>
        orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`pr-watch-told-${id}`),
          threadId,
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 12,
          watching: on,
          link: { url: "https://github.com/pingdotgg/t3code/pull/12", source: "agent" },
        });
      yield* watch(true, "start");

      let headSha = "ad70160aaa";
      const host = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        layerWatchSource({
          detail: () =>
            Effect.sync(() => ({
              ...watchedPullRequestDetail({
                projectId,
                number: 12,
                at: "2026-10-02T12:00:00.000Z",
              }),
              headSha,
              checks: ["lint", "test"].map((name) => ({
                name,
                status: "success" as const,
                description: null,
                url: null,
                required: true,
              })),
            })),
          activity: () =>
            Effect.succeed({
              comments: [],
              commentCount: 0,
              commentsTruncated: false,
              reviewThreads: [],
              commits: [],
            }),
        }),
      );
      const summaries = Effect.map(
        orchestrator.getThreadRecords(threadId, ["messages"]),
        ({ messages }) => messages.flatMap((message) => message.notification?.summary ?? []),
      );

      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
      yield* reactor.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, []);
      const baseline = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.equal(baseline?.headSha, headSha);
      assert.isTrue(baseline?.passed);
      assert.deepEqual(baseline?.passedChecks, ["lint", "test"]);
      yield* TestClock.adjust("10 minutes");
      yield* reactor.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, []);

      const restarted = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, []);

      headSha = "bbbbbbbbbb";
      yield* TestClock.adjust("10 minutes");
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, ["#12: checks passed"]);

      yield* watch(false, "stop");
      yield* watch(true, "again");
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, ["#12: checks passed"]);

      headSha = "cccccccccc";
      yield* TestClock.adjust("10 minutes");
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, ["#12: checks passed", "#12: checks passed"]);
      yield* watch(false, "end");
    }),
  );

  it.effect.each(["pending", "action-required"] as const)("recovers %s watches", (initialStatus) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make(`runtime-pull-request-watch-owed-${initialStatus}`);
      const projectId = ProjectId.make(`pr-watch-owed-project-${initialStatus}`);
      yield* seedProject({
        projectId,
        title: "Watch owed",
        workspaceRoot: "/workspace/watch-owed",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`pr-watch-owed-create-${initialStatus}`),
        threadId,
        projectId,
        title: "Watch owed",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const watch = (on: boolean, id: string) =>
        orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`pr-watch-owed-${initialStatus}-${id}`),
          threadId,
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 12,
          watching: on,
          link: { url: "https://github.com/pingdotgg/t3code/pull/12", source: "agent" },
        });
      yield* watch(true, "start");

      let remainingStatus: "pending" | "action-required" | "success" = initialStatus;
      const approval = initialStatus === "action-required";
      const runUrl = "https://github.com/pingdotgg/t3code/actions/runs/123";
      const host = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        layerWatchSource({
          // GitHub's check rollup can stay unchanged while gated workflows have no jobs.
          watchFingerprint: () => Effect.succeed({ status: "unchanged", remarks: "" }),
          detail: () =>
            Effect.sync(() => ({
              ...watchedPullRequestDetail({
                projectId,
                number: 12,
                at: "2026-10-02T12:00:00.000Z",
              }),
              headSha: "ad70160aaa",
              checks: ["lint", "test"].map((name) => ({
                name,
                status: name === "test" ? remainingStatus : ("success" as const),
                description: null,
                url: name === "test" ? `${runUrl}/job/7` : null,
                required: name === "lint",
              })),
            })),
          activity: () =>
            Effect.succeed({
              comments: [],
              commentCount: 0,
              commentsTruncated: false,
              reviewThreads: [],
              commits: [],
            }),
        }),
      );
      const summaries = Effect.map(
        orchestrator.getThreadRecords(threadId, ["messages"]),
        ({ messages }) => messages.flatMap((message) => message.notification?.summary ?? []),
      );

      const initial = approval ? ["#12: checks await approval"] : [];
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
      yield* reactor.sweep;
      yield* worker.drain();
      yield* TestClock.adjust("10 minutes");
      yield* reactor.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, initial);

      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.[
          approval ? "awaitingApproval" : "owedChecks"
        ],
        approval ? [runUrl] : ["test"],
      );
      // The fresh reactor reloads the nonempty obligation from the persisted watch.
      const restarted = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, initial);

      // A new watch on the same pull request knows what the last one told, and that its checks
      // were still running. A finished answer may be an older head's, so it reads again.
      yield* watch(false, "stop");
      yield* watch(true, "again");
      assert.strictEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.checksPending,
        approval ? undefined : true,
      );
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, initial);

      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.[
          approval ? "awaitingApproval" : "owedChecks"
        ],
        approval ? [runUrl] : ["test"],
      );
      remainingStatus = "success";
      yield* TestClock.adjust("10 minutes");
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, [...initial, "#12: checks passed"]);
      yield* TestClock.adjust("10 minutes");
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, [...initial, "#12: checks passed"]);
      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.owedChecks,
        [],
      );
      yield* watch(false, "end");
    }),
  );

  // regression: #23701 a head no check runs on never woke the watch
  it.effect(
    "reads a watched pull request when the host reports a change or the agent pushes, and wakes once per change",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("runtime-pull-request-watch-host-event");
        const projectId = ProjectId.make("pr-watch-host-event-project");
        yield* seedProject({
          projectId,
          title: "Watch host events",
          workspaceRoot: "/workspace/watch-host-event",
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("pr-watch-host-event-create"),
          threadId,
          projectId,
          title: "Watch host events",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const key = { host: "github.com", repository: "pingdotgg/t3code", number: 15 };
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("pr-watch-host-event-start"),
          threadId,
          ...key,
          watching: true,
          link: { url: "https://github.com/pingdotgg/t3code/pull/15", source: "agent" },
        });

        let checks: PullRequestDetail["checks"] = [
          { name: "lint", status: "pending", description: null, url: null, required: true },
        ];
        let headSha = "aaaaaaaaaa";
        let status = "pending";
        const events = yield* Queue.unbounded<void>();
        const following = yield* Deferred.make<void>();
        const detailReads = yield* Queue.unbounded<void>();
        const host = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          layerWatchSource({
            detail: () =>
              Queue.offer(detailReads, undefined).pipe(
                Effect.as({
                  ...watchedPullRequestDetail({
                    projectId,
                    number: 15,
                    at: "2026-10-02T12:00:00.000Z",
                  }),
                  headSha,
                  checks,
                }),
              ),
            activity: () =>
              Effect.succeed({
                comments: [],
                commentCount: 0,
                commentsTruncated: false,
                reviewThreads: [],
                commits: [],
              }),
            watchFingerprint: () => Effect.succeed({ status, remarks: "", checksTruncated: true }),
            invalidate: () => Effect.void,
            changes: () =>
              Stream.fromEffectDrain(Deferred.succeed(following, undefined)).pipe(
                Stream.concat(Stream.fromQueue(events)),
              ),
          }),
        );
        const wakes = Effect.map(
          orchestrator.getThreadRecords(threadId, ["messages"]),
          ({ messages }) =>
            messages.filter(
              (message) => message.notification !== undefined && message.notification !== null,
            ),
        );
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* reactor.start();
        // The feed starts after the first sweep has read the pull request.
        yield* Deferred.await(following);
        yield* Queue.take(detailReads);

        const lint = {
          name: "lint",
          status: "failure" as const,
          description: null,
          required: true,
        };
        checks = [{ ...lint, attemptId: "CR_7", url: null }];
        status = "failed";
        yield* Queue.offer(events, undefined);
        // The clock never moves, so no sweep can be the one that reads the failure.
        yield* Queue.take(detailReads);
        // Another change forces a read, but the watch already knows about the failure.
        status = "failed and another check passed";
        yield* Queue.offer(events, undefined);
        yield* Queue.take(detailReads);
        // A sweep waits for the change read in flight.
        yield* reactor.sweep;
        yield* worker.drain();
        const woken = yield* wakes;
        assert.lengthOf(woken, 1);
        assert.include(woken[0]!.notification?.summary ?? "", "failed");

        // A failed retry outside the first page leaves the fingerprint unchanged.
        checks = [{ ...lint, attemptId: "CR_8", url: null }];
        yield* TestClock.adjust("12 minutes");
        yield* reactor.sweep;
        yield* worker.drain();
        assert.equal(yield* Queue.size(detailReads), 1);
        assert.lengthOf(yield* wakes, 2);

        // The push triggers an immediate read, but the host still serves the previous
        // commit and now reports its checks passing.
        yield* Queue.clear(detailReads);
        checks = [
          { name: "lint", status: "success", description: null, url: null, required: true },
        ];
        const push = (id: string) =>
          orchestrator.dispatch({
            type: "thread.pull-request-watch.checks-reopen",
            commandId: CommandId.make(id),
            threadId,
            afterPush: true,
          });
        yield* push("pr-watch-host-event-push");
        yield* Queue.take(detailReads);
        // The second push still needs protection after the first one's grace expires.
        yield* TestClock.adjust("25 seconds");
        yield* push("pr-watch-second-push");
        yield* TestClock.adjust("6 seconds");
        yield* reactor.sweep;
        const watch = Effect.map(
          orchestrator.getThreadShell(threadId),
          (thread) => thread?.pullRequests?.[0]?.watch,
        );
        assert.isUndefined((yield* watch)?.checksPending);
        assert.lengthOf(yield* wakes, 2);

        headSha = "bbbbbbbbbb";
        checks = [
          { name: "lint", status: "pending", description: null, url: null, required: true },
        ];
        yield* reactor.sweep;
        assert.equal((yield* watch)?.headSha, headSha);
        assert.isTrue((yield* watch)?.checksPending);

        // A push to another branch will never change this pull request's head.
        yield* push("pr-watch-other-branch");
        checks = [
          { name: "lint", status: "success", description: null, url: null, required: true },
        ];
        yield* TestClock.adjust("2 minutes");
        yield* reactor.sweep;
        assert.isFalse((yield* watch)?.checksPending);

        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("pr-watch-host-event-end"),
          threadId,
          ...key,
          watching: false,
        });
      }),
  );

  const wakeCases = ["single page", "page failure", "top-level truncated"];
  it.effect.each(wakeCases)("wakes a watched thread once: %s", (mode) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make(`runtime-pull-request-watch-wake-${mode}`);
      const projectId = ProjectId.make(`pr-watch-wake-project-${mode}`);
      yield* seedProject({
        projectId,
        title: "Watch wake",
        workspaceRoot: "/workspace/watch",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`pr-watch-wake-create-${mode}`),
        threadId,
        projectId,
        title: "Watch wake",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
      const url = "https://github.com/pingdotgg/t3code/pull/7";
      yield* orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make(`pr-watch-wake-link-${mode}`),
        threadId,
        ...key,
        url,
        source: "agent",
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`pr-watch-wake-start-${mode}`),
        threadId,
        ...key,
        watching: true,
      });

      const at = "2026-10-02T12:00:00.000Z";
      const detail = watchedPullRequestDetail({ projectId, number: key.number, at });
      const initialWatch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.isDefined(initialWatch);
      const remarkAt = (seconds: number) =>
        DateTime.formatIso(
          DateTime.makeUnsafe(Date.parse(initialWatch.remarksThrough) + seconds * 1_000),
        );
      const remark: PullRequestComment = {
        id: "review-1",
        kind: "review-comment",
        author: { login: "reviewer", name: null, avatarUrl: null },
        body: "One more thing.",
        createdAt: remarkAt(3),
        url: null,
        path: "src/index.ts",
        reviewState: null,
      };
      const firstTen = Array.from({ length: 10 }, (_, index) => ({
        ...remark,
        id: `old-${index}`,
        createdAt: "1900-01-01T00:00:00.000Z",
      }));
      const eleventh = {
        ...remark,
        id: "reply-11",
        body: "Eleventh reply.",
        createdAt: remarkAt(1),
      };
      const twelfth = {
        ...remark,
        id: "reply-12",
        body: "Twelfth reply.",
        createdAt: remarkAt(2),
      };
      const incomplete = mode !== "single page" && mode !== "paginated" && mode !== "hidden reply";
      const overflow = mode === "top-level truncated";
      const cursors: Array<string | null> = [];
      let recovering = false;
      let pagesRead = 0;
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: () => Effect.succeed(detail),
              activity: (ref, read) => {
                if (overflow && ref.projectId === projectId) {
                  cursors.push(typeof read === "object" ? read.commentsAfter : null);
                }
                if (typeof read === "object") {
                  if (ref.projectId === projectId && cursors.length === 3) {
                    return Effect.fail(
                      new PullRequestOperationError({
                        operation: "activity",
                        detail: "Page unavailable",
                      }),
                    );
                  }
                  const middle = read.commentsAfter === "1000";
                  const last = {
                    ...remark,
                    id: "last",
                    body: "Last page.",
                    createdAt: eleventh.createdAt,
                  };
                  return Effect.succeed({
                    comments: [middle ? remark : last],
                    commentCount: 1,
                    commentsTruncated: middle || !recovering,
                    reviewThreadsTruncated: false,
                    ...((middle || !recovering) && {
                      nextRemarks: { commentsAfter: middle ? "2000" : "1000", reviewsAfter: null },
                    }),
                    reviewThreads: [],
                    commits: [],
                  });
                }
                return Effect.succeed({
                  comments:
                    mode === "single page"
                      ? [remark]
                      : overflow
                        ? Array.from({ length: 1_000 }, (_, index) => ({
                            ...firstTen[0]!,
                            id: String(index),
                          }))
                        : [...firstTen, { ...remark, kind: "issue-comment" }],
                  commentCount: mode === "single page" ? 1 : 13,
                  commentsTruncated: mode !== "single page",
                  ...(overflow
                    ? {
                        remarksReadAt: Date.parse(remark.createdAt),
                        nextRemarks: { commentsAfter: "1000", reviewsAfter: null },
                      }
                    : {}),
                  reviewThreadsTruncated: mode === "thread list truncated" && !recovering,
                  reviewThreads:
                    mode === "single page"
                      ? []
                      : [
                          {
                            id: "review-thread",
                            path: "src/index.ts",
                            line: 1,
                            side: "right",
                            isResolved: false,
                            isOutdated: false,
                            comments: firstTen,
                            commentCount: mode === "hidden reply" ? 13 : 12,
                            nextCommentsCursor: "after-10",
                          },
                        ],
                  commits: [],
                });
              },
              threadComments: (input) => {
                pagesRead += 1;
                assert.equal(input.threadId, "review-thread");
                if (input.cursor === "after-10") {
                  return Effect.succeed({ comments: [eleventh], nextCursor: "after-11" });
                }
                assert.equal(input.cursor, "after-11");
                if (!recovering && mode === "page failure") {
                  return Effect.fail(
                    new PullRequestOperationError({
                      operation: "threadComments",
                      detail: "Page unavailable",
                    }),
                  );
                }
                if (!recovering && mode === "repeated cursor") {
                  return Effect.succeed({ comments: [eleventh], nextCursor: "after-11" });
                }
                if (!recovering && mode === "missing comments") {
                  return Effect.succeed({ comments: [], nextCursor: null });
                }
                return Effect.succeed({
                  comments: [eleventh, twelfth],
                  nextCursor: null,
                  ...(mode === "hidden reply" ? { hiddenCount: 1 } : {}),
                });
              },
            }),
          ),
        ),
      );
      if (overflow) {
        // The watch clock is behind the host. A failed continuation retries, a cycle restarts.
        for (const expected of [null, "1000", "2000"]) {
          yield* reactor.sweep;
          assert.equal(cursors.at(-1), expected);
        }
      }
      if (incomplete) {
        yield* reactor.sweep;
        const held = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
        assert.equal(held?.remarksThrough, initialWatch?.remarksThrough);
        assert.deepEqual(held?.remarkIds, initialWatch?.remarkIds);
        assert.deepEqual(held?.failedChecks, ["lint"]);
        const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
        assert.deepEqual(messages, []);
        yield* TestClock.adjust("1 millis");
        recovering = true;
      }
      yield* reactor.sweep;
      if (overflow) {
        yield* reactor.sweep;
        yield* reactor.sweep;
      }
      const pagesBefore = pagesRead;
      yield* reactor.sweep;
      assert.equal(pagesRead, pagesBefore);
      if (overflow) {
        assert.deepEqual(cursors, [null, "1000", "2000", "2000", null, "1000", "2000"]);
      }

      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      assert.deepEqual(
        messages.flatMap((message) =>
          message.notification === undefined ? [] : [message.notification.summary],
        ),
        ["#7: new comments"],
      );
      if (mode !== "single page") {
        const wake = messages.at(-1);
        assert.include(wake?.text ?? "", overflow ? "4 new comments" : "3 new comments");
        if (overflow) assert.include(wake?.text ?? "", "Last page.");
        assert.include(wake?.text ?? "", "Eleventh reply.");
        assert.include(wake?.text ?? "", "Twelfth reply.");
      }
      const watch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.equal(watch?.remarksThrough, remark.createdAt);
      assert.deepEqual(watch?.remarkIds, [remark.id]);
      assert.deepEqual(
        { headSha: watch?.headSha, failedChecks: watch?.failedChecks, wakes: watch?.wakes },
        { headSha: "abc1234def", failedChecks: ["lint"], wakes: 1 },
      );
    }),
  );

  const createWatchedThread = Effect.fnUntraced(function* (name: string, reopened = false) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make(`pr-wake-${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`${threadId}-create`),
      threadId,
      projectId: ProjectId.make(`${threadId}-project`),
      title: "Watch wake",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: process.cwd(),
    });
    const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
    yield* orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make(`${threadId}-watch`),
      threadId,
      ...key,
      watching: true,
      link: { url: "https://github.com/pingdotgg/t3code/pull/7", source: "agent" },
    });
    let watch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
    assert.isDefined(watch);
    const snapshotSyncedAt = reopened
      ? DateTime.formatIso(yield* DateTime.now)
      : "2026-10-02T12:00:00.000Z";
    if (reopened) {
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make(`${threadId}-end-watch`),
        threadId,
        ...key,
        startedAt: watch.startedAt,
        watch: null,
      });
      yield* TestClock.adjust("1 millis");
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`${threadId}-rewatch`),
        threadId,
        ...key,
        watching: true,
      });
      watch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.isDefined(watch);
    }
    return { threadId, key, watch, snapshotSyncedAt };
  });

  // regression: #68065 one slow host held the wakes of every other thread until the pass ended
  it.effect("wakes a thread while another thread's pull request is still being read", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const merged = yield* createWatchedThread("read-merged");
      const slow = yield* createWatchedThread("read-slow");
      const slowRead = yield* Deferred.make<void>();
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: ({ projectId, number }) => {
                const detail = watchedPullRequestDetail({
                  projectId,
                  number,
                  at: "2026-10-02T12:00:00.000Z",
                });
                return projectId === `${slow.threadId}-project`
                  ? Deferred.succeed(slowRead, undefined).pipe(
                      Effect.andThen(Effect.sleep("5 minutes")),
                      Effect.as(detail),
                    )
                  : Effect.succeed({ ...detail, state: "merged" as const });
              },
            }),
          ),
        ),
      );
      const wakes = Effect.map(
        orchestrator.getThreadRecords(merged.threadId, ["messages"]),
        ({ messages }) => messages.flatMap((message) => message.notification?.summary ?? []),
      );
      const sweep = yield* Effect.forkChild(reactor.sweep);
      yield* Deferred.await(slowRead);
      yield* TestClock.adjust("1 minute");
      const duringSlowRead = yield* wakes;
      yield* TestClock.adjust("5 minutes");
      yield* Fiber.join(sweep);

      assert.deepEqual(yield* wakes, ["#7: merged, stopped watching"]);
      assert.deepEqual(duringSlowRead, ["#7: merged, stopped watching"]);
    }),
  );

  it.effect("wakes a thread once for all its pull requests, after the slowest read", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId, key } = yield* createWatchedThread("read-both");
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`${threadId}-watch-second`),
        threadId,
        ...key,
        number: 8,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/8", source: "agent" },
      });
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: ({ projectId, number }) =>
                Effect.succeed({
                  ...watchedPullRequestDetail({
                    projectId,
                    number,
                    at: "2026-10-02T12:00:00.000Z",
                  }),
                  state: "merged" as const,
                }).pipe(Effect.delay(number === 8 ? "5 minutes" : 0)),
            }),
          ),
        ),
      );
      const sweep = yield* Effect.forkChild(reactor.sweep);
      yield* TestClock.adjust("6 minutes");
      yield* Fiber.join(sweep);

      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      const wakes = messages.filter((message) => message.notification !== undefined);
      assert.lengthOf(wakes, 1);
      assert.include(wakes[0]?.text ?? "", "/pull/7");
      assert.include(wakes[0]?.text ?? "", "/pull/8");
    }),
  );

  it.effect("batches approvals and failures separately per watched head", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId, key } = yield* createWatchedThread("approval-batches");
      let headSha = "aaaaaaaaaa";
      let checks: PullRequestDetail["checks"] = [];
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              watchFingerprint: () =>
                Effect.succeed({ status: JSON.stringify([headSha, checks]), remarks: "" }),
              detail: () =>
                Effect.sync(() => ({
                  ...watchedPullRequestDetail({
                    projectId: ProjectId.make(`${threadId}-project`),
                    number: key.number,
                    at: "2026-10-02T12:00:00.000Z",
                  }),
                  headSha,
                  checks,
                })),
            }),
          ),
        ),
      );
      const approval = (name: string) => ({
        name,
        status: "action-required" as const,
        description: null,
        url: null,
      });
      // Keep the first notification active while the next two arrive in separate sweeps.
      checks = [approval("Build")];
      yield* reactor.sweep;
      checks = [approval("Test")];
      yield* reactor.sweep;
      checks = [approval("Test"), approval("Preview")];
      yield* reactor.sweep;
      const notices = Effect.map(
        orchestrator.getThreadRecords(threadId, ["runs", "messages"]),
        ({ runs, messages }) =>
          runs.map((run) => ({
            status: run.status,
            text: messages.find((message) => message.id === run.userMessageId)?.text ?? "",
          })),
      );
      const pending = yield* notices;
      assert.deepEqual(
        pending.map((notice) => notice.status),
        ["starting", "queued"],
      );
      assert.include(pending[0]!.text, "Build");
      assert.notInclude(pending[0]!.text, "Preview");
      assert.include(pending[1]!.text, "Test");
      assert.include(pending[1]!.text, "Preview");
      assert.notInclude(pending[1]!.text, "Build");

      checks = Array.from({ length: 28 }, (_, index) => approval(`Job ${index}`));
      yield* reactor.sweep;
      const batched = yield* notices;
      assert.lengthOf(batched, 2);
      assert.include(batched[1]!.text, "and 20 more");

      headSha = "bbbbbbbbbb";
      checks = [approval("Deploy")];
      yield* reactor.sweep;
      const pushed = yield* notices;
      assert.lengthOf(pushed, 3);
      assert.include(pushed[2]!.text, "Deploy");
      assert.notInclude(pushed[2]!.text, "Preview");

      const failure = (name: string, attemptId: string) => ({
        name,
        status: "failure" as const,
        description: null,
        attemptId,
        url: `https://github.com/o/r/actions/runs/1/job/${attemptId}`,
      });
      const pendingJob = { ...approval("Deploy"), status: "pending" as const };
      checks = [failure("Lint", "1"), pendingJob];
      yield* reactor.sweep;
      checks = [failure("Lint", "1"), failure("Test", "2"), pendingJob];
      yield* reactor.sweep;
      const red = yield* notices;
      assert.lengthOf(red, 4);
      assert.deepEqual(red.slice(0, 3), pushed);
      assert.include(red[3]!.text, "/job/1");
      assert.include(red[3]!.text, "/job/2");

      const others = [
        { ...approval("Lint"), status: "failure" as const, url: "https://ci.example/lint" },
        ...Array.from({ length: 9 }, (_, i) => failure(`Job ${i}`, String(60 + i))),
      ];
      checks = [...others, failure("Lint", "3"), failure("Test", "2"), pendingJob];
      yield* reactor.sweep;
      checks = [...others, failure("Lint", "4"), failure("Test", "2"), pendingJob];
      yield* reactor.sweep;
      // The final read must keep the recent retry above the cutoff even in host order.
      checks = [...others, failure("Lint", "4"), { ...pendingJob, status: "success" }];
      yield* reactor.sweep;
      const retried = yield* notices;
      assert.lengthOf(retried, 4);
      assert.include(retried[3]!.text, "1 passed, 11 still failing");
      assert.include(retried[3]!.text, "/job/4");
      assert.include(retried[3]!.text, "/job/68");
      assert.notInclude(retried[3]!.text, "https://ci.example/lint");
      assert.include(retried[3]!.text, "and 1 more");
      assert.notInclude(retried[3]!.text, "/job/3");
      assert.notInclude(retried[3]!.text, "/job/2");

      headSha = "cccccccccc";
      checks = [failure("Deploy", "5")];
      yield* reactor.sweep;
      const next = yield* notices;
      assert.lengthOf(next, 5);
      assert.include(next[4]!.text, "/job/5");
      assert.notInclude(next[4]!.text, "/job/4");
    }),
  );

  it.effect("holds a wake queued before a push until the watch reads the new head", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const { threadId, key, watch } = yield* createWatchedThread("push-hold");
      const send = (name: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}-${name}`),
          threadId,
          messageId: MessageId.make(`${threadId}-${name}`),
          text: name,
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
        });
      const runOf = (name: string) =>
        Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) =>
          runs.find((run) => run.userMessageId === `${threadId}-${name}`),
        );
      const end = Effect.fnUntraced(function* (name: string) {
        const run = (yield* runOf(name))!;
        const now = yield* DateTime.now;
        yield* eventSink.commitCommand({
          commandId: CommandId.make(`${threadId}-${name}-end`),
          threadId,
          commandType: "provider-runtime.reconcile",
          acceptedAt: now,
          events: [
            {
              id: EventId.make(`${threadId}-${name}-end`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
          effects: [],
        });
      });
      const read = (headSha: string, wake?: string, checksPendingBefore?: boolean) =>
        orchestrator.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make(`${threadId}-read-${wake ?? headSha}`),
          threadId,
          ...key,
          startedAt: watch.startedAt,
          watch: { ...watch, headSha, checksPending: false, wakes: 1 },
          ...(checksPendingBefore === undefined ? {} : { checksPendingBefore }),
          ...(wake === undefined
            ? {}
            : {
                wake: {
                  messageId: MessageId.make(`${threadId}-${wake}`),
                  text: "Checks failed",
                  notification: {
                    source: { kind: "monitor" as const },
                    outcome: "updated" as const,
                    summary: "#7: checks failed",
                  },
                },
              }),
        });

      yield* send("work");
      yield* read("aaaaaaaaaa", "wake");
      yield* send("later");
      assert.equal((yield* runOf("wake"))?.status, "queued");
      // The agent pushes and ends its turn before the watch reads the new head.
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.checks-reopen",
        commandId: CommandId.make(`${threadId}-push`),
        threadId,
      });
      const laterId = (yield* runOf("later"))!.id;
      const beforeEnd = yield* eventSink.latestSequence({ threadId });
      yield* end("work");
      // The queue starts in its own fiber after the run ends; the replay cannot miss its event.
      yield* eventSink.stream({ threadId, afterSequence: beforeEnd }).pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "run.updated" &&
            event.payload.id === laterId &&
            event.payload.status !== "queued",
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      // The held wake lets later work go ahead of it.
      assert.equal((yield* runOf("wake"))?.status, "queued");
      assert.equal((yield* runOf("later"))?.status, "starting");

      yield* end("later");
      // A read that started before the push reports the old head, so its wake never starts.
      yield* Effect.flip(read("aaaaaaaaaa", "raced", false));
      assert.equal(yield* runOf("raced"), undefined);
      yield* read("bbbbbbbbbb");
      assert.equal((yield* runOf("wake"))?.status, "cancelled");

      // Dropping a wake after a turn ends leaves that turn as the thread's latest.
      yield* send("last");
      yield* read("bbbbbbbbbb", "unseen");
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.checks-reopen",
        commandId: CommandId.make(`${threadId}-push-again`),
        threadId,
      });
      yield* end("last");
      yield* TestClock.adjust("1 second");
      yield* read("cccccccccc");
      assert.equal((yield* runOf("unseen"))?.status, "cancelled");
      assert.equal((yield* orchestrator.getThreadShell(threadId))?.status, "completed");
    }),
  );

  it.effect.each(["left on", "turned off and on"] as const)(
    "tells a busy thread of a failed check after its turn with the watch %s",
    (mode) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const { threadId, key } = yield* createWatchedThread(`failed-${mode.replaceAll(" ", "-")}`);
        let status: "pending" | "failure" = "pending";
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              layerWatchSource({
                watchFingerprint: () => Effect.succeed({ status, remarks: "" }),
                detail: () =>
                  Effect.sync(() => ({
                    ...watchedPullRequestDetail({
                      projectId: ProjectId.make(`${threadId}-project`),
                      number: key.number,
                      at: "2026-10-02T12:00:00.000Z",
                    }),
                    checks: [{ name: "lint", status, description: null, url: null }],
                  })),
              }),
            ),
          ),
        );
        const send = (name: string) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}-${name}`),
            threadId,
            messageId: MessageId.make(`${threadId}-${name}`),
            text: name,
            attachments: [],
            modelSelection,
            dispatchMode: { type: "queue_after_active" },
          });
        const lintNotices = Effect.map(
          orchestrator.getThreadRecords(threadId, ["runs", "messages"]),
          ({ runs, messages }) =>
            runs
              .filter((run) =>
                messages.find((message) => message.id === run.userMessageId)?.text.includes("lint"),
              )
              .map((run) => run.status)
              .filter((runStatus) => runStatus !== "cancelled"),
        );

        yield* send("work");
        yield* reactor.sweep;
        status = "failure";
        yield* reactor.sweep;
        assert.deepEqual(yield* lintNotices, ["queued"]);
        yield* send("later");
        if (mode === "turned off and on") {
          for (const watching of [false, true]) {
            yield* TestClock.adjust("1 millis");
            yield* orchestrator.dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make(`${threadId}-watching-${watching}`),
              threadId,
              ...key,
              watching,
            });
          }
        }

        const work = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const beforeEnd = yield* eventSink.latestSequence({ threadId });
        const now = yield* DateTime.now;
        yield* eventSink.commitCommand({
          commandId: CommandId.make(`${threadId}-work-end`),
          threadId,
          commandType: "provider-runtime.reconcile",
          acceptedAt: now,
          events: [
            {
              id: EventId.make(`${threadId}-work-end`),
              type: "run.updated",
              threadId,
              runId: work.id,
              occurredAt: now,
              payload: { ...work, status: "completed", completedAt: now },
            },
          ],
          effects: [],
        });
        yield* eventSink.stream({ threadId, afterSequence: beforeEnd }).pipe(
          Stream.filter(
            ({ event }) => event.type === "run.updated" && event.payload.status === "starting",
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* reactor.sweep;
        assert.lengthOf(yield* lintNotices, 1);
      }),
  );

  it.effect.each(["left on", "turned off and on"] as const)(
    "tells the agent a push got no checks after checks ran, with the watch %s",
    (mode) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, key } = yield* createWatchedThread(
          `no-checks-${mode.replaceAll(" ", "-")}`,
        );
        const detail = watchedPullRequestDetail({
          projectId: ProjectId.make(`${threadId}-project`),
          number: key.number,
          at: "2026-10-02T12:00:00.000Z",
        });
        let pushed = false;
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              layerWatchSource({
                detail: () =>
                  Effect.sync(() => ({
                    ...detail,
                    capabilities: { ...detail.capabilities, checksAlwaysReport: false },
                    headSha: pushed ? "def5678abc" : detail.headSha,
                    checks: pushed
                      ? []
                      : [{ name: "ci", status: "pending" as const, description: null, url: null }],
                  })),
              }),
            ),
          ),
        );

        yield* reactor.sweep;
        pushed = true;
        yield* TestClock.adjust("1 minute");
        yield* reactor.sweep;
        if (mode === "turned off and on") {
          for (const watching of [false, true]) {
            yield* TestClock.adjust("1 millis");
            yield* orchestrator.dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make(`${threadId}-watching-${watching}`),
              threadId,
              ...key,
              watching,
            });
          }
        }
        yield* TestClock.adjust("16 minutes");
        yield* reactor.sweep;

        const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
        assert.lengthOf(
          messages.filter((message) => message.text.includes("No checks")),
          1,
        );
      }),
  );

  it.effect.each(["open", "merged", "closed", "closed notice", "reopened"] as const)(
    "revalidates a pull-request wake before idle dispatch: %s",
    (mode) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, key, watch, snapshotSyncedAt } = yield* createWatchedThread(
          `idle-${mode}`,
          mode === "reopened",
        );
        yield* orchestrator.dispatch({
          type: "thread.pull-request-link.sync",
          commandId: CommandId.make(`${threadId}-snapshot`),
          threadId,
          ...key,
          snapshot: {
            state: mode === "closed notice" || mode === "reopened" ? "closed" : mode,
            title: "Watched pull request",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: snapshotSyncedAt,
          },
          stack: null,
        });
        const wakeMessageId = MessageId.make(`${threadId}-wake`);
        yield* orchestrator.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make(`${threadId}-wake`),
          threadId,
          ...key,
          startedAt: watch.startedAt,
          watch: mode === "closed notice" ? null : { ...watch, headSha: "abc123", wakes: 1 },
          wake: {
            messageId: wakeMessageId,
            text: mode === "closed notice" ? "Closed, stopped watching" : "Checks failed",
            notification: {
              source: { kind: "monitor" },
              outcome: "updated",
              summary:
                mode === "closed notice" ? "#7: closed, stopped watching" : "#7: checks failed",
            },
          },
        });
        const after = yield* orchestrator.getThreadProjection(threadId);
        const deliverable = mode === "open" || mode === "closed notice" || mode === "reopened";
        assert.deepEqual(
          after.runs.map((run) => [run.userMessageId, run.status]),
          deliverable ? [[wakeMessageId, "starting"]] : [],
        );
        assert.deepEqual(
          after.messages.map((message) => message.id),
          deliverable ? [wakeMessageId] : [],
        );
      }),
  );

  it.effect("merges and settles when checks pass without waking the agent", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = DateTime.formatIso(yield* DateTime.now);
      const projectId = ProjectId.make("project:auto-merge-pass");
      const threadId = ThreadId.make("thread:auto-merge-pass");
      const key = {
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 77,
      };
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}-create`),
        threadId,
        projectId,
        title: "Auto-merge pass",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature",
        worktreePath: "/workspace/watch",
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`${threadId}-arm`),
        threadId,
        ...key,
        watching: true,
        until: "merged",
        checksPending: true,
        headSha: "abc1234def",
        link: { url: "https://github.com/pingdotgg/t3code/pull/77", source: "manual" },
        autoMerge: {
          settleOnMerge: true,
          mergeMethod: "squash",
          pinnedHeadSha: "abc1234def",
          armedAt: now,
        },
      });

      const mergedCalls: Array<unknown> = [];
      let checksState: "pending" | "success" = "pending";
      const reactor = yield* PullRequestWatchReactor.PullRequestWatchReactor.pipe(
        Effect.provide(
          Layer.effect(
            PullRequestWatchReactor.PullRequestWatchReactor,
            PullRequestWatchReactor.makeFromSource,
          ).pipe(
            Layer.provide(NodeCrypto.layer),
            Layer.provide(
              layerWatchSource({
                detail: () =>
                  Effect.succeed({
                    ...watchedPullRequestDetail({ projectId, number: 77, at: now }),
                    capabilities: {
                      ...watchedPullRequestDetail({ projectId, number: 77, at: now }).capabilities,
                      actions: ["merge"],
                      mergeMethods: ["merge", "squash", "rebase"],
                    },
                    viewerPermissions: {
                      ...watchedPullRequestDetail({ projectId, number: 77, at: now })
                        .viewerPermissions,
                      actions: ["merge"],
                    },
                    checks: [{ name: "ci", status: checksState, description: null, url: null }],
                  }),
                runAction: (input) =>
                  Effect.sync(() => {
                    mergedCalls.push(input);
                    return undefined;
                  }),
              }),
            ),
          ),
        ),
      );

      yield* reactor.sweep;
      const whilePending = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(mergedCalls.length, 0);
      assert.isNull(whilePending.thread.settledAt);
      assert.isDefined(whilePending.thread.pullRequests?.[0]?.watch?.autoMerge);

      checksState = "success";
      yield* reactor.sweep;
      const afterMerge = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(mergedCalls.length, 1);
      assert.deepEqual(mergedCalls[0], {
        projectId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 77,
        target: {
          provider: SourceControlProviderKind.make("github"),
          origin: "https://github.com",
        },
        action: "merge",
        replyWithSummary: true,
        expectedHeadSha: "abc1234def",
        mergeMethod: "squash",
      });
      assert.equal(afterMerge.thread.settledOverride, "settled");
      assert.isUndefined(afterMerge.thread.pullRequests?.[0]?.watch);
      assert.equal(afterMerge.thread.pullRequests?.[0]?.autoMergeOutcome?.status, "merged");
      assert.deepEqual(afterMerge.messages, []);
      assert.deepEqual(afterMerge.runs, []);
    }),
  );

  it.effect("cancels auto-merge on CI failure without merging or waking the agent", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = DateTime.formatIso(yield* DateTime.now);
      const projectId = ProjectId.make("project:auto-merge-fail");
      const threadId = ThreadId.make("thread:auto-merge-fail");
      const key = {
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 78,
      };
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}-create`),
        threadId,
        projectId,
        title: "Auto-merge fail",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature",
        worktreePath: "/workspace/watch",
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`${threadId}-arm`),
        threadId,
        ...key,
        watching: true,
        until: "merged",
        checksPending: true,
        headSha: "abc1234def",
        link: { url: "https://github.com/pingdotgg/t3code/pull/78", source: "manual" },
        autoMerge: {
          settleOnMerge: true,
          pinnedHeadSha: "abc1234def",
          armedAt: now,
        },
      });

      const mergedCalls: Array<unknown> = [];
      const reactor = yield* PullRequestWatchReactor.PullRequestWatchReactor.pipe(
        Effect.provide(
          Layer.effect(
            PullRequestWatchReactor.PullRequestWatchReactor,
            PullRequestWatchReactor.makeFromSource,
          ).pipe(
            Layer.provide(NodeCrypto.layer),
            Layer.provide(
              layerWatchSource({
                detail: () =>
                  Effect.succeed({
                    ...watchedPullRequestDetail({ projectId, number: 78, at: now }),
                    capabilities: {
                      ...watchedPullRequestDetail({ projectId, number: 78, at: now }).capabilities,
                      actions: ["merge"],
                      mergeMethods: ["merge", "squash"],
                    },
                    viewerPermissions: {
                      ...watchedPullRequestDetail({ projectId, number: 78, at: now })
                        .viewerPermissions,
                      actions: ["merge"],
                    },
                    checks: [{ name: "lint", status: "failure", description: null, url: null }],
                  }),
                runAction: (input) =>
                  Effect.sync(() => {
                    mergedCalls.push(input);
                    return undefined;
                  }),
              }),
            ),
          ),
        ),
      );

      yield* reactor.sweep;
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(mergedCalls.length, 0);
      assert.isNull(after.thread.settledAt);
      assert.isUndefined(after.thread.pullRequests?.[0]?.watch);
      assert.equal(after.thread.pullRequests?.[0]?.autoMergeOutcome?.status, "cancelled");
      assert.equal(after.thread.pullRequests?.[0]?.autoMergeOutcome?.reason, "checks-failed");
      assert.equal(after.thread.pullRequests?.[0]?.autoMergeOutcome?.detail, "lint");
      assert.deepEqual(after.messages, []);
      assert.deepEqual(after.runs, []);
    }),
  );

  it.effect(
    "holds off auto-merge while activity read fails and merges once remarks verify cleanly",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const now = DateTime.formatIso(yield* DateTime.now);
        const projectId = ProjectId.make("project:auto-merge-activity-retry");
        const threadId = ThreadId.make("thread:auto-merge-activity-retry");
        const key = {
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 79,
        };
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`${threadId}-create`),
          threadId,
          projectId,
          title: "Auto-merge activity retry",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "feature",
          worktreePath: "/workspace/watch",
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`${threadId}-arm`),
          threadId,
          ...key,
          watching: true,
          until: "merged",
          checksPending: true,
          headSha: "abc1234def",
          link: { url: "https://github.com/pingdotgg/t3code/pull/79", source: "manual" },
          autoMerge: {
            settleOnMerge: true,
            pinnedHeadSha: "abc1234def",
            armedAt: now,
          },
        });

        let failActivity = true;
        const mergedCalls: Array<unknown> = [];
        const reactor = yield* PullRequestWatchReactor.PullRequestWatchReactor.pipe(
          Effect.provide(
            Layer.effect(
              PullRequestWatchReactor.PullRequestWatchReactor,
              PullRequestWatchReactor.makeFromSource,
            ).pipe(
              Layer.provide(NodeCrypto.layer),
              Layer.provide(
                layerWatchSource({
                  detail: () =>
                    Effect.succeed({
                      ...watchedPullRequestDetail({ projectId, number: 79, at: now }),
                      capabilities: {
                        ...watchedPullRequestDetail({ projectId, number: 79, at: now })
                          .capabilities,
                        actions: ["merge"],
                        mergeMethods: ["merge", "squash"],
                      },
                      viewerPermissions: {
                        ...watchedPullRequestDetail({ projectId, number: 79, at: now })
                          .viewerPermissions,
                        actions: ["merge"],
                      },
                      checks: [{ name: "ci", status: "success", description: null, url: null }],
                    }),
                  activity: () =>
                    failActivity
                      ? Effect.fail(
                          new PullRequestOperationError({
                            operation: "activity",
                            detail: "Transient host timeout",
                          }),
                        )
                      : Effect.succeed({
                          comments: [],
                          commentCount: 0,
                          commentsTruncated: false,
                          reviewThreads: [],
                          commits: [],
                        }),
                  runAction: (input) =>
                    Effect.sync(() => {
                      mergedCalls.push(input);
                      return undefined;
                    }),
                }),
              ),
            ),
          ),
        );

        yield* reactor.sweep;
        const whileUnverified = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(mergedCalls.length, 0);
        assert.isNull(whileUnverified.thread.settledAt);
        assert.isDefined(whileUnverified.thread.pullRequests?.[0]?.watch?.autoMerge);

        failActivity = false;
        yield* reactor.sweep;
        const afterMerge = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(mergedCalls.length, 1);
        assert.equal(afterMerge.thread.settledOverride, "settled");
        assert.equal(afterMerge.thread.pullRequests?.[0]?.autoMergeOutcome?.status, "merged");
      }),
  );

  it.effect("skips remarks reads and cache invalidation for a host without complete remarks", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projectId = ProjectId.make("project:remarks-unavailable");
      const threadId = ThreadId.make("thread:remarks-unavailable");
      const key = { host: "github.com", repository: "pingdotgg/t3code", number: 85 };
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}-create`),
        threadId,
        projectId,
        title: "Remarks unavailable",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature",
        worktreePath: "/workspace/watch",
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`${threadId}-watch`),
        threadId,
        ...key,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/85", source: "manual" },
      });

      let mergeability: PullRequestDetail["mergeability"] = "unknown";
      let detailReads = 0;
      let activityReads = 0;
      let invalidations = 0;
      const mine = (input: { readonly projectId: ProjectId; readonly number: number }) =>
        input.projectId === projectId && input.number === key.number;
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: (input) =>
                Effect.sync(() => {
                  if (mine(input)) detailReads += 1;
                }).pipe(
                  Effect.as({
                    ...watchedPullRequestDetail({
                      projectId: input.projectId,
                      number: input.number,
                      at: "2026-10-02T12:00:00.000Z",
                    }),
                    mergeability: mine(input) ? mergeability : "mergeable",
                    checks: [{ name: "ci", status: "success", description: null, url: null }],
                  }),
                ),
              activity: (input) =>
                Effect.sync(() => {
                  if (mine(input)) activityReads += 1;
                }).pipe(
                  Effect.as({
                    comments: [],
                    commentCount: 0,
                    commentsTruncated: mine(input),
                    reviewThreadsTruncated: mine(input),
                    ...(mine(input) && { remarksUnavailable: true }),
                    reviewThreads: [],
                    commits: [],
                  }),
                ),
              invalidate: (input) =>
                Effect.sync(() => {
                  if (input.reference !== undefined && mine(input.reference)) invalidations += 1;
                }),
            }),
          ),
        ),
      );

      yield* reactor.sweep;
      assert.equal(detailReads, 1);
      assert.equal(activityReads, 1);

      // An in-flight detail rereads while the host's remarks stay settled.
      mergeability = "mergeable";
      yield* reactor.sweep;
      assert.equal(detailReads, 2);
      assert.equal(activityReads, 1);

      yield* reactor.sweep;
      yield* TestClock.adjust("9 minutes");
      yield* reactor.sweep;
      assert.equal(detailReads, 2);
      assert.equal(activityReads, 1);

      yield* TestClock.adjust("1 minute");
      yield* reactor.sweep;
      assert.equal(detailReads, 3);
      assert.equal(activityReads, 1);
      assert.equal(invalidations, 0);

      // The quiet reread resets the interval instead of rereading every sweep from now on.
      yield* TestClock.adjust("9 minutes");
      yield* reactor.sweep;
      assert.equal(detailReads, 3);
      assert.equal(activityReads, 1);
      yield* TestClock.adjust("1 minute");
      yield* reactor.sweep;
      assert.equal(detailReads, 4);
      assert.equal(activityReads, 1);
      assert.equal(invalidations, 0);
    }),
  );

  it.effect("backs off a quiet Meituan pull request whose mergeability stays unknown", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projectId = ProjectId.make("project:meituan-unknown-mergeability");
      const threadId = ThreadId.make("thread:meituan-unknown-mergeability");
      const kind = SourceControlProviderKind.make("meituan");
      const url = "https://dev.sankuai.com/code/repo-detail/SA/Web/pr/87/overview";
      const key = {
        host: "git.sankuai.com",
        repository: "SA/Web",
        number: 87,
        target: { provider: kind, origin: "https://git.sankuai.com" },
      };
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}-create`),
        threadId,
        projectId,
        title: "Meituan unknown mergeability",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature",
        worktreePath: "/workspace/watch",
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`${threadId}-watch`),
        threadId,
        ...key,
        watching: true,
        link: { url, source: "manual" },
      });

      let detailReads = 0;
      let activityReads = 0;
      const mine = (input: { readonly projectId: ProjectId; readonly number: number }) =>
        input.projectId === projectId && input.number === key.number;
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: (input) =>
                Effect.sync(() => {
                  if (mine(input)) detailReads += 1;
                }).pipe(
                  Effect.as({
                    ...watchedPullRequestDetail({
                      projectId: input.projectId,
                      number: input.number,
                      at: "2026-10-02T12:00:00.000Z",
                    }),
                    provider: kind,
                    url,
                    mergeability: "unknown" as const,
                    checks: [{ name: "ci", status: "success", description: null, url: null }],
                  }),
                ),
              activity: (input) => {
                if (mine(input)) activityReads += 1;
                return Effect.succeed({
                  comments: [],
                  commentCount: 0,
                  commentsTruncated: mine(input),
                  reviewThreadsTruncated: mine(input),
                  ...(mine(input) && { remarksUnavailable: true }),
                  reviewThreads: [],
                  commits: [],
                });
              },
            }),
          ),
        ),
      );

      yield* reactor.sweep;
      assert.equal(detailReads, 1);
      assert.equal(activityReads, 1);

      yield* TestClock.adjust("9 minutes");
      yield* reactor.sweep;
      assert.equal(detailReads, 1);
      assert.equal(activityReads, 1);

      yield* TestClock.adjust("1 minute");
      yield* reactor.sweep;
      assert.equal(detailReads, 2);
      assert.equal(activityReads, 1);
    }),
  );

  it.effect("still rereads a Meituan pull request while a check is pending", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projectId = ProjectId.make("project:meituan-pending-check");
      const threadId = ThreadId.make("thread:meituan-pending-check");
      const kind = SourceControlProviderKind.make("meituan");
      const url = "https://dev.sankuai.com/code/repo-detail/SA/Web/pr/88/overview";
      const key = {
        host: "git.sankuai.com",
        repository: "SA/Web",
        number: 88,
        target: { provider: kind, origin: "https://git.sankuai.com" },
      };
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}-create`),
        threadId,
        projectId,
        title: "Meituan pending check",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature",
        worktreePath: "/workspace/watch",
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`${threadId}-watch`),
        threadId,
        ...key,
        watching: true,
        link: { url, source: "manual" },
      });

      let detailReads = 0;
      let activityReads = 0;
      const mine = (input: { readonly projectId: ProjectId; readonly number: number }) =>
        input.projectId === projectId && input.number === key.number;
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: (input) =>
                Effect.sync(() => {
                  if (mine(input)) detailReads += 1;
                }).pipe(
                  Effect.as({
                    ...watchedPullRequestDetail({
                      projectId: input.projectId,
                      number: input.number,
                      at: "2026-10-02T12:00:00.000Z",
                    }),
                    provider: kind,
                    url,
                    mergeability: "unknown" as const,
                    checks: [{ name: "ci", status: "pending", description: null, url: null }],
                  }),
                ),
              activity: (input) => {
                if (mine(input)) activityReads += 1;
                return Effect.succeed({
                  comments: [],
                  commentCount: 0,
                  commentsTruncated: mine(input),
                  reviewThreadsTruncated: mine(input),
                  ...(mine(input) && { remarksUnavailable: true }),
                  reviewThreads: [],
                  commits: [],
                });
              },
            }),
          ),
        ),
      );

      yield* reactor.sweep;
      assert.equal(detailReads, 1);
      yield* reactor.sweep;
      assert.equal(detailReads, 2);
      yield* reactor.sweep;
      assert.equal(detailReads, 3);
      assert.equal(activityReads, 1);
    }),
  );

  it.effect("retries remarks reads after a transient failure and then stops polling them", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projectId = ProjectId.make("project:remarks-unavailable-retry");
      const threadId = ThreadId.make("thread:remarks-unavailable-retry");
      const key = { host: "github.com", repository: "pingdotgg/t3code", number: 86 };
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}-create`),
        threadId,
        projectId,
        title: "Remarks unavailable retry",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature",
        worktreePath: "/workspace/watch",
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`${threadId}-watch`),
        threadId,
        ...key,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/86", source: "manual" },
      });

      let detailReads = 0;
      let activityReads = 0;
      let invalidations = 0;
      const mine = (input: { readonly projectId: ProjectId; readonly number: number }) =>
        input.projectId === projectId && input.number === key.number;
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: (input) =>
                Effect.sync(() => {
                  if (mine(input)) detailReads += 1;
                }).pipe(
                  Effect.as({
                    ...watchedPullRequestDetail({
                      projectId: input.projectId,
                      number: input.number,
                      at: "2026-10-02T12:00:00.000Z",
                    }),
                    checks: [{ name: "ci", status: "success", description: null, url: null }],
                  }),
                ),
              activity: (input) => {
                if (mine(input)) activityReads += 1;
                return mine(input) && activityReads === 1
                  ? Effect.fail(
                      new PullRequestOperationError({
                        operation: "activity",
                        detail: "Transient host timeout",
                      }),
                    )
                  : Effect.succeed({
                      comments: [],
                      commentCount: 0,
                      commentsTruncated: mine(input),
                      reviewThreadsTruncated: mine(input),
                      ...(mine(input) && { remarksUnavailable: true }),
                      reviewThreads: [],
                      commits: [],
                    });
              },
              invalidate: (input) =>
                Effect.sync(() => {
                  if (input.reference !== undefined && mine(input.reference)) invalidations += 1;
                }),
            }),
          ),
        ),
      );

      yield* reactor.sweep;
      assert.equal(detailReads, 1);
      assert.equal(activityReads, 1);
      yield* reactor.sweep;
      assert.equal(detailReads, 2);
      assert.equal(activityReads, 2);
      yield* reactor.sweep;
      assert.equal(detailReads, 2);
      assert.equal(activityReads, 2);
      yield* TestClock.adjust("10 minutes");
      yield* reactor.sweep;
      assert.equal(detailReads, 3);
      assert.equal(activityReads, 2);
      assert.equal(invalidations, 1);
    }),
  );

  it.effect("merges an auto-merge watch when remarks are unavailable", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = DateTime.formatIso(yield* DateTime.now);
      const projectId = ProjectId.make("project:auto-merge-remarks-unavailable");
      const threadId = ThreadId.make("thread:auto-merge-remarks-unavailable");
      const key = { host: "github.com", repository: "pingdotgg/t3code", number: 87 };
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}-create`),
        threadId,
        projectId,
        title: "Auto-merge remarks unavailable",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature",
        worktreePath: "/workspace/watch",
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`${threadId}-arm`),
        threadId,
        ...key,
        watching: true,
        until: "merged",
        checksPending: true,
        headSha: "abc1234def",
        link: { url: "https://github.com/pingdotgg/t3code/pull/87", source: "manual" },
        autoMerge: {
          settleOnMerge: true,
          pinnedHeadSha: "abc1234def",
          armedAt: now,
        },
      });

      const mergedCalls: Array<unknown> = [];
      let activityReads = 0;
      let checksState: "pending" | "success" = "pending";
      const mine = (input: { readonly projectId: ProjectId; readonly number: number }) =>
        input.projectId === projectId && input.number === key.number;
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: (input) => {
                const base = watchedPullRequestDetail({
                  projectId: input.projectId,
                  number: input.number,
                  at: now,
                });
                return Effect.succeed(
                  mine(input)
                    ? {
                        ...base,
                        capabilities: {
                          ...base.capabilities,
                          actions: ["merge"],
                          mergeMethods: ["merge", "squash"],
                        },
                        viewerPermissions: {
                          ...base.viewerPermissions,
                          actions: ["merge"],
                        },
                        checks: [{ name: "ci", status: checksState, description: null, url: null }],
                      }
                    : {
                        ...base,
                        checks: [{ name: "ci", status: "success", description: null, url: null }],
                      },
                );
              },
              activity: (input) => {
                if (mine(input)) activityReads += 1;
                return Effect.succeed({
                  comments: [],
                  commentCount: 0,
                  commentsTruncated: mine(input),
                  reviewThreadsTruncated: mine(input),
                  ...(mine(input) && { remarksUnavailable: true }),
                  reviewThreads: [],
                  commits: [],
                });
              },
              runAction: (input) =>
                Effect.sync(() => {
                  if (input.projectId === projectId && input.number === key.number) {
                    mergedCalls.push(input);
                  }
                  return undefined;
                }),
            }),
          ),
        ),
      );

      yield* reactor.sweep;
      assert.equal(activityReads, 1);
      assert.equal(mergedCalls.length, 0);

      // The second read skips the settled remarks and still verifies them for the merge.
      checksState = "success";
      yield* reactor.sweep;
      assert.equal(activityReads, 1);
      assert.equal(mergedCalls.length, 1);
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.thread.pullRequests?.[0]?.autoMergeOutcome?.status, "merged");
    }),
  );

  it.effect("keeps watching instead of settling when merge enqueues into a merge queue", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = DateTime.formatIso(yield* DateTime.now);
      const projectId = ProjectId.make("project:auto-merge-queue");
      const threadId = ThreadId.make("thread:auto-merge-queue");
      const key = {
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 80,
      };
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}-create`),
        threadId,
        projectId,
        title: "Auto-merge queue",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature",
        worktreePath: "/workspace/watch",
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`${threadId}-arm`),
        threadId,
        ...key,
        watching: true,
        until: "merged",
        checksPending: true,
        headSha: "abc1234def",
        link: { url: "https://github.com/pingdotgg/t3code/pull/80", source: "manual" },
        autoMerge: {
          settleOnMerge: true,
          pinnedHeadSha: "abc1234def",
          armedAt: now,
        },
      });

      let state: "open" | "merged" = "open";
      let inQueue = false;
      const mergedCalls: Array<unknown> = [];
      const reactor = yield* PullRequestWatchReactor.PullRequestWatchReactor.pipe(
        Effect.provide(
          Layer.effect(
            PullRequestWatchReactor.PullRequestWatchReactor,
            PullRequestWatchReactor.makeFromSource,
          ).pipe(
            Layer.provide(NodeCrypto.layer),
            Layer.provide(
              layerWatchSource({
                detail: () =>
                  Effect.succeed({
                    ...watchedPullRequestDetail({ projectId, number: 80, at: now }),
                    state,
                    ...(inQueue ? { mergeQueue: { position: 1, state: "queued" as const } } : {}),
                    capabilities: {
                      ...watchedPullRequestDetail({ projectId, number: 80, at: now }).capabilities,
                      actions: ["merge"],
                      mergeMethods: ["merge", "squash"],
                    },
                    viewerPermissions: {
                      ...watchedPullRequestDetail({ projectId, number: 80, at: now })
                        .viewerPermissions,
                      actions: ["merge"],
                    },
                    checks: [{ name: "ci", status: "success", description: null, url: null }],
                  }),
                runAction: (input) =>
                  Effect.sync(() => {
                    mergedCalls.push(input);
                    inQueue = true;
                    return {
                      provider: SourceControlProviderKind.make("github"),
                      projectId,
                      repository: "pingdotgg/t3code",
                      number: 80,
                      title: "Queued PR",
                      url: "https://github.com/pingdotgg/t3code/pull/80",
                      state: "open" as const,
                      isDraft: false,
                      headBranch: "feature",
                      baseBranch: "main",
                      author: { login: "julius", name: null, avatarUrl: null },
                      updatedAt: now,
                      labels: [],
                      mergeQueue: { position: 1, state: "queued" as const },
                    };
                  }),
              }),
            ),
          ),
        ),
      );

      yield* reactor.sweep;
      const queued = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(mergedCalls.length, 1);
      assert.isNull(queued.thread.settledAt);
      assert.isDefined(queued.thread.pullRequests?.[0]?.watch?.autoMerge);

      // While in the merge queue, another sweep does not invoke merge again.
      yield* reactor.sweep;
      assert.equal(mergedCalls.length, 1);

      state = "merged";
      inQueue = false;
      yield* reactor.sweep;
      const landed = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(landed.thread.settledOverride, "settled");
      assert.equal(landed.thread.pullRequests?.[0]?.autoMergeOutcome?.status, "merged");
    }),
  );

  it.effect(
    "defers settlement when background auto-merge lands during an active run and settles when the run completes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const now = DateTime.formatIso(yield* DateTime.now);
          const projectId = ProjectId.make("project:auto-merge-running-reactor");
          const threadId = ThreadId.make("thread:auto-merge-running-reactor");
          const key = {
            host: "github.com",
            repository: "pingdotgg/t3code",
            number: 81,
          };
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`${threadId}-create`),
            threadId,
            projectId,
            title: "Auto-merge while running",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "feature",
            worktreePath: "/workspace/watch",
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`${threadId}-arm`),
            threadId,
            ...key,
            watching: true,
            until: "merged",
            checksPending: true,
            headSha: "abc1234def",
            link: { url: "https://github.com/pingdotgg/t3code/pull/81", source: "manual" },
            autoMerge: {
              settleOnMerge: true,
              pinnedHeadSha: "abc1234def",
              armedAt: now,
            },
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}-run`),
            threadId,
            messageId: MessageId.make(`${threadId}-msg`),
            text: "Wrap up summary",
            attachments: [],
            modelSelection,
            dispatchMode: { type: "start_immediately" },
          });
          const activeRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;

          const mergedCalls: Array<unknown> = [];
          const threadManagementContext = yield* Layer.build(
            ThreadManagementService.layer.pipe(
              Layer.provide(DocumentText.layer),
              Layer.provide(Layer.succeed(Orchestrator.OrchestratorV2, orchestrator)),
              Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projections)),
              Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
              Layer.provide(layerDatabase),
              Layer.provide(ServerSettings.layerTest({})),
              Layer.provide(NodeServices.layer),
              Layer.provide(NodeCrypto.layer),
            ),
          );
          const threadManagementLayer = Layer.succeed(
            ThreadManagementService.ThreadManagementService,
            Context.get(threadManagementContext, ThreadManagementService.ThreadManagementService),
          );
          const reactor = yield* PullRequestWatchReactor.PullRequestWatchReactor.pipe(
            Effect.provide(
              Layer.effect(
                PullRequestWatchReactor.PullRequestWatchReactor,
                PullRequestWatchReactor.makeFromSource,
              ).pipe(
                Layer.provide(threadManagementLayer),
                Layer.provide(NodeCrypto.layer),
                Layer.provide(
                  layerWatchSource({
                    detail: () =>
                      Effect.succeed({
                        ...watchedPullRequestDetail({ projectId, number: 81, at: now }),
                        capabilities: {
                          ...watchedPullRequestDetail({ projectId, number: 81, at: now })
                            .capabilities,
                          actions: ["merge"],
                          mergeMethods: ["merge", "squash"],
                        },
                        viewerPermissions: {
                          ...watchedPullRequestDetail({ projectId, number: 81, at: now })
                            .viewerPermissions,
                          actions: ["merge"],
                        },
                        checks: [{ name: "ci", status: "success", description: null, url: null }],
                      }),
                    runAction: (input) =>
                      Effect.sync(() => {
                        mergedCalls.push(input);
                        return undefined;
                      }),
                  }),
                ),
              ),
            ),
          );

          const settledEvent = yield* orchestrator
            .streamStoredEventsFrom({
              threadId,
              afterSequence: 0,
              eventType: "thread.settled",
            })
            .pipe(Stream.runHead, Effect.forkChild);

          yield* reactor.sweep;
          assert.equal(mergedCalls.length, 1);
          const whileRunning = yield* orchestrator.getThreadProjection(threadId);
          assert.isNull(whileRunning.thread.settledOverride);
          assert.isUndefined(whileRunning.thread.pullRequests?.[0]?.watch);
          assert.equal(whileRunning.thread.pullRequests?.[0]?.autoMergeOutcome?.status, "merged");
          assert.equal(
            whileRunning.thread.pullRequests?.[0]?.autoMergeOutcome?.settlement,
            "deferred",
          );

          const completedAt = yield* DateTime.now;
          yield* eventSink.write({
            commandId: CommandId.make(`${threadId}-complete`),
            events: [
              {
                id: EventId.make(`${threadId}-complete`),
                type: "run.updated",
                threadId,
                runId: activeRun.id,
                occurredAt: completedAt,
                payload: { ...activeRun, status: "completed", completedAt },
              },
            ],
          });
          yield* Fiber.join(settledEvent);
          const settled = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(settled.thread.settledOverride, "settled");
        }),
      ),
  );

  it.effect(
    "merges and leaves the thread open when background auto-merge lands with a queued user message",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const now = DateTime.formatIso(yield* DateTime.now);
        const projectId = ProjectId.make("project:auto-merge-queued-reactor");
        const threadId = ThreadId.make("thread:auto-merge-queued-reactor");
        const key = {
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 82,
        };
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`${threadId}-create`),
          threadId,
          projectId,
          title: "Auto-merge with queued message",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "feature",
          worktreePath: "/workspace/watch",
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`${threadId}-arm`),
          threadId,
          ...key,
          watching: true,
          until: "merged",
          checksPending: true,
          headSha: "abc1234def",
          link: { url: "https://github.com/pingdotgg/t3code/pull/82", source: "manual" },
          autoMerge: {
            settleOnMerge: true,
            pinnedHeadSha: "abc1234def",
            armedAt: now,
          },
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}-run-1`),
          threadId,
          messageId: MessageId.make(`${threadId}-msg-1`),
          text: "First",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}-run-2`),
          threadId,
          messageId: MessageId.make(`${threadId}-msg-2`),
          text: "Queued follow-up",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
        });

        const mergedCalls: Array<unknown> = [];
        const reactor = yield* PullRequestWatchReactor.PullRequestWatchReactor.pipe(
          Effect.provide(
            Layer.effect(
              PullRequestWatchReactor.PullRequestWatchReactor,
              PullRequestWatchReactor.makeFromSource,
            ).pipe(
              Layer.provide(NodeCrypto.layer),
              Layer.provide(
                layerWatchSource({
                  detail: () =>
                    Effect.succeed({
                      ...watchedPullRequestDetail({ projectId, number: 82, at: now }),
                      capabilities: {
                        ...watchedPullRequestDetail({ projectId, number: 82, at: now })
                          .capabilities,
                        actions: ["merge"],
                        mergeMethods: ["merge", "squash"],
                      },
                      viewerPermissions: {
                        ...watchedPullRequestDetail({ projectId, number: 82, at: now })
                          .viewerPermissions,
                        actions: ["merge"],
                      },
                      checks: [{ name: "ci", status: "success", description: null, url: null }],
                    }),
                  runAction: (input) =>
                    Effect.sync(() => {
                      mergedCalls.push(input);
                      return undefined;
                    }),
                }),
              ),
            ),
          ),
        );

        yield* reactor.sweep;
        assert.equal(mergedCalls.length, 1);
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.isNull(after.thread.settledOverride);
        assert.isUndefined(after.thread.pullRequests?.[0]?.watch);
        assert.equal(after.thread.pullRequests?.[0]?.autoMergeOutcome?.status, "merged");
        assert.equal(after.thread.pullRequests?.[0]?.autoMergeOutcome?.settlement, "skipped");
        assert.equal(
          after.thread.pullRequests?.[0]?.autoMergeOutcome?.settlementReason,
          "queued-message",
        );
      }),
  );

  it.effect(
    "skips waking the merge caller's handledThreadId while still ending other threads watching the same PR",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projectId = ProjectId.make("project:merge-handled-thread-skip");
          const handledThreadId = ThreadId.make("thread:merge-handled-caller");
          const peerThreadId = ThreadId.make("thread:merge-handled-peer");
          const key = {
            host: "github.com",
            repository: "pingdotgg/t3code",
            number: 83,
          };
          const url = "https://github.com/pingdotgg/t3code/pull/83";
          yield* seedProject({
            projectId,
            title: "Watch handled skip",
            workspaceRoot: "/workspace/watch-handled-skip",
            defaultModelSelection: null,
            createdAt: "2026-10-01T00:00:00.000Z",
          });
          for (const threadId of [handledThreadId, peerThreadId]) {
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`${threadId}-create`),
              threadId,
              projectId,
              title: "Watch same PR",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: "feature",
              worktreePath: "/workspace/watch-handled-skip",
              createdBy: "user",
              creationSource: "web",
            });
            yield* orchestrator.dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make(`${threadId}-watch`),
              threadId,
              ...key,
              watching: true,
              until: "merged",
              headSha: "abc1234def",
              link: { url, source: "manual" },
            });
          }
          const merges = yield* Queue.unbounded<{
            readonly projectId: ProjectId;
            readonly host?: string;
            readonly repository: string;
            readonly number: number;
            readonly mergedAt: string;
            readonly baseBranch: string;
            readonly headBranch: string;
            readonly url: string;
            readonly handledThreadId?: ThreadId;
          }>();
          const detailReads = yield* Queue.unbounded<number>();
          let state: "open" | "merged" = "open";
          const host = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: (input) =>
                (input.number === 83 ? Queue.offer(detailReads, input.number) : Effect.void).pipe(
                  Effect.as({
                    ...watchedPullRequestDetail({
                      projectId,
                      number: input.number,
                      at: "2026-10-02T12:00:00.000Z",
                    }),
                    state: input.number === 83 ? state : "open",
                    checks: [{ name: "ci", status: "success", description: null, url: null }],
                  }),
                ),
              watchFingerprint: () => Effect.succeed({ status: "steady", remarks: "" }),
              subscribeMerges: Effect.succeed(Stream.fromQueue(merges)),
            }),
          );
          const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
          yield* reactor.start();
          yield* Queue.take(detailReads);
          yield* reactor.sweep;

          const peerEnded = yield* Deferred.make<void>();
          yield* orchestrator.streamDomainEvents.pipe(
            Stream.runForEach((event) =>
              event.threadId === peerThreadId &&
              event.type === "thread.pull-request-link-updated" &&
              event.payload.watch === undefined
                ? Deferred.succeed(peerEnded, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ),
            Effect.forkScoped,
          );
          yield* Effect.yieldNow;

          state = "merged";
          yield* Queue.offer(merges, {
            projectId,
            host: key.host,
            repository: key.repository,
            number: key.number,
            mergedAt: "2026-10-02T12:05:00.000Z",
            baseBranch: "main",
            headBranch: "feature",
            url,
            handledThreadId,
          });
          yield* Queue.take(detailReads);
          yield* Deferred.await(peerEnded);
          assert.isUndefined(
            (yield* orchestrator.getThreadShell(peerThreadId))?.pullRequests?.[0]?.watch,
          );
          // The merge caller's own watch was NOT woken or cleared by readMerged.
          assert.isDefined(
            (yield* orchestrator.getThreadShell(handledThreadId))?.pullRequests?.[0]?.watch,
          );
        }),
      ),
  );

  it.effect(
    "rejects stale cancel outcomes and skips settling when auto-merge was manually cancelled mid-read",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const now = DateTime.formatIso(yield* DateTime.now);
        const projectId = ProjectId.make("project:auto-merge-manual-cancel-race");
        const threadId = ThreadId.make("thread:auto-merge-manual-cancel-race");
        const key = {
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 84,
        };
        const url = "https://github.com/pingdotgg/t3code/pull/84";
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`${threadId}-create`),
          threadId,
          projectId,
          title: "Manual cancel during merged read",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "feature",
          worktreePath: "/workspace/watch",
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`${threadId}-arm`),
          threadId,
          ...key,
          watching: true,
          until: "merged",
          checksPending: true,
          headSha: "abc1234def",
          link: { url, source: "manual" },
          autoMerge: {
            settleOnMerge: true,
            pinnedHeadSha: "abc1234def",
            armedAt: now,
          },
        });
        const armedWatch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
        assert.isDefined(armedWatch);
        if (armedWatch === undefined) return;
        const detailStarted = yield* Deferred.make<void>();
        const releaseDetail = yield* Deferred.make<void>();
        const reactor = yield* PullRequestWatchReactor.PullRequestWatchReactor.pipe(
          Effect.provide(
            Layer.effect(
              PullRequestWatchReactor.PullRequestWatchReactor,
              PullRequestWatchReactor.makeFromSource,
            ).pipe(
              Layer.provide(NodeCrypto.layer),
              Layer.provide(
                layerWatchSource({
                  detail: () =>
                    Deferred.succeed(detailStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseDetail)),
                      Effect.as({
                        ...watchedPullRequestDetail({ projectId, number: 84, at: now }),
                        state: "merged",
                        checks: [{ name: "ci", status: "success", description: null, url: null }],
                      }),
                    ),
                }),
              ),
            ),
          ),
        );

        const sweepFiber = yield* Effect.forkChild(reactor.sweep);
        yield* Deferred.await(detailStarted);
        // User explicitly cancels auto-merge while the sweep is reading the merged PR.
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`${threadId}-manual-cancel`),
          threadId,
          ...key,
          watching: false,
        });
        yield* Deferred.succeed(releaseDetail, undefined);
        yield* Fiber.join(sweepFiber);

        const afterSweep = yield* orchestrator.getThreadShell(threadId);
        assert.isNull(afterSweep?.settledOverride);
        assert.isUndefined(afterSweep?.pullRequests?.[0]?.watch);
        assert.isUndefined(afterSweep?.pullRequests?.[0]?.autoMergeOutcome);

        // Stale cancelled autoMergeOutcome sync must also be rejected on an open manually-stopped link.
        const staleCancelResult = yield* Effect.result(
          orchestrator.dispatch({
            type: "thread.pull-request-watch.sync",
            commandId: CommandId.make(`${threadId}-stale-cancel`),
            threadId,
            ...key,
            startedAt: armedWatch.startedAt,
            watch: null,
            autoMergeOutcome: {
              status: "cancelled",
              at: now,
              reason: "checks-failed",
            },
          }),
        );
        assert.equal(staleCancelResult._tag, "Failure");
        const afterStale = yield* orchestrator.getThreadShell(threadId);
        assert.isUndefined(afterStale?.pullRequests?.[0]?.autoMergeOutcome);
      }),
  );

  it.effect("invokes maybeAutoAssignDefaultReviewers when sweeping an open watched PR", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-pr-watch-auto-assign-reviewers");
      const projectId = ProjectId.make("pr-watch-auto-assign-project");
      yield* seedProject({
        projectId,
        title: "Watch auto assign",
        workspaceRoot: "/workspace/watch-auto-assign",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-auto-assign-create"),
        threadId,
        projectId,
        title: "Watch auto assign",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-auto-assign-watch"),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 91,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/91", source: "agent" },
      });

      const autoAssignCalls: Array<number> = [];
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: () =>
                Effect.succeed({
                  ...watchedPullRequestDetail({
                    projectId,
                    number: 91,
                    at: "2026-10-02T12:00:00.000Z",
                  }),
                  checks: [{ name: "ci", status: "success", description: null, url: null }],
                }),
              maybeAutoAssignDefaultReviewers: ({ reference }) =>
                Effect.sync(() => {
                  if (reference.number === 91) autoAssignCalls.push(reference.number);
                  return true;
                }),
            }),
          ),
        ),
      );

      yield* reactor.sweep;
      assert.deepEqual(autoAssignCalls, [91]);
    }),
  );

  it.effect.each([
    "snapshot-merged",
    "snapshot-closed",
    "merge-event",
    "merge-event-url-only",
  ] as const)(
    "ends a watched pull request immediately without waiting for the sweep (%s)",
    (mode) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make(`runtime-pr-watch-immediate-end-${mode}`);
        const projectId = ProjectId.make(`pr-watch-immediate-end-${mode}-project`);
        yield* seedProject({
          projectId,
          title: "Watch immediate end",
          workspaceRoot: `/workspace/watch-immediate-end-${mode}`,
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`pr-watch-immediate-end-${mode}-create`),
          threadId,
          projectId,
          title: "Watch immediate end",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const key = { host: "github.com", repository: "pingdotgg/t3code", number: 92 };
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`pr-watch-immediate-end-${mode}-start`),
          threadId,
          ...key,
          watching: true,
          link: { url: "https://github.com/pingdotgg/t3code/pull/92", source: "agent" },
        });

        let state: PullRequestDetail["state"] = "open";
        const detailReads = yield* Queue.unbounded<void>();
        const merges = yield* Queue.unbounded<{
          readonly projectId: ProjectId;
          readonly host?: string;
          readonly repository: string;
          readonly number: number;
          readonly mergedAt: string;
          readonly baseBranch: string;
          readonly headBranch: string;
          readonly url: string;
        }>();
        const host = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          layerWatchSource({
            detail: (input) =>
              (input.number === 92 ? Queue.offer(detailReads, undefined) : Effect.void).pipe(
                Effect.as({
                  ...watchedPullRequestDetail({
                    projectId,
                    number: input.number,
                    at: "2026-10-02T12:00:00.000Z",
                  }),
                  state: input.number === 92 ? state : "open",
                  checks: [{ name: "ci", status: "success", description: null, url: null }],
                }),
              ),
            watchFingerprint: () => Effect.succeed({ status: "steady", remarks: "" }),
            subscribeMerges: Effect.succeed(Stream.fromQueue(merges)),
          }),
        );
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
        yield* reactor.start();
        yield* Queue.take(detailReads);
        // Drain the startup sweep so lastReads holds the steady fingerprint before the merge/close.
        yield* reactor.sweep;

        const nextState = mode === "snapshot-closed" ? "closed" : "merged";
        state = nextState;
        if (mode === "merge-event" || mode === "merge-event-url-only") {
          yield* Queue.offer(merges, {
            projectId,
            ...(mode === "merge-event" ? { host: key.host } : {}),
            repository: key.repository,
            number: key.number,
            mergedAt: "2026-10-02T12:05:00.000Z",
            baseBranch: "main",
            headBranch: "feature",
            url: "https://github.com/pingdotgg/t3code/pull/92",
          });
        } else {
          yield* orchestrator.dispatch({
            type: "thread.pull-request-link.sync",
            commandId: CommandId.make(`pr-watch-immediate-end-${mode}-sync`),
            threadId,
            ...key,
            snapshot: {
              state: nextState,
              title: "Watched pull request",
              headBranch: "feature",
              baseBranch: "main",
              isDraft: false,
              updatedAt: "2026-10-02T12:05:00.000Z",
              syncedAt: "2026-10-02T12:05:01.000Z",
            },
            stack: null,
          });
        }

        // The clock never moves, so only the immediate reaction can trigger this read.
        yield* Queue.take(detailReads);
        // A sweep waits for the in-flight change read to commit its watch update.
        yield* reactor.sweep;
        assert.isUndefined(
          (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch,
        );
        const wakes = (yield* orchestrator.getThreadRecords(threadId, [
          "messages",
        ])).messages.flatMap((message) => message.notification?.summary ?? []);
        assert.deepEqual(wakes, [`#92: ${nextState}, stopped watching`]);
      }),
  );

  it.effect(
    "dedupes stale closed snapshot rereads when the host reports the pull request reopened",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("runtime-pr-watch-stale-closed-dedupe");
        const projectId = ProjectId.make("pr-watch-stale-closed-dedupe-project");
        yield* seedProject({
          projectId,
          title: "Watch stale closed dedupe",
          workspaceRoot: "/workspace/watch-stale-closed-dedupe",
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("pr-watch-stale-closed-dedupe-create"),
          threadId,
          projectId,
          title: "Watch stale closed dedupe",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const key = { host: "github.com", repository: "pingdotgg/t3code", number: 93 };
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("pr-watch-stale-closed-dedupe-start"),
          threadId,
          ...key,
          watching: true,
          link: { url: "https://github.com/pingdotgg/t3code/pull/93", source: "agent" },
        });

        let headSha = "aaaaaaaaaa";
        let reads = 0;
        const detailReads = yield* Queue.unbounded<void>();
        const host = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          layerWatchSource({
            detail: (input) =>
              (input.number === 93
                ? Effect.sync(() => {
                    reads += 1;
                  }).pipe(Effect.andThen(Queue.offer(detailReads, undefined)))
                : Effect.void
              ).pipe(
                Effect.as({
                  ...watchedPullRequestDetail({
                    projectId,
                    number: input.number,
                    at: "2026-10-02T12:00:00.000Z",
                  }),
                  state: "open" as const,
                  headSha,
                  checks: [{ name: "ci", status: "success", description: null, url: null }],
                }),
              ),
            watchFingerprint: () => Effect.succeed({ status: "steady", remarks: "" }),
          }),
        );
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
        yield* reactor.start();
        yield* Queue.take(detailReads);
        yield* reactor.sweep;

        // Change headSha so watch-sync emits a follow-up thread.pull-request-link-updated event
        // carrying the still-closed snapshot; the dedupe guard must not loop.
        headSha = "bbbbbbbbbb";
        yield* orchestrator.dispatch({
          type: "thread.pull-request-link.sync",
          commandId: CommandId.make("pr-watch-stale-closed-dedupe-sync"),
          threadId,
          ...key,
          snapshot: {
            state: "closed",
            title: "Watched pull request",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: "2026-10-02T12:05:00.000Z",
            syncedAt: "2026-10-02T12:05:01.000Z",
          },
          stack: null,
        });

        yield* Queue.take(detailReads);
        yield* reactor.sweep;
        assert.equal(reads, 2);
        assert.equal(
          (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.headSha,
          "bbbbbbbbbb",
        );

        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("pr-watch-stale-closed-dedupe-end"),
          threadId,
          ...key,
          watching: false,
        });
      }),
  );

  it.effect("keeps an agent's own merge known until the read that ends its watch silently", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const { byThread } = yield* AgentPullRequestEnds.AgentPullRequestEnds;
      const { threadId, key } = yield* createWatchedThread("agent-merge");
      const baselineRead = yield* Deferred.make<void>();
      const mergeRead = yield* Deferred.make<void>();
      const hostAnswers = yield* Deferred.make<void>();
      let merged = false;
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: () =>
                Effect.gen(function* () {
                  const detail = watchedPullRequestDetail({
                    projectId: ProjectId.make(`${threadId}-project`),
                    number: key.number,
                    at: "2026-10-02T12:00:00.000Z",
                  });
                  if (!merged) return detail;
                  yield* Deferred.succeed(mergeRead, undefined);
                  yield* Deferred.await(hostAnswers);
                  return { ...detail, state: "merged" as const };
                }),
              changes: () =>
                Stream.unwrap(
                  Deferred.succeed(baselineRead, undefined).pipe(Effect.as(Stream.never)),
                ),
            }),
          ),
        ),
      );
      yield* reactor.start();
      yield* Deferred.await(baselineRead);
      merged = true;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("agent-merge-command"),
            type: "turn-item.updated",
            threadId,
            driver,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("agent-merge-command"),
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "command_execution",
              input: `gh pr merge ${key.number} --squash`,
              output: "",
              exitCode: 0,
            },
          },
        ],
      });
      yield* Deferred.await(mergeRead);
      const watchOf = Effect.map(
        orchestrator.getThreadShell(threadId),
        (thread) => thread?.pullRequests?.[0]?.watch,
      );
      assert.isDefined(yield* watchOf);
      const ends = [...(byThread.get(threadId)?.values() ?? [])];
      assert.isTrue(ends.some((end) => AgentPullRequestEnds.endsPullRequest(end, key.number)));

      yield* Deferred.succeed(hostAnswers, undefined);
      // Waits for the read in flight.
      yield* reactor.sweep;
      assert.isUndefined(yield* watchOf);
      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      assert.deepEqual(messages, []);
    }),
  );

  it.effect(
    "skips redundant detail reads for pending checks when fingerprint coversDetail, but still polls action-required",
    () =>
      Effect.gen(function* () {
        const { threadId } = yield* createWatchedThread("covers-detail-pending");
        const projectId = ProjectId.make(`${threadId}-project`);
        let detailReads = 0;
        let status = "OPEN MERGEABLE sha1 IN_PROGRESS:1";
        let checkStatus: "pending" | "action-required" | "success" = "pending";
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              layerWatchSource({
                watchFingerprint: (input) =>
                  Effect.succeed(
                    input.projectId === projectId
                      ? { status, remarks: "0  0  0", coversDetail: true }
                      : { status: "steady", remarks: "" },
                  ),
                detail: (input) =>
                  Effect.sync(() => {
                    if (input.projectId === projectId) detailReads += 1;
                    return {
                      ...watchedPullRequestDetail({
                        projectId: input.projectId,
                        number: input.number,
                        at: "2026-10-02T12:00:00.000Z",
                      }),
                      checks:
                        input.projectId === projectId
                          ? [{ name: "ci", status: checkStatus, description: null, url: null }]
                          : [{ name: "ci", status: "success", description: null, url: null }],
                    };
                  }),
              }),
            ),
          ),
        );

        yield* reactor.sweep;
        assert.strictEqual(detailReads, 1);

        // Unchanged status with coversDetail skips redundant detail fetches while checks stay pending.
        yield* TestClock.adjust("2 minutes");
        yield* reactor.sweep;
        assert.strictEqual(detailReads, 1);

        // A rollup status change triggers an immediate detail read.
        status = "OPEN MERGEABLE sha1 ACTION_REQUIRED:1";
        checkStatus = "action-required";
        yield* TestClock.adjust("2 minutes");
        yield* reactor.sweep;
        assert.strictEqual(detailReads, 2);

        // Approval-gated checks keep polling detail even when fingerprint status stays unchanged.
        yield* TestClock.adjust("2 minutes");
        yield* reactor.sweep;
        assert.strictEqual(detailReads, 3);
      }),
  );

  it.effect(
    "skips a stale synced watch read after its first read answered it, and rereads after checks reopen",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, key } = yield* createWatchedThread("stale-synced-read");
        const projectId = ProjectId.make(`${threadId}-project`);
        const detailReads = yield* Queue.unbounded<void>();
        const passCalls = yield* Queue.unbounded<void>();
        const following = yield* Deferred.make<void>();
        const detailEntered = yield* Deferred.make<void>();
        const detailRelease = yield* Deferred.make<void>();
        let holdDetail = false;
        let fingerprints = 0;
        let details = 0;
        const host = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          layerWatchSource({
            detail: (input) =>
              Effect.gen(function* () {
                if (input.projectId === projectId) {
                  details += 1;
                  yield* Queue.offer(detailReads, undefined);
                  if (holdDetail) {
                    holdDetail = false;
                    yield* Deferred.succeed(detailEntered, undefined);
                    yield* Deferred.await(detailRelease);
                  }
                }
                return {
                  ...watchedPullRequestDetail({
                    projectId: input.projectId,
                    number: input.number,
                    at: "2026-10-02T12:00:00.000Z",
                  }),
                  checks: [
                    { name: "ci", status: "success" as const, description: null, url: null },
                  ],
                };
              }),
            watchFingerprint: (input) =>
              Effect.sync(() => {
                if (input.projectId === projectId) fingerprints += 1;
                return { status: "steady", remarks: "" };
              }),
            changes: () =>
              Stream.fromEffectDrain(Deferred.succeed(following, undefined)).pipe(
                Stream.concat(Stream.never),
              ),
          }),
          Layer.effect(
            ProjectionStore.ProjectionStoreV2,
            Effect.map(ProjectionStore.ProjectionStoreV2, (store) => ({
              ...store,
              getThreadsWithPullRequests: (thread, options) =>
                (thread === undefined && options?.watchedOnly === true
                  ? Queue.offer(passCalls, undefined)
                  : Effect.void
                ).pipe(Effect.andThen(store.getThreadsWithPullRequests(thread, options))),
            })),
          ),
        );
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
        yield* reactor.start();
        // The feed starts after the first sweep has read the baseline.
        yield* Deferred.await(following);
        yield* Queue.take(passCalls);
        yield* Queue.take(detailReads);
        assert.strictEqual(fingerprints, 1);
        assert.strictEqual(details, 1);

        holdDetail = true;
        yield* orchestrator.dispatch({
          type: "thread.pull-request-watch.checks-reopen",
          commandId: CommandId.make(`${threadId}-reopen`),
          threadId,
        });
        yield* Queue.take(passCalls);
        yield* Queue.take(detailReads);
        yield* Deferred.await(detailEntered);
        // A second watch request lands while the reopened read is in flight, so its synced event
        // carries the cleared checks answer even though the read answers it before the event runs.
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`${threadId}-rewatch`),
          threadId,
          ...key,
          watching: true,
        });
        yield* Deferred.succeed(detailRelease, undefined);
        // The stale synced event runs after the in-flight read commits its watch update.
        yield* Queue.take(passCalls);
        // A later reopen is read only after that stale event finished processing.
        yield* orchestrator.dispatch({
          type: "thread.pull-request-watch.checks-reopen",
          commandId: CommandId.make(`${threadId}-reopen-again`),
          threadId,
        });
        yield* Queue.take(detailReads);
        assert.strictEqual(fingerprints, 3);
        assert.strictEqual(details, 3);
      }),
  );

  it.effect(
    "rereads only remarks when a fingerprint is unchanged and detail when status or mergeability moves",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const { threadId, watch } = yield* createWatchedThread("fingerprint-remarks");
        assert.isDefined(watch);
        const projectId = ProjectId.make(`${threadId}-project`);
        const base = Date.parse(watch.remarksThrough);
        const at = (seconds: number) =>
          DateTime.formatIso(DateTime.makeUnsafe(base + seconds * 1_000));
        let status = "OPEN MERGEABLE sha1 SUCCESS:1";
        let remarks = "0  0  0";
        let fingerprintMergeability: "mergeable" | "conflicting" = "mergeable";
        let detailMergeability: "mergeable" | "conflicting" = "mergeable";
        let comments: ReadonlyArray<PullRequestComment> = [];
        let detailReads = 0;
        let activityReads = 0;
        const mine = (input: { readonly projectId: ProjectId }) => input.projectId === projectId;
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              layerWatchSource({
                watchFingerprint: (input) =>
                  Effect.succeed(
                    mine(input)
                      ? { status, remarks, mergeability: fingerprintMergeability }
                      : { status: "steady", remarks: "" },
                  ),
                detail: (input) =>
                  Effect.sync(() => {
                    if (mine(input)) detailReads += 1;
                    return {
                      ...watchedPullRequestDetail({
                        projectId: input.projectId,
                        number: input.number,
                        at: "2026-10-02T12:00:00.000Z",
                      }),
                      checks: [
                        { name: "ci", status: "success" as const, description: null, url: null },
                      ],
                      mergeability: mine(input) ? detailMergeability : "mergeable",
                    };
                  }),
                activity: (input) =>
                  Effect.sync(() => {
                    if (mine(input)) activityReads += 1;
                    return {
                      comments: mine(input) ? comments : [],
                      commentCount: mine(input) ? comments.length : 0,
                      commentsTruncated: false,
                      reviewThreads: [],
                      commits: [],
                    };
                  }),
              }),
            ),
          ),
        );
        const summaries = Effect.map(
          orchestrator.getThreadRecords(threadId, ["messages"]),
          ({ messages }) => messages.flatMap((message) => message.notification?.summary ?? []),
        );
        const watchOf = Effect.map(
          orchestrator.getThreadShell(threadId),
          (thread) => thread?.pullRequests?.[0]?.watch,
        );

        yield* reactor.sweep;
        yield* worker.drain();
        assert.deepEqual({ detailReads, activityReads }, { detailReads: 1, activityReads: 1 });
        assert.deepEqual(yield* summaries, []);

        // A remarks fingerprint change rereads only activity, advances the watermark, and wakes.
        const comment: PullRequestComment = {
          id: "review-1",
          kind: "review-comment",
          author: { login: "reviewer", name: null, avatarUrl: null },
          body: "First review note.",
          createdAt: at(3),
          url: null,
          path: "src/index.ts",
          reviewState: null,
        };
        remarks = "1  0  0";
        comments = [comment];
        yield* reactor.sweep;
        yield* worker.drain();
        assert.deepEqual({ detailReads, activityReads }, { detailReads: 1, activityReads: 2 });
        assert.deepEqual(yield* summaries, ["#7: new comments"]);
        assert.deepEqual(
          {
            remarksThrough: (yield* watchOf)?.remarksThrough,
            remarkIds: (yield* watchOf)?.remarkIds,
            wakes: (yield* watchOf)?.wakes,
          },
          { remarksThrough: at(3), remarkIds: ["review-1"], wakes: 1 },
        );

        // Past FINGERPRINT_REREAD_MS an unchanged fingerprint rereads activity and sees edits.
        comments = [{ ...comment, editedAt: at(30), body: "Edited review note." }];
        yield* TestClock.adjust("30 minutes");
        yield* reactor.sweep;
        yield* worker.drain();
        assert.deepEqual({ detailReads, activityReads }, { detailReads: 1, activityReads: 3 });
        assert.deepEqual(yield* summaries, ["#7: new comments", "#7: new comments"]);
        assert.deepEqual(
          {
            remarksThrough: (yield* watchOf)?.remarksThrough,
            wakes: (yield* watchOf)?.wakes,
          },
          { remarksThrough: at(30), wakes: 2 },
        );

        // A status change still fetches detail immediately.
        comments = [];
        status = "OPEN MERGEABLE sha1 SUCCESS:2";
        yield* reactor.sweep;
        yield* worker.drain();
        assert.equal(detailReads, 2);
        assert.equal(activityReads, 3);

        // So does a mergeability change.
        fingerprintMergeability = "conflicting";
        detailMergeability = "conflicting";
        yield* reactor.sweep;
        yield* worker.drain();
        assert.equal(detailReads, 3);
        assert.include((yield* summaries).join("\n"), "merge conflict");
      }),
  );

  it.effect(
    "skips redundant detail reads during transient unknown mergeability in fingerprint and reads once settled differently",
    () =>
      Effect.gen(function* () {
        const { threadId } = yield* createWatchedThread("transient-unknown-mergeability");
        const projectId = ProjectId.make(`${threadId}-project`);
        let detailReads = 0;
        let headSha = "sha1";
        let fingerprintMergeability: "mergeable" | "conflicting" | "unknown" = "unknown";
        let detailMergeability: "mergeable" | "conflicting" | "unknown" = "mergeable";
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              layerWatchSource({
                watchFingerprint: (input) =>
                  Effect.succeed(
                    input.projectId === projectId
                      ? {
                          status: `OPEN ${headSha} SUCCESS:1  0`,
                          remarks: "0  0  0",
                          coversDetail: false,
                          mergeability: fingerprintMergeability,
                        }
                      : { status: "steady", remarks: "" },
                  ),
                detail: (input) =>
                  Effect.sync(() => {
                    if (input.projectId === projectId) detailReads += 1;
                    return {
                      ...watchedPullRequestDetail({
                        projectId: input.projectId,
                        number: input.number,
                        at: "2026-10-02T12:00:00.000Z",
                      }),
                      headSha: input.projectId === projectId ? headSha : "sha1",
                      mergeability:
                        input.projectId === projectId ? detailMergeability : "mergeable",
                      checks: [{ name: "ci", status: "success", description: null, url: null }],
                    };
                  }),
              }),
            ),
          ),
        );

        // Initial read reconciles the fingerprint's transient "unknown" with detail's settled "mergeable".
        yield* reactor.sweep;
        assert.strictEqual(detailReads, 1);

        // Next sweep sees "mergeable" matching detail's settled state -> no redundant detail read.
        fingerprintMergeability = "mergeable";
        yield* TestClock.adjust("2 minutes");
        yield* reactor.sweep;
        assert.strictEqual(detailReads, 1);

        // A base-branch push transiently resets GitHub mergeable to "unknown", then back to "mergeable".
        fingerprintMergeability = "unknown";
        yield* TestClock.adjust("2 minutes");
        yield* reactor.sweep;
        assert.strictEqual(detailReads, 1);

        fingerprintMergeability = "mergeable";
        yield* TestClock.adjust("2 minutes");
        yield* reactor.sweep;
        assert.strictEqual(detailReads, 1);

        // When recomputation settles to "conflicting", detail is read immediately.
        fingerprintMergeability = "conflicting";
        detailMergeability = "conflicting";
        yield* TestClock.adjust("2 minutes");
        yield* reactor.sweep;
        assert.strictEqual(detailReads, 2);

        // Another transient "unknown" while conflicting does not trigger a detail read,
        // and settling back to "mergeable" triggers one detail read to clear conflict state.
        fingerprintMergeability = "unknown";
        yield* TestClock.adjust("2 minutes");
        yield* reactor.sweep;
        assert.strictEqual(detailReads, 2);

        fingerprintMergeability = "mergeable";
        detailMergeability = "mergeable";
        yield* TestClock.adjust("2 minutes");
        yield* reactor.sweep;
        assert.strictEqual(detailReads, 3);

        // A head push whose detail is still "unknown" does not keep polling detail while
        // fingerprint reports "unknown", then reads once mergeability settles to "conflicting".
        headSha = "sha2";
        fingerprintMergeability = "unknown";
        detailMergeability = "unknown";
        yield* TestClock.adjust("2 minutes");
        yield* reactor.sweep;
        assert.strictEqual(detailReads, 4);

        yield* TestClock.adjust("2 minutes");
        yield* reactor.sweep;
        assert.strictEqual(detailReads, 4);

        fingerprintMergeability = "conflicting";
        detailMergeability = "conflicting";
        yield* TestClock.adjust("2 minutes");
        yield* reactor.sweep;
        assert.strictEqual(detailReads, 5);
      }),
  );

  it.effect("uses background process lanes on sweeps and host-change reads", () =>
    Effect.gen(function* () {
      const { threadId, key } = yield* createWatchedThread("background-lanes");
      const projectId = ProjectId.make(`${threadId}-project`);
      const flags = yield* Queue.unbounded<{
        readonly background: boolean;
        readonly backgroundGit: boolean;
      }>();
      const events = yield* Queue.unbounded<void>();
      const following = yield* Deferred.make<void>();
      let fingerprints = 0;
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: () =>
                Effect.gen(function* () {
                  yield* Queue.offer(flags, {
                    background: yield* VcsProcess.Background,
                    backgroundGit: yield* VcsProcess.BackgroundGitWork,
                  });
                  return watchedPullRequestDetail({
                    projectId,
                    number: key.number,
                    at: "2026-10-02T12:00:00.000Z",
                  });
                }),
              watchFingerprint: () =>
                Effect.sync(() => ({ status: String(++fingerprints), remarks: "" })),
              changes: () =>
                Stream.fromEffectDrain(Deferred.succeed(following, undefined)).pipe(
                  Stream.concat(Stream.fromQueue(events)),
                ),
            }),
          ),
        ),
      );
      yield* reactor.start();
      yield* Deferred.await(following);
      assert.deepEqual(yield* Queue.take(flags), { background: true, backgroundGit: true });
      yield* Queue.offer(events, undefined);
      assert.deepEqual(yield* Queue.take(flags), { background: true, backgroundGit: true });
    }),
  );

  it.effect(
    "pauses watch polling while a thread is snoozed and resumes after the snooze expires",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId } = yield* createWatchedThread("snoozed");
        const projectId = ProjectId.make(`${threadId}-project`);
        const following = yield* Deferred.make<void>();
        let fingerprints = 0;
        let details = 0;
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              layerWatchSource({
                detail: (input) =>
                  Effect.sync(() => {
                    if (input.projectId === projectId) details += 1;
                    return {
                      ...watchedPullRequestDetail({
                        projectId: input.projectId,
                        number: input.number,
                        at: "2026-10-02T12:00:00.000Z",
                      }),
                      checks: [
                        { name: "ci", status: "success" as const, description: null, url: null },
                      ],
                    };
                  }),
                watchFingerprint: (input) =>
                  Effect.sync(() => {
                    if (input.projectId === projectId) fingerprints += 1;
                    return { status: "steady", remarks: "" };
                  }),
                changes: () =>
                  Stream.fromEffectDrain(Deferred.succeed(following, undefined)).pipe(
                    Stream.concat(Stream.never),
                  ),
              }),
            ),
          ),
        );
        yield* reactor.start();
        yield* Deferred.await(following);
        const initialReads = details;
        const initialFingerprints = fingerprints;
        assert.isAbove(initialReads, 0);
        assert.isAbove(initialFingerprints, 0);

        const now = yield* DateTime.now;
        yield* orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make(`${threadId}-snooze`),
          threadId,
          snoozedUntil: DateTime.formatIso(DateTime.add(now, { minutes: 10 })),
        });

        // Snoozed threads are skipped before any host detail/fingerprint request, but keep the watch.
        yield* reactor.sweep;
        assert.equal(details, initialReads);
        assert.equal(fingerprints, initialFingerprints);
        assert.isDefined((yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch);

        // Advance past snoozedUntil: the next sweep resumes polling automatically.
        yield* TestClock.adjust("11 minutes");
        yield* reactor.sweep;
        assert.isAbove(details, initialReads);
        assert.isAbove(fingerprints, initialFingerprints);
      }),
  );

  it.effect("keeps polling an armed auto-merge while its thread is snoozed", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId: plainThreadId } = yield* createWatchedThread("snoozed-plain");
      const autoThreadId = ThreadId.make("pr-wake-snoozed-auto-merge");
      const autoProjectId = ProjectId.make(`${autoThreadId}-project`);
      const now = DateTime.formatIso(yield* DateTime.now);
      const autoKey = { host: "github.com", repository: "pingdotgg/t3code", number: 77 };
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${autoThreadId}-create`),
        threadId: autoThreadId,
        projectId: autoProjectId,
        title: "Snoozed auto-merge",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature",
        worktreePath: process.cwd(),
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`${autoThreadId}-arm`),
        threadId: autoThreadId,
        ...autoKey,
        watching: true,
        until: "merged",
        checksPending: true,
        headSha: "abc1234def",
        link: { url: "https://github.com/pingdotgg/t3code/pull/77", source: "manual" },
        autoMerge: {
          settleOnMerge: true,
          mergeMethod: "squash",
          pinnedHeadSha: "abc1234def",
          armedAt: now,
        },
      });

      const following = yield* Deferred.make<void>();
      const reads = new Map<ProjectId, number>();
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: (input) =>
                Effect.sync(() => {
                  reads.set(input.projectId, (reads.get(input.projectId) ?? 0) + 1);
                  const detail = watchedPullRequestDetail({
                    projectId: input.projectId,
                    number: input.number,
                    at: "2026-10-02T12:00:00.000Z",
                  });
                  return {
                    ...detail,
                    capabilities: {
                      ...detail.capabilities,
                      actions: ["merge" as const],
                      mergeMethods: ["merge" as const, "squash" as const, "rebase" as const],
                    },
                    viewerPermissions: {
                      ...detail.viewerPermissions,
                      actions: ["merge" as const],
                    },
                    checks: [
                      { name: "ci", status: "pending" as const, description: null, url: null },
                    ],
                  };
                }),
              watchFingerprint: () => Effect.succeed({ status: "steady", remarks: "" }),
              changes: () =>
                Stream.fromEffectDrain(Deferred.succeed(following, undefined)).pipe(
                  Stream.concat(Stream.never),
                ),
            }),
          ),
        ),
      );
      yield* reactor.start();
      yield* Deferred.await(following);
      const plainProjectId = ProjectId.make(`${plainThreadId}-project`);
      const initialPlain = reads.get(plainProjectId) ?? 0;
      const initialAuto = reads.get(autoProjectId) ?? 0;
      assert.isAbove(initialPlain, 0);
      assert.isAbove(initialAuto, 0);

      const snoozedUntil = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 10 }));
      for (const [threadId, suffix] of [
        [plainThreadId, "plain"],
        [autoThreadId, "auto"],
      ] as const) {
        yield* orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make(`${threadId}-snooze-${suffix}`),
          threadId,
          snoozedUntil,
        });
      }

      yield* reactor.sweep;
      assert.strictEqual(reads.get(plainProjectId) ?? 0, initialPlain);
      assert.isAbove(reads.get(autoProjectId) ?? 0, initialAuto);
      assert.isDefined(
        (yield* orchestrator.getThreadShell(autoThreadId))?.pullRequests?.[0]?.watch?.autoMerge,
      );
    }),
  );
});
