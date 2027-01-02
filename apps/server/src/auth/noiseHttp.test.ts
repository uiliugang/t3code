import {
  AuthSessionId,
  NOISE_HTTP_CHUNK_BYTES,
  NOISE_HTTP_MAX_ASSET_RESPONSE_BYTES,
  NOISE_HTTP_MAX_REQUEST_BYTES,
  ORCHESTRATION_PROTOCOL_HEADER,
  SSH_BRIDGE_AUTH_HEADER,
  SshBridgeId,
  buildSshBridgePathPrefix,
  encodeNoiseMediaControl,
  encodeNoiseMediaData,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Feed in-memory HTTP/WS traffic to serveBrowserNoiseMedia without opening a port.
import * as NodeHttp from "node:http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- serveBrowserNoiseMedia binds an in-memory Node duplex stream.
import * as NodeStream from "node:stream";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as NodeZlib from "node:zlib";
import { EnvironmentAuth } from "./EnvironmentAuth.ts";
import { serveBrowserNoiseMedia } from "./browserNoiseMedia.ts";
import { makeNoiseHttpBridge, noiseHttpSession } from "./noiseHttp.ts";
import { serveNoiseMedia } from "./noiseMedia.ts";
import { NOISE_SESSION_SUBJECT, SessionStore } from "./SessionStore.ts";
import { allowsNoiseIngress } from "./noiseIngress.ts";
import { GuestShareService } from "../guest/GuestShareService.ts";
import { makeTraceDiagnosticsAggregator } from "../diagnostics/TraceDiagnostics.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ServerSshEnvironmentManager from "../ssh/ServerSshEnvironmentManager.ts";
import * as SshBridgeProxy from "../ssh/SshBridgeProxy.ts";
import * as SshBridgeTickets from "../ssh/SshBridgeTickets.ts";
import { makeSpanCollector } from "../testUtils/spanCollector.ts";

it.effect(
  "routes only finite authenticated requests, preserving upload offsets, session scope and diff bytes",
  () =>
    Effect.gen(function* () {
      const router = yield* HttpRouter.make;
      const session = {
        sessionId: AuthSessionId.make("approved"),
        subject: NOISE_SESSION_SUBJECT,
        scopes: [],
        method: "bearer-access-token" as const,
      };
      const bridge = makeNoiseHttpBridge(session, router);
      const data = new Uint8Array(NOISE_HTTP_CHUNK_BYTES + 7).fill(65);
      yield* router.add(
        "POST",
        "/api/pull-requests/diff",
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          expect(noiseHttpSession(request)).toBe(session);
          expect(request.headers[ORCHESTRATION_PROTOCOL_HEADER]).toBe("2");
          expect(request.headers.authorization).toBeUndefined();
          const bytes = yield* Effect.orDie(request.arrayBuffer);
          expect(Buffer.from(bytes).equals(data)).toBe(true);
          return HttpServerResponse.uint8Array(data);
        }),
      );
      const first = { id: 1, offset: 0, data: data.subarray(0, NOISE_HTTP_CHUNK_BYTES) };
      yield* bridge.upload(first);
      expect((yield* Effect.flip(bridge.upload({ ...first, offset: 3 })))._tag).toBe(
        "NoiseHttpError",
      );
      yield* bridge.upload(first);
      yield* bridge.upload({
        id: 1,
        offset: first.data.length,
        data: data.subarray(first.data.length),
      });
      const input = {
        method: "POST" as const,
        path: "/api/pull-requests/diff",
        uploadId: 1,
        protocol: "2",
        deflate: true as const,
      };
      const [meta, block, tail] = yield* bridge.dispatch(input).pipe(Stream.runCollect);
      expect(meta).toMatchObject({ status: 200 });
      if (!block || !("originalSize" in block)) throw new Error("Missing diff block");
      expect(block.originalSize).toBe(NOISE_HTTP_CHUNK_BYTES);
      expect(block.data.byteLength).toBeLessThan(NOISE_HTTP_CHUNK_BYTES);
      expect(NodeZlib.inflateRawSync(block.data).equals(first.data)).toBe(true);
      expect(tail).toEqual({ data: data.subarray(first.data.length) });
      const invalid = (path: string) =>
        bridge.dispatch({ method: "POST", path }).pipe(Stream.runDrain, Effect.flip);
      expect((yield* bridge.dispatch(input).pipe(Stream.runDrain, Effect.flip))._tag).toBe(
        "NoiseHttpError",
      );
      for (const path of [
        "https://noise.invalid/api/pull-requests/diff",
        "//elsewhere/api/voice/status",
        "/api/auth/ws-token",
        "/api/hooks/sealed/encrypted-v1",
      ]) {
        expect((yield* invalid(path))._tag).toBe("NoiseHttpError");
      }
      expect(
        noiseHttpSession(
          HttpServerRequest.fromWeb(
            new Request("https://noise.invalid", {
              headers: { "x-noise-subject": session.subject },
            }),
          ),
        ),
      ).toBeUndefined();
      const chunk = new Uint8Array(NOISE_HTTP_CHUNK_BYTES);
      let offset = 0;
      while (offset + chunk.length <= NOISE_HTTP_MAX_REQUEST_BYTES) {
        yield* bridge.upload({ id: 2, offset, data: chunk });
        offset += chunk.length;
      }
      expect((yield* Effect.flip(bridge.upload({ id: 2, offset, data: chunk })))._tag).toBe(
        "NoiseHttpError",
      );
    }).pipe(Effect.scoped),
);

