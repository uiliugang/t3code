import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { RadioGroup as RadioGroupPrimitive } from "@base-ui/react/radio-group";
import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  computeCompatibleEnvironmentIds,
  derivePickerRepositories,
  orderPickerEnvironments,
  resolveInitialPickerEnvironmentScope,
  resolveNewThreadTagIntent,
  type PickerRepositoryEntry,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import type {
  EnvironmentId,
  EnvironmentMachineKind,
  ProjectId,
  ScopedProjectRef,
  TagId,
} from "@t3tools/contracts";
import { CheckIcon, FolderIcon, LayersIcon, SearchIcon } from "lucide-react";
import { useState } from "react";
import { T, Var, useGT, useMessages, plural, part } from "gt-react";

import { cn } from "~/lib/utils";
import { projectIconSwatchClassName } from "../projectIconColors";
import { useIsClientHostEnvironment } from "../state/clientHostEnvironment";
import { useEnvironmentMachines, useEnvironments } from "../state/environments";
import { useProjects } from "../state/entities";
import { useScratchProject } from "../hooks/useScratchProject";
import { localEnvironmentIdAtom } from "../state/primaryEnvironment";
import { useMergedTagRegistry } from "../state/tags";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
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

export interface RepositoryScopePickerSelection {
  readonly projectRef: ScopedProjectRef;
  readonly selectedProjectIds: ReadonlyArray<ProjectId> | null;
  readonly initialScratchTagIds: ReadonlyArray<TagId> | null;
}

export interface RepositoryScopePickerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly initialTagFilter?: TagId | null;
  readonly initialEnvironmentScope?: EnvironmentId | "all" | null;
  readonly excludedEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly currentEnvironmentId?: EnvironmentId | null;
  readonly projects?: ReadonlyArray<EnvironmentProject>;
  readonly environmentLabelsById?: ReadonlyMap<EnvironmentId, string>;
  readonly environmentMachinesById?: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly tagRegistry?: MergedTagRegistry;
  readonly onConfirm: (selection: RepositoryScopePickerSelection) => void;
}

