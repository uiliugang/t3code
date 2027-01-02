import {
  capturePreset,
  makeAppliedPreset,
  restorePresetText,
  restorePresetSettings,
  presetHasSkill,
  presetIssues,
  presetNeedsConfirmation,
  presetDraftContent,
  verifyPresetWorkspace,
  type DevelopmentPreset,
  type PresetWorkspaceRoot,
} from "@t3tools/client-runtime/development-presets";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { buildRootsFromSelectedProjects } from "@t3tools/client-runtime/operations/create-workspace";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { readRefExists } from "@t3tools/client-runtime/state/vcs";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  isRuntimeModeAbove,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type RuntimeMode,
  type ScopedProjectRef,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import { msg } from "gt-react";
import {
  composerDraftHasUserContent,
  DraftId,
  useComposerDraftStore,
  type ComposerThreadDraftState,
} from "../../composerDraftStore";
import { developmentPresetsEnabled } from "../../hooks/useDevelopmentPresets";
import type { MessageResolver } from "../../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readEnvironment, readEnvironmentProviders } from "../../state/environments";
import { readProject, readProjects } from "../../state/entities";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { serverEnvironment } from "../../state/server";
import { AsyncResult } from "effect/reactivity";
import { environmentSession, readEnvironmentScope } from "../../state/session";
import { vcsEnvironment } from "../../state/vcs";
import { draftFanoutSelectionsAtom } from "./chatViewSend";

export function presetBoundContext(draft: ComposerThreadDraftState | null) {
  if (!draft) return [];
  return [
    ...draft.images.map((image) => image.name),
    ...draft.files.map((file) => file.name),
    ...draft.persistedAttachments.map((file) => file.name),
    ...draft.threadContexts.map((record) => record.title),
    ...draft.terminalContexts.map((record) => record.id),
    ...draft.environmentContexts.map((record) => record.label),
    ...draft.previewAnnotations.map((record) => record.id),
    ...draft.reviewComments.map((record) => record.id),
    ...(draft.replyTo ? [draft.replyTo.label] : []),
    ...pastedSecretReferenceFiles(draft.prompt).map((file) => file.name),
  ];
}

export function presetTargetRoots(
  environmentId: EnvironmentId,
  project: EnvironmentProject | null,
  selectedProjectIds?: readonly ProjectId[] | null,
) {
  if (selectedProjectIds && selectedProjectIds.length >= 2) {
    const projects = readProjects();
    const selected = selectedProjectIds.flatMap((projectId) => {
      const found = projects.find(
        (candidate) => candidate.environmentId === environmentId && candidate.id === projectId,
      );
      return found ? [found] : [];
    });
    const flattened = buildRootsFromSelectedProjects(selected);
    if (flattened) return flattened.roots;
  }
  return project?.workspaceConfig?.roots;
}

export function checkPresetWorkspace(
  preset: DevelopmentPreset,
  ref: ScopedProjectRef,
  cwd: string,
  m: MessageResolver,
  roots?: readonly PresetWorkspaceRoot[],
) {
  const { environmentId } = ref;
  return verifyPresetWorkspace(
    preset,
    (name, root) =>
      readRefExists(appAtomRegistry, vcsEnvironment.readRefs, {
        environmentId,
        cwd: root?.sourcePath ?? cwd,
        name,
      }),
    async () => {
      const result = await executeAtomQuery(
        appAtomRegistry,
        serverEnvironment.providerRuntimeModeLimits({
          environmentId,
          input: { cwd, instanceId: preset.instanceId },
        }),
        { refresh: true, reportFailure: false, signal: AbortSignal.timeout(5000) },
      );
      return result._tag === "Success" ? result.value.limits : null;
    },
    m,
    roots,
  );
}

