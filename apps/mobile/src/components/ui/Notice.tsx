import { useUiTranslation } from "../../lib/useUiTranslation";

import { useEffect } from "react";
import { AccessibilityInfo, Platform, Pressable, View } from "react-native";

import { cn } from "../../lib/cn";
import { AppText } from "./AppText";
import { SymbolView, type AppSymbolName } from "./AppSymbol";
import { GlassSurface } from "./GlassSurface";

export function Notice(props: {
  readonly message: string;
  readonly tone?: "default" | "danger" | "warning";
  readonly icon?: AppSymbolName;
  readonly iconTone?: "default" | "danger" | "warning";
  readonly floating?: boolean;
  readonly onDismiss?: () => void;
  readonly dismissLabel?: string;
}) {
  const t = useUiTranslation();

  const tone = props.tone ?? "default";
  const iconTone = props.iconTone ?? tone;
  const messageClassName =
    tone === "danger"
      ? "text-danger-foreground"
      : tone === "warning"
        ? "text-warning-foreground"
        : "text-foreground";
  const iconTintClassName =
    iconTone === "danger"
      ? "accent-danger-foreground"
      : iconTone === "warning"
        ? "accent-warning-foreground"
        : "accent-icon-muted";
  const containerClassName =
    tone === "danger"
      ? "border-danger-border bg-danger"
      : tone === "warning"
        ? "border-warning-border bg-warning"
        : "border-border bg-card";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- announces the message to VoiceOver through AccessibilityInfo
  useEffect(() => {
    // Live regions reach TalkBack; VoiceOver needs an explicit announcement.
    if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(props.message);
  }, [props.message]);

  const content = (
    <View className="flex-row items-start gap-3">
      {props.icon ? (
        <View className="pt-0.5">
          <SymbolView name={props.icon} size={16} tintColorClassName={iconTintClassName} />
        </View>
      ) : null}
      <AppText
        selectable
        textRole="footnote"
        accessibilityLiveRegion="polite"
        className={cn("min-w-0 flex-1", messageClassName, !props.floating && "font-t3-medium")}
      >
        {props.message}
      </AppText>
      {props.onDismiss ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={props.dismissLabel ?? t("Dismiss message")}
          onPress={props.onDismiss}
          hitSlop={10}
          className="min-h-6 min-w-6 items-center justify-center active:opacity-60"
        >
          <SymbolView name="xmark" size={14} tintColorClassName={iconTintClassName} />
        </Pressable>
      ) : null}
    </View>
  );
  if (props.floating && Platform.OS === "ios")
    return (
      <GlassSurface className="p-4" style={{ borderRadius: 20 }}>
        {content}
      </GlassSurface>
    );
  return (
    <View
      className={cn("rounded-2xl border px-3.5 py-3", containerClassName, props.floating && "p-4")}
    >
      {content}
    </View>
  );
}
