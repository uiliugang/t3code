import { DEFAULT_CLIENT_SETTINGS, type DesktopUpdateState } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render, stubGlobal } from "../../../test/render";
import { SidebarUpdatePill } from "./SidebarUpdatePill";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { __setClientSettingsForTests, persistClientSettingsPatch } from "../../hooks/useSettings";
import type { UpdateEverythingRow } from "./updateEverything.logic";
import { setUpdateEverythingRun } from "./updateEverythingRun";
import type { useUpdateEverything } from "./useUpdateEverything";
import { SidebarChromeFooter } from "./SidebarChrome";
import { SidebarProvider } from "../ui/sidebar";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { SIDEBAR_PREFERENCES_KEY } from "./sidebarPreferences";

const mocks = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    version: 0,
    isElectron: true,
    update: null as DesktopUpdateState | null,
    hasUpdates: false,
    rows: [] as ReadonlyArray<UpdateEverythingRow>,
    run: vi.fn<ReturnType<typeof useUpdateEverything>["run"]>(),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify: () => {
      mocks.version += 1;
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
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  get isElectron() {
    return mocks.isElectron;
  },
}));
vi.mock("./useUpdateEverything", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useUpdateEverything: () => {
      useSyncExternalStore(mocks.subscribe, () => mocks.version);
      return {
        hasUpdates: mocks.hasUpdates,
        summary: "Update everything",
        version: null,
        providerCount: 0,
        rows: mocks.rows,
        machines: [],
        restarts: [],
        run: mocks.run,
      };
    },
  };
});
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
    isElectron = true,
    hasUpdates = false,
    rows = [],
  }: {
    isElectron?: boolean;
    hasUpdates?: boolean;
    rows?: ReadonlyArray<UpdateEverythingRow>;
  } = {},
) {
  mocks.isElectron = isElectron;
  mocks.update = update;
  mocks.hasUpdates = hasUpdates;
  mocks.rows = rows;
  mocks.run.mockReset();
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

  it("expands the active update capsule in the footer", async () => {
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
          <div data-testid="footer" className="flex w-64 items-center">
            <SidebarUpdatePill placement="footer" />
          </div>
        </AppAtomRegistryProvider>,
      );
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

  it("does not render a stray back arrow button in the footer on utility pages", async () => {
    setup(null);
    await page.viewport(1400, 900);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <div className="w-64">
            <SidebarChromeFooter />
          </div>
        </SidebarProvider>
      </AppAtomRegistryProvider>,
      { router: "/requirements" },
    );
    await expect.element(screen.getByRole("list", { name: "Sidebar shortcuts" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Back" }).query()).toBeNull();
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
    using _settings = {
      [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS),
    };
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

  it("names the app update and its age while other machines have updates", async () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-01T22:30:00Z"));
    setup(
      {
        ...nightlyUpdate([{ ...RELEASE_NOTES[0]!, releasedAt: "2026-12-01T17:25:38.754Z" }]),
        status: "downloaded",
        downloadedVersion: "0.0.50-nightly.2",
      },
      { hasUpdates: true },
    );
    await using _screen = await render(<SidebarUpdatePill />);
    await userEvent.tab();

    await expect.element(page.getByText("Update ready to install")).toBeVisible();
    await expect.element(page.getByText("0.0.50-nightly.2 · 5h ago")).toBeVisible();
    expect(releaseNotes()?.textContent).not.toContain("Update everything");
  });
});

describe("SidebarUpdatePill update everything", () => {
  it("waits for the desktop release check before confirming a coordinated update", async () => {
    const state = nightlyUpdate([]);
    const result = Promise.withResolvers<{ checked: boolean; state: DesktopUpdateState }>();
    const checkForUpdate = vi.fn(() => result.promise);
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(state, {
      hasUpdates: true,
      rows: [
        { environmentId: null, label: "This app", app: "this-app", skipped: null, providers: [] },
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await screen.getByRole("button", { name: "Update everything" }).click();

    const confirm = page.getByRole("button", { name: "Update", exact: true });
    await expect.element(confirm).toBeDisabled();
    expect(checkForUpdate).toHaveBeenCalledOnce();
    result.resolve({ checked: true, state });
    await expect.element(confirm).toBeEnabled();
  });

  it.each([
    { completed: true, version: "0.0.50-nightly.3", message: "The desktop update changed." },
    { completed: false, version: "0.0.50-nightly.3", message: "The desktop update changed." },
    { completed: false, version: "0.0.50-nightly.2", message: "Offline" },
  ])(
    "reports the download outcome (completed=$completed, version=$version)",
    async ({ completed, version, message }) => {
      const state = nightlyUpdate([]);
      const downloadUpdate = vi.fn(async () => ({
        accepted: true,
        completed,
        state: {
          ...state,
          availableVersion: version,
          status: completed ? "downloaded" : "available",
          downloadedVersion: completed ? version : null,
          message: completed ? null : "Offline",
        },
      }));
      using _bridge = stubGlobal("desktopBridge", {
        checkForUpdate: async () => ({ checked: true, state }),
        downloadUpdate,
      });
      setup(state, {
        hasUpdates: true,
        rows: [
          { environmentId: null, label: "This app", app: "this-app", skipped: null, providers: [] },
        ],
      });
      await using screen = await render(<SidebarUpdatePill />);
      const update = screen.getByRole("button", { name: "Update everything" });
      await update.click();
      await page.getByRole("button", { name: "Update", exact: true }).click();

      await expect.element(update).toBeEnabled();
      expect(downloadUpdate).toHaveBeenCalledOnce();
      expect(mocks.run).toHaveBeenCalledOnce();
      const options = mocks.run.mock.calls[0]![0];
      expect(options.skipVersionDependentServers).toBe(version !== state.availableVersion);
      const reportError = vi.fn();
      await expect(options.downloadLocal!(reportError)).resolves.toBe(false);
      expect(reportError).toHaveBeenCalledWith(
        expect.any(String),
        expect.stringContaining(message),
      );
    },
  );

  it.each([
    {
      offer: "0.0.50-nightly.20261203.3",
      payload: "0.0.50-nightly.20261203.3",
      downloads: 1,
      installs: 2,
    },
    {
      offer: "0.0.50-nightly.20261203.1",
      payload: "0.0.50-nightly.20261203.1",
      downloads: 0,
      installs: 1,
    },
    {
      offer: "0.0.50-nightly.20261203.3",
      payload: "0.0.50-nightly.20261203.1",
      downloads: 1,
      installs: 1,
    },
    { offer: "0.0.51", payload: "0.0.51", downloads: 0, installs: 1 },
    { offer: "0.0.50-nightly.20261203.3", payload: "0.0.51", downloads: 1, installs: 1 },
  ])(
    "handles replacement offer $offer and payload $payload",
    async ({ offer, payload, downloads, installs }) => {
      const state: DesktopUpdateState = {
        ...nightlyUpdate([]),
        status: "downloaded",
        availableVersion: "0.0.50-nightly.20261203.2",
        downloadedVersion: "0.0.50-nightly.20261203.2",
      };
      const newer: DesktopUpdateState = {
        ...nightlyUpdate([]),
        availableVersion: offer,
      };
      const downloaded: DesktopUpdateState = {
        ...newer,
        status: "downloaded",
        availableVersion: payload,
        downloadedVersion: payload,
      };
      const downloadUpdate = vi.fn(async () => ({
        accepted: true,
        completed: true,
        state: downloaded,
      }));
      const installUpdate = vi
        .fn(async () => ({ accepted: true, completed: true, state: downloaded }))
        .mockResolvedValueOnce({ accepted: false, completed: false, state: newer });
      using _bridge = stubGlobal("desktopBridge", {
        getUpdateState: async () => state,
        onUpdateState: () => () => {},
        downloadUpdate,
        installUpdate,
      });
      setup(state, {
        hasUpdates: true,
        rows: [
          { environmentId: null, label: "This app", app: "this-app", skipped: null, providers: [] },
        ],
      });
      mocks.run.mockImplementationOnce(async ({ installLocal }) => {
        await installLocal!(vi.fn());
      });
      await using screen = await render(<SidebarUpdatePill />);
      const update = screen.getByRole("button", { name: "Update everything" });
      await update.click();
      await page.getByRole("button", { name: "Update", exact: true }).click();

      await expect.element(update).toBeEnabled();
      expect(downloadUpdate).toHaveBeenCalledTimes(downloads);
      expect(installUpdate).toHaveBeenCalledTimes(installs);
      const constraint = { minimumVersion: state.downloadedVersion };
      expect(installUpdate).toHaveBeenNthCalledWith(1, undefined, constraint);
      if (installs === 2) expect(installUpdate).toHaveBeenLastCalledWith(payload, constraint);
    },
  );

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

  it("checks this app too when it has no update on offer", async () => {
    const upToDate: DesktopUpdateState = {
      ...nightlyUpdate([]),
      status: "up-to-date",
      availableVersion: null,
    };
    const checkForUpdate = vi.fn(async () => ({ checked: true, state: upToDate }));
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(upToDate, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(checkForUpdate).toHaveBeenCalledOnce();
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

  it("avoids an empty 0-machine table and disables Update when only skipped machines remain", async () => {
    setup(null, {
      hasUpdates: true,
      rows: [
        {
          environmentId: null,
          label: "Remote box",
          app: null,
          skipped: "not connected",
          providers: [],
        },
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByText("Nothing to update")).toBeVisible();
    await expect.element(page.getByText("1 skipped")).toBeVisible();
    await expect.element(page.getByText("Update 0 machines?")).not.toBeInTheDocument();
    await expect.element(page.getByRole("table")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Update", exact: true })).toBeDisabled();
  });

  it("shows skipped remote servers before a desktop update when every remote is skipped", async () => {
    // useUpdateEverything reports no updates when every outdated remote lands in `skipped`.
    setup(nightlyUpdate([]), {
      hasUpdates: false,
      rows: [
        {
          environmentId: null,
          label: "This Mac",
          app: "this-app",
          skipped: null,
          providers: [],
        },
        {
          environmentId: null,
          label: "codespaces-123ad6",
          app: null,
          skipped: "on the stable channel",
          providers: [],
        },
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: /0\.0\.50-nightly\.2/ }));

    await userEvent.click(page.getByRole("button", { name: "1 skipped" }));
    await expect.element(page.getByText("codespaces-123ad6")).toBeVisible();
    await expect.element(page.getByText("on the stable channel")).toBeVisible();
  });

  it("keeps the dialog mounted without losing state on web when updates clear while it is open", async () => {
    const skippedRow: UpdateEverythingRow = {
      environmentId: null,
      label: "Remote box",
      app: null,
      skipped: "not connected",
      providers: [],
    };
    setup(null, {
      isElectron: false,
      hasUpdates: true,
      rows: [
        {
          environmentId: null,
          label: "Local server",
          app: null,
          skipped: null,
          providers: ["Codex"],
        },
        skippedRow,
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByText("Update 1 machine?")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "1 skipped" }));
    await expect.element(page.getByText("Remote box")).toBeVisible();

    await act(() => {
      mocks.hasUpdates = false;
      mocks.rows = [skippedRow];
      mocks.notify();
    });

    await expect
      .element(screen.getByRole("button", { name: "Update everything" }))
      .not.toBeInTheDocument();
    await expect.element(page.getByText("Nothing to update")).toBeVisible();
    await expect.element(page.getByText("Remote box")).toBeVisible();
    await expect.element(page.getByRole("table")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Update", exact: true })).toBeDisabled();
  });
});
