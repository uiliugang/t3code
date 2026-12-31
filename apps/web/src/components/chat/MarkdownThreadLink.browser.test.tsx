import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { isMacPlatform } from "../../lib/utils";
import { linkedThreadSurface } from "../../linkedThreadSurface";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { readLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { ThreadContextChip } from "../ThreadContextChip";
import { MarkdownThreadLink } from "./MarkdownThreadLink";

const HERE = scopeThreadRef(EnvironmentId.make("environment"), ThreadId.make("here"));
const panel = () => selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, HERE);

const state = vi.hoisted(() => ({
  reply: null as unknown,
  local: null as unknown,
  here: null as unknown,
  remote: null as unknown,
  cached: null as unknown,
  subagents: [] as unknown[],
  linked: new Map<string, string>(),
  peerLinkNamesAtom: null as unknown as Atom.Writable<
    AsyncResult.AsyncResult<
      { readonly links: ReadonlyArray<{ readonly environmentId: string; readonly label: string }> },
      unknown
    >
  >,
  pendingLinkedOpens: [] as Array<Promise<unknown>>,
  connected: [] as Array<string>,
}));
vi.mock(import("../../state/threads"), async () => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const byEnvironment = new Map<string, Atom.Atom<unknown>>();
  return {
    environmentThreadShells: {
      quietThreadShellAtom: (ref: { environmentId: string; threadId: string }) => {
        const key = `${ref.environmentId}:${ref.threadId}`;
        let atom = byEnvironment.get(key);
        if (atom === undefined) {
          atom = EffectAtom.make(() =>
            ref.environmentId === "remote"
              ? state.remote
              : ref.environmentId === "saved-vm"
                ? state.cached
                : ref.threadId === "local-child"
                  ? state.local
                  : ref.threadId === "here"
                    ? state.here
                    : null,
          );
          byEnvironment.set(key, atom);
        }
        return atom;
      },
    } as never,
  };
});
vi.mock(import("../../state/entities"), () => ({
  readThreadShell: ((ref: { environmentId: string; threadId: string } | null) =>
    ref?.environmentId === "remote"
      ? state.remote
      : ref?.environmentId === "saved-vm"
        ? state.cached
        : ref?.threadId === "local-child"
          ? state.local
          : ref?.threadId === "here"
            ? state.here
            : null) as never,
  readThreadProjectionThread: (() => null) as never,
  readThreadSubagents: (() => state.subagents) as never,
  // oxlint-disable-next-line typescript/no-useless-default-assignment -- mirrors the real useThreadRefs(enabled = true), which callers may call with no argument
  useThreadRefs: (enabled = true) =>
    enabled
      ? [{ environmentId: EnvironmentId.make("remote"), threadId: ThreadId.make("older-thread") }]
      : [],
  useProject: (ref: { projectId: string } | null) =>
    ref?.projectId === "essay-project" ? ({ title: "Essays" } as never) : null,
}));
vi.mock(import("../../state/environments"), () => ({
  // The click rule reads the client setting, whose module asks for these.
  useEnvironments: (() => []) as never,
  usePrimaryEnvironment: (() => null) as never,
  useEnvironmentIdentities: () => [
    { environmentId: EnvironmentId.make("environment"), label: "Here" },
    { environmentId: EnvironmentId.make("remote"), label: "Remote" },
    { environmentId: EnvironmentId.make("saved-vm"), label: "Saved VM" },
  ],
  useConnectedEnvironmentIds: () => state.connected as never,
  readEnvironment: (environmentId: string) =>
    state.connected.includes(environmentId)
      ? ({
          environmentId,
          label: environmentId === "environment" ? "Here" : "Remote",
          connection: { phase: "connected" },
        } as never)
      : null,
}));
vi.mock(import("../../state/peerLinks"), async () => {
  const { AsyncResult: EffectAsyncResult, Atom: EffectAtom } = await import("effect/reactivity");
  state.peerLinkNamesAtom = EffectAtom.keepAlive(
    EffectAtom.make<
      AsyncResult.AsyncResult<
        {
          readonly links: ReadonlyArray<{ readonly environmentId: string; readonly label: string }>;
        },
        unknown
      >
    >(EffectAsyncResult.success({ links: [] })),
  );
  return {
    useLinkedEnvironments: ((environmentId: string | null) =>
      environmentId === null ? new Map() : state.linked) as never,
    peerLinkEnvironment: {
      names: () =>
        state.linked.size > 0
          ? EffectAtom.make(() =>
              EffectAsyncResult.success({
                links: [...state.linked.entries()].map(([environmentId, label]) => ({
                  environmentId,
                  label,
                })),
              }),
            )
          : state.peerLinkNamesAtom,
      refreshNamesLacking: () => undefined,
    } as never,
  };
});
vi.mock(import("../ProjectFavicon"), () => ({
  ProjectFavicon: () => (
    <span role="img" aria-label="Essays project icon">
      P
    </span>
  ),
}));
vi.mock(import("../ThreadChipHoverCard"), () => ({ ThreadChipHoverCard: () => <span /> }));
vi.mock(import("../contextChipParts"), () => ({
  UnresolvedChip: ({ label }: { label: string }) => <span>{label}</span>,
}));
vi.mock(import("../../state/linkedThreadView"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    readLinkedThreadOpen: (...args: Parameters<typeof original.readLinkedThreadOpen>) => {
      const promise = original.readLinkedThreadOpen(...args);
      state.pendingLinkedOpens.push(promise);
      return promise;
    },
  };
});
vi.mock(import("../../state/orchestration"), () => ({
  orchestrationEnvironment: { threadLinkMetadata: () => state.reply } as never,
}));

