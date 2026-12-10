import { describe, expect, it, vi } from "vite-plus/test";

const platform = vi.hoisted(() => ({ OS: "android" }));
vi.mock("react-native", () => ({ Platform: platform }));

async function loadFontFamilies(os: string) {
  platform.OS = os;
  vi.resetModules();
  return import("./fontFamilies");
}

describe("mobile font families", () => {
  it("defaults Android to Geist and preserves explicit font preferences", async () => {
    const { resolveMobileFontId, resolveFontFamilyVariables } = await loadFontFamilies("android");

    expect(resolveMobileFontId(undefined)).toBe("geist");
    expect(resolveMobileFontId("unknown")).toBe("geist");
    expect(resolveMobileFontId("geist")).toBe("geist");
    expect(resolveMobileFontId("system")).toBe("system");
    expect(resolveMobileFontId("dm-sans")).toBe("dm-sans");
    expect(resolveFontFamilyVariables("geist", "system")).toEqual({
      "--font-sans": "Geist-Regular",
      "--font-medium": "Geist-Medium",
      "--t3-font-semibold": "Geist-SemiBold",
      "--font-bold": "Geist-Bold",
      "--font-mono": "monospace",
    });
  });

  it("keeps the iOS system default and explicit DM Sans preference", async () => {
    const { resolveMobileFontId } = await loadFontFamilies("ios");

    expect(resolveMobileFontId(undefined)).toBe("system");
    expect(resolveMobileFontId("geist")).toBe("system");
    expect(resolveMobileFontId("dm-sans")).toBe("dm-sans");
  });
});
