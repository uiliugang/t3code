import type { ProviderUsageSummary } from "@t3tools/shared/usageLimits";
import { usageWindowLabel } from "@t3tools/shared/usageLimits";
import { StyleSheet, View } from "react-native";
import Svg, { Circle } from "react-native-svg";
import { useResolveClassNames } from "uniwind";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { useUiLanguage, useUiTranslation } from "../../lib/useUiTranslation";

// The ring's real circumference; react-native-svg cannot be trusted to honor `pathLength`.
const RADIUS = 5.75;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

type BadgeTone = "danger" | "warning" | "calm";

const TONE_CLASSES = {
  danger: {
    container: "bg-danger",
    ring: "text-danger-foreground",
    text: "text-danger-foreground",
    mutedText: "text-danger-foreground opacity-80",
  },
  warning: {
    container: "bg-warning",
    ring: "text-warning-foreground",
    text: "text-warning-foreground",
    mutedText: "text-warning-foreground opacity-80",
  },
  calm: {
    container: "bg-grouped-card",
    ring: "text-primary",
    text: "text-foreground",
    mutedText: "text-foreground-muted",
  },
} as const;

function toneOf(remaining: number): BadgeTone {
  return remaining <= 10 ? "danger" : remaining <= 30 ? "warning" : "calm";
}

function colorOf(
  style: ReturnType<typeof useResolveClassNames>,
  key: "color" | "backgroundColor",
): string {
  return String((StyleSheet.flatten(style) as Record<string, unknown>)[key] ?? "transparent");
}

/** The remaining percent clamped to the 0–100 range the ring and label draw. */
export function clampedProviderUsageRemaining(usage: ProviderUsageSummary): number {
  return Math.max(0, Math.min(100, usage.remaining ?? 0));
}

/** What a screen reader hears for a provider's usage: its quota name, then the percentage. */
export function formatProviderHeaderUsageAccessibility(input: {
  readonly usage: ProviderUsageSummary;
  readonly remainingText: string;
  readonly language: string;
}): string {
  return input.usage.quotaWindow
    ? `${usageWindowLabel(input.usage.quotaWindow, input.language)}, ${input.remainingText}`
    : input.remainingText;
}

/**
 * A compact capsule after a provider's name: a mini ring and the percent left. A provider with no
 * usage data shows nothing rather than an "unknown" capsule, so lists stay quiet.
 */
export function ProviderHeaderUsageBadge(props: {
  readonly usage: ProviderUsageSummary;
  /** Set inside a pressable header that already announces the usage itself. */
  readonly accessibilityHidden?: boolean;
}) {
  const t = useUiTranslation();
  const language = useUiLanguage();
  const remaining = clampedProviderUsageRemaining(props.usage);
  const tone = TONE_CLASSES[toneOf(remaining)];
  const arcColor = colorOf(useResolveClassNames(tone.ring), "color");
  const trackColor = colorOf(useResolveClassNames("text-foreground"), "color");

  if (props.usage.remaining === null) return null;

  const quotaLabel = props.usage.quotaWindow
    ? usageWindowLabel(props.usage.quotaWindow, language)
    : null;
  const hidden = props.accessibilityHidden === true;

  return (
    <View
      accessibilityElementsHidden={hidden}
      importantForAccessibility={hidden ? "no-hide-descendants" : "auto"}
      className={cn(
        "shrink-0 flex-row items-center gap-1 rounded-full px-2 py-0.5",
        tone.container,
      )}
    >
      <Svg width={13} height={13} viewBox="0 0 16 16">
        <Circle
          cx={8}
          cy={8}
          r={RADIUS}
          fill="none"
          stroke={trackColor}
          strokeOpacity={0.18}
          strokeWidth={2.4}
        />
        {remaining > 0 ? (
          <Circle
            cx={8}
            cy={8}
            r={RADIUS}
            fill="none"
            stroke={arcColor}
            strokeWidth={2.4}
            strokeLinecap="round"
            strokeDasharray={`${CIRCUMFERENCE} ${CIRCUMFERENCE}`}
            strokeDashoffset={CIRCUMFERENCE * (1 - remaining / 100)}
            origin="8, 8"
            rotation={-90}
          />
        ) : null}
      </Svg>
      {quotaLabel === null ? null : (
        <>
          <Text numberOfLines={1} className={cn("max-w-20 shrink text-2xs", tone.mutedText)}>
            {quotaLabel}
          </Text>
          <Text
            accessibilityElementsHidden
            importantForAccessibility="no"
            className={cn("text-2xs", tone.mutedText)}
          >
            ·
          </Text>
        </>
      )}
      <Text className={cn("shrink-0 text-2xs font-t3-medium tabular-nums", tone.text)}>
        {t("{percent}% left", { percent: remaining })}
      </Text>
    </View>
  );
}
