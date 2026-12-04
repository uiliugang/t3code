import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { setPrivacyModeEnabled } from "../../privacy/privacyMode";
import { UserMessageRow } from "./TimelineUserMessageRow";
import { TimelineRowCtx } from "./timelineRowContext";

const at = "2026-01-01T00:00:00.000Z";
const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("thread");

const row = {
  kind: "message",
  id: "row-1",
  createdAt: at,
  message: {
    id: MessageId.make("message-1"),
    role: "user",
    text: "SENTINEL MESSAGE TEXT",
    runId: null,
    createdAt: at,
    updatedAt: at,
    streaming: false,
  },
} as never;

const context = {
  activeThreadEnvironmentId: environmentId,
  threadRef: { environmentId, threadId },
  skills: [],
  markdownCwd: undefined,
  onImageExpand: () => {},
  onFileOpen: () => {},
  resolvedTheme: "light",
  timestampFormat: "locale",
  findActive: false,
  onOpenThread: () => {},
  onRevertToTurnCount: () => {},
  onUseArtifactTemplate: () => {},
  onAppFullscreenChange: () => {},
  onRunShellCommand: () => {},
  onSendAppMessage: undefined,
  listRef: { current: null },
  runs: [],
  citationRequest: null,
  routeThreadKey: "environment:thread",
  workspaceRoot: undefined,
} as never;

it("replaces message text while keeping the speaker row", async () => {
  using _cleanup = {
    [Symbol.dispose]: () => setPrivacyModeEnabled(false),
  };
  setPrivacyModeEnabled(true);
  await using screen = await render(
    <AppAtomRegistryProvider>
      <TimelineRowCtx value={context}>
        <UserMessageRow row={row} />
      </TimelineRowCtx>
    </AppAtomRegistryProvider>,
  );

  expect(screen.container.textContent).not.toContain("SENTINEL MESSAGE TEXT");
  expect(screen.container.textContent).toContain("Hidden in privacy mode");
  expect(screen.container.textContent).toContain("You");
});
