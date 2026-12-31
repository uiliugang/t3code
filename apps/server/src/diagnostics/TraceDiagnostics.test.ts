import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type { OtlpTraceRecord, TraceSink } from "@t3tools/shared/observability";
import * as BrowserTraceCollector from "../observability/BrowserTraceCollector.ts";
import * as TraceDiagnostics from "./TraceDiagnostics.ts";

function ns(ms: number): string {
  return String(BigInt(ms) * 1_000_000n);
}

function record(input: {
  readonly name: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly startMs: number;
  readonly durationMs: number;
  readonly exit?: { readonly _tag: "Success" | "Failure" | "Interrupted"; readonly cause?: string };
  readonly status?: { readonly code?: string; readonly message?: string };
  readonly attributes?: Readonly<Record<string, unknown>>;
  readonly events?: ReadonlyArray<unknown>;
  readonly links?: ReadonlyArray<{
    readonly traceId: string;
    readonly spanId: string;
    readonly attributes?: Readonly<Record<string, unknown>>;
  }>;
}) {
  return JSON.stringify({
    type: "effect-span",
    name: input.name,
    traceId: input.traceId,
    spanId: input.spanId,
    ...(input.parentSpanId === undefined ? {} : { parentSpanId: input.parentSpanId }),
    sampled: true,
    kind: "internal",
    startTimeUnixNano: ns(input.startMs),
    endTimeUnixNano: ns(input.startMs + input.durationMs),
    durationMs: input.durationMs,
    attributes: input.attributes ?? {},
    events: input.events ?? [],
    links: input.links ?? [],
    ...(input.status === undefined
      ? { exit: input.exit ?? { _tag: "Success" } }
      : { status: input.status }),
  });
}

const traceFilePath = "/tmp/server.trace.ndjson";
const readAt = DateTime.makeUnsafe("2026-05-05T10:00:00.000Z");

function aggregateLines(lines: ReadonlyArray<string>) {
  const aggregator = TraceDiagnostics.makeTraceDiagnosticsAggregator();
  lines.forEach(aggregator.addLine);
  return aggregator.finish({
    traceFilePath,
    scannedFilePaths: TraceDiagnostics.toRotatedTracePaths(traceFilePath, 1),
    readAt,
  });
}

function readTraces(fileSystem: Partial<FileSystem.FileSystem>) {
  return TraceDiagnostics.readTraceDiagnostics({ traceFilePath, maxFiles: 1, readAt }).pipe(
    Effect.provide(TraceDiagnostics.layer.pipe(Layer.provide(FileSystem.layerNoop(fileSystem)))),
  );
}