function setup() {
  const reply = Atom.make<
    AsyncResult.AsyncResult<Record<string, { title: string; projectId: ProjectId | null }>, string>
  >(AsyncResult.initial());
  state.reply = reply;
  state.local = null;
  state.here = null;
  state.subagents = [];
  state.linked = new Map();
  state.pendingLinkedOpens = [];
  appAtomRegistry.set(state.peerLinkNamesAtom, AsyncResult.success({ links: [] }));
  state.cached = null;
  state.connected = ["environment", "remote"];
  useRightPanelStore.setState({ byThreadKey: {} });
  state.remote = {
    environmentId: EnvironmentId.make("remote"),
    id: ThreadId.make("older-thread"),
    title: "Remote thread",
    projectId: ProjectId.make("essay-project"),
    lineage: {
      rootThreadId: ThreadId.make("older-thread"),
      parentThreadId: null,
      relationshipToParent: null,
    },
  };
  return { reply, registry: AtomRegistry.make() };
}

it.each([{ legacy: false, encoded: false }])(
  "resolves an unloaded thread with its icon and the correct destination, %j",
  async ({ legacy, encoded }) => {
    const { reply, registry } = setup();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const environmentId = EnvironmentId.make("environment");
    const threadId = ThreadId.make(encoded ? "older%2Dthread" : "older-thread");
    await using screen = await render(
      <RegistryContext value={registry}>
        <MarkdownThreadLink
          environmentId={environmentId}
          link={{ environmentId: legacy ? null : environmentId, threadId }}
          label={null}
        />
      </RegistryContext>,
    );
    await expect
      .element(screen.getByRole("link", { name: "Thread, Thread", exact: true }))
      .toBeVisible();
    await act(() => registry.set(reply, AsyncResult.failure(Cause.fail("offline"))));
    await expect
      .element(screen.getByRole("link", { name: "Thread, Thread", exact: true }))
      .toBeVisible();
    await act(() =>
      registry.set(
        reply,
        AsyncResult.success({
          [threadId]: { title: "Older essay", projectId: ProjectId.make("essay-project") },
          ...(encoded
            ? {
                "older-thread": {
                  title: "Decoded essay",
                  projectId: ProjectId.make("essay-project"),
                },
              }
            : {}),
        }),
      ),
    );
    const link = screen.getByRole("link", { name: "Thread, Older essay" });
    await expect.element(link).toBeVisible();
    await expect.element(screen.getByRole("img", { name: "Essays project icon" })).toBeVisible();
    await link.click();
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe(
        `/environment/${encodeURIComponent(threadId)}`,
      ),
    );
    if (encoded) {
      await act(() =>
        registry.set(
          reply,
          AsyncResult.success({
            "older-thread": { title: "Decoded essay", projectId: ProjectId.make("essay-project") },
          }),
        ),
      );
      const decoded = screen.getByRole("link", { name: "Thread, Decoded essay" });
      await expect.element(decoded).toBeVisible();
      await decoded.click();
      await vi.waitFor(() =>
        expect(screen.router?.state.location.pathname).toBe("/environment/older-thread"),
      );
    }
    await act(() => registry.set(reply, AsyncResult.success({})));
    if (legacy) {
      const remote = screen.getByRole("link", { name: "Thread, Remote thread" });
      await expect.element(remote).toBeVisible();
      await remote.click();
      await vi.waitFor(() =>
        expect(screen.router?.state.location.pathname).toBe("/remote/older-thread"),
      );
    } else {
      await expect
        .element(screen.getByText("Thread no longer available", { exact: true }))
        .toBeVisible();
    }
  },
);

