import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  AuthSourceControlWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ExecutionResourceId,
  ProjectId,
  ThreadId,
  WorkspaceRevisionId,
  type AuthSessionState,
  type ScopedThreadRef,
  ThreadIssueLink,
  ThreadPullRequestLink,
  type VcsRef,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const decodeIssueLink = Schema.decodeUnknownSync(ThreadIssueLink);
const decodePullRequestLink = Schema.decodeSync(ThreadPullRequestLink);
const SCRATCH_ROOT = "/home/user/.t3/scratch";

const state = vi.hoisted(() => ({
  workspaceRoot: "",
  folder: "",
  branch: null as string | null,
  workspace: null as unknown,
  workspaceConfig: undefined as unknown,
  lineage: {
    parentThreadId: null as string | null,
    relationshipToParent: null as "subagent" | "fork" | null,
    rootThreadId: "thread",
    readOnlyWorkspace: undefined as boolean | undefined,
    sideChat: undefined as boolean | undefined,
  },
  delegatedFrom: undefined as unknown,
  pullRequests: [] as unknown[],
  issues: [] as unknown[],
  configLoaded: true,
  hasServerThread: true,
  statusAtom: null as unknown,
  statusByCwd: {} as Record<string, unknown>,
  refsAtom: null as unknown,
  mainBranchOnly: true,
  commitHook: Promise.withResolvers<{ createdBranch?: string }>(),
}));

// The read of t3.json is a cache: a re-read is the only way to see what is on disk now.
const t3File = vi.hoisted(() => ({
  disk: "",
  cached: "",
  listeners: new Set<() => void>(),
}));

vi.mock(import("~/components/files/projectFilesQueryState"), async (importOriginal) => {
  const actual = await importOriginal();
  const { useSyncExternalStore } = await import("react");
  return {
    ...actual,
    useProjectFileQuery: ((_environmentId: unknown, _cwd: string, relativePath: string | null) => {
      const contents = useSyncExternalStore(
        (listener) => {
          t3File.listeners.add(listener);
          return () => t3File.listeners.delete(listener);
        },
        () => t3File.cached,
      );
      const refresh = () => {
        t3File.cached = t3File.disk;
        for (const listener of t3File.listeners) listener();
      };
      const data =
        relativePath === "t3.json" && contents !== ""
          ? { relativePath, contents, byteLength: contents.length, truncated: false }
          : null;
      return {
        data,
        error: null,
        isPending: false,
        readError: null,
        isNotFile: false,
        isFile: data !== null,
        refresh,
      };
    }) as never,
  };
});

vi.mock(import("~/state/entities"), async (importOriginal) => {
  const threadShell = (ref: unknown) =>
    ref === null || !state.hasServerThread
      ? null
      : {
          id: "thread",
          environmentId: "environment",
          projectId: "project",
          worktreePath: state.folder === state.workspaceRoot ? null : state.folder,
          workspace: state.workspace,
          branch: state.branch,
          lineage: state.lineage,
          ...(state.delegatedFrom !== undefined ? { delegatedFrom: state.delegatedFrom } : {}),
          runtime: null,
          source: { pendingRuntimeRequest: null },
          pullRequests: state.pullRequests,
          issues: state.issues,
        };
  return {
    ...(await importOriginal()),
    useProject: ((ref: unknown) =>
      ref === null
        ? null
        : {
            id: "project",
            environmentId: "environment",
            title: state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain",
            workspaceRoot: state.workspaceRoot,
            scripts: [],
            ...(state.workspaceConfig !== undefined
              ? { workspaceConfig: state.workspaceConfig }
              : {}),
          }) as never,
    useProjects: (() => []) as never,
    useQuietThreadShell: threadShell as never,
    readThreadShell: threadShell as never,
    useThreadIssueLinks: (() => state.issues) as never,
    useServerConfigs: (() =>
      new Map(
        state.configLoaded
          ? [
              [
                EnvironmentId.make("environment"),
                {
                  scratchWorkspaceRoot: SCRATCH_ROOT,
                  environment: { capabilities: { pullRequests: true } },
                },
              ],
            ]
          : [],
      )) as never,
  };
});
vi.mock(import("~/state/session"), async (importOriginal) => {
  const actual = await importOriginal();
  const session = Atom.make(
    AsyncResult.success({
      authenticated: true,
      scopes: [AuthSourceControlWriteScope],
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "t3_session",
      },
    } as const satisfies AuthSessionState),
  );
  return {
    ...actual,
    useEnvironmentScope: (_environmentId: unknown, scope: unknown) =>
      scope === AuthSourceControlWriteScope,
    readEnvironmentScope: (_environmentId: unknown, scope: unknown) =>
      scope === AuthSourceControlWriteScope,
    environmentSession: {
      ...actual.environmentSession,
      sessionStateAtom: (() => session) as never,
    },
  };
});
vi.mock(import("~/state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  const mainOnly = Atom.make({ ...DEFAULT_SERVER_SETTINGS, newWorktreesMainBranchOnly: true });
  const anyBranch = Atom.make({ ...DEFAULT_SERVER_SETTINGS, newWorktreesMainBranchOnly: false });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom: (() => (state.mainBranchOnly ? mainOnly : anyBranch)) as never,
    },
  };
});
vi.mock(import("~/state/sourceControl"), async (importOriginal) => {
  const actual = await importOriginal();
  const empty = Atom.make(AsyncResult.success({ provider: "github", published: true, issues: [] }));
  const sources = Atom.make(
    AsyncResult.success([
      {
        projectId: ProjectId.make("project"),
        sources: [{ provider: "github", scope: "acme/web", host: "github.com" }],
      },
    ]),
  );
  return {
    ...actual,
    sourceControlEnvironment: {
      ...actual.sourceControlEnvironment,
      branchIssues: (() => empty) as never,
      issueSources: (() => sources) as never,
    },
  };
});

