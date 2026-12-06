import "~/index.css";

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { Globe2 } from "lucide-react";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { getWorkspaceFocusRequestVersion, startWorkspaceFocus } from "../../lib/workspaceFocus";
import {
  PanelLayoutControls,
  ThreadPanelHeaderControl,
  type PanelLayoutControlsProps,
} from "./PanelLayoutControls";

function baseProps(overrides: Partial<PanelLayoutControlsProps> = {}): PanelLayoutControlsProps {
  return {
    terminalAvailable: true,
    terminalOpen: false,
    terminalShortcutLabel: null,
    threadPanelOpen: false,
    threadPanelPresentation: "inline",
    threadPanelShortcutLabel: null,
    rightPanelAvailable: true,
    rightPanelOpen: false,
    rightPanelShortcutLabel: null,
    onToggleTerminal: vi.fn(),
    onToggleThreadPanel: vi.fn(),
    onToggleRightPanel: vi.fn(),
    ...overrides,
  };
}

function shortcutsFixture(
  entries: {
    label: string;
    shortcut?: string;
    available?: boolean;
    onClick?: () => void;
  }[],
): NonNullable<PanelLayoutControlsProps["shortcuts"]> {
  return entries.map((entry) => ({
    label: entry.label,
    icon: <Globe2 className="size-4" />,
    shortcut: entry.shortcut ?? "B",
    available: entry.available ?? true,
    onClick: entry.onClick ?? vi.fn(),
  }));
}

/** A titlebar strip whose controls hug the inline end, as `WorkspaceTitlebarControls` does. */
function rightAlignedTitlebar(width: string): HTMLDivElement {
  const container = document.createElement("div");
  Object.assign(container.style, {
    display: "flex",
    justifyContent: "flex-end",
    alignItems: "center",
    width,
    height: "52px",
  });
  return container;
}

async function useViewport(width: number, height: number) {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(width, height);
  return { [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height) };
}

describe("split panel launcher", () => {
  it("opens in place as a labelled menu with icons, names and shortcut hints", async () => {
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
    const openBrowser = vi.fn();
    const openDevice = vi.fn();
    const shortcuts = shortcutsFixture([
      { label: "Browser", shortcut: "B", onClick: openBrowser },
      { label: "Device", shortcut: "M", available: false, onClick: openDevice },
    ]);
    await using screen = await render(<PanelLayoutControls {...baseProps({ shortcuts })} />, {
      container: rightAlignedTitlebar("100vw"),
    });

    const trigger = screen.getByRole("button", { name: "Open in split panel" });
    const before = trigger.element().getBoundingClientRect();
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();

    await trigger.click();

    const menu = page.getByRole("menu");
    await expect.element(menu).toBeVisible();
    // The trigger stays exactly where it was; the menu grows downward from it.
    const after = trigger.element().getBoundingClientRect();
    expect(Math.abs(after.left - before.left)).toBeLessThan(0.5);
    expect(Math.abs(after.right - before.right)).toBeLessThan(0.5);

    const browser = page.getByRole("menuitem", { name: /Browser/ });
    const device = page.getByRole("menuitem", { name: /Device/ });
    await expect.element(browser).toBeVisible();
    expect(browser.element().textContent).toContain("Browser");
    expect(browser.element().textContent).toContain("B");
    expect(device.element().getAttribute("aria-disabled")).toBe("true");

    await browser.click();
    expect(openBrowser).toHaveBeenCalledOnce();
    expect(openDevice).not.toHaveBeenCalled();
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  });

  it("closes on a second trigger click, on Escape, and on a click outside", async () => {
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
    await using screen = await render(
      <PanelLayoutControls {...baseProps({ shortcuts: shortcutsFixture([{ label: "Browser" }]) })} />,
      { container: rightAlignedTitlebar("100vw") },
    );

    const trigger = screen.getByRole("button", { name: "Open in split panel" });
    await trigger.click();
    await expect.element(page.getByRole("menu")).toBeVisible();
    await trigger.click();
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();

    await trigger.click();
    await expect.element(page.getByRole("menu")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();

    await trigger.click();
    await expect.element(page.getByRole("menu")).toBeVisible();
    await userEvent.click(document.body);
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  });

  it("keeps the menu on screen in a narrow window", async () => {
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
    await using _viewport = await useViewport(390, 844);
    const shortcuts = shortcutsFixture([
      { label: "Browser" },
      { label: "Terminal" },
      { label: "Files" },
      { label: "Diff" },
      { label: "Pull request" },
      { label: "Linked items" },
      { label: "Device" },
      { label: "Side chat" },
    ]);
    await using screen = await render(<PanelLayoutControls {...baseProps({ shortcuts })} />, {
      container: rightAlignedTitlebar("100vw"),
    });

    await screen.getByRole("button", { name: "Open in split panel" }).click();
    const menu = page.getByRole("menu").element();
    const rect = menu.getBoundingClientRect();
    expect(rect.left).toBeGreaterThanOrEqual(0);
    expect(rect.right).toBeLessThanOrEqual(window.innerWidth);
  });

  it("offers the launcher whether the split is collapsed or open", async () => {
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
    const shortcuts = shortcutsFixture([{ label: "Browser" }]);
    await using screen = await render(
      <PanelLayoutControls {...baseProps({ shortcuts, rightPanelOpen: false })} />,
    );
    await expect
      .element(screen.getByRole("button", { name: "Open in split panel" }))
      .toBeVisible();

    await screen.rerender(
      <PanelLayoutControls {...baseProps({ shortcuts, rightPanelOpen: true })} />,
    );
    await expect
      .element(screen.getByRole("button", { name: "Open in split panel" }))
      .toBeVisible();
  });
});

it("never renders the launcher inside ThreadPanelHeaderControl", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  await using screen = await render(
    <ThreadPanelHeaderControl
      {...baseProps({
        rightPanelOpen: true,
        shortcuts: shortcutsFixture([{ label: "Browser" }]),
      })}
    />,
  );
  await expect
    .element(screen.getByRole("button", { name: "Toggle thread details panel" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Open in split panel" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Toggle right panel" }))
    .not.toBeInTheDocument();
});

