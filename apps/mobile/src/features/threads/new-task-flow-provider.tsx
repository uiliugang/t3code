import { ActiveNewTaskContext } from "../../state/active-new-task";
import { orderPinnedEnvironmentsFirst } from "@t3tools/client-runtime/state/presentation";
import { isMainOrMasterBranch } from "@t3tools/shared/git";
import { presetBaseRefByRootId } from "@t3tools/client-runtime/development-presets";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { msg, useMessages, mSource } from "gt-react-native";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { trimMessageText, normalizeSelectionOptions } from "@t3tools/shared/model";
import { virtualModelName } from "@t3tools/shared/virtualModels";
import { subscribeAppActive } from "../../lib/appState";
import { useNowMinuteMs } from "../../lib/clock";
import type { MessageResolver } from "../../i18n/messages";
import { useUiTranslation } from "../../lib/useUiTranslation";
import * as Dialog from "../../components/ui/Dialog";
import React, { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";

import type {
  EnvironmentId,
  ModelSelection,
  ProviderOptionSelection,
  RuntimeMode,
  ServerProvider,
  ServerSettings,
  TagId,
} from "@t3tools/contracts";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  ProjectId,
  repositoryGroupingKeyOf,
  ThreadId,
  workspaceConfigRequiresMultipleRoots,
} from "@t3tools/contracts";
import {
  type ResolvedDraftProjectSelection,
  workspaceCreateInput,
} from "@t3tools/client-runtime/operations/create-workspace";
import {
  groupProjectsByEnvironment,
  isMultiRepoSession,
  resolveRequiredSessionRepositories,
  resolveTargetEnvironmentSessionMatch,
} from "@t3tools/client-runtime/state/session-machine-targets";
import { threadContextsOutsideEnvironment } from "@t3tools/shared/composerContextReferences";
import { isTriagePrompt, replaceTriagePlaybookLink } from "@t3tools/shared/triagePrompt";
import * as Arr from "effect/Array";
import { pipe } from "effect/Function";

import {
  useProjects,
  useServerConfigs,
  useThreadShells,
  waitForProject,
} from "../../state/entities";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { uuidv4 } from "../../lib/uuid";
import { filterMobileNonBotProjects } from "../bot/bot.logic";
import type { TurnCommandMetadata } from "../../lib/commandMetadata";
import type { DraftComposerAttachment } from "../../lib/composerImages";
import type { ModelOption, ProviderGroup } from "../../lib/modelOptions";
import {
  availableThreadModel,
  buildModelOptions,
  groupByProvider,
  resolveDefaultableModelSelection,
  resolveNewTaskModelSelection,
  resolveSelectableModelSelection,
  savedThreadDefault,
  serverConfigForCwd,
} from "../../lib/modelOptions";
import { scopedProjectKey } from "../../lib/scopedEntities";
import { useAtomValue } from "@effect/atom-react";
import { appAtomRegistry } from "../../state/atom-registry";
import { projectEnvironment } from "../../state/projects";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { abortComposerDraftOperations } from "../../state/composerDraftOperations";
import {
  appendComposerDraftAttachments,
  type ComposerDraftInsertion,
  type ComposerDraftWorkspaceSelection,
  composerContextImportsAtom,
  composerDraftsLoadedAtom,
  createNewTaskDraft,
  getComposerDraftSnapshot,
  getLockedDraftEnvironmentId,
  isNewTaskDraftKey,
  removeComposerDraftAttachment,
  replaceComposerDraftAttachments,
  newWorktreeBase,
  retargetNewTaskDraft,
  setComposerDraftInitialScratchTagIds,
  setComposerDraftText,
  setStickyComposerModelSelection,
  updateComposerDraftSettings,
  useComposerDraft,
  useDraftEnvironmentLock,
  useStickyComposerModelSelection,
} from "../../state/use-composer-drafts";
import {
  rememberModelOptions,
  withRememberedModelOptions,
} from "../../state/use-model-option-memory";
import { useBranches, usePaginatedBranches } from "../../state/queries";
import { vcsEnvironment } from "../../state/vcs";
import { type QueuedThreadMessage } from "../../state/thread-outbox";
import {
  setPendingConnectionError,
  useRemoteConnectionStatus,
  useSavedRemoteConnections,
} from "../../state/use-remote-environment-registry";
import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import {
  isScratchProject,
  normalizeProjectPathForComparison,
} from "@t3tools/client-runtime/state/projects";
import { isScratchLikeProject } from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { readRefExists, type VcsRef } from "@t3tools/client-runtime/state/vcs";
import {
  buildHomeProjectScopes,
  sortHomeProjectScopes,
  type HomeProjectScope,
} from "../home/homeThreadList";
import { useMobileProjectGroupingSettings } from "../../state/project-grouping";
import {
  resolveNewTaskDraftWorkspace,
  resolveNewTaskBranchWorktreePath,
  resolveNewTaskLocalWorkspaceSelection,
} from "./new-task-context-presentation";
import {
  isSameRepository,
  resolveEnvironmentProjectMatch,
  workspaceFolderName,
} from "./new-task-project-selection";
import { useNewTaskProjectDefaults } from "./use-new-task-project-defaults";
import { resolveNewThreadRuntimeMode } from "./thread-settings-options";
import { resolveProjectThreadCreationBranch } from "./projectThreadCreationValidation";
import {
  INACTIVE_FLOW_KEY,
  type NewTaskFlowState,
  newTaskFlowStateAtom,
  readNewTaskFlowState,
  resolveRouteDraft,
  type RouteDraftResolution,
  updateNewTaskFlowState,
} from "./new-task-flow-state";
import { usePrepareTriage } from "../triage/usePrepareTriage";
import { useEnvironmentProjectsLoading } from "./use-environment-projects-loading";
import { useWorktreeRepositoryChoices } from "../../state/use-worktree-repository-choices";
import {
  resolveWorktreeRepositorySelection,
  type WorktreeRepositoryChoice,
  type WorktreeRepositorySelection,
} from "@t3tools/client-runtime/state/thread-repositories";

type WorkspaceMode = "local" | "worktree";

export function branchBadgeLabel(
  input: {
    readonly branch: VcsRef;
    readonly project: EnvironmentProject | null;
  },
  resolve: MessageResolver = mSource,
): string | null {
  if (input.branch.current) {
    return resolve(msg({ context: "branch badge, the checked-out branch" })`current`);
  }
  if (input.branch.worktreePath && input.branch.worktreePath !== input.project?.workspaceRoot) {
    return resolve(msg({ context: "branch badge, checked out in another worktree" })`worktree`);
  }
  if (input.branch.isRemote) {
    return resolve(msg({ context: "branch badge, a remote-tracking branch" })`remote`);
  }
  if (input.branch.isDefault) {
    return resolve(msg({ context: "branch badge, the repository default branch" })`default`);
  }
  return null;
}

function resolvePresetBranches(
  workspaceSelection: ComposerDraftWorkspaceSelection,
  preset: ReturnType<typeof getComposerDraftSnapshot>["preset"],
  roots: NonNullable<EnvironmentProject["workspaceConfig"]>["roots"] | undefined,
) {
  return workspaceSelection.mode === "worktree" && !workspaceSelection.worktreePath
    ? preset?.workspace?.mode === "worktree" &&
      preset.workspace.branch === workspaceSelection.branch
      ? presetBaseRefByRootId(
          {
            workspace: "worktree",
            branch: workspaceSelection.branch ?? "",
            branchesByRoot: preset.branchesByRoot,
          },
          roots,
        )
      : restoredPresetBaseRefs(workspaceSelection, roots)
    : undefined;
}

/** Per-root base refs restored from a failed task, still matching the project's current roots. */
function restoredPresetBaseRefs(
  selection: ComposerDraftWorkspaceSelection,
  roots: ReadonlyArray<{ readonly id: string; readonly defaultSelected?: boolean }> | undefined,
): Readonly<Record<string, string>> | undefined {
  const stored = selection.baseRefByRootId;
  if (
    stored === undefined ||
    selection.mode !== "worktree" ||
    selection.worktreePath !== null ||
    !selection.branch?.trim() ||
    !roots?.length
  ) {
    return undefined;
  }
  const selected = roots.filter((root) => root.defaultSelected !== false);
  const candidates = selected.length > 0 ? selected : roots;
  if (candidates.length < 2) return undefined;
  const result: Record<string, string> = {};
  for (const root of candidates) {
    const branch = stored[root.id];
    if (!branch?.trim()) return undefined;
    result[root.id] = branch;
  }
  return result;
}

