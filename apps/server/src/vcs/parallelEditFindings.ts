import type { EditBlock, EditLocation, ParallelEdit, ThreadId } from "@t3tools/contracts";
import { intersect } from "./parallelEditRanges.ts";

export type Finding = {
  edit: ParallelEdit;
  source: string;
  target: string;
  repositoryKey: string;
  current: readonly EditBlock[];
  other: readonly EditBlock[];
  ignoredBy: Set<string>;
};

type Worktree = { threadId: ThreadId; cwd: string };

export function trackFindings(
  threadId: ThreadId,
  previous: readonly Finding[],
  checkouts: readonly Worktree[],
  failed: ReadonlySet<Worktree>,
) {
  const findings: Finding[] = [];
  const carried = new Set<string>();
  const retain = (finding: Finding, reason: ParallelEdit["reason"] = "pending") => {
    if (carried.has(finding.edit.id)) return;
    carried.add(finding.edit.id);
    findings.push({
      ...finding,
      edit: { ...finding.edit, reason },
      current: [],
      other: [],
    });
  };

  // A missing checkout is a removal, not an inspection failure. Only reserve IDs
  // for pairs that cannot be rechecked; other repositories still need to reuse theirs.
  let limited = false;
  if (failed.size) {
    const key = (id: ThreadId, cwd: string) => JSON.stringify([id, cwd]);
    const status = new Map<string, "ready" | "failed">();
    for (const tree of checkouts) status.set(key(tree.threadId, tree.cwd), "ready");
    for (const tree of failed) {
      status.set(key(tree.threadId, tree.cwd), "failed");
      if (tree.threadId === threadId) limited = true;
    }
    for (const finding of previous) {
      const source = status.get(key(threadId, finding.source));
      const target = status.get(key(finding.edit.peer, finding.target));
      if (source && target && (source === "failed" || target === "failed")) retain(finding);
    }
  }

  function reuse(old: readonly Finding[], base: string | null, overlap: EditLocation | null) {
    const existing = old.find(
      ({ edit }) =>
        !carried.has(edit.id) &&
        edit.base === base &&
        (edit.overlap && overlap ? intersect(edit.overlap, overlap) : edit.overlap === overlap),
    );
    if (existing) carried.add(existing.edit.id);
    return existing;
  }

  return { result: { limited, findings }, retain, reuse };
}
