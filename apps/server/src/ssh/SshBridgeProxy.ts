import {
  AuthOrchestrationReadScope,
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
  PEER_LINK_THREAD_STREAM_ROUTE,
  SSH_BRIDGE_ASSET_SEGMENT,
  SSH_BRIDGE_AUTH_HEADER,
  SSH_BRIDGE_AUTH_STATUS_HEADER,
  SSH_BRIDGE_MARKER_HEADER,
  SSH_BRIDGE_ROUTE_PREFIX,
  SSH_BRIDGE_TICKET_QUERY_PARAM,
  SshBridgeId,
} from "@t3tools/contracts";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Pull from "effect/Pull";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
  HttpClient,
  HttpClientRequest,
  HttpMethod,
  HttpRouter,
  type HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as Socket from "effect/socket/Socket";

import { noiseHttpSession } from "../auth/noiseHttp.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { allowLongUpload } from "../httpResponseErrorGuard.ts";
import { isPeerRequest, NoisePeerLongPoll, PeerTrust } from "../peer/noiseTrust.ts";
import { requestUrl } from "../requestUrl.ts";
import * as ServerSshEnvironmentManager from "./ServerSshEnvironmentManager.ts";
import * as SshBridgeTickets from "./SshBridgeTickets.ts";

const decodeBridgeId = Schema.decodeUnknownOption(SshBridgeId);

const ALLOWED_WS_INNER_PATHS: ReadonlyArray<RegExp> = [
  /^\/ws$/,
  /^\/ws\/voice$/,
  /^\/api\/preview\/tunnel$/,
  /^\/api\/preview-stream\/ws$/,
  /^\/api\/device-hub\/.+$/,
];

const QUERY_TICKET_HTTP_PATHS: ReadonlyArray<RegExp> = [
  /^\/api\/device-hub(?:\/|$)/,
  /^\/api\/preview-stream\/upload$/,
  /^\/api\/preview-stream\/download$/,
];

const unauthorizedBridge = () =>
  HttpServerResponse.text("Unauthorized", {
    status: 401,
    headers: { [SSH_BRIDGE_AUTH_STATUS_HEADER]: "invalid" },
  });

const PEER_LINK_GET_PATHS = new Set<string>([
  "/.well-known/t3/environment",
  PEER_LINK_THREAD_STREAM_ROUTE,
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
]);

const PEER_LINK_POST_PATHS = new Set<string>([
  "/oauth/mcp/register",
  "/oauth/mcp/decision",
  "/oauth/mcp/token",
  "/oauth/mcp/revoke",
  "/mcp",
  "/api/peer-link/client-pairing",
  "/peer/tags/sync",
  "/peer/skills/sync",
]);
const PEER_LINK_SKILLS_BLOB_PATH =
  /^\/peer\/skills\/blob\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function isBridgePeerLinkInnerRoute(method: string, innerPath: string): boolean {
  if (method === "GET") {
    return PEER_LINK_GET_PATHS.has(innerPath) || PEER_LINK_SKILLS_BLOB_PATH.test(innerPath);
  }
  if (method === "POST") {
    return (
      PEER_LINK_POST_PATHS.has(innerPath) || /^\/api\/attachments\/upload\/[^/]+$/.test(innerPath)
    );
  }
  return false;
}

const DROPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
  "cookie",
  "content-length",
  "accept-encoding",
  SSH_BRIDGE_AUTH_HEADER,
]);

const DROPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-encoding",
  "set-cookie",
  "clear-site-data",
]);

const MAX_WS_REJECTION_BODY_BYTES = 64 * 1024;
const WS_REJECTION_BODY_TIMEOUT_MS = 2_000;

