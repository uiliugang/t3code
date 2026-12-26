import type { NavigationState } from "@react-navigation/native";
import { androidWorkspaceNavigationState } from "../../../lib/android-workspace-navigation";
import {
  isSettingsRoute,
  settingsNavigationState,
  settingsOpenIn,
} from "../../settings/settings-navigation";
import { visibleNavigationTabs } from "./navigation-tab-order";
import type { WorkspaceTab } from "./workspace-tabs-state";
import { rememberedSettingsPage, workspaceSelectionsIn } from "./workspace-tab-navigation";

/** Settings joins the list tabs in the wide Android navigation rail. */
export type AndroidWorkspaceNavigationTab = WorkspaceTab | "settings";

const WORKSPACE_ROUTES = new Set(["Home", "Thread", "Bot", "PullRequest", "Issue", "Skills"]);

/**
 * Wide rails keep Settings pinned at the end. The Material bottom bar fits five destinations, so
 * it shows every primary tab (Settings lives in the top-right menu). One UI's floating pill keeps
 * four tabs because its separate new-thread button takes the remaining width.
 */
export function androidWorkspaceNavigationTabs(
  order: readonly unknown[] | undefined,
  hidden: readonly unknown[] | undefined,
  rail: boolean,
  floating = false,
): readonly AndroidWorkspaceNavigationTab[] {
  if (rail) return [...visibleNavigationTabs(order, hidden, 5), "settings"];
  return visibleNavigationTabs(order, hidden, floating ? 4 : 5);
}

/** Clear native selection when the active destination (such as Settings) is not in the bar. */
export function androidWorkspaceSelectedTab(
  tabs: readonly AndroidWorkspaceNavigationTab[],
  selected: AndroidWorkspaceNavigationTab,
): AndroidWorkspaceNavigationTab | "" {
  return tabs.includes(selected) ? selected : "";
}

/** The Settings tab resets over Home alone so stale chat and PR history is dropped. */
export function androidWorkspaceTabNavigationState(
  state: NavigationState,
  tab: AndroidWorkspaceNavigationTab,
  columns = false,
) {
  const home = androidWorkspaceNavigationState(state);
  if (tab === "bot") {
    const existingBot = state.routes.find((route) => route.name === "Bot");
    return {
      ...home,
      index: 1,
      routes: [...home.routes, existingBot ?? { key: "Bot-workspace", name: "Bot" }],
    };
  }
  if (tab !== "settings") return home;
  const page = columns
    ? rememberedSettingsPage(workspaceSelectionsIn(state.routes, {}))
    : undefined;
  const current = state.routes.find((route) => route.name === page);
  return settingsNavigationState(state, page, current?.params);
}

/** Settings stays selected while one of its pages is the topmost workspace route. */
export function androidWorkspaceSettingsOpen(state: NavigationState): boolean {
  return settingsOpenIn(
    state.routes
      .slice(0, state.index + 1)
      .filter((route) => WORKSPACE_ROUTES.has(route.name) || isSettingsRoute(route.name)),
  );
}
