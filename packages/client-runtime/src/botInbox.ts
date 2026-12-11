import {
  BOT_ROUTER_INBOX_KIND_PRIORITY,
  type BotRouterInboxItem,
  type BotRouterInboxItemKind,
} from "@t3tools/contracts";
import { msg, type Msg } from "gt-i18n";

/** The Bot surface's views, shared by the route, page, and mobile screen. */
export const BOT_SUPERVISION_VIEWS = ["router", "lanes", "watchdog", "ledger"] as const;
export type BotSupervisionView = (typeof BOT_SUPERVISION_VIEWS)[number];

/** One label per inbox kind, so web and mobile never drift. */
export const BOT_ROUTER_INBOX_KIND_LABELS: Readonly<Record<BotRouterInboxItemKind, string | Msg>> =
  {
    approval: msg`Approval`,
    user_input: msg`Question`,
    milestone_ready: msg`Milestone ready`,
    watchdog_circuit_open: msg`Circuit open`,
    watchdog_confirmation: msg`Watchdog confirmation`,
    mention: msg`Mention`,
    delivery_attention: msg`Delivery`,
    issue_create_confirm: msg`Create issue`,
    triage_proposal: msg({
      context: "bot inbox label for a newly triaged issue proposal",
    })`New issue`,
  };

/**
 * Unresolved high-signal items, most urgent first; resolved items are dropped. The rank comes
 * from the shared contract constant so the server, web, and mobile agree on one order.
 */
export function rankBotRouterInboxItems(
  items: readonly BotRouterInboxItem[],
): BotRouterInboxItem[] {
  return items
    .filter((item) => item.resolvedAt === null)
    .sort((left, right) => {
      const rankDelta =
        BOT_ROUTER_INBOX_KIND_PRIORITY[left.kind] - BOT_ROUTER_INBOX_KIND_PRIORITY[right.kind];
      if (rankDelta !== 0) return rankDelta;
      return right.createdAt.localeCompare(left.createdAt);
    });
}

/** The one decision a Router card offers; `null` when the reader can only open or dismiss it. */
export type BotInboxPrimaryActionKind =
  | "start_lane"
  | "clarify"
  | "add_todo"
  | "ignore"
  | "confirm_scope"
  | "refresh_delivery"
  | "confirm_create"
  | "recover_now"
  | "reset_circuit";

/** Every action a card can run, including the icon-only dismiss. */
export type BotInboxActionKind = BotInboxPrimaryActionKind | "dismiss";

export interface BotInboxPrimaryPermissions {
  readonly canAct: boolean;
  readonly canMutateWorkItem: boolean;
  readonly canRefreshDelivery: boolean;
  readonly canConfirmIssueCreate: boolean;
  readonly canActOnTriage: boolean;
}

/**
 * Web and mobile must agree on which single action is primary for a card. Kept pure so both
 * surfaces render the same hierarchy without comparing translated labels.
 */
export function resolveBotInboxPrimaryKind(
  item: BotRouterInboxItem,
  permissions: BotInboxPrimaryPermissions,
): BotInboxPrimaryActionKind | null {
  if (item.kind === "watchdog_circuit_open" && permissions.canAct && item.targetThreadId !== null) {
    return "reset_circuit";
  }
  if (item.kind === "watchdog_confirmation" && permissions.canAct && item.targetThreadId !== null) {
    return "recover_now";
  }
  if (item.kind === "delivery_attention" && item.delivery !== undefined) {
    if (item.delivery.canConfirmScope && permissions.canMutateWorkItem) return "confirm_scope";
    if (item.delivery.canRefreshDelivery && permissions.canRefreshDelivery) {
      return "refresh_delivery";
    }
    return null;
  }
  if (item.kind === "issue_create_confirm" && permissions.canConfirmIssueCreate) {
    return "confirm_create";
  }
  if (item.kind === "triage_proposal" && item.triage !== undefined && permissions.canActOnTriage) {
    return "start_lane";
  }
  return null;
}

/** `ONES #2048001 · <title>` for a triage item, `ONES #42 · <title>` for a delivery item. */
export function formatBotInboxSubject(item: BotRouterInboxItem): string {
  const tracker = item.triage?.tracker ?? item.delivery?.provider ?? null;
  const label =
    tracker === "meituan" ? "ONES" : tracker === "github" ? "GitHub" : (tracker ?? null);
  if (item.triage !== undefined) {
    return `${label ?? ""} ${item.triage.displayKey} · ${item.targetTitle}`.trim();
  }
  if (item.delivery !== undefined) {
    return `${label ?? ""} #${item.delivery.issueId} · ${item.targetTitle}`.trim();
  }
  return item.targetTitle;
}

/** Newest settled decision first, one receipt per item, capped so a long session stays bounded. */
export function upsertSettledReceipt<T extends { readonly itemId: string }>(
  receipts: readonly T[],
  next: T,
  max = 20,
): T[] {
  return [next, ...receipts.filter((receipt) => receipt.itemId !== next.itemId)].slice(0, max);
}

/** Hide a receipt while its item is still pending, so both never show at once. */
export function visibleSettledReceipts<T extends { readonly itemId: string }>(
  receipts: readonly T[],
  activeItemIds: ReadonlySet<string>,
): readonly T[] {
  return receipts.filter((receipt) => !activeItemIds.has(receipt.itemId));
}

/** The queue dock is only drawn when it has a decision or a lane to show. */
export function hasQueueDockContent(counts: {
  readonly items: number;
  readonly lanes: number;
}): boolean {
  return counts.items > 0 || counts.lanes > 0;
}
