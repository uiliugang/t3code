import {
  EnvironmentId,
  MessageId,
  ThreadId,
  ProjectId,
  type MessageBookmark,
  type MessageBookmarkResult,
} from "@t3tools/contracts";
import { bookmarkBlocks } from "@t3tools/shared/bookmarkBlocks";
import { searchableMessageSegments } from "@t3tools/shared/threadFindText";
import {
  serializeAssistantCitation,
  collectAssistantCitations,
  findAssistantCitationText,
  expandAssistantCitationsForProvider,
} from "@t3tools/shared/assistantCitations";
import { expect, it, vi } from "vite-plus/test";
import {
  pendingThreadMessageJump,
  requestThreadMessageJump,
  finishThreadMessageJump,
} from "./threadMessageJump.ts";
import {
  BookmarkShelf,
  attachShelf,
  bookmarkControls,
  bookmarkMatches,
  clearBookmarkJump,
  getBookmarkJump,
  requestBookmarkJump,
  type BookmarkHost,
  type BookmarkLabels,
} from "./messageBookmarks.ts";

const item: MessageBookmark = {
  id: "bookmark",
  revision: 1,
  kind: "code",
  index: 2,
  title: "Review",
  note: "first",
  tags: "ops",
  createdAt: 1,
  lost: false,
  source: {
    threadId: ThreadId.make("t"),
    projectId: ProjectId.make("p"),
    messageId: MessageId.make("m"),
    project: "Private",
    thread: "Restricted",
    version: "abc",
  },
};
const list = { type: "list", cursor: "v1", items: [item] } as const;
const content = {
  type: "content",
  kind: "code",
  text: "private source",
  version: "abc",
  index: 2,
} as const;
async function setup(request: BookmarkHost["request"]) {
  const quote = vi.fn<BookmarkHost["quote"]>(async () => true);
  const copy = vi.fn(async () => true);
  const shelf = new BookmarkShelf({
    environmentId: EnvironmentId.make("e"),
    quote,
    copy,
    jump: vi.fn(),
    readProof: async () => "proof",
    writeProof: async () => {},
    request,
  });
  const ready = Promise.withResolvers<void>();
  const unsubscribe = shelf.subscribe(() => {
    if (shelf.snapshot().status === "ready") ready.resolve();
  });
  const stop = attachShelf(shelf);
  await ready.promise;
  unsubscribe();
  shelf.open(item.id);
  return { shelf, quote, copy, stop };
}

async function quoteCodeBlocks(markdown: string) {
  const blocks = bookmarkBlocks(markdown, true).filter((block) => block.kind === "code");
  const items = blocks.map(({ index }) => ({ ...item, id: "K" + index, index }));
  const { shelf, quote, stop } = await setup(async (input) => {
    if (input.type !== "read") return { ...list, items };
    const block = blocks[items.findIndex((entry) => entry.id === input.id)]!;
    return {
      ...content,
      index: block.index,
      text: block.text,
      citationStart: block.citationStart,
      ...(block.bookmarkTextHash ? { bookmarkTextHash: block.bookmarkTextHash } : {}),
    };
  });
  try {
    for (const entry of items) {
      shelf.open(entry.id);
      await shelf.use(entry, "quote");
    }
    return quote.mock.calls.map(([citation]) => citation);
  } finally {
    stop();
  }
}

it("distinguishes a final fenced block from inline code even when rendering trims its trailing whitespace", async () => {
  const code = "retry(37)";
  const fence = "~~~ts\n" + code + "  \n\n~~~";
  const markdown = "Use `retry(37)` here.\n\n" + fence;
  const [quoted] = await quoteCodeBlocks(markdown);
  const { citation } = collectAssistantCitations(serializeAssistantCitation(quoted!))[0]!;
  const rendered = searchableMessageSegments({
    role: "assistant",
    text: markdown,
    streaming: false,
  })!.join("\n");
  const start = "Use retry(37) here. ".length;
  const end = start + code.length;
  expect(findAssistantCitationText(rendered.trimEnd(), citation)).toEqual({ start, end });
  expect(findAssistantCitationText(rendered, citation)).toEqual({ start, end });
  expect(citation.bookmarkTextHash).toBeDefined();
  expect(findAssistantCitationText("Use retry(37) here.", citation)).toBeNull();

  const [unique] = await quoteCodeBlocks("~~~ts\n    retry(37)  \n\n~~~");
  expect(unique!.bookmarkTextHash).toBeUndefined();
  expect(unique!.text).toBe("    retry(37)");
  expect(findAssistantCitationText("Moved.\n    retry(37)", unique!)).toEqual({
    start: "Moved.".length,
    end: "Moved. retry(37)".length,
  });
});

