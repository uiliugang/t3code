// oxlint-disable effecttsgo/node-builtin-import -- spawns real fake apksim processes and executes bound agent-device launchers in integration tests.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  APKSIM_DEVICE_HOST_ID,
  APKSIM_DEVICE_HOST_LABEL,
  DeviceActionUnavailableError,
  DeviceBootError,
  DeviceHostUnavailableError,
  DeviceOperationError,
  type DeviceId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ApksimDeviceHost from "./ApksimDeviceHost.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

const VALID_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const FAKE_APKSIM_SCRIPT = `#!/usr/bin/env node
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const args = process.argv.slice(2);
const pngBytes = Buffer.from(${JSON.stringify(VALID_PNG_BASE64)}, "base64");

if (args.includes("--version")) {
  process.stdout.write("apksim 0.102.0\\n");
  process.exit(0);
}

if (args[0] === "compat") {
  const override = process.env.FAKE_APKSIM_COMPAT_JSON;
  if (override) {
    process.stdout.write(override + "\\n");
    process.exit(0);
  }
  const target = args[args.length - 1] || "";
  if (path.basename(target).includes("crash")) {
    process.stdout.write(
      JSON.stringify({
        compatible: false,
        findings: [
          {
            check: "abi",
            status: "likely blocker",
            message: "APK only ships x86_64 native libraries; host requires arm64-v8a",
          },
        ],
      }) + "\\n",
    );
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ compatible: true, findings: [] }) + "\\n");
  process.exit(0);
}

const flagValue = (name) => {
  const index = args.indexOf(name);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : "";
};

const devicePreset = flagValue("--device") || "phone";
const tokenFile = flagValue("--control-token-file");
const apkPath = args[args.length - 1] || "";
const token = tokenFile && fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, "utf8").trim() : "";

if (process.env.FAKE_APKSIM_LAUNCH_LOG) {
  fs.appendFileSync(
    process.env.FAKE_APKSIM_LAUNCH_LOG,
    JSON.stringify({ pid: process.pid, args, tokenFile, token, apkPath }) + "\\n",
  );
}

if (path.basename(apkPath).includes("crash") || process.env.FAKE_APKSIM_CRASH === "1") {
  process.stderr.write("fatal: failed to load native library libmissing.so\\n");
  process.exit(1);
}

const presetSizes = {
  phone: "phone 411x891 dp (822x1782 px)",
  foldable: "foldable 841x701 dp (1682x1402 px)",
  tablet: "tablet 1280x800 dp (2560x1600 px)",
};

let appearance = "undefined";
let fontScale = "1.0";
let networkMode = "default";
let locationText = "none";

const recordCommand = (line) => {
  if (process.env.FAKE_APKSIM_COMMANDS_LOG) {
    fs.appendFileSync(process.env.FAKE_APKSIM_COMMANDS_LOG, line + "\\n");
  }
};

const server = net.createServer((socket) => {
  let authed = token.length === 0;
  let buffer = "";
  socket.setNoDelay(true);
  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let nl = buffer.indexOf("\\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).replace(/\\r$/, "");
      buffer = buffer.slice(nl + 1);
      if (!authed) {
        if (line === "auth " + token) {
          authed = true;
          socket.write("ok\\n");
        } else {
          socket.write("error: invalid auth token\\n");
          socket.end();
          return;
        }
      } else {
        recordCommand(line);
        const parts = line.trim().split(/\\s+/);
        const verb = parts[0] || "";
        if (verb === "size") {
          if (path.basename(apkPath).includes("post-port-fail")) {
            process.stderr.write("[apksim] exit 1: the launch failed: java.io.IOException: Negative seek offset\\n");
            process.exit(1);
          }
          socket.write((presetSizes[devicePreset] || presetSizes.phone) + "\\n");
        } else if (verb === "activity") {
          const pkg = path.basename(apkPath).includes("second")
            ? "com.example.second.MainActivity"
            : "com.example.demo.MainActivity";
          socket.write(pkg + "\\n");
        } else if (verb === "nodes") {
          socket.write(
            '[10,20,210,100] clickable text="Sign In" id="btn_sign_in" role="Button"; [10,120,300,200] text="Welcome" role="TextView"\\n',
          );
        } else if (verb === "shot" && parts[1]) {
          fs.writeFileSync(parts[1], pngBytes);
          socket.write("ok\\n");
        } else if (verb === "appearance") {
          if (parts[1] === "dark" || parts[1] === "light") appearance = parts[1];
          socket.write("ok\\n");
        } else if (verb === "config") {
          const nightToken =
            appearance === "dark" ? " night" : appearance === "undefined" ? " ?night" : "";
          socket.write(
            "app {" + fontScale + " ?mcc ?mnc [en_US] ldltr" + nightToken + "} [isScreenRound=false] | activity {" + fontScale + " ?mcc ?mnc [en_US]" + nightToken + "}\\n",
          );
        } else if (verb === "fontscale") {
          if (parts.length >= 2) {
            fontScale = parts[1];
            socket.write("ok\\n");
          } else {
            socket.write(fontScale + "\\n");
          }
        } else if (verb === "animscale") {
          socket.write("ok\\n");
        } else if (verb === "rotate") {
          socket.write("ok\\n");
        } else if (verb === "network") {
          if (parts[1] === "online") {
            networkMode = "online";
            socket.write("ok\\n");
          } else if (parts[1] === "offline") {
            networkMode = "offline";
            socket.write("ok\\n");
          } else if (networkMode === "default") {
            socket.write(
              "network: off (no --network option); network offline|3g|lossy|latency MS|bandwidth KBPS turns it on; wifi on, connected, -50 dBm (level 4 of 4); mobile data off\\n",
            );
          } else if (networkMode === "offline") {
            socket.write(
              "network: on, offline; wifi on, not connected (offline), -50 dBm (level 4 of 4); mobile data off\\n",
            );
          } else {
            socket.write(
              "network: on, online; wifi on, connected, -50 dBm (level 4 of 4); mobile data off\\n",
            );
          }
        } else if (verb === "location") {
          if (parts.length === 1) {
            socket.write(locationText + "\\n");
          } else if (parts[1] === "none") {
            locationText = "none";
            socket.write("ok\\n");
          } else if (parts.length >= 3) {
            locationText = Number(parts[1]).toFixed(6) + ", " + Number(parts[2]).toFixed(6);
            socket.write("ok\\n");
          } else {
            socket.write("usage: location LAT LNG | none\\n");
          }
        } else if (verb === "open") {
          const url = parts[1] || "";
          if (url.includes("unhandled")) {
            socket.write("no activity in com.example.demo handles " + url + "\\n");
          } else {
            socket.write("opening in com.example.demo.DemoActivity\\n");
          }
        } else if (verb === "push") {
          if (line.includes("no-receiver")) {
            socket.write("the app has no FCM receiver (com.google.android.c2dm.intent.RECEIVE)\\n");
          } else {
            socket.write("pushed through com.example.demo.PushReceiver: {body=Hello}\\n");
          }
        } else if (verb === "permission" || verb === "restart" || verb === "home") {
          socket.write("ok\\n");
        } else if (verb === "quit") {
          socket.write("ok\\n");
          process.nextTick(() => process.exit(0));
        } else {
          socket.write("unknown command: " + verb + "\\n");
        }
      }
      nl = buffer.indexOf("\\n");
    }
  });
});

if (process.env.FAKE_APKSIM_IGNORE_SIGTERM === "1") {
  process.on("SIGTERM", () => {});
} else {
  const shutdown = () => {
    server.close(() => process.exit(0));
    setImmediate(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

server.listen(0, "127.0.0.1", () => {
  const port = server.address().port;
  process.stderr.write("[apksim] control port " + port + "\\n");
  process.stderr.write("[apksim] adb device on localhost:55555\\n");
});
`;

