import { expect, it } from "@effect/vitest";
import {
  CheckpointRef,
  ProjectId,
  VerificationAttemptId,
  VerificationRunId,
  SourceControlProviderKind,
  WorkItemId,
  WorkItem,
  type DeliveryEvidence,
  type DeliveryScope,
  type RequirementIssueDetail,
  type IssueProvider,
  type WorkItemDelivery,
  type PullRequestRef,
  type PullRequestSummary,
  WorkItemError,
  RequirementIssueError,
  ThreadId,
  DEFAULT_SERVER_SETTINGS,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { fakeSourceControlProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Providers from "../sourceControl/SourceControlProviderRegistry.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Issues from "../sourceControl/IssueService.ts";
import * as MeituanExternalStatusCache from "../persistence/MeituanExternalStatusCache.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as WorkItems from "./WorkItemService.ts";
import * as Mcm from "./McmReleaseService.ts";
import * as PlusRelease from "./PlusReleaseService.ts";
import * as DeliveryCommitVerification from "./DeliveryCommitVerificationService.ts";
import * as DeliverySync from "./DeliverySyncReactor.ts";
import * as Settings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { resolveDeliveryWorkItemStatus } from "./deliveryDecision.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
const encodeItemJson = Schema.encodeEffect(Schema.fromJsonString(WorkItem));
const isWorkItemError = Schema.is(WorkItemError);

const meituanPrUrl = (number: number) =>
  `https://dev.sankuai.com/code/repo-detail/SA/Web/pr/${number}/overview`;

const meituanPrSummary = (input: PullRequestRef, state: "open" | "merged"): PullRequestSummary => ({
  provider: SourceControlProviderKind.make("meituan"),
  projectId: input.projectId,
  repository: input.repository,
  number: input.number,
  title: "PR",
  url: `https://dev.sankuai.com/code/repo-detail/${input.repository}/pr/${input.number}/overview`,
  state,
  headBranch: "feature",
  baseBranch: "main",
  updatedAt: "2026-11-13T00:00:00.000Z",
  ...(state === "merged" ? { mergedAt: "2026-11-13T00:00:00.000Z" } : {}),
});

interface SetupOptions {
  readonly prs?: ReadonlyArray<string>;
  readonly linkUrl?: (url: string, index: number) => string;
  readonly settled?: boolean;
  readonly reopen?: boolean;
  readonly planIds?: ReadonlyArray<string>;
  readonly detail?: Partial<RequirementIssueDetail>;
  readonly delivery?: Partial<WorkItemDelivery>;
  readonly item?: Partial<Pick<WorkItem, "status" | "acceptedAt" | "version" | "submission">>;
  readonly sourcePullRequestLinks?: boolean;
  readonly readMcm?: (input: {
    readonly planId: string;
    readonly services: DeliveryScope["changedServices"];
    readonly published: number;
  }) => Effect.Effect<DeliveryEvidence["releases"], Mcm.McmReleaseError> | undefined;
  readonly summary?: PullRequestService.PullRequestService["Service"]["summary"];
  readonly prAnchor?: (
    url: string,
    index: number,
  ) =>
    | {
        readonly headSha?: string;
        readonly mergeCommitSha?: string;
        readonly baseBranch?: string;
        readonly mergedAt?: string;
        readonly title?: string;
      }
    | undefined;
  readonly inspectMcm?: (input: {
    readonly planId: string;
    readonly services: DeliveryScope["changedServices"];
    readonly forceRefresh?: boolean;
  }) => Effect.Effect<Mcm.McmPlanInspection, Mcm.McmReleaseError> | undefined;
  readonly findPlanByPipelineId?: (input: {
    readonly appkey: string;
    readonly target: string;
    readonly pipelineId: string;
    readonly forceRefresh?: boolean;
  }) => Effect.Effect<string | null, never>;
  readonly plus?: PlusRelease.PlusReleaseService["Service"]["inspectLiveRelease"];
  readonly commitVerification?: {
    readonly resolveAnchor?: DeliveryCommitVerification.DeliveryCommitVerificationService["Service"]["resolveMergedPullRequestAnchor"];
    readonly verify?: DeliveryCommitVerification.DeliveryCommitVerificationService["Service"]["verifyCommitDeployed"];
  };
  readonly issueProjectSources?: Record<
    string,
    ReadonlyArray<{
      readonly provider: "github" | "meituan";
      readonly host: string;
      readonly scope: string;
    }>
  >;
  readonly issueService?: (deps: {
    readonly cacheLayer: Layer.Layer<MeituanExternalStatusCache.MeituanExternalStatusCache>;
    readonly settingsLayer: Layer.Layer<Settings.ServerSettingsService>;
  }) => Layer.Layer<Issues.IssueService>;
}

function setup(
  provider: IssueProvider,
  mergedCount?: number,
  invalidCompletion = false,
  setting: "meituanIntegrationEnabled" | "meituanRequirementsEnabled" = "meituanIntegrationEnabled",
  options: SetupOptions = {},
) {
  const sourceId = ThreadId.make("source");
  const prs = options.prs ?? [
    "https://github.com/acme/app/pull/1",
    "https://github.com/acme/app/pull/2",
  ];
  let currentMergedCount = mergedCount;
  let threadSettled = options.settled ?? false;
  let published = 0;
  let item: WorkItem = {
    id: WorkItemId.make("delivery-1"),
    projectId: ProjectId.make("project-1"),
    title: "Deliver feature",
    description: "",
    constraints: [],
    acceptanceCriteria: [],
    specRevision: 1,
    version: 1,
    status: "todo",
    priority: "P2",
    archived: false,
    sources: [{ threadId: sourceId, title: "Source" }],
    executions: [],
    submission: null,
    acceptedAt: null,
    ...options.item,
    createdAt: "2026-11-13T00:00:00.000Z",
    updatedAt: "2026-11-13T00:00:00.000Z",
    delivery: {
      issue: {
        provider,
        repository: provider === "github" ? "acme/app" : "123",
        id: "1",
        url:
          provider === "github"
            ? "https://github.com/acme/app/issues/1"
            : "https://mep.sankuai.com/app/ones/space/123/workItem/requirement/detail/1",
      },
      scope: {
        revision: 1,
        confirmedRevision: 1,
        requiredPullRequests: mergedCount === undefined ? [] : prs,
        changedServices:
          provider === "meituan"
            ? [
                { appkey: "acme.api", target: "prod", revision: prs[0]! },
                { appkey: "acme.worker", target: "prod", revision: prs[1]! },
              ]
            : [],
      },
      evidence: {
        pullRequests: [],
        releases: [],
        planIds: options.planIds ?? (provider === "meituan" ? ["123"] : []),
        anomaly: null,
      },
      completionState: invalidCompletion ? "open" : "completed",
      ...(options.reopen ? { reopenRequest: { scopeRevision: 1, state: "open" } } : {}),
      ...options.delivery,
    },
  };
  let closed = 0;
  let reads = 0;
  let threadShellReads = 0;
  const readTransitions: boolean[] = [];
  const issueReadCalls: Array<{
    readonly includeTransitions: boolean;
    readonly forceRefresh?: boolean;
  }> = [];
  const mcmReadForceRefresh: Array<boolean | undefined> = [];
  let mcmReads = 0;
  let mcmFailure: Mcm.McmReleaseError["reason"] | undefined;
  let failWrite = false;
  let enabled = true;
  let onGetHandler: ((id: WorkItemId) => Effect.Effect<void>) | undefined;
  let onReadHandler: (() => Effect.Effect<void>) | undefined;
  let onMcmReadHandler: (() => Effect.Effect<void>) | undefined;
  let onRecordHandler: ((item: WorkItem) => Effect.Effect<void>) | undefined;
  let issueProjectSources = options.issueProjectSources;
  let issueReadFailure: RequirementIssueError["reason"] | undefined;
  let detail: RequirementIssueDetail = {
    id: "1",
    url: item.delivery!.issue.url,
    title: item.title,
    state: "open",
    stateCategory: "todo",
    type: "issue",
    assignees: [],
    priority: "",
    updatedAt: "",
    body: "",
    bodyFormat: "markdown",
    transitions: [{ value: "completed", label: "Complete", category: "DONE" }],
    ...options.detail,
  };
  let mutateCalls = 0;
  const settingsLayer = Layer.mock(Settings.ServerSettingsService)({
    getSettings: Effect.sync(() => ({
      ...DEFAULT_SERVER_SETTINGS,
      meituanIntegrationEnabled: true,
      [setting]: enabled,
      ...(issueProjectSources === undefined ? {} : { issueProjectSources }),
    })),
  });
  const deps = Layer.unwrap(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const cacheLayer = MeituanExternalStatusCache.layer.pipe(
        Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
        Layer.provide(settingsLayer),
      );
      const issueLayer = options.issueService
        ? options.issueService({ cacheLayer, settingsLayer })
        : Layer.mock(Issues.IssueService)({
            read: (input) =>
              Effect.gen(function* () {
                reads++;
                readTransitions.push(input.includeTransitions ?? true);
                issueReadCalls.push({
                  includeTransitions: input.includeTransitions ?? true,
                  ...(input.forceRefresh === undefined ? {} : { forceRefresh: input.forceRefresh }),
                });
                if (issueReadFailure !== undefined)
                  return yield* new RequirementIssueError({
                    operation: "resolve",
                    reason: issueReadFailure,
                  });
                if (onReadHandler) yield* onReadHandler();
                return detail;
              }),
            setState: (input) =>
              failWrite
                ? Effect.fail(
                    new RequirementIssueError({ operation: "setState", reason: "unavailable" }),
                  )
                : Effect.sync(() => {
                    closed++;
                    detail = {
                      ...detail,
                      state: input.state,
                      stateCategory: input.state === "open" ? "todo" : "done",
                    };
                    return detail;
                  }),
          });
      return Layer.mergeAll(
        settingsLayer,
        cacheLayer,
        issueLayer,
        Layer.mock(Threads.ThreadManagementService)({
          getThreadShell: () =>
            Effect.sync(() => {
              threadShellReads += 1;
              return {
                ...liveThreadShell(sourceId),
                settledOverride: threadSettled ? ("settled" as const) : null,
                pullRequests:
                  options.sourcePullRequestLinks === false
                    ? []
                    : prs.map((url, index) => {
                        const parsed = sourceControlDefinitions.parseChangeRequestUrl(url)?.link;
                        const anchor = options.prAnchor?.(url, index);
                        return {
                          host: parsed?.host ?? "github.com",
                          repository: parsed?.repository ?? "acme/app",
                          number: parsed?.number ?? index + 1,
                          url: options.linkUrl ? options.linkUrl(url, index) : url,
                          source: "agent" as const,
                          linkedAt: item.createdAt,
                          stack: null,
                          snapshot: {
                            state:
                              index < (currentMergedCount ?? 0)
                                ? ("merged" as const)
                                : ("open" as const),
                            title: anchor?.title ?? "Feature",
                            headBranch: "feature",
                            baseBranch: anchor?.baseBranch ?? "main",
                            isDraft: false,
                            updatedAt: null,
                            syncedAt: item.updatedAt,
                            ...(anchor?.headSha ? { headSha: anchor.headSha } : {}),
                            ...(anchor?.mergeCommitSha
                              ? { mergeCommitSha: anchor.mergeCommitSha }
                              : {}),
                            ...(anchor?.mergedAt ? { mergedAt: anchor.mergedAt } : {}),
                          },
                        };
                      }),
              };
            }),
        }),
        Layer.mock(Mcm.McmReleaseService)({
          ...(options.inspectMcm === undefined
            ? {}
            : {
                inspect: (planId, services, inspectOptions) =>
                  options.inspectMcm!({
                    planId,
                    services,
                    ...(inspectOptions?.forceRefresh === true
                      ? { forceRefresh: true }
                      : { forceRefresh: false }),
                  }) ??
                  Effect.fail(
                    new Mcm.McmReleaseError({
                      reason: "invalid-plan",
                      cause: new Error("No inspect fixture"),
                    }),
                  ),
              }),
          ...(options.findPlanByPipelineId === undefined
            ? {}
            : { findPlanByPipelineId: options.findPlanByPipelineId }),

          read: (planId, services, readOptions) =>
            Effect.gen(function* () {
              mcmReads++;
              mcmReadForceRefresh.push(readOptions?.forceRefresh);
              if (onMcmReadHandler) yield* onMcmReadHandler();
              if (options.readMcm !== undefined) {
                const custom = options.readMcm({ planId, services, published });
                if (custom !== undefined) return yield* custom;
              }
              if (mcmFailure !== undefined) {
                return yield* new Mcm.McmReleaseError({
                  reason: mcmFailure,
                  cause: new Error("MCM plan unavailable"),
                });
              }
              return (item.delivery?.scope.changedServices ?? [])
                .slice(0, published)
                .map((service) => ({ ...service, planId, completed: true }));
            }),
        }),
        Layer.mock(WorkItems.WorkItemService)({
          withDeliveryCompletionLock: (_id, effect) => effect,
          get: (id) =>
            onGetHandler ? onGetHandler(id).pipe(Effect.as(item)) : Effect.succeed(item),
          mutate: () =>
            Effect.sync(() => {
              mutateCalls++;
              return { item, replayed: false };
            }),
          recordDelivery: (_id, version, delivery) =>
            Effect.gen(function* () {
              if (version !== item.version)
                return yield* new WorkItemError({ code: "conflict", message: "Changed" });
              item = {
                ...item,
                status: resolveDeliveryWorkItemStatus(item, delivery),
                delivery,
                version: item.version + 1,
              };
              const json = yield* encodeItemJson(item);
              yield* sql`UPDATE work_items SET item_json = ${json} WHERE id = ${item.id}`;
              if (onRecordHandler) yield* onRecordHandler(item);
              return item;
            }).pipe(
              Effect.mapError((cause) =>
                isWorkItemError(cause)
                  ? cause
                  : new WorkItemError({
                      code: "persistence",
                      message: "Fixture persistence failed",
                      cause,
                    }),
              ),
            ),
        }),
        ...(options.summary === undefined
          ? []
          : [
              Layer.succeed(PullRequestService.PullRequestService, {
                summary: options.summary,
              } as unknown as PullRequestService.PullRequestService["Service"]),
            ]),
        ...(options.plus === undefined
          ? []
          : [
              Layer.succeed(PlusRelease.PlusReleaseService, {
                inspectLiveRelease: options.plus,
              }),
            ]),
        ...(options.commitVerification === undefined
          ? []
          : [
              Layer.succeed(DeliveryCommitVerification.DeliveryCommitVerificationService, {
                resolveMergedPullRequestAnchor:
                  options.commitVerification.resolveAnchor ??
                  ((input) =>
                    Effect.succeed({
                      mergeCommitSha: null,
                      mergedAt: null,
                      headSha: input.headSha ?? null,
                      baseBranch: input.baseBranch ?? null,
                      cwd: null,
                    })),
                verifyCommitDeployed:
                  options.commitVerification.verify ??
                  (() => Effect.succeed({ status: "deployed" as const })),
              }),
            ]),
      );
    }),
  );
  return {
    layer: DeliverySync.layer.pipe(
      Layer.tap(() => TestClock.adjust("0 seconds")),
      Layer.provideMerge(deps),
      Layer.provideMerge(Sqlite.layerMemory),
    ),
    item: () => item,
    detail: () => detail,
    closed: () => closed,
    mutates: () => mutateCalls,
    reads: () => reads,
    threadShellReads: () => threadShellReads,
    readTransitions: () => readTransitions,
    issueReadCalls: () => issueReadCalls,
    mcmReads: () => mcmReads,
    mcmReadForceRefresh: () => mcmReadForceRefresh,
    failMcm: (reason: Mcm.McmReleaseError["reason"]) => {
      mcmFailure = reason;
    },
    recoverMcm: () => {
      mcmFailure = undefined;
    },
    failIssueRead: (reason: RequirementIssueError["reason"]) => {
      issueReadFailure = reason;
    },
    recoverIssueRead: () => {
      issueReadFailure = undefined;
    },
    setIssueProjectSources: (sources: SetupOptions["issueProjectSources"]) => {
      issueProjectSources = sources;
    },
    edit: () =>
      Effect.gen(function* () {
        item = { ...item, title: "Changed title", version: item.version + 1 };
        const sql = yield* SqlClient.SqlClient;
        const json = yield* encodeItemJson(item);
        yield* sql`UPDATE work_items SET item_json = ${json} WHERE id = ${item.id}`;
      }),
    setPlanIds: (planIds: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        item = {
          ...item,
          delivery: {
            ...item.delivery!,
            evidence: { ...item.delivery!.evidence, planIds: [...planIds] },
          },
          version: item.version + 1,
        };
        const sql = yield* SqlClient.SqlClient;
        const json = yield* encodeItemJson(item);
        yield* sql`UPDATE work_items SET item_json = ${json} WHERE id = ${item.id}`;
      }),
    setDelivery: (patch: Partial<WorkItemDelivery>) =>
      Effect.gen(function* () {
        item = {
          ...item,
          delivery: { ...item.delivery!, ...patch },
          version: item.version + 1,
        };
        const sql = yield* SqlClient.SqlClient;
        const json = yield* encodeItemJson(item);
        yield* sql`UPDATE work_items SET item_json = ${json} WHERE id = ${item.id}`;
      }),
    enableMeituan: (value: boolean) => {
      enabled = value;
    },
    publish: (count: number) => {
      published = count;
    },
    failWrite: (value = true) => {
      failWrite = value;
    },
    reopen: () => {
      detail = { ...detail, state: "open", stateCategory: "todo" };
    },
    setMergedCount: (count: number) => {
      currentMergedCount = count;
    },
    setThreadSettled: (value: boolean) => {
      threadSettled = value;
    },
    onGet: (handler: (id: WorkItemId) => Effect.Effect<void>) => {
      onGetHandler = handler;
    },
    onRead: (handler: () => Effect.Effect<void>) => {
      onReadHandler = handler;
    },
    onMcmRead: (handler: () => Effect.Effect<void>) => {
      onMcmReadHandler = handler;
    },
    onRecord: (handler: (updated: WorkItem) => Effect.Effect<void>) => {
      onRecordHandler = handler;
    },
  };
}

