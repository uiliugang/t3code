import type { EditBlock, EditLocation } from "@t3tools/contracts";

export function intersect(a: EditLocation, b: EditLocation): EditLocation | null {
  if (!a.count && !b.count) return a.start === b.start ? a : null;
  if (!a.count || !b.count) {
    const gap = a.count ? b : a;
    const span = a.count ? a : b;
    return gap.start >= span.start && gap.start < span.start + span.count - 1 ? gap : null;
  }
  const start = Math.max(a.start, b.start);
  const end = Math.min(a.start + a.count, b.start + b.count);
  return end > start ? { start, count: end - start } : null;
}

export function overlaps(current: readonly EditBlock[], other: readonly EditBlock[]) {
  const result: EditLocation[] = [];
  let i = 0;
  let j = 0;
  while (i < current.length && j < other.length) {
    const a = current[i]!.before;
    const b = other[j]!.before;
    const hit = intersect(a, b);
    if (hit) result.push(hit);
    const endA = a.start + a.count - 1;
    const endB = b.start + b.count - 1;
    if (endA <= endB) i++;
    if (endB <= endA) j++;
  }
  return result;
}

// Only -U0 patches are accepted. Check both advertised lengths so a cut-off patch
// can never turn an incomplete deletion into a precise warning.
export function parseBlocks(patch: string): EditBlock[] | null {
  const blocks: EditBlock[] = [];
  let block: (EditBlock & { removed: string[]; added: string[] }) | undefined;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!match) return null;
      block = {
        before: { start: Number(match[1]), count: Number(match[2] ?? 1) },
        after: { start: Number(match[3]), count: Number(match[4] ?? 1) },
        removed: [],
        added: [],
      };
      blocks.push(block);
    } else if (line.startsWith("diff --git ")) {
      block = undefined;
    } else if (block && line.startsWith("-")) block.removed.push(line.slice(1));
    else if (block && line.startsWith("+")) block.added.push(line.slice(1));
  }
  return blocks.every(
    (h) => h.before.count === h.removed.length && h.after.count === h.added.length,
  )
    ? blocks
    : null;
}

export function focus(blocks: readonly EditBlock[], hit: EditLocation | null) {
  if (!hit) return blocks;
  return blocks
    .filter((h) => intersect(h.before, hit))
    .map((h) => {
      // Unequal replacements have no trustworthy 1:1 line mapping. Keep their full addition.
      if (!hit.count) return h;
      const offset = hit.start - h.before.start;
      const slice = (lines: readonly string[]) => lines.slice(offset, offset + hit.count);
      return {
        before: hit,
        removed: slice(h.removed),
        ...(h.before.count === h.after.count
          ? { after: { start: h.after.start + offset, count: hit.count }, added: slice(h.added) }
          : { after: h.after, added: h.added }),
      };
    });
}