// Neither folder is a repository by default, which is what the server reports for both.
vi.mock(import("~/state/vcs"), async (importOriginal) => {
  const actual = await importOriginal();
  const notARepo = Atom.make(
    AsyncResult.success({
      isRepo: false,
      hasPrimaryRemote: false,
      isDefaultRef: false,
      refName: null,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
      pr: null,
    }),
  );
  return {
    ...actual,
    vcsEnvironment: {
      ...actual.vcsEnvironment,
      status: ((target?: { input?: { cwd?: string } }) =>
        (target?.input?.cwd ? state.statusByCwd[target.input.cwd] : undefined) ??
        state.statusAtom ??
        notARepo) as never,
      listRefs: (() => state.refsAtom) as never,
      refreshLocalStatusForPicker: {
        ...actual.vcsEnvironment.refreshLocalStatusForPicker,
        run: () => Effect.void,
      } as never,
      switchRef: {
        ...actual.vcsEnvironment.switchRef,
        run: (_registry: unknown, target: { input: { refName: string } }) =>
          Effect.succeed({ refName: target.input.refName }),
      } as never,
    },
    // Every commit waits for the hook, which rejects it.
    vcsActionManager: {
      ...actual.vcsActionManager,
      runStackedAction: () => ({
        label: "commit",
        run: (_registry, input) =>
          Effect.promise(() => state.commitHook.promise).pipe(
            Effect.tap((created) =>
              Effect.sync(() =>
                input.onProgress?.({
                  actionId: input.actionId,
                  cwd: state.folder,
                  action: input.action,
                  kind: "action_failed",
                  phase: "commit",
                  message: "Rejected by hook",
                  ...created,
                }),
              ),
            ),
            Effect.andThen(Effect.fail("Rejected by hook")),
          ),
      }),
    },
  };
});

import { render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useRightPanelStore } from "../../rightPanelStore";
import { useDiffPanelStore } from "../../diffPanelStore";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { GitActionsControl } from "../GitActionsControl";
import { PopoverCreateHandle } from "../ui/popover";
import { toastManager } from "../ui/toast";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { ThreadDetailsPanel } from "./ThreadDetailsPanel";
import { ThreadDetailsContext } from "./ThreadDetailsUsage";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;

function setup(input: {
  workspaceRoot: string;
  folder: string;
  pullRequests?: ThreadPullRequestLink[];
  issues?: ThreadIssueLink[];
  lineage?: Partial<typeof state.lineage>;
  delegatedFrom?: unknown;
  configLoaded?: boolean;
  hasServerThread?: boolean;
  repo?: {
    currentBranch: string;
    refs: readonly VcsRef[];
    github?: boolean;
    pr?: number;
    prState?: "open" | "merged";
  };
  workingTree?: { insertions: number; deletions: number; files?: readonly string[] };
  draftId?: DraftId;
}) {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  state.configLoaded = input.configLoaded ?? true;
  state.workspaceRoot = input.workspaceRoot;
  state.folder = input.folder;
  state.workspace = null;
  state.workspaceConfig = undefined;
  state.lineage = {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: "thread",
    readOnlyWorkspace: undefined,
    sideChat: undefined,
    ...input.lineage,
  };
  state.delegatedFrom = input.delegatedFrom;
  state.pullRequests = input.pullRequests ?? [];
  state.branch = input.repo?.currentBranch ?? null;
  state.issues = input.issues ?? [];
  state.hasServerThread = input.hasServerThread ?? true;
  state.mainBranchOnly = true;
  state.statusByCwd = {};
  state.statusAtom = input.repo
    ? Atom.make(
        AsyncResult.success({
          isRepo: true,
          hasPrimaryRemote: true,
          isDefaultRef: false,
          refName: input.repo.currentBranch,
          sourceControlProvider: input.repo.github ? { kind: "github" } : undefined,
          hasWorkingTreeChanges: input.workingTree !== undefined,
          workingTree: {
            rootPath: input.workspaceRoot,
            files: (input.workingTree?.files ?? []).map((path) => ({
              path,
              insertions: 1,
              deletions: 0,
            })),
            insertions: input.workingTree?.insertions ?? 0,
            deletions: input.workingTree?.deletions ?? 0,
          },
          hasUpstream: false,
          aheadCount: 0,
          behindCount: 0,
          aheadOfDefaultCount: 0,
          pr: input.repo.pr
            ? {
                state: input.repo.prState ?? "open",
                number: input.repo.pr,
                title: "Update panel with full width pull request row",
                headRef: input.repo.currentBranch,
                baseRef: "main",
                url: `https://github.com/org/web/pull/${input.repo.pr}`,
              }
            : null,
        }),
      )
    : null;
  state.refsAtom = input.repo
    ? Atom.make(
        AsyncResult.success({
          refs: input.repo.refs,
          isRepo: true,
          hasPrimaryRemote: true,
          nextCursor: null,
          totalCount: input.repo.refs.length,
        }),
      )
    : null;
  state.commitHook = Promise.withResolvers();
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => {
      if (input.draftId) useComposerDraftStore.getState().clearDraftThread(input.draftId);
      anchor.remove();
    },
  };
}

