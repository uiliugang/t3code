import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2StoredEvent,
  type TaskBudgetLimits,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { makeThread, makeRun, runEvent } from "../../testkit/PersistenceFixtures.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TaskBudgets from "./TaskBudgets.ts";

const root = ThreadId.make("root");
const now = DateTime.makeUnsafe(0);
const layerWith = (limits: TaskBudgetLimits, enabled = true) =>
  TaskBudgets.layer.pipe(
    Layer.provideMerge(
      ServerSettings.layerTest({
        taskBudgetsEnabled: enabled,
        defaultTaskBudget: limits,
        usagePriceOverrides: {
          "gpt-5.4": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 4 },
        },
      }),
    ),
    Layer.provideMerge(Sqlite.layerMemory),
  );

function request(name: string, id = root, parent?: ThreadId) {
  const thread = makeThread(
    id,
    now,
    parent
      ? {
          lineage: { rootThreadId: root, parentThreadId: parent, relationshipToParent: "subagent" },
        }
      : {},
  );
  const nodeId = NodeId.make("node:" + name);
  const run = makeRun(thread.id, RunId.make(name), now, { rootNodeId: nodeId });
  const attempt = { id: RunAttemptId.make("attempt:" + name), reason: "initial" as const };
  const admission = { thread, run, attempt, automaticRetry: false };
  const done: OrchestrationV2StoredEvent = {
    sequence: 1,
    commandId: null,
    event: runEvent("done:" + name, "run.updated", run),
  };
  const report = (
    inputTokens: number,
    outputTokens = 0,
    reportedCostUsd?: number,
    ordinal = 1,
  ): OrchestrationV2StoredEvent => ({
    ...done,
    event: {
      ...done.event,
      type: "provider-turn.updated",
      id: EventId.make("usage:" + name),
      payload: {
        id: ProviderTurnId.make("turn:" + name + ":" + ordinal),
        nodeId,
        providerThreadId: ProviderThreadId.make("provider:" + name),
        runAttemptId: attempt.id,
        nativeTurnRef: null,
        ordinal,
        status: "running",
        startedAt: now,
        completedAt: null,
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens,
          outputTokens,
          ...(reportedCostUsd === undefined ? {} : { reportedCostUsd }),
        },
      },
    },
  });
  return { admission, done, report };
}

const read = Effect.fn("test.read")(function* (
  service: TaskBudgets.TaskBudgets["Service"],
  id = root,
) {
  const result = yield* Stream.runHead(service.subscribe(id));
  return Option.getOrThrow(result)[0]!;
});

it.effect(
  "lets both live requests finish, blocks new tree work and deduplicates late cumulative snapshots",
  () =>
    Effect.gen(function* () {
      const budgets = yield* TaskBudgets.TaskBudgets;
      const a = request("a"),
        b = request("b", ThreadId.make("child"), root);
      assert.isNull(yield* budgets.begin(a.admission));
      assert.isNull(yield* budgets.begin(b.admission));
      yield* budgets.record([a.report(400), b.report(399)]);
      assert.equal((yield* read(budgets)).noticeId, 0);
      yield* budgets.record([b.report(400), b.report(400), b.report(300)]);
      const warning = yield* read(budgets);
      assert.deepEqual(warning.warning, ["tokens"]);
      assert.equal(warning.noticeId, 1);
      yield* budgets.record([a.report(600)]);
      const draining = yield* read(budgets, b.admission.thread.id);
      assert.equal(draining.inFlight, 2);
      assert.equal(draining.status, "draining");
      assert.isNotNull(yield* budgets.begin(request("blocked").admission));
      assert.isNotNull(yield* budgets.check(b.admission.thread.id, "retries"));
      yield* budgets.change({
        threadId: root,
        revision: 0,
        action: { type: "extend", amounts: { tokens: 100 } },
      });
      assert.isNotNull(yield* budgets.check(root));
      yield* budgets.record([b.report(480), b.done, a.done, a.report(640), b.report(480)]);
      const final = yield* read(budgets);
      assert.equal(final.status, "paused");
      assert.equal(final.used.tokens, 1120);
      assert.equal(final.inFlight, 0);
      assert.deepEqual(
        final.members.map((member) => member.tokens),
        [640, 480],
      );
      const restarted = yield* readFromRestart();
      assert.deepEqual(restarted, final);
      const reopened = yield* budgets.change({
        threadId: root,
        revision: 1,
        action: { type: "extend", amounts: { tokens: 500 } },
      });
      assert.equal(reopened.status, "open");
      assert.equal(reopened.overrides.tokens, 1600);
      assert.equal(
        (yield* Effect.flip(
          budgets.change({
            threadId: root,
            revision: 1,
            action: { type: "extend", amounts: { tokens: 500 } },
          }),
        )).reason,
        "stale",
      );
    }).pipe(Effect.provide(layerWith({ tokens: 1000 }))),
);

const readFromRestart = Effect.fn("test.readFromRestart")(function* () {
  return yield* Effect.gen(function* () {
    return yield* read(yield* TaskBudgets.TaskBudgets);
  }).pipe(Effect.provide(Layer.fresh(TaskBudgets.layer)));
});

