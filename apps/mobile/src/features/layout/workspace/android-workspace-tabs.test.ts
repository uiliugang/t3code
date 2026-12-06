import { describe, expect, it } from "vite-plus/test";
import { androidWorkspaceNavigationTabs } from "./android-workspace-tabs";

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
