import { useAtomValue } from "@effect/atom-react";
import {
  buildProjectRepositoryLookup,
  resolveProjectRepositoryKeys,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  resolveRepositoryKey,
  type EnvironmentId,
  type ProjectId,
  type ServerProvider,
  type ServerSettings,
  type SkillSyncedState,
  type TagId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import {
  resolveComposerEffectiveSkills,
  type ComposerEffectiveSkill,
} from "../lib/composerEffectiveSkills";
import { useProjects } from "../state/entities";
import { serverEnvironment } from "../state/server";
import { skillAtoms } from "../state/skills";
import { useMergedTagRegistry } from "../state/tags";
import type { ThreadShell } from "../types";

const NO_SKILL_SYNC_STATE_ATOM = Atom.make<AsyncResult.AsyncResult<
  SkillSyncedState,
  unknown
> | null>(null);
const EMPTY_TAG_IDS: ReadonlyArray<TagId> = [];

export function useComposerEffectiveSkills(input: {
  readonly environmentId: EnvironmentId;
  readonly providerStatus: ServerProvider | null | undefined;
  readonly cwd: string | null | undefined;
  readonly activeProjectId: ProjectId | null;
  readonly activeThreadShell: ThreadShell | null;
  readonly draftId: DraftId | null;
  readonly serverSettings:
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
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(input.environmentId));
  const skillSyncSupported = serverConfig?.environment.capabilities.skillSync === true;
  const skillSyncResult = useAtomValue(
    skillSyncSupported
      ? skillAtoms.environmentSkillSyncAtom({ environmentId: input.environmentId, input: {} })
      : NO_SKILL_SYNC_STATE_ATOM,
  );
  const skillSyncedState =
    skillSyncResult !== null && AsyncResult.isSuccess(skillSyncResult)
      ? skillSyncResult.value
      : null;

  const tagRegistry = useMergedTagRegistry();
  const projects = useProjects();
  const draftSession = useComposerDraftStore((store) =>
    input.draftId ? store.getDraftSession(input.draftId) : undefined,
  );

  const repositoryKeys = (() => {
    const keys = new Set<string>();
    const envProjects = projects.filter((project) => project.environmentId === input.environmentId);
    const lookup = buildProjectRepositoryLookup(envProjects);

    const addProjectById = (projectId: ProjectId | null | undefined) => {
      if (projectId == null) return;
      const project = envProjects.find((candidate) => candidate.id === projectId);
      if (project === undefined || project.isScratch) return;
      for (const key of resolveProjectRepositoryKeys(project, lookup)) {
        keys.add(key);
      }
    };

    addProjectById(input.activeProjectId);

    for (const resource of input.activeThreadShell?.workspace?.resources ?? []) {
      if (resource.checkoutRoot) {
        const matchingProject = envProjects.find(
          (candidate) => candidate.workspaceRoot === resource.checkoutRoot,
        );
        if (matchingProject !== undefined) {
          addProjectById(matchingProject.id);
        } else {
          keys.add(
            resolveRepositoryKey({
              environmentId: input.environmentId,
              workspaceRoot: resource.checkoutRoot,
              repositoryIdentity: null,
            }),
          );
        }
      }
    }

    if (input.activeThreadShell === null && draftSession?.selectedProjectIds) {
      for (const selectedId of draftSession.selectedProjectIds) {
        addProjectById(selectedId);
      }
    }

    return Array.from(keys);
  })();

  const scratchTagIds =
    input.activeThreadShell?.scratchTags?.tagIds ??
    input.activeThreadShell?.source?.scratchTags?.tagIds ??
    draftSession?.initialScratchTagIds ??
    EMPTY_TAG_IDS;

  return resolveComposerEffectiveSkills({
    environmentId: input.environmentId,
    skillSyncSupported,
    skillSyncedState,
    providerStatus: input.providerStatus,
    cwd: input.cwd,
    tagRegistry,
    repositoryKeys,
    scratchTagIds,
    serverSettings: input.serverSettings,
    projectId: input.activeProjectId,
    threadToolOverrides: input.activeThreadShell?.source?.toolOverrides ?? null,
  });
}