it("keeps identical bookmarked code on either side of a GFM table distinct without sharing its cells", async () => {
  const code = "if ready:\n    retry(37)";
  const fence = "~~~py\n" + code + "\n~~~";
  const table = "| 条件 | 动作 |\n| :--- | ---: |\n| **再次**失败 | `告警` |";
  const markdown = ["首次失败后重试", fence, table, fence].join("\n\n");
  const render = (text: string) =>
    searchableMessageSegments({ role: "assistant", text, streaming: false })!.join("\n");
  const rendered = render(markdown);
  const changed = render(markdown.replace("再次", "另行"));
  const citations = await quoteCodeBlocks(markdown);
  expect(citations.map(({ start }) => start)).toEqual([
    "首次失败后重试 ".length,
    "首次失败后重试 if ready: retry(37) 条件 动作 再次失败 告警 ".length,
  ]);
  for (const citation of citations) {
    expect(citation).toMatchObject({ text: code, prefix: "", suffix: "" });
    expect(citation.end - citation.start).toBe("if ready: retry(37)".length);
  }
  const draft = citations.map(serializeAssistantCitation).join(" ");
  const expanded = expandAssistantCitationsForProvider(draft);
  expect(expanded).toContain('"id": "assistant-quote-2"');
  expect(expanded).not.toMatch(/首次失败后重试|条件|动作|再次|告警|bookmarkTextHash/u);
  const parsed = collectAssistantCitations(draft);
  expect(parsed.map(({ citation }) => findAssistantCitationText(rendered, citation))).toEqual(
    citations.map(({ start, end }) => ({ start, end })),
  );
  for (const { citation } of parsed) {
    expect(findAssistantCitationText(changed, citation)).toBeNull();
  }
});

it("invalidates another open shelf immediately on project revocation and reloads it on restore", async () => {
  const ownerId = "a".repeat(64);
  let readable = true;
  const owner = await setup(async (input) =>
    input.type === "read"
      ? content
      : {
          ...list,
          ownerId,
          items: readable ? [item] : [{ ...item, source: null }],
        },
  );
  const admin = await setup(async (input) => {
    if (input.type !== "setProjectAccess") return list;
    if (input.ownerId !== ownerId || input.projectId !== item.source?.projectId)
      return { type: "unavailable" };
    readable = input.readable;
    return { type: "ok" };
  });
  try {
    const { shelf } = owner;
    expect(shelf.snapshot().ownerId).toBe(ownerId);
    await shelf.use(item, "preview");
    expect(shelf.snapshot().preview).toBe(content.text);
    requestBookmarkJump(shelf.host.environmentId, item);
    const projectId = item.source!.projectId;
    expect(await admin.shelf.setProjectAccess(ownerId, projectId, false)).toBe(true);
    expect(shelf.snapshot().preview).toBe("");
    expect(shelf.snapshot().items[0]).toMatchObject({ note: "first", source: null });
    expect(getBookmarkJump()).toBeNull();
    expect(actionTexts(shelf)).not.toContain("quote");
    expect(await admin.shelf.setProjectAccess(ownerId, projectId, true)).toBe(true);
    await shelf.refresh();
    expect(shelf.snapshot().items[0]?.source).toEqual(item.source);
    expect(shelf.snapshot().preview).toBe("");
  } finally {
    owner.stop();
    admin.stop();
  }
});

it("drops a delayed quote and stale menu actions when the authenticated screen closes", async () => {
  const pending = Promise.withResolvers<MessageBookmarkResult>();
  const request = vi.fn<BookmarkHost["request"]>(async (input) =>
    input.type === "read" ? pending.promise : list,
  );
  const { shelf, quote, stop } = await setup(request);
  const use = shelf.use(item, "quote");
  stop();
  const count = request.mock.calls.length;
  pending.resolve(content);
  await use;
  await shelf.prepare(item.source!);
  await shelf.refresh();
  expect(request).toHaveBeenCalledTimes(count);
  expect(quote).not.toHaveBeenCalled();
  expect(shelf.snapshot().items).toEqual([]);
});