it.effect(
  "serves small signed read-only assets over Noise HTTP with session binding and rejects oversized or invalid asset requests",
  () =>
    Effect.gen(function* () {
      const router = yield* HttpRouter.make;
      const session = {
        sessionId: AuthSessionId.make("approved"),
        subject: NOISE_SESSION_SUBJECT,
        scopes: [],
        method: "bearer-access-token" as const,
      };
      const bridge = makeNoiseHttpBridge(session, router);
      const smallPng = new Uint8Array(1024).fill(7);
      let hugeStreamPulled = false;
      yield* router.add(
        "GET",
        "/api/assets/tok.sig/icon.png",
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          expect(noiseHttpSession(request)).toBe(session);
          return HttpServerResponse.uint8Array(smallPng, { contentType: "image/png" });
        }),
      );
      yield* router.add(
        "GET",
        "/api/assets/tok.sig/huge.bin",
        Effect.succeed(
          HttpServerResponse.stream(
            Stream.suspend(() => {
              hugeStreamPulled = true;
              return Stream.succeed(new Uint8Array(NOISE_HTTP_MAX_ASSET_RESPONSE_BYTES + 1));
            }),
            {
              headers: {
                "content-type": "application/octet-stream",
                "content-length": String(NOISE_HTTP_MAX_ASSET_RESPONSE_BYTES + 1),
              },
            },
          ),
        ),
      );
      yield* router.add(
        "GET",
        "/api/assets/tok.sig/streamed-huge.bin",
        Effect.succeed(
          HttpServerResponse.stream(
            Stream.succeed(new Uint8Array(NOISE_HTTP_MAX_ASSET_RESPONSE_BYTES + 1)),
            { headers: { "content-type": "application/octet-stream" } },
          ),
        ),
      );

      const parts = yield* bridge
        .dispatch({ method: "GET", path: "/api/assets/tok.sig/icon.png" })
        .pipe(Stream.runCollect);
      expect(parts[0]).toMatchObject({ status: 200, contentType: "image/png" });
      expect(parts[1]).toEqual({ data: smallPng });

      // Declared Content-Length over 2 MiB rejects upfront without pulling the body stream.
      expect(
        (yield* bridge
          .dispatch({ method: "GET", path: "/api/assets/tok.sig/huge.bin" })
          .pipe(Stream.runDrain, Effect.flip))._tag,
      ).toBe("NoiseHttpError");
      expect(hugeStreamPulled).toBe(false);

      // Unsized streaming body over 2 MiB also rejects cleanly.
      expect(
        (yield* bridge
          .dispatch({ method: "GET", path: "/api/assets/tok.sig/streamed-huge.bin" })
          .pipe(Stream.runDrain, Effect.flip))._tag,
      ).toBe("NoiseHttpError");

      // Non-GET and query strings on /api/assets/ remain rejected.
      for (const req of [
        { method: "POST" as const, path: "/api/assets/tok.sig/icon.png" },
        { method: "GET" as const, path: "/api/assets/tok.sig/icon.png?range=1" },
        { method: "GET" as const, path: "/api/assets/tok.sig/nested/index.html" },
      ]) {
        expect((yield* bridge.dispatch(req).pipe(Stream.runDrain, Effect.flip))._tag).toBe(
          "NoiseHttpError",
        );
      }
    }).pipe(Effect.scoped),
);

