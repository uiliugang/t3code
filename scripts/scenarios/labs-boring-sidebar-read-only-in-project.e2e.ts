import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Appearance's Boring sidebar switches stay editable with an inherited project scope",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    await t3.open("/settings/general");
    await screen.getByRole("combobox", /^(?:Language|语言)$/).tap();
    await screen.getByRole("option", "English", { exact: true }).tap();
    await t3.open("/settings/projects");

    await screen.getByRole("combobox", "Project scope: All").tap();
    await screen.getByRole("option", "demo", { exact: false }).tap();
    await expect(screen.getByRole("combobox", "Project scope: demo")).toBeVisible();

    await screen.getByRole("button", "Appearance").tap();
    const boringSidebar = screen.getByRole("switch", "Boring sidebar (group by project)");
    await boringSidebar.check();
    const multilineRows = screen.getByRole("switch", "Two-line folder rows");
    await expect(multilineRows).toBeVisible();
    await multilineRows.check();
    await app.screenshot("project-selected");

    // Appearance is device-scoped, so carrying a project filter must leave both switches editable.
    await expect(
      browser.locator('[inert] [aria-label="Boring sidebar (group by project)"]'),
    ).toHaveCount(0);
    await expect(browser.locator('[inert] [aria-label="Two-line folder rows"]')).toHaveCount(0);
    await expect(boringSidebar).toHaveAttribute("aria-checked", "true");
    await expect(multilineRows).toHaveAttribute("aria-checked", "true");
  },
);
