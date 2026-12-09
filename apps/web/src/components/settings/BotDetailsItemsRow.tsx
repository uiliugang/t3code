import { useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { BotDetailsItemsMenuItems } from "../bot/BotDetailsItemsMenu";
import {
  BOT_DETAILS_ITEMS,
  isDefaultBotDetailsOrder,
  isDefaultBotDetailsVisibility,
  RESET_BOT_DETAILS_ITEMS,
  resolveBotDetailsOrder,
  resolveBotDetailsVisibility,
} from "../bot/botDetailsItems";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuTrigger } from "../ui/menu";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function BotDetailsItemsRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const visibility = useClientSettings(resolveBotDetailsVisibility);
  const order = useClientSettings(resolveBotDetailsOrder);
  const enabled = BOT_DETAILS_ITEMS.filter((item) => visibility[item.id]).length;
  const total = BOT_DETAILS_ITEMS.length;
  return (
    <SettingsRow
      {...searchableSetting("bot-details-items")}
      devicePreference
      description={gt`Choose what the Bot details card shows, independently of regular threads. On the card, right-click for this list or drag an item to move it.`}
      resetAction={
        isDefaultBotDetailsVisibility(visibility) && isDefaultBotDetailsOrder(order) ? null : (
          <SettingResetButton
            ariaLabel={gt`Reset Bot details to default`}
            onClick={() => updateClientSettings(RESET_BOT_DETAILS_ITEMS)}
          />
        )
      }
      control={
        <Menu>
          <MenuTrigger
            render={
              <Button
                variant="outline"
                size="sm"
                className="w-full justify-between sm:w-64"
                aria-label={gt`Bot details: ${{ enabled }} of ${{ total }} on`}
              />
            }
          >
            {gt`${{ enabled }} of ${{ total }} on`}
            <ChevronDownIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            <BotDetailsItemsMenuItems />
          </MenuPopup>
        </Menu>
      }
    />
  );
}
