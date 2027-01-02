import { useGT } from "gt-react";
import { setSidebarActionableFilterActive } from "~/sidebarTriageStore";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function SidebarTriageRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const update = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("sidebar-triage")}
      devicePreference
      description={gt`Keep read completed threads clear in the sidebar, add a Needs my action filter, and enable jumping to the next actionable thread.`}
      control={
        <Switch
          checked={settings.sidebarTriageEnabled}
          aria-label={gt`Sidebar actionable triage`}
          onCheckedChange={(sidebarTriageEnabled) => {
            if (!sidebarTriageEnabled) setSidebarActionableFilterActive(false);
            update({ sidebarTriageEnabled });
          }}
        />
      }
    />
  );
}
