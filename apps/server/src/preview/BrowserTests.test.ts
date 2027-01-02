import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  AuthSettingsWriteScope,
  AuthPreviewOperateScope,
  EnvironmentId,
  PreviewTabId,
  ProjectId,
  ThreadId,
  type BrowserTestRule,
  type BrowserTestRun,
  type BrowserTestVersion,
} from "@t3tools/contracts";
import { browserTestReport, exportBrowserTest } from "@t3tools/shared/browserTest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Clock from "effect/Clock";
import * as SqlClient from "effect/sql/SqlClient";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import * as BrowserTests from "./BrowserTests.ts";
import { makeScan } from "./BrowserTestPullRequests.ts";

const operatorScopes = [AuthOrchestrationReadScope, AuthPreviewOperateScope] as const;
const managerScopes = [...operatorScopes, AuthSettingsWriteScope] as const;
const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const serverConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-browser-tests-" });
const serverEnvironment = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
  getEnvironmentId: Effect.succeed(EnvironmentId.make("browser-tests")),
});
const persistence = SqlitePersistence.layerMemory;
const settingsLayer = ServerSettings.layerTest({
  enableAgentBrowserAccess: false,
  workflowsEnabled: true,
});
const previewBrowser = Layer.succeed(PreviewBrowser.PreviewBrowser, {
  executable: Effect.succeed("/unavailable/chromium"),
  installed: Effect.succeedNone,
});
const dependencies = SessionStore.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(settingsLayer, persistence, previewBrowser)),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(serverEnvironment),
  Layer.provide(serverConfig),
  Layer.provide(platform),
);
const fixture = BrowserTests.layer.pipe(Layer.provideMerge(dependencies));
const issueSession = (
  sessions: SessionStore.SessionStore["Service"],
  subject: string,
  scopes: ReadonlyArray<(typeof operatorScopes)[number] | typeof AuthSettingsWriteScope>,
) =>
  sessions
    .issue({ subject, scopes })
    .pipe(Effect.map((issued) => ({ sessionId: issued.sessionId, scopes })));