it("checks access after a delayed source response and searches only the owner's fields", async () => {
  let readable = true;
  const { shelf, copy, stop } = await setup(async (input) => {
    if (input.type === "read") {
      readable = false;
      return content;
    }
    return readable ? list : { ...list, cursor: "v2", items: [{ ...item, source: null }] };
  });
  try {
    await shelf.use(item, "copy");
    expect(copy).not.toHaveBeenCalled();
    expect(shelf.snapshot().items[0]?.source).toBeNull();
    shelf.change({ search: "private" });
    expect(bookmarkMatches(shelf.snapshot())).toHaveLength(0);
    shelf.change({ search: "ops" });
    expect(bookmarkMatches(shelf.snapshot())).toHaveLength(1);
  } finally {
    stop();
  }
});

it("keeps the typed note on conflict and only retries against the new revision on explicit save", async () => {
  let latest = item;
  const revisions: number[] = [];
  const { shelf, stop } = await setup(async (input) => {
    if (input.type === "edit") {
      revisions.push(input.revision);
      if (input.revision === 1) {
        latest = { ...latest, revision: 2, note: "remote" };
        return { type: "conflict" };
      }
      return { type: "ok" };
    }
    return { ...list, items: [latest] };
  });
  try {
    shelf.edit(item);
    shelf.field("note", "local");
    await shelf.save();
    expect(shelf.snapshot().error).toBe("conflict");
    expect(shelf.snapshot().items[0]?.note).toBe("remote");
    expect(shelf.snapshot().fields.note).toBe("local");
    expect(revisions).toEqual([1]);
    await shelf.save();
    expect(revisions).toEqual([1, 2]);
  } finally {
    stop();
  }
});

it("applies a slow revocation without overlapping polls and discards requests queued before lock", async () => {
  vi.useFakeTimers();
  const changed = Promise.withResolvers<MessageBookmarkResult>();
  const pending = Promise.withResolvers<MessageBookmarkResult>();
  let slow = false;
  const request = vi.fn<BookmarkHost["request"]>(async (input) => {
    if (input.type === "read") return content;
    if (!slow) return list;
    return input.type === "list" && input.cursor === list.cursor
      ? changed.promise
      : pending.promise;
  });
  const { shelf, stop } = await setup(request);
  try {
    await shelf.use(item, "preview");
    expect(shelf.snapshot().preview).toBe(content.text);
    slow = true;
    await vi.advanceTimersByTimeAsync(5000);
    const count = request.mock.calls.length;
    await vi.advanceTimersByTimeAsync(15000);
    expect(request).toHaveBeenCalledTimes(count);
    changed.resolve({ ...list, cursor: "v2", items: [{ ...item, source: null }] });
    await vi.advanceTimersByTimeAsync(5000);
    expect(shelf.snapshot().items[0]?.source).toBeNull();
    expect(shelf.snapshot().preview).toBe("");
    expect(request).toHaveBeenCalledTimes(count + 1);
    const queued = shelf.refresh();
    pending.resolve({ type: "locked" });
    await queued;
    expect(request).toHaveBeenCalledTimes(count + 1);
    expect(shelf.snapshot()).toMatchObject({ status: "locked", items: [], preview: "" });
  } finally {
    stop();
    vi.useRealTimers();
  }
});

it("clears the bookmark jump without cancelling a later navigation to the very same message", () => {
  vi.useFakeTimers();
  const key = "e/t";
  const { messageId } = item.source!;
  const jump = () =>
    requestBookmarkJump(EnvironmentId.make("e"), item, requestThreadMessageJump(key, messageId));
  try {
    jump();
    expect(pendingThreadMessageJump(key)).toBe(messageId);
    clearBookmarkJump();
    expect(getBookmarkJump()).toBeNull();
    expect(pendingThreadMessageJump(key)).toBeNull();

    jump();
    requestThreadMessageJump(key, messageId);
    clearBookmarkJump();
    expect(getBookmarkJump()).toBeNull();
    expect(pendingThreadMessageJump(key)).toBe(messageId);
  } finally {
    finishThreadMessageJump(key);
    vi.useRealTimers();
  }
});

