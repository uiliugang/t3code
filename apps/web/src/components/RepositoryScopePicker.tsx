import { useStableCallback } from "../hooks/useStableCallback";
import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  computeCompatibleEnvironmentIds,
  derivePickerRepositories,
  orderPickerEnvironments,
  resolveInitialPickerEnvironmentScope,
  resolveNewThreadTagIntent,
  resolveTagPickerPreferences,
  type PickerRepositoryEntry,
  type RepositoryUsageLookup,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  buildTagSelectionUpdate,
  getSelectionTags,
  resolveActiveCanonicalTagFilter,
  type MergedTagRegistry,
} from "@t3tools/client-runtime/state/tags";
import {
  AuthOrchestrationOperateScope,
  MAX_TAG_DRAFT_SCOPE_REPOSITORIES,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ProjectId,
  type ScopedProjectRef,
  type TagId,
} from "@t3tools/contracts";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  FolderIcon,
  FolderPlusIcon,
  LayersIcon,
  SearchIcon,
} from "lucide-react";
import { useRef, useState } from "react";
import { T, Var, useGT, useMessages, plural, part } from "gt-react";

import { cn } from "~/lib/utils";
import { filterNonBotProjects } from "../lib/bot";
import { TagGlyph, tagColorChipClassName } from "./TagGlyph";
import { useIsClientHostEnvironment } from "../state/clientHostEnvironment";
import { useEnvironmentMachines, useEnvironments } from "../state/environments";
import {
  useProjects,
  useQuietThreadShells,
  useRepositoryUsage,
  useServerConfigs,
} from "../state/entities";
import { useScratchProject } from "../hooks/useScratchProject";
import { environmentSummaries } from "../state/presentation";
import { localEnvironmentIdAtom } from "../state/primaryEnvironment";
import { useEnvironmentsWithScope } from "../state/session";
import { useMergedTagRegistry, useTagActions } from "../state/tags";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { toastManager } from "./ui/toast";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "./ui/input-group";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "./ui/select";

export interface RepositoryScopePickerSelection {
  readonly projectRef: ScopedProjectRef;
  readonly selectedProjectIds: ReadonlyArray<ProjectId> | null;
  readonly initialScratchTagIds: ReadonlyArray<TagId> | null;
}

export interface RepositoryScopePickerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly mode?: "new-thread" | "draft";
  readonly initialTagFilter?: TagId | null;
  readonly initialActiveTagFilter?: TagId | null;
  readonly initialTagsExpanded?: boolean;
  readonly initialSelectedKeys?: ReadonlyArray<string>;
  readonly initialEnvironmentScope?: EnvironmentId | "all" | null;
  readonly excludedEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly currentEnvironmentId?: EnvironmentId | null;
  readonly projects?: ReadonlyArray<EnvironmentProject>;
  readonly repositoryUsage?: RepositoryUsageLookup;
  readonly environmentLabelsById?: ReadonlyMap<EnvironmentId, string>;
  readonly environmentMachinesById?: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly connectedEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly tagRegistry?: MergedTagRegistry;
  readonly onAddProject?: () => void;
  readonly onConfirm: (selection: RepositoryScopePickerSelection) => void;
}

const MAX_INLINE_ENV_BADGES = 2;
const MAX_COLLAPSED_FILTER_TAGS = 4;

export function resolvePickerClientHostEnvironmentId(input: {
  readonly localEnvironmentId: EnvironmentId | null;
  readonly isClientHost: boolean;
}): EnvironmentId | null {
  return input.isClientHost ? input.localEnvironmentId : null;
}

function resolveTargetEnvironmentId(input: {
  readonly environmentScope: EnvironmentId | "all";
  readonly compatibleEnvIds: ReadonlySet<EnvironmentId> | null;
  readonly preferredEnvironmentId: EnvironmentId | null;
  readonly fallbackEnvironmentIds: ReadonlyArray<EnvironmentId>;
}): EnvironmentId | null {
  if (input.environmentScope !== "all") return input.environmentScope;
  if (input.compatibleEnvIds !== null && input.compatibleEnvIds.size > 0) {
    if (
      input.preferredEnvironmentId !== null &&
      input.compatibleEnvIds.has(input.preferredEnvironmentId)
    ) {
      return input.preferredEnvironmentId;
    }
    for (const envId of input.fallbackEnvironmentIds) {
      if (input.compatibleEnvIds.has(envId)) return envId;
    }
    return [...input.compatibleEnvIds][0] ?? null;
  }
  if (
    input.preferredEnvironmentId !== null &&
    input.fallbackEnvironmentIds.includes(input.preferredEnvironmentId)
  ) {
    return input.preferredEnvironmentId;
  }
  return input.fallbackEnvironmentIds[0] ?? null;
}

