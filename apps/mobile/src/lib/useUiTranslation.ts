import { useLocale } from "gt-react-native";
import { translateUi } from "@t3tools/shared/uiLocale";
import { useCallback } from "react";

export function useUiLanguage() {
  return useLocale() === "zh" ? "zh-CN" : "en";
}

export function useUiTranslation() {
  const language = useUiLanguage();
  return useCallback(
    (message: string, values?: Parameters<typeof translateUi>[2]) =>
      translateUi(language, message, values),
    [language],
  );
}
