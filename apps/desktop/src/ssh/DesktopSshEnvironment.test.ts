import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type {
  DesktopSshEnvironmentBootstrap,
  DesktopSshEnvironmentTarget,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as SshAuth from "@t3tools/ssh/auth";
import * as SshTunnel from "@t3tools/ssh/tunnel";
import { SshCommandError, SshPasswordPromptError } from "@t3tools/ssh/errors";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as DesktopCloudSandbox from "./DesktopCloudSandbox.ts";
import * as DesktopSshEnvironment from "./DesktopSshEnvironment.ts";
import {
  resolveSshConnectionPassword,
  sshResolvedHostnameMatches,
} from "./DesktopSshEnvironment.ts";
import * as DesktopSshPasswordPrompts from "./DesktopSshPasswordPrompts.ts";

const FIXTURE_KEY_A = "AAAAC3NzaC1lZDI1NTE5AAAAIPebKbsw5fs/bJ9tRiTo610d2tqUAlT2i9YEL8oBR0ph";

const target: DesktopSshEnvironmentTarget = {
  alias: "box",
  hostname: "192.0.2.11",
  username: "root",
  port: 22,
};

describe("DesktopSshEnvironment endpoint binding", () => {
  it("matches resolved hostnames case-insensitively and rejects drift", () => {
    assert.isTrue(sshResolvedHostnameMatches("192.0.2.11", "192.0.2.11"));
    assert.isTrue(sshResolvedHostnameMatches("Example.COM", "example.com"));
    assert.isTrue(sshResolvedHostnameMatches(undefined, "192.0.2.11"));
    assert.isFalse(sshResolvedHostnameMatches("192.0.2.11", "192.0.2.12"));
    assert.isFalse(sshResolvedHostnameMatches("192.0.2.11", "box"));
  });

  it.effect("refuses manual and sandbox passwords when the callback host drifts", () =>
    Effect.gen(function* () {
      const sandboxCalls: DesktopSshEnvironmentTarget[] = [];
      const manualFailure = yield* resolveSshConnectionPassword({
        target,
        expectedHostname: "192.0.2.11",
        password: Redacted.make("manual-secret"),
        resolved: { ...target, hostname: "192.0.2.99" },
        sandboxPasswordFor: (resolved) =>
          Effect.sync(() => {
            sandboxCalls.push(resolved);
            return Redacted.make("sandbox-secret");
          }),
      }).pipe(Effect.flip);
      assert.equal(manualFailure._tag, "SshPasswordPromptError");
      assert.include(manualFailure.message, "Refusing to send");
      const sandboxFailure = yield* resolveSshConnectionPassword({
        target,
        expectedHostname: "192.0.2.11",
        resolved: { ...target, hostname: "192.0.2.99" },
        sandboxPasswordFor: (resolved) =>
          Effect.sync(() => {
            sandboxCalls.push(resolved);
            return Redacted.make("sandbox-secret");
          }),
      }).pipe(Effect.flip);
      assert.equal(sandboxFailure._tag, "SshPasswordPromptError");
      assert.lengthOf(sandboxCalls, 0);
    }),
  );

  it.effect("skips stored Cloud Sandbox passwords when disabled", () =>
    Effect.gen(function* () {
      let sandboxCalls = 0;
      const password = yield* resolveSshConnectionPassword({
        target,
        expectedHostname: "192.0.2.11",
        disableCloudSandboxPassword: true,
        resolved: target,
        sandboxPasswordFor: () =>
          Effect.sync(() => {
            sandboxCalls += 1;
            return Redacted.make("sandbox-secret");
          }),
      });
      assert.isUndefined(password);
      assert.equal(sandboxCalls, 0);
    }),
  );

  it.effect("uses manual or Cloud Sandbox passwords only for the verified host", () =>
    Effect.gen(function* () {
      const sandboxCalls: DesktopSshEnvironmentTarget[] = [];
      const manual = yield* resolveSshConnectionPassword({
        target,
        expectedHostname: "192.0.2.11",
        password: Redacted.make("manual-secret"),
        resolved: target,
        sandboxPasswordFor: () => Effect.die("unexpected sandbox read"),
      });
      assert.equal(manual?.source, "manual");
      assert.equal(Redacted.value(manual!.value), "manual-secret");

      const sandbox = yield* resolveSshConnectionPassword({
        target,
        expectedHostname: "192.0.2.11",
        resolved: target,
        sandboxPasswordFor: (resolved) =>
          Effect.sync(() => {
            sandboxCalls.push(resolved);
            return Redacted.make("sandbox-secret");
          }),
      });
      assert.equal(sandbox?.source, "cloud-sandbox");
      assert.equal(Redacted.value(sandbox!.value), "sandbox-secret");
      assert.lengthOf(sandboxCalls, 1);
    }),
  );
});

function readPathEnv(): string | undefined {
  return process.env.PATH;
}

function writePathEnv(value: string | undefined): void {
  if (value === undefined) delete process.env.PATH;
  else process.env.PATH = value;
}

const testHttpClient = HttpClient.make(() => Effect.never);

const makeSuccessfulProcess = (stdout: string) => {
  const stream = Stream.make(new TextEncoder().encode(stdout));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: stream,
    stderr: Stream.empty,
    all: stream,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

const makeFailedProcess = (stderr: string) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: Stream.empty,
    stderr: Stream.make(new TextEncoder().encode(stderr)),
    all: Stream.empty,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(255) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });

