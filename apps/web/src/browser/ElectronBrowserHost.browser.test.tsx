import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ThreadId,
  type ClientSettings,
  type DesktopPreviewBridge,
  type PreviewSessionSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../test/render";
import { Atom } from "effect/reactivity";
const mocks = vi.hoisted(() => ({
  getClientSettings: vi.fn<() => Promise<ClientSettings | null>>(),
  setClientSettings: vi.fn<(settings: ClientSettings) => Promise<void>>(),
  createTab: vi.fn<DesktopPreviewBridge["createTab"]>(),
  closeTab: vi.fn<DesktopPreviewBridge["closeTab"]>(),
  registerWebview: vi.fn<DesktopPreviewBridge["registerWebview"]>(),
  getPreviewConfig: vi.fn<DesktopPreviewBridge["getPreviewConfig"]>(),
}));

vi.mock(import("~/env"), async (original) => ({ ...(await original()), isElectron: true }));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));

vi.mock(import("~/localApi"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    ensureLocalApi: () => ({ ...actual.ensureLocalApi(), persistence: mocks as never }),
  };
});

// The Electron desktop bridge; a browser has none.
vi.mock(import("~/components/preview/previewBridge"), async (original) => ({
  ...(await original()),
  previewBridge: {
    createTab: mocks.createTab,
    closeTab: mocks.closeTab,
    registerWebview: mocks.registerWebview,
    getPreviewConfig: mocks.getPreviewConfig,
    onStateChange: () => () => {},
  } as never,
}));

vi.mock(import("~/components/preview/usePreviewBridge"), async (original) => ({
  ...(await original()),
  usePreviewBridge: () => undefined,
}));

import {
  __resetClientSettingsPersistenceForTests,
  ensureClientSettingsHydrated,
} from "~/hooks/useSettings";
import {
  applyPreviewDesktopState,
  applyPreviewServerEvent,
  type DesktopPreviewOverlay,
  reconcilePreviewServerSessions,
  resetPreviewStateForTests,
} from "~/previewStateStore";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { environmentThreadShells } from "~/state/threads";
import { useBrowserSurfaceStore } from "./browserSurfaceStore";
import { ElectronBrowserHost } from "./ElectronBrowserHost";
import { HIDDEN_PREVIEW_HIBERNATE_MS } from "./previewHibernation";
import { previewRuntimeTabId } from "./previewRuntimeTabId";

const threadRef = scopeThreadRef(
  EnvironmentId.make("host-webview-order"),
  ThreadId.make("thread-webview-order"),
);

const snapshot = (tabId: string, updatedAt: string): PreviewSessionSnapshot => ({
  threadId: threadRef.threadId,
  tabId,
  navStatus: { _tag: "Success", url: `https://example.com/${tabId}`, title: tabId },
  canGoBack: false,
  canGoForward: false,
  updatedAt,
});

function setup(): Disposable {
  __resetClientSettingsPersistenceForTests();
  mocks.getClientSettings.mockReset().mockResolvedValue(DEFAULT_CLIENT_SETTINGS);
  mocks.setClientSettings.mockReset().mockResolvedValue(undefined);
  mocks.createTab.mockReset().mockResolvedValue(undefined);
  mocks.closeTab.mockReset().mockResolvedValue(undefined);
  mocks.registerWebview.mockReset().mockResolvedValue(undefined);
  mocks.getPreviewConfig.mockReset().mockResolvedValue({
    partition: "persist:t3-preview-default",
    webPreferences: "contextIsolation=yes",
    preloadUrl: null,
  });
  return {
    [Symbol.dispose]() {
      resetPreviewStateForTests();
      __resetClientSettingsPersistenceForTests();
      useBrowserSurfaceStore.setState({ activityByTabId: {}, byTabId: {} });
    },
  };
}

function desktopOverlay(overrides: Partial<DesktopPreviewOverlay> = {}): DesktopPreviewOverlay {
  return {
    hasWebContents: true,
    navStatus: { _tag: "Idle" },
    canGoBack: false,
    canGoForward: false,
    loading: false,
    zoomFactor: 1,
    pictureInPicture: false,
    colorScheme: "system",
    audioMuted: false,
    audible: false,
    controller: "none",
    viewerSize: null,
    devToolsOpen: false,
    favicon: null,
    ...overrides,
  };
}

function wrapperFor(host: Element, runtimeTabId: string): HTMLElement | undefined {
  return [...host.querySelectorAll<HTMLElement>("[data-preview-viewport]")].find(
    (node) => node.dataset.previewViewport === runtimeTabId,
  );
}