describe("TraceDiagnostics", () => {
  it.effect("aggregates failures, slow spans, log levels, and parse errors", () =>
    Effect.sync(() => {
      const diagnostics = aggregateLines([
        record({
          name: "server.getConfig",
          traceId: "trace-a",
          spanId: "span-a",
          startMs: 1_000,
          durationMs: 50,
        }),
        "not-json",
        record({
          name: "orchestration.dispatch",
          traceId: "trace-b",
          spanId: "span-b",
          startMs: 2_000,
          durationMs: 1_500,
          exit: { _tag: "Failure", cause: "Provider crashed" },
          events: [
            {
              name: "provider failed",
              timeUnixNano: ns(3_400),
              attributes: { "effect.logLevel": "Error" },
            },
          ],
        }),
        record({
          name: "orchestration.dispatch",
          traceId: "trace-c",
          spanId: "span-c",
          startMs: 4_000,
          durationMs: 250,
          exit: { _tag: "Failure", cause: "Provider crashed" },
        }),
        record({
          name: "git.status",
          traceId: "trace-d",
          spanId: "span-d",
          startMs: 5_000,
          durationMs: 25,
          exit: { _tag: "Interrupted", cause: "Interrupted" },
          events: [
            {
              name: "status delayed",
              timeUnixNano: ns(5_010),
              attributes: { "effect.logLevel": "Warning" },
            },
          ],
        }),
      ]);

      assert.equal(diagnostics.recordCount, 4);
      assert.equal(DateTime.formatIso(diagnostics.readAt), "2026-05-05T10:00:00.000Z");
      assert.equal(
        Option.match(diagnostics.firstSpanAt, {
          onNone: () => null,
          onSome: DateTime.formatIso,
        }),
        "1970-01-01T00:00:01.000Z",
      );
      assert.equal(
        Option.match(diagnostics.lastSpanAt, {
          onNone: () => null,
          onSome: DateTime.formatIso,
        }),
        "1970-01-01T00:00:05.025Z",
      );
      assert.equal(diagnostics.parseErrorCount, 1);
      assert.equal(diagnostics.failureCount, 2);
      assert.equal(diagnostics.interruptionCount, 1);
      assert.equal(diagnostics.slowSpanCount, 1);
      assert.equal(diagnostics.logLevelCounts.Error, 1);
      assert.equal(diagnostics.logLevelCounts.Warning, 1);
      assert.equal(diagnostics.commonFailures[0]?.name, "orchestration.dispatch");
      assert.equal(diagnostics.commonFailures[0]?.count, 2);
      assert.equal(diagnostics.latestFailures[0]?.traceId, "trace-c");
      assert.equal(diagnostics.slowestSpans[0]?.traceId, "trace-b");
      assert.equal(diagnostics.latestWarningAndErrorLogs[0]?.message, "status delayed");
      assert.equal(diagnostics.topSpansByCount[0]?.name, "orchestration.dispatch");
    }),
  );

  it.effect("counts a legacy interrupted span with an OTLP error status only as interrupted", () =>
    Effect.sync(() => {
      const diagnostics = aggregateLines([
        record({
          name: "legacy.interrupted",
          traceId: "trace-interrupted",
          spanId: "span-interrupted",
          startMs: 1_000,
          durationMs: 50,
          attributes: { "effect.fiber.interrupted": true },
          status: { code: "2", message: "otlp error" },
        }),
        record({
          name: "legacy.status-interrupted",
          traceId: "trace-status-interrupted",
          spanId: "span-status-interrupted",
          startMs: 2_000,
          durationMs: 50,
          status: { code: "1", message: "Interrupted" },
        }),
      ]);
      assert.equal(diagnostics.interruptionCount, 2);
      assert.equal(diagnostics.failureCount, 0);
    }),
  );

  it.effect("counts a cascaded failure once under its root cause", () =>
    Effect.sync(() => {
      const diagnostics = aggregateLines([
        record({
          name: "provider.call",
          traceId: "trace-cascade",
          spanId: "span-leaf",
          parentSpanId: "span-middle",
          startMs: 1_000,
          durationMs: 10,
          exit: {
            _tag: "Failure",
            cause: "TypeError: boom\n    at leaf (/repo/leaf.ts:1:1)",
          },
        }),
        record({
          name: "runner.run",
          traceId: "trace-cascade",
          spanId: "span-middle",
          parentSpanId: "span-root",
          startMs: 900,
          durationMs: 100,
          exit: {
            _tag: "Failure",
            cause: "TypeError: boom\n    at runner (/repo/runner.ts:2:2)",
          },
        }),
        record({
          name: "orchestration.dispatch",
          traceId: "trace-cascade",
          spanId: "span-root",
          startMs: 800,
          durationMs: 200,
          exit: {
            _tag: "Failure",
            cause: "TypeError: boom\n    at dispatch (/repo/dispatch.ts:3:3)",
          },
        }),
      ]);

      assert.equal(diagnostics.failureCount, 1);
      assert.equal(diagnostics.commonFailures.length, 1);
      assert.equal(diagnostics.commonFailures[0]?.name, "provider.call");
      assert.equal(diagnostics.commonFailures[0]?.cause, "TypeError: boom");
      assert.equal(diagnostics.commonFailures[0]?.count, 1);
      assert.deepEqual(
        diagnostics.latestFailures.map((failure) => failure.name),
        ["provider.call"],
      );
    }),
  );

  it.effect("keeps long-lived lifecycle spans out of the slow span list", () =>
    Effect.sync(() => {
      const longLived: ReadonlyArray<Parameters<typeof record>[0]> = [
        {
          name: "AcpAdapter.watchPromptInactivity",
          traceId: "trace-wait",
          spanId: "span-wait",
          startMs: 1_000,
          durationMs: 3_600_000,
          exit: { _tag: "Interrupted", cause: "Interrupted" },
        },
        {
          name: "desktop.app",
          traceId: "trace-app",
          spanId: "span-app",
          startMs: 2_000,
          durationMs: 1_800_000,
        },
        {
          name: "CodexInstallation.install",
          traceId: "trace-install",
          spanId: "span-install",
          startMs: 2_100,
          durationMs: 471_000,
        },
        {
          name: "CodexInstallation.acquire",
          traceId: "trace-install",
          spanId: "span-install-child",
          parentSpanId: "span-install",
          startMs: 2_200,
          durationMs: 460_000,
        },
        {
          name: "AntigravityAuth.runSignIn",
          traceId: "trace-signin",
          spanId: "span-signin",
          startMs: 2_200,
          durationMs: 184_000,
        },
        {
          name: "processRunner.runProcessCore",
          traceId: "trace-signin",
          spanId: "span-signin-child",
          parentSpanId: "span-signin",
          startMs: 2_300,
          durationMs: 180_000,
        },
        {
          name: "runBackendProcess",
          traceId: "trace-process",
          spanId: "span-process",
          startMs: 3_000,
          durationMs: 1_700_000,
        },
        {
          name: "desktop.backendProcess.awaitExit",
          traceId: "trace-exit",
          spanId: "span-exit",
          startMs: 4_000,
          durationMs: 1_600_000,
        },
        {
          name: "LoopbackTunnel.serve",
          traceId: "trace-tunnel",
          spanId: "span-tunnel",
          startMs: 5_000,
          durationMs: 1_500_000,
        },
        {
          name: "session/prompt",
          traceId: "trace-prompt",
          spanId: "span-prompt",
          startMs: 6_000,
          durationMs: 1_400_000,
        },
        {
          name: "elicitation/create",
          traceId: "trace-elicitation",
          spanId: "span-elicitation",
          startMs: 6_100,
          durationMs: 288_400,
        },
        {
          name: "AcpAdapter.requestUserInputWithAdmission",
          traceId: "trace-elicitation",
          spanId: "span-elicitation-child",
          parentSpanId: "span-elicitation",
          startMs: 6_105,
          durationMs: 288_390,
        },
        {
          name: "ClaudeAdapter.prompt",
          traceId: "trace-adapter",
          spanId: "span-adapter",
          startMs: 7_000,
          durationMs: 1_300_000,
        },
        {
          name: "runtime.websocket",
          traceId: "trace-upgrade",
          spanId: "span-upgrade",
          startMs: 8_000,
          durationMs: 1_200_000,
          attributes: { "http.response.status_code": 101 },
        },
        {
          name: "ThreadManagementService.waitForThread",
          traceId: "trace-wait-thread",
          spanId: "span-wait-thread",
          startMs: 8_100,
          durationMs: 480_000,
        },
        {
          name: "OrchestratorMcpService.waitForThread",
          traceId: "trace-mcp-wait",
          spanId: "span-mcp-wait",
          startMs: 8_200,
          durationMs: 470_000,
        },
        {
          name: "WechatBridge.receive",
          traceId: "trace-wechat-receive",
          spanId: "span-wechat-receive",
          startMs: 8_300,
          durationMs: 20_000,
        },
        {
          name: "WechatClient.updates",
          traceId: "trace-wechat-updates",
          spanId: "span-wechat-updates",
          startMs: 8_400,
          durationMs: 19_000,
        },
        {
          name: "WechatClient.request",
          traceId: "trace-wechat-poll",
          spanId: "span-wechat-poll",
          startMs: 8_500,
          durationMs: 18_500,
          attributes: { "t3.trace.long_poll": true },
          exit: { _tag: "Failure", cause: "Poll failed" },
        },
        {
          name: "POST",
          traceId: "trace-wechat-http",
          spanId: "span-wechat-http",
          startMs: 8_600,
          durationMs: 18_000,
          attributes: { "url.path": "/ilink/bot/getupdates" },
        },
        {
          name: "subscribeServerConfig",
          traceId: "trace-config-stream",
          spanId: "span-config-stream",
          startMs: 8_700,
          durationMs: 431_000,
          attributes: {
            "rpc.system.name": "effect_rpc",
            "rpc.method": "subscribeServerConfig",
          },
          status: { code: "2", message: "SocketCloseError: 1006" },
        },
        {
          name: "ws.rpc.orchestration.subscribeThread",
          traceId: "trace-thread-stream",
          spanId: "span-thread-stream",
          startMs: 8_800,
          durationMs: 240_000,
          attributes: {
            "rpc.system": "effect-rpc",
            "rpc.method": "orchestration.subscribeThread",
          },
        },
        {
          name: "EnvironmentRpc.subscribe",
          traceId: "trace-env-stream",
          spanId: "span-env-stream",
          startMs: 8_900,
          durationMs: 600_000,
        },
        {
          name: "ws.rpc.sourceControl.toolsSubscribe",
          traceId: "trace-source-control-tools-stream",
          spanId: "span-source-control-tools-stream",
          startMs: 8_950,
          durationMs: 311_621,
          attributes: {
            "rpc.system.name": "effect_rpc",
            "rpc.method": "sourceControl.toolsSubscribe",
          },
        },
        {
          name: "ws.rpc.server.getStorageCleanupReport",
          traceId: "trace-storage-cleanup-stream",
          spanId: "span-storage-cleanup-stream",
          startMs: 8_960,
          durationMs: 2_293,
          attributes: {
            "rpc.system.name": "effect_rpc",
            "rpc.method": "server.getStorageCleanupReport",
          },
        },
        {
          name: "server.getDatabaseStorage",
          traceId: "trace-database-storage-stream",
          spanId: "span-database-storage-stream",
          startMs: 8_970,
          durationMs: 2_293,
          attributes: {
            "rpc.system": "effect-rpc",
            "rpc.method": "server.getDatabaseStorage",
          },
        },
        {
          name: "ws.rpc.terminal.attach",
          traceId: "trace-terminal-attach-stream",
          spanId: "span-terminal-attach-stream",
          startMs: 8_980,
          durationMs: 5_810,
          attributes: {
            "rpc.system.name": "effect_rpc",
            "rpc.method": "terminal.attach",
          },
        },
        {
          name: "ws.rpc.workflows.counts",
          traceId: "trace-workflows-counts-stream",
          spanId: "span-workflows-counts-stream",
          startMs: 8_990,
          durationMs: 42_000,
          attributes: {
            "rpc.system": "effect-rpc",
            "rpc.method": "workflows.counts",
          },
        },
        {
          name: "McpGateway.restWhenAbandoned",
          traceId: "trace-mcp-rest",
          spanId: "span-mcp-rest",
          startMs: 8_991,
          durationMs: 7_419_048,
        },
        {
          name: "GET",
          traceId: "trace-mcp-sse",
          spanId: "span-mcp-sse",
          startMs: 8_995,
          durationMs: 848_768,
          attributes: {
            "http.route": "/mcp/up/*",
            "http.request.method": "GET",
            "http.response.status_code": 200,
          },
        },
        {
          name: "DeviceHubProxy.proxyWebSocket",
          traceId: "trace-device-hub-ws",
          spanId: "span-device-hub-ws",
          startMs: 8_992,
          durationMs: 95_000,
          attributes: { "t3.trace.long_lived": true },
        },
        {
          name: "speech.runSocket",
          traceId: "trace-speech-ws",
          spanId: "span-speech-ws",
          startMs: 8_994,
          durationMs: 65_000,
        },
      ];
      const diagnostics = aggregateLines([
        ...longLived.map(record),
        record({
          name: "tool.exec",
          traceId: "trace-request",
          spanId: "span-request",
          startMs: 9_000,
          durationMs: 1_500,
        }),
        record({
          name: "WechatClient.request",
          traceId: "trace-wechat-send",
          spanId: "span-wechat-send",
          startMs: 9_100,
          durationMs: 1_400,
        }),
        // Non-streaming RPC and initial subscription setup handlers stay eligible as slow spans.
        record({
          name: "ws.orchestrationV2.subscribeThread",
          traceId: "trace-subscribe-setup",
          spanId: "span-subscribe-setup",
          startMs: 9_200,
          durationMs: 1_300,
        }),
        record({
          name: "POST",
          traceId: "trace-mcp-post",
          spanId: "span-mcp-post",
          startMs: 9_300,
          durationMs: 1_200,
          attributes: {
            "http.route": "/mcp/up/*",
            "http.request.method": "POST",
            "http.response.status_code": 200,
          },
        }),
        record({
          name: "GET",
          traceId: "trace-mcp-get-error",
          spanId: "span-mcp-get-error",
          startMs: 9_400,
          durationMs: 1_100,
          attributes: {
            "http.route": "/mcp/up/*",
            "http.request.method": "GET",
            "http.response.status_code": 500,
          },
        }),
      ]);

      assert.equal(diagnostics.slowSpanCount, 5);
      assert.deepEqual(
        diagnostics.slowestSpans.map((span) => ({ name: span.name, traceId: span.traceId })),
        [
          { name: "tool.exec", traceId: "trace-request" },
          { name: "WechatClient.request", traceId: "trace-wechat-send" },
          { name: "ws.orchestrationV2.subscribeThread", traceId: "trace-subscribe-setup" },
          { name: "POST", traceId: "trace-mcp-post" },
          { name: "GET", traceId: "trace-mcp-get-error" },
        ],
      );
      assert.equal(diagnostics.failureCount, 2);
      assert.deepEqual(
        diagnostics.commonFailures.map((failure) => ({
          name: failure.name,
          cause: failure.cause,
          count: failure.count,
        })),
        [
          { name: "subscribeServerConfig", cause: "SocketCloseError: 1006", count: 1 },
          { name: "WechatClient.request", cause: "Poll failed", count: 1 },
        ],
      );
    }),
  );

  it.effect(
    "excludes SSH bridge WebSocket upgrades, Noise media tunnels, and workflow turn waits while preserving real slow work",
    () =>
      Effect.sync(() => {
        const diagnostics = aggregateLines([
          // Direct SSH bridge WebSocket upgrade (child spans emitted before parents, matching Effect export order).
          record({
            name: "ServerSshEnvironmentManager.ensureBridgeUpstream",
            traceId: "trace-ssh-ws",
            spanId: "span-ssh-ws-handshake",
            parentSpanId: "span-ssh-ws-handle",
            startMs: 1_010,
            durationMs: 4_200,
          }),
          record({
            name: "ServerSshEnvironmentManager.awaitBridgeInvalidation",
            traceId: "trace-ssh-ws",
            spanId: "span-ssh-ws-invalidation",
            parentSpanId: "span-ssh-ws-proxy",
            startMs: 5_210,
            durationMs: 5_775_000,
          }),
          record({
            name: "SshBridgeProxy.proxyWebSocket",
            traceId: "trace-ssh-ws",
            spanId: "span-ssh-ws-proxy",
            parentSpanId: "span-ssh-ws-handle",
            startMs: 5_210,
            durationMs: 5_775_010,
          }),
          record({
            name: "SshBridgeProxy.handle",
            traceId: "trace-ssh-ws",
            spanId: "span-ssh-ws-handle",
            parentSpanId: "span-ssh-ws-http",
            startMs: 1_000,
            durationMs: 5_780_217,
          }),
          record({
            name: "GET",
            traceId: "trace-ssh-ws",
            spanId: "span-ssh-ws-http",
            startMs: 1_000,
            durationMs: 5_780_218,
            attributes: {
              "http.route": "/api/ssh-bridge/*",
              "http.response.status_code": 101,
            },
          }),
          // Sub-threshold SSH bridge WebSocket wrapper should also stay out of fallback slowestSpans.
          record({
            name: "SshBridgeProxy.handle",
            traceId: "trace-ssh-ws-short",
            spanId: "span-ssh-ws-short-handle",
            parentSpanId: "span-ssh-ws-short-http",
            startMs: 2_000,
            durationMs: 500,
          }),
          record({
            name: "GET",
            traceId: "trace-ssh-ws-short",
            spanId: "span-ssh-ws-short-http",
            startMs: 2_000,
            durationMs: 502,
            attributes: {
              "http.route": "/api/ssh-bridge/*",
              "http.response.status_code": 101,
            },
          }),
          // Partial rotated trace where outer 101 GET was rotated out but an established proxyWebSocket child remains.
          record({
            name: "SshBridgeProxy.proxyWebSocket",
            traceId: "trace-ssh-ws-rotated-parent",
            spanId: "span-ssh-ws-rot-proxy",
            parentSpanId: "span-ssh-ws-rot-handle",
            startMs: 3_000,
            durationMs: 120_000,
            attributes: { "t3.trace.long_lived": true },
          }),
          record({
            name: "SshBridgeProxy.handle",
            traceId: "trace-ssh-ws-rotated-parent",
            spanId: "span-ssh-ws-rot-handle",
            parentSpanId: "span-ssh-ws-rot-missing-http",
            startMs: 3_000,
            durationMs: 120_010,
          }),
          // Failed SSH bridge WebSocket dial timeout where outer HTTP 502/503 was rotated out MUST remain visible.
          record({
            name: "SshBridgeProxy.proxyWebSocket",
            traceId: "trace-ssh-ws-timeout",
            spanId: "span-ssh-ws-timeout-proxy",
            parentSpanId: "span-ssh-ws-timeout-handle",
            startMs: 3_500,
            durationMs: 10_005,
          }),
          record({
            name: "SshBridgeProxy.handle",
            traceId: "trace-ssh-ws-timeout",
            spanId: "span-ssh-ws-timeout-handle",
            parentSpanId: "span-ssh-ws-timeout-missing-502",
            startMs: 3_500,
            durationMs: 10_010,
          }),
          // Device Hub upstream timeout after the client upgraded (101) MUST remain visible.
          record({
            name: "DeviceHubProxy.proxyWebSocket",
            traceId: "trace-device-hub-timeout",
            spanId: "span-device-hub-timeout-proxy",
            parentSpanId: "span-device-hub-timeout-http",
            startMs: 3_800,
            durationMs: 10_020,
          }),
          record({
            name: "GET",
            traceId: "trace-device-hub-timeout",
            spanId: "span-device-hub-timeout-http",
            startMs: 3_800,
            durationMs: 10_025,
            attributes: {
              "http.route": "/api/device-hub/*",
              "http.response.status_code": 101,
            },
          }),
          // Partial rotated trace where proxyWebSocket child was rotated out but parent 101 GET remains.
          record({
            name: "SshBridgeProxy.handle",
            traceId: "trace-ssh-ws-rotated-child",
            spanId: "span-ssh-ws-rotc-handle",
            parentSpanId: "span-ssh-ws-rotc-http",
            startMs: 4_000,
            durationMs: 90_000,
          }),
          record({
            name: "GET",
            traceId: "trace-ssh-ws-rotated-child",
            spanId: "span-ssh-ws-rotc-http",
            startMs: 4_000,
            durationMs: 90_005,
            attributes: {
              "http.route": "/api/ssh-bridge/*",
              "http.response.status_code": 101,
            },
          }),
          // Non-upgrade HTTP traffic through SshBridgeProxy.handle remains eligible as a slow span.
          record({
            name: "SshBridgeProxy.proxyHttp",
            traceId: "trace-ssh-http",
            spanId: "span-ssh-http-proxy",
            parentSpanId: "span-ssh-http-handle",
            startMs: 5_005,
            durationMs: 3_190,
          }),
          record({
            name: "SshBridgeProxy.handle",
            traceId: "trace-ssh-http",
            spanId: "span-ssh-http-handle",
            parentSpanId: "span-ssh-http-req",
            startMs: 5_000,
            durationMs: 3_200,
          }),
          record({
            name: "POST",
            traceId: "trace-ssh-http",
            spanId: "span-ssh-http-req",
            startMs: 5_000,
            durationMs: 3_210,
            attributes: {
              "http.route": "/api/ssh-bridge/*",
              "http.response.status_code": 200,
            },
          }),
          // Standalone HTTP SshBridgeProxy.handle (without 101 parent or proxyWebSocket child) stays visible.
          record({
            name: "SshBridgeProxy.proxyHttp",
            traceId: "trace-ssh-http-handle-only",
            spanId: "span-ssh-http-only-proxy",
            parentSpanId: "span-ssh-http-only-handle",
            startMs: 5_505,
            durationMs: 2_490,
          }),
          record({
            name: "SshBridgeProxy.handle",
            traceId: "trace-ssh-http-handle-only",
            spanId: "span-ssh-http-only-handle",
            startMs: 5_500,
            durationMs: 2_500,
          }),
          // E2EE Noise media tunnel wrapper and established browser Noise WebSocket are excluded,
          // while genuine slow work and ordinary HTTP browser Noise requests stay visible.
          record({
            name: "ServerSecretStore.get",
            traceId: "trace-noise-media",
            spanId: "span-noise-secret",
            parentSpanId: "span-noise-serve",
            startMs: 6_100,
            durationMs: 1_500,
          }),
          record({
            name: "connectNoise.browserMedia",
            traceId: "trace-noise-media",
            spanId: "span-noise-browser-ws",
            parentSpanId: "span-noise-serve",
            startMs: 6_050,
            durationMs: 120_000,
            attributes: { "t3.trace.long_lived": true },
          }),
          record({
            name: "connectNoise.serveMedia",
            traceId: "trace-noise-media",
            spanId: "span-noise-serve",
            parentSpanId: "span-noise-http",
            startMs: 6_000,
            durationMs: 322_500,
          }),
          record({
            name: "GET",
            traceId: "trace-noise-media",
            spanId: "span-noise-http",
            startMs: 6_000,
            durationMs: 322_800,
            attributes: {
              "http.route": "/api/connect/e2ee/v1",
              "http.response.status_code": 101,
            },
          }),
          record({
            name: "connectNoise.browserMedia",
            traceId: "trace-noise-browser-http",
            spanId: "span-noise-browser-http",
            parentSpanId: "span-noise-browser-http-serve",
            startMs: 6_500,
            durationMs: 3_600,
          }),
          record({
            name: "connectNoise.serveMedia",
            traceId: "trace-noise-browser-http",
            spanId: "span-noise-browser-http-serve",
            parentSpanId: "span-noise-browser-http-outer",
            startMs: 6_500,
            durationMs: 3_620,
          }),
          record({
            name: "GET",
            traceId: "trace-noise-browser-http",
            spanId: "span-noise-browser-http-outer",
            startMs: 6_500,
            durationMs: 3_630,
            attributes: {
              "http.route": "/api/connect/e2ee/v1",
              "http.response.status_code": 101,
            },
          }),
          // Noise peer MCP long-poll browserMedia wrapper (annotated t3.trace.long_poll) is excluded,
          // while an unmarked Noise peer MCP read browserMedia wrapper stays visible.
          record({
            name: "connectNoise.browserMedia",
            traceId: "trace-noise-peer-wait",
            spanId: "span-noise-peer-wait-media",
            parentSpanId: "span-noise-peer-wait-serve",
            startMs: 6_600,
            durationMs: 45_000,
            attributes: { "t3.trace.long_poll": true },
          }),
          record({
            name: "connectNoise.serveMedia",
            traceId: "trace-noise-peer-wait",
            spanId: "span-noise-peer-wait-serve",
            parentSpanId: "span-noise-peer-wait-outer",
            startMs: 6_600,
            durationMs: 45_020,
          }),
          record({
            name: "GET",
            traceId: "trace-noise-peer-wait",
            spanId: "span-noise-peer-wait-outer",
            startMs: 6_600,
            durationMs: 45_030,
            attributes: {
              "http.route": "/api/connect/e2ee/v1",
              "http.response.status_code": 101,
            },
          }),
          // Local workflow agent settle chain is excluded, while a genuinely slow inner read stays visible.
          record({
            name: "ThreadManagementService.waitForThread",
            traceId: "trace-wf-local",
            spanId: "span-wf-local-wait",
            parentSpanId: "span-wf-local-result",
            startMs: 10_000,
            durationMs: 600_000,
          }),
          record({
            name: "ThreadManagementService.getThreadRecords",
            traceId: "trace-wf-local",
            spanId: "span-wf-local-read",
            parentSpanId: "span-wf-local-result",
            startMs: 610_000,
            durationMs: 2_100,
          }),
          record({
            name: "WorkflowAgentThreads.result",
            traceId: "trace-wf-local",
            spanId: "span-wf-local-result",
            parentSpanId: "span-wf-local-settle",
            startMs: 10_000,
            durationMs: 1_814_400,
          }),
          record({
            name: "workflow.agent.settle",
            traceId: "trace-wf-local",
            spanId: "span-wf-local-settle",
            startMs: 10_000,
            durationMs: 1_814_400,
          }),
          // Linked-environment workflow agent settle chain and its t3_thread_wait long-poll MCP
          // calls are excluded, while a slow t3_thread_read or session open remains visible.
          record({
            name: "POST",
            traceId: "trace-wf-linked",
            spanId: "span-wf-linked-wait-http",
            parentSpanId: "span-wf-linked-wait-call",
            startMs: 20_100,
            durationMs: 45_000,
            attributes: {
              "url.path": "/mcp",
              "t3.trace.long_poll": true,
            },
          }),
          record({
            name: "PeerMcpClient.call",
            traceId: "trace-wf-linked",
            spanId: "span-wf-linked-wait-call",
            parentSpanId: "span-wf-linked-result",
            startMs: 20_100,
            durationMs: 45_010,
            attributes: { "t3.trace.long_poll": true },
          }),
          record({
            name: "POST",
            traceId: "trace-wf-linked",
            spanId: "span-wf-linked-read-http",
            parentSpanId: "span-wf-linked-read-call",
            startMs: 65_200,
            durationMs: 2_790,
            attributes: { "url.path": "/mcp" },
          }),
          record({
            name: "PeerMcpClient.call",
            traceId: "trace-wf-linked",
            spanId: "span-wf-linked-read-call",
            parentSpanId: "span-wf-linked-result",
            startMs: 65_200,
            durationMs: 2_800,
          }),
          record({
            name: "WorkflowAgentLinks.owed",
            traceId: "trace-wf-linked",
            spanId: "span-wf-linked-owed",
            parentSpanId: "span-wf-linked-result",
            startMs: 20_000,
            durationMs: 180_000,
          }),
          record({
            name: "WorkflowAgentLinks.result",
            traceId: "trace-wf-linked",
            spanId: "span-wf-linked-result",
            parentSpanId: "span-wf-linked-threads",
            startMs: 20_000,
            durationMs: 420_000,
          }),
          record({
            name: "WorkflowAgentThreads.result",
            traceId: "trace-wf-linked",
            spanId: "span-wf-linked-threads",
            parentSpanId: "span-wf-linked-settle",
            startMs: 20_000,
            durationMs: 420_010,
          }),
          record({
            name: "workflow.agent.settle",
            traceId: "trace-wf-linked",
            spanId: "span-wf-linked-settle",
            startMs: 20_000,
            durationMs: 420_020,
          }),
          // Pre-created worktree residency waits up to 5 minutes, while slow git prep inside stays visible.
          record({
            name: "fetchWorktreeBaseCommit",
            traceId: "trace-worktree-ahead",
            spanId: "span-worktree-ahead-fetch",
            parentSpanId: "span-worktree-ahead-root",
            startMs: 30_000,
            durationMs: 2_300,
          }),
          record({
            name: "createWorktreeAhead",
            traceId: "trace-worktree-ahead",
            spanId: "span-worktree-ahead-root",
            startMs: 30_000,
            durationMs: 105_000,
          }),
        ]);

        assert.equal(diagnostics.slowSpanCount, 10);
        assert.deepEqual(
          diagnostics.slowestSpans.map((span) => ({
            name: span.name,
            traceId: span.traceId,
            durationMs: span.durationMs,
          })),
          [
            {
              name: "DeviceHubProxy.proxyWebSocket",
              traceId: "trace-device-hub-timeout",
              durationMs: 10_020,
            },
            {
              name: "SshBridgeProxy.handle",
              traceId: "trace-ssh-ws-timeout",
              durationMs: 10_010,
            },
            {
              name: "ServerSshEnvironmentManager.ensureBridgeUpstream",
              traceId: "trace-ssh-ws",
              durationMs: 4_200,
            },
            {
              name: "connectNoise.browserMedia",
              traceId: "trace-noise-browser-http",
              durationMs: 3_600,
            },
            {
              name: "POST",
              traceId: "trace-ssh-http",
              durationMs: 3_210,
            },
            {
              name: "PeerMcpClient.call",
              traceId: "trace-wf-linked",
              durationMs: 2_800,
            },
            {
              name: "SshBridgeProxy.handle",
              traceId: "trace-ssh-http-handle-only",
              durationMs: 2_500,
            },
            {
              name: "fetchWorktreeBaseCommit",
              traceId: "trace-worktree-ahead",
              durationMs: 2_300,
            },
            {
              name: "ThreadManagementService.getThreadRecords",
              traceId: "trace-wf-local",
              durationMs: 2_100,
            },
            {
              name: "ServerSecretStore.get",
              traceId: "trace-noise-media",
              durationMs: 1_500,
            },
          ],
        );
      }),
  );

  it.effect(
    "excludes receiving-side MCP t3_thread_wait spans and their POST /mcp parent while keeping slow t3_thread_read and auth visible",
    () =>
      Effect.sync(() => {
        const diagnostics = aggregateLines([
          // Receiving server trace for t3_thread_wait sharing traceparent with caller's long-poll POST.
          record({
            name: "McpHttpServer.authenticateRequest",
            traceId: "trace-mcp-recv-wait",
            spanId: "span-recv-wait-auth",
            parentSpanId: "span-recv-wait-post",
            startMs: 1_000,
            durationMs: 2_200,
          }),
          record({
            name: "OrchestratorMcpService.waitForThread",
            traceId: "trace-mcp-recv-wait",
            spanId: "span-recv-wait-svc",
            parentSpanId: "span-recv-wait-tool",
            startMs: 3_200,
            durationMs: 44_900,
          }),
          record({
            name: "mcp.tool.t3_thread_wait",
            traceId: "trace-mcp-recv-wait",
            spanId: "span-recv-wait-tool",
            parentSpanId: "span-recv-wait-call",
            startMs: 3_200,
            durationMs: 44_910,
            attributes: {
              "rpc.system": "mcp",
              "rpc.method": "tools/call",
              "mcp.tool.name": "t3_thread_wait",
            },
          }),
          record({
            name: "tools/call t3_thread_wait",
            traceId: "trace-mcp-recv-wait",
            spanId: "span-recv-wait-call",
            parentSpanId: "span-recv-wait-post",
            startMs: 3_200,
            durationMs: 44_920,
            attributes: {
              "mcp.method.name": "tools/call",
              "gen_ai.tool.name": "t3_thread_wait",
            },
          }),
          record({
            name: "POST",
            traceId: "trace-mcp-recv-wait",
            spanId: "span-recv-wait-post",
            parentSpanId: "span-caller-client-post",
            startMs: 1_000,
            durationMs: 47_130,
            attributes: {
              "http.route": "/mcp",
              "url.path": "/mcp",
              "http.response.status_code": 200,
            },
          }),
          record({
            name: "POST",
            traceId: "trace-mcp-recv-wait",
            spanId: "span-caller-client-post",
            startMs: 990,
            durationMs: 47_150,
            attributes: {
              "url.path": "/mcp",
              "t3.trace.long_poll": true,
            },
          }),
          // Reversed parent-before-child ordering for a receiving-side t3_thread_wait still excludes POST /mcp.
          record({
            name: "POST",
            traceId: "trace-mcp-recv-wait-reversed",
            spanId: "span-recv-rev-post",
            startMs: 60_000,
            durationMs: 45_020,
            attributes: {
              "http.route": "/mcp",
              "url.path": "/mcp",
              "http.response.status_code": 200,
            },
          }),
          record({
            name: "tools/call t3_thread_wait",
            traceId: "trace-mcp-recv-wait-reversed",
            spanId: "span-recv-rev-call",
            parentSpanId: "span-recv-rev-post",
            startMs: 60_010,
            durationMs: 45_005,
          }),
          record({
            name: "mcp.tool.t3_thread_wait",
            traceId: "trace-mcp-recv-wait-reversed",
            spanId: "span-recv-rev-tool",
            parentSpanId: "span-recv-rev-call",
            startMs: 60_010,
            durationMs: 45_000,
          }),
          // MCP request with `_meta.traceparent`: tools/call runs under the caller's traceId and
          // links the receiving server's POST /mcp span (which has its own traceId) via `links`.
          record({
            name: "mcp.tool.t3_thread_wait",
            traceId: "trace-meta-caller-1",
            spanId: "span-meta-tool-1",
            parentSpanId: "span-meta-call-1",
            startMs: 80_010,
            durationMs: 45_000,
          }),
          record({
            name: "tools/call t3_thread_wait",
            traceId: "trace-meta-caller-1",
            spanId: "span-meta-call-1",
            parentSpanId: "span-meta-remote-parent-1",
            startMs: 80_005,
            durationMs: 45_010,
            links: [
              {
                traceId: "trace-meta-http-1",
                spanId: "span-meta-post-1",
                attributes: {},
              },
            ],
          }),
          record({
            name: "POST",
            traceId: "trace-meta-http-1",
            spanId: "span-meta-post-1",
            startMs: 80_000,
            durationMs: 45_020,
            attributes: {
              "http.route": "/mcp",
              "url.path": "/mcp",
              "http.response.status_code": 200,
            },
          }),
          // Reversed ordering for `_meta.traceparent` span link (POST arrives before tools/call).
          record({
            name: "POST",
            traceId: "trace-meta-http-2",
            spanId: "span-meta-post-2",
            startMs: 90_000,
            durationMs: 45_025,
            attributes: {
              "http.route": "/mcp",
              "url.path": "/mcp",
              "http.response.status_code": 200,
            },
          }),
          record({
            name: "tools/call t3_thread_wait",
            traceId: "trace-meta-caller-2",
            spanId: "span-meta-call-2",
            parentSpanId: "span-meta-remote-parent-2",
            startMs: 90_005,
            durationMs: 45_010,
            links: [
              {
                traceId: "trace-meta-http-2",
                spanId: "span-meta-post-2",
                attributes: {},
              },
            ],
          }),
          // Forwarded thread waits and remote monitoring wrappers are excluded while forwarded reads stay visible.
          record({
            name: "PeerForwarding.forward",
            traceId: "trace-forward-wait",
            spanId: "span-forward-wait",
            parentSpanId: "span-follow-once",
            startMs: 100_005,
            durationMs: 44_905,
            attributes: { "t3.trace.long_poll": true },
          }),
          record({
            name: "RemoteDelegation.followOnce",
            traceId: "trace-forward-wait",
            spanId: "span-follow-once",
            startMs: 100_000,
            durationMs: 44_920,
          }),
          record({
            name: "mcp.notifyWhenLaunchEnds",
            traceId: "trace-notify-launch",
            spanId: "span-notify-launch",
            startMs: 110_000,
            durationMs: 120_000,
          }),
          record({
            name: "LaunchNotices.deliver",
            traceId: "trace-notify-launch",
            spanId: "span-notice-deliver",
            startMs: 110_000,
            durationMs: 120_000,
          }),
          record({
            name: "LaunchNotices.awaitEnd",
            traceId: "trace-notify-launch",
            spanId: "span-notice-await-end",
            startMs: 110_000,
            durationMs: 120_000,
          }),
          record({
            name: "PeerForwarding.forward",
            traceId: "trace-forward-read",
            spanId: "span-forward-read",
            startMs: 115_000,
            durationMs: 2_400,
          }),
          // Equally slow receiving-side t3_thread_read (same-trace) MUST remain visible.
          record({
            name: "mcp.tool.t3_thread_read",
            traceId: "trace-mcp-recv-read",
            spanId: "span-recv-read-tool",
            parentSpanId: "span-recv-read-call",
            startMs: 120_010,
            durationMs: 2_580,
            attributes: {
              "rpc.system": "mcp",
              "rpc.method": "tools/call",
              "mcp.tool.name": "t3_thread_read",
            },
          }),
          record({
            name: "tools/call t3_thread_read",
            traceId: "trace-mcp-recv-read",
            spanId: "span-recv-read-call",
            parentSpanId: "span-recv-read-post",
            startMs: 120_005,
            durationMs: 2_590,
          }),
          record({
            name: "POST",
            traceId: "trace-mcp-recv-read",
            spanId: "span-recv-read-post",
            startMs: 120_000,
            durationMs: 2_600,
            attributes: {
              "http.route": "/mcp",
              "url.path": "/mcp",
              "http.response.status_code": 200,
            },
          }),
          // Cross-trace receiving-side t3_thread_read with `_meta.traceparent` span link MUST also remain visible.
          record({
            name: "mcp.tool.t3_thread_read",
            traceId: "trace-meta-read-caller",
            spanId: "span-meta-read-tool",
            parentSpanId: "span-meta-read-call",
            startMs: 130_010,
            durationMs: 2_480,
            attributes: {
              "rpc.system": "mcp",
              "rpc.method": "tools/call",
              "mcp.tool.name": "t3_thread_read",
            },
          }),
          record({
            name: "tools/call t3_thread_read",
            traceId: "trace-meta-read-caller",
            spanId: "span-meta-read-call",
            parentSpanId: "span-meta-read-remote-parent",
            startMs: 130_005,
            durationMs: 2_490,
            links: [
              {
                traceId: "trace-meta-read-http",
                spanId: "span-meta-read-post",
                attributes: {},
              },
            ],
          }),
          record({
            name: "POST",
            traceId: "trace-meta-read-http",
            spanId: "span-meta-read-post",
            startMs: 130_000,
            durationMs: 2_500,
            attributes: {
              "http.route": "/mcp",
              "url.path": "/mcp",
              "http.response.status_code": 200,
            },
          }),
        ]);

        assert.equal(diagnostics.slowSpanCount, 5);
        assert.deepEqual(
          diagnostics.slowestSpans.map((span) => ({
            name: span.name,
            traceId: span.traceId,
            durationMs: span.durationMs,
          })),
          [
            {
              name: "POST",
              traceId: "trace-mcp-recv-read",
              durationMs: 2_600,
            },
            {
              name: "POST",
              traceId: "trace-meta-read-http",
              durationMs: 2_500,
            },
            {
              name: "tools/call t3_thread_read",
              traceId: "trace-meta-read-caller",
              durationMs: 2_490,
            },
            {
              name: "PeerForwarding.forward",
              traceId: "trace-forward-read",
              durationMs: 2_400,
            },
            {
              name: "McpHttpServer.authenticateRequest",
              traceId: "trace-mcp-recv-wait",
              durationMs: 2_200,
            },
          ],
        );
        // Indirect `deferred-proxy` `tools/call tool_call` wrapping `t3_thread_wait` (across all 6
        // arrival permutations, both parentSpanId and cross-trace `_meta.traceparent` links) is excluded,
        // while indirect `t3_thread_read` stays visible.
        const indirectReadDiagnostics = aggregateLines([
          record({
            name: "mcp.tool.t3_thread_read",
            traceId: "trace-indirect-read",
            spanId: "span-indirect-read-tool",
            parentSpanId: "span-indirect-read-proxy",
            startMs: 1_010,
            durationMs: 2_480,
          }),
          record({
            name: "tools/call tool_call",
            traceId: "trace-indirect-read",
            spanId: "span-indirect-read-proxy",
            parentSpanId: "span-indirect-read-post",
            startMs: 1_005,
            durationMs: 2_490,
          }),
          record({
            name: "POST",
            traceId: "trace-indirect-read",
            spanId: "span-indirect-read-post",
            startMs: 1_000,
            durationMs: 2_500,
            attributes: {
              "http.route": "/mcp",
              "url.path": "/mcp",
              "http.response.status_code": 200,
            },
          }),
        ]);
        assert.equal(indirectReadDiagnostics.slowSpanCount, 1);
        assert.deepEqual(
          indirectReadDiagnostics.slowestSpans.map((span) => ({
            name: span.name,
            traceId: span.traceId,
            durationMs: span.durationMs,
          })),
          [{ name: "POST", traceId: "trace-indirect-read", durationMs: 2_500 }],
        );

        for (const useCrossTraceLink of [false, true]) {
          for (const interrupted of [false, true]) {
            const toolTraceId = useCrossTraceLink ? "trace-ind-caller" : "trace-ind-same";
            const httpTraceId = useCrossTraceLink ? "trace-ind-http" : "trace-ind-same";
            const exit = interrupted
              ? ({ _tag: "Interrupted", cause: "Interrupted" } as const)
              : undefined;
            const innerTool = record({
              name: "mcp.tool.t3_thread_wait",
              traceId: toolTraceId,
              spanId: "span-ind-tool",
              parentSpanId: "span-ind-call",
              startMs: 2_010,
              durationMs: interrupted ? 1_105 : 45_000,
              ...(exit ? { exit } : {}),
            });
            const proxyCall = record({
              name: "tools/call tool_call",
              traceId: toolTraceId,
              spanId: "span-ind-call",
              parentSpanId: useCrossTraceLink ? "span-ind-remote" : "span-ind-post",
              startMs: 2_005,
              durationMs: interrupted ? 1_110 : 45_010,
              ...(exit ? { exit } : {}),
              ...(useCrossTraceLink
                ? { links: [{ traceId: httpTraceId, spanId: "span-ind-post", attributes: {} }] }
                : {}),
            });
            const httpPost = record({
              name: "POST",
              traceId: httpTraceId,
              spanId: "span-ind-post",
              startMs: 2_000,
              durationMs: interrupted ? 1_117 : 45_020,
              attributes: {
                "http.route": "/mcp",
                "url.path": "/mcp",
                "http.response.status_code": 200,
              },
            });
            for (const lines of [
              [innerTool, proxyCall, httpPost],
              [innerTool, httpPost, proxyCall],
              [proxyCall, innerTool, httpPost],
              [proxyCall, httpPost, innerTool],
              [httpPost, innerTool, proxyCall],
              [httpPost, proxyCall, innerTool],
            ]) {
              const indirectWaitDiagnostics = aggregateLines(lines);
              assert.equal(indirectWaitDiagnostics.slowSpanCount, 0);
              assert.deepEqual(indirectWaitDiagnostics.slowestSpans, []);
            }
          }
        }

        // Cancelled indirect `t3_thread_read` whose HTTP POST still returns 200 after >1s stays visible.
        const cancelledIndirectReadDiagnostics = aggregateLines([
          record({
            name: "mcp.tool.t3_thread_read",
            traceId: "trace-ind-cancel-read",
            spanId: "span-ind-cancel-read-tool",
            parentSpanId: "span-ind-cancel-read-call",
            startMs: 3_010,
            durationMs: 1_105,
            exit: { _tag: "Interrupted", cause: "Interrupted" },
          }),
          record({
            name: "tools/call tool_call",
            traceId: "trace-ind-cancel-read",
            spanId: "span-ind-cancel-read-call",
            parentSpanId: "span-ind-cancel-read-post",
            startMs: 3_005,
            durationMs: 1_110,
            exit: { _tag: "Interrupted", cause: "Interrupted" },
          }),
          record({
            name: "POST",
            traceId: "trace-ind-cancel-read",
            spanId: "span-ind-cancel-read-post",
            startMs: 3_000,
            durationMs: 1_117,
            attributes: {
              "http.route": "/mcp",
              "url.path": "/mcp",
              "http.response.status_code": 200,
            },
          }),
        ]);
        assert.equal(cancelledIndirectReadDiagnostics.slowSpanCount, 1);
        assert.deepEqual(
          cancelledIndirectReadDiagnostics.slowestSpans.map((span) => ({
            name: span.name,
            traceId: span.traceId,
            durationMs: span.durationMs,
          })),
          [{ name: "POST", traceId: "trace-ind-cancel-read", durationMs: 1_117 }],
        );

        // SSH-bridged `/api/ssh-bridge/<id>/mcp` relayed t3_thread_wait is excluded on the relay
        // server, while slow SSH wakeup, ordinary relayed reads, and 502 failures stay visible.
        const sshRelayDiagnostics = aggregateLines([
          record({
            name: "ServerSshEnvironmentManager.ensureBridgeUpstream",
            traceId: "trace-ssh-relay-wait",
            spanId: "span-relay-wakeup",
            parentSpanId: "span-relay-handle",
            startMs: 1_005,
            durationMs: 4_200,
          }),
          record({
            name: "POST",
            traceId: "trace-ssh-relay-wait",
            spanId: "span-relay-upstream",
            parentSpanId: "span-relay-proxy",
            startMs: 5_210,
            durationMs: 45_000,
            attributes: {
              "url.path": "/mcp",
              "t3.trace.long_poll": true,
            },
          }),
          record({
            name: "SshBridgeProxy.proxyHttp",
            traceId: "trace-ssh-relay-wait",
            spanId: "span-relay-proxy",
            parentSpanId: "span-relay-handle",
            startMs: 5_205,
            durationMs: 45_010,
            attributes: { "t3.trace.long_poll": true },
          }),
          record({
            name: "SshBridgeProxy.handle",
            traceId: "trace-ssh-relay-wait",
            spanId: "span-relay-handle",
            parentSpanId: "span-relay-outer",
            startMs: 1_000,
            durationMs: 49_220,
            attributes: { "t3.trace.long_poll": true },
          }),
          record({
            name: "POST",
            traceId: "trace-ssh-relay-wait",
            spanId: "span-relay-outer",
            startMs: 1_000,
            durationMs: 49_230,
            attributes: {
              "http.route": "/api/ssh-bridge/*",
              "url.path": "/api/ssh-bridge/bridge-1/mcp",
              "http.response.status_code": 200,
            },
          }),
          // Relayed t3_thread_read remains visible.
          record({
            name: "SshBridgeProxy.proxyHttp",
            traceId: "trace-ssh-relay-read",
            spanId: "span-relay-read-proxy",
            parentSpanId: "span-relay-read-handle",
            startMs: 60_010,
            durationMs: 2_980,
          }),
          record({
            name: "SshBridgeProxy.handle",
            traceId: "trace-ssh-relay-read",
            spanId: "span-relay-read-handle",
            parentSpanId: "span-relay-read-outer",
            startMs: 60_005,
            durationMs: 2_990,
          }),
          record({
            name: "POST",
            traceId: "trace-ssh-relay-read",
            spanId: "span-relay-read-outer",
            startMs: 60_000,
            durationMs: 3_000,
            attributes: {
              "http.route": "/api/ssh-bridge/*",
              "url.path": "/api/ssh-bridge/bridge-1/mcp",
              "http.response.status_code": 200,
            },
          }),
          // Relayed t3_thread_wait that failed with 502 stays unmarked and visible.
          record({
            name: "SshBridgeProxy.proxyHttp",
            traceId: "trace-ssh-relay-502",
            spanId: "span-relay-502-proxy",
            parentSpanId: "span-relay-502-handle",
            startMs: 70_010,
            durationMs: 9_980,
          }),
          record({
            name: "SshBridgeProxy.handle",
            traceId: "trace-ssh-relay-502",
            spanId: "span-relay-502-handle",
            parentSpanId: "span-relay-502-outer",
            startMs: 70_005,
            durationMs: 9_990,
          }),
          record({
            name: "POST",
            traceId: "trace-ssh-relay-502",
            spanId: "span-relay-502-outer",
            startMs: 70_000,
            durationMs: 10_000,
            attributes: {
              "http.route": "/api/ssh-bridge/*",
              "url.path": "/api/ssh-bridge/bridge-1/mcp",
              "http.response.status_code": 502,
            },
          }),
        ]);
        assert.equal(sshRelayDiagnostics.slowSpanCount, 3);
        assert.deepEqual(
          sshRelayDiagnostics.slowestSpans.map((span) => ({
            name: span.name,
            traceId: span.traceId,
            durationMs: span.durationMs,
          })),
          [
            { name: "POST", traceId: "trace-ssh-relay-502", durationMs: 10_000 },
            {
              name: "ServerSshEnvironmentManager.ensureBridgeUpstream",
              traceId: "trace-ssh-relay-wait",
              durationMs: 4_200,
            },
            { name: "POST", traceId: "trace-ssh-relay-read", durationMs: 3_000 },
          ],
        );
      }),
  );

  it.effect(
    "excludes legacy SSH bridge WebSocket traces identically across all six span arrival permutations",
    () =>
      Effect.sync(() => {
        for (const durationMs of [900, 45_000]) {
          const proxy = record({
            name: "SshBridgeProxy.proxyWebSocket",
            traceId: `trace-perm-${durationMs}`,
            spanId: "span-perm-proxy",
            parentSpanId: "span-perm-handle",
            startMs: 1_000,
            durationMs,
          });
          const handle = record({
            name: "SshBridgeProxy.handle",
            traceId: `trace-perm-${durationMs}`,
            spanId: "span-perm-handle",
            parentSpanId: "span-perm-get",
            startMs: 1_000,
            durationMs: durationMs + 5,
          });
          const get = record({
            name: "GET",
            traceId: `trace-perm-${durationMs}`,
            spanId: "span-perm-get",
            startMs: 1_000,
            durationMs: durationMs + 10,
            attributes: {
              "http.route": "/api/ssh-bridge/*",
              "http.response.status_code": 101,
            },
          });
          const permutations = [
            [proxy, handle, get],
            [proxy, get, handle],
            [handle, proxy, get],
            [handle, get, proxy],
            [get, proxy, handle],
            [get, handle, proxy],
          ] as const;

          for (const lines of permutations) {
            const diagnostics = aggregateLines(lines);
            assert.equal(diagnostics.slowSpanCount, 0);
            assert.deepEqual(diagnostics.slowestSpans, []);
          }
        }
      }),
  );

  it.effect(
    "does not let short sub-threshold WebSocket wrappers evict genuine fallback slow spans at the 49/50/51 and 99/100/101 boundaries",
    () =>
      Effect.sync(() => {
        for (const connectionCount of [49, 50, 51, 99, 100, 101]) {
          const lines: Array<string> = [
            record({
              name: "sqlite",
              traceId: `trace-real-query-${connectionCount}`,
              spanId: "span-real-query",
              startMs: 1_000,
              durationMs: 700,
            }),
            record({
              name: "SshBridgeProxy.handle",
              traceId: `trace-real-http-${connectionCount}`,
              spanId: "span-real-http-handle",
              startMs: 1_800,
              durationMs: 850,
            }),
          ];
          for (let index = 0; index < connectionCount; index += 1) {
            const traceId = `trace-short-ws-${connectionCount}-${index}`;
            const startMs = 10_000 + index * 1_000;
            // Complete legacy trace: proxyWebSocket (900ms) -> handle (901ms) -> GET 101 (902ms).
            lines.push(
              record({
                name: "SshBridgeProxy.proxyWebSocket",
                traceId,
                spanId: `span-proxy-${index}`,
                parentSpanId: `span-handle-${index}`,
                startMs,
                durationMs: 900,
              }),
              record({
                name: "SshBridgeProxy.handle",
                traceId,
                spanId: `span-handle-${index}`,
                parentSpanId: `span-get-${index}`,
                startMs,
                durationMs: 901,
              }),
              record({
                name: "GET",
                traceId,
                spanId: `span-get-${index}`,
                startMs,
                durationMs: 902,
                attributes: {
                  "http.route": "/api/ssh-bridge/*",
                  "http.response.status_code": 101,
                },
              }),
            );
          }

          const diagnostics = aggregateLines(lines);
          assert.equal(diagnostics.slowSpanCount, 0);
          assert.deepEqual(
            diagnostics.slowestSpans.map((span) => ({
              name: span.name,
              traceId: span.traceId,
              durationMs: span.durationMs,
            })),
            [
              {
                name: "SshBridgeProxy.handle",
                traceId: `trace-real-http-${connectionCount}`,
                durationMs: 850,
              },
              {
                name: "sqlite",
                traceId: `trace-real-query-${connectionCount}`,
                durationMs: 700,
              },
            ],
          );
        }

        // Reversed parent-before-child legacy traces also preserve genuine HTTP handlers.
        const reversedLines: Array<string> = [
          record({
            name: "SshBridgeProxy.handle",
            traceId: "trace-rev-http",
            spanId: "span-rev-http",
            startMs: 1_000,
            durationMs: 850,
          }),
          record({
            name: "sqlite",
            traceId: "trace-rev-query",
            spanId: "span-rev-query",
            startMs: 1_900,
            durationMs: 700,
          }),
        ];
        for (let index = 0; index < 51; index += 1) {
          const traceId = `trace-rev-ws-${index}`;
          const startMs = 10_000 + index * 1_000;
          reversedLines.push(
            record({
              name: "GET",
              traceId,
              spanId: `span-rev-get-${index}`,
              startMs,
              durationMs: 902,
              attributes: {
                "http.route": "/api/ssh-bridge/*",
                "http.response.status_code": 101,
              },
            }),
            record({
              name: "SshBridgeProxy.handle",
              traceId,
              spanId: `span-rev-handle-${index}`,
              parentSpanId: `span-rev-get-${index}`,
              startMs,
              durationMs: 901,
            }),
            record({
              name: "SshBridgeProxy.proxyWebSocket",
              traceId,
              spanId: `span-rev-proxy-${index}`,
              parentSpanId: `span-rev-handle-${index}`,
              startMs,
              durationMs: 900,
            }),
          );
        }
        const reversedDiagnostics = aggregateLines(reversedLines);
        assert.equal(reversedDiagnostics.slowSpanCount, 0);
        assert.deepEqual(
          reversedDiagnostics.slowestSpans.map((span) => ({
            name: span.name,
            traceId: span.traceId,
            durationMs: span.durationMs,
          })),
          [
            {
              name: "SshBridgeProxy.handle",
              traceId: "trace-rev-http",
              durationMs: 850,
            },
            {
              name: "sqlite",
              traceId: "trace-rev-query",
              durationMs: 700,
            },
          ],
        );

        // Mixed-duration legacy traces crossing the 1,000 ms slow threshold (900 ms proxyWebSocket,
        // 999 / 1,000 / 1,001 ms handle, 1,001 / 1,002 ms GET 101) in both export orders must not
        // evict genuine sub-threshold HTTP handlers at 99 / 100 / 101 connections.
        for (const handleDurationMs of [999, 1_000, 1_001]) {
          for (const parentFirst of [false, true]) {
            for (const connectionCount of [99, 100, 101]) {
              const mixedLines: Array<string> = [
                record({
                  name: "SshBridgeProxy.handle",
                  traceId: `trace-mixed-http-${handleDurationMs}-${parentFirst}-${connectionCount}`,
                  spanId: "span-mixed-http",
                  startMs: 1_000,
                  durationMs: 850,
                }),
                record({
                  name: "sqlite",
                  traceId: `trace-mixed-query-${handleDurationMs}-${parentFirst}-${connectionCount}`,
                  spanId: "span-mixed-query",
                  startMs: 1_900,
                  durationMs: 700,
                }),
              ];
              for (let index = 0; index < connectionCount; index += 1) {
                const traceId = `trace-mixed-ws-${handleDurationMs}-${parentFirst}-${connectionCount}-${index}`;
                const startMs = 10_000 + index * 2_000;
                const proxyLine = record({
                  name: "SshBridgeProxy.proxyWebSocket",
                  traceId,
                  spanId: `span-m-proxy-${index}`,
                  parentSpanId: `span-m-handle-${index}`,
                  startMs,
                  durationMs: 900,
                });
                const handleLine = record({
                  name: "SshBridgeProxy.handle",
                  traceId,
                  spanId: `span-m-handle-${index}`,
                  parentSpanId: `span-m-get-${index}`,
                  startMs,
                  durationMs: handleDurationMs,
                });
                const getLine = record({
                  name: "GET",
                  traceId,
                  spanId: `span-m-get-${index}`,
                  startMs,
                  durationMs: handleDurationMs + 1,
                  attributes: {
                    "http.route": "/api/ssh-bridge/*",
                    "http.response.status_code": 101,
                  },
                });
                mixedLines.push(
                  ...(parentFirst
                    ? [getLine, handleLine, proxyLine]
                    : [proxyLine, handleLine, getLine]),
                );
              }
              const mixedDiagnostics = aggregateLines(mixedLines);
              assert.equal(mixedDiagnostics.slowSpanCount, 0);
              assert.deepEqual(
                mixedDiagnostics.slowestSpans.map((span) => ({
                  name: span.name,
                  traceId: span.traceId,
                  durationMs: span.durationMs,
                })),
                [
                  {
                    name: "SshBridgeProxy.handle",
                    traceId: `trace-mixed-http-${handleDurationMs}-${parentFirst}-${connectionCount}`,
                    durationMs: 850,
                  },
                  {
                    name: "sqlite",
                    traceId: `trace-mixed-query-${handleDurationMs}-${parentFirst}-${connectionCount}`,
                    durationMs: 700,
                  },
                ],
              );
            }
          }
        }

        // Batched concurrent completion (both 999 ms sub-threshold and 1,001 ms slow handles):
        // 99 / 100 / 101 pairs arrive before any GET 101; genuine 850 ms HTTP handler and 700 ms
        // sqlite must both survive with zero orphaned proxyWebSocket entries.
        for (const handleDurationMs of [999, 1_001]) {
          for (const connectionCount of [99, 100, 101]) {
            const batchedLines: Array<string> = [
              record({
                name: "SshBridgeProxy.handle",
                traceId: `trace-batch-http-${handleDurationMs}-${connectionCount}`,
                spanId: "span-batch-http",
                startMs: 1_000,
                durationMs: 850,
              }),
              record({
                name: "sqlite",
                traceId: `trace-batch-query-${handleDurationMs}-${connectionCount}`,
                spanId: "span-batch-query",
                startMs: 1_900,
                durationMs: 700,
              }),
            ];
            const getLines: Array<string> = [];
            for (let index = 0; index < connectionCount; index += 1) {
              const traceId = `trace-batch-ws-${handleDurationMs}-${connectionCount}-${index}`;
              const startMs = 10_000 + index * 2_000;
              batchedLines.push(
                record({
                  name: "SshBridgeProxy.proxyWebSocket",
                  traceId,
                  spanId: `span-b-proxy-${index}`,
                  parentSpanId: `span-b-handle-${index}`,
                  startMs,
                  durationMs: 900 + (index % 5),
                }),
                record({
                  name: "SshBridgeProxy.handle",
                  traceId,
                  spanId: `span-b-handle-${index}`,
                  parentSpanId: `span-b-get-${index}`,
                  startMs,
                  durationMs: handleDurationMs,
                }),
              );
              getLines.push(
                record({
                  name: "GET",
                  traceId,
                  spanId: `span-b-get-${index}`,
                  startMs,
                  durationMs: handleDurationMs + 1,
                  attributes: {
                    "http.route": "/api/ssh-bridge/*",
                    "http.response.status_code": 101,
                  },
                }),
              );
            }
            batchedLines.push(...getLines);
            const batchedDiagnostics = aggregateLines(batchedLines);
            assert.equal(batchedDiagnostics.slowSpanCount, 0);
            assert.deepEqual(
              batchedDiagnostics.slowestSpans.map((span) => ({
                name: span.name,
                traceId: span.traceId,
                durationMs: span.durationMs,
              })),
              [
                {
                  name: "SshBridgeProxy.handle",
                  traceId: `trace-batch-http-${handleDurationMs}-${connectionCount}`,
                  durationMs: 850,
                },
                {
                  name: "sqlite",
                  traceId: `trace-batch-query-${handleDurationMs}-${connectionCount}`,
                  durationMs: 700,
                },
              ],
            );
          }
        }

        // Batched short MCP t3_thread_wait POSTs arriving before their tools/call records must not
        // evict a genuine 850 ms t3_thread_read POST /mcp at 99 / 100 / 101 requests.
        for (const waitCount of [99, 100, 101]) {
          const mcpBatchLines: Array<string> = [
            record({
              name: "POST",
              traceId: `trace-batch-mcp-read-${waitCount}`,
              spanId: "span-batch-mcp-read",
              startMs: 1_000,
              durationMs: 850,
              attributes: {
                "http.route": "/mcp",
                "url.path": "/mcp",
                "http.response.status_code": 200,
              },
            }),
            record({
              name: "sqlite",
              traceId: `trace-batch-mcp-sqlite-${waitCount}`,
              spanId: "span-batch-mcp-sqlite",
              startMs: 1_900,
              durationMs: 700,
            }),
          ];
          const waitToolLines: Array<string> = [];
          for (let index = 0; index < waitCount; index += 1) {
            const traceId = `trace-batch-mcp-wait-${waitCount}-${index}`;
            const startMs = 10_000 + index * 2_000;
            mcpBatchLines.push(
              record({
                name: "POST",
                traceId,
                spanId: `span-batch-wait-post-${index}`,
                startMs,
                durationMs: 900,
                attributes: {
                  "http.route": "/mcp",
                  "url.path": "/mcp",
                  "http.response.status_code": 200,
                },
              }),
            );
            waitToolLines.push(
              record({
                name: "tools/call t3_thread_wait",
                traceId,
                spanId: `span-batch-wait-tool-${index}`,
                parentSpanId: `span-batch-wait-post-${index}`,
                startMs,
                durationMs: 895,
              }),
            );
          }
          mcpBatchLines.push(...waitToolLines);
          const mcpBatchDiagnostics = aggregateLines(mcpBatchLines);
          assert.equal(mcpBatchDiagnostics.slowSpanCount, 0);
          assert.deepEqual(
            mcpBatchDiagnostics.slowestSpans.map((span) => ({
              name: span.name,
              traceId: span.traceId,
              durationMs: span.durationMs,
            })),
            [
              {
                name: "POST",
                traceId: `trace-batch-mcp-read-${waitCount}`,
                durationMs: 850,
              },
              {
                name: "sqlite",
                traceId: `trace-batch-mcp-sqlite-${waitCount}`,
                durationMs: 700,
              },
            ],
          );
        }

        // With annotated post-deploy proxyWebSocket spans, short WebSocket wrappers do not consume
        // upgrade fallback capacity either, so genuine HTTP SshBridgeProxy.handle survives past 100.
        const postDeployLines: Array<string> = [
          record({
            name: "SshBridgeProxy.handle",
            traceId: "trace-post-deploy-http",
            spanId: "span-post-deploy-http",
            startMs: 1_000,
            durationMs: 850,
          }),
          record({
            name: "sqlite",
            traceId: "trace-post-deploy-query",
            spanId: "span-post-deploy-query",
            startMs: 1_900,
            durationMs: 700,
          }),
        ];
        for (let index = 0; index < 101; index += 1) {
          const traceId = `trace-post-deploy-ws-${index}`;
          const startMs = 10_000 + index * 1_000;
          postDeployLines.push(
            record({
              name: "SshBridgeProxy.proxyWebSocket",
              traceId,
              spanId: `span-pd-proxy-${index}`,
              parentSpanId: `span-pd-handle-${index}`,
              startMs,
              durationMs: 900,
              attributes: { "t3.trace.long_lived": true },
            }),
            record({
              name: "SshBridgeProxy.handle",
              traceId,
              spanId: `span-pd-handle-${index}`,
              parentSpanId: `span-pd-get-${index}`,
              startMs,
              durationMs: 901,
            }),
          );
        }
        const postDeployDiagnostics = aggregateLines(postDeployLines);
        assert.equal(postDeployDiagnostics.slowSpanCount, 0);
        assert.deepEqual(
          postDeployDiagnostics.slowestSpans.map((span) => ({
            name: span.name,
            traceId: span.traceId,
            durationMs: span.durationMs,
          })),
          [
            {
              name: "SshBridgeProxy.handle",
              traceId: "trace-post-deploy-http",
              durationMs: 850,
            },
            {
              name: "sqlite",
              traceId: "trace-post-deploy-query",
              durationMs: 700,
            },
          ],
        );
      }),
  );

  it.effect("collapses nested slow spans under their slowest covering ancestor", () =>
    Effect.sync(() => {
      const diagnostics = aggregateLines([
        // Fast HTTP request forks a much longer background preparation span.
        record({
          name: "POST",
          traceId: "trace-nested",
          spanId: "span-http",
          startMs: 1_000,
          durationMs: 96,
        }),
        record({
          name: "AntigravityTextGeneration.runJson",
          traceId: "trace-nested",
          spanId: "span-leaf",
          parentSpanId: "span-text",
          startMs: 3_000,
          durationMs: 8_530,
        }),
        record({
          name: "TextGeneration.generate",
          traceId: "trace-nested",
          spanId: "span-text",
          parentSpanId: "span-prepare",
          startMs: 2_900,
          durationMs: 8_700,
        }),
        // Even through an excluded lifecycle span, a slower ancestor still dominates.
        record({
          name: "nested.inside.prompt",
          traceId: "trace-nested",
          spanId: "span-inner",
          parentSpanId: "span-prompt",
          startMs: 4_000,
          durationMs: 3_500,
        }),
        record({
          name: "session/prompt",
          traceId: "trace-nested",
          spanId: "span-prompt",
          parentSpanId: "span-prepare",
          startMs: 3_500,
          durationMs: 4_000,
        }),
        record({
          name: "ThreadLaunchService.prepareInBackground",
          traceId: "trace-nested",
          spanId: "span-prepare",
          parentSpanId: "span-http",
          startMs: 1_100,
          durationMs: 10_800,
        }),
        // Independent slow siblings under an excluded lifecycle span both stay visible.
        record({
          name: "AntigravityAdapter.prompt",
          traceId: "trace-turn",
          spanId: "span-turn",
          startMs: 20_000,
          durationMs: 60_000,
        }),
        record({
          name: "mcp.tool.first",
          traceId: "trace-turn",
          spanId: "span-tool-1",
          parentSpanId: "span-turn",
          startMs: 21_000,
          durationMs: 2_200,
        }),
        record({
          name: "mcp.tool.second",
          traceId: "trace-turn",
          spanId: "span-tool-2",
          parentSpanId: "span-turn",
          startMs: 25_000,
          durationMs: 1_800,
        }),
        // An async forked child that outlives a slower parent is not enclosed by it.
        record({
          name: "POST",
          traceId: "trace-fork",
          spanId: "span-fork-parent",
          startMs: 30_000,
          durationMs: 2_000,
        }),
        record({
          name: "BackgroundJob.run",
          traceId: "trace-fork",
          spanId: "span-fork-child",
          parentSpanId: "span-fork-parent",
          startMs: 31_900,
          durationMs: 1_500,
        }),
        // Duplicate span lines across rotated boundaries appear once.
        record({
          name: "BackgroundJob.run",
          traceId: "trace-fork",
          spanId: "span-fork-child",
          parentSpanId: "span-fork-parent",
          startMs: 31_900,
          durationMs: 1_500,
        }),
      ]);

      assert.equal(diagnostics.slowSpanCount, 5);
      assert.deepEqual(
        diagnostics.slowestSpans.map((span) => ({
          name: span.name,
          traceId: span.traceId,
          durationMs: span.durationMs,
        })),
        [
          {
            name: "ThreadLaunchService.prepareInBackground",
            traceId: "trace-nested",
            durationMs: 10_800,
          },
          { name: "mcp.tool.first", traceId: "trace-turn", durationMs: 2_200 },
          { name: "POST", traceId: "trace-fork", durationMs: 2_000 },
          { name: "mcp.tool.second", traceId: "trace-turn", durationMs: 1_800 },
          { name: "BackgroundJob.run", traceId: "trace-fork", durationMs: 1_500 },
          { name: "POST", traceId: "trace-nested", durationMs: 96 },
        ],
      );
    }),
  );

  it.effect("streams rotated files into the same result as reading them whole", () =>
    Effect.gen(function* () {
      const files = new Map([
        [
          `${traceFilePath}.1`,
          [
            record({
              name: "server.getConfig",
              traceId: "trace-a",
              spanId: "span-a",
              startMs: 1_000,
              durationMs: 50,
            }),
            "not-json",
            record({
              name: "orchestration.dispatch",
              traceId: "trace-b",
              spanId: "span-b",
              startMs: 2_000,
              durationMs: 1_500,
              exit: { _tag: "Failure", cause: "Provider crashed: café 🔥" },
            }),
            "",
          ].join("\r\n"),
        ],
        [
          traceFilePath,
          [
            record({
              name: "git.status",
              traceId: "trace-c",
              spanId: "span-c",
              startMs: 3_000,
              durationMs: 25,
              exit: { _tag: "Interrupted", cause: "Interrupted" },
              events: [
                {
                  name: "status delayed ⏳",
                  timeUnixNano: ns(3_010),
                  attributes: { "effect.logLevel": "Warning" },
                },
              ],
            }),
            "",
            record({
              name: "orchestration.dispatch",
              traceId: "trace-d",
              spanId: "span-d",
              startMs: 4_000,
              durationMs: 250,
              exit: { _tag: "Failure", cause: "Provider crashed: café 🔥" },
            }),
          ].join("\n"),
        ],
      ]);
      const encoder = new TextEncoder();

      const diagnostics = yield* readTraces({
        stream: (path) =>
          Stream.fromIterable(
            Array.from(encoder.encode(files.get(path)), (byte) => Uint8Array.of(byte)),
          ),
      });

      assert.equal(diagnostics.recordCount, 4);
      assert.deepStrictEqual(
        diagnostics,
        aggregateLines([...files.values()].flatMap((text) => text.split(/\r?\n/))),
      );
    }),
  );

  it.effect("ignores Cause.Done stream completion while still counting real OTLP errors", () =>
    Effect.sync(() => {
      const diagnostics = aggregateLines([
        record({
          name: "orchestration.subscribeCommandOutput",
          traceId: "trace-done",
          spanId: "span-done",
          startMs: 1_000,
          durationMs: 42,
          status: {
            code: "2",
            message: '{"~effect/Cause/Done":"~effect/Cause/Done","_tag":"Done"}',
          },
        }),
        record({
          name: "subscribeServerConfig",
          traceId: "trace-real-err",
          spanId: "span-real-err",
          startMs: 2_000,
          durationMs: 100,
          status: { code: "2", message: "SocketCloseError: 1006" },
        }),
      ]);

      assert.equal(diagnostics.recordCount, 2);
      assert.equal(diagnostics.failureCount, 1);
      assert.equal(diagnostics.commonFailures.length, 1);
      assert.equal(diagnostics.commonFailures[0]?.name, "subscribeServerConfig");
      assert.equal(diagnostics.commonFailures[0]?.cause, "SocketCloseError: 1006");
      assert.deepEqual(
        diagnostics.latestFailures.map((failure) => failure.name),
        ["subscribeServerConfig"],
      );
    }),
  );

  it.effect(
    "excludes blocking delegate_task(mode=wait) chains while keeping slow async delegate_task calls",
    () =>
      Effect.sync(() => {
        const diagnostics = aggregateLines([
          // Blocking delegate_task(mode=wait) emits child-first spans without requiring long_poll attrs.
          record({
            name: "OrchestratorMcpService.waitForTask",
            traceId: "trace-wait-task",
            spanId: "span-wait-for-task",
            parentSpanId: "span-await-task",
            startMs: 1_000,
            durationMs: 45_000,
          }),
          record({
            name: "OrchestratorMcpService.awaitTask",
            traceId: "trace-wait-task",
            spanId: "span-await-task",
            parentSpanId: "span-delegate-task-wait",
            startMs: 1_000,
            durationMs: 46_000,
          }),
          record({
            name: "OrchestratorMcpService.delegateTask",
            traceId: "trace-wait-task",
            spanId: "span-delegate-task-wait",
            parentSpanId: "span-mcp-delegate-wait",
            startMs: 1_000,
            durationMs: 48_000,
          }),
          record({
            name: "mcp.tool.delegate_task",
            traceId: "trace-wait-task",
            spanId: "span-mcp-delegate-wait",
            parentSpanId: "span-tools-delegate-wait",
            startMs: 1_000,
            durationMs: 48_005,
          }),
          record({
            name: "tools/call delegate_task",
            traceId: "trace-wait-task",
            spanId: "span-tools-delegate-wait",
            parentSpanId: "span-post-mcp-wait",
            startMs: 1_000,
            durationMs: 48_010,
          }),
          record({
            name: "POST",
            traceId: "trace-wait-task",
            spanId: "span-post-mcp-wait",
            startMs: 1_000,
            durationMs: 48_015,
            attributes: { "http.route": "/mcp", "url.path": "/mcp" },
          }),
          // Async delegate_task (no awaitTask) still surfaces as a real slow request.
          record({
            name: "OrchestratorMcpService.delegateTask",
            traceId: "trace-async-task",
            spanId: "span-delegate-task-async",
            parentSpanId: "span-mcp-delegate-async",
            startMs: 60_000,
            durationMs: 2_600,
          }),
          record({
            name: "mcp.tool.delegate_task",
            traceId: "trace-async-task",
            spanId: "span-mcp-delegate-async",
            parentSpanId: "span-tools-delegate-async",
            startMs: 60_000,
            durationMs: 2_605,
          }),
          record({
            name: "tools/call delegate_task",
            traceId: "trace-async-task",
            spanId: "span-tools-delegate-async",
            parentSpanId: "span-post-mcp-async",
            startMs: 60_000,
            durationMs: 2_610,
          }),
          record({
            name: "POST",
            traceId: "trace-async-task",
            spanId: "span-post-mcp-async",
            startMs: 60_000,
            durationMs: 2_615,
            attributes: { "http.route": "/mcp", "url.path": "/mcp" },
          }),
        ]);

        assert.equal(diagnostics.slowSpanCount, 1);
        assert.deepEqual(
          diagnostics.slowestSpans.map((span) => ({
            name: span.name,
            traceId: span.traceId,
            durationMs: span.durationMs,
          })),
          [{ name: "POST", traceId: "trace-async-task", durationMs: 2_615 }],
        );
      }),
  );

  it.effect("treats a canonical exit as authoritative over legacy status and attributes", () =>
    Effect.sync(() => {
      const rawLine = (input: {
        readonly name: string;
        readonly spanId: string;
        readonly exit?: unknown;
        readonly status?: unknown;
        readonly attributes?: Readonly<Record<string, unknown>>;
      }) =>
        JSON.stringify({
          type: "otlp-span",
          name: input.name,
          traceId: "trace-exit",
          spanId: input.spanId,
          startTimeUnixNano: ns(1_000),
          endTimeUnixNano: ns(1_010),
          durationMs: 10,
          ...(input.exit === undefined ? {} : { exit: input.exit }),
          ...(input.status === undefined ? {} : { status: input.status }),
          attributes: input.attributes ?? {},
          events: [],
          links: [],
        });
      const diagnostics = aggregateLines([
        // Canonical Success wins over a legacy OTLP error status.
        rawLine({
          name: "normalized-success",
          spanId: "span-a",
          exit: { _tag: "Success" },
          status: { code: "2", message: "boom" },
        }),
        // Canonical Failure wins over a non-error status.
        rawLine({
          name: "normalized-failure",
          spanId: "span-b",
          exit: { _tag: "Failure", cause: "canonical cause" },
          status: { code: "0" },
        }),
        // Canonical Interrupted wins over a non-interrupt legacy signal.
        rawLine({
          name: "normalized-interrupted",
          spanId: "span-c",
          exit: { _tag: "Interrupted", cause: "cancelled" },
          status: { code: "0" },
        }),
        // Legacy records without exit still fall back to status and attributes.
        rawLine({
          name: "legacy-status-success",
          spanId: "span-d",
          status: {
            code: "2",
            message: '{"~effect/Cause/Done":"~effect/Cause/Done","_tag":"Done"}',
          },
        }),
        rawLine({
          name: "legacy-status-interrupted",
          spanId: "span-e",
          status: { code: "1", message: "Interrupted" },
        }),
        rawLine({
          name: "legacy-attribute-interrupted",
          spanId: "span-f",
          attributes: { "effect.fiber.interrupted": true },
        }),
      ]);

      assert.equal(diagnostics.recordCount, 6);
      assert.equal(diagnostics.failureCount, 1);
      assert.equal(diagnostics.interruptionCount, 3);
      assert.deepEqual(
        diagnostics.latestFailures.map((failure) => [failure.name, failure.cause]),
        [["normalized-failure", "canonical cause"]],
      );
    }),
  );
});

