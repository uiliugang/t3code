import { useMessageBookmarks } from "../chat/MessageBookmarks";
import { useCodeProvenanceSetting, closeTrace } from "~/codeProvenance";
import { useDevelopmentPresets } from "../../hooks/useDevelopmentPresets";
import {
  usePreviousThreadHighlightEnabled,
  usePreviousThreadHighlightStyle,
} from "../../hooks/usePreviousThreadHighlight";
import { restoreDraftPresets } from "../chat/developmentPresetDraft";
import { useUiTranslation } from "~/hooks/useUiTranslation";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { useState } from "react";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { getClientSettings } from "~/hooks/useSettings";
import { useAuth } from "@clerk/react";
import { Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import { TriangleAlertIcon, XIcon } from "lucide-react";
import {
  DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT,
  MAX_WORKFLOW_SKIPPED_RUNS_KEPT,
} from "@t3tools/contracts";

import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { requestConfirmDialog } from "~/confirmDialog";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { sourceControlEnvironment } from "~/state/sourceControl";
import { useAtomCommand } from "~/state/use-atom-command";
import { useT3ConnectAuthPrompt } from "../clerk/useT3ConnectAuthPrompt";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { RemoteBrowsingSettings } from "./RemoteBrowsingSettings";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingsNumberStepper } from "./SettingsNumberStepper";
import { PersonalPromptsRow } from "./PersonalPromptsRow";
import { SidebarTriageRow } from "./SidebarTriageRow";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import { firstManagedDenial, usePrimaryManagedPolicy } from "~/state/managedPolicy";
import { hasDesktopNotifications, hasNotificationSound } from "~/threadNotifications";
import { threadPopoutsSupported } from "~/threadPopoutStore";
import { useNotificationMode } from "./useNotificationMode";

const LabsWarningAccepted = Schema.Boolean;

/** Features still settling in. */
export function LabsSettingsPanel() {
  const subsection = useSettingsSubsection();
  const [bookmarks, setBookmarks] = useMessageBookmarks();
  const [provenance, setProvenance] = useCodeProvenanceSetting();
  const [enabled, setEnabled] = useDevelopmentPresets();
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  return (
    <SettingsPageContainer banner={<LabsNotice />}>
      <SettingsSection {...subsection("beta")}>
        <ModelComparisonRow />
        <SettingsRow
          {...searchableSetting("message-bookmarks")}
          devicePreference
          description={gt`Save private notes and jump back to messages on your devices.`}
          control={
            <Switch
              checked={bookmarks}
              aria-label={gt`Message bookmarks`}
              onCheckedChange={setBookmarks}
            />
          }
        />
        <SettingsRow
          devicePreference
          title={gt`Code provenance`}
          description={gt`Trace selected lines in files and diffs to Git commits and matching thread changes.`}
          control={
            <Switch
              checked={provenance}
              aria-label={gt`Code provenance`}
              onCheckedChange={(value) => {
                if (!value) closeTrace();
                setProvenance(value);
              }}
            />
          }
        />
        <IncrementalPrReviewRow />
        {threadPopoutsSupported ? <ThreadPopoutWindowsRow /> : null}
        <RuntimeDebugRow />
        <TaskBudgetRow />
        <BotWorktreeReuseRow />
        <TerminalCommandSettings />
        <SettingsRow
          {...searchableSetting("development-presets")}
          devicePreference
          description={gt`Save model, permissions, workspace, skills and prompt settings for new threads on this device.`}
          control={
            <Switch
              checked={enabled}
              aria-label={gt`Development presets`}
              onCheckedChange={(value) => {
                setEnabled(value);
                if (!value) restoreDraftPresets();
              }}
            />
          }
        />
        <PreviousThreadHighlightRows />
        <RemoteBrowsingSettings />
        <SelectiveUndoRow />
        <BrowserTestsRow />
        <MeituanIntegrationBetaRow />
        <PersonalPromptsRow />
        <SidebarTriageRow />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function PreviousThreadHighlightRows() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const [enabled, setEnabled] = usePreviousThreadHighlightEnabled();
  const [style, setStyle] = usePreviousThreadHighlightStyle();
  const highlightSetting = searchableSetting("previous-thread-highlight");
  return (
    <>
      <SettingsRow
        {...highlightSetting}
        devicePreference
        description={gt`Highlight the thread you just switched away from in the sidebar so you can jump back quickly.`}
        control={
          <Switch
            checked={enabled}
            aria-label={highlightSetting.title}
            onCheckedChange={(checked) => setEnabled(Boolean(checked))}
          />
        }
      />
      {enabled ? (
        <SettingsRow
          devicePreference
          title={gt`Previous thread highlight style`}
          description={gt`Choose how the previous thread is marked in the sidebar.`}
          control={
            <ToggleGroup
              aria-label={gt`Previous thread highlight style`}
              value={[style]}
              onValueChange={(next) => {
                const value = next[0];
                if (value === "glyph" || value === "trail") setStyle(value);
              }}
            >
              <Toggle value="glyph">
                {gt({ context: "previous thread highlight style" })`Return icon`}
              </Toggle>
              <Toggle value="trail">
                {gt({ context: "previous thread highlight style" })`Trail anchor`}
              </Toggle>
            </ToggleGroup>
          }
        />
      ) : null}
    </>
  );
}

function ModelComparisonRow() {
  const setting = useSearchableSetting()("model-comparison");
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...setting}
      serverScoped
      settingKeys={["modelComparisonEnabled"]}
      description={gt`Automatically compare new multi-model runs. Verification and independent review only start when you confirm.`}
      control={
        <ScopedSwitch
          settingKeys={["modelComparisonEnabled"]}
          checked={settings.modelComparisonEnabled}
          onCheckedChange={(checked) => updateSettings({ modelComparisonEnabled: checked })}
          aria-label={setting.title}
        />
      }
    />
  );
}

