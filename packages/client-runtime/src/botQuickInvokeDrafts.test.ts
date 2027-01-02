import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  BOT_QUICK_INVOKE_DRAFT_TTL_MS,
  botQuickInvokeDraftKey,
  clearBotQuickInvokeDraftEntry,
  EMPTY_BOT_QUICK_INVOKE_DRAFTS,
  getBotQuickInvokeDraft,
  migrateBotQuickInvokeDraftEntry,
  parseBotQuickInvokeDraftsJson,
  pruneBotQuickInvokeDrafts,
  serializeBotQuickInvokeDraftsJson,
  setBotQuickInvokeDraftEntry,
} from "./botQuickInvokeDrafts.ts";

describe("botQuickInvokeDrafts", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const thread1 = ThreadId.make("thread-1");
  const thread2 = ThreadId.make("thread-2");
  const t0 = 1_700_000_000_000;

  it("derives distinct keys for server threads, draft threads, environments, and global fallback", () => {
    const keyThreadA1 = botQuickInvokeDraftKey({ environmentId: envA, threadId: thread1 });
    const keyThreadA2 = botQuickInvokeDraftKey({ environmentId: envA, threadId: thread2 });
    const keyThreadB1 = botQuickInvokeDraftKey({ environmentId: envB, threadId: thread1 });
    const keyDraft = botQuickInvokeDraftKey({ draftId: "draft-1" });
    const keyEnv = botQuickInvokeDraftKey({ environmentId: envA });
    const keyGlobal = botQuickInvokeDraftKey({});

    expect(new Set([keyThreadA1, keyThreadA2, keyThreadB1, keyDraft, keyEnv, keyGlobal]).size).toBe(
      6,
    );
    expect(keyGlobal).toBe("global");
  });

  it("isolates drafts per thread key and clears only the sent thread", () => {
    const key1 = botQuickInvokeDraftKey({ environmentId: envA, threadId: thread1 });
    const key2 = botQuickInvokeDraftKey({ environmentId: envA, threadId: thread2 });

    let drafts = setBotQuickInvokeDraftEntry(EMPTY_BOT_QUICK_INVOKE_DRAFTS, key1, "check CI ", t0);
    drafts = setBotQuickInvokeDraftEntry(drafts, key2, "review PR", t0 + 1_000);

    expect(getBotQuickInvokeDraft(drafts, key1, t0 + 2_000)).toBe("check CI ");
    expect(getBotQuickInvokeDraft(drafts, key2, t0 + 2_000)).toBe("review PR");

    drafts = clearBotQuickInvokeDraftEntry(drafts, key1, t0 + 3_000);
    expect(getBotQuickInvokeDraft(drafts, key1, t0 + 3_000)).toBe("");
    expect(getBotQuickInvokeDraft(drafts, key2, t0 + 3_000)).toBe("review PR");
    expect(getBotQuickInvokeDraft(drafts, "toString", t0 + 3_000)).toBe("");

    const envKey = botQuickInvokeDraftKey({ environmentId: envA });
    const migrated = migrateBotQuickInvokeDraftEntry(
      setBotQuickInvokeDraftEntry(EMPTY_BOT_QUICK_INVOKE_DRAFTS, envKey, "booting draft", t0),
      envKey,
      key1,
      t0 + 500,
    );
    expect(getBotQuickInvokeDraft(migrated, envKey, t0 + 500)).toBe("");
    expect(getBotQuickInvokeDraft(migrated, key1, t0 + 500)).toBe("booting draft");
  });

  it("keeps drafts within 24 hours and ignores or prunes drafts at or past 24 hours", () => {
    const key = botQuickInvokeDraftKey({ environmentId: envA, threadId: thread1 });
    const drafts = setBotQuickInvokeDraftEntry(EMPTY_BOT_QUICK_INVOKE_DRAFTS, key, "follow up", t0);

    expect(getBotQuickInvokeDraft(drafts, key, t0 + BOT_QUICK_INVOKE_DRAFT_TTL_MS - 1)).toBe(
      "follow up",
    );
    expect(getBotQuickInvokeDraft(drafts, key, t0 + BOT_QUICK_INVOKE_DRAFT_TTL_MS)).toBe("");

    const pruned = pruneBotQuickInvokeDrafts(drafts, t0 + BOT_QUICK_INVOKE_DRAFT_TTL_MS);
    expect(pruned).toEqual(EMPTY_BOT_QUICK_INVOKE_DRAFTS);
  });

  it("drops expired and malformed entries when parsing serialized JSON and caps max entries", () => {
    const raw = serializeBotQuickInvokeDraftsJson({
      fresh: { text: "still valid", updatedAt: t0 },
      stale: { text: "expired", updatedAt: t0 - BOT_QUICK_INVOKE_DRAFT_TTL_MS },
    });
    const parsed = parseBotQuickInvokeDraftsJson(raw, t0);
    expect(parsed.hadDroppedEntries).toBe(true);
    expect(Object.keys(parsed.drafts)).toEqual(["fresh"]);
    expect(getBotQuickInvokeDraft(parsed.drafts, "fresh", t0)).toBe("still valid");

    const corrupt = parseBotQuickInvokeDraftsJson("{not-json", t0);
    expect(corrupt.hadDroppedEntries).toBe(true);
    expect(corrupt.drafts).toEqual(EMPTY_BOT_QUICK_INVOKE_DRAFTS);

    let capped = EMPTY_BOT_QUICK_INVOKE_DRAFTS;
    capped = setBotQuickInvokeDraftEntry(
      capped,
      "k1",
      "first",
      t0,
      BOT_QUICK_INVOKE_DRAFT_TTL_MS,
      2,
    );
    capped = setBotQuickInvokeDraftEntry(
      capped,
      "k2",
      "second",
      t0 + 10,
      BOT_QUICK_INVOKE_DRAFT_TTL_MS,
      2,
    );
    capped = setBotQuickInvokeDraftEntry(
      capped,
      "k3",
      "third",
      t0 + 20,
      BOT_QUICK_INVOKE_DRAFT_TTL_MS,
      2,
    );
    expect(Object.keys(capped).toSorted()).toEqual(["k2", "k3"]);
  });
});
