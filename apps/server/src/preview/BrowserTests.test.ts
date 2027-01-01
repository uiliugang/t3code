import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  AuthSettingsWriteScope,
  AuthPreviewOperateScope,
  ProjectId,
  type BrowserTestRule,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Clock from "effect/Clock";
import * as SqlClient from "effect/sql/SqlClient";
import migration from "../persistence/Migrations/238_BrowserTests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import * as BrowserTests from "./BrowserTests.ts";

const operator = { sessionId: "human", scopes: [AuthPreviewOperateScope] } as const;
const manager = { ...operator, scopes: [...operator.scopes, AuthSettingsWriteScope] } as const;
const dependencies = Layer.mergeAll(
  Layer.succeed(PreviewBrowser.PreviewBrowser, {
    executable: Effect.succeed("/unavailable/chromium"),
    installed: Effect.succeedNone,
  }),
  ServerSettings.layerTest({ enableAgentBrowserAccess: false, workflowsEnabled: true }),
  Layer.effectDiscard(migration).pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  ),
);
const fixture = BrowserTests.layer.pipe(Layer.provideMerge(dependencies));
it.live(
  "keeps projects and rules separate, deduplicates deliveries and preserves pinned history through edits and removal",
  () =>
    Effect.gen(function* () {
      const tests = yield* BrowserTests.BrowserTests;
      const settings = yield* ServerSettings.ServerSettingsService;
      const sql = yield* SqlClient.SqlClient;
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
