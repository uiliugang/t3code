import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import {
  AuthBrowserBridgeConnectScope,
  BROWSER_BRIDGE_HANDSHAKE_TIMEOUT_MS,
  BROWSER_BRIDGE_MAX_MESSAGE_BYTES,
  BrowserBridgeClientMessage,
  type BrowserBridgeHello,
  type BrowserBridgeServerMessage,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpPlatform, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Socket from "effect/socket/Socket";

import { authenticateMediaRequest, failEnvironmentInternal } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { requestUrl } from "../requestUrl.ts";
import * as WebExtensionBackend from "./WebExtensionBackend.ts";

const BROWSER_BRIDGE_ROUTE = "/api/browser-bridge";
const BAD_HANDSHAKE_CODE = 4400;
const MESSAGE_TOO_BIG_CODE = 1009;
const textDecoder = new TextDecoder();

const decodeClientMessage = Schema.decodeUnknownOption(BrowserBridgeClientMessage);

const encodeServerMessage = (message: BrowserBridgeServerMessage) => JSON.stringify(message);

const chunkBytes = (chunk: Uint8Array | string) =>
  typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;

const parseChunk = (chunk: Uint8Array | string): unknown => {
  try {
    return JSON.parse(typeof chunk === "string" ? chunk : textDecoder.decode(chunk));
  } catch {
    return undefined;
  }
};

const isHello = (
  message: BrowserBridgeClientMessage | undefined,
): message is Extract<BrowserBridgeClientMessage, { type: "bridge.hello" }> =>
  message?.type === "bridge.hello";

/**
 * A WebExtension's browser bridge. The socket carries preview requests and tab events; it is
 * inert without the connect scope, and a revoked session closes it with every other stream.
 */
const makeHandler = Effect.fnUntraced(function* (
  backend: WebExtensionBackend.WebExtensionBackend["Service"],
  sessions: SessionStore.SessionStore["Service"],
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (Option.isNone(url) || url.value.pathname !== `${BROWSER_BRIDGE_ROUTE}/ws`) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const session = yield* authenticateMediaRequest(AuthBrowserBridgeConnectScope);

  const stream = Effect.scoped(
    Effect.gen(function* () {
      const incoming = NodeHttpServerRequest.toIncomingMessage(request);
      delete incoming.headers["sec-websocket-extensions"];
      const transport = incoming.socket;
      const socket = yield* request.upgrade;
      const reader = yield* socket.reader;
      const writer = yield* socket.writer;
      let closed = false;
      const close = (code: number, reason: string) =>
        Effect.suspend(() => {
          if (closed) return Effect.void;
          closed = true;
          // Let the close frame leave before dropping the transport; destroying first gives 1006.
          return writer
            .write(new Socket.CloseEvent(code, reason))
            .pipe(Effect.ensuring(Effect.sync(() => transport.destroy())));
        });
      const write = (message: BrowserBridgeServerMessage) =>
        Effect.suspend(() => (closed ? Effect.void : writer.write(encodeServerMessage(message))));

      // The first decodable message must be the hello; anything else is not a bridge.
      const readHello = Effect.gen(function* () {
        for (;;) {
          const chunks = yield* reader.pull;
          for (const chunk of chunks) {
            if (chunkBytes(chunk) > BROWSER_BRIDGE_MAX_MESSAGE_BYTES) {
              yield* close(MESSAGE_TOO_BIG_CODE, "message too large");
              return null;
            }
            const decoded = decodeClientMessage(parseChunk(chunk));
            if (Option.isNone(decoded)) continue;
            if (!isHello(decoded.value)) {
              yield* close(BAD_HANDSHAKE_CODE, "expected bridge.hello");
              return null;
            }
            return decoded.value satisfies BrowserBridgeHello;
          }
        }
      }).pipe(
        Effect.timeoutOption(BROWSER_BRIDGE_HANDSHAKE_TIMEOUT_MS),
        Effect.flatMap((hello) =>
          Option.isNone(hello)
            ? close(BAD_HANDSHAKE_CODE, "bridge.hello timeout").pipe(
                Effect.as(null as BrowserBridgeHello | null),
              )
            : Effect.succeed(hello.value),
        ),
      );

      const hello = yield* readHello;
      if (hello === null) return HttpServerResponse.empty();

      const registration = yield* backend.register(
        {
          bridgeId: hello.bridgeId,
          browserName: hello.browserName,
          ...(hello.browserVersion === undefined ? {} : { browserVersion: hello.browserVersion }),
          ...(hello.platform === undefined ? {} : { platform: hello.platform }),
          supportedOperations: hello.supportedOperations,
          containers: hello.containers,
        },
        { sessionId: session.sessionId },
      );
      yield* write({
        type: "bridge.welcome",
        backendId: registration.backendId as never,
        environmentId: registration.environmentId as never,
      });

      const sendOutbound = Stream.runForEach(Stream.fromQueue(registration.messages), (message) =>
        write(message),
      );
      const receive = Effect.gen(function* () {
        for (;;) {
          const chunks = yield* reader.pull;
          for (const chunk of chunks) {
            if (chunkBytes(chunk) > BROWSER_BRIDGE_MAX_MESSAGE_BYTES) {
              yield* close(MESSAGE_TOO_BIG_CODE, "message too large");
              return;
            }
            const decoded = decodeClientMessage(parseChunk(chunk));
            if (Option.isNone(decoded)) continue;
            // A second hello is not a re-registration; the extension reconnects instead.
            if (decoded.value.type === "bridge.hello") continue;
            yield* registration.handleMessage(decoded.value);
          }
        }
      });
      return yield* Effect.raceFirst(sendOutbound, receive).pipe(
        Effect.onInterrupt(() => Effect.sync(() => transport.destroy())),
        Effect.as(HttpServerResponse.empty()),
      );
    }),
  ).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty()));

  return yield* Effect.raceFirst(
    stream,
    sessions.awaitInvalidation(session.sessionId).pipe(
      Effect.as(HttpServerResponse.empty()),
      Effect.catchTags({
        SessionCredentialVerificationError: (error) =>
          failEnvironmentInternal("internal_error", error),
      }),
    ),
  );
});

export const routeLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const backend = yield* WebExtensionBackend.WebExtensionBackend;
    const sessions = yield* SessionStore.SessionStore;
    const platform = yield* Effect.context<HttpPlatform.HttpPlatform>();
    const handler = makeHandler(backend, sessions).pipe(Effect.provideContext(platform));
    yield* router.add("GET", `${BROWSER_BRIDGE_ROUTE}/*`, handler);
  }),
);