it("restricts strict host ingress to the pinned transport, control plane and encrypted deliveries", () => {
  expect(allowsNoiseIngress("GET", "/api/connect/e2ee/v1")).toBe(true);
  expect(allowsNoiseIngress("POST", "/api/hooks/" + "a".repeat(43) + "/encrypted-v1")).toBe(true);
  for (const path of [
    "/ws",
    "/guest",
    "/mcp",
    "/api/assets/signed",
    "/api/hooks/private/token",
    "/api/auth/pairing-token",
  ]) {
    expect(allowsNoiseIngress("GET", path)).toBe(false);
    expect(allowsNoiseIngress("POST", path)).toBe(false);
  }
});

it.effect(
  "marks connectNoise.browserMedia as long-lived only after a WebSocket opens, not on HTTP or failed WS",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { ended, tracer } = makeSpanCollector();
        const server = NodeHttp.createServer((req, res) => {
          if (req.url === "/api/assets/demo/file.txt") {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end("hello");
            return;
          }
          res.writeHead(404);
          res.end();
        });
        const wss = new NodeWS.WebSocketServer({ noServer: true });
        server.on("upgrade", (req, socket, head) => {
          if (req.url === "/api/preview-stream/ws") {
            wss.handleUpgrade(req, socket, head, (ws) => {
              wss.emit("connection", ws, req);
            });
            return;
          }
          socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
          socket.destroy();
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            wss.close();
            server.close();
          }),
        );

        const runMedia = (
          request:
            | { readonly op: "ws"; readonly path: string }
            | { readonly op: "http"; readonly method: "GET"; readonly path: string },
          framesToFeed: ReadonlyArray<Uint8Array>,
        ) =>
          Effect.scoped(
            Effect.gen(function* () {
              const [stream, parser] = NodeStream.duplexPair();
              for (const endpoint of [parser, stream]) {
                Object.assign(endpoint, {
                  setTimeout: () => endpoint,
                  setNoDelay: () => endpoint,
                  setKeepAlive: () => endpoint,
                  destroySoon: () => endpoint.end(),
                });
              }
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  stream.destroy();
                  parser.destroy();
                }),
              );
              server.emit("connection", parser);
              const queue = yield* Queue.unbounded<Uint8Array>();
              for (const frame of framesToFeed) {
                yield* Queue.offer(queue, frame);
              }
              const reader: Socket.Reader = {
                pull: Queue.take(queue).pipe(Effect.map((frame) => [frame])),
                upgrade: () => Effect.die("unused"),
              };
              const writer: Socket.Writer = {
                write: () => Effect.void,
                writeAll: () => Effect.void,
              };
              yield* serveBrowserNoiseMedia(request, stream, reader, writer, false).pipe(
                Effect.withTracer(tracer),
                Effect.ignore,
              );
            }),
          );

        // 1. Established WebSocket session gets t3.trace.long_lived = true.
        yield* runMedia({ op: "ws", path: "/api/preview-stream/ws" }, [
          encodeNoiseMediaControl({ op: "close" }),
        ]);
        // 2. Rejected WebSocket open must NOT get t3.trace.long_lived.
        yield* runMedia({ op: "ws", path: "/api/preview-stream/rejected" }, []);
        // 3. Ordinary HTTP request must NOT get t3.trace.long_lived.
        yield* runMedia({ op: "http", method: "GET", path: "/api/assets/demo/file.txt" }, [
          encodeNoiseMediaControl({ op: "end" }),
        ]);

        const mediaSpans = ended.filter((span) => span.name === "connectNoise.browserMedia");
        expect(mediaSpans.map((span) => span.attributes.get("t3.trace.long_lived"))).toEqual([
          true,
          undefined,
          undefined,
        ]);
      }),
    ),
);

