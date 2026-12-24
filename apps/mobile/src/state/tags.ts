import { useAtomValue } from "@effect/atom-react";
import { createTagAtoms, type MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import type { EnvironmentId, TagId } from "@t3tools/contracts";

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

const pendingInitialScratchTagsByThreadKey = new Map<string, ReadonlyArray<TagId>>();
const pendingInitialScratchTagsByRequestId = new Map<string, ReadonlyArray<TagId>>();

export function setPendingInitialScratchTagIds(
  threadKey: string,
  tagIds: ReadonlyArray<TagId>,
): void {
  if (tagIds.length === 0) {
    pendingInitialScratchTagsByThreadKey.delete(threadKey);
    return;
  }
  pendingInitialScratchTagsByThreadKey.set(threadKey, [...tagIds]);
}

export function setPendingDraftScratchTagIds(
  requestId: string,
  tagIds: ReadonlyArray<TagId>,
): void {
  if (tagIds.length === 0) {
    pendingInitialScratchTagsByRequestId.delete(requestId);
    return;
  }
  pendingInitialScratchTagsByRequestId.set(requestId, [...tagIds]);
}

export function consumePendingDraftScratchTagIds(
  requestId: string | undefined,
): ReadonlyArray<TagId> | null {
  if (!requestId) return null;
  const tagIds = pendingInitialScratchTagsByRequestId.get(requestId);
  if (tagIds === undefined) return null;
  pendingInitialScratchTagsByRequestId.delete(requestId);
  return tagIds;
}

export function consumePendingInitialScratchTagIds(threadKey: string): ReadonlyArray<TagId> | null {
  const tagIds = pendingInitialScratchTagsByThreadKey.get(threadKey);
  if (tagIds === undefined) return null;
  pendingInitialScratchTagsByThreadKey.delete(threadKey);
  return tagIds;
}

export function clearPendingInitialScratchTagIds(threadKey: string): void {
  pendingInitialScratchTagsByThreadKey.delete(threadKey);
}

export function readConnectedEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return appAtomRegistry.get(connectedEnvironmentIdsAtom);
}
