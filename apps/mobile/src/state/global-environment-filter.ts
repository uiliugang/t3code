import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { appAtomRegistry } from "./atom-registry";
import { syncWorkspaceBotEnvironmentId } from "./bot";
import {
  deriveExcludedIdsForSingleSelection,
  globalExcludedEnvironmentIdsOverrideAtom,
  resolveActiveExcludedEnvironmentIds,
  resolveRawExcludedEnvironmentIds,
} from "./global-environment-filter-state";
import { mobilePreferencesAtom, saveMobilePreferences } from "./preferences";
import { useAtomCommand } from "./use-atom-command";

export { deriveExcludedIdsForSingleSelection, resolveActiveExcludedEnvironmentIds };

export function filterVisibleEnvironmentIds<T extends EnvironmentId>(
  environmentIds: ReadonlyArray<T>,
  excludedIds: ReadonlySet<EnvironmentId>,
): ReadonlyArray<T> {
  if (excludedIds.size === 0) return environmentIds;
  return environmentIds.filter((id) => !excludedIds.has(id));
}

export function filterVisibleEnvironments<T extends { readonly environmentId: EnvironmentId }>(
  environments: ReadonlyArray<T>,
  excludedIds: ReadonlySet<EnvironmentId>,
): ReadonlyArray<T> {
  if (excludedIds.size === 0) return environments;
  return environments.filter((environment) => !excludedIds.has(environment.environmentId));
}

/**
 * Global multi-select environment filter shared across Threads, Bot, Requirements board,
 * Pull Requests, Skills, and Usage — matching desktop's `useGlobalEnvironmentFilter`.
 */
export function useGlobalEnvironmentFilter(knownEnvironmentIds: ReadonlyArray<EnvironmentId>) {
  const override = useAtomValue(globalExcludedEnvironmentIdsOverrideAtom);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);

  const persistedPreferences = AsyncResult.isSuccess(preferencesResult)
    ? preferencesResult.value
    : undefined;

  const rawExcluded = resolveRawExcludedEnvironmentIds(
    override,
    persistedPreferences,
    knownEnvironmentIds,
  );

  const excludedEnvironmentIds = resolveActiveExcludedEnvironmentIds(
    rawExcluded,
    knownEnvironmentIds,
  );
  const visibleEnvironmentIds = filterVisibleEnvironmentIds(
    knownEnvironmentIds,
    excludedEnvironmentIds,
  );
  const isFiltered =
    knownEnvironmentIds.length > 0 && visibleEnvironmentIds.length < knownEnvironmentIds.length;
  const selectedSingleEnvironmentId: EnvironmentId | null =
    isFiltered && visibleEnvironmentIds.length === 1 ? (visibleEnvironmentIds[0] ?? null) : null;

  const applyExcluded = (nextExcluded: ReadonlyArray<EnvironmentId>) => {
    const deduped = [...new Set(nextExcluded)];
    const active = resolveActiveExcludedEnvironmentIds(deduped, knownEnvironmentIds);
    const nextVisible = filterVisibleEnvironmentIds(knownEnvironmentIds, active);
    const nextSingle =
      nextVisible.length === 1 && nextVisible.length < knownEnvironmentIds.length
        ? (nextVisible[0] ?? null)
        : null;

    appAtomRegistry.set(globalExcludedEnvironmentIdsOverrideAtom, deduped);
    syncWorkspaceBotEnvironmentId(nextSingle);
    void savePreferences({
      transform: (current) => ({
        globalExcludedEnvironmentIds: deduped,
        threadListFilters: {
          environmentId: nextSingle,
          projectKey: current.threadListFilters?.projectKey ?? null,
          ...(current.threadListFilters?.projectKeys
            ? { projectKeys: current.threadListFilters.projectKeys }
            : {}),
        },
      }),
    });
  };

  const setExcludedEnvironmentIds = (next: ReadonlySet<EnvironmentId>) => {
    applyExcluded([...next]);
  };

  const toggleEnvironmentId = (targetId: EnvironmentId) => {
    const next = new Set(excludedEnvironmentIds);
    if (next.has(targetId)) next.delete(targetId);
    else next.add(targetId);
    applyExcluded([...next]);
  };

  const soloEnvironmentId = (targetId: EnvironmentId) => {
    applyExcluded(deriveExcludedIdsForSingleSelection(targetId, knownEnvironmentIds));
  };

  const selectSingleEnvironmentId = (targetId: EnvironmentId | null) => {
    applyExcluded(deriveExcludedIdsForSingleSelection(targetId, knownEnvironmentIds));
  };

  const clearEnvironmentFilter = () => {
    applyExcluded([]);
  };

  return {
    excludedEnvironmentIds,
    visibleEnvironmentIds,
    selectedSingleEnvironmentId,
    isFiltered,
    setExcludedEnvironmentIds,
    toggleEnvironmentId,
    soloEnvironmentId,
    selectSingleEnvironmentId,
    clearEnvironmentFilter,
  } as const;
}
