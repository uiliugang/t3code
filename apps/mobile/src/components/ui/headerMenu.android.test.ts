import { expect, it, vi } from "vite-plus/test";
import type { AppBarAction, AppBarMenu } from "./AppBar.types";
import { createAndroidHeaderOverflow, splitAndroidHeaderControls } from "./headerMenu.android";

const file: AppBarAction = {
  accessibilityLabel: "Open files",
  icon: "folder",
  onPress: () => {},
};
const git: AppBarMenu = { title: "Git controls", icon: "ellipsis", items: [] };
const terminal: AppBarMenu = { title: "Terminal", icon: "terminal", items: [] };

it.each([
  { availableWidth: 560, titleFontSize: 18, buttonWidth: 48, actions: 1, menus: 2 },
  { availableWidth: 328, titleFontSize: 18, buttonWidth: 48, actions: 1, menus: 0 },
  { availableWidth: 236, titleFontSize: 18, buttonWidth: 48, actions: 0, menus: 0 },
  { availableWidth: 328, titleFontSize: 28, buttonWidth: 64, actions: 0, menus: 0 },
])("fits the controls in $availableWidth dp at $titleFontSize sp", (layout) => {
  const result = splitAndroidHeaderControls([file], [git, terminal], layout);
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
  });
  expect(result.overflowActions).toEqual([file, refresh]);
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
