// @effect-diagnostics nodeBuiltinImport:off - Writes Firefox-shaped SQLite fixtures with the same native bindings Firefox uses.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { ManagedPolicyDocument, ZenCookieAutoSyncMapping } from "@t3tools/contracts";
import type { CookiesSetDetails, Session } from "electron";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as NodeSqlite from "node:sqlite";

import * as DesktopManagedPolicy from "../../app/DesktopManagedPolicy.ts";
import * as BrowserSession from "../BrowserSession.ts";
import * as ZenCookieAutoSync from "./ZenCookieAutoSync.ts";

const mapping: ZenCookieAutoSyncMapping = {
  sourceId: "zen",
  sourceProfileDirectory: "Profiles/zen.default",
  sourceContainerId: 0,
  targetProfileId: "default",
};

const allow = (): ManagedPolicyDocument => ({ schemaVersion: 1, organization: "T3" });
const deny = (): ManagedPolicyDocument => ({
  schemaVersion: 1,
  organization: "Acme",
  limits: { browserCookieImport: false },
});

const writeDatabase = (file: string, cookies: ReadonlyArray<{ name: string; value: string }>) =>
  Effect.sync(() => {
    const database = new NodeSqlite.DatabaseSync(file);
    database.exec("pragma user_version = 15");
    database.exec(`create table moz_cookies (
      host text, name text, value text, path text, expiry integer,
      isSecure integer, isHttpOnly integer, sameSite integer,
      originAttributes text not null default ''
    )`);
    const insert = database.prepare(
      "insert into moz_cookies (host, name, value, path, expiry, isSecure, isHttpOnly, sameSite, originAttributes) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const cookie of cookies) {
      insert.run("example.test", cookie.name, cookie.value, "/", 1_800_000_000, 1, 0, 1, "");
    }
    database.close();
  });

const insertCookies = (
  file: string,
  cookies: ReadonlyArray<{ readonly name: string; readonly value: string }>,
) =>
  Effect.sync(() => {
    const database = new NodeSqlite.DatabaseSync(file);
    const insert = database.prepare(
      "insert into moz_cookies (host, name, value, path, expiry, isSecure, isHttpOnly, sameSite, originAttributes) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const cookie of cookies) {
      insert.run("example.test", cookie.name, cookie.value, "/", 1_800_000_000, 1, 0, 1, "");
    }
    database.close();
  });

const cookieSession = () => {
  const written: Array<CookiesSetDetails> = [];
  let flushes = 0;
  const session = {
    cookies: {
      set: (details: CookiesSetDetails) => {
        written.push(details);
        return Promise.resolve();
      },
      flushStore: () => {
        flushes += 1;
        return Promise.resolve();
      },
    },
  } as unknown as Session;
  return { session, written, flushes: () => flushes };
};

const browserSessionLayer = (session: Session) =>
  Layer.succeed(
    BrowserSession.BrowserSession,
    BrowserSession.BrowserSession.of({
      getPartition: () => Effect.die("getPartition must not be reached"),
      isPartition: () => false,
      getSession: () => Effect.succeed(session),
      clearCookies: () => Effect.die("clearCookies must not be reached"),
      cookiesCleared: () => Effect.die("cookiesCleared must not be reached"),
      clearCache: () => Effect.die("clearCache must not be reached"),
    }),
  );

const withService = <A, E>(
  input: {
    readonly home: string;
    readonly session: Session;
    readonly policy: ManagedPolicyDocument;
    readonly policyLayer?: Layer.Layer<DesktopManagedPolicy.DesktopManagedPolicy>;
  },
  use: (service: ZenCookieAutoSync.ZenCookieAutoSync["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const service = yield* ZenCookieAutoSync.ZenCookieAutoSync;
    return yield* use(service);
  }).pipe(
    Effect.provide(
      ZenCookieAutoSync.layer.pipe(
        Layer.provide(browserSessionLayer(input.session)),
        Layer.provide(input.policyLayer ?? DesktopManagedPolicy.layerTest(input.policy)),
        Layer.provide(Layer.succeed(HostProcess.Environment, { HOME: input.home })),
        Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
        Layer.provide(NodeServices.layer),
      ),
    ),
    Effect.scoped,
  );

const zenFixture = Effect.fnUntraced(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-zen-sync-" });
  const root = `${home}/Library/Application Support/zen`;
  const profile = `${root}/Profiles/zen.default`;
  yield* fileSystem.makeDirectory(profile, { recursive: true });
  yield* fileSystem.writeFileString(
    `${root}/profiles.ini`,
    "[Profile0]\nName=Zen\nIsRelative=1\nPath=Profiles/zen.default\n",
  );
  yield* writeDatabase(`${profile}/cookies.sqlite`, [
    { name: "one", value: "v1" },
    { name: "two", value: "v2" },
  ]);
  return { home, profile, database: `${profile}/cookies.sqlite` };
});

const zenTwoProfileFixture = Effect.fnUntraced(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-zen-sync-" });
  const root = `${home}/Library/Application Support/zen`;
  const personal = `${root}/Profiles/zen.default`;
  const work = `${root}/Profiles/zen.work`;
  yield* fileSystem.makeDirectory(personal, { recursive: true });
  yield* fileSystem.makeDirectory(work, { recursive: true });
  yield* fileSystem.writeFileString(
    `${root}/profiles.ini`,
    [
      "[Profile0]",
      "Name=Personal",
      "IsRelative=1",
      "Path=Profiles/zen.default",
      "[Profile1]",
      "Name=Work",
      "IsRelative=1",
      "Path=Profiles/zen.work",
      "",
    ].join("\n"),
  );
  yield* writeDatabase(`${personal}/cookies.sqlite`, [
    { name: "one", value: "v1" },
    { name: "two", value: "v2" },
  ]);
  yield* writeDatabase(`${work}/cookies.sqlite`, [{ name: "three", value: "v3" }]);
  return { home };
});