const commandArgs = (command: ChildProcess.Command): ReadonlyArray<string> =>
  command._tag === "StandardCommand" ? command.args.map(String) : [];
const testNetService = NetService.NetService.of({
  canListenOnHost: () => Effect.succeed(true),
  probeListenOnHost: () => Effect.succeed(true),
  isPortAvailableOnLoopback: () => Effect.succeed(true),
  hasListenerOnHost: () => Effect.succeed(true),
  reserveLoopbackPort: () => Effect.succeed(41_773),
  findAvailablePort: (preferred) => Effect.succeed(preferred),
});

const bootstrapFor = (target: DesktopSshEnvironmentTarget): DesktopSshEnvironmentBootstrap => ({
  target,
  httpBaseUrl: "http://127.0.0.1:41773/",
  wsBaseUrl: "ws://127.0.0.1:41773/",
  pairingToken: null,
});

const managerShape = (
  ensureEnvironment: SshTunnel.SshEnvironmentManagerShape["ensureEnvironment"],
): SshTunnel.SshEnvironmentManagerShape => ({
  ensureEnvironment,
  finishTunnelClaim: () => Effect.void,
  disconnectEnvironment: () => Effect.void,
  closeTunnel: () => Effect.void,
  closeAllTunnels: Effect.void,
  markTunnelsUnverified: Effect.void,
});

const promptsService = (input?: {
  readonly onRequest?: (request: SshAuth.SshPasswordRequest) => void;
  readonly resolution?:
    | DesktopSshPasswordPrompts.DesktopSshPasswordPromptResolution
    | ((
        request: SshAuth.SshPasswordRequest,
      ) => DesktopSshPasswordPrompts.DesktopSshPasswordPromptResolution);
}): DesktopSshPasswordPrompts.DesktopSshPasswordPrompts["Service"] => {
  const requestWithOptions = (request: SshAuth.SshPasswordRequest) =>
    Effect.sync(() => {
      input?.onRequest?.(request);
      return typeof input?.resolution === "function"
        ? input.resolution(request)
        : (input?.resolution ?? {
            password: "secret",
            installPublicKey: false,
            hostname: request.hostname ?? request.destination,
            port: request.port ?? null,
            username: request.username,
          });
    });
  return DesktopSshPasswordPrompts.DesktopSshPasswordPrompts.of({
    request: (request) =>
      requestWithOptions(request).pipe(Effect.map((resolution) => resolution.password)),
    requestWithOptions,
    resolve: () => Effect.void,
  });
};

const sandboxService = (password: string | undefined) => {
  let clearCalls = 0;
  const service = DesktopCloudSandbox.DesktopCloudSandbox.of({
    get: Effect.succeed([]),
    save: () => Effect.succeed([]),
    clear: () =>
      Effect.sync(() => {
        clearCalls += 1;
        return [];
      }),
    reset: Effect.void,
    passwordFor: () => Effect.succeed(password === undefined ? undefined : Redacted.make(password)),
  });
  return { service, clearCalls: () => clearCalls };
};

const runtimeServices = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  Layer.succeed(HttpClient.HttpClient, testHttpClient),
  Layer.succeed(NetService.NetService, testNetService),
  // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- power monitor events are unused by these ensure/promote flows.
  Layer.mock(ElectronPowerMonitor.ElectronPowerMonitor)({ onSimpleEvent: () => Effect.void }),
);