const machines = (["This Mac", "Server"] as const).map((label, index) => ({
  environmentId: EnvironmentId.make(index === 0 ? "environment" : "other"),
  projectId: ProjectId.make("project"),
  label,
  isPrimary: index === 0,
  machine: "server" as const,
}));

function Panel({
  fixture,
  draftId,
  draftEnvMode,
  worktreePath,
  isGitRepo = false,
  offersWorkspaceModes = false,
  forceNewWorktree = false,
  onMachines = false,
  machineLabel,
  showOpenInPicker,
  placementWidth = placement.width,
  withScripts = false,
}: {
  fixture: ReturnType<typeof setup>;
  draftId?: DraftId;
  /** Renders an unsent draft in this mode instead of a started thread. */
  draftEnvMode?: "local" | "worktree";
  worktreePath?: string | null;
  isGitRepo?: boolean;
  offersWorkspaceModes?: boolean;
  forceNewWorktree?: boolean;
  onMachines?: boolean;
  machineLabel?: string;
  showOpenInPicker?: boolean;
  placementWidth?: number;
  withScripts?: boolean;
}) {
  const noop = () => {};
  const scriptResult = async () => ({ ok: true }) as never;
  const resolvedPlacement = { ...placement, width: placementWidth };
  const resolvedMachines = machineLabel
    ? [{ ...machines[0]!, label: machineLabel }]
    : onMachines
      ? machines
      : [];
  return (
    <ChatCanvasContext
      value={{
        container,
        lane: { padding: 48, minChatWidth: 640 },
        layout: resolveChatCanvasLayout({ container, preview: null }),
        previewKey: null,
        measureDetailsCard: noop,
        detailsCardTopInset: 0,
        preferredDetailsCard: resolvedPlacement,
        detailsCardPlacement: resolvedPlacement,
      }}
    >
      <ThreadDetailsPanel
        anchor={fixture.anchor}
        handle={fixture.handle}
        environmentId={threadRef.environmentId}
        threadId={threadRef.threadId}
        projectId={ProjectId.make("project")}
        {...(draftId ? { draftId } : {})}
        composerDraftTarget={draftId ?? threadRef}
        worktreePath={
          worktreePath !== undefined
            ? worktreePath
            : draftEnvMode === undefined
              ? state.folder
              : null
        }
        isServerThread={draftEnvMode === undefined}
        activeProjectName={state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain"}
        activeProjectScripts={withScripts ? [] : undefined}
        preferredScriptId={null}
        keybindings={[]}
        availableEditors={[]}
        showOpenInPicker={showOpenInPicker ?? state.workspaceRoot === SCRATCH_ROOT}
        openInShortcutEnabled={false}
        gitCwd={state.folder}
        workspaceMutationId={null}
        isGitRepo={isGitRepo}
        offersWorkspaceModes={offersWorkspaceModes}
        forceNewWorktree={forceNewWorktree}
        envLocked={draftEnvMode === undefined}
        availableEnvironments={resolvedMachines}
        {...(onMachines ? { onEnvironmentChange: noop } : {})}
        onEnvModeChange={noop}
        envMode={draftEnvMode ?? "local"}
        startFromOrigin={false}
        onStartFromOriginChange={noop}
        onComposerFocusRequest={noop}
        onRunProjectScript={noop}
        onAddProjectScript={scriptResult}
        onUpdateProjectScript={scriptResult}
        onDeleteProjectScript={scriptResult}
        usage={{} as never}
        taskList={null}
      />
    </ChatCanvasContext>
  );
}

it("keeps script and editor menus on the same machine row for scratch and narrow non-git panels", async () => {
  using scratchFixture = setup({ workspaceRoot: SCRATCH_ROOT, folder: `${SCRATCH_ROOT}/thread` });
  await using scratchScreen = await render(
    <Panel fixture={scratchFixture} worktreePath={null} withScripts onMachines />,
  );
  const scratchScripts = page.getByRole("button", { name: "Project scripts" });
  const scratchEditor = page.getByRole("button", { name: "Open in editor" });
  await expect.element(scratchEditor).toBeVisible();
  expect(scratchEditor.element().getBoundingClientRect().top).toBe(
    scratchScripts.element().getBoundingClientRect().top,
  );
  await scratchScreen.unmount();

  using nonGitFixture = setup({ workspaceRoot: "/work/notes", folder: "/work/notes" });
  await using screen = await render(
    <Panel
      fixture={nonGitFixture}
      worktreePath={null}
      withScripts
      showOpenInPicker
      machineLabel="GM5pro-very-long-workstation-hostname"
      placementWidth={240}
    />,
  );
  const card = screen.container.querySelector<HTMLElement>("[data-thread-details-card]")!;
  const viewport = card.querySelector<HTMLElement>("[data-slot='scroll-area-viewport']")!;
  const scripts = screen.getByRole("button", { name: "Project scripts" });
  const editor = screen.getByRole("button", { name: "Open in editor" });

  await expect.element(editor).toBeVisible();
  expect(editor.element().getBoundingClientRect().top).toBe(
    scripts.element().getBoundingClientRect().top,
  );
  expect(editor.element().getBoundingClientRect().right).toBeLessThanOrEqual(
    card.getBoundingClientRect().right,
  );
  expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth);
  await expect.element(screen.getByRole("button", { name: "Initialize Git" })).toBeVisible();
});

