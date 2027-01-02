import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { createEnvironmentSubscriptionAtomFamily } from "@t3tools/client-runtime/state/runtime";
import {
  AuthFilesystemReadScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  ThreadId,
  WorkspaceRootId,
  type VcsListRefsResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, useEffect, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
  pastedSecretReference,
  pastedSecretReferenceFiles,
} from "@t3tools/client-runtime/secret-request";
import { startComposerDraftOperation } from "../../state/composerDraftOperations";
import { composerContextImportsAtom, type ComposerDraft } from "../../state/use-composer-drafts";

const mocks = vi.hoisted(() => ({
  restoreModelOptions: vi.fn((value: unknown) => value),
  projects: vi.fn(),
  threads: vi.fn(),
  serverConfigs: vi.fn(),
  status: vi.fn(),
  refs: vi.fn(),
  readFile: vi.fn(),
  session: vi.fn(),
  presentation: vi.fn(),
  registry: vi.fn(),
  drafts: vi.fn(),
  snapshot: vi.fn(),
  lock: vi.fn(),
  createDraft: vi.fn(),
  retargetDraft: vi.fn(),
  writeSettings: vi.fn(),
  writeText: vi.fn(),
  serverConfig: vi.fn(),
  openScratch: vi.fn(),
  createProject: vi.fn(),
  waitForProject: vi.fn(),
  savedConnections: vi.fn(),
  connectedEnvironments: vi.fn(),
  openScratchCmd: { kind: "openScratch" },
  createProjectCmd: { kind: "createProject" },
  environmentsWithScope: vi.fn(),
  uuidSeq: 0,
  prepareTriage: vi.fn(),
  repositoryChoices: vi.fn(),
  refreshRepositoryChoices: vi.fn(),
  appActive: new Set<() => void>(),
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: Atom.Atom<unknown>) => mocks.registry().get(atom),
    set: (atom: Atom.Writable<unknown, unknown>, value: unknown) =>
      mocks.registry().set(atom, value),
  },
}));
vi.mock("../../lib/uuid", () => ({
  uuidv4: () => `00000000-0000-4000-8000-${String(++mocks.uuidSeq).padStart(12, "0")}`,
}));
vi.mock("../../state/entities", () => ({
  useProjects: mocks.projects,
  useThreadShells: () => mocks.threads(),
  useEnvironmentServerConfig: () => mocks.serverConfig() ?? null,
  useServerConfigs: () => mocks.serverConfigs(),
  waitForProject: (...args: unknown[]) => mocks.waitForProject(...args),
}));
vi.mock("../../state/vcs", () => ({
  vcsEnvironment: { status: mocks.status, listRefs: mocks.refs },
}));
vi.mock("../../state/filesystem", () => ({ filesystemEnvironment: {} }));
vi.mock("../../state/projects", () => ({
  projectEnvironment: {
    readFile: mocks.readFile,
    openScratch: mocks.openScratchCmd,
    create: mocks.createProjectCmd,
  },
}));
vi.mock("../../state/session", () => ({
  environmentSession: { sessionStateAtom: mocks.session },
  readEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => mocks.environmentsWithScope(),
}));
vi.mock("../../state/presentation", () => ({
  useEnvironmentPresentation: mocks.presentation,
}));
vi.mock("../../state/orchestration", () => ({ orchestrationEnvironment: {} }));
vi.mock("../../state/threads", () => ({ olderSettledThreads: {}, threadFamilies: {} }));
vi.mock("../../state/pull-requests", () => ({ composerPullRequests: {} }));
vi.mock("../../state/project-grouping", () => ({
  useMobileProjectGroupingSettings: () => ({ sidebarProjectGroupingMode: "none" }),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: unknown) =>
    cmd === mocks.createProjectCmd ? mocks.createProject : mocks.openScratch,
}));
vi.mock("../triage/usePrepareTriage", () => ({ usePrepareTriage: () => mocks.prepareTriage }));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useSavedRemoteConnections: () => ({ savedConnectionsById: mocks.savedConnections() }),
  useRemoteConnectionStatus: () => ({ connectedEnvironments: mocks.connectedEnvironments() }),
  setPendingConnectionError: vi.fn(),
}));
vi.mock("../../state/use-model-option-memory", () => ({
  rememberModelOptions: vi.fn(),
  withRememberedModelOptions: mocks.restoreModelOptions,
}));
vi.mock("../../state/use-composer-drafts", () => ({
  composerContextImportsAtom: Atom.make<Record<string, boolean>>({}).pipe(Atom.keepAlive),
  composerDraftsLoadedAtom: Atom.make(true),
  useComposerDraft: mocks.drafts,
  useDraftEnvironmentLock: (key: string | null) => {
    mocks.drafts(key);
    useAtomValue(composerContextImportsAtom);
    return mocks.lock(key);
  },
  getLockedDraftEnvironmentId: (key: string) => mocks.lock(key).lockedEnvironmentId,
  getComposerDraftSnapshot: mocks.snapshot,
  createNewTaskDraft: mocks.createDraft,
  retargetNewTaskDraft: mocks.retargetDraft,
  newWorktreeBase: () => null,
  updateComposerDraftSettings: mocks.writeSettings,
  setComposerDraftInitialScratchTagIds: vi.fn(),
  setComposerDraftText: mocks.writeText,
  useStickyComposerModelSelection: () => null,
  isNewTaskDraftKey: (key: string) => key.startsWith("new-task:"),
  clearComposerDraft: vi.fn(),
  appendComposerDraftAttachments: vi.fn(),
  removeComposerDraftAttachment: vi.fn(),
  replaceComposerDraftAttachments: vi.fn(),
  setStickyComposerModelSelection: vi.fn(),
  setComposerDraftContext: vi.fn(),
  scheduleUnusedComposerAttachmentCleanup: vi.fn(),
}));

vi.mock("../../state/peerLinks", () => ({ useLinkedEnvironments: () => new Map() }));
vi.mock("../../state/project-has-threads", () => ({ useProjectHasThreads: () => false }));
vi.mock("../../state/workspace", () => ({
  useConnectionsReady: () => true,
  useWorkspaceEnvironments: () => [],
}));
vi.mock("../../state/shell", () => ({ useEnvironmentShellReadiness: () => ({}) }));
vi.mock("../../lib/clock", () => ({ useNowMinuteMs: () => 0 }));
vi.mock("../../lib/useUiTranslation", () => ({
  useUiTranslation: () => (message: string) => message,
}));
vi.mock("../../lib/appState", () => ({
  subscribeAppActive: (onActive: () => void) => {
    mocks.appActive.add(onActive);
    return () => mocks.appActive.delete(onActive);
  },
}));
vi.mock("../../state/use-worktree-repository-choices", () => ({
  useWorktreeRepositoryChoices: () => mocks.repositoryChoices(),
}));

import { scopedProjectKey } from "../../lib/scopedEntities";
import { NewTaskFlowProvider, useNewTaskFlow } from "./new-task-flow-provider";

