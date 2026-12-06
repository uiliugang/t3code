import "~/index.css";

import { EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import type { RightPanelSurface } from "~/rightPanelStore";
import { render } from "../../../test/render";
import { ChatRightPanel } from "./ChatRightPanel";

const WIDTH_STORAGE_KEY = "test:chat-right-panel-width";

const DIFF_SURFACE: RightPanelSurface = { id: "diff", kind: "diff" };

function Workspace() {
  const [layout, setLayout] = useState<HTMLDivElement | null>(null);
  const noop = () => {};
  return (
    <div
      ref={setLayout}
      data-testid="workspace"
      className="flex"
      style={{ width: 1400, height: 600 }}
    >
      <div data-testid="chat-column" className="min-w-0 flex-1" />
      <ChatRightPanel
        sheet={false}
        maximized={false}
        workspaceLayoutElement={layout}
        widthStorageKey={WIDTH_STORAGE_KEY}
        sheetAnimationDurationMs={0}
        onCloseSheet={noop}
        open
        keybindings={[]}
        getShortcutContext={() => ({
          terminalFocus: false,
          terminalOpen: false,
          previewFocus: false,
          previewOpen: false,
          rightPanelOpen: true,
          isWeb: true,
          isDesktop: false,
        })}
        surfaces={[DIFF_SURFACE]}
        environmentId={EnvironmentId.make("environment-local")}
        activeSurfaceId={DIFF_SURFACE.id}
        pendingSurfaceIds={new Set()}
        previewSessions={{}}
        desktopByTabId={{}}
        terminalLabelsById={new Map()}
        onActivate={noop}
        onCloseSurface={noop}
        onCloseSelectedSurfaces={noop}
        onCloseOtherSurfaces={noop}
        onCloseSurfacesToRight={noop}
        onCloseAllSurfaces={noop}
        onCopyFilePath={noop}
        onAddBrowser={noop}
        onAddBrowserInProfile={noop}
        onAddTerminal={noop}
        onAddDiff={noop}
        onAddFiles={noop}
        onAddPullRequest={noop}
        onAddPullRequests={noop}
        onAddDevice={noop}
        browserAvailable
        terminalAvailable
        diffAvailable
        filesAvailable
        pullRequestAvailable
        pullRequestsAvailable
        deviceAvailable
      >
        <div data-testid="surface-content" />
      </ChatRightPanel>
    </div>
  );
}

async function useWideViewport() {
  const previous = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1400, 800);
  return {
    async [Symbol.asyncDispose]() {
      await page.viewport(previous.width, previous.height);
    },
  };
}

it("opens at half the usable workspace, leaving the chat the other half", async () => {
  localStorage.removeItem(WIDTH_STORAGE_KEY);
  await using _viewport = await useWideViewport();
  await using screen = await render(<Workspace />);

  const chat = screen.getByTestId("chat-column");
  const panel = screen.container.querySelector<HTMLElement>('[data-preview-panel-mode="inline"]');
  expect(panel).not.toBeNull();

  // The first committed frame is already the measured half, not the 540px fallback.
  expect(Math.round(panel!.getBoundingClientRect().width)).toBe(700);
  await expect.poll(() => Math.round(chat.element().getBoundingClientRect().width)).toBe(700);
  expect(Math.round(panel!.getBoundingClientRect().width)).toBe(700);
  expect(localStorage.getItem(WIDTH_STORAGE_KEY)).toBe(null);
});

it("keeps the share the user dragged instead of the half split", async () => {
  // The stored value is a fraction of the shared row, not a pixel width.
  localStorage.setItem(WIDTH_STORAGE_KEY, JSON.stringify(0.6));
  await using _viewport = await useWideViewport();
  try {
    await using screen = await render(<Workspace />);
    const panel = screen.container.querySelector<HTMLElement>('[data-preview-panel-mode="inline"]');
    expect(panel).not.toBeNull();

    await expect.poll(() => Math.round(panel!.getBoundingClientRect().width)).toBe(840);
  } finally {
    localStorage.removeItem(WIDTH_STORAGE_KEY);
  }
});
