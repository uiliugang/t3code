import { EnvironmentId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("../../lib/useUiTranslation", () => ({ useUiTranslation: () => (text: string) => text }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({
    children,
    className,
    numberOfLines,
    ellipsizeMode,
  }: {
    children: ReactNode;
    className?: string;
    numberOfLines?: number;
    ellipsizeMode?: string;
  }) => (
    <span
      className={className}
      data-number-of-lines={numberOfLines}
      data-ellipsize-mode={ellipsizeMode}
    >
      {children}
    </span>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({}));
// This test drives stream startup, not the native select-menu sheet.
vi.mock("../../components/ui/ListChoiceRow", () => ({ ListChoiceRow: () => null }));
vi.mock("../../components/ui/Sheet", () => ({ Sheet: () => null }));
vi.mock("@t3tools/mobile-preview-stream", () => ({ default: "" }));
vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  View: ({
    children,
    importantForAccessibility,
  }: {
    children: ReactNode;
    importantForAccessibility?: string;
  }) => <div data-accessibility={importantForAccessibility}>{children}</div>,
  TextInput: () => null,
  Pressable: () => null,
}));
vi.mock("react-native-webview", () => ({
  WebView: ({ onMessage }: { onMessage: (event: { nativeEvent: { data: string } }) => void }) => (
    <div>
      {(["nobody", "another-viewer", "you"] as const).map((controller) => (
        <button
          key={controller}
          data-control={controller}
          onClick={() =>
            onMessage({
              nativeEvent: {
                data: JSON.stringify({
                  type: "control",
                  controller,
                  canOperate: true,
                  dialog: null,
                }),
              },
            })
          }
        >
          control-{controller}
        </button>
      ))}
      {["connecting", "streaming"].map((status) => (
        <button
          key={status}
          data-status={status}
          onClick={() =>
            onMessage({ nativeEvent: { data: JSON.stringify({ type: "status", status }) } })
          }
        >
          {status}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("expo-clipboard", () => ({}));
// composerImages pulls uuid, whose expo-crypto import boots the native expo runtime.
vi.mock("expo-crypto", () => ({ randomUUID: () => "00000000-0000-4000-8000-000000000000" }));
vi.mock("../../components/PdfPreview", () => ({ PdfPreview: () => null }));
vi.mock("../../lib/attachmentDownload", () => ({ downloadAndShareAttachment: vi.fn() }));
vi.mock("../../lib/foreground-handoff", () => ({ beginForegroundHandoff: vi.fn() }));
vi.mock("../../state/preview", () => {
  const access = {
    httpBase: "http://preview.test/api/preview-stream",
    wsBase: "ws://preview.test/api/preview-stream",
    credentials: true,
    query: {},
  };
  return { usePreviewStreamAccess: () => ({ access, refresh() {}, retryAfter() {}, error: null }) };
});

import { PreviewStreamWebView } from "./PreviewStreamWebView";

it.each([false, true])(
  "keeps the startup deadline until a frame is painted (streaming: %s)",
  async (streaming) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <PreviewStreamWebView
            environmentId={EnvironmentId.make("preview-test")}
            threadId="thread"
            tabId="tab"
            interactive
            background="black"
          />,
        ),
      );
      act(() => container.querySelector<HTMLButtonElement>("[data-status=connecting]")!.click());
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      if (streaming)
        act(() => container.querySelector<HTMLButtonElement>("[data-status=streaming]")!.click());
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(container.textContent?.includes("Browser viewer could not start.")).toBe(!streaming);
      expect(
        [...container.querySelectorAll("button")].some(
          (button) => button.textContent === "Reconnect",
        ),
      ).toBe(!streaming);
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  },
);

it("keeps the takeover bar single-line, mounted on takeover, and disables the hidden button", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <PreviewStreamWebView
          environmentId={EnvironmentId.make("preview-test")}
          threadId="thread"
          tabId="tab"
          interactive
          background="black"
        />,
      ),
    );
    const bar = container.querySelector('[data-accessibility="auto"]');
    expect(bar).not.toBeNull();
    const statusLabel = bar?.querySelector("span");
    expect(statusLabel?.getAttribute("data-number-of-lines")).toBe("1");
    expect(statusLabel?.getAttribute("data-ellipsize-mode")).toBe("tail");
    expect(statusLabel?.className).toContain("flex-1");

    const takeControlButton = () =>
      [...bar!.querySelectorAll("button")].find((button) => button.textContent === "Take control");

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-control="nobody"]')!.click(),
    );
    expect(takeControlButton()?.disabled).toBe(false);

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-control="another-viewer"]')!.click(),
    );
    expect(takeControlButton()?.disabled).toBe(true);

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-control="you"]')!.click(),
    );
    expect(container.querySelector('[data-accessibility="no-hide-descendants"]')).toBe(bar);
    expect(takeControlButton()?.disabled).toBe(true);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
