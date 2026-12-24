import { useGT } from "gt-react-native";
import { useId, useState } from "react";
import { Platform, View } from "react-native";
import { FormSheet, ScreenStack, ScreenStackHeaderRightView } from "react-native-screens";
import { useResolveClassNames } from "uniwind";

import { nativeHeaderScrollEdgeEffects } from "../../native/StackHeader";
import { formSheetDetents } from "../../native/sheet-surface";
import { NativeHeader, NativeScreen } from "../../native/ThemedScreenStack";
import { AppActivityIndicator } from "./AppActivityIndicator";
import { SheetOpenContext } from "./SheetOpenContext";
import { useControlTheme } from "./useControlTheme";

const HEADER_SCROLL_EDGE_EFFECTS = nativeHeaderScrollEdgeEffects(Platform.OS, Platform.Version);

const HEADER_PROPS = {
  backgroundColor: "rgba(0,0,0,0)",
  tintColorClassName: "accent-foreground",
  hideShadow: false,
  titleColorClassName: "accent-foreground",
  titleFontSize: 18,
  titleFontWeight: "800",
  translucent: true,
} as const;

export type { SheetProps } from "./Sheet.types";
import type { SheetProps } from "./Sheet.types";

/** Native presentation. Scrollable children use automatic insets beneath the iOS header. */
export function Sheet(props: SheetProps) {
  const gt = useGT();
  const containerStyle = useResolveClassNames("bg-sheet");
  const { colors } = useControlTheme();
  const screenId = useId();
  const [kept, setKept] = useState(true);
  const isOpen = kept && props.open !== false;
  const close = () => {
    if (props.dismissDisabled) return;
    if (props.onRequestClose) props.onRequestClose(() => setKept(false));
    else setKept(false);
  };
  const { confirm, page } = props;

  return (
    <FormSheet
      isOpen={isOpen}
      detents={
        props.halfHeight
          ? [0.5]
          : props.fullHeight || props.expanded
            ? [1]
            : formSheetDetents(0.5, 0.9)
      }
      prefersGrabberVisible
      preventNativeDismiss={props.dismissDisabled || !!props.onRequestClose || page !== undefined}
      onNativeDismissPrevented={page ? page.onBack : close}
      // The header holds the close button, so the Duo needs no rail inside this sheet.
      prefersHorizontalBars
      nativeContainerStyle={containerStyle}
      onDidAppear={props.onShown}
      onDismiss={props.onClose}
      onNativeDismiss={props.onClose}
    >
      {/* Flex children are not bounded by the FormSheet host, so pin to its edges. */}
      <View collapsable={false} className="absolute inset-0 bg-sheet">
        <ScreenStack style={{ flex: 1 }}>
          <NativeScreen
            activityState={2}
            enabled
            isNativeStack
            screenId={`app-sheet-${screenId}`}
            scrollEdgeEffects={HEADER_SCROLL_EDGE_EFFECTS}
            className="flex-1 bg-sheet"
          >
            <SheetOpenContext value={isOpen}>{props.children}</SheetOpenContext>
            <NativeHeader
              {...HEADER_PROPS}
              hideBackButton
              title={props.title}
              headerLeftBarButtonItems={
                confirm
                  ? [
                      {
                        type: "button",
                        icon: { name: "xmark", type: "sfSymbol" },
                        accessibilityLabel: gt`Cancel`,
                        identifier: `app-sheet-cancel-${screenId}`,
                        disabled: props.dismissDisabled,
                        onPress: close,
                      },
                    ]
                  : undefined
              }
              headerRightBarButtonItems={
                confirm
                  ? confirm.loading
                    ? undefined
                    : [
                        {
                          type: "button",
                          title: confirm.label,
                          accessibilityLabel: confirm.label,
                          identifier: `app-sheet-confirm-${screenId}`,
                          disabled: confirm.disabled,
                          tintColor: confirm.disabled
                            ? undefined
                            : colors["--color-prominent-action"],
                          onPress: confirm.onPress,
                        },
                      ]
                  : [
                      {
                        type: "button",
                        icon: { name: "xmark", type: "sfSymbol" },
                        accessibilityLabel: gt`Close ${{ title: props.title }}`,
                        identifier: `app-sheet-close-${screenId}`,
                        disabled: props.dismissDisabled,
                        onPress: close,
                      },
                    ]
              }
            >
              {confirm?.loading ? (
                <ScreenStackHeaderRightView>
                  <View
                    className="size-8 items-center justify-center"
                    accessibilityLabel={confirm.label}
                    accessibilityState={{ busy: true }}
                  >
                    <AppActivityIndicator colorClassName="accent-prominent-action" />
                  </View>
                </ScreenStackHeaderRightView>
              ) : null}
            </NativeHeader>
          </NativeScreen>
          {page ? (
            <NativeScreen
              activityState={2}
              enabled
              isNativeStack
              screenId={`app-sheet-page-${screenId}`}
              scrollEdgeEffects={HEADER_SCROLL_EDGE_EFFECTS}
              className="absolute inset-0 bg-sheet"
              onDismissed={page.onBack}
            >
              <SheetOpenContext value={isOpen}>{page.children}</SheetOpenContext>
              <NativeHeader {...HEADER_PROPS} title={page.title} backButtonDisplayMode="minimal" />
            </NativeScreen>
          ) : null}
        </ScreenStack>
      </View>
    </FormSheet>
  );
}
