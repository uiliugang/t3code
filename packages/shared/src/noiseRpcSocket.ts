import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";
import { PART_RECEIVED_FRAME } from "./socketFrameParts.ts";

const encoder = new TextEncoder();
const chunkSize = 48 * 1024;
const maxMessage = 16 * 1024 * 1024;
const header = 4;
const tag = 16;
// High bit of the 4-byte length header marks a statelessly deflated payload (maxMessage < 2^25).
const COMPRESSED_FLAG = 0x8000_0000;
const COMPRESSION_MIN_BYTES = 1024;
const COMPRESSION_MIN_SAVINGS = 32;
// An unpausable WebSocket can queue one full message, its record tags and the handshake reply.
export const NOISE_RPC_HIGH_WATER_MARK = maxMessage + chunkSize;

/** Enables stateless per-frame compression for a single outbound write when `requireOptIn` is set. */
export const AllowNoiseFrameCompression = Context.Reference<boolean>(
  "@t3tools/shared/noiseRpcSocket/AllowNoiseFrameCompression",
  { defaultValue: () => false },
);

interface NoiseTransport {
  read(record: Uint8Array): Uint8Array;
  write(plaintext: Uint8Array): Uint8Array;
}

export interface NoiseRpcCompression {
  readonly compress?: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array;
  readonly decompress?: (bytes: Uint8Array, expectedSize: number) => Uint8Array;
  readonly requireOptIn?: boolean;
}

