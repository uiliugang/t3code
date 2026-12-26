import {
  APKSIM_DEVICE_HOST_ID,
  EnvironmentId,
  ThreadId,
  type DeviceDetail,
  type DeviceServiceState,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import type { RightPanelSurface } from "~/rightPanelStore";

import { act, render } from "../../../test/render";

import { DevicePanel } from "./DevicePanel";
import type { DeviceControls } from "./useDeviceControls";
import "~/index.css";

type CommandResult =
  | { _tag: "Success"; value: { hostId: string; deviceId: string } }
  | { _tag: "Failure"; cause: unknown };
const mocks = vi.hoisted(() => ({
  open: vi.fn<(request: unknown) => Promise<CommandResult>>(),
  close: vi.fn<(request: unknown) => Promise<CommandResult>>(),
  list: vi.fn<(request: unknown) => Promise<CommandResult>>(),
  shutdown: vi.fn<(request: unknown) => Promise<CommandResult>>(),
  deviceAct: vi.fn<(body: unknown) => Promise<boolean>>(),
  deviceStreamView: vi.fn<(props: { visible: boolean; viewId?: string }) => void>(),
  useDeviceControls: vi.fn<(options: unknown) => DeviceControls>(),
  openDevice: vi.fn(),
  closeSurface: vi.fn(),
  closeStoppedDevice: vi.fn(),
}));
const phone = {
  hostId: "local",
  id: "phone",
  name: "Phone",
  platform: "ios",
  version: "iOS 19",
  booted: false,
  physical: false,
} as const;
const deviceState: DeviceServiceState = {
  hosts: [
    {
      id: "local",
      kind: "local",
      label: "This Mac",
      platforms: [{ platform: "ios", available: true }],
      hubInstalled: true,
      agentDeviceInstalled: true,
    },
  ],
  hostStatus: "ready",
  hostStatuses: { local: { status: "ready" } },
  devices: [phone],
  sessions: [
    {
      threadId: ThreadId.make("thread-1"),
      hostId: "local",
      deviceId: "phone",
      platform: "ios",
      openedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  onboardingCompleted: true,
  agentAccessEnabled: true,
  hubBasePath: "/api/device-hub",
  revision: 1,
};
let currentState = deviceState;
// One probe per environment, however many views mount it; each probe sends one list.
vi.mock("~/state/device", async () => {
  const Effect = await import("effect/Effect");
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    deviceEnvironment: { list: "list", open: "open", close: "close", shutdown: "shutdown" },
    deviceHostProbeAtom: Atom.family((environmentId: string) =>
      Atom.make(() => Effect.promise(() => mocks.list({ environmentId, input: {} }))),
    ),
    NO_DEVICE_PROBE_ATOM: Atom.make(AsyncResult.initial<void, never>()),
    useDeviceState: () => ({ state: currentState, loaded: true }),
    useDeviceHubAccess: () => null,
    refreshDeviceHubAccess: () => undefined,
  };
});
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: string) =>
    command === "open"
      ? mocks.open
      : command === "close"
        ? mocks.close
        : command === "list"
          ? mocks.list
          : command === "shutdown"
            ? mocks.shutdown
            : () => Promise.resolve({ _tag: "Success", value: {} }),
}));
vi.mock("~/state/query", () => ({ formatEnvironmentQueryError: () => "Device failed" }));
vi.mock("~/rightPanelStore", () => ({
  useRightPanelStore: {
    getState: () => ({
      byThreadKey: {},
      openDevice: mocks.openDevice,
      closeSurface: mocks.closeSurface,
      closeStoppedDevice: mocks.closeStoppedDevice,
    }),
    subscribe: () => () => undefined,
  },
  rightPanelHostRef: (ref: unknown) => ref,
  startPanelOpen: () => (open: () => void) => open(),
  selectThreadRightPanelState: () => ({
    isOpen: true,
    activeSurfaceId: "device",
    surfaces: [picker],
  }),
}));
vi.mock("~/components/preview/agentOpenedPreviews", () => ({
  trackUserDeviceOpen: () => () => undefined,
}));
vi.mock("~/components/device/DeviceHostUpdates", () => ({ DeviceHostUpdates: () => null }));
vi.mock("~/components/device/DeviceStreamView", () => ({
  DeviceStreamView: ({
    visible,
    viewId,
    renderControls,
  }: {
    visible: boolean;
    viewId?: string;
    renderControls?: (view: {
      phone: boolean;
      streaming: boolean;
      phoneUnavailableReason: string | null;
      showPhone: () => void;
      showFlat: () => void;
      resetView: () => void;
      keyboard: null;
      handle: null;
    }) => ReactNode;
  }) => {
    mocks.deviceStreamView({
      visible,
      ...(viewId !== undefined ? { viewId } : {}),
    });
    return (
      <div data-testid="device-stream" data-visible={String(visible)}>
        {renderControls?.({
          phone: false,
          streaming: false,
          phoneUnavailableReason: null,
          showPhone: () => undefined,
          showFlat: () => undefined,
          resetView: () => undefined,
          keyboard: null,
          handle: null,
        })}
      </div>
    );
  },
}));
vi.mock("~/components/device/useDeviceControls", () => ({
  useDeviceControls: (options: unknown) => mocks.useDeviceControls(options),
}));
vi.mock("~/components/preview/PreviewPanelShell", () => ({
  PreviewPanelShell: ({ children }: { children: ReactNode }) => (
    <div className="flex h-full min-h-0 flex-col">{children}</div>
  ),
}));

