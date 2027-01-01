import type { FileDiffMetadata } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import { comparisonModel, resolveReviewRange } from "./incrementalComparison.logic";
import { getFileViewedRange, isLineInFileDiff } from "./pullRequestDiff.logic";

function fileWithHunks(
  hunks: ReadonlyArray<{
    deletionStart: number;
    deletionCount: number;
    additionStart: number;
    additionCount: number;
  }>,
): FileDiffMetadata {
  return { name: "src/app.ts", hunks } as unknown as FileDiffMetadata;
}

describe("isLineInFileDiff", () => {
  const file = fileWithHunks([
    { deletionStart: 10, deletionCount: 3, additionStart: 10, additionCount: 5 },
    { deletionStart: 40, deletionCount: 0, additionStart: 42, additionCount: 2 },
  ]);

  it("includes the first line of a hunk and excludes the one past its last", () => {
    expect(isLineInFileDiff(file, "right", 10)).toBe(true);
    expect(isLineInFileDiff(file, "right", 14)).toBe(true);
    expect(isLineInFileDiff(file, "right", 15)).toBe(false);
    expect(isLineInFileDiff(file, "left", 9)).toBe(false);
    expect(isLineInFileDiff(file, "left", 12)).toBe(true);
    expect(isLineInFileDiff(file, "left", 13)).toBe(false);
  });
});

describe("getFileViewedRange", () => {
  const files = ["c.ts", "a.ts", "b.ts", "d.ts"].map((fileKey) => ({ fileKey }));

  it("includes both endpoints in displayed order in either direction", () => {
    expect(getFileViewedRange(files, "b.ts", "c.ts")).toEqual(files.slice(0, 3));
    expect(getFileViewedRange(files, "c.ts", "b.ts")).toEqual(files.slice(0, 3));
    expect(getFileViewedRange(files, "a.ts", "a.ts")).toEqual([files[1]]);
  });
});

it("tracks the refreshed review baseline only for a since-last-review selection", () => {
  const since = { mode: "since", to: "c" } as const;
  const manual = { mode: "manual", from: "a", to: "c", headAtSelection: "d" } as const;
  const changed = { sha: "b", revision: 2 };
  expect(resolveReviewRange(since, { sha: "c", revision: 1 })).toMatchObject({
    from: "c",
    to: "c",
  });
  expect(resolveReviewRange(since, changed)).toEqual({ ...since, from: "b", revision: 2 });
  expect(resolveReviewRange(manual, changed)).toEqual(manual);
});

it("counts only endpoint hunks and associates each old-path discussion once across pages", () => {
  const thread = (path: string) => ({
    id: path,
    path,
    side: "right" as const,
    line: null,
    isResolved: true,
    isOutdated: true,
    comments: [],
  });
  const page = {
    historyRewritten: false,
    truncated: false,
    threadsIncomplete: false,
    nextCursor: null,
    threads: [thread("old.txt"), thread("keep.txt"), thread("price.txt")],
  };
  const model = comparisonModel([
    {
      ...page,
      nextCursor: "2",
      patch:
        "diff --git a/price.txt b/price.txt\n--- a/price.txt\n+++ b/price.txt\n@@ -1 +1 @@\n-10\n+12\n",
    },
    {
      ...page,
      patch:
        "diff --git a/old.txt b/old.txt\ndeleted file mode 100644\n--- a/old.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\ndiff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+new\n",
    },
  ]);
  expect(model).toMatchObject({ additions: 2, deletions: 2, total: 5, incomplete: false });
  expect(model.entries.map((entry) => entry.path)).toEqual(["price.txt", "old.txt", "new.txt"]);
  expect(model.entries.flatMap((entry) => entry.related.map((item) => item.path))).toEqual([
    "price.txt",
    "old.txt",
  ]);
  const rename = comparisonModel([
    {
      ...page,
      patch:
        "diff --git a/price.txt b/cost.txt\nsimilarity index 100%\nrename from price.txt\nrename to cost.txt\n",
    },
  ]);
  expect(rename.entries[0]).toMatchObject({
    oldPath: "price.txt",
    path: "cost.txt",
    related: [thread("price.txt")],
  });
});
