import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { chooseLoadBalancedEnvironment } from "@t3tools/client-runtime/load-balancing";
import * as Option from "effect/Option";
import type { VcsListRefsInput, VcsRef } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import type { EnvironmentPresentation } from "../../state/environments";
import type { ProjectReadFileResult, ServerProvider } from "@t3tools/contracts";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { createModelSelection } from "@t3tools/shared/model";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import {
  AgentId,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  TagId,
  ThreadId,
} from "@t3tools/contracts";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { expect, it, vi } from "vite-plus/test";

import { makeServerConfig } from "../../../test/fakeEnvironment";
import { act, fakeTimers, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useLogicalProjectEnvironments } from "../../hooks/useLogicalProjectEnvironments";
import {
  buildDirectProviderQuotaState,
  useDraftAgentRoute,
  useQuotaNowMs,
} from "./useDraftAgentRoute";
import { useDraftEnvironmentRouting } from "./useDraftEnvironmentRouting";
import { resolveAgentRoute } from "@t3tools/shared/agentRouting";
import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { draftFanoutSelectionsAtom } from "./chatViewSend";

const resources = vi.hoisted(() => ({
  projects: [] as EnvironmentProject[],
  environments: new Map<EnvironmentId, EnvironmentPresentation>(),
  refs: [] as VcsRef[],
  refsEnvironment: "machine-b",
  beforeRefs: vi.fn<() => Promise<void>>(),
  projectListeners: new Set<(projects: readonly EnvironmentProject[]) => void>(),
  getProjectFileQueryAtom:
    vi.fn<
      (
        environmentId: EnvironmentId,
        root: string,
      ) => Atom.Atom<AsyncResult.AsyncResult<ProjectReadFileResult, never>>
    >(),
  refreshSelection: vi.fn<(ids: readonly EnvironmentId[]) => Promise<EnvironmentId | null>>(),
  openScratchProject: vi.fn<(environmentId: EnvironmentId) => Promise<EnvironmentProject | null>>(),
  links: new Map<EnvironmentId, ReadonlyMap<EnvironmentId, string>>(),
  agentTestEnvironments: null as EnvironmentPresentation[] | null,
  agentTestProvidersByEnv: null as Map<EnvironmentId, readonly ServerProvider[]> | null,
}));
// The machines each environment links to, as the composer's send guard reads them.
vi.mock(import("../../state/peerLinks"), async (original) => ({
  ...(await original()),
  useLinkedEnvironments: (environmentId: EnvironmentId | null) =>
    (environmentId && resources.links.get(environmentId)) || new Map(),
}));
vi.mock("../../hooks/useLoadBalancedEnvironment", () => ({
  useLoadBalancedEnvironment: (
    ids: readonly EnvironmentId[],
    weights: Readonly<Record<string, number>>,
  ) => ({
    pending: false,
    failed: false,
    environmentId: chooseLoadBalancedEnvironment(
      ids.map((environmentId) => ({
        environmentId,
        weight: weights[environmentId] ?? 50,
        resources: {
          sampledAt: 100_000,
          cpuUtilization: 0.2,
          cpuCount: 8,
          availableMemoryBytes: 8000,
          totalMemoryBytes: 16000,
        },
      })),
      100_000,
    ),
    refresh: () => {},
    refreshSelection: resources.refreshSelection,
  }),
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => resources.projects,
  readProjects: () => resources.projects,
  subscribeProjects: (listener: (projects: readonly EnvironmentProject[]) => void) => {
    resources.projectListeners.add(listener);
    return () => resources.projectListeners.delete(listener);
  },
  readThreadShells: () => [],
  readProject: (ref: { environmentId: EnvironmentId; projectId: ProjectId }) =>
    resources.projects.find(
      (project) => project.environmentId === ref.environmentId && project.id === ref.projectId,
    ) ?? null,
}));
vi.mock("../../hooks/useScratchProject", () => ({
  useScratchProject: () => ({ openScratchProject: resources.openScratchProject }),
}));
vi.mock(import("../../state/environments"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    readEnvironment: (environmentId: EnvironmentId) =>
      resources.environments.get(environmentId) ?? null,
    useEnvironments: () => {
      const real = actual.useEnvironments();
      if (resources.agentTestEnvironments === null) return real;
      const environments = resources.agentTestEnvironments;
      return {
        isReady: true,
        environments,
        presentationById: new Map(environments.map((env) => [env.environmentId, env])),
      };
    },
    useEnvironmentProviders: () => {
      const real = actual.useEnvironmentProviders();
      return resources.agentTestProvidersByEnv ?? real;
    },
  };
});

vi.mock(import("../../state/vcs"), async (original) => {
  const { vcsEnvironment } = await original();
  const Effect = await import("effect/Effect");
  return {
    vcsEnvironment: {
      ...vcsEnvironment,
      readRefs: {
        ...vcsEnvironment.readRefs,
        run: (
          _registry,
          {
            environmentId,
            input,
          }: {
            environmentId: EnvironmentId;
            input: VcsListRefsInput;
          },
        ) =>
          Effect.promise(async () => {
            await resources.beforeRefs();
            const refs =
              environmentId === resources.refsEnvironment
                ? resources.refs.filter((ref) => {
                    if (
                      !input.includeMatchingRemoteRefs &&
                      ref.isRemote &&
                      resources.refs.some(
                        (local) => !local.isRemote && ref.name === `origin/${local.name}`,
                      )
                    )
                      return false;
                    return !input.query || ref.name.includes(input.query);
                  })
                : [];
            return {
              refs,
              isRepo: true,
              hasPrimaryRemote: false,
              nextCursor: null,
              totalCount: refs.length,
            };
          }),
      },
    },
  };
});
vi.mock(import("../files/projectFilesQueryState"), async (original) => ({
  ...(await original()),
  getProjectFileQueryAtom: resources.getProjectFileQueryAtom,
}));

function projectFileResult(contents: string) {
  return AsyncResult.success<ProjectReadFileResult>({
    relativePath: "t3.json",
    byteLength: new TextEncoder().encode(contents).byteLength,
    contents,
    truncated: false,
  });
}

function projectFileAtom(contents: string) {
  return Atom.make(projectFileResult(contents));
}

function holdProjectFile() {
  const pending = Atom.make<AsyncResult.AsyncResult<ProjectReadFileResult, never>>(
    AsyncResult.initial(),
  );
  resources.getProjectFileQueryAtom.mockReturnValue(pending);
  return (contents: string) => appAtomRegistry.set(pending, projectFileResult(contents));
}

