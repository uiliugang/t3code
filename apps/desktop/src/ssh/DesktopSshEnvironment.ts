import {
  effectiveCloudSandboxUsername,
  SshOnboardingErrorCode,
  type DesktopDiscoveredSshHost,
  type DesktopSshEnvironmentBootstrap,
  type DesktopSshEnvironmentEnsureOptions,
  type DesktopSshEnvironmentTarget,
  type DesktopSshInstallPublicKeyInput,
  type DesktopSshInstallPublicKeyResult,
  type DesktopSshManagedConfigHost,
  type DesktopSshProbeInput,
  type DesktopSshProbeResult,
  type DesktopSshPromoteCloudSandboxInput,
  type DesktopSshTrustHostKeyInput,
  type DesktopSshUpsertConfigInput,
  type DesktopSshUpsertConfigResult,
} from "@t3tools/contracts";
import { CLI_RELEASE_BASE_URL_ENV } from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as SshAuth from "@t3tools/ssh/auth";
import { inspectSshConfigAlias, resolveSshTarget } from "@t3tools/ssh/command";
import { discoverSshHosts } from "@t3tools/ssh/config";
import * as SshOnboarding from "@t3tools/ssh/onboarding";
import {
  SshCommandError,
  SshHostDiscoveryError,
  SshInvalidTargetError,
  SshLaunchError,
  SshPairingError,
  SshPasswordPromptError,
  SshReadinessError,
} from "@t3tools/ssh/errors";
import * as SshTunnel from "@t3tools/ssh/tunnel";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import serverPackageJson from "../../../server/package.json" with { type: "json" };

import type * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";

import * as DesktopSshHostKeyPrompts from "./DesktopSshHostKeyPrompts.ts";
import * as DesktopSshPasswordPrompts from "./DesktopSshPasswordPrompts.ts";
import * as DesktopCloudSandbox from "./DesktopCloudSandbox.ts";

export type DesktopSshEnvironmentRuntimeServices =
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | NetService.NetService;

export type DesktopSshEnvironmentOperationError =
  | SshCommandError
  | SshInvalidTargetError
  | SshLaunchError
  | SshPairingError
  | SshReadinessError
  | SshPasswordPromptError
  | NetService.NetError;

export type DesktopSshEnvironmentDiscoverError = SshHostDiscoveryError;

export class DesktopSshEnvironment extends Context.Service<
  DesktopSshEnvironment,
  {
    readonly discoverHosts: (input?: {
      readonly homeDir?: string;
    }) => Effect.Effect<readonly DesktopDiscoveredSshHost[], DesktopSshEnvironmentDiscoverError>;
    readonly resolveHost: (
      alias: string,
    ) => Effect.Effect<DesktopSshEnvironmentTarget, SshCommandError | SshInvalidTargetError>;
    readonly probeTarget: (
      input: DesktopSshProbeInput,
    ) => Effect.Effect<DesktopSshProbeResult, SshCommandError | SshInvalidTargetError>;
    readonly trustHostKey: (
      input: DesktopSshTrustHostKeyInput,
    ) => Effect.Effect<void, SshCommandError | SshInvalidTargetError>;
    readonly installPublicKey: (
      input: DesktopSshInstallPublicKeyInput,
    ) => Effect.Effect<DesktopSshInstallPublicKeyResult, SshCommandError | SshInvalidTargetError>;
    readonly listManagedConfigHosts: () => Effect.Effect<
      readonly DesktopSshManagedConfigHost[],
      SshCommandError
    >;
    readonly upsertConfigHost: (
      input: DesktopSshUpsertConfigInput,
    ) => Effect.Effect<DesktopSshUpsertConfigResult, SshCommandError | SshInvalidTargetError>;
    readonly removeConfigHost: (
      alias: string,
    ) => Effect.Effect<void, SshCommandError | SshInvalidTargetError>;
    readonly promoteCloudSandboxHost: (
      input: DesktopSshPromoteCloudSandboxInput,
    ) => Effect.Effect<DesktopSshInstallPublicKeyResult, SshCommandError | SshInvalidTargetError>;
    readonly ensureEnvironment: (
      target: DesktopSshEnvironmentTarget,
      options?: DesktopSshEnvironmentEnsureOptions &
        Pick<SshTunnel.EnsureSshEnvironmentOptions, "reportInstallProgress">,
    ) => Effect.Effect<DesktopSshEnvironmentBootstrap, DesktopSshEnvironmentOperationError>;
    readonly finishTunnelClaim: (claim: string, retain: boolean) => Effect.Effect<void>;
    readonly disconnectEnvironment: (
      target: DesktopSshEnvironmentTarget,
    ) => Effect.Effect<void, DesktopSshEnvironmentOperationError>;
    readonly closeAllTunnels: Effect.Effect<void>;
  }
