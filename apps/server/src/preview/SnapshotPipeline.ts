/**
 * Snapshot text shaping: compact an ARIA tree, crop it to the viewport, diff it against the
 * previous snapshot, and keep console/network diagnostics incremental. Agents pay per token,
 * so the tree they read is the smallest form that still carries every locator.
 */

export interface CompactOptions {
  readonly includeBoxes?: boolean | undefined;
  readonly interactiveOnly?: boolean | undefined;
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

/** Nameless layout wrappers carry no information the agent can act on. */
const COLLAPSIBLE_ROLES = new Set(["generic", "container"]);

const indentOf = (line: string) => INDENT.exec(line)![0].length;

/** Reads one node header: role, quoted or regex name, bracketed attributes, then a value. */
const parseHeader = (content: string) => {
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

const render = (node: TreeNode): string => {
  const attrs = node.attrs.map((attr) => ` ${attr}`).join("");
  const name = node.name === null ? "" : ` ${node.name}`;
  const suffix = node.value !== null ? `: ${node.value}` : node.children.length > 0 ? ":" : "";
  return `${" ".repeat(indentOf(node.line))}- ${node.role}${name}${attrs}${suffix}`;
};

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
      child.line = render(child);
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

const collapseWrappers = (node: TreeNode) => {
  const children: Array<TreeNode> = [];
  for (const child of node.children) {
    collapseWrappers(child);
    if (COLLAPSIBLE_ROLES.has(child.role) && !isNamed(child) && !hasRef(child)) {
      if (child.children.length === 0) continue;
      if (child.children.length === 1) {
        const only = child.children[0]!;
        only.parent = node;
        children.push(only);
        continue;
      }
    }
    children.push(child);
  }
  node.children = children;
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
    if (INTERACTIVE_ROLES.has(child.role) || child.role === "iframe") markPath(child);
  }
  // A heading beside a control explains what the control belongs to.
  for (const child of nodes) {
    if (child.role === "heading" && child.parent !== null && kept.has(child.parent))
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

const renderTree = (node: TreeNode) =>
  flatten(node)
    .map((child) => render(child))
    .join("\n");

export const compactAccessibilityTree = (tree: string, options: CompactOptions = {}): string => {
  if (tree.trim().length === 0) return tree;
  const root = parseTree(tree);
  if (options.includeBoxes !== true) stripBoxes(root);
  removeEmptyText(root);
  collapseWrappers(root);
  if (options.interactiveOnly === true) keepInteractive(root);
  return renderTree(root);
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

export const diffAccessibilityTree = (previousTree: string, currentTree: string): DiffResult => {
  const currentLines = currentTree.split("\n").filter((line) => line.trim().length > 0);
  if (previousTree.trim().length === 0 || currentLines.length === 0) {
    return { tree: currentTree, isDiff: false };
  }
  const previous = parseTree(previousTree);
  const current = parseTree(currentTree);
  const previousKeys = new Set(flatten(previous).map((node) => normalizeLine(render(node))));
  const currentKeys = new Set(flatten(current).map((node) => normalizeLine(render(node))));
  const changed = flatten(current).filter((node) => !previousKeys.has(normalizeLine(render(node))));
  const removed = flatten(previous).filter((node) => !currentKeys.has(normalizeLine(render(node))));
  if ((changed.length + removed.length) / currentLines.length > 0.6) {
    return { tree: currentTree, isDiff: false };
  }
  if (changed.length === 0 && removed.length === 0) {
    return { tree: "- text: (no changes since the previous snapshot)", isDiff: true };
  }
  const out: Array<string> = [];
  let context: ReadonlyArray<string> = [];
  for (const node of changed) {
    const ancestors = ancestorsOf(node)
      .map((ancestor) => render(ancestor))
      .filter((line) => !context.includes(line));
    out.push(...ancestors);
    context = [...context.filter((line) => ancestors.includes(line)), render(node)];
    out.push(`+ ${render(node)}`);
  }
  // A removed line names what the page no longer shows; its ref is already stale.
  for (const node of removed) out.push(`- ${render(node).replace(/^\s+/, "")}`);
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

const sliceSince = <A>(entries: ReadonlyArray<A>, seen: number) =>
  entries.slice(seen <= entries.length ? seen : 0);

/** Per-tab cursors: the previous compact tree and how many diagnostics the agent already saw. */
export class SnapshotTabState {
  private previousTree: string | null = null;
  private consoleSeen = 0;
  private networkSeen = 0;

  tree(compact: string, diff: boolean): DiffResult {
    if (!diff || this.previousTree === null) return { tree: compact, isDiff: false };
    return diffAccessibilityTree(this.previousTree, compact);
  }

  commitTree(compact: string) {
    this.previousTree = compact;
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
      consoleEntries: sliceSince(entries.consoleEntries, this.consoleSeen).filter(isErrorConsole),
      networkEntries: sliceSince(entries.networkEntries, this.networkSeen).filter(isFailedNetwork),
    };
  }

  commitDiagnostics(entries: DiagnosticsEntries<unknown, unknown>) {
    this.consoleSeen = entries.consoleEntries.length;
    this.networkSeen = entries.networkEntries.length;
  }

  reset() {
    this.previousTree = null;
    this.consoleSeen = 0;
    this.networkSeen = 0;
  }
}
