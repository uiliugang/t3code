import type { EnvironmentId, HttpQuotaAccount, UsageLimitSourceSnapshot } from "@t3tools/contracts";
import { remainingPercent, usageWindowLabel } from "@t3tools/shared/usageLimits";
import { httpQuotaAccountNotice } from "@t3tools/shared/usageLimitsCopy";
import { useMessages } from "gt-react-native";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { useUiLanguage, useUiTranslation } from "../../lib/useUiTranslation";
import { resetLabels } from "./UsageLimitsSection";
import { UsageQuotaLogin } from "./UsageQuotaLogin";

type HttpQuotaWindow = HttpQuotaAccount["windows"][number];

// Same thresholds as the native limit rows: color flags a low balance, the percent text states it.
function barColor(remaining: number): string {
  if (remaining <= 10) return "bg-red-500";
  if (remaining <= 30) return "bg-amber-500";
  return "bg-foreground";
}

function QuotaWindowRow({
  window,
  now,
  language,
}: {
  readonly window: HttpQuotaWindow;
  readonly now: number;
  readonly language: string;
}) {
  const t = useUiTranslation();
  const m = useMessages();
  const remaining = remainingPercent(window);
  const reset = resetLabels(window, now, m);
  return (
    <View className="gap-2">
      <View className="flex-row items-baseline justify-between gap-3">
        <Text className="min-w-0 flex-1 text-sm text-foreground">
          {usageWindowLabel(window, language)}
        </Text>
        <Text className="shrink-0 text-sm font-t3-medium tabular-nums text-foreground">
          {t("{percent}% left", { percent: remaining })}
        </Text>
      </View>
      {reset ? (
        <Text className="text-xs tabular-nums text-foreground-tertiary">{reset.full}</Text>
      ) : null}
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        className="h-2 overflow-hidden rounded-full bg-subtle"
      >
        {remaining > 0 ? (
          <View
            className={`h-full rounded-full ${barColor(remaining)}`}
            style={{ width: `${remaining}%` }}
          />
        ) : null}
      </View>
    </View>
  );
}

export function UsageHttpQuotaSource({
  source,
  now,
}: {
  readonly source: UsageLimitSourceSnapshot & { readonly environmentId: EnvironmentId };
  readonly now: number;
}) {
  const language = useUiLanguage();
  const m = useMessages();
  return (
    <View className="gap-3 rounded-[24px] bg-grouped-card p-4">
      <Text className="text-base font-t3-medium text-foreground">{source.label}</Text>
      {(source.quotaAccounts ?? []).map((account) => {
        const notice = httpQuotaAccountNotice(account, m);
        return (
          <View key={account.id} className="gap-2">
            <Text className="text-sm font-t3-medium text-foreground">{account.label}</Text>
            {notice ? <Text className="text-sm text-foreground-muted">{notice}</Text> : null}
            <UsageQuotaLogin
              environmentId={source.environmentId}
              source={source}
              account={account}
            />
            {account.windows.map((window) => (
              <QuotaWindowRow key={window.id} window={window} now={now} language={language} />
            ))}
          </View>
        );
      })}
    </View>
  );
}
