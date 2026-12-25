import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import type { DraftId } from "~/composerDraftStore";
import { composerDraftHasUserContent, useComposerDraftStore } from "~/composerDraftStore";
import {
  AuthOrchestrationOperateScope,
  resolveCanonicalTagIds,
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type ProjectId,
  type ScopedProjectRef,
  type TagEntity,
  type TagId,
} from "@t3tools/contracts";
import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { projectHasReadyProvider } from "@t3tools/client-runtime/state/new-thread-project";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import {
  buildProjectRepositoryLookup,
  isMultiRootProject,
  resolveProjectRepositoryKeys,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  compareTags,
  getTagsForRepositoryKeys,
  partitionFilterTags,
  resolveActiveCanonicalTagFilter,
  resolveActiveCanonicalTagIds,
} from "@t3tools/client-runtime/state/tags";
import { CheckIcon, ChevronDownIcon, ChevronUpIcon, FolderPlusIcon, TagIcon } from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import { useRef, useState } from "react";
import { T, useGT } from "gt-react";

import { openCommandPalette } from "~/commandPaletteBus";
import { cn } from "~/lib/utils";
import { shortcutLabelForCommand } from "~/keybindings";
import { projectIconSwatchClassName } from "~/projectIconColors";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { useMergedTagRegistry } from "~/state/tags";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useOrderWhileOpen } from "~/hooks/useOrderWhileOpen";
import { moveDraftToProject } from "~/lib/moveDraftToProject";
import { readNewThreadProject } from "~/lib/newThreadProject";
import { useProjectPin } from "~/hooks/useProjectGroupUpdate";
import { useScratchProject } from "~/hooks/useScratchProject";
import { textDirection } from "~/textDirection";
import { useClientSettings } from "~/hooks/useSettings";
import { isTriagePrompt } from "@t3tools/shared/triagePrompt";
import { useUiTranslation } from "~/hooks/useUiTranslation";
import { seedDraftModelSelection } from "~/lib/seedDraftModelSelection";
import {
  deriveLogicalProjectKeyFromSettings,
  groupIconFallbacks,
  isPickableProjectMember,
  pickableProjectGroups,
  resolveProjectDisplayTitle,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  buildSidebarProjectPickerEntries,
  projectGroupsSpanEnvironments,
  resolveDraftPickerCheckout,
  selectCombinableGroupMember,
  type SidebarProjectPickerEntry,
} from "~/sidebarProjectGrouping";
import { useProjects } from "~/state/entities";
import {
  useEnvironmentProviders,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { useEnvironmentsWithScope } from "~/state/session";
import { useUiStateStore } from "~/uiStateStore";
import {
  resolveActiveExcludedEnvironmentIds,
  resolveSidebarEnvironmentId,
  useSidebarPreferences,
} from "../sidebar/sidebarPreferences";
import { resolveDraftProjectSelection } from "@t3tools/client-runtime/operations/create-workspace";
import { ProjectEnvironmentBadge } from "../ProjectEnvironmentBadge";
import { ProjectFavicon } from "../ProjectFavicon";
import { isProjectPinShortcut, ProjectPinButton } from "../ProjectPinButton";
import { ProjectLabel } from "../ProjectLabel";
import { useSortedProjectGroups } from "../CommandPaletteLookups";
import { useVirtualizedCombobox, VirtualizedComboboxList } from "../VirtualizedComboboxList";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipScrollDismissArea, TooltipTrigger } from "../ui/tooltip";
import { Button, InlineButton } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { DraftProjectName } from "./DraftProjectName";
import { DraftHeroProjectHeading } from "./DraftHeroProjectHeading";
import { TriageDraftHero } from "./TriageDraftHero";

const ADD_PROJECT_VALUE = "add-project";

const EMPTY_STRING_LIST: readonly string[] = [];
const EMPTY_TAG_LIST: readonly TagEntity[] = [];
const EMPTY_PICKER_ENTRY_MAP: ReadonlyMap<string, SidebarProjectPickerEntry> = new Map();
const EMPTY_ENTRY_TAGS_MAP: ReadonlyMap<string, readonly TagEntity[]> = new Map();
const MAX_VISIBLE_INLINE_TAGS = 2;
const MAX_VISIBLE_FILTER_TAGS = 3;

function identityKey(value: string) {
  return value;
}

interface DraftHeroHeadlineProps {
  readonly draftId: DraftId | null;
  readonly activeProjectRef: ScopedProjectRef | null;
  readonly activeProjectTitle: string | null;
}

