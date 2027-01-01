import { useStableCallback } from "../../lib/useStableCallback";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  buildRootsFromSelectedProjects,
  workspaceCreateInput,
} from "@t3tools/client-runtime/operations/create-workspace";
import {
  computeCompatibleEnvironmentIds,
  derivePickerRepositories,
  orderPickerEnvironments,
  type PickerRepositoryEntry,
  type RepositoryUsageLookup,
  resolveInitialPickerEnvironmentScope,
  resolveNewThreadTagIntent,
  resolveTagPickerPreferences,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  buildTagSelectionUpdate,
  getSelectionTags,
  resolveActiveCanonicalTagFilter,
  type MergedTagRegistry,
} from "@t3tools/client-runtime/state/tags";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  type EnvironmentId,
  type EnvironmentMachineKind,
  MAX_TAG_DRAFT_SCOPE_REPOSITORIES,
  ProjectId,
  type TagId,
} from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, ScrollView, type TextInputInstance, View } from "react-native";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { SearchField } from "../../components/ui/SearchField";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { cn } from "../../lib/cn";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { useRepositoryUsage, waitForProject } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { tagEnvironment } from "../../state/tags";
import { useAtomCommand } from "../../state/use-atom-command";
import { TagGlyph, tagColorBadgeBackgroundClassName } from "./TagGlyph";

export interface RepositoryScopePickerEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly machineKind?: EnvironmentMachineKind;
}

export interface PickerSubmissionResult {
  readonly kind: "scratch" | "single-repo" | "multi-repo";
  readonly environmentId: EnvironmentId;
  readonly project: EnvironmentProject;
  readonly initialScratchTagIds: ReadonlyArray<TagId> | null;
}

export function resolvePickerTargetEnvironmentId(input: {
  readonly selectedEntries: ReadonlyArray<PickerRepositoryEntry<EnvironmentProject>>;
  readonly environmentScope: EnvironmentId | "all";
  readonly preferredEnvironmentId: EnvironmentId | null;
  readonly environments: ReadonlyArray<RepositoryScopePickerEnvironment>;
}): EnvironmentId | null {
  const connectedIds = new Set(
    input.environments.filter((env) => env.connected).map((env) => env.environmentId),
  );
  if (input.environmentScope !== "all" && !connectedIds.has(input.environmentScope)) return null;
  if (input.selectedEntries.length === 0) {
    if (input.environmentScope !== "all") {
      return input.environmentScope;
    }
    if (input.preferredEnvironmentId !== null && connectedIds.has(input.preferredEnvironmentId)) {
      return input.preferredEnvironmentId;
    }
    return input.environments.find((env) => env.connected)?.environmentId ?? null;
  }

  const intersection = computeCompatibleEnvironmentIds(
    input.selectedEntries,
    input.selectedEntries.map((entry) => entry.key),
  );
  if (intersection === null || intersection.size === 0) return null;
  if (input.environmentScope !== "all") {
    return intersection.has(input.environmentScope) ? input.environmentScope : null;
  }
  if (
    input.preferredEnvironmentId !== null &&
    intersection.has(input.preferredEnvironmentId) &&
    connectedIds.has(input.preferredEnvironmentId)
  ) {
    return input.preferredEnvironmentId;
  }
  for (const env of input.environments) {
    if (env.connected && intersection.has(env.environmentId)) {
      return env.environmentId;
    }
  }
  for (const env of input.environments) {
    if (intersection.has(env.environmentId)) {
      return env.environmentId;
    }
  }
  return Array.from(intersection)[0] ?? null;
}

