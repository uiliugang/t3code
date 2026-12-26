import { APKSIM_DEVICE_HOST_ID, type DeviceServiceState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deviceHubReadiness, platformSetupStatus } from "./deviceSetupStatus";

const deviceState = (overrides: Partial<DeviceServiceState> = {}): DeviceServiceState => ({
  hosts: [
    {
      id: "local",
      kind: "local",
      label: "This machine",
      hubInstalled: false,
      agentDeviceInstalled: false,
      platforms: [
        { platform: "ios", available: true },
        { platform: "android", available: true },
      ],
    },
  ],
  hostStatus: "ready",
  hostStatuses: {},
  devices: [],
  sessions: [],
  onboardingCompleted: false,
  agentAccessEnabled: false,
  hubBasePath: "/api/device-hub",
  revision: 0,
  ...overrides,
});

describe("device setup guidance", () => {
  it("counts a remote device host when this machine has no simulator tooling", () => {
    const state = deviceState({
      hostStatus: "idle",
      hostStatuses: { macmini: { status: "ready" } },
      hosts: [
        {
          ...deviceState().hosts[0]!,
          platforms: [
            { platform: "ios", available: false, reason: "Xcode was not found." },
            { platform: "android", available: false, reason: "Android SDK was not found." },
          ],
        },
        {
          id: "macmini",
          kind: "ssh",
          label: "Mac Mini",
          hubInstalled: true,
          agentDeviceInstalled: true,
          platforms: [
            { platform: "ios", available: true },
            { platform: "android", available: false, reason: "Android SDK was not found." },
          ],
        },
      ],
      devices: [
        {
          hostId: "macmini",
          id: "iphone",
          platform: "ios",
          name: "iPhone 16 Pro",
          version: "iOS 27.0",
          booted: true,
          physical: false,
        },
      ],
    });
    expect(deviceHubReadiness(state).ready).toBe(true);
    expect(platformSetupStatus(state, "ios")).toEqual({
      ready: true,
      message: "Xcode and iOS Simulator are available on Mac Mini.",
    });
    expect(platformSetupStatus(state, "android").ready).toBe(false);
  });

  it("platformSetupStatus reports Android ready when apksim host is available without Android SDK", () => {
    const apksimOnly = deviceState({
      hostStatus: "idle",
      hostStatuses: { [APKSIM_DEVICE_HOST_ID]: { status: "ready" } },
      hosts: [
        {
          ...deviceState().hosts[0]!,
          platforms: [
            { platform: "ios", available: false, reason: "Xcode was not found." },
            { platform: "android", available: false, reason: "Android SDK was not found." },
          ],
        },
        {
          id: APKSIM_DEVICE_HOST_ID,
          kind: "apksim",
          label: "apksim",
          apksimVersion: "0.4.2",
          hubInstalled: true,
          agentDeviceInstalled: true,
          platforms: [{ platform: "android", available: true }],
        },
      ],
      devices: [
        {
          hostId: APKSIM_DEVICE_HOST_ID,
          id: "apksim-default",
          platform: "android",
          name: "apksim",
          version: "Android 17",
          booted: false,
          physical: false,
        },
      ],
    });

    expect(deviceHubReadiness(apksimOnly).ready).toBe(true);
    expect(platformSetupStatus(apksimOnly, "android")).toEqual({
      ready: true,
      message: "apksim runs Android APKs locally with apksim.",
    });

    const withLocalSdk = deviceState({
      hosts: [
        deviceState().hosts[0]!,
        {
          id: APKSIM_DEVICE_HOST_ID,
          kind: "apksim",
          label: "apksim",
          apksimVersion: "0.4.2",
          hubInstalled: true,
          agentDeviceInstalled: true,
          platforms: [{ platform: "android", available: true }],
        },
      ],
      devices: apksimOnly.devices,
    });
    expect(platformSetupStatus(withLocalSdk, "android")).toEqual({
      ready: true,
      message: "The Android SDK and Emulator are available.",
    });
  });
});
