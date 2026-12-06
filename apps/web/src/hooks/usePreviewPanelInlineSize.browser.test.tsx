import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { usePreviewPanelInlineSize } from "./usePreviewPanelInlineSize";

const STORAGE_KEY = "test:preview-panel-inline-size";

function Panel({
  containerWidth,
  defaultWidth,
  defaultWidthFraction,
}: {
  containerWidth: number;
  defaultWidth?: number | undefined;
  defaultWidthFraction?: number | undefined;
}) {
  const { width, observeRow } = usePreviewPanelInlineSize({
    widthStorageKey: STORAGE_KEY,
    defaultWidth,
    defaultWidthFraction,
  });
  return (
    <div style={{ width: containerWidth }}>
      <div ref={(host) => (host ? observeRow(host) : undefined)} data-testid="panel-width">
        {width}
      </div>
    </div>
  );
}

function ResponsivePanel() {
  const { width, observeRow } = usePreviewPanelInlineSize({
    widthStorageKey: STORAGE_KEY,
    defaultWidthFraction: 0.5,
  });
  return (
    <div style={{ width: "80vw" }}>
      <div ref={(host) => (host ? observeRow(host) : undefined)} data-testid="panel-width">
        {width}
      </div>
    </div>
  );
}

function MeasuredRowPanel({ container }: { container: HTMLElement }) {
  const { width, observeRow } = usePreviewPanelInlineSize({
    widthStorageKey: STORAGE_KEY,
    defaultWidthFraction: 0.5,
    container,
  });
  return (
    <div ref={(host) => (host ? observeRow(host) : undefined)} data-testid="panel-width">
      {width}
    </div>
  );
}

function DragPanel({ container }: { container: HTMLElement }) {
  const { width, handlers, observeRow, resetWidth } = usePreviewPanelInlineSize({
    widthStorageKey: STORAGE_KEY,
    defaultWidthFraction: 0.5,
    container,
  });
  return (
    <div>
      <div
        role="separator"
        data-testid="resize-handle"
        style={{ width: 8, height: 20 }}
        {...handlers}
        onDoubleClick={resetWidth}
      />
      <div ref={(host) => (host ? observeRow(host) : undefined)} data-testid="panel-width">
        {width}
      </div>
    </div>
  );
}

it.each([
  { viewportWidth: 2100, storedWidth: null, expected: 700 },
  { viewportWidth: 2100, storedWidth: 480, expected: 700 },
  { viewportWidth: 2100, storedWidth: 900, expected: 900 },
  { viewportWidth: 1280, storedWidth: null, expected: 540 },
  { viewportWidth: 1280, storedWidth: 480, expected: 480 },
  { viewportWidth: 2100, storedWidth: null, defaultWidth: 900, expected: 900 },
  { viewportWidth: 2100, containerWidth: 900, storedWidth: 900, expected: 540 },
  { viewportWidth: 1200, containerWidth: 700, storedWidth: 900, expected: 360 },
])("sizes the panel for $viewportWidth px with saved width $storedWidth", async (testCase) => {
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  const previousWidth = localStorage.getItem(STORAGE_KEY);
  await using _restore = {
    async [Symbol.asyncDispose]() {
      if (previousWidth === null) localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, previousWidth);
      await page.viewport(previousViewport.width, previousViewport.height);
    },
  };
  if (testCase.storedWidth === null) localStorage.removeItem(STORAGE_KEY);
  else localStorage.setItem(STORAGE_KEY, JSON.stringify(testCase.storedWidth));
  await page.viewport(testCase.viewportWidth, 900);
  await using screen = await render(
    <Panel
      containerWidth={testCase.containerWidth ?? testCase.viewportWidth}
      defaultWidth={testCase.defaultWidth}
    />,
  );
  await expect
    .element(screen.getByTestId("panel-width"))
    .toHaveTextContent(String(testCase.expected));
  expect(localStorage.getItem(STORAGE_KEY)).toBe(
    testCase.storedWidth === null ? null : JSON.stringify(testCase.storedWidth),
  );

  if (testCase.viewportWidth === 2100 && testCase.storedWidth === 480) {
    await page.viewport(1280, 900);
    await expect.element(screen.getByTestId("panel-width")).toHaveTextContent("480");
    await page.viewport(2400, 900);
    await expect.element(screen.getByTestId("panel-width")).toHaveTextContent("800");
    expect(localStorage.getItem(STORAGE_KEY)).toBe("480");
  }
});