const filterProxyResponseHeaders = (
  rawHeaders: Readonly<Record<string, string | ReadonlyArray<string> | undefined>>,
  options?: { readonly dropContentLength?: boolean },
): Record<string, string> => {
  const responseHeaders: Record<string, string> = {};
  const hasContentEncoding = rawHeaders["content-encoding"] !== undefined;
  for (const [name, value] of Object.entries(rawHeaders)) {
    const lower = name.toLowerCase();
    if (
      DROPPED_RESPONSE_HEADERS.has(lower) ||
      lower.startsWith("access-control-") ||
      (lower === "content-length" && (hasContentEncoding || options?.dropContentLength === true)) ||
      value === undefined
    ) {
      continue;
    }
    responseHeaders[lower] = typeof value === "string" ? value : value.join(", ");
  }
  return responseHeaders;
};

const isWebSocketUpgrade = (request: HttpServerRequest.HttpServerRequest): boolean =>
  request.headers.upgrade?.toLowerCase() === "websocket";

const extractBearerHeader = (value: string | undefined): string | null => {
  if (value === undefined) return null;
  const match = /^Bearer\s+(.+)$/iu.exec(value.trim());
  return match?.[1]?.trim() || null;
};

interface ParsedBridgePath {
  readonly bridgeId: SshBridgeId;
  readonly assetTicket: string | null;
  readonly innerPath: string;
}

function parseBridgeRequestPath(rawRequestUrl: string): ParsedBridgePath | null {
  const rawPathname = rawRequestUrl.split("?", 1)[0] ?? "";
  if (!rawPathname.startsWith(`${SSH_BRIDGE_ROUTE_PREFIX}/`)) return null;
  if (rawPathname.includes("//") || rawPathname.includes("\\")) return null;
  // Reject encoded path separators or dots in directory segments before normalization.
  const directoryPortion = rawPathname.slice(0, rawPathname.lastIndexOf("/") + 1);
  if (/[%](?:2f|5c|2e|25)/iu.test(directoryPortion) || /%(?:2f|5c)/iu.test(rawPathname)) {
    return null;
  }
  const rest = rawPathname.slice(`${SSH_BRIDGE_ROUTE_PREFIX}/`.length);
  const rawSegments = rest.split("/");
  if (
    rawSegments.some(
      (segment) => segment === "." || segment === ".." || /^(?:\.|%2e)+$/iu.test(segment),
    )
  ) {
    return null;
  }

  const firstSlash = rest.indexOf("/");
  const rawBridgeId = firstSlash === -1 ? rest : rest.slice(0, firstSlash);
  const bridgeId = decodeBridgeId(rawBridgeId);
  if (Option.isNone(bridgeId)) return null;

  const afterId = firstSlash === -1 ? "/" : rest.slice(firstSlash);

  // Asset path-segment ticket form: /api/ssh-bridge/:bridgeId/a/:assetTicket/api/assets/...
  if (afterId.startsWith(`/${SSH_BRIDGE_ASSET_SEGMENT}/`)) {
    const assetRest = afterId.slice(`/${SSH_BRIDGE_ASSET_SEGMENT}/`.length);
    const ticketSlash = assetRest.indexOf("/");
    if (ticketSlash <= 0) return null;
    const assetTicket = assetRest.slice(0, ticketSlash);
    const innerPath = assetRest.slice(ticketSlash);
    if (!innerPath.startsWith("/api/assets/")) return null;
    return { bridgeId: bridgeId.value, assetTicket, innerPath };
  }

  // Forbid nested bridge chaining (`C -> A -> A2 -> B`).
  if (afterId === SSH_BRIDGE_ROUTE_PREFIX || afterId.startsWith(`${SSH_BRIDGE_ROUTE_PREFIX}/`)) {
    return null;
  }

  return { bridgeId: bridgeId.value, assetTicket: null, innerPath: afterId || "/" };
}

const pumpReader =
  /* Frame pumping runs continuously; a span per frame stream adds no diagnostic value. */
  Effect.fnUntraced(function* (source: Socket.Reader, sink: Socket.Writer) {
    while (true) {
      yield* sink.writeAll(yield* source.pull);
    }
  });

