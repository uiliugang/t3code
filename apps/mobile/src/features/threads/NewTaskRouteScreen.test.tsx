import type { ReactNode } from "react";
import { act } from "react";
import * as React from "react";
import { createRoot } from "react-dom/client";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  pastedSecretReference,
  pastedSecretReferenceFiles,
} from "@t3tools/client-runtime/secret-request";
import { EnvironmentId, IsoDateTime, ProjectId, TagId, WorkspaceRootId } from "@t3tools/contracts";
import { EMPTY_REPOSITORY_USAGE } from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  deriveMergedTagRegistry,
  type MergedTagRegistry,
} from "@t3tools/client-runtime/state/tags";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { retargetSavedNewTaskDraft } from "../../state/use-composer-drafts";

const environmentId = EnvironmentId.make("env-1");

function project(id: string, workspaceRoot: string): EnvironmentProject {
  return {
    environmentId,
    id: ProjectId.make(id),
    title: id,
    workspaceRoot,
    repositoryIdentity: null,
    defaultModelSelection: null,
    defaultThreadEnvMode: "worktree",
    scripts: [],
    createdAt: "2026-10-26T00:00:00Z",
    updatedAt: "2026-10-26T00:00:00Z",
  };
}

const regular = project("app", "/repo/app");
const scratch = project("scratch", "/scratch");

const harness = vi.hoisted(() => ({
  platform: process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios",
  projects: undefined as readonly EnvironmentProject[] | undefined,
  projectScopes: undefined as
    | ReadonlyArray<{
        key: string;
        title: string;
        representative: EnvironmentProject;
        projects: readonly EnvironmentProject[];
        projectRefs: readonly [];
        pinned: boolean;
        archived: boolean;
      }>
    | undefined,
  selectedEnvironmentId: undefined as EnvironmentId | undefined,
  draftKey: "new-task:live" as string | null,
  isScratchDraft: false,
  hasSecuredKeys: false,
  isImportingContext: false,
  routeDraft: {
    text: "",
    attachments: [] as const,
    project: undefined as
      | { readonly environmentId: EnvironmentId; readonly projectId: ProjectId }
      | undefined,
  },
  multiRepositoryWorkspaces: false,
  repositoryTags: true,
  canOperate: true,
  serverConfigs: undefined as Map<EnvironmentId, Record<string, unknown>> | undefined,
  tagRegistry: undefined as MergedTagRegistry | undefined,
  readNewThreadProject: vi.fn((project: EnvironmentProject) => project),
  setProject: vi.fn().mockReturnValue(true),
  prepareTriageMove: vi.fn(),
  setComposerDraftInitialScratchTagIds: vi.fn(),
  openScratch: vi.fn(),
  createProject: vi.fn(),
  waitForProject: vi.fn(),
  selectDetail: vi.fn(),
  navigation: {
    goBack: vi.fn(),
    getState: () => ({
      routeNames: ["Thread", "NewTaskProject"],
      index: 1,
      routes: [{ name: "Thread", params: { draft: {} } }, { name: "NewTaskProject" }],
    }),
    getParent: () => undefined,
    canGoBack: () => true,
    dispatch: vi.fn(),
    navigate: vi.fn(),
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: harness.platform },
  Keyboard: { dismiss: vi.fn() },
  BackHandler: { addEventListener: () => ({ remove: vi.fn() }) },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: (props: {
    accessibilityLabel: string;
    accessibilityRole?: string;
    accessibilityState?: { checked?: boolean };
    disabled?: boolean;
    onPress: () => void;
    children?: ReactNode;
  }) => (
    <button
      aria-label={props.accessibilityLabel}
      role={props.accessibilityRole}
      aria-checked={props.accessibilityState?.checked}
      disabled={props.disabled}
      onClick={props.onPress}
    >
      {props.children}
    </button>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: (name: string) => ({ type: "PUSH", name }) },
  useFocusEffect: (effect: () => () => void) => React.useEffect(effect, [effect]),
  useIsFocused: () => true,
  useNavigation: () => harness.navigation,
}));
vi.mock("../../components/ui/NavigationRow", () => ({
  NavigationRow: (props: { title: string; disabled?: boolean; onPress?: () => void }) => (
    <button aria-label={props.title} disabled={props.disabled === true} onClick={props.onPress}>
      {props.title}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Button", () => ({
  Button: (props: {
    label: string;
    disabled?: boolean;
    loading?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={props.disabled || props.loading} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("../../components/ui/SearchField", () => ({
  SearchField: (props: { accessibilityLabel: string; onChangeText: (value: string) => void }) => (
    <input
      aria-label={props.accessibilityLabel}
      onInput={(event) => props.onChangeText(event.currentTarget.value)}
    />
  ),
}));
vi.mock("../../lib/uuid", () => ({
  uuidv4: vi.fn().mockReturnValueOnce("group-project").mockReturnValue("group-command"),
}));
vi.mock("../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ProjectFavicon", () => ({ ProjectFavicon: () => null }));
vi.mock("../../lib/useUiTranslation", () => ({ useUiTranslation: () => (text: string) => text }));
vi.mock("../../lib/useProjectPresentation", () => ({
  useProjectPresentation: () => ({
    capitalizeProjectNames: false,
    showRepositoryIcons: false,
  }),
}));
vi.mock("../connection/environmentStatusText", () => ({ runtimeConnectionErrorText: () => null }));
vi.mock("../../state/entities", () => ({
  useProjects: () => harness.projects ?? [regular, scratch],
  useRepositoryUsage: () => EMPTY_REPOSITORY_USAGE,
  useServerConfigs: () =>
    harness.serverConfigs ??
    new Map(
      [environmentId, secondEnvironmentId].map((id) => [
        id,
        {
          scratchWorkspaceRoot: "/scratch",
          environment: {
            capabilities: {
              multiRepositoryWorkspaces: harness.multiRepositoryWorkspaces,
              repositoryTags: harness.repositoryTags,
            },
          },
        },
      ]),
    ),
  waitForProject: harness.waitForProject,
}));
vi.mock("../../state/new-thread-project", () => ({
  readNewThreadProject: (project: EnvironmentProject) => harness.readNewThreadProject(project),
}));
vi.mock("../../state/tags", () => ({
  tagEnvironment: { updateTag: "updateTag" },
  useMergedTagRegistry: () =>
    harness.tagRegistry ?? {
      tags: [],
      allTags: [],
      tagsById: new Map(),
      activeTagsById: new Map(),
      repositoryTags: [],
      tagIdsByRepositoryKey: new Map(),
      repositoryKeysByTagId: new Map(),
      snapshot: { tags: [], repositoryTags: [] },
    },
  setPendingDraftScratchTagIds: vi.fn(),
}));
vi.mock("../../state/session", () => ({
  useEnvironmentsWithScope: () =>
    new Set(harness.canOperate ? [environmentId, secondEnvironmentId] : []),
  readEnvironmentScope: () => harness.canOperate,
}));
vi.mock("../../state/projects", () => ({
  projectEnvironment: { openScratch: "scratch", create: "create" },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) =>
    command === "create" ? harness.createProject : harness.openScratch,
}));
vi.mock("../../state/use-composer-drafts", () => ({
  createNewTaskDraft: vi.fn(() => "new-task:created"),
  retargetSavedNewTaskDraft: vi.fn(),
  waitForComposerDraftsLoaded: () => Promise.resolve(),
  getComposerDraftSnapshot: () => harness.routeDraft,
  setComposerDraftInitialScratchTagIds: (...args: unknown[]) =>
    harness.setComposerDraftInitialScratchTagIds(...args),
  useDraftEnvironmentLock: (key: string | null) => pickerDraftLock(key),
  getLockedDraftEnvironmentId: (key: string) => pickerDraftLock(key).lockedEnvironmentId,
}));

function pickerDraftLock(key: string | null) {
  const hasSecuredKeys =
    key !== null && pastedSecretReferenceFiles(harness.routeDraft.text).length > 0;
  const isImportingContext = key !== null && harness.isImportingContext;
  return {
    hasSecuredKeys,
    isImportingContext,
    lockedEnvironmentId:
      hasSecuredKeys || isImportingContext
        ? (harness.routeDraft.project?.environmentId ?? null)
        : null,
  };
}

vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteConnectionStatus: () => ({
    connectedEnvironments: [
      { environmentId, environmentLabel: "Local", connectionState: "connected" },
      {
        environmentId: secondEnvironmentId,
        environmentLabel: "Remote",
        connectionState: "connected",
      },
    ],
  }),
}));
vi.mock("../../state/workspace", () => ({
  useWorkspaceState: () => ({ state: { hasReadyEnvironment: true } }),
}));
vi.mock("../sharing/IncomingShareProvider", () => ({
  useIncomingShare: () => ({ getShare: () => null, releaseShareReservation: vi.fn() }),
}));
vi.mock("../layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => harness.selectDetail,
}));
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- adding the ../../state/tags mock puts this legacy mocked harness one call over its maxOccurrences cap.
vi.mock("./new-task-flow-provider", () => ({
  useNewTaskFlow: () => ({
    projectScopes: harness.projectScopes ?? [
      {
        key: "app",
        title: "app",
        representative: regular,
        projects: [regular],
        projectRefs: [],
        pinned: false,
        archived: false,
      },
    ],
    selectedEnvironmentId: harness.selectedEnvironmentId ?? environmentId,
    draftKey: harness.draftKey,
    isScratchDraft: harness.isScratchDraft,
    hasSecuredKeys: harness.hasSecuredKeys,
    setProject: harness.setProject,
    prepareTriageMove: harness.prepareTriageMove,
  }),
}));

