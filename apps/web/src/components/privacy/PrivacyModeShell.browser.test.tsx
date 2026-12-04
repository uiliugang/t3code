import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { privacyAliasCode } from "../../privacy/privacyAliases";
import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { PrivacyModeShell } from "./PrivacyModeShell";

const environmentId = EnvironmentId.make("environment-test");
const SECRET_A = "TOP SECRET THREAD TITLE";
const SECRET_B = "ANOTHER SECRET THREAD";

const threadA = makeThreadFixture({
  environmentId,
  id: ThreadId.make("thread-a"),
  projectId: ProjectId.make("project-a"),
  title: SECRET_A,
  itemCount: 12,
});
const threadB = makeThreadFixture({
  environmentId,
  id: ThreadId.make("thread-b"),
  projectId: ProjectId.make("project-b"),
  title: SECRET_B,
  itemCount: 3,
});
const threadRefA = scopeThreadRef(environmentId, threadA.id);
const threadRefB = scopeThreadRef(environmentId, threadB.id);

function aliasOf(ref: ScopedThreadRef) {
  return `Session ${privacyAliasCode(scopedThreadKey(ref))}`;
}

function view(
  currentThreadRef: ScopedThreadRef | null,
  callbacks: {
    readonly onExit: () => void;
    readonly onSelectThread: (ref: ScopedThreadRef) => void;
  },
) {
  return (
    <PrivacyModeShell
      currentThreadRef={currentThreadRef}
      onExit={callbacks.onExit}
      onSelectThread={callbacks.onSelectThread}
      threads={[threadA, threadB]}
    />
  );
}

it("renders aliases and layout without any thread title", async () => {
  const callbacks = { onExit: vi.fn(), onSelectThread: vi.fn() };
  await using screen = await render(view(threadRefA, callbacks));

  expect(screen.container.textContent).not.toContain(SECRET_A);
  expect(screen.container.textContent).not.toContain(SECRET_B);
  // innerHTML also covers title attributes and aria-labels.
  expect(screen.container.innerHTML).not.toContain("SECRET");
  expect(screen.container.querySelector("[data-privacy-mode=on]")).not.toBeNull();

  await expect.element(screen.getByText(aliasOf(threadRefA)).first()).toBeVisible();
  await expect.element(screen.getByText(aliasOf(threadRefB)).first()).toBeVisible();
  await expect.element(screen.getByText("Private view")).toBeVisible();
});

it("selects a session and exits from the visible control", async () => {
  const callbacks = { onExit: vi.fn(), onSelectThread: vi.fn() };
  await using screen = await render(view(threadRefA, callbacks));

  await userEvent.click(screen.getByText(aliasOf(threadRefB)).first());
  expect(callbacks.onSelectThread).toHaveBeenCalledWith(threadRefB);

  await userEvent.click(screen.getByRole("button", { name: "Exit privacy mode" }).first());
  expect(callbacks.onExit).toHaveBeenCalledOnce();
});

it("does not borrow a hidden or offline session's title for the header", async () => {
  const callbacks = { onExit: vi.fn(), onSelectThread: vi.fn() };
  const hiddenRef = scopeThreadRef(environmentId, ThreadId.make("unlisted-thread"));
  await using screen = await render(view(hiddenRef, callbacks));

  await expect
    .element(screen.getByText("This session is hidden or no longer available."))
    .toBeVisible();
  expect(screen.container.textContent).not.toContain("unlisted-thread");
  expect(screen.container.textContent).not.toContain(SECRET_A);
});
