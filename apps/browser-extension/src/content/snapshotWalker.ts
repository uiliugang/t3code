/**
 * Builds a Playwright ariaSnapshot-compatible tree inside the page. Password-like fields are
 * replaced with a fixed mask, and no value is read from them beyond what is needed to mask an
 * echo of the same text elsewhere on the page.
 */

export const MASKED_VALUE = "••••••••";

export interface SnapshotOptions {
  readonly scope?: "viewport" | "full" | "subtree";
  readonly rootLocator?: string;
  readonly interactiveOnly?: boolean;
  readonly includeBoxes?: boolean;
  readonly includeVisibleText?: boolean;
}

export interface SnapshotResult {
  readonly accessibilityTree: string;
  readonly visibleText: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly url: string;
  readonly title: string;
  readonly loading: boolean;
  readonly maskedValues: readonly string[];
}

interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface SnapshotNode {
  readonly role: string;
  readonly name: string | null;
  readonly value: string | null;
  readonly url: string | null;
  readonly attrs: string[];
  readonly rect: Rect | null;
  readonly interactive: boolean;
  children: SnapshotNode[];
}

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

const NAME_FROM_CONTENT = new Set([
  "button",
  "link",
  "heading",
  "option",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "treeitem",
  "checkbox",
  "radio",
  "switch",
  "cell",
  "columnheader",
  "rowheader",
]);

const VALUE_FROM_CONTENT = new Set([
  "paragraph",
  "listitem",
  "cell",
  "columnheader",
  "rowheader",
  "code",
  "pre",
  "blockquote",
  "caption",
  "term",
  "definition",
]);

const SKIP_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "head",
  "meta",
  "link",
  "title",
  "base",
  "br",
  "wbr",
]);

const IMPLICIT_ROLES: Record<string, string> = {
  a: "link",
  article: "article",
  aside: "complementary",
  body: "generic",
  button: "button",
  caption: "caption",
  code: "code",
  details: "group",
  dialog: "dialog",
  fieldset: "group",
  figure: "figure",
  footer: "contentinfo",
  form: "form",
  h1: "heading",
  h2: "heading",
  h3: "heading",
  h4: "heading",
  h5: "heading",
  h6: "heading",
  header: "banner",
  iframe: "iframe",
  img: "img",
  input: "textbox",
  li: "listitem",
  main: "main",
  nav: "navigation",
  ol: "list",
  p: "paragraph",
  pre: "pre",
  section: "region",
  select: "combobox",
  summary: "button",
  table: "table",
  tbody: "rowgroup",
  td: "cell",
  textarea: "textbox",
  tfoot: "rowgroup",
  th: "columnheader",
  thead: "rowgroup",
  tr: "row",
  ul: "list",
};

const INPUT_ROLES: Record<string, string> = {
  button: "button",
  checkbox: "checkbox",
  image: "button",
  number: "spinbutton",
  radio: "radio",
  range: "slider",
  reset: "button",
  search: "searchbox",
  submit: "button",
};

const refs = new Map<string, WeakRef<Element>>();
let refSequence = 0;

export const resetSnapshotRefs = (): void => {
  refs.clear();
  refSequence = 0;
};

export const resolveSnapshotRef = (refId: string): Element | null => {
  const reference = refs.get(refId);
  if (reference === undefined) return null;
  const element = reference.deref();
  if (element === undefined) refs.delete(refId);
  return element ?? null;
};

export const refFromLocator = (locator: string): string | null => {
  const match = /^(?:aria-)?ref=(.+)$/.exec(locator.trim());
  return match?.[1] ?? null;
};

const collapse = (value: string): string => value.replace(/\s+/g, " ").trim();

const textOf = (element: Element): string => {
  const html = element as HTMLElement;
  return collapse(
    typeof html.innerText === "string" ? html.innerText : (element.textContent ?? ""),
  );
};

const directTextOf = (element: Element): string => {
  let text = "";
  for (const child of element.childNodes) if (child.nodeType === 3) text += child.textContent ?? "";
  return collapse(text);
};

const truncate = (value: string, limit = 300): string =>
  value.length <= limit ? value : `${value.slice(0, limit)}…`;

const rectOf = (element: Element): Rect | null => {
  const rect = element.getBoundingClientRect();
  if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height)) return null;
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
};

const intersectsViewport = (rect: Rect, width: number, height: number): boolean =>
  rect.width > 0 &&
  rect.height > 0 &&
  rect.x < width &&
  rect.y < height &&
  rect.x + rect.width > 0 &&
  rect.y + rect.height > 0;

const isPasswordLike = (element: Element): boolean => {
  if (element instanceof HTMLInputElement && element.type === "password") return true;
  const security = getComputedStyle(element).getPropertyValue("-webkit-text-security").trim();
  return security.length > 0 && security.toLowerCase() !== "none";
};