const threadA = {
  environmentId: EnvironmentId.make("environment-a"),
  threadId: ThreadId.make("thread-1"),
};
// The panel stays mounted across both kinds of switch.
const switches = [
  ["another thread", { environmentId: threadA.environmentId, threadId: ThreadId.make("thread-2") }],
  [
    "the same thread id in another environment",
    { ...threadA, environmentId: EnvironmentId.make("environment-b") },
  ],
] as const;
const threadB = switches[0][1];
const picker: Extract<RightPanelSurface, { kind: "device" }> = { id: "device", kind: "device" };
const phoneTarget = { hostId: "local", deviceId: "phone", platform: "ios", name: "Phone" };
const opened = { _tag: "Success", value: { hostId: "local", deviceId: "phone" } } as const;
const failed = { _tag: "Failure", cause: new Error("boom") } as const;

const deferred = () => {
  let settle!: (result: CommandResult) => void;
  const promise = new Promise<CommandResult>((resolve) => (settle = resolve));
  return { promise, settle };
};

let container: HTMLDivElement;
// Fixed key and a changing threadRef, as RightPanelSurfaceContent mounts it.
const devicePanel = (threadRef: ScopedThreadRef, surface = picker) => (
  <DevicePanel
    key="device-panel"
    mode="embedded"
    threadRef={threadRef}
    surface={surface}
    visible
    onDismissSetup={() => undefined}
  />
);
const startButton = () => container.querySelector<HTMLButtonElement>('[aria-label="Start Phone"]');
const click = (button: HTMLButtonElement | null) =>
  act(async () => {
    button!.click();
  });
const errors = () => container.querySelectorAll('[role="alert"]');

function defaultControls(detail: DeviceDetail | null = null): DeviceControls {
  return {
    detail,
    pending: false,
    error: null,
    act: (body) => mocks.deviceAct(body),
    disabled: detail === null,
    foregroundApp: detail?.foregroundApp ?? null,
  };
}

function setup() {
  vi.resetAllMocks();
  mocks.list.mockResolvedValue({ _tag: "Success", value: { hostId: "local", deviceId: "" } });
  mocks.deviceAct.mockResolvedValue(true);
  mocks.useDeviceControls.mockImplementation(() => defaultControls());
  currentState = deviceState;
  container = document.createElement("div");
  container.style.width = "480px";
  container.style.height = "800px";
}

