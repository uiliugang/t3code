import { DEFAULT_SERVER_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  configs: new Map<string, { settings: unknown }>(),
  connected: [] as string[],
  primary: null as string | null,
}));

vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useServerConfigs: (() => state.configs) as never,
}));
vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useConnectedEnvironmentIds: (() => state.connected) as never,
  usePrimaryEnvironmentId: (() => state.primary) as never,
}));

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarNavigationSettings } from "./SidebarNavigationSettings";

const STORAGE_KEY = "t3code.hiddenNavigationEntries";
const ENV = EnvironmentId.make("env:local");

function setBotEnabled(enabled: boolean) {
  state.configs = enabled
    ? new Map([[String(ENV), { settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true } }]])
    : new Map();
  state.connected = enabled ? [String(ENV)] : [];
  state.primary = enabled ? String(ENV) : null;
}

function withCleanHiddenEntries(): Disposable {
  localStorage.removeItem(STORAGE_KEY);
  return {
    [Symbol.dispose]() {
      localStorage.removeItem(STORAGE_KEY);
    },
  };
}

describe("SidebarNavigationSettings", () => {
  it("toggles entries from the menu and resets hidden entries", async () => {
    using _cleanup = withCleanHiddenEntries();
    setBotEnabled(false);
    await page.viewport(900, 600);
    await using screen = await render(<SidebarNavigationSettings />);

    const trigger = screen.getByRole("button", { name: "Navigation entries: 3 of 3 on" });
    await expect.element(trigger).toBeVisible();
    await userEvent.click(trigger);

    const issuesItem = page.getByRole("menuitemcheckbox", { name: "Requirements & deliveries" });
    await expect.element(issuesItem).toHaveAttribute("aria-checked", "true");
    await userEvent.click(issuesItem);
    await expect.element(issuesItem).toHaveAttribute("aria-checked", "false");

    await expect
      .element(screen.getByRole("button", { name: "Navigation entries: 2 of 3 on" }))
      .toBeVisible();

    await userEvent.keyboard("{Escape}");
    const resetButton = screen.getByRole("button", { name: "Show all navigation entries" });
    await expect.element(resetButton).toBeVisible();
    await userEvent.click(resetButton);

    await expect
      .element(screen.getByRole("button", { name: "Navigation entries: 3 of 3 on" }))
      .toBeVisible();
    await expect.element(resetButton).not.toBeInTheDocument();
  });

  it("keeps both Bot and Requirements & deliveries configurable while Bot is enabled", async () => {
    using _cleanup = withCleanHiddenEntries();
    setBotEnabled(true);
    await page.viewport(900, 600);
    await using screen = await render(<SidebarNavigationSettings />);

    const trigger = screen.getByRole("button", { name: "Navigation entries: 4 of 4 on" });
    await expect.element(trigger).toBeVisible();
    await userEvent.click(trigger);

    await expect.element(page.getByRole("menuitemcheckbox", { name: "Bot" })).toBeVisible();
    await expect
      .element(page.getByRole("menuitemcheckbox", { name: "Requirements & deliveries" }))
      .toBeVisible();
  });
});