export function RepositoryScopePicker({
  open,
  onOpenChange,
  mode = "new-thread",
  initialTagFilter = null,
  initialActiveTagFilter = null,
  initialTagsExpanded = false,
  initialSelectedKeys,
  initialEnvironmentScope,
  excludedEnvironmentIds,
  currentEnvironmentId: currentEnvironmentIdProp,
  projects: projectsProp,
  repositoryUsage: repositoryUsageProp,
  environmentLabelsById: environmentLabelsProp,
  environmentMachinesById: environmentMachinesProp,
  connectedEnvironmentIds: connectedEnvironmentIdsProp,
  tagRegistry: tagRegistryProp,
  onAddProject,
  onConfirm,
}: RepositoryScopePickerProps) {
  const gt = useGT();
  const m = useMessages();
  const contextProjects = useProjects();
  const contextThreads = useQuietThreadShells();
  const contextServerConfigs = useServerConfigs();
  const contextRepositoryUsage = useRepositoryUsage(open && repositoryUsageProp === undefined);
  const repositoryUsage = repositoryUsageProp ?? contextRepositoryUsage;
  const { environments } = useEnvironments();
  const operableEnvironmentIds = useEnvironmentsWithScope(
    environments,
    AuthOrchestrationOperateScope,
  );
  const contextMachinesById = useEnvironmentMachines();
  const contextConnectedEnvironmentIds = useAtomValue(
    environmentSummaries.connectedEnvironmentIdsAtom,
  );
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const localEnvironmentIsClientHost = useIsClientHostEnvironment(localEnvironmentId);
  const { openScratchProject, scratchWorkspaceRootFor } = useScratchProject();
  const { updateTag } = useTagActions();
  const contextTagRegistry = useMergedTagRegistry();
  const tagRegistry = tagRegistryProp ?? contextTagRegistry;
  const readTagRegistry = useStableCallback(() => tagRegistry);

  const projects =
    projectsProp ?? filterNonBotProjects(contextProjects, contextThreads, contextServerConfigs);
  const currentEnvironmentId =
    currentEnvironmentIdProp !== undefined
      ? currentEnvironmentIdProp
      : resolvePickerClientHostEnvironmentId({
          localEnvironmentId,
          isClientHost: localEnvironmentIsClientHost,
        });
  const environmentMachinesById = environmentMachinesProp ?? contextMachinesById;

  const activeExcludedEnvironmentIds =
    excludedEnvironmentIds !== undefined && excludedEnvironmentIds.size > 0
      ? excludedEnvironmentIds
      : null;
  const preferredEnvironmentId =
    currentEnvironmentId !== null && !activeExcludedEnvironmentIds?.has(currentEnvironmentId)
      ? currentEnvironmentId
      : null;

  const orderedEnvironments = orderPickerEnvironments(
    environmentLabelsProp !== undefined
      ? [...environmentLabelsProp.entries()].map(([environmentId, label]) => ({
          environmentId,
          label,
        }))
      : environments.map((environment) => ({
          environmentId: environment.environmentId,
          label: environment.label,
        })),
    currentEnvironmentId,
  );
  const environmentLabelsById =
    environmentLabelsProp ??
    new Map<EnvironmentId, string>(
      orderedEnvironments.map((environment) => [environment.environmentId, environment.label]),
    );
  const orderedEnvironmentIds = orderedEnvironments.map((environment) => environment.environmentId);
  const visibleEnvironmentIds =
    activeExcludedEnvironmentIds !== null
      ? orderedEnvironmentIds.filter((envId) => !activeExcludedEnvironmentIds.has(envId))
      : orderedEnvironmentIds;

  const effectiveInitialEnvironmentScope =
    initialEnvironmentScope != null &&
    initialEnvironmentScope !== "all" &&
    activeExcludedEnvironmentIds?.has(initialEnvironmentScope)
      ? null
      : initialEnvironmentScope;
  const baseResolvedInitialScope = resolveInitialPickerEnvironmentScope({
    explicitScope: effectiveInitialEnvironmentScope,
    preferredEnvironmentId,
    availableEnvironmentIds: visibleEnvironmentIds,
  });
  const initialSelectedKeysNormalized = initialSelectedKeys ?? [];
  const initialFilterTagForScope = initialTagFilter ?? initialActiveTagFilter;
  const activeConnectedEnvironmentIds =
    connectedEnvironmentIdsProp ??
    (environmentLabelsProp === undefined ? new Set(contextConnectedEnvironmentIds) : undefined);

  const visibleScopedProjectsForInitialScope =
    activeExcludedEnvironmentIds !== null
      ? projects.filter((project) => !activeExcludedEnvironmentIds.has(project.environmentId))
      : projects;
  const initialTagPreferences =
    initialFilterTagForScope !== null
      ? resolveTagPickerPreferences({
          tagId: initialFilterTagForScope,
          projects: visibleScopedProjectsForInitialScope,
          tagRegistry,
          environmentLabelsById,
          explicitEnvironmentScope: effectiveInitialEnvironmentScope,
          defaultEnvironmentScope: baseResolvedInitialScope,
          defaultPreferredEnvironmentId: preferredEnvironmentId,
          availableEnvironmentIds: visibleEnvironmentIds,
          connectedEnvironmentIds: activeConnectedEnvironmentIds,
          resolveMessage: m,
        })
      : null;
  const resolvedInitialSelectedKeys: ReadonlyArray<string> =
    initialSelectedKeysNormalized.length > 0
      ? initialSelectedKeysNormalized
      : mode === "new-thread" && initialTagPreferences !== null
        ? initialTagPreferences.selectedKeys
        : [];
  // When no explicit environment filter is active, honor a tag's preferred server (when it holds
  // tagged repos) and avoid landing on an empty local machine for remote-only tags/selections.
  const resolvedInitialScope: EnvironmentId | "all" = (() => {
    if (effectiveInitialEnvironmentScope != null) {
      return baseResolvedInitialScope;
    }
    const candidateScope = initialTagPreferences?.environmentScope ?? baseResolvedInitialScope;
    if (candidateScope === "all") {
      return "all";
    }
    if (resolvedInitialSelectedKeys.length > 0) {
      const candidateKeys = new Set(
        derivePickerRepositories({
          projects: visibleScopedProjectsForInitialScope,
          tagRegistry,
          environmentLabelsById,
          environmentScope: candidateScope,
          preferredEnvironmentId,
          tagFilter: null,
          showAllRepositories: true,
          resolveMessage: m,
        }).map((entry) => entry.key),
      );
      if (resolvedInitialSelectedKeys.some((key) => !candidateKeys.has(key))) {
        return "all";
      }
    }
    return candidateScope;
  })();

  const effectiveInitialTagFilter = initialTagFilter ?? initialActiveTagFilter;
  const [environmentScope, setEnvironmentScope] = useState<EnvironmentId | "all">(
    resolvedInitialScope,
  );
  const [userChangedEnvironmentScope, setUserChangedEnvironmentScope] = useState(false);
  const [userChangedTagFilter, setUserChangedTagFilter] = useState(false);
  const [userModifiedSelection, setUserModifiedSelection] = useState(
    mode === "draft" && resolvedInitialSelectedKeys.length > 0,
  );
  const [userClearedInitialSelection, setUserClearedInitialSelection] = useState(false);
  const [ignoreExcludedEnvironments, setIgnoreExcludedEnvironments] = useState(false);
  const [activeTagFilter, setActiveTagFilter] = useState<TagId | null>(effectiveInitialTagFilter);
  const [showAllRepositories, setShowAllRepositories] = useState(
    effectiveInitialTagFilter === null,
  );
  const [tagsExpanded, setTagsExpanded] = useState(initialTagsExpanded);
  const collapsedTagStripRef = useRef<HTMLDivElement>(null);
  const [selectedKeys, setSelectedKeys] = useState<ReadonlyArray<string>>(
    resolvedInitialSelectedKeys,
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [chosenTagId, setChosenTagId] = useState<TagId | null>(null);
  const [rememberOverride, setRememberOverride] = useState<{
    tagId: TagId;
    checked: boolean;
  } | null>(null);
  const [lastOpenKey, setLastOpenKey] = useState<string | null>(null);

  const openKey = open
    ? JSON.stringify([
        initialTagFilter,
        initialActiveTagFilter,
        initialTagsExpanded,
        initialSelectedKeysNormalized,
      ])
    : null;
  if (openKey !== lastOpenKey) {
    setLastOpenKey(openKey);
    if (open) {
      setEnvironmentScope(resolvedInitialScope);
      setUserChangedEnvironmentScope(false);
      setUserChangedTagFilter(false);
      setUserModifiedSelection(mode === "draft" && resolvedInitialSelectedKeys.length > 0);
      setUserClearedInitialSelection(false);
      setIgnoreExcludedEnvironments(false);
      setActiveTagFilter(effectiveInitialTagFilter);
      setShowAllRepositories(effectiveInitialTagFilter === null);
      setTagsExpanded(initialTagsExpanded);
      setSelectedKeys(resolvedInitialSelectedKeys);
      setSearchQuery("");
      setChosenTagId(null);
      setRememberOverride(null);
    }
  } else if (
    open &&
    !userChangedEnvironmentScope &&
    !userChangedTagFilter &&
    !userModifiedSelection &&
    !userClearedInitialSelection &&
    searchQuery === ""
  ) {
    if (selectedKeys.length === 0 && environmentScope !== resolvedInitialScope) {
      setEnvironmentScope(resolvedInitialScope);
    }
    if (selectedKeys.length === 0 && resolvedInitialSelectedKeys.length > 0) {
      setSelectedKeys(resolvedInitialSelectedKeys);
    }
  }

  const isFilteringExcludedEnvironments =
    environmentScope === "all" &&
    activeExcludedEnvironmentIds !== null &&
    !ignoreExcludedEnvironments;
  const scopedProjects = isFilteringExcludedEnvironments
    ? projects.filter((project) => !activeExcludedEnvironmentIds.has(project.environmentId))
    : projects;
  const activePreferredEnvironmentId = isFilteringExcludedEnvironments
    ? preferredEnvironmentId
    : currentEnvironmentId;

  const allEntries = derivePickerRepositories({
    projects: scopedProjects,
    tagRegistry,
    environmentLabelsById,
    environmentScope,
    preferredEnvironmentId: activePreferredEnvironmentId,
    tagFilter: null,
    showAllRepositories: true,
    selectedKeys,
    repositoryUsage,
    resolveMessage: m,
  });

  const resolvedActiveTagFilter = resolveActiveCanonicalTagFilter(activeTagFilter, tagRegistry);
  const entries = derivePickerRepositories({
    projects: scopedProjects,
    tagRegistry,
    environmentLabelsById,
    environmentScope,
    preferredEnvironmentId: activePreferredEnvironmentId,
    tagFilter: resolvedActiveTagFilter,
    showAllRepositories,
    selectedKeys,
    searchQuery,
    repositoryUsage,
    resolveMessage: m,
  });

  const selectedEntries = allEntries.filter((entry) => selectedKeys.includes(entry.key));
  const compatibleEnvIds =
    environmentScope === "all" ? computeCompatibleEnvironmentIds(allEntries, selectedKeys) : null;
  const canonicalInitialTagFilter = resolveActiveCanonicalTagFilter(initialTagFilter, tagRegistry);
  const activeTag =
    canonicalInitialTagFilter !== null
      ? (tagRegistry.activeTagsById.get(canonicalInitialTagFilter) ?? null)
      : null;
  const resolvedFilterTag =
    resolvedActiveTagFilter !== null
      ? (tagRegistry.activeTagsById.get(resolvedActiveTagFilter) ?? null)
      : null;

  const environmentSupportsMultiRepo = (envId: EnvironmentId): boolean => {
    const environment = environments.find((candidate) => candidate.environmentId === envId);
    if (!environment || environment.serverConfig == null) return true;
    return (
      environment.serverConfig.environment.capabilities.multiRepositoryWorkspaces === true &&
      operableEnvironmentIds.has(envId)
    );
  };

  const fallbackEnvironmentIds = isFilteringExcludedEnvironments
    ? visibleEnvironmentIds
    : orderedEnvironmentIds.length > 0
      ? orderedEnvironmentIds
      : [...new Set(scopedProjects.map((project) => project.environmentId))];

  const multiRepoCompatibleEnvIds =
    selectedEntries.length >= 2 && compatibleEnvIds !== null
      ? new Set(Array.from(compatibleEnvIds).filter(environmentSupportsMultiRepo))
      : null;
  const effectiveCompatibleEnvIds =
    multiRepoCompatibleEnvIds !== null && multiRepoCompatibleEnvIds.size > 0
      ? multiRepoCompatibleEnvIds
      : compatibleEnvIds;

  const canAddSecondRepo =
    environmentScope !== "all"
      ? environmentSupportsMultiRepo(environmentScope)
      : compatibleEnvIds !== null && compatibleEnvIds.size > 0
        ? Array.from(compatibleEnvIds).some(environmentSupportsMultiRepo)
        : fallbackEnvironmentIds.some(environmentSupportsMultiRepo);

  const toggleEntry = (entry: PickerRepositoryEntry<EnvironmentProject>) => {
    if (entry.disabledByEnvironmentIntersection && !entry.selected) return;
    setUserModifiedSelection(true);
    setSelectedKeys((current) => {
      if (current.includes(entry.key)) {
        return current.filter((key) => key !== entry.key);
      }
      if (current.length >= 1 && !canAddSecondRepo) {
        return [entry.key];
      }
      if (current.length >= MAX_TAG_DRAFT_SCOPE_REPOSITORIES) return current;
      return [...current, entry.key];
    });
  };

  const handleSelectTagFilter = (nextTagId: TagId | null, resetScroll = false) => {
    setUserChangedTagFilter(true);
    setActiveTagFilter(nextTagId);
    setShowAllRepositories(nextTagId === null);
    if (resetScroll && collapsedTagStripRef.current) {
      collapsedTagStripRef.current.scrollLeft = 0;
    }
    const keepSelection = userModifiedSelection && selectedKeys.length > 0;
    const keepEnvironmentScope = userChangedEnvironmentScope || keepSelection;
    if (nextTagId === null) {
      if (!keepSelection) {
        setSelectedKeys([]);
      }
      if (!keepEnvironmentScope) {
        setEnvironmentScope(baseResolvedInitialScope);
      }
      return;
    }
    const candidateProjects =
      activeExcludedEnvironmentIds !== null && !ignoreExcludedEnvironments
        ? projects.filter((project) => !activeExcludedEnvironmentIds.has(project.environmentId))
        : projects;
    const candidateEnvironmentIds =
      activeExcludedEnvironmentIds !== null && !ignoreExcludedEnvironments
        ? visibleEnvironmentIds
        : orderedEnvironmentIds;
    const prefs = resolveTagPickerPreferences({
      tagId: nextTagId,
      projects: candidateProjects,
      tagRegistry,
      environmentLabelsById,
      explicitEnvironmentScope: keepEnvironmentScope
        ? environmentScope
        : effectiveInitialEnvironmentScope,
      defaultEnvironmentScope: baseResolvedInitialScope,
      defaultPreferredEnvironmentId: activePreferredEnvironmentId,
      availableEnvironmentIds: candidateEnvironmentIds,
      connectedEnvironmentIds: activeConnectedEnvironmentIds,
      resolveMessage: m,
    });
    if (!keepEnvironmentScope) {
      setEnvironmentScope(prefs.environmentScope);
    }
    if (!keepSelection) {
      setSelectedKeys(prefs.selectedKeys);
    }
  };

  const targetEnvId = resolveTargetEnvironmentId({
    environmentScope,
    compatibleEnvIds: effectiveCompatibleEnvIds,
    preferredEnvironmentId: activePreferredEnvironmentId,
    fallbackEnvironmentIds,
  });

  const targetEnvironment =
    targetEnvId === null
      ? undefined
      : environments.find((environment) => environment.environmentId === targetEnvId);
  const targetSupportsRepositoryTags =
    targetEnvironment?.serverConfig == null
      ? true
      : targetEnvironment.serverConfig.environment.capabilities.repositoryTags === true;
  const targetSupportsMultiRepo =
    targetEnvId === null ? true : environmentSupportsMultiRepo(targetEnvId);
  const scratchTagFilterId =
    canonicalInitialTagFilter !== null
      ? canonicalInitialTagFilter
      : !showAllRepositories
        ? resolvedActiveTagFilter
        : null;
  const effectiveScratchTag =
    targetSupportsRepositoryTags && scratchTagFilterId !== null
      ? (tagRegistry.activeTagsById.get(scratchTagFilterId) ?? null)
      : null;

  const selectionTags =
    targetSupportsRepositoryTags &&
    targetEnvId !== null &&
    (targetEnvironment === undefined || operableEnvironmentIds.has(targetEnvId))
      ? getSelectionTags(tagRegistry, scratchTagFilterId, selectedEntries)
      : [];
  const selectionTag =
    selectionTags.length === 1
      ? selectionTags[0]
      : selectionTags.find((tag) => tag.id === chosenTagId);
  const remember =
    selectionTag && rememberOverride?.tagId === selectionTag.id
      ? rememberOverride.checked
      : selectionTag?.draftScopeDefault?.rememberLastSelection === true;

  const [creatingScratch, setCreatingScratch] = useState(false);

  const scratchProject =
    targetEnvId === null
      ? null
      : (projects.find((project) => project.isScratch && project.environmentId === targetEnvId) ??
        null);

  const canLazyOpenScratch =
    scratchProject === null &&
    targetEnvId !== null &&
    scratchWorkspaceRootFor(targetEnvId) !== null;

  const multiRepoUnavailable = selectedEntries.length >= 2 && !targetSupportsMultiRepo;
  const canConfirm =
    !creatingScratch &&
    !multiRepoUnavailable &&
    (selectedEntries.length === 0
      ? scratchProject !== null || canLazyOpenScratch
      : targetEnvId !== null);

  const confirmSelection = (selection: RepositoryScopePickerSelection) => {
    if (selectionTag) {
      const update = buildTagSelectionUpdate(
        selectionTag,
        remember,
        selection.projectRef.environmentId,
        selectedEntries.map((entry) => entry.repositoryKey),
        readTagRegistry(),
      );
      if (update) {
        void updateTag(update).then((result) => {
          if (result._tag === "Failure") {
            toastManager.add({ type: "error", title: gt`Failed to update tag` });
          }
        });
      }
    }
    onConfirm(selection);
    onOpenChange(false);
  };

  const handleConfirm = async () => {
    if (!canConfirm) return;
    const intent = resolveNewThreadTagIntent({
      initialTagFilter: targetSupportsRepositoryTags ? scratchTagFilterId : null,
      selectedRepoCount: selectedEntries.length,
    });

    if (selectedEntries.length === 0) {
      if (targetEnvId === null) return;
      let resolvedScratch = scratchProject;
      if (resolvedScratch === null) {
        setCreatingScratch(true);
        resolvedScratch = await openScratchProject(targetEnvId).finally(() => {
          setCreatingScratch(false);
        });
        if (resolvedScratch === null) return;
      }
      confirmSelection({
        projectRef: scopeProjectRef(resolvedScratch.environmentId, resolvedScratch.id),
        selectedProjectIds: null,
        initialScratchTagIds: intent.initialScratchTagIds,
      });
      return;
    }

    if (targetEnvId === null) return;
    const chosenProjects = selectedEntries.flatMap((entry) => {
      const match =
        entry.members.find((member) => member.environmentId === targetEnvId) ?? entry.members[0];
      return match ? [match] : [];
    });
    const firstProject = chosenProjects[0];
    if (!firstProject) return;

    confirmSelection({
      projectRef: scopeProjectRef(firstProject.environmentId, firstProject.id),
      selectedProjectIds:
        chosenProjects.length >= 2 ? chosenProjects.map((project) => project.id) : null,
      initialScratchTagIds: intent.initialScratchTagIds,
    });
  };

  const handleEnvironmentChange = (nextScope: EnvironmentId | "all") => {
    setUserChangedEnvironmentScope(true);
    if (nextScope === "all") {
      setIgnoreExcludedEnvironments(true);
    }
    setEnvironmentScope(nextScope);
    if (nextScope !== "all") {
      const validKeys = new Set(
        derivePickerRepositories({
          projects,
          tagRegistry,
          environmentLabelsById,
          environmentScope: nextScope,
          preferredEnvironmentId: currentEnvironmentId,
          showAllRepositories: true,
          resolveMessage: m,
        }).map((entry) => entry.key),
      );
      setSelectedKeys((current) => current.filter((key) => validKeys.has(key)));
    }
  };

  const scopeIsRemote =
    environmentScope !== "all" &&
    currentEnvironmentId !== null &&
    environmentScope !== currentEnvironmentId;
  const scopeEnvLabel =
    environmentScope === "all"
      ? null
      : (environmentLabelsById.get(environmentScope) ?? environmentScope);
  const targetEnvLabel =
    targetEnvId === null ? null : (environmentLabelsById.get(targetEnvId) ?? targetEnvId);
  const targetIsRemote =
    targetEnvId !== null && currentEnvironmentId !== null && targetEnvId !== currentEnvironmentId;
  const targetMachineKind: EnvironmentMachineKind =
    targetEnvId !== null ? (environmentMachinesById.get(targetEnvId) ?? "server") : "server";

  const allFilterTags = tagRegistry.tags;
  const hasOverflowTags = allFilterTags.length > MAX_COLLAPSED_FILTER_TAGS;
  const activeFilterTag =
    resolvedActiveTagFilter !== null
      ? (allFilterTags.find((tag) => tag.id === resolvedActiveTagFilter) ?? null)
      : null;
  const visibleFilterTags = tagsExpanded
    ? allFilterTags
    : activeFilterTag !== null
      ? [
          activeFilterTag,
          ...allFilterTags
            .filter((tag) => tag.id !== activeFilterTag.id)
            .slice(0, MAX_COLLAPSED_FILTER_TAGS - 1),
        ]
      : allFilterTags.slice(0, MAX_COLLAPSED_FILTER_TAGS);
  const hiddenTagCount = allFilterTags.length - visibleFilterTags.length;
  const headerTag = activeTag ?? (mode === "draft" ? resolvedFilterTag : null);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">
            {mode === "draft"
              ? headerTag
                ? gt`Choose repositories in #${{ name: headerTag.name }}`
                : gt`Choose repositories`
              : activeTag
                ? gt`New thread in #${{ name: activeTag.name }}`
                : gt`New thread`}
          </DialogTitle>
          <DialogDescription>
            {mode === "draft"
              ? gt`Select 0, 1, or multiple repositories for this draft.`
              : activeTag
                ? gt`Select repositories, or start without one to pre-fill #${{ name: activeTag.name }}.`
                : gt`Select 0, 1, or multiple repositories to start a thread.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <InputGroup className="min-w-0 flex-1">
                <InputGroupAddon align="inline-start">
                  <SearchIcon aria-hidden className="size-4 text-muted-foreground" />
                </InputGroupAddon>
                <InputGroupInput
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.currentTarget.value)}
                  placeholder={
                    allFilterTags.length > 0
                      ? gt`Search repositories or #tags…`
                      : gt`Search repositories…`
                  }
                  aria-label={gt`Search repositories`}
                />
              </InputGroup>
              {orderedEnvironments.length > 1 ? (
                <Select<string>
                  value={environmentScope}
                  onValueChange={(value) => {
                    if (value === null) return;
                    handleEnvironmentChange(value === "all" ? "all" : (value as EnvironmentId));
                  }}
                >
                  <SelectTrigger
                    className="w-full shrink-0 sm:w-auto sm:max-w-44"
                    aria-label={gt`Environment filter`}
                    data-testid="repository-picker-env-trigger"
                  >
                    <SelectValue>
                      <span className="flex min-w-0 items-center gap-1.5">
                        {environmentScope === "all" ? (
                          <LayersIcon
                            aria-hidden
                            className="size-3.5 shrink-0 text-muted-foreground"
                          />
                        ) : (
                          <EnvironmentMachineIcon
                            aria-hidden
                            kind={environmentMachinesById.get(environmentScope) ?? "server"}
                            className={cn(
                              "size-3.5 shrink-0",
                              scopeIsRemote ? "text-info-foreground" : "text-muted-foreground",
                            )}
                          />
                        )}
                        <span
                          data-privacy={environmentScope === "all" ? undefined : "project"}
                          className={cn(
                            "min-w-0 truncate font-medium",
                            scopeIsRemote && "text-info-foreground",
                          )}
                        >
                          {environmentScope === "all"
                            ? gt`All environments`
                            : (environmentLabelsById.get(environmentScope) ?? environmentScope)}
                        </span>
                        {currentEnvironmentId !== null &&
                        environmentScope === currentEnvironmentId ? (
                          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-3xs font-medium leading-none text-muted-foreground">
                            {gt({ context: "current machine badge" })`This machine`}
                          </span>
                        ) : scopeIsRemote ? (
                          <span
                            data-testid="repository-picker-remote-indicator"
                            className="shrink-0 rounded bg-info/14 px-1.5 py-0.5 text-3xs font-medium leading-none text-info-foreground dark:bg-info/22"
                          >
                            {gt({ context: "remote machine badge" })`Remote`}
                          </span>
                        ) : null}
                      </span>
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup
                    align="end"
                    alignItemWithTrigger={false}
                    className="w-(--anchor-width)"
                  >
                    {orderedEnvironments.map((environment) => {
                      const isCurrent =
                        currentEnvironmentId !== null &&
                        environment.environmentId === currentEnvironmentId;
                      const isRemote =
                        currentEnvironmentId !== null &&
                        environment.environmentId !== currentEnvironmentId;
                      const machineKind =
                        environmentMachinesById.get(environment.environmentId) ?? "server";
                      return (
                        <SelectItem
                          key={environment.environmentId}
                          value={environment.environmentId}
                          data-testid="repository-picker-env-option"
                          data-environment-id={environment.environmentId}
                        >
                          <span className="flex w-full min-w-0 items-center gap-2">
                            <EnvironmentMachineIcon
                              aria-hidden
                              kind={machineKind}
                              className={cn(
                                "size-3.5 shrink-0",
                                isRemote ? "text-info-foreground" : "text-muted-foreground",
                              )}
                            />
                            <span data-privacy="project" className="min-w-0 flex-1 wrap-anywhere">
                              {environment.label}
                            </span>
                            {isCurrent ? (
                              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-3xs font-medium leading-none text-muted-foreground">
                                {gt({ context: "current machine badge" })`This machine`}
                              </span>
                            ) : isRemote ? (
                              <span className="shrink-0 rounded bg-info/14 px-1.5 py-0.5 text-3xs font-medium leading-none text-info-foreground dark:bg-info/22">
                                {gt({ context: "remote machine badge" })`Remote`}
                              </span>
                            ) : null}
                          </span>
                        </SelectItem>
                      );
                    })}
                    <SelectSeparator />
                    <SelectItem
                      value="all"
                      data-testid="repository-picker-env-option"
                      data-environment-id="all"
                      onClick={() => {
                        if (isFilteringExcludedEnvironments) {
                          handleEnvironmentChange("all");
                        }
                      }}
                    >
                      <span className="flex w-full min-w-0 items-center gap-2">
                        <LayersIcon
                          aria-hidden
                          className="size-3.5 shrink-0 text-muted-foreground"
                        />
                        <span className="min-w-0 flex-1 wrap-anywhere">{gt`All environments`}</span>
                      </span>
                    </SelectItem>
                  </SelectPopup>
                </Select>
              ) : null}
            </div>

            {isFilteringExcludedEnvironments && entries.length > 0 ? (
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="text-muted-foreground">
                  <T>Some environments are hidden by the sidebar filter.</T>
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => handleEnvironmentChange("all")}
                >
                  <T>Show all environments</T>
                </Button>
              </div>
            ) : null}

            {initialTagFilter !== null ? (
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="text-muted-foreground">
                  {showAllRepositories
                    ? gt`Showing all repositories`
                    : activeTag
                      ? gt`Filtered to #${{ name: activeTag.name }}`
                      : gt`Filtered by tag`}
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setShowAllRepositories((value) => !value)}
                >
                  {showAllRepositories ? gt`Show tagged only` : gt`Show all repositories`}
                </Button>
              </div>
            ) : allFilterTags.length > 0 || resolvedActiveTagFilter !== null ? (
              tagsExpanded && hasOverflowTags ? (
                <div
                  data-testid="repository-picker-tag-filters"
                  className="flex max-h-28 flex-wrap items-center gap-1.5 overflow-y-auto pr-1"
                >
                  <Button
                    type="button"
                    size="xs"
                    variant={resolvedActiveTagFilter === null ? "secondary" : "ghost"}
                    aria-pressed={resolvedActiveTagFilter === null}
                    onClick={() => handleSelectTagFilter(null)}
                  >
                    <T>All</T>
                  </Button>
                  {visibleFilterTags.map((tag) => (
                    <Button
                      key={tag.id}
                      type="button"
                      size="xs"
                      variant={resolvedActiveTagFilter === tag.id ? "secondary" : "ghost"}
                      aria-pressed={resolvedActiveTagFilter === tag.id}
                      onClick={() => handleSelectTagFilter(tag.id)}
                    >
                      <TagGlyph
                        icon={tag.icon}
                        color={tag.color}
                        neutralClassName={
                          resolvedActiveTagFilter === tag.id
                            ? "text-foreground/80"
                            : "text-muted-foreground"
                        }
                        className="size-3 shrink-0"
                      />
                      <span className="max-w-40 truncate">{tag.name}</span>
                    </Button>
                  ))}
                  {hasOverflowTags ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      data-testid="repository-picker-tags-toggle"
                      aria-expanded={true}
                      onClick={() => setTagsExpanded(false)}
                    >
                      <ChevronUpIcon aria-hidden className="size-3" />
                      <T>Show fewer</T>
                    </Button>
                  ) : null}
                </div>
              ) : (
                <div
                  data-testid="repository-picker-tag-filters"
                  className="flex items-center gap-1"
                >
                  <div
                    ref={collapsedTagStripRef}
                    className="flex min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                  >
                    <Button
                      type="button"
                      size="xs"
                      className="shrink-0"
                      variant={resolvedActiveTagFilter === null ? "secondary" : "ghost"}
                      aria-pressed={resolvedActiveTagFilter === null}
                      onClick={() => handleSelectTagFilter(null, true)}
                    >
                      <T>All</T>
                    </Button>
                    {visibleFilterTags.map((tag) => (
                      <Button
                        key={tag.id}
                        type="button"
                        size="xs"
                        className="shrink-0"
                        variant={resolvedActiveTagFilter === tag.id ? "secondary" : "ghost"}
                        aria-pressed={resolvedActiveTagFilter === tag.id}
                        onClick={() => handleSelectTagFilter(tag.id, true)}
                      >
                        <TagGlyph
                          icon={tag.icon}
                          color={tag.color}
                          neutralClassName={
                            resolvedActiveTagFilter === tag.id
                              ? "text-foreground/80"
                              : "text-muted-foreground"
                          }
                          className="size-3 shrink-0"
                        />
                        <span className="max-w-40 truncate">{tag.name}</span>
                      </Button>
                    ))}
                  </div>
                  {hasOverflowTags ? (
                    <Button
                      type="button"
                      size="xs"
                      className="shrink-0"
                      variant="ghost"
                      data-testid="repository-picker-tags-toggle"
                      aria-expanded={false}
                      onClick={() => setTagsExpanded(true)}
                    >
                      <span>+{hiddenTagCount}</span>
                      <ChevronDownIcon aria-hidden className="size-3" />
                    </Button>
                  ) : null}
                </div>
              )
            ) : null}

            <div
              className="max-h-72 space-y-1 overflow-y-auto rounded-xl border border-border/75 bg-muted/20 p-1.5"
              role={entries.length > 0 ? "listbox" : undefined}
              aria-multiselectable={entries.length > 0 ? true : undefined}
              aria-label={entries.length > 0 ? gt`Repositories` : undefined}
            >
              {entries.length === 0 ? (
                <div className="flex flex-col items-center gap-2.5 py-8 text-center">
                  <p className="max-w-full wrap-anywhere px-2 text-xs text-muted-foreground">
                    {scopeEnvLabel !== null && orderedEnvironments.length > 1 ? (
                      <T>
                        No matching repositories on{" "}
                        <Var>
                          <span data-privacy="project">{scopeEnvLabel}</span>
                        </Var>
                        .
                      </T>
                    ) : resolvedFilterTag !== null &&
                      !showAllRepositories &&
                      searchQuery.trim().length === 0 ? (
                      gt`No repositories in #${{ name: resolvedFilterTag.name }}.`
                    ) : scopeEnvLabel !== null ? (
                      <T>
                        No matching repositories on{" "}
                        <Var>
                          <span data-privacy="project">{scopeEnvLabel}</span>
                        </Var>
                        .
                      </T>
                    ) : (
                      <T>No matching repositories.</T>
                    )}
                  </p>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    {(environmentScope !== "all" && orderedEnvironments.length > 1) ||
                    isFilteringExcludedEnvironments ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => handleEnvironmentChange("all")}
                      >
                        <T>Show all environments</T>
                      </Button>
                    ) : null}
                    {(initialTagFilter !== null || resolvedActiveTagFilter !== null) &&
                    !showAllRepositories ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => {
                          if (initialTagFilter === null) {
                            setActiveTagFilter(null);
                          }
                          setShowAllRepositories(true);
                        }}
                      >
                        <T>Show all repositories</T>
                      </Button>
                    ) : null}
                  </div>
                </div>
              ) : (
                entries.map((entry) => {
                  const visibleEnvIds = entry.availableEnvironmentIds.slice(
                    0,
                    MAX_INLINE_ENV_BADGES,
                  );
                  const overflowEnvCount = Math.max(
                    0,
                    entry.availableEnvironmentIds.length - visibleEnvIds.length,
                  );
                  const visibleTags = entry.tagIds.flatMap((tagId) => {
                    const tag = tagRegistry.activeTagsById.get(tagId);
                    return tag ? [tag] : [];
                  });
                  return (
                    <button
                      key={entry.key}
                      type="button"
                      role="option"
                      aria-selected={entry.selected}
                      aria-disabled={entry.disabledByEnvironmentIntersection}
                      disabled={entry.disabledByEnvironmentIntersection}
                      data-testid="repository-picker-row"
                      data-repository-key={entry.repositoryKey}
                      onClick={() => toggleEntry(entry)}
                      className={cn(
                        "flex w-full items-start gap-3 rounded-lg px-3 py-2 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:items-center",
                        entry.disabledByEnvironmentIntersection
                          ? "cursor-not-allowed opacity-45"
                          : "cursor-pointer hover:bg-accent/80",
                        entry.selected && "bg-accent",
                      )}
                    >
                      <FolderIcon
                        aria-hidden
                        className="mt-0.5 size-4 shrink-0 text-muted-foreground sm:mt-0"
                      />
                      <span className="flex min-w-0 flex-1 flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span
                              data-privacy="project"
                              className="truncate font-medium text-foreground"
                            >
                              {entry.displayName}
                            </span>
                            {entry.disambiguator ? (
                              <span
                                data-privacy="project"
                                className="shrink-0 text-xs text-muted-foreground"
                              >
                                · {entry.disambiguator}
                              </span>
                            ) : null}
                          </span>
                          {visibleTags.length > 0 ? (
                            <span className="mt-1 flex flex-wrap items-center gap-1.5">
                              {visibleTags.map((tag) => (
                                <span
                                  key={tag.id}
                                  className={cn(
                                    "inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-0.5 text-2xs",
                                    tagColorChipClassName(tag.color),
                                  )}
                                >
                                  <TagGlyph
                                    icon={tag.icon}
                                    color={tag.color}
                                    neutralClassName="text-muted-foreground/85"
                                    className="size-2.5 shrink-0"
                                  />
                                  <span className="truncate">{tag.name}</span>
                                </span>
                              ))}
                            </span>
                          ) : null}
                          {entry.disabledByEnvironmentIntersection && entry.disabledReason ? (
                            <span
                              data-testid="repository-picker-disabled-reason"
                              data-privacy="project"
                              className="mt-1 block text-2xs text-warning-foreground"
                            >
                              {entry.disabledReason}
                            </span>
                          ) : null}
                        </span>
                        <span
                          data-testid="repository-picker-env-badges"
                          className="flex shrink-0 flex-wrap items-center gap-1 sm:justify-end"
                        >
                          {visibleEnvIds.map((envId) => {
                            const envLabel = environmentLabelsById.get(envId) ?? envId;
                            const isCurrentEnv =
                              currentEnvironmentId !== null && envId === currentEnvironmentId;
                            const isRemoteEnv =
                              currentEnvironmentId !== null && envId !== currentEnvironmentId;
                            const machineKind = environmentMachinesById.get(envId) ?? "server";
                            return (
                              <span
                                key={envId}
                                data-environment-id={envId}
                                data-environment-kind={
                                  isCurrentEnv ? "current" : isRemoteEnv ? "remote" : "default"
                                }
                                className={cn(
                                  "inline-flex max-w-32 items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium leading-4",
                                  isRemoteEnv
                                    ? "border-info/35 bg-info/10 text-info-foreground dark:border-info/45 dark:bg-info/18"
                                    : "border-border/90 bg-background text-foreground shadow-2xs",
                                )}
                              >
                                <EnvironmentMachineIcon
                                  aria-hidden
                                  kind={machineKind}
                                  className="size-3 shrink-0 opacity-85"
                                />
                                <span data-privacy="project" className="truncate">
                                  {envLabel}
                                </span>
                              </span>
                            );
                          })}
                          {overflowEnvCount > 0 ? (
                            <span className="inline-flex items-center rounded-md border border-border/80 bg-muted px-1.5 py-0.5 text-xs font-medium leading-4 text-muted-foreground">
                              +{overflowEnvCount}
                            </span>
                          ) : null}
                        </span>
                      </span>
                      <span
                        aria-hidden
                        className={cn(
                          "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-sm border transition-colors sm:mt-0",
                          entry.selected
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border/90 bg-background/70",
                        )}
                      >
                        {entry.selected ? <CheckIcon className="size-3" /> : null}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
            {environmentScope === "all" &&
            targetEnvLabel !== null &&
            orderedEnvironments.length > 1 ? (
              <span
                data-testid="repository-picker-target-environment"
                className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
              >
                <span>
                  <T>Run on</T>
                </span>
                <span
                  className={cn(
                    "inline-flex max-w-36 items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium leading-4",
                    targetIsRemote
                      ? "border-info/35 bg-info/10 text-info-foreground dark:border-info/45 dark:bg-info/18"
                      : "border-border/90 bg-background text-foreground",
                  )}
                >
                  <EnvironmentMachineIcon
                    aria-hidden
                    kind={targetMachineKind}
                    className="size-3 shrink-0 opacity-85"
                  />
                  <span data-privacy="project" className="truncate">
                    {targetEnvLabel}
                  </span>
                </span>
              </span>
            ) : null}
            {selectedEntries.length > 0 || onAddProject !== undefined ? (
              <div className="flex items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2">
                  {selectedEntries.length > 0 ? (
                    <>
                      <span className="text-muted-foreground">
                        {gt`${plural(
                          { count: selectedEntries.length },
                          {
                            one: part`${{ count: selectedEntries.length }} selected`,
                            other: part`${{ count: selectedEntries.length }} selected`,
                          },
                        )}`}
                      </span>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => {
                          setUserModifiedSelection(false);
                          setUserClearedInitialSelection(true);
                          setSelectedKeys([]);
                        }}
                      >
                        <T>Clear selection</T>
                      </Button>
                    </>
                  ) : null}
                </div>
                {onAddProject !== undefined ? (
                  <Button type="button" size="xs" variant="ghost" onClick={onAddProject}>
                    <FolderPlusIcon aria-hidden className="size-3.5" />
                    <T>Add project</T>
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter className="sm:items-center">
          {multiRepoUnavailable ? (
            <p
              data-testid="repository-picker-multi-repo-unavailable"
              className="order-last text-2xs text-warning-foreground sm:order-first sm:mr-auto"
            >
              <T>Multi-repository workspaces are unavailable on the selected environment.</T>
            </p>
          ) : selectedEntries.length === 0 && !canConfirm && targetEnvId !== null ? (
            <p
              data-testid="repository-picker-scratch-unavailable"
              className="order-last text-2xs text-warning-foreground sm:order-first sm:mr-auto"
            >
              <T>Scratch threads are unavailable on the selected environment.</T>
            </p>
          ) : selectionTags.length > 0 ? (
            <div className="flex min-w-0 max-w-full items-center gap-2 sm:mr-auto">
              {selectionTags.length > 1 ? (
                <Select<TagId> value={selectionTag?.id ?? null} onValueChange={setChosenTagId}>
                  <SelectTrigger size="sm" className="max-w-32" aria-label={gt`Choose a tag`}>
                    <SelectValue>
                      {selectionTag ? `#${selectionTag.name}` : gt`Choose a tag`}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {selectionTags.map((tag) => (
                      <SelectItem key={tag.id} value={tag.id}>
                        #{tag.name}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : null}
              <label className="flex min-w-0 cursor-pointer items-center gap-2 text-xs">
                <Checkbox
                  checked={remember}
                  disabled={!selectionTag}
                  onCheckedChange={(checked) => {
                    if (selectionTag) setRememberOverride({ tagId: selectionTag.id, checked });
                  }}
                />
                <span className="min-w-0 truncate">
                  {selectionTags.length === 1 && selectionTag ? (
                    <T>
                      Remember last selection for{" "}
                      <Var>
                        <span className="font-medium">#{selectionTag.name}</span>
                      </Var>
                    </T>
                  ) : (
                    gt`Remember last selection`
                  )}
                </span>
              </label>
            </div>
          ) : null}
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            <T>Cancel</T>
          </Button>
          <Button type="button" disabled={!canConfirm} onClick={handleConfirm}>
            {selectedEntries.length === 0 ? (
              effectiveScratchTag ? (
                gt`Start in #${{ name: effectiveScratchTag.name }} (No repo)`
              ) : (
                gt`Start without repository`
              )
            ) : selectedEntries.length === 1 ? (
              mode === "draft" ? (
                <T>
                  Use{" "}
                  <Var>
                    <span data-privacy="project">{selectedEntries[0]!.displayName}</span>
                  </Var>
                </T>
              ) : (
                <T>
                  Start in{" "}
                  <Var>
                    <span data-privacy="project">{selectedEntries[0]!.displayName}</span>
                  </Var>
                </T>
              )
            ) : mode === "draft" ? (
              gt`${plural(
                { count: selectedEntries.length },
                {
                  one: part`Use ${{ count: selectedEntries.length }} repository`,
                  other: part`Use ${{ count: selectedEntries.length }} repositories`,
                },
              )}`
            ) : (
              gt`${plural(
                { count: selectedEntries.length },
                {
                  one: part`Start with ${{ count: selectedEntries.length }} repository`,
                  other: part`Start with ${{ count: selectedEntries.length }} repositories`,
                },
              )}`
            )}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
