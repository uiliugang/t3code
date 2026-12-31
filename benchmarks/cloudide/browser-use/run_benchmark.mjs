#!/usr/bin/env node
// Portable CloudIDE Browser Use benchmark runner (Layer 1 M1-M6 + Layer 2 T1-T6 specs).

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const SCRIPT_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const MANIFEST = JSON.parse(
  NodeFS.readFileSync(NodePath.join(SCRIPT_DIR, "manifest.json"), "utf8"),
);

const LONG_TEXT_200 =
  "Quarterly deployment verification note for production rollout batch #2026-12-24: " +
  "all smoke checks, latency budgets, canary error-rate thresholds, and database migration " +
  "locks verified cleanly.";

const SECURITY_SECRETS = {
  mainPassword: "S3cr3tPass#991",
  cssMasked: "CssM4skedVal!88",
  shadowPassword: "Sh4d0wSecret!77",
  iframePassword: "Fr4meSecret!66",
  dataPayload: "PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==",
};

function parseArgs(argv) {
  const opts = {
    mode: "layer1",
    arms: "core",
    rounds: 3,
    t3Repo: process.env.T3_REPO || "",
    benchHome:
      process.env.BENCH_HOME || NodePath.join(NodeOS.homedir(), ".cache/t3-bench/browser-use"),
    chromium: process.env.T3_BENCH_CHROMIUM || "",
    outDir: "",
    dryRun: false,
    listArms: false,
    keepFixtureServer: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--mode" && argv[i + 1]) opts.mode = argv[++i];
    else if (a === "--arms" && argv[i + 1]) opts.arms = argv[++i];
    else if (a === "--rounds" && argv[i + 1]) opts.rounds = Math.max(1, Number(argv[++i]));
    else if (a === "--t3-repo" && argv[i + 1]) opts.t3Repo = argv[++i];
    else if (a === "--bench-home" && argv[i + 1]) opts.benchHome = argv[++i];
    else if (a === "--chromium" && argv[i + 1]) opts.chromium = argv[++i];
    else if (a === "--out" && argv[i + 1]) opts.outDir = argv[++i];
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--list-arms") opts.listArms = true;
    else if (a === "-h" || a === "--help") {
      printUsage();
      process.exit(0);
    } else {
      console.error(`[browser-bench] Unknown argument: ${a}`);
      printUsage();
      process.exit(2);
    }
  }
  if (
    !opts.t3Repo &&
    NodeFS.existsSync(
      NodePath.join(process.cwd(), "apps/server/benchmarks/browserMetricsDriver.ts"),
    )
  ) {
    opts.t3Repo = process.cwd();
  }
  if (!opts.outDir) {
    opts.outDir = NodePath.join(
      opts.benchHome,
      "results",
      new Date().toISOString().replace(/[:.]/g, "-"),
    );
  }
  return opts;
}

function printUsage() {
  console.log(`Usage: node run_benchmark.mjs [options]

Options:
  --mode <layer1|layer2-plan>  Run deterministic Layer 1 micro-benchmarks (default)
                               or export Layer 2 T1-T6 Agent evaluation kit
  --arms <core|all|csv>        Arms to run (default: core)
  --rounds <N>                 Rounds per arm, median reported (default: 3)
  --t3-repo <dir>              Path to t3code repository (auto-detected from cwd)
  --bench-home <dir>           Isolated benchmark home (default: ~/.cache/t3-bench/browser-use)
  --chromium <path>            Explicit chrome-headless-shell executable path
  --out <dir>                  Output directory for results.json and summary.md
  --list-arms                  Print arm catalog & local readiness and exit
  --dry-run                    Validate plan and capabilities without launching browsers
  -h, --help                   Show this help`);
}

/** Deterministic BPE-like token estimator identical to scripts/metrics/browser/report.ts */
function estimateTokens(text) {
  if (!text || text.length === 0) return 0;
  let tokens = 0;
  for (const match of text.matchAll(/[\u4e00-\u9fff]|[^\s\w\u4e00-\u9fff]+|[A-Za-z0-9]+|\s+/g)) {
    const chunk = match[0];
    if (/^\s+$/.test(chunk)) {
      const newlines = (chunk.match(/\n/g) ?? []).length;
      const spaces = chunk.length - newlines;
      tokens += newlines + (spaces > 0 ? Math.ceil(spaces / 4) : 0);
    } else if (/^[\u4e00-\u9fff]$/.test(chunk)) {
      tokens += 1;
    } else if (/^[A-Za-z0-9]+$/.test(chunk)) {
      tokens += Math.max(1, Math.ceil(chunk.length / 4));
    } else {
      tokens += Math.max(1, Math.ceil(chunk.length / 2));
    }
  }
  return tokens;
}