const readFieldValue = (element: HTMLElement): string => {
  if (element instanceof HTMLSelectElement) {
    return [...element.selectedOptions]
      .map((option) => collapse(option.textContent ?? ""))
      .join(", ");
  }
  const candidate = (element as HTMLInputElement | HTMLTextAreaElement).value;
  return typeof candidate === "string" ? candidate : "";
};

const isHidden = (element: Element): boolean => {
  if (element.hasAttribute("hidden")) return true;
  if (element.getAttribute("aria-hidden") === "true") return true;
  if (element instanceof HTMLInputElement && element.type === "hidden") return true;
  const style = getComputedStyle(element);
  if (
    style.display === "none" ||
    style.visibility === "hidden" ||
    style.visibility === "collapse"
  ) {
    return true;
  }
  const closedDetails = element.closest("details:not([open])");
  if (closedDetails !== null && element !== closedDetails) {
    const summary = closedDetails.querySelector("summary");
    if (summary === null || !(summary === element || summary.contains(element))) return true;
  }
  return false;
};

const roleOf = (element: Element): string => {
  const explicit = element.getAttribute("role")?.trim();
  if (explicit !== undefined && explicit.length > 0) return explicit.split(/\s+/)[0]!;
  const tag = element.localName;
  if (tag === "input") {
    const type = (element as HTMLInputElement).type;
    return INPUT_ROLES[type] ?? "textbox";
  }
  if (tag === "a") return element.hasAttribute("href") ? "link" : "generic";
  if (tag === "select") return (element as HTMLSelectElement).multiple ? "listbox" : "combobox";
  if (tag === "svg") return element.hasAttribute("aria-label") ? "img" : "generic";
  return IMPLICIT_ROLES[tag] ?? "generic";
};

const labelText = (element: Element): string | null => {
  const labelledBy = element.getAttribute("aria-labelledby");
  if (labelledBy !== null) {
    const text = labelledBy
      .split(/\s+/)
      .map((id) => element.ownerDocument.getElementById(id))
      .filter((target): target is HTMLElement => target !== null)
      .map(textOf)
      .filter((value) => value.length > 0)
      .join(" ");
    if (text.length > 0) return text;
  }
  const ariaLabel = element.getAttribute("aria-label");
  if (ariaLabel !== null && collapse(ariaLabel).length > 0) return collapse(ariaLabel);
  return null;
};

const accessibleName = (element: Element, role: string): string | null => {
  const labelled = labelText(element);
  if (labelled !== null) return truncate(labelled);
  if (element instanceof HTMLImageElement) {
    const alt = element.getAttribute("alt");
    if (alt !== null && collapse(alt).length > 0) return truncate(collapse(alt));
  }
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    const labels = (element as HTMLInputElement).labels;
    if (labels !== null && labels.length > 0) {
      const text = [...labels].map(textOf).find((value) => value.length > 0);
      if (text !== undefined) return truncate(text);
    }
    if (["button", "submit", "reset"].includes(element.type)) {
      const value = (element as HTMLInputElement).value;
      if (value.length > 0) return truncate(value);
    }
  }
  if (NAME_FROM_CONTENT.has(role)) {
    const text = textOf(element);
    if (text.length > 0) return truncate(text);
  }
  const title = element.getAttribute("title");
  if (title !== null && collapse(title).length > 0) return truncate(collapse(title));
  return null;
};

const isInteractive = (element: Element, role: string): boolean => {
  if (INTERACTIVE_ROLES.has(role)) return true;
  if (element.localName === "a" && element.hasAttribute("href")) return true;
  if (["button", "input", "select", "textarea", "summary"].includes(element.localName)) return true;
  if (
    element.hasAttribute("contenteditable") &&
    element.getAttribute("contenteditable") !== "false"
  )
    return true;
  const tabIndex = element.getAttribute("tabindex");
  return tabIndex !== null && Number(tabIndex) >= 0;
};

const elementChildren = (element: Element): Element[] => {
  if (element.shadowRoot !== null) return [...element.shadowRoot.children];
  if (element.localName === "slot") {
    const slot = element as HTMLSlotElement;
    const assigned = slot.assignedElements({ flatten: true });
    if (assigned.length > 0) return assigned;
  }
  return [...element.children];
};