const labels = new Proxy({} as BookmarkLabels, {
  get: (_target, key) => String(key),
});
const actionTexts = (shelf: BookmarkShelf) =>
  bookmarkControls(shelf, shelf.snapshot(), labels).flatMap((row) =>
    row.type === "action" ? [row.text] : [],
  );

it("keeps the owner's fields while hiding source and original actions during a disconnect", async () => {
  let failure = false;
  let readGate: PromiseWithResolvers<MessageBookmarkResult> | null = null;
  const request = vi.fn<BookmarkHost["request"]>(async (input) => {
    if (input.type === "read") return readGate ? readGate.promise : content;
    if (failure) return null;
    return input.type === "list" && input.cursor === list.cursor ? { type: "unchanged" } : list;
  });
  const { shelf, copy, quote, stop } = await setup(request);
  try {
    await shelf.use(item, "preview");
    expect(shelf.snapshot().preview).toBe(content.text);
    failure = true;
    readGate = Promise.withResolvers<MessageBookmarkResult>();
    const pending = shelf.use(item, "copy");
    shelf.setConnected(false);
    expect(shelf.snapshot()).toMatchObject({ status: "offline", preview: "", error: "offline" });
    expect(shelf.snapshot().items[0]).toMatchObject({
      title: "Review",
      note: "first",
      tags: "ops",
      source: null,
    });
    const rows = bookmarkControls(shelf, shelf.snapshot(), labels);
    expect(rows).toContainEqual(expect.objectContaining({ type: "text", text: "Review" }));
    expect(rows).toContainEqual(expect.objectContaining({ type: "text", text: "first" }));
    expect(rows).toContainEqual(expect.objectContaining({ type: "text", text: "ops" }));
    expect(actionTexts(shelf)).not.toContain("retry");
    for (const forbidden of ["preview", "jump", "copyText", "quote"])
      expect(actionTexts(shelf)).not.toContain(forbidden);
    expect(JSON.stringify(rows)).not.toContain("Private");
    expect(JSON.stringify(rows)).not.toContain("Restricted");
    readGate.resolve(content);
    await pending;
    expect(shelf.snapshot().preview).toBe("");
    expect(shelf.snapshot().items[0]?.source).toBeNull();
    expect(copy).not.toHaveBeenCalled();
    expect(quote).not.toHaveBeenCalled();
    const count = request.mock.calls.length;
    await shelf.refresh();
    expect(request).toHaveBeenCalledTimes(count);
    shelf.change({ search: "first" });
    expect(bookmarkMatches(shelf.snapshot())).toHaveLength(1);
    shelf.change({ search: "Private" });
    expect(bookmarkMatches(shelf.snapshot())).toHaveLength(0);
    shelf.change({ search: "" });
    failure = false;
    readGate = null;
    shelf.setConnected(true);
    await shelf.refresh();
    expect(shelf.snapshot()).toMatchObject({ status: "ready", preview: "" });
    expect(shelf.snapshot().items[0]?.source?.project).toBe("Private");
    expect(actionTexts(shelf)).toContain("preview");
    expect(JSON.stringify(bookmarkControls(shelf, shelf.snapshot(), labels))).not.toContain(
      "private source",
    );
    failure = true;
    requestBookmarkJump(shelf.host.environmentId, item);
    shelf.open();
    await shelf.refresh();
    expect(shelf.snapshot()).toMatchObject({ status: "offline", focus: "", error: "offline" });
    expect(shelf.snapshot().items[0]).toMatchObject({ title: "Review", source: null });
    expect(actionTexts(shelf)).toContain("retry");
    expect(getBookmarkJump()).toBeNull();
    shelf.setConnected(false);
    expect(getBookmarkJump()).toBeNull();
    const offlineRows = bookmarkControls(shelf, shelf.snapshot(), labels);
    expect(offlineRows).toContainEqual(expect.objectContaining({ type: "input", label: "search" }));
    expect(offlineRows).toContainEqual(
      expect.objectContaining({
        type: "action",
        text: expect.stringMatching(/^Review · unavailable · /u),
      }),
    );
    expect(JSON.stringify(offlineRows)).not.toContain("Private");
    expect(JSON.stringify(offlineRows)).not.toContain("Restricted");
    expect(offlineRows).not.toContainEqual(
      expect.objectContaining({ type: "text", text: "empty" }),
    );
  } finally {
    stop();
  }
});

