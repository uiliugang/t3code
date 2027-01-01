import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  AuthSessionId,
  WS_METHODS,
  authScopeRequiredResponse,
  clientRpcRequiredScopes,
  type AuthEnvironmentScope,
  EnvironmentAuthorizationError,
  BrowserTestError,
  BrowserTestRun,
  BrowserTestRule,
  BrowserTestVersion,
  ProjectId,
  type BrowserTestCommand,
  type BrowserTestResult,
} from "@t3tools/contracts";
import {
  browserTestOrigin,
  browserTestProblems,
  browserTestValues,
  sensitiveField,
  sensitiveValue,
} from "@t3tools/shared/browserTest";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as Fiber from "effect/Fiber";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as SessionStore from "../auth/SessionStore.ts";
import { rpcAuthorizationError } from "../auth/RpcAuthorization.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import { loadPlaywright } from "./ServerBrowserContexts.ts";
import { sandboxDisabled } from "./PreviewBrowserHost.ts";
import { replayPage } from "./BrowserTestReplay.ts";
import type { beginTestRecording } from "./BrowserTestRecorder.ts";
import {
  redactBrowserTestRule,
  redactBrowserTestRun,
  sanitizeBrowserTestDefinition,
} from "./browserTestRedaction.ts";

type Recorder = Awaited<ReturnType<typeof beginTestRecording>>;
type RecordAction = Extract<BrowserTestCommand["action"], { kind: "record" }>;
type Rule = { projectId: ProjectId; rule: BrowserTestRule; enabledAt: number };
type Operation<A> = Effect.Effect<A, BrowserTestError>;
type PR = { repository: string; number: number; sha: string; url: string };
type Workflow = { workflow: string; runId: string; step: string; build: string; started: number };
export class BrowserTests extends Context.Service<
  BrowserTests,
  {
    readonly command: (
      input: BrowserTestCommand,
      session: { readonly sessionId: string; readonly scopes: readonly AuthEnvironmentScope[] },
      open?: (action: RecordAction) => Operation<Recorder>,
    ) => Effect.Effect<BrowserTestResult, BrowserTestError | EnvironmentAuthorizationError>;
    readonly agent: (
      project: ProjectId,
      id: string,
      version: number,
      thread: string,
      request: string,
    ) => Operation<BrowserTestRun>;
    readonly workflow: (input: Workflow) => Operation<ReadonlyArray<BrowserTestRun>>;
    readonly pullRequests: Operation<ReadonlyArray<Rule>>;
    readonly trigger: (rule: Rule, pr: PR) => Operation<void>;
  }
>()("t3/preview/BrowserTests") {}