it.effect(
  "marks connectNoise.serveMedia as long-lived only after a WebSocket upgrade succeeds on native or browser media paths",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { ended, tracer } = makeSpanCollector();
        let allowUpgrade = true;
        const router = yield* HttpRouter.make;
        const upgrade = Effect.gen(function* () {
          if (!allowUpgrade) return HttpServerResponse.empty({ status: 503 });
          const request = yield* HttpServerRequest.HttpServerRequest;
          const ws = yield* request.upgrade;
          const reader = yield* ws.reader;
          yield* reader.pull.pipe(Effect.ignore);
          return HttpServerResponse.empty();
        }).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 500 })));
        yield* router.add("GET", "/api/preview-stream/ws", upgrade);
        yield* router.add("GET", "/api/preview/browse", upgrade);
        yield* router.add("GET", "/api/assets/demo/file.txt", HttpServerResponse.text("hello"));

        const session = {
          sessionId: AuthSessionId.make("media-session"),
          subject: NOISE_SESSION_SUBJECT,
          scopes: [],
          method: "bearer-access-token" as const,
        };
        const mockSessions = Layer.succeed(
          SessionStore,
          SessionStore.of({
            awaitInvalidation: () => Effect.never,
          } as never),
        );
        const mockGuest = Layer.succeed(
          GuestShareService,
          GuestShareService.of({
            untilRevoked: () => Effect.never,
          } as never),
        );
        const outerRequest = HttpServerRequest.fromWeb(
          new Request("http://localhost/api/connect/e2ee/v1"),
        );
        Object.defineProperty(outerRequest, "source", {
          value: { socket: { localPort: 3773 } },
          configurable: true,
        });

        const runServe = (frames: ReadonlyArray<Uint8Array>, waitForWriteText?: string) =>
          Effect.gen(function* () {
            const inputQueue = yield* Queue.unbounded<Uint8Array>();
            const responded = yield* Deferred.make<void>();
            let outputText = "";
            for (const frame of frames) {
              yield* Queue.offer(inputQueue, frame);
            }
            const encrypted: Socket.Socket = {
              reader: Effect.succeed({
                pull: Queue.take(inputQueue).pipe(Effect.map((frame) => [frame])),
                upgrade: () => Effect.die("unused"),
              }),
              writer: Effect.succeed({
                write: (chunk: string | Uint8Array | Socket.CloseEvent) =>
                  Effect.sync(() => {
                    if (chunk instanceof Uint8Array && waitForWriteText !== undefined) {
                      outputText += new TextDecoder().decode(chunk);
                      if (outputText.includes(waitForWriteText)) {
                        Deferred.doneUnsafe(responded, Effect.void);
                      }
                    }
                  }),
                writeAll: () => Effect.void,
              }),
            } as unknown as Socket.Socket;

            const runMedia = serveNoiseMedia(outerRequest, session, encrypted, router).pipe(
              Effect.scoped,
              Effect.withTracer(tracer),
              Effect.provide(Layer.mergeAll(mockSessions, mockGuest)),
            );
            if (waitForWriteText !== undefined) {
              yield* Effect.all(
                [
                  runMedia,
                  Deferred.await(responded).pipe(Effect.andThen(Queue.shutdown(inputQueue))),
                ],
                { concurrency: "unbounded" },
              );
            } else {
              yield* runMedia;
            }
          });

        const wsUpgradeRequest = (path: string) =>
          new TextEncoder().encode(
            [
              `GET ${path} HTTP/1.1`,
              "Host: localhost",
              "Connection: Upgrade",
              "Upgrade: websocket",
              "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
              "Sec-WebSocket-Version: 13",
              "",
              "",
            ].join("\r\n"),
          );
        const httpAssetRequest = new TextEncoder().encode(
          ["GET /api/assets/demo/file.txt HTTP/1.1", "Host: localhost", "", ""].join("\r\n"),
        );

        // 1. Native Noise WebSocket upgrade succeeds -> t3.trace.long_lived = true.
        allowUpgrade = true;
        yield* runServe([wsUpgradeRequest("/api/preview-stream/ws")], "101 Switching Protocols");
        yield* runServe([wsUpgradeRequest("/api/preview/browse")], "101 Switching Protocols");
        // 2. Native Noise WebSocket upgrade rejected (503) -> unannotated.
        allowUpgrade = false;
        yield* runServe([wsUpgradeRequest("/api/preview-stream/ws")], "503 Service Unavailable");
        // 3. Native Noise ordinary HTTP asset GET -> unannotated.
        yield* runServe([httpAssetRequest], "hello");
        // 4. Browser Noise WebSocket upgrade succeeds -> t3.trace.long_lived = true.
        allowUpgrade = true;
        yield* runServe([
          encodeNoiseMediaControl({ op: "ws", path: "/api/preview-stream/ws" }),
          encodeNoiseMediaControl({ op: "close" }),
        ]);

        const serveSpans = ended.filter((span) => span.name === "connectNoise.serveMedia");
        expect(serveSpans.map((span) => span.attributes.get("t3.trace.long_lived"))).toEqual([
          true,
          true,
          undefined,
          undefined,
          true,
        ]);
      }),
    ),
);

