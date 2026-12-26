import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import {
  APKSIM_DEVICE_HOST_ID,
  APKSIM_DEVICE_HOST_LABEL,
  DeviceActionInput,
  DeviceDetail,
  DeviceOpenInput,
  DeviceServiceState,
  DeviceToolOpenInput,
  EasDeviceHostConfig,
  SimlockDeviceHostConfig,
} from "./device.ts";
import { secretSettingsFields } from "./settings.ts";
const encodeState = Schema.encodeSync(DeviceServiceState);
const decodeState = Schema.decodeUnknownSync(DeviceServiceState);
const decodeOpenInput = Schema.decodeUnknownSync(DeviceOpenInput);
const decodeToolOpenInput = Schema.decodeUnknownSync(DeviceToolOpenInput);
const decodeActionInput = Schema.decodeUnknownSync(DeviceActionInput);
const decodeDetail = Schema.decodeUnknownSync(DeviceDetail);
// The host summary as clients decoded it before Expo hosts existed.
const decodeOlderState = Schema.decodeUnknownSync(
  Schema.Struct({
    hosts: Schema.Array(
      Schema.Struct({ id: Schema.String, kind: Schema.Literals(["local", "ssh"]) }),
    ),
  }),
);

describe("configured device hosts", () => {
  it("marks the Expo access token as a secret setting", () => {
    expect(secretSettingsFields(EasDeviceHostConfig)).toEqual(["accessToken"]);
    expect(secretSettingsFields(SimlockDeviceHostConfig)).toEqual(["agentToken"]);
  });
});

describe("device state for clients from before Expo hosts", () => {
  const summary = {
    label: "Host",
    platforms: [],
    hubInstalled: true,
    agentDeviceInstalled: true,
  };
  const state = {
    hosts: [
      { ...summary, id: "local", kind: "local" as const },
      { ...summary, id: "eas", kind: "eas" as const },
      { ...summary, id: "pool", kind: "simlock" as const },
    ],
    hostStatus: "ready" as const,
    hostStatuses: {},
    devices: [],
    sessions: [],
    onboardingCompleted: true,
    agentAccessEnabled: true,
    hubBasePath: "/api/device-hub",
    revision: 1,
  };

  it("sends Expo and Simlock hosts where an older client does not look, and reads them back", () => {
    const wire = encodeState(state);
    expect(decodeOlderState(wire).hosts.map((host) => host.id)).toEqual(["local"]);
    expect(decodeState(wire).hosts).toEqual(state.hosts);
  });

  it("encodes apksimHosts separately on the wire and decodes into hosts", () => {
    const apksimHost = {
      ...summary,
      id: APKSIM_DEVICE_HOST_ID,
      label: APKSIM_DEVICE_HOST_LABEL,
      kind: "apksim" as const,
      apksimVersion: "0.4.2",
    };
    const apksimState = {
      ...state,
      supportsApksimHosts: true,
      hosts: [...state.hosts, apksimHost],
    };

    const wire = encodeState(apksimState);
    expect(decodeOlderState(wire).hosts.map((host) => host.id)).toEqual(["local"]);
    expect(wire.apksimHosts).toEqual([apksimHost]);
    expect(wire.supportsApksimHosts).toBe(true);

    const decoded = decodeState(wire);
    expect(decoded.supportsApksimHosts).toBe(true);
    expect(decoded.hosts).toEqual(apksimState.hosts);
    expect(decoded.hosts.find((host) => host.kind === "apksim")).toEqual(apksimHost);
  });
});

describe("apksim APK contracts", () => {
  it("decodes DeviceOpenInput, DeviceToolOpenInput, DeviceActionInput loadApk, and DeviceDetail APK fields", () => {
    expect(
      decodeOpenInput({
        threadId: "thread-1",
        hostId: APKSIM_DEVICE_HOST_ID,
        deviceId: "apksim:default",
        platform: "android",
        apkPath: " /workspace/app-debug.apk ",
      }),
    ).toMatchObject({
      hostId: "apksim",
      apkPath: "/workspace/app-debug.apk",
    });
    expect(() =>
      decodeOpenInput({
        threadId: "thread-1",
        deviceId: "apksim:default",
        platform: "android",
        apkPath: "   ",
      }),
    ).toThrow();

    expect(
      decodeToolOpenInput({
        hostId: APKSIM_DEVICE_HOST_ID,
        deviceId: "apksim:default",
        apkPath: " /workspace/app.apks ",
      }),
    ).toMatchObject({
      hostId: "apksim",
      apkPath: "/workspace/app.apks",
    });
    expect(() => decodeToolOpenInput({ apkPath: "  " })).toThrow();

    expect(
      decodeActionInput({
        hostId: APKSIM_DEVICE_HOST_ID,
        deviceId: "apksim:default",
        type: "loadApk",
        apkPath: " /workspace/app-release.apk ",
      }),
    ).toEqual({
      hostId: "apksim",
      deviceId: "apksim:default",
      type: "loadApk",
      apkPath: "/workspace/app-release.apk",
    });
    expect(() =>
      decodeActionInput({
        deviceId: "apksim:default",
        type: "loadApk",
        apkPath: "   ",
      }),
    ).toThrow();

    expect(
      decodeDetail({
        hostId: APKSIM_DEVICE_HOST_ID,
        deviceId: "apksim:default",
        settings: {},
        foregroundApp: null,
        readAt: "2026-12-26T00:00:00.000Z",
        loadedApk: "/workspace/app-debug.apk",
        workspaceApks: ["/workspace/app-debug.apk", "/workspace/app-release.apk"],
      }),
    ).toMatchObject({
      loadedApk: "/workspace/app-debug.apk",
      workspaceApks: ["/workspace/app-debug.apk", "/workspace/app-release.apk"],
    });
    expect(
      decodeDetail({
        hostId: APKSIM_DEVICE_HOST_ID,
        deviceId: "apksim:default",
        settings: {},
        foregroundApp: null,
        readAt: "2026-12-26T00:00:00.000Z",
        loadedApk: null,
      }).loadedApk,
    ).toBeNull();
  });
});
