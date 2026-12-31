/**
 * Snapshot text shaping: compact an ARIA tree, crop it to the viewport, diff it against the
 * previous snapshot, and keep console/network diagnostics incremental. Agents pay per token,
 * so the tree they read is the smallest form that still carries every locator.
 */

export interface CompactOptions {
  readonly includeBoxes?: boolean | undefined;
  readonly interactiveOnly?: boolean | undefined;
  readonly pruneStaticRefs?: boolean | undefined;
}

export interface DiffResult {
  readonly tree: string;
  readonly isDiff: boolean;
}

export interface ViewportRect {
  readonly width: number;
  readonly height: number;
}

interface TreeNode {
  readonly role: string;
  readonly name: string | null;
  attrs: ReadonlyArray<string>;
  readonly value: string | null;
  children: Array<TreeNode>;
  parent: TreeNode | null;
  line: string;
}

const INDENT = /^\s*/;
const REF_ATTR = /^\[ref=/;
const BOX_ATTR = /^\[box=/;
const BOX_VALUES = /^\[box=(-?\d+),(-?\d+),(\d+),(\d+)\]$/;
const INVISIBLE = /[\s\u00a0\u200b\u200c\u2060\ufeff]/;
const isBlank = (text: string) =>
  [...text].every((char) => INVISIBLE.test(char) || char === "\u200d");

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "treeitem",
]);

/** Roles whose clickability is already implied by the role; `[cursor=pointer]` only repeats it. */
const IMPLICITLY_CLICKABLE_ROLES = new Set([
  "link",
  "button",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "checkbox",
  "radio",
  "switch",
  "combobox",
  "option",
]);

const STATE_ATTR =
  /^\[(cursor=pointer|active|disabled|expanded(?:=.*)?|pressed(?:=.*)?|checked(?:=.*)?|selected)\]$/;

/** Containers worth keeping targetable for `scope:'subtree'` or element scrolling even without a name. */
const LANDMARK_REF_ROLES = new Set([
  "dialog",
  "alertdialog",
  "main",
  "form",
  "table",
  "grid",
  "tree",
  "region",
]);

const NAMED_CONTAINER_REF_ROLES = new Set([
  "generic",
  "group",
  "navigation",
  "complementary",
  "article",
  "row",
  "listitem",
]);

/** Roles that already carry their own grouping boundary, so a nameless wrapper around them adds no structure. */
const SEMANTIC_BOUNDARY_ROLES = new Set([
  "article",
  "listitem",
  "row",
  "dialog",
  "alertdialog",
  "form",
  "navigation",
  "main",
  "complementary",
  "region",
  "table",
  "list",
  "heading",
]);

const OPTION_CONTAINER_ROLES = new Set(["combobox", "listbox"]);
const MAX_INLINE_OPTIONS = 12;
const MAX_INLINE_REF_OPTIONS = 24;
const KEPT_HEAD_OPTIONS = 3;
const KEPT_TAIL_OPTIONS = 2;

/** Nameless layout wrappers carry no information the agent can act on. */
const COLLAPSIBLE_ROLES = new Set(["generic", "container"]);

const indentOf = (line: string) => INDENT.exec(line)![0].length;

/**
 * Playwright quotes a whole header it cannot emit as plain YAML, e.g.
 * `- 'heading "Foo: Bar" [ref=e1]':`. The quote that ends the header is the first one whose
 * remainder is empty or starts the value/children marker.
 */
const closingQuote = (content: string) => {
  for (let index = 1; index < content.length; index += 1) {
    if (content[index] !== "'") continue;
    const rest = content.slice(index + 1);
    if (rest.length === 0 || rest.startsWith(":")) return index;
  }
  return -1;
};

interface ParsedHeader {
  readonly role: string;
  readonly name: string | null;
  readonly attrs: Array<string>;
  readonly value: string | null;
}

