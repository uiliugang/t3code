// oxlint-disable effecttsgo/node-builtin-import -- Loopback HTTP/WS client verification requires node:http and node:path.
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { parseSemuPacket } from "../../../../packages/client-runtime/src/device/stream.ts";
import {
  ApksimControlError,
  type ApksimControlSession,
  type ApksimFrame,
  type ApksimInfo,
  type ApksimNode,
} from "./ApksimControlClient.ts";
import {
  encodeSemuPacket,
  startApksimBridgeServer,
  translateAndroidKeycodeToApksim,
  type ApksimAgentCommandResponse,
  type ApksimBridgeDeviceHandle,
} from "./ApksimBridgeServer.ts";

interface HttpReply {
  readonly status: number;
  readonly body: string;
  readonly json: () => unknown;
}

const httpRequest = (
  origin: string,
  path: string,
  options?: {
    readonly method?: string;
    readonly token?: string | null;
    readonly body?: unknown;
    readonly rawBody?: string;
  },
): Promise<HttpReply> =>
  new Promise((resolve, reject) => {
    const url = new URL(path, origin);
    const payload =
      options?.rawBody !== undefined
        ? Buffer.from(options.rawBody, "utf8")
        : options?.body !== undefined
          ? Buffer.from(JSON.stringify(options.body), "utf8")
          : undefined;
    const headers: Record<string, string> = {};
    if (options?.token !== undefined && options.token !== null) {
      headers.Authorization = `Bearer ${options.token}`;
    }
    if (payload !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(payload.byteLength);
    }
    const req = NodeHttp.request(
      url,
      {
        method: options?.method ?? "GET",
        agent: false,
        headers,
      },
      (res) => {
        const chunks: Array<Buffer> = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            body,
            json: () => JSON.parse(body) as unknown,
          });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) {
      req.end(payload);
    } else {
      req.end();
    }
  });

const openWs = (
  origin: string,
  path: string,
  token?: string | null,
): Promise<{
  readonly ws: NodeWS.WebSocket;
  readonly close: () => Promise<void>;
}> =>
  new Promise((resolve, reject) => {
    const wsUrl = `${origin.replace(/^http/, "ws")}${path}`;
    const headers: Record<string, string> = {};
    if (token !== undefined && token !== null) {
      headers.Authorization = `Bearer ${token}`;
    }
    const ws = new NodeWS.WebSocket(wsUrl, { headers });
    ws.once("open", () => {
      resolve({
        ws,
        close: () =>
          new Promise<void>((done) => {
            if (ws.readyState === NodeWS.WebSocket.CLOSED) {
              done();
              return;
            }
            ws.once("close", () => done());
            ws.close();
          }),
      });
    });
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      const err = Object.assign(new Error(`WS upgrade rejected: ${res.statusCode}`), {
        statusCode: res.statusCode,
      });
      reject(err);
    });
    ws.once("error", reject);
  });

interface FakeStreamSubscription {
  readonly onFrame: (frame: ApksimFrame) => void;
  readonly onClose: () => void;
  closed: boolean;
  keyframeRequests: number;
}

interface FakeControlHarness {
  readonly session: ApksimControlSession;
  readonly commands: Array<string>;
  readonly subscriptions: Array<FakeStreamSubscription>;
  info: ApksimInfo;
  nodes: ReadonlyArray<ApksimNode>;
  screenshotBytes: Uint8Array;
  onCommand?: (line: string) => Effect.Effect<string, ApksimControlError>;
  waitForCommands: (count: number) => Promise<void>;
  waitForSubscription: (index: number) => Promise<FakeStreamSubscription>;
  waitForSubscriptionClose: (index: number) => Promise<void>;
  waitForKeyframeRequest: (totalCount: number) => Promise<void>;
}