function RuntimeDebugRow() {
  const gt = useGT();
  const settings = useScopedSettings();
  const update = useUpdateScopedSettings();
  const { scope, connectedEnvironments } = useSettingsScope();
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    !connectedEnvironments.length ||
    connectedEnvironments.some((e) => !e.serverConfig?.environment.capabilities.runtimeDebug)
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      title={gt`Runtime debugging`}
      settingKeys={["runtimeDebugEnabled"]}
      description={gt`Investigate a running project. Turning this off stops debugging and removes verified temporary logs.`}
      control={
        <ScopedSwitch
          settingKeys={["runtimeDebugEnabled"]}
          checked={settings.runtimeDebugEnabled}
          aria-label={gt`Runtime debugging`}
          onCheckedChange={(enabled) => update({ runtimeDebugEnabled: enabled })}
        />
      }
    />
  );
}

function TaskBudgetRow() {
  const setting = useSearchableSetting()("task-budgets");
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { scope, connectedEnvironments } = useSettingsScope();
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    !connectedEnvironments.length ||
    connectedEnvironments.some(
      (environment) => !environment.serverConfig?.environment.capabilities.taskBudgets,
    )
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      {...setting}
      settingKeys={["taskBudgetsEnabled"]}
      description={gt`Set project defaults and limits in thread usage. Turning this off keeps existing limits and paused tasks until you release them.`}
      control={
        <ScopedSwitch
          settingKeys={["taskBudgetsEnabled"]}
          checked={settings.taskBudgetsEnabled}
          aria-label={setting.title}
          onCheckedChange={(enabled) => updateSettings({ taskBudgetsEnabled: enabled })}
        />
      }
    />
  );
}

function BotWorktreeReuseRow() {
  const setting = useSearchableSetting()("bot-worktree-reuse");
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { scope, connectedEnvironments } = useSettingsScope();
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    !connectedEnvironments.length ||
    connectedEnvironments.some(
      (environment) => !environment.serverConfig?.environment.capabilities.botWorktreeReuse,
    )
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      {...setting}
      settingKeys={["botWorktreeReuse"]}
      description={gt`Prefer reusing clean, settled automation worktrees from the same repository instead of creating new ones for Bot and scheduled tasks. Each task still gets its own directory path and fresh branch, and pure read-only patrols avoid creating worktrees.`}
      control={
        <ScopedSwitch
          settingKeys={["botWorktreeReuse"]}
          checked={settings.botWorktreeReuse}
          aria-label={setting.title}
          onCheckedChange={(enabled) => updateSettings({ botWorktreeReuse: Boolean(enabled) })}
        />
      }
    />
  );
}

function IncrementalPrReviewRow() {
  const setting = useSearchableSetting()("incremental-pr-review");
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...setting}
      serverScoped
      settingKeys={["incrementalPrReviewEnabled"]}
      description={gt`Compare two commits or see changes since your last review. Progress is saved for your hosting account in this environment.`}
      control={
        <ScopedSwitch
          settingKeys={["incrementalPrReviewEnabled"]}
          checked={settings.incrementalPrReviewEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ incrementalPrReviewEnabled: Boolean(checked) })
          }
          aria-label={setting.title}
        />
      }
    />
  );
}

