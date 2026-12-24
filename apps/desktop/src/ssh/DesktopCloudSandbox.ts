import {
  matchesCloudSandboxCredential,
  parseDesktopCloudSandboxEndpoint,
  type DesktopCloudSandboxConfig,
  type DesktopSshEnvironmentTarget,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";

const StoredCredential = Schema.Struct({
  hostname: Schema.NonEmptyString,
  port: Schema.Int,
  username: Schema.optionalKey(Schema.NonEmptyString),
  alias: Schema.optionalKey(Schema.NonEmptyString),
  password: Schema.RedactedFromValue(Schema.NonEmptyString),
});
const StoredConfigs = Schema.Array(StoredCredential);
const StoredFile = Schema.fromJsonString(Schema.Union([StoredConfigs, StoredCredential]));
const decodeStoredConfig = Schema.decodeEffect(StoredFile);
const encodeStoredConfig = Schema.encodeEffect(StoredFile);

class CloudSandboxError extends Schema.TaggedError<
  CloudSandboxError,
  { readonly brand: unique symbol }
>()("CloudSandboxError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
const isCloudSandboxError = Schema.is(CloudSandboxError);

function sameEndpoint(left: DesktopCloudSandboxConfig, right: DesktopCloudSandboxConfig) {
  return left.hostname === right.hostname && left.port === right.port;
}

const metadata = (stored: typeof StoredConfigs.Type): readonly DesktopCloudSandboxConfig[] =>
  stored.map(({ hostname, port, username, alias }) => ({
    hostname,
    port,
    ...(username !== undefined ? { username } : {}),
    ...(alias !== undefined ? { alias } : {}),
  }));

export class DesktopCloudSandbox extends Context.Service<
  DesktopCloudSandbox,
  {
    readonly get: Effect.Effect<readonly DesktopCloudSandboxConfig[], CloudSandboxError>;
    readonly save: (input: {
      readonly host: string;
      readonly port?: number;
      readonly username?: string | null;
      readonly alias?: string | null;
      readonly previous?: DesktopCloudSandboxConfig;
      readonly password?: Redacted.Redacted<string>;
    }) => Effect.Effect<readonly DesktopCloudSandboxConfig[], CloudSandboxError>;
    readonly clear: (
      target: DesktopCloudSandboxConfig,
    ) => Effect.Effect<readonly DesktopCloudSandboxConfig[], CloudSandboxError>;
    readonly reset: Effect.Effect<void, CloudSandboxError>;
    readonly passwordFor: (
      target: DesktopSshEnvironmentTarget,
    ) => Effect.Effect<Redacted.Redacted<string> | undefined, CloudSandboxError>;
  }
>()("@t3tools/desktop/ssh/DesktopCloudSandbox") {}

export const make = Effect.fn("desktop.cloudSandbox.make")(function* (
  stateDir: string,
  enabled: Effect.Effect<boolean>,
) {
  const storage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(stateDir, "cloud-sandbox-ssh");
  const lock = yield* Semaphore.make(1);
  const protect = Effect.gen(function* () {
    const backend = yield* storage.selectedStorageBackend;
    const available = yield* storage.isEncryptionAvailable.pipe(Effect.orElseSucceed(() => false));
    if (!available || Option.contains(backend, "basic_text")) {
      return yield* new CloudSandboxError({ message: "Secure credential storage is unavailable." });
    }
  });
  const read = Effect.fn("desktop.cloudSandbox.read")(
    function* (): Effect.fn.Return<typeof StoredConfigs.Type, unknown> {
      const bytes = yield* fs.readFile(file).pipe(
        Effect.asSome,
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeedNone,
        ),
      );
      if (Option.isNone(bytes)) return [];
      yield* protect;
      const contents = yield* storage.decryptString(bytes.value);
      const stored = yield* decodeStoredConfig(contents);
      return "hostname" in stored ? [stored] : stored;
    },
    Effect.mapError(
      (cause) =>
        new CloudSandboxError({ message: "Could not read the Cloud Sandbox credential.", cause }),
    ),
  );

  const write = Effect.fn("desktop.cloudSandbox.write")(function* (
    stored: typeof StoredConfigs.Type,
  ) {
    if (stored.length === 0) {
      yield* fs.remove(file, { force: true });
      return;
    }
    yield* protect;
    const contents = yield* encodeStoredConfig(stored.length === 1 ? stored[0]! : stored);
    const encrypted = yield* storage.encryptString(contents);
    yield* fs.makeDirectory(stateDir, { recursive: true });
    const temp = yield* fs.makeTempFileScoped({
      directory: stateDir,
      prefix: "cloud-sandbox-ssh-",
    });
    yield* fs.writeFile(temp, encrypted, { mode: 0o600 });
    yield* fs.rename(temp, file);
  }, Effect.scoped);

  return DesktopCloudSandbox.of({
    get: read().pipe(Effect.map(metadata)),
    save: Effect.fn("desktop.cloudSandbox.save")(
      function* (input) {
        const next = parseDesktopCloudSandboxEndpoint(input.host, input.port ?? 22);
        if (next === null)
          return yield* new CloudSandboxError({ message: "Enter a valid SSH host and port." });
        const stored = yield* read();
        const existing = stored.find((entry) => sameEndpoint(entry, next));
        const previous = input.previous ?? next;
        const unchanged = sameEndpoint(previous, next);
        if (existing && (!input.previous || !unchanged)) {
          return yield* new CloudSandboxError({
            message: "This SSH endpoint is already configured.",
          });
        }
        const nextUsername =
          input.username === undefined
            ? unchanged
              ? existing?.username
              : undefined
            : input.username?.trim() || undefined;
        const normalizedUsername = (value: string | undefined, port: number) =>
          value?.trim() || (port === 8089 ? "root" : undefined);
        const retainsPassword =
          unchanged &&
          normalizedUsername(existing?.username, next.port) ===
            normalizedUsername(nextUsername, next.port);
        if (
          unchanged &&
          input.previous !== undefined &&
          !retainsPassword &&
          input.password === undefined
        ) {
          return yield* new CloudSandboxError({
            message: "The username changed. Enter a password for this SSH host.",
          });
        }
        const password = input.password ?? (retainsPassword ? existing?.password : undefined);
        if (password === undefined) {
          return yield* new CloudSandboxError({ message: "Enter a password for this SSH host." });
        }
        const nextAlias =
          input.alias === undefined
            ? unchanged
              ? existing?.alias
              : undefined
            : input.alias?.trim() || undefined;
        const entry = {
          ...next,
          ...(nextUsername !== undefined ? { username: nextUsername } : {}),
          ...(nextAlias !== undefined ? { alias: nextAlias } : {}),
          password,
        };
        const updated = stored.some((candidate) => sameEndpoint(candidate, previous))
          ? stored.map((candidate) => (sameEndpoint(candidate, previous) ? entry : candidate))
          : [...stored, entry];
        yield* write(updated).pipe(
          Effect.mapError((error) =>
            isCloudSandboxError(error)
              ? error
              : new CloudSandboxError({
                  message: "Could not save the Cloud Sandbox credential.",
                  cause: error,
                }),
          ),
        );
        return metadata(updated);
      },
      (effect) => lock.withPermit(effect),
    ),
    clear: Effect.fn("desktop.cloudSandbox.clear")(
      function* (target) {
        const stored = yield* read();
        const updated = stored.filter((entry) => !sameEndpoint(entry, target));
        if (updated.length !== stored.length) yield* write(updated);
        return metadata(updated);
      },
      (effect) =>
        lock.withPermit(effect).pipe(
          Effect.mapError(
            (cause) =>
              new CloudSandboxError({
                message: "Could not clear the Cloud Sandbox credential.",
                cause,
              }),
          ),
        ),
    ),
    reset: lock.withPermit(fs.remove(file, { force: true })).pipe(
      Effect.mapError(
        (cause) =>
          new CloudSandboxError({
            message: "Could not reset the Cloud Sandbox credentials.",
            cause,
          }),
      ),
    ),
    passwordFor: Effect.fn("desktop.cloudSandbox.passwordFor")(function* (target) {
      if (!(yield* enabled)) return undefined;
      const stored = yield* read();
      const host = target.hostname.includes(":") ? `[${target.hostname}]` : target.hostname;
      const resolved = parseDesktopCloudSandboxEndpoint(host, target.port ?? 22);
      if (!resolved) return undefined;
      const systemUsername = yield* HostProcess.Username;
      const matched = stored.find((entry) =>
        matchesCloudSandboxCredential(
          entry,
          { hostname: resolved.hostname, port: resolved.port, username: target.username },
          systemUsername,
        ),
      );
      return matched?.password;
    }),
  });
});

export const layer = Layer.effect(
  DesktopCloudSandbox,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    return yield* make(
      environment.stateDir,
      settings.get.pipe(Effect.map((value) => value.cloudSandboxEnabled)),
    );
  }),
);