const testLayers = Layer.provideMerge(ProcessRunner.layer, NodeServices.layer);

const makeFixture = Effect.fn("ApksimDeviceHostTest.makeFixture")(function* (options?: {
  readonly binaryPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: NodeJS.Architecture;
  readonly extraEnv?: NodeJS.ProcessEnv;
  readonly forceKillAfter?: Duration.Input;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-apksim-host-test-" });
  const baseDir = path.join(rootDir, "base");
  const stateDir = path.join(baseDir, "userdata");
  const workspaceDir = path.join(rootDir, "workspace");
  const homeDir = path.join(rootDir, "home");
  yield* fs.makeDirectory(stateDir, { recursive: true });
  yield* fs.makeDirectory(homeDir, { recursive: true });
  yield* fs.makeDirectory(path.join(workspaceDir, "app", "build", "outputs", "apk", "debug"), {
    recursive: true,
  });

  const fakeBinaryPath = path.join(rootDir, "fake-apksim");
  yield* fs.writeFileString(fakeBinaryPath, FAKE_APKSIM_SCRIPT);
  yield* fs.chmod(fakeBinaryPath, 0o755);

  const launchLogPath = path.join(rootDir, "launches.jsonl");
  const commandsLogPath = path.join(rootDir, "commands.log");
  const apkPath = path.join(
    workspaceDir,
    "app",
    "build",
    "outputs",
    "apk",
    "debug",
    "app-debug.apk",
  );
  const secondApkPath = path.join(workspaceDir, "second-release.apk");
  const crashApkPath = path.join(workspaceDir, "crash-app.apk");
  yield* fs.writeFileString(apkPath, "fake-apk-1");
  yield* fs.writeFileString(secondApkPath, "fake-apk-2");
  yield* fs.writeFileString(crashApkPath, "fake-crash-apk");

  const devicesChangedCount = yield* Ref.make(0);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    FAKE_APKSIM_LAUNCH_LOG: launchLogPath,
    FAKE_APKSIM_COMMANDS_LOG: commandsLogPath,
    ...options?.extraEnv,
  };

  const host = yield* ApksimDeviceHost.make(
    {
      binaryPath: options?.binaryPath ?? fakeBinaryPath,
      ...(options?.forceKillAfter === undefined ? {} : { forceKillAfter: options.forceKillAfter }),
    },
    Ref.update(devicesChangedCount, (count) => count + 1),
  ).pipe(
    Effect.provide(ServerConfig.layerTest(workspaceDir, baseDir)),
    Effect.provideService(HostProcess.Platform, options?.platform ?? "darwin"),
    Effect.provideService(HostProcess.Architecture, options?.arch ?? "arm64"),
    Effect.provideService(HostProcess.Environment, env),
    Effect.provideService(HostProcess.HomeDirectory, homeDir),
    Effect.provideService(HostProcess.WorkingDirectory, workspaceDir),
    Effect.provideService(HostProcess.IsExecutable, false),
    Effect.provideService(HostProcess.ExecutablePath, process.execPath),
  );

  const readLaunches = fs.readFileString(launchLogPath).pipe(
    Effect.map((content) =>
      content
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map(
          (line) =>
            JSON.parse(line) as {
              readonly pid: number;
              readonly args: ReadonlyArray<string>;
              readonly tokenFile: string;
              readonly token: string;
              readonly apkPath: string;
            },
        ),
    ),
    Effect.orElseSucceed(() => []),
  );

  const readCommands = fs.readFileString(commandsLogPath).pipe(
    Effect.map((content) => content.split("\n").filter((line) => line.trim().length > 0)),
    Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
  );

  return {
    fs,
    path,
    rootDir,
    baseDir,
    stateDir,
    workspaceDir,
    homeDir,
    fakeBinaryPath,
    apkPath,
    secondApkPath,
    crashApkPath,
    devicesChangedCount,
    host,
    readLaunches,
    readCommands,
  };
});

