import { RegistryContext } from "@effect/atom-react";
import { VerifiedRuns } from "./work-items/VerifiedRuns";
import { WorkItemDetailPanel } from "./work-items/WorkItemsPage";
import { recordServerClock } from "@t3tools/client-runtime/clock";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  botLaneThreadIdFor,
  DEFAULT_VERIFICATION_BUDGET,
  EnvironmentId,
  ExecutionResourceId,
  IsoDateTime,
  MessageId,
  NodeId,
  NonNegativeInt,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RepositoryStoreId,
  RunId,
  ThreadId,
  TurnItemId,
  WorkspaceRevisionId,
  WorkspaceRootId,
  VerificationAttemptId,
  type WorkItem,
  type VerificationStartInput,
  type VerificationApproveSpecInput,
  type VerificationGetAttemptLogInput,
  type VerificationReverifyInput,
  WorkItemId,
  VerificationRunId,
  WS_METHODS,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadLaunchInput,
  type ProjectReadFileInput,
  type ThreadWorkspaceRevision,
  type VcsStatusStreamEvent,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import appCss from "~/index.css?inline";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { DraftId, readComposerDraftPrompt, useComposerDraftStore } from "~/composerDraftStore";
import { environmentCatalog } from "~/connection/catalog";
import { CHAT_HEADER_PINNED_SHORTCUTS_STORAGE_KEY } from "~/components/chat/PanelLayoutControls";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useDiffPanelStore } from "~/diffPanelStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import {
  addPreparingComposerImages,
  getPreparingComposerImages,
  removePreparingComposerImages,
} from "~/components/chat/preparingComposerImages";
import { buildAskAboutPullRequestHandoff } from "~/components/pullRequest/pullRequestDetail.logic";
import { writeHandoffToComposer } from "~/components/pullRequest/usePullRequestActions";
import { openThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import { environmentThreadDetails } from "~/state/threads";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  assistantItem,
  dispatchedCommands,
  emitThreadEvent,
  installFakeEnvironment,
  rejectPendingCommand,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { trackPendingWorkspaceDefault } from "~/lib/draftWorkspaceDefaults";
import { act, render, stubGlobal } from "../../test/render";

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

/** Accepts every attachment upload without sending its bytes, until disposed. */
function acceptAttachmentUploads(): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // Sending verifies each ready upload still exists on the server.
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

// One input event, where typing a key at a time takes seconds on a loaded CI runner.
const insertText = (text: string) => cdp().send("Input.insertText", { text });

/** Holds every call to `method` until `release`, then ends it with `end`, until disposed. */
class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

function holdRpc<Input>(method: string, end: Effect.Effect<never, Error>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    calls.push(input);
    return Effect.promise(() => held).pipe(Effect.andThen(end));
  });
  return { calls, release, [Symbol.dispose]: () => answer[Symbol.dispose]() };
}

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Null runs the real compression; a test sets it to hold an image in preparation.
const compression = vi.hoisted(() => ({ gate: null as Promise<void> | null }));
vi.mock(import("~/lib/imageCompression"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    prepareImageForAttachment: async (...args) => {
      await compression.gate;
      return actual.prepareImageForAttachment(...args);
    },
  };
});

async function openApp(entry: string) {
  const router = getRouter(createMemoryHistory({ initialEntries: [entry] }));
  await router.load();
  const app = await render(<AppRoot router={router} />, { router: false });
  return {
    router,
    [Symbol.asyncDispose]: () => app[Symbol.asyncDispose](),
  };
}

it("a new draft does not load its reserved thread before the server lists it", async () => {
  using _environment = installFakeEnvironment([]);
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-27443");
  const threadId = ThreadId.make("thread-27443");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  // A 404 here marks the thread deleted, and the view never loads it once the send creates it.
  expect(threadRequests).toEqual([]);
});

function hostClockAhead(aheadMs: number): Disposable {
  recordServerClock(ENVIRONMENT_ID, {
    serverTimeMs: aheadMs,
    requestedAtMs: 0,
    receivedAtMs: 0,
  });
  return {
    [Symbol.dispose]: () =>
      recordServerClock(ENVIRONMENT_ID, {
        serverTimeMs: undefined,
        requestedAtMs: 0,
        receivedAtMs: 0,
      }),
  };
}

it("a first New worktree send reaches launch while Git status is pending", async () => {
  using _environment = installFakeEnvironment([]);
  using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  using launch = holdRpc<OrchestrationV2ThreadLaunchInput>(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-git-status-pending");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-git-status-pending"),
      envMode: "worktree",
      workspaceExplicit: true,
    });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  using _hostClock = hostClockAhead(120_000);
  await userEvent.click(editor);
  await insertText("Start without waiting for status");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
  expect(launch.calls[0]?.workspaceStrategy).toEqual({ type: "worktree" });
  const projectCheck = page.getByText("Check project and base branch", { exact: true }).first();
  await expect.element(projectCheck).toBeVisible();
  const setup = page.getByRole("region", { name: "Worktree setup" });
  await expect.element(setup.getByText("Check out files")).toBeVisible();
  await expect.element(setup.getByText("Start agent")).toBeVisible();
  await expect.element(setup.getByText(/^\d\.\ds$/).first()).toBeVisible();
  await userEvent.click(setup.getByRole("button", { name: "Details" }));
  await expect.element(setup.getByText("Project", { exact: true })).toBeVisible();
  launch.release();
  await expect.element(projectCheck).not.toBeInTheDocument();
  await expect.element(editor).toHaveTextContent("Start without waiting for status");
});