function setup() {
  resources.refreshSelection.mockReset();
  resources.getProjectFileQueryAtom.mockReset().mockReturnValue(projectFileAtom("{}"));
  resources.refs = [];
  resources.refsEnvironment = "machine-b";
  resources.beforeRefs.mockReset().mockResolvedValue(undefined);
  resources.projects = [];
  resources.projectListeners.clear();
  resources.links.clear();
  resources.agentTestEnvironments = null;
  resources.agentTestProvidersByEnv = null;
  const a = EnvironmentId.make("machine-a");
  const b = EnvironmentId.make("machine-b");
  const draftId = DraftId.make("fresh-routing-draft");
  const projectId = ProjectId.make("project");
  const store = useComposerDraftStore.getState();
  store.clearDraftThread(draftId);
  store.setProjectDraftThreadId(scopeProjectRef(a, projectId), draftId, {
    environmentSelection: "auto",
    loadBalancedEnvironmentId: a,
  });
  store.setPrompt(draftId, "Keep this prompt");
  const provider: ServerProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    availability: "available",
    version: null,
    checkedAt: "2026-11-10T01:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
  // These cases exercise t3.json. The fork defaults the server to worktrees unless it inherits.
  const defaultConfig = makeServerConfig([provider]);
  const serverConfig = {
    ...defaultConfig,
    settings: {
      ...defaultConfig.settings,
      defaultThreadEnvMode: null,
      defaultModelSelection: null,
    },
  };
  resources.environments = new Map(
    [a, b].map((id): [EnvironmentId, EnvironmentPresentation] => [
      id,
      {
        environmentId: id,
        label: id,
        displayUrl: null,
        relayManaged: false,
        pinned: false,
        entry: {
          target: new PrimaryConnectionTarget({
            environmentId: id,
            label: id,
            httpBaseUrl: "http://localhost:3000",
            wsBaseUrl: "ws://localhost:3000",
          }),
          profile: Option.none(),
          enabled: true,
        },
        connection: { phase: "connected", error: null, traceId: null },
        refusedRouteIds: [],
        serverConfig,
      },
    ]),
  );
  const input: Parameters<typeof useDraftEnvironmentRouting>[0] = {
    draftId,
    draftThread: store.getDraftSession(draftId),
    envLocked: false,
    automaticEnvironment: true,
    logicalProjectEnvironments: [a, b].map((environmentId) => ({
      environmentId,
      projectId,
      label: environmentId,
      isPrimary: environmentId === a,
      machine: "desktop",
    })),
    environmentById: resources.environments,
    providersByEnvironment: new Map([a, b].map((id) => [id, [provider]])),
    loadBalancingSettings: { loadBalancingWeights: {} },
    referencedThreadContexts: [],
    activeProviderInstanceId: provider.instanceId,
    selectedProvider: provider.driver,
    composerHasAttachments: false,
    activeProjectKey: "project",
    activeProjectIsScratch: false,
    projectGroupingSettings: DEFAULT_UNIFIED_SETTINGS,
    sendInFlightRef: { current: false },
  };
  resources.refreshSelection.mockImplementation(async (ids) => (ids.includes(b) ? b : null));
  return { a, b, draftId, input, store };
}

function withOfflineMachine(
  input: Parameters<typeof useDraftEnvironmentRouting>[0],
  id: EnvironmentId,
) {
  const environmentById = new Map(input.environmentById);
  const machine = environmentById.get(id)!;
  environmentById.set(id, { ...machine, connection: { ...machine.connection, phase: "offline" } });
  return { ...input, environmentById };
}

it("moves an automatic draft off the preferred machine when it goes offline", async () => {
  const { a, b, draftId, input, store } = setup();
  const preferred = { ...input, loadBalancingSettings: { loadBalancingWeights: { [a]: 100 } } };
  await using screen = await render(<Harness input={preferred} />);
  expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
  await screen.rerender(<Harness input={withOfflineMachine(preferred, a)} />);
  expect(store.getDraftSession(draftId)).toMatchObject({
    environmentId: b,
    environmentSelection: "auto",
    loadBalancedEnvironmentId: b,
  });
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");
});

interface HarnessProps {
  input: Parameters<typeof useDraftEnvironmentRouting>[0];
  onPrepared?: (ready: "changed" | boolean | null) => void;
}

function Harness(props: HarnessProps) {
  return (
    <AppAtomRegistryProvider>
      <RoutingProbe {...props} />
    </AppAtomRegistryProvider>
  );
}

function RoutingProbe({ input, onPrepared }: HarnessProps) {
  const routing = useDraftEnvironmentRouting(input);
  const draft = useComposerDraftStore((state) => state.getDraftSession(input.draftId!));
  const selections = useAtomValue(
    draftFanoutSelectionsAtom(
      scopedThreadKey(scopeThreadRef(draft!.environmentId, draft!.threadId)),
    ),
  );
  return (
    <>
      <output>
        {selections?.map((selection) => selection.model).join(", ") ?? "single model"}
      </output>
      {input.logicalProjectEnvironments.map(({ environmentId }) => (
        <button
          key={environmentId}
          onClick={() => routing.onEnvironmentChangeStable(environmentId)}
        >
          Switch to {environmentId}
        </button>
      ))}
      <span>{draft?.environmentId}</span>
      <button onClick={routing.onAutoEnvironmentStable}>Auto balance</button>
      <button
        disabled={routing.isEnvironmentChanging}
        onClick={async () => {
          const ready = await routing.refreshBeforeSend();
          onPrepared?.(ready);
        }}
      >
        Send
      </button>
    </>
  );
}

it("refreshes a stored automatic choice before sending an unsent draft", async () => {
  const { a, b, draftId, input, store } = fanoutSetup();
  resources.refs = [{ name: "main", current: true, isDefault: true, worktreePath: null }];
  const selections = ["model-a", "model-b"].map((model) =>
    createModelSelection(ProviderInstanceId.make("codex"), model),
  );
  const threadId = input.draftThread!.threadId;
  const destinationSelections = draftFanoutSelectionsAtom(
    scopedThreadKey(scopeThreadRef(b, threadId)),
  );
  appAtomRegistry.set(destinationSelections, null);
  appAtomRegistry.set(
    draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(a, threadId))),
    selections,
  );
  store.setDraftThreadContext(draftId, {
    branch: "main",
    envMode: "worktree",
    workspaceExplicit: true,
    environmentSelection: "auto",
    loadBalancedEnvironmentId: a,
  });
  await using screen = await render(
    <Harness input={{ ...input, draftThread: store.getDraftSession(draftId) }} />,
  );
  await expect.element(screen.getByText(a)).toBeInTheDocument();
  await screen.getByRole("button", { name: "Send" }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  expect(resources.refreshSelection).toHaveBeenCalledWith([a, b]);
  expect(store.getDraftSession(draftId)).toMatchObject({
    loadBalancedEnvironmentId: b,
    branch: "main",
    envMode: "worktree",
  });
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");
  expect(appAtomRegistry.get(destinationSelections)).toEqual(selections);
});

