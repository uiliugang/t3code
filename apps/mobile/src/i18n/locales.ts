import { resolveLocale } from "@t3tools/client-runtime/locales";
import { getNativeLocales } from "gt-react-native";
import gtConfig from "../../gt.config.json";

export const DEFAULT_LOCALE = gtConfig.defaultLocale;
export const SUPPORTED_LOCALES: ReadonlyArray<string> = [DEFAULT_LOCALE, ...gtConfig.locales];

export function settingsLanguageToCatalogPreference(language?: "en" | "zh-CN" | "system") {
  return language === "zh-CN" ? "zh" : (language ?? DEFAULT_LOCALE);
}

export function resolveSavedCatalogLocale(
  language: Parameters<typeof settingsLanguageToCatalogPreference>[0],
) {
  const preference = settingsLanguageToCatalogPreference(language);
  return preference === "system"
    ? resolveLocale(preference, getNativeLocales(), SUPPORTED_LOCALES, DEFAULT_LOCALE)
    : preference;
}

export function resolveSavedUiLocale(
  language: Parameters<typeof settingsLanguageToCatalogPreference>[0],
) {
  return resolveSavedCatalogLocale(language) === "zh" ? "zh-CN" : "en";
}