it("reports a first send that stopped because the user left, and keeps the draft", async () => {
  using _environment = installFakeEnvironment([]);
  const workspace = Promise.withResolvers<{
    envMode: "local" | "worktree";
    startFromOrigin: boolean;
  }>();
  // A worktree launch waits for the project's layout commands.
  using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  const draftId = DraftId.make("draft-leave-after-send");
  const projectRef = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);
  const other = threadWithHistory("leave-after-send-other", 1);
  useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, draftId, {
    threadId: ThreadId.make("thread-leave-after-send"),
    envMode: "local",
  });
  using _refs = answerRpc(WS_METHODS.vcsListRefs, () =>
    Effect.succeed({
      refs: [],
      isRepo: true,
      hasPrimaryRemote: false,
      nextCursor: null,
      totalCount: 0,
    }),
  );
  const launch = vi.fn(() => Effect.never);
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, launch);
  await using app = await openApp(`/draft/${draftId}`);
  trackPendingWorkspaceDefault(
    draftId,
    projectRef,
    { envMode: "local", startFromOrigin: false },
    workspace.promise,
  );
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await insertText("send after leaving");
  await userEvent.keyboard("{Enter}");
  await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await vi.waitFor(() =>
    expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${other.id}`),
  );
  workspace.resolve({ envMode: "worktree", startFromOrigin: false });
  await expect.element(page.getByText("Message not sent")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Open draft", exact: true }));
  await expect.element(editor).toHaveTextContent("send after leaving");
  expect(launch).not.toHaveBeenCalled();

  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
  await expect.element(page.getByText("Message not sent")).not.toBeInTheDocument();
});

it("keeps diagnostic text and preparing images when debugging cannot proceed", async () => {
  using _environment = installFakeEnvironment([], {
    capabilities: { runtimeDebug: true },
    settings: { runtimeDebugEnabled: true },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-debug-wait");
  const projectRef = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);
  const local = { envMode: "local", startFromOrigin: false } as const;
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(projectRef, draftId, {
    threadId: ThreadId.make("thread-debug-wait"),
    ...local,
  });
  const launch = vi.fn(() => Effect.never);
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, launch);
  await using _app = await openApp(`/draft/${draftId}`);
  const debug = page.getByRole("button", { name: "Debug", exact: true });
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(debug);
  await userEvent.fill(page.getByLabelText("Target instance (required)"), "local");
  await userEvent.click(editor);
  await insertText("diagnostic report");
  const image = { id: "image", name: "shot.png", file: new File([PNG], "shot.png"), hidden: false };
  addPreparingComposerImages(draftId, [image]);
  try {
    await userEvent.keyboard("{Enter}");
    await expect
      .element(page.getByText(/^Debugging can't send while attached images/))
      .toBeVisible();
    expect(getPreparingComposerImages(draftId)).toEqual([image]);
    await expect.element(editor).toHaveTextContent("diagnostic report");
  } finally {
    removePreparingComposerImages(draftId, new Set([image.id]));
  }

  const workspace = Promise.withResolvers<typeof local>();
  trackPendingWorkspaceDefault(draftId, projectRef, local, workspace.promise);
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await userEvent.click(debug);
  workspace.resolve(local);
  await expect.element(page.getByText(/^Draft changed while preparing this message/)).toBeVisible();
  expect(launch).not.toHaveBeenCalled();
  expect(dispatchedCommands()).toEqual([]);
  await expect.element(editor).toHaveTextContent("diagnostic report");
});

it("a waiting send follows Auto balance to another machine, but not a project switch", async () => {
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const other = EnvironmentId.make("environment-render-other");
  using _environment = installFakeEnvironment([], {
    extraProjects: [{ id: ProjectId.make("project-docs"), title: "docs" }],
    repositoryIdentity: {
      canonicalKey: "github.com/render/render",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/render/render",
      },
    },
  });
  let busy = other;
  let reading: Promise<unknown> = Promise.resolve();
  using _resources = answerRpc(WS_METHODS.serverGetHostResources, (_input, environmentId) =>
    Effect.promise(() => reading).pipe(
      Effect.as({
        sampledAt: 0,
        cpuUtilization: environmentId === busy ? 0.9 : 0.1,
        cpuCount: 8,
        availableMemoryBytes: 8_000,
        totalMemoryBytes: 16_000,
      }),
    ),
  );
  const launchedOn: EnvironmentId[] = [];
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (_input, environmentId) => {
    launchedOn.push(environmentId);
    return Effect.never;
  });
  const draftId = DraftId.make("draft-auto-moves");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-auto-moves"),
      envMode: "local",
      workspaceExplicit: true,
    });
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(async () => {
    await runAtomCommand(appAtomRegistry, environmentCatalog.remove, other);
  });
  await using app = await openApp(`/draft/${draftId}`);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    loadBalancingEnabled: true,
  });
  const connectionId = "bearer:other";
  await runAtomCommand(
    appAtomRegistry,
    environmentCatalog.register,
    new BearerConnectionRegistration({
      target: new BearerConnectionTarget({ environmentId: other, label: "Other", connectionId }),
      profile: new BearerConnectionProfile({
        connectionId,
        environmentId: other,
        label: "Other",
        httpBaseUrl: "http://other.test",
        wsBaseUrl: "ws://other.test",
      }),
      credential: new BearerConnectionCredential({ token: "token" }),
    }),
  );
  const draft = () => useComposerDraftStore.getState().getDraftSession(draftId);
  await vi.waitFor(() => expect(draft()?.loadBalancedEnvironmentId).toBe(ENVIRONMENT_ID));
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("run where there is room");
  busy = ENVIRONMENT_ID;
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launchedOn).toEqual([other]));
  expect(page.getByText("Message not sent").query()).toBeNull();

  using _files = answerRpc(WS_METHODS.projectsReadFile, () =>
    Effect.succeed({
      relativePath: "t3.json",
      contents: "",
      byteLength: 0,
      truncated: false,
      exists: false,
    }),
  );
  const projectRef = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);
  const store = useComposerDraftStore.getState();
  const changedNotice = page.getByText(/^Draft changed while preparing this message/);
  for (const wait of ["pick", "base"] as const) {
    const switched = DraftId.make(`draft-project-switch-${wait}`);
    const loaded = Promise.withResolvers<void>();
    store.setProjectDraftThreadId(projectRef, switched, {
      threadId: ThreadId.make(`thread-project-switch-${wait}`),
      envMode: "worktree",
      workspaceExplicit: true,
      environmentSelection: "auto",
      loadBalancedEnvironmentId: ENVIRONMENT_ID,
    });
    // A model picked by hand moves along, so the switch itself is no edit.
    store.setModelSelection(
      switched,
      { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
      { explicit: true },
    );
    const listRefs = vi.fn((_input: never, _environmentId: EnvironmentId) =>
      Effect.promise(() => loaded.promise).pipe(Effect.as({ refs: [] })),
    );
    using _refs = answerRpc(WS_METHODS.vcsListRefs, listRefs);
    if (wait === "pick") reading = loaded.promise;
    await app.router.navigate({ to: "/draft/$draftId", params: { draftId: switched } });
    await expect.element(editor).toHaveTextContent("");
    await userEvent.click(editor);
    await insertText("start in the right place");
    await userEvent.keyboard("{Enter}");
    if (wait === "base")
      await vi.waitFor(() => expect(listRefs).toHaveBeenCalledWith(expect.anything(), other));
    await userEvent.click(page.getByRole("button", { name: "render", exact: true }));
    await userEvent.click(page.getByTestId("repository-picker-env-trigger"));
    const otherEnvOption = await vi.waitFor(() => {
      const match = page
        .getByTestId("repository-picker-env-option")
        .elements()
        .find((el) => el.getAttribute("data-environment-id") === other);
      expect(match).toBeDefined();
      return match!;
    });
    await userEvent.click(page.elementLocator(otherEnvOption));
    await userEvent.click(page.getByRole("button", { name: "Clear selection", exact: true }));
    await userEvent.click(page.getByRole("option", { name: /^docs/ }));
    await userEvent.click(page.getByRole("button", { name: "Use docs", exact: true }));
    await vi.waitFor(() => expect(store.getDraftSession(switched)?.environmentId).toBe(other));
    loaded.resolve();
    // The message was meant for the first project, so nothing may start in the picked one.
    await expect.element(changedNotice).toBeVisible();
    expect(launchedOn).toEqual([other]);
  }
});

it.each(["image only", "text with an image"] as const)(
  "a failed first send (%s) keeps the new draft and lets the user copy any failed message text",
  async (kind) => {
    using _environment = installFakeEnvironment([]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      uiLanguage: "en",
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const slug = kind.replaceAll(" ", "-");
    const draftId = DraftId.make(`draft-${slug}-refused`);
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
        threadId: ThreadId.make(`thread-${slug}-refused`),
      });
    // A refusal fails at once; an interrupted launch would wait for a reconnect and be resent.
    using launch = holdRpc(
      ORCHESTRATION_V2_WS_METHODS.launchThread,
      Effect.fail(new LaunchRefused()),
    );
    const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    // The send needs the project, which arrives with the shell snapshot.
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    // Each case starts blank, so the pasted image sits beside the text rather than inline.
    expect(editor.element().textContent).toBe("");
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(page.getByRole("button", { name: "Preview shot.png" })).toBeEnabled();
    if (kind === "text with an image") await insertText("Describe this");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
    await userEvent.keyboard("next draft");
    await expect.element(editor).toHaveTextContent("next draft");
    launch.release();

    await expect.element(page.getByText("Message not sent")).toBeVisible();
    await expect.element(editor).toHaveTextContent("next draft");
    if (kind === "image only") {
      // With no text there is nothing to copy.
      expect(page.getByText("Copy message", { exact: true }).query()).toBeNull();
      return;
    }

    const copied = new DataTransfer();
    using _copyText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockImplementation(async (text) => {
        copied.setData("text/plain", text);
      });
    using _copy = vi.spyOn(navigator.clipboard, "write").mockImplementation(async (items) => {
      for (const item of items) {
        for (const type of item.types) {
          const blob = await item.getType(type);
          if (type.startsWith("image/")) copied.items.add(new File([blob], "shot.png", { type }));
          else copied.setData(type, await blob.text());
        }
      }
    });
    await page.getByRole("button", { name: "Copy message", exact: true }).click();
    await vi.waitFor(() => expect(copied.getData("text/plain")).toContain("Describe this"));
    await editor.click();
    await act(() =>
      editor
        .element()
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: copied, bubbles: true, cancelable: true }),
        ),
    );
    expect(editor.element().textContent).toContain("Describe this");
    await vi.waitFor(() =>
      expect(page.getByRole("img", { name: "shot.png" }).elements()).toHaveLength(1),
    );
  },
);

it.each(["new", "existing"] as const)(
  "Enter while an image compresses shows a cancellable banner, cancels on edit or Esc, and still sends after leaving a %s thread",
  async (kind) => {
    const thread = threadWithHistory(`upload-wait-${kind}`, 1);
    const other = threadWithHistory(`upload-wait-other-${kind}`, 1);
    using _environment = installFakeEnvironment(kind === "existing" ? [thread, other] : [other], {
      acceptCommands: true,
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const draftId = DraftId.make(`draft-upload-wait-${kind}`);
    if (kind === "new") {
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
          threadId: thread.id,
        });
    }
    using launch = holdRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, Effect.interrupt);
    const router = getRouter(
      createMemoryHistory({
        initialEntries: [kind === "new" ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${thread.id}`],
      }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    const compressed = Promise.withResolvers<void>();
    compression.gate = compressed.promise;
    using _compression = { [Symbol.dispose]: () => (compression.gate = null) };
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );

    // Enter arms the send and shows the banner plus a disabled spinner button.
    await userEvent.keyboard("check image{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    const waitingButton = page.getByRole("button", { name: "Sending when ready", exact: true });
    await expect.element(waitingButton).toBeDisabled();
    await expect.element(waitingButton).toHaveAttribute("aria-busy", "true");

    // Typing disarms the queued send and keeps the edit.
    await userEvent.keyboard(" now");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();
    await expect.element(editor).toHaveTextContent("check image now");

    // Enter arms again; Esc cancels cleanly.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();

    // Enter arms again; leaving the thread still sends once the image is ready.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
    await expect.element(page.getByText(`Answer 0 for upload-wait-other-${kind}.`)).toBeVisible();

    compressed.resolve();
    await vi.waitFor(() => {
      if (kind === "new") {
        expect(launch.calls).toHaveLength(1);
      } else {
        expect(dispatchedCommands()).toContainEqual(
          expect.objectContaining({
            type: "message.dispatch",
            threadId: thread.id,
            attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
          }),
        );
      }
    });
    launch.release();
  },
);