// Only the first encrypted record carries the uint32 big-endian message size (plus optional compression flag).
// Subsequent records carry exactly the remaining bytes, up to chunkSize per record.
export function makeNoiseRpcSocket(
  reader: Socket.Reader,
  writer: Socket.Writer,
  peer: NoiseTransport,
  receiver: "client" | "server" = "server",
  compression?: NoiseRpcCompression,
): Socket.Socket {
  const writes = Semaphore.makeUnsafe(1);
  let closed = false;
  let pending: Uint8Array | undefined;
  let pendingCompressed = false;
  let offset = 0;
  const abort = Effect.suspend(() => {
    if (closed) return Effect.void;
    closed = true;
    pending = undefined;
    pendingCompressed = false;
    return writer.write(new Socket.CloseEvent(1002)).pipe(Effect.ignore);
  });
  const writeError = () =>
    new Socket.SocketError({
      reason: new Socket.SocketWriteError({ cause: "Invalid Noise RPC write" }),
    });
  const readError = () =>
    new Socket.SocketError({
      reason: new Socket.SocketReadError({ cause: "Invalid Noise RPC record" }),
    });

  const inflatePayload = (payload: Uint8Array) => {
    if (!compression?.decompress || payload.length < header) throw readError();
    const expectedSize = new DataView(payload.buffer, payload.byteOffset, header).getUint32(0);
    if (expectedSize === 0 || expectedSize > maxMessage) throw readError();
    const inflated = compression.decompress(payload.subarray(header), expectedSize);
    if (inflated.length !== expectedSize) throw readError();
    return inflated;
  };

  // Encode and optionally deflate outside the write lock so interrupting async compression
  // never aborts the Noise socket or stalls concurrent heartbeats and acks.
  const prepare = Effect.fnUntraced(function* (frame: Uint8Array | string) {
    if (closed || frame.length > maxMessage) return yield* writeError();
    const raw = typeof frame === "string" ? encoder.encode(frame) : frame;
    if (raw.length > maxMessage) return yield* writeError();
    let bytes = raw;
    let headerWord = raw.length;
    const compress = compression?.compress;
    const mayCompress =
      compression !== undefined &&
      compress !== undefined &&
      raw.length >= COMPRESSION_MIN_BYTES &&
      (!compression.requireOptIn || (yield* AllowNoiseFrameCompression));
    if (mayCompress) {
      const compressed = yield* Effect.tryPromise({
        try: () => Promise.resolve(compress(raw)),
        catch: writeError,
      });
      if (compressed.length + header + COMPRESSION_MIN_SAVINGS < raw.length) {
        const payload = new Uint8Array(header + compressed.length);
        new DataView(payload.buffer).setUint32(0, raw.length);
        payload.set(compressed, header);
        bytes = payload;
        headerWord = (payload.length | COMPRESSED_FLAG) >>> 0;
      }
    }
    return { bytes, headerWord };
  });

  // One per serialized RPC frame, already covered by the caller’s span.
  const sendPrepared = Effect.fnUntraced(function* ({
    bytes,
    headerWord,
  }: {
    readonly bytes: Uint8Array;
    readonly headerWord: number;
  }) {
    if (closed) return yield* writeError();
    let sent = 0;
    do {
      const start = sent;
      const length = Math.min(chunkSize, bytes.length - sent);
      const record = yield* Effect.try({
        try: () => {
          const data = bytes.subarray(start, start + length);
          if (start !== 0) return peer.write(data);
          const first = new Uint8Array(header + length);
          new DataView(first.buffer).setUint32(0, headerWord);
          first.set(data, header);
          return peer.write(first);
        },
        catch: writeError,
      });
      yield* writer.write(record);
      sent += length;
    } while (sent < bytes.length);
  });

  const receive = (record: Uint8Array | string) => {
    if (closed || typeof record === "string" || record.length > chunkSize + header + tag)
      throw readError();
    const plain = peer.read(record);
    if (!pending) {
      if (plain.length < header) throw readError();
      const rawHeader = new DataView(plain.buffer, plain.byteOffset, header).getUint32(0);
      const isCompressed = (rawHeader & COMPRESSED_FLAG) !== 0;
      const size = rawHeader & ~COMPRESSED_FLAG;
      if (
        (isCompressed && (!compression?.decompress || size < header)) ||
        size > maxMessage ||
        plain.length !== header + Math.min(size, chunkSize)
      )
        throw readError();
      if (size <= chunkSize) {
        const body = plain.subarray(header);
        return isCompressed ? inflatePayload(body) : body;
      }
      pending = new Uint8Array(size);
      pending.set(plain.subarray(header));
      pendingCompressed = isCompressed;
      offset = chunkSize;
      return;
    }
    if (plain.length !== Math.min(pending.length - offset, chunkSize)) throw readError();
    pending.set(plain, offset);
    offset += plain.length;
    if (offset === pending.length) {
      const complete = pending;
      const isCompressed = pendingCompressed;
      pending = undefined;
      pendingCompressed = false;
      return isCompressed ? inflatePayload(complete) : complete;
    }
  };
  const pull = Effect.gen(function* () {
    while (true) {
      const records = yield* reader.pull;
      const complete = yield* Effect.try({
        try: () =>
          records.flatMap((record) => {
            const message = receive(record);
            return message ? [message] : [];
          }),
        catch: readError,
      });
      if (Arr.isArrayNonEmpty(complete)) return complete;
      // An authenticated fragment counts toward the RPC client's ping deadline on slow links.
      if (receiver === "client") return [PART_RECEIVED_FRAME] as const;
    }
  }).pipe(Effect.onError(() => abort));

  // Serialize encryption with the actual write. Interrupting a partial message makes the connection unusable.
  const serialized = (effect: Effect.Effect<void, Socket.SocketError>) =>
    effect.pipe(
      Effect.onError(() => abort),
      writes.withPermits(1),
    );
  return Socket.make({
    reader: Effect.succeed({ pull, upgrade: Socket.SocketUpgradeError.unsupported }),
    writer: Effect.succeed({
      write: (chunk) =>
        Socket.isCloseEvent(chunk)
          ? serialized(
              Effect.suspend(() => {
                closed = true;
                return writer.write(new Socket.CloseEvent());
              }),
            )
          : prepare(chunk).pipe(Effect.flatMap((prepared) => serialized(sendPrepared(prepared)))),
      writeAll: (frames) =>
        Effect.forEach(frames, prepare).pipe(
          Effect.flatMap((prepared) =>
            serialized(Effect.forEach(prepared, sendPrepared, { discard: true })),
          ),
        ),
    }),
  });
}
