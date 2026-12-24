#!/usr/bin/env node
// Layer 1 deterministic browser benchmark driver.
// Exercises the real T3 Code MCP preview handlers -> PreviewAutomationBroker -> ServerBrowser
// -> Playwright -> chrome-headless-shell stack against local fixtures (M1-M6).
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-json-in-effect, t3code/no-global-process-runtime
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  PreviewTabId,
  ProviderInstanceId,
  ThreadId,
  type PreviewAutomationRunResult,
  type PreviewAutomationSnapshot,
  type PreviewAutomationSnapshotMetadata,
  type PreviewAutomationStatus,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../src/mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../src/mcp/McpToolAccess.ts";
import { liveThreadsLayer } from "../src/mcp/McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "../src/mcp/PreviewAutomationBroker.ts";
import { layerSnapshot, layerStandard } from "../src/mcp/toolkits/preview/handlers.ts";
import {
  PreviewSnapshotToolkit,
  PreviewStandardToolkit,
} from "../src/mcp/toolkits/preview/tools.ts";
import * as BrowserBackendRegistry from "../src/preview/BrowserBackendRegistry.ts";
import * as DesktopBrowserChannel from "../src/preview/DesktopBrowserChannel.ts";
import * as PreviewManager from "../src/preview/Manager.ts";
import * as PreviewAgentActivity from "../src/preview/PreviewAgentActivity.ts";
import * as PreviewBrowser from "../src/preview/PreviewBrowser.ts";
import * as ServerBrowser from "../src/preview/ServerBrowser.ts";
import { compactAccessibilityTree } from "../src/preview/SnapshotPipeline.ts";
import {
  SECURITY_SECRETS,
  startBrowserFixtureServer,
} from "../../../scripts/metrics/browser/fixtures.ts";
import {
  estimateTokens,
  type BrowserMetricsSample,
} from "../../../scripts/metrics/browser/report.ts";

function findChromiumExecutable(): string {
  const envPath = process.env.T3_BENCH_CHROMIUM;
  if (envPath && NodeFS.existsSync(envPath)) return envPath;
  const home = NodeOS.homedir();
  const candidates: Array<string> = [];
  const t3Tools = NodePath.join(home, ".t3", "tools", "chrome-headless-shell");
  if (NodeFS.existsSync(t3Tools)) {
    for (const plat of NodeFS.readdirSync(t3Tools)) {
      const platDir = NodePath.join(t3Tools, plat);
      if (!NodeFS.statSync(platDir).isDirectory()) continue;
      for (const ver of NodeFS.readdirSync(platDir).toSorted().toReversed()) {
        const bin = NodePath.join(platDir, ver, "chrome-headless-shell");
        if (NodeFS.existsSync(bin)) candidates.push(bin);
      }
    }
  }
  const pwCache = NodePath.join(home, "Library", "Caches", "ms-playwright");
  if (NodeFS.existsSync(pwCache)) {
    for (const entry of NodeFS.readdirSync(pwCache).toSorted().toReversed()) {
      if (!entry.startsWith("chromium_headless_shell")) continue;
      const dir = NodePath.join(pwCache, entry);
      for (const sub of NodeFS.readdirSync(dir)) {
        const bin = NodePath.join(dir, sub, "chrome-headless-shell");
        if (NodeFS.existsSync(bin)) candidates.push(bin);
      }
    }
  }
  if (candidates.length === 0) {
    throw new Error(
      "No chrome-headless-shell binary found in ~/.t3/tools or ms-playwright cache. Set T3_BENCH_CHROMIUM.",
    );
  }
  return candidates[0]!;
}

function measureProcessTreeRssMB(rootPid: number): number {
  try {
    const out = NodeChildProcess.execFileSync("ps", ["-A", "-o", "pid=,ppid=,rss="], {
      encoding: "utf8",
    });
    const children = new Map<number, Array<number>>();
    const rssKb = new Map<number, number>();
    for (const line of out.split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3) continue;
      const pid = Number(parts[0]);
      const ppid = Number(parts[1]);
      const kb = Number(parts[2]);
      if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(kb)) continue;
      rssKb.set(pid, kb);
      const list = children.get(ppid) ?? [];
      list.push(pid);
      children.set(ppid, list);
    }
    let totalKb = 0;
    const queue = [rootPid];
    const seen = new Set<number>();
    while (queue.length > 0) {
      const pid = queue.pop()!;
      if (seen.has(pid)) continue;
      seen.add(pid);
      totalKb += rssKb.get(pid) ?? 0;
      for (const child of children.get(pid) ?? []) queue.push(child);
    }
    return Math.round((totalKb / 1024) * 10) / 10;
  } catch {
    return Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
  }
}