it("a file picked after the phone composer collapses still attaches", async () => {
  const thread = threadWithHistory("thread-40993", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(390, 844);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  await expect.element(page.getByRole("button", { name: "Attach files" })).toBeVisible();
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  );
  expect(input).not.toBeNull();

  // Opening the native picker blurs the editor, which collapses the phone composer.
  (editor.element() as HTMLElement).blur();
  await expect.element(page.getByRole("button", { name: "Expand composer" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Attach files" })).toBeVisible();
  const files = new DataTransfer();
  files.items.add(new File([PNG], "picked.png", { type: "image/png" }));
  input!.files = files.files;
  input!.dispatchEvent(new Event("change", { bubbles: true }));

  await expect.element(page.getByRole("img", { name: "picked.png" })).toBeVisible();
});

it("a stashed prompt ending in a file chip restores with the chip", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-28338");
  const drafts = useComposerDraftStore.getState();
  using _draft = { [Symbol.dispose]: () => drafts.clearDraftThread(draftId) };
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-28338"),
  });
  drafts.setPrompt(draftId, "Check [package.json](package.json) ");
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const chip = page.getByRole("button", { name: "Preview package.json" });
  await expect.element(chip).toBeVisible();
  // The stash shortcut is a no-op until the shell snapshot lists the project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await expect.element(chip).not.toBeInTheDocument();
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Check"));
  expect(editor.element().textContent).not.toContain("[package.json](package.json)");
  await expect.element(chip).toBeVisible();
});

// regression: #52584 "Ask a question" left the caret before the pull request chip, so `/` opened no menu
it("a draft opened with a pull request chip starts with the caret after the chip", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  // Mirrors "Ask a question": open a new draft, then write the handoff once navigation resolves.
  const draftId = DraftId.make("draft-52584");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-52584"),
    });
  await act(async () => {
    await router.navigate({ to: "/draft/$draftId", params: { draftId } });
    writeHandoffToComposer(
      draftId,
      buildAskAboutPullRequestHandoff({
        number: 7,
        title: "Change README",
        url: "https://github.com/acme/widgets/pull/7",
        headBranch: "feature",
        baseBranch: "main",
        state: "open",
        isDraft: false,
      }),
    );
  });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor.getByRole("button", { name: /#7/ })).toBeVisible();
  await expect.element(editor).toHaveFocus();

  await insertText("/");
  // Typed text belongs after the chip; before it, `/` touches the chip's link and reads as a path.
  await vi.waitFor(() => expect(editor.element().textContent?.trimEnd().endsWith("/")).toBe(true));
});

it("a message sends in browsers without Promise.withResolvers, such as Safari before 17.4", async () => {
  const thread = threadWithHistory("send-old-safari", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("Hi?");

  const withResolvers = Object.getOwnPropertyDescriptor(Promise, "withResolvers")!;
  using _oldSafari = {
    [Symbol.dispose]: () => Object.defineProperty(Promise, "withResolvers", withResolvers),
  };
  Reflect.deleteProperty(Promise, "withResolvers");
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(editor).not.toHaveTextContent("Hi?");
});

it("a rejected send leaves the timeline when a new draft was typed meanwhile", async () => {
  const thread = threadWithHistory("rejected-send", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(page.getByText("Failed prompt")).toBeVisible();
  await userEvent.keyboard("Next draft");

  await rejectPendingCommand("Attachment 'sample.png' cannot be sent.");

  await expect.element(page.getByText("Attachment 'sample.png' cannot be sent.")).toBeVisible();
  await expect.element(page.getByText("Failed prompt")).not.toBeInTheDocument();
  expect(editor.element().textContent).toContain("Next draft");
});

it("a send leaves a queued message alone that was opened for an edit before it ended", async () => {
  const history = threadWithHistory("rejected-send-edit", 1);
  const queuedRun = {
    ...history.runs[0]!,
    id: RunId.make("queued-run"),
    ordinal: 2,
    userMessageId: MessageId.make("queued-user"),
    status: "queued" as const,
    startedAt: null,
    completedAt: null,
  };
  const thread = { ...history, runs: [...history.runs, queuedRun] };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt");
  // The send waits for this image, so it clears its draft after the edit opened.
  const image = { id: "image", name: "shot.png", file: new File([PNG], "shot.png"), hidden: false };
  const draftKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  addPreparingComposerImages(draftKey, [image]);
  await userEvent.keyboard("{Enter}");
  await userEvent.click(page.getByLabelText("Edit queued message"));
  // The placeholder of a queued run whose message is not loaded.
  await expect.element(editor).toHaveTextContent("Queued message");
  removePreparingComposerImages(draftKey, new Set([image.id]));
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );

  await rejectPendingCommand("The message was refused.");
  await expect.element(page.getByText("The message was refused.")).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "queued-run.edit", text: "Queued message" }),
    ),
  );
});

it("Enter on an empty prompt resumes an interrupted thread", async () => {
  const history = threadWithHistory("interrupted", 1);
  const interruptedRun = { ...history.runs[0]!, status: "interrupted" as const };
  const thread = { ...history, runs: [interruptedRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ manualContinuationOfRunId: interruptedRun.id }),
    ),
  );
});

it("a mounted thread view lets go of the thread structures it has replaced", async () => {
  // Items are shared with the fixture, so a reopen's snapshot also carries the earlier updates.
  const history = threadWithHistory("updated", 3);
  const items = [...history.items];
  const updated = { ...history, items };
  const other = threadWithHistory("other", 3);
  using _environment = installFakeEnvironment([updated, other]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const open = async (threadId: ThreadId, text: string) => {
    await act(() =>
      router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId },
      }),
    );
    await expect.element(page.getByText(text).first()).toBeVisible();
  };
  const structureAtom = environmentThreadDetails.quietThreadAtom(
    scopeThreadRef(ENVIRONMENT_ID, updated.id),
  );

  // Each round, a new answer arrives while the thread is shown, then the user switches away.
  const shown: Array<WeakRef<object>> = [];
  await open(other.id, "Answer 2 for other.");
  for (let round = 0; round < 6; round++) {
    await open(updated.id, round === 0 ? "Answer 2 for updated." : `Update ${round - 1}.`);
    const update = assistantItem(
      updated.id,
      RunId.make("updated-run-2"),
      `updated-update-${round}`,
      6 + round,
      `Update ${round}.`,
    );
    items.push(update);
    await act(() => emitThreadEvent(updated.id, { type: "turn-item.updated", payload: update }));
    await expect.element(page.getByText(`Update ${round}.`)).toBeVisible();
    if (round === 0) {
      // Refresh an unrelated effect during round 0 so any serverProjection captured in ChatView's
      // shared V8 closure scope stays pinned across later rounds instead of failing only under CI timing.
      const area = document.querySelector<HTMLElement>('[data-workspace-area="conversation"]');
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(["x"], "a.txt", { type: "text/plain" }));
      await act(() => {
        area?.dispatchEvent(new DragEvent("dragenter", { bubbles: true, dataTransfer }));
      });
      await act(() => {
        window.dispatchEvent(new Event("dragend"));
      });
    }
    shown.push(new WeakRef(appAtomRegistry.get(structureAtom)!.projection));
    await open(other.id, "Answer 2 for other.");
  }
  // The thread keeps its latest structure, and the timeline may remember the one before it.
  // Pending work and CDP garbage collection can exceed waitFor's 1s default under parallel CI load.
  await vi.waitFor(
    async () => {
      await cdp().send("HeapProfiler.collectGarbage");
      const kept = shown
        .slice(0, -2)
        .flatMap((structure, round) => (structure.deref() ? [round] : []));
      expect(kept).toEqual([]);
    },
    { timeout: 5_000, interval: 100 },
  );
});

