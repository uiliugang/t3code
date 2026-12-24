import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  computeCompatibleEnvironmentIds,
  derivePickerRepositories,
  resolveNewThreadTagIntent,
  type PickerRepositoryEntry,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ProjectId, ScopedProjectRef, TagId } from "@t3tools/contracts";
import { CheckIcon, FolderIcon, SearchIcon } from "lucide-react";
import { useState } from "react";
import { T, useGT, useMessages, plural, part } from "gt-react";

import { cn } from "~/lib/utils";
import { projectIconSwatchClassName } from "../projectIconColors";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { useProjects } from "../state/entities";
import { useScratchProject } from "../hooks/useScratchProject";
import { useMergedTagRegistry } from "../state/tags";
import type { MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import { Button } from "./ui/button";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";

export interface RepositoryScopePickerSelection {
  readonly projectRef: ScopedProjectRef;
  readonly selectedProjectIds: ReadonlyArray<ProjectId> | null;
  readonly initialScratchTagIds: ReadonlyArray<TagId> | null;
}

export interface RepositoryScopePickerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly initialTagFilter?: TagId | null;
  readonly initialEnvironmentScope?: EnvironmentId | "all";
  readonly projects?: ReadonlyArray<EnvironmentProject>;
  readonly environmentLabelsById?: ReadonlyMap<EnvironmentId, string>;
  readonly tagRegistry?: MergedTagRegistry;
  readonly onConfirm: (selection: RepositoryScopePickerSelection) => void;
}

function resolveTargetEnvironmentId(input: {
  readonly environmentScope: EnvironmentId | "all";
  readonly compatibleEnvIds: ReadonlySet<EnvironmentId> | null;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly fallbackEnvironmentIds: ReadonlyArray<EnvironmentId>;
}): EnvironmentId | null {
  if (input.environmentScope !== "all") return input.environmentScope;
  if (input.compatibleEnvIds !== null && input.compatibleEnvIds.size > 0) {
    if (
      input.primaryEnvironmentId !== null &&
      input.compatibleEnvIds.has(input.primaryEnvironmentId)
    ) {
      return input.primaryEnvironmentId;
    }
    return [...input.compatibleEnvIds][0] ?? null;
  }
  if (
    input.primaryEnvironmentId !== null &&
    input.fallbackEnvironmentIds.includes(input.primaryEnvironmentId)
  ) {
    return input.primaryEnvironmentId;
  }
  return input.fallbackEnvironmentIds[0] ?? null;
}

