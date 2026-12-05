import "~/index.css";

import { linkedThreadSurface } from "~/linkedThreadSurface";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { act, render } from "../../test/render";
import { privacyThreadAlias } from "~/privacy/privacyDisplay";
import { setPrivacyModeEnabled } from "~/privacy/privacyMode";
import type { RightPanelSurface } from "~/rightPanelStore";
import { RightPanelTabs, type RightPanelTabsProps } from "./RightPanelTabs";

const thisEnvironment = EnvironmentId.make("this-environment");
const linkedEnvironment = EnvironmentId.make("linked-environment");
const firstThread = ThreadId.make("first-thread");
const secondThread = ThreadId.make("second-thread");

const firstSurface = linkedThreadSurface({
  viaEnvironmentId: thisEnvironment,
  environmentId: linkedEnvironment,
  threadId: firstThread,
  label: "Linked",
  title: "SENTINEL FIRST THREAD",
});
const secondSurface = linkedThreadSurface({
  viaEnvironmentId: thisEnvironment,
  environmentId: linkedEnvironment,
  threadId: secondThread,
  label: "Linked",
  title: "SENTINEL SECOND THREAD",
});
const untitledSurface = linkedThreadSurface({
  viaEnvironmentId: thisEnvironment,
  environmentId: EnvironmentId.make("other-environment"),
  threadId: ThreadId.make("untitled-thread"),
  label: "Other",
  title: null,
});

const firstAlias = privacyThreadAlias({ environmentId: linkedEnvironment, id: firstThread });
const secondAlias = privacyThreadAlias({ environmentId: linkedEnvironment, id: secondThread });

function panelProps(surfaces: RightPanelSurface[]): RightPanelTabsProps {
  const noop = () => {};
  return {
    mode: "embedded",
    keybindings: [],
    getShortcutContext: () => ({
      terminalFocus: false,
      terminalOpen: false,
      previewFocus: false,
      previewOpen: false,
      isWeb: true,
      isDesktop: false,
    }),
    surfaces,
    environmentId: thisEnvironment,
    activeSurfaceId: surfaces[0]?.id ?? null,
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
    children: null,
  };
}

it("redacts every open linked-thread tab, and the panel title, as soon as the mode changes", async () => {
  using _privacy = { [Symbol.dispose]: () => setPrivacyModeEnabled(false) };
  setPrivacyModeEnabled(false);
  const surfaces = [firstSurface, secondSurface, untitledSurface];
  await using screen = await render(<RightPanelTabs {...panelProps(surfaces)} />);

  expect(screen.container.textContent).toContain("SENTINEL FIRST THREAD");
  expect(screen.container.textContent).toContain("SENTINEL SECOND THREAD");

  await act(() => setPrivacyModeEnabled(true));

  // The second tab is open but not active; both still read as aliases.
  await expect.element(screen.getByRole("button", { name: firstAlias, exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: secondAlias, exact: true }))
    .toBeVisible();
  await expect.element(screen.getByRole("button", { name: `Close ${firstAlias}` })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: `Close ${secondAlias}` })).toBeVisible();
  await expect
    .element(screen.getByRole("region", { name: `Workspace panel: ${firstAlias}` }))
    .toBeVisible();
  // A linked thread with no title keeps the environment fallback rather than gaining an alias.
  await expect.element(screen.getByRole("button", { name: "Thread on Other" })).toBeVisible();

  expect(screen.container.textContent).not.toContain("SENTINEL FIRST THREAD");
  expect(screen.container.textContent).not.toContain("SENTINEL SECOND THREAD");

  await act(() => setPrivacyModeEnabled(false));

  await expect
    .element(screen.getByRole("button", { name: "SENTINEL FIRST THREAD", exact: true }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "SENTINEL SECOND THREAD", exact: true }))
    .toBeVisible();
});
