import * as Cause from "effect/Cause";
import type { Atom } from "effect/reactivity";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { botLaneThreadIdFor, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  childThreadInputs: [] as EnvironmentThreadShell[],
  shells: new Map<string, EnvironmentThreadShell>(),
  connectedEnvironmentIdsAtom: null as unknown as Atom.Writable<readonly EnvironmentId[]>,
  serverConfigsAtom: null as unknown as Atom.Writable<
    ReadonlyMap<
      EnvironmentId,
      { readonly settings: { readonly botEnabled: boolean; readonly botThreadId: ThreadId | null } }
    >
  >,
  switchRef: (async () => undefined) as (input: unknown) => Promise<unknown>,
  threadActions: {} as Record<string, unknown>,
}));

vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: (() => true) as never,
  readEnvironmentScope: (() => true) as never,
}));

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => (input: unknown) => state.switchRef(input)) as never,
}));

vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() => (input: unknown) => state.switchRef(input)) as never,
}));

vi.mock(import("../../hooks/useThreadActions"), async (importOriginal) => ({
  ...(await importOriginal()),
  useThreadActions: (() => state.threadActions) as never,
  useMarkThreadVisited: (() => () => undefined) as never,
}));

vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useChildThreadInputs: (() => state.childThreadInputs) as never,
  readThreadShell: ((ref: { environmentId: EnvironmentId; threadId: ThreadId }) =>
    state.shells.get(scopedThreadKey(ref)) ?? null) as never,
}));

vi.mock(import("../../state/presentation"), async (importOriginal) => {
  const original = await importOriginal();
  const { Atom: EffectAtom } = await import("effect/reactivity");
  state.connectedEnvironmentIdsAtom = EffectAtom.keepAlive(
    EffectAtom.make<readonly EnvironmentId[]>([]),
  );
  return {
    ...original,
    environmentSummaries: {
      ...original.environmentSummaries,
      connectedEnvironmentIdsAtom: state.connectedEnvironmentIdsAtom,
    },
  };
});

vi.mock(import("../../state/server"), async (importOriginal) => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  state.serverConfigsAtom = EffectAtom.keepAlive(
    EffectAtom.make<
      ReadonlyMap<
        EnvironmentId,
        {
          readonly settings: {
            readonly botEnabled: boolean;
            readonly botThreadId: ThreadId | null;
          };
        }
      >
    >(new Map()),
  );
  return {
    ...(await importOriginal()),
    environmentServerConfigsAtom: state.serverConfigsAtom as never,
  };
});

import { render } from "../../../test/render";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import type { OpenRelatedThreadOptions } from "../../lib/sideChatPane";
import { isMacPlatform } from "../../lib/utils";
import { linkedThreadSurface } from "../../linkedThreadSurface";
import {
  selectThreadRightPanelState,
  threadSurfaceId,
  useRightPanelStore,
} from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useThreadLifecycle } from "./useThreadLifecycle";

const environmentId = EnvironmentId.make("environment:test");

function setup() {
  state.childThreadInputs = [];
  state.shells = new Map();
  appAtomRegistry.set(state.connectedEnvironmentIdsAtom, []);
  appAtomRegistry.set(state.serverConfigsAtom, new Map());
  state.switchRef = async () => undefined;
  state.threadActions = {};
}

function threadInput(threadId: string, branch: string) {
  const ref = scopeThreadRef(environmentId, ThreadId.make(threadId));
  const thread = { id: ref.threadId, environmentId, branch, worktreePath: null };
  return {
    routeThreadKey: scopedThreadKey(ref),
    activeThread: thread as never,
    activeThreadId: ref.threadId,
    activeThreadRef: ref,
    threadDetailRef: ref,
    activeThreadKey: scopedThreadKey(ref),
    localCheckoutBranchMismatch: { threadBranch: branch, currentBranch: "main" },
  };
}

type ThreadInput = ReturnType<typeof threadInput>;
type Shortcuts = ReturnType<typeof useThreadLifecycle>["shortcuts"];

