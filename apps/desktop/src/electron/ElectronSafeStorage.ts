import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as Electron from "electron";
import * as HostProcess from "@t3tools/shared/HostProcess";

const electronSafeStorageErrorFields = {
  cause: Schema.Defect(),
};

export class ElectronSafeStorageAvailabilityError extends Schema.TaggedError<
  ElectronSafeStorageAvailabilityError,
  { readonly brand: unique symbol }
>()("ElectronSafeStorageAvailabilityError", {
  ...electronSafeStorageErrorFields,
}) {
  override get message(): string {
    return "Electron safe storage failed to check encryption availability.";
  }
}

export class ElectronSafeStorageEncryptError extends Schema.TaggedError<
  ElectronSafeStorageEncryptError,
  { readonly brand: unique symbol }
>()("ElectronSafeStorageEncryptError", {
  ...electronSafeStorageErrorFields,
}) {
  override get message(): string {
    return "Electron safe storage failed to encrypt a string.";
  }
}

export class ElectronSafeStorageDecryptError extends Schema.TaggedError<
  ElectronSafeStorageDecryptError,
  { readonly brand: unique symbol }
>()("ElectronSafeStorageDecryptError", {
  ...electronSafeStorageErrorFields,
}) {
  override get message(): string {
    return "Electron safe storage failed to decrypt a string.";
  }
}

export const ElectronSafeStorageError = Schema.Union([
  ElectronSafeStorageAvailabilityError,
  ElectronSafeStorageEncryptError,
  ElectronSafeStorageDecryptError,
]);
export type ElectronSafeStorageError = typeof ElectronSafeStorageError.Type;

type AvailabilityProbe = Deferred.Deferred<boolean, ElectronSafeStorageAvailabilityError>;

export class ElectronSafeStorage extends Context.Service<
  ElectronSafeStorage,
  {
    readonly isEncryptionAvailable: Effect.Effect<boolean, ElectronSafeStorageAvailabilityError>;
    readonly encryptString: (
      value: string,
    ) => Effect.Effect<Uint8Array, ElectronSafeStorageEncryptError>;
    readonly decryptString: (
      value: Uint8Array,
    ) => Effect.Effect<string, ElectronSafeStorageDecryptError>;
    readonly selectedStorageBackend: Effect.Effect<Option.Option<string>>;
  }
>()("@t3tools/desktop/electron/ElectronSafeStorage") {}

/** @public */
export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  // Linux's async encryptor permits a fixed-key fallback unsuitable for credentials.
  const useAsync = platform === "darwin";
  // The probe can block on a macOS Keychain round trip, and every credential read and write asks
  // for it. Concurrent callers share one in-flight probe and remember a positive answer for the
  // life of this service. A negative answer is not cached, so callers recover once the keychain
  // unlocks.
  const probeInFlight = yield* Ref.make(Option.none<AvailabilityProbe>());
  let encryptionAvailableCached = false;
  const probeEncryptionAvailability = (
    useAsync
      ? Effect.tryPromise({
          try: () => Electron.safeStorage.isAsyncEncryptionAvailable(),
          catch: (cause) => new ElectronSafeStorageAvailabilityError({ cause }),
        })
      : Effect.try({
          try: () => Electron.safeStorage.isEncryptionAvailable(),
          catch: (cause) => new ElectronSafeStorageAvailabilityError({ cause }),
        })
  ).pipe(Effect.withSpan("ElectronSafeStorage.isEncryptionAvailable"));

  return ElectronSafeStorage.of({
    isEncryptionAvailable: Effect.gen(function* () {
      if (encryptionAvailableCached) {
        return true;
      }
      const deferred = yield* Deferred.make<boolean, ElectronSafeStorageAvailabilityError>();
      // Only the first caller claims the probe; the rest await its outcome instead of running a
      // second Keychain round trip when the first answers `false` or rejects.
      const [owned, current] = yield* Ref.modify(
        probeInFlight,
        (
          current,
        ): readonly [
          readonly [boolean, Option.Option<AvailabilityProbe>],
          Option.Option<AvailabilityProbe>,
        ] =>
          Option.isSome(current)
            ? [[false, current], current]
            : [[true, Option.some(deferred)], Option.some(deferred)],
      );
      if (!owned) {
        return yield* Deferred.await(Option.getOrThrow(current));
      }
      // The caller that claimed the probe may itself be interrupted while it waits on the
      // Keychain. Always complete the Deferred and clear the shared reference, so every waiter
      // wakes and the next call can probe again instead of awaiting a probe nobody runs.
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(
            restore(
              probeEncryptionAvailability.pipe(
                Effect.tap((available) =>
                  Effect.sync(() => {
                    if (available) encryptionAvailableCached = true;
                  }),
                ),
              ),
            ),
          );
          yield* Ref.set(probeInFlight, Option.none());
          yield* Deferred.done(deferred, exit);
          return yield* exit;
        }),
      );
    }),
    encryptString: Effect.fn("ElectronSafeStorage.encryptString")(function (value) {
      if (!useAsync)
        return Effect.try({
          try: () => Electron.safeStorage.encryptString(value),
          catch: (cause) => new ElectronSafeStorageEncryptError({ cause }),
        });
      return Effect.tryPromise({
        try: () => Electron.safeStorage.encryptStringAsync(value),
        catch: (cause) => new ElectronSafeStorageEncryptError({ cause }),
      });
    }),
    decryptString: Effect.fn("ElectronSafeStorage.decryptString")(function (value) {
      if (!useAsync)
        return Effect.try({
          try: () => Electron.safeStorage.decryptString(Buffer.from(value)),
          catch: (cause) => new ElectronSafeStorageDecryptError({ cause }),
        });
      return Effect.tryPromise({
        try: () => Electron.safeStorage.decryptStringAsync(Buffer.from(value)),
        catch: (cause) => new ElectronSafeStorageDecryptError({ cause }),
      }).pipe(Effect.map(({ result }) => result));
    }),
    selectedStorageBackend: Effect.sync(() => {
      if (platform !== "linux") {
        return Option.none();
      }
      try {
        return Option.fromNullishOr(Electron.safeStorage.getSelectedStorageBackend());
      } catch {
        return Option.none();
      }
    }),
  });
});

export const layer = Layer.effect(ElectronSafeStorage, make);
