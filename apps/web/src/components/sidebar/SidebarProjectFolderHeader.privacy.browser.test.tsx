import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { privacyAliasCode } from "../../privacy/privacyAliases";
import { setPrivacyModeEnabled } from "../../privacy/privacyMode";
import { SidebarProjectFolderHeader } from "./SidebarProjectFolderHeader";

const at = "2026-01-01T00:00:00.000Z";
const environmentId = EnvironmentId.make("environment");
const projectId = ProjectId.make("project-1");
const sentinel = "SENTINEL PROJECT NAME";
const projectKey = `${environmentId}:${projectId}`;
const alias = `Project ${privacyAliasCode(projectKey)}`;

const group: SidebarProjectSnapshot = {
  id: projectId,
  environmentId,
  title: sentinel,
  workspaceRoot: "/repo/project-1",
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: at,
  updatedAt: at,
  projectKey,
  displayName: sentinel,
  groupedProjectCount: 1,
  environmentPresence: "local-only",
  allRemoteMembersAreDesktopLocal: false,
  memberProjects: [],
  memberProjectRefs: [{ environmentId, projectId }],
  remoteEnvironmentLabels: [],
  pinned: false,
  archived: false,
};

it("hides the sidebar project name but keeps its icon, row and actions", async () => {
  using _cleanup = {
    [Symbol.dispose]: () => setPrivacyModeEnabled(false),
  };
  setPrivacyModeEnabled(true);
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProjectFolderHeader
        collapsed={false}
        group={group}
        hiddenThreads={[]}
        onContextMenu={() => {}}
        onNewThread={() => {}}
        onToggle={() => {}}
      />
    </AppAtomRegistryProvider>,
  );

  expect(screen.container.textContent).not.toContain(sentinel);
  expect(screen.container.textContent).toContain(alias);
  // The icon, the folder row and the new-thread action stay.
  expect(screen.container.querySelector('[data-slot="project-monogram"]')).not.toBeNull();
  await expect
    .element(screen.getByRole("button", { name: "New thread in " + alias }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "SENTINEL PROJECT NAME" }))
    .not.toBeInTheDocument();
});
