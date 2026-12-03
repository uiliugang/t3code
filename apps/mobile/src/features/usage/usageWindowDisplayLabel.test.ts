import { describe, expect, it } from "vite-plus/test";

import { usageWindowDisplayLabel } from "./usageWindowDisplayLabel";

describe("mobile usage window display labels", () => {
  it.each([
    ["日额度", "每日"],
    ["周额度", "每周"],
    ["月额度", "每月"],
  ])("shortens the historical zh-CN label %s to %s", (label, expected) => {
    expect(usageWindowDisplayLabel({ label: "Daily", labels: { "zh-CN": label } }, "zh-CN")).toBe(
      expected,
    );
    expect(usageWindowDisplayLabel({ label }, "zh-CN")).toBe(expected);
  });

  it("keeps custom labels and other languages untouched", () => {
    expect(
      usageWindowDisplayLabel({ label: "日额度", labels: { "zh-CN": "自定义额度" } }, "zh-CN"),
    ).toBe("自定义额度");
    expect(usageWindowDisplayLabel({ label: "日額度" }, "zh-TW")).toBe("日額度");
    expect(usageWindowDisplayLabel({ label: "Daily", labels: { "zh-CN": "日额度" } }, "en")).toBe(
      "Daily",
    );
    expect(usageWindowDisplayLabel({ label: "Session" }, "zh-CN")).toBe("Session");
    expect(usageWindowDisplayLabel({ label: "constructor" }, "zh-CN")).toBe("constructor");
  });

  it("maps by resolved label rather than the window id or kind", () => {
    const externalWindow = {
      id: "primary",
      kind: "other",
      label: "周额度",
      usedPercent: 40,
    } as const;
    expect(usageWindowDisplayLabel(externalWindow, "zh-CN")).toBe("每周");
    expect(usageWindowDisplayLabel({ ...externalWindow, label: "Primary" }, "zh-CN")).toBe(
      "Primary",
    );
  });
});
