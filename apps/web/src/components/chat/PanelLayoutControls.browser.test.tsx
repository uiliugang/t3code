import "~/index.css";

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { Globe2, Smartphone } from "lucide-react";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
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

it("renders shortcuts as plain buttons inside a surfaced group with distinct ARIA labels and resets on hide", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  const openBrowser = vi.fn();
  const openDevice = vi.fn();
  const shortcuts: NonNullable<PanelLayoutControlsProps["shortcuts"]> = [
    {
      label: "Browser",
      icon: <Globe2 className="size-4" />,
      available: true,
      onClick: openBrowser,
    },
    {
      label: "Device",
      icon: <Smartphone className="size-4" />,
      available: false,
      onClick: openDevice,
    },
  ];
  const props = baseProps({ shortcuts });
  await using screen = await render(<PanelLayoutControls {...props} />);

  const toggle = screen.getByRole("button", { name: "Toggle panel shortcuts" });
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await expect
    .element(screen.getByRole("group", { name: "Panel shortcuts" }))
    .not.toBeInTheDocument();

  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  const group = screen.getByRole("group", { name: "Panel shortcuts" });
  await expect.element(group).toBeVisible();
  expect(group.element().className).toContain("bg-background/95");
  expect(group.element().className).toContain("border");

  const browser = screen.getByRole("button", { name: "Browser" });
  const device = screen.getByRole("button", { name: "Device" });
  await expect.element(browser).toBeEnabled();
  expect(browser.element().hasAttribute("aria-pressed")).toBe(false);
  await expect.element(device).toBeDisabled();
  expect(device.element().hasAttribute("aria-pressed")).toBe(false);

  await browser.click();
  expect(openBrowser).toHaveBeenCalledOnce();

  await screen.rerender(
    <PanelLayoutControls {...baseProps({ shortcuts: undefined, rightPanelOpen: true })} />,
  );
  await expect
    .element(screen.getByRole("button", { name: "Toggle panel shortcuts" }))
    .not.toBeInTheDocument();

  await screen.rerender(<PanelLayoutControls {...props} />);
  await expect
    .element(screen.getByRole("button", { name: "Toggle panel shortcuts" }))
    .toHaveAttribute("aria-expanded", "false");
  await expect
    .element(screen.getByRole("group", { name: "Panel shortcuts" }))
    .not.toBeInTheDocument();
});

it("never renders panel shortcuts inside ThreadPanelHeaderControl", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  await using screen = await render(
    <ThreadPanelHeaderControl
      {...baseProps({
        rightPanelOpen: true,
        shortcuts: [
          {
            label: "Browser",
            icon: <Globe2 className="size-4" />,
            available: true,
            onClick: vi.fn(),
          },
        ],
      })}
    />,
  );
  await expect
    .element(screen.getByRole("button", { name: "Toggle thread details panel" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Toggle panel shortcuts" }))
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
