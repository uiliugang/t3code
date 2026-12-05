type TimeoutHandle = ReturnType<typeof setTimeout>;

type RendererDocument = {
  readonly hidden: boolean;
  readonly documentElement: {
    removeAttribute(name: string): void;
    setAttribute(name: string, value: string): void;
  };
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
};

interface RendererMemoryTrimCallbacks {
  trimRememberedThreadTimelines(keepThreadKey: string | null): void;
  clearHighlightedCodeCache(): void;
  clearMarkdownRenderCache(): void;
}

/**
 * Long enough that a quick window switch never pays for a rebuild, short enough
 * that a backgrounded app sheds its caches.
 */
export const HIDDEN_MEMORY_TRIM_DELAY_MS = 60_000;

// Only `document.hidden` counts so an unfocused window on a second display keeps animating.
export function startRendererMemoryLifecycle({
  doc = document,
  setTimeoutFn = (callback: () => void, delayMs: number): TimeoutHandle =>
    setTimeout(callback, delayMs),
  clearTimeoutFn = (handle: TimeoutHandle): void => clearTimeout(handle),
  getActiveThreadKey,
  trimCallbacks,
}: {
  doc?: RendererDocument;
  setTimeoutFn?: (callback: () => void, delayMs: number) => TimeoutHandle;
  clearTimeoutFn?: (handle: TimeoutHandle) => void;
  getActiveThreadKey: () => string | null;
  trimCallbacks: RendererMemoryTrimCallbacks;
}): () => void {
  const root = doc.documentElement;
  let pendingTrim: TimeoutHandle | null = null;

  const cancelPendingTrim = () => {
    if (pendingTrim === null) return;
    clearTimeoutFn(pendingTrim);
    pendingTrim = null;
  };

  const scheduleTrim = () => {
    cancelPendingTrim();
    pendingTrim = setTimeoutFn(() => {
      pendingTrim = null;
      // The timer may fire just after the user came back; then there is nothing to shed.
      if (!doc.hidden) return;
      const activeThreadKey = getActiveThreadKey();
      trimCallbacks.trimRememberedThreadTimelines(activeThreadKey);
      trimCallbacks.clearHighlightedCodeCache();
      trimCallbacks.clearMarkdownRenderCache();
    }, HIDDEN_MEMORY_TRIM_DELAY_MS);
  };

  const syncHiddenAttribute = () => {
    if (doc.hidden) {
      root.setAttribute("data-document-hidden", "true");
    } else {
      root.removeAttribute("data-document-hidden");
    }
  };

  const handleVisibilityChange = () => {
    syncHiddenAttribute();
    if (doc.hidden) {
      scheduleTrim();
    } else {
      // A quick switch back keeps the caches warm.
      cancelPendingTrim();
    }
  };

  syncHiddenAttribute();
  if (doc.hidden) scheduleTrim();
  doc.addEventListener("visibilitychange", handleVisibilityChange);

  return () => {
    doc.removeEventListener("visibilitychange", handleVisibilityChange);
    cancelPendingTrim();
    root.removeAttribute("data-document-hidden");
  };
}