it("suppresses Initialize Git on delegated non-git threads while showing repo details on git repos", async () => {
  const subagentLineage = { parentThreadId: "bot", relationshipToParent: "subagent" as const };
  using nonGitFixture = setup({
    workspaceRoot: "/work/notes",
    folder: "/work/notes",
    lineage: subagentLineage,
  });
  await using nonGitScreen = await render(
    <Panel
      fixture={nonGitFixture}
      worktreePath={null}
      withScripts
      showOpenInPicker
      machineLabel="GM5pro"
    />,
  );
  await expect
    .element(nonGitScreen.getByRole("button", { name: "Initialize Git" }))
    .not.toBeInTheDocument();
  await nonGitScreen.unmount();

  // Also verify GitActionsControl directly suppresses Initialize Git for remotely delegated threads.
  using _remoteDelegatedFixture = setup({
    workspaceRoot: "/work/notes",
    folder: "/work/notes",
    delegatedFrom: { environmentId: "remote-env", threadId: "bot-parent" },
  });
  await using directGitScreen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <GitActionsControl
        target={{ key: "/work/notes", cwd: "/work/notes", name: "notes" }}
        threadRef={threadRef}
      />
    </RegistryContext.Provider>,
  );
  await expect
    .element(directGitScreen.getByRole("button", { name: "Initialize Git" }))
    .not.toBeInTheDocument();
  await directGitScreen.unmount();

  using gitFixture = setup({
    workspaceRoot: "/work/t3code",
    folder: "/work/t3code",
    lineage: subagentLineage,
    repo: {
      currentBranch: "lg/fix-repo-tags-acceptance",
      refs: [
        {
          name: "lg/fix-repo-tags-acceptance",
          current: true,
          isDefault: false,
          worktreePath: "/work/t3code",
        },
      ],
    },
  });
  await using gitScreen = await render(
    <Panel
      fixture={gitFixture}
      worktreePath={null}
      isGitRepo
      offersWorkspaceModes
      withScripts
      showOpenInPicker
      machineLabel="GM5pro"
    />,
  );
  const repo = gitScreen.getByRole("region", { name: "plain" });
  await expect.element(repo.getByRole("combobox")).toBeVisible();
  await expect.element(repo.getByRole("button", { name: "Open in editor" })).toBeVisible();
  await expect
    .element(gitScreen.getByRole("button", { name: "Initialize Git" }))
    .not.toBeInTheDocument();
  await gitScreen.unmount();

  // A cleaned-up managed worktree or bound workspace checkout reporting isRepo=false must not offer Initialize Git.
  const removedWorktree = "/work/.t3/worktrees/workspace-cleaned/t3code";
  using removedWorktreeFixture = setup({
    workspaceRoot: "/work/t3code",
    folder: removedWorktree,
  });
  await using removedWorktreeScreen = await render(
    <Panel
      fixture={removedWorktreeFixture}
      worktreePath={removedWorktree}
      withScripts
      showOpenInPicker
      machineLabel="GM5pro"
    />,
  );
  await expect
    .element(removedWorktreeScreen.getByRole("button", { name: "Initialize Git" }))
    .not.toBeInTheDocument();
  await removedWorktreeScreen.unmount();

  await using scopedGitScreen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <GitActionsControl
        target={{ key: removedWorktree, cwd: removedWorktree, name: "t3code" }}
        threadRef={threadRef}
        inlinePart="actions"
        repositoryTarget={{
          threadId: threadRef.threadId,
          workspaceRevisionId: WorkspaceRevisionId.make("rev-cleaned"),
          resourceId: ExecutionResourceId.make("res-cleaned"),
        }}
      />
    </RegistryContext.Provider>,
  );
  await expect
    .element(scopedGitScreen.getByRole("button", { name: "Initialize Git" }))
    .not.toBeInTheDocument();
});

