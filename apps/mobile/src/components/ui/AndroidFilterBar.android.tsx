import type { ReactNode } from "react";
import { Pressable, View } from "react-native";
import ReiconChevronDown from "reicon-react-native/icons/ChevronDown";

import { cn } from "../../lib/cn";
import { AppText } from "./AppText";
import { SymbolView, type AppSymbolName } from "./AppSymbol";
import { useControlTheme } from "./useControlTheme";

export function AndroidFilterBar(props: {
  readonly children: ReactNode;
  readonly trailing?: ReactNode;
}) {
  return (
    <View className="min-w-0 shrink flex-row items-center gap-1">
      {props.children}
      {props.trailing ? <View className="shrink-0">{props.trailing}</View> : null}
    </View>
  );
}

export function AndroidFilterButton(props: {
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly accessibilityValue?: string;
  readonly active: boolean;
  readonly expanded?: boolean;
  readonly icon?: AppSymbolName;
  readonly pill?: boolean;
  readonly onPress: () => void;
}) {
  const { colors } = useControlTheme();
  const pillSurface = props.pill
    ? cn(
        "rounded-2xl border",
        props.active || props.expanded ? "border-primary bg-subtle" : "border-border",
      )
    : undefined;
  return (
    <Pressable
      className="min-h-[48px] min-w-[48px] max-w-full shrink justify-center active:opacity-70"
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      accessibilityValue={
        props.accessibilityValue === undefined ? undefined : { text: props.accessibilityValue }
      }
      accessibilityState={{ selected: props.active, expanded: props.expanded }}
      onPress={props.onPress}
    >
      {props.icon ? (
        <View
          className={cn(
            "items-center justify-center self-center",
            props.pill ? "size-8" : "size-12 rounded-xl",
            pillSurface,
            !props.pill && props.active && "bg-subtle-strong",
          )}
        >
          <SymbolView name={props.icon} size={18} tintColorClassName="accent-header-foreground" />
        </View>
      ) : (
        <View
          className={cn(
            "flex-row items-center py-1 pl-2",
            props.pill
              ? "min-h-8 pr-1"
              : cn(
                  "min-h-9 gap-1 rounded-xl pr-2",
                  props.active ? "bg-subtle-strong" : "bg-subtle",
                ),
            pillSurface,
          )}
        >
          <AppText
            className={cn(
              "min-w-0 shrink font-t3-medium text-header-foreground",
              props.pill ? "text-[13px]" : "text-sm",
            )}
            numberOfLines={1}
          >
            {props.label}
          </AppText>
          <View
            className={cn("shrink-0 items-center justify-center", props.pill ? "size-4" : "size-5")}
          >
            <ReiconChevronDown size={props.pill ? 12 : 16} color={colors["--color-icon-muted"]} />
          </View>
        </View>
      )}
    </Pressable>
  );
}