const LONG_TEXT_200 =
  "Quarterly deployment verification note for production rollout batch #2026-12-24: " +
  "all smoke checks, latency budgets, canary error-rate thresholds, and database migration " +
  "locks verified cleanly.";

const SHORT_TEXT_20 = "release-2026-verify1";

function findRef(tree: string, needle: RegExp): string {
  for (const line of tree.split("\n")) {
    if (!needle.test(line)) continue;
    const match = /\[ref=([^\]\s]+)\]/.exec(line);
    if (match) return `aria-ref=${match[1]!}`;
  }
  throw new Error(`Could not find ref matching ${needle} in tree:\n${tree.slice(0, 1200)}`);
}

const roundNum = (v: number) => Math.round(v * 10) / 10;

async function runSingleRound(input: {
  readonly round: number;
  readonly origin: string;
  readonly chromiumExecutable: string;
}): Promise<BrowserMetricsSample> {
  const scope = {
    environmentId: EnvironmentId.make("bench-env-1"),
    requestNamespace: `bench-session-${input.round}`,
    thread: {
      threadId: ThreadId.make(`bench-thread-${input.round}`),
      providerSessionId: `bench-session-${input.round}`,
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["preview"] as const),
    issuedAt: Date.now(),
  };

  const previewBrowserLayer = Layer.succeed(PreviewBrowser.PreviewBrowser, {
    executable: Effect.succeed(input.chromiumExecutable),
  } as unknown as PreviewBrowser.PreviewBrowser["Service"]);

  const desktopChannelLayer = Layer.succeed(DesktopBrowserChannel.DesktopBrowserChannel, {
    available: false,
    awaitAttached: () => Effect.succeed(false),
    detached: Stream.empty,
    attached: Stream.empty,
    isAttached: () => Effect.succeed(false),
    isShown: () => false,
    hasHumanInput: () => false,
    clearHumanInput: () => {},
    awaitShown: () => Effect.succeed(false),
    loadFailure: () => undefined,
    endpoint: () => Effect.die("No desktop app in headless-viewer bench."),
    pointer: () => Effect.void,
    viewerSize: () => Effect.void,
    turn: () => Effect.void,
    readCookies: () => Effect.succeed({}),
  } as unknown as DesktopBrowserChannel.DesktopBrowserChannel["Service"]);

  const baseServices = ServerConfig.layerTest(process.cwd(), { prefix: "t3-browser-bench-" }).pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  const serverDeps = Layer.mergeAll(
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(scope.environmentId),
      getDescriptor: Effect.die("unused descriptor"),
    }),
    PreviewManager.layer,
    PreviewAutomationBroker.layer,
    BrowserBackendRegistry.layer,
    PreviewAgentActivity.layer,
    previewBrowserLayer,
    desktopChannelLayer,
    liveThreadsLayer,
  ).pipe(Layer.provideMerge(baseServices));

  const fullLayer = ServerBrowser.layer.pipe(Layer.provideMerge(serverDeps));

  const program = Effect.scoped(
    Effect.gen(function* () {
      const serverBrowser = yield* ServerBrowser.ServerBrowser;
      const standardToolkit = yield* PreviewStandardToolkit.pipe(
        Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
      );
      const snapshotToolkit = yield* PreviewSnapshotToolkit.pipe(
        Effect.provide(McpToolAccess.HandlersLayer.layer(layerSnapshot)),
      );

      const callStd = <T>(name: string, payload: Record<string, unknown>) =>
        standardToolkit.handle(name as never, payload as never).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((chunk) => {
            const last = chunk.at(-1);
            if (!last || last.isFailure) {
              throw new Error(`Tool ${name} failed: ${JSON.stringify(last?.result)}`);
            }
            return last.result as T;
          }),
        );

      const callSnap = <T>(payload: Record<string, unknown>) =>
        snapshotToolkit.handle("preview_snapshot", payload as never).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((chunk) => {
            const last = chunk.at(-1);
            if (!last || last.isFailure) {
              throw new Error(`Tool preview_snapshot failed: ${JSON.stringify(last?.result)}`);
            }
            return last.result as T;
          }),
        );

      // Give ServerBrowser broker loop one tick to connect.
      yield* Effect.sleep("50 millis");

      // M1: Cold open, status, and first snapshot.
      const m1Start = performance.now();
      const opened = yield* callStd<PreviewAutomationStatus>("preview_open", {
        url: `${input.origin}/m1-simple`,
        open: false,
        reuseExistingTab: false,
      });
      const tabId = PreviewTabId.make(opened.tabId!);
      yield* callStd<PreviewAutomationStatus>("preview_status", { tabId });
      const m1Snap = yield* callSnap<PreviewAutomationSnapshotMetadata>({ tabId });
      const coldOpenMs = roundNum(performance.now() - m1Start);

      // Attach a live viewer draining frames so B2 (pointerFor 200ms) & B3 (withScreencastsPaused)
      // match real interactive T3 Code usage (not an unviewed headless tab).
      const viewer = yield* serverBrowser.attachViewer({
        threadId: scope.thread.threadId,
        tabId,
        canOperate: true,
        maxWidth: 1280,
        maxHeight: 800,
        quality: 70,
      });
      const viewerDrainFiber = yield* Stream.fromQueue(viewer.output).pipe(
        Stream.runForEach((item) => (item._tag === "frame" ? item.ack : Effect.void)),
        Effect.forkScoped,
      );
      yield* Effect.sleep("100 millis");

      // M1 click (non-recording, with active viewer -> exercises B1 + B2).
      const pingRef = findRef(String(m1Snap.accessibilityTree), /button "Ping"/);
      const clickStart = performance.now();
      yield* callStd("preview_act", { tabId, action: "click", locator: pingRef });
      const clickNonRecordingMs = roundNum(performance.now() - clickStart);

      // M2: Typing 20 & 200 chars in single-frame vs multi-iframe.
      yield* callStd("preview_navigate", { tabId, url: `${input.origin}/m2-single` });
      const singleSnap = yield* callSnap<PreviewAutomationSnapshotMetadata>({ tabId });
      const singleEmailRef = findRef(String(singleSnap.accessibilityTree), /textbox "Email"/);
      const singleNoteRef = findRef(String(singleSnap.accessibilityTree), /textbox "Notes"/);

      const t20sStart = performance.now();
      yield* callStd("preview_act", {
        tabId,
        action: "type",
        locator: singleEmailRef,
        text: SHORT_TEXT_20,
        clear: true,
      });
      const type20SingleMs = roundNum(performance.now() - t20sStart);

      const t200sStart = performance.now();
      yield* callStd("preview_act", {
        tabId,
        action: "type",
        locator: singleNoteRef,
        text: LONG_TEXT_200,
        clear: true,
      });
      const type200SingleMs = roundNum(performance.now() - t200sStart);

      // Multi-iframe page (2 iframes present)
      yield* callStd("preview_navigate", { tabId, url: `${input.origin}/m2-iframes` });
      const multiSnap = yield* callSnap<PreviewAutomationSnapshotMetadata>({ tabId });
      const multiEmailRef = findRef(String(multiSnap.accessibilityTree), /textbox "Email"/);
      const multiNoteRef = findRef(String(multiSnap.accessibilityTree), /textbox "Notes"/);

      const t20mStart = performance.now();
      yield* callStd("preview_act", {
        tabId,
        action: "type",
        locator: multiEmailRef,
        text: SHORT_TEXT_20,
        clear: true,
      });
      const type20MultiFrameMs = roundNum(performance.now() - t20mStart);

      const t200mStart = performance.now();
      yield* callStd("preview_act", {
        tabId,
        action: "type",
        locator: multiNoteRef,
        text: LONG_TEXT_200,
        clear: true,
      });
      const type200MultiFrameMs = roundNum(performance.now() - t200mStart);

      // preview_run page.fill on multi-iframe page (200 chars)
      const fillStart = performance.now();
      yield* callStd<PreviewAutomationRunResult>("preview_run", {
        tabId,
        script: `await page.fill("#note-input", ${JSON.stringify(LONG_TEXT_200)}); return true;`,
      });
      const fill200MultiFrameMs = roundNum(performance.now() - fillStart);

      // M3: 1,500-node SaaS table snapshot (full, interactiveOnly, diff).
      yield* callStd("preview_navigate", { tabId, url: `${input.origin}/m3-table` });
      const snapFullStart = performance.now();
      const fullSnap = yield* callSnap<PreviewAutomationSnapshotMetadata>({ tabId });
      const snapshot1500FullMs = roundNum(performance.now() - snapFullStart);
      const fullTree = String(fullSnap.accessibilityTree);
      const snapshot1500FullBytes = Buffer.byteLength(fullTree, "utf8");
      const snapshot1500FullTokens = estimateTokens(fullTree);
      // Mirror McpHttpServer's 6 KB spill-to-disk shaping for inline LLM delivery.
      const spillThreshold = 6_000;
      let mcpInlineTree = fullTree;
      if (snapshot1500FullBytes > spillThreshold) {
        const interactive = compactAccessibilityTree(fullTree, { interactiveOnly: true });
        const source = interactive.length > 0 ? interactive : fullTree;
        const kept: Array<string> = [];
        let used = 0;
        for (const line of source.split("\n")) {
          const added = Buffer.byteLength(kept.length === 0 ? line : `\n${line}`, "utf8");
          if (used + added > spillThreshold) break;
          kept.push(line);
          used += added;
        }
        mcpInlineTree = kept.join("\n");
      }
      const snapshot1500McpInlineBytes = Buffer.byteLength(mcpInlineTree, "utf8");
      const snapshot1500McpInlineTokens = estimateTokens(mcpInlineTree);

      const snapIntStart = performance.now();
      const intSnap = yield* callSnap<PreviewAutomationSnapshotMetadata>({
        tabId,
        interactiveOnly: true,
      });
      const snapshot1500InteractiveMs = roundNum(performance.now() - snapIntStart);
      const intTree = String(intSnap.accessibilityTree);
      const snapshot1500InteractiveBytes = Buffer.byteLength(intTree, "utf8");
      const snapshot1500InteractiveTokens = estimateTokens(intTree);

      // Mutate 3 rows and capture diff snapshot against previous full baseline.
      yield* callSnap<PreviewAutomationSnapshotMetadata>({ tabId });
      const mutateRef = findRef(
        String((yield* callSnap<PreviewAutomationSnapshotMetadata>({ tabId })).accessibilityTree),
        /button "Mutate 3 Rows"/,
      );
      yield* callStd("preview_act", { tabId, action: "click", locator: mutateRef });
      const snapDiffStart = performance.now();
      const diffSnap = yield* callSnap<PreviewAutomationSnapshotMetadata>({ tabId, diff: true });
      const snapshot1500DiffMs = roundNum(performance.now() - snapDiffStart);
      const diffTree = String(diffSnap.accessibilityTree);
      const snapshot1500DiffBytes = Buffer.byteLength(diffTree, "utf8");
      const snapshot1500DiffTokens = estimateTokens(diffTree);

      // M4: 2x High-DPI snapshot with image.
      yield* callStd("preview_navigate", { tabId, url: `${input.origin}/m4-hidpi` });
      const imgStart = performance.now();
      const imgSnap = yield* callSnap<PreviewAutomationSnapshot>({
        tabId,
        includeImage: true,
      });
      const snapshotImage2xMs = roundNum(performance.now() - imgStart);
      const snapshotImage2xBytes = imgSnap.screenshot?.data
        ? Buffer.byteLength(imgSnap.screenshot.data, "base64")
        : 0;

      // M5: 10-step workflow (sequential vs batch vs preview_run cold/warm).
      yield* callStd("preview_navigate", { tabId, url: `${input.origin}/m5-workflow` });
      const seqStart = performance.now();
      const wfSnap = yield* callSnap<PreviewAutomationSnapshotMetadata>({ tabId });
      const wfTree = String(wfSnap.accessibilityTree);
      yield* callStd("preview_act", {
        tabId,
        action: "click",
        locator: findRef(wfTree, /tab "Deployment"/),
      });
      yield* callStd("preview_act", {
        tabId,
        action: "type",
        locator: findRef(wfTree, /textbox "Release Name"/),
        text: "rel-2026-q4",
        clear: true,
      });
      yield* callStd("preview_act", {
        tabId,
        action: "type",
        locator: findRef(wfTree, /textbox "Owner Email"/),
        text: "eng@example.test",
        clear: true,
      });
      yield* callStd("preview_act", {
        tabId,
        action: "select",
        locator: findRef(wfTree, /combobox "Environment"/),
        values: ["production"],
      });
      yield* callStd("preview_act", {
        tabId,
        action: "type",
        locator: findRef(wfTree, /textbox "Change Summary"/),
        text: "Canary verified for release rollout.",
        clear: true,
      });
      yield* callStd("preview_act", {
        tabId,
        action: "click",
        locator: findRef(wfTree, /button "Validate Request"/),
      });
      yield* callStd("preview_wait_for", { tabId, text: "Validated OK" });
      yield* callStd("preview_act", {
        tabId,
        action: "click",
        locator: findRef(wfTree, /checkbox "Confirm rollout window"/),
      });
      yield* callStd("preview_act", {
        tabId,
        action: "click",
        locator: findRef(wfTree, /button "Submit Release"/),
      });
      yield* callStd("preview_wait_for", { tabId, text: "RECEIPT-PRODUCTION-rel-2026-q4" });
      const workflow10StepsSequentialMs = roundNum(performance.now() - seqStart);

      // Batch steps (Stage 2 feature detection — null on baseline)
      let workflow10StepsBatchMs: number | null = null;
      yield* callStd("preview_navigate", { tabId, url: `${input.origin}/m5-workflow` });
      const batchSnap = yield* callSnap<PreviewAutomationSnapshotMetadata>({ tabId });
      const batchTree = String(batchSnap.accessibilityTree);
      const batchStart = performance.now();
      const batchAttempt = yield* Effect.exit(
        callStd("preview_act", {
          tabId,
          steps: [
            { action: "click", locator: findRef(batchTree, /tab "Deployment"/) },
            {
              action: "type",
              locator: findRef(batchTree, /textbox "Release Name"/),
              text: "rel-batch-q4",
              clear: true,
              inputMode: "insert",
            },
            {
              action: "type",
              locator: findRef(batchTree, /textbox "Owner Email"/),
              text: "eng@example.test",
              clear: true,
              inputMode: "insert",
            },
            {
              action: "select",
              locator: findRef(batchTree, /combobox "Environment"/),
              values: ["production"],
            },
            {
              action: "type",
              locator: findRef(batchTree, /textbox "Change Summary"/),
              text: "Canary verified for release rollout.",
              clear: true,
              inputMode: "insert",
            },
            { action: "click", locator: findRef(batchTree, /button "Validate Request"/) },
            { action: "waitFor", text: "Validated OK" },
            { action: "click", locator: findRef(batchTree, /checkbox "Confirm rollout window"/) },
            { action: "click", locator: findRef(batchTree, /button "Submit Release"/) },
            { action: "waitFor", text: "RECEIPT-PRODUCTION-rel-batch-q4" },
          ],
          after: "diff",
        }),
      );
      if (batchAttempt._tag === "Success") {
        workflow10StepsBatchMs = roundNum(performance.now() - batchStart);
      }

      // preview_run 10-step script (cold & warm)
      const runScriptBody = `
        await page.goto(${JSON.stringify(`${input.origin}/m5-workflow`)});
        await page.click("#tab-deploy");
        await page.fill("#req-name", "rel-script-q4");
        await page.fill("#req-owner", "eng@example.test");
        await page.select("#req-env", ["production"]);
        await page.fill("#req-notes", "Canary verified for release rollout.");
        await page.click("#btn-validate");
        await page.waitFor({ text: "Validated OK" });
        await page.click("#chk-confirm");
        await page.click("#btn-submit");
        await page.waitFor({ text: "RECEIPT-PRODUCTION-rel-script-q4" });
        return await page.eval("document.getElementById('receipt').textContent");
      `;
      const runColdStart = performance.now();
      yield* callStd<PreviewAutomationRunResult>("preview_run", {
        tabId,
        script: runScriptBody,
      });
      const workflow10StepsRunColdMs = roundNum(performance.now() - runColdStart);

      // Brief yield so a warm worker pool (Stage 2) can replenish between runs.
      yield* Effect.sleep("250 millis");
      const runWarmStart = performance.now();
      yield* callStd<PreviewAutomationRunResult>("preview_run", {
        tabId,
        script: runScriptBody,
      });
      const workflow10StepsRunWarmMs = roundNum(performance.now() - runWarmStart);

      // M6: Security masking fixture.
      yield* callStd("preview_navigate", { tabId, url: `${input.origin}/m6-security` });
      const secStart = performance.now();
      const secSnap = yield* callSnap<PreviewAutomationSnapshotMetadata>({
        tabId,
        includeVisibleText: true,
      });
      const securitySnapshotMs = roundNum(performance.now() - secStart);
      const secSerialized = JSON.stringify({
        url: secSnap.url,
        title: secSnap.title,
        visibleText: secSnap.visibleText,
        accessibilityTree: secSnap.accessibilityTree,
      });
      let securityLeakCount = 0;
      for (const secret of Object.values(SECURITY_SECRETS)) {
        if (secSerialized.includes(secret)) securityLeakCount += 1;
      }

      const rssMB = measureProcessTreeRssMB(process.pid);

      yield* Fiber.interrupt(viewerDrainFiber);

      return {
        round: input.round,
        mode: "headless-viewer" as const,
        coldOpenMs,
        rssMB,
        clickNonRecordingMs,
        type20SingleMs,
        type200SingleMs,
        type20MultiFrameMs,
        type200MultiFrameMs,
        fill200MultiFrameMs,
        snapshot1500FullMs,
        snapshot1500FullBytes,
        snapshot1500FullTokens,
        snapshot1500McpInlineBytes,
        snapshot1500McpInlineTokens,
        snapshot1500InteractiveMs,
        snapshot1500InteractiveBytes,
        snapshot1500InteractiveTokens,
        snapshot1500DiffMs,
        snapshot1500DiffBytes,
        snapshot1500DiffTokens,
        snapshotImage2xMs,
        snapshotImage2xBytes,
        workflow10StepsSequentialMs,
        workflow10StepsBatchMs,
        workflow10StepsRunColdMs,
        workflow10StepsRunWarmMs,
        securitySnapshotMs,
        securityLeakCount,
      };
    }),
  ).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provide(fullLayer),
  );

  return Effect.runPromise(program);
}

