import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { BLUE_ORANGE } from "../diffs/useDiffColorOverrides";
import { useAppearancePreferences } from "./appearance/AppearancePreferencesProvider";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

export function SettingsDiffsRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { themeAppearance } = useAppearancePreferences();
  const result = useAtomValue(mobilePreferencesAtom);
  const ready = AsyncResult.isSuccess(result) && !result.waiting;
  const preferences = ready ? result.value : undefined;
  const save = useAtomCommand(saveMobilePreferences);
  const schemes = [
    { scheme: "red-green", label: gt`Red & green`, colors: null },
    { scheme: "blue-orange", label: gt`Blue & orange`, colors: BLUE_ORANGE[themeAppearance] },
  ] as const;

  return (
    <SettingsScreen title={gt`Diffs`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection footer={gt`These settings apply only to this device.`}>
          <SettingsSwitchRow
            icon="text.word.spacing"
            label={gt`Ignore whitespace`}
            value={preferences?.diffIgnoreWhitespace === true}
            disabled={!ready}
            onValueChange={(diffIgnoreWhitespace) => void save({ diffIgnoreWhitespace })}
          />
          <SettingsSwitchRow
            icon="arrow.down.right.and.arrow.up.left"
            label={gt`Collapse files by default`}
            value={preferences?.diffFilesCollapsed === true}
            disabled={!ready}
            onValueChange={(diffFilesCollapsed) => void save({ diffFilesCollapsed })}
          />
        </SettingsSection>
        <SettingsSection title={gt`Diff colors`}>
          {schemes.map(({ scheme, label, colors }, index) => (
            <ListChoiceRow
              key={scheme}
              label={label}
              leading={
                <View className="flex-row gap-1">
                  <View
                    className="size-2.5 rounded-full bg-danger-foreground"
                    style={colors && { backgroundColor: colors.deleteText }}
                  />
                  <View
                    className="size-2.5 rounded-full bg-adaptive-emerald-600-400"
                    style={colors && { backgroundColor: colors.addText }}
                  />
                </View>
              }
              selected={ready && scheme === (preferences?.diffColorScheme ?? "red-green")}
              separated={index > 0}
              disabled={!ready}
              onPress={() => void save({ diffColorScheme: scheme })}
            />
          ))}
        </SettingsSection>
      </ScreenScrollView>
    </SettingsScreen>
  );
}
