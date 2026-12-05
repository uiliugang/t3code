import type { CSSProperties, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const platform = vi.hoisted(() => ({ OS: "android" as "android" | "ios" }));

function flattenStyle(style: unknown): CSSProperties | undefined {
  if (!style) return undefined;
  if (typeof style === "function") return flattenStyle(style({ pressed: false }));
  if (Array.isArray(style)) {
    const merged: CSSProperties = {};
    for (const entry of style) {
      const next = flattenStyle(entry);
      if (next) Object.assign(merged, next);
    }
    return merged;
  }
  return style as CSSProperties;
}

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return platform.OS;
    },
  },
  useWindowDimensions: () => ({ width: 412, height: 915, scale: 3, fontScale: 1 }),
  View: ({
    children,
    className,
    style,
  }: {
    children?: ReactNode;
    className?: string;
    style?: unknown;
  }) => (
    <div data-class={className} style={flattenStyle(style)}>
      {children}
    </div>
  ),
  Pressable: ({
    children,
    className,
    style,
  }: {
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    className?: string;
    style?: unknown;
  }) => (
    <button data-class={className} style={flattenStyle(style)}>
      {typeof children === "function" ? children({ pressed: false }) : children}
    </button>
  ),
}));
vi.mock("uniwind", () => ({
  useResolveClassNames: () => ({ backgroundColor: "#111111" }),
}));
vi.mock("./AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <i data-symbol={name}>{name}</i>,
}));
vi.mock("./AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("./RadioIndicator", () => ({
  RadioIndicator: ({ selected }: { selected: boolean }) => <span data-radio={String(selected)} />,
}));
vi.mock("./RowPressable", () => ({
  RowPressable: ({
    children,
    className,
    style,
  }: {
    children?: ReactNode;
    className?: string;
    style?: unknown;
  }) => (
    <div data-pressable="row" data-class={className} style={flattenStyle(style)}>
      {children}
    </div>
  ),
}));
vi.mock("./useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ smallIconSize: 16 }),
}));
vi.mock("../../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));

import { ANDROID_SHAPE } from "../../lib/designTokens";
import { ListRow } from "./ListRow";
import { NavigationRow } from "./NavigationRow";
import { PaneListItem } from "./PaneListItem.android";
import { ROW_MIN_HEIGHT } from "./listMetrics.android";

afterEach(() => {
  platform.OS = "android";
});

describe("ListRow and ListRowLayout", () => {
  it("drops pure navigation chevron and applies Material 56dp/72dp min heights on Android", () => {
    platform.OS = "android";
    const oneLine = renderToStaticMarkup(
      <ListRow label="Environments" detail="12" plain onPress={() => {}} />,
    );
    expect(oneLine).not.toContain('data-symbol="chevron.right"');
    expect(oneLine).toContain("12");
    expect(oneLine).toContain(`min-height:${ROW_MIN_HEIGHT.item}px`);
    expect(oneLine).toContain(`border-radius:${ANDROID_SHAPE.medium}px`);

    const twoLine = renderToStaticMarkup(
      <ListRow label="T3 Account" description="you@example.com" onPress={() => {}} />,
    );
    expect(twoLine).not.toContain('data-symbol="chevron.right"');
    expect(twoLine).toContain(`min-height:${ROW_MIN_HEIGHT.twoLineItem}px`);
  });

  it("keeps expand chevrons and radio indicators on Android", () => {
    platform.OS = "android";
    const expandable = renderToStaticMarkup(
      <ListRow label="Advanced" disclosure="expand" expanded={false} onPress={() => {}} />,
    );
    expect(expandable).toContain('data-symbol="chevron.down"');

    const selectable = renderToStaticMarkup(<ListRow label="Claude" selected onPress={() => {}} />);
    expect(selectable).toContain('data-radio="true"');
    expect(selectable).not.toContain('data-symbol="chevron.right"');
  });

  it("keeps iOS navigation chevron and avoids Android inline minHeight override", () => {
    platform.OS = "ios";
    const html = renderToStaticMarkup(<ListRow label="General" onPress={() => {}} />);
    expect(html).toContain('data-symbol="chevron.right"');
    expect(html).not.toContain("min-height:");
  });
});

describe("NavigationRow", () => {
  it("drops trailing chevron on Android unless trailing is supplied and enforces 56dp/72dp heights", () => {
    platform.OS = "android";
    const plain = renderToStaticMarkup(<NavigationRow title="Appearance" onPress={() => {}} />);
    expect(plain).not.toContain('data-symbol="chevron.right"');
    expect(plain).toContain(`min-height:${ROW_MIN_HEIGHT.item}px`);

    const withSubtitleAndBadge = renderToStaticMarkup(
      <NavigationRow
        title="Projects"
        subtitle="4 active"
        trailing={<span data-badge="4">4</span>}
        onPress={() => {}}
      />,
    );
    expect(withSubtitleAndBadge).toContain('data-badge="4"');
    expect(withSubtitleAndBadge).toContain(`min-height:${ROW_MIN_HEIGHT.twoLineItem}px`);
  });

  it("keeps trailing chevron on iOS", () => {
    platform.OS = "ios";
    const html = renderToStaticMarkup(<NavigationRow title="Appearance" onPress={() => {}} />);
    expect(html).toContain('data-symbol="chevron.right"');
    expect(html).not.toContain("min-height:");
  });
});

describe("PaneListItem.android", () => {
  it("uses Material 56dp item height and ANDROID_SHAPE.large corner radius", () => {
    const html = renderToStaticMarkup(
      <PaneListItem selected onPress={() => {}}>
        <span>README.md</span>
      </PaneListItem>,
    );
    expect(html).toContain(`min-height:${ROW_MIN_HEIGHT.item}px`);
    expect(html).toContain(`border-radius:${ANDROID_SHAPE.large}px`);
  });
});
