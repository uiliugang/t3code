import {
  SshOnboardingErrorCode,
  type DesktopSshEnvironmentTarget,
  type DesktopSshHostKeyPromptRequest,
} from "@t3tools/contracts";
import { inspectSshConfigAlias } from "@t3tools/ssh/command";
import { SshPasswordPromptError } from "@t3tools/ssh/errors";
import * as SshOnboarding from "@t3tools/ssh/onboarding";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import {
  SSH_HOST_KEY_PROMPT_CHANNEL,
  SSH_HOST_KEY_PROMPT_SETTLED_CHANNEL,
} from "../ipc/channels.ts";

const DEFAULT_HOST_KEY_PROMPT_TIMEOUT_MS = 2 * 60 * 1000;

interface PendingHostKeyPrompt {
  readonly requestId: string;
  readonly deferred: Deferred.Deferred<boolean>;
}

export class DesktopSshHostKeyPrompts extends Context.Service<
  DesktopSshHostKeyPrompts,
  {
    readonly confirm: (
      target: DesktopSshEnvironmentTarget,
    ) => Effect.Effect<boolean, SshPasswordPromptError>;
    readonly resolve: (input: {
      readonly requestId: string;
      readonly accept: boolean;
    }) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/ssh/DesktopSshHostKeyPrompts") {}

const make = Effect.fn("desktop.sshHostKeyPrompts.make")(function* (options?: {
  readonly timeoutMs?: number;
  readonly homeDir?: string;
}) {
  const onboardingOptions =
    options?.homeDir !== undefined ? { homeDir: options.homeDir } : undefined;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const random = yield* SecureRandom.SecureRandom;
  const runtimeContext = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();
  const pendingRef = yield* Ref.make(new Map<string, PendingHostKeyPrompt>());
  const timeoutMs = options?.timeoutMs ?? DEFAULT_HOST_KEY_PROMPT_TIMEOUT_MS;

  const removePending = (requestId: string) =>
    Ref.modify(pendingRef, (entries) => {
      const entry = entries.get(requestId);
      if (entry === undefined) return [Option.none<PendingHostKeyPrompt>(), entries] as const;
      const next = new Map(entries);
      next.delete(requestId);
      return [Option.some(entry), next] as const;
    });

  yield* Effect.addFinalizer(() =>
    Ref.getAndSet(pendingRef, new Map()).pipe(
      Effect.flatMap((entries) =>
        Effect.forEach(
          entries.values(),
          (entry) => Deferred.succeed(entry.deferred, false).pipe(Effect.asVoid),
          { discard: true },
        ),
      ),
      Effect.ignore,
    ),
  );

  const resolve: DesktopSshHostKeyPrompts["Service"]["resolve"] = Effect.fn(
    "desktop.sshHostKeyPrompts.resolve",
  )(function* (input) {
    const requestId = input.requestId.trim();
    if (requestId.length === 0) return;
    const pending = yield* removePending(requestId);
    if (Option.isNone(pending)) return;
    yield* Deferred.succeed(pending.value.deferred, input.accept).pipe(Effect.asVoid);
  });

  const confirm: DesktopSshHostKeyPrompts["Service"]["confirm"] = Effect.fn(
    "desktop.sshHostKeyPrompts.confirm",
  )(function* (target) {
    const host = target.hostname.trim() || target.alias.trim();
    const port = target.port ?? 22;
    const alias = target.alias.trim() || host;
    const aliasInspection = yield* inspectSshConfigAlias(alias, {
      username: target.username,
      ...(target.port === null ? {} : { port: target.port }),
      ...(options?.homeDir === undefined ? {} : { homeDir: options.homeDir }),
    }).pipe(Effect.provide(runtimeContext));
    if (!aliasInspection.ok) {
      return yield* new SshPasswordPromptError({
        message: `[${SshOnboardingErrorCode.sshConfigResolveFailed}] Could not resolve SSH config for ${alias}${aliasInspection.error ? `: ${aliasInspection.error}` : "."}`,
      });
    }
    if (aliasInspection.usesSshConfigProxy) {
      return yield* new SshPasswordPromptError({
        message: `[${SshOnboardingErrorCode.proxyHostKeyUnsupported}] SSH host ${alias} uses an SSH config proxy, so T3 cannot scan its host key directly. Verify the host key in a terminal with ssh and connect again; StrictHostKeyChecking stays enabled.`,
      });
    }
    const probed = yield* SshOnboarding.probeSshHostKey(host, port, onboardingOptions).pipe(
      Effect.provide(runtimeContext),
      Effect.mapError(
        (cause) =>
          new SshPasswordPromptError({
            message: cause.message,
            cause,
          }),
      ),
    );
    if (probed.status === "matched") return true;
    if (probed.status === "revoked") {
      return yield* new SshPasswordPromptError({
        message: `The SSH host key for ${probed.host}:${probed.port} is marked revoked in ~/.ssh/known_hosts and cannot be trusted.`,
      });
    }
    if (probed.status === "ca-trusted") {
      return yield* new SshPasswordPromptError({
        message: `[${SshOnboardingErrorCode.caTrustedHostKey}] The SSH host ${probed.host}:${probed.port} is trusted through a @cert-authority record in ~/.ssh/known_hosts; OpenSSH strict verification must validate its certificate.`,
      });
    }
    if (probed.status !== "missing" && probed.status !== "mismatch") {
      return yield* new SshPasswordPromptError({
        message: `Could not determine the SSH host key status for ${probed.host}:${probed.port}.`,
      });
    }

    const windowOption = yield* electronWindow.main;
    if (Option.isNone(windowOption)) return false;
    const window = windowOption.value;

    const runWindowOperation = <A>(
      operation: string,
      evaluate: () => A,
    ): Effect.Effect<A, SshPasswordPromptError> =>
      Effect.try({
        try: evaluate,
        catch: (cause) =>
          new SshPasswordPromptError({
            message: `Failed to ${operation} the SSH host key prompt for ${host}.`,
            cause,
          }),
      });

    const destroyedBeforeRequest = yield* runWindowOperation("check window before presenting", () =>
      window.isDestroyed(),
    );
    if (destroyedBeforeRequest) return false;

    const requestId = yield* random.uuidV4().pipe(
      Effect.mapError(
        (cause) =>
          new SshPasswordPromptError({
            message: "Secure randomness is unavailable.",
            cause,
          }),
      ),
    );
    const now = yield* DateTime.now;
    const expiresAt = DateTime.formatIso(DateTime.add(now, { milliseconds: timeoutMs }));
    const promptRequest: DesktopSshHostKeyPromptRequest = {
      requestId,
      host: probed.host,
      port: probed.port,
      knownHostsPattern: probed.pattern,
      status: probed.status,
      existingFingerprints: probed.existingFingerprints,
      scannedFingerprints: probed.scannedFingerprints,
      expiresAt,
    };

    const deferred = yield* Deferred.make<boolean>();
    yield* Ref.update(pendingRef, (entries) =>
      new Map(entries).set(requestId, { requestId, deferred }),
    );

    const context = yield* Effect.context();
    const runFork = Effect.runForkWith(context);
    const cancelOnClose = () => {
      runFork(
        removePending(requestId).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.void,
              onSome: (entry) => Deferred.succeed(entry.deferred, false).pipe(Effect.asVoid),
            }),
          ),
          Effect.ignore,
        ),
      );
    };
    const notifySettled = runWindowOperation("notify settlement of", () => {
      if (!window.isDestroyed()) {
        window.webContents.send(SSH_HOST_KEY_PROMPT_SETTLED_CHANNEL, requestId);
      }
    }).pipe(Effect.ignore);
    const cleanup = runWindowOperation("remove the close listener of", () => {
      if (!window.isDestroyed()) {
        window.removeListener("closed", cancelOnClose);
      }
    }).pipe(
      Effect.ensuring(removePending(requestId)),
      Effect.ensuring(notifySettled),
      Effect.asVoid,
      Effect.ignore,
    );

    const accepted = yield* Effect.gen(function* () {
      const destroyedBeforePresentation = yield* runWindowOperation(
        "check window before presenting",
        () => window.isDestroyed(),
      );
      if (destroyedBeforePresentation) return false;
      yield* runWindowOperation("register the close listener of", () => {
        window.once("closed", cancelOnClose);
      });
      yield* runWindowOperation("send", () => {
        if (window.isDestroyed()) return;
        window.webContents.send(SSH_HOST_KEY_PROMPT_CHANNEL, promptRequest);
      });
      yield* Effect.yieldNow;
      const destroyedAfterSend = yield* runWindowOperation("check window after sending to", () =>
        window.isDestroyed(),
      );
      if (destroyedAfterSend) return false;
      const minimized = yield* runWindowOperation("check minimized state of", () =>
        window.isMinimized(),
      );
      if (minimized) {
        yield* runWindowOperation("restore", () => window.restore());
      }
      yield* runWindowOperation("focus", () => {
        if (!window.isDestroyed()) window.focus();
      });
      return yield* Deferred.await(deferred).pipe(
        Effect.timeoutOption(Duration.millis(timeoutMs)),
        Effect.map(Option.getOrElse(() => false)),
      );
    }).pipe(Effect.ensuring(cleanup));

    if (!accepted) {
      return false;
    }

    const scannedFingerprints = probed.scannedFingerprints.map((entry) => entry.fingerprint);
    const [firstFingerprint, ...remainingFingerprints] = scannedFingerprints;
    if (firstFingerprint === undefined) {
      return yield* new SshPasswordPromptError({
        message: `No SSH host key was scanned for ${host}.`,
      });
    }
    const expectedFingerprints: readonly [string, ...string[]] = [
      firstFingerprint,
      ...remainingFingerprints,
    ];
    const existingFingerprints = probed.existingFingerprints.map((entry) => entry.fingerprint);
    const [firstExistingFingerprint, ...remainingExistingFingerprints] = existingFingerprints;
    if (probed.status === "mismatch" && firstExistingFingerprint === undefined) {
      return yield* new SshPasswordPromptError({
        message: `No existing SSH host key fingerprints were found for ${probed.host}:${probed.port}. Re-probe and try again.`,
      });
    }
    const expectedExistingFingerprints: readonly [string, ...string[]] = [
      firstExistingFingerprint!,
      ...remainingExistingFingerprints,
    ];
    const trustInput =
      probed.status === "mismatch"
        ? {
            host: probed.host,
            port: probed.port,
            replace: true as const,
            expectedFingerprints,
            expectedExistingFingerprints,
          }
        : {
            host: probed.host,
            port: probed.port,
            replace: false as const,
            expectedFingerprints,
          };
    yield* SshOnboarding.trustSshHostKey(trustInput, onboardingOptions).pipe(
      Effect.provide(runtimeContext),
      Effect.mapError(
        (cause) =>
          new SshPasswordPromptError({
            message: cause.message,
            cause,
          }),
      ),
    );
    return true;
  });

  return DesktopSshHostKeyPrompts.of({
    confirm,
    resolve,
  });
});

export const layer = (options?: { readonly timeoutMs?: number; readonly homeDir?: string }) =>
  Layer.effect(DesktopSshHostKeyPrompts, make(options));
