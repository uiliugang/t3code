// Builds the three Firefox MV3 bundles and lays the static files beside them.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { build } from "esbuild";

const packageRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "..",
);
const dist = NodePath.join(packageRoot, "dist");

const entries = [
  ["src/background/index.ts", "background.js"],
  ["src/content/index.ts", "content.js"],
  ["src/popup/popup.ts", "popup.js"],
];

const staticFiles = [
  ["manifest.firefox.json", "manifest.json"],
  ["src/popup/popup.html", "popup.html"],
  ["src/popup/popup.css", "popup.css"],
];

await NodeFSP.rm(dist, { recursive: true, force: true });
await NodeFSP.mkdir(dist, { recursive: true });

for (const [entry, outfile] of entries) {
  await build({
    absWorkingDir: packageRoot,
    entryPoints: [entry],
    outfile: NodePath.join(dist, outfile),
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "firefox139",
    sourcemap: false,
    minify: false,
    legalComments: "none",
    logLevel: "warning",
  });
}

for (const [source, target] of staticFiles) {
  await NodeFSP.copyFile(NodePath.join(packageRoot, source), NodePath.join(dist, target));
}

const manifest = JSON.parse(await NodeFSP.readFile(NodePath.join(dist, "manifest.json"), "utf8"));
if (manifest.manifest_version !== 3) throw new Error("manifest.json must be MV3");
if (manifest.browser_specific_settings?.gecko?.id !== "browser-bridge@t3.codes") {
  throw new Error("manifest.json must carry the T3 bridge id");
}

console.log(`Built ${entries.length} bundles and ${staticFiles.length} static files in dist/`);
