import { assert, expect, it } from "@effect/vitest";
import {
  EventId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, vi } from "vite-plus/test";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProcessRunner from "../processRunner.ts";
import { makeThread } from "../../testkit/PersistenceFixtures.ts";
import {
  makeScheduledTaskServiceLayer,
  makeStubLaunchResult,
} from "../../testkit/ScheduledTaskHarness.ts";
import { ServerActivation } from "../serverActivation.ts";
import { ScheduledTaskWebhookOrigin } from "./webhookOrigin.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

afterEach(() => vi.unstubAllEnvs());

const processRunOutput = (code: number): ProcessRunner.ProcessRunOutput => ({
  stdout: "",
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const failingLaunchLayer = makeScheduledTaskServiceLayer({
  decorateLaunch: (real) => ({
    ...real,
    launch: () => Effect.die("synthetic dispatch failure"),
    isNonGitProject: () => Effect.succeed(false),
  }),
});

const decodeInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);
const input = {
  commandId: "interval-duration",
  title: "Interval review",
  prompt: "Review the open pull requests.",
  enabled: true,
  projectId: "project-interval-duration",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
};

it.effect.each([
  {
    zone: "America/New_York",
    from: "2026-03-08T06:30:00.000Z",
    everyMs: 7_200_000,
    expected: "2026-03-08T08:30:00.000Z",
  },
  {
    zone: "America/New_York",
    from: "2026-11-01T05:30:00.000Z",
    everyMs: 7_200_000,
    expected: "2026-11-01T07:30:00.000Z",
  },
] as const)("persists elapsed interval $zone from $from", ({ zone, from, everyMs, expected }) =>
  Effect.gen(function* () {
    vi.stubEnv("TZ", zone);
    yield* TestClock.setTime(Date.parse(from));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const decoded = yield* decodeInput({ ...input, schedule: { type: "interval", everyMs } });
      const created = yield* service.upsert(decoded);
      expect(created.task.nextRunAt).toBe(expected);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(expected);

      const paused = yield* service.setEnabled({ id: created.task.id, enabled: false });
      expect(paused.task.nextRunAt).toBeNull();
      const resumed = yield* service.setEnabled({ id: created.task.id, enabled: true });
      expect(resumed.task.nextRunAt).toBe(expected);

      // Exercise completion rescheduling without starting any provider process.
      const completed = yield* service.runNow({ id: created.task.id });
      expect(completed.task.lastRunStatus).toBe("failed");
      expect(completed.threadId).toBeNull();
      expect(completed.task.runCount).toBe(1);
      expect(completed.task.nextRunAt).toBe(expected);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(expected);
    }).pipe(Effect.provide(failingLaunchLayer));
  }).pipe(
    // Keep the real scheduler parked while exercising finite service actions.
    Effect.provideService(ServerActivation, Effect.never),
  ),
);

it.effect.each([
  { from: "2026-03-07T23:30:00.000Z", expected: "2026-03-08T13:00:00.000Z" },
  { from: "2026-10-31T23:30:00.000Z", expected: "2026-11-01T14:00:00.000Z" },
] as const)("keeps fixed-time schedules on the local calendar from $from", ({ from, expected }) =>
  Effect.gen(function* () {
    vi.stubEnv("TZ", "America/New_York");
    yield* TestClock.setTime(Date.parse(from));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const decoded = yield* decodeInput({
        ...input,
        schedule: { type: "fixed_time", timeOfDay: "09:00" },
      });
      const created = yield* service.upsert(decoded);
      expect(created.task.nextRunAt).toBe(expected);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(expected);
    }).pipe(Effect.provide(failingLaunchLayer));
  }).pipe(Effect.provideService(ServerActivation, Effect.never)),
);

// Each launch takes two minutes, so a manual run can start before the run time and end after it.
const slowLaunchLayer = makeScheduledTaskServiceLayer({
  decorateLaunch: (real) => ({
    ...real,
    launch: () => TestClock.adjust("2 minutes").pipe(Effect.andThen(Effect.die("synthetic"))),
    isNonGitProject: () => Effect.succeed(false),
  }),
});