it("Escape in the empty composer shows Stop as Stopping, like a click", async () => {
  const history = threadWithHistory("stopping", 1);
  const runningRun = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = { ...history, runs: [runningRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Escape}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: expect.stringMatching(/^(thread\.stop|run\.interrupt)$/) }),
    ),
  );
  // The accepted interrupt's events never arrive, so the run stays active, as it does while
  // the provider is still stopping.
  await expect
    .element(page.getByRole("button", { name: "Stopping" }), { timeout: 2_000 })
    .toBeDisabled();
});

it("/side sends the draft's attachments and context, and keeps them when it does not start", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("side-attachments", 1);
  let holdFork = false;
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => holdFork && command.type === "thread.fork",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const image = page.getByRole("img", { name: "shot.png" });
  const sendImageToSideChat = async () => {
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(image).toBeVisible();
    await insertText("/side what is this?");
    await userEvent.keyboard("{Enter}");
    await expect.element(image).not.toBeInTheDocument();
  };
  // The tab opens once the start finished; until then `/side` refuses another side chat.
  const sideChatTabs = page
    .getByRole("region", { name: /^Workspace panel/ })
    .getByRole("button", { name: "Side chat", exact: true });
  const sentMessage = async (fields: Record<string, unknown>, openTabs: number) => {
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", ...fields }),
      ),
    );
    await expect.element(sideChatTabs).toHaveLength(openTabs);
  };

  await sendImageToSideChat();
  await sentMessage(
    {
      text: "what is this?",
      attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
      context: {
        version: 1,
        records: [expect.objectContaining({ kind: "image", attachmentId: "upload-1" })],
      },
    },
    1,
  );

  // A reply alone is enough to send.
  await page.getByRole("button", { name: "Reply to this response" }).first().click();
  await userEvent.click(editor);
  await insertText("/side ");
  await userEvent.keyboard("{Enter}");
  await sentMessage(
    {
      context: expect.objectContaining({
        records: [expect.objectContaining({ kind: "response" })],
      }),
    },
    2,
  );

  // A failed start puts the message back after the draft typed meanwhile.
  holdFork = true;
  await sendImageToSideChat();
  await insertText("next draft");
  await vi.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "thread.fork")).toHaveLength(
      3,
    ),
  );
  await rejectPendingCommand("Side chats are paused.");
  await expect.element(image).toBeVisible();
  await vi.waitFor(() =>
    expect((editor.element() as HTMLElement).innerText.split("\n").filter(Boolean)).toEqual([
      "next draft",
      "/side what is this?",
    ]),
  );
});

it("/fork from the command menu leaves a draft with an image alone, as sending /fork does", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("fork-attachments", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  await insertText("/fork");
  await userEvent.click(page.getByText("/fork", { exact: true }).last());

  await expect
    .poll(() => dispatchedCommands().filter((command) => command.type === "thread.fork"), {
      timeout: 1_000,
    })
    .toHaveLength(0);
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
});

it("/side in a thread pop-out starts nothing and keeps the draft", async () => {
  const thread = threadWithHistory("side-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const prompt = "/side what is this?";
  useComposerDraftStore.getState().setPrompt(threadRef, prompt);

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const send = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(button?.disabled).toBe(false);
    return button!;
  });
  send.click();

  // The text once went to the thread as an ordinary message.
  await vi.waitFor(() =>
    expect(`${document.body.textContent}${popout.body.textContent}`).toContain(
      "Side chat not started",
    ),
  );
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  expect(readComposerDraftPrompt(threadRef)).toBe(prompt);
});

it("returns focus to the pop-out composer when one of its menus closes", async () => {
  const thread = threadWithHistory("menu-focus-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popoutWindow = threadPopoutWindow(threadRef)!;
  const popout = popoutWindow.document;
  const trigger = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[aria-label="GPT-5.4"]');
    expect(button).not.toBeNull();
    return button!;
  });
  // The main window keeps focus on its own field while the user works in the pop-out.
  const mainInput = document.body.appendChild(document.createElement("input"));
  using _mainInput = { [Symbol.dispose]: () => mainInput.remove() };
  mainInput.focus();

  await act(async () => {
    trigger.focus();
    trigger.click();
  });
  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
  const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
  await act(async () => {
    popout.activeElement?.dispatchEvent(
      new PopoutKeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });

  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  await vi.waitFor(() =>
    expect(popout.activeElement?.getAttribute("contenteditable")).toBe("true"),
  );
});

it("copies the Markdown selected in a thread pop-out", async () => {
  const thread = threadWithHistory("copy-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const answer = `Answer 0 for ${thread.id}.`;
  await expect.element(page.getByText(answer)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const paragraph = await vi.waitFor(() => {
    const match = [...popout.querySelectorAll("p")].find((p) => p.textContent === answer);
    expect(match).toBeDefined();
    return match!;
  });
  const range = popout.createRange();
  range.selectNodeContents(paragraph);
  const selection = popout.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const clipboardData = new DataTransfer();
  paragraph.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, clipboardData }));

  // The handler once read the main window's selection and left the copy to the browser.
  expect(clipboardData.getData("text/plain")).toBe(answer);
});

it("shows and accepts a suggested prompt on touch-only iPad and collapsed phone composers", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-touch-suggestion", 1);
  const runId = thread.runs[0]!.id;
  using _environment = installFakeEnvironment([thread], {
    settings: { promptSuggestionsEnabled: true },
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make({ runId, text: "Check the touch composer tests" }).pipe(
      Stream.concat(Stream.never),
    ),
  );
  const realMatchMedia = window.matchMedia.bind(window);
  using _touchOnly = vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    if (query === "(any-pointer: fine)" || query === "(pointer: coarse)") {
      return {
        matches: query === "(pointer: coarse)",
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      } as MediaQueryList;
    }
    return realMatchMedia(query);
  });
  await page.viewport(390, 844);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  // Collapsed phone composer surfaces the suggestion before expanding.
  await expect
    .element(page.getByRole("button", { name: "Expand composer" }))
    .toHaveTextContent("Check the touch composer tests");
  await page.getByRole("button", { name: "Expand composer" }).click();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
  await vi.waitFor(() => expect(editor.element().textContent).toBe(""));

  // At iPad width with no fine pointer, the expanded composer shows and accepts the suggestion.
  await page.viewport(820, 1180);
  await expect.element(page.getByText(/Check the touch composer tests/)).toBeVisible();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
});

it("pastes oversized local files as path chips in full access and keeps the limit error otherwise", async () => {
  const thread = threadWithHistory("oversized-local-paste", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  await insertText("extract this OLD please");
  await userEvent.keyboard(
    "{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{Shift>}{ArrowLeft}{ArrowLeft}{ArrowLeft}{/Shift}",
  );

  const archive = new File(["x"], "Fight Night Round 3 (USA).7z", {
    type: "application/x-7z-compressed",
  });
  Object.defineProperty(archive, "size", { value: 51 * 1024 * 1024 });
  const dispatchFilePaste = (files: File[]) => {
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        types: ["Files", "text/plain"],
        files,
        items: files.map((file) => ({
          kind: "file",
          type: file.type,
          getAsFile: () => file,
          webkitGetAsEntry: () => ({ isDirectory: false }),
        })),
        getData: (format: string) =>
          format === "text/plain" ? files.map((file) => file.name).join("\n") : "",
      },
    });
    editor.element().dispatchEvent(event);
  };

  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }

  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: "extract this [Fight Night Round 3 (USA).7z](/tmp/Fight%20Night%20Round%203%20%28USA%29.7z) please",
      }),
    ),
  );

  // Mixed ordinary-file + oversized local paste mid-prompt keeps both chips together at the caret.
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await userEvent.click(editor);
  await insertText("check this please");
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}");
  const note = new File(["hello"], "note.txt", { type: "text/plain" });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([note, archive]);
    });
  }
  await vi.waitFor(() =>
    expect(readComposerDraftPrompt(threadRef)).toMatch(
      /^check this \[note\.txt\]\(t3-context:\/\/v1\/file\/[^)]+\) \[Fight Night Round 3 \(USA\)\.7z\]\(\/tmp\/Fight%20Night%20Round%203%20%28USA%29\.7z\) please$/,
    ),
  );
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
  });

  // On a WSL local backend, Windows paths convert before insertion.
  {
    const toLocalBackendPath = vi.fn(async (_backendId: string, windowsPath: string) =>
      windowsPath.replace(/^C:\\Users\\test\\/, "/mnt/c/Users/test/").replaceAll("\\", "/"),
    );
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [{ id: "primary", runningDistro: "Ubuntu" }],
      getPathForFile: (file: File) => `C:\\Users\\test\\${file.name}`,
      toLocalBackendPath,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
    expect(toLocalBackendPath).toHaveBeenCalledWith(
      "primary",
      "C:\\Users\\test\\Fight Night Round 3 (USA).7z",
    );
    await expect
      .element(
        page.getByRole("button", {
          name: "Preview /mnt/c/Users/test/Fight Night Round 3 (USA).7z",
        }),
      )
      .toBeVisible();
  }

  // Outside full access, the same local file still hits the attachment size limit error.
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    useComposerDraftStore.getState().setRuntimeMode(threadRef, "approval-required");
  });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }
  await expect.element(page.getByText(/exceeds the .* attachment limit\./)).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .not.toBeInTheDocument();
});

