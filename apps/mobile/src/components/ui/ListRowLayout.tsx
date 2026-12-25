import type { ReactNode } from "react";
import { Platform, useWindowDimensions, View } from "react-native";

import { cn } from "../../lib/cn";
import { AppText } from "./AppText";
import { SymbolView, type AppSymbolName } from "./AppSymbol";
import { ROW_MIN_HEIGHT as ANDROID_ROW_MIN_HEIGHT } from "./listMetrics.android";

export interface ListRowContentProps {
  readonly icon?: AppSymbolName;
  /** Drawn in the icon column for marks a single symbol can't express. */
  readonly leading?: ReactNode;
  readonly label: string;
  /** Caps a label that can be long, such as a provider name; unset lets it wrap. */
  readonly labelNumberOfLines?: number;
  readonly description?: string;
  /** Caps the status line so a long explanation cannot push the row's actions off screen. */
  readonly descriptionNumberOfLines?: number;
  /** Renders the description in danger color (e.g. a failed action's short error). */
  readonly problem?: string | undefined;
  /** Keeps description to a single truncated line. */
  readonly oneLine?: boolean;
  readonly detail?: string;
  /** Rich secondary content under the description, such as scores with emphasized values. */
  readonly meta?: ReactNode;
  readonly disabled?: boolean;
}

export function ListRowLayout({
  icon,
  leading,
  label,
  labelNumberOfLines,
  description,
  descriptionNumberOfLines,
  problem,
  oneLine,
  detail,
  meta,
  disabled,
  accessory,
  tone = "default",
}: ListRowContentProps & { readonly accessory?: ReactNode; readonly tone?: "default" | "danger" }) {
  const { fontScale } = useWindowDimensions();
  const stackDetail = fontScale >= 1.5;
  const secondaryText = problem ?? description;
  const secondaryLines = oneLine ? 1 : descriptionNumberOfLines;
  const hasSecondaryLine = Boolean(secondaryText || meta || (detail && stackDetail));
  return (
    <View
      className={cn(
        "min-h-14 flex-row items-center gap-3 px-4 py-3",
        secondaryText && "min-h-18",
        disabled && "opacity-45",
      )}
      style={
        Platform.OS === "android"
          ? {
              minHeight: hasSecondaryLine
                ? ANDROID_ROW_MIN_HEIGHT.twoLineItem
                : ANDROID_ROW_MIN_HEIGHT.item,
            }
          : undefined
      }
    >
      {icon ? (
        <View className="size-6 items-center justify-center">
          <SymbolView
            name={icon}
            size={Platform.OS === "android" ? 20 : 22}
            tintColorClassName={tone === "danger" ? "accent-danger-foreground" : "accent-icon"}
            type="monochrome"
            weight="regular"
          />
        </View>
      ) : leading ? (
        <View className="size-6 items-center justify-center">{leading}</View>
      ) : null}
      <View className="min-w-0 flex-1 gap-1">
        <AppText
          textRole="body"
          className={tone === "danger" ? "text-danger-foreground" : "text-foreground"}
          numberOfLines={labelNumberOfLines}
        >
          {label}
        </AppText>
        {secondaryText ? (
          <AppText
            textRole="footnote"
            className={problem ? "text-danger-foreground" : "text-foreground-muted"}
            numberOfLines={secondaryLines}
          >
            {secondaryText}
          </AppText>
        ) : null}
        {meta}
        {detail && stackDetail ? (
          <AppText textRole="footnote" className="text-foreground-muted">
            {detail}
          </AppText>
        ) : null}
      </View>
      {detail && !stackDetail ? (
        <AppText
          textRole="footnote"
          className="max-w-[40%] shrink text-right text-foreground-muted"
          numberOfLines={1}
          ellipsizeMode="middle"
        >
          {detail}
        </AppText>
      ) : null}
      {accessory}
    </View>
  );
}
