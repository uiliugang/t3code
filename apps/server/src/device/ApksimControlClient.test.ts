// oxlint-disable effecttsgo/node-builtin-import -- Loopback TCP fake server and os.tmpdir() screenshot verification require node:net, node:fs/promises, node:os, and node:path.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";

import {
  ApksimControlError,
  ApksimFrameDemuxer,
  ApksimNodeTree,
  connectApksimControl,
  parseApksimInfo,
  parseApksimNodes,
  type ApksimFrame,
} from "./ApksimControlClient.ts";

const encodeFramePacket = (input: {
  readonly width: number;
  readonly height: number;
  readonly deviceWidth?: number;
  readonly deviceHeight?: number;
  readonly presentMicros: bigint;
  readonly encodeMicros: number;
  readonly data: Uint8Array;
}): Buffer => {
  const totalLen = 20 + input.data.byteLength;
  const packet = Buffer.allocUnsafe(4 + totalLen);
  const rawW =
    input.deviceWidth !== undefined
      ? ((input.deviceWidth & 0xffff) << 16) | (input.width & 0xffff)
      : input.width & 0xffff;
  const rawH =
    input.deviceHeight !== undefined
      ? ((input.deviceHeight & 0xffff) << 16) | (input.height & 0xffff)
      : input.height & 0xffff;
  packet.writeUInt32BE(totalLen, 0);
  packet.writeUInt32BE(rawW >>> 0, 4);
  packet.writeUInt32BE(rawH >>> 0, 8);
  packet.writeBigUInt64BE(input.presentMicros, 12);
  packet.writeUInt32BE(input.encodeMicros >>> 0, 20);
  packet.set(input.data, 24);
  return packet;
};

interface FakeApksimServer {
  readonly port: number;
  readonly sockets: Set<NodeNet.Socket>;
}

const startFakeServer = (
  onConnection: (socket: NodeNet.Socket) => void,
): Effect.Effect<FakeApksimServer, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<FakeApksimServer>((resolve, reject) => {
          const sockets = new Set<NodeNet.Socket>();
          const server = NodeNet.createServer((socket) => {
            sockets.add(socket);
            socket.once("close", () => sockets.delete(socket));
            onConnection(socket);
          });
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            const addr = server.address();
            if (!addr || typeof addr !== "object") {
              reject(new Error("Missing loopback address"));
              return;
            }
            resolve({ port: addr.port, sockets, _server: server } as FakeApksimServer & {
              readonly _server: NodeNet.Server;
            });
          });
        }),
    ),
    (handle) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            for (const socket of handle.sockets) socket.destroy();
            (handle as FakeApksimServer & { readonly _server: NodeNet.Server })._server.close(() =>
              resolve(),
            );
          }),
      ),
  );

const attachLineReader = (socket: NodeNet.Socket, onLine: (line: string) => void) => {
  let buffered = "";
  socket.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    let idx = buffered.indexOf("\n");
    while (idx >= 0) {
      const line = buffered.slice(0, idx).replace(/\r$/, "");
      buffered = buffered.slice(idx + 1);
      onLine(line);
      idx = buffered.indexOf("\n");
    }
  });
};