beforeEach(() => {
  harness.draftKey = "new-task:live";
  harness.readNewThreadProject.mockReset().mockImplementation((p: EnvironmentProject) => p);
});

import { NewTaskRouteScreen } from "./NewTaskRouteScreen";

const secondEnvironmentId = EnvironmentId.make("env-2");
const api = project("api", "/repo/api");
const combinedProject = {
  ...project("existing-workspace", regular.workspaceRoot),
  workspaceConfig: {
    version: 1,
    primaryRootId: WorkspaceRootId.make("app"),
    roots: [regular, api].map(({ id, workspaceRoot }) => ({
      id: WorkspaceRootId.make(id),
      alias: id,
      sourcePath: workspaceRoot,
      description: "",
      accessIntent: "write" as const,
      defaultSelected: true,
    })),
  },
};

it("keeps the project picked while No project was still opening", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const opening = Promise.withResolvers<unknown>();
  harness.openScratch.mockReturnValue(opening.promise);

  const container = document.createElement("div");
  const root = createRoot(container);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  act(() => root.render(<NewTaskRouteScreen route={{ params: undefined } as never} />));
  const row = (label: string) => container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;

  act(() => row("No project").click());
  await act(async () => row("app").click());
  await act(async () => opening.resolve({ _tag: "Success", value: scratch }));

  expect(harness.setProject.mock.calls).toEqual([[regular]]);
  expect(harness.navigation.goBack).toHaveBeenCalledTimes(1);

  harness.setProject.mockReturnValueOnce(false);
  await act(async () => row("app").click());
  expect(harness.navigation.goBack).toHaveBeenCalledTimes(1);
});

