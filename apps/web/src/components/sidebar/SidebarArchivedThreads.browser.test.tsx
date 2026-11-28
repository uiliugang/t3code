import "~/index.css";
import { sidebarSpaceProjectKey } from "@t3tools/client-runtime/sidebar-spaces";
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

it("scopes archived threads to the Space and search, restores only the selected thread", async () => {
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
      projectKeys={new Set([sidebarSpaceProjectKey({ environmentId, projectId })])}
      query="release"
    />,
  );
  await expect.element(screen.getByText("Release notes", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Other topic")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Release elsewhere")).not.toBeInTheDocument();
  const target = { environmentId, threadId: ThreadId.make("Release notes") };
  await screen.getByRole("button", { name: "Unarchive Release notes" }).click();
  expect(unarchiveThread).toHaveBeenCalledExactlyOnceWith(target);
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
});