async function useWideViewport(width = 2000) {
  const previous = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(width, 900);
  return {
    async [Symbol.asyncDispose]() {
      await page.viewport(previous.width, previous.height);
    },
  };
}

it("splits at half the measured row on the first frame, without painting a default width", async () => {
  const previousWidth = localStorage.getItem(STORAGE_KEY);
  localStorage.removeItem(STORAGE_KEY);
  await using _viewport = await useWideViewport(1600);
  const row = document.createElement("div");
  Object.assign(row.style, { width: "1400px", height: "400px" });
  try {
    await using screen = await render(<MeasuredRowPanel container={row} />, { container: row });
    // Read synchronously: no polling, so an intermediate 540px frame would fail here.
    expect(screen.container.textContent).toBe("700");
    expect(localStorage.getItem(STORAGE_KEY)).toBe(null);
  } finally {
    if (previousWidth === null) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, previousWidth);
  }
});

it("keeps the half split as the row resizes until a width is dragged", async () => {
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  const previousWidth = localStorage.getItem(STORAGE_KEY);
  await using _restore = {
    async [Symbol.asyncDispose]() {
      if (previousWidth === null) localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, previousWidth);
      await page.viewport(previousViewport.width, previousViewport.height);
    },
  };
  localStorage.removeItem(STORAGE_KEY);
  await page.viewport(2000, 900);
  await using screen = await render(<ResponsivePanel />);
  await expect.element(screen.getByTestId("panel-width")).toHaveTextContent("800");

  await page.viewport(1600, 900);
  await expect.element(screen.getByTestId("panel-width")).toHaveTextContent("640");
  expect(localStorage.getItem(STORAGE_KEY)).toBe(null);
});

it("persists the dragged share of the row and keeps it when the row resizes", async () => {
  const previousWidth = localStorage.getItem(STORAGE_KEY);
  localStorage.removeItem(STORAGE_KEY);
  await using _viewport = await useWideViewport(1600);
  const row = document.createElement("div");
  Object.assign(row.style, { width: "1400px", height: "400px" });
  try {
    await using screen = await render(<DragPanel container={row} />, { container: row });
    const handle = screen.getByTestId("resize-handle").element();
    const pointer = { bubbles: true, cancelable: true, pointerId: 1, button: 0 };
    using _capture = vi.spyOn(handle, "setPointerCapture").mockImplementation(() => {});
    await act(() => {
      handle.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: 700 }));
      handle.dispatchEvent(new PointerEvent("pointermove", { ...pointer, clientX: 560 }));
      handle.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: 560 }));
    });

    await expect.element(screen.getByTestId("panel-width")).toHaveTextContent("840");
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    expect(stored).toBeCloseTo(0.6, 5);

    // A narrower row keeps the same share instead of the old pixel width.
    row.style.width = "1000px";
    await act(() => window.dispatchEvent(new Event("resize")));
    await expect.element(screen.getByTestId("panel-width")).toHaveTextContent("600");
  } finally {
    localStorage.removeItem(STORAGE_KEY);
    if (previousWidth !== null) localStorage.setItem(STORAGE_KEY, previousWidth);
  }
});

it("resets to the default half split on a double-click and clears the saved share", async () => {
  const previousWidth = localStorage.getItem(STORAGE_KEY);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(0.3));
  await using _viewport = await useWideViewport(1600);
  const row = document.createElement("div");
  Object.assign(row.style, { width: "1400px", height: "400px" });
  try {
    await using screen = await render(<DragPanel container={row} />, { container: row });
    await expect.element(screen.getByTestId("panel-width")).toHaveTextContent("420");

    const handle = screen.getByTestId("resize-handle").element();
    using _capture = vi.spyOn(handle, "setPointerCapture").mockImplementation(() => {});
    await userEvent.dblClick(handle);

    await expect.element(screen.getByTestId("panel-width")).toHaveTextContent("700");
    expect(localStorage.getItem(STORAGE_KEY)).toBe(null);
  } finally {
    if (previousWidth === null) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, previousWidth);
  }
});