it.effect("retains the final overage without asking for more budget when the root finishes", () =>
  Effect.gen(function* () {
    const budgets = yield* TaskBudgets.TaskBudgets;
    const a = request("final");
    yield* budgets.begin(a.admission);
    yield* budgets.record([a.report(1000)]);
    assert.equal((yield* read(budgets)).status, "draining");
    yield* budgets.record([a.done, a.report(1150)]);
    const final = yield* readFromRestart();
    assert.equal(final.status, "open");
    assert.deepEqual(final.exhausted, []);
    assert.deepEqual(final.warning, []);
    assert.equal(final.used.tokens, 1150);
    assert.equal(final.defaults.tokens, 1000);
    assert.deepEqual(Option.getOrThrow(yield* Stream.runHead(budgets.subscribe())), []);
    const next = request("next");
    assert.isNotNull(yield* budgets.begin(next.admission));
    const extended = yield* budgets.change({
      threadId: root,
      revision: final.revision,
      action: { type: "extend", amounts: { tokens: 500 } },
    });
    assert.equal(extended.overrides.tokens, 1500);
    assert.equal(extended.used.tokens, 1150);
    assert.isNull(yield* budgets.begin(next.admission));
  }).pipe(Effect.provide(layerWith({ tokens: 1000 }))),
);