it.each([
  { remote: false, approval: false, link: "Open question" },
  { remote: true, approval: true, link: "Open approval" },
])(
  "opens the child in the side panel, or main view with modifier ($remote, $link)",
  async ({ remote, approval, link }) => {
    setup();
    useRightPanelStore.setState(useRightPanelStore.getInitialState());
    const parent = threadInput("parent", "main");
    const childEnvironmentId = remote ? EnvironmentId.make("remote") : environmentId;
    const childId = ThreadId.make("child");
    state.childThreadInputs = [
      {
        id: childId,
        environmentId: childEnvironmentId,
        title: "Child",
        hasPendingApprovals: approval,
        lineage: { sideChat: false },
      } as EnvironmentThreadShell,
    ];
    await using screen = await render(
      <RestoreBranchHarness
        thread={parent}
        currentRouteThreadKeyRef={{ current: parent.routeThreadKey }}
        refreshGitStatus={() => undefined}
        focusComposer={() => undefined}
      />,
      { router: "/environment:test/parent" },
    );
    const button = screen.getByRole("button", { name: link, exact: true });
    await button.click();
    await vi.waitFor(() =>
      expect(
        selectThreadRightPanelState(
          useRightPanelStore.getState().byThreadKey,
          parent.activeThreadRef,
        ),
      ).toMatchObject({
        isOpen: true,
        activeSurfaceId: threadSurfaceId(
          parent.activeThreadRef,
          scopeThreadRef(childEnvironmentId, childId),
        ),
        surfaces: [
          {
            kind: "thread",
            threadId: childId,
            ...(remote ? { environmentId: childEnvironmentId } : {}),
          },
        ],
      }),
    );
    expect(screen.router?.state.location.pathname).toBe("/environment:test/parent");

    await button.click({ modifiers: [isMacPlatform(navigator.platform) ? "Meta" : "Control"] });
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe(
        `/${encodeURIComponent(childEnvironmentId)}/child`,
      ),
    );
  },
);

function RestoreBranchHarness(props: {
  readonly thread: ThreadInput;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly refreshGitStatus: () => void;
  readonly focusComposer: () => void;
  readonly shell?: EnvironmentThreadShell;
  readonly onShortcuts?: (shortcuts: Shortcuts) => void;
  readonly resetLocalDispatch?: () => void;
  readonly setThreadError?: (threadId: ThreadId | null, error: string | null) => void;
  readonly openRelatedTarget?: {
    readonly environmentId?: EnvironmentId;
    readonly threadId: ThreadId;
    readonly intent?: SideThreadOpenIntent;
    readonly options?: OpenRelatedThreadOptions;
  };
}) {
  const lifecycle = useThreadLifecycle({
    ...props.thread,
    environmentId,
    currentRouteThreadKeyRef: props.currentRouteThreadKeyRef,
    canOperateThread: true,
    clientSettingsHydrated: true,
    activeThreadShell: props.shell ?? null,
    threadDriver: null,
    limitRecoveryHoldsSnooze: false,
    activeLatestRun: null as never,
    activeProjectCwd: "/repo",
    serverConfig: props.shell ? ({} as never) : null,
    runtimeMode: "full-access" as never,
    isWorking: false,
    runIsLive: false,
    pendingBackgroundTasks: [{ taskId: "background-command", kind: "command" }] as never,
    turnItems: [],
    activePendingApproval: null as never,
    activePendingUserInput: null as never,
    gitStatusQuery: { refresh: props.refreshGitStatus },
    nowMinute: "",
    composerRef: {
      current: {
        focusAtEnd: props.focusComposer,
        getSendContext: () => ({ providerAvailable: true, selectedModelSelection: null }),
      },
    } as never,
    composerDraftTarget: { kind: "thread", ref: props.thread.activeThreadRef } as never,
    sendInFlightRef: { current: false },
    setOptimisticUserMessages: () => undefined,
    setThreadError: props.setThreadError ?? (() => undefined),
    clearUsageLimitsFor: () => undefined,
    beginLocalDispatch: () => undefined,
    resetLocalDispatch: props.resetLocalDispatch ?? (() => undefined),
    scrollToEnd: () => undefined,
    persistThreadSettingsForNextTurn: async () => ({ _tag: "Success", value: undefined }) as never,
  });
  props.onShortcuts?.(lifecycle.shortcuts);
  return (
    <>
      {lifecycle.childInputNow?.description}
      {lifecycle.childInputNow?.actions}
      {lifecycle.workNow?.actions}
      <button
        type="button"
        disabled={lifecycle.isRestoringThreadBranch}
        onClick={lifecycle.handleSwitchCheckoutToThreadStable}
      >
        {lifecycle.isRestoringThreadBranch ? "Restoring..." : "Restore branch"}
      </button>
      <button
        type="button"
        onClick={() => void lifecycle.sendStandaloneCommand("/goal clear", "Failed")}
      >
        Clear goal
      </button>
      {props.openRelatedTarget ? (
        <button
          type="button"
          onClick={() =>
            void lifecycle.onOpenRelatedThreadStable(
              props.openRelatedTarget!.threadId,
              props.openRelatedTarget!.environmentId,
              props.openRelatedTarget!.intent,
              props.openRelatedTarget!.options,
            )
          }
        >
          Open sender thread
        </button>
      ) : null}
    </>
  );
}

