import { useUiTranslation } from "../../lib/useUiTranslation";
import { AppActivityIndicator } from "./AppActivityIndicator";
import { Column, Text as NativeText, RNHostView } from "@expo/ui/jetpack-compose";

import { use, useState, type ReactNode } from "react";
import { useWindowDimensions, View } from "react-native";

import type { AppSymbolName } from "./AppSymbol";
import { NativeAppBar } from "./NativeAppBar.android";
import { IconButton } from "./IconButton";
import { AndroidAnchoredMenu } from "./AndroidAnchoredMenu.android";
import { createAndroidHeaderOverflow, splitAndroidHeaderControls } from "./headerMenu.android";
import { findAppBarMenuItem, menuActionsFromAppBarItems } from "./menuActionItems";
import type { AppBarAction, AppBarMenu } from "./AppBar.types";
import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { useScaledTextRole } from "../../features/settings/appearance/useScaledTextRole";
import { useToolbarLayout } from "./useToolbarLayout";
import { useControlTheme } from "./useControlTheme";
import { useAndroidControlSizing } from "./useAndroidControlSizing";
import { RoutedFormSheetContext } from "./RoutedFormSheetContext";

// Material TopAppBar's navigation, title and actions have 4dp slot insets.
const APP_BAR_SLOT_INSETS = 16;

export function AndroidHeaderIconButton(props: {
  readonly accessibilityLabel: string;
  readonly icon: AppSymbolName;
  readonly onPress?: () => void;
  readonly disabled?: boolean;
  readonly selected?: boolean;
  readonly iconScale?: number;
}) {
  return (
    <IconButton
      {...props}
      iconScale={props.iconScale ?? 5 / 6}
      tintColorClassName="accent-header-foreground"
    />
  );
}

export function AndroidHeaderMenuButton({ menu }: { readonly menu: AppBarMenu }) {
  return (
    <AndroidAnchoredMenu
      actions={menuActionsFromAppBarItems(menu.items)}
      title={menu.status ?? menu.title}
      onPressAction={({ nativeEvent }) => {
        const item = findAppBarMenuItem(menu.items, nativeEvent.event);
        if (item && !item.disabled) item.onPress();
      }}
    >
      {(open) => (
        <AndroidHeaderIconButton accessibilityLabel={menu.title} icon={menu.icon} onPress={open} />
      )}
    </AndroidAnchoredMenu>
  );
}

