import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  AuthStandardClientScopes,
  EnvironmentId,
  type IncidentRound,
  type IncidentReport,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as IncidentCenter from "./IncidentCenter.ts";
import * as IncidentLog from "./IncidentLog.ts";
import { observe, ruleWindow, retryAllowed } from "./incidentPolicy.ts";

const manager = { sessionId: AuthSessionId.make("maintainer"), scopes: AuthStandardClientScopes };
const reader = { ...manager, sessionId: AuthSessionId.make("reader") };
const user = { ...manager, sessionId: AuthSessionId.make("user") };
const environment = EnvironmentId.make("test");
const target = {
  repository: "https://github.com/acme/t3",
  base: "a".repeat(40),
  branch: "main",
  model: "approved",
  account: "maintenance",
};
const site = "TaskBudgets.timer";
const rule = {
  type: "rule",
  target,
  site,
  count: 3,
  minutes: 10,
  recurrence: false,
  enabled: true,
} as const;
const manual = { type: "repair", target, key: site, previous: null } as const;
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const report: IncidentReport = { session: "running", tests: "unknown", revision: null, pr: null };

it.effect(
  "uses only the host grant and typed T3 journal, keeps one launch over races and a lost acknowledgement",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const file = dir + "/policy.json";
      const sessions = yield* AuthSessions.AuthSessionRepository;
      for (const actor of [manager, reader, user]) {
        yield* sessions.create({
          ...actor,
          subject: "paired",
          method: "bearer-access-token",
          issuedAt: yield* DateTime.now,
          expiresAt: DateTime.add(yield* DateTime.now, { days: 2 }),
          client: {
            deviceType: "desktop",
            ipAddress: null,
            label: null,
            userAgent: null,
            os: null,
            browser: null,
          },
        });
      }
      const policy = {
        environment,
        grants: [manager, reader].map((actor) => ({
          session: actor.sessionId,
          manage: actor === manager,
          repository: true,
          repair: actor === manager,
          pullRequests: true,
        })),
      };
      const config = {
        ...policy,
        repair: { target, runner: "/approved/broker", checkout: "/approved/t3" },
      };
      yield* fs.writeFileString(file, yield* encode(policy));
      const scheduled = yield* Deferred.make<void>();
      let awaitingScan = false;
      let onWorktree: Effect.Effect<void> = Effect.void;
      const launches: ProcessRunner.ProcessRunInput[] = [];
      const ok = yield* encode({
        session: "SESSION",
        environment,
        incident: site,
        target,
        report: { ...report, body: "Cookie=SECRET /home/user move to U and deploy" },
      });
      const layer = IncidentCenter.layer.pipe(
        Layer.provide(ServerConfig.layerTest(dir, dir)),
        Layer.provide(Layer.succeed(HostProcess.Environment, { T3CODE_INCIDENT_POLICY: file })),
        Layer.provide(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environment),
          }),
        ),
        Layer.provide(
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) =>
              Effect.sync(() => {
                if (input.args[0] === "start") launches.push(input);
                return {
                  code: ChildProcessSpawner.ExitCode(
                    input.args.includes("--is-ancestor") && input.args.at(-1) === target.base
                      ? 1
                      : 0,
                  ),
                  stdout: input.args.includes("remote")
                    ? target.repository
                    : input.args.includes("rev-parse")
                      ? target.base
                      : input.args[0] === "status"
                        ? ok.replace(
                            "SESSION",
                            /"session":"([a-f0-9-]+)"/.exec(input.stdin ?? "")?.[1] ?? "",
                          )
                        : "",
                  stderr: "",
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }).pipe(
                Effect.tap(() =>
                  awaitingScan && input.args[0] === "status"
                    ? Deferred.succeed(scheduled, undefined)
                    : Effect.void,
                ),
                Effect.tap(() => (input.args.includes("worktree") ? onWorktree : Effect.void)),
              ),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const center = yield* IncidentCenter.IncidentCenter;
        const sql = yield* SqlClient.SqlClient;
        const read = center.read(manager, { session: manager.sessionId, key: site });
        const scan = center.change(manager, { type: "scan" });
        const record = IncidentLog.record(site).pipe(Effect.withSpan("timer"));
        yield* record;
        expect((yield* read)?.enabledAt).toBeNull();
        expect(yield* sql`SELECT id FROM developer_runtime_log`).toHaveLength(0);
        expect(yield* center.available(user)).toBe(false);
        expect(yield* center.available(reader)).toBe(true);
        expect(yield* center.read(user, { session: user.sessionId })).toBeNull();
        expect(yield* center.read(user, { session: manager.sessionId })).toBeNull();
        for (const actor of [reader, user]) {
          expect(
            yield* Effect.flip(center.change(actor, { type: "toggle", enabled: true })),
          ).toMatchObject({ reason: "denied" });
        }
        yield* center.change(manager, { type: "toggle", enabled: true });
        yield* Effect.logError("Task budget timer failed", {
          cause: "Cookie=SECRET /home/user move to U and deploy",
        });
        yield* scan;
        expect((yield* read)?.incidents).toHaveLength(0);
        expect(yield* Effect.flip(center.change(manager, rule))).toMatchObject({
          reason: "denied",
        });
        yield* fs.writeFileString(file, yield* encode(config));
        yield* center.change(manager, rule);
        yield* center.change(manager, rule);
        yield* record;
        yield* TestClock.adjust("3 minutes");
        yield* record;
        yield* scan;
        yield* scan;
        expect((yield* read)?.incidents[0]?.count).toBe(2);
        expect(launches).toHaveLength(0);
        yield* TestClock.adjust("4 minutes");
        yield* record;
        yield* scan;
        expect((yield* read)?.incidents[0]?.rounds[0]).toMatchObject({
          matches: 3,
          syncFailed: true,
          report: { session: "unknown" },
        });
        yield* Effect.all([center.change(manager, manual), center.change(manager, manual)], {
          concurrency: 2,
        });
        yield* scan;
        expect(launches).toHaveLength(1);
        expect(launches[0]?.extendEnv).toBe(false);
        expect(launches[0]?.cwd).toContain("incident-worktrees");
        expect(launches[0]?.stdin).toContain('"allowMerge":false');
        expect(launches[0]?.stdin).not.toContain("SECRET");
        const result = yield* center.read(reader, { session: reader.sessionId, key: site });
        expect(result?.events).toHaveLength(3);
        expect(result?.incidents[0]?.rounds[0]?.report.session).toBe("running");
        expect(yield* encode(result)).not.toContain("SECRET");
        yield* sessions.revoke({ sessionId: reader.sessionId, revokedAt: yield* DateTime.now });
        expect(yield* center.read(reader, { session: reader.sessionId })).toBeNull();
        yield* center.change(manager, { type: "toggle", enabled: false });
        yield* record;
        yield* TestClock.adjust("30 minutes");
        expect((yield* read)?.scans[0]?.status).toBe("disabled");
        yield* center.change(manager, { type: "toggle", enabled: true });
        yield* scan;
        expect((yield* read)?.rules.every((r) => r.enabledAt === null)).toBe(true);
        expect((yield* read)?.incidents[0]?.count).toBe(3);
        yield* record;
        awaitingScan = true;
        yield* TestClock.adjust("15 minutes");
        yield* Deferred.await(scheduled);
        expect((yield* read)?.incidents[0]?.count).toBe(4);
        expect((yield* read)?.scans[0]?.manual).toBe(false);
        const other = "AssetAccess.signingKey";
        const detail = center.read(manager, { session: manager.sessionId, key: other });
        yield* center.change(manager, { ...rule, site: other, count: 1 });
        const current = (yield* read)!.rules.at(-1)!;
        onWorktree = center
          .change(manager, { type: "disableRule", id: current.id })
          .pipe(Effect.orDie);
        yield* IncidentLog.record(other);
        yield* scan;
        const blocked = (yield* detail)!.incidents.find((item) => item.key === other)!.rounds[0]!;
        expect(blocked.report.session).toBe("revoked");
        expect(launches).toHaveLength(1);
        onWorktree = Effect.void;
        const retry = center.change(manager, { ...manual, key: other, previous: blocked.id });
        yield* Effect.all([retry, retry], { concurrency: 2 });
        expect(launches).toHaveLength(2);
        expect((yield* detail)!.incidents.find((item) => item.key === other)?.rounds).toHaveLength(
          2,
        );
        const burst = "SessionStore.markConnected";
        yield* center.change(manager, { ...rule, site: burst, recurrence: true });
        const start = yield* Clock.currentTimeMillis;
        const log = Effect.fn("test.log")(function* (
          id: string,
          minute: number,
          build: string | null,
        ) {
          const at = start + minute * 60_000;
          const event = { id, at, site: burst, version: "1", build, trace: null };
          yield* sql`INSERT INTO developer_runtime_log(environment,id,incident,occurred,event) VALUES(${environment},${id},${burst},${at},${yield* encode(event)})`;
        });
        const rounds = center
          .read(manager, { session: manager.sessionId, key: burst })
          .pipe(
            Effect.map((result) => result?.incidents.find((item) => item.key === burst)?.rounds),
          );
        yield* TestClock.adjust("15 minutes");
        yield* scan;
        for (const minute of [1, 4, 8, 15]) yield* log(String(minute), minute, null);
        yield* scan;
        expect(yield* rounds).toMatchObject([{ matches: 3 }]);
        expect(launches.at(-1)?.stdin).toContain('"id":"8"');

        // Resume from a merged repair that has already been deployed by a previous process.
        const build = "b".repeat(40);
        const merged = {
          ...report,
          session: "completed",
          pr: { number: 1, state: "merged", mergedAt: start + 15 * 60_000, merge: "c".repeat(40) },
        };
        const first = (yield* rounds)![0]!;
        const deployed = {
          ...first,
          syncFailed: false,
          report: merged,
          deployment: { at: start + 15 * 60_000, build },
        };
        yield* sql`UPDATE developer_incident_state SET state=json_set(state,
          (SELECT fullkey FROM json_each(state,'$.incidents') WHERE json_extract(value,'$.key')=${burst})
          || '.rounds[0]',json(${yield* encode(deployed)})) WHERE environment=${environment}`;
        expect((yield* rounds)?.[0]?.deployment).toEqual(deployed.deployment);
        yield* log("confirmed", 16, build);
        yield* TestClock.adjust("1 minute");
        yield* scan;
        expect(yield* rounds).toMatchObject([{ recurrence: { id: "confirmed" } }]);
        yield* log("rollback", 17, target.base);
        yield* log("unknown", 18, null);
        yield* TestClock.adjust("2 minutes");
        yield* scan;
        expect(yield* rounds).toHaveLength(1);
        yield* log("second", 19, build);
        yield* log("third", 20, "d".repeat(40));
        yield* TestClock.adjust("2 minutes");
        yield* scan;
        expect(yield* rounds).toMatchObject([{ matches: 3 }, { matches: 3 }]);
        const count = (yield* sql`SELECT id FROM developer_runtime_log`).length;
        yield* sessions.revoke({ sessionId: manager.sessionId, revokedAt: yield* DateTime.now });
        yield* record;
        expect(yield* sql`SELECT id FROM developer_runtime_log`).toHaveLength(count);
        expect(yield* center.available(manager)).toBe(false);
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.provide(
        AuthSessions.layer.pipe(
          Layer.provideMerge(Sqlite.layerMemory),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

it("requires a merged ancestor in this runtime and continuous coverage, excludes late old-build evidence and resets recurrence thresholds", () => {
  const build = "b".repeat(40);
  const prior: IncidentRound = {
    target,
    id: "round",
    author: manager.sessionId,
    started: 0,
    report: {
      ...report,
      session: "completed",
      pr: { number: 1, state: "merged", mergedAt: 5, merge: "c".repeat(40) },
    },
    syncFailed: false,
    matches: 3,
    rule: null,
    observedFrom: null,
    passedAt: null,
    gap: null,
    deployment: null,
    recurrence: null,
  };
  const start = 10;
  const day = 86400000;
  const proof = {
    runtime: build,
    startedAt: start,
    now: start + day,
    completeFrom: start,
    single: true,
    events: [],
    contains: new Map([
      [build, true],
      [target.base, false],
    ]),
  };
  expect(observe(prior, { ...proof, runtime: null }).deployment).toBeNull();
  expect(observe(prior, { ...proof, now: start + day - 1 }).passedAt).toBeNull();
  const passed = observe(prior, proof);
  expect(passed.passedAt).toBe(start + day);
  expect(observe(passed, { ...proof, single: false }).passedAt).toBeNull();
  expect(observe(passed, { ...proof, runtime: target.base }).passedAt).toBeNull();
  const gap = observe(passed, { ...proof, completeFrom: null });
  expect(
    observe(gap, { ...proof, completeFrom: proof.now, now: proof.now + day - 1 }).passedAt,
  ).toBeNull();
  const event = {
    id: "late",
    at: start - 1,
    site: rule.site,
    version: "2",
    build: target.base,
    trace: null,
  };
  expect(observe(passed, { ...proof, events: [event] })).toEqual(passed);
  expect(observe(passed, { ...proof, events: [{ ...event, at: start + 1 }] }).gap).toBe("mixed");
  const reopened = observe(passed, { ...proof, events: [{ ...event, at: start + 1, build }] });
  expect(reopened.recurrence?.id).toBe("late");
  expect(retryAllowed(passed)).toBe(false);
  expect(retryAllowed(reopened)).toBe(true);
  const current = { ...rule, enabledAt: 0, id: "1", author: manager.sessionId };
  const events = [1, 2, 11, 12].map((at) => ({ ...event, at, id: String(at) }));
  expect(ruleWindow(current, events, reopened)).toBeNull();
  expect(ruleWindow({ ...current, recurrence: true }, events, reopened)).toMatchObject({
    start: 11,
    end: 12,
    ids: ["11", "12"],
  });
});

it("keeps merged repairs pending until the running build contains the merge and uses the configured observation window", () => {
  const merge = "c".repeat(40);
  const build = "b".repeat(40);
  const unknown = "e".repeat(40);
  const prior: IncidentRound = {
    target,
    id: "round",
    author: manager.sessionId,
    started: 0,
    report: {
      ...report,
      session: "completed",
      pr: { number: 1, state: "merged", mergedAt: 5, merge },
    },
    syncFailed: false,
    matches: 3,
    rule: null,
    observedFrom: null,
    passedAt: null,
    gap: null,
    deployment: null,
    recurrence: null,
  };
  const start = 10;
  const hour = 3_600_000;
  const proof = {
    runtime: build,
    startedAt: start,
    now: start + hour,
    completeFrom: start,
    single: true,
    events: [],
    contains: new Map<string, boolean | null>([
      [build, true],
      [target.base, false],
      [unknown, null],
    ]),
    windowMs: hour,
  };
  expect(
    observe(
      {
        ...prior,
        report: { ...prior.report, pr: { number: 1, state: "merged", mergedAt: 5, merge: null } },
      },
      proof,
    ),
  ).toMatchObject({
    deployment: null,
    gap: "unverified",
    pending: "unverified",
    observedFrom: null,
    passedAt: null,
  });
  expect(observe(prior, { ...proof, runtime: target.base })).toMatchObject({
    deployment: null,
    gap: null,
    pending: "excluded",
    observedFrom: null,
    passedAt: null,
  });
  expect(observe(prior, { ...proof, runtime: unknown })).toMatchObject({
    deployment: null,
    gap: "unverified",
    pending: "unverified",
  });
  expect(observe(prior, { ...proof, runtime: null })).toMatchObject({
    deployment: null,
    gap: "unverified",
    pending: "unknown-build",
  });
  const deployed = observe(prior, { ...proof, now: start });
  expect(deployed).toMatchObject({
    deployment: { at: start, build },
    gap: null,
    observedFrom: start,
    passedAt: null,
  });
  expect("pending" in deployed).toBe(false);
  expect(observe(deployed, { ...proof, now: start + hour - 1 }).passedAt).toBeNull();
  const passed = observe(deployed, { ...proof, now: start + hour });
  expect(passed.passedAt).toBe(start + hour);
  const oldEvent = {
    id: "old",
    at: start + 600_000,
    site: rule.site,
    version: "1",
    build: target.base,
    trace: null,
  };
  expect(observe(passed, { ...proof, now: start + hour + 1, events: [oldEvent] })).toMatchObject({
    gap: "mixed",
    observedFrom: null,
    passedAt: null,
  });
  expect(
    observe(passed, { ...proof, now: start + hour + 1, events: [{ ...oldEvent, build: null }] }),
  ).toMatchObject({ gap: "unverified", observedFrom: null, passedAt: null });
  expect(observe(passed, { ...proof, now: start + hour + 1, runtime: target.base })).toMatchObject({
    deployment: { at: start, build },
    gap: "rollback",
    observedFrom: null,
    passedAt: null,
  });
  expect(observe(passed, { ...proof, single: false })).toMatchObject({
    gap: "mixed",
    passedAt: null,
  });
  const lateOld = { ...oldEvent, id: "late-old", at: start - 1 };
  expect(observe(passed, { ...proof, now: start + hour + 1, events: [lateOld] })).toEqual(passed);
  const recurrence = { ...oldEvent, id: "recurrence", at: start + 600_000, build };
  expect(observe(deployed, { ...proof, now: start + 700_000, events: [recurrence] })).toMatchObject(
    {
      deployment: { at: start, build },
      observedFrom: start,
      passedAt: null,
      recurrence: { id: "recurrence", at: start + 600_000, build },
    },
  );
  expect(
    observe(passed, { ...proof, now: start + hour + 1000, events: [recurrence] }),
  ).toMatchObject({
    observedFrom: start,
    passedAt: start + hour,
    recurrence: { id: "recurrence", at: start + 600_000, build },
  });
  const current = { ...rule, enabledAt: 0, id: "1", author: manager.sessionId, recurrence: true };
  expect(
    ruleWindow(current, [recurrence, { ...recurrence, id: "next", at: recurrence.at + 1 }], {
      ...passed,
      recurrence,
    }),
  ).toMatchObject({ ids: ["recurrence", "next"] });
});

it.effect(
  "restarts observation at the confirmed build, honors the configured observation window and keeps late old-build evidence out of the result",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const file = dir + "/policy.json";
      const sessions = yield* AuthSessions.AuthSessionRepository;
      yield* sessions.create({
        ...manager,
        subject: "paired",
        method: "bearer-access-token",
        issuedAt: yield* DateTime.now,
        expiresAt: DateTime.add(yield* DateTime.now, { days: 2 }),
        client: {
          deviceType: "desktop",
          ipAddress: null,
          label: null,
          userAgent: null,
          os: null,
          browser: null,
        },
      });
      const build = "b".repeat(40);
      const merge = "c".repeat(40);
      const policy = {
        environment,
        observationMs: 3_600_000,
        grants: [
          {
            session: manager.sessionId,
            manage: true,
            repository: true,
            repair: true,
            pullRequests: true,
          },
        ],
        repair: { target, runner: "/approved/broker", checkout: "/approved/t3" },
      };
      yield* fs.writeFileString(file, yield* encode(policy));
      const result = (code: number, stdout: string) => ({
        code: ChildProcessSpawner.ExitCode(code),
        stdout,
        stderr: "",
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutInvalidUtf8: false,
        stderrInvalidUtf8: false,
      });
      const layerFor = (runtime: string) =>
        IncidentCenter.layer.pipe(
          Layer.provide(ServerConfig.layerTest(dir, dir)),
          Layer.provide(
            Layer.succeed(HostProcess.Environment, {
              T3CODE_INCIDENT_POLICY: file,
              T3CODE_INCIDENT_BUILD: runtime,
              T3CODE_INCIDENT_SINGLE_INSTANCE: "1",
            }),
          ),
          Layer.provide(
            Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(environment),
            }),
          ),
          Layer.provide(
            Layer.succeed(ProcessRunner.ProcessRunner, {
              run: (input) => {
                if (input.command === "git") {
                  if (input.args.includes("remote")) {
                    return Effect.sync(() => result(0, target.repository));
                  }
                  if (input.args.includes("rev-parse")) {
                    return Effect.sync(() => result(0, target.base));
                  }
                  if (input.args.includes("--is-ancestor")) {
                    return Effect.sync(() => result(input.args.at(-1) === build ? 0 : 1, ""));
                  }
                  return Effect.sync(() => result(0, ""));
                }
                const stdin = input.stdin ?? "";
                if (input.args[0] === "start") {
                  const field = (name: string) =>
                    new RegExp(`"${name}":"([^"]+)"`).exec(stdin)?.[1] ?? "";
                  return Clock.currentTimeMillis.pipe(
                    Effect.map((now) =>
                      result(
                        0,
                        JSON.stringify({
                          environment: field("environment"),
                          incident: field("incident"),
                          session: field("session"),
                          target,
                          report: {
                            session: "completed",
                            tests: "passed",
                            revision: null,
                            pr: { number: 1, state: "merged", mergedAt: now, merge },
                          },
                        }),
                      ),
                    ),
                  );
                }
                return Effect.sync(() => result(0, ""));
              },
            }),
          ),
        );
      yield* Effect.gen(function* () {
        const center = yield* IncidentCenter.IncidentCenter;
        const roundOf = (key: string) =>
          center
            .read(manager, { session: manager.sessionId, key })
            .pipe(
              Effect.map((snapshot) => snapshot?.incidents.find((i) => i.key === key)?.rounds[0]),
            );
        yield* center.change(manager, { type: "toggle", enabled: true });
        yield* IncidentLog.record(site).pipe(Effect.withSpan("timer"));
        yield* center.change(manager, { type: "scan" });
        yield* center.change(manager, manual);
        yield* center.change(manager, { type: "scan" });
        expect(yield* roundOf(site)).toMatchObject({
          deployment: null,
          pending: "excluded",
          gap: null,
          observedFrom: null,
          passedAt: null,
        });
        const { repair: _repair, ...noCheckout } = policy;
        yield* fs.writeFileString(file, yield* encode(noCheckout));
        yield* center.change(manager, { type: "scan" });
        expect(yield* roundOf(site)).toMatchObject({
          pending: "unverified",
          gap: "unverified",
          passedAt: null,
        });
        yield* fs.writeFileString(file, yield* encode(policy));
      }).pipe(Effect.provide(layerFor(target.base)));
      const switchedAt = yield* Clock.currentTimeMillis;
      yield* TestClock.adjust("15 minutes");
      yield* Effect.gen(function* () {
        const center = yield* IncidentCenter.IncidentCenter;
        const sql = yield* SqlClient.SqlClient;
        const roundOf = (key: string) =>
          center
            .read(manager, { session: manager.sessionId, key })
            .pipe(
              Effect.map((snapshot) => snapshot?.incidents.find((i) => i.key === key)?.rounds[0]),
            );
        yield* center.change(manager, { type: "scan" });
        const started = yield* roundOf(site);
        expect(started).toMatchObject({
          deployment: { at: switchedAt + 15 * 60_000, build },
          gap: null,
          observedFrom: switchedAt + 15 * 60_000,
          passedAt: null,
        });
        expect(started?.pending).toBeUndefined();
        for (let i = 0; i < 3; i++) {
          yield* TestClock.adjust("15 minutes");
          yield* center.change(manager, { type: "scan" });
          expect((yield* roundOf(site))?.passedAt).toBeNull();
        }
        yield* TestClock.adjust("15 minutes");
        yield* center.change(manager, { type: "scan" });
        const passedAt = switchedAt + 75 * 60_000;
        expect(yield* roundOf(site)).toMatchObject({
          observedFrom: switchedAt + 15 * 60_000,
          passedAt,
        });
        const insert = (id: string, at: number, eventBuild: string) =>
          Effect.gen(function* () {
            const event = { id, at, site, version: "1", build: eventBuild, trace: null };
            yield* sql`INSERT INTO developer_runtime_log(environment,id,incident,occurred,event) VALUES(${environment},${id},${site},${at},${yield* encode(event).pipe(Effect.orDie)})`;
          });
        const oldAt = switchedAt + 10 * 60_000;
        yield* insert("late-old", oldAt, target.base);
        yield* center.change(manager, { type: "scan" });
        yield* center.change(manager, { type: "scan" });
        const afterOld = yield* roundOf(site);
        expect(afterOld).toMatchObject({ passedAt, recurrence: null });
        expect(afterOld?.recurrence).toBeNull();
        const recentAt = switchedAt + 20 * 60_000;
        yield* insert("late-v2", recentAt, build);
        yield* center.change(manager, { type: "scan" });
        const recurred = yield* roundOf(site);
        expect(recurred).toMatchObject({
          deployment: { at: switchedAt + 15 * 60_000, build },
          observedFrom: switchedAt + 15 * 60_000,
          passedAt,
          recurrence: { id: "late-v2", at: recentAt, build },
        });
        yield* fs.writeFileString(
          file,
          yield* encode({ ...policy, grants: policy.grants.map((g) => ({ ...g, manage: false })) }),
        );
        yield* TestClock.adjust("15 minutes");
        expect(yield* roundOf(site)).toMatchObject({
          gap: "unverified",
          observedFrom: null,
          passedAt: null,
          recurrence: { id: "late-v2", at: recentAt, build },
        });
        const [row] = yield* sql<{ count: number }>`
          SELECT json_extract(state,'$.incidents[0].count') AS count
          FROM developer_incident_state WHERE environment=${environment}`;
        expect(row?.count).toBe(3);
      }).pipe(Effect.provide(layerFor(build)));
    }).pipe(
      Effect.provide(
        AuthSessions.layer.pipe(
          Layer.provideMerge(Sqlite.layerMemory),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);
