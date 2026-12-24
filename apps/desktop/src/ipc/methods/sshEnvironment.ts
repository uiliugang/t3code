import {
  bootstrapRemoteBearerSession,
  fetchRemoteSessionState,
  RemoteEnvironmentAuthUndeclaredStatusError,
  type RemoteEnvironmentAuthError,
} from "@t3tools/client-runtime/authorization";
import { fetchRemoteEnvironmentDescriptor } from "@t3tools/client-runtime/environment";
import {
  EnvironmentAuthInvalidError,
  DesktopCloudSandboxConfigSchema,
  DesktopCloudSandboxSaveInputSchema,
  DesktopDiscoveredSshHostSchema,
  DesktopSshBearerBootstrapInputSchema,
  DesktopSshBearerRequestInputSchema,
  DesktopSshEnvironmentEnsureInputSchema,
  DesktopSshEnvironmentEnsureResultSchema,
  DesktopSshEnvironmentTargetSchema,
  DesktopSshHostKeyPromptResolutionInputSchema,
  DesktopSshInstallPublicKeyInputSchema,
  DesktopSshInstallPublicKeyResultSchema,
  DesktopSshManagedConfigHostSchema,
  DesktopSshProbeInputSchema,
  DesktopSshProbeResultSchema,
  DesktopSshPromoteCloudSandboxInputSchema,
  DesktopSshTrustHostKeyInputSchema,
  DesktopSshUpsertConfigInputSchema,
  DesktopSshUpsertConfigResultSchema,
  type DesktopSshEnvironmentTarget,
  type DesktopSshInstallProgress,
  DesktopSshHttpBaseUrlInputSchema,
  DesktopSshPasswordPromptCancelledType,
  DesktopSshPasswordPromptResolutionInputSchema,
  ExecutionEnvironmentDescriptor,
  EnvironmentInternalError,
  EnvironmentOperationForbiddenError,
  EnvironmentRequestInvalidError,
  EnvironmentScopeRequiredError,
  AuthAccessTokenResult,
  AuthSessionState,
} from "@t3tools/contracts";
import { SshHttpBridgeError } from "@t3tools/ssh/errors";
import { resolveLoopbackSshHttpBaseUrl } from "@t3tools/ssh/tunnel";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as SshOnboardingClaims from "../SshOnboardingClaims.ts";
import * as DesktopSshEnvironment from "../../ssh/DesktopSshEnvironment.ts";
import * as DesktopCloudSandbox from "../../ssh/DesktopCloudSandbox.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopSshHostKeyPrompts from "../../ssh/DesktopSshHostKeyPrompts.ts";
import * as DesktopSshPasswordPrompts from "../../ssh/DesktopSshPasswordPrompts.ts";

const DesktopSshEnvironmentRequestOperation = Schema.Literals([
  "fetch-environment-descriptor",
  "bootstrap-bearer-session",
  "fetch-session-state",
]);
type DesktopSshEnvironmentRequestOperation = typeof DesktopSshEnvironmentRequestOperation.Type;

type DesktopSshEnvironmentRequestCause = RemoteEnvironmentAuthError | SshHttpBridgeError;

const isEnvironmentAuthInvalidError = Schema.is(EnvironmentAuthInvalidError);
const isEnvironmentInternalError = Schema.is(EnvironmentInternalError);
const isEnvironmentOperationForbiddenError = Schema.is(EnvironmentOperationForbiddenError);
const isEnvironmentRequestInvalidError = Schema.is(EnvironmentRequestInvalidError);
const isEnvironmentScopeRequiredError = Schema.is(EnvironmentScopeRequiredError);
const isRemoteEnvironmentAuthUndeclaredStatusError = Schema.is(
  RemoteEnvironmentAuthUndeclaredStatusError,
);
const isSshHttpBridgeError = Schema.is(SshHttpBridgeError);

function readSshHttpStatus(cause: DesktopSshEnvironmentRequestCause): number | null {
  if (isRemoteEnvironmentAuthUndeclaredStatusError(cause) || isSshHttpBridgeError(cause)) {
    return cause.status ?? null;
  }
  if (isEnvironmentRequestInvalidError(cause)) {
    return 400;
  }
  if (isEnvironmentAuthInvalidError(cause)) {
    return 401;
  }
  if (isEnvironmentScopeRequiredError(cause)) {
    return 403;
  }
  if (isEnvironmentOperationForbiddenError(cause)) {
    return 403;
  }
  if (isEnvironmentInternalError(cause)) {
    return 500;
  }
  return null;
}

export class DesktopSshEnvironmentRequestError extends Schema.TaggedError<
  DesktopSshEnvironmentRequestError,
  { readonly brand: unique symbol }