const makeFakeControl = (options?: {
  readonly info?: Partial<ApksimInfo>;
  readonly nodes?: ReadonlyArray<ApksimNode>;
  readonly screenshotBytes?: Uint8Array;
  readonly onCommand?: (line: string) => Effect.Effect<string, ApksimControlError>;
}): FakeControlHarness => {
  const commands: Array<string> = [];
  const subscriptions: Array<FakeStreamSubscription> = [];
  const commandWaiters: Array<{ readonly target: number; readonly resolve: () => void }> = [];
  const subWaiters: Array<{
    readonly index: number;
    readonly resolve: (sub: FakeStreamSubscription) => void;
  }> = [];
  const closeWaiters: Array<{ readonly index: number; readonly resolve: () => void }> = [];
  const keyframeWaiters: Array<{ readonly target: number; readonly resolve: () => void }> = [];
  let totalKeyframes = 0;

  const harness: FakeControlHarness = {
    commands,
    subscriptions,
    info: {
      width: 1080,
      height: 2400,
      density: 2.625,
      rotation: 0,
      activity: "com.example.app/.MainActivity",
      packageName: "com.example.app",
      name: "phone",
      ...options?.info,
    },
    nodes: options?.nodes ?? [],
    screenshotBytes:
      options?.screenshotBytes ??
      Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef),
    ...(options?.onCommand ? { onCommand: options.onCommand } : {}),
    waitForCommands: (count) => {
      if (commands.length >= count) return Promise.resolve();
      const deferred = Promise.withResolvers<void>();
      commandWaiters.push({ target: count, resolve: deferred.resolve });
      return deferred.promise;
    },
    waitForSubscription: (index) => {
      const existing = subscriptions[index];
      if (existing) return Promise.resolve(existing);
      const deferred = Promise.withResolvers<FakeStreamSubscription>();
      subWaiters.push({ index, resolve: deferred.resolve });
      return deferred.promise;
    },
    waitForSubscriptionClose: (index) => {
      if (subscriptions[index]?.closed) return Promise.resolve();
      const deferred = Promise.withResolvers<void>();
      closeWaiters.push({ index, resolve: deferred.resolve });
      return deferred.promise;
    },
    waitForKeyframeRequest: (target) => {
      if (totalKeyframes >= target) return Promise.resolve();
      const deferred = Promise.withResolvers<void>();
      keyframeWaiters.push({ target, resolve: deferred.resolve });
      return deferred.promise;
    },
    session: {
      command: (line) => {
        commands.push(line);
        for (let i = commandWaiters.length - 1; i >= 0; i -= 1) {
          if (commands.length >= commandWaiters[i]!.target) {
            const waiter = commandWaiters.splice(i, 1)[0]!;
            waiter.resolve();
          }
        }
        return harness.onCommand ? harness.onCommand(line) : Effect.succeed("ok");
      },
      info: () => Effect.succeed(harness.info),
      nodes: () => Effect.succeed(harness.nodes),
      resolveRef: (rawRef) => {
        const normalized = rawRef.trim().replace(/^@/, "").split("~")[0];
        return harness.nodes.find((node) => node.ref === normalized);
      },
      screenshot: () => Effect.succeed(harness.screenshotBytes),
      subscribeFrames: (onFrame, onClose) =>
        Effect.sync(() => {
          const index = subscriptions.length;
          const sub: FakeStreamSubscription = {
            onFrame,
            onClose,
            closed: false,
            keyframeRequests: 0,
          };
          subscriptions.push(sub);
          for (let i = subWaiters.length - 1; i >= 0; i -= 1) {
            if (subWaiters[i]!.index === index) {
              const waiter = subWaiters.splice(i, 1)[0]!;
              waiter.resolve(sub);
            }
          }
          return {
            requestKeyframe: () => {
              sub.keyframeRequests += 1;
              totalKeyframes += 1;
              for (let i = keyframeWaiters.length - 1; i >= 0; i -= 1) {
                if (totalKeyframes >= keyframeWaiters[i]!.target) {
                  const waiter = keyframeWaiters.splice(i, 1)[0]!;
                  waiter.resolve();
                }
              }
            },
            close: () => {
              if (sub.closed) return;
              sub.closed = true;
              onClose();
              for (let i = closeWaiters.length - 1; i >= 0; i -= 1) {
                if (closeWaiters[i]!.index === index) {
                  const waiter = closeWaiters.splice(i, 1)[0]!;
                  waiter.resolve();
                }
              }
            },
          };
        }),
      close: Effect.void,
    },
  };
  return harness;
};

interface DeviceHarness {
  readonly handle: ApksimBridgeDeviceHandle;
  control: FakeControlHarness | null;
  loadedApk: string | null;
  dimensions: { width: number; height: number };
  workspaceRoot: string | undefined;
  logs: Array<string>;
  readonly loadedApkPaths: Array<string>;
  readonly compatPaths: Array<string>;
  compatReport: string | null;
  closedCount: number;
}

const makeDeviceHarness = (options?: {
  readonly id?: string;
  readonly control?: FakeControlHarness | null;
  readonly loadedApk?: string | null;
  readonly dimensions?: { width: number; height: number };
  readonly workspaceRoot?: string;
  readonly logs?: Array<string>;
  readonly compatReport?: string | null;
}): DeviceHarness => {
  const harness: DeviceHarness = {
    control: options?.control ?? null,
    loadedApk: options?.loadedApk ?? null,
    dimensions: options?.dimensions ?? { width: 1080, height: 2400 },
    workspaceRoot: options?.workspaceRoot,
    logs: options?.logs ?? ["[apksim] boot complete", "[app] MainActivity resumed"],
    loadedApkPaths: [],
    compatPaths: [],
    compatReport: options?.compatReport ?? null,
    closedCount: 0,
    handle: {
      id: options?.id ?? "apksim:default",
      getControl: () => harness.control?.session ?? null,
      getDimensions: () => harness.dimensions,
      getWorkspaceRoot: () => harness.workspaceRoot,
      getLoadedApk: () => harness.loadedApk,
      loadApk: (apkPath) =>
        Effect.sync(() => {
          harness.loadedApkPaths.push(apkPath);
          harness.loadedApk = apkPath;
          return {
            packageName: "com.example.app",
            activity: "com.example.app/.MainActivity",
            apkPath,
          };
        }),
      getRecentLogs: (limit) =>
        limit !== undefined ? harness.logs.slice(-limit) : [...harness.logs],
      runCompat: (apkPath) =>
        Effect.sync(() => {
          harness.compatPaths.push(apkPath);
          return harness.compatReport;
        }),
      closeSession: () =>
        Effect.sync(() => {
          harness.closedCount += 1;
        }),
    },
  };
  return harness;
};

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
};