function renderWithSavedDraft() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const opening = Promise.withResolvers<unknown>();
  const retargeting = Promise.withResolvers<boolean>();
  harness.openScratch.mockReturnValue(opening.promise);
  vi.mocked(retargetSavedNewTaskDraft)
    .mockReset()
    .mockImplementation((_draftId, target) =>
      target.projectId === scratch.id ? retargeting.promise : Promise.resolve(true),
    );
  harness.selectDetail.mockClear();

  const container = document.createElement("div");
  const root = createRoot(container);
  const route = { params: { draftId: "existing-draft" } } as never;
  act(() => root.render(<NewTaskRouteScreen key="first" route={route} />));
  return {
    opening,
    retargeting,
    root,
    route,
    row: (label: string) => container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!,
    [Symbol.dispose]: () => act(() => root.unmount()),
  };
}

const appDraftSelection = [
  [
    {
      name: "Thread",
      params: { draft: { environmentId, projectId: regular.id, draftId: "existing-draft" } },
    },
  ],
];

it("keeps the picked project after backing out and reopening while No project is pending", async () => {
  using screen = renderWithSavedDraft();

  act(() => screen.row("No project").click());
  act(() => screen.root.render(null));
  act(() => screen.root.render(<NewTaskRouteScreen key="second" route={screen.route} />));
  await act(async () => screen.row("app").click());
  await act(async () => {
    screen.opening.resolve({ _tag: "Success", value: scratch });
    screen.retargeting.resolve(true);
  });

  expect(harness.selectDetail.mock.calls).toEqual(appDraftSelection);
});

it("cancels the No project draft retarget when another project is picked", async () => {
  using screen = renderWithSavedDraft();

  act(() => screen.row("No project").click());
  await act(async () => screen.opening.resolve({ _tag: "Success", value: scratch }));
  const scratchSignal = vi
    .mocked(retargetSavedNewTaskDraft)
    .mock.calls.find(([, target]) => target.projectId === scratch.id)?.[2];
  expect(scratchSignal?.aborted).toBe(false);
  await act(async () => screen.row("app").click());
  expect(scratchSignal?.aborted).toBe(true);
  await act(async () => screen.retargeting.resolve(true));

  expect(harness.selectDetail.mock.calls).toEqual(appDraftSelection);
});

it("waits for the chosen machine's triage session before moving live or recovered drafts", async () => {
  const remote = { ...regular, environmentId: secondEnvironmentId };
  harness.routeDraft = {
    text: "[triage-playbook.md](/local/triage-playbook.md)",
    attachments: [],
    project: { environmentId, projectId: regular.id },
  };
  using _cleanup = {
    [Symbol.dispose]() {
      harness.isImportingContext = false;
      harness.routeDraft = { text: "", attachments: [], project: undefined };
    },
  };
  harness.readNewThreadProject.mockReturnValue(remote);
  using screen = renderWithSavedDraft();
  const apply = vi.fn();
  const pending = Promise.withResolvers<() => void>();
  harness.prepareTriageMove.mockReturnValueOnce(pending.promise);
  await act(async () => screen.row("app").click());
  expect(harness.prepareTriageMove).toHaveBeenCalledWith(
    "existing-draft",
    secondEnvironmentId,
    expect.any(Function),
  );
  expect(retargetSavedNewTaskDraft).not.toHaveBeenCalled();
  await act(async () => pending.resolve(apply));
  expect(harness.selectDetail).toHaveBeenCalledWith({
    name: "Thread",
    params: {
      draft: {
        environmentId: secondEnvironmentId,
        projectId: regular.id,
        draftId: "existing-draft",
      },
    },
  });
  expect(apply).toHaveBeenCalledOnce();

  act(() => screen.root.render(<NewTaskRouteScreen route={{ params: undefined } as never} />));
  harness.setProject.mockClear();
  harness.navigation.goBack.mockClear();
  harness.prepareTriageMove.mockResolvedValueOnce(null);
  await act(async () => screen.row("app").click());
  expect(harness.setProject).not.toHaveBeenCalled();
  expect(harness.navigation.goBack).not.toHaveBeenCalled();

  const preparing = Promise.withResolvers<() => void>();
  harness.prepareTriageMove.mockReturnValueOnce(preparing.promise);
  act(() => screen.row("app").click());
  harness.isImportingContext = true;
  await act(async () => preparing.resolve(apply));
  expect(harness.setProject).not.toHaveBeenCalled();
  expect(harness.navigation.goBack).not.toHaveBeenCalled();
  expect(apply).toHaveBeenCalledOnce();
  harness.isImportingContext = false;

  const previous = Promise.withResolvers<() => void>();
  harness.prepareTriageMove.mockReturnValueOnce(previous.promise);
  act(() => screen.row("app").click());
  harness.readNewThreadProject.mockReturnValue(regular);
  await act(async () => screen.row("app").click());
  await act(async () => previous.resolve(apply));
  expect(harness.setProject.mock.calls).toEqual([[regular]]);
  expect(harness.navigation.goBack).toHaveBeenCalledOnce();
  expect(apply).toHaveBeenCalledOnce();
});

function renderProjectPicker(options?: {
  readonly projects?: readonly EnvironmentProject[];
  readonly multiRepositoryWorkspaces?: boolean;
  readonly canOperate?: boolean;
  readonly params?: { readonly incomingShareId: string };
}) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.projects = options?.projects ?? [regular, api, scratch];
  harness.multiRepositoryWorkspaces = options?.multiRepositoryWorkspaces ?? true;
  harness.canOperate = options?.canOperate ?? true;
  harness.createProject.mockReset();
  harness.waitForProject.mockReset();
  harness.setProject.mockClear();
  harness.navigation.goBack.mockClear();

  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<NewTaskRouteScreen route={{ params: options?.params } as never} />));
  const button = (label: string) =>
    Array.from(container.querySelectorAll("button")).find(
      (row) => row.getAttribute("aria-label") === label || row.textContent === label,
    );
  const checkbox = (prefix: string) =>
    Array.from(container.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')).find((row) =>
      row.getAttribute("aria-label")?.startsWith(prefix),
    );
  return {
    button,
    checkbox,
    search(value: string) {
      const input = container.querySelector("input")!;
      input.value = value;
      act(() => input.dispatchEvent(new Event("input", { bubbles: true })));
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      harness.projects = undefined;
      harness.multiRepositoryWorkspaces = false;
      harness.canOperate = true;
    },
  };
}

