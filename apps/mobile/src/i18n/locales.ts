import gtConfig from "../../gt.config.json";

export const DEFAULT_LOCALE = gtConfig.defaultLocale;
export const SUPPORTED_LOCALES: ReadonlyArray<string> = [DEFAULT_LOCALE, ...gtConfig.locales];

export function settingsLanguageToCatalogPreference(language?: "en" | "zh-CN" | "system") {
  return language === "zh-CN" ? "zh" : (language ?? DEFAULT_LOCALE);
}
