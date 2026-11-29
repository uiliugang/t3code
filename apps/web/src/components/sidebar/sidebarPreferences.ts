import * as Schema from "effect/Schema";
import { useLocalStorage } from "../../hooks/useLocalStorage";

export const SIDEBAR_PREFERENCES_KEY = "t3code:sidebar:preferences";
const SidebarPreferences = Schema.Struct({
  shortcuts: Schema.Array(
    Schema.Literals(["settings", "pullRequests", "requirements", "usage", "inbox"]),
  ),
  settled: Schema.Boolean,
  archived: Schema.Boolean,
});
const DEFAULT_PREFERENCES: typeof SidebarPreferences.Type = {
  shortcuts: ["settings", "pullRequests", "requirements", "usage", "inbox"],
  settled: false,
  archived: false,
};

export function useSidebarPreferences() {
  return useLocalStorage(SIDEBAR_PREFERENCES_KEY, DEFAULT_PREFERENCES, SidebarPreferences);
}