const buildForwardedHeaders = (input: {
  readonly request: HttpServerRequest.HttpServerRequest;
  readonly outerUrl: URL;
  readonly upstreamOrigin: string;
  readonly noiseClient: boolean;
  readonly noisePeerOrigin: string | undefined;
}): Record<string, string> => {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.request.headers)) {
    const lower = name.toLowerCase();
    if (DROPPED_REQUEST_HEADERS.has(lower) || value === undefined) continue;
    headers[lower] = value;
  }
  // Mark every proxied request so Host B never treats SSH loopback traffic as a local/direct client.
  headers[SSH_BRIDGE_MARKER_HEADER] = "1";
  headers.forwarded = headers.forwarded
    ? `${headers.forwarded}, for=_t3sshbridge`
    : "for=_t3sshbridge";
  if (input.noisePeerOrigin !== undefined) {
    const parsedOrigin = URL.parse(input.noisePeerOrigin);
    if (parsedOrigin !== null) {
      headers.host = parsedOrigin.host;
      headers["x-forwarded-proto"] = parsedOrigin.protocol === "https:" ? "https" : "http";
      return headers;
    }
  }
  if (input.noiseClient) {
    const rawHost = input.request.headers.host;
    headers.host =
      rawHost && !rawHost.endsWith(".invalid") ? rawHost : new URL(input.upstreamOrigin).host;
    headers["x-forwarded-proto"] = "https";
    return headers;
  }
  if (input.request.headers.host) {
    headers.host = input.request.headers.host;
  }
  headers["x-forwarded-proto"] =
    input.outerUrl.protocol === "https:"
      ? "https"
      : input.request.headers["x-forwarded-proto"] === "https"
        ? "https"
        : "http";
  return headers;
};