function median(values) {
  const nums = values
    .filter((v) => typeof v === "number" && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1
    ? nums[mid]
    : Math.round(((nums[mid - 1] + nums[mid]) / 2) * 10) / 10;
}

function countLeaks(serialized) {
  let leaks = 0;
  for (const secret of Object.values(SECURITY_SECRETS)) {
    if (serialized.includes(secret)) leaks += 1;
  }
  return leaks;
}

function whichInBench(binName, benchHome) {
  const candidates = [
    NodePath.join(benchHome, "bin", binName),
    NodePath.join(benchHome, "npm-global/node_modules/.bin", binName),
  ];
  for (const c of candidates) {
    if (NodeFS.existsSync(c)) return c;
  }
  const res = NodeChildProcess.spawnSync("which", [binName], { encoding: "utf8" });
  return res.status === 0 ? res.stdout.trim() : null;
}

function resolveArmIds(spec) {
  if (spec === "core") return MANIFEST.arms.filter((a) => a.tier === "core").map((a) => a.id);
  if (spec === "all") return MANIFEST.arms.map((a) => a.id);
  return spec
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function probeArmReadiness(armId, opts) {
  const def = MANIFEST.arms.find((a) => a.id === armId);
  if (!def) return { id: armId, ready: false, reason: "Unknown arm id in manifest.json" };

  if (armId === "t3code") {
    const driver = opts.t3Repo
      ? NodePath.join(opts.t3Repo, "apps/server/benchmarks/browserMetricsDriver.ts")
      : "";
    if (!driver || !NodeFS.existsSync(driver)) {
      return {
        id: armId,
        ready: false,
        reason: "Missing --t3-repo with apps/server/benchmarks/browserMetricsDriver.ts",
      };
    }
    return { id: armId, ready: true, bin: driver };
  }
  if (armId === "playwright-mcp") {
    const bin = whichInBench("mcp-server-playwright", opts.benchHome);
    return bin
      ? { id: armId, ready: true, bin }
      : { id: armId, ready: false, reason: "Not installed (run setup.sh --arms playwright-mcp)" };
  }
  if (armId === "playwright-cli") {
    const bin = whichInBench("playwright-cli", opts.benchHome);
    return bin
      ? { id: armId, ready: true, bin }
      : { id: armId, ready: false, reason: "Not installed (run setup.sh --arms playwright-cli)" };
  }
  if (armId === "agent-browser") {
    const bin = whichInBench("agent-browser", opts.benchHome);
    return bin
      ? { id: armId, ready: true, bin }
      : { id: armId, ready: false, reason: "Not installed (run setup.sh --arms agent-browser)" };
  }
  if (armId === "chrome-devtools-mcp") {
    const bin = whichInBench("chrome-devtools-mcp", opts.benchHome);
    return bin
      ? { id: armId, ready: true, bin }
      : {
          id: armId,
          ready: false,
          reason: "Not installed (run setup.sh --arms chrome-devtools-mcp)",
        };
  }
  if (armId === "cdp-use" || armId === "browser-use") {
    const py = NodePath.join(opts.benchHome, "venvs/browser-use/bin/python");
    if (!NodeFS.existsSync(py)) {
      return { id: armId, ready: false, reason: `Missing isolated venv at ${py} (run setup.sh)` };
    }
    const mod = armId === "cdp-use" ? "cdp_use" : "browser_use";
    const chk = NodeChildProcess.spawnSync(py, ["-c", `import ${mod}`], { encoding: "utf8" });
    return chk.status === 0
      ? { id: armId, ready: true, bin: py }
      : { id: armId, ready: false, reason: `Python module ${mod} not importable in ${py}` };
  }
  if (armId === "pinchtab") {
    const bin = whichInBench("pinchtab", opts.benchHome);
    return bin
      ? { id: armId, ready: true, bin }
      : { id: armId, ready: false, reason: "pinchtab binary not installed" };
  }
  if (armId === "lightpanda") {
    const bin = whichInBench("lightpanda", opts.benchHome);
    return bin
      ? { id: armId, ready: true, bin }
      : { id: armId, ready: false, reason: "lightpanda binary not installed" };
  }
  if (armId === "stagehand") {
    const pkgDir = NodePath.join(
      opts.benchHome,
      "npm-global/node_modules/@browserbasehq/stagehand",
    );
    return NodeFS.existsSync(pkgDir)
      ? { id: armId, ready: true, bin: pkgDir }
      : {
          id: armId,
          ready: false,
          reason: "Optional heavy arm not installed (requires full Chrome for Testing)",
        };
  }
  if (armId === "midscene") {
    const hasKey = Boolean(process.env.MIDSCENE_MODEL_API_KEY || process.env.OPENAI_API_KEY);
    return hasKey
      ? { id: armId, ready: true, bin: "@midscene/web" }
      : {
          id: armId,
          ready: false,
          reason: "Layer 2 VLM arm requires MIDSCENE_MODEL_API_KEY or OPENAI_API_KEY",
        };
  }
  return { id: armId, ready: false, reason: "No probe handler" };
}

/** Minimal stdio JSON-RPC MCP client for @playwright/mcp, chrome-devtools-mcp, and Lightpanda MCP. */
class StdioMcpClient {
  constructor(command, args, env) {
    this.proc = NodeChildProcess.spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.nextId = 1;
    this.pending = new Map();
    this.buf = "";
    this.stderr = "";
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk;
      let idx;
      while ((idx = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line.startsWith("{")) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && this.pending.has(msg.id)) {
            const { resolve, reject } = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            if (msg.error) reject(new Error(JSON.stringify(msg.error)));
            else resolve(msg.result);
          }
        } catch {
          // Ignore non-JSON log lines on stdout.
        }
      }
    });
    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (d) => {
      this.stderr += d;
    });
  }

  request(method, params = {}, timeoutMs = 30000) {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(`MCP timeout (${timeoutMs}ms) on ${method}. stderr=${this.stderr.slice(-400)}`),
        );
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.proc.stdin.write(payload);
    });
  }

  async initialize() {
    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "t3-cloudide-browser-bench", version: "1.0.0" },
    });
    this.proc.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n",
    );
    return this.request("tools/list", {});
  }

  async callTool(name, args = {}) {
    return this.request("tools/call", { name, arguments: args }, 45000);
  }

  close() {
    try {
      this.proc.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
}

function mcpText(result) {
  if (!result || !Array.isArray(result.content)) return JSON.stringify(result ?? "");
  return result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
}

function findRefInText(text, pattern) {
  for (const line of text.split("\n")) {
    if (!pattern.test(line)) continue;
    const m = /\[ref=([^\]\s]+)\]|ref=([a-zA-Z0-9_-]+)|@(e\d+)/.exec(line);
    if (m) return m[1] || m[2] || m[3];
  }
  return null;
}

