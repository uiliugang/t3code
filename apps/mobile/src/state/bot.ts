import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_BOT_ICON,
  DEFAULT_BOT_NAME,
  effectiveBotName,
  type BotIconId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentServerConfigsAtom } from "./server";
import { workspaceConnections } from "./workspace";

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
