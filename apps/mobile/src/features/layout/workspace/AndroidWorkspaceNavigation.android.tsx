import { NAVIGATION_TAB_LABELS, selectedNavigationTab } from "./navigation-tab-order";
import { msg, part, plural, useGT, useMessages } from "gt-react-native";
import { CommonActions, useNavigation } from "@react-navigation/native";
import { useEffect, useEffectEvent, useState } from "react";
import {
  BackHandler,
  Keyboard,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../../components/ui/AppSymbol";
import { useAndroidControlSizing } from "../../../components/ui/useAndroidControlSizing";
import { useToolbarLayout } from "../../../components/ui/useToolbarLayout";
import { rootNavigationRef } from "../../../lib/rootNavigation";
import { useUiTranslation } from "../../../lib/useUiTranslation";
import { useWorkspaceConnectionState } from "../../../state/workspace";
import { androidWorkspaceNavigationColors } from "./workspace-navigation-colors";
import {
  androidWorkspaceNavigationTabs,
  androidWorkspaceSelectedTab,
  androidWorkspaceTabNavigationState,
  type AndroidWorkspaceNavigationTab,
} from "./android-workspace-tabs";
import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";
import { useSoftKeyboardShowing } from "../../keyboard/useSoftKeyboardShowing";
import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import { useAndroidWorkspaceRoot } from "./AndroidWorkspaceTabsProvider";
import {
  NAVIGATION_TAB_ICONS,
  useNavigationTabOrder,
  useHiddenNavigationTabs,
} from "./navigation-tabs";
import {
  useActiveBotName,
  useActiveBotPendingCount,
  useActiveBotPetStyle,
} from "../../../state/bot";
import { BotPetIcon } from "../../bot/BotPetIcon";
import { formatBotTabBadgeCount } from "../../bot/bot.logic";
import { useWorkspaceTabs } from "./WorkspaceTabsContext";
import {
  FLOATING_TABS,
  floatingTabsBarWidth,
  floatingTabsMetrics,
  floatingTabsPositionStyle,
} from "./floating-workspace-tabs";

// Material 3 compact rail dimensions matching Android adaptive workspace layout.
export const ANDROID_WORKSPACE_RAIL_WIDTH = 72;
const EXPANDED_RAIL_WIDTH = 240;
const RAIL_INSET = 12;
const RAIL_ITEM_HEIGHT = 48;
const RAIL_FAB_SIZE = 48;
const RAIL_ICON_SIZE = 24;

// WeChat-style coral-red notification badge perched at the top-right corner of the Bot pet icon.
const BOT_TAB_BADGE_BG = "#FA5151";

const ANDROID_TAB_SYMBOLS: Readonly<Record<AndroidWorkspaceNavigationTab, AppSymbolName>> = {
  ...NAVIGATION_TAB_ICONS,
  settings: "gearshape",
};

const ANDROID_TAB_SELECTED_SYMBOLS: Readonly<
  Partial<Record<AndroidWorkspaceNavigationTab, AppSymbolName>>
> = {
  threads: "text.bubble.fill",
  requirements: "list.clipboard.fill",
  pullRequests: "arrow.triangle.pull.fill",
  workbench: "square.grid.2x2.fill",
};

const TAB_TITLES = {
  ...NAVIGATION_TAB_LABELS,
  requirements: msg({
    context: "compact bottom navigation tab for the board",
  })`Board`,
  pullRequests: msg({
    context: "compact bottom navigation tab for pull requests",
  })`PR`,
  workbench: NAVIGATION_TAB_LABELS.workbench,
  settings: msg`Settings`,
};

function BotTabCornerBadge({
  text,
  ringColor,
}: {
  readonly text: string;
  readonly ringColor: string;
}) {
  const multiChar = text.length > 1;
  return (
    <View
      pointerEvents="none"
      style={{
        position: "absolute",
        top: -5,
        right: multiChar ? -12 : -8,
        minWidth: 18,
        height: 18,
        borderRadius: 9,
        paddingHorizontal: multiChar ? 4.5 : 0,
        backgroundColor: BOT_TAB_BADGE_BG,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1.5,
        borderColor: ringColor,
      }}
    >
      <Text
        allowFontScaling={false}
        style={{
          color: "#FFFFFF",
          fontSize: 10.5,
          lineHeight: 13,
          fontWeight: "600",
          fontVariant: ["tabular-nums"],
        }}
      >
        {text}
      </Text>
    </View>
  );
}

export function AndroidWorkspaceNavigation(props: {
  readonly onNewThread: () => void;
  readonly rail?: boolean;
  readonly floating?: boolean;
  readonly fillWidth?: boolean;
  readonly paneWidth?: number;
  readonly sidebar?: boolean;
  readonly onSelect?: () => void;
  /** The rail needs the whole workspace while it widens over the list. */
  readonly onOverlayChange?: (overlay: boolean) => void;
}) {
  const t = useUiTranslation();
  const workspace = useWorkspaceTabs()!;
  const gt = useGT();
  const m = useMessages();
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  const botName = useActiveBotName();
  const botPetStyle = useActiveBotPetStyle();
  const botPendingCount = useActiveBotPendingCount();
  const botBadgeText = formatBotTabBadgeCount(botPendingCount);
  const botAccessibilityLabel =
    botPendingCount > 0
      ? gt`${plural(
          { count: botPendingCount },
          {
            one: part`${{ name: botName }}, ${{ count: botPendingCount }} needs your call`,
            other: part`${{ name: botName }}, ${{ count: botPendingCount }} need your call`,
          },
        )}`
      : botName;
  const root = useAndroidWorkspaceRoot();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const toolbar = useToolbarLayout();
  const connectionState = useWorkspaceConnectionState();
  const keyboardVisible = useSoftKeyboardShowing();
  const { layout } = useAdaptiveWorkspaceLayout();
  const { themeAppearance, themeVariables: colors } = useAppearancePreferences();
  const { scale, fabSize } = useAndroidControlSizing();
  const window = useWindowDimensions();
  const rail = Boolean(props.rail);
  const floating = !rail && Boolean(props.floating);
  const [railExpanded, setRailExpanded] = useState(false);
  const notifyOverlayChange = useEffectEvent((overlay: boolean) => {
    props.onOverlayChange?.(overlay);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- widens the host rail container while expanded and collapses on Android Back
  useEffect(() => {
    if (!rail) return;
    notifyOverlayChange(railExpanded);
    if (!railExpanded) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      setRailExpanded(false);
      return true;
    });
    return () => subscription.remove();
  }, [rail, railExpanded]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases host rail overlay if the rail unmounts while expanded (e.g. fold transition)
  useEffect(
    () => () => {
      if (rail) notifyOverlayChange(false);
    },
    [rail],
  );
  const tabs = androidWorkspaceNavigationTabs(order, hidden, rail, floating);
  const { containerColor, indicatorColor, selectedColor, unselectedColor } =
    androidWorkspaceNavigationColors(colors, rail, floating);
  const rootTopRouteName = root?.topRouteName;
  // The Bot page is a full-screen route, so the rail highlights it while it is on top.
  const selectedTab = androidWorkspaceSelectedTab(
    tabs,
    rail && rootTopRouteName === "Bot"
      ? "bot"
      : selectedNavigationTab(
          order,
          workspace.state.selectedTab,
          root?.settingsOpen ?? false,
          hidden,
          5,
        ),
  );
  // New thread lives in the top bar (and split rail), so the floating pill stays centered with all 5 tabs.
  const showsCompose = false;
  // FloatingWorkspaceTabs clears both safe-area edges when centered over the full window.
  const rightInset = floating && props.paneWidth === undefined ? insets.right : 0;
  const barWidth = floatingTabsBarWidth(props.paneWidth ?? window.width, insets.left, rightInset);
  const metrics = floatingTabsMetrics(tabs.length, scale, fabSize, barWidth, props.fillWidth);
  if (!rail && keyboardVisible) return null;

  const handleSelectTab = (tab: AndroidWorkspaceNavigationTab) => {
    Keyboard.dismiss();
    // Every primary tab (including Bot and Workbench) switches cleanly inside Home.
    if (tab !== "settings") workspace.dispatch({ type: "select", tab });
    // Reset the root stack even when a nested settings navigator has focus.
    // The provider renders inside the root stack's layout, so the container's root state is
    // that stack's current state.
    const rootState = rootNavigationRef.isReady() ? rootNavigationRef.getRootState() : undefined;
    // Between tabs over Home alone the reset changes nothing, but its new state object
    // still re-renders every screen that reads focus.
    const alreadyHome =
      tab !== "settings" && rootState?.routes.length === 1 && rootState.routes[0]?.name === "Home";
    if (root && rootState && !alreadyHome) {
      navigation.dispatch({
        ...CommonActions.reset(
          androidWorkspaceTabNavigationState(rootState, tab, layout.usesSplitView),
        ),
        target: root.key,
      });
    }
    props.onSelect?.();
  };

  if (rail) {
    const expanded = railExpanded;
    const railWidth = expanded ? EXPANDED_RAIL_WIDTH : ANDROID_WORKSPACE_RAIL_WIDTH;
    const itemWidth = expanded ? EXPANDED_RAIL_WIDTH - RAIL_INSET * 2 : RAIL_ITEM_HEIGHT;
    const fabWidth = expanded ? EXPANDED_RAIL_WIDTH - RAIL_INSET * 2 : RAIL_FAB_SIZE;
    return (
      <View style={{ flex: 1 }}>
        {expanded ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("Close navigation rail")}
            onPress={() => setRailExpanded(false)}
            style={{
              position: "absolute",
              top: 0,
              right: 0,
              bottom: 0,
              left: 0,
              backgroundColor: "rgba(0, 0, 0, 0.32)",
            }}
          />
        ) : null}
        <View
          accessibilityRole="tablist"
          style={{
            position: "absolute",
            top: 0,
            bottom: 0,
            left: 0,
            width: railWidth,
            backgroundColor: containerColor,
            borderRightWidth: expanded ? 0 : StyleSheet.hairlineWidth,
            borderRightColor: colors["--color-border-subtle"],
            borderTopRightRadius: expanded ? 16 : 0,
            borderBottomRightRadius: expanded ? 16 : 0,
            elevation: expanded ? 6 : 0,
            paddingTop: toolbar.paddingTop,
            paddingBottom: insets.bottom + 12,
          }}
        >
          <View
            style={{
              height: toolbar.height,
              paddingLeft: RAIL_INSET,
              justifyContent: "center",
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                expanded ? t("Collapse navigation rail") : t("Expand navigation rail")
              }
              accessibilityState={{ expanded }}
              onPress={() => setRailExpanded((current) => !current)}
              style={{
                width: RAIL_ITEM_HEIGHT,
                height: RAIL_ITEM_HEIGHT,
                borderRadius: RAIL_ITEM_HEIGHT / 2,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <SymbolView
                name="line.3.horizontal"
                size={RAIL_ICON_SIZE}
                tintColor={unselectedColor}
              />
            </Pressable>
          </View>
          {selectedTab === "threads" ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`New thread`}
              accessibilityState={{ disabled: !connectionState.hasConnections }}
              disabled={!connectionState.hasConnections}
              onPress={() => {
                setRailExpanded(false);
                Keyboard.dismiss();
                props.onNewThread();
              }}
              style={{
                marginLeft: RAIL_INSET,
                marginTop: 12,
                height: RAIL_FAB_SIZE,
                width: fabWidth,
                borderRadius: 14,
                backgroundColor: colors["--color-foreground"],
                opacity: connectionState.hasConnections ? 1 : 0.4,
                elevation: 1,
                flexDirection: "row",
                alignItems: "center",
                paddingLeft: (RAIL_FAB_SIZE - RAIL_ICON_SIZE) / 2,
                paddingRight: expanded ? 16 : 0,
              }}
            >
              <SymbolView
                name="square.and.pencil"
                size={RAIL_ICON_SIZE}
                tintColor={colors["--color-screen"]}
              />
              {expanded ? (
                <Text
                  numberOfLines={1}
                  style={{
                    flex: 1,
                    marginLeft: 12,
                    color: colors["--color-screen"],
                    fontSize: 14 * scale,
                    fontWeight: "600",
                  }}
                >
                  {gt`New thread`}
                </Text>
              ) : null}
            </Pressable>
          ) : (
            <View style={{ marginTop: 12, height: RAIL_FAB_SIZE }} />
          )}
          <View style={{ flex: 1, justifyContent: "center" }}>
            {tabs.map((tab) => {
              const selected = selectedTab === tab;
              const tint = selected ? selectedColor : unselectedColor;
              const expandedTitle =
                tab === "bot"
                  ? botName
                  : tab === "requirements"
                    ? m(NAVIGATION_TAB_LABELS.requirements)
                    : tab === "pullRequests"
                      ? gt`Pull requests`
                      : m(TAB_TITLES[tab]);
              const accessibilityLabel = tab === "bot" ? botAccessibilityLabel : expandedTitle;
              return (
                <Pressable
                  key={tab}
                  accessibilityRole="tab"
                  accessibilityLabel={accessibilityLabel}
                  accessibilityState={{ selected }}
                  onPress={() => {
                    setRailExpanded(false);
                    handleSelectTab(tab);
                  }}
                  style={{
                    marginLeft: RAIL_INSET,
                    marginBottom: 4,
                    height: RAIL_ITEM_HEIGHT,
                    width: itemWidth,
                    borderRadius: RAIL_ITEM_HEIGHT / 2,
                    backgroundColor: selected ? indicatorColor : "transparent",
                    flexDirection: "row",
                    alignItems: "center",
                    paddingLeft: (RAIL_ITEM_HEIGHT - RAIL_ICON_SIZE) / 2,
                    paddingRight: expanded ? 16 : 0,
                  }}
                >
                  <View
                    style={{
                      position: "relative",
                      width: RAIL_ICON_SIZE,
                      height: RAIL_ICON_SIZE,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    {tab === "bot" ? (
                      <BotPetIcon petStyle={botPetStyle} size={RAIL_ICON_SIZE} color={tint} />
                    ) : (
                      <SymbolView
                        name={
                          (selected ? ANDROID_TAB_SELECTED_SYMBOLS[tab] : undefined) ??
                          ANDROID_TAB_SYMBOLS[tab]
                        }
                        size={RAIL_ICON_SIZE}
                        tintColor={tint}
                        emphasized={selected}
                      />
                    )}
                    {tab === "bot" && botBadgeText !== null ? (
                      <BotTabCornerBadge
                        text={botBadgeText}
                        ringColor={selected ? indicatorColor : containerColor}
                      />
                    ) : null}
                  </View>
                  {expanded ? (
                    <Text
                      numberOfLines={1}
                      style={{
                        flex: 1,
                        marginLeft: 12,
                        color: tint,
                        fontSize: 14 * scale,
                        fontWeight: selected ? "600" : "500",
                      }}
                    >
                      {expandedTitle}
                    </Text>
                  ) : null}
                </Pressable>
              );
            })}
          </View>
        </View>
      </View>
    );
  }

  if (floating) {
    const iconSize = Math.round(24 * scale);
    return (
      <View
        pointerEvents="box-none"
        style={floatingTabsPositionStyle({
          leftInset: insets.left,
          rightInset: props.sidebar ? 0 : insets.right,
          bottomInset: insets.bottom,
          showsCompose,
        })}
      >
        <View
          accessibilityRole="tablist"
          style={{
            width: metrics.pill,
            height: metrics.height,
            margin: FLOATING_TABS.shadow,
            borderRadius: metrics.height / 2,
            backgroundColor: containerColor,
            flexDirection: "row",
            alignItems: "center",
            padding: 4,
            elevation: 6,
            shadowColor: "#000000",
            shadowOpacity: themeAppearance === "dark" ? 0.35 : 0.14,
            shadowRadius: 8,
            shadowOffset: { width: 0, height: 3 },
          }}
        >
          {tabs.map((tab) => {
            const selected = selectedTab === tab;
            const tint = selected ? selectedColor : unselectedColor;
            const accessibilityLabel =
              tab === "bot"
                ? botAccessibilityLabel
                : tab === "pullRequests"
                  ? gt`Pull requests`
                  : m(TAB_TITLES[tab]);
            return (
              <Pressable
                key={tab}
                accessibilityRole="tab"
                accessibilityLabel={accessibilityLabel}
                accessibilityState={{ selected }}
                onPress={() => handleSelectTab(tab)}
                style={{
                  flex: 1,
                  height: "100%",
                  borderRadius: metrics.height / 2,
                  backgroundColor: selected ? indicatorColor : "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <View
                  style={{
                    position: "relative",
                    width: iconSize,
                    height: iconSize,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {tab === "bot" ? (
                    <BotPetIcon petStyle={botPetStyle} size={iconSize} color={tint} />
                  ) : (
                    <SymbolView
                      name={
                        (selected ? ANDROID_TAB_SELECTED_SYMBOLS[tab] : undefined) ??
                        ANDROID_TAB_SYMBOLS[tab]
                      }
                      size={iconSize}
                      tintColor={tint}
                      emphasized={selected}
                    />
                  )}
                  {tab === "bot" && botBadgeText !== null ? (
                    <BotTabCornerBadge
                      text={botBadgeText}
                      ringColor={selected ? indicatorColor : containerColor}
                    />
                  ) : null}
                </View>
              </Pressable>
            );
          })}
        </View>
      </View>
    );
  }

  const barHeight = 64 * Math.max(1, scale);
  return (
    <View
      style={{
        backgroundColor: containerColor,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: colors["--color-border-subtle"],
        paddingBottom: insets.bottom,
      }}
    >
      <View
        accessibilityRole="tablist"
        style={{
          height: barHeight,
          flexDirection: "row",
          alignItems: "center",
          paddingHorizontal: 6,
        }}
      >
        {tabs.map((tab) => {
          const selected = selectedTab === tab;
          const tint = selected ? selectedColor : unselectedColor;
          const label = tab === "bot" ? botName : m(TAB_TITLES[tab]);
          const accessibilityLabel =
            tab === "bot"
              ? botAccessibilityLabel
              : tab === "pullRequests"
                ? gt`Pull requests`
                : label;
          return (
            <Pressable
              key={tab}
              accessibilityRole="tab"
              accessibilityLabel={accessibilityLabel}
              accessibilityState={{ selected }}
              onPress={() => handleSelectTab(tab)}
              style={{
                flex: 1,
                height: "100%",
                alignItems: "center",
                justifyContent: "center",
                gap: 3,
              }}
            >
              {/* Keep Fabric from flattening the unselected pill and dropping borderRadius on re-select. */}
              <View
                collapsable={false}
                style={{
                  width: 44,
                  height: 28,
                  borderRadius: 9,
                  backgroundColor: selected ? indicatorColor : "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <View
                  style={{
                    position: "relative",
                    width: 21,
                    height: 21,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {tab === "bot" ? (
                    <BotPetIcon petStyle={botPetStyle} size={21} color={tint} />
                  ) : (
                    <SymbolView
                      name={
                        (selected ? ANDROID_TAB_SELECTED_SYMBOLS[tab] : undefined) ??
                        ANDROID_TAB_SYMBOLS[tab]
                      }
                      size={21}
                      tintColor={tint}
                      emphasized={selected}
                    />
                  )}
                  {tab === "bot" && botBadgeText !== null ? (
                    <BotTabCornerBadge
                      text={botBadgeText}
                      ringColor={selected ? indicatorColor : containerColor}
                    />
                  ) : null}
                </View>
              </View>
              <Text
                numberOfLines={1}
                style={{
                  color: tint,
                  fontSize: 11 * scale,
                  fontWeight: selected ? "600" : "500",
                }}
              >
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export function FloatingWorkspaceTabs(props: {
  readonly fillWidth?: boolean;
  readonly onNewThread: () => void;
  readonly paneWidth?: number;
  readonly sidebar?: boolean;
  readonly onSelect?: () => void;
}) {
  return <AndroidWorkspaceNavigation {...props} floating />;
}
