import type { Nodes } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";

const parser = unified().use(remarkParse);
export function bookmarkBlocks(markdown: string) {
  const result: Array<{ kind: "code" | "paragraph"; index: number; text: string }> = [];
  let paragraph = 0;
  let code = 0;
  function collect(node: Nodes) {
    if (node.type === "code") {
      result.push({ kind: "code", index: ++code, text: node.value });
    } else if (node.type === "paragraph" && node.position) {
      result.push({
        kind: "paragraph",
        index: ++paragraph,
        text: markdown.slice(node.position.start.offset, node.position.end.offset),
      });
    } else if ("children" in node) {
      for (const child of node.children) collect(child);
    }
  }
  collect(parser.parse(markdown));
  return result.filter((block) => block.text.trim());
}