it.for([{ name: "a machine only this environment links to", linkedId: "linked-vm" }])(
  "opens a thread on $name as a read through the link",
  async ({ linkedId }) => {
    const { registry } = setup();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    state.linked = new Map([[linkedId, "fs-17"]]);
    const environmentId = EnvironmentId.make("environment");
    const link = { environmentId: EnvironmentId.make(linkedId), threadId: ThreadId.make("there") };
    await using screen = await render(
      <RegistryContext value={registry}>
        <MarkdownThreadLink
          environmentId={environmentId}
          threadRef={HERE}
          link={link}
          label={null}
        />
      </RegistryContext>,
    );
    const chip = screen.getByRole("button", { name: "Thread, Thread on fs-17" });
    await chip.click();
    const surface = linkedThreadSurface({
      viaEnvironmentId: environmentId,
      ...link,
      label: "fs-17",
      title: null,
    });
    expect(panel()).toMatchObject({
      isOpen: true,
      activeSurfaceId: surface.id,
      surfaces: [surface],
    });
    await chip.click();
    expect(panel().surfaces).toHaveLength(1);
    expect(screen.router?.state.location.pathname).toBe("/");
    // The modifier reads it on the main screen instead, through the same environment.
    await chip.click({ modifiers: [isMacPlatform(navigator.platform) ? "Meta" : "Control"] });
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe(`/linked/environment/${linkedId}/there`),
    );
    expect(panel().surfaces).toHaveLength(1);
  },
);

