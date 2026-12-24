import { useAtomValue } from "@effect/atom-react";
import { createTagAtoms, type MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import type { EnvironmentId } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import { connectedEnvironmentIdsAtom } from "./presentation";

/**
 * Mobile has no local server, so `primaryEnvironmentIdAtom` is omitted: writes target the first
 * connected environment and fan out asynchronously to every remaining connected environment.
 */
export const tagEnvironment = createTagAtoms(connectionAtomRuntime, {
  connectedEnvironmentIdsAtom,
});

export const mergedTagRegistryAtom = tagEnvironment.mergedRegistryAtom as ReturnType<
  typeof tagEnvironment.makeMergedRegistryAtom
>;

export function useMergedTagRegistry(): MergedTagRegistry {
  return useAtomValue(mergedTagRegistryAtom);
}

export function readConnectedEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return appAtomRegistry.get(connectedEnvironmentIdsAtom);
}
