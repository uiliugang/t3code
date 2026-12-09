import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_BOT_ICON,
  DEFAULT_BOT_NAME,
  effectiveBotName,
  type BotIconId,
  type EnvironmentId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "./atom-registry";
import { environmentServerConfigsAtom } from "./server";
import { workspaceConnections } from "./workspace";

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

export const activeBotEnabledAtom = Atom.make((get): boolean => {
  const environments = get(workspaceConnections.environmentsAtom);
  const configs = get(environmentServerConfigsAtom);
  return environments.some(
    (environment) =>
      environment.connectionState === "connected" &&
      configs.get(environment.environmentId)?.settings.botEnabled === true,
  );
}).pipe(Atom.withLabel("mobile:active-bot-enabled"));

export const activeBotNameAtom = Atom.make((get): string => {
  const environments = get(workspaceConnections.environmentsAtom);
  const configs = get(environmentServerConfigsAtom);
  for (const environment of environments) {
    if (environment.connectionState !== "connected") continue;
    const settings = configs.get(environment.environmentId)?.settings;
    if (settings?.botEnabled === true) {
      return effectiveBotName(settings.botName);
    }
  }
  return DEFAULT_BOT_NAME;
}).pipe(Atom.withLabel("mobile:active-bot-name"));

export const activeBotIconAtom = Atom.make((get): BotIconId => {
  const environments = get(workspaceConnections.environmentsAtom);
  const configs = get(environmentServerConfigsAtom);
  for (const environment of environments) {
    if (environment.connectionState !== "connected") continue;
    const settings = configs.get(environment.environmentId)?.settings;
    if (settings?.botEnabled === true) {
      return settings.botIcon ?? DEFAULT_BOT_ICON;
    }
  }
  return DEFAULT_BOT_ICON;
}).pipe(Atom.withLabel("mobile:active-bot-icon"));

export function useActiveBotEnabled(): boolean {
  return useAtomValue(activeBotEnabledAtom);
}

export function useActiveBotName(): string {
  return useAtomValue(activeBotNameAtom);
}

export function useActiveBotIcon(): BotIconId {
  return useAtomValue(activeBotIconAtom);
}