>()("@t3tools/desktop/ssh/DesktopSshEnvironment") {}

export interface DesktopSshEnvironmentLayerOptions {
  readonly resolveCliRunner?: Effect.Effect<SshTunnel.RemoteT3RunnerOptions>;
  readonly resolveLauncherId?: Effect.Effect<string | null>;
}

export const resolveDesktopSshCliRunner = (
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
  env: NodeJS.ProcessEnv,
): SshTunnel.RemoteT3RunnerOptions => {
  const devRemoteEntryPath = Option.getOrUndefined(environment.devRemoteT3ServerEntryPath);
  if (environment.isDevelopment && devRemoteEntryPath !== undefined) {
    return {
      nodeScriptPath: devRemoteEntryPath,
      nodeEngineRange: serverPackageJson.engines.node,
    };
  }
  const releaseBaseUrl = env[CLI_RELEASE_BASE_URL_ENV]?.trim() || undefined;
  return {
    archiveVersion: environment.appVersion,
    relayCacheDirectory: environment.path.join(environment.stateDir, "ssh-downloads"),
    ...(releaseBaseUrl === undefined ? {} : { releaseBaseUrl }),
  };
};

// Remote servers record this ID as their owner, so it has to outlive restarts,
// updates and edits to a saved connection. Without a stored one there is none.
export const readOrCreateLauncherId = Effect.fn("desktop.ssh.readOrCreateLauncherId")(
  function* (filePath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const random = yield* SecureRandom.SecureRandom;
    // Any other read failure may hide a stored ID, which a new one would overwrite.
    const stored = yield* fileSystem.readFileString(filePath).pipe(
      Effect.catchIf(
        (cause) => cause.reason._tag === "NotFound",
        () => Effect.succeed(""),
      ),
    );
    if (/^[0-9a-f]{32}$/u.test(stored.trim())) return stored.trim();
    const launcherId = (yield* random.uuidV4()).replace(/-/g, "");
    yield* fileSystem.writeFileString(filePath, `${launcherId}\n`);
    return launcherId;
  },
  Effect.orElseSucceed(() => null),
);

function discoverDesktopSshHostsEffect(input?: { readonly homeDir?: string }) {
  return discoverSshHosts(input ?? {});
}

export interface ResolvedSshConnectionPassword {
  readonly value: Redacted.Redacted<string>;
  readonly source: "manual" | "cloud-sandbox";
}

/** Case-insensitive check that an SSH alias still resolves to the host the user verified. */
export function sshResolvedHostnameMatches(
  expectedHostname: string | undefined,
  resolvedHostname: string,
): boolean {
  const normalized = expectedHostname?.trim().toLowerCase();
  return (
    normalized === undefined ||
    normalized.length === 0 ||
    resolvedHostname.trim().toLowerCase() === normalized
  );
}

/**
 * Chooses the password to send to an SSH target after checking the resolved hostname. A mismatch
 * fails closed before either a manual or stored Cloud Sandbox password is released, and disabling
 * the sandbox password keeps stored credentials off the connection entirely.
 */
export const resolveSshConnectionPassword = Effect.fn("desktop.ssh.resolveConnectionPassword")(
  function* (input: {
    readonly target: DesktopSshEnvironmentTarget;
    readonly expectedHostname?: string;
    readonly password?: Redacted.Redacted<string>;
    readonly disableCloudSandboxPassword?: boolean;
    readonly resolved: DesktopSshEnvironmentTarget;
    readonly sandboxPasswordFor: (
      target: DesktopSshEnvironmentTarget,
    ) => Effect.Effect<Redacted.Redacted<string> | undefined, never>;
  }): Effect.fn.Return<ResolvedSshConnectionPassword | undefined, SshPasswordPromptError> {
    if (!sshResolvedHostnameMatches(input.expectedHostname, input.resolved.hostname)) {
      return yield* new SshPasswordPromptError({
        message: `[${SshOnboardingErrorCode.targetHostnameDrift}] Refusing to send an SSH password to ${input.resolved.hostname}: the verified host was ${input.expectedHostname ?? ""}.`,
      });
    }
    if (input.password !== undefined) {
      return { value: input.password, source: "manual" as const };
    }
    if (input.disableCloudSandboxPassword === true) return undefined;
    return yield* input
      .sandboxPasswordFor(input.resolved)
      .pipe(
        Effect.map((value) =>
          value === undefined ? undefined : { value, source: "cloud-sandbox" as const },
        ),
      );
  },
);

