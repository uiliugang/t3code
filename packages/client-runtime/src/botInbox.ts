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