it("renders a Bot thread link as a Bot mention chip with the Bot pet icon", async () => {
  const { registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const environmentId = EnvironmentId.make("environment");
  const threadId = ThreadId.make("bot:main");
  await using screen = await render(
    <RegistryContext value={registry}>
      <MarkdownThreadLink
        environmentId={environmentId}
        link={{ environmentId, threadId }}
        label="哈基米"
      />
    </RegistryContext>,
  );
  const chip = screen.getByRole("link", { name: "Bot, 哈基米" });
  await expect.element(chip).toBeVisible();
  expect(chip.element().getAttribute("data-bot-mention-chip")).toBe("true");
  expect(chip.element().querySelector("[data-bot-pet-style]")).not.toBeNull();
  expect(screen.container.querySelector('[aria-label="Essays project icon"]')).toBeNull();
});

it("opens a connected remote or local subagent thread link in the side panel, and in main view with the modifier", async () => {
  const { registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const environmentId = EnvironmentId.make("environment");
  const remoteEnv = EnvironmentId.make("remote");
  const remoteThreadId = ThreadId.make("remote-child");
  const localChildId = ThreadId.make("local-child");
  const unlistedChildId = ThreadId.make("unlisted-child");
  const remoteWire = {
    environmentId: remoteEnv,
    id: remoteThreadId,
    title: "Investigate GM3Pro",
    projectId: ProjectId.make("essay-project"),
    lineage: {
      rootThreadId: remoteThreadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    delegatedFrom: {
      environmentId,
      threadId: HERE.threadId,
      title: "Parent",
    },
  };
  state.remote = { ...remoteWire, source: remoteWire };
  const localWire = {
    environmentId,
    id: localChildId,
    title: "Local worker",
    projectId: ProjectId.make("essay-project"),
    lineage: {
      rootThreadId: HERE.threadId,
      parentThreadId: HERE.threadId,
      relationshipToParent: "subagent",
    },
  };
  state.local = { ...localWire, source: localWire };
  state.subagents = [{ childThreadId: unlistedChildId }];

  await using screen = await render(
    <RegistryContext value={registry}>
      <MarkdownThreadLink
        environmentId={environmentId}
        threadRef={HERE}
        link={{ environmentId: remoteEnv, threadId: remoteThreadId }}
        label="Investigate GM3Pro"
      />
      <MarkdownThreadLink
        environmentId={environmentId}
        threadRef={HERE}
        link={{ environmentId, threadId: localChildId }}
        label="Local worker"
      />
      <MarkdownThreadLink
        environmentId={environmentId}
        threadRef={HERE}
        link={{ environmentId, threadId: unlistedChildId }}
        label="Unlisted worker"
      />
    </RegistryContext>,
  );
  const remoteChip = screen.getByRole("link", { name: "Thread, Investigate GM3Pro" });
  await remoteChip.click();
  expect(panel()).toMatchObject({
    isOpen: true,
    activeSurfaceId: "thread:remote:remote-child",
    surfaces: [{ kind: "thread", threadId: remoteThreadId, environmentId: remoteEnv }],
  });
  expect(screen.router?.state.location.pathname).toBe("/");

  const localChip = screen.getByRole("link", { name: "Thread, Local worker" });
  await localChip.click();
  expect(panel()).toMatchObject({
    isOpen: true,
    activeSurfaceId: `thread:${localChildId}`,
  });

  // An unloaded child still opens in the side panel when the host thread lists it as a subagent.
  const unlistedChip = screen.getByRole("link", { name: "Thread, Unlisted worker" });
  await unlistedChip.click();
  expect(panel()).toMatchObject({
    isOpen: true,
    activeSurfaceId: `thread:${unlistedChildId}`,
  });

  await remoteChip.click({ modifiers: [isMacPlatform(navigator.platform) ? "Meta" : "Control"] });
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/remote/remote-child"),
  );
});

it("navigates to main view when a child thread links back to its direct parent", async () => {
  const { registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const environmentId = EnvironmentId.make("environment");
  const remoteEnv = EnvironmentId.make("remote");
  const parentThreadId = ThreadId.make("older-thread");
  const hereWire = {
    environmentId,
    id: HERE.threadId,
    title: "Delegated child",
    projectId: ProjectId.make("essay-project"),
    lineage: {
      rootThreadId: HERE.threadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    delegatedFrom: {
      environmentId: remoteEnv,
      threadId: parentThreadId,
      title: "Remote parent",
    },
  };
  state.here = { ...hereWire, source: hereWire };
  const parentWire = {
    environmentId: remoteEnv,
    id: parentThreadId,
    title: "Remote parent",
    projectId: ProjectId.make("essay-project"),
    lineage: {
      rootThreadId: parentThreadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    delegatedFrom: {
      environmentId: EnvironmentId.make("root"),
      threadId: ThreadId.make("grandparent"),
      title: "Grandparent",
    },
  };
  state.remote = { ...parentWire, source: parentWire };

  await using screen = await render(
    <RegistryContext value={registry}>
      <MarkdownThreadLink
        environmentId={environmentId}
        threadRef={HERE}
        link={{ environmentId: remoteEnv, threadId: parentThreadId }}
        label="Remote parent"
      />
    </RegistryContext>,
  );
  const chip = screen.getByRole("link", { name: "Thread, Remote parent" });
  await chip.click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/remote/older-thread"),
  );
  expect(panel().surfaces).toEqual([]);
});

it("navigates to linked main view when a delegated child links back to an unconnected linked parent", async () => {
  const { registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const environmentId = EnvironmentId.make("environment");
  const linkedEnv = EnvironmentId.make("linked-vm");
  const parentThreadId = ThreadId.make("parent-there");
  state.linked = new Map([[linkedEnv, "fs-17"]]);
  const hereWire = {
    environmentId,
    id: HERE.threadId,
    title: "Delegated child",
    projectId: ProjectId.make("essay-project"),
    lineage: {
      rootThreadId: HERE.threadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    delegatedFrom: {
      environmentId: linkedEnv,
      threadId: parentThreadId,
      title: "Linked parent",
    },
  };
  state.here = { ...hereWire, source: hereWire };

  await using screen = await render(
    <RegistryContext value={registry}>
      <MarkdownThreadLink
        environmentId={environmentId}
        threadRef={HERE}
        link={{ environmentId: linkedEnv, threadId: parentThreadId }}
        label="Linked parent"
      />
    </RegistryContext>,
  );
  const chip = screen.getByRole("button", { name: "Thread, Linked parent" });
  await chip.click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(
      `/linked/environment/${linkedEnv}/${parentThreadId}`,
    ),
  );
  expect(panel().surfaces).toEqual([]);
});

it("opens a peer-linked cross-environment ThreadContextChip as a read-only panel tab, and main view with modifier", async () => {
  const { registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const linkedEnv = EnvironmentId.make("linked-vm");
  const linkedThreadId = ThreadId.make("worker-there");
  state.linked = new Map([[linkedEnv, "fs-17"]]);

  await using screen = await render(
    <RegistryContext value={registry}>
      <ThreadContextChip
        record={{
          environmentId: linkedEnv,
          threadId: linkedThreadId,
          title: "Remote worker",
        }}
        panelRef={HERE}
      />
    </RegistryContext>,
  );
  const chip = screen.getByRole("link", { name: "Thread, Remote worker" });
  await chip.click();
  const surface = linkedThreadSurface({
    viaEnvironmentId: HERE.environmentId,
    environmentId: linkedEnv,
    threadId: linkedThreadId,
    label: "fs-17",
    title: "Remote worker",
  });
  expect(panel()).toMatchObject({
    isOpen: true,
    activeSurfaceId: surface.id,
    surfaces: [surface],
  });
  expect(screen.router?.state.location.pathname).toBe("/");

  await chip.click({ modifiers: [isMacPlatform(navigator.platform) ? "Meta" : "Control"] });
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(
      `/linked/environment/${linkedEnv}/${linkedThreadId}`,
    ),
  );
});

it("handles uncached cross-environment ThreadContextChip middle-click, supersedes stale opens, and rechecks connection in context menu", async () => {
  const { registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const linkedEnv = EnvironmentId.make("linked-vm");
  const linkedThreadId = ThreadId.make("worker-uncached");
  const localChildId = ThreadId.make("local-child");
  const localWire = {
    environmentId: HERE.environmentId,
    id: localChildId,
    title: "Local worker",
    projectId: ProjectId.make("essay-project"),
    lineage: {
      rootThreadId: HERE.threadId,
      parentThreadId: HERE.threadId,
      relationshipToParent: "subagent",
    },
  };
  state.local = { ...localWire, source: localWire };
  let linkedConnected = false;
  appAtomRegistry.set(state.peerLinkNamesAtom, AsyncResult.initial());
  const originalGet = appAtomRegistry.get.bind(appAtomRegistry);
  using _spy = vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) => {
    if (atom === environmentPresentations.presentationsAtom) {
      return new Map([
        [HERE.environmentId, { connection: { phase: "connected" } }],
        ...(linkedConnected ? [[linkedEnv, { connection: { phase: "connected" } }] as const] : []),
      ]) as never;
    }
    return originalGet(atom);
  });

  await using screen = await render(
    <RegistryContext value={registry}>
      <ThreadContextChip
        record={{
          environmentId: linkedEnv,
          threadId: linkedThreadId,
          title: "Uncached worker",
        }}
        panelRef={HERE}
      />
      <ThreadContextChip
        record={{
          environmentId: HERE.environmentId,
          threadId: localChildId,
          title: "Local worker",
        }}
        panelRef={HERE}
      />
    </RegistryContext>,
    { router: "/environment/here" },
  );
  // No cached peer link yet: middle-click resolves asynchronously via peer link to /linked/... main view.
  const chip = screen.getByRole("link", { name: "Thread, Uncached worker" });
  const linkEl = chip.element();
  linkEl.dispatchEvent(new MouseEvent("mousedown", { button: 1, bubbles: true, cancelable: true }));
  linkEl.dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
  appAtomRegistry.set(
    state.peerLinkNamesAtom,
    AsyncResult.success({ links: [{ environmentId: linkedEnv, label: "fs-17" }] }),
  );
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(
      `/linked/environment/${linkedEnv}/${linkedThreadId}`,
    ),
  );

  // Clicking a local subagent chip on the same route invalidates an in-flight uncached cross-env open.
  appAtomRegistry.set(state.peerLinkNamesAtom, AsyncResult.initial());
  const beforeLocalSupersede = state.pendingLinkedOpens.length;
  linkEl.dispatchEvent(new MouseEvent("click", { button: 0, bubbles: true, cancelable: true }));
  expect(state.pendingLinkedOpens).toHaveLength(beforeLocalSupersede + 1);
  const supersededByLocal = state.pendingLinkedOpens.at(-1)!;
  await screen.getByRole("link", { name: "Thread, Local worker" }).click();
  appAtomRegistry.set(
    state.peerLinkNamesAtom,
    AsyncResult.success({ links: [{ environmentId: linkedEnv, label: "fs-17" }] }),
  );
  await supersededByLocal;
  await Promise.resolve();
  expect(panel()).toMatchObject({
    isOpen: true,
    activeSurfaceId: `thread:${localChildId}`,
    surfaces: [{ kind: "thread", threadId: localChildId }],
  });

  // Right-clicking a cross-env chip whose machine connects while the menu is open re-checks live state.
  state.subagents = [{ remoteChild: { environmentId: linkedEnv, threadId: linkedThreadId } }];
  const menuChoice = Promise.withResolvers<string | null>();
  const menuShown = Promise.withResolvers<void>();
  using _apiSpy = vi.spyOn(readLocalApi()!.contextMenu, "show").mockImplementation((() => {
    menuShown.resolve();
    return menuChoice.promise;
  }) as never);
  linkEl.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  await menuShown.promise;
  linkedConnected = true;
  menuChoice.resolve("panel");
  await vi.waitFor(() =>
    expect(panel()).toMatchObject({
      isOpen: true,
      activeSurfaceId: `thread:${linkedEnv}:${linkedThreadId}`,
    }),
  );

  // Navigate elsewhere before an async uncached click settles: the stale click must neither open the panel nor navigate.
  linkedConnected = false;
  useRightPanelStore.setState({ byThreadKey: {} });
  appAtomRegistry.set(state.peerLinkNamesAtom, AsyncResult.initial());
  await screen.router?.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: "environment", threadId: "other-thread" },
  });
  const beforeRouteSupersede = state.pendingLinkedOpens.length;
  linkEl.dispatchEvent(new MouseEvent("click", { button: 0, bubbles: true, cancelable: true }));
  expect(state.pendingLinkedOpens).toHaveLength(beforeRouteSupersede + 1);
  const supersededByRoute = state.pendingLinkedOpens.at(-1)!;
  await screen.router?.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: "environment", threadId: "stayed-here" },
  });
  appAtomRegistry.set(
    state.peerLinkNamesAtom,
    AsyncResult.success({ links: [{ environmentId: linkedEnv, label: "fs-17" }] }),
  );
  await supersededByRoute;
  await Promise.resolve();
  expect(screen.router?.state.location.pathname).toBe("/environment/stayed-here");
  expect(panel().surfaces).toEqual([]);
});
