import { useStableCallback } from "../../lib/useStableCallback";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { isDraftThreadRoute } from "./thread-route-state";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { msg, useGT, useMessages, plural, part } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { NavigationRow } from "../../components/ui/NavigationRow";
import { AppBar } from "../../components/ui/AppBar";
import {
  StackActions,
  useFocusEffect,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { SymbolView } from "../../components/ui/AppSymbol";
import {
  projectHasReadyProvider,
  selectProjectWithProvider,
} from "@t3tools/client-runtime/state/new-thread-project";
import {
  groupIconFallbacks,
  isPickableProjectMember,
  pickableProjectGroups,
} from "@t3tools/client-runtime/state/project-grouping";
import { isScratchProject, type CreateProjectInput } from "@t3tools/client-runtime/state/projects";
import { workspaceCreateInput } from "@t3tools/client-runtime/operations/create-workspace";
import {
  buildProjectRepositoryLookup,
  compareRepositoryUsageStats,
  isMultiRootProject,
  matchRepositoryOrTagSearch,
  resolveDraftPreferences,
  resolveNewThreadTagIntent,
  resolveProjectRepositoryKeys,
  resolveScopedProjectUsage,
  type RepositoryUsageStat,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  buildTagSelectionUpdate,
  getTagsForRepositoryKeys,
  partitionFilterTags,
  resolveActiveCanonicalTagFilter,
} from "@t3tools/client-runtime/state/tags";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  ProjectId,
  resolveTagDraftScopeDefault,
  type TagEntity,
  TagId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { isTriagePrompt } from "@t3tools/shared/triagePrompt";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useCallback, useEffect, useRef, useState } from "react";
import { Platform, Pressable, ScrollView as RNScrollView, View } from "react-native";
import { TagGlyph } from "../tags/TagGlyph";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { cn } from "../../lib/cn";
import { runtimeConnectionErrorText } from "../connection/environmentStatusText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { AppText as Text } from "../../components/ui/AppText";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { ProjectLabel } from "../../components/ProjectLabel";
import { formatProjectDisplayName } from "@t3tools/shared/projectPresentation";
import { useProjectPresentation } from "../../lib/useProjectPresentation";
import {
  useProjects,
  useRepositoryUsage,
  useServerConfigs,
  waitForProject,
} from "../../state/entities";
import { readNewThreadProject } from "../../state/new-thread-project";
import { projectEnvironment } from "../../state/projects";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { uuidv4 } from "../../lib/uuid";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  createNewTaskDraft,
  getComposerDraftSnapshot,
  getLockedDraftEnvironmentId,
  retargetSavedNewTaskDraft,
  setComposerDraftInitialScratchTagIds,
  useDraftEnvironmentLock,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import { tagEnvironment, useMergedTagRegistry } from "../../state/tags";
import { useRemoteConnectionStatus } from "../../state/use-remote-environment-registry";
import type { WorkspaceState } from "../../state/workspaceModel";
import type { MessageResolver } from "../../i18n/messages";
import { useWorkspaceState } from "../../state/workspace";

import { useIncomingShare } from "../sharing/IncomingShareProvider";
import { useNewTaskFlow } from "./new-task-flow-provider";
import {
  filterProjectScopes,
  getProjectScopeSelectionTarget,
  listCombinableProjects,
  resolveNewTaskScratchOption,
} from "./new-task-project-selection";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import {
  NewTaskMultipleProjectsPicker,
  type WorkspaceProjectSelection,
} from "./NewTaskMultipleProjectsPicker";

const decodeTagIdOption = Schema.decodeOption(TagId);

type NewTaskRouteParams = {
  readonly incomingShareId?: string | string[];
  /** An existing draft whose project is gone; the chosen project takes it over. */
  readonly draftId?: string | string[];
  readonly initialTagFilter?: string | string[];
  readonly expandTags?: boolean | string | string[];
  readonly prompt?: string | string[];
  readonly repo?: string | string[];
  readonly pr?: string | string[];
  readonly provider?: string | string[];
  readonly model?: string | string[];
};

function deriveProjectEmptyState(
  catalogState: WorkspaceState,
  resolve: MessageResolver,
): {
  readonly title: string;
  readonly detail: string;
  readonly loading: boolean;
} {
  if (catalogState.isLoadingConnections) {
    return {
      title: resolve(msg("Loading environments")),
      detail: resolve(msg("Checking saved environments on this device.")),
      loading: true,
    };
  }

  if (!catalogState.hasConnections) {
    return {
      title: resolve(msg("No environments connected")),
      detail: resolve(msg("Add an environment before creating a task.")),
      loading: false,
    };
  }

  if (
    (catalogState.connectionState === "available" ||
      catalogState.connectionState === "offline" ||
      catalogState.connectionState === "error" ||
      catalogState.connectionState === "unsupported") &&
    !catalogState.hasLoadedShellSnapshot
  ) {
    return {
      title:
        catalogState.connectionState === "unsupported"
          ? resolve(msg("Client not supported"))
          : resolve(msg("Environment unavailable")),
      detail:
        runtimeConnectionErrorText(catalogState, resolve) ??
        resolve(
          msg(
            "The saved environment is offline. Check the URL or start the environment, then retry.",
          ),
        ),
      loading: false,
    };
  }

  if (
    catalogState.hasConnectingEnvironment &&
    !catalogState.hasLoadedShellSnapshot &&
    catalogState.connectionError === null
  ) {
    return {
      title: resolve(msg("Connecting to environment")),
      detail: resolve(msg("Loading projects from the saved environment.")),
      loading: true,
    };
  }

  return {
    title: resolve(msg("No projects found")),
    detail: resolve(msg("The connected environment did not report any projects.")),
    loading: false,
  };
}