describe("parseApksimNodes & ApksimNodeTree", () => {
  it("parses attributes, escapes, flags, and drops offscreen nodes", () => {
    const raw = [
      `[10,20,110,60] clickable text="Say \\"hi\\"\\nLine 2\\r\\\\end; [0,0,1,1]" desc="Greeting" id="btn_greet" role="Button" actions="click"`,
      `[10,80,210,140] password-field hint="Secret \\"pin\\"" id="pin_input" role="EditText"`,
      `[0,2000,100,2050] clickable offscreen text="Offscreen item"`,
      `[20,160,180,200] field text="Email" hint="you@example.com"`,
    ].join("; ");

    const nodes = parseApksimNodes(raw);
    expect(nodes).toEqual([
      {
        bounds: [10, 20, 110, 60],
        tap: [60, 40],
        clickable: true,
        field: false,
        password: false,
        text: 'Say "hi"\nLine 2\r\\end; [0,0,1,1]',
        hint: "",
        desc: "Greeting",
        id: "btn_greet",
        role: "Button",
      },
      {
        bounds: [10, 80, 210, 140],
        tap: [110, 110],
        clickable: false,
        field: true,
        password: true,
        text: "",
        hint: 'Secret "pin"',
        desc: "",
        id: "pin_input",
        role: "EditText",
      },
      {
        bounds: [20, 160, 180, 200],
        tap: [100, 180],
        clickable: false,
        field: true,
        password: false,
        text: "Email",
        hint: "you@example.com",
        desc: "",
        id: "",
        role: "",
      },
    ]);
  });

  it("folds single-label clickable wrappers and leaves multi-label wrappers alone", () => {
    const raw = [
      // Single-label wrapper should fold onto its non-clickable child and take wrapper center as tap.
      `[0,100,400,200] clickable`,
      `[20,120,120,150] text="Settings" id="nav_settings"`,
      // Multi-label wrapper must not fold.
      `[0,300,400,420] clickable`,
      `[20,310,200,350] text="Title"`,
      `[20,360,200,400] text="Subtitle"`,
      // Wrapper around already-clickable child must not fold.
      `[0,500,400,600] clickable`,
      `[10,510,110,550] clickable text="Inner"`,
    ].join("; ");

    const nodes = parseApksimNodes(raw);
    expect(nodes).toHaveLength(6);
    expect(nodes[0]).toMatchObject({
      text: "Settings",
      id: "nav_settings",
      bounds: [20, 120, 120, 150],
      tap: [200, 150],
      clickable: true,
      field: false,
    });
    expect(nodes[1]).toMatchObject({ bounds: [0, 300, 400, 420], clickable: true, text: "" });
    expect(nodes[2]).toMatchObject({ text: "Title", clickable: false });
    expect(nodes[3]).toMatchObject({ text: "Subtitle", clickable: false });
    expect(nodes[4]).toMatchObject({ bounds: [0, 500, 400, 600], clickable: true, text: "" });
    expect(nodes[5]).toMatchObject({
      text: "Inner",
      clickable: true,
      tap: [60, 530],
    });
  });

  it("preserves refs across updates and resolves @e1 and e1~scope forms", () => {
    const tree = new ApksimNodeTree();
    const first = tree.update(
      [
        `[0,0,200,60] clickable text="Sign in"`,
        `[0,80,200,140] text="Count: 0"`,
        `[300,20,360,80] clickable`,
        `[0,200,200,260] text="Transient"`,
      ].join("; "),
    );

    expect(first.nodes.map((n) => n.ref)).toEqual(["e1", "e2", "e3", "e4"]);
    expect(tree.get("e1")?.text).toBe("Sign in");
    expect(tree.get("@e1")?.text).toBe("Sign in");
    expect(tree.get("@e1~main")?.text).toBe("Sign in");
    expect(tree.get("e1~scope")?.text).toBe("Sign in");
    expect(tree.get("e99")).toBeUndefined();

    const second = tree.update(
      [
        // Moved (scrolled) with same label and field -> keeps e1
        `[0,40,200,100] clickable text="Sign in"`,
        // Changed text at same [l, t] and kind -> keeps e2
        `[0,80,240,140] text="Count: 1"`,
        // Unlabelled clickable at exact same bounds -> keeps e3
        `[300,20,360,80] clickable`,
        // Newly added node gets e5 (e4 is never reused)
        `[0,300,200,360] clickable text="Continue"`,
      ].join("; "),
    );

    expect(second.nodes.map((n) => n.ref)).toEqual(["e1", "e2", "e3", "e5"]);
    expect(second.byRef.get("e2")?.text).toBe("Count: 1");
    expect(tree.get("e4")).toBeUndefined();
    expect(tree.get("@e5~dialog")?.text).toBe("Continue");
    expect(tree.snapshot()).toEqual(second.nodes);
  });
});

