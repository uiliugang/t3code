import "~/index.css";

import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { PrivacyModeShell } from "./PrivacyModeShell";

// Frameless desktop windows only move where CSS marks a drag region.
vi.mock(import("../../env"), () => ({ isElectron: true }));

// Preload publishes the macOS traffic-light inset. 90px is also the app's fallback.
const MACOS_TRAFFIC_LIGHTS_INSET = "90px";
// inset + --workspace-titlebar-control-size (1.75rem) + --workspace-titlebar-control-gap (0.75rem)
const MACOS_TITLEBAR_CONTENT_LEFT = 90 + 28 + 12;
// --workspace-controls-left (0.75rem) + the same control size and gap.
const WEB_TITLEBAR_CONTENT_LEFT = 12 + 28 + 12;

async function withMacosTrafficLightsInset() {
  document.documentElement.style.setProperty(
    "--desktop-window-controls-inset",
    MACOS_TRAFFIC_LIGHTS_INSET,
  );
  return {
    async [Symbol.asyncDispose]() {
      document.documentElement.style.removeProperty("--desktop-window-controls-inset");
    },
  };
}

async function renderShell() {
  const onExit = vi.fn();
  const screen = await render(
    <PrivacyModeShell
      currentThreadRef={null}
      onExit={onExit}
      onSelectThread={vi.fn()}
      threads={[]}
    />,
  );
  const header = screen.getByText("Privacy mode").element().parentElement!;
  return { screen, onExit, header, icon: header.querySelector("svg")! };
}

/** The aside titlebar is the first row of the merged window, so its left inset is real layout. */
function expectTitleClearOfTrafficLights(header: HTMLElement, icon: SVGSVGElement) {
  expect(header.className).toContain("drag-region");
  // The app shell is replaced, so SidebarProvider no longer defines this variable; assert the
  // resolved padding rather than the class name that only referenced it.
  expect(getComputedStyle(header).paddingLeft).toBe(`${MACOS_TITLEBAR_CONTENT_LEFT}px`);
  // Allow a sub-pixel rounding difference from the browser's layout.
  expect(icon.getBoundingClientRect().left).toBeGreaterThanOrEqual(MACOS_TITLEBAR_CONTENT_LEFT - 1);
}

it("keeps the title clear of the macOS traffic lights in the wide layout", async () => {
  await using _inset = await withMacosTrafficLightsInset();
  const { screen, onExit, header, icon } = await renderShell();
  await using _screen = screen;

  expectTitleClearOfTrafficLights(header, icon);

  const exits = screen.getByRole("button", { name: "Exit privacy mode" });
  // The main header's button sits inside the drag region but must stay clickable and focusable.
  expect(exits.nth(1).element().closest(".drag-region")).not.toBeNull();
  await userEvent.click(exits.nth(1));
  expect(onExit).toHaveBeenCalledOnce();
});

it("keeps the title clear of the macOS traffic lights when the layout stacks", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(600, 800);
  await using _viewport = {
    async [Symbol.asyncDispose]() {
      await page.viewport(viewport.width, viewport.height);
    },
  };
  await using _inset = await withMacosTrafficLightsInset();
  const { screen, header, icon } = await renderShell();
  await using _screen = screen;

  expectTitleClearOfTrafficLights(header, icon);
});

it("falls back to the workspace controls inset without the macOS traffic-light variable", async () => {
  const { screen, header, icon } = await renderShell();
  await using _screen = screen;

  expect(getComputedStyle(header).paddingLeft).toBe(`${WEB_TITLEBAR_CONTENT_LEFT}px`);
  expect(icon.getBoundingClientRect().left).toBeGreaterThanOrEqual(WEB_TITLEBAR_CONTENT_LEFT - 1);
});