const isSshPasswordPromptError = Schema.is(SshPasswordPromptError);

export function isDesktopSshPasswordPromptCancellation(
  error: unknown,
): error is SshPasswordPromptError {
  return (
    isSshPasswordPromptError(error) &&
    DesktopSshPasswordPrompts.isDesktopSshPasswordPromptCancellation(error.cause)
  );
}

function unexpectedPasswordPromptError(error: never): never {
  throw new Error(`Unhandled desktop SSH password prompt error: ${String(error)}`);
}

function toSshPasswordPromptError(
  cause: DesktopSshPasswordPrompts.DesktopSshPasswordPromptRequestError,
): SshPasswordPromptError {
  let message: string;
  switch (cause._tag) {
    case "DesktopSshPromptRequestIdGenerationError":
      message = "Secure randomness is unavailable.";
      break;
    case "DesktopSshPromptWindowUnavailableError":
    case "DesktopSshPromptPresentationError":
      message = "T3 Code window is not available for SSH authentication.";
      break;
    case "DesktopSshPromptTimedOutError":
      message = `SSH authentication timed out for ${cause.destination}.`;
      break;
    case "DesktopSshPromptCancelledError":
      message = `SSH authentication cancelled for ${cause.destination}.`;
      break;
    case "DesktopSshPromptWindowClosedError":
      message = "SSH authentication was cancelled because the app window closed.";
      break;
    case "DesktopSshPromptServiceStoppedError":
      message = "SSH password prompt service stopped.";
      break;
    default:
      return unexpectedPasswordPromptError(cause);
  }
  return new SshPasswordPromptError({ message, cause });
}

const makePasswordPrompt = (
  prompts: DesktopSshPasswordPrompts.DesktopSshPasswordPrompts["Service"],
): SshAuth.SshPasswordPrompt["Service"] => ({
  isAvailable: true,
  request: (request: SshAuth.SshPasswordRequest) =>
    prompts.request(request).pipe(Effect.mapError(toSshPasswordPromptError)),
});