export function DraftHeroHeadline({
  draftId,
  activeProjectRef,
  activeProjectTitle,
}: DraftHeroHeadlineProps) {
  const t = useUiTranslation();
  const gt = useGT();
  const [beforeProject = "", afterProject = ""] = t("{project} to start").split("{project}");
  const projects = useProjects();
  const tagRegistry = useMergedTagRegistry();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();
  const [sidebarPreferences] = useSidebarPreferences();
  const sidebarExcludedEnvironmentIds = useUiStateStore((s) => s.sidebarExcludedEnvironmentIds);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const permittedEnvironments = useEnvironmentsWithScope(
    environments,
    AuthOrchestrationOperateScope,
  );
  const setLogicalProjectDraftThreadId = useComposerDraftStore(
    (store) => store.setLogicalProjectDraftThreadId,
  );
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);
  const draftSession = useComposerDraftStore((store) =>
    draftId ? store.getDraftSession(draftId) : null,
  );
  // A boolean, so typing in a draft does not re-render the hero.
  const isTriageDraftPrompt = useComposerDraftStore((store) =>
    draftId ? isTriagePrompt(store.getComposerDraft(draftId)?.prompt ?? "") : false,
  );
  const openAddProject = () => openCommandPalette({ open: "add-project", draftId });
  const { scratchEnvironmentId, scratchWorkspaceRootFor, openScratchProject } = useScratchProject();
  const openProjectDraft = useNewThreadHandler();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [popupMounted, setPopupMounted] = useState(false);
  const hasPopupContent = pickerOpen || popupMounted;
  const [pickerQuery, setPickerQuery] = useState("");
  const [activeTagFilter, setActiveTagFilter] = useState<TagId | null>(null);
  const [filterTagsExpanded, setFilterTagsExpanded] = useState(false);
  const [tagPopoverOpen, setTagPopoverOpen] = useState(false);
  const [pendingSelection, setPendingSelection] = useState<{
    environmentId: EnvironmentId;
    projectIds: readonly ProjectId[];
  } | null>(null);
  const [pendingGroupTitle, setPendingGroupTitle] = useState<string | null>(null);
  const baseFilter = ComboboxPrimitive.useFilter();
  const combobox = useVirtualizedCombobox();
  const suppressNextChangeRef = useRef(false);
  const { canPinProjectGroup, toggleProjectGroupPin } = useProjectPin();
  const closePicker = () => {
    setPickerOpen(false);
    setPickerQuery("");
    setActiveTagFilter(null);
    setFilterTagsExpanded(false);
    setPendingSelection(null);
    setPendingGroupTitle(null);
    combobox.clearHighlight();
  };
  const openPickerWithTag = (tagId: TagId | null, expandTags = false) => {
    suppressNextChangeRef.current = false;
    setActiveTagFilter(tagId);
    setFilterTagsExpanded(expandTags);
    setPickerQuery("");
    setPopupMounted(true);
    setPickerOpen(true);
  };

  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const multiRepoEnvironmentIds = new Set<EnvironmentId>(
    environments
      .filter(
        (environment) =>
          environment.connection.phase === "connected" &&
          environment.serverConfig?.environment.capabilities.multiRepositoryWorkspaces === true &&
          permittedEnvironments.has(environment.environmentId),
      )
      .map((environment) => environment.environmentId),
  );
  const projectGroups = useSortedProjectGroups(environmentLabelById);
  const pickableGroups = pickableProjectGroups(projectGroups);
  const showProjectEnvironments = projectGroupsSpanEnvironments(projectGroups);
  const environmentById = new Map(
    environments.map((environment) => [environment.environmentId, environment] as const),
  );
  const environmentMachineById = new Map(
    environments.map(
      (environment) =>
        [
          environment.environmentId,
          resolveEnvironmentMachineKind(environment.serverConfig),
        ] as const,
    ),
  );
  const projectPickerEntries = hasPopupContent
    ? buildSidebarProjectPickerEntries({
        groups: pickableGroups,
        preferredProjectRef: activeProjectRef,
        ...(pendingSelection ? { selectionEnvironmentId: pendingSelection.environmentId } : {}),
      })
    : [];
  const activeSidebarEnvironmentId = hasPopupContent
    ? resolveSidebarEnvironmentId(sidebarPreferences.environmentId, environments)
    : null;
  const excludedSidebarEnvironmentIds =
    hasPopupContent && activeSidebarEnvironmentId === null
      ? resolveActiveExcludedEnvironmentIds(
          sidebarExcludedEnvironmentIds,
          environments.map((environment) => environment.environmentId),
        )
      : new Set<EnvironmentId>();
  const hasReadyProviderForPicker = ({
    environmentId,
    id,
  }: {
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
  }) => {
    const environment = environmentById.get(environmentId);
    const providers = providersByEnvironment.get(environmentId);
    return projectHasReadyProvider(
      environment?.connection.phase === "connected" && permittedEnvironments.has(environmentId),
      providers && { ...environment?.serverConfig, providers },
      id,
    );
  };
  const projectEntryByKey: ReadonlyMap<string, SidebarProjectPickerEntry> = hasPopupContent
    ? new Map(projectPickerEntries.map((entry) => [entry.group.projectKey, entry] as const))
    : EMPTY_PICKER_ENTRY_MAP;
  const activeProjectGroup =
    activeProjectRef === null
      ? null
      : (projectGroups.find((group) =>
          group.memberProjectRefs.some(
            (projectRef) => scopedProjectKey(projectRef) === scopedProjectKey(activeProjectRef),
          ),
        ) ?? null);
  const activeProjectKey = activeProjectGroup?.projectKey ?? "";
  const isAdhocGroupDraft = (draftSession?.selectedProjectIds?.length ?? 0) >= 2;
  const derivedAdhocGroupTitle = (() => {
    if (!isAdhocGroupDraft || !draftSession?.selectedProjectIds) return null;
    const targetEnvId = draftSession.environmentId ?? activeProjectRef?.environmentId ?? null;
    if (targetEnvId === null) return null;
    const titles = draftSession.selectedProjectIds.flatMap((id) => {
      const candidate = projects.find(
        (project) => project.environmentId === targetEnvId && project.id === id,
      );
      return candidate ? [candidate.title] : [];
    });
    if (titles.length < 2) return null;
    return titles.length === 2
      ? `${titles[0]!} + ${titles[1]!}`
      : `${titles[0]!} + ${titles[1]!} +${titles.length - 2}`;
  })();
  const effectiveProjectTitle =
    (isAdhocGroupDraft ? (draftSession?.groupTitle ?? derivedAdhocGroupTitle) : undefined) ??
    activeProjectTitle;
  const hasResolvedProject = effectiveProjectTitle !== null;
  const canChooseProject = pickableGroups.some((group) =>
    group.memberProjects.some(
      (member) => isPickableProjectMember(member) && !isMultiRootProject(member),
    ),
  );
  const shouldShowProjectMenu = canChooseProject;
  const menuEntries = hasPopupContent
    ? projectPickerEntries.filter(
        ({ targetProject }) =>
          !isScratchProject(targetProject, scratchWorkspaceRootFor(targetProject.environmentId)) &&
          !isMultiRootProject(targetProject),
      )
    : [];
  const activeProject =
    activeProjectRef === null
      ? null
      : (projects.find(
          (project) =>
            project.environmentId === activeProjectRef.environmentId &&
            project.id === activeProjectRef.projectId,
        ) ?? null);
  const resolvedProjectTitle = activeProject
    ? resolveProjectDisplayTitle(activeProject, projects, projectGroupingSettings)
    : activeProjectTitle;
  const displayProjectTitle =
    (isAdhocGroupDraft ? (draftSession?.groupTitle ?? derivedAdhocGroupTitle) : undefined) ??
    resolvedProjectTitle ??
    activeProjectTitle;
  const scratchTargetEnvironmentId = scratchEnvironmentId(activeProjectRef?.environmentId ?? null);
  const scratchWorkspaceRoot = scratchWorkspaceRootFor(scratchTargetEnvironmentId);
  const isScratchDraft =
    activeProject !== null &&
    isScratchProject(activeProject, scratchWorkspaceRootFor(activeProject.environmentId));

  const selectedProjectIdsForDraft: readonly ProjectId[] =
    pendingSelection?.projectIds ??
    (isAdhocGroupDraft
      ? (draftSession?.selectedProjectIds ?? [])
      : activeProject && !isScratchDraft
        ? [activeProject.id]
        : []);
  const selectedEnvironmentId: EnvironmentId | null =
    pendingSelection?.environmentId ??
    (isAdhocGroupDraft
      ? (draftSession?.environmentId ?? activeProject?.environmentId ?? null)
      : activeProject && !isScratchDraft
        ? activeProject.environmentId
        : null);

  const resolvedActiveTagFilter = resolveActiveCanonicalTagFilter(activeTagFilter, tagRegistry);
  const activeFilterTag =
    resolvedActiveTagFilter !== null
      ? (tagRegistry.activeTagsById.get(resolvedActiveTagFilter) ?? null)
      : null;

  const activeScratchEnvironment =
    activeProject && isScratchDraft
      ? environments.find(
          (environment) => environment.environmentId === activeProject.environmentId,
        )
      : undefined;
  const activeScratchSupportsTags =
    activeScratchEnvironment?.serverConfig?.environment.capabilities.repositoryTags === true;
  const scratchTargetEnvironment =
    scratchTargetEnvironmentId !== null
      ? environments.find((environment) => environment.environmentId === scratchTargetEnvironmentId)
      : undefined;
  const scratchTargetSupportsTags =
    scratchTargetEnvironment?.serverConfig?.environment.capabilities.repositoryTags === true;
  const canStartTaggedScratch = isScratchDraft
    ? activeScratchSupportsTags
    : scratchTargetSupportsTags;

  const projectRepositoryLookup =
    hasPopupContent || (!isScratchDraft && tagRegistry.tags.length > 0)
      ? buildProjectRepositoryLookup(projects)
      : null;

  const selectedMember = (entry: (typeof menuEntries)[number]) =>
    entry.group.memberProjects.find(
      (member) =>
        member.environmentId === selectedEnvironmentId &&
        selectedProjectIdsForDraft.includes(member.id),
    );

  const resolvedCheckoutByKey = hasPopupContent
    ? new Map(
        menuEntries.map(
          (entry) =>
            [
              entry.group.projectKey,
              resolveDraftPickerCheckout({
                entry,
                selectedMember: selectedMember(entry),
                lockToTarget:
                  pendingSelection !== null ||
                  (!isAdhocGroupDraft && entry.group.projectKey === activeProjectKey),
                activeSidebarEnvironmentId,
                excludedSidebarEnvironmentIds,
                hasReadyProvider: hasReadyProviderForPicker,
              }),
            ] as const,
        ),
      )
    : null;

  const entryTagsByKey: ReadonlyMap<string, readonly TagEntity[]> =
    hasPopupContent && projectRepositoryLookup !== null && resolvedCheckoutByKey !== null
      ? new Map(
          menuEntries.map((entry) => {
            const checkout =
              resolvedCheckoutByKey.get(entry.group.projectKey) ?? entry.targetProject;
            const repoKeys = resolveProjectRepositoryKeys(checkout, projectRepositoryLookup);
            return [
              entry.group.projectKey,
              getTagsForRepositoryKeys(tagRegistry, repoKeys),
            ] as const;
          }),
        )
      : EMPTY_ENTRY_TAGS_MAP;

  const partitionedFilterTags = (() => {
    if (!hasPopupContent || tagRegistry.tags.length === 0) {
      return { visible: EMPTY_TAG_LIST, overflow: EMPTY_TAG_LIST };
    }
    const usageCountByTagId = new Map<TagId, number>();
    for (const tags of entryTagsByKey.values()) {
      for (const tag of tags) {
        usageCountByTagId.set(tag.id, (usageCountByTagId.get(tag.id) ?? 0) + 1);
      }
    }
    return partitionFilterTags({
      tags: tagRegistry.tags,
      usageCountByTagId,
      activeTagId: resolvedActiveTagFilter,
      maxVisible: MAX_VISIBLE_FILTER_TAGS,
    });
  })();
  const isFilterTagsExpanded = filterTagsExpanded && partitionedFilterTags.overflow.length > 0;

  const scratchTagIds = isScratchDraft
    ? resolveActiveCanonicalTagIds(draftSession?.initialScratchTagIds ?? [], tagRegistry)
    : EMPTY_STRING_LIST;
  const scratchTags: readonly TagEntity[] = (() => {
    if (!isScratchDraft || scratchTagIds.length === 0) return EMPTY_TAG_LIST;
    const resolved: TagEntity[] = [];
    for (const id of scratchTagIds) {
      const tag = tagRegistry.activeTagsById.get(id as TagId);
      if (tag) resolved.push(tag);
    }
    resolved.sort(compareTags);
    return resolved;
  })();

  const derivedTags: readonly TagEntity[] = (() => {
    if (isScratchDraft || tagRegistry.tags.length === 0 || projectRepositoryLookup === null) {
      return EMPTY_TAG_LIST;
    }
    if (isAdhocGroupDraft) {
      const targetEnvId = draftSession?.environmentId ?? activeProjectRef?.environmentId ?? null;
      if (targetEnvId === null) return EMPTY_TAG_LIST;
      const envProjects = projects.filter((candidate) => candidate.environmentId === targetEnvId);
      const envProjectById = new Map(envProjects.map((candidate) => [candidate.id, candidate]));
      const orderedSelected = (draftSession?.selectedProjectIds ?? []).flatMap((id) => {
        const found = envProjectById.get(id);
        return found && found.archivedAt == null ? [found] : [];
      });
      if (orderedSelected.length === 0) return EMPTY_TAG_LIST;
      const resolved = resolveDraftProjectSelection(orderedSelected, envProjects);
      if (resolved === null) return EMPTY_TAG_LIST;
      const repoKeys =
        resolved.kind === "adhoc-group"
          ? resolveProjectRepositoryKeys(
              {
                ...resolved.primaryProject,
                workspaceConfig: { version: 1, roots: [...resolved.flattened.roots] },
                trackedFolders: undefined,
              },
              projectRepositoryLookup,
            )
          : resolveProjectRepositoryKeys(resolved.project, projectRepositoryLookup);
      return getTagsForRepositoryKeys(tagRegistry, repoKeys);
    }
    if (!activeProject) return EMPTY_TAG_LIST;
    return getTagsForRepositoryKeys(
      tagRegistry,
      resolveProjectRepositoryKeys(activeProject, projectRepositoryLookup),
    );
  })();

  const combinableMember = (entry: (typeof menuEntries)[number]) =>
    selectCombinableGroupMember({
      resolvedCheckout: resolvedCheckoutByKey?.get(entry.group.projectKey) ?? entry.targetProject,
      selectedEnvironmentId,
      multiRepoEnvironmentIds,
    });
  const canCombineEntry = (entry: (typeof menuEntries)[number]) =>
    combinableMember(entry) !== undefined;

  // The active project always leads buildSidebarProjectPickerEntries, so seeding it while closed
  // lets Base UI resolve selectedIndex = 0 before open without building every picker entry.
  const baseKeys: readonly string[] = hasPopupContent
    ? [...menuEntries.map(({ group }) => group.projectKey), ADD_PROJECT_VALUE]
    : activeProjectKey.length > 0
      ? [activeProjectKey]
      : EMPTY_STRING_LIST;

  // Pinning from a row keeps rows in place while the picker is open.
  const orderedKeys = useOrderWhileOpen(baseKeys, identityKey, hasPopupContent);
  const pickerSearch = hasPopupContent ? pickerQuery.trim().normalize("NFC") : "";
  const pickerTagSearch = pickerSearch.startsWith("#") ? pickerSearch.slice(1) : pickerSearch;
  const filteredKeys =
    !hasPopupContent || (pickerSearch.length === 0 && resolvedActiveTagFilter === null)
      ? orderedKeys
      : orderedKeys.filter((key) => {
          if (key === ADD_PROJECT_VALUE) return false;
          const entry = projectEntryByKey.get(key);
          if (entry === undefined) return false;
          const entryTags = entryTagsByKey.get(key) ?? EMPTY_TAG_LIST;
          if (
            resolvedActiveTagFilter !== null &&
            !entryTags.some((tag) => tag.id === resolvedActiveTagFilter)
          ) {
            return false;
          }
          if (pickerSearch.length === 0) return true;
          if (baseFilter.contains(entry.group.displayName.normalize("NFC"), pickerSearch)) {
            return true;
          }
          return entryTags.some(
            (tag) =>
              baseFilter.contains(`#${tag.name}`.normalize("NFC"), pickerSearch) ||
              (pickerTagSearch.length > 0 &&
                baseFilter.contains(tag.name.normalize("NFC"), pickerTagSearch)),
          );
        });
  const labelForKey = (key: string) =>
    key === ADD_PROJECT_VALUE
      ? t("Add project")
      : (projectEntryByKey.get(key)?.group.displayName ?? key);
  const selectedKey = isAdhocGroupDraft
    ? null
    : activeProjectKey.length > 0 && orderedKeys.includes(activeProjectKey)
      ? activeProjectKey
      : null;
  const initialSelectedIndex =
    hasPopupContent && selectedKey !== null ? filteredKeys.indexOf(selectedKey) : -1;
  const pinShortcutLabel = hasPopupContent
    ? shortcutLabelForCommand(keybindings, "thread.pin")
    : null;
  const listExtraData = {
    showProjectEnvironments,
    primaryEnvironmentId,
    environmentMachineById,
    pinShortcutLabel,
    pickableGroups,
    isAdhocGroupDraft,
    selectedEnvironmentId,
    selectedProjectIdsForDraft,
    multiRepoEnvironmentIds,
    entryTagsByKey,
    resolvedActiveTagFilter,
  };

  const pendingScratchRef = useRef<symbol | null>(null);
  const draftTargetKey = () => {
    const session = draftId ? useComposerDraftStore.getState().getDraftSession(draftId) : null;
    return session
      ? `${session.environmentId}:${session.projectId}:${session.logicalProjectKey}`
      : null;
  };
  const selectProject = (
    project: (typeof projects)[number],
    initialScratchTagIds?: readonly TagId[] | null,
  ) => {
    if (!draftId) {
      return;
    }
    pendingScratchRef.current = null;
    const resolvedTagIds = initialScratchTagIds ?? null;
    if (!moveDraftToProject(draftId, project)) {
      return openProjectDraft(
        scopeProjectRef(project.environmentId, project.id),
        resolvedTagIds !== null ? { initialScratchTagIds: resolvedTagIds } : undefined,
      );
    }
    if (resolvedTagIds !== null) {
      setDraftThreadContext(draftId, { initialScratchTagIds: resolvedTagIds });
    }
  };

  const toggleScratchTag = (tagId: TagId) => {
    if (!draftId || !isScratchDraft) return;
    // Preserve unknown tag IDs from environments whose tag snapshot has not loaded yet.
    const current = resolveCanonicalTagIds(
      draftSession?.initialScratchTagIds ?? [],
      tagRegistry.tagsById,
    );
    const next = current.includes(tagId)
      ? current.filter((id) => id !== tagId)
      : [...current, tagId];
    setDraftThreadContext(draftId, {
      initialScratchTagIds: next.length > 0 ? next : null,
    });
  };

  const clearScratchTags = () => {
    if (!draftId || !isScratchDraft) return;
    setDraftThreadContext(draftId, { initialScratchTagIds: null });
    setTagPopoverOpen(false);
  };

  const applySelectedProjects = (nextProjects: readonly (typeof projects)[number][]) => {
    if (!draftId || nextProjects.length === 0) return;
    pendingScratchRef.current = null;
    const targetEnvironmentId = nextProjects[0]!.environmentId;
    const envProjects = projects.filter(
      (candidate) => candidate.environmentId === targetEnvironmentId,
    );
    const resolved = resolveDraftProjectSelection(nextProjects, envProjects);
    if (!resolved) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: t("Choose up to 16 repositories from one environment."),
        }),
      );
      return;
    }
    if (resolved.kind === "single" || resolved.kind === "existing-group") {
      const logicalKey = deriveLogicalProjectKeyFromSettings(
        resolved.project,
        projectGroupingSettings,
      );
      if (!composerDraftHasUserContent(getComposerDraft(draftId))) {
        void openProjectDraft(
          resolved.projectRef,
          resolved.kind === "existing-group" ? { envMode: "worktree" } : undefined,
        );
        return;
      }
      setLogicalProjectDraftThreadId(logicalKey, resolved.projectRef, draftId, {
        ...(resolved.kind === "existing-group" ? { envMode: "worktree" } : {}),
        selectedProjectIds: null,
        groupTitle: null,
        initialScratchTagIds: null,
      });
      seedDraftModelSelection(draftId, resolved.projectRef);
      return;
    }
    if (!composerDraftHasUserContent(getComposerDraft(draftId))) {
      void openProjectDraft(resolved.primaryProjectRef, {
        logicalProjectKey: resolved.logicalProjectKey,
        envMode: "worktree",
        selectedProjectIds: resolved.selectedProjectIds,
        groupTitle: pendingGroupTitle?.trim() || draftSession?.groupTitle?.trim() || resolved.title,
        initialScratchTagIds: null,
      });
      return;
    }
    setLogicalProjectDraftThreadId(
      resolved.logicalProjectKey,
      resolved.primaryProjectRef,
      draftId,
      {
        envMode: "worktree",
        selectedProjectIds: resolved.selectedProjectIds,
        groupTitle: pendingGroupTitle?.trim() || draftSession?.groupTitle?.trim() || resolved.title,
        initialScratchTagIds: null,
      },
    );
    seedDraftModelSelection(draftId, resolved.primaryProjectRef);
  };

  const stageSelectedProjects = (nextProjects: readonly (typeof projects)[number][]) => {
    if (nextProjects.length === 0) return;
    if (!resolveDraftProjectSelection(nextProjects, projects)) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: t("Choose up to 16 repositories from one environment."),
        }),
      );
      return;
    }
    setPendingSelection({
      environmentId: nextProjects[0]!.environmentId,
      projectIds: nextProjects.map((project) => project.id),
    });
    setPendingGroupTitle((title) => title ?? draftSession?.groupTitle ?? null);
  };

  const toggleProjectEntry = (entry: (typeof menuEntries)[number]) => {
    const selected = selectedMember(entry);
    const member = selected ?? combinableMember(entry);
    if (!member) return;
    const targetEnvId = member.environmentId;

    const envProjectsById = new Map(
      projects
        .filter((candidate) => candidate.environmentId === targetEnvId)
        .map((candidate) => [candidate.id, candidate] as const),
    );
    const currentSelected = selectedProjectIdsForDraft.flatMap((id) => {
      const found = envProjectsById.get(id);
      return found ? [found] : [];
    });
    if (selected) {
      if (currentSelected.length <= 1) return;
      stageSelectedProjects(currentSelected.filter((candidate) => candidate.id !== member.id));
      return;
    }
    stageSelectedProjects([...currentSelected, member]);
  };

  const selectedProjectsResolved =
    selectedEnvironmentId === null
      ? []
      : selectedProjectIdsForDraft.flatMap((id) => {
          const found = projects.find(
            (candidate) => candidate.environmentId === selectedEnvironmentId && candidate.id === id,
          );
          return found ? [found] : [];
        });
  const pendingResolved = pendingSelection
    ? resolveDraftProjectSelection(selectedProjectsResolved, projects)
    : null;
  const groupTitle =
    pendingGroupTitle ??
    (pendingResolved?.kind === "adhoc-group"
      ? pendingResolved.title
      : pendingResolved?.project.title) ??
    draftSession?.groupTitle ??
    "";

  const startScratch = async (initialScratchTagIds?: readonly TagId[] | null): Promise<boolean> => {
    if (scratchTargetEnvironmentId === null) {
      return false;
    }
    const nextScratchTagIds = canStartTaggedScratch ? initialScratchTagIds : undefined;
    if (isScratchDraft) {
      if (draftId && nextScratchTagIds !== undefined) {
        setDraftThreadContext(draftId, { initialScratchTagIds: nextScratchTagIds });
        return true;
      }
      return false;
    }
    const request = Symbol("scratch");
    pendingScratchRef.current = request;
    const requestedTarget = draftTargetKey();
    const project = await openScratchProject(scratchTargetEnvironmentId);
    if (!project || pendingScratchRef.current !== request || draftTargetKey() !== requestedTarget) {
      return false;
    }
    pendingScratchRef.current = null;
    await selectProject(project, nextScratchTagIds);
    return true;
  };

  const projectSelector = shouldShowProjectMenu ? (
    <Combobox
      items={orderedKeys}
      filteredItems={filteredKeys}
      autoHighlight
      virtualized
      itemToStringLabel={labelForKey}
      open={pickerOpen}
      onItemHighlighted={(key, eventDetails) => {
        combobox.onItemHighlighted(pickerOpen, key, eventDetails);
      }}
      onOpenChange={(open, eventDetails) => {
        if (eventDetails.isCanceled) return;
        if (!open) {
          closePicker();
          return;
        }
        suppressNextChangeRef.current = false;
        setPopupMounted(true);
        setPickerOpen(true);
        setPickerQuery("");
      }}
      onOpenChangeComplete={(open) => {
        if (!open) setPopupMounted(false);
      }}
      value={selectedKey}
      onValueChange={(key, eventDetails) => {
        if (suppressNextChangeRef.current) {
          suppressNextChangeRef.current = false;
          return;
        }
        if (!key) return;
        if (key === ADD_PROJECT_VALUE) {
          closePicker();
          openAddProject();
          return;
        }
        const entry = projectEntryByKey.get(key);
        if (!entry) return;
        const isToggleEvent =
          eventDetails.event instanceof MouseEvent &&
          (eventDetails.event.shiftKey || eventDetails.event.metaKey || eventDetails.event.ctrlKey);
        if (isToggleEvent && canCombineEntry(entry)) {
          eventDetails.cancel();
          toggleProjectEntry(entry);
          return;
        }
        closePicker();
        if (!isAdhocGroupDraft && key === activeProjectKey) {
          return;
        }
        void selectProject(
          resolvedCheckoutByKey?.get(key) ?? readNewThreadProject(entry.targetProject),
        );
      }}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <ComboboxTrigger
              render={<InlineButton tone="picker" />}
              // A combobox is named only by attributes, never by the project name inside it.
              aria-label={
                isScratchDraft ? t("No project") : (displayProjectTitle ?? t("Choose a project"))
              }
              data-draft-project-trigger=""
              className="pointer-events-auto min-w-0 max-w-full align-baseline"
            />
          }
        >
          <ProjectLabel
            name={isScratchDraft ? t("No project") : (displayProjectTitle ?? t("Choose a project"))}
            project={isScratchDraft ? undefined : (activeProjectGroup ?? undefined)}
            {...(isAdhocGroupDraft ? { kindOverride: "group" as const } : {})}
          />
        </TooltipTrigger>
        {displayProjectTitle && !isScratchDraft ? (
          <TooltipPopup side="top" dir={textDirection(displayProjectTitle)}>
            {displayProjectTitle}
          </TooltipPopup>
        ) : null}
      </Tooltip>
      <ComboboxPopup
        align="center"
        className="w-80 overflow-hidden"
        render={<TooltipScrollDismissArea holdPositionOnExit />}
      >
        <ComboboxSearchInput
          aria-label={t("Search projects")}
          placeholder={
            tagRegistry.tags.length > 0
              ? gt`Search repositories or #tags…`
              : t("Search projects...")
          }
          value={pickerQuery}
          onChange={(event) => setPickerQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) {
              return;
            }
            const highlighted = combobox.getHighlightedKey();
            const entry = highlighted ? projectEntryByKey.get(highlighted) : undefined;
            const group = entry?.group;
            if (group && canPinProjectGroup(group) && isProjectPinShortcut(event, keybindings)) {
              event.preventDefault();
              event.stopPropagation();
              toggleProjectGroupPin(group);
              return;
            }
            if (
              entry &&
              canCombineEntry(entry) &&
              event.shiftKey &&
              !event.ctrlKey &&
              !event.altKey &&
              !event.metaKey &&
              event.key === "Enter"
            ) {
              event.preventDefault();
              event.stopPropagation();
              toggleProjectEntry(entry);
            }
          }}
        />
        {tagRegistry.tags.length > 0 || resolvedActiveTagFilter !== null ? (
          <div
            className={cn(
              "flex items-center gap-1 border-b border-border/60 px-2 py-1.5",
              isFilterTagsExpanded ? "max-h-28 flex-wrap overflow-y-auto" : "flex-nowrap",
            )}
            role="group"
            aria-label={gt`Filter by tag`}
            data-testid="draft-picker-tag-filters"
          >
            <Button
              size="xs-pill"
              variant={resolvedActiveTagFilter === null ? "secondary" : "ghost"}
              aria-pressed={resolvedActiveTagFilter === null}
              className="shrink-0"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                setActiveTagFilter(null);
                setFilterTagsExpanded(false);
              }}
            >
              <T>All</T>
            </Button>
            {(isFilterTagsExpanded
              ? [...partitionedFilterTags.visible, ...partitionedFilterTags.overflow]
              : partitionedFilterTags.visible
            ).map((tag) => {
              const isSelected = resolvedActiveTagFilter === tag.id;
              return (
                <Button
                  key={tag.id}
                  size="xs-pill"
                  variant={isSelected ? "secondary" : "ghost"}
                  aria-pressed={isSelected}
                  className={cn(
                    "max-w-full overflow-hidden",
                    !isFilterTagsExpanded && "min-w-0 shrink",
                  )}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setActiveTagFilter(isSelected ? null : tag.id);
                    setFilterTagsExpanded(false);
                  }}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      projectIconSwatchClassName(tag.color),
                    )}
                  />
                  <span className="truncate">#{tag.name}</span>
                </Button>
              );
            })}
            {partitionedFilterTags.overflow.length > 0 ? (
              <Button
                size="xs-pill"
                variant="ghost-muted"
                data-testid="draft-picker-tags-toggle"
                aria-expanded={isFilterTagsExpanded}
                aria-label={isFilterTagsExpanded ? gt`Show less` : gt`More tags`}
                className={cn("shrink-0", !isFilterTagsExpanded && "ml-auto")}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setFilterTagsExpanded((expanded) => !expanded)}
              >
                {isFilterTagsExpanded ? (
                  <>
                    <ChevronUpIcon aria-hidden className="size-3" />
                    <T>Show less</T>
                  </>
                ) : (
                  <>
                    <span>+{partitionedFilterTags.overflow.length}</span>
                    <ChevronDownIcon aria-hidden className="size-3" />
                  </>
                )}
              </Button>
            ) : null}
          </div>
        ) : null}
        <ComboboxEmpty>
          <span className="block wrap-anywhere">
            {activeFilterTag !== null && pickerSearch.length === 0
              ? gt`No repositories in #${{ name: activeFilterTag.name }}.`
              : t("No matching projects.")}
          </span>
        </ComboboxEmpty>
        <VirtualizedComboboxList
          items={filteredKeys}
          controller={combobox}
          extraData={listExtraData}
          initialSelectedIndex={initialSelectedIndex}
          searchQuery={`${pickerQuery}\0${resolvedActiveTagFilter ?? ""}`}
          renderItem={(key, index) => {
            const label = labelForKey(key);
            const entry = projectEntryByKey.get(key);
            const entryTags = entryTagsByKey.get(key) ?? EMPTY_TAG_LIST;
            const selected = entry !== undefined && selectedMember(entry) !== undefined;
            const combinable = entry ? canCombineEntry(entry) : false;
            return (
              <ComboboxItem
                key={key}
                index={index}
                aria-posinset={index + 1}
                aria-setsize={filteredKeys.length}
                hideIndicator
                selectedFill={!isAdhocGroupDraft}
                value={key}
              >
                {key === ADD_PROJECT_VALUE ? (
                  <FolderPlusIcon className="size-4 shrink-0" />
                ) : entry ? (
                  <ProjectFavicon
                    project={entry.group}
                    fallbackProjects={groupIconFallbacks(entry.group.memberProjects, entry.group)}
                    className="size-4 shrink-0"
                    defer
                  />
                ) : null}
                <span className="flex min-w-0 flex-1 flex-col">
                  <SharedTooltipTrigger
                    render={<span className="min-w-0 text-sm" />}
                    label={label}
                    side="top"
                  >
                    <ProjectLabel name={label} project={entry?.group} />
                  </SharedTooltipTrigger>
                  {entryTags.length > 0 ? (
                    <span className="mt-0.5 flex min-w-0 max-w-full flex-wrap items-center gap-1">
                      {entryTags.map((tag) => (
                        <span
                          key={tag.id}
                          className="inline-flex min-w-0 max-w-full items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-2xs leading-none text-muted-foreground"
                        >
                          <span
                            aria-hidden
                            className={cn(
                              "size-1.5 shrink-0 rounded-full",
                              projectIconSwatchClassName(tag.color),
                            )}
                          />
                          <span className="truncate">#{tag.name}</span>
                        </span>
                      ))}
                    </span>
                  ) : null}
                </span>
                {entry && canPinProjectGroup(entry.group) ? (
                  <ProjectPinButton
                    name={entry.group.displayName}
                    pinned={entry.group.pinned}
                    shortcutLabel={pinShortcutLabel}
                    onToggle={() => toggleProjectGroupPin(entry.group)}
                  />
                ) : null}
                {entry && multiRepoEnvironmentIds.size > 0 ? (
                  <span className="flex shrink-0">
                    <Checkbox
                      checked={selected}
                      tabIndex={-1}
                      aria-label={
                        selected
                          ? t("Remove {name} from group", { name: entry.group.displayName })
                          : t("Combine with {name}", { name: entry.group.displayName })
                      }
                      disabled={!combinable || (selected && selectedProjectIdsForDraft.length <= 1)}
                      onPointerDown={(event) => event.stopPropagation()}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        suppressNextChangeRef.current = true;
                      }}
                      onClick={(event) => {
                        event.stopPropagation();
                        suppressNextChangeRef.current = false;
                      }}
                      onCheckedChange={() => toggleProjectEntry(entry)}
                    />
                  </span>
                ) : null}
                {entry && showProjectEnvironments ? (
                  <ProjectEnvironmentBadge
                    group={entry.group}
                    primaryEnvironmentId={primaryEnvironmentId}
                    machineByEnvironmentId={environmentMachineById}
                  />
                ) : null}
              </ComboboxItem>
            );
          }}
        />
        {activeFilterTag !== null &&
        scratchTargetEnvironmentId !== null &&
        canStartTaggedScratch &&
        !pendingSelection &&
        !isAdhocGroupDraft &&
        draftId ? (
          <div className="border-t border-border/70 px-2 py-1.5">
            <Button
              size="xs"
              variant="ghost"
              className="w-full justify-start"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                const tagId = activeFilterTag.id;
                closePicker();
                void startScratch([tagId]);
              }}
            >
              <span
                aria-hidden
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  projectIconSwatchClassName(activeFilterTag.color),
                )}
              />
              <span className="min-w-0 truncate">
                {gt`Start in #${{ name: activeFilterTag.name }} (No repo)`}
              </span>
            </Button>
          </div>
        ) : null}
        {(pendingSelection || isAdhocGroupDraft) && draftId ? (
          <div className="space-y-2 border-t border-border/70 px-3 py-2.5">
            {selectedProjectIdsForDraft.length > 1 ? (
              <Input
                size="sm"
                aria-label={t("Group name")}
                placeholder={t("Group name")}
                value={groupTitle}
                maxLength={200}
                onKeyDown={(event) => {
                  event.stopPropagation();
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "Enter") {
                    event.preventDefault();
                    applySelectedProjects(selectedProjectsResolved);
                    closePicker();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    closePicker();
                  }
                }}
                onChange={(event) => {
                  setPendingGroupTitle(event.target.value);
                }}
              />
            ) : null}
            <div className="flex justify-end">
              <Button
                size="sm"
                onClick={() => {
                  if (pendingSelection || pendingGroupTitle !== null)
                    applySelectedProjects(selectedProjectsResolved);
                  closePicker();
                }}
              >
                {t("Done")}
              </Button>
            </div>
          </div>
        ) : null}
      </ComboboxPopup>
    </Combobox>
  ) : (
    <button
      type="button"
      onClick={openAddProject}
      className="pointer-events-auto inline min-w-0 max-w-full cursor-pointer border-muted-foreground/35 border-b border-dotted text-muted-foreground/60 transition-colors hover:border-muted-foreground/60 hover:text-muted-foreground/80 focus-visible:rounded-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <DraftProjectName value={displayProjectTitle ?? t("Add a project")} singleLine />
    </button>
  );

  const scratchTagSelector =
    isScratchDraft &&
    activeScratchSupportsTags &&
    draftId !== null &&
    tagRegistry.tags.length > 0 ? (
      <Popover open={tagPopoverOpen} onOpenChange={setTagPopoverOpen}>
        <PopoverTrigger
          render={
            <InlineButton
              tone={scratchTags.length > 0 ? "picker" : "muted"}
              data-draft-tag-trigger=""
              aria-label={
                scratchTags.length > 0
                  ? scratchTags.map((tag) => `#${tag.name}`).join(", ")
                  : gt`Add tag`
              }
              className="pointer-events-auto min-w-0 max-w-full shrink"
            />
          }
        >
          {scratchTags.length > 0 ? (
            <span className="inline-flex min-w-0 max-w-full items-center gap-2">
              {scratchTags.slice(0, MAX_VISIBLE_INLINE_TAGS).map((tag) => (
                <span key={tag.id} className="inline-flex min-w-0 items-center gap-1.5">
                  <span
                    aria-hidden
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      projectIconSwatchClassName(tag.color),
                    )}
                  />
                  <span className="truncate">#{tag.name}</span>
                </span>
              ))}
              {scratchTags.length > MAX_VISIBLE_INLINE_TAGS ? (
                <span className="shrink-0 text-xs text-muted-foreground">
                  +{scratchTags.length - MAX_VISIBLE_INLINE_TAGS}
                </span>
              ) : null}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1">
              <TagIcon className="size-3.5 shrink-0" aria-hidden />
              <span>{gt`Add tag`}</span>
            </span>
          )}
        </PopoverTrigger>
        <PopoverPopup align="center" padding="compact" width="sm">
          <div className="flex flex-col gap-1.5">
            <p className="px-2 text-xs text-muted-foreground">
              <T>Tags for this thread</T>
            </p>
            <div
              className="flex max-h-60 flex-col gap-0.5 overflow-y-auto"
              role="group"
              aria-label={gt`Tags`}
            >
              {tagRegistry.tags.map((tag) => {
                const selected = scratchTagIds.includes(tag.id);
                return (
                  <button
                    key={tag.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => toggleScratchTag(tag.id)}
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent",
                      selected && "bg-accent",
                    )}
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "size-2 shrink-0 rounded-full",
                        projectIconSwatchClassName(tag.color),
                      )}
                    />
                    <span className="min-w-0 flex-1 truncate font-medium">#{tag.name}</span>
                    {selected ? (
                      <CheckIcon className="size-3.5 shrink-0 text-primary" aria-hidden />
                    ) : null}
                  </button>
                );
              })}
            </div>
            {scratchTags.length > 0 ? (
              <div className="flex justify-end border-t border-border/70 pt-1.5">
                <Button size="xs" variant="ghost" onClick={clearScratchTags}>
                  <T>Clear tags</T>
                </Button>
              </div>
            ) : null}
          </div>
        </PopoverPopup>
      </Popover>
    ) : null;

  const derivedTagTriggers =
    !isScratchDraft && shouldShowProjectMenu && derivedTags.length > 0 ? (
      <span className="inline-flex min-w-0 max-w-full flex-wrap items-center justify-center gap-1.5">
        {derivedTags.slice(0, MAX_VISIBLE_INLINE_TAGS).map((tag) => (
          <Tooltip key={tag.id}>
            <TooltipTrigger
              render={
                <InlineButton
                  tone="muted"
                  data-draft-derived-tag={tag.id}
                  className="pointer-events-auto min-w-0 max-w-full shrink"
                  onClick={() => openPickerWithTag(tag.id)}
                />
              }
            >
              <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                <span
                  aria-hidden
                  className={cn(
                    "size-2 shrink-0 rounded-full",
                    projectIconSwatchClassName(tag.color),
                  )}
                />
                <span className="truncate">#{tag.name}</span>
              </span>
            </TooltipTrigger>
            <TooltipPopup side="bottom">
              {gt`Filter repositories by #${{ name: tag.name }}`}
            </TooltipPopup>
          </Tooltip>
        ))}
        {derivedTags.length > MAX_VISIBLE_INLINE_TAGS ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <InlineButton
                  tone="muted"
                  data-draft-derived-tag-overflow=""
                  aria-label={derivedTags
                    .slice(MAX_VISIBLE_INLINE_TAGS)
                    .map((tag) => `#${tag.name}`)
                    .join(", ")}
                  className="pointer-events-auto"
                  onClick={() => openPickerWithTag(null, true)}
                />
              }
            >
              <span>+{derivedTags.length - MAX_VISIBLE_INLINE_TAGS}</span>
            </TooltipTrigger>
            <TooltipPopup side="bottom">
              {derivedTags
                .slice(MAX_VISIBLE_INLINE_TAGS)
                .map((tag) => `#${tag.name}`)
                .join(", ")}
            </TooltipPopup>
          </Tooltip>
        ) : null}
      </span>
    ) : null;

  const noProjectShortcut = shortcutLabelForCommand(keybindings, "chat.newWithoutProject");
  const orStartWithoutProject =
    scratchWorkspaceRoot !== null && !isScratchDraft && (hasResolvedProject || canChooseProject) ? (
      <Tooltip>
        <TooltipTrigger
          render={
            <InlineButton
              tone="muted"
              className="pointer-events-auto"
              onClick={() =>
                void startScratch().then((started) => {
                  if (started) {
                    document.querySelector<HTMLElement>("[data-draft-project-trigger]")?.focus();
                  }
                })
              }
            />
          }
        >
          {t("or start without a project")}
        </TooltipTrigger>
        {noProjectShortcut ? <TooltipPopup side="bottom">{noProjectShortcut}</TooltipPopup> : null}
      </Tooltip>
    ) : null;

  if (isScratchDraft && isTriageDraftPrompt) {
    const environment = environments.find(
      (entry) => entry.environmentId === activeProject.environmentId,
    );
    return (
      <TriageDraftHero
        machineLabel={environment?.label ?? null}
        serverVersion={environment?.serverConfig?.environment.serverVersion ?? null}
      />
    );
  }

  const showScratchSubRow = isScratchDraft && scratchWorkspaceRoot !== null;
  const showRepoSubRow =
    !isScratchDraft && (derivedTagTriggers !== null || orStartWithoutProject !== null);

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col items-center">
      {hasResolvedProject && !isScratchDraft ? (
        <DraftHeroProjectHeading projectName={displayProjectTitle ?? t("Choose a project")}>
          {projectSelector}
        </DraftHeroProjectHeading>
      ) : (
        <h1 className="w-full text-center font-normal text-2xl text-foreground tracking-tight sm:text-3xl">
          {isScratchDraft ? (
            t("What should we work on?")
          ) : canChooseProject ? (
            <>
              {beforeProject}
              {projectSelector}
              {afterProject}
            </>
          ) : (
            t("Add a project to start")
          )}
        </h1>
      )}
      {showScratchSubRow ? (
        <div className="mt-2 flex min-h-6 w-full flex-wrap items-center justify-center gap-x-2 gap-y-1 text-sm">
          {projectSelector}
          {scratchTagSelector !== null ? (
            <>
              <span aria-hidden className="select-none text-muted-foreground/50">
                ·
              </span>
              {scratchTagSelector}
            </>
          ) : null}
        </div>
      ) : showRepoSubRow ? (
        <div className="mt-2 flex min-h-6 w-full flex-wrap items-center justify-center gap-x-2 gap-y-1 text-sm">
          {derivedTagTriggers}
          {derivedTagTriggers !== null && orStartWithoutProject !== null ? (
            <span aria-hidden className="select-none text-muted-foreground/50">
              ·
            </span>
          ) : null}
          {orStartWithoutProject}
        </div>
      ) : null}
    </div>
  );
}
