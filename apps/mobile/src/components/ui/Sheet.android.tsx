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
  const [kept, setKept] = useState(true);
  const isOpen = kept && props.open !== false;
  const { confirm, page } = props;
  const close = () => {
    if (props.dismissDisabled) return;
    if (props.onRequestClose) props.onRequestClose(() => setKept(false));
    else setKept(false);
  };
  return (
    <FormSheet
      isOpen={isOpen}
      detents={props.halfHeight ? [0.5] : props.fullHeight || props.expanded ? [0.9] : [0.5, 0.9]}
      prefersGrabberVisible={false}
      preferredCornerRadius={ANDROID_SHAPE.extraLarge}
      preventNativeDismiss={props.dismissDisabled || !!props.onRequestClose || page !== undefined}
      onNativeDismissPrevented={page ? page.onBack : close}
      nativeContainerStyle={containerStyle}
      onDidAppear={props.onShown}
      onDismiss={props.onClose}
      onNativeDismiss={props.onClose}
    >
      <BottomSheetContext value>
        <RoutedFormSheetContext value={false}>
          {/* Android FormSheet does not bound flex children. */}
          <View collapsable={false} className="absolute inset-0 bg-header">
            <OverlayPortalScope>
              {page ? (
                <AppBar sheet title={page.title} onBack={page.onBack} hideBottomBorder />
              ) : (
                <AppBar
                  sheet
                  title={props.title}
                  confirm={confirm}
                  // Keep Compose's navigation slot mounted while dismissal is disabled.
                  leading={
                    <AndroidHeaderIconButton
                      accessibilityLabel={confirm ? t("Cancel") : t("Close")}
                      icon="xmark"
                      disabled={props.dismissDisabled}
                      onPress={close}
                    />
                  }
                />
              )}
              <ScreenContent>
                <SheetOpenContext value={isOpen}>
                  {/* Stays mounted under a page, so the form keeps its scroll position. */}
                  <View collapsable={false} className={page ? "hidden" : "flex-1"}>
                    {props.children}
                  </View>
                  {page?.children}
                </SheetOpenContext>
              </ScreenContent>
              <AndroidSheetGrabber />
            </OverlayPortalScope>
          </View>
        </RoutedFormSheetContext>
      </BottomSheetContext>
    </FormSheet>
  );
}