describe("BrowserTraceCollector", () => {
  it.effect("samples fast routine browser spans only when sampleRoutineSpans is enabled", () =>
    Effect.gen(function* () {
      const makeRecord = (name: string, durationMs: number): OtlpTraceRecord => ({
        type: "otlp-span",
        name,
        kind: "internal",
        traceId: "1".repeat(32),
        spanId: "1".repeat(14) + "01",
        sampled: true,
        startTimeUnixNano: ns(1_000),
        endTimeUnixNano: ns(1_000 + durationMs),
        durationMs,
        attributes: { "t3.trace.routine": true },
        resourceAttributes: {},
        scope: { attributes: {} },
        events: [],
        links: [],
        status: { code: "0" },
      });
      const records = [makeRecord("fast-routine", 2), makeRecord("slow-routine", 15)];

      const sampledNames: string[] = [];
      const sampledSink: TraceSink = {
        filePath: "unused",
        push: (entry) => sampledNames.push(entry.name),
        flush: Effect.void,
        flushSync: () => {},
        close: () => Effect.void,
      };
      yield* BrowserTraceCollector.make(sampledSink, { sampleRoutineSpans: true }).record(records);
      assert.deepStrictEqual(sampledNames, ["slow-routine"]);

      const unsampledNames: string[] = [];
      const unsampledSink: TraceSink = {
        ...sampledSink,
        push: (entry) => unsampledNames.push(entry.name),
      };
      yield* BrowserTraceCollector.make(unsampledSink).record(records);
      assert.deepStrictEqual(unsampledNames, ["fast-routine", "slow-routine"]);
    }),
  );
});
