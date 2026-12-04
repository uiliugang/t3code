import { ChatAttachmentId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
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

function messageRow(
  id: string,
  message: Record<string, unknown>,
  attachments?: ReadonlyArray<Record<string, unknown>>,
) {
  return {
    kind: "message",
    id,
    createdAt: at,
    message: {
      id: MessageId.make(id),
      role: "user",
      runId: null,
      createdAt: at,
      updatedAt: at,
      streaming: false,
      ...message,
      ...(attachments === undefined ? {} : { attachments }),
    },
  } as never;
}

async function renderRow(row: unknown) {
  return render(
    <AppAtomRegistryProvider>
      <TimelineRowCtx value={context}>
        <UserMessageRow row={row as never} />
      </TimelineRowCtx>
    </AppAtomRegistryProvider>,
  );
}

it("falls back to a neutral summary for an automation prompt without a task name", async () => {
  using _cleanup = {
    [Symbol.dispose]: () => setPrivacyModeEnabled(false),
  };
  setPrivacyModeEnabled(true);
  await using screen = await renderRow(
    messageRow("row-automation-prompt", {
      text: "[Triggered by schedule task: nightly]\n\nSENTINEL AUTOMATION PROMPT",
      createdBy: "agent",
    }),
  );

  expect(screen.container.textContent).toContain("Hidden in privacy mode");
  expect(screen.container.textContent).not.toContain("SENTINEL AUTOMATION PROMPT");
  expect(screen.container.textContent).toContain("Automation");
});

it("keeps a neutral placeholder for a files-only message", async () => {
  using _cleanup = {
    [Symbol.dispose]: () => setPrivacyModeEnabled(false),
  };
  setPrivacyModeEnabled(true);
  await using screen = await renderRow(
    messageRow("row-files", { text: "" }, [
      {
        type: "file",
        id: ChatAttachmentId.make("file-1"),
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 12,
      },
    ]),
  );

  expect(screen.container.textContent).toContain("Hidden in privacy mode");
  expect(screen.container.textContent).toContain("You");
});

it("keeps a neutral placeholder for an audio-only message", async () => {
  using _cleanup = {
    [Symbol.dispose]: () => setPrivacyModeEnabled(false),
  };
  setPrivacyModeEnabled(true);
  await using screen = await renderRow(
    messageRow("row-audio", { text: "" }, [
      {
        type: "file",
        id: ChatAttachmentId.make("audio-1"),
        name: "recording.mp3",
        mimeType: "audio/mpeg",
        sizeBytes: 12,
      },
    ]),
  );

  expect(screen.container.textContent).toContain("Hidden in privacy mode");
  expect(screen.container.textContent).toContain("You");
});