function SelectiveUndoRow() {
  const setting = useSearchableSetting()("selective-undo");
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...setting}
      settingKeys={["selectiveUndoEnabled"]}
      description={gt`Preview and undo verified, unstaged edits in a turn diff. You can restore the last undo in this workspace.`}
      control={
        <ScopedSwitch
          settingKeys={["selectiveUndoEnabled"]}
          checked={settings.selectiveUndoEnabled}
          onCheckedChange={(checked) => updateSettings({ selectiveUndoEnabled: Boolean(checked) })}
          aria-label={setting.title}
        />
      }
    />
  );
}

function BrowserTestsRow() {
  const setting = useSearchableSetting()("browser-tests");
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...setting}
      settingKeys={["browserTestsEnabled"]}
      description={gt`Record and replay project tests in the browser. Agent, PR and workflow access each require separate approval.`}
      control={
        <ScopedSwitch
          settingKeys={["browserTestsEnabled"]}
          checked={settings.browserTestsEnabled}
          onCheckedChange={(checked) => updateSettings({ browserTestsEnabled: Boolean(checked) })}
          aria-label={setting.title}
        />
      }
    />
  );
}

function LabsNotice() {
  const gt = useGT();
  const [dismissed, setDismissed] = useLocalStorage(
    "labs-warning-accepted",
    false,
    LabsWarningAccepted,
  );
  if (dismissed) return null;
  return (
    <Alert variant="warning" controlAlignment="first-line">
      <TriangleAlertIcon />
      <AlertTitle>
        <T>These are EXPERIMENTAL features.</T>
      </AlertTitle>
      <AlertDescription>
        <T>Things here can break, change and disappear at any point</T>
      </AlertDescription>
      <AlertAction>
        <Button
          aria-label={gt`Dismiss`}
          onClick={() => setDismissed(true)}
          size="icon-xs"
          variant="ghost-muted"
        >
          <XIcon />
        </Button>
      </AlertAction>
    </Alert>
  );
}
export function KeepRunningInTrayRow() {
  const searchableSetting = useSearchableSetting();
  const { mode, setMode, requesting, permissionMessage } = useNotificationMode();
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting("keep-running-in-tray")}
      devicePreference
      description={
        permissionMessage ??
        gt`Closing the window keeps T3 Code running in the system tray, so agents and remote connections keep working. Open or quit it from the tray icon. If your desktop has no system tray, closing the window quits T3 Code.`
      }
      control={
        <>
          {settings.keepRunningInTray && !hasDesktopNotifications(mode) ? (
            <Button
              size="xs"
              variant="secondary"
              disabled={requesting}
              onClick={() =>
                void setMode(
                  hasNotificationSound(mode) ? "notifications-and-sound" : "notifications",
                )
              }
            >
              <T>Turn on notifications</T>
            </Button>
          ) : null}
          <Switch
            checked={settings.keepRunningInTray}
            onCheckedChange={(checked) => updateSettings({ keepRunningInTray: Boolean(checked) })}
            aria-label={gt`Keep running in tray`}
          />
        </>
      }
    />
  );
}

export function BroadcastModeRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("broadcast-mode")}
      devicePreference
      description={gt`Hide detected emails, IP addresses and API keys on screen. Some details may still be visible. Sent and copied text stays unchanged.`}
      control={
        <Switch
          checked={settings.broadcastMode}
          onCheckedChange={(broadcastMode) => updateSettings({ broadcastMode })}
          aria-label={searchableSetting("broadcast-mode").title}
        />
      }
    />
  );
}

function ThreadPopoutWindowsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("thread-popout-windows")}
      devicePreference
      description={gt`Open a thread in its own window, from its title or right-click menu.`}
      control={
        <Switch
          checked={settings.threadPopoutWindowsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ threadPopoutWindowsEnabled: Boolean(checked) })
          }
          aria-label={gt`Thread pop-out windows`}
        />
      }
    />
  );
}

export function GuestLinksSettingsRow() {
  /* Clerk is only mounted when this build has T3 Connect. */
  return hasCloudPublicConfig() ? <GuestLinksRowWithSignIn /> : <GuestLinksRow />;
}

/** Signed out of T3 Connect, the row offers to sign in instead of its switch. */
function GuestLinksRowWithSignIn() {
  const t = useUiTranslation();
  const searchableSetting = useSearchableSetting();
  const { isSignedIn } = useAuth();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  // `isSignedIn` is undefined until Clerk loads.
  if (isSignedIn !== false) return <GuestLinksRow />;
  return (
    <SettingsRow
      {...searchableSetting("guest-links")}
      description={t(
        "Share a thread with a guest who watches it live in their browser and sends messages you approve. Sign in to T3 Connect to use guest links.",
      )}
      control={
        <Button size="sm" variant="outline" onClick={openAuthPrompt}>
          {t("Sign in")}
        </Button>
      }
    />
  );
}

