import type { DesktopUpdateState } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { SidebarUpdatePill } from "./SidebarUpdatePill";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { __setClientSettingsForTests, persistClientSettingsPatch } from "../../hooks/useSettings";
import type { UpdateEverythingRow } from "./updateEverything.logic";
import { setUpdateEverythingRun } from "./updateEverythingRun";
import { SidebarChromeFooter } from "./SidebarChrome";
import { SidebarProvider } from "../ui/sidebar";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { SIDEBAR_PREFERENCES_KEY } from "./sidebarPreferences";

const mocks = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    update: null as DesktopUpdateState | null,
    hasUpdates: false,
    rows: [] as ReadonlyArray<UpdateEverythingRow>,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify: () => {
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("../../state/desktopUpdate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/desktopUpdate")>()),
  useDesktopUpdateState: (await import("react")).useSyncExternalStore.bind(
    null,
    mocks.subscribe,
    () => mocks.update,
  ),
}));
// The pill only renders in the desktop app.
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  isElectron: true,
}));
vi.mock("./useUpdateEverything", () => ({
  useUpdateEverything: () => ({
    hasUpdates: mocks.hasUpdates,
    summary: "Update everything",
    version: null,
    providerCount: 0,
    machines: [],
    rows: mocks.rows,
    restarts: [],
  }),
}));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  usePullRequestsSupported: () => true,
}));