async function renderHost() {
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(
      <AppAtomRegistryProvider>
        <ElectronBrowserHost />
      </AppAtomRegistryProvider>,
    ),
  );
  // Unmounting releases each tab on a close timer; run it now so it never fires in a later test.
  stack.defer(async () => {
    using _timers = fakeTimers();
    await screen.unmount();
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(() => ensureClientSettingsHydrated());
  const environment = stack.move();
  return { container: screen.container, [Symbol.asyncDispose]: () => environment.disposeAsync() };
}

describe("ElectronBrowserHost", () => {
  it("never moves a tab's webview when the server reorders tabs by last update", async () => {
    using _state = setup();
    reconcilePreviewServerSessions(threadRef, {
      sessions: [
        snapshot("tab_7", "2026-01-01T00:00:01.000Z"),
        snapshot("tab_8", "2026-01-01T00:00:02.000Z"),
      ],
      serverEpoch: "server-a",
      revision: 1,
    });
    await using screen = await renderHost();

    const host = screen.container.querySelector("[data-electron-browser-host]")!;
    const webviews = () => [...host.querySelectorAll("webview")];
    const before = webviews();
    expect(before.map((node) => node.getAttribute("data-preview-server-tab")).toSorted()).toEqual([
      "tab_7",
      "tab_8",
    ]);

    // Electron destroys a webview's guest when its element leaves the DOM, so a reorder that
    // detaches and re-inserts the element blanks the tab.
    const detached: Node[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) detached.push(...record.removedNodes);
    });
    observer.observe(host, { childList: true, subtree: true });

    await act(async () => {
      reconcilePreviewServerSessions(threadRef, {
        sessions: [
          snapshot("tab_8", "2026-01-01T00:00:02.000Z"),
          snapshot("tab_7", "2026-01-01T00:00:03.000Z"),
        ],
        serverEpoch: "server-a",
        revision: 2,
      });
    });
    observer.takeRecords().forEach((record) => detached.push(...record.removedNodes));
    observer.disconnect();

    expect(detached).toEqual([]);
    const after = webviews();
    expect(after).toHaveLength(2);
    expect(after.every((node, index) => node.isSameNode(before[index]!))).toBe(true);
  });

  it("waits for createTab before mounting the webview with its initial URL", async () => {
    using _state = setup();
    let resolveCreateTab!: () => void;
    mocks.createTab.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveCreateTab = resolve;
        }),
    );
    reconcilePreviewServerSessions(threadRef, {
      sessions: [snapshot("tab_wait", "2026-01-01T00:00:01.000Z")],
      serverEpoch: "server-wait",
      revision: 1,
    });
    await using screen = await renderHost();

    const host = screen.container.querySelector("[data-electron-browser-host]")!;
    expect(mocks.createTab).toHaveBeenCalledTimes(1);
    expect(host.querySelectorAll("webview")).toHaveLength(0);

    await act(async () => {
      resolveCreateTab();
      await Promise.resolve();
    });
    const mounted = host.querySelectorAll("webview");
    expect(mounted).toHaveLength(1);
    expect(mounted[0]?.getAttribute("src")).toBe("https://example.com/tab_wait");

    // Publishing content presentation still fires once the wrapper mounts after a delayed createTab.
    const runtimeTabId = previewRuntimeTabId(threadRef, "server-wait", "tab_wait");
    await vi.waitFor(() => {
      expect(useBrowserSurfaceStore.getState().byTabId[runtimeTabId]?.content).not.toBeNull();
    });
  });

  it("mounts the webview without an unhandled rejection if createTab fails", async () => {
    using _state = setup();
    const unhandled: Array<unknown> = [];
    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      event.preventDefault();
      unhandled.push(event.reason);
    };
    window.addEventListener("unhandledrejection", onUnhandledRejection);
    try {
      mocks.createTab.mockRejectedValue(new Error("createTab IPC failed"));
      reconcilePreviewServerSessions(threadRef, {
        sessions: [snapshot("tab_reject", "2026-01-01T00:00:01.000Z")],
        serverEpoch: "server-reject",
        revision: 1,
      });
      await using screen = await renderHost();
      await act(async () => {
        await Promise.resolve();
      });

      const host = screen.container.querySelector("[data-electron-browser-host]")!;
      expect(host.querySelectorAll("webview")).toHaveLength(1);
      expect(unhandled).toEqual([]);
    } finally {
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
    }
  });

  it("hibernates a hidden idle tab after the timeout and wakes it when visible again", async () => {
    using _state = setup();
    mocks.closeTab.mockClear();
    reconcilePreviewServerSessions(threadRef, {
      sessions: [snapshot("tab_hibernate", "2026-01-01T00:00:01.000Z")],
      serverEpoch: "server-hibernate",
      revision: 1,
    });
    using _timers = fakeTimers();
    await using screen = await renderHost();
    const host = screen.container.querySelector("[data-electron-browser-host]")!;
    const runtimeTabId = previewRuntimeTabId(threadRef, "server-hibernate", "tab_hibernate");

    expect(host.querySelectorAll("webview")).toHaveLength(1);
    expect(wrapperFor(host, runtimeTabId)?.dataset.previewRendering).toBe("suspended");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(HIDDEN_PREVIEW_HIBERNATE_MS - 1);
    });
    expect(host.querySelectorAll("webview")).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(host.querySelectorAll("webview")).toHaveLength(0);
    expect(wrapperFor(host, runtimeTabId)?.dataset.previewRendering).toBe("hibernated");
    expect(mocks.closeTab).not.toHaveBeenCalled();

    // A hibernated guest is gone on purpose; crash recovery must not remount it on its own.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(host.querySelectorAll("webview")).toHaveLength(0);
    expect(mocks.closeTab).not.toHaveBeenCalled();

    const owner = Symbol("browser-surface");
    await act(() => {
      const store = useBrowserSurfaceStore.getState();
      store.claim(runtimeTabId, owner, false);
      store.present(runtimeTabId, owner, { x: 0, y: 0, width: 320, height: 240 }, true, 0, 30);
    });

    const mounted = host.querySelectorAll("webview");
    expect(mounted).toHaveLength(1);
    expect(mounted[0]?.getAttribute("src")).toBe("https://example.com/tab_hibernate");
    expect(wrapperFor(host, runtimeTabId)?.dataset.previewRendering).toBe("active");
    expect(mocks.closeTab).not.toHaveBeenCalled();
  });

  it("never hibernates hidden tabs guarded by surface activity, viewers, agents, or an active thread", async () => {
    using _state = setup();
    const activeThreadRef = scopeThreadRef(
      EnvironmentId.make("host-webview-active-thread"),
      ThreadId.make("thread-active"),
    );
    const activeShellAtom = Atom.make<object | null>({
      runtime: { status: "running" },
    });
    const idleShellAtom = Atom.make<object | null>(null);
    using _shells = vi
      .spyOn(environmentThreadShells, "quietThreadShellAtom")
      .mockImplementation(((ref: { readonly environmentId: string }) =>
        ref.environmentId === activeThreadRef.environmentId
          ? activeShellAtom
          : idleShellAtom) as never);

    const epoch = "server-protected";
    reconcilePreviewServerSessions(threadRef, {
      sessions: [
        snapshot("tab_visible", "2026-01-01T00:00:01.000Z"),
        snapshot("tab_agent", "2026-01-01T00:00:02.000Z"),
        snapshot("tab_activity", "2026-01-01T00:00:03.000Z"),
        snapshot("tab_pip", "2026-01-01T00:00:04.000Z"),
      ],
      serverEpoch: epoch,
      revision: 1,
    });
    reconcilePreviewServerSessions(activeThreadRef, {
      sessions: [
        {
          ...snapshot("tab_thread", "2026-01-01T00:00:05.000Z"),
          threadId: activeThreadRef.threadId,
        },
      ],
      serverEpoch: epoch,
      revision: 1,
    });

    const runtimeTabId = (tabId: string, ref = threadRef) => previewRuntimeTabId(ref, epoch, tabId);
    const owner = Symbol("browser-surface");
    const surface = useBrowserSurfaceStore.getState();
    const visibleTabId = runtimeTabId("tab_visible");
    surface.claim(visibleTabId, owner, false);
    surface.present(visibleTabId, owner, { x: 0, y: 0, width: 320, height: 240 }, true, 0, 30);
    using _activity = {
      [Symbol.dispose]: surface.acquireActivity(runtimeTabId("tab_activity")),
    };
    applyPreviewDesktopState(threadRef, "tab_agent", desktopOverlay({ controller: "agent" }));
    applyPreviewDesktopState(threadRef, "tab_pip", desktopOverlay({ pictureInPicture: true }));

    using _timers = fakeTimers();
    await using screen = await renderHost();
    const host = screen.container.querySelector("[data-electron-browser-host]")!;
    expect(host.querySelectorAll("webview")).toHaveLength(5);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(HIDDEN_PREVIEW_HIBERNATE_MS);
    });

    expect(host.querySelectorAll("webview")).toHaveLength(5);
    for (const [tabId, ref] of [
      ["tab_visible", threadRef],
      ["tab_agent", threadRef],
      ["tab_activity", threadRef],
      ["tab_pip", threadRef],
      ["tab_thread", activeThreadRef],
    ] as const) {
      expect(wrapperFor(host, runtimeTabId(tabId, ref))?.dataset.previewRendering).not.toBe(
        "hibernated",
      );
    }
  });

  it("wakes a hibernated tab when its own server event arrives, not another tab's", async () => {
    using _state = setup();
    const epoch = "server-wake";
    reconcilePreviewServerSessions(threadRef, {
      sessions: [
        snapshot("tab_a", "2026-01-01T00:00:01.000Z"),
        snapshot("tab_b", "2026-01-01T00:00:02.000Z"),
      ],
      serverEpoch: epoch,
      revision: 1,
    });
    applyPreviewDesktopState(
      threadRef,
      "tab_a",
      desktopOverlay({
        navStatus: {
          _tag: "Success",
          url: "https://example.com/tab_a_local",
          title: "tab_a local",
        },
      }),
    );
    using _timers = fakeTimers();
    await using screen = await renderHost();
    const host = screen.container.querySelector("[data-electron-browser-host]")!;
    const runtimeTabA = previewRuntimeTabId(threadRef, epoch, "tab_a");
    const runtimeTabB = previewRuntimeTabId(threadRef, epoch, "tab_b");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(HIDDEN_PREVIEW_HIBERNATE_MS);
    });
    expect(host.querySelectorAll("webview")).toHaveLength(0);

    await act(() => {
      applyPreviewServerEvent(threadRef, {
        type: "navigated",
        threadId: threadRef.threadId,
        tabId: "tab_b",
        createdAt: "2026-01-01T00:00:03.000Z",
        serverEpoch: epoch,
        revision: 2,
        snapshot: {
          ...snapshot("tab_b", "2026-01-01T00:00:03.000Z"),
          navStatus: { _tag: "Success", url: "https://example.com/tab_b_next", title: "tab_b" },
        },
      });
    });

    const afterTabB = [...host.querySelectorAll("webview")];
    expect(afterTabB).toHaveLength(1);
    expect(afterTabB[0]?.getAttribute("data-preview-server-tab")).toBe("tab_b");
    expect(afterTabB[0]?.getAttribute("src")).toBe("https://example.com/tab_b_next");
    expect(wrapperFor(host, runtimeTabB)?.dataset.previewRendering).not.toBe("hibernated");
    expect(wrapperFor(host, runtimeTabA)?.dataset.previewRendering).toBe("hibernated");

    await act(() => {
      applyPreviewServerEvent(threadRef, {
        type: "resized",
        threadId: threadRef.threadId,
        tabId: "tab_a",
        createdAt: "2026-01-01T00:00:04.000Z",
        serverEpoch: epoch,
        revision: 3,
        snapshot: snapshot("tab_a", "2026-01-01T00:00:04.000Z"),
      });
    });

    const afterTabA = [...host.querySelectorAll("webview")].find(
      (node) => node.getAttribute("data-preview-server-tab") === "tab_a",
    );
    expect(afterTabA?.getAttribute("src")).toBe("https://example.com/tab_a_local");
    expect(host.querySelectorAll("webview")).toHaveLength(2);
    expect(wrapperFor(host, runtimeTabA)?.dataset.previewRendering).not.toBe("hibernated");
  });

  it("keeps a hidden tab awake while DevTools are open and hibernates it after they close", async () => {
    using _state = setup();
    reconcilePreviewServerSessions(threadRef, {
      sessions: [snapshot("tab_devtools", "2026-01-01T00:00:01.000Z")],
      serverEpoch: "server-devtools",
      revision: 1,
    });
    applyPreviewDesktopState(threadRef, "tab_devtools", desktopOverlay({ devToolsOpen: true }));
    using _timers = fakeTimers();
    await using screen = await renderHost();
    const host = screen.container.querySelector("[data-electron-browser-host]")!;
    const runtimeTabId = previewRuntimeTabId(threadRef, "server-devtools", "tab_devtools");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(HIDDEN_PREVIEW_HIBERNATE_MS);
    });
    expect(host.querySelectorAll("webview")).toHaveLength(1);
    expect(wrapperFor(host, runtimeTabId)?.dataset.previewRendering).not.toBe("hibernated");

    await act(() => {
      applyPreviewDesktopState(threadRef, "tab_devtools", desktopOverlay({ devToolsOpen: false }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HIDDEN_PREVIEW_HIBERNATE_MS);
    });
    expect(host.querySelectorAll("webview")).toHaveLength(0);
    expect(wrapperFor(host, runtimeTabId)?.dataset.previewRendering).toBe("hibernated");
  });
});
