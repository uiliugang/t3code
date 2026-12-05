import { View } from "react-native";
import { FormSheet } from "react-native-screens";
import { useResolveClassNames } from "uniwind";

import { ANDROID_SHAPE } from "../../lib/designTokens";
import { AndroidSheetGrabber } from "./AndroidSheetGrabber.android";
import { BottomSheetContext } from "./BottomSheetContext";
import { OverlayPortalScope } from "./OverlayPortal";
import type { PaneSheetProps } from "./PaneSheet.types";
export type { PaneSheetProps } from "./PaneSheet.types";

/** A native sheet holding a pane that draws its own bar, which runs up under the drawn grabber. */
export function PaneSheet({ children, ...props }: PaneSheetProps) {
  const containerStyle = useResolveClassNames("bg-header");
  return (
    <FormSheet
      {...props}
      preferredCornerRadius={ANDROID_SHAPE.extraLarge}
      nativeContainerStyle={containerStyle}
    >
      <BottomSheetContext value>
        {/* Android FormSheet does not bound flex children. */}
        <View collapsable={false} className="absolute inset-0 bg-header pt-3">
          <OverlayPortalScope>
            {children}
            <AndroidSheetGrabber />
          </OverlayPortalScope>
        </View>
      </BottomSheetContext>
    </FormSheet>
  );
}