function GuestLinksRow() {
  const t = useUiTranslation();
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const messages = useMessages();
  const scope = useOptionalSettingsScope();
  const primaryPolicy = usePrimaryManagedPolicy();
  // Guests arrive through T3 Connect, so a policy that turns Connect off turns this off too.
  const connectDenial = firstManagedDenial(
    scope
      ? scope.connectedEnvironments.map((environment) => environment.serverConfig?.managedPolicy)
      : [primaryPolicy],
    (policy) => managedCapabilityDenial(policy, "connect", messages),
  );
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("guest-links")}
      settingKeys={["guestSharingEnabled"]}
      // Turning guest links off still works without T3 Connect.
      managed={settings.guestSharingEnabled ? undefined : connectDenial}
      description={gt`Share a thread with a guest who watches it live in a browser and sends messages you approve. Requires T3 Connect. Turning it off stops every guest link.`}
      control={
        <ScopedSwitch
          settingKeys={["guestSharingEnabled"]}
          checked={settings.guestSharingEnabled}
          onCheckedChange={(checked) => updateSettings({ guestSharingEnabled: Boolean(checked) })}
          aria-label={t("Guest links")}
        />
      }
    />
  );
}

export function WorkflowsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("workflows-beta")}
      settingKeys={["workflowsEnabled"]}
      description={gt`Run multi-step workflows from files in the workflows folder of this server's T3 home. Open them from the sidebar or command palette. While off, nothing in that folder runs; runs wait until it is on again.`}
      control={
        <ScopedSwitch
          settingKeys={["workflowsEnabled"]}
          checked={settings.workflowsEnabled}
          onCheckedChange={(checked) => updateSettings({ workflowsEnabled: Boolean(checked) })}
          aria-label={gt`Workflows`}
        />
      }
    />
  );
}

export function WorkflowSkippedRunsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["workflowSkippedRunsKept"]);
  const gt = useGT();
  if (!settings.workflowsEnabled) return null;
  const kept = settings.workflowSkippedRunsKept;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("workflow-skipped-runs")}
      settingKeys={["workflowSkippedRunsKept"]}
      description={gt`How many skipped runs each workflow keeps in its history. Older skipped runs are deleted; runs that did something are always kept.`}
      resetAction={
        mixed || kept !== DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT ? (
          <SettingResetButton
            ariaLabel={gt`Reset skipped runs kept to default`}
            onClick={() =>
              updateSettings({ workflowSkippedRunsKept: DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT })
            }
          />
        ) : null
      }
      control={
        <SettingsNumberStepper
          value={mixed ? null : kept}
          min={0}
          max={MAX_WORKFLOW_SKIPPED_RUNS_KEPT}
          ariaLabel={gt`Skipped runs kept`}
          placeholder={mixed ? gt`Mixed` : undefined}
          onValueCommitted={(value) => {
            if (value === null || !Number.isInteger(value) || (!mixed && value === kept)) return;
            updateSettings({ workflowSkippedRunsKept: value });
          }}
        />
      }
    />
  );
}

export function DeleteOldToolCallsRow() {
  const searchableSetting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (environment) =>
        environment.serverConfig?.environment.capabilities.deleteOldToolCalls !== true,
    )
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("delete-old-tool-calls")}
      settingKeys={["deleteOldToolCalls"]}
      description={gt`Permanently delete tool calls and reasoning after a subagent is idle for 2 days or another thread for 30 days, and long tool input and output from before a compaction after 2 days. Messages and answers stay. Runs only when the database is over 1 GiB.`}
      control={
        <ScopedSwitch
          settingKeys={["deleteOldToolCalls"]}
          checked={settings.deleteOldToolCalls}
          onCheckedChange={(checked) => updateSettings({ deleteOldToolCalls: Boolean(checked) })}
          aria-label={gt`Delete old tool calls`}
        />
      }
    />
  );
}

export function ApksimBetaRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("apksim-beta")}
      settingKeys={["apksimEnabled"]}
      description={gt`Run Android APKs locally with apksim without Android Studio or the Android Emulator.`}
      control={
        <ScopedSwitch
          settingKeys={["apksimEnabled"]}
          checked={settings.apksimEnabled}
          onCheckedChange={(checked) => updateSettings({ apksimEnabled: Boolean(checked) })}
          aria-label={gt`apksim Android simulator`}
        />
      }
    />
  );
}