it.effect("keeps queued work paused after a draining extension is overtaken by final usage", () =>
  Effect.gen(function* () {
    const budgets = yield* TaskBudgets.TaskBudgets;
    const sql = yield* SqlClient.SqlClient;
    const a = request("in-flight");
    yield* budgets.begin(a.admission);
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
      VALUES ('queued',${root},2,'codex','queued','2026-01-01T00:00:00.000Z','{}')`;
    yield* budgets.record([a.report(1000)]);
    yield* budgets.change({
      threadId: root,
      revision: 0,
      action: { type: "extend", amounts: { tokens: 100 } },
    });
    yield* budgets.record([a.report(1150), a.done]);
    const view = yield* readFromRestart();
    assert.equal(view.status, "paused");
    assert.equal(view.used.tokens, 1150);
    assert.equal(view.overrides.tokens, 1100);
  }).pipe(Effect.provide(layerWith({ tokens: 1000 }))),
);

it.effect(
  "counts overlapping execution once, and gates starts on the clock without a usage report",
  () =>
    Effect.gen(function* () {
      const budgets = yield* TaskBudgets.TaskBudgets;
      const a = request("a"),
        b = request("b", ThreadId.make("child"), root);
      yield* budgets.begin(a.admission);
      yield* TestClock.adjust("20 seconds");
      yield* budgets.begin(b.admission);
      yield* TestClock.adjust("20 seconds");
      yield* budgets.record([a.done]);
      yield* TestClock.adjust("19 seconds");
      assert.isNull(yield* budgets.check(root));
      assert.deepEqual((yield* read(budgets)).warning, ["minutes"]);
      yield* TestClock.adjust("1 second");
      assert.isNotNull(yield* budgets.check(root));
      assert.equal((yield* read(budgets)).status, "draining");
      yield* TestClock.adjust("15 seconds");
      yield* budgets.record([b.done]);
      yield* TestClock.adjust("20 seconds");
      const final = yield* read(budgets);
      assert.equal(final.used.seconds, 75);
      assert.equal(final.status, "paused");
    }).pipe(Effect.provide(layerWith({ minutes: 1 }))),
);

it.effect(
  "serializes the last agent and retry slots without blocking manual sends or reusing an attempt",
  () =>
    Effect.gen(function* () {
      const budgets = yield* TaskBudgets.TaskBudgets;
      const first = request("first");
      yield* budgets.begin(first.admission);
      yield* budgets.record([first.done]);
      const agents = yield* Effect.forEach(
        ["a", "b"],
        (id) => budgets.begin(request(id, ThreadId.make(id), root).admission),
        { concurrency: 2 },
      );
      assert.equal(agents.filter((status) => !status).length, 1);
      const retries = yield* Effect.forEach(
        ["retry1", "retry2"],
        (id) => budgets.begin({ ...request(id).admission, automaticRetry: true }),
        { concurrency: 2 },
      );
      assert.equal(retries.filter((status) => !status).length, 1);
      assert.isNull(yield* budgets.begin(request("manual").admission));
      assert.isNotNull(yield* budgets.begin(first.admission));
      const result = yield* read(budgets);
      assert.equal(result.status, "open");
      assert.deepEqual(result.exhausted, ["agents", "retries"]);
    }).pipe(Effect.provide(layerWith({ agents: 1, retries: 1 }))),
);

it.effect("meters each automatic retry of an active attempt once, including late reports", () =>
  Effect.gen(function* () {
    const budgets = yield* TaskBudgets.TaskBudgets;
    const a = request("a");
    assert.isNull(yield* budgets.begin(a.admission));
    const retry = { ...a.admission, retryOrdinal: 2 };
    assert.isNull(yield* budgets.begin(retry));
    assert.isNotNull(yield* budgets.begin(retry));
    assert.isNotNull(yield* budgets.begin({ ...retry, retryOrdinal: 3 }));
    yield* budgets.record([
      a.report(50, 0, 0.05, 2),
      a.report(100, 0, 0.1),
      a.report(50, 0, 0.05, 2),
    ]);
    const view = yield* read(budgets);
    assert.equal(view.inFlight, 1);
    assert.equal(view.used.retries, 1);
    assert.equal(view.used.tokens, 150);
    assert.equal(view.used.usd, 0.15);
    yield* budgets.record([a.done]);
    assert.isNull(yield* budgets.begin(request("manual").admission));
  }).pipe(Effect.provide(layerWith({ retries: 1 }))),
);

it.effect("warns at eight and blocks at ten payments of ten cents", () =>
  Effect.gen(function* () {
    const budgets = yield* TaskBudgets.TaskBudgets;
    for (let i = 1; i <= 10; i++) {
      const turn = request(String(i));
      assert.isNull(yield* budgets.begin(turn.admission));
      yield* budgets.record([turn.report(1, 0, 0.1), turn.done]);
      if (i === 8) assert.deepEqual((yield* read(budgets)).warning, ["usd"]);
    }
    assert.isNotNull(yield* budgets.begin(request("blocked").admission));
    const final = yield* readFromRestart();
    assert.equal(final.used.usd, 1);
    assert.equal(final.members[0]?.usd, 1);
  }).pipe(Effect.provide(layerWith({ usd: 1 }))),
);

it.effect(
  "uses unrounded reported cost over model rates and keeps ended tasks closed after late usage",
  () =>
    Effect.gen(function* () {
      const budgets = yield* TaskBudgets.TaskBudgets;
      const a = request("a");
      yield* budgets.begin(a.admission);
      yield* budgets.record([a.report(300_000)]);
      assert.equal((yield* read(budgets)).used.usd, 0.6);
      yield* budgets.record([a.report(300_000, 125_000, 0.996), a.done]);
      assert.isNull(yield* budgets.check(root));
      const b = request("b");
      yield* budgets.begin(b.admission);
      yield* budgets.record([b.report(1, 1, 0.004)]);
      assert.isNotNull(yield* budgets.check(root));
      yield* budgets.change({ threadId: root, revision: 0, action: { type: "end" } });
      yield* budgets.record([b.done, b.report(2, 2, 0.104)]);
      const final = yield* read(budgets);
      assert.equal(final.status, "ended");
      assert.equal(final.used.usd, 1.1);
      assert.equal(
        (yield* Effect.flip(
          budgets.change({ threadId: root, revision: 0, action: { type: "release" } }),
        )).reason,
        "ended",
      );
    }).pipe(Effect.provide(layerWith({ usd: 1 }))),
);

it.effect(
  "snapshots project budgets, disables inheritance, and requires explicit release after shutdown",
  () =>
    Effect.gen(function* () {
      const budgets = yield* TaskBudgets.TaskBudgets;
      const settings = yield* ServerSettings.ServerSettingsService;
      const a = request("a");
      yield* budgets.begin(a.admission);
      yield* budgets.record([a.report(600), a.done]);
      yield* settings.updateSettings({ defaultTaskBudget: { tokens: 2000 } });
      const before = yield* read(budgets);
      assert.equal(before.defaults.tokens, 1000);
      assert.equal(before.currentDefaults.tokens, 2000);
      const paused = yield* budgets.change({
        threadId: root,
        revision: 0,
        action: { type: "set", overrides: { tokens: 500 }, restore: [] },
      });
      assert.equal(paused.status, "paused");
      const restored = yield* budgets.change({
        threadId: root,
        revision: 1,
        action: { type: "set", overrides: {}, restore: ["tokens"] },
      });
      assert.equal(restored.defaults.tokens, 2000);
      assert.equal(restored.used.tokens, 600);
      assert.equal(restored.status, "open");
      const next = request("second");
      yield* budgets.begin(next.admission);
      yield* budgets.record([next.report(1400), next.done]);
      yield* settings.updateSettings({ taskBudgetsEnabled: false });
      assert.isNotNull(yield* budgets.check(root));
      const other = request("other", ThreadId.make("other"));
      assert.isNull(yield* budgets.begin(other.admission));
      assert.equal(
        Option.getOrThrow(yield* Stream.runHead(budgets.subscribe(other.admission.thread.id)))
          .length,
        0,
      );
      assert.equal(
        (yield* Effect.flip(
          budgets.change({
            threadId: root,
            revision: 2,
            action: { type: "extend", amounts: { tokens: 500 } },
          }),
        )).reason,
        "disabled",
      );
      const released = yield* budgets.change({
        threadId: root,
        revision: 2,
        action: { type: "release" },
      });
      assert.equal(released.status, "open");
      yield* settings.updateSettings({ taskBudgetsEnabled: true });
      assert.equal((yield* read(budgets)).overrides.tokens, null);
    }).pipe(Effect.provide(layerWith({ tokens: 1000 }))),
);

it.effect(
  "holds an unconfirmed remote slot, releases a refusal and merges linked usage only once",
  () =>
    Effect.gen(function* () {
      const budgets = yield* TaskBudgets.TaskBudgets;
      const a = request("a");
      yield* budgets.begin(a.admission);
      yield* budgets.record([a.report(600, 0, 0.6)]);
      assert.isNull(yield* budgets.reserveRemote(root, "remote"));
      assert.isNotNull(yield* budgets.reserveRemote(root, "another"));
      assert.isNotNull(
        yield* budgets.begin(request("child", ThreadId.make("child"), root).admission),
      );
      assert.equal((yield* readFromRestart()).remotePending, true);
      yield* budgets.reserveRemote(root, "remote", true);
      assert.isNull(yield* budgets.reserveRemote(root, "another"));
      const child = { environmentId: EnvironmentId.make("box"), threadId: ThreadId.make("child") };
      for (const tokens of [100, 250, 400, 100, 400]) {
        yield* budgets.reportRemote(root, child, {
          tokens,
          usd: tokens / 1000,
          incompleteTokens: false,
          incompleteCost: false,
        });
      }
      yield* budgets.reserveRemote(root, "another", true);
      yield* budgets.reportRemote(root, child, {
        tokens: 400,
        usd: 0.4,
        incompleteTokens: true,
        incompleteCost: true,
      });
      const result = yield* read(budgets);
      assert.equal(result.used.agents, 1);
      assert.isTrue(result.incompleteTokens);
      assert.isTrue(result.incompleteCost);
      assert.equal(result.used.tokens, 1000);
      assert.equal(result.used.usd, 1);
      assert.deepEqual(result.members, [
        { threadId: root, tokens: 600, usd: 0.6 },
        { ...child, tokens: 400, usd: 0.4 },
      ]);
      assert.equal(result.status, "draining");
      const independent = request("same-id", child.threadId);
      assert.isNull(yield* budgets.begin(independent.admission));
      yield* budgets.record([independent.report(50)]);
      assert.equal((yield* read(budgets, child.threadId)).used.tokens, 50);
      assert.deepEqual((yield* readFromRestart()).members, result.members);
    }).pipe(Effect.provide(layerWith({ tokens: 1000, agents: 1 }))),
);

it.effect("keeps other reservations when the second grant starts before the first is refused", () =>
  Effect.gen(function* () {
    const budgets = yield* TaskBudgets.TaskBudgets;
    const child = { environmentId: EnvironmentId.make("box"), threadId: ThreadId.make("child") };
    const grant = (id: string) =>
      budgets.admitRemote(root, child, { id, action: "agents", reserve: true });
    const release = (id: string) =>
      budgets.admitRemote(root, child, {
        id: "release-" + id,
        action: "agents",
        reserve: false,
        releaseGrantId: id,
      });
    const usage = { tokens: 0, usd: 0, incompleteTokens: false, incompleteCost: false };
    assert.isNull(yield* budgets.begin(request("owner").admission));
    yield* budgets.reportRemote(root, child, usage);
    assert.isTrue(yield* grant("a"));
    assert.isTrue(yield* grant("b"));
    yield* budgets.reportRemote(root, child, { ...usage, agents: 1 });
    assert.isFalse(yield* grant("c"));
    assert.isTrue(yield* release("a"));
    assert.isTrue(yield* grant("c"));
    yield* budgets.reportRemote(root, child, { ...usage, agents: 1, tokens: 10 });
    assert.isTrue(yield* release("a"));
    assert.isFalse(yield* grant("d"));
    assert.isTrue(yield* release("c"));
    assert.isTrue(yield* grant("d"));
    assert.equal((yield* read(budgets)).used.agents, 2);
  }).pipe(Effect.provide(layerWith({ agents: 3 }))),
);

it.effect("returns only a refused nested launch's grant to its owner", () =>
  Effect.gen(function* () {
    const budgets = yield* TaskBudgets.TaskBudgets;
    const child = { environmentId: EnvironmentId.make("box"), threadId: ThreadId.make("b") };
    assert.isNull(yield* budgets.begin(request("owner").admission));
    yield* budgets.reportRemote(root, child, {
      tokens: 0,
      usd: 0,
      incompleteTokens: false,
      incompleteCost: false,
    });
    const answer = Effect.fnUntraced(function* () {
      const admission = yield* budgets.waitForAdmission(child.threadId, undefined);
      assert.isTrue(yield* budgets.admitRemote(root, child, admission));
      yield* budgets
        .waitForAdmission(child.threadId, "allow:" + admission.id)
        .pipe(Effect.forkScoped);
      return admission;
    });
    const b = request("b", child.threadId).admission;
    const start = yield* budgets
      .begin({
        ...b,
        thread: {
          ...b.thread,
          delegatedFrom: {
            environmentId: EnvironmentId.make("owner"),
            threadId: root,
            title: "Owner",
            budgetAdmission: true,
          },
        },
      })
      .pipe(Effect.forkChild);
    yield* answer();
    assert.isNull(yield* Fiber.join(start));
    const race = request("lost-race", ThreadId.make("lost-race"), child.threadId);
    const racing = yield* budgets.begin(race.admission).pipe(Effect.forkChild);
    const reserved = yield* budgets.waitForAdmission(child.threadId, undefined);
    assert.isTrue(yield* budgets.admitRemote(root, child, reserved));
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO task_budget_requests(id, root_id, usage) SELECT ${race.admission.attempt.id}, root_id, usage FROM task_budget_requests WHERE id = ${b.attempt.id}`;
    const returned = yield* budgets.waitForAdmission(child.threadId, "allow:" + reserved.id);
    assert.equal(returned.releaseGrantId, reserved.id);
    assert.isTrue(yield* budgets.admitRemote(root, child, returned));
    yield* budgets.waitForAdmission(child.threadId, "allow:" + returned.id).pipe(Effect.forkScoped);
    assert.isNotNull(yield* Fiber.join(racing));
    const reserve = yield* budgets.reserveRemote(child.threadId, "c").pipe(Effect.forkChild);
    const grant = yield* answer();
    assert.isNull(yield* Fiber.join(reserve));
    const nested = request("nested", ThreadId.make("nested"), child.threadId);
    const launch = yield* budgets.begin(nested.admission).pipe(Effect.forkChild);
    const started = yield* answer();
    assert.isNull(yield* Fiber.join(launch));
    const usage = yield* budgets.linkedUsage(child.threadId);
    assert.deepEqual(usage?.agentGrantIds, [started.id]);
    yield* budgets.reportRemote(root, child, usage!);
    assert.isTrue(
      yield* budgets.admitRemote(root, child, {
        id: "late-release",
        action: "agents",
        reserve: false,
        releaseGrantId: started.id,
      }),
    );
    assert.isNotNull(yield* budgets.check(root, "agents"));
    const lost = yield* budgets.reserveRemote(child.threadId, "c", true).pipe(Effect.forkChild);
    const first = yield* budgets.waitForAdmission(child.threadId, undefined);
    assert.isTrue(
      yield* budgets.admitRemote(root, { ...child, threadId: ThreadId.make("other") }, first),
    );
    assert.isNotNull(yield* budgets.check(root, "agents"));
    assert.isTrue(yield* budgets.admitRemote(root, child, first));
    yield* TestClock.adjust("15 seconds");
    assert.isNotNull(yield* Fiber.join(lost));
    assert.isTrue((yield* read(budgets, child.threadId)).remotePending);
    const release = yield* budgets.reserveRemote(child.threadId, "c", true).pipe(Effect.forkChild);
    const receipt = yield* answer();
    assert.equal(receipt.releaseGrantId, grant.id);
    assert.isNull(yield* Fiber.join(release));
    assert.isFalse((yield* read(budgets, child.threadId)).remotePending);
    assert.isNull(yield* budgets.check(root, "agents"));
    assert.equal((yield* read(budgets)).used.agents, 2);
    const retry = yield* budgets.reserveRemote(child.threadId, "c").pipe(Effect.forkChild);
    const replacement = yield* answer();
    assert.isNull(yield* Fiber.join(retry));
    assert.notEqual(replacement.id, grant.id);
    yield* budgets.markRemoteUncertain(child.threadId, "c");
    assert.isTrue(yield* budgets.admitRemote(root, child, receipt));
    assert.isTrue((yield* read(budgets, child.threadId)).uncertain);
    yield* budgets.reportRemote(root, child, { ...usage!, agents: 2 });
    assert.isNotNull(yield* budgets.check(root, "agents"));
    yield* budgets.change({
      threadId: root,
      revision: 0,
      action: { type: "extend", amounts: { agents: 1 } },
    });
    assert.isNotNull(yield* budgets.check(root, "agents"));
  }).pipe(Effect.provide(layerWith({ agents: 3 }))),
);

