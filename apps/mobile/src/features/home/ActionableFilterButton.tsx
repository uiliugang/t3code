import { useGT } from "gt-react-native";
import { Platform, Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { cn } from "../../lib/cn";
import type { HomeListActionableFilter } from "./home-list-filter-menu";

export function ActionableFilterButton(
  props: HomeListActionableFilter & {
    readonly compact?: boolean;
  },
) {
  const gt = useGT();
  const { buttonSize, iconSize } = useAndroidControlSizing();
  const badgeText = props.count > 99 ? "99+" : String(props.count);
  const accessibilityLabel =
    props.count > 0 ? gt`Needs my action (${{ count: props.count }})` : gt`Needs my action`;

  if (Platform.OS === "android" && !props.compact) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ selected: props.active }}
        onPress={props.onToggle}
        className="items-center justify-center active:opacity-70"
        style={{ width: buttonSize, height: buttonSize }}
      >
        <View
          className={cn(
            "relative items-center justify-center rounded-lg p-1.5",
            props.active && "bg-subtle",
          )}
        >
          <SymbolView
            name="tray"
            size={iconSize}
            emphasized={props.active}
            tintColorClassName={props.active ? "accent-foreground" : "accent-foreground-muted"}
            type="monochrome"
          />
          {props.count > 0 ? (
            <View
              pointerEvents="none"
              className={cn(
                "absolute -top-0.5 -right-0.5 min-w-4 h-4 items-center justify-center rounded-full px-1",
                props.active
                  ? "bg-foreground"
                  : props.hasPendingAttention
                    ? "bg-warning"
                    : "bg-foreground",
              )}
            >
              <Text className="text-[10px] leading-none font-t3-medium text-screen">
                {badgeText}
              </Text>
            </View>
          ) : null}
        </View>
      </Pressable>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected: props.active }}
      onPress={props.onToggle}
      hitSlop={6}
      className="items-center justify-center active:opacity-75"
    >
      <View
        className={cn(
          "relative h-8 w-8 items-center justify-center rounded-lg",
          props.active && "bg-subtle",
        )}
      >
        <SymbolView
          name="tray"
          size={15}
          emphasized={props.active}
          tintColorClassName={props.active ? "accent-foreground" : "accent-foreground-muted"}
          type="monochrome"
        />
        {props.count > 0 ? (
          <View
            pointerEvents="none"
            className={cn(
              "absolute top-0 right-0 min-w-4 h-4 items-center justify-center rounded-full px-1",
              props.active
                ? "bg-foreground"
                : props.hasPendingAttention
                  ? "bg-warning"
                  : "bg-foreground",
            )}
          >
            <Text className="text-[10px] leading-none font-t3-medium text-screen">{badgeText}</Text>
          </View>
        ) : null}
      </View>
    </Pressable>
  );
}