it.each(["a", "b", "navigation"] as const)(
  "isolates restore completion and queued focus for %s",
  async (scenario) => {
    const first = scenario === "b" ? "b" : "a";
    setup();
    const completions: Array<(result: unknown) => void> = [];
    const switchRef = vi.fn(() => new Promise<unknown>((resolve) => completions.push(resolve)));
    state.switchRef = switchRef;
    const threadA = threadInput("thread:a", "feature-a");
    const threadB = threadInput("thread:b", "feature-b");
    const currentRouteThreadKeyRef = { current: threadA.routeThreadKey };
    const refreshGitStatus = vi.fn();
    const focusComposer = vi.fn();
    const harness = (thread: ThreadInput) => (
      <RestoreBranchHarness
        thread={thread}
        currentRouteThreadKeyRef={currentRouteThreadKeyRef}
        refreshGitStatus={refreshGitStatus}
        focusComposer={focusComposer}
      />
    );
    await using screen = await render(harness(threadA));
    const focusFrames: FrameRequestCallback[] = [];
    using _frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      focusFrames.push(callback);
      return 0;
    });

    await page.getByRole("button", { name: "Restore branch" }).click();
    await expect.element(page.getByRole("button", { name: "Restoring..." })).toBeDisabled();

    // ChatView stays mounted across server threads, so the hook sees thread B in place.
    currentRouteThreadKeyRef.current = threadB.routeThreadKey;
    await screen.rerender(harness(threadB));
    await expect.element(page.getByRole("button", { name: "Restore branch" })).toBeEnabled();
    await page.getByRole("button", { name: "Restore branch" }).click();
    expect(switchRef).toHaveBeenLastCalledWith(
      expect.objectContaining({ input: { cwd: "/repo", refName: "feature-b" } }),
    );

    // Back on thread A, its own restore is still pending, so it can't start a second one.
    currentRouteThreadKeyRef.current = threadA.routeThreadKey;
    await screen.rerender(harness(threadA));
    await expect.element(page.getByRole("button", { name: "Restoring..." })).toBeDisabled();
    currentRouteThreadKeyRef.current = threadB.routeThreadKey;
    await screen.rerender(harness(threadB));

    const completed = first === "a" ? threadA : threadB;
    const pending = first === "a" ? threadB : threadA;
    currentRouteThreadKeyRef.current = pending.routeThreadKey;
    await screen.rerender(harness(pending));
    completions[first === "a" ? 0 : 1]!({
      _tag: "Success",
      value: { refName: completed.localCheckoutBranchMismatch.threadBranch },
    });
    await vi.waitFor(() => expect(refreshGitStatus).toHaveBeenCalledOnce());
    expect(focusComposer).not.toHaveBeenCalled();
    await expect.element(page.getByRole("button", { name: "Restoring..." })).toBeDisabled();
    expect(switchRef).toHaveBeenCalledTimes(2);

    completions[first === "a" ? 1 : 0]!({
      _tag: "Success",
      value: { refName: pending.localCheckoutBranchMismatch.threadBranch },
    });
    await expect.element(page.getByRole("button", { name: "Restore branch" })).toBeEnabled();
    expect(refreshGitStatus).toHaveBeenCalledTimes(2);
    expect(focusComposer).not.toHaveBeenCalled();
    expect(focusFrames).toHaveLength(1);
    if (scenario === "navigation") {
      currentRouteThreadKeyRef.current = completed.routeThreadKey;
      await screen.rerender(harness(completed));
    }
    focusFrames[0]!(0);
    expect(focusComposer).toHaveBeenCalledTimes(scenario === "navigation" ? 0 : 1);
  },
);