function NewTaskHeader(props: {
  readonly title: string;
  readonly subtitle: string | null;
  readonly canAddProject: boolean;
  readonly searchText: string;
  readonly onSearchTextChange: (text: string) => void;
}) {
  const t = useUiTranslation();

  const navigation = useNavigation();
  const goBack = () => {
    if (navigation.canGoBack()) navigation.goBack();
    else navigation.getParent()?.goBack();
  };
  return (
    <>
      <AppBar
        title={props.title}
        subtitle={props.subtitle ?? undefined}
        hideBottomBorder
        onBack={goBack}
        actions={
          props.canAddProject
            ? [
                {
                  accessibilityLabel: t("Add project"),
                  icon: "plus",
                  onPress: () => navigation.dispatch(StackActions.push("AddProject")),
                },
              ]
            : []
        }
        search={{
          value: props.searchText,
          onChangeText: props.onSearchTextChange,
          placeholder: t("Search projects"),
        }}
      />
    </>
  );
}

export function NewTaskRouteScreen({ route }: StaticScreenProps<NewTaskRouteParams | undefined>) {
  const t = useUiTranslation();

  const { capitalizeProjectNames } = useProjectPresentation();
  const gt = useGT();
  const m = useMessages();
  const projects = useProjects();
  const tagRegistry = useMergedTagRegistry();
  const readTagRegistry = useStableCallback(() => tagRegistry);
  const [searchText, setSearchText] = useState("");
  const [choosingMultiple, setChoosingMultiple] = useState(false);
  const rawExpandTags = Array.isArray(route.params?.expandTags)
    ? route.params.expandTags[0]
    : route.params?.expandTags;
  const initialExpandTags =
    rawExpandTags === true || rawExpandTags === "true" || rawExpandTags === "1";
  const [filterTagsExpanded, setFilterTagsExpanded] = useState(initialExpandTags);
  const [lastInitialExpandTags, setLastInitialExpandTags] = useState(initialExpandTags);
  if (initialExpandTags !== lastInitialExpandTags) {
    setLastInitialExpandTags(initialExpandTags);
    setFilterTagsExpanded(initialExpandTags);
  }
  const rawInitialTagFilter = Array.isArray(route.params?.initialTagFilter)
    ? route.params.initialTagFilter[0]
    : route.params?.initialTagFilter;
  const initialTagFilter =
    typeof rawInitialTagFilter === "string" && rawInitialTagFilter.trim().length > 0
      ? Option.getOrNull(decodeTagIdOption(rawInitialTagFilter.trim()))
      : null;
  const [activeTagFilter, setActiveTagFilter] = useState<TagId | null>(initialTagFilter);
  const [lastInitialTagFilter, setLastInitialTagFilter] = useState<TagId | null>(initialTagFilter);
  if (initialTagFilter !== lastInitialTagFilter) {
    setLastInitialTagFilter(initialTagFilter);
    setActiveTagFilter(initialTagFilter);
  }
  const resolvedInitialTagFilter = resolveActiveCanonicalTagFilter(initialTagFilter, tagRegistry);
  const effectiveTagFilter = resolveActiveCanonicalTagFilter(activeTagFilter, tagRegistry);
  const activeTag =
    effectiveTagFilter !== null
      ? (tagRegistry.activeTagsById.get(effectiveTagFilter) ?? null)
      : null;
  const flow = useNewTaskFlow();
  const { projectScopes, selectedEnvironmentId, setProject } = flow;
  const { state: catalogState } = useWorkspaceState();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const isFocused = useIsFocused();
  const insets = useSafeAreaInsets();
  const { getShare, releaseShareReservation } = useIncomingShare();
  const routeShareId = Array.isArray(route.params?.incomingShareId)
    ? route.params.incomingShareId[0]
    : route.params?.incomingShareId;
  const incomingShare = routeShareId ? getShare(routeShareId) : null;
  const routeDraftId = Array.isArray(route.params?.draftId)
    ? route.params.draftId[0]
    : route.params?.draftId;
  const rootNav = navigation.getState()?.routeNames.includes("NewTaskProject")
    ? navigation
    : navigation.getParent();
  const rootNavState = rootNav?.getState();
  const precedingThreadRoute = rootNavState?.routes[rootNavState.index - 1];
  const onDraft = routeDraftId === undefined && isDraftThreadRoute(precedingThreadRoute);
  const pickerDraftKey = routeDraftId ?? (onDraft ? flow.draftKey : null);
  const lock = useDraftEnvironmentLock(pickerDraftKey);
  const isCurrentPickerDraft = useStableCallback(
    (draftKey: string) => pickerDraftKey === draftKey && (!onDraft || !flow.submitting),
  );
  const lockedEnvironmentId =
    lock.lockedEnvironmentId ?? (onDraft && flow.hasSecuredKeys ? selectedEnvironmentId : null);
  const canTargetEnvironment = (environmentId: EnvironmentProject["environmentId"]) => {
    const locked = pickerDraftKey === null ? null : getLockedDraftEnvironmentId(pickerDraftKey);
    return locked === null || locked === environmentId;
  };
  const incomingShareSubtitle = incomingShare
    ? incomingShare.attachments.length === 0
      ? gt`Choose a project for what you shared`
      : incomingShare.attachments.length === 1
        ? incomingShare.attachments[0]?.type === "image"
          ? gt`Choose a project for the image you shared`
          : gt`Choose a project for the file you shared`
        : incomingShare.attachments.every((attachment) => attachment.type === "image")
          ? gt`${plural(
              { count: incomingShare.attachments.length },
              {
                other: part`Choose a project for the ${{ count: incomingShare.attachments.length }} images you shared`,
              },
            )}`
          : gt`${plural(
              { count: incomingShare.attachments.length },
              {
                other: part`Choose a project for the ${{ count: incomingShare.attachments.length }} files you shared`,
              },
            )}`
    : null;
  const screenTitle = incomingShare ? gt`Start a task` : gt`Choose project`;
  const projectEmptyState = deriveProjectEmptyState(catalogState, m);
  const serverConfigs = useServerConfigs();
  const { connectedEnvironments } = useRemoteConnectionStatus();
  const availableEnvironments =
    lockedEnvironmentId === null
      ? connectedEnvironments
      : connectedEnvironments.filter(
          (environment) => environment.environmentId === lockedEnvironmentId,
        );
  const connectedEnvironmentIds = new Set(
    availableEnvironments
      .filter((environment) => environment.connectionState === "connected")
      .map((environment) => environment.environmentId),
  );
  const permittedEnvironments = useEnvironmentsWithScope(
    availableEnvironments,
    AuthOrchestrationOperateScope,
  );
  const hasReadyProvider = ({ environmentId, id }: EnvironmentProject): boolean | null => {
    const config = serverConfigs.get(environmentId);
    return projectHasReadyProvider(
      connectedEnvironmentIds.has(environmentId) && permittedEnvironments.has(environmentId),
      config?.providers ? config : undefined,
      id,
    );
  };
  const projectRepositoryLookup = buildProjectRepositoryLookup(projects);
  const repositoryUsage = useRepositoryUsage();
  const resolveRepoKeysUsage = (repoKeys: ReadonlyArray<string>): RepositoryUsageStat => {
    let count = 0;
    let lastUsedAtMs = 0;
    for (const key of repoKeys) {
      const stat = repositoryUsage.byRepositoryKey.get(key);
      if (stat === undefined) continue;
      count += stat.count;
      if (stat.lastUsedAtMs > lastUsedAtMs) lastUsedAtMs = stat.lastUsedAtMs;
    }
    return { count, lastUsedAtMs };
  };
  const activeTagScratchPreferredEnvId =
    lockedEnvironmentId === null && activeTag !== null
      ? (() => {
          const { preferredEnvironmentId: prefEnvId } = resolveDraftPreferences(
            resolveTagDraftScopeDefault(activeTag),
          );
          if (
            prefEnvId === null ||
            !connectedEnvironmentIds.has(prefEnvId) ||
            !permittedEnvironments.has(prefEnvId)
          ) {
            return null;
          }
          return prefEnvId;
        })()
      : null;
  const activeTagPreferredEnvId =
    activeTagScratchPreferredEnvId !== null && activeTag !== null
      ? (() => {
          const hasTagRepoOnPrefEnv = projects.some((project) => {
            if (
              project.environmentId !== activeTagScratchPreferredEnvId ||
              !isPickableProjectMember(project) ||
              isMultiRootProject(project) ||
              isScratchProject(
                project,
                serverConfigs.get(project.environmentId)?.scratchWorkspaceRoot,
              )
            ) {
              return false;
            }
            const repoKeys = resolveProjectRepositoryKeys(project, projectRepositoryLookup);
            return getTagsForRepositoryKeys(tagRegistry, repoKeys).some(
              (tag) => tag.id === activeTag.id,
            );
          });
          return hasTagRepoOnPrefEnv ? activeTagScratchPreferredEnvId : null;
        })()
      : null;
  const preferredSelectionEnvId =
    lockedEnvironmentId ?? activeTagPreferredEnvId ?? selectedEnvironmentId;
  const selectionTargetByScopeKey = new Map<string, EnvironmentProject>();
  const scopeTagsByKey = new Map<string, readonly TagEntity[]>();
  const scopeRepoKeysByKey = new Map<string, ReadonlyArray<string>>();
  const unfilteredListScopes = pickableProjectGroups(projectScopes)
    .flatMap((scope) => {
      const eligibleProjects = scope.projects.filter(
        (project) =>
          isPickableProjectMember(project) &&
          !isScratchProject(
            project,
            serverConfigs.get(project.environmentId)?.scratchWorkspaceRoot,
          ) &&
          (lockedEnvironmentId === null || project.environmentId === lockedEnvironmentId),
      );
      if (eligibleProjects.length === 0) return [];
      const representative = eligibleProjects.includes(scope.representative)
        ? scope.representative
        : eligibleProjects[0]!;
      if (isMultiRootProject(representative)) return [];
      const normalizedScope = { ...scope, projects: eligibleProjects, representative };
      const baseSelectionTarget = getProjectScopeSelectionTarget(
        normalizedScope,
        preferredSelectionEnvId,
        connectedEnvironmentIds,
      );
      const selectionTarget =
        lockedEnvironmentId !== null ||
        (activeTagPreferredEnvId !== null &&
          baseSelectionTarget.environmentId === activeTagPreferredEnvId)
          ? baseSelectionTarget
          : selectProjectWithProvider(
              baseSelectionTarget,
              normalizedScope.projects,
              hasReadyProvider,
            );
      selectionTargetByScopeKey.set(scope.key, selectionTarget);
      const repoKeys = resolveProjectRepositoryKeys(selectionTarget, projectRepositoryLookup);
      scopeRepoKeysByKey.set(scope.key, repoKeys);
      scopeTagsByKey.set(scope.key, getTagsForRepositoryKeys(tagRegistry, repoKeys));
      return [normalizedScope];
    })
    .map((scope, index) => ({
      scope,
      index,
      scopedUsage: resolveScopedProjectUsage(scope.projects, repositoryUsage),
      repoUsage: resolveRepoKeysUsage(scopeRepoKeysByKey.get(scope.key) ?? []),
    }))
    .sort(
      (left, right) =>
        compareRepositoryUsageStats(left.scopedUsage, right.scopedUsage) ||
        compareRepositoryUsageStats(left.repoUsage, right.repoUsage) ||
        left.index - right.index,
    )
    .map(({ scope }) => scope);
  const tagUsageCountById = new Map<TagId, number>();
  for (const tags of scopeTagsByKey.values()) {
    for (const tag of tags) {
      tagUsageCountById.set(tag.id, (tagUsageCountById.get(tag.id) ?? 0) + 1);
    }
  }
  const partitionedFilterTags = partitionFilterTags({
    tags: tagRegistry.tags,
    usageCountByTagId: tagUsageCountById,
    activeTagId: effectiveTagFilter,
    maxVisible: 3,
  });
  const listScopes =
    effectiveTagFilter === null
      ? unfilteredListScopes
      : unfilteredListScopes.filter((scope) =>
          (scopeTagsByKey.get(scope.key) ?? []).some((tag) => tag.id === effectiveTagFilter),
        );
  const trimmedSearch = searchText.trim();
  const visibleScopes =
    trimmedSearch.length === 0
      ? listScopes
      : (() => {
          const isTagOnlySearch = trimmedSearch.startsWith("#");
          const baseMatches = isTagOnlySearch
            ? new Set<string>()
            : new Set(filterProjectScopes(listScopes, searchText).map((scope) => scope.key));
          const repoMatched: typeof listScopes = [];
          const tagOnlyMatched: typeof listScopes = [];
          for (const scope of listScopes) {
            const scopeTags = scopeTagsByKey.get(scope.key) ?? [];
            const tagNames = scopeTags.flatMap((tag) => [tag.name, tag.normalizedName]);
            if (isTagOnlySearch) {
              if (
                matchRepositoryOrTagSearch({
                  query: trimmedSearch,
                  repositoryTexts: [],
                  tagNames,
                }) !== null
              ) {
                repoMatched.push(scope);
              }
              continue;
            }
            if (baseMatches.has(scope.key)) {
              repoMatched.push(scope);
              continue;
            }
            if (
              matchRepositoryOrTagSearch({
                query: trimmedSearch,
                repositoryTexts: [],
                tagNames,
              }) !== null
            ) {
              tagOnlyMatched.push(scope);
            }
          }
          return [...repoMatched, ...tagOnlyMatched];
        })();
  const resumedDestinationKeyRef = useRef<string | null>(null);
  const reservedDestinationProject = incomingShare?.destination
    ? (projects.find(
        (project) =>
          project.environmentId === incomingShare.destination?.environmentId &&
          project.id === incomingShare.destination?.projectId,
      ) ?? null)
    : null;
  const allowedToChooseMultiple =
    Platform.OS === "android" && !routeShareId && routeDraftId === undefined;
  const combinableProjects = allowedToChooseMultiple
    ? listCombinableProjects({
        projects:
          lockedEnvironmentId === null
            ? projects
            : projects.filter((project) => project.environmentId === lockedEnvironmentId),
        connectedEnvironmentIds,
        permittedEnvironments,
        serverConfigs,
      })
        .map((project, index) => ({
          project,
          index,
          scopedUsage: resolveScopedProjectUsage([project], repositoryUsage),
          repoUsage: resolveRepoKeysUsage(
            resolveProjectRepositoryKeys(project, projectRepositoryLookup),
          ),
        }))
        .sort(
          (left, right) =>
            compareRepositoryUsageStats(left.scopedUsage, right.scopedUsage) ||
            compareRepositoryUsageStats(left.repoUsage, right.repoUsage) ||
            left.index - right.index,
        )
        .map(({ project }) => project)
    : [];
  const updateTag = useAtomCommand(tagEnvironment.updateTag, { reportFailure: false });
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  // The server can commit before the app receives either the response or the updated project list.
  const groupAttempts = useRef(new Map<string, { projectId: ProjectId; commandId: CommandId }>());
  const openScratch = useAtomCommand(projectEnvironment.openScratch, {
    reportFailure: false,
  });
  const scratchOption =
    reservedDestinationProject === null
      ? resolveNewTaskScratchOption({
          environments: availableEnvironments,
          serverConfigs,
          selectedEnvironmentId:
            lockedEnvironmentId ?? activeTagScratchPreferredEnvId ?? selectedEnvironmentId,
        })
      : null;
  const canStartScratch = scratchOption?.ready === true;
  const scratchTargetSupportsTags =
    scratchOption !== null &&
    serverConfigs.get(scratchOption.environmentId)?.environment.capabilities.repositoryTags ===
      true;
  const pendingSelectionRef = useRef<{ controller: AbortController; scratch: boolean } | null>(
    null,
  );
  const cancelPendingSelection = useCallback(() => {
    pendingSelectionRef.current?.controller.abort();
    pendingSelectionRef.current = null;
  }, []);
  useFocusEffect(useCallback(() => cancelPendingSelection, [cancelPendingSelection]));

  async function selectProject(
    project: EnvironmentProject,
    signal: AbortSignal,
    options?: { readonly isScratch?: boolean },
  ): Promise<void> {
    if (!canTargetEnvironment(project.environmentId)) return;
    if (incomingShare?.destination && !reservedDestinationProject) {
      try {
        await releaseShareReservation(incomingShare.id, incomingShare.destination);
      } catch (error) {
        if (signal.aborted) return;
        Dialog.alert(
          gt`Could not change project`,
          errorDisplayMessage(error, m) ?? gt`The shared content reservation could not be updated.`,
        );
        return;
      }
      if (signal.aborted) return;
    }
    const projectSupportsTags =
      serverConfigs.get(project.environmentId)?.environment.capabilities.repositoryTags === true;
    const { initialScratchTagIds } = resolveNewThreadTagIntent({
      initialTagFilter: projectSupportsTags ? effectiveTagFilter : null,
      selectedRepoCount: options?.isScratch ? 0 : 1,
    });
    const rememberSelection = () => {
      if (
        !activeTag?.draftScopeDefault?.rememberLastSelection ||
        !projectSupportsTags ||
        !permittedEnvironments.has(project.environmentId)
      )
        return;
      const keys = options?.isScratch
        ? []
        : resolveProjectRepositoryKeys(project, projectRepositoryLookup);
      if (
        !options?.isScratch &&
        (!keys.length ||
          keys.some((key) => !tagRegistry.tagIdsByRepositoryKey.get(key)?.includes(activeTag.id)))
      )
        return;
      const update = buildTagSelectionUpdate(
        activeTag,
        true,
        project.environmentId,
        keys,
        readTagRegistry(),
      );
      if (!update) return;
      void updateTag(update).then((saved) => {
        if (saved._tag === "Failure" && !isAtomCommandInterrupted(saved)) {
          Dialog.alert(
            gt`Could not update tag`,
            errorDisplayMessage(squashAtomCommandFailure(saved), m) ?? gt`Try again.`,
          );
        }
      });
    };
    const root = navigation.getState()?.routeNames.includes("NewTaskProject")
      ? navigation
      : navigation.getParent();
    const rootState = root?.getState();
    const threadRoute = rootState?.routes[rootState.index - 1];
    const liveDraft = routeDraftId === undefined && isDraftThreadRoute(threadRoute);
    const draftKey = routeDraftId ?? (liveDraft ? flow.draftKey : null);
    if (routeDraftId !== undefined) {
      // The persisted prompt determines whether the destination needs a triage session.
      const loaded = await waitForComposerDraftsLoaded().then(
        () => true,
        () => false,
      );
      if (signal.aborted) return;
      if (!loaded) {
        Dialog.alert(
          gt`Could not change project`,
          gt`Saved drafts could not be loaded. Try again.`,
        );
        return;
      }
    }
    let applyTriage: (() => void) | null = null;
    if (draftKey !== null) {
      const { project: source, text } = getComposerDraftSnapshot(draftKey);
      if (source && source.environmentId !== project.environmentId && isTriagePrompt(text)) {
        const isCurrent = () => {
          const current = getComposerDraftSnapshot(draftKey);
          return (
            !signal.aborted &&
            isCurrentPickerDraft(draftKey) &&
            current.project?.environmentId === source.environmentId &&
            current.project.projectId === source.projectId &&
            getLockedDraftEnvironmentId(draftKey) === null
          );
        };
        if (!isCurrent()) return;
        applyTriage = await flow.prepareTriageMove(draftKey, project.environmentId, isCurrent);
        if (!applyTriage || !isCurrent()) return;
      }
    }
    if (liveDraft) {
      const accepted =
        options?.isScratch && initialScratchTagIds !== null && initialScratchTagIds.length > 0
          ? setProject(project, { initialScratchTagIds })
          : options?.isScratch && flow.isScratchDraft && projectSupportsTags
            ? setProject(project, { keepScratchTags: true })
            : setProject(project);
      if (!accepted) return;
      applyTriage?.();
      rememberSelection();
      root?.goBack();
      return;
    }
    // Restamp only on choice, so backing out leaves the draft as it was.
    const preserveSavedScratchTags =
      options?.isScratch === true &&
      projectSupportsTags &&
      !(initialScratchTagIds !== null && initialScratchTagIds.length > 0);
    const retargeted =
      routeDraftId === undefined
        ? false
        : await retargetSavedNewTaskDraft(
            routeDraftId,
            { environmentId: project.environmentId, projectId: project.id },
            signal,
            preserveSavedScratchTags ? { keepScratchTags: true } : undefined,
          ).then(
            (found) => found,
            () => null,
          );
    if (retargeted) applyTriage?.();
    if (signal.aborted || (routeDraftId !== undefined && retargeted === false)) return;
    if (retargeted === null) {
      Dialog.alert(gt`Could not change project`, gt`Saved drafts could not be loaded. Try again.`);
      return;
    }
    rememberSelection();
    let draftId = retargeted ? routeDraftId : undefined;
    if (initialScratchTagIds !== null && initialScratchTagIds.length > 0 && options?.isScratch) {
      if (draftId !== undefined) {
        setComposerDraftInitialScratchTagIds(draftId, initialScratchTagIds);
      } else {
        draftId = createNewTaskDraft(
          {
            environmentId: project.environmentId,
            projectId: project.id,
          },
          { initialScratchTagIds },
        );
      }
    }
    selectDetail({
      name: "Thread",
      params: {
        draft: {
          environmentId: String(project.environmentId),
          projectId: String(project.id),
          draftId,
          incomingShareId: incomingShare?.id,
        },
      },
    });
  }

  function chooseProject(project: EnvironmentProject): void {
    cancelPendingSelection();
    const keepExplicitTarget =
      lockedEnvironmentId !== null ||
      (activeTagPreferredEnvId !== null && project.environmentId === activeTagPreferredEnvId);
    const controller = new AbortController();
    pendingSelectionRef.current = { controller, scratch: false };
    void selectProject(
      keepExplicitTarget ? project : readNewThreadProject(project),
      controller.signal,
    ).finally(() => {
      if (pendingSelectionRef.current?.controller === controller)
        pendingSelectionRef.current = null;
    });
  }

  async function applyProjectSelection(
    selection: WorkspaceProjectSelection,
    signal: AbortSignal,
  ): Promise<void> {
    if (selection.kind !== "adhoc-group") {
      await selectProject(selection.project, signal);
      return;
    }
    const { environmentId } = selection.primaryProject;
    if (!canTargetEnvironment(environmentId)) return;
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
      throw new Error(gt`This connection cannot create a workspace right now.`);
    }
    const { roots } = selection.flattened;
    const rootOptions = roots
      .map((root) =>
        JSON.stringify([
          normalizeProjectPathForComparison(root.sourcePath),
          root.accessIntent,
          root.defaultBaseRef ?? "HEAD",
        ]),
      )
      .sort();
    const key = JSON.stringify([selection.logicalProjectKey, rootOptions]);
    let attempt = groupAttempts.current.get(key);
    if (!attempt) {
      attempt = { projectId: ProjectId.make(uuidv4()), commandId: CommandId.make(uuidv4()) };
      groupAttempts.current.set(key, attempt);
    }
    const input: CreateProjectInput = {
      ...workspaceCreateInput({
        projectId: attempt.projectId,
        title: selection.title,
        roots,
        legacyPrimaryRoot:
          serverConfigs.get(environmentId)?.environment.capabilities.repositoryTags !== true,
      }),
      commandId: attempt.commandId,
    };
    const result = await createProject({ environmentId, input });
    if (signal.aborted) return;
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    const project = await waitForProject({ environmentId, projectId: result.value.id }, 15_000);
    if (signal.aborted) return;
    if (!project || !isPickableProjectMember(project)) {
      throw new Error(gt`The workspace is not available on this device yet. Try again.`);
    }
    await selectProject(project, signal);
  }

  async function startScratch(): Promise<void> {
    if (!canStartScratch || !scratchOption || pendingSelectionRef.current?.scratch) return;
    cancelPendingSelection();
    const environmentId = scratchOption.environmentId;
    if (!canTargetEnvironment(environmentId)) return;
    const request = new AbortController();
    pendingSelectionRef.current = { controller: request, scratch: true };
    const result = await openScratch({ environmentId, input: {} });
    if (request.signal.aborted) return;
    if (result._tag === "Failure") {
      pendingSelectionRef.current = null;
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        Dialog.alert(
          gt`Could not start without a project`,
          errorDisplayMessage(error, m) ??
            gt`The folder for threads without a project could not be created.`,
        );
      }
      return;
    }
    await selectProject(result.value, request.signal, { isScratch: true });
    if (pendingSelectionRef.current?.controller === request) pendingSelectionRef.current = null;
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- navigates to the incoming share's reserved destination draft once its project loads and the screen is focused
  useEffect(() => {
    const destination = incomingShare?.destination;
    if (!destination) {
      resumedDestinationKeyRef.current = null;
      return;
    }
    if (!isFocused) {
      // Reset on return so reserved-draft resume can retry without leaving project rows disabled.
      resumedDestinationKeyRef.current = null;
      return;
    }
    const destinationKey = `${incomingShare.id}:${destination.environmentId}:${destination.projectId}`;
    if (resumedDestinationKeyRef.current === destinationKey) {
      return;
    }
    if (!reservedDestinationProject) {
      return;
    }
    resumedDestinationKeyRef.current = destinationKey;
    selectDetail({
      name: "Thread",
      params: {
        draft: {
          environmentId: reservedDestinationProject.environmentId,
          projectId: reservedDestinationProject.id,
          title: reservedDestinationProject.title,
          incomingShareId: incomingShare.id,
        },
      },
    });
  }, [incomingShare, isFocused, reservedDestinationProject, selectDetail]);

  if (choosingMultiple && allowedToChooseMultiple) {
    return (
      <NewTaskMultipleProjectsPicker
        candidates={combinableProjects}
        projects={projects}
        environmentLabels={
          new Map(
            connectedEnvironments.map((environment) => [
              environment.environmentId,
              environment.environmentLabel,
            ]),
          )
        }
        onCancel={() => setChoosingMultiple(false)}
        onApply={applyProjectSelection}
      />
    );
  }

  const showScratchRow =
    scratchOption !== null && (unfilteredListScopes.length > 0 || effectiveTagFilter !== null);
  const showEmptyCatalogScratchButton = canStartScratch && !showScratchRow;

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <NewTaskHeader
        title={screenTitle}
        subtitle={incomingShareSubtitle}
        canAddProject={catalogState.hasReadyEnvironment}
        searchText={searchText}
        onSearchTextChange={setSearchText}
      />

      <ScreenContent>
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          className="flex-1"
          contentContainerStyle={{
            gap: Platform.OS === "android" ? 8 : 12,
            paddingBottom: Math.max(insets.bottom, 18) + 18,
            paddingHorizontal: Platform.OS === "android" ? 16 : 20,
            paddingTop: Platform.OS === "android" ? 16 : 8,
            ...(Platform.OS === "android" && visibleScopes.length === 0
              ? { flexGrow: 1, justifyContent: "center" as const }
              : {}),
          }}
        >
          {lock.hasSecuredKeys || (onDraft && flow.hasSecuredKeys) ? (
            <View className="rounded-xl bg-grouped-card px-4 py-3">
              <Text textRole="footnote" className="text-foreground-muted">
                {gt`Machine is locked while this draft contains saved secrets. Remove them to switch machines.`}
              </Text>
            </View>
          ) : null}
          {tagRegistry.tags.length > 0 || effectiveTagFilter !== null ? (
            <RNScrollView
              horizontal
              keyboardShouldPersistTaps="handled"
              className="grow-0 shrink-0"
              showsHorizontalScrollIndicator={false}
              contentContainerClassName="flex-row gap-1.5"
            >
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: effectiveTagFilter === null }}
                onPress={() => {
                  setActiveTagFilter(null);
                  setFilterTagsExpanded(false);
                }}
                className={cn(
                  "rounded-full border px-3 py-1.5",
                  effectiveTagFilter === null
                    ? "border-primary bg-primary"
                    : "border-border bg-grouped-card",
                )}
              >
                <Text
                  className={cn(
                    "text-xs font-t3-medium",
                    effectiveTagFilter === null ? "text-primary-foreground" : "text-foreground",
                  )}
                >
                  {gt`All`}
                </Text>
              </Pressable>
              {(filterTagsExpanded && partitionedFilterTags.overflow.length > 0
                ? [...partitionedFilterTags.visible, ...partitionedFilterTags.overflow]
                : partitionedFilterTags.visible
              ).map((tag) => {
                const selected = effectiveTagFilter === tag.id;
                return (
                  <Pressable
                    key={tag.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => {
                      setActiveTagFilter(selected ? null : tag.id);
                      setFilterTagsExpanded(false);
                    }}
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
              {partitionedFilterTags.overflow.length > 0 ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={filterTagsExpanded ? gt`Show less` : gt`More tags`}
                  accessibilityState={{ expanded: filterTagsExpanded }}
                  onPress={() => setFilterTagsExpanded((expanded) => !expanded)}
                  className="rounded-full border border-border bg-grouped-card px-3 py-1.5"
                >
                  <Text className="text-xs font-t3-medium text-foreground-muted">
                    {filterTagsExpanded
                      ? gt`Show less`
                      : `+${partitionedFilterTags.overflow.length}`}
                  </Text>
                </Pressable>
              ) : null}
            </RNScrollView>
          ) : null}
          {resolvedInitialTagFilter !== null ? (
            <View className="flex-row items-center justify-between gap-2 rounded-xl bg-grouped-card px-4 py-2.5">
              <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
                {effectiveTagFilter === null
                  ? gt`Showing all single repositories`
                  : activeTag !== null
                    ? gt`Filtered by #${{ tag: activeTag.name }}`
                    : gt`Filtered by tag`}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  effectiveTagFilter === null ? gt`Show tagged only` : gt`Show all repositories`
                }
                onPress={() =>
                  setActiveTagFilter(effectiveTagFilter === null ? resolvedInitialTagFilter : null)
                }
                className="rounded-lg border border-border px-2.5 py-1"
              >
                <Text className="text-xs font-t3-medium text-foreground">
                  {effectiveTagFilter === null ? gt`Show tagged only` : gt`Show all repositories`}
                </Text>
              </Pressable>
            </View>
          ) : null}
          {combinableProjects.length > 0 ? (
            <NavigationRow
              className="rounded-xl bg-grouped-card"
              title={gt`Select multiple projects`}
              leading={
                <SymbolView name="folder" size={18} tintColorClassName="accent-icon-muted" />
              }
              onPress={() => {
                cancelPendingSelection();
                setChoosingMultiple(true);
              }}
            />
          ) : null}
          {showScratchRow ? (
            Platform.OS === "android" ? (
              <View collapsable={false} className="overflow-hidden rounded-[28px] bg-grouped-card">
                <NavigationRow
                  className="bg-grouped-card"
                  title={t("No project")}
                  subtitle={
                    activeTag && scratchTargetSupportsTags
                      ? gt`Start in #${{ name: activeTag.name }} (No repo)`
                      : t("Start a task without a project")
                  }
                  disabled={!canStartScratch}
                  onPress={() => void startScratch()}
                  leading={
                    <SymbolView
                      name="text.bubble"
                      size={22}
                      tintColorClassName="accent-icon-muted"
                      type="monochrome"
                    />
                  }
                />
              </View>
            ) : (
              <View collapsable={false} className="overflow-hidden rounded-[24px] bg-grouped-card">
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("No project")}
                  disabled={!canStartScratch}
                  onPress={() => void startScratch()}
                  className={cn(
                    "flex-row items-center gap-3 bg-grouped-card px-4 py-3.5",
                    !canStartScratch && "opacity-45",
                  )}
                >
                  <View className="h-7 w-7 items-center justify-center">
                    <SymbolView
                      name="text.bubble"
                      size={18}
                      tintColorClassName="accent-icon-muted"
                      type="monochrome"
                    />
                  </View>
                  <View className="min-w-0 flex-1">
                    <Text className="text-base font-t3-bold leading-snug">{t("No project")}</Text>
                    <Text className="text-xs leading-snug text-foreground-muted" numberOfLines={1}>
                      {activeTag && scratchTargetSupportsTags
                        ? gt`Start in #${{ name: activeTag.name }} (No repo)`
                        : t("Start a task without a project")}
                    </Text>
                  </View>
                  <SymbolView
                    name="chevron.right"
                    size={14}
                    tintColorClassName="accent-chevron"
                    type="monochrome"
                  />
                </Pressable>
              </View>
            )
          ) : null}
          {unfilteredListScopes.length === 0 ? (
            <View
              collapsable={false}
              className={cn(
                "items-center gap-3 px-6 py-8",
                Platform.OS !== "android" && "rounded-[24px] bg-grouped-card",
              )}
            >
              {projectEmptyState.loading ? (
                <AppActivityIndicator colorClassName="accent-icon-muted" />
              ) : null}
              <Text className="text-center text-lg font-t3-bold text-foreground">
                {projectEmptyState.title}
              </Text>
              <Text className="text-center text-sm leading-normal text-foreground-muted">
                {projectEmptyState.detail}
              </Text>
              {Platform.OS === "android" ? (
                <>
                  <View>
                    <Button
                      label={
                        catalogState.hasReadyEnvironment ? gt`Add new project` : gt`Add environment`
                      }
                      tone="primary"
                      onPress={() =>
                        catalogState.hasReadyEnvironment
                          ? navigation.dispatch(StackActions.push("AddProject"))
                          : navigation.navigate("ConnectionsNew")
                      }
                    />
                  </View>
                  {showEmptyCatalogScratchButton ? (
                    <View>
                      <Button
                        label={gt`Start without a project`}
                        tone="secondary"
                        onPress={() => void startScratch()}
                      />
                    </View>
                  ) : null}
                </>
              ) : !catalogState.hasReadyEnvironment ? (
                <View className="mt-1">
                  <Button
                    label={t("Add environment")}
                    tone="primary"
                    onPress={() => navigation.navigate("ConnectionsNew")}
                  />
                </View>
              ) : (
                <>
                  <View className="mt-1">
                    <Button
                      label={t("Add new project")}
                      tone="primary"
                      onPress={() => navigation.dispatch(StackActions.push("AddProject"))}
                    />
                  </View>
                  {showEmptyCatalogScratchButton ? (
                    <View>
                      <Button
                        label={gt`Start without a project`}
                        tone="secondary"
                        onPress={() => void startScratch()}
                      />
                    </View>
                  ) : null}
                </>
              )}
            </View>
          ) : visibleScopes.length === 0 ? (
            <View className="items-center gap-2 px-6 py-8">
              <Text className="text-center text-lg font-t3-bold text-foreground">
                {activeTag !== null && trimmedSearch.length === 0
                  ? gt`No repositories in #${{ name: activeTag.name }}.`
                  : t("No matching projects")}
              </Text>
              {effectiveTagFilter !== null && trimmedSearch.length === 0 ? (
                <View className="mt-1">
                  <Button
                    label={gt`Show all repositories`}
                    tone="secondary"
                    onPress={() => setActiveTagFilter(null)}
                  />
                </View>
              ) : (
                <Text className="text-center text-sm leading-normal text-foreground-muted">
                  {t("Try a different project name or workspace path.")}
                </Text>
              )}
            </View>
          ) : (
            <View
              collapsable={false}
              className={
                Platform.OS === "android"
                  ? "overflow-hidden rounded-[28px] bg-grouped-card"
                  : "overflow-hidden rounded-[24px] bg-grouped-card"
              }
            >
              {visibleScopes.map((scope, scopeIndex) => {
                const hasMultipleProjects = scope.projects.length > 1;
                const scopeTags = scopeTagsByKey.get(scope.key) ?? [];
                const selectionTarget =
                  selectionTargetByScopeKey.get(scope.key) ??
                  getProjectScopeSelectionTarget(
                    scope,
                    lockedEnvironmentId ?? selectedEnvironmentId,
                    connectedEnvironmentIds,
                  );
                const baseSubtitle = hasMultipleProjects
                  ? gt`${plural(
                      { count: scope.projects.length },
                      {
                        other: part`${{ count: scope.projects.length }} workspaces`,
                      },
                    )}`
                  : selectionTarget.workspaceRoot;
                const tagSuffix =
                  scopeTags.length > 0 ? scopeTags.map((tag) => `#${tag.name}`).join(" ") : null;
                if (Platform.OS === "android") {
                  return (
                    <NavigationRow
                      className="bg-grouped-card"
                      key={scope.key}
                      title={formatProjectDisplayName(scope.title, capitalizeProjectNames)}
                      subtitle={tagSuffix ? `${tagSuffix} · ${baseSubtitle}` : baseSubtitle}
                      subtitleNumberOfLines={1}
                      subtitleEllipsizeMode="middle"
                      disabled={reservedDestinationProject !== null}
                      onPress={() => chooseProject(selectionTarget)}
                      leading={
                        <ProjectFavicon
                          environmentId={scope.representative.environmentId}
                          projectId={scope.representative.id}
                          faviconPath={scope.representative.faviconPath}
                          projectIcon={scope.representative.projectIcon}
                          size={24}
                          projectTitle={scope.title}
                          workspaceConfig={scope.representative.workspaceConfig}
                          workspaceRoot={scope.representative.workspaceRoot}
                          fallbackProjects={groupIconFallbacks(
                            scope.projects,
                            scope.representative,
                          )}
                        />
                      }
                    />
                  );
                }
                return (
                  <View
                    key={scope.key}
                    className={cn(scopeIndex > 0 && "border-t border-border-subtle")}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={scope.title}
                      disabled={reservedDestinationProject !== null}
                      onPress={() => chooseProject(selectionTarget)}
                      className="flex-row items-center gap-3 bg-grouped-card px-4 py-3.5"
                    >
                      <View className="h-7 w-7 items-center justify-center">
                        <ProjectFavicon
                          environmentId={scope.representative.environmentId}
                          projectId={scope.representative.id}
                          faviconPath={scope.representative.faviconPath}
                          projectIcon={scope.representative.projectIcon}
                          size={20}
                          projectTitle={scope.title}
                          workspaceConfig={scope.representative.workspaceConfig}
                          workspaceRoot={scope.representative.workspaceRoot}
                          fallbackProjects={groupIconFallbacks(
                            scope.projects,
                            scope.representative,
                          )}
                        />
                      </View>
                      <View className="min-w-0 flex-1">
                        <ProjectLabel
                          name={scope.title}
                          project={scope.representative}
                          textClassName="text-base font-t3-bold text-foreground"
                        />
                        <Text
                          className="text-xs leading-snug text-foreground-muted"
                          ellipsizeMode="middle"
                          numberOfLines={1}
                        >
                          {baseSubtitle}
                        </Text>
                        {scopeTags.length > 0 ? (
                          <View className="mt-1 flex-row flex-wrap gap-1">
                            {scopeTags.map((tag) => (
                              <View
                                key={tag.id}
                                className="max-w-full flex-row items-center gap-1 rounded bg-subtle px-1.5 py-0.5"
                              >
                                <TagGlyph
                                  icon={tag.icon}
                                  color={tag.color}
                                  size={10}
                                  tintColorClassName="accent-foreground-muted"
                                />
                                <Text
                                  className="shrink text-[11px] text-foreground-muted"
                                  numberOfLines={1}
                                >
                                  {tag.name}
                                </Text>
                              </View>
                            ))}
                          </View>
                        ) : null}
                      </View>
                      <SymbolView
                        name="chevron.right"
                        size={14}
                        tintColorClassName="accent-chevron"
                        type="monochrome"
                      />
                    </Pressable>
                  </View>
                );
              })}
            </View>
          )}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}