const makeEnvironment = (input: {
  readonly homeDir: string;
  readonly manager: SshTunnel.SshEnvironmentManagerShape;
  readonly prompts: DesktopSshPasswordPrompts.DesktopSshPasswordPrompts["Service"];
  readonly sandbox: DesktopCloudSandbox.DesktopCloudSandbox["Service"];
}) =>
  DesktopSshEnvironment.make.pipe(
    Effect.provideService(
      SshTunnel.SshEnvironmentManager,
      SshTunnel.SshEnvironmentManager.of(input.manager),
    ),
    Effect.provideService(DesktopSshPasswordPrompts.DesktopSshPasswordPrompts, input.prompts),
    Effect.provideService(DesktopCloudSandbox.DesktopCloudSandbox, input.sandbox),
    Effect.provideService(HostProcess.HomeDirectory, input.homeDir),
    Effect.provideService(HostProcess.Username, "alice"),
    Effect.provide(runtimeServices),
  );

const installIdentityFixture = Effect.fn("test.installIdentityFixture")(function* (
  homeDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sshDir = path.join(homeDir, ".ssh");
  yield* fs.makeDirectory(sshDir, { recursive: true });
  yield* fs.writeFileString(path.join(sshDir, "id_ed25519"), "placeholder");
  yield* fs.writeFileString(
    path.join(sshDir, "id_ed25519.pub"),
    `ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test\n`,
  );
  return sshDir;
});

const writeFakeSsh = Effect.fn("test.writeFakeSsh")(function* (
  homeDir: string,
  scriptBody: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const binDir = path.join(homeDir, "bin");
  yield* fs.makeDirectory(binDir, { recursive: true });
  const fakeSsh = path.join(binDir, "ssh");
  yield* fs.writeFileString(fakeSsh, `#!/bin/sh\n${scriptBody}\n`);
  yield* fs.chmod(fakeSsh, 0o755);
  return binDir;
});

