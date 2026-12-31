import { assert, it } from "@effect/vitest";
import { CommandId, EventId, IssueTrackerKind, VcsProcessExitError } from "@t3tools/contracts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import { driver } from "@t3tools/source-control-meituan/server/driver";
import * as TestHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";

import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import { threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import { workspaceThreadFixture } from "../../testkit/workspaceFixtures.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadIssues from "../orchestration-v2/ThreadIssueService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as BranchIssues from "../sourceControl/BranchIssueService.ts";
import * as Providers from "../sourceControl/SourceControlProviderRegistry.ts";
import * as Git from "../vcs/GitVcsDriver.ts";
import { verificationCheckpoints } from "../../testkit/VerificationFixtures.ts";
import * as WorkItems from "../work-items/WorkItemService.ts";
import { McmReleaseService } from "../work-items/McmReleaseService.ts";
import { makeMcmDraft } from "./MeituanMcmDraft.ts";
import { makeMeituanReleasePrep } from "./MeituanReleasePrep.ts";

const api = {
  repository: "team/api",
  cwd: "/api",
  alias: "api",
  branch: "feature/fix",
  headSha: "a".repeat(40),
  releases: ["com.example.api"],
};
const web = {
  ...api,
  repository: "team/web",
  cwd: "/web",
  alias: "web",
  releases: ["com.example.web"],
};
const thread = workspaceThreadFixture();
const issueBase = "https://mep.sankuai.com/app/ones/space/42/workItem/requirement";
const issue = `${issueBase}/detail/123`;
const other = `${issueBase}/detail/456`;
const prUrl = "https://dev.sankuai.com/code/repo-detail/team/api/pr/12/overview";
const webUrl = "https://dev.sankuai.com/code/repo-detail/team/web/pr/34/overview";

const pr = {
  id: 12,
  title: "PR",
  state: "OPEN",
  type: "normal",
  author: { mis: "a", name: "A" },
  fromRef: { repo: api.repository, branch: api.branch, commitId: api.headSha },
  toRef: { repo: api.repository, branch: "master", commitId: "b".repeat(40) },
  additions: 1,
  deletions: 1,
  commitNum: 1,
  reviewers: [],
  description: "",
  createdDate: "2026-10-16 18:36",
  url: prUrl,
};

function setup() {
  const bindings = new Map<string, string[]>();
  const writes: string[] = [];
  const requests: (typeof pr)[] = [];
  const state = { dropBinding: false, missing: false };
  const host = TestHost.layer({
    process: {
      run: ({ cwd, operation, command, args }) =>
        Effect.gen(function* () {
          const output = (value: unknown) => TestHost.processOutput(JSON.stringify(value));
          switch (operation) {
            case "branchIssues": {
              if (command === "ones2") {
                assert.deepEqual(args.slice(0, 4), ["branch", "associate", "-i", "123"]);
                writes.push(cwd);
                if (!state.dropBinding) bindings.set(cwd, [issue]);
                return output({});
              }
              if (state.missing)
                return yield* new VcsProcessExitError({
                  cwd,
                  operation,
                  command,
                  detail: "Not found",
                  exitCode: 1,
                  failureKind: "not-found",
                });
              return output({
                issues: (bindings.get(cwd) ?? []).map((link) => ({
                  id: link.split("/").at(-1),
                  link,
                  name: "需求",
                  state: "open",
                })),
              });
            }
            case "targetBranch":
              return output({ name: "master" });
            case "repositorySettings":
              return output({ requireIssueAssociated: false });
            case "existingChangeRequest":
              return output([]);
            case "listChangeRequests":
              return output(requests);
            case "createChangeRequest":
              assert.include(args, "--no-default-reviewers");
              assert.include(args, "修复说明");
              writes.push("create");
              requests.push(pr);
              return output(pr);
            default:
              return yield* Effect.die(new Error(`Unexpected ${command} ${operation}`));
          }
        }),
    },
  });
  const providers = Layer.effect(
    Providers.SourceControlProviderRegistry,
    Effect.gen(function* () {
      const { sourceControl: provider } = yield* driver.make;
      return Providers.SourceControlProviderRegistry.of({
        ...(yield* Providers.SourceControlProviderRegistry),
        resolveHandle: ({ cwd }) =>
          Effect.succeed({
            provider,
            context: {
              provider: {
                kind: provider.kind,
                name: "Meituan Code",
                baseUrl: "https://git.sankuai.com",
              },
              remoteName: "origin",
              remoteUrl: `git@git.sankuai.com:team${cwd}.git`,
            },
          }),
      });
    }),
  ).pipe(Layer.provide(Layer.mergeAll(host, SourceControlRateLimit.layer, FetchHttpClient.layer)));
  const git = Layer.effect(
    Git.GitVcsDriver,
    Effect.map(Git.GitVcsDriver, (driver) =>
      Git.GitVcsDriver.of({ ...driver, remoteBranchExists: () => Effect.succeed(true) }),
    ),
  );
  const layer = Layer.merge(
    WorkItems.layer.pipe(Layer.provide(verificationCheckpoints)),
    Layer.fresh(BranchIssues.layer),
  ).pipe(
    Layer.provideMerge(Layer.mergeAll(providers, git, ThreadIssues.layer)),
    Layer.provideMerge(makeMcpTestBaseLayer({ prefix: "release-prep-" })),
  );
  return { layer, requests, bindings, writes, state };
}

const setupPrep = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const at = "2026-03-24T00:00:00.000Z";
  yield* projects.apply({
    sequence: 1,
    eventId: EventId.make("project"),
    aggregateKind: "project",
    aggregateId: thread.projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId: thread.projectId,
      title: "Test",
      workspaceRoot: "/api",
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  yield* projections.apply(threadCreatedEvent("created", thread));
  return yield* makeMeituanReleasePrep;
});

it.effect(
  "uses one fresh binding for both repositories and never overwrites a conflicting issue",
  () => {
    const { layer, bindings, writes } = setup();
    return Effect.gen(function* () {
      const prep = yield* setupPrep;
      const find = prep.findIssue(thread.id, [api, web]);
      assert.isNull(yield* find);
      bindings.set(web.cwd, [issue]);
      yield* Effect.flip(prep.ensureBinding(web, other));
      assert.equal(yield* find, issue);
      yield* prep.ensureBinding(api, `${issueBase}?openDrawerIssueId=123`);
      yield* prep.ensureBinding(api, issue);
      yield* prep.ensureBinding(web, issue);
      bindings.set(web.cwd, [other]);
      yield* Effect.flip(find);
      yield* Effect.flip(prep.ensureBinding(web, issue));
      assert.deepEqual(writes, [api.cwd]);
      bindings.clear();
      const threadIssues = yield* ThreadIssues.ThreadIssueService;
      yield* threadIssues.link({
        threadId: thread.id,
        ref: {
          tracker: IssueTrackerKind.make("meituan"),
          host: "mep.sankuai.com",
          scope: "42",
          key: "123",
          projectId: thread.projectId,
        },
        url: issue,
        displayKey: "#123",
        title: "需求",
        source: "manual",
      });
      assert.equal(yield* find, issue);
      bindings.set(api.cwd, [other]);
      yield* Effect.flip(find);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("stops on missing branches, unreadable links or unconfirmed ONES writes", () => {
  const { layer, bindings, state, writes } = setup();
  return Effect.gen(function* () {
    const prep = yield* setupPrep;
    const find = prep.findIssue(thread.id, [api]);
    state.missing = true;
    yield* Effect.flip(find);
    state.missing = false;
    bindings.set(api.cwd, ["unknown"]);
    yield* Effect.flip(find);
    bindings.clear();
    state.dropBinding = true;
    assert.match((yield* Effect.flip(prep.ensureBinding(api, issue))).message, /回读/u);
    assert.deepEqual(writes, [api.cwd]);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "creates only the matching master PR, reuses it on replay and rejects a different head",
  () => {
    const { layer, requests, writes } = setup();
    requests.push(
      { ...pr, id: 8, fromRef: { ...pr.fromRef, repo: "fork/api" } },
      { ...pr, id: 9, toRef: { ...pr.toRef, branch: "test" } },
    );
    return Effect.gen(function* () {
      const prep = yield* setupPrep;
      const content = { title: "fix: 修复", body: "修复说明" };
      const ensure = prep.ensurePr(thread.id, api, content);
      assert.deepEqual(yield* ensure, { url: prUrl, number: 12 });
      assert.deepEqual(yield* ensure, { url: prUrl, number: 12 });
      yield* Effect.flip(prep.ensurePr(thread.id, { ...api, headSha: "c".repeat(40) }, content));
      assert.deepEqual(writes, ["create"]);
      const threads = yield* Threads.ThreadManagementService;
      const shell = yield* threads.getThreadShell(thread.id);
      assert.deepEqual(
        shell?.pullRequests?.map((link) => link.url),
        [prUrl],
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "preserves other PRs and their revisions, confirms once and recovers the shared issue from the work item",
  () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const prep = yield* setupPrep;
      const workItems = yield* WorkItems.WorkItemService;
      const old = "https://git.sankuai.com/projects/team/repos/api/pull-requests/12";
      yield* prep.recordDelivery(thread.id, issue, [{ repo: api, url: old }]);
      const threadIssues = yield* ThreadIssues.ThreadIssueService;
      yield* threadIssues.unlink({
        threadId: thread.id,
        key: {
          tracker: IssueTrackerKind.make("meituan"),
          host: "mep.sankuai.com",
          scope: "42",
          key: "123",
          url: issue,
        },
      });
      assert.equal(yield* prep.findIssue(thread.id, [web]), issue);
      const record = prep.recordDelivery(thread.id, issue, [
        { repo: { ...api, releases: ["com.example.worker"] }, url: prUrl },
        { repo: web, url: webUrl },
      ]);
      yield* record;
      const first = (yield* workItems.list({ issueUrl: issue })).item!;
      assert.deepEqual(first.delivery?.scope, {
        revision: 3,
        confirmedRevision: 3,
        requiredPullRequests: [old, webUrl],
        changedServices: [
          { appkey: api.releases[0]!, target: "prod", revision: old },
          { appkey: "com.example.worker", target: "prod", revision: old },
          { appkey: web.releases[0]!, target: "prod", revision: webUrl },
        ],
      });
      yield* record;
      yield* Effect.flip(prep.recordDelivery(thread.id, other, [{ repo: web, url: webUrl }]));
      assert.deepEqual(yield* workItems.get(first.id), first);
      yield* workItems.mutate({
        type: "delivery_scope",
        commandId: CommandId.make("edit-scope"),
        id: first.id,
        expectedVersion: first.version,
        requiredPullRequests: [old],
        changedServices: [{ appkey: "com.example.pending", target: "prod", revision: old }],
      });
      yield* record;
      const pending = (yield* workItems.get(first.id)).delivery!.scope;
      assert.deepEqual(pending.requiredPullRequests, [old, webUrl]);
      assert.isNull(pending.confirmedRevision);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("only associates an MCM draft covering the built services at the requested time", () => {
  const { layer } = setup();
  return Effect.gen(function* () {
    const prep = yield* setupPrep;
    yield* prep.recordDelivery(thread.id, issue, [
      { repo: api, url: prUrl },
      { repo: web, url: webUrl },
    ]);
    const artifacts = [api, web].map((repo, i) => ({
      release: repo.releases[0]!,
      pr: i ? webUrl : prUrl,
      repository: repo.repository,
      version: "master",
      commitSha: repo.headSha,
      jobId: "job-" + i,
      packageName: "pkg-" + i,
      url: null,
    }));
    const window = { start: "2099-01-03 14:00", end: "2099-01-03 15:00" };
    const services = artifacts.map((a) => ({ appkey: a.release, target: "prod", prs: [a.pr] }));
    const draft = { start: window.start + ":00", end: window.end + ":00", services };
    const mcm = yield* makeMcmDraft.pipe(
      Effect.provideService(McmReleaseService, {
        read: () => Effect.succeed([]),
        inspect: (planId) =>
          Effect.succeed({ planId, status: 9, cancelled: false, releases: [], draft }),
      }),
    );
    const scope = yield* mcm.scope(issue, artifacts);
    yield* Effect.flip(
      mcm.bind(scope, issue, artifacts, { ...window, start: "2099-01-03 14:01" }, "123"),
    );
    draft.services = services.slice(0, 1);
    yield* Effect.flip(mcm.bind(scope, issue, artifacts, window, "123"));
    assert.deepEqual((yield* mcm.scope(issue, artifacts)).plans, []);
    draft.services = services;
    yield* mcm.bind(scope, issue, artifacts, window, "123");
    yield* mcm.bind(scope, issue, artifacts, window, "123");
    assert.deepEqual((yield* mcm.scope(issue, artifacts)).plans, ["123"]);
  }).pipe(Effect.provide(layer));
});
