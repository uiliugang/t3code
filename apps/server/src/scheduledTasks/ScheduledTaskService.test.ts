import * as NodeUtil from "node:util";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AgentId,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  IsoDateTime,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  reportedScheduledRunStatus,
  RunId,
  ScheduledTaskError,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  SecretRef,
  SkillId,
  TagId,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  TagName,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import { makeRun, makeThread } from "../../testkit/PersistenceFixtures.ts";
import {
  makeScheduledTaskServiceLayer,
  makeStubLaunchResult,
} from "../../testkit/ScheduledTaskHarness.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerModelCatalogService from "../peer/PeerModelCatalogService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { evaluateManagedSkillsForSession } from "../skills/EffectiveSkillResolver.ts";
import * as SkillManager from "../skills/SkillManager.ts";
import * as TagService from "../tags/TagService.ts";
import * as TagStore from "../tags/TagStore.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const isScheduledTaskError = Schema.is(ScheduledTaskError);

const seedThread = (
  threadId: ThreadId,
  projectId: ProjectId,
  overrides: Parameters<typeof makeThread>[2] = {},
) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`seed:thread:${threadId}:${DateTime.toEpochMillis(now)}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: makeThread(threadId, now, { projectId, ...overrides }),
        },
      ],
    });
  });

const insertRow = (
  sql: SqlClient.SqlClient,
  row: {
    id: string | null;
    next: string | null;
    enabled: number;
    status: string;
    scheduleJson?: string;
    prompt?: string;
  },
  now: string,
) =>
  sql`INSERT INTO scheduled_tasks ${sql.insert({
    task_id: row.id,
    title: "task",
    prompt: row.prompt ?? "Run task",
    enabled: row.enabled,
    schedule_json: row.scheduleJson ?? '{"type":"interval","everyMs":60000}',
    project_id: "project:test",
    thread_id: null,
    workspace_strategy_json: '{"type":"root"}',
    model_selection_json: '{"instanceId":"codex","model":"gpt-5"}',
    runtime_mode: "full-access",
    interaction_mode: "default",
    created_by: "user",
    creation_source: "web",
    created_at: now,
    updated_at: now,
    next_run_at: row.next,
    last_run_at: null,
    last_run_status: row.status,
    last_run_error: null,
    run_count: 0,
  })}`;

it.effect("loads only due tasks and skips corrupt due rows without decoding settled tasks", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-09-09T12:00:00.000Z";
    const secret = "PROMPT-SECRET-DO-NOT-LOG";
    const credential = "CREDENTIAL-SECRET-DO-NOT-LOG";
    for (const row of [
      { id: "due-now", next: now, enabled: 1, status: "never" },
      { id: "", next: now, enabled: 1, status: "never" },
      { id: "   ", next: now, enabled: 1, status: "never" },
      { id: null, next: now, enabled: 1, status: "never" },
      {
        id: "due-earlier",
        next: "2026-09-09T11:00:00.000Z",
        enabled: 1,
        status: "failed",
      },
      { id: "due-bad-date", next: "", enabled: 1, status: "never" },
      {
        id: "due-corrupt",
        next: now,
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      {
        id: "due-cred",
        next: now,
        enabled: 1,
        status: "never",
        scheduleJson: `{"type":"interval","everyMs":"${credential}"}`,
      },
      { id: "disabled", next: now, enabled: 0, status: "never", scheduleJson: "broken" },
      {
        id: "future",
        next: "2026-09-09T12:00:00.001Z",
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      {
        id: "unscheduled",
        next: null,
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      { id: "running", next: now, enabled: 1, status: "running", scheduleJson: "broken" },
    ]) {
      yield* insertRow(sql, { ...row, prompt: secret }, now);
    }
    const warnings: unknown[] = [];
    const tasks = yield* ScheduledTaskService.listDueTasks(DateTime.makeUnsafe(now)).pipe(
      Effect.provide(
        Logger.layer([
          Logger.make(({ message }) => {
            warnings.push(message);
          }),
        ]),
      ),
    );
    assert.deepEqual(
      tasks.map((task) => task.id),
      ["due-earlier", "due-now"],
    );
    assert.equal(warnings.length, 6);
    const annotations = warnings.map(
      (warning) => (warning as ReadonlyArray<unknown>)[1] as Record<string, unknown>,
    );
    assert.deepEqual(
      annotations.map((annotation) => annotation.taskId),
      ["due-bad-date", null, "", "   ", "due-corrupt", "due-cred"],
    );
    const causes = annotations.map((annotation) => annotation.cause);
    assert.deepEqual(
      causes.map((cause) => (isScheduledTaskError(cause) ? cause.taskId : undefined)),
      [undefined, undefined, undefined, undefined, "due-corrupt", "due-cred"],
    );
    for (const cause of causes) {
      if (cause !== undefined) assert.isTrue(isScheduledTaskError(cause));
    }
    const rendered = NodeUtil.inspect(annotations, { depth: null });
    assert.isFalse(rendered.includes(secret));
    assert.isFalse(rendered.includes(credential));
    const running = yield* sql<{
      last_run_status: string;
    }>`SELECT last_run_status FROM scheduled_tasks WHERE task_id = 'running'`;
    assert.equal(running[0]?.last_run_status, "running");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "releases interrupted runs on startup and still executes due tasks, skipping corrupt rows",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-09-09T12:00:00.000Z";
      const hugeInterval = '{"type":"interval","everyMs":9000000000000000}';
      for (const row of [
        { id: "stuck-valid", next: now, status: "running" },
        { id: "stuck-corrupt", next: now, status: "running", scheduleJson: "broken" },
        { id: "stuck-huge", next: now, status: "running", scheduleJson: hugeInterval },
        { id: null, next: now, status: "running" },
        { id: "due-bad-date", next: "", status: "never" },
        { id: "due-healthy", next: now, status: "never" },
        { id: "due-huge", next: now, status: "never", scheduleJson: hugeInterval },
        { id: "due-second", next: now, status: "never" },
        { id: "due-third", next: now, status: "never" },
        { id: "on-without-next", next: null, status: "failed" },
      ]) {
        yield* insertRow(sql, { ...row, enabled: 1 }, now);
      }

      yield* TestClock.setTime(Date.parse(now) + 1_000);
      const dispatched = yield* Ref.make(0);
      const lastDispatched = yield* Deferred.make<void>();
      const releaseLast = yield* Deferred.make<void>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            makeScheduledTaskServiceLayer({
              sql,
              decorateLaunch: (real) => ({
                ...real,
                launch: () =>
                  Ref.updateAndGet(dispatched, (n) => n + 1).pipe(
                    Effect.andThen((n) =>
                      n === 4
                        ? Deferred.succeed(lastDispatched, undefined).pipe(
                            Effect.andThen(Deferred.await(releaseLast)),
                          )
                        : Effect.void,
                    ),
                    Effect.andThen(Effect.die(new Error("test launch failure"))),
                  ),
              }),
            }),
          );
          // The poll delays before its first pass; advance the frozen clock once.
          yield* TestClock.adjust("6 seconds");
          yield* Deferred.await(lastDispatched);
          const inflight = yield* sql<{
            last_run_status: string;
          }>`SELECT last_run_status FROM scheduled_tasks WHERE task_id = 'due-third'`;
          assert.equal(inflight[0]?.last_run_status, "running");
          yield* Deferred.succeed(releaseLast, undefined);
        }),
      );

      const rows = yield* sql<{
        task_id: string | null;
        last_run_status: string;
        last_run_error: string | null;
        next_run_at: string | null;
        run_count: number;
      }>`SELECT task_id, last_run_status, last_run_error, next_run_at, run_count
       FROM scheduled_tasks ORDER BY task_id`;
      const byId = new Map(rows.map((row) => [row.task_id, row]));
      assert.equal(rows.length, 10);
      assert.isNotNull(byId.get("on-without-next")?.next_run_at);
      assert.equal(byId.get("stuck-valid")?.last_run_status, "failed");
      assert.isNotNull(byId.get("stuck-valid")?.next_run_at);
      assert.equal(byId.get("stuck-corrupt")?.last_run_status, "failed");
      assert.equal(byId.get(null)?.last_run_status, "failed");
      const stuckHuge = byId.get("stuck-huge");
      assert.equal(stuckHuge?.last_run_status, "failed");
      assert.isNull(stuckHuge?.next_run_at);
      for (const id of ["stuck-valid", "stuck-corrupt", "stuck-huge", null]) {
        const row = byId.get(id);
        assert.equal(row?.last_run_error, "Run was interrupted by a server restart.");
        assert.equal(row?.run_count, 1);
      }
      for (const id of ["due-healthy", "due-huge", "due-second"]) {
        const row = byId.get(id);
        assert.equal(row?.last_run_status, "failed");
        assert.isTrue(row?.last_run_error?.includes("test launch failure") === true);
        assert.equal(row?.run_count, 1);
      }
      assert.isNull(byId.get("due-huge")?.next_run_at);
      assert.equal(byId.get("due-bad-date")?.last_run_status, "never");
      assert.equal(byId.get("due-bad-date")?.run_count, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const restartAfterInterruptedRun = (accepted: boolean, schedule: "once" | "interval" = "once") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runAt = "2026-09-09T12:00:00.000Z";
    const startedAt = "2026-09-09T12:00:01.000Z";
    yield* insertRow(
      sql,
      {
        id: "once-interrupted",
        next: runAt,
        enabled: 1,
        status: "running",
        scheduleJson:
          schedule === "once"
            ? `{"type":"once","runAt":"${runAt}"}`
            : '{"type":"interval","everyMs":3600000}',
      },
      runAt,
    );
    yield* sql`UPDATE scheduled_tasks SET last_run_at = ${startedAt} WHERE task_id = 'once-interrupted'`;
    if (accepted) {
      yield* sql`
        INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
        VALUES (${`scheduled-task:once-interrupted:${Date.parse(startedAt)}:scheduled`}, 'thread',
          'thread:once', 'thread.launch', ${startedAt}, 1, 'accepted', NULL)
      `;
    }

    yield* TestClock.setTime(Date.parse(startedAt) + 60_000);
    const launches = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          makeScheduledTaskServiceLayer({
            sql,
            decorateLaunch: (real) => ({
              ...real,
              launch: (input) =>
                Ref.update(launches, (all) => [...all, input.initialMessage?.text ?? ""]).pipe(
                  Effect.as(makeStubLaunchResult(ThreadId.make("thread:once"), input)),
                ),
            }),
          }),
        );
        yield* TestClock.adjust("6 seconds");
      }),
    );

    const [row] = yield* sql<{
      last_run_status: string;
      next_run_at: string | null;
    }>`SELECT last_run_status, next_run_at FROM scheduled_tasks WHERE task_id = 'once-interrupted'`;
    return { launches: yield* Ref.get(launches), row };
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

it.effect("a one-time run a restart interrupted before dispatch still sends its prompt", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedRun(false);
    assert.deepEqual(launches, ["Run task"]);
    assert.notEqual(row?.last_run_status, "failed");
  }),
);

it.effect("a one-time run a restart interrupted after dispatch is not sent again", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedRun(true);
    assert.deepEqual(launches, []);
    assert.equal(row?.next_run_at, null);
  }),
);

it.effect("an interval run a restart interrupted before dispatch still sends its prompt", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedRun(false, "interval");
    assert.deepEqual(launches, ["Run task"]);
    assert.notEqual(row?.last_run_status, "failed");
  }),
);

it.effect("a restart does not resend an interval run with an accepted receipt", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedRun(true, "interval");
    assert.deepEqual(launches, []);
    // The next run stays on the hourly cadence of the slot that was due.
    assert.equal(row?.next_run_at, "2026-09-09T13:00:00.000Z");
  }),
);
const restartAfterInterruptedFixedTimeRun = (options: {
  readonly accepted: boolean;
  readonly slotAlreadyCompleted?: boolean;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = (hour: number, minute: number, day: number, second = 0) =>
      DateTime.makeZonedUnsafe(
        { year: 2026, month: 9, day, hour, minute, second, millisecond: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
    const slot = at(9, 0, 9);
    const nextSlot = at(9, 0, 10);
    const startedAt = options.slotAlreadyCompleted ? at(9, 2, 9) : at(9, 0, 9, 1);
    const slotIso = DateTime.formatIso(DateTime.toUtc(slot));
    const nextSlotIso = DateTime.formatIso(DateTime.toUtc(nextSlot));
    const startedAtIso = DateTime.formatIso(DateTime.toUtc(startedAt));
    const initialRunCount = options.slotAlreadyCompleted ? 1 : 0;
    yield* insertRow(
      sql,
      {
        id: "fixed-interrupted",
        next: options.slotAlreadyCompleted ? nextSlotIso : slotIso,
        enabled: 1,
        status: "running",
        scheduleJson: '{"type":"fixed_time","timeOfDay":"09:00"}',
      },
      slotIso,
    );
    yield* sql`
      UPDATE scheduled_tasks
      SET last_run_at = ${startedAtIso}, run_count = ${initialRunCount}
      WHERE task_id = 'fixed-interrupted'
    `;
    if (options.accepted) {
      yield* sql`
        INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
        VALUES (${`scheduled-task:fixed-interrupted:${DateTime.toEpochMillis(startedAt)}:scheduled`}, 'thread',
          'thread:fixed', 'thread.launch', ${startedAtIso}, 1, 'accepted', NULL)
      `;
    }

    yield* TestClock.setTime(DateTime.toEpochMillis(startedAt) + 60_000);
    const launches = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          makeScheduledTaskServiceLayer({
            sql,
            decorateLaunch: (real) => ({
              ...real,
              launch: (input) =>
                Ref.update(launches, (all) => [...all, input.initialMessage?.text ?? ""]).pipe(
                  Effect.as(makeStubLaunchResult(ThreadId.make("thread:fixed"), input)),
                ),
            }),
          }),
        );
        yield* TestClock.adjust("6 seconds");
      }),
    );

    const [row] = yield* sql<{
      last_run_status: string;
      next_run_at: string | null;
      run_count: number;
    }>`SELECT last_run_status, next_run_at, run_count FROM scheduled_tasks WHERE task_id = 'fixed-interrupted'`;
    return { launches: yield* Ref.get(launches), row, nextSlotIso };
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

it.effect(
  "a fixed-time run a restart interrupted before dispatch still sends its prompt within the grace period",
  () =>
    Effect.gen(function* () {
      const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
        accepted: false,
      });
      assert.deepEqual(launches, ["Run task"]);
      assert.equal(row?.last_run_status, "succeeded");
      assert.equal(row?.next_run_at, nextSlotIso);
      assert.equal(row?.run_count, 1);
    }),
);

it.effect("a fixed-time run a restart interrupted after dispatch is not sent again", () =>
  Effect.gen(function* () {
    const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
      accepted: true,
    });
    assert.deepEqual(launches, []);
    assert.equal(row?.last_run_status, "failed");
    assert.equal(row?.next_run_at, nextSlotIso);
    assert.equal(row?.run_count, 1);
  }),
);

it.effect(
  "a fixed-time manual run interrupted before dispatch does not re-fire an already-completed slot",
  () =>
    Effect.gen(function* () {
      const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
        accepted: false,
        slotAlreadyCompleted: true,
      });
      assert.deepEqual(launches, []);
      assert.equal(row?.last_run_status, "failed");
      assert.equal(row?.next_run_at, nextSlotIso);
      assert.equal(row?.run_count, 2);
    }),
);

it.effect("thread cleanup notifies subscribers and a finishing run cannot recreate the task", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const threadId = ThreadId.make("thread:deleted-during-run");
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const subscribed = yield* Deferred.make<void>();
    const running = yield* Deferred.make<void>();
    const removed = yield* Deferred.make<void>();
    const layer = makeScheduledTaskServiceLayer({
      sql,
      decorateThreadManagement: (real) => ({
        ...real,
        sendToThread: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(Effect.die("test dispatch failure")),
          ),
      }),
    });
    yield* Effect.gen(function* () {
      yield* seedThread(threadId, projectId);
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:deleted-during-run"),
        title: "Check orchestration",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.subscribeList().pipe(
        Stream.runForEach(({ tasks }) => {
          const current = tasks.find((candidate) => candidate.id === task.id);
          if (current === undefined) return Deferred.succeed(removed, undefined);
          return current.lastRunStatus === "running"
            ? Deferred.succeed(running, undefined)
            : Deferred.succeed(subscribed, undefined);
        }),
        Effect.forkChild,
      );
      yield* Deferred.await(subscribed);
      const run = yield* service.runNow({ id: task.id }).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Deferred.await(running);
      const refused = yield* service.runNow({ id: task.id }).pipe(Effect.flip);
      assert.equal(refused.message, "Schedule task is already running.");
      yield* service.deleteForThread(threadId);
      yield* Deferred.await(removed);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(run);
      assert.lengthOf((yield* service.list()).tasks, 0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("deleting the thread a run opened ends that run and keeps the task", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const threadId = ThreadId.make("thread:opened-by-run");
    const modelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    } as const;
    const watchingRun = yield* Deferred.make<void>();
    const sendFirstMessage = yield* Ref.make<(messageId: MessageId) => Effect.Effect<void>>(
      () => Effect.void,
    );
    const layer = makeScheduledTaskServiceLayer({
      sql,
      decorateLaunch: (real) => ({
        ...real,
        launch: (input) =>
          Ref.get(sendFirstMessage).pipe(
            Effect.flatMap((send) => send(input.initialMessage!.messageId!)),
            Effect.as(makeStubLaunchResult(threadId, input)),
          ),
      }),
      decorateThreadManagement: (real) => ({
        ...real,
        waitForThread: (input) =>
          Deferred.succeed(watchingRun, undefined).pipe(Effect.andThen(real.waitForThread(input))),
      }),
    });
    yield* Effect.gen(function* () {
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* seedThread(threadId, projectId);
      yield* Ref.set(sendFirstMessage, (messageId) =>
        threadManagement
          .sendToThread({
            commandId: CommandId.make("command:opened-by-run:send"),
            projectId,
            threadId,
            messageId,
            text: "Triage new issues",
            attachments: [],
            modelSelection,
            createdBy: "user",
            creationSource: "web",
            mode: "auto",
          })
          .pipe(Effect.asVoid, Effect.orDie),
      );
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:opens-thread"),
        title: "Triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadMode: "new_thread",
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.runNow({ id: task.id });
      yield* Deferred.await(watchingRun);
      assert.equal(reportedScheduledRunStatus((yield* service.list()).tasks[0]!), "running");

      yield* threadManagement.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:opened-by-run:delete"),
        threadId,
      });
      // The deletion's queued cleanup, which this harness does not wire to the service.
      yield* service.deleteForThread(threadId);

      const [kept] = (yield* service.list()).tasks;
      assert.equal(kept?.id, task.id);
      assert.equal(reportedScheduledRunStatus(kept!), "failed");
      assert.equal(kept?.lastRunError, "The run was cancelled.");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { status: "failed", error: "Weekly usage limit reached", heldWarning: false },
  { status: "interrupted", error: "The run was stopped.", heldWarning: false },
  { status: "completed", error: null, heldWarning: false },
  { status: "completed", error: null, heldWarning: true },
] as const)("an accepted run that ends $status (held: $heldWarning) records it", (outcome) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const threadId = ThreadId.make("thread:quota");
    const modelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    } as const;
    const watchingRun = yield* Deferred.make<void>();

    const layer = makeScheduledTaskServiceLayer({
      sql,
      decorateThreadManagement: (real) => ({
        ...real,
        waitForThread: (input) =>
          Deferred.succeed(watchingRun, undefined).pipe(Effect.andThen(real.waitForThread(input))),
      }),
    });

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const startAt = yield* DateTime.now;
      const earlierRunId = RunId.make("run:1");

      yield* seedThread(threadId, projectId);
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:quota:run-1"),
            type: "run.created",
            threadId,
            occurredAt: startAt,
            payload: makeRun(threadId, earlierRunId, startAt, {
              ordinal: 1,
              status: "completed",
              userMessageId: MessageId.make("message:earlier"),
            }),
          },
        ],
      });

      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:quota"),
        title: "Quota bookkeeping",
        prompt: "Update the notes",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.runNow({ id: task.id });
      yield* Deferred.await(watchingRun);

      const records = yield* threadManagement.getThreadRecords(threadId, ["runs", "messages"]);
      const taskMessage = records.messages.find((message) => message.scheduledTaskId === task.id)!;
      const trackedRun = records.runs.find((run) => run.id === taskMessage.runId)!;

      assert.isTrue((yield* service.list()).tasks[0]?.lastRunInProgress);

      if (outcome.heldWarning) {
        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'failed',
          last_run_error = 'A previous occurrence is held in the thread queue. Resume or remove it to run this task again.'
          WHERE task_id = ${task.id}`;
      }

      const finishAt = yield* DateTime.now;
      if (outcome.status === "failed") {
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:quota:error-item"),
              type: "turn-item.updated",
              threadId,
              occurredAt: finishAt,
              payload: {
                id: TurnItemId.make("turn-item:quota:error"),
                threadId,
                runId: trackedRun.id,
                nodeId: trackedRun.rootNodeId!,
                providerThreadId: trackedRun.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 99,
                status: "failed",
                title: null,
                startedAt: finishAt,
                completedAt: finishAt,
                updatedAt: finishAt,
                type: "error",
                failure: {
                  class: "usage_limit",
                  message: "Weekly usage limit reached",
                  code: null,
                  retryable: true,
                },
              },
            },
            {
              id: EventId.make("seed:quota:failed-run"),
              type: "run.updated",
              threadId,
              occurredAt: finishAt,
              payload: { ...trackedRun, status: "failed", completedAt: finishAt },
            },
          ],
        });
      } else {
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:quota:terminal-run"),
              type: "run.updated",
              threadId,
              occurredAt: finishAt,
              payload: { ...trackedRun, status: outcome.status, completedAt: finishAt },
            },
          ],
        });
      }

      const finalTask = Option.getOrUndefined(
        yield* service.subscribeList().pipe(
          Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
          Stream.filter(
            (current) =>
              current?.lastRunError === outcome.error && current.lastRunInProgress !== true,
          ),
          Stream.runHead,
        ),
      );
      assert.equal(finalTask?.lastRunError, outcome.error);
      assert.equal(finalTask?.runCount, 1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a one-time task is removed once its turn completes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const threadId = ThreadId.make("thread:once");
    const layer = makeScheduledTaskServiceLayer({ sql });
    const spanNames: Array<string> = [];
    const tracer = Tracer.make({
      span: (options) => {
        spanNames.push(options.name);
        return new Tracer.NativeSpan(options);
      },
    });
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* seedThread(threadId, projectId);
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:once"),
        title: "Release notes",
        prompt: "Draft the release notes",
        enabled: true,
        schedule: { type: "once", runAt: "2026-11-01T07:01:00.000Z" },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const dispatched = service.subscribeList().pipe(
        Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
        Stream.filter((current) => current?.lastRunStatus === "succeeded"),
        Stream.runHead,
      );
      const removed = service.subscribeList().pipe(
        Stream.filter(({ tasks }) => tasks.every((candidate) => candidate.id !== task.id)),
        Stream.runHead,
      );
      const recorded = yield* Effect.forkChild(dispatched);
      const gone = yield* Effect.forkChild(removed);
      yield* TestClock.adjust("2 minutes");
      // The dispatch alone keeps it: the turn can still fail.
      assert.isNull(Option.getOrThrow(yield* Fiber.join(recorded))?.nextRunAt);
      const { runs } = yield* threadManagement.getThreadRecords(threadId, ["runs"]);
      const run = runs[0]!;
      const completedAt = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:once:completed"),
            type: "run.updated",
            threadId,
            occurredAt: completedAt,
            payload: { ...run, status: "completed", completedAt },
          },
        ],
      });
      yield* Fiber.join(gone);
      assert.lengthOf((yield* service.list()).tasks, 0);
    }).pipe(Effect.provide(layer), Effect.withTracer(tracer));
    assert.isTrue(spanNames.includes("ScheduledTaskService.runTask"));
    assert.isFalse(spanNames.includes("ScheduledTaskService.recordRunOutcome"));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a one-time run whose worktree fetch cannot reach the remote is tried again", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    const sql = yield* SqlClient.SqlClient;
    const fs = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const repo = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-sched-" }));
    for (const args of [
      ["init", "-b", "main"],
      ["config", "user.email", "schedule@example.test"],
      ["config", "user.name", "Schedule"],
      ["commit", "--allow-empty", "-m", "initial"],
      ["remote", "add", "origin", "http://127.0.0.1:0/x.git"],
      ["config", "remote.origin.proxy", ""],
      ["update-ref", "refs/remotes/origin/main", "HEAD"],
    ]) {
      yield* git.execute({ operation: "schedule-test", cwd: repo, args });
    }
    yield* Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const project = yield* projects.create({
        commandId: CommandId.make("command:project"),
        projectId: ProjectId.make("project:unreachable-remote"),
        title: "Unreachable remote",
        workspaceRoot: repo,
      });
      const { task } = yield* service.upsert({
        title: "Release notes",
        prompt: "Draft the release notes",
        enabled: true,
        schedule: { type: "once", runAt: "2026-11-01T07:01:00.000Z" },
        projectId: project.id,
        workspaceStrategy: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const failed = yield* service.subscribeList().pipe(
        Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
        Stream.filter((current) => current?.lastRunStatus === "failed"),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 minute");
      const current = Option.getOrThrow(yield* Fiber.join(failed));
      assert.include(current?.lastRunError ?? "", "Git could not reach the remote");
      assert.isNotNull(current?.nextRunAt);
    }).pipe(
      Effect.provide(
        makeScheduledTaskServiceLayer({
          sql,
          // Advancing the scheduler clock through retry delays can also fire
          // Git's idle timeout before the real subprocess reports connection refusal.
          decorateLaunch: (real) => ({
            ...real,
            launch: (input) =>
              real
                .launch(input)
                .pipe(Effect.provideService(Clock.Clock, Clock.Clock.defaultValue())),
          }),
        }),
      ),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest("/repo", { prefix: "t3-sched-git-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.merge(SqlitePersistence.layerMemory),
      ),
    ),
  ),
);

