import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  platform: process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios",
  usesSplitView: false,
  route: { key: "settings-1", name: "Settings" },
  routes: [
    { key: "home-1", name: "Home" },
    { key: "settings-1", name: "Settings" },
  ] as readonly { key: string; name: string }[],
  goBack: vi.fn(),
  resetAndroidWorkspace: vi.fn(),
  hardwareBackActive: false,
  hardwareBackHandler: null as (() => boolean) | null,
}));

vi.mock("react-native", () => ({
  Platform: { OS: mocks.platform },
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({
    getState: () => ({ routes: mocks.routes }),
    goBack: mocks.goBack,
  }),
  useRoute: () => mocks.route,
}));
vi.mock("../../lib/android-workspace-navigation", () => ({
  resetAndroidWorkspace: mocks.resetAndroidWorkspace,
}));
vi.mock("../../lib/backHandler", () => ({
  useHardwareBack: (active: boolean, onBack: () => boolean) => {
    mocks.hardwareBackActive = active;
    mocks.hardwareBackHandler = onBack;
  },
}));
vi.mock("../layout/adaptive-workspace-context", () => ({
  useAdaptiveWorkspaceLayout: () => ({
    layout: { usesSplitView: mocks.usesSplitView },
  }),
}));

import { resolveSettingsPageBackMode, useSettingsPageBack } from "./useSettingsPageBack";

function Probe({
  onBackChange,
}: {
  readonly onBackChange: (back: (() => void) | undefined) => void;
}) {
  const back = useSettingsPageBack();
  onBackChange(back);
  return null;
}

describe("useSettingsPageBack", () => {
  beforeEach(() => {
    mocks.usesSplitView = false;
    mocks.route = { key: "settings-1", name: "Settings" };
    mocks.routes = [
      { key: "home-1", name: "Home" },
      { key: "settings-1", name: "Settings" },
    ];
    mocks.goBack.mockReset();
    mocks.resetAndroidWorkspace.mockReset();
    mocks.hardwareBackActive = false;
    mocks.hardwareBackHandler = null;
  });

  it("classifies compact root, split column root, and nested pages by platform and layout", () => {
    expect(
      resolveSettingsPageBackMode({
        platform: "android",
        usesSplitView: false,
        routeName: "Settings",
        belowName: "Home",
      }),
    ).toBe("compact-root");
    expect(
      resolveSettingsPageBackMode({
        platform: "android",
        usesSplitView: false,
        routeName: "Settings",
        belowName: undefined,
      }),
    ).toBe("compact-root");
    expect(
      resolveSettingsPageBackMode({
        platform: "android",
        usesSplitView: true,
        routeName: "SettingsEnvironments",
        belowName: "Settings",
      }),
    ).toBe("column-root");
    expect(
      resolveSettingsPageBackMode({
        platform: "android",
        usesSplitView: false,
        routeName: "SettingsEnvironments",
        belowName: "Settings",
      }),
    ).toBe("page");
    expect(
      resolveSettingsPageBackMode({
        platform: "ios",
        usesSplitView: false,
        routeName: "Settings",
        belowName: undefined,
      }),
    ).toBe("page");
  });

  it("handles compact Settings back when Home is below it", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    let returnedBack: (() => void) | undefined;
    try {
      act(() =>
        root.render(
          <Probe
            onBackChange={(back) => {
              returnedBack = back;
            }}
          />,
        ),
      );
      expect(returnedBack).toBeTypeOf("function");
      expect(mocks.hardwareBackActive).toBe(mocks.platform === "android");

      returnedBack!();
      expect(mocks.goBack).toHaveBeenCalledOnce();
      expect(mocks.resetAndroidWorkspace).not.toHaveBeenCalled();

      if (mocks.platform === "android") {
        expect(mocks.hardwareBackHandler?.()).toBe(true);
        expect(mocks.goBack).toHaveBeenCalledTimes(2);
      }
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("resets to Home on compact Android Settings when opened without a route underneath", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.routes = [{ key: "settings-1", name: "Settings" }];
    const container = document.createElement("div");
    const root = createRoot(container);
    let returnedBack: (() => void) | undefined;
    try {
      act(() =>
        root.render(
          <Probe
            onBackChange={(back) => {
              returnedBack = back;
            }}
          />,
        ),
      );
      expect(returnedBack).toBeTypeOf("function");
      expect(mocks.hardwareBackActive).toBe(mocks.platform === "android");

      returnedBack!();
      if (mocks.platform === "android") {
        expect(mocks.resetAndroidWorkspace).toHaveBeenCalledOnce();
        expect(mocks.goBack).not.toHaveBeenCalled();
        expect(mocks.hardwareBackHandler?.()).toBe(true);
        expect(mocks.resetAndroidWorkspace).toHaveBeenCalledTimes(2);
      } else {
        expect(mocks.goBack).toHaveBeenCalledOnce();
        expect(mocks.resetAndroidWorkspace).not.toHaveBeenCalled();
      }
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("hides back and resets workspace for the first detail page in wide Android split view", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.usesSplitView = true;
    mocks.route = { key: "env-1", name: "SettingsEnvironments" };
    mocks.routes = [
      { key: "home-1", name: "Home" },
      { key: "settings-1", name: "Settings" },
      { key: "env-1", name: "SettingsEnvironments" },
    ];
    const container = document.createElement("div");
    const root = createRoot(container);
    let returnedBack: (() => void) | undefined;
    try {
      act(() =>
        root.render(
          <Probe
            onBackChange={(back) => {
              returnedBack = back;
            }}
          />,
        ),
      );
      if (mocks.platform === "android") {
        expect(returnedBack).toBeUndefined();
        expect(mocks.hardwareBackActive).toBe(true);
        expect(mocks.hardwareBackHandler?.()).toBe(true);
        expect(mocks.resetAndroidWorkspace).toHaveBeenCalledOnce();
      } else {
        expect(returnedBack).toBeTypeOf("function");
        expect(mocks.hardwareBackActive).toBe(false);
      }
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
