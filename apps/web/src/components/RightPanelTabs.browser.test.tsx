import "~/index.css";

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { createRef } from "react";
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import type { RightPanelSurface } from "~/rightPanelStore";
import { act, render } from "../../test/render";
import {
  dropThreadContext,
  endThreadContextDrag,
  moveThreadContextDrag,
  threadContextDropTargetProps,
} from "./chat/threadContextDrag";
import { ClosedRightPanelThreadDropZone } from "./preview/PreviewPanelShell";
import {
  RightPanelTabs,
  type RightPanelTabsHandle,
  type RightPanelTabsProps,
} from "./RightPanelTabs";
import { subscribePreviewAction } from "./preview/previewActionBus";

const navigateHistory = vi.hoisted(() => vi.fn());
const showContextMenu = vi.hoisted(() => vi.fn());
vi.mock("../navigationHistory", () => ({ canNavigateHistory: () => true, navigateHistory }));
vi.mock(import("../localApi"), async (original) => ({
  ...(await original()),
  readLocalApi: () => ({ contextMenu: { show: showContextMenu } }) as never,
}));

const SIDE_CHAT_TITLE = "مراجعة صفحة الإعدادات قبل إطلاق النسخة الجديدة (v2)";
const REMOTE_PEER_TITLE = "Subagent: keep raw peer title";
const SUBAGENT_RAW_TITLE = "Subagent: Researcher";
vi.mock(import("../state/threads"), async (original) => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const sideChatShellAtom = EffectAtom.make(() => ({
    title: SIDE_CHAT_TITLE,
    lineage: { sideChat: true },
    runtime: null,
  }));
  const remotePeerShellAtom = EffectAtom.make(() => ({
    title: REMOTE_PEER_TITLE,
    lineage: { parentThreadId: null, relationshipToParent: null, sideChat: false },
    source: {
      lineage: { parentThreadId: null, relationshipToParent: null, sideChat: false },
    },
    runtime: null,
  }));
  const subagentShellAtom = EffectAtom.make(() => ({
    title: SUBAGENT_RAW_TITLE,
    lineage: { parentThreadId: "main-1", relationshipToParent: "subagent", sideChat: false },
    source: {
      lineage: { parentThreadId: "main-1", relationshipToParent: "subagent", sideChat: false },
    },
    runtime: null,
  }));
  const approvalSideChatShellAtom = EffectAtom.make(() => ({
    title: "Side review",
    lineage: { sideChat: true },
    hasPendingApprovals: true,
    runtime: null,
  }));
  const emptyShellAtom = EffectAtom.make(null);
  return {
    ...(await original()),
    environmentThreadShells: {
      quietThreadShellAtom: (ref: {
        readonly environmentId: string;
        readonly threadId: string;
      }) => {
        if (ref.threadId === "side-chat-1") return sideChatShellAtom;
        if (ref.threadId === "side-chat-approval") return approvalSideChatShellAtom;
        if (ref.environmentId === "environment-remote" && ref.threadId === "peer-1") {
          return remotePeerShellAtom;
        }
        if (ref.threadId === "subagent-1") return subagentShellAtom;
        return emptyShellAtom;
      },
    } as never,
  };
});

const BROWSER_SURFACE: RightPanelSurface = {
  id: "browser:tab-1",
  kind: "preview",
  resourceId: "tab-1",
};
const DIFF_SURFACE: RightPanelSurface = { id: "diff", kind: "diff" };

