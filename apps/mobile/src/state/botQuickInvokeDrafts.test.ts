import { describe, expect, it, vi } from "vite-plus/test";

import {
  flushBotQuickInvokeDraftStoreForTest,
  migrateBotQuickInvokeDraft,
  resetBotQuickInvokeDraftStoreForTest,
  setBotQuickInvokeDraft,
} from "./botQuickInvokeDrafts";

describe("mobile botQuickInvokeDrafts hydration", () => {
  it("defers disk writes until cold-start hydration finishes so other threads are not overwritten", async () => {
    const t0 = 1_700_000_000_000;
    using _now = vi.spyOn(Date, "now").mockReturnValue(t0 + 1_000);

    let resolveRead!: () => void;
    const readGate = new Promise<void>((resolve) => {
      resolveRead = resolve;
    });
    const writes: string[] = [];
    let content: string | null = JSON.stringify({
      "thread:env:a": { text: "saved on disk for A", updatedAt: t0 },
    });

    resetBotQuickInvokeDraftStoreForTest({
      hydrated: false,
      disk: {
        read: async () => {
          await readGate;
          return content;
        },
        write: async (next) => {
          writes.push(next);
          content = next;
        },
        remove: async () => {
          content = null;
        },
      },
    });

    // Edit thread B while cold-start disk hydration is still in flight.
    setBotQuickInvokeDraft("thread:env:b", "typed in B before hydration", t0 + 1_000);
    expect(writes).toEqual([]);

    // Release hydration and flush: both thread A and thread B must survive on disk.
    resolveRead();
    await flushBotQuickInvokeDraftStoreForTest();

    expect(writes).toHaveLength(1);
    const persisted = JSON.parse(content ?? "{}") as Record<string, { readonly text: string }>;
    expect(persisted["thread:env:a"]?.text).toBe("saved on disk for A");
    expect(persisted["thread:env:b"]?.text).toBe("typed in B before hydration");

    resetBotQuickInvokeDraftStoreForTest();
  });

  it("replays env-to-thread migration requested before cold-start hydration finishes", async () => {
    const t0 = 1_700_000_000_000;
    using _now = vi.spyOn(Date, "now").mockReturnValue(t0 + 1_000);

    let resolveRead!: () => void;
    const readGate = new Promise<void>((resolve) => {
      resolveRead = resolve;
    });
    let content: string | null = JSON.stringify({
      "env:env-a": { text: "saved before ensureBot", updatedAt: t0 },
    });

    resetBotQuickInvokeDraftStoreForTest({
      hydrated: false,
      disk: {
        read: async () => {
          await readGate;
          return content;
        },
        write: async (next) => {
          content = next;
        },
        remove: async () => {
          content = null;
        },
      },
    });

    migrateBotQuickInvokeDraft("env:env-a", "thread:env-a:bot-a", t0 + 1_000);
    resolveRead();
    await flushBotQuickInvokeDraftStoreForTest();

    const persisted = JSON.parse(content ?? "{}") as Record<string, { readonly text: string }>;
    expect(persisted["env:env-a"]).toBeUndefined();
    expect(persisted["thread:env-a:bot-a"]?.text).toBe("saved before ensureBot");

    resetBotQuickInvokeDraftStoreForTest();
  });
});
