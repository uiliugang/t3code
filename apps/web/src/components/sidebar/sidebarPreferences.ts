import { EnvironmentId, ForwardCompatibleArray } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { readLocalStorageValue, useLocalStorage } from "../../hooks/useLocalStorage";

export const SIDEBAR_PREFERENCES_KEY = "t3code:sidebar:preferences";
const SidebarPreferences = Schema.Struct({
  shortcuts: ForwardCompatibleArray(
    Schema.Literals(["settings", "pullRequests", "requirements", "usage"]),
  ),
  environmentId: Schema.optionalKey(EnvironmentId),
  settled: Schema.Boolean,
  archived: Schema.Boolean,
});
const DEFAULT_PREFERENCES: typeof SidebarPreferences.Type = {
  shortcuts: ["settings", "pullRequests", "requirements", "usage"],
  settled: false,
  archived: false,
};

export function useSidebarPreferences() {
  return useLocalStorage(SIDEBAR_PREFERENCES_KEY, DEFAULT_PREFERENCES, SidebarPreferences);
}

export function readSidebarPreferences() {
  return readLocalStorageValue(SIDEBAR_PREFERENCES_KEY, DEFAULT_PREFERENCES, SidebarPreferences);
}

export function resolveSidebarEnvironmentId(
  selectedId: EnvironmentId | undefined,
  environments: readonly { environmentId: EnvironmentId }[],
): EnvironmentId | null {
  return selectedId !== undefined &&
    environments.some(({ environmentId }) => environmentId === selectedId)
    ? selectedId
    : null;
}
