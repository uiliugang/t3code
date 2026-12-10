import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { FLOATING_TABS } from "./floating-workspace-tabs";
import { initialWorkspaceTabsState, type WorkspaceTabsState } from "./workspace-tabs-state";

const mocks = vi.hoisted(() => ({
  floatingTabs: true,
  state: null as WorkspaceTabsState | null,
  capturedBottomClearance: null as number | null,
}));

vi.mock("@react-navigation/native", () => ({
  useNavigationState: () => null,
}));
vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 20, left: 0 }),
}));
vi.mock("../../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ fabClearance: 64, scale: 1, fabSize: 56 }),
}));
vi.mock("../../settings/appearance/AppearancePreferencesProvider", () => ({
  useAndroidFloatingTabs: () => mocks.floatingTabs,
}));
vi.mock("./navigation-tabs", () => ({
  useEnabledNavigationTabs: () => ["threads", "pullRequests", "issues"],
}));
vi.mock("../adaptive-workspace-context", () => ({
  useAdaptiveWorkspaceLayout: () => ({
    revealPrimarySidebar: vi.fn(),
    startNewTask: vi.fn(),
  }),
}));
vi.mock("./AndroidWorkspaceTabsProvider", () => ({
  useAndroidWorkspaceRoot: () => ({ settingsOpen: false }),
}));
vi.mock("./WorkspaceTabsContext", async () => {
  const React = await import("react");
  const Context = React.createContext<{ readonly bottomClearance: number } | null>(null);
  return {
    WorkspaceTabsContext: Context,
    useWorkspaceTabControls: () => ({ bottomClearance: 0 }),
    useWorkspaceTabsSelector: <A,>(select: (state: WorkspaceTabsState) => A) =>
      select(mocks.state ?? initialWorkspaceTabsState()),
  };
});
vi.mock("./WorkspaceNoTabs", () => ({ WorkspaceNoTabs: () => null }));
vi.mock("./WorkspaceTabPanes", () => ({
  WorkspaceTabPanes: ({
    selected,
    renderTab,
  }: {
    selected: string;
    renderTab: (tab: string) => ReactNode;
  }) => createElement("div", { "data-tab-panes": selected }, renderTab(selected)),
}));
vi.mock("../../home/AndroidHomeFab", () => ({
  AndroidHomeFabLayout: ({ children }: { children?: ReactNode }) =>
    createElement("div", { "data-home-fab": "true" }, children),
}));
vi.mock("./WorkspaceThreadSidebar", () => ({
  WorkspaceThreadSidebar: () => createElement("div", { "data-thread-sidebar": "true" }),
}));
vi.mock("../../../components/ui/WorkspaceAppBar.android", () => ({
  WorkspaceAppBarScope: ({ children }: { children?: ReactNode }) =>
    createElement("div", { "data-app-bar-scope": "true" }, children),
}));
vi.mock("../../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
}));
vi.mock("./ListSearchToolbar.android", () => ({ ListSearchToolbar: () => null }));
vi.mock("../../issues/IssuesScreen", () => ({ IssuesScreen: () => null }));
vi.mock("../../pull-requests/PullRequestsScreen", async () => {
  const React = await import("react");
  const { WorkspaceTabsContext } = await import("./WorkspaceTabsContext");
  return {
    PullRequestsScreen: () => {
      const ctx = React.useContext(WorkspaceTabsContext);
      mocks.capturedBottomClearance = ctx?.bottomClearance ?? null;
      return createElement("div", { "data-pr-screen": "true" });
    },
  };
});

import { AndroidWorkspaceSidebar } from "./AndroidWorkspaceSidebar.android";

it("renders no pinned top tabs and reserves floating-tab bottom clearance on Android split sidebar", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.floatingTabs = true;
  mocks.state = { ...initialWorkspaceTabsState(), selectedTab: "pullRequests" };
  mocks.capturedBottomClearance = null;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(AndroidWorkspaceSidebar)));
    // Only the pane container is rendered inside WorkspaceAppBarScope — no pinned top tab bar.
    const scope = container.querySelector('[data-app-bar-scope="true"]')!;
    expect(scope.children).toHaveLength(1);
    expect(scope.querySelector('[data-tab-panes="pullRequests"]')).not.toBeNull();
    expect(container.querySelector('[data-home-fab="true"]')).toBeNull();
    expect(mocks.capturedBottomClearance).toBe(20 + FLOATING_TABS.bottom + FLOATING_TABS.edge + 56);

    mocks.state = { ...initialWorkspaceTabsState(), selectedTab: "threads" };
    await act(async () => root.render(createElement(AndroidWorkspaceSidebar)));
    expect(container.querySelector('[data-home-fab="true"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
