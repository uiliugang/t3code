#!/usr/bin/env node
// Layer 1 browser metrics CLI: `vp run report:browser {run|compare|ab}`.
// oxlint-disable effecttsgo/node-builtin-import -- CLI orchestrator invokes the server driver.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  compareBrowserMetrics,
  summarizeBrowserMetrics,
  type BrowserMetricsReport,
} from "./report.ts";

const REPO_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../..",
);

const args = process.argv.slice(2);
const command = args[0] ?? "run";

const flag = (name: string, fallback?: string) => {
  const idx = args.indexOf(name);
  return idx !== -1 && args[idx + 1] !== undefined ? args[idx + 1]! : fallback;
};

function runDriver(cwd: string, driverArgs: ReadonlyArray<string>): string {
  const driverPath = NodePath.join(cwd, "apps/server/benchmarks/browserMetricsDriver.ts");
  const result = NodeChildProcess.spawnSync(process.execPath, [driverPath, ...driverArgs], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (result.status !== 0) {
    throw new Error(`Browser benchmark driver exited with ${result.status}`);
  }
  return result.stdout;
}

if (command === "run") {
  const rounds = flag("--rounds", "3")!;
  const label = flag("--label", "current")!;
  const out = flag("--out");
  const driverArgs = ["--rounds", rounds, "--label", label, ...(out ? ["--out", out] : [])];
  const stdout = runDriver(REPO_ROOT, driverArgs);
  const report = (
    out ? JSON.parse(NodeFS.readFileSync(out, "utf8")) : JSON.parse(stdout)
  ) as BrowserMetricsReport;
  process.stdout.write(`${summarizeBrowserMetrics(report)}\n`);
} else if (command === "compare") {
  const beforePath = args[1];
  const afterPath = args[2];
  if (!beforePath || !afterPath) {
    process.stderr.write("Usage: report:browser compare <before.json> <after.json>\n");
    process.exit(1);
  }
  const before = JSON.parse(NodeFS.readFileSync(beforePath, "utf8")) as BrowserMetricsReport;
  const after = JSON.parse(NodeFS.readFileSync(afterPath, "utf8")) as BrowserMetricsReport;
  process.stdout.write(`${compareBrowserMetrics(before, after)}\n`);
} else {
  process.stderr.write(
    "Usage:\n  vp run report:browser run [--rounds 3] [--label name] [--out file.json]\n  vp run report:browser compare <before.json> <after.json>\n",
  );
  process.exit(1);
}