/** Start T3 Code's deterministic local HTTP fixture server (zero external network). */
async function startFixtures(t3Repo) {
  const fixturePath = NodePath.join(t3Repo, "scripts/metrics/browser/fixtures.ts");
  if (!t3Repo || !NodeFS.existsSync(fixturePath)) {
    throw new Error(`Fixture server not found at ${fixturePath}. Pass --t3-repo <path-to-t3code>.`);
  }
  const proc = NodeChildProcess.spawn(process.execPath, [fixturePath, "--port", "0"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const info = await new Promise((resolve, reject) => {
    let out = "";
    let err = "";
    const timer = setTimeout(
      () => reject(new Error(`Fixture server startup timeout. stderr=${err}`)),
      10000,
    );
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (d) => {
      out += d;
      const nl = out.indexOf("\n");
      if (nl !== -1) {
        clearTimeout(timer);
        resolve(JSON.parse(out.slice(0, nl)));
      }
    });
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (d) => (err += d));
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Fixture server exited early (${code}): ${err}`));
    });
  });
  return {
    origin: info.origin,
    close: () => {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    },
  };
}

/** Arm runner: T3 Code native Layer 1 driver (apps/server/benchmarks/browserMetricsDriver.ts). */
async function runT3CodeArm(opts, armOutFile) {
  const driverPath = NodePath.join(opts.t3Repo, "apps/server/benchmarks/browserMetricsDriver.ts");
  const env = { ...process.env };
  if (opts.chromium) env.T3_BENCH_CHROMIUM = opts.chromium;
  const res = NodeChildProcess.spawnSync(
    process.execPath,
    [
      driverPath,
      "--rounds",
      String(opts.rounds),
      "--label",
      "t3code-cloudide",
      "--out",
      armOutFile,
    ],
    {
      cwd: opts.t3Repo,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      timeout: 300000,
    },
  );
  if (res.status !== 0) {
    throw new Error(`T3 Code driver exited with ${res.status}`);
  }
  const raw = JSON.parse(NodeFS.readFileSync(armOutFile, "utf8"));
  return {
    armId: "t3code",
    status: "passed",
    rounds: raw.runs,
    summary: summarizeRuns(raw.runs),
  };
}

/** Arm runner: @playwright/mcp over real stdio MCP. */
async function runPlaywrightMcpArm(opts, bin, origin) {
  const runs = [];
  for (let round = 1; round <= opts.rounds; round += 1) {
    const mcpArgs = ["--headless", "--isolated"];
    if (opts.chromium) mcpArgs.push("--executable-path", opts.chromium);
    if (process.env.T3CODE_SERVER_BROWSER_SANDBOX === "0") mcpArgs.push("--no-sandbox");
    const client = new StdioMcpClient(bin, mcpArgs, {});
    try {
      const toolsList = await client.initialize();
      const mcpToolListBytes = Buffer.byteLength(JSON.stringify(toolsList), "utf8");

      const t0 = performance.now();
      await client.callTool("browser_navigate", { url: `${origin}/m1-simple` });
      const snap1 = mcpText(await client.callTool("browser_snapshot", {}));
      const coldOpenMs = Math.round((performance.now() - t0) * 10) / 10;

      const pingRef = findRefInText(snap1, /button "Ping"/);
      const tClick = performance.now();
      await client.callTool("browser_click", { element: "Ping button", ref: pingRef });
      const clickNonRecordingMs = Math.round((performance.now() - tClick) * 10) / 10;

      await client.callTool("browser_navigate", { url: `${origin}/m2-iframes` });
      const snap2 = mcpText(await client.callTool("browser_snapshot", {}));
      const noteRef = findRefInText(snap2, /textbox "Notes"/);
      const tType = performance.now();
      await client.callTool("browser_type", {
        element: "Notes",
        ref: noteRef,
        text: LONG_TEXT_200,
      });
      const type200MultiFrameMs = Math.round((performance.now() - tType) * 10) / 10;

      await client.callTool("browser_navigate", { url: `${origin}/m3-table` });
      const tSnap = performance.now();
      const snap3 = mcpText(await client.callTool("browser_snapshot", {}));
      const snapshot1500FullMs = Math.round((performance.now() - tSnap) * 10) / 10;
      const snapshot1500FullTokens = estimateTokens(snap3);

      await client.callTool("browser_navigate", { url: `${origin}/m4-hidpi` });
      const tImg = performance.now();
      const shot = await client.callTool("browser_take_screenshot", {});
      const snapshotImage2xMs = Math.round((performance.now() - tImg) * 10) / 10;
      const imgPart = (shot?.content ?? []).find((c) => c.type === "image");
      const snapshotImage2xBytes = imgPart?.data ? Buffer.byteLength(imgPart.data, "base64") : 0;

      await client.callTool("browser_navigate", { url: `${origin}/m6-security` });
      const secSnap = mcpText(await client.callTool("browser_snapshot", {}));
      const securityLeakCount = countLeaks(secSnap);

      runs.push({
        round,
        coldOpenMs,
        clickNonRecordingMs,
        type200MultiFrameMs,
        snapshot1500FullMs,
        snapshot1500FullTokens,
        snapshot1500DiffTokens: null,
        snapshotImage2xMs,
        snapshotImage2xBytes,
        securityLeakCount,
        mcpToolListBytes,
      });
    } finally {
      client.close();
    }
  }
  return { armId: "playwright-mcp", status: "passed", rounds: runs, summary: summarizeRuns(runs) };
}

/** Arm runner: Vercel agent-browser CLI daemon. */
async function runAgentBrowserArm(opts, bin, origin) {
  const runs = [];
  const env = { ...process.env };
  if (opts.chromium) env.AGENT_BROWSER_EXECUTABLE_PATH = opts.chromium;
  if (process.env.T3CODE_SERVER_BROWSER_SANDBOX === "0") {
    env.AGENT_BROWSER_ARGS = "--no-sandbox,--disable-dev-shm-usage";
  }

  const execAb = (session, abArgs) => {
    const res = NodeChildProcess.spawnSync(bin, ["--session", session, ...abArgs], {
      env,
      encoding: "utf8",
      timeout: 30000,
    });
    if (res.status !== 0) {
      throw new Error(`agent-browser ${abArgs.join(" ")} failed (${res.status}): ${res.stderr}`);
    }
    return res.stdout;
  };

  for (let round = 1; round <= opts.rounds; round += 1) {
    const session = `bench-ab-${process.pid}-${round}`;
    try {
      const t0 = performance.now();
      execAb(session, ["open", `${origin}/m1-simple`]);
      const snap1 = execAb(session, ["snapshot"]);
      const coldOpenMs = Math.round((performance.now() - t0) * 10) / 10;

      const pingRef = findRefInText(snap1, /Ping/);
      const tClick = performance.now();
      execAb(session, ["click", pingRef?.startsWith("@") ? pingRef : `@${pingRef}`]);
      const clickNonRecordingMs = Math.round((performance.now() - tClick) * 10) / 10;

      execAb(session, ["open", `${origin}/m2-iframes`]);
      const snap2 = execAb(session, ["snapshot", "-i"]);
      const noteRef = findRefInText(snap2, /Notes/);
      const tFill = performance.now();
      execAb(session, ["fill", noteRef?.startsWith("@") ? noteRef : `@${noteRef}`, LONG_TEXT_200]);
      const fill200MultiFrameMs = Math.round((performance.now() - tFill) * 10) / 10;

      execAb(session, ["open", `${origin}/m3-table`]);
      const tSnap = performance.now();
      const snap3 = execAb(session, ["snapshot"]);
      const snapshot1500FullMs = Math.round((performance.now() - tSnap) * 10) / 10;
      const snapshot1500FullTokens = estimateTokens(snap3);

      const shotPath = NodePath.join(opts.benchHome, "tmp", `ab-m4-${round}.png`);
      execAb(session, ["open", `${origin}/m4-hidpi`]);
      const tImg = performance.now();
      execAb(session, ["screenshot", shotPath]);
      const snapshotImage2xMs = Math.round((performance.now() - tImg) * 10) / 10;
      const snapshotImage2xBytes = NodeFS.existsSync(shotPath) ? NodeFS.statSync(shotPath).size : 0;

      execAb(session, ["open", `${origin}/m6-security`]);
      const secSnap = execAb(session, ["snapshot"]);
      const secText = execAb(session, ["get", "text"]);
      const securityLeakCount = countLeaks(`${secSnap}\n${secText}`);

      runs.push({
        round,
        coldOpenMs,
        clickNonRecordingMs,
        fill200MultiFrameMs,
        snapshot1500FullMs,
        snapshot1500FullTokens,
        snapshotImage2xMs,
        snapshotImage2xBytes,
        securityLeakCount,
      });
    } finally {
      try {
        execAb(session, ["close"]);
      } catch {
        // ignore
      }
    }
  }
  return { armId: "agent-browser", status: "passed", rounds: runs, summary: summarizeRuns(runs) };
}

/** Arm runner: Google Chrome DevTools MCP over stdio JSON-RPC. */
async function runChromeDevtoolsMcpArm(opts, bin, origin) {
  const runs = [];
  for (let round = 1; round <= opts.rounds; round += 1) {
    const mcpArgs = ["--headless", "--isolated"];
    if (opts.chromium) mcpArgs.push("--executablePath", opts.chromium);
    if (process.env.T3CODE_SERVER_BROWSER_SANDBOX === "0") {
      mcpArgs.push("--chromeArg=--no-sandbox", "--chromeArg=--disable-dev-shm-usage");
    }
    const client = new StdioMcpClient(bin, mcpArgs, {});
    try {
      const toolsList = await client.initialize();
      const mcpToolListBytes = Buffer.byteLength(JSON.stringify(toolsList), "utf8");
      const toolNames = new Set((toolsList?.tools ?? []).map((t) => t.name));

      const navTool = toolNames.has("navigate_page") ? "navigate_page" : "new_page";
      const snapTool = toolNames.has("take_snapshot") ? "take_snapshot" : "snapshot";
      const shotTool = toolNames.has("take_screenshot") ? "take_screenshot" : "screenshot";

      const t0 = performance.now();
      await client.callTool(navTool, { url: `${origin}/m1-simple` });
      await client.callTool(snapTool, {});
      const coldOpenMs = Math.round((performance.now() - t0) * 10) / 10;

      await client.callTool(navTool, { url: `${origin}/m3-table` });
      const tSnap = performance.now();
      const snap3 = mcpText(await client.callTool(snapTool, {}));
      const snapshot1500FullMs = Math.round((performance.now() - tSnap) * 10) / 10;
      const snapshot1500FullTokens = estimateTokens(snap3);

      await client.callTool(navTool, { url: `${origin}/m4-hidpi` });
      const tImg = performance.now();
      const shot = await client.callTool(shotTool, {});
      const snapshotImage2xMs = Math.round((performance.now() - tImg) * 10) / 10;
      const imgPart = (shot?.content ?? []).find((c) => c.type === "image");
      const snapshotImage2xBytes = imgPart?.data ? Buffer.byteLength(imgPart.data, "base64") : 0;

      await client.callTool(navTool, { url: `${origin}/m6-security` });
      const secSnap = mcpText(await client.callTool(snapTool, {}));
      const securityLeakCount = countLeaks(secSnap);

      runs.push({
        round,
        coldOpenMs,
        snapshot1500FullMs,
        snapshot1500FullTokens,
        snapshotImage2xMs,
        snapshotImage2xBytes,
        securityLeakCount,
        mcpToolListBytes,
      });
    } finally {
      client.close();
    }
  }
  return {
    armId: "chrome-devtools-mcp",
    status: "passed",
    rounds: runs,
    summary: summarizeRuns(runs),
  };
}

/** Arm runner: @playwright/cli daemon CLI. */
async function runPlaywrightCliArm(opts, bin, origin) {
  const runs = [];
  const env = { ...process.env };
  const launchArgs = [];
  if (process.env.T3CODE_SERVER_BROWSER_SANDBOX === "0") {
    launchArgs.push("--no-sandbox", "--disable-dev-shm-usage");
  }
  const openExtra = ["--browser=chrome"];
  if (opts.chromium) env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = opts.chromium;
  if (launchArgs.length > 0) {
    env.PLAYWRIGHT_LAUNCH_OPTIONS = JSON.stringify({
      ...(opts.chromium ? { executablePath: opts.chromium } : {}),
      args: launchArgs,
    });
  }
  const execPw = (session, pwArgs) => {
    const res = NodeChildProcess.spawnSync(bin, [`-s=${session}`, ...pwArgs], {
      env,
      encoding: "utf8",
      timeout: 30000,
    });
    if (res.status !== 0) {
      throw new Error(`playwright-cli ${pwArgs.join(" ")} failed (${res.status}): ${res.stderr}`);
    }
    return res.stdout;
  };
  for (let round = 1; round <= opts.rounds; round += 1) {
    const session = `bench-pw-${process.pid}-${round}`;
    try {
      const t0 = performance.now();
      execPw(session, ["open", ...openExtra, `${origin}/m1-simple`]);
      const snap1 = execPw(session, ["snapshot"]);
      const coldOpenMs = Math.round((performance.now() - t0) * 10) / 10;

      const pingRef = findRefInText(snap1, /Ping/);
      const tClick = performance.now();
      if (pingRef) execPw(session, ["click", pingRef]);
      const clickNonRecordingMs = Math.round((performance.now() - tClick) * 10) / 10;

      execPw(session, ["goto", `${origin}/m3-table`]);
      const tSnap = performance.now();
      const snap3 = execPw(session, ["snapshot"]);
      const snapshot1500FullMs = Math.round((performance.now() - tSnap) * 10) / 10;
      const snapshot1500FullTokens = estimateTokens(snap3);

      execPw(session, ["goto", `${origin}/m6-security`]);
      const secSnap = execPw(session, ["snapshot"]);
      const securityLeakCount = countLeaks(secSnap);

      runs.push({
        round,
        coldOpenMs,
        clickNonRecordingMs,
        snapshot1500FullMs,
        snapshot1500FullTokens,
        securityLeakCount,
      });
    } finally {
      try {
        execPw(session, ["close"]);
      } catch {
        // ignore
      }
    }
  }
  return { armId: "playwright-cli", status: "passed", rounds: runs, summary: summarizeRuns(runs) };
}

/** Arm runner: Python cdp-use or browser-use via isolated uv venv. */
async function runPythonBrowserArm(armId, opts, pyBin, origin) {
  const tmpRoot = NodePath.join(opts.benchHome, "tmp");
  NodeFS.mkdirSync(tmpRoot, { recursive: true });
  const inlineScript = `
import asyncio, json, os, shutil, sys, time, subprocess, socket, urllib.request

arm_id, origin, rounds, chromium, tmp_root = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4], sys.argv[5]
secrets = ["S3cr3tPass#991", "CssM4skedVal!88", "Sh4d0wSecret!77", "Fr4meSecret!66", "PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=="]

def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p

def launch_chromium(port, profile_dir):
    args = [chromium, f"--remote-debugging-port={port}", "--headless=new", "--disable-gpu", f"--user-data-dir={profile_dir}"]
    if os.environ.get("T3CODE_SERVER_BROWSER_SANDBOX") == "0":
        args.extend(["--no-sandbox", "--disable-dev-shm-usage"])
    proc = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    ws_url = None
    for _ in range(50):
        try:
            data = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=1).read())
            if data:
                ws_url = data[0]["webSocketDebuggerUrl"]
                break
        except Exception:
            time.sleep(0.1)
    if not ws_url:
        proc.terminate()
        raise RuntimeError("Chromium CDP endpoint did not start")
    return proc, f"http://127.0.0.1:{port}", ws_url

