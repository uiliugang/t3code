import type { EnvironmentId, ServerSettings } from "@t3tools/contracts";

import { appAtomRegistry } from "../rpc/atomRegistry";
import type { RequirementsSearch } from "../routes/_chat.requirements";
import type { BotSearch } from "../routes/_chat.bot";
import { useServerConfigs } from "../state/entities";
import {
  readPrimaryEnvironmentId,
  useConnectedEnvironmentIds,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { environmentSummaries } from "../state/presentation";
import { environmentServerConfigsAtom } from "../state/server";
import { resolveBotTarget } from "./bot";

export interface RequirementsServerConfig {
  readonly settings: ServerSettings;
}

export interface RequirementsDestinationInput {
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly serverConfigs: ReadonlyMap<EnvironmentId, RequirementsServerConfig>;
  readonly preferredEnvironmentId: EnvironmentId | null;
  readonly visibleEnvironmentIds?: readonly EnvironmentId[] | null | undefined;
  readonly search: RequirementsSearch;
}

/** Where a requirements deep link actually lives: the Bot ledger when Bot is on, else the board. */
export type RequirementsDestination =
  | { readonly to: "/bot"; readonly search: BotSearch }
  | { readonly to: "/requirements"; readonly search: RequirementsSearch };

/**
 * Carries every requirements field onto the Bot ledger untouched, so issue filters, open detail
 * surfaces and the issues list survive the redirect. `mode=issues` opens the issues sub-tab.
 */
export function requirementsSearchToBotLedgerSearch(
  search: RequirementsSearch,
  environmentId: EnvironmentId,
): BotSearch {
  const { mode, view: _view, ...rest } = search;
  return {
    ...rest,
    env: environmentId,
    view: "ledger",
    ...(mode === "issues" ? { ledgerTab: "issues" as const } : {}),
  };
}

/**
 * Bot-owned environments route requirements links into the delivery ledger; environments without
 * Bot keep the standalone board. `resolveBotTarget` prefers the requested environment and falls
 * back to any connected Bot environment, so a stale link still lands somewhere useful.
 */
export function resolveRequirementsDestination(
  input: RequirementsDestinationInput,
): RequirementsDestination {
  const visibleConnectedEnvironmentIds =
    input.visibleEnvironmentIds != null
      ? input.connectedEnvironmentIds.filter((id) => input.visibleEnvironmentIds!.includes(id))
      : input.connectedEnvironmentIds;
  const botTarget =
    resolveBotTarget({
      connectedEnvironmentIds: visibleConnectedEnvironmentIds,
      serverConfigs: input.serverConfigs,
      preferredEnvironmentId: input.preferredEnvironmentId,
    }) ??
    (input.visibleEnvironmentIds != null
      ? resolveBotTarget({
          connectedEnvironmentIds: input.connectedEnvironmentIds,
          serverConfigs: input.serverConfigs,
          preferredEnvironmentId: input.preferredEnvironmentId,
        })
      : null);
  if (botTarget !== null) {
    return {
      to: "/bot",
      search: requirementsSearchToBotLedgerSearch(input.search, botTarget.environmentId),
    };
  }
  return { to: "/requirements", search: input.search };
}

/** Non-React callers (shortcut handlers, notification actions) resolve against live stores. */
export function resolveRequirementsDestinationNow(
  search: RequirementsSearch,
  preferredEnvironmentId: EnvironmentId | null = readPrimaryEnvironmentId(),
): RequirementsDestination {
  return resolveRequirementsDestination({
    connectedEnvironmentIds: appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom),
    serverConfigs: appAtomRegistry.get(environmentServerConfigsAtom),
    preferredEnvironmentId,
    search,
  });
}

/** The hook form, for components that already subscribe to environments and server configs. */
export function useRequirementsRouteTarget(): (
  search: RequirementsSearch,
  preferredEnvironmentId?: EnvironmentId | null,
  visibleEnvironmentIds?: readonly EnvironmentId[] | null,
) => RequirementsDestination {
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const serverConfigs = useServerConfigs();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  // The React Compiler memoizes this closure; a manual useCallback is redundant.
  return (
    search: RequirementsSearch,
    preferredEnvironmentId: EnvironmentId | null = primaryEnvironmentId,
    visibleEnvironmentIds?: readonly EnvironmentId[] | null,
  ) =>
    resolveRequirementsDestination({
      connectedEnvironmentIds,
      serverConfigs,
      preferredEnvironmentId,
      visibleEnvironmentIds,
      search,
    });
}