function backlog(
  read: (id: string) => Effect.Effect<void, RequirementIssueError>,
  options?: {
    readonly mergedCount?: number;
    readonly getThreadShell?: Threads.ThreadManagementService["Service"]["getThreadShell"];
  },
) {
  const base = setup("github", options?.mergedCount);
  const items = new Map<WorkItemId, WorkItem>();
  const deps = Layer.unwrap(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return Layer.mergeAll(
        Layer.mock(Settings.ServerSettingsService)({
          getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        }),
        Layer.mock(Threads.ThreadManagementService)({
          getThreadShell: options?.getThreadShell ?? ((id) => Effect.succeed(liveThreadShell(id))),
        }),
        Layer.mock(Mcm.McmReleaseService)({}),
        Layer.mock(Issues.IssueService)({
          read: ({ id }) => read(id).pipe(Effect.as(base.detail())),
        }),
        Layer.mock(WorkItems.WorkItemService)({
          withDeliveryCompletionLock: (_id, effect) => effect,
          get: (id) => Effect.sync(() => items.get(id)!),
          recordDelivery: (id, version, delivery) =>
            Effect.gen(function* () {
              const current = items.get(id)!;
              if (current.version !== version)
                return yield* new WorkItemError({ code: "conflict", message: "Changed" });
              const updated = {
                ...current,
                status: resolveDeliveryWorkItemStatus(current, delivery),
                version: version + 1,
                delivery,
              };
              const json = yield* encodeItemJson(updated);
              yield* sql`UPDATE work_items SET item_json = ${json} WHERE id = ${id}`;
              items.set(id, updated);
              return updated;
            }).pipe(Effect.orDie),
        }),
      );
    }),
  );
  return {
    layer: DeliverySync.layer.pipe(
      Layer.tap(() => TestClock.adjust("0 seconds")),
      Layer.provideMerge(deps),
      Layer.provideMerge(Sqlite.layerMemory),
    ),
    seed: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (let index = 1; index <= 5; index++) {
        const id = WorkItemId.make(String(index));
        const item = {
          ...base.item(),
          id,
          sources: [{ threadId: ThreadId.make(`source-${id}`), title: `Source ${id}` }],
          delivery: {
            ...base.item().delivery!,
            issue: {
              ...base.item().delivery!.issue,
              id,
              url: `https://github.com/acme/app/issues/${id}`,
            },
          },
        };
        items.set(id, item);
        const json = yield* encodeItemJson(item);
        yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      }
    }),
  };
}