>()("DesktopSshEnvironmentRequestError", {
  operation: DesktopSshEnvironmentRequestOperation,
  cause: Schema.Defect(),
  sshHttpStatus: Schema.NullOr(Schema.Number),
}) {
  // The web client matches "[ssh_http:500]" to explain version-skewed SSH pairing.
  override get message() {
    const prefix = this.sshHttpStatus === null ? "" : `[ssh_http:${this.sshHttpStatus}] `;
    return `${prefix}SSH remote API request failed during ${this.operation}.`;
  }
}

const withLoopbackSshApi =
  <A, R>(
    operation: DesktopSshEnvironmentRequestOperation,
    use: (httpBaseUrl: string) => Effect.Effect<A, RemoteEnvironmentAuthError, R>,
  ) =>
  (httpBaseUrl: string): Effect.Effect<A, DesktopSshEnvironmentRequestError, R> =>
    resolveLoopbackSshHttpBaseUrl(httpBaseUrl).pipe(
      Effect.flatMap(use),
      Effect.mapError(
        (cause) =>
          new DesktopSshEnvironmentRequestError({
            operation,
            cause,
            sshHttpStatus: readSshHttpStatus(cause),
          }),
      ),
    );

export const discoverSshHosts = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.DISCOVER_SSH_HOSTS_CHANNEL,
  payload: Schema.Void,
  result: Schema.Array(DesktopDiscoveredSshHostSchema),
  handler: Effect.fn("desktop.ipc.sshEnvironment.discoverHosts")(function* () {
    const sshEnvironment = yield* DesktopSshEnvironment.DesktopSshEnvironment;
    return yield* sshEnvironment.discoverHosts();
  }),
});

export const resolveSshHost = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RESOLVE_SSH_HOST_CHANNEL,
  payload: Schema.String,
  result: DesktopSshEnvironmentTargetSchema,
  handler: Effect.fn("desktop.ipc.sshEnvironment.resolveHost")(function* (alias) {
    const sshEnvironment = yield* DesktopSshEnvironment.DesktopSshEnvironment;
    return yield* sshEnvironment.resolveHost(alias);
  }),
});

export const probeSshTarget = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PROBE_SSH_TARGET_CHANNEL,
  payload: DesktopSshProbeInputSchema,
  result: DesktopSshProbeResultSchema,
  handler: Effect.fn("desktop.ipc.sshEnvironment.probeTarget")(function* (input) {
    const sshEnvironment = yield* DesktopSshEnvironment.DesktopSshEnvironment;
    return yield* sshEnvironment.probeTarget(input);
  }),
});

export const trustSshHostKey = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.TRUST_SSH_HOST_KEY_CHANNEL,
  payload: DesktopSshTrustHostKeyInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.sshEnvironment.trustHostKey")(function* (input) {
    const sshEnvironment = yield* DesktopSshEnvironment.DesktopSshEnvironment;
    yield* sshEnvironment.trustHostKey(input);
  }),
});

export const installSshPublicKey = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.INSTALL_SSH_PUBLIC_KEY_CHANNEL,
  payload: DesktopSshInstallPublicKeyInputSchema,
  result: DesktopSshInstallPublicKeyResultSchema,
  handler: Effect.fn("desktop.ipc.sshEnvironment.installPublicKey")(function* (input) {
    const sshEnvironment = yield* DesktopSshEnvironment.DesktopSshEnvironment;
    return yield* sshEnvironment.installPublicKey(input);
  }),
});

export const listManagedSshConfigHosts = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LIST_MANAGED_SSH_HOSTS_CHANNEL,
  payload: Schema.Void,
  result: Schema.Array(DesktopSshManagedConfigHostSchema),
  handler: Effect.fn("desktop.ipc.sshEnvironment.listManagedConfigHosts")(function* () {
    const sshEnvironment = yield* DesktopSshEnvironment.DesktopSshEnvironment;
    return yield* sshEnvironment.listManagedConfigHosts();
  }),
});

export const upsertSshConfigHost = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPSERT_SSH_CONFIG_HOST_CHANNEL,
  payload: DesktopSshUpsertConfigInputSchema,
  result: DesktopSshUpsertConfigResultSchema,
  handler: Effect.fn("desktop.ipc.sshEnvironment.upsertConfigHost")(function* (input) {
    const sshEnvironment = yield* DesktopSshEnvironment.DesktopSshEnvironment;
    return yield* sshEnvironment.upsertConfigHost(input);
  }),
});

export const removeSshConfigHost = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.REMOVE_SSH_CONFIG_HOST_CHANNEL,
  payload: Schema.String,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.sshEnvironment.removeConfigHost")(function* (alias) {
    const sshEnvironment = yield* DesktopSshEnvironment.DesktopSshEnvironment;
    yield* sshEnvironment.removeConfigHost(alias);
  }),
});