if (harness.platform === "android") {
  it("keeps selection across path search, locks to the first environment, and reuses an existing workspace", async () => {
    const remote = [
      { ...project("remote-app", "/remote/app"), environmentId: secondEnvironmentId },
      { ...project("remote-api", "/remote/api"), environmentId: secondEnvironmentId },
    ];
    using screen = renderProjectPicker({
      projects: [regular, api, combinedProject, scratch, ...remote],
    });

    act(() => screen.button("Select multiple projects")!.click());
    expect(screen.checkbox("remote-api")).toBeDefined();
    expect(screen.checkbox("scratch")).toBeUndefined();
    act(() => screen.checkbox("app")!.click());
    expect(screen.checkbox("app")?.getAttribute("aria-checked")).toBe("true");
    expect(screen.checkbox("remote-api")).toBeUndefined();
    screen.search("/repo/api");
    expect(screen.checkbox("app")).toBeUndefined();
    act(() => screen.checkbox("api")!.click());
    screen.search("");
    expect(screen.checkbox("app")?.getAttribute("aria-checked")).toBe("true");

    await act(async () => screen.button("Continue")!.click());
    expect(harness.setProject).toHaveBeenCalledWith(combinedProject);
    expect(harness.createProject).not.toHaveBeenCalled();
  });

  it("discards staged projects on cancel and creates only on confirmation with an idempotent retry", async () => {
    using screen = renderProjectPicker();
    const select = () => {
      act(() => screen.button("Select multiple projects")!.click());
      act(() => screen.checkbox("app")!.click());
      act(() => screen.checkbox("api")!.click());
    };
    select();
    act(() => screen.button("Cancel")!.click());
    expect(harness.createProject).not.toHaveBeenCalled();
    expect(harness.setProject).not.toHaveBeenCalled();

    const response = Promise.withResolvers<unknown>();
    const synchronized = Promise.withResolvers<EnvironmentProject>();
    harness.createProject
      .mockReturnValueOnce(response.promise)
      .mockResolvedValue({ _tag: "Success", value: { id: combinedProject.id } });
    harness.waitForProject.mockReturnValue(synchronized.promise);
    select();
    const confirm = () => screen.button("Create workspace and continue")!.click();
    act(() => {
      confirm();
      confirm();
    });
    expect(harness.createProject).toHaveBeenCalledTimes(1);
    await act(async () => response.reject(new Error("Connection lost")));
    expect(harness.setProject).not.toHaveBeenCalled();

    await act(async () => confirm());
    expect(harness.createProject).toHaveBeenCalledTimes(2);
    expect(harness.setProject).not.toHaveBeenCalled();
    expect(harness.createProject.mock.calls[1]).toEqual(harness.createProject.mock.calls[0]);
    expect(harness.createProject.mock.calls[0]?.[0]).toMatchObject({
      environmentId,
      input: {
        createWorkspaceRootIfMissing: false,
        workspaceRoot: "/repo/app",
        workspaceConfig: {
          roots: [{ sourcePath: "/repo/app" }, { sourcePath: "/repo/api" }],
        },
      },
    });
    await act(async () => synchronized.resolve(combinedProject));
    expect(harness.setProject).toHaveBeenCalledWith(combinedProject);
  });

  it.each([
    { multiRepositoryWorkspaces: false },
    { canOperate: false },
    { params: { incomingShareId: "incoming-share" } },
    { projects: [regular, { ...api, environmentId: secondEnvironmentId }] },
  ])("keeps the single-project shortcut when multi-select is unavailable (%o)", async (options) => {
    using screen = renderProjectPicker(options);
    expect(screen.button("Select multiple projects")).toBeUndefined();
    await act(async () => screen.button("app")!.click());
    expect(harness.setProject).toHaveBeenCalledWith(regular);
  });
} else {
  it("keeps the single-project picker on iOS", async () => {
    using screen = renderProjectPicker();
    expect(screen.button("Select multiple projects")).toBeUndefined();
    await act(async () => screen.button("app")!.click());
    expect(harness.setProject).toHaveBeenCalledWith(regular);
  });
}

