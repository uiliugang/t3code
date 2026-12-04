import { useState, type ReactNode } from "react";
import { Pressable, useWindowDimensions, View } from "react-native";
import ReiconChevronDown from "reicon-react-native/icons/ChevronDown";

import { cn } from "../../lib/cn";
import { AppText } from "./AppText";
import { useAndroidControlSizing } from "./useAndroidControlSizing";
import { useControlTheme } from "./useControlTheme";

export function AndroidFilterBar(props: {
  readonly children: ReactNode;
  readonly trailing?: ReactNode;
}) {
  const { width: windowWidth, fontScale } = useWindowDimensions();
  const { scale, buttonSize } = useAndroidControlSizing();
  const [filterWidth, setFilterWidth] = useState<number | null>(null);
  const initialWidth = windowWidth - 20 - (props.trailing ? buttonSize + 8 : 0);
  // Each button needs typical label space in addition to its padding, gap and chevron.
  const minimumInlineWidth = 2 * (88 * fontScale * scale + 52) + 8;
  const stacked = (filterWidth ?? initialWidth) < minimumInlineWidth;

  return (
    <View className="flex-row items-start gap-2 bg-header pb-1 pl-4 pr-1">
      <View
        className={cn("min-w-0 flex-1", stacked ? "items-start" : "flex-row gap-2")}
        onLayout={(event) => setFilterWidth(event.nativeEvent.layout.width)}
      >
        {props.children}
      </View>
      {props.trailing ? (
        <View className="min-h-[48px] shrink-0 justify-center">{props.trailing}</View>
      ) : null}
    </View>
  );
}

export function AndroidFilterButton(props: {
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly accessibilityValue?: string;
  readonly active: boolean;
  readonly expanded?: boolean;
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
      <View
        className={cn(
          "min-h-9 flex-row items-center gap-1 rounded-xl px-3 py-1",
          props.active ? "bg-subtle-strong" : "bg-subtle",
        )}
      >
        <AppText
          className="min-w-0 shrink text-sm font-t3-medium text-header-foreground"
          numberOfLines={2}
        >
          {props.label}
        </AppText>
        <View className="size-6 shrink-0 items-center justify-center">
          <ReiconChevronDown size={18} color={colors["--color-icon-muted"]} />
        </View>
      </View>
    </Pressable>
  );
}
