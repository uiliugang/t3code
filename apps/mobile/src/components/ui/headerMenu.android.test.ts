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
  { availableWidth: 560, titleFontSize: 18, overflowWidth: 92, actions: 1, menus: 2 },
  { availableWidth: 328, titleFontSize: 18, overflowWidth: 92, actions: 1, menus: 0 },
  { availableWidth: 328, titleFontSize: 18, overflowWidth: 148, actions: 0, menus: 0 },
  { availableWidth: 260, titleFontSize: 18, overflowWidth: 92, actions: 0, menus: 0 },
  { availableWidth: 328, titleFontSize: 26, overflowWidth: 108, actions: 0, menus: 0 },
])(
  "fits actions and menus in $availableWidth dp at $titleFontSize sp with a $overflowWidth dp trigger",
  ({ availableWidth, titleFontSize, overflowWidth, actions, menus }) => {
    const result = splitAndroidHeaderControls([file], [git, terminal], {
      availableWidth,
      titleFontSize,
      buttonWidth: 48,
      overflowWidth,
    });

    expect(result.visibleActions).toEqual(actions ? [file] : []);
    expect(result.visibleMenus).toEqual(menus ? [git, terminal] : []);
    expect(result.overflowActions).toEqual(actions ? [] : [file]);
    expect(result.overflowMenus).toEqual(menus ? [] : [git, terminal]);
  },
);

it("retains an overflow-only action and budgets the actual scaled width of an inline button", () => {
  const refresh = { ...file, accessibilityLabel: "Refresh", overflowOnly: true };
  const result = splitAndroidHeaderControls([file, refresh], [], {
    availableWidth: 284,
    titleFontSize: 18,
    buttonWidth: 64,
    overflowWidth: 84,
  });

  expect(result.visibleActions).toEqual([]);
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
