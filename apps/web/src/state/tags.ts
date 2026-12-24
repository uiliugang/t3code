import { useAtomValue } from "@effect/atom-react";
import { createTagAtoms, type MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import {
  resolveRepositoryKey,
  type EnvironmentId,
  type ProjectIconColor,
} from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentSummaries } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { serverEnvironment } from "./server";
import { useAtomCommand } from "./use-atom-command";

/** Only subscribe/write tags against servers advertising `capabilities.repositoryTags`. */
const tagCapableEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> =>
  get(environmentSummaries.connectedEnvironmentIdsAtom).filter(
    (environmentId) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .repositoryTags === true,
  ),
).pipe(Atom.withLabel("web-tag-capable-environment-ids"));

export const tagAtoms = createTagAtoms(connectionAtomRuntime, {
  connectedEnvironmentIdsAtom: tagCapableEnvironmentIdsAtom,
  primaryEnvironmentIdAtom,
});

const mergedTagRegistryAtom = tagAtoms.mergedRegistryAtom as ReturnType<
  typeof tagAtoms.makeMergedRegistryAtom
>;

export function useMergedTagRegistry(): MergedTagRegistry {
  return useAtomValue(mergedTagRegistryAtom);
}

export function useTagActions() {
  const createTag = useAtomCommand(tagAtoms.createTag, { reportFailure: false });
  const updateTag = useAtomCommand(tagAtoms.updateTag, { reportFailure: false });
  const deleteTag = useAtomCommand(tagAtoms.deleteTag, { reportFailure: false });
  const setRepositoryTags = useAtomCommand(tagAtoms.setRepositoryTagsFanout, {
    reportFailure: false,
  });
  const reorderTags = useAtomCommand(tagAtoms.reorderTags, { reportFailure: false });
  const setScratchThreadTags = useAtomCommand(tagAtoms.setScratchThreadTags, {
    reportFailure: false,
  });

  return {
    createTag,
    updateTag,
    deleteTag,
    setRepositoryTags,
    reorderTags,
    setScratchThreadTags,
  };
}

export function resolveProjectRepositoryKey(
  project: Pick<
    EnvironmentProject,
    "environmentId" | "workspaceRoot" | "repositoryIdentity" | "isScratch"
  >,
): string | null {
  if (project.isScratch) return null;
  return resolveRepositoryKey({
    environmentId: project.environmentId,
    workspaceRoot: project.workspaceRoot,
    repositoryIdentity: project.repositoryIdentity,
  });
}

const TAG_DEFAULT_COLORS: ReadonlyArray<ProjectIconColor> = [
  "blue",
  "emerald",
  "amber",
  "violet",
  "rose",
  "cyan",
  "orange",
  "indigo",
  "teal",
  "pink",
  "lime",
  "sky",
];

export function nextDefaultTagColor(existingCount: number): ProjectIconColor {
  return TAG_DEFAULT_COLORS[existingCount % TAG_DEFAULT_COLORS.length] ?? "blue";
}
