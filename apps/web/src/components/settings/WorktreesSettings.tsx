import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { useGT } from "gt-react";

import { AdvancedSettings } from "./AdvancedSettings";
import { ManagedWorktreesSettings } from "./ManagedWorktreesSettings";
import { BranchNamingSettings } from "./BranchNamingSettings";
import {
  HideMergedRemoteBranchesRow,
  MainBranchOnlyRow,
  RemoteBranchDisplayDaysRow,
} from "./WorktreeBranchSettings";
import { WorktreeSubmodulesRow } from "./ProjectDefaultsSettings";
import { ScopedSwitch } from "./ScopedSwitch";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { WorktreeCleanupSection, WorktreesDirectoryRow } from "./StorageSettings";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

function StartFromRemoteRow() {
  const t = useUiTranslation();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      settingKeys={["newWorktreesStartFromOrigin"]}
      {...searchableSetting("start-from-origin")}
      description={t(
        "Uses the latest commit of the base branch’s tracked remote branch, or the same-named branch on origin. If that remote branch is missing, new worktree creation stops. Turn this off to use a local branch.",
      )}
      resetAction={
        settings.newWorktreesStartFromOrigin !==
        DEFAULT_UNIFIED_SETTINGS.newWorktreesStartFromOrigin ? (
          <SettingResetButton
            label={t("new worktrees start from remote")}
            onClick={() =>
              updateSettings({
                newWorktreesStartFromOrigin: DEFAULT_UNIFIED_SETTINGS.newWorktreesStartFromOrigin,
              })
            }
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={["newWorktreesStartFromOrigin"]}
          checked={settings.newWorktreesStartFromOrigin}
          onCheckedChange={(checked) =>
            updateSettings({ newWorktreesStartFromOrigin: Boolean(checked) })
          }
          aria-label={t("Start new worktrees from remote by default")}
        />
      }
    />
  );
}

function SharedDependenciesRow() {
  const t = useUiTranslation();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      settingKeys={["worktreeSharedDependencies"]}
      {...searchableSetting("worktree-shared-dependencies")}
      description={t(
        "Share pnpm packages across worktrees while keeping dependency versions independent. Applies to setup scripts and new terminals; reinstall dependencies to change existing worktrees.",
      )}
      resetAction={
        settings.worktreeSharedDependencies !==
        DEFAULT_UNIFIED_SETTINGS.worktreeSharedDependencies ? (
          <SettingResetButton
            label={t("Shared dependencies")}
            onClick={() =>
              updateSettings({
                worktreeSharedDependencies: DEFAULT_UNIFIED_SETTINGS.worktreeSharedDependencies,
              })
            }
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={["worktreeSharedDependencies"]}
          checked={settings.worktreeSharedDependencies}
          onCheckedChange={(checked) =>
            updateSettings({ worktreeSharedDependencies: Boolean(checked) })
          }
          aria-label={t("Shared dependencies")}
        />
      }
    />
  );
}

export function WorktreesSettingsPanel() {
  const t = useUiTranslation();
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { scope } = useSettingsScope();
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="worktree-creation"
        title={gt({ context: "settings section about creating worktrees" })`Creation`}
      >
        {!isProjectScope && <WorktreesDirectoryRow />}
        <StartFromRemoteRow />
        <MainBranchOnlyRow />
        <MainBranchOnlyRow childWorktree />
        <SharedDependenciesRow />
        <FastWorktreeCheckoutRow />
        <AdvancedSettings targetIds={[searchableSetting("worktree-submodules").id]}>
          <WorktreeSubmodulesRow />
        </AdvancedSettings>
      </SettingsSection>
      <SettingsSection id="worktree-branches" title={t("Branches")}>
        <RemoteBranchDisplayDaysRow />
        <HideMergedRemoteBranchesRow />
        <BranchNamingSettings />
      </SettingsSection>
      <WorktreeCleanupSection />
      <ManagedWorktreesSettings />
    </SettingsPageContainer>
  );
}

function FastWorktreeCheckoutRow() {
  const t = useUiTranslation();
  const searchableSetting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (environment) =>
        environment.serverConfig?.environment.capabilities.fastWorktreeCheckout !== true,
    )
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("worktree-fast-checkout")}
      settingKeys={["fastWorktreeCheckout"]}
      description={t(
        "Prepares a new thread’s worktree while you type (deleted after five minutes if unsent). On a Mac, also clones new worktrees from a cached checkout, which is deleted when you turn this off.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["fastWorktreeCheckout"]}
          checked={settings.fastWorktreeCheckout}
          onCheckedChange={(checked) => updateSettings({ fastWorktreeCheckout: Boolean(checked) })}
          aria-label={t("Fast worktree checkout")}
        />
      }
    />
  );
}
