import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type PullRequestDetailView,
  type PullRequestComparison,
  type PullRequestDiffResult,
} from "@t3tools/contracts";
import { cloneElement } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { RegistryProvider } from "@effect/atom-react";
import { page } from "vite-plus/test/browser";
import { persistClientSettingsPatch } from "../../hooks/useSettings";
import { setAppearanceMode } from "../../hooks/useTheme";
import { WorkerPoolManager } from "@pierre/diffs/worker";
import { createWorkspaceFocusController, workspaceAreaProps } from "~/lib/workspaceFocus";
import { act, stubGlobal } from "../../../test/render";

vi.mock(import("~/hooks/useUiTranslation"), async () => {
  const { translateUi } = await import("@t3tools/shared/uiLocale");
  return { useUiTranslation: () => translateUi.bind(null, "en") };
});

const diffAtoms = await vi.hoisted(async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const filePatch = (path: string, addition = "after()", contextLines = 5) =>
    [
      `diff --git a/${path} b/${path}`,
      "index 1111111..2222222 100644",
      `--- a/${path}`,
      `+++ b/${path}`,
      "@@ -1,6 +1,6 @@",
      "-before()",
      `+${addition}`,
      " one()",
      " two()",
      " three()",
      " four()",
      " five()",
      ...Array.from({ length: Math.max(0, contextLines - 5) }, (_, index) => ` extra_${index}()`),
      "",
    ].join("\n");
  const firstPage: PullRequestDiffResult = {
    patch: filePatch("a.ts"),
    truncated: false,
    nextCursor: null,
  };
  // Keyed by the tall variant too: the family caches its pages across tests.
  const pagedDiffAtom = Atom.family((variant: string) => {
    const shortPages = variant.startsWith("short");
    const tallFirstFile = variant.endsWith("tall");
    const pages: Record<string, PullRequestDiffResult> = {
      first: {
        patch: Array.from({ length: shortPages ? 2 : 40 }, (_, index) =>
          filePatch(
            index === 1 ? "early-1.test.ts" : `early-${index}.ts`,
            "after()",
            // The preview shows one file at a time; make the first one tall enough to scroll.
            index === 0 && tallFirstFile ? 120 : 5,
          ),
        ).join(""),
        truncated: true,
        nextCursor: "page-2",
      },
      "page-2": {
        patch: (shortPages ? filePatch("late.ts") : "") + filePatch("late.test.ts"),
        truncated: false,
        nextCursor: null,
      },
    };
    return Atom.family((cursor: string) => Atom.make(AsyncResult.success(pages[cursor]!)));
  });
  return {
    // An environment query whose refetch returns equal content hands back the previous value
    // itself, so a refresh publishes a new result around the very same page.
    diffAtom: Atom.make(() => AsyncResult.success(firstPage)),
    whitespaceOnlyDiffAtom: Atom.make(
      AsyncResult.success({ ...firstPage, patch: filePatch("a.ts", "  before()") }),
    ),
    onlyTestFilesDiffAtom: Atom.make(
      AsyncResult.success({ ...firstPage, patch: filePatch("a.test.ts") }),
    ),
    leadingSpaceDiffAtom: Atom.make(
      AsyncResult.success({
        ...firstPage,
        patch: [" note.txt", "note.txt"]
          .map((path) =>
            [
              `diff --git a/${path} b/${path}`,
              "new file mode 100644",
              "--- /dev/null",
              `+++ b/${path}`,
              "@@ -0,0 +1 @@",
              `+Added ${JSON.stringify(path)}`,
              "",
            ].join("\n"),
          )
          .join(""),
      }),
    ),
    testFileDiffAtom: Atom.make(() =>
      AsyncResult.success({
        patch:
          filePatch("early-0.ts") +
          filePatch("early-1.test.ts", "testOnly()") +
          filePatch("early-2.generated.ts") +
          (mocks.refreshed ? filePatch("early-3.ts") : ""),
        truncated: false,
        nextCursor: null,
      }),
    ),
    pagedDiffAtom,
  };
});
const {
  diffAtom,
  whitespaceOnlyDiffAtom,
  onlyTestFilesDiffAtom,
  leadingSpaceDiffAtom,
  testFileDiffAtom,
  pagedDiffAtom,
} = diffAtoms;

const mocks = vi.hoisted(() => ({
  compare:
    vi.fn<
      () => Promise<
        { _tag: "Success"; value: PullRequestComparison } | { _tag: "Failure"; error: unknown }
      >
    >(),
  paged: false,
  shortPages: false,
  withTestFile: false,
  onlyTestFiles: false,
  whitespaceOnly: false,
  withLeadingSpaceFile: false,
  refreshed: false,
  tallFirstFile: false,
  diffCommits: [] as Array<string | undefined>,
  viewedPaths: null as ReadonlySet<string> | null,
  viewedListeners: new Set<() => void>(),
}));

function deliverViewedPaths(paths: ReadonlySet<string> | null) {
  mocks.viewedPaths = paths;
  for (const listener of mocks.viewedListeners) listener();
}

vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  // Thread commands resolve like Atom commands do; a bare vi.fn() would reject inside send().
  useAtomCommand: ((command: { label?: string }) =>
    command.label === "environment-data:pull-requests:compare"
      ? mocks.compare
      : vi.fn(async () => ({ _tag: "Success", value: undefined }))) as never,
}));
vi.mock(import("./usePullRequestFilesViewed"), async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    mocks.viewedListeners.add(listener);
    return () => mocks.viewedListeners.delete(listener);
  };
  return {
    usePullRequestFilesViewed: () => {
      const viewedPaths = useSyncExternalStore(subscribe, () => mocks.viewedPaths);
      return {
        enabled: viewedPaths !== null,
        viewedCount: viewedPaths?.size ?? 0,
        isViewed: (path: string) => viewedPaths?.has(path) === true,
        isStale: () => false,
        setViewed: (path: string, viewed: boolean) => {
          const next = new Set(mocks.viewedPaths);
          if (viewed) next.add(path);
          else next.delete(path);
          deliverViewedPaths(next);
        },
        truncated: false,
        error: null,
        refresh: () => {},
      };
    },
  };
});
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      diff: (({ input }: { input: { cursor?: string; commit?: string } }) => {
        mocks.diffCommits.push(input.commit);
        if (mocks.paged)
          return pagedDiffAtom(
            `${mocks.shortPages ? "short" : "long"}-${mocks.tallFirstFile ? "tall" : "plain"}`,
          )(input.cursor ?? "first");
        if (mocks.onlyTestFiles) return onlyTestFilesDiffAtom;
        if (mocks.whitespaceOnly) return whitespaceOnlyDiffAtom;
        if (mocks.withLeadingSpaceFile) return leadingSpaceDiffAtom;
        return mocks.withTestFile ? testFileDiffAtom : diffAtom;
      }) as never,
    },
  };
});
import { render } from "../../../test/render";
import { IncrementalReviewContext } from "./IncrementalReviewSession";
import PullRequestCodeTab from "./PullRequestCodeTab";
import { __resetUnsentRepliesForTests } from "./PullRequestReviewAnnotation";

