import { BOT_SUPERVISION_VIEWS, type BotSupervisionView } from "@t3tools/client-runtime/bot-inbox";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { BotPage } from "../components/bot/BotPage";
import { parseRequirementsSearch, type RequirementsSearch } from "./_chat.requirements";

function parseView(raw: unknown): BotSupervisionView | undefined {
  return BOT_SUPERVISION_VIEWS.find((view) => view === raw);
}

function parseLedgerTab(raw: unknown): "ledger" | "issues" | undefined {
  return raw === "ledger" || raw === "issues" ? raw : undefined;
}

/**
 * The Bot ledger reuses the requirements board's deep-link fields so old `/requirements` links
 * land on the same detail surfaces without loss; `env`/`view`/`lane` stay the Bot-owned fields.
 */
export type BotSearch = Omit<RequirementsSearch, "view"> & {
  env?: EnvironmentId | undefined;
  view?: BotSupervisionView | undefined;
  lane?: ThreadId | undefined;
  item?: string | undefined;
  ledgerTab?: "ledger" | "issues" | undefined;
  includeHistory?: boolean | undefined;
};

/** Patches accepted by the ledger toolbar; requirements patches fit because `view` is widened. */
export type BotSearchPatch = Omit<
  { [Key in keyof BotSearch]?: BotSearch[Key] | undefined },
  "view"
> & { view?: BotSupervisionView | "board" | "list" | undefined };

export const Route = createFileRoute("/_chat/bot")({
  validateSearch: (raw: Record<string, unknown>): BotSearch => {
    const env = typeof raw.env === "string" ? raw.env.trim() : "";
    const lane = typeof raw.lane === "string" ? raw.lane.trim() : "";
    const item = typeof raw.item === "string" ? raw.item.trim() : "";
    const view = parseView(raw.view);
    const ledgerTab = parseLedgerTab(raw.ledgerTab);
    const includeHistory = raw.includeHistory === true;
    // `view` is Bot-owned here; keep the requirements decoder from validating a ledger tab as a
    // board/list view.
    const { view: _requirementsView, ...requirementsRaw } = raw;
    const { view: _decodedRequirementsView, ...requirements } =
      parseRequirementsSearch(requirementsRaw);
    return {
      ...requirements,
      ...(env.length > 0 ? { env: EnvironmentId.make(env) } : {}),
      ...(view !== undefined ? { view } : {}),
      ...(lane.length > 0 ? { lane: ThreadId.make(lane) } : {}),
      ...(item.length > 0 ? { item } : {}),
      ...(ledgerTab !== undefined ? { ledgerTab } : {}),
      ...(includeHistory ? { includeHistory: true } : {}),
    };
  },
  component: BotPage,
});
