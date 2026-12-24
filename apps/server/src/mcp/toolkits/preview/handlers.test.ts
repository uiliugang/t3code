import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  PREVIEW_AUTOMATION_SERVER_OPERATIONS,
  PreviewTabId,
  ProviderInstanceId,
  ThreadId,
  type PreviewAutomationRequest,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { flow } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { createPendingAttachmentId } from "../../../attachmentStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import { claimPreviewRecording, layerStandard } from "./handlers.ts";
import { PreviewStandardToolkit } from "./tools.ts";

const withPreviewScope = flow(
  Effect.provideService(McpInvocationContext.McpInvocationContext, {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "provider-session-1",
    thread: {
      threadId: ThreadId.make("thread-1"),
      providerSessionId: "provider-session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["preview"] as const),
    issuedAt: 1,
  }),
  Effect.provide(
    Layer.mergeAll(PreviewAutomationBroker.layer, liveThreadsLayer).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);

it.effect("preview_open navigates the opened tab to a dev server in one tool call", () =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const connected = yield* Deferred.make<void>();
    const tabId = PreviewTabId.make("opened-tab");
    const target = {
      kind: "environment-port" as const,
      port: 3000,
      path: "/settings?tab=account",
    };
    const requests: PreviewAutomationRequest[] = [];
    const status = {
      available: true,
      visible: false,
      tabId,
      url: "http://localhost:3000/settings?tab=account",
      title: "Settings",
      loading: false,
    };
    const events = yield* broker.connect({
      clientId: "client-1",
      environmentId: scope.environmentId,
    });
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      requests.push(event.request);
      return broker.respond({
        clientId: "client-1",
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        result: event.request.operation === "open" ? { ...status, url: "about:blank" } : status,
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);
    const toolkit = yield* PreviewStandardToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
    );
    const results = yield* toolkit
      .handle("preview_open", {
        url: "http://localhost:3000",
        target,
        open: false,
        reuseExistingTab: false,
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(results.at(-1)?.result).toEqual(status);
    expect(requests.map(({ operation, input }) => ({ operation, input }))).toEqual([
      { operation: "open", input: { open: false, show: false, reuseExistingTab: false } },
      { operation: "navigate", input: { target } },
    ]);
    expect(requests[1]?.tabId).toBe(tabId);
    expect(requests[1]?.tabIdExplicit).toBe(true);
  }).pipe(withPreviewScope),
);

it.effect("preview_run and preview_handoff outlive their own deadlines", () =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const connected = yield* Deferred.make<void>();
    const tabId = PreviewTabId.make("script-tab");
    const requests: PreviewAutomationRequest[] = [];
    const status = {
      available: true,
      visible: false,
      tabId,
      url: "https://example.test/",
      title: "Example",
      loading: false,
    };
    const events = yield* broker.connect({
      clientId: "client-script",
      environmentId: scope.environmentId,
      supportedOperations: [...PREVIEW_AUTOMATION_SERVER_OPERATIONS],
    });
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      requests.push(event.request);
      const result =
        event.request.operation === "run"
          ? { value: { ok: true }, logs: ["step"], url: status.url, title: status.title }
          : event.request.operation === "handoff"
            ? { resumed: true, outcome: "resumed", url: status.url, title: status.title }
            : status;
      return broker.respond({
        clientId: "client-script",
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        result,
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);
    const toolkit = yield* PreviewStandardToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
    );
    const run = yield* toolkit
      .handle("preview_run", { script: "return 1", timeoutMs: 1_000, tabId })
      .pipe(Stream.unwrap, Stream.runCollect);
    const handoff = yield* toolkit
      .handle("preview_handoff", { reason: "Sign in", tabId })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(run.at(-1)?.result).toEqual({
      value: { ok: true },
      logs: ["step"],
      url: status.url,
      title: status.title,
      toolIcon: { _tag: "website", pageUrl: status.url },
    });
    expect(handoff.at(-1)?.result).toEqual({
      resumed: true,
      outcome: "resumed",
      url: status.url,
      title: status.title,
      toolIcon: { _tag: "website", pageUrl: status.url },
    });
    const runRequest = requests.find((request) => request.operation === "run");
    const handoffRequest = requests.find((request) => request.operation === "handoff");
    expect(runRequest?.timeoutMs).toBe(6_000);
    expect(runRequest?.input).toEqual({ script: "return 1", timeoutMs: 1_000 });
    // The default 60s handoff plus the host response grace.
    expect(handoffRequest?.timeoutMs).toBe(65_000);
  }).pipe(withPreviewScope),
);

