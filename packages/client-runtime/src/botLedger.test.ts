import { describe, expect, it } from "vite-plus/test";
import type { WorkItemSummary } from "@t3tools/contracts";

import {
  BOT_LEDGER_STALE_DAYS,
  BOT_LEDGER_STALE_MS,
  partitionBotLedgerItems,
} from "./botLedger.ts";

const NOW = Date.parse("2026-12-11T00:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

function item(
  overrides: Omit<Partial<WorkItemSummary>, "id"> & { readonly id: string },
): WorkItemSummary {
  return {
    projectId: "project",
    title: overrides.id,
    description: "",
    specRevision: 1,
    version: 1,
    status: "in_progress",
    priority: "P2",
    archived: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
    executionCount: 0,
    activeExecutionCount: 0,
    ...overrides,
  } as unknown as WorkItemSummary;
}

function delivery(
  progress: "awaiting_merge" | "delivery_complete",
  synced: boolean,
  error: string | null = null,
) {
  return {
    revision: 1,
    progress,
    mergedPullRequests: progress === "delivery_complete" ? 1 : 0,
    requiredPullRequests: 1,
    releasedServices: progress === "delivery_complete" ? 1 : 0,
    changedServices: 1,
    synced,
    error,
  };
}

function issue(provider: "meituan" | "github", id = "42") {
  return {
    provider,
    id,
    url: `https://example.com/${id}`,
    repository: "repo",
  };
}

describe("partitionBotLedgerItems", () => {
  it("splits deliveries into the Meituan and GitHub rails", () => {
    const result = partitionBotLedgerItems(
      [
        item({
          id: "ones",
          issue: issue("meituan", "7"),
          deliverySummary: delivery("awaiting_merge", false),
        }),
        item({
          id: "github",
          issue: issue("github", "9"),
          deliverySummary: delivery("awaiting_merge", false),
        }),
      ],
      { nowMs: NOW, includeHistory: false },
    );

    expect(result.activeDeliveries.map((entry) => entry.track)).toEqual(["meituan", "github"]);
    expect(result.activeDeliveries.map((entry) => entry.item.id)).toEqual(["ones", "github"]);
    expect(result.todos).toEqual([]);
    expect(result.closedItems).toEqual([]);
  });

  it("keeps zero-form Todos apart and closes a finished Todo", () => {
    const result = partitionBotLedgerItems(
      [
        item({ id: "open-todo", status: "todo", updatedAt: "2026-12-10T00:00:00.000Z" }),
        item({ id: "done-todo", status: "done", updatedAt: "2026-12-09T00:00:00.000Z" }),
      ],
      { nowMs: NOW, includeHistory: false },
    );

    expect(result.todos.map((entry) => entry.id)).toEqual(["open-todo"]);
    expect(result.closedItems.map((entry) => entry.id)).toEqual(["done-todo"]);
  });

  it("treats synced delivery-complete and archived items as closed", () => {
    const result = partitionBotLedgerItems(
      [
        item({
          id: "complete",
          issue: issue("meituan"),
          deliverySummary: delivery("delivery_complete", true),
        }),
        item({
          id: "unsynced",
          issue: issue("meituan"),
          deliverySummary: delivery("delivery_complete", false),
        }),
        item({ id: "archived", archived: true }),
      ],
      { nowMs: NOW, includeHistory: false },
    );

    expect(result.closedItems.map((entry) => entry.id)).toEqual(["complete", "archived"]);
    expect(result.activeDeliveries.map((entry) => entry.item.id)).toEqual(["unsynced"]);
  });

  it("folds rows older than the 30-day window and counts them", () => {
    expect(BOT_LEDGER_STALE_DAYS).toBe(30);
    // 2026-11-12 is 29 days before NOW; 2026-11-10 is 31 days before.
    const recent = item({ id: "recent", updatedAt: "2026-11-12T00:00:00.000Z" });
    const stale = item({ id: "stale", updatedAt: "2026-11-10T00:00:00.000Z" });
    const invalid = item({ id: "invalid", updatedAt: "not-a-date" });

    const folded = partitionBotLedgerItems([recent, stale, invalid], {
      nowMs: NOW,
      includeHistory: false,
    });
    expect(folded.todos.map((entry) => entry.id)).toEqual(["recent", "invalid"]);
    expect(folded.hiddenHistoryCount).toBe(1);

    const all = partitionBotLedgerItems([recent, stale, invalid], {
      nowMs: NOW,
      includeHistory: true,
    });
    expect(all.todos).toHaveLength(3);
    expect(all.hiddenHistoryCount).toBe(0);
    expect(BOT_LEDGER_STALE_MS).toBe(30 * DAY_MS);
  });

  it("ignores issue-linked items that have no delivery summary yet", () => {
    const result = partitionBotLedgerItems([item({ id: "linked", issue: issue("github") })], {
      nowMs: NOW,
      includeHistory: false,
    });
    expect(result.activeDeliveries).toEqual([]);
    expect(result.todos).toEqual([]);
    expect(result.closedItems).toEqual([]);
  });
});
