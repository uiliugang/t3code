import { GlassView } from "expo-glass-effect";
import { Pressable, View } from "react-native";
import { withUniwind } from "uniwind";

import { cn } from "../../lib/cn";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { AppText } from "./AppText";
import { SymbolView, type AppSymbolName } from "./AppSymbol";

const ChipGlass = withUniwind(GlassView, {
  style: { fromClassName: "className" },
  tintColor: { fromClassName: "tintColorClassName", styleProperty: "accentColor" },
});

export function Chip(props: {
  readonly label: string;
  readonly selected?: boolean;
  readonly icon?: AppSymbolName;
  readonly trailingIcon?: AppSymbolName;
  readonly size?: "small" | "default";
  readonly glass?: boolean;
  readonly colorScheme?: "light" | "dark";
  readonly onPress?: () => void;
  readonly accessibilityLabel?: string;
  readonly disabled?: boolean;
  /** Shrinks below its content, so a header can fit it beside another chip. */
  readonly flexible?: boolean;
}) {
  const small = props.size === "small";
  const useGlass = Boolean(props.glass && NATIVE_LIQUID_GLASS_SUPPORTED);
  const layout = cn(
    "flex-row items-center gap-1.5 rounded-2xl px-3",
    small ? "py-1" : "min-h-8 py-1.5",
    // 36pt plus the hit slop is a 48pt touch target.
    props.flexible && "min-h-9 min-w-0 max-w-full px-2",
  );
  const iconColor = props.selected
    ? useGlass
      ? "accent-primary-foreground"
      : "accent-primary-text"
    : "accent-icon-muted";
  const content = (
    <>
      {props.icon ? (
        <SymbolView name={props.icon} size={15} tintColorClassName={iconColor} />
      ) : null}
      <AppText
        textRole={small ? "caption" : "footnote"}
        numberOfLines={small ? undefined : 1}
        className={cn(
          "shrink",
          !small && "max-w-[180px]",
          !small && "font-t3-medium",
          props.selected
            ? useGlass
              ? "text-primary-foreground"
              : "text-primary-text"
            : "text-foreground-muted",
        )}
      >
        {props.label}
      </AppText>
      {props.trailingIcon ? (
        <SymbolView name={props.trailingIcon} size={11} tintColorClassName={iconColor} />
      ) : null}
    </>
  );
  const body = useGlass ? (
    <ChipGlass
      isInteractive
      colorScheme={props.colorScheme}
      tintColorClassName={props.selected ? "accent-primary" : undefined}
      className={layout}
    >
      {content}
    </ChipGlass>
  ) : (
    <View
      className={cn(
        layout,
        "border",
        props.selected
          ? "border-primary bg-primary/15"
          : small
            ? "border-border bg-grouped-card"
            : "border-border bg-subtle",
      )}
    >
      {content}
    </View>
  );
  return props.onPress ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityState={{ selected: props.selected, disabled: Boolean(props.disabled) }}
      disabled={props.disabled}
      onPress={props.onPress}
      style={props.flexible ? { flexShrink: 1, minWidth: 0 } : undefined}
      hitSlop={6}
      className={props.disabled ? "opacity-45" : "active:opacity-70"}
    >
      {body}
    </Pressable>
  ) : (
    body
  );
}