const proxyWebSocket = Effect.fn("SshBridgeProxy.proxyWebSocket")(function* (
  request: HttpServerRequest.HttpServerRequest,
  upstreamUrl: string,
  headers: Readonly<Record<string, string>>,
  invalidated: Effect.Effect<void>,
  bridgeId: SshBridgeId,
  onUpgraded?: () => void,
) {
  const manager = yield* ServerSshEnvironmentManager.ServerSshEnvironmentManager;
  const transport = NodeHttpServerRequest.toIncomingMessage(request).socket;
  const protocols = (request.headers["sec-websocket-protocol"] ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  const unavailableResponse = () =>
    HttpServerResponse.jsonUnsafe(
      {
        error: "ssh_bridge_upstream_unavailable",
        message: "Could not open bridged WebSocket to the remote SSH environment.",
      },
      { status: 502 },
    );

  return yield* Effect.scoped(
    Effect.gen(function* () {
      yield* manager.trackActiveConnection(bridgeId);
      interface RejectedUpstreamResponse {
        readonly status: number;
        readonly headers: Record<string, string>;
        readonly bodyPromise: Promise<Uint8Array>;
        readonly abort: () => void;
      }
      let activeRejection: RejectedUpstreamResponse | null = null;
      let resolveRejectionStarted: ((rejected: RejectedUpstreamResponse) => void) | undefined;
      const rejectionStarted = new Promise<RejectedUpstreamResponse>((resolve) => {
        resolveRejectionStarted = resolve;
      });

      const ws = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const socket =
            protocols.length > 0
              ? new NodeWS.WebSocket(upstreamUrl, protocols, { headers: { ...headers } })
              : new NodeWS.WebSocket(upstreamUrl, { headers: { ...headers } });
          // Closing before the handshake finishes emits an error after Socket's listeners are gone.
          socket.on("error", () => undefined);
          socket.on("unexpected-response", (_req, res) => {
            const status = res.statusCode ?? 502;
            const responseHeaders = filterProxyResponseHeaders(res.headers, {
              dropContentLength: true,
            });
            const chunks: Array<Buffer> = [];
            let totalBytes = 0;
            let settled = false;
            let resolveBody: ((body: Uint8Array) => void) | undefined;
            const bodyPromise = new Promise<Uint8Array>((resolve) => {
              resolveBody = resolve;
            });
            const finish = () => {
              if (settled) return;
              settled = true;
              resolveBody?.(
                chunks.length === 0 ? new Uint8Array(0) : Buffer.concat(chunks, totalBytes),
              );
              res.destroy();
              socket.terminate();
            };
            res.on("data", (chunk: Buffer | string) => {
              const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
              const remaining = MAX_WS_REJECTION_BODY_BYTES - totalBytes;
              if (remaining > 0) {
                const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
                chunks.push(slice);
                totalBytes += slice.length;
              }
              if (totalBytes >= MAX_WS_REJECTION_BODY_BYTES) {
                finish();
              }
            });
            res.once("end", finish);
            res.once("close", finish);
            res.once("error", finish);
            activeRejection = {
              status,
              headers: responseHeaders,
              bodyPromise,
              abort: finish,
            };
            resolveRejectionStarted?.(activeRejection);
          });
          return socket;
        }),
        (socket) =>
          Effect.sync(() => {
            activeRejection?.abort();
            if (
              socket.readyState === NodeWS.WebSocket.CONNECTING ||
              socket.readyState === NodeWS.WebSocket.OPEN
            ) {
              socket.terminate();
            }
          }),
      );

      const upstream = yield* Socket.fromWebSocket(Effect.succeed(ws), {
        openTimeout: "10 seconds",
      });
      // Acquire upstream.reader before upgrading the client so Host B's HTTP rejection (such as
      // /api/preview/tunnel returning 404 with x-t3-tunnel-port-refused) forwards intact instead
      // of turning into a 502 and invalidating a healthy SSH tunnel.
      const dialed = yield* Effect.raceFirst(
        Effect.raceFirst(
          upstream.reader.pipe(
            Effect.result,
            Effect.map((result) => ({ _tag: "reader" as const, result })),
          ),
          Effect.promise(() => rejectionStarted).pipe(
            Effect.map((rejected) => ({ _tag: "rejected" as const, rejected })),
          ),
        ),
        invalidated.pipe(
          Effect.andThen(invalidationResponse(manager, bridgeId)),
          Effect.map((response) => ({ _tag: "invalidated" as const, response })),
        ),
      );
      const forwardRejection = (rejected: RejectedUpstreamResponse) =>
        Effect.promise(() => rejected.bodyPromise).pipe(
          Effect.timeoutOption(`${WS_REJECTION_BODY_TIMEOUT_MS} millis`),
          Effect.ensuring(Effect.sync(() => rejected.abort())),
          Effect.map(Option.getOrElse(() => new Uint8Array(0))),
          Effect.map((body) =>
            HttpServerResponse.uint8Array(body, {
              status: rejected.status,
              headers: rejected.headers,
              ...(rejected.headers["content-type"]
                ? { contentType: rejected.headers["content-type"] }
                : {}),
            }),
          ),
        );
      if (dialed._tag === "invalidated") {
        return dialed.response;
      }
      if (dialed._tag === "rejected") {
        return yield* forwardRejection(dialed.rejected);
      }
      if (Result.isFailure(dialed.result)) {
        if (activeRejection !== null) {
          return yield* forwardRejection(activeRejection);
        }
        yield* manager.invalidateTunnel(bridgeId);
        return unavailableResponse();
      }
      const upstreamReader = dialed.result.success;
      const writeToUpstream = yield* upstream.writer;
      const client = yield* request.upgrade;
      const clientReader = yield* client.reader;
      const writeToClient = yield* client.writer;
      onUpgraded?.();
      yield* Effect.annotateCurrentSpan("t3.trace.long_lived", true);
      yield* Effect.raceFirst(
        Effect.raceFirst(
          pumpReader(upstreamReader, writeToClient),
          pumpReader(clientReader, writeToUpstream),
        ),
        invalidated,
      ).pipe(Effect.ensuring(Effect.sync(() => transport.destroy())), Effect.ignoreCause);
      return HttpServerResponse.empty();
    }),
  ).pipe(Effect.orElseSucceed(unavailableResponse));
});

const invalidationResponse = (
  manager: ServerSshEnvironmentManager.ServerSshEnvironmentManager["Service"],
  bridgeId: SshBridgeId,
) =>
  manager
    .isBridgeEnabled(bridgeId)
    .pipe(
      Effect.map((enabled) =>
        enabled ? unauthorizedBridge() : HttpServerResponse.text("Not Found", { status: 404 }),
      ),
    );

