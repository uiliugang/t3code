import { translateUi } from "@t3tools/shared/uiLocale";

import { useClientSettings } from "./useSettings";

export function useUiLanguage() {
  return useClientSettings((settings) => settings.uiLanguage);
}

export function useUiTranslation() {
  const language = useUiLanguage();
  return (message: string, values?: Parameters<typeof translateUi>[2]) =>
    translateUi(language, message, values);
}
