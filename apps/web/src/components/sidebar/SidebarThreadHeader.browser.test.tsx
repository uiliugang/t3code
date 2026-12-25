import "~/index.css";

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarBrandWidthProbe } from "./SidebarChrome";
import { SidebarThreadHeader } from "./SidebarThreadHeader";

vi.mock("../SidebarStageBackdrop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../SidebarStageBackdrop")>()),
  useEnvironmentStageLabel: () => "Dev",
}));

it("shows active project and environment filters while inline thread search is open and restores focus on clear", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  const clearedProject = vi.fn();
  const clearedEnvironment = vi.fn();
  function Harness() {
    const inputRef = useRef<HTMLInputElement>(null);
    const [query, setQuery] = useState("");
    const [scope, setScope] = useState<string | null>("t3code");
    const [environmentScope, setEnvironmentScope] = useState<string | null>("Studio");
    return (
      <SidebarThreadHeader
        projectScope={<span>{scope ?? "All projects"}</span>}
        activeProjectScopeLabel={scope}
        onClearProjectScope={() => {
          clearedProject();
          setScope(null);
        }}
        activeEnvironmentScopeLabel={environmentScope}
        activeEnvironmentScopeIsPrivacySensitive
        onClearEnvironmentScope={() => {
          clearedEnvironment();
          setEnvironmentScope(null);
        }}
        onNewThread={() => {}}
        newThreadDisabled={false}
        newThreadShortcutLabel={null}
        onAddProject={() => {}}
        searchInputRef={inputRef}
        searchQuery={query}
        onSearchQueryChange={setQuery}
        onSearchKeyDown={() => {}}
        isSearching={query.length > 0}
        searchResultCount={0}
        activeSearchResultIndex={0}
        onClearSearch={() => setQuery("")}
      />
    );
  }

  await using screen = await render(
    <SidebarProvider>
      <Harness />
    </SidebarProvider>,
  );
  await expect.element(screen.getByText("Searching in t3code")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Environment: Studio")).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Search threads" }).click();
  await expect.element(screen.getByText("Searching in t3code")).toBeVisible();
  const envBanner = screen.getByText("Environment: Studio");
  await expect.element(envBanner).toBeVisible();
  expect(envBanner.element().getAttribute("data-privacy")).toBe("project");

  // Both clear buttons stay independently hittable on touch devices without vertical overlap.
  const touch = async (enabled: boolean) => {
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled, maxTouchPoints: 1 });
  };
  await touch(true);
  await using _touch = { [Symbol.asyncDispose]: () => touch(false) };
  const projectClearBtn = screen.getByRole("button", { name: "Show all projects" }).element();
  const envClearBtn = screen.getByRole("button", { name: "Show all environments" }).element();
  const projectBox = projectClearBtn.getBoundingClientRect();
  const envBox = envClearBtn.getBoundingClientRect();
  expect(
    document
      .elementFromPoint(projectBox.left + projectBox.width / 2, projectBox.bottom + 8)
      ?.closest("button"),
  ).toBe(projectClearBtn);
  expect(
    document.elementFromPoint(envBox.left + envBox.width / 2, envBox.top - 8)?.closest("button"),
  ).toBe(envClearBtn);
  await touch(false);

  await screen.getByRole("button", { name: "Show all environments" }).click();
  expect(clearedEnvironment).toHaveBeenCalledOnce();
  await expect.element(screen.getByText("Environment: Studio")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("combobox", { name: "Search threads" })).toHaveFocus();

  const clearButton = screen.getByRole("button", { name: "Show all projects" });
  await expect.element(clearButton).toBeVisible();
  await clearButton.click();

  expect(clearedProject).toHaveBeenCalledOnce();
  await expect.element(screen.getByText("Searching in t3code")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("combobox", { name: "Search threads" })).toHaveFocus();
});

it("reserves room in SidebarBrandWidthProbe for navigation controls and optional stage pill", async () => {
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1024, 768);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
  };
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    environmentIdentificationMode: "none",
  });
  let widthWithoutPill = 0;
  await using screen = await render(
    <div style={{ ["--workspace-titlebar-content-left" as string]: "44px" }}>
      <SidebarBrandWidthProbe
        onWidthChange={(width) => {
          widthWithoutPill = width;
        }}
      />
    </div>,
  );
  // Desktop md+ viewport renders NavigationHistoryControls (28px * 2 + 4px gap = 60px) plus left inset (44px) and right padding (8px).
  await vi.waitFor(() => expect(widthWithoutPill).toBeGreaterThanOrEqual(108));
  const baselineWidth = widthWithoutPill;

  let widthWithPill = 0;
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    environmentIdentificationMode: "pill",
  });
  await screen.rerender(
    <div style={{ ["--workspace-titlebar-content-left" as string]: "44px" }}>
      <SidebarBrandWidthProbe
        key="pill"
        onWidthChange={(width) => {
          widthWithPill = width;
        }}
      />
    </div>,
  );
  await vi.waitFor(() => expect(widthWithPill).toBeGreaterThan(baselineWidth));
});