// CLI entrypoint: `node apps/server/benchmarks/browserMetricsDriver.ts --rounds 3 --label baseline --out /tmp/out.json`
const args = process.argv.slice(2);
const flag = (name: string, fallback?: string) => {
  const idx = args.indexOf(name);
  return idx !== -1 && args[idx + 1] !== undefined ? args[idx + 1]! : fallback;
};

const rounds = Math.max(1, Number(flag("--rounds", "3")));
const label = flag("--label", "current")!;
const outPath = flag("--out");
const chromiumExecutable = findChromiumExecutable();
const commit = (() => {
  try {
    return NodeChildProcess.execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
    }).trim();
  } catch {
    return "unknown";
  }
})();

const fixtureServer = await startBrowserFixtureServer(0);
const runs: Array<BrowserMetricsSample> = [];
try {
  for (let round = 1; round <= rounds; round += 1) {
    const sample = await runSingleRound({
      round,
      origin: fixtureServer.origin,
      chromiumExecutable,
    });
    runs.push(sample);
    process.stderr.write(
      `[browser-bench] round ${round}/${rounds}: click=${sample.clickNonRecordingMs}ms, type200(iframe)=${sample.type200MultiFrameMs}ms, snap1500=${sample.snapshot1500FullMs}ms (${sample.snapshot1500FullTokens} tok), wf10seq=${sample.workflow10StepsSequentialMs}ms, wf10batch=${sample.workflow10StepsBatchMs ?? "n/a"}ms, leaks=${sample.securityLeakCount}\n`,
    );
  }
} finally {
  await fixtureServer.close();
}

const report = {
  version: 1 as const,
  label,
  commit,
  timestamp: new Date().toISOString(),
  mode: "headless-viewer" as const,
  meta: {
    platform: NodeOS.platform(),
    arch: NodeOS.arch(),
    cpus: NodeOS.cpus().length,
    nodeVersion: process.version,
    chromiumExecutable,
    rounds,
  },
  runs,
};

const json = JSON.stringify(report, null, 2);
if (outPath) {
  NodeFS.mkdirSync(NodePath.dirname(outPath), { recursive: true });
  NodeFS.writeFileSync(outPath, `${json}\n`, "utf8");
} else {
  process.stdout.write(`${json}\n`);
}