it.each(["manual", "attachments", "promoted"] as const)(
  "keeps the machine for %s drafts",
  async (kind) => {
    const { a, draftId, input, store } = setup();
    if (kind === "manual") store.setDraftThreadContext(draftId, { environmentSelection: "manual" });
    const guardedInput = {
      ...input,
      automaticEnvironment: kind !== "manual",
      composerHasAttachments: kind === "attachments",
      draftThread:
        kind === "promoted"
          ? {
              ...input.draftThread!,
              promotedTo: { environmentId: a, threadId: input.draftThread!.threadId },
            }
          : input.draftThread,
    };
    await using screen = await render(<Harness input={withOfflineMachine(guardedInput, a)} />);
    await screen.getByRole("button", { name: "Send" }).click();
    expect(resources.refreshSelection).not.toHaveBeenCalled();
    expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
  },
);

it("routes to a machine that reads the other attached threads through a link", async () => {
  const { a, b, draftId, input, store } = setup();
  resources.links.set(a, new Map([[b, "machine-b"]]));
  resources.refreshSelection.mockImplementation(async (ids) => ids[0] ?? null);
  const onPrepared = vi.fn<(ready: "changed" | boolean | null) => void>();
  const attached = {
    ...input,
    referencedThreadContexts: [
      threadContextRecord(scopeThreadRef(a, ThreadId.make("thread-on-a")), "On A"),
      threadContextRecord(scopeThreadRef(b, ThreadId.make("thread-on-b")), "On B"),
    ],
  };
  await using screen = await render(<Harness input={attached} onPrepared={onPrepared} />);
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(onPrepared).toHaveBeenCalled());
  expect(resources.refreshSelection).toHaveBeenCalledWith([a]);
  expect(onPrepared).toHaveBeenCalledWith(true);
  expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
});

function fanoutSetup() {
  const routing = setup();
  const { a, b, draftId, input, store } = routing;
  resources.projects = [a, b].map((environmentId) => ({
    environmentId,
    id: input.draftThread!.projectId,
    title: "Project",
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-11-10T01:00:00.000Z",
    updatedAt: "2026-11-10T01:00:00.000Z",
  }));
  const threadId = input.draftThread!.threadId;
  const selectionsOn = (environmentId: EnvironmentId) =>
    draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(environmentId, threadId)));
  const models = (...names: string[]) =>
    names.map((model) => createModelSelection(ProviderInstanceId.make("codex"), model));
  appAtomRegistry.set(selectionsOn(b), null);
  appAtomRegistry.set(selectionsOn(a), models("gpt-6.1-sol", "gpt-6.1-luna"));
  store.setDraftThreadContext(draftId, {
    environmentSelection: "manual",
    loadBalancedEnvironmentId: null,
    branch: "main",
    envMode: "worktree",
  });
  return { ...routing, selectionsOn, models };
}

it.each([
  { envMode: "local", branch: "source-only", readable: true, expected: "remote-base" },
  { envMode: "local", branch: "shared", readable: true, expected: "shared" },
  { envMode: "local", branch: "shared", readable: false, expected: null },
  { envMode: "worktree", branch: "shared", readable: false, expected: "shared" },
] as const)(
  "sends a $envMode draft on $branch to a machine with branches readable: $readable on base $expected",
  async ({ envMode, branch, readable, expected }) => {
    const { a, b, draftId, input, store } = fanoutSetup();
    store.setDraftThreadContext(draftId, {
      envMode,
      branch,
      environmentSelection: "auto",
      loadBalancedEnvironmentId: a,
    });
    if (readable)
      resources.refs = [
        { name: "remote-base", current: true, isDefault: true, worktreePath: null },
        { name: "shared", current: false, isDefault: false, worktreePath: null },
        { name: "release", current: false, isDefault: false, worktreePath: null },
        {
          name: "origin/release",
          isRemote: true,
          current: false,
          isDefault: false,
          worktreePath: null,
        },
      ];
    const resolveFile = holdProjectFile();
    const onPrepared = vi.fn();
    await using screen = await render(
      <Harness
        input={{ ...input, draftThread: store.getDraftSession(draftId) }}
        onPrepared={onPrepared}
      />,
    );

    await screen.getByRole("button", { name: "Send" }).click();
    await vi.waitFor(() => expect(resources.getProjectFileQueryAtom).toHaveBeenCalled());
    expect(onPrepared).not.toHaveBeenCalled();
    await act(async () => resolveFile('{"defaultThreadEnvMode":"worktree"}'));
    await vi.waitFor(() => expect(onPrepared).toHaveBeenCalledWith(true));
    expect(store.getDraftSession(draftId)).toMatchObject({
      environmentId: b,
      envMode: "worktree",
      branch: expected,
    });
  },
);

it("keeps the selected models when the draft switches machine by hand", async () => {
  const { a, b, draftId, input, store, selectionsOn, models } = fanoutSetup();
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await expect.element(screen.getByText("gpt-6.1-sol, gpt-6.1-luna")).toBeInTheDocument();
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  await expect.element(screen.getByText("gpt-6.1-sol, gpt-6.1-luna")).toBeInTheDocument();
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");

  // Changes made on the new machine come back with the draft.
  await act(async () => appAtomRegistry.set(selectionsOn(b), models("gpt-6.1-sol")));
  await screen.getByRole("button", { name: `Switch to ${a}` }).click();
  await expect.element(screen.getByText(a)).toBeInTheDocument();
  await expect.element(screen.getByText("gpt-6.1-sol", { exact: true })).toBeInTheDocument();
});

it.each([
  { name: "takes the destination default", explicit: false, remoteDefault: true, model: "luna" },
  { name: "keeps a model the user picked", explicit: true, remoteDefault: true, model: "sol" },
])("$name when the draft switches machine by hand", async ({ explicit, remoteDefault, model }) => {
  const { b, draftId, input, store } = fanoutSetup();
  const codex = ProviderInstanceId.make("codex");
  resources.projects = resources.projects.map((project) =>
    project.environmentId === b && remoteDefault
      ? { ...project, defaultModelSelection: createModelSelection(codex, "luna") }
      : project,
  );
  store.setStickyModelSelection(createModelSelection(codex, "sol"));
  store.setModelSelection(draftId, createModelSelection(codex, "sol"), { explicit });
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  const draft = store.getComposerDraft(draftId);
  expect(draft?.activeProvider).toBe(codex);
  expect(draft?.modelSelectionByProvider[codex]?.model).toBe(model);
  expect(draft?.modelSelectionExplicit === true).toBe(explicit);
});

