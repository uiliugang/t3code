import { describe, expect, it, vi } from "vite-plus/test";

import {
  HIDDEN_MEMORY_TRIM_DELAY_MS,
  startRendererMemoryLifecycle,
} from "./rendererMemoryLifecycle";

function fakeTimers(): Disposable {
  vi.useFakeTimers();
  return { [Symbol.dispose]: () => void vi.useRealTimers() };
}

class FakeDocumentElement {
  readonly attributes = new Map<string, string>();

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  get isHidden(): boolean {
    return this.attributes.get("data-document-hidden") === "true";
  }
}

class FakeDocument {
  hidden = false;
  readonly documentElement = new FakeDocumentElement();
  private readonly listeners = new Set<() => void>();

  addEventListener(type: string, listener: () => void): void {
    if (type === "visibilitychange") this.listeners.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    if (type === "visibilitychange") this.listeners.delete(listener);
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  setHidden(hidden: boolean): void {
    this.hidden = hidden;
    for (const listener of Array.from(this.listeners)) listener();
  }
}

function harness() {
  const doc = new FakeDocument();
  let activeThreadKey: string | null = "env-1:thread-a";
  const trimRememberedThreadTimelines = vi.fn();
  const clearHighlightedCodeCache = vi.fn();
  const clearMarkdownRenderCache = vi.fn();
  const getActiveThreadKey = vi.fn(() => activeThreadKey);
  const dispose = startRendererMemoryLifecycle({
    doc,
    getActiveThreadKey,
    trimCallbacks: {
      trimRememberedThreadTimelines,
      clearHighlightedCodeCache,
      clearMarkdownRenderCache,
    },
  });
  return {
    doc,
    dispose,
    setActiveThreadKey: (key: string | null) => {
      activeThreadKey = key;
    },
    trimRememberedThreadTimelines,
    clearHighlightedCodeCache,
    clearMarkdownRenderCache,
    getActiveThreadKey,
  };
}

describe("startRendererMemoryLifecycle", () => {
  it("reflects the initial and changing visibility on the root attribute", () => {
    using _timers = fakeTimers();
    const { doc, dispose } = harness();

    expect(doc.documentElement.isHidden).toBe(false);

    doc.setHidden(true);
    expect(doc.documentElement.isHidden).toBe(true);

    doc.setHidden(false);
    expect(doc.documentElement.attributes.has("data-document-hidden")).toBe(false);

    dispose();
  });

  it("marks a page that starts hidden immediately", () => {
    using _timers = fakeTimers();
    const doc = new FakeDocument();
    doc.hidden = true;
    const dispose = startRendererMemoryLifecycle({
      doc,
      getActiveThreadKey: () => null,
      trimCallbacks: {
        trimRememberedThreadTimelines: vi.fn(),
        clearHighlightedCodeCache: vi.fn(),
        clearMarkdownRenderCache: vi.fn(),
      },
    });

    expect(doc.documentElement.isHidden).toBe(true);

    dispose();
  });

  it("cancels the trim when the page becomes visible again before the delay", () => {
    using _timers = fakeTimers();
    const {
      doc,
      dispose,
      trimRememberedThreadTimelines,
      clearHighlightedCodeCache,
      clearMarkdownRenderCache,
    } = harness();

    doc.setHidden(true);
    vi.advanceTimersByTime(HIDDEN_MEMORY_TRIM_DELAY_MS - 1);
    expect(trimRememberedThreadTimelines).not.toHaveBeenCalled();

    doc.setHidden(false);
    vi.advanceTimersByTime(HIDDEN_MEMORY_TRIM_DELAY_MS * 2);

    expect(trimRememberedThreadTimelines).not.toHaveBeenCalled();
    expect(clearHighlightedCodeCache).not.toHaveBeenCalled();
    expect(clearMarkdownRenderCache).not.toHaveBeenCalled();

    dispose();
  });

  it("keeps the active thread's timeline and clears the background render caches after the delay", () => {
    using _timers = fakeTimers();
    const {
      doc,
      dispose,
      setActiveThreadKey,
      trimRememberedThreadTimelines,
      clearHighlightedCodeCache,
      clearMarkdownRenderCache,
      getActiveThreadKey,
    } = harness();

    setActiveThreadKey("env-1:thread-b");
    doc.setHidden(true);
    vi.advanceTimersByTime(HIDDEN_MEMORY_TRIM_DELAY_MS);

    expect(getActiveThreadKey).toHaveBeenCalled();
    expect(trimRememberedThreadTimelines.mock.calls).toEqual([["env-1:thread-b"]]);
    expect(clearHighlightedCodeCache).toHaveBeenCalledTimes(1);
    expect(clearMarkdownRenderCache).toHaveBeenCalledTimes(1);

    dispose();
  });

  it("does not trim if the page came back visible exactly as the timer fired", () => {
    using _timers = fakeTimers();
    const { doc, dispose, trimRememberedThreadTimelines } = harness();

    doc.setHidden(true);
    // The visibility change and the timer are separate tasks; simulate the page
    // turning visible before the queued callback runs.
    doc.hidden = false;
    vi.advanceTimersByTime(HIDDEN_MEMORY_TRIM_DELAY_MS);

    expect(trimRememberedThreadTimelines).not.toHaveBeenCalled();

    dispose();
  });

  it("removes its listener, cancels a pending trim, and clears the hidden attribute on dispose", () => {
    using _timers = fakeTimers();
    const { doc, dispose, trimRememberedThreadTimelines } = harness();

    expect(doc.listenerCount).toBe(1);

    doc.setHidden(true);
    expect(doc.documentElement.isHidden).toBe(true);
    dispose();

    expect(doc.listenerCount).toBe(0);
    // Disposing while hidden must not leave the page's animations paused for good.
    expect(doc.documentElement.attributes.has("data-document-hidden")).toBe(false);

    vi.advanceTimersByTime(HIDDEN_MEMORY_TRIM_DELAY_MS * 2);
    expect(trimRememberedThreadTimelines).not.toHaveBeenCalled();
  });
});