it.effect("a task turned on while its interrupted Run now is recorded keeps its next run", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const duringRelease = yield* Ref.make<Effect.Effect<unknown>>(Effect.void);
    const layer = makeScheduledTaskServiceLayer({
      decorateLaunch: (real) => ({
        ...real,
        launch: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        isNonGitProject: () => Effect.succeed(false),
      }),
    }).pipe(
      Layer.provide(
        Layer.succeed(
          ScheduledTaskWebhookOrigin,
          Ref.getAndSet(duringRelease, Effect.void).pipe(
            Effect.flatten,
            Effect.as({ relayHookBaseUrl: null }),
          ),
        ),
      ),
    );

    yield* TestClock.setTime(Date.parse("2026-07-01T12:00:00.000Z"));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* decodeInput({
          ...input,
          enabled: false,
          schedule: { type: "interval", everyMs: 10 * 60_000 },
        }),
      );
      const manual = yield* service.runNow({ id: task.id }).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* Ref.set(
        duringRelease,
        service.setEnabled({ id: task.id, enabled: true }).pipe(Effect.orDie),
      );
      yield* Fiber.interrupt(manual);

      const [after] = (yield* service.list()).tasks;
      expect(after).toMatchObject({
        enabled: true,
        lastRunStatus: "failed",
        nextRunAt: "2026-07-01T12:10:00.000Z",
      });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provideService(ServerActivation, Effect.never)),
);

it.effect("runs a one-time schedule once and rejects past times", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:59:00.000Z"));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const decoded = yield* decodeInput({
        ...input,
        schedule: { type: "once", runAt: "2026-11-01T03:00:00-05:00" },
      });
      const created = yield* service.upsert(decoded);
      expect(created.task.schedule).toEqual({ type: "once", runAt: "2026-11-01T08:00:00.000Z" });
      expect(created.task.nextRunAt).toBe("2026-11-01T08:00:00.000Z");

      // A manual run that starts before the time keeps the scheduled run, even if it ends after.
      const early = yield* service.runNow({ id: created.task.id });
      expect(early.task.nextRunAt).toBe("2026-11-01T08:00:00.000Z");

      const due = yield* service.runNow({ id: created.task.id });
      expect(due.task.nextRunAt).toBeNull();
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBeNull();

      yield* service.setEnabled({ id: created.task.id, enabled: false });
      const resumed = yield* service
        .setEnabled({ id: created.task.id, enabled: true })
        .pipe(Effect.flip);
      expect(resumed.message).toBe("The run time has passed. Pick a time in the future.");

      const past = yield* service
        .upsert({ ...decoded, commandId: undefined, title: "Late" })
        .pipe(Effect.flip);
      expect(past.message).toBe("The run time has passed. Pick a time in the future.");
    }).pipe(Effect.provide(slowLaunchLayer));
  }).pipe(Effect.provideService(ServerActivation, Effect.never)),
);

it.effect("starts a timed run only after its gate script exits 0", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
    const gateExit = yield* Ref.make(1);
    const gateCwds = yield* Queue.unbounded<string | undefined>();
    const launched = yield* Deferred.make<void>();
    const gatedLayer = makeScheduledTaskServiceLayer({
      decorateLaunch: (real) => ({
        ...real,
        launch: () =>
          Deferred.succeed(launched, undefined).pipe(Effect.andThen(Effect.die("synthetic"))),
        isNonGitProject: () => Effect.succeed(false),
      }),
      processRunner: {
        run: ({ cwd }) =>
          Queue.offer(gateCwds, cwd).pipe(
            Effect.andThen(Ref.get(gateExit)),
            Effect.map(processRunOutput),
          ),
      },
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* decodeInput({
          ...input,
          gateScript: "test -f ready",
          workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
          schedule: { type: "interval", everyMs: 60_000 },
        }),
      );
      yield* TestClock.adjust("66 seconds");
      expect(yield* Queue.take(gateCwds)).toBe("/repo");
      yield* service.subscribeList().pipe(
        Stream.filter(({ tasks }) => tasks[0]?.nextRunAt !== task.nextRunAt),
        Stream.runHead,
      );
      expect(yield* Deferred.isDone(launched)).toBe(false);
      expect((yield* service.list()).tasks[0]?.lastRunStatus).toBe("never");

      yield* Ref.set(gateExit, 0);
      yield* TestClock.adjust("60 seconds");
      yield* Deferred.await(launched);
    }).pipe(Effect.provide(gatedLayer));
  }),
);