it("updates the draft base branch instead of checking out a previous worktree when forceNewWorktree is set", async () => {
  const worktreePath = "/work/repo/.t3/worktrees/prev";
  const draftId = DraftId.make("multi-model-draft");
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: worktreePath,
    hasServerThread: false,
    repo: {
      currentBranch: "t3/previous",
      refs: [
        { name: "t3/previous", current: true, isDefault: false, worktreePath },
        { name: "feature", current: false, isDefault: false, worktreePath: null },
        { name: "main", current: false, isDefault: true, worktreePath: "/work/repo" },
      ],
    },
    draftId,
  });
  const store = useComposerDraftStore.getState();
  state.mainBranchOnly = false;
  store.setProjectDraftThreadId(
    scopeProjectRef(threadRef.environmentId, ProjectId.make("project")),
    draftId,
  );
  store.setDraftThreadContext(draftId, {
    branch: "t3/previous",
    worktreePath,
    envMode: "worktree",
  });

  await using _screen = await render(
    <Panel
      fixture={fixture}
      draftId={draftId}
      draftEnvMode="worktree"
      worktreePath={worktreePath}
      isGitRepo
      offersWorkspaceModes
      forceNewWorktree
    />,
  );

  const branchTrigger = page.getByRole("combobox", { name: /^Branch:/ });
  await expect.element(branchTrigger).toHaveAccessibleName("Branch: From t3/previous");
  await branchTrigger.click();
  await page.getByRole("option", { name: "feature", exact: true }).click();

  await expect.element(branchTrigger).toHaveAccessibleName("Branch: From feature");
  expect(useComposerDraftStore.getState().getDraftSession(draftId)).toMatchObject({
    branch: "feature",
    worktreePath: null,
    envMode: "worktree",
  });
});

it("names the Changes row's line counts in words for screen readers", async () => {
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: "/work/repo",
    repo: {
      currentBranch: "feature",
      refs: [{ name: "feature", current: true, isDefault: false, worktreePath: "/work/repo" }],
    },
    workingTree: { insertions: 84, deletions: 2 },
  });

  await using _screen = await render(<Panel fixture={fixture} isGitRepo />);

  const changes = page.getByRole("button", { name: /^Changes/ });
  await expect.element(changes).toHaveAccessibleName(/84 additions, 2 deletions/);
});

it("keeps numeric diff counts visible for a dirty tree with no line delta", async () => {
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: "/work/repo",
    repo: { currentBranch: "feature", refs: [] },
    workingTree: { insertions: 0, deletions: 0 },
  });
  await using screen = await render(<Panel fixture={fixture} isGitRepo />);
  const changes = screen.getByRole("button", { name: /^Changes/ });
  await expect.element(changes).toBeVisible();
  expect(changes.element().textContent?.trim()).toBe("+0-0");
});

