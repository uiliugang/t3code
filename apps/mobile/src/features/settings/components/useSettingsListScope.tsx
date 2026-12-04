import type { AppBarProps, AppBarSearch } from "../../../components/ui/AppBar.types";
import { useSettingsEnvironmentMenu } from "./SettingsEnvironmentFilterHeader";

export function useSettingsListScope(): Pick<AppBarProps, "menus" | "titleContent"> & {
  readonly searchTrailing?: AppBarSearch["trailing"];
} {
  return { menus: [useSettingsEnvironmentMenu()] };
}