describe("ApksimDeviceHost", () => {
  it.live("exposes preset catalog, platform availability, and summary with version", () =>
    Effect.gen(function* () {
      const f = yield* makeFixture();

      expect(f.host.id).toBe(APKSIM_DEVICE_HOST_ID);
      expect(f.host.label).toBe(APKSIM_DEVICE_HOST_LABEL);

      const ios = yield* f.host.platformAvailability("ios");
      expect(ios).toEqual({
        platform: "ios",
        available: false,
        reason: "apksim only supports Android APKs.",
      });
      const android = yield* f.host.platformAvailability("android");
      expect(android).toEqual({ platform: "android", available: true });

      const summary = yield* f.host.summary;
      expect(summary).toEqual({
        id: APKSIM_DEVICE_HOST_ID,
        kind: "apksim",
        label: APKSIM_DEVICE_HOST_LABEL,
        platforms: [ios, android],
        hubInstalled: true,
        agentDeviceInstalled: true,
        apksimVersion: "0.102.0",
      });

      const ready = yield* f.host.ensureReady(() => Effect.void);
      const listed = yield* ready.devices.list;
      expect(listed.devices).toEqual([
        {
          id: "apksim:phone",
          platform: "android",
          name: "apksim Phone",
          version: "Android 17",
          booted: false,
          physical: false,
        },
        {
          id: "apksim:foldable",
          platform: "android",
          name: "apksim Foldable",
          version: "Android 17",
          booted: false,
          physical: false,
        },
        {
          id: "apksim:tablet",
          platform: "android",
          name: "apksim Tablet",
          version: "Android 17",
          booted: false,
          physical: false,
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayers)),
  );

  it.live(
    "supports awaiting-apk boot, loadApk, settings actions, attach, screenshot, upstream, and shutdown",
    () =>
      Effect.gen(function* () {
        const f = yield* makeFixture();
        const ready = yield* f.host.ensureReady(() => Effect.void);

        // Upstream routing: /vendor/serve-emu/* forwards with Bearer token; other paths return null.
        const search = new URLSearchParams({ device: "apksim:run:phone-abc" });
        const emuUpstream = yield* ready.upstream!("/vendor/serve-emu/health", search);
        expect(emuUpstream).toEqual({
          url: `${ready.hub.origin}/vendor/serve-emu/health?device=apksim%3Arun%3Aphone-abc`,
          headers: { authorization: `Bearer ${ready.hub.token}` },
          protocols: [],
        });
        expect(yield* ready.upstream!("/vendor/serve-sim/api", search)).toBeNull();

        // Boot without apkPath creates an awaiting-apk instance.
        const phonePreset = (yield* ready.devices.list).devices[0]!;
        const instanceId = yield* ready.devices.boot(phonePreset, {
          workspaceRoot: f.workspaceDir,
        });
        expect(instanceId).toMatch(/^apksim:run:phone-[a-f0-9]+$/);
        expect(yield* Ref.get(f.devicesChangedCount)).toBe(1);

        const listedAfterBoot = (yield* ready.devices.list).devices;
        expect(listedAfterBoot[0]).toMatchObject({
          id: instanceId,
          platform: "android",
          name: "apksim Phone",
          version: "Android 17",
          booted: true,
          physical: false,
        });
        expect(listedAfterBoot).toHaveLength(4);

        const runningDevice = listedAfterBoot[0]!;

        // awaiting-apk detail discovers workspace APKs and reports null foregroundApp / loadedApk.
        const awaitingDetail = yield* ready.devices.detail!(runningDevice);
        expect(awaitingDetail.loadedApk).toBeNull();
        expect(awaitingDetail.foregroundApp).toBeNull();
        expect(awaitingDetail.workspaceApks).toContain(f.apkPath);

        // Screenshot and non-loadApk actions reject cleanly while awaiting APK.
        const awaitingShotError = yield* ready.devices.screenshot(runningDevice).pipe(Effect.flip);
        expect(awaitingShotError).toBeInstanceOf(DeviceOperationError);
        const awaitingActionError = yield* ready.devices.action!(runningDevice, {
          deviceId: instanceId as DeviceId,
          type: "setAppearance",
          value: "dark",
        }).pipe(Effect.flip);
        expect(awaitingActionError).toBeInstanceOf(DeviceOperationError);

        // Unsupported action fails with DeviceActionUnavailableError.
        const unsupportedError = yield* ready.devices.action!(runningDevice, {
          deviceId: instanceId as DeviceId,
          type: "setLiquidGlass",
          value: "tinted",
        }).pipe(Effect.flip);
        expect(unsupportedError).toBeInstanceOf(DeviceActionUnavailableError);

        // loadApk action works even when control === null, resolving relative paths against workspaceRoot.
        yield* ready.devices.action!(runningDevice, {
          deviceId: instanceId as DeviceId,
          type: "loadApk",
          apkPath: "app/build/outputs/apk/debug/app-debug.apk",
        });

        const launches1 = yield* f.readLaunches;
        expect(launches1).toHaveLength(1);
        const firstLaunch = launches1[0]!;
        expect(firstLaunch.tokenFile).not.toContain(f.homeDir);
        const tokenStat = yield* f.fs.stat(firstLaunch.tokenFile);
        expect(tokenStat.mode & 0o777).toBe(0o600);

        const ledgerPath = f.path.join(f.stateDir, "device", "apksim", "instances.json");
        const ledger = JSON.parse(yield* f.fs.readFileString(ledgerPath)) as {
          readonly instances: ReadonlyArray<{
            readonly instanceId: string;
            readonly pid: number;
            readonly tokenFile: string;
          }>;
        };
        expect(ledger.instances).toHaveLength(1);
        expect(ledger.instances[0]).toMatchObject({
          instanceId,
          pid: firstLaunch.pid,
          tokenFile: firstLaunch.tokenFile,
        });

        // Fresh online instance with `?night` and default network usage prefix reports light + online.
        const initialLoadedDetail = yield* ready.devices.detail!(runningDevice);
        expect(initialLoadedDetail.loadedApk).toBe(f.apkPath);
        expect(initialLoadedDetail.foregroundApp).toEqual({
          id: "com.example.demo.MainActivity",
        });
        expect(initialLoadedDetail.settings).toMatchObject({
          appearance: "light",
          networkEnabled: true,
          reduceMotion: false,
        });

        // Screenshot returns valid PNG bytes.
        const png = yield* ready.devices.screenshot(runningDevice);
        expect(png.slice(0, 4)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));

        // Supported Android actions delegate to real apksim control commands.
        yield* ready.devices.action!(runningDevice, {
          deviceId: instanceId as DeviceId,
          type: "setAppearance",
          value: "dark",
        });
        yield* ready.devices.action!(runningDevice, {
          deviceId: instanceId as DeviceId,
          type: "setTextSize",
          value: "large",
        });
        yield* ready.devices.action!(runningDevice, {
          deviceId: instanceId as DeviceId,
          type: "setToggle",
          setting: "networkEnabled",
          value: false,
        });
        yield* ready.devices.action!(runningDevice, {
          deviceId: instanceId as DeviceId,
          type: "setToggle",
          setting: "reduceMotion",
          value: true,
        });
        yield* ready.devices.action!(runningDevice, {
          deviceId: instanceId as DeviceId,
          type: "setOrientation",
          value: "landscape_left",
        });
        yield* ready.devices.action!(runningDevice, {
          deviceId: instanceId as DeviceId,
          type: "setLocation",
          latitude: 37.7749,
          longitude: -122.4194,
        });
        yield* ready.devices.action!(runningDevice, {
          deviceId: instanceId as DeviceId,
          type: "setPermission",
          appId: "com.example.demo",
          permission: "camera",
          decision: "grant",
        });
        yield* ready.devices.action!(runningDevice, {
          deviceId: instanceId as DeviceId,
          type: "setPermission",
          appId: "com.example.demo",
          permission: "camera",
          decision: "reset",
        });
        yield* ready.devices.action!(runningDevice, {
          deviceId: instanceId as DeviceId,
          type: "openUrl",
          url: "https://example.com/demo",
        });
        const unhandledUrlError = yield* ready.devices.action!(runningDevice, {
          deviceId: instanceId as DeviceId,
          type: "openUrl",
          url: "https://unhandled.example/demo",
        }).pipe(Effect.flip);
        expect(unhandledUrlError).toBeInstanceOf(DeviceOperationError);
        const spaceUrlError = yield* ready.devices.action!(runningDevice, {
          deviceId: instanceId as DeviceId,
          type: "openUrl",
          url: "https://example.com/has space",
        }).pipe(Effect.flip);
        expect(spaceUrlError).toBeInstanceOf(DeviceOperationError);
        yield* ready.devices.action!(runningDevice, {
          deviceId: instanceId as DeviceId,
          type: "sendPush",
          appId: "com.example.demo",
          payload: { notification: { title: "Hi", body: "Hello" } },
        });
        const badPushError = yield* ready.devices.action!(runningDevice, {
          deviceId: instanceId as DeviceId,
          type: "sendPush",
          appId: "com.example.demo",
          payload: { notification: { body: "no-receiver" } },
        }).pipe(Effect.flip);
        expect(badPushError).toBeInstanceOf(DeviceOperationError);
        yield* ready.devices.action!(runningDevice, {
          deviceId: instanceId as DeviceId,
          type: "terminateApp",
          appId: "com.example.demo",
        });
        yield* ready.devices.action!(runningDevice, {
          deviceId: instanceId as DeviceId,
          type: "launchApp",
          appId: "com.example.demo",
        });

        const loadedDetail = yield* ready.devices.detail!(runningDevice);
        expect(loadedDetail.loadedApk).toBe(f.apkPath);
        expect(loadedDetail.foregroundApp).toEqual({ id: "com.example.demo.MainActivity" });
        expect(loadedDetail.settings).toMatchObject({
          appearance: "dark",
          textSize: "large",
          networkEnabled: false,
          reduceMotion: true,
          location: { latitude: 37.7749, longitude: -122.4194 },
        });

        // Switching dark -> light (no `notnight` token emitted) reports light cleanly.
        yield* ready.devices.action!(runningDevice, {
          deviceId: instanceId as DeviceId,
          type: "setAppearance",
          value: "light",
        });
        expect((yield* ready.devices.detail!(runningDevice)).settings.appearance).toBe("light");

        yield* ready.devices.action!(runningDevice, {
          deviceId: instanceId as DeviceId,
          type: "clearLocation",
        });
        expect((yield* ready.devices.detail!(runningDevice)).settings.location).toBeNull();

        const commands = yield* f.readCommands;
        expect(commands).toContain("appearance dark");
        expect(commands).toContain("appearance light");
        expect(commands).toContain("fontscale 1.15");
        expect(commands).toContain("network offline");
        expect(commands).toContain("animscale 0");
        expect(commands).toContain("rotate landscape");
        expect(commands).toContain("location 37.7749 -122.4194");
        expect(commands).toContain("location none");
        expect(commands).toContain("permission grant android.permission.CAMERA");
        expect(commands).toContain("permission revoke android.permission.CAMERA");
        expect(commands).toContain("open https://example.com/demo");
        expect(commands).toContain('push {"notification":{"title":"Hi","body":"Hello"}}');
        expect(commands).toContain("home");
        expect(commands).toContain("restart");

        // attach with a different APK cleanly restarts apksim and cleans up the old token file.
        yield* ready.devices.attach(runningDevice, { apkPath: f.secondApkPath });
        const launches2 = yield* f.readLaunches;
        expect(launches2).toHaveLength(2);
        expect(yield* f.fs.exists(firstLaunch.tokenFile)).toBe(false);
        const detailAfterSwitch = yield* ready.devices.detail!(runningDevice);
        expect(detailAfterSwitch.loadedApk).toBe(f.secondApkPath);
        expect(detailAfterSwitch.foregroundApp).toEqual({
          id: "com.example.second.MainActivity",
        });

        // shutdown terminates the child, deletes its token file, and removes the instance.
        const secondLaunch = launches2[1]!;
        yield* ready.devices.shutdown({ id: instanceId, platform: "android" });
        expect(yield* f.fs.exists(secondLaunch.tokenFile)).toBe(false);
        expect((yield* ready.devices.list).devices).toHaveLength(3);
        expect(yield* f.fs.exists(ledgerPath)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(testLayers)),
  );

  it.live("enforces max 8 concurrent instances and rejects macOS sandbox-blocked APK paths", () =>
    Effect.gen(function* () {
      const f = yield* makeFixture({ platform: "darwin" });
      const ready = yield* f.host.ensureReady(() => Effect.void);
      const preset = (yield* ready.devices.list).devices[0]!;

      // Reject macOS sandbox-blocked APK path with an actionable message.
      const desktopApk = f.path.join(f.homeDir, "Desktop", "blocked.apk");
      yield* f.fs.makeDirectory(f.path.dirname(desktopApk), { recursive: true });
      yield* f.fs.writeFileString(desktopApk, "fake-blocked-apk");
      const sandboxError = yield* ready.devices
        .boot(preset, { workspaceRoot: f.workspaceDir, apkPath: desktopApk })
        .pipe(Effect.flip);
      expect(sandboxError).toBeInstanceOf(DeviceBootError);
      expect(sandboxError.message.toLowerCase()).toContain("sandbox");
      expect((yield* ready.devices.list).devices).toHaveLength(3);

      // Reject APK paths with control characters or newlines.
      const invalidPathError = yield* ready.devices
        .boot(preset, { workspaceRoot: f.workspaceDir, apkPath: `${f.apkPath}\n--evil` })
        .pipe(Effect.flip);
      expect(invalidPathError).toBeInstanceOf(DeviceOperationError);
      expect((yield* ready.devices.list).devices).toHaveLength(3);

      // Boot 8 concurrent instances; 9th fails with DeviceHostUnavailableError.
      const bootedIds: Array<string> = [];
      for (let i = 0; i < 8; i += 1) {
        bootedIds.push(yield* ready.devices.boot(preset));
      }
      expect(new Set(bootedIds).size).toBe(8);
      const capError = yield* ready.devices.boot(preset).pipe(Effect.flip);
      expect(capError).toBeInstanceOf(DeviceHostUnavailableError);
      expect(capError.message).toContain("8");
    }).pipe(Effect.scoped, Effect.provide(testLayers)),
  );

  it.live(
    "surfaces apksim compat --json diagnostics, stderr, and QEMU fallback hint on early crash",
    () =>
      Effect.gen(function* () {
        const f = yield* makeFixture();
        const ready = yield* f.host.ensureReady(() => Effect.void);
        const preset = (yield* ready.devices.list).devices[0]!;

        const error = yield* ready.devices
          .boot(preset, { workspaceRoot: f.workspaceDir, apkPath: f.crashApkPath })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(DeviceBootError);
        if (error._tag !== "DeviceBootError") return;
        expect(error.reason).toBe("launch_failed");
        expect(error.diagnostics).toBeDefined();
        expect(error.diagnostics).toContain("x86_64");
        expect(error.diagnostics).toContain("libmissing.so");
        expect(error.diagnostics).toContain("QEMU Android emulator");

        // Failed initial boot cleans up the instance and token file.
        expect((yield* ready.devices.list).devices).toHaveLength(3);
        const launches = yield* f.readLaunches;
        expect(launches).toHaveLength(1);
        expect(yield* f.fs.exists(launches[0]!.tokenFile)).toBe(false);

        // Also fail cleanly when apksim announces its control port and accepts auth,
        // then exits while parsing/loading the APK before answering `size`.
        const postPortFailApk = f.path.join(f.workspaceDir, "post-port-fail.apk");
        yield* f.fs.writeFileString(postPortFailApk, "bad-zip");
        const postPortError = yield* ready.devices
          .boot(preset, { workspaceRoot: f.workspaceDir, apkPath: postPortFailApk })
          .pipe(Effect.flip);
        expect(postPortError).toBeInstanceOf(DeviceBootError);
        if (postPortError._tag === "DeviceBootError") {
          expect(postPortError.diagnostics).toContain("Negative seek offset");
          expect(postPortError.diagnostics).toContain("QEMU Android emulator");
        }
        expect((yield* ready.devices.list).devices).toHaveLength(3);
        const launchesAfterPostPort = yield* f.readLaunches;
        expect(launchesAfterPostPort).toHaveLength(2);
        expect(yield* f.fs.exists(launchesAfterPostPort[1]!.tokenFile)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(testLayers)),
  );

  it.live(
    "reaps verified orphaned apksim PIDs from instances.json while leaving unrelated live PIDs untouched",
    () =>
      Effect.gen(function* () {
        const f = yield* makeFixture();
        const orphanTokenFile = f.path.join(
          NodeOS.tmpdir(),
          `t3-apksim-token-orphan-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}.txt`,
        );
        yield* f.fs.writeFileString(orphanTokenFile, "orphan-secret-token");
        yield* f.fs.chmod(orphanTokenFile, 0o600);

        const spawnManaged = (command: string, args: ReadonlyArray<string>) =>
          Effect.acquireRelease(
            Effect.sync(() =>
              NodeChildProcess.spawn(command, [...args], {
                stdio: ["pipe", "pipe", "pipe"],
              }),
            ),
            (child) =>
              Effect.sync(() => {
                if (child.exitCode === null && child.signalCode === null) {
                  try {
                    child.kill("SIGKILL");
                  } catch {}
                }
              }),
          );

        const orphanChild = yield* spawnManaged(f.fakeBinaryPath, [
          "--headless",
          "--device",
          "phone",
          "--control",
          "auto",
          "--control-token-file",
          orphanTokenFile,
          "--adb",
          "auto",
          f.apkPath,
        ]);

        // Wait until the orphan prints its control port line so it is fully initialized.
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              let err = "";
              const onData = (chunk: Buffer) => {
                err += chunk.toString("utf8");
                if (err.includes("[apksim] control port")) {
                  orphanChild.stderr?.off("data", onData);
                  resolve();
                }
              };
              orphanChild.stderr?.on("data", onData);
              orphanChild.once("error", reject);
              orphanChild.once("exit", () =>
                reject(new Error("Orphan fake apksim exited before ready")),
              );
            }),
        );

        const unrelatedChild = yield* spawnManaged(process.execPath, [
          "-e",
          "process.stdout.write('ready\\n'); process.stdin.resume();",
        ]);
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              unrelatedChild.stdout?.once("data", () => resolve());
              unrelatedChild.once("error", reject);
              unrelatedChild.once("exit", () => reject(new Error("Unrelated child exited early")));
            }),
        );

        const orphanExited = new Promise<void>((resolve) => {
          if (orphanChild.exitCode !== null || orphanChild.signalCode !== null) {
            resolve();
            return;
          }
          orphanChild.once("exit", () => resolve());
        });

        const ledgerDir = f.path.join(f.stateDir, "device", "apksim");
        yield* f.fs.makeDirectory(ledgerDir, { recursive: true });
        yield* f.fs.writeFileString(
          f.path.join(ledgerDir, "instances.json"),
          JSON.stringify({
            instances: [
              {
                instanceId: "apksim:run:phone-orphan",
                pid: orphanChild.pid!,
                commandMarker: f.fakeBinaryPath,
                tokenFile: orphanTokenFile,
              },
              {
                instanceId: "apksim:run:phone-recycled",
                pid: unrelatedChild.pid!,
                commandMarker: f.fakeBinaryPath,
                tokenFile: "/tmp/t3-apksim-token-does-not-match-unrelated.txt",
              },
            ],
          }),
        );

        yield* f.host.ensureReady(() => Effect.void);

        // Verified orphan must exit and its temp token file must be cleaned up.
        yield* Effect.promise(() => orphanExited);
        expect(yield* f.fs.exists(orphanTokenFile)).toBe(false);

        // Unrelated live process must still be alive.
        expect(unrelatedChild.exitCode).toBeNull();
        expect(unrelatedChild.signalCode).toBeNull();
        expect(() => process.kill(unrelatedChild.pid!, 0)).not.toThrow();
      }).pipe(Effect.scoped, Effect.provide(testLayers)),
  );

  it.live(
    "cold releaseAgentSession succeeds without starting bridge or device and never resets a running APK",
    () =>
      Effect.gen(function* () {
        const f = yield* makeFixture();

        // Cold host after restart: releaseAgentSession succeeds and leaves host.current === null.
        expect(yield* f.host.current).toBeNull();
        yield* f.host.releaseAgentSession("persisted-session", "apksim:run:phone-old");
        expect(yield* f.host.current).toBeNull();
        expect(yield* f.readLaunches).toEqual([]);

        // Running host: releaseAgentSession does not kill or reset the running APK.
        const ready = yield* f.host.ensureReady(() => Effect.void);
        const preset = (yield* ready.devices.list).devices[0]!;
        const instanceId = yield* ready.devices.boot(preset, {
          workspaceRoot: f.workspaceDir,
          apkPath: f.apkPath,
        });
        const runningDevice = (yield* ready.devices.list).devices.find(
          (device) => device.id === instanceId,
        )!;
        const beforeLaunches = yield* f.readLaunches;
        expect(beforeLaunches).toHaveLength(1);

        yield* f.host.releaseAgentSession("live-session", instanceId);
        yield* ready.releaseAgentSession!("live-session", instanceId);

        const png = yield* ready.devices.screenshot(runningDevice);
        expect(png.slice(0, 4)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
        expect(yield* f.readLaunches).toHaveLength(1);

        // host.stop cleans up spawned children, temp token files, ledger, and clears current.
        yield* f.host.stop;
        expect(yield* f.host.current).toBeNull();
        expect(yield* f.fs.exists(beforeLaunches[0]!.tokenFile)).toBe(false);
        expect(
          yield* f.fs.exists(f.path.join(f.stateDir, "device", "apksim", "instances.json")),
        ).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(testLayers)),
  );

  it.live(
    "binds an executable agent-device launcher that runs snapshot -i and screenshot end-to-end",
    () =>
      Effect.gen(function* () {
        const f = yield* makeFixture();
        const ready = yield* f.host.ensureAgentReady(() => Effect.void);
        expect(ready.agentDevice).toBeNull();

        const preset = (yield* ready.devices.list).devices[0]!;
        const instanceId = yield* ready.devices.boot(preset, {
          workspaceRoot: f.workspaceDir,
          apkPath: f.apkPath,
        });

        const launcherCmd = yield* ready.devices.bindAgentLauncher!({
          stateDir: f.stateDir,
          session: "t3-apksim-e2e",
          deviceId: instanceId,
        });

        const snap = yield* Effect.promise(() =>
          execFile(launcherCmd, ["snapshot", "-i"], { cwd: f.workspaceDir }),
        );
        expect(snap.stderr).toBe("");
        expect(snap.stdout).toContain('@e1 [button] "Sign In"');
        expect(snap.stdout).not.toContain("Welcome");

        const shotPath = f.path.join(f.workspaceDir, "captures", "e2e-shot.png");
        const shot = yield* Effect.promise(() =>
          execFile(launcherCmd, ["screenshot", shotPath], { cwd: f.workspaceDir }),
        );
        expect(shot.stderr).toBe("");
        expect(shot.stdout).toContain(shotPath);
        const bytes = yield* f.fs.readFile(shotPath);
        expect(Array.from(bytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
      }).pipe(Effect.scoped, Effect.provide(testLayers)),
  );

  it.live("escalates SIGTERM to SIGKILL and clears loadedApk/ledger/token on unexpected exit", () =>
    Effect.gen(function* () {
      const f = yield* makeFixture({
        extraEnv: { FAKE_APKSIM_IGNORE_SIGTERM: "1" },
        forceKillAfter: Duration.millis(150),
      });
      const ready = yield* f.host.ensureReady(() => Effect.void);
      const preset = (yield* ready.devices.list).devices[0]!;
      const instanceId = yield* ready.devices.boot(preset, {
        workspaceRoot: f.workspaceDir,
        apkPath: f.apkPath,
      });
      const launches = yield* f.readLaunches;
      expect(launches).toHaveLength(1);
      const pid1 = launches[0]!.pid;
      const tokenFile1 = launches[0]!.tokenFile;

      // Shutting down a SIGTERM-ignoring child must escalate to SIGKILL instead of hanging.
      yield* ready.devices.shutdown({ id: instanceId, platform: "android" });
      expect(() => process.kill(pid1, 0)).toThrow();
      expect(yield* f.fs.exists(tokenFile1)).toBe(false);

      // Unexpected child exit must clear loadedApk, token file, and ledger entry cleanly.
      const f2 = yield* makeFixture();
      const changed = Promise.withResolvers<void>();
      let changeCount = 0;
      const watchHost = yield* ApksimDeviceHost.make(
        { binaryPath: f2.fakeBinaryPath },
        Effect.sync(() => {
          changeCount += 1;
          if (changeCount >= 2) changed.resolve();
        }),
      ).pipe(
        Effect.provide(ServerConfig.layerTest(f2.workspaceDir, f2.baseDir)),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Architecture, "arm64"),
        Effect.provideService(HostProcess.Environment, {
          ...process.env,
          HOME: f2.homeDir,
          FAKE_APKSIM_LAUNCH_LOG: f2.path.join(f2.rootDir, "watch-launches.jsonl"),
        }),
        Effect.provideService(HostProcess.HomeDirectory, f2.homeDir),
        Effect.provideService(HostProcess.WorkingDirectory, f2.workspaceDir),
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provideService(HostProcess.ExecutablePath, process.execPath),
      );
      const ready2 = yield* watchHost.ensureReady(() => Effect.void);
      const preset2 = (yield* ready2.devices.list).devices[0]!;
      const instanceId2 = yield* ready2.devices.boot(preset2, {
        workspaceRoot: f2.workspaceDir,
        apkPath: f2.apkPath,
      });
      const watchLaunch = JSON.parse(
        (yield* f2.fs.readFileString(f2.path.join(f2.rootDir, "watch-launches.jsonl"))).trim(),
      ) as { readonly pid: number; readonly tokenFile: string };

      // Kill the child externally to simulate an unexpected crash.
      process.kill(watchLaunch.pid, "SIGKILL");
      yield* Effect.promise(() => changed.promise);

      const runningDevice2 = (yield* ready2.devices.list).devices.find(
        (device) => device.id === instanceId2,
      )!;
      const afterCrashDetail = yield* ready2.devices.detail!(runningDevice2);
      expect(afterCrashDetail.loadedApk).toBeNull();
      expect(afterCrashDetail.foregroundApp).toBeNull();
      expect(yield* f2.fs.exists(watchLaunch.tokenFile)).toBe(false);
      expect(
        yield* f2.fs.exists(f2.path.join(f2.stateDir, "device", "apksim", "instances.json")),
      ).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayers)),
  );
});
