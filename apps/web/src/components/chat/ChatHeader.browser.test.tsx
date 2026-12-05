import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const persisted = vi.hoisted(() => ({ title: "" }));
const openMenu = vi.hoisted(() => vi.fn());
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() =>
    async ({ input }: { input: { title: string } }) => {
      persisted.title = input.title;
      return { _tag: "Success" };
    }) as never,
}));
vi.mock(import("~/hooks/useThreadActionMenu"), () => ({
  useThreadActionMenu: () => ({ openMenu, closeMenu: () => {}, readMenu: () => null }),
}));

import { act, render, stubGlobal } from "../../../test/render";
import { privacyThreadAlias } from "../../privacy/privacyDisplay";
import { setPrivacyModeEnabled } from "../../privacy/privacyMode";
import { ChatHeader } from "./ChatHeader";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

function header(title: string) {
  return (
    <>
      <ChatHeader
        activeThreadEnvironmentId={EnvironmentId.make("environment")}
        activeThreadId={ThreadId.make("thread")}
        activeThreadTitle={title}
        isServerThread
        activeProject={null}
        parentThreadLink={null}
        onOpenThread={() => {}}
        rightPanelOpen={false}
        onNewThreadInProject={() => {}}
      />
      <div tabIndex={0}>Outside rename</div>
    </>
  );
}

it.each(["blur", "Enter"] as const)(
  "preserves a concurrent title update when an untouched rename ends with %s",
  async (finish) => {
    persisted.title = "New thread";
    await using screen = await render(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for New thread" }).dblClick();
    const input = screen.getByRole("textbox", { name: "Thread title" });
    await expect.element(input).toHaveValue("New thread");

    persisted.title = "Fix login redirect";
    await screen.rerender(header(persisted.title));
    if (finish === "Enter") await userEvent.keyboard("{Enter}");
    else await screen.getByText("Outside rename").click();

    await expect.element(input).not.toBeInTheDocument();
    expect(persisted.title).toBe("Fix login redirect");

    await screen.rerender(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for Fix login redirect" }).dblClick();
    await screen.getByRole("textbox", { name: "Thread title" }).fill("My edited title");
    persisted.title = "Another concurrent title";
    await screen.rerender(header(persisted.title));
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("textbox", { name: "Thread title" }))
      .not.toBeInTheDocument();
    expect(persisted.title).toBe("My edited title");
  },
);

function project(title: string): EnvironmentProject {
  return {
    environmentId: EnvironmentId.make("environment"),
    id: ProjectId.make("project-1"),
    title,
    workspaceRoot: "/projects/project-1",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

it("shows an alias instead of the thread title while keeping the project and actions", async () => {
  using _cleanup = {
    [Symbol.dispose]: () => setPrivacyModeEnabled(false),
  };
  setPrivacyModeEnabled(true);
  const title = "SENTINEL THREAD TITLE";
  const projectTitle = "SENTINEL PROJECT NAME";
  const parentTitle = "SENTINEL PARENT TITLE";
  const alias = privacyThreadAlias({
    environmentId: EnvironmentId.make("environment"),
    id: ThreadId.make("thread"),
  });
  const parentAlias = privacyThreadAlias({
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("parent-thread"),
  });
  await using screen = await render(
    <>
      <ChatHeader
        activeThreadEnvironmentId={EnvironmentId.make("environment")}
        activeThreadId={ThreadId.make("thread")}
        activeThreadTitle={title}
        isServerThread
        activeProject={project(projectTitle)}
        parentThreadLink={{ threadId: ThreadId.make("parent-thread"), title: parentTitle }}
        onOpenThread={() => {}}
        rightPanelOpen={false}
        onNewThreadInProject={() => {}}
      />
      <div tabIndex={0}>Outside rename</div>
    </>,
  );

  expect(screen.container.textContent).not.toContain(title);
  expect(screen.container.textContent).not.toContain(parentTitle);
  expect(screen.container.textContent).toContain(projectTitle);
  expect(screen.container.textContent).toContain(alias);
  expect(screen.container.textContent).toContain(parentAlias);
  // The header stays functional: its title menu and project action still render.
  await expect
    .element(screen.getByRole("button", { name: `Thread actions for ${alias}` }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: `New thread in ${projectTitle}` }))
    .toBeVisible();

  // Turning it off restores the real title in the same mounted header.
  await act(() => setPrivacyModeEnabled(false));
  expect(screen.container.textContent).toContain(title);
  expect(screen.container.textContent).toContain(parentTitle);
  expect(screen.container.textContent).not.toContain(alias);
});

it("opens the thread menu on a desktop title click without waiting", async () => {
  openMenu.mockClear();
  using _bridge = stubGlobal("desktopBridge", {});
  await using screen = await render(header("New thread"));
  await screen.getByRole("button", { name: "Thread actions for New thread" }).click();
  expect(openMenu).toHaveBeenCalledOnce();
});

it("keeps the Escape that cancels a rename from also reaching window shortcuts", async () => {
  persisted.title = "New thread";
  await using screen = await render(header(persisted.title));
  const titleButton = screen.getByRole("button", { name: "Thread actions for New thread" });
  await titleButton.dblClick();
  const input = screen.getByRole("textbox", { name: "Thread title" });
  await input.fill("Unsaved title");

  // The thread find bar closes from a window keydown listener that skips handled events.
  const windowEscapes: boolean[] = [];
  const recordEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape") windowEscapes.push(event.defaultPrevented);
  };
  window.addEventListener("keydown", recordEscape);
  using _listener = {
    [Symbol.dispose]: () => window.removeEventListener("keydown", recordEscape),
  };
  await userEvent.keyboard("{Escape}");

  await expect.element(input).not.toBeInTheDocument();
  await expect.element(titleButton).toHaveFocus();
  expect(persisted.title).toBe("New thread");
  expect(windowEscapes).not.toContain(false);
});
