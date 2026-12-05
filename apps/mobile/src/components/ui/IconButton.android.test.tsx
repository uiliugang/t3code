import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  View: (props: {
    readonly children?: ReactNode;
    readonly accessible?: boolean;
    readonly accessibilityRole?: string;
    readonly accessibilityLabel?: string;
    readonly importantForAccessibility?: string;
  }) => (
    <div
      data-accessible={props.accessible !== undefined ? String(props.accessible) : undefined}
      data-role={props.accessibilityRole}
      data-label={props.accessibilityLabel}
      data-important={props.importantForAccessibility}
    >
      {props.children}
    </div>
  ),
}));

vi.mock("@expo/ui/jetpack-compose", () => {
  const ComposeButton = (props: {
    readonly onClick?: () => void;
    readonly enabled?: boolean;
    readonly modifiers?: ReadonlyArray<{ readonly kind: string; readonly value: unknown }>;
  }) => {
    const semantics = props.modifiers?.find((modifier) => modifier.kind === "semantics");
    return (
      <button
        type="button"
        disabled={props.enabled === false}
        data-content-description={
          (semantics?.value as { readonly contentDescription?: string } | undefined)
            ?.contentDescription
        }
        onClick={props.onClick}
      />
    );
  };
  return {
    IconButton: ComposeButton,
    FilledIconButton: ComposeButton,
    FilledTonalIconButton: ComposeButton,
  };
});

vi.mock("@expo/ui/jetpack-compose/modifiers", () => ({
  size: (width: number, height: number) => ({ kind: "size", value: { width, height } }),
  semantics: (value: { readonly contentDescription?: string }) => ({ kind: "semantics", value }),
}));

vi.mock("./NativeThemeHost.android", () => ({
  NativeThemeHost: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
}));

vi.mock("./useControlTheme", () => ({
  useControlTheme: () => ({
    colors: {
      "--color-primary": "#000",
      "--color-danger": "#f00",
      "--color-secondary": "#888",
      "--color-subtle-strong": "#ccc",
    },
  }),
}));

vi.mock("./useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ iconSize: 24, buttonSize: 48 }),
}));

vi.mock("./AppSymbol", () => ({
  SymbolView: () => <span data-symbol="icon" />,
}));

import { IconButton } from "./IconButton.android";

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

it("exposes a single labeled Compose button without an accessible outer wrapper", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onPress = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);

  act(() =>
    root.render(
      <IconButton accessibilityLabel="Navigate up" icon="arrow.left" onPress={onPress} />,
    ),
  );

  const wrapper = container.firstElementChild as HTMLElement | null;
  expect(wrapper?.getAttribute("data-accessible")).toBe("false");
  expect(wrapper?.getAttribute("data-role")).toBeNull();
  const buttons = container.querySelectorAll("button");
  expect(buttons).toHaveLength(1);
  expect(buttons[0]?.getAttribute("data-content-description")).toBe("Navigate up");
  act(() => buttons[0]?.click());
  expect(onPress).toHaveBeenCalledOnce();
  const iconOverlay = container.querySelector('[data-symbol="icon"]')?.parentElement;
  expect(iconOverlay?.getAttribute("data-important")).toBe("no-hide-descendants");
});

it("includes selected state in the Compose button contentDescription", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);

  act(() => root.render(<IconButton accessibilityLabel="Open files" icon="folder" selected />));

  expect(container.querySelector("button")?.getAttribute("data-content-description")).toBe(
    "Open files, selected",
  );
});
