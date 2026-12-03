import { usageWindowLabel, type LocalizedUsageWindowLabel } from "@t3tools/shared/usageLimits";

/** Historical zh-CN period labels reported by HTTP quota sources; mobile shows the short form. */
const ZH_CN_PERIOD_LABELS = new Map([
  ["日额度", "每日"],
  ["周额度", "每周"],
  ["月额度", "每月"],
]);

/**
 * Mobile display label for a usage window. Only exact historical zh-CN labels shorten;
 * custom labels, other languages, and source-supplied labels stay as resolved.
 */
export function usageWindowDisplayLabel(
  window: LocalizedUsageWindowLabel,
  language: string,
): string {
  const label = usageWindowLabel(window, language);
  return language === "zh-CN" ? (ZH_CN_PERIOD_LABELS.get(label) ?? label) : label;
}
