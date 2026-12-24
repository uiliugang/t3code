import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import { make } from "./DesktopCloudSandbox.ts";

const storage = (backend: string) =>
  Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, {
    isEncryptionAvailable: Effect.succeed(true),
    selectedStorageBackend: Effect.succeedSome(backend),
    encryptString: (value) => Effect.succeed(Buffer.from(Buffer.from(value).toString("base64"))),
    decryptString: (bytes) =>
      Effect.succeed(Buffer.from(Buffer.from(bytes).toString(), "base64").toString()),
  });

it.effect("stores only encrypted credentials and matches the resolved endpoint exactly", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const enabled = yield* Ref.make(true);
    const sandbox = yield* make(dir, Ref.get(enabled));
    const target = {
      alias: "sandbox",
      hostname: "sandbox.example.test",
      username: "root",
      port: 2222,
    };
    yield* sandbox.save({
      host: "SANDBOX.example.test:2222",
      password: Redacted.make("fixture-password"),
    });
    assert.notInclude(
      yield* fs.readFileString(path.join(dir, "cloud-sandbox-ssh")),
      "fixture-password",
    );
    yield* Ref.set(enabled, false);
    assert.isUndefined(yield* sandbox.passwordFor(target));
    assert.deepEqual(yield* sandbox.get, [{ hostname: target.hostname, port: 2222 }]);
    yield* Ref.set(enabled, true);
    const restarted = yield* make(dir, Ref.get(enabled));
    assert.deepEqual(yield* restarted.get, [{ hostname: target.hostname, port: 2222 }]);
    assert.equal(Redacted.value((yield* restarted.passwordFor(target))!), "fixture-password");
    assert.isUndefined(
      yield* restarted.passwordFor({ ...target, hostname: "other.sandbox.example.test" }),
    );
    assert.isUndefined(yield* restarted.passwordFor({ ...target, port: 22 }));
    yield* restarted.save({ host: "sandbox.example.test:2222", previous: target });
    yield* restarted.save({ host: "sandbox.example.test" }).pipe(Effect.flip);
    yield* restarted.clear(target);
    yield* restarted.clear(target);
    assert.deepEqual(yield* restarted.get, []);
    assert.isUndefined(yield* restarted.passwordFor(target));
  }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, storage("keychain"))),
    Effect.provideService(HostProcess.Username, "root"),
  ),
);

it.effect("reads legacy credentials and updates or removes only the selected endpoint", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
    const legacy = { hostname: "sandbox.example.test", port: 22 };
    const second = { hostname: legacy.hostname, port: 2222 };
    const target = { ...legacy, alias: "sandbox", username: "root" };
    const credential = Schema.Struct({
      hostname: Schema.NonEmptyString,
      port: Schema.Int,
      password: Schema.RedactedFromValue(Schema.NonEmptyString),
    });
    const legacyFormat = Schema.fromJsonString(credential);
    const multiple = Schema.Array(credential);
    const file = path.join(dir, "cloud-sandbox-ssh");
    const readLegacy = fs
      .readFile(file)
      .pipe(
        Effect.flatMap(safeStorage.decryptString),
        Effect.flatMap(Schema.decodeEffect(legacyFormat)),
      );
    const contents = yield* Schema.encodeEffect(legacyFormat)({
      ...legacy,
      password: Redacted.make("legacy-password"),
    });
    yield* fs.writeFile(file, yield* safeStorage.encryptString(contents));
    const sandbox = yield* make(dir, Effect.succeed(true));
    assert.deepEqual(yield* sandbox.get, [legacy]);
    yield* sandbox.save({
      host: legacy.hostname,
      previous: legacy,
      password: Redacted.make("updated-password"),
    });
    assert.equal(Redacted.value((yield* readLegacy).password), "updated-password");
    yield* sandbox.save({ host: "sandbox.example.test:2222", password: Redacted.make("second") });
    const rollback = yield* fs
      .readFile(file)
      .pipe(
        Effect.flatMap(safeStorage.decryptString),
        Effect.flatMap(
          Schema.decodeEffect(Schema.fromJsonString(Schema.Union([multiple, credential]))),
        ),
      );
    const entries = "hostname" in rollback ? [rollback] : rollback;
    const edited = entries.map((entry) =>
      entry.port === legacy.port ? { ...entry, password: Redacted.make("rollback-edit") } : entry,
    );
    const arrayContents = yield* Schema.encodeEffect(Schema.fromJsonString(multiple))(edited);
    yield* fs.writeFile(file, yield* safeStorage.encryptString(arrayContents));
    const restarted = yield* make(dir, Effect.succeed(true));
    assert.deepEqual(yield* restarted.get, [legacy, second]);
    assert.equal(Redacted.value((yield* restarted.passwordFor(target))!), "rollback-edit");
    assert.equal(
      Redacted.value((yield* restarted.passwordFor({ ...target, ...second }))!),
      "second",
    );
    yield* restarted
      .save({
        host: "sandbox.example.test:2222",
        previous: legacy,
        password: Redacted.make("duplicate"),
      })
      .pipe(Effect.flip);
    yield* restarted.save({ host: "other.example.test", previous: legacy }).pipe(Effect.flip);
    yield* restarted.save({
      host: "other.example.test",
      previous: legacy,
      password: Redacted.make("replacement"),
    });
    assert.isUndefined(yield* restarted.passwordFor(target));
    yield* restarted.clear(second);
    assert.deepEqual(yield* restarted.get, [{ hostname: "other.example.test", port: 22 }]);
    assert.equal(Redacted.value((yield* readLegacy).password), "replacement");
  }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, storage("keychain"))),
    Effect.provideService(HostProcess.Username, "root"),
  ),
);