it("locks project selection and scratch targets to the draft environment when saved secrets are present", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const remoteApp = { ...project("app", "/remote/app"), environmentId: secondEnvironmentId };
  const remoteOnly = {
    ...project("remote-only", "/remote/only"),
    environmentId: secondEnvironmentId,
  };
  harness.projects = [regular, scratch, remoteApp, remoteOnly];
  harness.projectScopes = [
    {
      key: "shared-app",
      title: "app",
      representative: remoteApp,
      projects: [remoteApp, regular],
      projectRefs: [],
      pinned: false,
      archived: false,
    },
    {
      key: "remote-only",
      title: "remote-only",
      representative: remoteOnly,
      projects: [remoteOnly],
      projectRefs: [],
      pinned: false,
      archived: false,
    },
  ];
  harness.selectedEnvironmentId = secondEnvironmentId;
  harness.routeDraft = {
    text: pastedSecretReference("API_KEY", `/state/secrets/files/${"a".repeat(32)}`),
    attachments: [],
    project: { environmentId, projectId: regular.id },
  };
  harness.setProject.mockClear();
  harness.openScratch.mockReset().mockResolvedValue({ _tag: "Success", value: scratch });
  harness.selectDetail.mockClear();

  const container = document.createElement("div");
  const root = createRoot(container);
  using _cleanup = {
    [Symbol.dispose]() {
      act(() => root.unmount());
      harness.projects = undefined;
      harness.projectScopes = undefined;
      harness.selectedEnvironmentId = undefined;
      harness.hasSecuredKeys = false;
      harness.routeDraft = { text: "", attachments: [], project: undefined };
    },
  };

  act(() =>
    root.render(<NewTaskRouteScreen route={{ params: { draftId: "secured-draft" } } as never} />),
  );
  expect(container.textContent).toContain(
    "Machine is locked while this draft contains saved secrets. Remove them to switch machines.",
  );
  expect(container.querySelector('[aria-label="remote-only"]')).toBeNull();
  expect(container.querySelector('[aria-label="app"]')).not.toBeNull();

  await act(async () => container.querySelector<HTMLElement>('[aria-label="No project"]')!.click());
  expect(harness.openScratch).toHaveBeenCalledWith({ environmentId, input: {} });

  // Also locks a live draft thread route when flow.hasSecuredKeys is true.
  harness.routeDraft = { text: "", attachments: [], project: undefined };
  harness.selectedEnvironmentId = environmentId;
  harness.hasSecuredKeys = true;
  harness.readNewThreadProject.mockReturnValue(remoteOnly);
  act(() => root.render(<NewTaskRouteScreen route={{ params: undefined } as never} />));
  expect(container.textContent).toContain(
    "Machine is locked while this draft contains saved secrets. Remove them to switch machines.",
  );
  expect(container.querySelector('[aria-label="remote-only"]')).toBeNull();
  await act(async () => container.querySelector<HTMLElement>('[aria-label="app"]')!.click());
  expect(harness.readNewThreadProject).not.toHaveBeenCalled();
  expect(harness.setProject).toHaveBeenCalledWith(regular);
});

it("drops archived members on the locked machine from cross-machine groups and keeps draft stamp locking", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const archivedLocal = {
    ...project("archived-local", "/repo/archived-local"),
    archivedAt: "2026-10-26T00:00:00Z",
  };
  const openRemote = {
    ...project("archived-local", "/remote/archived-local"),
    environmentId: secondEnvironmentId,
  };
  const openLocalCopy = {
    ...project("mixed-open", "/repo/mixed-open"),
    title: "mixed",
  };
  const archivedLocalCopy = {
    ...project("mixed-archived", "/repo/mixed-archived"),
    title: "mixed",
    archivedAt: "2026-10-26T00:00:00Z",
  };
  harness.projects = [
    regular,
    scratch,
    archivedLocal,
    openRemote,
    openLocalCopy,
    archivedLocalCopy,
  ];
  harness.projectScopes = [
    {
      key: "archived-on-locked",
      title: "archived-local",
      representative: openRemote,
      projects: [openRemote, archivedLocal],
      projectRefs: [],
      pinned: false,
      archived: false,
    },
    {
      key: "mixed-on-locked",
      title: "mixed",
      representative: archivedLocalCopy,
      projects: [archivedLocalCopy, openLocalCopy],
      projectRefs: [],
      pinned: false,
      archived: false,
    },
  ];
  // selectedEnvironmentId falls back to another machine while the live draft still stamps environmentId.
  harness.selectedEnvironmentId = secondEnvironmentId;
  harness.hasSecuredKeys = true;
  harness.routeDraft = {
    text: pastedSecretReference("API_KEY", `/state/secrets/files/${"b".repeat(32)}`),
    attachments: [],
    project: { environmentId, projectId: regular.id },
  };
  harness.setProject.mockClear();

  const container = document.createElement("div");
  const root = createRoot(container);
  using _cleanup = {
    [Symbol.dispose]() {
      act(() => root.unmount());
      harness.projects = undefined;
      harness.projectScopes = undefined;
      harness.selectedEnvironmentId = undefined;
      harness.hasSecuredKeys = false;
      harness.routeDraft = { text: "", attachments: [], project: undefined };
    },
  };

  act(() => root.render(<NewTaskRouteScreen route={{ params: undefined } as never} />));
  expect(container.querySelector('[aria-label="archived-local"]')).toBeNull();
  expect(container.querySelector('[aria-label="mixed"]')).not.toBeNull();
  expect(container.textContent).not.toContain("2 workspaces");

  await act(async () => container.querySelector<HTMLElement>('[aria-label="mixed"]')!.click());
  expect(harness.setProject).toHaveBeenCalledWith(openLocalCopy);
});