function MeituanIntegrationBetaRow() {
  const t = useUiTranslation();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const refreshTools = useAtomCommand(sourceControlEnvironment.refreshTools, {
    reportFailure: false,
  });
  const scope = useOptionalSettingsScope();
  const canToggle =
    !scope ||
    scope.connectedEnvironments.length === 0 ||
    scope.connectedEnvironments.every(
      (environment) =>
        environment.serverConfig?.environment.capabilities.meituanIntegration === true,
    );

  const handleCheckedChange = async (checked: boolean) => {
    if (
      !checked &&
      !(await requestConfirmDialog(
        t(
          "Pause Meituan integration on this environment? Saved settings and history are retained. WeChat, GitHub and local tasks are unaffected.",
        ),
        { variant: "destructive" },
      ))
    ) {
      return;
    }
    const legacyRescanEnvironmentIds =
      checked && scope
        ? scope.connectedEnvironments
            .filter((environment) => {
              const capabilities = environment.serverConfig?.environment.capabilities;
              return (
                capabilities?.sourceControlToolMaintenance === true &&
                capabilities.toolStatusFollowsSettings !== true
              );
            })
            .map((environment) => environment.environmentId)
        : [];
    updateSettings(
      { meituanIntegrationEnabled: checked },
      legacyRescanEnvironmentIds.length > 0
        ? {
            onSaved: () => {
              for (const environmentId of legacyRescanEnvironmentIds) {
                void refreshTools({ environmentId, input: {} });
              }
            },
          }
        : undefined,
    );
  };

  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("meituan-integration-beta")}
      settingKeys={["meituanIntegrationEnabled"]}
      description={
        settings.meituanIntegrationEnabled ? (
          <>
            {t("Connect Meituan Code, MEP ONES / MCM, DaXiang, Meituan Skills, and OIDC.")}{" "}
            <Link to="/settings/meituan" className="underline underline-offset-2">
              {t("Configure Meituan integration")}
            </Link>
          </>
        ) : (
          t(
            "Connect Meituan Code, MEP ONES / MCM, DaXiang, Meituan Skills, and OIDC. Turning it off hides Meituan integration and pauses automatic activity while retaining saved settings and history.",
          )
        )
      }
      control={
        canToggle ? (
          <ScopedSwitch
            settingKeys={["meituanIntegrationEnabled"]}
            checked={settings.meituanIntegrationEnabled}
            onCheckedChange={(checked) => void handleCheckedChange(Boolean(checked))}
            aria-label={t("Enable Meituan integration")}
          />
        ) : (
          <span className="text-xs text-muted-foreground">{t("Server update required")}</span>
        )
      }
    />
  );
}

function TerminalCommandSettings() {
  const searchable = useSearchableSetting();
  const gt = useGT();
  const settings = useScopedSettings();
  const update = useUpdateScopedSettings();
  const [requesting, setRequesting] = useState(false);
  const [denied, setDenied] = useState(false);
  const enabled = settings.terminalCommandBlocksSince > 0;
  const toggleNotifications = async (checked: boolean) => {
    setDenied(false);
    if (!checked) {
      update({ terminalCommandNotifications: false });
      return;
    }
    setRequesting(true);
    const permission = await settlePromise(() => Notification.requestPermission());
    setRequesting(false);
    if (permission._tag === "Failure" || permission.value !== "granted") {
      setDenied(true);
      return;
    }
    if (getClientSettings().terminalCommandBlocksSince === settings.terminalCommandBlocksSince) {
      update({ terminalCommandNotifications: true });
    }
  };
  return (
    <>
      <SettingsRow
        {...searchable("terminal-command-blocks")}
        devicePreference
        description={gt`Group new Bash and Zsh terminal output by command. Review failures in your draft or confirm a rerun in the original directory.`}
        control={
          <Switch
            checked={enabled}
            aria-label={searchable("terminal-command-blocks").title}
            onCheckedChange={(checked) =>
              update({ terminalCommandBlocksSince: checked ? Date.now() : 0 })
            }
          />
        }
      />
      <SettingsRow
        {...searchable("terminal-command-notifications")}
        devicePreference
        description={
          denied ||
          (settings.terminalCommandNotifications &&
            (typeof Notification === "undefined" || Notification.permission !== "granted"))
            ? gt`Allow notifications in your browser or system settings to receive command results.`
            : gt`Notify me when a background terminal command finishes after at least 30 seconds.`
        }
        control={
          <Switch
            checked={settings.terminalCommandNotifications}
            disabled={!enabled || requesting}
            aria-label={searchable("terminal-command-notifications").title}
            onCheckedChange={(checked) => void toggleNotifications(checked)}
          />
        }
      />
    </>
  );
}