export function RepositoryScopePicker({
  open,
  onOpenChange,
  initialTagFilter = null,
  initialEnvironmentScope = "all",
  projects: projectsProp,
  environmentLabelsById: environmentLabelsProp,
  tagRegistry: tagRegistryProp,
  onConfirm,
}: RepositoryScopePickerProps) {
  const gt = useGT();
  const m = useMessages();
  const contextProjects = useProjects();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { openScratchProject, scratchWorkspaceRootFor } = useScratchProject();
  const contextTagRegistry = useMergedTagRegistry();
  const tagRegistry = tagRegistryProp ?? contextTagRegistry;

  const projects = projectsProp ?? contextProjects;
  const environmentLabelsById =
    environmentLabelsProp ??
    new Map<EnvironmentId, string>(
      environments.map((environment) => [environment.environmentId, environment.label]),
    );
  const environmentIds =
    environmentLabelsProp !== undefined
      ? [...environmentLabelsProp.keys()]
      : environments.map((environment) => environment.environmentId);

  const [environmentScope, setEnvironmentScope] = useState<EnvironmentId | "all">(
    initialEnvironmentScope,
  );
  const [activeTagFilter, setActiveTagFilter] = useState<TagId | null>(initialTagFilter);
  const [showAllRepositories, setShowAllRepositories] = useState(initialTagFilter === null);
  const [selectedKeys, setSelectedKeys] = useState<ReadonlyArray<string>>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [lastOpenKey, setLastOpenKey] = useState<string | null>(null);

  const openKey = open ? `${initialTagFilter ?? "__all__"}:${initialEnvironmentScope}` : null;
  if (openKey !== lastOpenKey) {
    setLastOpenKey(openKey);
    if (open) {
      setEnvironmentScope(initialEnvironmentScope);
      setActiveTagFilter(initialTagFilter);
      setShowAllRepositories(initialTagFilter === null);
      setSelectedKeys([]);
      setSearchQuery("");
    }
  }

  const allEntries = derivePickerRepositories({
    projects,
    tagRegistry,
    environmentLabelsById,
    environmentScope,
    tagFilter: null,
    showAllRepositories: true,
    selectedKeys,
    resolveMessage: m,
  });

  const entries = derivePickerRepositories({
    projects,
    tagRegistry,
    environmentLabelsById,
    environmentScope,
    tagFilter: activeTagFilter,
    showAllRepositories,
    selectedKeys,
    searchQuery,
    resolveMessage: m,
  });

  const selectedEntries = allEntries.filter((entry) => selectedKeys.includes(entry.key));
  const compatibleEnvIds =
    environmentScope === "all" ? computeCompatibleEnvironmentIds(allEntries, selectedKeys) : null;
  const activeTag =
    initialTagFilter !== null ? (tagRegistry.activeTagsById.get(initialTagFilter) ?? null) : null;

  const toggleEntry = (entry: PickerRepositoryEntry<EnvironmentProject>) => {
    if (entry.disabledByEnvironmentIntersection && !entry.selected) return;
    setSelectedKeys((current) =>
      current.includes(entry.key)
        ? current.filter((key) => key !== entry.key)
        : [...current, entry.key],
    );
  };

  const targetEnvId = resolveTargetEnvironmentId({
    environmentScope,
    compatibleEnvIds,
    primaryEnvironmentId,
    fallbackEnvironmentIds:
      environmentIds.length > 0
        ? environmentIds
        : [...new Set(projects.map((project) => project.environmentId))],
  });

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

  const canConfirm =
    !creatingScratch &&
    (selectedEntries.length === 0
      ? scratchProject !== null || canLazyOpenScratch
      : targetEnvId !== null);

  const handleConfirm = async () => {
    const intent = resolveNewThreadTagIntent({
      initialTagFilter,
      selectedRepoCount: selectedEntries.length,
    });

    if (selectedEntries.length === 0) {
      let resolvedScratch = scratchProject;
      if (resolvedScratch === null) {
        if (targetEnvId === null || creatingScratch) return;
        setCreatingScratch(true);
        try {
          const opened = await openScratchProject(targetEnvId);
          if (opened === null) return;
          onConfirm({
            projectRef: scopeProjectRef(opened.environmentId, opened.id),
            selectedProjectIds: null,
            initialScratchTagIds: intent.initialScratchTagIds,
          });
          onOpenChange(false);
          return;
        } finally {
          setCreatingScratch(false);
        }
      }
      onConfirm({
        projectRef: scopeProjectRef(resolvedScratch.environmentId, resolvedScratch.id),
        selectedProjectIds: null,
        initialScratchTagIds: intent.initialScratchTagIds,
      });
      onOpenChange(false);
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

    onConfirm({
      projectRef: scopeProjectRef(firstProject.environmentId, firstProject.id),
      selectedProjectIds:
        chosenProjects.length >= 2 ? chosenProjects.map((project) => project.id) : null,
      initialScratchTagIds: intent.initialScratchTagIds,
    });
    onOpenChange(false);
  };

  const handleEnvironmentChange = (value: string | null) => {
    if (value === null) return;
    const nextScope = value === "all" ? "all" : (value as EnvironmentId);
    setEnvironmentScope(nextScope);
    if (nextScope !== "all") {
      const validKeys = new Set(
        derivePickerRepositories({
          projects,
          tagRegistry,
          environmentLabelsById,
          environmentScope: nextScope,
          showAllRepositories: true,
          resolveMessage: m,
        }).map((entry) => entry.key),
      );
      setSelectedKeys((current) => current.filter((key) => validKeys.has(key)));
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {activeTag ? gt`New thread in #${{ name: activeTag.name }}` : gt`New thread`}
          </DialogTitle>
          <DialogDescription>
            {activeTag
              ? gt`Select 1 or more repositories, or start with 0 repositories to pre-fill #${{ name: activeTag.name }}. Selecting repositories derives tags from them.`
              : gt`Select 0, 1, or multiple single repositories. Combined legacy projects are hidden.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2">
              <InputGroup className="min-w-0 flex-1">
                <InputGroupAddon align="inline-start">
                  <SearchIcon aria-hidden className="size-3.5 text-muted-foreground" />
                </InputGroupAddon>
                <InputGroupInput
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.currentTarget.value)}
                  placeholder={gt`Search repositories…`}
                  aria-label={gt`Search repositories`}
                />
              </InputGroup>
              {environmentIds.length > 1 ? (
                <Select<string> value={environmentScope} onValueChange={handleEnvironmentChange}>
                  <SelectTrigger
                    size="sm"
                    className="w-40 shrink-0"
                    aria-label={gt`Environment filter`}
                  >
                    <SelectValue>
                      {environmentScope === "all"
                        ? gt`All environments`
                        : (environmentLabelsById.get(environmentScope) ?? environmentScope)}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    <SelectItem value="all">{gt`All environments`}</SelectItem>
                    {environmentIds.map((envId) => (
                      <SelectItem key={envId} value={envId}>
                        {environmentLabelsById.get(envId) ?? envId}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : null}
            </div>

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
            ) : tagRegistry.tags.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant={activeTagFilter === null ? "secondary" : "ghost"}
                  onClick={() => {
                    setActiveTagFilter(null);
                    setShowAllRepositories(true);
                  }}
                >
                  <T>All</T>
                </Button>
                {tagRegistry.tags.map((tag) => (
                  <Button
                    key={tag.id}
                    type="button"
                    size="xs"
                    variant={activeTagFilter === tag.id ? "secondary" : "ghost"}
                    onClick={() => {
                      setActiveTagFilter(tag.id);
                      setShowAllRepositories(false);
                    }}
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "size-2 shrink-0 rounded-full",
                        projectIconSwatchClassName(tag.color),
                      )}
                    />
                    #{tag.name}
                  </Button>
                ))}
              </div>
            ) : null}

            <div
              className="max-h-72 overflow-y-auto rounded-md border border-border p-1"
              role="listbox"
              aria-multiselectable="true"
              aria-label={gt`Repositories`}
            >
              {entries.length === 0 ? (
                <p className="py-6 text-center text-xs text-muted-foreground">
                  <T>No matching repositories.</T>
                </p>
              ) : (
                entries.map((entry) => {
                  const envNames = entry.availableEnvironmentIds
                    .map((envId) => environmentLabelsById.get(envId) ?? envId)
                    .join(", ");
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
                        "flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left text-sm transition-colors",
                        entry.disabledByEnvironmentIntersection
                          ? "cursor-not-allowed opacity-50"
                          : "cursor-pointer hover:bg-accent",
                        entry.selected && "bg-accent",
                      )}
                    >
                      <FolderIcon
                        aria-hidden
                        className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className="truncate font-medium">{entry.displayName}</span>
                          {entry.disambiguator ? (
                            <span className="shrink-0 text-xs text-muted-foreground">
                              · {entry.disambiguator}
                            </span>
                          ) : null}
                        </span>
                        <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                          <span>{envNames}</span>
                          {entry.tagIds.map((tagId) => {
                            const tag = tagRegistry.activeTagsById.get(tagId);
                            if (!tag) return null;
                            return (
                              <span
                                key={tagId}
                                className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-2xs"
                              >
                                <span
                                  aria-hidden
                                  className={cn(
                                    "size-1.5 rounded-full",
                                    projectIconSwatchClassName(tag.color),
                                  )}
                                />
                                #{tag.name}
                              </span>
                            );
                          })}
                        </span>
                        {entry.disabledByEnvironmentIntersection && entry.disabledReason ? (
                          <span
                            data-testid="repository-picker-disabled-reason"
                            className="mt-0.5 block text-2xs text-warning"
                          >
                            {entry.disabledReason}
                          </span>
                        ) : null}
                      </span>
                      {entry.selected ? (
                        <CheckIcon className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
                      ) : null}
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </DialogPanel>
        <DialogFooter className="flex-wrap items-center">
          {selectedEntries.length === 0 && !canConfirm && targetEnvId !== null ? (
            <p
              data-testid="repository-picker-scratch-unavailable"
              className="mr-auto text-2xs text-warning"
            >
              <T>Scratch threads are unavailable on the selected environment.</T>
            </p>
          ) : null}
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            <T>Cancel</T>
          </Button>
          <Button type="button" disabled={!canConfirm} onClick={handleConfirm}>
            {selectedEntries.length === 0
              ? activeTag
                ? gt`Start in #${{ name: activeTag.name }} (No repo)`
                : gt`Start without repository`
              : selectedEntries.length === 1
                ? gt`Start in ${{ name: selectedEntries[0]!.displayName }}`
                : gt`${plural(
                    { count: selectedEntries.length },
                    {
                      one: part`Start with ${{ count: selectedEntries.length }} repository`,
                      other: part`Start with ${{ count: selectedEntries.length }} repositories`,
                    },
                  )}`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
