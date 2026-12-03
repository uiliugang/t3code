import type { ComponentProps, ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";

import { cn } from "../../lib/cn";
import { useHoverGesture } from "../../lib/useHoverGesture";

export function RowPressable({
  children,
  className,
  interactionClassName = "bg-row-hover",
  interactionOpacity = 1,
  ...props
}: Omit<ComponentProps<typeof Pressable>, "children"> & {
  readonly children: ReactNode;
  readonly interactionClassName?: string;
  readonly interactionOpacity?: number;
}) {
  const { hovered, hoverGesture } = useHoverGesture(props.disabled ?? false);
  // Android rows that draw their own ripple already answer the touch; everywhere else the press
  // gets the same tint that hover gives a pointer on the web, so rows never feel inert.
  const usesRipple = Platform.OS === "android" && props.android_ripple !== undefined;
  return (
    <GestureDetector gesture={hoverGesture}>
      <Pressable {...props} className={cn("relative overflow-hidden", className)}>
        {({ pressed }) => (
          <>
            <View
              pointerEvents="none"
              className={cn("absolute inset-0", interactionClassName)}
              style={{
                opacity:
                  props.disabled || !(hovered || (pressed && !usesRipple)) ? 0 : interactionOpacity,
              }}
            />
            {children}
          </>
        )}
      </Pressable>
    </GestureDetector>
  );
}