const detail: PullRequestDetailView = {
  provider: SourceControlProviderKind.make("github"),
  projectId: ProjectId.make("project"),
  projectTitle: "Project",
  workspaceRoot: "/workspace",
  repository: "owner/repo",
  number: 1,
  title: "Test pull request",
  body: "",
  url: "https://github.com/owner/repo/pull/1",
  author: { login: "author", name: null, avatarUrl: null },
  viewer: "author",
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 1,
  changedFiles: 1,
  headBranch: "feature",
  baseBranch: "main",
  createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-01T00:00:00Z",
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [],
  comments: [],
  commentCount: 0,
  commentsTruncated: false,
  reviewThreads: [],
  commits: [],
  mergeCapabilities: { merge: false, squash: false, rebase: false },
  capabilities: {
    diff: true,
    comment: false,
    search: true,
    actions: [],
    mergeMethods: [],
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
    edit: { changeRequest: false, comment: false },
  },
  viewerPermissions: {
    actions: [],
    comment: false,
    resolve: false,
    verdicts: [],
    requestReviewers: false,
  },
};

function setup({ paged }: { paged: boolean }) {
  window.localStorage.removeItem("t3code.diffHideTestFiles");
  __resetUnsentRepliesForTests();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  mocks.compare.mockReset();
  mocks.paged = paged;
  mocks.shortPages = false;
  mocks.tallFirstFile = false;
  mocks.withTestFile = false;
  mocks.onlyTestFiles = false;
  mocks.whitespaceOnly = false;
  mocks.withLeadingSpaceFile = false;
  mocks.refreshed = false;
  mocks.diffCommits = [];
  mocks.viewedPaths = null;
  mocks.viewedListeners.clear();
  // The tab remembers folds and scroll per pull request for the session; each test starts fresh.
  const environmentId = EnvironmentId.make(expect.getState().currentTestName ?? "environment");
  return { environmentId, tab: tabIn(environmentId) };
}

function comparison(overrides: Partial<PullRequestComparison> = {}): PullRequestComparison {
  return {
    patch: "",
    nextCursor: null,
    historyRewritten: false,
    threads: [],
    threadsIncomplete: false,
    truncated: false,
    ...overrides,
  };
}

