import { useGT, useMessages } from "gt-react";

import {
  getClientSettings,
  updateClientSettings,
  useClientSettings,
} from "../../hooks/useSettings";
import { MenuCheckboxItem, MenuGroup, MenuGroupLabel, MenuItem, MenuSeparator } from "../ui/menu";
import {
  BOT_DETAILS_ITEMS,
  isDefaultBotDetailsOrder,
  isDefaultBotDetailsVisibility,
  RESET_BOT_DETAILS_ITEMS,
  resolveBotDetailsOrder,
  resolveBotDetailsVisibility,
  setBotDetailsItem,
} from "./botDetailsItems";

/** Menu body that shows and hides Bot details items. The Bot card's context menu and Bot settings share it. */
export function BotDetailsItemsMenuItems() {
  const gt = useGT();
  const m = useMessages();
  const visibility = useClientSettings(resolveBotDetailsVisibility);
  const order = useClientSettings(resolveBotDetailsOrder);
  return (
    <>
      <MenuGroup>
        <MenuGroupLabel>{gt`Show in Bot details`}</MenuGroupLabel>
        {BOT_DETAILS_ITEMS.map((item) => (
          <MenuCheckboxItem
            key={item.id}
            checked={visibility[item.id]}
            onCheckedChange={(checked) =>
              updateClientSettings({
                botDetailsItems: setBotDetailsItem(getClientSettings(), item, checked),
              })
            }
          >
            {m(item.label)}
          </MenuCheckboxItem>
        ))}
      </MenuGroup>
      <MenuSeparator />
      <MenuItem
        disabled={isDefaultBotDetailsVisibility(visibility) && isDefaultBotDetailsOrder(order)}
        onClick={() => updateClientSettings(RESET_BOT_DETAILS_ITEMS)}
      >
        {gt`Reset to default`}
      </MenuItem>
    </>
  );
}