describe("encodeSemuPacket & translateAndroidKeycodeToApksim", () => {
  it("round-trips SEMU keyframe and delta packets with parseSemuPacket", () => {
    const keyAnnexB = Uint8Array.of(
      0x00,
      0x00,
      0x00,
      0x01,
      0x67,
      0x42,
      0xe0,
      0x1e,
      0x00,
      0x00,
      0x01,
      0x65,
    );
    const keyPacket = encodeSemuPacket({
      isKey: true,
      presentMicros: 123_456_789_012n,
      annexB: keyAnnexB,
    });

    expect(keyPacket.byteLength).toBe(16 + keyAnnexB.byteLength);
    const keyView = new DataView(keyPacket.buffer, keyPacket.byteOffset, 16);
    expect(keyView.getUint32(0, false)).toBe(0x53454d55);
    expect(keyView.getUint8(4)).toBe(1);
    expect(keyView.getUint8(5)).toBe(1);
    expect(keyView.getUint8(6)).toBe(0);
    expect(keyView.getUint8(7)).toBe(0);
    expect(keyView.getBigUint64(8, false)).toBe(123_456_789_012n);

    const parsedKey = parseSemuPacket(toArrayBuffer(keyPacket));
    expect(parsedKey.isKey).toBe(true);
    expect(parsedKey.timestamp).toBe(123_456_789_012);
    expect(parsedKey.data).toEqual(keyAnnexB);

    const deltaAnnexB = Uint8Array.of(0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x02);
    const deltaPacket = encodeSemuPacket({
      isKey: false,
      presentMicros: 987_654n,
      annexB: deltaAnnexB,
    });
    const parsedDelta = parseSemuPacket(toArrayBuffer(deltaPacket));
    expect(parsedDelta.isKey).toBe(false);
    expect(parsedDelta.timestamp).toBe(987_654);
    expect(parsedDelta.data).toEqual(deltaAnnexB);

    const hugePts = BigInt(Number.MAX_SAFE_INTEGER) + 42n;
    const hugePacket = encodeSemuPacket({
      isKey: true,
      presentMicros: hugePts,
      annexB: deltaAnnexB,
    });
    const parsedHuge = parseSemuPacket(toArrayBuffer(hugePacket));
    expect(parsedHuge.isKey).toBe(true);
    expect(parsedHuge.timestamp).toBeNull();
    expect(parsedHuge.data).toEqual(deltaAnnexB);
  });

  it("maps Android keycodes to apksim key names and returns null for unmapped keycodes", () => {
    expect(translateAndroidKeycodeToApksim(19)).toBe("DPAD_UP");
    expect(translateAndroidKeycodeToApksim(20)).toBe("DPAD_DOWN");
    expect(translateAndroidKeycodeToApksim(21)).toBe("DPAD_LEFT");
    expect(translateAndroidKeycodeToApksim(22)).toBe("DPAD_RIGHT");
    expect(translateAndroidKeycodeToApksim(61)).toBe("TAB");
    expect(translateAndroidKeycodeToApksim(66)).toBe("ENTER");
    expect(translateAndroidKeycodeToApksim(67)).toBe("DEL");
    expect(translateAndroidKeycodeToApksim(92)).toBe("PAGE_UP");
    expect(translateAndroidKeycodeToApksim(93)).toBe("PAGE_DOWN");
    expect(translateAndroidKeycodeToApksim(112)).toBe("FORWARD_DEL");
    expect(translateAndroidKeycodeToApksim(122)).toBe("MOVE_HOME");
    expect(translateAndroidKeycodeToApksim(123)).toBe("MOVE_END");
    expect(translateAndroidKeycodeToApksim(999)).toBeNull();
  });
});