function filePatch(path: string, oldLine = "10", newLine = "12") {
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${oldLine}\n+${newLine}\n`;
}

const tabIn =
  (environmentId: EnvironmentId) =>
  (
    refreshToken: number,
    revealRequest: { readonly path: string; readonly nonce: number } | null = null,
    revealUrl?: string,
    onRevealSettled?: (url: string) => void,
    reviewThreads?: PullRequestDetailView["reviewThreads"],
  ) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={environmentId}
      reference={detail}
      detail={{
        ...detail,
        changedFiles: mocks.paged
          ? mocks.shortPages
            ? 4
            : 41
          : mocks.withLeadingSpaceFile
            ? 2
            : 1,
        capabilities: { ...detail.capabilities, viewedFiles: "host" },
        ...(reviewThreads ? { reviewThreads } : {}),
      }}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
      refreshToken={refreshToken}
      revealRequest={revealRequest}
      revealUrl={revealUrl}
      onRevealSettled={onRevealSettled}
    />
  );

it("navigates incremental review pages and releases the shortcut when the experiment closes", async () => {
  const { tab } = setup({ paged: false });
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const c = "c".repeat(40);
  const progress = {
    host: "github.com",
    accountId: "7",
    viewer: "author",
    sha: a,
    revision: 1,
    epoch: "session",
  };
  const enabled = {
    key: "pr",
    progress,
    accountRef: detail,
    saving: false,
    loading: false,
    denied: false,
    mark: vi.fn(),
    reload: vi.fn(),
    complete: vi.fn(),
    reviewInput: {},
  };
  const renderTab = (on: boolean, saved = progress) => (
    <IncrementalReviewContext value={on ? { ...enabled, progress: saved } : null}>
      {cloneElement(tab(0), {
        detail: {
          ...detail,
          headSha: c,
          capabilities: { ...detail.capabilities, compareCommits: true },
          commits: [a, b, c].map((oid) => ({
            oid,
            messageHeadline: oid[0]!,
            committedDate: detail.createdAt,
          })),
        },
      })}
    </IncrementalReviewContext>
  );
  for (const [file, nextCursor] of [
    ["one.txt", "2"],
    ["two.txt", null],
    ["new-baseline.txt", null],
  ] as const) {
    mocks.compare.mockResolvedValueOnce({
      _tag: "Success",
      value: {
        patch: `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-10\n+12\n`,
        nextCursor,
        historyRewritten: false,
        threads: [],
        threadsIncomplete: false,
        truncated: false,
      },
    });
  }
  const container = document.createElement("div");
  container.className = "h-[700px] w-[900px]";
  await using screen = await render(renderTab(true), { container });
  await screen.getByRole("button", { name: "Diff scope: All commits" }).click();
  await page.getByText("Since last review", { exact: true }).click();
  await expect.element(screen.getByText("one.txt", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: /Next item/ }).click();
  await userEvent.keyboard("j");
  await expect.element(screen.getByText("two.txt", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Last item", { exact: true })).toBeVisible();
  await userEvent.keyboard("k");
  await expect.element(screen.getByText("First item", { exact: true })).toBeVisible();
  await screen.rerender(renderTab(true, { ...progress, sha: b, revision: 2 }));
  await expect.element(screen.getByText("new-baseline.txt", { exact: true })).toBeVisible();
  expect(mocks.compare).toHaveBeenLastCalledWith(
    expect.objectContaining({ input: expect.objectContaining({ from: b, to: c }) }),
    expect.anything(),
  );
  await screen.rerender(renderTab(true, { ...progress, sha: c, revision: 3 }));
  await expect.element(screen.getByText("Already reviewed the current version")).toBeVisible();
  await expect.element(screen.getByText("new-baseline.txt")).not.toBeInTheDocument();
  await screen.rerender(renderTab(false));
  await expect
    .element(screen.getByRole("button", { name: "Diff scope: All commits" }))
    .toBeVisible();
  await expect.element(screen.getByRole("button", { name: /Next item/ })).not.toBeInTheDocument();
  expect(enabled.mark).not.toHaveBeenCalled();
  expect(mocks.compare).toHaveBeenCalledTimes(3);
});

it("keeps a manually picked comparison while progress identity loads and clears it on identity change", async () => {
  const { tab } = setup({ paged: false });
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const c = "c".repeat(40);
  const d = "d".repeat(40);
  const saved = {
    host: "github.com",
    accountId: "7",
    viewer: "author",
    sha: a,
    revision: 1,
    epoch: "session",
  };
  mocks.compare.mockResolvedValue({
    _tag: "Success",
    value: comparison({ patch: filePatch("manual.txt") }),
  });
  const renderTab = (progress: typeof saved | null, loading: boolean, head = c) => (
    <IncrementalReviewContext
      value={{
        key: "pr",
        progress,
        accountRef: detail,
        saving: false,
        loading,
        denied: false,
        mark: vi.fn(),
        reload: vi.fn(),
        complete: vi.fn(),
        reviewInput: {},
      }}
    >
      {cloneElement(tab(0), {
        detail: {
          ...detail,
          headSha: head,
          capabilities: { ...detail.capabilities, compareCommits: true },
          commits: [a, b, c, d].slice(0, head === d ? 4 : 3).map((oid) => ({
            oid,
            messageHeadline: oid[0]!,
            committedDate: detail.createdAt,
          })),
        },
      })}
    </IncrementalReviewContext>
  );
  const container = document.createElement("div");
  container.className = "h-[700px] w-[900px]";
  await using screen = await render(renderTab(null, true), { container });
  await screen.getByRole("button", { name: "Diff scope: All commits" }).click();
  await page.getByText("Compare two versions", { exact: true }).click();
  await screen.rerender(renderTab(saved, false));
  await page.getByRole("combobox", { name: "End version" }).click();
  await page.getByRole("option", { name: /bbbbbbbbb/ }).click();
  await expect.element(page.getByRole("button", { name: "Compare", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
  await expect.element(screen.getByText("manual.txt", { exact: true })).toBeVisible();
  await expect
    .element(
      screen.getByRole("button", { name: "New commits available. Compare with the new head" }),
    )
    .not.toBeInTheDocument();
  await screen.rerender(renderTab(saved, false, d));
  await expect
    .element(
      screen.getByRole("button", { name: "New commits available. Compare with the new head" }),
    )
    .toBeVisible();
  await expect.element(screen.getByText("manual.txt", { exact: true })).toBeVisible();
  expect(mocks.compare).toHaveBeenLastCalledWith(
    expect.objectContaining({ input: expect.objectContaining({ from: a, to: b }) }),
    expect.anything(),
  );
  await screen
    .getByRole("button", { name: "New commits available. Compare with the new head" })
    .click();
  await vi.waitFor(() =>
    expect(mocks.compare).toHaveBeenLastCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ from: a, to: d }) }),
      expect.anything(),
    ),
  );
  await screen.rerender(renderTab({ ...saved, accountId: "8" }, false, d));
  await expect
    .element(screen.getByRole("button", { name: "Diff scope: All commits" }))
    .toBeVisible();
  await expect.element(screen.getByText("manual.txt")).not.toBeInTheDocument();
});

it("recovers failed pages and partial discussions without losing loaded files", async () => {
  const { tab } = setup({ paged: false });
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const c = "c".repeat(40);
  const progress = {
    host: "github.com",
    accountId: "7",
    viewer: "author",
    sha: a,
    revision: 1,
    epoch: "session",
  };
  const enabled = {
    key: "pr",
    progress,
    accountRef: detail,
    saving: false,
    loading: false,
    denied: false,
    mark: vi.fn(),
    reload: vi.fn(),
    complete: vi.fn(),
    reviewInput: {},
  };
  const comment = (id: string, body: string) => ({
    id,
    author: null,
    body,
    createdAt: detail.createdAt,
    url: null,
  });
  const thread = (comments: ReadonlyArray<ReturnType<typeof comment>>) => ({
    id: "thread-1",
    path: "two.txt",
    line: 1,
    side: "right" as const,
    isResolved: false,
    isOutdated: false,
    comments,
    commentCount: 2,
  });
  const partial = thread([comment("c1", "first reply")]);
  const full = thread([comment("c1", "first reply"), comment("c2", "second reply")]);
  mocks.compare
    .mockResolvedValueOnce({
      _tag: "Success",
      value: comparison({ patch: filePatch("one.txt"), nextCursor: "2" }),
    })
    .mockResolvedValueOnce({ _tag: "Failure", error: new Error("timeout") })
    .mockResolvedValueOnce({
      _tag: "Success",
      value: comparison({ patch: filePatch("two.txt"), threads: [partial] }),
    })
    .mockResolvedValueOnce({
      _tag: "Success",
      value: comparison({ threads: [full] }),
    });
  const container = document.createElement("div");
  container.className = "h-[700px] w-[900px]";
  await using screen = await render(
    <IncrementalReviewContext value={enabled}>
      {cloneElement(tab(0), {
        detail: {
          ...detail,
          headSha: c,
          capabilities: { ...detail.capabilities, compareCommits: true },
          commits: [a, b, c].map((oid) => ({
            oid,
            messageHeadline: oid[0]!,
            committedDate: detail.createdAt,
          })),
        },
      })}
    </IncrementalReviewContext>,
    { container },
  );
  await screen.getByRole("button", { name: "Diff scope: All commits" }).click();
  await page.getByText("Since last review", { exact: true }).click();
  await expect.element(screen.getByText("one.txt", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Load more files" }).click();
  await expect.element(screen.getByText(/The remaining files could not be loaded\./)).toBeVisible();
  await expect.element(screen.getByText("one.txt", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Retry" }).click();
  await expect.element(screen.getByText("two.txt", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("one.txt", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("first reply", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByText(/Some discussions or replies could not be loaded\./))
    .toBeVisible();
  await screen.getByRole("button", { name: "Retry" }).click();
  await expect.element(screen.getByText("second reply", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByText(/Some discussions or replies could not be loaded\./))
    .not.toBeInTheDocument();
  await expect.element(screen.getByText("first reply", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("one.txt", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("two.txt", { exact: true })).toBeVisible();
  expect(mocks.compare).toHaveBeenCalledTimes(4);
  expect(mocks.compare).toHaveBeenLastCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({ from: a, to: c, cursor: "2", checkpoint: progress }),
    }),
    expect.anything(),
  );
  expect(enabled.mark).not.toHaveBeenCalled();
});

it("keeps the diff after a refresh that brings back the same page", async () => {
  const { tab } = setup({ paged: false });
  const container = document.createElement("div");
  container.className = "h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });
  await expect.element(screen.getByText("1 file", { exact: true })).toBeVisible();

  await screen.rerender(tab(1));

  await expect
    .element(screen.getByText("This pull request has no file changes."))
    .not.toBeInTheDocument();
  await expect.element(screen.getByText("1 file", { exact: true })).toBeVisible();
});

it("can show all files again from the narrow Code tab empty state", async () => {
  const { tab } = setup({ paged: false });
  mocks.onlyTestFiles = true;
  using _preferences = {
    [Symbol.dispose]() {
      window.localStorage.removeItem("t3code.diffHideTestFiles");
      window.localStorage.removeItem("t3code.diffHideMarkdownFiles");
    },
  };
  const container = document.createElement("div");
  container.className = "h-[700px] w-[429px]";
  await using screen = await render(tab(0), { container });
  await screen.getByRole("button", { name: "Filter files", exact: true }).click();
  await page.getByRole("menuitemcheckbox", { name: "Hide test files", exact: true }).click();
  await userEvent.keyboard("{Escape}");

  await expect
    .element(screen.getByText("All files are hidden by filters.", { exact: true }))
    .toBeVisible();
  await screen.getByRole("button", { name: "Show all files", exact: true }).click();
  await expect.element(screen.getByText("a.test.ts", { exact: true }).first()).toBeVisible();
});

it("renders files expanded by default without collapse controls and keeps files open on header click", async () => {
  const { tab } = setup({ paged: false });
  mocks.withLeadingSpaceFile = true;
  const container = document.createElement("div");
  container.className = "h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });

  await expect.element(screen.getByText('Added " note.txt"', { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /^(Expand|Collapse) diff$/ }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: /^(Expand|Collapse) all files$/ }))
    .not.toBeInTheDocument();
  const title = await vi.waitFor(() => {
    const element = container
      .querySelector("diffs-container")
      ?.shadowRoot?.querySelector<HTMLElement>("[data-title]");
    expect(element?.textContent).toBe(" note.txt");
    return element!;
  });

  await act(() => {
    title.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true }));
  });

  await expect.element(screen.getByText('Added " note.txt"', { exact: true })).toBeVisible();
  await screen.getByRole("treeitem", { name: "note.txt", exact: true }).last().click();
  await vi.waitFor(() => {
    const nextTitle = container
      .querySelector("diffs-container")
      ?.shadowRoot?.querySelector<HTMLElement>("[data-title]");
    expect(nextTitle?.textContent).toBe("note.txt");
  });
  await expect.element(screen.getByText('Added "note.txt"', { exact: true })).toBeVisible();
});

it("updates Viewed marks without collapsing the displayed file", async () => {
  const { tab } = setup({ paged: false });
  mocks.viewedPaths = new Set(["a.ts"]);
  const container = document.createElement("div");
  container.className = "h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });
  await expect.element(screen.getByRole("checkbox", { name: "Viewed" })).toBeChecked();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();

  screen.getByRole("checkbox", { name: "Viewed" }).element().focus();
  await userEvent.keyboard(" ");
  await expect.element(screen.getByRole("checkbox", { name: "Viewed" })).not.toBeChecked();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
  screen.getByRole("checkbox", { name: "Viewed" }).element().focus();
  await userEvent.keyboard(" ");
  await expect.element(screen.getByRole("checkbox", { name: "Viewed" })).toBeChecked();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();

  deliverViewedPaths(new Set());
  await expect.element(screen.getByRole("checkbox", { name: "Viewed" })).not.toBeChecked();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
  deliverViewedPaths(new Set(["a.ts"]));
  await expect.element(screen.getByRole("checkbox", { name: "Viewed" })).toBeChecked();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
});

// regression: #13279 a Viewed answer that lands after a link reveals a file must not fold it
it("keeps a revealed file open when its Viewed mark loads afterwards", async () => {
  const { tab } = setup({ paged: false });
  mocks.viewedPaths = new Set();
  const container = document.createElement("div");
  container.className = "h-[700px] w-[900px]";
  await using screen = await render(tab(0, { path: "a.ts", nonce: 1 }), { container });
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();

  deliverViewedPaths(new Set(["a.ts"]));
  await expect.element(screen.getByRole("checkbox", { name: "Viewed" })).toBeChecked();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
});

function pagedContainer() {
  const container = document.createElement("div");
  container.className = "h-[500px] w-[900px]";
  return container;
}

async function expectFileHeaderShown(
  screen: Awaited<ReturnType<typeof render>>,
  container: HTMLElement,
  path: string,
) {
  const header = screen.getByText(path, { exact: true }).first();
  await expect.element(header).toBeInTheDocument();
  await vi.waitFor(() => {
    const bounds = container.querySelector(".diff-render-surface")!.getBoundingClientRect();
    const { top, bottom } = header.element().getBoundingClientRect();
    expect(top).toBeGreaterThanOrEqual(bounds.top);
    expect(bottom).toBeLessThanOrEqual(bounds.bottom);
  });
}

it("scrolls to a file asked for as the tab opens", async () => {
  const { tab } = setup({ paged: true });
  const container = pagedContainer();
  await using screen = await render(tab(0, { path: "early-39.ts", nonce: 1 }), { container });

  await expectFileHeaderShown(screen, container, "early-39.ts");
  await vi.waitFor(() => {
    const titles = [...container.querySelectorAll("diffs-container")].flatMap((element) =>
      [...(element.shadowRoot?.querySelectorAll("[data-title]") ?? [])].map(
        (title) => title.textContent,
      ),
    );
    expect(titles).toEqual(["early-39.ts"]);
  });
  const previousFile = screen.getByRole("treeitem", { name: "early-38.ts", exact: true });
  await expect.element(previousFile).toBeVisible();
  previousFile.element().focus({ preventScroll: true });
  await userEvent.keyboard("{Enter}");
  await expectFileHeaderShown(screen, container, "early-38.ts");
  await screen.rerender(tab(0, { path: "early-39.ts", nonce: 2 }));
  await expectFileHeaderShown(screen, container, "early-39.ts");
});

it("pages forward to a file asked for that is not loaded yet, then scrolls to it", async () => {
  const { tab } = setup({ paged: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    diffFilesCollapsed: true,
  });
  using _preferences = {
    [Symbol.dispose]() {
      window.localStorage.removeItem("t3code.diffHideTestFiles");
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const container = pagedContainer();
  await using screen = await render(tab(0), { container });
  await expect.element(screen.getByText("early-0.ts", { exact: true }).first()).toBeVisible();
  await screen.getByRole("button", { name: "Filter files", exact: true }).click();
  await page.getByRole("menuitemcheckbox", { name: "Hide test files", exact: true }).click();
  await userEvent.keyboard("{Escape}");

  const url = `${detail.url}/files#diff-${bytesToHex(sha256(new TextEncoder().encode("late.test.ts")))}R4-R5`;
  const settled = vi.fn();
  await screen.rerender(tab(0, null, url, settled));

  await expectFileHeaderShown(screen, container, "late.test.ts");
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
  await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(url));
  // A settled link keeps its test file past the filter, and a later click reveals it again.
  await screen.rerender(tab(0, { path: "early-0.ts", nonce: 1 }));
  await expectFileHeaderShown(screen, container, "early-0.ts");
  await screen.rerender(tab(0, { path: "early-0.ts", nonce: 1 }, url, settled));
  await expectFileHeaderShown(screen, container, "late.test.ts");
});

