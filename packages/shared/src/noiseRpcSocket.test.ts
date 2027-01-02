import { assert, it } from "@effect/vitest";
import * as NodeZlib from "node:zlib";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Socket from "effect/socket/Socket";
import {
  AllowNoiseFrameCompression,
  makeNoiseRpcSocket,
  type NoiseRpcCompression,
} from "./noiseRpcSocket.ts";

// The peer is transparent here so the tests can inspect authenticated framing separately from the cipher.
const peer = { write: (bytes: Uint8Array) => bytes, read: (bytes: Uint8Array) => bytes };
const compression: NoiseRpcCompression = {
  compress: (bytes) => NodeZlib.deflateRawSync(bytes, { level: 1 }),
  decompress: (bytes, expectedSize) =>
    NodeZlib.inflateRawSync(bytes, { maxOutputLength: expectedSize }),
  requireOptIn: true,
};

it.effect("keeps a slow RPC client alive between authenticated records", () =>
  Effect.gen(function* () {
    const partial = new Uint8Array(4 + 48 * 1024);
    new DataView(partial.buffer).setUint32(0, 48 * 1024 + 1);
    const records = yield* Queue.unbounded<Uint8Array>();
    const socket = makeNoiseRpcSocket(
      {
        pull: Effect.map(Queue.take(records), (record) => [record] as const),
        upgrade: Socket.SocketUpgradeError.unsupported,
      },
      {
        write: () => Effect.die("Unexpected wire write"),
        writeAll: () => Effect.die("Unexpected batch"),
      },
      peer,
      "client",
    );
    const reader = yield* socket.reader;
    yield* Queue.offer(records, partial);
    assert.deepEqual(yield* reader.pull, ['{"_tag":"Pong"}']);
    yield* Queue.offer(records, Uint8Array.of(3));
    const [message] = yield* reader.pull;
    assert.ok(message instanceof Uint8Array);
    assert.equal(message.length, 48 * 1024 + 1);
    assert.equal(message.at(-1), 3);
  }).pipe(Effect.scoped),
);

it.effect(
  "reassembles concurrent writes over the Noise record limit and preserves batched and empty frames",
  () =>
    Effect.gen(function* () {
      const wire = yield* Queue.unbounded<Uint8Array>();
      const underlying: Socket.Writer = {
        write: (frame) => {
          assert.ok(frame instanceof Uint8Array);
          assert.isAtMost(frame.length, 65_535 - 16);
          return Queue.offer(wire, frame).pipe(Effect.asVoid);
        },
        writeAll: () => Effect.die("Unexpected raw batch"),
      };
      const socket = makeNoiseRpcSocket(
        {
          pull: Queue.takeAll(wire),
          upgrade: Socket.SocketUpgradeError.unsupported,
        },
        underlying,
        peer,
      );
      const writer = yield* socket.writer;
      const a = "A😀".repeat(40_000);
      const b = "中文".repeat(18_000);
      yield* Effect.all([writer.writeAll([a, ""]), writer.write(b)], { concurrency: "unbounded" });
      const result = yield* (yield* socket.reader).pull;
      const messages = result.map((m) => new TextDecoder().decode(m as Uint8Array));
      assert.deepEqual(messages.toSorted(), ["", a, b].toSorted());
    }).pipe(Effect.scoped),
);

it.effect(
  "closes on oversized declared lengths or malformed continuation and refuses subsequent writes",
  () =>
    Effect.gen(function* () {
      const invalid = new Uint8Array([255, 255, 255, 255]);
      const partial = new Uint8Array(48 * 1024 + 4);
      new DataView(partial.buffer).setUint32(0, 48 * 1024 + 2);
      for (const batch of [[invalid], [partial, Uint8Array.of(1)], ["plaintext"]] as const) {
        let closes = 0;
        const socket = makeNoiseRpcSocket(
          { pull: Effect.succeed(batch), upgrade: Socket.SocketUpgradeError.unsupported },
          {
            write: (frame) =>
              Effect.sync(() => {
                assert.ok(Socket.isCloseEvent(frame));
                closes++;
              }),
            writeAll: () => Effect.die("Unexpected raw batch"),
          },
          peer,
        );
        assert.isTrue(yield* Effect.isFailure((yield* socket.reader).pull));
        assert.isTrue(yield* Effect.isFailure((yield* socket.writer).write("private")));
        assert.equal(closes, 1);
      }
    }).pipe(Effect.scoped),
);