it.live(
  "keeps projects and rules separate, deduplicates deliveries and preserves pinned history through edits and removal",
  () =>
    Effect.gen(function* () {
      const tests = yield* BrowserTests.BrowserTests;
      const settings = yield* ServerSettings.ServerSettingsService;
      const sql = yield* SqlClient.SqlClient;
      const sessions = yield* SessionStore.SessionStore;
      const operator = yield* issueSession(sessions, "operator", operatorScopes);
      const manager = yield* issueSession(sessions, "manager", managerScopes);
      const projectId = ProjectId.make("p");
      const origin = "http://localhost:3000";
      const draft = {
        name: "Theme",
        start: origin,
        parameters: [],
        timeout: 1,
        steps: [{ kind: "value" as const, target: "#theme", value: "dark" }],
      };
      const save = { kind: "save" as const, draft };
      assert.isTrue(yield* Effect.isFailure(tests.command({ projectId, action: save }, manager)));
      yield* settings.updateSettings({ browserTestsEnabled: true });
      const saved = yield* tests.command({ projectId, action: save }, manager);
      const { id, version } = saved.tests![0]!;
      const list = tests.command({ projectId, action: { kind: "list" } }, manager);
      const agent = tests.agent(projectId, id, version, "thread", "request");
      assert.isTrue(yield* Effect.isFailure(agent));
      const rule: BrowserTestRule = {
        id,
        version,
        source: "agent",
        origin,
        repository: "forge/owner/repo",
        opened: true,
        updated: true,
        workflow: "w",
        step: "verify",
        values: {},
        retry: false,
      };
      const configure = (source: BrowserTestRule["source"], enabled: boolean) =>
        tests.command(
          { projectId, action: { kind: "rule", rule: { ...rule, source }, enabled } },
          manager,
        );
      const denied = yield* Effect.flip(
        tests.command({ projectId, action: { kind: "rule", rule, enabled: true } }, operator),
      );
      assert.equal(denied._tag, "EnvironmentAuthorizationError");
      yield* configure("agent", true);
      assert.isTrue(yield* Effect.isFailure(agent));
      yield* settings.updateSettings({ enableAgentBrowserAccess: true });
      assert.isTrue(
        yield* Effect.isFailure(tests.agent(ProjectId.make("q"), id, version, "thread", "request")),
      );
      assert.deepEqual(yield* tests.pullRequests, []);
      const first = yield* agent;
      assert.equal(first.status, "environment");
      assert.equal((yield* agent).runId, first.runId);
      yield* configure("workflow", true);
      yield* configure("pr", true);
      const workflow = tests.workflow({
        workflow: "w",
        step: "verify",
        runId: "w-1",
        started: yield* Clock.currentTimeMillis,
        build: "H2",
      });
      yield* tests.command(
        {
          projectId,
          action: { ...save, base: { id, version }, draft: { ...draft, name: "Changed" } },
        },
        manager,
      );
      const result = yield* workflow;
      assert.equal(result[0]?.test.name, "Theme");
      assert.equal((yield* workflow)[0]?.runId, result[0]?.runId);
      yield* configure("pr", false);
      assert.deepEqual(yield* tests.pullRequests, []);
      assert.equal((yield* workflow)[0]?.source, "workflow");
      yield* settings.updateSettings({ browserTestsEnabled: false });
      assert.deepEqual(yield* workflow, []);
      assert.isTrue(yield* Effect.isFailure(agent));
      assert.equal((yield* list).runs?.length, 2);
      yield* settings.updateSettings({ browserTestsEnabled: true });
      const remove = { projectId, action: { kind: "remove", id, version: 2 } } as const;
      const failure = yield* Effect.flip(tests.command(remove, operator));
      assert.equal(failure._tag, "EnvironmentAuthorizationError");
      assert.equal((yield* list).tests?.length, 1);
      assert.equal((yield* list).rules?.length, 2);
      yield* tests.command(remove, manager);
      const after = yield* list;
      assert.equal(after.tests?.length, 0);
      assert.equal(after.rules?.length, 0);
      const unlinked = yield* tests.command({ projectId, action: save }, operator);
      yield* tests.command(
        { projectId, action: { kind: "remove", id: unlinked.tests![0]!.id, version: 1 } },
        operator,
      );
      assert.deepEqual((yield* list).tests, []);
      assert.equal((yield* sql`SELECT run_id FROM browser_test_runs`).length, 2);
      assert.isTrue(yield* Effect.isFailure(agent));
    }).pipe(Effect.provide(fixture)),
);

it.effect("never treats a PR opened while disabled as new after restarting with saved rules", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.updateSettings({ browserTestsEnabled: true });
    const sessions = yield* SessionStore.SessionStore;
    const manager = yield* issueSession(sessions, "manager", managerScopes);
    const projectId = ProjectId.make("p");
    const origin = "https://example.invalid";
    yield* Effect.gen(function* () {
      const tests = yield* BrowserTests.BrowserTests;
      const saved = yield* tests.command(
        {
          projectId,
          action: {
            kind: "save",
            draft: {
              name: "Theme",
              start: origin,
              timeout: 1,
              parameters: [],
              steps: [{ kind: "reload", target: "", value: "" }],
            },
          },
        },
        manager,
      );
      const { id, version } = saved.tests![0]!;
      yield* tests.command(
        {
          projectId,
          action: {
            kind: "rule",
            enabled: true,
            rule: {
              id,
              version,
              source: "pr",
              repository: "forge/owner/repo",
              origin,
              opened: true,
              updated: true,
              workflow: "",
              step: "",
              values: {},
              retry: false,
            },
          },
        },
        manager,
      );
      yield* settings.updateSettings({ browserTestsEnabled: false });
      yield* TestClock.adjust("1 minute");
      yield* settings.updateSettings({ browserTestsEnabled: true });
    }).pipe(Effect.provide(BrowserTests.layer));
    yield* TestClock.adjust("1 minute");
    const [rule] = yield* Effect.gen(function* () {
      return yield* (yield* BrowserTests.BrowserTests).pullRequests;
    }).pipe(Effect.provide(BrowserTests.layer));
    assert.isAtLeast(rule!.enabledAt, 60_000);
    assert.isAtMost(rule!.enabledAt, yield* Clock.currentTimeMillis);
  }).pipe(Effect.provide(dependencies)),
);