function nightlyUpdate(releaseNotes: DesktopUpdateState["releaseNotes"]): DesktopUpdateState {
  return {
    enabled: true,
    status: "available",
    channel: "nightly",
    currentVersion: "0.0.50-nightly.1",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: "0.0.50-nightly.2",
    downloadedVersion: null,
    releaseNotes,
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

const RELEASE_NOTES: DesktopUpdateState["releaseNotes"] = [
  { version: "0.0.50-nightly.2", items: ["Faster sidebar."], totalItems: 1 },
];

function setup(
  update: DesktopUpdateState | null,
  {
    hasUpdates = false,
    rows = [],
  }: { hasUpdates?: boolean; rows?: ReadonlyArray<UpdateEverythingRow> } = {},
) {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  mocks.update = update;
  mocks.hasUpdates = hasUpdates;
  mocks.rows = rows;
}

function publish(update: DesktopUpdateState | null) {
  return act(() => {
    mocks.update = update;
    mocks.notify();
  });
}

const releaseNotes = () => document.querySelector('[aria-label="Update release notes"]');

describe("SidebarUpdatePill visibility", () => {
  it.each([null, "idle", "checking", "disabled", "error"] as const)(
    "hides the update entry without an available update (%s)",
    async (status) => {
      setup(status === null ? null : { ...nightlyUpdate([]), status });
      await using screen = await render(<SidebarUpdatePill />);
      await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
    },
  );

  it("keeps the footer update entry visible while downloading without a list marker wrapper", async () => {
    setup({ ...nightlyUpdate([]), status: "downloading", downloadPercent: 42 });
    await using screen = await render(<SidebarUpdatePill placement="footer" />);
    const button = screen.getByRole("button");
    await expect.element(button).toBeVisible();
    await expect.element(button).toHaveAttribute("aria-disabled", "true");
    expect(button.element().closest("li")).toBeNull();
  });

  it("expands the active update capsule in the footer while hiding the header icon", async () => {
    setup({ ...nightlyUpdate([]), status: "downloading", downloadPercent: 42 });
    setUpdateEverythingRun(() => ({
      phase: "countdown",
      localVersion: "0.0.50-nightly.2",
      machines: [],
      startedAt: 1_700_000_000_000,
      restartAt: 4_102_444_800_000,
      providerCount: 0,
    }));
    try {
      await using screen = await render(
        <AppAtomRegistryProvider>
          <div>
            <div data-testid="header" className="flex w-64 items-center gap-1">
              <span>Workspace</span>
              <SidebarUpdatePill placement="header" />
              <span data-testid="after-pill">Staging</span>
            </div>
            <div data-testid="footer" className="flex w-64 items-center">
              <SidebarUpdatePill placement="footer" />
            </div>
          </div>
        </AppAtomRegistryProvider>,
      );
      const header = screen.getByTestId("header").element();
      expect(header.querySelector("button")).toBeNull();
      const laterButton = screen.getByRole("button", { name: "Later" });
      await expect.element(laterButton).toBeVisible();
    } finally {
      setUpdateEverythingRun(() => null);
    }
  });

  it("reserves layout width for the standalone update capsule without overlapping siblings", async () => {
    setup({ ...nightlyUpdate([]), status: "downloading", downloadPercent: 42 });
    setUpdateEverythingRun(() => ({
      phase: "servers",
      localVersion: "0.0.50-nightly.2",
      machines: [],
      startedAt: 1_700_000_000_000,
      restartAt: null,
      providerCount: 0,
    }));
    try {
      await using screen = await render(
        <AppAtomRegistryProvider>
          <div className="flex w-64 items-center gap-1">
            <span>Workspace</span>
            <SidebarUpdatePill />
            <span data-testid="after-pill">Staging</span>
          </div>
        </AppAtomRegistryProvider>,
      );
      const button = screen.getByRole("button");
      await expect.element(button).toBeVisible();
      const capsuleRect = button.element().getBoundingClientRect();
      const siblingRect = screen.getByTestId("after-pill").element().getBoundingClientRect();
      expect(capsuleRect.width).toBeGreaterThanOrEqual(27);
      expect(siblingRect.left).toBeGreaterThanOrEqual(capsuleRect.right - 0.5);
    } finally {
      setUpdateEverythingRun(() => null);
    }
  });

  it("keeps pinned shortcuts on one row when a footer update starts and exposes the compact run actions", async () => {
    setup({ ...nightlyUpdate([]), status: "downloading", downloadPercent: 42 });
    await page.viewport(1400, 900);
    using _clock = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    using cleanup = new DisposableStack();
    cleanup.defer(() => removeLocalStorageItem(SIDEBAR_PREFERENCES_KEY));
    cleanup.defer(() => setUpdateEverythingRun(() => null));
    localStorage.setItem(
      SIDEBAR_PREFERENCES_KEY,
      JSON.stringify({ shortcuts: ["settings", "pullRequests", "requirements", "usage"] }),
    );
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <div className="w-64">
            <SidebarChromeFooter />
          </div>
        </SidebarProvider>
      </AppAtomRegistryProvider>,
    );
    const list = screen.getByRole("list", { name: "Sidebar shortcuts" });
    const footerHeight = screen.container.querySelector('[data-sidebar="footer"]')!.clientHeight;
    await act(() =>
      setUpdateEverythingRun(() => ({
        phase: "countdown",
        localVersion: "0.0.50-nightly.2",
        machines: [],
        restartAt: 1_700_000_005_000,
      })),
    );
    const settings = list.getByRole("button", { name: "Settings" });
    const usage = list.getByRole("button", { name: "Usage" });
    expect(usage.element().getBoundingClientRect().top).toBe(
      settings.element().getBoundingClientRect().top,
    );
    expect(screen.container.querySelector('[data-sidebar="footer"]')!.clientHeight).toBe(
      footerHeight,
    );
    const update = screen.getByRole("button", { name: /Restart in/ });
    await userEvent.click(update);
    await expect.element(page.getByRole("button", { name: "Later" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(update).toHaveFocus();
  });
});

describe("SidebarUpdatePill release notes", () => {
  it("closes when the release notes stop applying", async () => {
    setup(nightlyUpdate(RELEASE_NOTES));
    await using _screen = await render(<SidebarUpdatePill />);
    await userEvent.tab();
    await vi.waitFor(() => expect(releaseNotes()).not.toBeNull());

    await publish(nightlyUpdate([]));
    await vi.waitFor(() => expect(releaseNotes()).toBeNull());
  });

  it("opens when release notes arrive while the trigger has keyboard focus", async () => {
    setup(nightlyUpdate([]));
    using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-14T12:00:00Z"));
    await using _screen = await render(<SidebarUpdatePill />);
    await userEvent.tab();
    expect(releaseNotes()).toBeNull();

    await publish(
      nightlyUpdate([
        {
          version: "0.0.50-nightly.2",
          releasedAt: "2026-11-14T10:00:00Z",
          items: ["**One-time tasks.** Pick a date."],
          totalItems: 1,
          stats: "3 changes from 2 contributors",
          footer: "Plus 2 more bug fixes.",
        },
      ]),
    );
    await expect.element(page.getByText("One-time tasks.", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Plus 2 more bug fixes.")).toBeVisible();
    await expect.element(page.getByText("0.0.50-nightly.2 · 2h ago")).toBeVisible();
    await act(() => persistClientSettingsPatch({ uiLanguage: "zh-CN" }, async () => {}));
    await expect.element(page.getByText("0.0.50-nightly.2 · 2小时前")).toBeVisible();
  });
});

describe("SidebarUpdatePill update everything", () => {
  it("does not refocus the update button after a pointer cancel", async () => {
    setup(null, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    const button = screen.getByRole("button", { name: "Update everything" });
    await userEvent.click(button);
    const cancel = page.getByRole("button", { name: "Cancel" });
    await expect.element(cancel).toBeVisible();

    await userEvent.click(cancel);
    await vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')).toBeNull());
    expect(document.activeElement).not.toBe(button.element());
  });

  it("returns focus to the update button after Escape", async () => {
    setup(null, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    const button = screen.getByRole("button", { name: "Update everything" });
    await userEvent.click(button);
    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(document.activeElement).toBe(button.element()));
  });

  it("exposes the machines as a table with each value in its column", async () => {
    const label = "DESKTOP-WORKSTATION-UPSTAIRS";
    setup(null, {
      hasUpdates: true,
      rows: [{ environmentId: null, label, app: "this-app", skipped: null, providers: ["Claude"] }],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    const table = page.getByRole("table");
    await expect.element(table.getByRole("columnheader", { name: "Machine" })).toBeVisible();
    await expect.element(table.getByRole("columnheader", { name: "T3 Code" })).toBeVisible();
    await expect.element(table.getByRole("columnheader", { name: "Providers" })).toBeVisible();
    const row = table.getByRole("row", { name: new RegExp(label) });
    await expect.element(row.getByRole("cell", { name: label, exact: true })).toBeVisible();
    await expect.element(row.getByRole("cell", { name: "Claude", exact: true })).toBeVisible();
  });
});
