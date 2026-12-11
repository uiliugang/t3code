import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import {
  __resetFontProbeContextForTests,
  isFontFamilyAvailable,
  isMonospaceFamily,
  TYPOGRAPHY_ADVANCED_STORAGE_KEY,
} from "../../appearanceFonts";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { TypographySection } from "./TypographySettings";

const state = vi.hoisted(() => ({
  searchTargetId: null as string | null,
  settings: null as UnifiedSettings | null,
  listeners: new Set<() => void>(),
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() =>
    useSyncExternalStore(
      (listener) => {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
      () => state.settings ?? DEFAULT_UNIFIED_SETTINGS,
    )) as never,
  useUpdateScopedSettings: (() => (patch: Partial<UnifiedSettings>) => {
    state.settings = { ...(state.settings ?? DEFAULT_UNIFIED_SETTINGS), ...patch };
    for (const listener of state.listeners) listener();
  }) as never,
}));
// The previews mount Ghostty and Shiki, which this test does not exercise.
vi.mock(import("./SettingsFontPreviews"), () => ({
  CodeFontPreview: () => <div />,
  PromptFontPreview: () => <div />,
  TerminalFontPreview: () => <div />,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  useSettingsSearchTargetId: () => state.searchTargetId,
}));

function setup(searchTargetId: string | null) {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  state.searchTargetId = searchTargetId;
  state.settings = DEFAULT_UNIFIED_SETTINGS;
  state.listeners.clear();
  removeLocalStorageItem(TYPOGRAPHY_ADVANCED_STORAGE_KEY);
  return {
    [Symbol.dispose]: () => {
      state.settings = DEFAULT_UNIFIED_SETTINGS;
      state.listeners.clear();
      removeLocalStorageItem(TYPOGRAPHY_ADVANCED_STORAGE_KEY);
    },
  };
}

async function dispatchEscape(input: { element(): Element }) {
  const event = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
  });
  let propagated = false;
  const onDocumentKeyDown = (received: KeyboardEvent) => {
    if (received === event) propagated = true;
  };
  document.addEventListener("keydown", onDocumentKeyDown);
  try {
    await act(() => input.element().dispatchEvent(event));
  } finally {
    document.removeEventListener("keydown", onDocumentKeyDown);
  }
  return { defaultPrevented: event.defaultPrevented, propagated };
}

const SANS_CANDIDATES = [
  "Arial",
  "Helvetica",
  "Helvetica Neue",
  "Liberation Sans",
  "DejaVu Sans",
  "Segoe UI",
  "Roboto",
  "Noto Sans",
  "Ubuntu",
  "Cantarell",
  "FreeSans",
  "Times New Roman",
  "Georgia",
] as const;
const MONO_CANDIDATES = [
  "Menlo",
  "Courier New",
  "Liberation Mono",
  "DejaVu Sans Mono",
  "Consolas",
  "Monaco",
  "Ubuntu Mono",
  "Roboto Mono",
  "Noto Sans Mono",
  "Cascadia Mono",
  "FreeMono",
] as const;