it.effect.each([
  { worktreePath: "/worktree", expected: "/worktree" },
  { worktreePath: null, expected: "/project" },
  { worktreePath: "/cleaned-up", expected: "/project" },
])(
  "checks a bound thread's gate script in $expected when its worktree is $worktreePath",
  ({ worktreePath, expected }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
      const gateCwds = yield* Queue.unbounded<string | undefined>();
      const gatedLayer = makeScheduledTaskServiceLayer({
        decorateLaunch: (real) => ({
          ...real,
          isNonGitProject: () => Effect.succeed(false),
        }),
        processRunner: {
          run: ({ cwd }) =>
            cwd === "/cleaned-up"
              ? Effect.fail(
                  new ProcessRunner.ProcessSpawnError({
                    command: "/bin/sh",
                    argumentCount: 2,
                    cwd,
                    cause: "ENOENT",
                  }),
                )
              : Queue.offer(gateCwds, cwd).pipe(Effect.as(processRunOutput(1))),
        },
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = DateTime.makeUnsafe("2026-11-01T08:00:00.000Z");
        yield* sql`INSERT INTO projection_projects ${sql.insert({
          project_id: input.projectId,
          title: "Project",
          workspace_root: "/project",
          scripts_json: "[]",
          created_at: "2026-11-01T08:00:00.000Z",
          updated_at: "2026-11-01T08:00:00.000Z",
        })}`;
        const threadId = ThreadId.make("thread-gated");
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:thread-gated"),
              type: "thread.created",
              threadId,
              occurredAt: now,
              payload: {
                id: threadId,
                projectId: ProjectId.make(input.projectId),
                title: "Gated thread",
                providerInstanceId: ProviderInstanceId.make("codex"),
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath,
                activeProviderThreadId: null,
                lineage: {
                  rootThreadId: threadId,
                  parentThreadId: null,
                  relationshipToParent: null,
                },
                forkedFrom: null,
                createdBy: "user",
                creationSource: "web",
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: null,
              },
            },
          ],
        });
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* service.upsert(
          yield* decodeInput({
            ...input,
            threadId: "thread-gated",
            gateScript: "test -f ready",
            schedule: { type: "interval", everyMs: 60_000 },
          }),
        );
        yield* TestClock.adjust("66 seconds");
        expect(yield* Queue.take(gateCwds)).toBe(expected);
      }).pipe(Effect.provide(gatedLayer));
    }),
);

it.effect("does not reschedule or fail a task edited while its gate script is running", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
    const gateStarted = yield* Deferred.make<void>();
    const releaseGate = yield* Deferred.make<void>();
    const gatedLayer = makeScheduledTaskServiceLayer({
      decorateLaunch: (real) => ({
        ...real,
        isNonGitProject: () => Effect.succeed(false),
      }),
      processRunner: {
        run: () =>
          Deferred.succeed(gateStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseGate)),
            Effect.as({ ...processRunOutput(1), timedOut: true }),
          ),
      },
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* decodeInput({
          ...input,
          gateScript: "sleep 120",
          workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
          schedule: { type: "interval", everyMs: 3_600_000 },
        }),
      );
      yield* TestClock.adjust("61 minutes");
      yield* Deferred.await(gateStarted);

      yield* TestClock.adjust("1 second");
      const edited = yield* service.upsert(
        yield* decodeInput({
          ...input,
          id: task.id,
          commandId: undefined,
          gateScript: "true",
          workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
          schedule: { type: "interval", everyMs: 3_600_000 },
        }),
      );
      expect(edited.task.nextRunAt).toBe(task.nextRunAt);
      expect(edited.task.updatedAt).not.toBe(task.updatedAt);

      yield* Deferred.succeed(releaseGate, undefined);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const current = (yield* service.list()).tasks[0];
      expect(current?.nextRunAt).toBe(task.nextRunAt);
      expect(current?.lastRunStatus).toBe("never");
      expect(current?.lastRunError).toBeNull();
    }).pipe(Effect.provide(gatedLayer));
  }),
);

const silentProjectId = ProjectId.make("project:silent-noop");

const silentBaseTask = {
  title: "Quiet watch",
  prompt: "Check the build",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 } as const,
  projectId: silentProjectId,
  workspaceStrategy: { type: "root" } as const,
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
};

const seedSilentThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`seed:thread:${threadId}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: makeThread(threadId, now, { projectId: silentProjectId }),
        },
      ],
    });
  });

it.effect("persists silentWhenNoOp and keeps it when an update omits it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const layer = makeScheduledTaskServiceLayer({
      sql,
      scheduler: { register: () => Effect.void },
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const id = ScheduledTaskId.make("task:silent-setting");
      const created = yield* service.upsert({ ...silentBaseTask, id, silentWhenNoOp: true });
      assert.strictEqual(created.task.silentWhenNoOp, true);
      assert.strictEqual((yield* service.find(id))?.silentWhenNoOp, true);

      // An older client or a form that does not know the field keeps the stored setting.
      const kept = yield* service.upsert({ ...silentBaseTask, id, title: "Renamed" });
      assert.strictEqual(kept.task.silentWhenNoOp, true);
      assert.strictEqual((yield* service.find(id))?.silentWhenNoOp, true);

      const cleared = yield* service.upsert({ ...silentBaseTask, id, silentWhenNoOp: false });
      assert.strictEqual(cleared.task.silentWhenNoOp, undefined);
      assert.strictEqual((yield* service.find(id))?.silentWhenNoOp, undefined);

      const defaults = yield* service.upsert({
        ...silentBaseTask,
        id: ScheduledTaskId.make("task:default"),
      });
      assert.strictEqual(defaults.task.silentWhenNoOp, undefined);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("injects the [NO_OP] policy and flags new-thread launches", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const launches = yield* Ref.make<
      ReadonlyArray<{ readonly text: string | undefined; readonly silent: boolean | undefined }>
    >([]);
    const layer = makeScheduledTaskServiceLayer({
      sql,
      scheduler: { register: () => Effect.void },
      decorateLaunch: (real) => ({
        ...real,
        launch: (input) => {
          const captured = {
            text: input.initialMessage?.text,
            silent: input.initialMessage?.scheduledTaskSilentWhenNoOp,
          };
          return Ref.update(launches, (all) => [...all, captured]).pipe(
            Effect.as(makeStubLaunchResult(ThreadId.make("thread:silent-launch"), input)),
          );
        },
      }),
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const id = ScheduledTaskId.make("task:silent-launch");
      yield* service.upsert({ ...silentBaseTask, id, silentWhenNoOp: true });
      yield* service.runNow({ id });

      const withoutMarker = yield* service.upsert({
        ...silentBaseTask,
        id: ScheduledTaskId.make("task:already-marked"),
        prompt: 'Reply "[NO_OP]" when nothing changed.',
        silentWhenNoOp: true,
      });
      yield* service.runNow({ id: withoutMarker.task.id });

      const captured = yield* Ref.get(launches);
      assert.strictEqual(captured.length, 2);
      assert.strictEqual(captured[0]?.silent, true);
      assert.include(captured[0]?.text ?? "", silentBaseTask.prompt);
      assert.include(captured[0]?.text ?? "", "Scheduled task policy: silentWhenNoOp=true");
      assert.include(captured[0]?.text ?? "", "[NO_OP]");
      // A prompt that already tells the agent about [NO_OP] is left alone.
      assert.strictEqual(captured[1]?.silent, true);
      assert.strictEqual(captured[1]?.text, 'Reply "[NO_OP]" when nothing changed.');
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("flags bound-thread sends and leaves ordinary tasks unchanged", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sends = yield* Ref.make<
      ReadonlyArray<{ readonly text: string; readonly silent: boolean | undefined }>
    >([]);
    const threadId = ThreadId.make("thread:silent-bound");
    const layer = makeScheduledTaskServiceLayer({
      sql,
      scheduler: { register: () => Effect.void },
      decorateThreadManagement: (real) => ({
        ...real,
        sendToThread: (input) =>
          Ref.update(sends, (all) => [
            ...all,
            { text: input.text, silent: input.scheduledTaskSilentWhenNoOp },
          ]).pipe(Effect.andThen(real.sendToThread(input))),
      }),
    });
    yield* Effect.gen(function* () {
      yield* seedSilentThread(threadId);
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const id = ScheduledTaskId.make("task:silent-bound");
      yield* service.upsert({
        ...silentBaseTask,
        id,
        threadId,
        threadMode: "continue",
        silentWhenNoOp: true,
      });
      yield* service.runNow({ id });

      const ordinary = yield* service.upsert({
        ...silentBaseTask,
        id: ScheduledTaskId.make("task:ordinary-bound"),
        threadId,
        threadMode: "continue",
      });
      yield* service.runNow({ id: ordinary.task.id });

      const captured = yield* Ref.get(sends);
      assert.strictEqual(captured.length, 2);
      assert.strictEqual(captured[0]?.silent, true);
      assert.include(captured[0]?.text ?? "", "Scheduled task policy: silentWhenNoOp=true");
      assert.strictEqual(captured[1]?.silent, undefined);
      assert.strictEqual(captured[1]?.text, silentBaseTask.prompt);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