describe("DevicePanel thread switches", () => {
  it("keeps the latest pick pending across switches away and back", async () => {
    setup();
    const first = deferred();
    const second = deferred();
    const latest = deferred();
    mocks.open
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(latest.promise);
    await using screen = await render(devicePanel(threadA), { container });
    await click(startButton());
    await screen.rerender(devicePanel(threadB));
    await click(startButton());
    await screen.rerender(devicePanel(threadA));
    await click(startButton());

    await act(async () => first.settle(failed));

    expect(startButton()).toBeNull();
    expect(errors()).toHaveLength(0);
    expect(mocks.openDevice).not.toHaveBeenCalled();

    await act(async () => second.settle(opened));

    expect(startButton()).toBeNull();
    expect(mocks.openDevice.mock.calls).toEqual([[threadB, phoneTarget]]);

    await act(async () => latest.settle(opened));

    expect(startButton()?.disabled).toBe(false);
    expect(errors()).toHaveLength(0);
    expect(mocks.openDevice.mock.calls).toEqual([
      [threadB, phoneTarget],
      [threadA, phoneTarget],
    ]);
  });
});

describe("DevicePanel stopping devices", () => {
  const tablet = { ...phone, id: "tablet", name: "Tablet", booted: true } as const;
  const usbPhone = {
    ...phone,
    id: "usb",
    name: "USB Phone",
    booted: true,
    physical: true,
  } as const;
  const shutdownOf = (device: { readonly id: string }) => [
    {
      environmentId: threadA.environmentId,
      input: { hostId: "local", deviceId: device.id, platform: "ios" },
    },
  ];

  it("stops one running device, and stop all stops every running simulator", async () => {
    setup();
    const runningPhone = { ...phone, booted: true };
    currentState = { ...deviceState, devices: [runningPhone, tablet, usbPhone] };
    mocks.shutdown.mockResolvedValue(opened);
    await using screen = await render(devicePanel(threadA), { container });

    await expect
      .element(screen.getByRole("button", { name: "Stop USB Phone" }))
      .not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Stop Tablet" }).click();
    await vi.waitFor(() => expect(mocks.shutdown.mock.calls).toEqual([shutdownOf(tablet)]));

    mocks.shutdown.mockClear();
    await screen.getByRole("button", { name: "Stop all devices" }).click();
    await vi.waitFor(() =>
      expect(mocks.shutdown.mock.calls).toEqual([shutdownOf(runningPhone), shutdownOf(tablet)]),
    );
  });
});

