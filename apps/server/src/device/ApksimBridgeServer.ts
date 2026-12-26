// oxlint-disable effecttsgo/node-builtin-import -- Local loopback HTTP/WS bridge server requires node:http, node:crypto, node:fs, node:path, and node:stream.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type {
  ApksimControlError,
  ApksimControlSession,
  ApksimFrame,
  ApksimNode,
} from "./ApksimControlClient.ts";

const SEMU_MAGIC = 0x53454d55;
const SEMU_VERSION = 1;
const SEMU_FLAG_KEY = 1;
const SEMU_HEADER_BYTES = 16;

const MAX_HTTP_BODY_BYTES = 1024 * 1024;
const MAX_WS_PAYLOAD_BYTES = 256 * 1024;
const BACKPRESSURE_DELTA_DROP_BYTES = 512 * 1024;
const BACKPRESSURE_KEYFRAME_MAX_BYTES = 2 * 1024 * 1024;
const KEYFRAME_DEBOUNCE_MS = 500;
const SETTLE_COMMAND = "settle 5000 200 1000";

const GLOBAL_AGENT_VALUE_FLAGS = new Set([
  "--config",
  "--daemon-auth-token",
  "--daemon-base-url",
  "--device",
  "--platform",
  "--serial",
  "--session",
  "--state-dir",
  "--timeout",
  "--udid",
  "-d",
  "-s",
]);

export class ApksimBridgeError extends Schema.TaggedError<ApksimBridgeError>()(
  "ApksimBridgeError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

const APK_EXTENSION_RE = /\.(?:apk|apks|xapk|apkm)$/i;
const REF_ARG_RE = /^(?:@.+|e\d+(?:~.*)?)$/;
const PERMISSION_NAME_RE = /^[A-Za-z0-9_.]+$/;
const LOCALE_TAG_RE = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/;

const NO_APK_STDERR =
  "No APK is loaded in this apksim device yet. Run `install <path-to-apk>` or pass `apkPath` to `device_open` first.\n";

const ANDROID_KEYCODE_MAP: Readonly<Record<number, string>> = {
  19: "DPAD_UP",
  20: "DPAD_DOWN",
  21: "DPAD_LEFT",
  22: "DPAD_RIGHT",
  61: "TAB",
  66: "ENTER",
  67: "DEL",
  92: "PAGE_UP",
  93: "PAGE_DOWN",
  112: "FORWARD_DEL",
  122: "MOVE_HOME",
  123: "MOVE_END",
};

const TEXT_SIZE_SCALE: Readonly<Record<string, string>> = {
  small: "0.85",
  default: "1.0",
  large: "1.15",
  "extra-large": "1.3",
};

const ORIENTATION_ROTATE_MAP: Readonly<Record<string, string>> = {
  portrait: "portrait",
  portrait_upside_down: "portrait",
  landscape: "landscape",
  landscape_left: "landscape",
  landscape_right: "landscape",
  left: "left",
  right: "right",
};

const AGENT_COMMAND_SCHEMA = Schema.Struct({
  deviceId: Schema.String.check(Schema.isMinLength(1)),
  session: Schema.optionalKey(Schema.String),
  command: Schema.String.check(Schema.isMinLength(1)),
  args: Schema.Array(Schema.String),
  cwd: Schema.optionalKey(Schema.String),
});

const decodeAgentCommand = Schema.decodeUnknownOption(Schema.fromJsonString(AGENT_COMMAND_SCHEMA));
const decodeUnknownJsonObject = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const WS_CLIENT_MESSAGE_SCHEMA = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("reset-video"),
  }),
  Schema.Struct({
    type: Schema.Literal("touch"),
    action: Schema.Literals(["down", "move", "up"]),
    x: Schema.Finite,
    y: Schema.Finite,
  }),
  Schema.Struct({
    type: Schema.Literal("text"),
    text: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("key"),
    keycode: Schema.Finite,
  }),
  Schema.Struct({
    type: Schema.Literals(["back", "home", "recents", "power"]),
  }),
]);

const decodeWsClientMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(WS_CLIENT_MESSAGE_SCHEMA),
);

export interface ApksimBridgeDeviceHandle {
  readonly id: string;
  readonly getControl: () => ApksimControlSession | null;
  readonly getDimensions: () => { readonly width: number; readonly height: number };
  readonly getWorkspaceRoot: () => string | undefined;
  readonly getLoadedApk: () => string | null;
  readonly loadApk: (apkPath: string) => Effect.Effect<
    {
      readonly packageName: string | null;
      readonly activity: string | null;
      readonly apkPath: string;
    },
    Error
  >;
  readonly getRecentLogs: (limit?: number) => ReadonlyArray<string>;
  readonly runCompat: (apkPath: string) => Effect.Effect<string | null>;
  readonly closeSession?: () => Effect.Effect<void>;
}

export interface ApksimAgentCommandRequest {
  readonly deviceId: string;
  readonly session?: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
}

export interface ApksimAgentCommandResponse {
  readonly ok: boolean;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly pngBase64?: string;
  readonly exitCode?: number;
}

export interface ApksimBridgeServer {
  readonly origin: string;
  readonly token: string;
  readonly attachDevice: (handle: ApksimBridgeDeviceHandle) => void;
  readonly detachDevice: (deviceId: string) => void;
  readonly notifyVideoSessionReset: (deviceId: string) => void;
  readonly stop: Effect.Effect<void>;
}

interface FoldState {
  readonly supported: boolean;
  readonly posture: "closed" | "half_opened" | "opened" | null;
  readonly hingeAngle: number | null;
}

const UNSUPPORTED_FOLD_RESPONSE = {
  ok: true,
  supported: false,
  fold: {
    supported: false,
    posture: null,
    hingeAngle: null,
  },
} as const;

interface VideoViewer {
  readonly ws: NodeWS.WebSocket;
  readonly videoEnabled: boolean;
  awaitingKeyframe: boolean;
}

interface ActiveFrameStream {
  readonly generation: number;
  readonly control: ApksimControlSession;
  readonly requestKeyframe: () => void;
  readonly close: () => void;
}

interface DeviceState {
  handle: ApksimBridgeDeviceHandle;
  readonly viewers: Set<VideoViewer>;
  streamGeneration: number;
  activeStream: ActiveFrameStream | null;
  streamStartingGeneration: number | null;
  streamStartingControl: ApksimControlSession | null;
  lastFrameWidth: number | null;
  lastFrameHeight: number | null;
  lastKeyframePacket: Uint8Array | null;
  hasFrameDeviceDimensions: boolean;
  deviceWidth: number;
  deviceHeight: number;
  lastKeyframeRequestMs: number;
  foldState: FoldState | null;
  pendingTouchMoveSlot: { line: string } | null;
  inputChain: Promise<void>;
}

export const encodeSemuPacket = (frame: {
  readonly isKey: boolean;
  readonly presentMicros: bigint;
  readonly annexB: Uint8Array;
}): Uint8Array => {
  const out = new Uint8Array(SEMU_HEADER_BYTES + frame.annexB.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, SEMU_HEADER_BYTES);
  view.setUint32(0, SEMU_MAGIC, false);
  view.setUint8(4, SEMU_VERSION);
  view.setUint8(5, frame.isKey ? SEMU_FLAG_KEY : 0);
  view.setUint8(6, 0);
  view.setUint8(7, 0);
  view.setBigUint64(8, frame.presentMicros < 0n ? 0n : frame.presentMicros, false);
  out.set(frame.annexB, SEMU_HEADER_BYTES);
  return out;
};

export const translateAndroidKeycodeToApksim = (keycode: number): string | null =>
  ANDROID_KEYCODE_MAP[keycode] ?? null;

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