export function applyDraftPreset(
  id: DraftId,
  owner: string,
  ref: ScopedProjectRef,
  preset: DevelopmentPreset,
  selection: ModelSelection,
  previousModel: ModelSelection,
  previousMode: RuntimeMode,
  targetSession: string,
  targetProjectIds?: readonly ProjectId[],
) {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(id);
  if (!session || session.promotedTo || !developmentPresetsEnabled()) return;
  const draft = store.getComposerDraft(id);
  const previous = session.preset?.previous ?? {
    environmentId: session.environmentId,
    projectId: session.projectId,
    environmentSelection: session.environmentSelection ?? "auto",
    modelSelection: previousModel,
    runtimeMode: previousMode,
    interactionMode: draft?.interactionMode ?? session.interactionMode,
    envMode: session.envMode,
    workspaceExplicit: session.workspaceExplicit === true,
    branch: session.branch,
    startFromOrigin: session.startFromOrigin,
    worktreePath: session.worktreePath,
    ...(session.selectedProjectIds ? { selectedProjectIds: session.selectedProjectIds } : {}),
    ...(session.groupTitle !== undefined ? { groupTitle: session.groupTitle } : {}),
    ...(session.worktreeRepositories ? { worktreeRepositories: session.worktreeRepositories } : {}),
    ...(session.botSupervision !== undefined ? { botSupervision: session.botSupervision } : {}),
    ...(session.initialScratchTagIds ? { initialScratchTagIds: session.initialScratchTagIds } : {}),
    agentRef: session.agentRef ?? null,
    agentModelOverride: session.agentModelOverride ?? null,
  };
  const content = presetDraftContent(
    draft?.prompt ?? "",
    composerDraftHasUserContent(draft),
    preset,
    session.preset,
  );
  const { text } = content;
  const skills = [...new Set([...(session.preset?.skills ?? []), ...preset.skills])].filter(
    (name) => presetHasSkill(text, name),
  );
  const applied = makeAppliedPreset(
    { ...preset, skills },
    owner,
    ref.environmentId,
    ref.projectId,
    targetSession,
    content,
    selection,
  );
  for (const env of [session.environmentId, ref.environmentId]) {
    appAtomRegistry.set(
      draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(env, session.threadId))),
      null,
    );
  }
  store.setDraftThreadContext(id, {
    preset: { ...applied, previous },
    projectRef: ref,
    environmentSelection: "manual",
    loadBalancedEnvironmentId: null,
    runtimeMode: preset.runtimeMode,
    interactionMode: preset.interactionMode,
    envMode: preset.workspace,
    workspaceExplicit: true,
    branch: preset.workspace === "worktree" ? preset.branch : null,
    startFromOrigin: preset.workspace === "worktree" && preset.startFromOrigin,
    worktreePath: null,
    checkoutPullRequest: null,
    agentRef: preset.agent ?? null,
    agentModelOverride: null,
    ...(targetProjectIds && targetProjectIds.length >= 2
      ? { selectedProjectIds: targetProjectIds, groupTitle: session.groupTitle ?? null }
      : {}),
  });
  store.setModelSelection(id, selection, { explicit: true, replaceOptions: true });
  store.setRuntimeMode(id, preset.runtimeMode);
  store.setInteractionMode(id, preset.interactionMode);
  if (text !== (draft?.prompt ?? "")) store.setPrompt(id, text);
}

export function restoreDraftPresets() {
  const store = useComposerDraftStore.getState();
  for (const [key, session] of Object.entries(store.draftThreadsByThreadKey)) {
    if (!session.preset || session.promotedTo) continue;
    const id = DraftId.make(key);
    const draft = store.getComposerDraft(id);
    const before = session.preset.previous;
    const { runtimeMode, interactionMode, restoreModel, restoreWorkspace } = restorePresetSettings(
      session.preset,
      before,
      {
        modelSelection: draft?.activeProvider
          ? draft.modelSelectionByProvider[draft.activeProvider]
          : undefined,
        runtimeMode: draft?.runtimeMode ?? session.runtimeMode,
        interactionMode: draft?.interactionMode ?? session.interactionMode,
        workspace: {
          mode: session.envMode,
          branch: session.branch,
          worktreePath: session.worktreePath,
          startFromOrigin: session.startFromOrigin,
        },
      },
    );
    const canRestore =
      session.environmentId === session.preset.environmentId &&
      session.projectId === session.preset.projectId &&
      session.environmentSelection !== "auto" &&
      (session.environmentId === before.environmentId ||
        (!isRuntimeModeAbove(runtimeMode, before.runtimeMode) &&
          !session.worktreePath &&
          !session.worktreeRepositories &&
          !session.checkoutPullRequest &&
          presetBoundContext(draft).length === 0 &&
          readProject(before) !== null &&
          (before.selectedProjectIds ?? []).every(
            (projectId) => readProject({ environmentId: before.environmentId, projectId }) !== null,
          ) &&
          readEnvironmentScope(before.environmentId, AuthOrchestrationOperateScope)));
    if (draft) {
      const text = restorePresetText(draft.prompt, session.preset);
      if (text !== draft.prompt) store.setPrompt(id, text);
    }
    store.setDraftThreadContext(id, {
      preset: null,
      runtimeMode,
      interactionMode,
      ...(canRestore
        ? {
            projectRef: before,
            environmentSelection: before.environmentSelection,
            branch: session.branch,
            loadBalancedEnvironmentId: null,
            ...(before.selectedProjectIds && before.selectedProjectIds.length >= 2
              ? { selectedProjectIds: before.selectedProjectIds, groupTitle: before.groupTitle }
              : {}),
            ...(before.worktreeRepositories
              ? { worktreeRepositories: before.worktreeRepositories }
              : {}),
            ...(before.botSupervision !== undefined
              ? { botSupervision: before.botSupervision }
              : {}),
            ...(before.initialScratchTagIds
              ? { initialScratchTagIds: before.initialScratchTagIds }
              : {}),
            ...(before.agentRef !== undefined ? { agentRef: before.agentRef } : {}),
            ...(before.agentModelOverride !== undefined
              ? { agentModelOverride: before.agentModelOverride }
              : {}),
          }
        : {}),
      ...(canRestore && restoreWorkspace && !session.checkoutPullRequest
        ? {
            envMode: before.envMode,
            workspaceExplicit: before.workspaceExplicit ?? false,
            branch: before.branch,
            worktreePath: before.worktreePath,
            startFromOrigin: before.startFromOrigin,
          }
        : {}),
    });
    if (canRestore && restoreModel)
      store.setModelSelection(id, before.modelSelection, { explicit: true, replaceOptions: true });
    store.setRuntimeMode(id, runtimeMode);
    store.setInteractionMode(id, interactionMode);
  }
}

