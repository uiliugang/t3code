import {
  DEFAULT_CLIENT_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { initializeI18n } from "../../i18n/initializeI18n";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ModelPickerSidebar } from "./ModelPickerSidebar";

const codexId = ProviderInstanceId.make("codex");
const claudeId = ProviderInstanceId.make("claudeAgent");
const hiddenId = ProviderInstanceId.make("hidden-provider");

const instanceEntries = deriveProviderInstanceEntries([
  {
    instanceId: codexId,
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-30T00:00:00.000Z",
    models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  },
  {
    instanceId: claudeId,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-30T00:00:00.000Z",
    models: [{ slug: "claude-opus-5-5", name: "Claude Opus", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  },
]);

it("hides the vertical selection indicator instead of highlighting Favorites when the selected provider is not visible", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  initializeI18n();

  await using screen = await render(
    <ModelPickerSidebar
      orientation="vertical"
      showFavorites
      selectedInstanceId={hiddenId}
      instanceEntries={instanceEntries}
      onSelectInstance={() => {}}
      onFocusSearch={() => {}}
    />,
  );

  expect(
    screen.container.querySelector('[data-model-picker-selected-indicator="true"]'),
  ).toBeNull();
  await expect
    .element(screen.getByRole("button", { name: "Favorites", exact: true }))
    .toHaveAttribute("aria-pressed", "false");

  await screen.rerender(
    <ModelPickerSidebar
      orientation="vertical"
      showFavorites
      selectedInstanceId="favorites"
      instanceEntries={instanceEntries}
      onSelectInstance={() => {}}
      onFocusSearch={() => {}}
    />,
  );
  const favoritesIndicator = screen.container.querySelector<HTMLElement>(
    '[data-model-picker-selected-indicator="true"]',
  );
  expect(favoritesIndicator).not.toBeNull();
  const favoritesTop = Number.parseFloat(favoritesIndicator!.style.top);

  await screen.rerender(
    <ModelPickerSidebar
      orientation="vertical"
      showFavorites
      selectedInstanceId={codexId}
      instanceEntries={instanceEntries}
      onSelectInstance={() => {}}
      onFocusSearch={() => {}}
    />,
  );
  const codexIndicator = screen.container.querySelector<HTMLElement>(
    '[data-model-picker-selected-indicator="true"]',
  );
  expect(codexIndicator).not.toBeNull();
  expect(Number.parseFloat(codexIndicator!.style.top)).toBeGreaterThan(favoritesTop);
});

it("scrolls the horizontal provider row when the providers overflow", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  initializeI18n();
  const manyEntries = deriveProviderInstanceEntries(
    Array.from({ length: 12 }, (_, index) => ({
      instanceId: ProviderInstanceId.make(`codex_${index + 1}`),
      driver: ProviderDriverKind.make("codex"),
      displayName: `Codex ${index + 1}`,
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt: "2026-11-30T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    })),
  );
  const container = document.createElement("div");
  container.style.width = "180px";
  await using screen = await render(
    <ModelPickerSidebar
      orientation="horizontal"
      selectedInstanceId={manyEntries[0]!.instanceId}
      instanceEntries={manyEntries}
      onSelectInstance={() => {}}
      onFocusSearch={() => {}}
    />,
    { container, locale: "en" },
  );

  const row = screen.container.querySelector<HTMLElement>('[data-model-picker-sidebar="true"]');
  expect(row).not.toBeNull();
  expect(row!.scrollWidth).toBeGreaterThan(row!.clientWidth);
  row!.scrollLeft = row!.scrollWidth;
  expect(row!.scrollLeft).toBeGreaterThan(0);
});

it("shows the Add provider action at the end of the horizontal provider row", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  initializeI18n();
  let addProviderCalls = 0;
  await using screen = await render(
    <ModelPickerSidebar
      orientation="horizontal"
      selectedInstanceId={codexId}
      instanceEntries={instanceEntries}
      onSelectInstance={() => {}}
      onFocusSearch={() => {}}
      onAddProvider={() => {
        addProviderCalls += 1;
      }}
    />,
    { locale: "en" },
  );

  const addProviderButton = screen.getByRole("button", { name: "Add provider", exact: true });
  await addProviderButton.click();
  expect(addProviderCalls).toBe(1);
});