it.each(["Success", "Failure"] as const)(
  "keeps background stop requests per thread after %s",
  async (outcome) => {
    setup();
    const completions: Array<(result: unknown) => void> = [];
    state.switchRef = vi.fn(() => new Promise((resolve) => completions.push(resolve)));
    const threadA = threadInput("thread:a", "feature-a");
    const threadB = threadInput("thread:b", "feature-b");
    const currentRouteThreadKeyRef = { current: threadA.routeThreadKey };
    const harness = (thread: ThreadInput) => (
      <RestoreBranchHarness
        thread={thread}
        currentRouteThreadKeyRef={currentRouteThreadKeyRef}
        refreshGitStatus={() => undefined}
        focusComposer={() => undefined}
      />
    );
    await using screen = await render(harness(threadA));
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect.element(page.getByRole("button", { name: "Stopping..." })).toBeDisabled();
    await screen.rerender(harness(threadB));
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await screen.rerender(harness(threadA));
    await expect.element(page.getByRole("button", { name: "Stopping..." })).toBeDisabled();
    completions[0]!(
      outcome === "Success"
        ? { _tag: "Success", value: undefined }
        : { _tag: "Failure", cause: Cause.fail(new Error("stop failed")) },
    );
    if (outcome === "Success") {
      await expect.element(page.getByRole("button", { name: "Stopping..." })).toBeDisabled();
    } else {
      await expect.element(page.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
    }
    await screen.rerender(harness(threadB));
    await expect.element(page.getByRole("button", { name: "Stopping..." })).toBeDisabled();
    expect(state.switchRef).toHaveBeenCalledTimes(2);
    completions[1]!({ _tag: "Success", value: undefined });
  },
);

it.each([{ switchThread: false, resets: 1 }])(
  "a failed goal command resets the local send only on its own thread (switch: $switchThread)",
  async ({ switchThread, resets }) => {
    setup();
    const completions: Array<(result: unknown) => void> = [];
    state.switchRef = vi.fn(() => new Promise((resolve) => completions.push(resolve)));
    const resetLocalDispatch = vi.fn();
    const setThreadError = vi.fn();
    const threadA = threadInput("thread:a", "main");
    const threadB = threadInput("thread:b", "main");
    const currentRouteThreadKeyRef = { current: threadA.routeThreadKey };
    const harness = (thread: ThreadInput) => (
      <RestoreBranchHarness
        thread={thread}
        currentRouteThreadKeyRef={currentRouteThreadKeyRef}
        refreshGitStatus={() => undefined}
        focusComposer={() => undefined}
        resetLocalDispatch={resetLocalDispatch}
        setThreadError={setThreadError}
      />
    );
    await using screen = await render(harness(threadA));
    await page.getByRole("button", { name: "Clear goal" }).click();
    await vi.waitFor(() => expect(completions).toHaveLength(1));
    if (switchThread) {
      // ChatView stays mounted, so thread B's own send shares this local dispatch state.
      currentRouteThreadKeyRef.current = threadB.routeThreadKey;
      await screen.rerender(harness(threadB));
    }
    completions[0]!({ _tag: "Failure", cause: Cause.fail(new Error("clear failed")) });
    await vi.waitFor(() =>
      expect(setThreadError).toHaveBeenLastCalledWith(threadA.activeThreadId, "clear failed"),
    );
    expect(resetLocalDispatch).toHaveBeenCalledTimes(resets);
  },
);

it.each([
  {
    name: "active Bot router thread",
    threadId: ThreadId.make("bot:router-1"),
    archivedAt: null,
    expectedPathname: "/bot",
    expectedSearch: { env: environmentId },
  },
  {
    name: "active Bot supervision lane thread",
    threadId: botLaneThreadIdFor(ThreadId.make("thread:supervised")),
    archivedAt: null,
    expectedPathname: "/bot",
    expectedSearch: {
      env: environmentId,
      view: "lanes",
      lane: ThreadId.make("thread:supervised"),
    },
  },
  {
    name: "archived Bot router thread",
    threadId: ThreadId.make("bot:router-1"),
    archivedAt: "2026-12-23T10:00:00Z",
    expectedPathname: `/${encodeURIComponent(environmentId)}/${encodeURIComponent("bot:router-1")}`,
    expectedSearch: {},
  },
])(
  "routes $name to its canonical page when opened from a related thread",
  async ({ threadId, archivedAt, expectedPathname, expectedSearch }) => {
    setup();
    const botThreadId = ThreadId.make("bot:router-1");
    appAtomRegistry.set(state.connectedEnvironmentIdsAtom, [environmentId]);
    appAtomRegistry.set(
      state.serverConfigsAtom,
      new Map([[environmentId, { settings: { botEnabled: true, botThreadId } }]]),
    );
    state.shells.set(scopedThreadKey(scopeThreadRef(environmentId, threadId)), {
      id: threadId,
      environmentId,
      title: "Bot",
      archivedAt,
      deletedAt: null,
      lineage: { sideChat: false, parentThreadId: null, relationshipToParent: null },
    } as EnvironmentThreadShell);

    const current = threadInput("thread:worker", "main");
    await using screen = await render(
      <RestoreBranchHarness
        thread={current}
        currentRouteThreadKeyRef={{ current: current.routeThreadKey }}
        refreshGitStatus={() => undefined}
        focusComposer={() => undefined}
        openRelatedTarget={{ environmentId, threadId }}
      />,
      { router: `/${encodeURIComponent(environmentId)}/thread:worker` },
    );

    await screen.getByRole("button", { name: "Open sender thread", exact: true }).click();
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe(expectedPathname);
      expect(screen.router?.state.location.search).toEqual(expectedSearch);
    });
  },
);

