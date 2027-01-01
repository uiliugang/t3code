import { msg, type Msg } from "gt-react-native";

import type { AppSymbolName } from "../components/ui/AppSymbol";
import type { SettingsPageTarget } from "../features/settings/components/settings-page-targets";

export const WORKBENCH_PINNABLE_SETTINGS = [
  {
    target: "SettingsEnvironments",
    icon: "desktopcomputer",
    label: msg("Environments"),
    requiresServer: false,
  },
  {
    target: "SettingsAccess",
    icon: "checkmark.shield",
    label: msg("Remote & access"),
    requiresServer: false,
  },
  {
    target: "SettingsOrganization",
    icon: "gearshape",
    label: msg("General"),
    requiresServer: false,
  },
  {
    target: "SettingsAppearance",
    icon: "paintbrush",
    label: msg("Appearance & layout"),
    requiresServer: false,
  },
  {
    target: "SettingsKeyboard",
    icon: "keyboard",
    label: msg("Keyboard"),
    requiresServer: false,
  },
  {
    target: "SettingsVoice",
    icon: "mic",
    label: msg("Voice"),
    requiresServer: false,
  },
  {
    target: "SettingsThreads",
    icon: "bubble.left.and.bubble.right",
    label: msg("Conversations"),
    requiresServer: false,
  },
  {
    target: "SettingsBot",
    icon: "cat",
    label: msg("Bot"),
    requiresServer: true,
    botOnly: true,
  },
  {
    target: "SettingsProviderAccounts",
    icon: "person.crop.circle",
    label: msg("Providers"),
    requiresServer: true,
  },
  {
    target: "SettingsProjectOverview",
    icon: "folder",
    label: msg("Projects & repositories"),
    requiresServer: false,
  },
  {
    target: "SettingsWorktrees",
    icon: "square.on.square",
    label: msg("Worktrees"),
    requiresServer: true,
  },
  {
    target: "SettingsDiffs",
    icon: "file.diff",
    label: msg("Diffs"),
    requiresServer: false,
  },
  {
    target: "SettingsTools",
    icon: "wrench.and.screwdriver",
    label: msg("MCP servers"),
    requiresServer: true,
  },
  {
    target: "SettingsEnvironmentSourceControl",
    icon: "arrow.triangle.branch",
    label: msg("Platforms & issues"),
    requiresServer: true,
  },
  {
    target: "SettingsMeituan",
    icon: "cube",
    label: msg("Meituan integration"),
    requiresServer: false,
    meituanOnly: true,
  },
  {
    target: "SettingsEnvironmentMaintenance",
    icon: "arrow.clockwise",
    label: msg("Storage & maintenance"),
    requiresServer: false,
  },
  {
    target: "SettingsAbout",
    icon: "info.circle",
    label: msg("About"),
    requiresServer: false,
  },
] as const satisfies ReadonlyArray<{
  readonly target: SettingsPageTarget;
  readonly icon: AppSymbolName;
  readonly label: string | Msg;
  readonly requiresServer: boolean;
  readonly botOnly?: boolean;
  readonly meituanOnly?: boolean;
}>;

export type WorkbenchPinnableSetting = (typeof WORKBENCH_PINNABLE_SETTINGS)[number];
export type WorkbenchPinnableSettingTarget = WorkbenchPinnableSetting["target"];

const PINNABLE_BY_TARGET = new Map<string, WorkbenchPinnableSetting>(
  WORKBENCH_PINNABLE_SETTINGS.map((entry) => [entry.target, entry]),
);

export function isWorkbenchPinnableSetting(
  target: SettingsPageTarget | undefined,
): target is WorkbenchPinnableSettingTarget {
  return target !== undefined && PINNABLE_BY_TARGET.has(target);
}

export function getWorkbenchPinnableSetting(target: string): WorkbenchPinnableSetting | undefined {
  return PINNABLE_BY_TARGET.get(target);
}

export function sanitizeWorkbenchPinnedSettings(
  saved: readonly string[] | undefined,
): readonly WorkbenchPinnableSettingTarget[] {
  if (!saved?.length) return [];
  const next: WorkbenchPinnableSettingTarget[] = [];
  const seen = new Set<string>();
  for (const candidate of saved) {
    if (seen.has(candidate) || !PINNABLE_BY_TARGET.has(candidate)) continue;
    seen.add(candidate);
    next.push(candidate as WorkbenchPinnableSettingTarget);
  }
  return next;
}

export function toggleWorkbenchPinnedSetting(
  current: readonly string[] | undefined,
  target: WorkbenchPinnableSettingTarget,
): readonly WorkbenchPinnableSettingTarget[] {
  const sanitized = sanitizeWorkbenchPinnedSettings(current);
  if (sanitized.includes(target)) {
    return sanitized.filter((item) => item !== target);
  }
  return [...sanitized, target];
}
