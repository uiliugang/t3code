import { act, use, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

const backListeners = vi.hoisted(() => new Set<() => boolean>());

vi.mock("react-native", () => ({
  BackHandler: {
    addEventListener: (_event: string, listener: () => boolean) => {
      backListeners.add(listener);
      return {
        remove: () => {
          backListeners.delete(listener);
        },
      };
    },
  },
  useWindowDimensions: () => ({ width: 412, height: 800, scale: 1, fontScale: 1 }),
  View: ({
    children,
    className,
    style,
  }: {
    children?: ReactNode;
    className?: string;
    style?: Record<string, unknown>;
  }) => (
    <div className={className} data-style={style ? JSON.stringify(style) : undefined}>
      {children}
    </div>
  ),
  ScrollView: ({
    children,
    nestedScrollEnabled,
    keyboardShouldPersistTaps,
  }: {
    children?: ReactNode;
    nestedScrollEnabled?: boolean;
    keyboardShouldPersistTaps?: string;
  }) => (
    <div
      data-scrollview="true"
      data-nested-scroll={String(nestedScrollEnabled)}
      data-persist-taps={keyboardShouldPersistTaps}
    >
      {children}
    </div>
  ),
  Pressable: ({
    children,
    accessible,
    accessibilityLabel,
    accessibilityRole,
    accessibilityState,
    className,
    disabled,
    onPress,
    style,
  }: {
    children?: ReactNode;
    accessible?: boolean;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { checked?: boolean; disabled?: boolean };
    className?: string;
    disabled?: boolean;
    onPress?: () => void;
    style?: Record<string, unknown>;
  }) => (
    <button
      type="button"
      className={className}
      role={accessibilityRole}
      aria-label={accessibilityLabel}
      aria-checked={accessibilityState?.checked}
      data-accessible={accessible !== undefined ? String(accessible) : undefined}
      disabled={disabled}
      data-style={style ? JSON.stringify(style) : undefined}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: ({
    children,
    behavior,
    style,
  }: {
    children?: ReactNode;
    behavior?: string;
    style?: Record<string, unknown>;
  }) => (
    <div data-keyboard-avoiding={behavior} data-style={style ? JSON.stringify(style) : undefined}>
      {children}
    </div>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 16, left: 0 }),
}));
vi.mock("./AppBar", () => ({
  AppBar: ({ title, sheet, onClose }: { title: string; sheet?: boolean; onClose?: () => void }) => {
    const inBottomSheet = use(BottomSheetContext);
    return (
      <div
        data-appbar="true"
        data-sheet={String(Boolean(sheet))}
        data-bottom-sheet={String(inBottomSheet)}
      >
        <span>{title}</span>
        {onClose ? (
          <button type="button" aria-label="Close" onClick={onClose}>
            Close
          </button>
        ) : null}
      </div>
    );
  },
}));
vi.mock("./AndroidSheetGrabber.android", () => ({
  AndroidSheetGrabber: () => <div data-grabber="true" />,
}));
vi.mock("./SearchField", () => ({
  SearchField: ({
    value,
    onChangeText,
    accessibilityLabel,
  }: {
    value: string;
    onChangeText: (value: string) => void;
    accessibilityLabel: string;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onChange={(event) => onChangeText(event.target.value)}
    />
  ),
}));
vi.mock("./RadioIndicator.android", () => ({
  RadioIndicator: ({ selected }: { selected: boolean }) => (
    <span data-radio={selected ? "on" : "off"} />
  ),
}));
vi.mock("./AppText", () => ({
  AppText: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <span className={className}>{children}</span>
  ),
}));

import { ANDROID_SHAPE } from "../../lib/designTokens";
import { AndroidSearchableScopeSheet } from "./AndroidSearchableScopeSheet.android";
import { BottomSheetContext } from "./BottomSheetContext";
import { ROW_MIN_HEIGHT } from "./listMetrics.android";
import { OverlayPortalScope } from "./OverlayPortal";

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  backListeners.clear();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

function renderSheet(props?: { onSelect?: (id: string) => void; onClose?: () => void }) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onSelect = props?.onSelect ?? vi.fn();
  const onClose = props?.onClose ?? vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);

  act(() =>
    root.render(
      <OverlayPortalScope>
        <div data-call-site="true">
          <AndroidSearchableScopeSheet
            title="Filter environments"
            searchPlaceholder="Search environments"
            searchAccessibilityLabel="Search environments"
            emptyTitle="No matching environments"
            options={[
              { id: "all", title: "All environments", selected: true },
              {
                id: "studio-1",
                title: "Studio",
                subtitle: "http://127.0.0.1:25874/",
                selected: false,
              },
              {
                id: "offline-1",
                title: "Workstation",
                subtitle: "Offline",
                selected: false,
                muted: true,
              },
            ]}
            onSelect={onSelect}
            onClose={onClose}
          />
        </div>
      </OverlayPortalScope>,
    ),
  );

  return { container, root, onSelect, onClose };
}