describe("parseApksimInfo", () => {
  it("parses real apksim size and activity replies including default density, custom density, and rotation", () => {
    expect(
      parseApksimInfo("phone 411x891 dp (822x1782 px)", "com.example.app.MainActivity"),
    ).toEqual({
      width: 822,
      height: 1782,
      density: 2,
      rotation: 0,
      activity: "com.example.app.MainActivity",
      packageName: null,
      name: "phone",
    });

    expect(
      parseApksimInfo(
        "pixel-7 412x915 dp @2.625 (2400x1080 px)",
        "com.example.app/.LandscapeActivity",
      ),
    ).toEqual({
      width: 2400,
      height: 1080,
      density: 2.625,
      rotation: 90,
      activity: "com.example.app/.LandscapeActivity",
      packageName: "com.example.app",
      name: "pixel-7",
    });

    expect(
      parseApksimInfo("tablet 1280x800 dp (2560x1600 px); presets: phone, tablet", "none"),
    ).toEqual({
      width: 2560,
      height: 1600,
      density: 2,
      rotation: 0,
      activity: null,
      packageName: null,
      name: "tablet",
    });
  });

  it("extracts key=value display metrics and handles missing or none activity", () => {
    const parsed = parseApksimInfo(
      "width=822 height=1782 density=2.0 rotation=0 state=running activity=com.example.app/.MainActivity pid=42 name=phone",
    );
    expect(parsed).toEqual({
      width: 822,
      height: 1782,
      density: 2,
      rotation: 0,
      activity: "com.example.app/.MainActivity",
      packageName: "com.example.app",
      name: "phone",
    });
    expect(
      parseApksimInfo("width=1080 height=2400 density=2.625 rotation=90 activity=none"),
    ).toEqual({
      width: 1080,
      height: 2400,
      density: 2.625,
      rotation: 90,
      activity: null,
      packageName: null,
      name: null,
    });
  });
});

describe("ApksimFrameDemuxer", () => {
  it("demuxes h264 keyframe, delta, and still-PNG packets across arbitrary chunk splits", () => {
    const keyPayload = Uint8Array.of(0x00, 0x00, 0x00, 0x01, 0x67, 0x64);
    const deltaPayload = Uint8Array.of(0x00, 0x00, 0x00, 0x01, 0x41, 0x9a);
    const pngPayload = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

    const p1 = encodeFramePacket({
      width: 540,
      height: 1200,
      deviceWidth: 1080,
      deviceHeight: 2400,
      presentMicros: 123_456_789_012n,
      encodeMicros: 3_210,
      data: Uint8Array.of(1, ...keyPayload),
    });
    const p2 = encodeFramePacket({
      width: 822,
      height: 1782,
      presentMicros: 123_473_455_678n,
      encodeMicros: 1_500,
      data: Uint8Array.of(0, ...deltaPayload),
    });
    const p3 = encodeFramePacket({
      width: 822,
      height: 1782,
      presentMicros: 123_490_000_000n,
      encodeMicros: 4_000,
      data: Uint8Array.of(2, ...pngPayload),
    });

    const combined = Buffer.concat([p1, p2, p3]);
    const demuxer = new ApksimFrameDemuxer("h264");
    const received: Array<ApksimFrame> = [];

    // Feed tiny irregular slices (1, 2, 3, 5 bytes) to exercise every header/payload boundary.
    let offset = 0;
    let step = 1;
    while (offset < combined.length) {
      const slice = combined.subarray(offset, offset + step);
      received.push(...demuxer.push(slice));
      offset += slice.length;
      step = (step % 7) + 1;
    }

    expect(received).toEqual([
      {
        width: 540,
        height: 1200,
        deviceWidth: 1080,
        deviceHeight: 2400,
        presentMicros: 123_456_789_012n,
        encodeMicros: 3_210,
        codec: "h264",
        isKey: true,
        isStillPng: false,
        payload: keyPayload,
      },
      {
        width: 822,
        height: 1782,
        deviceWidth: 822,
        deviceHeight: 1782,
        presentMicros: 123_473_455_678n,
        encodeMicros: 1_500,
        codec: "h264",
        isKey: false,
        isStillPng: false,
        payload: deltaPayload,
      },
      {
        width: 822,
        height: 1782,
        deviceWidth: 822,
        deviceHeight: 1782,
        presentMicros: 123_490_000_000n,
        encodeMicros: 4_000,
        codec: "h264",
        isKey: false,
        isStillPng: true,
        payload: pngPayload,
      },
    ]);
  });

  it("demuxes jpeg frames and clears partial state on reset()", () => {
    const jpegBytes = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9);
    const packet = encodeFramePacket({
      width: 411,
      height: 891,
      deviceWidth: 822,
      deviceHeight: 1782,
      presentMicros: 9_000n,
      encodeMicros: 800,
      data: jpegBytes,
    });

    const demuxer = new ApksimFrameDemuxer("jpeg");
    expect(demuxer.push(packet.subarray(0, 10))).toEqual([]);
    demuxer.reset();

    const invalid = Buffer.alloc(4);
    invalid.writeUInt32BE(12, 0);
    expect(() => demuxer.push(invalid)).toThrow(RangeError);

    const oversized = Buffer.alloc(4);
    oversized.writeUInt32BE(64 * 1024 * 1024 + 1, 0);
    expect(() => demuxer.push(oversized)).toThrow(RangeError);

    expect(demuxer.push(packet)).toEqual([
      {
        width: 411,
        height: 891,
        deviceWidth: 822,
        deviceHeight: 1782,
        presentMicros: 9_000n,
        encodeMicros: 800,
        codec: "jpeg",
        isKey: true,
        isStillPng: false,
        payload: jpegBytes,
      },
    ]);
  });
});