it.each([false, true])(
  "shows a branch PR only once unless dismissed (dismissed=%s)",
  async (dismissed) => {
    using fixture = setup({
      workspaceRoot: "/work/web",
      folder: "/work/web",
      repo: { currentBranch: "feature", refs: [], pr: 72 },
      pullRequests: dismissed
        ? [
            decodePullRequestLink({
              host: "github.com",
              repository: "org/web",
              number: 72,
              url: "https://github.com/org/web/pull/72",
              source: "stack-dismissed",
              linkedAt: "2026-12-10T00:00:00.000Z",
              snapshot: null,
              stack: null,
            }),
          ]
        : [],
    });
    await using screen = await render(<Panel fixture={fixture} isGitRepo />);
    const repo = screen.getByRole("region", { name: "plain" });
    await expect.element(repo.getByRole("combobox")).toBeVisible();
    expect(repo.element().textContent?.match(/#72/g) ?? []).toHaveLength(dismissed ? 0 : 1);
    await expect
      .element(repo.getByRole("button", { name: /^Open pull request/ }))
      .not.toBeInTheDocument();
  },
);

const linkedIssue = decodeIssueLink({
  tracker: "jira",
  host: "example.atlassian.net",
  scope: "PROJ",
  key: "PROJ-7",
  projectId: "project",
  url: "https://example.atlassian.net/browse/PROJ-7",
  source: "agent",
  linkedAt: "2026-12-10T00:00:00.000Z",
  displayKey: "PROJ-7",
  title: "Linked from a plain folder",
});

it("keeps all repository branches visible and opens changes for the clicked repository", async () => {
  using fixture = setup({
    workspaceRoot: "/work/web",
    folder: "/work/web",
    repo: { currentBranch: "feature", refs: [] },
    issues: [linkedIssue],
    workingTree: { insertions: 7, deletions: 2 },
  });
  const names = ["web", "api", "types"];
  state.workspace = {
    id: "revision",
    primaryRootId: "web",
    resources: names.map((name) => ({ id: name, name, checkoutRoot: `/work/${name}` })),
    bindings: names.map((alias) => ({ alias, rootId: alias, resourceId: alias })),
  };
  await using screen = await render(<Panel fixture={fixture} isGitRepo />);
  for (const name of names) {
    await expect.element(screen.getByRole("region", { name }).getByRole("combobox")).toBeVisible();
  }
  await expect.element(screen.getByRole("link", { name: /Issue PROJ-7/ })).toBeVisible();
  const previous = useDiffPanelStore.getState().selectedRepositoryByThreadKey;
  try {
    await screen
      .getByRole("region", { name: "api" })
      .getByRole("button", { name: /^Changes/ })
      .click();
    expect(
      useDiffPanelStore.getState().selectedRepositoryByThreadKey[scopedThreadKey(threadRef)],
    ).toBe("api");
  } finally {
    useDiffPanelStore.setState({ selectedRepositoryByThreadKey: previous });
  }
});

it("starts inline issues collapsed and expands them independently across checkouts", async () => {
  using fixture = setup({
    workspaceRoot: "/work/web",
    folder: "/work/web",
    repo: { currentBranch: "feature", refs: [], github: true },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    branchIssuesPlacement: "inline",
  });
  const names = ["web", "api"];
  state.workspace = {
    id: "revision",
    primaryRootId: "web",
    resources: names.map((name) => ({ id: name, name, checkoutRoot: `/work/${name}` })),
    bindings: names.map((alias) => ({ alias, rootId: alias, resourceId: alias })),
  };
  await using screen = await render(<Panel fixture={fixture} isGitRepo />);
  const toggles = screen.getByRole("button", { name: "Linked issues" });
  await expect.element(toggles.nth(0)).toHaveAttribute("aria-expanded", "false");
  await expect.element(toggles.nth(1)).toHaveAttribute("aria-expanded", "false");
  await toggles.nth(0).click();
  await expect.element(toggles.nth(0)).toHaveAttribute("aria-expanded", "true");
  await expect.element(toggles.nth(1)).toHaveAttribute("aria-expanded", "false");
  // Thread-level issue creation renders once on the summary repository, not duplicated across checkouts.
  await expect.element(screen.getByRole("button", { name: "Create issue" })).toBeVisible();
});

it("follows the Linked issues toggle independently of Branch and pull request on single-repo threads", async () => {
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: "/work/repo",
    repo: { currentBranch: "feature", refs: [], github: true },
    issues: [linkedIssue],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    threadDetailsItems: { branch: false, issues: true },
  });

  {
    await using _screen = await render(<Panel fixture={fixture} isGitRepo />);
    await expect
      .element(page.getByRole("link", { name: "Issue PROJ-7: Linked from a plain folder" }))
      .toBeInTheDocument();
  }

  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    threadDetailsItems: { branch: true, issues: false },
  });
  await using _hiddenIssues = await render(<Panel fixture={fixture} isGitRepo />);
  expect(
    page.getByRole("link", { name: "Issue PROJ-7: Linked from a plain folder" }).query(),
  ).toBeNull();
});

it("lists a linked issue when the project root is not a repository", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    issues: [linkedIssue],
  });

  await using _screen = await render(<Panel fixture={fixture} />);

  await expect
    .element(page.getByRole("link", { name: "Issue PROJ-7: Linked from a plain folder" }))
    .toBeInTheDocument();
});

it("stacks multi-repository summary above the machine and scripts row without horizontal overflow", async () => {
  const draftId = DraftId.make("multi-repo-draft");
  using fixture = setup({
    workspaceRoot: "/work/beidou-dcim",
    folder: "/work/beidou-dcim",
    hasServerThread: false,
    repo: {
      currentBranch: "master",
      refs: [{ name: "master", current: true, isDefault: true, worktreePath: "/work/beidou-dcim" }],
    },
    draftId,
  });
  state.workspaceConfig = {
    version: 1,
    primaryRootId: "beidou",
    roots: [
      { id: "beidou", alias: "beidou-dcim", path: "/work/beidou-dcim", defaultSelected: true },
      {
        id: "power",
        alias: "power-dcim-static",
        path: "/work/power-dcim-static",
        defaultSelected: true,
      },
    ],
  };

  await using screen = await render(
    <Panel
      fixture={fixture}
      draftId={draftId}
      draftEnvMode="worktree"
      worktreePath={null}
      isGitRepo
      offersWorkspaceModes
      onMachines
      withScripts
    />,
  );

  const summary = screen.getByText("beidou-dcim · power-dcim-static");
  const scripts = screen.getByRole("button", { name: "Project scripts" });
  const card = screen.container.querySelector<HTMLElement>("[data-thread-details-card]")!;
  const viewport = card.querySelector<HTMLElement>("[data-slot='scroll-area-viewport']")!;
  const machine = card.querySelector<HTMLElement>("[data-composer-shortcut*='composer.host']")!;

  await expect.element(summary).toBeVisible();
  await expect.element(scripts).toBeVisible();
  expect(machine).not.toBeNull();

  const cardRect = card.getBoundingClientRect();
  const summaryRect = summary.element().parentElement!.getBoundingClientRect();
  const machineRect = machine.getBoundingClientRect();
  const scriptsRect = scripts.element().getBoundingClientRect();

  expect(machineRect.top).toBeGreaterThanOrEqual(summaryRect.bottom);
  expect(Math.abs(scriptsRect.top - machineRect.top)).toBeLessThanOrEqual(6);
  expect(machineRect.right).toBeLessThanOrEqual(scriptsRect.left + 1);
  expect(scriptsRect.right).toBeLessThanOrEqual(cardRect.right);
  expect(machineRect.width).toBeGreaterThan(100);
  expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth);
});

