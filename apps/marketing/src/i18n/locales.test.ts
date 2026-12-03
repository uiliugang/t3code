import { describe, expect, it } from "vite-plus/test";

import { messagesFor } from "./index";
import { localeStaticPaths, localizedHref } from "./locales";

describe("marketing locales", () => {
  it("generates only English and Simplified Chinese routes with matching messages", () => {
    expect(localeStaticPaths()).toEqual([
      { params: { locale: undefined }, props: { locale: "en" } },
      { params: { locale: "zh" }, props: { locale: "zh-Hans" } },
    ]);
    expect(localizedHref("en", "/download")).toBe("/download");
    expect(localizedHref("zh-Hans", "/download")).toBe("/zh/download");
    expect(messagesFor("zh-Hans").home.endorsementsTitle).not.toBe(
      messagesFor("en").home.endorsementsTitle,
    );
  });
});
