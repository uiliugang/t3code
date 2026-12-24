import type { SidebarGroupBy, SidebarTagMembershipMode } from "@t3tools/contracts/settings";
import { SlidersHorizontalIcon } from "lucide-react";
import { useGT } from "gt-react";

import { useClientSettings, updateClientSettings } from "../../hooks/useSettings";
import { SidebarMenuButton } from "../ui/sidebar";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";

export function SidebarViewOptionsMenu() {
  const gt = useGT();
  const groupBy = useClientSettings((settings) => settings.sidebarGroupBy);
  const membershipMode = useClientSettings((settings) => settings.sidebarTagMembershipMode);

  const handleGroupByChange = (value: string) => {
    if (value === "tag" || value === "repository" || value === "none") {
      updateClientSettings({ sidebarGroupBy: value as SidebarGroupBy });
    }
  };

  const handleMembershipChange = (value: string) => {
    if (value === "multi" || value === "single") {
      updateClientSettings({ sidebarTagMembershipMode: value as SidebarTagMembershipMode });
    }
  };

  return (
    <Menu>
      <MenuTrigger
        render={
          <SidebarMenuButton
            size="icon"
            type="button"
            aria-label={gt`Sidebar view options`}
            className="size-7 shrink-0"
          />
        }
      >
        <SlidersHorizontalIcon className="size-4" />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuGroup>
          <MenuGroupLabel>{gt`Group by`}</MenuGroupLabel>
          <MenuRadioGroup value={groupBy} onValueChange={handleGroupByChange}>
            <MenuRadioItem value="tag">{gt`Tag`}</MenuRadioItem>
            <MenuRadioItem value="repository">{gt`Repository`}</MenuRadioItem>
            <MenuRadioItem value="none">{gt`Flat list`}</MenuRadioItem>
          </MenuRadioGroup>
        </MenuGroup>
        {groupBy !== "none" ? (
          <>
            <MenuSeparator />
            <MenuGroup>
              <MenuGroupLabel>{gt`Multiple labels`}</MenuGroupLabel>
              <MenuRadioGroup value={membershipMode} onValueChange={handleMembershipChange}>
                <MenuRadioItem value="multi">{gt`Multi-home`}</MenuRadioItem>
                <MenuRadioItem value="single">{gt`Single-home`}</MenuRadioItem>
              </MenuRadioGroup>
            </MenuGroup>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}