const attributeFlags = (element: Element, role: string): string[] => {
  const attrs: string[] = [];
  if (element.localName === "h1") attrs.push("[level=1]");
  else if (element.localName === "h2") attrs.push("[level=2]");
  else if (element.localName === "h3") attrs.push("[level=3]");
  else if (element.localName === "h4") attrs.push("[level=4]");
  else if (element.localName === "h5") attrs.push("[level=5]");
  else if (element.localName === "h6") attrs.push("[level=6]");
  else if (role === "heading" && element.getAttribute("aria-level") !== null) {
    attrs.push(`[level=${element.getAttribute("aria-level")}]`);
  }
  if (element.getAttribute("aria-expanded") !== null) {
    attrs.push(`[expanded=${element.getAttribute("aria-expanded")}]`);
  }
  if (element.getAttribute("aria-pressed") !== null) {
    attrs.push(`[pressed=${element.getAttribute("aria-pressed")}]`);
  }
  if (
    (element instanceof HTMLInputElement && element.checked) ||
    element.getAttribute("aria-checked") === "true"
  ) {
    attrs.push("[checked]");
  }
  if (element.getAttribute("aria-disabled") === "true" || isDisabled(element))
    attrs.push("[disabled]");
  if (element.getAttribute("aria-required") === "true" || element.hasAttribute("required"))
    attrs.push("[required]");
  if (element.hasAttribute("readonly") || element.getAttribute("aria-readonly") === "true")
    attrs.push("[readonly]");
  if (element instanceof HTMLOptionElement && element.selected) attrs.push("[selected]");
  return attrs;
};

const isDisabled = (element: Element): boolean =>
  (element as HTMLButtonElement).disabled === true ||
  (element instanceof HTMLInputElement && element.disabled) ||
  (element instanceof HTMLSelectElement && element.disabled) ||
  (element instanceof HTMLTextAreaElement && element.disabled);

interface BuildState {
  readonly options: SnapshotOptions;
  readonly maskedValues: string[];
  readonly secrets: Set<string>;
}

const buildNode = (element: Element, state: BuildState): SnapshotNode | null => {
  if (SKIP_TAGS.has(element.localName)) return null;
  if (
    element.localName === "svg" &&
    !element.hasAttribute("role") &&
    !element.hasAttribute("aria-label")
  )
    return null;
  if (isHidden(element)) return null;

  const role = roleOf(element);
  const name = accessibleName(element, role);
  const rect = rectOf(element);
  const interactive = isInteractive(element, role);
  const attrs = attributeFlags(element, role);
  if (state.options.includeBoxes === true && rect !== null) {
    attrs.push(
      `[box=${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.width)},${Math.round(rect.height)}]`,
    );
  }

  let value: string | null = null;
  let url: string | null = null;

  if (isPasswordLike(element)) {
    value = MASKED_VALUE;
    const secret = readFieldValue(element as HTMLElement);
    if (secret.length > 0) {
      state.secrets.add(secret);
      state.maskedValues.push(MASKED_VALUE);
    }
  } else if (
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLSelectElement
  ) {
    const field = readFieldValue(element);
    if (field.length > 0) value = field;
  } else if (VALUE_FROM_CONTENT.has(role)) {
    const text = textOf(element);
    if (text.length > 0) value = text;
  }

  if (role === "link" && element.hasAttribute("href")) {
    const href = element.getAttribute("href") ?? "";
    url = href.startsWith("data:") ? href.slice(0, 5) : href.slice(0, 2048);
  }

  const children: SnapshotNode[] = [];
  for (const child of elementChildren(element)) {
    const built = buildNode(child, state);
    if (built !== null) children.push(built);
  }

  if (children.length > 0) {
    const direct = directTextOf(element);
    if (direct.length > 0 && value === null && !NAME_FROM_CONTENT.has(role) && role !== "text") {
      children.unshift({
        role: "text",
        name: null,
        value: direct,
        url: null,
        attrs: [],
        rect: null,
        interactive: false,
        children: [],
      });
    }
  } else if (value === null) {
    const direct = directTextOf(element);
    if (direct.length > 0) value = direct;
  }

  const refId = interactive ? `e${(refSequence += 1)}` : null;
  if (refId !== null) refs.set(refId, new WeakRef(element));

  return {
    role,
    name,
    value,
    url,
    attrs: refId === null ? attrs : [...attrs, `[ref=${refId}]`],
    rect,
    interactive,
    children,
  };
};

const pruneToViewport = (
  node: SnapshotNode,
  width: number,
  height: number,
): SnapshotNode | null => {
  const children = node.children
    .map((child) => pruneToViewport(child, width, height))
    .filter((child): child is SnapshotNode => child !== null);
  const own =
    node.rect === null || node.rect.width === 0 || node.rect.height === 0
      ? undefined
      : intersectsViewport(node.rect, width, height);
  if (own === false && children.length === 0) return null;
  return { ...node, children };
};