export async function checkPresetSend(
  id: DraftId,
  selection: ModelSelection,
  mode: RuntimeMode,
  skills: readonly ServerProviderSkill[],
  m: MessageResolver,
) {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(id);
  const applied = session?.preset;
  if (!session || !applied) return [];
  const changed = [m(msg("The draft or target changed. Review the preset before sending."))];
  if (!developmentPresetsEnabled() || session.promotedTo) return changed;
  const draft = store.getComposerDraft(id);
  const { environmentId, projectId } = session;
  const sameAuthorization = () =>
    AsyncResult.getOrElse(
      appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId)),
      () => null,
    )?.sessionId === applied.targetSession;
  if (!sameAuthorization()) return changed;
  const project = readProject(session);
  const expected = draft?.activeProvider
    ? draft.modelSelectionByProvider[draft.activeProvider]
    : null;
  if (
    !project ||
    !expected ||
    expected.instanceId !== selection.instanceId ||
    expected.model !== selection.model ||
    presetNeedsConfirmation(
      applied.runtimeMode,
      mode,
      applied.environmentId !== environmentId ||
        applied.projectId !== projectId ||
        applied.instanceId !== selection.instanceId,
    )
  )
    return changed;
  const provider = readEnvironmentProviders(environmentId)?.find(
    (p) => p.instanceId === selection.instanceId,
  );
  const roots = presetTargetRoots(environmentId, project, session.selectedProjectIds);
  const appliedWorkspace =
    applied.workspace &&
    !session.worktreePath &&
    session.envMode === applied.workspace.mode &&
    session.branch === applied.workspace.branch;
  const preset = {
    ...capturePreset({
      id: "",
      environmentId,
      selection: expected,
      model: provider?.models.find((p) => p.slug === selection.model),
      runtimeMode: mode,
      interactionMode: session.interactionMode,
      workspace: session.worktreePath ? "local" : session.envMode,
      newWorktreeBase: session.branch,
      ...(appliedWorkspace && applied.branchesByRoot
        ? { newWorktreeBranches: applied.branchesByRoot }
        : {}),
      startFromOrigin: session.startFromOrigin,
    }),
    skills: applied.skills.filter((name) => presetHasSkill(draft?.prompt ?? "", name)),
  };
  const environment = readEnvironment(environmentId);
  const issues = presetIssues(
    preset,
    {
      connected: environment?.connection.phase === "connected",
      projectId,
      provider,
      skills,
      settings: environment?.serverConfig?.settings,
      policy: environment?.serverConfig?.managedPolicy,
      canOperate: readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
      canWrite: readEnvironmentScope(environmentId, AuthSourceControlWriteScope),
      roots,
    },
    m,
  );
  if (issues.length) return issues;
  const workspaceIssues = await checkPresetWorkspace(
    preset,
    session,
    project.workspaceRoot,
    m,
    roots,
  );
  if (
    !developmentPresetsEnabled() ||
    !sameAuthorization() ||
    useComposerDraftStore.getState().getDraftSession(id) !== session ||
    !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
    readEnvironment(environmentId)?.connection.phase !== "connected"
  )
    return changed;
  return workspaceIssues;
}