type NewTaskFlowContextValue = {
  readonly activeNewTask: { readonly pendingKey: string | null } | null;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly routeDraftProjects: ReadonlyArray<EnvironmentProject>;
  readonly projectScopes: ReadonlyArray<HomeProjectScope>;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedProjectKey: string | null;
  readonly selectedModelKey: string | null;
  readonly workspaceMode: WorkspaceMode;
  readonly baseRefByRootId?: Readonly<Record<string, string>> | undefined;
  readonly isGitRepo: boolean;
  readonly isGitRepoKnown: boolean;
  /** The project tracks a Git folder, so a worktree is possible without a Git project folder. */
  readonly tracksGitRepositories: boolean;
  /** The project's tracked Git folders; null while they load. */
  readonly worktreeRepositoryChoices: ReadonlyArray<WorktreeRepositoryChoice> | null;
  readonly refreshWorktreeRepositoryChoices: () => void;
  readonly worktreeRepositorySelection: WorktreeRepositorySelection;
  readonly setWorktreeRepositories: (repositoryPaths: ReadonlyArray<string>) => void;
  readonly canChooseWorkspace: boolean;
  readonly selectedBranchName: string | null;
  readonly selectedWorktreePath: string | null;
  /** Where the draft's agent will run: the selected worktree, else the project root. */
  readonly workspaceCwd: string | null;
  readonly resolveWorkspaceSelection: (
    selection: ComposerDraftWorkspaceSelection | undefined,
  ) => ComposerDraftWorkspaceSelection;
  readonly startFromOrigin: boolean;
  readonly newWorktreesMainBranchOnly: boolean;
  readonly pullRequestReference: string | undefined;
  readonly draftKey: string | null;
  readonly prompt: string;
  readonly hasSecuredKeys: boolean;
  readonly isImportingContext: boolean;
  readonly attachments: ReadonlyArray<DraftComposerAttachment>;
  readonly submitting: boolean;
  readonly branchesLoading: boolean;
  readonly availableBranches: ReadonlyArray<VcsRef>;
  readonly currentCheckoutBranchName: string | null;
  readonly runtimeMode: RuntimeMode;
  /** Explicit Bot supervision for the new thread; absent inherits the environment default. */
  readonly botSupervision: boolean | undefined;
  readonly setBotSupervision: (value: boolean) => void;
  readonly expandedProvider: string | null;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly isPinned: boolean;
  }>;
  readonly otherConnectedEnvironments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly isPinned: boolean;
  }>;
  readonly selectedProject: EnvironmentProject | null;
  /** The machines the selected project's environment links to, whose threads it can read. */
  readonly linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
  readonly isScratchDraft: boolean;
  readonly modelOptions: ReadonlyArray<ModelOption>;
  readonly selectedModel: ModelSelection | null;
  readonly defaultModelUnavailable: boolean;
  readonly selectedModelOption: ModelOption | null;
  readonly selectedProviderStatus: ServerProvider | null;
  readonly providerGroups: ReadonlyArray<ProviderGroup>;
  readonly setProject: (
    project: EnvironmentProject,
    options?: {
      readonly initialScratchTagIds?: ReadonlyArray<TagId> | null;
      readonly keepScratchTags?: boolean;
    },
  ) => boolean;
  /** The flow's project, read when a continuation resumes after an await. */
  readonly getSelectedProjectKey: () => string | null;
  /**
   * The route this flow serves when its draft cannot open: the draft is gone
   * (`missing`) or only its project is (`pickProject`). Only the topmost draft
   * route is served, so a screen compares `draftId` with its own draft id.
   */
  readonly unopenableRouteDraft: {
    readonly draftId: string;
    readonly kind: "missing" | "pickProject";
  } | null;
  readonly selectEnvironment: (environmentId: EnvironmentId) => boolean;
  /** Returns the link update to apply after retargeting, or null if the move must stop. */
  readonly prepareTriageMove: (
    draftKey: string,
    environmentId: EnvironmentId,
    isCurrent: () => boolean,
  ) => Promise<(() => void) | null>;
  readonly switchEnvironment: (environmentId: EnvironmentId) => Promise<boolean>;
  readonly switchingToEnvironmentId: EnvironmentId | null;
  readonly setSelectedModelKey: (
    key: string | null,
    options?: ReadonlyArray<ProviderOptionSelection>,
  ) => void;
  readonly setWorkspaceMode: (mode: WorkspaceMode) => void;
  readonly selectBranch: (branch: VcsRef) => void;
  readonly setStartFromOrigin: (value: boolean) => void;
  readonly buildPendingTaskMessage: (
    metadata: TurnCommandMetadata,
    options?: {
      readonly currentCheckoutBranch?: string | null;
    },
  ) => QueuedThreadMessage | null;
  readonly setPrompt: (value: string) => void;
  readonly replaceAttachments: (attachments: ReadonlyArray<DraftComposerAttachment>) => void;
  /** Appends draft attachments; returns how many the live cap rejected. */
  readonly appendAttachments: (
    attachments: ReadonlyArray<DraftComposerAttachment>,
    insertion?: ComposerDraftInsertion,
  ) => number;
  readonly removeAttachment: (imageId: string) => void;
  readonly clearAttachments: () => void;
  readonly setSubmitting: (value: boolean) => void;
  readonly loadBranches: () => void;
  readonly setRuntimeMode: (value: RuntimeMode) => void;
  readonly setSelectedModelOptions: (
    value: ReadonlyArray<ProviderOptionSelection> | undefined,
  ) => void;
  readonly setExpandedProvider: (value: string | null) => void;
};

const NewTaskFlowContext = React.createContext<NewTaskFlowContextValue | null>(null);

const INTERNAL_T3_BOT_ROOT_PATTERN = /(?:^|[/\\])\.t3(?:[/\\][^/\\]+)*[/\\]bot[/\\]?$/i;
const BOT_FOLDER_SUFFIX_PATTERN = /(?:^|[/\\])bot[/\\]?$/i;

function isInternalBotWorkspaceProject(
  project: Pick<
    EnvironmentProject,
    "environmentId" | "id" | "title" | "workspaceRoot" | "repositoryIdentity" | "isScratch"
  >,
  threads: ReadonlyArray<
    Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId" | "archivedAt">
  >,
  serverConfigs: ReadonlyMap<
    EnvironmentId,
    { readonly settings: ServerSettings; readonly scratchWorkspaceRoot?: string | null }
  >,
): boolean {
  const config = serverConfigs.get(project.environmentId);
  if (isScratchProject(project, config?.scratchWorkspaceRoot) || isScratchLikeProject(project)) {
    return false;
  }
  const workspaceRoot = project.workspaceRoot.trim();
  if (INTERNAL_T3_BOT_ROOT_PATTERN.test(workspaceRoot)) {
    return true;
  }
  if (config?.scratchWorkspaceRoot) {
    const scratchBotRoot = `${config.scratchWorkspaceRoot.replace(/[\\/]+$/, "")}/bot`;
    if (
      normalizeProjectPathForComparison(workspaceRoot) ===
      normalizeProjectPathForComparison(scratchBotRoot)
    ) {
      return true;
    }
  }
  if (project.repositoryIdentity != null) {
    return false;
  }
  const botThreadId = config?.settings.botThreadId ?? null;
  if (
    threads.some(
      (thread) =>
        thread.environmentId === project.environmentId &&
        thread.projectId === project.id &&
        (thread.id === botThreadId || thread.id.startsWith("bot:")),
    )
  ) {
    return true;
  }
  return project.title === "Bot" && BOT_FOLDER_SUFFIX_PATTERN.test(workspaceRoot);
}

/** Excludes internal Bot workspaces from ordinary new-task project lists, even if an accidental thread exists in one. */
export function filterNewTaskNonBotProjects<
  P extends Pick<
    EnvironmentProject,
    "environmentId" | "id" | "title" | "workspaceRoot" | "repositoryIdentity" | "isScratch"
  >,