it.live(
  "restricts read-only sessions and revoked references while automatic rules keep their authorization",
  () =>
    Effect.gen(function* () {
      const tests = yield* BrowserTests.BrowserTests;
      const settings = yield* ServerSettings.ServerSettingsService;
      const sql = yield* SqlClient.SqlClient;
      const sessions = yield* SessionStore.SessionStore;
      yield* settings.updateSettings({ browserTestsEnabled: true });
      const projectId = ProjectId.make("p");
      const origin = "http://localhost:3000";
      const revoker = yield* issueSession(sessions, "revoker", managerScopes);
      const reader = yield* issueSession(sessions, "reader", [AuthOrchestrationReadScope]);
      const draft = {
        name: "Theme",
        start: origin,
        parameters: [],
        timeout: 1,
        steps: [{ kind: "value" as const, target: "#theme", value: "dark" }],
      };
      const saved = yield* tests.command({ projectId, action: { kind: "save", draft } }, revoker);
      const { id, version } = saved.tests![0]!;
      const visible = yield* tests.command({ projectId, action: { kind: "list" } }, reader);
      assert.equal(visible.tests?.length, 1);
      assert.equal(visible.runs?.length, 0);
      const deniedActions = [
        { kind: "save" as const, draft: { ...draft, name: "Changed" } },
        { kind: "remove" as const, id, version },
        {
          kind: "rule" as const,
          enabled: true,
          rule: {
            id,
            version,
            source: "workflow" as const,
            origin,
            repository: "",
            opened: false,
            updated: false,
            workflow: "w",
            step: "verify",
            values: {},
            retry: false,
          },
        },
        { kind: "run" as const, id, version, origin, values: {}, requestId: "r-1" },
        { kind: "cancel" as const, runId: "missing" },
        {
          kind: "record" as const,
          threadId: ThreadId.make("thread"),
          tabId: PreviewTabId.make("tab"),
          recordingId: "rec-1",
          operation: "start" as const,
        },
      ];
      for (const action of deniedActions) {
        const denied = yield* Effect.flip(tests.command({ projectId, action }, reader));
        assert.equal(denied._tag, "EnvironmentAuthorizationError");
      }
      assert.equal((yield* sql`SELECT definition FROM browser_tests`).length, 1);
      assert.equal((yield* sql`SELECT rule FROM browser_test_rules`).length, 0);
      assert.equal((yield* sql`SELECT run_id FROM browser_test_runs`).length, 0);

      const baseRule: BrowserTestRule = {
        id,
        version,
        source: "workflow",
        origin,
        repository: "",
        opened: false,
        updated: false,
        workflow: "w",
        step: "verify",
        values: {},
        retry: false,
      };
      yield* tests.command(
        { projectId, action: { kind: "rule", rule: baseRule, enabled: true } },
        revoker,
      );
      yield* settings.updateSettings({ enableAgentBrowserAccess: true });
      yield* tests.command(
        {
          projectId,
          action: { kind: "rule", rule: { ...baseRule, source: "agent" }, enabled: true },
        },
        revoker,
      );
      const workflow = {
        workflow: "w",
        step: "verify",
        runId: "w-1",
        started: yield* Clock.currentTimeMillis,
        build: "H2",
      };
      const first = yield* tests.workflow(workflow);
      assert.equal(first.length, 1);
      const previous = first[0]!.runId;
      yield* sessions.revoke(AuthSessionId.make(revoker.sessionId));
      const listDenied = yield* Effect.flip(
        tests.command({ projectId, action: { kind: "list", runId: previous } }, revoker),
      );
      assert.equal(listDenied._tag, "EnvironmentAuthorizationError");
      assert.include(listDenied.message, "revoked");
      const retryDenied = yield* Effect.flip(
        tests.command(
          {
            projectId,
            action: {
              kind: "run",
              id,
              version,
              origin,
              values: {},
              requestId: "retry-1",
              previous,
            },
          },
          revoker,
        ),
      );
      assert.equal(retryDenied._tag, "EnvironmentAuthorizationError");
      assert.equal((yield* sql`SELECT run_id FROM browser_test_runs`).length, 1);

      const workflowAfterRevoke = yield* tests.workflow({
        ...workflow,
        runId: "w-2",
        started: yield* Clock.currentTimeMillis,
      });
      assert.equal(workflowAfterRevoke.length, 1);
      assert.equal(workflowAfterRevoke[0]?.source, "workflow");
      assert.equal(workflowAfterRevoke[0]?.status, "environment");
      const agentAfterRevoke = yield* tests.agent(projectId, id, version, "thread-1", "req-1");
      assert.equal(agentAfterRevoke.source, "agent");
      assert.equal(agentAfterRevoke.status, "environment");
    }).pipe(Effect.provide(fixture)),
);

