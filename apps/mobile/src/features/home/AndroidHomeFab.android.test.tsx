import { act, createElement, useContext, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { FLOATING_TABS, floatingTabsMetrics } from "../layout/workspace/floating-workspace-tabs";
import {
  androidHomeFabBottomClearance,
  resolveHomeListBottomClearance,
} from "./AndroidHomeFab.shared";

const mocks = vi.hoisted(() => ({
  floatingTabs: false,
  hasConnections: true,
  insetsBottom: 0,
  enabledTabs: ["threads", "requirements", "pullRequests", "usage"] as readonly string[],
  capturedFabSize: null as number | null,
}));

vi.mock("react-native", () => ({
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
  View: ({
    children,
    onLayout,
  }: {
    children?: ReactNode;
    onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void;
  }) => {
    if (onLayout) {
      queueMicrotask(() => onLayout({ nativeEvent: { layout: { width: 390 } } }));
    }
    return createElement("div", null, children);
  },
}));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardController: { isVisible: () => false },
  KeyboardEvents: { addListener: () => ({ remove() {} }) },
}));
vi.mock("react-native-safe-area-context", async () => {
  const React = await import("react");
  return {
    // The layout reports the content insets to descendants through this context.
    SafeAreaInsetsContext: React.createContext({ top: 0, right: 0, bottom: 0, left: 0 }),
    useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: mocks.insetsBottom, left: 0 }),
  };
});
vi.mock("../../components/ScrollComposeButton.android", () => ({
  ScrollComposeButton: ({ size }: { size: number }) => {
    mocks.capturedFabSize = size;
    return createElement("button", { "data-fab": String(size) });
  },
}));
vi.mock("../../state/workspace", () => ({
  useWorkspaceState: () => ({ state: { hasConnections: mocks.hasConnections } }),
}));
vi.mock("../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ scale: 1, fabSize: 56 }),
}));
vi.mock("../layout/workspace/WorkspaceTabsContext", async () => {
  const React = await import("react");
  const Context = React.createContext<{ readonly bottomClearance: number } | null>(null);
  return {
    WorkspaceTabsContext: Context,
    useWorkspaceTabControls: () => ({ bottomClearance: 0 }),
  };
});
vi.mock("../layout/workspace/navigation-tabs", () => ({
  useEnabledNavigationTabs: () => mocks.enabledTabs,
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ appearance: { baseFontSize: 16 } }),
  useAndroidFloatingTabs: () => mocks.floatingTabs,
}));

import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { WorkspaceTabsContext } from "../layout/workspace/WorkspaceTabsContext";
import { AndroidHomeFabLayout } from "./AndroidHomeFab.android";

function Probe({ onClearance }: { readonly onClearance: (value: number | null) => void }) {
  const ctx = useContext(WorkspaceTabsContext);
  onClearance(ctx?.bottomClearance ?? null);
  return null;
}

describe("AndroidHomeFab bottom clearance", () => {
  it("never lets a 0 workspace bottomClearance suppress fallback FAB clearance", () => {
    expect(resolveHomeListBottomClearance(0, 164)).toBe(164);
    expect(resolveHomeListBottomClearance(undefined, 164)).toBe(164);
    expect(resolveHomeListBottomClearance(88, 164)).toBe(88);
  });

  it("computes clearance for both floating tabs and standard Material nav", () => {
    expect(
      androidHomeFabBottomClearance({
        floatingTabsEnabled: true,
        showFab: true,
        safeAreaBottom: 24,
        fabBottom: 40,
        fabSize: 56,
        floatingTabsBottom: FLOATING_TABS.bottom,
        floatingTabsEdge: FLOATING_TABS.edge,
      }),
    ).toBe(24 + FLOATING_TABS.bottom + FLOATING_TABS.edge + 56);

    expect(
      androidHomeFabBottomClearance({
        floatingTabsEnabled: false,
        showFab: true,
        safeAreaBottom: 0,
        fabBottom: 16,
        fabSize: 56,
        floatingTabsBottom: FLOATING_TABS.bottom,
        floatingTabsEdge: FLOATING_TABS.edge,
      }),
    ).toBe(16 + 56 + 16);

    expect(
      androidHomeFabBottomClearance({
        floatingTabsEnabled: false,
        showFab: false,
        safeAreaBottom: 0,
        fabBottom: 16,
        fabSize: 56,
        floatingTabsBottom: FLOATING_TABS.bottom,
        floatingTabsEdge: FLOATING_TABS.edge,
      }),
    ).toBe(16);
  });

  it("provides FAB bottom clearance through WorkspaceTabsContext under standard Material nav", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.floatingTabs = false;
    mocks.hasConnections = true;
    mocks.insetsBottom = 0;
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      let capturedClearance: number | null = null;
      await act(async () => {
        root.render(
          <AndroidHomeFabLayout onStartNewTask={() => {}}>
            <Probe
              onClearance={(value) => {
                capturedClearance = value;
              }}
            />
          </AndroidHomeFabLayout>,
        );
      });
      expect(capturedClearance).toBe(16 + 56 + 16);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("sizes floating tabs for up to 4 visible tabs without reserving a 5th Settings slot", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.floatingTabs = true;
    mocks.hasConnections = true;
    mocks.insetsBottom = 20;
    mocks.enabledTabs = ["threads", "requirements", "pullRequests", "usage"];
    mocks.capturedFabSize = null;
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      let capturedClearance: number | null = null;
      await act(async () => {
        root.render(
          <AndroidHomeFabLayout onStartNewTask={() => {}}>
            <Probe
              onClearance={(value) => {
                capturedClearance = value;
              }}
            />
          </AndroidHomeFabLayout>,
        );
      });
      const expectedHeight = floatingTabsMetrics(4, 1, 56, 390).height;
      expect(mocks.capturedFabSize).toBe(expectedHeight);
      expect(capturedClearance).toBe(
        20 + FLOATING_TABS.bottom + FLOATING_TABS.edge + expectedHeight,
      );
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("hides the FAB when its workspace tab is inactive without dropping bottom clearance", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.floatingTabs = false;
    mocks.hasConnections = true;
    mocks.insetsBottom = 0;
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      let capturedClearance: number | null = null;
      await act(async () => {
        root.render(
          <NativeWorkspaceTabActivityContext value={{ active: false, isActive: () => false }}>
            <AndroidHomeFabLayout onStartNewTask={() => {}}>
              <Probe
                onClearance={(value) => {
                  capturedClearance = value;
                }}
              />
            </AndroidHomeFabLayout>
          </NativeWorkspaceTabActivityContext>,
        );
      });
      expect(container.querySelector("[data-fab]")).toBeNull();
      expect(capturedClearance).toBe(16 + 56 + 16);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
