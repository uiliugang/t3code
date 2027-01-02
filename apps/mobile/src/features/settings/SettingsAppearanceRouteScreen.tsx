import { useAtomValue } from "@effect/atom-react";
import { clearBookmarkJump } from "@t3tools/client-runtime/messageBookmarks";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentProjects } from "../../state/projects";
import { readEnvironmentScope } from "../../state/session";
import { restoreMobilePresetDrafts } from "../../state/use-composer-drafts";
import {
  messageBookmarksEnabledAtom,
  developmentPresetsEnabledAtom,
  saveMobilePreferences,
  usageLimitsShowUsedAtom,
} from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useGT } from "gt-react-native";
import { Platform } from "react-native";
import { AndroidNavigationAppearanceSection } from "./appearance/sections/AndroidNavigationAppearanceSection";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { CodeAppearanceSection } from "./appearance/sections/CodeAppearanceSection";
import { TerminalAppearanceSection } from "./appearance/sections/TerminalAppearanceSection";
import { TextAppearanceSection } from "./appearance/sections/TextAppearanceSection";
import { ThemeAppearanceSection } from "./appearance/sections/ThemeAppearanceSection";
import { ProjectPresentationSection } from "./appearance/sections/ProjectPresentationSection";
import { BranchIssuesSection } from "./appearance/sections/BranchIssuesSection";
import { ToolCallsAppearanceSection } from "./appearance/sections/ToolCallsAppearanceSection";
import { SidebarAndGroupingSections } from "./SettingsProjectGroupingRouteScreen";

export function SettingsAppearanceRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const bookmarks = useAtomValue(messageBookmarksEnabledAtom);
  const presets = useAtomValue(developmentPresetsEnabledAtom);
  const showUsed = useAtomValue(usageLimitsShowUsedAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);

  return (
    <SettingsScreen title={gt`Appearance & layout`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{
          paddingBottom: Math.max(insets.bottom, 18) + 18,
        }}
      >
        <SettingsSection title={gt`Experimental features`}>
          <SettingsSwitchRow
            label={gt`Message bookmarks`}
            subtitle={gt`Save private notes and jump back to messages on your devices.`}
            value={bookmarks === true}
            disabled={bookmarks === null}
            onValueChange={(value) => {
              if (!value) clearBookmarkJump();
              void savePreferences({ messageBookmarksEnabled: value });
            }}
          />
          <SettingsSwitchRow
            label={gt`Development presets`}
            subtitle={gt`Save model, permissions, workspace, skills and prompt settings for new threads on this device.`}
            value={presets === true}
            disabled={presets === null}
            onValueChange={(value) => {
              if (!value) {
                restoreMobilePresetDrafts(
                  (ref) =>
                    readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope) &&
                    appAtomRegistry.get(environmentProjects.projectAtom(ref)) !== null,
                );
              }
              void savePreferences({ developmentPresetsEnabled: value });
            }}
          />
        </SettingsSection>
        <ThemeAppearanceSection />
        <ProjectPresentationSection />
        <BranchIssuesSection />
        {Platform.OS === "android" ? <AndroidNavigationAppearanceSection /> : null}
        <TextAppearanceSection />
        <TerminalAppearanceSection />
        <CodeAppearanceSection />
        <ToolCallsAppearanceSection />
        <SettingsSection>
          <SettingsSwitchRow
            label={gt`Show usage consumed`}
            subtitle={gt`Fill usage limit bars from 0% to 100% used instead of draining the remaining allowance.`}
            disabled={showUsed === null}
            value={showUsed === true}
            onValueChange={(value) => void savePreferences({ usageLimitsShowUsed: value })}
          />
        </SettingsSection>
        <SettingsSection title={gt`Navigation & layout`}>
          <SettingsRow
            icon="line.3.horizontal"
            label={gt`Navigation tabs`}
            target="SettingsNavigation"
          />
          <SettingsRow icon="text.alignleft" label={gt`Thread rows`} target="SettingsThreadRows" />
          <SettingsRow icon="ellipsis.circle" label={gt`Thread menu`} target="SettingsThreadMenu" />
        </SettingsSection>
        <SidebarAndGroupingSections />
      </ScrollView>
    </SettingsScreen>
  );
}
