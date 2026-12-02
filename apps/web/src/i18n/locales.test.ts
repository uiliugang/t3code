import { describe, expect, it } from "vite-plus/test";

import { resolveWebLocaleSelection } from "./locales";

describe("resolveWebLocaleSelection", () => {
  it.each([
    ["system", ["en-GB"], "en", undefined],
    ["system", ["zh-TW", "en-GB"], "en", undefined],
    ["en", ["en-GB"], "en", undefined],
    ["en", ["zh-CN"], "en", "en"],
    ["zh", ["en-US"], "zh", "zh"],
  ] as const)("%s with browser languages %j", (language, browserLocales, catalog, formatting) => {
    expect(resolveWebLocaleSelection(language, browserLocales)).toEqual({
      catalogLocale: catalog,
      formattingLocale: formatting,
    });
  });

  it("system follows the desktop OS languages over the pinned browser list", () => {
    expect(resolveWebLocaleSelection("system", ["en-US", "zh-CN"], ["zh-CN", "zh"])).toEqual({
      catalogLocale: "zh",
      formattingLocale: undefined,
    });
    expect(resolveWebLocaleSelection("system", ["en-US", "zh-CN"], [])).toEqual({
      catalogLocale: "en",
      formattingLocale: undefined,
    });
    expect(resolveWebLocaleSelection("zh", ["en-US"], ["en-US"])).toEqual({
      catalogLocale: "zh",
      formattingLocale: "zh",
    });
  });
});