export function AndroidScreenHeader(props: {
  readonly title: string;
  readonly titleContent?: ReactNode;
  readonly subtitle?: string | null;
  readonly actions?: ReadonlyArray<AppBarAction>;
  readonly menus?: ReadonlyArray<AppBarMenu>;
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
  readonly onBack?: () => void;
  readonly embedded?: boolean;
  readonly hideBottomBorder?: boolean;
}) {
  const t = useUiTranslation();

  const { colors } = useControlTheme();
  const { fontFamilies } = useAppearancePreferences();
  const titleTypography = useScaledTextRole("headline");
  const subtitleTypography = useScaledTextRole("label");
  const { scale, buttonSize } = useAndroidControlSizing();
  const { width: windowWidth, fontScale } = useWindowDimensions();
  const inFormSheet = use(RoutedFormSheetContext);
  const { paddingTop, paddingBottom } = useToolbarLayout(props.embedded || inFormSheet);
  const [headerWidth, setHeaderWidth] = useState(0);
  const [navigationWidth, setNavigationWidth] = useState<number | null>(null);
  const [trailingWidth, setTrailingWidth] = useState<number | null>(null);
  const hasNavigation = Boolean(props.onBack || props.leading);
  const availableWidth =
    headerWidth -
    (hasNavigation ? (navigationWidth ?? buttonSize) : 0) -
    (props.trailing ? (trailingWidth ?? buttonSize) : 0) -
    APP_BAR_SLOT_INSETS;
  const { visibleActions, visibleMenus, overflowActions, overflowMenus } =
    splitAndroidHeaderControls(props.actions ?? [], props.menus ?? [], {
      availableWidth,
      titleFontSize: titleTypography.fontSize * fontScale,
      buttonWidth: buttonSize,
      windowWidth,
    });
  const overflow =
    overflowActions.length > 0 || overflowMenus.length > 0
      ? createAndroidHeaderOverflow(overflowActions, overflowMenus)
      : null;

  return (
    <View
      onLayout={(event) => setHeaderWidth(event.nativeEvent.layout.width)}
      className="border-b border-header-border bg-header"
      style={{
        paddingTop,
        paddingBottom,
        borderBottomWidth: props.hideBottomBorder ? 0 : undefined,
      }}
    >
      {inFormSheet ? (
        <View
          pointerEvents="none"
          className="absolute top-1 h-1 w-8 self-center rounded-full bg-header-foreground/40"
        />
      ) : null}
      <NativeAppBar
        navigationIcon={
          hasNavigation ? (
            <View
              collapsable={false}
              className="flex-row items-center"
              onLayout={(event) => setNavigationWidth(event.nativeEvent.layout.width)}
            >
              {props.onBack ? (
                <IconButton
                  accessibilityLabel={t("Navigate up")}
                  icon="arrow.left"
                  tintColorClassName="accent-header-foreground"
                  onPress={props.onBack}
                />
              ) : null}

              {props.leading}
            </View>
          ) : undefined
        }
        title={
          props.titleContent ? (
            <RNHostView matchContents={{ vertical: true }}>
              <View collapsable={false}>{props.titleContent}</View>
            </RNHostView>
          ) : !props.subtitle ? (
            <NativeText
              color={colors["--color-header-foreground"]}
              maxLines={1}
              overflow="ellipsis"
              style={{ ...titleTypography, fontFamily: fontFamilies.semibold, fontWeight: "600" }}
            >
              {props.title}
            </NativeText>
          ) : (
            <Column horizontalAlignment="start" verticalArrangement={{ spacedBy: 4 * scale }}>
              <NativeText
                color={colors["--color-header-foreground"]}
                maxLines={1}
                overflow="ellipsis"
                style={{ ...titleTypography, fontFamily: fontFamilies.semibold, fontWeight: "600" }}
              >
                {props.title}
              </NativeText>
              <NativeText
                color={colors["--color-foreground-muted"]}
                maxLines={1}
                overflow="ellipsis"
                style={{ ...subtitleTypography, fontFamily: fontFamilies.regular }}
              >
                {props.subtitle}
              </NativeText>
            </Column>
          )
        }
        actions={
          visibleActions.length > 0 || visibleMenus.length > 0 || overflow || props.trailing ? (
            <View collapsable={false} className="flex-row items-center">
              {visibleActions.map((action) =>
                action.loading ? (
                  <View
                    key={action.accessibilityLabel}
                    accessibilityLabel={action.accessibilityLabel}
                    className="items-center justify-center"
                    style={{ width: buttonSize, height: buttonSize }}
                  >
                    <AppActivityIndicator colorClassName="accent-header-foreground" />
                  </View>
                ) : (
                  <AndroidHeaderIconButton
                    key={action.accessibilityLabel}
                    accessibilityLabel={action.accessibilityLabel}
                    disabled={action.disabled}
                    selected={action.selected}
                    icon={action.icon}
                    iconScale={action.iconScale}
                    onPress={action.onPress}
                  />
                ),
              )}
              {visibleMenus.map((menu) => (
                <AndroidHeaderMenuButton key={menu.title} menu={menu} />
              ))}
              {overflow ? (
                <AndroidAnchoredMenu
                  actions={overflow.actions}
                  onPressAction={({ nativeEvent }) => overflow.select(nativeEvent.event)}
                >
                  {(open) => (
                    <AndroidHeaderIconButton
                      accessibilityLabel={t("More actions")}
                      icon="ellipsis"
                      onPress={open}
                    />
                  )}
                </AndroidAnchoredMenu>
              ) : null}
              {props.trailing ? (
                <View
                  className="flex-row items-center"
                  onLayout={(event) => setTrailingWidth(event.nativeEvent.layout.width)}
                >
                  {props.trailing}
                </View>
              ) : null}
            </View>
          ) : undefined
        }
      />
    </View>
  );
}
