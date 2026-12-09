import { View } from "react-native";

import { perfProbe } from "../../features/development/perf-probe-hooks";
import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { SymbolView } from "./AppSymbol";
import { Menu } from "./Menu";
import { findAppBarMenuItem, menuActionsFromAppBarItems } from "./menuActionItems";
import { Toolbar } from "./Toolbar";
import { useControlTheme } from "./useControlTheme";

import type { AppBarMenu, AppBarMenuItem } from "./AppBar.types";

function renderMenuItems(items: ReadonlyArray<AppBarMenuItem>) {
  const probe = perfProbe;
  return items.map((item) =>
    "items" in item ? (
      <Toolbar.Menu key={item.id} title={item.title} icon={item.icon} inline={item.inline}>
        {renderMenuItems(item.items)}
      </Toolbar.Menu>
    ) : (
      <Toolbar.MenuAction
        key={item.id}
        icon={item.icon}
        subtitle={item.subtitle}
        disabled={item.disabled}
        destructive={item.destructive}
        isOn={item.selected}
        onPress={
          probe
            ? () => {
                probe.menuAction();
                item.onPress();
              }
            : item.onPress
        }
      >
        {item.title}
      </Toolbar.MenuAction>
    ),
  );
}

function IosCustomHeaderMenuButton({ menu }: { readonly menu: AppBarMenu }) {
  const { themeAppearance } = useAppearancePreferences();
  const { colors } = useControlTheme();
  const dotColor =
    menu.statusDot === "active"
      ? themeAppearance === "dark"
        ? "#34d399"
        : "#059669"
      : colors["--color-icon-muted"];
  const accessibilityLabel = menu.status ? `${menu.title}, ${menu.status}` : menu.title;

  return (
    <Menu
      title={menu.status ?? menu.title}
      actions={menuActionsFromAppBarItems(menu.items)}
      onPressAction={({ nativeEvent }) => {
        const item = findAppBarMenuItem(menu.items, nativeEvent.event);
        if (item && !item.disabled) item.onPress();
      }}
    >
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        className="size-9 items-center justify-center"
      >
        <View className="relative items-center justify-center">
          {menu.customIcon ? (
            menu.customIcon({
              size: 20,
              color: colors["--color-header-foreground"],
            })
          ) : (
            <SymbolView name={menu.icon} size={20} tintColorClassName="accent-header-foreground" />
          )}
          {menu.statusDot !== undefined ? (
            <View
              style={{
                position: "absolute",
                top: -2,
                right: -3,
                width: 8,
                height: 8,
                borderRadius: 4,
                backgroundColor: dotColor,
                borderWidth: 1.5,
                borderColor: colors["--color-header"],
              }}
            />
          ) : null}
        </View>
      </View>
    </Menu>
  );
}

export function createNativeHeaderMenu(menu: AppBarMenu) {
  if (menu.customIcon !== undefined || menu.statusDot !== undefined) {
    return (
      <Toolbar.Custom key={menu.title}>
        <IosCustomHeaderMenuButton menu={menu} />
      </Toolbar.Custom>
    );
  }
  return (
    <Toolbar.Menu
      key={menu.title}
      title={menu.title}
      accessibilityLabel={menu.title}
      icon={typeof menu.icon === "string" ? menu.icon : menu.icon.ios}
      separateBackground={menu.separateBackground ?? true}
    >
      {menu.status ? <Toolbar.Label>{menu.status}</Toolbar.Label> : null}
      {renderMenuItems(menu.items)}
    </Toolbar.Menu>
  );
}
