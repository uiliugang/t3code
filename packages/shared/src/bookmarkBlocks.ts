import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import type { Nodes } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

const parser = unified().use(remarkParse).use(remarkGfm);
type BookmarkBlock = {
  kind: "code" | "paragraph";
  index: number;
  text: string;
  start: number;
  end: number;
  citationStart: number;
  bookmarkTextHash?: string | undefined;
};

function renderedText(node: Nodes): string {
  if (node.type === "html") return "";
  if (node.type === "break") return "\n";
  if ("value" in node) return node.value;
  if (node.type === "table") {
    // Chat separates cells and drops any beyond the header width.
    return node.children
      .flatMap((row) => row.children.slice(0, node.align?.length).map(renderedText))
      .filter(Boolean)
      .join(" ");
  }
  return "children" in node ? node.children.map(renderedText).join("") : "";
}

function normalizedBlockText(text: string) {
  return text.trimEnd().replace(/\s+/gu, " ");
}

export function bookmarkBlocks(markdown: string, withCitationHash = false) {
  const result: BookmarkBlock[] = [];
  const renderedBlocks: string[] = [];
  let paragraph = 0;
  let code = 0;
  let length = 0;
  function collect(node: Nodes) {
    if (
      node.type === "code" ||
      node.type === "paragraph" ||
      node.type === "heading" ||
      node.type === "table"
    ) {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      // Citations count normalized, rendered UTF-16 units. Markdown offsets include fences.
      const rendered = normalizedBlockText(renderedText(node));
      const citationStart = length && !rendered.startsWith(" ") ? length + 1 : length;
      if (rendered) {
        if (withCitationHash) renderedBlocks.push(length ? rendered.trimStart() : rendered);
        length = citationStart + rendered.length;
      }
      if (node.type === "heading" || start === undefined || end === undefined) return;
      result.push({
        kind: node.type === "table" ? "paragraph" : node.type,
        index: node.type === "code" ? ++code : ++paragraph,
        text: node.type === "code" ? node.value : markdown.slice(start, end),
        start,
        end,
        citationStart,
      });
    } else if ("children" in node) {
      for (const child of node.children) collect(child);
    }
  }
  collect(parser.parse(markdown));
  if (withCitationHash) {
    const text = renderedBlocks.join(" ");
    const hash = bytesToHex(sha256(utf8ToBytes(text)));
    // Only the requested block needs disambiguation. Inline code can repeat a fenced block.
    for (const block of result) {
      if (block.kind !== "code") continue;
      Object.defineProperty(block, "bookmarkTextHash", {
        get() {
          const quote = normalizedBlockText(block.text);
          return text.indexOf(quote) === text.lastIndexOf(quote) ? undefined : hash;
        },
      });
    }
  }
  return result.filter((block) => block.text.trim());
}

export function bookmarkPassage(
  markdown: string,
  target: { kind: "message" | "paragraph" | "code"; index: number; version: string },
) {
  if (bytesToHex(sha256(utf8ToBytes(markdown))) !== target.version) return null;
  if (target.kind === "message") return { before: "", selected: markdown, after: "" };
  const block = bookmarkBlocks(markdown).find(
    (entry) => entry.kind === target.kind && entry.index === target.index,
  );
  if (!block) return null;
  return {
    before: markdown.slice(0, block.start),
    selected: markdown.slice(block.start, block.end),
    after: markdown.slice(block.end),
  };
}
