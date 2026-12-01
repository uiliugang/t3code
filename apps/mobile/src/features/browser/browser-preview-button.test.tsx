import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as GT from "gt-react-native";
import { beforeAll, expect, it, vi } from "vite-plus/test";

import zh from "../../i18n/translations/zh.json";
import { BrowserPreviewButton } from "./browser-preview-button";

vi.mock("react-native", () => ({
  Pressable: ({ children }: { children?: ReactNode }) => <>{children}</>,
  View: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

// Mobile's Vite config swaps in a test build of gt-react-native that also exposes GT's singletons.
const { getI18nConfig, getReactI18nCache, getReadonlyConditionStore } = GT as typeof GT & {
  getI18nConfig(): object;
  getReadonlyConditionStore(): object;
};
type Catalog = Parameters<ReturnType<typeof getReactI18nCache>["updateTranslations"]>[0][string];

// Those singletons are initialized once for English; add Chinese to the same instances.
beforeAll(() => {
  Object.assign(getI18nConfig(), { locales: ["en", "zh"] });
  getReactI18nCache().updateTranslations({ zh: zh as Catalog });
  Object.assign(getReadonlyConditionStore(), { locale: "zh" });
});

it.each([
  [1, "查看浏览器"],
  [21, "查看 21 个浏览器标签页"],
  [22, "查看 22 个浏览器标签页"],
])("labels %i open tabs in the expanded Chinese pill", (count, label) => {
  expect(
    renderToStaticMarkup(<BrowserPreviewButton count={count} compact={false} onPress={() => {}} />),
  ).toBe(label);
});
