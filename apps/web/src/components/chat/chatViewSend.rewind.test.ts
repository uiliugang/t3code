import {
  ChatAttachmentId,
  ComposerContextId,
  EnvironmentId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { useComposerDraftStore } from "../../composerDraftStore";
import { randomUUID } from "../../lib/utils";
import type { ChatMessage } from "../../types";
import {
  clearPrefetchedRevertedMessageAttachments,
  prefetchRevertedMessageAttachments,
  rewindToMessage,
} from "./chatViewSend";
import { formatInlineContextReference } from "../../lib/composerContextReferences";

const preparation = vi.hoisted(() => ({
  wait: undefined as Promise<void> | undefined,
  unavailable: undefined as string | undefined,
  calls: 0,
}));

vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  readPreparedConnection: () => ({ httpBaseUrl: "http://localhost" }),
}));

vi.mock("../ChatView.logic", () => ({
  prepareRevertedMessageAttachments: async ({ message }: { message: ChatMessage }) => {
    preparation.calls += 1;
    await preparation.wait;
    if (message.attachments?.some((attachment) => attachment.id === preparation.unavailable)) {
      throw new Error("Attachment expired");
    }
    return (message.attachments ?? []).map(
      (attachment) => new File(["attachment"], attachment.name, { type: attachment.mimeType }),
    );
  },
  waitForRevertedMessage: async (
    _ref: unknown,
    _count: unknown,
    _commandId: unknown,
    revert: () => Promise<void>,
  ) => {
    await revert();
    return [];
  },
}));

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

it("keeps attachment positions when the user edits while files are restored", async () => {
  const { store, target, input } = setup(true);
  const secondId = ChatAttachmentId.make("second-file");
  const attachments = [
    ...input.message.attachments!,
    { id: secondId, type: "file", name: "other.txt", mimeType: "text/plain", sizeBytes: 10 },
  ];
  const records = attachments.map((attachment, index) => ({
    version: 1 as const,
    kind: "file" as const,
    contextId: ComposerContextId.make(`file_old-${index}`),
    label: attachment.name,
    attachmentId: attachment.id,
    name: attachment.name,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
  }));
  const message = {
    ...input.message,
    attachments,
    context: { version: 1 as const, records },
    text: `Compare ${formatInlineContextReference(records[0]!)} with ${formatInlineContextReference(records[1]!)}`,
  };
  const gate = deferred();
  preparation.wait = gate.promise;
  try {
    const waiting = rewindToMessage({
      ...input,
      message,
      revertThreadCheckpoint: async () => AsyncResult.success(undefined),
    });
    const recalled = store.getComposerDraft(target)!.prompt;
    store.setPrompt(target, `${recalled.replace("Compare", "Inspect")} and explain why`);
    gate.resolve();
    expect(await waiting).toMatchObject({ error: null });
    const draft = store.getComposerDraft(target)!;
    const [first, second] = draft.files;
    expect(draft.prompt).toContain(
      formatInlineContextReference({
        kind: "file",
        contextId: `file_${first!.id}`,
        label: first!.name,
      }),
    );
    expect(draft.prompt).toContain(
      formatInlineContextReference({
        kind: "file",
        contextId: `file_${second!.id}`,
        label: second!.name,
      }),
    );
    expect(draft.prompt).toContain("and explain why");
    expect(draft.prompt).toContain("Inspect");
  } finally {
    preparation.wait = undefined;
  }
});

it("does not restore an attachment whose chip was deleted while it downloaded", async () => {
  const { store, target, input } = setup(true);
  const attachment = input.message.attachments![0]!;
  const record = {
    version: 1 as const,
    kind: "file" as const,
    contextId: ComposerContextId.make("file_old"),
    label: attachment.name,
    attachmentId: attachment.id,
    name: attachment.name,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
  };
  const message = {
    ...input.message,
    context: { version: 1 as const, records: [record] },
    text: `Read ${formatInlineContextReference(record)}`,
  };
  const gate = deferred();
  preparation.wait = gate.promise;
  try {
    const waiting = rewindToMessage({
      ...input,
      message,
      revertThreadCheckpoint: async () => AsyncResult.success(undefined),
    });
    store.setPrompt(target, "Read");
    gate.resolve();
    expect(await waiting).toMatchObject({ error: null });
    expect(store.getComposerDraft(target)!.files).toHaveLength(0);
  } finally {
    preparation.wait = undefined;
  }
});

it.each(["Read", ""])(
  "can retry after removing an unavailable attachment chip (text: %s)",
  async (text) => {
    const { store, target, input } = setup(true);
    const attachment = input.message.attachments![0]!;
    const record = {
      version: 1 as const,
      kind: "file" as const,
      contextId: ComposerContextId.make("file_expired"),
      label: attachment.name,
      attachmentId: attachment.id,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
    };
    const rewind = {
      ...input,
      message: {
        ...input.message,
        context: { version: 1 as const, records: [record] },
        text: [text, formatInlineContextReference(record)].filter(Boolean).join(" "),
      },
      revertThreadCheckpoint: async () => AsyncResult.success(undefined),
    };
    preparation.unavailable = attachment.id;
    try {
      expect(await rewindToMessage(rewind)).toMatchObject({ error: "Attachment expired" });
      store.setPrompt(target, text);
      expect(await rewindToMessage(rewind)).toMatchObject({ error: null });
      expect(store.getComposerDraft(target)?.files ?? []).toHaveLength(0);
    } finally {
      preparation.unavailable = undefined;
    }
  },
);