function panel(
  activeSurface: RightPanelSurface,
  surfaces: RightPanelSurface[] = [BROWSER_SURFACE, DIFF_SURFACE],
) {
  const noop = () => {};
  const props: RightPanelTabsProps = {
    mode: "inline",
    keybindings: [],
    getShortcutContext: () => ({
      terminalFocus: false,
      terminalOpen: false,
      previewFocus: false,
      previewOpen: true,
      isWeb: true,
      isDesktop: false,
    }),
    surfaces,
    environmentId: EnvironmentId.make("environment-local"),
    activeSurfaceId: activeSurface.id,
    pendingSurfaceIds: new Set(),
    previewSessions: {},
    desktopByTabId: {},
    terminalLabelsById: new Map(),
    onActivate: noop,
    onCloseSurface: noop,
    onCloseSelectedSurfaces: noop,
    onCloseOtherSurfaces: noop,
    onCloseSurfacesToRight: noop,
    onCloseAllSurfaces: noop,
    onCopyFilePath: noop,
    onAddBrowser: noop,
    onAddBrowserInProfile: noop,
    onAddTerminal: noop,
    onAddDiff: noop,
    onAddFiles: noop,
    onAddPullRequest: noop,
    onAddPullRequests: noop,
    onAddDevice: noop,
    browserAvailable: true,
    terminalAvailable: true,
    diffAvailable: true,
    filesAvailable: true,
    pullRequestAvailable: true,
    pullRequestsAvailable: true,
    deviceAvailable: true,
    children: (
      <div data-testid="surface-content">
        {/* Stands in for ServerBrowserSurface, whose page canvas handles thumb buttons itself. */}
        <canvas data-testid="page-canvas" onMouseUp={(event) => event.preventDefault()} />
        <InputGroup>
          <InputGroupInput aria-label="Address" />
          <InputGroupAddon data-testid="address-addon" align="inline-end" />
        </InputGroup>
      </div>
    ),
  };
  return <RightPanelTabs {...props} />;
}

// Chromium focuses on an uncancelled mousedown and runs history back/forward on an
// uncancelled button 3/4 mouseup.
function releaseThumbButton(
  target: Element,
  button: 3 | 4,
): { focusMoved: boolean; routerMoved: boolean } {
  const focused = document.activeElement;
  const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button });
  const up = new MouseEvent("mouseup", { bubbles: true, cancelable: true, button });
  target.dispatchEvent(down);
  target.dispatchEvent(up);
  return {
    focusMoved: !down.defaultPrevented || document.activeElement !== focused,
    routerMoved: !up.defaultPrevented,
  };
}

const STAYS_PUT = { focusMoved: false, routerMoved: false };

describe("right panel thumb buttons", () => {
  it("go back and forward in the active browser tab instead of the app router", async () => {
    const actions: string[] = [];
    using _subscription = { [Symbol.dispose]: subscribePreviewAction((a) => actions.push(a)) };
    await using screen = await render(panel(BROWSER_SURFACE));
    const tabStrip = screen.container.querySelector("[data-right-panel-tabbar]")!;
    const content = screen.getByTestId("surface-content").element();

    expect(releaseThumbButton(tabStrip, 3)).toEqual(STAYS_PUT);
    expect(releaseThumbButton(content, 4)).toEqual(STAYS_PUT);
    // The address addon focuses its input on press; a thumb press must leave focus alone.
    expect(releaseThumbButton(screen.getByTestId("address-addon").element(), 3)).toEqual(STAYS_PUT);
    expect(actions).toEqual(["back", "forward", "back"]);

    // The page canvas already went back in the tab; the panel must not go back a second time.
    releaseThumbButton(screen.getByTestId("page-canvas").element(), 3);
    expect(actions).toEqual(["back", "forward", "back"]);
  });
});