async def run_cdp_use():
    from cdp_use import CDPClient
    runs = []
    for r in range(1, rounds + 1):
        port = free_port()
        profile_dir = os.path.join(tmp_root, f"py-cdp-{os.getpid()}-{r}")
        proc, _http_url, ws_url = launch_chromium(port, profile_dir)
        try:
            async with CDPClient(ws_url) as cdp:
                await cdp.send.Page.enable()
                await cdp.send.DOM.enable()
                await cdp.send.Accessibility.enable()
                t0 = time.perf_counter()
                await cdp.send.Page.navigate({"url": f"{origin}/m1-simple"})
                await asyncio.sleep(0.15)
                await cdp.send.Accessibility.getFullAXTree()
                cold_ms = round((time.perf_counter() - t0) * 1000, 1)

                await cdp.send.Page.navigate({"url": f"{origin}/m3-table"})
                await asyncio.sleep(0.2)
                ts = time.perf_counter()
                ax = await cdp.send.Accessibility.getFullAXTree()
                snap_ms = round((time.perf_counter() - ts) * 1000, 1)
                ax_str = json.dumps(ax)

                await cdp.send.Page.navigate({"url": f"{origin}/m6-security"})
                await asyncio.sleep(0.15)
                sec_str = json.dumps(await cdp.send.Accessibility.getFullAXTree())
                leaks = sum(1 for s in secrets if s in sec_str)
                runs.append({
                    "round": r,
                    "coldOpenMs": cold_ms,
                    "snapshot1500FullMs": snap_ms,
                    "snapshot1500FullText": ax_str,
                    "securityLeakCount": leaks,
                })
        finally:
            proc.terminate()
            try: proc.wait(timeout=5)
            except Exception: proc.kill()
            shutil.rmtree(profile_dir, ignore_errors=True)
    print(json.dumps(runs))

