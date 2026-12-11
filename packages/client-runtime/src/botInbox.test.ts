import type { BotRouterInboxItem, BotRouterInboxItemKind, IsoDateTime } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  BOT_ROUTER_INBOX_KIND_LABELS,
  BOT_SUPERVISION_VIEWS,
  rankBotRouterInboxItems,
} from "./botInbox.ts";

const CREATED_AT = "2026-08-20T00:00:00.000Z" as IsoDateTime;

function item(id: string, kind: BotRouterInboxItemKind): BotRouterInboxItem {
  return {
    id,
    kind,
    targetThreadId: null,
    targetTitle: id,
    laneThreadId: null,
    summary: id,
    detail: null,
    requestId: null,
    createdAt: CREATED_AT,
    resolvedAt: null,
  };
}

describe("bot inbox", () => {
  it("labels every kind and exposes the three shared views", () => {
    for (const kind of [
      "approval",
      "user_input",
      "milestone_ready",
      "watchdog_circuit_open",
      "watchdog_confirmation",
      "mention",
      "delivery_attention",
      "issue_create_confirm",
      "triage_proposal",
    ] satisfies ReadonlyArray<BotRouterInboxItemKind>) {
      expect(BOT_ROUTER_INBOX_KIND_LABELS[kind]).toBeDefined();
    }
    expect([...BOT_SUPERVISION_VIEWS]).toEqual(["router", "lanes", "watchdog", "ledger"]);
  });

  it("ranks all nine kinds by the shared priority", () => {
    const input = [
      item("mention", "mention"),
      item("triage", "triage_proposal"),
      item("milestone", "milestone_ready"),
      item("delivery", "delivery_attention"),
      item("issue", "issue_create_confirm"),
      item("question", "user_input"),
      item("approval", "approval"),
      item("confirmation", "watchdog_confirmation"),
      item("circuit", "watchdog_circuit_open"),
    ];
    expect(rankBotRouterInboxItems(input).map((entry) => entry.id)).toEqual([
      "circuit",
      "confirmation",
      "approval",
      "question",
      "issue",
      "delivery",
      "milestone",
      "triage",
      "mention",
    ]);
  });

  it("drops resolved items and keeps newest first within one rank", () => {
    const older = {
      ...item("older", "user_input"),
      createdAt: "2026-08-19T00:00:00.000Z" as IsoDateTime,
    };
    const newer = {
      ...item("newer", "user_input"),
      createdAt: "2026-08-21T00:00:00.000Z" as IsoDateTime,
    };
    const resolved = { ...item("resolved", "user_input"), resolvedAt: CREATED_AT };
    expect(rankBotRouterInboxItems([older, resolved, newer]).map((entry) => entry.id)).toEqual([
      "newer",
      "older",
    ]);
  });
});