describe("DevicePanel apksim APK launcher", () => {
  const apksimDevice = {
    hostId: APKSIM_DEVICE_HOST_ID,
    id: "apksim-default",
    name: "apksim",
    platform: "android",
    version: "Android 17",
    booted: true,
    physical: false,
  } as const;

  it("pauses streaming and disables irrelevant controls while loadedApk is null, then resumes after loadApk", async () => {
    setup();
    const workspaceApk = "/repo/app/build/outputs/apk/debug/app-debug.apk";
    currentState = {
      ...deviceState,
      supportsApksimHosts: true,
      hosts: [
        {
          id: APKSIM_DEVICE_HOST_ID,
          kind: "apksim",
          label: "apksim",
          apksimVersion: "0.4.2",
          platforms: [{ platform: "android", available: true }],
          hubInstalled: true,
          agentDeviceInstalled: true,
        },
      ],
      hostStatuses: { [APKSIM_DEVICE_HOST_ID]: { status: "ready" } },
      devices: [apksimDevice],
      sessions: [
        {
          threadId: threadA.threadId,
          hostId: APKSIM_DEVICE_HOST_ID,
          deviceId: apksimDevice.id,
          platform: "android",
          openedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    };
    let currentDetail: DeviceDetail | null = null;
    mocks.useDeviceControls.mockImplementation(() => defaultControls(currentDetail));

    const apksimSurface: Extract<RightPanelSurface, { kind: "device" }> = {
      id: "device:apksim",
      kind: "device",
      target: {
        hostId: APKSIM_DEVICE_HOST_ID,
        deviceId: apksimDevice.id,
        platform: "android",
        name: apksimDevice.name,
      },
    };
    await using screen = await render(devicePanel(threadA, apksimSurface), { container });

    expect(mocks.useDeviceControls).toHaveBeenCalledWith(
      expect.objectContaining({ visible: true }),
    );
    expect(mocks.deviceStreamView).toHaveBeenLastCalledWith(
      expect.objectContaining({ visible: false }),
    );

    currentDetail = {
      hostId: APKSIM_DEVICE_HOST_ID,
      deviceId: apksimDevice.id,
      settings: {},
      foregroundApp: null,
      readAt: "2026-01-01T00:00:00.000Z",
      loadedApk: null,
      workspaceApks: [workspaceApk],
    };
    await screen.rerender(devicePanel(threadA, apksimSurface));

    expect(mocks.deviceStreamView).toHaveBeenLastCalledWith(
      expect.objectContaining({ visible: false }),
    );
    const initialViewId = mocks.deviceStreamView.mock.lastCall?.[0]?.viewId;

    await expect.element(screen.getByText("Launch an Android APK")).toBeVisible();
    await expect.element(screen.getByText("app-debug.apk")).toBeVisible();
    expect(screen.getByText("app-debug.apk").element().getAttribute("data-privacy")).toBe(
      "project",
    );
    expect(screen.getByText(workspaceApk).element().getAttribute("data-privacy")).toBe("project");

    await expect.element(screen.getByRole("button", { name: "Rotate device" })).toBeDisabled();
    await screen.getByRole("button", { name: "More device actions" }).click();
    await expect
      .element(screen.getByRole("menuitem", { name: "Float device over chat" }))
      .toHaveAttribute("aria-disabled", "true");
    await userEvent.keyboard("{Escape}");

    await screen.getByRole("button", { name: "Device tools" }).click();
    await expect
      .element(screen.getByPlaceholder("Path to .apk, .apks, or .xapk").nth(1))
      .toBeEnabled();
    await expect.element(screen.getByPlaceholder("https://… or myapp://")).toBeDisabled();
    await expect.element(screen.getByPlaceholder("Package name to launch")).toBeDisabled();
    await expect.element(screen.getByRole("combobox", { name: "Text size" })).toBeDisabled();
    await expect.element(screen.getByRole("combobox", { name: "Orientation" })).toBeDisabled();
    await expect.element(screen.getByPlaceholder("Latitude")).toBeDisabled();
    await expect.element(screen.getByPlaceholder("App ID")).toBeDisabled();
    await expect
      .element(screen.getByRole("switch", { name: "Overlay element frames" }))
      .toBeDisabled();
    await screen.getByRole("button", { name: "Close tools" }).click();

    await screen.getByRole("button", { name: "Launch app-debug.apk" }).click();
    await vi.waitFor(() =>
      expect(mocks.deviceAct).toHaveBeenCalledWith({ type: "loadApk", apkPath: workspaceApk }),
    );

    mocks.deviceAct.mockClear();
    await userEvent.fill(screen.getByRole("textbox", { name: "APK path" }), "/tmp/custom.apk");
    await screen.getByRole("button", { name: "Launch APK" }).click();
    await vi.waitFor(() =>
      expect(mocks.deviceAct).toHaveBeenCalledWith({
        type: "loadApk",
        apkPath: "/tmp/custom.apk",
      }),
    );

    currentDetail = { ...currentDetail, loadedApk: "/tmp/custom.apk" };
    await screen.rerender(devicePanel(threadA, apksimSurface));

    await expect.element(screen.getByText("Launch an Android APK")).not.toBeInTheDocument();
    expect(mocks.deviceStreamView).toHaveBeenLastCalledWith(
      expect.objectContaining({ visible: true }),
    );
    const loadedViewId = mocks.deviceStreamView.mock.lastCall?.[0]?.viewId;
    expect(loadedViewId).not.toBe(initialViewId);
    expect(loadedViewId).toContain("/tmp/custom.apk");
    await expect.element(screen.getByRole("button", { name: "Rotate device" })).toBeEnabled();

    await screen.getByRole("button", { name: "Device tools" }).click();
    await expect.element(screen.getByText("custom.apk")).toBeVisible();
    expect(screen.getByText("custom.apk").element().getAttribute("data-privacy")).toBe("project");

    currentDetail = { ...currentDetail, loadedApk: "/tmp/other.apk" };
    await screen.rerender(devicePanel(threadA, apksimSurface));
    const switchedViewId = mocks.deviceStreamView.mock.lastCall?.[0]?.viewId;
    expect(switchedViewId).not.toBe(loadedViewId);
    expect(switchedViewId).toContain("/tmp/other.apk");
  });
});