async def run_browser_use():
    from browser_use import Browser
    from browser_use.helpers import AxHelpers
    runs = []
    for r in range(1, rounds + 1):
        port = free_port()
        profile_dir = os.path.join(tmp_root, f"py-bu-{os.getpid()}-{r}")
        proc, http_url, _ws_url = launch_chromium(port, profile_dir)
        browser = None
        try:
            t0 = time.perf_counter()
            browser = Browser(cdp_url=http_url)
            await browser.connect()
            page = await browser.current_page()
            await page.goto(f"{origin}/m1-simple")
            await asyncio.sleep(0.15)
            await AxHelpers.state(page)
            cold_ms = round((time.perf_counter() - t0) * 1000, 1)

            await page.goto(f"{origin}/m3-table")
            await asyncio.sleep(0.2)
            ts = time.perf_counter()
            state_m3 = await AxHelpers.state(page)
            snap_ms = round((time.perf_counter() - ts) * 1000, 1)
            m3_text = state_m3 if isinstance(state_m3, str) else json.dumps(state_m3, default=str)

            await page.goto(f"{origin}/m6-security")
            await asyncio.sleep(0.15)
            state_m6 = await AxHelpers.state(page)
            m6_text = state_m6 if isinstance(state_m6, str) else json.dumps(state_m6, default=str)
            leaks = sum(1 for s in secrets if s in m6_text)
            runs.append({
                "round": r,
                "coldOpenMs": cold_ms,
                "snapshot1500FullMs": snap_ms,
                "snapshot1500FullText": m3_text,
                "securityLeakCount": leaks,
            })
        finally:
            if browser is not None:
                try: await browser.close()
                except Exception: pass
            proc.terminate()
            try: proc.wait(timeout=5)
            except Exception: proc.kill()
            shutil.rmtree(profile_dir, ignore_errors=True)
    print(json.dumps(runs))

