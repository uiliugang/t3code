import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";

import { act, render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { isPrivacyModeEnabled, setPrivacyModeEnabled } from "../../privacy/privacyMode";
import { ProjectLabel } from "../ProjectLabel";
import { SidebarChromeFooter } from "./SidebarChrome";
import { SIDEBAR_PREFERENCES_KEY } from "./sidebarPreferences";
import { SidebarProvider } from "../ui/sidebar";

vi.mock("../../state/environments", async (original) => ({
  ...(await original<typeof import("../../state/environments")>()),
  useConnectedEnvironmentIds: () => [],
  usePullRequestsSupported: () => true,
}));
vi.mock("./SidebarHostPressureWarning", () => ({ SidebarHostPressureWarning: () => null }));
vi.mock("./SidebarProviderUpdatePill", () => ({ SidebarProviderUpdatePill: () => null }));
vi.mock("./SidebarThreadUndoNotice", () => ({ SidebarThreadUndoNotice: () => null }));
vi.mock("./SidebarUpdatePill", () => ({
  SidebarUpdateArchitectureWarning: () => null,
  SidebarUpdatePill: () => null,
}));

async function renderFooter() {
  return render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <div className="w-64">
          <SidebarChromeFooter />
        </div>
      </SidebarProvider>
    </AppAtomRegistryProvider>,
  );
}

function cleanup() {
  localStorage.removeItem(SIDEBAR_PREFERENCES_KEY);
  setPrivacyModeEnabled(false);
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
}

/** Opens the ellipsis menu from the keyboard, as a keyboard-only user would. */
async function openShortcutsMenu(name = "Sidebar shortcuts", item = "Privacy mode") {
  const trigger = page.getByRole("button", { name });
  trigger.element().focus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(page.getByRole("menuitemcheckbox", { name: item })).toBeVisible();
  return trigger;
}

async function closeMenu() {
  await userEvent.keyboard("{Escape}");
}

it("keeps privacy mode inside the shortcuts menu until it is on", async () => {
  using _cleanup = { [Symbol.dispose]: cleanup };
  await using screen = await renderFooter();

  // Off by default: no standalone eye button, only the menu item.
  expect(screen.container.querySelector('button[aria-label="Turn off privacy mode"]')).toBeNull();
  const trigger = await openShortcutsMenu();
  const item = page.getByRole("menuitemcheckbox", { name: "Privacy mode" });
  await expect.element(item).toHaveAttribute("aria-checked", "false");

  // Keyboard on the highlighted menu item turns it on, closes the menu and shows the active icon.
  item.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
  const active = screen.getByRole("button", { name: "Turn off privacy mode" });
  await expect.element(active).toBeVisible();
  await expect.element(active).toHaveAttribute("aria-pressed", "true");
  // The CSS mask keys off the root attribute, not React state.
  expect(document.documentElement.dataset.privacyMode).toBe("on");

  // The menu reflects the selected state while the icon is showing.
  await openShortcutsMenu();
  await expect
    .element(page.getByRole("menuitemcheckbox", { name: "Privacy mode" }))
    .toHaveAttribute("aria-checked", "true");
  await closeMenu();

  // Exiting from the icon retracts it into the menu and returns focus to the trigger.
  await screen.getByRole("button", { name: "Turn off privacy mode" }).click();
  expect(screen.container.querySelector('button[aria-label="Turn off privacy mode"]')).toBeNull();
  expect(document.documentElement.dataset.privacyMode).toBeUndefined();
  await expect.element(trigger).toHaveFocus();
  await openShortcutsMenu();
  await expect
    .element(page.getByRole("menuitemcheckbox", { name: "Privacy mode" }))
    .toHaveAttribute("aria-checked", "false");
});

it("localizes the menu action and the accessible exit label", async () => {
  using _cleanup = { [Symbol.dispose]: cleanup };
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "zh-CN" });
  await using screen = await renderFooter();

  await openShortcutsMenu("侧栏快捷入口", "隐私模式");
  await page.getByRole("menuitemcheckbox", { name: "隐私模式" }).click();
  await expect.element(screen.getByRole("button", { name: "关闭隐私模式" })).toBeVisible();
  await screen.getByRole("button", { name: "关闭隐私模式" }).click();
  expect(screen.container.querySelector('button[aria-label="关闭隐私模式"]')).toBeNull();
});

it("tags the three masked regions and leaves them mounted across toggles", async () => {
  using _cleanup = { [Symbol.dispose]: cleanup };
  await using screen = await render(
    <div>
      <ProjectLabel name="SENTINEL PROJECT" project={{ isScratch: false }} />
      <span data-privacy="title">SENTINEL TITLE</span>
      <span data-privacy="message">SENTINEL MESSAGE</span>
    </div>,
  );

  // Real components render the real text and only tag it; CSS does the masking.
  const projectName = screen.container.querySelector('[data-privacy="project"]');
  expect(projectName).not.toBeNull();
  expect(projectName?.textContent).toContain("SENTINEL PROJECT");

  await act(() => setPrivacyModeEnabled(true));
  expect(isPrivacyModeEnabled()).toBe(true);
  expect(document.documentElement.dataset.privacyMode).toBe("on");
  // The markers stay in the DOM, so an on/off toggle never remounts or reflows the text.
  expect(screen.container.querySelector('[data-privacy="title"]')).not.toBeNull();
  expect(screen.container.querySelector('[data-privacy="message"]')).not.toBeNull();

  await act(() => setPrivacyModeEnabled(false));
  expect(document.documentElement.dataset.privacyMode).toBeUndefined();
});
