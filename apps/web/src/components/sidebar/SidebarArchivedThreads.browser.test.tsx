import "~/index.css";
import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { useEnvironmentScope } from "../../state/session";
import { SidebarArchivedThreads } from "./SidebarArchivedThreads";

const { unarchiveThread } = vi.hoisted(() => ({ unarchiveThread: vi.fn() }));
vi.mock("../../lib/archivedThreadsState", { spy: true });
vi.mock("../../state/session", { spy: true });
vi.mock("../../hooks/useThreadActions", () => ({
  useThreadActions: () => ({ unarchiveThread }),
}));

const environmentId = EnvironmentId.make("archive-test");
const projectId = ProjectId.make("selected-project");
function archived(id: string, project = projectId): OrchestrationV2ThreadShell {
  return {
    ...makeThreadProjectionFixture().thread,
    id: ThreadId.make(id),
    projectId: project,
    title: id,
    archivedAt: DateTime.makeUnsafe("2026-11-28T00:00:00.000Z"),
    latestRunId: null,
    activeRunId: null,
    status: "completed",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
  };
}

it("scopes archived threads to the selected projects and search, restores only the selected thread", async () => {
  using preferences = new DisposableStack();
  const storageKey = "t3code:sidebar:archived-expanded";
  removeLocalStorageItem(storageKey);
  preferences.defer(() => removeLocalStorageItem(storageKey));
  const refresh = vi.fn();
  unarchiveThread.mockResolvedValue(AsyncResult.success(undefined));
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  vi.mocked(useArchivedThreadSnapshots).mockReturnValue({
    snapshots: [
      {
        environmentId,
        snapshot: {
          schemaVersion: 1,
          snapshotSequence: 1,
          projects: [],
          threads: [
            archived("Release notes"),
            archived("Other topic"),
            archived("Release elsewhere", ProjectId.make("other-project")),
          ],
        },
      },
    ],
    error: null,
    isLoading: false,
    refresh,
  });
  await using screen = await render(
    <SidebarArchivedThreads
      projectKeys={new Set([scopedProjectKey({ environmentId, projectId })])}
      query="release"
    />,
  );
  const shelf = screen.getByRole("button", { name: "Archived", exact: true });
  await expect.element(shelf).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText("Release notes", { exact: true })).not.toBeInTheDocument();
  await shelf.click();
  await expect.element(screen.getByText("Release notes", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Other topic")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Release elsewhere")).not.toBeInTheDocument();
  const target = { environmentId, threadId: ThreadId.make("Release notes") };
  await screen.getByRole("button", { name: "Unarchive Release notes" }).click();
  expect(unarchiveThread).toHaveBeenCalledExactlyOnceWith(target);
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
});

it("does not show the empty state when loading archived threads fails", async () => {
  using preferences = new DisposableStack();
  const storageKey = "t3code:sidebar:archived-expanded";
  removeLocalStorageItem(storageKey);
  preferences.defer(() => removeLocalStorageItem(storageKey));
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  vi.mocked(useArchivedThreadSnapshots).mockReturnValue({
    snapshots: [],
    error: "Failed to load",
    isLoading: false,
    refresh: vi.fn(),
  });
  await using screen = await render(
    <SidebarArchivedThreads projectKeys={null} query="" defaultExpanded />,
  );
  await expect
    .element(screen.getByRole("button", { name: /Could not load archived threads/ }))
    .toBeVisible();
  await expect.element(screen.getByText("No archived threads")).not.toBeInTheDocument();
});