/** Reads one node header: role, quoted or regex name, bracketed attributes, then a value. */
const parseHeader = (content: string): ParsedHeader => {
  if (content.startsWith("'")) {
    const end = closingQuote(content);
    if (end !== -1) {
      const header = parseHeader(content.slice(1, end));
      const rest = content.slice(end + 1);
      if (!rest.startsWith(":")) return header;
      const value = rest.slice(1).trim();
      return value.length > 0 ? { ...header, value } : header;
    }
  }
  let index = 0;
  const readUntil = (stop: (char: string) => boolean) => {
    const start = index;
    while (index < content.length && !stop(content[index]!)) index += 1;
    return content.slice(start, index);
  };
  const role = readUntil((char) => /[\s:[]/.test(char));
  let name: string | null = null;
  const attrs: Array<string> = [];
  let value: string | null = null;
  for (;;) {
    const char = content[index];
    if (char === undefined) break;
    if (char === " ") {
      index += 1;
      continue;
    }
    if (char === '"') {
      const start = index;
      index += 1;
      while (index < content.length && content[index] !== '"') {
        index += content[index] === "\\" ? 2 : 1;
      }
      index += 1;
      name = content.slice(start, index);
      continue;
    }
    if (char === "/") {
      const start = index;
      index += 1;
      while (index < content.length && content[index] !== "/") {
        index += content[index] === "\\" ? 2 : 1;
      }
      // A bare `/` inside text (not a name) is left to the value branch.
      if (index >= content.length) {
        index = start;
        break;
      }
      index += 1;
      while (index < content.length && /[a-z]/i.test(content[index]!)) index += 1;
      name = content.slice(start, index);
      continue;
    }
    if (char === "[") {
      const start = index;
      index += 1;
      while (index < content.length && content[index] !== "]") index += 1;
      index += 1;
      attrs.push(content.slice(start, index));
      continue;
    }
    if (char === ":") {
      const rest = content.slice(index + 1).trim();
      if (rest.length > 0) value = rest;
      index = content.length;
      break;
    }
    break;
  }
  return { role, name, attrs, value };
};

const parseTree = (tree: string): TreeNode => {
  const root: TreeNode = {
    role: "",
    name: null,
    attrs: [],
    value: null,
    children: [],
    parent: null,
    line: "",
  };
  const stack: Array<TreeNode> = [root];
  for (const line of tree.split("\n")) {
    if (line.trim().length === 0) continue;
    const indent = indentOf(line);
    const content = line.trimStart().replace(/^- /, "");
    const header = parseHeader(content);
    const node: TreeNode = { ...header, children: [], parent: null, line };
    while (
      stack.length > 1 &&
      (stack.at(-1)?.line === "" || indentOf(stack.at(-1)!.line) >= indent)
    )
      stack.pop();
    const parent = stack.at(-1)!;
    node.parent = parent;
    parent.children.push(node);
    stack.push(node);
  }
  return root;
};

const isNamed = (node: TreeNode) => node.name !== null;
const hasRef = (node: TreeNode) => node.attrs.some((attr) => REF_ATTR.test(attr));
const boxOf = (node: TreeNode): { x: number; y: number; width: number; height: number } | null => {
  for (const attr of node.attrs) {
    const match = BOX_VALUES.exec(attr);
    if (match) {
      return {
        x: Number(match[1]),
        y: Number(match[2]),
        width: Number(match[3]),
        height: Number(match[4]),
      };
    }
  }
  return null;
};

/**
 * The tree's own depth, not the indent of the line it came from: collapsing a wrapper promotes
 * its child, and the stale line indent would otherwise break the shape a later parse rebuilds.
 */
const depthOf = (node: TreeNode) => {
  let depth = 0;
  for (let current = node.parent; current !== null && current.role !== ""; current = current.parent)
    depth += 1;
  return depth;
};

const render = (node: TreeNode, depth: number): string => {
  const attrs = node.attrs.map((attr) => ` ${attr}`).join("");
  const name = node.name === null ? "" : ` ${node.name}`;
  const suffix = node.value !== null ? `: ${node.value}` : node.children.length > 0 ? ":" : "";
  return `${"  ".repeat(depth)}- ${node.role}${name}${attrs}${suffix}`;
};

const renderAtDepth = (node: TreeNode) => render(node, depthOf(node));

const renderNode = (node: TreeNode, depth: number): Array<string> => [
  render(node, depth),
  ...node.children.flatMap((child) => renderNode(child, depth + 1)),
];

const renderTree = (node: TreeNode) =>
  node.children.flatMap((child) => renderNode(child, 0)).join("\n");

const walk = (node: TreeNode, visit: (node: TreeNode) => void) => {
  for (const child of node.children) {
    visit(child);
    walk(child, visit);
  }
};

const flatten = (node: TreeNode): Array<TreeNode> => {
  const out: Array<TreeNode> = [];
  walk(node, (child) => out.push(child));
  return out;
};

const stripBoxes = (node: TreeNode) => {
  walk(node, (child) => {
    const attrs = child.attrs.filter((attr) => !BOX_ATTR.test(attr));
    if (attrs.length !== child.attrs.length) {
      child.attrs = attrs;
      child.line = renderAtDepth(child);
    }
  });
};

const stripRedundantCursor = (node: TreeNode) => {
  walk(node, (child) => {
    if (!IMPLICITLY_CLICKABLE_ROLES.has(child.role)) return;
    const attrs = child.attrs.filter((attr) => attr !== "[cursor=pointer]");
    if (attrs.length !== child.attrs.length) {
      child.attrs = attrs;
      child.line = renderAtDepth(child);
    }
  });
};

const isActionable = (node: TreeNode) =>
  INTERACTIVE_ROLES.has(node.role) ||
  node.role === "iframe" ||
  node.attrs.some((attr) => STATE_ATTR.test(attr));

const shouldKeepRef = (node: TreeNode) =>
  isActionable(node) ||
  LANDMARK_REF_ROLES.has(node.role) ||
  (isNamed(node) && NAMED_CONTAINER_REF_ROLES.has(node.role));

const pruneStaticRefs = (node: TreeNode) => {
  walk(node, (child) => {
    if (shouldKeepRef(child)) return;
    const attrs = child.attrs.filter((attr) => !REF_ATTR.test(attr));
    if (attrs.length !== child.attrs.length) {
      child.attrs = attrs;
      child.line = renderAtDepth(child);
    }
  });
};

const isEmptyText = (value: string | null) => {
  if (value === null) return true;
  // Playwright quotes a value that would otherwise parse as YAML, so `""` is an empty string.
  const unquoted = /^"(.*)"$/s.exec(value)?.[1] ?? value;
  return isBlank(unquoted);
};

const removeEmptyText = (node: TreeNode) => {
  node.children = node.children.filter((child) => {
    removeEmptyText(child);
    return !(child.role === "text" && isEmptyText(child.value));
  });
};

const isPureLayoutWrapper = (node: TreeNode) =>
  COLLAPSIBLE_ROLES.has(node.role) &&
  !isNamed(node) &&
  node.value === null &&
  node.attrs.every((attr) => REF_ATTR.test(attr) || BOX_ATTR.test(attr));

const collapseWrappers = (node: TreeNode) => {
  const siblingCount = node.children.length;
  const children: Array<TreeNode> = [];
  for (const child of node.children) {
    collapseWrappers(child);
    if (isPureLayoutWrapper(child)) {
      if (child.children.length === 0) continue;
      const hasBox = child.attrs.some((attr) => BOX_ATTR.test(attr));
      if (child.children.length === 1) {
        const only = child.children[0]!;
        if (!hasRef(child) || (hasRef(only) && !hasBox)) {
          only.parent = node;
          children.push(only);
          continue;
        }
      }
      // Flatten a multi-child layout wrapper only when its parent owns the sole grouping or every
      // child already carries a semantic boundary, preserving sibling card containers.
      if (
        !hasRef(child) &&
        !hasBox &&
        ((node.role !== "" && siblingCount === 1) ||
          child.children.every((grandchild) => SEMANTIC_BOUNDARY_ROLES.has(grandchild.role)))
      ) {
        for (const grandchild of child.children) {
          grandchild.parent = node;
          children.push(grandchild);
        }
        continue;
      }
    }
    children.push(child);
  }
  node.children = children;
};

const isSelectedOption = (node: TreeNode) =>
  node.attrs.some((attr) => attr === "[selected]" || attr === "[active]" || attr === "[checked]");

const makeOmittedOptionsNode = (parent: TreeNode, omitted: number): TreeNode => ({
  role: "text",
  name: null,
  attrs: [],
  value: `... (${omitted} more options)`,
  children: [],
  parent,
  line: "",
});

const collapseOptionRun = (
  parent: TreeNode,
  options: ReadonlyArray<TreeNode>,
  limit: number,
  headCount = KEPT_HEAD_OPTIONS,
  tailCount = KEPT_TAIL_OPTIONS,
): Array<TreeNode> => {
  const total = options.length;
  if (total <= limit) return [...options];
  const kept = new Set<number>();
  for (let i = 0; i < Math.min(headCount, total); i += 1) kept.add(i);
  for (let i = Math.max(0, total - tailCount); i < total; i += 1) kept.add(i);
  for (let i = 0; i < total; i += 1) {
    if (isSelectedOption(options[i]!)) kept.add(i);
  }
  // Never replace a single omitted option with a summary line.
  for (let i = 1; i < total - 1; i += 1) {
    if (!kept.has(i) && kept.has(i - 1) && kept.has(i + 1)) kept.add(i);
  }
  const out: Array<TreeNode> = [];
  let omitted = 0;
  const flush = () => {
    if (omitted <= 0) return;
    out.push(makeOmittedOptionsNode(parent, omitted));
    omitted = 0;
  };
  for (let i = 0; i < total; i += 1) {
    if (kept.has(i)) {
      flush();
      out.push(options[i]!);
    } else {
      omitted += 1;
    }
  }
  flush();
  return out;
};

const optionChildrenOf = (node: TreeNode) =>
  node.children.filter((child) => child.role === "option");

const collapseLongOptionLists = (node: TreeNode) => {
  for (const child of node.children) collapseLongOptionLists(child);
  if (!OPTION_CONTAINER_ROLES.has(node.role)) return;

  const directOptions = optionChildrenOf(node);
  if (directOptions.length > 0) {
    const limit = directOptions.some(hasRef) ? MAX_INLINE_REF_OPTIONS : MAX_INLINE_OPTIONS;
    if (directOptions.length > limit) {
      const collapsed = collapseOptionRun(node, directOptions, limit);
      const next: Array<TreeNode> = [];
      let inserted = false;
      for (const child of node.children) {
        if (child.role !== "option") {
          next.push(child);
          continue;
        }
        if (!inserted) {
          next.push(...collapsed);
          inserted = true;
        }
      }
      node.children = next;
      return;
    }
  }

  const optGroups = node.children.filter(
    (child) => child.role === "group" && optionChildrenOf(child).length > 0,
  );
  if (optGroups.length === 0) return;
  const allGroupedOptions = optGroups.flatMap(optionChildrenOf);
  const groupLimit = allGroupedOptions.some(hasRef) ? MAX_INLINE_REF_OPTIONS : MAX_INLINE_OPTIONS;
  if (allGroupedOptions.length <= groupLimit) return;

  const keptGroups = new Set<number>([0, optGroups.length - 1]);
  for (let i = 0; i < optGroups.length; i += 1) {
    if (optionChildrenOf(optGroups[i]!).some(isSelectedOption)) keptGroups.add(i);
  }
  const groupIndexByNode = new Map(optGroups.map((group, index) => [group, index]));
  const next: Array<TreeNode> = [];
  let omittedOptions = 0;
  const flushOmitted = () => {
    if (omittedOptions <= 0) return;
    next.push(makeOmittedOptionsNode(node, omittedOptions));
    omittedOptions = 0;
  };
  for (const child of node.children) {
    const groupIdx = groupIndexByNode.get(child);
    if (groupIdx === undefined) {
      flushOmitted();
      next.push(child);
      continue;
    }
    const opts = optionChildrenOf(child);
    if (!keptGroups.has(groupIdx)) {
      omittedOptions += opts.length;
      continue;
    }
    flushOmitted();
    const isFirst = groupIdx === 0;
    const isLast = groupIdx === optGroups.length - 1;
    const head = isFirst ? KEPT_HEAD_OPTIONS : 0;
    const tail = isLast ? KEPT_TAIL_OPTIONS : 0;
    const perGroupLimit = Math.max(head + tail + 2, 6);
    if (opts.length > perGroupLimit) {
      const collapsedOpts = collapseOptionRun(child, opts, perGroupLimit, head, tail);
      const groupNext: Array<TreeNode> = [];
      let inserted = false;
      for (const item of child.children) {
        if (item.role !== "option") {
          groupNext.push(item);
          continue;
        }
        if (!inserted) {
          groupNext.push(...collapsedOpts);
          inserted = true;
        }
      }
      child.children = groupNext;
    }
    next.push(child);
  }
  flushOmitted();
  node.children = next;
};

const keepInteractive = (node: TreeNode) => {
  const kept = new Set<TreeNode>();
  const markPath = (start: TreeNode) => {
    for (let current: TreeNode | null = start; current !== null; current = current.parent) {
      if (kept.has(current)) return;
      kept.add(current);
    }
  };
  const nodes = flatten(node);
  for (const child of nodes) {
    if (isActionable(child)) markPath(child);
  }
  // A heading beside a control explains what the control belongs to.
  for (const child of nodes) {
    if (child.role === "heading" && child.parent !== null && kept.has(child.parent))
      kept.add(child);
  }
  // A control's `/url`, `/placeholder` and similar metadata belongs to it; keep it with its parent.
  for (const child of nodes) {
    if (child.role.startsWith("/") && child.parent !== null && kept.has(child.parent))
      kept.add(child);
  }
  const prune = (parent: TreeNode) => {
    parent.children = parent.children.filter((child) => kept.has(child));
    for (const child of parent.children) prune(child);
  };
  // Keep the path itself: an ancestor outside the kept set must not survive without children.
  if (node.children.length > 0 && !node.children.some((child) => kept.has(child))) {
    node.children = [];
    return;
  }
  prune(node);
};

const clipToViewport = (node: TreeNode, viewport: ViewportRect) => {
  const visible = new Map<TreeNode, boolean | undefined>();
  const visit = (current: TreeNode): boolean | undefined => {
    const box = boxOf(current);
    let anyVisible = false;
    let anyKnown = false;
    for (const next of current.children) {
      const result = visit(next);
      if (result === true) anyVisible = true;
      if (result !== undefined) anyKnown = true;
    }
    const own =
      box === null
        ? undefined
        : box.x < viewport.width &&
          box.y < viewport.height &&
          box.x + box.width > 0 &&
          box.y + box.height > 0;
    // A node with no box is inherited from its parent; one whose boxes are all off-screen goes.
    const result =
      own === true || anyVisible ? true : own === undefined && !anyKnown ? undefined : false;
    visible.set(current, result);
    return result;
  };
  visit(node);
  const prune = (parent: TreeNode, parentVisible: boolean) => {
    parent.children = parent.children.filter((child) => {
      if (visible.get(child) === true) return true;
      return visible.get(child) === undefined && parentVisible;
    });
    for (const child of parent.children) prune(child, true);
  };
  prune(node, true);
};

export const compactAccessibilityTree = (tree: string, options: CompactOptions = {}): string => {
  if (tree.trim().length === 0) return tree;
  const root = parseTree(tree);
  if (options.includeBoxes !== true) stripBoxes(root);
  stripRedundantCursor(root);
  if (options.pruneStaticRefs === true && options.includeBoxes !== true) pruneStaticRefs(root);
  removeEmptyText(root);
  collapseWrappers(root);
  if (options.interactiveOnly === true) keepInteractive(root);
  collapseLongOptionLists(root);
  return renderTree(root);
};

export const truncateTreeAtLineBoundary = (tree: string, maxBytes: number): string => {
  if (Buffer.byteLength(tree, "utf8") <= maxBytes) return tree;
  const lines = tree.split("\n");
  const kept: Array<string> = [];
  let bytes = 0;
  for (const line of lines) {
    const nextBytes = bytes + (kept.length > 0 ? 1 : 0) + Buffer.byteLength(line, "utf8");
    if (nextBytes > maxBytes) break;
    kept.push(line);
    bytes = nextBytes;
  }
  if (kept.length > 0) return kept.join("\n");
  const limit = Math.max(256, Math.floor(maxBytes / 2));
  const last = tree.charCodeAt(limit - 1);
  return `${tree.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit)}…`;
};

export const clipAccessibilityTreeToViewport = (tree: string, viewport: ViewportRect): string => {
  if (tree.trim().length === 0) return tree;
  const root = parseTree(tree);
  clipToViewport(root, viewport);
  return renderTree(root);
};

/** Refs change with every snapshot generation, so only their positions are compared. */
const normalizeLine = (line: string) => line.replace(/\[ref=[^\]]*\]/g, "[ref=*]").trim();