const MAX_MCP_LONG_POLL_INSPECT_BYTES = 64 * 1024;

function isMcpThreadWaitBody(bytes: Uint8Array): boolean {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof parsed !== "object" || parsed === null) return false;
    const record = parsed as Record<string, unknown>;
    if (record.method !== "tools/call") return false;
    const params = record.params;
    if (typeof params !== "object" || params === null) return false;
    const paramsRecord = params as Record<string, unknown>;
    if (paramsRecord.name === "t3_thread_wait") return true;
    if (
      paramsRecord.name === "tool_call" &&
      typeof paramsRecord.arguments === "object" &&
      paramsRecord.arguments !== null &&
      !Array.isArray(paramsRecord.arguments)
    ) {
      const nestedName = (paramsRecord.arguments as Record<string, unknown>).name;
      return typeof nestedName === "string" && nestedName.trim() === "t3_thread_wait";
    }
    return false;
  } catch {
    return false;
  }
}

type InspectedMcpBody =
  | { readonly _tag: "buffered"; readonly body: Uint8Array; readonly isLongPoll: boolean }
  | {
      readonly _tag: "stream";
      readonly stream: Stream.Stream<Uint8Array, HttpServerError.HttpServerError>;
      readonly close: Effect.Effect<void>;
    };

const concatBytes = (chunks: ReadonlyArray<Uint8Array>, totalBytes: number): Uint8Array => {
  if (chunks.length === 1) return chunks[0]!;
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
};

const inspectMcpRequestBody =
  /* Runs directly inside SshBridgeProxy.proxyHttp; a separate body-peek span adds noise. */
  Effect.fnUntraced(function* (
    bodyStream: Stream.Stream<Uint8Array, HttpServerError.HttpServerError>,
    maxBytes: number,
  ) {
    const pullScope = yield* Scope.fork(yield* Effect.scope);
    const closeScope = Scope.close(pullScope, Exit.void);
    return yield* Effect.gen(function* () {
      const pull = yield* Stream.toPull(bodyStream).pipe(Scope.provide(pullScope));
      const prefixChunks: Array<Uint8Array> = [];
      let totalBytes = 0;
      while (true) {
        const exit = yield* Effect.exit(pull);
        if (Exit.isFailure(exit)) {
          const done = Pull.filterDone(exit.cause);
          if (Result.isSuccess(done)) {
            yield* closeScope;
            const body = concatBytes(prefixChunks, totalBytes);
            return {
              _tag: "buffered" as const,
              body,
              isLongPoll: isMcpThreadWaitBody(body),
            } satisfies InspectedMcpBody;
          }
          yield* closeScope;
          return yield* Effect.failCause(done.failure);
        }
        for (const chunk of exit.value) {
          prefixChunks.push(chunk);
          totalBytes += chunk.byteLength;
        }
        if (totalBytes > maxBytes) {
          const resumed = Stream.concat(
            Stream.fromArray(prefixChunks),
            Stream.fromPull(Effect.succeed(pull)),
          ).pipe(Stream.ensuring(closeScope));
          return {
            _tag: "stream" as const,
            stream: resumed,
            close: closeScope,
          } satisfies InspectedMcpBody;
        }
      }
    }).pipe(Effect.onInterrupt(() => closeScope));
  });

