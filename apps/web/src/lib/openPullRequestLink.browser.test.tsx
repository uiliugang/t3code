import {
  EnvironmentId,
  ThreadId,
  ExecutionResourceId,
  WorkspaceRevisionId,
  WorkspaceRootId,
  type ThreadWorkspaceRevision,
} from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render, stubGlobal } from "../../test/render";

const state = vi.hoisted(() => ({
  preview: vi.fn(),
  openLink: vi.fn(),
  workspace: undefined as
    | (Pick<ThreadWorkspaceRevision, "id" | "primaryRootId"> & {
        bindings: Array<Pick<ThreadWorkspaceRevision["bindings"][number], "rootId" | "resourceId">>;
        resources: Array<Pick<ThreadWorkspaceRevision["resources"][number], "id" | "checkoutRoot">>;
      })
    | undefined,
  projects: undefined as ReadonlyArray<unknown> | undefined,
}));
vi.mock("../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => state.preview }));
vi.mock("../browser/useOpenLink", () => ({ useOpenLink: () => state.openLink }));
vi.mock(import("../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () => EnvironmentId.make("local"),
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  readProjects: () => state.projects ?? [project],
  useProjects: () => [project],
  readProject: () => project,
  readThreadShell: () => ({ projectId: "project", worktreePath: null, workspace: state.workspace }),
}));
vi.mock("../state/server", async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original<typeof import("../state/server")>()),
    environmentServerConfigsAtom: Atom.make(new Map([["local", {}]])),
  };
});

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { __setClientSettingsForTests } from "../hooks/useSettings";
import { ToastProvider } from "../components/ui/toast";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { ISSUES_PANEL_REF, useRightPanelStore } from "../rightPanelStore";
import { useDiffPanelStore } from "../diffPanelStore";
import {
  startDeferredChangeRequestLinkOpen,
  useOpenChangeRequestLink,
} from "./openPullRequestLink";

const environmentId = EnvironmentId.make("local");
const threadRef = scopeThreadRef(environmentId, ThreadId.make("thread"));
const project = {
  id: "project",
  environmentId,
  workspaceRoot: "/repo",
  repositoryIdentity: {
    provider: "github",
    canonicalKey: "github.com/effect-ts/effect",
    displayName: "Effect-TS/effect",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/Effect-TS/effect.git",
    },
  },
};
const commitUrl = `https://github.com/Effect-TS/effect/commit/${"a".repeat(40)}?plain=1#diff-original`;
const pullRequestUrl = "https://github.com/Effect-TS/effect/pull/86";
const pullRequestCommitUrl = `https://github.com/Effect-TS/effect/pull/1/commits/${"a".repeat(40)}`;

function CommitLink({ url = commitUrl }: { url?: string }) {
  const open = useOpenChangeRequestLink(threadRef);
  return (
    <a href={url} onClick={(event) => open(event, url)}>
      Commit
    </a>
  );
}

function IssuesPagePullRequestLink() {
  const open = useOpenChangeRequestLink(undefined, ISSUES_PANEL_REF);
  return (
    <a
      href={pullRequestUrl}
      onClick={(event) => open(event, pullRequestUrl, undefined, environmentId)}
    >
      Pull request
    </a>
  );
}

function ThreadPullRequestLink() {
  const open = useOpenChangeRequestLink(threadRef);
  return (
    <a href={pullRequestUrl} onClick={(event) => open(event, pullRequestUrl)}>
      Pull request
    </a>
  );
}

function DeferredThreadLink({
  label,
  onStart,
}: {
  label: string;
  onStart: (isCurrent: () => boolean) => void;
}) {
  return (
    <button onClick={() => onStart(startDeferredChangeRequestLinkOpen(threadRef))}>{label}</button>
  );
}

function setup() {
  state.projects = undefined;
  state.workspace = undefined;
  state.preview.mockReset().mockResolvedValue(AsyncResult.success({ sources: [] }));
  state.openLink.mockReset().mockResolvedValue(undefined);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    pullRequestLinksOpenInApp: true,
    browserLinkTarget: "system",
  });
  useDiffPanelStore.setState({
    selectedRepositoryByThreadKey: {},
    byThreadKey: {},
    branchBaseRefByThreadKey: {},
  });
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
}

