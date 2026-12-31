import type { ComponentProps } from "react";
import { Platform, StyleSheet } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";

export function SheetScrollView(
  props: Omit<ComponentProps<typeof NativeScrollView>, "contentInsetAdjustmentBehavior">,
) {
  const insets = useSafeAreaInsets();
  const flattened = StyleSheet.flatten(props.contentContainerStyle);
  const callerPaddingBottom =
    typeof flattened?.paddingBottom === "number" ? flattened.paddingBottom : 0;
  return (
    <NativeScrollView
      nestedScrollEnabled
      {...props}
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerStyle={[
        props.contentContainerStyle,
        { paddingBottom: Math.max(20, insets.bottom, callerPaddingBottom) },
      ]}
    />
  );
}
