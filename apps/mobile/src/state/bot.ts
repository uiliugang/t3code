import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_BOT_ICON,
  DEFAULT_BOT_NAME,
  effectiveBotName,
  type BotIconId,
  type EnvironmentId,
  type ServerConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom } from "./preferences";
import { environmentServerConfigsAtom } from "./server";
import { workspaceConnections } from "./workspace";

/** A connected environment with Bot enabled, as the Bot page and bottom tab render it. */
export interface ActiveBotTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly settings: ServerSettings;
}

/**
 * The environment the Bot page and its header entry last targeted. Shared so opening the Bot from
 * a thread lands on that thread's environment instead of whichever one happens to come first.
 */
export const preferredBotEnvironmentIdAtom = Atom.make<EnvironmentId | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:preferred-bot-environment-id"),
);

export function setPreferredBotEnvironmentId(environmentId: EnvironmentId | null): void {
  appAtomRegistry.set(preferredBotEnvironmentIdAtom, environmentId);
}

/**
 * The live Home filter target for the Bot tab; `undefined` means fall back to the persisted
 * `mobilePreferencesAtom` filter. Once set, it stays authoritative so a stale preference write
 * cannot pin the tab to the previous environment.
 */
export const workspaceBotEnvironmentIdAtom = Atom.make<EnvironmentId | null | undefined>(
  undefined,
).pipe(Atom.keepAlive, Atom.withLabel("mobile:workspace-bot-environment-id"));

/** Mirrors a Home environment-filter change into the Bot tab and clears an explicit override. */
export function syncWorkspaceBotEnvironmentId(environmentId: EnvironmentId | null): void {
  Atom.batch(() => {
    appAtomRegistry.set(workspaceBotEnvironmentIdAtom, environmentId);
    appAtomRegistry.set(preferredBotEnvironmentIdAtom, null);
  });
}

/**
 * Picks the Bot tab's target: the explicit override first, then the Home filter, then any connected
 * environment with Bot enabled. Returning `null` only when nothing qualifies keeps the tab from
 * vanishing when the filter points at an environment that is offline or has Bot disabled.
 */
export function resolveActiveBotTarget(input: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly connectionState: string;
  }>;
  readonly serverConfigs: ReadonlyMap<
    EnvironmentId,
    Pick<ServerConfig, "environment" | "settings">
  >;
  readonly preferredEnvironmentId: EnvironmentId | null;
  readonly workspaceEnvironmentId: EnvironmentId | null;
}): ActiveBotTarget | null {
  const { environments, serverConfigs, preferredEnvironmentId, workspaceEnvironmentId } = input;
  const connected = new Set<EnvironmentId>();
  for (const environment of environments) {
    if (environment.connectionState === "connected") {
      connected.add(environment.environmentId);
    }
  }
  const targetFor = (environmentId: EnvironmentId | null): ActiveBotTarget | null => {
    if (environmentId === null || !connected.has(environmentId)) return null;
    const config = serverConfigs.get(environmentId);
    if (config === undefined || config.settings.botEnabled !== true) return null;
    return {
      environmentId,
      label: config.environment.label,
      settings: config.settings,
    };
  };
  return (
    targetFor(preferredEnvironmentId) ??
    targetFor(workspaceEnvironmentId) ??
    environments
      .map((environment) => targetFor(environment.environmentId))
      .find((target): target is ActiveBotTarget => target !== null) ??
    null
  );
}

/** Every connected environment with Bot enabled, in listing order. */
export const activeBotTargetsAtom = Atom.make((get): ReadonlyArray<ActiveBotTarget> => {
  const environments = get(workspaceConnections.environmentsAtom);
  const configs = get(environmentServerConfigsAtom);
  const targets: ActiveBotTarget[] = [];
  for (const environment of environments) {
    if (environment.connectionState !== "connected") continue;
    const config = configs.get(environment.environmentId);
    if (config?.settings.botEnabled === true) {
      targets.push({
        environmentId: environment.environmentId,
        label: config.environment.label,
        settings: config.settings,
      });
    }
  }
  return targets;
}).pipe(Atom.withLabel("mobile:active-bot-targets"));

/** The single environment the Bot tab renders, falling back as described in the resolver. */
export const activeBotTargetAtom = Atom.make((get): ActiveBotTarget | null => {
  const environments = get(workspaceConnections.environmentsAtom);
  const serverConfigs = get(environmentServerConfigsAtom);
  const preferredEnvironmentId = get(preferredBotEnvironmentIdAtom);
  const liveWorkspaceEnvironmentId = get(workspaceBotEnvironmentIdAtom);
  const preferences = get(mobilePreferencesAtom);
  const workspaceEnvironmentId =
    liveWorkspaceEnvironmentId !== undefined
      ? liveWorkspaceEnvironmentId
      : AsyncResult.isSuccess(preferences)
        ? (preferences.value.threadListFilters?.environmentId ?? null)
        : null;
  return resolveActiveBotTarget({
    environments,
    serverConfigs,
    preferredEnvironmentId,
    workspaceEnvironmentId,
  });
}).pipe(Atom.withLabel("mobile:active-bot-target"));

export const activeBotEnabledAtom = Atom.make((get): boolean => {
  return get(activeBotTargetAtom) !== null;
}).pipe(Atom.withLabel("mobile:active-bot-enabled"));

export const activeBotNameAtom = Atom.make((get): string => {
  const target = get(activeBotTargetAtom);
  return target !== null ? effectiveBotName(target.settings.botName) : DEFAULT_BOT_NAME;
}).pipe(Atom.withLabel("mobile:active-bot-name"));

export const activeBotIconAtom = Atom.make((get): BotIconId => {
  return get(activeBotTargetAtom)?.settings.botIcon ?? DEFAULT_BOT_ICON;
}).pipe(Atom.withLabel("mobile:active-bot-icon"));

export function useActiveBotTargets(): ReadonlyArray<ActiveBotTarget> {
  return useAtomValue(activeBotTargetsAtom);
}

export function useActiveBotTarget(): ActiveBotTarget | null {
  return useAtomValue(activeBotTargetAtom);
}

export function useActiveBotEnabled(): boolean {
  return useAtomValue(activeBotEnabledAtom);
}

export function useActiveBotName(): string {
  return useAtomValue(activeBotNameAtom);
}

export function useActiveBotIcon(): BotIconId {
  return useAtomValue(activeBotIconAtom);
}