const readTest = Schema.decodeSync(Schema.fromJsonString(BrowserTestVersion));
const readRule = Schema.decodeSync(Schema.fromJsonString(BrowserTestRule));
const readRun = Schema.decodeSync(Schema.fromJsonString(BrowserTestRun));
const isError = Schema.is(BrowserTestError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const sessionAuthorizationError = (scope: AuthEnvironmentScope) =>
  new EnvironmentAuthorizationError({
    message: "Authentication session is revoked or expired. Sign in again to access browser tests.",
    ...authScopeRequiredResponse(scope),
  });
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const safeError = (error: unknown) =>
  isError(error)
    ? error
    : new BrowserTestError({
        message: "Browser tests unavailable. Check storage and environment settings.",
      });
const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const browser = yield* PreviewBrowser.PreviewBrowser;
  // The server always provides SessionStore; focused tests may construct this service alone.
  const sessions = yield* Effect.serviceOption(SessionStore.SessionStore);
  const sessionActive = (sessionId: string) =>
    Option.isNone(sessions)
      ? Effect.succeed(true)
      : sessions.value
          .isSessionActive(AuthSessionId.make(sessionId))
          .pipe(Effect.orElseSucceed(() => false));
  const scope = yield* Effect.scope;
  const slots = yield* Semaphore.make(2);
  const control = yield* Semaphore.make(1);
  const gate = control.withPermits(1);
  const recordings = new Map<string, { key: string; recorder: Recorder; last: number }>();
  const active = new Map<
    string,
    { project: ProjectId; id: string; source: string; cancelled: boolean }
  >();
  const config = settings.getSettings.pipe(Effect.mapError(safeError));
  let enabled = (yield* Effect.orDie(config)).browserTestsEnabled;
  let generation = 0;
  // The PR scanner loses its seen heads on restart. Older PRs can only establish a baseline.
  const scannerStarted = yield* Clock.currentTimeMillis;
  let since = 0;
  const cleanup = Effect.fn("BrowserTests.cleanup")(function* (all: boolean) {
    const now = yield* Clock.currentTimeMillis;
    for (const [key, entry] of recordings) {
      if (!all && now - entry.last < 30000) continue;
      recordings.delete(key);
      yield* Effect.promise(() => entry.recorder.stop());
    }
  });
  yield* Effect.addFinalizer(() => cleanup(true));
  yield* (yield* settings.subscribeChanges).pipe(
    Stream.runForEach((value) =>
      Effect.gen(function* () {
        if (value.browserTestsEnabled === enabled) return;
        enabled = value.browserTestsEnabled;
        since = yield* Clock.currentTimeMillis;
        generation++;
        if (!enabled) {
          for (const token of active.values()) token.cancelled = true;
          yield* gate(cleanup(true));
        }
      }),
    ),
    Effect.forkScoped,
  );
  yield* sql`UPDATE browser_test_runs SET report=json_set(report,'$.status','unknown','$.reason','Server restarted. Verify side effects before retrying.') WHERE json_extract(report,'$.status') IN ('queued','running')`.pipe(
    Effect.orDie,
  );
  const latest = Effect.fn("BrowserTests.version")(function* (
    project: ProjectId,
    id: string,
    version?: number,
  ) {
    const [row] = yield* sql<{
      definition: string;
    }>`SELECT definition FROM browser_tests WHERE project_id=${project} AND id=${id} AND removed=0 ${version === undefined ? sql`` : sql`AND version=${version}`} ORDER BY version DESC LIMIT 1`;
    if (!row)
      return yield* new BrowserTestError({ message: "Saved project test or version not found." });
    return sanitizeBrowserTestDefinition(readTest(row.definition));
  });
  const rules = Effect.fn("BrowserTests.rules")(function* (source: string) {
    if (!(yield* config).browserTestsEnabled) return [];
    const rows = yield* sql<{
      project_id: string;
      rule: string;
      enabled_at: number;
    }>`SELECT * FROM browser_test_rules WHERE source=${source}`;
    return rows.map((row) => ({
      projectId: ProjectId.make(row.project_id),
      rule: redactBrowserTestRule(readRule(row.rule)),
      enabledAt: Math.max(since, Number(row.enabled_at), source === "pr" ? scannerStarted : 0),
    }));
  }, Effect.mapError(safeError));
  const persist = Effect.fn("BrowserTests.persist")(function* (run: BrowserTestRun) {
    yield* sql`UPDATE browser_test_runs SET report=${encode(redactBrowserTestRun(run))} WHERE run_id=${run.runId}`;
  });
  const execute = Effect.fn("BrowserTests.execute")(function* (
    initial: BrowserTestRun,
    values: Readonly<Record<string, string>>,
    token: { cancelled: boolean; project: ProjectId },
  ) {
    let run = initial;
    const finish = Effect.fn("BrowserTests.finish")(function* (
      status: BrowserTestRun["status"],
      reason: string,
    ) {
      run = redactBrowserTestRun({
        ...run,
        status,
        reason,
        ended: yield* Clock.currentTimeMillis,
      });
      yield* persist(run);
      return run;
    });
    const allowed = Effect.fn("BrowserTests.allowed")(function* () {
      const current = yield* config;
      return (
        !token.cancelled &&
        current.browserTestsEnabled &&
        (run.source !== "manual" || (yield* sessionActive(run.actor))) &&
        (run.source !== "workflow" || current.workflowsEnabled) &&
        (run.source !== "agent" ||
          resolveProjectSettings(current, token.project).settings.enableAgentBrowserAccess)
      );
    });
    if (!(yield* allowed())) return yield* finish("cancelled", "Cancelled before startup.");
    const instance = yield* Effect.acquireRelease(
      browser.executable.pipe(
        Effect.flatMap((executablePath) =>
          Effect.tryPromise({
            catch: safeError,
            try: () =>
              loadPlaywright().chromium.launch({
                executablePath,
                headless: true,
                chromiumSandbox: !sandboxDisabled(process.env),
              }),
          }),
        ),
      ),
      (item) => Effect.promise(() => item.close().catch(() => undefined)),
    ).pipe(Effect.orElseSucceed(() => null));
    if (!instance)
      return yield* finish("environment", "Browser unavailable. Complete browser setup and retry.");
    const step = yield* Effect.tryPromise({
      try: () => replayPage(instance, run, values),
      catch: safeError,
    }).pipe(Effect.orElseSucceed(() => null));
    if (!step) return yield* finish("environment", "Could not create an isolated page.");
    run = { ...run, status: "running" };
    yield* persist(run);
    for (const action of [undefined, ...run.test.steps]) {
      if (!(yield* allowed()))
        return yield* finish("cancelled", "Cancelled. Previous actions were not undone.");
      const next = yield* Effect.tryPromise({ try: () => step(action), catch: safeError }).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (!next)
        return yield* finish("unknown", "Result lost. Check for side effects before retrying.");
      run = redactBrowserTestRun({ ...run, ...next });
      if (next.status !== "running") return yield* finish(next.status, next.reason);
      if (action) run = { ...run, completed: run.completed + 1 };
      yield* persist(run);
    }
    return yield* finish(
      run.test.steps.some((s) => ["visible", "text", "value"].includes(s.kind))
        ? "passed"
        : "unchecked",
      "",
    );
  }, Effect.scoped);
  const start = Effect.fn("BrowserTests.start")(function* (
    project: ProjectId,
    id: string,
    version: number,
    origin: string,
    input: Readonly<Record<string, string>>,
    meta: Pick<
      BrowserTestRun,
      | "actor"
      | "source"
      | "requested"
      | "workflow"
      | "step"
      | "workflowRun"
      | "repository"
      | "prUrl"
      | "number"
    >,
    key: ReadonlyArray<string | number>,
    options: { previous?: BrowserTestRun; rule?: Rule; wait?: boolean } = {},
  ) {
    const current = yield* config;
    if (!current.browserTestsEnabled)
      return yield* new BrowserTestError({ message: "Enable Browser regression tests in Labs." });
    if (meta.source === "manual" && !(yield* sessionActive(meta.actor)))
      return yield* new BrowserTestError({
        message: "Authentication session is revoked or expired.",
      });
    if (
      meta.source === "agent" &&
      !resolveProjectSettings(current, project).settings.enableAgentBrowserAccess
    )
      return yield* new BrowserTestError({ message: "Agent browser access disabled." });
    const test = yield* latest(project, id, version);
    if (!origin || browserTestOrigin(origin) !== origin)
      return yield* new BrowserTestError({
        message: "Enter the target origin, including protocol and port.",
      });
    if (
      options.rule &&
      !(yield* rules(meta.source)).some(
        (item) =>
          item.projectId === project &&
          item.rule.id === id &&
          item.enabledAt === options.rule?.enabledAt &&
          encode(item.rule) === encode(options.rule.rule),
      )
    )
      return yield* new BrowserTestError({ message: "Rule changed or disabled." });
    const values = browserTestValues(test, input);
    const parameters: Record<string, string> = {};
    for (const p of test.parameters) {
      const value = values[p.name] ?? "";
      if (p.kind !== "default" && !value)
        return yield* new BrowserTestError({ message: `Missing parameter ${p.name}.` });
      if (
        meta.source !== "manual" &&
        (p.kind === "secret" || sensitiveValue.test(value) || value === "[redacted]")
      )
        return yield* new BrowserTestError({
          message: "Sensitive parameters require manual entry.",
        });
      parameters[p.name] =
        p.kind === "secret" ||
        sensitiveValue.test(value) ||
        sensitiveField.test(p.name) ||
        sensitiveField.test(value)
          ? "[redacted]"
          : value;
    }
    const token = { id, project, source: meta.source, cancelled: false };
    const attempt = Effect.fn("BrowserTests.attempt")(function* (previous?: BrowserTestRun) {
      const run = redactBrowserTestRun({
        ...meta,
        runId: SecureRandom.uuidV4Unsafe(),
        origin,
        test,
        parameters,
        build: "",
        started: yield* Clock.currentTimeMillis,
        status: "queued",
        completed: 0,
        page: "",
        reason: "",
        attempt: (previous?.attempt ?? 0) + 1,
        ...(previous ? { previous: previous.runId } : {}),
      });
      const event = encode([project, id, meta.source, ...key, run.attempt]);
      const rows =
        yield* sql`INSERT INTO browser_test_runs VALUES(${run.runId},${project},${id},${event},${run.started},${encode(run)}) ON CONFLICT(event) DO NOTHING RETURNING run_id`;
      if (rows.length === 0) {
        const [row] = yield* sql<{
          report: string;
        }>`SELECT report FROM browser_test_runs WHERE event=${event}`;
        if (!row) return yield* new BrowserTestError({ message: "Run unavailable." });
        return { existing: true, run: redactBrowserTestRun(readRun(row.report)) };
      }
      active.set(run.runId, token);
      return { existing: false, run };
    });
    const first = yield* attempt(options.previous);
    if (first.existing) {
      const [retry] = yield* sql<{
        report: string;
      }>`SELECT report FROM browser_test_runs WHERE event=${encode([project, id, meta.source, ...key, first.run.attempt + 1])}`;
      return retry ? redactBrowserTestRun(readRun(retry.report)) : first.run;
    }
    const task = Effect.gen(function* () {
      const perform = (run: BrowserTestRun) =>
        slots
          .withPermits(1)(execute(run, values, token))
          .pipe(Effect.ensuring(Effect.sync(() => active.delete(run.runId))));
      const done = yield* perform(first.run);
      if (
        !options.rule?.rule.retry ||
        done.status !== "environment" ||
        done.page ||
        token.cancelled
      )
        return done;
      if (
        !(yield* rules(meta.source)).some(
          (item) =>
            item.projectId === project &&
            item.rule.id === id &&
            item.enabledAt === options.rule?.enabledAt,
        )
      )
        return done;
      const second = yield* attempt(done);
      return second.existing ? second.run : yield* perform(second.run);
    });
    const fiber = yield* Effect.forkIn(task, scope);
    return options.wait ? yield* Fiber.join(fiber) : first.run;
  }, Effect.mapError(safeError));
  const command: BrowserTests["Service"]["command"] = Effect.fn("BrowserTests.command")(
    function* (input, { sessionId: actor, scopes }, open) {
      const { projectId: project, action } = input;
      const requiredScopes = clientRpcRequiredScopes(WS_METHODS.previewTests, input);
      const missingScope = requiredScopes.find((scope) => !scopes.includes(scope));
      if (missingScope !== undefined) return yield* rpcAuthorizationError(missingScope);
      if (!(yield* sessionActive(actor)))
        return yield* sessionAuthorizationError(requiredScopes[0] ?? AuthOrchestrationReadScope);
      const canManageRules = scopes.includes(AuthSettingsWriteScope);
      if (action.kind === "rule" && !canManageRules)
        return yield* rpcAuthorizationError(AuthSettingsWriteScope);
      if (action.kind === "list") {
        const tests = yield* sql<{
          definition: string;
        }>`SELECT definition FROM browser_tests AS t WHERE project_id=${project} AND removed=0 AND version=(SELECT MAX(version) FROM browser_tests WHERE project_id=t.project_id AND id=t.id) ORDER BY rowid DESC`;
        const entries = yield* sql<{
          rule: string;
          definition: string | null;
        }>`SELECT r.rule, t.definition FROM browser_test_rules r
           LEFT JOIN browser_tests t ON t.project_id=r.project_id AND t.id=r.id
             AND t.version=json_extract(r.rule,'$.version')
           WHERE r.project_id=${project}`;
        const runs = yield* sql<{
          report: string;
        }>`SELECT report FROM browser_test_runs WHERE project_id=${project} ${action.id ? sql`AND id=${action.id}` : sql``} ${action.runId ? sql`AND run_id=${action.runId}` : sql``} ${action.pullRequest ? sql`AND json_extract(report,'$.repository')=${action.pullRequest.repository} AND json_extract(report,'$.number')=${action.pullRequest.number} AND json_extract(report,'$.requested')=${action.pullRequest.sha}` : sql``} ${action.before ? sql`AND started<${action.before}` : sql``} ORDER BY started DESC LIMIT 30`;
        return {
          tests: tests.map((row) => sanitizeBrowserTestDefinition(readTest(row.definition))),
          rules: entries.map((row) => {
            const rule = readRule(row.rule);
            return row.definition === null
              ? { ...rule, values: {} }
              : redactBrowserTestRule(
                  rule,
                  sanitizeBrowserTestDefinition(readTest(row.definition)),
                );
          }),
          runs: runs.map((row) => redactBrowserTestRun(readRun(row.report))),
        };
      }
      if (action.kind === "cancel") {
        const token = active.get(action.runId);
        if (token?.project === project) token.cancelled = true;
        return {};
      }
      if (!(yield* config).browserTestsEnabled)
        return yield* new BrowserTestError({ message: "Browser tests disabled." });
      if (action.kind === "record") {
        const key = encode([actor, project, action.threadId, action.tabId, action.recordingId]);
        const tab = encode([action.threadId, action.tabId]);
        const now = yield* Clock.currentTimeMillis;
        if (action.operation === "start") {
          if (!open || recordings.has(tab))
            return yield* new BrowserTestError({
              message: "Recording already active or unsupported.",
            });
          const epoch = generation;
          const recorder = yield* open(action);
          recordings.set(tab, { key, recorder, last: now });
          yield* Effect.forkIn(
            Effect.whileLoop({
              while: () => recordings.get(tab)?.key === key,
              body: () => Effect.sleep("15 seconds").pipe(Effect.andThen(gate(cleanup(false)))),
              step: () => undefined,
            }),
            scope,
          );
          if (epoch !== generation) yield* cleanup(true);
        }
        const entry = recordings.get(tab);
        if (!entry || entry.key !== key)
          return yield* new BrowserTestError({
            message: "Recording interrupted. Review the last captured steps.",
          });
        entry.last = now;
        if (action.operation === "stop") {
          recordings.delete(tab);
          yield* Effect.promise(() => entry.recorder.stop());
        }
        return yield* Effect.tryPromise({
          try: () => entry.recorder.read(action.operation),
          catch: safeError,
        });
      }
      if (action.kind === "save") {
        const problems = browserTestProblems(action.draft);
        if (problems.length) return yield* new BrowserTestError({ message: problems.join("\n") });
        const id = action.base?.id ?? SecureRandom.uuidV4Unsafe();
        if (action.base && (yield* latest(project, id)).version !== action.base.version)
          return yield* new BrowserTestError({
            message: "A newer version exists. Reopen this test.",
          });
        const version = (action.base?.version ?? 0) + 1;
        const test = { ...sanitizeBrowserTestDefinition(action.draft), id, version };
        yield* sql`INSERT INTO browser_tests(project_id,id,version,definition) VALUES(${project},${id},${version},${encode(test)})`;
        return { tests: [test] };
      }
      if (action.kind === "remove") {
        if ((yield* latest(project, action.id)).version !== action.version)
          return yield* new BrowserTestError({ message: "Reopen the latest version first." });
        yield* sql.withTransaction(
          Effect.gen(function* () {
            if (canManageRules) {
              yield* sql`DELETE FROM browser_test_rules WHERE project_id=${project} AND id=${action.id}`;
            } else {
              const [rule] =
                yield* sql`SELECT 1 FROM browser_test_rules WHERE project_id=${project} AND id=${action.id} LIMIT 1`;
              if (rule) return yield* rpcAuthorizationError(AuthSettingsWriteScope);
            }
            yield* sql`UPDATE browser_tests SET removed=1 WHERE project_id=${project} AND id=${action.id}`;
          }),
        );
        for (const token of active.values())
          if (token.project === project && token.id === action.id) token.cancelled = true;
        return {};
      }
      if (action.kind === "rule") {
        const rule = action.rule;
        if (action.enabled) {
          const test = yield* latest(project, rule.id, rule.version);
          if (
            browserTestOrigin(rule.origin) !== rule.origin ||
            (rule.source === "pr" && (!rule.repository || !(rule.updated || rule.opened))) ||
            (rule.source === "workflow" && (!rule.workflow || !rule.step))
          )
            return yield* new BrowserTestError({ message: "Check the origin and trigger fields." });
          if (
            test.parameters.some(
              (p) => p.kind === "secret" || (p.kind === "required" && !rule.values[p.name]),
            ) ||
            Object.entries(rule.values).some(
              ([name, value]) =>
                !test.parameters.some((p) => p.name === name) || sensitiveValue.test(value),
            )
          )
            return yield* new BrowserTestError({
              message: "Supply required non-sensitive parameters. Secrets require manual replay.",
            });
          yield* sql`INSERT OR REPLACE INTO browser_test_rules VALUES(${project},${rule.id},${rule.source},${encode(rule)},${yield* Clock.currentTimeMillis})`;
        } else
          yield* sql`DELETE FROM browser_test_rules WHERE project_id=${project} AND id=${rule.id} AND source=${rule.source}`;
        for (const token of active.values())
          if (token.project === project && token.id === rule.id && token.source === rule.source)
            token.cancelled = true;
        return {};
      }
      let previous: BrowserTestRun | undefined;
      if (action.previous) {
        const [row] = yield* sql<{
          report: string;
        }>`SELECT report FROM browser_test_runs WHERE project_id=${project} AND id=${action.id} AND run_id=${action.previous}`;
        previous = row && redactBrowserTestRun(readRun(row.report));
        if (
          !previous ||
          previous.test.version !== action.version ||
          previous.origin !== action.origin
        )
          return yield* new BrowserTestError({
            message: "Retry requires the original version and origin.",
          });
      }
      const run = yield* start(
        project,
        action.id,
        action.version,
        action.origin,
        action.values,
        { source: "manual", actor, requested: previous?.requested || previous?.build || "" },
        [action.requestId],
        previous ? { previous } : {},
      );
      return { runs: [run] };
    },
    gate,
    Effect.mapError((cause) => (isAuthorizationError(cause) ? cause : safeError(cause))),
  );
  return BrowserTests.of({
    command,
    agent: Effect.fn("BrowserTests.agent")(function* (project, id, version, thread, request) {
      const item = (yield* rules("agent")).find(
        (entry) =>
          entry.projectId === project && entry.rule.id === id && entry.rule.version === version,
      );
      if (!item)
        return yield* new BrowserTestError({
          message: "Grant Agent access to this project test version first.",
        });
      return yield* start(
        project,
        id,
        version,
        item.rule.origin,
        item.rule.values,
        { source: "agent", actor: thread, requested: "" },
        [thread, request],
        { rule: item, wait: true },
      );
    }),
    workflow: Effect.fn("BrowserTests.workflow")(function* (input) {
      const results: BrowserTestRun[] = [];
      if (!(yield* config).workflowsEnabled) return results;
      for (const item of yield* rules("workflow")) {
        const { projectId, rule } = item;
        if (
          rule.workflow !== input.workflow ||
          rule.step !== input.step ||
          input.started < item.enabledAt
        )
          continue;
        if (!/^[\w.-]{1,128}$/.test(input.build))
          return yield* new BrowserTestError({ message: "Supply the workflow build or commit." });
        results.push(
          yield* start(
            projectId,
            rule.id,
            rule.version,
            rule.origin,
            rule.values,
            {
              source: "workflow",
              actor: input.workflow,
              requested: input.build,
              workflowRun: input.runId,
              workflow: input.workflow,
              step: input.step,
            },
            [input.runId, input.step],
            { rule: item, wait: true },
          ),
        );
      }
      return results;
    }),
    pullRequests: rules("pr"),
    trigger: Effect.fn("BrowserTests.trigger")(function* (item, pr) {
      const { projectId, rule } = item;
      if (rule.repository !== pr.repository || !pr.sha) return;
      yield* start(
        projectId,
        rule.id,
        rule.version,
        rule.origin,
        rule.values,
        {
          source: "pr",
          prUrl: pr.url,
          actor: pr.repository,
          repository: pr.repository,
          number: pr.number,
          requested: pr.sha,
        },
        [pr.repository, pr.number, pr.sha],
        { rule: item },
      );
    }),
  });
});
export const layer = Layer.effect(BrowserTests, make);