export const promoteCloudSandboxHost = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PROMOTE_CLOUD_SANDBOX_HOST_CHANNEL,
  payload: DesktopSshPromoteCloudSandboxInputSchema,
  result: DesktopSshInstallPublicKeyResultSchema,
  handler: Effect.fn("desktop.ipc.sshEnvironment.promoteCloudSandboxHost")(function* (input) {
    const sshEnvironment = yield* DesktopSshEnvironment.DesktopSshEnvironment;
    return yield* sshEnvironment.promoteCloudSandboxHost(input);
  }),
});

const pendingSshInstalls = new Map<string, Map<Deferred.Deferred<void>, number | undefined>>();

function sshInstallKey(target: DesktopSshEnvironmentTarget) {
  return JSON.stringify([target.alias, target.hostname, target.username, target.port]);
}

export const ensureSshEnvironment = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.ENSURE_SSH_ENVIRONMENT_CHANNEL,
  payload: DesktopSshEnvironmentEnsureInputSchema,
  result: DesktopSshEnvironmentEnsureResultSchema,
  handler: Effect.fn("desktop.ipc.sshEnvironment.ensureEnvironment")(function* (
    { target, options },
    event,
  ) {
    const sshEnvironment = yield* DesktopSshEnvironment.DesktopSshEnvironment;
    const renderer =
      options?.claimTunnel === true && event !== undefined
        ? Electron.webContents.fromId(event.sender.id)
        : undefined;
    const document =
      renderer === undefined ? undefined : SshOnboardingClaims.watchDocument(renderer);
    const key = sshInstallKey(target);
    const sender = event?.sender;
    const reportInstallProgress = (progress: DesktopSshInstallProgress) => {
      if (sender?.isDestroyed?.() === false) {
        sender.send?.(IpcChannels.SSH_INSTALL_PROGRESS_CHANNEL, target, progress);
      }
    };
    return yield* Effect.acquireUseRelease(
      Deferred.make<void>().pipe(
        Effect.tap((cancel) =>
          Effect.sync(() => {
            const pending = pendingSshInstalls.get(key) ?? new Map();
            pending.set(cancel, sender?.id);
            pendingSshInstalls.set(key, pending);
          }),
        ),
      ),
      (cancel) =>
        sshEnvironment.ensureEnvironment(target, { ...options, reportInstallProgress }).pipe(
          Effect.tap((bootstrap) => {
            const token = bootstrap.tunnelClaim;
            if (token === undefined) return Effect.void;
            const finish = (retain: boolean) => sshEnvironment.finishTunnelClaim(token, retain);
            return renderer === undefined || document === undefined
              ? finish(false)
              : SshOnboardingClaims.track(renderer, document, token, finish);
          }),
          Effect.catchIf(DesktopSshEnvironment.isDesktopSshPasswordPromptCancellation, (error) =>
            Effect.succeed({ type: DesktopSshPasswordPromptCancelledType, message: error.message }),
          ),
          Effect.raceFirst(
            Deferred.await(cancel).pipe(
              Effect.as({
                type: DesktopSshPasswordPromptCancelledType,
                message: "SSH installation cancelled.",
              }),
            ),
          ),
        ),
      (cancel) =>
        Effect.sync(() => {
          const pending = pendingSshInstalls.get(key);
          pending?.delete(cancel);
          if (pending?.size === 0) pendingSshInstalls.delete(key);
          if (pending && !Array.from(pending.values()).includes(sender?.id)) {
            reportInstallProgress({ phase: "finished" });
          }
        }),
    );
  }),
});

export const cloudSandboxEnabled = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CLOUD_SANDBOX_ENABLED_CHANNEL,
  payload: Schema.UndefinedOr(Schema.Boolean),
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.cloudSandbox.enabled")(function* (enabled) {
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    const current =
      enabled === undefined
        ? yield* settings.get
        : (yield* settings.setCloudSandboxEnabled(enabled)).settings;
    return current.cloudSandboxEnabled;
  }),
});

export const getCloudSandboxConfig = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_CLOUD_SANDBOX_CONFIG_CHANNEL,
  payload: Schema.Void,
  result: Schema.Array(DesktopCloudSandboxConfigSchema),
  handler: Effect.fn("desktop.ipc.cloudSandbox.get")(function* () {
    const sandbox = yield* DesktopCloudSandbox.DesktopCloudSandbox;
    return yield* sandbox.get;
  }),
});

export const saveCloudSandboxConfig = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SAVE_CLOUD_SANDBOX_CONFIG_CHANNEL,
  payload: DesktopCloudSandboxSaveInputSchema,
  result: Schema.Array(DesktopCloudSandboxConfigSchema),
  handler: Effect.fn("desktop.ipc.cloudSandbox.save")(function* (input) {
    const sandbox = yield* DesktopCloudSandbox.DesktopCloudSandbox;
    return yield* sandbox.save(input);
  }),
});

