import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import type { DesktopSshEnvironmentBootstrap } from "@t3tools/contracts";
import { CLI_RELEASE_BASE_URL_ENV } from "@t3tools/shared/cliRelease";
import * as NetService from "@t3tools/shared/Net";
import * as SshTunnel from "@t3tools/ssh/tunnel";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { HttpClient } from "effect/http";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopCloudSandbox from "./DesktopCloudSandbox.ts";
import * as DesktopSshPasswordPrompts from "./DesktopSshPasswordPrompts.ts";
import { make, resolveDesktopSshCliRunner } from "./DesktopSshEnvironment.ts";

const packagedEnvironment = DesktopEnvironment.DesktopEnvironment.pipe(
  Effect.provide(
    DesktopEnvironment.layer({
      dirname: "/Applications/T3 Code.app/Contents/Resources/app.asar/dist-electron",
      homeDirectory: "/Users/alice",
      platform: "darwin",
      processArch: "arm64",
      appVersion: "0.0.22",
      appPath: "/Applications/T3 Code.app/Contents/Resources/app.asar",
      isPackaged: true,
      resourcesPath: "/Applications/T3 Code.app/Contents/Resources",
      runningUnderArm64Translation: false,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest({})),
      ),
    ),
  ),
);

const target = { alias: "box", hostname: "box", username: null, port: null } as const;

const bootstrap: DesktopSshEnvironmentBootstrap = {
  target,
  httpBaseUrl: "http://127.0.0.1:41773/",
  wsBaseUrl: "ws://127.0.0.1:41773/",
  pairingToken: null,
};

const net = NetService.NetService.of({
  canListenOnHost: () => Effect.succeed(true),
  probeListenOnHost: () => Effect.succeed(true),
  isPortAvailableOnLoopback: () => Effect.succeed(true),
  hasListenerOnHost: () => Effect.succeed(true),
  reserveLoopbackPort: () => Effect.succeed(41_773),
  findAvailablePort: (preferred) => Effect.succeed(preferred),
});

function makeTestEnvironment(sandboxReads: { count: number }) {
  const captured: Array<SshTunnel.EnsureSshEnvironmentOptions | undefined> = [];
  const manager: SshTunnel.SshEnvironmentManagerShape = {
    ensureEnvironment: (_target, options) =>
      Effect.sync(() => {
        captured.push(options);
        return bootstrap;
      }),
    finishTunnelClaim: () => Effect.void,
    disconnectEnvironment: () => Effect.void,
    closeAllTunnels: Effect.void,
  };
  const layer = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    Layer.succeed(NetService.NetService, net),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("unexpected HTTP request")),
    ),
    Layer.succeed(SshTunnel.SshEnvironmentManager, manager),
    Layer.mock(DesktopCloudSandbox.DesktopCloudSandbox, {
      passwordFor: () =>
        Effect.sync(() => {
          sandboxReads.count += 1;
          return Redacted.make("stored-password");
        }),
    }),
    Layer.mock(DesktopSshPasswordPrompts.DesktopSshPasswordPrompts, {}),
  );
  return {
    captured,
    environment: make.pipe(Effect.provide(layer)),
  };
}

describe("ensureEnvironment unreachable backoff", () => {
  it.effect("resolves the sandbox password without bypassing the breaker", () =>
    Effect.gen(function* () {
      const sandboxReads = { count: 0 };
      const { captured, environment } = makeTestEnvironment(sandboxReads);
      const service = yield* environment;

      yield* service.ensureEnvironment(target);

      const options = captured[0];
      assert.isDefined(options?.passwordForTarget);
      assert.isUndefined(options?.bypassUnreachableBackoff);
      const password = yield* options!.passwordForTarget!(target);
      assert.equal(password?.source, "cloud-sandbox");
      assert.equal(Redacted.value(password!.value), "stored-password");
      assert.equal(sandboxReads.count, 1);
    }),
  );

  it.effect("bypasses the breaker for a typed password without reading the sandbox", () =>
    Effect.gen(function* () {
      const sandboxReads = { count: 0 };
      const { captured, environment } = makeTestEnvironment(sandboxReads);
      const service = yield* environment;

      yield* service.ensureEnvironment(target, { password: Redacted.make("typed-password") });

      const options = captured[0];
      assert.strictEqual(options?.bypassUnreachableBackoff, true);
      const password = yield* options!.passwordForTarget!(target);
      assert.equal(password?.source, "manual");
      assert.equal(Redacted.value(password!.value), "typed-password");
      assert.equal(sandboxReads.count, 0);
    }),
  );
});

describe("resolveDesktopSshCliRunner", () => {
  it.effect("downloads the remote runner from the release mirror", () =>
    Effect.gen(function* () {
      const environment = yield* packagedEnvironment;

      const runner = resolveDesktopSshCliRunner(environment, {
        [CLI_RELEASE_BASE_URL_ENV]: "https://mirror.example.com/t3code",
      });

      assert.deepStrictEqual(runner, {
        archiveVersion: "0.0.22",
        relayCacheDirectory: environment.path.join(environment.stateDir, "ssh-downloads"),
        releaseBaseUrl: "https://mirror.example.com/t3code",
      });
    }),
  );
});