export function RepositoryScopePickerSheet(props: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly repositoryUsage?: RepositoryUsageLookup;
  readonly tagRegistry: MergedTagRegistry;
  readonly environments: ReadonlyArray<RepositoryScopePickerEnvironment>;
  readonly initialTagFilter: TagId | null;
  readonly initialSelectedKeys?: ReadonlyArray<string>;
  readonly initialEnvironmentId?: EnvironmentId | null;
  readonly initialEnvironmentScope?: EnvironmentId | "all" | null;
  readonly onClose: () => void;
  readonly onResolved: (result: PickerSubmissionResult) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const contextRepositoryUsage = useRepositoryUsage(props.repositoryUsage === undefined);
  const repositoryUsage = props.repositoryUsage ?? contextRepositoryUsage;
  const preferredEnvironmentId = props.initialEnvironmentId ?? null;
  const orderedEnvironments = orderPickerEnvironments(props.environments, preferredEnvironmentId);
  const environmentLabelsById = new Map(
    orderedEnvironments.map((env) => [env.environmentId, env.label] as const),
  );
  const availableEnvironmentIds = orderedEnvironments.map((env) => env.environmentId);
  const connectedEnvironmentIds = new Set(
    orderedEnvironments.filter((env) => env.connected).map((env) => env.environmentId),
  );
  const baseInitialScope = resolveInitialPickerEnvironmentScope({
    explicitScope: props.initialEnvironmentScope ?? props.initialEnvironmentId,
    preferredEnvironmentId,
    availableEnvironmentIds,
  });
  const initialSelectedKeysProp = props.initialSelectedKeys ?? [];
  const initialTagPreferences =
    props.initialTagFilter !== null
      ? resolveTagPickerPreferences({
          tagId: props.initialTagFilter,
          projects: props.projects,
          tagRegistry: props.tagRegistry,
          environmentLabelsById,
          explicitEnvironmentScope: props.initialEnvironmentScope ?? props.initialEnvironmentId,
          defaultEnvironmentScope: baseInitialScope,
          defaultPreferredEnvironmentId: preferredEnvironmentId,
          availableEnvironmentIds,
          connectedEnvironmentIds,
          resolveMessage: m,
        })
      : null;
  const resolvedInitialSelectedKeys: ReadonlyArray<string> =
    initialSelectedKeysProp.length > 0
      ? initialSelectedKeysProp
      : (initialTagPreferences?.selectedKeys ?? []);
  const resolvedInitialScope: EnvironmentId | "all" = (() => {
    const candidateScope = initialTagPreferences?.environmentScope ?? baseInitialScope;
    if (
      candidateScope === "all" ||
      props.initialEnvironmentScope != null ||
      resolvedInitialSelectedKeys.length === 0
    ) {
      return candidateScope;
    }
    const candidateKeys = new Set(
      derivePickerRepositories({
        projects: props.projects,
        tagRegistry: props.tagRegistry,
        environmentLabelsById,
        environmentScope: candidateScope,
        preferredEnvironmentId,
        tagFilter: null,
        showAllRepositories: true,
        resolveMessage: m,
      }).map((entry) => entry.key),
    );
    return resolvedInitialSelectedKeys.some((key) => !candidateKeys.has(key))
      ? "all"
      : candidateScope;
  })();
  const [environmentScope, setEnvironmentScope] = useState<EnvironmentId | "all">(
    () => resolvedInitialScope,
  );
  const [userChangedEnvironmentScope, setUserChangedEnvironmentScope] = useState(false);
  const [userModifiedSelection, setUserModifiedSelection] = useState(false);
  const [activeTagFilter, setActiveTagFilter] = useState<TagId | null>(props.initialTagFilter);
  const [chosenTagId, setChosenTagId] = useState<TagId | null>(null);
  const [rememberOverride, setRememberOverride] = useState<{
    readonly tagId: TagId;
    readonly remember: boolean;
  } | null>(null);
  const [showAllRepositories, setShowAllRepositories] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<ReadonlyArray<string>>(
    () => resolvedInitialSelectedKeys,
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const searchInputRef = useRef<TextInputInstance>(null);
  const groupAttempts = useRef(new Map<string, { projectId: ProjectId; commandId: CommandId }>());

  const updateTag = useAtomCommand(tagEnvironment.updateTag, { reportFailure: false });
  const readTagRegistry = useStableCallback(() => props.tagRegistry);
  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });

  const environmentMachineById = new Map(
    orderedEnvironments.map((env) => [env.environmentId, env.machineKind ?? "server"] as const),
  );

  // Compute full catalog entries (ignoring tag/search filters) so selectedKeys always resolve.
  const allEligibleEntries = derivePickerRepositories({
    projects: props.projects,
    tagRegistry: props.tagRegistry,
    environmentLabelsById,
    environmentScope,
    preferredEnvironmentId,
    tagFilter: null,
    showAllRepositories: true,
    selectedKeys,
    searchQuery: "",
    repositoryUsage,
    resolveMessage: m,
  });

  const visibleEntries = derivePickerRepositories({
    projects: props.projects,
    tagRegistry: props.tagRegistry,
    environmentLabelsById,
    environmentScope,
    preferredEnvironmentId,
    tagFilter: activeTagFilter,
    showAllRepositories,
    selectedKeys,
    searchQuery,
    repositoryUsage,
    resolveMessage: m,
  });

  const selectedEntries = allEligibleEntries.filter((entry) => selectedKeys.includes(entry.key));
  const activeTagId = resolveActiveCanonicalTagFilter(activeTagFilter, props.tagRegistry);
  const activeTag =
    activeTagId === null ? null : (props.tagRegistry.activeTagsById.get(activeTagId) ?? null);
  const initialTag = props.initialTagFilter === null ? null : activeTag;

  const environmentSupportsMultiRepo = (envId: EnvironmentId): boolean => {
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(envId));
    if (config != null && config.environment.capabilities.multiRepositoryWorkspaces !== true) {
      return false;
    }
    return readEnvironmentScope(envId, AuthOrchestrationOperateScope);
  };

  const compatibleEnvIds =
    environmentScope === "all"
      ? computeCompatibleEnvironmentIds(allEligibleEntries, selectedKeys)
      : null;
  const canAddSecondRepo =
    environmentScope !== "all"
      ? environmentSupportsMultiRepo(environmentScope)
      : compatibleEnvIds !== null && compatibleEnvIds.size > 0
        ? Array.from(compatibleEnvIds).some(environmentSupportsMultiRepo)
        : orderedEnvironments.some(
            (env) => env.connected && environmentSupportsMultiRepo(env.environmentId),
          );

  const multiRepoEnvironments =
    selectedEntries.length >= 2
      ? orderedEnvironments.filter((env) => environmentSupportsMultiRepo(env.environmentId))
      : orderedEnvironments;
  const resolvedTargetEnvironmentId = resolvePickerTargetEnvironmentId({
    selectedEntries,
    environmentScope,
    preferredEnvironmentId: props.initialEnvironmentId ?? null,
    environments: multiRepoEnvironments.length > 0 ? multiRepoEnvironments : orderedEnvironments,
  });
  const resolvedTargetServerConfig =
    resolvedTargetEnvironmentId === null
      ? undefined
      : appAtomRegistry.get(serverEnvironment.configValueAtom(resolvedTargetEnvironmentId));
  const targetSupportsRepositoryTags =
    resolvedTargetServerConfig == null
      ? true
      : resolvedTargetServerConfig.environment.capabilities.repositoryTags === true;
  const effectiveScratchTag = targetSupportsRepositoryTags ? activeTag : null;

  const selectionTags =
    targetSupportsRepositoryTags &&
    resolvedTargetEnvironmentId !== null &&
    readEnvironmentScope(resolvedTargetEnvironmentId, AuthOrchestrationOperateScope)
      ? getSelectionTags(props.tagRegistry, activeTagId, selectedEntries)
      : [];
  const selectionTag =
    selectionTags.length === 1
      ? selectionTags[0]
      : selectionTags.find((tag) => tag.id === chosenTagId);
  const remember =
    rememberOverride && rememberOverride.tagId === selectionTag?.id
      ? rememberOverride.remember
      : selectionTag?.draftScopeDefault?.rememberLastSelection === true;
  const showTarget =
    environmentScope === "all" &&
    orderedEnvironments.length > 1 &&
    resolvedTargetEnvironmentId !== null;

  const toggleEntry = (entry: PickerRepositoryEntry<EnvironmentProject>) => {
    if (submitting || entry.disabledByEnvironmentIntersection) return;
    setError(null);
    setUserModifiedSelection(true);
    setSelectedKeys((current) => {
      if (current.includes(entry.key)) {
        return current.filter((key) => key !== entry.key);
      }
      if (current.length >= 1 && !canAddSecondRepo) {
        return [entry.key];
      }
      if (current.length >= MAX_TAG_DRAFT_SCOPE_REPOSITORIES) {
        return current;
      }
      return [...current, entry.key];
    });
  };

  const handleSelectTagFilter = (nextTagId: TagId | null) => {
    setError(null);
    setActiveTagFilter(nextTagId);
    setChosenTagId(null);
    setRememberOverride(null);
    const keepSelection = userModifiedSelection && selectedKeys.length > 0;
    const keepEnvironmentScope = userChangedEnvironmentScope || keepSelection;
    if (nextTagId === null) {
      if (!keepSelection) {
        setSelectedKeys([]);
      }
      if (!keepEnvironmentScope) {
        setEnvironmentScope(baseInitialScope);
      }
      return;
    }
    const prefs = resolveTagPickerPreferences({
      tagId: nextTagId,
      projects: props.projects,
      tagRegistry: props.tagRegistry,
      environmentLabelsById,
      explicitEnvironmentScope: keepEnvironmentScope
        ? environmentScope
        : (props.initialEnvironmentScope ?? props.initialEnvironmentId),
      defaultEnvironmentScope: baseInitialScope,
      defaultPreferredEnvironmentId: preferredEnvironmentId,
      availableEnvironmentIds,
      connectedEnvironmentIds,
      resolveMessage: m,
    });
    if (!keepEnvironmentScope) {
      setEnvironmentScope(prefs.environmentScope);
    }
    if (!keepSelection) {
      setSelectedKeys(prefs.selectedKeys);
    }
  };

  const handleConfirm = async () => {
    if (submitting) return;
    const targetEnvironmentId = resolvedTargetEnvironmentId;
    if (targetEnvironmentId === null) {
      setError(gt`No connected environment is compatible with the selected repositories.`);
      return;
    }

    const { initialScratchTagIds } = resolveNewThreadTagIntent({
      initialTagFilter: effectiveScratchTag?.id ?? null,
      selectedRepoCount: selectedEntries.length,
    });

    setSubmitting(true);
    setError(null);

    const finish = (result: PickerSubmissionResult) => {
      if (selectionTag) {
        const update = buildTagSelectionUpdate(
          selectionTag,
          remember,
          result.environmentId,
          selectedEntries.map((entry) => entry.repositoryKey),
          readTagRegistry(),
        );
        if (update) {
          void updateTag(update).then((saved) => {
            if (saved._tag === "Failure" && !isAtomCommandInterrupted(saved)) {
              Dialog.alert(
                gt`Could not update tag`,
                errorDisplayMessage(squashAtomCommandFailure(saved), m) ?? gt`Try again.`,
              );
            }
          });
        }
      }
      setSubmitting(false);
      props.onResolved(result);
      props.onClose();
    };

    const submitSelection = async () => {
      if (selectedEntries.length === 0) {
        const result = await openScratch({ environmentId: targetEnvironmentId, input: {} });
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            const cause = squashAtomCommandFailure(result);
            setError(
              errorDisplayMessage(cause, m) ?? gt`Could not start a thread without a project.`,
            );
          }
          setSubmitting(false);
          return;
        }
        return finish({
          kind: "scratch",
          environmentId: targetEnvironmentId,
          project: result.value,
          initialScratchTagIds,
        });
      }

      if (selectedEntries.length === 1) {
        const entry = selectedEntries[0]!;
        const project =
          entry.members.find((member) => member.environmentId === targetEnvironmentId) ??
          entry.members[0];
        if (!project) {
          setError(gt`The selected repository is no longer available.`);
          setSubmitting(false);
          return;
        }
        return finish({
          kind: "single-repo",
          environmentId: project.environmentId,
          project,
          initialScratchTagIds: null,
        });
      }

      const targetServerConfig = appAtomRegistry.get(
        serverEnvironment.configValueAtom(targetEnvironmentId),
      );
      if (
        (targetServerConfig != null &&
          targetServerConfig.environment.capabilities.multiRepositoryWorkspaces !== true) ||
        !readEnvironmentScope(targetEnvironmentId, AuthOrchestrationOperateScope)
      ) {
        setError(gt`This connection cannot create a multi-repository workspace right now.`);
        setSubmitting(false);
        return;
      }

      const memberProjects = selectedEntries.flatMap((entry) => {
        const member = entry.members.find(
          (candidate) => candidate.environmentId === targetEnvironmentId,
        );
        return member ? [member] : [];
      });
      if (memberProjects.length !== selectedEntries.length) {
        setError(gt`Selected repositories do not share a compatible environment.`);
        setSubmitting(false);
        return;
      }

      const sortedRoots = [...memberProjects].sort((left, right) =>
        normalizeProjectPathForComparison(left.workspaceRoot).localeCompare(
          normalizeProjectPathForComparison(right.workspaceRoot),
        ),
      );
      const attemptKey = JSON.stringify([
        targetEnvironmentId,
        sortedRoots.map((root) => normalizeProjectPathForComparison(root.workspaceRoot)),
      ]);
      let attempt = groupAttempts.current.get(attemptKey);
      if (!attempt) {
        attempt = { projectId: ProjectId.make(uuidv4()), commandId: CommandId.make(uuidv4()) };
        groupAttempts.current.set(attemptKey, attempt);
      }

      const title =
        sortedRoots.length <= 2
          ? sortedRoots.map((root) => root.title).join(" + ")
          : `${sortedRoots[0]!.title} + ${sortedRoots[1]!.title} +${sortedRoots.length - 2}`;

      const flattened = buildRootsFromSelectedProjects(sortedRoots);
      if (flattened === null || flattened.roots.length < 2) {
        setError(gt`Could not create multi-repository workspace.`);
        setSubmitting(false);
        return;
      }

      const createInput = {
        ...workspaceCreateInput({
          projectId: attempt.projectId,
          title,
          roots: flattened.roots,
          legacyPrimaryRoot: targetServerConfig?.environment.capabilities.repositoryTags !== true,
        }),
        commandId: attempt.commandId,
      };
      const result = await createProject({
        environmentId: targetEnvironmentId,
        input: createInput,
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const cause = squashAtomCommandFailure(result);
          setError(
            errorDisplayMessage(cause, m) ?? gt`Could not create multi-repository workspace.`,
          );
        }
        setSubmitting(false);
        return;
      }
      groupAttempts.current.delete(attemptKey);
      // Server deduplication may return an existing multi-root project ID instead of attempt.projectId.
      const resolvedProjectId = result.value.id;
      const created = await waitForProject(
        { environmentId: targetEnvironmentId, projectId: resolvedProjectId },
        15_000,
      );
      if (!created) {
        setError(gt`The workspace is not available on this device yet. Try again.`);
        setSubmitting(false);
        return;
      }
      return finish({
        kind: "multi-repo",
        environmentId: targetEnvironmentId,
        project: created,
        initialScratchTagIds: null,
      });
    };

    await submitSelection().catch((cause) => {
      Dialog.alert(gt`Could not start thread`, errorDisplayMessage(cause, m) ?? gt`Try again.`);
      setSubmitting(false);
    });
  };

  const handleEnvironmentScopeChange = (nextScope: EnvironmentId | "all") => {
    setUserChangedEnvironmentScope(true);
    setEnvironmentScope(nextScope);
    if (nextScope !== "all") {
      const validKeys = new Set(
        derivePickerRepositories({
          projects: props.projects,
          tagRegistry: props.tagRegistry,
          environmentLabelsById,
          environmentScope: nextScope,
          showAllRepositories: true,
          resolveMessage: m,
        }).map((entry) => entry.key),
      );
      setSelectedKeys((current) => current.filter((key) => validKeys.has(key)));
    }
  };

  const title =
    initialTag !== null ? gt`New thread in #${{ tag: initialTag.name }}` : gt`New thread`;

  const confirmLabel =
    selectedEntries.length === 0
      ? effectiveScratchTag
        ? gt`Start in #${{ tag: effectiveScratchTag.name }}`
        : gt`Start without repository`
      : selectedEntries.length === 1
        ? gt`Continue with 1 repository`
        : gt`Continue with ${{ count: selectedEntries.length }} repositories`;

  return (
    <Sheet title={title} onClose={props.onClose} dismissDisabled={submitting} expanded>
      <View className="flex-1 gap-3 px-4 pb-6 pt-2">
        <View className="flex-row">
          <SearchField
            inputRef={searchInputRef}
            autoFocus={false}
            accessibilityLabel={gt`Search repositories`}
            clearAccessibilityLabel={gt`Clear search`}
            placeholder={
              props.tagRegistry.tags.length > 0
                ? gt`Search repositories or #tags…`
                : gt`Search repositories`
            }
            value={searchQuery}
            onChangeText={setSearchQuery}
          />
        </View>

        {orderedEnvironments.length > 1 ? (
          <ScrollView
            horizontal
            className="grow-0 shrink-0"
            showsHorizontalScrollIndicator={false}
            contentContainerClassName="flex-row gap-1.5"
          >
            {orderedEnvironments.map((env) => {
              const selected = environmentScope === env.environmentId;
              return (
                <Pressable
                  key={env.environmentId}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => handleEnvironmentScopeChange(env.environmentId)}
                  className={cn(
                    "flex-row items-center gap-1.5 rounded-full border px-3 py-1.5",
                    selected ? "border-primary bg-primary" : "border-border bg-grouped-card",
                  )}
                >
                  <EnvironmentMachineSymbol
                    kind={env.machineKind ?? "server"}
                    size={12}
                    tintColorClassName={
                      selected ? "accent-primary-foreground" : "accent-icon-muted"
                    }
                  />
                  <Text
                    className={cn(
                      "text-xs font-t3-medium",
                      selected ? "text-primary-foreground" : "text-foreground",
                    )}
                  >
                    {env.label}
                  </Text>
                </Pressable>
              );
            })}
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: environmentScope === "all" }}
              onPress={() => handleEnvironmentScopeChange("all")}
              className={cn(
                "rounded-full border px-3 py-1.5",
                environmentScope === "all"
                  ? "border-primary bg-primary"
                  : "border-border bg-grouped-card",
              )}
            >
              <Text
                className={cn(
                  "text-xs font-t3-medium",
                  environmentScope === "all" ? "text-primary-foreground" : "text-foreground",
                )}
              >
                {gt`All environments`}
              </Text>
            </Pressable>
          </ScrollView>
        ) : null}

        {props.initialTagFilter !== null ? (
          <View className="flex-row items-center justify-between gap-2">
            <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
              {showAllRepositories
                ? gt`Showing all single repositories`
                : initialTag !== null
                  ? gt`Filtered by #${{ tag: initialTag.name }}`
                  : gt`Filtered by tag`}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => setShowAllRepositories((current) => !current)}
              className="rounded-lg border border-border bg-grouped-card px-2.5 py-1"
            >
              <Text className="text-xs font-t3-medium text-foreground">
                {showAllRepositories ? gt`Show tagged only` : gt`Show all repositories`}
              </Text>
            </Pressable>
          </View>
        ) : props.tagRegistry.tags.length > 0 ? (
          <ScrollView
            horizontal
            className="grow-0 shrink-0"
            showsHorizontalScrollIndicator={false}
            contentContainerClassName="flex-row gap-1.5"
          >
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: activeTagFilter === null }}
              onPress={() => handleSelectTagFilter(null)}
              className={cn(
                "rounded-full border px-3 py-1.5",
                activeTagFilter === null
                  ? "border-primary bg-primary"
                  : "border-border bg-grouped-card",
              )}
            >
              <Text
                className={cn(
                  "text-xs font-t3-medium",
                  activeTagFilter === null ? "text-primary-foreground" : "text-foreground",
                )}
              >
                {gt`All tags`}
              </Text>
            </Pressable>
            {props.tagRegistry.tags.map((tag) => {
              const selected = activeTagFilter === tag.id;
              return (
                <Pressable
                  key={tag.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => handleSelectTagFilter(selected ? null : tag.id)}
                  className={cn(
                    "flex-row items-center gap-1.5 rounded-full border px-3 py-1.5",
                    selected ? "border-primary bg-primary" : "border-border bg-grouped-card",
                  )}
                >
                  <TagGlyph
                    icon={tag.icon}
                    color={tag.color}
                    monochrome={selected}
                    size={12}
                    tintColorClassName={
                      selected ? "accent-primary-foreground" : "accent-foreground-muted"
                    }
                  />
                  <Text
                    className={cn(
                      "text-xs font-t3-medium",
                      selected ? "text-primary-foreground" : "text-foreground",
                    )}
                  >
                    {tag.name}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        ) : null}

        <SheetScrollView className="flex-1" contentContainerClassName="gap-1">
          {visibleEntries.length === 0 ? (
            <View className="items-center gap-2 py-8">
              <Text className="text-center text-sm text-foreground-muted">
                {gt`No matching single repositories.`}
              </Text>
              <View className="flex-row flex-wrap items-center justify-center gap-2">
                {environmentScope !== "all" && orderedEnvironments.length > 1 ? (
                  <Button
                    label={gt`Show all environments`}
                    size="compact"
                    onPress={() => handleEnvironmentScopeChange("all")}
                  />
                ) : null}
                {props.initialTagFilter !== null && !showAllRepositories ? (
                  <Button
                    label={gt`Show all repositories`}
                    size="compact"
                    onPress={() => setShowAllRepositories(true)}
                  />
                ) : null}
              </View>
            </View>
          ) : (
            visibleEntries.map((entry) => {
              return (
                <Pressable
                  key={entry.key}
                  accessibilityRole="checkbox"
                  accessibilityLabel={
                    entry.disambiguator
                      ? `${entry.displayName} (${entry.disambiguator})`
                      : entry.displayName
                  }
                  accessibilityState={{
                    checked: entry.selected,
                    disabled: submitting || entry.disabledByEnvironmentIntersection,
                  }}
                  disabled={submitting || entry.disabledByEnvironmentIntersection}
                  onPress={() => toggleEntry(entry)}
                  className={cn(
                    "min-h-14 flex-row items-center gap-3 rounded-xl px-3 py-2.5",
                    entry.selected ? "bg-subtle" : "active:bg-subtle",
                    entry.disabledByEnvironmentIntersection && "opacity-45",
                  )}
                >
                  <View className="min-w-0 flex-1 gap-1.5">
                    <View className="flex-row items-center gap-1.5">
                      <Text
                        className="min-w-0 flex-1 text-base font-t3-medium text-foreground"
                        numberOfLines={1}
                      >
                        {entry.displayName}
                      </Text>
                      {entry.disambiguator ? (
                        <Text className="shrink text-xs text-foreground-muted" numberOfLines={1}>
                          {entry.disambiguator}
                        </Text>
                      ) : null}
                    </View>
                    <View className="flex-row flex-wrap items-center gap-1.5">
                      {entry.availableEnvironmentIds.map((envId) => {
                        const envLabel = environmentLabelsById.get(envId) ?? envId;
                        return (
                          <View
                            key={envId}
                            className="flex-row items-center gap-1 rounded-md border border-border bg-grouped-card px-2 py-0.5"
                          >
                            <EnvironmentMachineSymbol
                              kind={environmentMachineById.get(envId) ?? "server"}
                              size={11}
                              tintColorClassName="accent-foreground"
                            />
                            <Text
                              className="text-xs font-t3-medium text-foreground"
                              numberOfLines={1}
                            >
                              {envLabel}
                            </Text>
                          </View>
                        );
                      })}
                      {entry.tagIds.map((tagId) => {
                        const tag = props.tagRegistry.activeTagsById.get(tagId);
                        if (!tag) return null;
                        return (
                          <View
                            key={tagId}
                            className={cn(
                              "flex-row items-center gap-1 rounded-md px-1.5 py-0.5",
                              tagColorBadgeBackgroundClassName(tag.color),
                            )}
                          >
                            <TagGlyph
                              icon={tag.icon}
                              color={tag.color}
                              size={11}
                              tintColorClassName="accent-foreground-muted"
                            />
                            <Text className="text-xs text-foreground" numberOfLines={1}>
                              {tag.name}
                            </Text>
                          </View>
                        );
                      })}
                    </View>
                    {entry.disabledByEnvironmentIntersection && entry.disabledReason ? (
                      <Text className="text-xs text-warning-foreground" numberOfLines={2}>
                        {entry.disabledReason}
                      </Text>
                    ) : null}
                  </View>
                  <View
                    className={cn(
                      "size-5 shrink-0 items-center justify-center rounded-md border",
                      entry.selected ? "border-primary bg-primary" : "border-foreground-muted",
                    )}
                  >
                    {entry.selected ? (
                      <SymbolView
                        name="checkmark"
                        size={12}
                        tintColorClassName="accent-primary-foreground"
                        type="monochrome"
                        weight="bold"
                      />
                    ) : null}
                  </View>
                </Pressable>
              );
            })
          )}
        </SheetScrollView>

        {error ? (
          <Text accessibilityLiveRegion="polite" className="text-xs text-danger-foreground">
            {error}
          </Text>
        ) : null}

        {selectionTags.length > 0 || showTarget ? (
          <View className="gap-1">
            {showTarget ? (
              <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                {gt`Run on ${{ server: environmentLabelsById.get(resolvedTargetEnvironmentId) ?? resolvedTargetEnvironmentId }}`}
              </Text>
            ) : null}
            <View className="flex-row items-center gap-2">
              {selectionTags.length > 0 ? (
                <Pressable
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: remember, disabled: submitting || !selectionTag }}
                  disabled={submitting || !selectionTag}
                  onPress={() => {
                    if (!selectionTag) return;
                    setRememberOverride({ tagId: selectionTag.id, remember: !remember });
                  }}
                  className="min-h-10 flex-1 flex-row items-center gap-2"
                >
                  <View
                    className={cn(
                      "size-5 items-center justify-center rounded-md border",
                      remember ? "border-primary bg-primary" : "border-foreground-muted",
                    )}
                  >
                    {remember ? (
                      <SymbolView
                        name="checkmark"
                        size={12}
                        tintColorClassName="accent-primary-foreground"
                        weight="bold"
                      />
                    ) : null}
                  </View>
                  <Text
                    className={cn(
                      "shrink text-sm",
                      selectionTag ? "text-foreground" : "text-foreground-muted",
                    )}
                    numberOfLines={2}
                  >
                    {selectionTag && selectionTags.length === 1
                      ? gt`Remember last selection for #${{ tag: selectionTag.name }}`
                      : gt`Remember last selection`}
                  </Text>
                </Pressable>
              ) : null}
              {selectionTags.length > 1 ? (
                <Menu
                  accessibilityLabel={selectionTag ? `#${selectionTag.name}` : gt`Choose a tag`}
                  style={{ maxWidth: "45%" }}
                  actions={selectionTags.map((tag) => ({
                    id: tag.id,
                    title: `#${tag.name}`,
                    state: tag.id === selectionTag?.id ? "on" : "off",
                  }))}
                  onPressAction={({ nativeEvent }) => {
                    const chosen = selectionTags.find((tag) => tag.id === nativeEvent.event);
                    if (chosen && !submitting) setChosenTagId(chosen.id);
                  }}
                >
                  <View className="min-h-10 flex-row items-center gap-1">
                    <Text
                      className="shrink text-sm font-t3-medium text-foreground"
                      numberOfLines={1}
                    >
                      {selectionTag ? `#${selectionTag.name}` : gt`Choose a tag`}
                    </Text>
                    <SymbolView
                      name="chevron.down"
                      size={12}
                      tintColorClassName="accent-icon-muted"
                    />
                  </View>
                </Menu>
              ) : null}
            </View>
          </View>
        ) : null}

        <View className="flex-row gap-2">
          <View>
            <Button label={gt`Cancel`} disabled={submitting} onPress={props.onClose} />
          </View>
          <View className="flex-1">
            <Button
              label={confirmLabel}
              tone="primary"
              fullWidth
              loading={submitting}
              disabled={submitting}
              onPress={() => void handleConfirm()}
            />
          </View>
        </View>
      </View>
    </Sheet>
  );
}