it("renders in OverlayPortal without mutating the call site, filters options, and uses Material row sizing", () => {
  const { container, onSelect, onClose } = renderSheet();

  const callSite = container.querySelector('[data-call-site="true"]')!;
  expect(callSite.childElementCount).toBe(0);

  const kav = container.querySelector('[data-keyboard-avoiding="padding"]')!;
  expect(JSON.parse(kav.getAttribute("data-style")!)).toEqual({ maxHeight: 680 });

  const sheetCard = kav.firstElementChild as HTMLElement;
  expect(JSON.parse(sheetCard.getAttribute("data-style")!)).toEqual({
    maxHeight: 680,
    borderTopLeftRadius: ANDROID_SHAPE.extraLarge,
    borderTopRightRadius: ANDROID_SHAPE.extraLarge,
  });

  const appBar = container.querySelector('[data-appbar="true"]')!;
  expect(appBar.getAttribute("data-sheet")).toBe("true");
  expect(appBar.getAttribute("data-bottom-sheet")).toBe("true");
  expect(appBar.textContent).toContain("Filter environments");
  expect(container.querySelector('[data-grabber="true"]')).not.toBeNull();

  const scrollView = container.querySelector('[data-scrollview="true"]')!;
  expect(scrollView.getAttribute("data-nested-scroll")).toBe("true");
  expect(scrollView.getAttribute("data-persist-taps")).toBe("handled");

  const radios = [...container.querySelectorAll('[role="radio"]')];
  expect(radios).toHaveLength(3);
  expect(JSON.parse(radios[0]!.getAttribute("data-style")!)).toEqual({
    minHeight: ROW_MIN_HEIGHT.item,
    borderRadius: ANDROID_SHAPE.medium,
  });
  expect(radios[0]!.getAttribute("aria-checked")).toBe("true");
  expect(radios[2]!.textContent).toContain("Offline");

  const input = container.querySelector("input")!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setValue.call(input, "workstation");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  const filtered = [...container.querySelectorAll('[role="radio"]')] as HTMLButtonElement[];
  expect(filtered).toHaveLength(1);
  expect(filtered[0]!.textContent).toContain("Workstation");

  act(() => filtered[0]!.click());
  expect(onSelect).toHaveBeenCalledWith("offline-1");
  expect(onClose).toHaveBeenCalledOnce();
});

it("dismisses on backdrop press, close button press, and Android hardware Back", () => {
  const { container, root, onClose } = renderSheet();

  const backdrop = container.querySelector("button.bg-backdrop") as HTMLButtonElement;
  expect(backdrop).not.toBeNull();
  expect(backdrop.getAttribute("data-accessible")).toBe("false");
  act(() => backdrop.click());
  expect(onClose).toHaveBeenCalledTimes(1);

  const closeButton = container.querySelector('button[aria-label="Close"]') as HTMLButtonElement;
  expect(closeButton).not.toBeNull();
  act(() => closeButton.click());
  expect(onClose).toHaveBeenCalledTimes(2);

  expect(backListeners.size).toBe(1);
  const [backHandler] = [...backListeners];
  let handled = false;
  act(() => {
    handled = backHandler!();
  });
  expect(handled).toBe(true);
  expect(onClose).toHaveBeenCalledTimes(3);

  act(() => root.unmount());
  expect(backListeners.size).toBe(0);
});
