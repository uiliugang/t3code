import { describe, expect, it, vi } from "vite-plus/test";
import { act, createElement, createContext, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Atom, AtomRegistry } from "effect/reactivity";
import { WorkspaceRootScreen } from "./WorkspaceRootScreen.android";
import {
  initialWorkspaceTabsState,
  workspaceTabsReducer,
  shouldRestoreNativeSearch,
  workspaceTabForNativeSlot,
  resolveWorkspaceTabOrder,
  workspaceUsesColumns,
  workspaceTabOf,
  pinnedWorkspaceTabsAtom,
  type WorkspaceTab,
  type WorkspaceTabsState,
} from "./workspace-tabs-state";

describe("workspace root navigation", () => {
  it("pairs Settings, chats and pull requests with a detail column, and keeps Usage one page", () => {
    expect(workspaceUsesColumns("bot")).toBe(false);
    expect(workspaceUsesColumns("bot", true)).toBe(true);
    expect(workspaceUsesColumns("usage")).toBe(false);
    expect(workspaceUsesColumns("requirements")).toBe(false);
    expect(workspaceUsesColumns("workflows")).toBe(false);
    expect(workspaceUsesColumns("usage", true)).toBe(true);
    expect(workspaceUsesColumns("threads")).toBe(true);
    expect(workspaceUsesColumns("pullRequests")).toBe(true);
    for (const route of ["Requirements", "WorkItems", "IssueDetail", "IssueCreate"]) {
      expect(workspaceTabOf(route)).toBe("requirements");
    }
    expect(workspaceTabOf("PullRequest")).toBe("pullRequests");
    expect(workspaceTabOf("Thread")).toBe("threads");
  });

  it("keeps the registered defaults while customization is unavailable", () => {
    expect(resolveWorkspaceTabOrder(undefined)).toEqual([
      "threads",
      "bot",
      "requirements",
      "pullRequests",
      "usage",
    ]);
    expect(resolveWorkspaceTabOrder(["home", "usage", "issues", "threads"])).toEqual(
      resolveWorkspaceTabOrder(undefined),
    );
    expect(resolveWorkspaceTabOrder(["home", "usage", "issues", "threads"], true)).toEqual([
      "usage",
      "threads",
      "bot",
      "requirements",
      "pullRequests",
    ]);
  });

  it("retains separate queries and positions across tabs, and cancels only the current search", () => {
    let state = initialWorkspaceTabsState();
    state = workspaceTabsReducer(state, { type: "scroll", tab: "threads", offset: 640 });
    state = workspaceTabsReducer(state, { type: "search" });
    state = workspaceTabsReducer(state, { type: "query", query: "keyboard" });
    state = workspaceTabsReducer(state, { type: "scroll", tab: "threads", offset: 160 });
    state = workspaceTabsReducer(state, { type: "expand" });
    state = workspaceTabsReducer(state, { type: "select", tab: "pullRequests" });
    expect(state.tabs.pullRequests.query).toBe("");
    state = workspaceTabsReducer(state, { type: "scroll", tab: "pullRequests", offset: 240 });
    state = workspaceTabsReducer(state, { type: "search" });
    state = workspaceTabsReducer(state, { type: "query", query: "navigation" });
    state = workspaceTabsReducer(state, { type: "select", tab: "threads" });
    expect(state.tabs.threads).toMatchObject({
      query: "keyboard",
      scrollOffset: 160,
      searchMode: "expanded",
    });
    state = workspaceTabsReducer(state, { type: "cancel" });
    expect(state.tabs.threads).toMatchObject({
      query: "",
      scrollOffset: 640,
      searchMode: "resting",
    });
    expect(state.tabs.pullRequests).toMatchObject({
      query: "navigation",
      scrollOffset: 240,
      searchMode: "active",
    });
  });

  it("clear keeps search active without losing the position cancel restores", () => {
    let state = initialWorkspaceTabsState();
    state = workspaceTabsReducer(state, { type: "scroll", tab: "threads", offset: 500 });
    state = workspaceTabsReducer(state, { type: "search" });
    state = workspaceTabsReducer(state, { type: "query", query: "diff" });
    state = workspaceTabsReducer(state, { type: "scroll", tab: "threads", offset: 80 });
    state = workspaceTabsReducer(state, { type: "query", query: "" });
    state = workspaceTabsReducer(state, { type: "search" });
    expect(state.tabs.threads).toMatchObject({
      query: "",
      searchMode: "active",
      searchEntryOffset: 500,
    });
    expect(workspaceTabsReducer(state, { type: "cancel" }).tabs.threads.scrollOffset).toBe(500);
  });

  it("keeps the Settings search apart from the tab Settings opened over", () => {
    let state = workspaceTabsReducer(initialWorkspaceTabsState(), {
      type: "query",
      query: "diff",
      tab: "threads",
    });
    state = workspaceTabsReducer(state, { type: "search", tab: "settings" });
    state = workspaceTabsReducer(state, { type: "query", query: "theme", tab: "settings" });
    expect(state.tabs.settings).toMatchObject({ query: "theme", searchMode: "active" });
    state = workspaceTabsReducer(state, { type: "cancel", tab: "settings" });
    expect(state.tabs.settings).toMatchObject({ query: "", searchMode: "resting" });
    expect(state.tabs.threads.query).toBe("diff");
  });

  it("applying an empty-query view resets the position that search cancellation restores", () => {
    let state = initialWorkspaceTabsState();
    state = workspaceTabsReducer(state, { type: "scroll", tab: "pullRequests", offset: 640 });
    state = workspaceTabsReducer(state, { type: "search", tab: "pullRequests" });
    state = workspaceTabsReducer(state, { type: "query", tab: "pullRequests", query: "old query" });
    state = workspaceTabsReducer(state, { type: "scroll", tab: "pullRequests", offset: 80 });
    state = workspaceTabsReducer(state, { type: "cancel", tab: "pullRequests", scrollToTop: true });
    expect(state.tabs.pullRequests).toEqual({
      query: "",
      searchMode: "resting",
      scrollOffset: 0,
      searchEntryOffset: 0,
    });
  });

  it("a late native blur cannot reopen a cancelled search", () => {
    let state = workspaceTabsReducer(initialWorkspaceTabsState(), { type: "search" });
    state = workspaceTabsReducer(state, { type: "cancel" });
    expect(workspaceTabsReducer(state, { type: "expand" })).toBe(state);
  });

  it("a blur from the previous native tab cannot open search in the selected tab", () => {
    let state = workspaceTabsReducer(initialWorkspaceTabsState(), { type: "search" });
    state = workspaceTabsReducer(state, { type: "query", query: "keyboard" });
    state = workspaceTabsReducer(state, { type: "select", tab: "pullRequests" });
    state = workspaceTabsReducer(state, { type: "expand", tab: "threads" });
    expect(state.tabs.threads).toMatchObject({ query: "keyboard", searchMode: "expanded" });
    expect(state.tabs.pullRequests.searchMode).toBe("resting");
    expect(workspaceTabsReducer(state, { type: "select", tab: "pullRequests" })).toBe(state);
  });

  it("keeps an empty search closed after iOS closes it with only a blur", () => {
    const opened = workspaceTabsReducer(initialWorkspaceTabsState(), { type: "search" });
    const closed = workspaceTabsReducer(opened, { type: "expand" });
    const filtered = workspaceTabsReducer(closed, { type: "query", query: "skia" });

    expect(shouldRestoreNativeSearch(closed.tabs.threads, false)).toBe(false);
    expect(shouldRestoreNativeSearch(closed.tabs.threads, true)).toBe(true);
    expect(shouldRestoreNativeSearch(filtered.tabs.threads, false)).toBe(true);
    expect(shouldRestoreNativeSearch(opened.tabs.threads, false)).toBe(true);
    expect(shouldRestoreNativeSearch(initialWorkspaceTabsState().tabs.threads, true)).toBe(false);
  });

  it("returns from Usage without losing list state", () => {
    let state = workspaceTabsReducer(initialWorkspaceTabsState(), {
      type: "query",
      query: "retained",
      tab: "threads",
    });
    for (const tab of ["usage", "requirements"] as const) {
      state = workspaceTabsReducer(state, { type: "select", tab });
      expect(state.selectedTab).toBe(tab);
      expect(workspaceTabsReducer(state, { type: "search" })).toBe(state);
    }
    state = workspaceTabsReducer(state, { type: "select", tab: "threads" });
    expect(state.tabs.threads.query).toBe("retained");
  });
  it("a retained slot keeps its own tab after the user switches away, with live search state", () => {
    const registry = AtomRegistry.make();
    const base = Atom.make(initialWorkspaceTabsState());
    const threadsSlot = pinnedWorkspaceTabsAtom(base, "threads");
    using _mount = { [Symbol.dispose]: registry.mount(threadsSlot) };
    let state = workspaceTabsReducer(registry.get(base), { type: "select", tab: "issues" });
    state = workspaceTabsReducer(state, { type: "query", query: "crash", tab: "threads" });
    registry.set(base, state);
    expect(registry.get(threadsSlot).selectedTab).toBe("threads");
    expect(registry.get(threadsSlot).tabs.threads.query).toBe("crash");
  });

  it("opens Settings on native reselection instead of selecting its overflow section", () => {
    const order = ["threads", "pullRequests", "usage"] as const;
    expect(workspaceTabForNativeSlot(order, "settings")).toBe("settings");
    expect(workspaceTabForNativeSlot(order, "first")).toBe("threads");
    expect(workspaceTabForNativeSlot(order, "third")).toBe("usage");
    expect(workspaceTabForNativeSlot(order, "removed")).toBeNull();
  });
});

