import { getMessages } from "gt-i18n/internal";
import {
  getCurrentMessages,
  getNativeLocales,
  initializeGT,
  mFallback,
  type M,
  type Msg,
} from "gt-react-native";

import { resolveLocale } from "@t3tools/client-runtime/locales";

import { DEFAULT_LOCALE, settingsLanguageToCatalogPreference, SUPPORTED_LOCALES } from "./locales";

initializeGT({
  defaultLocale: DEFAULT_LOCALE,
  locales: [...SUPPORTED_LOCALES],
  loadTranslations: async (locale) => (locale === "zh" ? require("./translations/zh.json") : {}),
});

export type MessageResolver = M;

export const m = ((message, values) => (getCurrentMessages() ?? mFallback)(message, values)) as M;

export function resolveSavedMessageLocale(
  language: Parameters<typeof settingsLanguageToCatalogPreference>[0],
) {
  return resolveLocale(
    settingsLanguageToCatalogPreference(language),
    getNativeLocales(),
    SUPPORTED_LOCALES,
    DEFAULT_LOCALE,
  );
}

/** Resolve headless notifications without changing the foreground language. */
export function loadMessageResolver(locale: string): Promise<MessageResolver> {
  return getMessages({ locale, enableI18n: true });
}

export const keepMarked = ((message: string | Msg) => message) as MessageResolver;