it.effect("lets a user take over a drained delegation but still verifies peer follow-ups", () =>
  Effect.gen(function* () {
    const budgets = yield* TaskBudgets.TaskBudgets;
    const sql = yield* SqlClient.SqlClient;
    const delegatedFrom = {
      environmentId: EnvironmentId.make("owner"),
      threadId: ThreadId.make("parent"),
      title: "Parent",
      budgetAdmission: true as const,
    };
    const start = request("managed");
    const managed = (input: typeof start.admission) => ({
      ...input,
      thread: { ...input.thread, delegatedFrom },
    });
    const first = yield* budgets.begin(managed(start.admission)).pipe(Effect.forkChild);
    const admission = yield* budgets.waitForAdmission(root, undefined);
    const follower = yield* budgets
      .waitForAdmission(root, "allow:" + admission.id)
      .pipe(Effect.forkScoped);
    assert.isNull(yield* Fiber.join(first));
    yield* Fiber.interrupt(follower);
    yield* budgets.record([start.report(10), start.done]);
    assert.isNull(yield* budgets.check(root, undefined, true));
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
       created_at, updated_at, deleted_at, payload_json)
      VALUES (${root}, 'project:root', 'Root', 'codex', 'full-access', 'default',
        '2026-01-01', '2026-01-01', NULL, ${JSON.stringify({ delegatedFrom })})`;
    assert.isNull(yield* budgets.check(root, undefined, false, delegatedFrom));
    const other = yield* budgets
      .check(root, undefined, false, {
        ...delegatedFrom,
        threadId: ThreadId.make("other"),
      })
      .pipe(Effect.forkChild);
    const denied = yield* budgets.waitForAdmission(root, undefined);
    yield* budgets.waitForAdmission(root, "deny:" + denied.id).pipe(Effect.forkScoped);
    assert.isNotNull(yield* Fiber.join(other));
    const pending = yield* budgets
      .begin(managed(request("before-takeover").admission))
      .pipe(Effect.forkChild);
    const grant = yield* budgets.waitForAdmission(root, undefined);
    yield* budgets.waitForAdmission(root, "deny:" + grant.id).pipe(Effect.forkScoped);
    assert.isNotNull(yield* Fiber.join(pending));
    const user = request("user");
    const peer = request("peer");
    for (const {
      admission: { run },
    } of [user, peer]) {
      yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${run.userMessageId}, ${root}, ${run.id}, 'user', 0, '2026-01-01', '2026-01-01',
          ${JSON.stringify(run === user.admission.run ? { createdBy: "user" } : { createdBy: "agent", linkedSender: delegatedFrom })})`;
    }
    assert.isNull(yield* budgets.begin(managed(user.admission)));
    assert.isNull(yield* budgets.check(root));
    assert.isNull(yield* budgets.begin({ ...managed(user.admission), retryOrdinal: 2 }));
    const wake = request("local-wake");
    assert.isNull(yield* budgets.begin(managed(wake.admission)));
    yield* budgets.record([user.done, wake.done]);
    const continuation = request("continuation");
    assert.isNull(
      yield* budgets.begin({ ...managed(continuation.admission), automaticRetry: true }),
    );
    yield* budgets.record([continuation.done]);
    const followUp = yield* budgets.begin(managed(peer.admission)).pipe(Effect.forkChild);
    const next = yield* budgets.waitForAdmission(root, undefined);
    yield* budgets.waitForAdmission(root, "deny:" + next.id).pipe(Effect.forkScoped);
    assert.isNotNull(yield* Fiber.join(followUp));
  }).pipe(Effect.provide(layerWith({}, false))),
);

