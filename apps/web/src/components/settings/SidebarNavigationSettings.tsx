import {
  NAVIGATION_ENTRY_LABELS,
  OPTIONAL_NAVIGATION_ENTRIES,
} from "@t3tools/client-runtime/navigation-entries";
import { DEFAULT_BOT_ICON, effectiveBotName } from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { ChartNoAxesColumnIcon, ChevronDownIcon, ClipboardListIcon } from "lucide-react";
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { resolveBotTarget } from "../../lib/bot";
import { useServerConfigs } from "../../state/entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../../state/environments";
import { BOT_ICON_COMPONENTS } from "../bot/BotPetIcon";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Button } from "../ui/button";
import { Menu, MenuCheckboxItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const NAVIGATION_ENTRY_ICONS = {
  bot: BOT_ICON_COMPONENTS[DEFAULT_BOT_ICON],
  pullRequests: PullRequestGlyph.pullRequest,
  issues: ClipboardListIcon,
  usage: ChartNoAxesColumnIcon,
} as const;

export function SidebarNavigationSettings() {
  const gt = useGT();
  const t = useUiTranslation();
  const m = useMessages();
  const setting = useSearchableSetting();
  const [hidden, setHidden] = useHiddenNavigationEntries();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const serverConfigs = useServerConfigs();
  const botTarget = resolveBotTarget({
    connectedEnvironmentIds,
    serverConfigs,
    preferredEnvironmentId: primaryEnvironmentId,
  });
  const availableEntries = OPTIONAL_NAVIGATION_ENTRIES.filter(
    (entry) =>
      (entry !== "bot" || botTarget !== null) && (entry !== "issues" || botTarget === null),
  );
  const visibleCount = availableEntries.filter((entry) => !hidden.includes(entry)).length;
  return (
    <SettingsRow
      {...setting("navigation-entries")}
      devicePreference
      description={
        <T>
          Choose which links appear in the sidebar. Settings always stays visible. Saved on this
          device.
        </T>
      }
      resetAction={
        hidden.length > 0 ? (
          <SettingResetButton
            ariaLabel={gt`Show all navigation entries`}
            onClick={() => setHidden([])}
          />
        ) : null
      }
      control={
        <Menu>
          <MenuTrigger
            render={
              <Button
                variant="outline"
                size="sm"
                className="w-full justify-between sm:w-44"
                aria-label={gt`Navigation entries: ${{ enabled: visibleCount }} of ${{ total: availableEntries.length }} on`}
              />
            }
          >
            <T>
              <Var>{visibleCount}</Var> of <Var>{availableEntries.length}</Var> on
            </T>
            <ChevronDownIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            {availableEntries.map((entry) => {
              const Icon =
                entry === "bot" && botTarget !== null
                  ? BOT_ICON_COMPONENTS[botTarget.settings.botIcon]
                  : NAVIGATION_ENTRY_ICONS[entry];
              const label =
                entry === "issues"
                  ? t("Requirements board")
                  : entry === "bot" && botTarget !== null
                    ? effectiveBotName(botTarget.settings.botName)
                    : m(NAVIGATION_ENTRY_LABELS[entry]);
              return (
                <MenuCheckboxItem
                  key={entry}
                  indicatorPlacement="end"
                  checked={!hidden.includes(entry)}
                  onCheckedChange={(checked) =>
                    setHidden((current) =>
                      checked ? current.filter((value) => value !== entry) : [...current, entry],
                    )
                  }
                >
                  <span className="flex items-center gap-2">
                    <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                    <span>{label}</span>
                  </span>
                </MenuCheckboxItem>
              );
            })}
          </MenuPopup>
        </Menu>
      }
    />
  );
}
