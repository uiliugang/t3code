import { useSettingsEnvironmentMenu } from "./SettingsEnvironmentFilterHeader";

export function useSettingsListScope() {
  return { menus: [useSettingsEnvironmentMenu()] };
}
