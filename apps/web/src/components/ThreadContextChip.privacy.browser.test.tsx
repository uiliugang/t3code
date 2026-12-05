import "~/index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { privacyThreadAlias } from "../privacy/privacyDisplay";
import { setPrivacyModeEnabled } from "../privacy/privacyMode";
import { ThreadContextChip } from "./ThreadContextChip";

const state = vi.hoisted(() => ({
  shell: null as unknown,
  metadata: null as unknown,
}));

vi.mock(import("../state/entities"), () => ({
  useThreadShell: (() => state.shell) as never,
  useProject: (() => null) as never,
}));
vi.mock(import("../state/orchestration"), () => ({
  orchestrationEnvironment: { threadLinkMetadata: () => null } as never,
}));
vi.mock(import("../state/query"), () => ({
  useEnvironmentQuery: ((atom: unknown) =>
    atom === null ? { data: null } : { data: state.metadata }) as never,
}));
vi.mock(import("./ProjectFavicon"), () => ({ ProjectFavicon: () => null }));
vi.mock(import("./ThreadChipHoverCard"), () => ({
  ThreadChipHoverCard: ({ title }: { title: string }) => (
    <span data-testid="hover-title">{title}</span>
  ),
}));

const environmentId = EnvironmentId.make("chip-environment");
const threadId = ThreadId.make("chip-thread");
const alias = privacyThreadAlias({ environmentId, id: threadId });

it("redacts the rendered title from the shell, metadata or record while keeping the copy text", async () => {
  using _privacy = { [Symbol.dispose]: () => setPrivacyModeEnabled(false) };
  setPrivacyModeEnabled(true);
  state.shell = { title: "SENTINEL SHELL TITLE" };
  state.metadata = {
    [threadId]: { title: "SENTINEL METADATA TITLE", projectId: null },
  };
  const copyMarkdown = "[SENTINEL SHELL TITLE](https://example.test/chip-thread)";
  await using screen = await render(
    <ThreadContextChip
      record={{ environmentId, threadId, title: "SENTINEL RECORD TITLE" }}
      copyMarkdown={copyMarkdown}
    />,
  );

  const chip = screen.getByRole("link", { name: `Thread, ${alias}`, exact: true });
  await expect.element(chip).toBeVisible();
  await userEvent.hover(chip);
  await vi.waitFor(() =>
    expect(document.querySelector('[data-testid="hover-title"]')?.textContent).toBe(alias),
  );
  expect(document.querySelector("[data-markdown-copy]")?.getAttribute("data-markdown-copy")).toBe(
    copyMarkdown,
  );
  expect(screen.container.textContent).not.toContain("SENTINEL");

  state.shell = null;
  state.metadata = null;
  await act(() =>
    screen.rerender(
      <ThreadContextChip record={{ environmentId, threadId, title: "SENTINEL RECORD TITLE" }} />,
    ),
  );

  await expect
    .element(screen.getByRole("link", { name: `Thread, ${alias}`, exact: true }))
    .toBeVisible();
  expect(screen.container.textContent).not.toContain("SENTINEL");
});

it("falls back from the linked metadata to the record title, then shows it again when privacy is off", async () => {
  using _privacy = { [Symbol.dispose]: () => setPrivacyModeEnabled(false) };
  setPrivacyModeEnabled(true);
  state.shell = null;
  state.metadata = {
    [threadId]: { title: "SENTINEL METADATA TITLE", projectId: null },
  };
  await using screen = await render(
    <ThreadContextChip record={{ environmentId, threadId, title: "SENTINEL RECORD TITLE" }} />,
  );
  expect(screen.container.textContent).not.toContain("SENTINEL");
  await expect
    .element(screen.getByRole("link", { name: `Thread, ${alias}`, exact: true }))
    .toBeVisible();

  state.metadata = null;
  await act(() =>
    screen.rerender(
      <ThreadContextChip record={{ environmentId, threadId, title: "SENTINEL RECORD TITLE" }} />,
    ),
  );
  expect(screen.container.textContent).not.toContain("SENTINEL");

  await act(() => setPrivacyModeEnabled(false));
  await expect
    .element(screen.getByRole("link", { name: "Thread, SENTINEL RECORD TITLE", exact: true }))
    .toBeVisible();
});