it.effect(
  "redacts sensitive and legacy test definitions, parameters and evidence before returning or exporting",
  () =>
    Effect.gen(function* () {
      const tests = yield* BrowserTests.BrowserTests;
      const settings = yield* ServerSettings.ServerSettingsService;
      const sql = yield* SqlClient.SqlClient;
      const sessions = yield* SessionStore.SessionStore;
      yield* settings.updateSettings({ browserTestsEnabled: true });
      const projectId = ProjectId.make("p");
      const origin = "http://localhost:3000";
      const session = yield* issueSession(sessions, "legacy", managerScopes);
      const fake = "fake-secret-value-123";
      const oldTest: BrowserTestVersion = {
        id: "old",
        name: "Legacy sensitive",
        version: 1,
        start: `${origin}/reset?token=${fake}`,
        parameters: [{ name: "pw", kind: "secret", value: fake }],
        timeout: 1,
        steps: [
          { kind: "fill", target: "#note", value: fake },
          { kind: "fill", target: "#password", value: "plain-password" },
          { kind: "value", target: "#theme", value: fake },
        ],
      };
      const oldRun: BrowserTestRun = {
        runId: "old-run",
        source: "manual",
        origin,
        actor: "human",
        started: 1,
        build: "H1",
        requested: "",
        attempt: 1,
        status: "assertion",
        reason: "Mismatch.",
        completed: 2,
        page: `${origin}/reset?token=${fake}`,
        actual: fake,
        parameters: { pw: fake, theme: "dark" },
        test: oldTest,
      };
      yield* sql`INSERT INTO browser_tests(project_id,id,version,definition) VALUES(${projectId},'old',1,${JSON.stringify(oldTest)})`;
      yield* sql`INSERT INTO browser_test_runs(run_id,project_id,id,event,started,report) VALUES('old-run',${projectId},'old','old-event',1,${JSON.stringify(oldRun)})`;
      const listed = yield* tests.command({ projectId, action: { kind: "list" } }, session);
      const serialized = JSON.stringify(listed);
      assert.notInclude(serialized, fake);
      assert.notInclude(serialized, "plain-password");
      const listedRun = listed.runs![0]!;
      assert.equal(listedRun.actual, "[redacted]");
      assert.equal(listedRun.parameters.pw, "[redacted]");
      assert.equal(listedRun.parameters.theme, "dark");
      assert.equal(listedRun.page, origin);
      assert.equal(listedRun.reason, "Mismatch.");
      assert.equal(listedRun.status, "assertion");
      assert.equal(listedRun.completed, 2);
      assert.equal(listedRun.test.steps.length, 3);
      assert.notInclude(listedRun.test.steps[1]?.value ?? "", "plain-password");
      assert.include(listedRun.test.steps[1]?.value ?? "", "{{SECRET}}");
      const listedTest = listed.tests![0]!;
      assert.equal(listedTest.parameters.find((p) => p.name === "pw")?.value, "");
      const exported = exportBrowserTest(listedTest);
      assert.notInclude(exported, fake);
      assert.notInclude(exported, "plain-password");
      assert.include(exported, "{{SECRET}}");
      const report = browserTestReport(listedRun, "test");
      assert.notInclude(report, fake);
      assert.notInclude(report, "plain-password");
      assert.include(report, "Mismatch.");

      const secretDraft = {
        name: "Token address",
        start: `${origin}/reset/{{token}}`,
        parameters: [{ name: "token", kind: "secret" as const, value: "" }],
        timeout: 1,
        steps: [
          { kind: "fill" as const, target: "#note", value: "{{token}}" },
          { kind: "value" as const, target: "#theme", value: "{{token}}" },
        ],
      };
      const saved = yield* tests.command(
        { projectId, action: { kind: "save", draft: secretDraft } },
        session,
      );
      assert.equal(saved.tests![0]?.start, `${origin}/reset/{{token}}`);
      assert.deepEqual(
        saved.tests![0]?.steps.map((step) => step.value),
        ["{{token}}", "{{token}}"],
      );
      assert.notInclude(exportBrowserTest(saved.tests![0]!), fake);
    }).pipe(Effect.provide(fixture)),
);