vi.mock("../../../lib/useUiTranslation", () => ({
  useUiTranslation: () => (message: string) => message,
}));

const mocks = vi.hoisted(() => ({
  split: false,
  floating: false,
  state: undefined as WorkspaceTabsState | undefined,
  openWorkspaceTab: (_tab: string) => {},
  backListeners: new Set<() => boolean>(),
}));

vi.mock("../../settings/appearance/AppearancePreferencesProvider", () => ({
  useAndroidFloatingTabs: () => mocks.floating,
}));
vi.mock("react-native", () => ({
  BackHandler: {
    addEventListener: (_event: string, listener: () => boolean) => {
      mocks.backListeners.add(listener);
      return { remove: () => mocks.backListeners.delete(listener) };
    },
  },
  Keyboard: { dismiss: () => undefined },
  StyleSheet: { absoluteFill: {}, create: <T>(styles: T) => styles },
  useWindowDimensions: () => ({ width: 400, height: 800 }),
  View: ({ children }: { children: ReactNode }) => createElement("div", null, children),
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaInsetsContext: createContext({ top: 0, right: 0, bottom: 24, left: 0 }),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 24, left: 0 }),
}));
vi.mock("../AdaptiveWorkspaceLayout", () => ({
  useAdaptiveWorkspaceLayout: () => ({
    layout: { usesSplitView: mocks.split },
    startNewTask: () => undefined,
  }),
}));
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => true }));
vi.mock("../adaptive-workspace-context", () => ({
  useAdaptiveWorkspaceLayout: () => ({ openWorkspaceTab: mocks.openWorkspaceTab }),
}));
vi.mock("./navigation-tabs", () => ({
  useEnabledNavigationTabs: () => ["threads", "pullRequests", "usage"],
}));
vi.mock("./WorkspaceTabsContext", () => ({
  WorkspaceTabsContext: createContext(null),
  useWorkspaceTabs: () => ({ state: mocks.state, dispatch: () => undefined }),
  useWorkspaceTabControls: () => ({ dispatch: () => undefined }),
  useWorkspaceTabsSelector: <A>(select: (state: WorkspaceTabsState) => A) =>
    mocks.state ? select(mocks.state) : undefined,
}));
vi.mock("./WorkspaceExtraTab", () => ({
  WorkspaceExtraTab: function UsageProbe() {
    const [tab, setTab] = useState("Limits");
    return createElement("button", { onClick: () => setTab("Usage") }, tab);
  },
}));
vi.mock("../../../native/StackHeader", () => ({ NativeStackScreenOptions: () => null }));
vi.mock("../../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../WorkspaceEmptyDetail", () => ({ WorkspaceEmptyDetail: () => null }));
vi.mock("../../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: { children: ReactNode }) => createElement("div", null, children),
}));
vi.mock("../../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ fabClearance: 64, scale: 1, fabSize: 56 }),
}));
vi.mock("../../home/HomeRouteScreen", () => ({ HomeRouteScreen: () => null }));
vi.mock("../../pull-requests/PullRequestFilterMenuContext", () => ({
  PullRequestFilterMenuProvider: ({ children }: { children: ReactNode }) =>
    createElement("div", null, children),
}));
vi.mock("../../pull-requests/PullRequestsScreen", () => ({ PullRequestsScreen: () => null }));
vi.mock("../../issues/IssuesScreen", () => ({ IssuesScreen: () => null }));
vi.mock("./ListSearchToolbar.android", () => ({ ListSearchToolbar: () => null }));
vi.mock("./AndroidWorkspaceNavigation", () => ({
  AndroidWorkspaceNavigation: () => null,
  FloatingWorkspaceTabs: () => null,
}));
vi.mock("./WorkspaceNoTabs", () => ({ WorkspaceNoTabs: () => null }));
vi.mock("../../../components/ui/Pane", () => ({ usePaneRole: () => "screen" }));
vi.mock("./AndroidWorkspaceSidebar.android", () => ({ AndroidWorkspaceSidebar: () => null }));
vi.mock("../../../components/ui/WorkspaceAppBar.android", () => ({
  WorkspaceAppBarScope: ({ children }: { children: ReactNode }) => children,
}));

function setup(split: boolean, floating: boolean, state = selected("usage")) {
  mocks.split = split;
  mocks.floating = floating;
  mocks.state = state;
  mocks.openWorkspaceTab = () => undefined;
  mocks.backListeners.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return { [Symbol.dispose]: () => vi.unstubAllGlobals() };
}

function selected(tab: WorkspaceTab) {
  return workspaceTabsReducer(initialWorkspaceTabsState(), { type: "select", tab });
}

/** Android calls the newest listener first and stops at the first that handles Back. */
function pressBack() {
  return [...mocks.backListeners].reverse().some((listener) => listener());
}

it("Back from the Pulls tab returns to Threads instead of leaving the app", async () => {
  using _actEnvironment = setup(false, false, selected("pullRequests"));
  const opened: string[] = [];
  mocks.openWorkspaceTab = (tab) => opened.push(tab);
  const root = createRoot(document.createElement("div"));
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  await act(async () => root.render(createElement(WorkspaceRootScreen)));

  expect(pressBack()).toBe(true);
  expect(opened).toEqual(["threads"]);
  mocks.state = selected("requirements");
  await act(async () => root.render(createElement(WorkspaceRootScreen)));
  expect(pressBack()).toBe(false);
});
