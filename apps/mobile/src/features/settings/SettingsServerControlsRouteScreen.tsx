import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react-native";
import { useNavigation } from "@react-navigation/native";
import { SettingsRow } from "./components/SettingsRow";
import { AuthSettingsWriteScope, codexMcpToolApprovalKey } from "@t3tools/contracts";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import {
  DEFAULT_SERVER_SETTINGS,
  globalIdleCompaction,
  IDLE_COMPACTION_MODES,
  idleCompactionPatch,
  type IdleCompactionMode,
  type ResponseStreamingMode,
  type ServerSettings,
  type ServerSettingsPatch,
  type ThreadEnvMode,
  type WorktreeSubmodules,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ProjectScopedServerSettingKey,
} from "@t3tools/contracts";
import { scopedIdleCompaction } from "@t3tools/client-runtime/provider-advanced";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import {
  RUNTIME_MODE_CHOICES,
  withManagedRuntimeModeLimits,
} from "../threads/thread-settings-options";
import { SettingsScreen } from "./components/SettingsScreen";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { BranchNamingSettings, WorktreeLocationSettings } from "./components/BranchNamingSettings";
import { WorktreeCleanupSettings } from "./components/WorktreeCleanupSettings";
import { DatabaseStorageNotice } from "./components/DatabaseStorageNotice";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SourceControlProvidersSection } from "./components/SourceControlProvidersSection";
import { SettingsProjectOverridesSection } from "./components/SettingsProjectOverridesSection";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { useSettingsWriter } from "./useSettingsWriter";
import {
  managedSettingReason,
  planMobileScopedSettingsClear,
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
  uniformMobileSetting,
  type ScopedMobileSettingsTarget,
} from "./settings-scoped-server";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import {
  AutoSettleSettingsRows,
  NewThreadSettingsSection,
  ThreadDefaultRows,
} from "./ThreadSettingsSections";
import { ChatPreferencesSections } from "./SettingsFollowUpRouteScreen";
import { SpotlightExclusionSection } from "./SettingsProjectGroupingRouteScreen";
import {
  backgroundCompactionDescription,
  idleCompactionModeLabel,
} from "@t3tools/client-runtime/contract-labels";
import {
  T3_TOOLS_TITLE,
  alwaysAllowedCount,
  projectToolApprovals,
  revokeToolApprovalWrites,
  supportsSharedSettingsSync,
} from "@t3tools/client-runtime/state/shared-settings";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../components/EnvironmentMachineSymbol";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { ManagedWorktreesSection } from "./ManagedWorktreesSection";
import { SourceControlToolsSection } from "./components/SourceControlToolsSection";

