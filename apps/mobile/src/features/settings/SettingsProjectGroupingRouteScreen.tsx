import { msg, useGT, useMessages } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { resolveSpotlightExclusionControlState } from "@t3tools/client-runtime/state/server";
import type {
  EnvironmentId,
  SidebarGroupBy,
  SidebarProjectGroupingMode,
  SidebarTagMembershipMode,
  SpotlightExclusionStatus,
} from "@t3tools/contracts";
import {
  DEFAULT_SIDEBAR_GROUP_BY,
  DEFAULT_SIDEBAR_TAG_MEMBERSHIP_MODE,
} from "@t3tools/contracts/settings";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";

import { SettingsScreen } from "./components/SettingsScreen";
import {
  mobileProjectGroupingModePatch,
  resolveMobileProjectGroupingSettings,
} from "../../state/project-grouping";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { SettingsSection } from "./components/SettingsSection";
import { LanguageSettingsSection } from "./SettingsLanguageRouteScreen";
import { NewThreadSettingsSection, WorkingSectionRow } from "./ThreadSettingsSections";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";
import { useUiTranslation } from "../../lib/useUiTranslation";

const GROUPING_OPTIONS: ReadonlyArray<{
  readonly mode: SidebarProjectGroupingMode;
  readonly label: string;
  readonly description: string;
}> = [
  {
    mode: "repository",
    label: msg("Group by repository"),
    description: msg("Matching repositories appear as one project."),
  },
  {
    mode: "repository_path",
    label: msg("Group by repository path"),
    description: msg("Keep monorepo paths separate."),
  },
  {
    mode: "separate",
    label: msg("Keep separate"),
    description: msg("Show every workspace as its own project."),
  },
];

const SIDEBAR_GROUP_BY_OPTIONS: ReadonlyArray<{
  readonly value: SidebarGroupBy;
  readonly label: string;
  readonly description: string;
}> = [
  {
    value: "tag",
    label: msg("Group by tag"),
    description: msg("Group active threads by repository tags and manual scratch tags."),
  },
  {
    value: "repository",
    label: msg("Group by repository"),
    description: msg("Group active threads by single repository across machines."),
  },
  {
    value: "none",
    label: msg("No grouping"),
    description: msg("Show a flat chronological timeline."),
  },
];

const MEMBERSHIP_MODE_OPTIONS: ReadonlyArray<{
  readonly value: SidebarTagMembershipMode;
  readonly label: string;
  readonly description: string;
}> = [
  {
    value: "multi",
    label: msg("Multi-home"),
    description: msg("Show a thread under every matching group."),
  },
  {
    value: "single",
    label: msg("Single-home"),
    description: msg("Show each active thread in one primary group."),
  },
];