const isFiniteNumberToken = (token: string): boolean => {
  if (token.trim().length === 0) return false;
  return Number.isFinite(Number(token));
};

const isAuthorized = (
  authHeader: string | ReadonlyArray<string> | undefined,
  expectedTokenBytes: Buffer,
): boolean => {
  if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
    return false;
  }
  const providedBytes = Buffer.from(authHeader.slice("Bearer ".length), "utf8");
  if (providedBytes.byteLength !== expectedTokenBytes.byteLength) {
    return false;
  }
  return NodeCrypto.timingSafeEqual(providedBytes, expectedTokenBytes);
};

const writeJson = (res: NodeHttp.ServerResponse, status: number, body: unknown): void => {
  if (res.writableEnded || res.destroyed) return;
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Content-Length": String(payload.byteLength),
  });
  res.end(payload);
};

const rejectUpgrade = (socket: NodeStream.Duplex, status: 401 | 404): void => {
  socket.on("error", () => {});
  const text = status === 401 ? "Unauthorized" : "Not Found";
  socket.write(
    `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${text.length}\r\n\r\n${text}`,
  );
  socket.destroy();
};

const readBodyText = (
  req: NodeHttp.IncomingMessage,
): Promise<
  { readonly ok: true; readonly body: string } | { readonly ok: false; readonly tooLarge: boolean }
> =>
  new Promise((resolve) => {
    const chunks: Array<Buffer> = [];
    let totalBytes = 0;
    let settled = false;
    const finish = (
      result:
        | { readonly ok: true; readonly body: string }
        | { readonly ok: false; readonly tooLarge: boolean },
    ) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      totalBytes += buf.byteLength;
      if (totalBytes > MAX_HTTP_BODY_BYTES) {
        req.resume();
        finish({ ok: false, tooLarge: true });
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => finish({ ok: true, body: Buffer.concat(chunks).toString("utf8") }));
    req.on("error", () => finish({ ok: false, tooLarge: false }));
    req.on("aborted", () => finish({ ok: false, tooLarge: false }));
    req.on("close", () => {
      if (!req.complete) finish({ ok: false, tooLarge: false });
    });
  });

const sanitizeLineText = (text: string): string =>
  text.replace(/[\r\n]+$/g, "").replace(/[\r\n]+/g, " ");

const encodeType64Command = (text: string): string =>
  `type64 ${Buffer.from(text, "utf8").toString("base64")}`;

const isExistingFile = (filePath: string): boolean => {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
};

const stripGlobalAgentFlags = (args: ReadonlyArray<string>): Array<string> => {
  const out: Array<string> = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") {
      out.push(...args.slice(i));
      break;
    }
    const eqIndex = arg.indexOf("=");
    if (eqIndex > 0 && GLOBAL_AGENT_VALUE_FLAGS.has(arg.slice(0, eqIndex))) {
      continue;
    }
    if (GLOBAL_AGENT_VALUE_FLAGS.has(arg)) {
      if (i + 1 < args.length) i += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
};

const clampPixelCoordinate = (normalized: number, dimension: number): number => {
  if (dimension <= 0) return 0;
  return Math.min(dimension - 1, Math.round(clamp01(normalized) * dimension));
};

const formatControlError = (error: ApksimControlError): string => {
  if (typeof error.cause === "string" && error.cause.trim().length > 0) {
    return error.cause.trim();
  }
  return error.message;
};

const formatCompactRole = (node: ApksimNode): string => {
  const rawRole = node.role.trim();
  if (rawRole.length > 0) {
    const simple = rawRole.includes(".") ? (rawRole.split(".").at(-1) ?? rawRole) : rawRole;
    return simple.toLowerCase();
  }
  if (node.field) return "edittext";
  if (node.clickable) return "button";
  return "text";
};

const formatCompactNodes = (nodes: ReadonlyArray<ApksimNode>): string => {
  if (nodes.length === 0) return "(no nodes)\n";
  return `${nodes
    .map((node) => {
      const role = formatCompactRole(node);
      const label = node.text || node.desc || node.hint;
      const labelPart = label.length > 0 ? ` ${JSON.stringify(label)}` : "";
      return `@${node.ref} [${role}]${labelPart} [${node.bounds[0]},${node.bounds[1]},${node.bounds[2]},${node.bounds[3]}]`;
    })
    .join("\n")}\n`;
};

const looksLikeFilePath = (value: string): boolean =>
  APK_EXTENSION_RE.test(value) || value.includes("/") || value.startsWith(".");

const stripKnownFlags = (
  args: ReadonlyArray<string>,
  knownBoolFlags: ReadonlySet<string>,
  knownValueFlags: ReadonlySet<string> = new Set(),
): {
  readonly flags: Set<string>;
  readonly values: Map<string, string>;
  readonly positional: Array<string>;
} => {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const positional: Array<string> = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (afterDoubleDash) {
      positional.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (knownBoolFlags.has(arg)) {
      flags.add(arg);
      continue;
    }
    const eqIndex = arg.indexOf("=");
    if (eqIndex > 0) {
      const flagName = arg.slice(0, eqIndex);
      if (knownValueFlags.has(flagName)) {
        values.set(flagName, arg.slice(eqIndex + 1));
        continue;
      }
    }
    if (knownValueFlags.has(arg) && i + 1 < args.length) {
      values.set(arg, args[i + 1]!);
      i += 1;
      continue;
    }
    positional.push(arg);
  }
  return { flags, values, positional };
};

const parseNonFlagPositionals = (args: ReadonlyArray<string>): Array<string> => {
  const positional: Array<string> = [];
  let afterDoubleDash = false;
  for (const arg of args) {
    if (afterDoubleDash) {
      positional.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg.startsWith("-") && !isFiniteNumberToken(arg)) {
      continue;
    }
    positional.push(arg);
  }
  return positional;
};

const formatFoldResponse = (fold: FoldState) => ({
  ok: true,
  supported: fold.supported,
  ...(fold.supported ? { posture: fold.posture, hingeAngle: fold.hingeAngle } : {}),
  fold,
});

const FOLD_UNSUPPORTED_RE = /does not fold|not a foldable/i;
const FOLD_DESCRIBE_RE =
  /^(open|opened|half[-_ ]?open(?:ed)?|half|closed|folded)\b(?:.*?hinge\s+(\d+(?:\.\d+)?))?/i;

const parseFoldDescribeReply = (reply: string): FoldState | null => {
  const trimmed = reply.trim();
  if (trimmed.length === 0) return null;
  if (FOLD_UNSUPPORTED_RE.test(trimmed)) {
    return UNSUPPORTED_FOLD_RESPONSE.fold;
  }
  const match = FOLD_DESCRIBE_RE.exec(trimmed);
  if (!match) return null;
  const rawPosture = match[1]!.toLowerCase();
  const posture: FoldState["posture"] =
    rawPosture === "open" || rawPosture === "opened"
      ? "opened"
      : rawPosture === "closed" || rawPosture === "folded"
        ? "closed"
        : "half_opened";
  const parsedAngle = match[2] !== undefined ? Number(match[2]) : Number.NaN;
  const hingeAngle = Number.isFinite(parsedAngle)
    ? Math.max(0, Math.min(180, Math.round(parsedAngle)))
    : posture === "opened"
      ? 180
      : posture === "closed"
        ? 0
        : 90;
  return { supported: true, posture, hingeAngle };
};

