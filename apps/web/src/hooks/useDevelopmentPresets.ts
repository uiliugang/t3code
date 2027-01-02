import * as Schema from "effect/Schema";
import { useLocalStorage, getLocalStorageItem } from "./useLocalStorage";

const key = "t3code:development-presets-enabled";

export function useDevelopmentPresets() {
  return useLocalStorage(key, false, Schema.Boolean);
}

export function developmentPresetsEnabled() {
  return getLocalStorageItem(key, Schema.Boolean) === true;
}