it.effect(
  "compresses opted-in large frames statelessly per frame and rejects unnegotiated or tampered frames",
  () =>
    Effect.gen(function* () {
      const wire = yield* Queue.unbounded<Uint8Array>();
      const rawWireBytes: number[] = [];
      const socket = makeNoiseRpcSocket(
        { pull: Queue.takeAll(wire), upgrade: Socket.SocketUpgradeError.unsupported },
        {
          write: (frame) => {
            assert.ok(frame instanceof Uint8Array);
            rawWireBytes.push(frame.length);
            return Queue.offer(wire, frame).pipe(Effect.asVoid);
          },
          writeAll: () => Effect.die("Unexpected raw batch"),
        },
        peer,
        "client",
        compression,
      );
      const writer = yield* socket.writer;
      const reader = yield* socket.reader;
      const large = JSON.stringify({ payload: "compressible-message-sync-".repeat(2_500) });
      const tiny = '{"ok":true}';

      // Without AllowNoiseFrameCompression, requireOptIn keeps the frame uncompressed.
      yield* writer.write(large);
      const unoptedWireBytes = rawWireBytes.splice(0).reduce((sum, n) => sum + n, 0);
      assert.isAtLeast(unoptedWireBytes, large.length);
      const [unopted] = yield* reader.pull;
      assert.equal(new TextDecoder().decode(unopted as Uint8Array), large);

      yield* writer
        .writeAll([large, tiny])
        .pipe(Effect.provideService(AllowNoiseFrameCompression, true));
      assert.isBelow(
        rawWireBytes.reduce((sum, n) => sum + n, 0),
        Math.floor(large.length / 4),
      );
      const received = (yield* reader.pull).map((m) => new TextDecoder().decode(m as Uint8Array));
      assert.deepEqual(received, [large, tiny]);

      // A compressed frame arriving on a socket without negotiated compression, with 0 size, or
      // with a mismatched uncompressed length must close with 1002.
      const compressedBytes = NodeZlib.deflateRawSync(new TextEncoder().encode(large), {
        level: 1,
      });
      const headerPayload = new Uint8Array(8 + compressedBytes.length);
      const view = new DataView(headerPayload.buffer);
      view.setUint32(0, ((4 + compressedBytes.length) | 0x8000_0000) >>> 0);
      view.setUint32(4, large.length);
      headerPayload.set(compressedBytes, 8);

      const zeroSize = new Uint8Array(8 + 2);
      new DataView(zeroSize.buffer).setUint32(0, (6 | 0x8000_0000) >>> 0);
      new DataView(zeroSize.buffer).setUint32(4, 0);
      zeroSize.set(NodeZlib.deflateRawSync(new Uint8Array(0)), 8);

      const mismatchedSize = headerPayload.slice();
      new DataView(mismatchedSize.buffer).setUint32(4, large.length - 1);

      for (const [frame, codec] of [
        [headerPayload, undefined],
        [zeroSize, compression],
        [mismatchedSize, compression],
      ] as const) {
        let closes = 0;
        const checked = makeNoiseRpcSocket(
          { pull: Effect.succeed([frame]), upgrade: Socket.SocketUpgradeError.unsupported },
          {
            write: (out) =>
              Effect.sync(() => {
                assert.ok(Socket.isCloseEvent(out));
                closes++;
              }),
            writeAll: () => Effect.die("Unexpected raw batch"),
          },
          peer,
          "server",
          codec,
        );
        assert.isTrue(yield* Effect.isFailure((yield* checked.reader).pull));
        assert.equal(closes, 1);
      }

      // Interrupting a write while async compression is in flight must not abort the socket
      // or block concurrent small writes.
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      let releaseCompress!: () => void;
      const pendingCompress = new Promise<Uint8Array>((resolve) => {
        releaseCompress = () => resolve(new Uint8Array(0));
      });
      const outWire = yield* Queue.unbounded<Uint8Array>();
      let abortCloses = 0;
      const asyncSocket = makeNoiseRpcSocket(
        { pull: Queue.takeAll(outWire), upgrade: Socket.SocketUpgradeError.unsupported },
        {
          write: (frame) =>
            Socket.isCloseEvent(frame)
              ? Effect.sync(() => {
                  abortCloses += 1;
                })
              : Queue.offer(outWire, frame as Uint8Array).pipe(Effect.asVoid),
          writeAll: () => Effect.die("Unexpected raw batch"),
        },
        peer,
        "server",
        {
          compress: () => {
            markStarted();
            return pendingCompress;
          },
          requireOptIn: true,
        },
      );
      const asyncWriter = yield* asyncSocket.writer;
      const inFlight = yield* asyncWriter
        .write(large)
        .pipe(Effect.provideService(AllowNoiseFrameCompression, true), Effect.forkChild);
      yield* Effect.promise(() => started);
      // Concurrent heartbeat/ack writes do not stall behind in-flight compression.
      yield* asyncWriter.write(tiny);
      yield* Fiber.interrupt(inFlight);
      releaseCompress();
      assert.equal(abortCloses, 0);
      yield* asyncWriter.write('{"after":true}');
      const delivered = (yield* (yield* asyncSocket.reader).pull).map((m) =>
        new TextDecoder().decode(m as Uint8Array),
      );
      assert.deepEqual(delivered, [tiny, '{"after":true}']);
    }).pipe(Effect.scoped),
);
