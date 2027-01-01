import { type M, msg } from "gt-react-native";
import {
  capturePreset,
  presetHasSkill,
  presetIssues,
  presetNeedsConfirmation,
  verifyPresetWorkspace,
  type DevelopmentPreset,
} from "@t3tools/client-runtime/development-presets";
import { readRefExists } from "@t3tools/client-runtime/state/vcs";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  type ServerConfig,
  type RuntimeMode,
  type ModelSelection,
} from "@t3tools/contracts";
import { appAtomRegistry } from "../../state/atom-registry";
import { developmentPresetsEnabledAtom } from "../../state/preferences";
import { vcsEnvironment } from "../../state/vcs";
import { serverEnvironment } from "../../state/server";
import { AsyncResult } from "effect/reactivity";
import { environmentSession, readEnvironmentScope } from "../../state/session";
import {
  composerDraftsAtom,
  type ComposerDraftWorkspaceSelection,
} from "../../state/use-composer-drafts";
import { readComposerEffectiveSkillsFromRegistry } from "./useComposerEffectiveSkills";

export function checkMobileWorkspace(preset: DevelopmentPreset, project: EnvironmentProject, m: M) {
  const { environmentId, workspaceRoot: cwd } = project;
  const roots = project.workspaceConfig?.roots;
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

export async function checkMobilePresetSend(
  key: string,
  project: EnvironmentProject,
  config: ServerConfig | null,
  connected: boolean,
  selection: ModelSelection,
  runtimeMode: RuntimeMode,
  workspace: ComposerDraftWorkspaceSelection,
  m: M,
) {
  const draft = appAtomRegistry.get(composerDraftsAtom)[key];
  const applied = draft?.preset;
  const changed = [m(msg("The draft or target changed. Review the preset before sending."))];
  const expected = draft?.modelSelection;
  const { environmentId, id: projectId } = project;
  if (
    !appAtomRegistry.get(developmentPresetsEnabledAtom) ||
    !draft ||
    !applied ||
    !expected ||
    selection.instanceId !== expected.instanceId ||
    selection.model !== expected.model ||
    draft.runtimeMode !== runtimeMode ||
    presetNeedsConfirmation(
      applied.runtimeMode,
      runtimeMode,
      applied.environmentId !== environmentId ||
        applied.projectId !== projectId ||
        applied.instanceId !== expected.instanceId,
    )
  )
    return changed;
  const sameAuthorization = () =>
    AsyncResult.getOrElse(
      appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId)),
      () => null,
    )?.sessionId === applied.targetSession;
  if (!sameAuthorization()) return changed;
  const provider = config?.providers.find((p) => p.instanceId === expected.instanceId);
  const roots = project.workspaceConfig?.roots;
  const appliedWorkspace =
    applied.workspace &&
    !workspace.worktreePath &&
    workspace.mode === applied.workspace.mode &&
    workspace.branch === applied.workspace.branch;
  const preset = {
    ...capturePreset({
      id: "",
      environmentId,
      selection: expected,
      model: provider?.models.find((o) => o.slug === expected.model),
      runtimeMode,
      interactionMode: draft.interactionMode ?? "default",
      workspace: workspace.worktreePath ? "local" : workspace.mode,
      newWorktreeBase: workspace.branch,
      ...(appliedWorkspace && applied.branchesByRoot
        ? { newWorktreeBranches: applied.branchesByRoot }
        : {}),
      startFromOrigin: workspace.startFromOrigin === true,
    }),
    skills: applied.skills.filter((name) => presetHasSkill(draft.text, name)),
  };
  const skills = readComposerEffectiveSkillsFromRegistry({
    environmentId,
    providerStatus: provider,
    cwd: project.workspaceRoot,
    activeProjectId: projectId,
    activeThreadShell: null,
  });
  const issues = presetIssues(
    preset,
    {
      connected,
      projectId,
      provider,
      skills,
      settings: config?.settings,
      policy: config?.managedPolicy,
      canOperate: readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
      canWrite: readEnvironmentScope(environmentId, AuthSourceControlWriteScope),
      roots,
    },
    m,
  );
  if (issues.length) return issues;
  const workspaceIssues = await checkMobileWorkspace(preset, project, m);
  if (
    !appAtomRegistry.get(developmentPresetsEnabledAtom) ||
    !sameAuthorization() ||
    appAtomRegistry.get(composerDraftsAtom)[key] !== draft ||
    !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
  )
    return changed;
  return workspaceIssues;
}
