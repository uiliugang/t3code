import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_SIDEBAR_GROUP_BY,
  DEFAULT_SIDEBAR_TAG_MEMBERSHIP_MODE,
  type SidebarGroupBy,
  type SidebarTagMembershipMode,
} from "@t3tools/contracts/settings";
import { AsyncResult } from "effect/reactivity";
import { useMemo } from "react";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";

export function useThreadListShelfPreferences() {
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const loaded = AsyncResult.isSuccess(preferencesResult);
  const snoozedShelfExpanded =
    loaded && preferencesResult.value.threadListSnoozedShelfExpanded === true;
  const settledShelfExpanded =
    loaded && preferencesResult.value.threadListSettledShelfExpanded === true;
  const workingShelfEnabled = loaded && preferencesResult.value.workingShelfEnabled !== false;
  const workingShelfExpanded =
    loaded && preferencesResult.value.threadListWorkingShelfExpanded === true;
  const boringSidebarEnabled = loaded && preferencesResult.value.boringSidebarEnabled === true;
  const boringSidebarMultilineRows =
    !loaded || preferencesResult.value.boringSidebarMultilineRows !== false;
  const sidebarGroupBy: SidebarGroupBy = loaded
    ? (preferencesResult.value.sidebarGroupBy ??
      (preferencesResult.value.boringSidebarEnabled === false ? "none" : DEFAULT_SIDEBAR_GROUP_BY))
    : DEFAULT_SIDEBAR_GROUP_BY;
  const sidebarTagMembershipMode: SidebarTagMembershipMode = loaded
    ? (preferencesResult.value.sidebarTagMembershipMode ?? DEFAULT_SIDEBAR_TAG_MEMBERSHIP_MODE)
    : DEFAULT_SIDEBAR_TAG_MEMBERSHIP_MODE;
  const tagGroupSortOrder: "sort_order" | "recent_activity" = loaded
    ? (preferencesResult.value.threadListTagGroupSortOrder ?? "sort_order")
    : "sort_order";
  const collapsedFolders = loaded
    ? preferencesResult.value.threadListCollapsedProjectFolders
    : null;
  const collapsedProjectFolderKeys = useMemo(
    () => new Set(collapsedFolders ?? []),
    [collapsedFolders],
  );
  const collapsedTags = loaded ? preferencesResult.value.threadListCollapsedTagGroups : null;
  const collapsedTagGroupKeys = useMemo(() => new Set(collapsedTags ?? []), [collapsedTags]);

  // Transforms read optimistic state so same-frame presses toggle twice.
  const toggleSnoozedShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListSnoozedShelfExpanded: current.threadListSnoozedShelfExpanded !== true,
      }),
    });
  };
  const toggleSettledShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListSettledShelfExpanded: current.threadListSettledShelfExpanded !== true,
      }),
    });
  };
  const toggleWorkingShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListWorkingShelfExpanded: current.threadListWorkingShelfExpanded !== true,
      }),
    });
  };
  const toggleProjectFolder = (folderKey: string) => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => {
        const next = new Set(current.threadListCollapsedProjectFolders ?? []);
        if (!next.delete(folderKey)) next.add(folderKey);
        return { threadListCollapsedProjectFolders: [...next] };
      },
    });
  };
  const toggleTagGroup = (groupKey: string) => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => {
        const next = new Set(current.threadListCollapsedTagGroups ?? []);
        if (!next.delete(groupKey)) next.add(groupKey);
        return { threadListCollapsedTagGroups: [...next] };
      },
    });
  };
  const setSidebarGroupBy = (groupBy: SidebarGroupBy) => {
    if (!loaded) return;
    void savePreferences({
      sidebarGroupBy: groupBy,
      boringSidebarEnabled: groupBy !== "none",
    });
  };
  const setSidebarTagMembershipMode = (mode: SidebarTagMembershipMode) => {
    if (!loaded) return;
    void savePreferences({ sidebarTagMembershipMode: mode });
  };
  const setTagGroupSortOrder = (order: "sort_order" | "recent_activity") => {
    if (!loaded) return;
    void savePreferences({ threadListTagGroupSortOrder: order });
  };

  return {
    loaded,
    settledShelfExpanded,
    snoozedShelfExpanded,
    workingShelfEnabled,
    workingShelfExpanded,
    boringSidebarEnabled,
    boringSidebarMultilineRows,
    sidebarGroupBy,
    sidebarTagMembershipMode,
    tagGroupSortOrder,
    collapsedProjectFolderKeys,
    collapsedTagGroupKeys,
    toggleSettledShelf,
    toggleSnoozedShelf,
    toggleWorkingShelf,
    toggleProjectFolder,
    toggleTagGroup,
    setSidebarGroupBy,
    setSidebarTagMembershipMode,
    setTagGroupSortOrder,
  } as const;
}
