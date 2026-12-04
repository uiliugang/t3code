import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SNOOZE_PRESETS,
  DEFAULT_UNIFIED_SETTINGS,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { useSettingsRestore } from "./SettingsPanels";
import { ThreadDetailsItemsRow } from "./ThreadDetailsItemsRow";

const state = vi.hoisted(() => ({
  settings: null as UnifiedSettings | null,
  listeners: new Set<() => void>(),
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() =>
    useSyncExternalStore(
      (listener) => {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
      () => state.settings ?? DEFAULT_UNIFIED_SETTINGS,
    )) as never,
  useUpdateScopedSettings: (() => (patch: Partial<UnifiedSettings>) => {
    state.settings = { ...(state.settings ?? DEFAULT_UNIFIED_SETTINGS), ...patch };
    for (const listener of state.listeners) listener();
  }) as never,
}));
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  readLocalApi: (() => ({ dialogs: { confirm: async () => true } })) as never,
}));

function RestoreProbe() {
  const { changedSettingLabels, restoreDefaults } = useSettingsRestore(() => {});
  return (
    <button type="button" onClick={() => void restoreDefaults()}>
      Restore: {changedSettingLabels.join(", ") || "nothing"}
    </button>
  );
}

describe("Restore device defaults", () => {
  it("resets an isolated linked-issues layout change from the thread details menu", async () => {
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      uiLanguage: "en",
      branchIssuesPlacement: "inline",
    });
    using _settings = {
      [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS),
    };
    await using screen = await render(<ThreadDetailsItemsRow />);
    const trigger = screen.getByRole("button", { name: /Thread details:/ });
    const reset = page.getByRole("menuitem", { name: "Reset to default" });
    await trigger.click();
    await expect.element(reset).toBeEnabled();
    await reset.click();
    expect(getClientSettings().branchIssuesPlacement).toBe(
      DEFAULT_CLIENT_SETTINGS.branchIssuesPlacement,
    );
    await trigger.click();
    await expect.element(reset).toBeDisabled();
  });

  it("lists and resets the Appearance rows that have their own reset button", async () => {
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      sidebarRowLayout: { top: ["time", "projectName"], middle: ["title"] },
      threadDetailsOrder: ["git", "branch"],
      branchIssuesPlacement: "inline",
      fontSmoothing: false,
    } as UnifiedSettings;
    await using screen = await render(<RestoreProbe />);

    await expect
      .element(screen.getByRole("button", { name: /Sidebar thread rows/ }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: /Font smoothing/ }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: /Thread details/ }))
      .toBeInTheDocument();
    await screen.getByRole("button").click();
    await expect.element(screen.getByRole("button", { name: "Restore: nothing" })).toBeVisible();
    expect(state.settings?.sidebarRowLayout).toEqual({});
    expect(state.settings?.threadDetailsOrder).toEqual([]);
    expect(state.settings?.branchIssuesPlacement).toBe(
      DEFAULT_UNIFIED_SETTINGS.branchIssuesPlacement,
    );
    expect(state.settings?.fontSmoothing).toBe(true);
  });

  it("does not list snooze options that only differ from the defaults in row order", async () => {
    // After 3 PM the Snooze row lists "Today 6 PM" before "In 3 hours" and saves in that order.
    const [oneHour, threeHours, today, ...later] = DEFAULT_SNOOZE_PRESETS;
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      snoozePresets: [oneHour!, today!, threeHours!, ...later],
    } as UnifiedSettings;
    await using screen = await render(<RestoreProbe />);

    await expect.element(screen.getByRole("button", { name: "Restore: nothing" })).toBeVisible();
  });
});