it.effect("yields between delivery batches without interrupting them, then resumes fairly", () =>
  Effect.gen(function* () {
    const started = yield* Queue.unbounded<string>();
    const release = yield* Deferred.make<void>();
    const reads: string[] = [];
    const test = backlog((id) =>
      Effect.gen(function* () {
        reads.push(id);
        yield* Queue.offer(started, id);
        if (id === "1" || id === "2") yield* Deferred.await(release);
        if (id === "1")
          return yield* new RequirementIssueError({ operation: "read", reason: "unavailable" });
      }),
    );
    yield* Effect.gen(function* () {
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* sync.drain();
      yield* TestClock.adjust("0 seconds");
      yield* test.seed;
      const drain = yield* sync.drain().pipe(Effect.forkChild);
      expect(yield* Queue.take(started)).toBe("1");
      expect(yield* Queue.take(started)).toBe("2");
      yield* TestClock.adjust("31 seconds");
      expect(reads).toEqual(["1", "2"]);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(drain);
      expect(reads).toEqual(["1", "2"]);

      yield* sync.drain();
      expect(reads).toEqual(["1", "2", "3", "4", "5", "2"]);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM work_items WHERE id = '2'`;
      yield* sync.drain();
      expect(reads.slice(6)).toEqual(["3", "4", "5"]);
    }).pipe(Effect.provide(test.layer));
  }).pipe(Effect.scoped),
);

it.effect("packs due delivery items into full concurrency batches across skipped rows", () =>
  Effect.gen(function* () {
    const started = yield* Queue.unbounded<string>();
    const release = yield* Deferred.make<void>();
    const reads: string[] = [];
    let holdSecondDrain = false;
    const test = backlog((id) =>
      Effect.gen(function* () {
        reads.push(id);
        if (!holdSecondDrain) {
          if (id === "2")
            return yield* new RequirementIssueError({ operation: "read", reason: "unavailable" });
          return;
        }
        yield* Queue.offer(started, id);
        if (id === "1" || id === "3") yield* Deferred.await(release);
      }),
    );
    yield* Effect.gen(function* () {
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* sync.drain();
      yield* TestClock.adjust("0 seconds");
      yield* test.seed;
      // Put item "2" into failure backoff while leaving "1", "3", "4", "5" due.
      yield* sync.drain();
      expect(reads).toEqual(["1", "2", "3", "4", "5"]);

      holdSecondDrain = true;
      const drain = yield* sync.drain().pipe(Effect.forkChild);
      // Both "1" and "3" must start before release, skipping backed-off "2" instead of wasting a slot.
      expect(yield* Queue.take(started)).toBe("1");
      expect(yield* Queue.take(started)).toBe("3");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(drain);
      expect(reads.slice(5)).toEqual(["1", "3", "4", "5"]);
    }).pipe(Effect.provide(test.layer));
  }).pipe(Effect.scoped),
);

it.effect(
  "isolates thread-shell read errors during steady-poll batch packing without dropping packed or later items",
  () =>
    Effect.gen(function* () {
      const reads: string[] = [];
      let failThread2 = false;
      const test = backlog(
        (id) =>
          Effect.sync(() => {
            reads.push(id);
          }),
        {
          mergedCount: 0,
          getThreadShell: (threadId) =>
            failThread2 && threadId === ThreadId.make("source-2")
              ? Effect.fail(new OrchestratorProjectionError({ threadId }))
              : Effect.succeed(liveThreadShell(threadId)),
        },
      );
      yield* Effect.gen(function* () {
        const sync = yield* DeliverySync.DeliverySyncReactor;
        yield* sync.drain();
        yield* TestClock.adjust("0 seconds");
        yield* test.seed;
        // Put items 1..5 into awaiting_merge steady poll (5-minute cadence).
        yield* sync.drain();
        expect(reads).toEqual(["1", "2", "3", "4", "5"]);

        // Make items "1" and "3" due again via version bump while "2" fails getThreadShell during
        // the background drain's steady-poll PR snapshot check.
        const itemsService = yield* WorkItems.WorkItemService;
        for (const id of ["1", "3"] as const) {
          const current = yield* itemsService.get(WorkItemId.make(id));
          yield* itemsService.recordDelivery(current.id, current.version, {
            ...current.delivery!,
            syncError: null,
          });
        }
        failThread2 = true;

        // Trigger the background drain (respectSteadyPollInterval = true).
        yield* TestClock.adjust("1 minute");
        expect(reads.slice(5)).toEqual(["1", "3"]);
      }).pipe(Effect.provide(test.layer));
    }).pipe(Effect.scoped),
);

it.effect("allows manual delivery refresh before the rest of a slow backlog", () =>
  Effect.gen(function* () {
    const started = yield* Queue.unbounded<string>();
    const release = yield* Deferred.make<void>();
    const reads: string[] = [];
    const test = backlog((id) =>
      Effect.gen(function* () {
        reads.push(id);
        yield* Queue.offer(started, id);
        if (id === "1" || id === "2") yield* Deferred.await(release);
      }),
    );
    yield* Effect.gen(function* () {
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* sync.drain();
      yield* TestClock.adjust("0 seconds");
      yield* test.seed;
      const drain = yield* sync.drain().pipe(Effect.forkChild);
      yield* Queue.take(started);
      yield* Queue.take(started);
      const manual = yield* sync.refresh(WorkItemId.make("5")).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(manual);
      yield* Fiber.join(drain);
      expect(reads.slice(0, 3)).toEqual(["1", "2", "5"]);
    }).pipe(Effect.provide(test.layer));
  }).pipe(Effect.scoped),
);

it.effect("advances an idle slot to the next due item while a slow item is still in flight", () =>
  Effect.gen(function* () {
    const started = yield* Queue.unbounded<string>();
    const release = yield* Deferred.make<void>();
    const reads: string[] = [];
    const test = backlog((id) =>
      Effect.gen(function* () {
        reads.push(id);
        yield* Queue.offer(started, id);
        if (id === "1") yield* Deferred.await(release);
        if (id === "2")
          return yield* new RequirementIssueError({ operation: "read", reason: "unavailable" });
      }),
    );
    yield* Effect.gen(function* () {
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* sync.drain();
      yield* TestClock.adjust("0 seconds");
      yield* test.seed;
      const drain = yield* sync.drain().pipe(Effect.forkChild);
      expect(yield* Queue.take(started)).toBe("1");
      expect(yield* Queue.take(started)).toBe("2");
      // Item 2 fails fast, so its slot picks up item 3 before slow item 1 is released.
      expect(yield* Queue.take(started)).toBe("3");
      expect(reads).toContain("3");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(drain);
      expect(reads.slice(0, 3)).toEqual(["1", "2", "3"]);
    }).pipe(Effect.provide(test.layer));
  }).pipe(Effect.scoped),
);

it.effect(
  "runs periodic drains in background process lanes while manual refresh stays foreground",
  () =>
    Effect.gen(function* () {
      const flags = yield* Queue.unbounded<{
        readonly background: boolean;
        readonly backgroundGit: boolean;
      }>();
      const test = backlog(() =>
        Effect.gen(function* () {
          yield* Queue.offer(flags, {
            background: yield* VcsProcess.Background,
            backgroundGit: yield* GitVcsDriver.BackgroundGitWork,
          });
        }),
      );
      yield* Effect.gen(function* () {
        const sync = yield* DeliverySync.DeliverySyncReactor;
        yield* sync.drain();
        yield* TestClock.adjust("0 seconds");
        yield* test.seed;
        yield* TestClock.adjust("1 minute");
        for (let index = 0; index < 5; index++) {
          expect(yield* Queue.take(flags)).toEqual({
            background: true,
            backgroundGit: true,
          });
        }
        yield* sync.refresh(WorkItemId.make("1"));
        expect(yield* Queue.take(flags)).toEqual({
          background: false,
          backgroundGit: false,
        });
      }).pipe(Effect.provide(test.layer));
    }).pipe(Effect.scoped),
);

it.effect("keeps backoff for failures beyond a drain's time budget", () =>
  Effect.gen(function* () {
    const started = yield* Queue.unbounded<string>();
    const release = yield* Deferred.make<void>();
    const reads: string[] = [];
    let hold = false;
    const test = backlog((id) =>
      Effect.gen(function* () {
        reads.push(id);
        if (hold && (id === "1" || id === "2")) {
          yield* Queue.offer(started, id);
          yield* Deferred.await(release);
        }
        if (id === "5")
          return yield* new RequirementIssueError({ operation: "read", reason: "unavailable" });
      }),
    );
    yield* Effect.gen(function* () {
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* sync.drain();
      yield* TestClock.adjust("0 seconds");
      yield* test.seed;
      yield* sync.drain();
      expect(reads).toEqual(["1", "2", "3", "4", "5"]);
      hold = true;
      const drain = yield* sync.drain().pipe(Effect.forkChild);
      yield* Queue.take(started);
      yield* Queue.take(started);
      yield* TestClock.adjust("31 seconds");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(drain);
      yield* sync.drain();
      expect(reads.filter((id) => id === "5")).toHaveLength(1);
    }).pipe(Effect.provide(test.layer));
  }).pipe(Effect.scoped),
);

it.effect("does not complete an empty scope, including after repeated synchronization", () => {
  const test = setup("github");
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const item = test.item();
    const json = yield* encodeItemJson(item);
    yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
    const sync = yield* DeliverySync.DeliverySyncReactor;
    yield* sync.drain();
    yield* sync.drain();
    expect(test.closed()).toBe(0);
    expect(test.item().delivery?.syncedRevision).toBeUndefined();
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "closes GitHub once only when all necessary PRs merged and respects a manual reopen",
  () => {
    const test = setup("github", 2);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* sync.drain();
      yield* sync.drain();
      expect(test.closed()).toBe(1);
      expect(test.item().delivery?.syncedRevision).toBe(1);
      expect(test.item().status).toBe("done");
      expect(test.item().acceptedAt).toBeNull();
      yield* sync.drain();
      const stableVersion = test.item().version;
      yield* sync.drain();
      expect(test.item().version).toBe(stableVersion);
      expect(test.item().status).toBe("done");
      test.reopen();
      yield* sync.drain();
      expect(test.closed()).toBe(1);
      expect(test.item().delivery?.evidence.anomaly).toContain("reopened");
      expect(test.item().status).toBe("in_progress");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("refreshes merged PRs without closing the issue before verified acceptance", () => {
  const verifiedAt = "2026-11-13T00:00:00.000Z";
  const submission = {
    createdAt: verifiedAt,
    specRevision: 1,
    summary: "Verification passed.",
    executionIds: [],
    artifacts: [],
    verificationEvidence: {
      runId: VerificationRunId.make("passed"),
      attemptId: VerificationAttemptId.make("attempt"),
      specHash: "a".repeat(64),
      verifiedAt,
      manifest: {
        schemaVersion: 1,
        baselineBundleSha: "b".repeat(64),
        candidateBundleSha: "c".repeat(64),
        repoSnapshots: [
          {
            repoKey: ".",
            repoIdentity: { kind: "local", canonicalId: "/repo" },
            baseCommitSha: "1".repeat(40),
            baselineTreeSha: "2".repeat(40),
            candidateCommitSha: "3".repeat(40),
            candidateTreeSha: "4".repeat(40),
            checkpointRef: CheckpointRef.make("refs/t3/verification/passed/app/attempt-1"),
          },
        ],
      },
    },
  } satisfies WorkItem["submission"];
  const test = setup("github", 2, false, undefined, { item: { status: "in_review", submission } });
  return Effect.gen(function* () {
    const sync = yield* DeliverySync.DeliverySyncReactor;
    const { item } = yield* sync.refresh(test.item().id);
    expect(item.delivery?.evidence.pullRequests.filter((pr) => pr.merged)).toHaveLength(2);
    expect(item.status).toBe("in_review");
    expect(item.specRevision).toBe(1);
    expect(item.submission).toEqual(submission);
    expect(test.closed()).toBe(0);
    expect(item.delivery?.syncedRevision).toBeUndefined();
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("retains a repeated external write failure without duplicate history", () => {
  const test = setup("github", 2);
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const item = test.item();
    const json = yield* encodeItemJson(item);
    yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
    const sync = yield* DeliverySync.DeliverySyncReactor;
    test.failWrite();
    yield* sync.drain();
    const version = test.item().version;
    expect(test.item().delivery?.syncError).toBe(
      "Could not synchronize delivery: issue setState (unavailable). Could not access issues on this environment. Check the connection or try again.",
    );
    yield* sync.drain();
    expect(test.item().version).toBe(version);
    expect(test.closed()).toBe(0);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect.each(["meituanIntegrationEnabled", "meituanRequirementsEnabled"] as const)(
  "requires %s and all service releases before completing ONES and flags release reversal",
  (setting) => {
    const test = setup("meituan", 2, false, setting);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      test.enableMeituan(false);
      test.publish(2);
      const pausedVersion = test.item().version;
      yield* sync.drain();
      expect(test.item().version).toBe(pausedVersion);
      expect(test.closed()).toBe(0);
      test.enableMeituan(true);
      test.publish(1);
      yield* sync.drain();
      expect(test.closed()).toBe(0);
      test.publish(2);
      yield* sync.drain();
      expect(test.closed()).toBe(1);
      test.publish(0);
      yield* sync.drain();
      expect(test.closed()).toBe(1);
      expect(test.item().delivery?.evidence.anomaly).toContain("no longer covers");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "does not write a non-completed workflow state or repeat an unchanged configuration error",
  () => {
    const test = setup("meituan", 2, true);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      test.publish(2);
      yield* sync.drain();
      expect(test.closed()).toBe(0);
      expect(test.item().delivery?.syncError).toContain("completed state");
      const version = test.item().version;
      yield* sync.drain();
      expect(test.item().version).toBe(version);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "backs off repeated sync failures during drain and allows manual refresh to bypass",
  () => {
    const test = setup("github", 2);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      test.failWrite(true);

      yield* sync.drain();
      expect(test.reads()).toBe(1);

      // Within the 1-minute failure backoff window, drain skips without calling issues.read again.
      yield* sync.drain();
      expect(test.reads()).toBe(1);

      // After the backoff expires, drain probes again (and doubles the backoff on failure).
      yield* TestClock.adjust("60 seconds");
      yield* sync.drain();
      expect(test.reads()).toBe(2);

      // Within the 2-minute backoff window, drain still skips.
      yield* TestClock.adjust("60 seconds");
      yield* sync.drain();
      expect(test.reads()).toBe(2);

      yield* test.edit();
      yield* sync.drain();
      expect(test.reads()).toBe(3);
      yield* TestClock.adjust("60 seconds");
      yield* sync.drain();
      expect(test.reads()).toBe(4);

      // Explicit manual refresh bypasses backoff and clears it on success.
      test.failWrite(false);
      yield* sync.refresh(item.id);
      expect(test.closed()).toBe(1);
      expect(test.item().delivery?.syncedRevision).toBe(1);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "stops polling a locally invalid MCM plan until the item version changes or refresh is requested",
  () => {
    const reason = "invalid-plan" as const;
    const test = setup("meituan", 2);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      test.failMcm(reason);

      yield* sync.drain();
      expect(test.mcmReads()).toBe(1);
      expect(test.item().delivery?.syncError).toBeTruthy();

      // The same item version cannot fix a permanently invalid plan, so stop polling it.
      yield* TestClock.adjust("1 hour");
      yield* sync.drain();
      expect(test.mcmReads()).toBe(1);

      // Editing the item bumps its version, which makes the parked backoff stale.
      yield* test.edit();
      yield* sync.drain();
      expect(test.mcmReads()).toBe(2);

      // Explicit refresh clears the parked backoff; a repaired plan converges again.
      test.recoverMcm();
      test.publish(2);
      yield* sync.refresh(test.item().id);
      expect(test.mcmReads()).toBe(3);
      expect(test.closed()).toBe(1);
      expect(test.item().delivery?.syncError).toBeNull();
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "migrates a deleted MCM plan into stalePlans and returns to awaiting_plan without parking",
  () => {
    const test = setup("meituan", 2);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      test.failMcm("not-found");

      yield* sync.drain();
      expect(test.mcmReads()).toBe(1);
      expect(test.item().delivery?.syncError).toBeNull();
      expect(test.item().delivery?.evidence.planIds).toEqual([]);
      expect(test.item().delivery?.evidence.stalePlans).toEqual([
        expect.objectContaining({ planId: "123", reason: "not_found" }),
      ]);
      expect(test.item().delivery?.externalState).toBe("open");
      expect(test.item().delivery?.externalStateCategory).toBe("todo");
      expect(test.item().delivery?.evidence.pullRequests).toEqual(
        test.item().delivery?.scope.requiredPullRequests.map((url) => ({ url, merged: true })),
      );

      // The stale plan is dropped from active reads while the item keeps polling on its steady
      // cadence instead of parking forever or probing MCM every minute.
      yield* sync.drain();
      expect(test.mcmReads()).toBe(1);
      const readsBefore = test.reads();
      yield* TestClock.adjust("5 minutes");
      yield* sync.drain();
      expect(test.mcmReads()).toBe(1);
      expect(test.reads()).toBeGreaterThan(readsBefore);

      // Rebinding a repaired plan converges without an edit command for the MCM failure.
      test.recoverMcm();
      test.publish(2);
      yield* test.setPlanIds(["123"]);
      yield* sync.drain();
      expect(test.closed()).toBe(1);
      expect(test.item().delivery?.syncError).toBeNull();
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "parks a version when the issue target is invalid until the project issue sources change",
  () => {
    const test = setup("github", 2);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      test.failIssueRead("invalid-target");

      yield* sync.drain();
      expect(test.reads()).toBe(1);
      expect(test.item().delivery?.syncError).toContain("invalid-target");
      const parkedVersion = test.item().version;

      // Sources stay unconfigured, so the same item version stops polling entirely.
      yield* TestClock.adjust("1 hour");
      yield* sync.drain();
      expect(test.reads()).toBe(1);
      expect(test.item().version).toBe(parkedVersion);

      // Updating the project's issue sources invalidates the parked signature without bumping
      // the item version, so the next drain probes again.
      test.setIssueProjectSources({
        [test.item().projectId]: [{ provider: "github", host: "github.com", scope: "acme/app" }],
      });
      yield* sync.drain();
      expect(test.reads()).toBe(2);
      expect(test.item().delivery?.syncError).toContain("invalid-target");

      // The failed probe re-parks against the new signature.
      yield* TestClock.adjust("1 hour");
      yield* sync.drain();
      expect(test.reads()).toBe(2);

      // Once the read succeeds after another source change, synchronization completes.
      test.recoverIssueRead();
      test.setIssueProjectSources({
        [test.item().projectId]: [{ provider: "github", host: "github.com", scope: "acme/other" }],
      });
      yield* sync.drain();
      // One probe read plus the post-completion verification read.
      expect(test.reads()).toBe(4);
      expect(test.closed()).toBe(1);
      expect(test.item().delivery?.syncError).toBeNull();
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "keeps the MCM forbidden backoff after a manual refresh so drain does not probe immediately",
  () => {
    const test = setup("meituan", 2);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      test.failMcm("forbidden");

      const refreshed = yield* Effect.result(sync.refresh(item.id));
      expect(refreshed._tag).toBe("Failure");
      expect(test.mcmReads()).toBe(1);

      yield* sync.drain();
      expect(test.mcmReads()).toBe(1);

      yield* TestClock.adjust("60 seconds");
      yield* sync.drain();
      expect(test.mcmReads()).toBe(2);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "retries a disabled MCM integration after the normal backoff instead of parking that version",
  () => {
    const test = setup("meituan", 2);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      test.failMcm("disabled");

      yield* sync.drain();
      expect(test.mcmReads()).toBe(1);
      expect(test.item().delivery?.syncError).toBeTruthy();

      // Disabling the integration is a setting the user can turn back on; the same item
      // version keeps retrying on the normal schedule instead of being parked at infinity.
      yield* sync.drain();
      expect(test.mcmReads()).toBe(1);

      // After the first one-minute backoff window it probes again (and doubles the backoff).
      yield* TestClock.adjust("60 seconds");
      yield* sync.drain();
      expect(test.mcmReads()).toBe(2);

      // Re-enabling the integration resumes synchronisation without an edit or manual refresh.
      // The background drain may probe alongside ours, so only require that it retried.
      test.recoverMcm();
      test.publish(2);
      yield* TestClock.adjust("2 minutes");
      yield* sync.drain();
      expect(test.mcmReads()).toBeGreaterThanOrEqual(3);
      expect(test.closed()).toBe(1);
      expect(test.item().delivery?.syncError).toBeNull();
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "parks a version after three consecutive terminal MCM forbidden lookups and recovers on edit or refresh",
  () => {
    const reason = "forbidden" as const;
    const test = setup("meituan", 2);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      test.failMcm(reason);

      // The first two failures stay on the bounded 1min / 2min backoff.
      yield* sync.drain();
      expect(test.mcmReads()).toBe(1);
      yield* TestClock.adjust("60 seconds");
      yield* sync.drain();
      expect(test.mcmReads()).toBe(2);
      yield* TestClock.adjust("2 minutes");
      yield* sync.drain();
      expect(test.mcmReads()).toBe(3);

      // The third consecutive terminal failure parks this version for good.
      yield* TestClock.adjust("1 hour");
      yield* sync.drain();
      expect(test.mcmReads()).toBe(3);

      // Editing the item bumps its version, which makes the parked backoff stale.
      yield* test.edit();
      yield* sync.drain();
      expect(test.mcmReads()).toBe(4);

      // Explicit refresh clears the parked backoff; a repaired plan converges again.
      test.recoverMcm();
      test.publish(2);
      yield* sync.refresh(test.item().id);
      expect(test.mcmReads()).toBe(5);
      expect(test.closed()).toBe(1);
      expect(test.item().delivery?.syncError).toBeNull();
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("keeps a parked version parked when a manual refresh still fails with forbidden", () => {
  const test = setup("meituan", 2);
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const item = test.item();
    const json = yield* encodeItemJson(item);
    yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
    const sync = yield* DeliverySync.DeliverySyncReactor;
    test.failMcm("forbidden");

    yield* sync.drain();
    yield* TestClock.adjust("60 seconds");
    yield* sync.drain();
    yield* TestClock.adjust("2 minutes");
    yield* sync.drain();
    expect(test.mcmReads()).toBe(3);

    const manual = yield* Effect.result(sync.refresh(item.id));
    expect(test.mcmReads()).toBe(4);
    expect(manual._tag).toBe("Failure");

    yield* TestClock.adjust("1 hour");
    yield* sync.drain();
    expect(test.mcmReads()).toBe(4);

    test.recoverMcm();
    test.publish(2);
    yield* sync.refresh(test.item().id);
    expect(test.mcmReads()).toBe(5);
    expect(test.closed()).toBe(1);
    expect(test.item().delivery?.syncError).toBeNull();
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("resets the terminal MCM counter when another failure interrupts it", () => {
  const test = setup("meituan", 2);
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const item = test.item();
    const json = yield* encodeItemJson(item);
    yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
    const sync = yield* DeliverySync.DeliverySyncReactor;

    test.failMcm("forbidden");
    yield* sync.drain();
    expect(test.mcmReads()).toBe(1);
    yield* TestClock.adjust("60 seconds");
    yield* sync.drain();
    expect(test.mcmReads()).toBe(2);

    // A timeout is not terminal, so it resets the run of terminal failures.
    test.failMcm("timeout");
    yield* TestClock.adjust("2 minutes");
    yield* sync.drain();
    expect(test.mcmReads()).toBe(3);

    test.failMcm("forbidden");
    yield* TestClock.adjust("4 minutes");
    yield* sync.drain();
    expect(test.mcmReads()).toBe(4);
    yield* TestClock.adjust("8 minutes");
    yield* sync.drain();
    expect(test.mcmReads()).toBe(5);

    // Had the timeout not reset the count, this would already be parked. It still probes once
    // more, and only the third consecutive terminal failure parks the version.
    yield* TestClock.adjust("16 minutes");
    yield* sync.drain();
    expect(test.mcmReads()).toBe(6);
    yield* TestClock.adjust("1 hour");
    yield* sync.drain();
    expect(test.mcmReads()).toBe(6);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("reads ONES transitions only when completing an open issue", () => {
  const test = setup("meituan", 2);
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const item = test.item();
    const json = yield* encodeItemJson(item);
    yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
    const sync = yield* DeliverySync.DeliverySyncReactor;

    // Without a complete release this drain only plans MCM work, so it needs no transitions.
    yield* sync.drain();
    expect(test.readTransitions().every((value) => value === false)).toBe(true);

    test.publish(2);
    yield* sync.drain();
    expect(test.readTransitions().some((value) => value === true)).toBe(true);
    expect(test.closed()).toBe(1);

    // The issue is now done, so later drains stay on the light read.
    const settled = test.readTransitions().length;
    yield* sync.drain();
    expect(test.readTransitions().slice(settled).includes(true)).toBe(false);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "throttles settled delivery background polling to 15 minutes and bypasses on edit or manual refresh",
  () => {
    const test = setup("meituan", 2);
    return Effect.gen(function* () {
      const gets = yield* Queue.unbounded<WorkItemId>();
      const issueReads = yield* Queue.unbounded<number>();
      const mcmReads = yield* Queue.unbounded<number>();
      const recorded = yield* Queue.unbounded<number>();
      const sql = yield* SqlClient.SqlClient;
      const sync = yield* DeliverySync.DeliverySyncReactor;

      yield* TestClock.adjust("0 seconds");
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      test.publish(2);
      yield* sync.drain();
      expect(test.closed()).toBe(1);
      expect(test.item().delivery?.syncedRevision).toBe(1);

      const baselineReads = test.reads();
      const baselineMcmReads = test.mcmReads();
      test.onGet((id) => Queue.offer(gets, id));
      test.onRead(() => Queue.offer(issueReads, test.reads()));
      test.onMcmRead(() => Queue.offer(mcmReads, test.mcmReads()));
      test.onRecord((updated) => Queue.offer(recorded, updated.version));

      for (let minute = 1; minute <= 14; minute++) {
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(gets)).toBe(item.id);
      }
      expect(test.reads()).toBe(baselineReads);
      expect(test.mcmReads()).toBe(baselineMcmReads);

      test.reopen();
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(gets)).toBe(item.id);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      yield* Queue.take(recorded);
      expect(test.reads()).toBe(baselineReads + 1);
      expect(test.mcmReads()).toBe(baselineMcmReads + 1);
      expect(test.issueReadCalls().at(-1)?.forceRefresh).toBe(true);
      expect(test.item().delivery?.evidence.anomaly).toContain("reopened");

      const readsBeforeEdit = test.reads();
      const mcmReadsBeforeEdit = test.mcmReads();
      yield* test.edit();
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(gets)).toBe(item.id);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      expect(test.reads()).toBe(readsBeforeEdit + 1);
      expect(test.mcmReads()).toBe(mcmReadsBeforeEdit + 1);

      const readsBeforeManual = test.reads();
      const mcmReadsBeforeManual = test.mcmReads();
      yield* sync.refresh(item.id);
      expect(test.reads()).toBe(readsBeforeManual + 1);
      expect(test.mcmReads()).toBe(mcmReadsBeforeManual + 1);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "backs off consecutive unchanged settled delivery polls from 15m to 30m and 60m and resets on edit or manual refresh",
  () => {
    const test = setup("meituan", 2);
    return Effect.gen(function* () {
      const gets = yield* Queue.unbounded<WorkItemId>();
      const issueReads = yield* Queue.unbounded<number>();
      const mcmReads = yield* Queue.unbounded<number>();
      const sql = yield* SqlClient.SqlClient;
      const sync = yield* DeliverySync.DeliverySyncReactor;

      yield* TestClock.adjust("0 seconds");
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      test.publish(2);
      yield* sync.drain();
      expect(test.item().delivery?.syncedRevision).toBe(1);

      const advanceMinutes = (minutes: number) =>
        Effect.forEach(
          Array.from({ length: minutes }),
          () =>
            TestClock.adjust("1 minute").pipe(
              Effect.andThen(Queue.take(gets)),
              Effect.tap((id) => Effect.sync(() => expect(id).toBe(item.id))),
            ),
          { discard: true },
        );

      const baselineReads = test.reads();
      test.onGet((id) => Queue.offer(gets, id));
      test.onRead(() => Queue.offer(issueReads, test.reads()));
      test.onMcmRead(() => Queue.offer(mcmReads, test.mcmReads()));

      // First settled poll occurs at 15 minutes and finds no changes, backing off to 30 minutes.
      yield* advanceMinutes(14);
      expect(test.reads()).toBe(baselineReads);
      yield* advanceMinutes(1);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      expect(test.reads()).toBe(baselineReads + 1);

      // Second unchanged settled poll waits 30 minutes, then backs off to the 60-minute cap.
      yield* advanceMinutes(29);
      expect(test.reads()).toBe(baselineReads + 1);
      yield* advanceMinutes(1);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      expect(test.reads()).toBe(baselineReads + 2);

      // Third unchanged settled poll waits 60 minutes (capped at 60m).
      yield* advanceMinutes(59);
      expect(test.reads()).toBe(baselineReads + 2);
      yield* advanceMinutes(1);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      expect(test.reads()).toBe(baselineReads + 3);

      // Manual refresh resets the settled cadence back to 15 minutes.
      yield* sync.refresh(item.id);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      expect(test.reads()).toBe(baselineReads + 4);

      yield* advanceMinutes(14);
      expect(test.reads()).toBe(baselineReads + 4);
      yield* advanceMinutes(1);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      expect(test.reads()).toBe(baselineReads + 5);

      // Editing the item wakes on the next tick and resets the settled cadence back to 15 minutes.
      yield* test.edit();
      yield* advanceMinutes(1);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      expect(test.reads()).toBe(baselineReads + 6);

      yield* advanceMinutes(14);
      expect(test.reads()).toBe(baselineReads + 6);
      yield* advanceMinutes(1);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      expect(test.reads()).toBe(baselineReads + 7);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "backs off awaiting_merge background polling from 5m to 10m and 15m and wakes immediately once PRs merge",
  () => {
    const test = setup("meituan", 0);
    return Effect.gen(function* () {
      const gets = yield* Queue.unbounded<WorkItemId>();
      const issueReads = yield* Queue.unbounded<number>();
      const mcmReads = yield* Queue.unbounded<number>();
      const syncedItems = yield* Queue.unbounded<WorkItem>();
      const sql = yield* SqlClient.SqlClient;
      const sync = yield* DeliverySync.DeliverySyncReactor;

      yield* TestClock.adjust("0 seconds");
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      test.publish(2);
      yield* sync.drain();
      expect(test.closed()).toBe(0);

      const baselineReads = test.reads();
      const baselineMcmReads = test.mcmReads();
      test.onGet((id) => Queue.offer(gets, id));
      test.onRead(() => Queue.offer(issueReads, test.reads()));
      test.onMcmRead(() => Queue.offer(mcmReads, test.mcmReads()));
      test.onRecord((updated) =>
        updated.delivery?.syncedRevision === 1 ? Queue.offer(syncedItems, updated) : Effect.void,
      );

      for (let minute = 1; minute <= 4; minute++) {
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(gets)).toBe(item.id);
      }
      expect(test.reads()).toBe(baselineReads);
      expect(test.mcmReads()).toBe(baselineMcmReads);
      expect(test.closed()).toBe(0);

      // First unchanged awaiting_merge poll runs at 5 minutes, then backs off to 10 minutes.
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(gets)).toBe(item.id);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      expect(test.reads()).toBe(baselineReads + 1);
      expect(test.mcmReads()).toBe(baselineMcmReads + 1);
      expect(test.closed()).toBe(0);

      for (let minute = 1; minute <= 9; minute++) {
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(gets)).toBe(item.id);
      }
      expect(test.reads()).toBe(baselineReads + 1);
      expect(test.mcmReads()).toBe(baselineMcmReads + 1);

      // Second unchanged poll runs at +10 minutes, then caps at 15 minutes.
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(gets)).toBe(item.id);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      expect(test.reads()).toBe(baselineReads + 2);
      expect(test.mcmReads()).toBe(baselineMcmReads + 2);

      for (let minute = 1; minute <= 14; minute++) {
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(gets)).toBe(item.id);
      }
      expect(test.reads()).toBe(baselineReads + 2);
      expect(test.mcmReads()).toBe(baselineMcmReads + 2);

      // Third unchanged poll runs at +15 minutes, staying capped at 15 minutes.
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(gets)).toBe(item.id);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      expect(test.reads()).toBe(baselineReads + 3);
      expect(test.mcmReads()).toBe(baselineMcmReads + 3);

      // PR merge progress wakes immediately even during the 15-minute backoff window.
      const readsBeforeMerge = test.reads();
      const mcmReadsBeforeMerge = test.mcmReads();
      test.setMergedCount(2);
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(gets)).toBe(item.id);
      const completed = yield* Queue.take(syncedItems);
      expect(test.reads()).toBeGreaterThan(readsBeforeMerge);
      expect(test.mcmReads()).toBe(mcmReadsBeforeMerge + 1);
      expect(test.closed()).toBe(1);
      expect(completed.delivery?.syncedRevision).toBe(1);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "throttles awaiting_release background polling to 5 minutes and wakes immediately on edit or manual refresh",
  () => {
    const test = setup("meituan", 2);
    return Effect.gen(function* () {
      const gets = yield* Queue.unbounded<WorkItemId>();
      const issueReads = yield* Queue.unbounded<number>();
      const mcmReads = yield* Queue.unbounded<number>();
      const sql = yield* SqlClient.SqlClient;
      const sync = yield* DeliverySync.DeliverySyncReactor;

      yield* TestClock.adjust("0 seconds");
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      // PRs are merged, MCM plan is reported, but release is not published yet.
      yield* sync.drain();
      expect(test.closed()).toBe(0);

      const baselineReads = test.reads();
      const baselineMcmReads = test.mcmReads();
      test.onGet((id) => Queue.offer(gets, id));
      test.onRead(() => Queue.offer(issueReads, test.reads()));
      test.onMcmRead(() => Queue.offer(mcmReads, test.mcmReads()));

      const advanceMinutes = (count: number) =>
        Effect.gen(function* () {
          for (let minute = 0; minute < count; minute++) {
            yield* TestClock.adjust("1 minute");
            expect(yield* Queue.take(gets)).toBe(item.id);
          }
        });

      yield* advanceMinutes(4);
      expect(test.reads()).toBe(baselineReads);
      expect(test.mcmReads()).toBe(baselineMcmReads);

      // First unchanged poll occurs at 5 minutes and backs off to 10 minutes.
      yield* advanceMinutes(1);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      expect(test.reads()).toBe(baselineReads + 1);
      expect(test.mcmReads()).toBe(baselineMcmReads + 1);

      // Second unchanged poll waits 10 minutes, then caps at 15 minutes.
      yield* advanceMinutes(9);
      expect(test.reads()).toBe(baselineReads + 1);
      expect(test.mcmReads()).toBe(baselineMcmReads + 1);
      yield* advanceMinutes(1);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      expect(test.reads()).toBe(baselineReads + 2);
      expect(test.mcmReads()).toBe(baselineMcmReads + 2);

      // Third unchanged poll waits 15 minutes (capped at 15m).
      yield* advanceMinutes(14);
      expect(test.reads()).toBe(baselineReads + 2);
      expect(test.mcmReads()).toBe(baselineMcmReads + 2);
      yield* advanceMinutes(1);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      expect(test.reads()).toBe(baselineReads + 3);
      expect(test.mcmReads()).toBe(baselineMcmReads + 3);

      // An item edit (e.g. reporting a new MCM plan) increments version, wakes immediately,
      // and resets the awaiting_release cadence back to 5 minutes.
      const readsBeforeEdit = test.reads();
      const mcmReadsBeforeEdit = test.mcmReads();
      yield* test.edit();
      yield* advanceMinutes(1);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      expect(test.reads()).toBe(readsBeforeEdit + 1);
      expect(test.mcmReads()).toBe(mcmReadsBeforeEdit + 1);

      yield* advanceMinutes(4);
      expect(test.reads()).toBe(readsBeforeEdit + 1);
      expect(test.mcmReads()).toBe(mcmReadsBeforeEdit + 1);
      yield* advanceMinutes(1);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      expect(test.reads()).toBe(readsBeforeEdit + 2);
      expect(test.mcmReads()).toBe(mcmReadsBeforeEdit + 2);

      // Manual refresh bypasses the window immediately and resets cadence back to 5 minutes.
      yield* sync.refresh(item.id);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      expect(test.reads()).toBe(readsBeforeEdit + 3);
      expect(test.mcmReads()).toBe(mcmReadsBeforeEdit + 3);

      yield* advanceMinutes(4);
      expect(test.reads()).toBe(readsBeforeEdit + 3);
      expect(test.mcmReads()).toBe(mcmReadsBeforeEdit + 3);
      yield* advanceMinutes(1);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      expect(test.reads()).toBe(readsBeforeEdit + 4);
      expect(test.mcmReads()).toBe(mcmReadsBeforeEdit + 4);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("matches required PR URLs across query string differences in both directions", () => {
  const test = setup("github", 2, false, "meituanIntegrationEnabled", {
    prs: [meituanPrUrl(22), `${meituanPrUrl(23)}?codeArea=mcode`],
    linkUrl: (_url, index) =>
      index === 0 ? `${meituanPrUrl(22)}?codeArea=mcode` : meituanPrUrl(23),
  });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const item = test.item();
    const json = yield* encodeItemJson(item);
    yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
    const sync = yield* DeliverySync.DeliverySyncReactor;
    yield* sync.drain();
    expect(test.closed()).toBe(1);
    expect(test.item().delivery?.syncedRevision).toBe(1);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "resolves merged Meituan PRs through the provider when a settled source thread still shows open",
  () => {
    const summaryCalls: Array<{
      readonly bypassCache?: boolean;
      readonly target?: PullRequestRef["target"];
    }> = [];
    const test = setup("meituan", 0, false, "meituanIntegrationEnabled", {
      prs: [meituanPrUrl(22), meituanPrUrl(23)],
      settled: true,
      summary: (input, readOptions) =>
        Effect.sync(() => {
          summaryCalls.push({
            ...(readOptions?.bypassCache === undefined
              ? {}
              : { bypassCache: readOptions.bypassCache }),
            ...(input.target === undefined ? {} : { target: input.target }),
          });
          return meituanPrSummary(input, "merged");
        }),
    });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      test.publish(2);
      yield* sync.drain();
      expect(test.closed()).toBe(1);
      expect(summaryCalls).toHaveLength(2);
      expect(summaryCalls.every((call) => call.bypassCache === false)).toBe(true);
      expect(summaryCalls.map((call) => call.target)).toEqual([
        { provider: "meituan", origin: "https://git.sankuai.com" },
        { provider: "meituan", origin: "https://git.sankuai.com" },
      ]);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("uses cached merged Meituan PR state when the source thread is settled", () => {
  const test = setup("meituan", 0, false, "meituanIntegrationEnabled", {
    prs: [meituanPrUrl(22), meituanPrUrl(23)],
    settled: true,
  });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const number of [22, 23]) {
      const key = MeituanExternalStatusCache.meituanPrCacheKey({
        host: "git.sankuai.com",
        repository: "sa/web",
        number,
      });
      yield* sql`
        INSERT INTO meituan_external_status_cache (
          kind, canonical_key, state, is_terminal, payload_json, fetched_at, last_accessed_at
        ) VALUES ('pr', ${key}, 'merged', 1, '{}', 0, 0)
      `;
    }
    const item = test.item();
    const json = yield* encodeItemJson(item);
    yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
    const sync = yield* DeliverySync.DeliverySyncReactor;
    test.publish(2);
    yield* sync.drain();
    expect(test.closed()).toBe(1);
    expect(test.item().delivery?.syncedRevision).toBe(1);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("explicit refresh bypasses issue, MCM, and PR caches while drain does not", () => {
  const summaryBypassCache: Array<boolean | undefined> = [];
  const test = setup("meituan", 0, false, "meituanIntegrationEnabled", {
    prs: [meituanPrUrl(22), meituanPrUrl(23)],
    settled: true,
    summary: (input, readOptions) =>
      Effect.sync(() => {
        summaryBypassCache.push(readOptions?.bypassCache);
        return meituanPrSummary(input, "open");
      }),
  });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const item = test.item();
    const json = yield* encodeItemJson(item);
    yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
    const sync = yield* DeliverySync.DeliverySyncReactor;
    yield* sync.drain();
    expect(test.issueReadCalls().every((call) => call.forceRefresh !== true)).toBe(true);
    expect(test.mcmReadForceRefresh().every((value) => value !== true)).toBe(true);
    expect(summaryBypassCache.every((value) => value !== true)).toBe(true);

    const issueReadsBefore = test.issueReadCalls().length;
    const mcmReadsBefore = test.mcmReadForceRefresh().length;
    const summaryCallsBefore = summaryBypassCache.length;
    yield* sync.refresh(item.id);
    expect(
      test
        .issueReadCalls()
        .slice(issueReadsBefore)
        .some((call) => call.forceRefresh === true),
    ).toBe(true);
    expect(test.mcmReadForceRefresh().slice(mcmReadsBefore)).toEqual([true]);
    expect(summaryBypassCache.slice(summaryCallsBefore).every((value) => value === true)).toBe(
      true,
    );
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("reopenRequest forces issue reads to bypass the cache", () => {
  const test = setup("github", 0, false, "meituanIntegrationEnabled", { reopen: true });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const item = test.item();
    const json = yield* encodeItemJson(item);
    yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
    const sync = yield* DeliverySync.DeliverySyncReactor;
    yield* sync.drain();
    expect(test.item().delivery?.reopenRequest).toBeUndefined();
    expect(test.issueReadCalls().map((call) => call.forceRefresh)).toEqual([true, true]);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

type RealIssueOptions = Pick<SetupOptions, "issueProjectSources" | "issueService">;

function realIssueProgressSource(initial: Pick<RequirementIssueDetail, "state" | "stateCategory">) {
  const projectId = ProjectId.make("project-1");
  let detail: RequirementIssueDetail = {
    id: "1",
    url: "https://mep.sankuai.com/app/ones/space/123/workItem/requirement/detail/1",
    title: "Deliver feature",
    ...initial,
    type: "issue",
    assignees: [],
    priority: "",
    updatedAt: "",
    body: "",
    bodyFormat: "markdown",
    transitions: [{ value: "completed", label: "Complete", category: "DONE" }],
  };
  const provider = fakeSourceControlProvider("meituan", {
    issueBoard: {
      read: (readInput) =>
        Effect.sync(() =>
          readInput.includeTransitions === false ? { ...detail, transitions: [] } : detail,
        ),
      people: () => Effect.die("unexpected people"),
      metadata: () => Effect.die("unexpected metadata"),
      create: () => Effect.die("unexpected create"),
      setState: () =>
        Effect.sync(() => {
          detail = { ...detail, state: "closed", stateCategory: "done" };
        }),
      search: () => Effect.succeed({ issues: [], hasMore: false }),
    },
  });
  const options: RealIssueOptions = {
    issueProjectSources: {
      [projectId]: [{ provider: "meituan", host: "mep.sankuai.com", scope: "123" }],
    },
    issueService: ({ cacheLayer, settingsLayer }) =>
      Layer.effect(Issues.IssueService, Issues.make).pipe(
        Layer.provideMerge(cacheLayer),
        Layer.provide(
          Layer.mergeAll(
            KeyValueStore.layerMemory,
            NodeCrypto.layer,
            settingsLayer,
            Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
              namedProjectsRoot: "/projects",
              scratchRoot: Effect.succeedNone,
            } as unknown as ManagedProjectFolders.ManagedProjectFolders["Service"]),
            Layer.succeed(Projects.ProjectService, {
              getShell: () =>
                Effect.succeedSome({
                  id: projectId,
                  title: "project",
                  workspaceRoot: "/project",
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-01-01T00:00:00Z",
                  updatedAt: "2026-01-01T00:00:00Z",
                }),
            } as unknown as Projects.ProjectService["Service"]),
            Layer.succeed(Providers.SourceControlProviderRegistry, {
              resolveLink: () => Effect.undefined,
              get: () => Effect.succeed(provider),
              resolveHandle: () => Effect.succeed({ provider, context: null }),
            } as unknown as Providers.SourceControlProviderRegistry["Service"]),
          ),
        ),
      ),
  };
  return {
    projectId,
    options,
    reopen: () => {
      detail = { ...detail, state: "open", stateCategory: "todo" };
    },
  };
}

it.effect(
  "settled background poll detects a reopened MEP ONES issue through the real IssueService cache",
  () => {
    const source = realIssueProgressSource({ state: "open", stateCategory: "todo" });
    const { projectId } = source;
    const test = setup("meituan", 2, false, "meituanIntegrationEnabled", source.options);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      const issueService = yield* Issues.IssueService;
      const recorded = yield* Queue.unbounded<WorkItem>();
      test.onRecord((updated) => Queue.offer(recorded, updated));
      yield* TestClock.adjust("0 seconds");
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      test.publish(2);
      yield* sync.drain();
      expect(test.item().delivery?.syncedRevision).toBe(1);
      yield* Queue.takeAll(recorded);

      // Simulate a UI read shortly before the 15-minute settled poll, while the issue is still done.
      yield* TestClock.adjust("14 minutes");
      expect(
        (yield* issueService.read({
          projectId,
          provider: "meituan",
          scope: "123",
          id: "1",
        })).stateCategory,
      ).toBe("done");

      // Reopen externally; the 15-minute steady settled poll must detect it despite the warm cache.
      source.reopen();
      yield* TestClock.adjust("1 minute");
      const updated = yield* Queue.take(recorded);
      expect(updated.delivery?.evidence.anomaly).toContain("reopened");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "completes an externally done ONES issue without scheduling MCM work and settles its polling",
  () => {
    const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
      planIds: [],
      detail: { state: "已上线", stateCategory: "done" },
    });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* TestClock.adjust("0 seconds");
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      yield* sync.drain();
      const actions = yield* sql<{
        found: number;
      }>`SELECT 1 AS found FROM work_item_delivery_actions WHERE work_item_id = ${item.id} AND kind = 'create_mcm'`;
      expect(actions).toHaveLength(0);
      expect(test.mutates()).toBe(0);
      expect(test.item().delivery?.externalStateCategory).toBe("done");
      expect(test.item().delivery?.syncedRevision).toBeUndefined();

      const baselineReads = test.reads();
      const baselineMcmReads = test.mcmReads();
      const gets = yield* Queue.unbounded<WorkItemId>();
      test.onGet((id) => Queue.offer(gets, id));
      for (let minute = 1; minute <= 14; minute++) {
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(gets)).toBe(item.id);
      }
      expect(test.reads()).toBe(baselineReads);
      expect(test.mcmReads()).toBe(baselineMcmReads);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("does not create MCM plans automatically and polls awaiting_plan every 5 minutes", () => {
  const test = setup("meituan", 2, false, "meituanIntegrationEnabled", { planIds: [] });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sync = yield* DeliverySync.DeliverySyncReactor;
    yield* TestClock.adjust("0 seconds");
    const item = test.item();
    yield* insertWorkItem(item);
    yield* sync.drain();
    expect(test.closed()).toBe(0);
    expect(test.mutates()).toBe(0);
    expect(
      yield* sql<{
        found: number;
      }>`SELECT 1 AS found FROM work_item_delivery_actions WHERE work_item_id = ${item.id} AND kind = 'create_mcm'`,
    ).toHaveLength(0);

    const baselineReads = test.reads();
    const baselineMcmReads = test.mcmReads();
    const gets = yield* Queue.unbounded<WorkItemId>();
    const issueReads = yield* Queue.unbounded<number>();
    test.onGet((id) => Queue.offer(gets, id));
    test.onRead(() => Queue.offer(issueReads, test.reads()));

    for (let minute = 1; minute <= 4; minute++) {
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(gets)).toBe(item.id);
    }
    expect(test.reads()).toBe(baselineReads);
    expect(test.mcmReads()).toBe(baselineMcmReads);

    yield* TestClock.adjust("1 minute");
    expect(yield* Queue.take(gets)).toBe(item.id);
    yield* Queue.take(issueReads);
    expect(test.reads()).toBe(baselineReads + 1);
    expect(test.mcmReads()).toBe(baselineMcmReads);
    expect(test.closed()).toBe(0);
    expect(test.mutates()).toBe(0);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "bypasses the issue cache for both reads when a background drain closes a skipped release",
  () => {
    const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
      planIds: [],
      delivery: { releaseSkippedRevision: 1 },
    });
    return Effect.gen(function* () {
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* insertWorkItem(test.item());
      yield* sync.drain();
      const calls = test.issueReadCalls();
      expect(calls.map((call) => call.includeTransitions).slice(0, 2)).toEqual([false, true]);
      expect(calls.every((call) => call.forceRefresh === true)).toBe(true);
      expect(test.closed()).toBe(1);
      expect(test.item().status).toBe("done");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("closes an already done ONES issue after release is skipped", () => {
  const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
    planIds: [],
    detail: { state: "已上线", stateCategory: "done" },
    delivery: { releaseSkippedRevision: 1 },
  });
  return Effect.gen(function* () {
    const sync = yield* DeliverySync.DeliverySyncReactor;
    yield* insertWorkItem(test.item());
    yield* sync.drain();
    expect(test.closed()).toBe(0);
    expect(test.mcmReads()).toBe(0);
    expect(test.issueReadCalls()[0]?.forceRefresh).toBe(true);
    const updated = test.item();
    expect(updated.status).toBe("done");
    expect(updated.acceptedAt).toBeNull();
    expect(updated.delivery?.syncedRevision).toBe(1);
    expect(updated.delivery?.externalStateCategory).toBe("done");
    expect(updated.delivery?.syncError).toBeNull();
    expect(updated.delivery?.releaseSkippedRevision).toBe(1);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "closes an open ONES issue after release is skipped and ignores failing MCM plans",
  () => {
    const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
      planIds: ["404-missing"],
      delivery: { releaseSkippedRevision: 1 },
      readMcm: () =>
        Effect.fail(
          new Mcm.McmReleaseError({
            reason: "not-found",
            cause: new Error("MCM plan was not found"),
          }),
        ),
    });
    return Effect.gen(function* () {
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* insertWorkItem(test.item());
      yield* sync.drain();
      expect(test.mcmReads()).toBe(0);
      expect(test.closed()).toBe(1);
      const updated = test.item();
      expect(updated.status).toBe("done");
      expect(updated.acceptedAt).toBeNull();
      expect(updated.delivery?.syncedRevision).toBe(1);
      expect(updated.delivery?.externalState).toBe("completed");
      expect(updated.delivery?.externalStateCategory).toBe("done");
      expect(updated.delivery?.syncError).toBeNull();
      expect(updated.delivery?.evidence.releases).toEqual([]);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "asks for a completion state on multi-DONE workflows before closing a skipped release",
  () => {
    const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
      planIds: [],
      detail: {
        transitions: [
          { value: "resolved", label: "Resolved", category: "DONE" },
          { value: "closed", label: "Closed", category: "DONE" },
        ],
      },
      delivery: { releaseSkippedRevision: 1 },
    });
    return Effect.gen(function* () {
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* insertWorkItem(test.item());
      yield* sync.drain();
      expect(test.closed()).toBe(0);
      expect(test.item().status).not.toBe("done");
      expect(test.item().delivery?.syncedRevision).toBeUndefined();
      expect(test.item().delivery?.syncError).toBe(
        "Choose the completed state for this ONES workflow.",
      );

      // Awaiting a user completion-state choice must settle its polling instead of re-reading
      // ONES every minute, while a version bump from picking a state wakes the next drain.
      const baselineReads = test.reads();
      const gets = yield* Queue.unbounded<WorkItemId>();
      test.onGet((id) => Queue.offer(gets, id));
      for (let minute = 1; minute <= 14; minute++) {
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(gets)).toBe(test.item().id);
      }
      expect(test.reads()).toBe(baselineReads);

      yield* test.setDelivery({ completionState: "closed" });
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(gets)).toBe(test.item().id);
      expect(test.closed()).toBe(1);
      expect(test.item().status).toBe("done");
      expect(test.item().delivery?.syncedRevision).toBe(1);
      expect(test.item().delivery?.externalStateCategory).toBe("done");
      expect(test.item().delivery?.syncError).toBeNull();
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("flags an external reopen after release was skipped", () => {
  const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
    planIds: [],
    detail: { state: "已上线", stateCategory: "done" },
    delivery: { releaseSkippedRevision: 1 },
  });
  return Effect.gen(function* () {
    const sync = yield* DeliverySync.DeliverySyncReactor;
    yield* insertWorkItem(test.item());
    yield* sync.drain();
    expect(test.item().status).toBe("done");
    expect(test.item().delivery?.syncedRevision).toBe(1);

    test.reopen();
    yield* sync.drain();
    expect(test.item().delivery?.evidence.anomaly).toContain("reopened");
    expect(test.item().delivery?.externalStateCategory).toBe("todo");
    expect(test.item().status).toBe("in_progress");
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("clears releaseSkippedRevision when a reopen request is completed", () => {
  const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
    planIds: [],
    detail: { state: "已上线", stateCategory: "done" },
    delivery: {
      syncedRevision: 1,
      releaseSkippedRevision: 1,
      externalStateCategory: "done",
      reopenRequest: { scopeRevision: 1, state: "open" },
      evidence: {
        pullRequests: [],
        releases: [],
        planIds: [],
        anomaly: "The external issue was reopened. Confirm before resuming automatic completion.",
      },
    },
  });
  return Effect.gen(function* () {
    const sync = yield* DeliverySync.DeliverySyncReactor;
    yield* insertWorkItem(test.item());
    yield* sync.drain();
    expect(test.closed()).toBe(1);
    const delivery = test.item().delivery;
    expect(delivery?.reopenRequest).toBeUndefined();
    expect(delivery?.releaseSkippedRevision).toBeUndefined();
    expect(delivery?.syncedRevision).toBeUndefined();
    expect(delivery?.evidence.anomaly).toBeNull();
    expect(delivery?.externalStateCategory).toBe("todo");
    expect(delivery?.scope.confirmedRevision).toBeNull();
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("still reads MCM evidence when plans are reported after the ONES issue is done", () => {
  const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
    planIds: [],
    detail: { state: "已上线", stateCategory: "done" },
  });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sync = yield* DeliverySync.DeliverySyncReactor;
    const item = test.item();
    const json = yield* encodeItemJson(item);
    yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
    yield* sync.drain();
    expect(test.item().delivery?.syncedRevision).toBeUndefined();
    const readsBefore = test.reads();
    const mcmReadsBefore = test.mcmReads();
    yield* test.setPlanIds(["123"]);
    test.publish(2);
    yield* sync.refresh(item.id);
    expect(test.reads()).toBe(readsBefore + 1);
    expect(test.mcmReads()).toBe(mcmReadsBefore + 1);
    expect(test.item().delivery?.syncedRevision).toBe(1);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("settled poll detects a reopened externally done ONES issue despite a warm cache", () => {
  const source = realIssueProgressSource({ state: "已上线", stateCategory: "done" });
  const { projectId } = source;
  const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
    ...source.options,
    planIds: [],
  });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sync = yield* DeliverySync.DeliverySyncReactor;
    const issueService = yield* Issues.IssueService;
    const recorded = yield* Queue.unbounded<WorkItem>();
    test.onRecord((updated) => Queue.offer(recorded, updated));
    yield* TestClock.adjust("0 seconds");
    const item = test.item();
    const json = yield* encodeItemJson(item);
    yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
    yield* sync.drain();
    expect(test.item().delivery?.externalStateCategory).toBe("done");
    expect(test.item().delivery?.syncedRevision).toBeUndefined();
    expect(
      yield* sql<{
        found: number;
      }>`SELECT 1 AS found FROM work_item_delivery_actions WHERE work_item_id = ${item.id} AND kind = 'create_mcm'`,
    ).toHaveLength(0);
    yield* Queue.takeAll(recorded);

    // Simulate a UI read shortly before the 15-minute settled poll, while the issue is still done.
    yield* TestClock.adjust("14 minutes");
    expect(
      (yield* issueService.read({
        projectId,
        provider: "meituan",
        scope: "123",
        id: "1",
      })).stateCategory,
    ).toBe("done");

    source.reopen();
    yield* TestClock.adjust("1 minute");
    const updated = yield* Queue.take(recorded);
    expect(updated.delivery?.evidence.anomaly).toContain("reopened");
    expect(test.mutates()).toBe(0);
    expect(
      yield* sql<{
        found: number;
      }>`SELECT 1 AS found FROM work_item_delivery_actions WHERE work_item_id = ${item.id} AND kind = 'create_mcm'`,
    ).toHaveLength(0);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("reopens an externally done ONES issue on an explicit reopen request", () => {
  const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
    planIds: [],
    reopen: true,
    detail: { state: "已上线", stateCategory: "done" },
    delivery: {
      syncedRevision: 1,
      externalStateCategory: "done",
      evidence: {
        pullRequests: [],
        releases: [],
        planIds: [],
        anomaly: "The external issue was reopened. Confirm before resuming automatic completion.",
      },
    },
  });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sync = yield* DeliverySync.DeliverySyncReactor;
    const item = test.item();
    const json = yield* encodeItemJson(item);
    yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
    yield* sync.drain();
    expect(test.closed()).toBe(1);
    const delivery = test.item().delivery;
    expect(delivery?.reopenRequest).toBeUndefined();
    expect(delivery?.syncedRevision).toBeUndefined();
    expect(delivery?.evidence.anomaly).toBeNull();
    expect(delivery?.externalStateCategory).toBe("todo");
    expect(delivery?.externalState).toBe("open");
    expect(delivery?.scope.confirmedRevision).toBeNull();
    expect(test.issueReadCalls().every((call) => call.forceRefresh === true)).toBe(true);
    expect(
      yield* sql<{
        found: number;
      }>`SELECT 1 AS found FROM work_item_delivery_actions WHERE work_item_id = ${item.id} AND kind = 'create_mcm'`,
    ).toHaveLength(0);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

const insertWorkItem = (item: WorkItem) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const json = yield* encodeItemJson(item);
    yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
  });

it.effect("promotes a legacy synced delivery item to done and keeps later drains stable", () => {
  const prs = ["https://github.com/acme/app/pull/1", "https://github.com/acme/app/pull/2"];
  const test = setup("github", 2, false, "meituanIntegrationEnabled", {
    item: { status: "todo", acceptedAt: null },
    detail: { state: "closed", stateCategory: "done" },
    delivery: {
      syncedRevision: 1,
      externalState: "closed",
      externalStateCategory: "done",
      syncError: null,
      evidence: {
        pullRequests: prs.map((url) => ({ url, merged: true })),
        releases: [],
        planIds: [],
        anomaly: null,
      },
    },
  });
  return Effect.gen(function* () {
    const sync = yield* DeliverySync.DeliverySyncReactor;
    yield* insertWorkItem(test.item());
    yield* sync.drain();
    expect(test.closed()).toBe(0);
    expect(test.item().status).toBe("done");
    expect(test.item().acceptedAt).toBeNull();
    const version = test.item().version;
    yield* sync.drain();
    expect(test.item().version).toBe(version);
    expect(test.item().status).toBe("done");
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "does not flag a reopened anomaly when an unfinished delivery briefly turns done externally",
  () => {
    const test = setup("meituan", 1, false, "meituanIntegrationEnabled", {
      detail: { state: "已上线", stateCategory: "done" },
    });
    return Effect.gen(function* () {
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* insertWorkItem(test.item());
      yield* sync.drain();
      expect(test.item().delivery?.externalStateCategory).toBe("done");
      expect(test.item().delivery?.syncedRevision).toBeUndefined();
      expect(test.item().status).not.toBe("done");

      test.reopen();
      yield* sync.drain();
      const delivery = test.item().delivery;
      expect(delivery?.evidence.anomaly).toBeNull();
      expect(delivery?.externalStateCategory).toBe("todo");
      expect(delivery?.syncedRevision).toBeUndefined();
      expect(test.item().status).not.toBe("done");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("wakes an externally done delivery immediately when its last PR merges", () => {
  const test = setup("meituan", 1, false, "meituanIntegrationEnabled", {
    detail: { state: "已上线", stateCategory: "done" },
  });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sync = yield* DeliverySync.DeliverySyncReactor;
    const item = test.item();
    yield* TestClock.adjust("0 seconds");
    yield* insertWorkItem(item);
    test.publish(2);
    yield* sync.drain();
    expect(test.closed()).toBe(0);
    expect(test.item().delivery?.syncedRevision).toBeUndefined();

    const gets = yield* Queue.unbounded<WorkItemId>();
    test.onGet((id) => Queue.offer(gets, id));
    const readsBefore = test.reads();
    test.setMergedCount(2);
    yield* TestClock.adjust("1 minute");
    expect(yield* Queue.take(gets)).toBe(item.id);
    expect(test.reads()).toBeGreaterThan(readsBefore);
    expect(test.item().status).toBe("done");
    expect(test.item().delivery?.syncedRevision).toBe(1);
    expect(
      yield* sql<{
        found: number;
      }>`SELECT 1 AS found FROM work_item_delivery_actions WHERE work_item_id = ${item.id} AND kind = 'create_mcm'`,
    ).toHaveLength(0);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "keeps verified release evidence when a known MCM plan turns transiently not-found",
  () => {
    const test = setup("meituan", 2, false, "meituanIntegrationEnabled", { planIds: ["123"] });
    return Effect.gen(function* () {
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* TestClock.adjust("0 seconds");
      const item = test.item();
      yield* insertWorkItem(item);
      test.publish(2);
      yield* sync.drain();
      expect(test.closed()).toBe(1);
      expect(test.item().delivery?.syncedRevision).toBe(1);
      const releases = test.item().delivery?.evidence.releases;
      expect(releases).toHaveLength(2);

      test.failMcm("not-found");
      const refreshed = yield* sync.refresh(item.id);
      expect(refreshed.item.delivery?.evidence.releases).toEqual(releases);
      expect(refreshed.item.status).toBe("done");
      expect(refreshed.item.delivery?.evidence.anomaly).toBeNull();
      expect(refreshed.item.delivery?.syncError).toBeNull();
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "rolls back an automatically closed ONES item when a completed release disappears",
  () => {
    const test = setup("meituan", 2);
    return Effect.gen(function* () {
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* insertWorkItem(test.item());
      test.publish(2);
      yield* sync.drain();
      expect(test.closed()).toBe(1);
      expect(test.item().status).toBe("done");
      expect(test.item().acceptedAt).toBeNull();
      test.publish(0);
      yield* sync.drain();
      expect(test.item().delivery?.evidence.anomaly).toContain("no longer covers");
      expect(test.item().status).toBe("in_progress");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("rolls back an automatically closed item when the external issue is reopened", () => {
  const test = setup("github", 2);
  return Effect.gen(function* () {
    const sync = yield* DeliverySync.DeliverySyncReactor;
    yield* insertWorkItem(test.item());
    yield* sync.drain();
    expect(test.closed()).toBe(1);
    expect(test.item().status).toBe("done");
    test.reopen();
    yield* sync.drain();
    expect(test.item().delivery?.evidence.anomaly).toContain("reopened");
    expect(test.item().status).toBe("in_progress");
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("rolls back an automatically closed item once a reopen request is completed", () => {
  const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
    reopen: true,
    item: { status: "done", acceptedAt: null },
  });
  return Effect.gen(function* () {
    const sync = yield* DeliverySync.DeliverySyncReactor;
    yield* insertWorkItem(test.item());
    yield* sync.drain();
    expect(test.item().delivery?.reopenRequest).toBeUndefined();
    expect(test.item().delivery?.externalStateCategory).toBe("todo");
    expect(test.item().status).toBe("in_progress");
    expect(test.item().acceptedAt).toBeNull();
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "isolates a missing MCM plan when the external issue is already done and settles its polling",
  () => {
    const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
      planIds: ["404-missing"],
      detail: { state: "已上线", stateCategory: "done" },
      readMcm: ({ planId }) =>
        planId === "404-missing"
          ? Effect.fail(
              new Mcm.McmReleaseError({
                reason: "not-found",
                cause: new Error("MCM plan was not found"),
              }),
            )
          : undefined,
    });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* TestClock.adjust("0 seconds");
      const item = test.item();
      yield* insertWorkItem(item);
      yield* sync.drain();
      const delivery = test.item().delivery;
      expect(delivery?.externalState).toBe("已上线");
      expect(delivery?.externalStateCategory).toBe("done");
      expect(delivery?.evidence.pullRequests).toEqual(
        delivery?.scope.requiredPullRequests.map((url) => ({ url, merged: true })),
      );
      expect(delivery?.evidence.releases).toEqual([]);
      expect(delivery?.syncError).toBeNull();
      expect(delivery?.syncedRevision).toBeUndefined();
      expect(test.item().status).toBe("done");
      expect(test.mutates()).toBe(0);
      expect(
        yield* sql<{
          found: number;
        }>`SELECT 1 AS found FROM work_item_delivery_actions WHERE work_item_id = ${item.id} AND kind = 'create_mcm'`,
      ).toHaveLength(0);

      const baselineReads = test.reads();
      const baselineMcmReads = test.mcmReads();
      const gets = yield* Queue.unbounded<WorkItemId>();
      test.onGet((id) => Queue.offer(gets, id));
      for (let minute = 1; minute <= 14; minute++) {
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(gets)).toBe(item.id);
      }
      expect(test.reads()).toBe(baselineReads);
      expect(test.mcmReads()).toBe(baselineMcmReads);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("completes delivery through a valid plan when another MCM plan is missing", () => {
  const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
    planIds: ["404-missing", "123-valid"],
    readMcm: ({ planId }) =>
      planId === "404-missing"
        ? Effect.fail(
            new Mcm.McmReleaseError({
              reason: "not-found",
              cause: new Error("MCM plan was not found"),
            }),
          )
        : undefined,
  });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sync = yield* DeliverySync.DeliverySyncReactor;
    const item = test.item();
    yield* insertWorkItem(item);
    test.publish(2);
    yield* sync.drain();
    const updated = test.item();
    expect(test.closed()).toBe(1);
    expect(updated.status).toBe("done");
    expect(updated.acceptedAt).toBeNull();
    expect(updated.delivery?.syncedRevision).toBe(1);
    expect(updated.delivery?.syncError).toBeNull();
    expect(updated.delivery?.evidence.releases).toHaveLength(2);
    expect(updated.delivery?.evidence.pullRequests).toEqual(
      updated.delivery?.scope.requiredPullRequests.map((url) => ({ url, merged: true })),
    );
    expect(test.mutates()).toBe(0);
    expect(
      yield* sql<{
        found: number;
      }>`SELECT 1 AS found FROM work_item_delivery_actions WHERE work_item_id = ${item.id} AND kind = 'create_mcm'`,
    ).toHaveLength(0);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "migrates a missing MCM plan to stalePlans while persisting valid evidence for the rest",
  () => {
    const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
      planIds: ["404-missing", "123-valid"],
      readMcm: ({ planId }) =>
        planId === "404-missing"
          ? Effect.fail(
              new Mcm.McmReleaseError({
                reason: "not-found",
                cause: new Error("MCM plan was not found"),
              }),
            )
          : undefined,
    });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      const item = test.item();
      yield* insertWorkItem(item);
      test.publish(1);
      yield* sync.drain();
      const updated = test.item();
      expect(updated.status).toBe("todo");
      expect(updated.delivery?.externalState).toBe("open");
      expect(updated.delivery?.externalStateCategory).toBe("todo");
      expect(updated.delivery?.evidence.pullRequests).toEqual(
        updated.delivery?.scope.requiredPullRequests.map((url) => ({ url, merged: true })),
      );
      expect(updated.delivery?.evidence.releases).toHaveLength(1);
      expect(updated.delivery?.evidence.planIds).toEqual(["123-valid"]);
      expect(updated.delivery?.evidence.stalePlans).toEqual([
        expect.objectContaining({ planId: "404-missing", reason: "not_found" }),
      ]);
      expect(updated.delivery?.syncError).toBeNull();
      expect(test.mutates()).toBe(0);
      expect(
        yield* sql<{
          found: number;
        }>`SELECT 1 AS found FROM work_item_delivery_actions WHERE work_item_id = ${item.id} AND kind = 'create_mcm'`,
      ).toHaveLength(0);

      const readsAfterFailure = test.mcmReads();
      expect(readsAfterFailure).toBe(2);
      yield* sync.drain();
      expect(test.mcmReads()).toBe(readsAfterFailure + 1);

      const refreshed = yield* sync.refresh(item.id);
      expect(test.mcmReads()).toBe(readsAfterFailure + 2);
      expect(refreshed.item.status).toBe("todo");
      expect(refreshed.item.delivery?.externalState).toBe("open");
      expect(refreshed.item.delivery?.evidence.pullRequests).toHaveLength(2);
      expect(refreshed.item.delivery?.evidence.releases).toHaveLength(1);
      expect(refreshed.item.delivery?.evidence.planIds).toEqual(["123-valid"]);
      expect(refreshed.item.delivery?.evidence.stalePlans).toEqual([
        expect.objectContaining({ planId: "404-missing", reason: "not_found" }),
      ]);
      expect(refreshed.item.delivery?.syncError).toBeNull();
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect.each(["unauthenticated", "forbidden", "command-failed"] as const)(
  "keeps %s MCM failures fail-fast instead of isolating them as missing plans",
  (reason) => {
    const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
      planIds: ["123"],
      readMcm: () =>
        Effect.fail(
          new Mcm.McmReleaseError({
            reason,
            cause: new Error("MCM access failed"),
          }),
        ),
    });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      const item = test.item();
      yield* insertWorkItem(item);
      test.publish(2);
      yield* sync.drain();
      const updated = test.item();
      expect(updated.delivery?.syncError).toContain("Could not synchronize delivery:");
      expect(updated.delivery?.externalState).toBeUndefined();
      expect(updated.delivery?.evidence.pullRequests).toEqual([]);
      expect(updated.status).not.toBe("done");
      expect(test.closed()).toBe(0);
      expect(test.mutates()).toBe(0);
      expect(
        yield* sql<{
          found: number;
        }>`SELECT 1 AS found FROM work_item_delivery_actions WHERE work_item_id = ${item.id} AND kind = 'create_mcm'`,
      ).toHaveLength(0);

      const manual = yield* Effect.result(sync.refresh(item.id));
      expect(manual._tag).toBe("Failure");
      if (manual._tag === "Failure") {
        expect(isWorkItemError(manual.failure)).toBe(true);
        expect(manual.failure.code).toBe("execution");
      }
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "refreshes unconfirmed PR evidence on manual refresh without reading the issue or MCM",
  () => {
    const prs = ["https://github.com/acme/app/pull/1", "https://github.com/acme/app/pull/2"];
    const test = setup("github", 2, false, "meituanIntegrationEnabled", {
      prs,
      delivery: {
        scope: {
          revision: 1,
          confirmedRevision: null,
          requiredPullRequests: prs,
          changedServices: [],
        },
      },
    });
    return Effect.gen(function* () {
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* insertWorkItem(test.item());
      const refreshed = yield* sync.refresh(test.item().id);
      expect(refreshed.item.delivery?.evidence.pullRequests).toEqual(
        prs.map((url) => ({ url, merged: true })),
      );
      expect(refreshed.item.delivery?.scope.confirmedRevision).toBeNull();
      expect(test.reads()).toBe(0);
      expect(test.closed()).toBe(0);
      expect(test.mcmReads()).toBe(0);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("clears a stale syncError when an unconfirmed delivery refresh succeeds", () => {
  const prs = ["https://github.com/acme/app/pull/1"];
  const test = setup("github", 1, false, "meituanIntegrationEnabled", {
    prs,
    delivery: {
      syncError: "Could not synchronize delivery: transient network failure",
      scope: {
        revision: 1,
        confirmedRevision: null,
        requiredPullRequests: prs,
        changedServices: [],
      },
      evidence: {
        pullRequests: prs.map((url) => ({ url, merged: true })),
        releases: [],
        planIds: [],
        anomaly: null,
      },
    },
  });
  return Effect.gen(function* () {
    const sync = yield* DeliverySync.DeliverySyncReactor;
    yield* insertWorkItem(test.item());
    const refreshed = yield* sync.refresh(test.item().id);
    expect(refreshed.item.delivery?.syncError).toBeNull();
    expect(refreshed.item.delivery?.scope.confirmedRevision).toBeNull();
    expect(test.reads()).toBe(0);
    expect(test.closed()).toBe(0);
    expect(test.mcmReads()).toBe(0);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "refreshes unconfirmed PR evidence in the background only from local snapshots and cache",
  () => {
    const prs = [meituanPrUrl(22), meituanPrUrl(23)];
    const test = setup("meituan", 1, false, "meituanIntegrationEnabled", {
      prs,
      settled: true,
      delivery: {
        scope: {
          revision: 1,
          confirmedRevision: null,
          requiredPullRequests: prs,
          changedServices: [],
        },
      },
    });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const key = MeituanExternalStatusCache.meituanPrCacheKey({
        host: "git.sankuai.com",
        repository: "sa/web",
        number: 23,
      });
      yield* sql`
        INSERT INTO meituan_external_status_cache (
          kind, canonical_key, state, is_terminal, payload_json, fetched_at, last_accessed_at
        ) VALUES ('pr', ${key}, 'merged', 1, '{}', 0, 0)
      `;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* insertWorkItem(test.item());
      yield* sync.drain();
      expect(test.item().delivery?.evidence.pullRequests).toEqual(
        prs.map((url) => ({ url, merged: true })),
      );
      expect(test.item().delivery?.scope.confirmedRevision).toBeNull();
      expect(test.reads()).toBe(0);
      expect(test.closed()).toBe(0);
      expect(test.mcmReads()).toBe(0);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("completes a confirmed PR-only ONES delivery once every PR merges", () => {
  const prs = [meituanPrUrl(22), meituanPrUrl(23)];
  const test = setup("meituan", 0, false, "meituanIntegrationEnabled", {
    prs,
    planIds: [],
    delivery: {
      scope: {
        revision: 1,
        confirmedRevision: 1,
        requiredPullRequests: prs,
        changedServices: [],
      },
    },
  });
  return Effect.gen(function* () {
    const sync = yield* DeliverySync.DeliverySyncReactor;
    yield* TestClock.adjust("0 seconds");
    yield* insertWorkItem(test.item());
    yield* sync.drain();
    expect(test.item().delivery?.evidence.pullRequests).toEqual(
      prs.map((url) => ({ url, merged: false })),
    );
    expect(test.closed()).toBe(0);
    expect(test.item().status).not.toBe("done");

    // The awaiting_merge steady poll must keep watching a PR-only Meituan delivery.
    test.setMergedCount(2);
    yield* TestClock.adjust("1 minute");
    expect(test.item().delivery?.evidence.pullRequests).toEqual(
      prs.map((url) => ({ url, merged: true })),
    );
    expect(test.closed()).toBe(1);
    expect(test.item().delivery?.syncedRevision).toBe(1);
    expect(test.item().status).toBe("done");
    expect(test.mcmReads()).toBe(0);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("keeps stored merged evidence when a background drain has no local PR evidence", () => {
  const prs = ["https://github.com/acme/app/pull/1"];
  const test = setup("github", 0, false, "meituanIntegrationEnabled", {
    prs,
    sourcePullRequestLinks: false,
    delivery: {
      scope: {
        revision: 1,
        confirmedRevision: null,
        requiredPullRequests: prs,
        changedServices: [],
      },
      evidence: {
        pullRequests: [{ url: prs[0]!, merged: true }],
        releases: [],
        planIds: [],
        anomaly: null,
      },
    },
  });
  return Effect.gen(function* () {
    const sync = yield* DeliverySync.DeliverySyncReactor;
    yield* insertWorkItem(test.item());
    const initialVersion = test.item().version;
    yield* sync.drain();
    yield* sync.drain();
    expect(test.item().delivery?.evidence.pullRequests).toEqual([{ url: prs[0], merged: true }]);
    expect(test.item().version).toBe(initialVersion);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("keeps stored merged evidence when a manual refresh PR provider fails", () => {
  const prs = ["https://github.com/acme/app/pull/1"];
  const test = setup("github", 0, false, "meituanIntegrationEnabled", {
    prs,
    summary: () => Effect.fail(new Error("PR provider unavailable") as never),
    delivery: {
      scope: {
        revision: 1,
        confirmedRevision: null,
        requiredPullRequests: prs,
        changedServices: [],
      },
      evidence: {
        pullRequests: [{ url: prs[0]!, merged: true }],
        releases: [],
        planIds: [],
        anomaly: null,
      },
    },
  });
  return Effect.gen(function* () {
    const sync = yield* DeliverySync.DeliverySyncReactor;
    yield* insertWorkItem(test.item());
    const initialVersion = test.item().version;
    const refreshed = yield* sync.refresh(test.item().id);
    expect(refreshed.item.delivery?.evidence.pullRequests).toEqual([{ url: prs[0], merged: true }]);
    expect(refreshed.item.version).toBe(initialVersion);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "throttles unconfirmed delivery background polling to 5 minutes and wakes on local PR changes",
  () => {
    const prs = ["https://github.com/acme/app/pull/1", "https://github.com/acme/app/pull/2"];
    const test = setup("github", 0, false, "meituanIntegrationEnabled", {
      prs,
      delivery: {
        scope: {
          revision: 1,
          confirmedRevision: null,
          requiredPullRequests: prs,
          changedServices: [],
        },
      },
    });
    return Effect.gen(function* () {
      const gets = yield* Queue.unbounded<WorkItemId>();
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* TestClock.adjust("0 seconds");
      const item = test.item();
      yield* insertWorkItem(item);
      yield* sync.drain();
      expect(test.item().delivery?.evidence.pullRequests).toEqual(
        prs.map((url) => ({ url, merged: false })),
      );

      const baselineShellReads = test.threadShellReads();
      test.onGet((id) => Queue.offer(gets, id));
      for (let minute = 1; minute <= 3; minute++) {
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(gets)).toBe(item.id);
        expect(test.threadShellReads()).toBe(baselineShellReads + minute);
      }

      test.setMergedCount(2);
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(gets)).toBe(item.id);
      expect(test.item().delivery?.evidence.pullRequests).toEqual(
        prs.map((url) => ({ url, merged: true })),
      );
      expect(test.item().delivery?.scope.confirmedRevision).toBeNull();
      expect(test.reads()).toBe(0);
      expect(test.mcmReads()).toBe(0);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "reads external issue, MCM plans, and pull request state concurrently during refresh",
  () =>
    Effect.gen(function* () {
      const issueStarted = yield* Deferred.make<void>();
      const mcmStarted = yield* Deferred.make<void>();
      const prStarted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let releaseReadGate = true;
      const prs = [
        "https://git.sankuai.com/projects/acme/repos/api/pull-requests/1",
        "https://git.sankuai.com/projects/acme/repos/worker/pull-requests/2",
      ];
      const test = setup("meituan", 0, false, "meituanIntegrationEnabled", {
        prs,
        sourcePullRequestLinks: false,
        summary: (input) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(prStarted, undefined);
            yield* Deferred.await(release);
            return {
              number: input.number,
              state: "merged",
            } as PullRequestSummary;
          }),
      });
      test.publish(2);
      test.onRead(() =>
        releaseReadGate
          ? Effect.gen(function* () {
              releaseReadGate = false;
              yield* Deferred.succeed(issueStarted, undefined);
              yield* Deferred.await(release);
            })
          : Effect.void,
      );
      test.onMcmRead(() =>
        Effect.gen(function* () {
          yield* Deferred.succeed(mcmStarted, undefined);
          yield* Deferred.await(release);
        }),
      );
      return yield* Effect.gen(function* () {
        const sync = yield* DeliverySync.DeliverySyncReactor;
        yield* insertWorkItem(test.item());
        const drain = yield* sync.drain().pipe(Effect.forkChild);
        // All three external reads must enter before any of them completes.
        yield* Deferred.await(issueStarted);
        yield* Deferred.await(mcmStarted);
        yield* Deferred.await(prStarted);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(drain);
        expect(test.closed()).toBe(1);
        expect(test.item().delivery?.syncedRevision).toBe(1);
      }).pipe(Effect.provide(test.layer), Effect.scoped);
    }),
);

it.effect(
  "gates periodic background drains on BackgroundPolicy host work while allowing explicit drain and manual refresh",
  () => {
    const test = setup("meituan", 2);
    let allowHostWork = false;
    const hostPolicy = Layer.succeed(
      BackgroundPolicy.BackgroundPolicy,
      BackgroundPolicy.BackgroundPolicy.of({
        reportClientActivity: () => Effect.void,
        removeRpcClient: () => Effect.void,
        snapshot: Effect.die("unused in DeliverySyncReactor tests"),
        shouldRunScopeWork: () => Effect.sync(() => allowHostWork),
        shouldRunOpportunisticWork: Effect.sync(() => allowHostWork),
        shouldRunHostWork: Effect.sync(() => allowHostWork),
      }),
    );
    return Effect.gen(function* () {
      const issueReads = yield* Queue.unbounded<number>();
      const mcmReads = yield* Queue.unbounded<number>();
      const sync = yield* DeliverySync.DeliverySyncReactor;
      const item = test.item();
      yield* insertWorkItem(item);
      test.onRead(() => Queue.offer(issueReads, test.reads()));
      test.onMcmRead(() => Queue.offer(mcmReads, test.mcmReads()));

      for (let minute = 1; minute <= 6; minute++) {
        yield* TestClock.adjust("1 minute");
      }
      expect(test.reads()).toBe(0);
      expect(test.mcmReads()).toBe(0);

      // Manual refresh and explicit drain bypass the periodic host-work gate.
      yield* sync.refresh(item.id);
      expect(yield* Queue.take(issueReads)).toBe(1);
      expect(yield* Queue.take(mcmReads)).toBe(1);

      yield* sync.drain();
      expect(yield* Queue.take(issueReads)).toBe(2);
      expect(yield* Queue.take(mcmReads)).toBe(2);

      // Periodic ticks stay paused while host work is disallowed, even past the steady window.
      for (let minute = 1; minute <= 6; minute++) {
        yield* TestClock.adjust("1 minute");
      }
      expect(test.reads()).toBe(2);
      expect(test.mcmReads()).toBe(2);

      // Once host work resumes, the next periodic tick immediately polls the due item.
      allowHostWork = true;
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(issueReads)).toBe(3);
      expect(yield* Queue.take(mcmReads)).toBe(3);
    }).pipe(Effect.provide(test.layer.pipe(Layer.provide(hostPolicy))), Effect.scoped);
  },
);

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const MERGE_A = "c".repeat(40);
const MERGE_B = "d".repeat(40);
const PROD_A = "e".repeat(40);
const PROD_B = "f".repeat(40);

const singleServiceScope = (prs: ReadonlyArray<string>) => ({
  revision: 1,
  confirmedRevision: 1,
  requiredPullRequests: prs,
  changedServices: [{ appkey: "acme.api", target: "prod", revision: prs[0]! }],
});

const prAnchorFor = (prs: ReadonlyArray<string>) => (url: string, index: number) =>
  url === prs[index]
    ? {
        headSha: index === 0 ? HEAD_A : HEAD_B,
        mergeCommitSha: index === 0 ? MERGE_A : MERGE_B,
        baseBranch: "main",
        mergedAt: "2026-11-13T00:00:00.000Z",
      }
    : undefined;

const livePipeline = (input: {
  readonly id: string;
  readonly commitSha: string;
  readonly packageId?: string;
}): PlusRelease.PlusPipeline => ({
  id: input.id,
  commitSha: input.commitSha,
  label: null,
  status: "success",
  state: "finished",
  finished: true,
  finishedAt: "2026-12-27T03:00:00.000Z",
  packageId: input.packageId ?? null,
  packageName: null,
});

const livePackage = (input: {
  readonly id: string;
  readonly commitSha: string;
  readonly percentage?: number;
  readonly deployConfirmed?: boolean;
}): PlusRelease.PlusInUsePackage => ({
  id: input.id,
  name: null,
  packageName: null,
  commitSha: input.commitSha,
  label: null,
  percentage: input.percentage ?? 100,
  latestDeployTime: "2026-12-27T02:00:00.000Z",
  isDeploySuccess: false,
  deployConfirmed: input.deployConfirmed ?? true,
});

const liveRelease = (
  input: {
    readonly packages?: ReadonlyArray<PlusRelease.PlusInUsePackage>;
    readonly pipeline?: PlusRelease.PlusPipeline | null;
    readonly releaseType?: string | null;
    readonly hasConfirmedDeploySuccess?: boolean;
  } = {},
): PlusRelease.PlusLiveRelease => ({
  kind: "live",
  releaseId: "9001",
  releaseType: input.releaseType ?? "release",
  environment: "prod",
  inUsePackages: input.packages ?? [],
  latestSuccessfulPipeline: input.pipeline ?? null,
  recentPipelines: input.pipeline ? [input.pipeline] : [],
  hasConfirmedDeploySuccess: input.hasConfirmedDeploySuccess ?? true,
});

it.effect("self-heals a deleted MCM plan via Plus verification and MCM reverse lookup", () => {
  const prs = [meituanPrUrl(22), meituanPrUrl(23)];
  const plusInputs: Array<
    Parameters<PlusRelease.PlusReleaseService["Service"]["inspectLiveRelease"]>[0]
  > = [];
  const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
    prs,
    planIds: ["1139273"],
    delivery: { scope: singleServiceScope(prs) },
    prAnchor: prAnchorFor(prs),
    readMcm: () =>
      Effect.fail(
        new Mcm.McmReleaseError({
          reason: "not-found",
          cause: new Error("MCM plan was deleted"),
        }),
      ),
    plus: (input) =>
      Effect.sync(() => {
        plusInputs.push(input);
        return liveRelease({
          packages: [livePackage({ id: "1", commitSha: PROD_A })],
          pipeline: livePipeline({ id: "998877", commitSha: PROD_A, packageId: "1" }),
        });
      }),
    findPlanByPipelineId: () => Effect.succeed("1139671"),
    commitVerification: {
      verify: (input) =>
        Effect.sync(() => {
          expect(input.prCommitSha).toBe(MERGE_A);
          expect(input.prodCommitShas).toEqual([PROD_A]);
          return { status: "deployed" as const };
        }),
    },
  });
  return Effect.gen(function* () {
    const sync = yield* DeliverySync.DeliverySyncReactor;
    yield* insertWorkItem(test.item());
    yield* sync.drain();
    const updated = test.item();
    expect(test.closed()).toBe(1);
    expect(updated.status).toBe("done");
    expect(updated.delivery?.syncedRevision).toBe(1);
    expect(updated.delivery?.syncError).toBeNull();
    expect(updated.delivery?.evidence.planIds).toEqual([]);
    expect(updated.delivery?.evidence.stalePlans).toEqual([
      expect.objectContaining({
        planId: "1139273",
        reason: "not_found",
        supersededByPlanId: "1139671",
        verifiedCommitSha: PROD_A,
      }),
    ]);
    expect(updated.delivery?.evidence.releases).toEqual([
      expect.objectContaining({
        appkey: "acme.api",
        target: "prod",
        revision: prs[0],
        planId: "1139671",
        completed: true,
        verificationSource: "superseded_mcm",
        verifiedCommitSha: PROD_A,
        pipelineId: "998877",
      }),
    ]);
    expect(plusInputs[0]).toMatchObject({
      appkey: "acme.api",
      target: "prod",
      repository: "sa/web",
    });
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "completes through plus_live_commit when a cancelled MCM plan is superseded without an MCM match",
  () => {
    const prs = [meituanPrUrl(22), meituanPrUrl(23)];
    const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
      prs,
      planIds: ["123"],
      delivery: { scope: singleServiceScope(prs) },
      prAnchor: prAnchorFor(prs),
      inspectMcm: ({ planId }) =>
        Effect.succeed({ planId, status: 4, cancelled: true, releases: [] }),
      plus: () =>
        Effect.succeed(
          liveRelease({
            packages: [livePackage({ id: "1", commitSha: PROD_A })],
            pipeline: livePipeline({ id: "998877", commitSha: PROD_A, packageId: "1" }),
          }),
        ),
      findPlanByPipelineId: () => Effect.succeed(null),
      commitVerification: {
        verify: () => Effect.succeed({ status: "deployed" as const }),
      },
    });
    return Effect.gen(function* () {
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* insertWorkItem(test.item());
      yield* sync.drain();
      const updated = test.item();
      expect(test.closed()).toBe(1);
      expect(updated.status).toBe("done");
      expect(updated.delivery?.syncError).toBeNull();
      expect(updated.delivery?.evidence.planIds).toEqual([]);
      expect(updated.delivery?.evidence.stalePlans).toEqual([
        expect.objectContaining({
          planId: "123",
          reason: "cancelled",
          supersededByPlanId: null,
          verifiedCommitSha: PROD_A,
        }),
      ]);
      expect(updated.delivery?.evidence.releases).toEqual([
        expect.objectContaining({
          planId: "plus:998877",
          completed: true,
          verificationSource: "plus_live_commit",
          verifiedCommitSha: PROD_A,
          pipelineId: "998877",
        }),
      ]);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect.each([
  { label: "awaiting_plan with no MCM plan", planIds: [] as ReadonlyArray<string>, draft: false },
  { label: "awaiting_release with a non-covering draft plan", planIds: ["999"], draft: true },
])("piggybacks a detected release while $label", ({ planIds, draft }) => {
  const prs = [meituanPrUrl(22), meituanPrUrl(23)];
  const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
    prs,
    planIds,
    delivery: { scope: singleServiceScope(prs) },
    prAnchor: prAnchorFor(prs),
    plus: () =>
      Effect.succeed(
        liveRelease({
          packages: [livePackage({ id: "1", commitSha: PROD_A })],
          pipeline: livePipeline({ id: "998877", commitSha: PROD_A, packageId: "1" }),
        }),
      ),
    findPlanByPipelineId: () => Effect.succeed("1139671"),
    commitVerification: {
      verify: () => Effect.succeed({ status: "deployed" as const }),
    },
  });
  return Effect.gen(function* () {
    const sync = yield* DeliverySync.DeliverySyncReactor;
    yield* insertWorkItem(test.item());
    yield* sync.drain();
    const updated = test.item();
    expect(test.closed()).toBe(1);
    expect(updated.status).toBe("done");
    expect(updated.delivery?.syncError).toBeNull();
    expect(updated.delivery?.evidence.planIds).toEqual([]);
    expect(updated.delivery?.evidence.releases).toEqual([
      expect.objectContaining({
        planId: "1139671",
        completed: true,
        verificationSource: "superseded_mcm",
        verifiedCommitSha: PROD_A,
      }),
    ]);
    if (draft) {
      expect(updated.delivery?.evidence.stalePlans).toEqual([
        expect.objectContaining({
          planId: "999",
          reason: "superseded",
          supersededByPlanId: "1139671",
          verifiedCommitSha: PROD_A,
        }),
      ]);
    } else {
      expect(updated.delivery?.evidence.stalePlans).toBeUndefined();
    }
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "returns a deleted MCM plan to awaiting_plan when Plus cannot prove deployment and keeps polling",
  () => {
    const prs = [meituanPrUrl(22), meituanPrUrl(23)];
    let plusCalls = 0;
    let findCalls = 0;
    const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
      prs,
      planIds: ["1139273"],
      delivery: { scope: singleServiceScope(prs) },
      prAnchor: prAnchorFor(prs),
      readMcm: () =>
        Effect.fail(
          new Mcm.McmReleaseError({
            reason: "not-found",
            cause: new Error("MCM plan was deleted"),
          }),
        ),
      plus: () =>
        Effect.sync(() => {
          plusCalls += 1;
          return liveRelease({
            packages: [livePackage({ id: "1", commitSha: PROD_A })],
            pipeline: livePipeline({ id: "998877", commitSha: PROD_A, packageId: "1" }),
          });
        }),
      findPlanByPipelineId: () =>
        Effect.sync(() => {
          findCalls += 1;
          return "1139671";
        }),
      commitVerification: {
        verify: () => Effect.succeed({ status: "not_deployed" as const }),
      },
    });
    return Effect.gen(function* () {
      const gets = yield* Queue.unbounded<WorkItemId>();
      const reads = yield* Queue.unbounded<number>();
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* insertWorkItem(test.item());
      yield* sync.drain();
      const item = test.item();
      expect(item.status).toBe("todo");
      expect(item.delivery?.evidence.planIds).toEqual([]);
      expect(item.delivery?.evidence.releases).toEqual([]);
      expect(item.delivery?.evidence.stalePlans).toEqual([
        expect.objectContaining({ planId: "1139273", reason: "not_found" }),
      ]);
      expect(item.delivery?.syncError).toBeNull();
      expect(plusCalls).toBe(1);
      expect(findCalls).toBe(0);

      const baselineReads = test.reads();
      test.onGet((id) => Queue.offer(gets, id));
      test.onRead(() => Queue.offer(reads, test.reads()));
      for (let minute = 1; minute <= 4; minute++) {
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(gets)).toBe(item.id);
      }
      expect(test.reads()).toBe(baselineReads);
      expect(plusCalls).toBe(1);
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(gets)).toBe(item.id);
      yield* Queue.take(reads);
      expect(test.reads()).toBe(baselineReads + 1);
      expect(plusCalls).toBe(2);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("surfaces revert warnings without completing and keeps periodic polling", () => {
  const prs = [meituanPrUrl(22), meituanPrUrl(23)];
  let verifyCalls = 0;
  const revertSha = "abcdef1" + "1".repeat(33);
  const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
    prs,
    planIds: [],
    delivery: { scope: singleServiceScope(prs) },
    prAnchor: prAnchorFor(prs),
    plus: () =>
      Effect.succeed(
        liveRelease({
          packages: [livePackage({ id: "1", commitSha: PROD_A })],
          pipeline: livePipeline({ id: "998877", commitSha: PROD_A, packageId: "1" }),
        }),
      ),
    commitVerification: {
      verify: () =>
        Effect.sync(() => {
          verifyCalls += 1;
          return {
            status: "reverted" as const,
            revertCommitSha: revertSha,
            revertSubject: 'Revert "Feature"',
            prodCommitSha: PROD_A,
          };
        }),
    },
  });
  return Effect.gen(function* () {
    const gets = yield* Queue.unbounded<WorkItemId>();
    const sync = yield* DeliverySync.DeliverySyncReactor;
    yield* insertWorkItem(test.item());
    yield* sync.drain();
    const item = test.item();
    expect(test.closed()).toBe(0);
    expect(item.status).not.toBe("done");
    expect(item.delivery?.evidence.releases).toEqual([]);
    expect(item.delivery?.syncError).toContain("#22");
    expect(item.delivery?.syncError).toContain("abcdef1");
    expect(verifyCalls).toBe(1);

    test.onGet((id) => Queue.offer(gets, id));
    for (let minute = 1; minute <= 5; minute++) {
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(gets)).toBe(item.id);
    }
    expect(verifyCalls).toBe(2);
    expect(test.item().delivery?.syncError).toContain("abcdef1");
    expect(test.item().status).not.toBe("done");
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "waits for every prod package in a canary rollout and requires 100% rollout before completing",
  () => {
    const prs = [meituanPrUrl(22), meituanPrUrl(23)];
    const canaryTest = setup("meituan", 2, false, "meituanIntegrationEnabled", {
      prs,
      planIds: [],
      delivery: { scope: singleServiceScope(prs) },
      prAnchor: prAnchorFor(prs),
      plus: () =>
        Effect.succeed(
          liveRelease({
            packages: [
              livePackage({ id: "1", commitSha: PROD_A, percentage: 50 }),
              livePackage({ id: "2", commitSha: PROD_B, percentage: 50 }),
            ],
            pipeline: livePipeline({ id: "998877", commitSha: PROD_B, packageId: "2" }),
          }),
        ),
      commitVerification: {
        verify: (input) =>
          Effect.sync(() => {
            expect(input.prodCommitShas).toEqual([PROD_A, PROD_B]);
            return { status: "not_deployed" as const };
          }),
      },
    });
    let partialVerifyCalls = 0;
    const partialTest = setup("meituan", 2, false, "meituanIntegrationEnabled", {
      prs,
      planIds: [],
      delivery: { scope: singleServiceScope(prs) },
      prAnchor: prAnchorFor(prs),
      plus: () =>
        Effect.succeed(
          liveRelease({
            packages: [livePackage({ id: "1", commitSha: PROD_A, percentage: 33 })],
            pipeline: livePipeline({ id: "998877", commitSha: PROD_A, packageId: "1" }),
          }),
        ),
      commitVerification: {
        verify: () =>
          Effect.sync(() => {
            partialVerifyCalls += 1;
            return { status: "deployed" as const };
          }),
      },
    });
    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const sync = yield* DeliverySync.DeliverySyncReactor;
        yield* insertWorkItem(canaryTest.item());
        yield* sync.drain();
        expect(canaryTest.closed()).toBe(0);
        expect(canaryTest.item().status).not.toBe("done");
        expect(canaryTest.item().delivery?.evidence.releases).toEqual([]);
        expect(canaryTest.item().delivery?.syncError).toBeNull();
      }).pipe(Effect.provide(canaryTest.layer), Effect.scoped);
      yield* Effect.gen(function* () {
        const sync = yield* DeliverySync.DeliverySyncReactor;
        yield* insertWorkItem(partialTest.item());
        yield* sync.drain();
        expect(partialTest.closed()).toBe(0);
        expect(partialTest.item().delivery?.evidence.releases).toEqual([]);
        expect(partialVerifyCalls).toBe(0);
      }).pipe(Effect.provide(partialTest.layer), Effect.scoped);
    });
  },
);

it.effect(
  "preserves verified superseded_mcm releases across syncs and flags rollback anomalies",
  () => {
    const prs = [meituanPrUrl(22), meituanPrUrl(23)];
    let currentProdSha = PROD_A;
    let verifyStatus: "deployed" | "not_deployed" = "deployed";
    const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
      prs,
      planIds: [],
      delivery: { scope: singleServiceScope(prs) },
      prAnchor: prAnchorFor(prs),
      plus: () =>
        Effect.succeed(
          liveRelease({
            packages: [livePackage({ id: "1", commitSha: currentProdSha })],
            pipeline: livePipeline({ id: "998877", commitSha: currentProdSha, packageId: "1" }),
          }),
        ),
      findPlanByPipelineId: () => Effect.succeed("1139671"),
      commitVerification: {
        verify: () => Effect.succeed({ status: verifyStatus }),
      },
    });
    return Effect.gen(function* () {
      const sync = yield* DeliverySync.DeliverySyncReactor;
      const item = test.item();
      yield* insertWorkItem(item);
      yield* sync.drain();
      expect(test.closed()).toBe(1);
      expect(test.item().status).toBe("done");
      const releases = test.item().delivery?.evidence.releases;
      expect(releases).toEqual([
        expect.objectContaining({
          planId: "1139671",
          verificationSource: "superseded_mcm",
          verifiedCommitSha: PROD_A,
        }),
      ]);

      const preserved = yield* sync.refresh(item.id);
      expect(preserved.item.status).toBe("done");
      expect(preserved.item.delivery?.evidence.releases).toEqual(releases);
      expect(preserved.item.delivery?.evidence.anomaly).toBeNull();

      currentProdSha = PROD_B;
      verifyStatus = "not_deployed";
      const rolledBack = yield* sync.refresh(item.id);
      expect(rolledBack.item.delivery?.evidence.releases).toEqual([]);
      expect(rolledBack.item.delivery?.evidence.anomaly).toContain("no longer covers");
      expect(rolledBack.item.status).toBe("in_progress");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

const OLD_1 = "1".repeat(40);
const NEW_2 = "2".repeat(40);

it.effect(
  "updates persisted pull request evidence from fresh reads instead of stale values",
  () => {
    const prs = ["https://github.com/acme/app/pull/1"];
    let currentHead = OLD_1;
    const test = setup("github", 0, false, "meituanIntegrationEnabled", {
      prs,
      prAnchor: () => ({ headSha: currentHead, baseBranch: "main" }),
    });
    return Effect.gen(function* () {
      const sync = yield* DeliverySync.DeliverySyncReactor;
      const item = test.item();
      yield* insertWorkItem(item);
      yield* sync.drain();
      expect(test.item().delivery?.evidence.pullRequests[0]?.headSha).toBe(OLD_1);

      currentHead = NEW_2;
      test.setMergedCount(1);
      const refreshed = yield* sync.refresh(item.id);
      const evidence = refreshed.item.delivery?.evidence.pullRequests[0];
      expect(evidence?.merged).toBe(true);
      expect(evidence?.headSha).toBe(NEW_2);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("rollback verification uses the PR merge commit and ignores the old prod commit", () => {
  const prs = [meituanPrUrl(22), meituanPrUrl(23)];
  const verifyInputs: Array<
    Parameters<
      DeliveryCommitVerification.DeliveryCommitVerificationService["Service"]["verifyCommitDeployed"]
    >[0]
  > = [];
  const scope = singleServiceScope(prs);
  const priorRelease = {
    ...scope.changedServices[0]!,
    planId: "1139671",
    completed: true,
    verificationSource: "superseded_mcm" as const,
    verifiedCommitSha: PROD_A,
  };
  const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
    prs,
    planIds: [],
    delivery: {
      scope,
      evidence: {
        pullRequests: [],
        releases: [priorRelease],
        planIds: [],
        anomaly: null,
      },
    },
    prAnchor: prAnchorFor(prs),
    plus: () =>
      Effect.succeed(
        liveRelease({
          packages: [livePackage({ id: "1", commitSha: PROD_A })],
          pipeline: livePipeline({ id: "998877", commitSha: PROD_A, packageId: "1" }),
        }),
      ),
    commitVerification: {
      verify: (input) =>
        Effect.sync(() => {
          verifyInputs.push(input);
          return { status: "not_deployed" as const };
        }),
    },
  });
  return Effect.gen(function* () {
    const sync = yield* DeliverySync.DeliverySyncReactor;
    yield* insertWorkItem(test.item());
    yield* sync.drain();
    expect(verifyInputs).toHaveLength(1);
    expect(verifyInputs[0]?.prCommitSha).toBe(MERGE_A);
    expect(verifyInputs[0]?.headSha).toBe(HEAD_A);
    expect(test.item().delivery?.evidence.releases).toEqual([]);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("preserves an active revert warning when a later probe is inconclusive", () => {
  const prs = [meituanPrUrl(22), meituanPrUrl(23)];
  const revertSha = "abcdef1" + "1".repeat(33);
  let mode: "reverted" | "unverifiable" = "reverted";
  const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
    prs,
    planIds: [],
    delivery: { scope: singleServiceScope(prs) },
    prAnchor: prAnchorFor(prs),
    plus: () =>
      Effect.succeed(
        liveRelease({
          packages: [livePackage({ id: "1", commitSha: PROD_A })],
          pipeline: livePipeline({ id: "998877", commitSha: PROD_A, packageId: "1" }),
        }),
      ),
    commitVerification: {
      verify: () =>
        Effect.succeed(
          mode === "reverted"
            ? {
                status: "reverted" as const,
                revertCommitSha: revertSha,
                revertSubject: 'Revert "Feature"',
                prodCommitSha: PROD_A,
              }
            : { status: "unverifiable" as const, reason: "commit_not_found" as const },
        ),
    },
  });
  return Effect.gen(function* () {
    const sync = yield* DeliverySync.DeliverySyncReactor;
    const item = test.item();
    yield* insertWorkItem(item);
    yield* sync.drain();
    const warning = test.item().delivery?.syncError;
    expect(warning).toContain("#22");
    expect(test.item().status).not.toBe("done");

    mode = "unverifiable";
    const refreshed = yield* sync.refresh(item.id);
    expect(refreshed.item.delivery?.syncError).toBe(warning);
    expect(refreshed.item.status).not.toBe("done");
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "does not annotate stale plans when only part of a multi-service delivery is covered",
  () => {
    const prs = [meituanPrUrl(22), meituanPrUrl(23)];
    const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
      prs,
      planIds: ["123"],
      delivery: {
        evidence: {
          pullRequests: [],
          releases: [],
          planIds: ["123"],
          anomaly: null,
          stalePlans: [
            { planId: "404", reason: "not_found", detectedAt: "2026-11-09T01:00:00.000Z" },
            { planId: "555", reason: "unbound", detectedAt: "2026-11-09T01:00:00.000Z" },
          ],
        },
      },
      readMcm: ({ planId, services }) =>
        planId === "123"
          ? Effect.succeed([
              {
                ...services[0]!,
                planId: "123",
                completed: true,
                verificationSource: "direct_mcm" as const,
              },
            ])
          : Effect.succeed([]),
    });
    return Effect.gen(function* () {
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* insertWorkItem(test.item());
      yield* sync.drain();
      const stale = test.item().delivery?.evidence.stalePlans ?? [];
      expect(stale.find((entry) => entry.planId === "404")?.supersededByPlanId).toBeUndefined();
      expect(stale.find((entry) => entry.planId === "555")?.supersededByPlanId).toBeUndefined();
      expect(test.item().delivery?.evidence.releases).toHaveLength(1);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "names a covering direct MCM plan on superseded drafts without annotating unbound plans",
  () => {
    const prs = [meituanPrUrl(22), meituanPrUrl(23)];
    const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
      prs,
      planIds: ["123", "999"],
      delivery: {
        scope: singleServiceScope(prs),
        evidence: {
          pullRequests: [],
          releases: [],
          planIds: ["123", "999"],
          anomaly: null,
          stalePlans: [
            { planId: "404", reason: "not_found", detectedAt: "2026-11-09T01:00:00.000Z" },
            { planId: "555", reason: "unbound", detectedAt: "2026-11-09T01:00:00.000Z" },
          ],
        },
      },
      readMcm: ({ planId, services }) =>
        planId === "123"
          ? Effect.succeed([
              {
                ...services[0]!,
                planId: "123",
                completed: true,
                verificationSource: "direct_mcm" as const,
              },
            ])
          : Effect.succeed([]),
    });
    return Effect.gen(function* () {
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* insertWorkItem(test.item());
      yield* sync.drain();
      const evidence = test.item().delivery?.evidence;
      expect(evidence?.planIds).toEqual(["123"]);
      const stale = evidence?.stalePlans ?? [];
      expect(stale.find((entry) => entry.planId === "404")).toMatchObject({
        supersededByPlanId: "123",
        verifiedCommitSha: null,
      });
      const unbound = stale.find((entry) => entry.planId === "555");
      expect(unbound?.reason).toBe("unbound");
      expect(unbound?.supersededByPlanId).toBeUndefined();
      expect(stale.find((entry) => entry.planId === "999")).toMatchObject({
        reason: "superseded",
        supersededByPlanId: "123",
        verifiedCommitSha: null,
      });
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("skips merge anchor backfill for settled direct MCM deliveries", () => {
  const prs = [meituanPrUrl(22), meituanPrUrl(23)];
  let anchorCalls = 0;
  const scope = singleServiceScope(prs);
  const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
    prs,
    delivery: {
      scope,
      evidence: {
        pullRequests: [],
        releases: [
          {
            ...scope.changedServices[0]!,
            planId: "123",
            completed: true,
            verificationSource: "direct_mcm",
          },
        ],
        planIds: ["123"],
        anomaly: null,
      },
    },
    commitVerification: {
      resolveAnchor: () =>
        Effect.sync(() => {
          anchorCalls += 1;
          return {
            mergeCommitSha: MERGE_A,
            mergedAt: null,
            headSha: null,
            baseBranch: "main",
            cwd: null,
          };
        }),
      verify: () => Effect.succeed({ status: "deployed" as const }),
    },
  });
  return Effect.gen(function* () {
    const sync = yield* DeliverySync.DeliverySyncReactor;
    yield* insertWorkItem(test.item());
    test.publish(1);
    yield* sync.drain();
    expect(anchorCalls).toBe(0);
    expect(test.item().delivery?.evidence.pullRequests[0]?.mergeCommitSha).toBeUndefined();
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "refreshes a legacy cached merged PR summary when verification needs missing anchors",
  () => {
    const prs = [meituanPrUrl(22)];
    const summaryCalls: Array<{ readonly bypassCache?: boolean }> = [];
    let anchorCalls = 0;
    const test = setup("meituan", 0, false, "meituanIntegrationEnabled", {
      prs,
      settled: true,
      delivery: {
        scope: singleServiceScope(prs),
        evidence: { pullRequests: [], releases: [], planIds: [], anomaly: null },
      },
      summary: (input, readOptions) =>
        Effect.sync(() => {
          summaryCalls.push(
            readOptions?.bypassCache === undefined ? {} : { bypassCache: readOptions.bypassCache },
          );
          return {
            ...meituanPrSummary(input, "merged"),
            headSha: HEAD_A,
            mergeCommitSha: MERGE_A,
          };
        }),
      commitVerification: {
        resolveAnchor: () =>
          Effect.sync(() => {
            anchorCalls += 1;
            return {
              mergeCommitSha: MERGE_A,
              mergedAt: null,
              headSha: HEAD_A,
              baseBranch: "main",
              cwd: null,
            };
          }),
        verify: () => Effect.succeed({ status: "deployed" as const }),
      },
    });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const key = MeituanExternalStatusCache.meituanPrCacheKey({
        host: "git.sankuai.com",
        repository: "sa/web",
        number: 22,
      });
      const legacySummary = meituanPrSummary(
        { projectId: ProjectId.make("project-1"), repository: "sa/web", number: 22 },
        "merged",
      );
      yield* sql`
      INSERT INTO meituan_external_status_cache (
        kind, canonical_key, state, is_terminal, payload_json, fetched_at, last_accessed_at
      ) VALUES ('pr', ${key}, 'merged', 1, ${JSON.stringify(legacySummary)}, 0, 0)
    `;
      yield* insertWorkItem(test.item());
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* sync.drain();
      expect(summaryCalls).toEqual([{ bypassCache: true }]);
      expect(anchorCalls).toBe(0);
      const evidence = test.item().delivery?.evidence.pullRequests[0];
      expect(evidence?.mergeCommitSha).toBe(MERGE_A);
      expect(evidence?.headSha).toBe(HEAD_A);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "surfaces the underlying sync error message and persists syncError when manual refresh fails",
  () => {
    const test = setup("meituan", 2);
    return Effect.gen(function* () {
      yield* insertWorkItem(test.item());
      const sync = yield* DeliverySync.DeliverySyncReactor;
      test.failIssueRead("invalid-target");

      const manual = yield* Effect.result(sync.refresh(test.item().id));
      expect(manual._tag).toBe("Failure");
      if (manual._tag === "Failure") {
        expect(isWorkItemError(manual.failure)).toBe(true);
        expect(manual.failure.code).toBe("execution");
        expect(manual.failure.message).toBe(
          "Could not synchronize delivery: issue read (invalid-target). Configure an issue source for this project first.",
        );
      }
      expect(test.item().delivery?.syncError).toBe(
        "Could not synchronize delivery: issue read (invalid-target). Configure an issue source for this project first.",
      );
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "preserves an unresolved revert verification warning in syncError when manual refresh fails",
  () => {
    const revertWarning =
      "Could not verify deployment of PR #12: commit abc1234 reverted it (Revert #12). Confirm whether to redeploy or reopen the issue.";
    const test = setup("meituan", 2, false, "meituanIntegrationEnabled", {
      delivery: { syncError: revertWarning },
    });
    return Effect.gen(function* () {
      yield* insertWorkItem(test.item());
      const sync = yield* DeliverySync.DeliverySyncReactor;
      test.failIssueRead("unavailable");

      const manual = yield* Effect.result(sync.refresh(test.item().id));
      expect(manual._tag).toBe("Failure");
      if (manual._tag === "Failure") {
        expect(manual.failure.message).toContain("issue read (unavailable)");
      }
      expect(test.item().delivery?.syncError).toBe(revertWarning);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);