it.effect(
  "keeps the previous PR head through incomplete listings and retries failed detail reads",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("p");
      const rule: BrowserTestRule = {
        id: "browser",
        version: 1,
        source: "pr",
        origin: "http://localhost:3000",
        repository: "example.com/org/repo",
        opened: false,
        updated: true,
        workflow: "",
        step: "",
        values: {},
        retry: false,
      };
      const seen: string[] = [];
      let mode = "initial";
      const scan = makeScan(
        {
          pullRequests: Effect.succeed([{ projectId, rule, enabledAt: 1 }]),
          trigger: (_, pr) =>
            Effect.sync(() => {
              seen.push(pr.sha);
            }),
        },
        {
          list: ({ cursors }) => {
            if (mode === "offline") return Effect.fail("offline");
            if (mode === "partial")
              return Effect.succeed({ entries: [], errors: [], truncated: true, nextCursors: {} });
            const page = Number(cursors?.repo ?? 1);
            if (page < (mode === "initial" ? 6 : 2))
              return Effect.succeed({
                entries: [],
                errors: [],
                truncated: true,
                nextCursors: { repo: String(page + 1) },
              });
            const createdAt = "2026-01-01T00:00:00Z";
            return Effect.succeed({
              entries: [
                {
                  createdAt,
                  updatedAt: mode === "initial" ? createdAt : "2026-01-01T00:01:00Z",
                  host: "example.com",
                  repository: "org/repo",
                  number: 42,
                  url: "https://example.com/org/repo/pull/42",
                },
              ],
              errors: [],
              truncated: false,
              nextCursors: {},
            });
          },
          detail: () =>
            mode === "unavailable"
              ? Effect.fail("unavailable")
              : Effect.succeed({ headSha: mode === "initial" ? "H1" : "H2" }),
        },
      );
      for (mode of [
        "initial",
        "initial",
        "offline",
        "partial",
        "unavailable",
        "recovered",
        "recovered",
      ])
        yield* scan();
      assert.deepEqual(seen, ["H2"]);
    }),
);