it.effect.each([
  { name: "prepares the same run again", next: "wait" },
  { name: "is dropped by a save", next: "save" },
  { name: "is dropped once the thread's own Retry prepares the run", next: "retry" },
  { name: "is dropped with the thread", next: "delete" },
  { name: "launches nothing when the thread's own Retry wins as it comes due", next: "race" },
] as const)("a one-time run's retry after an unreachable remote $name", ({ next }) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const threadId = ThreadId.make("thread:unreachable");
    const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const launches = yield* Ref.make(0);
    const retries = yield* Ref.make<ReadonlyArray<RunId>>([]);
    const sendFirstMessage = yield* Ref.make<(messageId: MessageId) => Effect.Effect<void>>(
      () => Effect.void,
    );
    const prepareAgain = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const duringOriginRead = yield* Ref.make<Effect.Effect<unknown>>(Effect.void);
    const layer = makeScheduledTaskServiceLayer({
      sql,
      decorateLaunch: (real) => ({
        ...real,
        launch: (input) =>
          Ref.update(launches, (count) => count + 1).pipe(
            Effect.andThen(Ref.get(sendFirstMessage)),
            Effect.flatMap((send) => send(input.initialMessage!.messageId!)),
            Effect.as(makeStubLaunchResult(threadId, input)),
          ),
        retryPreparation: (input) =>
          Ref.update(retries, (runIds) => [...runIds, input.runId]).pipe(
            Effect.andThen(Ref.get(prepareAgain)),
            Effect.flatten,
            Effect.as({ sequence: 0, storedEvents: [] }),
          ),
      }),
    }).pipe(
      Layer.provide(
        Layer.succeed(
          ScheduledTaskService.ScheduledTaskWebhookOrigin,
          Ref.get(duringOriginRead).pipe(Effect.flatten, Effect.as({ relayHookBaseUrl: null })),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* seedThread(threadId, projectId);
      yield* Ref.set(sendFirstMessage, (messageId) =>
        threadManagement
          .sendToThread({
            commandId: CommandId.make("command:unreachable:send"),
            projectId,
            threadId,
            messageId,
            text: "Draft the release notes",
            attachments: [],
            modelSelection,
            createdBy: "user",
            creationSource: "web",
            mode: "auto",
          })
          .pipe(Effect.asVoid, Effect.orDie),
      );
      const input = {
        id: ScheduledTaskId.make("task:unreachable"),
        title: "Release notes",
        prompt: "Draft the release notes",
        enabled: true,
        schedule: { type: "once", runAt: "2026-11-01T07:01:00.000Z" },
        projectId,
        threadMode: "new_thread",
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      } satisfies ScheduledTaskUpsertInput;
      const { task } = yield* service.upsert(input);
      const taskWhen = (matches: (status: string, nextRunAt: string | null) => boolean) =>
        service.subscribeList().pipe(
          Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
          Stream.filter(
            (current) => current !== undefined && matches(current.lastRunStatus, current.nextRunAt),
          ),
          Stream.runHead,
          Effect.forkChild,
        );
      const dispatched = yield* taskWhen((status) => status === "succeeded");
      yield* TestClock.adjust("2 minutes");
      yield* Fiber.join(dispatched);
      const { runs } = yield* threadManagement.getThreadRecords(threadId, ["runs"]);
      const run = runs[0]!;
      const setRunStatus = (status: "failed" | "preparing" | "completed") =>
        Effect.gen(function* () {
          const at = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`seed:unreachable:${status}:${DateTime.toEpochMillis(at)}`),
                type: "run.updated",
                threadId,
                occurredAt: at,
                payload: { ...run, status, completedAt: status === "preparing" ? null : at },
              },
            ],
          });
        });
      yield* Ref.set(prepareAgain, setRunStatus("preparing").pipe(Effect.orDie));
      const failedAt = yield* DateTime.now;
      const waiting = yield* taskWhen(
        (status, nextRunAt) => status === "failed" && nextRunAt !== null,
      );
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:unreachable:error-item"),
            type: "turn-item.updated",
            threadId,
            occurredAt: failedAt,
            payload: {
              id: TurnItemId.make("turn-item:unreachable:error"),
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId!,
              providerThreadId: run.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 99,
              status: "failed",
              title: "Workspace preparation failed",
              startedAt: failedAt,
              completedAt: failedAt,
              updatedAt: failedAt,
              type: "error",
              failure: {
                class: "validation_error",
                message:
                  "Workspace preparation failed during provision worktree: git fetch origin failed",
                code: ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
                retryable: true,
              },
            },
          },
        ],
      });
      yield* setRunStatus("failed");
      const armed = Option.getOrThrow(yield* Fiber.join(waiting));
      assert.isAbove(Date.parse(armed!.nextRunAt!), DateTime.toEpochMillis(failedAt));

      if (next === "wait") {
        const retried = yield* taskWhen(
          (status, nextRunAt) => status === "succeeded" && nextRunAt === null,
        );
        const removed = yield* service.subscribeList().pipe(
          Stream.filter(({ tasks }) => tasks.length === 0),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* TestClock.adjust("2 minutes");
        yield* Fiber.join(retried);
        assert.deepEqual(yield* Ref.get(retries), [run.id]);
        // The retried run is still the task's run: finishing it uses the task up.
        yield* setRunStatus("completed");
        yield* Fiber.join(removed);
      } else if (next === "race") {
        // The scheduler has read the due row and reads the origin before it claims the retry.
        const dueAt = Date.parse(armed!.nextRunAt!);
        yield* Ref.set(
          duringOriginRead,
          Effect.gen(function* () {
            if ((yield* Clock.currentTimeMillis) < dueAt) return;
            yield* Ref.set(duringOriginRead, Effect.void);
            yield* setRunStatus("preparing").pipe(Effect.orDie);
            yield* service.subscribeList().pipe(
              Stream.filter(({ tasks }) => tasks[0]?.nextRunAt === null),
              Stream.runHead,
              Effect.orDie,
            );
          }),
        );
        yield* TestClock.adjust("2 minutes");
        assert.deepEqual(yield* Ref.get(retries), []);
        const [current] = (yield* service.list()).tasks;
        assert.equal(current?.lastRunStatus, "succeeded");
        assert.isNull(current?.nextRunAt);
      } else {
        const dropped = yield* taskWhen((_, nextRunAt) => nextRunAt === null);
        if (next === "save") yield* service.upsert({ ...input, prompt: "Draft the changelog" });
        if (next === "retry") yield* setRunStatus("preparing");
        if (next === "delete") yield* service.deleteForThread(threadId);
        const current = Option.getOrThrow(yield* Fiber.join(dropped));
        assert.equal(current?.lastRunStatus, next === "retry" ? "succeeded" : "failed");
        yield* TestClock.adjust("2 hours");
        assert.deepEqual(yield* Ref.get(retries), []);
        assert.isNull((yield* service.list()).tasks[0]?.nextRunAt);
      }
      assert.equal(yield* Ref.get(launches), 1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a fresh-session task launches one thread, then starts each later run fresh in it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const launches = yield* Ref.make(0);
    const sends = yield* Ref.make<Array<{ threadId: ThreadId; freshContext?: boolean }>>([]);
    const launched = ThreadId.make("thread:fresh-session-task");
    const seedLaunched = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const layer = makeScheduledTaskServiceLayer({
      sql,
      scheduler: { register: () => Effect.void },
      decorateLaunch: (real) => ({
        ...real,
        launch: (input) =>
          Ref.update(launches, (n) => n + 1).pipe(
            Effect.andThen(Effect.flatten(Ref.get(seedLaunched))),
            Effect.as(makeStubLaunchResult(launched, input)),
          ),
      }),
      decorateThreadManagement: (real) => ({
        ...real,
        sendToThread: (input) =>
          Ref.update(sends, (all) => [
            ...all,
            {
              threadId: input.threadId,
              ...(input.freshContext === undefined ? {} : { freshContext: input.freshContext }),
            },
          ]).pipe(Effect.andThen(real.sendToThread(input))),
      }),
    });
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      yield* Ref.set(
        seedLaunched,
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("seed:fresh-session:launched"),
                type: "thread.created",
                threadId: launched,
                occurredAt: now,
                payload: makeThread(launched, now, { projectId }),
              },
            ],
          });
        }).pipe(Effect.orDie),
      );
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input = {
        id: ScheduledTaskId.make("task:fresh-session"),
        title: "Triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      } as const;
      yield* service.upsert({ ...input, threadMode: "fresh_session" });

      assert.equal((yield* service.runNow({ id: input.id })).threadId, launched);
      // A form opened before the first run saves no thread; the binding stays.
      const { task } = yield* service.upsert({
        ...input,
        threadId: null,
        threadMode: "fresh_session",
      });
      assert.equal(task.threadId, launched);
      assert.equal(task.threadMode, "fresh_session");
      // A client that predates thread modes sends neither; both stay.
      const legacy = yield* service.upsert({ ...input, threadId: null });
      assert.equal(legacy.task.threadId, launched);
      assert.equal(legacy.task.threadMode, "fresh_session");
      yield* service.runNow({ id: input.id });

      assert.equal(yield* Ref.get(launches), 1);
      assert.deepEqual(yield* Ref.get(sends), [{ threadId: launched, freshContext: true }]);
      // Its thread stays in the old project, so moving the task leaves it for a new one.
      const moved = yield* service.upsert({
        ...input,
        projectId: ProjectId.make("project:moved"),
        threadId: launched,
      });
      assert.equal(moved.task.threadId, null);
      assert.equal(moved.task.threadMode, "fresh_session");
      const unbound = yield* service.upsert({ ...input, threadMode: "new_thread" });
      assert.equal(unbound.task.threadId, null);
      // Clearing the thread keeps the mode, so the next run starts a thread for later runs.
      yield* service.upsert({ ...input, threadId: launched, threadMode: "continue" });
      const cleared = yield* service.upsert({
        ...input,
        threadId: null,
        unbindThread: true,
        threadMode: "continue",
      });
      assert.equal(cleared.task.threadId, null);
      assert.equal(cleared.task.threadMode, "continue");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a launch that fails because the project is gone records that reason", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const layer = makeScheduledTaskServiceLayer({
      sql,
      scheduler: { register: () => Effect.void },
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const id = ScheduledTaskId.make("task:orphaned");
      yield* service.upsert({
        id,
        title: "Nightly triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:removed"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        threadMode: "new_thread",
      } as const);
      const { task } = yield* service.runNow({ id });

      assert.equal(task.lastRunStatus, "failed");
      assert.equal(task.lastRunError, "Project not found.");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { state: "departed", retarget: false, enabled: false },
  { state: "departing", retarget: false, enabled: true },
  { state: "departed", retarget: true, enabled: true },
] as const)(
  "a run refused because its thread is $state (retargeted mid-run: $retarget) leaves the task enabled: $enabled",
  (move) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:test");
      const movedThreadId = ThreadId.make("thread:moved");
      const hereThreadId = ThreadId.make("thread:here");
      const sending = yield* Deferred.make<void>();
      const retargeted = yield* Deferred.make<void>();
      const layer = makeScheduledTaskServiceLayer({
        sql,
        scheduler: { register: () => Effect.void },
        decorateThreadManagement: (real) => ({
          ...real,
          sendToThread: (input) =>
            (move.retarget
              ? Deferred.succeed(sending, undefined).pipe(
                  Effect.andThen(Deferred.await(retargeted)),
                )
              : Effect.void
            ).pipe(
              Effect.andThen(
                Effect.fail(
                  new Orchestrator.OrchestratorThreadMovedError({
                    commandId: input.commandId,
                    threadId: input.threadId,
                    label: "Work laptop",
                    state: move.state,
                  }),
                ),
              ),
            ),
        }),
      });
      yield* Effect.gen(function* () {
        yield* seedThread(movedThreadId, projectId);
        yield* seedThread(hereThreadId, projectId);
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const input = {
          id: ScheduledTaskId.make("task:moved"),
          title: "Claim credits",
          prompt: "Claim the emailed credits",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId,
          threadId: movedThreadId,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        } as const;
        const { task } = yield* service.upsert(input);
        const run = yield* service.runNow({ id: task.id }).pipe(Effect.forkChild);
        if (move.retarget) {
          yield* Deferred.await(sending);
          yield* service.upsert({ ...input, threadId: hereThreadId });
          yield* Deferred.succeed(retargeted, undefined);
        }
        yield* Fiber.join(run);

        const [stored] = (yield* service.list()).tasks;
        assert.equal(stored?.lastRunStatus, "failed");
        assert.match(stored?.lastRunError ?? "", /Work laptop/);
        assert.equal(stored?.threadId, move.retarget ? "thread:here" : "thread:moved");
        assert.equal(stored?.enabled, move.enabled);
        assert.equal(stored?.nextRunAt === null, !move.enabled);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("refuses saving an enabled task above the policy ceiling", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const boundThreadId = ThreadId.make("thread:bound");
    const layer = makeScheduledTaskServiceLayer({
      sql,
      policy: {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { maxRuntimeMode: "auto-accept-edits" },
      },
    });
    yield* Effect.gen(function* () {
      yield* seedThread(boundThreadId, projectId);
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const save = (enabled: boolean) =>
        service.upsert({
          id: ScheduledTaskId.make("task:above-ceiling"),
          title: "Nightly",
          prompt: "Check progress",
          enabled,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });
      const refused = yield* save(true).pipe(Effect.flip);
      assert.equal(refused.message, "Example Corp limits threads to Auto-accept edits.");
      assert.lengthOf((yield* service.list()).tasks, 0);
      // A disabled task does not run, so it can still be saved.
      yield* save(false);
      assert.lengthOf((yield* service.list()).tasks, 1);
      // Nor can it be switched back on while its mode is above the ceiling.
      const reenabled = yield* service
        .setEnabled({ id: ScheduledTaskId.make("task:above-ceiling"), enabled: true })
        .pipe(Effect.flip);
      assert.equal(reenabled.message, "Example Corp limits threads to Auto-accept edits.");
      // A task bound to a thread runs in that thread's mode, so its own is not checked.
      const bound = {
        id: ScheduledTaskId.make("task:bound"),
        title: "Follow up",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      } as const;
      yield* service.upsert({ ...bound, threadId: boundThreadId });
      // Nor when an edit omits the thread it stays bound to.
      yield* service.upsert(bound);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("checks a task's destination thread only when the destination changes", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const project = ProjectId.make("project:test");
    const otherProject = ProjectId.make("project:other");
    const destination = ThreadId.make("thread:destination");
    const archivedAt = DateTime.makeUnsafe("2026-11-05T00:00:00.000Z");
    const consumed = yield* Ref.make(0);
    const layer = makeScheduledTaskServiceLayer({
      sql,
      decorateSecretRequests: (real) => ({
        ...real,
        consume: (ref) =>
          Ref.update(consumed, (count) => count + 1).pipe(Effect.andThen(real.consume(ref))),
      }),
    });
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      yield* seedThread(destination, project);
      yield* seedThread(ThreadId.make("thread:archived"), project, { archivedAt });
      yield* seedThread(ThreadId.make("thread:deleted"), project, { deletedAt: archivedAt });
      yield* seedThread(ThreadId.make("thread:other-project"), otherProject);
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const id = ScheduledTaskId.make("task:destination");
      const save = (
        threadId: ThreadId,
        schedule: ScheduledTaskUpsertInput["schedule"] = { type: "interval", everyMs: 60_000 },
      ) =>
        service.upsert({
          id,
          title: "Follow up",
          prompt: "Check progress",
          enabled: true,
          schedule,
          projectId: project,
          threadId,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });

      for (const [threadId, message] of [
        ["thread:missing", "That thread no longer exists."],
        ["thread:deleted", "That thread no longer exists."],
        ["thread:archived", "That thread is archived. Unarchive it or pick another destination."],
        ["thread:other-project", "That thread belongs to a different project."],
      ] as const) {
        const refused = yield* save(ThreadId.make(threadId)).pipe(Effect.flip);
        assert.equal(refused.message, message);
      }
      assert.lengthOf((yield* service.list()).tasks, 0);

      // A rejected save must not burn a one-shot secret.
      yield* save(ThreadId.make("thread:missing"), {
        type: "webhook",
        signature: {
          header: "x-signature",
          encoding: "hex",
          prefix: "",
          secretRef: SecretRef.make("secret-ref:00000000000000000000000000000001"),
        },
      }).pipe(Effect.flip);
      assert.equal(yield* Ref.get(consumed), 0);

      yield* save(destination);
      // A task whose thread was archived later stays editable.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:destination:archived"),
            type: "thread.archived",
            threadId: destination,
            occurredAt: archivedAt,
            payload: makeThread(destination, archivedAt, { projectId: project, archivedAt }),
          },
        ],
      });
      assert.equal((yield* save(destination)).task.threadId, destination);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a task paused while the scheduler checks for a queued run does not start", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const dueWork = yield* Ref.make<Effect.Effect<void> | null>(null);
    const lookupStarted = yield* Deferred.make<void>();
    const releaseLookup = yield* Deferred.make<void>();
    const runTaskFinished = yield* Deferred.make<void>();
    const sends = yield* Ref.make(0);
    const threadId = ThreadId.make("thread:paused-during-lookup");
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (span.name === "ScheduledTaskService.runTask") {
            Deferred.doneUnsafe(runTaskFinished, Effect.void);
          }
        };
        return span;
      },
    });
    const layer = makeScheduledTaskServiceLayer({
      sql,
      scheduler: {
        register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
          name === "scheduled-tasks"
            ? Effect.context<R>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(dueWork, work.pipe(Effect.orDie, Effect.provideContext(context))),
                ),
              )
            : Effect.void,
      },
      decorateThreadManagement: (real) => ({
        ...real,
        getThreadRecords: (id, fields, filter) =>
          Deferred.succeed(lookupStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseLookup)),
            Effect.andThen(real.getThreadRecords(id, fields, filter)),
          ),
        sendToThread: (input) =>
          Ref.update(sends, (n) => n + 1).pipe(Effect.andThen(real.sendToThread(input))),
      }),
    });
    yield* Effect.gen(function* () {
      yield* seedThread(threadId, projectId);
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:paused-during-lookup"),
        title: "Check progress",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* TestClock.adjust("61 seconds");
      const work = yield* Ref.get(dueWork);
      assert.isNotNull(work);
      yield* work!;
      yield* Deferred.await(lookupStarted);

      const paused = yield* service.setEnabled({ id: task.id, enabled: false });
      assert.isFalse(paused.task.enabled);
      assert.equal(paused.task.lastRunStatus, "never");

      yield* Deferred.succeed(releaseLookup, undefined);
      yield* Deferred.await(runTaskFinished);
      assert.equal(yield* Ref.get(sends), 0);
      const after = (yield* service.list()).tasks.find((candidate) => candidate.id === task.id);
      assert.isFalse(after?.enabled);
      assert.equal(after?.lastRunStatus, "never");
    }).pipe(Effect.provide(layer), Effect.withTracer(tracer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "persists tagIds and activates manual scratch tags for repo-less scheduled tasks without tagging repo-bound tasks",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const scratchProjectId = ProjectId.make("project:scratch-scheduled-tags");
      const repoProjectId = ProjectId.make("project:repo-scheduled-tags");
      const dcimTagId = TagId.make("tag-dcim");
      const webTagId = TagId.make("tag-web");
      const launchedInputs: Array<{
        readonly projectId: ProjectId;
        readonly scratchTags?: {
          readonly tagIds: ReadonlyArray<TagId>;
          readonly source: "auto" | "manual";
          readonly updatedAt: IsoDateTime;
        };
      }> = [];

      const makeLayer = () =>
        makeScheduledTaskServiceLayer({
          sql,
          decorateManagedFolders: (real) => ({
            ...real,
            isScratchProject: (id) => Effect.succeed(id === scratchProjectId),
          }),
          decorateLaunch: (real) => ({
            ...real,
            isNonGitProject: (id) => Effect.succeed(id === scratchProjectId),
            launch: (input) =>
              Effect.sync(() => {
                launchedInputs.push({
                  projectId: input.projectId,
                  ...(input.scratchTags === undefined ? {} : { scratchTags: input.scratchTags }),
                });
                return makeStubLaunchResult(
                  ThreadId.make(`thread:launched:${launchedInputs.length}`),
                  input,
                );
              }),
          }),
        });

      const taskId = ScheduledTaskId.make("task:scratch-with-tags");
      const repoTaskId = ScheduledTaskId.make("task:repo-with-tags");

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const saved = yield* service.upsert({
          id: taskId,
          title: "Scratch DCIM report",
          prompt: "Check DCIM alarms",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: scratchProjectId,
          tagIds: [dcimTagId, webTagId, dcimTagId],
          threadMode: "new_thread",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        assert.deepEqual(saved.task.tagIds, [dcimTagId, webTagId]);

        // Omitting tagIds on a subsequent edit keeps the persisted tags.
        const edited = yield* service.upsert({
          id: taskId,
          title: "Scratch DCIM report v2",
          prompt: "Check DCIM alarms",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: scratchProjectId,
          threadMode: "new_thread",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        assert.deepEqual(edited.task.tagIds, [dcimTagId, webTagId]);

        yield* service.upsert({
          id: repoTaskId,
          title: "Repo task",
          prompt: "Check repo",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: repoProjectId,
          tagIds: [dcimTagId],
          threadMode: "new_thread",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });
      }).pipe(Effect.provide(makeLayer()));

      // Reload service against the same SQLite DB to verify persistence across restarts.
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const reloaded = yield* service.find(taskId);
        assert.deepEqual(reloaded?.tagIds, [dcimTagId, webTagId]);

        yield* service.runNow({ id: taskId });
        yield* service.runNow({ id: repoTaskId });

        assert.equal(launchedInputs.length, 2);
        assert.equal(launchedInputs[0]?.projectId, scratchProjectId);
        assert.equal(launchedInputs[0]?.scratchTags?.source, "manual");
        assert.deepEqual(launchedInputs[0]?.scratchTags?.tagIds, [dcimTagId, webTagId]);
        // Repository-bound tasks inherit tags from their repository instead of scratchTags.
        assert.equal(launchedInputs[1]?.projectId, repoProjectId);
        assert.isUndefined(launchedInputs[1]?.scratchTags);

        // Verify the scratch task's execution thread activates #dcim-scoped managed skills.
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sched-skill-" });
        const envId = EnvironmentId.make("env-local");
        const skillId = SkillId.make("dcim-alert-check");
        const digest = "digest-dcim-1";
        const versionDir = path.join(stateDir, "skills", "versions", skillId, digest);
        yield* fs.makeDirectory(versionDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(versionDir, "SKILL.md"),
          "---\nname: dcim-alert-check\ndescription: DCIM checks\n---\nRun checks.\n",
        );
        const now = yield* DateTime.now;
        const nowIso = IsoDateTime.make(DateTime.formatIso(now));
        const clock = { physicalMs: 1_700_000_000_000, logical: 0, environmentId: envId };
        const evaluated = yield* evaluateManagedSkillsForSession({
          environmentId: envId,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerKind: ProviderDriverKind.make("codex"),
          thread: makeThread(ThreadId.make("thread:sched-exec"), now, {
            projectId: scratchProjectId,
            scratchTags: launchedInputs[0]!.scratchTags,
          }),
          settings: DEFAULT_SERVER_SETTINGS,
          syncedState: {
            environmentId: envId,
            definitions: [
              {
                id: skillId,
                createdAt: nowIso,
                createdByEnvironmentId: envId,
                meta: {
                  value: {
                    name: "dcim-alert-check",
                    description: "DCIM checks",
                    source: {
                      kind: "local",
                      sourceId: "local",
                      locator: "/tmp/dcim",
                      requestedSkill: "dcim-alert-check",
                    },
                    policy: "manual",
                  },
                  clock,
                },
                desiredRelease: {
                  value: {
                    digest,
                    changeKind: "manual",
                    updatedByEnvironmentId: envId,
                  },
                  clock,
                },
                propagation: {
                  value: { mode: "local-only", originEnvironmentId: envId },
                  clock,
                },
                scope: {
                  value: {
                    environments: { mode: "all" },
                    tags: { mode: "selected", ids: [dcimTagId] },
                  },
                  clock,
                },
                deleted: { value: null, clock },
              },
            ],
            installations: [
              {
                skillId,
                environmentId: envId,
                installedDigest: digest,
                actualDigest: digest,
                availableUpstreamDigest: null,
                status: "installed",
                failureReason: null,
                failureDetail: null,
                localVersions: [digest],
                cliExports: [],
                lastSyncedAt: nowIso,
              },
            ],
            releases: [
              {
                skillId,
                digest,
                createdAt: nowIso,
                declaredName: "dcim-alert-check",
                description: "DCIM checks",
                capabilities: {
                  hasScripts: false,
                  hasReferences: false,
                  hasHooks: false,
                  disableModelInvocation: false,
                  userInvocable: true,
                  nativeFeaturesRequired: [],
                },
                fileCount: 1,
                totalBytes: 64,
              },
            ],
          },
          tagSnapshot: {
            tags: [
              {
                id: dcimTagId,
                name: "dcim",
                normalizedName: "dcim",
                color: "blue",
                sortOrder: 0,
                pinnedAt: null,
                createdAt: nowIso,
                updatedAt: nowIso,
                updatedByEnvironmentId: envId,
                deletedAt: null,
                mergedIntoTagId: null,
              },
            ],
            repositoryTags: [],
          },
          stateDir,
          isScratch: true,
          fileSystem: fs,
          path,
        });
        assert.deepEqual(evaluated.previewPlan.activeTagIds, [dcimTagId]);
        assert.deepEqual(
          evaluated.previewPlan.enabledManaged.map((entry) => entry.skillId),
          [skillId],
        );

        // Clearing tagIds with an empty array removes stored tags.
        const cleared = yield* service.upsert({
          id: taskId,
          title: "Scratch DCIM report v3",
          prompt: "Check DCIM alarms",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: scratchProjectId,
          tagIds: [],
          threadMode: "new_thread",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        assert.isUndefined(cleared.task.tagIds);
      }).pipe(Effect.provide(Layer.merge(makeLayer(), NodeServices.layer)));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "filters deleted tags, clears bound scratch thread tags when tagIds is emptied, and keeps non-git non-scratch folders untagged",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const envId = EnvironmentId.make("env-sched-tags-lifecycle");
      const tagService = yield* TagService.TagService.pipe(
        Effect.provide(
          TagService.layer.pipe(
            Layer.provide(TagStore.layer),
            Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
            Layer.provide(
              Layer.succeed(ServerEnvironment.ServerEnvironment, {
                getEnvironmentId: Effect.succeed(envId),
                getDescriptor: Effect.succeed({
                  environmentId: envId,
                  label: "Scheduled Task Test",
                  platform: { os: "darwin" as const, arch: "arm64" as const },
                  serverVersion: "0.0.0-test",
                  capabilities: {
                    repositoryIdentity: true,
                    threadTerminalCleanup: true,
                  },
                }),
              }),
            ),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );

      const validTagId = TagId.make("tag-valid");
      const deletedBeforeUpsertId = TagId.make("tag-deleted-before");
      const deletedAfterUpsertId = TagId.make("tag-deleted-after");
      yield* tagService.create({ id: validTagId, name: TagName.make("valid"), color: "blue" });
      yield* tagService.create({
        id: deletedBeforeUpsertId,
        name: TagName.make("deleted-before"),
        color: "amber",
      });
      yield* tagService.create({
        id: deletedAfterUpsertId,
        name: TagName.make("deleted-after"),
        color: "rose",
      });
      yield* tagService.delete({ id: deletedBeforeUpsertId });

      const scratchProjectId = ProjectId.make("project:scratch-bound-tags");
      const nonGitFolderProjectId = ProjectId.make("project:plain-folder-non-scratch");
      const boundThreadId = ThreadId.make("thread:bound-scratch-task");
      const dispatchedScratchTagCommands: Array<{
        readonly threadId: ThreadId;
        readonly tagIds: ReadonlyArray<TagId>;
        readonly source: "auto" | "manual";
      }> = [];
      const launchedNonGitScratchTags: Array<unknown> = [];

      const layer = makeScheduledTaskServiceLayer({
        sql,
        tagService,
        decorateManagedFolders: (real) => ({
          ...real,
          isScratchProject: (id) => Effect.succeed(id === scratchProjectId),
        }),
        decorateLaunch: (real) => ({
          ...real,
          isNonGitProject: (id) =>
            Effect.succeed(id === scratchProjectId || id === nonGitFolderProjectId),
          launch: (input) =>
            Effect.sync(() => {
              if (input.projectId === nonGitFolderProjectId) {
                launchedNonGitScratchTags.push(input.scratchTags);
              }
              return makeStubLaunchResult(
                input.projectId === scratchProjectId
                  ? boundThreadId
                  : ThreadId.make("thread:plain-folder"),
                input,
              );
            }),
        }),
        decorateThreadManagement: (real) => ({
          ...real,
          dispatch: (command) => {
            if (command.type === "thread.setScratchTags") {
              dispatchedScratchTagCommands.push({
                threadId: command.threadId,
                tagIds: command.tagIds,
                source: command.source,
              });
              return Effect.succeed({ sequence: 1, storedEvents: [] });
            }
            return real.dispatch(command);
          },
        }),
      });

      yield* Effect.gen(function* () {
        yield* seedThread(boundThreadId, scratchProjectId);
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const boundTaskId = ScheduledTaskId.make("task:bound-scratch-tags");
        const plainFolderTaskId = ScheduledTaskId.make("task:plain-folder-tags");

        // 1. Upsert filters out already-deleted tags while keeping active ones.
        const created = yield* service.upsert({
          id: boundTaskId,
          title: "Bound scratch task",
          prompt: "Check alerts",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: scratchProjectId,
          threadId: boundThreadId,
          tagIds: [validTagId, deletedBeforeUpsertId, deletedAfterUpsertId],
          threadMode: "continue",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        assert.deepEqual(created.task.tagIds, [deletedAfterUpsertId, validTagId].toSorted());

        // 2. Delete one tag AFTER upsert, before firing -> runNow filters it out so validTagId is still applied!
        yield* tagService.delete({ id: deletedAfterUpsertId });
        yield* service.runNow({ id: boundTaskId });
        assert.equal(dispatchedScratchTagCommands.length, 1);
        assert.deepEqual(dispatchedScratchTagCommands[0], {
          threadId: boundThreadId,
          tagIds: [validTagId],
          source: "manual",
        });

        // 3. Clear tagIds to [] on the bound scratch task -> runNow MUST dispatch thread.setScratchTags([]).
        const cleared = yield* service.upsert({
          id: boundTaskId,
          title: "Bound scratch task cleared",
          prompt: "Check alerts",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: scratchProjectId,
          threadId: boundThreadId,
          tagIds: [],
          threadMode: "continue",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        assert.isUndefined(cleared.task.tagIds);

        yield* service.runNow({ id: boundTaskId });
        assert.equal(dispatchedScratchTagCommands.length, 2);
        assert.deepEqual(dispatchedScratchTagCommands[1], {
          threadId: boundThreadId,
          tagIds: [],
          source: "manual",
        });

        // 4. Non-git non-scratch plain folder gets NO scratchTags (aligned with Orchestrator).
        yield* service.upsert({
          id: plainFolderTaskId,
          title: "Plain folder task",
          prompt: "Inspect notes",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: nonGitFolderProjectId,
          tagIds: [validTagId],
          threadMode: "new_thread",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        yield* service.runNow({ id: plainFolderTaskId });
        assert.deepEqual(launchedNonGitScratchTags, [undefined]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "preserves or clears agentRef on upsert and locks cross-machine agent pools to the local candidate",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const localEnvId = EnvironmentId.make("env-local");
      const remoteEnvId = EnvironmentId.make("env-remote");
      const agentId = AgentId.make("agent-cross-machine");
      const codex = ProviderInstanceId.make("codex");
      const launchedSelections: Array<{ readonly instanceId: string; readonly model: string }> = [];

      const baseLayer = makeScheduledTaskServiceLayer({
        sql,
        decorateLaunch: (real) => ({
          ...real,
          isNonGitProject: () => Effect.succeed(false),
          launch: (input) =>
            Effect.sync(() => {
              launchedSelections.push({
                instanceId: input.modelSelection.instanceId,
                model: input.modelSelection.model,
              });
              return makeStubLaunchResult(ThreadId.make("thread:agent-local"), input);
            }),
        }),
      });
      const envLayer = Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(localEnvId),
        getDescriptor: Effect.succeed({
          environmentId: localEnvId,
          label: "Local",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.0",
          capabilities: {},
        }),
      } as unknown as ServerEnvironment.ServerEnvironment["Service"]);
      const providersLayer = Layer.succeed(ProviderRegistry.ProviderRegistry, {
        getProviders: Effect.succeed([
          {
            instanceId: codex,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            status: "ready",
            auth: { status: "authenticated" },
            models: [{ slug: "local-agent-model" }],
            skills: [],
          },
        ]),
        streamChanges: Stream.empty,
      } as unknown as ProviderRegistry.ProviderRegistry["Service"]);
      const peerCatalogLayer = Layer.succeed(PeerModelCatalogService.PeerModelCatalogService, {
        listPeerCatalogs: () =>
          Effect.succeed({
            environments: [
              {
                environmentId: remoteEnvId,
                label: "Remote",
                access: "full-access",
                status: "reachable",
                providers: [
                  {
                    providerInstanceId: codex,
                    driverKind: ProviderDriverKind.make("codex"),
                    displayName: "Codex",
                    models: [
                      { slug: "remote-agent-model", name: "Remote", quotaStatus: "available" },
                    ],
                    canRunChildTask: true,
                    quotaStatus: "available",
                    unavailableReasons: [],
                  },
                ],
                availableSkills: [],
                availableMcpServers: [],
                fetchedAt: "2027-01-02T00:00:00.000Z",
              },
            ],
          }),
      } as unknown as PeerModelCatalogService.PeerModelCatalogService["Service"]);

      const settingsLayer = ServerSettings.layerTest();
      const layer = ScheduledTaskService.layer.pipe(
        Layer.provideMerge(baseLayer),
        Layer.provideMerge(settingsLayer),
        Layer.provideMerge(envLayer),
        Layer.provideMerge(providersLayer),
        Layer.provideMerge(peerCatalogLayer),
      );

      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* settings.updateSettings({
          agents: {
            [agentId]: {
              id: agentId,
              name: "Pool Agent",
              model: { kind: "virtual", virtualModelId: "pool-cross" },
            },
          },
          virtualModels: {
            "pool-cross": {
              binding: null,
              strategy: "failover",
              targets: [
                { environmentId: remoteEnvId, instanceId: codex, model: "remote-agent-model" },
                { environmentId: localEnvId, instanceId: codex, model: "local-agent-model" },
              ],
            },
          },
        });

        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const taskId = ScheduledTaskId.make("task:agent-ref-lifecycle");
        const baseInput: ScheduledTaskUpsertInput = {
          id: taskId,
          title: "Agent scheduled task",
          prompt: "Run checks",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: ProjectId.make("project:agent-cross"),
          threadMode: "new_thread",
          workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
          modelSelection: { instanceId: codex, model: "fallback-model" },
          runtimeMode: "full-access",
          interactionMode: "default",
        };
        const ref = { ownerEnvironmentId: localEnvId, agentId };

        const created = yield* service.upsert({ ...baseInput, agentRef: ref });
        assert.deepEqual(created.task.agentRef, ref);

        // Omitted agentRef keeps the existing binding.
        const kept = yield* service.upsert(baseInput);
        assert.deepEqual(kept.task.agentRef, ref);

        // Cross-machine pool [remote, local] must select local candidate instead of picking remote and discarding it.
        const runRes = yield* service.runNow({ id: taskId });
        assert.isNull(runRes.task.lastRunError);
        assert.deepEqual(launchedSelections, [{ instanceId: codex, model: "local-agent-model" }]);

        // Explicit null clears agentRef both in response and in SQLite.
        const cleared = yield* service.upsert({ ...baseInput, agentRef: null });
        assert.isUndefined(cleared.task.agentRef);
        const listed = yield* service.list();
        const reloaded = listed.tasks.find((entry) => entry.id === taskId);
        assert.isDefined(reloaded);
        assert.isUndefined(reloaded?.agentRef);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "fails explicitly instead of falling back to task.modelSelection when an agent has no eligible local target",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const localEnvId = EnvironmentId.make("env-local");
      const remoteEnvId = EnvironmentId.make("env-remote");
      const emptyPoolAgentId = AgentId.make("agent-empty-pool");
      const remoteOnlyAgentId = AgentId.make("agent-remote-only");
      const missingAgentId = AgentId.make("agent-missing");
      const codex = ProviderInstanceId.make("codex");
      const launchedSelections: Array<{ readonly instanceId: string; readonly model: string }> = [];

      const baseLayer = makeScheduledTaskServiceLayer({
        sql,
        decorateLaunch: (real) => ({
          ...real,
          isNonGitProject: () => Effect.succeed(false),
          launch: (input) =>
            Effect.sync(() => {
              launchedSelections.push({
                instanceId: input.modelSelection.instanceId,
                model: input.modelSelection.model,
              });
              return makeStubLaunchResult(ThreadId.make("thread:agent-should-not-launch"), input);
            }),
        }),
      });
      const envLayer = Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(localEnvId),
        getDescriptor: Effect.succeed({
          environmentId: localEnvId,
          label: "Local",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.0",
          capabilities: {},
        }),
      } as unknown as ServerEnvironment.ServerEnvironment["Service"]);
      const providersLayer = Layer.succeed(ProviderRegistry.ProviderRegistry, {
        getProviders: Effect.succeed([
          {
            instanceId: codex,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            status: "ready",
            auth: { status: "authenticated" },
            models: [{ slug: "local-agent-model" }],
            skills: [],
          },
        ]),
        streamChanges: Stream.empty,
      } as unknown as ProviderRegistry.ProviderRegistry["Service"]);
      const peerCatalogLayer = Layer.succeed(PeerModelCatalogService.PeerModelCatalogService, {
        listPeerCatalogs: () =>
          Effect.succeed({
            environments: [
              {
                environmentId: remoteEnvId,
                label: "Remote",
                access: "full-access",
                status: "reachable",
                providers: [
                  {
                    providerInstanceId: codex,
                    driverKind: ProviderDriverKind.make("codex"),
                    displayName: "Codex",
                    models: [
                      { slug: "remote-agent-model", name: "Remote", quotaStatus: "available" },
                    ],
                    canRunChildTask: true,
                    quotaStatus: "available",
                    unavailableReasons: [],
                  },
                ],
                availableSkills: [],
                availableMcpServers: [],
                fetchedAt: "2027-01-02T00:00:00.000Z",
              },
            ],
          }),
      } as unknown as PeerModelCatalogService.PeerModelCatalogService["Service"]);

      const settingsLayer = ServerSettings.layerTest();
      const layer = ScheduledTaskService.layer.pipe(
        Layer.provideMerge(baseLayer),
        Layer.provideMerge(settingsLayer),
        Layer.provideMerge(envLayer),
        Layer.provideMerge(providersLayer),
        Layer.provideMerge(peerCatalogLayer),
      );

      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* settings.updateSettings({
          agents: {
            [emptyPoolAgentId]: {
              id: emptyPoolAgentId,
              name: "Empty Pool Agent",
              model: { kind: "virtual", virtualModelId: "pool-empty" },
            },
            [remoteOnlyAgentId]: {
              id: remoteOnlyAgentId,
              name: "Remote Only Agent",
              model: { kind: "virtual", virtualModelId: "pool-remote-only" },
            },
          },
          virtualModels: {
            "pool-empty": {
              binding: null,
              strategy: "failover",
              targets: [],
            },
            "pool-remote-only": {
              binding: null,
              strategy: "failover",
              targets: [
                { environmentId: remoteEnvId, instanceId: codex, model: "remote-agent-model" },
              ],
            },
          },
        });

        const service = yield* ScheduledTaskService.ScheduledTaskService;
        for (const [suffix, agentId] of [
          ["empty", emptyPoolAgentId],
          ["remote-only", remoteOnlyAgentId],
          ["missing", missingAgentId],
        ] as const) {
          const taskId = ScheduledTaskId.make(`task:agent-fail-${suffix}`);
          yield* service.upsert({
            id: taskId,
            title: `Fail ${suffix}`,
            prompt: "Run checks",
            enabled: true,
            schedule: { type: "interval", everyMs: 60_000 },
            projectId: ProjectId.make("project:agent-fail"),
            threadMode: "new_thread",
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: codex, model: "fallback-model" },
            runtimeMode: "full-access",
            interactionMode: "default",
            agentRef: { ownerEnvironmentId: localEnvId, agentId },
          });
          const runResult = yield* service.runNow({ id: taskId });
          assert.equal(runResult.task.lastRunStatus, "failed");
          assert.isString(runResult.task.lastRunError);
          assert.isAbove(runResult.task.lastRunError!.length, 0);
        }
        assert.deepEqual(launchedSelections, []);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "routes scheduled task agents using model-level quota and active scratch tag-scoped skills",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const localEnvId = EnvironmentId.make("env-local");
      const scratchProjectId = ProjectId.make("project:scratch-agent");
      const backendTagId = TagId.make("tag-backend");
      const agentId = AgentId.make("agent-quota-and-tag");
      const codex = ProviderInstanceId.make("codex");
      const launchedSelections: Array<{ readonly instanceId: string; readonly model: string }> = [];

      const baseLayer = makeScheduledTaskServiceLayer({
        sql,
        decorateManagedFolders: (real) => ({
          ...real,
          isScratchProject: (id) => Effect.succeed(id === scratchProjectId),
        }),
        decorateLaunch: (real) => ({
          ...real,
          isNonGitProject: () => Effect.succeed(false),
          launch: (input) =>
            Effect.sync(() => {
              launchedSelections.push({
                instanceId: input.modelSelection.instanceId,
                model: input.modelSelection.model,
              });
              return makeStubLaunchResult(ThreadId.make("thread:agent-quota-tag"), input);
            }),
        }),
      });
      const envLayer = Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(localEnvId),
        getDescriptor: Effect.succeed({
          environmentId: localEnvId,
          label: "Local",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.0",
          capabilities: {},
        }),
      } as unknown as ServerEnvironment.ServerEnvironment["Service"]);
      const providersLayer = Layer.succeed(ProviderRegistry.ProviderRegistry, {
        getProviders: Effect.succeed([
          {
            instanceId: codex,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            status: "ready",
            auth: { status: "authenticated" },
            models: [{ slug: "model-exhausted" }, { slug: "model-healthy" }],
            usageLimits: {
              checkedAt: "2027-01-02T00:00:00.000Z",
              windows: [
                {
                  id: "w-ex",
                  label: "model-exhausted",
                  modelIds: ["model-exhausted"],
                  usedPercent: 100,
                  resetsAt: "2099-01-02T05:00:00.000Z",
                },
                {
                  id: "w-ok",
                  label: "model-healthy",
                  modelIds: ["model-healthy"],
                  usedPercent: 15,
                  resetsAt: "2099-01-02T05:00:00.000Z",
                },
              ],
            },
            skills: [],
          },
        ]),
        streamChanges: Stream.empty,
      } as unknown as ProviderRegistry.ProviderRegistry["Service"]);
      const usageLayer = Layer.succeed(
        UsageLimitSources.UsageLimitSources,
        UsageLimitSources.UsageLimitSources.of({
          current: Effect.succeed([]),
          streamChanges: Stream.empty,
          refresh: Effect.void,
          refreshSource: () => Effect.void,
          consumeResetCredit: () => Effect.succeed({ outcome: "nothingToReset" }),
        }),
      );

      const nowIso = IsoDateTime.make("2027-01-02T00:00:00.000Z");
      const clock = { physicalMs: 1_700_000_000_000, logical: 0, environmentId: localEnvId };
      const skillManagerLayer = Layer.succeed(SkillManager.SkillManager, {
        listSyncedState: Effect.succeed({
          environmentId: localEnvId,
          definitions: [
            {
              id: SkillId.make("skill-tagged-ops"),
              createdAt: nowIso,
              createdByEnvironmentId: localEnvId,
              meta: {
                value: {
                  name: "tagged-ops",
                  description: "Tag-scoped ops skill",
                  source: {
                    kind: "local" as const,
                    sourceId: "local",
                    locator: "/tmp/tagged-ops",
                    requestedSkill: "tagged-ops",
                  },
                  policy: "manual" as const,
                },
                clock,
              },
              desiredRelease: {
                value: {
                  digest: "d1",
                  changeKind: "manual" as const,
                  updatedByEnvironmentId: localEnvId,
                },
                clock,
              },
              propagation: {
                value: { mode: "local-only" as const, originEnvironmentId: localEnvId },
                clock,
              },
              scope: {
                value: {
                  environments: { mode: "all" as const },
                  tags: { mode: "selected" as const, ids: [backendTagId] },
                },
                clock,
              },
              deleted: { value: null, clock },
            },
          ],
          installations: [
            {
              skillId: SkillId.make("skill-tagged-ops"),
              environmentId: localEnvId,
              installedDigest: "d1",
              actualDigest: "d1",
              availableUpstreamDigest: null,
              status: "installed" as const,
              failureReason: null,
              failureDetail: null,
              localVersions: ["d1"],
              cliExports: [],
              lastSyncedAt: nowIso,
            },
          ],
          releases: [
            {
              skillId: SkillId.make("skill-tagged-ops"),
              digest: "d1",
              createdAt: nowIso,
              declaredName: "tagged-ops",
              description: "Tag-scoped ops skill",
              capabilities: {
                hasScripts: false,
                hasReferences: false,
                hasHooks: false,
                disableModelInvocation: false,
                userInvocable: true,
                nativeFeaturesRequired: [],
              },
              fileCount: 1,
              totalBytes: 10,
            },
          ],
        }),
      } as unknown as SkillManager.SkillManager["Service"]);

      const tagServiceLayer = Layer.succeed(TagService.TagService, {
        snapshot: Effect.succeed({
          tags: [
            {
              id: backendTagId,
              name: TagName.make("backend"),
              normalizedName: "backend",
              color: "blue",
              sortOrder: 0,
              pinnedAt: null,
              createdAt: nowIso,
              updatedAt: nowIso,
              updatedByEnvironmentId: localEnvId,
              deletedAt: null,
              mergedIntoTagId: null,
            },
          ],
          repositoryTags: [],
        }),
      } as unknown as TagService.TagService["Service"]);

      const settingsLayer = ServerSettings.layerTest();
      const layer = ScheduledTaskService.layer.pipe(
        Layer.provideMerge(baseLayer),
        Layer.provideMerge(settingsLayer),
        Layer.provideMerge(envLayer),
        Layer.provideMerge(providersLayer),
        Layer.provideMerge(usageLayer),
        Layer.provideMerge(skillManagerLayer),
        Layer.provideMerge(tagServiceLayer),
      );

      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* settings.updateSettings({
          agents: {
            [agentId]: {
              id: agentId,
              name: "Quota & Tag Agent",
              model: { kind: "virtual", virtualModelId: "pool-quota-tag" },
              skills: { mode: "allowlist", include: ["tagged-ops"], required: ["tagged-ops"] },
            },
          },
          virtualModels: {
            "pool-quota-tag": {
              binding: null,
              strategy: "failover",
              targets: [
                { environmentId: localEnvId, instanceId: codex, model: "model-exhausted" },
                { environmentId: localEnvId, instanceId: codex, model: "model-healthy" },
              ],
            },
          },
        });

        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const taggedTaskId = ScheduledTaskId.make("task:agent-tagged-ok");
        yield* service.upsert({
          id: taggedTaskId,
          title: "Tagged Scratch Task",
          prompt: "Run tagged ops",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: scratchProjectId,
          tagIds: [backendTagId],
          threadMode: "new_thread",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: codex, model: "fallback-model" },
          runtimeMode: "full-access",
          interactionMode: "default",
          agentRef: { ownerEnvironmentId: localEnvId, agentId },
        });
        const okResult = yield* service.runNow({ id: taggedTaskId });
        assert.isNull(okResult.task.lastRunError);
        assert.equal(okResult.task.lastRunStatus, "succeeded");
        assert.deepEqual(launchedSelections, [{ instanceId: codex, model: "model-healthy" }]);

        const untaggedTaskId = ScheduledTaskId.make("task:agent-untagged-fail");
        yield* service.upsert({
          id: untaggedTaskId,
          title: "Untagged Scratch Task",
          prompt: "Run without tag",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: scratchProjectId,
          threadMode: "new_thread",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: codex, model: "fallback-model" },
          runtimeMode: "full-access",
          interactionMode: "default",
          agentRef: { ownerEnvironmentId: localEnvId, agentId },
        });
        const failResult = yield* service.runNow({ id: untaggedTaskId });
        assert.equal(failResult.task.lastRunStatus, "failed");
        assert.include(failResult.task.lastRunError ?? "", "missing_required_skills");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