describe("ZenCookieAutoSync", () => {
  it.effect("watches and reads nothing while disabled", () =>
    Effect.gen(function* () {
      const fixture = yield* zenFixture();
      const fake = cookieSession();
      yield* withService(
        { home: fixture.home, session: fake.session, policy: allow() },
        (service) =>
          Effect.gen(function* () {
            assert.isFalse((yield* service.getStatus).enabled);
            const result = yield* service.syncNow();
            assert.equal(result.imported, 0);
            yield* service.syncBeforeNavigate();
            assert.isFalse((yield* service.getStatus).enabled);
          }),
      );
      assert.lengthOf(fake.written, 0);
      assert.equal(fake.flushes(), 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("imports incrementally and skips unchanged files before navigation", () =>
    Effect.gen(function* () {
      const fixture = yield* zenFixture();
      const fake = cookieSession();
      yield* withService(
        { home: fixture.home, session: fake.session, policy: allow() },
        (service) =>
          Effect.gen(function* () {
            yield* service.configure({ environmentId: "env1", enabled: true, mappings: [mapping] });
            assert.isTrue((yield* service.getStatus).enabled);

            const first = yield* service.syncNow();
            assert.deepEqual(
              { imported: first.imported, skipped: first.skipped },
              {
                imported: 2,
                skipped: 0,
              },
            );
            assert.lengthOf(fake.written, 2);
            assert.equal(fake.flushes(), 1);

            const second = yield* service.syncNow();
            assert.equal(second.imported, 0);
            assert.lengthOf(fake.written, 2);

            const syncedAt = (yield* service.getStatus).lastSyncedAt;
            yield* service.syncBeforeNavigate("env1");
            assert.equal((yield* service.getStatus).lastSyncedAt, syncedAt);

            yield* insertCookies(fixture.database, [{ name: "three", value: "v3" }]);
            yield* service.syncBeforeNavigate("env1");
            assert.lengthOf(fake.written, 3);
            assert.deepEqual(fake.written.map((cookie) => cookie.name).sort(), [
              "one",
              "three",
              "two",
            ]);

            yield* service.configure({ environmentId: "env1", enabled: false, mappings: [] });
            assert.isFalse((yield* service.getStatus).enabled);
            assert.equal((yield* service.syncNow()).imported, 0);
            assert.lengthOf(fake.written, 3);
          }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a mapping whose profile directory is not in the source listing", () =>
    Effect.gen(function* () {
      const fixture = yield* zenFixture();
      const fake = cookieSession();
      yield* withService(
        { home: fixture.home, session: fake.session, policy: allow() },
        (service) =>
          Effect.gen(function* () {
            yield* service.configure({
              environmentId: "env1",
              enabled: true,
              mappings: [{ ...mapping, sourceProfileDirectory: "../../../etc" }],
            });
            // The saved path is rejected before any watcher, database read, or cookie write.
            assert.equal((yield* service.syncNow()).imported, 0);
            yield* service.syncBeforeNavigate("env1");
          }),
      );
      assert.lengthOf(fake.written, 0);
      assert.equal(fake.flushes(), 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("stops syncing when the policy changes to forbid cookie import", () =>
    Effect.gen(function* () {
      const fixture = yield* zenFixture();
      const fake = cookieSession();
      const policyRef = yield* Ref.make(allow());
      const policyLayer = Layer.succeed(
        DesktopManagedPolicy.DesktopManagedPolicy,
        DesktopManagedPolicy.DesktopManagedPolicy.of({
          read: Ref.get(policyRef).pipe(
            Effect.map((document) => ({ source: "/test/policy.json", document })),
          ),
        }),
      );
      yield* withService(
        { home: fixture.home, session: fake.session, policy: allow(), policyLayer },
        (service) =>
          Effect.gen(function* () {
            yield* service.configure({
              environmentId: "env1",
              enabled: true,
              mappings: [mapping],
            });
            assert.equal((yield* service.syncNow()).imported, 2);

            yield* Ref.set(policyRef, deny());
            const blocked = yield* service.syncNow();
            assert.equal(blocked.imported, 0);
            assert.isFalse((yield* service.getStatus).enabled);
          }),
      );
      assert.lengthOf(fake.written, 2);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports the total imported count across every mapping", () =>
    Effect.gen(function* () {
      const fixture = yield* zenTwoProfileFixture();
      const fake = cookieSession();
      yield* withService(
        { home: fixture.home, session: fake.session, policy: allow() },
        (service) =>
          Effect.gen(function* () {
            yield* service.configure({
              environmentId: "env1",
              enabled: true,
              mappings: [mapping, { ...mapping, sourceProfileDirectory: "Profiles/zen.work" }],
            });
            const result = yield* service.syncNow();
            assert.equal(result.imported, 3);
            // A later mapping that imports fewer cookies must not replace the aggregate.
            assert.equal((yield* service.getStatus).lastImported, 3);
          }),
      );
      assert.lengthOf(fake.written, 3);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses to start when the managed policy forbids browser cookie import", () =>
    Effect.gen(function* () {
      const fixture = yield* zenFixture();
      const fake = cookieSession();
      yield* withService({ home: fixture.home, session: fake.session, policy: deny() }, (service) =>
        Effect.gen(function* () {
          yield* service.configure({ environmentId: "env1", enabled: true, mappings: [mapping] });
          assert.isFalse((yield* service.getStatus).enabled);
          assert.equal((yield* service.syncNow()).imported, 0);
        }),
      );
      assert.lengthOf(fake.written, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
