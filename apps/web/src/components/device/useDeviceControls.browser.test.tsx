import {
  APKSIM_DEVICE_HOST_ID,
  EnvironmentId,
  type DeviceDetail,
  type DeviceServiceState,
  type DeviceSummary,
} from "@t3tools/contracts";
import type { DeviceHubAccess } from "@t3tools/client-runtime/device/hub-access";
import type { AtomCommandConcurrency } from "@t3tools/client-runtime/state/runtime";
import { RegistryContext } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import type { Effect } from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { useEffect } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

type Result =
  | { _tag: "Success"; value: DeviceDetail }
  | { _tag: "Failure"; cause: Cause.Cause<Error> };
const { read, action, subscribe } = vi.hoisted(() => ({
  read: vi.fn<() => Promise<Result>>(),
  action: vi.fn<() => Promise<Result>>(),
  subscribe:
    vi.fn<(_target: unknown, onChange: (app: { id: string } | null) => void) => () => void>(),
}));
// Stubs only the transport; the device atoms' real scheduler and lanes decide ordering.
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => {
  const runtime = await original();
  const Effects = await import("effect/Effect");
  const createEnvironmentRpcCommand = (
    _runtime: unknown,
    options: {
      readonly label: string;
      readonly scheduler?: {
        readonly schedule: (
          registry: AtomRegistry.AtomRegistry,
          concurrency: AtomCommandConcurrency<unknown>,
          input: unknown,
          effect: Effect<DeviceDetail, Error>,
        ) => Effect<DeviceDetail, Error>;
      };
      readonly concurrency?: AtomCommandConcurrency<unknown>;
    },
  ) => {
    const send = options.label === "environment-data:device:detail" ? read : action;
    const sent = Effects.promise(() => send()).pipe(
      Effects.flatMap((result) =>
        result._tag === "Success" ? Effects.succeed(result.value) : Effects.failCause(result.cause),
      ),
    );
    return {
      label: options.label,
      run: (registry: AtomRegistry.AtomRegistry, input: unknown) =>
        options.scheduler && options.concurrency
          ? options.scheduler.schedule(registry, options.concurrency, input, sent)
          : sent,
    };
  };
  return { ...runtime, createEnvironmentRpcCommand: createEnvironmentRpcCommand as never };
});
vi.mock(import("./deviceHubApi"), async (original) => ({
  ...(await original()),
  subscribeDeviceForeground: subscribe as never,
}));

import { deviceDetailReadAtom, deviceEnvironment } from "~/state/device";
import { useDeviceControls, type DeviceControls } from "./useDeviceControls";