export const clearCloudSandboxConfig = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CLEAR_CLOUD_SANDBOX_CONFIG_CHANNEL,
  payload: DesktopCloudSandboxConfigSchema,
  result: Schema.Array(DesktopCloudSandboxConfigSchema),
  handler: Effect.fn("desktop.ipc.cloudSandbox.clear")(function* (target) {
    const sandbox = yield* DesktopCloudSandbox.DesktopCloudSandbox;
    return yield* sandbox.clear(target);
  }),
});

export const resetCloudSandboxConfig = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RESET_CLOUD_SANDBOX_CONFIG_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.cloudSandbox.reset")(function* () {
    const sandbox = yield* DesktopCloudSandbox.DesktopCloudSandbox;
    yield* sandbox.reset;
  }),
});

export const releaseSshTunnelClaim = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RELEASE_SSH_TUNNEL_CLAIM_CHANNEL,
  payload: Schema.String,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.sshEnvironment.releaseTunnelClaim")(function* (claim, event) {
    const renderer = event === undefined ? undefined : Electron.webContents.fromId(event.sender.id);
    if (renderer !== undefined) yield* SshOnboardingClaims.finish(renderer, claim);
  }),
});

export const disconnectSshEnvironment = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.DISCONNECT_SSH_ENVIRONMENT_CHANNEL,
  payload: DesktopSshEnvironmentTargetSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.sshEnvironment.disconnectEnvironment")(function* (target) {
    const sshEnvironment = yield* DesktopSshEnvironment.DesktopSshEnvironment;
    for (const cancel of pendingSshInstalls.get(sshInstallKey(target))?.keys() ?? []) {
      yield* Deferred.succeed(cancel, undefined);
    }
    yield* sshEnvironment.disconnectEnvironment(target);
  }),
});

export const fetchSshEnvironmentDescriptor = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.FETCH_SSH_ENVIRONMENT_DESCRIPTOR_CHANNEL,
  payload: DesktopSshHttpBaseUrlInputSchema,
  result: ExecutionEnvironmentDescriptor,
  handler: Effect.fn("desktop.ipc.sshEnvironment.fetchDescriptor")(function* ({ httpBaseUrl }) {
    return yield* withLoopbackSshApi("fetch-environment-descriptor", (resolvedHttpBaseUrl) =>
      fetchRemoteEnvironmentDescriptor({ httpBaseUrl: resolvedHttpBaseUrl }),
    )(httpBaseUrl);
  }),
});

export const bootstrapSshBearerSession = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.BOOTSTRAP_SSH_BEARER_SESSION_CHANNEL,
  payload: DesktopSshBearerBootstrapInputSchema,
  result: AuthAccessTokenResult,
  handler: Effect.fn("desktop.ipc.sshEnvironment.bootstrapBearerSession")(function* ({
    httpBaseUrl,
    credential,
  }) {
    return yield* withLoopbackSshApi("bootstrap-bearer-session", (resolvedHttpBaseUrl) =>
      bootstrapRemoteBearerSession({
        httpBaseUrl: resolvedHttpBaseUrl,
        credential,
      }),
    )(httpBaseUrl);
  }),
});

export const fetchSshSessionState = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.FETCH_SSH_SESSION_STATE_CHANNEL,
  payload: DesktopSshBearerRequestInputSchema,
  result: AuthSessionState,
  handler: Effect.fn("desktop.ipc.sshEnvironment.fetchSessionState")(function* ({
    httpBaseUrl,
    bearerToken,
  }) {
    return yield* withLoopbackSshApi("fetch-session-state", (resolvedHttpBaseUrl) =>
      fetchRemoteSessionState({
        httpBaseUrl: resolvedHttpBaseUrl,
        bearerToken,
      }),
    )(httpBaseUrl);
  }),
});

export const resolveSshPasswordPrompt = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RESOLVE_SSH_PASSWORD_PROMPT_CHANNEL,
  payload: DesktopSshPasswordPromptResolutionInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.sshEnvironment.resolvePasswordPrompt")(function* ({
    requestId,
    password,
    installPublicKey,
  }) {
    const prompts = yield* DesktopSshPasswordPrompts.DesktopSshPasswordPrompts;
    yield* prompts.resolve({
      requestId,
      password,
      ...(installPublicKey === undefined ? {} : { installPublicKey }),
    });
  }),
});

export const resolveSshHostKeyPrompt = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RESOLVE_SSH_HOST_KEY_PROMPT_CHANNEL,
  payload: DesktopSshHostKeyPromptResolutionInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.sshEnvironment.resolveHostKeyPrompt")(function* ({
    requestId,
    accept,
  }) {
    const prompts = yield* DesktopSshHostKeyPrompts.DesktopSshHostKeyPrompts;
    yield* prompts.resolve({ requestId, accept });
  }),
});
