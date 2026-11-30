import { T, useGT } from "gt-react";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { isMacPlatform } from "../../lib/utils";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { AgentStatusColorsSettings } from "./AgentStatusColorsSettings";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function SubagentDisplaySettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const modifierLabel = isMacPlatform(navigator.platform) ? "⌘" : "Ctrl";
  return (
    <SettingsSection id="side-threads" variant="plain" title={gt("Agents and side chats")}>
      <SettingsRow
        {...setting("side-thread-open-target")}
        description={
          settings.sideThreadOpenTarget === "panel"
            ? gt(
                "Automatic subagents, side chats, and linked threads open here. {modifier}-click or middle-click opens them in the main view. Tasks you delegate use agent tabs.",
                { modifier: modifierLabel },
              )
            : gt(
                "Automatic subagents, side chats, and linked threads open here. {modifier}-click or middle-click opens them in the side panel. Tasks you delegate use agent tabs.",
                { modifier: modifierLabel },
              )
        }
        resetAction={
          settings.sideThreadOpenTarget !== DEFAULT_UNIFIED_SETTINGS.sideThreadOpenTarget ? (
            <SettingResetButton
              ariaLabel={gt("Reset where automatic subagents and side chats open to default")}
              onClick={() =>
                updateSettings({
                  sideThreadOpenTarget: DEFAULT_UNIFIED_SETTINGS.sideThreadOpenTarget,
                })
              }
            />
          ) : null
        }
        control={
          <Select
            value={settings.sideThreadOpenTarget}
            onValueChange={(value) => {
              if (value === "panel" || value === "main") {
                updateSettings({ sideThreadOpenTarget: value });
              }
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-auto min-w-0"
              aria-label={gt("Open automatic subagents and side chats in")}
            >
              <SelectValue>
                {settings.sideThreadOpenTarget === "panel" ? gt("Side panel") : gt("Main view")}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value="panel">
                <T>Side panel</T>
              </SelectItem>
              <SelectItem value="main">
                <T>Main view</T>
              </SelectItem>
            </SelectPopup>
          </Select>
        }
      />
      <AgentStatusColorsSettings />
    </SettingsSection>
  );
}
