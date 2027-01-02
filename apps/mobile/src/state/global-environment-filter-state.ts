import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { mobilePreferencesAtom } from "./preferences";

/**
 * Live override for excluded environments so every workspace tab updates synchronously before the
 * asynchronous preference save settles.
 */
export const globalExcludedEnvironmentIdsOverrideAtom = Atom.make<
  ReadonlyArray<EnvironmentId> | undefined
>(undefined).pipe(Atom.keepAlive, Atom.withLabel("mobile:global-excluded-environment-ids"));

export function resolveActiveExcludedEnvironmentIds(
  excludedIds: ReadonlyArray<EnvironmentId>,
  knownIds: ReadonlyArray<EnvironmentId>,
): ReadonlySet<EnvironmentId> {
  if (excludedIds.length === 0 || knownIds.length === 0) return new Set();
  const known = new Set(knownIds);
  const active = new Set<EnvironmentId>();
  for (const id of excludedIds) {
    if (known.has(id)) active.add(id);
  }
  return active;
}

export function deriveExcludedIdsForSingleSelection(
  targetId: EnvironmentId | null,
  knownIds: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<EnvironmentId> {
  if (targetId === null || !knownIds.includes(targetId)) return [];
  return knownIds.filter((id) => id !== targetId);
}

export function resolveRawExcludedEnvironmentIds(
  override: ReadonlyArray<EnvironmentId> | undefined,
  persistedPreferences:
    | {
        readonly globalExcludedEnvironmentIds?: ReadonlyArray<EnvironmentId> | undefined;
        readonly threadListFilters?: { readonly environmentId?: EnvironmentId | null } | undefined;
      }
    | undefined,
  knownEnvironmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<EnvironmentId> {
  if (override !== undefined) return override;
  if (persistedPreferences?.globalExcludedEnvironmentIds !== undefined) {
    return persistedPreferences.globalExcludedEnvironmentIds;
  }
  if (persistedPreferences?.threadListFilters?.environmentId) {
    return deriveExcludedIdsForSingleSelection(
      persistedPreferences.threadListFilters.environmentId,
      knownEnvironmentIds,
    );
  }
  return [];
}

export function createGlobalExcludedEnvironmentIdsAtom(
  knownEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>,
) {
  return Atom.make((get): ReadonlySet<EnvironmentId> => {
    const knownEnvironmentIds = get(knownEnvironmentIdsAtom);
    const override = get(globalExcludedEnvironmentIdsOverrideAtom);
    const preferencesResult = get(mobilePreferencesAtom);
    const persistedPreferences = AsyncResult.isSuccess(preferencesResult)
      ? preferencesResult.value
      : undefined;
    const active = resolveActiveExcludedEnvironmentIds(
      resolveRawExcludedEnvironmentIds(override, persistedPreferences, knownEnvironmentIds),
      knownEnvironmentIds,
    );
    const previous = Option.getOrNull(get.self<ReadonlySet<EnvironmentId>>());
    return previous !== null &&
      previous.size === active.size &&
      [...active].every((id) => previous.has(id))
      ? previous
      : active;
  }).pipe(Atom.withLabel("mobile:active-global-excluded-environment-ids"));
}