it("keeps a linked test file expanded when a refresh changes the rest of the diff", async () => {
  const { tab } = setup({ paged: false });
  mocks.withTestFile = true;
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: true });
  using _preferences = {
    [Symbol.dispose]() {
      window.localStorage.removeItem("t3code.diffHideTestFiles");
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });
  await screen.getByRole("button", { name: "Filter files", exact: true }).click();
  await page.getByRole("menuitemcheckbox", { name: "Hide test files", exact: true }).click();
  await userEvent.keyboard("{Escape}");

  const path = "early-1.test.ts";
  const url = `${detail.url}/files#diff-${bytesToHex(sha256(new TextEncoder().encode(path)))}`;
  const settled = vi.fn();
  await screen.rerender(tab(0, null, url, settled));
  await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(url));
  await screen.rerender(tab(0));
  const testLine = screen.getByText("testOnly()", { exact: true });
  await expect.element(testLine).toBeVisible();

  mocks.refreshed = true;
  await screen.rerender(tab(1));
  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(testLine).toBeVisible();
});

// regression: #42199 an agent's push re-keyed every file and dropped the comment being typed
it("keeps an unfinished inline comment when a background refresh changes another file", async () => {
  const { environmentId } = setup({ paged: false });
  mocks.withTestFile = true;
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const reviewable = {
    ...detail,
    capabilities: {
      ...detail.capabilities,
      review: { ...detail.capabilities.review, inlineComment: true },
    },
    viewerPermissions: { ...detail.viewerPermissions, comment: true },
  };
  const reviewTab = (backgroundRefreshToken: number) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={environmentId}
      reference={reviewable}
      detail={reviewable}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
      backgroundRefreshToken={backgroundRefreshToken}
    />
  );
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(reviewTab(0), { container });
  const hideTree = screen.getByRole("button", { name: "Hide file tree", exact: true });
  if (hideTree.query() !== null) await hideTree.click();
  const header = screen.getByText("early-0.ts", { exact: true }).first();
  await expect.element(header).toBeVisible();
  const root = header.element().getRootNode() as ShadowRoot;
  await userEvent.click(root.querySelector<HTMLElement>('[data-column-number="1"]')!);
  const input = () => screen.getByRole("textbox", { name: "Comment on lines early-0.ts:1" });
  await input().fill("Unsent review note");

  mocks.refreshed = true;
  await screen.rerender(reviewTab(1));

  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(input()).toHaveValue("Unsent review note");
});