const ancestorsOf = (node: TreeNode): Array<TreeNode> => {
  const path: Array<TreeNode> = [];
  for (
    let current = node.parent;
    current !== null && current.role !== "";
    current = current.parent
  ) {
    path.unshift(current);
  }
  return path;
};

const nodePathKey = (node: TreeNode) =>
  [
    ...ancestorsOf(node).map((ancestor) => {
      const attrs = ancestor.attrs.filter((attr) => attr !== "[active]" && !REF_ATTR.test(attr));
      return render({ ...ancestor, attrs }, 0);
    }),
    normalizeLine(render(node, 0)),
  ].join("\u001f");

const countKeys = (nodes: ReadonlyArray<TreeNode>) => {
  const counts = new Map<string, number>();
  for (const node of nodes) {
    const key = nodePathKey(node);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
};

export const diffAccessibilityTree = (previousTree: string, currentTree: string): DiffResult => {
  const currentLines = currentTree.split("\n").filter((line) => line.trim().length > 0);
  if (previousTree.trim().length === 0 || currentLines.length === 0) {
    return { tree: currentTree, isDiff: false };
  }
  const previousNodes = flatten(parseTree(previousTree));
  const currentNodes = flatten(parseTree(currentTree));
  // Compare multisets keyed by ancestor path so duplicate deletions and swapped link URLs surface.
  const remainingPrev = countKeys(previousNodes);
  const changed: Array<TreeNode> = [];
  for (const node of currentNodes) {
    const key = nodePathKey(node);
    const available = remainingPrev.get(key) ?? 0;
    if (available > 0) remainingPrev.set(key, available - 1);
    else changed.push(node);
  }
  const remainingCurr = countKeys(currentNodes);
  const removed: Array<TreeNode> = [];
  for (const node of previousNodes) {
    const key = nodePathKey(node);
    const available = remainingCurr.get(key) ?? 0;
    if (available > 0) remainingCurr.set(key, available - 1);
    else removed.push(node);
  }
  if ((changed.length + removed.length) / currentLines.length > 0.6) {
    return { tree: currentTree, isDiff: false };
  }
  if (changed.length === 0 && removed.length === 0) {
    return { tree: "- text: (no changes since the previous snapshot)", isDiff: true };
  }
  const out: Array<string> = [];
  let context: ReadonlyArray<string> = [];
  for (const node of changed) {
    // Compare and remember the full ancestor path: filtering the stored context by an already
    // filtered path empties it, and consecutive siblings then reprint the same ancestors.
    const fullAncestors = ancestorsOf(node).map((ancestor) => renderAtDepth(ancestor));
    out.push(...fullAncestors.filter((line) => !context.includes(line)));
    context = fullAncestors;
    out.push(`+ ${renderAtDepth(node)}`);
  }
  // A removed line names what the page no longer shows; its ref is already stale.
  for (const node of removed) out.push(`- ${renderAtDepth(node).replace(/^\s+/, "")}`);
  return { tree: out.join("\n"), isDiff: true };
};

export interface DiagnosticsEntries<ConsoleEntry, NetworkEntry> {
  readonly consoleEntries: ReadonlyArray<ConsoleEntry>;
  readonly networkEntries: ReadonlyArray<NetworkEntry>;
}

export type DiagnosticsMode = "delta-errors" | "all" | "none";

const isErrorConsole = (entry: { readonly level?: unknown }) =>
  typeof entry.level === "string" && entry.level.toLowerCase() === "error";

const isFailedNetwork = (entry: { readonly failed?: unknown; readonly status?: unknown }) =>
  entry.failed === true ||
  (typeof entry.status === "number" && Number.isFinite(entry.status) && entry.status >= 400);

/**
 * Entries sit in a fixed-size ring buffer, so a count stops being a cursor once it fills. The
 * last committed entry's identity is stable until the buffer rolls past it.
 */
const unseenSince = <A>(entries: ReadonlyArray<A>, last: unknown): ReadonlyArray<A> => {
  if (last === undefined) return entries;
  const index = entries.lastIndexOf(last as A);
  // The buffer rolled past (or reset) the last seen entry; everything now in it is new.
  return index === -1 ? entries : entries.slice(index + 1);
};

export const snapshotProfileKey = (input?: {
  readonly scope?: string | undefined;
  readonly rootLocator?: string | undefined;
  readonly interactiveOnly?: boolean | undefined;
  readonly includeBoxes?: boolean | undefined;
}): string =>
  JSON.stringify([
    input?.scope ?? "full",
    input?.scope === "subtree" ? (input.rootLocator ?? null) : null,
    input?.interactiveOnly === true,
    input?.includeBoxes === true,
  ]);

/** Per-tab cursors: the previous compact tree and the diagnostics the agent already saw. */
export class SnapshotTabState {
  private previousTree: string | null = null;
  private previousProfileKey: string | null = null;
  private lastConsoleEntry: unknown;
  private lastNetworkEntry: unknown;

  tree(compact: string, diff: boolean, profileKey?: string): DiffResult {
    if (
      !diff ||
      this.previousTree === null ||
      (profileKey !== undefined && this.previousProfileKey !== profileKey)
    ) {
      return { tree: compact, isDiff: false };
    }
    return diffAccessibilityTree(this.previousTree, compact);
  }

  commitTree(compact: string, profileKey?: string) {
    this.previousTree = compact;
    this.previousProfileKey = profileKey ?? null;
  }

  /** A new document starts over; its tree must not be diffed against the previous page. */
  resetTree() {
    this.previousTree = null;
    this.previousProfileKey = null;
  }

  diagnostics<
    ConsoleEntry extends { readonly level: string },
    NetworkEntry extends { readonly failed: boolean; readonly status: number | null },
  >(
    entries: DiagnosticsEntries<ConsoleEntry, NetworkEntry>,
    mode: DiagnosticsMode,
  ): DiagnosticsEntries<ConsoleEntry, NetworkEntry> {
    if (mode === "none") return { consoleEntries: [], networkEntries: [] };
    if (mode === "all") {
      return {
        consoleEntries: [...entries.consoleEntries],
        networkEntries: [...entries.networkEntries],
      };
    }
    return {
      consoleEntries: unseenSince(entries.consoleEntries, this.lastConsoleEntry).filter(
        isErrorConsole,
      ),
      networkEntries: unseenSince(entries.networkEntries, this.lastNetworkEntry).filter(
        isFailedNetwork,
      ),
    };
  }

  commitDiagnostics(entries: DiagnosticsEntries<unknown, unknown>) {
    this.lastConsoleEntry = entries.consoleEntries.at(-1);
    this.lastNetworkEntry = entries.networkEntries.at(-1);
  }

  reset() {
    this.resetTree();
    this.lastConsoleEntry = undefined;
    this.lastNetworkEntry = undefined;
  }
}
