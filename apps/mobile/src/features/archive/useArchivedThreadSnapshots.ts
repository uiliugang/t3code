import { useAtomValue } from "@effect/atom-react";
import {
  type ArchivedSnapshotEntry,
  createArchivedThreadSnapshotsAtomFamily,
  makeArchivedThreadsEnvironmentKey,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useMemo } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { orchestrationEnvironment } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";

function archivedSnapshotAtom(environmentId: EnvironmentId) {
  return orchestrationEnvironment.archivedShellSnapshot({
    environmentId,
    input: {},
  });
}

const archivedSnapshotsAtom = createArchivedThreadSnapshotsAtomFamily({
  getSnapshotAtom: archivedSnapshotAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
  hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
  liveThreadRefsAtom: environmentThreadShells.threadRefsAtom,
  anyEnvironmentHidingAtom: environmentThreadShells.anyEnvironmentHidingAtom,
  labelPrefix: "mobile:archived-thread-snapshots",
});

export function refreshArchivedThreadsForEnvironment(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
}

export function useArchivedThreadSnapshots(
  environmentIds: ReadonlyArray<EnvironmentId>,
  selectedEnvironmentId: EnvironmentId | null,
): {
  readonly snapshots: ReadonlyArray<ArchivedSnapshotEntry>;
  readonly error: string | null;
  readonly isLoading: boolean;
  readonly refresh: () => void;
} {
  const scopedEnvironmentIds = useMemo(
    () =>
      selectedEnvironmentId === null
        ? environmentIds
        : environmentIds.filter((id) => id === selectedEnvironmentId),
    [environmentIds, selectedEnvironmentId],
  );
  const resultAtom = useMemo(() => {
    const scoped = archivedSnapshotsAtom(makeArchivedThreadsEnvironmentKey(scopedEnvironmentIds));
    const all = archivedSnapshotsAtom(makeArchivedThreadsEnvironmentKey(environmentIds));
    if (all === scoped || scopedEnvironmentIds.length === 0) return scoped;
    return Atom.make((get) => {
      const status = get(scoped);
      // Archived delegated tasks inherit tag visibility from parents on other environments.
      return get(environmentThreadShells.anyEnvironmentHidingAtom)
        ? { ...status, snapshots: get(all).snapshots }
        : status;
    });
  }, [environmentIds, scopedEnvironmentIds]);
  const result = useAtomValue(resultAtom);
  const refresh = () => {
    const refreshIds =
      scopedEnvironmentIds.length > 0 &&
      appAtomRegistry.get(environmentThreadShells.anyEnvironmentHidingAtom)
        ? environmentIds
        : scopedEnvironmentIds;
    for (const environmentId of refreshIds) {
      appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
    }
  };

  return { ...result, refresh };
}