it("drops a delayed preview after access is revoked and keeps personal fields editable", async () => {
  const gate = Promise.withResolvers<MessageBookmarkResult>();
  let revoked = false;
  let note = "first";
  const edits: Array<Extract<Parameters<BookmarkHost["request"]>[0], { type: "edit" }>> = [];
  const request = vi.fn<BookmarkHost["request"]>(async (input) => {
    if (input.type === "read") return gate.promise;
    if (input.type === "edit") {
      edits.push(input);
      note = input.note;
      return { type: "ok" };
    }
    return {
      ...list,
      cursor: revoked ? "v2" : "v3",
      items: [{ ...item, note, ...(revoked ? { source: null } : {}) }],
    };
  });
  const { shelf, copy, quote, stop } = await setup(request);
  try {
    requestBookmarkJump(shelf.host.environmentId, item);
    const preview = shelf.use(item, "preview");
    revoked = true;
    gate.resolve(content);
    await preview;
    expect(getBookmarkJump()).toBeNull();
    expect(shelf.snapshot()).toMatchObject({ preview: "", error: "unavailable" });
    expect(shelf.snapshot().items[0]).toMatchObject({
      title: "Review",
      note: "first",
      tags: "ops",
      source: null,
    });
    for (const forbidden of ["preview", "jump", "copyText", "quote"])
      expect(actionTexts(shelf)).not.toContain(forbidden);
    expect(JSON.stringify(bookmarkControls(shelf, shelf.snapshot(), labels))).not.toContain(
      "Private",
    );
    expect(JSON.stringify(bookmarkControls(shelf, shelf.snapshot(), labels))).not.toContain(
      "Restricted",
    );
    shelf.change({ search: "first" });
    expect(bookmarkMatches(shelf.snapshot())).toHaveLength(1);
    shelf.change({ search: "" });
    const current = shelf.snapshot().items[0]!;
    shelf.edit(current);
    shelf.field("note", "changed");
    await shelf.save();
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ type: "edit", id: "bookmark", note: "changed" });
    expect(copy).not.toHaveBeenCalled();
    expect(quote).not.toHaveBeenCalled();
    revoked = false;
    await shelf.refresh();
    expect(shelf.snapshot().status).toBe("ready");
    expect(shelf.snapshot().items[0]?.source?.project).toBe("Private");
    expect(shelf.snapshot().items[0]?.note).toBe("changed");
    expect(shelf.snapshot().preview).toBe("");
  } finally {
    stop();
  }
});

it("clears retained personal data and previews when the session is locked", async () => {
  let locked = false;
  const writes: Array<string | null> = [];
  const request = vi.fn<BookmarkHost["request"]>(async (input) => {
    if (locked) return { type: "locked" };
    return input.type === "read" ? content : list;
  });
  const shelf = new BookmarkShelf({
    environmentId: EnvironmentId.make("e"),
    request,
    copy: vi.fn(async () => true),
    quote: vi.fn(async () => true),
    jump: vi.fn(),
    readProof: async () => "proof",
    writeProof: async (value) => {
      writes.push(value);
    },
  });
  const ready = Promise.withResolvers<void>();
  const unsubscribe = shelf.subscribe(() => {
    if (shelf.snapshot().status === "ready") ready.resolve();
  });
  const stop = shelf.start();
  await ready.promise;
  unsubscribe();
  shelf.open(item.id);
  await shelf.refresh();
  try {
    await shelf.use(item, "preview");
    expect(shelf.snapshot().preview).toBe(content.text);
    locked = true;
    await shelf.refresh();
    expect(shelf.snapshot()).toMatchObject({ status: "locked", items: [], preview: "" });
    expect(writes).toContain(null);
    const rows = bookmarkControls(shelf, shelf.snapshot(), labels);
    expect(actionTexts(shelf)).toContain("unlock");
    expect(JSON.stringify(rows)).not.toContain("Review");
    expect(JSON.stringify(rows)).not.toContain("first");
    await shelf.refresh();
    expect(shelf.snapshot().items).toEqual([]);
    expect(shelf.snapshot().preview).toBe("");
  } finally {
    stop();
  }
});
