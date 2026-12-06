import { describe, expect, it } from "vite-plus/test";
import {
  effectiveHiddenNavigationTabs,
  enabledNavigationTabs,
  moveNavigationTab,
  NAVIGATION_TAB_ORDER,
  navigationCustomizationAvailable,
  overflowNavigationTabs,
  resolveNavigationTabOrder,
  resolveSelectedNavigationTab,
  selectedNavigationTab,
  sharedSlotAbsentee,
  toggleNavigationTabVisibility,
  visibleNavigationTabs,
} from "./navigation-tab-order";

describe("navigation tab order", () => {
  it("enables customization only above four registered sections, excluding Settings", () => {
    expect(navigationCustomizationAvailable()).toBe(true);
    expect(navigationCustomizationAvailable(3)).toBe(false);
    expect(navigationCustomizationAvailable(4)).toBe(false);
    expect(navigationCustomizationAvailable(5)).toBe(true);
    expect(navigationCustomizationAvailable(6)).toBe(true);
  });

  it("fills missing sections and drops removed placeholders, duplicates, and Settings", () => {
    expect(
      resolveNavigationTabOrder(["usage", "home", "issues", "inbox", "settings", "usage", null]),
    ).toEqual(["usage", "threads", "bot", "requirements", "pullRequests"]);
    expect(resolveNavigationTabOrder()).toEqual(NAVIGATION_TAB_ORDER);
  });

  it("gives the shared slot to the open list, or else the one opened last", () => {
    expect(sharedSlotAbsentee("issues", "pullRequests")).toBe("pullRequests");
    expect(sharedSlotAbsentee("pullRequests", "issues")).toBe("issues");
    expect(sharedSlotAbsentee("threads", "issues")).toBe("pullRequests");
    expect(sharedSlotAbsentee("usage", undefined)).toBe("issues");
  });

  it("moves a section without changing the relative order of the others", () => {
    for (const tab of NAVIGATION_TAB_ORDER) {
      for (let position = 0; position < NAVIGATION_TAB_ORDER.length; position++) {
        const order = moveNavigationTab(NAVIGATION_TAB_ORDER, tab, position);
        expect(order[position]).toBe(tab);
        expect(order.filter((other) => other !== tab)).toEqual(
          NAVIGATION_TAB_ORDER.filter((other) => other !== tab),
        );
      }
    }
  });

  it("shows four primary tabs with overflow for the fifth and keeps Settings selected during editing", () => {
    expect(visibleNavigationTabs()).toEqual(["threads", "bot", "requirements", "pullRequests"]);
    expect(overflowNavigationTabs()).toEqual(["usage"]);
    expect(selectedNavigationTab(undefined, "threads", true)).toBe("settings");
    expect(selectedNavigationTab(undefined, "pullRequests", false)).toBe("pullRequests");
    expect(selectedNavigationTab(undefined, "usage", false)).toBe("settings");
    expect(selectedNavigationTab(undefined, "usage", false, [], 5)).toBe("usage");
    expect(selectedNavigationTab(undefined, "usage", false, [], 2)).toBe("settings");
  });

  it("overflows past the requested capacity so wider bars can show every tab", () => {
    expect(overflowNavigationTabs()).toEqual(["usage"]);
    expect(overflowNavigationTabs(undefined, [], 5)).toEqual([]);
    expect(visibleNavigationTabs(undefined, [], 5)).toEqual(NAVIGATION_TAB_ORDER);
    expect(selectedNavigationTab(undefined, "usage", false, [], 5)).toBe("usage");
  });

  it("hides bot when disabled and overflows usage into Settings when bot is enabled", () => {
    const withoutBot = effectiveHiddenNavigationTabs(undefined, "threads", undefined, {
      botEnabled: false,
    });
    expect(visibleNavigationTabs(undefined, withoutBot)).toEqual([
      "threads",
      "requirements",
      "pullRequests",
      "usage",
    ]);
    expect(overflowNavigationTabs(undefined, withoutBot)).toEqual([]);

    // Bot fills the fifth slot, so Usage overflows to the top of Settings instead of being
    // explicitly hidden there.
    const withBotDefault = effectiveHiddenNavigationTabs(undefined, "threads", undefined, {
      botEnabled: true,
    });
    expect(visibleNavigationTabs(undefined, withBotDefault)).toEqual([
      "threads",
      "bot",
      "requirements",
      "pullRequests",
    ]);
    expect(overflowNavigationTabs(undefined, withBotDefault)).toEqual(["usage"]);

    const withBotAllShown = effectiveHiddenNavigationTabs([], "threads", undefined, {
      botEnabled: true,
    });
    expect(visibleNavigationTabs(undefined, withBotAllShown)).toEqual([
      "threads",
      "bot",
      "requirements",
      "pullRequests",
    ]);
    expect(overflowNavigationTabs(undefined, withBotAllShown)).toEqual(["usage"]);
    expect(toggleNavigationTabVisibility(undefined, "usage")).toEqual(["usage"]);
  });

  it("removes hidden sections from navigation and restores their saved positions", () => {
    const order = moveNavigationTab(undefined, "usage", 0);
    const hidden = toggleNavigationTabVisibility([], "usage");
    expect(enabledNavigationTabs(order, hidden)).toEqual([
      "threads",
      "bot",
      "requirements",
      "pullRequests",
    ]);
    expect(toggleNavigationTabVisibility(hidden, "usage")).toEqual([]);
    expect(visibleNavigationTabs(order, [], 5)).toEqual(order);
    expect(enabledNavigationTabs(undefined, ["home", "inbox", "settings"])).toEqual(
      NAVIGATION_TAB_ORDER,
    );
  });

  it("falls back when the selected section is hidden, including when all are hidden", () => {
    expect(resolveSelectedNavigationTab(undefined, ["threads"], "threads")).toBe("bot");
    expect(resolveSelectedNavigationTab(undefined, ["threads", "bot"], "threads")).toBe(
      "requirements",
    );
    expect(resolveSelectedNavigationTab(undefined, ["threads"], "usage")).toBe("usage");
    expect(
      visibleNavigationTabs(
        undefined,
        effectiveHiddenNavigationTabs(["issues", "pullRequests"], "threads", "issues"),
      ),
    ).toEqual(["threads", "requirements", "usage"]);
    // The fork registers no Issues tab, so the shared slot cannot hide Pull requests even when a
    // saved preference still names Issues.
    expect(
      visibleNavigationTabs(undefined, effectiveHiddenNavigationTabs([], "threads", "issues")),
    ).toEqual(["threads", "requirements", "pullRequests", "usage"]);
    expect(
      visibleNavigationTabs(undefined, effectiveHiddenNavigationTabs([], "pullRequests", "issues")),
    ).toEqual(["threads", "requirements", "pullRequests", "usage"]);
  });
});
