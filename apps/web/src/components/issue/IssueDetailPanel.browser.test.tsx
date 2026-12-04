import { EnvironmentId, type IssueDetail } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";

const url = "https://github.com/owner/repo/issues/7";
const detail = vi.hoisted(() => ({
  tracker: "github",
  host: "github.com",
  scope: "owner/repo",
  key: "7",
  displayKey: "#7",
  title: "Something is broken",
  url: "https://github.com/owner/repo/issues/7",
  author: null,
  state: { category: "open", name: "Open" },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  projectId: "project-1",
  projectTitle: "Project",
  writable: true,
  capabilities: {
    create: false,
    edit: true,
    comment: false,
    labels: true,
    assignees: true,
    reactions: false,
    templates: false,
    linkedPullRequests: false,
    events: false,
    search: false,
  },
  viewerPermissions: {
    setState: false,
    comment: false,
    edit: true,
    labels: true,
    assignees: true,
  },
  states: [],
  viewer: null,
  body: "",
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
})) as unknown as IssueDetail;

const state = vi.hoisted(() => ({
  openLink: vi.fn(async () => {}),
  comment: vi.fn(async (_value: unknown) => ({ _tag: "Success" })),
  commentCommand: null as unknown,
}));

vi.mock(import("~/browser/useOpenLink"), () => ({ useOpenLink: () => state.openLink }));
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const actual = await original();
  return {
    useAtomCommand: ((command, options) =>
      command === state.commentCommand
        ? state.comment
        : actual.useAtomCommand(command, options)) as typeof actual.useAtomCommand,
  };
});
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("~/state/issues"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const actual = await original();
  const detailAtom = Atom.make(AsyncResult.success(detail));
  const commentableIssueAtoms = new Map(
    ["8", "9"].map((key) => [
      key,
      Atom.make(
        AsyncResult.success({
          ...detail,
          key,
          displayKey: `#${key}`,
          url: `https://github.com/owner/repo/issues/${key}`,
          capabilities: { ...detail.capabilities, comment: true },
          viewerPermissions: { ...detail.viewerPermissions, comment: true },
        }),
      ),
    ]),
  );
  const candidatesAtom = Atom.make(
    AsyncResult.success({
      labels: [
        { name: "bug", color: "d73a4a", description: null },
        { name: "docs", color: "0075ca", description: null },
      ],
      assignees: [
        { id: "1", login: "alice", name: null, avatarUrl: null },
        { id: "2", login: "bob", name: null, avatarUrl: null },
      ],
      truncated: false,
    }),
  );
  const allowed = Atom.make(true);
  const comment = { ...actual.issueEnvironment.comment, permissionAtom: () => allowed };
  state.commentCommand = comment;
  return {
    ...actual,
    issueEnvironment: {
      ...actual.issueEnvironment,
      detail: (({ input }: { input: { key: string } }) =>
        commentableIssueAtoms.get(input.key) ?? detailAtom) as never,
      candidates: (() => candidatesAtom) as never,
      comment,
    },
  };
});

import { RightPanelSheet } from "../RightPanelSheet";
import { IssueDetailPanel } from "./IssueDetailPanel";

const reference = {
  projectId: "project-1" as never,
  tracker: "github" as never,
  scope: "owner/repo",
  key: "7",
};

function setComments(comments: IssueDetail["comments"]) {
  state.openLink.mockClear();
  (detail as { comments: unknown }).comments = comments;
}

