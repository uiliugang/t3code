import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as Effect from "effect/Effect";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Socket from "effect/socket/Socket";
import * as Schema from "effect/Schema";

import { type LoopbackTunnel, pump, readSocksRequest, socksReply } from "./LoopbackTunnel.ts";

const encodeHello = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      token: Schema.String,
      host: Schema.String,
      port: Schema.Number,
    }),
  ),
);

const suffix = "/api/preview/tunnel";

export function browseUrl(raw: string | null, trustedLocal: (url: URL) => boolean) {
  if (!raw || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (!url.pathname.endsWith(suffix) || url.username || url.password || url.hash) return null;
  if (
    url.protocol !== "wss:" &&
    !(url.protocol === "ws:" && url.hostname === "127.0.0.1" && trustedLocal(url))
  )
    return null;
  url.pathname = url.pathname.slice(0, -suffix.length) + "/api/preview/browse";
  return url;
}

// Chromium shares a Network Service across partitions. Reject speculative dials and
// destinations that have no corresponding request in this particular partition.
export function partitionRequests() {
  const pending = new Map<number, { host: string; port: number }>();
  return {
    begin({ id, url }: { id: number; url: string }) {
      pending.delete(id);
      const target = URL.parse(url);
      if (!target || !["http:", "https:", "ws:", "wss:"].includes(target.protocol)) return false;
      const secure = target.protocol === "https:" || target.protocol === "wss:";
      pending.set(id, {
        host: target.hostname.replace(/^\[|\]$/g, ""),
        port: Number(target.port || (secure ? 443 : 80)),
      });
      return true;
    },
    finish({ id }: { id: number }) {
      pending.delete(id);
    },
    allows(host: string, port: number) {
      for (const target of pending.values())
        if (target.host === host && target.port === port) return true;
      return false;
    },
  };
}

interface Options {
  readonly requests: ReturnType<typeof partitionRequests>;
  readonly environmentId: string;
  readonly sessionId: string;
  readonly networkServicePid: () => number | undefined;
  readonly trustedLocal: (url: URL) => boolean;
  readonly tunnel: Pick<LoopbackTunnel["Service"], "requestBrowsingAccess" | "isBrowserConnection">;
}

export const listen = Effect.fn("RemoteBrowsingTunnel.listen")(function* (options: Options) {
  const { environmentId, sessionId, tunnel, trustedLocal, networkServicePid } = options;
  const server = yield* NodeSocketServer.make({ port: 0, host: "127.0.0.1" });
  let active = 0;
  const serve = Effect.fn("RemoteBrowsingTunnel.serve")(
    function* (client: Socket.Socket) {
      const receive = yield* Socket.readerBytes(client);
      const writer = yield* client.writer;
      if (active >= 64) return;
      active++;
      yield* Effect.addFinalizer(() => Effect.sync(() => active--));
      const pid = networkServicePid();
      if (
        pid === undefined ||
        !(yield* tunnel.isBrowserConnection(pid)) ||
        pid !== networkServicePid()
      ) {
        yield* receive.pipe(Effect.timeoutOption("1 second"), Effect.ignore);
        return yield* writer.write(Uint8Array.of(5, 0xff));
      }
      const request = yield* readSocksRequest("browse", receive, writer).pipe(
        Effect.timeout("10 seconds"),
      );
      if (!request) return;
      if ("refusal" in request) return yield* writer.write(socksReply(request.refusal));
      const { host, port } = request;
      if (!options.requests.allows(host, port)) return yield* writer.write(socksReply(2));
      const access = yield* tunnel.requestBrowsingAccess(environmentId, sessionId);
      const token = access?.browsingTicket;
      const url = browseUrl(access?.url ?? null, trustedLocal);
      if (!url || !token) return yield* writer.write(socksReply(1));

      const ws = yield* Effect.acquireRelease(
        Effect.sync(() =>
          new NodeWS.WebSocket(url, { perMessageDeflate: false, maxPayload: 1048576 }).on(
            "error",
            () => undefined,
          ),
        ),
        (socket) => Effect.sync(() => socket.terminate()),
      );
      const socket = yield* Socket.fromWebSocket(Effect.succeed(ws), { openTimeout: "10 seconds" });
      const { pull } = yield* socket.reader;
      const upstream = yield* socket.writer;
      yield* upstream.write(yield* encodeHello({ token, host, port }));
      const hello = yield* pull.pipe(Effect.timeoutOption("15 seconds"));
      if (Option.isNone(hello)) return yield* writer.write(socksReply(1));
      const [ack, ...initial] = hello.value;
      if (typeof ack === "string" || ack.byteLength !== 1 || ack[0] !== 1) {
        return yield* writer.write(socksReply(1));
      }
      yield* writer.write(socksReply(0));
      // The first destination bytes can arrive in the same read as the acknowledgement.
      const inbound = Effect.gen(function* () {
        let frames: ReadonlyArray<string | Uint8Array> = initial;
        while (true) {
          for (const frame of frames) {
            if (typeof frame === "string") return;
            yield* writer.write(frame);
          }
          frames = yield* pull;
        }
      });
      return yield* Effect.raceFirst(pump(receive, upstream.writeAll), inbound);
    },
    Effect.scoped,
    (effect) => Effect.ignoreCause(effect),
  );
  yield* server.run(serve).pipe(Effect.forkScoped);
  return (server.address as NetAddress.InetAddress).port;
});