it.each(["during download", "after checkpoint failure"] as const)(
  "handles a skipped chip reappearing %s",
  async (when) => {
    const { store, target, input } = setup(true);
    const first = input.message.attachments![0]!;
    const attachments = [
      first,
      { ...first, id: ChatAttachmentId.make("other"), name: "other.txt" },
    ];
    const records = attachments.map((attachment, index) => ({
      version: 1 as const,
      kind: "file" as const,
      contextId: ComposerContextId.make(`file_original-${index}`),
      label: attachment.name,
      attachmentId: attachment.id,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
    }));
    const revertThreadCheckpoint = vi.fn(async () => AsyncResult.success(undefined));
    const rewind = {
      ...input,
      message: {
        ...input.message,
        attachments,
        context: { version: 1 as const, records },
        text: `Read ${records.map(formatInlineContextReference).join(" ")}`,
      },
      revertThreadCheckpoint,
    };
    preparation.unavailable = first.id;
    try {
      expect(await rewindToMessage(rewind)).toMatchObject({ error: "Attachment expired" });
      const recalled = store.getComposerDraft(target)!.prompt;
      store.setPrompt(target, recalled.replace(/\[report\.txt\]\([^)]+\)/, ""));
      if (when === "after checkpoint failure") {
        revertThreadCheckpoint.mockRejectedValueOnce(new Error("Checkpoint failed"));
        expect(await rewindToMessage(rewind)).toMatchObject({ error: "Checkpoint failed" });
        expect(store.getComposerDraft(target)?.files.map((file) => file.name)).toEqual([
          "other.txt",
        ]);
        store.setPrompt(target, recalled);
        revertThreadCheckpoint.mockClear();
        expect(await rewindToMessage(rewind)).toMatchObject({ error: "Attachment expired" });
        expect(revertThreadCheckpoint).not.toHaveBeenCalled();
        return;
      }
      const gate = deferred();
      preparation.wait = gate.promise;
      const waiting = rewindToMessage(rewind);
      store.setPrompt(target, recalled);
      gate.resolve();
      expect((await waiting).error).toContain("The draft changed");
      expect(revertThreadCheckpoint).not.toHaveBeenCalled();
    } finally {
      preparation.wait = undefined;
      preparation.unavailable = undefined;
    }
  },
);

