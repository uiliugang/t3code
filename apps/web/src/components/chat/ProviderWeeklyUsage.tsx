import { useUiTranslation } from "../../hooks/useUiTranslation";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { providerLogoColor } from "./ProviderInstanceIcon";
import { composerFloatingLayerProps } from "./composerEventScope";
import { collectProviderWeeklyUsage } from "./ProviderWeeklyUsage.logic";

/** The arc is the remaining weekly allowance; unknown usage has only an empty track. */
function UsageRing({ remaining }: { remaining: number | null }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4 shrink-0 -rotate-90">
      <circle
        cx="8"
        cy="8"
        r="5.75"
        fill="none"
        strokeWidth="2.5"
        className="stroke-foreground/15"
      />
      {remaining === null ? null : (
        <circle
          cx="8"
          cy="8"
          r="5.75"
          fill="none"
          strokeWidth="2.5"
          pathLength={100}
          strokeDasharray="100"
          strokeDashoffset={100 - remaining}
          strokeLinecap="round"
          stroke="currentColor"
        />
      )}
    </svg>
  );
}

export function ProviderWeeklyUsage({
  providers,
}: {
  providers: ReadonlyArray<ProviderInstanceEntry>;
}) {
  const t = useUiTranslation();
  const items = collectProviderWeeklyUsage(providers);
  if (items.length === 0) return null;

  return (
    <div role="group" aria-label={t("Weekly remaining")} className="flex min-w-0 items-center">
      {items.map((item) => {
        const label =
          item.remaining === null
            ? t("{provider}: weekly usage unavailable", { provider: item.displayName })
            : t("{provider}: {percent}% weekly remaining", {
                provider: item.displayName,
                percent: item.remaining,
              });
        const provider = providers.find((entry) => entry.instanceId === item.instanceId);
        const accent =
          item.accentColor ?? (provider ? providerLogoColor(provider.driverKind) : null);
        return (
          <Popover key={item.instanceId}>
            <PopoverTrigger
              render={
                <button
                  type="button"
                  aria-label={label}
                  className="flex min-h-7 min-w-0 cursor-pointer items-center gap-1 rounded-full bg-foreground/[0.11] px-2.5 text-xs outline-none hover:bg-foreground/15 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11"
                />
              }
            >
              <span className="text-primary" style={accent ? { color: accent } : undefined}>
                <UsageRing remaining={item.remaining} />
              </span>
              <span className="min-w-0 truncate text-muted-foreground">{item.displayName}</span>
              <span className="shrink-0 font-semibold tabular-nums text-foreground">
                {item.remaining === null ? t("Unknown") : `${item.remaining}%`}
              </span>
            </PopoverTrigger>
            <PopoverPopup side="bottom" align="end" tooltipStyle {...composerFloatingLayerProps}>
              {label}
            </PopoverPopup>
          </Popover>
        );
      })}
    </div>
  );
}