async function pressModT() {
  const event = new KeyboardEvent("keydown", {
    key: "t",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  await act(() => {
    document.body.dispatchEvent(event);
  });
  return event.defaultPrevented;
}

describe("add surface launcher", () => {
  it("opens another browser tab from the add menu while a browser tab is already active", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const onAddBrowser = vi.fn();
    await using _screen = await render(
      <RightPanelTabs
        {...(panel(BROWSER_SURFACE).props as RightPanelTabsProps)}
        open
        surfaces={[BROWSER_SURFACE]}
        activeSurfaceId={BROWSER_SURFACE.id}
        keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
        onAddBrowser={onAddBrowser}
      >
        {null}
      </RightPanelTabs>,
    );

    await userEvent.click(page.getByRole("button", { name: "Add panel surface" }));
    const menu = page.getByRole("menu");
    await expect.element(menu).toBeVisible();
    await vi.waitFor(() => {
      expect(menu.element().contains(document.activeElement)).toBe(true);
    });
    await userEvent.keyboard("b");
    await vi.waitFor(() => {
      expect(onAddBrowser).toHaveBeenCalledTimes(1);
    });
  });

  it("adds a side chat tab to the already open split from the add menu", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const onAddSideChat = vi.fn();
    await using _screen = await render(
      <RightPanelTabs
        {...(panel(BROWSER_SURFACE).props as RightPanelTabsProps)}
        open
        surfaces={[BROWSER_SURFACE]}
        activeSurfaceId={BROWSER_SURFACE.id}
        keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
        onAddSideChat={onAddSideChat}
        sideChatAvailable
      >
        {null}
      </RightPanelTabs>,
    );

    await userEvent.click(page.getByRole("button", { name: "Add panel surface" }));
    await expect.element(page.getByRole("menu")).toBeVisible();
    await page.getByRole("menuitem", { name: /Side chat/ }).click();
    await vi.waitFor(() => {
      expect(onAddSideChat).toHaveBeenCalledTimes(1);
    });
    // The tab joins the panel that is already open instead of opening a second one.
    expect(document.querySelectorAll('[data-preview-panel-mode="inline"]')).toHaveLength(1);
  });

  it("keeps menu focus and surface shortcuts working when Mod+T is pressed again while the Add menu is open", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const onAddFiles = vi.fn();
    await using _screen = await render(
      <RightPanelTabs
        {...(panel(DIFF_SURFACE).props as RightPanelTabsProps)}
        open
        surfaces={[]}
        activeSurfaceId={null}
        keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
        onAddFiles={onAddFiles}
      >
        {null}
      </RightPanelTabs>,
    );

    expect(await pressModT()).toBe(true);
    const menu = page.getByRole("menu");
    await expect.element(menu).toBeVisible();
    await vi.waitFor(() => {
      expect(menu.element().contains(document.activeElement)).toBe(true);
    });

    expect(await pressModT()).toBe(true);
    await expect.element(menu).toBeVisible();
    await vi.waitFor(() => {
      expect(menu.element().contains(document.activeElement)).toBe(true);
    });

    await userEvent.keyboard("f");
    await vi.waitFor(() => {
      expect(onAddFiles).toHaveBeenCalledTimes(1);
    });
    await expect.element(menu).not.toBeInTheDocument();
  });
});

describe("preview file tab context menu", () => {
  it("offers Keep open on preview file tabs and omits it on kept file tabs", async () => {
    showContextMenu.mockReset();
    const previewFile: RightPanelSurface = {
      id: "file:src/preview.ts",
      kind: "file",
      relativePath: "src/preview.ts",
      revealLine: null,
      revealRequestId: 1,
      tabMode: "preview",
    };
    const keptFile: RightPanelSurface = {
      id: "file:src/kept.ts",
      kind: "file",
      relativePath: "src/kept.ts",
      revealLine: null,
      revealRequestId: 2,
    };
    const onKeepFile = vi.fn();
    await using screen = await render(
      <RightPanelTabs
        {...(panel(previewFile).props as RightPanelTabsProps)}
        surfaces={[previewFile, keptFile]}
        activeSurfaceId={previewFile.id}
        onKeepFile={onKeepFile}
      >
        {null}
      </RightPanelTabs>,
    );

    showContextMenu.mockResolvedValueOnce("keep-open");
    await act(async () => {
      screen
        .getByRole("button", { name: "preview.ts" })
        .element()
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(onKeepFile).toHaveBeenCalledWith("src/preview.ts");
    });
    const previewItems = showContextMenu.mock.calls[0]?.[0] as Array<{ id: string; label: string }>;
    expect(previewItems).toContainEqual({ id: "keep-open", label: "Keep open" });

    showContextMenu.mockResolvedValueOnce(null);
    await act(async () => {
      screen
        .getByRole("button", { name: "kept.ts" })
        .element()
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(showContextMenu).toHaveBeenCalledTimes(2);
    });
    const keptItems = showContextMenu.mock.calls[1]?.[0] as Array<{ id: string; label: string }>;
    expect(keptItems.some((item) => item.id === "keep-open")).toBe(false);
  });

  it("offers Move to bottom drawer on terminal tabs and invokes the callback", async () => {
    showContextMenu.mockReset();
    const terminalSurface: RightPanelSurface = {
      id: "terminal:term-1",
      kind: "terminal",
      resourceId: "term-1",
      terminalIds: ["term-1", "term-2"],
      activeTerminalId: "term-2",
      splitDirection: "vertical",
    };
    const onMoveTerminalToDrawer = vi.fn();
    await using screen = await render(
      <RightPanelTabs
        {...(panel(terminalSurface).props as RightPanelTabsProps)}
        surfaces={[terminalSurface, DIFF_SURFACE]}
        activeSurfaceId={terminalSurface.id}
        terminalLabelsById={new Map([["term-2", "Shell 2"]])}
        onMoveTerminalToDrawer={onMoveTerminalToDrawer}
      >
        {null}
      </RightPanelTabs>,
    );

    showContextMenu.mockResolvedValueOnce("move-to-drawer");
    await act(async () => {
      screen
        .getByRole("button", { name: "Shell 2" })
        .element()
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(onMoveTerminalToDrawer).toHaveBeenCalledWith(terminalSurface);
    });
    const terminalItems = showContextMenu.mock.calls[0]?.[0] as Array<{
      id: string;
      label: string;
    }>;
    expect(terminalItems).toContainEqual({
      id: "move-to-drawer",
      label: "Move to bottom drawer",
    });

    showContextMenu.mockResolvedValueOnce(null);
    await act(async () => {
      screen
        .getByRole("button", { name: "Diff" })
        .element()
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(showContextMenu).toHaveBeenCalledTimes(2);
    });
    const diffItems = showContextMenu.mock.calls[1]?.[0] as Array<{ id: string; label: string }>;
    expect(diffItems.some((item) => item.id === "move-to-drawer")).toBe(false);
  });
});