// regression: a source file stays expanded when a background refresh changes another file
it("keeps a source file expanded when a background refresh changes another file", async () => {
  setup({ paged: false });
  mocks.withTestFile = true;
  // Its own registry, so the refreshed patch an earlier test cached is not the starting diff.
  const backgroundTab = (backgroundRefreshToken: number) => (
    <RegistryProvider>
      <PullRequestCodeTab
        scrollerRef={() => {}}
        environmentId={EnvironmentId.make("environment")}
        reference={detail}
        detail={detail}
        selectedCommitOid={null}
        onSelectedCommitChange={() => {}}
        onRefresh={() => {}}
        backgroundRefreshToken={backgroundRefreshToken}
      />
    </RegistryProvider>
  );
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(backgroundTab(0), { container });
  await expect.element(screen.getByText("3 files", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();

  mocks.refreshed = true;
  await screen.rerender(backgroundTab(1));

  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
});

// Two short pages of a source and a test file each; the next page loads only through the file tree.
async function renderShortPages(stack: AsyncDisposableStack) {
  const { tab } = setup({ paged: true });
  mocks.shortPages = true;
  window.localStorage.setItem("t3code.pullRequestFileTreeOpen", "false");
  mocks.viewedPaths = new Set(["late.ts"]);
  stack.defer(() => {
    window.localStorage.removeItem("t3code.diffHideTestFiles");
    window.localStorage.removeItem("t3code.pullRequestFileTreeOpen");
  });
  stack.use(
    stubGlobal(
      "IntersectionObserver",
      class extends IntersectionObserver {
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          super(options?.rootMargin === "240px" ? () => {} : callback, options);
        }
      },
    ),
  );
  const container = document.createElement("div");
  container.className = "h-[1000px] w-[900px]";
  const screen = stack.use(await render(tab(0), { container }));
  const loadNextPage = async () => {
    await screen.getByRole("button", { name: "Show file tree", exact: true }).click();
    const loadMore = screen.getByRole("button", { name: "Load more files", exact: true });
    await loadMore.click();
    await expect.element(loadMore).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Hide file tree", exact: true }).click();
  };
  return { screen, loadNextPage, tab };
}

it("keeps a later test file accessible and expanded through filters and refresh", async () => {
  await using stack = new AsyncDisposableStack();
  const { screen, loadNextPage, tab } = await renderShortPages(stack);
  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("1 / 4", { exact: true })).toBeVisible();
  await loadNextPage();
  await expect.element(screen.getByText("1 / 4", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Show file tree", exact: true }).click();
  await screen.getByRole("treeitem", { name: "late.test.ts", exact: true }).click();
  await screen.getByRole("button", { name: "Hide file tree", exact: true }).click();
  await expect.element(screen.getByText("late.test.ts", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Filter files", exact: true }).click();
  await page.getByRole("menuitemcheckbox", { name: "Hide test files", exact: true }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByText("1 / 2", { exact: true })).toBeVisible();

  await screen.rerender(tab(1));
  await expect
    .element(screen.getByRole("button", { name: "1 file hidden", exact: true }))
    .toBeVisible();
  await loadNextPage();
  await screen.getByRole("button", { name: "2 files hidden", exact: true }).click();

  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("late.test.ts", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
});

it("never requests the diff of a selected commit the pull request no longer has", async () => {
  setup({ paged: false });
  const container = document.createElement("div");
  container.className = "h-[700px] w-[900px]";
  // The timeline can open a commit that a force-push removed from the pull request.
  await using screen = await render(
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={EnvironmentId.make("environment")}
      reference={detail}
      detail={{
        ...detail,
        commits: [
          {
            oid: "kept",
            messageHeadline: "Kept commit",
            committedDate: "2026-09-01T00:00:00Z",
          },
        ],
      }}
      selectedCommitOid="gone"
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
    />,
    { container },
  );

  await expect.element(screen.getByText("1 file", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Diff scope: All commits" }))
    .toBeVisible();
  expect(mocks.diffCommits).not.toContain("gone");
});

it("answers a commit's diff link only once that commit's diff is shown", async () => {
  setup({ paged: true });
  mocks.viewedPaths = new Set(["early-0.ts", "late.test.ts"]);
  const container = document.createElement("div");
  container.className = "h-[700px] w-[900px]";
  const oid = "c".repeat(40);
  const withCommit = {
    ...detail,
    changedFiles: 70,
    capabilities: { ...detail.capabilities, viewedFiles: "host" as const },
    commits: [
      {
        oid,
        messageHeadline: "Linked commit",
        committedDate: "2026-09-01T00:00:00Z",
        changedFiles: 41,
      },
    ],
  };
  const url = `${detail.url}/commits/${oid}#diff-${bytesToHex(sha256(new TextEncoder().encode("early-0.ts")))}R2`;
  const settled = vi.fn();
  const scoped = (selectedCommitOid: string | null, revealUrl?: string) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={EnvironmentId.make("environment")}
      reference={detail}
      detail={withCommit}
      selectedCommitOid={selectedCommitOid}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
      revealUrl={revealUrl}
      onRevealSettled={settled}
    />
  );
  await using screen = await render(scoped(null), { container });
  await expect.element(screen.getByText("70 files", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("2 / 70", { exact: true })).toBeVisible();

  // The panel selects the link's commit after this tab has already seen the link.
  await screen.rerender(scoped(null, url));
  expect(settled).not.toHaveBeenCalled();
  await screen.rerender(scoped(oid, url));
  await expect.element(screen.getByText("41 files", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("1+ / 41", { exact: true })).toBeVisible();
  await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(url));
});

it("hides a resolved conversation behind avatars on its line until they are clicked", async () => {
  setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const container = document.createElement("div");
  container.className = "h-[700px] w-[900px]";
  const comment = {
    author: { login: "reviewer", name: null, avatarUrl: null },
    body: "Rename this.",
    createdAt: "2026-09-01T00:00:00Z",
    url: null,
  };
  const withThread = (isResolved: boolean, oldSideToo = false) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={EnvironmentId.make("environment")}
      reference={detail}
      detail={{
        ...detail,
        capabilities: {
          ...detail.capabilities,
          review: { ...detail.capabilities.review, reply: true },
        },
        viewerPermissions: { ...detail.viewerPermissions, comment: true },
        reviewThreads: [
          {
            id: "thread",
            path: "a.ts",
            line: 3,
            side: "right",
            isResolved,
            isOutdated: false,
            comments: [{ id: "comment", ...comment }],
          },
          ...(oldSideToo
            ? [
                {
                  id: "old-side",
                  path: "a.ts",
                  line: 3,
                  side: "left" as const,
                  isResolved: true,
                  isOutdated: false,
                  comments: [{ id: "old-side-comment", ...comment }],
                },
              ]
            : []),
        ],
      }}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
    />
  );
  await using screen = await render(withThread(true), { container });
  const marker = screen.getByRole("button", { name: "Resolved conversation", exact: true });
  const card = (state: string) => screen.getByRole("button", { name: `${state} · 1 comment` });
  const reply = () => screen.getByRole("textbox", { name: "Reply to this conversation" });

  await expect.element(marker).toHaveAttribute("aria-expanded", "false");
  await expect.element(card("Resolved")).not.toBeInTheDocument();

  await marker.click();
  await expect.element(marker).toHaveAttribute("aria-expanded", "true");
  await expect.element(card("Resolved")).toHaveAttribute("aria-expanded", "true");
  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  await reply().fill("Unsent");

  // Hidden conversations stay mounted, so the unsent reply is still there.
  await marker.click();
  await expect.element(card("Resolved")).not.toBeInTheDocument();
  await marker.click();
  await expect.element(reply()).toHaveValue("Unsent");
  await marker.click();

  // Seen open and then resolved, it stays until the avatars are clicked.
  await screen.rerender(withThread(false));
  await expect.element(card("Open")).toBeVisible();
  await screen.rerender(withThread(true));
  await expect.element(card("Resolved")).toBeVisible();

  // Stacked view draws a context row once, so both sides' conversations share the avatars.
  await screen.rerender(withThread(true, true));
  await expect
    .element(screen.getByRole("button", { name: "2 resolved conversations" }))
    .toBeVisible();
});

// regression: #37996
it("keeps an unsent reply when the appearance switches between light and dark", async () => {
  setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  setAppearanceMode("dark");
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
      setAppearanceMode("system");
    },
  };
  const container = document.createElement("div");
  container.className = "h-[700px] w-[900px]";
  await using screen = await render(
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={EnvironmentId.make("environment")}
      reference={detail}
      detail={{
        ...detail,
        capabilities: {
          ...detail.capabilities,
          review: { ...detail.capabilities.review, reply: true },
        },
        viewerPermissions: { ...detail.viewerPermissions, comment: true },
        reviewThreads: [
          {
            id: "thread",
            path: "a.ts",
            line: 3,
            side: "right",
            isResolved: false,
            isOutdated: false,
            comments: [
              {
                id: "comment",
                author: { login: "reviewer", name: null, avatarUrl: null },
                body: "Rename this.",
                createdAt: "2026-09-01T00:00:00Z",
                url: null,
              },
            ],
          },
        ],
      }}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
    />,
    { container },
  );
  const reply = () => screen.getByRole("textbox", { name: "Reply to this conversation" });
  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  await reply().fill("Unsent");

  setAppearanceMode("light");

  await expect.element(reply()).toHaveValue("Unsent");
});

it("hands panel focus from the loading diff to the diff once the diff workers start", async () => {
  setup({ paged: false });
  let start = () => {};
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  using isInitialized = vi
    .spyOn(WorkerPoolManager.prototype, "isInitialized")
    .mockReturnValue(false);
  using initialize = vi.spyOn(WorkerPoolManager.prototype, "initialize").mockReturnValue(started);
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  // A conversation off the diff puts a panel where the loading body was, which could reuse its node.
  const withOrphan: PullRequestDetailView = {
    ...detail,
    reviewThreads: [
      {
        id: "thread",
        path: "gone.ts",
        line: 1,
        side: "right",
        isResolved: false,
        isOutdated: false,
        comments: [
          {
            id: "comment",
            author: { login: "reviewer", name: null, avatarUrl: null },
            body: "Rename this.",
            createdAt: "2026-09-01T00:00:00Z",
            url: null,
          },
        ],
      },
    ],
  };
  await using screen = await render(
    <div {...workspaceAreaProps("panel", 4, "Workspace panel")} className="flex flex-1">
      <PullRequestCodeTab
        scrollerRef={() => {}}
        environmentId={EnvironmentId.make("environment")}
        reference={detail}
        detail={withOrphan}
        selectedCommitOid={null}
        onSelectedCommitChange={() => {}}
        onRefresh={() => {}}
      />
    </div>,
    { container },
  );
  const focus = createWorkspaceFocusController(document);
  using _focus = { [Symbol.dispose]: focus.dispose };
  await expect.element(screen.getByText("Loading pull request diff...")).toBeVisible();
  expect(focus.focus("panel")).toBe(true);

  isInitialized.mockRestore();
  initialize.mockRestore();
  start();
  await vi.waitFor(() =>
    expect(document.activeElement).toBe(container.querySelector(".diff-render-surface")),
  );
});

it("follows whitespace setting changes until the tab toggle overrides it", async () => {
  const { tab } = setup({ paged: false });
  mocks.whitespaceOnly = true;
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    diffFilesCollapsed: false,
    diffIgnoreWhitespace: true,
  });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const setIgnoreWhitespace = (diffIgnoreWhitespace: boolean) =>
    act(() => persistClientSettingsPatch({ diffIgnoreWhitespace }, async () => {}));
  const container = document.createElement("div");
  container.className = "h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });
  const changedLines = () =>
    container
      .querySelector("diffs-container")
      ?.shadowRoot?.querySelectorAll('[data-line][data-line-type="change-addition"]').length ?? 0;

  await expect
    .element(screen.getByRole("button", { name: "Show whitespace changes" }))
    .toBeVisible();
  expect(changedLines()).toBe(0);

  await setIgnoreWhitespace(false);
  await expect
    .element(screen.getByRole("button", { name: "Hide whitespace changes" }))
    .toBeVisible();
  await vi.waitFor(() => expect(changedLines()).toBe(1));

  await screen.getByRole("button", { name: "Hide whitespace changes" }).click();
  await expect
    .element(screen.getByRole("button", { name: "Show whitespace changes" }))
    .toBeVisible();
  await vi.waitFor(() => expect(changedLines()).toBe(0));

  await setIgnoreWhitespace(true);
  await setIgnoreWhitespace(false);
  await expect
    .element(screen.getByRole("button", { name: "Show whitespace changes" }))
    .toBeVisible();
  expect(changedLines()).toBe(0);
});

// An agent's push re-keys every file, which remounts the conversations drawn on their lines.
it("keeps an unsent reply to a review conversation when a background refresh changes the diff", async () => {
  const { environmentId } = setup({ paged: false });
  mocks.withTestFile = true;
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const reviewable: PullRequestDetailView = {
    ...detail,
    reviewThreads: [
      {
        id: "thread-1",
        path: "early-0.ts",
        line: 1,
        side: "right",
        isResolved: false,
        isOutdated: false,
        comments: [
          {
            id: "comment-1",
            author: { login: "reviewer", name: null, avatarUrl: null },
            body: "Please rename this.",
            createdAt: "2026-09-01T00:00:00Z",
            url: null,
          },
        ],
      },
    ],
    capabilities: {
      ...detail.capabilities,
      review: { ...detail.capabilities.review, reply: true },
    },
    viewerPermissions: { ...detail.viewerPermissions, comment: true },
  };
  const reviewTab = (backgroundRefreshToken: number) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={environmentId}
      reference={reviewable}
      detail={reviewable}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
      backgroundRefreshToken={backgroundRefreshToken}
    />
  );
  const container = document.createElement("div");
  container.className = "h-[700px] w-[900px]";
  await using screen = await render(reviewTab(0), { container });
  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  const input = () => screen.getByRole("textbox", { name: "Reply to this conversation" });
  await input().fill("Unsent reply");

  mocks.refreshed = true;
  await screen.rerender(reviewTab(1));

  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(input()).toHaveValue("Unsent reply");

  // A reply the user cancelled stays closed through the next refresh.
  await screen.getByRole("button", { name: "Cancel", exact: true }).click();
  mocks.refreshed = false;
  await screen.rerender(reviewTab(2));
  await expect.element(screen.getByText("3 files", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Reply", exact: true })).toBeVisible();
  await expect.element(input()).not.toBeInTheDocument();
});

it("keeps an unsaved edit to a review comment when a background refresh changes the diff", async () => {
  const { environmentId } = setup({ paged: false });
  mocks.withTestFile = true;
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const reviewable: PullRequestDetailView = {
    ...detail,
    reviewThreads: [
      {
        id: "thread-1",
        path: "early-0.ts",
        line: 1,
        side: "right",
        isResolved: false,
        isOutdated: false,
        comments: [
          {
            id: "comment-1",
            author: { login: "reviewer", name: null, avatarUrl: null },
            body: "Please rename this.",
            createdAt: "2026-09-01T00:00:00Z",
            url: null,
            canEdit: true,
          },
        ],
      },
    ],
    capabilities: {
      ...detail.capabilities,
      edit: { changeRequest: false, comment: true },
    },
    viewerPermissions: { ...detail.viewerPermissions, comment: true },
  };
  const reviewTab = (backgroundRefreshToken: number) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={environmentId}
      reference={reviewable}
      detail={reviewable}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
      backgroundRefreshToken={backgroundRefreshToken}
    />
  );
  const container = document.createElement("div");
  container.className = "h-[700px] w-[900px]";
  await using screen = await render(reviewTab(0), { container });
  await screen.getByRole("button", { name: "Edit comment", exact: true }).click();
  const input = () => screen.getByRole("textbox", { name: "Edit comment" });
  await input().fill("Please rename this to total.");

  mocks.refreshed = true;
  await screen.rerender(reviewTab(1));

  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(input()).toHaveValue("Please rename this to total.");
});

it("renders files expanded when remounted, as after a thread switch", async () => {
  const { tab } = setup({ paged: false });
  // The fork opens the file tree by default; this test needs the whole diff surface.
  window.localStorage.setItem("t3code.pullRequestFileTreeOpen", "false");
  using _tree = {
    [Symbol.dispose]() {
      window.localStorage.removeItem("t3code.pullRequestFileTreeOpen");
    },
  };
  {
    const container = document.createElement("div");
    container.className = "flex h-[700px] w-[900px]";
    await using screen = await render(tab(0), { container });
    await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
  }

  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });
  await expect.element(screen.getByText("1 file", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
});

it("comes back at the diff scroll position it left when remounted", async () => {
  const { tab } = setup({ paged: true });
  // The fork previews one expanded file at a time, so that file carries the scroll here.
  mocks.tallFirstFile = true;
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    diffFilesCollapsed: false,
    uiLanguage: "en",
  });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  // The fork opens the file tree by default; the diff needs its full height to scroll here.
  window.localStorage.setItem("t3code.pullRequestFileTreeOpen", "false");
  using _tree = {
    [Symbol.dispose]() {
      window.localStorage.removeItem("t3code.pullRequestFileTreeOpen");
    },
  };
  const surface = () => document.querySelector<HTMLElement>(".diff-render-surface")!;
  {
    await using screen = await render(tab(0), { container: pagedContainer() });
    await expect.element(screen.getByText("early-0.ts", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("five()", { exact: true })).toBeVisible();
    surface().scrollTop = 600;
    surface().dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(surface().scrollTop).toBe(600));
  }

  await using screen = await render(tab(0), { container: pagedContainer() });
  await expect.element(screen.getByText(/\.ts$/).first()).toBeInTheDocument();
  await vi.waitFor(() => expect(surface().scrollTop).toBe(600));
});

