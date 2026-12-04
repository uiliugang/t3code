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
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { privacyThreadAlias } from "../../privacy/privacyDisplay";
import { setPrivacyModeEnabled } from "../../privacy/privacyMode";
import { ArchivedThreadsPanel } from "./ArchivedThreadsPanel";

const { confirmAndDeleteThread, unarchiveThread } = vi.hoisted(() => ({
  confirmAndDeleteThread: vi.fn(),
  unarchiveThread: vi.fn(),
}));

vi.mock(import("../../lib/archivedThreadsState"), { spy: true });
vi.mock(import("../../hooks/useThreadActions"), async (importOriginal) => ({
  ...(await importOriginal()),
  useThreadActions: (() => ({ confirmAndDeleteThread, unarchiveThread })) as never,
}));
vi.mock(import("./SettingsScopeContext"), async (importOriginal) => {
  const archiveEnvironmentId = EnvironmentId.make("archive-test");
  return {
    ...(await importOriginal()),
    useSettingsScope: (() => ({
      scope: { kind: "all", environmentIds: [archiveEnvironmentId] },
      groups: [],
      environments: [{ environmentId: archiveEnvironmentId, label: "Local", displayUrl: "" }],
    })) as never,
  };
});

const environmentId = EnvironmentId.make("archive-test");
const projectId = ProjectId.make("selected-project");
const realTitle = "SENTINEL ARCHIVED THREAD TITLE";
const threadId = ThreadId.make("archived-thread");
const alias = privacyThreadAlias({ environmentId, id: threadId });

const project = {
  id: projectId,
  title: "Project",
  environmentId,
  workspaceRoot: "/projects/project",
  faviconPath: null,
  projectIcon: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function archivedThread(): OrchestrationV2ThreadShell {
  return {
    ...makeThreadProjectionFixture().thread,
    id: threadId,
    projectId,
    title: realTitle,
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

it("shows an alias instead of the archived thread title and confirms deletion with it", async () => {
  using _cleanup = {
    [Symbol.dispose]: () => setPrivacyModeEnabled(false),
  };
  setPrivacyModeEnabled(true);
  confirmAndDeleteThread.mockResolvedValue(AsyncResult.success(undefined));
  vi.mocked(useArchivedThreadSnapshots).mockReturnValue({
    snapshots: [
      {
        environmentId,
        snapshot: {
          schemaVersion: 1,
          snapshotSequence: 1,
          projects: [project as never],
          threads: [archivedThread()],
        },
      },
    ],
    error: null,
    isLoading: false,
    refresh: vi.fn(),
  });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <ArchivedThreadsPanel />
    </AppAtomRegistryProvider>,
  );

  expect(screen.container.textContent).not.toContain(realTitle);
  expect(screen.container.textContent).toContain(alias);

  const deleteButton = screen.getByRole("button", { name: `Delete ${alias}` });
  await expect.element(deleteButton).toBeVisible();
  await deleteButton.click();
  expect(confirmAndDeleteThread).toHaveBeenCalledExactlyOnceWith(
    { environmentId, threadId },
    alias,
  );
});