function project(environment: string, id: string): EnvironmentProject {
  return {
    environmentId: EnvironmentId.make(environment),
    id: ProjectId.make(id),
    title: id,
    workspaceRoot: `/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    defaultThreadEnvMode: "worktree",
    scripts: [],
    createdAt: "2026-10-26T00:00:00Z",
    updatedAt: "2026-10-26T00:00:00Z",
  };
}

function setup() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.appActive.clear();
  mocks.prepareTriage.mockReset();
  mocks.repositoryChoices.mockReturnValue({
    choices: [],
    tracksGitRepositories: false,
    refresh: mocks.refreshRepositoryChoices,
  });
  const registry = AtomRegistry.make();
  mocks.registry.mockReturnValue(registry);
  const projects = [project("one", "a"), project("one", "b"), project("two", "b")];
  mocks.projects.mockReturnValue(projects);
  mocks.threads.mockReturnValue([]);
  mocks.serverConfigs.mockReturnValue(new Map());
  mocks.serverConfig.mockReset();
  mocks.savedConnections.mockReturnValue({});
  mocks.connectedEnvironments.mockReturnValue([]);
  mocks.environmentsWithScope.mockReturnValue(new Set());
  mocks.createProject.mockResolvedValue({
    _tag: "Failure",
    cause: Cause.fail(new Error("unconfigured")),
  });
  mocks.waitForProject.mockResolvedValue(null);
  mocks.uuidSeq = 0;
  mocks.presentation.mockReturnValue({
    isReady: true,
    presentation: { connection: { phase: "connected", error: null } },
  });
  const events: string[] = [];
  let checkout = "main";
  let checkoutIsRepo = true;
  let holdStatus = false;
  const emitters = new Map<string, (branch: string, isRepo?: boolean) => void>();
  const runtime = Atom.runtime(
    Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
      followStream: (_environmentId, source) => source,
    } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
  );
  const status = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "test:new-task-status",
    idleTtlMs: 10_000,
    subscribe: ({ cwd }: { cwd: string }) =>
      Stream.callback<{ refName: string; isRepo: boolean }>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            events.push(`start:${cwd}`);
            const emit = (refName: string, isRepo = true) =>
              void Queue.offerUnsafe(queue, { refName, isRepo });
            emitters.set(cwd, emit);
            if (!holdStatus) emit(checkout, checkoutIsRepo);
          }),
          () => Effect.sync(() => void events.push(`stop:${cwd}`)),
        ),
      ),
  });
  mocks.status.mockImplementation(status);
  const refs = Atom.family((key: string) =>
    Atom.make(() => {
      const [, cwd] = JSON.parse(key) as [string, string];
      const result: VcsListRefsResult = {
        refs: [{ name: "main", current: true, isDefault: true, worktreePath: cwd }],
        isRepo: true,
        hasPrimaryRemote: true,
        nextCursor: null,
        totalCount: 1,
      };
      return AsyncResult.success(result);
    }).pipe(Atom.keepAlive),
  );
  mocks.refs.mockImplementation(({ environmentId, input }) =>
    refs(JSON.stringify([environmentId, input.cwd])),
  );
  const session = Atom.make(
    AsyncResult.success({ authenticated: true, scopes: [AuthFilesystemReadScope] }),
  );
  mocks.session.mockReturnValue(session);
  const file = Atom.make(AsyncResult.success({ exists: true, contents: "{}" }));
  mocks.readFile.mockReturnValue(file);

  const empty: ComposerDraft = { text: "", attachments: [] };
  const drafts = Atom.make<Record<string, ComposerDraft>>({}).pipe(Atom.keepAlive);
  const snapshot = (key: string | null): ComposerDraft =>
    (key === null ? undefined : registry.get(drafts)[key]) ?? empty;
  const write = (key: string, patch: Partial<ComposerDraft>) =>
    registry.set(drafts, { ...registry.get(drafts), [key]: { ...snapshot(key), ...patch } });
  mocks.drafts.mockImplementation((key: string | null) => {
    const all = useAtomValue(drafts);
    return (key === null ? undefined : all[key]) ?? empty;
  });
  mocks.snapshot.mockImplementation(snapshot);
  const lock = (key: string | null) => {
    const draft = snapshot(key);
    const isImportingContext =
      key !== null && registry.get(composerContextImportsAtom)[key] === true;
    const hasSecuredKeys = pastedSecretReferenceFiles(draft.text).length > 0;
    return {
      draftStamp: draft.project,
      hasSecuredKeys,
      isImportingContext,
      lockedEnvironmentId:
        hasSecuredKeys || isImportingContext ? (draft.project?.environmentId ?? null) : null,
    };
  };
  mocks.lock.mockImplementation(lock);
  mocks.createDraft.mockImplementation((target) => {
    const key = `new-task:${Object.keys(registry.get(drafts)).length}`;
    write(key, { project: target });
    return key;
  });
  mocks.retargetDraft.mockImplementation((key, target) => {
    const { lockedEnvironmentId } = lock(key);
    if (lockedEnvironmentId && target.environmentId !== lockedEnvironmentId) return false;
    write(key, { project: target, workspaceSelection: undefined });
    return true;
  });
  mocks.writeSettings.mockImplementation(write);
  mocks.writeText.mockImplementation((key, text) => write(key, { text }));
  let current: ReturnType<typeof useNewTaskFlow>;
  function Probe(props: { readonly pickOnMount?: EnvironmentProject }) {
    const value = useNewTaskFlow();
    useLayoutEffect(() => {
      current = value;
    });
    // Mirrors the draft screen applying its route project on mount, before the provider's effects run.
    useEffect(() => {
      if (props.pickOnMount) value.setProject(props.pickOnMount);
    }, []);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  return {
    projects,
    events,
    checkout(branch: string, isRepo = true) {
      checkout = branch;
      checkoutIsRepo = isRepo;
    },
    holdStatus() {
      holdStatus = true;
    },
    offline() {
      mocks.presentation.mockReturnValue({
        isReady: true,
        presentation: { connection: { phase: "offline", error: null } },
      });
      holdStatus = true;
    },
    snapshot,
    setImporting(key: string, importing: boolean) {
      act(() => registry.set(composerContextImportsAtom, importing ? { [key]: true } : {}));
    },
    clearWorkspace(key: string) {
      act(() => write(key, { workspaceSelection: undefined }));
    },
    get current() {
      return current;
    },
    async render(active: boolean, pickOnMount?: EnvironmentProject, routeDraftId?: string) {
      await act(async () =>
        root.render(
          <RegistryContext.Provider value={registry}>
            <NewTaskFlowProvider active={active} flowKey="test-flow" routeDraftId={routeDraftId}>
              <Probe pickOnMount={pickOnMount} />
            </NewTaskFlowProvider>
          </RegistryContext.Provider>,
        ),
      );
      // The draft screen applies a project whenever it shows without a draft.
      if (active && routeDraftId === undefined && current.draftKey === null) {
        await act(async () => current.setProject(projects[0]!));
      }
    },
    async emit(cwd: string, branch: string, isRepo = true) {
      await act(async () => emitters.get(cwd)!(branch, isRepo));
    },
    async expireIdle() {
      await act(async () => vi.advanceTimersByTime(11_000));
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
      vi.useRealTimers();
    },
  };
}

it("selects the checkout an open draft moved to when its own was removed", async () => {
  using screen = setup();
  await screen.render(true, screen.projects[0]);
  const [, kept] = screen.projects;
  act(() =>
    mocks.retargetDraft(screen.current.draftKey, {
      environmentId: kept!.environmentId,
      projectId: kept!.id,
    }),
  );
  mocks.projects.mockReturnValue(screen.projects.slice(1));
  await screen.render(true);

  expect(screen.current.selectedProject).toEqual(kept);
  // Any other key makes the draft screen ask for a project again.
  expect(screen.current.selectedProjectKey).toBe(scopedProjectKey(kept!.environmentId, kept!.id));
});

it("keeps the draft on a project the screen picks as it mounts", async () => {
  using screen = setup();
  await screen.render(true, screen.projects[2]);
  expect(screen.current.selectedProject).toEqual(screen.projects[2]);
  expect(screen.snapshot(screen.current.draftKey).project).toEqual({
    environmentId: "two",
    projectId: "b",
  });
});

it("does not send a saved draft to another project after its project is removed", async () => {
  using screen = setup();
  mocks.serverConfig.mockReturnValue({
    settings: DEFAULT_SERVER_SETTINGS,
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [{ slug: "test-model", name: "Test Model", isCustom: false, capabilities: null }],
      },
    ],
  });
  const originalProject = screen.projects[0]!;
  const project = screen.projects[1]!;
  const draftId = mocks.createDraft({
    environmentId: originalProject.environmentId,
    projectId: originalProject.id,
  });
  mocks.writeSettings(draftId, {
    text: "Update the billing logic in this repository",
    modelSelection: { instanceId: "codex", model: "test-model" },
    workspaceSelection: { mode: "local", branch: "main", worktreePath: null },
  });
  await screen.render(true, undefined, draftId);
  expect(screen.current.selectedProject).toEqual(originalProject);
  act(() => screen.current.setProject(project));
  expect(screen.current.selectedProject).toEqual(project);
  const metadata = {
    commandId: "command-1",
    messageId: "message-1",
    threadId: "thread-1",
    createdAt: "2026-10-26T00:00:00Z",
  };
  expect(screen.current.buildPendingTaskMessage(metadata)?.creation?.projectId).toBe(project.id);

  mocks.projects.mockReturnValue(screen.projects.filter((candidate) => candidate !== project));
  await screen.render(true, undefined, draftId);

  expect(screen.snapshot(draftId).project).toEqual({
    environmentId: project.environmentId,
    projectId: project.id,
  });
  expect(screen.current.buildPendingTaskMessage(metadata)).toBeNull();
});

it("keeps the first line's indentation in a multiline first message", async () => {
  using screen = setup();
  mocks.serverConfig.mockReturnValue({
    settings: DEFAULT_SERVER_SETTINGS,
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [{ slug: "test-model", name: "Test Model", isCustom: false, capabilities: null }],
      },
    ],
  });
  const project = screen.projects[0]!;
  const draftId = mocks.createDraft({
    environmentId: project.environmentId,
    projectId: project.id,
  });
  mocks.writeSettings(draftId, {
    text: '\n    if ready:\n        print("go")\n',
    modelSelection: { instanceId: "codex", model: "test-model" },
    workspaceSelection: { mode: "local", branch: "main", worktreePath: null },
  });
  await screen.render(true, undefined, draftId);

  const message = screen.current.buildPendingTaskMessage({
    commandId: "command-1",
    messageId: "message-1",
    threadId: "thread-1",
    createdAt: "2026-10-26T00:00:00Z",
  });
  expect(message?.text).toBe('    if ready:\n        print("go")');
});

it("carries an explicit Bot supervision choice into the queued creation", async () => {
  using screen = setup();
  mocks.serverConfig.mockReturnValue({
    settings: DEFAULT_SERVER_SETTINGS,
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [{ slug: "test-model", name: "Test Model", isCustom: false, capabilities: null }],
      },
    ],
  });
  const project = screen.projects[0]!;
  const draftId = mocks.createDraft({
    environmentId: project.environmentId,
    projectId: project.id,
  });
  mocks.writeSettings(draftId, {
    text: "Ship the new flow",
    modelSelection: { instanceId: "codex", model: "test-model" },
    workspaceSelection: { mode: "local", branch: "main", worktreePath: null },
    botSupervision: true,
  });
  await screen.render(true, undefined, draftId);
  const metadata = {
    commandId: "command-1",
    messageId: "message-1",
    threadId: "thread-1",
    createdAt: "2026-10-26T00:00:00Z",
  };

  expect(screen.current.botSupervision).toBe(true);
  expect(screen.current.buildPendingTaskMessage(metadata)?.creation?.botSupervision).toBe(true);

  // Switching back to the environment default (false) clears the override.
  act(() => screen.current.setBotSupervision(false));
  expect(screen.current.botSupervision).toBeUndefined();
  expect(
    screen.current.buildPendingTaskMessage(metadata)?.creation?.botSupervision,
  ).toBeUndefined();

  act(() => screen.current.setBotSupervision(true));
  expect(screen.current.botSupervision).toBe(true);
  expect(screen.current.buildPendingTaskMessage(metadata)?.creation?.botSupervision).toBe(true);
});

it.each([true, false])("restores per-root bases (Git root: %s)", async (isGit) => {
  using screen = setup();
  mocks.serverConfig.mockReturnValue({
    settings: { ...DEFAULT_SERVER_SETTINGS, newWorktreesMainBranchOnly: false },
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [{ slug: "test-model", name: "Test Model", isCustom: false, capabilities: null }],
      },
    ],
  });
  const base = screen.projects[0]!;
  const multiRoot: EnvironmentProject = {
    ...base,
    workspaceRoot: "/a",
    workspaceConfig: {
      version: 1,
      roots: [
        {
          id: WorkspaceRootId.make("r1"),
          alias: "api",
          sourcePath: "/a/api",
          description: "",
          defaultSelected: true,
          accessIntent: "write",
        },
        {
          id: WorkspaceRootId.make("r2"),
          alias: "docs",
          sourcePath: "/a/docs",
          description: "",
          defaultSelected: true,
          accessIntent: "read_only",
        },
      ],
    },
  };
  screen.checkout(isGit ? "main" : "", isGit);
  mocks.projects.mockReturnValue([multiRoot, ...screen.projects.slice(1)]);
  const draftId = mocks.createDraft({
    environmentId: multiRoot.environmentId,
    projectId: multiRoot.id,
  });
  mocks.writeSettings(draftId, {
    text: "Ship the multi-repository change",
    modelSelection: { instanceId: "codex", model: "test-model" },
    workspaceSelection: {
      mode: "worktree",
      branch: "release",
      worktreePath: null,
      repositories: ["/a/api", "/a/docs"],
      baseRefByRootId: { r1: "main", r2: "release" },
    },
  });
  await screen.render(true, undefined, draftId);
  const metadata = {
    commandId: "command-1",
    messageId: "message-1",
    threadId: "thread-1",
    createdAt: "2026-10-26T00:00:00Z",
  };

  expect(screen.current.workspaceMode).toBe("worktree");
  expect(screen.current.selectedBranchName).toBe("release");
  expect(screen.current.baseRefByRootId).toEqual({ r1: "main", r2: "release" });
  expect(screen.current.buildPendingTaskMessage(metadata)?.creation?.baseRefByRootId).toEqual({
    r1: "main",
    r2: "release",
  });
  act(() => screen.current.setStartFromOrigin(false));
  expect(screen.current.buildPendingTaskMessage(metadata)?.creation?.startFromOrigin).toBe(false);
  act(() => screen.current.setStartFromOrigin(true));
  expect(screen.current.buildPendingTaskMessage(metadata)?.creation).toMatchObject({
    startFromOrigin: true,
    baseRefByRootId: { r1: "main", r2: "release" },
  });

  act(() =>
    screen.current.selectBranch({
      name: "main",
      current: true,
      isDefault: true,
      worktreePath: null,
    }),
  );
  const next = screen.current.buildPendingTaskMessage(metadata);
  expect(next?.creation?.branch).toBe("main");
  expect(next?.creation?.baseRefByRootId).toBeUndefined();
});

it("owns a status stream only while the draft is active, retaining draft choices on reopen", async () => {
  using screen = setup();
  await screen.render(false);
  expect(screen.current.selectedProject).toEqual(screen.projects[0]);
  expect.soft([...screen.events]).toEqual([]);
  expect(mocks.createDraft).not.toHaveBeenCalled();

  await screen.render(true);
  expect(screen.events).toEqual(["start:/a"]);
  const draftKey = screen.current.draftKey!;
  act(() => screen.current.setPrompt("keep this draft"));

  await act(async () => screen.current.setProject(screen.projects[1]!));
  expect(screen.current.prompt).toBe("keep this draft");
  expect(screen.current.draftKey).toBe(draftKey);
  expect(screen.events).toEqual(["start:/a", "start:/b"]);
  await act(async () => screen.current.selectEnvironment(EnvironmentId.make("two")));
  expect(screen.current.selectedProject).toEqual(screen.projects[2]);
  expect(screen.snapshot(draftKey).project).toEqual({
    environmentId: "two",
    projectId: "b",
  });
  expect(screen.events).toEqual(["start:/a", "start:/b", "start:/b"]);
  // A late old-project result cannot replace the current environment's checkout.
  await screen.emit("/a", "stale-branch");
  expect(screen.current.currentCheckoutBranchName).toBe("main");
  expect(screen.snapshot(draftKey).workspaceSelection).toBeUndefined();
  act(() => screen.current.setWorkspaceMode("worktree"));
  act(() =>
    screen.current.selectBranch({
      name: "feature",
      current: false,
      isDefault: false,
      worktreePath: null,
    }),
  );
  act(() => screen.current.setStartFromOrigin(true));
  const chosenWorkspace = screen.snapshot(draftKey).workspaceSelection;
  expect(chosenWorkspace).toEqual({
    mode: "worktree",
    branch: "main",
    worktreePath: null,
    startFromOrigin: true,
  });

  await screen.render(false);
  const settingsWrites = mocks.writeSettings.mock.calls.length;
  await screen.expireIdle();
  expect.soft(screen.events.filter((event) => event.startsWith("stop:"))).toHaveLength(3);
  expect(mocks.writeSettings).toHaveBeenCalledTimes(settingsWrites);
  expect(screen.snapshot(draftKey).workspaceSelection).toEqual(chosenWorkspace);
  expect(screen.current.prompt).toBe("keep this draft");

  screen.checkout("updated-checkout");
  await screen.render(true);
  expect.soft(screen.events.filter((event) => event.startsWith("start:"))).toHaveLength(4);
  expect.soft(screen.current.currentCheckoutBranchName).toBe("updated-checkout");
  expect(screen.current.prompt).toBe("keep this draft");
  expect(screen.snapshot(draftKey).workspaceSelection).toEqual(chosenWorkspace);
});

it("saves the effort chosen in the picker over the previously remembered effort", async () => {
  using screen = setup();
  mocks.serverConfig.mockReturnValue({
    settings: DEFAULT_SERVER_SETTINGS,
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [{ slug: "test-model", name: "Test Model", isCustom: false, capabilities: null }],
      },
    ],
  });
  await screen.render(true);
  const options = [{ id: "reasoningEffort", value: "high" }];
  const selection = { instanceId: "codex", model: "test-model" };
  mocks.restoreModelOptions.mockReturnValueOnce({
    ...selection,
    options: [{ id: "reasoningEffort", value: "low" }],
  });
  act(() => screen.current.setSelectedModelKey("codex:test-model", options));
  expect(screen.snapshot(screen.current.draftKey).modelSelection).toEqual({
    ...selection,
    options,
  });
});

it("keeps a secret draft's selection and send target on the machine that saved it", async () => {
  using screen = setup();
  mocks.serverConfig.mockReturnValue({
    settings: DEFAULT_SERVER_SETTINGS,
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [{ slug: "test-model", name: "Test Model", isCustom: false, capabilities: null }],
      },
    ],
  });
  const metadata = {
    commandId: "command-1",
    messageId: "message-1",
    threadId: "thread-1",
    createdAt: "2026-10-26T00:00:00Z",
  };
  const sameEnvA = screen.projects[0]!;
  const sameEnvB = screen.projects[1]!;
  const otherEnvB = screen.projects[2]!;
  const secretPrompt = pastedSecretReference("API_KEY", `/state/secrets/files/${"a".repeat(32)}`);
  const draftId = mocks.createDraft({
    environmentId: sameEnvA.environmentId,
    projectId: sameEnvA.id,
  });
  mocks.writeSettings(draftId, {
    text: "Use this key",
    modelSelection: { instanceId: "codex", model: "test-model" },
  });

  await screen.render(true, undefined, draftId);
  screen.setImporting(draftId, true);
  await act(async () => {
    expect(await screen.current.switchEnvironment(otherEnvB.environmentId)).toBe(false);
    expect(screen.current.setProject(otherEnvB)).toBe(false);
  });
  expect(screen.current.selectedEnvironmentId).toBe(sameEnvA.environmentId);
  expect(screen.current.selectedProject).toEqual(sameEnvA);
  expect(screen.current.prompt).toBe("Use this key");
  expect(screen.current.buildPendingTaskMessage(metadata)).toBeNull();
  act(() => mocks.writeText(draftId, secretPrompt));
  screen.setImporting(draftId, false);
  expect(screen.current.hasSecuredKeys).toBe(true);

  act(() => screen.current.setProject(otherEnvB));
  expect(screen.current.selectedProject).toEqual(sameEnvA);
  expect(screen.snapshot(draftId).project).toEqual({
    environmentId: sameEnvA.environmentId,
    projectId: sameEnvA.id,
  });

  act(() => screen.current.selectEnvironment(otherEnvB.environmentId));
  expect(screen.current.selectedProject).toEqual(sameEnvA);

  let switched = true;
  await act(async () => {
    switched = await screen.current.switchEnvironment(otherEnvB.environmentId);
  });
  expect(switched).toBe(false);
  expect(screen.current.selectedProject).toEqual(sameEnvA);
  expect(screen.current.buildPendingTaskMessage(metadata)).toMatchObject({
    environmentId: sameEnvA.environmentId,
    creation: { projectId: sameEnvA.id },
    text: secretPrompt,
  });

  act(() => screen.current.setProject(sameEnvB));
  expect(screen.current.selectedProject).toEqual(sameEnvB);
  expect(screen.snapshot(draftId).project).toEqual({
    environmentId: sameEnvB.environmentId,
    projectId: sameEnvB.id,
  });
  act(() => mocks.writeText(draftId, "Use this key"));
  await act(async () => {
    expect(await screen.current.switchEnvironment(otherEnvB.environmentId)).toBe(true);
  });
  expect(screen.current.selectedProject).toEqual(otherEnvB);
});

it("keeps a scratch draft when a secret import starts before the switch returns", async () => {
  using screen = setup();
  const source = { ...project("one", "scratch-a"), isScratch: true } satisfies EnvironmentProject;
  const target = { ...project("two", "scratch-b"), isScratch: true } satisfies EnvironmentProject;
  mocks.projects.mockReturnValue([source, target]);
  const opening = Promise.withResolvers<{ _tag: "Success"; value: EnvironmentProject }>();
  mocks.openScratch.mockReturnValue(opening.promise);
  await screen.render(true, source);
  const draftKey = screen.current.draftKey!;
  let pending!: Promise<boolean>;
  await act(async () => {
    pending = screen.current.switchEnvironment(target.environmentId);
  });
  const operation = startComposerDraftOperation(draftKey);
  try {
    screen.setImporting(draftKey, true);
    await act(async () => {
      opening.resolve({ _tag: "Success", value: target });
      expect(await pending).toBe(false);
      expect(await screen.current.switchEnvironment(target.environmentId)).toBe(false);
    });
    expect(mocks.openScratch).toHaveBeenCalledTimes(1);
    expect(operation.signal.aborted).toBe(false);
    expect(screen.current.selectedProject).toEqual(source);
    expect(screen.current.switchingToEnvironmentId).toBeNull();
  } finally {
    screen.setImporting(draftKey, false);
    operation.finish();
  }
});

it("lets a newer switchEnvironment target supersede an in-flight switch on another machine", async () => {
  using screen = setup();
  const scratchA: EnvironmentProject = { ...project("one", "scratch-a"), isScratch: true };
  const scratchB: EnvironmentProject = { ...project("two", "scratch-b"), isScratch: true };
  const scratchC: EnvironmentProject = { ...project("three", "scratch-c"), isScratch: true };
  mocks.projects.mockReturnValue([scratchA, scratchB, scratchC]);
  const openB = Promise.withResolvers<{ _tag: "Success"; value: EnvironmentProject }>();
  const openC = Promise.withResolvers<{ _tag: "Success"; value: EnvironmentProject }>();
  mocks.openScratch.mockImplementation(({ environmentId }: { environmentId: EnvironmentId }) => {
    if (environmentId === scratchB.environmentId) return openB.promise;
    if (environmentId === scratchC.environmentId) return openC.promise;
    return Promise.resolve({ _tag: "Success", value: scratchA });
  });

  await screen.render(true, scratchA);
  expect(screen.current.isScratchDraft).toBe(true);

  let switchB!: Promise<boolean>;
  let duplicateB = true;
  let switchC!: Promise<boolean>;
  await act(async () => {
    switchB = screen.current.switchEnvironment(scratchB.environmentId);
  });
  expect(screen.current.switchingToEnvironmentId).toBe(scratchB.environmentId);

  await act(async () => {
    duplicateB = await screen.current.switchEnvironment(scratchB.environmentId);
  });
  expect(duplicateB).toBe(false);

  await act(async () => {
    switchC = screen.current.switchEnvironment(scratchC.environmentId);
  });
  expect(screen.current.switchingToEnvironmentId).toBe(scratchC.environmentId);

  await act(async () => {
    openC.resolve({ _tag: "Success", value: scratchC });
    expect(await switchC).toBe(true);
  });
  expect(screen.current.selectedProject).toEqual(scratchC);
  expect(screen.current.switchingToEnvironmentId).toBeNull();

  await act(async () => {
    openB.resolve({ _tag: "Success", value: scratchB });
    expect(await switchB).toBe(false);
  });
  expect(screen.current.selectedProject).toEqual(scratchC);
});

it("moves a triage playbook to a projects-only machine only after preparation succeeds", async () => {
  using screen = setup();
  const scratch: EnvironmentProject = { ...project("one", "scratch"), isScratch: true };
  const repo = project("two", "repo");
  mocks.projects.mockReturnValue([scratch, repo]);
  mocks.connectedEnvironments.mockReturnValue([
    {
      environmentId: repo.environmentId,
      environmentLabel: "Projects only",
      isEnabled: true,
      connectionState: "connected",
    },
  ]);
  await screen.render(true, scratch);
  const original = "[triage-playbook.md](/one/triage-playbook.md)";
  const prepared = "[triage-playbook.md](/two/triage-playbook.md)";
  act(() => screen.current.setPrompt(original));
  expect(screen.current.otherConnectedEnvironments[0]?.environmentId).toBe(repo.environmentId);
  mocks.prepareTriage.mockResolvedValueOnce({ _tag: "Failure", cause: Cause.fail(new Error()) });
  await act(async () => {
    expect(await screen.current.switchEnvironment(repo.environmentId)).toBe(false);
  });
  expect(screen.current.selectedProject).toEqual(scratch);
  expect(screen.current.prompt).toBe(original);

  const pending = Promise.withResolvers<{ _tag: "Success"; value: { prompt: string } }>();
  mocks.prepareTriage.mockReturnValueOnce(pending.promise);
  let switching!: Promise<boolean>;
  act(() => {
    switching = screen.current.switchEnvironment(repo.environmentId);
  });
  expect(screen.current.switchingToEnvironmentId).toBe(repo.environmentId);
  act(() => screen.current.setPrompt(`${original} more details`));
  await act(async () => {
    pending.resolve({ _tag: "Success", value: { prompt: prepared } });
    expect(await switching).toBe(true);
  });
  expect(screen.current.selectedProject).toEqual(repo);
  expect(screen.current.prompt).toBe(`${prepared} more details`);
  expect(mocks.prepareTriage).toHaveBeenLastCalledWith(repo.environmentId);
  expect(mocks.openScratch).not.toHaveBeenCalled();

  const returning = Promise.withResolvers<{ _tag: "Success"; value: { prompt: string } }>();
  mocks.prepareTriage.mockReturnValueOnce(returning.promise);
  act(() => {
    switching = screen.current.switchEnvironment(scratch.environmentId);
  });
  expect(screen.current.switchingToEnvironmentId).toBe(scratch.environmentId);
  act(() => screen.current.setSubmitting(true));
  await act(async () => {
    returning.resolve({ _tag: "Success", value: { prompt: original } });
    expect(await switching).toBe(false);
  });
  expect(screen.current.selectedProject).toEqual(repo);
  expect(screen.current.prompt).toBe(`${prepared} more details`);
});

it("invalidates an in-flight switchEnvironment on setProject and aborts draft operations across environments", async () => {
  using screen = setup();
  const scratchA: EnvironmentProject = { ...project("one", "scratch-a"), isScratch: true };
  const regularA = project("one", "repo");
  const regularC = project("three", "repo");
  mocks.projects.mockReturnValue([scratchA, regularA, regularC]);
  const openB = Promise.withResolvers<{ _tag: "Success"; value: EnvironmentProject }>();
  mocks.openScratch.mockReturnValue(openB.promise);

  await screen.render(true, scratchA);
  const draftKey = screen.current.draftKey!;
  const op = startComposerDraftOperation(draftKey);
  try {
    let switchB!: Promise<boolean>;
    await act(async () => {
      switchB = screen.current.switchEnvironment(EnvironmentId.make("two"));
    });
    expect(screen.current.switchingToEnvironmentId).toBe(EnvironmentId.make("two"));

    act(() => screen.current.setProject(regularA));
    expect(screen.current.selectedProject).toEqual(regularA);
    expect(screen.current.switchingToEnvironmentId).toBeNull();
    expect(op.signal.aborted).toBe(false);

    act(() => screen.current.selectEnvironment(regularC.environmentId));
    expect(screen.current.selectedProject).toEqual(regularC);
    expect(op.signal.aborted).toBe(true);

    await act(async () => {
      openB.resolve({
        _tag: "Success",
        value: { ...project("two", "scratch-b"), isScratch: true },
      });
      expect(await switchB).toBe(false);
    });
    expect(screen.current.selectedProject).toEqual(regularC);
  } finally {
    op.finish();
  }
});

it("resolves a route-bound scratch draft even when Bot is the sole resident of the scratch container", async () => {
  const scratch: EnvironmentProject = { ...project("one", "scratch-1"), isScratch: true };
  const standaloneBot = {
    ...project("one", "bot-only"),
    workspaceRoot: "/tmp/.t3/bot",
  };
  const regular = project("one", "repo");
  const botThreads = [
    {
      environmentId: scratch.environmentId,
      id: ThreadId.make("bot:thread-1"),
      projectId: scratch.id,
      archivedAt: null,
    },
    {
      environmentId: standaloneBot.environmentId,
      id: ThreadId.make("bot:thread-2"),
      projectId: standaloneBot.id,
      archivedAt: null,
    },
  ];
  const configs = new Map([
    [
      scratch.environmentId,
      {
        settings: { ...DEFAULT_SERVER_SETTINGS, botThreadId: ThreadId.make("bot:thread-1") },
        scratchWorkspaceRoot: scratch.workspaceRoot,
      },
    ],
  ]);

  {
    using screen = setup();
    mocks.projects.mockReturnValue([regular, scratch, standaloneBot]);
    mocks.threads.mockReturnValue(botThreads);
    mocks.serverConfigs.mockReturnValue(configs);

    const scratchDraftId = mocks.createDraft({
      environmentId: scratch.environmentId,
      projectId: scratch.id,
    });
    await screen.render(true, undefined, scratchDraftId);
    expect(screen.current.unopenableRouteDraft).toBeNull();
    expect(screen.current.selectedProject).toEqual(scratch);
    expect(screen.current.isScratchDraft).toBe(true);
  }

  {
    using screen = setup();
    mocks.projects.mockReturnValue([regular, scratch, standaloneBot]);
    mocks.threads.mockReturnValue(botThreads);
    mocks.serverConfigs.mockReturnValue(configs);

    const botDraftId = mocks.createDraft({
      environmentId: standaloneBot.environmentId,
      projectId: standaloneBot.id,
    });
    await screen.render(true, undefined, botDraftId);
    expect(screen.current.unopenableRouteDraft).toEqual({
      draftId: botDraftId,
      kind: "pickProject",
    });
  }

  {
    using screen = setup();
    const unhydratedScratch: EnvironmentProject = {
      ...project("one", "scratch-offline"),
      title: "No project",
      workspaceRoot: "/tmp/.t3/scratch",
    };
    mocks.projects.mockReturnValue([regular, unhydratedScratch, standaloneBot]);
    mocks.threads.mockReturnValue([
      {
        environmentId: unhydratedScratch.environmentId,
        id: ThreadId.make("bot:thread-offline"),
        projectId: unhydratedScratch.id,
        archivedAt: null,
      },
    ]);
    mocks.serverConfigs.mockReturnValue(new Map());

    const offlineScratchDraftId = mocks.createDraft({
      environmentId: unhydratedScratch.environmentId,
      projectId: unhydratedScratch.id,
    });
    await screen.render(true, undefined, offlineScratchDraftId);
    expect(screen.current.unopenableRouteDraft).toBeNull();
    expect(screen.current.selectedProject).toEqual(unhydratedScratch);
  }
});

it("never defaults to, resolves a stamped draft onto, or allows selecting an internal Bot project", async () => {
  using screen = setup();
  const internalBot: EnvironmentProject = {
    ...project("one", "bot-internal"),
    title: "Bot",
    workspaceRoot: "/Users/dev/.t3/userdata/bot",
  };
  const regular = project("one", "repo");
  // Even if an accidental ordinary thread once landed in `.t3/userdata/bot`, it must stay excluded.
  mocks.projects.mockReturnValue([internalBot, regular]);
  mocks.threads.mockReturnValue([
    {
      environmentId: internalBot.environmentId,
      id: ThreadId.make("thread-accidental"),
      projectId: internalBot.id,
      archivedAt: null,
    },
    {
      environmentId: internalBot.environmentId,
      id: ThreadId.make("bot:router-1"),
      projectId: internalBot.id,
      archivedAt: null,
    },
  ]);
  mocks.serverConfigs.mockReturnValue(
    new Map([
      [
        internalBot.environmentId,
        {
          settings: { ...DEFAULT_SERVER_SETTINGS, botThreadId: ThreadId.make("bot:router-1") },
          scratchWorkspaceRoot: "/Users/dev/.t3/userdata/scratch",
        },
      ],
    ]),
  );

  // Attempting to select the internal Bot project on mount is rejected and never leaks into selectedProject.
  await screen.render(true, internalBot);
  expect(screen.current.projects.map((candidate) => candidate.id)).toEqual([regular.id]);
  expect(screen.current.selectedProject).toEqual(regular);

  // A live draft whose stamp is forced to the internal Bot project does not resolve stampedProject to Bot.
  act(() =>
    mocks.retargetDraft(screen.current.draftKey, {
      environmentId: internalBot.environmentId,
      projectId: internalBot.id,
    }),
  );
  await screen.render(true);
  expect(screen.current.selectedProject).toEqual(regular);

  // Calling setProject with the internal Bot project is ignored.
  act(() => screen.current.setProject(internalBot));
  expect(screen.current.selectedProject).toEqual(regular);
});

it("lists and switches multi-repo tasks across machines by reusing or composing tagrepo workspaces with retry idempotency", async () => {
  using screen = setup();
  const envA = EnvironmentId.make("gm3pro");
  const envB = EnvironmentId.make("gm5pro");
  const envC = EnvironmentId.make("gm7pro");
  const makeRepo = (slug: string, rootPath: string) => {
    const [owner = "org", name = slug] = slug.split("/");
    return {
      canonicalKey: `github.com/${owner}/${name}`,
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: `https://github.com/${owner}/${name}.git`,
      },
      displayName: `${owner}/${name}`,
      provider: SourceControlProviderKind.make("github"),
      owner,
      name,
      rootPath,
    };
  };
  const aApi: EnvironmentProject = {
    ...project(envA, "a-api"),
    workspaceRoot: "/a/api",
    repositoryIdentity: makeRepo("org/api", "/a/api"),
  };
  const aDocs: EnvironmentProject = {
    ...project(envA, "a-docs"),
    workspaceRoot: "/a/docs",
    repositoryIdentity: makeRepo("org/docs", "/a/docs"),
  };
  const aGroup: EnvironmentProject = {
    ...project(envA, "a-group"),
    workspaceRoot: "/a/.t3/workspaces/g1",
    workspaceConfig: {
      version: 1,
      roots: [
        {
          id: WorkspaceRootId.make("r1"),
          alias: "api",
          sourcePath: "/a/api",
          description: "",
          defaultSelected: true,
          accessIntent: "write",
        },
        {
          id: WorkspaceRootId.make("r2"),
          alias: "docs",
          sourcePath: "/a/docs",
          description: "",
          defaultSelected: true,
          accessIntent: "read_only",
        },
      ],
    },
  };
  const bApi: EnvironmentProject = {
    ...project(envB, "b-api"),
    workspaceRoot: "/b/api",
    repositoryIdentity: makeRepo("org/api", "/b/api"),
  };
  const bDocs: EnvironmentProject = {
    ...project(envB, "b-docs"),
    workspaceRoot: "/b/docs",
    repositoryIdentity: makeRepo("org/docs", "/b/docs"),
  };
  const cApi: EnvironmentProject = {
    ...project(envC, "c-api"),
    workspaceRoot: "/c/api",
    repositoryIdentity: makeRepo("org/api", "/c/api"),
  };
  const cDocs: EnvironmentProject = {
    ...project(envC, "c-docs"),
    workspaceRoot: "/c/docs",
    repositoryIdentity: makeRepo("org/docs", "/c/docs"),
  };
  const cGroup: EnvironmentProject = {
    ...project(envC, "c-group"),
    workspaceRoot: "/c/.t3/workspaces/g3",
    workspaceConfig: {
      version: 1,
      roots: [
        {
          id: WorkspaceRootId.make("r3"),
          alias: "api",
          sourcePath: "/c/api",
          description: "",
          defaultSelected: true,
          accessIntent: "write",
        },
        {
          id: WorkspaceRootId.make("r4"),
          alias: "docs",
          sourcePath: "/c/docs",
          description: "",
          defaultSelected: true,
          accessIntent: "read_only",
        },
      ],
    },
  };

  mocks.projects.mockReturnValue([aApi, aDocs, aGroup, bApi, bDocs, cApi, cDocs, cGroup]);
  mocks.savedConnections.mockReturnValue({
    [envA]: { environmentId: envA, environmentLabel: "GM3Pro" },
    [envB]: { environmentId: envB, environmentLabel: "GM5pro" },
    [envC]: { environmentId: envC, environmentLabel: "GM7pro" },
  });
  mocks.connectedEnvironments.mockReturnValue([
    { environmentId: envA, environmentLabel: "GM3Pro", isPinned: false },
    { environmentId: envB, environmentLabel: "GM5pro", isPinned: false },
    { environmentId: envC, environmentLabel: "GM7pro", isPinned: false },
  ]);
  mocks.environmentsWithScope.mockReturnValue(new Set([envA, envB, envC]));
  const multiRepoConfig = {
    settings: DEFAULT_SERVER_SETTINGS,
    environment: { capabilities: { multiRepositoryWorkspaces: true, repositoryTags: true } },
  };
  mocks.serverConfigs.mockReturnValue(
    new Map([
      [envA, multiRepoConfig],
      [envB, multiRepoConfig],
      [envC, multiRepoConfig],
    ]),
  );

  await screen.render(true, aGroup);
  expect(screen.current.environments.map((env) => env.environmentId)).toEqual([envA, envB, envC]);

  const playbook = (machine: string) => `[triage-playbook.md](/${machine}/triage-playbook.md)`;
  act(() => screen.current.setPrompt(playbook("a")));
  mocks.prepareTriage.mockResolvedValueOnce({ _tag: "Failure", cause: Cause.fail(new Error()) });
  await act(async () => {
    expect(await screen.current.switchEnvironment(envB)).toBe(false);
  });
  expect(mocks.createProject).not.toHaveBeenCalled();
  expect(screen.current.selectedProject).toEqual(aGroup);
  mocks.prepareTriage.mockImplementation(async (id) => ({
    _tag: "Success",
    value: { prompt: playbook(id === envB ? "b" : "c") },
  }));

  // First attempt to compose on envB fails; second attempt reuses the same projectId/commandId.
  const bCreated: EnvironmentProject = {
    ...project(envB, "b-created"),
    workspaceRoot: "/b/.t3/workspaces/g2",
    workspaceConfig: {
      version: 1,
      roots: [
        {
          id: WorkspaceRootId.make("r5"),
          alias: "api",
          sourcePath: "/b/api",
          description: "",
          defaultSelected: true,
          accessIntent: "write",
        },
        {
          id: WorkspaceRootId.make("r6"),
          alias: "docs",
          sourcePath: "/b/docs",
          description: "",
          defaultSelected: true,
          accessIntent: "read_only",
        },
      ],
    },
  };
  mocks.createProject.mockResolvedValueOnce({
    _tag: "Failure",
    cause: Cause.fail(new Error("timeout")),
  });
  await act(async () => {
    expect(await screen.current.switchEnvironment(envB)).toBe(false);
  });
  expect(screen.current.switchingToEnvironmentId).toBeNull();

  expect(screen.current.prompt).toBe(playbook("a"));
  mocks.createProject.mockResolvedValueOnce({ _tag: "Success", value: { id: bCreated.id } });
  mocks.waitForProject.mockResolvedValueOnce(bCreated);
  await act(async () => {
    expect(await screen.current.switchEnvironment(envB)).toBe(true);
  });
  expect(mocks.createProject).toHaveBeenCalledTimes(2);
  const firstInput = mocks.createProject.mock.calls[0]?.[0]?.input;
  const secondInput = mocks.createProject.mock.calls[1]?.[0]?.input;
  expect(secondInput.projectId).toBe(firstInput.projectId);
  expect(secondInput.commandId).toBe(firstInput.commandId);
  expect(
    secondInput.workspaceConfig.roots.map((root: { accessIntent: string }) => root.accessIntent),
  ).toEqual(["write", "read_only"]);
  expect(mocks.retargetDraft).toHaveBeenLastCalledWith(
    screen.current.draftKey,
    { environmentId: envB, projectId: bCreated.id },
    undefined,
  );

  expect(screen.current.prompt).toBe(playbook("b"));
  // Switching to envC reuses cGroup directly without calling createProject again.
  mocks.projects.mockReturnValue([aApi, aDocs, aGroup, bApi, bDocs, bCreated, cApi, cDocs, cGroup]);
  await screen.render(true);
  await act(async () => {
    expect(await screen.current.switchEnvironment(envC)).toBe(true);
  });
  expect(mocks.createProject).toHaveBeenCalledTimes(2);
  expect(screen.current.selectedProject?.id).toBe(cGroup.id);
  expect(screen.current.prompt).toBe(playbook("c"));
});