it("takes the destination's default workspace when the draft switches machine by hand", async () => {
  const { b, draftId, input, store } = fanoutSetup();
  resources.projects = resources.projects.map((project) =>
    project.environmentId === b
      ? { ...project, defaultThreadEnvMode: "worktree" as const }
      : project,
  );
  // The source's own default, never picked by the user.
  store.setDraftThreadContext(draftId, { envMode: "local", startFromOrigin: false });
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  expect(store.getDraftSession(draftId)?.envMode).toBe("worktree");
});

it("keeps a workspace the user picked when the draft switches machine by hand", async () => {
  const { b, draftId, input, store } = fanoutSetup();
  resources.projects = resources.projects.map((project) =>
    project.environmentId === b
      ? { ...project, defaultThreadEnvMode: "worktree" as const }
      : project,
  );
  // Picked by hand, even though it is also the source's default.
  store.setDraftThreadContext(draftId, {
    envMode: "local",
    startFromOrigin: false,
    workspaceExplicit: true,
  });
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  expect(store.getDraftSession(draftId)?.envMode).toBe("local");
});

it("keeps a remote base the user picked when the draft switches machine by hand", async () => {
  const { b, draftId, input, store } = fanoutSetup();
  resources.refs = [
    { name: "main", current: true, isDefault: true, worktreePath: null },
    {
      name: "origin/release/next",
      isRemote: true,
      current: false,
      isDefault: false,
      worktreePath: null,
    },
  ];
  // New worktree picked by hand, so the destination's default workspace does not apply.
  store.setDraftThreadContext(draftId, {
    envMode: "worktree",
    workspaceExplicit: true,
    branch: "origin/release/next",
  });
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  expect(store.getDraftSession(draftId)?.branch).toBe("origin/release/next");
});

it.each([
  { destination: ["main"], expected: "main" },
  { destination: [], expected: "origin/release/next" },
])(
  "switches by hand to base $expected when the destination lists $destination",
  async ({ destination, expected }) => {
    const { b, draftId, input, store } = fanoutSetup();
    resources.refs = destination.map((name) => ({
      name,
      current: true,
      isDefault: true,
      worktreePath: null,
    }));
    store.setDraftThreadContext(draftId, {
      envMode: "worktree",
      workspaceExplicit: true,
      branch: "origin/release/next",
    });
    await using screen = await render(
      <Harness
        input={{
          ...input,
          automaticEnvironment: false,
          draftThread: store.getDraftSession(draftId),
        }}
      />,
    );
    await screen.getByRole("button", { name: `Switch to ${b}` }).click();
    await expect.element(screen.getByText(b)).toBeInTheDocument();
    expect(store.getDraftSession(draftId)?.branch).toBe(expected);
  },
);

it("keeps a remote base the user picked when the draft switches to Auto balance", async () => {
  const { draftId, input, store } = fanoutSetup();
  store.setDraftThreadContext(draftId, { envMode: "worktree", branch: "origin/release/next" });
  await using screen = await render(
    <Harness input={{ ...input, draftThread: store.getDraftSession(draftId) }} />,
  );
  await screen.getByRole("button", { name: "Auto balance" }).click();
  expect(store.getDraftSession(draftId)?.branch).toBe("origin/release/next");
});

it("keeps a remote base the user picked when Auto balance moves the draft to another machine", async () => {
  const { b, draftId, input, store } = fanoutSetup();
  resources.projects = resources.projects.map((project) => ({
    ...project,
    defaultThreadEnvMode: "worktree" as const,
  }));
  resources.refs = [
    { name: "main", current: true, isDefault: true, worktreePath: null },
    {
      name: "origin/release/next",
      isRemote: true,
      current: false,
      isDefault: false,
      worktreePath: null,
    },
  ];
  // Worktree mode is the project's default; only the base was picked by hand.
  store.setDraftThreadContext(draftId, {
    envMode: "worktree",
    branch: "origin/release/next",
    environmentSelection: "auto",
    loadBalancedEnvironmentId: null,
  });
  await using screen = await render(
    <Harness
      input={{
        ...input,
        loadBalancingSettings: { loadBalancingWeights: { [b]: 100 } },
        draftThread: store.getDraftSession(draftId),
      }}
    />,
  );
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  await expect
    .poll(() => store.getDraftSession(draftId))
    .toMatchObject({ environmentId: b, envMode: "worktree", branch: "origin/release/next" });
  // The destination's refs and default workspace settle after the move.
  await vi.waitFor(() => expect(resources.beforeRefs).toHaveBeenCalled());
  await act(async () => {});
  expect(store.getDraftSession(draftId)).toMatchObject({
    envMode: "worktree",
    branch: "origin/release/next",
  });
});

it("preserves scratch draft tags when switching to a tag-capable machine and drops them on an unsupported machine", async () => {
  const { a, b, draftId, input, store } = setup();
  const c = EnvironmentId.make("machine-c");
  const tagId = TagId.make("11111111-1111-4111-8111-111111111111");
  const baseEnvB = resources.environments.get(b)!;
  const scratchA: EnvironmentProject = {
    environmentId: a,
    id: ProjectId.make("scratch-a"),
    title: "scratch",
    workspaceRoot: "/scratch-a",
    isScratch: true,
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    autoPull: false,
    repositoryIdentity: null,
    faviconPath: null,
    projectIcon: null,
    scripts: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-11-10T01:00:00.000Z",
    updatedAt: "2026-11-10T01:00:00.000Z",
  };
  const scratchB: EnvironmentProject = {
    ...scratchA,
    environmentId: b,
    id: ProjectId.make("scratch-b"),
    workspaceRoot: "/scratch-b",
  };
  const scratchC: EnvironmentProject = {
    ...scratchA,
    environmentId: c,
    id: ProjectId.make("scratch-c"),
    workspaceRoot: "/scratch-c",
  };
  resources.projects = [scratchA, scratchB, scratchC];
  resources.environments.set(b, {
    ...baseEnvB,
    serverConfig: {
      ...baseEnvB.serverConfig!,
      environment: {
        ...baseEnvB.serverConfig!.environment,
        capabilities: { ...baseEnvB.serverConfig!.environment.capabilities, repositoryTags: true },
      },
    },
  });
  resources.environments.set(c, {
    ...baseEnvB,
    environmentId: c,
    label: c,
    serverConfig: {
      ...baseEnvB.serverConfig!,
      environment: {
        ...baseEnvB.serverConfig!.environment,
        capabilities: { ...baseEnvB.serverConfig!.environment.capabilities, repositoryTags: false },
      },
    },
  });
  resources.openScratchProject.mockImplementation(async (envId) =>
    envId === b ? scratchB : envId === c ? scratchC : scratchA,
  );

  store.clearDraftThread(draftId);
  store.setLogicalProjectDraftThreadId(
    `${a}:/scratch-a`,
    scopeProjectRef(a, scratchA.id),
    draftId,
    { initialScratchTagIds: [tagId] },
  );
  store.setPrompt(draftId, "Keep scratch prompt");

  const scratchInput: Parameters<typeof useDraftEnvironmentRouting>[0] = {
    ...input,
    automaticEnvironment: false,
    activeProjectIsScratch: true,
    environmentById: resources.environments,
    logicalProjectEnvironments: [
      { environmentId: a, projectId: scratchA.id, label: a, isPrimary: true, machine: "desktop" },
      { environmentId: b, projectId: scratchB.id, label: b, isPrimary: false, machine: "desktop" },
      { environmentId: c, projectId: scratchC.id, label: c, isPrimary: false, machine: "desktop" },
    ],
    draftThread: store.getDraftSession(draftId),
  };

  await using screen = await render(<Harness input={scratchInput} />);
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect
    .poll(() => store.getDraftSession(draftId))
    .toMatchObject({ environmentId: b, projectId: scratchB.id, initialScratchTagIds: [tagId] });

  await screen.getByRole("button", { name: `Switch to ${c}` }).click();
  await expect
    .poll(() => store.getDraftSession(draftId))
    .toMatchObject({ environmentId: c, projectId: scratchC.id });
  expect(store.getDraftSession(draftId)?.initialScratchTagIds).toBeUndefined();
});

