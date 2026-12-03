import type { UiLocale } from "@t3tools/shared/uiLocale";
import * as Effect from "effect/Effect";
import { initializeGT, setLocale } from "gt-i18n";

export { m, onLocaleChange } from "gt-i18n";

const DEFAULT_LOCALE = "en";

void initializeGT({
  defaultLocale: DEFAULT_LOCALE,
  locales: [DEFAULT_LOCALE, "zh"],
  loadTranslations: async (locale) =>
    locale === "zh"
      ? (await import("./translations/zh.json", { with: { type: "json" } })).default
      : {},
});

export const applyLanguage = Effect.fn("desktop.i18n.applyLanguage")(function* (
  language: UiLocale,
) {
  yield* Effect.promise(() => setLocale(language === "zh-CN" ? "zh" : DEFAULT_LOCALE));
});