function Workspace() {
  const [open, setOpen] = useState(true);
  return (
    <div>
      <div data-workspace-area="composer">
        <input aria-label="Message main thread" />
      </div>
      <PanelLayoutControls
        showThreadPanelControl={false}
        showTerminalControl={false}
        terminalAvailable={false}
        terminalOpen={false}
        terminalShortcutLabel={null}
        threadPanelOpen={false}
        threadPanelPresentation="inline"
        threadPanelShortcutLabel={null}
        rightPanelAvailable
        rightPanelOpen={open}
        rightPanelShortcutLabel={null}
        onToggleTerminal={() => {}}
        onToggleThreadPanel={() => {}}
        onToggleRightPanel={() => setOpen((value) => !value)}
      />
      {open ? (
        <div data-workspace-area="panel">
          <input aria-label="Message side chat" />
        </div>
      ) : null}
    </div>
  );
}

describe("PanelLayoutControls right panel toggle", () => {
  it("focuses the chat composer when a click closes the panel from inside it", async () => {
    using _focus = {
      [Symbol.dispose]: startWorkspaceFocus({ subscribe: () => () => {} } as never),
    };
    await using screen = await render(<Workspace />);
    await userEvent.click(screen.getByRole("textbox", { name: "Message side chat" }));

    await userEvent.click(screen.getByRole("button", { name: "Toggle right panel" }));

    await expect
      .element(screen.getByRole("textbox", { name: "Message main thread" }))
      .toHaveFocus();
  });

  it("keeps focus on the toggle when a keyboard close follows a press released off it", async () => {
    using _focus = {
      [Symbol.dispose]: startWorkspaceFocus({ subscribe: () => () => {} } as never),
    };
    await using screen = await render(<Workspace />);
    const toggle = screen.getByRole("button", { name: "Toggle right panel" });
    await userEvent.click(screen.getByRole("textbox", { name: "Message side chat" }));
    await act(() =>
      toggle.element().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })),
    );
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    await expect.element(toggle).toHaveFocus();

    const focusRequests = getWorkspaceFocusRequestVersion();

    await userEvent.keyboard("{Enter}");

    await expect
      .element(screen.getByRole("textbox", { name: "Message side chat" }))
      .not.toBeInTheDocument();
    expect(getWorkspaceFocusRequestVersion()).toBe(focusRequests);
    await expect.element(toggle).toHaveFocus();
  });
});
