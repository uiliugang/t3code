import { useAtomValue } from "@effect/atom-react";
import {
  type ArchivedSnapshotEntry,
  createArchivedThreadSnapshotsAtomFamily,
  makeArchivedThreadsEnvironmentKey,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { orchestrationEnvironment } from "../state/orchestration";
import { serverEnvironment } from "../state/server";
import { environmentThreadShells } from "../state/threads";
import { appAtomRegistry } from "../rpc/atomRegistry";

function archivedSnapshotAtom(environmentId: EnvironmentId, familyOf?: ThreadId) {
  return orchestrationEnvironment.archivedShellSnapshot({
    environmentId,
    input: familyOf === undefined ? {} : { familyOf },
  });
}

const archivedSnapshotsAtom = Atom.family((familyOf: ThreadId | undefined) =>
  createArchivedThreadSnapshotsAtomFamily({
    getSnapshotAtom: (environmentId) => archivedSnapshotAtom(environmentId, familyOf),
    hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
    hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
    liveThreadRefsAtom: environmentThreadShells.threadRefsAtom,
    anyEnvironmentHidingAtom: environmentThreadShells.anyEnvironmentHidingAtom,
    labelPrefix: "web:archived-thread-snapshots",
  }),
);

export function refreshArchivedThreadsForEnvironment(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
}

export function useArchivedThreadSnapshots(
  environmentIds: ReadonlyArray<EnvironmentId>,
  familyOf?: ThreadId,
): {
  readonly snapshots: ReadonlyArray<ArchivedSnapshotEntry>;
  readonly error: string | null;
  readonly isLoading: boolean;
  readonly refresh: () => void;
} {
  const environmentKey = makeArchivedThreadsEnvironmentKey(environmentIds);
  const result = useAtomValue(archivedSnapshotsAtom(familyOf)(environmentKey));
  const refresh = () => {
    for (const environmentId of environmentIds) {
      appAtomRegistry.refresh(archivedSnapshotAtom(environmentId, familyOf));
    }
  };

  return {
    ...result,
    refresh,
  };
}