describe("ApksimBridgeServer", () => {
  it.live(
    "rejects unauthenticated HTTP and WS requests with 401 and unknown devices with 404",
    () =>
      Effect.gen(function* () {
        const bridge = yield* startApksimBridgeServer;
        const device = makeDeviceHarness();
        bridge.attachDevice(device.handle);

        expect(bridge.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        expect(bridge.token).toMatch(/^[0-9a-f]{64}$/);

        const wrongSameLength = (bridge.token.startsWith("0") ? "1" : "0") + bridge.token.slice(1);

        for (const token of [null, "", "short", wrongSameLength]) {
          const apiReply = yield* Effect.promise(() =>
            httpRequest(bridge.origin, "/vendor/serve-emu/api", { token }),
          );
          expect(apiReply.status).toBe(401);

          const healthReply = yield* Effect.promise(() =>
            httpRequest(bridge.origin, `/vendor/serve-emu/health?device=${device.handle.id}`, {
              token,
            }),
          );
          expect(healthReply.status).toBe(401);

          const cmdReply = yield* Effect.promise(() =>
            httpRequest(bridge.origin, "/agent/command", {
              method: "POST",
              token,
              body: { deviceId: device.handle.id, command: "apps", args: [] },
            }),
          );
          expect(cmdReply.status).toBe(401);

          yield* Effect.promise(() =>
            expect(
              openWs(
                bridge.origin,
                `/vendor/serve-emu/ws?device=${encodeURIComponent(device.handle.id)}&frame-meta=1`,
                token,
              ),
            ).rejects.toMatchObject({ statusCode: 401 }),
          );
        }

        const missingHealth = yield* Effect.promise(() =>
          httpRequest(bridge.origin, "/vendor/serve-emu/health?device=missing", {
            token: bridge.token,
          }),
        );
        expect(missingHealth.status).toBe(404);

        yield* Effect.promise(() =>
          expect(
            openWs(bridge.origin, "/vendor/serve-emu/ws?device=missing&frame-meta=1", bridge.token),
          ).rejects.toMatchObject({ statusCode: 404 }),
        );
      }).pipe(Effect.scoped),
  );

  it.live("serves serve-emu api, health, accessibility, and fold routes cleanly", () =>
    Effect.gen(function* () {
      const bridge = yield* startApksimBridgeServer;
      const device = makeDeviceHarness({
        id: "apksim:phone",
        dimensions: { width: 822, height: 1782 },
      });
      bridge.attachDevice(device.handle);

      const apiRes = yield* Effect.promise(() =>
        httpRequest(bridge.origin, "/vendor/serve-emu/api?device=apksim:phone", {
          token: bridge.token,
        }),
      );
      expect(apiRes.status).toBe(200);
      expect(apiRes.json()).toEqual({});

      const awaitingHealth = yield* Effect.promise(() =>
        httpRequest(bridge.origin, "/vendor/serve-emu/health?device=apksim:phone", {
          token: bridge.token,
        }),
      );
      expect(awaitingHealth.status).toBe(200);
      expect(awaitingHealth.json()).toEqual({ ok: true, status: "awaiting_apk" });

      const awaitingAx = yield* Effect.promise(() =>
        httpRequest(bridge.origin, "/vendor/serve-emu/api/accessibility?device=apksim:phone", {
          token: bridge.token,
        }),
      );
      expect(awaitingAx.status).toBe(200);
      expect(awaitingAx.json()).toEqual({ nodes: [] });

      const awaitingFold = yield* Effect.promise(() =>
        httpRequest(bridge.origin, "/vendor/serve-emu/api/fold?device=apksim:phone", {
          token: bridge.token,
        }),
      );
      expect(awaitingFold.status).toBe(200);
      expect(awaitingFold.json()).toMatchObject({
        ok: true,
        supported: false,
        fold: { supported: false, posture: null, hingeAngle: null },
      });

      const control = makeFakeControl({
        info: { width: 822, height: 1782 },
        nodes: [
          {
            ref: "e1",
            bounds: [40, 120, 400, 200],
            tap: [220, 160],
            clickable: true,
            field: false,
            password: false,
            text: "Sign in",
            hint: "",
            desc: "",
            id: "btn_sign_in",
            role: "Button",
          },
          {
            ref: "e2",
            bounds: [40, 240, 780, 320],
            tap: [410, 280],
            clickable: false,
            field: true,
            password: false,
            text: "",
            hint: "Email address",
            desc: "",
            id: "",
            role: "",
          },
        ],
        onCommand: (line) => {
          if (line === "fold") {
            return Effect.succeed("half, hinge 110 (pixel-10-pro-fold)");
          }
          if (line === "fold open") {
            return Effect.fail(
              new ApksimControlError({
                operation: "fold",
                reason: "command_failed",
                cause: "error: pixel-10-pro-fold does not fold",
              }),
            );
          }
          return Effect.succeed("ok");
        },
      });
      device.control = control;

      const streamingHealth = yield* Effect.promise(() =>
        httpRequest(bridge.origin, "/vendor/serve-emu/health?device=apksim:phone", {
          token: bridge.token,
        }),
      );
      expect(streamingHealth.status).toBe(200);
      expect(streamingHealth.json()).toEqual({ ok: true, status: "streaming" });

      const axRes = yield* Effect.promise(() =>
        httpRequest(bridge.origin, "/vendor/serve-emu/api/accessibility?device=apksim:phone", {
          token: bridge.token,
        }),
      );
      expect(axRes.status).toBe(200);
      expect(axRes.json()).toEqual({
        nodes: [
          {
            id: "root",
            text: "",
            contentDescription: "",
            className: "android.widget.FrameLayout",
            clickable: false,
            bounds: { left: 0, top: 0, right: 822, bottom: 1782 },
          },
          {
            id: "btn_sign_in",
            text: "Sign in",
            contentDescription: "",
            className: "Button",
            clickable: true,
            bounds: { left: 40, top: 120, right: 400, bottom: 200 },
          },
          {
            id: "e2",
            text: "",
            contentDescription: "Email address",
            className: "EditText",
            clickable: true,
            bounds: { left: 40, top: 240, right: 780, bottom: 320 },
          },
        ],
      });

      const initialFoldGet = yield* Effect.promise(() =>
        httpRequest(bridge.origin, "/vendor/serve-emu/api/fold?device=apksim:phone", {
          token: bridge.token,
        }),
      );
      expect(initialFoldGet.status).toBe(200);
      expect(initialFoldGet.json()).toMatchObject({
        ok: true,
        supported: true,
        fold: { supported: true, posture: "half_opened", hingeAngle: 110 },
      });

      const malformedFoldPost = yield* Effect.promise(() =>
        httpRequest(bridge.origin, "/vendor/serve-emu/api/fold?device=apksim:phone", {
          method: "POST",
          token: bridge.token,
          rawBody: "{not-json",
        }),
      );
      expect(malformedFoldPost.status).toBe(400);

      const emptyFoldPost = yield* Effect.promise(() =>
        httpRequest(bridge.origin, "/vendor/serve-emu/api/fold?device=apksim:phone", {
          method: "POST",
          token: bridge.token,
          body: {},
        }),
      );
      expect(emptyFoldPost.status).toBe(400);

      const nonFoldablePost = yield* Effect.promise(() =>
        httpRequest(bridge.origin, "/vendor/serve-emu/api/fold?device=apksim:phone", {
          method: "POST",
          token: bridge.token,
          body: { posture: "opened" },
        }),
      );
      expect(nonFoldablePost.status).toBe(200);
      expect(nonFoldablePost.json()).toMatchObject({
        ok: true,
        supported: false,
        fold: { supported: false, posture: null, hingeAngle: null },
      });

      const foldableAnglePost = yield* Effect.promise(() =>
        httpRequest(bridge.origin, "/vendor/serve-emu/api/fold?device=apksim:phone", {
          method: "POST",
          token: bridge.token,
          body: { angle: 110 },
        }),
      );
      expect(foldableAnglePost.status).toBe(200);
      expect(foldableAnglePost.json()).toMatchObject({
        ok: true,
        supported: true,
        fold: { supported: true, posture: "half_opened", hingeAngle: 110 },
      });
      expect(control.commands).toContain("fold");
      expect(control.commands).toContain("fold open");
      expect(control.commands).toContain("fold angle 110");
    }).pipe(Effect.scoped),
  );

  it.live(
    "streams SEMU frames, emits video-session on resize and reset, shares one upstream stream, and forwards WS input",
    () =>
      Effect.gen(function* () {
        const bridge = yield* startApksimBridgeServer;
        const control = makeFakeControl();
        const device = makeDeviceHarness({
          id: "apksim:stream",
          control: null,
          dimensions: { width: 1080, height: 2400 },
        });
        bridge.attachDevice(device.handle);

        const viewer1 = yield* Effect.promise(() =>
          openWs(
            bridge.origin,
            "/vendor/serve-emu/ws?device=apksim:stream&frame-meta=1",
            bridge.token,
          ),
        );
        const viewer2 = yield* Effect.promise(() =>
          openWs(
            bridge.origin,
            "/vendor/serve-emu/ws?device=apksim:stream&frame-meta=1",
            bridge.token,
          ),
        );
        const inputOnly = yield* Effect.promise(() =>
          openWs(bridge.origin, "/vendor/serve-emu/ws?device=apksim:stream&video=0", bridge.token),
        );

        const v1Events: Array<
          | { readonly kind: "text"; readonly text: string }
          | { readonly kind: "binary"; readonly packet: ReturnType<typeof parseSemuPacket> }
        > = [];
        let v1WaitTarget = 0;
        let v1Waiter: PromiseWithResolvers<void> | null = null;
        const waitV1Events = (count: number) => {
          if (v1Events.length >= count) return Promise.resolve();
          v1WaitTarget = count;
          v1Waiter = Promise.withResolvers<void>();
          return v1Waiter.promise;
        };

        viewer1.ws.on("message", (data, isBinary) => {
          if (isBinary) {
            const bytes = Buffer.isBuffer(data)
              ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
              : new Uint8Array(data as ArrayBuffer);
            v1Events.push({ kind: "binary", packet: parseSemuPacket(toArrayBuffer(bytes)) });
          } else {
            const text = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
            v1Events.push({ kind: "text", text });
          }
          if (v1Waiter !== null && v1Events.length >= v1WaitTarget) {
            const resolve = v1Waiter.resolve;
            v1Waiter = null;
            resolve();
          }
        });

        let inputOnlyBinaryCount = 0;
        inputOnly.ws.on("message", (_data, isBinary) => {
          if (isBinary) inputOnlyBinaryCount += 1;
        });

        // Newly loading an APK on an awaiting_apk slot notifies connected viewers and opens one shared stream.
        device.control = control;
        bridge.notifyVideoSessionReset(device.handle.id);

        const [sub1] = yield* Effect.promise(() =>
          Promise.all([control.waitForSubscription(0), waitV1Events(1)]),
        );
        expect(control.subscriptions).toHaveLength(1);
        expect(v1Events[0]).toEqual({
          kind: "text",
          text: JSON.stringify({ type: "video-session" }),
        });

        const key1 = Uint8Array.of(0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x1f);
        const stillPng = Uint8Array.of(0x89, 0x50, 0x4e, 0x47);
        const resizedKey = Uint8Array.of(0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x20);

        sub1.onFrame({
          width: 540,
          height: 1200,
          deviceWidth: 1080,
          deviceHeight: 2400,
          presentMicros: 10_000n,
          encodeMicros: 400,
          codec: "h264",
          isKey: true,
          isStillPng: false,
          payload: key1,
        });
        // Still PNG and non-H.264 frames must be ignored.
        sub1.onFrame({
          width: 540,
          height: 1200,
          deviceWidth: 1080,
          deviceHeight: 2400,
          presentMicros: 15_000n,
          encodeMicros: 200,
          codec: "h264",
          isKey: false,
          isStillPng: true,
          payload: stillPng,
        });
        sub1.onFrame({
          width: 1200,
          height: 540,
          deviceWidth: 2400,
          deviceHeight: 1080,
          presentMicros: 20_000n,
          encodeMicros: 500,
          codec: "h264",
          isKey: true,
          isStillPng: false,
          payload: resizedKey,
        });

        yield* Effect.promise(() => waitV1Events(4));
        expect(v1Events[1]).toEqual({
          kind: "binary",
          packet: { isKey: true, timestamp: 10_000, data: key1 },
        });
        expect(v1Events[2]).toEqual({
          kind: "text",
          text: JSON.stringify({ type: "video-session" }),
        });
        expect(v1Events[3]).toEqual({
          kind: "binary",
          packet: { isKey: true, timestamp: 20_000, data: resizedKey },
        });
        expect(inputOnlyBinaryCount).toBe(0);

        // Late-joining viewer immediately receives the cached keyframe without hanging on a static screen.
        const lateFirstPacket = Promise.withResolvers<ReturnType<typeof parseSemuPacket>>();
        const lateWs = new NodeWS.WebSocket(
          `${bridge.origin.replace(/^http/, "ws")}/vendor/serve-emu/ws?device=apksim:stream&frame-meta=1`,
          { headers: { Authorization: `Bearer ${bridge.token}` } },
        );
        lateWs.once("message", (data, isBinary) => {
          expect(isBinary).toBe(true);
          const bytes = Buffer.isBuffer(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : new Uint8Array(data as ArrayBuffer);
          lateFirstPacket.resolve(parseSemuPacket(toArrayBuffer(bytes)));
        });
        const latePacket = yield* Effect.promise(() => lateFirstPacket.promise);
        expect(latePacket).toEqual({ isKey: true, timestamp: 20_000, data: resizedKey });
        yield* Effect.promise(
          () =>
            new Promise<void>((done) => {
              if (lateWs.readyState === NodeWS.WebSocket.CLOSED) {
                done();
                return;
              }
              lateWs.once("close", () => done());
              lateWs.close();
            }),
        );

        // Client reset-video triggers requestKeyframe(); touch clamps to [0, dims - 1] (2399x1079).
        const keyframeBeforeReset = sub1.keyframeRequests;
        viewer1.ws.send(JSON.stringify({ type: "reset-video", ack: false }));
        yield* Effect.promise(() => control.waitForKeyframeRequest(keyframeBeforeReset + 1));
        expect(sub1.keyframeRequests).toBe(keyframeBeforeReset + 1);

        inputOnly.ws.send(JSON.stringify({ type: "touch", action: "down", x: 0.5, y: 0.25 }));
        inputOnly.ws.send(JSON.stringify({ type: "touch", action: "move", x: 1.5, y: -0.2 }));
        inputOnly.ws.send(JSON.stringify({ type: "touch", action: "up", x: 0.5, y: 0.25 }));
        inputOnly.ws.send(JSON.stringify({ type: "text", text: " " }));
        inputOnly.ws.send(JSON.stringify({ type: "text", text: "hello  world" }));
        inputOnly.ws.send(JSON.stringify({ type: "key", keycode: 66 }));
        inputOnly.ws.send(JSON.stringify({ type: "key", keycode: 999 }));
        inputOnly.ws.send(JSON.stringify({ type: "back" }));
        inputOnly.ws.send(JSON.stringify({ type: "home" }));
        inputOnly.ws.send(JSON.stringify({ type: "recents" }));
        inputOnly.ws.send(JSON.stringify({ type: "power" }));

        yield* Effect.promise(() => control.waitForCommands(10));
        expect(control.commands).toEqual([
          "touch down 1200 270",
          "touch move 2399 0",
          "touch up 1200 270",
          `type64 ${Buffer.from(" ", "utf8").toString("base64")}`,
          `type64 ${Buffer.from("hello  world", "utf8").toString("base64")}`,
          "key ENTER",
          "back",
          "home",
          "key APP_SWITCH",
          "lock",
        ]);

        // notifyVideoSessionReset tears down the old subscription, sends video-session, and subscribes to the new control.
        const control2 = makeFakeControl();
        device.control = control2;
        bridge.notifyVideoSessionReset(device.handle.id);

        yield* Effect.promise(() =>
          Promise.all([
            control.waitForSubscriptionClose(0),
            control2.waitForSubscription(0),
            waitV1Events(5),
          ]),
        );
        expect(sub1.closed).toBe(true);
        expect(v1Events[4]).toEqual({
          kind: "text",
          text: JSON.stringify({ type: "video-session" }),
        });

        // Closing viewer1 keeps the shared stream open while viewer2 is connected; closing viewer2 closes it immediately.
        yield* Effect.promise(() => viewer1.close());
        expect(control2.subscriptions[0]?.closed).toBe(false);

        yield* Effect.promise(() => viewer2.close());
        yield* Effect.promise(() => control2.waitForSubscriptionClose(0));
        expect(control2.subscriptions[0]?.closed).toBe(true);

        yield* Effect.promise(() => inputOnly.close());
      }).pipe(Effect.scoped),
  );

  it.live(
    "drops stale delta frames under WS backpressure and triggers debounced requestKeyframe",
    () =>
      Effect.gen(function* () {
        const bridge = yield* startApksimBridgeServer;
        const control = makeFakeControl();
        const device = makeDeviceHarness({ id: "apksim:bp", control });
        bridge.attachDevice(device.handle);

        const viewer = yield* Effect.promise(() =>
          openWs(bridge.origin, "/vendor/serve-emu/ws?device=apksim:bp&frame-meta=1", bridge.token),
        );
        const sub = yield* Effect.promise(() => control.waitForSubscription(0));

        const receivedFrames: Array<readonly [number, number]> = [];
        let waiterTarget = 0;
        let waiter: PromiseWithResolvers<void> | null = null;
        const waitForFrameCount = (count: number) => {
          if (receivedFrames.length >= count) return Promise.resolve();
          waiterTarget = count;
          waiter = Promise.withResolvers<void>();
          return waiter.promise;
        };

        viewer.ws.on("message", (data, isBinary) => {
          if (!isBinary) return;
          const bytes = Buffer.isBuffer(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : new Uint8Array(data as ArrayBuffer);
          const packet = parseSemuPacket(toArrayBuffer(bytes));
          receivedFrames.push([packet.data[0]!, packet.data[1]!]);
          if (waiter !== null && receivedFrames.length >= waiterTarget) {
            const resolve = waiter.resolve;
            waiter = null;
            resolve();
          }
        });

        // Pause client reads and push 256 KiB keyframes until server bufferedAmount exceeds 512 KiB on any OS.
        viewer.ws.pause();

        const bigFill = new Uint8Array(256 * 1024);
        bigFill[0] = 0x11;
        bigFill[1] = 0x00;
        let sentBeforeDrop = 0;
        let droppedProbeIndex = -1;
        for (let i = 0; i < 64; i += 1) {
          sub.onFrame({
            width: 540,
            height: 1200,
            deviceWidth: 1080,
            deviceHeight: 2400,
            presentMicros: BigInt(1000 + i * 2),
            encodeMicros: 100,
            codec: "h264",
            isKey: true,
            isStillPng: false,
            payload: bigFill,
          });
          sentBeforeDrop += 1;

          sub.onFrame({
            width: 540,
            height: 1200,
            deviceWidth: 1080,
            deviceHeight: 2400,
            presentMicros: BigInt(1001 + i * 2),
            encodeMicros: 100,
            codec: "h264",
            isKey: false,
            isStillPng: false,
            payload: Uint8Array.of(0xd1, i),
          });
          if (sub.keyframeRequests >= 1) {
            droppedProbeIndex = i;
            break;
          }
          sentBeforeDrop += 1;
        }

        expect(droppedProbeIndex).toBeGreaterThanOrEqual(0);
        expect(sub.keyframeRequests).toBe(1);

        // A second delta burst while backed up is dropped and debounced so requestKeyframe is not spammed.
        sub.onFrame({
          width: 540,
          height: 1200,
          deviceWidth: 1080,
          deviceHeight: 2400,
          presentMicros: 2002n,
          encodeMicros: 100,
          codec: "h264",
          isKey: false,
          isStillPng: false,
          payload: Uint8Array.of(0xd2, 0x02),
        });
        expect(sub.keyframeRequests).toBe(1);

        // Resume client so all queued frames drain completely.
        viewer.ws.resume();
        yield* Effect.promise(() => waitForFrameCount(sentBeforeDrop));

        // Even after draining, a delta frame while awaitingKeyframe must still be skipped.
        sub.onFrame({
          width: 540,
          height: 1200,
          deviceWidth: 1080,
          deviceHeight: 2400,
          presentMicros: 2003n,
          encodeMicros: 100,
          codec: "h264",
          isKey: false,
          isStillPng: false,
          payload: Uint8Array.of(0xd3, 0x03),
        });

        // Recovery keyframe clears awaitingKeyframe, so it and the following delta are delivered.
        sub.onFrame({
          width: 540,
          height: 1200,
          deviceWidth: 1080,
          deviceHeight: 2400,
          presentMicros: 3000n,
          encodeMicros: 100,
          codec: "h264",
          isKey: true,
          isStillPng: false,
          payload: Uint8Array.of(0xee, 0x99),
        });
        sub.onFrame({
          width: 540,
          height: 1200,
          deviceWidth: 1080,
          deviceHeight: 2400,
          presentMicros: 3001n,
          encodeMicros: 100,
          codec: "h264",
          isKey: false,
          isStillPng: false,
          payload: Uint8Array.of(0xd4, 0x04),
        });

        yield* Effect.promise(() => waitForFrameCount(sentBeforeDrop + 2));
        expect(receivedFrames.slice(-2)).toEqual([
          [0xee, 0x99],
          [0xd4, 0x04],
        ]);
        expect(receivedFrames).not.toContainEqual([0xd1, droppedProbeIndex]);
        expect(receivedFrames).not.toContainEqual([0xd2, 0x02]);
        expect(receivedFrames).not.toContainEqual([0xd3, 0x03]);

        yield* Effect.promise(() => viewer.close());
      }).pipe(Effect.scoped),
  );

  it.live("handles POST /agent/command across all commands and reports clear no-APK errors", () =>
    Effect.gen(function* () {
      const bridge = yield* startApksimBridgeServer;
      const device = makeDeviceHarness({
        id: "apksim:agent",
        workspaceRoot: "/workspace/demo",
        logs: ["line-1", "line-2", "line-3"],
        compatReport: "libfoo.so: missing libc++_shared.so",
      });
      bridge.attachDevice(device.handle);

      const runCmd = (
        command: string,
        args: ReadonlyArray<string> = [],
        cwd?: string,
      ): Promise<ApksimAgentCommandResponse> =>
        httpRequest(bridge.origin, "/agent/command", {
          method: "POST",
          token: bridge.token,
          body: {
            deviceId: device.handle.id,
            session: "test-session",
            command,
            args,
            ...(cwd !== undefined ? { cwd } : {}),
          },
        }).then((reply) => {
          expect(reply.status).toBe(200);
          return reply.json() as ApksimAgentCommandResponse;
        });

      // Before any APK is loaded, commands needing a running app return clear guidance.
      const noApkSnap = yield* Effect.promise(() => runCmd("snapshot"));
      expect(noApkSnap).toEqual({
        ok: false,
        exitCode: 1,
        stderr:
          "No APK is loaded in this apksim device yet. Run `install <path-to-apk>` or pass `apkPath` to `device_open` first.\n",
      });

      const emptyApps = yield* Effect.promise(() => runCmd("apps"));
      expect(emptyApps).toMatchObject({ ok: true, stdout: "(no APK loaded yet)\n" });

      // install resolves relative paths against cwd and supports `<appName> <apkPath>`.
      const installed = yield* Effect.promise(() =>
        runCmd("install", ["DemoApp", "build/app-debug.apk"], "/tmp/project"),
      );
      expect(installed.ok).toBe(true);
      expect(device.loadedApkPaths).toEqual([
        NodePath.resolve("/tmp/project", "build/app-debug.apk"),
      ]);

      // Attach running control after APK load.
      const fakePng = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02);
      const control = makeFakeControl({
        info: {
          width: 1080,
          height: 2400,
          packageName: "com.example.app",
          activity: "com.example.app/.MainActivity",
        },
        nodes: [
          {
            ref: "e1",
            bounds: [10, 20, 210, 80],
            tap: [110, 50],
            clickable: true,
            field: false,
            password: false,
            text: "Submit",
            hint: "",
            desc: "",
            id: "btn_submit",
            role: "Button",
          },
          {
            ref: "e2",
            bounds: [10, 100, 410, 160],
            tap: [210, 130],
            clickable: false,
            field: true,
            password: false,
            text: "",
            hint: "Search",
            desc: "",
            id: "search_box",
            role: "EditText",
          },
          {
            ref: "e3",
            bounds: [10, 200, 300, 240],
            tap: [155, 220],
            clickable: false,
            field: false,
            password: false,
            text: "Static heading",
            hint: "",
            desc: "",
            id: "",
            role: "",
          },
        ],
        screenshotBytes: fakePng,
        onCommand: (line) => {
          if (line === "open myapp://orders/42" || line === "open https://example.com/app.apk") {
            return Effect.succeed("opening in com.example.app.OrderActivity");
          }
          if (line === "open myapp://missing") {
            return Effect.succeed("no activity in com.example.app handles myapp://missing");
          }
          if (line === "tap-text Continue") {
            return Effect.succeed("tapped 110,50");
          }
          if (line === "tap-text Missing") {
            return Effect.succeed("not found: Missing");
          }
          return Effect.succeed("ok");
        },
      });
      device.control = control;

      const loadedApps = yield* Effect.promise(() => runCmd("apps"));
      expect(loadedApps.ok).toBe(true);
      expect(loadedApps.stdout).toContain("com.example.app");

      // open deep link (including .apk URL), error reply handling, and --relaunch
      const openedUrl = yield* Effect.promise(() =>
        runCmd("open", ["--session", "s1", "com.example.app", "myapp://orders/42"]),
      );
      expect(openedUrl.ok).toBe(true);

      const openedApkUrl = yield* Effect.promise(() =>
        runCmd("open", ["https://example.com/app.apk"]),
      );
      expect(openedApkUrl.ok).toBe(true);
      expect(device.loadedApkPaths).toHaveLength(1);

      const failedUrl = yield* Effect.promise(() => runCmd("open", ["myapp://missing"]));
      expect(failedUrl.ok).toBe(false);
      expect(failedUrl.stderr).toContain("no activity");

      const relaunched = yield* Effect.promise(() =>
        runCmd("open", ["com.example.app", "--relaunch"]),
      );
      expect(relaunched.ok).toBe(true);

      // snapshot -i (interactive only) & snapshot --json
      const snapInteractive = yield* Effect.promise(() => runCmd("snapshot", ["-i"]));
      expect(snapInteractive.ok).toBe(true);
      expect(snapInteractive.stdout).toBe(
        '@e1 [button] "Submit" [10,20,210,80]\n@e2 [edittext] "Search" [10,100,410,160]\n',
      );

      const snapJson = yield* Effect.promise(() => runCmd("snapshot", ["--json"]));
      expect(snapJson.ok).toBe(true);
      expect(JSON.parse(snapJson.stdout ?? "{}")).toEqual({
        viewport: { width: 1080, height: 2400 },
        nodes: control.nodes,
      });

      // press @e1 (with global --session flag stripped), tap X Y, press label + --settle, and not-found error
      const pressedRef = yield* Effect.promise(() => runCmd("press", ["--session", "s1", "@e1"]));
      expect(pressedRef.ok).toBe(true);
      const tappedCoords = yield* Effect.promise(() => runCmd("tap", ["120", "340"]));
      expect(tappedCoords.ok).toBe(true);
      const pressedLabel = yield* Effect.promise(() => runCmd("press", ["Continue", "--settle"]));
      expect(pressedLabel.ok).toBe(true);
      expect(pressedLabel.stdout).toContain('@e1 [button] "Submit"');
      const missingLabel = yield* Effect.promise(() => runCmd("press", ["Missing"]));
      expect(missingLabel.ok).toBe(false);
      expect(missingLabel.stderr).toContain("not found: Missing");

      // fill @e2 hello (and `--` delimiter for flag-like text + multi-space preservation via type64)
      const filled = yield* Effect.promise(() => runCmd("fill", ["@e2", "hello  world"]));
      expect(filled.ok).toBe(true);
      const filledFlagText = yield* Effect.promise(() => runCmd("fill", ["@e2", "--", "--help"]));
      expect(filledFlagText.ok).toBe(true);

      // type, swipe, gesture pan (with negative dy)
      expect((yield* Effect.promise(() => runCmd("type", [" "]))).ok).toBe(true);
      expect(
        (yield* Effect.promise(() => runCmd("swipe", ["500", "1200", "500", "400", "250"]))).ok,
      ).toBe(true);
      expect(
        (yield* Effect.promise(() => runCmd("gesture", ["pan", "400", "900", "0", "-300", "200"])))
          .ok,
      ).toBe(true);

      // Hardware/navigation buttons
      for (const btn of ["back", "home", "recents", "app-switcher", "lock", "unlock"]) {
        expect((yield* Effect.promise(() => runCmd(btn))).ok).toBe(true);
      }

      // Settings commands (including underscore locale normalization)
      expect((yield* Effect.promise(() => runCmd("settings", ["appearance", "dark"]))).ok).toBe(
        true,
      );
      expect(
        (yield* Effect.promise(() => runCmd("settings", ["text-size", "extra-large"]))).ok,
      ).toBe(true);
      expect(
        (yield* Effect.promise(() =>
          runCmd("settings", ["permission", "grant", "android.permission.CAMERA"]),
        )).ok,
      ).toBe(true);
      expect((yield* Effect.promise(() => runCmd("settings", ["network", "offline"]))).ok).toBe(
        true,
      );
      expect((yield* Effect.promise(() => runCmd("settings", ["locale", "fr_FR"]))).ok).toBe(true);
      expect(
        (yield* Effect.promise(() => runCmd("settings", ["orientation", "landscape"]))).ok,
      ).toBe(true);

      expect(control.commands).toEqual([
        "open myapp://orders/42",
        "open https://example.com/app.apk",
        "open myapp://missing",
        "restart",
        "tap 110 50",
        "tap 120 340",
        "tap-text Continue",
        "settle 5000 200 1000",
        "tap-text Missing",
        "tap 210 130",
        `type64 ${Buffer.from("hello  world", "utf8").toString("base64")}`,
        "tap 210 130",
        `type64 ${Buffer.from("--help", "utf8").toString("base64")}`,
        `type64 ${Buffer.from(" ", "utf8").toString("base64")}`,
        "swipe 500 1200 500 400 250",
        "drag 400 900 400 600 200",
        "back",
        "home",
        "key APP_SWITCH",
        "key APP_SWITCH",
        "lock",
        "unlock",
        "appearance dark",
        "fontscale 1.3",
        "permission grant android.permission.CAMERA",
        "network offline",
        "locale fr-FR",
        "rotate landscape",
      ]);

      // screenshot returns pngBase64
      const shot = yield* Effect.promise(() => runCmd("screenshot"));
      expect(shot).toMatchObject({
        ok: true,
        pngBase64: Buffer.from(fakePng).toString("base64"),
      });

      // logs & logcat
      const logs = yield* Effect.promise(() => runCmd("logs", ["-n", "2"]));
      expect(logs).toMatchObject({ ok: true, stdout: "line-2\nline-3\n" });

      // compat strips global flags, uses loaded APK by default, and resolves explicit relative paths
      const compatLoaded = yield* Effect.promise(() => runCmd("compat", ["--session", "s1"]));
      expect(compatLoaded).toMatchObject({
        ok: true,
        stdout: "libfoo.so: missing libc++_shared.so\n",
      });
      expect(device.compatPaths[0]).toBe(NodePath.resolve("/tmp/project", "build/app-debug.apk"));

      const compatExplicit = yield* Effect.promise(() => runCmd("compat", ["other.apk"]));
      expect(compatExplicit.ok).toBe(true);
      expect(device.compatPaths[1]).toBe(NodePath.resolve("/workspace/demo", "other.apk"));

      // close invokes closeSession
      const closed = yield* Effect.promise(() => runCmd("close"));
      expect(closed).toMatchObject({ ok: true, stdout: "Closed session.\n" });
      expect(device.closedCount).toBe(1);

      // Oversized request bodies (> 1 MB) are rejected with 413
      const hugeReply = yield* Effect.promise(() =>
        httpRequest(bridge.origin, "/agent/command", {
          method: "POST",
          token: bridge.token,
          rawBody: "x".repeat(1024 * 1024 + 64),
        }),
      );
      expect(hugeReply.status).toBe(413);
    }).pipe(Effect.scoped),
  );
});