const proxyHttp = Effect.fn("SshBridgeProxy.proxyHttp")(function* (
  httpClient: HttpClient.HttpClient,
  request: HttpServerRequest.HttpServerRequest,
  upstreamUrl: string,
  headers: Readonly<Record<string, string>>,
  invalidated: Effect.Effect<void>,
  bridgeId: SshBridgeId,
  innerPath: string,
  onLongPoll?: () => void,
) {
  const manager = yield* ServerSshEnvironmentManager.ServerSshEnvironmentManager;
  const method = request.method;
  if (!HttpMethod.isHttpMethod(method)) {
    return HttpServerResponse.text("Method Not Allowed", { status: 405 });
  }
  if (method === "POST" || method === "PUT") {
    const incoming = NodeHttpServerRequest.toIncomingMessage(request);
    if (incoming?.socket !== undefined) {
      allowLongUpload(incoming);
    }
  }
  const shouldInspectMcpBody = (() => {
    if (method !== "POST" || innerPath !== "/mcp") return false;
    const rawContentLength = request.headers["content-length"];
    if (rawContentLength === undefined) return true;
    const contentLength = Number(rawContentLength);
    return !Number.isFinite(contentLength) || contentLength <= MAX_MCP_LONG_POLL_INSPECT_BYTES;
  })();

  const setNoisePeerLongPoll = yield* NoisePeerLongPoll;
  const scopedClient = HttpClient.withScope(httpClient);
  // Node's native http.request preserves the forwarded Host header (which Fetch/Undici overwrites)
  // and never follows upstream redirects.
  const forwardRequest = Effect.gen(function* () {
    let inspected: InspectedMcpBody | null = null;
    if (shouldInspectMcpBody) {
      const readBody = yield* inspectMcpRequestBody(
        request.stream,
        MAX_MCP_LONG_POLL_INSPECT_BYTES,
      ).pipe(Effect.result);
      if (Result.isFailure(readBody)) {
        return HttpServerResponse.text("Bad Request", { status: 400 });
      }
      inspected = readBody.success;
    }
    const isMcpLongPoll = inspected?._tag === "buffered" && inspected.isLongPoll;
    const closeInspectScope = inspected?._tag === "stream" ? inspected.close : Effect.void;
    const upstreamRequest = HttpClientRequest.make(method)(upstreamUrl).pipe(
      HttpClientRequest.setHeaders(headers),
      method === "GET" || method === "HEAD"
        ? (self) => self
        : inspected?._tag === "buffered"
          ? HttpClientRequest.bodyUint8Array(inspected.body, request.headers["content-type"])
          : HttpClientRequest.bodyStream(
              inspected?._tag === "stream" ? inspected.stream : request.stream,
              {
                contentType: request.headers["content-type"],
              },
            ),
    );
    if (isMcpLongPoll) {
      setNoisePeerLongPoll?.(true);
    }
    const executeUpstream = scopedClient.execute(upstreamRequest);
    const upstreamResponse = yield* (
      isMcpLongPoll
        ? Effect.annotateSpans(executeUpstream, "t3.trace.long_poll", true)
        : executeUpstream
    ).pipe(
      Effect.tapError((error) => {
        if (isMcpLongPoll) {
          setNoisePeerLongPoll?.(false);
        }
        return error.reason._tag === "TransportError"
          ? manager.invalidateTunnel(bridgeId)
          : Effect.void;
      }),
      Effect.onError(() => closeInspectScope),
      Effect.orElseSucceed(() =>
        HttpServerResponse.jsonUnsafe(
          {
            error: "ssh_bridge_upstream_unavailable",
            message: "The bridged SSH environment did not answer.",
          },
          { status: 502 },
        ),
      ),
    );
    if (HttpServerResponse.isHttpServerResponse(upstreamResponse)) {
      return upstreamResponse;
    }
    return { response: upstreamResponse, isMcpLongPoll };
  });

  const outcome = yield* Effect.raceFirst(
    forwardRequest,
    invalidated.pipe(Effect.andThen(invalidationResponse(manager, bridgeId))),
  );
  if (HttpServerResponse.isHttpServerResponse(outcome)) {
    setNoisePeerLongPoll?.(false);
    return outcome;
  }
  const { response, isMcpLongPoll } = outcome;
  if (isMcpLongPoll && response.status === 200) {
    yield* Effect.annotateCurrentSpan("t3.trace.long_poll", true);
    onLongPoll?.();
  } else if (isMcpLongPoll) {
    setNoisePeerLongPoll?.(false);
  }
  const responseHeaders = filterProxyResponseHeaders(response.headers);
  const trackedBody = Stream.unwrap(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* manager.trackActiveConnection(bridgeId).pipe(Scope.provide(scope));
      return response.stream.pipe(
        Stream.interruptWhen(invalidated),
        Stream.ensuring(Scope.close(scope, Exit.void)),
      );
    }),
  );
  return HttpServerResponse.stream(trackedBody, {
    status: response.status,
    headers: responseHeaders,
    ...(responseHeaders["content-type"] ? { contentType: responseHeaders["content-type"] } : {}),
  });
});

