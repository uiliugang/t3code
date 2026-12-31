// oxlint-disable effecttsgo/node-builtin-import -- spawns a real live process and opens raw file descriptors for the cases
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, expect, it, vi } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  DesktopBackendBootstrap,
  type DesktopBackendBootstrap as DesktopBackendBootstrapValue,
} from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import packageJson from "../../package.json" with { type: "json" };
import { ServiceLauncherHostProcess } from "../cloud/serviceLauncherClient.ts";
import {
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
} from "../cloud/serviceProtocol.ts";
import { deriveServerPaths } from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { acquireServerOwnership } from "../serverOwnership.ts";
import { resolveLocalOrigin } from "../startupAccess.ts";
import * as CliError from "effect/cli/CliError";
import {
  resolveServerConfig,
  resolveTracePathsEffect,
  tracePathCollisionError,
  tracePathsCollide,
} from "./config.ts";

const deriveExplicitServerPaths = (baseDir: string, devUrl: URL | undefined) =>
  deriveServerPaths(baseDir, devUrl, { baseDirIsExplicit: true });

const encodeDesktopBootstrap = Schema.encodeEffect(Schema.fromJsonString(DesktopBackendBootstrap));
const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const makeDesktopBootstrap = (
  overrides: Partial<DesktopBackendBootstrapValue> = {},
): DesktopBackendBootstrapValue => ({
  mode: "desktop",
  noBrowser: true,
  port: 4888,
  t3Home: "/tmp/t3-bootstrap-home",
  host: "127.0.0.1",
  desktopBootstrapToken: "desktop-bootstrap-token",
  tailscaleServeEnabled: false,
  tailscaleServePort: 443,
  ...overrides,
});

const liveProcess = Effect.acquireRelease(
  Effect.promise(async () => {
    const child = NodeChildProcess.spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    await NodeEvents.EventEmitter.once(child, "spawn");
    return child;
  }),
  (child) =>
    Effect.promise(async () => {
      const exited = NodeEvents.EventEmitter.once(child, "exit");
      child.kill();
      await exited;
    }),
);

