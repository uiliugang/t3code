import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ThreadId,
  type OrchestrationV2ArchivedShellSnapshot,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import {
  v2Project,
  v2ThreadShell,
} from "../../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures";
import type { ArchivedThreadsScreen } from "./ArchivedThreadsScreen";
import { ArchivedThreadsRouteScreen } from "./ArchivedThreadsRouteScreen";
import { appAtomRegistry } from "../../state/atom-registry";

const parentEnvironmentId = EnvironmentId.make("parent-environment");
const taskEnvironmentId = EnvironmentId.make("task-environment");
const offlineEnvironmentId = EnvironmentId.make("offline-environment");
const parentThreadId = ThreadId.make("archived-parent");
const savedConnectionsById = Object.fromEntries(
  [taskEnvironmentId, parentEnvironmentId, offlineEnvironmentId].map((environmentId) => [
    environmentId,
    { environmentId, environmentLabel: environmentId },
  ]),
);
const archivePage = (thread: OrchestrationV2ArchivedShellSnapshot["threads"][number]) =>
  Atom.make(
    AsyncResult.success({
      schemaVersion: 1 as const,
      snapshotSequence: 1,
      projects: [v2Project],
      threads: [{ ...thread, archivedAt: thread.updatedAt }],
    }),
  );
const archivePages = new Map<
  EnvironmentId,
  Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ArchivedShellSnapshot, Error>>
>([
  [parentEnvironmentId, archivePage({ ...v2ThreadShell, id: parentThreadId })],
  [
    taskEnvironmentId,
    archivePage({
      ...v2ThreadShell,
      id: ThreadId.make("archived-task"),
      title: "Delegated task",
      delegatedFrom: {
        environmentId: parentEnvironmentId,
        threadId: parentThreadId,
        title: "Parent",
      },
    }),
  ],
  [
    offlineEnvironmentId,
    Atom.make(
      AsyncResult.failure<OrchestrationV2ArchivedShellSnapshot, Error>(
        Cause.fail(new Error("Offline")),
      ),
    ),
  ],
]);

vi.mock("@react-navigation/native", () => ({
  useFocusEffect: () => {},
  useNavigation: () => ({}),
}));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: AtomRegistry.make() }));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useSavedRemoteConnections: () => ({ savedConnectionsById }),
}));
// The route reads pinned environment ordering; the connection runtime behind it is native.
vi.mock("../../connection/catalog", () => ({
  environmentCatalog: { catalogValueAtom: Atom.make({ entries: new Map() }) },
}));
vi.mock("../../state/orchestration", () => ({
  orchestrationEnvironment: {
    archivedShellSnapshot: ({ environmentId }: { environmentId: EnvironmentId }) =>
      archivePages.get(environmentId)!,
  },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { hiddenThreadTagsAtom: () => Atom.make(["private"]) },
}));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: {
    hiddenThreadKeysAtom: Atom.make(new Set()),
    threadRefsAtom: Atom.make([]),
    anyEnvironmentHidingAtom: Atom.make(true),
  },
}));
vi.mock("../home/useThreadListActions", () => ({ useArchivedThreadListActions: () => ({}) }));
vi.mock("./ArchivedThreadsScreen", () => ({
  ArchivedThreadsScreen: (props: React.ComponentProps<typeof ArchivedThreadsScreen>) => (
    <div data-error={props.error ?? undefined}>
      {props.groups.flatMap((group) => group.threads.map((thread) => thread.title)).join(", ")}
    </div>
  ),
}));

it("shows a delegated archive scoped to its target when its parent is archived elsewhere", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        <RegistryContext value={appAtomRegistry}>
          <ArchivedThreadsRouteScreen route={{ params: { environmentId: taskEnvironmentId } }} />
        </RegistryContext>,
      ),
    );
    expect(container.textContent).toBe("Delegated task");
    expect(container.querySelector("[data-error]")).toBeNull();
  } finally {
    act(() => root.unmount());
    appAtomRegistry.dispose();
    vi.unstubAllGlobals();
  }
});
