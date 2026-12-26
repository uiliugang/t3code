import { useAtomValue } from "@effect/atom-react";
import {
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
  resolveComposerThreadSkillContext,
  type ComposerEffectiveSkill,
} from "@t3tools/client-runtime/composerEffectiveSkills";
import { useProjects } from "../state/entities";
import { serverEnvironment } from "../state/server";
import { skillAtoms } from "../state/skills";
import { useMergedTagRegistry } from "../state/tags";
import type { ThreadShell } from "../types";

const NO_SKILL_SYNC_STATE_ATOM = Atom.make<AsyncResult.AsyncResult<
  SkillSyncedState,
  unknown
> | null>(null);

export function useComposerEffectiveSkills(input: {
  readonly environmentId: EnvironmentId;
  readonly providerStatus: ServerProvider | null | undefined;
  readonly cwd: string | null | undefined;
  readonly activeProjectId: ProjectId | null;
  readonly activeThreadShell: ThreadShell | null;
  readonly inheritedParentTagIds?: ReadonlyArray<TagId> | undefined;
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

  const threadContext = resolveComposerThreadSkillContext({
    environmentId: input.environmentId,
    projects,
    activeProjectId: input.activeProjectId,
    activeThreadShell: input.activeThreadShell,
    draftSelectedProjectIds: draftSession?.selectedProjectIds,
    draftInitialScratchTagIds: draftSession?.initialScratchTagIds,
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
    serverSettings: input.serverSettings,
    projectId: input.activeProjectId,
    threadToolOverrides: input.activeThreadShell?.source?.toolOverrides ?? null,
  });
}
