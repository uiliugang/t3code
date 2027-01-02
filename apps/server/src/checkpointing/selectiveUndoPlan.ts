import type {
  OrchestrationV2TurnItem,
  SelectiveUndoBlock,
  SelectiveUndoSelection,
} from "@t3tools/contracts";
import { diffArrays, parsePatch } from "diff";
import type * as Path from "effect/Path";

type Status = SelectiveUndoBlock["status"];
type Text = string | null;
type Edit = {
  start: number;
  before: string;
  after: string;
};

export interface UndoSource {
  before: Text;
  after: Text;
  writes: readonly Edit[];
}

export interface UndoSnapshot {
  initialHead: Text;
  during: readonly Text[];
  later: readonly Text[];
  checkpoints?: readonly Text[];
  index: Text;
  current: Text;
}

function lines(text: Text): string[] {
  return text?.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

// Only a completed provider edit can establish authorship. Checkpoint differences alone
// also contain writes from the editor, shell commands and other sessions.
export function recordedEdits(
  items: readonly OrchestrationV2TurnItem[],
  paths: Path.Path,
  cwd: string,
  path: string,
  turnText: Text,
): Edit[] {
  const target = paths.resolve(cwd, path);
  const post = lines(turnText);
  const edits: Edit[] = [];
  // Only the most recent write to a range can prove authorship. If a newer patch
  // cannot be located, earlier writes to this file can no longer be trusted.
  const covered = new Uint8Array(post.length + 1);
  for (const item of items.toSorted((a, b) => b.ordinal - a.ordinal)) {
    if (item.type !== "file_change" || item.status !== "completed") continue;
    if (item.changes?.some((file) => file.oldPath && paths.resolve(cwd, file.oldPath) === target))
      break;
    const changes = item.changes ?? [{ path: item.fileName, operation: item.operation }];
    const index = changes.findIndex((file) => paths.resolve(cwd, file.path) === target);
    if (index < 0) continue;
    if (item.operation === "move" || item.changes?.[index]?.oldPath) break;
    const patch = item.diffStr;
    if (!patch || patch.includes("[truncated]") || patch.includes("\0")) break;
    const sections = patch.split(/^(?=diff --git )/m);
    if (sections.length !== changes.length) break;
    const section = sections[index]!;
    if (/^(rename |copy |GIT binary patch|Binary files )/m.test(section)) break;
    try {
      const parsed = parsePatch(section);
      if (parsed.length !== 1 || !parsed[0]!.hunks.length) break;
      for (const hunk of parsed[0]!.hunks) {
        const rows = hunk.lines.flatMap((line, i) =>
          /^[+ -]/.test(line)
            ? [
                {
                  kind: line[0],
                  text: line.slice(1) + (hunk.lines[i + 1]?.startsWith("\\ ") ? "" : "\n"),
                },
              ]
            : [],
        );
        const oldRows = rows.filter((row) => row.kind !== "+").map((row) => row.text);
        const newRows = rows.filter((row) => row.kind !== "-").map((row) => row.text);
        if (newRows.length !== hunk.newLines || oldRows.length !== hunk.oldLines) return edits;
        if (!newRows.length && post.length) return edits;
        let offset = Math.max(0, hunk.newStart - 1);
        if (!matches(post, offset, newRows)) {
          if (oldRows.length && matches(post, offset, oldRows)) {
            // The input reappeared after the tool replaced it. Protect that copy.
            covered.fill(1, offset, offset + oldRows.length + 1);
            continue;
          }
          if (newRows.length > 128) return edits;
          const candidates = positions(post, newRows);
          if (candidates.length !== 1 || newRows.length === 0) return edits;
          offset = candidates[0]!;
        }
        const writes: Edit[] = [];
        let edit: Edit | undefined;
        for (const row of rows) {
          if (row.kind === " ") {
            edit = undefined;
          } else {
            if (!edit) {
              edit = { start: offset, before: "", after: "" };
              writes.push(edit);
            }
            if (row.kind === "+") edit.after += row.text;
            else edit.before += row.text;
          }
          if (row.kind !== "-") offset++;
        }
        for (const write of writes) {
          const end = write.start + Math.max(1, lines(write.after).length);
          if (!covered.subarray(write.start, end).includes(1)) edits.push(write);
          covered.fill(1, write.start, end);
        }
      }
    } catch {
      break;
    }
  }
  return edits;
}

function matches(text: string[], offset: number, part: string[]) {
  return (
    offset >= 0 &&
    offset + part.length <= text.length &&
    part.every((line, i) => line === text[i + offset])
  );
}

function positions(text: string[], part: string[]) {
  const found: number[] = [];
  for (let i = 0; i <= text.length - part.length && found.length < 2; i++) {
    if (matches(text, i, part)) found.push(i);
  }
  return found;
}

function changedRanges(before: Text, after: Text) {
  const changes = diffArrays(lines(before), lines(after), { maxEditLength: 4096 });
  if (!changes) return [];
  let start = 0;
  let beforeStart = 0;
  const edits: Array<Edit & { beforeStart: number }> = [];
  let edit: (typeof edits)[number] | undefined;
  for (const change of changes) {
    if (!change.added && !change.removed) {
      edit = undefined;
    } else {
      if (!edit) {
        edit = { start, beforeStart, before: "", after: "" };
        edits.push(edit);
      }
      if (change.added) edit.after += change.value.join("");
      else edit.before += change.value.join("");
    }
    if (!change.removed) start += change.value.length;
    if (!change.added) beforeStart += change.value.length;
  }
  return edits;
}

function locate(base: string[], edit: Edit, value: Text) {
  const text = lines(value);
  const end = edit.start + lines(edit.after).length;
  const left = base.slice(Math.max(0, edit.start - 3), edit.start);
  const right = base.slice(end, end + 3);
  const starts = left.length ? positions(text, left).map((i) => i + left.length) : [0];
  const ends = right.length ? positions(text, right) : [text.length];
  if (starts.length !== 1 || ends.length !== 1 || ends[0]! < starts[0]!) {
    return {
      status: starts.length > 1 || ends.length > 1 ? ("ambiguous" as const) : ("conflict" as const),
    };
  }
  return { start: starts[0]!, value: text.slice(starts[0], ends[0]).join("") };
}

export function blocked(status: Status, line = 0): SelectiveUndoBlock {
  return { line, current: "", proposed: "", status };
}

export function planBlocks(
  source: UndoSource,
  snapshot: UndoSnapshot,
  hunk: SelectiveUndoSelection["hunk"],
  restoring: boolean,
): { blocks: SelectiveUndoBlock[]; pending: NonNullable<SelectiveUndoSelection["hunk"]> } {
  const base = lines(source.after);
  const edits = changedRanges(source.before, source.after).filter(
    (edit) =>
      !hunk ||
      hunk.some((range) => edit.start === range.start && lines(edit.after).length === range.count),
  );
  if (!edits.length || edits.length > 128 || (hunk && edits.length !== hunk.length))
    return { blocks: [blocked("incomplete")], pending: [] };
  const whole = source.before === null || source.after === null;
  const head = snapshot.during.length ? snapshot.during.at(-1)! : snapshot.initialHead;
  const blocks = edits.map((edit): SelectiveUndoBlock => {
    const at = (text: Text) => {
      if (whole) return { value: text ?? "", start: 0 };
      // Neighbouring edits can change the anchors in the other snapshot.
      if (text === source.before) return { value: edit.before, start: edit.beforeStart };
      return locate(base, edit, text);
    };
    const current = at(snapshot.current);
    const original = (current.start ?? edit.start) + 1;
    const committed = at(head);
    if (committed.status) return blocked(committed.status, original);
    const wasCommitted = snapshot.during.some((version) => {
      const previous = at(snapshot.initialHead);
      const next = at(version);
      return previous.status || next.status || previous.value !== next.value;
    });
    const target = wasCommitted ? committed.value : edit.before;
    const laterCommit = snapshot.later.some((version) => {
      const next = at(version);
      return (
        next.status || next.value !== committed.value || (version === null) !== (head === null)
      );
    });
    if (
      laterCommit ||
      (!restoring && committed.value === edit.after && (head === null) === (source.after === null))
    ) {
      return blocked(restoring ? "conflict" : "committed", original);
    }
    if (
      !restoring &&
      !source.writes.some(
        (write) =>
          write.start === edit.start && write.after === edit.after && write.before === target,
      )
    ) {
      return blocked("unattributed", original);
    }
    if (whole && (source.before === null) !== (head === null) && !restoring)
      return blocked("committed", original);
    const staged = at(snapshot.index);
    if (
      staged.status ||
      staged.value !== committed.value ||
      (head === null) !== (snapshot.index === null)
    )
      return blocked("staged", original);
    if (current.status) return blocked(current.status, original);
    // A later checkpoint that lost this edit breaks attribution even if the same
    // text appears again. A new copy must not resurrect the original tool write.
    if (
      current.value === edit.after &&
      snapshot.checkpoints?.some((text) => {
        const observed = at(text);
        return (
          observed.status ||
          observed.value !== edit.after ||
          (text === null) !== (source.after === null)
        );
      })
    )
      return blocked("conflict", original);
    const proposed = target;
    const status =
      current.value === proposed && (snapshot.current === null) === (source.before === null)
        ? "unchanged"
        : current.value !== edit.after || (snapshot.current === null) !== (source.after === null)
          ? "conflict"
          : "ready";
    return { line: current.start + 1, current: current.value, proposed, status };
  });
  // Independent edits without a provider record stay out of a whole-file undo. A mixed
  // hunk is indivisible, as is a file with no verified edits at all.
  if (!restoring && !hunk && !whole && blocks.some((block) => block.status === "ready")) {
    const retained = blocks.map((block, i): SelectiveUndoBlock =>
      block.status === "unattributed" &&
      edits.every((other, j) => i === j || Math.abs(other.start - edits[i]!.start) > 6)
        ? { ...block, status: "retained" }
        : block,
    );
    return { blocks: retained, pending: [] };
  }
  // A retry is anchored to the original receipt, not the current (possibly moved) lines.
  const pending = edits.flatMap((edit, i) =>
    restoring && blocks[i]!.status === "staged"
      ? [{ start: edit.start, count: lines(edit.after).length }]
      : [],
  );
  return { blocks, pending };
}

export function applyBlocks(current: Text, blocks: readonly SelectiveUndoBlock[], remove: boolean) {
  const result = lines(current);
  const ready = blocks.filter((block) => block.status === "ready").sort((a, b) => b.line - a.line);
  let boundary = result.length + 1;
  for (const block of ready) {
    const start = block.line - 1;
    const before = lines(block.current);
    if (start === boundary || start + before.length > boundary || !matches(result, start, before))
      return undefined;
    result.splice(start, before.length, ...lines(block.proposed));
    boundary = start;
  }
  return remove ? null : result.join("");
}
