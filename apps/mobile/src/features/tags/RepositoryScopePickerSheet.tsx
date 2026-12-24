import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  buildRootsFromSelectedProjects,
  workspaceCreateInput,
} from "@t3tools/client-runtime/operations/create-workspace";
import {
  computeCompatibleEnvironmentIds,
  derivePickerRepositories,
  type PickerRepositoryEntry,
  resolveNewThreadTagIntent,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  type EnvironmentId,
  ProjectId,
  type TagId,
} from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, ScrollView, type TextInputInstance, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { SearchField } from "../../components/ui/SearchField";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { cn } from "../../lib/cn";
import { uuidv4 } from "../../lib/uuid";
import { waitForProject } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { tagDotClassName } from "./tagColors";

export interface RepositoryScopePickerEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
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
  if (input.selectedEntries.length === 0) {
    if (input.environmentScope !== "all" && connectedIds.has(input.environmentScope)) {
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
  if (
    input.environmentScope !== "all" &&
    intersection.has(input.environmentScope) &&
    connectedIds.has(input.environmentScope)
  ) {
    return input.environmentScope;
  }
  if (
    input.preferredEnvironmentId !== null &&
    intersection.has(input.preferredEnvironmentId) &&
    connectedIds.has(input.preferredEnvironmentId)
  ) {
    return input.preferredEnvironmentId;
  }
  for (const envId of intersection) {
    if (connectedIds.has(envId)) return envId;
  }
  return Array.from(intersection)[0] ?? null;
}

export function findExistingMultiRootProject(
  projects: ReadonlyArray<EnvironmentProject>,
  environmentId: EnvironmentId,
  sourcePaths: ReadonlyArray<string>,
): EnvironmentProject | null {
  const expected = sourcePaths.map((p) => normalizeProjectPathForComparison(p)).sort();
  for (const project of projects) {
    if (project.environmentId !== environmentId || project.archivedAt != null) continue;
    const roots = project.workspaceConfig?.roots;
    if (roots === undefined || roots.length !== expected.length) continue;
    const actual = roots.map((root) => normalizeProjectPathForComparison(root.sourcePath)).sort();
    if (actual.every((value, index) => value === expected[index])) {
      return project;
    }
  }
  return null;
}

export function RepositoryScopePickerSheet(props: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly tagRegistry: MergedTagRegistry;
  readonly environments: ReadonlyArray<RepositoryScopePickerEnvironment>;
  readonly initialTagFilter: TagId | null;
  readonly initialEnvironmentId?: EnvironmentId | null;
  readonly onClose: () => void;
  readonly onResolved: (result: PickerSubmissionResult) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [environmentScope, setEnvironmentScope] = useState<EnvironmentId | "all">(
    props.initialEnvironmentId ?? "all",
  );
  const [activeTagFilter, setActiveTagFilter] = useState<TagId | null>(props.initialTagFilter);
  const [showAllRepositories, setShowAllRepositories] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<ReadonlyArray<string>>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const searchInputRef = useRef<TextInputInstance>(null);
  const groupAttempts = useRef(new Map<string, { projectId: ProjectId; commandId: CommandId }>());

  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });

  const environmentLabelsById = new Map(
    props.environments.map((env) => [env.environmentId, env.label] as const),
  );

  // Compute full catalog entries (ignoring tag/search filters) so selectedKeys always resolve.
  const allEligibleEntries = derivePickerRepositories({
    projects: props.projects,
    tagRegistry: props.tagRegistry,
    environmentLabelsById,
    environmentScope,
    tagFilter: null,
    showAllRepositories: true,
    selectedKeys,
    searchQuery: "",
    resolveMessage: m,
  });

  const visibleEntries = derivePickerRepositories({
    projects: props.projects,
    tagRegistry: props.tagRegistry,
    environmentLabelsById,
    environmentScope,
    tagFilter: activeTagFilter,
    showAllRepositories,
    selectedKeys,
    searchQuery,
    resolveMessage: m,
  });

  const selectedEntries = allEligibleEntries.filter((entry) => selectedKeys.includes(entry.key));
  const initialTag =
    props.initialTagFilter === null
      ? null
      : (props.tagRegistry.activeTagsById.get(props.initialTagFilter) ?? null);

  const toggleEntry = (entry: PickerRepositoryEntry<EnvironmentProject>) => {
    if (submitting || entry.disabledByEnvironmentIntersection) return;
    setError(null);
    setSelectedKeys((current) =>
      current.includes(entry.key)
        ? current.filter((key) => key !== entry.key)
        : [...current, entry.key],
    );
  };

  const handleConfirm = async () => {
    if (submitting) return;
    const targetEnvironmentId = resolvePickerTargetEnvironmentId({
      selectedEntries,
      environmentScope,
      preferredEnvironmentId: props.initialEnvironmentId ?? null,
      environments: props.environments,
    });
    if (targetEnvironmentId === null) {
      setError(gt`No connected environment is compatible with the selected repositories.`);
      return;
    }

    const { initialScratchTagIds } = resolveNewThreadTagIntent({
      initialTagFilter: props.initialTagFilter,
      selectedRepoCount: selectedEntries.length,
    });

    setSubmitting(true);
    setError(null);

    try {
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
        setSubmitting(false);
        props.onResolved({
          kind: "scratch",
          environmentId: targetEnvironmentId,
          project: result.value,
          initialScratchTagIds,
        });
        props.onClose();
        return;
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
        setSubmitting(false);
        props.onResolved({
          kind: "single-repo",
          environmentId: project.environmentId,
          project,
          initialScratchTagIds: null,
        });
        props.onClose();
        return;
      }

      if (!readEnvironmentScope(targetEnvironmentId, AuthOrchestrationOperateScope)) {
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

      const existing = findExistingMultiRootProject(
        props.projects,
        targetEnvironmentId,
        memberProjects.map((project) => project.workspaceRoot),
      );
      if (existing) {
        setSubmitting(false);
        props.onResolved({
          kind: "multi-repo",
          environmentId: targetEnvironmentId,
          project: existing,
          initialScratchTagIds: null,
        });
        props.onClose();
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
      setSubmitting(false);
      props.onResolved({
        kind: "multi-repo",
        environmentId: targetEnvironmentId,
        project: created,
        initialScratchTagIds: null,
      });
      props.onClose();
    } catch (cause) {
      Dialog.alert(gt`Could not start thread`, errorDisplayMessage(cause, m) ?? gt`Try again.`);
      setSubmitting(false);
    }
  };

  const handleEnvironmentScopeChange = (nextScope: EnvironmentId | "all") => {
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
      ? initialTag !== null
        ? gt`Start in #${{ tag: initialTag.name }}`
        : gt`Start without repository`
      : selectedEntries.length === 1
        ? gt`Continue with 1 repository`
        : gt`Continue with ${{ count: selectedEntries.length }} repositories`;

  return (
    <Sheet title={title} onClose={props.onClose} dismissDisabled={submitting} expanded>
      <View className="flex-1 gap-3 px-4 pb-6 pt-2">
        <SearchField
          inputRef={searchInputRef}
          autoFocus={false}
          accessibilityLabel={gt`Search repositories`}
          clearAccessibilityLabel={gt`Clear search`}
          placeholder={gt`Search repositories`}
          value={searchQuery}
          onChangeText={setSearchQuery}
        />

        {props.environments.length > 1 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerClassName="flex-row gap-1.5"
          >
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
            {props.environments.map((env) => {
              const selected = environmentScope === env.environmentId;
              return (
                <Pressable
                  key={env.environmentId}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => handleEnvironmentScopeChange(env.environmentId)}
                  className={cn(
                    "rounded-full border px-3 py-1.5",
                    selected ? "border-primary bg-primary" : "border-border bg-grouped-card",
                  )}
                >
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
          </ScrollView>
        ) : null}

        {props.initialTagFilter !== null ? (
          <View className="flex-row items-center justify-between gap-2">
            <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
              {showAllRepositories
                ? gt`Showing all single repositories`
                : gt`Filtered by #${{ tag: initialTag?.name ?? "" }}`}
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
            showsHorizontalScrollIndicator={false}
            contentContainerClassName="flex-row gap-1.5"
          >
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: activeTagFilter === null }}
              onPress={() => setActiveTagFilter(null)}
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
                  onPress={() => setActiveTagFilter(selected ? null : tag.id)}
                  className={cn(
                    "flex-row items-center gap-1.5 rounded-full border px-3 py-1.5",
                    selected ? "border-primary bg-primary" : "border-border bg-grouped-card",
                  )}
                >
                  <View
                    className={cn(
                      "size-2 rounded-full",
                      selected ? "bg-primary-foreground" : tagDotClassName(tag.color),
                    )}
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
              {props.initialTagFilter !== null && !showAllRepositories ? (
                <Button
                  label={gt`Show all repositories`}
                  size="compact"
                  onPress={() => setShowAllRepositories(true)}
                />
              ) : null}
            </View>
          ) : (
            visibleEntries.map((entry) => {
              const envLabels = entry.availableEnvironmentIds
                .map((envId) => environmentLabelsById.get(envId) ?? envId)
                .join(", ");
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
                  <View className="min-w-0 flex-1 gap-0.5">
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
                    <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                      {envLabels}
                    </Text>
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