it.effect("reads the array format and promotes the remaining endpoint after removal", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
    const first = { hostname: "one.example.test", port: 22 };
    const second = { hostname: "two.example.test", port: 2222 };
    const encrypted = yield* safeStorage.encryptString(
      JSON.stringify([
        { ...first, password: "first" },
        { ...second, password: "second" },
      ]),
    );
    yield* fs.writeFile(path.join(dir, "cloud-sandbox-ssh"), encrypted);
    const sandbox = yield* make(dir, Effect.succeed(true));
    assert.deepEqual(yield* sandbox.get, [first, second]);
    yield* sandbox.clear(first);
    const restarted = yield* make(dir, Effect.succeed(true));
    assert.deepEqual(yield* restarted.get, [second]);
    const target = { ...second, alias: "two", username: "root" };
    assert.equal(Redacted.value((yield* restarted.passwordFor(target))!), "second");
  }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, storage("keychain"))),
    Effect.provideService(HostProcess.Username, "root"),
  ),
);

it.effect("refuses to write credentials using Electron's plaintext backend", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const sandbox = yield* make(dir, Effect.succeed(true));
    const failure = yield* sandbox
      .save({ host: "sandbox.example.test", password: Redacted.make("fixture-password") })
      .pipe(Effect.flip);
    assert.include(failure.message, "Secure credential storage");
    assert.isFalse(yield* fs.exists(path.join(dir, "cloud-sandbox-ssh")));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, storage("basic_text")))),
);

it.effect("resets an unreadable credential file so new servers can be saved", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const file = path.join(dir, "cloud-sandbox-ssh");
    yield* fs.writeFileString(file, "unreadable credential file");
    const sandbox = yield* make(dir, Effect.succeed(true));
    yield* sandbox.get.pipe(Effect.flip);
    yield* sandbox.reset;
    assert.isFalse(yield* fs.exists(file));
    assert.deepEqual(
      yield* sandbox.save({ host: "new.example.test", password: Redacted.make("new-password") }),
      [{ hostname: "new.example.test", port: 22 }],
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, storage("keychain")))),
);

it.effect("matches stored usernames and scopes legacy port-8089 credentials to root", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
    const encrypted = yield* safeStorage.encryptString(
      JSON.stringify([{ hostname: "192.0.2.10", port: 8089, password: "legacy-token" }]),
    );
    yield* fs.writeFile(path.join(dir, "cloud-sandbox-ssh"), encrypted);

    const sandbox = yield* make(dir, Effect.succeed(true));
    assert.equal(
      Redacted.value(
        (yield* sandbox.passwordFor({
          alias: "192.0.2.10",
          hostname: "192.0.2.10",
          port: 8089,
          username: "root",
        }))!,
      ),
      "legacy-token",
    );
    assert.isUndefined(
      yield* sandbox.passwordFor({
        alias: "192.0.2.10",
        hostname: "192.0.2.10",
        port: 8089,
        username: "alice",
      }),
    );
    assert.isUndefined(
      yield* sandbox.passwordFor({
        alias: "192.0.2.10",
        hostname: "192.0.2.10",
        port: 8089,
        username: null,
      }),
    );

    const saved = yield* sandbox.save({
      host: "192.0.2.11",
      port: 8089,
      username: "root",
      alias: "dev-workspace",
      password: Redacted.make("workspace-token"),
    });
    assert.deepEqual(saved[1], {
      hostname: "192.0.2.11",
      port: 8089,
      username: "root",
      alias: "dev-workspace",
    });
    assert.equal(
      Redacted.value(
        (yield* sandbox.passwordFor({
          alias: "dev-workspace",
          hostname: "192.0.2.11",
          port: 8089,
          username: "root",
        }))!,
      ),
      "workspace-token",
    );
    assert.isUndefined(
      yield* sandbox.passwordFor({
        alias: "dev-workspace",
        hostname: "192.0.2.11",
        port: 8089,
        username: "ubuntu",
      }),
    );
  }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, storage("keychain"))),
    Effect.provideService(HostProcess.Username, "alice"),
  ),
);