>(
  rawProjects: readonly P[],
  threads: readonly Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "projectId" | "archivedAt"
  >[],
  serverConfigs: ReadonlyMap<
    EnvironmentId,
    { readonly settings: ServerSettings; readonly scratchWorkspaceRoot?: string | null }
  >,
): P[] {
  return filterMobileNonBotProjects(rawProjects, threads, serverConfigs).filter(
    (project) => !isInternalBotWorkspaceProject(project, threads, serverConfigs),
  );
}

async function createAndWaitForMultiRepoWorkspace<E>(input: {
  readonly create: () => Promise<AtomCommandResult<{ readonly id: ProjectId }, E>>;
  readonly wait: (projectId: ProjectId) => Promise<EnvironmentProject | null>;
}): Promise<
  | { readonly kind: "created"; readonly project: EnvironmentProject | null }
  | {
      readonly kind: "failure";
      readonly result: Extract<
        AtomCommandResult<{ readonly id: ProjectId }, E>,
        { readonly _tag: "Failure" }
      >;
    }
  | { readonly kind: "thrown"; readonly error: unknown }
> {
  try {
    const result = await input.create();
    if (result._tag === "Failure") {
      return { kind: "failure", result };
    }
    const project = await input.wait(result.value.id);
    return { kind: "created", project };
  } catch (error) {
    return { kind: "thrown", error };
  }
}