it("opening the right panel keeps the chat on screen", async () => {
  const thread = threadWithHistory("thread-panel", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();

  act(() => useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, thread.id), "diff"));

  // The chat once rendered forever here, and the app's error screen replaced both.
  await vi.waitFor(() =>
    expect(document.querySelector("[data-active-tab='true']")).toHaveTextContent("Diff"),
  );
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
});

it("leaves a deleted thread's link when the environment has no other threads", async () => {
  const deleted = { ...threadWithHistory("thread-deleted", 1), deleted: true as const };
  using _environment = installFakeEnvironment([deleted]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const deletedPath = `/${ENVIRONMENT_ID}/${deleted.id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [deletedPath] }));
  await router.load();
  const leftDeletedThread = new Promise<string>((resolve) => {
    const unsubscribe = router.history.subscribe(() => {
      if (router.history.location.pathname === deletedPath) return;
      unsubscribe();
      resolve(router.history.location.pathname);
    });
  });
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  expect(await leftDeletedThread).toBe("/");
});

function verifiedTask(id: string): WorkItem {
  const projectId = PROJECT_ID;
  return {
    id: WorkItemId.make(id),
    projectId,
    title: "Task",
    description: "",
    status: "todo",
    priority: "P2",
    constraints: [],
    acceptanceCriteria: [],
    specRevision: 2,
    version: 3,
    archived: false,
    sources: [],
    executions: [],
    submission: null,
    acceptedAt: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

const githubDelivery = {
  issue: {
    provider: "github",
    repository: "acme/app",
    id: "1",
    url: "https://github.com/acme/app/issues/1",
  },
  scope: { revision: 1, confirmedRevision: null, requiredPullRequests: [], changedServices: [] },
  evidence: { pullRequests: [], releases: [], planIds: [], anomaly: null },
} satisfies WorkItem["delivery"];

it("keeps legacy hosts hidden and shows project admission failures on delivery tasks", async () => {
  const item = { ...verifiedTask("delivery"), delivery: githubDelivery };
  using _legacy = installFakeEnvironment([]);
  const view = (task: WorkItem) => (
    <RegistryContext.Provider value={appAtomRegistry}>
      <VerifiedRuns
        item={task}
        environmentId={ENVIRONMENT_ID}
        trackId={undefined}
        selectTrack={vi.fn()}
      />
    </RegistryContext.Provider>
  );
  await using screen = await render(view(item));
  await vi.waitFor(() =>
    expect(appAtomRegistry.get(serverEnvironment.configValueAtom(ENVIRONMENT_ID))).toBeTruthy(),
  );
  await expect.element(screen.getByText("Verified Runs")).not.toBeInTheDocument();
  using _current = installFakeEnvironment([], { capabilities: { verifiedRuns: true } });
  using _inspect = answerRpc(WS_METHODS.verificationInspectProject, () =>
    Effect.succeed({
      eligible: false,
      repository: null,
      reason: "Verification requires a single repository.",
    }),
  );
  await screen.rerender(view(item));
  await screen.getByRole("button", { name: "Configure verified run" }).click();
  await expect
    .element(screen.getByText("Verification requires a single repository."))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Start verified run" }))
    .not.toBeInTheDocument();
});

it("starts exactly the approved host target and commands in an isolated worktree", async () => {
  const item = verifiedTask("approval");
  using _environment = installFakeEnvironment([], { capabilities: { verifiedRuns: true } });
  const repository = {
    repoKey: ".",
    repoIdentity: { kind: "local", canonicalId: "/host/repo/.git" },
  };
  const approved: VerificationApproveSpecInput[] = [];
  const started: VerificationStartInput[] = [];
  const preset = {
    id: "quick",
    name: "Quick checks",
    checks: [
      {
        id: "check-1",
        name: "Tests",
        command: "vp test run src",
        repoKey: ".",
        timeoutSeconds: 180,
      },
    ],
    protectedPaths: [],
    protectBaselineTests: true,
    requireChanges: true,
    budget: DEFAULT_VERIFICATION_BUDGET,
  };
  using _inspect = answerRpc(WS_METHODS.verificationInspectProject, () =>
    Effect.succeed({ eligible: true, repository, reason: null, presets: [preset] }),
  );
  using _suggest = answerRpc(WS_METHODS.verificationSuggestSpec, () =>
    Effect.succeed({
      draft: preset,
      rationale: "Run the tests.",
      detectedSources: ["package.json"],
    }),
  );
  using _approve = answerRpc(
    WS_METHODS.verificationApproveSpec,
    (input: VerificationApproveSpecInput) => {
      approved.push(input);
      return Effect.succeed({
        projectId: item.projectId,
        specHash: "digest",
        repoIdentitiesHash: "repos",
        digestVersion: 1,
        approvedAt: item.createdAt,
      });
    },
  );
  using _revoke = answerRpc(WS_METHODS.verificationRevokeSpec, () =>
    Effect.succeed({ revokedAt: item.createdAt }),
  );
  using _start = answerRpc(WS_METHODS.verificationStart, (input: VerificationStartInput) => {
    started.push(input);
    return Effect.succeed({});
  });
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <VerifiedRuns
        environmentId={ENVIRONMENT_ID}
        item={item}
        trackId={undefined}
        selectTrack={vi.fn()}
      />
    </RegistryContext.Provider>,
  );
  await screen.getByRole("button", { name: "Configure verified run" }).click();
  const command = screen.getByRole("textbox", { name: "Command" });
  await command.fill("vp test run");
  const start = screen.getByRole("button", { name: "Start verified run" });
  await expect.element(start).toBeDisabled();
  await screen.getByRole("button", { name: "Approve specification" }).click();
  await expect.element(command).toBeDisabled();
  await screen.getByRole("button", { name: "Revoke approval" }).click();
  await expect.element(start).toBeDisabled();
  await screen.getByRole("combobox", { name: "Preset templates" }).click();
  await page.getByRole("option", { name: "Quick checks" }).click();
  await expect.element(command).toHaveValue("vp test run src");
  await expect.element(start).toBeDisabled();
  await screen.getByRole("button", { name: "Approve specification" }).click();
  await expect.element(start).toBeEnabled();
  await screen.getByRole("button", { name: "Suggest checks with AI" }).click();
  await expect.element(screen.getByText("Run the tests.")).toBeVisible();
  await expect.element(command).toBeEnabled();
  await expect.element(start).toBeDisabled();
  expect(approved).toHaveLength(2);
  expect(started).toHaveLength(0);
  await screen.getByRole("button", { name: "Use", exact: true }).click();
  await start.click();
  await vi.waitFor(() => expect(started).toHaveLength(1));
  expect(started[0]?.spec).toEqual(approved[1]?.spec);
  expect(started[0]).toMatchObject({
    specRevision: 2,
    spec: { repositories: [repository], checks: [{ command: "vp test run src" }] },
    participant: { workspaceStrategy: { type: "worktree" } },
  });
});

it("pages logs on demand and prevents accepting a changed workspace until reverified", async () => {
  using _environment = installFakeEnvironment([], { capabilities: { verifiedRuns: true } });
  const runId = VerificationRunId.make("run");
  const at = "2026-01-01T00:00:00Z";
  const item: WorkItem = {
    ...verifiedTask("drift"),
    delivery: githubDelivery,
    status: "in_review",
    verification: {
      runId,
      mode: "agent_loop",
      parentRunId: null,
      threadId: null,
      specRevision: 2,
      status: "passed",
      attemptCount: 1,
      maxAttempts: 5,
      repoCount: 1,
      latestReasonCode: null,
      verifiedAttemptId: VerificationAttemptId.make("attempt"),
      verifiedBundleSha: "sha",
      stale: true,
      staleReason: "workspace_changed",
      updatedAt: at,
    },
    submission: {
      summary: "Changes",
      createdAt: at,
      executionIds: [],
      artifacts: [],
      specRevision: 2,
      verificationEvidence: {
        runId,
        attemptId: VerificationAttemptId.make("attempt"),
        specHash: "digest",
        verifiedAt: at,
        manifest: {
          schemaVersion: 1,
          baselineBundleSha: "base",
          candidateBundleSha: "sha",
          repoSnapshots: [],
        },
      },
    },
  };
  const logs: VerificationGetAttemptLogInput[] = [];
  const retries: VerificationReverifyInput[] = [];
  using _detail = answerRpc(WS_METHODS.workItemsSubscribe, () =>
    Stream.make({ item, items: [], nextCursor: null }).pipe(Stream.concat(Stream.never)),
  );
  using _live = answerRpc(WS_METHODS.verificationSubscribeRun, () =>
    Stream.make({
      run: {
        ...item.verification,
        id: runId,
        version: 3,
        frozenSpec: { checks: [{ id: "check-1", name: "Tests" }] },
      },
    }).pipe(Stream.concat(Stream.never)),
  );
  using _attempts = answerRpc(WS_METHODS.verificationListAttempts, () =>
    Effect.succeed({
      attempts: [
        {
          id: "attempt",
          sequence: 1,
          checks: [{ checkId: "check-1", passed: true, logTail: "tail" }],
          violatedPaths: [],
          changedPaths: [],
        },
      ],
    }),
  );
  using _log = answerRpc(
    WS_METHODS.verificationGetAttemptLog,
    (input: VerificationGetAttemptLogInput) => {
      logs.push(input);
      return Effect.succeed({
        text: input.offset ? "second page" : "first page",
        nextOffset: input.offset ? null : 73,
      });
    },
  );
  using _retry = answerRpc(WS_METHODS.verificationReverify, (input: VerificationReverifyInput) => {
    retries.push(input);
    return Effect.succeed({});
  });
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <WorkItemDetailPanel environmentId={ENVIRONMENT_ID} id={item.id} />
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText("Attempt 1")).toBeVisible();
  await expect.element(screen.getByText("Delivery progress")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Request changes" })).toBeEnabled();
  await expect.element(screen.getByRole("button", { name: "Assign agents" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Accept and complete" })).toBeDisabled();
  expect(logs).toEqual([]);
  await screen.getByRole("button", { name: "Show log" }).click();
  await expect.element(screen.getByText("first page")).toBeVisible();
  await screen.getByRole("button", { name: "Load more" }).click();
  await expect.element(screen.getByText("first page")).toBeVisible();
  await expect.element(screen.getByText("second page")).toBeVisible();
  expect(logs.at(-1)).toMatchObject({ offset: 73, checkId: "check-1" });
  await screen.getByRole("button", { name: "Rerun verification only" }).click();
  await vi.waitFor(() => expect(retries[0]?.parentRunId).toBe(runId));
});

it("opens the owning requirement in the verification thread's environment", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const workItemId = WorkItemId.make("verification-task");
  const baseThread = threadWithHistory("verification-thread", 1);
  const failedRun = baseThread.runs[0]!;
  const longFailureMessage = [
    "Incomplete response returned, reason: max_output_tokens",
    ...Array.from({ length: 36 }, (_, index) => `diagnostic detail line ${index + 1}`),
  ].join("\n");
  const thread = {
    ...baseThread,
    runs: [{ ...failedRun, status: "failed" as const }],
    items: [
      ...baseThread.items,
      {
        id: TurnItemId.make("verification-thread:error-1"),
        threadId: baseThread.id,
        runId: failedRun.id,
        nodeId: failedRun.rootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: baseThread.items.length + 1,
        status: "failed" as const,
        title: null,
        startedAt: DateTime.makeUnsafe("2026-03-17T19:12:28.000Z"),
        completedAt: DateTime.makeUnsafe("2026-03-17T19:12:28.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-03-17T19:12:28.000Z"),
        type: "error" as const,
        failure: {
          class: "unknown" as const,
          message: longFailureMessage,
          code: null,
          retryable: false,
        },
      },
    ],
    verificationRun: { workItemId, runId: VerificationRunId.make("verified") },
  };
  using _environment = installFakeEnvironment([thread], { capabilities: { verifiedRuns: true } });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1680, 900);
  useRightPanelStore
    .getState()
    .setThreadPanelOpen(scopeThreadRef(ENVIRONMENT_ID, thread.id), "inline", true);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const errorText = screen
    .getByText(/Incomplete response returned, reason: max_output_tokens/)
    .first();
  await expect.element(errorText).toBeVisible();
  const openTaskButton = screen.getByRole("button", { name: "Open task" });
  await expect.element(openTaskButton).toBeVisible();
  const bannerLane = document.querySelector<HTMLElement>(".chat-banner-lane");
  expect(bannerLane).not.toBeNull();
  const timelineScroll = document.querySelector<HTMLElement>(".messages-timeline-scroll");
  expect(timelineScroll).not.toBeNull();
  await vi.waitFor(() => {
    timelineScroll!.scrollTop = 0;
    const bannerBottom = bannerLane!.getBoundingClientRect().bottom;
    expect(bannerBottom).toBeLessThanOrEqual(timelineScroll!.getBoundingClientRect().top + 1);
    expect(bannerBottom).toBeLessThanOrEqual(
      openTaskButton.element().getBoundingClientRect().top + 1,
    );
  });
  // Inline ThreadDetailsCard sits above the banner lane and must stay clickable across its top area.
  const inlinePanel = await vi.waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-thread-details-panel="inline"]');
    expect(el).not.toBeNull();
    return el!;
  });
  const panelRect = inlinePanel.getBoundingClientRect();
  const hitOnInlinePanel = document.elementFromPoint(panelRect.left + 24, panelRect.top + 24);
  expect(hitOnInlinePanel).not.toBeNull();
  expect(inlinePanel.contains(hitOnInlinePanel)).toBe(true);

  // Expanding a long error keeps scrolling inside the banner lane while preserving timeline height.
  await screen.getByRole("button", { name: "Show full error" }).click();
  const bannerScroll = document.querySelector<HTMLElement>("[data-chat-banner-scroll]");
  expect(bannerScroll).not.toBeNull();
  await vi.waitFor(() => {
    expect(bannerScroll!.scrollHeight).toBeGreaterThan(bannerScroll!.clientHeight);
    expect(timelineScroll!.getBoundingClientRect().height).toBeGreaterThan(150);
  });
  bannerScroll!.scrollTop = 60;
  expect(bannerScroll!.scrollTop).toBeGreaterThan(0);

  // Narrow viewports must keep the banner above the timeline scroll viewport without overlap.
  await page.viewport(480, 720);
  await vi.waitFor(() => {
    timelineScroll!.scrollTop = 0;
    const bannerBottom = bannerLane!.getBoundingClientRect().bottom;
    expect(bannerBottom).toBeLessThanOrEqual(timelineScroll!.getBoundingClientRect().top + 1);
    expect(bannerBottom).toBeLessThanOrEqual(
      openTaskButton.element().getBoundingClientRect().top + 1,
    );
  });
  const topBeforeDismiss = timelineScroll!.getBoundingClientRect().top;
  await screen.getByRole("button", { name: "Dismiss error" }).click();
  await vi.waitFor(() => {
    expect(bannerLane!.getBoundingClientRect().height).toBe(0);
    expect(timelineScroll!.getBoundingClientRect().top).toBeLessThan(topBeforeDismiss);
  });

  await openTaskButton.click();
  await vi.waitFor(() =>
    expect(router.state.location).toMatchObject({
      pathname: "/requirements",
      search: { workItemId, detailEnvironmentId: ENVIRONMENT_ID },
    }),
  );
});

it("a delegated thread names its source by the environment's current name in both places", async () => {
  // The source was renamed after it delegated, and this client is connected to it.
  const delegated = {
    ...threadWithHistory("thread-delegated", 1),
    linkOrigin: { sessionId: "session-source", label: "T3 Code · old-name", access: "full-access" },
    delegatedFrom: {
      environmentId: ENVIRONMENT_ID,
      threadId: ThreadId.make("parent"),
      title: "Parent",
    },
  } as const;
  using _environment = installFakeEnvironment([delegated]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${delegated.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  await expect.element(page.getByText("Subagent of")).toBeVisible();
  await expect
    .element(page.getByText(/^From /), { timeout: 5_000 })
    .toHaveTextContent("From Render scenarios");
});

it.each([
  ["its file finishes uploading", true],
  ["the thread's earlier command is answered", false],
])("a sent message keeps its prompt in the saved draft until %s", async (_until, hasFile) => {
  const thread = threadWithHistory(hasFile ? "thread-56383" : "thread-behind-command", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.visit",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // The upload never finishes, as on a slow link when the page reloads.
  using _send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  if (hasFile) {
    const input = document.querySelector<HTMLInputElement>(
      'form[data-chat-composer-form] input[type="file"]',
    );
    const files = new DataTransfer();
    files.items.add(new File(["step 1 took 9s\n"], "build.log", { type: "text/plain" }));
    input!.files = files.files;
    input!.dispatchEvent(new Event("change", { bubbles: true }));
    await expect.element(page.getByText("build.log").first()).toBeVisible();
    await userEvent.click(editor);
  }
  await insertText("Summarise the slowest steps");
  await userEvent.keyboard("{Enter}");
  // The composer is empty again; a reload must still bring back the unsent prompt.
  await vi.waitFor(() => expect(readComposerDraftPrompt(threadRef)).toBe(""));
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  expect(readComposerDraftPrompt(threadRef)).toContain("Summarise the slowest steps");
});

// regression: #57058 clicking the open thread's sidebar row again left focus on the row
it("clicking the open thread's sidebar row again keeps the composer ready to type", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("refocus-alpha", 1);
  const beta = threadWithHistory("refocus-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${alpha.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[data-thread-item="${betaKey}"] [role="button"][data-sidebar-row]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  await expect.element(betaRow).toBeVisible();

  await userEvent.click(betaRow);
  await vi.waitFor(() => expect(router.state.location.pathname).toContain(beta.id));
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();
});

it("F2 right after clicking the open thread's sidebar row still starts its rename", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("rename-alpha", 1);
  const beta = threadWithHistory("rename-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${beta.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[data-thread-item="${betaKey}"] [role="button"][data-sidebar-row]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();
  const focusedKeys: string[] = [];
  const recordKey = (event: Event) => {
    if (event instanceof KeyboardEvent) focusedKeys.push(event.key);
  };
  editor.element().addEventListener("keydown", recordKey);
  await userEvent.keyboard("{F2}");
  editor.element().removeEventListener("keydown", recordKey);
  await vi.waitFor(() =>
    expect(
      document.querySelector(`[data-thread-item="${betaKey}"] [data-sidebar-row] input`),
    ).toHaveFocus(),
  );
  // The focused surface (a terminal, when one has focus) must not also receive the F2.
  expect(focusedKeys).toEqual([]);
});

it("redirects direct Bot router and off-shell lane routes to /bot while keeping archived Bot threads in place", async () => {
  await page.viewport(1400, 900);
  const botThread = threadWithHistory("bot:router-1", 1);
  const targetThread = threadWithHistory("supervised-target", 1);
  const offShellLane = {
    ...threadWithHistory(botLaneThreadIdFor(targetThread.id), 1),
    olderSettled: true as const,
  };
  const archivedLane = {
    ...threadWithHistory(botLaneThreadIdFor(ThreadId.make("archived-target")), 1),
    archived: true as const,
  };
  using _environment = installFakeEnvironment(
    [botThread, targetThread, offShellLane, archivedLane],
    {
      settings: {
        botEnabled: true,
        botThreadId: botThread.id,
        botName: "Bot",
      },
    },
  );
  using _overview = answerRpc(WS_METHODS.botRouterGetOverview, () =>
    Effect.succeed({
      enabled: true,
      botThreadId: botThread.id,
      routerContextTokens: null,
      routerContextWindowTokens: null,
      totalBypassedEventCount: NonNegativeInt.make(0),
      totalEscalatedEventCount: NonNegativeInt.make(0),
      inboxItems: [],
      lanes: [],
      updatedAt: IsoDateTime.make("2026-03-17T19:12:28.000Z"),
    }),
  );
  using _laneRead = answerRpc(WS_METHODS.botLaneRead, () =>
    Effect.succeed({
      exists: false,
      content: null,
      updatedAt: null,
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({
      initialEntries: [`/${ENVIRONMENT_ID}/${targetThread.id}`],
    }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  // 1. Direct Bot router URL redirects with replace and preserves citation hash/state.
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: botThread.id },
      hash: "assistant-citation=abc",
      state: { assistantCitationActivation: "act-1" },
    }),
  );
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe("/bot");
    expect(router.state.location.search).toEqual({ env: ENVIRONMENT_ID });
  });
  expect(router.state.location.hash).toBe("assistant-citation=abc");
  expect(router.state.location.state.assistantCitationActivation).toBe("act-1");
  expect(router.history.location.state.__TSR_index).toBe(1);
  await expect.element(page.getByRole("heading", { name: "Bot", level: 2 })).toBeVisible();

  // 2. Direct off-shell lane URL redirects to /bot lanes view and keeps the lane loaded even when
  // overview.lanes omits it.
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: offShellLane.id },
    }),
  );
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe("/bot");
    expect(router.state.location.search).toEqual({
      env: ENVIRONMENT_ID,
      view: "lanes",
      lane: targetThread.id,
    });
  });
  await expect.element(page.getByText(`Answer 0 for ${offShellLane.id}.`)).toBeVisible();
  expect(page.getByText("No active supervision sessions").query()).toBeNull();

  // 3. Archived Bot lane stays on the ordinary thread route in read-only mode.
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: archivedLane.id },
    }),
  );
  await expect.element(page.getByText("Archived", { exact: true })).toBeVisible();
  expect(router.state.location.pathname).toBe(
    `/${encodeURIComponent(ENVIRONMENT_ID)}/${encodeURIComponent(archivedLane.id)}`,
  );
});

// regression: #65493
it("opening the sidebar sheet with its shortcut closes the composer model picker", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-65493", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(700, 800);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const trigger = document.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
  if (!trigger) throw new Error("composer model picker trigger missing");
  await userEvent.click(trigger);
  const search = page.getByPlaceholder("Search models...");
  await expect.element(search).toBeVisible();

  await userEvent.keyboard("{ControlOrMeta>}b{/ControlOrMeta}");
  await vi.waitFor(() =>
    expect(document.querySelector('[data-mobile="true"][data-open]')).not.toBeNull(),
  );
  await expect.element(search).not.toBeInTheDocument();
});

it("keeps diff enabled and reads repo-prefixed side-panel files on neutral multi-repo workspaces", async () => {
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const containerPath = "/worktrees/workspace-multi";
  const backendRoot = `${containerPath}/beidou-dcim`;
  const frontendRoot = `${containerPath}/power-dcim-static`;
  const backendId = ExecutionResourceId.make("res-backend");
  const frontendId = ExecutionResourceId.make("res-frontend");
  const workspace: ThreadWorkspaceRevision = {
    id: WorkspaceRevisionId.make("rev-multi-1"),
    projectId: PROJECT_ID,
    sourceProjectVersion: NonNegativeInt.make(1),
    previousRevisionId: null,
    containerPath,
    mode: "isolated",
    resources: [
      {
        id: backendId,
        storeId: RepositoryStoreId.make("store-backend"),
        name: "beidou-dcim",
        checkoutRoot: backendRoot,
        identity: {
          checkoutRoot: backendRoot,
          gitDir: `${backendRoot}/.git`,
          commonDir: "/repos/beidou-dcim/.git",
          gitDirIdentity: "git-backend",
          commonDirIdentity: "common-backend",
        },
        ownership: "managed",
        generation: 1,
      },
      {
        id: frontendId,
        storeId: RepositoryStoreId.make("store-frontend"),
        name: "power-dcim-static",
        checkoutRoot: frontendRoot,
        identity: {
          checkoutRoot: frontendRoot,
          gitDir: `${frontendRoot}/.git`,
          commonDir: "/repos/power-dcim-static/.git",
          gitDirIdentity: "git-frontend",
          commonDirIdentity: "common-frontend",
        },
        ownership: "managed",
        generation: 1,
      },
    ],
    bindings: [
      {
        rootId: WorkspaceRootId.make("root-backend"),
        alias: "beidou-dcim",
        description: "",
        accessIntent: "write",
        resourceId: backendId,
        relativeSubpath: "",
        sourcePathAtBind: "/repos/beidou-dcim",
        executionPath: backendRoot,
        launchBaseRef: null,
        launchBaseCommit: null,
        launchBranch: "lg/multi",
      },
      {
        rootId: WorkspaceRootId.make("root-frontend"),
        alias: "power-dcim-static",
        description: "",
        accessIntent: "write",
        resourceId: frontendId,
        relativeSubpath: "",
        sourcePathAtBind: "/repos/power-dcim-static",
        executionPath: frontendRoot,
        launchBaseRef: null,
        launchBaseCommit: null,
        launchBranch: "lg/multi",
      },
    ],
    createdAt: IsoDateTime.make("2026-12-28T00:00:00.000Z"),
  };
  const thread = {
    ...threadWithHistory("thread-multi-repo", 1),
    branch: null,
    worktreePath: containerPath,
    workspace,
  };
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const openedFile = Promise.withResolvers<ProjectReadFileInput>();
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  using _vcsStatus = answerRpc(WS_METHODS.subscribeVcsStatus, (input: { readonly cwd: string }) => {
    const isBackend = input.cwd === backendRoot;
    const isRepo = isBackend || input.cwd === frontendRoot;
    const event: VcsStatusStreamEvent = {
      _tag: "snapshot",
      local: {
        isRepo,
        hasPrimaryRemote: isRepo,
        isDefaultRef: false,
        refName: isRepo ? "lg/multi" : null,
        hasWorkingTreeChanges: isBackend,
        workingTree: {
          files: isBackend ? [{ path: "main.go", insertions: 145, deletions: 2 }] : [],
          insertions: isBackend ? 145 : 0,
          deletions: isBackend ? 2 : 0,
        },
      },
      remote: null,
    };
    return Stream.concat(Stream.succeed(event), Stream.never);
  });
  using _readFile = answerRpc(WS_METHODS.projectsReadFile, (input: ProjectReadFileInput) => {
    if (input.relativePath.endsWith("index.vue")) openedFile.resolve(input);
    return Effect.succeed({
      path: `${input.cwd}/${input.relativePath}`,
      relativePath: input.relativePath,
      contents: "<template><div>cabinet</div></template>",
      byteLength: 37,
      truncated: false,
    });
  });

  const previousPinnedShortcuts = window.localStorage.getItem(
    CHAT_HEADER_PINNED_SHORTCUTS_STORAGE_KEY,
  );
  window.localStorage.setItem(
    CHAT_HEADER_PINNED_SHORTCUTS_STORAGE_KEY,
    JSON.stringify(["browser", "diff"]),
  );
  using _pinnedShortcuts = {
    [Symbol.dispose]: () => {
      if (previousPinnedShortcuts === null) {
        window.localStorage.removeItem(CHAT_HEADER_PINNED_SHORTCUTS_STORAGE_KEY);
      } else {
        window.localStorage.setItem(
          CHAT_HEADER_PINNED_SHORTCUTS_STORAGE_KEY,
          previousPinnedShortcuts,
        );
      }
    },
  };
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1600, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const changesButton = page.getByRole("button", { name: /145 additions, 2 deletions/ });
  await expect.element(changesButton).toBeEnabled();
  await expect.element(page.getByRole("button", { name: /^Diff\b/ })).toBeEnabled();

  await userEvent.click(changesButton);
  await vi.waitFor(() =>
    expect(document.querySelector("[data-active-tab='true']")).toHaveTextContent("Diff"),
  );
  expect(
    useDiffPanelStore.getState().selectedRepositoryByThreadKey[scopedThreadKey(threadRef)],
  ).toBe(backendId);

  act(() =>
    useRightPanelStore
      .getState()
      .openFile(
        threadRef,
        "power-dcim-static/src/views/monitor/cabinet/index.vue",
        undefined,
        "kept",
      ),
  );
  expect(await openedFile.promise).toMatchObject({
    cwd: frontendRoot,
    relativePath: "src/views/monitor/cabinet/index.vue",
  });
  await expect.element(page.getByRole("combobox", { name: "Repository" })).toHaveValue(frontendId);
});

it("shows the inherited-context divider on a warm-started child thread and opens its source", async () => {
  const source = threadWithHistory("context-source", 1);
  const child = {
    ...threadWithHistory("context-child", 1),
    delegatedContextSource: {
      mode: "fork_thread" as const,
      sourceThreadId: source.id,
      sourceThreadTitle: "Design review",
      selectedItems: 9,
      omittedItems: 0,
      tokenBudget: 8_000,
      sourceWasRunning: false,
    },
  };
  using _environment = installFakeEnvironment([source, child]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${child.id}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  await expect.element(page.getByText("Inherited context · 9 items")).toBeVisible();
  expect(
    [...document.querySelectorAll('[data-privacy="title"]')].some(
      (element) => element.textContent === "Design review",
    ),
  ).toBe(true);
  await userEvent.click(page.getByRole("button", { name: "Open source thread" }));
  await expect.element(page.getByText(`Answer 0 for ${source.id}.`)).toBeVisible();
});

it("shows an informational fork_parent divider under Subagent of without a duplicate source action", async () => {
  const parent = threadWithHistory("context-parent", 1);
  const child = {
    ...threadWithHistory("context-parent-child", 1),
    providerSubagentOf: parent.id,
    delegatedContextSource: {
      mode: "fork_parent" as const,
      sourceThreadId: parent.id,
      selectedItems: 12,
      omittedItems: 4,
      tokenBudget: 8_000,
      sourceWasRunning: true,
    },
  };
  using _environment = installFakeEnvironment([parent, child]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${child.id}`);
  await expect.element(page.getByText("Subagent of")).toBeVisible();
  await expect
    .element(page.getByText("Inherited parent context · 12 items (4 omitted)"))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Open source thread" }))
    .not.toBeInTheDocument();
});