it.effect(
  "marks connectNoise.browserMedia as a long poll for Noise peer MCP t3_thread_wait, not t3_thread_read",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { ended, tracer } = makeSpanCollector();
        const Ok = Schema.Struct({ ok: Schema.Boolean });
        const toolkit = Toolkit.make(
          Tool.make("t3_thread_wait", { description: "wait", success: Ok }),
          Tool.make("t3_thread_read", { description: "read", success: Ok }),
        );
        let blockTool: "wait" | "read" | null = null;
        let toolEntered: Deferred.Deferred<void> | null = null;
        const router = yield* HttpRouter.make;
        const mcpLayer = McpServer.layerHttp({
          name: "T3 Code",
          version: "0.0.0",
          path: "/mcp",
          protocols: [McpProtocol.v2025_06_18],
          allowSessionTermination: true,
          registrations: McpHttpServer.toolkitRegistration(
            toolkit,
            McpToolAccess.toLayer(toolkit, {
              t3_thread_wait: McpToolAccess.reads(() =>
                Effect.gen(function* () {
                  if (blockTool === "wait" && toolEntered !== null) {
                    yield* Deferred.succeed(toolEntered, undefined);
                    return yield* Effect.never;
                  }
                  return { ok: true };
                }),
              ),
              t3_thread_read: McpToolAccess.reads(() =>
                Effect.gen(function* () {
                  if (blockTool === "read" && toolEntered !== null) {
                    yield* Deferred.succeed(toolEntered, undefined);
                    return yield* Effect.never;
                  }
                  return { ok: true };
                }),
              ),
            }),
          ),
        }).pipe(
          Layer.provide(
            Layer.succeed(
              McpInvocationContext.McpInvocationContext,
              McpInvocationContext.McpInvocationContext.of({
                environmentId: "env-host-b" as never,
                requestNamespace: "peer:test",
                issuedAt: 0,
                thread: undefined,
                capabilities: new Set(["orchestration"]),
                client: {
                  sessionId: "peer-session",
                  label: "Peer A",
                  access: "full-access",
                  linked: true,
                },
              }),
            ),
          ),
          Layer.provide(Layer.succeed(HttpRouter.HttpRouter, router)),
        );
        yield* Layer.build(mcpLayer);

        const peerSessionId = AuthSessionId.make("peer-session");
        const mockAuth = Layer.succeed(
          EnvironmentAuth,
          EnvironmentAuth.of({
            authenticateMcpClient: () =>
              Effect.succeed({
                sessionId: peerSessionId,
                peerLink: true,
              } as never),
          } as never),
        );
        const mockSessions = Layer.succeed(
          SessionStore,
          SessionStore.of({
            awaitInvalidation: () => Effect.never,
          } as never),
        );
        const mockGuest = Layer.succeed(
          GuestShareService,
          GuestShareService.of({
            untilRevoked: () => Effect.never,
          } as never),
        );

        const outerRequest = HttpServerRequest.fromWeb(
          new Request("http://localhost/api/connect/e2ee/v1"),
        );
        Object.defineProperty(outerRequest, "source", {
          value: { socket: { localPort: 3773 } },
          configurable: true,
        });

        const sendPeerMcp = (
          body: unknown,
          extraHeaders: Record<string, string> = {},
          disconnectOn?: Deferred.Deferred<void>,
        ) =>
          Effect.gen(function* () {
            const payload = new TextEncoder().encode(JSON.stringify(body));
            const inputQueue = yield* Queue.unbounded<Uint8Array>();
            const outputFrames: Array<Uint8Array> = [];
            yield* Queue.offer(
              inputQueue,
              encodeNoiseMediaControl({
                op: "http",
                method: "POST",
                path: "/mcp",
                headers: {
                  accept: "application/json, text/event-stream",
                  "content-type": "application/json",
                  "content-length": String(payload.byteLength),
                  ...extraHeaders,
                },
              }),
            );
            yield* Queue.offer(inputQueue, encodeNoiseMediaData(payload));
            yield* Queue.offer(inputQueue, encodeNoiseMediaControl({ op: "end" }));
            const encrypted: Socket.Socket = {
              reader: Effect.succeed({
                pull: Queue.take(inputQueue).pipe(Effect.map((frame) => [frame])),
                upgrade: () => Effect.die("unused"),
              }),
              writer: Effect.succeed({
                write: (chunk: string | Uint8Array | Socket.CloseEvent) =>
                  Effect.sync(() => {
                    if (chunk instanceof Uint8Array) outputFrames.push(chunk);
                  }),
                writeAll: (chunks: Iterable<string | Uint8Array | Socket.CloseEvent>) =>
                  Effect.sync(() => {
                    for (const chunk of chunks) {
                      if (chunk instanceof Uint8Array) outputFrames.push(chunk);
                    }
                  }),
              }),
            } as unknown as Socket.Socket;

            const runMedia = serveNoiseMedia(
              outerRequest,
              { kind: "peer", origin: "https://peer-a.example" },
              encrypted,
              router,
            ).pipe(
              Effect.scoped,
              Effect.withTracer(tracer),
              Effect.provide(Layer.mergeAll(mockAuth, mockSessions, mockGuest)),
            );
            if (disconnectOn !== undefined) {
              yield* Effect.all(
                [
                  runMedia,
                  Deferred.await(disconnectOn).pipe(
                    Effect.andThen(
                      Queue.offer(inputQueue, encodeNoiseMediaControl({ op: "close" })),
                    ),
                  ),
                ],
                { concurrency: "unbounded" },
              );
            } else {
              yield* runMedia;
            }
            return outputFrames;
          });

        const initFrames = yield* sendPeerMcp({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "peer-a", version: "1" },
          },
        });
        const initResponseFrame = initFrames
          .map((frame) => {
            try {
              return JSON.parse(new TextDecoder().decode(frame.subarray(1))) as {
                readonly op?: string;
                readonly headers?: Record<string, string>;
              };
            } catch {
              return null;
            }
          })
          .find((item) => item?.op === "response");
        const mcpSessionId = initResponseFrame?.headers?.["mcp-session-id"];
        expect(mcpSessionId).toBeTruthy();

        const sessionHeaders = {
          "mcp-session-id": mcpSessionId!,
          "mcp-protocol-version": "2025-06-18",
        };
        const waitFrames = yield* sendPeerMcp(
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "t3_thread_wait", arguments: {} },
          },
          sessionHeaders,
        );
        const readFrames = yield* sendPeerMcp(
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "t3_thread_read", arguments: {} },
          },
          sessionHeaders,
        );
        const bodyText = (frames: ReadonlyArray<Uint8Array>) =>
          frames.map((frame) => new TextDecoder().decode(frame.subarray(1))).join("");
        expect(bodyText(waitFrames)).toContain('"ok":true');
        expect(bodyText(readFrames)).toContain('"ok":true');

        // Peer disconnect after t3_thread_wait starts still marks connectNoise.browserMedia as a
        // long poll so the failure stays recorded without polluting slow-span diagnostics.
        toolEntered = yield* Deferred.make<void>();
        blockTool = "wait";
        yield* sendPeerMcp(
          {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "t3_thread_wait", arguments: {} },
          },
          sessionHeaders,
          toolEntered,
        );
        // Negative control: peer disconnect during t3_thread_read must NOT mark long_poll.
        toolEntered = yield* Deferred.make<void>();
        blockTool = "read";
        yield* sendPeerMcp(
          {
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: { name: "t3_thread_read", arguments: {} },
          },
          sessionHeaders,
          toolEntered,
        );
        blockTool = null;

        const mediaSpans = ended.filter((span) => span.name === "connectNoise.browserMedia");
        const serveSpans = ended.filter((span) => span.name === "connectNoise.serveMedia");
        // Order: initialize, t3_thread_wait, t3_thread_read, disconnected wait, disconnected read.
        expect(mediaSpans.map((span) => span.attributes.get("t3.trace.long_poll"))).toEqual([
          undefined,
          true,
          undefined,
          true,
          undefined,
        ]);
        expect(serveSpans.map((span) => span.attributes.get("t3.trace.long_poll"))).toEqual([
          undefined,
          true,
          undefined,
          true,
          undefined,
        ]);

        const disconnectedWaitSpan = mediaSpans[3]!;
        expect(
          disconnectedWaitSpan.status._tag === "Ended" &&
            Exit.isFailure(disconnectedWaitSpan.status.exit),
        ).toBe(true);
        const aggregator = makeTraceDiagnosticsAggregator();
        aggregator.addLine(
          JSON.stringify({
            name: disconnectedWaitSpan.name,
            traceId: disconnectedWaitSpan.traceId,
            spanId: disconnectedWaitSpan.spanId,
            startTimeUnixNano: "1000000000",
            endTimeUnixNano: "2500000000",
            durationMs: 1_500,
            attributes: Object.fromEntries(disconnectedWaitSpan.attributes.entries()),
            exit: { _tag: "Failure", cause: "BrowserMediaClosed" },
          }),
        );
        const diagnostics = aggregator.finish({
          traceFilePath: "memory",
          scannedFilePaths: ["memory"],
          readAt: DateTime.makeUnsafe(10_000),
        });
        expect(diagnostics.failureCount).toBe(1);
        expect(diagnostics.slowSpanCount).toBe(0);
        expect(diagnostics.slowestSpans).toEqual([]);
      }),
    ),
);

