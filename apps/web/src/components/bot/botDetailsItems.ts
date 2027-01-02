import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts";
import { arrayMove } from "@dnd-kit/sortable";
import { msg } from "gt-react";

// Ids are stored in client settings, so never rename one.
export const BOT_DETAILS_ITEMS = [
  {
    id: "supervisedThreads",
    label: msg({ context: "bot details item: threads supervised by Bot" })`Supervised threads`,
    defaultVisible: true,
  },
  {
    id: "inbox",
    label: msg({
      context: "bot details item: todos and active deliveries",
    })`Todos & deliveries`,
    defaultVisible: true,
  },
  {
    id: "lineage",
    label: msg({
      context: "bot details item: subagents and derived threads",
    })`Subagents & lineage`,
    defaultVisible: false,
  },
  {
    id: "automations",
    label: msg("Automations"),
    defaultVisible: false,
  },
  {
    id: "tasks",
    label: msg("Agent tasks"),
    defaultVisible: false,
  },
  {
    id: "machineLoad",
    label: msg({
      context: "bot details item: context window and host resource usage",
    })`Context & machine load`,
    defaultVisible: false,
  },
] as const;

export type BotDetailsItemId = (typeof BOT_DETAILS_ITEMS)[number]["id"];
export type BotDetailsVisibility = Readonly<Record<BotDetailsItemId, boolean>>;

type BotDetailsItem = (typeof BOT_DETAILS_ITEMS)[number];
type BotDetailsItemSettings = Pick<ClientSettings, "botDetailsItems">;

export function resolveBotDetailsVisibility(
  settings: BotDetailsItemSettings,
): BotDetailsVisibility {
  return Object.fromEntries(
    BOT_DETAILS_ITEMS.map((item) => [
      item.id,
      settings.botDetailsItems[item.id] ?? item.defaultVisible,
    ]),
  ) as Record<BotDetailsItemId, boolean>;
}

/** Stores only choices that differ from the default, so a later default change reaches everyone else. */
export function setBotDetailsItem(
  settings: BotDetailsItemSettings,
  item: BotDetailsItem,
  visible: boolean,
): ClientSettings["botDetailsItems"] {
  const { [item.id]: _previous, ...rest } = settings.botDetailsItems;
  return visible === item.defaultVisible ? rest : { ...rest, [item.id]: visible };
}

export function isDefaultBotDetailsVisibility(visibility: BotDetailsVisibility) {
  return BOT_DETAILS_ITEMS.every((item) => visibility[item.id] === item.defaultVisible);
}

export const BOT_DETAILS_BLOCKS = BOT_DETAILS_ITEMS.map((item) => ({
  id: item.id,
  group: null,
  label: item.label,
}));

const DEFAULT_BLOCK_ORDER: ReadonlyArray<BotDetailsItemId> = BOT_DETAILS_ITEMS.map(
  (item) => item.id,
);

/** Saved order first; a block it never mentions, such as one added later, keeps its default neighbor. */
export function resolveBotDetailsOrder(
  settings: Pick<ClientSettings, "botDetailsOrder">,
): ReadonlyArray<BotDetailsItemId> {
  const order = [
    ...new Set(
      settings.botDetailsOrder.filter((id): id is BotDetailsItemId =>
        DEFAULT_BLOCK_ORDER.includes(id as BotDetailsItemId),
      ),
    ),
  ];
  DEFAULT_BLOCK_ORDER.forEach((id, index) => {
    if (order.includes(id)) return;
    const previous = DEFAULT_BLOCK_ORDER[index - 1];
    order.splice(previous === undefined ? 0 : order.indexOf(previous) + 1, 0, id);
  });
  return order;
}

/** Moves a block to where `target` is; an order equal to the default saves as `[]`. */
export function moveBotDetailsBlock(
  order: ReadonlyArray<BotDetailsItemId>,
  id: BotDetailsItemId,
  target: BotDetailsItemId,
): ClientSettings["botDetailsOrder"] {
  const activeIndex = order.indexOf(id);
  const targetIndex = order.indexOf(target);
  if (activeIndex < 0 || targetIndex < 0 || activeIndex === targetIndex) {
    return isDefaultBotDetailsOrder(order) ? [] : [...order];
  }
  const next = arrayMove([...order], activeIndex, targetIndex);
  return isDefaultBotDetailsOrder(next) ? [] : next;
}

export function isDefaultBotDetailsOrder(order: ReadonlyArray<BotDetailsItemId>) {
  return order.join() === DEFAULT_BLOCK_ORDER.join();
}

export const RESET_BOT_DETAILS_ITEMS = {
  botDetailsItems: DEFAULT_CLIENT_SETTINGS.botDetailsItems,
  botDetailsOrder: DEFAULT_CLIENT_SETTINGS.botDetailsOrder,
} satisfies Partial<ClientSettings>;