/** @public */
export const make = Effect.gen(function* () {
  const manager = yield* SshTunnel.SshEnvironmentManager;
  const prompts = yield* DesktopSshPasswordPrompts.DesktopSshPasswordPrompts;
  const hostKeyPromptsOption = yield* Effect.serviceOption(
    DesktopSshHostKeyPrompts.DesktopSshHostKeyPrompts,
  );
  const sandbox = yield* DesktopCloudSandbox.DesktopCloudSandbox;
  const runtimeContext = yield* Effect.context<DesktopSshEnvironmentRuntimeServices>();
  const passwordPrompt = SshAuth.SshPasswordPrompt.of(makePasswordPrompt(prompts));
  const hostKeyPrompt = SshAuth.SshHostKeyPrompt.of(
    Option.match(hostKeyPromptsOption, {
      onNone: () => ({
        isAvailable: false,
        confirm: () => Effect.succeed(false),
      }),
      onSome: (service) => ({
        isAvailable: true,
        confirm: (target) => service.confirm(target),
      }),
    }),
  );
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  yield* powerMonitor.onSimpleEvent("resume", () => {
    runSync(manager.markTunnelsUnverified);
  });

  return DesktopSshEnvironment.of({
    discoverHosts: Effect.fn("desktop.ssh.discoverHosts")(function* (input) {
      return yield* discoverDesktopSshHostsEffect(input);
    }, Effect.provide(runtimeContext)),
    resolveHost: Effect.fn("desktop.ssh.resolveHost")(function* (alias) {
      return yield* resolveSshTarget(alias.trim());
    }, Effect.provide(runtimeContext)),
    probeTarget: Effect.fn("desktop.ssh.probeTarget")(function* (input) {
      return yield* SshOnboarding.probeSshTarget(input);
    }, Effect.provide(runtimeContext)),
    trustHostKey: Effect.fn("desktop.ssh.trustHostKey")(function* (input) {
      return yield* SshOnboarding.trustSshHostKey(input);
    }, Effect.provide(runtimeContext)),
    installPublicKey: Effect.fn("desktop.ssh.installPublicKey")(function* (input) {
      return yield* SshOnboarding.installSshPublicKey(input);
    }, Effect.provide(runtimeContext)),
    listManagedConfigHosts: Effect.fn("desktop.ssh.listManagedConfigHosts")(function* () {
      return yield* SshOnboarding.listManagedSshConfigHosts();
    }, Effect.provide(runtimeContext)),
    upsertConfigHost: Effect.fn("desktop.ssh.upsertConfigHost")(function* (input) {
      return yield* SshOnboarding.upsertSshConfigHost(input);
    }, Effect.provide(runtimeContext)),
    removeConfigHost: Effect.fn("desktop.ssh.removeConfigHost")(function* (alias) {
      return yield* SshOnboarding.removeSshConfigHost(alias);
    }, Effect.provide(runtimeContext)),
    promoteCloudSandboxHost: Effect.fn("desktop.ssh.promoteCloudSandboxHost")(function* (input) {
      const systemUsername = yield* HostProcess.Username;
      const username =
        input.username?.trim() ||
        effectiveCloudSandboxUsername(input.target) ||
        systemUsername?.trim() ||
        null;
      if (!username) {
        return yield* new SshInvalidTargetError({
          message: "Specify an SSH username before upgrading this host to key-based login.",
        });
      }
      const password = yield* sandbox
        .passwordFor({
          alias: input.target.alias ?? input.target.hostname,
          hostname: input.target.hostname,
          port: input.target.port,
          username,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new SshCommandError({
                command: ["cloud-sandbox"],
                exitCode: null,
                stderr: "",
                message: cause.message,
                cause,
              }),
          ),
        );
      if (password === undefined) {
        return yield* new SshInvalidTargetError({
          message: "Saved Cloud Sandbox password is not available for this host.",
        });
      }
      const connectionAlias = input.target.alias ?? input.target.hostname;
      const installed = yield* SshOnboarding.installSshPublicKey({
        host: input.target.hostname,
        port: input.target.port,
        username,
        password,
        writeSshConfig: input.writeSshConfig ?? true,
        alias: input.alias ?? connectionAlias,
        connectionAlias,
      });
      if (
        installed.verifiedBatchMode &&
        installed.configWarningCode === undefined &&
        input.removeStoredPassword !== false
      ) {
        yield* sandbox.clear(input.target).pipe(Effect.ignore);
      }
      return installed;
    }, Effect.provide(runtimeContext)),
    ensureEnvironment: Effect.fn("desktop.ssh.ensureEnvironment")(
      function* (target, ensureOptions) {
        const { password, expectedHostname, disableCloudSandboxPassword, ...options } =
          ensureOptions ?? {};
        const expectedHostnameMismatch = (resolvedHostname: string) =>
          new SshInvalidTargetError({
            message: `[${SshOnboardingErrorCode.targetHostnameDrift}] SSH target ${target.alias || target.hostname} resolved to ${resolvedHostname}, but ${expectedHostname ?? ""} was verified. Re-probe and try again.`,
          });
        const connectionAlias = target.alias.trim() || target.hostname.trim();
        const pendingInstallRef = yield* Ref.make<{
          readonly password: Redacted.Redacted<string>;
          readonly hostname: string;
          readonly port: number | null;
          readonly username: string | null;
          readonly connectionAlias: string;
        } | null>(null);
        const sessionPasswordPrompt = SshAuth.SshPasswordPrompt.of({
          isAvailable: true,
          request: Effect.fn("SshAuth.SshPasswordPrompt.request")(function* (request) {
            const resolution = yield* prompts.requestWithOptions(request).pipe(
              Effect.tap((resolution) =>
                Ref.set(
                  pendingInstallRef,
                  resolution.installPublicKey &&
                    request.canInstallPublicKey !== false &&
                    resolution.password.length > 0
                    ? {
                        password: Redacted.make(resolution.password),
                        hostname: resolution.hostname || request.hostname || target.hostname,
                        port: resolution.port ?? request.port ?? target.port ?? null,
                        username:
                          resolution.username ?? request.username ?? target.username ?? null,
                        connectionAlias,
                      }
                    : null,
                ),
              ),
              Effect.mapError(toSshPasswordPromptError),
            );
            return resolution.password;
          }),
        });
        const run = Effect.gen(function* () {
          if (expectedHostname !== undefined && expectedHostname.trim().length > 0) {
            const resolvedForGuard = yield* resolveSshTarget(target.alias || target.hostname, {
              username: target.username,
              port: target.port,
            });
            if (!sshResolvedHostnameMatches(expectedHostname, resolvedForGuard.hostname)) {
              return yield* expectedHostnameMismatch(resolvedForGuard.hostname);
            }
          }
          const bootstrap = yield* manager.ensureEnvironment(target, {
            ...options,
            // A typed password is the user asking for a fresh attempt even while the host is in
            // its unreachable backoff. Resolving the sandbox callback never bypasses the breaker.
            ...(password === undefined ? {} : { bypassUnreachableBackoff: true }),
            passwordForTarget: Effect.fn("desktop.ssh.passwordForTarget")(function* (resolved) {
              return yield* resolveSshConnectionPassword({
                target,
                ...(expectedHostname === undefined ? {} : { expectedHostname }),
                ...(password === undefined ? {} : { password }),
                ...(disableCloudSandboxPassword === undefined
                  ? {}
                  : { disableCloudSandboxPassword }),
                resolved,
                sandboxPasswordFor: (resolvedTarget) =>
                  sandbox.passwordFor(resolvedTarget).pipe(Effect.orElseSucceed(() => undefined)),
              });
            }),
          });
          const pendingInstall = yield* Ref.getAndSet(pendingInstallRef, null);
          if (pendingInstall !== null) {
            const systemUser = yield* HostProcess.Username;
            const effectiveUser =
              pendingInstall.username ??
              bootstrap.target.username ??
              target.username ??
              systemUser?.trim() ??
              null;
            const effectiveHost = pendingInstall.hostname || bootstrap.target.hostname;
            const effectivePort = pendingInstall.port ?? bootstrap.target.port ?? target.port ?? 22;
            const aliasInspection = yield* inspectSshConfigAlias(pendingInstall.connectionAlias, {
              username: effectiveUser,
              port: effectivePort,
            });
            if (!aliasInspection.ok || aliasInspection.usesSshConfigProxy) {
              yield* Effect.logWarning("desktop.ssh.postLoginKeyInstall.blocked", {
                host: effectiveHost,
                port: effectivePort,
                connectionAlias: pendingInstall.connectionAlias,
                ok: aliasInspection.ok,
                usesSshConfigProxy: aliasInspection.usesSshConfigProxy,
              });
            } else if (
              effectiveUser !== null &&
              effectiveHost.length > 0 &&
              sshResolvedHostnameMatches(expectedHostname, effectiveHost)
            ) {
              yield* SshOnboarding.installSshPublicKey({
                host: effectiveHost,
                port: effectivePort,
                username: effectiveUser,
                password: pendingInstall.password,
                writeSshConfig: false,
                connectionAlias: pendingInstall.connectionAlias,
              }).pipe(
                Effect.tapError((cause) =>
                  Effect.logWarning("desktop.ssh.postLoginKeyInstall.failed", {
                    host: effectiveHost,
                    port: effectivePort,
                    cause,
                  }),
                ),
                Effect.ignore,
              );
            }
          }
          return bootstrap;
        });
        return yield* run.pipe(
          Effect.provideService(SshAuth.SshPasswordPrompt, sessionPasswordPrompt),
          Effect.provideService(SshAuth.SshHostKeyPrompt, hostKeyPrompt),
          Effect.provide(runtimeContext),
          Effect.ensuring(Ref.set(pendingInstallRef, null)),
        );
      },
    ),
    finishTunnelClaim: manager.finishTunnelClaim,
    disconnectEnvironment: Effect.fn("desktop.ssh.disconnectEnvironment")(
      function* (target) {
        return yield* manager.disconnectEnvironment(target);
      },
      Effect.provideService(SshAuth.SshPasswordPrompt, passwordPrompt),
      Effect.provideService(SshAuth.SshHostKeyPrompt, hostKeyPrompt),
      Effect.provide(runtimeContext),
    ),
    closeAllTunnels: manager.closeAllTunnels,
  });
});

export const layer = (options: DesktopSshEnvironmentLayerOptions = {}) =>
  Layer.effect(DesktopSshEnvironment, make).pipe(
    Layer.provide(
      SshTunnel.SshEnvironmentManager.layer({
        ...(options.resolveCliRunner === undefined
          ? {}
          : { resolveCliRunner: options.resolveCliRunner }),
        ...(options.resolveLauncherId === undefined
          ? {}
          : { resolveLauncherId: options.resolveLauncherId }),
      }),
    ),
  );
