import type { DraftId } from "~/composerDraftStore";
import { composerDraftHasUserContent, useComposerDraftStore } from "~/composerDraftStore";
import {
  resolveCanonicalTagIds,
  type EnvironmentId,
  type ProjectId,
  type ScopedProjectRef,
  type TagEntity,
  type TagId,
} from "@t3tools/contracts";
import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import {
  buildProjectRepositoryLookup,
  derivePickerRepositories,
  isMultiRootProject,
  resolveProjectRepositoryKeys,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  compareTags,
  getTagsForRepositoryKeys,
  resolveActiveCanonicalTagIds,
} from "@t3tools/client-runtime/state/tags";
import { CheckIcon, TagIcon } from "lucide-react";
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
import { moveDraftToProject } from "~/lib/moveDraftToProject";
import { useScratchProject } from "~/hooks/useScratchProject";
import { textDirection } from "~/textDirection";
import { useClientSettings } from "~/hooks/useSettings";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { isTriagePrompt } from "@t3tools/shared/triagePrompt";
import { useUiTranslation } from "~/hooks/useUiTranslation";
import { seedDraftModelSelection } from "~/lib/seedDraftModelSelection";
import {
  deriveLogicalProjectKeyFromSettings,
  isPickableProjectMember,
  pickableProjectGroups,
  resolveProjectDisplayTitle,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  deriveAdhocGroupTitle,
  resolveDraftProjectSelection,
} from "@t3tools/client-runtime/operations/create-workspace";
import {
  readProject,
  readProjects,
  useProjects,
  useQuietThreadShells,
  useServerConfigs,
} from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { useUiStateStore } from "~/uiStateStore";
import { filterNonBotProjects } from "~/lib/bot";
import {
  resolveActiveExcludedEnvironmentIds,
  resolveSidebarEnvironmentId,
  useSidebarPreferences,
} from "../sidebar/sidebarPreferences";
import { ProjectLabel } from "../ProjectLabel";
import { useSortedProjectGroups } from "../CommandPaletteLookups";
import {
  RepositoryScopePicker,
  type RepositoryScopePickerSelection,
} from "../RepositoryScopePicker";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Button, InlineButton } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { DraftProjectName } from "./DraftProjectName";
import { DraftHeroProjectHeading } from "./DraftHeroProjectHeading";
import { TriageDraftHero } from "./TriageDraftHero";

