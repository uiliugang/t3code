import "~/index.css";

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarBrandWidthProbe } from "./SidebarChrome";
import { SidebarThreadHeader } from "./SidebarThreadHeader";

vi.mock("../SidebarStageBackdrop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../SidebarStageBackdrop")>()),
  useEnvironmentStageLabel: () => "Dev",
}));

it("shows the active project filter while inline thread search is open and restores focus on clear", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  const cleared = vi.fn();
  function Harness() {
    const inputRef = useRef<HTMLInputElement>(null);
    const [query, setQuery] = useState("");
    const [scope, setScope] = useState<string | null>("t3code");
    return (
      <SidebarThreadHeader
        projectScope={<span>{scope ?? "All projects"}</span>}
        activeProjectScopeLabel={scope}
        onClearProjectScope={() => {
          cleared();
          setScope(null);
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

  await screen.getByRole("button", { name: "Search threads" }).click();
  await expect.element(screen.getByText("Searching in t3code")).toBeVisible();
  const clearButton = screen.getByRole("button", { name: "Show all projects" });
  await expect.element(clearButton).toBeVisible();
  await clearButton.click();

  expect(cleared).toHaveBeenCalledOnce();
  await expect.element(screen.getByText("Searching in t3code")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("combobox", { name: "Search threads" })).toHaveFocus();
});

it("reserves room in SidebarBrandWidthProbe for the environment trigger and optional stage pill", async () => {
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
  // Must exceed left inset (44px) + trigger chrome (56px) + right padding (8px).
  await vi.waitFor(() => expect(widthWithoutPill).toBeGreaterThanOrEqual(140));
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