function RemoteBranchDisplayDaysField(props: {
  value: number | null;
  disabled: boolean;
  onChange: (value: number) => void;
}) {
  const t = useUiTranslation();
  const draft = useRef<{ text: string; over: number | null } | null>(null);
  const save = useEffectEvent(() => {
    const edit = draft.current;
    draft.current = null;
    if (edit === null || edit.over !== props.value) return;
    const text = edit.text.trim();
    const value = Number(text);
    if (text !== "" && Number.isSafeInteger(value) && value >= 0 && value !== props.value)
      props.onChange(value);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves an unsent settings edit when Android Back unmounts the field without ending editing
  useEffect(() => () => save(), []);
  return (
    <AppTextInput
      key={props.value}
      accessibilityLabel={t("Remote branch display days")}
      keyboardType="number-pad"
      defaultValue={props.value === null ? "" : String(props.value)}
      placeholder={
        props.value === null ? t("Mixed") : String(DEFAULT_SERVER_SETTINGS.remoteBranchDisplayDays)
      }
      editable={!props.disabled}
      className="min-h-10 w-24 rounded-xl border border-border px-3 py-2 text-right text-base text-foreground"
      onChangeText={(text) => {
        draft.current = { text, over: props.value };
      }}
      onEndEditing={() => save()}
    />
  );
}

type SettingsPage = "threads" | "source-control" | "worktrees" | "maintenance";

const PAGE_TITLES: Record<SettingsPage, string | Msg> = {
  threads: msg({ context: "settings page title" })`Conversations`,
  "source-control": msg("Platforms & issues"),
  worktrees: msg("Worktrees"),
  maintenance: msg("Storage & maintenance"),
};

const BASE_PAGE_PROJECT_KEYS: Record<SettingsPage, readonly ProjectScopedServerSettingKey[]> = {
  threads: [
    "defaultModelSelection",
    "threadTitleInstructions",
    "defaultThreadEnvMode",
    "defaultRuntimeMode",
    "responseStreamingMode",
    "enableAgentBrowserAccess",
    "sidebarAutoSettleOnMerge",
    "sidebarAutoSettleAfterDays",
  ],
  "source-control": ["defaultAutoPull", "removeAgentCreditsOnMerge"],
  worktrees: [
    "worktreeCleanup",
    "newWorktreesStartFromOrigin",
    "newWorktreesMainBranchOnly",
    "childWorktreesMainBranchOnly",
    "remoteBranchDisplayDays",
    "hideMergedRemoteBranches",
    "autoDeleteMergedBranches",
    "worktreeSubmodules",
    "worktreeSharedDependencies",
    "branchNamingMode",
    "branchNamePrefix",
    "branchNameInstructions",
  ],
  maintenance: ["continueThreadsAfterServerUpdate"],
};

const SUBMODULE_CHOICES: ReadonlyArray<{
  readonly mode: WorktreeSubmodules | null;
  readonly label: string | Msg;
  readonly description: string;
}> = [
  {
    mode: null,
    label: msg({ context: "use the inherited value" })`Inherit`,
    description: msg("Use the repository's t3.json, or initialize recursively."),
  },
  {
    mode: "recursive",
    label: msg({ context: "initialize submodules recursively" })`Recursive`,
    description: msg("Initialize nested submodules too."),
  },
  {
    mode: "top-level",
    label: msg("Top level only"),
    description: msg("Skip submodules declared inside other submodules."),
  },
  {
    mode: "none",
    label: msg({ context: "do not initialize submodules" })`Skip`,
    description: msg("Leave submodules empty for a setup script."),
  },
];

const WORKSPACE_CHOICES: ReadonlyArray<{
  readonly mode: ThreadEnvMode | null;
  readonly label: string | Msg;
  readonly description: string;
}> = [
  {
    mode: null,
    label: msg({ context: "use the inherited value" })`Inherit`,
    description: msg("Use the repository's t3.json, or the current checkout."),
  },
  {
    mode: "local",
    label: msg("Current checkout"),
    description: msg("Start new threads in the existing workspace."),
  },
  {
    mode: "worktree",
    label: msg("New worktree"),
    description: msg("Give each new thread a separate checkout."),
  },
];

const STREAMING_CHOICES: ReadonlyArray<{
  readonly mode: ResponseStreamingMode;
  readonly label: string;
  readonly description: string;
}> = [
  {
    mode: "turn",
    label: msg("After the turn"),
    description: msg("Show the answer when the agent finishes."),
  },
  {
    mode: "paragraph",
    label: msg("Finished paragraphs"),
    description: msg("Show each paragraph or code block as it completes."),
  },
];

// Only servers with thread auto-settlement store these, so other targets get the rest of a patch.
const AUTO_SETTLE_SETTING_KEYS: ReadonlySet<string> = new Set([
  "sidebarAutoSettleOnMerge",
  "sidebarAutoSettleAfterDays",
  "autoResumeLimitedThreads",
  "snoozeLimitedThreads",
]);

function planServerSettingsWrites(
  targets: readonly ScopedMobileSettingsTarget[],
  projectSelected: boolean,
  patch: ServerSettingsPatch,
) {
  const autoSettleSplit =
    "sidebarAutoSettleOnMerge" in patch ||
    "sidebarAutoSettleAfterDays" in patch ||
    "autoResumeLimitedThreads" in patch ||
    "snoozeLimitedThreads" in patch;
  const promptSplit =
    patch.promptSuggestionPreference !== undefined && patch.promptSuggestionsEnabled !== undefined;
  if (!autoSettleSplit && !promptSplit) {
    return planMobileScopedSettingsPatch(targets, projectSelected, patch);
  }
  return targets.flatMap((target) => {
    const filtered = Object.fromEntries(
      Object.entries(patch).filter(([key]) => {
        if (AUTO_SETTLE_SETTING_KEYS.has(key) && !supportsSharedSettingsSync(target.environment)) {
          return false;
        }
        if (
          promptSplit &&
          key === "promptSuggestionsEnabled" &&
          target.environment.serverConfig.promptSuggestionSettings === true
        ) {
          return false;
        }
        if (
          promptSplit &&
          key === "promptSuggestionPreference" &&
          target.environment.serverConfig.promptSuggestionSettings !== true
        ) {
          return false;
        }
        return true;
      }),
    ) as ServerSettingsPatch;
    return Object.keys(filtered).length > 0
      ? planMobileScopedSettingsPatch([target], projectSelected, filtered)
      : [];
  });
}

export function SettingsThreadsRouteScreen() {
  return <ServerSettingsDetail page="threads" />;
}

export function SettingsEnvironmentSourceControlRouteScreen() {
  return <ServerSettingsDetail page="source-control" />;
}

export function SettingsWorktreesRouteScreen() {
  return <ServerSettingsDetail page="worktrees" />;
}

export function SettingsEnvironmentMaintenanceRouteScreen() {
  return <ServerSettingsDetail page="maintenance" />;
}

export function RememberedToolApprovalsSection() {
  const gt = useGT();
  const m = useMessages();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const writableEnvironments = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const projectSelected = selectedProjectKey !== null;
  const targets = resolveMobileSettingsTargets(
    selectedTargets,
    projectSelected ? (selectedProject?.members.map((member) => member.project) ?? []) : null,
  );
  const writeSettings = useSettingsWriter();
  const [approvalsOpen, setApprovalsOpen] = useState(false);
  const rememberedApprovals = projectToolApprovals(targets, projectGroups);

  if (rememberedApprovals.length === 0) return null;

  return (
    <SettingsSection>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: approvalsOpen }}
        accessibilityLabel={[
          m(T3_TOOLS_TITLE),
          m(alwaysAllowedCount(rememberedApprovals.length)),
        ].join(", ")}
        className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-60"
        onPress={() => setApprovalsOpen(!approvalsOpen)}
      >
        <SymbolView name="wrench.and.screwdriver" size={22} tintColorClassName="accent-icon" />
        <Text textRole="body" className="flex-1 text-foreground">
          {m(T3_TOOLS_TITLE)}
        </Text>
        <Text textRole="footnote" className="max-w-[40%] text-right text-foreground-muted">
          {m(alwaysAllowedCount(rememberedApprovals.length))}
        </Text>
        <SymbolView
          name={approvalsOpen ? "chevron.down" : "chevron.right"}
          size={16}
          tintColorClassName="accent-chevron"
        />
      </Pressable>
      {approvalsOpen ? (
        <>
          {rememberedApprovals.map((entry) => {
            const { approval, environmentId, detail } = entry;
            const disabled = !writableEnvironments.has(environmentId);
            return (
              <View
                key={JSON.stringify([environmentId, codexMcpToolApprovalKey(approval)])}
                className="min-h-16 flex-row items-center gap-2 border-t border-border-subtle ps-4 pe-1"
              >
                <View className="min-w-0 flex-1 gap-1 py-3">
                  <Text textRole="body" className="text-foreground">
                    {approval.tool}
                  </Text>
                  <Text textRole="footnote" className="text-foreground-muted">
                    {detail}
                  </Text>
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${gt`Revoke approval for ${{ tool: approval.tool }}`} · ${detail}`}
                  className="min-h-[48px] justify-center px-3 active:opacity-60 disabled:opacity-45"
                  disabled={disabled}
                  onPress={() => void writeSettings(targets, revokeToolApprovalWrites([entry]))}
                >
                  <Text className="text-sm font-t3-medium text-primary-text">{gt`Revoke`}</Text>
                </Pressable>
              </View>
            );
          })}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Reset all`}
            className="min-h-[48px] items-center justify-center border-t border-border-subtle px-4 active:opacity-60 disabled:opacity-45"
            disabled={
              !rememberedApprovals.every(({ environmentId }) =>
                writableEnvironments.has(environmentId),
              )
            }
            onPress={() =>
              void writeSettings(targets, revokeToolApprovalWrites(rememberedApprovals))
            }
          >
            <Text textRole="body" className="text-danger-foreground">{gt`Reset all`}</Text>
          </Pressable>
        </>
      ) : null}
    </SettingsSection>
  );
}

export function CloneIntoHostFoldersSection() {
  const gt = useGT();
  const m = useMessages();
  const { selectedTargets, selectedProjectKey } = useSettingsEnvironmentFilter();
  const writableEnvironments = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const targets = resolveMobileSettingsTargets(selectedTargets, null);
  const writeSettings = useSettingsWriter();
  const [saving, setSaving] = useState(false);

  if (selectedProjectKey !== null || targets.length === 0) return null;

  const canWrite = targets.every((target) =>
    writableEnvironments.has(target.environment.environmentId),
  );
  const managedReason = managedSettingReason(targets, ["ghqCloneLayout"], m);
  const value = uniformMobileSetting(targets, "ghqCloneLayout");
  const disabled = !canWrite || saving || managedReason !== undefined;

  return (
    <SettingsSection title={gt`Clones`}>
      <SettingsSwitchRow
        icon="folder"
        label={gt`Clone into host folders`}
        subtitle={
          managedReason === undefined
            ? gt`Clones go to ${{ path: "github.com/owner/repo" }} under the Add project folder, like ${{ tool: "ghq" }}.`
            : gt`${{ subtitle: gt`Clones go to ${{ path: "github.com/owner/repo" }} under the Add project folder, like ${{ tool: "ghq" }}.` }} ${{ reason: managedReason }}`
        }
        value={value}
        disabled={disabled}
        onValueChange={(nextValue) => {
          if (disabled) return;
          const writes = planMobileScopedSettingsPatch(targets, false, {
            ghqCloneLayout: nextValue,
          });
          if (writes.length === 0) return;
          setSaving(true);
          void writeSettings(targets, writes).finally(() => setSaving(false));
        }}
      />
    </SettingsSection>
  );
}

function ServerSettingsDetail(props: { readonly page: SettingsPage }) {
  const t = useUiTranslation();
  const gt = useGT();
  const m = useMessages();
  const environmentMenu = useSettingsEnvironmentMenu();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const { selectedTargets, scopeConfigPending, projectGroups, selectedProjectKey } =
    useSettingsEnvironmentFilter();
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const writableEnvironments = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const projectSelected = selectedProjectKey !== null;
  const targets = resolveMobileSettingsTargets(
    selectedTargets,
    projectSelected ? (selectedProject?.members.map((member) => member.project) ?? []) : null,
  );
  const [pendingWrites, setPendingWrites] = useState(0);
  const writeInFlight = useRef(false);
  // Closing views can save after controls disable; queue those patches behind the pending write.
  const queuedPatch = useRef<{
    key: string;
    patch: ServerSettingsPatch;
    settle: (saved: boolean) => void;
  } | null>(null);
  const scopeKey = (entries: readonly ScopedMobileSettingsTarget[]) =>
    JSON.stringify(
      entries.map(({ environment, projectId }) => [environment.environmentId, projectId]),
    );
  const targetsKey = scopeKey(targets);
  const discardNaming = useRef<(() => void) | null>(null);
  const [clearingOverrides, setClearingOverrides] = useState(false);
  const [pendingTargets, setPendingTargets] = useState<
    readonly ScopedMobileSettingsTarget[] | null
  >(null);
  const canWriteSettings =
    targets.length > 0 &&
    (props.page !== "worktrees" ||
      !projectSelected ||
      targets.every(
        ({ environment }) =>
          environment.serverConfig.environment.capabilities.projectSettingsOverrides === true,
      )) &&
    targets.every((target) => writableEnvironments.has(target.environment.environmentId));
  const savingSelection = pendingTargets !== null && scopeKey(pendingTargets) === targetsKey;
  const displayTargets = pendingWrites > 0 && savingSelection ? pendingTargets : targets;
  const PAGE_PROJECT_KEYS =
    props.page === "worktrees" && projectSelected
      ? {
          ...BASE_PAGE_PROJECT_KEYS,
          worktrees: BASE_PAGE_PROJECT_KEYS.worktrees.filter(
            (key) =>
              !managedSettingReason(targets, [key], m) &&
              (key !== "worktreeCleanup" ||
                targets.every(
                  ({ environment }) =>
                    environment.serverConfig.environment.capabilities.projectWorktreeCleanup ===
                    true,
                )),
          ),
        }
      : BASE_PAGE_PROJECT_KEYS;
  const hasConnectedSelection = targets.length > 0;
  const resetKeys =
    props.page === "threads" && projectSelected
      ? PAGE_PROJECT_KEYS.threads.filter((key) => !managedSettingReason(targets, [key], m))
      : PAGE_PROJECT_KEYS[props.page];
  const canClearOverrides =
    canWriteSettings &&
    (props.page !== "threads" ||
      targets.every(
        ({ environment }) =>
          environment.serverConfig.environment.capabilities.projectSettingsOverrides === true,
      ));
  const reference = displayTargets[0] ?? null;
  const uniform = <K extends keyof ServerSettings>(key: K) =>
    uniformMobileSetting(displayTargets, key);
  const offersLocation =
    props.page === "worktrees" &&
    !projectSelected &&
    targets.every(
      ({ environment }) =>
        environment.serverConfig.environment.capabilities.worktreesDirectory === true,
    );
  // `uniform` folds a real null into "mixed"; nullable keys need the distinction.
  const isMixed = (key: keyof ServerSettings) =>
    reference === null ||
    displayTargets.some((entry) => entry.settings[key] !== reference.settings[key]);
  const writeSettings = useSettingsWriter();
  const refreshTools = useAtomCommand(sourceControlEnvironment.refreshTools, {
    reportFailure: false,
  });
  const write = async (patch: ServerSettingsPatch, onSaved?: () => void): Promise<boolean> => {
    if (
      !canWriteSettings ||
      !targets.every((target) =>
        readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
      ) ||
      (patch.worktreesDirectory !== undefined && !offersLocation) ||
      (props.page === "worktrees" &&
        managedSettingReason(
          targets,
          Object.keys(patch).flatMap((key) =>
            key === "storageCleanup"
              ? [
                  "worktreeCleanup",
                  ...Object.keys(patch.storageCleanup ?? {}).map(
                    (rule) => `storageCleanup.${rule}`,
                  ),
                ]
              : [key],
          ),
          m,
        ))
    )
      return false;
    if (writeInFlight.current) {
      const queued = queuedPatch.current;
      if (queued && queued.key !== targetsKey) return false;
      return new Promise((resolve) => {
        queuedPatch.current = {
          key: targetsKey,
          patch: { ...queued?.patch, ...patch },
          settle: (saved) => {
            queued?.settle(saved);
            resolve(saved);
          },
        };
      });
    }
    const writes = planServerSettingsWrites(targets, projectSelected, patch);
    if (writes.length === 0) return false;
    writeInFlight.current = true;
    setPendingTargets(targets);
    setPendingWrites((count) => count + 1);
    return writeSettings(targets, writes)
      .then((saved) => {
        if (saved) onSaved?.();
        return saved;
      })
      .finally(() => {
        writeInFlight.current = false;
        setPendingTargets(null);
        setPendingWrites((count) => count - 1);
        const queued = queuedPatch.current;
        queuedPatch.current = null;
        // These targets may not show this write yet, so send it again with the
        // queued patch; project overrides are replaced whole.
        if (queued?.key === targetsKey) {
          void write({ ...patch, ...queued.patch }).then(queued.settle);
        } else queued?.settle(false);
      });
  };
  const clearProjectOverrides = () => {
    if (props.page === "worktrees" && !canWriteSettings) return;
    if (
      writeInFlight.current ||
      !canClearOverrides ||
      !targets.every((target) =>
        readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
      )
    )
      return;
    const writes = planMobileScopedSettingsClear(targets, resetKeys);
    if (writes.length === 0) return;
    discardNaming.current?.();
    setClearingOverrides(true);
    writeInFlight.current = true;
    setPendingTargets(targets);
    setPendingWrites((count) => count + 1);
    void writeSettings(targets, writes).finally(() => {
      writeInFlight.current = false;
      // Resending a draft over these pre-clear targets would undo the clear.
      setClearingOverrides(false);
      queuedPatch.current?.settle(false);
      queuedPatch.current = null;
      setPendingTargets(null);
      setPendingWrites((count) => count - 1);
    });
  };
  const disabled = !canWriteSettings || pendingWrites > 0 || !hasConnectedSelection;
  const managed = (...keys: string[]) => managedSettingReason(targets, keys, m);
  const textDisabledFor = (
    key: "worktreesDirectory" | "branchNamePrefix" | "branchNameInstructions",
  ) =>
    !canWriteSettings ||
    clearingOverrides ||
    (pendingWrites > 0 && !savingSelection) ||
    managed(key) !== undefined;
  // A locked row keeps its explanation and says who manages it.
  const managedSubtitle = (key: string, subtitle: string) => {
    const reason = managed(key);
    return reason === undefined ? subtitle : gt`${{ subtitle }} ${{ reason }}`;
  };
  const runtimeModeChoices = withManagedRuntimeModeLimits(
    RUNTIME_MODE_CHOICES,
    targets.map((target) => target.environment.serverConfig.managedPolicy),
    m,
  );
  const disabledFor = (key: string) =>
    disabled ||
    managed(key) !== undefined ||
    (projectSelected &&
      !PROJECT_SCOPED_SERVER_SETTING_KEYS.includes(
        key as (typeof PROJECT_SCOPED_SERVER_SETTING_KEYS)[number],
      ));

  const legacyPromptTargets = displayTargets.filter(
    ({ environment }) => environment.serverConfig.promptSuggestionSettings !== true,
  );
  const hasLegacyPromptTargets = legacyPromptTargets.length > 0;
  const legacyPromptReference = legacyPromptTargets[0] ?? null;
  const legacyPromptValue =
    legacyPromptReference === null ||
    legacyPromptTargets.some(
      (target) =>
        target.settings.promptSuggestionsEnabled !==
        legacyPromptReference.settings.promptSuggestionsEnabled,
    )
      ? null
      : legacyPromptReference.settings.promptSuggestionsEnabled;
  const legacyPromptSubtitle = managedSubtitle(
    "promptSuggestionsEnabled",
    gt`Show a suggestion in the empty composer after a turn. Tab uses it on web and desktop, double-tap on mobile.`,
  );
  const writeLegacyPromptSuggestion = (enabled: boolean) => {
    if (
      writeInFlight.current ||
      !targets.every((target) =>
        readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
      )
    )
      return;
    const legacyWrites = targets
      .filter(({ environment }) => environment.serverConfig.promptSuggestionSettings !== true)
      .flatMap((target) =>
        planMobileScopedSettingsPatch([target], false, { promptSuggestionsEnabled: enabled }),
      );
    if (legacyWrites.length === 0) return;
    writeInFlight.current = true;
    setPendingTargets(targets);
    setPendingWrites((count) => count + 1);
    void writeSettings(targets, legacyWrites).finally(() => {
      writeInFlight.current = false;
      setPendingTargets(null);
      setPendingWrites((count) => count - 1);
    });
  };
  const idleCompactionState = scopedIdleCompaction(displayTargets);
  const idleCompactionValue =
    reference === null || idleCompactionState.mixed
      ? null
      : globalIdleCompaction(reference.settings);
  const idleCompactionManagedReason = managed("idleCompaction", "compactIdleThreads");
  const idleCompactionDisabled = disabled || idleCompactionManagedReason !== undefined;
  const writeIdleCompaction = (mode: IdleCompactionMode) => {
    if (
      writeInFlight.current ||
      !hasConnectedSelection ||
      !targets.every((target) =>
        readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
      )
    )
      return;
    const writes = targets.flatMap((target) =>
      planMobileScopedSettingsPatch([target], false, idleCompactionPatch(target.settings, mode)),
    );
    if (writes.length === 0) return;
    writeInFlight.current = true;
    setPendingTargets(targets);
    setPendingWrites((count) => count + 1);
    void writeSettings(targets, writes).finally(() => {
      writeInFlight.current = false;
      setPendingTargets(null);
      setPendingWrites((count) => count - 1);
    });
  };

  const deviceStorageSection = (
    <SettingsSection title={gt`This device`}>
      <SettingsRow icon="internaldrive" label={gt`Client Storage`} target="SettingsClientStorage" />
      <SettingsRow icon="stethoscope" label={gt`Diagnostics`} target="SettingsDiagnostics" />
    </SettingsSection>
  );

  return (
    <SettingsScreen title={m(PAGE_TITLES[props.page])} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!hasConnectedSelection || reference === null ? (
          <>
            {props.page === "threads" && !projectSelected ? (
              <>
                <NewThreadSettingsSection />
                <ChatPreferencesSections />
              </>
            ) : null}
            {props.page === "maintenance" && !projectSelected ? deviceStorageSection : null}
            <Text className="px-2 text-base text-foreground-muted">
              {scopeConfigPending
                ? gt`Loading…`
                : projectSelected
                  ? gt`Select a project with a checkout on a connected environment.`
                  : gt`Use the filter above to select a connected environment.`}
            </Text>
          </>
        ) : (
          <>
            <ManagedPolicyNotice targets={targets} />
            {projectSelected ? (
              <SettingsProjectOverridesSection
                projectLabel={selectedProject?.label ?? t("Unavailable project")}
                hasOverrides={targets.some((target) =>
                  resetKeys.some(
                    (key) =>
                      target.sources[key] === "project" ||
                      (key === "defaultModelSelection" &&
                        target.projectId !== null &&
                        target.settings.projectSettingsOverrides[target.projectId]?.[key] !==
                          undefined),
                  ),
                )}
                pending={pendingWrites > 0}
                disabled={!canClearOverrides}
                onClear={clearProjectOverrides}
              />
            ) : null}
            {props.page === "threads" ? (
              <>
                <ThreadDefaultRows
                  targets={targets}
                  projectSelected={projectSelected}
                  writable={writableEnvironments}
                  pending={pendingWrites > 0}
                />
                {!projectSelected ? (
                  <>
                    <NewThreadSettingsSection />
                    <ChatPreferencesSections />
                  </>
                ) : null}
                <SettingsSection
                  title={t("Default workspace")}
                  footer={managed("defaultThreadEnvMode")}
                  trailing={
                    pendingWrites === 0 && isMixed("defaultThreadEnvMode") ? (
                      <MixedValuesLabel projectSelected={projectSelected} />
                    ) : null
                  }
                >
                  {WORKSPACE_CHOICES.filter(
                    (choice) => choice.mode !== null || !projectSelected,
                  ).map((choice, index) => (
                    <SettingsChoiceRow
                      key={choice.mode ?? "inherit"}
                      label={m(choice.label)}
                      description={m(choice.description)}
                      selected={
                        !isMixed("defaultThreadEnvMode") &&
                        uniform("defaultThreadEnvMode") === choice.mode
                      }
                      separated={index > 0}
                      disabled={disabledFor("defaultThreadEnvMode")}
                      onPress={() => write({ defaultThreadEnvMode: choice.mode })}
                    />
                  ))}
                </SettingsSection>
                <SettingsSection
                  title={t("Default permissions")}
                  footer={managed("defaultRuntimeMode")}
                  trailing={
                    pendingWrites === 0 && uniform("defaultRuntimeMode") === null ? (
                      <MixedValuesLabel projectSelected={projectSelected} />
                    ) : null
                  }
                >
                  {runtimeModeChoices.map((choice, index) => (
                    <SettingsChoiceRow
                      key={choice.mode}
                      label={m(choice.label)}
                      description={choice.disabledReason ?? m(choice.description)}
                      selected={uniform("defaultRuntimeMode") === choice.mode}
                      separated={index > 0}
                      disabled={
                        disabledFor("defaultRuntimeMode") || choice.disabledReason !== undefined
                      }
                      onPress={() => write({ defaultRuntimeMode: choice.mode })}
                    />
                  ))}
                </SettingsSection>
                <SettingsSection
                  title={t("Response streaming")}
                  footer={managed("responseStreamingMode")}
                  trailing={
                    pendingWrites === 0 && uniform("responseStreamingMode") === null ? (
                      <MixedValuesLabel projectSelected={projectSelected} />
                    ) : null
                  }
                >
                  {STREAMING_CHOICES.map((choice, index) => (
                    <SettingsChoiceRow
                      key={choice.mode}
                      label={m(choice.label)}
                      description={m(choice.description)}
                      selected={uniform("responseStreamingMode") === choice.mode}
                      separated={index > 0}
                      disabled={disabledFor("responseStreamingMode")}
                      onPress={() => write({ responseStreamingMode: choice.mode })}
                    />
                  ))}
                </SettingsSection>
                {!projectSelected && hasLegacyPromptTargets ? (
                  <SettingsSection>
                    <SettingsSwitchRow
                      icon="text.bubble"
                      label={gt`Suggest next prompt`}
                      subtitle={legacyPromptSubtitle}
                      value={legacyPromptValue}
                      disabled={disabledFor("promptSuggestionsEnabled")}
                      onValueChange={writeLegacyPromptSuggestion}
                    />
                  </SettingsSection>
                ) : null}
                <SettingsSection title={t("Preview browser")}>
                  <SettingsSwitchRow
                    icon="globe"
                    label={t("Agent browser access")}
                    subtitle={managedSubtitle(
                      "enableAgentBrowserAccess",
                      gt`Allow agents to use the in-app preview browser.`,
                    )}
                    value={uniform("enableAgentBrowserAccess")}
                    disabled={disabledFor("enableAgentBrowserAccess")}
                    onValueChange={(value) => write({ enableAgentBrowserAccess: value })}
                  />
                </SettingsSection>
                {!projectSelected ? (
                  <>
                    <SettingsSection
                      title={gt`Compact idle threads`}
                      footer={
                        idleCompactionManagedReason ??
                        gt`For Claude threads over 200,000 tokens. “Before cache expires” (beta) also compacts an idle Antigravity Bot router thread over 120,000 tokens.`
                      }
                      trailing={
                        pendingWrites === 0 && idleCompactionState.mixed ? (
                          <MixedValuesLabel projectSelected={false} />
                        ) : null
                      }
                    >
                      {IDLE_COMPACTION_MODES.filter(
                        (mode) => mode.value !== "off" || idleCompactionState.neverAvailable,
                      ).map((mode, index) => (
                        <SettingsChoiceRow
                          key={mode.value}
                          label={idleCompactionModeLabel(mode.value, m)}
                          selected={idleCompactionValue === mode.value}
                          separated={index > 0}
                          disabled={idleCompactionDisabled}
                          onPress={() => writeIdleCompaction(mode.value)}
                        />
                      ))}
                    </SettingsSection>
                    <SettingsSection title={gt`Background compaction`}>
                      <SettingsSwitchRow
                        icon="arrow.down.right.and.arrow.up.left"
                        label={gt`Background compaction`}
                        subtitle={managedSubtitle(
                          "backgroundCompactionEnabled",
                          m(backgroundCompactionDescription),
                        )}
                        value={uniform("backgroundCompactionEnabled")}
                        disabled={disabledFor("backgroundCompactionEnabled")}
                        onValueChange={(value) => write({ backgroundCompactionEnabled: value })}
                      />
                    </SettingsSection>
                  </>
                ) : null}
                <AutoSettleSettingsRows write={write} pending={pendingWrites > 0} />
              </>
            ) : null}

            {props.page === "source-control" ? (
              <>
                {projectSelected ? null : (
                  <SourceControlProvidersSection
                    environments={selectedTargets}
                    canWrite={(environmentId) => writableEnvironments.has(environmentId)}
                  />
                )}
                {projectSelected ? null : (
                  <>
                    {selectedTargets.map((environment) => (
                      <SourceControlToolsSection
                        key={`tools:${environment.environmentId}`}
                        environment={environment}
                      />
                    ))}
                    <SettingsSection title={gt`Issues`}>
                      <SettingsRow
                        icon="ticket"
                        label={t("Issue management")}
                        target="SettingsRequirements"
                      />
                    </SettingsSection>
                  </>
                )}
                <SettingsSection title={t("Pull requests")}>
                  <SettingsSwitchRow
                    icon={PullRequestGlyph.merged}
                    label={t("Remove agent credits when merging")}
                    subtitle={managedSubtitle(
                      "removeAgentCreditsOnMerge",
                      gt`Remove recognized agent credits from merge and squash messages on hosts that support it, keeping human co-authors. Includes auto-merge. Excludes merge queues, stack merges, and existing commits.`,
                    )}
                    value={uniform("removeAgentCreditsOnMerge")}
                    disabled={disabledFor("removeAgentCreditsOnMerge")}
                    onValueChange={(value) => write({ removeAgentCreditsOnMerge: value })}
                  />
                </SettingsSection>
                <SettingsSection title={t("Default branch")}>
                  <SettingsSwitchRow
                    icon="arrow.down.circle"
                    label={t("Automatically pull")}
                    subtitle={managedSubtitle(
                      "defaultAutoPull",
                      gt`Keep the default branch current when there are no local changes.`,
                    )}
                    value={uniform("defaultAutoPull")}
                    disabled={disabledFor("defaultAutoPull")}
                    onValueChange={(value) => write({ defaultAutoPull: value })}
                  />
                </SettingsSection>
              </>
            ) : null}

            {props.page === "worktrees" ? (
              <>
                {offersLocation ? (
                  <WorktreeLocationSettings
                    key={`location:${targetsKey}`}
                    directory={uniform("worktreesDirectory")}
                    targets={targets}
                    disabled={textDisabledFor("worktreesDirectory")}
                    managed={managed("worktreesDirectory")}
                    onChange={write}
                  />
                ) : null}
                <SettingsSection
                  title={t("Branches")}
                  footer={t(
                    "Show remote branches with commits in the last N days. Default: {days} days. Use 0 for no age limit. Local and default branches remain visible.",
                    { days: DEFAULT_SERVER_SETTINGS.remoteBranchDisplayDays },
                  )}
                  trailing={
                    isMixed("remoteBranchDisplayDays") ? (
                      <MixedValuesLabel projectSelected={projectSelected} />
                    ) : null
                  }
                >
                  <View className="flex-row items-center justify-between gap-4 px-4 py-3">
                    <Text className="flex-1 text-base text-foreground">
                      {t("Remote branch display days")}
                    </Text>
                    <RemoteBranchDisplayDaysField
                      key={targetsKey}
                      value={uniform("remoteBranchDisplayDays")}
                      disabled={disabledFor("remoteBranchDisplayDays")}
                      onChange={(value) => write({ remoteBranchDisplayDays: value })}
                    />
                  </View>
                  <SettingsSwitchRow
                    icon="arrow.triangle.branch"
                    label={t("Hide merged remote branches")}
                    subtitle={t(
                      "Hide remote branches already merged into main or master. Local and default branches remain visible.",
                    )}
                    value={uniform("hideMergedRemoteBranches")}
                    disabled={disabledFor("hideMergedRemoteBranches")}
                    onValueChange={(value) => write({ hideMergedRemoteBranches: value })}
                  />
                </SettingsSection>
                <SettingsSection title={t("Creation")}>
                  <SettingsSwitchRow
                    icon="arrow.triangle.branch"
                    label={t("Shared dependencies")}
                    subtitle={managedSubtitle(
                      "worktreeSharedDependencies",
                      "Share pnpm packages across worktrees while keeping dependency versions independent. Applies to setup scripts and new terminals; reinstall dependencies to change existing worktrees.",
                    )}
                    value={uniform("worktreeSharedDependencies")}
                    disabled={disabledFor("worktreeSharedDependencies")}
                    onValueChange={(value) => write({ worktreeSharedDependencies: value })}
                  />
                  {!projectSelected &&
                    targets.every(
                      ({ environment }) =>
                        environment.serverConfig.environment.capabilities.fastWorktreeCheckout ===
                        true,
                    ) && (
                      <SettingsSwitchRow
                        icon="bolt.circle"
                        label={gt`Fast worktree checkout`}
                        subtitle={
                          managed("fastWorktreeCheckout") ??
                          gt`Prepares a new thread’s worktree while you type (deleted after five minutes if unsent). On a Mac, also clones new worktrees from a cached checkout, which is deleted when you turn this off.`
                        }
                        value={uniform("fastWorktreeCheckout")}
                        disabled={disabledFor("fastWorktreeCheckout")}
                        onValueChange={(value) => write({ fastWorktreeCheckout: value })}
                      />
                    )}
                  {!projectSelected &&
                    targets.every(
                      ({ environment }) =>
                        environment.serverConfig.environment.capabilities.botWorktreeReuse === true,
                    ) && (
                      <SettingsSwitchRow
                        icon="arrow.triangle.2.circlepath"
                        label={gt`Reuse idle worktrees for Bot (experimental)`}
                        subtitle={
                          managed("botWorktreeReuse") ??
                          gt`Prefer reusing clean, settled automation worktrees from the same repository for Bot and scheduled tasks instead of creating new ones.`
                        }
                        value={uniform("botWorktreeReuse")}
                        disabled={disabledFor("botWorktreeReuse")}
                        onValueChange={(value) => write({ botWorktreeReuse: value })}
                      />
                    )}
                  <SettingsSwitchRow
                    icon="arrow.triangle.branch"
                    label={t("Start from remote")}
                    subtitle={managedSubtitle(
                      "newWorktreesStartFromOrigin",
                      "Uses the latest commit of the base branch’s tracked remote branch, or the same-named branch on origin. If that remote branch is missing, new worktree creation stops. Turn this off to use a local branch.",
                    )}
                    value={uniform("newWorktreesStartFromOrigin")}
                    disabled={disabledFor("newWorktreesStartFromOrigin")}
                    onValueChange={(value) => write({ newWorktreesStartFromOrigin: value })}
                  />
                  <SettingsSwitchRow
                    icon="arrow.triangle.branch"
                    label={t("New thread worktrees: main/master only")}
                    subtitle={managed("newWorktreesMainBranchOnly")}
                    value={uniform("newWorktreesMainBranchOnly")}
                    disabled={disabledFor("newWorktreesMainBranchOnly")}
                    onValueChange={(value) => write({ newWorktreesMainBranchOnly: value })}
                  />
                  <SettingsSwitchRow
                    icon="arrow.triangle.branch"
                    label={t("Subagent and side chat worktrees: main/master only")}
                    subtitle={managed("childWorktreesMainBranchOnly")}
                    value={uniform("childWorktreesMainBranchOnly")}
                    disabled={disabledFor("childWorktreesMainBranchOnly")}
                    onValueChange={(value) => write({ childWorktreesMainBranchOnly: value })}
                  />
                </SettingsSection>
                <SettingsSection
                  title={t("Worktree submodules")}
                  footer={managed("worktreeSubmodules")}
                  trailing={
                    pendingWrites === 0 && isMixed("worktreeSubmodules") ? (
                      <MixedValuesLabel projectSelected={projectSelected} />
                    ) : null
                  }
                >
                  {SUBMODULE_CHOICES.filter(
                    (choice) => choice.mode !== null || !projectSelected,
                  ).map((choice, index) => (
                    <SettingsChoiceRow
                      key={choice.mode ?? "inherit"}
                      label={m(choice.label)}
                      description={m(choice.description)}
                      selected={
                        !isMixed("worktreeSubmodules") &&
                        uniform("worktreeSubmodules") === choice.mode
                      }
                      separated={index > 0}
                      disabled={disabledFor("worktreeSubmodules")}
                      onPress={() => write({ worktreeSubmodules: choice.mode })}
                    />
                  ))}
                </SettingsSection>
                <BranchNamingSettings
                  key={targetsKey}
                  discardRef={discardNaming}
                  projectSelected={projectSelected}
                  mode={uniform("branchNamingMode")}
                  prefix={uniform("branchNamePrefix")}
                  instructions={uniform("branchNameInstructions")}
                  disabled={{
                    mode: disabledFor("branchNamingMode"),
                    prefix: textDisabledFor("branchNamePrefix"),
                    instructions: textDisabledFor("branchNameInstructions"),
                  }}
                  onChange={write}
                />
                <WorktreeCleanupSettings
                  key={`cleanup:${targetsKey}`}
                  targets={displayTargets}
                  projectSelected={projectSelected}
                  disabled={disabled}
                  managed={managed}
                  write={write}
                />
                {selectedTargets.map((environment) => (
                  <ManagedWorktreesSection
                    key={`${environment.environmentId}:${selectedProjectKey}`}
                    environmentId={environment.environmentId}
                    label={environment.label}
                    {...(projectSelected
                      ? {
                          projectIds: targets
                            .filter(
                              (target) =>
                                target.environment.environmentId === environment.environmentId,
                            )
                            .flatMap((target) => (target.projectId ? [target.projectId] : [])),
                          projectPaths: (selectedProject?.members ?? []).flatMap((member) =>
                            member.project.environmentId === environment.environmentId
                              ? [
                                  member.project.workspaceRoot,
                                  ...(member.project.workspaceConfig?.roots.map(
                                    (root) => root.sourcePath,
                                  ) ?? []),
                                ]
                              : [],
                          ),
                        }
                      : {})}
                  />
                ))}
              </>
            ) : null}

            {props.page === "maintenance" ? (
              <>
                {!projectSelected ? (
                  <DatabaseStorageNotice
                    targets={selectedTargets.filter(
                      (target) =>
                        target.serverConfig.environment.capabilities.databaseStorage === true,
                    )}
                  />
                ) : null}
                {!projectSelected ? (
                  <SettingsSection title={t("Manage environments")}>
                    {selectedTargets.map((target) => (
                      <SettingsRow
                        key={target.environmentId}
                        icon={
                          ENVIRONMENT_MACHINE_SYMBOLS[
                            target.serverConfig.environment?.platform
                              ? resolveEnvironmentMachineKind(target.serverConfig)
                              : (target.serverConfig.settings?.environmentIcon ?? "server")
                          ]
                        }
                        label={target.label}
                        value={gt`Server and provider updates`}
                        onPress={() =>
                          navigation.navigate("SettingsEnvironmentDetail", {
                            environmentId: target.environmentId,
                          })
                        }
                      />
                    ))}
                  </SettingsSection>
                ) : null}
                <SettingsSection title={gt`Background activity`}>
                  <SettingsSwitchRow
                    icon="arrow.uturn.forward"
                    label={t("Continue after restart")}
                    subtitle={managedSubtitle(
                      "continueThreadsAfterServerUpdate",
                      gt`Resume interrupted threads after an update or restart.`,
                    )}
                    value={uniform("continueThreadsAfterServerUpdate")}
                    disabled={disabledFor("continueThreadsAfterServerUpdate")}
                    onValueChange={(value) => write({ continueThreadsAfterServerUpdate: value })}
                  />
                  <View className="border-t border-border-subtle">
                    <SettingsSwitchRow
                      icon="bolt.circle"
                      label={t("Keep awake while agents work")}
                      subtitle={managedSubtitle(
                        "keepAwakeWhileAgentsWork",
                        t(
                          projectSelected
                            ? "Environment-wide setting. Select All projects to change it."
                            : "Stop the computer from sleeping while agents work. Closing a laptop lid still sleeps it.",
                        ),
                      )}
                      value={uniform("keepAwakeWhileAgentsWork")}
                      disabled={disabledFor("keepAwakeWhileAgentsWork")}
                      onValueChange={(value) => write({ keepAwakeWhileAgentsWork: value })}
                    />
                  </View>
                  {!projectSelected &&
                  targets.length > 0 &&
                  targets.every(
                    ({ environment }) =>
                      environment.serverConfig.environment.capabilities.deleteOldToolCalls === true,
                  ) ? (
                    <View className="border-t border-border-subtle">
                      <SettingsSwitchRow
                        icon="trash"
                        label={gt`Delete old tool calls`}
                        subtitle={managedSubtitle(
                          "deleteOldToolCalls",
                          gt`Permanently delete tool calls and reasoning after a subagent is idle for 2 days or another thread for 30 days, and long tool input and output from before a compaction after 2 days. Messages and answers stay. Runs only when the database is over 1 GiB.`,
                        )}
                        value={uniform("deleteOldToolCalls")}
                        disabled={disabledFor("deleteOldToolCalls")}
                        onValueChange={(value) => write({ deleteOldToolCalls: value })}
                      />
                    </View>
                  ) : null}
                </SettingsSection>
                {!projectSelected ? <SpotlightExclusionSection /> : null}
                {!projectSelected ? deviceStorageSection : null}
                <SettingsSection title={t("Meituan integration")}>
                  <SettingsSwitchRow
                    icon="cube"
                    label={t("Enable Meituan integration")}
                    subtitle={managedSubtitle(
                      "meituanIntegrationEnabled",
                      projectSelected
                        ? gt`Environment-wide setting. Select All projects to change it.`
                        : t(
                            "Connect Meituan Code, MEP ONES / MCM, DaXiang, Meituan Skills, and OIDC. Turning it off hides Meituan integration and pauses automatic activity while retaining saved settings and history.",
                          ),
                    )}
                    value={uniform("meituanIntegrationEnabled")}
                    disabled={
                      disabledFor("meituanIntegrationEnabled") ||
                      !displayTargets.every(
                        (target) =>
                          target.environment.serverConfig.environment.capabilities
                            .meituanIntegration === true,
                      )
                    }
                    onValueChange={(value) => {
                      if (value) {
                        const legacyRescanEnvironmentIds = new Set(
                          displayTargets
                            .filter((target) => {
                              const capabilities =
                                target.environment.serverConfig.environment.capabilities;
                              return (
                                capabilities.sourceControlToolMaintenance === true &&
                                capabilities.toolStatusFollowsSettings !== true
                              );
                            })
                            .map((target) => target.environment.environmentId),
                        );
                        write(
                          { meituanIntegrationEnabled: true },
                          legacyRescanEnvironmentIds.size > 0
                            ? () => {
                                for (const environmentId of legacyRescanEnvironmentIds) {
                                  void refreshTools({ environmentId, input: {} });
                                }
                              }
                            : undefined,
                        );
                        return;
                      }
                      Dialog.confirm({
                        title: t("Meituan integration"),
                        message: t(
                          "Pause Meituan integration on this environment? Saved settings and history are retained. WeChat, GitHub and local tasks are unaffected.",
                        ),
                        confirmText: t("Disable"),
                        destructive: true,
                        onConfirm: () => write({ meituanIntegrationEnabled: false }),
                      });
                    }}
                  />
                  {displayTargets.some(
                    (target) => target.settings.meituanIntegrationEnabled === true,
                  ) ? (
                    <View className="border-t border-border-subtle">
                      <SettingsRow
                        icon="cube"
                        label={t("Configure Meituan integration")}
                        target="SettingsMeituan"
                      />
                    </View>
                  ) : null}
                </SettingsSection>
              </>
            ) : null}
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function MixedValuesLabel(props: { readonly projectSelected: boolean }) {
  const t = useUiTranslation();
  const gt = useGT();
  return (
    <Text
      accessibilityLabel={
        props.projectSelected
          ? gt`Selected project checkouts use different values`
          : gt`Selected environments use different values`
      }
      className="px-2 text-sm text-foreground-muted android:px-4"
    >
      {t("Mixed")}
    </Text>
  );
}

/** Locked settings are refused when saved; say so before the user tries. */
function ManagedPolicyNotice(props: { readonly targets: readonly ScopedMobileSettingsTarget[] }) {
  const organizations = [
    ...new Set(
      props.targets.flatMap((target) => {
        const policy = target.environment.serverConfig.managedPolicy;
        return policy !== undefined && policy.lockedSettings.length > 0
          ? [policy.organization]
          : [];
      }),
    ),
  ];
  if (organizations.length === 0) return null;
  return (
    <Text className="px-2 text-sm text-foreground-muted android:px-4">
      <T>
        Some settings are managed by <Var>{organizations.join(", ")}</Var> and cannot be changed
        here.
      </T>
    </Text>
  );
}
