import type { ComponentProps, ReactNode } from "react";
import { Platform, Pressable, type PressableStateCallbackType, View } from "react-native";

import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { cn } from "../../lib/cn";
import { AppText } from "./AppText";
import { SymbolView } from "./AppSymbol";
import { ROW_MIN_HEIGHT as ANDROID_ROW_MIN_HEIGHT } from "./listMetrics.android";
import { useAndroidControlSizing } from "./useAndroidControlSizing";

export function NavigationRow({
  title,
  titleClassName,
  subtitle,
  subtitleNumberOfLines,
  subtitleEllipsizeMode,
  leading,
  trailing,
  className,
  style,
  ...props
}: Omit<ComponentProps<typeof Pressable>, "children"> & {
  readonly title: string;
  readonly titleClassName?: string;
  readonly subtitle?: string | null;
  readonly subtitleNumberOfLines?: ComponentProps<typeof AppText>["numberOfLines"];
  readonly subtitleEllipsizeMode?: ComponentProps<typeof AppText>["ellipsizeMode"];
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
}) {
  const { themeVariables } = useAppearancePreferences();
  const { smallIconSize } = useAndroidControlSizing();
  const androidMinHeight = subtitle
    ? ANDROID_ROW_MIN_HEIGHT.twoLineItem
    : ANDROID_ROW_MIN_HEIGHT.item;
  const resolvedStyle =
    Platform.OS !== "android"
      ? style
      : typeof style === "function"
        ? (state: PressableStateCallbackType) => [{ minHeight: androidMinHeight }, style(state)]
        : style
          ? [{ minHeight: androidMinHeight }, style]
          : { minHeight: androidMinHeight };
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[title, subtitle].filter(Boolean).join(", ")}
      android_ripple={{ color: themeVariables["--color-subtle-strong"] }}
      unstable_pressDelay={Platform.OS === "android" ? 50 : undefined}
      {...props}
      className={cn(
        "flex-row items-center gap-4 overflow-hidden bg-card px-4 py-3",
        subtitle ? "min-h-18" : "min-h-14",
        props.disabled && "opacity-45",
        className,
      )}
      style={resolvedStyle}
    >
      {leading ? <View className="size-6 items-center justify-center">{leading}</View> : null}
      <View className="min-w-0 flex-1 gap-1">
        <AppText className={cn("text-base text-foreground", titleClassName)} numberOfLines={2}>
          {title}
        </AppText>
        {subtitle ? (
          <AppText
            className="text-sm text-foreground-muted"
            ellipsizeMode={subtitleEllipsizeMode}
            numberOfLines={subtitleNumberOfLines ?? 2}
          >
            {subtitle}
          </AppText>
        ) : null}
      </View>
      {trailing !== undefined ? (
        trailing
      ) : !props.disabled && Platform.OS !== "android" ? (
        <SymbolView name="chevron.right" size={smallIconSize} tintColorClassName="accent-chevron" />
      ) : null}
    </Pressable>
  );
}
