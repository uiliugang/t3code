// @effect-diagnostics nodeBuiltinImport:off -- the audit reads the extension's own source tree.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

const sourceRoot = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));

const sourceFiles = async (directory: string): Promise<string[]> => {
  const entries = await NodeFSP.readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const absolute = NodePath.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await sourceFiles(absolute)));
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      files.push(absolute);
    }
  }
  return files;
};

// The cookies permission exists only so tabs.create can target a container. Reading cookies
// would hand the agent the user's session, so the source must never call these.
const FORBIDDEN_CALLS = [
  { name: "cookies.getAll", pattern: /cookies\s*\.\s*getAll\s*\(/ },
  { name: "cookies.get", pattern: /cookies\s*\.\s*get\s*\(/ },
  { name: "cookies.getAllCookieStores", pattern: /cookies\s*\.\s*getAllCookieStores\s*\(/ },
] as const;

describe("extension source security audit", () => {
  it("never reads cookies from the extension source", async () => {
    const files = await sourceFiles(sourceRoot);
    expect(files.length).toBeGreaterThan(0);
    const violations: string[] = [];
    for (const file of files) {
      const contents = await NodeFSP.readFile(file, "utf8");
      for (const forbidden of FORBIDDEN_CALLS) {
        if (forbidden.pattern.test(contents)) {
          violations.push(`${forbidden.name} in ${NodePath.relative(sourceRoot, file)}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
