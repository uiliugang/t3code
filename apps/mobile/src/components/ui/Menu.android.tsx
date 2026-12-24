import * as Haptics from "expo-haptics";
import { cloneElement, isValidElement, type ReactElement } from "react";
import type { AccessibilityActionEvent, PressableProps } from "react-native";

import { isHeldPress } from "../../lib/heldPress";
import { AndroidAnchoredMenu, hasVisibleMenuActions } from "./AndroidAnchoredMenu.android";
import type { MenuProps } from "./Menu.types";

export function Menu(props: MenuProps) {
  if (props.shouldOpenOnLongPress && isValidElement(props.children)) {
    if (!hasVisibleMenuActions(props.actions)) {
      return props.children;
    }
    const child = props.children as ReactElement<
      Pick<
        PressableProps,
        | "accessibilityActions"
        | "android_disableSound"
        | "onAccessibilityAction"
        | "onLongPress"
        | "onPress"
      >
    >;
    const { longPressAccessibilityLabel } = props;
    return (
      <AndroidAnchoredMenu
        actions={props.actions}
        className={props.className}
        title={props.title}
        style={props.style}
        onPressAction={props.onPressAction}
      >
        {(open) => {
          const { onPress } = child.props;
          const openFromHold = () => {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
            open();
          };
          return cloneElement(child, {
            // A child without a press of its own stays silent when tapped.
            android_disableSound: onPress ? child.props.android_disableSound : true,
            onLongPress: openFromHold,
            onPress: (event) => {
              if (isHeldPress(event)) openFromHold();
              else onPress?.(event);
            },
            ...(longPressAccessibilityLabel === undefined
              ? {}
              : {
                  accessibilityActions: [
                    ...(child.props.accessibilityActions ?? []),
                    { name: "openMenu", label: longPressAccessibilityLabel },
                  ],
                  onAccessibilityAction: (event: AccessibilityActionEvent) => {
                    if (event.nativeEvent.actionName === "openMenu") {
                      open();
                    } else {
                      child.props.onAccessibilityAction?.(event);
                    }
                  },
                }),
          });
        }}
      </AndroidAnchoredMenu>
    );
  }
  return (
    <AndroidAnchoredMenu
      actions={props.actions}
      accessibilityLabel={props.accessibilityLabel}
      className={props.className}
      title={props.title}
      style={props.style}
      onPressAction={props.onPressAction}
    >
      {props.children}
    </AndroidAnchoredMenu>
  );
}
