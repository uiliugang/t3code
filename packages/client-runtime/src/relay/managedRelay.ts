import {
  RelayAccessTokenType,
  RelayApi,
  type RelayClientEnvironmentRecord,
  type RelayClientDeviceRecord,
  RelayConnectEnvironmentEndpoint,
  type RelayDeviceRegistrationRequest,
  RelayDpopAccessTokenScope,
  RelayDpopTokenExchangeGrantType,
  type RelayEnvironmentConnectRequest,
  type RelayEnvironmentConnectResponse,
  type RelayEnvironmentLinkChallengeRequest,
  type RelayEnvironmentLinkChallengeResponse,
  type RelayEnvironmentLinkRequest,
  type RelayEnvironmentLinkResponse,
  type RelayEnvironmentStatusResponse,
  RelayExchangeDpopAccessTokenEndpoint,
  RelayGetEnvironmentStatusEndpoint,
  RelayJwtSubjectTokenType,
  type RelayAgentActivitySnapshotResponse,
  type RelayLiveActivityRegistrationRequest,
  RelayMobileRegistrationScope,
  type RelayOkResponse,
  type RelayPublicClientId,
  type RelayT3ChatLinkRequestResponse,
  type RelayT3ChatLinkResponse,
  RelayRegisterDeviceEndpoint,
  RelayAgentActivitySnapshotEndpoint,
  RelayRegisterLiveActivityEndpoint,
  RelayProtectedError,
  RelayMobileDeviceNotRegisteredError,
  type RelayProtectedError as RelayProtectedErrorType,
  RelayUnregisterDeviceEndpoint,
  type RelayHostRequest,
  type RelayHostRequestId,
} from "@t3tools/contracts/relay";
import { encodeOAuthScope, oauthScopeSetEquals } from "@t3tools/shared/oauthScope";
import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpMethod from "effect/http/HttpMethod";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { msg } from "gt-i18n";
import { NETWORK_BLOCKING_HINT, RELAY_TIMEOUT_HINT } from "../errors/network.ts";
import { type MarkedText, markedTextEnglish } from "../errors/translatable.ts";
import { relayRequestFailureText } from "./errorPresentation.ts";

export interface ManagedRelayDpopProofInput {
  readonly method: HttpMethod.HttpMethod;
  readonly url: string;
  readonly accessToken?: string;
  readonly nonce?: string;
}

export class ManagedRelayDpopKeyLoadError extends Schema.TaggedError<
  ManagedRelayDpopKeyLoadError,
  { readonly brand: unique symbol }
