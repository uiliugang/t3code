import { expect, it, vi } from "vite-plus/test";
import type { AppBarAction, AppBarMenu } from "./AppBar.types";
import { createAndroidHeaderOverflow, splitAndroidHeaderControls } from "./headerMenu.android";

const file: AppBarAction = {
  accessibilityLabel: "Open files",
  icon: "folder",
  onPress: () => {},
};
const git = {
  title: "Git controls",
  icon: "ellipsis",
  items: [],
  primaryInCompactAndroid: true,
} as const;
const terminal: AppBarMenu = { title: "Terminal", icon: "terminal", items: [] };

it.each([
  { availableWidth: 560, titleFontSize: 18, buttonWidth: 48, actions: 1, menus: 2 },
  { availableWidth: 328, titleFontSize: 18, buttonWidth: 48, actions: 1, menus: 0 },
  { availableWidth: 236, titleFontSize: 18, buttonWidth: 48, actions: 0, menus: 0 },
  { availableWidth: 328, titleFontSize: 28, buttonWidth: 64, actions: 0, menus: 0 },
])("fits the controls in $availableWidth dp at $titleFontSize sp", (layout) => {
  const result = splitAndroidHeaderControls([file], [git, terminal], {
    ...layout,
    windowWidth: 600,
  });
  expect(result.visibleActions).toHaveLength(layout.actions);
  expect(result.visibleMenus).toHaveLength(layout.menus);
  expect(result.overflowActions).toHaveLength(1 - layout.actions);
  expect(result.overflowMenus).toHaveLength(2 - layout.menus);
});

it("reserves room for the overflow when an action is always in its menu", () => {
  const refresh = { ...file, accessibilityLabel: "Refresh", overflowOnly: true };
  const result = splitAndroidHeaderControls([file, refresh], [], {
    availableWidth: 268,
    titleFontSize: 18,
    buttonWidth: 64,
    windowWidth: 348,
  });
  expect(result.overflowActions).toEqual([file, refresh]);
});

it.each([
  { windowWidth: 599, availableWidth: 535, titleFontSize: 18, buttonWidth: 48 },
  { windowWidth: 320, availableWidth: 240, titleFontSize: 36, buttonWidth: 64 },
])("keeps Git directly available in a $windowWidth dp window at $titleFontSize sp", (layout) => {
  expect(splitAndroidHeaderControls([file], [git, terminal], layout)).toEqual({
    visibleActions: [],
    visibleMenus: [git],
    overflowActions: [file],
    overflowMenus: [terminal],
  });
  expect(splitAndroidHeaderControls([], [git], layout)).toEqual({
    visibleActions: [],
    visibleMenus: [git],
    overflowActions: [],
    overflowMenus: [],
  });
  expect(splitAndroidHeaderControls([file], [git], layout)).toEqual({
    visibleActions: [file],
    visibleMenus: [git],
    overflowActions: [],
    overflowMenus: [],
  });
  expect(splitAndroidHeaderControls([], [git, terminal], layout)).toEqual({
    visibleActions: [],
    visibleMenus: [git, terminal],
    overflowActions: [],
    overflowMenus: [],
  });
});

it("keeps a supervised Bot menu visible alongside Git on compact Android and folds an unsupervised one into overflow", () => {
  const layout = { windowWidth: 412, availableWidth: 348, titleFontSize: 18, buttonWidth: 48 };
  const supervisedBot: AppBarMenu = {
    title: "Qixi",
    icon: "cat",
    statusDot: "active",
    primaryInCompactAndroid: true,
    items: [],
  };
  const unsupervisedBot: AppBarMenu = {
    title: "Qixi",
    icon: "cat",
    statusDot: "inactive",
    primaryInCompactAndroid: false,
    items: [],
  };

  expect(splitAndroidHeaderControls([file], [supervisedBot, git, terminal], layout)).toEqual({
    visibleActions: [],
    visibleMenus: [supervisedBot, git],
    overflowActions: [file],
    overflowMenus: [terminal],
  });
  expect(splitAndroidHeaderControls([file], [unsupervisedBot, git, terminal], layout)).toEqual({
    visibleActions: [],
    visibleMenus: [git],
    overflowActions: [file],
    overflowMenus: [unsupervisedBot, terminal],
  });
});

it("keeps a single overflowOnly action inside the overflow menu", () => {
  const refresh = { ...file, accessibilityLabel: "Refresh", overflowOnly: true };
  expect(
    splitAndroidHeaderControls([refresh], [git], {
      windowWidth: 412,
      availableWidth: 348,
      titleFontSize: 18,
      buttonWidth: 48,
    }),
  ).toEqual({
    visibleActions: [],
    visibleMenus: [git],
    overflowActions: [refresh],
    overflowMenus: [],
  });
});