describe("IssueDetailPanel", () => {
  it("opens the issue number through the link-target setting, not a popup", async () => {
    setComments([]);
    const threadRef = { environmentId: "env-1", threadId: "thread-1" } as never;
    await using screen = await render(
      <IssueDetailPanel
        environmentId={"env-1" as never}
        reference={reference}
        threadRef={threadRef}
      />,
    );
    const number = screen.getByRole("link", { name: "Open #7 on GitHub" });
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    (await number.element()).dispatchEvent(click);

    expect(click.defaultPrevented).toBe(true);
    expect(state.openLink).toHaveBeenCalledOnce();
    expect(state.openLink).toHaveBeenCalledWith(url, { event: expect.anything() });
  });

  it("opens a comment's timestamp through the link-target setting, not a popup", async () => {
    const commentUrl = `${url}#issuecomment-1`;
    setComments([
      {
        id: "1",
        author: null,
        body: "Same here",
        createdAt: "2026-01-02T00:00:00.000Z",
        url: commentUrl,
      },
    ]);
    await using screen = await render(
      <IssueDetailPanel
        environmentId={"env-1" as never}
        reference={reference}
        threadRef={{ environmentId: "env-1", threadId: "thread-1" } as never}
      />,
    );
    const link = await vi.waitFor(() => {
      const found = screen.container.querySelector(`a[href="${commentUrl}"]`);
      expect(found).not.toBeNull();
      return found!;
    });
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(click);

    expect(click.defaultPrevented).toBe(true);
    expect(state.openLink).toHaveBeenCalledOnce();
    expect(state.openLink).toHaveBeenCalledWith(commentUrl, { event: expect.anything() });
  });

  it("Escape cancels the title edit without closing the right panel sheet", async () => {
    setComments([]);
    const onCloseSheet = vi.fn();
    await using _screen = await render(
      <RightPanelSheet animationDurationMs={0} open onClose={onCloseSheet}>
        <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />
      </RightPanelSheet>,
    );
    const editTitleButton = page.getByRole("button", { name: "Edit title" });
    await act(() => (editTitleButton.element() as HTMLElement).click());
    const input = page.getByRole("textbox", { name: "Issue title" });
    await expect.element(input).toHaveFocus();

    await userEvent.keyboard("{Escape}");
    await expect.element(input).not.toBeInTheDocument();
    await expect.element(editTitleButton).toHaveFocus();
    expect(onCloseSheet).not.toHaveBeenCalled();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(onCloseSheet).toHaveBeenCalledTimes(1));
  });

  it("returns focus to Edit description when cancelling the description edit", async () => {
    setComments([]);
    await using screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    const editDescriptionButton = screen.getByRole("button", { name: "Edit description" });
    await editDescriptionButton.click();
    const editor = screen.getByRole("textbox", { name: "Description" });
    await expect.element(editor).toHaveFocus();

    await userEvent.keyboard("{Tab}");
    await expect.element(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(editor).not.toBeInTheDocument();
    await expect.element(editDescriptionButton).toHaveFocus();
  });

  it("finds a label when the search has surrounding spaces", async () => {
    setComments([]);
    await using screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    await screen.getByRole("combobox", { name: "Change labels" }).click();
    await userEvent.fill(page.getByRole("combobox", { name: "Search labels" }), " bug ");

    await expect.element(page.getByRole("option", { name: "bug" })).toBeInTheDocument();
    await expect.element(page.getByRole("option", { name: "docs" })).not.toBeInTheDocument();
  });

  it("finds an assignee when the search has surrounding spaces", async () => {
    setComments([]);
    await using screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    await screen.getByRole("combobox", { name: "Change assignees" }).click();
    await userEvent.fill(page.getByRole("combobox", { name: "Search people" }), " alice ");

    await expect.element(page.getByRole("option", { name: "alice" })).toBeInTheDocument();
    await expect.element(page.getByRole("option", { name: "bob" })).not.toBeInTheDocument();
  });

  it("clears the comment after a successful post so another can be written", async () => {
    state.comment.mockClear();
    const commentReference = { ...reference, key: "8" };
    await using _screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={commentReference} />,
    );
    const field = page.getByRole("textbox", { name: "Add a comment" });
    const send = page.getByRole("button", { name: "Comment", exact: true });

    await userEvent.fill(field, "We have shipped a fix.");
    await send.click();
    await expect.element(field).toHaveValue("");
    await userEvent.fill(field, "Customer confirmed on a call.");
    await send.click();
    await expect.element(field).toHaveValue("");
    expect(state.comment.mock.calls.map(([value]) => value)).toEqual([
      { environmentId: "env-1", input: { ...commentReference, body: "We have shipped a fix." } },
      {
        environmentId: "env-1",
        input: { ...commentReference, body: "Customer confirmed on a call." },
      },
    ]);
  });

  it("keeps an expanded comment expanded after switching to another tab and back", async () => {
    setComments([
      {
        id: "long",
        author: null,
        body: Array.from({ length: 40 }, (_, index) => `Log line ${index + 1}`).join("\n\n"),
        createdAt: "2026-01-02T00:00:00.000Z",
        url: `${url}#issuecomment-long`,
      },
    ]);
    const threadRef = { environmentId: "env-1", threadId: "thread-1" } as never;
    const issueTab = (
      <IssueDetailPanel
        key="issue-tab"
        environmentId={"env-1" as never}
        reference={reference}
        threadRef={threadRef}
      />
    );
    await using screen = await render(issueTab);
    await screen.getByRole("button", { name: "Show full comment" }).click();
    await expect.element(screen.getByRole("button", { name: "Show less" })).toBeInTheDocument();

    await screen.rerender(<div>Another tab</div>);
    await screen.rerender(issueTab);

    await expect
      .element(screen.getByRole("button", { name: "Show less" }))
      .toHaveAttribute("aria-expanded", "true");
  });

  it("keeps an unsent draft across issues until it posts", async () => {
    state.comment.mockClear();
    state.comment.mockResolvedValueOnce(AsyncResult.failure(Cause.fail("Try again")));
    const panel = (key: string) => (
      <IssueDetailPanel
        key={key}
        environmentId={EnvironmentId.make("draft-env")}
        reference={{ ...reference, key }}
      />
    );
    const body = "The billing portal is available again.";
    await using screen = await render(panel("8"));
    const field = screen.getByRole("textbox", { name: "Add a comment" });
    const send = screen.getByRole("button", { name: "Comment", exact: true });
    await userEvent.fill(field, body);

    await screen.rerender(panel("9"));
    await expect.element(field).toHaveValue("");

    await screen.rerender(panel("8"));
    await expect.element(field).toHaveValue(body);
    await send.click();
    await expect.element(send).toBeEnabled();
    await expect.element(field).toHaveValue(body);

    await send.click();
    await expect.element(field).toHaveValue("");
    await expect.element(field).toHaveFocus();
    expect(state.comment).toHaveBeenLastCalledWith({
      environmentId: "draft-env",
      input: { ...reference, key: "8", body },
    });
  });

  it("returns focus to Link to thread when Escape closes the thread picker", async () => {
    setComments([]);
    await using screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    const linkButton = screen.getByRole("button", { name: "Link to thread" });
    await act(() => (linkButton.element() as HTMLElement).focus());

    await userEvent.keyboard("{Enter}");
    const search = page.getByPlaceholder("Search threads or projects...");
    await expect.element(search).toHaveFocus();

    await userEvent.keyboard("{Escape}");
    await expect.element(search).not.toBeInTheDocument();
    await expect.element(linkButton).toHaveFocus();
  });
});