describe("side chat tab", () => {
  it("lays a right-to-left title out right to left in its tooltip", async () => {
    const sideChat: RightPanelSurface = {
      id: "thread:side-chat-1",
      kind: "thread",
      threadId: ThreadId.make("side-chat-1"),
    };
    await using screen = await render(panel(sideChat, [sideChat, DIFF_SURFACE]));
    await screen.getByText(SIDE_CHAT_TITLE, { exact: true }).hover();
    await vi.waitFor(() => {
      expect(page.getByText(SIDE_CHAT_TITLE, { exact: true }).all()).toHaveLength(2);
    });
    const tooltipTitle = page.getByText(SIDE_CHAT_TITLE, { exact: true }).last();
    await expect.element(tooltipTitle).toBeVisible();
    expect(tooltipTitle.element().closest("button")).toBeNull();
    expect(tooltipTitle.element().getAttribute("dir")).toBe("rtl");
    expect(tooltipTitle.element().getAttribute("data-privacy")).toBe("title");
  });

  it("renders peer-thread titles raw across environments, strips subagent prefixes only on subagents, and offers swap only on thread tabs", async () => {
    showContextMenu.mockReset();
    const remotePeer: RightPanelSurface = {
      id: "thread:environment-remote:peer-1",
      kind: "thread",
      environmentId: EnvironmentId.make("environment-remote"),
      threadId: ThreadId.make("peer-1"),
    };
    const subagent: RightPanelSurface = {
      id: "thread:subagent-1",
      kind: "thread",
      threadId: ThreadId.make("subagent-1"),
    };
    const linked: RightPanelSurface = {
      id: "linked-thread:environment-local:env-linked:remote-1",
      kind: "linked-thread",
      viaEnvironmentId: EnvironmentId.make("environment-local"),
      environmentId: EnvironmentId.make("env-linked"),
      threadId: ThreadId.make("remote-1"),
      label: "vm-1",
      title: "Linked thread",
    };
    const onSwapWithMainView = vi.fn();
    const onOpenInMainView = vi.fn();
    await using screen = await render(
      <RightPanelTabs
        {...(panel(remotePeer).props as RightPanelTabsProps)}
        surfaces={[remotePeer, subagent, linked]}
        activeSurfaceId={remotePeer.id}
        onSwapWithMainView={onSwapWithMainView}
        onOpenInMainView={onOpenInMainView}
      >
        {null}
      </RightPanelTabs>,
    );

    await expect.element(screen.getByRole("tab", { name: REMOTE_PEER_TITLE })).toBeVisible();
    await expect.element(screen.getByRole("tab", { name: "Researcher" })).toBeVisible();

    showContextMenu.mockResolvedValueOnce("swap-with-main-view");
    await act(async () => {
      screen
        .getByRole("button", { name: REMOTE_PEER_TITLE })
        .element()
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(onSwapWithMainView).toHaveBeenCalledWith(remotePeer);
    });
    const peerItems = showContextMenu.mock.calls[0]?.[0] as Array<{ id: string; label: string }>;
    expect(peerItems).toContainEqual({ id: "swap-with-main-view", label: "Swap with main view" });

    showContextMenu.mockResolvedValueOnce(null);
    await act(async () => {
      screen
        .getByRole("button", { name: "Linked thread" })
        .element()
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(showContextMenu).toHaveBeenCalledTimes(2);
    });
    const linkedItems = showContextMenu.mock.calls[1]?.[0] as Array<{ id: string; label: string }>;
    expect(linkedItems.some((item) => item.id === "swap-with-main-view")).toBe(false);
    expect(linkedItems).toContainEqual({ id: "open-in-main-view", label: "Open in main view" });
  });

  it("accepts sidebar thread drops on the inline panel without intercepting inner composer drop targets", async () => {
    const onDropThreads = vi.fn();
    const onComposerDrop = vi.fn();
    const dropped = [
      {
        environmentId: EnvironmentId.make("environment-remote"),
        threadId: ThreadId.make("peer-1"),
        title: REMOTE_PEER_TITLE,
      },
    ];
    await using screen = await render(
      <div style={{ width: 600, height: 400 }}>
        <RightPanelTabs
          {...(panel(DIFF_SURFACE).props as RightPanelTabsProps)}
          open
          surfaces={[DIFF_SURFACE]}
          activeSurfaceId={DIFF_SURFACE.id}
          onDropThreads={onDropThreads}
        >
          <div data-testid="panel-body" className="flex h-full flex-col">
            <div data-testid="panel-area" className="h-24 w-full" />
            <div
              data-testid="inner-composer"
              {...threadContextDropTargetProps()}
              ref={(node) => {
                if (!node) return;
                const listener = (event: Event) => {
                  onComposerDrop((event as CustomEvent).detail);
                };
                node.addEventListener("t3-thread-context-drop", listener);
                return () => node.removeEventListener("t3-thread-context-drop", listener);
              }}
              className="h-24 w-full"
            />
          </div>
        </RightPanelTabs>
      </div>,
    );

    const panelRect = screen.getByTestId("panel-area").element().getBoundingClientRect();
    await act(() => {
      expect(
        dropThreadContext(
          { x: panelRect.left + panelRect.width / 2, y: panelRect.top + panelRect.height / 2 },
          dropped,
        ),
      ).toBe(true);
    });
    expect(onDropThreads).toHaveBeenCalledWith(dropped);
    expect(onComposerDrop).not.toHaveBeenCalled();

    const composerRect = screen.getByTestId("inner-composer").element().getBoundingClientRect();
    await act(() => {
      expect(
        dropThreadContext(
          {
            x: composerRect.left + composerRect.width / 2,
            y: composerRect.top + composerRect.height / 2,
          },
          dropped,
        ),
      ).toBe(true);
    });
    expect(onComposerDrop).toHaveBeenCalledWith(dropped);
    expect(onDropThreads).toHaveBeenCalledTimes(1);
  });
});

