import {
  EnvironmentId,
  MessageId,
  ThreadId,
  ProjectId,
  type MessageBookmark,
  type MessageBookmarkResult,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { BookmarkShelf, bookmarkMatches, type BookmarkHost } from "./messageBookmarks.ts";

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
  const quote = vi.fn(async () => true);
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
  const stop = shelf.start();
  await ready.promise;
  unsubscribe();
  shelf.open(item.id);
  return { shelf, quote, copy, stop };
}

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
