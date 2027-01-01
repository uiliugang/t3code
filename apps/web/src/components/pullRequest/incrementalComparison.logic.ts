import type {
  PullRequestCommit,
  PullRequestComparison,
  PullRequestReviewThread,
} from "@t3tools/contracts";
import {
  getDiffLineStat,
  getRenderablePatch,
  resolveFileDiffPath,
  resolveFileDiffPreviousPath,
} from "~/lib/diffRendering";

export type ReviewSelection =
  | { mode: "manual"; from: string; to: string; headAtSelection: string }
  | { mode: "since"; to: string };

export function resolveReviewRange(
  selection: ReviewSelection | null,
  progress: { readonly sha: string | null; readonly revision: number } | null,
) {
  return selection?.mode === "since"
    ? { ...selection, from: progress?.sha ?? null, revision: progress?.revision }
    : selection;
}

export function shortReviewSha(sha: string, commits: readonly PullRequestCommit[]) {
  let length = 9;
  while (
    length < sha.length &&
    commits.some((other) => other.oid !== sha && other.oid.startsWith(sha.slice(0, length)))
  )
    length++;
  return sha.slice(0, length);
}

export function comparisonModel(pages: readonly PullRequestComparison[]) {
  const threads = new Map<string, PullRequestReviewThread>();
  const raw: string[] = [];
  let incomplete = pages.some((page) => page.truncated);
  const files = pages.flatMap((page) => {
    for (const thread of page.threads) threads.set(thread.id, thread);
    const parsed = getRenderablePatch(page.patch, "pr-incremental", {
      compactPartialHunkOffsets: true,
    });
    if (parsed?.kind === "raw") {
      raw.push(parsed.text);
      incomplete = true;
    }
    return parsed?.kind === "files" ? parsed.files : [];
  });
  const byPath = Map.groupBy(threads.values(), (thread) => thread.path);
  const attached = new Set<string>();
  const entries = files.map((file) => {
    const path = resolveFileDiffPath(file);
    const oldPath = resolveFileDiffPreviousPath(file);
    const related = [path, oldPath]
      .flatMap((name) => byPath.get(name) ?? [])
      .filter((thread) => {
        if (attached.has(thread.id)) return false;
        attached.add(thread.id);
        return true;
      });
    const withheld = file.hunks.length === 0 && file.type !== "rename-pure";
    if (withheld) incomplete = true;
    return { file, path, oldPath, related, withheld, ...getDiffLineStat([file]) };
  });
  return {
    entries,
    raw,
    incomplete,
    ...getDiffLineStat(files),
    incompleteThreads:
      pages.some((page) => page.threadsIncomplete) ||
      [...threads.values()].some(
        (thread) =>
          attached.has(thread.id) &&
          (thread.commentCount ?? 0) > thread.comments.length &&
          !thread.nextCommentsCursor,
      ),
    total: entries.reduce((sum, entry) => sum + entry.file.hunks.length + entry.related.length, 0),
  };
}
