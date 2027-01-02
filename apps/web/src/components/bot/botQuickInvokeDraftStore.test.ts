import { describe, expect, it, vi } from "vite-plus/test";

import {
  BOT_QUICK_INVOKE_DRAFTS_STORAGE_KEY,
  clearBotQuickInvokeDraft,
  resetBotQuickInvokeDraftStoreForTest,
  setBotQuickInvokeDraft,
} from "./botQuickInvokeDraftStore";

describe("botQuickInvokeDraftStore", () => {
  it("recovers after a transient QuotaExceededError so later writes and clears still persist", () => {
    const store = new Map<string, string>();
    let failNextSetItem = false;
    const localStorageStub = {
      getItem: vi.fn((key: string) => store.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => {
        if (failNextSetItem) {
          failNextSetItem = false;
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }
        store.set(key, value);
      }),
      removeItem: vi.fn((key: string) => {
        store.delete(key);
      }),
    };
    const originalWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        localStorage: localStorageStub,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });
    try {
      resetBotQuickInvokeDraftStoreForTest();
      const t0 = 1_700_000_000_000;

      setBotQuickInvokeDraft("thread:env:a", "initial", t0);
      expect(store.get(BOT_QUICK_INVOKE_DRAFTS_STORAGE_KEY)).toContain("initial");

      failNextSetItem = true;
      setBotQuickInvokeDraft("thread:env:a", "too-big", t0 + 10);

      // A later shorter write and clear must still succeed instead of staying permanently disabled.
      setBotQuickInvokeDraft("thread:env:a", "short", t0 + 20);
      expect(store.get(BOT_QUICK_INVOKE_DRAFTS_STORAGE_KEY)).toContain("short");

      clearBotQuickInvokeDraft("thread:env:a", t0 + 30);
      expect(store.has(BOT_QUICK_INVOKE_DRAFTS_STORAGE_KEY)).toBe(false);
    } finally {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: originalWindow,
      });
      resetBotQuickInvokeDraftStoreForTest();
    }
  });
});