it.effect("retires only the settled child's unused retries on a verified final receipt", () =>
  Effect.gen(function* () {
    const budgets = yield* TaskBudgets.TaskBudgets;
    const child = { environmentId: EnvironmentId.make("box"), threadId: ThreadId.make("child") };
    const other = { ...child, threadId: ThreadId.make("other") };
    const usage = { tokens: 10, usd: 0, incompleteTokens: false, incompleteCost: false };
    const receipt = { ...usage, retries: 0 };
    assert.isNull(yield* budgets.begin(request("owner").admission));
    for (const remote of [child, other]) {
      yield* budgets.reportRemote(root, remote, receipt);
      assert.isTrue(
        yield* budgets.admitRemote(root, remote, {
          id: remote.threadId,
          action: "retries",
          reserve: true,
        }),
      );
    }
    yield* budgets.reportRemote(root, child, receipt);
    yield* budgets.reportRemote(root, child, usage, "finished-task");
    yield* budgets.reportRemote(root, child, { ...receipt, tokens: 9 }, "finished-task");
    assert.isNotNull(yield* budgets.check(root, "retries"));
    const sql = yield* SqlClient.SqlClient;
    for (const id of ["finished-task", "other-task"]) {
      yield* sql`INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json)
        VALUES (${id}, ${root}, 'node', 'codex', 'app_owned', 'running', '2026-01-01',
          ${JSON.stringify({ remoteChild: child, status: "running", result: null })})`;
    }
    for (const id of ["finished-task", "other-task"])
      yield* budgets.reportRemote(root, child, receipt, id);
    assert.isTrue(yield* budgets.hasRemoteRetry(root, child));
    yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'interrupted',
        payload_json = ${JSON.stringify({ remoteChild: child, status: "interrupted", result: "Stopped" })}`;
    yield* budgets.reportRemote(root, child, receipt, "finished-task");
    assert.isTrue(yield* budgets.hasRemoteRetry(root, child));
    yield* sql`UPDATE orchestration_v2_projection_subagents SET
        payload_json = json_set(payload_json, '$.remoteChild.stoppedThere', json('true'))`;
    yield* budgets.reportRemote(root, child, receipt, "finished-task");
    assert.isNull(yield* budgets.check(root, "retries"));
    assert.isNull(yield* budgets.begin({ ...request("owner").admission, retryOrdinal: 2 }));
    assert.isNotNull(yield* budgets.check(root, "retries"));
    yield* budgets.reportRemote(root, other, { ...receipt, retries: 1 }, "finished-task");
    assert.equal((yield* read(budgets)).used.retries, 2);
    assert.isNotNull(yield* budgets.check(root, "retries"));
  }).pipe(Effect.provide(layerWith({ retries: 2 }))),
);

it.effect("fails closed when the owner cannot confirm a linked start", () =>
  Effect.gen(function* () {
    const budgets = yield* TaskBudgets.TaskBudgets;
    const a = request("disconnected");
    const start = yield* budgets
      .begin({
        ...a.admission,
        thread: {
          ...a.admission.thread,
          delegatedFrom: {
            environmentId: EnvironmentId.make("owner"),
            threadId: ThreadId.make("parent"),
            title: "Parent",
            budgetAdmission: true,
          },
        },
      })
      .pipe(Effect.forkChild);
    const requestForOwner = yield* budgets.waitForAdmission(root, undefined);
    yield* budgets
      .waitForAdmission(ThreadId.make("different"), "allow:" + requestForOwner.id)
      .pipe(Effect.forkChild);
    yield* TestClock.adjust("15 seconds");
    assert.isNotNull(yield* Fiber.join(start));
    assert.deepEqual(Option.getOrThrow(yield* Stream.runHead(budgets.subscribe(root))), []);
  }).pipe(Effect.provide(layerWith({}, false))),
);

it.effect(
  "meters a task delegated from a linked environment without local limits when budgets are off",
  () =>
    Effect.gen(function* () {
      const budgets = yield* TaskBudgets.TaskBudgets;
      const delegated = request("delegated", ThreadId.make("delegated-thread"));
      const admission = {
        ...delegated.admission,
        thread: {
          ...delegated.admission.thread,
          delegatedFrom: {
            environmentId: EnvironmentId.make("linked-parent"),
            threadId: ThreadId.make("parent-thread"),
            title: "Parent",
          },
        },
      };
      assert.isNull(yield* budgets.begin(admission));
      yield* budgets.record([delegated.report(20), delegated.done]);
      const view = yield* read(budgets, delegated.admission.thread.id);
      assert.equal(view.status, "open");
      assert.equal(view.used.tokens, 20);
      assert.isUndefined(view.defaults.tokens);
      assert.isTrue(yield* budgets.metered(delegated.admission.thread.id));
      const ordinary = request("ordinary", ThreadId.make("ordinary-thread"));
      assert.isNull(yield* budgets.begin(ordinary.admission));
      assert.equal(
        Option.getOrThrow(yield* Stream.runHead(budgets.subscribe(ordinary.admission.thread.id)))
          .length,
        0,
      );
    }).pipe(Effect.provide(layerWith({ tokens: 10 }, false))),
);

it.effect(
  "keeps a linked delegated task's subtree in one tracking budget apart from local defaults",
  () =>
    Effect.gen(function* () {
      const budgets = yield* TaskBudgets.TaskBudgets;
      const delegated = request("delegated", ThreadId.make("delegated-thread"));
      const admission = {
        ...delegated.admission,
        thread: {
          ...delegated.admission.thread,
          delegatedFrom: {
            environmentId: EnvironmentId.make("linked-parent"),
            threadId: ThreadId.make("parent-thread"),
            title: "Parent",
          },
        },
      };
      assert.isNull(yield* budgets.begin(admission));
      const child = request(
        "child",
        ThreadId.make("child-thread"),
        ThreadId.make("delegated-thread"),
      );
      assert.isNull(yield* budgets.begin(child.admission));
      yield* budgets.record([delegated.report(60), child.report(30), delegated.done, child.done]);
      const view = yield* read(budgets, delegated.admission.thread.id);
      assert.equal(view.status, "open");
      assert.isUndefined(view.defaults.tokens);
      assert.isUndefined(view.currentDefaults.tokens);
      assert.equal(view.used.tokens, 90);
      assert.equal(view.used.agents, 1);
      assert.isNull(yield* budgets.check(delegated.admission.thread.id));
    }).pipe(Effect.provide(layerWith({ tokens: 50, agents: 1 }))),
);

it.effect("deduplicates late and repeated remote receipts without lifting a pause", () =>
  Effect.gen(function* () {
    const budgets = yield* TaskBudgets.TaskBudgets;
    const a = request("a");
    const child = {
      environmentId: EnvironmentId.make("box"),
      threadId: ThreadId.make("child-b"),
    };
    const report = (usage: Parameters<TaskBudgets.TaskBudgets["Service"]["reportRemote"]>[2]) =>
      budgets.reportRemote(root, child, usage);
    assert.isNull(yield* budgets.begin(a.admission));
    yield* budgets.record([a.report(50, 0, 0.05), a.done]);
    yield* report({
      tokens: 100,
      usd: 0.1,
      incompleteTokens: false,
      incompleteCost: false,
      agents: 1,
      retries: 1,
    });
    let view = yield* read(budgets);
    assert.equal(view.status, "paused");
    assert.equal(view.used.tokens, 150);
    assert.equal(view.used.agents, 2);
    assert.equal(view.used.retries, 1);
    // A late older snapshot, a duplicate, and an old peer shape cannot change the pause or totals.
    yield* report({
      tokens: 60,
      usd: 0.06,
      incompleteTokens: false,
      incompleteCost: false,
      agents: 0,
      retries: 0,
    });
    yield* report({
      tokens: 100,
      usd: 0.1,
      incompleteTokens: false,
      incompleteCost: false,
    });
    view = yield* read(budgets);
    assert.equal(view.status, "paused");
    assert.equal(view.used.tokens, 150);
    assert.equal(view.used.agents, 2);
    assert.equal(view.used.retries, 1);
    yield* report({
      tokens: 160,
      usd: 0.16,
      incompleteTokens: false,
      incompleteCost: false,
      agents: 1,
      retries: 1,
    });
    yield* report({
      tokens: 160,
      usd: 0.16,
      incompleteTokens: false,
      incompleteCost: false,
      agents: 1,
      retries: 1,
    });
    view = yield* read(budgets);
    assert.equal(view.status, "paused");
    assert.equal(view.used.tokens, 210);
    assert.equal(view.used.agents, 2);
    assert.equal(view.used.retries, 1);
    yield* budgets.change({ threadId: root, revision: 0, action: { type: "end" } });
    yield* report({
      tokens: 200,
      usd: 0.2,
      incompleteTokens: false,
      incompleteCost: false,
      agents: 1,
      retries: 1,
    });
    view = yield* read(budgets);
    assert.equal(view.status, "ended");
    assert.equal(view.used.tokens, 250);
    assert.equal(view.used.agents, 2);
    assert.equal(view.used.retries, 1);
  }).pipe(Effect.provide(layerWith({ tokens: 100, agents: 2, retries: 1 }))),
);

it.effect("holds an unverified remote reservation before resuming consumption", () =>
  Effect.gen(function* () {
    const budgets = yield* TaskBudgets.TaskBudgets;
    const a = request("a");
    assert.isNull(yield* budgets.begin(a.admission));
    assert.isNull(yield* budgets.reserveRemote(root, "remote-slot"));
    yield* budgets.record([a.report(100, 0, 0.1), a.done]);
    const paused = yield* read(budgets);
    assert.equal(paused.status, "draining");
    assert.equal(paused.inFlight, 0);
    assert.isTrue(paused.remotePending);
    assert.isTrue(paused.incompleteTokens);
    assert.isNotNull(yield* budgets.check(root));
    const extended = yield* budgets.change({
      threadId: root,
      revision: 0,
      action: { type: "extend", amounts: { tokens: 100 } },
    });
    assert.equal(extended.status, "draining");
    assert.isNotNull(yield* budgets.check(root));
    assert.isNull(yield* budgets.reserveRemote(root, "remote-slot", true));
    const released = yield* read(budgets);
    assert.equal(released.status, "open");
    assert.isFalse(released.remotePending);
    assert.isNull(yield* budgets.check(root));
  }).pipe(Effect.provide(layerWith({ tokens: 100 }))),
);

it.effect(
  "repairs a pre-upgrade delegated budget from its persisted thread without inheriting",
  () =>
    Effect.gen(function* () {
      const budgets = yield* TaskBudgets.TaskBudgets;
      const sql = yield* SqlClient.SqlClient;
      const a = request("legacy-a");
      assert.isNull(yield* budgets.begin(a.admission));
      yield* budgets.record([a.report(50, 0, 0.05), a.done]);
      yield* budgets.change({
        threadId: root,
        revision: 0,
        action: { type: "set", overrides: { tokens: 400 }, restore: [] },
      });
      const [legacyRow] = yield* sql<{ state: string }>`
        SELECT state FROM task_budgets WHERE root_id = ${root}
      `;
      const legacy = JSON.parse(legacyRow!.state) as Record<string, unknown>;
      delete legacy.ownershipVerified;
      delete legacy.linked;
      delete legacy.uncertainPending;
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
           created_at, updated_at, deleted_at, payload_json)
        VALUES (${root}, 'project:root', 'Root', 'codex', 'full-access', 'default',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL,
          ${JSON.stringify({
            delegatedFrom: {
              environmentId: "linked-parent",
              threadId: "parent-thread",
              title: "Parent",
            },
          })})
      `;
      for (const prior of [
        legacy,
        { ...legacy, linked: false },
        { ...legacy, linked: false, uncertainPending: [] },
      ]) {
        yield* sql`UPDATE task_budgets SET state = ${JSON.stringify(prior)} WHERE root_id = ${root}`;
        const repaired = yield* read(budgets);
        assert.isUndefined(repaired.defaults.tokens);
        assert.isUndefined(repaired.currentDefaults.tokens);
        assert.equal(repaired.overrides.tokens, 400);
        assert.equal(repaired.used.tokens, 50);
        assert.equal(repaired.status, "open");
      }
      const b = request("legacy-b");
      assert.isNull(yield* budgets.begin(b.admission));
      yield* budgets.record([b.report(400), b.done]);
      const paused = yield* read(budgets);
      assert.deepEqual(paused.exhausted, ["tokens"]);
      assert.equal(paused.status, "paused");
      assert.isUndefined(paused.defaults.tokens);
      assert.equal(paused.overrides.tokens, 400);
      const [stored] = yield* sql<{ state: string }>`
        SELECT state FROM task_budgets WHERE root_id = ${root}
      `;
      const state = JSON.parse(stored!.state) as { linked: boolean };
      assert.isTrue(state.linked);
      const restarted = yield* readFromRestart();
      assert.isUndefined(restarted.defaults.tokens);
      assert.equal(restarted.overrides.tokens, 400);
    }).pipe(Effect.provide(layerWith({ tokens: 1000 }))),
);

