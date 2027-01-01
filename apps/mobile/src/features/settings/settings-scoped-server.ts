import {
  isManagedSettingPath,
  isNullableProjectSettingsOverride,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type EnvironmentId,
  type ProjectId,
  type ProjectScopedServerSettingKey,
  type ProjectWorkspaceConfig,
  type ServerSettings,
  type ServerSettingsPatch,
  type WorktreeCleanupRules,
} from "@t3tools/contracts";
import {
  clearProjectSettingsOverrides,
  mergedWorktreeCleanupPatch,
  resolveProjectSettings,
  resolveWorktreeCleanup,
} from "@t3tools/shared/projectSettings";

import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";
import type { SettingsTarget } from "./settings-environment-filter";

export interface ScopedMobileSettingsTarget {
  readonly environment: SettingsTarget;
  readonly projectId: ProjectId | null;
  readonly workspaceRoot?: string;
  readonly workspaceConfig?: ProjectWorkspaceConfig;
  readonly settings: ServerSettings;
  readonly sources: ReturnType<typeof resolveProjectSettings>["sources"];
}

export const THREAD_DEFAULT_LABELS = {
  defaultModelSelection: msg("Default model"),
  threadTitleInstructions: msg("Title instructions"),
  addProjectBaseDirectory: msg("Base folder"),
};
export type ThreadDefaultKey = keyof typeof THREAD_DEFAULT_LABELS;

export function threadDefaultsScopeKey(targets: readonly ScopedMobileSettingsTarget[]) {
  return JSON.stringify(
    targets.map(({ environment, projectId }) => [environment.environmentId, projectId]),
  );
}

/**
 * "Managed by <organization>." when any target's policy locks `path`: the server refuses the
 * whole write then, so the control is managed for the selection.
 */
export function managedSettingReason(
  targets: readonly ScopedMobileSettingsTarget[],
  paths: readonly string[],
  resolve: MessageResolver = mSource,
): string | undefined {
  const policy = targets
    .map((target) => target.environment.serverConfig.managedPolicy)
    .find((candidate) => paths.some((path) => isManagedSettingPath(candidate, path)));
  return policy === undefined
    ? undefined
    : resolve(msg`Managed by ${{ organization: policy.organization }}.`);
}

export function resolveMobileSettingsTargets(
  environments: readonly SettingsTarget[],
  members:
    | readonly {
        readonly environmentId: EnvironmentId;
        readonly id: ProjectId;
        readonly workspaceRoot?: string;
        readonly workspaceConfig?: ProjectWorkspaceConfig | undefined;
      }[]
    | null,
): readonly ScopedMobileSettingsTarget[] {
  if (members === null) {
    return environments.map((environment) => ({
      environment,
      projectId: null,
      ...resolveProjectSettings(environment.serverConfig.settings, null),
    }));
  }
  const byId = new Map(environments.map((environment) => [environment.environmentId, environment]));
  return members.flatMap((member) => {
    const environment = byId.get(member.environmentId);
    if (!environment) return [];
    return [
      {
        environment,
        projectId: member.id,
        ...(member.workspaceRoot ? { workspaceRoot: member.workspaceRoot } : {}),
        ...(member.workspaceConfig ? { workspaceConfig: member.workspaceConfig } : {}),
        ...resolveProjectSettings(environment.serverConfig.settings, member.id),
      },
    ];
  });
}

export function supportsWorktreeRule(
  target: ScopedMobileSettingsTarget,
  rule: keyof WorktreeCleanupRules,
) {
  const { capabilities } = target.environment.serverConfig.environment;
  if (capabilities.storageCleanup !== true) return false;
  if (target.projectId !== null && capabilities.projectWorktreeCleanup !== true) return false;
  switch (rule) {
    case "worktreeKeepWhen":
      return capabilities.storageCleanupRun === true;
    case "worktreeSettledAfterDays":
      return capabilities.settledWorktreeCleanup === true;
    case "worktreeSubagentSettledAfterDays":
      return capabilities.subagentSettledWorktreeCleanup === true;
    default:
      return true;
  }
}

function supportedRules(target: ScopedMobileSettingsTarget, rules: Partial<WorktreeCleanupRules>) {
  return Object.fromEntries(
    Object.entries(rules).filter(([key]) =>
      supportsWorktreeRule(target, key as keyof WorktreeCleanupRules),
    ),
  );
}

function supportsWorktreePatch(target: ScopedMobileSettingsTarget, patch: ServerSettingsPatch) {
  const { capabilities } = target.environment.serverConfig.environment;
  if (patch.worktreesDirectory !== undefined && capabilities.worktreesDirectory !== true)
    return false;
  if (
    (patch.worktreeCleanup !== undefined || patch.autoDeleteMergedBranches !== undefined) &&
    !supportsWorktreeRule(target, "worktreeOnMerge")
  )
    return false;
  const rules =
    patch.worktreeCleanup?.mode === "custom" ? patch.worktreeCleanup.rules : patch.storageCleanup;
  return (
    !rules ||
    Object.keys(rules).every(
      (key) =>
        !key.startsWith("worktree") ||
        supportsWorktreeRule(target, key as keyof WorktreeCleanupRules),
    )
  );
}

