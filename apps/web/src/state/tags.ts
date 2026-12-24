import { useAtomValue } from "@effect/atom-react";
import { normalizeProjectPathForComparison } from "@t3tools/client-runtime/state/projects";
import {
  createTagAtoms,
  getTagsForRepositoryKey,
  type MergedTagRegistry,
} from "@t3tools/client-runtime/state/tags";
import { repositoryGroupingKeyOf, type ProjectIconColor } from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentSummaries } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { useAtomCommand } from "./use-atom-command";

export const tagAtoms = createTagAtoms(connectionAtomRuntime, {
  connectedEnvironmentIdsAtom: environmentSummaries.connectedEnvironmentIdsAtom,
  primaryEnvironmentIdAtom,
});

export const mergedTagRegistryAtom = tagAtoms.makeMergedRegistryAtom(
  environmentSummaries.connectedEnvironmentIdsAtom,
);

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
  if (project.repositoryIdentity) {
    return repositoryGroupingKeyOf(project.repositoryIdentity);
  }
  return `folder:${project.environmentId}:${normalizeProjectPathForComparison(project.workspaceRoot)}`;
}

export { getTagsForRepositoryKey };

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
