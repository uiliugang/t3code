import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { privacyThreadAlias } from "../../privacy/privacyDisplay";
import { setPrivacyModeEnabled } from "../../privacy/privacyMode";
import { WorktreeRow } from "./ManagedWorktreesSettings";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("linked-thread");
const realTitle = "SENTINEL LINKED THREAD TITLE";
const alias = privacyThreadAlias({ environmentId, id: threadId });

const group = {
  id: "group-1",
  fingerprint: "fingerprint-1",
  projectId: ProjectId.make("project"),
  projectTitle: "Project",
  title: "worktree-feature",
  threads: [{ id: threadId, title: realTitle }],
  resources: [
    {
      path: "/projects/project/worktree-feature",
      name: "worktree-feature",
      branch: "feature",
      present: true,
      ignoredFiles: false,
      inspection: "linked",
      branchSource: "git",
    },
  ],
  status: "ready",
  recoveryPending: false,
  reason: null,
};

it("shows an alias for a linked thread while keeping the worktree details", async () => {
  using _cleanup = {
    [Symbol.dispose]: () => setPrivacyModeEnabled(false),
  };
  setPrivacyModeEnabled(true);
  await using screen = await render(
    <WorktreeRow
      group={group as never}
      environmentId={environmentId}
      selected={false}
      allowed
      restoreAllowed={false}
      busy={false}
      onSelect={() => {}}
      onRemove={() => {}}
      onRestore={() => {}}
      onRetry={() => {}}
    />,
  );

  await screen.getByRole("button", { name: /Details/ }).click();

  expect(screen.container.textContent).not.toContain(realTitle);
  expect(screen.container.textContent).toContain(alias);
  expect(screen.container.textContent).toContain("worktree-feature");
});