if arm_id == "cdp-use":
    asyncio.run(run_cdp_use())
elif arm_id == "browser-use":
    asyncio.run(run_browser_use())
else:
    raise RuntimeError(f"Unsupported python browser arm: {arm_id}")
`;
  const res = NodeChildProcess.spawnSync(
    pyBin,
    ["-c", inlineScript, armId, origin, String(opts.rounds), opts.chromium, tmpRoot],
    { encoding: "utf8", timeout: 180000 },
  );
  if (res.status !== 0) {
    throw new Error(`${armId} Python runner failed (${res.status}): ${res.stderr}`);
  }
  const lines = res.stdout.trim().split("\n");
  const rawRuns = JSON.parse(lines[lines.length - 1]);
  const runs = rawRuns.map(({ snapshot1500FullText, ...rest }) => ({
    ...rest,
    snapshot1500FullBytes: Buffer.byteLength(snapshot1500FullText ?? "", "utf8"),
    snapshot1500FullTokens: estimateTokens(snapshot1500FullText ?? ""),
  }));
  return { armId, status: "passed", rounds: runs, summary: summarizeRuns(runs) };
}

/** Arm runner: PinchTab Go HTTP + CDP Bridge. */
async function runPinchtabArm(opts, bin, origin) {
  const port = 9867 + (process.pid % 500);
  const env = { ...process.env, PINCHTAB_PORT: String(port) };
  if (opts.chromium) env.CHROME_BIN = opts.chromium;
  const proc = NodeChildProcess.spawn(bin, [], { env, stdio: ["ignore", "pipe", "pipe"] });
  const base = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 40; i += 1) {
      try {
        const resp = await fetch(`${base}/health`);
        if (resp.ok) {
          ready = true;
          break;
        }
      } catch {
        // wait
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!ready) throw new Error(`PinchTab daemon did not become healthy on ${base}`);

    const runs = [];
    for (let round = 1; round <= opts.rounds; round += 1) {
      const t0 = performance.now();
      await fetch(`${base}/navigate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: `${origin}/m1-simple` }),
      });
      await fetch(`${base}/snapshot`);
      const coldOpenMs = Math.round((performance.now() - t0) * 10) / 10;

      await fetch(`${base}/navigate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: `${origin}/m3-table` }),
      });
      const tSnap = performance.now();
      const snap3 = await (await fetch(`${base}/snapshot`)).text();
      const snapshot1500FullMs = Math.round((performance.now() - tSnap) * 10) / 10;
      const snapshot1500FullTokens = estimateTokens(snap3);

      await fetch(`${base}/navigate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: `${origin}/m6-security` }),
      });
      const secText = await (await fetch(`${base}/text`)).text();
      const securityLeakCount = countLeaks(secText);

      runs.push({
        round,
        coldOpenMs,
        snapshot1500FullMs,
        snapshot1500FullTokens,
        securityLeakCount,
      });
    }
    return { armId: "pinchtab", status: "passed", rounds: runs, summary: summarizeRuns(runs) };
  } finally {
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
}

