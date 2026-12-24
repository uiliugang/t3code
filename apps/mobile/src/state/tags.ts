import { useAtomValue } from "@effect/atom-react";
import { createTagAtoms, type MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "./atom-registry";
import { connectedEnvironmentIdsAtom } from "./presentation";
import { serverEnvironment } from "./server";

/** Only subscribe/write tags against servers advertising `capabilities.repositoryTags`. */
const tagCapableEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> =>
  get(connectedEnvironmentIdsAtom).filter(
    (environmentId) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .repositoryTags === true,
  ),
).pipe(Atom.withLabel("mobile-tag-capable-environment-ids"));

/**
 * Mobile has no local server, so `primaryEnvironmentIdAtom` is omitted: writes target the first
 * connected tag-capable environment and fan out asynchronously to every remaining one.
 */
export const tagEnvironment = createTagAtoms(connectionAtomRuntime, {
  connectedEnvironmentIdsAtom: tagCapableEnvironmentIdsAtom,
  generateUuid: uuidv4,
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
