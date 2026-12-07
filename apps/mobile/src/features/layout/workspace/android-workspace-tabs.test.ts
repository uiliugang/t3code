import type { NavigationState } from "@react-navigation/native";
import { describe, expect, it } from "vite-plus/test";
import {
  androidWorkspaceNavigationTabs,
  androidWorkspaceTabNavigationState,
} from "./android-workspace-tabs";

const PRIMARY_TABS = ["threads", "bot", "requirements", "pullRequests", "usage"] as const;

describe("android workspace navigation tabs", () => {
  it("shows all five primary tabs in the Material bottom bar", () => {
    expect(androidWorkspaceNavigationTabs(undefined, undefined, false, false)).toEqual(
      PRIMARY_TABS,
    );
  });

  it("keeps four tabs in the One UI floating pill beside the new-thread button", () => {
    expect(androidWorkspaceNavigationTabs(undefined, undefined, false, true)).toEqual([
      "threads",
      "bot",
      "requirements",
      "pullRequests",
    ]);
  });

  it("shows every primary tab plus pinned Settings in the wide rail", () => {
    expect(androidWorkspaceNavigationTabs(undefined, undefined, true)).toEqual([
      "threads",
      "bot",
      "requirements",
      "pullRequests",
      "usage",
      "settings",
    ]);
  });

  it("leaves a disabled bot out of the Material bar and fills the slot with Usage", () => {
    expect(androidWorkspaceNavigationTabs(undefined, ["bot"], false, false)).toEqual([
      "threads",
      "requirements",
      "pullRequests",
      "usage",
    ]);
  });
});

describe("android workspace tab navigation", () => {
  const state = (routes: NavigationState["routes"]) =>
    ({
      key: "root",
      index: routes.length - 1,
      routeNames: routes.map((route) => route.name),
      routes,
      type: "stack",
      stale: false,
    }) as NavigationState;

  it("opens Bot as a full-screen page over Home", () => {
    const next = androidWorkspaceTabNavigationState(state([{ key: "home", name: "Home" }]), "bot");
    expect(next.routes.map((route) => route.name)).toEqual(["Home", "Bot"]);
    expect(next.index).toBe(1);
  });

  it("reuses the Bot screen already in the history", () => {
    const bot = { key: "bot-screen", name: "Bot" };
    const next = androidWorkspaceTabNavigationState(
      state([{ key: "home", name: "Home" }, bot]),
      "bot",
    );
    expect(next.routes[1]).toBe(bot);
  });
});
