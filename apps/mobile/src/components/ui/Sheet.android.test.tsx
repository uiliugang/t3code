import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { sheet } = vi.hoisted(() => ({ sheet: { props: {} as Record<string, unknown> } }));
vi.mock("react-native", () => ({
  View: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));
vi.mock("react-native-screens", () => ({
  FormSheet: (props: Record<string, unknown>) => {
    sheet.props = props;
    return props.children;
  },
}));
vi.mock("uniwind", () => ({ useResolveClassNames: () => ({}) }));
vi.mock("../../lib/useUiTranslation", () => ({ useUiTranslation: () => (value: string) => value }));
vi.mock("./AppBar", () => ({
  AppBar: ({ leading }: { leading?: ReactNode }) => <header data-slot="appbar">{leading}</header>,
}));
vi.mock("./AndroidScreenHeader.android", () => ({
  AndroidHeaderIconButton: ({ onPress }: { onPress: () => void }) => (
    <button onClick={onPress}>Close</button>
  ),
}));
vi.mock("./OverlayPortal", () => ({
  OverlayPortalScope: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./ScreenContent", () => ({
  ScreenContent: ({ children }: { children: ReactNode }) => (
    <section data-slot="content">{children}</section>
  ),
}));

import { Sheet } from "./Sheet.android";

it("requests dismissal before closing for the header and native gestures", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const onClose = vi.fn();
  const request = vi.fn();
  const container = document.createElement("div");
  const mounted = createRoot(container);
  try {
    act(() =>
      mounted.render(
        <Sheet halfHeight title="Test" onClose={onClose} onRequestClose={request}>
          content
        </Sheet>,
      ),
    );
    expect(sheet.props.detents).toEqual([0.5]);
    expect(sheet.props.preventNativeDismiss).toBe(true);
    act(() => container.querySelector("button")!.click());
    expect(request).toHaveBeenCalledTimes(1);
    expect(sheet.props.isOpen).toBe(true);
    act(() => (sheet.props.onNativeDismissPrevented as () => void)());
    expect(request).toHaveBeenCalledTimes(2);
    expect(sheet.props.isOpen).toBe(true);
    act(() => request.mock.lastCall![0]());
    expect(sheet.props.isOpen).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    act(() => (sheet.props.onDismiss as () => void)());
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    act(() => mounted.unmount());
  }
});

it("renders sheet content ahead of the Compose header in a reversed column for Material nested scrolling", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const mounted = createRoot(container);
  try {
    act(() =>
      mounted.render(
        <Sheet
          title="Filters"
          onClose={() => undefined}
          page={{ title: "Scope", onBack: () => undefined, children: <div data-slot="page" /> }}
        >
          <div data-slot="root" />
        </Sheet>,
      ),
    );
    const reversedColumn = container.querySelector(".flex-col-reverse");
    expect(reversedColumn).not.toBeNull();
    const slots = [...reversedColumn!.children].map((node) => node.getAttribute("data-slot"));
    expect(slots).toEqual(["content", "appbar"]);
    const contentSlots = [...reversedColumn!.children[0]!.children].map(
      (node) => node.getAttribute("data-slot") ?? node.firstElementChild?.getAttribute("data-slot"),
    );
    expect(contentSlots).toEqual(["page", "root"]);
  } finally {
    act(() => mounted.unmount());
  }
});