it("surfaces other connected environments without the selected project and switches to their project or scratch workspace", async () => {
  using screen = setup();
  const gm3 = EnvironmentId.make("gm3pro");
  const gm5 = EnvironmentId.make("gm5pro");
  const cloudIde = EnvironmentId.make("cloud-ide");
  const emptyCloud = EnvironmentId.make("empty-cloud");
  const disabledEnv = EnvironmentId.make("disabled-env");
  const makeRepo = (slug: string, rootPath: string) => {
    const [owner = "org", name = slug] = slug.split("/");
    return {
      canonicalKey: `github.com/${owner}/${name}`,
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: `https://github.com/${owner}/${name}.git`,
      },
      displayName: `${owner}/${name}`,
      provider: SourceControlProviderKind.make("github"),
      owner,
      name,
      rootPath,
    };
  };
  const gm3T3: EnvironmentProject = {
    ...project(gm3, "gm3-t3"),
    title: "T3code",
    workspaceRoot: "/gm3/t3code",
    repositoryIdentity: makeRepo("uiliugang/t3code", "/gm3/t3code"),
  };
  const gm5T3: EnvironmentProject = {
    ...project(gm5, "gm5-t3"),
    title: "T3code",
    workspaceRoot: "/gm5/t3code",
    repositoryIdentity: makeRepo("uiliugang/t3code", "/gm5/t3code"),
  };
  const cloudScratch: EnvironmentProject = {
    ...project(cloudIde, "cloud-scratch"),
    title: "No project",
    workspaceRoot: "/root/.t3/scratch",
    isScratch: true,
  };
  const cloudRepo: EnvironmentProject = {
    ...project(cloudIde, "cloud-beidou"),
    title: "beidou-dcim",
    workspaceRoot: "/root/beidou-dcim",
    repositoryIdentity: makeRepo("sa/beidou-dcim", "/root/beidou-dcim"),
  };
  const emptyCloudScratch: EnvironmentProject = {
    ...project(emptyCloud, "empty-scratch"),
    title: "No project",
    workspaceRoot: "/empty/.t3/scratch",
    isScratch: true,
  };

  mocks.projects.mockReturnValue([gm3T3, gm5T3, cloudScratch, cloudRepo]);
  mocks.savedConnections.mockReturnValue({
    [gm3]: { environmentId: gm3, environmentLabel: "GM3Pro" },
    [gm5]: { environmentId: gm5, environmentLabel: "GM5pro" },
    [cloudIde]: { environmentId: cloudIde, environmentLabel: "Cloud IDE" },
    [emptyCloud]: { environmentId: emptyCloud, environmentLabel: "Empty Cloud" },
    [disabledEnv]: { environmentId: disabledEnv, environmentLabel: "Disabled" },
  });
  mocks.connectedEnvironments.mockReturnValue([
    {
      environmentId: gm3,
      environmentLabel: "GM3Pro",
      isEnabled: true,
      isPinned: true,
      connectionState: "connected",
    },
    {
      environmentId: gm5,
      environmentLabel: "GM5pro",
      isEnabled: true,
      isPinned: true,
      connectionState: "connected",
    },
    {
      environmentId: cloudIde,
      environmentLabel: "Cloud IDE",
      isEnabled: true,
      isPinned: false,
      connectionState: "connected",
    },
    {
      environmentId: emptyCloud,
      environmentLabel: "Empty Cloud",
      isEnabled: true,
      isPinned: false,
      connectionState: "connected",
    },
    {
      environmentId: disabledEnv,
      environmentLabel: "Disabled",
      isEnabled: false,
      isPinned: false,
      connectionState: "available",
    },
  ]);
  mocks.serverConfigs.mockReturnValue(
    new Map([
      [
        cloudIde,
        {
          settings: DEFAULT_SERVER_SETTINGS,
          scratchWorkspaceRoot: "/root/.t3/scratch",
          environment: { capabilities: { repositoryTags: true } },
        },
      ],
      [
        emptyCloud,
        {
          settings: DEFAULT_SERVER_SETTINGS,
          scratchWorkspaceRoot: "/empty/.t3/scratch",
          environment: { capabilities: { repositoryTags: true } },
        },
      ],
    ]),
  );
  mocks.openScratch.mockImplementation(async () => {
    mocks.projects.mockReturnValue([gm3T3, gm5T3, cloudScratch, cloudRepo, emptyCloudScratch]);
    return { _tag: "Success", value: emptyCloudScratch };
  });

  await screen.render(true, gm5T3);
  expect(screen.current.environments.map((env) => env.environmentId)).toEqual([gm3, gm5]);
  expect(screen.current.otherConnectedEnvironments.map((env) => env.environmentId)).toEqual([
    cloudIde,
    emptyCloud,
  ]);

  // Switching to an environment without T3code selects its non-scratch project and drops the old repo's base branch.
  act(() => {
    screen.current.setWorkspaceMode("worktree");
    screen.current.selectBranch({
      name: "t3code-feature",
      current: false,
      isDefault: false,
      worktreePath: null,
    });
  });
  await act(async () => {
    expect(await screen.current.switchEnvironment(cloudIde)).toBe(true);
  });
  expect(screen.current.selectedProject?.id).toBe(cloudRepo.id);
  expect(screen.snapshot(screen.current.draftKey).workspaceSelection).toBeUndefined();

  // Switching to a connected environment with no projects yet falls back to opening its scratch workspace.
  await act(async () => {
    expect(await screen.current.switchEnvironment(emptyCloud)).toBe(true);
  });
  expect(mocks.openScratch).toHaveBeenCalledWith({ environmentId: emptyCloud, input: {} });
  expect(screen.current.selectedProject?.id).toBe(emptyCloudScratch.id);
});
