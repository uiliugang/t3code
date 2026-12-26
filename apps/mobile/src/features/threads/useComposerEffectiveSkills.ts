import { useAtomValue } from "@effect/atom-react";
import {
  resolveComposerEffectiveSkills,
  resolveComposerThreadSkillContext,
  type ComposerEffectiveSkill,
  type ComposerThreadSkillContextThread,
} from "@t3tools/client-runtime/composerEffectiveSkills";
import { resolveProviderSkillsForCwd } from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentThreadStructure } from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type {
  EnvironmentId,
  ProjectId,
  ServerConfig,
  ServerProvider,
  ServerSettings,
  SkillSyncedState,
  TagId,
  ThreadToolOverrides,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../state/atom-registry";
import { useProjects } from "../../state/entities";
import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { skillAtoms } from "../../state/skills";
import { mergedTagRegistryAtom, useMergedTagRegistry } from "../../state/tags";
import { environmentThreadDetails } from "../../state/threads";
import { useComposerDraft } from "../../state/use-composer-drafts";

const NO_SERVER_CONFIG_ATOM = Atom.make<ServerConfig | null>(null).pipe(
  Atom.withLabel("mobile-composer-skills:no-server-config"),
);
const NO_SKILL_SYNC_STATE_ATOM = Atom.make<AsyncResult.AsyncResult<
  SkillSyncedState,
  unknown
> | null>(null).pipe(Atom.withLabel("mobile-composer-skills:no-skill-sync"));
const NO_THREAD_STRUCTURE_ATOM = Atom.make<EnvironmentThreadStructure | null>(null).pipe(
  Atom.withLabel("mobile-composer-skills:no-thread-structure"),
);

const selectThreadInheritedTagIds = (structure: EnvironmentThreadStructure | null) =>
  structure?.projection.thread.inheritedTagIds;
const selectThreadToolOverrides = (structure: EnvironmentThreadStructure | null) =>
  structure?.projection.thread.toolOverrides ?? null;

export function useComposerEffectiveSkills(input: {
  readonly environmentId: EnvironmentId | null;
  readonly providerStatus: ServerProvider | null | undefined;
  readonly cwd: string | null | undefined;
  readonly activeProjectId: ProjectId | null;
  readonly activeThreadShell: EnvironmentThreadShell | null;
  readonly isDraft?: boolean | undefined;
  readonly draftKey?: string | null | undefined;
  readonly draftSelectedProjectIds?: ReadonlyArray<ProjectId> | undefined;
  readonly inheritedParentTagIds?: ReadonlyArray<TagId> | undefined;
  readonly serverSettings?:
    | Pick<
        ServerSettings,
        | "disabledManagedSkillIds"
        | "disabledSkills"
        | "projectSettingsOverrides"
        | "skillSyncBridgeOptIn"
      >
    | null
    | undefined;
}): ReadonlyArray<ComposerEffectiveSkill> {
  const serverConfig = useAtomValue(
    input.environmentId !== null
      ? serverEnvironment.configValueAtom(input.environmentId)
      : NO_SERVER_CONFIG_ATOM,
  );
  const skillSyncSupported =
    input.environmentId !== null && serverConfig?.environment.capabilities.skillSync === true;
  const skillSyncResult = useAtomValue(
    skillSyncSupported && input.environmentId !== null
      ? skillAtoms.environmentSkillSyncAtom({ environmentId: input.environmentId, input: {} })
      : NO_SKILL_SYNC_STATE_ATOM,
  );
  const skillSyncedState =
    skillSyncResult !== null && AsyncResult.isSuccess(skillSyncResult)
      ? skillSyncResult.value
      : null;

  const tagRegistry = useMergedTagRegistry();
  const projects = useProjects();
  const draft = useComposerDraft(input.isDraft ? (input.draftKey ?? null) : null);
  const threadDetailRef =
    !input.isDraft && input.environmentId !== null && input.activeThreadShell !== null
      ? { environmentId: input.environmentId, threadId: input.activeThreadShell.id }
      : null;
  const threadDetailAtom =
    threadDetailRef === null
      ? NO_THREAD_STRUCTURE_ATOM
      : environmentThreadDetails.quietThreadAtom(threadDetailRef);
  const detailInheritedTagIds = useAtomValue(threadDetailAtom, selectThreadInheritedTagIds);
  const detailToolOverrides = useAtomValue(threadDetailAtom, selectThreadToolOverrides);

  if (input.environmentId === null) {
    return input.providerStatus ? resolveProviderSkillsForCwd(input.providerStatus, input.cwd) : [];
  }

  const effectiveThreadShell = input.isDraft ? null : input.activeThreadShell;
  const resolvedProjectId = input.activeProjectId ?? input.activeThreadShell?.projectId ?? null;
  const threadContext = resolveComposerThreadSkillContext({
    environmentId: input.environmentId,
    projects,
    activeProjectId: resolvedProjectId,
    activeThreadShell: effectiveThreadShell,
    ...(input.isDraft && input.draftSelectedProjectIds !== undefined
      ? { draftSelectedProjectIds: input.draftSelectedProjectIds }
      : {}),
    ...(input.isDraft && draft.initialScratchTagIds !== undefined
      ? { draftInitialScratchTagIds: draft.initialScratchTagIds }
      : {}),
    inheritedParentTagIds: input.inheritedParentTagIds ?? detailInheritedTagIds,
  });

  return resolveComposerEffectiveSkills({
    environmentId: input.environmentId,
    skillSyncSupported,
    skillSyncedState,
    providerStatus: input.providerStatus,
    cwd: input.cwd,
    tagRegistry,
    repositoryKeys: threadContext.repositoryKeys,
    scratchTagIds: threadContext.scratchTagIds,
    inheritedParentTagIds: threadContext.inheritedParentTagIds,
    serverSettings:
      input.serverSettings !== undefined ? input.serverSettings : (serverConfig?.settings ?? null),
    projectId: resolvedProjectId,
    threadToolOverrides: detailToolOverrides ?? effectiveThreadShell?.source?.toolOverrides ?? null,
  });
}

export function readComposerEffectiveSkillsFromRegistry(input: {
  readonly environmentId: EnvironmentId;
  readonly providerStatus: ServerProvider | null | undefined;
  readonly cwd: string | null | undefined;
  readonly activeProjectId: ProjectId | null;
  readonly activeThreadShell: ComposerThreadSkillContextThread | null;
  readonly inheritedParentTagIds?: ReadonlyArray<TagId> | undefined;
  readonly threadToolOverrides?: ThreadToolOverrides | null | undefined;
}): ReadonlyArray<ComposerEffectiveSkill> {
  const serverConfig = appAtomRegistry.get(serverEnvironment.configValueAtom(input.environmentId));
  const skillSyncSupported = serverConfig?.environment.capabilities.skillSync === true;
  const skillSyncResult = skillSyncSupported
    ? appAtomRegistry.get(
        skillAtoms.environmentSkillSyncAtom({ environmentId: input.environmentId, input: {} }),
      )
    : null;
  const skillSyncedState =
    skillSyncResult !== null && AsyncResult.isSuccess(skillSyncResult)
      ? skillSyncResult.value
      : null;
  const tagRegistry = appAtomRegistry.get(mergedTagRegistryAtom);
  const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
  const resolvedProjectId = input.activeProjectId ?? input.activeThreadShell?.projectId ?? null;

  const threadContext = resolveComposerThreadSkillContext({
    environmentId: input.environmentId,
    projects,
    activeProjectId: resolvedProjectId,
    activeThreadShell: input.activeThreadShell,
    inheritedParentTagIds: input.inheritedParentTagIds,
  });

  return resolveComposerEffectiveSkills({
    environmentId: input.environmentId,
    skillSyncSupported,
    skillSyncedState,
    providerStatus: input.providerStatus,
    cwd: input.cwd,
    tagRegistry,
    repositoryKeys: threadContext.repositoryKeys,
    scratchTagIds: threadContext.scratchTagIds,
    inheritedParentTagIds: threadContext.inheritedParentTagIds,
    serverSettings: serverConfig?.settings ?? null,
    projectId: resolvedProjectId,
    threadToolOverrides: input.threadToolOverrides ?? null,
  });
}
