import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { ANDROID_SHAPE } from "../lib/designTokens";

const sizing = vi.hoisted(() => ({ scale: 1, smallIconSize: 16, buttonSize: 48 }));

vi.mock("react-native", () => ({
  Platform: {
    OS: process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios",
  },
  View: (props: {
    readonly children?: ReactNode;
    readonly className?: string;
    readonly style?: Record<string, unknown>;
  }) => (
    <div data-class={props.className} data-style={JSON.stringify(props.style)}>
      {props.children}
    </div>
  ),
  Pressable: (props: {
    readonly children?: ReactNode;
    readonly accessibilityLabel?: string;
    readonly accessibilityRole?: string;
    readonly className?: string;
    readonly style?: Record<string, unknown>;
    readonly onPress?: () => void;
  }) => (
    <button
      type="button"
      data-label={props.accessibilityLabel}
      data-role={props.accessibilityRole}
      data-class={props.className}
      data-style={JSON.stringify(props.style)}
      onClick={props.onPress}
    >
      {props.children}
    </button>
  ),
  ScrollView: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
}));

vi.mock("react-native-reanimated", () => ({
  default: {
    View: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
  },
  FadeIn: { duration: () => ({}) },
  useReducedMotion: () => true,
}));

vi.mock("./ui/AppText", () => ({
  AppText: (props: { readonly children?: ReactNode }) => <span>{props.children}</span>,
}));

vi.mock("./ui/AppSymbol", () => ({
  SymbolView: (props: { readonly name: string; readonly size: number }) => (
    <span data-symbol={props.name} data-size={String(props.size)} />
  ),
}));

vi.mock("./ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => sizing,
}));

import {
  ComposerActionButton,
  ComposerInlineControl,
  resolveComposerInlineControlMetrics,
} from "./ComposerToolbar";

const roots: Root[] = [];

afterEach(() => {
  sizing.scale = 1;
  sizing.smallIconSize = 16;
  sizing.buttonSize = 48;
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

it("resolves 20dp scaled icons, 16dp scaled chevrons, and ANDROID_SHAPE.medium on Android while preserving iOS", () => {
  expect(
    resolveComposerInlineControlMetrics("android", "regular", { scale: 1, smallIconSize: 16 }),
  ).toEqual({
    iconSize: 20,
    chevronSize: 16,
    borderRadius: ANDROID_SHAPE.medium,
  });
  expect(
    resolveComposerInlineControlMetrics("android", "regular", { scale: 1.25, smallIconSize: 20 }),
  ).toEqual({
    iconSize: 25,
    chevronSize: 20,
    borderRadius: ANDROID_SHAPE.medium,
  });
  expect(
    resolveComposerInlineControlMetrics("ios", "regular", { scale: 1, smallIconSize: 16 }),
  ).toEqual({
    iconSize: 16,
    chevronSize: 10,
    borderRadius: undefined,
  });
  expect(
    resolveComposerInlineControlMetrics("ios", "large", { scale: 1, smallIconSize: 16 }),
  ).toEqual({
    iconSize: 20,
    chevronSize: 12,
    borderRadius: undefined,
  });
});

it("applies the resolved inline control icon, chevron, and corner radius", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const isAndroid = process.env.T3_MOBILE_TEST_PLATFORM === "android";
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);

  act(() => root.render(<ComposerInlineControl icon="folder" label="Model" onPress={() => {}} />));

  const button = container.querySelector("button")!;
  if (isAndroid) {
    expect(JSON.parse(button.dataset.style ?? "{}")).toMatchObject({
      height: 48,
      minWidth: 48,
      borderRadius: ANDROID_SHAPE.medium,
    });
    expect(container.querySelector('[data-symbol="folder"]')?.getAttribute("data-size")).toBe("20");
    expect(container.querySelector('[data-symbol="chevron.down"]')?.getAttribute("data-size")).toBe(
      "16",
    );
  } else {
    expect(button.dataset.class).toContain("h-[44px]");
    expect(JSON.parse(button.dataset.style ?? "{}")).not.toHaveProperty("borderRadius");
    expect(JSON.parse(button.dataset.style ?? "{}")).not.toHaveProperty("height");
    expect(container.querySelector('[data-symbol="folder"]')?.getAttribute("data-size")).toBe("16");
    expect(container.querySelector('[data-symbol="chevron.down"]')?.getAttribute("data-size")).toBe(
      "10",
    );
  }
});

it("gives ComposerActionButton explicit 48dp touch target style on Android while preserving iOS", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const isAndroid = process.env.T3_MOBILE_TEST_PLATFORM === "android";
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);

  act(() =>
    root.render(
      <ComposerActionButton accessibilityLabel="Send" icon="arrow.up" onPress={() => {}} />,
    ),
  );

  const button = container.querySelector("button")!;
  expect(button.dataset.class).toContain("size-[44px]");
  expect(button.dataset.class).not.toContain("android:size-[48px]");
  if (isAndroid) {
    expect(JSON.parse(button.dataset.style ?? "{}")).toEqual({ width: 48, height: 48 });
  } else {
    expect(button.dataset.style).toBeUndefined();
  }
});
