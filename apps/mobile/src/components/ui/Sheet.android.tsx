import { useState } from "react";
import { View } from "react-native";
import { FormSheet } from "react-native-screens";
import { useResolveClassNames } from "uniwind";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { AppBar } from "./AppBar";
import { ANDROID_SHAPE } from "../../lib/designTokens";
import { AndroidHeaderIconButton } from "./AndroidScreenHeader.android";
import { AndroidSheetGrabber } from "./AndroidSheetGrabber.android";
import { BottomSheetContext } from "./BottomSheetContext";
import { OverlayPortalScope } from "./OverlayPortal";
import { RoutedFormSheetContext } from "./RoutedFormSheetContext";
import { ScreenContent } from "./ScreenContent";
import { SheetOpenContext } from "./SheetOpenContext";
import type { SheetProps } from "./Sheet.types";
export type { SheetProps } from "./Sheet.types";

export function Sheet(props: SheetProps) {
  const t = useUiTranslation();
  const containerStyle = useResolveClassNames("bg-header");
  const [isOpen, setIsOpen] = useState(true);
  const close = () => {
    if (props.dismissDisabled) return;
    if (props.onRequestClose) props.onRequestClose(() => setIsOpen(false));
    else setIsOpen(false);
  };
  return (
    <FormSheet
      isOpen={isOpen}
      detents={props.halfHeight ? [0.5] : props.expanded ? [0.9] : [0.5, 0.9]}
      prefersGrabberVisible={false}
      preferredCornerRadius={ANDROID_SHAPE.extraLarge}
      preventNativeDismiss={props.dismissDisabled || !!props.onRequestClose}
      onNativeDismissPrevented={close}
      nativeContainerStyle={containerStyle}
      onDismiss={props.onClose}
      onNativeDismiss={props.onClose}
    >
      <BottomSheetContext value>
        <RoutedFormSheetContext value={false}>
          {/* Android FormSheet does not bound flex children. */}
          <View collapsable={false} className="absolute inset-0 bg-header">
            <OverlayPortalScope>
              <AppBar
                sheet
                title={props.title}
                // Keep Compose's navigation slot mounted while dismissal is disabled.
                leading={
                  <AndroidHeaderIconButton
                    accessibilityLabel={t("Close")}
                    icon="xmark"
                    disabled={props.dismissDisabled}
                    onPress={close}
                  />
                }
              />
              <ScreenContent>
                <SheetOpenContext value={isOpen}>{props.children}</SheetOpenContext>
              </ScreenContent>
              <AndroidSheetGrabber />
            </OverlayPortalScope>
          </View>
        </RoutedFormSheetContext>
      </BottomSheetContext>
    </FormSheet>
  );
}