const parseFoldCommand = (
  body: Readonly<Record<string, unknown>>,
): { readonly command: string; readonly state: FoldState } | null => {
  const rawAngle = body.angle ?? body.hingeAngle;
  if (typeof rawAngle === "number" && Number.isFinite(rawAngle)) {
    const clamped = Math.max(0, Math.min(180, Math.round(rawAngle)));
    const posture: FoldState["posture"] =
      clamped <= 15 ? "closed" : clamped >= 165 ? "opened" : "half_opened";
    return {
      command: `fold angle ${clamped}`,
      state: { supported: true, posture, hingeAngle: clamped },
    };
  }
  if (typeof body.posture === "string") {
    const normalized = body.posture.trim().toLowerCase();
    if (normalized === "open" || normalized === "opened") {
      return {
        command: "fold open",
        state: { supported: true, posture: "opened", hingeAngle: 180 },
      };
    }
    if (normalized === "half" || normalized === "half_opened") {
      return {
        command: "fold half",
        state: { supported: true, posture: "half_opened", hingeAngle: 90 },
      };
    }
    if (normalized === "closed") {
      return {
        command: "fold closed",
        state: { supported: true, posture: "closed", hingeAngle: 0 },
      };
    }
  }
  return null;
};

const parseSettingsControlCommand = (
  args: ReadonlyArray<string>,
):
  | { readonly ok: true; readonly line: string }
  | { readonly ok: false; readonly stderr: string } => {
  const [sub, ...rest] = args;
  switch (sub) {
    case "appearance": {
      const mode = rest[0]?.trim().toLowerCase();
      if (mode === "dark" || mode === "light" || mode === "toggle") {
        return { ok: true, line: `appearance ${mode}` };
      }
      return { ok: false, stderr: "Usage: settings appearance <dark|light>\n" };
    }
    case "text-size":
    case "fontscale": {
      const value = rest[0]?.trim().toLowerCase();
      if (!value) {
        return {
          ok: false,
          stderr: "Usage: settings text-size <small|default|large|extra-large>\n",
        };
      }
      const mapped = TEXT_SIZE_SCALE[value];
      if (mapped !== undefined) {
        return { ok: true, line: `fontscale ${mapped}` };
      }
      const numeric = Number(value);
      if (Number.isFinite(numeric) && numeric > 0 && numeric <= 5) {
        return { ok: true, line: `fontscale ${value}` };
      }
      return {
        ok: false,
        stderr: `Invalid text-size "${rest[0]}". Expected small, default, large, or extra-large.\n`,
      };
    }
    case "permission": {
      const action = rest[0]?.trim().toLowerCase();
      if (action === "allow" || action === "deny" || action === "reset") {
        return { ok: true, line: `permission ${action}` };
      }
      const name = rest[1]?.trim();
      if ((action === "grant" || action === "revoke") && name && PERMISSION_NAME_RE.test(name)) {
        return { ok: true, line: `permission ${action} ${name}` };
      }
      return { ok: false, stderr: "Usage: settings permission <grant|revoke> <name>\n" };
    }
    case "network": {
      const mode = rest[0]?.trim().toLowerCase();
      if (mode === "online" || mode === "offline" || mode === "3g" || mode === "lossy") {
        return { ok: true, line: `network ${mode}` };
      }
      return { ok: false, stderr: "Usage: settings network <online|offline>\n" };
    }
    case "locale": {
      const tag = rest[0]?.trim();
      if (tag && LOCALE_TAG_RE.test(tag)) {
        return { ok: true, line: `locale ${tag.replaceAll("_", "-")}` };
      }
      return { ok: false, stderr: "Usage: settings locale <tag>\n" };
    }
    case "orientation": {
      const value = rest[0]?.trim().toLowerCase();
      const mapped = value ? ORIENTATION_ROTATE_MAP[value] : undefined;
      if (mapped !== undefined) {
        return { ok: true, line: `rotate ${mapped}` };
      }
      return { ok: false, stderr: "Usage: settings orientation <portrait|landscape>\n" };
    }
    default:
      return {
        ok: false,
        stderr:
          "Unsupported setting. Supported: appearance, text-size, permission, network, locale, orientation.\n",
      };
  }
};

const parseLogsLimit = (args: ReadonlyArray<string>): number | undefined => {
  const { values, positional } = stripKnownFlags(
    args,
    new Set(),
    new Set(["--limit", "-n", "--tail"]),
  );
  const raw = values.get("--limit") ?? values.get("-n") ?? values.get("--tail") ?? positional[0];
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
};

const sendWsSafe = (ws: NodeWS.WebSocket, data: string | Uint8Array, binary: boolean): void => {
  if (ws.readyState !== NodeWS.WebSocket.OPEN) return;
  ws.send(data, { binary }, (error) => {
    if (error && ws.readyState === NodeWS.WebSocket.OPEN) {
      ws.terminate();
    }
  });
};

const decodeRawWsText = (data: NodeWS.RawData): string => {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
};

const parseRequestUrl = (rawUrl: string | undefined): URL | null => {
  try {
    return new URL(rawUrl ?? "/", "http://127.0.0.1");
  } catch {
    return null;
  }
};

const firstFailureMessage = <E>(
  exit: Exit.Failure<unknown, E>,
  format: (error: E) => string,
): string => {
  const failure = Cause.findErrorOption(exit.cause);
  if (Option.isSome(failure)) {
    return format(failure.value);
  }
  return Cause.pretty(exit.cause);
};

export const startApksimBridgeServer: Effect.Effect<
  ApksimBridgeServer,
  ApksimBridgeError,
  Scope.Scope