const offline = Cause.fail(new Error("Device offline"));
const device: DeviceSummary = {
  hostId: "remote",
  id: "phone",
  name: "Phone",
  platform: "ios",
  version: "iOS",
  booted: true,
  physical: false,
};
const snapshot = (appearance: "light" | "dark"): Result => ({
  _tag: "Success",
  value: {
    hostId: "remote",
    deviceId: "phone",
    settings: { appearance },
    foregroundApp: null,
    readAt: "2026-09-20T00:00:00Z",
  },
});
function deferred() {
  let resolve!: (value: Result) => void;
  const promise = new Promise<Result>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
let controls: DeviceControls;
const environmentId = EnvironmentId.make("environment");
function Probe({
  visible,
  access = null,
  target = device,
}: {
  visible: boolean;
  access?: DeviceHubAccess | null;
  target?: DeviceSummary;
}) {
  const next = useDeviceControls({ environmentId, device: target, access, visible });
  useEffect(() => {
    controls = next;
  }, [next]);
  return null;
}
function setup() {
  read.mockReset();
  action.mockReset();
  subscribe.mockReset();
  subscribe.mockReturnValue(() => {});
  read.mockResolvedValue(snapshot("light"));
  // No idle TTL, as in the app: hiding the panel ends its read.
  const registry = AtomRegistry.make();
  const view = (visible: boolean) => (
    <RegistryContext.Provider value={registry}>
      <Probe visible={visible} />
    </RegistryContext.Provider>
  );
  const readAtom = deviceDetailReadAtom({ environmentId, hostId: "remote", deviceId: "phone" });
  const hide = async (screen: { rerender: (element: React.ReactElement) => Promise<unknown> }) => {
    await screen.rerender(view(false));
    await vi.waitFor(() => expect(registry.getNodes().has(readAtom)).toBe(false));
  };
  return { view, hide };
}

it("serializes rapid actions and retains confirmed settings while pending or after failure", async () => {
  const { view } = setup();
  await using _screen = await render(view(true));
  await vi.waitFor(() => expect(controls.detail?.settings.appearance).toBe("light"));
  const response = deferred();
  action.mockReturnValueOnce(response.promise);
  let pending!: Promise<boolean>;
  await act(async () => {
    pending = controls.act({ type: "setAppearance", value: "dark" });
    expect(await controls.act({ type: "setAppearance", value: "light" })).toBe(false);
  });
  expect(action).toHaveBeenCalledOnce();
  expect(controls.disabled).toBe(true);
  expect(controls.detail?.settings.appearance).toBe("light");
  await act(async () => {
    response.resolve(snapshot("dark"));
    expect(await pending).toBe(true);
  });
  expect(controls.detail?.settings.appearance).toBe("dark");
  action.mockResolvedValueOnce({ _tag: "Failure", cause: offline });
  await act(async () => {
    expect(await controls.act({ type: "setAppearance", value: "light" })).toBe(false);
  });
  expect(controls.detail?.settings.appearance).toBe("dark");
  expect(controls.error).toBe("Device offline");
  expect(controls.disabled).toBe(false);
});

it("refreshes apksim detail on state revisions and failed loadApk while preserving the error", async () => {
  setup();
  const apksimDevice: DeviceSummary = {
    hostId: APKSIM_DEVICE_HOST_ID,
    id: "apksim:run:phone-1",
    name: "Phone",
    platform: "android",
    version: "Android 17",
    booted: true,
    physical: false,
  };
  const apksimDetail = (loadedApk: string | null): Result => ({
    _tag: "Success",
    value: {
      hostId: APKSIM_DEVICE_HOST_ID,
      deviceId: apksimDevice.id,
      settings: {},
      foregroundApp: null,
      readAt: "2026-09-20T00:00:00Z",
      loadedApk,
      workspaceApks: [],
    },
  });
  const baseState: DeviceServiceState = {
    hosts: [],
    hostStatus: "ready",
    hostStatuses: {},
    devices: [apksimDevice],
    sessions: [],
    onboardingCompleted: true,
    agentAccessEnabled: true,
    hubBasePath: "/api/device-hub",
    revision: 1,
  };
  const stateAtom = Atom.make<AsyncResult.AsyncResult<DeviceServiceState>>(
    AsyncResult.success(baseState),
  );
  using _stateSpy = vi.spyOn(deviceEnvironment, "state").mockReturnValue(stateAtom);
  read.mockResolvedValueOnce(apksimDetail(null));

  const registry = AtomRegistry.make();
  await using _screen = await render(
    <RegistryContext.Provider value={registry}>
      <Probe visible target={apksimDevice} />
    </RegistryContext.Provider>,
  );
  await vi.waitFor(() => expect(controls.detail?.loadedApk).toBeNull());
  expect(read).toHaveBeenCalledTimes(1);

  // External APK load increments server revision -> detail refreshes and picks up loadedApk.
  read.mockResolvedValueOnce(apksimDetail("/repo/app-debug.apk"));
  await act(() => {
    registry.set(stateAtom, AsyncResult.success({ ...baseState, revision: 2 }));
  });
  await vi.waitFor(() => expect(controls.detail?.loadedApk).toBe("/repo/app-debug.apk"));
  expect(read).toHaveBeenCalledTimes(2);

  // Unrelated state revision while an APK remains loaded preserves a non-unloading action error.
  action.mockResolvedValueOnce({ _tag: "Failure", cause: Cause.fail(new Error("Unhandled URL")) });
  await act(async () => {
    expect(await controls.act({ type: "openUrl", url: "myapp://missing" })).toBe(false);
  });
  expect(controls.error).toBe("Unhandled URL");
  read.mockResolvedValueOnce(apksimDetail("/repo/app-debug.apk"));
  await act(() => {
    registry.set(stateAtom, AsyncResult.success({ ...baseState, revision: 3 }));
  });
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
  expect(controls.error).toBe("Unhandled URL");

  // Failed loadApk hot-swap re-reads detail (loadedApk cleared) while preserving the action error.
  const badApkError = Cause.fail(new Error("Invalid APK archive"));
  action.mockResolvedValueOnce({ _tag: "Failure", cause: badApkError });
  read.mockResolvedValueOnce(apksimDetail(null));
  await act(async () => {
    expect(await controls.act({ type: "loadApk", apkPath: "/repo/bad.apk" })).toBe(false);
  });
  expect(controls.detail?.loadedApk).toBeNull();
  expect(controls.error).toBe("Invalid APK archive");
  expect(read).toHaveBeenCalledTimes(4);

  // Marking the device booted: false during shutdown or removing it does not fire a doomed read.
  await act(() => {
    registry.set(
      stateAtom,
      AsyncResult.success({
        ...baseState,
        devices: [{ ...apksimDevice, booted: false }],
        revision: 4,
      }),
    );
  });
  await act(() => {
    registry.set(stateAtom, AsyncResult.success({ ...baseState, devices: [], revision: 5 }));
  });
  expect(read).toHaveBeenCalledTimes(4);
});
