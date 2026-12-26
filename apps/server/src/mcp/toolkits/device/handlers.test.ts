import {
  APKSIM_DEVICE_HOST_ID,
  APKSIM_DEVICE_HOST_LABEL,
  DeviceId,
  type DeviceHostSummary,
  type DeviceOpenInput,
  type DeviceServiceState,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "@effect/vitest";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import type * as DeviceHost from "../../../device/DeviceHost.ts";
import * as DeviceService from "../../../device/DeviceService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { layerStandard, resolveHostId } from "./handlers.ts";
import { DeviceStandardToolkit } from "./tools.ts";

const hosts = [
  { id: "local", label: "This machine" },
  { id: "0dc4f37b-5e0a-4f4c-9a51-0c6b8e8a1f2d", label: "oliverMac" },
].map((host): DeviceHostSummary => ({
  ...host,
  kind: host.id === "local" ? "local" : "ssh",
  platforms: [],
  hubInstalled: true,
  agentDeviceInstalled: true,
}));

describe("device tool helpers", () => {
  it.effect("resolves a host by exact id or case-insensitive label", () =>
    Effect.gen(function* () {
      const mac = "0dc4f37b-5e0a-4f4c-9a51-0c6b8e8a1f2d";
      expect(yield* resolveHostId(hosts, undefined)).toBeUndefined();
      expect(yield* resolveHostId([...hosts, { ...hosts[1]!, label: "local" }], "local")).toBe(
        "local",
      );
      expect(yield* resolveHostId(hosts, mac)).toBe(mac);
      expect(yield* resolveHostId(hosts, "olivermac")).toBe(mac);
    }),
  );

  it.effect("device_open forwards apkPath and returns apksim quickStart guidance", () => {
    const threadId = ThreadId.make("thread:apksim-open");
    const workspaceRoot = "/workspace/apksim-demo";
    const apkPath = "/tmp/app-debug.apk";
    const launcherPath = "/state/device/targets/apksim-1/agent-device";
    const apksimDevice = {
      hostId: APKSIM_DEVICE_HOST_ID,
      id: DeviceId.make("apksim-1"),
      platform: "android" as const,
      name: "apksim",
      version: "Android 17",
      booted: false,
      physical: false,
    };
    const apksimState: DeviceServiceState = {
      hosts: [
        {
          id: APKSIM_DEVICE_HOST_ID,
          kind: "apksim",
          label: APKSIM_DEVICE_HOST_LABEL,
          platforms: [{ platform: "android", available: true }],
          hubInstalled: true,
          agentDeviceInstalled: true,
        },
      ],
      hostStatus: "ready",
      hostStatuses: { [APKSIM_DEVICE_HOST_ID]: { status: "ready" } },
      devices: [apksimDevice],
      sessions: [],
      onboardingCompleted: true,
      agentAccessEnabled: true,
      hubBasePath: "/api/device-hub",
      revision: 1,
    };
    const unused = Effect.die("unused");
    const readiness: DeviceService.DeviceAgentReadiness = {
      hostId: APKSIM_DEVICE_HOST_ID,
      nodePath: process.execPath,
      hub: { origin: "http://apksim.test" },
      devices: {
        list: unused,
        boot: () => unused,
        attach: () => unused,
        shutdown: () => unused,
        screenshot: () => unused,
      },
      run: () => unused,
      helpers: { serveSimAxSettings: null, serveSimCli: null },
      agentDevice: null,
    };
    const openCalls: Array<{
      readonly input: DeviceOpenInput;
      readonly context: DeviceHost.DeviceOpenContext | undefined;
    }> = [];

    const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
      prefix: "t3-device-handlers-test-",
      name: "device-handlers-test",
    });
    const layerThreads = Layer.effect(
      ThreadManagementService.ThreadManagementService,
      Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          getThreadShell: (id) =>
            Effect.succeed({ ...liveThreadShell(id), worktreePath: workspaceRoot }),
        }),
      ),
    ).pipe(Layer.provideMerge(layerBase));
    const layerDevices = Layer.effect(
      DeviceService.DeviceService,
      Effect.map(DeviceService.DeviceService, (real) =>
        DeviceService.DeviceService.of({
          ...real,
          state: Effect.succeed(apksimState),
          list: Effect.succeed(apksimState),
          agentReadinessIfSupported: () => Effect.succeed(readiness),
          locateDevice: (input) =>
            Effect.succeed(
              input.deviceId === apksimDevice.id &&
                (input.hostId === undefined || input.hostId === APKSIM_DEVICE_HOST_ID)
                ? Option.some(apksimDevice)
                : Option.none(),
            ),
          open: (input, context) =>
            Effect.sync(() => {
              openCalls.push({ input, context });
              return {
                threadId: input.threadId,
                hostId: APKSIM_DEVICE_HOST_ID,
                deviceId: input.deviceId,
                platform: input.platform,
                openedAt: "2026-12-26T00:00:00.000Z",
              };
            }),
          agentClaims: () => Effect.succeed([]),
          agentTarget: () =>
            Effect.succeed({
              agentDeviceId: null,
              session: "apksim-session",
              args: [],
            }),
          agentLauncher: () => Effect.succeedSome(launcherPath),
        }),
      ),
    ).pipe(
      Layer.provide(
        Layer.effect(DeviceService.DeviceService, DeviceService.makeWithHosts(new Map())),
      ),
      Layer.provideMerge(layerThreads),
    );

    return Effect.gen(function* () {
      const toolkit = yield* DeviceStandardToolkit.pipe(
        Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
      );
      const results = yield* toolkit
        .handle("device_open", {
          hostId: APKSIM_DEVICE_HOST_ID,
          deviceId: apksimDevice.id,
          apkPath,
        })
        .pipe(Stream.unwrap, Stream.runCollect);

      expect(openCalls).toHaveLength(1);
      expect(openCalls[0]?.context).toEqual({ workspaceRoot, apkPath });
      expect(openCalls[0]?.input).toMatchObject({
        threadId,
        hostId: APKSIM_DEVICE_HOST_ID,
        deviceId: apksimDevice.id,
        platform: "android",
        apkPath,
      });

      const opened = results.at(-1);
      expect(opened?.isFailure).toBe(false);
      if (opened === undefined || opened.isFailure || !("quickStart" in opened.result)) {
        throw new Error("Expected device_open to succeed");
      }
      const { quickStart } = opened.result;
      expect(quickStart).toContain("apksim");
      expect(quickStart).toContain("Android 17");
      expect(quickStart).toContain("single-app");
      expect(quickStart).toContain("no Google Play Services");
      expect(quickStart).toContain("no QEMU VM");
      expect(quickStart).toContain(`${launcherPath} install <path-to-apk>`);
      expect(quickStart).toContain(`${launcherPath} open <pkg> --relaunch`);
      expect(quickStart).toContain(`${launcherPath} open <pkg> <deep-link-url>`);
      expect(quickStart).toContain(`${launcherPath} snapshot -i`);
      expect(quickStart).toContain(`${launcherPath} press "@e3" --settle`);
      expect(quickStart).toContain(`${launcherPath} fill "@e5" "text" --settle`);
      expect(quickStart).toContain(`${launcherPath} settings appearance dark`);
      expect(quickStart).toContain(`${launcherPath} screenshot /tmp/shot.png`);
      expect(quickStart).toContain(`${launcherPath} logs`);
      expect(quickStart).toContain(`${launcherPath} compat [path-to-apk]`);
      expect(quickStart).toContain(`${launcherPath} close`);
      expect(quickStart).toContain("If no apkPath was passed to device_open");
      expect(quickStart).toContain("fall back to a QEMU emulator on local");
    }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment:apksim-test"),
        requestNamespace: "provider-session:apksim-test",
        thread: {
          threadId,
          providerSessionId: "provider-session:apksim-test",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["device"] as const),
        issuedAt: 1,
      }),
      Effect.provide(layerDevices),
    );
  });
});