it.each([
  ["shiftKey", commitUrl],
  ["altKey", commitUrl],
  ["shiftKey", pullRequestCommitUrl],
  ["shiftKey", `${pullRequestCommitUrl}#diff-abcR5`],
  ["altKey", `${pullRequestCommitUrl}#diff-abcR5`],
  ["shiftKey", pullRequestUrl],
  ["altKey", pullRequestUrl],
] as const)("keeps %s clicks on %s native", async (modifier, url) => {
  setup();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <CommitLink url={url} />
    </AppAtomRegistryProvider>,
  );
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, [modifier]: true });
  const defaults: boolean[] = [];
  screen.container.addEventListener(
    "click",
    (nativeEvent) => {
      defaults.push(nativeEvent.defaultPrevented);
      nativeEvent.preventDefault();
    },
    { once: true },
  );
  await act(() => screen.getByRole("link", { name: "Commit" }).element().dispatchEvent(event));
  expect(defaults).toEqual([false]);
  expect(state.preview).not.toHaveBeenCalled();
  expect(useRightPanelStore.getState().byThreadKey).toEqual({});
});

it.each(["system", "app"] as const)(
  "offers the original unavailable commit URL when web popups are blocked (%s)",
  async (browserLinkTarget) => {
    setup();
    // Without preview access, the "app" preference opens a popup too.
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      pullRequestLinksOpenInApp: true,
      browserLinkTarget,
    });
    using _desktop = stubGlobal("desktopBridge", undefined);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <ToastProvider>
          <CommitLink />
        </ToastProvider>
      </AppAtomRegistryProvider>,
    );
    using open = vi.spyOn(window, "open").mockReturnValue(null);
    await screen.getByRole("link", { name: "Commit" }).click();
    await expect
      .element(page.getByRole("button", { name: "Open link", exact: true }))
      .toBeVisible();
    expect(open).not.toHaveBeenCalled();
    await page.getByRole("button", { name: "Open link", exact: true }).click();
    expect(open).toHaveBeenCalledExactlyOnceWith(commitUrl, "_blank", "noopener,noreferrer");
    expect(state.openLink).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "opens an available commit in its repository without the pane resetting it (workspace: %s)",
  async (workspace) => {
    setup();
    const resourceId = ExecutionResourceId.make("primary");
    const rootId = WorkspaceRootId.make("primary");
    if (workspace) {
      state.workspace = {
        id: WorkspaceRevisionId.make("revision"),
        primaryRootId: rootId,
        bindings: [{ rootId, resourceId }],
        resources: [{ id: resourceId, checkoutRoot: "/workspace/primary" }],
      };
      useDiffPanelStore
        .getState()
        .selectRepository(threadRef, ExecutionResourceId.make("secondary"));
    }
    const sha = "a".repeat(40);
    state.preview.mockResolvedValue(
      AsyncResult.success({ sources: [{ kind: "commit", headRef: sha }] }),
    );
    await using screen = await render(
      <AppAtomRegistryProvider>
        <CommitLink />
      </AppAtomRegistryProvider>,
    );
    await screen.getByRole("link", { name: "Commit" }).click();
    await vi.waitFor(() =>
      expect(useDiffPanelStore.getState().byThreadKey).toEqual({
        [workspace
          ? `${scopedThreadKey(threadRef)}:repository:${resourceId}`
          : scopedThreadKey(threadRef)]: { kind: "commit", sha, baseRef: null },
      }),
    );
    expect(state.preview).toHaveBeenCalledWith({
      environmentId,
      input: {
        cwd: workspace ? "/workspace/primary" : "/repo",
        commitSha: sha,
        ignoreWhitespace: DEFAULT_CLIENT_SETTINGS.diffIgnoreWhitespace,
        ...(workspace
          ? {
              repositoryTarget: {
                threadId: threadRef.threadId,
                workspaceRevisionId: state.workspace!.id,
                resourceId,
              },
            }
          : {}),
      },
    });
    // ChatView resets a pane opened without an explicit request to Changes unless this is set.
    expect(useDiffPanelStore.getState().consumeKeepSelectionOnOpen(threadRef)).toBe(true);
  },
);

