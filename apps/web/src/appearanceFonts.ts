import {
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_INTERFACE_FONT_SIZE,
  DEFAULT_PROMPT_FONT_SIZE,
  MAX_CODE_FONT_SIZE,
  MAX_INTERFACE_FONT_SIZE,
  MAX_PROMPT_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
  MIN_INTERFACE_FONT_SIZE,
  MIN_PROMPT_FONT_SIZE,
} from "@t3tools/contracts";

export const DEFAULT_SANS_FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "Inter Variable", "Segoe UI", system-ui, sans-serif';

// Some engines map `ui-monospace` to a proportional font, so prefer concrete names.
export const DEFAULT_CODE_FONT_STACK =
  '"SF Mono", "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace';

export const TYPOGRAPHY_ADVANCED_STORAGE_KEY = "t3code:typography-advanced";

export function resolveTerminalFontPreference(input: {
  readonly advanced: boolean;
  readonly code: string;
  readonly terminal: string;
}): string {
  if (input.advanced) return input.terminal;
  return input.code;
}

export function resolveTerminalFontSizePreference(input: {
  readonly advanced: boolean;
  readonly code: number;
  readonly terminal: number;
}): number {
  if (input.advanced) return input.terminal;
  return input.code;
}

function quoteFontFamilyName(name: string): string {
  const bare = name.trim();
  if (bare.length === 0) return "";
  if (/^(['"]).*\1$/.test(bare)) return bare;
  if (/^[a-zA-Z][a-zA-Z0-9-]*$/.test(bare)) return bare;
  return `"${bare.replaceAll('"', "")}"`;
}

function parseCssFontFamilies(input: string): string[] {
  return input
    .split(",")
    .map(quoteFontFamilyName)
    .filter((name) => name.length > 0);
}

function cssFontFamilies(input: string): string | null {
  const families = parseCssFontFamilies(input);
  return families.length > 0 ? families.join(", ") : null;
}

export function appearanceFontStack(custom: string, defaultStack: string): string {
  const families = cssFontFamilies(custom);
  return families === null ? defaultStack : `${families}, ${defaultStack}`;
}

export interface AppearanceFontPreferences {
  readonly sans: string;
  readonly code: string;
  readonly composer: string;
  readonly sizeInterface: number;
  readonly sizePrompt: number;
  readonly sizeCode: number;
  readonly smoothing: boolean;
  readonly separate: boolean;
}

/** Interface size sets the root; prompt and code use pixels to avoid double scaling. */
export function applyAppearanceFontVariables(
  root: HTMLElement,
  preferences: AppearanceFontPreferences,
): void {
  const families: ReadonlyArray<readonly [variable: string, custom: string, fallback: string]> = [
    ["--font-sans", preferences.sans, DEFAULT_SANS_FONT_STACK],
    ["--font-mono", preferences.code, DEFAULT_CODE_FONT_STACK],
    ["--font-composer", preferences.separate ? preferences.composer : "", "var(--font-sans)"],
  ];
  for (const [variable, custom, fallback] of families) {
    const list = cssFontFamilies(custom);
    if (list === null) {
      root.style.removeProperty(variable);
    } else {
      root.style.setProperty(variable, `${list}, ${fallback}`);
    }
  }

  const markerWidth = probeWidth(
    appearanceFontStack(preferences.sans, DEFAULT_SANS_FONT_STACK),
    LIST_MARKER_PROBE_TEXT,
  );
  if (markerWidth === null) {
    root.style.removeProperty("--list-marker-sans");
  } else {
    root.style.setProperty("--list-marker-sans", `${(markerWidth / PROBE_FONT_SIZE).toFixed(3)}em`);
  }

  root.style.fontSize = `${clampInterfaceFontSize(preferences.sizeInterface)}px`;
  root.style.setProperty(
    "--font-size-prompt",
    preferences.separate ? `${clampPromptFontSize(preferences.sizePrompt)}px` : "var(--text-sm)",
  );
  const code = clampCodeFontSize(preferences.sizeCode);
  root.style.setProperty("--font-size-code", `${code}px`);
  root.style.setProperty("--diffs-font-size", `${code}px`);

  if (preferences.smoothing) {
    root.style.setProperty("-webkit-font-smoothing", "antialiased");
  } else {
    root.style.removeProperty("-webkit-font-smoothing");
  }
}

function clampFontSize(value: number, minimum: number, maximum: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.round(value)));
}

function clampInterfaceFontSize(value: number): number {
  return clampFontSize(
    value,
    MIN_INTERFACE_FONT_SIZE,
    MAX_INTERFACE_FONT_SIZE,
    DEFAULT_INTERFACE_FONT_SIZE,
  );
}

function clampPromptFontSize(value: number): number {
  return clampFontSize(value, MIN_PROMPT_FONT_SIZE, MAX_PROMPT_FONT_SIZE, DEFAULT_PROMPT_FONT_SIZE);
}

function clampCodeFontSize(value: number): number {
  return clampFontSize(value, MIN_CODE_FONT_SIZE, MAX_CODE_FONT_SIZE, DEFAULT_CODE_FONT_SIZE);
}

const FONT_PROBE_TEXT = "mmmmmmmmMMWli1O0@# fjord";
// The widest single-digit `ol` marker; CSS can't measure it to size the list gutter.
const LIST_MARKER_PROBE_TEXT = "0. ";
const PROBE_FONT_SIZE = 16;
const GENERIC_PROBE_FAMILIES = ["monospace", "serif", "sans-serif"] as const;
const GENERIC_KEYWORD_RE = /^(system-ui|sans-serif|serif|monospace|ui-monospace)$/i;
let fontProbeContext: CanvasRenderingContext2D | null | undefined;

function getFontProbeContext(): CanvasRenderingContext2D | null {
  if (fontProbeContext === undefined) {
    fontProbeContext = document.createElement("canvas").getContext("2d");
  }
  return fontProbeContext;
}

function probeWidth(fontList: string, text = FONT_PROBE_TEXT): number | null {
  const context = getFontProbeContext();
  if (context === null) return null;
  context.font = `${PROBE_FONT_SIZE}px ${fontList}`;
  return context.measureText(text).width;
}

interface DomProbeSpec {
  readonly fontFamily: string;
  readonly text: string;
  readonly fontSize: number;
  readonly fontStyle?: "normal" | "italic";
  readonly fontWeight?: "400" | "700";
}

function measureDomProbeWidths(probes: readonly DomProbeSpec[]): number[] | null {
  try {
    const body = document.body;
    if (!body) return null;
    const container = document.createElement("div");
    container.style.cssText =
      "position:fixed;left:-9999px;top:0;visibility:hidden;pointer-events:none;white-space:pre;line-height:normal;letter-spacing:0;word-spacing:0;text-transform:none;font-kerning:none;font-variant-ligatures:none;font-feature-settings:normal;";
    const spans = probes.map((probe) => {
      const line = document.createElement("div");
      const span = document.createElement("span");
      span.style.fontFamily = probe.fontFamily;
      span.style.fontSize = `${probe.fontSize}px`;
      if (probe.fontStyle !== undefined) span.style.fontStyle = probe.fontStyle;
      if (probe.fontWeight !== undefined) span.style.fontWeight = probe.fontWeight;
      span.textContent = probe.text;
      line.appendChild(span);
      container.appendChild(line);
      return span;
    });
    body.appendChild(container);
    try {
      return spans.map((span) => span.getBoundingClientRect().width);
    } finally {
      container.remove();
    }
  } catch {
    return null;
  }
}

function widthsMatch(left: number, right: number): boolean {
  return Math.abs(left - right) < 0.01;
}

function isFontFamilyAvailableInCanvas(families: string): boolean {
  for (const generic of GENERIC_PROBE_FAMILIES) {
    const baseline = probeWidth(generic);
    const candidate = probeWidth(`${families}, ${generic}`);
    if (baseline === null || candidate === null) return false;
    if (candidate !== baseline) return true;
  }
  return false;
}

function isFontFamilyAvailableInDom(families: string): boolean {
  const widths = measureDomProbeWidths(
    GENERIC_PROBE_FAMILIES.flatMap((generic) => [
      { fontFamily: generic, text: FONT_PROBE_TEXT, fontSize: 100 },
      { fontFamily: `${families}, ${generic}`, text: FONT_PROBE_TEXT, fontSize: 100 },
    ]),
  );
  if (widths === null) return false;
  for (let index = 0; index < GENERIC_PROBE_FAMILIES.length; index += 1) {
    const baseline = widths[index * 2];
    const candidate = widths[index * 2 + 1];
    if (
      baseline !== undefined &&
      candidate !== undefined &&
      baseline > 0 &&
      candidate > 0 &&
      !widthsMatch(baseline, candidate)
    ) {
      return true;
    }
  }
  return false;
}

/** Probes canvas metrics (with DOM fallback when canvas hides local fonts) because document.fonts.check() accepts uninstalled families. */
export function isFontFamilyAvailable(family: string): boolean {
  const families = cssFontFamilies(family);
  if (families === null) return false;
  if (GENERIC_KEYWORD_RE.test(families)) return true;
  try {
    return isFontFamilyAvailableInCanvas(families) || isFontFamilyAvailableInDom(families);
  } catch {
    return false;
  }
}

const MONOSPACE_PROBE_VARIANTS = [
  { canvas: "normal 400", style: "normal", weight: "400" },
  { canvas: "normal 700", style: "normal", weight: "700" },
  { canvas: "italic 400", style: "italic", weight: "400" },
  { canvas: "italic 700", style: "italic", weight: "700" },
] as const;
const MONOSPACE_PROBE_GLYPHS = ["i", "M", "W", "0", "@", "#", ".", " "] as const;
const MONOSPACE_ADVANCE_TOLERANCE = 0.01;
// DOM getBoundingClientRect() quantizes widths to 1/64px or 1/60px layout units.
const MONOSPACE_DOM_ADVANCE_TOLERANCE = 0.05;

function areFontAdvancesMonospace(
  advances: readonly number[],
  tolerance = MONOSPACE_ADVANCE_TOLERANCE,
): boolean {
  const reference = advances[0];
  if (
    reference === undefined ||
    reference <= 0 ||
    advances.some((advance) => !Number.isFinite(advance) || advance <= 0)
  ) {
    return true;
  }
  return advances.every((advance) => Math.abs(advance - reference) < tolerance);
}

function isMonospaceFamilyInDom(families: string): boolean | null {
  const fontFamily = `${families}, monospace`;
  const widths = measureDomProbeWidths(
    MONOSPACE_PROBE_VARIANTS.flatMap((variant) =>
      MONOSPACE_PROBE_GLYPHS.map((glyph) => ({
        fontFamily,
        text: glyph,
        fontSize: 32,
        fontStyle: variant.style,
        fontWeight: variant.weight,
      })),
    ),
  );
  if (widths === null) return null;
  const glyphCount = MONOSPACE_PROBE_GLYPHS.length;
  for (let index = 0; index < MONOSPACE_PROBE_VARIANTS.length; index += 1) {
    const advances = widths.slice(index * glyphCount, (index + 1) * glyphCount);
    if (!areFontAdvancesMonospace(advances, MONOSPACE_DOM_ADVANCE_TOLERANCE)) return false;
  }
  return true;
}

function needsDomMonospaceProbe(familyList: readonly string[]): boolean {
  for (const entry of familyList) {
    if (GENERIC_KEYWORD_RE.test(entry)) return false;
    if (isFontFamilyAvailableInCanvas(entry)) return false;
    if (isFontFamilyAvailableInDom(entry)) return true;
  }
  return false;
}

export function isMonospaceFamily(family: string): boolean {
  const familyList = parseCssFontFamilies(family);
  if (familyList.length === 0) return true;
  const families = familyList.join(", ");
  try {
    const context = getFontProbeContext();
    if (context === null || needsDomMonospaceProbe(familyList)) {
      const domResult = isMonospaceFamilyInDom(families);
      if (domResult !== null) return domResult;
      if (context === null) return true;
    }
    for (const variant of MONOSPACE_PROBE_VARIANTS) {
      context.font = `${variant.canvas} 32px ${families}, monospace`;
      const advances = MONOSPACE_PROBE_GLYPHS.map((glyph) => context.measureText(glyph).width);
      if (!areFontAdvancesMonospace(advances)) return false;
    }
    return true;
  } catch {
    return true;
  }
}

const SANS_GENERIC_CANDIDATES = [
  "Segoe UI",
  "Roboto",
  "Noto Sans",
  "Ubuntu",
  "Cantarell",
  "DejaVu Sans",
  "Liberation Sans",
  "Helvetica Neue",
  "Arial",
] as const;
const MONO_GENERIC_CANDIDATES = [
  "Menlo",
  "Consolas",
  "Cascadia Mono",
  "DejaVu Sans Mono",
  "Ubuntu Mono",
  "Liberation Mono",
  "Noto Sans Mono",
  "Roboto Mono",
  "Monaco",
  "Courier New",
] as const;

const GENERIC_PROBE_TEXT = "RagIl10O@ fjord quiz";

// Canvas generic-family mappings can differ from CSS, so measure the DOM.
function measureDomProbeWidth(fontFamily: string): number | null {
  const widths = measureDomProbeWidths([{ fontFamily, text: GENERIC_PROBE_TEXT, fontSize: 100 }]);
  const width = widths?.[0];
  return width !== undefined && width > 0 ? width : null;
}

function resolveGenericFamilyLabel(generic: string): string | null {
  const lower = generic.toLowerCase();
  if (lower === "serif") return null;
  const monoLike = lower === "ui-monospace" || lower === "monospace";
  const genericWidth = measureDomProbeWidth(generic);
  if (genericWidth === null) return null;
  for (const candidate of monoLike ? MONO_GENERIC_CANDIDATES : SANS_GENERIC_CANDIDATES) {
    if (!isFontFamilyAvailable(candidate)) continue;
    const candidateWidth = measureDomProbeWidth(`"${candidate}"`);
    if (candidateWidth !== null && widthsMatch(genericWidth, candidateWidth)) {
      return candidate;
    }
  }
  // Unnameable Apple faces need -apple-system metrics to distinguish the UI face from SF Mono.
  if (/mac|iphone|ipad|ipod/i.test(navigator.platform)) {
    const systemWidth = measureDomProbeWidth("-apple-system");
    if (systemWidth !== null && widthsMatch(genericWidth, systemWidth)) return "SF Pro";
    return monoLike ? "SF Mono" : "SF Pro";
  }
  return null;
}

// Synthetic Apple labels are not necessarily available as named CSS families.
export function displayFontFamily(family: string): string {
  const label = family
    .trim()
    .replace(/^(['"])(.*)\1$/, "$2")
    .trim()
    .toLowerCase();
  if (label === "sf pro") return appearanceFontStack(family, DEFAULT_SANS_FONT_STACK);
  if (label === "sf mono") return DEFAULT_CODE_FONT_STACK;
  return cssFontFamilies(family) ?? "";
}

export function resolveDefaultFamilyLabel(stack: string): string | null {
  for (const raw of stack.split(",")) {
    const family = raw.trim().replace(/^(['"])(.*)\1$/, "$2");
    if (family.length === 0) continue;
    if (
      /^(system-ui|sans-serif|serif|monospace|ui-monospace|-apple-system|BlinkMacSystemFont)$/i.test(
        family,
      )
    ) {
      const resolved = resolveGenericFamilyLabel(family);
      if (resolved !== null) return resolved;
      continue;
    }
    if (isFontFamilyAvailable(family)) return family;
  }
  return null;
}

export interface InstalledFontFamiliesResult {
  readonly families: readonly string[];
  readonly status: "granted" | "denied" | "unsupported";
}

let installedFamiliesCache: InstalledFontFamiliesResult | null = null;

/** Call from a user gesture; the first call prompts for local-fonts permission. */
export async function queryInstalledFontFamilies(): Promise<InstalledFontFamiliesResult> {
  if (installedFamiliesCache !== null) return installedFamiliesCache;
  const query = (
    window as Window & {
      queryLocalFonts?: () => Promise<ReadonlyArray<{ readonly family: string }>>;
    }
  ).queryLocalFonts;
  if (typeof query !== "function") {
    installedFamiliesCache = { families: [], status: "unsupported" };
    return installedFamiliesCache;
  }
  try {
    const fonts = await query.call(window);
    const families = [...new Set(fonts.map((font) => font.family))]
      // Dot-prefixed macOS UI faces often refuse to render in web content.
      .filter((family) => !family.startsWith("."))
      .sort((left, right) => left.localeCompare(right));
    // Denied access can return an empty list instead of throwing.
    if (families.length === 0) return { families: [], status: "denied" };
    installedFamiliesCache = { families, status: "granted" };
    return installedFamiliesCache;
  } catch {
    return { families: [], status: "denied" };
  }
}