it("omits the source action when the warm-started child is embedded in its source panel", async () => {
  const parent = threadWithHistory("context-embed-parent", 1);
  const child = {
    ...threadWithHistory("context-embed-child", 1),
    providerSubagentOf: parent.id,
    delegatedContextSource: {
      mode: "fork_parent" as const,
      sourceThreadId: parent.id,
      selectedItems: 12,
      omittedItems: 4,
      tokenBudget: 8_000,
      sourceWasRunning: true,
    },
  };
  using _environment = installFakeEnvironment([parent, child]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${parent.id}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  act(() =>
    useRightPanelStore.getState().openThread(scopeThreadRef(ENVIRONMENT_ID, parent.id), child.id),
  );
  await expect
    .element(page.getByText("Inherited parent context · 12 items (4 omitted)"))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Open source thread" }))
    .not.toBeInTheDocument();
});

it("shows inherited context on a warm-started subagent row and nothing extra when fresh", async () => {
  const parentId = ThreadId.make("subagent-parent");
  const warmChildId = ThreadId.make("warm-child");
  const freshChildId = ThreadId.make("fresh-child");
  const now = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
  const subagent = (
    id: string,
    childThreadId: ThreadId,
    title: string,
    contextSource?: OrchestrationV2Subagent["contextSource"],
  ): OrchestrationV2Subagent => ({
    id: NodeId.make(id),
    threadId: parentId,
    runId: null,
    parentNodeId: NodeId.make("parent-node"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId,
    nativeTaskRef: null,
    prompt: title,
    title,
    model: "gpt-5.4",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    ...(contextSource === undefined ? {} : { contextSource }),
    status: "running",
    result: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  });
  const parent = {
    ...threadWithHistory("subagent-parent", 1),
    id: parentId,
    subagents: [
      subagent("warm", warmChildId, "Warm worker", {
        mode: "fork_thread",
        sourceThreadId: ThreadId.make("source-thread"),
        sourceThreadTitle: "Design review",
        selectedItems: 9,
        omittedItems: 2,
        tokenBudget: 8_000,
        sourceWasRunning: false,
      }),
      subagent("fresh", freshChildId, "Fresh worker"),
    ],
  };
  const warmChild = {
    ...threadWithHistory("warm-child", 0),
    id: warmChildId,
    title: "Warm worker",
    providerSubagentOf: parentId,
  };
  const freshChild = {
    ...threadWithHistory("fresh-child", 0),
    id: freshChildId,
    title: "Fresh worker",
    providerSubagentOf: parentId,
  };
  using _environment = installFakeEnvironment([parent, warmChild, freshChild]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${parentId}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  act(() =>
    useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, parentId), "subagents"),
  );
  await vi.waitFor(() => {
    expect(document.querySelector('[data-subagent-panel-row="warm-child"]')?.textContent).toContain(
      "Context from Design review",
    );
  });
  expect(
    [
      ...(document
        .querySelector('[data-subagent-panel-row="warm-child"]')
        ?.querySelectorAll('[data-privacy="title"]') ?? []),
    ].map((element) => element.textContent),
  ).toContain("Design review");
  const warmRow = document.querySelector('[data-subagent-panel-row="warm-child"]');
  expect(warmRow).not.toBeNull();
  await userEvent.hover(warmRow as Element);
  const hoverItemsLine = page.getByText("9 items (2 omitted) · 8k cap");
  await expect.element(hoverItemsLine).toBeVisible();
  const hoverDetail = hoverItemsLine.element().parentElement;
  expect(hoverDetail?.children.length).toBe(2);
  expect(hoverDetail?.children[0]?.textContent).toBe("Context from Design review");
  expect(hoverDetail?.textContent).toBe("Context from Design review9 items (2 omitted) · 8k cap");
  await expect
    .element(page.getByText("Context from Design review", { exact: true }).last())
    .toBeVisible();
  expect(
    document.querySelector('[data-subagent-panel-row="fresh-child"]')?.textContent,
  ).not.toMatch(/Inherited|Context from/);
});