export function NewTaskFlowProvider(
  props: React.PropsWithChildren<{
    active?: boolean;
    /** Identifies the draft route this flow serves; a new key starts a fresh flow. */
    flowKey?: string;
    routeDraftId?: string;
  }>,
) {
  const m = useMessages();
  const rawProjects = useProjects();
  const messages = useMessages();
  const t = useUiTranslation();
  const threads = useThreadShells();
  const serverConfigs = useServerConfigs();
  const projects = React.useMemo(
    () => filterNewTaskNonBotProjects(rawProjects, threads, serverConfigs),
    [rawProjects, serverConfigs, threads],
  );
  // Bot shares the scratch container when no ordinary scratch thread exists yet, so
  // `filterNewTaskNonBotProjects` hides it from project pickers; route-bound scratch drafts
  // (e.g. tag quick-start or pre-tagged No-project drafts) must still resolve it here,
  // including cached offline scratch entries whose server config has not hydrated yet.
  const routeDraftProjects = React.useMemo(() => {
    const allowed = new Set(projects);
    return rawProjects.filter(
      (project) =>
        allowed.has(project) ||
        isScratchProject(project, serverConfigs.get(project.environmentId)?.scratchWorkspaceRoot) ||
        isScratchLikeProject(project),
    );
  }, [projects, rawProjects, serverConfigs]);
  const { savedConnectionsById } = useSavedRemoteConnections();
  const groupingSettings = useMobileProjectGroupingSettings();

  const projectScopes = sortHomeProjectScopes({
    scopes: buildHomeProjectScopes(
      {
        projects,
        environmentId: null,
        projectGroupingMode: groupingSettings.sidebarProjectGroupingMode,
      },
      messages,
    ),
    threads,
    pendingTasks: [],
    projectSortOrder: "updated_at",
    allProjects: rawProjects,
  });

  const flowKey = props.flowKey ?? INACTIVE_FLOW_KEY;
  const storedFlowState = useAtomValue(newTaskFlowStateAtom(flowKey));
  const draftsLoaded = useAtomValue(composerDraftsLoadedAtom);
  // A draft route opened from a list row, a deep link, or restored state binds
  // its draft here until the flow's first write stores the binding; after that
  // its stamp still tells whether the draft's project is gone.
  const routeDraft = useComposerDraft(props.routeDraftId ?? null);
  // Readiness of the environment the route's draft is stamped to; another
  // environment's projects loading first says nothing about it.
  const stampedEnvironmentId = routeDraft.project?.environmentId ?? null;
  const stampedEnvironmentLoading = useEnvironmentProjectsLoading(stampedEnvironmentId);
  const resolveRoute = (
    flow: NewTaskFlowState,
    loaded: boolean,
    stamp: Parameters<typeof resolveRouteDraft>[0]["stamp"],
  ): RouteDraftResolution =>
    resolveRouteDraft({
      flow,
      routeDraftId: props.routeDraftId,
      draftsLoaded: loaded,
      stamp,
      projects: routeDraftProjects,
      stampedEnvironmentLoading,
    });
  const routeDraftResolution = resolveRoute(storedFlowState, draftsLoaded, routeDraft.project);
  const flowState =
    routeDraftResolution.kind === "open" ? routeDraftResolution.flow : storedFlowState;
  const {
    environmentId: selectedEnvironmentIdOverride,
    draftKey: activeDraftKey,
    submitting,
    expandedProvider,
  } = flowState;
  // Continuations read the flow at use time, with the route's draft applied.
  const readFlow = (): NewTaskFlowState => {
    const stored = readNewTaskFlowState(flowKey);
    const resolution = resolveRoute(
      stored,
      appAtomRegistry.get(composerDraftsLoadedAtom),
      props.routeDraftId === undefined
        ? undefined
        : getComposerDraftSnapshot(props.routeDraftId).project,
    );
    return resolution.kind === "open" ? resolution.flow : stored;
  };
  // Every flow write stores the route's draft binding along with it, so the
  // binding outlives the draft's project stamp (submit clears it).
  const updateFlow = (patch: Partial<NewTaskFlowState>) =>
    updateNewTaskFlowState(flowKey, { ...readFlow(), ...patch });
  // A draft's project stamp is the selection: picking a project writes it, and uploads and
  // the send read it, so the screen cannot show one project while the draft holds another.
  // Resolve against `routeDraftProjects` so an internal Bot project can never be selected.
  const { draftStamp, lockedEnvironmentId, hasSecuredKeys, isImportingContext } =
    useDraftEnvironmentLock(activeDraftKey);
  const stampedProject =
    draftStamp === undefined
      ? undefined
      : routeDraftProjects.find(
          (project) =>
            project.environmentId === draftStamp.environmentId &&
            project.id === draftStamp.projectId,
        );
  const flowProjectFilteredOut =
    flowState.projectKey !== null &&
    rawProjects.some(
      (project) => scopedProjectKey(project.environmentId, project.id) === flowState.projectKey,
    ) &&
    !routeDraftProjects.some(
      (project) => scopedProjectKey(project.environmentId, project.id) === flowState.projectKey,
    );
  const selectedProjectKey = stampedProject
    ? scopedProjectKey(stampedProject.environmentId, stampedProject.id)
    : flowProjectFilteredOut
      ? null
      : flowState.projectKey;
  const selectedEnvironmentId =
    lockedEnvironmentId ??
    stampedProject?.environmentId ??
    (selectedEnvironmentIdOverride !== null &&
    projects.some((project) => project.environmentId === selectedEnvironmentIdOverride)
      ? selectedEnvironmentIdOverride
      : (projects[0]?.environmentId ?? null));
  const projectsForEnvironment = pipe(
    projects,
    Arr.filter((project) => project.environmentId === selectedEnvironmentId),
  );

  // A route draft still waiting for its environment, or for a project to replace
  // its removed one, has no project: the fallback could send it somewhere else.
  const routeDraftAwaitsProject =
    routeDraftResolution.kind === "pending" ||
    routeDraftResolution.kind === "pickProject" ||
    (lockedEnvironmentId !== null && !stampedProject);
  const selectedProject = routeDraftAwaitsProject
    ? null
    : (stampedProject ??
      projectsForEnvironment.find(
        (project) => scopedProjectKey(project.environmentId, project.id) === selectedProjectKey,
      ) ??
      projectsForEnvironment[0] ??
      null);

  const linkedEnvironments = useLinkedEnvironments(selectedProject?.environmentId ?? null);
  const storedStickyModelSelection = useStickyComposerModelSelection();
  const modelSelectionNow = useNowMinuteMs();
  const projectDefaults = useNewTaskProjectDefaults(selectedProject);
  const isScratchDraft = projectDefaults.isScratch;
  const { connectedEnvironments } = useRemoteConnectionStatus();
  // A bound draft keeps its content while it waits for its project to be picked again.
  const selectedProjectDraftKey =
    selectedProject || routeDraftAwaitsProject ? activeDraftKey : null;
  const activePendingKey =
    props.active === false
      ? null
      : props.routeDraftId
        ? `draft-task:${props.routeDraftId}`
        : selectedProjectDraftKey
          ? `draft-task:${selectedProjectDraftKey}`
          : null;
  const activeNewTask = props.active === false ? null : { pendingKey: activePendingKey };
  const selectedProjectDraft = useComposerDraft(selectedProjectDraftKey);
  const prompt = selectedProjectDraft.text;
  const attachments = selectedProjectDraft.attachments;
  const projectGitStatus = useEnvironmentQuery(
    props.active !== false && selectedProject !== null && selectedProject.workspaceRoot !== ""
      ? vcsEnvironment.status({
          environmentId: selectedProject.environmentId,
          input: { cwd: selectedProject.workspaceRoot },
        })
      : null,
  );
  const currentCheckoutBranchName = projectGitStatus.data?.refName ?? null;
  // The unfiltered ref list also provides repository capability while offline.
  const projectBranches = useBranches({
    environmentId: selectedProject?.environmentId ?? null,
    cwd: selectedProject?.workspaceRoot || null,
  });
  const knownIsGitRepo = projectGitStatus.data?.isRepo ?? projectBranches.data?.isRepo ?? null;
  const isGitRepo = knownIsGitRepo ?? true;
  const multiRoot = (selectedProject?.workspaceConfig?.roots.length ?? 0) >= 2;
  const {
    choices: worktreeRepositoryChoices,
    tracksGitRepositories,
    refresh: refreshWorktreeRepositoryChoices,
  } = useWorktreeRepositoryChoices(props.active === false ? null : selectedProject);
  const projectSettings = projectDefaults.projectSettings;
  const newWorktreesMainBranchOnly = projectSettings.settings.newWorktreesMainBranchOnly;
  const canChooseWorkspace = !isScratchDraft;
  const defaultWorkspaceMode: WorkspaceMode = projectDefaults.defaultWorkspaceMode;
  const branchState = usePaginatedBranches({
    environmentId: selectedProject?.environmentId ?? null,
    cwd: selectedProject?.workspaceRoot || null,
  });
  const branchesLoading = branchState.isPending && branchState.data === null;
  const allBranchRefs = branchState.refs;
  const resolveWorkspaceSelection = (selection: ComposerDraftWorkspaceSelection | undefined) =>
    resolveNewTaskDraftWorkspace({
      selection,
      canChooseWorkspace,
      defaultMode: defaultWorkspaceMode,
      defaultModeSettled: projectDefaults.defaultWorkspaceModeSettled,
      isGitRepo,
      multiRoot,
      tracksGitRepositories,
      branches: allBranchRefs,
      projectCwd: selectedProject?.workspaceRoot ?? null,
      mainBranchOnly: newWorktreesMainBranchOnly,
      presetApplied: !!selectedProjectDraft.preset,
    });
  const workspaceSelection = resolveWorkspaceSelection(selectedProjectDraft.workspaceSelection);
  const baseRefByRootId = resolvePresetBranches(
    workspaceSelection,
    selectedProjectDraft.preset,
    selectedProject?.workspaceConfig?.roots,
  );
  const workspaceMode = workspaceSelection.mode;
  const availableBranches = pipe(
    allBranchRefs,
    Arr.filter(
      (branch) =>
        !branch.isRemote &&
        (workspaceMode !== "worktree" ||
          !newWorktreesMainBranchOnly ||
          isMainOrMasterBranch(branch.name)),
    ),
  );
  const selectedBranchName = workspaceSelection.branch;
  const selectedWorktreePath = workspaceSelection.worktreePath;
  // A new worktree does not exist yet, so the project root stands in for it.
  const workspaceCwd =
    (workspaceMode === "worktree"
      ? selectedProject?.workspaceRoot
      : (selectedWorktreePath ?? selectedProject?.workspaceRoot)) || null;
  const selectedEnvironmentServerConfig = serverConfigForCwd(
    projectDefaults.serverConfig,
    workspaceCwd,
  );
  // Keep the user's explicit choice separate from the resolved display value:
  // only the explicit flag is ever written back to the draft, so the resolved
  // value keeps tracking the server setting when the config loads late.
  const draftStartFromOrigin = selectedProjectDraft.workspaceSelection?.startFromOrigin;
  const draftRepositories = workspaceSelection.repositories;
  const worktreeRepositorySelection = resolveWorktreeRepositorySelection(
    { choices: worktreeRepositoryChoices, chosen: draftRepositories },
    messages,
  );
  const startFromOrigin =
    (isGitRepo || multiRoot) &&
    (draftStartFromOrigin ?? projectSettings.settings.newWorktreesStartFromOrigin);
  const defaultRuntimeMode = projectSettings.settings.defaultRuntimeMode;
  const managedPolicy = selectedEnvironmentServerConfig?.managedPolicy;
  const runtimeMode = resolveNewThreadRuntimeMode(
    selectedProjectDraft.runtimeMode,
    defaultRuntimeMode,
    managedPolicy,
  );

  const requireMultipleRoots = workspaceConfigRequiresMultipleRoots(
    selectedProject?.workspaceConfig,
  );
  // Antigravity keeps unavailable selections so sign-out or a catalog change
  // cannot switch the user's model.
  const draftModelSelection = resolveSelectableModelSelection(
    selectedEnvironmentServerConfig,
    selectedProjectDraft.modelSelection ?? null,
    selectedProject?.id ?? null,
    requireMultipleRoots,
  );
  const { resolved: configuredModel } = savedThreadDefault(
    projectSettings.settings,
    selectedProject?.id ?? null,
  );
  const defaultModelUnavailable =
    draftModelSelection === null &&
    configuredModel !== null &&
    !configuredModel.virtualModelId &&
    selectedEnvironmentServerConfig != null &&
    !availableThreadModel(
      selectedEnvironmentServerConfig,
      selectedProject?.id ?? null,
      configuredModel,
      requireMultipleRoots,
    );
  const projectDefaultModelSelection =
    resolveSelectableModelSelection(
      selectedEnvironmentServerConfig,
      configuredModel,
      selectedProject?.id ?? null,
      requireMultipleRoots,
    ) ?? configuredModel;
  const stickyModelSelection = resolveDefaultableModelSelection(
    selectedEnvironmentServerConfig,
    storedStickyModelSelection,
    selectedProject?.id ?? null,
    requireMultipleRoots,
  );
  const modelOptions = buildModelOptions(
    selectedEnvironmentServerConfig,
    draftModelSelection ?? projectDefaultModelSelection ?? stickyModelSelection,
    undefined,
    selectedProject?.id ?? null,
    false,
    requireMultipleRoots,
  );

  const selectedDefaultModel = resolveNewTaskModelSelection({
    draftSelection: draftModelSelection,
    projectDefaultSelection: projectDefaultModelSelection,
    stickySelection: stickyModelSelection,
    modelOptions,
  });
  const selectedModel = resolveNewThreadModelSelection({
    defaultSelection: selectedDefaultModel,
    explicitSelection:
      draftModelSelection ?? (projectDefaultModelSelection ? null : stickyModelSelection),
    fallbackSelection: defaultModelUnavailable
      ? null
      : (selectedEnvironmentServerConfig?.settings.fallbackModelSelection ?? null),
    providers: selectedEnvironmentServerConfig?.providers ?? [],
    ...(selectedEnvironmentServerConfig ? { settings: projectSettings.settings } : {}),
    projectId: selectedProject?.id ?? null,
    now: modelSelectionNow,
  }).selection;
  const selectedModelKey = selectedModel
    ? `${selectedModel.instanceId}:${selectedModel.model}`
    : null;

  const selectedModelOption =
    modelOptions.find(
      (option) =>
        selectedModel &&
        option.selection.instanceId === selectedModel.instanceId &&
        option.selection.model === selectedModel.model,
    ) ?? null;
  const selectedProviderStatus =
    selectedEnvironmentServerConfig?.providers.find(
      (provider) => provider.instanceId === selectedModel?.instanceId,
    ) ?? null;
  const setSelectedModelKey = (
    key: string | null,
    options?: ReadonlyArray<ProviderOptionSelection>,
  ) => {
    if (!key || !selectedProjectDraftKey) {
      return;
    }
    const option = modelOptions.find((candidate) => candidate.key === key);
    if (!option) {
      return;
    }
    const selection = normalizeSelectionOptions(
      options ? { ...option.selection, options } : withRememberedModelOptions(option.selection),
      option.providerDriver,
      option.capabilities,
    );
    rememberModelOptions(selection);
    updateComposerDraftSettings(selectedProjectDraftKey, { modelSelection: selection });
    setStickyComposerModelSelection(selection);
  };
  const setSelectedModelOptions = (options: ReadonlyArray<ProviderOptionSelection> | undefined) => {
    if (!selectedModel || !selectedProjectDraftKey) {
      return;
    }
    const nextSelection: ModelSelection = options
      ? { ...selectedModel, options }
      : {
          instanceId: selectedModel.instanceId,
          model: selectedModel.model,
        };
    rememberModelOptions(nextSelection);
    updateComposerDraftSettings(selectedProjectDraftKey, {
      modelSelection: nextSelection,
    });
    setStickyComposerModelSelection(nextSelection);
  };

  const providerGroups = groupByProvider(modelOptions);
  const setPrompt = (value: string) => {
    if (!selectedProjectDraftKey) {
      return;
    }
    setComposerDraftText(selectedProjectDraftKey, value);
  };
  const replaceAttachments = (nextAttachments: ReadonlyArray<DraftComposerAttachment>) => {
    if (!selectedProjectDraftKey) {
      return;
    }
    replaceComposerDraftAttachments(selectedProjectDraftKey, nextAttachments);
  };
  const appendAttachments = (
    nextAttachments: ReadonlyArray<DraftComposerAttachment>,
    insertion?: ComposerDraftInsertion,
  ): number => {
    if (!selectedProjectDraftKey) {
      return 0;
    }
    return appendComposerDraftAttachments(selectedProjectDraftKey, nextAttachments, {
      appendReference: true,
      skipImageReferencesWithoutText: true,
      insertion,
    });
  };
  const removeAttachment = (imageId: string) => {
    if (!selectedProjectDraftKey) {
      return;
    }
    removeComposerDraftAttachment(selectedProjectDraftKey, imageId);
  };
  const clearAttachments = () => {
    if (!selectedProjectDraftKey) {
      return;
    }
    replaceComposerDraftAttachments(selectedProjectDraftKey, []);
  };

  const isCrossEnvironmentSecuredDraft = (targetEnvironmentId: EnvironmentId) => {
    const { draftKey } = readFlow();
    const lockedEnvironmentId = draftKey === null ? null : getLockedDraftEnvironmentId(draftKey);
    return lockedEnvironmentId !== null && targetEnvironmentId !== lockedEnvironmentId;
  };

  const carryDraftContentTo = (
    project: EnvironmentProject,
    options?: Parameters<typeof retargetNewTaskDraft>[2] & {
      readonly initialScratchTagIds?: ReadonlyArray<TagId> | null;
    },
  ): string | null => {
    const target = { environmentId: project.environmentId, projectId: project.id };
    const current = readFlow().draftKey;
    if (current !== null && isNewTaskDraftKey(current)) {
      const currentEnvironmentId = getComposerDraftSnapshot(current).project?.environmentId;
      if (!retargetNewTaskDraft(current, target, options)) return null;
      if (currentEnvironmentId !== undefined && currentEnvironmentId !== project.environmentId) {
        abortComposerDraftOperations(current);
      }
      if (options?.initialScratchTagIds !== undefined) {
        setComposerDraftInitialScratchTagIds(current, options.initialScratchTagIds);
      }
      return current;
    }
    return createNewTaskDraft(
      target,
      options?.initialScratchTagIds !== undefined
        ? { initialScratchTagIds: options.initialScratchTagIds }
        : undefined,
    );
  };

  const [switchingToEnvironmentId, setSwitchingToEnvironmentId] = useState<EnvironmentId | null>(
    null,
  );
  const latestSwitchRef = useRef<{
    readonly environmentId: EnvironmentId;
    readonly flowKey: string;
  } | null>(null);
  const clearPendingSwitch = () => {
    latestSwitchRef.current = null;
    setSwitchingToEnvironmentId(null);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidate any in-flight machine switch when the provider switches to another draft flow or unmounts
  useLayoutEffect(() => {
    if (latestSwitchRef.current !== null && latestSwitchRef.current.flowKey !== flowKey) {
      latestSwitchRef.current = null;
      setSwitchingToEnvironmentId(null);
    }
    return () => {
      latestSwitchRef.current = null;
      setSwitchingToEnvironmentId(null);
    };
  }, [flowKey]);

  const isDisallowedBotTarget = (project: EnvironmentProject) => {
    const config = serverConfigs.get(project.environmentId);
    if (isScratchProject(project, config?.scratchWorkspaceRoot) || isScratchLikeProject(project)) {
      return false;
    }
    if (isInternalBotWorkspaceProject(project, threads, serverConfigs)) {
      return true;
    }
    const inRaw = rawProjects.some(
      (candidate) =>
        candidate.environmentId === project.environmentId && candidate.id === project.id,
    );
    if (!inRaw) return false;
    return !routeDraftProjects.some(
      (candidate) =>
        candidate.environmentId === project.environmentId && candidate.id === project.id,
    );
  };

  const setProject = (
    project: EnvironmentProject,
    options?: {
      readonly initialScratchTagIds?: ReadonlyArray<TagId> | null;
      readonly keepScratchTags?: boolean;
    },
  ): boolean => {
    clearPendingSwitch();
    if (isDisallowedBotTarget(project)) return false;
    const draftKey = carryDraftContentTo(project, options);
    if (draftKey === null) return false;
    updateFlow({
      draftKey,
      environmentId: project.environmentId,
      projectKey: scopedProjectKey(project.environmentId, project.id),
    });
    return true;
  };

  const selectEnvironment = (environmentId: EnvironmentId): boolean => {
    if (isCrossEnvironmentSecuredDraft(environmentId)) {
      clearPendingSwitch();
      return false;
    }
    clearPendingSwitch();
    const targetProjects = projects.filter((project) => project.environmentId === environmentId);
    const targetScratchRoot = serverConfigs.get(environmentId)?.scratchWorkspaceRoot;
    const nonScratchTargetProjects = targetProjects.filter(
      (project) => !isScratchProject(project, targetScratchRoot) && !isScratchLikeProject(project),
    );
    const match = resolveEnvironmentProjectMatch(
      nonScratchTargetProjects.length > 0 ? nonScratchTargetProjects : targetProjects,
      selectedProject,
    );
    if (!match) {
      return false;
    }
    const sameRepository = isSameRepository(match, selectedProject);
    const matchesCurrentProject =
      sameRepository ||
      (selectedProject !== null &&
        !isMultiRepoSession(selectedProject) &&
        (selectedProject.repositoryIdentity == null || match.repositoryIdentity == null) &&
        ((workspaceFolderName(selectedProject.workspaceRoot) !== null &&
          workspaceFolderName(match.workspaceRoot) ===
            workspaceFolderName(selectedProject.workspaceRoot)) ||
          match.title === selectedProject.title));
    const draftKey = carryDraftContentTo(match, {
      // A name or title match may be another repository, which must not receive the PR checkout.
      keepPullRequestWorkspace: sameRepository,
      keepWorktreeBase: matchesCurrentProject,
    });
    if (draftKey === null) return false;
    updateFlow({
      draftKey,
      environmentId,
      projectKey: scopedProjectKey(match.environmentId, match.id),
    });
    const base = newWorktreeBase(getComposerDraftSnapshot(draftKey).workspaceSelection);
    if (base === null || match.workspaceRoot === "") return true;
    // A base the destination lacks falls back to its default branch.
    void readRefExists(appAtomRegistry, vcsEnvironment.readRefs, {
      environmentId: match.environmentId,
      cwd: match.workspaceRoot,
      name: base,
    }).then((exists) => {
      const { project, workspaceSelection } = getComposerDraftSnapshot(draftKey);
      if (
        exists !== false ||
        workspaceSelection === undefined ||
        project?.environmentId !== match.environmentId ||
        project.projectId !== match.id ||
        newWorktreeBase(workspaceSelection) !== base
      )
        return;
      const { baseRefByRootId: _baseRefByRootId, ...selection } = workspaceSelection;
      updateComposerDraftSettings(draftKey, {
        workspaceSelection: { ...selection, branch: null },
      });
    });
    return true;
  };

  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const groupAttemptsRef = useRef(
    new Map<string, { readonly projectId: ProjectId; readonly commandId: CommandId }>(),
  );
  const prepareTriage = usePrepareTriage();
  const prepareTriageMove = async (
    draftKey: string,
    environmentId: EnvironmentId,
    isCurrent: () => boolean,
  ) => {
    const triage = await prepareTriage(environmentId);
    if (!isCurrent()) return null;
    if (triage._tag === "Failure") {
      if (!isAtomCommandInterrupted(triage)) {
        Dialog.alert(
          m(msg("Could not switch machine")),
          errorDisplayMessage(squashAtomCommandFailure(triage), m) ??
            m(msg("The server could not prepare triage.")),
        );
      }
      return null;
    }
    // Only replace the link once the draft moved, keeping edits made while we waited.
    return () => {
      const { project, text } = getComposerDraftSnapshot(draftKey);
      if (project?.environmentId !== environmentId) return;
      const nextText = replaceTriagePlaybookLink(text, triage.value.prompt);
      if (nextText !== text) setComposerDraftText(draftKey, nextText);
    };
  };
  const switchToDraftEnvironment = async (
    environmentId: EnvironmentId,
    target: "project" | "scratch" | ResolvedDraftProjectSelection<EnvironmentProject>,
  ): Promise<boolean> => {
    const { draftKey, projectKey } = readFlow();
    const shouldPrepareTriage =
      draftKey !== null && isTriagePrompt(getComposerDraftSnapshot(draftKey).text);
    if (!shouldPrepareTriage) {
      if (target === "project") return selectEnvironment(environmentId);
      if (typeof target !== "string" && target.kind !== "adhoc-group") {
        return setProject(target.project);
      }
    }
    const activeSwitch = latestSwitchRef.current;
    if (activeSwitch?.flowKey === flowKey && activeSwitch.environmentId === environmentId) {
      return false;
    }
    const request = { environmentId, flowKey };
    latestSwitchRef.current = request;
    setSwitchingToEnvironmentId(environmentId);
    const isCurrent = () => {
      if (latestSwitchRef.current !== request) return false;
      const current = readFlow();
      return (
        current.projectKey === projectKey &&
        current.draftKey === draftKey &&
        !isCrossEnvironmentSecuredDraft(environmentId)
      );
    };
    const move = async () => {
      const applyTriage = shouldPrepareTriage
        ? await prepareTriageMove(draftKey, environmentId, isCurrent)
        : undefined;
      if (applyTriage === null || !isCurrent()) return false;
      if (target === "project") {
        if (!selectEnvironment(environmentId)) return false;
      } else if (target === "scratch") {
        const result = await openScratch({ environmentId, input: {} });
        if (!isCurrent()) return false;
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            Dialog.alert(
              m(msg("Could not switch machine")),
              errorDisplayMessage(squashAtomCommandFailure(result), m) ??
                m(msg("The folder for threads without a project could not be created.")),
            );
          }
          return false;
        }
        const targetSupportsTags =
          serverConfigs.get(environmentId)?.environment?.capabilities?.repositoryTags === true;
        if (!setProject(result.value, targetSupportsTags ? { keepScratchTags: true } : undefined)) {
          return false;
        }
      } else if (target.kind !== "adhoc-group") {
        if (!setProject(target.project)) return false;
      } else {
        const attemptKey = JSON.stringify([
          environmentId,
          target.flattened.roots
            .map((root) =>
              JSON.stringify([
                normalizeProjectPathForComparison(root.sourcePath),
                root.accessIntent,
                root.defaultBaseRef ?? "HEAD",
              ]),
            )
            .sort(),
        ]);
        let attempt = groupAttemptsRef.current.get(attemptKey);
        if (!attempt) {
          attempt = {
            projectId: ProjectId.make(uuidv4()),
            commandId: CommandId.make(uuidv4()),
          };
          groupAttemptsRef.current.set(attemptKey, attempt);
        }
        const outcome = await createAndWaitForMultiRepoWorkspace({
          create: () =>
            createProject({
              environmentId,
              input: {
                ...workspaceCreateInput({
                  projectId: attempt.projectId,
                  title: target.title,
                  roots: target.flattened.roots,
                  legacyPrimaryRoot:
                    serverConfigs.get(environmentId)?.environment.capabilities.repositoryTags !==
                    true,
                }),
                commandId: attempt.commandId,
              },
            }),
          wait: (projectId) => waitForProject({ environmentId, projectId }, 15_000),
        });
        if (outcome.kind === "created" && outcome.project !== null) {
          groupAttemptsRef.current.delete(attemptKey);
        }
        if (!isCurrent()) return false;
        if (outcome.kind === "failure") {
          if (!isAtomCommandInterrupted(outcome.result)) {
            const error = squashAtomCommandFailure(outcome.result);
            Dialog.alert(
              m(msg("Could not switch machine")),
              errorDisplayMessage(error, m) ?? m(msg("An error occurred.")),
            );
          }
          return false;
        }
        if (outcome.kind === "thrown") {
          Dialog.alert(
            m(msg("Could not switch machine")),
            errorDisplayMessage(outcome.error, m) ?? m(msg("An error occurred.")),
          );
          return false;
        }
        if (!outcome.project) {
          Dialog.alert(
            m(msg("Could not switch machine")),
            m(msg("The workspace is not available on this device yet. Try again.")),
          );
          return false;
        }
        if (!setProject(outcome.project)) return false;
      }
      applyTriage?.();
      return true;
    };
    return move().finally(() => {
      if (latestSwitchRef.current === request) clearPendingSwitch();
    });
  };
  const switchEnvironment = async (environmentId: EnvironmentId): Promise<boolean> => {
    if (environmentId === selectedEnvironmentId) {
      clearPendingSwitch();
      return true;
    }
    if (isCrossEnvironmentSecuredDraft(environmentId)) {
      clearPendingSwitch();
      return false;
    }
    const targetEnvironment = connectedEnvironments.find(
      (environment) => environment.environmentId === environmentId,
    );
    const targetHasScratch =
      availableScratchWorkspaceRoot(
        targetEnvironment?.connectionState,
        serverConfigs.get(environmentId),
      ) !== null;
    const targetHasProjects = projects.some((project) => project.environmentId === environmentId);
    if (!isScratchDraft) {
      if (selectedProject !== null && isMultiRepoSession(selectedProject)) {
        const required = resolveRequiredSessionRepositories({
          activeProject: selectedProject,
          allProjects: projects,
        });
        const targetServerConfig = serverConfigs.get(environmentId);
        const match =
          required?.kind === "portable"
            ? resolveTargetEnvironmentSessionMatch({
                required: required.repositories,
                targetEnvironmentId: environmentId,
                allProjects: projects,
                sameFolder: true,
                supportsMultiRepositoryWorkspaces:
                  targetServerConfig?.environment.capabilities.multiRepositoryWorkspaces === true,
                canCreateWorkspace: readEnvironmentScope(
                  environmentId,
                  AuthOrchestrationOperateScope,
                ),
                includeSetupScripts: readEnvironmentScope(environmentId, AuthSettingsWriteScope),
                allowCustomRootCompose: true,
              })
            : null;
        if (match !== null) return switchToDraftEnvironment(environmentId, match);
      }
      if (targetHasProjects) return switchToDraftEnvironment(environmentId, "project");
      if (!targetHasScratch) {
        clearPendingSwitch();
        Dialog.alert(
          m(msg("Could not switch machine")),
          m(msg("This environment has no projects yet.")),
        );
        return false;
      }
    }
    const projectsOnly = targetEnvironment !== undefined && !targetHasScratch && targetHasProjects;
    return switchToDraftEnvironment(environmentId, projectsOnly ? "project" : "scratch");
  };

  const setWorkspaceMode = (mode: WorkspaceMode) => {
    if (!selectedProjectDraftKey) {
      return;
    }
    if (!selectedProject) {
      return;
    }
    const localSelection = resolveNewTaskLocalWorkspaceSelection({
      branches: availableBranches,
    });
    updateComposerDraftSettings(selectedProjectDraftKey, {
      workspaceSelection: {
        mode,
        branch: mode === "local" ? localSelection.branch : selectedBranchName,
        worktreePath: mode === "local" ? localSelection.worktreePath : selectedWorktreePath,
        ...(draftStartFromOrigin !== undefined ? { startFromOrigin: draftStartFromOrigin } : {}),
        ...(draftRepositories !== undefined ? { repositories: draftRepositories } : {}),
        // Refs have not named the current branch yet; the selection follows it.
        ...(mode === "local" && localSelection.awaitsCurrentBranch
          ? { followsCurrentCheckout: true }
          : {}),
      },
    });
  };

  const selectBranch = (branch: VcsRef) => {
    if (!selectedProject || !selectedProjectDraftKey) {
      return;
    }
    updateComposerDraftSettings(selectedProjectDraftKey, {
      workspaceSelection: {
        mode: workspaceMode,
        branch: branch.name,
        worktreePath: resolveNewTaskBranchWorktreePath({
          workspaceMode,
          projectCwd: selectedProject.workspaceRoot,
          branchWorktreePath: branch.worktreePath,
        }),
        ...(draftStartFromOrigin !== undefined ? { startFromOrigin: draftStartFromOrigin } : {}),
        ...(draftRepositories !== undefined ? { repositories: draftRepositories } : {}),
      },
    });
  };

  const setStartFromOrigin = (value: boolean) => {
    if (!selectedProjectDraftKey) {
      return;
    }
    updateComposerDraftSettings(selectedProjectDraftKey, {
      workspaceSelection: {
        mode: workspaceMode,
        branch: selectedBranchName,
        worktreePath: selectedWorktreePath,
        startFromOrigin: value,
        ...(workspaceSelection.baseRefByRootId
          ? { baseRefByRootId: workspaceSelection.baseRefByRootId }
          : {}),
        ...(draftRepositories !== undefined ? { repositories: draftRepositories } : {}),
        ...(selectedBranchName === null && workspaceSelection.followsCurrentCheckout
          ? { followsCurrentCheckout: true }
          : {}),
      },
    });
  };

  const setWorktreeRepositories = (repositoryPaths: ReadonlyArray<string>) => {
    if (!selectedProjectDraftKey) {
      return;
    }
    // The stored selection, not the resolved one: a derived base branch stays derived.
    const stored = canChooseWorkspace ? selectedProjectDraft.workspaceSelection : undefined;
    updateComposerDraftSettings(selectedProjectDraftKey, {
      workspaceSelection: {
        ...(stored ?? { mode: workspaceMode, branch: null, worktreePath: null }),
        repositories: repositoryPaths,
      },
    });
  };

  const refreshBranches = branchState.refresh;
  const loadBranches = () => {
    if (!selectedProject) {
      return;
    }
    setPendingConnectionError(null);
    refreshBranches();
  };

  const setRuntimeMode = (value: RuntimeMode) => {
    if (selectedProjectDraftKey) {
      updateComposerDraftSettings(selectedProjectDraftKey, { runtimeMode: value });
    }
  };

  const setBotSupervision = (value: boolean) => {
    if (selectedProjectDraftKey) {
      const defaultSupervision = selectedEnvironmentServerConfig?.settings.botGlobalSupervision;
      updateComposerDraftSettings(selectedProjectDraftKey, {
        botSupervision: value === defaultSupervision ? undefined : value,
      });
    }
  };

  const worktreeCreation = (chosen: ReadonlyArray<string> | undefined) => {
    const repositories = resolveWorktreeRepositorySelection({
      choices: worktreeRepositoryChoices,
      chosen,
    }).strategyRepositories;
    return {
      ...(repositories === undefined
        ? {}
        : { repositories: repositories.map((repository) => repository.path) }),
      ...(isGitRepo ? {} : { startsFromRepositoryDefaults: true }),
    };
  };

  const buildPendingTaskMessage = (
    metadata: TurnCommandMetadata,
    options?: { readonly currentCheckoutBranch?: string | null },
  ): QueuedThreadMessage | null => {
    if (!selectedProject || !selectedProjectDraftKey || defaultModelUnavailable) {
      return null;
    }
    const draft = getComposerDraftSnapshot(selectedProjectDraftKey);
    if (
      appAtomRegistry.get(composerContextImportsAtom)[selectedProjectDraftKey] ||
      draft.project?.environmentId !== selectedProject.environmentId ||
      draft.project.projectId !== selectedProject.id
    ) {
      return null;
    }
    const text = trimMessageText(draft.text);
    const draftModelSelection =
      resolveSelectableModelSelection(
        selectedEnvironmentServerConfig,
        draft.modelSelection ?? null,
        selectedProject.id,
      ) ?? selectedModel;
    if (
      draftModelSelection &&
      "virtualModelId" in draftModelSelection &&
      typeof draftModelSelection.virtualModelId === "string"
    ) {
      const id = draftModelSelection.virtualModelId;
      setPendingConnectionError(
        t('Virtual model "{model}" is not bound. Configure it in Settings → Providers.', {
          model: projectSettings.settings.virtualModels?.[id]?.name ?? virtualModelName(id, t),
        }),
      );
      return null;
    }
    if ((text.length === 0 && draft.attachments.length === 0) || !draftModelSelection) {
      return null;
    }
    if (
      threadContextsOutsideEnvironment({
        text: draft.text,
        records: draft.context?.records ?? [],
        environmentId: selectedProject.environmentId,
        linkedEnvironments,
      }).length > 0
    ) {
      return null;
    }
    const workspaceSelection = resolveWorkspaceSelection(draft.workspaceSelection);
    const mode = workspaceSelection.mode;
    const creationBranch = resolveProjectThreadCreationBranch({
      workspaceMode: mode,
      selectedBranch: workspaceSelection?.branch ?? null,
      currentCheckoutBranch: options?.currentCheckoutBranch ?? null,
    });
    const presetBranches = resolvePresetBranches(
      workspaceSelection,
      draft.preset,
      selectedProject.workspaceConfig?.roots,
    );
    return {
      environmentId: selectedProject.environmentId,
      threadId: ThreadId.make(metadata.threadId),
      messageId: MessageId.make(metadata.messageId),
      commandId: CommandId.make(metadata.commandId),
      text,
      attachments: draft.attachments,
      context: draft.context,
      modelSelection: draftModelSelection,
      runtimeMode: resolveNewThreadRuntimeMode(
        draft.runtimeMode,
        defaultRuntimeMode,
        managedPolicy,
      ),
      interactionMode: draft.preset
        ? (draft.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE)
        : DEFAULT_PROVIDER_INTERACTION_MODE,
      creation: {
        projectId: selectedProject.id,
        projectTitle: selectedProject.title,
        projectCwd: selectedProject.workspaceRoot,
        workspaceMode: mode,
        ...(mode === "worktree" && workspaceSelection?.pullRequestReference
          ? { pullRequestReference: workspaceSelection.pullRequestReference }
          : {}),
        // Queued local tasks use drain-time checkout; snapshot branches only for immediate sends or explicit choices.
        branch: creationBranch,
        worktreePath: mode === "worktree" ? null : (workspaceSelection?.worktreePath ?? null),
        ...(workspaceSelection.startFromOrigin !== undefined || startFromOrigin
          ? { startFromOrigin: workspaceSelection.startFromOrigin ?? startFromOrigin }
          : {}),
        ...(mode === "worktree" ? worktreeCreation(workspaceSelection.repositories) : {}),
        ...(presetBranches ? { baseRefByRootId: presetBranches } : {}),
        ...(draft.botSupervision !== undefined ? { botSupervision: draft.botSupervision } : {}),
        ...(selectedProject.isScratch === true &&
        draft.initialScratchTagIds !== undefined &&
        draft.initialScratchTagIds.length > 0
          ? { initialScratchTagIds: [...draft.initialScratchTagIds] }
          : {}),
      },
      sourceDraftKey: selectedProjectDraftKey,
      createdAt: metadata.createdAt,
    };
  };

  const canCreateWorkspaceEnvironments = useEnvironmentsWithScope(
    connectedEnvironments,
    AuthOrchestrationOperateScope,
  );
  const scratchEnvironments = connectedEnvironments.filter(
    (environment) =>
      availableScratchWorkspaceRoot(
        environment.connectionState,
        serverConfigs.get(environment.environmentId),
      ) !== null,
  );

  const selectedRepositoryKey = selectedProject?.repositoryIdentity
    ? repositoryGroupingKeyOf(selectedProject.repositoryIdentity)
    : null;
  const selectedWorkspaceBasename = selectedProject
    ? workspaceFolderName(selectedProject.workspaceRoot)
    : null;
  const selectedProjectTitle = selectedProject?.title ?? null;
  const environments = (() => {
    if (isScratchDraft) {
      return scratchEnvironments.map((environment) => ({
        environmentId: environment.environmentId,
        environmentLabel: environment.environmentLabel,
        isPinned: environment.isPinned,
      }));
    }
    const pinnedById = new Map(
      connectedEnvironments.map((environment) => [environment.environmentId, environment.isPinned]),
    );
    const seen = new Set<EnvironmentId>();
    const result: Array<{
      readonly environmentId: EnvironmentId;
      readonly environmentLabel: string;
      readonly isPinned: boolean;
    }> = [];
    const pushEnvironment = (environmentId: EnvironmentId) => {
      if (seen.has(environmentId)) return;
      const environment = savedConnectionsById[environmentId];
      if (!environment) return;
      seen.add(environmentId);
      result.push({
        environmentId,
        environmentLabel: environment.environmentLabel,
        isPinned: pinnedById.get(environmentId) === true,
      });
    };
    if (selectedProject !== null && isMultiRepoSession(selectedProject)) {
      pushEnvironment(selectedProject.environmentId);
      const projectsByEnv = groupProjectsByEnvironment(projects);
      const required = resolveRequiredSessionRepositories({
        activeProject: selectedProject,
        allProjects: projectsByEnv.get(selectedProject.environmentId) ?? [],
      });
      if (required?.kind === "portable") {
        for (const environment of Object.values(savedConnectionsById)) {
          if (seen.has(environment.environmentId)) continue;
          const match = resolveTargetEnvironmentSessionMatch({
            required: required.repositories,
            targetEnvironmentId: environment.environmentId,
            allProjects: projectsByEnv.get(environment.environmentId) ?? [],
            sameFolder: true,
            supportsMultiRepositoryWorkspaces:
              serverConfigs.get(environment.environmentId)?.environment.capabilities
                .multiRepositoryWorkspaces === true,
            canCreateWorkspace: canCreateWorkspaceEnvironments.has(environment.environmentId),
            allowCustomRootCompose: true,
          });
          if (match !== null) {
            pushEnvironment(environment.environmentId);
          }
        }
      }
      return orderPinnedEnvironmentsFirst(result, (environment) => environment.isPinned);
    }
    const hostsSelectedRepository = (project: EnvironmentProject) => {
      if (selectedRepositoryKey === null && selectedWorkspaceBasename === null) {
        return true;
      }
      const projectKey = project.repositoryIdentity
        ? repositoryGroupingKeyOf(project.repositoryIdentity)
        : null;
      if (selectedRepositoryKey !== null && projectKey !== null) {
        return projectKey === selectedRepositoryKey;
      }
      return (
        (selectedWorkspaceBasename !== null &&
          workspaceFolderName(project.workspaceRoot) === selectedWorkspaceBasename) ||
        (selectedProjectTitle !== null && project.title === selectedProjectTitle)
      );
    };
    for (const project of projects) {
      if (!hostsSelectedRepository(project)) {
        continue;
      }
      pushEnvironment(project.environmentId);
    }
    return orderPinnedEnvironmentsFirst(result, (environment) => environment.isPinned);
  })();
  const includedEnvironmentIds = new Set(
    environments.map((environment) => environment.environmentId),
  );
  const otherConnectedEnvironments = orderPinnedEnvironmentsFirst(
    connectedEnvironments
      .filter(
        (environment) =>
          environment.isEnabled &&
          !includedEnvironmentIds.has(environment.environmentId) &&
          (environment.connectionState === "connected" ||
            projects.some((project) => project.environmentId === environment.environmentId)),
      )
      .map((environment) => ({
        environmentId: environment.environmentId,
        environmentLabel: environment.environmentLabel,
        isPinned: environment.isPinned,
      })),
    (environment) => environment.isPinned,
  );

  // Also while the first read is in flight: its answer may predate the repository.
  const awaitsRepositoryChoice =
    canChooseWorkspace &&
    (selectedProject?.trackedFolders?.length ?? 0) > 0 &&
    (worktreeRepositoryChoices === null || worktreeRepositoryChoices.length === 0);
  const offersNoRepositoryChoice =
    workspaceMode === "worktree" && worktreeRepositoryChoices?.length === 0;
  const refreshRepositoryChoices = useEffectEvent(refreshWorktreeRepositoryChoices);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a hidden repository picker has nothing to press; re-read the folders when it is offered, as a repository may have had its first commit since
  useEffect(() => {
    if (offersNoRepositoryChoice) refreshRepositoryChoices();
  }, [offersNoRepositoryChoice]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the app's return to re-read folders changed outside the app, whatever workspace mode the draft holds
  useEffect(() => {
    if (!awaitsRepositoryChoice) return;
    return subscribeAppActive(() => refreshRepositoryChoices());
  }, [awaitsRepositoryChoice]);

  const value = {
    activeNewTask,
    projects,
    routeDraftProjects,
    projectScopes,
    selectedEnvironmentId,
    selectedProjectKey,
    selectedModelKey,
    workspaceMode,
    baseRefByRootId,
    isGitRepo,
    isGitRepoKnown: knownIsGitRepo !== null,
    tracksGitRepositories: tracksGitRepositories || multiRoot,
    worktreeRepositoryChoices,
    refreshWorktreeRepositoryChoices,
    worktreeRepositorySelection,
    setWorktreeRepositories,
    canChooseWorkspace,
    selectedBranchName,
    selectedWorktreePath,
    workspaceCwd,
    resolveWorkspaceSelection,
    startFromOrigin,
    newWorktreesMainBranchOnly,
    draftKey: selectedProjectDraftKey,
    pullRequestReference: selectedProjectDraft.workspaceSelection?.pullRequestReference,
    prompt,
    hasSecuredKeys,
    isImportingContext,
    attachments,
    submitting,
    branchesLoading,
    availableBranches,
    currentCheckoutBranchName,
    runtimeMode,
    botSupervision: selectedProjectDraft.botSupervision,
    setBotSupervision,
    expandedProvider,
    environments,
    otherConnectedEnvironments,
    selectedProject,
    linkedEnvironments,
    isScratchDraft,
    modelOptions,
    selectedModel,
    defaultModelUnavailable,
    selectedModelOption,
    selectedProviderStatus,
    providerGroups,
    setProject,
    getSelectedProjectKey: () => {
      const { draftKey, projectKey } = readFlow();
      const stamp = draftKey === null ? undefined : getComposerDraftSnapshot(draftKey).project;
      return stamp ? scopedProjectKey(stamp.environmentId, stamp.projectId) : projectKey;
    },
    unopenableRouteDraft:
      props.routeDraftId !== undefined &&
      (routeDraftResolution.kind === "missing" || routeDraftResolution.kind === "pickProject")
        ? { draftId: props.routeDraftId, kind: routeDraftResolution.kind }
        : null,
    selectEnvironment,
    prepareTriageMove,
    switchEnvironment,
    switchingToEnvironmentId,
    setSelectedModelKey,
    setWorkspaceMode,
    selectBranch,
    setStartFromOrigin,
    buildPendingTaskMessage,
    setPrompt,
    replaceAttachments,
    appendAttachments,
    removeAttachment,
    clearAttachments,
    setSubmitting: (value: boolean) => {
      // A send takes the draft as it is, so a machine switch still waiting is dropped.
      if (value) {
        clearPendingSwitch();
      }
      updateFlow({ submitting: value });
    },
    loadBranches,
    setRuntimeMode,
    setSelectedModelOptions,
    setExpandedProvider: (value: string | null) => updateFlow({ expandedProvider: value }),
  } satisfies NewTaskFlowContextValue;

  return (
    <ActiveNewTaskContext value={activeNewTask}>
      <NewTaskFlowContext.Provider value={value}>{props.children}</NewTaskFlowContext.Provider>
    </ActiveNewTaskContext>
  );
}

export function useNewTaskFlow() {
  const value = React.use(NewTaskFlowContext);
  if (value === null) {
    throw new Error("useNewTaskFlow must be used within NewTaskFlowProvider.");
  }
  return value;
}
