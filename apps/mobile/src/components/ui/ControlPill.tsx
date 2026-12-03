import { type ComponentProps, type ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";
import { cn } from "../../lib/cn";
import { SymbolView } from "./AppSymbol";
import { AppText as Text } from "./AppText";
import { IconButton } from "./IconButton";
import { Button } from "./Button";
import { useAndroidControlSizing } from "./useAndroidControlSizing";

export function ControlPill(props: {
  readonly icon?: ComponentProps<typeof SymbolView>["name"];
  readonly iconNode?: ReactNode;
  readonly label?: string;
  readonly accessibilityLabel?: string;
  readonly onPress?: () => void;
  readonly activateOnPressIn?: boolean;
  readonly variant?: "circle" | "pill" | "primary" | "danger";
  readonly disabled?: boolean;
  readonly className?: string;
  /** Lets a long wrapped label grow past the min touch height instead of clipping. */
  readonly autoHeight?: boolean;
}) {
  const variant = props.variant ?? (props.label ? "pill" : "circle");
  const { smallIconSize } = useAndroidControlSizing();

  const iconTintClassName =
    variant === "primary"
      ? props.disabled
        ? "accent-icon-subtle"
        : "accent-primary-foreground"
      : variant === "danger"
        ? "accent-danger-foreground"
        : "accent-icon";

  const isCircle =
    variant === "circle" || variant === "danger" || (variant === "primary" && !props.label);
  const textHeightClassName = props.autoHeight
    ? "min-h-[44px] py-2 android:min-h-[48px]"
    : "h-[44px] android:h-[48px]";
  const containerClassName = cn(
    isCircle
      ? "h-[44px] w-[44px] items-center justify-center rounded-full android:h-[48px] android:w-[48px]"
      : variant === "primary"
        ? `${textHeightClassName} flex-row items-center justify-center gap-2 rounded-full px-5`
        : `${textHeightClassName} flex-row items-center justify-center gap-2 rounded-full px-3.5`,
    variant === "primary"
      ? props.disabled
        ? "bg-subtle-strong"
        : "bg-primary"
      : variant === "danger"
        ? "bg-danger"
        : "bg-subtle",
    props.className,
  );
  const labelClassName = cn(
    "text-center text-xs font-t3-bold",
    variant === "primary"
      ? props.disabled
        ? "text-foreground-muted"
        : "text-primary-foreground"
      : variant === "danger"
        ? "text-danger-foreground"
        : "text-foreground",
  );

  if (
    Platform.OS === "android" &&
    !props.activateOnPressIn &&
    (variant === "pill" || variant === "primary") &&
    props.label &&
    props.onPress &&
    !props.icon &&
    !props.iconNode &&
    !props.className &&
    !props.autoHeight &&
    (!props.accessibilityLabel || props.accessibilityLabel === props.label)
  ) {
    return (
      <Button
        label={props.label}
        onPress={props.onPress}
        disabled={props.disabled}
        tone={variant === "primary" ? "primary" : "secondary"}
      />
    );
  }

  if (
    Platform.OS === "android" &&
    !props.activateOnPressIn &&
    props.accessibilityLabel &&
    props.icon &&
    !props.iconNode &&
    !props.label &&
    !props.className
  ) {
    return (
      <IconButton
        accessibilityLabel={props.accessibilityLabel}
        icon={props.icon}
        onPress={props.onPress}
        disabled={props.disabled}
        variant={variant === "primary" ? "primary" : variant === "danger" ? "danger" : "tonal"}
      />
    );
  }

  return (
    <Pressable
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityRole="button"
      onPress={props.activateOnPressIn ? undefined : props.onPress}
      onPressIn={props.activateOnPressIn ? props.onPress : undefined}
      disabled={props.disabled}
      className={containerClassName}
    >
      {props.iconNode ? (
        <View className="h-4 w-4 items-center justify-center">{props.iconNode}</View>
      ) : props.icon ? (
        <SymbolView
          name={props.icon}
          size={smallIconSize}
          tintColorClassName={iconTintClassName}
          type="monochrome"
        />
      ) : null}
      {props.label ? <Text className={labelClassName}>{props.label}</Text> : null}
    </Pressable>
  );
}