const makeHandler = Effect.fn("SshBridgeProxy.handle")(function* (
  nodeHttpClient: HttpClient.HttpClient,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const parsed = parseBridgeRequestPath(request.url);
  if (parsed === null) {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }
  if (request.method === "CONNECT") {
    return HttpServerResponse.text("Method Not Allowed", { status: 405 });
  }
  const url = requestUrl(request);
  if (Option.isNone(url)) {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }

  const upgrade = isWebSocketUpgrade(request);
  if (parsed.assetTicket !== null) {
    if (upgrade || (request.method !== "GET" && request.method !== "HEAD")) {
      return HttpServerResponse.text("Method Not Allowed", { status: 405 });
    }
  } else if (upgrade && !ALLOWED_WS_INNER_PATHS.some((pattern) => pattern.test(parsed.innerPath))) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  // Gate 1: Verify the target exists and explicitly enables bridging BEFORE touching SSH.
  const manager = yield* ServerSshEnvironmentManager.ServerSshEnvironmentManager;
  const enabled = yield* manager.isBridgeEnabled(parsed.bridgeId);
  if (!enabled) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  // Gate 2: Authenticate outer caller BEFORE waking the SSH tunnel.
  const sessions = yield* SessionStore.SessionStore;
  const tickets = yield* SshBridgeTickets.SshBridgeTickets;
  const peerTrust = yield* PeerTrust;
  const noiseSession = noiseHttpSession(request);
  const fromNoisePeer = isPeerRequest(request);

  let invalidated: Effect.Effect<void>;
  if (parsed.assetTicket !== null) {
    const verified = yield* tickets.verify(parsed.assetTicket, {
      bridgeId: parsed.bridgeId,
      kind: "asset",
    });
    if (Option.isNone(verified)) {
      return unauthorizedBridge();
    }
    const active = yield* sessions
      .isSessionActive(verified.value.sessionId)
      .pipe(Effect.orElseSucceed(() => false));
    if (!active) {
      return unauthorizedBridge();
    }
    invalidated = Effect.raceFirst(
      sessions.awaitInvalidation(verified.value.sessionId).pipe(Effect.ignore),
      manager.awaitBridgeInvalidation(parsed.bridgeId),
    );
  } else if (noiseSession !== undefined) {
    if (!noiseSession.scopes.includes(AuthOrchestrationReadScope)) {
      return HttpServerResponse.text("Forbidden", { status: 403 });
    }
    const active = yield* sessions
      .isSessionActive(noiseSession.sessionId)
      .pipe(Effect.orElseSucceed(() => false));
    if (!active) {
      return unauthorizedBridge();
    }
    invalidated = Effect.raceFirst(
      sessions
        .awaitInvalidation(noiseSession.sessionId, noiseSession.proofKeyThumbprint)
        .pipe(Effect.ignore),
      manager.awaitBridgeInvalidation(parsed.bridgeId),
    );
  } else {
    const headerSecret = extractBearerHeader(request.headers[SSH_BRIDGE_AUTH_HEADER]);
    const allowQueryTicket =
      upgrade || QUERY_TICKET_HTTP_PATHS.some((pattern) => pattern.test(parsed.innerPath));
    const querySecret = allowQueryTicket
      ? (url.value.searchParams.get(SSH_BRIDGE_TICKET_QUERY_PARAM)?.trim() ?? null)
      : null;
    if (headerSecret === null && querySecret === null) {
      return unauthorizedBridge();
    }
    if (headerSecret !== null && headerSecret.startsWith("t3br_")) {
      if (upgrade) {
        return HttpServerResponse.text("Forbidden", { status: 403 });
      }
      const verifiedPeer = yield* manager.verifyBridgePeerToken(headerSecret, parsed.bridgeId);
      if (Option.isNone(verifiedPeer)) {
        return unauthorizedBridge();
      }
      if (!isBridgePeerLinkInnerRoute(request.method, parsed.innerPath)) {
        return HttpServerResponse.text("Forbidden", { status: 403 });
      }
      invalidated = manager.awaitBridgeInvalidation(parsed.bridgeId, verifiedPeer.value.tokenId);
    } else {
      const ticketSecret = headerSecret ?? querySecret;
      if (ticketSecret === null) {
        return unauthorizedBridge();
      }
      const verified = yield* tickets.verify(ticketSecret, {
        bridgeId: parsed.bridgeId,
        kind: "api",
      });
      if (Option.isNone(verified)) {
        return unauthorizedBridge();
      }
      const active = yield* sessions
        .isSessionActive(verified.value.sessionId)
        .pipe(Effect.orElseSucceed(() => false));
      if (!active) {
        return unauthorizedBridge();
      }
      invalidated = Effect.raceFirst(
        sessions.awaitInvalidation(verified.value.sessionId).pipe(Effect.ignore),
        manager.awaitBridgeInvalidation(parsed.bridgeId),
      );
    }
  }

  // Gate 3: Resolve or wake the managed loopback SSH tunnel for this target.
  // Race against revocation/disable so a caller revoked during a cold wakeup never reaches Host B.
  const upstream = yield* Effect.raceFirst(
    manager.ensureBridgeUpstream(parsed.bridgeId).pipe(
      Effect.catch((error) =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            {
              error: "ssh_bridge_upstream_unavailable",
              message: error.message,
            },
            {
              status:
                error.reason === "bridge_disabled" || error.reason === "not_found" ? 404 : 502,
            },
          ),
        ),
      ),
    ),
    invalidated.pipe(Effect.andThen(invalidationResponse(manager, parsed.bridgeId))),
  );
  if (HttpServerResponse.isHttpServerResponse(upstream)) {
    return upstream;
  }

  const upstreamSearch = new URLSearchParams(url.value.search);
  upstreamSearch.delete(SSH_BRIDGE_TICKET_QUERY_PARAM);
  const search = upstreamSearch.size > 0 ? `?${upstreamSearch.toString()}` : "";
  const forwardedHeaders = buildForwardedHeaders({
    request,
    outerUrl: url.value,
    upstreamOrigin: upstream.httpBaseUrl,
    noiseClient: noiseSession !== undefined,
    noisePeerOrigin: fromNoisePeer ? peerTrust?.origin : undefined,
  });

  if (upgrade) {
    const wsUrl = `${upstream.wsBaseUrl.replace(/\/+$/u, "")}${parsed.innerPath}${search}`;
    let upgraded = false;
    const response = yield* proxyWebSocket(
      request,
      wsUrl,
      forwardedHeaders,
      invalidated,
      parsed.bridgeId,
      () => {
        upgraded = true;
      },
    );
    if (upgraded) {
      yield* Effect.annotateCurrentSpan("t3.trace.long_lived", true);
    }
    return response;
  }
  const httpUrl = `${upstream.httpBaseUrl.replace(/\/+$/u, "")}${parsed.innerPath}${search}`;
  let longPoll = false;
  const response = yield* proxyHttp(
    nodeHttpClient,
    request,
    httpUrl,
    forwardedHeaders,
    invalidated,
    parsed.bridgeId,
    parsed.innerPath,
    () => {
      longPoll = true;
    },
  );
  if (longPoll) {
    yield* Effect.annotateCurrentSpan("t3.trace.long_poll", true);
  }
  return response;
});

export const layer = Layer.unwrap(
  Effect.map(HttpClient.HttpClient, (nodeHttpClient) =>
    HttpRouter.add("*", `${SSH_BRIDGE_ROUTE_PREFIX}/*`, makeHandler(nodeHttpClient), {
      redactedParams: ["*"],
    }),
  ),
).pipe(Layer.provide(NodeHttpClient.layerNodeHttp));