describe("DesktopSshEnvironment ensure and promote flows", () => {
  it.effect("refuses a password when the second resolution drifts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const binDir = yield* writeFakeSsh(
        homeDir,
        `case "$*" in *-G*) printf 'hostname 192.0.2.10\\nport 22\\nuser root\\nproxyjump none\\nproxycommand none\\n';; *) exit 1;; esac`,
      );
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        let sandboxReads = 0;
        const sandbox = DesktopCloudSandbox.DesktopCloudSandbox.of({
          get: Effect.succeed([]),
          save: () => Effect.succeed([]),
          clear: () => Effect.succeed([]),
          reset: Effect.void,
          passwordFor: () =>
            Effect.sync(() => {
              sandboxReads += 1;
              return Redacted.make("sandbox-secret");
            }),
        });
        const env = yield* makeEnvironment({
          homeDir,
          prompts: promptsService(),
          sandbox,
          manager: managerShape((target, options) =>
            Effect.gen(function* () {
              const drifted = { ...target, hostname: "192.0.2.99" };
              yield* options?.passwordForTarget?.(drifted) ?? Effect.void;
              return bootstrapFor(drifted);
            }),
          ),
        });
        const failure = yield* env
          .ensureEnvironment(
            { alias: "box", hostname: "box", username: "root", port: 22 },
            { expectedHostname: "192.0.2.10" },
          )
          .pipe(Effect.flip);
        assert.equal(failure._tag, "SshPasswordPromptError");
        assert.include(failure.message, "t3_ssh_error:target_hostname_drift");
        assert.equal(sandboxReads, 0);
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("passes prompt options through IPC and installs the key with the original alias", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      yield* installIdentityFixture(homeDir);
      const sshLog = path.join(homeDir, "ssh.log");
      const binDir = yield* writeFakeSsh(
        homeDir,
        `printf '%s\\n' "$*" >> '${sshLog}'\ncase "$*" in *" true"*) exit 0;; *-G*) printf 'hostname 192.0.2.10\\nport 8089\\nuser root\\nproxyjump none\\nproxycommand none\\n';; *) printf 'T3_KEY_ADDED:fake-host\\n'; exit 0;; esac`,
      );
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const requests: Array<SshAuth.SshPasswordRequest> = [];
        const env = yield* makeEnvironment({
          homeDir,
          prompts: promptsService({
            onRequest: (request) => requests.push(request),
            resolution: {
              password: "secret",
              installPublicKey: true,
              hostname: "192.0.2.10",
              port: 8089,
              username: "root",
            },
          }),
          sandbox: sandboxService(undefined).service,
          manager: managerShape((target) =>
            Effect.gen(function* () {
              const prompt = yield* SshAuth.SshPasswordPrompt;
              yield* prompt.request({
                attempt: 1,
                destination: target.alias,
                hostname: "192.0.2.10",
                username: "root",
                port: 8089,
                canInstallPublicKey: true,
                prompt: "Enter the SSH password.",
              });
              return bootstrapFor({
                alias: "my-alias",
                hostname: "192.0.2.10",
                username: "root",
                port: 8089,
              });
            }),
          ),
        });
        const bootstrap = yield* env.ensureEnvironment(
          { alias: "my-alias", hostname: "my-alias", username: "root", port: 8089 },
          { expectedHostname: "192.0.2.10" },
        );
        assert.equal(bootstrap.target.alias, "my-alias");
        assert.lengthOf(requests, 1);
        assert.equal(requests[0]?.hostname, "192.0.2.10");
        assert.equal(requests[0]?.port, 8089);
        assert.equal(requests[0]?.username, "root");
        assert.isTrue(requests[0]?.canInstallPublicKey);
        const log = yield* fs.readFileString(sshLog);
        assert.include(log, "root@my-alias");
        assert.include(log, "authorized_keys");
        assert.include(log, "8089");
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("skips post-login key install when the connection alias uses a proxy", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      yield* installIdentityFixture(homeDir);
      const sshLog = path.join(homeDir, "ssh.log");
      const binDir = yield* writeFakeSsh(
        homeDir,
        `printf '%s\\n' "$*" >> '${sshLog}'\ncase "$*" in *" true"*) exit 0;; *-G*) case "$*" in *proxy-alias*) PJJ=bastion;; *) PJJ=none;; esac; printf 'hostname 192.0.2.10\\nport 8089\\nuser root\\nproxyjump %s\\nproxycommand none\\n' "$PJJ";; *) printf 'T3_KEY_ADDED:fake-host\\n'; exit 0;; esac`,
      );
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const env = yield* makeEnvironment({
          homeDir,
          prompts: promptsService({
            resolution: {
              password: "secret",
              installPublicKey: true,
              hostname: "192.0.2.10",
              port: 8089,
              username: "root",
            },
          }),
          sandbox: sandboxService(undefined).service,
          manager: managerShape((target) =>
            Effect.gen(function* () {
              const prompt = yield* SshAuth.SshPasswordPrompt;
              yield* prompt.request({
                attempt: 1,
                destination: target.alias,
                hostname: "192.0.2.10",
                username: "root",
                port: 8089,
                canInstallPublicKey: true,
                prompt: "Enter the SSH password.",
              });
              return bootstrapFor({
                alias: "proxy-alias",
                hostname: "192.0.2.10",
                username: "root",
                port: 8089,
              });
            }),
          ),
        });
        yield* env.ensureEnvironment(
          { alias: "proxy-alias", hostname: "proxy-alias", username: "root", port: 8089 },
          { expectedHostname: "192.0.2.10" },
        );
        const log = yield* fs.readFileString(sshLog);
        assert.notInclude(log, "authorized_keys");
        const lines = log
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
        assert.isAbove(lines.length, 0);
        assert.isTrue(
          lines.every((line) => line.includes("-G")),
          "only ssh -G inspections may run for proxy aliases",
        );
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("keeps the stored Cloud Sandbox password when promotion reports a config warning", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      yield* installIdentityFixture(homeDir);
      const binDir = yield* writeFakeSsh(
        homeDir,
        `case "$*" in *" true"*) exit 0;; *-G*) printf 'hostname 192.0.2.99\\nport 22\\nuser override\\nproxyjump none\\nproxycommand none\\n';; *) printf 'T3_KEY_ADDED:fake-host\\n'; exit 0;; esac`,
      );
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const sandbox = sandboxService("sandbox-secret");
        const env = yield* makeEnvironment({
          homeDir,
          prompts: promptsService(),
          sandbox: sandbox.service,
          manager: managerShape(() => Effect.die("unexpected ensureEnvironment")),
        });
        const installed = yield* env.promoteCloudSandboxHost({
          target: { hostname: "192.0.2.11", port: 8089, alias: "promoted" },
          writeSshConfig: true,
          removeStoredPassword: true,
        });
        assert.equal(installed.configWarningCode, "config-shadowed");
        assert.isTrue(installed.verifiedBatchMode);
        assert.equal(sandbox.clearCalls(), 0);
        const configPath = path.join(homeDir, ".ssh", "config");
        const config = yield* fs.readFileString(configPath);
        assert.include(config, "Host promoted");
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("enforces password drift and disabled sandbox passwords with the real manager", () =>
    Effect.gen(function* () {
      const homeDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      let mode: "drift" | "disabled" = "drift";
      let gCount = 0;
      const nonGAttempts: Array<{
        readonly args: ReadonlyArray<string>;
        readonly env: Record<string, string | undefined>;
      }> = [];
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          const args = commandArgs(command);
          if (args.includes("-G")) {
            gCount += 1;
            const hostname = mode === "drift" && gCount >= 2 ? "192.0.2.99" : "192.0.2.10";
            return makeSuccessfulProcess(
              `hostname ${hostname}\nport 22\nuser root\nproxyjump none\nproxycommand none\n`,
            );
          }
          const env =
            command._tag === "StandardCommand"
              ? ((command.options.env ?? {}) as Record<string, string | undefined>)
              : {};
          nonGAttempts.push({ args, env });
          return makeFailedProcess("ssh: connect to host 192.0.2.10 port 22: Connection refused\n");
        }),
      );
      const promptsRequests: SshAuth.SshPasswordRequest[] = [];
      let sandboxReads = 0;
      const sandbox = DesktopCloudSandbox.DesktopCloudSandbox.of({
        get: Effect.succeed([]),
        save: () => Effect.succeed([]),
        clear: () => Effect.succeed([]),
        reset: Effect.void,
        passwordFor: () =>
          Effect.sync(() => {
            sandboxReads += 1;
            return Redacted.make("sandbox-secret");
          }),
      });
      const testLayer = Layer.mergeAll(
        runtimeServices,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        SshTunnel.SshEnvironmentManager.layer({
          resolveCliRunner: Effect.succeed({ archiveVersion: "1.2.3-preview.1" }),
          resolveLauncherId: Effect.succeed(null),
        }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const makeRealEnvironment = () =>
          DesktopSshEnvironment.make.pipe(
            Effect.provideService(SshTunnel.SshEnvironmentManager, manager),
            Effect.provideService(
              DesktopSshPasswordPrompts.DesktopSshPasswordPrompts,
              promptsService({
                onRequest: (request) => promptsRequests.push(request),
              }),
            ),
            Effect.provideService(DesktopCloudSandbox.DesktopCloudSandbox, sandbox),
          );

        const driftEnv = yield* makeRealEnvironment();
        const driftFailure = yield* driftEnv
          .ensureEnvironment(
            { alias: "box", hostname: "box", username: "root", port: 22 },
            { expectedHostname: "192.0.2.10" },
          )
          .pipe(Effect.flip);
        assert.instanceOf(driftFailure, SshPasswordPromptError);
        assert.include(driftFailure.message, "t3_ssh_error:target_hostname_drift");
        assert.equal(sandboxReads, 0);
        assert.lengthOf(nonGAttempts, 0);

        mode = "disabled";
        gCount = 0;
        nonGAttempts.length = 0;
        const disabledEnv = yield* makeRealEnvironment();
        const disabledFailure = yield* disabledEnv
          .ensureEnvironment(
            { alias: "box", hostname: "box", username: "root", port: 22 },
            { expectedHostname: "192.0.2.10", disableCloudSandboxPassword: true },
          )
          .pipe(Effect.flip);
        assert.instanceOf(disabledFailure, SshCommandError);
        assert.include(disabledFailure.message, "Connection refused");
        assert.equal(sandboxReads, 0);
        assert.lengthOf(promptsRequests, 0);
        assert.lengthOf(nonGAttempts, 1);
        assert.isUndefined(nonGAttempts[0]!.env.T3_SSH_AUTH_SECRET);
        assert.include(nonGAttempts[0]!.args, "BatchMode=yes");
        assert.notInclude(nonGAttempts[0]!.args, "PreferredAuthentications=password");
      }).pipe(
        Effect.provide(testLayer),
        Effect.provideService(HostProcess.HomeDirectory, homeDir),
        Effect.provideService(HostProcess.Username, "alice"),
        Effect.scoped,
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