it("gives pull request rows full width beneath inline git actions and keeps actions when branch is hidden", async () => {
  using fixture = setup({
    workspaceRoot: "/work/web",
    folder: "/work/web",
    repo: { currentBranch: "lg/sync-upstream-p1-wave2", refs: [], pr: 602, prState: "merged" },
    workingTree: { insertions: 42, deletions: 5 },
  });

  await using screen = await render(<Panel fixture={fixture} isGitRepo />);
  const repo = screen.getByRole("region", { name: "plain" });
  const branch = repo.getByRole("combobox");
  const createPr = repo.getByRole("button", { name: /Create PR/ });
  const prRow = repo.getByRole("button", { name: /#602/ });

  await expect.element(createPr).toBeVisible();
  await expect.element(prRow).toBeVisible();

  const branchRect = branch.element().getBoundingClientRect();
  const createPrRect = createPr.element().getBoundingClientRect();
  const prRect = prRow.element().getBoundingClientRect();

  expect(branchRect.right).toBeLessThanOrEqual(createPrRect.left + 1);
  expect(prRect.top).toBeGreaterThanOrEqual(branchRect.bottom - 1);
  expect(prRect.right).toBeGreaterThan(createPrRect.left + 20);
  expect(Math.abs(prRect.right - createPrRect.right)).toBeLessThanOrEqual(8);

  await screen.unmount();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    threadDetailsItems: { branch: false },
  });
  await using hiddenBranch = await render(<Panel fixture={fixture} isGitRepo />);
  const hiddenRepo = hiddenBranch.getByRole("region", { name: "plain" });
  await expect.element(hiddenRepo.getByRole("combobox")).not.toBeInTheDocument();
  await expect.element(hiddenRepo.getByRole("button", { name: /Create PR/ })).toBeVisible();
});

it("gives screen readers the context row's details in its name, on an element with a role", async () => {
  await using _screen = await render(
    <ThreadDetailsContext
      usage={{
        usedTokens: 91_325,
        maxTokens: 1_000_000,
        usedPercentage: 9.1325,
        remainingTokens: 908_675,
        remainingPercentage: 90.8675,
        inputTokens: 91_273,
        cachedInputTokens: 90_810,
        outputTokens: 52,
        autoCompactThreshold: 967_000,
        updatedAt: "2026-12-24T00:00:00.000Z",
      }}
    />,
  );

  const row = page.getByLabelText(/^Context: 9% used/);
  // NVDA browse mode ignores the name of an element without a role.
  await expect.element(row).toHaveAttribute("role");
  await expect.element(row).toHaveAccessibleName(/cached.*output.*compact/i);
});

it("keeps the message and left-out files of a commit that fails after you left the folder", async () => {
  const folder = "/work/failed-commit";
  const open = (currentBranch: string) =>
    setup({
      workspaceRoot: folder,
      folder,
      repo: { currentBranch, refs: [] },
      workingTree: { insertions: 2, deletions: 0, files: ["now.txt", "later.txt"] },
    });
  const openCommitDialog = async () => {
    await page.getByRole("button", { name: "Git action options" }).click();
    await page.getByRole("menuitem", { name: "Commit", exact: true }).click();
  };
  const gitActions = (
    <RegistryContext.Provider value={appAtomRegistry}>
      <GitActionsControl
        target={{ key: folder, cwd: folder, name: "repo" }}
        threadRef={threadRef}
      />
    </RegistryContext.Provider>
  );
  const message = page.getByPlaceholder("Leave empty to auto-generate");

  using _before = open("feature");
  await using screen = await render(gitActions);
  await openCommitDialog();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("checkbox", { name: "Include later.txt" }).click();
  await message.fill("Explain the change");
  await page.getByRole("button", { name: "Commit on new branch", exact: true }).click();
  await expect.element(message).not.toBeInTheDocument();

  using toast = vi.spyOn(toastManager, "add");
  const { commitHook } = state;
  await screen.unmount();
  commitHook.resolve({ createdBranch: "new" });
  await vi.waitFor(() => expect(toast).toHaveBeenCalled());

  using _after = open("new");
  await using _returned = await render(gitActions);
  await openCommitDialog();
  await expect.element(message).toHaveValue("Explain the change");
  await expect.element(page.getByText("Excluded", { exact: true })).toBeInTheDocument();

  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.element(message).not.toBeInTheDocument();
  await openCommitDialog();
  await expect.element(message).toHaveValue("");
});