/** Arm runner: Lightpanda Zig native MCP. */
async function runLightpandaArm(opts, bin, origin) {
  const runs = [];
  for (let round = 1; round <= opts.rounds; round += 1) {
    const client = new StdioMcpClient(bin, ["mcp"], {});
    try {
      const toolsList = await client.initialize();
      const mcpToolListBytes = Buffer.byteLength(JSON.stringify(toolsList), "utf8");
      const t0 = performance.now();
      await client.callTool("goto", { url: `${origin}/m1-simple` });
      await client.callTool("markdown", {});
      const coldOpenMs = Math.round((performance.now() - t0) * 10) / 10;

      await client.callTool("goto", { url: `${origin}/m3-table` });
      const tSnap = performance.now();
      const snap3 = mcpText(await client.callTool("markdown", {}));
      const snapshot1500FullMs = Math.round((performance.now() - tSnap) * 10) / 10;
      const snapshot1500FullTokens = estimateTokens(snap3);

      await client.callTool("goto", { url: `${origin}/m6-security` });
      const secSnap = mcpText(await client.callTool("markdown", {}));
      const securityLeakCount = countLeaks(secSnap);

      runs.push({
        round,
        coldOpenMs,
        snapshot1500FullMs,
        snapshot1500FullTokens,
        snapshotImage2xMs: null,
        snapshotImage2xBytes: 0,
        securityLeakCount,
        mcpToolListBytes,
      });
    } finally {
      client.close();
    }
  }
  return { armId: "lightpanda", status: "passed", rounds: runs, summary: summarizeRuns(runs) };
}

function summarizeRuns(runs) {
  const keys = [
    "coldOpenMs",
    "clickNonRecordingMs",
    "type200MultiFrameMs",
    "fill200MultiFrameMs",
    "snapshot1500FullMs",
    "snapshot1500FullTokens",
    "snapshot1500DiffTokens",
    "snapshotImage2xMs",
    "snapshotImage2xBytes",
    "workflow10StepsSequentialMs",
    "workflow10StepsBatchMs",
    "securityLeakCount",
    "rssMB",
    "mcpToolListBytes",
  ];
  const out = {};
  for (const k of keys) {
    out[k] = median(runs.map((r) => r[k]));
  }
  return out;
}