it.effect("uses host response pageUrl to build toolIcon without a follow-up status RPC", () =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const connected = yield* Deferred.make<void>();
    const tabId = PreviewTabId.make("fast-tab");
    const operations: Array<string> = [];
    const events = yield* broker.connect({
      clientId: "client-fast",
      environmentId: scope.environmentId,
      supportedOperations: [...PREVIEW_AUTOMATION_SERVER_OPERATIONS],
    });
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      operations.push(event.request.operation);
      return broker.respond({
        clientId: "client-fast",
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        pageUrl: "https://app.example.test/dashboard",
        result:
          event.request.operation === "actBatch"
            ? {
                completedSteps: 2,
                page: { url: "https://app.example.test/dashboard", title: "Dash", loading: false },
              }
            : {},
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);
    const toolkit = yield* PreviewStandardToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
    );
    const single = yield* toolkit
      .handle("preview_act", { action: "click", locator: "#go", tabId })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(single.at(-1)?.result).toEqual({
      toolIcon: { _tag: "website", pageUrl: "https://app.example.test/dashboard" },
    });
    const batch = yield* toolkit
      .handle("preview_act", {
        tabId,
        steps: [
          { action: "type", locator: "#name", text: "alice", inputMode: "insert" },
          { action: "click", locator: "#submit" },
        ],
        after: "diff",
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(batch.at(-1)?.result).toEqual({
      completedSteps: 2,
      page: { url: "https://app.example.test/dashboard", title: "Dash", loading: false },
      toolIcon: { _tag: "website", pageUrl: "https://app.example.test/dashboard" },
    });
    expect(operations).toEqual(["click", "actBatch"]);
  }).pipe(withPreviewScope),
);

describe("claimPreviewRecording", () => {
  it.effect("overlapping and repeated claims return the same retained recording", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const uploadedAttachmentId = createPendingAttachmentId(".webm");
      const pendingPath = path.join(config.attachmentsDir, `${uploadedAttachmentId}.webm`);
      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      yield* fileSystem.writeFileString(pendingPath, "video!");
      const response = {
        id: "desktop-recording",
        tabId: "tab-1",
        path: "/desktop/recording.webm",
        mimeType: "video/webm",
        sizeBytes: 6,
        createdAt: "2026-09-07T00:00:00.000Z",
        uploadedAttachmentId,
      };
      const claim = claimPreviewRecording(ThreadId.make("thread-1"), response);
      const [first, second] = yield* Effect.all([claim, claim], { concurrency: "unbounded" });
      expect(first).toEqual(second);
      expect(yield* claim).toEqual(first);
      expect(yield* fileSystem.readFileString(first.path)).toBe("video!");
      expect(yield* fileSystem.exists(pendingPath)).toBe(false);
      const wrongThread = yield* claimPreviewRecording(ThreadId.make("thread-2"), response).pipe(
        Effect.result,
      );
      expect(wrongThread._tag).toBe("Failure");
      const wrongPath = yield* claimPreviewRecording(ThreadId.make("thread-1"), {
        ...response,
        uploadedAttachmentId: `../${uploadedAttachmentId}`,
      }).pipe(Effect.result);
      expect(wrongPath._tag).toBe("Failure");
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-recording-" }).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("rejects an incomplete uploaded recording and keeps the pending file", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const uploadedAttachmentId = createPendingAttachmentId(".webm");
      const pendingPath = path.join(config.attachmentsDir, `${uploadedAttachmentId}.webm`);
      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      yield* fileSystem.writeFileString(pendingPath, "video!");
      const response = {
        id: "desktop-recording",
        tabId: "tab-1",
        path: "/desktop/recording.webm",
        mimeType: "video/webm",
        sizeBytes: 5,
        createdAt: "2026-09-07T00:00:00.000Z",
        uploadedAttachmentId,
      };
      const failure = yield* claimPreviewRecording(ThreadId.make("thread-1"), response).pipe(
        Effect.flip,
      );
      expect(failure._tag).toBe("PreviewAutomationRecordingTransferError");
      expect(yield* fileSystem.exists(pendingPath)).toBe(true);
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-recording-" }).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );
});
