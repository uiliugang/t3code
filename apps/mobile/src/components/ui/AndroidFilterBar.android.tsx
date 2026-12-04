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
            "size-12 items-center justify-center rounded-xl",
            props.active && "bg-subtle-strong",
          )}
        >
          <SymbolView name={props.icon} size={18} tintColorClassName="accent-header-foreground" />
        </View>
      ) : (
        <View
          className={cn(
            "min-h-9 flex-row items-center gap-1 px-2 py-1",
            props.pill ? "rounded-full" : "rounded-xl",
            props.active ? "bg-subtle-strong" : "bg-subtle",
          )}
        >
          <AppText
            className="min-w-0 shrink text-sm font-t3-medium text-header-foreground"
            numberOfLines={1}
          >
            {props.label}
          </AppText>
          <View className="size-5 shrink-0 items-center justify-center">
            <ReiconChevronDown size={16} color={colors["--color-icon-muted"]} />
          </View>
        </View>
      )}
    </Pressable>
  );
}