describe("right panel tablist semantics", () => {
  it("exposes role=tablist, role=tab, and aria-selected on panel tabs", async () => {
    await using screen = await render(panel(BROWSER_SURFACE));
    await expect.element(screen.getByRole("tablist", { name: "Panel tabs" })).toBeVisible();
    await expect
      .element(screen.getByRole("tab", { name: "Browser" }))
      .toHaveAttribute("aria-selected", "true");
    await expect
      .element(screen.getByRole("tab", { name: "Diff" }))
      .toHaveAttribute("aria-selected", "false");
  });
});

describe("tab status dots and attention quick jump", () => {
  const APPROVAL_THREAD_SURFACE: RightPanelSurface = {
    id: "thread:side-chat-approval",
    kind: "thread",
    threadId: ThreadId.make("side-chat-approval"),
  };
  const TERMINAL_SURFACE: RightPanelSurface = {
    id: "terminal:term-1",
    kind: "terminal",
    resourceId: "term-1",
    terminalIds: ["term-1"],
    activeTerminalId: "term-1",
  };
  const SUBAGENTS_SURFACE: RightPanelSurface = {
    id: "subagents",
    kind: "subagents",
  };

  it("renders static semantic dots, elevates inactive attention tabs, and jumps via button and handle", async () => {
    const onActivate = vi.fn();
    const tabsRef = createRef<RightPanelTabsHandle>();
    const surfaces: RightPanelSurface[] = [
      DIFF_SURFACE,
      APPROVAL_THREAD_SURFACE,
      TERMINAL_SURFACE,
      SUBAGENTS_SURFACE,
    ];
    const failedTerminalSessions = new Map([
      [
        "term-1",
        {
          status: "exited" as const,
          exitCode: 1,
          hasRunningSubprocess: false,
        },
      ],
    ]);

    const makeElement = (activeSurfaceId: string) => (
      <RightPanelTabs
        {...(panel(DIFF_SURFACE, surfaces).props as RightPanelTabsProps)}
        ref={tabsRef}
        open
        surfaces={surfaces}
        activeSurfaceId={activeSurfaceId}
        keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
        terminalLabelsById={new Map([["term-1", "Build"]])}
        terminalSessionsById={failedTerminalSessions}
        subagentsStatus="running"
        onActivate={onActivate}
      >
        {null}
      </RightPanelTabs>
    );

    await using screen = await render(makeElement(DIFF_SURFACE.id));

    const approvalTab = screen.getByRole("tab", { name: "Side review · needs approval" });
    const terminalTab = screen.getByRole("tab", { name: "Build · command failed" });
    const subagentsTab = screen.getByRole("tab", { name: "Subagents · running" });
    await expect.element(approvalTab).toBeVisible();
    await expect.element(terminalTab).toBeVisible();
    await expect.element(subagentsTab).toBeVisible();

    expect(approvalTab.element().className).toContain("text-foreground/90");
    expect(terminalTab.element().className).toContain("text-foreground/90");
    expect(subagentsTab.element().className).not.toContain("text-foreground/90");

    const approvalDot = approvalTab.element().querySelector("[data-tab-status]");
    const terminalDot = terminalTab.element().querySelector("[data-tab-status]");
    const subagentsDot = subagentsTab.element().querySelector("[data-tab-status]");
    expect(approvalDot?.className).toContain("bg-info");
    expect(terminalDot?.className).toContain("bg-destructive");
    expect(subagentsDot?.className).toContain("bg-muted-foreground");
    for (const dot of [approvalDot, terminalDot, subagentsDot]) {
      expect(dot?.className).not.toContain("animate-pulse");
      expect(dot?.className).not.toContain("animate-ping");
    }

    const jumpButton = screen.getByRole("button", { name: "Jump to next tab needing attention" });
    await expect.element(jumpButton).toBeVisible();
    expect(jumpButton.element().textContent).toBe("2");
    expect(jumpButton.element().querySelector("[data-attention-tone]")?.className).toContain(
      "bg-destructive",
    );

    await userEvent.click(jumpButton);
    expect(onActivate).toHaveBeenLastCalledWith(APPROVAL_THREAD_SURFACE);

    // Once the failed terminal is active, only the approval tab remains inactive -> info tone, count 1.
    await screen.rerender(makeElement(TERMINAL_SURFACE.id));
    expect(jumpButton.element().textContent).toBe("1");
    expect(jumpButton.element().querySelector("[data-attention-tone]")?.className).toContain(
      "bg-info",
    );

    // Imperative handle cycles consistently to the approval tab.
    let jumped = false;
    await act(() => {
      jumped = tabsRef.current?.focusNextAttentionTab() ?? false;
    });
    expect(jumped).toBe(true);
    expect(onActivate).toHaveBeenLastCalledWith(APPROVAL_THREAD_SURFACE);

    // When the active tab is the ONLY attention tab, the jump button does not render and handle returns false.
    await screen.rerender(
      <RightPanelTabs
        {...(panel(APPROVAL_THREAD_SURFACE, [DIFF_SURFACE, APPROVAL_THREAD_SURFACE])
          .props as RightPanelTabsProps)}
        ref={tabsRef}
        open
        surfaces={[DIFF_SURFACE, APPROVAL_THREAD_SURFACE]}
        activeSurfaceId={APPROVAL_THREAD_SURFACE.id}
        keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
        onActivate={onActivate}
      >
        {null}
      </RightPanelTabs>,
    );
    await expect
      .element(screen.getByRole("button", { name: "Jump to next tab needing attention" }))
      .not.toBeInTheDocument();
    expect(tabsRef.current?.focusNextAttentionTab()).toBe(false);
  });

  it("disables Swap with main view in the tab context menu when the thread is ineligible", async () => {
    showContextMenu.mockReset();
    showContextMenu.mockResolvedValue(null);
    const onSwapWithMainView = vi.fn();
    const peerSurface: RightPanelSurface = {
      id: "thread:environment-remote:peer-1",
      kind: "thread",
      environmentId: EnvironmentId.make("environment-remote"),
      threadId: ThreadId.make("peer-1"),
    };
    const element = panel(peerSurface, [DIFF_SURFACE, peerSurface]);
    await using screen = await render(
      <RightPanelTabs
        {...(element.props as RightPanelTabsProps)}
        onSwapWithMainView={onSwapWithMainView}
        canSwapWithMainView={() => false}
      >
        {null}
      </RightPanelTabs>,
    );

    const tab = screen.getByRole("tab", { name: REMOTE_PEER_TITLE });
    await act(async () => {
      tab
        .element()
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });

    expect(showContextMenu).toHaveBeenCalledTimes(1);
    const items = showContextMenu.mock.calls[0]?.[0] as ReadonlyArray<{
      id: string;
      disabled?: boolean;
    }>;
    expect(items.find((item) => item.id === "swap-with-main-view")).toMatchObject({
      id: "swap-with-main-view",
      disabled: true,
    });
    expect(onSwapWithMainView).not.toHaveBeenCalled();
  });

  it("renders a peer thread's isolated diff tab with its thread title and privacy marker", async () => {
    const peerDiffSurface: RightPanelSurface = {
      id: "diff:environment-remote%3Apeer-1",
      kind: "diff",
      sourceThreadRef: scopeThreadRef(
        EnvironmentId.make("environment-remote"),
        ThreadId.make("peer-1"),
      ),
    };
    const element = panel(peerDiffSurface, [DIFF_SURFACE, peerDiffSurface]);
    await using screen = await render(
      <RightPanelTabs {...(element.props as RightPanelTabsProps)}>{null}</RightPanelTabs>,
    );

    const peerDiffTab = screen.getByRole("tab", { name: `Diff · ${REMOTE_PEER_TITLE}` });
    await expect.element(peerDiffTab).toBeVisible();
    expect(peerDiffTab.element().querySelector('[data-privacy="title"]')).not.toBeNull();
  });

  it("shows the closed-panel right-edge drop zone only while dragging a thread and opens on drop", async () => {
    const onDrop = vi.fn();
    await using screen = await render(
      <div className="relative h-64 w-96">
        <ClosedRightPanelThreadDropZone
          enabled
          environmentId={EnvironmentId.make("environment-a")}
          targetKey="closed-right-panel:main"
          onDrop={onDrop}
        />
      </div>,
    );

    await expect
      .element(screen.getByTestId("closed-right-panel-drop-zone"))
      .not.toBeInTheDocument();

    const dropped = [
      {
        environmentId: EnvironmentId.make("environment-remote"),
        threadId: ThreadId.make("peer-1"),
      },
    ];
    try {
      await act(async () => {
        moveThreadContextDrag({ x: 10, y: 10 }, { title: REMOTE_PEER_TITLE, count: 1 });
      });

      const zone = screen.getByTestId("closed-right-panel-drop-zone");
      await expect.element(zone).toBeVisible();
      const rect = zone.element().getBoundingClientRect();
      const point = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };

      await act(async () => {
        moveThreadContextDrag(point, { title: REMOTE_PEER_TITLE, count: 1 });
      });
      expect(zone.element().getAttribute("data-thread-context-over")).toBe("true");

      await act(async () => {
        expect(dropThreadContext(point, dropped)).toBe(true);
      });
      expect(onDrop).toHaveBeenCalledTimes(1);
      expect(onDrop).toHaveBeenCalledWith(dropped);
    } finally {
      await act(async () => {
        endThreadContextDrag();
      });
    }
  });
});