const keepInteractiveOnly = (root: SnapshotNode): SnapshotNode => {
  const parents = new Map<SnapshotNode, SnapshotNode>();
  const all: SnapshotNode[] = [];
  const visit = (node: SnapshotNode, parent: SnapshotNode | null) => {
    if (parent !== null) parents.set(node, parent);
    all.push(node);
    for (const child of node.children) visit(child, node);
  };
  visit(root, null);
  const keep = new Set<SnapshotNode>();
  const markPath = (node: SnapshotNode) => {
    let current: SnapshotNode | undefined = node;
    while (current !== undefined) {
      if (keep.has(current)) return;
      keep.add(current);
      current = parents.get(current);
    }
  };
  for (const node of all) {
    if (node.interactive || node.role === "iframe") markPath(node);
  }
  for (const node of all) {
    const parent = parents.get(node);
    if (node.role === "heading" && parent !== undefined && keep.has(parent)) keep.add(node);
    if (node.role.startsWith("/") && parent !== undefined && keep.has(parent)) keep.add(node);
  }
  const prune = (node: SnapshotNode) => {
    node.children = node.children.filter((child) => keep.has(child));
    for (const child of node.children) prune(child);
  };
  prune(root);
  return root;
};

const maskSecrets = (value: string, secrets: ReadonlySet<string>): string => {
  let masked = value;
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    masked = masked.split(secret).join(MASKED_VALUE);
  }
  return masked;
};

const formatValue = (value: string): string => {
  if (value.length === 0) return JSON.stringify("");
  if (/[\n\r]/.test(value) || /^[[]\]{}&*#|>'"%@`!-]/.test(value) || value.includes(": ")) {
    return JSON.stringify(value);
  }
  return value;
};

const renderNode = (
  node: SnapshotNode,
  depth: number,
  secrets: ReadonlySet<string>,
  lines: string[],
): void => {
  const indent = "  ".repeat(depth);
  const name = node.name === null ? "" : ` ${JSON.stringify(maskSecrets(node.name, secrets))}`;
  const attrs = node.attrs.map((attr) => ` ${attr}`).join("");
  const hasBody = node.value !== null || node.url !== null || node.children.length > 0;
  const suffix =
    node.value !== null ? `: ${formatValue(maskSecrets(node.value, secrets))}` : hasBody ? ":" : "";
  lines.push(`${indent}- ${node.role}${name}${attrs}${suffix}`);
  if (node.url !== null) lines.push(`${"  ".repeat(depth + 1)}- /url: ${node.url}`);
  for (const child of node.children) renderNode(child, depth + 1, secrets, lines);
};

const findByText = (needle: string): Element | null => {
  const wanted = needle.trim();
  if (wanted.length === 0) return null;
  const candidates = [...document.querySelectorAll("*")];
  let match: Element | null = null;
  for (const element of candidates) {
    if (textOf(element).includes(wanted)) match = element;
  }
  return match;
};

const resolveRoot = (options: SnapshotOptions): Element => {
  if (options.scope === "subtree") {
    const locator = options.rootLocator;
    if (locator === undefined || locator.trim().length === 0) {
      throw new Error("scope 'subtree' requires rootLocator.");
    }
    const refId = refFromLocator(locator);
    let element: Element | null;
    if (refId !== null) element = resolveSnapshotRef(refId);
    else if (locator.startsWith("text=")) element = findByText(locator.slice(5));
    else {
      try {
        element = document.querySelector(locator.replace(/^css=/, ""));
      } catch {
        throw new Error("The snapshot root locator is not valid CSS.");
      }
    }
    if (element === null) throw new Error("The snapshot root was not found.");
    return element;
  }
  return document.body ?? document.documentElement;
};

export const snapshotPage = (options: SnapshotOptions = {}): SnapshotResult => {
  const viewport = {
    width: Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1),
    height: Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1),
  };
  const rootElement = resolveRoot(options);
  resetSnapshotRefs();
  const state: BuildState = { options, maskedValues: [], secrets: new Set<string>() };
  let root = buildNode(rootElement, state);
  if (root === null) {
    throw new Error("The snapshot root is not visible.");
  }
  if (options.scope === "viewport") {
    const clipped = pruneToViewport(root, viewport.width, viewport.height);
    if (clipped !== null) root = clipped;
  }
  if (options.interactiveOnly === true) root = keepInteractiveOnly(root);

  const lines: string[] = [];
  renderNode(root, 0, state.secrets, lines);
  const visibleText =
    options.includeVisibleText === true
      ? truncate(maskSecrets(textOf(rootElement), state.secrets), 40_000)
      : "";

  return {
    accessibilityTree: maskSecrets(lines.join("\n"), state.secrets),
    visibleText,
    viewport,
    url: location.href,
    title: document.title,
    loading: document.readyState !== "complete",
    maskedValues: state.maskedValues,
  };
};