>()("ManagedRelayDpopKeyLoadError", {
  keyStore: Schema.Literals(["expo-secure-store", "indexed-db"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Could not load relay DPoP proof key.")];
  }
}

export class ManagedRelayDpopProofCreationError extends Schema.TaggedError<
  ManagedRelayDpopProofCreationError,
  { readonly brand: unique symbol }
>()("ManagedRelayDpopProofCreationError", {
  method: Schema.String,
  url: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not create the relay DPoP proof for ${this.method} ${this.url}.`;
  }
}

export const ManagedRelayDpopSignerError = Schema.Union([
  ManagedRelayDpopKeyLoadError,
  ManagedRelayDpopProofCreationError,
]);
export type ManagedRelayDpopSignerError = typeof ManagedRelayDpopSignerError.Type;

export const ManagedRelayRequestAction = Schema.Literals([
  "exchange relay DPoP access token",
  "list relay-managed environments",
  "list relay client devices",
  "create relay environment link challenge",
  "link relay environment",
  "unlink relay environment",
  "get relay environment status",
  "connect relay environment",
  "register relay mobile device",
  "unregister relay mobile device",
  "register relay live activity",
  "read relay agent activity snapshot",
  "read linked T3 Chat account",
  "start T3 Chat linking",
  "unlink T3 Chat account",
  "list relay host requests",
  "approve relay host request",
  "reject relay host request",
]);
export type ManagedRelayRequestAction = typeof ManagedRelayRequestAction.Type;

export const ManagedRelayRequestActivity = Schema.Literals([
  "Relay DPoP access token exchange",
  "Relay environment listing",
  "Relay client device listing",
  "Relay environment link challenge",
  "Relay environment linking",
  "Relay environment unlinking",
  "Relay environment status request",
  "Relay environment connection",
  "Relay mobile device registration",
  "Relay mobile device unregistration",
  "Relay Live Activity registration",
  "Relay agent activity snapshot",
  "Relay T3 Chat link lookup",
  "Relay T3 Chat link request",
  "Relay T3 Chat unlinking",
  "Relay host request listing",
  "Relay host request approval",
  "Relay host request rejection",
]);
export type ManagedRelayRequestActivity = typeof ManagedRelayRequestActivity.Type;

const REQUEST_TIMED_OUT_TEXT: Record<ManagedRelayRequestActivity, string> = {
  "Relay DPoP access token exchange": msg("Relay DPoP access token exchange timed out."),
  "Relay environment listing": msg("Relay environment listing timed out."),
  "Relay client device listing": msg("Relay client device listing timed out."),
  "Relay environment link challenge": msg("Relay environment link challenge timed out."),
  "Relay environment linking": msg("Relay environment linking timed out."),
  "Relay environment unlinking": msg("Relay environment unlinking timed out."),
  "Relay environment status request": msg("Relay environment status request timed out."),
  "Relay environment connection": msg("Relay environment connection timed out."),
  "Relay mobile device registration": msg("Relay mobile device registration timed out."),
  "Relay mobile device unregistration": msg("Relay mobile device unregistration timed out."),
  "Relay Live Activity registration": msg("Relay Live Activity registration timed out."),
  "Relay agent activity snapshot": msg("Relay agent activity snapshot timed out."),
  "Relay T3 Chat link lookup": msg("Relay T3 Chat link lookup timed out."),
  "Relay T3 Chat link request": msg("Relay T3 Chat link request timed out."),
  "Relay T3 Chat unlinking": msg("Relay T3 Chat unlinking timed out."),
  "Relay host request listing": msg("Loading machine requests timed out."),
  "Relay host request approval": msg("Adding the machine timed out."),
  "Relay host request rejection": msg("Rejecting the machine timed out."),
};

export class ManagedRelayRequestTimeoutError extends Schema.TaggedError<
  ManagedRelayRequestTimeoutError,
  { readonly brand: unique symbol }
>()("ManagedRelayRequestTimeoutError", {
  activity: ManagedRelayRequestActivity,
  timeoutMs: Schema.Number,
  traceId: Schema.NullOr(Schema.String),
}) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [REQUEST_TIMED_OUT_TEXT[this.activity], RELAY_TIMEOUT_HINT];
  }
}

export class ManagedRelayUrlInvalidError extends Schema.TaggedError<
  ManagedRelayUrlInvalidError,
  { readonly brand: unique symbol }
>()("ManagedRelayUrlInvalidError", {
  relayUrl: Schema.String,
}) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Relay URL must be a secure absolute HTTPS origin.")];
  }
}

const REQUEST_FAILED_TEXT: Record<
  ManagedRelayRequestAction,
  { readonly failed: string; readonly failedWithDetail: string }
> = {
  "exchange relay DPoP access token": {
    failed: msg("Could not exchange relay DPoP access token."),
    failedWithDetail: msg("Could not exchange relay DPoP access token:"),
  },
  "list relay-managed environments": {
    failed: msg("Could not list relay-managed environments."),
    failedWithDetail: msg("Could not list relay-managed environments:"),
  },
  "list relay client devices": {
    failed: msg("Could not list relay client devices."),
    failedWithDetail: msg("Could not list relay client devices:"),
  },
  "create relay environment link challenge": {
    failed: msg("Could not create relay environment link challenge."),
    failedWithDetail: msg("Could not create relay environment link challenge:"),
  },
  "link relay environment": {
    failed: msg("Could not link relay environment."),
    failedWithDetail: msg("Could not link relay environment:"),
  },
  "unlink relay environment": {
    failed: msg("Could not unlink relay environment."),
    failedWithDetail: msg("Could not unlink relay environment:"),
  },
  "get relay environment status": {
    failed: msg("Could not get relay environment status."),
    failedWithDetail: msg("Could not get relay environment status:"),
  },
  "connect relay environment": {
    failed: msg("Could not connect relay environment."),
    failedWithDetail: msg("Could not connect relay environment:"),
  },
  "register relay mobile device": {
    failed: msg("Could not register relay mobile device."),
    failedWithDetail: msg("Could not register relay mobile device:"),
  },
  "unregister relay mobile device": {
    failed: msg("Could not unregister relay mobile device."),
    failedWithDetail: msg("Could not unregister relay mobile device:"),
  },
  "register relay live activity": {
    failed: msg("Could not register relay live activity."),
    failedWithDetail: msg("Could not register relay live activity:"),
  },
  "read relay agent activity snapshot": {
    failed: msg("Could not read relay agent activity snapshot."),
    failedWithDetail: msg("Could not read relay agent activity snapshot:"),
  },
  "read linked T3 Chat account": {
    failed: msg("Could not read linked T3 Chat account."),
    failedWithDetail: msg("Could not read linked T3 Chat account:"),
  },
  "start T3 Chat linking": {
    failed: msg("Could not start T3 Chat linking."),
    failedWithDetail: msg("Could not start T3 Chat linking:"),
  },
  "unlink T3 Chat account": {
    failed: msg("Could not unlink T3 Chat account."),
    failedWithDetail: msg("Could not unlink T3 Chat account:"),
  },
  "list relay host requests": {
    failed: msg("Could not load machine requests."),
    failedWithDetail: msg("Could not load machine requests:"),
  },
  "approve relay host request": {
    failed: msg("Could not add the machine."),
    failedWithDetail: msg("Could not add the machine:"),
  },
  "reject relay host request": {
    failed: msg("Could not reject the machine."),
    failedWithDetail: msg("Could not reject the machine:"),
  },
};

export class ManagedRelayRequestFailedError extends Schema.TaggedError<
  ManagedRelayRequestFailedError,
  { readonly brand: unique symbol }
>()("ManagedRelayRequestFailedError", {
  action: ManagedRelayRequestAction,
  transportFailed: Schema.optionalKey(Schema.Boolean),
  cause: Schema.Defect(),
  relayError: Schema.optional(RelayProtectedError),
  status: Schema.optional(Schema.Number),
  traceId: Schema.optional(Schema.String),
}) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    const text = REQUEST_FAILED_TEXT[this.action];
    if (this.transportFailed) return [text.failed, NETWORK_BLOCKING_HINT];
    const detail = relayRequestFailureText(this);
    return detail ? [text.failedWithDetail, ...detail] : [text.failed];
  }
}

export class ManagedRelayAccessTokenScopesUnexpectedError extends Schema.TaggedError<
  ManagedRelayAccessTokenScopesUnexpectedError,
  { readonly brand: unique symbol }
>()("ManagedRelayAccessTokenScopesUnexpectedError", {
  requestedScopes: Schema.Array(RelayDpopAccessTokenScope),
  grantedScope: Schema.String,
}) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Relay granted unexpected DPoP access token scopes.")];
  }
}

export class ManagedRelayTokenProofCreationError extends Schema.TaggedError<
  ManagedRelayTokenProofCreationError,
  { readonly brand: unique symbol }
>()("ManagedRelayTokenProofCreationError", {
  method: Schema.String,
  url: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Could not create relay token DPoP proof.")];
  }
}

export class ManagedRelayRequestProofCreationError extends Schema.TaggedError<
  ManagedRelayRequestProofCreationError,
  { readonly brand: unique symbol }
>()("ManagedRelayRequestProofCreationError", {
  method: Schema.String,
  url: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Could not create relay request DPoP proof.")];
  }
}

export const ManagedRelayClientError = Schema.Union([
  ManagedRelayUrlInvalidError,
  ManagedRelayRequestFailedError,
  ManagedRelayRequestTimeoutError,
  ManagedRelayAccessTokenScopesUnexpectedError,
  ManagedRelayDpopKeyLoadError,
  ManagedRelayTokenProofCreationError,
  ManagedRelayRequestProofCreationError,
]);
export type ManagedRelayClientError = typeof ManagedRelayClientError.Type;

type RelayHttpRequestError =
  | RelayProtectedErrorType
  | RelayMobileDeviceNotRegisteredError
  | HttpClientError.HttpClientError
  | Schema.SchemaError;

export class ManagedRelayDpopSigner extends Context.Service<
  ManagedRelayDpopSigner,
  {
    readonly thumbprint: Effect.Effect<string, ManagedRelayDpopKeyLoadError>;
    readonly createProof: (
      input: ManagedRelayDpopProofInput,
    ) => Effect.Effect<string, ManagedRelayDpopProofCreationError>;
  }
>()("@t3tools/client-runtime/relay/managedRelay/ManagedRelayDpopSigner") {}

const MANAGED_RELAY_REQUEST_TIMEOUT_MS = 10_000;
// Renew a DPoP access token shortly before expiry rather than after a relay rejection.
const ACCESS_TOKEN_RENEWAL_SKEW_MS = 30_000;

export interface ManagedRelayAccessTokenCacheEntry {
  readonly accountId: string;
  readonly clientId: RelayPublicClientId;
  readonly relayUrl: string;
  readonly thumbprint: string;
  readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
  readonly accessToken: string;
  readonly expiresAtMillis: number;
}

export interface ManagedRelayAccessTokenStore {
  readonly load: Effect.Effect<ReadonlyArray<ManagedRelayAccessTokenCacheEntry>>;
  readonly save: (entries: ReadonlyArray<ManagedRelayAccessTokenCacheEntry>) => Effect.Effect<void>;
  readonly clear: Effect.Effect<void>;
}

export interface ManagedRelayAuthorization {
  readonly accessToken: string;
  readonly proof: string;
  readonly thumbprint: string;
}

export type ManagedRelayDpopSubjectAuth<E = never> =
  | {
      readonly clerkToken: string;
      readonly accountId?: undefined;
      readonly resolveClerkToken?: undefined;
    }
  | {
      readonly accountId: string;
      readonly resolveClerkToken: Effect.Effect<string, E>;
      readonly clerkToken?: undefined;
    };

interface AdditionalRelay {
  readonly relayUrl: string;
  readonly accountId: string;
  readonly resolveClerkToken: Effect.Effect<string, Error>;
}

type EnvironmentId = RelayClientEnvironmentRecord["environmentId"];

export interface ManagedRelayListing {
  readonly environments: ReadonlyArray<RelayClientEnvironmentRecord>;
  readonly complete: boolean;
  readonly status: (
    environment: RelayClientEnvironmentRecord,
    scopes: ReadonlyArray<RelayDpopAccessTokenScope>,
  ) => Effect.Effect<
    {
      readonly environment: RelayClientEnvironmentRecord;
      readonly status: RelayEnvironmentStatusResponse;
    },
    ManagedRelayClientError
  >;
}

export interface ManagedRelayClientLayerOptions {
  readonly relayUrl: string;
  readonly clientId: RelayPublicClientId;
  readonly accessTokenStore?: ManagedRelayAccessTokenStore;
  readonly additionalRelays?: () => ReadonlyArray<AdditionalRelay>;
  readonly rememberEnvironmentSource?: (
    accountId: string,
    environmentId: EnvironmentId,
    source: string,
  ) => Effect.Effect<void, Error>;
}

export class ManagedRelayClient extends Context.Service<
  ManagedRelayClient,
  {
    readonly relayUrl: string;
    readonly environmentSource?: (
      accountId: string,
      environmentId: EnvironmentId,
    ) => string | undefined;
    readonly canReuseEnvironmentToken?: (
      accountId: string,
      environmentId: EnvironmentId,
      relaySource: string,
    ) => boolean;
    readonly discoverEnvironments?: (input: {
      readonly accountId: string;
      readonly clerkToken: string | null;
    }) => Effect.Effect<ManagedRelayListing, ManagedRelayClientError>;
    readonly listEnvironments: (input: {
      readonly primaryOnly?: boolean;
      readonly clerkToken: string;
    }) => Effect.Effect<ReadonlyArray<RelayClientEnvironmentRecord>, ManagedRelayClientError>;
    readonly listDevices: (input: {
      readonly clerkToken: string;
    }) => Effect.Effect<ReadonlyArray<RelayClientDeviceRecord>, ManagedRelayClientError>;
    readonly createEnvironmentLinkChallenge: (input: {
      readonly clerkToken: string;
      readonly payload: RelayEnvironmentLinkChallengeRequest;
    }) => Effect.Effect<RelayEnvironmentLinkChallengeResponse, ManagedRelayClientError>;
    readonly linkEnvironment: (input: {
      readonly clerkToken: string;
      readonly payload: RelayEnvironmentLinkRequest;
    }) => Effect.Effect<RelayEnvironmentLinkResponse, ManagedRelayClientError>;
    /** With `linkedAt`, `ok` is false when that link is gone. One made since then stays. */
    readonly unlinkEnvironment: (input: {
      readonly clerkToken: string;
      readonly environmentId: RelayClientEnvironmentRecord["environmentId"];
      readonly linkedAt?: string;
    }) => Effect.Effect<RelayOkResponse, ManagedRelayClientError>;
    readonly getT3ChatLink: (input: {
      readonly clerkToken: string;
    }) => Effect.Effect<RelayT3ChatLinkResponse, ManagedRelayClientError>;
    /** Pending and approved requests addressed to the signed-in account. */
    readonly listHostRequests: (input: {
      readonly clerkToken: string;
    }) => Effect.Effect<ReadonlyArray<RelayHostRequest>, ManagedRelayClientError>;
    /** Approves only while pending and only for the key the approver was shown. */
    readonly approveHostRequest: (input: {
      readonly clerkToken: string;
      readonly requestId: RelayHostRequestId;
      readonly hostKeyThumbprint: string;
    }) => Effect.Effect<RelayHostRequest, ManagedRelayClientError>;
    readonly rejectHostRequest: (input: {
      readonly clerkToken: string;
      readonly requestId: RelayHostRequestId;
    }) => Effect.Effect<RelayHostRequest, ManagedRelayClientError>;
    readonly createT3ChatLinkRequest: (input: {
      readonly clerkToken: string;
    }) => Effect.Effect<RelayT3ChatLinkRequestResponse, ManagedRelayClientError>;
    readonly unlinkT3Chat: (input: {
      readonly clerkToken: string;
    }) => Effect.Effect<RelayOkResponse, ManagedRelayClientError>;
    readonly getEnvironmentStatus: (input: {
      readonly clerkToken: string;
      readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
      readonly environmentId: RelayClientEnvironmentRecord["environmentId"];
    }) => Effect.Effect<RelayEnvironmentStatusResponse, ManagedRelayClientError>;
    readonly connectEnvironment: <E = never>(
      input: ManagedRelayDpopSubjectAuth<E> & {
        readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
        readonly environmentId: RelayClientEnvironmentRecord["environmentId"];
        readonly deviceId?: string;
      },
    ) => Effect.Effect<
      RelayEnvironmentConnectResponse & { readonly relaySource?: string },
      ManagedRelayClientError | E
    >;
    readonly registerDevice: (input: {
      readonly clerkToken: string;
      readonly payload: RelayDeviceRegistrationRequest;
    }) => Effect.Effect<RelayOkResponse, ManagedRelayClientError>;
    readonly unregisterDevice: (input: {
      readonly clerkToken: string;
      readonly deviceId: string;
    }) => Effect.Effect<RelayOkResponse, ManagedRelayClientError>;
    readonly registerLiveActivity: (input: {
      readonly clerkToken: string;
      readonly payload: RelayLiveActivityRegistrationRequest;
    }) => Effect.Effect<RelayOkResponse, ManagedRelayClientError>;
    readonly getAgentActivitySnapshot: (input: {
      readonly clerkToken: string;
    }) => Effect.Effect<RelayAgentActivitySnapshotResponse, ManagedRelayClientError>;
    readonly resetTokenCache: Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/relay/managedRelay/ManagedRelayClient") {}

const isRelayProtectedError = Schema.is(RelayProtectedError);
const isRequestFailure = Schema.is(ManagedRelayRequestFailedError);
const isMissingDevice = Schema.is(RelayMobileDeviceNotRegisteredError);

export function isDeviceNotRegisteredError(error: unknown): boolean {
  return isRequestFailure(error) && isMissingDevice(error.cause);
}

const TRACEPARENT_TRACE_ID = /^[\da-f]{2}-([\da-f]{32})-[\da-f]{16}-[\da-f]{2}$/i;

function untypedResponseFields(cause: RelayHttpRequestError) {
  const response = HttpClientError.isHttpClientError(cause) ? cause.response : undefined;
  if (!response) return {};
  const traceId = TRACEPARENT_TRACE_ID.exec(response.headers.traceparent ?? "")?.[1];
  return { status: response.status, ...(traceId ? { traceId } : {}) };
}

function relayRequestError(action: ManagedRelayRequestAction) {
  return (cause: RelayHttpRequestError): ManagedRelayClientError =>
    new ManagedRelayRequestFailedError({
      action,
      transportFailed:
        HttpClientError.isHttpClientError(cause) && cause.reason._tag === "TransportError",
      cause,
      ...(isRelayProtectedError(cause)
        ? { relayError: cause, traceId: cause.traceId }
        : untypedResponseFields(cause)),
    });
}

function proofCreationErrorFields(error: ManagedRelayDpopProofCreationError) {
  return {
    method: error.method,
    url: error.url,
    cause: error,
  };
}

function isRejectedDpopAccessToken(error: ManagedRelayClientError): boolean {
  return (
    error._tag === "ManagedRelayRequestFailedError" &&
    error.relayError?._tag === "RelayAuthInvalidError" &&
    error.relayError.reason === "invalid_bearer"
  );
}

function timeoutRelayRequest(activity: ManagedRelayRequestActivity) {
  return <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | ManagedRelayClientError, R> =>
    effect.pipe(
      Effect.timeoutOption(Duration.millis(MANAGED_RELAY_REQUEST_TIMEOUT_MS)),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.currentParentSpan.pipe(
              Effect.map((span) => span.traceId),
              Effect.orElseSucceed(() => null),
              Effect.flatMap((traceId) =>
                Effect.fail(
                  new ManagedRelayRequestTimeoutError({
                    activity,
                    timeoutMs: MANAGED_RELAY_REQUEST_TIMEOUT_MS,
                    traceId,
                  }),
                ),
              ),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );
}

function tokenMatches(
  token: ManagedRelayAccessTokenCacheEntry,
  input: {
    readonly accountId: string;
    readonly clientId: RelayPublicClientId;
    readonly relayUrl: string;
    readonly thumbprint: string;
    readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
    readonly nowMillis: number;
  },
): boolean {
  return (
    token.accountId === input.accountId &&
    token.clientId === input.clientId &&
    token.relayUrl === input.relayUrl &&
    token.thumbprint === input.thumbprint &&
    token.expiresAtMillis > input.nowMillis + ACCESS_TOKEN_RENEWAL_SKEW_MS &&
    input.scopes.every((scope) => token.scopes.includes(scope))
  );
}

const relayAccountId = Effect.fn("clientRuntime.managedRelay.relayAccountId")(function* (
  clerkToken: string,
) {
  const claims = yield* decodeRelayJwt(clerkToken).pipe(Effect.option);
  const sub = Option.isSome(claims) ? claims.value.sub : undefined;
  return typeof sub === "string" && sub.length > 0 ? Option.some(sub) : Option.none<string>();
});

function bearerHeaders(clerkToken: string) {
  return { authorization: `Bearer ${clerkToken}` };
}

function dpopHeaders(authorization: ManagedRelayAuthorization) {
  return {
    authorization: `DPoP ${authorization.accessToken}`,
    dpop: authorization.proof,
  };
}

function disabledManagedRelayClient(relayUrl: string): ManagedRelayClient["Service"] {
  const unavailable = (spanName: string) =>
    Effect.fn(spanName)(function* () {
      return yield* new ManagedRelayUrlInvalidError({ relayUrl });
    });
  return ManagedRelayClient.of({
    relayUrl,
    listEnvironments: unavailable("clientRuntime.managedRelay.listEnvironments"),
    listDevices: unavailable("clientRuntime.managedRelay.listDevices"),
    createEnvironmentLinkChallenge: unavailable(
      "clientRuntime.managedRelay.createEnvironmentLinkChallenge",
    ),
    linkEnvironment: unavailable("clientRuntime.managedRelay.linkEnvironment"),
    unlinkEnvironment: unavailable("clientRuntime.managedRelay.unlinkEnvironment"),
    getT3ChatLink: unavailable("clientRuntime.managedRelay.getT3ChatLink"),
    listHostRequests: unavailable("clientRuntime.managedRelay.listHostRequests"),
    approveHostRequest: unavailable("clientRuntime.managedRelay.approveHostRequest"),
    rejectHostRequest: unavailable("clientRuntime.managedRelay.rejectHostRequest"),
    createT3ChatLinkRequest: unavailable("clientRuntime.managedRelay.createT3ChatLinkRequest"),
    unlinkT3Chat: unavailable("clientRuntime.managedRelay.unlinkT3Chat"),
    getEnvironmentStatus: unavailable("clientRuntime.managedRelay.getEnvironmentStatus"),
    connectEnvironment: unavailable("clientRuntime.managedRelay.connectEnvironment"),
    registerDevice: unavailable("clientRuntime.managedRelay.registerDevice"),
    unregisterDevice: unavailable("clientRuntime.managedRelay.unregisterDevice"),
    registerLiveActivity: unavailable("clientRuntime.managedRelay.registerLiveActivity"),
    getAgentActivitySnapshot: unavailable("clientRuntime.managedRelay.getAgentActivitySnapshot"),
    resetTokenCache: Effect.void.pipe(
      Effect.withSpan("clientRuntime.managedRelay.resetTokenCache"),
    ),
  });
}

const makeSingle = Effect.fn("ManagedRelayClient.makeSingle")(function* (
  options: ManagedRelayClientLayerOptions,
) {
  const relayUrl = normalizeSecureRelayUrl(options.relayUrl);
  if (relayUrl === null) {
    return disabledManagedRelayClient(options.relayUrl);
  }
  const signer = yield* ManagedRelayDpopSigner;
  const client = yield* HttpApiClient.make(RelayApi, {
    baseUrl: relayUrl,
    transformClient: (http) =>
      HttpClient.transform(
        http,
        Effect.provideService(FetchHttpClient.RequestInit, {
          redirect: "error",
          credentials: "omit",
          cache: "no-store",
        }),
      ),
  });
  const initialTokens = options.accessTokenStore ? yield* options.accessTokenStore.load : [];
  const cachedTokens = yield* SynchronizedRef.make<
    ReadonlyArray<ManagedRelayAccessTokenCacheEntry>
  >(
    initialTokens.filter(
      (token) => token.clientId === options.clientId && token.relayUrl === relayUrl,
    ),
  );
  const urlBuilder = HttpApiClient.urlBuilder(RelayApi, { baseUrl: relayUrl });

  type DpopProofTarget = Pick<ManagedRelayDpopProofInput, "method" | "url">;
  const dpopProofTargets = {
    exchangeAccessToken: (): DpopProofTarget => ({
      method: RelayExchangeDpopAccessTokenEndpoint.method,
      url: urlBuilder.token.exchangeDpopAccessToken(),
    }),
    getEnvironmentStatus: (
      environmentId: RelayClientEnvironmentRecord["environmentId"],
    ): DpopProofTarget => ({
      method: RelayGetEnvironmentStatusEndpoint.method,
      url: urlBuilder.dpopClient.getEnvironmentStatus({ params: { environmentId } }),
    }),
    connectEnvironment: (
      environmentId: RelayClientEnvironmentRecord["environmentId"],
    ): DpopProofTarget => ({
      method: RelayConnectEnvironmentEndpoint.method,
      url: urlBuilder.dpopClient.connectEnvironment({ params: { environmentId } }),
    }),
    registerDevice: (): DpopProofTarget => ({
      method: RelayRegisterDeviceEndpoint.method,
      url: urlBuilder.mobile.registerDevice(),
    }),
    unregisterDevice: (deviceId: string): DpopProofTarget => ({
      method: RelayUnregisterDeviceEndpoint.method,
      url: urlBuilder.mobile.unregisterDevice({ params: { deviceId } }),
    }),
    getAgentActivitySnapshot: (): DpopProofTarget => ({
      method: RelayAgentActivitySnapshotEndpoint.method,
      url: urlBuilder.mobile.getAgentActivitySnapshot(),
    }),
    registerLiveActivity: (): DpopProofTarget => ({
      method: RelayRegisterLiveActivityEndpoint.method,
      url: urlBuilder.mobile.registerLiveActivity(),
    }),
  };

  const exchangeAccessToken = Effect.fn("clientRuntime.managedRelay.exchangeAccessToken")(
    function* (input: {
      readonly clerkToken: string;
      readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
    }) {
      yield* Effect.annotateCurrentSpan({
        "relay.client_id": options.clientId,
        "relay.scopes": input.scopes.join(" "),
      });
      const proof = yield* signer
        .createProof(dpopProofTargets.exchangeAccessToken())
        .pipe(
          Effect.mapError(
            (error) => new ManagedRelayTokenProofCreationError(proofCreationErrorFields(error)),
          ),
        );
      const response = yield* client.token
        .exchangeDpopAccessToken({
          headers: { dpop: proof },
          payload: {
            grant_type: RelayDpopTokenExchangeGrantType,
            subject_token: input.clerkToken,
            subject_token_type: RelayJwtSubjectTokenType,
            requested_token_type: RelayAccessTokenType,
            resource: relayUrl,
            scope: encodeOAuthScope(input.scopes),
            client_id: options.clientId,
          },
        })
        .pipe(
          Effect.mapError(relayRequestError("exchange relay DPoP access token")),
          timeoutRelayRequest("Relay DPoP access token exchange"),
        );
      if (!oauthScopeSetEquals(response.scope, input.scopes)) {
        return yield* new ManagedRelayAccessTokenScopesUnexpectedError({
          requestedScopes: input.scopes,
          grantedScope: response.scope,
        });
      }
      return response;
    },
  );

  const obtainAccessToken = Effect.fn("clientRuntime.managedRelay.obtainAccessToken")(function* <
    E = never,
  >(
    input: ManagedRelayDpopSubjectAuth<E> & {
      readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
      readonly thumbprint: string;
    },
  ): Effect.fn.Return<ManagedRelayAccessTokenCacheEntry, ManagedRelayClientError | E> {
    yield* Effect.annotateCurrentSpan({
      "relay.client_id": options.clientId,
      "relay.scopes": input.scopes.join(" "),
    });
    const nowMillis = yield* Clock.currentTimeMillis;
    const accountId =
      input.clerkToken !== undefined
        ? yield* relayAccountId(input.clerkToken)
        : input.accountId.length > 0
          ? Option.some(input.accountId)
          : Option.none<string>();
    if (Option.isNone(accountId)) {
      yield* Effect.annotateCurrentSpan({
        "relay.token_cache.result": "bypass",
        "relay.token_cache.bypass_reason": "invalid_subject_token",
      });
      const clerkToken =
        input.clerkToken !== undefined ? input.clerkToken : yield* input.resolveClerkToken;
      const exchangeStartMillis = yield* Clock.currentTimeMillis;
      const response = yield* exchangeAccessToken({ clerkToken, scopes: input.scopes });
      return {
        accountId: "",
        clientId: options.clientId,
        relayUrl,
        thumbprint: input.thumbprint,
        scopes: input.scopes,
        accessToken: response.access_token,
        expiresAtMillis: exchangeStartMillis + response.expires_in * 1_000,
      } satisfies ManagedRelayAccessTokenCacheEntry;
    }
    const match = {
      accountId: accountId.value,
      clientId: options.clientId,
      relayUrl,
      thumbprint: input.thumbprint,
      scopes: input.scopes,
      nowMillis,
    };
    const cached = (yield* SynchronizedRef.get(cachedTokens)).find((token) =>
      tokenMatches(token, match),
    );
    if (cached) {
      yield* Effect.annotateCurrentSpan({
        "relay.token_cache.result": "hit",
      });
      return cached;
    }
    return yield* SynchronizedRef.modifyEffect(cachedTokens, (tokens) =>
      Effect.gen(function* () {
        const lookupMillis = yield* Clock.currentTimeMillis;
        const activeTokens = tokens.filter(
          (token) => token.expiresAtMillis > lookupMillis + ACCESS_TOKEN_RENEWAL_SKEW_MS,
        );
        const cached = activeTokens.find((token) =>
          tokenMatches(token, { ...match, nowMillis: lookupMillis }),
        );
        if (cached) {
          yield* Effect.annotateCurrentSpan({
            "relay.token_cache.result": "hit",
          });
          return [cached, activeTokens] as const;
        }
        yield* Effect.annotateCurrentSpan({
          "relay.token_cache.result": "miss",
        });
        const clerkToken =
          input.clerkToken !== undefined ? input.clerkToken : yield* input.resolveClerkToken;
        const resolvedAccountId =
          input.clerkToken !== undefined ? accountId : yield* relayAccountId(clerkToken);
        const cacheableAccountId =
          Option.isSome(resolvedAccountId) && resolvedAccountId.value === accountId.value
            ? resolvedAccountId.value
            : null;
        if (cacheableAccountId === null) {
          yield* Effect.annotateCurrentSpan({
            "relay.token_cache.result": "bypass",
            "relay.token_cache.bypass_reason": Option.isNone(resolvedAccountId)
              ? "invalid_subject_token"
              : "account_mismatch",
          });
        }
        const exchangeStartMillis = yield* Clock.currentTimeMillis;
        const response = yield* exchangeAccessToken({ clerkToken, scopes: input.scopes });
        const next: ManagedRelayAccessTokenCacheEntry = {
          accountId: cacheableAccountId ?? "",
          clientId: options.clientId,
          relayUrl,
          thumbprint: input.thumbprint,
          scopes: input.scopes,
          accessToken: response.access_token,
          expiresAtMillis: exchangeStartMillis + response.expires_in * 1_000,
        };
        if (cacheableAccountId === null) {
          return [next, activeTokens] as const;
        }
        const nextTokens = [...activeTokens, next];
        if (options.accessTokenStore) {
          yield* options.accessTokenStore.save(nextTokens);
        }
        return [next, nextTokens] as const;
      }),
    ).pipe(Effect.withSpan("clientRuntime.managedRelay.tokenCacheCriticalSection"));
  });

  const authorize = Effect.fn("clientRuntime.managedRelay.authorize")(function* <E = never>(
    input: ManagedRelayDpopSubjectAuth<E> & {
      readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
      readonly target: DpopProofTarget;
    },
  ): Effect.fn.Return<ManagedRelayAuthorization, ManagedRelayClientError | E> {
    yield* Effect.annotateCurrentSpan({
      "relay.client_id": options.clientId,
      "relay.scopes": input.scopes.join(" "),
      "http.request.method": input.target.method,
      "url.full": input.target.url,
    });
    const thumbprint = yield* signer.thumbprint;
    const subjectAuth: ManagedRelayDpopSubjectAuth<E> =
      input.clerkToken !== undefined
        ? { clerkToken: input.clerkToken }
        : { accountId: input.accountId, resolveClerkToken: input.resolveClerkToken };
    const token = yield* obtainAccessToken({
      ...subjectAuth,
      scopes: input.scopes,
      thumbprint,
    });
    const proof = yield* signer
      .createProof({
        ...input.target,
        accessToken: token.accessToken,
      })
      .pipe(
        Effect.mapError(
          (error) => new ManagedRelayRequestProofCreationError(proofCreationErrorFields(error)),
        ),
      );
    return { accessToken: token.accessToken, proof, thumbprint };
  });

  const invalidateAccessToken = Effect.fn("clientRuntime.managedRelay.invalidateAccessToken")(
    function* (accessToken: string) {
      return yield* SynchronizedRef.modifyEffect(cachedTokens, (tokens) => {
        const nextTokens = tokens.filter((token) => token.accessToken !== accessToken);
        if (nextTokens.length === tokens.length) {
          return Effect.succeed([false, tokens] as const);
        }
        return (
          options.accessTokenStore ? options.accessTokenStore.save(nextTokens) : Effect.void
        ).pipe(Effect.as([true, nextTokens] as const));
      });
    },
  );

  const runDpopRequest = <A, E = never>(
    input: ManagedRelayDpopSubjectAuth<E> & {
      readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
      readonly target: DpopProofTarget;
    },
    request: (
      authorization: ManagedRelayAuthorization,
    ) => Effect.Effect<A, ManagedRelayClientError>,
  ): Effect.Effect<A, ManagedRelayClientError | E> => {
    const attempt = (
      refreshRejectedToken: boolean,
    ): Effect.Effect<A, ManagedRelayClientError | E> =>
      authorize(input).pipe(
        Effect.flatMap((authorization) =>
          request(authorization).pipe(
            Effect.catchIf(isRejectedDpopAccessToken, (error) =>
              invalidateAccessToken(authorization.accessToken).pipe(
                Effect.tap((invalidated) =>
                  Effect.annotateCurrentSpan({
                    "relay.token_cache.invalidated": invalidated,
                    "relay.token_cache.invalidation_reason": "invalid_bearer",
                    "relay.token_cache.retry_after_invalidation": refreshRejectedToken,
                  }),
                ),
                Effect.tap((invalidated) =>
                  invalidated && refreshRejectedToken
                    ? Effect.logWarning(
                        "Relay rejected a cached DPoP access token; refreshing it once.",
                      )
                    : Effect.void,
                ),
                Effect.andThen(refreshRejectedToken ? attempt(false) : Effect.fail(error)),
              ),
            ),
          ),
        ),
      );
    return attempt(true);
  };

  const mobileRegistrationRequest = <A>(
    input: {
      readonly clerkToken: string;
      readonly target: DpopProofTarget;
    },
    request: (
      authorization: ManagedRelayAuthorization,
    ) => Effect.Effect<A, ManagedRelayClientError>,
  ) =>
    runDpopRequest(
      {
        ...input,
        scopes: [RelayMobileRegistrationScope],
      },
      request,
    );

  return ManagedRelayClient.of({
    relayUrl,
    listEnvironments: Effect.fnUntraced(function* (input) {
      return yield* client.client
        .listEnvironments({ headers: bearerHeaders(input.clerkToken) })
        .pipe(
          Effect.map((response) => response.environments),
          Effect.mapError(relayRequestError("list relay-managed environments")),
          timeoutRelayRequest("Relay environment listing"),
        );
    }, Effect.withSpan("clientRuntime.managedRelay.listEnvironments")),
    listDevices: Effect.fnUntraced(function* (input) {
      return yield* client.client
        .listDevicesV2({
          headers: bearerHeaders(input.clerkToken),
        })
        .pipe(
          Effect.map((response) => response.devices),
          Effect.mapError(relayRequestError("list relay client devices")),
          timeoutRelayRequest("Relay client device listing"),
        );
    }, Effect.withSpan("clientRuntime.managedRelay.listDevices")),
    createEnvironmentLinkChallenge: Effect.fnUntraced(function* (input) {
      return yield* client.client
        .createEnvironmentLinkChallenge({
          headers: bearerHeaders(input.clerkToken),
          payload: input.payload,
        })
        .pipe(
          Effect.mapError(relayRequestError("create relay environment link challenge")),
          timeoutRelayRequest("Relay environment link challenge"),
        );
    }, Effect.withSpan("clientRuntime.managedRelay.createEnvironmentLinkChallenge")),
    linkEnvironment: Effect.fnUntraced(function* (input) {
      return yield* client.client
        .linkEnvironment({
          headers: bearerHeaders(input.clerkToken),
          payload: input.payload,
        })
        .pipe(
          Effect.mapError(relayRequestError("link relay environment")),
          timeoutRelayRequest("Relay environment linking"),
        );
    }, Effect.withSpan("clientRuntime.managedRelay.linkEnvironment")),
    unlinkEnvironment: Effect.fnUntraced(function* (input) {
      return yield* client.client
        .unlinkEnvironment({
          headers: bearerHeaders(input.clerkToken),
          params: { environmentId: input.environmentId },
          query: input.linkedAt === undefined ? {} : { linkedAt: input.linkedAt },
        })
        .pipe(
          Effect.mapError(relayRequestError("unlink relay environment")),
          timeoutRelayRequest("Relay environment unlinking"),
        );
    }, Effect.withSpan("clientRuntime.managedRelay.unlinkEnvironment")),
    listHostRequests: Effect.fnUntraced(function* (input) {
      return yield* client.client
        .listHostRequests({ headers: bearerHeaders(input.clerkToken) })
        .pipe(
          Effect.map((response) => response.requests),
          Effect.mapError(relayRequestError("list relay host requests")),
          timeoutRelayRequest("Relay host request listing"),
        );
    }, Effect.withSpan("clientRuntime.managedRelay.listHostRequests")),
    approveHostRequest: Effect.fnUntraced(function* (input) {
      return yield* client.client
        .approveHostRequest({
          headers: bearerHeaders(input.clerkToken),
          params: { requestId: input.requestId },
          payload: { hostKeyThumbprint: input.hostKeyThumbprint },
        })
        .pipe(
          Effect.mapError(relayRequestError("approve relay host request")),
          timeoutRelayRequest("Relay host request approval"),
        );
    }, Effect.withSpan("clientRuntime.managedRelay.approveHostRequest")),
    rejectHostRequest: Effect.fnUntraced(function* (input) {
      return yield* client.client
        .rejectHostRequest({
          headers: bearerHeaders(input.clerkToken),
          params: { requestId: input.requestId },
        })
        .pipe(
          Effect.mapError(relayRequestError("reject relay host request")),
          timeoutRelayRequest("Relay host request rejection"),
        );
    }, Effect.withSpan("clientRuntime.managedRelay.rejectHostRequest")),
    getT3ChatLink: Effect.fnUntraced(function* (input) {
      return yield* client.client
        .getT3ChatLink({ headers: bearerHeaders(input.clerkToken) })
        .pipe(
          Effect.mapError(relayRequestError("read linked T3 Chat account")),
          timeoutRelayRequest("Relay T3 Chat link lookup"),
        );
    }, Effect.withSpan("clientRuntime.managedRelay.getT3ChatLink")),
    createT3ChatLinkRequest: Effect.fnUntraced(function* (input) {
      return yield* client.client
        .createT3ChatLinkRequest({ headers: bearerHeaders(input.clerkToken) })
        .pipe(
          Effect.mapError(relayRequestError("start T3 Chat linking")),
          timeoutRelayRequest("Relay T3 Chat link request"),
        );
    }, Effect.withSpan("clientRuntime.managedRelay.createT3ChatLinkRequest")),
    unlinkT3Chat: Effect.fnUntraced(function* (input) {
      return yield* client.client
        .unlinkT3Chat({ headers: bearerHeaders(input.clerkToken) })
        .pipe(
          Effect.mapError(relayRequestError("unlink T3 Chat account")),
          timeoutRelayRequest("Relay T3 Chat unlinking"),
        );
    }, Effect.withSpan("clientRuntime.managedRelay.unlinkT3Chat")),
    getEnvironmentStatus: Effect.fnUntraced(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "environment.id": input.environmentId,
      });
      return yield* runDpopRequest(
        {
          clerkToken: input.clerkToken,
          scopes: input.scopes,
          target: dpopProofTargets.getEnvironmentStatus(input.environmentId),
        },
        (authorization) =>
          client.dpopClient
            .getEnvironmentStatus({
              headers: dpopHeaders(authorization),
              params: { environmentId: input.environmentId },
            })
            .pipe(
              Effect.mapError(relayRequestError("get relay environment status")),
              timeoutRelayRequest("Relay environment status request"),
            ),
      );
    }, Effect.withSpan("clientRuntime.managedRelay.getEnvironmentStatus")),
    connectEnvironment: Effect.fnUntraced(function* <E = never>(
      input: ManagedRelayDpopSubjectAuth<E> & {
        readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
        readonly environmentId: RelayClientEnvironmentRecord["environmentId"];
        readonly deviceId?: string;
      },
    ): Effect.fn.Return<RelayEnvironmentConnectResponse, ManagedRelayClientError | E> {
      yield* Effect.annotateCurrentSpan({
        "environment.id": input.environmentId,
      });
      const subjectAuth: ManagedRelayDpopSubjectAuth<E> =
        input.clerkToken !== undefined
          ? { clerkToken: input.clerkToken }
          : { accountId: input.accountId, resolveClerkToken: input.resolveClerkToken };
      return yield* runDpopRequest(
        {
          ...subjectAuth,
          scopes: input.scopes,
          target: dpopProofTargets.connectEnvironment(input.environmentId),
        },
        (authorization) => {
          const payload: RelayEnvironmentConnectRequest = {
            ...(input.deviceId ? { deviceId: input.deviceId } : {}),
            clientKeyThumbprint: authorization.thumbprint,
          };
          return client.dpopClient
            .connectEnvironment({
              headers: dpopHeaders(authorization),
              params: { environmentId: input.environmentId },
              payload,
            })
            .pipe(
              Effect.mapError(relayRequestError("connect relay environment")),
              timeoutRelayRequest("Relay environment connection"),
            );
        },
      );
    }, Effect.withSpan("clientRuntime.managedRelay.connectEnvironment")),
    registerDevice: Effect.fnUntraced(function* (input) {
      return yield* mobileRegistrationRequest(
        {
          clerkToken: input.clerkToken,
          target: dpopProofTargets.registerDevice(),
        },
        (authorization) =>
          client.mobile
            .registerDevice({
              headers: dpopHeaders(authorization),
              payload: input.payload,
            })
            .pipe(
              Effect.mapError(relayRequestError("register relay mobile device")),
              timeoutRelayRequest("Relay mobile device registration"),
            ),
      );
    }, Effect.withSpan("clientRuntime.managedRelay.registerDevice")),
    unregisterDevice: Effect.fnUntraced(function* (input) {
      return yield* mobileRegistrationRequest(
        {
          clerkToken: input.clerkToken,
          target: dpopProofTargets.unregisterDevice(input.deviceId),
        },
        (authorization) =>
          client.mobile
            .unregisterDevice({
              headers: dpopHeaders(authorization),
              params: { deviceId: input.deviceId },
            })
            .pipe(
              Effect.mapError(relayRequestError("unregister relay mobile device")),
              timeoutRelayRequest("Relay mobile device unregistration"),
            ),
      );
    }, Effect.withSpan("clientRuntime.managedRelay.unregisterDevice")),
    getAgentActivitySnapshot: Effect.fnUntraced(function* (input) {
      return yield* mobileRegistrationRequest(
        {
          clerkToken: input.clerkToken,
          target: dpopProofTargets.getAgentActivitySnapshot(),
        },
        (authorization) =>
          client.mobile
            .getAgentActivitySnapshot({
              headers: dpopHeaders(authorization),
            })
            .pipe(
              Effect.mapError(relayRequestError("read relay agent activity snapshot")),
              timeoutRelayRequest("Relay agent activity snapshot"),
            ),
      );
    }, Effect.withSpan("clientRuntime.managedRelay.getAgentActivitySnapshot")),
    registerLiveActivity: Effect.fnUntraced(function* (input) {
      return yield* mobileRegistrationRequest(
        {
          clerkToken: input.clerkToken,
          target: dpopProofTargets.registerLiveActivity(),
        },
        (authorization) =>
          client.mobile
            .registerLiveActivity({
              headers: dpopHeaders(authorization),
              payload: input.payload,
            })
            .pipe(
              Effect.mapError(relayRequestError("register relay live activity")),
              timeoutRelayRequest("Relay Live Activity registration"),
            ),
      );
    }, Effect.withSpan("clientRuntime.managedRelay.registerLiveActivity")),
    resetTokenCache: SynchronizedRef.set(cachedTokens, []).pipe(
      Effect.andThen(options.accessTokenStore ? options.accessTokenStore.clear : Effect.void),
      Effect.withSpan("clientRuntime.managedRelay.resetTokenCache"),
    ),
  });
});

interface RelaySource {
  readonly client: ManagedRelayClient["Service"];
  readonly auth?: {
    readonly accountId: string;
    readonly resolveClerkToken: Effect.Effect<string, ManagedRelayClientError>;
  };
}

type RelayDirectory = Map<RelaySource, Map<EnvironmentId, RelayClientEnvironmentRecord>>;

function unavailable(action: ManagedRelayRequestAction) {
  return new ManagedRelayRequestFailedError({ action, cause: "Relay source unavailable" });
}

/** @public */
export const make = Effect.fn("ManagedRelayClient.make")(function* (
  options: ManagedRelayClientLayerOptions,
) {
  const primary = yield* makeSingle(options);
  const sources: RelaySource[] = [{ client: primary }];
  // Like the primary URL, personal sessions belong to this runtime. Each issuer gets
  // its own in-memory DPoP cache. Only the primary owns the platform token store.
  for (const session of options.additionalRelays?.() ?? []) {
    const relayUrl = normalizeSecureRelayUrl(session.relayUrl);
    if (!relayUrl || !session.accountId || sources.some((s) => s.client.relayUrl === relayUrl))
      continue;
    const client = yield* makeSingle({ relayUrl, clientId: options.clientId });
    const resolveClerkToken = Effect.gen(function* () {
      const token = yield* session.resolveClerkToken;
      const claims = yield* decodeRelayJwt(token);
      if (
        claims.sub !== session.accountId ||
        (claims.iss !== undefined && claims.iss !== relayUrl)
      ) {
        return yield* unavailable("exchange relay DPoP access token");
      }
      return token;
    }).pipe(Effect.mapError(() => unavailable("exchange relay DPoP access token")));
    sources.push({ client, auth: { accountId: session.accountId, resolveClerkToken } });
  }
  if (sources.length === 1) return primary;

  let generation = 0;
  const directories = new Map<string, RelayDirectory>();
  const preferred = new Map<string, RelaySource>();
  const connected = new Map<string, string>();
  const locks = new Map<EnvironmentId, Semaphore.Semaphore>();
  const sourceKey = (source: RelaySource, accountId: string) =>
    JSON.stringify([source.client.relayUrl, source.auth?.accountId ?? accountId]);
  const routeKey = (accountId: string, id: EnvironmentId) => JSON.stringify([accountId, id]);
  const candidates = (
    accountId: string,
    id: EnvironmentId,
    directory = directories.get(accountId),
  ) => {
    const selected = preferred.get(routeKey(accountId, id));
    return sources
      .filter((source) => directory?.get(source)?.has(id) !== false)
      .sort(
        (a, b) =>
          Number(b === selected) - Number(a === selected) ||
          Number(directory?.has(b)) - Number(directory?.has(a)),
      );
  };

  const sourceToken = (source: RelaySource, clerkToken: string | null) =>
    source.auth?.resolveClerkToken ??
    (clerkToken === null
      ? Effect.fail(unavailable("exchange relay DPoP access token"))
      : Effect.succeed(clerkToken));

  const readStatus = Effect.fn("ManagedRelayClient.readStatus")(function* (
    accountId: string,
    clerkToken: string | null,
    environmentId: EnvironmentId,
    scopes: ReadonlyArray<RelayDpopAccessTokenScope>,
    directory = directories.get(accountId),
  ) {
    const started = generation;
    const key = routeKey(accountId, environmentId);
    const previous = preferred.get(key);
    let offline;
    let failure: ManagedRelayClientError | undefined;
    for (const source of candidates(accountId, environmentId, directory)) {
      const environment = directory?.get(source)?.get(environmentId);
      if (directory && !environment) continue;
      const result = yield* sourceToken(source, clerkToken).pipe(
        Effect.flatMap((token) =>
          source.client.getEnvironmentStatus({ clerkToken: token, environmentId, scopes }),
        ),
        Effect.result,
      );
      if (result._tag === "Failure") {
        failure ??= result.failure;
        continue;
      }
      const status = result.success;
      if (
        status.environmentId !== environmentId ||
        (status.descriptor && status.descriptor.environmentId !== environmentId) ||
        (environment &&
          (environment.endpoint.httpBaseUrl !== status.endpoint.httpBaseUrl ||
            environment.endpoint.wsBaseUrl !== status.endpoint.wsBaseUrl ||
            environment.endpoint.providerKind !== status.endpoint.providerKind))
      ) {
        failure ??= unavailable("get relay environment status");
        continue;
      }
      if (status.status === "online") {
        // A slower status check must not override a successful mint or a sign-out.
        if (generation === started && preferred.get(key) === previous) preferred.set(key, source);
        return { environment, status };
      }
      offline ??= { environment, status };
    }
    if (offline) return offline;
    if (failure) return yield* failure;
    return yield* unavailable("get relay environment status");
  });

  const discoverEnvironments = Effect.fn("ManagedRelayClient.discoverEnvironments")(function* ({
    accountId,
    clerkToken,
  }: {
    accountId: string;
    clerkToken: string | null;
  }): Effect.fn.Return<ManagedRelayListing, ManagedRelayClientError> {
    const started = generation;
    const results = yield* Effect.forEach(
      sources,
      (source) =>
        sourceToken(source, clerkToken).pipe(
          Effect.flatMap((token) => source.client.listEnvironments({ clerkToken: token })),
          Effect.map((records) => ({ source, records })),
          Effect.result,
        ),
      { concurrency: "unbounded" },
    );
    const directory: RelayDirectory = new Map();
    const merged = new Map<EnvironmentId, RelayClientEnvironmentRecord>();
    let failure: ManagedRelayClientError | undefined;
    for (const result of results) {
      if (result._tag === "Failure") {
        failure ??= result.failure;
        continue;
      }
      const { source, records } = result.success;
      directory.set(source, new Map(records.map((record) => [record.environmentId, record])));
      for (const record of records) {
        const id = record.environmentId;
        if (!merged.has(id) || preferred.get(routeKey(accountId, id)) === source)
          merged.set(id, record);
      }
    }
    if (!directory.size && failure) return yield* failure;
    if (started !== generation) return yield* unavailable("list relay-managed environments");
    directories.set(accountId, directory);
    return {
      environments: Array.from(merged.values()),
      complete: !failure,
      status: (record, scopes) =>
        readStatus(accountId, clerkToken, record.environmentId, scopes, directory).pipe(
          Effect.map(({ environment, status }) => ({ environment: environment ?? record, status })),
        ),
    };
  });

  return ManagedRelayClient.of({
    ...primary,
    discoverEnvironments,
    environmentSource: (accountId, id) => {
      // Status probes can change the preferred route without moving the live session.
      const last = connected.get(routeKey(accountId, id));
      if (last) return last;
      const directory = directories.get(accountId);
      const listed = sources.filter((source) => directory?.get(source)?.has(id));
      return listed.length === 1 ? sourceKey(listed[0]!, accountId) : undefined;
    },
    canReuseEnvironmentToken: (accountId, environmentId, relaySource) =>
      sources.some(
        (source) =>
          sourceKey(source, accountId) === relaySource &&
          directories.get(accountId)?.get(source)?.has(environmentId) !== false,
      ),
    listEnvironments: Effect.fnUntraced(function* (input) {
      if (input.primaryOnly) return yield* primary.listEnvironments(input);
      const accountId = Option.getOrElse(yield* relayAccountId(input.clerkToken), () => "");
      return (yield* discoverEnvironments({ accountId, clerkToken: input.clerkToken }))
        .environments;
    }),
    getEnvironmentStatus: Effect.fnUntraced(function* (input) {
      const accountId = Option.getOrElse(yield* relayAccountId(input.clerkToken), () => "");
      return (yield* readStatus(accountId, input.clerkToken, input.environmentId, input.scopes))
        .status;
    }),
    connectEnvironment: Effect.fnUntraced(function* <E>(
      input: ManagedRelayDpopSubjectAuth<E> & {
        readonly environmentId: EnvironmentId;
        readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
        readonly deviceId?: string;
      },
    ) {
      const started = generation;
      const id = input.environmentId;
      const accountId =
        input.accountId ?? Option.getOrElse(yield* relayAccountId(input.clerkToken), () => "");
      const lock = locks.get(id) ?? Semaphore.makeUnsafe(1);
      locks.set(id, lock);
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          let failure: ManagedRelayClientError | E | undefined;
          for (const source of candidates(accountId, id)) {
            if (started !== generation) return yield* unavailable("connect relay environment");
            const result = yield* Effect.result(
              source.client.connectEnvironment<E | ManagedRelayClientError>(
                source.auth ? { ...source.auth, environmentId: id, scopes: input.scopes } : input,
              ),
            );
            if (result._tag === "Failure") {
              failure ??= result.failure;
              continue;
            }
            if (started !== generation) return yield* unavailable("connect relay environment");
            if (result.success.environmentId !== id) {
              failure ??= unavailable("connect relay environment");
              continue;
            }
            const key = routeKey(accountId, id);
            preferred.set(key, source);
            const relaySource = sourceKey(source, accountId);
            if (connected.get(key) !== relaySource) {
              if (options.rememberEnvironmentSource) {
                yield* options.rememberEnvironmentSource(accountId, id, relaySource).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ManagedRelayRequestFailedError({
                        action: "connect relay environment",
                        cause,
                      }),
                  ),
                );
              }
              if (started !== generation) return yield* unavailable("connect relay environment");
              connected.set(key, relaySource);
            }
            return { ...result.success, relaySource };
          }
          return yield* Effect.fail(failure ?? unavailable("connect relay environment"));
        }),
      );
    }),
    resetTokenCache: Effect.gen(function* () {
      generation++;
      directories.clear();
      preferred.clear();
      connected.clear();
      yield* Effect.forEach(sources, (source) => source.client.resetTokenCache, { discard: true });
    }),
  });
});

export const layer = (options: ManagedRelayClientLayerOptions) =>
  Layer.effect(ManagedRelayClient, make(options));