it("opens a delegated subagent in the side panel but navigates to main view for a direct delegatedFrom parent", async () => {
  setup();
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  const remoteEnv = EnvironmentId.make("remote");
  const parentId = ThreadId.make("thread:parent");
  const childId = ThreadId.make("thread:child");
  const remoteChildId = ThreadId.make("thread:remote-child");
  appAtomRegistry.set(state.connectedEnvironmentIdsAtom, [environmentId]);
  const parentShell = {
    id: parentId,
    environmentId,
    title: "Parent",
    archivedAt: null,
    deletedAt: null,
    lineage: { sideChat: false, parentThreadId: null, relationshipToParent: null },
    delegatedFrom: {
      environmentId: remoteEnv,
      threadId: ThreadId.make("thread:grandparent"),
      title: "Grandparent",
    },
  } as EnvironmentThreadShell;
  const childShell = {
    id: childId,
    environmentId,
    title: "Delegated child",
    archivedAt: null,
    deletedAt: null,
    lineage: { sideChat: false, parentThreadId: null, relationshipToParent: null },
    delegatedFrom: {
      environmentId,
      threadId: parentId,
      title: "Parent",
    },
  } as EnvironmentThreadShell;
  state.shells.set(scopedThreadKey(scopeThreadRef(environmentId, parentId)), parentShell);
  state.shells.set(scopedThreadKey(scopeThreadRef(environmentId, childId)), childShell);

  const current = threadInput("thread:parent", "main");
  await using screen = await render(
    <RestoreBranchHarness
      thread={current}
      shell={parentShell}
      currentRouteThreadKeyRef={{ current: current.routeThreadKey }}
      refreshGitStatus={() => undefined}
      focusComposer={() => undefined}
      openRelatedTarget={{ environmentId, threadId: childId }}
    />,
    { router: `/${encodeURIComponent(environmentId)}/thread:parent` },
  );
  await screen.getByRole("button", { name: "Open sender thread", exact: true }).click();
  await vi.waitFor(() =>
    expect(
      selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        current.activeThreadRef,
      ),
    ).toMatchObject({
      isOpen: true,
      activeSurfaceId: threadSurfaceId(
        current.activeThreadRef,
        scopeThreadRef(environmentId, childId),
      ),
    }),
  );
  expect(screen.router?.state.location.pathname).toBe(
    `/${encodeURIComponent(environmentId)}/thread:parent`,
  );

  // An unconnected linked environment's child opens as a read-only linked tab in the side panel.
  await screen.rerender(
    <RestoreBranchHarness
      thread={current}
      shell={parentShell}
      currentRouteThreadKeyRef={{ current: current.routeThreadKey }}
      refreshGitStatus={() => undefined}
      focusComposer={() => undefined}
      openRelatedTarget={{ environmentId: remoteEnv, threadId: remoteChildId }}
    />,
  );
  await screen.getByRole("button", { name: "Open sender thread", exact: true }).click();
  const linkedSurface = linkedThreadSurface({
    viaEnvironmentId: environmentId,
    environmentId: remoteEnv,
    threadId: remoteChildId,
    label: remoteEnv,
    title: null,
  });
  await vi.waitFor(() =>
    expect(
      selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        current.activeThreadRef,
      ),
    ).toMatchObject({
      isOpen: true,
      activeSurfaceId: linkedSurface.id,
    }),
  );

  // Opening this thread's own delegatedFrom parent navigates to main view instead of nesting it in the panel.
  const childInput = threadInput("thread:child", "main");
  await screen.rerender(
    <RestoreBranchHarness
      thread={childInput}
      shell={childShell}
      currentRouteThreadKeyRef={{ current: childInput.routeThreadKey }}
      refreshGitStatus={() => undefined}
      focusComposer={() => undefined}
      openRelatedTarget={{ environmentId, threadId: parentId }}
    />,
  );
  await screen.getByRole("button", { name: "Open sender thread", exact: true }).click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(
      `/${encodeURIComponent(environmentId)}/${encodeURIComponent(parentId)}`,
    ),
  );
  expect(
    selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      childInput.activeThreadRef,
    ).surfaces,
  ).toEqual([]);
});

