import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, TagId, ThreadId } from "@t3tools/contracts";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { tagAtoms } from "../state/tags";

export function applyDraftScratchTags(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  tagIds: ReadonlyArray<TagId> | undefined,
) {
  if (!tagIds || tagIds.length === 0) return Promise.resolve(null);
  return runAtomCommand(
    appAtomRegistry,
    tagAtoms.setScratchThreadTags,
    {
      environmentId,
      threadId,
      tagIds,
      source: "manual",
      allowPartial: true,
    },
    { reportFailure: false, reportDefect: false },
  );
}