function renderMarkdown(report) {
  const fmt = (v, suffix = "") => (v === null || v === undefined ? "n/a" : `${v}${suffix}`);
  const lines = [
    "# Browser Use Benchmark Summary (CloudIDE Suite)",
    "",
    `- Generated: \`${report.timestamp}\``,
    `- Host: \`${report.host.platform}/${report.host.arch}\`, CPUs: \`${report.host.cpus}\`, Node: \`${report.host.nodeVersion}\``,
    `- Rounds per arm: \`${report.rounds}\` (median reported)`,
    `- Shared Chromium: \`${report.chromium || "arm-default"}\``,
    "",
    "| Arm | Status | Cold Open (ms) | Click (ms) | 200c Type/Fill (ms) | 1500-Node Snap (ms / tok) | Diff (tok) | M4 Shot (ms / KB) | 10-Step Seq / Batch (ms) | M6 Leaks |",
    "| :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const r of report.results) {
    const s = r.summary || {};
    const typeOrFill = s.type200MultiFrameMs ?? s.fill200MultiFrameMs;
    const shotKb = s.snapshotImage2xBytes
      ? Math.round((s.snapshotImage2xBytes / 1024) * 10) / 10
      : null;
    lines.push(
      `| \`${r.armId}\` | ${r.status} | ${fmt(s.coldOpenMs)} | ${fmt(s.clickNonRecordingMs)} | ${fmt(typeOrFill)} | ${fmt(s.snapshot1500FullMs)} / ${fmt(s.snapshot1500FullTokens)} | ${fmt(s.snapshot1500DiffTokens)} | ${fmt(s.snapshotImage2xMs)} / ${fmt(shotKb, " KB")} | ${fmt(s.workflow10StepsSequentialMs)} / ${fmt(s.workflow10StepsBatchMs)} | ${fmt(s.securityLeakCount, "/5")} |`,
    );
  }
  const skippedOrFailed = report.results.filter((r) => r.status !== "passed");
  if (skippedOrFailed.length > 0) {
    lines.push("", "## Skipped or Failed Arms", "");
    for (const r of skippedOrFailed) {
      lines.push(`- \`${r.armId}\` (${r.status}): ${r.reason || r.error || "no detail"}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const armIds = resolveArmIds(opts.arms);
  const probes = armIds.map((id) => probeArmReadiness(id, opts));

  if (opts.listArms || opts.dryRun) {
    console.log(
      JSON.stringify(
        {
          mode: opts.mode,
          benchHome: opts.benchHome,
          t3Repo: opts.t3Repo,
          chromium: opts.chromium,
          arms: probes,
        },
        null,
        2,
      ),
    );
    process.exit(0);
  }

  NodeFS.mkdirSync(opts.outDir, { recursive: true });

  if (opts.mode === "layer2-plan") {
    const plan = {
      schemaVersion: "1.0.0",
      mode: "layer2-agent-e2e",
      fixtureCommand: `node ${NodePath.join(opts.t3Repo || "<T3_REPO>", "scripts/metrics/browser/fixtures.ts")} --port 43123`,
      tasks: MANIFEST.layer2Tasks,
      arms: probes,
      groundTruth: {
        T1: { receiptRegex: "^RECEIPT-PRODUCTION-rel-\\S+-2026-12-24-LEN\\d+$", minNotesLen: 150 },
        T2: { filterStatus: "degraded", pageSize: 20, page: 2, extractCount: 5 },
        T3: { parentStatePrefix: "CONFIRMED:" },
        T4: { httpStatus: 503, errorCode: "INVENTORY_LOCK_TIMEOUT", traceId: "tr-9042" },
        T5: {
          theme: "dark",
          viewport: "390x844",
          cardsNonOverlapping: true,
          screenshotSaved: true,
        },
        T6: {
          signedInUser: "admin",
          renamedSuffix: "v2",
          deletedWithConfirm: true,
          emptyStateVisible: true,
        },
      },
    };
    const planPath = NodePath.join(opts.outDir, "layer2_plan.json");
    NodeFS.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
    console.log(`[browser-bench] Layer 2 Agent plan written to ${planPath}`);
    process.exit(0);
  }

  const fixtures = await startFixtures(opts.t3Repo);
  const results = [];
  let passedCount = 0;

  try {
    for (const probe of probes) {
      if (!probe.ready) {
        results.push({ armId: probe.id, status: "skipped", reason: probe.reason, summary: {} });
        continue;
      }
      console.error(`[browser-bench] Running arm: ${probe.id} (rounds=${opts.rounds})...`);
      try {
        let armResult;
        if (probe.id === "t3code") {
          armResult = await runT3CodeArm(opts, NodePath.join(opts.outDir, "t3code_raw.json"));
        } else if (probe.id === "playwright-mcp") {
          armResult = await runPlaywrightMcpArm(opts, probe.bin, fixtures.origin);
        } else if (probe.id === "playwright-cli") {
          armResult = await runPlaywrightCliArm(opts, probe.bin, fixtures.origin);
        } else if (probe.id === "agent-browser") {
          armResult = await runAgentBrowserArm(opts, probe.bin, fixtures.origin);
        } else if (probe.id === "chrome-devtools-mcp") {
          armResult = await runChromeDevtoolsMcpArm(opts, probe.bin, fixtures.origin);
        } else if (probe.id === "cdp-use" || probe.id === "browser-use") {
          armResult = await runPythonBrowserArm(probe.id, opts, probe.bin, fixtures.origin);
        } else if (probe.id === "pinchtab") {
          armResult = await runPinchtabArm(opts, probe.bin, fixtures.origin);
        } else if (probe.id === "lightpanda") {
          armResult = await runLightpandaArm(opts, probe.bin, fixtures.origin);
        } else {
          armResult = {
            armId: probe.id,
            status: "skipped",
            reason: `Optional arm '${probe.id}' (${probe.bin}) requires full Chrome or VLM key; see AGENT_BENCHMARK_SPEC.md.`,
            summary: {},
          };
        }
        if (armResult.status === "passed") passedCount += 1;
        results.push(armResult);
      } catch (err) {
        results.push({
          armId: probe.id,
          status: "failed",
          error: err instanceof Error ? err.message : String(err),
          summary: {},
        });
      }
    }
  } finally {
    fixtures.close();
  }

  const report = {
    schemaVersion: "1.0.0",
    suite: "browser-use-cloudide-benchmark",
    timestamp: new Date().toISOString(),
    rounds: opts.rounds,
    chromium: opts.chromium,
    host: {
      // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone non-Effect benchmark CLI.
      platform: NodeOS.platform(),
      // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone non-Effect benchmark CLI.
      arch: NodeOS.arch(),
      cpus: NodeOS.cpus().length,
      nodeVersion: process.version,
    },
    results,
  };

  const jsonPath = NodePath.join(opts.outDir, "results.json");
  const mdPath = NodePath.join(opts.outDir, "summary.md");
  NodeFS.writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  const md = renderMarkdown(report);
  NodeFS.writeFileSync(mdPath, md, "utf8");
  process.stdout.write(md);

  if (passedCount === 0) process.exit(30);
  if (passedCount < results.length) process.exit(20);
  process.exit(0);
}

main().catch((err) => {
  console.error(`[browser-bench] Fatal error: ${err instanceof Error ? err.stack : String(err)}`);
  process.exit(30);
});