it.effect("marks an unresolved remote reservation uncertain until manually released", () =>
  Effect.gen(function* () {
    const budgets = yield* TaskBudgets.TaskBudgets;
    const a = request("a");
    assert.isNull(yield* budgets.begin(a.admission));
    yield* budgets.record([a.report(0, 0, 0), a.done]);
    const first = yield* budgets.reserveRemoteSlot(root, "remote-slot");
    assert.deepEqual(first, { blocked: null, existing: false, tracked: true });
    const again = yield* budgets.reserveRemoteSlot(root, "remote-slot");
    assert.deepEqual(again, { blocked: null, existing: true, tracked: true });
    yield* budgets.markRemoteUncertain(root, "remote-slot");
    const held = yield* read(budgets);
    assert.isTrue(held.uncertain);
    assert.isTrue(held.remotePending);
    assert.isTrue(held.incompleteTokens);
    assert.isTrue(held.incompleteCost);
    assert.isNotNull(yield* budgets.check(root, "agents"));
    assert.isTrue((yield* readFromRestart()).uncertain);
    assert.isNull(yield* budgets.reserveRemote(root, "remote-slot"));
    assert.isNull(yield* budgets.reserveRemote(root, "remote-slot", true));
    const released = yield* read(budgets);
    assert.isFalse(released.uncertain);
    assert.isFalse(released.remotePending);
    assert.isFalse(released.incompleteTokens);
    assert.isFalse(released.incompleteCost);
    assert.isNull(yield* budgets.check(root, "agents"));
    // A user release also clears an uncertain reservation and resumes queued work.
    assert.isNull(yield* budgets.reserveRemote(root, "remote-slot-2"));
    yield* budgets.markRemoteUncertain(root, "remote-slot-2");
    const userReleased = yield* budgets.change({
      threadId: root,
      revision: 0,
      action: { type: "release" },
    });
    assert.isFalse(userReleased.uncertain);
    assert.isFalse(userReleased.remotePending);
    assert.equal(userReleased.status, "open");
    assert.isNull(yield* budgets.reserveRemote(root, "remote-slot-3"));
  }).pipe(Effect.provide(layerWith({ tokens: 1000, agents: 1 }))),
);

