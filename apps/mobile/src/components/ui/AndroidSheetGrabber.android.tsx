import { View } from "react-native";

import { ANDROID_SIZE } from "../../lib/designTokens";

/** Material's drag handle, drawn because the native grabber sits behind sheets' own bars. */
export function AndroidSheetGrabber() {
  return (
    <View
      pointerEvents="none"
      className="absolute self-center rounded-full bg-header-foreground/40"
      style={{ top: 6, width: ANDROID_SIZE.grabberWidth, height: ANDROID_SIZE.grabberHeight }}
    />
  );
}
