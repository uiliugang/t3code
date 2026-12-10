import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type {
  BrowserApi,
  BrowserTab,
  TabCreateProperties,
  WebNavigationDetails,
} from "../shared/browserApi.ts";
import { PolicyGate } from "./policyGate.ts";
import { TabRegistry } from "./tabRegistry.ts";

type Listener = (details: WebNavigationDetails) => void;

const makeApi = (created: BrowserTab, refreshed: BrowserTab) => {
  const completed: Listener[] = [];
  const create = vi.fn(async (_properties: TabCreateProperties) => created);
  const get = vi.fn(async (_tabId: number) => refreshed);
  const executeScript = vi.fn(async () => [{ result: true }]);
  const event = (sink: Listener[]) => ({
    addListener: (listener: Listener) => sink.push(listener),
    removeListener: () => undefined,
  });
  const api = {
    tabs: {
      create,
      get,
      remove: vi.fn(async () => undefined),
      update: vi.fn(async () => undefined),
      query: vi.fn(async () => []),
      sendMessage: vi.fn(async () => ({ ok: true, result: null })),
      onRemoved: { addListener: () => undefined, removeListener: () => undefined },
    },
    webNavigation: {
      onCommitted: event([]),
      onCompleted: event(completed),
      onErrorOccurred: event([]),
    },
    contextualIdentities: { query: vi.fn(async () => []), create: vi.fn() },
    scripting: { executeScript },
  } as unknown as BrowserApi;
  return { api, create, get, executeScript, completed };
};

const makeRegistry = (api: BrowserApi, policy: PolicyGate) => {
  const registry = new TabRegistry({ api, policy, emit: () => undefined });
  registry.install();
  return registry;
};

afterEach(() => {
  vi.useRealTimers();
});

describe("TabRegistry.openTab", () => {
  it("waits for the first navigation, then refreshes the real url and injects the content script", async () => {
    vi.useFakeTimers();
    const { api, get, executeScript } = makeApi(
      { id: 1, url: "https://example.com", title: "", status: "loading", windowId: 9 },
      { id: 1, url: "https://example.com/final", title: "Final", status: "complete" },
    );
    const policy = new PolicyGate({ authorizedContainerIds: ["work"] });
    const registry = makeRegistry(api, policy);

    const opening = registry.openTab({
      threadId: "thread-1",
      tabId: "tab-1",
      url: "https://example.com",
      containerId: "work",
      timeoutMs: 1_000,
    });
    await vi.advanceTimersByTimeAsync(1_001);
    const opened = await opening;

    expect(get).toHaveBeenCalledWith(1);
    expect(opened).toEqual({ url: "https://example.com/final", title: "Final" });
    expect(executeScript).toHaveBeenCalled();
    expect(registry.find("thread-1", "tab-1")?.url).toBe("https://example.com/final");
  });

  it("returns as soon as a completed navigation settles", async () => {
    vi.useFakeTimers();
    const { api, get, completed } = makeApi(
      { id: 2, url: "https://example.com", title: "", status: "loading", windowId: 9 },
      { id: 2, url: "https://example.com/done", title: "Done", status: "complete" },
    );
    const policy = new PolicyGate({ authorizedContainerIds: ["work"] });
    const registry = makeRegistry(api, policy);

    const opening = registry.openTab({
      threadId: "thread-1",
      tabId: "tab-1",
      url: "https://example.com",
      containerId: "work",
      timeoutMs: 30_000,
    });
    // Let create() and the load waiter settle before the event is delivered.
    await vi.advanceTimersByTimeAsync(0);
    completed[0]!({ tabId: 2, frameId: 0, url: "https://example.com/done" });
    const opened = await opening;

    expect(get).toHaveBeenCalledWith(2);
    expect(opened.url).toBe("https://example.com/done");
  });

  it("does not wait when the created tab is already complete", async () => {
    const { api, get, executeScript } = makeApi(
      { id: 3, url: "about:blank", title: "New Tab", status: "complete", windowId: 9 },
      { id: 3, url: "https://example.com/never", title: "Never", status: "complete" },
    );
    const policy = new PolicyGate({ authorizedContainerIds: ["work"] });
    const registry = makeRegistry(api, policy);

    const opened = await registry.openTab({
      threadId: "thread-1",
      tabId: "tab-1",
      containerId: "work",
    });

    expect(opened).toEqual({ url: "about:blank", title: "New Tab" });
    expect(get).not.toHaveBeenCalled();
    expect(executeScript).toHaveBeenCalled();
  });
});