it("reuses attachments prefetched while the confirm dialog was open", async () => {
  const { store, target, input } = setup(true);
  clearPrefetchedRevertedMessageAttachments();
  preparation.calls = 0;
  try {
    prefetchRevertedMessageAttachments({
      message: input.message,
      environmentId: input.environmentId,
      createAssetUrl: input.createAssetUrl,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(preparation.calls).toBe(1);

    expect(
      await rewindToMessage({
        ...input,
        revertThreadCheckpoint: async () => AsyncResult.success(undefined),
      }),
    ).toMatchObject({ error: null });
    expect(preparation.calls).toBe(1);
    expect(store.getComposerDraft(target)?.files.map((file) => file.name)).toEqual(["report.txt"]);
  } finally {
    preparation.calls = 0;
    clearPrefetchedRevertedMessageAttachments();
  }
});

it("does not reuse a prefetched attachment after the dialog is cancelled", async () => {
  const { store, target, input } = setup(true);
  clearPrefetchedRevertedMessageAttachments();
  preparation.calls = 0;
  try {
    prefetchRevertedMessageAttachments({
      message: input.message,
      environmentId: input.environmentId,
      createAssetUrl: input.createAssetUrl,
    });
    clearPrefetchedRevertedMessageAttachments();
    expect(
      await rewindToMessage({
        ...input,
        revertThreadCheckpoint: async () => AsyncResult.success(undefined),
      }),
    ).toMatchObject({ error: null });
    expect(preparation.calls).toBe(2);
    expect(store.getComposerDraft(target)?.files).toHaveLength(1);
  } finally {
    preparation.calls = 0;
    clearPrefetchedRevertedMessageAttachments();
  }
});

it("does not revert when a prefetched attachment expired", async () => {
  const { input } = setup(true);
  clearPrefetchedRevertedMessageAttachments();
  preparation.calls = 0;
  preparation.unavailable = input.message.attachments![0]!.id;
  const revertThreadCheckpoint = vi.fn(async () => AsyncResult.success(undefined));
  try {
    prefetchRevertedMessageAttachments({
      message: input.message,
      environmentId: input.environmentId,
      createAssetUrl: input.createAssetUrl,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(
      await rewindToMessage({
        ...input,
        revertThreadCheckpoint,
      }),
    ).toMatchObject({ error: "Attachment expired" });
    expect(revertThreadCheckpoint).not.toHaveBeenCalled();
  } finally {
    preparation.calls = 0;
    preparation.unavailable = undefined;
    clearPrefetchedRevertedMessageAttachments();
  }
});

function setup(withAttachment = false) {
  const environmentId = EnvironmentId.make("rewind-environment");
  const threadId = ThreadId.make(randomUUID());
  const target = scopeThreadRef(environmentId, threadId);
  const message: ChatMessage = {
    id: MessageId.make("original-message"),
    role: "user",
    text: "Original prompt",
    runId: null,
    streaming: false,
    createdAt: "2026-11-12T00:00:00.000Z",
    updatedAt: "2026-11-12T00:00:00.000Z",
    attachments: withAttachment
      ? [
          {
            id: ChatAttachmentId.make("file"),
            type: "file",
            name: "report.txt",
            mimeType: "text/plain",
            sizeBytes: 10,
          },
        ]
      : [],
  };
  const store = useComposerDraftStore.getState();
  return {
    store,
    target,
    input: {
      message,
      environmentId,
      threadId,
      routeThreadRef: target,
      turnCount: 0,
      restoreFiles: false,
      checkpoint: undefined,
      draftTarget: target,
      composerHasPendingAttachments: false,
      createAssetUrl: vi.fn(),
    },
  };
}

it("restores the prompt before rollback finishes and preserves edits made while waiting", async () => {
  const { store, target, input } = setup();
  store.setPrompt(target, "Existing draft");
  const rollback = deferred();
  const started = deferred();
  const waiting = rewindToMessage({
    ...input,
    revertThreadCheckpoint: async () => {
      started.resolve();
      await rollback.promise;
      return AsyncResult.success(undefined);
    },
  });
  expect(store.getComposerDraft(target)?.prompt).toBe("Existing draft\n\nOriginal prompt");
  await started.promise;
  store.setPrompt(target, "Edited while rewinding");
  rollback.resolve();
  expect(await waiting).toMatchObject({ error: null });
  expect(store.getComposerDraft(target)?.prompt).toBe("Edited while rewinding");
});

it.each([false, true])(
  "retains edits and avoids duplicate recall on retry (attachment: %s)",
  async (withAttachment) => {
    const { store, target, input } = setup(withAttachment);
    expect(
      await rewindToMessage({
        ...input,
        revertThreadCheckpoint: async () => {
          throw new Error("Rollback failed");
        },
      }),
    ).toMatchObject({ error: "Rollback failed" });
    expect(store.getComposerDraft(target)?.prompt).toBe("Original prompt");
    const files = store.getComposerDraft(target)?.files;
    expect(files).toHaveLength(withAttachment ? 1 : 0);
    store.setPrompt(target, "Keep these edits");
    expect(
      await rewindToMessage({
        ...input,
        revertThreadCheckpoint: async () => AsyncResult.success(undefined),
      }),
    ).toMatchObject({ error: null });
    expect(store.getComposerDraft(target)?.prompt).toBe("Keep these edits");
    expect(store.getComposerDraft(target)?.files).toEqual(files);
  },
);

it("leaves the draft alone when attachments are still preparing", async () => {
  const { store, target, input } = setup();
  store.setPrompt(target, "Pending draft");
  const result = await rewindToMessage({
    ...input,
    composerHasPendingAttachments: true,
    revertThreadCheckpoint: async () => AsyncResult.success(undefined),
  });
  expect(result.error).toContain("Wait for attachments");
  expect(store.getComposerDraft(target)?.prompt).toBe("Pending draft");
});

it.each([
  { withAttachment: false, manualDelete: true },
  { withAttachment: false, manualDelete: false },
  { withAttachment: true, manualDelete: false },
  { withAttachment: true, manualDelete: true },
])(
  "recalls a cleared failed rewind (attachment: $withAttachment, manual delete: $manualDelete)",
  async ({ withAttachment, manualDelete }) => {
    const { store, target, input } = setup(withAttachment);
    const attachment = input.message.attachments?.[0];
    const record = attachment && {
      version: 1 as const,
      kind: "file" as const,
      contextId: ComposerContextId.make("file_clear"),
      label: attachment.name,
      attachmentId: attachment.id,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
    };
    const message = record
      ? {
          ...input.message,
          context: { version: 1 as const, records: [record] },
          text: `Original prompt ${formatInlineContextReference(record)}`,
        }
      : input.message;
    await rewindToMessage({
      ...input,
      message,
      revertThreadCheckpoint: async () => {
        throw new Error("Rollback failed");
      },
    });
    if (manualDelete) {
      const current = store.getComposerDraft(target);
      for (const file of current?.files ?? []) store.removeFile(target, file.id);
      store.setPrompt(target, "");
    } else store.clearComposerContent(target);
    expect(
      await rewindToMessage({
        ...input,
        message,
        revertThreadCheckpoint: async () => AsyncResult.success(undefined),
      }),
    ).toMatchObject({ error: null });
    expect(store.getComposerDraft(target)?.prompt).toMatch(/^Original prompt/);
    expect(store.getComposerDraft(target)?.files.length ?? 0).toBe(withAttachment ? 1 : 0);
  },
);