it.live(
  "marks connectNoise.browserMedia for SSH-relayed t3_thread_wait disconnects while clearing confirmed upstream rejections",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { ended, tracer } = makeSpanCollector();
        let holdUpstreamRequest = false;
        let upstreamEntered: Deferred.Deferred<void> | null = null;
        const upstreamServer = NodeHttp.createServer((req, res) => {
          const chunks: Array<Buffer> = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => {
            const rawBody = Buffer.concat(chunks).toString("utf8");
            if (holdUpstreamRequest) {
              if (upstreamEntered !== null) {
                Deferred.doneUnsafe(upstreamEntered, Exit.succeed(undefined));
              }
              return;
            }
            const status = rawBody.includes('"trigger-500"') ? 500 : 200;
            res.writeHead(status, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: status === 200 }));
          });
        });
        yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                upstreamServer.listen(0, "127.0.0.1", () => resolve());
              }),
          ),
          () =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  upstreamServer.closeAllConnections?.();
                  upstreamServer.close(() => resolve());
                }),
            ),
        );
        const upstreamAddress = upstreamServer.address();
        if (upstreamAddress === null || typeof upstreamAddress === "string") {
          return yield* Effect.die("Expected TCP upstream server address");
        }
        const upstreamOrigin = `http://127.0.0.1:${upstreamAddress.port}`;

        const bridgeId = SshBridgeId.make("bridge-noise-1");
        const router = yield* HttpRouter.make;
        const mockManager = Layer.succeed(
          ServerSshEnvironmentManager.ServerSshEnvironmentManager,
          ServerSshEnvironmentManager.ServerSshEnvironmentManager.of({
            isBridgeEnabled: (id: SshBridgeId) => Effect.succeed(id === bridgeId),
            verifyBridgePeerToken: (secret: string, id: SshBridgeId) =>
              Effect.succeed(
                secret === "t3br_valid_peer_token" && id === bridgeId
                  ? Option.some({ tokenId: "tok-1" as never, label: "Peer A" })
                  : Option.none(),
              ),
            awaitBridgeInvalidation: () => Effect.never,
            ensureBridgeUpstream: () =>
              Effect.succeed({
                httpBaseUrl: upstreamOrigin,
                wsBaseUrl: `ws://127.0.0.1:${upstreamAddress.port}`,
              } as never),
            trackActiveConnection: () => Effect.void,
            invalidateTunnel: () => Effect.void,
          } as never),
        );
        const mockSessions = Layer.succeed(
          SessionStore,
          SessionStore.of({
            awaitInvalidation: () => Effect.never,
          } as never),
        );
        const mockTickets = Layer.succeed(
          SshBridgeTickets.SshBridgeTickets,
          SshBridgeTickets.SshBridgeTickets.of({
            verify: () => Effect.succeedNone,
          } as never),
        );
        const mockAuth = Layer.succeed(EnvironmentAuth, EnvironmentAuth.of({} as never));
        const mockGuest = Layer.succeed(
          GuestShareService,
          GuestShareService.of({
            untilRevoked: () => Effect.never,
          } as never),
        );

        yield* Layer.build(
          SshBridgeProxy.layer.pipe(
            HttpRouter.provideRequest(Layer.mergeAll(mockManager, mockSessions, mockTickets)),
            Layer.provide(Layer.succeed(HttpRouter.HttpRouter, router)),
          ),
        );

        const outerRequest = HttpServerRequest.fromWeb(
          new Request("http://localhost/api/connect/e2ee/v1"),
        );
        Object.defineProperty(outerRequest, "source", {
          value: { socket: { localPort: 3773 } },
          configurable: true,
        });
        const bridgeMcpPath = `${buildSshBridgePathPrefix(bridgeId)}/mcp`;

        const sendBridgedPeerMcp = (body: unknown, disconnectOn?: Deferred.Deferred<void>) =>
          Effect.gen(function* () {
            const payload = new TextEncoder().encode(JSON.stringify(body));
            const inputQueue = yield* Queue.unbounded<Uint8Array>();
            yield* Queue.offer(
              inputQueue,
              encodeNoiseMediaControl({
                op: "http",
                method: "POST",
                path: bridgeMcpPath,
                headers: {
                  accept: "application/json, text/event-stream",
                  "content-type": "application/json",
                  "content-length": String(payload.byteLength),
                  [SSH_BRIDGE_AUTH_HEADER]: "Bearer t3br_valid_peer_token",
                },
              }),
            );
            yield* Queue.offer(inputQueue, encodeNoiseMediaData(payload));
            yield* Queue.offer(inputQueue, encodeNoiseMediaControl({ op: "end" }));
            const encrypted: Socket.Socket = {
              reader: Effect.succeed({
                pull: Queue.take(inputQueue).pipe(Effect.map((frame) => [frame])),
                upgrade: () => Effect.die("unused"),
              }),
              writer: Effect.succeed({
                write: () => Effect.void,
                writeAll: () => Effect.void,
              }),
            } as unknown as Socket.Socket;

            const runMedia = serveNoiseMedia(
              outerRequest,
              { kind: "peer", origin: "https://peer-a.example" },
              encrypted,
              router,
            ).pipe(
              Effect.scoped,
              Effect.withTracer(tracer),
              Effect.provide(
                Layer.mergeAll(mockAuth, mockSessions, mockGuest, mockManager, mockTickets),
              ),
            );
            if (disconnectOn !== undefined) {
              yield* Effect.all(
                [
                  runMedia,
                  Deferred.await(disconnectOn).pipe(
                    Effect.andThen(
                      Queue.offer(inputQueue, encodeNoiseMediaControl({ op: "close" })),
                    ),
                  ),
                ],
                { concurrency: "unbounded" },
              );
            } else {
              yield* runMedia;
            }
          });

        // 1. Successful SSH-relayed t3_thread_wait marks connectNoise.browserMedia as long_poll.
        yield* sendBridgedPeerMcp({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "t3_thread_wait", arguments: { threadId: "t-1" } },
        });

        // 2. Peer disconnect while upstream t3_thread_wait is running before headers return
        // keeps t3.trace.long_poll = true so the failure is counted without a false slow span.
        upstreamEntered = yield* Deferred.make<void>();
        holdUpstreamRequest = true;
        yield* sendBridgedPeerMcp(
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "t3_thread_wait", arguments: { threadId: "t-1" } },
          },
          upstreamEntered,
        );

        // 3. Confirmed upstream 500 rejection clears the pending long_poll marker.
        holdUpstreamRequest = false;
        yield* sendBridgedPeerMcp({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "t3_thread_wait", arguments: { threadId: "trigger-500" } },
        });

        // 4. Negative control: peer disconnect during relayed t3_thread_read stays unmarked.
        upstreamEntered = yield* Deferred.make<void>();
        holdUpstreamRequest = true;
        yield* sendBridgedPeerMcp(
          {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "t3_thread_read", arguments: { threadId: "t-1" } },
          },
          upstreamEntered,
        );
        holdUpstreamRequest = false;

        const mediaSpans = ended.filter((span) => span.name === "connectNoise.browserMedia");
        expect(mediaSpans.map((span) => span.attributes.get("t3.trace.long_poll"))).toEqual([
          true,
          true,
          undefined,
          undefined,
        ]);

        const disconnectedRelayWaitSpan = mediaSpans[1]!;
        const disconnectedRelayReadSpan = mediaSpans[3]!;
        expect(
          disconnectedRelayWaitSpan.status._tag === "Ended" &&
            Exit.isFailure(disconnectedRelayWaitSpan.status.exit),
        ).toBe(true);
        expect(
          disconnectedRelayReadSpan.status._tag === "Ended" &&
            Exit.isFailure(disconnectedRelayReadSpan.status.exit),
        ).toBe(true);
        const aggregator = makeTraceDiagnosticsAggregator();
        aggregator.addLine(
          JSON.stringify({
            name: disconnectedRelayWaitSpan.name,
            traceId: disconnectedRelayWaitSpan.traceId,
            spanId: disconnectedRelayWaitSpan.spanId,
            startTimeUnixNano: "1000000000",
            endTimeUnixNano: "2163000000",
            durationMs: 1_163,
            attributes: Object.fromEntries(disconnectedRelayWaitSpan.attributes.entries()),
            exit: { _tag: "Failure", cause: "BrowserMediaClosed" },
          }),
        );
        const diagnostics = aggregator.finish({
          traceFilePath: "memory",
          scannedFilePaths: ["memory"],
          readAt: DateTime.makeUnsafe(10_000),
        });
        expect(diagnostics.failureCount).toBe(1);
        expect(diagnostics.slowSpanCount).toBe(0);
        expect(diagnostics.slowestSpans).toEqual([]);
      }),
    ),
);