it("renders a single non-compact overflow item directly when it fits the same slot", () => {
  const search = { ...file, accessibilityLabel: "Search" };
  expect(
    splitAndroidHeaderControls([file, search], [terminal], {
      windowWidth: 600,
      availableWidth: 300,
      titleFontSize: 18,
      buttonWidth: 48,
    }),
  ).toEqual({
    visibleActions: [file, search],
    visibleMenus: [terminal],
    overflowActions: [],
    overflowMenus: [],
  });
  expect(
    splitAndroidHeaderControls([file, search], [terminal], {
      windowWidth: 600,
      availableWidth: 260,
      titleFontSize: 18,
      buttonWidth: 48,
    }),
  ).toEqual({
    visibleActions: [file],
    visibleMenus: [],
    overflowActions: [search],
    overflowMenus: [terminal],
  });
});

it("keeps nested menu state and sends selection only to the matching permitted action", () => {
  const openFiles = vi.fn();
  const review = vi.fn();
  const openTerminal = vi.fn();
  const busy = vi.fn();
  const { actions, select } = createAndroidHeaderOverflow(
    [
      { ...file, selected: true, onPress: openFiles },
      { ...file, accessibilityLabel: "Busy", loading: true, onPress: busy },
    ],
    [
      {
        ...git,
        status: "Up to date",
        items: [
          {
            id: "group",
            inline: true,
            items: [
              {
                id: "open",
                title: "Review changes",
                subtitle: "No incoming changes",
                disabled: true,
                onPress: review,
              },
            ],
          },
        ],
      },
      {
        ...terminal,
        items: [
          {
            id: "open",
            title: "Current shell",
            subtitle: "Running",
            selected: true,
            onPress: openTerminal,
          },
        ],
      },
    ],
  );

  expect(actions).toMatchObject([
    { title: "Open files", image: "folder", state: "on" },
    { title: "Busy", attributes: { disabled: true } },
    {
      title: "Git controls",
      subtitle: "Up to date",
      subactions: [
        {
          title: "Review changes",
          subtitle: "No incoming changes",
          attributes: { disabled: true },
        },
      ],
    },
    {
      title: "Terminal",
      subactions: [{ title: "Current shell", subtitle: "Running", state: "on" }],
    },
  ]);
  for (const id of [
    actions[0]?.id,
    actions[1]?.id,
    ...actions.slice(2).map((menu) => menu.subactions?.[0]?.id),
  ]) {
    if (id !== undefined) select(id);
  }
  expect(openFiles).toHaveBeenCalledOnce();
  expect(openTerminal).toHaveBeenCalledOnce();
  expect(review).not.toHaveBeenCalled();
  expect(busy).not.toHaveBeenCalled();
});

it("keeps only the leading compact primary menu when two would crowd the title", () => {
  const bot: AppBarMenu = {
    title: "Qixi",
    icon: "cat",
    statusDot: "active",
    primaryInCompactAndroid: true,
    items: [],
  };
  // 240dp beside a 144dp title fits two 48dp buttons; the overflow button needs the second one.
  expect(
    splitAndroidHeaderControls([file], [bot, git, terminal], {
      windowWidth: 320,
      availableWidth: 240,
      titleFontSize: 18,
      buttonWidth: 48,
    }),
  ).toEqual({
    visibleActions: [],
    visibleMenus: [bot],
    overflowActions: [file],
    overflowMenus: [git, terminal],
  });
});

it("counts a direct action toward the overflow slot so two primary menus cannot crowd a narrow row", () => {
  const supervisedBot: AppBarMenu = {
    title: "Qixi",
    icon: "cat",
    statusDot: "active",
    primaryInCompactAndroid: true,
    items: [],
  };
  // 240dp beside a 144dp title fits two 48dp buttons; one goes to the action/overflow button.
  expect(
    splitAndroidHeaderControls([file], [supervisedBot, git], {
      windowWidth: 320,
      availableWidth: 240,
      titleFontSize: 18,
      buttonWidth: 48,
    }),
  ).toEqual({
    visibleActions: [],
    visibleMenus: [supervisedBot],
    overflowActions: [file],
    overflowMenus: [git],
  });
});

it("restores the original menu order when unwrapping a single overflow menu", () => {
  expect(
    splitAndroidHeaderControls([], [terminal, git], {
      windowWidth: 320,
      availableWidth: 240,
      titleFontSize: 18,
      buttonWidth: 48,
    }),
  ).toEqual({
    visibleActions: [],
    visibleMenus: [terminal, git],
    overflowActions: [],
    overflowMenus: [],
  });
});
