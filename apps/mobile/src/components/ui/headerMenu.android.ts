import type { MenuAction } from "@react-native-menu/menu";
import { MEDIUM_LAYOUT_MIN_WIDTH } from "../../lib/layout";
import type { AppBarAction, AppBarMenu, AppBarMenuItem } from "./AppBar.types";
import { menuActionsFromAppBarItems } from "./menuActionItems";

function unwrapSingleOverflow(
  split: {
    readonly visibleActions: ReadonlyArray<AppBarAction>;
    readonly visibleMenus: ReadonlyArray<AppBarMenu>;
    readonly overflowActions: ReadonlyArray<AppBarAction>;
    readonly overflowMenus: ReadonlyArray<AppBarMenu>;
  },
  menus: ReadonlyArray<AppBarMenu>,
) {
  // Replacing a one-entry overflow button with the item itself uses the same single button slot.
  if (split.overflowActions.length === 1 && split.overflowMenus.length === 0) {
    const [onlyAction] = split.overflowActions;
    if (onlyAction && !onlyAction.overflowOnly) {
      return {
        visibleActions: [...split.visibleActions, onlyAction],
        visibleMenus: split.visibleMenus,
        overflowActions: [],
        overflowMenus: [],
      };
    }
  }
  if (split.overflowActions.length === 0 && split.overflowMenus.length === 1) {
    const unwrapped = split.overflowMenus[0];
    const visible = new Set([...split.visibleMenus, unwrapped]);
    return {
      visibleActions: split.visibleActions,
      // Restore the caller's order instead of appending the unwrapped menu last.
      visibleMenus: menus.filter((menu) => visible.has(menu)),
      overflowActions: [],
      overflowMenus: [],
    };
  }
  return split;
}

export function splitAndroidHeaderControls(
  actions: ReadonlyArray<AppBarAction>,
  menus: ReadonlyArray<AppBarMenu>,
  layout: {
    readonly availableWidth: number;
    readonly titleFontSize: number;
    readonly buttonWidth: number;
    readonly windowWidth: number;
  },
) {
  const { availableWidth, titleFontSize, buttonWidth } = layout;
  const compact = layout.windowWidth < MEDIUM_LAYOUT_MIN_WIDTH;
  const primaryMenus = compact ? menus.filter((menu) => menu.primaryInCompactAndroid) : [];
  if (primaryMenus.length > 0) {
    let visiblePrimaryMenus: ReadonlyArray<AppBarMenu> = primaryMenus;
    if (compact && primaryMenus.length > 1) {
      // Several primary menus still share the title's row. Keep as many leading ones as fit
      // beside a readable title, reserving one slot for the overflow button when needed.
      const overflowMenuCount = menus.filter((menu) => !primaryMenus.includes(menu)).length;
      const minimumTitleWidth = 8 * titleFontSize;
      const availableSlots = Math.max(
        0,
        Math.floor((availableWidth - minimumTitleWidth) / buttonWidth),
      );
      let keepCount = primaryMenus.length;
      while (keepCount > 1) {
        const hasOverflow =
          actions.length > 0 || overflowMenuCount > 0 || keepCount < primaryMenus.length;
        if (keepCount + (hasOverflow ? 1 : 0) <= availableSlots) break;
        keepCount -= 1;
      }
      visiblePrimaryMenus = primaryMenus.slice(0, keepCount);
    }
    return unwrapSingleOverflow(
      {
        visibleActions: [],
        visibleMenus: visiblePrimaryMenus,
        overflowActions: actions,
        overflowMenus: menus.filter((menu) => !visiblePrimaryMenus.includes(menu)),
      },
      menus,
    );
  }

  const inlineActions = actions.filter((action) => !action.overflowOnly).slice(0, 3);
  const directCount = inlineActions.length + menus.length;
  const needsOverflow = inlineActions.length < actions.length;
  const minimumTitleWidth = 8 * titleFontSize;
  // A row of three or more tools should leave more of the title readable.
  const preferredTitleWidth = directCount > 2 ? 12 * titleFontSize : minimumTitleWidth;
  const allDirectFit =
    (!needsOverflow && directCount <= 1) ||
    availableWidth >= preferredTitleWidth + (directCount + Number(needsOverflow)) * buttonWidth;
  const inlineCount = allDirectFit
    ? inlineActions.length
    : Math.max(0, Math.floor((availableWidth - minimumTitleWidth) / buttonWidth) - 1);
  const visibleActions = inlineActions.slice(0, inlineCount);
  return unwrapSingleOverflow(
    {
      visibleActions,
      visibleMenus: allDirectFit ? menus : [],
      overflowActions: actions.filter((action) => !visibleActions.includes(action)),
      overflowMenus: allDirectFit ? [] : menus,
    },
    menus,
  );
}

function menuImage(icon: AppBarAction["icon"]): string {
  return typeof icon === "string" ? icon : icon.ios;
}

export function createAndroidHeaderOverflow(
  actions: ReadonlyArray<AppBarAction>,
  menus: ReadonlyArray<AppBarMenu>,
) {
  const handlers = new Map<string, () => void>();
  const directItems = actions.map((action): MenuAction => {
    const id = JSON.stringify(["action", action.accessibilityLabel]);
    const disabled = action.disabled || action.loading;
    if (!disabled) handlers.set(id, action.onPress);
    return {
      id,
      title: action.accessibilityLabel,
      image: menuImage(action.icon),
      subtitle: action.subtitle,
      state: action.selected ? "on" : undefined,
      attributes: { disabled, destructive: action.destructive },
    };
  });
  function scopeItems(
    items: ReadonlyArray<AppBarMenuItem>,
    path: readonly string[],
  ): AppBarMenuItem[] {
    return items.map((item) => {
      const itemPath = [...path, item.id];
      const id = JSON.stringify(itemPath);
      if ("items" in item) return { ...item, id, items: scopeItems(item.items, itemPath) };
      if (!item.disabled) handlers.set(id, item.onPress);
      return { ...item, id };
    });
  }

  const menuItems = menus.map((menu): MenuAction => {
    const path = ["menu", menu.title];
    const subactions = menuActionsFromAppBarItems(scopeItems(menu.items, path));
    return {
      id: JSON.stringify(path),
      title: menu.title,
      image: menuImage(menu.icon),
      subtitle: menu.status,
      subactions,
      attributes: subactions.length === 0 ? { disabled: true } : undefined,
    };
  });
  return {
    actions: [...directItems, ...menuItems],
    select: (id: string) => handlers.get(id)?.(),
  };
}
