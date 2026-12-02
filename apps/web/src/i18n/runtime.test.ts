import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const settings = vi.hoisted(() => ({ uiLanguage: "en" }));

vi.mock("gt-react", () => ({
  getTranslationsSnapshot: async (locale: string) => ({ [locale]: { greeting: locale } }),
}));
vi.mock("../hooks/useSettings", () => ({
  getClientSettings: () => settings,
  subscribeClientSettings: () => () => {},
  updateClientSettings: async () => {},
}));
vi.mock("./initializeI18n", () => ({ initializeI18n: () => {} }));
vi.mock("./messages", () => ({ setActiveLocale: () => {} }));

describe("startI18n", () => {
  let languages: string[];

  beforeEach(() => {
    vi.resetModules();
    languages = ["en-US"];
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("navigator", {
      get languages() {
        return languages;
      },
    });
    vi.stubGlobal("document", { documentElement: { lang: "en" } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    { uiLanguage: "en", locale: "en", initiallyFormatting: undefined },
    { uiLanguage: "zh-CN", locale: "zh", initiallyFormatting: "zh" },
  ])(
    "with language $uiLanguage, keeps the $locale catalog after a browser languagechange",
    async ({ uiLanguage, locale, initiallyFormatting }) => {
      settings.uiLanguage = uiLanguage;
      const { getI18nSnapshot, startI18n, whenLocaleReady } = await import("./runtime");
      startI18n();
      await whenLocaleReady();
      expect(getI18nSnapshot()).toMatchObject({ locale, formattingLocale: initiallyFormatting });

      languages = ["fr-CA", "en-US"];
      window.dispatchEvent(new Event("languagechange"));
      await whenLocaleReady();

      expect(getI18nSnapshot()).toMatchObject({ locale, formattingLocale: locale });
      expect(document.documentElement.lang).toBe(locale);
    },
  );
});