it.effect("matches legacy port-22 credentials to the system user and explicit users exactly", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
    const encrypted = yield* safeStorage.encryptString(
      JSON.stringify([
        { hostname: "192.0.2.20", port: 22, password: "port22-token" },
        { hostname: "192.0.2.21", port: 22, username: "root", password: "explicit-token" },
      ]),
    );
    yield* fs.writeFile(path.join(dir, "cloud-sandbox-ssh"), encrypted);

    const sandbox = yield* make(dir, Effect.succeed(true));
    const legacyTarget = { alias: "legacy", hostname: "192.0.2.20", port: 22 };
    assert.equal(
      Redacted.value((yield* sandbox.passwordFor({ ...legacyTarget, username: "alice" }))!),
      "port22-token",
    );
    assert.equal(
      Redacted.value((yield* sandbox.passwordFor({ ...legacyTarget, username: null }))!),
      "port22-token",
    );
    assert.isUndefined(yield* sandbox.passwordFor({ ...legacyTarget, username: "root" }));
    assert.isUndefined(yield* sandbox.passwordFor({ ...legacyTarget, username: "bob" }));

    const explicitTarget = { alias: "explicit", hostname: "192.0.2.21", port: 22 };
    assert.equal(
      Redacted.value((yield* sandbox.passwordFor({ ...explicitTarget, username: "root" }))!),
      "explicit-token",
    );
    assert.isUndefined(yield* sandbox.passwordFor({ ...explicitTarget, username: null }));
    assert.isUndefined(yield* sandbox.passwordFor({ ...explicitTarget, username: "alice" }));
  }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, storage("keychain"))),
    Effect.provideService(HostProcess.Username, "alice"),
  ),
);

it.effect("requires a new password when an edit changes the effective username", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const sandbox = yield* make(dir, Effect.succeed(true));
    const previous = { hostname: "192.0.2.30", port: 8089, username: "root" };
    yield* sandbox.save({
      host: "192.0.2.30",
      port: 8089,
      username: "root",
      password: Redacted.make("root-token"),
    });
    const failure = yield* sandbox
      .save({
        host: "192.0.2.30",
        port: 8089,
        username: "alice",
        previous,
      })
      .pipe(Effect.flip);
    assert.include(failure.message, "username changed");
    const saved = yield* sandbox.save({
      host: "192.0.2.30",
      port: 8089,
      username: "alice",
      previous,
      password: Redacted.make("alice-token"),
    });
    assert.deepEqual(saved, [{ hostname: "192.0.2.30", port: 8089, username: "alice" }]);
    assert.equal(
      Redacted.value(
        (yield* sandbox.passwordFor({
          alias: "192.0.2.30",
          hostname: "192.0.2.30",
          port: 8089,
          username: "alice",
        }))!,
      ),
      "alice-token",
    );
  }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, storage("keychain"))),
    Effect.provideService(HostProcess.Username, "alice"),
  ),
);

it.effect("stores and edits bare IPv6 endpoints with an explicit port", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const sandbox = yield* make(dir, Effect.succeed(true));
    const saved = yield* sandbox.save({
      host: "[::1]:8089",
      port: 8089,
      username: "alice",
      password: Redacted.make("ipv6-token"),
    });
    assert.deepEqual(saved, [{ hostname: "::1", port: 8089, username: "alice" }]);
    const previous = { hostname: "::1", port: 8089, username: "alice" };
    yield* sandbox.save({
      host: previous.hostname,
      port: previous.port,
      username: previous.username,
      previous,
    });
    assert.equal(
      Redacted.value(
        (yield* sandbox.passwordFor({
          alias: "[::1]:8089",
          hostname: "::1",
          port: 8089,
          username: "alice",
        }))!,
      ),
      "ipv6-token",
    );
  }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, storage("keychain"))),
    Effect.provideService(HostProcess.Username, "alice"),
  ),
);