it("comes back at each commit's own scroll position when switching between loaded commits", async () => {
  const { tab } = setup({ paged: true });
  // The fork previews one expanded file at a time, so that file carries the scroll here.
  mocks.tallFirstFile = true;
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    diffFilesCollapsed: false,
    uiLanguage: "en",
  });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  // The fork opens the file tree by default; the diff needs its full height to scroll here.
  window.localStorage.setItem("t3code.pullRequestFileTreeOpen", "false");
  using _tree = {
    [Symbol.dispose]() {
      window.localStorage.removeItem("t3code.pullRequestFileTreeOpen");
    },
  };
  const surface = () => document.querySelector<HTMLElement>(".diff-render-surface")!;
  const element = tab(0);
  const at = (selectedCommitOid: string | null) =>
    cloneElement(element, {
      selectedCommitOid,
      detail: {
        ...element.props.detail,
        commits: [
          { oid: "abc1234", messageHeadline: "One commit", committedDate: "2026-09-01T00:00:00Z" },
        ],
      },
    });
  const scrollTo = async (scrollTop: number) => {
    surface().scrollTop = scrollTop;
    surface().dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(surface().scrollTop).toBe(scrollTop));
  };
  await using screen = await render(at(null), { container: pagedContainer() });
  await expect.element(screen.getByText("early-0.ts", { exact: true })).toBeVisible();
  await scrollTo(600);

  await screen.rerender(at("abc1234"));
  await expect
    .element(screen.getByRole("button", { name: "Diff scope: One commit" }))
    .toBeVisible();
  await scrollTo(300);

  await screen.rerender(at(null));
  await expect
    .element(screen.getByRole("button", { name: "Diff scope: All commits" }))
    .toBeVisible();
  await vi.waitFor(() => expect(surface().scrollTop).toBe(600));

  await screen.rerender(at("abc1234"));
  await vi.waitFor(() => expect(surface().scrollTop).toBe(300));
});

it("refreshes inline review pagination when comment count or cursor changes", async () => {
  const { tab } = setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _prefs = { [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS) };
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  const thread = (commentCount: number, nextCommentsCursor?: string) => [
    {
      id: "thread",
      path: "a.ts",
      line: 3,
      side: "right" as const,
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          id: "c1",
          author: { login: "r", name: null, avatarUrl: null },
          body: "Hi",
          createdAt: "2026-09-01T00:00:00Z",
          url: null,
        },
      ],
      commentCount,
      ...(nextCommentsCursor ? { nextCommentsCursor } : {}),
    },
  ];
  await using screen = await render(tab(0, null, undefined, undefined, thread(1)), { container });
  await expect.element(screen.getByRole("button", { name: "Open · 1 comment" })).toBeVisible();
  await screen.rerender(tab(0, null, undefined, undefined, thread(2)));
  await expect.element(screen.getByRole("button", { name: "Open · 2 comments" })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Load more comments", exact: true }))
    .not.toBeInTheDocument();
  await screen.rerender(tab(0, null, undefined, undefined, thread(2, "page-2")));
  await expect
    .element(screen.getByRole("button", { name: "Load more comments", exact: true }))
    .toBeVisible();
});