it("switches a multi-repo draft to a machine that composes an ad-hoc tagrepo group and back to an existing group", async () => {
  const { input, store, draftId, a, b } = setup();
  const baseProject: Omit<EnvironmentProject, "id" | "environmentId" | "title" | "workspaceRoot"> =
    {
      repositoryIdentity: null,
      scripts: [],
      defaultModelSelection: null,
      pinnedAt: null,
      archivedAt: null,
      createdAt: "2026-11-10T01:00:00.000Z",
      updatedAt: "2026-11-10T01:00:00.000Z",
    };
  const projectBApi: EnvironmentProject = {
    ...baseProject,
    environmentId: b,
    id: ProjectId.make("b-api"),
    title: "api",
    workspaceRoot: "/b/api",
  };
  const projectBWeb: EnvironmentProject = {
    ...baseProject,
    environmentId: b,
    id: ProjectId.make("b-web"),
    title: "web",
    workspaceRoot: "/b/web",
  };
  const projectAGroup: EnvironmentProject = {
    ...baseProject,
    environmentId: a,
    id: ProjectId.make("a-group"),
    title: "api + web",
    workspaceRoot: "/a/group",
    workspaceConfig: {
      version: 1,
      roots: [
        {
          id: "r1" as never,
          alias: "api",
          sourcePath: "/a/api",
          description: "",
          defaultSelected: true,
          accessIntent: "write",
        },
        {
          id: "r2" as never,
          alias: "web",
          sourcePath: "/a/web",
          description: "",
          defaultSelected: true,
          accessIntent: "write",
        },
      ],
    },
  };
  resources.projects = [projectAGroup, projectBApi, projectBWeb];

  store.clearDraftThread(draftId);
  store.setLogicalProjectDraftThreadId(
    `${a}:workspace:${projectAGroup.id}`,
    scopeProjectRef(a, projectAGroup.id),
    draftId,
    { envMode: "worktree" },
  );

  const routingInput: Parameters<typeof useDraftEnvironmentRouting>[0] = {
    ...input,
    automaticEnvironment: false,
    logicalProjectEnvironments: [
      {
        environmentId: a,
        projectId: projectAGroup.id,
        label: a,
        isPrimary: true,
        machine: "desktop",
      },
      {
        environmentId: b,
        projectId: projectBApi.id,
        selectedProjectIds: [projectBApi.id, projectBWeb.id],
        label: b,
        isPrimary: false,
        machine: "desktop",
      },
    ],
    draftThread: store.getDraftSession(draftId),
  };

  await using screen = await render(<Harness input={routingInput} />);
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect
    .poll(() => store.getDraftSession(draftId))
    .toMatchObject({
      environmentId: b,
      projectId: projectBApi.id,
      selectedProjectIds: [projectBApi.id, projectBWeb.id],
      envMode: "worktree",
    });

  await screen.rerender(
    <Harness
      input={{
        ...routingInput,
        activeProjectKey: `${b}:${projectBApi.workspaceRoot}`,
        draftThread: store.getDraftSession(draftId),
      }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${a}` }).click();
  await expect
    .poll(() => store.getDraftSession(draftId))
    .toMatchObject({
      environmentId: a,
      projectId: projectAGroup.id,
      envMode: "worktree",
    });
  expect(store.getDraftSession(draftId)?.selectedProjectIds).toBeUndefined();
});

it("retargets a scratch draft to an agent's connected machine even when load balancing is disabled", async () => {
  const { input, a, b, draftId, store } = setup();
  const remoteScratch = {
    environmentId: b,
    id: ProjectId.make("scratch-b"),
    title: "No project",
    workspaceRoot: "/tmp/scratch-b",
    defaultModelSelection: null,
    isScratch: true as const,
    repositoryIdentity: null,
    scripts: [],
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
  };
  resources.openScratchProject.mockReset().mockResolvedValue(remoteScratch);
  const routingInput: Parameters<typeof useDraftEnvironmentRouting>[0] = {
    ...input,
    automaticEnvironment: false,
    agentRoutingAllowed: true,
    agentTargetEnvironmentId: b,
    activeProjectIsScratch: true,
    logicalProjectEnvironments: [
      {
        environmentId: a,
        projectId: ProjectId.make("scratch-a"),
        label: a,
        isPrimary: true,
        machine: "desktop",
      },
    ],
    draftThread: store.getDraftSession(draftId),
  };

  await using _screen = await render(<Harness input={routingInput} />);
  await expect.poll(() => resources.openScratchProject).toHaveBeenCalledWith(b, expect.any(String));
  await expect
    .poll(() => store.getDraftSession(draftId))
    .toMatchObject({
      environmentId: b,
      projectId: remoteScratch.id,
      environmentSelection: "auto",
      loadBalancedEnvironmentId: b,
    });
});

it("re-evaluates exhausted agent model quota once resetsAt passes without a new provider push", async () => {
  using _timers = fakeTimers();
  const startMs = Date.parse("2027-01-02T10:00:00.000Z");
  vi.setSystemTime(startMs);
  const envId = EnvironmentId.make("env-quota-clock");
  const instanceId = ProviderInstanceId.make("codex");
  const provider = {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    availability: "available",
    models: [
      { slug: "model-primary", name: "Primary", isCustom: false, capabilities: {} },
      { slug: "model-secondary", name: "Secondary", isCustom: false, capabilities: {} },
    ],
    usageLimits: {
      checkedAt: "2027-01-02T10:00:00.000Z",
      windows: [
        {
          id: "w-primary",
          label: "model-primary",
          modelIds: ["model-primary"],
          usedPercent: 100,
          resetsAt: "2027-01-02T10:05:00.000Z",
        },
      ],
    },
    skills: [],
  } as unknown as ServerProvider;

  function QuotaHarness() {
    const nowMs = useQuotaNowMs({
      providers: [provider],
      usageLimitSources: [],
      fallbackNowMs: startMs,
    });
    const quota = buildDirectProviderQuotaState({
      provider,
      usageLimitSources: [],
      nowMs,
    });
    const route = resolveAgentRoute({
      candidates: [
        { environmentId: envId, instanceId, model: "model-primary", weight: 1 },
        { environmentId: envId, instanceId, model: "model-secondary", weight: 1 },
      ],
      strategy: "failover",
      environmentSelection: "manual",
      lockedEnvironmentId: envId,
      workspaceMode: "local",
      currentEnvironmentId: envId,
      environments: {
        [envId]: {
          online: true,
          providers: {
            [instanceId]: {
              ready: true,
              models: ["model-primary", "model-secondary"],
              quotaStatus: quota.quotaStatus,
              ...(quota.modelQuotaStatuses ? { modelQuotaStatuses: quota.modelQuotaStatuses } : {}),
            },
          },
        },
      },
      nowMs,
    });
    return <div data-testid="selected-model">{route.selected?.model ?? "none"}</div>;
  }

  await using screen = await render(<QuotaHarness />);
  expect(screen.getByTestId("selected-model").element().textContent).toBe("model-secondary");

  await act(async () => {
    vi.advanceTimersByTime(6 * 60_000);
  });
  expect(screen.getByTestId("selected-model").element().textContent).toBe("model-primary");
});

it("stabilizes cross-machine agent failover without oscillating when skills are missing and re-evaluates once skills appear", async () => {
  const { input, a, b, draftId, store } = setup();
  const codex = ProviderInstanceId.make("codex");
  const agentId = AgentId.make("agent-skill-stable");
  const scratchRootA = "/tmp/scratch-a";
  const scratchRootB = "/tmp/scratch-b";
  const scratchA: EnvironmentProject = {
    environmentId: a,
    id: ProjectId.make("scratch-a"),
    title: "No project",
    workspaceRoot: scratchRootA,
    defaultModelSelection: null,
    isScratch: true,
    repositoryIdentity: null,
    scripts: [],
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
  };
  const scratchB: EnvironmentProject = {
    environmentId: b,
    id: ProjectId.make("scratch-b"),
    title: "No project",
    workspaceRoot: scratchRootB,
    defaultModelSelection: null,
    isScratch: true,
    repositoryIdentity: null,
    scripts: [],
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
  };
  const makeProvider = (
    globalSkills: readonly string[],
    workspaceSkills?: { readonly cwd: string; readonly skills: readonly string[] },
  ): ServerProvider => ({
    instanceId: codex,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    availability: "available",
    version: null,
    checkedAt: "2027-01-02T00:00:00.000Z",
    models: [
      {
        slug: "gpt-6.3-astra",
        name: "GPT-6.3 Astra",
        isCustom: false,
        capabilities: { optionDescriptors: [] },
      },
    ],
    slashCommands: [],
    skills: globalSkills.map((name) => ({ name, path: `/global/${name}`, enabled: true })),
    ...(workspaceSkills
      ? {
          workspaceSnapshots: [
            {
              cwd: workspaceSkills.cwd,
              checkedAt: "2027-01-02T00:00:00.000Z",
              models: [
                {
                  slug: "gpt-6.3-astra",
                  name: "GPT-6.3 Astra",
                  isCustom: false,
                  capabilities: { optionDescriptors: [] },
                },
              ],
              slashCommands: [],
              skills: workspaceSkills.skills.map((name) => ({
                name,
                path: `/ws/${name}`,
                enabled: true,
              })),
            },
          ],
        }
      : {}),
  });

  const makeEnvPresentation = (
    id: EnvironmentId,
    scratchRoot: string,
    provider: ServerProvider,
  ): EnvironmentPresentation => {
    const baseCfg = makeServerConfig([provider]);
    return {
      environmentId: id,
      label: id,
      displayUrl: null,
      relayManaged: false,
      pinned: false,
      entry: {
        target: new PrimaryConnectionTarget({
          environmentId: id,
          label: id,
          httpBaseUrl: "http://127.0.0.1:3773",
          wsBaseUrl: "ws://127.0.0.1:3773",
        }),
        profile: Option.none(),
        enabled: true,
      },
      connection: { phase: "connected", error: null, traceId: null },
      refusedRouteIds: [],
      serverConfig: {
        ...baseCfg,
        scratchWorkspaceRoot: scratchRoot,
        settings: {
          ...baseCfg.settings,
          agents:
            id === a
              ? {
                  [agentId]: {
                    id: agentId,
                    name: "Skill Failover Agent",
                    model: { kind: "virtual", virtualModelId: "skill-pool" },
                    skills: { mode: "allowlist", include: ["special-s"], required: ["special-s"] },
                  },
                }
              : {},
          virtualModels:
            id === a
              ? {
                  "skill-pool": {
                    binding: null,
                    strategy: "failover",
                    targets: [
                      { environmentId: a, instanceId: codex, model: "gpt-6.3-astra" },
                      { environmentId: b, instanceId: codex, model: "gpt-6.3-astra" },
                    ],
                  },
                }
              : {},
        },
      },
      isLocal: id === a,
      isPrimary: id === a,
      online: true,
    } as unknown as EnvironmentPresentation;
  };

  function AgentRoutingHarness(props: { readonly tick: number }) {
    const draftThread = useComposerDraftStore((s) => s.getDraftSession(draftId));
    const currentEnvId = draftThread?.environmentId ?? a;
    const activeProject = currentEnvId === b ? scratchB : scratchA;
    const agentRoute = useDraftAgentRoute({
      environmentId: currentEnvId,
      draftId,
      draftThread,
      activeProject,
      activeProjectIsScratch: true,
      composerHasAttachments: false,
      crossMachineRoutingAllowed: true,
    });
    const logicalEnvs = [
      {
        environmentId: a,
        projectId: scratchA.id,
        label: a,
        isPrimary: true,
        machine: "desktop" as const,
      },
      {
        environmentId: b,
        projectId: scratchB.id,
        label: b,
        isPrimary: false,
        machine: "desktop" as const,
      },
    ];
    useDraftEnvironmentRouting({
      ...input,
      activeProjectKey: `${currentEnvId}:${activeProject.workspaceRoot}`,
      activeProjectIsScratch: true,
      automaticEnvironment: false,
      agentRoutingAllowed: true,
      agentTargetEnvironmentId: agentRoute.resolvedEnvironmentId,
      composerHasAttachments: false,
      draftId,
      draftThread,
      envLocked: false,
      environmentById: resources.environments,
      logicalProjectEnvironments: logicalEnvs,
      providersByEnvironment: resources.agentTestProvidersByEnv ?? new Map(),
      activeProviderInstanceId: codex,
      selectedProvider: ProviderDriverKind.make("codex"),
    });
    return (
      <div
        data-testid="agent-routing-state"
        data-tick={props.tick}
        data-env={currentEnvId}
        data-resolved={agentRoute.resolvedEnvironmentId ?? "none"}
        data-blocked={agentRoute.blockedText ? "yes" : "no"}
      />
    );
  }

  try {
    // Case 1: Only B has required skill (via B's workspace snapshot, not global provider.skills).
    // Must switch A -> B once and stay stably on B without bouncing back to A.
    const providerANoSkill = makeProvider([]);
    const providerBWorkspaceSkill = makeProvider([], { cwd: scratchRootB, skills: ["special-s"] });
    const envA1 = makeEnvPresentation(a, scratchRootA, providerANoSkill);
    const envB1 = makeEnvPresentation(b, scratchRootB, providerBWorkspaceSkill);
    resources.projects = [scratchA, scratchB];
    resources.environments = new Map([
      [a, envA1],
      [b, envB1],
    ]);
    resources.agentTestEnvironments = [envA1, envB1];
    resources.agentTestProvidersByEnv = new Map([
      [a, [providerANoSkill]],
      [b, [providerBWorkspaceSkill]],
    ]);

    store.clearDraftThread(draftId);
    store.setProjectDraftThreadId(scopeProjectRef(a, scratchA.id), draftId, {
      environmentSelection: "auto",
      loadBalancedEnvironmentId: a,
    });
    store.setDraftAgentRef(scopeThreadRef(a, store.getDraftSession(draftId)!.threadId), {
      ownerEnvironmentId: a,
      agentId,
    });

    const observedEnvs: EnvironmentId[] = [];
    const unsubscribe = useComposerDraftStore.subscribe((state) => {
      const env = state.getDraftSession(draftId)?.environmentId;
      if (env && observedEnvs.at(-1) !== env) observedEnvs.push(env);
    });

    {
      await using screen1 = await render(<AgentRoutingHarness tick={1} />);
      await expect
        .poll(() => screen1.getByTestId("agent-routing-state").element().getAttribute("data-env"))
        .toBe(b);
      await screen1.rerender(<AgentRoutingHarness tick={2} />);
      expect(screen1.getByTestId("agent-routing-state").element().getAttribute("data-env")).toBe(b);
      expect(
        screen1.getByTestId("agent-routing-state").element().getAttribute("data-resolved"),
      ).toBe(b);
      expect(
        screen1.getByTestId("agent-routing-state").element().getAttribute("data-blocked"),
      ).toBe("no");
      expect(observedEnvs).toEqual([b]);

      // Case 3: While stably on B, A gains the required skill -> A's cached observation invalidates
      // and failover returns to higher-priority A and stays stably on A.
      const providerAWithSkill = makeProvider(["special-s"]);
      const envAWithSkill = makeEnvPresentation(a, scratchRootA, providerAWithSkill);
      resources.environments = new Map([
        [a, envAWithSkill],
        [b, envB1],
      ]);
      resources.agentTestEnvironments = [envAWithSkill, envB1];
      resources.agentTestProvidersByEnv = new Map([
        [a, [providerAWithSkill]],
        [b, [providerBWorkspaceSkill]],
      ]);
      await screen1.rerender(<AgentRoutingHarness tick={3} />);
      await expect
        .poll(() => screen1.getByTestId("agent-routing-state").element().getAttribute("data-env"))
        .toBe(a);
      await screen1.rerender(<AgentRoutingHarness tick={4} />);
      expect(screen1.getByTestId("agent-routing-state").element().getAttribute("data-env")).toBe(a);
      expect(observedEnvs).toEqual([b, a]);
    }
    unsubscribe();

    // Case 2: Neither A nor B has the required skill -> switches A -> B once, blocks, and stops.
    const providerBNoSkill = makeProvider([]);
    const envA2 = makeEnvPresentation(a, scratchRootA, providerANoSkill);
    const envB2 = makeEnvPresentation(b, scratchRootB, providerBNoSkill);
    resources.environments = new Map([
      [a, envA2],
      [b, envB2],
    ]);
    resources.agentTestEnvironments = [envA2, envB2];
    resources.agentTestProvidersByEnv = new Map([
      [a, [providerANoSkill]],
      [b, [providerBNoSkill]],
    ]);
    store.clearDraftThread(draftId);
    store.setProjectDraftThreadId(scopeProjectRef(a, scratchA.id), draftId, {
      environmentSelection: "auto",
      loadBalancedEnvironmentId: a,
    });
    store.setDraftAgentRef(scopeThreadRef(a, store.getDraftSession(draftId)!.threadId), {
      ownerEnvironmentId: a,
      agentId,
    });

    const observedEnvs2: EnvironmentId[] = [];
    const unsubscribe2 = useComposerDraftStore.subscribe((state) => {
      const env = state.getDraftSession(draftId)?.environmentId;
      if (env && observedEnvs2.at(-1) !== env) observedEnvs2.push(env);
    });

    {
      await using screen2 = await render(<AgentRoutingHarness tick={10} />);
      await expect
        .poll(() =>
          screen2.getByTestId("agent-routing-state").element().getAttribute("data-blocked"),
        )
        .toBe("yes");
      await screen2.rerender(<AgentRoutingHarness tick={11} />);
      expect(screen2.getByTestId("agent-routing-state").element().getAttribute("data-env")).toBe(b);
      expect(
        screen2.getByTestId("agent-routing-state").element().getAttribute("data-resolved"),
      ).toBe("none");
      expect(
        screen2.getByTestId("agent-routing-state").element().getAttribute("data-blocked"),
      ).toBe("yes");
      expect(observedEnvs2).toEqual([b]);
    }
    unsubscribe2();

    // Case 4 (3-machine repository group): A opens /mono/foo, B opens /mono/bar, C opens both
    // /mono/foo and /mono/bar. Switching A -> B changes C's matched project (Cfoo -> Cbar), which
    // must NOT wipe A's observed missing-skill cache or trigger A <-> B oscillation.
    const c = EnvironmentId.make("machine-c");
    const repoIdentity = (rootPath: string) => ({
      canonicalKey: "github.com/acme/mono",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/mono.git",
      },
      rootPath,
    });
    const projAFoo: EnvironmentProject = {
      environmentId: a,
      id: ProjectId.make("proj-a-foo"),
      title: "mono/foo",
      workspaceRoot: "/a/mono/foo",
      defaultModelSelection: null,
      repositoryIdentity: repoIdentity("/a/mono"),
      scripts: [],
      createdAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
    };
    const projBBar: EnvironmentProject = {
      environmentId: b,
      id: ProjectId.make("proj-b-bar"),
      title: "mono/bar",
      workspaceRoot: "/b/mono/bar",
      defaultModelSelection: null,
      repositoryIdentity: repoIdentity("/b/mono"),
      scripts: [],
      createdAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
    };
    const projCFoo: EnvironmentProject = {
      environmentId: c,
      id: ProjectId.make("proj-c-foo"),
      title: "mono/foo",
      workspaceRoot: "/c/mono/foo",
      defaultModelSelection: null,
      repositoryIdentity: repoIdentity("/c/mono"),
      scripts: [],
      createdAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
    };
    const projCBar: EnvironmentProject = {
      environmentId: c,
      id: ProjectId.make("proj-c-bar"),
      title: "mono/bar",
      workspaceRoot: "/c/mono/bar",
      defaultModelSelection: null,
      repositoryIdentity: repoIdentity("/c/mono"),
      scripts: [],
      createdAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
    };
    const providerBBarSkill = makeProvider([], { cwd: "/b/mono/bar", skills: ["special-s"] });
    const providerCNoSkill = makeProvider([]);
    const envA3 = makeEnvPresentation(a, scratchRootA, providerANoSkill);
    const envB3 = makeEnvPresentation(b, scratchRootB, providerBBarSkill);
    const envC3 = makeEnvPresentation(c, "/tmp/scratch-c", providerCNoSkill);
    resources.projects = [projAFoo, projBBar, projCFoo, projCBar];
    resources.environments = new Map([
      [a, envA3],
      [b, envB3],
      [c, envC3],
    ]);
    resources.agentTestEnvironments = [envA3, envB3, envC3];
    resources.agentTestProvidersByEnv = new Map([
      [a, [providerANoSkill]],
      [b, [providerBBarSkill]],
      [c, [providerCNoSkill]],
    ]);
    store.clearDraftThread(draftId);
    store.setProjectDraftThreadId(scopeProjectRef(a, projAFoo.id), draftId, {
      environmentSelection: "auto",
      loadBalancedEnvironmentId: a,
      envMode: "worktree",
      startFromOrigin: true,
    });
    store.setDraftAgentRef(scopeThreadRef(a, store.getDraftSession(draftId)!.threadId), {
      ownerEnvironmentId: a,
      agentId,
    });

    const observedCMatches: ProjectId[] = [];
    function ThreeMachineRepoHarness(props: { readonly tick: number }) {
      const draftThread = useComposerDraftStore((s) => s.getDraftSession(draftId));
      const currentEnvId = draftThread?.environmentId ?? a;
      const activeProject = currentEnvId === b ? projBBar : projAFoo;
      const logicalEnvs = useLogicalProjectEnvironments(
        activeProject,
        false,
        true,
        draftThread?.selectedProjectIds,
      );
      const matchedCProjectId = logicalEnvs.find((entry) => entry.environmentId === c)?.projectId;
      if (matchedCProjectId && observedCMatches.at(-1) !== matchedCProjectId) {
        observedCMatches.push(matchedCProjectId);
      }
      const agentRoute = useDraftAgentRoute({
        environmentId: currentEnvId,
        draftId,
        draftThread,
        activeProject,
        activeProjectIsScratch: false,
        composerHasAttachments: false,
        crossMachineRoutingAllowed: true,
      });
      useDraftEnvironmentRouting({
        ...input,
        activeProjectKey: `${currentEnvId}:${activeProject.workspaceRoot}`,
        activeProjectIsScratch: false,
        automaticEnvironment: false,
        agentRoutingAllowed: true,
        agentTargetEnvironmentId: agentRoute.resolvedEnvironmentId,
        composerHasAttachments: false,
        draftId,
        draftThread,
        envLocked: false,
        environmentById: resources.environments,
        logicalProjectEnvironments: logicalEnvs,
        providersByEnvironment: resources.agentTestProvidersByEnv ?? new Map(),
        activeProviderInstanceId: codex,
        selectedProvider: ProviderDriverKind.make("codex"),
      });
      return (
        <div
          data-testid="three-machine-state"
          data-tick={props.tick}
          data-env={currentEnvId}
          data-c-matched={matchedCProjectId ?? "none"}
          data-resolved={agentRoute.resolvedEnvironmentId ?? "none"}
          data-blocked={agentRoute.blockedText ? "yes" : "no"}
        />
      );
    }

    const observedEnvs3: EnvironmentId[] = [];
    const unsubscribe3 = useComposerDraftStore.subscribe((state) => {
      const env = state.getDraftSession(draftId)?.environmentId;
      if (env && observedEnvs3.at(-1) !== env) observedEnvs3.push(env);
    });
    {
      await using screen3 = await render(<ThreeMachineRepoHarness tick={20} />);
      await expect
        .poll(() => screen3.getByTestId("three-machine-state").element().getAttribute("data-env"))
        .toBe(b);
      await screen3.rerender(<ThreeMachineRepoHarness tick={21} />);
      expect(screen3.getByTestId("three-machine-state").element().getAttribute("data-env")).toBe(b);
      expect(
        screen3.getByTestId("three-machine-state").element().getAttribute("data-c-matched"),
      ).toBe(projCBar.id);
      expect(
        screen3.getByTestId("three-machine-state").element().getAttribute("data-resolved"),
      ).toBe(b);
      expect(
        screen3.getByTestId("three-machine-state").element().getAttribute("data-blocked"),
      ).toBe("no");
      expect(observedCMatches).toEqual([projCFoo.id, projCBar.id]);
      expect(observedEnvs3).toEqual([b]);
    }
    unsubscribe3();
  } finally {
    resources.agentTestEnvironments = null;
    resources.agentTestProvidersByEnv = null;
  }
});