describe("connectApksimControl", () => {
  it.live("authenticates, parses info and nodes, resolves refs, and maps command errors", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
      const server = yield* startFakeServer((socket) => {
        attachLineReader(socket, (line) => {
          seen.push(line);
          if (line === "auth secret-token") {
            socket.write("ok\n");
          } else if (line === "size") {
            socket.write("phone 411x891 dp (822x1782 px)\n");
          } else if (line === "activity") {
            socket.write("com.acme.demo/.HomeActivity\n");
          } else if (line === "nodes") {
            socket.write(`[0,0,200,80] clickable; [20,20,100,60] text="Open"\n`);
          } else if (line === "tap 9999 9999") {
            socket.write("error: out of bounds\n");
          } else if (line === "bogus") {
            socket.write("unknown command: bogus\n");
          } else if (line === "key BAD") {
            socket.write("unknown key: BAD\n");
          } else if (line === "rotary") {
            socket.write("usage: rotary N\n");
          } else if (line === "ping") {
            socket.write("pong\n");
          }
        });
      });

      const session = yield* Effect.acquireRelease(
        connectApksimControl({ port: server.port, token: "secret-token" }),
        (client) => client.close,
      );

      const info = yield* session.info();
      expect(info).toEqual({
        width: 822,
        height: 1782,
        density: 2,
        rotation: 0,
        activity: "com.acme.demo/.HomeActivity",
        packageName: "com.acme.demo",
        name: "phone",
      });

      const nodes = yield* session.nodes();
      expect(nodes).toHaveLength(1);
      expect(nodes[0]).toMatchObject({ ref: "e1", text: "Open", clickable: true, tap: [100, 40] });
      expect(session.resolveRef("@e1~panel")).toEqual(nodes[0]);

      for (const badCmd of ["tap 9999 9999", "bogus", "key BAD", "rotary", "   ", "ping\nquit"]) {
        const errExit = yield* Effect.exit(session.command(badCmd));
        expect(Exit.isFailure(errExit)).toBe(true);
        if (Exit.isFailure(errExit)) {
          const failure = errExit.cause.reasons.find((r) => r._tag === "Fail");
          expect(failure?._tag === "Fail" && failure.error).toBeInstanceOf(ApksimControlError);
          if (failure?._tag === "Fail") {
            expect(failure.error).toMatchObject({
              _tag: "ApksimControlError",
              reason: "command_failed",
            });
          }
        }
      }

      // Session stays healthy after rejected local inputs and command_failed replies.
      expect(yield* session.command("ping")).toBe("pong");
      expect(seen).toEqual([
        "auth secret-token",
        "size",
        "activity",
        "nodes",
        "tap 9999 9999",
        "bogus",
        "key BAD",
        "rotary",
        "ping",
      ]);
    }),
  );

  it.live("fails with auth_failed when server rejects token or token contains newlines", () =>
    Effect.gen(function* () {
      const serverSeen: Array<string> = [];
      const server = yield* startFakeServer((socket) => {
        attachLineReader(socket, (line) => {
          serverSeen.push(line);
          if (line.startsWith("auth ")) {
            socket.write("error: invalid token\n");
            socket.end();
          }
        });
      });

      const injectedExit = yield* Effect.exit(
        connectApksimControl({ port: server.port, token: "good\nquit" }),
      );
      expect(Exit.isFailure(injectedExit)).toBe(true);
      if (Exit.isFailure(injectedExit)) {
        const failure = injectedExit.cause.reasons.find((r) => r._tag === "Fail");
        expect(failure?._tag === "Fail" && failure.error).toMatchObject({
          _tag: "ApksimControlError",
          operation: "auth",
          reason: "auth_failed",
        });
      }
      expect(serverSeen).toEqual([]);

      const exit = yield* Effect.exit(
        connectApksimControl({ port: server.port, token: "wrong-token" }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = exit.cause.reasons.find((r) => r._tag === "Fail");
        expect(failure?._tag === "Fail" && failure.error).toMatchObject({
          _tag: "ApksimControlError",
          operation: "auth",
          reason: "auth_failed",
        });
      }
    }),
  );

  it.live("serializes concurrent commands without interleaving replies", () =>
    Effect.gen(function* () {
      const firstArrived = Promise.withResolvers<void>();
      const releaseFirst = Promise.withResolvers<void>();
      let inFlight = 0;
      let maxInFlight = 0;
      const received: Array<string> = [];

      const server = yield* startFakeServer((socket) => {
        attachLineReader(socket, (line) => {
          received.push(line);
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          if (line === "cmd-1") {
            firstArrived.resolve();
            void releaseFirst.promise.then(() => {
              inFlight -= 1;
              // Split reply across two writes to verify line buffering.
              socket.write("res-");
              socket.write("1\n");
            });
          } else {
            inFlight -= 1;
            socket.write(`res-${line.slice(4)}\n`);
          }
        });
      });

      const session = yield* Effect.acquireRelease(
        connectApksimControl({ port: server.port }),
        (client) => client.close,
      );

      const f1 = yield* Effect.forkChild(session.command("cmd-1"));
      yield* Effect.promise(() => firstArrived.promise);
      const f2 = yield* Effect.forkChild(session.command("cmd-2"));
      const f3 = yield* Effect.forkChild(session.command("cmd-3"));

      releaseFirst.resolve();
      const [r1, r2, r3] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2), Fiber.join(f3)]);

      expect([r1, r2, r3]).toEqual(["res-1", "res-2", "res-3"]);
      expect(maxInFlight).toBe(1);
      expect(received).toEqual(["cmd-1", "cmd-2", "cmd-3"]);
    }),
  );

  it.live("streams binary frames on a second socket and sends key on requestKeyframe()", () =>
    Effect.gen(function* () {
      const frame1Payload = Uint8Array.of(0x00, 0x00, 0x00, 0x01, 0x65, 0x88);
      const frame2Payload = Uint8Array.of(0x00, 0x00, 0x00, 0x01, 0x41, 0x9b);
      const keyReceived = Promise.withResolvers<void>();
      const streamCommands: Array<string> = [];
      let connectionCount = 0;

      const server = yield* startFakeServer((socket) => {
        connectionCount += 1;
        attachLineReader(socket, (line) => {
          if (line === "auth stream-secret") {
            socket.write("ok\n");
            return;
          }
          if (line === "stream 80 h264 4000 bars") {
            streamCommands.push(line);
            const firstPacket = encodeFramePacket({
              width: 540,
              height: 1200,
              deviceWidth: 1080,
              deviceHeight: 2400,
              presentMicros: 1_000n,
              encodeMicros: 250,
              data: Uint8Array.of(1, ...frame1Payload),
            });
            // Send handshake line and first binary packet in a single TCP write.
            socket.write(Buffer.concat([Buffer.from("ok stream h264\n", "utf8"), firstPacket]));
            return;
          }
          if (line === "key") {
            streamCommands.push(line);
            keyReceived.resolve();
            const secondPacket = encodeFramePacket({
              width: 540,
              height: 1200,
              deviceWidth: 1080,
              deviceHeight: 2400,
              presentMicros: 2_000n,
              encodeMicros: 300,
              data: Uint8Array.of(0, ...frame2Payload),
            });
            socket.write(secondPacket);
          }
        });
      });

      const session = yield* Effect.acquireRelease(
        connectApksimControl({ port: server.port, token: "stream-secret" }),
        (client) => client.close,
      );

      const receivedFrames: Array<ApksimFrame> = [];
      const firstFrameArrived = Promise.withResolvers<void>();
      const secondFrameArrived = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();

      const sub = yield* session.subscribeFrames(
        (frame) => {
          receivedFrames.push(frame);
          if (receivedFrames.length === 1) firstFrameArrived.resolve();
          if (receivedFrames.length === 2) secondFrameArrived.resolve();
        },
        () => closed.resolve(),
      );

      yield* Effect.promise(() => firstFrameArrived.promise);
      sub.requestKeyframe();
      yield* Effect.promise(() => Promise.all([keyReceived.promise, secondFrameArrived.promise]));

      expect(connectionCount).toBe(2);
      expect(streamCommands).toEqual(["stream 80 h264 4000 bars", "key"]);
      expect(receivedFrames).toEqual([
        {
          width: 540,
          height: 1200,
          deviceWidth: 1080,
          deviceHeight: 2400,
          presentMicros: 1_000n,
          encodeMicros: 250,
          codec: "h264",
          isKey: true,
          isStillPng: false,
          payload: frame1Payload,
        },
        {
          width: 540,
          height: 1200,
          deviceWidth: 1080,
          deviceHeight: 2400,
          presentMicros: 2_000n,
          encodeMicros: 300,
          codec: "h264",
          isKey: false,
          isStillPng: false,
          payload: frame2Payload,
        },
      ]);

      sub.close();
      yield* Effect.promise(() => closed.promise);
    }),
  );

  it.live("closes frame stream cleanly when peer sends a corrupt packet length", () =>
    Effect.gen(function* () {
      const server = yield* startFakeServer((socket) => {
        attachLineReader(socket, (line) => {
          if (line === "stream 80 h264 4000 bars") {
            const corrupt = Buffer.alloc(4);
            corrupt.writeUInt32BE(64 * 1024 * 1024 + 1, 0);
            socket.write(Buffer.concat([Buffer.from("ok stream h264\n", "utf8"), corrupt]));
          }
        });
      });

      const session = yield* Effect.acquireRelease(
        connectApksimControl({ port: server.port }),
        (client) => client.close,
      );

      const closed = Promise.withResolvers<void>();
      yield* session.subscribeFrames(
        () => {},
        () => closed.resolve(),
      );
      yield* Effect.promise(() => closed.promise);
    }),
  );

  it.live(
    "captures screenshots via a whitespace-free temp dir and cleans up on success or failure",
    () =>
      Effect.gen(function* () {
        const fakePng = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02);
        const capturedShotPaths: Array<string> = [];
        let shouldFail = false;

        const server = yield* startFakeServer((socket) => {
          attachLineReader(socket, (line) => {
            if (line.startsWith("shot ")) {
              const shotPath = line.slice("shot ".length);
              capturedShotPaths.push(shotPath);
              void NodeFSP.writeFile(shotPath, fakePng).then(() => {
                socket.write(shouldFail ? "error: partial write\n" : "ok\n");
              });
            }
          });
        });

        const session = yield* Effect.acquireRelease(
          connectApksimControl({ port: server.port }),
          (client) => client.close,
        );

        const bytes = yield* session.screenshot();
        expect(bytes).toEqual(fakePng);

        const okPath = capturedShotPaths[0]!;
        expect(/\s/.test(okPath)).toBe(false);
        const normalizedTmp = NodePath.resolve(NodeOS.tmpdir());
        expect(
          NodePath.resolve(okPath).startsWith(normalizedTmp) ||
            NodePath.resolve(okPath).startsWith("/tmp"),
        ).toBe(true);

        const existsAfterSuccess = yield* Effect.promise(() =>
          NodeFSP.access(okPath).then(
            () => true,
            () => false,
          ),
        );
        expect(existsAfterSuccess).toBe(false);

        shouldFail = true;
        const failExit = yield* Effect.exit(session.screenshot());
        expect(Exit.isFailure(failExit)).toBe(true);

        const failedPath = capturedShotPaths[1]!;
        const existsAfterFailure = yield* Effect.promise(() =>
          NodeFSP.access(failedPath).then(
            () => true,
            () => false,
          ),
        );
        expect(existsAfterFailure).toBe(false);
      }),
  );

  it.live("closes the control socket when an unterminated line exceeds the buffer cap", () =>
    Effect.gen(function* () {
      const server = yield* startFakeServer((socket) => {
        attachLineReader(socket, (line) => {
          if (line === "flood") {
            const chunk = Buffer.alloc(1024 * 1024, 0x61);
            for (let i = 0; i < 17; i += 1) {
              if (!socket.destroyed) socket.write(chunk);
            }
          }
        });
      });

      const session = yield* Effect.acquireRelease(
        connectApksimControl({ port: server.port }),
        (client) => client.close,
      );

      const exit = yield* Effect.exit(session.command("flood"));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = exit.cause.reasons.find((r) => r._tag === "Fail");
        expect(failure?._tag === "Fail" && failure.error).toMatchObject({
          _tag: "ApksimControlError",
          operation: "flood",
          reason: "closed",
        });
      }
    }),
  );

  it.live("destroys a desynchronized control socket after command timeout", () =>
    Effect.gen(function* () {
      const server = yield* startFakeServer((socket) => {
        attachLineReader(socket, () => {
          // Intentionally never reply to trigger client timeout.
        });
      });

      const session = yield* Effect.acquireRelease(
        connectApksimControl({ port: server.port }),
        (client) => client.close,
      );

      const firstExit = yield* Effect.exit(session.command("hang", 25));
      expect(Exit.isFailure(firstExit)).toBe(true);
      if (Exit.isFailure(firstExit)) {
        const failure = firstExit.cause.reasons.find((r) => r._tag === "Fail");
        expect(failure?._tag === "Fail" && failure.error).toMatchObject({
          _tag: "ApksimControlError",
          operation: "hang",
          reason: "timeout",
        });
      }

      const secondExit = yield* Effect.exit(session.command("info"));
      expect(Exit.isFailure(secondExit)).toBe(true);
      if (Exit.isFailure(secondExit)) {
        const failure = secondExit.cause.reasons.find((r) => r._tag === "Fail");
        expect(failure?._tag === "Fail" && failure.error).toMatchObject({
          _tag: "ApksimControlError",
          operation: "info",
          reason: "closed",
        });
      }
    }),
  );
});
