import { DateTimePicker } from "@expo/ui/community/datetime-picker";
import type { UsageSummaryInput } from "@t3tools/contracts";
import { customUsageWindow, makeWindow } from "@t3tools/shared/usageFormat";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";

type DateField = "sinceDay" | "untilDay";

// Native pickers use local dates. Parsing a bare ISO day instead would select UTC midnight.
function pickerDate(day: string) {
  return new Date(`${day}T12:00:00`);
}

export function UsageDateRange(props: {
  readonly window: UsageSummaryInput;
  readonly today: string;
  readonly onApply: (window: UsageSummaryInput) => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const { colorScheme } = useControlTheme();
  const [field, setField] = useState<DateField | null>(null);
  const [draft, setDraft] = useState({
    sinceDay: props.window.sinceDay,
    untilDay: props.window.untilDay,
  });
  const changed =
    draft.sinceDay !== props.window.sinceDay || draft.untilDay !== props.window.untilDay;
  const range = customUsageWindow(draft.sinceDay, draft.untilDay, props.today);
  const formatter = new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });

  return (
    <View className="gap-2">
      <View className="flex-row flex-wrap gap-2">
        {(["sinceDay", "untilDay"] as const).map((key) => (
          <Pressable
            key={key}
            accessibilityRole="button"
            accessibilityState={{ expanded: field === key }}
            onPress={() => setField(field === key ? null : key)}
            className={cn(
              "min-h-12 grow basis-32 rounded-2xl border bg-grouped-card px-3 py-2 active:opacity-70",
              field === key ? "border-primary" : "border-border-subtle",
            )}
          >
            <AppText className="text-xs text-foreground-muted">
              {key === "sinceDay" ? gt`Start date` : gt`End date`}
            </AppText>
            <AppText className="text-sm font-t3-medium tabular-nums text-primary-text">
              {formatter.format(pickerDate(draft[key]))}
            </AppText>
          </Pressable>
        ))}
      </View>
      {field !== null ? (
        <DateTimePicker
          key={field}
          mode="date"
          display="inline"
          themeVariant={colorScheme}
          value={pickerDate(draft[field])}
          maximumDate={pickerDate(props.today)}
          onDismiss={() => setField(null)}
          onValueChange={(_, selected) => {
            setDraft({ ...draft, [field]: makeWindow(1, selected).untilDay });
            setField(null);
          }}
        />
      ) : null}
      {changed ? (
        <View className="flex-row flex-wrap items-center justify-end gap-x-2">
          {range === null ? (
            <AppText accessibilityLiveRegion="polite" className="grow basis-48 text-sm text-danger">
              {draft.sinceDay > draft.untilDay
                ? gt`The start date must be on or before the end date.`
                : gt`Choose up to 90 days ending today or earlier.`}
            </AppText>
          ) : null}
          <Button
            label={gt`Cancel`}
            size="compact"
            tone="text"
            onPress={() => {
              setField(null);
              setDraft({ sinceDay: props.window.sinceDay, untilDay: props.window.untilDay });
            }}
          />
          <Button
            label={gt`Apply`}
            size="compact"
            tone="primary"
            disabled={range === null}
            onPress={() => {
              if (range === null) return;
              setField(null);
              props.onApply(range);
            }}
          />
        </View>
      ) : null}
    </View>
  );
}