it("honors verifyTarget intent for subagent, linked, and regular related threads", async () => {
  setup();
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  const remoteEnv = EnvironmentId.make("remote");
  const parentId = ThreadId.make("thread:parent");
  const childId = ThreadId.make("thread:child");
  const peerId = ThreadId.make("thread:peer");
  const remoteChildId = ThreadId.make("thread:remote-child");
  appAtomRegistry.set(state.connectedEnvironmentIdsAtom, [environmentId]);
  const childShell = {
    id: childId,
    environmentId,
    title: "Delegated child",
    archivedAt: null,
    deletedAt: null,
    lineage: { sideChat: false, parentThreadId: parentId, relationshipToParent: "subagent" },
  } as EnvironmentThreadShell;
  const peerShell = {
    id: peerId,
    environmentId,
    title: "Peer thread",
    archivedAt: null,
    deletedAt: null,
    lineage: { sideChat: false, parentThreadId: null, relationshipToParent: null },
  } as EnvironmentThreadShell;
  state.shells.set(scopedThreadKey(scopeThreadRef(environmentId, childId)), childShell);
  state.shells.set(scopedThreadKey(scopeThreadRef(environmentId, peerId)), peerShell);

  const current = threadInput("thread:parent", "main");
  // Alternate click on a subagent sender navigates to main view instead of panel.
  await using screen = await render(
    <RestoreBranchHarness
      thread={current}
      currentRouteThreadKeyRef={{ current: current.routeThreadKey }}
      refreshGitStatus={() => undefined}
      focusComposer={() => undefined}
      openRelatedTarget={{
        environmentId,
        threadId: childId,
        intent: "alternate",
        options: { verifyTarget: true },
      }}
    />,
    { router: `/${encodeURIComponent(environmentId)}/thread:parent` },
  );
  await screen.getByRole("button", { name: "Open sender thread", exact: true }).click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(
      `/${encodeURIComponent(environmentId)}/${encodeURIComponent(childId)}`,
    ),
  );
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, current.activeThreadRef)
      .surfaces,
  ).toEqual([]);

  // Panel intent with verifyTarget on a regular non-subagent peer thread still navigates to main view.
  await screen.rerender(
    <RestoreBranchHarness
      thread={current}
      currentRouteThreadKeyRef={{ current: current.routeThreadKey }}
      refreshGitStatus={() => undefined}
      focusComposer={() => undefined}
      openRelatedTarget={{
        environmentId,
        threadId: peerId,
        intent: "panel",
        options: { verifyTarget: true },
      }}
    />,
  );
  await screen.getByRole("button", { name: "Open sender thread", exact: true }).click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(
      `/${encodeURIComponent(environmentId)}/${encodeURIComponent(peerId)}`,
    ),
  );
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, current.activeThreadRef)
      .surfaces,
  ).toEqual([]);

  // Alternate click with verifyTarget on a linked remote thread navigates to /linked/... main view.
  await screen.rerender(
    <RestoreBranchHarness
      thread={current}
      currentRouteThreadKeyRef={{ current: current.routeThreadKey }}
      refreshGitStatus={() => undefined}
      focusComposer={() => undefined}
      openRelatedTarget={{
        environmentId: remoteEnv,
        threadId: remoteChildId,
        intent: "alternate",
        options: { verifyTarget: true },
      }}
    />,
  );
  await screen.getByRole("button", { name: "Open sender thread", exact: true }).click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(
      `/linked/${encodeURIComponent(environmentId)}/${remoteEnv}/${encodeURIComponent(remoteChildId)}`,
    ),
  );
});
