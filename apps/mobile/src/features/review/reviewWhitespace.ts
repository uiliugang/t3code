import { diffArrays } from "diff";

import type {
  ReviewParsedDiff,
  ReviewRenderableFile,
  ReviewRenderableLineRow,
} from "./reviewModel";

const filteredFiles = new WeakMap<ReviewRenderableFile, ReviewRenderableFile>();
const stripped = (row: ReviewRenderableLineRow) => row.content.replace(/[ \t\r]/g, "");

function hideMatchingLines(
  removed: ReviewRenderableLineRow[],
  added: ReviewRenderableLineRow[],
  hidden: Set<string>,
) {
  if (!removed.length || !added.length) return 0;
  const before = removed.map(stripped);
  const after = added.map(stripped);
  // Lines unique to one side cannot match. Exclude them before the bounded diff on the JS thread.
  const oldSet = new Set(before);
  const newSet = new Set(after);
  const oldShared = before.flatMap((line, i) => (newSet.has(line) ? [i] : []));
  if (oldShared.length === 0) return 0;
  const newShared = after.flatMap((line, i) => (oldSet.has(line) ? [i] : []));
  const runs = diffArrays(
    oldShared.map((index) => before[index]!),
    newShared.map((index) => after[index]!),
    { maxEditLength: 500 },
  );
  if (!runs) return 0;
  let oldIndex = 0;
  let newIndex = 0;
  let matches = 0;
  for (const run of runs) {
    if (!run.added && !run.removed) {
      for (let i = 0; i < run.value.length; i++) {
        hidden.add(removed[oldShared[oldIndex + i]!]!.id);
        hidden.add(added[newShared[newIndex + i]!]!.id);
      }
      matches += run.value.length;
    }
    if (!run.added) oldIndex += run.value.length;
    if (!run.removed) newIndex += run.value.length;
  }
  return matches;
}

function filterFile(file: ReviewRenderableFile): ReviewRenderableFile {
  if (!file.additions || !file.deletions || !file.rows.length) return file;
  const cached = filteredFiles.get(file);
  if (cached) return cached;
  const hidden = new Set<string>();
  const removed: ReviewRenderableLineRow[] = [];
  const added: ReviewRenderableLineRow[] = [];
  let matches = 0;
  let hunkStart = 0;
  let hunkChanges = 0;
  let hunkMatches = 0;
  for (let index = 0; index <= file.rows.length; index++) {
    const row = file.rows[index];
    if (row?.kind === "line" && row.change !== "context") {
      (row.change === "add" ? added : removed).push(row);
      hunkChanges++;
      continue;
    }
    hunkMatches += hideMatchingLines(removed, added, hidden);
    removed.length = 0;
    added.length = 0;
    if (row?.kind === "line") continue;
    // Drop context and the header only if this entire hunk has disappeared.
    if (hunkMatches > 0 && hunkMatches * 2 === hunkChanges) {
      for (let i = hunkStart; i < index; i++) hidden.add(file.rows[i]!.id);
    }
    matches += hunkMatches;
    hunkStart = index;
    hunkChanges = 0;
    hunkMatches = 0;
  }
  const filtered =
    matches === 0
      ? file
      : {
          ...file,
          hiddenRowIds: hidden,
          additions: Math.max(0, file.additions - matches),
          deletions: Math.max(0, file.deletions - matches),
        };
  filteredFiles.set(file, filtered);
  return filtered;
}

export function withoutWhitespaceChanges(parsed: ReviewParsedDiff): ReviewParsedDiff {
  if (parsed.kind !== "files") return parsed;
  const files = parsed.files.map(filterFile);
  if (files.every((file, index) => file === parsed.files[index])) return parsed;
  return {
    ...parsed,
    files,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
  };
}