function SpotlightExclusionTargetRow({
  target,
  showEnvironmentLabel,
}: {
  readonly target: SettingsTarget;
  readonly showEnvironmentLabel: boolean;
}) {
  const m = useMessages();
  const gt = useGT();
  const environmentId = target.environmentId;
  const query = useEnvironmentQuery(
    serverEnvironment.spotlightExclusion({ environmentId, input: {} }),
  );
  const canWrite = useAtomValue(
    serverEnvironment.setSpotlightExclusion.permissionAtom(environmentId),
  );
  const setSpotlightExclusion = useAtomCommand(serverEnvironment.setSpotlightExclusion, {
    reportFailure: false,
  });
  const [saving, setSaving] = useState(false);
  const [confirmed, setConfirmed] = useState<{
    readonly environmentId: EnvironmentId;
    readonly baseToken: number;
    readonly status: SpotlightExclusionStatus;
  } | null>(null);

  const controlState = resolveSpotlightExclusionControlState({
    environmentId,
    queryData: query.data,
    queryError: query.error,
    queryToken: query.dataUpdatedAt,
    confirmed,
    saving,
    canWrite,
  });
  const label = showEnvironmentLabel
    ? gt`Exclude .t3 from Spotlight (${{ environment: target.label }})`
    : gt`Exclude .t3 from Spotlight`;

  if (controlState.mode === "error") {
    return (
      <ListActionRow
        icon="magnifyingglass"
        label={label}
        description={controlState.error}
        detail={gt`Retry`}
        loading={query.isPending}
        trailingIcon="arrow.clockwise"
        onPress={() => query.refresh()}
      />
    );
  }

  const subtitle =
    controlState.mode === "unavailable"
      ? gt`Unavailable on this macOS version. Exclude .t3 in System Settings → Spotlight → Search Privacy.`
      : controlState.mode === "inherited"
        ? gt`Already excluded via parent folder ${{ directory: controlState.status.excludedByParent }} in System Settings.`
        : gt`Prevent macOS Spotlight from indexing the frequently written .t3 folder.`;

  const handleToggle = async (nextChecked: boolean) => {
    if (controlState.mode !== "ready" || controlState.disabled) return;
    const baseToken = query.dataUpdatedAt;
    setSaving(true);
    const result = await setSpotlightExclusion({
      environmentId,
      input: { excluded: nextChecked },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setConfirmed({ environmentId, baseToken, status: result.value });
      return;
    }
    const error = squashAtomCommandFailure(result);
    Dialog.alert(
      m(msg("Could not update Spotlight exclusion")),
      error instanceof Error && error.message.trim().length > 0
        ? error.message
        : m(msg("Something went wrong.")),
    );
  };

  return (
    <SettingsSwitchRow
      icon="magnifyingglass"
      label={label}
      subtitle={subtitle}
      value={controlState.checked}
      disabled={controlState.disabled}
      onValueChange={(value) => {
        void handleToggle(value);
      }}
    />
  );
}

function SpotlightExclusionSection() {
  const gt = useGT();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const spotlightTargets = selectedTargets.filter(
    (target) => target.serverConfig.environment.capabilities.spotlightExclusion === true,
  );
  if (spotlightTargets.length === 0) return null;
  return (
    <SettingsSection title={gt({ context: "settings section heading" })`System`}>
      {spotlightTargets.map((target) => (
        <SpotlightExclusionTargetRow
          key={target.environmentId}
          target={target}
          showEnvironmentLabel={spotlightTargets.length > 1}
        />
      ))}
    </SettingsSection>
  );
}

export function SettingsProjectGroupingRouteScreen() {
  const m = useMessages();
  const t = useUiTranslation();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferencesReady = AsyncResult.isSuccess(preferencesResult) && !preferencesResult.waiting;
  const selectedMode = AsyncResult.isSuccess(preferencesResult)
    ? resolveMobileProjectGroupingSettings(preferencesResult.value).sidebarProjectGroupingMode
    : null;
  const boringSidebarEnabled =
    AsyncResult.isSuccess(preferencesResult) &&
    preferencesResult.value.boringSidebarEnabled === true;
  const sidebarGroupBy: SidebarGroupBy = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.sidebarGroupBy ??
      (preferencesResult.value.boringSidebarEnabled === false ? "none" : DEFAULT_SIDEBAR_GROUP_BY))
    : DEFAULT_SIDEBAR_GROUP_BY;
  const sidebarTagMembershipMode: SidebarTagMembershipMode = AsyncResult.isSuccess(
    preferencesResult,
  )
    ? (preferencesResult.value.sidebarTagMembershipMode ?? DEFAULT_SIDEBAR_TAG_MEMBERSHIP_MODE)
    : DEFAULT_SIDEBAR_TAG_MEMBERSHIP_MODE;
  const boringSidebarMultilineRows =
    !AsyncResult.isSuccess(preferencesResult) ||
    preferencesResult.value.boringSidebarMultilineRows !== false;

  return (
    <SettingsScreen title={t("General")}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-3 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <LanguageSettingsSection />
        <SettingsSection title={gt`Project grouping`}>
          {GROUPING_OPTIONS.map((option, index) => (
            <SettingsChoiceRow
              key={option.mode}
              label={m(option.label)}
              description={m(option.description)}
              selected={selectedMode === option.mode}
              separated={index > 0}
              disabled={!preferencesReady}
              onPress={() => {
                void savePreferences(mobileProjectGroupingModePatch(option.mode));
              }}
            />
          ))}
        </SettingsSection>
        <SettingsSection title={gt`Sidebar`}>
          {SIDEBAR_GROUP_BY_OPTIONS.map((option, index) => (
            <SettingsChoiceRow
              key={option.value}
              label={m(option.label)}
              description={m(option.description)}
              selected={sidebarGroupBy === option.value}
              separated={index > 0}
              disabled={!preferencesReady}
              onPress={() => {
                void savePreferences({
                  sidebarGroupBy: option.value,
                  boringSidebarEnabled: option.value !== "none",
                });
              }}
            />
          ))}
          {sidebarGroupBy !== "none"
            ? MEMBERSHIP_MODE_OPTIONS.map((option) => (
                <SettingsChoiceRow
                  key={option.value}
                  label={m(option.label)}
                  description={m(option.description)}
                  selected={sidebarTagMembershipMode === option.value}
                  separated
                  disabled={!preferencesReady}
                  onPress={() => {
                    void savePreferences({ sidebarTagMembershipMode: option.value });
                  }}
                />
              ))
            : null}
          {boringSidebarEnabled || sidebarGroupBy !== "none" ? (
            <SettingsSwitchRow
              icon="text.alignleft"
              label={gt`Use Thread rows layout in folders`}
              subtitle={gt`Show folder threads with the items you arrange in Thread rows instead of a single line.`}
              value={boringSidebarMultilineRows}
              disabled={!preferencesReady}
              onValueChange={(value) => {
                void savePreferences({ boringSidebarMultilineRows: value });
              }}
            />
          ) : null}
          <WorkingSectionRow disabled={!preferencesReady} />
        </SettingsSection>
        <NewThreadSettingsSection />
        <SpotlightExclusionSection />
      </ScrollView>
    </SettingsScreen>
  );
}