> = Effect.acquireRelease(
  Effect.gen(function* () {
    const runtimeContext = yield* Effect.context<never>();
    const runPromiseExit = Effect.runPromiseExitWith(runtimeContext);
    const fallbackCwd = yield* HostProcess.WorkingDirectory;

    const token = NodeCrypto.randomBytes(32).toString("hex");
    const tokenBytes = Buffer.from(token, "utf8");
    const devices = new Map<string, DeviceState>();

    let stopped = false;
    let stopPromise: Promise<void> | null = null;

    const hasVideoViewers = (state: DeviceState): boolean => {
      for (const viewer of state.viewers) {
        if (viewer.videoEnabled && viewer.ws.readyState === NodeWS.WebSocket.OPEN) {
          return true;
        }
      }
      return false;
    };

    const closeVideoViewers = (state: DeviceState, code: number, reason: string): void => {
      for (const viewer of Array.from(state.viewers)) {
        if (viewer.videoEnabled && viewer.ws.readyState === NodeWS.WebSocket.OPEN) {
          viewer.ws.close(code, reason);
        }
      }
    };

    const teardownStream = (state: DeviceState): void => {
      state.streamGeneration += 1;
      state.streamStartingGeneration = null;
      state.streamStartingControl = null;
      if (state.activeStream !== null) {
        const prev = state.activeStream;
        state.activeStream = null;
        prev.close();
      }
      state.lastFrameWidth = null;
      state.lastFrameHeight = null;
      state.lastKeyframePacket = null;
    };

    const broadcastVideoSession = (state: DeviceState, awaitingKeyframe: boolean): void => {
      const message = JSON.stringify({ type: "video-session" });
      for (const viewer of state.viewers) {
        if (!viewer.videoEnabled || viewer.ws.readyState !== NodeWS.WebSocket.OPEN) continue;
        viewer.awaitingKeyframe = awaitingKeyframe;
        sendWsSafe(viewer.ws, message, false);
      }
    };

    const requestKeyframeDebounced = (state: DeviceState): void => {
      const now = performance.now();
      if (now - state.lastKeyframeRequestMs >= KEYFRAME_DEBOUNCE_MS) {
        state.lastKeyframeRequestMs = now;
        state.activeStream?.requestKeyframe();
      }
    };

    const handleUpstreamFrame = (state: DeviceState, generation: number, frame: ApksimFrame) => {
      if (stopped || state.streamGeneration !== generation) return;
      if (frame.codec !== "h264" || frame.isStillPng) return;

      if (frame.deviceWidth > 0 && frame.deviceHeight > 0) {
        state.deviceWidth = frame.deviceWidth;
        state.deviceHeight = frame.deviceHeight;
        state.hasFrameDeviceDimensions = true;
      } else if (frame.width > 0 && frame.height > 0) {
        state.deviceWidth = frame.width;
        state.deviceHeight = frame.height;
        state.hasFrameDeviceDimensions = true;
      }

      const resized =
        state.lastFrameWidth !== null &&
        state.lastFrameHeight !== null &&
        (state.lastFrameWidth !== frame.width || state.lastFrameHeight !== frame.height);
      state.lastFrameWidth = frame.width;
      state.lastFrameHeight = frame.height;

      if (resized) {
        state.lastKeyframePacket = null;
        broadcastVideoSession(state, true);
      }

      const packet = encodeSemuPacket({
        isKey: frame.isKey,
        presentMicros: frame.presentMicros,
        annexB: frame.payload,
      });
      if (frame.isKey) {
        state.lastKeyframePacket = packet;
      }

      let needsKeyframe = false;
      for (const viewer of state.viewers) {
        if (!viewer.videoEnabled || viewer.ws.readyState !== NodeWS.WebSocket.OPEN) continue;
        const buffered = viewer.ws.bufferedAmount;
        if (buffered > BACKPRESSURE_DELTA_DROP_BYTES) {
          if (!frame.isKey) {
            viewer.awaitingKeyframe = true;
            needsKeyframe = true;
            continue;
          }
          if (buffered <= BACKPRESSURE_KEYFRAME_MAX_BYTES) {
            viewer.awaitingKeyframe = false;
            sendWsSafe(viewer.ws, packet, true);
          } else {
            viewer.awaitingKeyframe = true;
            needsKeyframe = true;
          }
          continue;
        }
        if (viewer.awaitingKeyframe) {
          if (!frame.isKey) {
            needsKeyframe = true;
            continue;
          }
          viewer.awaitingKeyframe = false;
        }
        sendWsSafe(viewer.ws, packet, true);
      }

      if (needsKeyframe) {
        requestKeyframeDebounced(state);
      }
    };

    const ensureVideoStream = (state: DeviceState): void => {
      if (stopped || !devices.has(state.handle.id)) return;
      if (!hasVideoViewers(state)) {
        teardownStream(state);
        return;
      }
      const control = state.handle.getControl();
      if (control === null) {
        teardownStream(state);
        return;
      }
      if (state.activeStream !== null && state.activeStream.control === control) {
        return;
      }
      if (state.streamStartingGeneration !== null && state.streamStartingControl === control) {
        return;
      }

      if (state.activeStream !== null) {
        teardownStream(state);
      }
      const generation = ++state.streamGeneration;
      state.streamStartingGeneration = generation;
      state.streamStartingControl = control;
      let closedBeforeAttach = false;

      void runPromiseExit(
        control.subscribeFrames(
          (frame) => handleUpstreamFrame(state, generation, frame),
          () => {
            closedBeforeAttach = true;
            if (state.streamGeneration !== generation) return;
            state.streamStartingGeneration = null;
            state.streamStartingControl = null;
            state.activeStream = null;
            state.lastFrameWidth = null;
            state.lastFrameHeight = null;
            state.lastKeyframePacket = null;
            closeVideoViewers(state, 1011, "Upstream video stream closed");
          },
        ),
      ).then((exit) => {
        if (Exit.isFailure(exit)) {
          if (state.streamGeneration === generation) {
            state.streamStartingGeneration = null;
            state.streamStartingControl = null;
            closeVideoViewers(state, 1011, "Upstream video stream failed");
          }
          return;
        }
        const sub = exit.value;
        if (
          stopped ||
          closedBeforeAttach ||
          state.streamGeneration !== generation ||
          !devices.has(state.handle.id) ||
          !hasVideoViewers(state) ||
          state.handle.getControl() !== control
        ) {
          if (state.streamStartingGeneration === generation) {
            state.streamStartingGeneration = null;
            state.streamStartingControl = null;
          }
          sub.close();
          if (
            !stopped &&
            devices.has(state.handle.id) &&
            hasVideoViewers(state) &&
            state.handle.getControl() !== null &&
            state.handle.getControl() !== control
          ) {
            ensureVideoStream(state);
          }
          return;
        }
        state.streamStartingGeneration = null;
        state.streamStartingControl = null;
        state.activeStream = {
          generation,
          control,
          requestKeyframe: sub.requestKeyframe,
          close: sub.close,
        };
      });
    };

    const enqueueControlCommand = (state: DeviceState, line: string): void => {
      state.pendingTouchMoveSlot = null;
      const control = state.handle.getControl();
      if (control === null) return;
      state.inputChain = state.inputChain.then(async () => {
        if (stopped) return;
        const activeControl = state.handle.getControl();
        if (activeControl !== control) return;
        await runPromiseExit(activeControl.command(line));
      });
    };

    const enqueueTouchMove = (state: DeviceState, line: string): void => {
      if (state.pendingTouchMoveSlot !== null) {
        state.pendingTouchMoveSlot.line = line;
        return;
      }
      const control = state.handle.getControl();
      if (control === null) return;
      const slot = { line };
      state.pendingTouchMoveSlot = slot;
      state.inputChain = state.inputChain.then(async () => {
        if (state.pendingTouchMoveSlot === slot) {
          state.pendingTouchMoveSlot = null;
        }
        if (stopped) return;
        const activeControl = state.handle.getControl();
        if (activeControl !== control) return;
        await runPromiseExit(activeControl.command(slot.line));
      });
    };

    const handleWsTextMessage = (state: DeviceState, rawText: string): void => {
      const decoded = decodeWsClientMessage(rawText);
      if (Option.isNone(decoded)) return;
      const message = decoded.value;
      switch (message.type) {
        case "reset-video":
          state.activeStream?.requestKeyframe();
          return;
        case "touch": {
          const dims = state.hasFrameDeviceDimensions
            ? { width: state.deviceWidth, height: state.deviceHeight }
            : state.handle.getDimensions();
          const px = clampPixelCoordinate(message.x, dims.width);
          const py = clampPixelCoordinate(message.y, dims.height);
          const line = `touch ${message.action} ${px} ${py}`;
          if (message.action === "move") {
            enqueueTouchMove(state, line);
          } else {
            enqueueControlCommand(state, line);
          }
          return;
        }
        case "text": {
          if (message.text.length > 0) {
            enqueueControlCommand(state, encodeType64Command(message.text));
          }
          return;
        }
        case "key": {
          const name = translateAndroidKeycodeToApksim(message.keycode);
          if (name !== null) {
            enqueueControlCommand(state, `key ${name}`);
          }
          return;
        }
        case "back":
          enqueueControlCommand(state, "back");
          return;
        case "home":
          enqueueControlCommand(state, "home");
          return;
        case "recents":
          enqueueControlCommand(state, "key APP_SWITCH");
          return;
        case "power":
          enqueueControlCommand(state, "lock");
          return;
      }
    };

    const executeAgentCommand = async (
      state: DeviceState,
      request: ApksimAgentCommandRequest,
    ): Promise<ApksimAgentCommandResponse> => {
      const baseDir = request.cwd || state.handle.getWorkspaceRoot() || fallbackCwd;
      const resolvePath = (inputPath: string): string => NodePath.resolve(baseDir, inputPath);

      const runControl = async <A>(
        effect: Effect.Effect<A, ApksimControlError>,
      ): Promise<
        | { readonly ok: true; readonly value: A }
        | { readonly ok: false; readonly response: ApksimAgentCommandResponse }
      > => {
        const exit = await runPromiseExit(effect);
        if (Exit.isSuccess(exit)) {
          return { ok: true, value: exit.value };
        }
        return {
          ok: false,
          response: {
            ok: false,
            exitCode: 1,
            stderr: `${firstFailureMessage(exit, formatControlError)}\n`,
          },
        };
      };

      const loadApkResponse = async (apkPath: string): Promise<ApksimAgentCommandResponse> => {
        const exit = await runPromiseExit(state.handle.loadApk(apkPath));
        if (Exit.isFailure(exit)) {
          return {
            ok: false,
            exitCode: 1,
            stderr: `${firstFailureMessage(exit, (error) => error.message)}\n`,
          };
        }
        const loaded = exit.value;
        const summary = loaded.packageName ?? loaded.apkPath;
        const suffix = loaded.activity ? ` (${loaded.activity})` : "";
        return {
          ok: true,
          exitCode: 0,
          stdout: `Loaded ${summary}${suffix}\n`,
        };
      };

      const commandArgs = stripGlobalAgentFlags(request.args);
      const requireControl = (): ApksimControlSession | null => state.handle.getControl();
      const noApkResponse = (): ApksimAgentCommandResponse => ({
        ok: false,
        exitCode: 1,
        stderr: NO_APK_STDERR,
      });

      const openDeepLink = async (
        control: ApksimControlSession,
        url: string,
        relaunch: boolean,
      ): Promise<ApksimAgentCommandResponse> => {
        if (/\s/.test(url)) {
          return {
            ok: false,
            exitCode: 1,
            stderr: "URL cannot contain whitespace.\n",
          };
        }
        if (relaunch) {
          const restarted = await runControl(control.command(`restart ${url}`));
          if (!restarted.ok) return restarted.response;
          return { ok: true, exitCode: 0, stdout: `Opened ${url}\n` };
        }
        const opened = await runControl(control.command(`open ${url}`));
        if (!opened.ok) return opened.response;
        const reply = opened.value.trim();
        if (!reply.startsWith("opening in ")) {
          return {
            ok: false,
            exitCode: 1,
            stderr: `${reply || `Failed to open ${url}`}\n`,
          };
        }
        return { ok: true, exitCode: 0, stdout: `Opened ${url}\n` };
      };

      const settleAndSnapshot = async (
        control: ApksimControlSession,
      ): Promise<ApksimAgentCommandResponse> => {
        const settled = await runControl(control.command(SETTLE_COMMAND));
        if (!settled.ok) return settled.response;
        const refreshed = await runControl(control.nodes());
        if (!refreshed.ok) return refreshed.response;
        return { ok: true, exitCode: 0, stdout: formatCompactNodes(refreshed.value) };
      };

      switch (request.command) {
        case "install": {
          const positional = parseNonFlagPositionals(commandArgs);
          if (positional.length === 0) {
            return { ok: false, exitCode: 1, stderr: "Usage: install <apkPath>\n" };
          }
          let selected = positional[0]!;
          if (positional.length >= 2) {
            const apkArg = [...positional]
              .reverse()
              .find((arg) => !arg.includes("://") && APK_EXTENSION_RE.test(arg));
            if (apkArg !== undefined) {
              selected = apkArg;
            } else {
              const existingArg = [...positional]
                .reverse()
                .find((arg) => isExistingFile(resolvePath(arg)));
              selected = existingArg ?? positional[positional.length - 1]!;
            }
          }
          return loadApkResponse(resolvePath(selected));
        }

        case "open": {
          const { flags, positional } = stripKnownFlags(commandArgs, new Set(["--relaunch"]));
          const relaunch = flags.has("--relaunch");
          const urlArg = positional.find((arg) => arg.includes("://"));
          const apkArg = positional.find(
            (arg) => !arg.includes("://") && APK_EXTENSION_RE.test(arg),
          );

          if (apkArg !== undefined) {
            const loaded = await loadApkResponse(resolvePath(apkArg));
            if (!loaded.ok || urlArg === undefined) return loaded;
            const nextControl = requireControl();
            if (nextControl === null) return loaded;
            return openDeepLink(nextControl, urlArg, false);
          }

          const control = requireControl();
          if (urlArg !== undefined) {
            if (control === null) return noApkResponse();
            return openDeepLink(control, urlArg, relaunch);
          }

          if (control === null) {
            const candidate = positional[0];
            if (
              candidate !== undefined &&
              (looksLikeFilePath(candidate) || isExistingFile(resolvePath(candidate)))
            ) {
              return loadApkResponse(resolvePath(candidate));
            }
            const loadedApk = state.handle.getLoadedApk();
            if (loadedApk !== null && (relaunch || positional.length === 0)) {
              return loadApkResponse(loadedApk);
            }
            return noApkResponse();
          }

          if (relaunch) {
            const restarted = await runControl(control.command("restart"));
            if (restarted.ok) {
              return { ok: true, exitCode: 0, stdout: "Relaunched app.\n" };
            }
            const loadedApk = state.handle.getLoadedApk();
            if (loadedApk !== null) {
              return loadApkResponse(loadedApk);
            }
            return restarted.response;
          }

          const target = positional[0];
          if (target !== undefined && isExistingFile(resolvePath(target))) {
            return loadApkResponse(resolvePath(target));
          }

          const infoResult = await runControl(control.info());
          if (!infoResult.ok) return infoResult.response;
          const info = infoResult.value;
          if (
            target !== undefined &&
            info.packageName !== null &&
            info.packageName !== target &&
            !info.activity?.startsWith(`${target}/`)
          ) {
            return {
              ok: false,
              exitCode: 1,
              stderr: `App "${target}" is not loaded in apksim (currently running: ${info.packageName}). Run \`install <path-to-apk>\` first.\n`,
            };
          }
          await runPromiseExit(control.command("resume"));
          return {
            ok: true,
            exitCode: 0,
            stdout: `Opened ${info.packageName ?? state.handle.getLoadedApk() ?? "app"}\n`,
          };
        }

        case "apps": {
          const control = requireControl();
          const loadedApk = state.handle.getLoadedApk();
          if (control !== null) {
            const infoExit = await runPromiseExit(control.info());
            const packageName = Exit.isSuccess(infoExit) ? infoExit.value.packageName : null;
            if (packageName !== null && loadedApk !== null) {
              return { ok: true, exitCode: 0, stdout: `${packageName} (${loadedApk})\n` };
            }
            if (packageName !== null) {
              return { ok: true, exitCode: 0, stdout: `${packageName}\n` };
            }
          }
          if (loadedApk !== null) {
            return { ok: true, exitCode: 0, stdout: `${loadedApk}\n` };
          }
          return { ok: true, exitCode: 0, stdout: "(no APK loaded yet)\n" };
        }

        case "snapshot": {
          const control = requireControl();
          if (control === null) return noApkResponse();
          const { flags } = stripKnownFlags(
            commandArgs,
            new Set(["-i", "--interactive", "--json", "-c", "--compact"]),
            new Set(["-d", "--depth"]),
          );
          const interactiveOnly = flags.has("-i") || flags.has("--interactive");
          const jsonOutput = flags.has("--json");

          const infoResult = await runControl(control.info());
          if (!infoResult.ok) return infoResult.response;
          const nodesResult = await runControl(control.nodes());
          if (!nodesResult.ok) return nodesResult.response;

          const fallbackDims = state.handle.getDimensions();
          const width = infoResult.value.width > 0 ? infoResult.value.width : fallbackDims.width;
          const height =
            infoResult.value.height > 0 ? infoResult.value.height : fallbackDims.height;
          const filtered = interactiveOnly
            ? nodesResult.value.filter((node) => node.clickable || node.field)
            : nodesResult.value;

          if (jsonOutput) {
            return {
              ok: true,
              exitCode: 0,
              stdout: `${JSON.stringify({ viewport: { width, height }, nodes: filtered }, null, 2)}\n`,
            };
          }
          return {
            ok: true,
            exitCode: 0,
            stdout: formatCompactNodes(filtered),
          };
        }

        case "press":
        case "tap": {
          const control = requireControl();
          if (control === null) return noApkResponse();
          const { flags, positional } = stripKnownFlags(commandArgs, new Set(["--settle"]));
          if (positional.length === 0) {
            return { ok: false, exitCode: 1, stderr: "Usage: press <@ref | x y | label>\n" };
          }

          let commandLine: string;
          let isTapText = false;
          if (positional.length === 1 && REF_ARG_RE.test(positional[0]!)) {
            const node = control.resolveRef(positional[0]!);
            if (!node) {
              return {
                ok: false,
                exitCode: 1,
                stderr: `Unknown element ref: ${positional[0]!}. Run \`snapshot\` first.\n`,
              };
            }
            commandLine = `tap ${node.tap[0]} ${node.tap[1]}`;
          } else if (
            positional.length >= 2 &&
            isFiniteNumberToken(positional[0]!) &&
            isFiniteNumberToken(positional[1]!)
          ) {
            commandLine = `tap ${Math.round(Number(positional[0]!))} ${Math.round(Number(positional[1]!))}`;
          } else {
            const label = sanitizeLineText(positional.join(" "));
            if (label.length === 0) {
              return { ok: false, exitCode: 1, stderr: "Usage: press <@ref | x y | label>\n" };
            }
            commandLine = `tap-text ${label}`;
            isTapText = true;
          }

          const tapped = await runControl(control.command(commandLine));
          if (!tapped.ok) return tapped.response;
          if (isTapText) {
            const reply = tapped.value.trim();
            if (!reply.startsWith("tapped ")) {
              return {
                ok: false,
                exitCode: 1,
                stderr: `${reply || "Element not found"}\n`,
              };
            }
          }

          if (flags.has("--settle")) {
            return settleAndSnapshot(control);
          }
          return { ok: true, exitCode: 0, stdout: "ok\n" };
        }

        case "fill": {
          const control = requireControl();
          if (control === null) return noApkResponse();
          const { flags, positional } = stripKnownFlags(commandArgs, new Set(["--settle"]));

          let x: number;
          let y: number;
          let text: string;
          if (
            positional.length >= 3 &&
            isFiniteNumberToken(positional[0]!) &&
            isFiniteNumberToken(positional[1]!)
          ) {
            x = Math.round(Number(positional[0]!));
            y = Math.round(Number(positional[1]!));
            text = positional.slice(2).join(" ");
          } else if (positional.length >= 2) {
            const node = control.resolveRef(positional[0]!);
            if (!node) {
              return {
                ok: false,
                exitCode: 1,
                stderr: `Unknown element ref: ${positional[0]!}. Run \`snapshot\` first.\n`,
              };
            }
            x = node.tap[0];
            y = node.tap[1];
            text = positional.slice(1).join(" ");
          } else {
            return { ok: false, exitCode: 1, stderr: "Usage: fill <@ref | x y> <text>\n" };
          }

          const tapped = await runControl(control.command(`tap ${x} ${y}`));
          if (!tapped.ok) return tapped.response;
          const typed = await runControl(control.command(encodeType64Command(text)));
          if (!typed.ok) return typed.response;

          if (flags.has("--settle")) {
            return settleAndSnapshot(control);
          }
          return { ok: true, exitCode: 0, stdout: "ok\n" };
        }

        case "type": {
          const control = requireControl();
          if (control === null) return noApkResponse();
          const { positional } = stripKnownFlags(commandArgs, new Set());
          const text = positional.join(" ");
          if (text.length === 0) {
            return { ok: false, exitCode: 1, stderr: "Usage: type <text>\n" };
          }
          const typed = await runControl(control.command(encodeType64Command(text)));
          if (!typed.ok) return typed.response;
          return { ok: true, exitCode: 0, stdout: "ok\n" };
        }

        case "swipe": {
          const control = requireControl();
          if (control === null) return noApkResponse();
          const { positional } = stripKnownFlags(commandArgs, new Set());
          if (
            (positional.length !== 4 && positional.length !== 5) ||
            !positional.every(isFiniteNumberToken)
          ) {
            return { ok: false, exitCode: 1, stderr: "Usage: swipe <x1> <y1> <x2> <y2> [ms]\n" };
          }
          const nums = positional.map((token) => Math.round(Number(token)));
          const cmd =
            nums.length === 5
              ? `swipe ${nums[0]!} ${nums[1]!} ${nums[2]!} ${nums[3]!} ${nums[4]!}`
              : `swipe ${nums[0]!} ${nums[1]!} ${nums[2]!} ${nums[3]!}`;
          const swiped = await runControl(control.command(cmd));
          if (!swiped.ok) return swiped.response;
          return { ok: true, exitCode: 0, stdout: "ok\n" };
        }

        case "gesture": {
          const control = requireControl();
          if (control === null) return noApkResponse();
          const { positional } = stripKnownFlags(commandArgs, new Set());
          const [kind, ...rest] = positional;
          if (kind !== "pan") {
            return {
              ok: false,
              exitCode: 1,
              stderr: `Unsupported gesture: ${kind ?? "(missing)"}. Usage: gesture pan <x> <y> <dx> <dy> [ms]\n`,
            };
          }
          if ((rest.length !== 4 && rest.length !== 5) || !rest.every(isFiniteNumberToken)) {
            return {
              ok: false,
              exitCode: 1,
              stderr: "Usage: gesture pan <x> <y> <dx> <dy> [ms]\n",
            };
          }
          const x = Number(rest[0]!);
          const y = Number(rest[1]!);
          const dx = Number(rest[2]!);
          const dy = Number(rest[3]!);
          const x1 = Math.round(x);
          const y1 = Math.round(y);
          const x2 = Math.round(x + dx);
          const y2 = Math.round(y + dy);
          const cmd =
            rest.length === 5
              ? `drag ${x1} ${y1} ${x2} ${y2} ${Math.round(Number(rest[4]!))}`
              : `drag ${x1} ${y1} ${x2} ${y2}`;
          const dragged = await runControl(control.command(cmd));
          if (!dragged.ok) return dragged.response;
          return { ok: true, exitCode: 0, stdout: "ok\n" };
        }

        case "back":
        case "home":
        case "recents":
        case "app-switcher":
        case "lock":
        case "unlock": {
          const control = requireControl();
          if (control === null) return noApkResponse();
          const mapped =
            request.command === "recents" || request.command === "app-switcher"
              ? "key APP_SWITCH"
              : request.command;
          const res = await runControl(control.command(mapped));
          if (!res.ok) return res.response;
          return { ok: true, exitCode: 0, stdout: "ok\n" };
        }

        case "screenshot": {
          const control = requireControl();
          if (control === null) return noApkResponse();
          const shot = await runControl(control.screenshot());
          if (!shot.ok) return shot.response;
          return {
            ok: true,
            exitCode: 0,
            pngBase64: Buffer.from(
              shot.value.buffer,
              shot.value.byteOffset,
              shot.value.byteLength,
            ).toString("base64"),
          };
        }

        case "settings": {
          const control = requireControl();
          if (control === null) return noApkResponse();
          const parsed = parseSettingsControlCommand(commandArgs);
          if (!parsed.ok) {
            return { ok: false, exitCode: 1, stderr: parsed.stderr };
          }
          const res = await runControl(control.command(parsed.line));
          if (!res.ok) return res.response;
          return { ok: true, exitCode: 0, stdout: "ok\n" };
        }

        case "logs":
        case "logcat": {
          const limit = parseLogsLimit(commandArgs);
          const lines = state.handle.getRecentLogs(limit);
          return {
            ok: true,
            exitCode: 0,
            stdout: lines.length > 0 ? `${lines.join("\n")}\n` : "",
          };
        }

        case "compat": {
          const positional = parseNonFlagPositionals(commandArgs);
          const targetApk =
            positional[0] !== undefined ? resolvePath(positional[0]) : state.handle.getLoadedApk();
          if (targetApk === null) {
            return {
              ok: false,
              exitCode: 1,
              stderr: "No APK path provided and no APK is currently loaded.\n",
            };
          }
          const exit = await runPromiseExit(state.handle.runCompat(targetApk));
          if (Exit.isFailure(exit)) {
            return {
              ok: false,
              exitCode: 1,
              stderr: `${Cause.pretty(exit.cause)}\n`,
            };
          }
          const report = exit.value;
          if (report === null || report.trim().length === 0) {
            return { ok: true, exitCode: 0, stdout: "No compatibility issues found.\n" };
          }
          return {
            ok: true,
            exitCode: 0,
            stdout: report.endsWith("\n") ? report : `${report}\n`,
          };
        }

        case "close": {
          if (state.handle.closeSession) {
            const exit = await runPromiseExit(state.handle.closeSession());
            if (Exit.isFailure(exit)) {
              return {
                ok: false,
                exitCode: 1,
                stderr: `${Cause.pretty(exit.cause)}\n`,
              };
            }
          }
          return { ok: true, exitCode: 0, stdout: "Closed session.\n" };
        }

        default:
          return {
            ok: false,
            exitCode: 1,
            stderr: `Unsupported apksim agent command: ${request.command}\n`,
          };
      }
    };

    const handleHttpRequest = async (
      req: NodeHttp.IncomingMessage,
      res: NodeHttp.ServerResponse,
    ): Promise<void> => {
      if (!isAuthorized(req.headers.authorization, tokenBytes)) {
        writeJson(res, 401, { error: "Unauthorized" });
        return;
      }

      const url = parseRequestUrl(req.url);
      if (url === null) {
        writeJson(res, 400, { error: "Bad Request" });
        return;
      }
      const method = req.method ?? "GET";

      if (url.pathname === "/vendor/serve-emu/api") {
        if (method !== "GET") {
          writeJson(res, 405, { error: "Method Not Allowed" });
          return;
        }
        writeJson(res, 200, {});
        return;
      }

      if (url.pathname === "/vendor/serve-emu/health") {
        if (method !== "GET") {
          writeJson(res, 405, { error: "Method Not Allowed" });
          return;
        }
        const deviceId = url.searchParams.get("device");
        const state = deviceId ? devices.get(deviceId) : undefined;
        if (!state) {
          writeJson(res, 404, { error: "Unknown device" });
          return;
        }
        writeJson(res, 200, {
          ok: true,
          status: state.handle.getControl() ? "streaming" : "awaiting_apk",
        });
        return;
      }

      if (url.pathname === "/vendor/serve-emu/api/accessibility") {
        if (method !== "GET") {
          writeJson(res, 405, { error: "Method Not Allowed" });
          return;
        }
        const deviceId = url.searchParams.get("device");
        const state = deviceId ? devices.get(deviceId) : undefined;
        if (!state) {
          writeJson(res, 404, { error: "Unknown device" });
          return;
        }
        const control = state.handle.getControl();
        if (control === null) {
          writeJson(res, 200, { nodes: [] });
          return;
        }
        const infoExit = await runPromiseExit(control.info());
        const nodesExit = await runPromiseExit(control.nodes());
        if (Exit.isFailure(infoExit) || Exit.isFailure(nodesExit)) {
          writeJson(res, 200, { nodes: [] });
          return;
        }
        const fallbackDims = state.handle.getDimensions();
        const width = infoExit.value.width > 0 ? infoExit.value.width : fallbackDims.width;
        const height = infoExit.value.height > 0 ? infoExit.value.height : fallbackDims.height;
        writeJson(res, 200, {
          nodes: [
            {
              id: "root",
              text: "",
              contentDescription: "",
              className: "android.widget.FrameLayout",
              clickable: false,
              bounds: { left: 0, top: 0, right: width, bottom: height },
            },
            ...nodesExit.value.map((node) => ({
              id: node.id || node.ref,
              text: node.text,
              contentDescription: node.desc || node.hint,
              className: node.role || (node.field ? "EditText" : "View"),
              clickable: node.clickable || node.field,
              bounds: {
                left: node.bounds[0],
                top: node.bounds[1],
                right: node.bounds[2],
                bottom: node.bounds[3],
              },
            })),
          ],
        });
        return;
      }

      if (url.pathname === "/vendor/serve-emu/api/fold") {
        const deviceId = url.searchParams.get("device");
        const state = deviceId ? devices.get(deviceId) : undefined;
        if (!state) {
          writeJson(res, 404, { error: "Unknown device" });
          return;
        }
        if (method === "GET") {
          const control = state.handle.getControl();
          if (control === null) {
            writeJson(res, 200, UNSUPPORTED_FOLD_RESPONSE);
            return;
          }
          const exit = await runPromiseExit(control.command("fold"));
          if (Exit.isSuccess(exit)) {
            const parsed = parseFoldDescribeReply(exit.value);
            if (parsed !== null) {
              state.foldState = parsed;
              writeJson(res, 200, formatFoldResponse(parsed));
              return;
            }
          }
          writeJson(
            res,
            200,
            state.foldState ? formatFoldResponse(state.foldState) : UNSUPPORTED_FOLD_RESPONSE,
          );
          return;
        }
        if (method !== "POST") {
          writeJson(res, 405, { error: "Method Not Allowed" });
          return;
        }
        const bodyResult = await readBodyText(req);
        if (!bodyResult.ok) {
          writeJson(res, bodyResult.tooLarge ? 413 : 400, { error: "Invalid request body" });
          return;
        }
        const parsedBody = decodeUnknownJsonObject(bodyResult.body);
        if (Option.isNone(parsedBody)) {
          writeJson(res, 400, { error: "Invalid fold request body" });
          return;
        }
        const foldCommand = parseFoldCommand(parsedBody.value);
        if (foldCommand === null) {
          writeJson(res, 400, { error: "Missing fold posture or angle" });
          return;
        }
        const control = state.handle.getControl();
        if (control === null) {
          writeJson(res, 200, UNSUPPORTED_FOLD_RESPONSE);
          return;
        }
        const exit = await runPromiseExit(control.command(foldCommand.command));
        if (Exit.isFailure(exit)) {
          const message = firstFailureMessage(exit, formatControlError);
          if (FOLD_UNSUPPORTED_RE.test(message)) {
            state.foldState = UNSUPPORTED_FOLD_RESPONSE.fold;
            writeJson(res, 200, UNSUPPORTED_FOLD_RESPONSE);
            return;
          }
          writeJson(res, 502, { error: message });
          return;
        }
        const parsedReply = parseFoldDescribeReply(exit.value);
        if (parsedReply !== null && !parsedReply.supported) {
          state.foldState = UNSUPPORTED_FOLD_RESPONSE.fold;
          writeJson(res, 200, UNSUPPORTED_FOLD_RESPONSE);
          return;
        }
        const nextState = parsedReply ?? foldCommand.state;
        state.foldState = nextState;
        writeJson(res, 200, formatFoldResponse(nextState));
        return;
      }

      if (url.pathname === "/agent/command") {
        if (method !== "POST") {
          writeJson(res, 405, { ok: false, exitCode: 1, stderr: "Method Not Allowed\n" });
          return;
        }
        const bodyResult = await readBodyText(req);
        if (!bodyResult.ok) {
          writeJson(res, bodyResult.tooLarge ? 413 : 400, {
            ok: false,
            exitCode: 1,
            stderr: bodyResult.tooLarge ? "Request body too large.\n" : "Invalid request body.\n",
          });
          return;
        }
        const decoded = decodeAgentCommand(bodyResult.body);
        if (Option.isNone(decoded)) {
          writeJson(res, 400, {
            ok: false,
            exitCode: 1,
            stderr: "Invalid agent command request.\n",
          });
          return;
        }
        const state = devices.get(decoded.value.deviceId);
        if (!state) {
          writeJson(res, 404, {
            ok: false,
            exitCode: 1,
            stderr: `Unknown apksim device: ${decoded.value.deviceId}\n`,
          });
          return;
        }
        const response = await executeAgentCommand(state, decoded.value);
        writeJson(res, 200, response);
        return;
      }

      writeJson(res, 404, { error: "Not Found" });
    };

    const wss = new NodeWS.WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      maxPayload: MAX_WS_PAYLOAD_BYTES,
    });
    const httpServer = NodeHttp.createServer((req, res) => {
      void handleHttpRequest(req, res).catch(() => {
        writeJson(res, 500, { error: "Internal Server Error" });
      });
    });

    httpServer.on("upgrade", (req, socket, head) => {
      if (!isAuthorized(req.headers.authorization, tokenBytes)) {
        rejectUpgrade(socket, 401);
        return;
      }
      const url = parseRequestUrl(req.url);
      if (url === null || url.pathname !== "/vendor/serve-emu/ws") {
        rejectUpgrade(socket, 404);
        return;
      }
      const deviceId = url.searchParams.get("device");
      const state = deviceId ? devices.get(deviceId) : undefined;
      if (!state) {
        rejectUpgrade(socket, 404);
        return;
      }
      const videoEnabled = url.searchParams.get("video") !== "0";

      wss.handleUpgrade(req, socket, head, (ws) => {
        if (stopped || !devices.has(state.handle.id)) {
          ws.close(1001, "Server closing");
          return;
        }
        const viewer: VideoViewer = {
          ws,
          videoEnabled,
          awaitingKeyframe: videoEnabled,
        };
        state.viewers.add(viewer);

        const cleanupViewer = () => {
          if (!state.viewers.delete(viewer)) return;
          if (!hasVideoViewers(state)) {
            teardownStream(state);
          }
        };

        ws.on("error", cleanupViewer);
        ws.on("close", cleanupViewer);
        ws.on("message", (raw, isBinary) => {
          if (isBinary) return;
          handleWsTextMessage(state, decodeRawWsText(raw));
        });

        if (videoEnabled) {
          if (
            state.activeStream !== null &&
            state.activeStream.control === state.handle.getControl()
          ) {
            if (state.lastKeyframePacket !== null) {
              viewer.awaitingKeyframe = false;
              sendWsSafe(viewer.ws, state.lastKeyframePacket, true);
            }
            requestKeyframeDebounced(state);
          } else {
            ensureVideoStream(state);
          }
        }
      });
    });

    const port = yield* Effect.callback<number, ApksimBridgeError>((resume) => {
      let settled = false;
      const onError = (cause: Error) => {
        if (settled) return;
        settled = true;
        httpServer.off("listening", onListening);
        resume(
          Effect.fail(
            new ApksimBridgeError({
              reason: "ApksimBridgeServer failed to listen on loopback.",
              cause,
            }),
          ),
        );
      };
      const onListening = () => {
        if (settled) return;
        settled = true;
        httpServer.off("error", onError);
        const addr = httpServer.address();
        if (!addr || typeof addr !== "object") {
          resume(
            Effect.fail(
              new ApksimBridgeError({
                reason: "ApksimBridgeServer failed to bind a loopback port.",
              }),
            ),
          );
          return;
        }
        resume(Effect.succeed(addr.port));
      };
      httpServer.once("error", onError);
      httpServer.once("listening", onListening);
      httpServer.listen(0, "127.0.0.1");
      return Effect.sync(() => {
        if (!settled) {
          settled = true;
          httpServer.off("error", onError);
          httpServer.off("listening", onListening);
          wss.close();
          httpServer.close();
        }
      });
    });

    const stop = Effect.promise(() => {
      if (stopPromise !== null) return stopPromise;
      stopped = true;
      for (const state of devices.values()) {
        teardownStream(state);
        for (const viewer of Array.from(state.viewers)) {
          viewer.ws.terminate();
        }
        state.viewers.clear();
      }
      devices.clear();

      stopPromise = Promise.all([
        new Promise<void>((resolve) => {
          for (const client of wss.clients) {
            client.terminate();
          }
          wss.close(() => resolve());
        }),
        new Promise<void>((resolve) => {
          httpServer.closeAllConnections?.();
          httpServer.close(() => resolve());
        }),
      ]).then(() => undefined);
      return stopPromise;
    });

    const attachDevice = (handle: ApksimBridgeDeviceHandle): void => {
      if (stopped) return;
      const existing = devices.get(handle.id);
      if (existing) {
        existing.handle = handle;
        const dims = handle.getDimensions();
        if (!existing.hasFrameDeviceDimensions) {
          existing.deviceWidth = dims.width;
          existing.deviceHeight = dims.height;
        }
        ensureVideoStream(existing);
        return;
      }
      const dims = handle.getDimensions();
      devices.set(handle.id, {
        handle,
        viewers: new Set(),
        streamGeneration: 0,
        activeStream: null,
        streamStartingGeneration: null,
        streamStartingControl: null,
        lastFrameWidth: null,
        lastFrameHeight: null,
        lastKeyframePacket: null,
        hasFrameDeviceDimensions: false,
        deviceWidth: dims.width,
        deviceHeight: dims.height,
        lastKeyframeRequestMs: -Infinity,
        foldState: null,
        pendingTouchMoveSlot: null,
        inputChain: Promise.resolve(),
      });
    };

    const detachDevice = (deviceId: string): void => {
      const state = devices.get(deviceId);
      if (!state) return;
      devices.delete(deviceId);
      teardownStream(state);
      for (const viewer of Array.from(state.viewers)) {
        viewer.ws.close(1001, "Device detached");
      }
      state.viewers.clear();
    };

    const notifyVideoSessionReset = (deviceId: string): void => {
      const state = devices.get(deviceId);
      if (!state) return;
      teardownStream(state);
      const dims = state.handle.getDimensions();
      state.hasFrameDeviceDimensions = false;
      state.deviceWidth = dims.width;
      state.deviceHeight = dims.height;
      state.foldState = null;
      broadcastVideoSession(state, true);
      ensureVideoStream(state);
    };

    return {
      origin: `http://127.0.0.1:${port}`,
      token,
      attachDevice,
      detachDevice,
      notifyVideoSessionReset,
      stop,
    } satisfies ApksimBridgeServer;
  }),
  (bridge) => bridge.stop,
);