const EMPTY_STRING_LIST: readonly string[] = [];
const EMPTY_TAG_LIST: readonly TagEntity[] = [];
const MAX_VISIBLE_INLINE_TAGS = 2;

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
  const quietThreads = useQuietThreadShells();
  const serverConfigs = useServerConfigs();
  const tagRegistry = useMergedTagRegistry();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const { environments } = useEnvironments();
  const [sidebarPreferences] = useSidebarPreferences();
  const sidebarExcludedEnvironmentIds = useUiStateStore((s) => s.sidebarExcludedEnvironmentIds);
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
  const [pickerState, setPickerState] = useState<{
    readonly open: boolean;
    readonly initialActiveTagFilter: TagId | null;
    readonly initialTagsExpanded: boolean;
  }>({ open: false, initialActiveTagFilter: null, initialTagsExpanded: false });
  const [tagPopoverOpen, setTagPopoverOpen] = useState(false);

  const closePicker = () =>
    setPickerState({ open: false, initialActiveTagFilter: null, initialTagsExpanded: false });
  const openPickerWithTag = (tagId: TagId | null, expandTags = false) =>
    setPickerState({
      open: true,
      initialActiveTagFilter: tagId,
      initialTagsExpanded: expandTags,
    });

  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const projectGroups = useSortedProjectGroups(environmentLabelById);
  const pickableGroups = pickableProjectGroups(projectGroups);
  const activeSidebarEnvironmentId = pickerState.open
    ? resolveSidebarEnvironmentId(sidebarPreferences.environmentId, environments)
    : null;
  const excludedSidebarEnvironmentIds =
    pickerState.open && activeSidebarEnvironmentId === null
      ? resolveActiveExcludedEnvironmentIds(
          sidebarExcludedEnvironmentIds,
          environments.map((environment) => environment.environmentId),
        )
      : new Set<EnvironmentId>();

  const activeProjectGroup =
    activeProjectRef === null
      ? null
      : (projectGroups.find((group) =>
          group.memberProjectRefs.some(
            (projectRef) => scopedProjectKey(projectRef) === scopedProjectKey(activeProjectRef),
          ),
        ) ?? null);
  const isAdhocGroupDraft = (draftSession?.selectedProjectIds?.length ?? 0) >= 2;
  const derivedAdhocGroupTitle = (() => {
    if (!isAdhocGroupDraft) return null;
    const targetEnvId = draftSession?.environmentId ?? activeProjectRef?.environmentId ?? null;
    if (targetEnvId === null) return null;
    return deriveAdhocGroupTitle(
      draftSession?.selectedProjectIds,
      (id) =>
        projects.find((project) => project.environmentId === targetEnvId && project.id === id)
          ?.title,
    );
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

  const selectedProjectIdsForDraft: readonly ProjectId[] = isAdhocGroupDraft
    ? (draftSession?.selectedProjectIds ?? [])
    : activeProject && !isScratchDraft
      ? [activeProject.id]
      : [];
  const selectedEnvironmentId: EnvironmentId | null = isAdhocGroupDraft
    ? (draftSession?.environmentId ?? activeProject?.environmentId ?? null)
    : activeProject && !isScratchDraft
      ? activeProject.environmentId
      : null;

  const activeScratchEnvironment =
    activeProject && isScratchDraft
      ? environments.find(
          (environment) => environment.environmentId === activeProject.environmentId,
        )
      : undefined;
  const activeScratchSupportsTags =
    activeScratchEnvironment?.serverConfig?.environment.capabilities.repositoryTags === true;

  const projectRepositoryLookup =
    !isScratchDraft && tagRegistry.tags.length > 0 ? buildProjectRepositoryLookup(projects) : null;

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

  const initialSelectedPickerKeys: ReadonlyArray<string> = (() => {
    if (!pickerState.open || isScratchDraft || selectedEnvironmentId === null) {
      return EMPTY_STRING_LIST;
    }
    const nonBotProjects = filterNonBotProjects(projects, quietThreads, serverConfigs);
    const pickerEntries = derivePickerRepositories({
      projects: nonBotProjects,
      tagRegistry,
      environmentLabelsById: environmentLabelById,
      environmentScope: "all",
      showAllRepositories: true,
    });
    if (!isAdhocGroupDraft && activeProject && isMultiRootProject(activeProject)) {
      const savedRootPaths = new Set(
        (activeProject.workspaceConfig?.roots ?? [])
          .filter((root) => root.defaultSelected !== false)
          .map((root) => normalizeProjectPathForComparison(root.sourcePath)),
      );
      if (savedRootPaths.size === 0) return EMPTY_STRING_LIST;
      const matchedKeys: string[] = [];
      for (const entry of pickerEntries) {
        if (
          entry.members.some(
            (member) =>
              member.environmentId === selectedEnvironmentId &&
              savedRootPaths.has(normalizeProjectPathForComparison(member.workspaceRoot)),
          )
        ) {
          matchedKeys.push(entry.key);
        }
      }
      return matchedKeys;
    }
    if (selectedProjectIdsForDraft.length === 0) return EMPTY_STRING_LIST;
    const selectedSet = new Set(selectedProjectIdsForDraft);
    const matchedKeys: string[] = [];
    for (const entry of pickerEntries) {
      if (
        entry.members.some(
          (member) => member.environmentId === selectedEnvironmentId && selectedSet.has(member.id),
        )
      ) {
        matchedKeys.push(entry.key);
      }
    }
    return matchedKeys;
  })();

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
    setDraftThreadContext(draftId, {
      selectedProjectIds: null,
      groupTitle: null,
      initialScratchTagIds: resolvedTagIds,
    });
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

  const applySelectedProjects = (
    nextProjects: readonly (typeof projects)[number][],
    customGroupTitle?: string | null,
  ) => {
    if (!draftId || nextProjects.length === 0) return;
    pendingScratchRef.current = null;
    const targetEnvironmentId = nextProjects[0]!.environmentId;
    const envProjects = readProjects().filter(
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
    const resolvedTitle = customGroupTitle?.trim() || null;
    if (!composerDraftHasUserContent(getComposerDraft(draftId))) {
      void openProjectDraft(resolved.primaryProjectRef, {
        logicalProjectKey: resolved.logicalProjectKey,
        envMode: "worktree",
        selectedProjectIds: resolved.selectedProjectIds,
        groupTitle: resolvedTitle,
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
        groupTitle: resolvedTitle,
        initialScratchTagIds: null,
      },
    );
    seedDraftModelSelection(draftId, resolved.primaryProjectRef);
  };

  const handlePickerConfirm = (selection: RepositoryScopePickerSelection) => {
    if (selection.selectedProjectIds && selection.selectedProjectIds.length >= 2) {
      const envProjects = readProjects().filter(
        (candidate) => candidate.environmentId === selection.projectRef.environmentId,
      );
      const chosenProjects = selection.selectedProjectIds.flatMap((id) => {
        const found = envProjects.find((candidate) => candidate.id === id);
        return found ? [found] : [];
      });
      applySelectedProjects(chosenProjects, selection.groupTitle ?? null);
      return;
    }

    const targetProject =
      readProject(selection.projectRef) ??
      projects.find(
        (candidate) =>
          candidate.environmentId === selection.projectRef.environmentId &&
          candidate.id === selection.projectRef.projectId,
      ) ??
      null;
    if (targetProject === null) {
      void openProjectDraft(
        selection.projectRef,
        selection.initialScratchTagIds !== null
          ? { initialScratchTagIds: selection.initialScratchTagIds }
          : undefined,
      );
      return;
    }

    const targetIsScratch = isScratchProject(
      targetProject,
      scratchWorkspaceRootFor(targetProject.environmentId),
    );
    if (targetIsScratch) {
      if (
        isScratchDraft &&
        activeProject !== null &&
        scopedProjectKey(scopeProjectRef(activeProject.environmentId, activeProject.id)) ===
          scopedProjectKey(selection.projectRef)
      ) {
        if (draftId) {
          setDraftThreadContext(draftId, {
            initialScratchTagIds: selection.initialScratchTagIds ?? null,
          });
        }
        return;
      }
      void selectProject(targetProject, selection.initialScratchTagIds ?? null);
      return;
    }

    if (
      !isAdhocGroupDraft &&
      activeProjectRef !== null &&
      scopedProjectKey(activeProjectRef) === scopedProjectKey(selection.projectRef)
    ) {
      return;
    }
    void selectProject(targetProject, null);
  };

  const startScratch = async (initialScratchTagIds?: readonly TagId[] | null): Promise<boolean> => {
    if (scratchTargetEnvironmentId === null) {
      return false;
    }
    const scratchTargetEnv = environments.find(
      (environment) => environment.environmentId === scratchTargetEnvironmentId,
    );
    const canTagScratch = isScratchDraft
      ? activeScratchSupportsTags
      : scratchTargetEnv?.serverConfig?.environment.capabilities.repositoryTags === true;
    const nextScratchTagIds = canTagScratch ? initialScratchTagIds : undefined;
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
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <InlineButton
              tone="picker"
              aria-label={
                isScratchDraft ? t("No project") : (displayProjectTitle ?? t("Choose a project"))
              }
              data-draft-project-trigger=""
              className="pointer-events-auto min-w-0 max-w-full align-baseline"
              onClick={() => openPickerWithTag(null, false)}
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
      <RepositoryScopePicker
        mode="draft"
        open={pickerState.open}
        onOpenChange={(open) => {
          if (!open) closePicker();
        }}
        initialActiveTagFilter={pickerState.initialActiveTagFilter}
        initialTagsExpanded={pickerState.initialTagsExpanded}
        initialSelectedKeys={initialSelectedPickerKeys}
        initialGroupTitle={isAdhocGroupDraft ? (draftSession?.groupTitle ?? null) : null}
        showGroupNameInput
        initialEnvironmentScope={selectedEnvironmentId ?? activeSidebarEnvironmentId}
        excludedEnvironmentIds={excludedSidebarEnvironmentIds}
        onAddProject={() => {
          closePicker();
          openAddProject();
        }}
        onConfirm={handlePickerConfirm}
      />
    </>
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
              <span aria-hidden className="text-muted-foreground/40">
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
            <span aria-hidden className="text-muted-foreground/40">
              ·
            </span>
          ) : null}
          {orStartWithoutProject}
        </div>
      ) : null}
    </div>
  );
}