it("opens a pull request linked on the Issues page beside its issues", async () => {
  setup();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <IssuesPagePullRequestLink />
    </AppAtomRegistryProvider>,
    { router: "/issues" },
  );
  await screen.getByRole("link", { name: "Pull request" }).click();
  expect(
    useRightPanelStore.getState().byThreadKey[scopedThreadKey(ISSUES_PANEL_REF)],
  ).toMatchObject({ isOpen: true, surfaces: [{ kind: "pull-request", number: 86 }] });
  expect(screen.router?.state.location.pathname).toBe("/issues");
});

it("opens a thread's pull request beside it when its project is a folder with no remote", async () => {
  setup();
  state.projects = [{ ...project, repositoryIdentity: null }];
  await using screen = await render(
    <AppAtomRegistryProvider>
      <ThreadPullRequestLink />
    </AppAtomRegistryProvider>,
  );
  await screen.getByRole("link", { name: "Pull request" }).click();
  expect(useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]).toMatchObject({
    isOpen: true,
    surfaces: [{ kind: "pull-request", projectId: "project", number: 86 }],
  });
  expect(state.openLink).not.toHaveBeenCalled();
});

it.each([
  ["nothing else happens", async () => {}, true],
  [
    "a newer slow link starts",
    () => page.getByRole("button", { name: "Newer slow reference" }).click(),
    false,
  ],
  ["a newer pull request link opens", () => page.getByRole("link").click(), false],
  ["the panel closes", () => act(() => useRightPanelStore.getState().close(threadRef)), false],
] as const)("lets a slow link open only when %s", async (_case, newer, expected) => {
  setup();
  let isCurrent = () => true;
  await using screen = await render(
    <AppAtomRegistryProvider>
      <DeferredThreadLink label="Slow reference" onStart={(check) => (isCurrent = check)} />
      <DeferredThreadLink label="Newer slow reference" onStart={() => {}} />
      <ThreadPullRequestLink />
    </AppAtomRegistryProvider>,
  );
  await screen.getByRole("button", { name: "Slow reference", exact: true }).click();
  await newer();
  expect(isCurrent()).toBe(expected);
});

it("lets a slow link clicked after a slow commit link open when the commit resolves first", async () => {
  setup();
  const commitLookup = Promise.withResolvers<unknown>();
  state.preview.mockReturnValue(commitLookup.promise);
  let isCurrent = () => false;
  await using screen = await render(
    <AppAtomRegistryProvider>
      <CommitLink />
      <DeferredThreadLink label="Slow reference" onStart={(check) => (isCurrent = check)} />
    </AppAtomRegistryProvider>,
  );
  await screen.getByRole("link", { name: "Commit" }).click();
  await screen.getByRole("button", { name: "Slow reference" }).click();
  await act(async () =>
    commitLookup.resolve(
      AsyncResult.success({ sources: [{ kind: "commit", headRef: "a".repeat(40) }] }),
    ),
  );
  expect(useDiffPanelStore.getState().byThreadKey).toEqual({});
  expect(isCurrent()).toBe(true);
});

it("drops a slow commit link once the user leaves its thread, even after returning", async () => {
  setup();
  const commitLookup = Promise.withResolvers<unknown>();
  state.preview.mockReturnValue(commitLookup.promise);
  await using screen = await render(
    <AppAtomRegistryProvider>
      <CommitLink />
    </AppAtomRegistryProvider>,
    { router: "/local/thread" },
  );
  await screen.getByRole("link", { name: "Commit" }).click();
  expect(state.preview).toHaveBeenCalledOnce();
  await act(() => screen.router?.history.push("/local/another-thread"));
  await act(() => screen.router?.history.push("/local/thread"));
  await act(async () =>
    commitLookup.resolve(
      AsyncResult.success({ sources: [{ kind: "commit", headRef: "a".repeat(40) }] }),
    ),
  );
  expect(useDiffPanelStore.getState().byThreadKey).toEqual({});
  expect(useRightPanelStore.getState().byThreadKey).toEqual({});
});
