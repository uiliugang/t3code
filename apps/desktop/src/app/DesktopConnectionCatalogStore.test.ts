import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ConnectionCatalogDocument } from "@t3tools/client-runtime/platform";
import { EnvironmentId, type PersistedSavedEnvironmentRecord } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopSavedEnvironments from "../settings/DesktopSavedEnvironments.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopConnectionCatalogStore from "./DesktopConnectionCatalogStore.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();
const decodeConnectionCatalog = Schema.decodeEffect(
  Schema.fromJsonString(ConnectionCatalogDocument),
);
const encodeLegacySavedEnvironments = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ version: Schema.Literal(1), records: Schema.Array(Schema.Unknown) }),
  ),
);
type EncryptionAvailabilityProbe = boolean | (() => Effect.Effect<boolean>);

// `key` models Electron's os_crypt key: replacing it orphans everything encrypted before.
function layerSafeStorageFor(
  available: EncryptionAvailabilityProbe,
  key: Ref.Ref<string> | null = null,
  decrypts?: { count: number },
) {
  const prefix = Effect.gen(function* () {
    return key === null ? "encrypted:" : `encrypted:${yield* Ref.get(key)}:`;
  });
  const isEncryptionAvailable =
    typeof available === "boolean" ? Effect.succeed(available) : Effect.suspend(available);
  return Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, {
    isEncryptionAvailable,
    encryptString: (value) =>
      prefix.pipe(Effect.map((current) => textEncoder.encode(`${current}${value}`))),
    decryptString: (value) => {
      if (decrypts !== undefined) {
        decrypts.count += 1;
      }
      return Effect.gen(function* () {
        const decoded = textDecoder.decode(value);
        const current = yield* prefix;
        if (!decoded.startsWith(current)) {
          return yield* new ElectronSafeStorage.ElectronSafeStorageDecryptError({
            cause: new Error("invalid encrypted catalog"),
          });
        }
        return decoded.slice(current.length);
      });
    },
    selectedStorageBackend: Effect.succeedNone,
  } satisfies ElectronSafeStorage.ElectronSafeStorage["Service"]);
}

function layerFor(
  baseDir: string,
  encryptionAvailable: EncryptionAvailabilityProbe = true,
  key: Ref.Ref<string> | null = null,
  fileSystemLayer: Layer.Layer<FileSystem.FileSystem> = NodeServices.layer,
  decrypts?: { count: number },
) {
  const layerEnvironment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: "darwin",
    processArch: "arm64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ T3CODE_HOME: baseDir })),
    ),
  );
  const layerSafeStorage = layerSafeStorageFor(encryptionAvailable, key, decrypts);
  const layerDependencies = Layer.mergeAll(
    layerEnvironment,
    layerSafeStorage,
    NodeServices.layer,
    NodeCrypto.layer,
    fileSystemLayer,
  );
  const layerSavedEnvironments = DesktopSavedEnvironments.layer.pipe(
    Layer.provideMerge(layerDependencies),
  );

  return DesktopConnectionCatalogStore.layer.pipe(
    Layer.provideMerge(layerSavedEnvironments),
    Layer.provideMerge(layerDependencies),
  );
}

const withStore = <A, E, R>(
  effect: Effect.Effect<A, E, R | DesktopConnectionCatalogStore.DesktopConnectionCatalogStore>,
  encryptionAvailable: EncryptionAvailabilityProbe = true,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-desktop-connection-catalog-test-",
    });
    return yield* effect.pipe(Effect.provide(layerFor(baseDir, encryptionAvailable)));
  }).pipe(Effect.provide(NodeServices.layer));