it("shows an inline pull request icon on workspace branch rows and opens the side panel PR on click", async () => {
  using fixture = setup({
    workspaceRoot: "/work/t3code",
    folder: "/work/t3code",
    repo: { currentBranch: "lg/redesign-skills-management-ui", refs: [], github: true },
  });
  state.workspace = {
    id: "revision",
    resources: [
      { id: "web", name: "t3code", checkoutRoot: "/work/t3code" },
      { id: "api", name: "api", checkoutRoot: "/work/api" },
    ],
    bindings: [
      { alias: "t3code", rootId: "web", resourceId: "web", sourcePathAtBind: "/work/t3code" },
      { alias: "api", rootId: "api", resourceId: "api", sourcePathAtBind: "/work/api" },
    ],
  };
  state.statusByCwd = {
    "/work/t3code": Atom.make(
      AsyncResult.success({
        isRepo: true,
        hasPrimaryRemote: true,
        isDefaultRef: false,
        refName: "lg/redesign-skills-management-ui",
        sourceControlProvider: { kind: "github" },
        hasWorkingTreeChanges: false,
        workingTree: {
          rootPath: "/work/t3code",
          files: [],
          insertions: 0,
          deletions: 0,
        },
        branchChanges: {
          baseRef: "main",
          insertions: 6305,
          deletions: 2811,
        },
        hasUpstream: true,
        aheadCount: 0,
        behindCount: 0,
        aheadOfDefaultCount: 3,
        pr: {
          state: "open",
          number: 802,
          title: "Redesign skills management UI",
          headRef: "lg/redesign-skills-management-ui",
          baseRef: "main",
          url: "https://github.com/uiliugang/t3code/pull/802",
        },
      }),
    ),
    "/work/api": Atom.make(
      AsyncResult.success({
        isRepo: true,
        hasPrimaryRemote: true,
        isDefaultRef: false,
        refName: "lg/redesign-skills-management-ui",
        sourceControlProvider: { kind: "github" },
        hasWorkingTreeChanges: false,
        workingTree: {
          rootPath: "/work/api",
          files: [],
          insertions: 0,
          deletions: 0,
        },
        hasUpstream: true,
        aheadCount: 0,
        behindCount: 0,
        aheadOfDefaultCount: 0,
        pr: null,
      }),
    ),
  };

  const previousByThreadKey = useRightPanelStore.getState().byThreadKey;
  useRightPanelStore.setState({ byThreadKey: {} });
  try {
    await using screen = await render(<Panel fixture={fixture} isGitRepo showOpenInPicker />);
    const t3codeRepo = screen.getByRole("region", { name: "t3code" });
    const apiRepo = screen.getByRole("region", { name: "api" });
    const prButton = t3codeRepo.getByRole("button", { name: "Open pull request #802" });
    const openEditorButton = t3codeRepo.getByRole("button", { name: "Open in editor" });

    await expect.element(prButton).toBeVisible();
    await expect
      .element(apiRepo.getByRole("button", { name: /^Open pull request/ }))
      .not.toBeInTheDocument();

    const prRect = prButton.element().getBoundingClientRect();
    const editorRect = openEditorButton.element().getBoundingClientRect();
    expect(Math.abs(prRect.right - editorRect.right)).toBeLessThanOrEqual(1);

    await prButton.click();

    const panelState = useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)];
    expect(panelState?.isOpen).toBe(true);
    expect(panelState?.surfaces).toContainEqual(
      expect.objectContaining({
        kind: "pull-request",
        repository: "uiliugang/t3code",
        number: 802,
        url: "https://github.com/uiliugang/t3code/pull/802",
      }),
    );
  } finally {
    useRightPanelStore.setState({ byThreadKey: previousByThreadKey });
  }
});

it("keeps both Git actions and the inline pull request icon visible when an open PR has uncommitted changes", async () => {
  using fixture = setup({
    workspaceRoot: "/work/t3code",
    folder: "/work/t3code",
    repo: { currentBranch: "lg/redesign-skills-management-ui", refs: [], github: true, pr: 802 },
    workingTree: { insertions: 12, deletions: 3 },
  });
  state.workspace = {
    id: "revision",
    resources: [{ id: "web", name: "t3code", checkoutRoot: "/work/t3code" }],
    bindings: [
      { alias: "t3code", rootId: "web", resourceId: "web", sourcePathAtBind: "/work/t3code" },
    ],
  };

  await using screen = await render(<Panel fixture={fixture} isGitRepo showOpenInPicker />);
  const t3codeRepo = screen.getByRole("region", { name: "t3code" });
  const gitActionsButton = t3codeRepo.getByRole("button", { name: "Git actions" });
  const prButton = t3codeRepo.getByRole("button", { name: "Open pull request #802" });
  const openEditorButton = t3codeRepo.getByRole("button", { name: "Open in editor" });

  await expect.element(gitActionsButton).toBeVisible();
  await expect.element(prButton).toBeVisible();

  const gitRect = gitActionsButton.element().getBoundingClientRect();
  const prRect = prButton.element().getBoundingClientRect();
  const editorRect = openEditorButton.element().getBoundingClientRect();
  expect(gitRect.right).toBeLessThanOrEqual(prRect.left);
  expect(Math.abs(prRect.right - editorRect.right)).toBeLessThanOrEqual(1);
});
