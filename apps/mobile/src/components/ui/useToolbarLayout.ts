import { useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useScaledTextRole } from "../../features/settings/appearance/useScaledTextRole";
import { ANDROID_SIZE } from "../../lib/designTokens";
import { useAndroidControlSizing } from "./useAndroidControlSizing";

/** Shared Android header geometry: Material's 64dp small top app bar, scaled with the font size. */
export function useToolbarLayout(embedded = false) {
  const insets = useSafeAreaInsets();
  const title = useScaledTextRole("title");
  const subtitle = useScaledTextRole("label");
  const { scale } = useAndroidControlSizing();
  const { fontScale } = useWindowDimensions();
  return {
    height: Math.ceil(
      Math.max(
        48,
        ANDROID_SIZE.topAppBar * scale,
        (title.lineHeight + subtitle.lineHeight) * fontScale + 1,
      ),
    ),
    paddingTop: embedded ? 8 * scale : Math.max(insets.top, 12 * scale),
    paddingBottom: 0,
  };
}