describe("DesktopConnectionCatalogStore", () => {
  const emptyCatalog =
    '{"schemaVersion":1,"targets":[],"profiles":[],"credentials":[],"remoteDpopTokens":[],"disabledEnvironmentIds":[]}';

  it.effect("persists and reads an encrypted connection catalog", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
        const catalog = '{"schemaVersion":1,"targets":[]}';

        assert.isTrue(yield* store.set(catalog));
        assert.deepStrictEqual(yield* store.get, Option.some(catalog));
      }),
    ),
  );

  it.effect("does not persist when secure storage is unavailable", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
        assert.isFalse(yield* store.set("{}"));
        assert.deepStrictEqual(yield* store.get, Option.none());
      }),
      false,
    ),
  );

  // The store delegates the probe to ElectronSafeStorage, which owns coalescing and caching, so
  // every catalog operation must reach the service instead of short-circuiting locally.
  it.effect("asks the shared safe-storage service for availability on every operation", () => {
    let probes = 0;
    return withStore(
      Effect.gen(function* () {
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
        const catalog = '{"schemaVersion":1,"targets":[]}';

        assert.isTrue(yield* store.set(catalog));
        assert.deepStrictEqual(yield* store.get, Option.some(catalog));
        const concurrent = yield* Effect.all([store.get, store.set(catalog), store.get], {
          concurrency: "unbounded",
        });
        assert.deepStrictEqual(concurrent, [Option.some(catalog), true, Option.some(catalog)]);
        assert.strictEqual(probes, 5);
      }),
      () => {
        probes += 1;
        return Effect.succeed(true);
      },
    );
  });

  it.effect("proceeds when the shared availability probe recovers", () => {
    let probes = 0;
    let available = false;
    return withStore(
      Effect.gen(function* () {
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
        const catalog = '{"schemaVersion":1,"targets":[]}';

        assert.isFalse(yield* store.set(catalog));
        assert.deepStrictEqual(yield* store.get, Option.none());

        available = true;
        assert.isTrue(yield* store.set(catalog));
        assert.deepStrictEqual(yield* store.get, Option.some(catalog));
        assert.strictEqual(probes, 4);
      }),
      () => {
        probes += 1;
        return Effect.succeed(available);
      },
    );
  });

  it.effect("decrypts an unchanged catalog once across repeated reads", () => {
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-connection-catalog-test-",
      });
      const decrypts = { count: 0 };
      const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore.pipe(
        Effect.provide(layerFor(baseDir, true, null, NodeServices.layer, decrypts)),
      );

      assert.isTrue(yield* store.set(emptyCatalog));
      assert.deepStrictEqual(yield* store.get, Option.some(emptyCatalog));
      assert.deepStrictEqual(yield* store.get, Option.some(emptyCatalog));
      assert.deepStrictEqual(yield* store.get, Option.some(emptyCatalog));
      assert.strictEqual(decrypts.count, 1);
    }).pipe(Effect.provide(NodeServices.layer));
  });

  it.effect("re-reads the catalog when the file is replaced outside the store", () => {
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-connection-catalog-test-",
      });
      const decrypts = { count: 0 };
      const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore.pipe(
        Effect.provide(layerFor(baseDir, true, null, NodeServices.layer, decrypts)),
      );
      const catalogPath = path.join(baseDir, "userdata", "connection-catalog.json");

      assert.isTrue(yield* store.set(emptyCatalog));
      assert.deepStrictEqual(yield* store.get, Option.some(emptyCatalog));
      assert.strictEqual(decrypts.count, 1);

      const replacement = '{"schemaVersion":1,"targets":[],"profiles":[]}';
      const encryptedCatalog = Base64.encode(textEncoder.encode(`encrypted:${replacement}`));
      yield* fileSystem.writeFileString(
        catalogPath,
        `${JSON.stringify({ version: 1, encryptedCatalog })}\n`,
      );

      assert.deepStrictEqual(yield* store.get, Option.some(replacement));
      assert.strictEqual(decrypts.count, 2);
    }).pipe(Effect.provide(NodeServices.layer));
  });

  // An atomic replace can produce the same size and millisecond; only the inode reveals it.
  it.effect("re-reads a catalog replaced with the same size at the same mtime", () => {
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-connection-catalog-test-",
      });
      const decrypts = { count: 0 };
      const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore.pipe(
        Effect.provide(layerFor(baseDir, true, null, NodeServices.layer, decrypts)),
      );
      const catalogPath = path.join(baseDir, "userdata", "connection-catalog.json");

      const pinnedMtimeSeconds = 1_700_000_000;
      assert.isTrue(yield* store.set(emptyCatalog));
      yield* fileSystem.utimes(catalogPath, pinnedMtimeSeconds, pinnedMtimeSeconds);
      assert.deepStrictEqual(yield* store.get, Option.some(emptyCatalog));
      assert.strictEqual(decrypts.count, 1);

      const before = yield* fileSystem.stat(catalogPath);
      const replacement = emptyCatalog.replace('"schemaVersion":1', '"schemaVersion":2');
      assert.strictEqual(replacement.length, emptyCatalog.length);
      const encryptedCatalog = Base64.encode(textEncoder.encode(`encrypted:${replacement}`));
      const tempPath = `${catalogPath}.replacement`;
      yield* fileSystem.writeFileString(
        tempPath,
        `${JSON.stringify({ version: 1, encryptedCatalog })}\n`,
      );
      yield* fileSystem.utimes(tempPath, pinnedMtimeSeconds, pinnedMtimeSeconds);
      yield* fileSystem.rename(tempPath, catalogPath);

      const after = yield* fileSystem.stat(catalogPath);
      assert.strictEqual(Number(after.size), Number(before.size));
      assert.strictEqual(Option.getOrThrow(after.mtime).getTime(), pinnedMtimeSeconds * 1000);
      assert.notStrictEqual(Option.getOrThrow(after.ino), Option.getOrThrow(before.ino));

      assert.deepStrictEqual(yield* store.get, Option.some(replacement));
      assert.strictEqual(decrypts.count, 2);
    }).pipe(Effect.provide(NodeServices.layer));
  });

  // A `get` that overlaps a save caches the old file; the save must not leave that entry usable
  // even when its own write happens to keep the same mtime, size and inode.
  it.effect("does not keep a catalog read during a save that rewrites the same stamp", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-connection-catalog-test-",
      });
      const catalogPath = path.join(baseDir, "userdata", "connection-catalog.json");
      const pinnedMtimeSeconds = 1_700_000_000;
      const renameStarted = yield* Deferred.make<void>();
      const renameRelease = yield* Deferred.make<void>();
      let pauseRename = false;
      const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore.pipe(
        Effect.provide(
          layerFor(
            baseDir,
            true,
            null,
            Layer.succeed(FileSystem.FileSystem, {
              ...fileSystem,
              // Rewrite in place so the replacement keeps the pinned inode, like a same-stamp
              // overwrite that atomic-replace detection cannot tell apart.
              rename: (from, to) =>
                pauseRename && to === catalogPath
                  ? Effect.gen(function* () {
                      yield* Deferred.succeed(renameStarted, undefined);
                      yield* Deferred.await(renameRelease);
                      const contents = yield* fileSystem.readFileString(from);
                      yield* fileSystem.writeFileString(to, contents);
                      yield* fileSystem.utimes(to, pinnedMtimeSeconds, pinnedMtimeSeconds);
                      yield* fileSystem.remove(from, { force: true });
                    })
                  : fileSystem.rename(from, to),
            }),
          ),
        ),
      );

      const initialCatalog = emptyCatalog;
      const nextCatalog = emptyCatalog.replace('"schemaVersion":1', '"schemaVersion":2');
      assert.strictEqual(nextCatalog.length, initialCatalog.length);
      assert.isTrue(yield* store.set(initialCatalog));
      yield* fileSystem.utimes(catalogPath, pinnedMtimeSeconds, pinnedMtimeSeconds);
      const before = yield* fileSystem.stat(catalogPath);

      pauseRename = true;
      const saving = yield* Effect.forkChild(store.set(nextCatalog));
      yield* Deferred.await(renameStarted);
      // Reads and caches the old file while the save is still waiting to replace it.
      assert.deepStrictEqual(yield* store.get, Option.some(initialCatalog));

      yield* Deferred.succeed(renameRelease, undefined);
      assert.isTrue(yield* Fiber.join(saving));

      const after = yield* fileSystem.stat(catalogPath);
      assert.strictEqual(Option.getOrThrow(after.mtime).getTime(), pinnedMtimeSeconds * 1000);
      assert.strictEqual(Number(after.size), Number(before.size));
      assert.strictEqual(Option.getOrThrow(after.ino), Option.getOrThrow(before.ino));

      assert.deepStrictEqual(yield* store.get, Option.some(nextCatalog));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not serve a cached catalog once encryption becomes unavailable", () => {
    let available = true;
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-connection-catalog-test-",
      });
      const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore.pipe(
        Effect.provide(layerFor(baseDir, () => Effect.succeed(available))),
      );

      assert.isTrue(yield* store.set(emptyCatalog));
      assert.deepStrictEqual(yield* store.get, Option.some(emptyCatalog));

      available = false;
      assert.deepStrictEqual(yield* store.get, Option.none());

      available = true;
      assert.deepStrictEqual(yield* store.get, Option.some(emptyCatalog));
    }).pipe(Effect.provide(NodeServices.layer));
  });

  it.effect("migrates legacy relay, SSH, bearer profile, and credential data", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const records: readonly PersistedSavedEnvironmentRecord[] = [
          {
            environmentId: EnvironmentId.make("relay-environment"),
            label: "Relay",
            httpBaseUrl: "https://relay.example.com/",
            wsBaseUrl: "wss://relay.example.com/",
            createdAt: "2026-06-01T00:00:00.000Z",
            lastConnectedAt: null,
            relayManaged: { relayUrl: "https://relay-control.example.com/" },
          },
          {
            environmentId: EnvironmentId.make("ssh-environment"),
            label: "SSH",
            httpBaseUrl: "http://127.0.0.1:41773/",
            wsBaseUrl: "ws://127.0.0.1:41773/",
            createdAt: "2026-06-02T00:00:00.000Z",
            lastConnectedAt: null,
            desktopSsh: {
              alias: "devbox",
              hostname: "devbox.example.com",
              username: "julius",
              port: 22,
            },
          },
          {
            environmentId: EnvironmentId.make("bearer-environment"),
            label: "Bearer",
            httpBaseUrl: "https://bearer.example.com/",
            wsBaseUrl: "wss://bearer.example.com/",
            createdAt: "2026-06-03T00:00:00.000Z",
            lastConnectedAt: null,
          },
        ];
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          environment.savedEnvironmentRegistryPath,
          yield* encodeLegacySavedEnvironments({
            version: 1,
            records: records.map((record) =>
              record.environmentId === "bearer-environment"
                ? {
                    ...record,
                    encryptedBearerToken: Base64.encode(
                      textEncoder.encode("encrypted:legacy-token"),
                    ),
                  }
                : record,
            ),
          }),
        );

        const migrated = yield* store.get;
        assert.isTrue(Option.isSome(migrated));
        if (Option.isNone(migrated)) {
          return;
        }
        const catalog = yield* decodeConnectionCatalog(migrated.value);

        assert.deepInclude(catalog.targets[0], {
          _tag: "RelayConnectionTarget",
          environmentId: EnvironmentId.make("relay-environment"),
          label: "Relay",
        });
        assert.deepInclude(catalog.targets[1], {
          _tag: "SshConnectionTarget",
          environmentId: EnvironmentId.make("ssh-environment"),
          label: "SSH",
          connectionId: "ssh:ssh-environment",
        });
        assert.deepInclude(catalog.targets[2], {
          _tag: "BearerConnectionTarget",
          environmentId: EnvironmentId.make("bearer-environment"),
          label: "Bearer",
          connectionId: "bearer:bearer-environment",
        });
        assert.deepInclude(catalog.profiles[0], {
          _tag: "SshConnectionProfile",
          connectionId: "ssh:ssh-environment",
          environmentId: EnvironmentId.make("ssh-environment"),
          label: "SSH",
          target: {
            alias: "devbox",
            hostname: "devbox.example.com",
            username: "julius",
            port: 22,
          },
        });
        assert.deepInclude(catalog.profiles[1], {
          _tag: "BearerConnectionProfile",
          connectionId: "bearer:bearer-environment",
          environmentId: EnvironmentId.make("bearer-environment"),
          label: "Bearer",
          httpBaseUrl: "https://bearer.example.com/",
          wsBaseUrl: "wss://bearer.example.com/",
        });
        assert.equal(catalog.credentials.length, 1);
        assert.equal(catalog.credentials[0]?.connectionId, "bearer:bearer-environment");
        assert.equal(catalog.credentials[0]?.credential._tag, "BearerConnectionCredential");
        if (catalog.credentials[0]?.credential._tag === "BearerConnectionCredential") {
          assert.equal(catalog.credentials[0].credential.token, "legacy-token");
        }

        yield* fileSystem.writeFileString(
          environment.savedEnvironmentRegistryPath,
          '{"version":1,"records":[]}',
        );
        assert.deepEqual(yield* store.get, migrated);
      }),
    ),
  );

  it.effect("surfaces malformed catalog documents without deleting them", () =>
    withStore(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
        const catalogPath = path.join(environment.stateDir, "connection-catalog.json");
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(catalogPath, "{not-json");

        const error = yield* store.get.pipe(Effect.flip);
        assert.instanceOf(
          error,
          DesktopConnectionCatalogStore.DesktopConnectionCatalogStoreDocumentDecodeError,
        );
        assert.equal(error.catalogPath, catalogPath);
        assert.exists(error.cause);
        assert.equal(yield* fileSystem.readFileString(catalogPath), "{not-json");
      }),
    ),
  );

  it.effect("preserves a catalog encrypted with a lost key and starts a fresh one", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-connection-catalog-test-",
      });
      const key = yield* Ref.make("original-key");
      const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore.pipe(
        Effect.provide(layerFor(baseDir, true, key)),
      );
      const stateDir = path.join(baseDir, "userdata");
      const catalogPath = path.join(stateDir, "connection-catalog.json");
      assert.isTrue(yield* store.set('{"schemaVersion":1,"targets":[]}'));
      const original = yield* fileSystem.readFileString(catalogPath);
      yield* Ref.set(key, "regenerated-key");

      const results = yield* Effect.all([store.get, store.get], { concurrency: "unbounded" });
      assert.deepStrictEqual(results, [Option.none(), Option.none()]);
      const findBackups = Effect.gen(function* () {
        const backups: Array<string> = [];
        for (const name of yield* fileSystem.readDirectory(stateDir)) {
          const entryPath = path.join(stateDir, name);
          if (
            entryPath !== catalogPath &&
            (yield* fileSystem.readFileString(entryPath)) === original
          ) {
            backups.push(entryPath);
          }
        }
        return backups;
      });
      assert.equal((yield* findBackups).length, 1);

      const fresh = '{"schemaVersion":1,"targets":[],"profiles":[]}';
      assert.isTrue(yield* store.set(fresh));
      assert.deepStrictEqual(yield* store.get, Option.some(fresh));
      assert.equal((yield* findBackups).length, 1);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves the undecryptable catalog even when a save replaces it mid-read", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-connection-catalog-test-",
      });
      const key = yield* Ref.make("original-key");
      const writer = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore.pipe(
        Effect.provide(layerFor(baseDir, true, key)),
      );
      assert.isTrue(yield* writer.set(emptyCatalog));
      const stateDir = path.join(baseDir, "userdata");
      const catalogPath = path.join(stateDir, "connection-catalog.json");
      const original = yield* fileSystem.readFileString(catalogPath);
      const readerKey = yield* Ref.make("regenerated-key");
      const preserving = yield* Deferred.make<void>();
      const saved = yield* Deferred.make<void>();
      const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore.pipe(
        Effect.provide(
          layerFor(
            baseDir,
            true,
            readerKey,
            Layer.succeed(FileSystem.FileSystem, {
              ...fileSystem,
              exists: (entryPath) =>
                entryPath.endsWith(".undecryptable")
                  ? Deferred.succeed(preserving, undefined).pipe(
                      Effect.andThen(Deferred.await(saved)),
                      Effect.andThen(fileSystem.exists(entryPath)),
                    )
                  : fileSystem.exists(entryPath),
            }),
          ),
        ),
      );
      const read = yield* Effect.forkChild(store.get);
      yield* Deferred.await(preserving);
      assert.isTrue(yield* writer.set(`${emptyCatalog}\n`));
      yield* Deferred.succeed(saved, undefined);
      assert.deepStrictEqual(yield* Fiber.join(read), Option.none());

      const backups = (yield* fileSystem.readDirectory(stateDir)).filter((name) =>
        name.endsWith(".undecryptable"),
      );
      assert.equal(backups.length, 1);
      assert.equal(
        yield* fileSystem.readFileString(path.join(stateDir, backups[0] ?? "")),
        original,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps an undecryptable catalog in place when it cannot be preserved", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-connection-catalog-test-",
      });
      const key = yield* Ref.make("original-key");
      const writable = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore.pipe(
        Effect.provide(layerFor(baseDir, true, key)),
      );
      const catalogPath = path.join(baseDir, "userdata", "connection-catalog.json");
      assert.isTrue(yield* writable.set('{"schemaVersion":1,"targets":[]}'));
      const original = yield* fileSystem.readFileString(catalogPath);
      const writeFailure = (method: string) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method,
            pathOrDescriptor: catalogPath,
          }),
        );
      const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore.pipe(
        Effect.provide(
          layerFor(
            baseDir,
            true,
            key,
            Layer.succeed(FileSystem.FileSystem, {
              ...fileSystem,
              copy: () => writeFailure("copy"),
              copyFile: () => writeFailure("copyFile"),
              link: () => writeFailure("link"),
              remove: () => writeFailure("remove"),
              rename: () => writeFailure("rename"),
              writeFile: () => writeFailure("writeFile"),
              writeFileString: () => writeFailure("writeFileString"),
            }),
          ),
        ),
      );
      yield* Ref.set(key, "regenerated-key");

      const error = yield* store.get.pipe(Effect.flip);
      assert.instanceOf(
        error,
        DesktopConnectionCatalogStore.DesktopConnectionCatalogStoreWriteError,
      );
      assert.equal(error.operation, "preserve-undecryptable-catalog");
      const saveError = yield* store.set(emptyCatalog).pipe(Effect.flip);
      assert.equal(saveError.operation, "preserve-undecryptable-catalog");
      assert.isFalse(
        (yield* fileSystem.readDirectory(path.dirname(catalogPath))).some((name) =>
          name.endsWith(".undecryptable"),
        ),
      );
      assert.equal(yield* fileSystem.readFileString(catalogPath), original);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  const savedFilesHolding = Effect.fn(function* (stateDir: string, contents: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const kept: string[] = [];
    for (const name of yield* fileSystem.readDirectory(stateDir)) {
      const file = path.join(stateDir, name);
      if ((yield* fileSystem.stat(file)).type !== "File") continue;
      if ((yield* fileSystem.readFileString(file)) === contents) kept.push(name);
    }
    return kept;
  });

  it.effect("keeps a catalog this build cannot decode when the next save replaces it", () =>
    withStore(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
        const catalogPath = path.join(environment.stateDir, "connection-catalog.json");
        assert.isTrue(
          yield* store.set(
            '{"schemaVersion":1,"targets":[{"_tag":"FutureConnectionTarget","environmentId":"remote"}],"profiles":[],"credentials":[],"remoteDpopTokens":[],"disabledEnvironmentIds":[]}',
          ),
        );
        const original = yield* fileSystem.readFileString(catalogPath);

        yield* store.get;
        assert.isTrue(yield* store.set(emptyCatalog));

        assert.isNotEmpty(yield* savedFilesHolding(environment.stateDir, original));
      }),
    ),
  );

  it.effect("preserves the original catalog when saving after key loss without reading first", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-connection-catalog-test-",
      });
      const key = yield* Ref.make("original-key");
      const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore.pipe(
        Effect.provide(layerFor(baseDir, true, key)),
      );
      const stateDir = path.join(baseDir, "userdata");
      const catalogPath = path.join(stateDir, "connection-catalog.json");
      assert.isTrue(yield* store.set(emptyCatalog));
      const original = JSON.stringify(
        JSON.parse(yield* fileSystem.readFileString(catalogPath)),
        null,
        2,
      );
      yield* fileSystem.writeFileString(catalogPath, original);

      yield* Ref.set(key, "regenerated-key");
      assert.isTrue(yield* store.set(emptyCatalog));

      const backups = yield* savedFilesHolding(stateDir, original);
      assert.equal(backups.length, 1);
      assert.isTrue(backups[0]?.endsWith(".undecryptable"));
      assert.deepStrictEqual(yield* store.get, Option.some(emptyCatalog));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