describe("TypographySection", () => {
  it("trims whitespace from font family input before saving", async () => {
    using _storage = setup(null);
    await using screen = await render(<TypographySection />);
    using _timers = fakeTimers();
    const input = screen.getByRole("textbox", { name: "Interface font family" });
    const resetButton = screen.getByRole("button", { name: "Reset interface font to default" });

    const initialSettings = state.settings;
    await input.fill("   ");
    await userEvent.keyboard("{Enter}");
    await expect.element(input).toHaveValue("");
    await expect.element(resetButton).not.toBeInTheDocument();
    expect(state.settings).toBe(initialSettings);

    await input.fill("  monospace  ");
    await userEvent.keyboard("{Enter}");
    await expect.element(input).toHaveValue("monospace");
    expect(state.settings?.fontFamilySans).toBe("monospace");

    // A debounced save of the trimmed value must not strip the space the user is typing.
    const savedSettings = state.settings;
    await userEvent.keyboard(" ");
    await act(() => vi.advanceTimersByTime(400));
    expect(state.settings).toBe(savedSettings);
    await expect.element(input).toHaveValue("monospace ");
    expect(await dispatchEscape(input)).toEqual({ defaultPrevented: false, propagated: true });
    await userEvent.tab();
    await expect.element(input).toHaveValue("monospace");

    await input.fill("  NoSuchFont  ");
    await userEvent.tab();
    await expect.element(input).toHaveValue("  NoSuchFont  ");
    await expect.element(input).toHaveAttribute("aria-invalid", "true");
    expect(state.settings).toBe(savedSettings);
  });

  it("falls back to DOM probing when canvas hides installed fonts", async () => {
    using _storage = setup("terminal-font");
    const installedSans = SANS_CANDIDATES.find(
      (family) => isFontFamilyAvailable(family) && !isMonospaceFamily(family),
    );
    const installedMono = MONO_CANDIDATES.find(
      (family) => isFontFamilyAvailable(family) && isMonospaceFamily(family),
    );
    expect(installedSans).toBeDefined();
    expect(installedMono).toBeDefined();
    if (installedSans === undefined || installedMono === undefined) return;

    const multiWordFamily = [...SANS_CANDIDATES, ...MONO_CANDIDATES].find(
      (family) => family.includes(" ") && isFontFamilyAvailable(family),
    );
    const hiddenFamilies: string[] = [installedSans, installedMono, multiWordFamily].flatMap(
      (name) => (name === undefined ? [] : [name]),
    );

    let interceptedCount = 0;
    const originalMeasureText = CanvasRenderingContext2D.prototype.measureText;
    using _measureText = vi
      .spyOn(CanvasRenderingContext2D.prototype, "measureText")
      .mockImplementation(function (this: CanvasRenderingContext2D, text: string) {
        const originalFont = this.font;
        const match = /^(.*?\b\d+(?:\.\d+)?px\s+)(.+)$/.exec(originalFont);
        const prefix = match?.[1];
        const fontList = match?.[2];
        if (
          prefix !== undefined &&
          fontList !== undefined &&
          hiddenFamilies.some((name) => fontList.toLowerCase().includes(name.toLowerCase()))
        ) {
          interceptedCount += 1;
          const generic = /\b(monospace|serif|sans-serif)\s*$/i.exec(fontList)?.[1] ?? "sans-serif";
          this.font = `${prefix}${generic}`;
          try {
            return originalMeasureText.call(this, text);
          } finally {
            this.font = originalFont;
          }
        }
        return originalMeasureText.call(this, text);
      });

    expect(isFontFamilyAvailable(installedSans)).toBe(true);
    expect(isFontFamilyAvailable(installedMono)).toBe(true);
    expect(isFontFamilyAvailable("NoSuchFont_T3Test_XYZ")).toBe(false);
    expect(isFontFamilyAvailable("ui-monospace")).toBe(true);
    expect(isFontFamilyAvailable('"Arial" "Helvetica"')).toBe(false);
    expect(isFontFamilyAvailable(`"${installedSans}" "${installedMono}"`)).toBe(false);
    expect(isFontFamilyAvailable("inherit")).toBe(false);
    expect(isFontFamilyAvailable('"Foo"bar"')).toBe(false);
    expect(isFontFamilyAvailable('"Foo\\"')).toBe(false);
    expect(isFontFamilyAvailable("Foo\\")).toBe(false);
    expect(isFontFamilyAvailable(`"${installedSans}"`)).toBe(true);
    expect(isFontFamilyAvailable(`"${installedMono}"`)).toBe(true);
    expect(multiWordFamily).toBeDefined();
    if (multiWordFamily !== undefined) {
      expect(isFontFamilyAvailable(`"${multiWordFamily}"`)).toBe(true);
    }
    expect(isFontFamilyAvailable(`NoSuchFont_T3Test_XYZ, ${installedSans}`)).toBe(true);
    expect(isMonospaceFamily(`NoSuchFont_T3Test_XYZ, ${installedSans}`)).toBe(false);
    expect(isFontFamilyAvailable(`NoSuchFont_T3Test_XYZ, ${installedMono}`)).toBe(true);
    expect(isMonospaceFamily(`NoSuchFont_T3Test_XYZ, ${installedMono}`)).toBe(true);
    expect(isFontFamilyAvailable(`Foo\\, ${installedSans}`)).toBe(true);
    expect(isFontFamilyAvailable(`"Foo\\", ${installedSans}`)).toBe(true);
    expect(isFontFamilyAvailable("Foo\nBar")).toBe(false);
    expect(isFontFamilyAvailable(`${installedSans}, Foo\nBar`)).toBe(true);
    expect(isMonospaceFamily(`${installedSans}, Foo\nBar`)).toBe(false);
    expect(isMonospaceFamily(installedMono)).toBe(true);
    expect(isMonospaceFamily(installedSans)).toBe(false);
    expect(isMonospaceFamily(`${installedSans}, monospace`)).toBe(false);
    expect(interceptedCount).toBeGreaterThan(0);

    await using screen = await render(<TypographySection />);
    const codeInput = screen.getByRole("textbox", { name: "Code font family" });

    await codeInput.fill(installedMono);
    await userEvent.keyboard("{Enter}");
    await expect.element(codeInput).not.toHaveAttribute("aria-invalid", "true");
    expect(state.settings?.fontFamilyCode).toBe(installedMono);

    await codeInput.fill(installedSans);
    await userEvent.tab();
    await expect.element(codeInput).toHaveAttribute("aria-invalid", "true");
    expect(state.settings?.fontFamilyCode).toBe(installedMono);
  });

  it("falls back to DOM probing when 2D canvas is unavailable", () => {
    using _storage = setup(null);
    const installedSans = SANS_CANDIDATES.find(
      (family) => isFontFamilyAvailable(family) && !isMonospaceFamily(family),
    );
    const installedMono = MONO_CANDIDATES.find(
      (family) => isFontFamilyAvailable(family) && isMonospaceFamily(family),
    );
    expect(installedSans).toBeDefined();
    expect(installedMono).toBeDefined();
    if (installedSans === undefined || installedMono === undefined) return;

    using _resetContext = {
      [Symbol.dispose]: () => __resetFontProbeContextForTests(),
    };
    using _getContext = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockImplementation(() => null);
    __resetFontProbeContextForTests();

    expect(isFontFamilyAvailable(installedSans)).toBe(true);
    expect(isFontFamilyAvailable(installedMono)).toBe(true);
    expect(isFontFamilyAvailable("NoSuchFont_T3Test_XYZ")).toBe(false);
    expect(isFontFamilyAvailable('"Arial" "Helvetica"')).toBe(false);
    expect(isFontFamilyAvailable("inherit")).toBe(false);
    expect(isFontFamilyAvailable('"Foo"bar"')).toBe(false);
    expect(isMonospaceFamily(installedMono)).toBe(true);
    expect(isMonospaceFamily(installedSans)).toBe(false);
    expect(isMonospaceFamily(`NoSuchFont_T3Test_XYZ, ${installedSans}`)).toBe(false);
    expect(isFontFamilyAvailable("Foo\nBar")).toBe(false);
    expect(isMonospaceFamily(`${installedSans}, Foo\nBar`)).toBe(false);
    expect(_getContext).toHaveBeenCalledWith("2d");
  });
});