it("filters repositories by tag chips, follows route/merge changes, handles empty tags, and gates on repositoryTags capability", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const tagBeidou = TagId.make("11111111-1111-4111-8111-111111111111");
  const tagT3 = TagId.make("22222222-2222-4222-8222-222222222222");
  const tagEmpty = TagId.make("33333333-3333-4333-8333-333333333333");
  const now = IsoDateTime.make("2026-12-25T00:00:00.000Z");
  const beidouRepo = project("beidou-fe", "/repo/beidou-fe");
  const t3Repo = project("t3code", "/repo/t3code");

  harness.projects = [beidouRepo, t3Repo, scratch];
  harness.projectScopes = [
    {
      key: "scope-beidou",
      title: "beidou-fe",
      representative: beidouRepo,
      projects: [beidouRepo],
      projectRefs: [],
      pinned: false,
      archived: false,
    },
    {
      key: "scope-t3",
      title: "t3code",
      representative: t3Repo,
      projects: [t3Repo],
      projectRefs: [],
      pinned: false,
      archived: false,
    },
  ];
  harness.draftKey = null;
  harness.repositoryTags = true;
  harness.tagRegistry = deriveMergedTagRegistry([
    {
      tags: [
        {
          id: tagBeidou,
          name: "Beidou",
          normalizedName: "beidou",
          color: "blue",
          sortOrder: 0,
          pinnedAt: null,
          createdAt: now,
          updatedAt: now,
          updatedByEnvironmentId: environmentId,
          deletedAt: null,
          mergedIntoTagId: null,
        },
        {
          id: tagT3,
          name: "T3code",
          normalizedName: "t3code",
          color: "emerald",
          sortOrder: 1,
          pinnedAt: null,
          createdAt: now,
          updatedAt: now,
          updatedByEnvironmentId: environmentId,
          deletedAt: null,
          mergedIntoTagId: null,
        },
        {
          id: tagEmpty,
          name: "EmptyTag",
          normalizedName: "emptytag",
          color: "amber",
          sortOrder: 2,
          pinnedAt: null,
          createdAt: now,
          updatedAt: now,
          updatedByEnvironmentId: environmentId,
          deletedAt: null,
          mergedIntoTagId: null,
        },
      ],
      repositoryTags: [
        {
          repositoryKey: `folder:${environmentId}:/repo/beidou-fe`,
          tagId: tagBeidou,
          updatedAt: now,
          updatedByEnvironmentId: environmentId,
          deletedAt: null,
        },
        {
          repositoryKey: `folder:${environmentId}:/repo/t3code`,
          tagId: tagT3,
          updatedAt: now,
          updatedByEnvironmentId: environmentId,
          deletedAt: null,
        },
      ],
    },
  ]);
  harness.setProject.mockClear();
  harness.openScratch.mockReset().mockResolvedValue({ _tag: "Success", value: scratch });

  const container = document.createElement("div");
  const root = createRoot(container);
  using _cleanup = {
    [Symbol.dispose]() {
      act(() => root.unmount());
      harness.projects = undefined;
      harness.projectScopes = undefined;
      harness.tagRegistry = undefined;
      harness.draftKey = "new-task:live";
      harness.isScratchDraft = false;
      harness.repositoryTags = true;
    },
  };

  // 1. Fresh live draft (draftKey: null) selecting #Beidou -> No project passes initialScratchTagIds to setProject.
  act(() => root.render(<NewTaskRouteScreen route={{ params: undefined } as never} />));
  expect(container.querySelector('[aria-label="beidou-fe"]')).not.toBeNull();
  expect(container.querySelector('[aria-label="t3code"]')).not.toBeNull();

  const findChip = (label: string) =>
    Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === label,
    );
  const beidouChip = findChip("Beidou");
  if (!beidouChip) throw new Error("Expected Beidou tag filter chip to render");
  await act(async () => beidouChip.click());

  expect(container.querySelector('[aria-label="beidou-fe"]')).not.toBeNull();
  expect(container.querySelector('[aria-label="t3code"]')).toBeNull();

  await act(async () => container.querySelector<HTMLElement>('[aria-label="No project"]')!.click());
  expect(harness.setProject).toHaveBeenCalledWith(scratch, {
    initialScratchTagIds: [tagBeidou],
  });

  // 2. Empty tag filter renders tag-specific empty state instead of "No projects found".
  const emptyChip = findChip("EmptyTag");
  if (!emptyChip) throw new Error("Expected EmptyTag chip");
  await act(async () => emptyChip.click());
  expect(container.textContent).toContain("No repositories in #EmptyTag.");
  expect(container.textContent).not.toContain("No projects found");

  // 3. Updating route param initialTagFilter A -> B on the mounted screen switches effective filter to B.
  act(() =>
    root.render(
      <NewTaskRouteScreen route={{ params: { initialTagFilter: tagBeidou } } as never} />,
    ),
  );
  expect(container.querySelector('[aria-label="beidou-fe"]')).not.toBeNull();
  expect(container.querySelector('[aria-label="t3code"]')).toBeNull();

  act(() =>
    root.render(<NewTaskRouteScreen route={{ params: { initialTagFilter: tagT3 } } as never} />),
  );
  expect(container.querySelector('[aria-label="t3code"]')).not.toBeNull();
  expect(container.querySelector('[aria-label="beidou-fe"]')).toBeNull();

  // 4. Merging active tag T3 -> Beidou via duplicate normalizedName while mounted redirects filter to Beidou.
  const later = IsoDateTime.make("2026-12-25T01:00:00.000Z");
  harness.tagRegistry = deriveMergedTagRegistry([
    {
      tags: [
        {
          id: tagBeidou,
          name: "Beidou",
          normalizedName: "beidou",
          color: "blue",
          sortOrder: 0,
          pinnedAt: null,
          createdAt: now,
          updatedAt: now,
          updatedByEnvironmentId: environmentId,
          deletedAt: null,
          mergedIntoTagId: null,
        },
        {
          id: tagT3,
          name: "Beidou",
          normalizedName: "beidou",
          color: "emerald",
          sortOrder: 1,
          pinnedAt: null,
          createdAt: later,
          updatedAt: later,
          updatedByEnvironmentId: environmentId,
          deletedAt: null,
          mergedIntoTagId: null,
        },
      ],
      repositoryTags: [
        {
          repositoryKey: `folder:${environmentId}:/repo/beidou-fe`,
          tagId: tagBeidou,
          updatedAt: now,
          updatedByEnvironmentId: environmentId,
          deletedAt: null,
        },
      ],
    },
  ]);
  act(() =>
    root.render(<NewTaskRouteScreen route={{ params: { initialTagFilter: tagT3 } } as never} />),
  );
  expect(container.querySelector('[aria-label="beidou-fe"]')).not.toBeNull();
  expect(container.querySelector('[aria-label="t3code"]')).toBeNull();

  // 5. Environment without repositoryTags capability disables tagged scratch creation without passing a tag clear override.
  harness.repositoryTags = false;
  harness.setProject.mockClear();
  act(() =>
    root.render(
      <NewTaskRouteScreen route={{ params: { initialTagFilter: tagBeidou } } as never} />,
    ),
  );
  await act(async () => container.querySelector<HTMLElement>('[aria-label="No project"]')!.click());
  expect(harness.setProject).toHaveBeenCalledWith(scratch);

  // 6. Empty repository catalog with an active tag renders only one scratch action (not duplicate row + button).
  harness.repositoryTags = true;
  harness.projects = [scratch];
  harness.projectScopes = [];
  act(() =>
    root.render(
      <NewTaskRouteScreen route={{ params: { initialTagFilter: tagBeidou } } as never} />,
    ),
  );
  expect(container.querySelectorAll('[aria-label="No project"]')).toHaveLength(1);
  expect(container.textContent).not.toContain("Start without a project");

  // 7. Existing scratch draft falling back to another tag-capable machine without an active filter passes keepScratchTags: true.
  harness.isScratchDraft = true;
  harness.projects = [beidouRepo, scratch];
  harness.projectScopes = [
    {
      key: "scope-beidou",
      title: "beidou-fe",
      representative: beidouRepo,
      projects: [beidouRepo],
      projectRefs: [],
      pinned: false,
      archived: false,
    },
  ];
  harness.setProject.mockClear();
  act(() => root.render(<NewTaskRouteScreen route={{ params: undefined } as never} />));
  await act(async () => container.querySelector<HTMLElement>('[aria-label="No project"]')!.click());
  expect(harness.setProject).toHaveBeenCalledWith(scratch, { keepScratchTags: true });

  // 8. Unloaded empty tag registry with an initialTagFilter still exposes "Show all repositories" so the user is never stuck.
  harness.tagRegistry = deriveMergedTagRegistry([]);
  act(() =>
    root.render(
      <NewTaskRouteScreen route={{ params: { initialTagFilter: tagBeidou } } as never} />,
    ),
  );
  expect(container.querySelector('[aria-label="beidou-fe"]')).toBeNull();
  const showAllBtn = container.querySelector<HTMLElement>('[aria-label="Show all repositories"]');
  if (!showAllBtn) throw new Error("Expected Show all repositories button while registry is empty");
  await act(async () => showAllBtn.click());
  expect(container.querySelector('[aria-label="beidou-fe"]')).not.toBeNull();

  // 9. Saved scratch draft recovered to a tag-capable scratch destination preserves its saved tags.
  vi.mocked(retargetSavedNewTaskDraft).mockReset().mockResolvedValue(true);
  harness.repositoryTags = true;
  act(() =>
    root.render(<NewTaskRouteScreen route={{ params: { draftId: "saved-scratch-1" } } as never} />),
  );
  await act(async () => container.querySelector<HTMLElement>('[aria-label="No project"]')!.click());
  expect(retargetSavedNewTaskDraft).toHaveBeenCalledWith(
    "saved-scratch-1",
    { environmentId: scratch.environmentId, projectId: scratch.id },
    expect.any(AbortSignal),
    { keepScratchTags: true },
  );

  // 10. Grouped checkouts only derive tags from the eligible selected checkout (not remote/archived copies).
  const remoteEnvId = EnvironmentId.make("env-remote-only");
  const tagDocs = TagId.make("tag-docs");
  const remoteCopyWithTrackedDocs: EnvironmentProject = {
    ...beidouRepo,
    environmentId: remoteEnvId,
    id: ProjectId.make("project-beidou-remote"),
    trackedFolders: [{ name: "docs", path: "/remote/docs" }],
  };
  const archivedLocalCopyWithTrackedDocs: EnvironmentProject = {
    ...beidouRepo,
    id: ProjectId.make("project-beidou-archived"),
    archivedAt: now,
    trackedFolders: [{ name: "docs", path: "/local/docs" }],
  };
  harness.projects = [beidouRepo, remoteCopyWithTrackedDocs, archivedLocalCopyWithTrackedDocs];
  harness.projectScopes = [
    {
      key: "scope-beidou-grouped",
      title: "beidou-fe",
      representative: beidouRepo,
      projects: [beidouRepo, remoteCopyWithTrackedDocs, archivedLocalCopyWithTrackedDocs],
      projectRefs: [],
      pinned: false,
      archived: false,
    },
  ];
  harness.tagRegistry = deriveMergedTagRegistry([
    {
      tags: [
        {
          id: tagDocs,
          name: "Docs",
          normalizedName: "docs",
          color: "amber",
          sortOrder: 0,
          pinnedAt: null,
          createdAt: now,
          updatedAt: now,
          updatedByEnvironmentId: environmentId,
          deletedAt: null,
          mergedIntoTagId: null,
        },
      ],
      repositoryTags: [
        {
          repositoryKey: `folder:${remoteEnvId}:/remote/docs`,
          tagId: tagDocs,
          updatedAt: now,
          updatedByEnvironmentId: remoteEnvId,
          deletedAt: null,
        },
        {
          repositoryKey: `folder:${environmentId}:/local/docs`,
          tagId: tagDocs,
          updatedAt: now,
          updatedByEnvironmentId: environmentId,
          deletedAt: null,
        },
      ],
    },
  ]);
  act(() =>
    root.render(<NewTaskRouteScreen route={{ params: { initialTagFilter: tagDocs } } as never} />),
  );
  expect(container.querySelector('[aria-label="beidou-fe"]')).toBeNull();

  // 11. When the preferred machine lacks a ready provider and another copy has one, row tags
  // resolve from the provider-ready checkout instead of the unready copy's tracked folders.
  const unreadyLocalWithDocs: EnvironmentProject = {
    ...beidouRepo,
    trackedFolders: [{ name: "docs", path: "/local/docs" }],
  };
  const readySecondWithoutDocs: EnvironmentProject = {
    ...beidouRepo,
    environmentId: secondEnvironmentId,
    id: ProjectId.make("project-beidou-ready-second"),
  };
  harness.projects = [unreadyLocalWithDocs, readySecondWithoutDocs];
  harness.projectScopes = [
    {
      key: "scope-beidou-provider-fallback",
      title: "beidou-fe",
      representative: unreadyLocalWithDocs,
      projects: [unreadyLocalWithDocs, readySecondWithoutDocs],
      projectRefs: [],
      pinned: false,
      archived: false,
    },
  ];
  harness.serverConfigs = new Map([
    [
      environmentId,
      {
        scratchWorkspaceRoot: "/scratch",
        providers: [],
        environment: {
          capabilities: { multiRepositoryWorkspaces: true, repositoryTags: true },
        },
      },
    ],
    [
      secondEnvironmentId,
      {
        scratchWorkspaceRoot: "/scratch",
        providers: [
          {
            instanceId: "codex",
            driver: "codex",
            enabled: true,
            installed: true,
            status: "ready",
            availability: "available",
            auth: { status: "authenticated" },
            version: "1.0.0",
            models: [],
          },
        ],
        environment: {
          capabilities: { multiRepositoryWorkspaces: true, repositoryTags: true },
        },
      },
    ],
  ]);
  act(() =>
    root.render(<NewTaskRouteScreen route={{ params: { initialTagFilter: tagDocs } } as never} />),
  );
  expect(container.querySelector('[aria-label="beidou-fe"]')).toBeNull();
  harness.serverConfigs = undefined;

  // 12. With more than 3 tags, the mobile filter row collapses overflow behind "+N",
  // expands on tap, and promotes a chosen overflow tag when collapsing back.
  const tagFront = TagId.make("tag-front");
  const tagOverflowA = TagId.make("tag-overflow-a");
  const tagOverflowB = TagId.make("tag-overflow-b");
  harness.projects = [beidouRepo, t3Repo, scratch];
  harness.projectScopes = [
    {
      key: "scope-beidou",
      title: "beidou-fe",
      representative: beidouRepo,
      projects: [beidouRepo],
      projectRefs: [],
      pinned: false,
      archived: false,
    },
    {
      key: "scope-t3",
      title: "t3code",
      representative: t3Repo,
      projects: [t3Repo],
      projectRefs: [],
      pinned: false,
      archived: false,
    },
  ];
  harness.tagRegistry = deriveMergedTagRegistry([
    {
      tags: (
        [
          { id: tagBeidou, name: "Beidou", normalizedName: "beidou", color: "blue", sortOrder: 0 },
          { id: tagT3, name: "T3code", normalizedName: "t3code", color: "emerald", sortOrder: 1 },
          {
            id: tagFront,
            name: "Frontend",
            normalizedName: "frontend",
            color: "violet",
            sortOrder: 2,
          },
          {
            id: tagOverflowA,
            name: "OverflowA",
            normalizedName: "overflowa",
            color: "amber",
            sortOrder: 3,
          },
          {
            id: tagOverflowB,
            name: "OverflowB",
            normalizedName: "overflowb",
            color: "rose",
            sortOrder: 4,
          },
        ] as const
      ).map((tag) => ({
        ...tag,
        pinnedAt: null,
        createdAt: now,
        updatedAt: now,
        updatedByEnvironmentId: environmentId,
        deletedAt: null,
        mergedIntoTagId: null,
      })),
      repositoryTags: [
        {
          repositoryKey: `folder:${environmentId}:/repo/beidou-fe`,
          tagId: tagBeidou,
          updatedAt: now,
          updatedByEnvironmentId: environmentId,
          deletedAt: null,
        },
        {
          repositoryKey: `folder:${environmentId}:/repo/beidou-fe`,
          tagId: tagFront,
          updatedAt: now,
          updatedByEnvironmentId: environmentId,
          deletedAt: null,
        },
        {
          repositoryKey: `folder:${environmentId}:/repo/t3code`,
          tagId: tagFront,
          updatedAt: now,
          updatedByEnvironmentId: environmentId,
          deletedAt: null,
        },
      ],
    },
  ]);
  act(() => root.render(<NewTaskRouteScreen route={{ params: undefined } as never} />));
  expect(findChip("OverflowB")).toBeUndefined();
  const moreToggle = container.querySelector<HTMLElement>('[aria-label="More tags"]');
  if (!moreToggle) throw new Error("Expected mobile +N overflow tag toggle");
  expect(moreToggle.textContent?.trim()).toBe("+2");
  await act(async () => moreToggle.click());
  const overflowChip = findChip("OverflowB");
  if (!overflowChip) throw new Error("Expected OverflowB after expanding");
  await act(async () => overflowChip.click());
  expect(findChip("OverflowB")).not.toBeUndefined();
  expect(container.querySelector('[aria-label="More tags"]')?.textContent?.trim()).toBe("+2");

  // Opening with expandTags: true reveals overflow tags immediately.
  act(() => root.render(<NewTaskRouteScreen route={{ params: { expandTags: true } } as never} />));
  expect(findChip("OverflowA")).not.toBeUndefined();
  expect(findChip("OverflowB")).not.toBeUndefined();
  expect(container.querySelector('[aria-label="Show less"]')).not.toBeNull();
});