it.effect("keeps old-peer agent and retry totals while accepting higher usage", () =>
  Effect.gen(function* () {
    const budgets = yield* TaskBudgets.TaskBudgets;
    const a = request("a");
    const child = {
      environmentId: EnvironmentId.make("box"),
      threadId: ThreadId.make("child-old-peer"),
    };
    const report = (usage: Parameters<TaskBudgets.TaskBudgets["Service"]["reportRemote"]>[2]) =>
      budgets.reportRemote(root, child, usage);
    assert.isNull(yield* budgets.begin(a.admission));
    yield* budgets.record([a.report(50, 0, 0.05), a.done]);
    yield* report({
      tokens: 100,
      usd: 0.1,
      incompleteTokens: false,
      incompleteCost: false,
      agents: 1,
      retries: 1,
    });
    yield* report({
      tokens: 160,
      usd: 0.16,
      incompleteTokens: false,
      incompleteCost: false,
    });
    yield* report({
      tokens: 160,
      usd: 0.16,
      incompleteTokens: false,
      incompleteCost: false,
    });
    let view = yield* read(budgets);
    assert.equal(view.used.tokens, 210);
    assert.equal(view.used.usd, 0.21);
    assert.equal(view.used.agents, 2);
    assert.equal(view.used.retries, 1);
    yield* report({
      tokens: 200,
      usd: 0.2,
      incompleteTokens: false,
      incompleteCost: false,
    });
    view = yield* read(budgets);
    assert.equal(view.used.tokens, 250);
    assert.equal(view.used.usd, 0.25);
    assert.equal(view.used.agents, 2);
    assert.equal(view.used.retries, 1);
    assert.isFalse(view.incompleteTokens);
    assert.isFalse(view.incompleteCost);
  }).pipe(Effect.provide(layerWith({ tokens: 1000, agents: 5, retries: 5 }))),
);
