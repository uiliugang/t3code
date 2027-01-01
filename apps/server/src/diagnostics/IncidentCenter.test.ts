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
import { observe, ruleCount, retryAllowed } from "./incidentPolicy.ts";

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
                  code: ChildProcessSpawner.ExitCode(0),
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
        yield* sessions.revoke({ sessionId: manager.sessionId, revokedAt: yield* DateTime.now });
        yield* record;
        expect(yield* sql`SELECT id FROM developer_runtime_log`).toHaveLength(5);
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
  expect(ruleCount(current, [1, 2, 11, 12], 13, reopened)).toBe(0);
  expect(ruleCount({ ...current, recurrence: true }, [1, 2, 11, 12], 13, reopened)).toBe(2);
});
