import { Pressable } from "react-native";

import { cn } from "../../lib/cn";
import { ANDROID_SHAPE } from "../../lib/designTokens";
import { ROW_MIN_HEIGHT } from "./listMetrics.android";
import type { PaneListItemProps } from "./PaneListItem.types";
export type { PaneListItemProps } from "./PaneListItem.types";

export function PaneListItem(props: PaneListItemProps) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: props.selected }}
      className={cn(
        "mt-1 justify-center px-3 py-2 active:bg-subtle",
        props.selected && "bg-subtle-strong",
      )}
      style={{ minHeight: ROW_MIN_HEIGHT.item, borderRadius: ANDROID_SHAPE.large }}
      onPress={props.onPress}
    >
      {props.children}
    </Pressable>
  );
}
