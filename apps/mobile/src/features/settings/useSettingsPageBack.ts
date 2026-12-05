import { useNavigation, useRoute } from "@react-navigation/native";
import { Platform } from "react-native";

import { resetAndroidWorkspace } from "../../lib/android-workspace-navigation";
import { useHardwareBack } from "../../lib/backHandler";
import { useAdaptiveWorkspaceLayout } from "../layout/adaptive-workspace-context";

export function resolveSettingsPageBackMode(input: {
  readonly platform: string;
  readonly usesSplitView: boolean;
  readonly routeName: string;
  readonly belowName: string | undefined;
}): "column-root" | "compact-root" | "page" {
  if (input.platform !== "android") return "page";
  if (input.usesSplitView && input.belowName === "Settings") return "column-root";
  if (!input.usesSplitView && input.routeName === "Settings") return "compact-root";
  return "page";
}

/**
 * The page's Back action, or undefined for the first page beside the Settings list on wide
 * Android: that page roots the detail column, so Back leaves Settings rather than emptying it.
 * On compact Android, Settings itself returns to the workspace (popping to Home when present,
 * or resetting to Home after a deep link with no route underneath).
 */
export function useSettingsPageBack() {
  const navigation = useNavigation();
  const route = useRoute();
  const { layout } = useAdaptiveWorkspaceLayout();
  const routes = navigation.getState()?.routes ?? [];
  const below = routes[routes.findIndex((candidate) => candidate.key === route.key) - 1];
  const mode = resolveSettingsPageBackMode({
    platform: Platform.OS,
    usesSplitView: layout.usesSplitView,
    routeName: route.name,
    belowName: below?.name,
  });
  const columnRoot = mode === "column-root";
  const compactSettingsRoot = mode === "compact-root";
  const returnToWorkspace = () => {
    const currentRoutes = navigation.getState()?.routes ?? [];
    const currentBelow =
      currentRoutes[currentRoutes.findIndex((candidate) => candidate.key === route.key) - 1];
    if (currentBelow) navigation.goBack();
    else resetAndroidWorkspace(navigation);
  };
  useHardwareBack(columnRoot || compactSettingsRoot, () => {
    if (columnRoot) resetAndroidWorkspace(navigation);
    else returnToWorkspace();
    return true;
  });
  return columnRoot
    ? undefined
    : compactSettingsRoot
      ? returnToWorkspace
      : () => navigation.goBack();
}
