import { useGT } from "gt-react";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function PersonalPromptsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const update = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("personal-prompts")}
      devicePreference
      description={gt`Search your sent prompts and reuse favorites in a draft.`}
      control={
        <Switch
          checked={settings.personalPromptsEnabled}
          aria-label={gt`Prompt history`}
          onCheckedChange={(personalPromptsEnabled) => update({ personalPromptsEnabled })}
        />
      }
    />
  );
}
