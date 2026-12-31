import { bootstrapRemoteBearerSession } from "@t3tools/client-runtime/authorization";
import type { RemoteEnvironmentRequestError } from "@t3tools/client-runtime/rpc";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts";
import { currentDesktopBootstrapToken } from "@t3tools/shared/desktopBootstrapToken";
import { routineSpan } from "@t3tools/shared/routineSpan";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";

import * as DesktopBackendPool from "./DesktopBackendPool.ts";

// Each /oauth/token attempt may take 10 s, so a backend busy after ready needs several attempts.
const BOOTSTRAP_TRANSIENT_RETRY_TIMEOUT = Duration.seconds(60);
const BOOTSTRAP_TRANSIENT_RETRY_INTERVAL = Duration.millis(500);
const BEARER_REFRESH_SKEW_MS = 60_000;
const TRANSIENT_BOOTSTRAP_STATUS_CODES = new Set([502, 503, 504]);

const isTransientBearerBootstrapError = (error: RemoteEnvironmentRequestError): boolean => {
  switch (error._tag) {
    case "RemoteEnvironmentAuthFetchError":
    case "RemoteEnvironmentAuthTimeoutError":
      return true;
    case "RemoteEnvironmentAuthUndeclaredStatusError":
      return TRANSIENT_BOOTSTRAP_STATUS_CODES.has(error.status);
    default:
      return false;
  }
};

export class DesktopLocalEnvironmentAuthBackendNotConfiguredError extends Schema.TaggedError<
  DesktopLocalEnvironmentAuthBackendNotConfiguredError,
  { readonly brand: unique symbol }
>()("DesktopLocalEnvironmentAuthBackendNotConfiguredError", {}) {
  override get message(): string {
    return "Local backend is not configured.";
  }
}

export class DesktopLocalEnvironmentAuthSessionBootstrapError extends Schema.TaggedError<
  DesktopLocalEnvironmentAuthSessionBootstrapError,
  { readonly brand: unique symbol }
>()("DesktopLocalEnvironmentAuthSessionBootstrapError", { cause: Schema.Defect() }) {
  override get message(): string {
    return "Failed to create the local desktop bearer session.";
  }
}

export const DesktopLocalEnvironmentAuthError = Schema.Union([
  DesktopLocalEnvironmentAuthBackendNotConfiguredError,
  DesktopLocalEnvironmentAuthSessionBootstrapError,
]);
export type DesktopLocalEnvironmentAuthError = typeof DesktopLocalEnvironmentAuthError.Type;

export class DesktopLocalEnvironmentAuth extends Context.Service<
  DesktopLocalEnvironmentAuth,
  {
    readonly getBearerToken: Effect.Effect<string, DesktopLocalEnvironmentAuthError>;
    /** Drops a token the server refused, so the next `getBearerToken` signs in again. */
    readonly forgetBearerToken: (token: string) => Effect.Effect<void>;
    /** Publishes when a cached token is replaced or forgotten, not on a cold first fetch. */
    readonly tokenChanges: Stream.Stream<void>;
  }
>()("@t3tools/desktop/backend/DesktopLocalEnvironmentAuth") {}

/** @public */
export const make = Effect.gen(function* () {
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const httpClient = yield* HttpClient.HttpClient;
  const mac = yield* Mac.Mac;
  const tokenRef = yield* Ref.make(
    Option.none<{ readonly token: string; readonly refreshAtMs: number }>(),
  );
  const mutex = yield* Semaphore.make(1);
  const tokenChangePubSub = yield* PubSub.sliding<void>(1);

  const getBearerToken = mutex
    .withPermits(1)(
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const cached = yield* Ref.get(tokenRef);
        if (Option.isSome(cached) && nowMs < cached.value.refreshAtMs) {
          return cached.value.token;
        }

        const instances = yield* pool.list;
        const primary = instances.find((instance) => instance.id === PRIMARY_LOCAL_ENVIRONMENT_ID);
        if (primary === undefined || !(yield* primary.waitForReady(Duration.infinity))) {
          return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
        }
        const configOption = yield* primary.currentConfig;
        if (Option.isNone(configOption)) {
          return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
        }
        const config = configOption.value;
        // Secret-authenticated backends accept the current window token; the launch token may be stale.
        const secret = config.bootstrap.desktopBootstrapSecret;
        const credential =
          secret === undefined
            ? config.bootstrap.desktopBootstrapToken
            : yield* currentDesktopBootstrapToken(secret, yield* Clock.currentTimeMillis).pipe(
                Effect.provideService(Mac.Mac, mac),
              );
        if (!credential) {
          return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
        }
        const exchange = Effect.gen(function* () {
          // Each attempt goes only to a backend that is currently ready.
          if (!(yield* primary.waitForReady(Duration.infinity))) {
            return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
          }
          return yield* bootstrapRemoteBearerSession({
            httpBaseUrl: config.httpBaseUrl.href,
            credential,
            clientMetadata: {
              label: "T3 Code Desktop",
              deviceType: "desktop",
            },
          }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
        });
        const session = yield* exchange.pipe(
          Effect.retry({
            while: (error) =>
              error._tag !== "DesktopLocalEnvironmentAuthBackendNotConfiguredError" &&
              isTransientBearerBootstrapError(error),
            schedule: Schedule.spaced(BOOTSTRAP_TRANSIENT_RETRY_INTERVAL),
          }),
          Effect.timeout(BOOTSTRAP_TRANSIENT_RETRY_TIMEOUT),
          Effect.mapError((cause) =>
            cause._tag === "DesktopLocalEnvironmentAuthBackendNotConfiguredError"
              ? cause
              : new DesktopLocalEnvironmentAuthSessionBootstrapError({ cause }),
          ),
        );
        const issuedAtMs = yield* Clock.currentTimeMillis;
        const refreshAtMs =
          issuedAtMs + Math.max(0, session.expires_in * 1000 - BEARER_REFRESH_SKEW_MS);
        yield* Ref.set(tokenRef, Option.some({ token: session.access_token, refreshAtMs }));
        if (Option.isSome(cached) && cached.value.token !== session.access_token) {
          yield* PubSub.publish(tokenChangePubSub, undefined);
        }
        return session.access_token;
      }),
    )
    .pipe(
      Effect.withSpan("desktop.localEnvironmentAuth.getBearerToken", {
        attributes: routineSpan,
      }),
    );

  const forgetBearerToken = (token: string) =>
    Ref.modify(tokenRef, (cached) =>
      Option.isSome(cached) && cached.value.token === token
        ? [true, Option.none<{ readonly token: string; readonly refreshAtMs: number }>()]
        : [false, cached],
    ).pipe(
      Effect.flatMap((cleared) =>
        cleared ? PubSub.publish(tokenChangePubSub, undefined) : Effect.void,
      ),
    );

  return DesktopLocalEnvironmentAuth.of({
    getBearerToken,
    forgetBearerToken,
    tokenChanges: Stream.fromPubSub(tokenChangePubSub),
  });
});

export const layer = Layer.effect(DesktopLocalEnvironmentAuth, make);