function environmentPatch(
  target: ScopedMobileSettingsTarget,
  patch: ServerSettingsPatch,
): ServerSettingsPatch {
  const { settings } = target;
  const next = mergedWorktreeCleanupPatch(settings, patch, false);
  if (!next.storageCleanup || settings.worktreeCleanup === null) return next;
  // A separate environment policy takes precedence over storageCleanup. Only an off policy
  // needs a full set of disabled rules when changing one of them.
  const changes = Object.fromEntries(
    Object.entries(next.storageCleanup).filter(([key]) => key.startsWith("worktree")),
  );
  if (Object.keys(changes).length === 0 || next.worktreeCleanup?.mode === "off") return next;
  // Off still reads worktreeKeepWhen from storageCleanup and suppresses merged branch deletion.
  // Only enable a custom policy for an actual trigger (including zero days after settlement).
  if (
    settings.worktreeCleanup.mode === "off" &&
    !Object.values(changes).some((value) => value === true || typeof value === "number")
  )
    return next;
  return {
    ...next,
    worktreeCleanup: {
      mode: "custom",
      rules:
        settings.worktreeCleanup.mode === "custom"
          ? changes
          : supportedRules(target, { ...resolveWorktreeCleanup(settings, null), ...changes }),
    },
  };
}

// Project edits replace the whole entry, including rules defaulted while decoding older servers.
function projectEntry(target: ScopedMobileSettingsTarget, entry: Record<string, unknown> | null) {
  if (entry === null) return null;
  const { worktreeCleanup, ...rest } = entry;
  if (worktreeCleanup === undefined) return entry;
  if (!supportsWorktreeRule(target, "worktreeOnMerge")) return rest;
  const cleanup = worktreeCleanup as ServerSettingsPatch["worktreeCleanup"];
  if (cleanup?.mode !== "custom") return entry;
  return {
    ...entry,
    worktreeCleanup: {
      mode: "custom",
      rules: supportedRules(target, {
        ...resolveWorktreeCleanup(target.settings, null),
        ...cleanup.rules,
      }),
    },
  };
}

export function planMobileScopedSettingsPatch(
  targets: readonly ScopedMobileSettingsTarget[],
  projectSelected: boolean,
  patch: ServerSettingsPatch,
) {
  if (!targets.every((target) => supportsWorktreePatch(target, patch))) return [];
  if (!projectSelected) {
    return targets.map((target) => ({
      environmentId: target.environment.environmentId,
      patch: environmentPatch(target, patch),
    }));
  }
  const keys = Object.keys(patch);
  if (
    keys.some(
      (key) => !PROJECT_SCOPED_SERVER_SETTING_KEYS.includes(key as ProjectScopedServerSettingKey),
    )
  )
    return [];
  const writes = new Map<EnvironmentId, Record<string, unknown>>();
  for (const target of targets) {
    if (target.projectId === null) continue;
    const current =
      target.environment.serverConfig.settings.projectSettingsOverrides[target.projectId] ?? {};
    const next: Record<string, unknown> = { ...current };
    const destinationPatch = mergedWorktreeCleanupPatch(target.settings, patch, true);
    for (const [key, value] of Object.entries(destinationPatch)) {
      if (
        value === null &&
        !isNullableProjectSettingsOverride(key as ProjectScopedServerSettingKey)
      ) {
        delete next[key];
      } else {
        next[key] = value;
      }
    }
    const overrides = writes.get(target.environment.environmentId) ?? {};
    if (patch.worktreeCleanup === null) delete next.autoDeleteMergedBranches;
    overrides[target.projectId] = projectEntry(target, next);
    writes.set(target.environment.environmentId, overrides);
  }
  return [...writes].map(([environmentId, projectSettingsOverrides]) => ({
    environmentId,
    patch: { projectSettingsOverrides } as ServerSettingsPatch,
  }));
}

export function uniformMobileSetting<K extends keyof ServerSettings>(
  targets: readonly Pick<ScopedMobileSettingsTarget, "settings">[],
  key: K,
): ServerSettings[K] | null {
  const reference = targets[0];
  if (!reference) return null;
  const value = reference.settings[key];
  return targets.every((target) => target.settings[key] === value) ? value : null;
}

export function planMobileScopedSettingsClear(
  targets: readonly ScopedMobileSettingsTarget[],
  keys: readonly ProjectScopedServerSettingKey[],
) {
  const writes = new Map<EnvironmentId, Record<string, unknown>>();
  for (const target of targets) {
    if (target.projectId === null) continue;
    const overrides = writes.get(target.environment.environmentId) ?? {};
    overrides[target.projectId] = projectEntry(
      target,
      clearProjectSettingsOverrides(
        target.environment.serverConfig.settings,
        target.projectId,
        keys,
      ),
    );
    writes.set(target.environment.environmentId, overrides);
  }
  return [...writes].map(([environmentId, projectSettingsOverrides]) => ({
    environmentId,
    patch: { projectSettingsOverrides } as ServerSettingsPatch,
  }));
}