it.layer(NodeServices.layer)("cli config resolution", (it) => {
  const defaultObservabilityConfig = {
    traceMinLevel: "Info",
    traceTimingEnabled: true,
    traceBatchWindowMs: 1_000,
    traceMaxBytes: 10 * 1024 * 1024,
    traceMaxFiles: 10,
    otlpTracesUrl: undefined,
    otlpMetricsUrl: undefined,
    otlpLogsUrl: undefined,
    otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
    otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
    otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
    otelEnvironment: OtelEnvironment.none,
    devAllowedOrigins: [],
  } as const;

  const openBootstrapFd = Effect.fn(function* (payload: DesktopBackendBootstrapValue) {
    const fs = yield* FileSystem.FileSystem;
    const filePath = yield* fs.makeTempFileScoped({ prefix: "t3-bootstrap-", suffix: ".ndjson" });
    const encoded = yield* encodeDesktopBootstrap(payload);
    yield* fs.writeFileString(filePath, `${encoded}\n`);
    return yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.openSync(filePath, "r")),
      // Windows cannot reopen the fd through /proc or /dev/fd, so the reader closes it.
      (fd) =>
        Effect.sync(() => {
          try {
            NodeFS.closeSync(fd);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EBADF") throw error;
          }
        }),
    );
  });

  it.effect("keeps stale records and supervised startup out of the manual launch preflight", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-preflight-" });
      const child = yield* liveProcess;
      assert(child.pid !== undefined);
      for (const [name, pid, mode, rejectRunningServer] of [
        ["stale", 2_147_483_647, "web", true],
        ["own-pid", process.pid, "web", true],
        ["desktop", child.pid, "desktop", true],
        ["serve", child.pid, "web", false],
      ] as const) {
        const baseDir = path.join(root, name);
        const stateDir = path.join(baseDir, "userdata");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(stateDir, "server-runtime.json"),
          yield* encodeUnknownJson({
            version: 1,
            pid,
            port: 3773,
            origin: "http://127.0.0.1:3773",
            startedAt: "2026-10-01T00:00:00.000Z",
          }),
        );
        const cwd = path.join(root, `${name}-project`);
        const configResult = yield* resolveServerConfig(
          {
            ...minimalWebFlags(baseDir),
            mode: Option.some(mode),
            port: Option.some(8788),
            cwd: Option.some(cwd),
          },
          Option.none(),
          { rejectRunningServer },
        ).pipe(
          Effect.provide(
            Layer.merge(
              NetService.layer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            ),
          ),
          Effect.result,
        );
        assert(Result.isSuccess(configResult));
        expect(configResult.success.cwd).toBe(cwd);
        expect(yield* fs.exists(cwd)).toBe(true);
      }
    }),
  );

  const acquireOwnership = (baseDir: string) =>
    acquireServerOwnership(NodePath.join(baseDir, "userdata", "server-runtime.json")).pipe(
      Effect.provide(Layer.merge(ProcessRunner.layer, NodeCrypto.layer)),
      Effect.provideService(HostProcess.HomeDirectory, baseDir),
      Effect.provideService(HostProcess.Environment, {}),
    );

  const resolveManualWebLaunch = (baseDir: string, cwd: string) =>
    resolveServerConfig({ ...minimalWebFlags(baseDir), cwd: Option.some(cwd) }, Option.none(), {
      rejectRunningServer: true,
    }).pipe(
      Effect.provide(
        Layer.merge(NetService.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
      ),
      Effect.mapError(String),
      Effect.result,
    );

  it.effect("refuses a manual web launch while a lock-aware server owns the T3 home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-preflight-live-" });
      const child = yield* liveProcess;
      assert(child.pid !== undefined);
      const owner = yield* acquireOwnership(baseDir);
      yield* owner.publish({
        version: 1,
        pid: child.pid,
        port: 3773,
        origin: "http://127.0.0.1:3773",
        startedAt: "2026-10-01T00:00:00.000Z",
      });
      const cwd = path.join(baseDir, "project");
      const result = yield* resolveManualWebLaunch(baseDir, cwd);
      assert(Result.isFailure(result));
      expect(result.failure).toContain("A T3 Code server is already running");
      expect(result.failure).toContain(`pid ${child.pid}`);
      expect(yield* fs.exists(cwd)).toBe(false);
    }),
  );

  it.effect(
    "allows a manual web launch when a lock-aware record's PID was reused by an unrelated process",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-preflight-reused-" });
        const child = yield* liveProcess;
        assert(child.pid !== undefined);
        // The killed server's lock file stays behind, released.
        yield* Effect.scoped(acquireOwnership(baseDir));
        yield* fs.writeFileString(
          path.join(baseDir, "userdata", "server-runtime.json"),
          yield* encodeUnknownJson({
            version: 1,
            pid: child.pid,
            ownerId: "4ec9f94a-0000-4000-8000-000000000000",
            port: 3773,
            origin: "http://127.0.0.1:3773",
            startedAt: "2026-10-01T00:00:00.000Z",
          }),
        );
        const cwd = path.join(baseDir, "project");
        const result = yield* resolveManualWebLaunch(baseDir, cwd);
        expect(result).toEqual(Result.succeed(expect.objectContaining({ cwd })));
      }),
  );

  it.effect("does not expose an invalid reusable auth token", () =>
    Effect.gen(function* () {
      const secret = "short-secret";
      const baseDir = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "t3-cli-dev-auth-invalid-" })),
      );
      const flags = {
        mode: Option.some("web" as const),
        port: Option.some(8788),
        host: Option.none<string>(),
        baseDir: Option.some(baseDir),
        cwd: Option.none<string>(),
        devUrl: Option.some(new URL("http://127.0.0.1:5173")),
        noBrowser: Option.none<boolean>(),
        bootstrapFd: Option.none<number>(),
        autoBootstrapProjectFromCwd: Option.none<boolean>(),
        logWebSocketEvents: Option.none<boolean>(),
        tailscaleServeEnabled: Option.none<boolean>(),
        tailscaleServePort: Option.none<number>(),
        lan: Option.none<boolean>(),
      };
      const layerConfig = ConfigProvider.layer(
        ConfigProvider.fromEnv({ env: { T3CODE_DEV_AUTH_TOKEN: secret } }),
      );
      const error = yield* resolveServerConfig(flags, Option.none()).pipe(
        Effect.provide(Layer.mergeAll(layerConfig, NetService.layer)),
        Effect.flip,
      );
      const desktop = yield* resolveServerConfig(
        { ...flags, mode: Option.some("desktop" as const) },
        Option.none(),
      ).pipe(Effect.provide(Layer.mergeAll(layerConfig, NetService.layer)));
      const staticWeb = yield* resolveServerConfig(
        { ...flags, devUrl: Option.none() },
        Option.none(),
      ).pipe(Effect.provide(Layer.mergeAll(layerConfig, NetService.layer)));

      expect(String(error)).not.toContain(secret);
      const serialized = yield* encodeUnknownJson(error);
      expect(serialized).not.toContain(secret);
      expect(desktop.devAuthToken).toBeUndefined();
      expect(staticWeb.devAuthToken).toBeUndefined();
    }),
  );

  it.effect("applies flag then env precedence over bootstrap envelope values", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = join(NodeOS.tmpdir(), "t3-cli-config-env-wins");
      const fd = yield* openBootstrapFd(
        makeDesktopBootstrap({
          port: 4888,
          host: "127.0.0.2",
          t3Home: "/tmp/t3-bootstrap-home",
          noBrowser: false,
          desktopBootstrapToken: "desktop-token",
          tailscaleServeEnabled: false,
          tailscaleServePort: 443,
        }),
      );
      const derivedPaths = yield* deriveExplicitServerPaths(
        baseDir,
        new URL("http://127.0.0.1:4173"),
      );

      const resolved = yield* resolveServerConfig(
        {
          mode: Option.none(),
          port: Option.some(8788),
          host: Option.some("127.0.0.1"),
          baseDir: Option.none(),
          cwd: Option.none(),
          devUrl: Option.some(new URL("http://127.0.0.1:4173")),
          noBrowser: Option.none(),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.none(),
          logWebSocketEvents: Option.none(),
          tailscaleServeEnabled: Option.none(),
          tailscaleServePort: Option.none(),
          lan: Option.none(),
        },
        Option.some("Debug"),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  T3CODE_MODE: "web",
                  T3CODE_BOOTSTRAP_FD: String(fd),
                  T3CODE_HOME: baseDir,
                  T3CODE_NO_BROWSER: "true",
                  T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "true",
                  T3CODE_LOG_WS_EVENTS: "true",
                },
              }),
            ),
            NetService.layer,
          ),
        ),
      );

      expect(resolved).toEqual({
        logLevel: "Debug",
        ...defaultObservabilityConfig,
        mode: "web",
        port: 8788,
        cwd: process.cwd(),
        baseDir,
        ...derivedPaths,
        host: "127.0.0.1",
        staticDir: undefined,
        devUrl: new URL("http://127.0.0.1:4173"),
        noBrowser: true,
        startupPresentation: "browser",
        desktopBootstrapToken: "desktop-token",
        autoBootstrapProjectFromCwd: true,
        logWebSocketEvents: true,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      });
    }),
  );

  it.effect("keeps trailing whitespace in the startup directory", () =>
    Effect.gen(function* () {
      const startupDir = NodePath.join(NodeOS.tmpdir(), "t3-cli-config-trailing-space ");
      const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(startupDir);
      yield* Effect.addFinalizer(() => Effect.sync(() => cwdSpy.mockRestore()));

      const resolved = yield* resolveServerConfig(
        {
          mode: Option.some("web"),
          port: Option.some(3773),
          host: Option.none(),
          baseDir: Option.some(NodePath.join(NodeOS.tmpdir(), "t3-cli-config-trailing-base")),
          cwd: Option.none(),
          devUrl: Option.none(),
          noBrowser: Option.some(true),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.none(),
          logWebSocketEvents: Option.none(),
          tailscaleServeEnabled: Option.none(),
          tailscaleServePort: Option.none(),
          lan: Option.none(),
        },
        Option.none(),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            NetService.layer,
          ),
        ),
      );

      expect(resolved.cwd).toBe(startupDir);
    }).pipe(Effect.scoped),
  );

  it.effect("forces noBrowser and disables auto-bootstrap for headless startup presentation", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = join(NodeOS.tmpdir(), "t3-cli-config-headless-base");
      const derivedPaths = yield* deriveExplicitServerPaths(baseDir, undefined);

      const resolved = yield* resolveServerConfig(
        {
          mode: Option.some("web"),
          port: Option.some(3773),
          host: Option.none(),
          baseDir: Option.some(baseDir),
          cwd: Option.none(),
          devUrl: Option.none(),
          noBrowser: Option.none(),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.none(),
          logWebSocketEvents: Option.none(),
          tailscaleServeEnabled: Option.none(),
          tailscaleServePort: Option.none(),
          lan: Option.none(),
        },
        Option.none(),
        {
          startupPresentation: "headless",
        },
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  T3CODE_NO_BROWSER: "false",
                  T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "true",
                },
              }),
            ),
            NetService.layer,
          ),
        ),
      );

      expect(resolved).toEqual({
        logLevel: "Info",
        ...defaultObservabilityConfig,
        mode: "web",
        port: 3773,
        cwd: process.cwd(),
        baseDir,
        ...derivedPaths,
        host: undefined,
        loopbackByDefault: true,
        staticDir: resolved.staticDir,
        devUrl: undefined,
        noBrowser: true,
        startupPresentation: "headless",
        desktopBootstrapToken: undefined,
        autoBootstrapProjectFromCwd: false,
        logWebSocketEvents: false,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      });
    }),
  );

  const minimalWebFlags = (baseDir: string) => ({
    mode: Option.some("web" as const),
    port: Option.some(3773),
    host: Option.none<string>(),
    baseDir: Option.some(baseDir),
    cwd: Option.none<string>(),
    devUrl: Option.none<URL>(),
    noBrowser: Option.none<boolean>(),
    bootstrapFd: Option.none<number>(),
    autoBootstrapProjectFromCwd: Option.none<boolean>(),
    logWebSocketEvents: Option.none<boolean>(),
    tailscaleServeEnabled: Option.none<boolean>(),
    tailscaleServePort: Option.none<number>(),
    lan: Option.none<boolean>(),
  });

  it.effect("binds, selects a port for and announces 127.0.0.1 when the host is localhost", () =>
    Effect.gen(function* () {
      const baseDir = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "t3-cli-localhost-host-" })),
      );
      const selected: Array<string | undefined> = [];
      const config = yield* resolveServerConfig(
        { ...minimalWebFlags(baseDir), port: Option.none(), host: Option.some("localhost") },
        Option.none(),
        {
          selectAutomaticPort: (_preferred, host) =>
            Effect.sync(() => {
              selected.push(host);
              return 50_123;
            }),
        },
      ).pipe(
        Effect.provide(
          Layer.merge(NetService.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
        ),
      );

      expect(config.host).toBe("127.0.0.1");
      expect(selected).toEqual(["127.0.0.1"]);
      expect(resolveLocalOrigin(config.host, config.port)).toBe("http://127.0.0.1:50123");
    }),
  );

  it.effect("reads env log levels in the spellings --log-level accepts", () =>
    Effect.gen(function* () {
      const baseDir = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "t3-cli-log-level-" })),
      );
      const resolveLevels = (env: Record<string, string>) =>
        resolveServerConfig(minimalWebFlags(baseDir), Option.none()).pipe(
          Effect.map((config) => [config.logLevel, config.traceMinLevel] as const),
          Effect.provide(
            Layer.merge(NetService.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
          ),
        );

      for (const [value, level] of [
        ["debug", "Debug"],
        ["Debug", "Debug"],
        ["WARN", "Warn"],
        ["warning", "Warn"],
        [" trace ", "Trace"],
      ] as const) {
        expect(
          yield* resolveLevels({ T3CODE_LOG_LEVEL: value, T3CODE_TRACE_MIN_LEVEL: value }),
        ).toEqual([level, level]);
      }

      const error = yield* resolveLevels({ T3CODE_LOG_LEVEL: "bogus" }).pipe(Effect.flip);
      expect(String(error)).toContain("Invalid log level. Use one of:");
    }),
  );

  it.effect("uses the automatic port selector only when no port is configured", () =>
    Effect.gen(function* () {
      const baseDir = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "t3-cli-auto-port-" })),
      );
      const selected: Array<readonly [number, string | undefined]> = [];
      const selectAutomaticPort = (preferred: number, host: string | undefined) =>
        Effect.sync(() => {
          selected.push([preferred, host]);
          return 50_123;
        });
      const resolvePort = (flags: {
        readonly mode?: Option.Option<"web" | "desktop">;
        readonly port: Option.Option<number>;
        readonly host?: Option.Option<string>;
      }) =>
        resolveServerConfig({ ...minimalWebFlags(baseDir), ...flags }, Option.none(), {
          selectAutomaticPort,
        }).pipe(
          Effect.map((config) => config.port),
          Effect.provide(
            Layer.merge(
              NetService.layer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            ),
          ),
        );

      expect(yield* resolvePort({ port: Option.none() })).toBe(50_123);
      expect(yield* resolvePort({ port: Option.none(), host: Option.some("100.64.0.7") })).toBe(
        50_123,
      );
      expect(selected).toEqual([
        [3773, undefined],
        [3773, "100.64.0.7"],
      ]);
      expect(yield* resolvePort({ port: Option.some(8788) })).toBe(8788);
      expect(
        yield* resolvePort({ mode: Option.some("desktop" as const), port: Option.none() }),
      ).toBe(3773);
      expect(selected).toHaveLength(2);
    }),
  );

  it.effect(
    "resolves each signal's endpoint through T3CODE_OTLP_*_URL, an OTEL endpoint, the bootstrap envelope, and persisted Settings, in that order",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-cli-config-otel-precedence-",
        });
        const derivedPaths = yield* deriveExplicitServerPaths(baseDir, undefined);
        yield* fs.makeDirectory(path.dirname(derivedPaths.settingsPath), { recursive: true });
        yield* fs.writeFileString(
          derivedPaths.settingsPath,
          `${JSON.stringify({ observability: { otlpLogsUrl: "http://settings:4318/v1/logs" } })}\n`,
        );

        const fd = yield* openBootstrapFd(
          makeDesktopBootstrap({
            otlpMetricsUrl: "http://bootstrap:4318/v1/metrics",
            otlpLogsUrl: "",
          }),
        );

        const resolved = yield* resolveServerConfig(
          {
            ...minimalWebFlags(baseDir),
            mode: Option.some("desktop"),
            port: Option.some(4888),
            bootstrapFd: Option.some(fd),
          },
          Option.none(),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: {
                    T3CODE_OTLP_TRACES_URL: "http://t3:4318/v1/traces",
                    T3CODE_OTLP_HEADERS: "x-key=secret",
                    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://otel-traces:4318/custom",
                    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "http://otel-metrics:4318/custom",
                    OTEL_EXPORTER_OTLP_HEADERS: "x-key=otel",
                  },
                }),
              ),
              NetService.layer,
            ),
          ),
        );

        expect(resolved.otlpTracesUrl).toBe("http://t3:4318/v1/traces");
        expect(resolved.otlpTracesExport.headers).toEqual({ "x-key": "secret" });
        expect(resolved.otlpMetricsUrl).toBe("http://otel-metrics:4318/custom");
        expect(resolved.otlpMetricsExport).toEqual({
          ...DEFAULT_SIGNAL_EXPORT,
          protocol: "http/protobuf",
          headers: { "x-key": "otel" },
        });
        expect(resolved.otlpLogsUrl).toBe("http://settings:4318/v1/logs");
        expect(resolved.otlpLogsExport.headers).toBeUndefined();
        expect(resolved).toMatchObject({
          otlpTracesVariable: "T3CODE_OTLP_TRACES_URL",
          otlpMetricsVariable: "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
        });
        expect(resolved.otlpLogsVariable).toBeUndefined();
      }),
  );

  it.effect("listens on private networks per T3CODE_LAN, else under the service launcher", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = join(NodeOS.tmpdir(), "t3-cli-config-service-host");
      const resolveHost = (input: {
        readonly connected: boolean;
        readonly env?: Record<string, string>;
      }) =>
        resolveServerConfig(minimalWebFlags(baseDir), Option.none()).pipe(
          Effect.map(({ host, privateNetworkOnly, loopbackByDefault }) => ({
            host,
            privateNetworkOnly,
            loopbackByDefault,
          })),
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: input.env ?? {} })),
              NetService.layer,
            ),
          ),
          Effect.provideService(HostProcess.Environment, {
            [SERVICE_LAUNCHER_CONTEXT_ENV]: JSON.stringify({
              protocol: SERVICE_LAUNCHER_PROTOCOL,
              childVersion: packageJson.version,
            }),
          }),
          Effect.provideService(ServiceLauncherHostProcess, {
            connected: input.connected,
            send: () => false,
            on: () => undefined,
            off: () => undefined,
          }),
        );

      // A service installed before T3CODE_LAN existed.
      expect(yield* resolveHost({ connected: true })).toEqual({
        host: "0.0.0.0",
        privateNetworkOnly: true,
        loopbackByDefault: undefined,
      });
      // `service.env` reaches the server as its environment.
      expect(yield* resolveHost({ connected: true, env: { T3CODE_HOST: "127.0.0.1" } })).toEqual({
        host: "127.0.0.1",
        privateNetworkOnly: undefined,
        loopbackByDefault: undefined,
      });
      expect(yield* resolveHost({ connected: true, env: { T3CODE_LAN: "false" } })).toEqual({
        host: undefined,
        privateNetworkOnly: undefined,
        loopbackByDefault: true,
      });
      expect(yield* resolveHost({ connected: false, env: { T3CODE_LAN: "true" } })).toEqual({
        host: "0.0.0.0",
        privateNetworkOnly: true,
        loopbackByDefault: undefined,
      });
      // Without the launcher's IPC channel the context was inherited, e.g. by
      // `t3 serve` started from an agent inside the service.
      expect(yield* resolveHost({ connected: false })).toEqual({
        host: undefined,
        privateNetworkOnly: undefined,
        loopbackByDefault: true,
      });
    }),
  );
  it.effect(
    "resolves clientTracePath from T3CODE_CLIENT_TRACE_FILE, T3CODE_TRACE_FILE, or logs dir",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-client-trace-" });
        const derivedPaths = yield* deriveExplicitServerPaths(baseDir, undefined);
        const resolveWithEnv = (env: Record<string, string>) =>
          resolveServerConfig(minimalWebFlags(baseDir), Option.none()).pipe(
            Effect.provide(
              Layer.merge(NetService.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
            ),
          );

        expect(tracePathsCollide("/logs/a.ndjson", "/logs/a.ndjson", path)).toBe(true);
        expect(tracePathsCollide("/logs/a.ndjson", "/logs/a.ndjson.2", path)).toBe(true);
        expect(tracePathsCollide("/logs/a.ndjson.2", "/logs/a.ndjson", path)).toBe(true);
        expect(tracePathsCollide("/logs/a.ndjson", "/logs/a.ndjson.rotating", path)).toBe(true);
        expect(tracePathsCollide("/logs/a.ndjson", "/logs/a.ndjson.rotating.json", path)).toBe(
          true,
        );
        expect(tracePathsCollide("/logs/a.ndjson", "/logs/a.ndjson.rotating.json.tmp", path)).toBe(
          true,
        );
        expect(tracePathsCollide("/logs/a.ndjson", "/logs/a.ndjson.rotating.oldest", path)).toBe(
          true,
        );
        expect(tracePathsCollide("/logs/a.ndjson.rotating.oldest", "/logs/a.ndjson.2", path)).toBe(
          true,
        );
        expect(tracePathsCollide("/logs/a.ndjson", "/logs/b.ndjson", path)).toBe(false);
        expect(tracePathsCollide("/logs/a.ndjson", "/logs/a.ndjson.bak", path)).toBe(false);
        // Ancestor directories of a rotation root collide with the root path itself.
        expect(tracePathsCollide("/logs/server", "/logs/server.10/client", path)).toBe(true);
        expect(tracePathsCollide("/logs/server.10/client", "/logs/server", path)).toBe(true);
        expect(tracePathsCollide("/logs/server", "/logs/server.rotating/client", path)).toBe(true);
        expect(tracePathsCollide("/logs/server", "/logs/server/sub/client", path)).toBe(true);
        expect(tracePathsCollide("/logs/client.10/server", "/logs/client", path)).toBe(true);
        // Sharing only a parent directory is not a collision.
        expect(
          tracePathsCollide("/logs/server.trace.ndjson", "/logs/client.trace.ndjson", path),
        ).toBe(false);
        expect(tracePathsCollide("/logs/a.ndjson", "/logs/A.NDJSON", path, true)).toBe(true);
        expect(tracePathsCollide("/logs/a.ndjson", "/logs/A.NDJSON", path, false)).toBe(false);
        expect(
          tracePathsCollide("/logs/a.ndjson.rotating.json", "/logs/A.NDJSON.1", path, true),
        ).toBe(true);

        const defaults = yield* resolveWithEnv({});
        expect(defaults.clientTracePath).toBe(derivedPaths.clientTracePath);

        const customServerTrace = path.join(baseDir, "custom-logs", "server.trace.ndjson");
        const traced = yield* resolveWithEnv({ T3CODE_TRACE_FILE: customServerTrace });
        expect(traced.serverTracePath).toBe(customServerTrace);
        expect(traced.clientTracePath).toBe(
          path.join(path.dirname(customServerTrace), "client.trace.ndjson"),
        );

        const customClientTrace = path.join(baseDir, "browser-logs", "client.trace.ndjson");
        const clientOnly = yield* resolveWithEnv({
          T3CODE_CLIENT_TRACE_FILE: customClientTrace,
        });
        expect(clientOnly.clientTracePath).toBe(customClientTrace);
        expect(clientOnly.serverTracePath).toBe(derivedPaths.serverTracePath);
        expect(yield* fs.exists(path.dirname(customClientTrace))).toBe(true);

        const both = yield* resolveWithEnv({
          T3CODE_TRACE_FILE: customServerTrace,
          T3CODE_CLIENT_TRACE_FILE: customClientTrace,
        });
        expect(both.serverTracePath).toBe(customServerTrace);
        expect(both.clientTracePath).toBe(customClientTrace);

        const blank = yield* resolveWithEnv({
          T3CODE_TRACE_FILE: "   ",
          T3CODE_CLIENT_TRACE_FILE: "\t ",
        });
        expect(blank.serverTracePath).toBe(derivedPaths.serverTracePath);
        expect(blank.clientTracePath).toBe(derivedPaths.clientTracePath);

        // A derived client file that collides with the server file moves aside automatically.
        const collidingServer = path.join(baseDir, "collision-logs", "client.trace.ndjson");
        const autoAvoided = yield* resolveWithEnv({ T3CODE_TRACE_FILE: collidingServer });
        expect(autoAvoided.serverTracePath).toBe(collidingServer);
        expect(autoAvoided.clientTracePath).toBe(
          path.join(path.dirname(collidingServer), "browser.trace.ndjson"),
        );
        expect(autoAvoided.clientTracePath).not.toBe(autoAvoided.serverTracePath);

        // An explicit client file colliding with the server file or a rotated backup is rejected.
        for (const [traceFile, clientFile] of [
          [customServerTrace, customServerTrace],
          [customServerTrace, `${customServerTrace}.1`],
          [`${customServerTrace}.1`, customServerTrace],
          [customServerTrace, `${customServerTrace}.rotating.json`],
          [customServerTrace, `${customServerTrace}.rotating.oldest`],
          [`${customServerTrace}.rotating.json`, customServerTrace],
          [`${customServerTrace}.rotating.oldest`, customServerTrace],
        ] as const) {
          const error = yield* resolveWithEnv({
            T3CODE_TRACE_FILE: traceFile,
            T3CODE_CLIENT_TRACE_FILE: clientFile,
          }).pipe(Effect.flip);
          expect(String(error)).toContain("collides");
          expect(String(error)).toContain(traceFile);
        }
        if (HostProcess.Platform.defaultValue() === "darwin") {
          const caseAliasError = yield* resolveWithEnv({
            T3CODE_TRACE_FILE: customServerTrace,
            T3CODE_CLIENT_TRACE_FILE: customServerTrace.toUpperCase(),
          }).pipe(Effect.flip);
          expect(String(caseAliasError)).toContain("collides");
        }
      }),
  );

  it.effect("rejects explicit and derived hard links to current and rotated server traces", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-trace-hardlink-" });
      const derivedPaths = yield* deriveExplicitServerPaths(root, undefined);
      const traceFile = path.join(root, "server.trace.ndjson");
      const clientPath = path.join(root, "client.trace.ndjson");
      yield* fs.writeFileString(traceFile, "");
      yield* fs.link(traceFile, clientPath);

      for (const suffix of ["", ".1", ".rotating.oldest"]) {
        if (suffix === ".1") {
          yield* fs.rename(traceFile, `${traceFile}.1`);
          yield* fs.writeFileString(traceFile, "");
        } else if (suffix === ".rotating.oldest") {
          yield* fs.rename(`${traceFile}.1`, `${traceFile}${suffix}`);
        }
        for (const clientTraceFile of [clientPath, undefined]) {
          const resolved = yield* resolveTracePathsEffect({
            traceFile,
            clientTraceFile,
            derivedPaths,
          });
          expect(resolved.physicalAliasCollision).toBe(true);
          expect(resolved.clientTracePath).toBe(clientPath);
          const error = tracePathCollisionError(resolved);
          expect(error).toBeInstanceOf(CliError.UserError);
          expect(String(error)).toContain("hard link");
          expect(String(error)).toContain("T3CODE_CLIENT_TRACE_FILE");
        }
      }
    }),
  );

  it.effect("rejects client backups and rotation sidecars linked to server traces", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-trace-backup-" });
      const derivedPaths = yield* deriveExplicitServerPaths(root, undefined);
      const traceFile = path.join(root, "server.trace.ndjson");
      const clientPath = path.join(root, "client.trace.ndjson");
      yield* fs.writeFileString(traceFile, "");
      yield* fs.writeFileString(`${traceFile}.1`, "");
      for (const suffix of [".1", ".rotating", ".rotating.oldest"]) {
        for (const server of [traceFile, `${traceFile}.1`]) {
          const backup = `${clientPath}${suffix}`;
          yield* fs.link(server, backup);
          const resolved = yield* resolveTracePathsEffect({
            traceFile,
            clientTraceFile: undefined,
            derivedPaths,
          });
          expect(resolved.physicalAliasCollision).toBe(true);
          expect(resolved.clientTracePath).toBe(clientPath);
          yield* fs.remove(backup);
        }
      }
    }),
  );

  it.effect("keeps the derived path stable when the server uses the default client name", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-trace-name-" });
      const derivedPaths = yield* deriveExplicitServerPaths(root, undefined);
      const traceFile = path.join(root, "client.trace.ndjson");
      yield* fs.writeFileString(traceFile, "");
      const resolve = resolveTracePathsEffect({
        traceFile,
        clientTraceFile: undefined,
        derivedPaths,
      });
      const before = yield* resolve;
      expect(tracePathCollisionError(before)).toBeNull();
      expect(before.clientTracePath).toBe(path.join(root, "browser.trace.ndjson"));
      yield* fs.link(traceFile, before.clientTracePath);
      const collision = { ...before, physicalAliasCollision: true };
      expect(yield* resolve).toEqual(collision);
      yield* fs.rename(traceFile, `${traceFile}.1`);
      yield* fs.writeFileString(traceFile, "");
      expect(yield* resolve).toEqual(collision);
      yield* fs.remove(before.clientTracePath);
      expect(yield* resolve).toEqual(before);
    }),
  );

  it.effect("ignores zero inodes reported for distinct trace files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-trace-inode-" });
      const derivedPaths = yield* deriveExplicitServerPaths(root, undefined);
      const traceFile = path.join(root, "server.trace.ndjson");
      const clientTraceFile = path.join(root, "client.trace.ndjson");
      yield* fs.writeFileString(traceFile, "");
      yield* fs.writeFileString(clientTraceFile, "");
      const resolved = yield* resolveTracePathsEffect({
        traceFile,
        clientTraceFile,
        derivedPaths,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          stat: (file) =>
            fs.stat(file).pipe(Effect.map((stat) => ({ ...stat, ino: Option.some(0n) }))),
        }),
      );
      expect(tracePathCollisionError(resolved)).toBeNull();
    }),
  );

  it.effect("canonicalizes symlinked trace directories before collision checks", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-trace-symlink-" });
      const realDir = path.join(root, "real");
      const aliasDir = path.join(root, "alias");
      yield* fs.makeDirectory(realDir, { recursive: true });
      NodeFS.symlinkSync(realDir, aliasDir, "dir");
      const derivedPaths = yield* deriveExplicitServerPaths(root, undefined);

      const explicitSame = yield* resolveTracePathsEffect({
        traceFile: path.join(aliasDir, "t3.trace"),
        clientTraceFile: path.join(realDir, "t3.trace"),
        derivedPaths,
      });
      expect(explicitSame.explicitClientCollision).toBe(true);

      const explicitBackup = yield* resolveTracePathsEffect({
        traceFile: path.join(aliasDir, "t3.trace"),
        clientTraceFile: path.join(realDir, "t3.trace.1"),
        derivedPaths,
      });
      expect(explicitBackup.explicitClientCollision).toBe(true);

      const derivedCollision = yield* resolveTracePathsEffect({
        traceFile: undefined,
        clientTraceFile: undefined,
        derivedPaths: {
          serverTracePath: path.join(aliasDir, "client.trace.ndjson"),
          clientTracePath: path.join(realDir, "client.trace.ndjson.1"),
        },
      });
      expect(derivedCollision.explicitClientCollision).toBe(false);
      expect(derivedCollision.clientTracePath).toBe(path.join(aliasDir, "browser.trace.ndjson"));

      const distinct = yield* resolveTracePathsEffect({
        traceFile: path.join(aliasDir, "server.trace"),
        clientTraceFile: path.join(realDir, "client.trace"),
        derivedPaths,
      });
      expect(distinct.explicitClientCollision).toBe(false);
    }),
  );

  it.effect(
    "follows dangling symlinks and missing subdirectories under symlinked directories",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-trace-dangling-" });
        const derivedPaths = yield* deriveExplicitServerPaths(root, undefined);

        const logsDir = path.join(root, "logs");
        yield* fs.makeDirectory(logsDir, { recursive: true });
        const serverTrace = path.join(logsDir, "server.trace.ndjson");
        const clientTrace = path.join(logsDir, "client.trace.ndjson");
        NodeFS.symlinkSync("server.trace.ndjson", clientTrace, "file");

        const explicitCollision = yield* resolveTracePathsEffect({
          traceFile: serverTrace,
          clientTraceFile: clientTrace,
          derivedPaths,
        });
        expect(explicitCollision.explicitClientCollision).toBe(true);

        const derived = yield* resolveTracePathsEffect({
          traceFile: serverTrace,
          clientTraceFile: undefined,
          derivedPaths,
        });
        expect(derived.clientTracePath).toBe(path.join(logsDir, "browser.trace.ndjson"));
        expect(derived.clientTracePath).not.toBe(derived.serverTracePath);

        const realDir = path.join(root, "real");
        const aliasDir = path.join(root, "alias");
        yield* fs.makeDirectory(realDir, { recursive: true });
        NodeFS.symlinkSync(realDir, aliasDir, "dir");
        const nestedCollision = yield* resolveTracePathsEffect({
          traceFile: path.join(aliasDir, "nested", "new", "t3.trace"),
          clientTraceFile: path.join(realDir, "nested", "new", "t3.trace"),
          derivedPaths,
        });
        expect(nestedCollision.explicitClientCollision).toBe(true);
      }),
  );

  it.effect("rejects explicit trace names that collide with a symlink's rotation namespace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-trace-rotation-" });
      const derivedPaths = yield* deriveExplicitServerPaths(root, undefined);
      yield* fs.writeFileString(path.join(root, "actual.trace"), "");
      const serverTrace = path.join(root, "server.trace");
      NodeFS.symlinkSync("actual.trace", serverTrace, "file");

      const explicitBackup = yield* resolveTracePathsEffect({
        traceFile: serverTrace,
        clientTraceFile: path.join(root, "server.trace.1"),
        derivedPaths,
      });
      expect(explicitBackup.explicitClientCollision).toBe(true);
    }),
  );

  it.effect("derives a non-colliding client path when the default candidates collide", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-trace-fallback-" });
      const derivedPaths = yield* deriveExplicitServerPaths(root, undefined);
      yield* fs.writeFileString(path.join(root, "actual.trace"), "");
      const serverTrace = path.join(root, "server.trace");
      NodeFS.symlinkSync("actual.trace", serverTrace, "file");
      for (const name of [
        "client.trace.ndjson",
        "browser.trace.ndjson",
        "client-browser.trace.ndjson",
        "server.trace.client.ndjson",
      ]) {
        NodeFS.symlinkSync("server.trace", path.join(root, name), "file");
      }

      const derived = yield* resolveTracePathsEffect({
        traceFile: serverTrace,
        clientTraceFile: undefined,
        derivedPaths,
      });
      expect(derived.explicitClientCollision).toBe(false);
      expect(derived.clientTracePath).toBe(path.join(root, "server.trace.client.2.ndjson"));
      expect(tracePathsCollide(derived.clientTracePath, derived.serverTracePath, path)).toBe(false);
    }),
  );

  it.effect("resolves relative dangling symlinks against the real parent directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-trace-relative-" });
      const derivedPaths = yield* deriveExplicitServerPaths(root, undefined);
      const realDir = path.join(root, "real");
      const subDir = path.join(realDir, "sub");
      const aliasDir = path.join(root, "alias");
      yield* fs.makeDirectory(subDir, { recursive: true });
      NodeFS.symlinkSync(subDir, aliasDir, "dir");
      NodeFS.symlinkSync("../server.trace", path.join(subDir, "client.trace"), "file");

      const collision = yield* resolveTracePathsEffect({
        traceFile: path.join(aliasDir, "client.trace"),
        clientTraceFile: path.join(realDir, "server.trace"),
        derivedPaths,
      });
      expect(collision.explicitClientCollision).toBe(true);
    }),
  );

  it.effect("detects collisions across combined directory and file symlinks", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-trace-combined-" });
      const derivedPaths = yield* deriveExplicitServerPaths(root, undefined);
      const realDir = path.join(root, "real");
      const aliasDir = path.join(root, "alias");
      yield* fs.makeDirectory(realDir, { recursive: true });
      NodeFS.symlinkSync(realDir, aliasDir, "dir");
      yield* fs.writeFileString(path.join(realDir, "actual.trace"), "");
      NodeFS.symlinkSync("actual.trace", path.join(realDir, "server.trace"), "file");

      const explicit = yield* resolveTracePathsEffect({
        traceFile: path.join(aliasDir, "server.trace"),
        clientTraceFile: path.join(realDir, "server.trace.1"),
        derivedPaths,
      });
      expect(explicit.explicitClientCollision).toBe(true);
    }),
  );

  it.effect("reports exhausted derived candidates instead of reusing a colliding path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-trace-exhausted-" });
      const derivedPaths = yield* deriveExplicitServerPaths(root, undefined);
      yield* fs.writeFileString(path.join(root, "actual.trace"), "");
      const serverTrace = path.join(root, "server.trace");
      NodeFS.symlinkSync("actual.trace", serverTrace, "file");
      for (const name of [
        "client.trace.ndjson",
        "browser.trace.ndjson",
        "client-browser.trace.ndjson",
        "server.trace.client.ndjson",
        ...Array.from(
          { length: 7 },
          (_, index) => `server.trace.client.${String(index + 2)}.ndjson`,
        ),
      ]) {
        NodeFS.symlinkSync("server.trace", path.join(root, name), "file");
      }

      const derived = yield* resolveTracePathsEffect({
        traceFile: serverTrace,
        clientTraceFile: undefined,
        derivedPaths,
      });
      expect(derived.explicitClientCollision).toBe(false);
      expect(derived.clientCollisionExhausted).toBe(true);

      const collisionError = tracePathCollisionError(derived);
      expect(collisionError).toBeInstanceOf(CliError.UserError);
      expect(collisionError?.message ?? String(collisionError)).toContain(
        "T3CODE_CLIENT_TRACE_FILE",
      );
    }),
  );
});