const MAX_INLINE_ENV_BADGES = 2;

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
  initialTagFilter = null,
  initialEnvironmentScope,
  excludedEnvironmentIds,
  currentEnvironmentId: currentEnvironmentIdProp,
  projects: projectsProp,
  environmentLabelsById: environmentLabelsProp,
  environmentMachinesById: environmentMachinesProp,
  tagRegistry: tagRegistryProp,
  onConfirm,
}: RepositoryScopePickerProps) {
  const gt = useGT();
  const m = useMessages();
  const contextProjects = useProjects();
  const { environments } = useEnvironments();
  const contextMachinesById = useEnvironmentMachines();
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const localEnvironmentIsClientHost = useIsClientHostEnvironment(localEnvironmentId);
  const { openScratchProject, scratchWorkspaceRootFor } = useScratchProject();
  const contextTagRegistry = useMergedTagRegistry();
  const tagRegistry = tagRegistryProp ?? contextTagRegistry;

  const projects = projectsProp ?? contextProjects;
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
    preferredEnvironmentId,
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
  const resolvedInitialScope = resolveInitialPickerEnvironmentScope({
    explicitScope: effectiveInitialEnvironmentScope,
    preferredEnvironmentId,
    availableEnvironmentIds: visibleEnvironmentIds,
  });

  const [environmentScope, setEnvironmentScope] = useState<EnvironmentId | "all">(
    resolvedInitialScope,
  );
  const [userChangedEnvironmentScope, setUserChangedEnvironmentScope] = useState(false);
  const [ignoreExcludedEnvironments, setIgnoreExcludedEnvironments] = useState(false);
  const [activeTagFilter, setActiveTagFilter] = useState<TagId | null>(initialTagFilter);
  const [showAllRepositories, setShowAllRepositories] = useState(initialTagFilter === null);
  const [selectedKeys, setSelectedKeys] = useState<ReadonlyArray<string>>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [lastOpenKey, setLastOpenKey] = useState<string | null>(null);

  const openKey = open ? (initialTagFilter ?? "__all__") : null;
  if (openKey !== lastOpenKey) {
    setLastOpenKey(openKey);
    if (open) {
      setEnvironmentScope(resolvedInitialScope);
      setUserChangedEnvironmentScope(false);
      setIgnoreExcludedEnvironments(false);
      setActiveTagFilter(initialTagFilter);
      setShowAllRepositories(initialTagFilter === null);
      setSelectedKeys([]);
      setSearchQuery("");
    }
  } else if (
    open &&
    !userChangedEnvironmentScope &&
    selectedKeys.length === 0 &&
    searchQuery === "" &&
    environmentScope !== resolvedInitialScope
  ) {
    setEnvironmentScope(resolvedInitialScope);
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
    resolveMessage: m,
  });

  const entries = derivePickerRepositories({
    projects: scopedProjects,
    tagRegistry,
    environmentLabelsById,
    environmentScope,
    preferredEnvironmentId: activePreferredEnvironmentId,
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

  const fallbackEnvironmentIds = isFilteringExcludedEnvironments
    ? visibleEnvironmentIds
    : orderedEnvironmentIds.length > 0
      ? orderedEnvironmentIds
      : [...new Set(scopedProjects.map((project) => project.environmentId))];

  const targetEnvId = resolveTargetEnvironmentId({
    environmentScope,
    compatibleEnvIds,
    preferredEnvironmentId: activePreferredEnvironmentId,
    fallbackEnvironmentIds,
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
        const opened = await openScratchProject(targetEnvId).finally(() => {
          setCreatingScratch(false);
        });
        if (opened === null) return;
        onConfirm({
          projectRef: scopeProjectRef(opened.environmentId, opened.id),
          selectedProjectIds: null,
          initialScratchTagIds: intent.initialScratchTagIds,
        });
        onOpenChange(false);
        return;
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

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {activeTag ? gt`New thread in #${{ name: activeTag.name }}` : gt`New thread`}
          </DialogTitle>
          <DialogDescription>
            {activeTag
              ? gt`Select repositories, or start without one to pre-fill #${{ name: activeTag.name }}.`
              : gt`Select 0, 1, or multiple repositories to start a thread.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            {orderedEnvironments.length > 1 ? (
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-muted-foreground">
                    <T>Environment</T>
                  </span>
                  {scopeIsRemote ? (
                    <span
                      data-testid="repository-picker-remote-indicator"
                      className="inline-flex items-center gap-1.5 font-medium text-info-foreground"
                    >
                      <span aria-hidden className="size-1.5 rounded-full bg-info" />
                      <T>Remote environment</T>
                    </span>
                  ) : isFilteringExcludedEnvironments ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => handleEnvironmentChange("all")}
                    >
                      <T>Show all environments</T>
                    </Button>
                  ) : environmentScope === "all" && currentEnvironmentId !== null ? (
                    <span className="text-muted-foreground">
                      <T>Current machine first</T>
                    </span>
                  ) : currentEnvironmentId !== null && environmentScope === currentEnvironmentId ? (
                    <span className="text-muted-foreground">
                      <T>Current machine</T>
                    </span>
                  ) : null}
                </div>
                <RadioGroupPrimitive
                  aria-label={gt`Environment filter`}
                  value={environmentScope}
                  onValueChange={(value) => {
                    if (typeof value === "string") {
                      handleEnvironmentChange(value === "all" ? "all" : (value as EnvironmentId));
                    }
                  }}
                  className="flex flex-row flex-wrap items-center gap-2"
                >
                  {orderedEnvironments.map((environment) => {
                    const selected = environmentScope === environment.environmentId;
                    const isCurrent =
                      currentEnvironmentId !== null &&
                      environment.environmentId === currentEnvironmentId;
                    const isRemote =
                      currentEnvironmentId !== null &&
                      environment.environmentId !== currentEnvironmentId;
                    const machineKind =
                      environmentMachinesById.get(environment.environmentId) ?? "server";
                    return (
                      <RadioPrimitive.Root
                        key={environment.environmentId}
                        value={environment.environmentId}
                        data-testid="repository-picker-env-option"
                        data-environment-id={environment.environmentId}
                        className={cn(
                          "inline-flex min-h-8 max-w-full cursor-pointer items-center gap-1.5 rounded-lg border px-3 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                          selected
                            ? isRemote
                              ? "border-info/50 bg-info/14 text-info-foreground dark:border-info/55 dark:bg-info/22"
                              : "border-foreground/15 bg-foreground text-background"
                            : "border-border/80 bg-background/70 text-foreground/85 hover:border-border hover:bg-accent hover:text-foreground",
                        )}
                      >
                        <EnvironmentMachineIcon
                          aria-hidden
                          kind={machineKind}
                          className="size-3.5 shrink-0 opacity-85"
                        />
                        <span data-privacy="project" className="max-w-36 truncate">
                          {environment.label}
                        </span>
                        {isCurrent ? (
                          <span
                            className={cn(
                              "rounded px-1.5 py-0.5 text-3xs font-medium leading-none",
                              selected
                                ? "bg-background/18 text-background"
                                : "bg-muted text-muted-foreground",
                            )}
                          >
                            {gt({ context: "current machine badge" })`This machine`}
                          </span>
                        ) : null}
                        {isRemote && selected ? (
                          <span className="rounded bg-info/18 px-1.5 py-0.5 text-3xs font-medium leading-none text-info-foreground dark:bg-info/25">
                            {gt({ context: "remote machine badge" })`Remote`}
                          </span>
                        ) : null}
                      </RadioPrimitive.Root>
                    );
                  })}
                  <RadioPrimitive.Root
                    value="all"
                    data-testid="repository-picker-env-option"
                    data-environment-id="all"
                    onClick={() => {
                      if (isFilteringExcludedEnvironments) {
                        handleEnvironmentChange("all");
                      }
                    }}
                    className={cn(
                      "inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-lg border px-3 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      environmentScope === "all"
                        ? "border-foreground/15 bg-foreground text-background"
                        : "border-border/80 bg-background/70 text-foreground/85 hover:border-border hover:bg-accent hover:text-foreground",
                    )}
                  >
                    <LayersIcon aria-hidden className="size-3.5 shrink-0 opacity-85" />
                    <span>{gt`All environments`}</span>
                  </RadioPrimitive.Root>
                </RadioGroupPrimitive>
              </div>
            ) : null}

            <div className="flex flex-col gap-3">
              <InputGroup className="min-w-0">
                <InputGroupAddon align="inline-start">
                  <SearchIcon aria-hidden className="size-4 text-muted-foreground" />
                </InputGroupAddon>
                <InputGroupInput
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.currentTarget.value)}
                  placeholder={gt`Search repositories…`}
                  aria-label={gt`Search repositories`}
                />
              </InputGroup>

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
            </div>

            <div
              className="max-h-72 space-y-1 overflow-y-auto rounded-xl border border-border/75 bg-muted/20 p-1.5"
              role="listbox"
              aria-multiselectable="true"
              aria-label={gt`Repositories`}
            >
              {entries.length === 0 ? (
                <div className="flex flex-col items-center gap-2.5 py-8 text-center">
                  <p className="text-xs text-muted-foreground">
                    {scopeEnvLabel !== null ? (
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
                    {initialTagFilter !== null && !showAllRepositories ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => setShowAllRepositories(true)}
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
                                  className="inline-flex items-center gap-1 rounded-md bg-muted/90 px-1.5 py-0.5 text-2xs text-muted-foreground"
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
          </div>
        </DialogPanel>
        <DialogFooter className="sm:items-center">
          {selectedEntries.length === 0 && !canConfirm && targetEnvId !== null ? (
            <p
              data-testid="repository-picker-scratch-unavailable"
              className="order-last text-2xs text-warning-foreground sm:order-first sm:mr-auto"
            >
              <T>Scratch threads are unavailable on the selected environment.</T>
            </p>
          ) : targetEnvLabel !== null && orderedEnvironments.length > 1 ? (
            <span
              data-testid="repository-picker-target-environment"
              className="order-last inline-flex items-center gap-1.5 text-xs text-muted-foreground sm:order-first sm:mr-auto"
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
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            <T>Cancel</T>
          </Button>
          <Button type="button" disabled={!canConfirm} onClick={handleConfirm}>
            {selectedEntries.length === 0 ? (
              activeTag ? (
                gt`Start in #${{ name: activeTag.name }} (No repo)`
              ) : (
                gt`Start without repository`
              )
            ) : selectedEntries.length === 1 ? (
              <T>
                Start in{" "}
                <Var>
                  <span data-privacy="project">{selectedEntries[0]!.displayName}</span>
                </Var>
              </T>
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
